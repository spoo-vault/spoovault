import { FiActivity, FiClock, FiLayers, FiWifiOff } from "react-icons/fi";
import {
  useStellarNetworkHealth,
  type NetworkHealthStatus,
  type StellarNetworkHealthState,
  type UseStellarNetworkHealthOptions,
} from "../hooks/useStellarNetworkHealth";

export interface NetworkHealthTickerProps {
  /**
   * Optional pre-polled network health state (used when sharing a single poller
   * across responsive header slots). When omitted, the ticker polls internally.
   */
  health?: StellarNetworkHealthState;
  /** Optional polling configuration used when `health` is not provided. */
  pollOptions?: Omit<UseStellarNetworkHealthOptions, "enabled">;
  /** Compact layout for mobile headers. */
  compact?: boolean;
  /** Additional CSS classes for the outer container. */
  className?: string;
}

interface StatusVisuals {
  label: string;
  dotClass: string;
  ringClass: string | null;
  containerClass: string;
  badgeTextClass: string;
}

const STATUS_VISUALS: Record<NetworkHealthStatus, StatusVisuals> = {
  healthy: {
    label: "Healthy",
    dotClass: "bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.75)]",
    ringClass: "bg-emerald-400/75 animate-ping",
    containerClass:
      "border-emerald-500/25 bg-gray-900/75 hover:border-emerald-500/45",
    badgeTextClass: "text-emerald-300",
  },
  degraded: {
    label: "Degraded",
    dotClass: "bg-amber-400 shadow-[0_0_8px_rgba(251,191,36,0.75)]",
    ringClass: "bg-amber-400/75 animate-ping",
    containerClass:
      "border-amber-500/30 bg-amber-950/20 hover:border-amber-400/50",
    badgeTextClass: "text-amber-300",
  },
  offline: {
    label: "Offline",
    dotClass: "bg-red-500 shadow-[0_0_8px_rgba(239,68,68,0.7)]",
    ringClass: null,
    containerClass:
      "border-red-500/30 bg-red-950/20 hover:border-red-400/50",
    badgeTextClass: "text-red-300",
  },
};

function formatLedgerSequence(sequence: number | null): string {
  if (sequence === null) {
    return "—";
  }
  return `#${sequence.toLocaleString("en-US")}`;
}

function formatBlockTime(
  avgBlockTimeSeconds: number | null,
  status: NetworkHealthStatus,
  isLoading: boolean
): string {
  if (status === "offline") {
    return "—";
  }
  if (avgBlockTimeSeconds !== null) {
    return `${avgBlockTimeSeconds.toFixed(1)}s`;
  }
  return isLoading ? "…" : "~5.0s";
}

const NetworkHealthTicker = ({
  health,
  pollOptions,
  compact = false,
  className = "",
}: NetworkHealthTickerProps) => {
  const polledHealth = useStellarNetworkHealth({
    ...pollOptions,
    enabled: health === undefined,
  });

  const active = health ?? polledHealth;
  const visuals = STATUS_VISUALS[active.status];
  const isInitialSync = active.isLoading && active.ledgerSequence === null;

  const statusText = isInitialSync ? "Syncing…" : visuals.label;
  const ledgerText = isInitialSync
    ? "…"
    : formatLedgerSequence(active.ledgerSequence);
  const blockTimeText = formatBlockTime(
    active.avgBlockTimeSeconds,
    active.status,
    isInitialSync
  );
  const rpcLabel =
    active.status === "offline"
      ? "RPC Offline"
      : active.rpcLatencyMs !== null
      ? `RPC ${active.rpcLatencyMs}ms`
      : isInitialSync
      ? "RPC Connecting"
      : "RPC Online";

  const tooltipSummary = [
    `Stellar Testnet (${statusText})`,
    `Endpoint: ${active.rpcUrl}`,
    active.ledgerSequence !== null
      ? `Ledger: ${formatLedgerSequence(active.ledgerSequence)}`
      : null,
    active.protocolVersion !== null
      ? `Protocol: v${active.protocolVersion}`
      : null,
    `Avg Block Time: ${blockTimeText}`,
    rpcLabel,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <div
      role="status"
      aria-live="polite"
      aria-label={`Stellar Testnet network health: ${statusText}`}
      title={tooltipSummary}
      data-testid="network-health-ticker"
      data-health-status={active.status}
      className={`inline-flex items-center rounded-full border backdrop-blur-md transition-colors duration-300 ${
        compact ? "gap-2 px-2.5 py-1 text-[11px]" : "gap-3 px-3.5 py-1.5 text-xs"
      } ${visuals.containerClass} ${className}`}
    >
      {/* Animated Status Pulse */}
      <span className="inline-flex items-center gap-1.5 flex-shrink-0">
        <span className="relative flex h-2 w-2" aria-hidden="true">
          {visuals.ringClass && (
            <span
              data-testid="network-health-pulse"
              className={`absolute inline-flex h-full w-full rounded-full opacity-75 ${visuals.ringClass}`}
            />
          )}
          <span
            data-testid="network-health-dot"
            className={`relative inline-flex h-2 w-2 rounded-full ${visuals.dotClass}`}
          />
        </span>
        <span className="font-semibold text-gray-200 whitespace-nowrap">
          {compact ? "Testnet" : "Stellar Testnet"}
        </span>
        {!compact && (
          <span
            data-testid="network-health-status"
            className={`font-medium whitespace-nowrap ${visuals.badgeTextClass}`}
          >
            {statusText}
          </span>
        )}
      </span>

      <span className="h-3 w-px bg-gray-700/80 flex-shrink-0" aria-hidden="true" />

      {/* Live Ledger Sequence */}
      <span className="inline-flex items-center gap-1 font-mono tabular-nums text-gray-200 whitespace-nowrap">
        <FiLayers className="text-purple-400 text-[12px] flex-shrink-0" aria-hidden="true" />
        {!compact && <span className="text-gray-400">Ledger</span>}
        <span
          key={active.ledgerSequence ?? "none"}
          data-testid="network-health-ledger"
          className="text-white font-semibold"
        >
          {ledgerText}
        </span>
      </span>

      <span className="h-3 w-px bg-gray-700/80 flex-shrink-0" aria-hidden="true" />

      {/* Rolling Average Block Time */}
      <span className="inline-flex items-center gap-1 font-mono tabular-nums text-gray-300 whitespace-nowrap">
        <FiClock className="text-indigo-400 text-[12px] flex-shrink-0" aria-hidden="true" />
        <span data-testid="network-health-block-time">{blockTimeText}</span>
      </span>

      {/* RPC Status / Latency */}
      {!compact && (
        <>
          <span className="h-3 w-px bg-gray-700/80 flex-shrink-0" aria-hidden="true" />
          <span
            data-testid="network-health-rpc"
            className={`inline-flex items-center gap-1 font-mono tabular-nums whitespace-nowrap ${
              active.status === "offline" ? "text-red-300" : "text-gray-300"
            }`}
          >
            {active.status === "offline" ? (
              <FiWifiOff className="text-red-400 text-[12px] flex-shrink-0" aria-hidden="true" />
            ) : (
              <FiActivity className="text-emerald-400 text-[12px] flex-shrink-0" aria-hidden="true" />
            )}
            <span>{rpcLabel}</span>
          </span>
        </>
      )}
    </div>
  );
};

export default NetworkHealthTicker;
