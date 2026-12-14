import { ethers } from 'ethers';
import { config } from './config.js';
import { poiseVaultAbi, erc20Abi } from './abi.js';

/** Thin ethers wrapper around the PoiseVault contract, signing as the operator. */
export class Vault {
  readonly provider: ethers.JsonRpcProvider;
  readonly signer: ethers.Wallet;
  readonly contract: ethers.Contract;

  constructor() {
    this.provider = new ethers.JsonRpcProvider(config.rpcUrl);
    this.signer = new ethers.Wallet(config.operatorKey, this.provider);
    this.contract = new ethers.Contract(config.vaultAddress, poiseVaultAbi, this.signer);
  }

  private async assetToken(): Promise<ethers.Contract> {
    const addr: string = await this.contract.asset();
    return new ethers.Contract(addr, erc20Abi, this.signer);
  }

  /** USDC sitting idle in the vault, not yet deployed to the strategy. */
  async idleBase(): Promise<bigint> {
    const token = await this.assetToken();
    return token.balanceOf(config.vaultAddress);
  }

  async strategyAssets(): Promise<bigint> {
    return this.contract.strategyAssets();
  }

  async totalAssets(): Promise<bigint> {
    return this.contract.totalAssets();
  }

  async pullToStrategy(amountBase: bigint): Promise<void> {
    const tx = await this.contract.pullToStrategy(amountBase);
    await tx.wait();
  }

  async returnFromStrategy(amountBase: bigint): Promise<void> {
    const tx = await this.contract.returnFromStrategy(amountBase);
    await tx.wait();
  }

  async reportStrategyAssets(valueBase: bigint): Promise<void> {
    const tx = await this.contract.reportStrategyAssets(valueBase);
    await tx.wait();
  }
}
