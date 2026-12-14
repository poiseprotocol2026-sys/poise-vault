import { ethers } from 'ethers';
import { Hyperliquid } from 'hyperliquid';
import { config } from './config.js';
import { erc20Abi } from './abi.js';
import type { Vault } from './vault.js';

/**
 * Moves the strategy's USDC between HyperEVM (where the vault lives) and HyperCore
 * (Hyperliquid's trading account), and between HyperCore spot and perp.
 *
 *   HyperEVM → HyperCore : Circle's CoreDepositWallet.deposit(amount, SPOT_DEX)
 *   HyperCore → HyperEVM : spotSend of USDC to the USDC system address 0x2000…0000
 *   spot ↔ perp          : usdClassTransfer
 *
 * The strategy address on HyperEVM IS the Hyperliquid account (HL_ACCOUNT_ADDRESS).
 * Hyperliquid only lets the account's own key move funds (an API wallet can trade but
 * not transfer), so moves are signed with STRATEGY_PRIVATE_KEY, never with HL_AGENT_KEY.
 *
 * Without that key the bridge is read-only: it can still read balances (for the NAV
 * report), but every move throws. That is how the 24/7 server runs: it never holds the
 * key that can move the money.
 */

/** Circle CoreDepositWallet for native USDC, per network. */
const CORE_DEPOSIT_WALLET = {
  mainnet: '0x6B9E773128f453f5c2C60935Ee2DE2CBc5390A24',
  testnet: '0x0b80659a4076e9e93c7dbe0f10675a16a3e5c206',
};
/** HyperCore system address of USDC (token index 0): a spotSend here lands on HyperEVM. */
const USDC_SYSTEM_ADDRESS = '0x2000000000000000000000000000000000000000';
/** destinationDex value that means "HyperCore spot" in CoreDepositWallet. */
const SPOT_DEX = 0xffffffff;
/** A first deposit to a new HyperCore account pays 1 USDC; deposits must clear it. */
export const MIN_BRIDGE_USD = 5;
/** Left on HyperCore spot when sending USDC back, to cover the Core → EVM bridge fee. */
const BRIDGE_FEE_MARGIN_USD = 0.01;

const coreDepositWalletAbi = [
  'function token() view returns (address)',
  'function deposit(uint256 amount, uint32 destinationDex)',
];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class Bridge {
  private usdc!: ethers.Contract;
  private cdw!: ethers.Contract;
  private usdcToken = ''; // "USDC:0x…" token id for spotSend
  private sdkInstance?: Hyperliquid;
  private readonly scale = 10 ** config.usdcDecimals;
  private wallet?: ethers.NonceManager; // strategy signer; undefined = read-only
  private strategyKey = '';
  address = ''; // the strategy address (= the Hyperliquid account)

  constructor(private readonly vault: Vault) {}

  /** True when this machine holds the strategy key and can move funds. */
  get canMove(): boolean {
    return this.wallet !== undefined;
  }

  /** Checks the setup and refuses to run on a wrong one (wrong key, wrong USDC, wrong account). */
  async init(): Promise<void> {
    const [asset, strategy] = await Promise.all([
      this.vault.contract.asset() as Promise<string>,
      this.vault.contract.strategy() as Promise<string>,
    ]);
    const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
    this.address = strategy;
    // The strategy key: STRATEGY_PRIVATE_KEY, or (older single-key setups) the operator
    // key when it is the strategy too. Otherwise read-only.
    for (const key of [config.strategyKey, config.operatorKey]) {
      if (!key) continue;
      const w = new ethers.Wallet(key, this.vault.provider);
      if (same(w.address, strategy)) {
        this.wallet = new ethers.NonceManager(w);
        this.strategyKey = key;
        break;
      }
      if (key === config.strategyKey) {
        throw new Error(`STRATEGY_PRIVATE_KEY is for ${w.address}, but the vault's strategy is ${strategy}`);
      }
    }
    if (!same(config.hlAccount, strategy)) {
      throw new Error(`HL_ACCOUNT_ADDRESS must be the vault's strategy address ${strategy}, got ${config.hlAccount}`);
    }
    const runner = this.wallet ?? this.vault.provider;
    const cdwAddr = config.coreDepositWallet || CORE_DEPOSIT_WALLET[config.hlTestnet ? 'testnet' : 'mainnet'];
    this.cdw = new ethers.Contract(cdwAddr, coreDepositWalletAbi, runner);
    const cdwToken: string = await this.cdw.token();
    if (!same(cdwToken, asset)) {
      throw new Error(`CoreDepositWallet ${cdwAddr} is for token ${cdwToken}, but the vault's asset is ${asset}`);
    }
    this.usdc = new ethers.Contract(asset, erc20Abi, runner);

    const meta = await this.info<{ tokens: { name: string; index: number; tokenId: string }[] }>({ type: 'spotMeta' });
    const t = meta.tokens.find((x) => x.index === 0 && x.name === 'USDC');
    if (!t) throw new Error('USDC (token 0) not found in Hyperliquid spotMeta');
    this.usdcToken = `${t.name}:${t.tokenId}`;
    console.log(
      `  strategy ${strategy}: ${this.canMove ? 'key on this machine (can move funds)' : 'read-only (no strategy key here)'}`,
    );
  }

  /** USDC the strategy address holds on HyperEVM (pulled from the vault, not yet bridged). */
  async evmUsdc(): Promise<number> {
    return Number(await this.usdc.balanceOf(this.address)) / this.scale;
  }

  /** USDC on HyperCore spot: free, and still in the EVM → Core escrow. */
  async coreSpotUsdc(): Promise<{ free: number; escrow: number }> {
    const s = await this.info<{
      balances: { coin: string; total: string; hold: string }[];
      evmEscrows?: { coin: string; total: string }[];
    }>({ type: 'spotClearinghouseState', user: this.address });
    const b = s.balances.find((x) => x.coin === 'USDC');
    const free = b ? Number(b.total) - Number(b.hold ?? 0) : 0;
    const escrow = (s.evmEscrows ?? []).filter((e) => e.coin === 'USDC').reduce((a, e) => a + Number(e.total), 0);
    return { free, escrow };
  }

  /** USDC that can leave the perp side now (margin not locked by open positions). */
  async perpWithdrawable(): Promise<number> {
    const s = await this.info<{ withdrawable: string }>({ type: 'clearinghouseState', user: this.address });
    return Number(s.withdrawable);
  }

  /** HyperEVM → HyperCore spot. Waits (up to ~60 s) until the USDC shows up on spot. */
  async toCore(usd: number): Promise<void> {
    const amount = BigInt(Math.floor(usd * this.scale));
    if (usd < MIN_BRIDGE_USD) {
      console.log(`[bridge] skip EVM → Core $${usd.toFixed(2)}: below the $${MIN_BRIDGE_USD} minimum`);
      return;
    }
    if (config.dryRun) {
      console.log(`[dry-run] would bridge $${usd.toFixed(2)} USDC HyperEVM → HyperCore spot`);
      return;
    }
    this.needKey('bridge HyperEVM → HyperCore');
    const before = (await this.coreSpotUsdc()).free;
    const allowance: bigint = await this.usdc.allowance(this.address, await this.cdw.getAddress());
    if (allowance < amount) await (await this.usdc.approve(await this.cdw.getAddress(), amount)).wait();
    await (await this.cdw.deposit(amount, SPOT_DEX)).wait();
    console.log(`[bridge] sent $${usd.toFixed(2)} USDC HyperEVM → HyperCore, waiting for it on spot…`);
    for (let i = 0; i < 30; i++) {
      await sleep(2000);
      const now = await this.coreSpotUsdc();
      // A new account pays 1 USDC on its first deposit, so accept a little less.
      if (now.escrow === 0 && now.free >= before + usd - 1.01) {
        console.log(`[bridge] arrived: HyperCore spot USDC $${now.free.toFixed(2)}`);
        return;
      }
    }
    console.warn('[bridge] not on HyperCore spot after 60 s yet (still in escrow?) — check again next tick');
  }

  /** HyperCore spot → HyperEVM, to the same address. Waits (up to ~60 s) for it on HyperEVM. */
  async toEvm(usd: number): Promise<void> {
    const { free } = await this.coreSpotUsdc();
    const amt = Math.min(usd, free - BRIDGE_FEE_MARGIN_USD);
    const rounded = Math.floor(amt * 1e6) / 1e6;
    if (rounded <= 0) throw new Error(`not enough USDC on HyperCore spot ($${free.toFixed(2)}) to send $${usd} back`);
    if (config.dryRun) {
      console.log(`[dry-run] would bridge $${rounded} USDC HyperCore spot → HyperEVM`);
      return;
    }
    this.needKey('bridge HyperCore → HyperEVM');
    const before = await this.evmUsdc();
    const res = await this.sdk.exchange.spotTransfer(USDC_SYSTEM_ADDRESS, this.usdcToken, rounded.toString());
    if (res?.status !== 'ok') throw new Error(`spotSend rejected: ${JSON.stringify(res)}`);
    console.log(`[bridge] sent $${rounded} USDC HyperCore → HyperEVM, waiting for it on HyperEVM…`);
    for (let i = 0; i < 30; i++) {
      await sleep(2000);
      const now = await this.evmUsdc();
      if (now >= before + rounded - 0.000001) {
        console.log(`[bridge] arrived: HyperEVM USDC $${now.toFixed(2)}`);
        return;
      }
    }
    throw new Error('USDC not on HyperEVM after 60 s — check the account before retrying');
  }

  /** Move USDC between HyperCore spot and perp (perp margin for the short). */
  async spotPerp(usd: number, toPerp: boolean): Promise<void> {
    const amt = Math.floor(usd * 100) / 100;
    if (amt < 1) return;
    const what = `$${amt} USDC ${toPerp ? 'spot → perp' : 'perp → spot'}`;
    if (config.dryRun) {
      console.log(`[dry-run] would move ${what}`);
      return;
    }
    this.needKey(`move ${what}`);
    const res = await this.sdk.exchange.transferBetweenSpotAndPerp(amt, toPerp);
    if (res?.status !== 'ok') throw new Error(`usdClassTransfer rejected: ${JSON.stringify(res)}`);
    console.log(`[bridge] moved ${what}`);
  }

  /** Signer = strategy: let the vault take `amountBase` back (needed by returnFromStrategy). */
  async approveVault(amountBase: bigint): Promise<void> {
    this.needKey('approve the vault');
    const current: bigint = await this.usdc.allowance(this.address, config.vaultAddress);
    if (current >= amountBase) return;
    await (await this.usdc.approve(config.vaultAddress, amountBase)).wait();
  }

  private needKey(action: string): void {
    if (!this.canMove) {
      throw new Error(`cannot ${action}: STRATEGY_PRIVATE_KEY is not on this machine (run it from your own computer)`);
    }
  }

  close(): void {
    this.sdkInstance?.disconnect();
  }

  /** SDK signing with the strategy (account's own) key (transfers are not allowed to API wallets). */
  private get sdk(): Hyperliquid {
    if (!this.sdkInstance) {
      this.sdkInstance = new Hyperliquid({
        privateKey: this.strategyKey,
        testnet: config.hlTestnet,
        enableWs: false,
      });
    }
    return this.sdkInstance;
  }

  private async info<T>(body: unknown): Promise<T> {
    const res = await fetch(`${config.hlApiUrl}/info`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`Hyperliquid info ${res.status}`);
    return (await res.json()) as T;
  }
}
