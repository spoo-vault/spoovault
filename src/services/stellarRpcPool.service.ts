/**
 * @file stellarRpcPool.service.ts
 * @description Automatic Horizon & Soroban RPC failover provider pool (Issue #376).
 *
 * Maintains a configurable pool of Stellar Horizon and Soroban RPC endpoints
 * (SDF Testnet, Blockdaemon, QuickNode, plus environment variable overrides)
 * with:
 * - Rolling EMA latency scoring so requests automatically route to the fastest
 *   healthy provider.
 * - Per-endpoint health states (`healthy` -> `degraded` -> `cooldown`) with
 *   exponential cooldown backoff on HTTP 429 rate limits, 5xx errors, timeouts,
 *   and network failures.
 * - `Retry-After` header support on HTTP 429 responses.
 * - Transparent failover (`executeWithFailover`, `fetch`, `jsonRpc`) so user
 *   transactions and queries switch to the next healthy endpoint without
 *   interruption.
 * - Structured `RpcPoolExhaustedError` reporting every failed attempt when all
 *   providers are unavailable or in cooldown.
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type StellarRpcKind = "soroban" | "horizon";

export type EndpointHealthState = "healthy" | "degraded" | "cooldown";

export interface RpcEndpointConfig {
  /** Stable identifier for the provider (e.g. "sdf-testnet", "blockdaemon", "quicknode"). */
  id: string;
  /** Human-readable provider name. */
  label: string;
  /** Base URL of the Horizon or Soroban RPC endpoint. */
  url: string;
  /** Tie-breaker priority when latencies are unmeasured (lower = preferred). */
  priority?: number;
  /** Optional provider-specific HTTP headers (e.g. API key auth). */
  headers?: Record<string, string>;
}

export interface RpcEndpointMetrics {
  id: string;
  label: string;
  url: string;
  priority: number;
  state: EndpointHealthState;
  /** Exponential moving average of successful response latency (ms), or null if unmeasured. */
  latencyEmaMs: number | null;
  /** Most recent successful response latency (ms), or null if unmeasured. */
  lastLatencyMs: number | null;
  totalRequests: number;
  totalSuccesses: number;
  totalFailures: number;
  consecutiveFailures: number;
  rateLimitHits: number;
  /** Epoch ms until which the endpoint is excluded from routing (0 if not in cooldown). */
  cooldownUntil: number;
  /** Current exponential backoff duration (ms). */
  currentBackoffMs: number;
  lastError?: string;
  lastErrorCode?: number;
  lastSuccessAt: number;
  lastFailureAt: number;
}

export interface RpcAttemptFailure {
  endpointId: string;
  label: string;
  url: string;
  statusCode?: number;
  reason: string;
  isRateLimit: boolean;
  isTimeout: boolean;
  durationMs: number;
}

export interface RpcFailoverEvent {
  kind: StellarRpcKind;
  fromEndpoint: RpcEndpointConfig;
  toEndpoint: RpcEndpointConfig | null;
  failure: RpcAttemptFailure;
  timestamp: number;
}

export interface RpcPoolConfig {
  /** Weight for exponential moving average of latency (0 < alpha <= 1). Default: 0.3. */
  emaAlpha?: number;
  /** Consecutive non-429 failures before entering cooldown. Default: 2. */
  failureThreshold?: number;
  /** Initial cooldown duration (ms) for 5xx/network failures. Default: 15_000. */
  baseCooldownMs?: number;
  /** Initial cooldown duration (ms) when rate-limited (HTTP 429). Default: 30_000. */
  rateLimitCooldownMs?: number;
  /** Maximum exponential backoff cooldown cap (ms). Default: 300_000. */
  maxCooldownMs?: number;
  /** Default per-attempt timeout (ms). Default: 10_000. */
  requestTimeoutMs?: number;
  /** Neutral latency baseline (ms) used to rank unmeasured endpoints. Default: 500. */
  defaultLatencyMs?: number;
  /** Injectable clock for deterministic testing. Default: Date.now. */
  now?: () => number;
  /** Injectable fetch implementation. Default: globalThis.fetch. */
  fetchImpl?: typeof fetch;
  /** Optional listener invoked whenever a request fails over to another provider. */
  onFailover?: (event: RpcFailoverEvent) => void;
}

export interface ExecuteWithFailoverOptions {
  /** Override per-attempt timeout (ms). */
  timeoutMs?: number;
  /** Optional external AbortSignal; if aborted, failover stops immediately. */
  signal?: AbortSignal;
  /** Maximum number of endpoints to attempt (defaults to all eligible endpoints). */
  maxAttempts?: number;
}

export interface ClassifiedRpcError {
  retryable: boolean;
  isRateLimit: boolean;
  isTimeout: boolean;
  statusCode?: number;
  retryAfterMs?: number;
  reason: string;
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/**
 * Thrown when an HTTP RPC/Horizon response returns a non-OK retryable status
 * (e.g. 429 Too Many Requests, 502/503/504, 408 Request Timeout).
 */
export class RpcHttpError extends Error {
  readonly status: number;
  readonly statusText: string;
  readonly url: string;
  readonly retryAfterMs?: number;

  constructor(
    status: number,
    statusText: string,
    url: string,
    retryAfterMs?: number
  ) {
    super(`HTTP ${status}${statusText ? ` ${statusText}` : ""} from ${url}`);
    this.name = "RpcHttpError";
    this.status = status;
    this.statusText = statusText;
    this.url = url;
    this.retryAfterMs = retryAfterMs;
  }
}

/**
 * Thrown when all endpoints in the RPC pool have failed or are currently in
 * cooldown backoff.
 */
export class RpcPoolExhaustedError extends Error {
  readonly kind: StellarRpcKind;
  readonly attempts: readonly RpcAttemptFailure[];

  constructor(
    kind: StellarRpcKind,
    attempts: RpcAttemptFailure[],
    detail?: string
  ) {
    const summary =
      attempts.length > 0
        ? attempts
            .map(
              (a) =>
                `${a.label} (${a.url}): ${a.reason}${
                  a.statusCode ? ` [HTTP ${a.statusCode}]` : ""
                }`
            )
            .join("; ")
        : detail || "no healthy endpoints available (all providers in cooldown)";
    super(`All Stellar ${kind} RPC providers failed: ${summary}`);
    this.name = "RpcPoolExhaustedError";
    this.kind = kind;
    this.attempts = attempts;
  }
}

// ---------------------------------------------------------------------------
// Default Provider Definitions & Env Resolution
// ---------------------------------------------------------------------------

export const DEFAULT_SOROBAN_RPC_ENDPOINTS: readonly RpcEndpointConfig[] = [
  {
    id: "sdf-testnet",
    label: "SDF Testnet",
    url: "https://soroban-testnet.stellar.org",
    priority: 1,
  },
  {
    id: "blockdaemon",
    label: "Blockdaemon",
    url: "https://svc.blockdaemon.com/stellar/testnet/native/soroban-rpc",
    priority: 2,
  },
  {
    id: "quicknode",
    label: "QuickNode",
    url: "https://stellar-testnet.quiknode.pro",
    priority: 3,
  },
];

export const DEFAULT_HORIZON_RPC_ENDPOINTS: readonly RpcEndpointConfig[] = [
  {
    id: "sdf-testnet",
    label: "SDF Testnet",
    url: "https://horizon-testnet.stellar.org",
    priority: 1,
  },
  {
    id: "blockdaemon",
    label: "Blockdaemon",
    url: "https://svc.blockdaemon.com/stellar/testnet/native/horizon",
    priority: 2,
  },
  {
    id: "quicknode",
    label: "QuickNode",
    url: "https://stellar-testnet.quiknode.pro/horizon",
    priority: 3,
  },
];

const normalizeUrl = (url: string): string => url.trim().replace(/\/+$/, "");

const parseCsvUrls = (raw?: string): string[] => {
  if (!raw) return [];
  return raw
    .split(",")
    .map((entry) => normalizeUrl(entry))
    .filter((entry) => entry.length > 0);
};

const readImportMetaEnv = (): Record<string, string | undefined> => {
  try {
    const meta = import.meta as unknown as {
      env?: Record<string, string | undefined>;
    };
    return meta?.env ?? {};
  } catch {
    return {};
  }
};

/**
 * Builds the default endpoint list for either `"soroban"` or `"horizon"`,
 * merging environment variable overrides (primary URL, provider-specific URLs
 * and API keys, and comma-separated fallback lists) with the built-in SDF
 * Testnet, Blockdaemon, and QuickNode defaults while deduplicating URLs.
 */
export function buildDefaultEndpoints(
  kind: StellarRpcKind,
  env: Record<string, string | undefined> = readImportMetaEnv()
): RpcEndpointConfig[] {
  const endpoints: RpcEndpointConfig[] = [];
  const seen = new Set<string>();

  const pushUnique = (ep: RpcEndpointConfig) => {
    const normalized = normalizeUrl(ep.url);
    if (!normalized || seen.has(normalized)) return;
    seen.add(normalized);
    endpoints.push({ ...ep, url: normalized });
  };

  if (kind === "soroban") {
    const primaryOverride =
      env.VITE_STELLAR_RPC_URL || env.VITE_STELLAR_SOROBAN_RPC_URL;
    if (primaryOverride) {
      pushUnique({
        id: "env-primary",
        label: "Configured Primary Soroban RPC",
        url: primaryOverride,
        priority: 0,
      });
    }

    const blockdaemonHeaders = env.VITE_BLOCKDAEMON_API_KEY
      ? { "X-API-Key": env.VITE_BLOCKDAEMON_API_KEY }
      : undefined;

    pushUnique({
      id: "sdf-testnet",
      label: "SDF Testnet",
      url: DEFAULT_SOROBAN_RPC_ENDPOINTS[0].url,
      priority: 1,
    });
    pushUnique({
      id: "blockdaemon",
      label: "Blockdaemon",
      url:
        env.VITE_BLOCKDAEMON_SOROBAN_RPC_URL ||
        DEFAULT_SOROBAN_RPC_ENDPOINTS[1].url,
      priority: 2,
      ...(blockdaemonHeaders ? { headers: blockdaemonHeaders } : {}),
    });
    pushUnique({
      id: "quicknode",
      label: "QuickNode",
      url:
        env.VITE_QUICKNODE_SOROBAN_RPC_URL ||
        DEFAULT_SOROBAN_RPC_ENDPOINTS[2].url,
      priority: 3,
    });

    const extraFallbacks = parseCsvUrls(env.VITE_STELLAR_SOROBAN_FALLBACK_URLS);
    extraFallbacks.forEach((url, index) => {
      pushUnique({
        id: `env-fallback-${index + 1}`,
        label: `Custom Fallback #${index + 1}`,
        url,
        priority: 10 + index,
      });
    });
  } else {
    const primaryOverride = env.VITE_STELLAR_HORIZON_URL;
    if (primaryOverride) {
      pushUnique({
        id: "env-primary",
        label: "Configured Primary Horizon",
        url: primaryOverride,
        priority: 0,
      });
    }

    const blockdaemonHeaders = env.VITE_BLOCKDAEMON_API_KEY
      ? { "X-API-Key": env.VITE_BLOCKDAEMON_API_KEY }
      : undefined;

    pushUnique({
      id: "sdf-testnet",
      label: "SDF Testnet",
      url: DEFAULT_HORIZON_RPC_ENDPOINTS[0].url,
      priority: 1,
    });
    pushUnique({
      id: "blockdaemon",
      label: "Blockdaemon",
      url:
        env.VITE_BLOCKDAEMON_HORIZON_URL ||
        DEFAULT_HORIZON_RPC_ENDPOINTS[1].url,
      priority: 2,
      ...(blockdaemonHeaders ? { headers: blockdaemonHeaders } : {}),
    });
    pushUnique({
      id: "quicknode",
      label: "QuickNode",
      url:
        env.VITE_QUICKNODE_HORIZON_URL || DEFAULT_HORIZON_RPC_ENDPOINTS[2].url,
      priority: 3,
    });

    const extraFallbacks = parseCsvUrls(env.VITE_STELLAR_HORIZON_FALLBACK_URLS);
    extraFallbacks.forEach((url, index) => {
      pushUnique({
        id: `env-fallback-${index + 1}`,
        label: `Custom Fallback #${index + 1}`,
        url,
        priority: 10 + index,
      });
    });
  }

  return endpoints;
}

// ---------------------------------------------------------------------------
// Error & Retry-After Helpers
// ---------------------------------------------------------------------------

/**
 * Parses an HTTP `Retry-After` header value (delta-seconds or HTTP-date) into
 * milliseconds. Returns `undefined` if missing or invalid.
 */
export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  nowMs: number = Date.now()
): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (!trimmed) return undefined;

  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1_000);
  }

  const parsedDate = Date.parse(trimmed);
  if (!Number.isNaN(parsedDate)) {
    return Math.max(0, parsedDate - nowMs);
  }

  return undefined;
}

const RETRYABLE_NETWORK_PATTERNS = [
  /failed to fetch/i,
  /network ?error/i,
  /fetch failed/i,
  /socket hang up/i,
  /econnreset/i,
  /econnrefused/i,
  /enotfound/i,
  /etimedout/i,
  /econnaborted/i,
  /timed ?out/i,
  /timeout/i,
  /aborted/i,
  /service unavailable/i,
  /bad gateway/i,
  /gateway timeout/i,
  /too many requests/i,
  /rate limit/i,
];

const NON_RETRYABLE_PATTERNS = [
  /user rejected/i,
  /user declined/i,
  /signing rejected/i,
  /wallet not connected/i,
  /simulation failed/i,
  /transaction execution failed/i,
  /transaction submission failed/i,
];

/**
 * Classifies an error thrown by an RPC/Horizon operation to determine whether
 * the pool should fail over to the next provider or surface the error directly.
 */
export function classifyRpcError(error: unknown): ClassifiedRpcError {
  if (error instanceof RpcHttpError) {
    const isRateLimit = error.status === 429;
    const isTimeout = error.status === 408 || error.status === 504;
    const retryable =
      isRateLimit || error.status === 408 || error.status >= 500;
    return {
      retryable,
      isRateLimit,
      isTimeout,
      statusCode: error.status,
      retryAfterMs: error.retryAfterMs,
      reason: error.message,
    };
  }

  const errObj =
    error && typeof error === "object"
      ? (error as {
          name?: string;
          message?: string;
          status?: number;
          statusCode?: number;
          response?: { status?: number };
          code?: string | number;
          retryAfterMs?: number;
        })
      : undefined;

  const message =
    errObj?.message || (typeof error === "string" ? error : "Unknown RPC error");
  const name = errObj?.name || "";
  const statusCode =
    typeof errObj?.status === "number"
      ? errObj.status
      : typeof errObj?.statusCode === "number"
        ? errObj.statusCode
        : typeof errObj?.response?.status === "number"
          ? errObj.response.status
          : undefined;

  // Explicit non-retryable domain/wallet errors always propagate immediately.
  if (NON_RETRYABLE_PATTERNS.some((pattern) => pattern.test(message))) {
    return {
      retryable: false,
      isRateLimit: false,
      isTimeout: false,
      statusCode,
      reason: message,
    };
  }

  if (statusCode !== undefined) {
    const isRateLimit = statusCode === 429;
    const isTimeout = statusCode === 408 || statusCode === 504;
    const retryable = isRateLimit || statusCode === 408 || statusCode >= 500;
    return {
      retryable,
      isRateLimit,
      isTimeout,
      statusCode,
      retryAfterMs: errObj?.retryAfterMs,
      reason: message,
    };
  }

  // Check for HTTP status embedded in message (e.g. "HTTP 429" or "Soroban RPC 503")
  const statusMatch = message.match(/\b(408|429|500|502|503|504)\b/);
  if (statusMatch) {
    const parsed = Number(statusMatch[1]);
    return {
      retryable: true,
      isRateLimit: parsed === 429,
      isTimeout: parsed === 408 || parsed === 504,
      statusCode: parsed,
      reason: message,
    };
  }

  const isTimeout =
    name === "AbortError" ||
    name === "TimeoutError" ||
    errObj?.code === "ETIMEDOUT" ||
    /timed ?out|timeout|aborted/i.test(message);

  const isRateLimit = /too many requests|rate limit/i.test(message);

  const isNetworkRetryable =
    isTimeout ||
    isRateLimit ||
    RETRYABLE_NETWORK_PATTERNS.some((pattern) => pattern.test(message));

  return {
    retryable: isNetworkRetryable,
    isRateLimit,
    isTimeout,
    reason: message,
  };
}

// ---------------------------------------------------------------------------
// StellarRpcPool
// ---------------------------------------------------------------------------

interface InternalEntry {
  config: RpcEndpointConfig;
  metrics: RpcEndpointMetrics;
}

const DEFAULT_POOL_CONFIG = {
  emaAlpha: 0.3,
  failureThreshold: 2,
  baseCooldownMs: 15_000,
  rateLimitCooldownMs: 30_000,
  maxCooldownMs: 300_000,
  requestTimeoutMs: 10_000,
  defaultLatencyMs: 500,
} as const;

export class StellarRpcPool {
  private readonly kind: StellarRpcKind;
  private readonly entries = new Map<string, InternalEntry>();
  private readonly listeners = new Set<(event: RpcFailoverEvent) => void>();
  private readonly emaAlpha: number;
  private readonly failureThreshold: number;
  private readonly baseCooldownMs: number;
  private readonly rateLimitCooldownMs: number;
  private readonly maxCooldownMs: number;
  private readonly requestTimeoutMs: number;
  private readonly defaultLatencyMs: number;
  private readonly now: () => number;
  private readonly fetchImpl?: typeof fetch;

  constructor(
    kind: StellarRpcKind,
    endpoints: readonly RpcEndpointConfig[],
    config: RpcPoolConfig = {}
  ) {
    this.kind = kind;
    this.emaAlpha = config.emaAlpha ?? DEFAULT_POOL_CONFIG.emaAlpha;
    this.failureThreshold =
      config.failureThreshold ?? DEFAULT_POOL_CONFIG.failureThreshold;
    this.baseCooldownMs =
      config.baseCooldownMs ?? DEFAULT_POOL_CONFIG.baseCooldownMs;
    this.rateLimitCooldownMs =
      config.rateLimitCooldownMs ?? DEFAULT_POOL_CONFIG.rateLimitCooldownMs;
    this.maxCooldownMs =
      config.maxCooldownMs ?? DEFAULT_POOL_CONFIG.maxCooldownMs;
    this.requestTimeoutMs =
      config.requestTimeoutMs ?? DEFAULT_POOL_CONFIG.requestTimeoutMs;
    this.defaultLatencyMs =
      config.defaultLatencyMs ?? DEFAULT_POOL_CONFIG.defaultLatencyMs;
    this.now = config.now ?? (() => Date.now());
    this.fetchImpl = config.fetchImpl;

    if (config.onFailover) {
      this.listeners.add(config.onFailover);
    }

    endpoints.forEach((ep, idx) => {
      this.addEndpoint({
        ...ep,
        priority: ep.priority ?? idx + 1,
      });
    });
  }

  getKind(): StellarRpcKind {
    return this.kind;
  }

  /** Add or update an endpoint in the pool. */
  addEndpoint(endpoint: RpcEndpointConfig): void {
    const normalizedUrl = normalizeUrl(endpoint.url);
    const priority = endpoint.priority ?? this.entries.size + 1;
    const config: RpcEndpointConfig = {
      ...endpoint,
      url: normalizedUrl,
      priority,
    };

    const existing = this.entries.get(config.id);
    if (existing) {
      existing.config = config;
      existing.metrics.label = config.label;
      existing.metrics.url = config.url;
      existing.metrics.priority = priority;
      return;
    }

    this.entries.set(config.id, {
      config,
      metrics: this.createInitialMetrics(config, priority),
    });
  }

  /** Remove an endpoint by id or URL. */
  removeEndpoint(idOrUrl: string): boolean {
    const entry = this.findEntry(idOrUrl);
    if (!entry) return false;
    return this.entries.delete(entry.config.id);
  }

  /** Subscribe to failover events. Returns an unsubscribe function. */
  subscribe(listener: (event: RpcFailoverEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Returns all configured endpoints. */
  getEndpoints(): RpcEndpointConfig[] {
    return Array.from(this.entries.values()).map((e) => ({ ...e.config }));
  }

  /** Returns a snapshot of health and latency metrics for all endpoints. */
  getMetrics(): RpcEndpointMetrics[] {
    this.refreshCooldowns();
    return Array.from(this.entries.values()).map((e) => ({ ...e.metrics }));
  }

  /** Returns metrics for a single endpoint by id or URL. */
  getEndpointMetrics(idOrUrl: string): RpcEndpointMetrics | undefined {
    this.refreshCooldowns();
    const entry = this.findEntry(idOrUrl);
    return entry ? { ...entry.metrics } : undefined;
  }

  /**
   * Returns all currently eligible (non-cooldown) endpoints ranked from best
   * to worst: healthy endpoints before degraded recovery probes, ordered by
   * lowest EMA latency (with unmeasured endpoints using `defaultLatencyMs` and
   * ties broken by `priority`).
   */
  getRankedEndpoints(): RpcEndpointConfig[] {
    this.refreshCooldowns();
    return Array.from(this.entries.values())
      .filter((entry) => entry.metrics.state !== "cooldown")
      .sort((a, b) => this.compareEntries(a, b))
      .map((entry) => ({ ...entry.config }));
  }

  /**
   * Returns the highest-ranked healthy endpoint, or falls back to the endpoint
   * whose cooldown expires soonest if every provider is currently in cooldown.
   */
  getActiveEndpoint(): RpcEndpointConfig {
    const ranked = this.getRankedEndpoints();
    if (ranked.length > 0) {
      return ranked[0];
    }

    const all = Array.from(this.entries.values());
    if (all.length === 0) {
      throw new RpcPoolExhaustedError(
        this.kind,
        [],
        "RPC pool has no configured endpoints"
      );
    }

    all.sort((a, b) => a.metrics.cooldownUntil - b.metrics.cooldownUntil);
    return { ...all[0].config };
  }

  /** Records a successful call against an endpoint, updating EMA latency and restoring health. */
  recordSuccess(idOrUrl: string, latencyMs: number): void {
    const entry = this.findEntry(idOrUrl);
    if (!entry) return;

    const m = entry.metrics;
    const clampedLatency = Math.max(0, latencyMs);

    m.totalRequests += 1;
    m.totalSuccesses += 1;
    m.consecutiveFailures = 0;
    m.lastLatencyMs = clampedLatency;
    m.latencyEmaMs =
      m.latencyEmaMs === null
        ? clampedLatency
        : this.emaAlpha * clampedLatency + (1 - this.emaAlpha) * m.latencyEmaMs;
    m.state = "healthy";
    m.cooldownUntil = 0;
    m.currentBackoffMs = 0;
    m.lastSuccessAt = this.now();
  }

  /** Records a failed call against an endpoint and applies cooldown backoff when warranted. */
  recordFailure(idOrUrl: string, error: unknown): ClassifiedRpcError {
    const classification = classifyRpcError(error);
    const entry = this.findEntry(idOrUrl);
    if (!entry) return classification;

    const m = entry.metrics;
    const nowMs = this.now();

    m.totalRequests += 1;
    m.totalFailures += 1;
    m.consecutiveFailures += 1;
    m.lastFailureAt = nowMs;
    m.lastError = classification.reason;
    m.lastErrorCode = classification.statusCode;

    if (classification.isRateLimit) {
      m.rateLimitHits += 1;
    }

    // Enter cooldown immediately on HTTP 429, when a degraded half-open probe
    // fails, or once consecutive failures reach `failureThreshold`.
    const shouldCooldown =
      classification.isRateLimit ||
      m.state === "degraded" ||
      m.consecutiveFailures >= this.failureThreshold;

    if (shouldCooldown) {
      const base = classification.isRateLimit
        ? this.rateLimitCooldownMs
        : this.baseCooldownMs;
      const nextBackoff =
        m.currentBackoffMs > 0
          ? Math.min(m.currentBackoffMs * 2, this.maxCooldownMs)
          : base;
      const effectiveCooldown =
        classification.retryAfterMs !== undefined
          ? Math.min(
              Math.max(classification.retryAfterMs, nextBackoff),
              this.maxCooldownMs
            )
          : nextBackoff;

      m.state = "cooldown";
      m.currentBackoffMs = effectiveCooldown;
      m.cooldownUntil = nowMs + effectiveCooldown;
    } else {
      m.state = "degraded";
    }

    return classification;
  }

  /** Resets all health and latency metrics back to initial defaults. */
  reset(): void {
    for (const entry of this.entries.values()) {
      entry.metrics = this.createInitialMetrics(
        entry.config,
        entry.config.priority ?? 1
      );
    }
  }

  /**
   * Executes an async operation against the fastest healthy endpoint,
   * transparently failing over to subsequent healthy endpoints on HTTP 429,
   * 5xx, timeout, or network errors.
   */
  async executeWithFailover<T>(
    operation: (
      endpoint: RpcEndpointConfig,
      signal: AbortSignal
    ) => Promise<T>,
    options: ExecuteWithFailoverOptions = {}
  ): Promise<T> {
    const candidates = this.getRankedEndpoints();
    if (candidates.length === 0) {
      throw new RpcPoolExhaustedError(
        this.kind,
        [],
        "all endpoints are currently in cooldown"
      );
    }

    const limit =
      options.maxAttempts !== undefined
        ? Math.min(options.maxAttempts, candidates.length)
        : candidates.length;
    const timeoutMs = options.timeoutMs ?? this.requestTimeoutMs;
    const attempts: RpcAttemptFailure[] = [];

    for (let i = 0; i < limit; i++) {
      if (options.signal?.aborted) {
        throw createAbortError("Request aborted by caller");
      }

      const endpoint = candidates[i];
      const attemptStart = this.now();
      const { signal, cleanup, didTimeout } = this.createAttemptSignal(
        timeoutMs,
        options.signal
      );

      try {
        const result = await this.runWithTimeout(
          () => operation(endpoint, signal),
          timeoutMs,
          signal,
          options.signal
        );
        cleanup();
        this.recordSuccess(endpoint.id, Math.max(0, this.now() - attemptStart));
        return result;
      } catch (err) {
        cleanup();

        // If the caller explicitly aborted, rethrow immediately without
        // penalizing the endpoint or failing over.
        if (options.signal?.aborted && !didTimeout()) {
          throw err;
        }

        const effectiveErr = didTimeout()
          ? createTimeoutError(
              `Request to ${endpoint.label} timed out after ${timeoutMs}ms`
            )
          : err;

        const classification = classifyRpcError(effectiveErr);

        if (!classification.retryable) {
          throw effectiveErr;
        }

        this.recordFailure(endpoint.id, effectiveErr);

        const failure: RpcAttemptFailure = {
          endpointId: endpoint.id,
          label: endpoint.label,
          url: endpoint.url,
          statusCode: classification.statusCode,
          reason: classification.reason,
          isRateLimit: classification.isRateLimit,
          isTimeout: classification.isTimeout || didTimeout(),
          durationMs: Math.max(0, this.now() - attemptStart),
        };
        attempts.push(failure);

        const nextEndpoint = i + 1 < limit ? candidates[i + 1] : null;
        this.emitFailover({
          kind: this.kind,
          fromEndpoint: endpoint,
          toEndpoint: nextEndpoint,
          failure,
          timestamp: this.now(),
        });
      }
    }

    throw new RpcPoolExhaustedError(this.kind, attempts);
  }

  /**
   * Pooled `fetch` wrapper that automatically fails over on HTTP 429, 408,
   * 5xx, timeouts, and network errors while merging per-provider headers.
   *
   * - For Horizon (REST): `pool.fetch("/accounts/G...", { method: "GET" })`
   * - For Soroban (RPC):  `pool.fetch({ method: "POST", body: ... })`
   */
  async fetch(
    pathOrInit?: string | RequestInit,
    init?: RequestInit,
    options?: ExecuteWithFailoverOptions
  ): Promise<Response> {
    const path = typeof pathOrInit === "string" ? pathOrInit : "";
    const requestInit: RequestInit =
      typeof pathOrInit === "string" ? (init ?? {}) : (pathOrInit ?? {});

    const mergedOptions: ExecuteWithFailoverOptions = {
      ...options,
      signal: options?.signal ?? requestInit.signal ?? undefined,
    };

    return this.executeWithFailover(async (endpoint, signal) => {
      const fetchFn = this.fetchImpl ?? globalThis.fetch;
      if (typeof fetchFn !== "function") {
        throw new Error("Fetch API is not available in this environment");
      }

      const targetUrl = joinEndpointUrl(endpoint.url, path);
      const headers = mergeHeaders(endpoint.headers, requestInit.headers);

      const response = await fetchFn(targetUrl, {
        ...requestInit,
        headers,
        signal,
      });

      if (!response.ok) {
        const isRetryableStatus =
          response.status === 429 ||
          response.status === 408 ||
          response.status >= 500;

        if (isRetryableStatus) {
          const retryAfterHeader =
            typeof response.headers?.get === "function"
              ? response.headers.get("retry-after")
              : null;
          const retryAfterMs = parseRetryAfterMs(retryAfterHeader, this.now());
          throw new RpcHttpError(
            response.status,
            response.statusText || "",
            targetUrl,
            retryAfterMs
          );
        }
      }

      return response;
    }, mergedOptions);
  }

  /**
   * Convenience wrapper for Soroban JSON-RPC 2.0 POST requests with automatic
   * provider failover.
   */
  async jsonRpc<T = unknown>(
    method: string,
    params?: unknown,
    options?: ExecuteWithFailoverOptions
  ): Promise<T> {
    return this.executeWithFailover(async (endpoint, signal) => {
      const fetchFn = this.fetchImpl ?? globalThis.fetch;
      if (typeof fetchFn !== "function") {
        throw new Error("Fetch API is not available in this environment");
      }

      const headers = mergeHeaders(endpoint.headers, {
        "Content-Type": "application/json",
      });

      const payload: Record<string, unknown> = {
        jsonrpc: "2.0",
        id: 1,
        method,
      };
      if (params !== undefined) {
        payload.params = params;
      }

      const response = await fetchFn(endpoint.url, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal,
      });

      if (!response.ok) {
        const retryAfterHeader =
          typeof response.headers?.get === "function"
            ? response.headers.get("retry-after")
            : null;
        const retryAfterMs = parseRetryAfterMs(retryAfterHeader, this.now());
        throw new RpcHttpError(
          response.status,
          response.statusText || "",
          endpoint.url,
          retryAfterMs
        );
      }

      const body = (await response.json()) as {
        result?: T;
        error?: { code?: number; message?: string };
      };

      if (body.error) {
        const errMsg = body.error.message || `JSON-RPC error in ${method}`;
        // JSON-RPC -32005 / rate-limit errors should trigger failover.
        if (
          body.error.code === -32005 ||
          /rate limit|too many requests|overload/i.test(errMsg)
        ) {
          throw new RpcHttpError(429, errMsg, endpoint.url);
        }
        throw new Error(errMsg);
      }

      return body.result as T;
    }, options);
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private createInitialMetrics(
    config: RpcEndpointConfig,
    priority: number
  ): RpcEndpointMetrics {
    return {
      id: config.id,
      label: config.label,
      url: config.url,
      priority,
      state: "healthy",
      latencyEmaMs: null,
      lastLatencyMs: null,
      totalRequests: 0,
      totalSuccesses: 0,
      totalFailures: 0,
      consecutiveFailures: 0,
      rateLimitHits: 0,
      cooldownUntil: 0,
      currentBackoffMs: 0,
      lastSuccessAt: 0,
      lastFailureAt: 0,
    };
  }

  private findEntry(idOrUrl: string): InternalEntry | undefined {
    const byId = this.entries.get(idOrUrl);
    if (byId) return byId;
    const normalized = normalizeUrl(idOrUrl);
    for (const entry of this.entries.values()) {
      if (entry.config.url === normalized) {
        return entry;
      }
    }
    return undefined;
  }

  /**
   * Transitions any endpoints whose cooldown period has elapsed from
   * `"cooldown"` to `"degraded"` (half-open recovery state) so they can be
   * probed again.
   */
  private refreshCooldowns(): void {
    const nowMs = this.now();
    for (const entry of this.entries.values()) {
      if (
        entry.metrics.state === "cooldown" &&
        nowMs >= entry.metrics.cooldownUntil
      ) {
        entry.metrics.state = "degraded";
        entry.metrics.cooldownUntil = 0;
      }
    }
  }

  private compareEntries(a: InternalEntry, b: InternalEntry): number {
    // Healthy endpoints always rank ahead of degraded half-open probes.
    if (a.metrics.state !== b.metrics.state) {
      return a.metrics.state === "healthy" ? -1 : 1;
    }

    const latA = a.metrics.latencyEmaMs ?? this.defaultLatencyMs;
    const latB = b.metrics.latencyEmaMs ?? this.defaultLatencyMs;
    if (latA !== latB) {
      return latA - latB;
    }

    return a.metrics.priority - b.metrics.priority;
  }

  private createAttemptSignal(
    timeoutMs: number,
    externalSignal?: AbortSignal
  ): {
    signal: AbortSignal;
    cleanup: () => void;
    didTimeout: () => boolean;
  } {
    const controller = new AbortController();
    let timedOut = false;

    const onExternalAbort = () => {
      controller.abort(externalSignal?.reason);
    };

    if (externalSignal) {
      if (externalSignal.aborted) {
        controller.abort(externalSignal.reason);
      } else {
        externalSignal.addEventListener("abort", onExternalAbort, {
          once: true,
        });
      }
    }

    const timer =
      timeoutMs > 0 && Number.isFinite(timeoutMs)
        ? setTimeout(() => {
            timedOut = true;
            controller.abort(createTimeoutError("RPC attempt timed out"));
          }, timeoutMs)
        : undefined;

    return {
      signal: controller.signal,
      didTimeout: () => timedOut,
      cleanup: () => {
        if (timer !== undefined) clearTimeout(timer);
        if (externalSignal) {
          externalSignal.removeEventListener("abort", onExternalAbort);
        }
      },
    };
  }

  /**
   * Races `operation()` against the attempt timeout so even operations that
   * ignore `AbortSignal` (such as some SDK calls) still respect `timeoutMs`.
   */
  private async runWithTimeout<T>(
    operation: () => Promise<T>,
    timeoutMs: number,
    attemptSignal: AbortSignal,
    externalSignal?: AbortSignal
  ): Promise<T> {
    if (!(timeoutMs > 0 && Number.isFinite(timeoutMs))) {
      return operation();
    }

    return new Promise<T>((resolve, reject) => {
      let settled = false;

      const onAbort = () => {
        if (settled) return;
        settled = true;
        if (externalSignal?.aborted) {
          reject(createAbortError("Request aborted by caller"));
        } else {
          reject(createTimeoutError(`RPC request timed out after ${timeoutMs}ms`));
        }
      };

      if (attemptSignal.aborted) {
        onAbort();
        return;
      }

      attemptSignal.addEventListener("abort", onAbort, { once: true });

      operation().then(
        (value) => {
          if (settled) return;
          settled = true;
          attemptSignal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        (error) => {
          if (settled) return;
          settled = true;
          attemptSignal.removeEventListener("abort", onAbort);
          reject(error);
        }
      );
    });
  }

  private emitFailover(event: RpcFailoverEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Never let an observer error interrupt failover execution.
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Utility Helpers
// ---------------------------------------------------------------------------

function joinEndpointUrl(baseUrl: string, path: string): string {
  if (!path) return baseUrl;
  if (/^https?:\/\//i.test(path)) return path;
  const cleanBase = baseUrl.replace(/\/+$/, "");
  const cleanPath = path.startsWith("/") ? path : `/${path}`;
  return `${cleanBase}${cleanPath}`;
}

function mergeHeaders(
  providerHeaders?: Record<string, string>,
  requestHeaders?: HeadersInit
): Record<string, string> | undefined {
  if (!providerHeaders && !requestHeaders) return undefined;

  const merged: Record<string, string> = { ...(providerHeaders ?? {}) };

  if (requestHeaders) {
    if (requestHeaders instanceof Headers) {
      requestHeaders.forEach((value, key) => {
        merged[key] = value;
      });
    } else if (Array.isArray(requestHeaders)) {
      for (const [key, value] of requestHeaders) {
        merged[key] = value;
      }
    } else {
      Object.assign(merged, requestHeaders);
    }
  }

  return merged;
}

function createTimeoutError(message: string): Error {
  const err = new Error(message);
  err.name = "TimeoutError";
  return err;
}

function createAbortError(message: string): Error {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

// ---------------------------------------------------------------------------
// Factory & Singleton Pools
// ---------------------------------------------------------------------------

export function createStellarRpcPool(
  kind: StellarRpcKind,
  endpoints?: readonly RpcEndpointConfig[],
  config?: RpcPoolConfig
): StellarRpcPool {
  return new StellarRpcPool(
    kind,
    endpoints ?? buildDefaultEndpoints(kind),
    config
  );
}

export const sorobanRpcPool = createStellarRpcPool("soroban");
export const horizonRpcPool = createStellarRpcPool("horizon");
