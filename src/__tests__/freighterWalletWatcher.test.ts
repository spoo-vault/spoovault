import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  FreighterWalletWatcher,
  stellarService,
  type StellarWalletChangeEvent,
} from "../services/stellar.service";

class MockLocalStorage {
  private store: Record<string, string> = {};
  getItem(key: string): string | null {
    return key in this.store ? this.store[key] : null;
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

const originalWindow = (globalThis as any).window;
const originalDocument = (globalThis as any).document;

const createWindowHarness = () => {
  const listeners = new Map<string, Set<() => void>>();
  const localStorage = new MockLocalStorage();
  const win = {
    localStorage,
    location: { origin: "http://localhost" },
    addEventListener: vi.fn((event: string, cb: () => void) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event)!.add(cb);
    }),
    removeEventListener: vi.fn((event: string, cb: () => void) => {
      listeners.get(event)?.delete(cb);
    }),
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    dispatch: (event: string) => {
      listeners.get(event)?.forEach((cb) => cb());
    },
  };
  return { win, listeners, localStorage };
};

beforeEach(() => {
  vi.useFakeTimers();
  stellarService.setMockFreighter(null);
  stellarService.clear();
});

afterEach(() => {
  vi.useRealTimers();
  stellarService.setMockFreighter(null);
  stellarService.clear();
  (globalThis as any).window = originalWindow;
  (globalThis as any).document = originalDocument;
});

describe("FreighterWalletWatcher (real-time account & network listener)", () => {
  it("uses native WatchWalletChanges when exposed by @stellar/freighter-api", async () => {
    const { win, localStorage } = createWindowHarness();
    (globalThis as any).window = win;

    let watchCallback:
      | ((changes: {
          address?: string;
          network?: string;
          networkPassphrase?: string;
        }) => void)
      | null = null;
    const stopSpy = vi.fn();
    let capturedInterval: number | undefined;

    class MockWatchWalletChanges {
      constructor(intervalMs?: number) {
        capturedInterval = intervalMs;
      }
      watch(
        cb: (changes: {
          address?: string;
          network?: string;
          networkPassphrase?: string;
        }) => void
      ) {
        watchCallback = cb;
      }
      stop() {
        stopSpy();
      }
    }

    stellarService.setMockFreighter({
      isConnected: async () => true,
      getAddress: async () => "GINITIAL111111111111111111111111111111111111111111111111",
      getNetwork: async () => "TESTNET",
      WatchWalletChanges: MockWatchWalletChanges,
    });

    const received: StellarWalletChangeEvent[] = [];
    const unsubscribe = stellarService.subscribeToWalletChanges(
      (event) => received.push(event),
      { intervalMs: 1500 }
    );

    await vi.waitFor(() => {
      expect(watchCallback).toBeTypeOf("function");
    });
    expect(capturedInterval).toBe(1500);

    // Emit initial account + network
    watchCallback!({
      address: "GACCOUNT_A_111111111111111111111111111111111111111111111",
      network: "TESTNET",
      networkPassphrase: "Test SDF Network ; September 2015",
    });

    expect(received).toHaveLength(1);
    expect(received[0]).toEqual({
      account: "GACCOUNT_A_111111111111111111111111111111111111111111111",
      network: "TESTNET",
      networkPassphrase: "Test SDF Network ; September 2015",
    });
    expect(stellarService.getAccount()).toBe(
      "GACCOUNT_A_111111111111111111111111111111111111111111111"
    );
    expect(localStorage.getItem("spoovault_account")).toBe(
      "GACCOUNT_A_111111111111111111111111111111111111111111111"
    );

    // Identical state should be deduplicated
    watchCallback!({
      address: "GACCOUNT_A_111111111111111111111111111111111111111111111",
      network: "TESTNET",
    });
    expect(received).toHaveLength(1);

    // Network switch only
    watchCallback!({
      address: "GACCOUNT_A_111111111111111111111111111111111111111111111",
      network: "PUBLIC",
    });
    expect(received).toHaveLength(2);
    expect(received[1]).toEqual({ network: "PUBLIC" });
    expect(stellarService.getActiveNetwork()).toBe("PUBLIC");

    unsubscribe();
    expect(stopSpy).toHaveBeenCalledTimes(1);

    // Further callbacks after stop must be ignored
    watchCallback!({
      address: "GACCOUNT_B_222222222222222222222222222222222222222222222",
      network: "TESTNET",
    });
    expect(received).toHaveLength(2);
  });

  it("polls @stellar/freighter-api v2.0.0 methods and detects account & network switches", async () => {
    const { win } = createWindowHarness();
    (globalThis as any).window = win;

    let currentAccount = "GACCOUNT_ONE_111111111111111111111111111111111111111111";
    let currentNetwork = "TESTNET";

    stellarService.setMockFreighter({
      isConnected: async () => true,
      getAddress: async () => currentAccount,
      getNetwork: async () => currentNetwork,
    });

    const received: StellarWalletChangeEvent[] = [];
    const watcher = new FreighterWalletWatcher(1000);
    const unsubscribe = watcher.watch((event) => received.push(event));

    // Initial tick resolves
    await vi.advanceTimersByTimeAsync(10);
    expect(received).toHaveLength(1);
    expect(received[0]).toEqual({
      account: currentAccount,
      network: "TESTNET",
    });

    // No change on next interval
    await vi.advanceTimersByTimeAsync(1000);
    expect(received).toHaveLength(1);

    // Account changes in Freighter
    currentAccount = "GACCOUNT_TWO_222222222222222222222222222222222222222222";
    await vi.advanceTimersByTimeAsync(1000);
    expect(received).toHaveLength(2);
    expect(received[1]).toEqual({ account: currentAccount });

    // Network changes away from Testnet
    currentNetwork = "PUBLIC";
    await vi.advanceTimersByTimeAsync(1000);
    expect(received).toHaveLength(3);
    expect(received[2]).toEqual({ network: "PUBLIC" });

    // Unsubscribe cleans up interval & window listeners
    unsubscribe();
    expect(win.removeEventListener).toHaveBeenCalledWith("focus", expect.any(Function));

    currentNetwork = "FUTURENET";
    await vi.advanceTimersByTimeAsync(2000);
    expect(received).toHaveLength(3);
  });

  it("re-checks immediately on window focus and falls back to getNetworkDetails", async () => {
    const { win } = createWindowHarness();
    (globalThis as any).window = win;

    let currentNetwork = "TESTNET";
    stellarService.setMockFreighter({
      isConnected: async () => true,
      getAddress: async () => "GFOCUS_ACCOUNT_1111111111111111111111111111111111111111",
      getNetwork: async () => {
        throw new Error("getNetwork unavailable");
      },
      getNetworkDetails: async () => ({ network: currentNetwork }),
    });

    const received: StellarWalletChangeEvent[] = [];
    const unsubscribe = stellarService.subscribeToWalletChanges(
      (event) => received.push(event),
      { intervalMs: 10_000 }
    );

    await vi.advanceTimersByTimeAsync(10);
    expect(received).toHaveLength(1);
    expect(received[0].network).toBe("TESTNET");

    // Change network and trigger window focus (before the 10s interval elapses)
    currentNetwork = "PUBLIC";
    win.dispatch("focus");
    await vi.advanceTimersByTimeAsync(10);

    expect(received).toHaveLength(2);
    expect(received[1]).toEqual({ network: "PUBLIC" });

    unsubscribe();
  });

  it("does not emit Freighter events while an active Demo wallet session is connected", async () => {
    const { win } = createWindowHarness();
    (globalThis as any).window = win;

    // Mock minimal stellar SDK for connectDemoWallet
    stellarService.setMockStellarSdk({
      Keypair: {
        random: () => ({
          publicKey: () => "GDEMO_PUBLIC_KEY_1111111111111111111111111111111111111",
          secret: () => "SDEMO_SECRET_KEY_1111111111111111111111111111111111111",
        }),
      },
    });
    await stellarService.connectDemoWallet();

    stellarService.setMockFreighter({
      isConnected: async () => true,
      getAddress: async () => "GFREIGHTER_OTHER_1111111111111111111111111111111111111",
      getNetwork: async () => "PUBLIC",
    });

    const received: StellarWalletChangeEvent[] = [];
    const unsubscribe = stellarService.subscribeToWalletChanges(
      (event) => received.push(event),
      { intervalMs: 500 }
    );

    await vi.advanceTimersByTimeAsync(1500);
    expect(received).toHaveLength(0);
    expect(stellarService.getAccount()).toBe(
      "GDEMO_PUBLIC_KEY_1111111111111111111111111111111111111"
    );

    unsubscribe();
  });
});
