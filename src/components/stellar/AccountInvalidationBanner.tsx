import { FiAlertTriangle, FiRefreshCw, FiX } from "react-icons/fi";
import { useWeb3 } from "../../context/Web3Context";
import { shortenAddress } from "../../utils/helpers";

const AccountInvalidationBanner = () => {
  const { accountInvalidation, clearAccountInvalidation, openConnectModal } = useWeb3();

  if (!accountInvalidation) {
    return null;
  }

  return (
    <div
      role="alert"
      aria-live="assertive"
      data-testid="account-invalidation-banner"
      className="sticky top-0 z-50 flex w-full flex-wrap items-center justify-center gap-3 border-b border-red-500/40 bg-red-950/95 px-4 py-2.5 text-sm text-red-100 backdrop-blur-sm"
    >
      <FiAlertTriangle aria-hidden className="h-4 w-4 shrink-0 text-red-400" />
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-center sm:text-left">
        <strong className="font-semibold text-red-50">{accountInvalidation.title}:</strong>
        <span className="text-red-200">{accountInvalidation.message}</span>
        {accountInvalidation.account && (
          <span className="rounded bg-red-900/70 px-1.5 py-0.5 font-mono text-xs text-red-200">
            {shortenAddress(accountInvalidation.account, 6)}
          </span>
        )}
      </div>
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={openConnectModal}
          className="inline-flex items-center gap-1.5 rounded-md border border-red-400/50 bg-red-500/20 px-2.5 py-1 text-xs font-medium text-red-50 transition-colors hover:bg-red-500/35"
        >
          <FiRefreshCw aria-hidden className="h-3.5 w-3.5" />
          Re-authenticate
        </button>
        <button
          type="button"
          onClick={clearAccountInvalidation}
          aria-label="Dismiss account invalidation banner"
          className="inline-flex items-center justify-center rounded-md p-1 text-red-200 transition-colors hover:bg-red-500/20 hover:text-white"
        >
          <FiX aria-hidden className="h-4 w-4" />
        </button>
      </div>
    </div>
  );
};

export default AccountInvalidationBanner;
