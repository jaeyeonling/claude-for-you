import postgres from "postgres";
import type {
  ListFilters,
  MessageLogRecord,
  MessageLogStore,
  MessageLogSummary,
  MessageSource,
  ResponseBody,
} from "./messages-log.js";
import { extractPreview, sanitizeJsonValue } from "./messages-log.js";
import type { ArchivableRow, ArchiveSource } from "./messages-log-archive.js";
import {
  adoptLegacyTable,
  dropExpiredPartitions,
  ensurePartitions,
  pgErrorCode,
} from "./messages-log-partitions.js";
import { log } from "../lib/logger.js";

const MAINTENANCE_INTERVAL_MS = 60 * 60 * 1000;
const NO_PARTITION_FOR_ROW = "23514";

/**
 * Postgres-backed MessageLogStore.
 *
 * Schema: one row per `/v1/messages` call, with full request/response JSON.
 * Writes are fire-and-forget from the proxy (see `proxy/messages.ts`) — a DB
 * outage must NOT break user-visible traffic.
 *
 * Row size note: with 1M-context bodies a single row can be multiple MB, so
 * the table is range-partitioned by UTC day and whole partitions older than
 * `retentionDays` are dropped (#194). Dropping returns the space at once and
 * leaves no dead TOAST tuples for autovacuum to walk.
 *
 * postgres.js pool sized at 2: writes are mostly serialized (single proxy
 * container) and admin queries are rare. Bumping the pool buys little while
 * the per-key concurrency cap (`MAX_CONCURRENT_REQUESTS_PER_KEY`) already
 * keeps inflight work small.
 */

export interface PostgresMessageLogStoreParams {
  readonly databaseUrl: string;
  /** Whole UTC days of rows to keep; 0 keeps everything. Defaults to 0. */
  readonly retentionDays?: number;
  readonly now?: () => Date;
}

interface DetailRow {
  readonly id: string;
  readonly ts: Date;
  readonly user_name: string;
  readonly model: string | null;
  readonly status: number;
  readonly streaming: boolean;
  readonly duration_ms: number;
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly cache_read_tokens: number;
  readonly cache_creation_tokens: number;
  readonly service_tier: string | null;
  readonly stop_reason: string | null;
  readonly client_ip: string | null;
  readonly user_agent: string | null;
  readonly request_body: unknown;
  readonly response_body: ResponseBody | null;
  readonly error_message: string | null;
  readonly served_by: string | null;
  readonly bypass_metadata: unknown;
  readonly source: MessageSource | null;
  readonly archived_at: Date | null;
  readonly archive_key: string | null;
}

interface SummaryRow {
  readonly id: string;
  readonly ts: Date;
  readonly user_name: string;
  readonly model: string | null;
  readonly status: number;
  readonly streaming: boolean;
  readonly duration_ms: number;
  readonly input_tokens: number;
  readonly output_tokens: number;
  readonly service_tier: string | null;
  readonly preview: string;
  readonly source: MessageSource | null;
}

const toSummary = (r: SummaryRow): MessageLogSummary => ({
  id: r.id,
  ts: r.ts,
  userName: r.user_name,
  model: r.model,
  status: r.status,
  streaming: r.streaming,
  durationMs: r.duration_ms,
  inputTokens: r.input_tokens,
  outputTokens: r.output_tokens,
  serviceTier: r.service_tier,
  preview: r.preview,
  source: r.source ?? null,
});

const toRecord = (r: DetailRow): MessageLogRecord => ({
  id: r.id,
  ts: r.ts,
  userName: r.user_name,
  model: r.model,
  status: r.status,
  streaming: r.streaming,
  durationMs: r.duration_ms,
  inputTokens: r.input_tokens,
  outputTokens: r.output_tokens,
  cacheReadTokens: r.cache_read_tokens,
  cacheCreationTokens: r.cache_creation_tokens,
  serviceTier: r.service_tier,
  stopReason: r.stop_reason,
  clientIp: r.client_ip,
  userAgent: r.user_agent,
  requestBody: r.request_body,
  responseBody: r.response_body,
  errorMessage: r.error_message,
  servedBy: r.served_by,
  bypassMetadata: r.bypass_metadata,
  source: r.source ?? null,
  archivedAt: r.archived_at ?? null,
  archiveKey: r.archive_key ?? null,
});

export const createPostgresMessageLogStore = async (
  params: PostgresMessageLogStoreParams,
): Promise<MessageLogStore> => {
  const sql = postgres(params.databaseUrl, {
    max: 2,
    idle_timeout: 30,
    connect_timeout: 10,
    onnotice: () => {},
  });

  const now = params.now ?? (() => new Date());
  const retentionDays = params.retentionDays ?? 0;

  // Order matters: on a deployment that predates #194 the CREATE is a no-op,
  // the ALTERs bring the unpartitioned table up to date, adoption clones that
  // shape into the partitioned parent, and only then can the parent's indexes
  // be created (they attach the adopted partition's existing ones).
  await ensureSchema(sql);
  const cutover = await adoptLegacyTable(sql, now());
  if (cutover) {
    log.info(
      `[messages-log] attached the unpartitioned table as the first partition, covering rows before ${cutover.toISOString()}`,
    );
    if (cutover.getTime() - now().getTime() > 2 * 24 * 60 * 60 * 1000) {
      log.warn(
        "[messages-log] the adopted table holds rows dated in the future, so its partition covers every day until then: " +
          "no daily partition is created and nothing expires before that date",
      );
    }
  }
  await ensureIndexes(sql);
  const maintain = async (): Promise<void> => {
    try {
      await ensurePartitions(sql, now());
    } finally {
      for (const name of await dropExpiredPartitions(sql, now(), retentionDays)) {
        log.info(`[messages-log] dropped expired partition ${name}`);
      }
    }
  };
  let maintaining = false;
  const maintainSafely = async (): Promise<void> => {
    if (maintaining) return;
    maintaining = true;
    try {
      await maintain();
    } catch (err) {
      log.warn(`[messages-log] partition maintenance failed: ${String(err)}`);
    } finally {
      maintaining = false;
    }
  };
  await maintainSafely();
  const maintenanceTimer = setInterval(() => void maintainSafely(), MAINTENANCE_INTERVAL_MS);
  maintenanceTimer.unref();

  return Object.freeze({
    async record(entry: MessageLogRecord): Promise<void> {
      // Strip NUL (U+0000) before handing off to JSONB. Postgres TEXT/JSONB
      // cannot store NUL and rejects the entire row with `unsupported Unicode
      // escape sequence`. Replacement is intentionally visible (U+FFFD) so
      // admin operators can spot tainted payloads in the dashboard.
      const safeRequestBody = sanitizeJsonValue(entry.requestBody);
      const safeResponseBody =
        entry.responseBody === null
          ? null
          : sanitizeJsonValue(entry.responseBody);
      const safeBypassMetadata =
        entry.bypassMetadata === null || entry.bypassMetadata === undefined
          ? null
          : sanitizeJsonValue(entry.bypassMetadata);
      // Extract preview *after* sanitize. The `preview` TEXT column is subject
      // to the same NUL rejection as JSONB, and a NUL anywhere in the last
      // user message would otherwise leak into the column unsanitized.
      const preview = extractPreview(safeRequestBody);
      // `as never`: postgres.js `sql.json` is typed to accept its own
      // SerializableParameter set, not `unknown`. Our sanitizer returns
      // `unknown` by contract (it operates over arbitrary JSON shapes).
      // The runtime contract is JSON-serializable, so the cast is sound.
      const insert = () => sql`
        INSERT INTO messages_log (
          id, ts, user_name, model, status, streaming, duration_ms,
          input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
          service_tier, stop_reason, client_ip, user_agent,
          request_body, response_body, preview, error_message,
          served_by, bypass_metadata, source
        ) VALUES (
          ${entry.id}, ${entry.ts}, ${entry.userName}, ${entry.model}, ${entry.status},
          ${entry.streaming}, ${entry.durationMs},
          ${entry.inputTokens}, ${entry.outputTokens},
          ${entry.cacheReadTokens}, ${entry.cacheCreationTokens},
          ${entry.serviceTier}, ${entry.stopReason}, ${entry.clientIp}, ${entry.userAgent},
          ${sql.json(safeRequestBody as never)},
          ${safeResponseBody === null ? null : sql.json(safeResponseBody as never)},
          ${preview},
          ${entry.errorMessage},
          ${entry.servedBy},
          ${safeBypassMetadata === null ? null : sql.json(safeBypassMetadata as never)},
          ${entry.source ?? null}
        )
      `;
      try {
        await insert();
      } catch (err) {
        if (pgErrorCode(err) !== NO_PARTITION_FOR_ROW) throw err;
        await ensurePartitions(sql, entry.ts, 0);
        await insert();
      }
    },

    async list(filters: ListFilters): Promise<readonly MessageLogSummary[]> {
      // Optional filters expressed via NULL-coalescing: each predicate is a
      // no-op when its parameter is null. PG planner handles this fine and
      // we avoid runtime fragment composition.
      const userName = filters.userName ?? null;
      const model = filters.model ?? null;
      const statusClass = filters.statusClass ?? "all";
      const source = filters.source ?? null;
      const search =
        filters.search && filters.search.length > 0 ? filters.search : null;
      const before = filters.before ?? null;
      const limit = Math.max(1, Math.min(filters.limit, 500));

      const rows = await sql<SummaryRow[]>`
        SELECT id, ts, user_name, model, status, streaming, duration_ms,
               input_tokens, output_tokens, service_tier, preview, source
          FROM messages_log
         WHERE (${userName}::text IS NULL OR user_name = ${userName})
           AND (${model}::text IS NULL OR model = ${model})
           AND (${statusClass}::text = 'all'
                OR (${statusClass}::text = 'success' AND status >= 200 AND status < 300)
                OR (${statusClass}::text = 'error'   AND status >= 400))
           AND (${source}::text IS NULL OR source = ${source})
           AND (${search}::text IS NULL OR preview ILIKE '%' || ${search}::text || '%')
           AND (${before}::timestamptz IS NULL OR ts < ${before})
         ORDER BY ts DESC
         LIMIT ${limit}
      `;
      return rows.map(toSummary);
    },

    async get(id: string): Promise<MessageLogRecord | null> {
      const rows = await sql<DetailRow[]>`
        SELECT id, ts, user_name, model, status, streaming, duration_ms,
               input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
               service_tier, stop_reason, client_ip, user_agent,
               request_body, response_body, error_message,
               served_by, bypass_metadata, source, archived_at, archive_key
          FROM messages_log
         WHERE id = ${id}
      `;
      const first = rows[0];
      return first ? toRecord(first) : null;
    },

    async close(): Promise<void> {
      clearInterval(maintenanceTimer);
      await sql.end({ timeout: 5 });
    },
  });
};

const ensureSchema = async (sql: postgres.Sql): Promise<void> => {
  await sql`
    CREATE TABLE IF NOT EXISTS messages_log (
      id UUID NOT NULL,
      ts TIMESTAMPTZ NOT NULL,
      user_name TEXT NOT NULL,
      model TEXT,
      status SMALLINT NOT NULL,
      streaming BOOLEAN NOT NULL,
      duration_ms INTEGER NOT NULL,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
      service_tier TEXT,
      stop_reason TEXT,
      client_ip TEXT,
      user_agent TEXT,
      -- Nullable since #150: archiving nulls the bodies in place and keeps the
      -- row as a queryable stub. Writers always populate request_body, so a
      -- NULL here means exactly one thing — "archived, see archive_key".
      request_body JSONB,
      response_body JSONB,
      preview TEXT NOT NULL DEFAULT '',
      error_message TEXT,
      served_by TEXT,
      bypass_metadata JSONB
    ) PARTITION BY RANGE (ts)
  `;
  // Idempotent ALTERs for older deployments (table predates the column).
  // IF NOT EXISTS keeps the create path above and the migration path here
  // converging on the same shape; PG ignores the no-op on fresh tables. On the
  // partitioned parent an ADD COLUMN cascades to every partition.
  await sql`ALTER TABLE messages_log ADD COLUMN IF NOT EXISTS served_by TEXT`;
  await sql`ALTER TABLE messages_log ADD COLUMN IF NOT EXISTS bypass_metadata JSONB`;
  // Failure-origin classifier (issue #144). NULL on rows written before it.
  await sql`ALTER TABLE messages_log ADD COLUMN IF NOT EXISTS source TEXT`;
  // Cold-storage archival (issue #150). archived_at NULL = bodies still here.
  await sql`ALTER TABLE messages_log ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ`;
  await sql`ALTER TABLE messages_log ADD COLUMN IF NOT EXISTS archive_key TEXT`;
  // Existing deployments created request_body as NOT NULL. The archiver's
  // `SET request_body = NULL` would fail that constraint with 23502 on every
  // batch — and because the archiver runs unattended, that failure would look
  // like "archiving mysteriously does nothing" while the table keeps growing.
  // Idempotent: a no-op once the column is already nullable.
  await sql`ALTER TABLE messages_log ALTER COLUMN request_body DROP NOT NULL`;
};

const ensureIndexes = async (sql: postgres.Sql): Promise<void> => {
  await sql`CREATE INDEX IF NOT EXISTS idx_messages_log_id ON messages_log (id)`;
  // Indexes: ts-desc is the dashboard's default scan; (user, ts) accelerates
  // per-user views; status-partial gates the "errors only" filter without
  // bloating the index for the 2xx majority.
  await sql`CREATE INDEX IF NOT EXISTS idx_messages_log_ts ON messages_log (ts DESC)`;
  await sql`CREATE INDEX IF NOT EXISTS idx_messages_log_user_ts ON messages_log (user_name, ts DESC)`;
  await sql`CREATE INDEX IF NOT EXISTS idx_messages_log_status_ts ON messages_log (status, ts DESC) WHERE status >= 400`;
  // Partial index for the `source` dashboard filter (#144) — mirrors the
  // status-partial pattern. NULL (legacy rows / the null-store's absence) is
  // excluded since the filter never queries it. Justified now because #145
  // will aggregate proxy-vs-upstream counts over this column.
  await sql`CREATE INDEX IF NOT EXISTS idx_messages_log_source_ts ON messages_log (source, ts DESC) WHERE source IS NOT NULL`;
  // Archiver scan index (#150): the job asks exactly one question — "oldest
  // rows still holding their bodies". ASC (not DESC like the others) because it
  // walks from the tail, and partial on `archived_at IS NULL` so the index
  // shrinks as rows are archived instead of growing with the table forever.
  await sql`CREATE INDEX IF NOT EXISTS idx_messages_log_unarchived_ts ON messages_log (ts) WHERE archived_at IS NULL`;

  // `preview ILIKE '%foo%'` has a leading-wildcard pattern that a plain B-tree
  // can't help with. pg_trgm + GIN gives us proper sub-string acceleration —
  // without it the admin search scans the full table once it grows past
  // toy size. CREATE EXTENSION may require superuser; failure is non-fatal
  // (search still works, just slower).
  try {
    await sql`CREATE EXTENSION IF NOT EXISTS pg_trgm`;
    await sql`CREATE INDEX IF NOT EXISTS idx_messages_log_preview_trgm ON messages_log USING gin (preview gin_trgm_ops)`;
  } catch {
    // No-op: pg_trgm not available or insufficient privileges. ILIKE search
    // falls back to a seq scan, which is fine until the table grows large.
  }
};

/**
 * Postgres side of the cold-storage archiver (#150). Separate factory, separate
 * connection: the archiver runs as its own short-lived process (host cron →
 * one-shot container), so it must not depend on the serving app's pool — and
 * conversely the serving app must never be able to reach these two statements.
 *
 * `max: 1` because the archiver is strictly sequential by design; a pool would
 * only invite someone to parallelize it later, which is exactly what a database
 * that has already filled its volume once does not need.
 */
export const createPostgresArchiveSource = async (
  params: Pick<PostgresMessageLogStoreParams, "databaseUrl">,
): Promise<ArchiveSource & { close(): Promise<void> }> => {
  const sql = postgres(params.databaseUrl, {
    max: 1,
    idle_timeout: 30,
    connect_timeout: 10,
  });

  return Object.freeze({
    async selectBatch(cutoff: Date, limit: number): Promise<readonly ArchivableRow[]> {
      // ORDER BY ts ASC — walk the oldest first so a backlog drains in a
      // predictable order and each run's `dt=` partitions are contiguous.
      // Matches idx_messages_log_unarchived_ts (partial, ASC).
      const rows = await sql<DetailRow[]>`
        SELECT id, ts, user_name, model, status, streaming, duration_ms,
               input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
               service_tier, stop_reason, client_ip, user_agent,
               request_body, response_body, error_message,
               served_by, bypass_metadata, source, archived_at, archive_key
          FROM messages_log
         WHERE archived_at IS NULL
           AND ts < ${cutoff}
         ORDER BY ts ASC
         LIMIT ${limit}
      `;
      return rows.map(toRecord);
    },

    async markArchived(ids: readonly string[], archiveKey: string, at: Date): Promise<void> {
      if (ids.length === 0) return;
      // `archived_at IS NULL` in the WHERE clause makes this idempotent: a
      // retry after a partial failure cannot re-stamp rows that already point
      // at an earlier object, so a row's archive_key never silently moves.
      await sql`
        UPDATE messages_log
           SET request_body = NULL,
               response_body = NULL,
               archived_at = ${at},
               archive_key = ${archiveKey}
         WHERE id IN ${sql(ids as string[])}
           AND archived_at IS NULL
      `;
    },

    async close(): Promise<void> {
      await sql.end({ timeout: 5 });
    },
  });
};
