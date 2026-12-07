import { describe, it, expect, vi } from "vitest";
import {
  FriendbotService,
  parseRetryAfterMs,
  formatCooldown,
  type FriendbotStorage,
  type FriendbotState,
} from "../services/friendbot.service";

const VALID_ADDRESS =
  "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7";

const createMemoryStorage = (): FriendbotStorage & {
  store: Map<string, string>;
} => {
  const store = new Map<string, string>();
  return {
    store,
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => {
      store.set(key, value);
    },
    removeItem: (key) => {
      store.delete(key);
    },
  };
};

const mockResponse = (
  status: number,
  options: { body?: string; headers?: Record<string, string> } = {}
): Response => {
  const headers = new Headers(options.headers);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers,
    text: async () => options.body ?? "",
  } as unknown as Response;
};

describe("friendbot.service helpers", () => {
  it("parses numeric Retry-After delta-seconds", () => {
    expect(parseRetryAfterMs("45", 1_000_000)).toBe(45_000);
    expect(parseRetryAfterMs(" 12.5 ", 1_000_000)).toBe(12_500);
    expect(parseRetryAfterMs("0", 1_000_000)).toBe(0);
  });

  it("parses HTTP-date Retry-After headers", () => {
    const now = Date.UTC(2026, 11, 7, 14, 0, 0);
    const futureDate = new Date(now + 90_000).toUTCString();
    expect(parseRetryAfterMs(futureDate, now)).toBe(90_000);

    const pastDate = new Date(now - 10_000).toUTCString();
    expect(parseRetryAfterMs(pastDate, now)).toBe(0);
  });

  it("returns null for missing or invalid Retry-After values", () => {
    expect(parseRetryAfterMs(null)).toBeNull();
    expect(parseRetryAfterMs("")).toBeNull();
    expect(parseRetryAfterMs("not-a-date")).toBeNull();
  });

  it("formats cooldown durations into compact countdown strings", () => {
    expect(formatCooldown(0)).toBe("0s");
    expect(formatCooldown(-500)).toBe("0s");
    expect(formatCooldown(1_200)).toBe("2s");
    expect(formatCooldown(45_000)).toBe("45s");
    expect(formatCooldown(60_000)).toBe("01:00");
    expect(formatCooldown(125_000)).toBe("02:05");
    expect(formatCooldown(3_665_000)).toBe("1:01:05");
  });
});

describe("FriendbotService", () => {
  it("validates Stellar public key format before calling fetch", async () => {
    const fetchImpl = vi.fn();
    const service = new FriendbotService({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      storage: createMemoryStorage(),
    });

    const result = await service.fundAccount("INVALID_KEY");
    expect(result.ok).toBe(false);
    expect(result.status).toBe("error");
    expect(result.attempts).toBe(0);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("funds a valid testnet account on HTTP 200 and clears any cooldown", async () => {
    let nowMs = 1_000_000;
    const storage = createMemoryStorage();
    const fetchImpl = vi.fn().mockResolvedValue(mockResponse(200));

    const service = new FriendbotService({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      storage,
      now: () => nowMs,
      sleep: async () => {},
    });

    const result = await service.fundAccount(VALID_ADDRESS);
    expect(result).toMatchObject({
      ok: true,
      status: "funded",
      address: VALID_ADDRESS,
      attempts: 1,
    });
    expect(fetchImpl).toHaveBeenCalledWith(
      `https://friendbot.stellar.org/?addr=${VALID_ADDRESS}`,
      { method: "GET" }
    );
    expect(service.getState().status).toBe("funded");
    expect(service.getState().lastFundedAt).toBe(nowMs);
    expect(service.isRateLimited()).toBe(false);
  });

  it("treats HTTP 400 createAccountAlreadyExist as already_funded success", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      mockResponse(400, {
        body: JSON.stringify({
          detail: "createAccountAlreadyExist (account already funded)",
        }),
      })
    );
    const service = new FriendbotService({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      storage: createMemoryStorage(),
      sleep: async () => {},
    });

    const result = await service.fundAccount(VALID_ADDRESS);
    expect(result.ok).toBe(true);
    expect(result.status).toBe("already_funded");
    expect(result.alreadyFunded).toBe(true);
    expect(service.getState().status).toBe("already_funded");
  });

  it("honors Retry-After header on HTTP 429, persists cooldown, and blocks re-requests until expiry", async () => {
    let nowMs = 5_000_000;
    const storage = createMemoryStorage();
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        mockResponse(429, { headers: { "Retry-After": "42" } })
      )
      .mockResolvedValueOnce(mockResponse(200));

    const service = new FriendbotService({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      storage,
      now: () => nowMs,
      sleep: async () => {},
    });

    const first = await service.fundAccount(VALID_ADDRESS);
    expect(first.ok).toBe(false);
    expect(first.status).toBe("rate_limited");
    expect(first.retryAfterMs).toBe(42_000);
    expect(first.cooldownUntil).toBe(nowMs + 42_000);
    expect(service.isRateLimited()).toBe(true);
    expect(service.getRemainingCooldownMs()).toBe(42_000);
    expect(storage.store.size).toBe(1);

    // Calling again during cooldown does not hit network
    nowMs += 10_000;
    const blocked = await service.fundAccount(VALID_ADDRESS);
    expect(blocked.ok).toBe(false);
    expect(blocked.status).toBe("rate_limited");
    expect(blocked.attempts).toBe(0);
    expect(blocked.retryAfterMs).toBe(32_000);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    // After cooldown expires, request proceeds and succeeds
    nowMs += 33_000;
    const recovered = await service.fundAccount(VALID_ADDRESS);
    expect(recovered.ok).toBe(true);
    expect(recovered.status).toBe("funded");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(storage.store.size).toBe(0);
  });

  it("applies exponential backoff cooldown on consecutive HTTP 429s without Retry-After", async () => {
    let nowMs = 10_000_000;
    const storage = createMemoryStorage();
    const fetchImpl = vi.fn().mockResolvedValue(mockResponse(429));

    const service = new FriendbotService({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      storage,
      now: () => nowMs,
      sleep: async () => {},
      rateLimitBaseCooldownMs: 10_000,
      rateLimitMaxCooldownMs: 35_000,
    });

    const r1 = await service.fundAccount(VALID_ADDRESS);
    expect(r1.retryAfterMs).toBe(10_000);
    expect(service.getState().consecutiveRateLimits).toBe(1);

    nowMs += 10_001;
    const r2 = await service.fundAccount(VALID_ADDRESS);
    expect(r2.retryAfterMs).toBe(20_000);
    expect(service.getState().consecutiveRateLimits).toBe(2);

    // Capped at rateLimitMaxCooldownMs (35_000)
    nowMs += 20_001;
    const r3 = await service.fundAccount(VALID_ADDRESS);
    expect(r3.retryAfterMs).toBe(35_000);
    expect(service.getState().consecutiveRateLimits).toBe(3);
  });

  it("hydrates active cooldown from storage across service instances and clears expired ones", async () => {
    let nowMs = 20_000_000;
    const storage = createMemoryStorage();
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(mockResponse(429, { headers: { "Retry-After": "60" } }));

    const firstInstance = new FriendbotService({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      storage,
      now: () => nowMs,
    });
    await firstInstance.fundAccount(VALID_ADDRESS);

    // Simulate page reload 15s later
    nowMs += 15_000;
    const reloadedInstance = new FriendbotService({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      storage,
      now: () => nowMs,
    });
    expect(reloadedInstance.getState().status).toBe("rate_limited");
    expect(reloadedInstance.getRemainingCooldownMs()).toBe(45_000);

    // Simulate reload after expiry
    nowMs += 50_000;
    const expiredInstance = new FriendbotService({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      storage,
      now: () => nowMs,
    });
    expect(expiredInstance.getState().status).toBe("idle");
    expect(expiredInstance.getRemainingCooldownMs()).toBe(0);
    expect(storage.store.size).toBe(0);
  });

  it("retries HTTP 5xx and network errors with exponential backoff and recovers", async () => {
    const sleepCalls: number[] = [];
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(mockResponse(503))
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce(mockResponse(200));

    const statuses: string[] = [];
    const service = new FriendbotService({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      storage: createMemoryStorage(),
      baseBackoffMs: 500,
      maxBackoffMs: 4000,
      maxRetries: 3,
      sleep: async (ms) => {
        sleepCalls.push(ms);
      },
    });

    service.subscribe((s: FriendbotState) => statuses.push(s.status));

    const result = await service.fundAccount(VALID_ADDRESS);
    expect(result.ok).toBe(true);
    expect(result.attempts).toBe(3);
    expect(sleepCalls).toEqual([500, 1000]);
    expect(statuses).toContain("retrying");
    expect(statuses[statuses.length - 1]).toBe("funded");
  });

  it("returns error after exhausting retries on persistent 5xx failures", async () => {
    const sleepCalls: number[] = [];
    const fetchImpl = vi.fn().mockResolvedValue(mockResponse(502));

    const service = new FriendbotService({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      storage: createMemoryStorage(),
      baseBackoffMs: 250,
      maxRetries: 2,
      sleep: async (ms) => {
        sleepCalls.push(ms);
      },
    });

    const result = await service.fundAccount(VALID_ADDRESS);
    expect(result.ok).toBe(false);
    expect(result.status).toBe("error");
    expect(result.attempts).toBe(3);
    expect(result.error).toContain("HTTP 502");
    expect(sleepCalls).toEqual([250, 500]);
  });

  it("falls back to secondary endpoint when primary returns HTTP 429", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(mockResponse(429, { headers: { "Retry-After": "30" } }))
      .mockResolvedValueOnce(mockResponse(200));

    const service = new FriendbotService({
      endpoints: [
        "https://friendbot.stellar.org",
        "https://friendbot-fallback.example.org",
      ],
      fetchImpl: fetchImpl as unknown as typeof fetch,
      storage: createMemoryStorage(),
      sleep: async () => {},
    });

    const result = await service.fundAccount(VALID_ADDRESS);
    expect(result.ok).toBe(true);
    expect(result.attempts).toBe(2);
    expect(result.endpoint).toBe("https://friendbot-fallback.example.org");
    expect(fetchImpl).toHaveBeenNthCalledWith(
      1,
      `https://friendbot.stellar.org/?addr=${VALID_ADDRESS}`,
      { method: "GET" }
    );
    expect(fetchImpl).toHaveBeenNthCalledWith(
      2,
      `https://friendbot-fallback.example.org/?addr=${VALID_ADDRESS}`,
      { method: "GET" }
    );
  });

  it("supports clearCooldown() and unsubscribe()", async () => {
    let nowMs = 1_000_000;
    const storage = createMemoryStorage();
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(mockResponse(429, { headers: { "Retry-After": "30" } }));

    const service = new FriendbotService({
      fetchImpl: fetchImpl as unknown as typeof fetch,
      storage,
      now: () => nowMs,
    });

    const listener = vi.fn();
    const unsubscribe = service.subscribe(listener);
    expect(listener).toHaveBeenCalledTimes(1);

    await service.fundAccount(VALID_ADDRESS);
    expect(service.isRateLimited()).toBe(true);

    service.clearCooldown();
    expect(service.isRateLimited()).toBe(false);
    expect(service.getState().status).toBe("idle");
    expect(storage.store.size).toBe(0);

    const callsBeforeUnsub = listener.mock.calls.length;
    unsubscribe();
    service.reset();
    expect(listener).toHaveBeenCalledTimes(callsBeforeUnsub);
  });
});
