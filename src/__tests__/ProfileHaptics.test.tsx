// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import {
  HAPTIC_PATTERNS,
  HAPTICS_STORAGE_KEY,
  setHapticsEnabled,
  triggerHaptic,
} from "../utils/haptics";

const mockAcceptGuardianInvite = vi.fn();
const mockFetchPendingInvites = vi.fn();
const mockFetchVaultsByIds = vi.fn();
const mockGetUserPublicKey = vi.fn();
const mockRegisterPublicKey = vi.fn();

vi.mock("../context/Web3Context", () => ({
  useWeb3: () => ({
    account: "0x1234567890abcdef1234567890abcdef12345678",
    isConnected: true,
    connect: vi.fn(),
  }),
}));

vi.mock("../services/contract.service", () => ({
  contractService: {
    fetchPendingInvites: (...args: unknown[]) => mockFetchPendingInvites(...args),
    fetchVaultsByIds: (...args: unknown[]) => mockFetchVaultsByIds(...args),
    getUserPublicKey: (...args: unknown[]) => mockGetUserPublicKey(...args),
    acceptGuardianInvite: (...args: unknown[]) => mockAcceptGuardianInvite(...args),
    registerPublicKey: (...args: unknown[]) => mockRegisterPublicKey(...args),
  },
}));

vi.mock("../services/clientKeyring.service", () => ({
  clientKeyringService: {
    getStoredPublicKey: vi.fn().mockResolvedValue("mock-pub-key"),
    getKeyPairRecord: vi.fn().mockResolvedValue({ hasPasskey: false }),
    generateAndSaveKeyPair: vi.fn().mockResolvedValue({ publicKey: "mock-pub-key" }),
    exportKeyBackup: vi.fn().mockResolvedValue("{}"),
  },
}));

vi.mock("react-hot-toast", () => {
  const toastFn = Object.assign(vi.fn(), {
    success: vi.fn(),
    error: vi.fn(),
  });
  return { toast: toastFn };
});

import Profile from "../pages/Profile";
import { SessionLockModal } from "../components/SessionLockModal";

describe("Profile Haptic Feedback settings and signing integration", () => {
  let vibrateMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    localStorage.clear();
    vibrateMock = vi.fn().mockReturnValue(true);

    Object.defineProperty(navigator, "vibrate", {
      value: vibrateMock,
      configurable: true,
      writable: true,
    });

    Object.defineProperty(window, "matchMedia", {
      value: vi.fn().mockReturnValue({
        matches: false,
        media: "(prefers-reduced-motion: reduce)",
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      }),
      configurable: true,
      writable: true,
    });

    mockFetchPendingInvites.mockResolvedValue([
      {
        vaultId: 7,
        guardian: "0x1234567890abcdef1234567890abcdef12345678",
        expiresAt: Math.floor(Date.now() / 1000) + 3600,
      },
    ]);
    mockFetchVaultsByIds.mockResolvedValue([
      {
        id: 7,
        name: "Family Vault",
        description: "Primary legacy vault",
        creator: "0xabcdefabcdefabcdefabcdefabcdefabcdefabcd",
      },
    ]);
    mockGetUserPublicKey.mockResolvedValue("mock-pub-key");
    mockAcceptGuardianInvite.mockResolvedValue(undefined);
    mockRegisterPublicKey.mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("renders the Haptic Feedback toggle enabled by default and hides unsupported note when supported", async () => {
    render(<Profile />);

    const toggle = screen.getByRole("switch", { name: /haptic feedback/i });
    expect(toggle).toBeInTheDocument();
    expect(toggle).toBeChecked();
    expect(screen.queryByTestId("haptics-unsupported-note")).not.toBeInTheDocument();
  });

  it("reflects a previously disabled preference from localStorage", () => {
    setHapticsEnabled(false);
    render(<Profile />);

    const toggle = screen.getByRole("switch", { name: /haptic feedback/i });
    expect(toggle).not.toBeChecked();
  });

  it("persists preference when toggled off and suppresses vibrations", () => {
    render(<Profile />);

    const toggle = screen.getByRole("switch", { name: /haptic feedback/i });
    fireEvent.click(toggle);

    expect(toggle).not.toBeChecked();
    expect(localStorage.getItem(HAPTICS_STORAGE_KEY)).toBe("false");
    expect(triggerHaptic("signSuccess")).toBe(false);
    expect(vibrateMock).not.toHaveBeenCalled();
  });

  it("triggers a passcodeTap preview when re-enabled via the toggle", () => {
    setHapticsEnabled(false);
    render(<Profile />);

    const toggle = screen.getByRole("switch", { name: /haptic feedback/i });
    fireEvent.click(toggle);

    expect(toggle).toBeChecked();
    expect(localStorage.getItem(HAPTICS_STORAGE_KEY)).toBe("true");
    expect(vibrateMock).toHaveBeenCalledWith(HAPTIC_PATTERNS.passcodeTap);
  });

  it("shows an unsupported note when navigator.vibrate is unavailable", () => {
    Object.defineProperty(navigator, "vibrate", {
      value: undefined,
      configurable: true,
      writable: true,
    });

    render(<Profile />);

    expect(screen.getByTestId("haptics-unsupported-note")).toBeInTheDocument();
  });

  it("triggers signSuccess haptic on successful guardian invite signing", async () => {
    render(<Profile />);

    const acceptBtn = await screen.findByRole("button", { name: /accept invite/i });
    fireEvent.click(acceptBtn);

    await waitFor(() => {
      expect(mockAcceptGuardianInvite).toHaveBeenCalledWith(7);
      expect(vibrateMock).toHaveBeenCalledWith([...HAPTIC_PATTERNS.signSuccess]);
    });
  });

  it("triggers error haptic when guardian invite signing fails", async () => {
    mockAcceptGuardianInvite.mockRejectedValueOnce(new Error("User rejected signing"));
    render(<Profile />);

    const acceptBtn = await screen.findByRole("button", { name: /accept invite/i });
    fireEvent.click(acceptBtn);

    await waitFor(() => {
      expect(vibrateMock).toHaveBeenCalledWith([...HAPTIC_PATTERNS.error]);
    });
  });

  it("does not vibrate on signing when haptics are disabled in Profile", async () => {
    render(<Profile />);

    const toggle = screen.getByRole("switch", { name: /haptic feedback/i });
    fireEvent.click(toggle);
    expect(toggle).not.toBeChecked();

    const acceptBtn = await screen.findByRole("button", { name: /accept invite/i });
    fireEvent.click(acceptBtn);

    await waitFor(() => {
      expect(mockAcceptGuardianInvite).toHaveBeenCalledWith(7);
    });
    expect(vibrateMock).not.toHaveBeenCalled();
  });
});

describe("SessionLockModal haptic feedback", () => {
  let vibrateMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    localStorage.clear();
    vibrateMock = vi.fn().mockReturnValue(true);

    Object.defineProperty(navigator, "vibrate", {
      value: vibrateMock,
      configurable: true,
      writable: true,
    });

    Object.defineProperty(window, "matchMedia", {
      value: vi.fn().mockReturnValue({
        matches: false,
        media: "(prefers-reduced-motion: reduce)",
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      }),
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("triggers passcodeTap on PIN input and signSuccess on unlock", async () => {
    const onUnlock = vi.fn().mockResolvedValue(undefined);
    render(
      <SessionLockModal
        open={true}
        accounts={["0x1234567890abcdef1234567890abcdef12345678"]}
        onUnlock={onUnlock}
      />
    );

    const input = screen.getByLabelText(/pin \/ passkey/i);
    fireEvent.change(input, { target: { value: "1" } });
    expect(vibrateMock).toHaveBeenCalledWith(HAPTIC_PATTERNS.passcodeTap);

    const unlockBtn = screen.getByRole("button", { name: /unlock session/i });
    fireEvent.click(unlockBtn);

    await waitFor(() => {
      expect(onUnlock).toHaveBeenCalledWith("1");
      expect(vibrateMock).toHaveBeenCalledWith([...HAPTIC_PATTERNS.signSuccess]);
    });
  });

  it("triggers error haptic when unlock fails", async () => {
    const onUnlock = vi.fn().mockRejectedValue(new Error("Invalid PIN"));
    render(
      <SessionLockModal
        open={true}
        accounts={["0x1234567890abcdef1234567890abcdef12345678"]}
        onUnlock={onUnlock}
      />
    );

    const unlockBtn = screen.getByRole("button", { name: /unlock session/i });
    fireEvent.click(unlockBtn);

    await waitFor(() => {
      expect(vibrateMock).toHaveBeenCalledWith([...HAPTIC_PATTERNS.error]);
    });
  });
});
