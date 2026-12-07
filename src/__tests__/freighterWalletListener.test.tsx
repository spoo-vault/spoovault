// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, cleanup, act, fireEvent, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import type { StellarWalletChangeEvent, StellarWalletChangeListener } from "../services/stellar.service";

const mockState = vi.hoisted(() => ({
  listeners: new Set<StellarWalletChangeListener>(),
  initialize: vi.fn<() => Promise<string | null>>(),
  getNetwork: vi.fn<() => Promise<string>>(),
  getWalletType: vi.fn<() => "freighter" | "demo" | "albedo">(),
  connectWallet: vi.fn<() => Promise<string>>(),
  connectDemoWallet: vi.fn<() => Promise<string>>(),
  clearStellar: vi.fn(),
  clearContract: vi.fn(),
  indexerStart: vi.fn(),
  indexerStop: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock("../services/stellar.service", () => ({
  stellarService: {
    initialize: mockState.initialize,
    getNetwork: mockState.getNetwork,
    getWalletType: mockState.getWalletType,
    connectWallet: mockState.connectWallet,
    connectDemoWallet: mockState.connectDemoWallet,
    connectAlbedoWallet: vi.fn(),
    clear: mockState.clearStellar,
    isMobileDevice: () => false,
    getRpcUrl: () => "https://soroban-testnet.stellar.org",
    getContractId: () => "CTESTCONTRACT123",
    subscribeToWalletChanges: (listener: StellarWalletChangeListener) => {
      mockState.listeners.add(listener);
      return () => {
        mockState.listeners.delete(listener);
      };
    },
  },
}));

vi.mock("../services/contract.service", () => ({
  contractService: {
    clear: mockState.clearContract,
  },
}));

vi.mock("../services/sorobanEventIndexer.service", () => ({
  sorobanEventIndexer: {
    start: mockState.indexerStart,
    stop: mockState.indexerStop,
  },
}));

vi.mock("../services/blsKeyring.service", () => ({
  blsKeyringService: {
    getKeyForGuardian: vi.fn().mockResolvedValue(null),
  },
}));

vi.mock("../components/modals/ConnectWalletModal", () => ({
  default: () => null,
}));

vi.mock("react-hot-toast", () => ({
  toast: Object.assign(vi.fn(), {
    success: mockState.toastSuccess,
    error: mockState.toastError,
  }),
}));

import { Web3Provider, useWeb3 } from "../context/Web3Context";
import NetworkMismatchBanner from "../components/NetworkMismatchBanner";

const emitWalletChange = (event: StellarWalletChangeEvent) => {
  act(() => {
    mockState.listeners.forEach((listener) => listener(event));
  });
};

const SessionProbe = () => {
  const {
    account,
    isConnected,
    stellarNetwork,
    isNetworkMismatch,
    sessionRevision,
    connectDemo,
  } = useWeb3();

  return (
    <div>
      <div data-testid="probe-account">{account ?? "none"}</div>
      <div data-testid="probe-connected">{String(isConnected)}</div>
      <div data-testid="probe-network">{stellarNetwork ?? "none"}</div>
      <div data-testid="probe-mismatch">{String(isNetworkMismatch)}</div>
      <div data-testid="probe-revision">{sessionRevision}</div>
      <button type="button" onClick={() => void connectDemo()}>
        Connect Demo
      </button>
    </div>
  );
};

beforeEach(() => {
  mockState.listeners.clear();
  mockState.initialize.mockReset().mockResolvedValue("GACCOUNT_ALPHA_11111111111111111111111111111111111111");
  mockState.getNetwork.mockReset().mockResolvedValue("TESTNET");
  mockState.getWalletType.mockReset().mockReturnValue("freighter");
  mockState.connectWallet.mockReset();
  mockState.connectDemoWallet.mockReset().mockResolvedValue("GDEMO_WALLET_1111111111111111111111111111111111111111");
  mockState.clearStellar.mockReset();
  mockState.clearContract.mockReset();
  mockState.indexerStart.mockReset();
  mockState.indexerStop.mockReset();
  mockState.toastSuccess.mockReset();
  mockState.toastError.mockReset();
});

afterEach(() => {
  cleanup();
});

describe("Web3Provider & NetworkMismatchBanner real-time Freighter switching", () => {
  it("automatically refreshes session state and clears caches when Freighter switches accounts", async () => {
    const walletChangedEvents: CustomEvent[] = [];
    const onWalletChanged = (e: Event) => walletChangedEvents.push(e as CustomEvent);
    window.addEventListener("spoovault-wallet-changed", onWalletChanged);

    render(
      <Web3Provider>
        <NetworkMismatchBanner />
        <SessionProbe />
      </Web3Provider>
    );

    await waitFor(() => {
      expect(screen.getByTestId("probe-account")).toHaveTextContent(
        "GACCOUNT_ALPHA_11111111111111111111111111111111111111"
      );
    });
    expect(screen.getByTestId("probe-revision")).toHaveTextContent("0");
    expect(screen.queryByTestId("network-mismatch-banner")).not.toBeInTheDocument();

    // Simulate real-time Freighter account switch
    const nextAccount = "GACCOUNT_BETA_222222222222222222222222222222222222222";
    emitWalletChange({ account: nextAccount });

    expect(screen.getByTestId("probe-account")).toHaveTextContent(nextAccount);
    expect(screen.getByTestId("probe-revision")).toHaveTextContent("1");
    expect(mockState.clearContract).toHaveBeenCalledTimes(1);
    expect(mockState.indexerStop).toHaveBeenCalledTimes(1);
    expect(mockState.indexerStart).toHaveBeenCalledWith(
      "https://soroban-testnet.stellar.org",
      "CTESTCONTRACT123",
      undefined
    );
    expect(mockState.toastSuccess).toHaveBeenCalledWith(
      expect.stringContaining("Switched Freighter account:")
    );
    expect(walletChangedEvents).toHaveLength(1);
    expect(walletChangedEvents[0].detail).toMatchObject({
      account: nextAccount,
      previousAccount: "GACCOUNT_ALPHA_11111111111111111111111111111111111111",
    });

    // Re-emitting the exact same account should be a no-op
    emitWalletChange({ account: nextAccount });
    expect(screen.getByTestId("probe-revision")).toHaveTextContent("1");
    expect(mockState.clearContract).toHaveBeenCalledTimes(1);

    window.removeEventListener("spoovault-wallet-changed", onWalletChanged);
  });

  it("displays NetworkMismatchBanner when Freighter switches off Testnet and auto-hides on return", async () => {
    render(
      <Web3Provider>
        <NetworkMismatchBanner />
        <SessionProbe />
      </Web3Provider>
    );

    await waitFor(() => {
      expect(screen.getByTestId("probe-connected")).toHaveTextContent("true");
    });
    expect(screen.queryByTestId("network-mismatch-banner")).not.toBeInTheDocument();

    // Switch Freighter away from Testnet to Mainnet (PUBLIC)
    emitWalletChange({ network: "PUBLIC" });

    expect(screen.getByTestId("probe-network")).toHaveTextContent("PUBLIC");
    expect(screen.getByTestId("probe-mismatch")).toHaveTextContent("true");

    const banner = screen.getByTestId("network-mismatch-banner");
    expect(banner).toBeInTheDocument();
    expect(banner).toHaveAttribute("role", "alert");
    expect(banner).toHaveTextContent(/Wrong Freighter network detected \(Mainnet \(PUBLIC\)\)/i);
    expect(banner).toHaveTextContent(/Switch your Freighter wallet back to Stellar Testnet/i);
    expect(mockState.toastError).toHaveBeenCalledWith(
      expect.stringContaining('Freighter is on network "PUBLIC"')
    );

    // Switch Freighter back to Testnet
    emitWalletChange({ network: "TESTNET" });

    expect(screen.getByTestId("probe-network")).toHaveTextContent("TESTNET");
    expect(screen.getByTestId("probe-mismatch")).toHaveTextContent("false");
    expect(screen.queryByTestId("network-mismatch-banner")).not.toBeInTheDocument();
    expect(mockState.clearContract).toHaveBeenCalled();
    expect(mockState.toastSuccess).toHaveBeenCalledWith("Switched back to Stellar Testnet");
  });

  it("allows manual re-check via the banner Check Network button", async () => {
    render(
      <Web3Provider>
        <NetworkMismatchBanner />
        <SessionProbe />
      </Web3Provider>
    );

    await waitFor(() => {
      expect(screen.getByTestId("probe-connected")).toHaveTextContent("true");
    });

    emitWalletChange({ network: "FUTURENET" });
    expect(screen.getByTestId("network-mismatch-banner")).toHaveTextContent(/Futurenet/i);

    // User clicks Check Network while still on FUTURENET
    mockState.getNetwork.mockResolvedValueOnce("FUTURENET");
    fireEvent.click(screen.getByRole("button", { name: /check network/i }));

    await waitFor(() => {
      expect(mockState.toastError).toHaveBeenCalledWith(
        expect.stringContaining('Freighter is still on "FUTURENET"')
      );
    });
    expect(screen.getByTestId("network-mismatch-banner")).toBeInTheDocument();

    // User switches Freighter to TESTNET and clicks Check Network
    mockState.getNetwork.mockResolvedValueOnce("TESTNET");
    fireEvent.click(screen.getByRole("button", { name: /check network/i }));

    await waitFor(() => {
      expect(screen.queryByTestId("network-mismatch-banner")).not.toBeInTheDocument();
    });
    expect(mockState.toastSuccess).toHaveBeenCalledWith("Connected to Stellar Testnet");
  });

  it("disconnects cleanly from the banner Disconnect button", async () => {
    render(
      <Web3Provider>
        <NetworkMismatchBanner />
        <SessionProbe />
      </Web3Provider>
    );

    await waitFor(() => {
      expect(screen.getByTestId("probe-connected")).toHaveTextContent("true");
    });

    emitWalletChange({ network: "PUBLIC" });
    expect(screen.getByTestId("network-mismatch-banner")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /disconnect/i }));

    expect(screen.getByTestId("probe-connected")).toHaveTextContent("false");
    expect(screen.getByTestId("probe-account")).toHaveTextContent("none");
    expect(screen.queryByTestId("network-mismatch-banner")).not.toBeInTheDocument();
    expect(mockState.clearStellar).toHaveBeenCalled();
  });

  it("does not display the banner when disconnected or when using Demo wallet", async () => {
    mockState.initialize.mockResolvedValue(null);

    render(
      <Web3Provider>
        <NetworkMismatchBanner />
        <SessionProbe />
      </Web3Provider>
    );

    await waitFor(() => {
      expect(screen.getByTestId("probe-connected")).toHaveTextContent("false");
    });
    expect(screen.queryByTestId("network-mismatch-banner")).not.toBeInTheDocument();

    // Connect Demo wallet
    fireEvent.click(screen.getByRole("button", { name: /connect demo/i }));
    await waitFor(() => {
      expect(screen.getByTestId("probe-account")).toHaveTextContent(
        "GDEMO_WALLET_1111111111111111111111111111111111111111"
      );
    });

    // Freighter network switch events should be ignored during Demo session
    emitWalletChange({ network: "PUBLIC" });
    expect(screen.getByTestId("probe-mismatch")).toHaveTextContent("false");
    expect(screen.queryByTestId("network-mismatch-banner")).not.toBeInTheDocument();
  });
});
