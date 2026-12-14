import { config } from './config.js';
import { Vault } from './vault.js';
import { HyperliquidStrategy } from './hyperliquid.js';
import { Bridge, MIN_BRIDGE_USD } from './bridge.js';

/**
 * Put the strategy's USDC to work on Hyperliquid. Run it on your own computer (it needs
 * STRATEGY_PRIVATE_KEY), after the agent pulled USDC from the vault:
 *
 *   npm run fund
 *
 * Steps: USDC on the strategy address on HyperEVM → Hyperliquid spot, then spot → perp
 * until the perp side holds about half the book (margin for the short). The agent on
 * the server then trades it with its API wallet. DRY_RUN=true only logs.
 */
async function main(): Promise<void> {
  const vault = new Vault();
  const strat = new HyperliquidStrategy();
  await strat.init();
  const bridge = new Bridge(vault);
  await bridge.init();
  if (!bridge.canMove && !config.dryRun) {
    throw new Error('STRATEGY_PRIVATE_KEY (the strategy key) is needed here: run this on your own computer');
  }
  console.log(`Fund Hyperliquid for strategy ${bridge.address} | dryRun=${config.dryRun}`);
  try {
    const evm = await bridge.evmUsdc();
    if (evm >= MIN_BRIDGE_USD) {
      await bridge.toCore(evm);
    } else {
      console.log(`[fund] $${evm.toFixed(2)} on HyperEVM — nothing to bridge (minimum $${MIN_BRIDGE_USD})`);
    }
    const s = await strat.snapshot();
    const need = s.navUsd / 2 - s.perpEquity;
    if (need >= 1 && s.spotUsdc >= 1) {
      await bridge.spotPerp(Math.min(need, s.spotUsdc), true);
    } else {
      console.log(`[fund] perp margin $${s.perpEquity.toFixed(2)} of a $${s.navUsd.toFixed(2)} book — already balanced`);
    }
    console.log('[fund] done: the agent trades it from here');
  } finally {
    strat.close();
    bridge.close();
  }
  process.exit(0);
}

main().catch((e) => {
  console.error('fund failed:', (e as Error).message);
  process.exit(1);
});
