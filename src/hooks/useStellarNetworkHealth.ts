import { useEffect, useRef, useState } from "react";
import { getRpcUrl } from "../services/stellar.service";

export type NetworkHealthStatus = "healthy" | "degraded" | "offline";

export interface LatestLedgerSample {
  sequence: number;
  protocolVersion: number | null;
  latencyMs: number;
}

export interface StellarNetworkHealthState {
  ledgerSequence: number | null;
  protocolVersion: number | null;
  avgBlockTimeSeconds: number | null;
  rpcLatencyMs: number | null;
  status: NetworkHealthStatus;
  isLoading: boolean;
  lastUpdatedAt: number | null;
  consecutiveFailures: number;
  rpcUrl: string;
}

export interface UseStellarNetworkHealthOptions {
  rpcUrl?: string;
  pollIntervalMs?: number;
  windowSize?: number;
  requestTimeoutMs?: number;
  enabled?: boolean;
}

export const DEFAULT_POLL_INTERVAL_MS = 5_000;
export const DEFAULT_WINDOW_SIZE = 5;
export const DEFAULT_REQUEST_TIMEOUT_MS = 4_500;
export const DEGRADED_LATENCY_MS = 1_500;
export const DEGRADED_BLOCK_TIME_SECONDS = 8.0;
export const STALE_LEDGER_MS = 25_000;

interface JsonRpcLatestLedgerResponse {
  jsonrpc?: string;
  id?: number;
  result?: {
    id?: string;
    protocolVersion?: number;
    sequence?: number;
  };
  error?: {
    code?: number;
    message?: string;
  };
}

/**
 * Computes the arithmetic mean of a rolling window of positive block time samples.
 */
export function computeRollingAverage(samples: readonly number[]): number | null {
  const valid = samples.filter((value) => Number.isFinite(value) && value > 0);
  if (valid.length === 0) {
    return null;
  }
  const sum = valid.reduce((acc, value) => acc + value, 0);
  return sum / valid.length;
}

/**
 * Derives network health status from recent RPC metrics and failure counts.
 */
export function deriveHealthStatus(params: {
  consecutiveFailures: number;
  hasEverConnected: boolean;
  latencyMs: number | null;
  avgBlockTimeSeconds: number | null;
  lastLedgerChangedAt: number | null;
  nowMs: number;
  isOnline?: boolean;
}): NetworkHealthStatus {
  const {
    consecutiveFailures,
    hasEverConnected,
    latencyMs,
    avgBlockTimeSeconds,
    lastLedgerChangedAt,
    nowMs,
    isOnline = true,
  } = params;

  if (!isOnline) {
    return "offline";
  }

  if (consecutiveFailures >= 2 || (consecutiveFailures >= 1 && !hasEverConnected)) {
    return "offline";
  }

  if (consecutiveFailures === 1 && hasEverConnected) {
    return "degraded";
  }

  if (latencyMs !== null && latencyMs >= DEGRADED_LATENCY_MS) {
    return "degraded";
  }

  if (
    avgBlockTimeSeconds !== null &&
    avgBlockTimeSeconds > DEGRADED_BLOCK_TIME_SECONDS
  ) {
    return "degraded";
  }

  if (lastLedgerChangedAt !== null && nowMs - lastLedgerChangedAt > STALE_LEDGER_MS) {
    return "degraded";
  }

  return "healthy";
}

/**
 * Fetches the latest ledger from a Soroban JSON-RPC endpoint using `getLatestLedger`.
 */
export async function fetchLatestLedger(
  rpcUrl: string,
  options?: { signal?: AbortSignal; timeoutMs?: number }
): Promise<LatestLedgerSample> {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const controller = new AbortController();

  const onExternalAbort = () => controller.abort();
  if (options?.signal) {
    if (options.signal.aborted) {
      controller.abort();
    } else {
      options.signal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = Date.now();

  try {
    const response = await fetch(rpcUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "getLatestLedger",
      }),
      signal: controller.signal,
    });

    const latencyMs = Math.max(0, Date.now() - startedAt);

    if (!response.ok) {
      throw new Error(`Soroban RPC returned HTTP ${response.status}`);
    }

    const payload = (await response.json()) as JsonRpcLatestLedgerResponse;

    if (payload.error) {
      throw new Error(payload.error.message || "Soroban RPC returned an error");
    }

    const sequence = payload.result?.sequence;
    if (typeof sequence !== "number" || !Number.isFinite(sequence) || sequence <= 0) {
      throw new Error("Soroban RPC response missing valid ledger sequence");
    }

    const protocolVersion =
      typeof payload.result?.protocolVersion === "number" &&
      Number.isFinite(payload.result.protocolVersion)
        ? payload.result.protocolVersion
        : null;

    return {
      sequence,
      protocolVersion,
      latencyMs,
    };
  } finally {
    clearTimeout(timeoutId);
    if (options?.signal) {
      options.signal.removeEventListener("abort", onExternalAbort);
    }
  }
}

/**
 * Polls Soroban RPC `getLatestLedger` on an interval, computing rolling average
 * block time and deriving `healthy` / `degraded` / `offline` network health.
 */
export function useStellarNetworkHealth(
  options: UseStellarNetworkHealthOptions = {}
): StellarNetworkHealthState {
  const rpcUrl = options.rpcUrl ?? getRpcUrl();
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const windowSize = options.windowSize ?? DEFAULT_WINDOW_SIZE;
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const enabled = options.enabled ?? true;

  const [state, setState] = useState<StellarNetworkHealthState>(() => ({
    ledgerSequence: null,
    protocolVersion: null,
    avgBlockTimeSeconds: null,
    rpcLatencyMs: null,
    status: "healthy",
    isLoading: true,
    lastUpdatedAt: null,
    consecutiveFailures: 0,
    rpcUrl,
  }));

  const lastLedgerRef = useRef<{ sequence: number; observedAt: number } | null>(null);
  const blockTimeSamplesRef = useRef<number[]>([]);
  const consecutiveFailuresRef = useRef<number>(0);

  useEffect(() => {
    if (!enabled) {
      return;
    }

    let cancelled = false;
    let pollTimer: ReturnType<typeof setTimeout> | null = null;
    let activeController: AbortController | null = null;

    lastLedgerRef.current = null;
    blockTimeSamplesRef.current = [];
    consecutiveFailuresRef.current = 0;

    const scheduleNext = () => {
      if (cancelled) return;
      pollTimer = setTimeout(() => {
        void poll();
      }, pollIntervalMs);
    };

    const poll = async () => {
      if (cancelled) return;

      const browserOnline =
        typeof navigator === "undefined" ? true : navigator.onLine !== false;

      if (!browserOnline) {
        consecutiveFailuresRef.current += 1;
        setState((prev) => ({
          ...prev,
          status: "offline",
          isLoading: false,
          rpcLatencyMs: null,
          consecutiveFailures: consecutiveFailuresRef.current,
          rpcUrl,
        }));
        scheduleNext();
        return;
      }

      activeController?.abort();
      const controller = new AbortController();
      activeController = controller;

      try {
        const sample = await fetchLatestLedger(rpcUrl, {
          signal: controller.signal,
          timeoutMs: requestTimeoutMs,
        });

        if (cancelled) return;

        const nowMs = Date.now();
        consecutiveFailuresRef.current = 0;

        const prevLedger = lastLedgerRef.current;
        if (prevLedger === null) {
          lastLedgerRef.current = { sequence: sample.sequence, observedAt: nowMs };
        } else if (sample.sequence > prevLedger.sequence) {
          const deltaSeq = sample.sequence - prevLedger.sequence;
          const deltaSeconds = (nowMs - prevLedger.observedAt) / 1000;
          if (deltaSeconds > 0) {
            const perLedgerSec = deltaSeconds / deltaSeq;
            blockTimeSamplesRef.current = [
              ...blockTimeSamplesRef.current,
              perLedgerSec,
            ].slice(-windowSize);
          }
          lastLedgerRef.current = { sequence: sample.sequence, observedAt: nowMs };
        }

        const avgBlockTimeSeconds = computeRollingAverage(blockTimeSamplesRef.current);
        const status = deriveHealthStatus({
          consecutiveFailures: 0,
          hasEverConnected: true,
          latencyMs: sample.latencyMs,
          avgBlockTimeSeconds,
          lastLedgerChangedAt: lastLedgerRef.current?.observedAt ?? nowMs,
          nowMs,
          isOnline: true,
        });

        setState({
          ledgerSequence: sample.sequence,
          protocolVersion: sample.protocolVersion,
          avgBlockTimeSeconds,
          rpcLatencyMs: sample.latencyMs,
          status,
          isLoading: false,
          lastUpdatedAt: nowMs,
          consecutiveFailures: 0,
          rpcUrl,
        });
      } catch {
        if (cancelled) return;

        const nowMs = Date.now();
        consecutiveFailuresRef.current += 1;
        const hasEverConnected = lastLedgerRef.current !== null;
        const avgBlockTimeSeconds = computeRollingAverage(blockTimeSamplesRef.current);

        const status = deriveHealthStatus({
          consecutiveFailures: consecutiveFailuresRef.current,
          hasEverConnected,
          latencyMs: null,
          avgBlockTimeSeconds,
          lastLedgerChangedAt: lastLedgerRef.current?.observedAt ?? null,
          nowMs,
          isOnline: typeof navigator === "undefined" ? true : navigator.onLine !== false,
        });

        setState((prev) => ({
          ...prev,
          status,
          isLoading: false,
          rpcLatencyMs: status === "offline" ? null : prev.rpcLatencyMs,
          consecutiveFailures: consecutiveFailuresRef.current,
          rpcUrl,
        }));
      } finally {
        scheduleNext();
      }
    };

    const handleOnline = () => {
      if (pollTimer !== null) {
        clearTimeout(pollTimer);
        pollTimer = null;
      }
      void poll();
    };

    const handleOffline = () => {
      setState((prev) => ({
        ...prev,
        status: "offline",
        rpcLatencyMs: null,
        isLoading: false,
      }));
    };

    if (typeof window !== "undefined") {
      window.addEventListener("online", handleOnline);
      window.addEventListener("offline", handleOffline);
    }

    void poll();

    return () => {
      cancelled = true;
      if (pollTimer !== null) {
        clearTimeout(pollTimer);
      }
      activeController?.abort();
      if (typeof window !== "undefined") {
        window.removeEventListener("online", handleOnline);
        window.removeEventListener("offline", handleOffline);
      }
    };
  }, [rpcUrl, pollIntervalMs, windowSize, requestTimeoutMs, enabled]);

  return state;
}
