<div align="center">
  <a href="https://spoovault.web.app">
    <img src="public/spoovault-logo.png" alt="SpooVault Banner" width="800" style="max-width: 100%; border-radius: 12px;" />
  </a>
  <br /><br />
  <h1>SpooVault 🔐</h1>
  <p><strong>The Next-Generation Trustless Document Custody & Dead Man's Switch Protocol on Stellar & Soroban</strong></p>
  <br />
  ## 📖 Executive Summary
  **SpooVault** is an autonomous, decentralized Web3 document custody and inheritance protocol natively engineered on the **Stellar Network** utilizing **Soroban Smart Contracts**. It revolutionizes digital legacy preservation and sensitive document safeguarding by eliminating custodial counterparty risk, single-point-of-failure key loss, and opaque probate delays through automated on-chain Dead Man's Switch logic, Shamir's Secret Sharing (SSS) multi-guardian consensus, and zero-knowledge client-side encryption.
  By leveraging Stellar's 5-second ledger finality, fractions-of-a-cent fees, and Protocol 22 architecture, SpooVault guarantees that critical credentials, private keys, wills, and corporate governance secrets remain impenetrable while alive, yet reliably transition to designated beneficiaries if an owner's heartbeat lapses.
  ## 🌐 Live Stellar Testnet Deployment
  | Resource | Value / Direct Link |
  | :--- | :--- |
  | **Network** | Stellar Testnet (Protocol 22) |
  | **Contract ID** | [`CCYKK34DEO2BJABJQ7DW5MZ6PYFC7MRJYTZL2QPKBFCXHR4P347EUFZL`](https://stellar.expert/explorer/testnet/contract/CCYKK34DEO2BJABJQ7DW5MZ6PYFC7MRJYTZL2QPKBFCXHR4P347EUFZL) |
  | **Stellar Expert Explorer** | [View Live Contract on Stellar Expert](https://stellar.expert/explorer/testnet/contract/CCYKK34DEO2BJABJQ7DW5MZ6PYFC7MRJYTZL2QPKBFCXHR4P347EUFZL) |
  | **Public Docs Portal** | [https://spoovault.web.app/docs](https://spoovault.web.app/docs) |
  | **Production Web App** | [https://spoovault.web.app](https://spoovault.web.app) |
  ## 🏗️ System Architecture
  ```mermaid
  graph TD
    A["Vault Creator / Owner"] -->|1. Client-Side ECIES AES-GCM Encrypt| B["Pinata IPFS Decentralized Storage"]
    A -->|2. Deploy Vault & Timeout on Stellar| C["Soroban Dead Man's Switch Contract"]
    D["Authorized Automation Keeper"] -.->|3. Relay Heartbeat prove_life| C
    A -->|4. Split Decryption Key via SSS| E["(k, n) Trusted Guardians"]
    C -->|5. Heartbeat Lapses / Inactivity Expiration| F["Emergency Release Mode"]
    E -->|6. Threshold Shard Approval| C
    C -->|7. Access Pass Verification & Decryption| G["Beneficiary Inheritance Portal"]
