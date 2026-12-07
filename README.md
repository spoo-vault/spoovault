<div align="center">
  <a href="https://spoovault.web.app">
    <img src="public/spoovault-logo.png" alt="SpooVault Banner" width="800" style="max-width: 100%; border-radius: 12px;" />
  </a>
  <br /><br />
  <h1>SpooVault 🔐</h1>
  <p><strong>The Next-Generation Trustless Document Custody & Dead Man's Switch Protocol on Stellar & Soroban</strong></p>
</div>
<br />
## 📖 Executive Summary
## 🌐 Live Stellar Testnet Deployment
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
