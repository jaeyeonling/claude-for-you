import type { Context, Next } from 'hono';
import type { AuthenticatedUser } from '../auth/api-key.js';
import { TooManyRequests } from '../lib/errors.js';
import { log } from '../lib/logger.js';

/** Retry-After value (seconds) for per-key 429s. 1s is intentionally tight:
 * the cap is meant to throttle one busy key without making it wait long,
 * and clients with proper backoff will multiply this. */
const PER_KEY_RETRY_AFTER_SECONDS = '1';

const GLOBAL_RETRY_AFTER_SECONDS = '2';

const BODY_BUDGET_RETRY_AFTER_SECONDS = '2';

/** Sentinel bucket used when api-key middleware didn't populate `user`.
 * Production middleware order guarantees this never appears, but if it
 * does we want one shared bucket (so the cap still applies) AND a runtime
 * warning so the misconfiguration is visible. */
const UNKNOWN_KEY = '__unknown__';

declare module 'hono' {
  interface ContextVariableMap {
    slotHold?: Promise<unknown>;
  }
}

/**
 * Keeps every limiter slot and body-budget charge taken for this request held
 * until `settled` settles. A handler that returns a streaming Response calls
 * this with the promise for the end of that stream.
 *
 * - Not calling it releases at handler return, i.e. at response headers.
 * - `settled` MUST settle eventually: a promise that never settles leaks the
 *   slot until restart. Rejection releases the same as fulfilment.
 * - Calling it again extends the hold until every registered promise settles.
 * - A handler that throws after calling it keeps the hold: whatever the
 *   promise tracks is still running.
 */
export const holdSlotUntil = (c: Context, settled: Promise<unknown>): void => {
  const existing = c.get('slotHold');
  c.set('slotHold', existing === undefined ? settled : Promise.allSettled([existing, settled]));
};

const runThenRelease = async (c: Context, next: Next, release: () => void): Promise<void> => {
  try {
    await next();
  } catch (err) {
    release();
    throw err;
  }
  const hold = c.get('slotHold');
  if (hold === undefined) release();
  else void hold.then(release, release);
};

const passthrough = async (_c: Context, next: Next): Promise<void> => {
  await next();
};

interface KeyedCounter {
  readonly get: (key: string) => number;
  /** Adds `amount` under `key` and returns the function that takes it back. */
  readonly add: (key: string, amount: number) => () => void;
}

/**
 * The release function is built here, away from any middleware scope, so a
 * pending hold keeps only the key and amount reachable and not the request
 * Context (which caches the whole request body).
 */
const createKeyedCounter = (): KeyedCounter => {
  const used = new Map<string, number>();
  return {
    get: (key) => used.get(key) ?? 0,
    add: (key, amount) => {
      used.set(key, (used.get(key) ?? 0) + amount);
      return () => {
        const remaining = (used.get(key) ?? amount) - amount;
        if (remaining <= 0) used.delete(key);
        else used.set(key, remaining);
      };
    },
  };
};

const keyOf = (c: Context): string =>
  (c.get('user') as AuthenticatedUser | undefined)?.name ?? UNKNOWN_KEY;

/** Cooldown between log.warn lines for a noisy event (per-key cap hit,
 * unknown-user fallback). Burst traffic that all rejects under the same
 * condition emits one warn per second, with the suppressed count attached
 * on the next emission — log pipeline stays healthy, signal preserved. */
const WARN_COOLDOWN_MS = 1000;

interface WarnThrottle {
  lastEmittedAt: number;
  suppressed: number;
}

/** Rate-limited warn helper. Returns true if the warn was emitted (so the
 * caller can update auxiliary state); false if it was suppressed. Counts
 * are merged into the next emission's message to avoid losing signal. */
const throttledWarn = (state: WarnThrottle, message: string): boolean => {
  const now = Date.now();
  if (now - state.lastEmittedAt < WARN_COOLDOWN_MS) {
    state.suppressed += 1;
    return false;
  }
  const tail = state.suppressed > 0 ? ` (+${state.suppressed} suppressed since last)` : '';
  log.warn(`${message}${tail}`);
  state.lastEmittedAt = now;
  state.suppressed = 0;
  return true;
};

/**
 * Bounded concurrency middleware — caps the number of in-flight requests
 * to /v1/messages. Wired so a single misbehaving (or compromised) API key
 * can't exhaust the proxy's resources or pile up against Anthropic's
 * subscription rate limit.
 *
 * A request stays in flight until its response body ends when the handler
 * registered one with `holdSlotUntil`. max <= 0 disables the cap.
 *
 * Rejects with 429 + Retry-After once the cap is reached; clients see a
 * deterministic "try again later" rather than the request being silently
 * queued.
 */
export const createConcurrencyLimiter = (max: number) => {
  if (!(max > 0)) return passthrough;
  let inFlight = 0;
  const release = (): void => {
    inFlight -= 1;
  };
  const capWarn: WarnThrottle = { lastEmittedAt: 0, suppressed: 0 };
  return async (c: Context, next: Next): Promise<void> => {
    if (inFlight >= max) {
      throttledWarn(capWarn, `[concurrency] global cap reached (limit=${max})`);
      throw TooManyRequests(`max concurrent requests reached (${max})`, {
        'retry-after': GLOBAL_RETRY_AFTER_SECONDS,
      });
    }
    inFlight += 1;
    await runThenRelease(c, next, release);
  };
};

/**
 * Per-key bounded concurrency — caps in-flight requests by API key identity
 * so a single (buggy or compromised) client cannot monopolize the global
 * slot pool while other keys are starved. Sits alongside the global
 * concurrency limiter as the second layer of slot-fairness defense.
 *
 * Relies on the api-key middleware running first to populate `c.var.user`
 * (typed via Hono's `ContextVariableMap` in src/auth/api-key.ts). If user
 * is somehow absent (misconfigured middleware order), requests share the
 * UNKNOWN_KEY bucket so the cap still applies, AND a one-time warning is
 * logged so the misconfiguration becomes visible.
 *
 * 429 responses include `Retry-After: 1` so backoff-aware clients don't
 * busy-loop against a transient per-key burst.
 */
export const createPerKeyConcurrencyLimiter = (max: number) => {
  if (!(max > 0)) return passthrough;
  const inFlightByKey = createKeyedCounter();
  const capWarn: WarnThrottle = { lastEmittedAt: 0, suppressed: 0 };
  const unknownWarn: WarnThrottle = { lastEmittedAt: 0, suppressed: 0 };
  return async (c: Context, next: Next): Promise<void> => {
    const user = c.get('user') as AuthenticatedUser | undefined;
    if (user === undefined) {
      throttledWarn(
        unknownWarn,
        '[concurrency] per-key limiter ran without c.var.user — ' +
          'api-key middleware must run before this limiter. ' +
          'Requests are sharing the UNKNOWN_KEY bucket until fixed.',
      );
    }
    const key = keyOf(c);
    if (inFlightByKey.get(key) >= max) {
      throttledWarn(capWarn, `[concurrency] per-key cap reached (limit=${max})`);
      throw TooManyRequests(`per-key concurrency cap reached (limit=${max})`, {
        'retry-after': PER_KEY_RETRY_AFTER_SECONDS,
      });
    }
    await runThenRelease(c, next, inFlightByKey.add(key, 1));
  };
};

export interface BodyBudgetOptions {
  /** Ceiling on the summed request-body bytes of in-flight requests. <= 0 disables. */
  readonly maxBytes: number;
  /** Same ceiling per API key, so one key cannot take the whole budget. <= 0 disables. */
  readonly maxBytesPerKey: number;
  /** Largest body one request may carry. Charged in full when the length is
   * unknown (no usable Content-Length, or Transfer-Encoding present). */
  readonly maxRequestBytes: number;
}

/** null = the declared length is over the per-request maximum. */
const requestBodyBytes = (c: Context, maxRequestBytes: number): number | null => {
  if (c.req.header('transfer-encoding') !== undefined) return maxRequestBytes;
  const raw = c.req.header('content-length');
  if (raw === undefined || !/^\d+$/.test(raw)) return maxRequestBytes;
  const declared = Number(raw);
  return declared > maxRequestBytes ? null : declared;
};

/**
 * Admission control by request-body size. A request is charged its
 * Content-Length for as long as it is in flight (same lifetime as the
 * concurrency slots). A request that would push the global or per-key sum
 * over its ceiling gets a 429 with Retry-After before its body is buffered.
 *
 * - A request is always admitted when nothing else is charged to the scope it
 *   would exceed, so a single body larger than the ceiling cannot be locked
 *   out. The effective floor is therefore one maxRequestBytes request per key.
 * - A declared length over maxRequestBytes is passed through uncharged: the
 *   body-size limit behind this middleware answers it with a terminal 413.
 * - It bounds admission, not retained memory: the process holds several
 *   copies of an admitted body, and the log write outlives the charge.
 */
export const createBodyBudgetLimiter = (opts: BodyBudgetOptions) => {
  const { maxBytes, maxBytesPerKey, maxRequestBytes } = opts;
  const globalOn = maxBytes > 0;
  const perKeyOn = maxBytesPerKey > 0;
  if (!globalOn && !perKeyOn) return passthrough;
  let total = 0;
  const byKey = createKeyedCounter();
  const charge = (key: string, cost: number): (() => void) => {
    total += cost;
    const releaseKey = byKey.add(key, cost);
    return () => {
      total -= cost;
      releaseKey();
    };
  };
  const capWarn: WarnThrottle = { lastEmittedAt: 0, suppressed: 0 };
  return async (c: Context, next: Next): Promise<void> => {
    const cost = requestBodyBytes(c, maxRequestBytes);
    if (cost === null) {
      await next();
      return;
    }
    const key = keyOf(c);
    const keyUsed = byKey.get(key);
    const overKey = perKeyOn && keyUsed > 0 && keyUsed + cost > maxBytesPerKey;
    const overGlobal = globalOn && total > 0 && total + cost > maxBytes;
    if (overKey || overGlobal) {
      const [scope, used, ceiling] = overKey
        ? ['per-key', keyUsed, maxBytesPerKey]
        : ['global', total, maxBytes];
      throttledWarn(
        capWarn,
        `[concurrency] in-flight body budget reached (${scope}, in-flight=${used} bytes, ceiling=${ceiling} bytes, request=${cost} bytes)`,
      );
      throw TooManyRequests(`in-flight request body budget reached (${scope})`, {
        'retry-after': BODY_BUDGET_RETRY_AFTER_SECONDS,
      });
    }
    await runThenRelease(c, next, charge(key, cost));
  };
};
