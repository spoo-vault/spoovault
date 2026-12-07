import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  DEFAULT_BASE_FEE_STROOPS,
  DEFAULT_HORIZON_MAINNET_URL,
  DEFAULT_HORIZON_TESTNET_URL,
  DEFAULT_MAX_FEE_CAP_STROOPS,
  PRIORITY_STORAGE_KEY,
  calculateDynamicFee,
  clearFeeStatsCache,
  computeSurgeMultiplier,
  createFallbackFeeStats,
  estimateAllPriorityFees,
  estimateDynamicFee,
  fetchHorizonFeeStats,
  getCongestionLevel,
  getHorizonUrl,
  getStoredTransactionPriority,
  isTransactionPriority,
  parseFeeStats,
  setStoredTransactionPriority,
  stroopsToXlm,
  type HorizonFeeStats,
  type NormalizedFeeStats,
  type TransactionPriority,
} from "../utils/stellarFee";

const makeHorizonPayload = (
  overrides: Partial<{
    last_ledger: string;
    last_ledger_base_fee: string;
    ledger_capacity_usage: string;
    min: string;
    p50: string;
    p90: string;
    p95: string;
    max: string;
  }> = {}
): HorizonFeeStats => {
  const min = overrides.min ?? "100";
  const p50 = overrides.p50 ?? "100";
  const p90 = overrides.p90 ?? "200";
  const p95 = overrides.p95 ?? "500";
  const max = overrides.max ?? "1000";

  const dist = {
    max,
    min,
    mode: p50,
    p10: min,
    p20: min,
    p30: min,
    p40: p50,
    p50,
    p60: p50,
    p70: p50,
    p80: p90,
    p90,
    p95,
    p99: max,
  };

  return {
    last_ledger: overrides.last_ledger ?? "1234567",
    last_ledger_base_fee: overrides.last_ledger_base_fee ?? "100",
    ledger_capacity_usage: overrides.ledger_capacity_usage ?? "0.25",
    fee_charged: dist,
    max_fee: dist,
  };
};

class MockLocalStorage {
  private store: Record<string, string> = {};
  getItem(key: string): string | null {
    return this.store[key] ?? null;
  }
  setItem(key: string, value: string): void {
    this.store[key] = String(value);
  }
  removeItem(key: string): void {
    delete this.store[key];
  }
  clear(): void {
    this.store = {};
  }
}

describe("stellarFee utility", () => {
  beforeEach(() => {
    clearFeeStatsCache();
    vi.unstubAllEnvs();
    if (typeof globalThis.localStorage === "undefined") {
      (globalThis as unknown as { localStorage: MockLocalStorage }).localStorage =
        new MockLocalStorage();
    }
    globalThis.localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  describe("parseFeeStats", () => {
    it("parses valid Horizon fee_stats payloads", () => {
      const payload = makeHorizonPayload({
        last_ledger: "50012345",
        last_ledger_base_fee: "100",
        ledger_capacity_usage: "0.72",
        min: "100",
        p50: "250",
        p90: "800",
        p95: "1500",
      });

      const stats = parseFeeStats(payload, 1_700_000_000_000);
      expect(stats).toEqual({
        baseFee: 100,
        min: 100,
        median: 250,
        high: 800,
        surge: 1500,
        capacityUsage: 0.72,
        lastLedger: 50012345,
        isFallback: false,
        fetchedAt: 1_700_000_000_000,
      });
    });

    it("falls back safely on null/undefined payloads", () => {
      const stats = parseFeeStats(null, 1000);
      expect(stats.isFallback).toBe(true);
      expect(stats.baseFee).toBe(DEFAULT_BASE_FEE_STROOPS);
      expect(stats.fetchedAt).toBe(1000);
    });

    it("clamps capacity usage to [0, 1] and enforces monotonic percentiles", () => {
      const payload = makeHorizonPayload({
        last_ledger_base_fee: "100",
        ledger_capacity_usage: "1.85",
        min: "50", // below baseFee -> clamped up to baseFee
        p50: "400",
        p90: "300", // below p50 -> clamped up to median
        p95: "200", // below p90 -> clamped up to high
      });

      const stats = parseFeeStats(payload);
      expect(stats.capacityUsage).toBe(1);
      expect(stats.min).toBe(100);
      expect(stats.median).toBe(400);
      expect(stats.high).toBe(400);
      expect(stats.surge).toBe(400);
    });
  });

  describe("getCongestionLevel", () => {
    it("classifies low, moderate, high, and surge conditions accurately", () => {
      expect(
        getCongestionLevel({
          baseFee: 100,
          median: 100,
          high: 100,
          capacityUsage: 0.15,
        })
      ).toBe("low");

      expect(
        getCongestionLevel({
          baseFee: 100,
          median: 120,
          high: 200,
          capacityUsage: 0.45,
        })
      ).toBe("moderate");

      expect(
        getCongestionLevel({
          baseFee: 100,
          median: 250,
          high: 600,
          capacityUsage: 0.75,
        })
      ).toBe("high");

      expect(
        getCongestionLevel({
          baseFee: 100,
          median: 1200,
          high: 5000,
          capacityUsage: 0.96,
        })
      ).toBe("surge");
    });
  });

  describe("computeSurgeMultiplier & smooth scaling", () => {
    it("increases monotonically and smoothly as ledger capacity usage rises from 0 to 1", () => {
      const priorities: TransactionPriority[] = ["slow", "normal", "fast"];
      const statsTemplate = (u: number): NormalizedFeeStats => ({
        baseFee: 100,
        min: 100,
        median: 300,
        high: 1000,
        surge: 2500,
        capacityUsage: u,
        lastLedger: 1,
        isFallback: false,
        fetchedAt: 0,
      });

      for (const priority of priorities) {
        let prevMultiplier = 0;
        let prevFee = 0;
        for (let step = 0; step <= 20; step++) {
          const u = step / 20;
          const mult = computeSurgeMultiplier(priority, u);
          const est = calculateDynamicFee(statsTemplate(u), priority);

          expect(mult).toBeGreaterThanOrEqual(prevMultiplier);
          expect(est.feeStroops).toBeGreaterThanOrEqual(prevFee);
          prevMultiplier = mult;
          prevFee = est.feeStroops;
        }
      }
    });

    it("always preserves slow <= normal <= fast ordering across all congestion regimes", () => {
      const scenarios: NormalizedFeeStats[] = [
        createFallbackFeeStats(),
        parseFeeStats(
          makeHorizonPayload({
            ledger_capacity_usage: "0.05",
            min: "100",
            p50: "100",
            p90: "100",
            p95: "100",
          })
        ),
        parseFeeStats(
          makeHorizonPayload({
            ledger_capacity_usage: "0.65",
            min: "100",
            p50: "400",
            p90: "1200",
            p95: "3000",
          })
        ),
        parseFeeStats(
          makeHorizonPayload({
            ledger_capacity_usage: "0.99",
            min: "500",
            p50: "5000",
            p90: "25000",
            p95: "60000",
          })
        ),
      ];

      for (const stats of scenarios) {
        const all = estimateAllPriorityFees(stats);
        expect(all.slow.feeStroops).toBeLessThanOrEqual(all.normal.feeStroops);
        expect(all.normal.feeStroops).toBeLessThanOrEqual(all.fast.feeStroops);
        expect(all.slow.feeString).toBe(String(all.slow.feeStroops));
        expect(all.normal.feeString).toBe(String(all.normal.feeStroops));
        expect(all.fast.feeString).toBe(String(all.fast.feeStroops));
      }
    });
  });

  describe("calculateDynamicFee caps, floors, and operationCount", () => {
    it("enforces the default max fee cap on extreme surge pricing", () => {
      const extremeSurge = parseFeeStats(
        makeHorizonPayload({
          last_ledger_base_fee: "100",
          ledger_capacity_usage: "1.0",
          min: "100000",
          p50: "800000",
          p90: "2000000",
          p95: "5000000",
        })
      );

      const est = calculateDynamicFee(extremeSurge, "fast");
      expect(est.wasCapped).toBe(true);
      expect(est.feeStroops).toBe(DEFAULT_MAX_FEE_CAP_STROOPS);
      expect(est.maxFeeCap).toBe(DEFAULT_MAX_FEE_CAP_STROOPS);
      expect(est.congestionLevel).toBe("surge");
    });

    it("respects custom maxFeeCapStroops and scales by operationCount", () => {
      const stats = parseFeeStats(
        makeHorizonPayload({
          last_ledger_base_fee: "100",
          ledger_capacity_usage: "0.5",
          min: "100",
          p50: "500",
          p90: "1000",
          p95: "2000",
        })
      );

      const singleOp = calculateDynamicFee(stats, "normal", { operationCount: 1 });
      const threeOps = calculateDynamicFee(stats, "normal", { operationCount: 3 });
      expect(threeOps.feeStroops).toBe(singleOp.feeStroops * 3);

      const tightlyCapped = calculateDynamicFee(stats, "fast", {
        maxFeeCapStroops: 800,
      });
      expect(tightlyCapped.wasCapped).toBe(true);
      expect(tightlyCapped.feeStroops).toBe(800);
    });

    it("never drops below baseFee * operationCount even if maxFeeCapStroops is lower", () => {
      const stats = createFallbackFeeStats();
      const est = calculateDynamicFee(stats, "slow", {
        operationCount: 4,
        maxFeeCapStroops: 50,
      });
      expect(est.feeStroops).toBe(400);
      expect(est.wasCapped).toBe(false);
    });
  });

  describe("fetchHorizonFeeStats & caching & fallback", () => {
    it("queries GET /fee_stats and caches results within TTL", async () => {
      const payload = makeHorizonPayload({
        ledger_capacity_usage: "0.82",
        p50: "300",
        p90: "900",
        p95: "1800",
      });

      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => payload,
      }) as unknown as typeof fetch;

      const first = await fetchHorizonFeeStats({
        horizonUrl: "https://horizon-testnet.stellar.org/",
        fetchFn: fetchMock,
        now: 10_000,
      });

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledWith(
        "https://horizon-testnet.stellar.org/fee_stats",
        expect.objectContaining({ method: "GET" })
      );
      expect(first.isFallback).toBe(false);
      expect(first.median).toBe(300);
      expect(first.surge).toBe(1800);

      // Cached call within 15s TTL does not hit network
      const second = await fetchHorizonFeeStats({
        horizonUrl: "https://horizon-testnet.stellar.org",
        fetchFn: fetchMock,
        now: 15_000,
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(second).toEqual(first);

      // bypassCache forces a fresh fetch
      await fetchHorizonFeeStats({
        horizonUrl: "https://horizon-testnet.stellar.org",
        fetchFn: fetchMock,
        bypassCache: true,
        now: 16_000,
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("falls back safely when Horizon returns HTTP error or network rejects", async () => {
      const errorFetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 503,
      }) as unknown as typeof fetch;

      const fromHttpErr = await fetchHorizonFeeStats({
        fetchFn: errorFetch,
        bypassCache: true,
      });
      expect(fromHttpErr.isFallback).toBe(true);
      expect(fromHttpErr.baseFee).toBe(DEFAULT_BASE_FEE_STROOPS);

      const rejectingFetch = vi
        .fn()
        .mockRejectedValue(new Error("ECONNREFUSED")) as unknown as typeof fetch;

      const fromNetworkErr = await fetchHorizonFeeStats({
        fetchFn: rejectingFetch,
        bypassCache: true,
      });
      expect(fromNetworkErr.isFallback).toBe(true);
    });

    it("falls back safely when Horizon returns malformed JSON without fee_charged", async () => {
      const malformedFetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ unexpected: true }),
      }) as unknown as typeof fetch;

      const stats = await fetchHorizonFeeStats({
        fetchFn: malformedFetch,
        bypassCache: true,
      });
      expect(stats.isFallback).toBe(true);
    });

    it("resolves Horizon URL for testnet, mainnet, and VITE_STELLAR_HORIZON_URL override", () => {
      expect(getHorizonUrl("TESTNET")).toBe(DEFAULT_HORIZON_TESTNET_URL);
      expect(getHorizonUrl("PUBLIC")).toBe(DEFAULT_HORIZON_MAINNET_URL);
      expect(getHorizonUrl("MAINNET")).toBe(DEFAULT_HORIZON_MAINNET_URL);

      vi.stubEnv("VITE_STELLAR_HORIZON_URL", "https://custom.horizon.example/");
      expect(getHorizonUrl("TESTNET")).toBe("https://custom.horizon.example");
    });

    it("estimateDynamicFee combines fetch and calculation end-to-end", async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        json: async () =>
          makeHorizonPayload({
            ledger_capacity_usage: "0.95",
            min: "200",
            p50: "1000",
            p90: "4000",
            p95: "8000",
          }),
      }) as unknown as typeof fetch;

      const est = await estimateDynamicFee("fast", {
        fetchFn: fetchMock,
        bypassCache: true,
      });

      expect(est.isFallback).toBe(false);
      expect(est.congestionLevel).toBe("surge");
      expect(est.feeStroops).toBeGreaterThan(8000);
      expect(est.feeString).toBe(String(est.feeStroops));
    });
  });

  describe("formatting & priority persistence", () => {
    it("formats stroops to XLM cleanly", () => {
      expect(stroopsToXlm(100)).toBe("0.00001");
      expect(stroopsToXlm(1_000_000)).toBe("0.1");
      expect(stroopsToXlm(10_000_000)).toBe("1");
      expect(stroopsToXlm(123)).toBe("0.0000123");
      expect(stroopsToXlm(0)).toBe("0");
      expect(stroopsToXlm(-50)).toBe("0");
    });

    it("validates and persists transaction priority in localStorage", () => {
      expect(isTransactionPriority("slow")).toBe(true);
      expect(isTransactionPriority("normal")).toBe(true);
      expect(isTransactionPriority("fast")).toBe(true);
      expect(isTransactionPriority("turbo")).toBe(false);

      expect(getStoredTransactionPriority()).toBe("normal");
      setStoredTransactionPriority("fast");
      expect(globalThis.localStorage.getItem(PRIORITY_STORAGE_KEY)).toBe("fast");
      expect(getStoredTransactionPriority()).toBe("fast");

      // Invalid stored value falls back to "normal"
      globalThis.localStorage.setItem(PRIORITY_STORAGE_KEY, "invalid");
      expect(getStoredTransactionPriority()).toBe("normal");
    });
  });
});
