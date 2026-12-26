import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { dirname, join } from 'node:path';
import { createAccountLearner } from './account-learner.js';
import { createAlertsHandlers } from './admin/alerts.js';
import { csrfGuard } from './admin/csrf.js';
import { createAdminEventsHandler } from './admin/events.js';
import { createKeysHandlers } from './admin/keys.js';
import {
  createArchivedMessageHandler,
  createMessageDetailHandler,
  createMessagesListHandler,
} from './admin/messages.js';
import { createOAuthReplaceHandler } from './admin/oauth.js';
import { createAdminPageHandler } from './admin/page.js';
import { renderAdminError } from './admin/render.js';
import { createSnapshotHandlers } from './admin/snapshot.js';
import { createStatsHandler } from './admin/stats.js';
import {
  createKeyInvokeHandler,
  createOAuthProbeHandler,
  createSelfPingHandler,
  createTestResultStore,
  createUpstreamDirectHandler,
  createVerifyEntitlementHandler,
  honoLoopback,
} from './admin/test-runners.js';
import { createDynamicSink, withCooldown } from './alerts.js';
import { createAlertStore } from './alerts-store.js';
import { singleAccountPool, tryLoadAccountPool } from './auth/account-pool.js';
import type { AccountPool } from './auth/account-pool.js';
import { createApiKeyMiddleware } from './auth/api-key.js';
import { createApiKeyStore } from './auth/api-key-store.js';
import { createOAuthManager } from './auth/oauth.js';
import { requireAdmin } from './auth/require-admin.js';
import { createCanaryController } from './canary.js';
import { createCaptureMiddleware, loadCaptureConfig } from './capture.js';
import type { AppConfig } from './config.js';
import { ConfigError, DomainError, FORBIDDEN_ERROR_HEADERS } from './lib/errors.js';
import { log } from './lib/logger.js';
import { redact } from './lib/redact.js';
import { createMemoryWatch, readCgroupMemoryLimit } from './memory-alerts.js';
import { createPacingEnforcer } from './pacing.js';
import {
  createBodyBudgetLimiter,
  createConcurrencyLimiter,
  createPerKeyConcurrencyLimiter,
} from './proxy/concurrency.js';
import { createIpRateLimiter } from './proxy/rate-limit.js';
import { createMessagesHandler } from './proxy/messages.js';
import { createModelsHandler } from './proxy/models.js';
import { createOutcomeObserver } from './proxy/observe-outcome.js';
import {
  createExtractedTemplate,
  recommendedMinGapMs,
  tryCreateCandidateTemplate,
} from './template/extracted.js';
import { checkUncleanRestart, clearRunMarker } from './run-marker.js';
import { createTlsExpiryWatch } from './tls-expiry.js';
import { createBillingMonitor } from './usage/billing-monitor.js';
import { createDriftAnalyzer } from './usage/drift-analyzer.js';
import { createGlobalGuard } from './usage/global.js';
import { createNullMessageLogStore } from './usage/messages-log.js';
import type { MessageLogStore } from './usage/messages-log.js';
import { createPostgresMessageLogStore } from './usage/messages-log-postgres.js';
import { createPostgresUsageTracker } from './usage/per-user-postgres.js';
import { createUsageTracker } from './usage/per-user.js';
import type { UsageTracker } from './usage/per-user.js';

/**
 * `composeApp` is the pure wiring layer — given an AppConfig it builds the
 * full request graph (Hono app, all middlewares, all routes) and returns:
 *   - `app`: the Hono instance ready to serve
 *   - `banner`: prints the boot banner once the bind address is known
 *   - `dispose`: drains resources (DB pool, etc.) on shutdown
 *
 * server.ts just orchestrates: load config → composeApp → serve → register
 * shutdown. This split makes the app independently testable (you can build
 * the app graph in a test and dispatch synthetic requests against it).
 */

export interface ComposedApp {
  readonly app: Hono;
  readonly banner: (host: string, port: number, adapter: string) => void;
  readonly dispose: () => Promise<void>;
  readonly captureModeEnabled: boolean;
}

const MIB = 1024 * 1024;
const MAX_REQUEST_BODY_BYTES = 32 * MIB;

const buildPool = async (
  config: AppConfig,
  oauthFailSink: (msg: string) => Promise<void>,
): Promise<AccountPool> => {
  const multi = await tryLoadAccountPool({
    accountsPath: config.accountsPath,
    tokenStoreBaseDir: dirname(config.tokenStorePath),
    onRefreshFail: (memberName, reason) => {
      const msg = `[oauth/${memberName}] ⚠️  refresh failed: ${reason}`;
      log.error(msg);
      void oauthFailSink(msg);
    },
  });
  if (multi) return multi;

  if (config.oauth.refreshToken.length === 0) {
    throw ConfigError(
      `No auth source: set ANTHROPIC_OAUTH_REFRESH_TOKEN, or provide ${config.accountsPath}`,
    );
  }
  const oauth = await createOAuthManager({
    envState: {
      accessToken: config.oauth.accessToken ?? '',
      refreshToken: config.oauth.refreshToken,
      expiresAt: config.oauth.expiresAt ?? 0,
    },
    storePath: config.tokenStorePath,
    onRefreshFail: (reason) => {
      const msg = `[oauth] ⚠️  refresh failed: ${reason}`;
      log.error(msg);
      void oauthFailSink(msg);
    },
  });
  return singleAccountPool(oauth);
};

const buildTracker = async (config: AppConfig): Promise<UsageTracker> => {
  if (config.databaseUrl) {
    return createPostgresUsageTracker({
      databaseUrl: config.databaseUrl,
      dailyLimitPerKey: config.dailyTokenLimitPerKey,
    });
  }
  return createUsageTracker({ dailyLimitPerKey: config.dailyTokenLimitPerKey });
};

/**
 * Read-only S3 accessor for archived message bodies (#150), or null when the
 * capability is absent.
 *
 * Two independent preconditions, and both are genuinely optional: a bucket must
 * be configured, and credentials must exist in the environment. Bun's S3 client
 * reads `S3_*` then falls back to `AWS_*`; it has no IMDS path, and the
 * container could not reach IMDS anyway (`http_put_response_hop_limit = 1`,
 * verified on the instance). So we check for an explicit key rather than
 * constructing a client that would fail on first use — a null capability
 * renders a useful fallback, a broken client renders a 500.
 */
const buildArchiveReader = (
  config: AppConfig,
): ((key: string) => Promise<Uint8Array>) | null => {
  if (!config.messagesLogArchiveBucket) return null;
  const hasCredentials = Boolean(
    (process.env.S3_ACCESS_KEY_ID ?? process.env.AWS_ACCESS_KEY_ID) &&
      (process.env.S3_SECRET_ACCESS_KEY ?? process.env.AWS_SECRET_ACCESS_KEY),
  );
  if (!hasCredentials) {
    log.warn(
      '[archive] MESSAGES_LOG_ARCHIVE_BUCKET is set but no S3 credentials are present — ' +
        'admin will show archive keys instead of bodies',
    );
    return null;
  }
  const client = new Bun.S3Client({
    bucket: config.messagesLogArchiveBucket,
    region: config.messagesLogArchiveRegion,
  });
  return async (key: string): Promise<Uint8Array> =>
    new Uint8Array(await client.file(key).arrayBuffer());
};

const buildMessageLogStore = async (config: AppConfig): Promise<MessageLogStore> => {
  if (!config.messagesLogEnabled || !config.databaseUrl) {
    return createNullMessageLogStore();
  }
  return createPostgresMessageLogStore({
    databaseUrl: config.databaseUrl,
    retentionDays: config.messagesLogRetentionDays,
  });
};

export const composeApp = async (config: AppConfig): Promise<ComposedApp> => {
  const startedAt = Date.now();

  const alertStore = await createAlertStore({
    filePath: join(dirname(config.tokenStorePath), 'alerts.json'),
    envDiscord: config.discordWebhookUrl,
    envSlack: config.slackWebhookUrl,
  });
  const rawSink = createDynamicSink(alertStore);
  const oauthFailSink = withCooldown(rawSink, 60_000);
  const serverErrorSink = withCooldown(rawSink, 60_000);
  const usageErrorSink = withCooldown(rawSink, 60_000);

  const messageLogErrorSink = withCooldown(rawSink, 60_000);

  // #169: report a previous SIGKILL (OOM) and warn before the next one.
  // Not awaited so a slow webhook can't delay boot; dispose awaits it so a
  // late marker write can't outlive a graceful stop.
  const runMarkerPath = join(dirname(config.tokenStorePath), '.run-marker');
  const runMarkerChecked = checkUncleanRestart({ markerPath: runMarkerPath, sink: rawSink });
  const memoryLimit = readCgroupMemoryLimit();
  const memoryWatch = memoryLimit ? createMemoryWatch({ sink: rawSink, limitBytes: memoryLimit }) : null;
  memoryWatch?.start();
  log.info(
    memoryWatch
      ? `[memory] pressure watch armed (limit ${Math.round((memoryLimit ?? 0) / 1048576)}MiB)`
      : '[memory] pressure watch disabled (no cgroup v2 memory.max limit)',
  );
  // #174: the IP certificate lives ~6 days; hear about a stalled renewal early.
  const tlsWatch = config.tlsIp ? createTlsExpiryWatch({ host: config.tlsIp, sink: rawSink }) : null;
  tlsWatch?.start();
  if (tlsWatch) log.info(`[tls] certificate watch armed for https://${config.tlsIp}`);

  const pool = await buildPool(config, oauthFailSink);
  const tracker = await buildTracker(config);
  const messageLogStore = await buildMessageLogStore(config);
  const globalGuard = createGlobalGuard({
    thresholdTokens: config.globalSubscriptionThresholdTokens,
  });
  const drift = createDriftAnalyzer();
  const billingMonitor = createBillingMonitor({ sink: rawSink, drift });
  const accountLearner = createAccountLearner(config.accountUuidOverride);

  if (!config.accountUuidOverride) {
    try {
      const { token } = await pool.getAccessToken(undefined);
      const learned = await accountLearner.bootstrap(token);
      if (learned) log.info(`[claude-for-you] account_uuid bootstrap: learned ${learned}`);
    } catch {
      // graceful degradation to header learning
    }
  }

  const effectivePacingMinGapMs =
    config.pacingMinGapMs > 0 ? config.pacingMinGapMs : (recommendedMinGapMs() ?? 0);
  const pacing = createPacingEnforcer({ minGapMs: effectivePacingMinGapMs });
  const template = createExtractedTemplate({ accountLearner });

  const candidateTemplate = tryCreateCandidateTemplate({ accountLearner });
  const canary = createCanaryController({
    candidate: candidateTemplate,
    percent: config.canaryPercent,
  });

  const app = new Hono();

  if (config.logLevel === 'debug') {
    app.use('*', async (c, next) => {
      const start = Date.now();
      await next();
      const ms = Date.now() - start;
      log.debug(
        `[req] ${c.req.method} ${new URL(c.req.url).pathname} → ${c.res.status} (${ms}ms)`,
      );
    });
  }

  app.get('/healthz', (c) => c.json({ ok: true }));

  const captureCfg = loadCaptureConfig();

  const apiKeyStore = createApiKeyStore({
    envKeys: config.apiKeys,
    filePath: config.apiKeysFilePath,
  });
  if (apiKeyStore.list().length === 0) {
    throw ConfigError('api-key store is empty — set API_KEYS env or populate API_KEYS_PATH file');
  }

  app.use('/v1/*', createApiKeyMiddleware(apiKeyStore));
  app.use('/v1/*', createCaptureMiddleware(captureCfg));
  // Records a one-row pre-handler outcome to messages_log for any /v1/messages
  // failure that dies before the handler's own log write — the proxy's own
  // concurrency/quota 429, a 413/400, a template/pacing 500, a failed upstream
  // fetch 502 (#144). Registered AFTER api-key (not outermost) on purpose: an
  // outermost observer would write a DB row for every unauthenticated 401,
  // letting a keyless client flood messages_log (write-amplification DoS —
  // check-R1 adversary/chaos). After api-key, only authenticated requests reach
  // it, so writes are bounded by valid-key holders; the observer additionally
  // self-throttles writes globally. Sits before bodyLimit + the limiters below
  // so it still observes their 413/429 rejections.
  app.use(
    '/v1/messages',
    createOutcomeObserver({ store: messageLogStore, errorSink: messageLogErrorSink }),
  );
  // Fan-out defenses, shared across BOTH inference paths — /v1/messages and the
  // /v1/models discovery GET. Same middleware instances → one per-IP token
  // bucket, one per-key ceiling, and one global ceiling spanning both routes, so
  // a leaked key (or a client stuck in a restart loop hammering discovery)
  // can't burn the shared OAuth account's request-rate headroom out from under
  // legitimate /v1/messages traffic. /v1/models used to skip these entirely
  // (persona R1 adversary/watchdog HIGH). Order within the trio: per-IP →
  // per-key (clear "your slot quota" error before the shared pool) → global.
  // perSecond=0 / max<=0 disables each. They run before bodyLimit so a
  // rejected request is turned away before its body is buffered (#190). The
  // body budget below is messages-only: a GET /v1/models has no body.
  const ipRateLimiter = createIpRateLimiter({ perSecond: config.perIpRateLimitPerSecond });
  const perKeyLimiter = createPerKeyConcurrencyLimiter(config.maxConcurrentRequestsPerKey);
  const globalLimiter = createConcurrencyLimiter(config.maxConcurrentRequests);
  for (const inferencePath of ['/v1/messages', '/v1/models'] as const) {
    app.use(inferencePath, ipRateLimiter);
    app.use(inferencePath, perKeyLimiter);
    app.use(inferencePath, globalLimiter);
  }
  app.use(
    '/v1/messages',
    createBodyBudgetLimiter({
      maxBytes: config.maxInflightBodyMb * MIB,
      maxBytesPerKey: config.maxInflightBodyMbPerKey * MIB,
      maxRequestBytes: MAX_REQUEST_BODY_BYTES,
    }),
  );
  // 32MB matches the Anthropic Messages API's own request cap. The previous
  // 4MB sat right at the JSON size of a 1M-context Claude Code session, so
  // long sessions hit 413 (Content-Length reject, 0ms) until compaction —
  // 28 rows in messages_log, all claude-cli, 2026-07-30..10-04 (#165). Caddyfile
  // `request_body max_size` mirrors this value; change both together.
  app.use(
    '/v1/messages',
    bodyLimit({
      maxSize: MAX_REQUEST_BODY_BYTES,
      onError: (c) =>
        c.json(
          { error: { type: 'invalid_request', message: 'request body too large (>32MB)' } },
          413,
        ),
    }),
  );
  app.post(
    '/v1/messages',
    createMessagesHandler({
      pool,
      template,
      candidateTemplate,
      canary,
      tracker,
      globalGuard,
      billingMonitor,
      accountLearner,
      pacing,
      drift,
      usageErrorSink,
      messageLogStore,
      messageLogErrorSink,
    }),
  );

  // Gateway model discovery. Claude Code (with
  // CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1) queries this at startup to
  // learn which model families this gateway serves — the only way a new family
  // like Fable reaches a proxied client's /model picker. It runs under /v1/*
  // auth + capture (capture self-gates to /v1/messages, so it's a no-op here)
  // and the shared fan-out defenses (per-IP / per-key / global caps registered
  // above for both inference paths); only bodyLimit stays messages-only (a GET
  // has no body). See docs/operational-pitfalls.md #21.
  app.get('/v1/models', createModelsHandler({ pool }));

  const testResultStore = createTestResultStore();
  // Loopback fetcher resolves to `app.fetch` at call time — keeps the
  // self-ping handler usable even though it's wired *before* the app object
  // is fully populated with routes.
  const appRef: { current: Hono | null } = { current: null };
  const loopbackFetcher = honoLoopback(appRef);

  const adminDeps = {
    pool,
    tracker,
    globalGuard,
    billingMonitor,
    accountLearner,
    canary,
    candidateDescription: candidateTemplate?.description ?? null,
    startedAt,
    templateDescription: template.description,
    testResultStore,
  };
  app.use('/admin/*', createApiKeyMiddleware(apiKeyStore));
  app.use('/admin/*', requireAdmin);
  app.use('/admin/*', csrfGuard);
  app.get('/admin/stats', createStatsHandler(adminDeps));
  app.get('/admin', createAdminPageHandler({ ...adminDeps, apiKeyStore, alertStore }));
  app.get('/admin/', createAdminPageHandler({ ...adminDeps, apiKeyStore, alertStore }));
  // Live SSE stream that powers the no-flicker dashboard.
  app.get(
    '/admin/events',
    createAdminEventsHandler({ ...adminDeps, apiKeyStore, alertStore }),
  );

  app.post('/admin/test/oauth-probe', createOAuthProbeHandler(pool, testResultStore));
  app.post(
    '/admin/test/self-ping',
    createSelfPingHandler(apiKeyStore, loopbackFetcher, testResultStore),
  );
  app.post(
    '/admin/test/key-invoke',
    createKeyInvokeHandler(apiKeyStore, loopbackFetcher, testResultStore),
  );
  app.post(
    '/admin/test/upstream-direct',
    createUpstreamDirectHandler(pool, testResultStore),
  );
  app.post(
    '/admin/test/verify-entitlement',
    createVerifyEntitlementHandler(pool, testResultStore),
  );

  const keysH = createKeysHandlers(apiKeyStore);
  app.get('/admin/keys', keysH.list);
  app.post('/admin/keys', keysH.create);
  app.patch('/admin/keys/:name', keysH.update);
  app.delete('/admin/keys/:name', keysH.revoke);
  app.post('/admin/keys/:name/revoke', async (c) => {
    const res = await keysH.revoke(c);
    if (res.status < 300) return c.redirect('/admin');
    return res;
  });
  app.post('/admin/keys/:name/update', async (c) => {
    const res = await keysH.update(c);
    if (res.status < 300) return c.redirect('/admin');
    return res;
  });

  const snapH = createSnapshotHandlers();
  app.get('/admin/snapshot', snapH.status);
  app.post('/admin/snapshot/promote', snapH.promote);
  app.post('/admin/snapshot/rollback', snapH.rollback);

  // Cold-storage read-back (#150). Only wired when a bucket is configured AND
  // S3 credentials are present in the environment: the app container cannot use
  // the instance role (IMDS is unreachable at hop limit 1), so this depends on a
  // read-only key injected via SSM. Without it the detail page degrades to
  // showing the object key — which is why the capability is a nullable dep
  // rather than an assumed one.
  const archiveReader = buildArchiveReader(config);
  const messagesDeps = { store: messageLogStore, readArchive: archiveReader };
  app.get('/admin/messages', createMessagesListHandler(messagesDeps));
  app.get('/admin/messages/:id', createMessageDetailHandler(messagesDeps));
  app.get('/admin/messages/:id/archived', createArchivedMessageHandler(messagesDeps));

  app.post('/admin/oauth/replace', createOAuthReplaceHandler(pool));
  const alertsH = createAlertsHandlers(alertStore);
  app.post('/admin/alerts/discord', alertsH.setDiscord);
  app.post('/admin/alerts/slack', alertsH.setSlack);

  app.onError((err, c) => {
    if (err instanceof DomainError) {
      if (err.status === 401 && c.req.path.startsWith('/admin')) {
        return new Response('Unauthorized', {
          status: 401,
          headers: { 'WWW-Authenticate': 'Basic realm="claude-for-you admin"' },
        });
      }
      if (err.status >= 500) {
        const msg = redact(`[5xx] ${err.code}: ${err.message}`);
        log.error(msg);
        void serverErrorSink(msg);
      }
      const response = c.json(
        { error: { type: err.code, message: err.message } },
        err.status as 400 | 401 | 403 | 429 | 500 | 502,
      );
      if (err.headers) {
        for (const [name, value] of Object.entries(err.headers)) {
          const key = name.toLowerCase();
          if (FORBIDDEN_ERROR_HEADERS.has(key)) {
            // Defensive: a future factory might accidentally include a
            // hop-by-hop/framing/sensitive header. Strip rather than trust.
            log.warn(`[onError] dropped forbidden header from DomainError: ${key}`);
            continue;
          }
          response.headers.set(key, value);
        }
      }
      return response;
    }
    const msg = redact(`[unhandled] ${err instanceof Error ? err.message : String(err)}`);
    log.error(msg);
    // Stack trace helps locate the throw site. Names only — function /
    // file frames don't carry response bodies, but redact still scrubs
    // any incidental token-shaped string.
    if (err instanceof Error && err.stack) {
      log.error(redact(err.stack));
    }
    void serverErrorSink(msg);
    // Admin pages are browsed by a human, not consumed by an SDK. Handing a
    // raw `{"error":{"type":"internal_error"}}` body to a browser (the
    // 2026-07-30 symptom) tells the operator nothing about which dependency
    // died or where to look. The JSON contract still holds for /v1/* — only
    // the admin surface gets prose. The message stays generic on purpose:
    // details are in the log line above, which is already redacted.
    if (c.req.path.startsWith('/admin')) {
      return c.html(renderAdminError(new Date()), 500);
    }
    return c.json({ error: { type: 'internal_error', message: 'internal error' } }, 500);
  });

  const banner = (host: string, port: number, adapter: string): void => {
    log.info(`[claude-for-you] listening on http://${host}:${port}`);
    log.info(`[claude-for-you] runtime: bun ${Bun.version} (${adapter})`);
    log.info(
      `[claude-for-you] authorized keys: ${config.apiKeys.map((k) => k.name).join(', ')}`,
    );
    log.info(`[claude-for-you] template: ${template.description}`);
    const poolMembers = pool.snapshot().members.map((m) => m.name).join(', ');
    log.info(`[claude-for-you] account pool: ${poolMembers}`);
    const pacingSrc =
      config.pacingMinGapMs > 0
        ? 'env'
        : recommendedMinGapMs() !== null
          ? 'snapshot.p50'
          : 'disabled';
    log.info(
      `[claude-for-you] pacing: ${effectivePacingMinGapMs > 0 ? `${effectivePacingMinGapMs}ms (${pacingSrc})` : 'disabled'}; ` +
        `account_uuid override: ${config.accountUuidOverride ? 'set' : 'learn-from-headers'}`,
    );
    log.info(
      `[claude-for-you] daily limit/key: ${config.dailyTokenLimitPerKey || 'unlimited'}; ` +
        `subscription threshold: ${config.globalSubscriptionThresholdTokens || 'disabled'}`,
    );
    log.info(
      `[claude-for-you] concurrency: ${config.maxConcurrentRequests || 'unlimited'} global, ` +
        `${config.maxConcurrentRequestsPerKey || 'unlimited'}/key; ` +
        `in-flight body budget: ${config.maxInflightBodyMb ? `${config.maxInflightBodyMb}MiB` : 'disabled'} global, ` +
        `${config.maxInflightBodyMbPerKey ? `${config.maxInflightBodyMbPerKey}MiB` : 'disabled'}/key`,
    );
    const canarySnap = canary.snapshot();
    if (canarySnap.active) {
      log.info(
        `[claude-for-you] 🐤 canary: ${canarySnap.percent}% → ${candidateTemplate?.description ?? '?'}`,
      );
    } else if (candidateTemplate) {
      log.info(`[claude-for-you] canary candidate present but inactive (CANARY_PERCENT=0)`);
    }
    if (captureCfg.enabled) {
      log.warn(`[claude-for-you] ⚠️  CAPTURE_MODE ON — dumping to ${captureCfg.dir}`);
    }
  };

  const dispose = async (): Promise<void> => {
    // Clear first: if SIGKILL lands mid-drain (docker's 10s stop timeout), it
    // was still an intentional stop and must not be reported as a crash.
    await runMarkerChecked;
    await clearRunMarker(runMarkerPath);
    memoryWatch?.stop();
    tlsWatch?.stop();
    try {
      await tracker.close?.();
    } catch (err: unknown) {
      log.error(
        `[shutdown] tracker close failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    try {
      await messageLogStore.close?.();
    } catch (err: unknown) {
      log.error(
        `[shutdown] messageLogStore close failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  // Bind loopback after every route is registered, so self-ping → /v1/messages
  // resolves through the same router any external client would hit.
  appRef.current = app;

  return Object.freeze({
    app,
    banner,
    dispose,
    captureModeEnabled: captureCfg.enabled,
  });
};
