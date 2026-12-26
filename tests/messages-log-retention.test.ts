import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import type { MessageLogRecord } from '../src/usage/messages-log.js';
import {
  expiredPartitions,
  partitionName,
  startOfUtcDay,
} from '../src/usage/messages-log-partitions.js';
import { createPostgresMessageLogStore } from '../src/usage/messages-log-postgres.js';

const DAY_MS = 86_400_000;
const at = (iso: string): Date => new Date(iso);

describe('messages_log partitions — naming and expiry', () => {
  test('a partition is named after its UTC day', () => {
    expect(partitionName(startOfUtcDay(at('2026-03-05T23:59:59Z')))).toBe('messages_log_p20260305');
    expect(startOfUtcDay(at('2026-03-05T00:00:00+09:00')).toISOString()).toBe(
      '2026-03-04T00:00:00.000Z',
    );
  });

  test('a partition expires once its whole range is older than the retention', () => {
    const partitions = [
      { schema: 'public', name: 'old', upper: at('2026-03-03T00:00:00Z') },
      { schema: 'public', name: 'edge', upper: at('2026-03-04T00:00:00Z') },
      { schema: 'public', name: 'kept', upper: at('2026-03-05T00:00:00Z') },
    ];
    expect(expiredPartitions(partitions, at('2026-03-11T15:00:00Z'), 7)).toEqual(['old', 'edge']);
    expect(expiredPartitions(partitions, at('2026-03-11T15:00:00Z'), 0)).toEqual([]);
    expect(expiredPartitions(partitions, at('2026-03-11T15:00:00Z'), 0.5)).toEqual([]);
  });
});

const baseUrl = process.env.TEST_DATABASE_URL;

describe.skipIf(!baseUrl)('messages_log retention against Postgres', () => {
  const suffix = crypto.randomUUID().replaceAll('-', '');
  const database = `retention_test_${suffix}`;
  const freshDatabase = `retention_fresh_${suffix}`;
  const urlFor = (name: string): string => {
    const u = new URL(baseUrl as string);
    u.pathname = `/${name}`;
    return u.toString();
  };
  const url = (): string => urlFor(database);
  const entry = (ts: Date): MessageLogRecord => ({
    id: crypto.randomUUID(),
    ts,
    userName: 'alice',
    model: 'm',
    status: 200,
    streaming: true,
    durationMs: 1,
    inputTokens: 1,
    outputTokens: 1,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    serviceTier: null,
    stopReason: null,
    clientIp: null,
    userAgent: null,
    requestBody: { messages: [{ role: 'user', content: 'hi' }] },
    responseBody: null,
    errorMessage: null,
    servedBy: null,
    bypassMetadata: null,
    source: null,
    archivedAt: null,
    archiveKey: null,
  });
  const partitionOf = async (id: string): Promise<string | undefined> => {
    const sql = postgres(url(), { max: 1 });
    try {
      const rows = await sql<{ part: string }[]>`
        SELECT tableoid::regclass::text AS part FROM messages_log WHERE id = ${id}
      `;
      return rows[0]?.part;
    } finally {
      await sql.end();
    }
  };

  beforeAll(async () => {
    const admin = postgres(baseUrl as string, { max: 1 });
    await admin.unsafe(`CREATE DATABASE ${database}`);
    await admin.unsafe(`CREATE DATABASE ${freshDatabase}`);
    await admin.end();
    const sql = postgres(url(), { max: 1 });
    // Frozen copy of the table as the oldest deployments created it.
    await sql.unsafe(`
      CREATE TABLE messages_log (
        id UUID PRIMARY KEY, ts TIMESTAMPTZ NOT NULL, user_name TEXT NOT NULL, model TEXT,
        status SMALLINT NOT NULL, streaming BOOLEAN NOT NULL, duration_ms INTEGER NOT NULL,
        input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0, cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
        service_tier TEXT, stop_reason TEXT, client_ip TEXT, user_agent TEXT,
        request_body JSONB NOT NULL, response_body JSONB, preview TEXT NOT NULL DEFAULT '',
        error_message TEXT
      );
      CREATE INDEX idx_messages_log_ts ON messages_log (ts DESC);
      INSERT INTO messages_log (id, ts, user_name, status, streaming, duration_ms, request_body)
      VALUES ('00000000-0000-4000-8000-000000000001', '2026-03-01T10:00:00Z', 'alice', 200, true, 1, '{}');
    `);
    await sql.end();
  });

  afterAll(async () => {
    const admin = postgres(baseUrl as string, { max: 1 });
    await admin.unsafe(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
    await admin.unsafe(`DROP DATABASE IF EXISTS ${freshDatabase} WITH (FORCE)`);
    await admin.end();
  });

  test('a fresh database gets a partitioned table that takes writes and finds a row by id', async () => {
    const clock = at('2026-03-10T23:59:00Z');
    const store = await createPostgresMessageLogStore({
      databaseUrl: urlFor(freshDatabase),
      retentionDays: 7,
      now: () => clock,
    });
    const today = entry(clock);
    await store.record(today);
    expect((await store.get(today.id))?.id).toBe(today.id);
    expect((await store.list({ limit: 10 })).map((r) => r.id)).toEqual([today.id]);
    await store.close?.();

    const sql = postgres(urlFor(freshDatabase), { max: 1 });
    const kind = await sql<{ relkind: string }[]>`
      SELECT relkind FROM pg_class WHERE oid = to_regclass('messages_log')
    `;
    const indexed = await sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM pg_indexes
       WHERE tablename = 'messages_log_p20260310' AND indexdef LIKE '%(id)%'
    `;
    await sql.end();
    expect(kind[0]?.relkind).toBe('p');
    expect(indexed[0]?.n).toBe(1);
  });

  test('an unpartitioned table becomes the first partition, then ages out as one unit', async () => {
    let clock = at('2026-03-10T12:00:00Z');
    const open = () =>
      createPostgresMessageLogStore({ databaseUrl: url(), retentionDays: 7, now: () => clock });

    let store = await open();
    const legacyId = '00000000-0000-4000-8000-000000000001';
    expect((await store.get(legacyId))?.userName).toBe('alice');
    expect(await partitionOf(legacyId)).toBe('messages_log_legacy');

    const nextDay = entry(new Date(clock.getTime() + DAY_MS));
    await store.record(nextDay);
    expect(await partitionOf(nextDay.id)).toBe('messages_log_p20260311');

    const unprepared = entry(new Date(clock.getTime() + 30 * DAY_MS));
    await store.record(unprepared);
    expect(await partitionOf(unprepared.id)).toBe('messages_log_p20260409');
    await store.close?.();

    clock = at('2026-03-17T12:00:00Z');
    store = await open();
    expect(await store.get(legacyId)).not.toBeNull();
    await store.close?.();

    clock = at('2026-03-18T00:30:00Z');
    store = await open();
    expect(await store.get(legacyId)).toBeNull();
    expect((await store.get(nextDay.id))?.id).toBe(nextDay.id);
    await store.close?.();
  });
});
