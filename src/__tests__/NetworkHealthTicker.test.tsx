// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, act } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import NetworkHealthTicker from "../components/NetworkHealthTicker";
import {
  computeRollingAverage,
  deriveHealthStatus,
  fetchLatestLedger,
  DEGRADED_LATENCY_MS,
  DEGRADED_BLOCK_TIME_SECONDS,
  STALE_LEDGER_MS,
  type StellarNetworkHealthState,
} from "../hooks/useStellarNetworkHealth";

const TEST_RPC_URL = "https://soroban-testnet.stellar.org";

function mockJsonRpcResponse(
  sequence: number,
  protocolVersion = 22
): Response {
  return {
    ok: true,
    status: 200,
    json: async () => ({
      jsonrpc: "2.0",
      id: 1,
      result: {
        id: "abc123",
        protocolVersion,
        sequence,
      },
    }),
  } as unknown as Response;
}

describe("useStellarNetworkHealth pure helpers", () => {
  describe("computeRollingAverage", () => {
    it("returns null for empty or invalid samples", () => {
      expect(computeRollingAverage([])).toBeNull();
      expect(computeRollingAverage([0, -2, Number.NaN, Number.POSITIVE_INFINITY])).toBeNull();
    });

    it("computes arithmetic mean of valid positive samples", () => {
      expect(computeRollingAverage([4.8, 5.2, 5.0])).toBeCloseTo(5.0, 5);
      expect(computeRollingAverage([5.0, -1, 7.0])).toBeCloseTo(6.0, 5);
    });
  });

  describe("deriveHealthStatus", () => {
    const base = {
      consecutiveFailures: 0,
      hasEverConnected: true,
      latencyMs: 120,
      avgBlockTimeSeconds: 5.1,
      lastLedgerChangedAt: 100_000,
      nowMs: 105_000,
      isOnline: true,
    };

    it("returns healthy when all metrics are within thresholds", () => {
      expect(deriveHealthStatus(base)).toBe("healthy");
    });

    it("returns degraded on a single transient failure after prior connection", () => {
      expect(
        deriveHealthStatus({ ...base, consecutiveFailures: 1, latencyMs: null })
      ).toBe("degraded");
    });

    it("returns degraded on high RPC latency", () => {
      expect(
        deriveHealthStatus({ ...base, latencyMs: DEGRADED_LATENCY_MS })
      ).toBe("degraded");
    });

    it("returns degraded on slow average block time", () => {
      expect(
        deriveHealthStatus({
          ...base,
          avgBlockTimeSeconds: DEGRADED_BLOCK_TIME_SECONDS + 0.5,
        })
      ).toBe("degraded");
    });

    it("returns degraded when ledger sequence is stale", () => {
      expect(
        deriveHealthStatus({
          ...base,
          nowMs: base.lastLedgerChangedAt + STALE_LEDGER_MS + 1,
        })
      ).toBe("degraded");
    });

    it("returns offline on initial connection failure", () => {
      expect(
        deriveHealthStatus({
          ...base,
          consecutiveFailures: 1,
          hasEverConnected: false,
          latencyMs: null,
        })
      ).toBe("offline");
    });

    it("returns offline after two consecutive failures", () => {
      expect(
        deriveHealthStatus({ ...base, consecutiveFailures: 2, latencyMs: null })
      ).toBe("offline");
    });

    it("returns offline when browser is offline", () => {
      expect(deriveHealthStatus({ ...base, isOnline: false })).toBe("offline");
    });
  });

  describe("fetchLatestLedger", () => {
    const originalFetch = globalThis.fetch;

    afterEach(() => {
      globalThis.fetch = originalFetch;
      vi.restoreAllMocks();
    });

    it("posts getLatestLedger JSON-RPC request and parses sequence", async () => {
      const fetchMock = vi.fn().mockResolvedValue(mockJsonRpcResponse(543210, 22));
      globalThis.fetch = fetchMock as unknown as typeof fetch;

      const result = await fetchLatestLedger(TEST_RPC_URL);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe(TEST_RPC_URL);
      expect(init.method).toBe("POST");
      expect(JSON.parse(init.body)).toEqual({
        jsonrpc: "2.0",
        id: 1,
        method: "getLatestLedger",
      });
      expect(result.sequence).toBe(543210);
      expect(result.protocolVersion).toBe(22);
      expect(result.latencyMs).toBeGreaterThanOrEqual(0);
    });

    it("throws on non-OK HTTP status", async () => {
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 503,
      }) as unknown as typeof fetch;

      await expect(fetchLatestLedger(TEST_RPC_URL)).rejects.toThrow("HTTP 503");
    });

    it("throws on JSON-RPC error payload", async () => {
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          jsonrpc: "2.0",
          id: 1,
          error: { code: -32000, message: "RPC unavailable" },
        }),
      }) as unknown as typeof fetch;

      await expect(fetchLatestLedger(TEST_RPC_URL)).rejects.toThrow("RPC unavailable");
    });

    it("throws when sequence is missing or invalid", async () => {
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          jsonrpc: "2.0",
          id: 1,
          result: { id: "abc" },
        }),
      }) as unknown as typeof fetch;

      await expect(fetchLatestLedger(TEST_RPC_URL)).rejects.toThrow(
        /missing valid ledger sequence/i
      );
    });
  });
});

describe("NetworkHealthTicker component", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-07T12:00:00.000Z"));
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("polls getLatestLedger, displays live ledger sequence, and computes rolling average block time", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(mockJsonRpcResponse(1_250_000))
      .mockResolvedValueOnce(mockJsonRpcResponse(1_250_001))
      .mockResolvedValueOnce(mockJsonRpcResponse(1_250_002));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    render(
      <NetworkHealthTicker
        pollOptions={{ rpcUrl: TEST_RPC_URL, pollIntervalMs: 5_000 }}
      />
    );

    // Flush initial poll
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByTestId("network-health-ticker")).toHaveAttribute(
      "data-health-status",
      "healthy"
    );
    expect(screen.getByTestId("network-health-status")).toHaveTextContent("Healthy");
    expect(screen.getByTestId("network-health-ledger")).toHaveTextContent("#1,250,000");
    expect(screen.getByTestId("network-health-block-time")).toHaveTextContent("~5.0s");
    expect(screen.getByTestId("network-health-pulse")).toHaveClass("bg-emerald-400/75");

    // Advance 5s -> ledger increments by 1 (5.0s block time)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });

    expect(screen.getByTestId("network-health-ledger")).toHaveTextContent("#1,250,001");
    expect(screen.getByTestId("network-health-block-time")).toHaveTextContent("5.0s");

    // Advance 5s -> ledger increments by 1 again
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });

    expect(screen.getByTestId("network-health-ledger")).toHaveTextContent("#1,250,002");
    expect(screen.getByTestId("network-health-block-time")).toHaveTextContent("5.0s");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("transitions healthy -> degraded -> offline on consecutive RPC errors and recovers", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(mockJsonRpcResponse(2_000_000))
      .mockRejectedValueOnce(new Error("timeout"))
      .mockRejectedValueOnce(new Error("network down"))
      .mockResolvedValueOnce(mockJsonRpcResponse(2_000_003));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    render(
      <NetworkHealthTicker
        pollOptions={{ rpcUrl: TEST_RPC_URL, pollIntervalMs: 5_000 }}
      />
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId("network-health-ticker")).toHaveAttribute(
      "data-health-status",
      "healthy"
    );

    // 1st failure -> degraded (yellow pulse)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(screen.getByTestId("network-health-ticker")).toHaveAttribute(
      "data-health-status",
      "degraded"
    );
    expect(screen.getByTestId("network-health-status")).toHaveTextContent("Degraded");
    expect(screen.getByTestId("network-health-pulse")).toHaveClass("bg-amber-400/75");

    // 2nd consecutive failure -> offline (red dot, no ping pulse)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(screen.getByTestId("network-health-ticker")).toHaveAttribute(
      "data-health-status",
      "offline"
    );
    expect(screen.getByTestId("network-health-status")).toHaveTextContent("Offline");
    expect(screen.getByTestId("network-health-rpc")).toHaveTextContent("RPC Offline");
    expect(screen.queryByTestId("network-health-pulse")).not.toBeInTheDocument();
    expect(screen.getByTestId("network-health-dot")).toHaveClass("bg-red-500");

    // Recovery -> healthy again
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(screen.getByTestId("network-health-ticker")).toHaveAttribute(
      "data-health-status",
      "healthy"
    );
    expect(screen.getByTestId("network-health-ledger")).toHaveTextContent("#2,000,003");
  });

  it("shows offline immediately when initial poll fails", async () => {
    globalThis.fetch = vi
      .fn()
      .mockRejectedValue(new Error("ECONNREFUSED")) as unknown as typeof fetch;

    render(
      <NetworkHealthTicker
        pollOptions={{ rpcUrl: TEST_RPC_URL, pollIntervalMs: 5_000 }}
      />
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByTestId("network-health-ticker")).toHaveAttribute(
      "data-health-status",
      "offline"
    );
    expect(screen.getByTestId("network-health-ledger")).toHaveTextContent("—");
    expect(screen.getByTestId("network-health-block-time")).toHaveTextContent("—");
    expect(screen.getByTestId("network-health-rpc")).toHaveTextContent("RPC Offline");
  });

  it("cleans up polling timers and aborts in-flight requests on unmount", async () => {
    const abortSignals: AbortSignal[] = [];
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      if (init?.signal) {
        abortSignals.push(init.signal);
      }
      return new Promise<Response>(() => {
        // intentionally pending to verify abort on unmount
      });
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const { unmount } = render(
      <NetworkHealthTicker
        pollOptions={{ rpcUrl: TEST_RPC_URL, pollIntervalMs: 5_000 }}
      />
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(abortSignals[0]?.aborted).toBe(false);

    unmount();

    expect(abortSignals[0]?.aborted).toBe(true);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000);
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("renders externally provided health state in compact mode without polling", () => {
    const fetchMock = vi.fn();
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const externalHealth: StellarNetworkHealthState = {
      ledgerSequence: 987_654,
      protocolVersion: 22,
      avgBlockTimeSeconds: 5.3,
      rpcLatencyMs: 88,
      status: "healthy",
      isLoading: false,
      lastUpdatedAt: Date.now(),
      consecutiveFailures: 0,
      rpcUrl: TEST_RPC_URL,
    };

    render(<NetworkHealthTicker health={externalHealth} compact />);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByTestId("network-health-ledger")).toHaveTextContent("#987,654");
    expect(screen.getByTestId("network-health-block-time")).toHaveTextContent("5.3s");
    expect(screen.queryByTestId("network-health-rpc")).not.toBeInTheDocument();
  });
});
