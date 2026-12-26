import { ConfigError } from './lib/errors.js';
import { DEFAULT_RETENTION_DAYS } from './usage/messages-log-partitions.js';

export type ApiKeyEntry = Readonly<{
  name: string;
  key: string;
  /**
   * Optional allowlist of model patterns this key may invoke. Each entry is
   * either an exact model id (`claude-haiku-4-5-20251001`) or a prefix with
   * trailing wildcard (`claude-haiku-*`). When omitted or empty the key has
   * no restriction — backward compatible with existing keystores.
   *
   * Env-baked keys (`API_KEYS=name:key,…`) cannot carry this — the env
   * format has no room. Use api-keys.json for restricted users.
   */
  allowedModels?: readonly string[];
}>;

export type AppConfig = Readonly<{
  port: number;
  host: string;
  oauth: Readonly<{
    refreshToken: string;
    accessToken: string | null;
    expiresAt: number | null;
  }>;
  tokenStorePath: string;
  apiKeys: readonly ApiKeyEntry[];
  apiKeysFilePath: string | null;
  dailyTokenLimitPerKey: number;
  databaseUrl: string | null;
  globalSubscriptionThresholdTokens: number;
  maxConcurrentRequests: number;
  /** Per-key concurrent in-flight cap. 0 = disabled. Layered below the
   * global cap to prevent one (buggy or compromised) key from starving others. */
  maxConcurrentRequestsPerKey: number;
  /** Ceiling (MiB) on summed request-body bytes of in-flight /v1/messages requests. 0 = disabled. */
  maxInflightBodyMb: number;
  /** Same ceiling per API key. 0 = disabled. */
  maxInflightBodyMbPerKey: number;
  /** Per-IP rate limit (requests/sec). 0 = disabled. */
  perIpRateLimitPerSecond: number;
  pacingMinGapMs: number;
  accountUuidOverride: string | null;
  accountsPath: string;
  canaryPercent: number;
  /** Full-content `/v1/messages` log. Defaults to ON when DATABASE_URL is
   * set; set `MESSAGES_LOG_ENABLED=false` to opt out. No-op when DATABASE_URL
   * is unset (no place to write). */
  messagesLogEnabled: boolean;
  /** Whole UTC days of `messages_log` rows to keep (#194). 0 keeps everything. */
  messagesLogRetentionDays: number;
  /** S3 bucket holding archived `messages_log` bodies (#150). Null disables the
   * admin read-back path — the detail page then shows the object key and a
   * copy-paste command instead of an inline view. The archiver itself runs as a
   * separate process and reads its own env, so this only affects reads. */
  messagesLogArchiveBucket: string | null;
  /** Region for the archive bucket. Only used to construct the S3 read client. */
  messagesLogArchiveRegion: string;
  discordWebhookUrl: string | null;
  slackWebhookUrl: string | null;
  /** NLB EIP served over HTTPS with a Let's Encrypt IP cert (#174). Enables the [tls] expiry watch. */
  tlsIp: string | null;
  logLevel: 'debug' | 'info' | 'warn' | 'error';
}>;

const required = (name: string, value: string | undefined): string => {
  if (!value || value.length === 0) {
    throw ConfigError(`Missing required env var: ${name}`);
  }
  return value;
};

const nonNegativeNumber = (name: string, raw: string | undefined, fallback: number): number => {
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw ConfigError(`${name} must be a non-negative number (got "${raw}")`);
  }
  return value;
};

const wholeDays = (name: string, raw: string | undefined, fallback: number): number => {
  const days = nonNegativeNumber(name, raw, fallback);
  if (!Number.isInteger(days)) throw ConfigError(`${name} must be a whole number of days (got "${raw}")`);
  return days;
};

const parseApiKeys = (raw: string | undefined): readonly ApiKeyEntry[] => {
  if (!raw) return [];
  return raw
    .split(',')
    .map((pair) => pair.trim())
    .filter(Boolean)
    .map((pair) => {
      const idx = pair.indexOf(':');
      if (idx < 0) throw ConfigError(`API_KEYS entry malformed (expected name:key): ${pair}`);
      const name = pair.slice(0, idx).trim();
      const key = pair.slice(idx + 1).trim();
      if (key.length < 16) throw ConfigError(`API_KEYS key for "${name}" too short (<16 chars)`);
      return { name, key } as const;
    });
};

const parseLogLevel = (raw: string | undefined): AppConfig['logLevel'] => {
  const v = (raw ?? 'info').toLowerCase();
  if (v === 'debug' || v === 'info' || v === 'warn' || v === 'error') return v;
  throw ConfigError(`Invalid LOG_LEVEL: ${raw}`);
};

export const loadConfig = (env: NodeJS.ProcessEnv = process.env): AppConfig => {
  const apiKeysFilePath =
    env.API_KEYS_PATH && env.API_KEYS_PATH.length > 0 ? env.API_KEYS_PATH : null;
  const apiKeys = parseApiKeys(env.API_KEYS);
  // If the operator runs in file-only mode (no env keys), boot is fine —
  // the store loads from file. If neither source provides a key, boot fails
  // later when the store is empty.
  if (apiKeys.length === 0 && !apiKeysFilePath) {
    throw ConfigError('Provide API_KEYS env or API_KEYS_PATH (file-based store)');
  }

  return Object.freeze({
    port: Number(env.PORT ?? 3456),
    host: env.HOST ?? '127.0.0.1',
    oauth: Object.freeze({
      // Optional when ACCOUNTS_PATH points at a valid accounts.json (multi-
      // account mode). Validated by server.ts at startup.
      refreshToken: env.ANTHROPIC_OAUTH_REFRESH_TOKEN ?? '',
      accessToken: env.ANTHROPIC_OAUTH_ACCESS_TOKEN ?? null,
      expiresAt: env.ANTHROPIC_OAUTH_EXPIRES_AT ? Number(env.ANTHROPIC_OAUTH_EXPIRES_AT) : null,
    }),
    tokenStorePath: env.TOKEN_STORE_PATH ?? './data/tokens.json',
    apiKeys,
    apiKeysFilePath,
    dailyTokenLimitPerKey: Number(env.DAILY_TOKEN_LIMIT_PER_KEY ?? 0),
    databaseUrl: env.DATABASE_URL && env.DATABASE_URL.length > 0 ? env.DATABASE_URL : null,
    globalSubscriptionThresholdTokens: Number(env.GLOBAL_SUBSCRIPTION_THRESHOLD_TOKENS ?? 0),
    maxConcurrentRequests: nonNegativeNumber('MAX_CONCURRENT_REQUESTS', env.MAX_CONCURRENT_REQUESTS, 64),
    maxConcurrentRequestsPerKey: nonNegativeNumber(
      'MAX_CONCURRENT_REQUESTS_PER_KEY',
      env.MAX_CONCURRENT_REQUESTS_PER_KEY,
      32,
    ),
    maxInflightBodyMb: nonNegativeNumber('MAX_INFLIGHT_BODY_MB', env.MAX_INFLIGHT_BODY_MB, 0),
    maxInflightBodyMbPerKey: nonNegativeNumber(
      'MAX_INFLIGHT_BODY_MB_PER_KEY',
      env.MAX_INFLIGHT_BODY_MB_PER_KEY,
      0,
    ),
    perIpRateLimitPerSecond: Number(env.PER_IP_RATE_LIMIT_PER_SECOND ?? 0),
    pacingMinGapMs: Number(env.PACING_MIN_GAP_MS ?? 0),
    accountUuidOverride:
      env.ACCOUNT_UUID_OVERRIDE && env.ACCOUNT_UUID_OVERRIDE.length > 0
        ? env.ACCOUNT_UUID_OVERRIDE
        : null,
    canaryPercent: Number(env.CANARY_PERCENT ?? 0),
    accountsPath: env.ACCOUNTS_PATH ?? './data/accounts.json',
    tlsIp: env.TLS_IP && env.TLS_IP.length > 0 ? env.TLS_IP : null,
    messagesLogEnabled: (env.MESSAGES_LOG_ENABLED ?? 'true').toLowerCase() !== 'false',
    messagesLogRetentionDays: wholeDays(
      'MESSAGES_LOG_RETENTION_DAYS',
      env.MESSAGES_LOG_RETENTION_DAYS,
      DEFAULT_RETENTION_DAYS,
    ),
    messagesLogArchiveBucket:
      env.MESSAGES_LOG_ARCHIVE_BUCKET && env.MESSAGES_LOG_ARCHIVE_BUCKET.length > 0
        ? env.MESSAGES_LOG_ARCHIVE_BUCKET
        : null,
    messagesLogArchiveRegion: env.AWS_REGION ?? 'ap-northeast-2',
    discordWebhookUrl:
      env.DISCORD_WEBHOOK_URL && env.DISCORD_WEBHOOK_URL.length > 0
        ? env.DISCORD_WEBHOOK_URL
        : null,
    slackWebhookUrl:
      env.SLACK_WEBHOOK_URL && env.SLACK_WEBHOOK_URL.length > 0
        ? env.SLACK_WEBHOOK_URL
        : null,
    logLevel: parseLogLevel(env.LOG_LEVEL),
  });
};
