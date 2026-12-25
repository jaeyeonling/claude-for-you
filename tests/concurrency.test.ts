import { describe, expect, test } from 'bun:test';
import { Hono } from 'hono';
import {
  createBodyBudgetLimiter,
  createConcurrencyLimiter,
  createPerKeyConcurrencyLimiter,
  holdSlotUntil,
} from '../src/proxy/concurrency.js';
import { DomainError } from '../src/lib/errors.js';

const slowHandler = (deferred: { resolve: () => void; promise: Promise<void> }) =>
  async () => {
    await deferred.promise;
    return new Response('ok');
  };

const defer = (): { resolve: () => void; promise: Promise<void> } => {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { resolve, promise };
};

const buildApp = (max: number, gate: ReturnType<typeof defer>): Hono => {
  const app = new Hono();
  app.use('*', createConcurrencyLimiter(max));
  app.get('/', slowHandler(gate));
  app.onError((err, c) => {
    if (err instanceof DomainError) return c.text(err.code, err.status as 429);
    return c.text('boom', 500);
  });
  return app;
};

describe('createConcurrencyLimiter', () => {
  test('max=0 is a no-op (unlimited)', async () => {
    const gate = defer();
    const app = buildApp(0, gate);
    gate.resolve();
    const res = await app.request('/');
    expect(res.status).toBe(200);
  });

  test('rejects with 429 once max in-flight is reached', async () => {
    const gate = defer();
    const app = buildApp(2, gate);
    // Two in-flight, neither resolved yet.
    const p1 = app.request('/');
    const p2 = app.request('/');
    // Yield once so the limiter middleware has run on p1+p2.
    await new Promise((r) => setImmediate(r));
    const blocked = await app.request('/');
    expect(blocked.status).toBe(429);
    expect(await blocked.text()).toBe('too_many_requests');
    gate.resolve();
    expect((await p1).status).toBe(200);
    expect((await p2).status).toBe(200);
  });

  test('releases the slot once a request finishes', async () => {
    const gate1 = defer();
    const app = buildApp(1, gate1);
    const p1 = app.request('/');
    await new Promise((r) => setImmediate(r));
    gate1.resolve();
    await p1;
    // Now the slot is free.
    const next = await app.request('/');
    expect(next.status).toBe(200);
  });
});

const buildPerKeyApp = (max: number, gate: ReturnType<typeof defer>): Hono => {
  const app = new Hono();
  // Stub user injection — mimics what the api-key middleware does in production.
  // Setting the typed `user` variable via `c.set` keeps the ContextVariableMap
  // contract intact, matching what api-key.ts does at runtime.
  app.use('*', async (c, next) => {
    const name = c.req.header('x-test-key') ?? 'anon';
    c.set('user', { name, role: 'user' });
    await next();
  });
  app.use('*', createPerKeyConcurrencyLimiter(max));
  app.get('/', slowHandler(gate));
  // Mirror the real onError header propagation so DomainError.headers
  // (e.g. Retry-After) survive into the test response.
  // NOTE: body shape diverges from production onError (`c.text(err.message)`
  // here vs `c.json({error:{type,message}})` in app.ts). The stub returns
  // plain text so individual tests can assert on the raw message — body
  // structure isn't what these tests cover; header propagation and status
  // are. The forbidden-header filter from app.ts is intentionally NOT
  // mirrored — these tests verify the limiter's contract with onError, not
  // onError's defensive sanitization (covered separately if needed).
  app.onError((err, c) => {
    if (err instanceof DomainError) {
      const res = c.text(err.message, err.status as 429);
      if (err.headers) {
        for (const [name, value] of Object.entries(err.headers)) {
          res.headers.set(name, value);
        }
      }
      return res;
    }
    return c.text('boom', 500);
  });
  return app;
};

describe('createPerKeyConcurrencyLimiter', () => {
  test('max=0 is a no-op (unlimited)', async () => {
    const gate = defer();
    const app = buildPerKeyApp(0, gate);
    gate.resolve();
    const res = await app.request('/');
    expect(res.status).toBe(200);
  });

  test('rejects with 429 when one key exceeds its per-key cap', async () => {
    const gate = defer();
    const app = buildPerKeyApp(1, gate);
    const p1 = app.request('/', { headers: { 'x-test-key': 'alice' } });
    await new Promise((r) => setImmediate(r));
    const blocked = await app.request('/', { headers: { 'x-test-key': 'alice' } });
    expect(blocked.status).toBe(429);
    const body = await blocked.text();
    // Generic message — must NOT echo the key identity in the error body.
    expect(body).toContain('per-key concurrency cap reached');
    expect(body).not.toContain('alice');
    // Retry-After header guides backoff-aware clients away from busy-loop retry.
    expect(blocked.headers.get('retry-after')).toBe('1');
    gate.resolve();
    expect((await p1).status).toBe(200);
  });

  test('other keys are not blocked by a busy key', async () => {
    // CRITICAL: alice and bob must hit the SAME limiter instance for this
    // test to actually verify per-key isolation. Sharing a single Hono app
    // means both requests pass through the same `inFlightByKey` Map.
    const gate = defer();
    const app = buildPerKeyApp(1, gate);
    // Alice fills her single slot first.
    const aliceP = app.request('/', { headers: { 'x-test-key': 'alice' } });
    await new Promise((r) => setImmediate(r));
    // Bob hits the SAME app — should pass even though alice is still in-flight,
    // because the per-key cap is per-bucket, not global.
    const bobP = app.request('/', { headers: { 'x-test-key': 'bob' } });
    // Yield once more so bob's middleware definitely runs (and its limiter
    // check happens) WHILE alice's slot is still held — without this, a
    // broken global-counter implementation could pass by accident if alice's
    // handler completes before bob's middleware is scheduled.
    await new Promise((r) => setImmediate(r));
    // Release the shared slow handler so both responses complete.
    gate.resolve();
    const [aliceRes, bobRes] = await Promise.all([aliceP, bobP]);
    expect(aliceRes.status).toBe(200);
    expect(bobRes.status).toBe(200);
  });

  test('releases the per-key slot once a request finishes', async () => {
    const gate1 = defer();
    const app = buildPerKeyApp(1, gate1);
    const p1 = app.request('/', { headers: { 'x-test-key': 'alice' } });
    await new Promise((r) => setImmediate(r));
    gate1.resolve();
    await p1;
    const next = await app.request('/', { headers: { 'x-test-key': 'alice' } });
    expect(next.status).toBe(200);
  });

  test('per-instance throttle state — new limiter starts fresh', async () => {
    // Each createPerKeyConcurrencyLimiter() owns its own WarnThrottle, so a
    // burst in one app's lifetime can't silence warns in a separately built
    // app. We can't easily intercept log.warn here, but we can verify the
    // observable contract: two fresh instances both correctly reject when
    // their independent caps are reached.
    const gate1 = defer();
    const gate2 = defer();
    const app1 = buildPerKeyApp(1, gate1);
    const app2 = buildPerKeyApp(1, gate2);

    const hold1 = app1.request('/', { headers: { 'x-test-key': 'alice' } });
    const hold2 = app2.request('/', { headers: { 'x-test-key': 'alice' } });
    await new Promise((r) => setImmediate(r));

    const blocked1 = await app1.request('/', { headers: { 'x-test-key': 'alice' } });
    const blocked2 = await app2.request('/', { headers: { 'x-test-key': 'alice' } });
    expect(blocked1.status).toBe(429);
    expect(blocked2.status).toBe(429);

    gate1.resolve();
    gate2.resolve();
    await Promise.all([hold1, hold2]);
  });
});

const tick = (): Promise<void> => new Promise((r) => setImmediate(r));

const withDomainErrors = (app: Hono): Hono => {
  app.onError((err, c) => {
    if (err instanceof DomainError) {
      const res = c.text(err.message, err.status as 429);
      for (const [name, value] of Object.entries(err.headers ?? {})) res.headers.set(name, value);
      return res;
    }
    return c.text('boom', 500);
  });
  return app;
};

describe('holdSlotUntil', () => {
  const buildStreamingApp = (
    limiter: ReturnType<typeof createConcurrencyLimiter>,
    streamEnd: Promise<void>,
  ): Hono => {
    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set('user', { name: c.req.header('x-test-key') ?? 'anon', role: 'user' });
      await next();
    });
    app.use('*', limiter);
    app.get('/stream', (c) => {
      holdSlotUntil(c, streamEnd);
      return c.text('headers sent');
    });
    app.get('/fail-after-hold', (c) => {
      holdSlotUntil(c, streamEnd);
      throw new Error('handler blew up');
    });
    return withDomainErrors(app);
  };

  test('global slot stays taken after the handler returns, until the stream ends', async () => {
    const end = defer();
    const app = buildStreamingApp(createConcurrencyLimiter(1), end.promise);
    expect((await app.request('/stream')).status).toBe(200);
    expect((await app.request('/stream')).status).toBe(429);
    end.resolve();
    await tick();
    expect((await app.request('/stream')).status).toBe(200);
  });

  test('per-key slot stays taken until the stream ends, other keys unaffected', async () => {
    const end = defer();
    const app = buildStreamingApp(createPerKeyConcurrencyLimiter(1), end.promise);
    const as = (key: string) => app.request('/stream', { headers: { 'x-test-key': key } });
    expect((await as('alice')).status).toBe(200);
    expect((await as('alice')).status).toBe(429);
    expect((await as('bob')).status).toBe(200);
    end.resolve();
    await tick();
    expect((await as('alice')).status).toBe(200);
  });

  test('a rejected stream-end promise still frees the slot', async () => {
    const app = buildStreamingApp(
      createConcurrencyLimiter(1),
      Promise.reject(new Error('upstream reset')),
    );
    expect((await app.request('/stream')).status).toBe(200);
    await tick();
    expect((await app.request('/stream')).status).toBe(200);
  });

  test('a handler that throws after registering a hold keeps the slot until the hold settles', async () => {
    const end = defer();
    const app = buildStreamingApp(createConcurrencyLimiter(1), end.promise);
    expect((await app.request('/fail-after-hold')).status).toBe(500);
    expect((await app.request('/stream')).status).toBe(429);
    end.resolve();
    await tick();
    expect((await app.request('/stream')).status).toBe(200);
  });
});

describe('holdSlotUntil — composition', () => {
  const withUser = (app: Hono): Hono => {
    app.use('*', async (c, next) => {
      c.set('user', { name: 'alice', role: 'user' });
      await next();
    });
    return app;
  };

  test('a second hold extends the first: the slot frees only when both settle', async () => {
    const first = defer();
    const second = defer();
    const app = withUser(new Hono());
    app.use('*', createConcurrencyLimiter(1));
    app.get('/', (c) => {
      holdSlotUntil(c, first.promise);
      holdSlotUntil(c, second.promise);
      return c.text('ok');
    });
    withDomainErrors(app);
    expect((await app.request('/')).status).toBe(200);
    second.resolve();
    await tick();
    expect((await app.request('/')).status).toBe(429);
    first.resolve();
    await tick();
    await tick();
    expect((await app.request('/')).status).toBe(200);
  });

  const tightLimiters = [
    { name: 'per-key slot', perKey: 1, global: 100, maxBytes: 1000, message: 'per-key' },
    { name: 'global slot', perKey: 100, global: 1, maxBytes: 1000, message: 'max concurrent requests reached' },
    { name: 'body charge', perKey: 100, global: 100, maxBytes: 10, message: 'body budget' },
  ];
  for (const tight of tightLimiters) {
    test(`composed limiters: the ${tight.name} stays taken until the hold settles`, async () => {
      const end = defer();
      const app = withUser(new Hono());
      app.use('*', createPerKeyConcurrencyLimiter(tight.perKey));
      app.use('*', createConcurrencyLimiter(tight.global));
      app.use(
        '*',
        createBodyBudgetLimiter({ maxBytes: tight.maxBytes, maxBytesPerKey: 0, maxRequestBytes: 100 }),
      );
      app.post('/', (c) => {
        holdSlotUntil(c, end.promise);
        return c.text('ok');
      });
      withDomainErrors(app);
      const send = () => app.request('/', { method: 'POST', headers: { 'content-length': '10' } });
      expect((await send()).status).toBe(200);
      const rejected = await send();
      expect(rejected.status).toBe(429);
      expect(await rejected.text()).toContain(tight.message);
      end.resolve();
      await tick();
      expect((await send()).status).toBe(200);
    });
  }

  test('a handler that throws after registering a hold keeps the slot until the hold settles', async () => {
    const end = defer();
    let calls = 0;
    const app = withUser(new Hono());
    app.use('*', createConcurrencyLimiter(1));
    app.get('/', (c) => {
      calls += 1;
      if (calls > 1) return c.text('ok');
      holdSlotUntil(c, end.promise);
      throw 'not an Error, so Hono rethrows it through the middleware';
    });
    withDomainErrors(app);
    await Promise.resolve(app.request('/')).catch(() => undefined);
    expect((await app.request('/')).status).toBe(429);
    end.resolve();
    await tick();
    expect((await app.request('/')).status).toBe(200);
  });

  test('a pending hold does not keep the request Context reachable', async () => {
    const end = defer();
    let collected = 0;
    const registry = new FinalizationRegistry<void>(() => {
      collected += 1;
    });
    const app = withUser(new Hono());
    app.use('*', createPerKeyConcurrencyLimiter(100));
    app.use('*', createConcurrencyLimiter(100));
    app.use('*', createBodyBudgetLimiter({ maxBytes: 1e9, maxBytesPerKey: 1e9, maxRequestBytes: 100 }));
    app.post('/', (c) => {
      registry.register(c, undefined);
      holdSlotUntil(c, end.promise);
      return c.text('ok');
    });
    for (let i = 0; i < 20; i++) {
      await app.request('/', { method: 'POST', headers: { 'content-length': '10' } });
    }
    for (let i = 0; i < 10 && collected < 20; i++) {
      Bun.gc(true);
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(collected).toBeGreaterThanOrEqual(18);
    end.resolve();
  });
});

describe('createConcurrencyLimiter — rejection shape', () => {
  test('the global 429 carries Retry-After', async () => {
    const end = defer();
    const app = new Hono();
    app.use('*', createConcurrencyLimiter(1));
    app.get('/', (c) => {
      holdSlotUntil(c, end.promise);
      return c.text('ok');
    });
    withDomainErrors(app);
    expect((await app.request('/')).status).toBe(200);
    const blocked = await app.request('/');
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('retry-after')).toBe('2');
    end.resolve();
  });
});

describe('createBodyBudgetLimiter', () => {
  const MB = 1024 * 1024;
  const buildBudgetApp = (
    opts: { maxBytes: number; maxBytesPerKey: number },
    streamEnd: Promise<void>,
  ): Hono => {
    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set('user', { name: c.req.header('x-test-key') ?? 'anon', role: 'user' });
      await next();
    });
    app.use('*', createBodyBudgetLimiter({ ...opts, maxRequestBytes: 32 * MB }));
    app.post('/', (c) => {
      holdSlotUntil(c, streamEnd);
      return c.text('ok');
    });
    return withDomainErrors(app);
  };
  const post = (app: Hono, bytes: number | null, key = 'alice') =>
    app.request('/', {
      method: 'POST',
      headers: {
        'x-test-key': key,
        ...(bytes === null ? {} : { 'content-length': String(bytes) }),
      },
    });

  test('both ceilings 0 is a no-op', async () => {
    const app = buildBudgetApp({ maxBytes: 0, maxBytesPerKey: 0 }, defer().promise);
    expect((await post(app, 30 * MB)).status).toBe(200);
    expect((await post(app, 30 * MB)).status).toBe(200);
  });

  test('rejects the request that would exceed the global ceiling, with Retry-After', async () => {
    const end = defer();
    const app = buildBudgetApp({ maxBytes: 10 * MB, maxBytesPerKey: 0 }, end.promise);
    expect((await post(app, 6 * MB)).status).toBe(200);
    expect((await post(app, 4 * MB)).status).toBe(200);
    const blocked = await post(app, 1);
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('retry-after')).toBe('2');
    end.resolve();
    await tick();
    expect((await post(app, 6 * MB)).status).toBe(200);
  });

  test('admits one body larger than the ceiling when nothing else is in flight', async () => {
    const end = defer();
    const app = buildBudgetApp({ maxBytes: 10 * MB, maxBytesPerKey: 0 }, end.promise);
    expect((await post(app, 30 * MB)).status).toBe(200);
    expect((await post(app, 1)).status).toBe(429);
  });

  test('per-key ceiling stops one key while another key still fits under the global one', async () => {
    const end = defer();
    const app = buildBudgetApp({ maxBytes: 10 * MB, maxBytesPerKey: 6 * MB }, end.promise);
    expect((await post(app, 5 * MB, 'alice')).status).toBe(200);
    expect((await post(app, 2 * MB, 'alice')).status).toBe(429);
    expect((await post(app, 2 * MB, 'bob')).status).toBe(200);
  });

  test('a chunked request is charged the unknown-length cost even if it also declares a small Content-Length', async () => {
    const end = defer();
    const app = buildBudgetApp({ maxBytes: 40 * MB, maxBytesPerKey: 0 }, end.promise);
    const chunked = () =>
      app.request('/', {
        method: 'POST',
        headers: { 'x-test-key': 'alice', 'transfer-encoding': 'chunked', 'content-length': '1' },
      });
    expect((await chunked()).status).toBe(200);
    expect((await chunked()).status).toBe(429);
  });

  test('a declared Content-Length above the per-request maximum passes through uncharged, even when the budget is full', async () => {
    const end = defer();
    const app = buildBudgetApp({ maxBytes: 40 * MB, maxBytesPerKey: 0 }, end.promise);
    expect((await post(app, 32 * MB)).status).toBe(200);
    expect((await post(app, 8 * MB)).status).toBe(200);
    expect((await post(app, 5000 * MB)).status).toBe(200);
    expect((await post(app, 5000 * MB)).status).toBe(200);
    expect((await post(app, 2)).status).toBe(429);
  });

  test('the first request of a key is admitted over the per-key ceiling, the second is not', async () => {
    const end = defer();
    const app = buildBudgetApp({ maxBytes: 0, maxBytesPerKey: 8 * MB }, end.promise);
    expect((await post(app, 30 * MB, 'alice')).status).toBe(200);
    expect((await post(app, 1, 'alice')).status).toBe(429);
    expect((await post(app, 30 * MB, 'bob')).status).toBe(200);
  });

  test('a request without a usable Content-Length is charged the unknown-length cost', async () => {
    const end = defer();
    const app = buildBudgetApp({ maxBytes: 40 * MB, maxBytesPerKey: 0 }, end.promise);
    expect((await post(app, null)).status).toBe(200);
    expect((await post(app, 10 * MB)).status).toBe(429);
    expect((await post(app, 8 * MB)).status).toBe(200);
  });
});
