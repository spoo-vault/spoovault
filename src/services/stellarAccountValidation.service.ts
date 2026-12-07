export type AccountInvalidationCode = "ACCOUNT_NOT_FOUND" | "ACCOUNT_LOCKED";

export interface AccountInvalidationReason {
  code: AccountInvalidationCode;
  account: string;
  title: string;
  message: string;
  detectedAt: number;
}

export interface HorizonAccountSigner {
  weight: number;
  key: string;
  type: string;
}

export interface HorizonAccountThresholds {
  low_threshold: number;
  med_threshold: number;
  high_threshold: number;
}

export interface HorizonAccountResponse {
  id?: string;
  account_id?: string;
  sequence?: string;
  thresholds?: Partial<HorizonAccountThresholds>;
  signers?: HorizonAccountSigner[];
}

export type AccountValidationResult =
  | {
      status: "valid";
      account: string;
    }
  | {
      status: "invalid";
      reason: AccountInvalidationReason;
    }
  | {
      status: "unknown";
      account: string;
      error: string;
      httpStatus?: number;
    };

export interface ValidateStellarAccountOptions {
  network?: string | null;
  horizonUrl?: string;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}

const DEFAULT_TESTNET_HORIZON_URL = "https://horizon-testnet.stellar.org";
const DEFAULT_PUBLIC_HORIZON_URL = "https://horizon.stellar.org";
const DEFAULT_TIMEOUT_MS = 8_000;
const STELLAR_PUBLIC_KEY_REGEX = /^G[A-Z2-7]{55}$/;

export const isValidStellarPublicKey = (address: string): boolean => {
  return STELLAR_PUBLIC_KEY_REGEX.test(address.trim());
};

export const getHorizonUrl = (network?: string | null): string => {
  const configured = (import.meta.env?.VITE_STELLAR_HORIZON_URL as string | undefined)?.trim();
  if (configured) {
    return configured.replace(/\/+$/, "");
  }

  const normalized = (network ?? "").trim().toUpperCase();
  if (normalized === "PUBLIC" || normalized === "MAINNET") {
    return DEFAULT_PUBLIC_HORIZON_URL;
  }

  return DEFAULT_TESTNET_HORIZON_URL;
};

/**
 * Evaluates a Horizon GET /accounts/{publicKey} payload to determine whether
 * the account is still usable or has been locked (e.g. master weight set to 0
 * with no active signers capable of satisfying low/medium thresholds).
 */
export const evaluateHorizonAccountState = (
  publicKey: string,
  data: HorizonAccountResponse
): AccountValidationResult => {
  const normalizedKey = publicKey.trim();

  if (!data || !Array.isArray(data.signers)) {
    return {
      status: "unknown",
      account: normalizedKey,
      error: "Horizon account payload missing signers array",
    };
  }

  const masterSigner = data.signers.find((signer) => signer.key === normalizedKey);
  const masterWeight =
    masterSigner && typeof masterSigner.weight === "number" ? masterSigner.weight : 0;

  const activeSigners = data.signers.filter(
    (signer) => typeof signer.weight === "number" && signer.weight > 0
  );
  const totalActiveWeight = activeSigners.reduce((sum, signer) => sum + signer.weight, 0);

  const lowThreshold =
    typeof data.thresholds?.low_threshold === "number" ? data.thresholds.low_threshold : 0;
  const medThreshold =
    typeof data.thresholds?.med_threshold === "number" ? data.thresholds.med_threshold : 0;
  const requiredThreshold = Math.max(lowThreshold, medThreshold);

  const masterLockedWithNoValidSigners =
    masterWeight === 0 &&
    (activeSigners.length === 0 || totalActiveWeight < Math.max(requiredThreshold, 1));

  const thresholdsUnreachable = totalActiveWeight < requiredThreshold;

  if (masterLockedWithNoValidSigners || thresholdsUnreachable) {
    return {
      status: "invalid",
      reason: {
        code: "ACCOUNT_LOCKED",
        account: normalizedKey,
        title: "Stellar Account Locked",
        message:
          "Your connected Stellar account has no active signers able to meet its signing thresholds (master weight is 0 or thresholds are unreachable). Your session has been disconnected for safety.",
        detectedAt: Date.now(),
      },
    };
  }

  return {
    status: "valid",
    account: normalizedKey,
  };
};

/**
 * Verifies a connected Stellar public key against Horizon (`GET /accounts/{publicKey}`).
 *
 * - Returns `{ status: "invalid", reason }` on 404 (merged/unfunded/wiped) or locked signer state.
 * - Returns `{ status: "valid" }` when the account exists and can satisfy signing thresholds.
 * - Returns `{ status: "unknown" }` on transient network errors, timeouts, or 5xx/429 responses
 *   so callers do NOT falsely disconnect healthy sessions during Horizon outages.
 */
export const validateStellarAccount = async (
  publicKey: string,
  options: ValidateStellarAccountOptions = {}
): Promise<AccountValidationResult> => {
  const normalizedKey = publicKey.trim();

  if (!isValidStellarPublicKey(normalizedKey)) {
    return {
      status: "unknown",
      account: normalizedKey,
      error: "Address is not a valid Stellar public key",
    };
  }

  const fetchImpl = options.fetchFn ?? (typeof fetch === "function" ? fetch : undefined);
  if (!fetchImpl) {
    return {
      status: "unknown",
      account: normalizedKey,
      error: "Fetch API unavailable",
    };
  }

  const baseUrl = (options.horizonUrl ?? getHorizonUrl(options.network)).replace(/\/+$/, "");
  const endpoint = `${baseUrl}/accounts/${encodeURIComponent(normalizedKey)}`;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const controller = typeof AbortController !== "undefined" ? new AbortController() : undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  if (controller && timeoutMs > 0) {
    timer = setTimeout(() => controller.abort(), timeoutMs);
  }

  try {
    const response = await fetchImpl(endpoint, {
      method: "GET",
      headers: {
        Accept: "application/json",
      },
      signal: controller?.signal,
    });

    if (response.status === 404) {
      return {
        status: "invalid",
        reason: {
          code: "ACCOUNT_NOT_FOUND",
          account: normalizedKey,
          title: "Stellar Account No Longer Exists",
          message:
            "Your connected Stellar account was not found on Horizon (it may have been merged, wiped, or never funded). Your session has been disconnected.",
          detectedAt: Date.now(),
        },
      };
    }

    if (!response.ok) {
      return {
        status: "unknown",
        account: normalizedKey,
        error: `Horizon returned HTTP ${response.status}`,
        httpStatus: response.status,
      };
    }

    const payload = (await response.json()) as HorizonAccountResponse;
    return evaluateHorizonAccountState(normalizedKey, payload);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      status: "unknown",
      account: normalizedKey,
      error: message || "Network error contacting Horizon",
    };
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
};
