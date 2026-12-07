export const HAPTICS_STORAGE_KEY = "spoovault-haptics-enabled";

export const HAPTIC_PATTERNS = {
  /** Subtle double-pulse confirmation upon successful transaction signing or unlock. */
  signSuccess: [20, 40, 20] as readonly number[],
  /** Crisp, light tap for passcode / PIN entry. */
  passcodeTap: 10 as number,
  /** Distinct triple-pulse tactile cue for signing or verification errors. */
  error: [35, 30, 35, 30, 35] as readonly number[],
} as const;

export type HapticPatternName = keyof typeof HAPTIC_PATTERNS;

/**
 * Returns true if the current runtime exposes the Web Vibration API.
 */
export function isHapticsSupported(): boolean {
  return (
    typeof navigator !== "undefined" &&
    typeof navigator.vibrate === "function"
  );
}

/**
 * Returns true when the user's OS/browser requests reduced motion.
 */
export function prefersReducedMotion(): boolean {
  try {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return false;
    }
    return Boolean(window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  } catch {
    return false;
  }
}

/**
 * Reads the persisted haptic feedback preference from localStorage.
 * Defaults to `true` when unset or when storage is unavailable.
 */
export function isHapticsEnabled(): boolean {
  try {
    if (typeof localStorage === "undefined") {
      return true;
    }
    const stored = localStorage.getItem(HAPTICS_STORAGE_KEY);
    if (stored === null) {
      return true;
    }
    return stored !== "false";
  } catch {
    return true;
  }
}

/**
 * Persists the user's haptic feedback preference to localStorage and notifies
 * listeners on the current window.
 */
export function setHapticsEnabled(enabled: boolean): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(HAPTICS_STORAGE_KEY, String(enabled));
    }
  } catch {
    // Ignore storage quota or private-mode security errors
  }

  try {
    if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
      window.dispatchEvent(
        new CustomEvent("spoovault-haptics-updated", {
          detail: { enabled },
        })
      );
    }
  } catch {
    // Ignore dispatch errors in non-DOM environments
  }
}

/**
 * Triggers a named haptic feedback pattern via `navigator.vibrate`.
 *
 * Gracefully no-ops and returns `false` when:
 * - `navigator.vibrate` is unavailable (SSR, desktop, unsupported mobile browsers)
 * - the user disabled haptic feedback in Profile settings
 * - the user has `prefers-reduced-motion: reduce` enabled
 */
export function triggerHaptic(pattern: HapticPatternName): boolean {
  if (!isHapticsSupported()) {
    return false;
  }
  if (!isHapticsEnabled()) {
    return false;
  }
  if (prefersReducedMotion()) {
    return false;
  }

  const vibration = HAPTIC_PATTERNS[pattern];
  try {
    const payload: VibratePattern =
      typeof vibration === "number" ? vibration : [...vibration];
    return Boolean(navigator.vibrate(payload));
  } catch {
    return false;
  }
}

export const haptics = {
  patterns: HAPTIC_PATTERNS,
  isSupported: isHapticsSupported,
  isEnabled: isHapticsEnabled,
  setEnabled: setHapticsEnabled,
  prefersReducedMotion,
  trigger: triggerHaptic,
  signSuccess: () => triggerHaptic("signSuccess"),
  passcodeTap: () => triggerHaptic("passcodeTap"),
  error: () => triggerHaptic("error"),
};
