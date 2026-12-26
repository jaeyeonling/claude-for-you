import type postgres from 'postgres';

type Sql = postgres.Sql;

const DAY_MS = 86_400_000;
const PARTITIONS_AHEAD = 2;
const INVALID_OBJECT_DEFINITION = '42P17';
const DDL_LOCK_TIMEOUT = '5s';
const ADOPTION_LOCK_TIMEOUT = '30s';

export const DEFAULT_RETENTION_DAYS = 7;

export const LEGACY_PARTITION = 'messages_log_legacy';

export interface PartitionInfo {
  readonly schema: string;
  readonly name: string;
  /** Exclusive upper bound of the partition's `ts` range. */
  readonly upper: Date;
}

export const startOfUtcDay = (at: Date): Date =>
  new Date(Math.floor(at.getTime() / DAY_MS) * DAY_MS);

export const partitionName = (day: Date): string =>
  `messages_log_p${day.toISOString().slice(0, 10).replaceAll('-', '')}`;

/**
 * Partitions whose whole range is older than `retentionDays` full UTC days
 * before today. `retentionDays` 0 keeps everything.
 */
export const expiredPartitions = (
  partitions: readonly PartitionInfo[],
  now: Date,
  retentionDays: number,
): readonly string[] => {
  return expired(partitions, now, retentionDays).map((p) => p.name);
};

const expired = (
  partitions: readonly PartitionInfo[],
  now: Date,
  retentionDays: number,
): readonly PartitionInfo[] => {
  const days = Math.floor(retentionDays);
  if (!(days > 0)) return [];
  const cutoff = startOfUtcDay(now).getTime() - days * DAY_MS;
  return partitions.filter((p) => p.upper.getTime() <= cutoff);
};

export const pgErrorCode = (err: unknown): string | undefined =>
  typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string'
    ? err.code
    : undefined;

const isPartitionOverlap = (err: unknown): boolean =>
  pgErrorCode(err) === INVALID_OBJECT_DEFINITION && String(err).includes('would overlap');

const literal = (at: Date): string => `'${at.toISOString()}'`;

/**
 * Partition DDL queues for a lock on the parent, and every INSERT then queues
 * behind it. The timeout bounds that stall when a long read holds the table;
 * the statement fails and the next maintenance run tries again.
 */
const runDdl = async (sql: Sql, statement: string): Promise<void> => {
  await sql.begin(async (tx) => {
    await tx.unsafe(`SET LOCAL lock_timeout = '${DDL_LOCK_TIMEOUT}'`);
    await tx.unsafe(statement);
  });
};

const tableKind = async (sql: Sql): Promise<string | null> => {
  const rows = await sql<{ relkind: string }[]>`
    SELECT relkind FROM pg_class WHERE oid = to_regclass('messages_log')
  `;
  return rows[0]?.relkind ?? null;
};

/**
 * Turns an unpartitioned `messages_log` into the first partition of a new
 * partitioned parent. Metadata-only apart from one scan of the row heap: the
 * bodies in TOAST are not read or rewritten. No-op when the table is already
 * partitioned or does not exist.
 *
 * HACK: one-time migration for tables created before #194, remove once no
 * deployment still has a `messages_log_legacy` partition.
 */
export const adoptLegacyTable = async (sql: Sql, now: Date): Promise<Date | null> => {
  if ((await tableKind(sql)) !== 'r') return null;
  return sql.begin(async (tx) => {
    await tx.unsafe(`SET LOCAL lock_timeout = '${ADOPTION_LOCK_TIMEOUT}'`);
    await tx`LOCK TABLE messages_log IN ACCESS EXCLUSIVE MODE`;
    const newest = await tx<{ newest: Date | null }[]>`SELECT max(ts) AS newest FROM messages_log`;
    const latest = Math.max(now.getTime(), newest[0]?.newest?.getTime() ?? 0);
    const cutover = new Date(startOfUtcDay(new Date(latest)).getTime() + DAY_MS);
    await tx.unsafe(`ALTER TABLE messages_log RENAME TO ${LEGACY_PARTITION}`);
    const indexes = await tx<{ name: string }[]>`
      SELECT ci.relname AS name
        FROM pg_index x JOIN pg_class ci ON ci.oid = x.indexrelid
       WHERE x.indrelid = to_regclass(${LEGACY_PARTITION})
    `;
    for (const { name } of indexes) {
      await tx`ALTER INDEX ${tx(name)} RENAME TO ${tx(`${name}_legacy`)}`;
    }
    await tx.unsafe(
      `CREATE TABLE messages_log (LIKE ${LEGACY_PARTITION} INCLUDING DEFAULTS) PARTITION BY RANGE (ts)`,
    );
    await tx.unsafe(
      `ALTER TABLE messages_log ATTACH PARTITION ${LEGACY_PARTITION} FOR VALUES FROM (MINVALUE) TO (${literal(cutover)})`,
    );
    return cutover;
  });
};

/** Creates the partition for `from`'s UTC day and the `daysAhead` days after it. */
export const ensurePartitions = async (
  sql: Sql,
  from: Date,
  daysAhead: number = PARTITIONS_AHEAD,
): Promise<void> => {
  const existing = await listPartitions(sql);
  const today = startOfUtcDay(from).getTime();
  for (let i = 0; i <= daysAhead; i++) {
    const from = new Date(today + i * DAY_MS);
    const to = new Date(today + (i + 1) * DAY_MS);
    const name = partitionName(from);
    // The adopted legacy partition ends at a UTC midnight after the cut-over,
    // so it already covers the first day or two of this window.
    const covered = existing.some(
      (p) => p.name === name || (p.name === LEGACY_PARTITION && p.upper.getTime() > from.getTime()),
    );
    if (covered) continue;
    try {
      await runDdl(
        sql,
        `CREATE TABLE IF NOT EXISTS ${name} PARTITION OF messages_log FOR VALUES FROM (${literal(from)}) TO (${literal(to)})`,
      );
    } catch (err) {
      if (!isPartitionOverlap(err)) throw err;
    }
  }
};

export const listPartitions = async (sql: Sql): Promise<readonly PartitionInfo[]> => {
  const rows = await sql<{ schema: string; name: string; upper: Date | null }[]>`
    SELECT n.nspname AS schema, c.relname AS name,
           (regexp_match(pg_get_expr(c.relpartbound, c.oid), 'TO \\(''([^'']+)''\\)'))[1]::timestamptz AS upper
      FROM pg_inherits i
      JOIN pg_class c ON c.oid = i.inhrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE i.inhparent = to_regclass('messages_log')
  `;
  return rows.flatMap((r) => (r.upper ? [{ schema: r.schema, name: r.name, upper: r.upper }] : []));
};

export const dropExpiredPartitions = async (
  sql: Sql,
  now: Date,
  retentionDays: number,
): Promise<readonly string[]> => {
  const dropped = expired(await listPartitions(sql), now, retentionDays);
  for (const p of dropped) {
    await sql.begin(async (tx) => {
      await tx.unsafe(`SET LOCAL lock_timeout = '${DDL_LOCK_TIMEOUT}'`);
      await tx`DROP TABLE IF EXISTS ${tx(`${p.schema}.${p.name}`)}`;
    });
  }
  return dropped.map((p) => p.name);
};
