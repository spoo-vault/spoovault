import { useState } from "react";
import { FiAlertTriangle, FiRefreshCw, FiLogOut } from "react-icons/fi";
import { useWeb3 } from "../context/Web3Context";

const formatNetworkLabel = (network: string | null): string => {
  if (!network) return "Unknown Network";
  const upper = network.trim().toUpperCase();
  if (upper === "PUBLIC" || upper === "MAINNET") return "Mainnet (PUBLIC)";
  if (upper === "FUTURENET") return "Futurenet";
  if (upper === "STANDALONE") return "Standalone";
  if (upper === "TESTNET") return "Stellar Testnet";
  return network;
};

const NetworkMismatchBanner = () => {
  const {
    isNetworkMismatch,
    stellarNetwork,
    expectedStellarNetwork,
    refreshWalletSession,
    disconnect,
  } = useWeb3();
  const [isChecking, setIsChecking] = useState(false);

  if (!isNetworkMismatch) {
    return null;
  }

  const handleCheckNetwork = async () => {
    setIsChecking(true);
    try {
      await refreshWalletSession();
    } finally {
      setIsChecking(false);
    }
  };

  const expectedLabel =
    expectedStellarNetwork.toUpperCase() === "TESTNET"
      ? "Stellar Testnet"
      : expectedStellarNetwork;

  return (
    <div
      role="alert"
      aria-live="assertive"
      data-testid="network-mismatch-banner"
      className="sticky top-0 z-40 flex flex-wrap items-center justify-between gap-3 border-b border-amber-500/40 bg-amber-950/90 px-4 py-2.5 text-sm text-amber-100 backdrop-blur-md"
    >
      <div className="flex items-center gap-2.5 min-w-0">
        <FiAlertTriangle
          aria-hidden
          className="shrink-0 text-amber-400 text-base"
        />
        <p className="leading-snug">
          <span className="font-semibold text-amber-300">
            Wrong Freighter network detected ({formatNetworkLabel(stellarNetwork)}).
          </span>{" "}
          Switch your Freighter wallet back to{" "}
          <span className="font-semibold text-white">{expectedLabel}</span> to
          continue interacting with SpooVault.
        </p>
      </div>

      <div className="flex items-center gap-2 shrink-0">
        <button
          type="button"
          onClick={() => void handleCheckNetwork()}
          disabled={isChecking}
          className="inline-flex items-center gap-1.5 rounded-lg border border-amber-400/50 bg-amber-500/20 px-3 py-1.5 text-xs font-semibold text-amber-100 transition-colors hover:bg-amber-500/30 disabled:opacity-60"
        >
          <FiRefreshCw
            aria-hidden
            className={isChecking ? "animate-spin" : ""}
          />
          <span>{isChecking ? "Checking..." : "Check Network"}</span>
        </button>

        <button
          type="button"
          onClick={() => disconnect({ notify: true })}
          className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/30 bg-transparent px-2.5 py-1.5 text-xs font-medium text-amber-200 transition-colors hover:bg-amber-500/15"
        >
          <FiLogOut aria-hidden />
          <span>Disconnect</span>
        </button>
      </div>
    </div>
  );
};

export default NetworkMismatchBanner;
