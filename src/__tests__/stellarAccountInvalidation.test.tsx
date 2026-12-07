// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import React from "react";
import { render, screen, waitFor, fireEvent, cleanup } from "@testing-library/react";

const VALID_STELLAR_KEY =
  "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7";
const ALT_SIGNER_KEY =
  "GB3JDWCQJCWMJ3IILWIGDTQJJC5567PGVEVXSCVIAO37OSKZUZKECIRJ";

// --- Mocks for Web3Context integration tests --------------------------------

vi.mock("react-hot-toast", () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
}));

vi.mock("../services/contract.service", () => ({
  contractService: {
    initialize: vi.fn(),
    clear: vi.fn(),
  },
}));

vi.mock("../services/stellar.service", () => ({
  stellarService: {
    initialize: vi.fn(async () => null),
    clear: vi.fn(),
    getNetwork: vi.fn(async () => "TESTNET"),
    getRpcUrl: vi.fn(() => "https://soroban-testnet.stellar.org"),
    getContractId: vi.fn(() => "CTESTCONTRACT"),
    connectWallet: vi.fn(async () => VALID_STELLAR_KEY),
    connectDemoWallet: vi.fn(async () => VALID_STELLAR_KEY),
    connectAlbedoWallet: vi.fn(async () => VALID_STELLAR_KEY),
    isMobileDevice: vi.fn(() => false),
    subscribeToWalletChanges: vi.fn(() => () => {}),
  },
}));

vi.mock("../services/sorobanEventIndexer.service", () => ({
  sorobanEventIndexer: {
    start: vi.fn(),
    stop: vi.fn(),
  },
}));

vi.mock("../services/blsKeyring.service", () => ({
  blsKeyringService: {
    getKeyForGuardian: vi.fn(async () => null),
    generateKeyForGuardian: vi.fn(),
    linkVaultToKey: vi.fn(),
    signAccessApproval: vi.fn(),
  },
}));

vi.mock("../components/modals/ConnectWalletModal", () => ({
  default: ({ isOpen, onClose }: { isOpen: boolean; onClose: () => void }) =>
    isOpen
      ? React.createElement(
          "div",
          { "data-testid": "connect-wallet-modal" },
          React.createElement("button", { onClick: onClose }, "Close Modal")
        )
      : null,
}));

import {
  validateStellarAccount,
  evaluateHorizonAccountState,
  getHorizonUrl,
  isValidStellarPublicKey,
  type HorizonAccountResponse,
} from "../services/stellarAccountValidation.service";
import { Web3Provider, useWeb3 } from "../context/Web3Context";
import AccountInvalidationBanner from "../components/stellar/AccountInvalidationBanner";
import { stellarService } from "../services/stellar.service";
import { contractService } from "../services/contract.service";
import { sorobanEventIndexer } from "../services/sorobanEventIndexer.service";

const makeJsonResponse = (status: number, body: unknown): Response =>
  ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  }) as unknown as Response;

const validAccountPayload = (publicKey = VALID_STELLAR_KEY): HorizonAccountResponse => ({
  id: publicKey,
  account_id: publicKey,
  sequence: "123456",
  thresholds: {
    low_threshold: 0,
    med_threshold: 0,
    high_threshold: 0,
  },
  signers: [
    {
      key: publicKey,
      weight: 1,
      type: "ed25519_public_key",
    },
  ],
});

const lockedZeroWeightPayload = (publicKey = VALID_STELLAR_KEY): HorizonAccountResponse => ({
  id: publicKey,
  account_id: publicKey,
  sequence: "123456",
  thresholds: {
    low_threshold: 1,
    med_threshold: 2,
    high_threshold: 2,
  },
  signers: [
    {
      key: publicKey,
      weight: 0,
      type: "ed25519_public_key",
    },
  ],
});

const SessionStatusProbe = () => {
  const { account, isConnected, accountInvalidation, isConnectModalOpen } = useWeb3();
  return (
    <div>
      <span data-testid="probe-connected">{String(isConnected)}</span>
      <span data-testid="probe-account">{account ?? "none"}</span>
      <span data-testid="probe-invalidation-code">
        {accountInvalidation?.code ?? "none"}
      </span>
      <span data-testid="probe-modal-open">{String(isConnectModalOpen)}</span>
    </div>
  );
};

describe("stellarAccountValidation.service", () => {
  it("validates Stellar public key format", () => {
    expect(isValidStellarPublicKey(VALID_STELLAR_KEY)).toBe(true);
    expect(isValidStellarPublicKey("0x1234567890abcdef1234567890abcdef12345678")).toBe(false);
    expect(isValidStellarPublicKey("")).toBe(false);
  });

  it("selects Horizon URL based on network", () => {
    expect(getHorizonUrl("TESTNET")).toBe("https://horizon-testnet.stellar.org");
    expect(getHorizonUrl("PUBLIC")).toBe("https://horizon.stellar.org");
    expect(getHorizonUrl("MAINNET")).toBe("https://horizon.stellar.org");
  });

  it("returns valid for an active funded Stellar account", async () => {
    const fetchFn = vi.fn(async () => makeJsonResponse(200, validAccountPayload()));
    const result = await validateStellarAccount(VALID_STELLAR_KEY, {
      network: "TESTNET",
      fetchFn,
    });

    expect(fetchFn).toHaveBeenCalledWith(
      `https://horizon-testnet.stellar.org/accounts/${VALID_STELLAR_KEY}`,
      expect.objectContaining({ method: "GET" })
    );
    expect(result).toEqual({ status: "valid", account: VALID_STELLAR_KEY });
  });

  it("returns valid when master_weight is 0 but alternate signers satisfy low/med thresholds", () => {
    const payload: HorizonAccountResponse = {
      id: VALID_STELLAR_KEY,
      thresholds: { low_threshold: 1, med_threshold: 2, high_threshold: 2 },
      signers: [
        { key: VALID_STELLAR_KEY, weight: 0, type: "ed25519_public_key" },
        { key: ALT_SIGNER_KEY, weight: 2, type: "ed25519_public_key" },
      ],
    };

    const result = evaluateHorizonAccountState(VALID_STELLAR_KEY, payload);
    expect(result).toEqual({ status: "valid", account: VALID_STELLAR_KEY });
  });

  it("detects 404 merged/wiped/unfunded accounts as ACCOUNT_NOT_FOUND", async () => {
    const fetchFn = vi.fn(async () =>
      makeJsonResponse(404, { type: "https://stellar.org/horizon-errors/not_found", status: 404 })
    );

    const result = await validateStellarAccount(VALID_STELLAR_KEY, {
      network: "TESTNET",
      fetchFn,
    });

    expect(result.status).toBe("invalid");
    if (result.status === "invalid") {
      expect(result.reason.code).toBe("ACCOUNT_NOT_FOUND");
      expect(result.reason.account).toBe(VALID_STELLAR_KEY);
      expect(result.reason.title).toMatch(/No Longer Exists/i);
    }
  });

  it("detects locked account when master_weight is 0 and no active signers exist", async () => {
    const fetchFn = vi.fn(async () => makeJsonResponse(200, lockedZeroWeightPayload()));

    const result = await validateStellarAccount(VALID_STELLAR_KEY, {
      network: "TESTNET",
      fetchFn,
    });

    expect(result.status).toBe("invalid");
    if (result.status === "invalid") {
      expect(result.reason.code).toBe("ACCOUNT_LOCKED");
      expect(result.reason.account).toBe(VALID_STELLAR_KEY);
    }
  });

  it("detects locked account when master_weight is 0 and remaining signers cannot meet med_threshold", () => {
    const payload: HorizonAccountResponse = {
      id: VALID_STELLAR_KEY,
      thresholds: { low_threshold: 1, med_threshold: 3, high_threshold: 3 },
      signers: [
        { key: VALID_STELLAR_KEY, weight: 0, type: "ed25519_public_key" },
        { key: ALT_SIGNER_KEY, weight: 1, type: "ed25519_public_key" },
      ],
    };

    const result = evaluateHorizonAccountState(VALID_STELLAR_KEY, payload);
    expect(result.status).toBe("invalid");
    if (result.status === "invalid") {
      expect(result.reason.code).toBe("ACCOUNT_LOCKED");
    }
  });

  it("returns unknown on transient HTTP 5xx responses without falsely marking invalid", async () => {
    const fetchFn = vi.fn(async () => makeJsonResponse(503, { status: 503 }));

    const result = await validateStellarAccount(VALID_STELLAR_KEY, {
      network: "TESTNET",
      fetchFn,
    });

    expect(result.status).toBe("unknown");
    if (result.status === "unknown") {
      expect(result.httpStatus).toBe(503);
    }
  });

  it("returns unknown on network/fetch errors without falsely marking invalid", async () => {
    const fetchFn = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    });

    const result = await validateStellarAccount(VALID_STELLAR_KEY, {
      network: "TESTNET",
      fetchFn,
    });

    expect(result.status).toBe("unknown");
    if (result.status === "unknown") {
      expect(result.error).toContain("Failed to fetch");
    }
  });
});

describe("Web3Context automatic session disconnect & AccountInvalidationBanner", () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.clearAllMocks();
    (stellarService.initialize as ReturnType<typeof vi.fn>).mockResolvedValue(VALID_STELLAR_KEY);
    (stellarService.getNetwork as ReturnType<typeof vi.fn>).mockResolvedValue("TESTNET");
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
  });

  it("keeps session connected and hides banner when restored account is valid", async () => {
    globalThis.fetch = vi.fn(async () => makeJsonResponse(200, validAccountPayload())) as typeof fetch;

    render(
      <Web3Provider>
        <AccountInvalidationBanner />
        <SessionStatusProbe />
      </Web3Provider>
    );

    await waitFor(() => {
      expect(screen.getByTestId("probe-connected").textContent).toBe("true");
    });
    expect(screen.getByTestId("probe-account").textContent).toBe(VALID_STELLAR_KEY);
    expect(screen.getByTestId("probe-invalidation-code").textContent).toBe("none");
    expect(screen.queryByTestId("account-invalidation-banner")).toBeNull();
    expect(stellarService.clear).not.toHaveBeenCalled();
  });

  it("disconnects, cleans up, and renders re-auth banner on Horizon 404 merged/wiped account", async () => {
    globalThis.fetch = vi.fn(async () => makeJsonResponse(404, { status: 404 })) as typeof fetch;

    render(
      <Web3Provider>
        <AccountInvalidationBanner />
        <SessionStatusProbe />
      </Web3Provider>
    );

    await waitFor(() => {
      expect(screen.getByTestId("account-invalidation-banner")).toBeTruthy();
    });

    expect(screen.getByTestId("probe-connected").textContent).toBe("false");
    expect(screen.getByTestId("probe-account").textContent).toBe("none");
    expect(screen.getByTestId("probe-invalidation-code").textContent).toBe("ACCOUNT_NOT_FOUND");
    expect(stellarService.clear).toHaveBeenCalledTimes(1);
    expect(sorobanEventIndexer.stop).toHaveBeenCalledTimes(1);
    expect(contractService.clear).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("alert").textContent).toMatch(/No Longer Exists/i);
  });

  it("disconnects, cleans up, and renders re-auth banner on locked account", async () => {
    globalThis.fetch = vi.fn(async () =>
      makeJsonResponse(200, lockedZeroWeightPayload())
    ) as typeof fetch;

    render(
      <Web3Provider>
        <AccountInvalidationBanner />
        <SessionStatusProbe />
      </Web3Provider>
    );

    await waitFor(() => {
      expect(screen.getByTestId("account-invalidation-banner")).toBeTruthy();
    });

    expect(screen.getByTestId("probe-connected").textContent).toBe("false");
    expect(screen.getByTestId("probe-invalidation-code").textContent).toBe("ACCOUNT_LOCKED");
    expect(stellarService.clear).toHaveBeenCalledTimes(1);
    expect(sorobanEventIndexer.stop).toHaveBeenCalledTimes(1);
    expect(contractService.clear).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("alert").textContent).toMatch(/Account Locked/i);
  });

  it("preserves active session on transient Horizon 503 error (no false disconnect)", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    globalThis.fetch = vi.fn(async () => makeJsonResponse(503, { status: 503 })) as typeof fetch;

    render(
      <Web3Provider>
        <AccountInvalidationBanner />
        <SessionStatusProbe />
      </Web3Provider>
    );

    await waitFor(() => {
      expect(screen.getByTestId("probe-connected").textContent).toBe("true");
    });

    expect(screen.getByTestId("probe-account").textContent).toBe(VALID_STELLAR_KEY);
    expect(screen.getByTestId("probe-invalidation-code").textContent).toBe("none");
    expect(screen.queryByTestId("account-invalidation-banner")).toBeNull();
    expect(stellarService.clear).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("opens connect modal on Re-authenticate click and dismisses banner on Dismiss click", async () => {
    globalThis.fetch = vi.fn(async () => makeJsonResponse(404, { status: 404 })) as typeof fetch;

    render(
      <Web3Provider>
        <AccountInvalidationBanner />
        <SessionStatusProbe />
      </Web3Provider>
    );

    await waitFor(() => {
      expect(screen.getByTestId("account-invalidation-banner")).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: /re-authenticate/i }));
    expect(screen.getByTestId("probe-modal-open").textContent).toBe("true");
    expect(screen.getByTestId("connect-wallet-modal")).toBeTruthy();

    fireEvent.click(
      screen.getByRole("button", { name: /dismiss account invalidation banner/i })
    );
    expect(screen.queryByTestId("account-invalidation-banner")).toBeNull();
    expect(screen.getByTestId("probe-invalidation-code").textContent).toBe("none");
  });
});
