export type FriendbotStatus =
  | "idle"
  | "funding"
  | "retrying"
  | "funded"
  | "already_funded"
  | "rate_limited"
  | "error";

export interface FriendbotState {
  status: FriendbotStatus;
  address: string | null;
  cooldownUntil: number | null;
  consecutiveRateLimits: number;
  retryAttempt: number;
  maxRetries: number;
  lastError: string | null;
  lastFundedAt: number | null;
  lastEndpoint: string | null;
  fallbackUrl: string;
}

export interface FriendbotFundResult {
  ok: boolean;
  status: FriendbotStatus;
  address: string;
  alreadyFunded?: boolean;
  cooldownUntil?: number | null;
  retryAfterMs?: number;
  attempts: number;
  endpoint?: string;
  error?: string;
}

export interface FriendbotStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface FriendbotServiceOptions {
  endpoints?: string[];
  storageKey?: string;
  storage?: FriendbotStorage | null;
  fetchImpl?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  maxRetries?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  rateLimitBaseCooldownMs?: number;
  rateLimitMaxCooldownMs?: number;
  fallbackUrl?: string;
}

interface PersistedCooldown {
  cooldownUntil: number;
  consecutiveRateLimits: number;
  address: string | null;
  lastError: string | null;
}

export const DEFAULT_FRIENDBOT_ENDPOINTS = ["https://friendbot.stellar.org"];
export const DEFAULT_FRIENDBOT_STORAGE_KEY = "spoovault_friendbot_cooldown_v1";
export const STELLAR_TESTNET_FAUCET_FALLBACK_URL =
  "https://laboratory.stellar.org/#account-creator?network=test";

const STELLAR_PUBLIC_KEY_REGEX = /^G[A-Z2-7]{55}$/;

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

const getDefaultStorage = (): FriendbotStorage | null => {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
};

/**
 * Parse an HTTP Retry-After header value (either delta-seconds or HTTP-date)
 * into milliseconds from `nowMs`. Returns `null` if absent or unparseable.
 */
export const parseRetryAfterMs = (
  headerValue: string | null | undefined,
  nowMs: number = Date.now()
): number | null => {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;

  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds)) return null;
    return Math.max(0, Math.ceil(seconds * 1000));
  }

  const parsedDate = Date.parse(trimmed);
  if (!Number.isNaN(parsedDate)) {
    return Math.max(0, parsedDate - nowMs);
  }

  return null;
};

/**
 * Format remaining cooldown milliseconds into a compact human-readable countdown.
 * Examples: "0s", "45s", "02:05", "1:05:30"
 */
export const formatCooldown = (remainingMs: number): string => {
  const totalSeconds = Math.max(0, Math.ceil(remainingMs / 1000));
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  if (hours > 0) {
    return `${hours}:${pad(minutes)}:${pad(seconds)}`;
  }
  return `${pad(minutes)}:${pad(seconds)}`;
};

const buildFriendbotUrl = (endpoint: string, address: string): string => {
  const base = endpoint.replace(/\/+$/, "");
  return `${base}/?addr=${encodeURIComponent(address)}`;
};

const isAlreadyFundedBody = (bodyText: string): boolean => {
  const normalized = bodyText.toLowerCase();
  return (
    normalized.includes("createaccountalreadyexist") ||
    normalized.includes("op_already_exists") ||
    normalized.includes("already funded") ||
    normalized.includes("already exists")
  );
};

export class FriendbotService {
  private readonly endpoints: string[];
  private readonly storageKey: string;
  private readonly storage: FriendbotStorage | null;
  private readonly fetchImpl: typeof fetch | undefined;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly maxRetries: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly rateLimitBaseCooldownMs: number;
  private readonly rateLimitMaxCooldownMs: number;
  private readonly fallbackUrl: string;

  private state: FriendbotState;
  private listeners = new Set<(state: FriendbotState) => void>();

  constructor(options: FriendbotServiceOptions = {}) {
    this.endpoints =
      options.endpoints && options.endpoints.length > 0
        ? [...options.endpoints]
        : [...DEFAULT_FRIENDBOT_ENDPOINTS];
    this.storageKey = options.storageKey ?? DEFAULT_FRIENDBOT_STORAGE_KEY;
    this.storage =
      options.storage !== undefined ? options.storage : getDefaultStorage();
    this.fetchImpl = options.fetchImpl;
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? defaultSleep;
    this.maxRetries = Math.max(0, options.maxRetries ?? 3);
    this.baseBackoffMs = Math.max(10, options.baseBackoffMs ?? 1000);
    this.maxBackoffMs = Math.max(this.baseBackoffMs, options.maxBackoffMs ?? 30_000);
    this.rateLimitBaseCooldownMs = Math.max(
      1000,
      options.rateLimitBaseCooldownMs ?? 30_000
    );
    this.rateLimitMaxCooldownMs = Math.max(
      this.rateLimitBaseCooldownMs,
      options.rateLimitMaxCooldownMs ?? 15 * 60_000
    );
    this.fallbackUrl = options.fallbackUrl ?? STELLAR_TESTNET_FAUCET_FALLBACK_URL;

    this.state = this.createInitialState();
    this.hydrateCooldown();
  }

  private createInitialState(): FriendbotState {
    return {
      status: "idle",
      address: null,
      cooldownUntil: null,
      consecutiveRateLimits: 0,
      retryAttempt: 0,
      maxRetries: this.maxRetries,
      lastError: null,
      lastFundedAt: null,
      lastEndpoint: null,
      fallbackUrl: this.fallbackUrl,
    };
  }

  private resolveFetch(): typeof fetch {
    if (this.fetchImpl) return this.fetchImpl;
    if (typeof fetch === "function") return fetch;
    throw new Error("Fetch API is not available in this environment");
  }

  private emit(): void {
    const snapshot = this.getState();
    for (const listener of this.listeners) {
      try {
        listener(snapshot);
      } catch {
        // isolate subscriber errors
      }
    }
  }

  private setState(patch: Partial<FriendbotState>): void {
    this.state = { ...this.state, ...patch };
    this.emit();
  }

  private persistCooldown(): void {
    if (!this.storage) return;
    try {
      if (this.state.cooldownUntil && this.state.cooldownUntil > this.now()) {
        const payload: PersistedCooldown = {
          cooldownUntil: this.state.cooldownUntil,
          consecutiveRateLimits: this.state.consecutiveRateLimits,
          address: this.state.address,
          lastError: this.state.lastError,
        };
        this.storage.setItem(this.storageKey, JSON.stringify(payload));
      } else {
        this.storage.removeItem(this.storageKey);
      }
    } catch {
      // ignore storage quota/security errors
    }
  }

  private hydrateCooldown(): void {
    if (!this.storage) return;
    try {
      const raw = this.storage.getItem(this.storageKey);
      if (!raw) return;
      const parsed = JSON.parse(raw) as Partial<PersistedCooldown>;
      if (
        typeof parsed.cooldownUntil === "number" &&
        Number.isFinite(parsed.cooldownUntil) &&
        parsed.cooldownUntil > this.now()
      ) {
        this.state = {
          ...this.state,
          status: "rate_limited",
          cooldownUntil: parsed.cooldownUntil,
          consecutiveRateLimits:
            typeof parsed.consecutiveRateLimits === "number" &&
            parsed.consecutiveRateLimits > 0
              ? parsed.consecutiveRateLimits
              : 1,
          address: typeof parsed.address === "string" ? parsed.address : null,
          lastError:
            typeof parsed.lastError === "string"
              ? parsed.lastError
              : "Friendbot faucet rate limit active.",
        };
      } else {
        this.storage.removeItem(this.storageKey);
      }
    } catch {
      try {
        this.storage.removeItem(this.storageKey);
      } catch {
        // ignore
      }
    }
  }

  public getState(): FriendbotState {
    if (
      this.state.status === "rate_limited" &&
      this.state.cooldownUntil !== null &&
      this.state.cooldownUntil <= this.now()
    ) {
      return {
        ...this.state,
        cooldownUntil: this.state.cooldownUntil,
      };
    }
    return { ...this.state };
  }

  public getRemainingCooldownMs(): number {
    if (!this.state.cooldownUntil) return 0;
    return Math.max(0, this.state.cooldownUntil - this.now());
  }

  public isRateLimited(): boolean {
    return this.getRemainingCooldownMs() > 0;
  }

  public subscribe(listener: (state: FriendbotState) => void): () => void {
    this.listeners.add(listener);
    listener(this.getState());
    return () => {
      this.listeners.delete(listener);
    };
  }

  public clearCooldown(): void {
    this.state = {
      ...this.state,
      status: this.state.status === "rate_limited" ? "idle" : this.state.status,
      cooldownUntil: null,
      consecutiveRateLimits: 0,
      lastError: this.state.status === "rate_limited" ? null : this.state.lastError,
    };
    this.persistCooldown();
    this.emit();
  }

  public reset(): void {
    this.state = this.createInitialState();
    this.persistCooldown();
    this.emit();
  }

  public async fundAccount(
    address: string,
    options: { force?: boolean } = {}
  ): Promise<FriendbotFundResult> {
    const trimmedAddress = address.trim();
    if (!STELLAR_PUBLIC_KEY_REGEX.test(trimmedAddress)) {
      const error = "Invalid Stellar public key format for Friendbot funding.";
      this.setState({
        status: "error",
        address: trimmedAddress || null,
        lastError: error,
      });
      return {
        ok: false,
        status: "error",
        address: trimmedAddress,
        attempts: 0,
        error,
      };
    }

    const remainingMs = this.getRemainingCooldownMs();
    if (!options.force && remainingMs > 0) {
      const cooldownUntil = this.state.cooldownUntil;
      const error = `Friendbot rate limit active. Retry in ${formatCooldown(remainingMs)}.`;
      this.setState({
        status: "rate_limited",
        address: trimmedAddress,
        lastError: error,
      });
      return {
        ok: false,
        status: "rate_limited",
        address: trimmedAddress,
        cooldownUntil,
        retryAfterMs: remainingMs,
        attempts: 0,
        error,
      };
    }

    const fetcher = this.resolveFetch();
    this.setState({
      status: "funding",
      address: trimmedAddress,
      retryAttempt: 0,
      lastError: null,
    });

    const totalAttempts = this.maxRetries + 1;
    let attempts = 0;
    let lastError = "Unable to reach Stellar Testnet Friendbot.";
    let lastEndpoint: string | undefined;
    let rateLimitedEndpoints = 0;
    let lastRetryAfterMs: number | null = null;

    for (let attempt = 0; attempt < totalAttempts; attempt++) {
      attempts = attempt + 1;
      const endpoint = this.endpoints[attempt % this.endpoints.length];
      lastEndpoint = endpoint;
      const url = buildFriendbotUrl(endpoint, trimmedAddress);

      try {
        const response = await fetcher(url, { method: "GET" });

        if (response.ok) {
          this.state = {
            ...this.state,
            status: "funded",
            address: trimmedAddress,
            cooldownUntil: null,
            consecutiveRateLimits: 0,
            retryAttempt: 0,
            lastError: null,
            lastFundedAt: this.now(),
            lastEndpoint: endpoint,
          };
          this.persistCooldown();
          this.emit();
          return {
            ok: true,
            status: "funded",
            address: trimmedAddress,
            attempts,
            endpoint,
          };
        }

        if (response.status === 400) {
          const bodyText = await response.text().catch(() => "");
          if (isAlreadyFundedBody(bodyText)) {
            this.state = {
              ...this.state,
              status: "already_funded",
              address: trimmedAddress,
              cooldownUntil: null,
              consecutiveRateLimits: 0,
              retryAttempt: 0,
              lastError: null,
              lastFundedAt: this.now(),
              lastEndpoint: endpoint,
            };
            this.persistCooldown();
            this.emit();
            return {
              ok: true,
              status: "already_funded",
              address: trimmedAddress,
              alreadyFunded: true,
              attempts,
              endpoint,
            };
          }

          lastError = `Friendbot rejected funding request (HTTP 400).`;
          this.setState({
            status: "error",
            address: trimmedAddress,
            retryAttempt: 0,
            lastError,
            lastEndpoint: endpoint,
          });
          return {
            ok: false,
            status: "error",
            address: trimmedAddress,
            attempts,
            endpoint,
            error: lastError,
          };
        }

        if (response.status === 429) {
          rateLimitedEndpoints += 1;
          const retryHeader = response.headers?.get?.("Retry-After") ?? null;
          lastRetryAfterMs = parseRetryAfterMs(retryHeader, this.now());

          // If additional fallback endpoints haven't been tried yet, try the next one immediately.
          if (
            rateLimitedEndpoints < this.endpoints.length &&
            attempt < totalAttempts - 1
          ) {
            this.setState({
              status: "retrying",
              address: trimmedAddress,
              retryAttempt: attempt + 1,
              lastError: `Primary Friendbot rate-limited (HTTP 429). Switching to fallback endpoint...`,
              lastEndpoint: endpoint,
            });
            continue;
          }

          const nextConsecutive = this.state.consecutiveRateLimits + 1;
          const exponentialCooldownMs = Math.min(
            this.rateLimitMaxCooldownMs,
            this.rateLimitBaseCooldownMs * Math.pow(2, nextConsecutive - 1)
          );
          const effectiveCooldownMs =
            lastRetryAfterMs !== null && lastRetryAfterMs > 0
              ? lastRetryAfterMs
              : exponentialCooldownMs;

          const cooldownUntil = this.now() + effectiveCooldownMs;
          const error = `Friendbot faucet rate limit reached (HTTP 429). Retry in ${formatCooldown(effectiveCooldownMs)}.`;

          this.state = {
            ...this.state,
            status: "rate_limited",
            address: trimmedAddress,
            cooldownUntil,
            consecutiveRateLimits: nextConsecutive,
            retryAttempt: 0,
            lastError: error,
            lastEndpoint: endpoint,
          };
          this.persistCooldown();
          this.emit();

          return {
            ok: false,
            status: "rate_limited",
            address: trimmedAddress,
            cooldownUntil,
            retryAfterMs: effectiveCooldownMs,
            attempts,
            endpoint,
            error,
          };
        }

        if (response.status >= 500) {
          lastError = `Friendbot service unavailable (HTTP ${response.status}).`;
        } else {
          lastError = `Friendbot request failed (HTTP ${response.status}).`;
          this.setState({
            status: "error",
            address: trimmedAddress,
            retryAttempt: 0,
            lastError,
            lastEndpoint: endpoint,
          });
          return {
            ok: false,
            status: "error",
            address: trimmedAddress,
            attempts,
            endpoint,
            error: lastError,
          };
        }
      } catch (err) {
        const message =
          err instanceof Error && err.message
            ? err.message
            : "Network error contacting Friendbot";
        lastError = `Friendbot network error: ${message}`;
      }

      if (attempt < totalAttempts - 1) {
        const backoffMs = Math.min(
          this.maxBackoffMs,
          this.baseBackoffMs * Math.pow(2, attempt)
        );
        this.setState({
          status: "retrying",
          address: trimmedAddress,
          retryAttempt: attempt + 1,
          lastError,
          lastEndpoint: endpoint,
        });
        await this.sleep(backoffMs);
      }
    }

    this.setState({
      status: "error",
      address: trimmedAddress,
      retryAttempt: 0,
      lastError,
      lastEndpoint: lastEndpoint ?? null,
    });

    return {
      ok: false,
      status: "error",
      address: trimmedAddress,
      attempts,
      endpoint: lastEndpoint,
      error: lastError,
    };
  }
}

export const friendbotService = new FriendbotService();

export const fundTestnetAccount = (
  address: string,
  options?: { force?: boolean }
): Promise<FriendbotFundResult> => friendbotService.fundAccount(address, options);
