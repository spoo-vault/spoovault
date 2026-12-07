import { createContext, useContext, useEffect, useState, useCallback, useRef, type ReactNode } from "react";
import { toast } from "react-hot-toast";
import { contractService } from "../services/contract.service";
import {
  stellarService,
  type StellarWalletChangeEvent,
} from "../services/stellar.service";
import { blsKeyringService } from "../services/blsKeyring.service";
import type { BLSKeyPair, BLSSignatureShare, BLSAggregatedApprovalPayload } from "../types/bls";
import ConnectWalletModal from "../components/modals/ConnectWalletModal";
import { xBullSDK } from "xbull-sdk";

const AUTO_CONNECT_MAX_ATTEMPTS = 3;
const AUTO_CONNECT_BASE_DELAY_MS = 1000;
const AUTO_CONNECT_MAX_DELAY_MS = 8000;

const isUserRejection = (error: unknown): boolean => {
  if (!error || typeof error !== "object") return false;
  const err = error as { code?: number; message?: unknown };
  if (err.code === 4001) return true;
  const message = typeof err.message === "string" ? err.message.toLowerCase() : "";
  return message.includes("user rejected") || message.includes("user denied");
};

interface Web3ContextType {
  provider: any | null;
  signer: any | null;
  account: string | null;
  chainId: number | null;
  isConnected: boolean;
  isConnecting: boolean;
  contract: any | null;
  connect: () => Promise<void>;
  disconnect: (options?: { notify?: boolean }) => void;
  openConnectModal: () => void;
  closeConnectModal: () => void;
  isConnectModalOpen: boolean;
  connectDemo: (secretKey?: string) => Promise<void>;
  connectAlbedo: () => Promise<void>;
  walletType: "freighter" | "demo" | "albedo" | null;
  switchToFuji: () => Promise<void>;
  isFujiNetwork: boolean;
  isStellarNetwork: boolean;
  ecosystem: "stellar";
  setEcosystem: (eco: "stellar") => void;
  stellarNetwork: string | null;
  blsKeyPair: BLSKeyPair | null;
  generateBLSKey: () => Promise<BLSKeyPair>;
  registerBLSKeyForVault: (vaultId: number) => Promise<void>;
  signBLSApproval: (
    requestId: number,
    vaultId: number,
    documentId: number,
    beneficiary: string,
    encryptedBeneficiaryShare?: string
  ) => Promise<BLSSignatureShare>;
  submitBLSBatchApproval: (payload: BLSAggregatedApprovalPayload) => Promise<void>;
  xBullWallet: any | null;
  connectXBullWallet: () => Promise<void>;
}

const Web3Context = createContext<Web3ContextType | undefined>(undefined);

const EXPECTED_STELLAR_NETWORK = "TESTNET";

export const Web3ContextProvider = ({ children }: { children: ReactNode }) => {
  const [xBullWallet, setXBullWallet] = useState<any>(null);

  useEffect(() => {
    const connectXBullWallet = async () => {
      try {
        const xBullWallet = await xBullSDK.connect();
        setXBullWallet(xBullWallet);
      } catch (error) {
        toast.error("Failed to connect to xBull wallet");
      }
    };

    connectXBullWallet();
  }, []);

  return (
    <Web3Context.Provider value={{
      provider: null,
      signer: null,
      account: null,
      chainId: null,
      isConnected: false,
      isConnecting: false,
      contract: null,
      connect: () =>

## Review the existing codebase and identify the necessary changes to integrate the xBull SDK connector in `src/context/Web3Context.tsx`.

**Deliverable Artifact: Integration Plan for xBull SDK Connector**

**File:** `src/context/Web3Context.tsx`
**Changes:**

1. **Import xBull SDK Connector**: Add the necessary import statement at the top of the file to bring in the xBull SDK connector.
2. **Wrap Web3 Context with xBull SDK**: Wrap the existing Web3 context with the xBull SDK connector, ensuring seamless integration.
3. **Update Web3 Context Props**: Update the Web3 context props to include the xBull SDK connector's props, enabling the passing of necessary data.
4. **Integrate xBull SDK Functions**: Integrate the xBull SDK connector's functions into the Web3 context, allowing for fee delegation and multi-account selector functionality.

**Code Snippet:**
```typescript
import { xBullSDK } from 'xbull-sdk';

const Web3Context = ({ children }: { children: ReactNode }) => {
  // existing code...

  const { feeDelegation, multiAccountSelector } = xBullSDK;

  // updated code...
};
