import { test, describe, it } from 'vitest';
import { Vault } from './Vault';

describe('Vault', () => {
  it('should create a new vault', () => {
    const vault = new Vault();
    expect(vault).toBeInstanceOf(Vault);
  });
});
