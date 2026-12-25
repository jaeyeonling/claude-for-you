import { describe, expect, test, beforeEach, afterEach } from 'bun:test';
import { mkdtemp, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { composeApp } from '../src/app.js';
import type { AppConfig } from '../src/config.js';

let workdir: string;
beforeEach(async () => {
  workdir = await mkdtemp(join(tmpdir(), 'cfy-app-'));
  await mkdir(join(workdir, 'data'), { recursive: true });
});
afterEach(async () => {
  await rm(workdir, { recursive: true, force: true });
});

const VALID_KEY = '0123456789abcdef0123456789abcdef';

const baseConfig = (overrides: Partial<AppConfig> = {}): AppConfig =>
  Object.freeze({
    port: 0,
    host: '127.0.0.1',
    oauth: Object.freeze({
      refreshToken: `sk-ant-ort01-${'a'.repeat(80)}`,
      accessToken: null,
      expiresAt: 0,
    }),
    tokenStorePath: join(workdir, 'data', 'tokens.json'),
    apiKeys: [{ name: 'alice', key: VALID_KEY }],
    apiKeysFilePath: null,
    dailyTokenLimitPerKey: 0,
    databaseUrl: null, // in-memory tracker — no DB needed for these tests
    globalSubscriptionThresholdTokens: 0,
    maxConcurrentRequests: 8,
    perIpRateLimitPerSecond: 0,
    pacingMinGapMs: 0,
    accountUuidOverride: 'test-uuid',
    accountsPath: join(workdir, 'data', 'accounts.json'),
    canaryPercent: 0,
    discordWebhookUrl: null,
    slackWebhookUrl: null,
    logLevel: 'error',
    ...overrides,
  });

describe('composeApp', () => {
  test('returns a Hono app whose /healthz responds 200', async () => {
    const { app, dispose } = await composeApp(baseConfig());
    try {
      const res = await app.request('/healthz');
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
    } finally {
      await dispose();
    }
  });

  test('/admin without credentials is 401', async () => {
    const { app, dispose } = await composeApp(baseConfig());
    try {
      const res = await app.request('/admin');
      expect(res.status).toBe(401);
      expect(res.headers.get('www-authenticate')).toContain('Basic');
    } finally {
      await dispose();
    }
  });

  test('/admin with a valid api key returns the dashboard HTML', async () => {
    const { app, dispose } = await composeApp(baseConfig());
    try {
      const res = await app.request('/admin', {
        headers: { 'x-api-key': VALID_KEY },
      });
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain('claude-for-you · admin');
      expect(html).toContain('billing health');
      expect(html).toContain('oauth token rotation');
      expect(html).toContain('alert webhooks');
    } finally {
      await dispose();
    }
  });

  test('cross-origin POST to /admin/alerts/discord is rejected by CSRF guard', async () => {
    const { app, dispose } = await composeApp(baseConfig());
    try {
      const res = await app.request('http://proxy.example.com/admin/alerts/discord', {
        method: 'POST',
        headers: {
          'x-api-key': VALID_KEY,
          Origin: 'https://evil.example.com',
          'content-type': 'application/x-www-form-urlencoded',
        },
        body: 'url=',
      });
      expect(res.status).toBe(403);
    } finally {
      await dispose();
    }
  });

  test('/v1/messages without api key is 401', async () => {
    const { app, dispose } = await composeApp(baseConfig());
    try {
      const res = await app.request('/v1/messages', {
        method: 'POST',
        body: '{}',
        headers: { 'content-type': 'application/json' },
      });
      expect(res.status).toBe(401);
    } finally {
      await dispose();
    }
  });

  test('boots with no apiKeys + no apiKeysFilePath → throws ConfigError', async () => {
    expect(
      composeApp(baseConfig({ apiKeys: [] })),
    ).rejects.toThrow(/api-key store is empty/);
  });
});

describe('composeApp — /v1/messages releases the streaming hard-cap timer (#187)', () => {
  const HARD_CAP_MS = 20 * 60 * 1000;
  let originalFetch: typeof globalThis.fetch;
  let originalSetTimeout: typeof globalThis.setTimeout;
  let originalClearTimeout: typeof globalThis.clearTimeout;
  let pendingHardCaps: Set<unknown>;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    originalSetTimeout = globalThis.setTimeout;
    originalClearTimeout = globalThis.clearTimeout;
    pendingHardCaps = new Set();
    globalThis.setTimeout = ((fn: () => void, ms?: number, ...rest: unknown[]) => {
      const timer = originalSetTimeout(fn, ms, ...rest);
      if (ms === HARD_CAP_MS) pendingHardCaps.add(timer);
      return timer;
    }) as typeof globalThis.setTimeout;
    globalThis.clearTimeout = ((timer?: Parameters<typeof clearTimeout>[0]) => {
      pendingHardCaps.delete(timer);
      originalClearTimeout(timer);
    }) as typeof globalThis.clearTimeout;
  });
  afterEach(() => {
    for (const timer of pendingHardCaps) originalClearTimeout(timer as Parameters<typeof clearTimeout>[0]);
    globalThis.fetch = originalFetch;
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
  });

  const mockUpstream = (messagesResponse: () => Response): void => {
    globalThis.fetch = (async (url: string): Promise<Response> => {
      const u = String(url);
      if (u.includes('/v1/oauth/token')) {
        return Response.json({
          access_token: 'at-live-1',
          refresh_token: `sk-ant-ort01-${'c'.repeat(80)}`,
          expires_in: 3600,
        });
      }
      if (u.includes('/v1/messages')) return messagesResponse();
      throw new Error(`unexpected fetch: ${u}`);
    }) as typeof globalThis.fetch;
  };

  const postMessage = async (
    app: Awaited<ReturnType<typeof composeApp>>['app'],
    stream: boolean,
  ): Promise<Response> =>
    app.request('/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': VALID_KEY, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-5-6',
        max_tokens: 16,
        stream,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    });

  test('streaming: the timer is pending while the stream is open and cleared once it ends', async () => {
    let upstreamStream!: ReadableStreamDefaultController<Uint8Array>;
    mockUpstream(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              upstreamStream = controller;
              controller.enqueue(new TextEncoder().encode('event: x\ndata: {"type":"message_start"}\n\n'));
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        ),
    );
    const { app, dispose } = await composeApp(baseConfig());
    try {
      const res = await postMessage(app, true);
      expect(res.status).toBe(200);
      expect(pendingHardCaps.size).toBe(1);

      upstreamStream.close();
      await res.text();
      await new Promise((r) => originalSetTimeout(r, 20));
      expect(pendingHardCaps.size).toBe(0);
    } finally {
      await dispose();
    }
  });

  test('non-streaming: the timer is cleared once the body has been read', async () => {
    mockUpstream(() => Response.json({ type: 'message', content: [] }));
    const { app, dispose } = await composeApp(baseConfig());
    try {
      const res = await postMessage(app, false);
      expect(res.status).toBe(200);
      await res.text();
      expect(pendingHardCaps.size).toBe(0);
    } finally {
      await dispose();
    }
  });
});

describe('composeApp — /v1/messages streaming holds its concurrency slot (#190)', () => {
  let originalFetch: typeof globalThis.fetch;
  beforeEach(() => {
    originalFetch = globalThis.fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  const sse = (events: readonly string[]): Uint8Array =>
    new TextEncoder().encode(events.map((e) => `event: x\ndata: ${e}\n\n`).join(''));

  const mockStreamingUpstream = (): { endStream: (i: number) => void } => {
    const controllers: ReadableStreamDefaultController<Uint8Array>[] = [];
    globalThis.fetch = (async (url: string): Promise<Response> => {
      const u = String(url);
      if (u.includes('/v1/oauth/token')) {
        return Response.json({
          access_token: 'at-live-1',
          refresh_token: `sk-ant-ort01-${'c'.repeat(80)}`,
          expires_in: 3600,
        });
      }
      if (u.includes('/v1/messages')) {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controllers.push(controller);
            controller.enqueue(sse(['{"type":"message_start"}']));
          },
        });
        return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
      }
      throw new Error(`unexpected fetch: ${u}`);
    }) as typeof globalThis.fetch;
    return {
      endStream: (i) => {
        controllers[i]?.enqueue(sse(['{"type":"message_stop"}']));
        controllers[i]?.close();
      },
    };
  };

  const postMessage = (app: Awaited<ReturnType<typeof composeApp>>['app']): Promise<Response> =>
    Promise.resolve(
      app.request('/v1/messages', {
        method: 'POST',
        headers: { 'x-api-key': VALID_KEY, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'claude-sonnet-5-6',
          max_tokens: 16,
          stream: true,
          messages: [{ role: 'user', content: 'hi' }],
        }),
      }),
    );

  const untilAdmitted = async (send: () => Promise<Response>): Promise<Response> => {
    for (let attempt = 0; attempt < 200; attempt++) {
      const res = await send();
      if (res.status !== 429) return res;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error('slot was never released');
  };

  test('with cap=1 a second request is 429 while the first stream is open, and admitted once it ends', async () => {
    const upstream = mockStreamingUpstream();
    const { app, dispose } = await composeApp(baseConfig({ maxConcurrentRequests: 1 }));
    try {
      const first = await postMessage(app);
      expect(first.status).toBe(200);

      const second = await postMessage(app);
      expect(second.status).toBe(429);

      upstream.endStream(0);
      await first.text();

      const third = await untilAdmitted(() => postMessage(app));
      expect(third.status).toBe(200);
      upstream.endStream(1);
      await third.text();
    } finally {
      await dispose();
    }
  });

  test('with a 1MiB body budget a second request is 429 while the first stream is open', async () => {
    const upstream = mockStreamingUpstream();
    const { app, dispose } = await composeApp(baseConfig({ maxInflightBodyMb: 1 }));
    try {
      const big = JSON.stringify({
        model: 'claude-sonnet-5-6',
        max_tokens: 16,
        stream: true,
        messages: [{ role: 'user', content: 'x'.repeat(900 * 1024) }],
      });
      const send = (): Promise<Response> =>
        Promise.resolve(
          app.request('/v1/messages', {
            method: 'POST',
            headers: {
              'x-api-key': VALID_KEY,
              'content-type': 'application/json',
              'content-length': String(Buffer.byteLength(big)),
            },
            body: big,
          }),
        );
      const first = await send();
      expect(first.status).toBe(200);
      const second = await send();
      expect(second.status).toBe(429);
      expect(second.headers.get('retry-after')).toBe('2');

      let chunkedBodyRead = false;
      const chunked = await app.request('/v1/messages', {
        method: 'POST',
        headers: { 'x-api-key': VALID_KEY, 'content-type': 'application/json' },
        body: new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              chunkedBodyRead = true;
              controller.enqueue(new TextEncoder().encode('{}'));
              controller.close();
            },
          },
          { highWaterMark: 0 },
        ),
        duplex: 'half',
      } as RequestInit);
      expect(chunked.status).toBe(429);
      expect(chunkedBodyRead).toBe(false);

      upstream.endStream(0);
      await first.text();

      const third = await untilAdmitted(send);
      expect(third.status).toBe(200);
      upstream.endStream(1);
      await third.text();
    } finally {
      await dispose();
    }
  });
});
