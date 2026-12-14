import { config } from './config.js';
import { Vault } from './vault.js';
import { accountValueUsd } from './hyperliquid.js';

const runOnce = process.argv.includes('--once');
const SCALE = 10 ** config.usdcDecimals;

const toBase = (usd: number): bigint => BigInt(Math.round(usd * SCALE));
const fromBase = (x: bigint): number => Number(x) / SCALE;

async function tick(vault: Vault): Promise<void> {
  // 1) Keep the on-chain NAV honest: mark the strategy at its live Hyperliquid value.
  try {
    const hlValue = await accountValueUsd();
    await vault.reportStrategyAssets(toBase(hlValue));
    console.log(`[report] strategy marked at $${hlValue.toFixed(2)}`);
  } catch (e) {
    console.warn('[report] skipped:', (e as Error).message);
  }

  // 2) Deploy fresh deposits once idle cash passes the threshold.
  const idle = await vault.idleBase();
  const idleUsd = fromBase(idle);
  if (idleUsd >= config.deployThresholdUsd) {
    console.log(`[deploy] $${idleUsd.toFixed(2)} idle → pulling to strategy`);
    await vault.pullToStrategy(idle);
    // NEXT: bridge to Hyperliquid and openShort(coin, idleUsd) to stay delta-neutral.
    console.log('[deploy] pulled. Hedge order is manual until the exchange adapter is wired.');
  } else {
    console.log(`[idle] $${idleUsd.toFixed(2)} below threshold ($${config.deployThresholdUsd})`);
  }
}

async function main(): Promise<void> {
  const vault = new Vault();
  console.log(`Poise agent → vault ${config.vaultAddress} on ${config.rpcUrl}`);
  do {
    try {
      await tick(vault);
    } catch (e) {
      console.error('tick error:', (e as Error).message);
    }
    if (!runOnce) await new Promise((r) => setTimeout(r, config.pollSeconds * 1000));
  } while (!runOnce);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
