import React, { useEffect, useState } from "react";
import { Chip } from "@heroui/react";
import {
  FiAlertTriangle,
  FiClock,
  FiExternalLink,
  FiLoader,
  FiRefreshCw,
  FiX,
} from "react-icons/fi";
import {
  friendbotService,
  formatCooldown,
  type FriendbotService,
  type FriendbotState,
} from "../../services/friendbot.service";

export interface FriendbotCooldownBannerProps {
  /** Override service instance (primarily for testing). */
  service?: FriendbotService;
  /** Visual layout variant: sticky top banner or inline card inside modals. */
  variant?: "banner" | "inline";
  /** Optional fallback Stellar address to fund when clicking Retry. */
  accountAddress?: string | null;
}

export const FriendbotCooldownBanner: React.FC<FriendbotCooldownBannerProps> = ({
  service = friendbotService,
  variant = "banner",
  accountAddress = null,
}) => {
  const [state, setState] = useState<FriendbotState>(() => service.getState());
  const [remainingMs, setRemainingMs] = useState<number>(() =>
    service.getRemainingCooldownMs()
  );
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);
  const [manualRetrying, setManualRetrying] = useState(false);

  useEffect(() => {
    const unsubscribe = service.subscribe((nextState) => {
      setState(nextState);
      setRemainingMs(service.getRemainingCooldownMs());
    });
    return unsubscribe;
  }, [service]);

  useEffect(() => {
    if (state.status !== "rate_limited" || !state.cooldownUntil) {
      setRemainingMs(0);
      return;
    }

    const updateRemaining = () => {
      const next = service.getRemainingCooldownMs();
      setRemainingMs(next);
      return next;
    };

    if (updateRemaining() <= 0) {
      return;
    }

    const interval = window.setInterval(() => {
      const next = updateRemaining();
      if (next <= 0) {
        window.clearInterval(interval);
      }
    }, 1000);

    return () => {
      window.clearInterval(interval);
    };
  }, [service, state.status, state.cooldownUntil]);

  const eventKey = `${state.status}:${state.cooldownUntil ?? ""}:${state.lastError ?? ""}`;
  const isVisibleStatus =
    state.status === "rate_limited" ||
    state.status === "retrying" ||
    state.status === "error" ||
    (state.status === "funding" && manualRetrying);

  if (!isVisibleStatus || dismissedKey === eventKey) {
    return null;
  }

  const targetAddress = state.address || accountAddress;
  const isCooldownActive = state.status === "rate_limited" && remainingMs > 0;
  const canRetry =
    Boolean(targetAddress) &&
    !isCooldownActive &&
    state.status !== "retrying" &&
    state.status !== "funding" &&
    !manualRetrying;

  const handleRetry = async () => {
    if (!targetAddress || !canRetry) return;
    setManualRetrying(true);
    try {
      await service.fundAccount(targetAddress);
    } finally {
      setManualRetrying(false);
    }
  };

  const containerClass =
    variant === "inline"
      ? "mt-4 rounded-2xl border border-amber-500/40 bg-amber-950/30 px-3.5 py-3 text-xs text-amber-200"
      : "sticky top-0 z-40 flex w-full flex-wrap items-center justify-center gap-3 border-b border-amber-500/30 bg-amber-950/90 px-4 py-2 text-sm text-amber-200 backdrop-blur-sm";

  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="friendbot-cooldown-banner"
      className={containerClass}
    >
      <div
        className={
          variant === "inline"
            ? "flex items-start justify-between gap-2"
            : "flex flex-wrap items-center justify-center gap-2.5"
        }
      >
        <div className="flex items-center gap-2">
          {state.status === "retrying" || state.status === "funding" ? (
            <FiLoader aria-hidden className="shrink-0 animate-spin text-amber-300" />
          ) : state.status === "rate_limited" ? (
            <FiClock aria-hidden className="shrink-0 text-amber-300" />
          ) : (
            <FiAlertTriangle aria-hidden className="shrink-0 text-amber-300" />
          )}

          <span data-testid="friendbot-status-message">
            {state.status === "rate_limited" && isCooldownActive && (
              <>
                Testnet Friendbot faucet is rate-limited.
              </>
            )}
            {state.status === "rate_limited" && !isCooldownActive && (
              <>Friendbot cooldown complete — ready to retry testnet funding.</>
            )}
            {state.status === "retrying" && (
              <>
                Friendbot busy — retrying (attempt {state.retryAttempt}/
                {state.maxRetries})…
              </>
            )}
            {state.status === "funding" && <>Funding testnet account…</>}
            {state.status === "error" && (
              <>{state.lastError || "Unable to fund testnet account via Friendbot."}</>
            )}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {isCooldownActive && (
            <Chip
              size="sm"
              variant="flat"
              color="warning"
              className="h-6 font-mono text-xs"
              data-testid="friendbot-countdown"
            >
              Retry in {formatCooldown(remainingMs)}
            </Chip>
          )}

          {canRetry && (
            <button
              type="button"
              onClick={handleRetry}
              data-testid="friendbot-retry-button"
              className="flex items-center gap-1 rounded-md border border-amber-400/40 bg-amber-500/20 px-2.5 py-1 text-xs font-medium text-amber-100 transition-colors hover:bg-amber-500/30"
            >
              <FiRefreshCw aria-hidden className="text-[11px]" />
              Retry Funding
            </button>
          )}

          <a
            href={state.fallbackUrl}
            target="_blank"
            rel="noreferrer"
            data-testid="friendbot-fallback-link"
            className="flex items-center gap-1 text-xs font-medium text-amber-300 underline decoration-amber-400/60 underline-offset-2 hover:text-amber-100"
          >
            Manual Faucet
            <FiExternalLink aria-hidden className="text-[11px]" />
          </a>

          <button
            type="button"
            onClick={() => setDismissedKey(eventKey)}
            aria-label="Dismiss Friendbot notice"
            data-testid="friendbot-dismiss-button"
            className="rounded-md p-1 text-amber-300/80 transition-colors hover:bg-amber-500/20 hover:text-amber-100"
          >
            <FiX aria-hidden size={14} />
          </button>
        </div>
      </div>
    </div>
  );
};

export default FriendbotCooldownBanner;
