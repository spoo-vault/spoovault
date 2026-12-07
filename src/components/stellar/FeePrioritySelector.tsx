import React, { useCallback, useEffect, useState } from "react";
import { Button, Chip } from "@heroui/react";
import {
  FiActivity,
  FiAlertTriangle,
  FiClock,
  FiRefreshCw,
  FiShield,
  FiZap,
} from "react-icons/fi";
import {
  estimateAllPriorityFees,
  fetchHorizonFeeStats,
  type CongestionLevel,
  type FeeEstimate,
  type FeeEstimationOptions,
  type TransactionPriority,
} from "../../utils/stellarFee";

export interface FeePrioritySelectorProps {
  /** Currently selected transaction priority tier. */
  value: TransactionPriority;
  /** Called when the user selects a new priority tier. */
  onChange: (priority: TransactionPriority) => void;
  /**
   * Optional pre-computed estimates for all 3 priority tiers.
   * When omitted, the component automatically queries Horizon `/fee_stats`.
   */
  estimates?: Record<TransactionPriority, FeeEstimate> | null;
  /** Optional Stellar network hint (e.g. "TESTNET" | "PUBLIC"). */
  network?: string | null;
  /** Optional custom fee estimation constraints (cap, operationCount). */
  estimationOptions?: FeeEstimationOptions;
  /** Optional external refresh callback when `estimates` is controlled. */
  onRefresh?: () => void | Promise<void>;
  /** Optional loading indicator override. */
  isLoading?: boolean;
  /** Optional compact layout for inline modals / drawers. */
  compact?: boolean;
}

interface TierMeta {
  priority: TransactionPriority;
  label: string;
  subtitle: string;
  icon: React.ReactNode;
}

const PRIORITY_TIERS: TierMeta[] = [
  {
    priority: "slow",
    label: "Slow",
    subtitle: "Economy · Base-aligned",
    icon: <FiClock className="w-4 h-4" />,
  },
  {
    priority: "normal",
    label: "Normal",
    subtitle: "Balanced · Median + buffer",
    icon: <FiActivity className="w-4 h-4" />,
  },
  {
    priority: "fast",
    label: "Fast",
    subtitle: "Priority · Surge-buffered",
    icon: <FiZap className="w-4 h-4" />,
  },
];

const CONGESTION_BADGE: Record<
  CongestionLevel,
  { label: string; color: "success" | "primary" | "warning" | "danger" }
> = {
  low: { label: "Low Congestion", color: "success" },
  moderate: { label: "Moderate Load", color: "primary" },
  high: { label: "High Congestion", color: "warning" },
  surge: { label: "Surge Pricing", color: "danger" },
};

export const FeePrioritySelector: React.FC<FeePrioritySelectorProps> = ({
  value,
  onChange,
  estimates: controlledEstimates,
  network,
  estimationOptions,
  onRefresh,
  isLoading: controlledLoading,
  compact = false,
}) => {
  const [internalEstimates, setInternalEstimates] = useState<
    Record<TransactionPriority, FeeEstimate> | null
  >(null);
  const [internalLoading, setInternalLoading] = useState(false);

  const isControlled = controlledEstimates !== undefined;
  const estimates = isControlled ? controlledEstimates : internalEstimates;
  const loading = controlledLoading ?? internalLoading;

  const maxFeeCapStroops = estimationOptions?.maxFeeCapStroops;
  const operationCount = estimationOptions?.operationCount;

  const loadEstimates = useCallback(
    async (bypassCache = false) => {
      setInternalLoading(true);
      try {
        const stats = await fetchHorizonFeeStats({
          network,
          bypassCache,
        });
        setInternalEstimates(
          estimateAllPriorityFees(stats, {
            maxFeeCapStroops,
            operationCount,
          })
        );
      } finally {
        setInternalLoading(false);
      }
    },
    [network, maxFeeCapStroops, operationCount]
  );

  useEffect(() => {
    if (!isControlled) {
      void loadEstimates(false);
    }
  }, [isControlled, loadEstimates]);

  const handleRefresh = useCallback(() => {
    if (onRefresh) {
      void onRefresh();
    } else if (!isControlled) {
      void loadEstimates(true);
    }
  }, [onRefresh, isControlled, loadEstimates]);

  const activeEstimate = estimates?.[value] ?? null;
  const congestion = activeEstimate?.congestionLevel ?? "low";
  const badge = CONGESTION_BADGE[congestion];
  const capacityPercent = activeEstimate
    ? Math.round(activeEstimate.capacityUsage * 100)
    : 0;

  return (
    <div
      className={compact ? "space-y-2.5" : "space-y-4"}
      data-testid="fee-priority-selector"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Chip
            size="sm"
            variant="flat"
            color={badge.color}
            data-testid="congestion-badge"
          >
            {badge.label}
          </Chip>
          {activeEstimate && (
            <span
              className="text-xs text-gray-400"
              data-testid="capacity-usage"
            >
              Ledger {capacityPercent}% full
            </span>
          )}
        </div>

        <Button
          size="sm"
          variant="light"
          isLoading={loading}
          startContent={!loading ? <FiRefreshCw className="w-3.5 h-3.5" /> : undefined}
          onPress={handleRefresh}
          aria-label="Refresh fee stats"
          className="text-xs text-gray-300 hover:text-white min-w-0 px-2"
          data-testid="refresh-fee-stats"
        >
          Refresh
        </Button>
      </div>

      <div
        role="radiogroup"
        aria-label="Stellar transaction fee priority"
        className="grid grid-cols-1 sm:grid-cols-3 gap-2.5"
      >
        {PRIORITY_TIERS.map((tier) => {
          const estimate = estimates?.[tier.priority];
          const isSelected = value === tier.priority;

          return (
            <button
              key={tier.priority}
              type="button"
              role="radio"
              aria-checked={isSelected}
              data-testid={`priority-option-${tier.priority}`}
              onClick={() => onChange(tier.priority)}
              className={`text-left rounded-xl border p-3 transition-all focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 ${
                isSelected
                  ? "border-brand-500 bg-brand-950/40 text-white shadow-sm"
                  : "border-gray-800 bg-gray-900/60 text-gray-300 hover:border-gray-700 hover:bg-gray-900/90"
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 font-semibold text-sm">
                  <span
                    className={isSelected ? "text-brand-400" : "text-gray-400"}
                  >
                    {tier.icon}
                  </span>
                  {tier.label}
                </span>
                {estimate && (
                  <span className="text-[11px] font-mono text-gray-400">
                    {estimate.surgeMultiplier.toFixed(2)}x
                  </span>
                )}
              </div>

              <p className="text-xs text-gray-400 mt-1">{tier.subtitle}</p>

              <div className="mt-2 pt-2 border-t border-gray-800/80 flex items-baseline justify-between gap-1">
                {estimate ? (
                  <>
                    <span
                      className="text-xs font-mono font-medium text-gray-100"
                      data-testid={`priority-fee-${tier.priority}`}
                    >
                      {estimate.feeStroops.toLocaleString()} stroops
                    </span>
                    <span className="text-[11px] font-mono text-gray-400">
                      {estimate.feeXlm} XLM
                    </span>
                  </>
                ) : (
                  <span className="text-xs text-gray-500">
                    {loading ? "Estimating..." : "—"}
                  </span>
                )}
              </div>
            </button>
          );
        })}
      </div>

      {activeEstimate?.isFallback && (
        <div
          className="flex items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200"
          data-testid="fallback-fee-notice"
        >
          <FiAlertTriangle className="w-3.5 h-3.5 shrink-0" />
          <span>
            Horizon fee stats unavailable; using safe fallback fee defaults.
          </span>
        </div>
      )}

      {activeEstimate?.wasCapped && (
        <div
          className="flex items-center gap-2 rounded-lg border border-blue-500/30 bg-blue-500/10 px-3 py-2 text-xs text-blue-200"
          data-testid="capped-fee-notice"
        >
          <FiShield className="w-3.5 h-3.5 shrink-0" />
          <span>
            Fee capped at maximum limit (
            {activeEstimate.maxFeeCap.toLocaleString()} stroops).
          </span>
        </div>
      )}
    </div>
  );
};

export default FeePrioritySelector;
