import { describe, expect, test } from 'bun:test';
import { loadConfig } from '../src/config.js';

const BASE = { API_KEYS: 'alice:0123456789abcdef0123456789abcdef' };

describe('loadConfig — limiter settings', () => {
  test('defaults: 64 global slots, 32 per key, body budget off', () => {
    const cfg = loadConfig({ ...BASE });
    expect(cfg.maxConcurrentRequests).toBe(64);
    expect(cfg.maxConcurrentRequestsPerKey).toBe(32);
    expect(cfg.maxInflightBodyMb).toBe(0);
    expect(cfg.maxInflightBodyMbPerKey).toBe(0);
  });

  test('explicit 0 and an empty value both mean the documented meaning, not NaN', () => {
    const cfg = loadConfig({ ...BASE, MAX_CONCURRENT_REQUESTS: '0', MAX_INFLIGHT_BODY_MB: '' });
    expect(cfg.maxConcurrentRequests).toBe(0);
    expect(cfg.maxInflightBodyMb).toBe(0);
  });

  test.each([
    ['MAX_CONCURRENT_REQUESTS', 'abc'],
    ['MAX_CONCURRENT_REQUESTS_PER_KEY', '-1'],
    ['MAX_INFLIGHT_BODY_MB', '64MB'],
    ['MAX_INFLIGHT_BODY_MB_PER_KEY', 'Infinity'],
  ])('%s=%s refuses to boot instead of silently disabling the limit', (name, value) => {
    expect(() => loadConfig({ ...BASE, [name]: value })).toThrow(name);
  });
});
