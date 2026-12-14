import { config } from './config.js';
import { Vault } from './vault.js';
import { accountValueUsd } from './hyperliquid.js';

const runOnce = process.argv.includes('--once');
const SCALE = 10 ** config.usdcDecimals;

const toBase = (usd: number): bigint => BigInt(Math.round(usd * SCALE));
const fromBase = (x: bigint): number => Number(x) / SCALE;

async function tick(vault: Vault): Promise<void> {
  // 1) Keep the on-chain NAV honest: mark the strategy at its live Hyperliquid value.
  //    Only when enabled (REPORT_FROM_HL=true), i.e. once the strategy's USDC really
  //    sits in that Hyperliquid account.
  if (config.reportFromHl) {
    try {
      const hlValue = await accountValueUsd();
      await vault.reportStrategyAssets(toBase(hlValue));
      console.log(`[report] strategy marked at $${hlValue.toFixed(2)}`);
    } catch (e) {
      console.warn('[report] skipped:', (e as Error).message);
    }
  } else {
    console.log('[report] off (REPORT_FROM_HL is not true) — strategy kept at cost');
  }

  // 2) Deploy fresh deposits once the pullable amount passes the threshold.
  //    Pullable = idle USDC, capped so the vault keeps its maxDeployBps idle buffer.
  const idleUsd = fromBase(await vault.idleBase());
  const deployable = await vault.deployableBase();
  const deployableUsd = fromBase(deployable);
  if (deployable > 0n && deployableUsd >= config.deployThresholdUsd) {
    console.log(`[deploy] $${idleUsd.toFixed(2)} idle, $${deployableUsd.toFixed(2)} within cap → pulling to strategy`);
    await vault.pullToStrategy(deployable);
    // NEXT: bridge to Hyperliquid and openShort(coin, deployableUsd) to stay delta-neutral.
    console.log('[deploy] pulled. Hedge order is manual until the exchange adapter is wired.');
  } else {
    console.log(`[idle] $${idleUsd.toFixed(2)} idle, $${deployableUsd.toFixed(2)} deployable — below threshold ($${config.deployThresholdUsd})`);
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
