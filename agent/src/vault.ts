import { ethers } from 'ethers';
import { config } from './config.js';
import { poiseVaultAbi, erc20Abi } from './abi.js';

/** Thin ethers wrapper around the PoiseVault contract, signing as the operator. */
export class Vault {
  readonly provider: ethers.JsonRpcProvider;
  readonly wallet: ethers.Wallet;
  // Tracks the nonce locally: two transactions sent back to back (approve, then use)
  // would otherwise both get the same nonce from the RPC and the second is refused.
  readonly signer: ethers.NonceManager;
  readonly address: string;
  readonly contract: ethers.Contract;

  constructor() {
    this.provider = new ethers.JsonRpcProvider(config.rpcUrl);
    this.wallet = new ethers.Wallet(config.operatorKey, this.provider);
    this.signer = new ethers.NonceManager(this.wallet);
    this.address = this.wallet.address;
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

  /**
   * USDC that may be pulled right now without breaking the vault's deploy cap:
   * min(idle, totalAssets * maxDeployBps / 10_000 - strategyAssets).
   * Mirrors the check in PoiseVault.pullToStrategy, so a pull of this size never
   * reverts with ExceedsDeployCap.
   */
  async deployableBase(): Promise<bigint> {
    const [idle, total, deployed, bps] = await Promise.all([
      this.idleBase(),
      this.totalAssets(),
      this.strategyAssets(),
      this.contract.maxDeployBps() as Promise<bigint>,
    ]);
    const cap = (total * bps) / 10_000n;
    const room = cap > deployed ? cap - deployed : 0n;
    return idle < room ? idle : room;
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

  /** Signer = strategy: let the vault take `amountBase` back (needed by returnFromStrategy). */
  async approveVault(amountBase: bigint): Promise<void> {
    const token = await this.assetToken();
    const current: bigint = await token.allowance(this.address, config.vaultAddress);
    if (current >= amountBase) return;
    const tx = await token.approve(config.vaultAddress, amountBase);
    await tx.wait();
  }

  async returnFromStrategy(amountBase: bigint): Promise<void> {
    const tx = await this.contract.returnFromStrategy(amountBase);
    await tx.wait();
  }

  /**
   * What a report may write now, under the vault's report limits (one report per
   * cooldown, at most maxReportChangeBps of change): null = too soon, otherwise the
   * wanted value clamped to the allowed range. Vaults deployed before the limits
   * existed have none: the wanted value goes through as is.
   */
  async allowedReport(wantedBase: bigint): Promise<bigint | null> {
    let cooldown: bigint, maxBps: bigint, last: bigint;
    try {
      [cooldown, maxBps, last] = await Promise.all([
        this.contract.reportCooldown() as Promise<bigint>,
        this.contract.maxReportChangeBps() as Promise<bigint>,
        this.contract.lastReportAt() as Promise<bigint>,
      ]);
    } catch {
      return wantedBase; // older vault, no limits
    }
    const block = await this.provider.getBlock('latest');
    if (!block || BigInt(block.timestamp) < last + cooldown) return null;
    const current = await this.strategyAssets();
    const step = (current * maxBps) / 10_000n;
    const lo = current > step ? current - step : 0n;
    const hi = current + step;
    return wantedBase < lo ? lo : wantedBase > hi ? hi : wantedBase;
  }

  async reportStrategyAssets(valueBase: bigint): Promise<void> {
    const tx = await this.contract.reportStrategyAssets(valueBase);
    await tx.wait();
  }
}
