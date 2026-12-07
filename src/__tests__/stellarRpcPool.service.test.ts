import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  StellarRpcPool,
  RpcHttpError,
  RpcPoolExhaustedError,
  DEFAULT_SOROBAN_RPC_ENDPOINTS,
  DEFAULT_HORIZON_RPC_ENDPOINTS,
  buildDefaultEndpoints,
  classifyRpcError,
  parseRetryAfterMs,
  createStellarRpcPool,
  type RpcEndpointConfig,
  type RpcFailoverEvent,
} from "../services/stellarRpcPool.service";

const TEST_ENDPOINTS: RpcEndpointConfig[] = [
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
    headers: { "X-API-Key": "bd-test-key" },
  },
  {
    id: "quicknode",
    label: "QuickNode",
    url: "https://stellar-testnet.quiknode.pro",
    priority: 3,
  },
];

describe("stellarRpcPool.service", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // -------------------------------------------------------------------------
  // 1. Default pools & env override resolution
  // -------------------------------------------------------------------------
  describe("default endpoints & env overrides", () => {
    it("includes SDF Testnet, Blockdaemon, and QuickNode in default Soroban and Horizon pools", () => {
      expect(DEFAULT_SOROBAN_RPC_ENDPOINTS.map((e) => e.id)).toEqual([
        "sdf-testnet",
        "blockdaemon",
        "quicknode",
      ]);
      expect(DEFAULT_HORIZON_RPC_ENDPOINTS.map((e) => e.id)).toEqual([
        "sdf-testnet",
        "blockdaemon",
        "quicknode",
      ]);
    });

    it("merges env overrides, provider headers, and comma-separated fallbacks while deduplicating", () => {
      const endpoints = buildDefaultEndpoints("soroban", {
        VITE_STELLAR_RPC_URL: "https://custom-primary.example.com/",
        VITE_BLOCKDAEMON_SOROBAN_RPC_URL: "https://bd.custom.example.com",
        VITE_BLOCKDAEMON_API_KEY: "secret-bd-key",
        VITE_QUICKNODE_SOROBAN_RPC_URL: "https://qn.custom.example.com/",
        VITE_STELLAR_SOROBAN_FALLBACK_URLS:
          "https://extra-1.example.com, https://soroban-testnet.stellar.org/, https://extra-2.example.com",
      });

      expect(endpoints.map((e) => e.url)).toEqual([
        "https://custom-primary.example.com",
        "https://soroban-testnet.stellar.org",
        "https://bd.custom.example.com",
        "https://qn.custom.example.com",
        "https://extra-1.example.com",
        "https://extra-2.example.com",
      ]);

      const bd = endpoints.find((e) => e.id === "blockdaemon");
      expect(bd?.headers).toEqual({ "X-API-Key": "secret-bd-key" });
    });

    it("merges Horizon env overrides cleanly", () => {
      const endpoints = buildDefaultEndpoints("horizon", {
        VITE_STELLAR_HORIZON_URL: "https://my-horizon.example.com/",
        VITE_STELLAR_HORIZON_FALLBACK_URLS: "https://horizon-backup.example.com",
      });

      expect(endpoints[0].url).toBe("https://my-horizon.example.com");
      expect(endpoints.map((e) => e.id)).toContain("sdf-testnet");
      expect(endpoints.map((e) => e.id)).toContain("blockdaemon");
      expect(endpoints.map((e) => e.id)).toContain("quicknode");
      expect(endpoints[endpoints.length - 1].url).toBe(
        "https://horizon-backup.example.com"
      );
    });
  });

  // -------------------------------------------------------------------------
  // 2. Latency-based selection (EMA scoring)
  // -------------------------------------------------------------------------
  describe("latency-based selection", () => {
    it("ranks unmeasured endpoints by priority and switches to the lowest EMA latency provider", async () => {
      let nowMs = 1_000;
      const pool = new StellarRpcPool("soroban", TEST_ENDPOINTS, {
        emaAlpha: 0.3,
        now: () => nowMs,
      });

      // Initially unmeasured -> priority order: SDF, Blockdaemon, QuickNode
      expect(pool.getRankedEndpoints().map((e) => e.id)).toEqual([
        "sdf-testnet",
        "blockdaemon",
        "quicknode",
      ]);

      // Record latency samples: QuickNode fastest (45ms), Blockdaemon (120ms), SDF (320ms)
      pool.recordSuccess("sdf-testnet", 320);
      pool.recordSuccess("blockdaemon", 120);
      pool.recordSuccess("quicknode", 45);

      expect(pool.getRankedEndpoints().map((e) => e.id)).toEqual([
        "quicknode",
        "blockdaemon",
        "sdf-testnet",
      ]);
      expect(pool.getActiveEndpoint().id).toBe("quicknode");

      // executeWithFailover routes directly to the fastest endpoint (QuickNode)
      const called: string[] = [];
      const result = await pool.executeWithFailover(async (ep) => {
        called.push(ep.id);
        nowMs += 40;
        return "ok";
      });

      expect(result).toBe("ok");
      expect(called).toEqual(["quicknode"]);

      // Verify EMA update: 0.3 * 40 + 0.7 * 45 = 12 + 31.5 = 43.5
      const qnMetrics = pool.getEndpointMetrics("quicknode");
      expect(qnMetrics?.latencyEmaMs).toBeCloseTo(43.5, 5);
      expect(qnMetrics?.totalSuccesses).toBe(2);
    });

    it("dynamically demotes a provider whose EMA latency spikes", () => {
      const pool = new StellarRpcPool("soroban", TEST_ENDPOINTS, {
        emaAlpha: 0.5,
      });

      pool.recordSuccess("sdf-testnet", 60);
      pool.recordSuccess("blockdaemon", 100);
      pool.recordSuccess("quicknode", 150);
      expect(pool.getActiveEndpoint().id).toBe("sdf-testnet");

      // SDF experiences high latency spikes: 60 -> 530 -> 765
      pool.recordSuccess("sdf-testnet", 1_000);
      pool.recordSuccess("sdf-testnet", 1_000);

      expect(pool.getActiveEndpoint().id).toBe("blockdaemon");
      expect(pool.getRankedEndpoints().map((e) => e.id)).toEqual([
        "blockdaemon",
        "quicknode",
        "sdf-testnet",
      ]);
    });
  });

  // -------------------------------------------------------------------------
  // 3. Automatic failover on 429, 503, network error, and timeout
  // -------------------------------------------------------------------------
  describe("automatic failover", () => {
    it("fails over immediately on HTTP 429, places provider in cooldown, and emits failover event", async () => {
      let nowMs = 10_000;
      const events: RpcFailoverEvent[] = [];
      const pool = new StellarRpcPool("soroban", TEST_ENDPOINTS, {
        rateLimitCooldownMs: 30_000,
        now: () => nowMs,
        onFailover: (ev) => events.push(ev),
      });

      const attempted: string[] = [];
      const result = await pool.executeWithFailover(async (ep) => {
        attempted.push(ep.id);
        if (ep.id === "sdf-testnet") {
          throw new RpcHttpError(429, "Too Many Requests", ep.url);
        }
        return { provider: ep.id, ledger: 42 };
      });

      expect(result).toEqual({ provider: "blockdaemon", ledger: 42 });
      expect(attempted).toEqual(["sdf-testnet", "blockdaemon"]);

      const sdf = pool.getEndpointMetrics("sdf-testnet");
      expect(sdf?.state).toBe("cooldown");
      expect(sdf?.rateLimitHits).toBe(1);
      expect(sdf?.cooldownUntil).toBe(40_000);

      expect(events).toHaveLength(1);
      expect(events[0].fromEndpoint.id).toBe("sdf-testnet");
      expect(events[0].toEndpoint?.id).toBe("blockdaemon");
      expect(events[0].failure.isRateLimit).toBe(true);
      expect(events[0].failure.statusCode).toBe(429);

      // Subsequent call skips SDF completely while in cooldown
      const secondAttempted: string[] = [];
      await pool.executeWithFailover(async (ep) => {
        secondAttempted.push(ep.id);
        return "second-ok";
      });
      expect(secondAttempted).toEqual(["blockdaemon"]);
    });

    it("honors Retry-After header when applying 429 cooldown", async () => {
      const nowMs = 50_000;
      const mockFetch = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          new Response("rate limited", {
            status: 429,
            statusText: "Too Many Requests",
            headers: { "Retry-After": "90" },
          })
        )
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ ok: true }), { status: 200 })
        );

      const pool = new StellarRpcPool("horizon", TEST_ENDPOINTS, {
        rateLimitCooldownMs: 30_000,
        maxCooldownMs: 300_000,
        now: () => nowMs,
        fetchImpl: mockFetch,
      });

      const response = await pool.fetch("/accounts/GABC");
      expect(response.ok).toBe(true);

      const sdf = pool.getEndpointMetrics("sdf-testnet");
      expect(sdf?.state).toBe("cooldown");
      expect(sdf?.cooldownUntil).toBe(nowMs + 90_000);
    });

    it("fails over across HTTP 503 and network errors to reach QuickNode", async () => {
      const pool = new StellarRpcPool("soroban", TEST_ENDPOINTS, {
        failureThreshold: 2,
      });

      const attempted: string[] = [];
      const result = await pool.executeWithFailover(async (ep) => {
        attempted.push(ep.id);
        if (ep.id === "sdf-testnet") {
          throw new RpcHttpError(503, "Service Unavailable", ep.url);
        }
        if (ep.id === "blockdaemon") {
          throw new TypeError("Failed to fetch");
        }
        return "served-by-quicknode";
      });

      expect(result).toBe("served-by-quicknode");
      expect(attempted).toEqual(["sdf-testnet", "blockdaemon", "quicknode"]);
      // Single 503/network failure marks endpoint degraded (not yet cooldown until threshold=2)
      expect(pool.getEndpointMetrics("sdf-testnet")?.state).toBe("degraded");
      expect(pool.getEndpointMetrics("blockdaemon")?.state).toBe("degraded");
      expect(pool.getEndpointMetrics("quicknode")?.state).toBe("healthy");
    });

    it("fails over when the primary endpoint times out", async () => {
      vi.useFakeTimers();

      const pool = new StellarRpcPool("soroban", TEST_ENDPOINTS, {
        requestTimeoutMs: 50,
      });

      const attempted: string[] = [];
      const promise = pool.executeWithFailover(async (ep) => {
        attempted.push(ep.id);
        if (ep.id === "sdf-testnet") {
          // Never resolves on its own
          return new Promise<string>(() => {});
        }
        return `fast-${ep.id}`;
      });

      await vi.advanceTimersByTimeAsync(60);
      const result = await promise;

      expect(result).toBe("fast-blockdaemon");
      expect(attempted).toEqual(["sdf-testnet", "blockdaemon"]);
      expect(pool.getEndpointMetrics("sdf-testnet")?.totalFailures).toBe(1);
    });

    it("propagates non-retryable errors immediately without failing over or penalizing the endpoint", async () => {
      const pool = new StellarRpcPool("soroban", TEST_ENDPOINTS);
      const attempted: string[] = [];

      await expect(
        pool.executeWithFailover(async (ep) => {
          attempted.push(ep.id);
          throw new Error("Simulation failed: HostError InvalidAction");
        })
      ).rejects.toThrow("Simulation failed: HostError InvalidAction");

      expect(attempted).toEqual(["sdf-testnet"]);
      expect(pool.getEndpointMetrics("sdf-testnet")?.totalFailures).toBe(0);
      expect(pool.getEndpointMetrics("sdf-testnet")?.state).toBe("healthy");
    });

    it("stops immediately when caller AbortSignal is aborted", async () => {
      const pool = new StellarRpcPool("soroban", TEST_ENDPOINTS);
      const controller = new AbortController();
      const attempted: string[] = [];

      const promise = pool.executeWithFailover(
        async (ep, signal) => {
          attempted.push(ep.id);
          return new Promise<string>((_resolve, reject) => {
            signal.addEventListener("abort", () => {
              const err = new Error("Aborted");
              err.name = "AbortError";
              reject(err);
            });
          });
        },
        { signal: controller.signal, timeoutMs: 5_000 }
      );

      controller.abort();
      await expect(promise).rejects.toThrow();
      expect(attempted).toEqual(["sdf-testnet"]);
      expect(pool.getEndpointMetrics("sdf-testnet")?.totalFailures).toBe(0);
    });
  });

  // -------------------------------------------------------------------------
  // 4. Cooldown recovery & exponential backoff
  // -------------------------------------------------------------------------
  describe("cooldown recovery & exponential backoff", () => {
    it("recovers from cooldown after backoff expires and resets backoff on success", async () => {
      let nowMs = 1_000;
      const pool = new StellarRpcPool("soroban", TEST_ENDPOINTS, {
        failureThreshold: 2,
        baseCooldownMs: 10_000,
        maxCooldownMs: 60_000,
        now: () => nowMs,
      });

      // Two 503 failures trip SDF into cooldown until 11_000
      pool.recordFailure(
        "sdf-testnet",
        new RpcHttpError(503, "Service Unavailable", TEST_ENDPOINTS[0].url)
      );
      expect(pool.getEndpointMetrics("sdf-testnet")?.state).toBe("degraded");

      pool.recordFailure(
        "sdf-testnet",
        new RpcHttpError(503, "Service Unavailable", TEST_ENDPOINTS[0].url)
      );
      expect(pool.getEndpointMetrics("sdf-testnet")?.state).toBe("cooldown");
      expect(pool.getEndpointMetrics("sdf-testnet")?.cooldownUntil).toBe(11_000);
      expect(pool.getRankedEndpoints().map((e) => e.id)).not.toContain(
        "sdf-testnet"
      );

      // Advance past cooldown -> SDF becomes degraded (half-open eligible)
      nowMs = 11_500;
      expect(pool.getEndpointMetrics("sdf-testnet")?.state).toBe("degraded");
      expect(pool.getRankedEndpoints().map((e) => e.id)).toContain(
        "sdf-testnet"
      );

      // Put Blockdaemon & QuickNode in cooldown so SDF is probed
      pool.recordFailure(
        "blockdaemon",
        new RpcHttpError(429, "Too Many Requests", TEST_ENDPOINTS[1].url)
      );
      pool.recordFailure(
        "quicknode",
        new RpcHttpError(429, "Too Many Requests", TEST_ENDPOINTS[2].url)
      );

      const result = await pool.executeWithFailover(async (ep) => {
        nowMs += 30;
        return `recovered-${ep.id}`;
      });

      expect(result).toBe("recovered-sdf-testnet");
      const recovered = pool.getEndpointMetrics("sdf-testnet");
      expect(recovered?.state).toBe("healthy");
      expect(recovered?.consecutiveFailures).toBe(0);
      expect(recovered?.currentBackoffMs).toBe(0);
    });

    it("doubles cooldown backoff when a half-open recovery probe fails again, capped at maxCooldownMs", () => {
      let nowMs = 1_000;
      const pool = new StellarRpcPool("soroban", TEST_ENDPOINTS, {
        rateLimitCooldownMs: 20_000,
        maxCooldownMs: 50_000,
        now: () => nowMs,
      });

      // Trip 1: 20_000ms cooldown
      pool.recordFailure(
        "sdf-testnet",
        new RpcHttpError(429, "Too Many Requests", TEST_ENDPOINTS[0].url)
      );
      expect(pool.getEndpointMetrics("sdf-testnet")?.currentBackoffMs).toBe(
        20_000
      );

      // Expire cooldown -> degraded
      nowMs += 20_000;
      expect(pool.getEndpointMetrics("sdf-testnet")?.state).toBe("degraded");

      // Trip 2 (half-open failure): doubles to 40_000ms
      pool.recordFailure(
        "sdf-testnet",
        new RpcHttpError(503, "Service Unavailable", TEST_ENDPOINTS[0].url)
      );
      expect(pool.getEndpointMetrics("sdf-testnet")?.state).toBe("cooldown");
      expect(pool.getEndpointMetrics("sdf-testnet")?.currentBackoffMs).toBe(
        40_000
      );

      // Expire cooldown -> degraded -> Trip 3 caps at maxCooldownMs (50_000ms)
      nowMs += 40_000;
      expect(pool.getEndpointMetrics("sdf-testnet")?.state).toBe("degraded");
      pool.recordFailure(
        "sdf-testnet",
        new RpcHttpError(503, "Service Unavailable", TEST_ENDPOINTS[0].url)
      );
      expect(pool.getEndpointMetrics("sdf-testnet")?.currentBackoffMs).toBe(
        50_000
      );
    });
  });

  // -------------------------------------------------------------------------
  // 5. Exhaustion error reporting
  // -------------------------------------------------------------------------
  describe("exhaustion error reporting", () => {
    it("throws RpcPoolExhaustedError with all per-provider attempts when every endpoint fails", async () => {
      const pool = new StellarRpcPool("soroban", TEST_ENDPOINTS);

      let caught: unknown;
      try {
        await pool.executeWithFailover(async (ep) => {
          if (ep.id === "sdf-testnet") {
            throw new RpcHttpError(429, "Too Many Requests", ep.url);
          }
          if (ep.id === "blockdaemon") {
            throw new RpcHttpError(503, "Service Unavailable", ep.url);
          }
          throw new Error("ECONNRESET");
        });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(RpcPoolExhaustedError);
      const exhausted = caught as RpcPoolExhaustedError;
      expect(exhausted.kind).toBe("soroban");
      expect(exhausted.attempts).toHaveLength(3);
      expect(exhausted.attempts.map((a) => a.endpointId)).toEqual([
        "sdf-testnet",
        "blockdaemon",
        "quicknode",
      ]);
      expect(exhausted.attempts[0]).toMatchObject({
        statusCode: 429,
        isRateLimit: true,
      });
      expect(exhausted.attempts[1]).toMatchObject({
        statusCode: 503,
        isRateLimit: false,
      });
      expect(exhausted.message).toContain("SDF Testnet");
      expect(exhausted.message).toContain("Blockdaemon");
      expect(exhausted.message).toContain("QuickNode");
    });

    it("throws RpcPoolExhaustedError immediately when all endpoints are already in cooldown", async () => {
      const pool = new StellarRpcPool("horizon", TEST_ENDPOINTS, {
        rateLimitCooldownMs: 60_000,
      });

      for (const ep of TEST_ENDPOINTS) {
        pool.recordFailure(
          ep.id,
          new RpcHttpError(429, "Too Many Requests", ep.url)
        );
      }

      const op = vi.fn();
      await expect(pool.executeWithFailover(op)).rejects.toBeInstanceOf(
        RpcPoolExhaustedError
      );
      expect(op).not.toHaveBeenCalled();
    });
  });

  // -------------------------------------------------------------------------
  // 6. Pooled fetch & jsonRpc wrappers + helpers
  // -------------------------------------------------------------------------
  describe("pooled fetch & jsonRpc wrappers", () => {
    it("merges provider headers, joins Horizon paths, and fails over on 503", async () => {
      const mockFetch = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          new Response("unavailable", {
            status: 503,
            statusText: "Service Unavailable",
          })
        )
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ id: "GABC" }), { status: 200 })
        );

      const pool = createStellarRpcPool("horizon", TEST_ENDPOINTS, {
        fetchImpl: mockFetch,
      });

      const res = await pool.fetch("/accounts/GABC", {
        headers: { Accept: "application/json" },
      });
      expect(res.ok).toBe(true);
      expect(await res.json()).toEqual({ id: "GABC" });

      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(mockFetch.mock.calls[0][0]).toBe(
        "https://soroban-testnet.stellar.org/accounts/GABC"
      );
      expect(mockFetch.mock.calls[1][0]).toBe(
        "https://svc.blockdaemon.com/stellar/testnet/native/soroban-rpc/accounts/GABC"
      );
      expect(mockFetch.mock.calls[1][1]?.headers).toEqual({
        "X-API-Key": "bd-test-key",
        Accept: "application/json",
      });
    });

    it("returns non-retryable 404 responses directly without failing over", async () => {
      const mockFetch = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          new Response("not found", { status: 404, statusText: "Not Found" })
        );

      const pool = new StellarRpcPool("horizon", TEST_ENDPOINTS, {
        fetchImpl: mockFetch,
      });

      const res = await pool.fetch("/accounts/GMISSING");
      expect(res.status).toBe(404);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    });

    it("executes Soroban JSON-RPC calls with automatic failover on 429 and JSON-RPC rate-limit errors", async () => {
      const mockFetch = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              error: { code: -32005, message: "Rate limit exceeded" },
            }),
            { status: 200 }
          )
        )
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              result: { sequence: 987654 },
            }),
            { status: 200 }
          )
        );

      const pool = new StellarRpcPool("soroban", TEST_ENDPOINTS, {
        fetchImpl: mockFetch,
      });

      const result = await pool.jsonRpc<{ sequence: number }>(
        "getLatestLedger"
      );
      expect(result).toEqual({ sequence: 987654 });
      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(pool.getEndpointMetrics("sdf-testnet")?.state).toBe("cooldown");
    });

    it("parses Retry-After seconds and HTTP-date formats and classifies errors accurately", () => {
      expect(parseRetryAfterMs("45")).toBe(45_000);
      expect(
        parseRetryAfterMs("Wed, 21 Oct 2026 07:28:30 GMT", Date.parse("Wed, 21 Oct 2026 07:28:00 GMT"))
      ).toBe(30_000);
      expect(parseRetryAfterMs(null)).toBeUndefined();

      expect(classifyRpcError(new Error("User declined"))).toMatchObject({
        retryable: false,
      });
      expect(classifyRpcError(new Error("Soroban RPC 429"))).toMatchObject({
        retryable: true,
        isRateLimit: true,
        statusCode: 429,
      });
      expect(classifyRpcError(new Error("ETIMEDOUT"))).toMatchObject({
        retryable: true,
        isTimeout: true,
      });
    });
  });
});
