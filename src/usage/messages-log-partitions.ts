import type postgres from 'postgres';

type Sql = postgres.Sql;

const DAY_MS = 86_400_000;
const PARTITIONS_AHEAD = 2;
const PARTITION_OVERLAP = '42P17';

export const LEGACY_PARTITION = 'messages_log_legacy';

export interface PartitionInfo {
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
  if (!(retentionDays > 0)) return [];
  const cutoff = startOfUtcDay(now).getTime() - Math.floor(retentionDays) * DAY_MS;
  return partitions.filter((p) => p.upper.getTime() <= cutoff).map((p) => p.name);
};

const literal = (at: Date): string => `'${at.toISOString()}'`;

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
 */
export const adoptLegacyTable = async (sql: Sql, now: Date): Promise<boolean> => {
  if ((await tableKind(sql)) !== 'r') return false;
  await sql.begin(async (tx) => {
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
  });
  return true;
};

export const ensurePartitions = async (sql: Sql, now: Date): Promise<void> => {
  const today = startOfUtcDay(now).getTime();
  for (let i = 0; i <= PARTITIONS_AHEAD; i++) {
    const from = new Date(today + i * DAY_MS);
    const to = new Date(today + (i + 1) * DAY_MS);
    try {
      await sql.unsafe(
        `CREATE TABLE IF NOT EXISTS ${partitionName(from)} PARTITION OF messages_log FOR VALUES FROM (${literal(from)}) TO (${literal(to)})`,
      );
    } catch (err) {
      if ((err as { code?: string }).code !== PARTITION_OVERLAP) throw err;
    }
  }
};

export const listPartitions = async (sql: Sql): Promise<readonly PartitionInfo[]> => {
  const rows = await sql<{ name: string; upper: Date | null }[]>`
    SELECT c.relname AS name,
           (regexp_match(pg_get_expr(c.relpartbound, c.oid), 'TO \\(''([^'']+)''\\)'))[1]::timestamptz AS upper
      FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
     WHERE i.inhparent = to_regclass('messages_log')
  `;
  return rows.flatMap((r) => (r.upper ? [{ name: r.name, upper: r.upper }] : []));
};

export const dropExpiredPartitions = async (
  sql: Sql,
  now: Date,
  retentionDays: number,
): Promise<readonly string[]> => {
  const expired = expiredPartitions(await listPartitions(sql), now, retentionDays);
  for (const name of expired) {
    await sql`DROP TABLE IF EXISTS ${sql(name)}`;
  }
  return expired;
};
