import { config } from './config.js';
import { Vault } from './vault.js';
import { HyperliquidStrategy } from './hyperliquid.js';
import { Bridge } from './bridge.js';

/**
 * Bring USDC back from Hyperliquid into the vault (so depositors can redeem).
 *
 *   npm run withdraw -- 50     # return $50
 *   npm run withdraw -- all    # close the book and return everything
 *
 * Steps: (all only) close spot + perp → perp margin to spot → HyperCore spot to
 * HyperEVM → approve the vault → vault.returnFromStrategy. DRY_RUN=true only logs.
 */
const SCALE = 10 ** config.usdcDecimals;
const MARGIN = 0.02; // left behind for bridge fees / rounding

async function main(): Promise<void> {
  const arg = (process.argv[2] ?? '').toLowerCase();
  const all = arg === 'all';
  const want = all ? Infinity : Number(arg);
  if (!all && !(want > 0)) throw new Error('usage: npm run withdraw -- <usd> | all');

  const vault = new Vault();
  const strat = new HyperliquidStrategy();
  await strat.init();
  const bridge = new Bridge(vault);
  await bridge.init();
  if (!bridge.canMove && !config.dryRun) {
    throw new Error('STRATEGY_PRIVATE_KEY (the strategy key) is needed here: run this on your own computer');
  }
  console.log(`Withdraw ${all ? 'everything' : `$${want}`} → vault ${config.vaultAddress} | dryRun=${config.dryRun}`);

  try {
    if (all) {
      console.log('[withdraw] closing the book first');
      await strat.closeAll();
    }

    let evm = await bridge.evmUsdc();
    const missing = want - evm;
    if (missing > 0) {
      let spot = (await bridge.coreSpotUsdc()).free;
      if (spot < missing + MARGIN) {
        // +1 cent: spotPerp rounds the amount down to whole cents.
        const fromPerp = Math.min(missing + MARGIN + 0.01 - spot, await bridge.perpWithdrawable());
        if (fromPerp >= 1) {
          await bridge.spotPerp(fromPerp, false);
          spot = config.dryRun ? spot + fromPerp : (await bridge.coreSpotUsdc()).free;
        }
      }
      const send = Math.min(missing, spot - MARGIN);
      if (send <= 0) {
        throw new Error(`nothing free on Hyperliquid to send back (spot $${spot.toFixed(2)}) — close positions first`);
      }
      await bridge.toEvm(send);
      evm = config.dryRun ? evm + send : await bridge.evmUsdc();
    }

    const back = Math.min(want, evm);
    const base = BigInt(Math.floor(back * SCALE));
    if (base <= 0n) throw new Error('no USDC on HyperEVM to return');
    if (config.dryRun) {
      console.log(`[dry-run] would approve and returnFromStrategy($${back.toFixed(2)})`);
    } else {
      await bridge.approveVault(base);
      await vault.returnFromStrategy(base);
      console.log(`[withdraw] returned $${back.toFixed(2)} to the vault`);
    }
    if (!all && back < want) console.warn(`[withdraw] only $${back.toFixed(2)} of $${want} was available`);
  } finally {
    strat.close();
    bridge.close();
  }
  process.exit(0);
}

main().catch((e) => {
  console.error('withdraw failed:', (e as Error).message);
  process.exit(1);
});
