import { config } from './config.js';
import { Vault } from './vault.js';
import { HyperliquidStrategy } from './hyperliquid.js';

const runOnce = process.argv.includes('--once');
const SCALE = 10 ** config.usdcDecimals;

const toBase = (usd: number): bigint => BigInt(Math.max(0, Math.round(usd * SCALE)));
const fromBase = (x: bigint): number => Number(x) / SCALE;

async function tick(vault: Vault, strat: HyperliquidStrategy): Promise<void> {
  const s = await strat.snapshot();
  console.log(
    `[snap] mid=${s.mid} spotMid=${s.spotMid} (${strat.spotPair}) funding=${s.fundingBpsPerHour.toFixed(2)}bps/h basis=${s.basisBps.toFixed(0)}bps ` +
      `spotLong=${s.spotLong} perpShort=${s.perpShort} delta=${s.deltaCoin.toFixed(4)} nav=$${s.navUsd.toFixed(2)}`,
  );

  // 1) Keep the on-chain NAV honest: mark the strategy at its live Hyperliquid value.
  //    Only when enabled (REPORT_FROM_HL=true), i.e. once the strategy's USDC really
  //    sits in that Hyperliquid account.
  if (!config.reportFromHl) {
    console.log('[report] off (REPORT_FROM_HL is not true) — strategy kept at cost');
  } else if (config.dryRun) {
    console.log(`[dry-run] would report strategy at $${s.navUsd.toFixed(2)}`);
  } else {
    try {
      await vault.reportStrategyAssets(toBase(s.navUsd));
      console.log(`[report] strategy marked at $${s.navUsd.toFixed(2)}`);
    } catch (e) {
      console.warn('[report] skipped:', (e as Error).message);
    }
  }

  // 2) Deploy fresh deposits once the pullable amount passes the threshold.
  //    Pullable = idle USDC, capped so the vault keeps its maxDeployBps idle buffer.
  //    (Bridging those USDC onto Hyperliquid is the separate custody step, not automated yet.)
  const idleUsd = fromBase(await vault.idleBase());
  const deployable = await vault.deployableBase();
  const deployableUsd = fromBase(deployable);
  if (deployable > 0n && deployableUsd >= config.deployThresholdUsd) {
    if (config.dryRun) {
      console.log(`[dry-run] would pull $${deployableUsd.toFixed(2)} of $${idleUsd.toFixed(2)} idle to strategy`);
    } else {
      try {
        await vault.pullToStrategy(deployable);
        console.log(`[deploy] pulled $${deployableUsd.toFixed(2)} of $${idleUsd.toFixed(2)} idle → strategy address`);
        console.log('[deploy] NOTE: moving these USDC onto Hyperliquid is the custody/bridge step (not automated yet)');
      } catch (e) {
        console.warn('[deploy] pull skipped:', (e as Error).message);
      }
    }
  } else {
    console.log(
      `[idle] $${idleUsd.toFixed(2)} idle, $${deployableUsd.toFixed(2)} deployable — below threshold ($${config.deployThresholdUsd})`,
    );
  }

  // 3) Manage the hedge.
  // Funding unknown (read failed): do nothing this tick — neither open nor close blind.
  if (!Number.isFinite(s.fundingBpsPerHour)) {
    console.log('[funding] rate unknown → holding, no orders this tick');
    return;
  }
  if (s.fundingBpsPerHour < config.minFundingBpsPerHour) {
    console.log(
      `[funding] ${s.fundingBpsPerHour.toFixed(2)}bps/h below min (${config.minFundingBpsPerHour}) → going flat, not paying to stay in`,
    );
    await strat.closeAll();
    return;
  }

  // Conservative sizing: ~half the capital long at spot, ~half as perp margin for the
  // short (≈1x leverage → low liquidation risk). Net delta stays ≈ 0.
  // Basis guard: if the spot and perp prices are too far apart, the two legs are not
  // a real hedge (and fills would be bad). Don't open or resize; just hold.
  if (s.basisBps > config.maxBasisBps) {
    console.log(
      `[basis] spot ${s.spotMid} vs perp ${s.mid} = ${s.basisBps.toFixed(0)}bps > max ${config.maxBasisBps}bps → holding, no new orders`,
    );
    return;
  }
  const targetNotionalUsd = s.navUsd / 2;
  if (targetNotionalUsd > 0) {
    await strat.rebalanceTo(targetNotionalUsd);
  }
}

async function main(): Promise<void> {
  const vault = new Vault();
  const strat = new HyperliquidStrategy();
  await strat.init();
  console.log(`Poise agent → vault ${config.vaultAddress} on ${config.rpcUrl}`);
  console.log(
    `  book: long ${strat.spotSym} + short ${strat.perpSym} | dryRun=${config.dryRun} | testnet=${config.hlTestnet} | reportFromHl=${config.reportFromHl}`,
  );
  if (config.dryRun) {
    console.log('  DRY_RUN is ON — orders and vault transactions are logged but NOT sent. Set DRY_RUN=false to trade.');
  } else {
    // Check the signer before trading, and show it so it can be matched with the
    // API wallet authorized in the Hyperliquid UI (More → API).
    console.log(`  HL signer (API wallet): ${HyperliquidStrategy.agentAddress()} → trading for ${config.hlAccount}`);
  }

  do {
    try {
      await tick(vault, strat);
    } catch (e) {
      console.error('tick error:', (e as Error).message);
    }
    if (!runOnce) await new Promise((r) => setTimeout(r, config.pollSeconds * 1000));
  } while (!runOnce);

  // One pass done: stop the SDK's background timers and exit, so the terminal is
  // free again (the SDK keeps an asset-map refresh interval running otherwise).
  strat.close();
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
