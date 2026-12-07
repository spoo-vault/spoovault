import { StellarSDK } from '@stellar/stellar-sdk';

class Vault {
  constructor() {
    this.sdk = new StellarSDK();
  }

  async createVault() {
    // create vault logic here
  }
}

export { Vault };
