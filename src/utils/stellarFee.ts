/**
 * Dynamic Stellar transaction fee estimation with smooth surge-pricing buffers.
 *
 * Queries Horizon's `GET /fee_stats` endpoint to inspect current ledger
 * capacity usage and fee percentiles (min, p50, p90, p95), then scales
 * inclusion fees smoothly according to the user's selected transaction
 * priority (`slow`, `normal`, `fast`) within a configurable max fee cap.
 *
 * Falls back gracefully to safe defaults whenever Horizon is unreachable.
 */

export type TransactionPriority = "slow" | "normal" | "fast";

export type CongestionLevel = "low" | "moderate" | "high" | "surge";

export interface HorizonFeeDistribution {
  max: string;
  min: string;
  mode: string;
  p10: string;
  p20: string;
  p30: string;
  p40: string;
  p50: string;
  p60: string;
  p70: string;
  p80: string;
  p90: string;
  p95: string;
  p99: string;
}

export interface HorizonFeeStats {
  last_ledger: string;
  last_ledger_base_fee: string;
  ledger_capacity_usage: string;
  fee_charged: HorizonFeeDistribution;
  max_fee: HorizonFeeDistribution;
}

export interface NormalizedFeeStats {
  baseFee: number;
  min: number;
  median: number;
  high: number;
  surge: number;
  capacityUsage: number;
  lastLedger: number;
  isFallback: boolean;
  fetchedAt: number;
}

export interface FeeEstimate {
  priority: TransactionPriority;
  feeStroops: number;
  feeString: string;
  feeXlm: string;
  baseFee: number;
  surgeMultiplier: number;
  congestionLevel: CongestionLevel;
  capacityUsage: number;
  wasCapped: boolean;
  maxFeeCap: number;
  isFallback: boolean;
}

export interface FeeEstimationOptions {
  /** Upper bound in stroops for the calculated transaction fee. */
  maxFeeCapStroops?: number;
  /** Number of operations in the transaction (default: 1). */
  operationCount?: number;
}

export interface FetchFeeStatsOptions {
  horizonUrl?: string;
  network?: string | null;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  bypassCache?: boolean;
  now?: number;
}

export interface EstimateDynamicFeeOptions
  extends FeeEstimationOptions,
    FetchFeeStatsOptions {}

export const STROOPS_PER_XLM = 10_000_000;
export const DEFAULT_BASE_FEE_STROOPS = 100;
export const DEFAULT_MAX_FEE_CAP_STROOPS = 1_000_000; // 0.1 XLM
export const DEFAULT_HORIZON_TESTNET_URL = "https://horizon-testnet.stellar.org";
export const DEFAULT_HORIZON_MAINNET_URL = "https://horizon.stellar.org";
export const DEFAULT_FEE_CACHE_TTL_MS = 15_000;
export const DEFAULT_FETCH_TIMEOUT_MS = 4_000;
export const PRIORITY_STORAGE_KEY = "spoovault-stellar-tx-priority";

export const VALID_PRIORITIES: readonly TransactionPriority[] = [
  "slow",
  "normal",
  "fast",
] as const;

interface PriorityCurveConfig {
  /** Minimum multiplier applied at 0% ledger capacity usage. */
  baseMultiplier: number;
  /** Additional smooth multiplier added as ledger capacity approaches 100%. */
  surgeBufferGain: number;
}

const PRIORITY_CURVES: Record<TransactionPriority, PriorityCurveConfig> = {
  slow: {
    baseMultiplier: 1.0,
    surgeBufferGain: 0.15,
  },
  normal: {
    baseMultiplier: 1.1,
    surgeBufferGain: 0.4,
  },
  fast: {
    baseMultiplier: 1.25,
    surgeBufferGain: 0.75,
  },
};

const clamp = (value: number, min: number, max: number): number =>
  Math.min(Math.max(value, min), max);

/**
 * Hermite smoothstep interpolation in [0, 1] for smooth transitions without cliffs.
 */
const smoothstep = (edge0: number, edge1: number, x: number): number => {
  if (edge1 <= edge0) return x >= edge1 ? 1 : 0;
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
};

const parsePositiveInt = (value: unknown, fallback: number): number => {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return Math.floor(value);
  }
  if (typeof value === "string") {
    const parsed = Number.parseInt(value.trim(), 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return fallback;
};

const parseCapacityUsage = (value: unknown): number => {
  const num =
    typeof value === "number"
      ? value
      : typeof value === "string"
        ? Number.parseFloat(value.trim())
        : NaN;
  if (!Number.isFinite(num)) return 0;
  return clamp(num, 0, 1);
};

/**
 * Safe fallback fee statistics used when Horizon is unreachable or returns
 * malformed data.
 */
export const createFallbackFeeStats = (now = Date.now()): NormalizedFeeStats => ({
  baseFee: DEFAULT_BASE_FEE_STROOPS,
  min: DEFAULT_BASE_FEE_STROOPS,
  median: DEFAULT_BASE_FEE_STROOPS,
  high: 500,
  surge: 1_000,
  capacityUsage: 0,
  lastLedger: 0,
  isFallback: true,
  fetchedAt: now,
});

/**
 * Parse and normalize a raw Horizon `GET /fee_stats` response payload.
 * Guarantees valid positive stroop integers and monotonic percentiles.
 */
export const parseFeeStats = (
  raw: Partial<HorizonFeeStats> | null | undefined,
  now = Date.now()
): NormalizedFeeStats => {
  if (!raw || typeof raw !== "object") {
    return createFallbackFeeStats(now);
  }

  const baseFee = parsePositiveInt(
    raw.last_ledger_base_fee,
    DEFAULT_BASE_FEE_STROOPS
  );
  const charged = raw.fee_charged;
  const maxFeeDist = raw.max_fee;

  const rawMin = parsePositiveInt(charged?.min, baseFee);
  const rawMedian = parsePositiveInt(
    charged?.p50,
    parsePositiveInt(maxFeeDist?.p50, rawMin)
  );
  const rawHigh = parsePositiveInt(
    charged?.p90,
    parsePositiveInt(maxFeeDist?.p90, rawMedian)
  );
  const rawSurge = parsePositiveInt(
    charged?.p95,
    parsePositiveInt(maxFeeDist?.p95, rawHigh)
  );

  const min = Math.max(baseFee, rawMin);
  const median = Math.max(min, rawMedian);
  const high = Math.max(median, rawHigh);
  const surge = Math.max(high, rawSurge);

  const capacityUsage = parseCapacityUsage(raw.ledger_capacity_usage);
  const lastLedger = parsePositiveInt(raw.last_ledger, 0);

  return {
    baseFee,
    min,
    median,
    high,
    surge,
    capacityUsage,
    lastLedger,
    isFallback: false,
    fetchedAt: now,
  };
};

/**
 * Classify ledger congestion from capacity usage and observed fee inflation.
 */
export const getCongestionLevel = (
  stats: Pick<NormalizedFeeStats, "baseFee" | "median" | "high" | "capacityUsage">
): CongestionLevel => {
  const base = Math.max(1, stats.baseFee);
  const medianRatio = stats.median / base;
  const highRatio = stats.high / base;

  if (stats.capacityUsage >= 0.9 || medianRatio >= 5) {
    return "surge";
  }
  if (stats.capacityUsage >= 0.7 || medianRatio >= 2) {
    return "high";
  }
  if (stats.capacityUsage >= 0.4 || highRatio > 1.5) {
    return "moderate";
  }
  return "low";
};

/**
 * Compute the smooth surge-buffer multiplier for a priority tier given
 * current ledger capacity usage `u` in [0, 1].
 *
 * Uses a smooth quadratic ramp `baseMultiplier + surgeBufferGain * u^2` so
 * fee scaling accelerates gently during light load and ramps up smoothly as
 * ledgers approach saturation, avoiding sudden step cliffs.
 */
export const computeSurgeMultiplier = (
  priority: TransactionPriority,
  capacityUsage: number
): number => {
  const u = clamp(capacityUsage, 0, 1);
  const curve = PRIORITY_CURVES[priority];
  const raw = curve.baseMultiplier + curve.surgeBufferGain * u * u;
  return Math.round(raw * 1000) / 1000;
};

/**
 * Format stroops as a clean XLM decimal string (up to 7 decimal places,
 * trailing zeros trimmed).
 */
export const stroopsToXlm = (stroops: number): string => {
  const safe = Number.isFinite(stroops) && stroops > 0 ? Math.floor(stroops) : 0;
  const raw = (safe / STROOPS_PER_XLM).toFixed(7);
  return raw.replace(/\.?0+$/, "") || "0";
};

const computeRawFeeForPriority = (
  priority: TransactionPriority,
  stats: NormalizedFeeStats
): { anchorFee: number; multiplier: number; unCappedPerOp: number } => {
  const u = clamp(stats.capacityUsage, 0, 1);
  const multiplier = computeSurgeMultiplier(priority, u);

  let anchorFee: number;
  if (priority === "slow") {
    // Blend gently from min toward median as congestion builds
    const blend = smoothstep(0.4, 1.0, u) * 0.5;
    anchorFee = stats.min + (stats.median - stats.min) * blend;
  } else if (priority === "normal") {
    // Anchor on p50 median, blending smoothly toward p90 under heavy load
    const blend = smoothstep(0.6, 1.0, u) * 0.5;
    anchorFee = stats.median + (stats.high - stats.median) * blend;
  } else {
    // Anchor on p90 high, blending smoothly toward p95 surge under heavy load
    const blend = smoothstep(0.5, 1.0, u);
    anchorFee = stats.high + (stats.surge - stats.high) * blend;
  }

  const unCappedPerOp = Math.max(
    stats.baseFee,
    Math.ceil(anchorFee * multiplier)
  );

  return { anchorFee, multiplier, unCappedPerOp };
};

/**
 * Calculate a dynamic fee estimate for a given transaction priority and
 * normalized Horizon fee statistics.
 */
export const calculateDynamicFee = (
  stats: NormalizedFeeStats,
  priority: TransactionPriority = "normal",
  options: FeeEstimationOptions = {}
): FeeEstimate => {
  const operationCount = Math.max(
    1,
    Math.floor(options.operationCount ?? 1)
  );
  const minFloor = stats.baseFee * operationCount;
  const requestedCap =
    options.maxFeeCapStroops !== undefined &&
    Number.isFinite(options.maxFeeCapStroops) &&
    options.maxFeeCapStroops > 0
      ? Math.floor(options.maxFeeCapStroops)
      : DEFAULT_MAX_FEE_CAP_STROOPS;
  const maxFeeCap = Math.max(minFloor, requestedCap);

  // Enforce monotonic ordering across tiers (slow <= normal <= fast)
  const slowRaw = computeRawFeeForPriority("slow", stats);
  const normalRaw = computeRawFeeForPriority("normal", stats);
  const fastRaw = computeRawFeeForPriority("fast", stats);

  const slowPerOp = slowRaw.unCappedPerOp;
  const normalPerOp = Math.max(slowPerOp, normalRaw.unCappedPerOp);
  const fastPerOp = Math.max(normalPerOp, fastRaw.unCappedPerOp);

  const selectedPerOp =
    priority === "slow"
      ? slowPerOp
      : priority === "normal"
        ? normalPerOp
        : fastPerOp;

  const selectedMultiplier =
    priority === "slow"
      ? slowRaw.multiplier
      : priority === "normal"
        ? normalRaw.multiplier
        : fastRaw.multiplier;

  const uncappedTotal = Math.max(minFloor, selectedPerOp * operationCount);
  const wasCapped = uncappedTotal > maxFeeCap;
  const feeStroops = wasCapped ? maxFeeCap : uncappedTotal;

  return {
    priority,
    feeStroops,
    feeString: String(feeStroops),
    feeXlm: stroopsToXlm(feeStroops),
    baseFee: stats.baseFee,
    surgeMultiplier: selectedMultiplier,
    congestionLevel: getCongestionLevel(stats),
    capacityUsage: stats.capacityUsage,
    wasCapped,
    maxFeeCap,
    isFallback: stats.isFallback,
  };
};

/**
 * Compute fee estimates for all three priority tiers at once.
 */
export const estimateAllPriorityFees = (
  stats: NormalizedFeeStats,
  options: FeeEstimationOptions = {}
): Record<TransactionPriority, FeeEstimate> => ({
  slow: calculateDynamicFee(stats, "slow", options),
  normal: calculateDynamicFee(stats, "normal", options),
  fast: calculateDynamicFee(stats, "fast", options),
});

/**
 * Resolve the Horizon base URL for the active Stellar network.
 */
export const getHorizonUrl = (network?: string | null): string => {
  const envUrl =
    typeof import.meta !== "undefined"
      ? (import.meta.env?.VITE_STELLAR_HORIZON_URL as string | undefined)
      : undefined;
  if (envUrl && envUrl.trim().length > 0) {
    return envUrl.trim().replace(/\/+$/, "");
  }

  const normalized = (network || "").trim().toUpperCase();
  if (normalized === "PUBLIC" || normalized === "MAINNET") {
    return DEFAULT_HORIZON_MAINNET_URL;
  }
  return DEFAULT_HORIZON_TESTNET_URL;
};

// Short-lived in-memory cache keyed by Horizon URL
interface CachedFeeStatsEntry {
  stats: NormalizedFeeStats;
  expiresAt: number;
}

const feeStatsCache = new Map<string, CachedFeeStatsEntry>();

export const clearFeeStatsCache = (): void => {
  feeStatsCache.clear();
};

/**
 * Fetch current fee statistics from Horizon `GET /fee_stats`.
 * Never throws: returns safe fallback defaults if Horizon is unreachable,
 * times out, or returns an unexpected payload.
 */
export const fetchHorizonFeeStats = async (
  options: FetchFeeStatsOptions = {}
): Promise<NormalizedFeeStats> => {
  const now = options.now ?? Date.now();
  const baseUrl = (
    options.horizonUrl?.trim().replace(/\/+$/, "") ||
    getHorizonUrl(options.network)
  );

  if (!options.bypassCache) {
    const cached = feeStatsCache.get(baseUrl);
    if (cached && cached.expiresAt > now) {
      return cached.stats;
    }
  }

  const fetchImpl =
    options.fetchFn ??
    (typeof globalThis.fetch === "function" ? globalThis.fetch.bind(globalThis) : null);

  if (!fetchImpl) {
    return createFallbackFeeStats(now);
  }

  const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const controller =
    typeof AbortController !== "undefined" ? new AbortController() : null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  if (controller && timeoutMs > 0) {
    timer = setTimeout(() => controller.abort(), timeoutMs);
  }

  try {
    const response = await fetchImpl(`${baseUrl}/fee_stats`, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: controller?.signal,
    });

    if (!response.ok) {
      return createFallbackFeeStats(now);
    }

    const payload = (await response.json()) as Partial<HorizonFeeStats>;
    if (!payload || typeof payload !== "object" || !payload.fee_charged) {
      return createFallbackFeeStats(now);
    }

    const normalized = parseFeeStats(payload, now);
    feeStatsCache.set(baseUrl, {
      stats: normalized,
      expiresAt: now + DEFAULT_FEE_CACHE_TTL_MS,
    });
    return normalized;
  } catch {
    return createFallbackFeeStats(now);
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
};

/**
 * High-level helper: fetches Horizon `fee_stats` (with caching & safe fallback)
 * and computes the dynamic fee estimate for the chosen priority.
 */
export const estimateDynamicFee = async (
  priority: TransactionPriority = "normal",
  options: EstimateDynamicFeeOptions = {}
): Promise<FeeEstimate> => {
  const stats = await fetchHorizonFeeStats(options);
  return calculateDynamicFee(stats, priority, options);
};

export const isTransactionPriority = (
  value: unknown
): value is TransactionPriority =>
  typeof value === "string" &&
  (VALID_PRIORITIES as readonly string[]).includes(value);

/**
 * Read the persisted user transaction priority from localStorage (defaults to "normal").
 */
export const getStoredTransactionPriority = (): TransactionPriority => {
  try {
    if (typeof localStorage === "undefined") return "normal";
    const stored = localStorage.getItem(PRIORITY_STORAGE_KEY);
    return isTransactionPriority(stored) ? stored : "normal";
  } catch {
    return "normal";
  }
};

/**
 * Persist the user's preferred transaction priority to localStorage.
 */
export const setStoredTransactionPriority = (
  priority: TransactionPriority
): void => {
  if (!isTransactionPriority(priority)) return;
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(PRIORITY_STORAGE_KEY, priority);
    }
  } catch {
    // Ignore storage quota / privacy mode errors
  }
};
