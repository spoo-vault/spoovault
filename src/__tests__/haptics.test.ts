import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  HAPTIC_PATTERNS,
  HAPTICS_STORAGE_KEY,
  haptics,
  isHapticsEnabled,
  isHapticsSupported,
  prefersReducedMotion,
  setHapticsEnabled,
  triggerHaptic,
} from "../utils/haptics";

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? store.get(key)! : null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
  };
}

describe("haptics utility", () => {
  const originalNavigator = globalThis.navigator;
  const originalWindow = globalThis.window;
  const originalLocalStorage = globalThis.localStorage;

  let vibrateMock: ReturnType<typeof vi.fn>;
  let matchMediaMock: ReturnType<typeof vi.fn>;
  let dispatchEventMock: ReturnType<typeof vi.fn>;
  let storage: Storage;

  beforeEach(() => {
    vibrateMock = vi.fn().mockReturnValue(true);
    matchMediaMock = vi.fn().mockReturnValue({ matches: false });
    dispatchEventMock = vi.fn();
    storage = createMemoryStorage();

    vi.stubGlobal("navigator", { vibrate: vibrateMock });
    vi.stubGlobal("window", {
      matchMedia: matchMediaMock,
      dispatchEvent: dispatchEventMock,
    });
    vi.stubGlobal("localStorage", storage);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    if (originalNavigator !== undefined) {
      vi.stubGlobal("navigator", originalNavigator);
    }
    if (originalWindow !== undefined) {
      vi.stubGlobal("window", originalWindow);
    }
    if (originalLocalStorage !== undefined) {
      vi.stubGlobal("localStorage", originalLocalStorage);
    }
    vi.restoreAllMocks();
  });

  describe("feature detection", () => {
    it("reports supported when navigator.vibrate is a function", () => {
      expect(isHapticsSupported()).toBe(true);
    });

    it("reports unsupported when navigator.vibrate is missing", () => {
      vi.stubGlobal("navigator", {});
      expect(isHapticsSupported()).toBe(false);
      expect(triggerHaptic("signSuccess")).toBe(false);
    });

    it("reports unsupported when navigator is undefined (SSR/Node)", () => {
      vi.stubGlobal("navigator", undefined);
      expect(isHapticsSupported()).toBe(false);
      expect(triggerHaptic("passcodeTap")).toBe(false);
    });
  });

  describe("named patterns", () => {
    it("triggers signSuccess with the expected double-pulse pattern", () => {
      expect(triggerHaptic("signSuccess")).toBe(true);
      expect(vibrateMock).toHaveBeenCalledTimes(1);
      expect(vibrateMock).toHaveBeenCalledWith([...HAPTIC_PATTERNS.signSuccess]);
    });

    it("triggers passcodeTap with the expected short duration", () => {
      expect(triggerHaptic("passcodeTap")).toBe(true);
      expect(vibrateMock).toHaveBeenCalledTimes(1);
      expect(vibrateMock).toHaveBeenCalledWith(HAPTIC_PATTERNS.passcodeTap);
    });

    it("triggers error with the expected triple-pulse pattern", () => {
      expect(triggerHaptic("error")).toBe(true);
      expect(vibrateMock).toHaveBeenCalledTimes(1);
      expect(vibrateMock).toHaveBeenCalledWith([...HAPTIC_PATTERNS.error]);
    });

    it("exposes shorthand helpers on the haptics object", () => {
      expect(haptics.signSuccess()).toBe(true);
      expect(haptics.passcodeTap()).toBe(true);
      expect(haptics.error()).toBe(true);
      expect(vibrateMock).toHaveBeenCalledTimes(3);
    });

    it("returns false without throwing if navigator.vibrate throws", () => {
      vibrateMock.mockImplementation(() => {
        throw new Error("Vibration blocked");
      });
      expect(triggerHaptic("signSuccess")).toBe(false);
    });
  });

  describe("localStorage preference persistence", () => {
    it("defaults to enabled when no preference is stored", () => {
      expect(isHapticsEnabled()).toBe(true);
    });

    it("persists disabled preference and suppresses vibrations", () => {
      setHapticsEnabled(false);

      expect(storage.getItem(HAPTICS_STORAGE_KEY)).toBe("false");
      expect(isHapticsEnabled()).toBe(false);
      expect(triggerHaptic("signSuccess")).toBe(false);
      expect(vibrateMock).not.toHaveBeenCalled();
    });

    it("re-enables vibrations when persisted preference is set back to true", () => {
      setHapticsEnabled(false);
      setHapticsEnabled(true);

      expect(storage.getItem(HAPTICS_STORAGE_KEY)).toBe("true");
      expect(isHapticsEnabled()).toBe(true);
      expect(triggerHaptic("passcodeTap")).toBe(true);
      expect(vibrateMock).toHaveBeenCalledWith(HAPTIC_PATTERNS.passcodeTap);
    });

    it("dispatches spoovault-haptics-updated event when toggled", () => {
      setHapticsEnabled(false);
      expect(dispatchEventMock).toHaveBeenCalledTimes(1);
      const event = dispatchEventMock.mock.calls[0][0] as CustomEvent;
      expect(event.type).toBe("spoovault-haptics-updated");
      expect(event.detail).toEqual({ enabled: false });
    });

    it("falls back safely when localStorage is unavailable", () => {
      vi.stubGlobal("localStorage", undefined);
      expect(isHapticsEnabled()).toBe(true);
      expect(() => setHapticsEnabled(false)).not.toThrow();
    });
  });

  describe("prefers-reduced-motion respect", () => {
    it("suppresses vibration when prefers-reduced-motion: reduce matches", () => {
      matchMediaMock.mockReturnValue({ matches: true });

      expect(prefersReducedMotion()).toBe(true);
      expect(triggerHaptic("signSuccess")).toBe(false);
      expect(triggerHaptic("passcodeTap")).toBe(false);
      expect(triggerHaptic("error")).toBe(false);
      expect(vibrateMock).not.toHaveBeenCalled();
    });

    it("allows vibration when prefers-reduced-motion does not match", () => {
      matchMediaMock.mockReturnValue({ matches: false });

      expect(prefersReducedMotion()).toBe(false);
      expect(triggerHaptic("signSuccess")).toBe(true);
      expect(vibrateMock).toHaveBeenCalledTimes(1);
    });

    it("returns false for prefersReducedMotion when matchMedia is unavailable", () => {
      vi.stubGlobal("window", {});
      expect(prefersReducedMotion()).toBe(false);
      expect(triggerHaptic("signSuccess")).toBe(true);
    });
  });
});
