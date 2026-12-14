import { config } from './config.js';
import { Vault } from './vault.js';
import { HyperliquidStrategy } from './hyperliquid.js';
import { Bridge, MIN_BRIDGE_USD } from './bridge.js';

const runOnce = process.argv.includes('--once');
const SCALE = 10 ** config.usdcDecimals;

const toBase = (usd: number): bigint => BigInt(Math.max(0, Math.round(usd * SCALE)));
const fromBase = (x: bigint): number => Number(x) / SCALE;

// Consecutive ticks with funding below MIN_FUNDING_BPS_PER_HOUR.
let fundingBelowTicks = 0;

/**
 * `funds` reads the strategy's balances (always, if it could be set up); `mover` is the
 * same bridge but only when this machine may move funds (BRIDGE=true and the strategy
 * key is here). The 24/7 server has no strategy key, so it never moves money.
 */
async function tick(vault: Vault, strat: HyperliquidStrategy, funds?: Bridge, mover?: Bridge): Promise<void> {
  let s = await strat.snapshot();
  console.log(
    `[snap] mid=${s.mid} spotMid=${s.spotMid} (${strat.spotPair}) funding=${s.fundingBpsPerHour.toFixed(2)}bps/h basis=${s.basisBps.toFixed(0)}bps ` +
      `spotLong=${s.spotLong} perpShort=${s.perpShort} delta=${s.deltaCoin.toFixed(4)} nav=$${s.navUsd.toFixed(2)}`,
  );

  // 1) Keep the on-chain NAV honest: mark the strategy at its live Hyperliquid value.
  //    Only when enabled (REPORT_FROM_HL=true), i.e. once the strategy's USDC really
  //    sits in that Hyperliquid account.
  if (!config.reportFromHl) {
    console.log('[report] off (REPORT_FROM_HL is not true) — strategy kept at cost');
  } else {
    // With the bridge on, the strategy also owns USDC on its way in: still on HyperEVM
    // or in the EVM → HyperCore escrow.
    const inTransit = funds ? (await funds.evmUsdc()) + (await funds.coreSpotUsdc()).escrow : 0;
    const value = s.navUsd + inTransit;
    if (config.dryRun) {
      console.log(`[dry-run] would report strategy at $${value.toFixed(2)}`);
    } else {
      try {
        const allowed = await vault.allowedReport(toBase(value));
        if (allowed === null) {
          console.log(`[report] $${value.toFixed(2)} — waiting for the vault's report cooldown`);
        } else {
          await vault.reportStrategyAssets(allowed);
          const note = fromBase(allowed) === Number(value.toFixed(6)) ? '' : ` (limited from $${value.toFixed(2)}, the rest follows in later reports)`;
          console.log(`[report] strategy marked at $${fromBase(allowed).toFixed(2)}${note}`);
        }
      } catch (e) {
        console.warn('[report] skipped:', (e as Error).message);
      }
    }
  }

  // 2) Deploy fresh deposits once the pullable amount passes the threshold.
  //    Pullable = idle USDC, capped so the vault keeps its maxDeployBps idle buffer.
  //    With BRIDGE=true they are then moved onto Hyperliquid (step 2b).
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
        if (!mover) console.log('[deploy] NOTE: move these USDC onto Hyperliquid from your computer: npm run fund');
      } catch (e) {
        console.warn('[deploy] pull skipped:', (e as Error).message);
      }
    }
  } else {
    console.log(
      `[idle] $${idleUsd.toFixed(2)} idle, $${deployableUsd.toFixed(2)} deployable — below threshold ($${config.deployThresholdUsd})`,
    );
  }

  // 2b) Bridge: USDC sitting on the strategy address on HyperEVM → Hyperliquid spot.
  if (mover) {
    const evm = await mover.evmUsdc();
    if (evm >= MIN_BRIDGE_USD) {
      await mover.toCore(evm);
      if (!config.dryRun) s = await strat.snapshot();
    } else if (evm > 0) {
      console.log(`[bridge] $${evm.toFixed(2)} on HyperEVM, waiting for at least $${MIN_BRIDGE_USD}`);
    }
  }

  // 3) Manage the hedge.
  // Funding unknown (read failed): do nothing this tick — neither open nor close blind.
  if (!Number.isFinite(s.fundingBpsPerHour)) {
    console.log('[funding] rate unknown → holding, no orders this tick');
    return;
  }
  // Funding flips sign often for short spells. Closing costs fees on both legs (and
  // reopening costs them again), far more than a short negative spell does, so only
  // go flat once funding has stayed below the floor for FUNDING_CONFIRM_TICKS ticks
  // in a row. Meanwhile: hold, no new orders.
  if (s.fundingBpsPerHour < config.minFundingBpsPerHour) {
    fundingBelowTicks++;
    if (fundingBelowTicks < config.fundingConfirmTicks) {
      console.log(
        `[funding] ${s.fundingBpsPerHour.toFixed(2)}bps/h below min (${config.minFundingBpsPerHour}), ` +
          `${fundingBelowTicks}/${config.fundingConfirmTicks} ticks → holding, no new orders`,
      );
      return;
    }
    console.log(
      `[funding] ${s.fundingBpsPerHour.toFixed(2)}bps/h below min (${config.minFundingBpsPerHour}) for ` +
        `${fundingBelowTicks} ticks → going flat, not paying to stay in`,
    );
    await strat.closeAll();
    return;
  }
  fundingBelowTicks = 0;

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
  // Bridge: the perp short needs margin on the perp side. Top it up from spot USDC to
  // ~half the book, before the spot leg spends that USDC.
  if (mover) {
    const need = targetNotionalUsd - s.perpEquity;
    if (need >= 1 && s.spotUsdc >= 1) {
      await mover.spotPerp(Math.min(need, s.spotUsdc), true);
      if (!config.dryRun) s = await strat.snapshot();
    }
  }
  if (targetNotionalUsd > 0) {
    await strat.rebalanceTo(targetNotionalUsd);
  }
}

async function main(): Promise<void> {
  const vault = new Vault();
  const strat = new HyperliquidStrategy();
  await strat.init();
  console.log(`Poise agent → vault ${config.vaultAddress} on ${config.rpcUrl}`);
  let funds: Bridge | undefined = new Bridge(vault);
  try {
    await funds.init();
  } catch (e) {
    if (config.bridge) throw e;
    console.warn('  strategy balances not readable:', (e as Error).message);
    funds = undefined;
  }
  const mover = config.bridge && funds?.canMove ? funds : undefined;
  if (config.bridge && !mover) {
    console.log('  BRIDGE=true but no strategy key here → no automatic fund moves (use npm run fund on your computer)');
  }
  const operator = await vault.contract.operator() as string;
  console.log(`  operator key ${vault.address}${operator.toLowerCase() === vault.address.toLowerCase() ? '' : ` — NOT the vault's operator (${operator}): reports and pulls will fail`}`);
  if (funds && vault.address.toLowerCase() === funds.address.toLowerCase()) {
    console.warn('  WARNING: the operator key is also the strategy (custody) key. Give the vault a separate operator: npm run new-operator');
  }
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
      await tick(vault, strat, funds, mover);
    } catch (e) {
      console.error('tick error:', (e as Error).message);
    }
    if (!runOnce) await new Promise((r) => setTimeout(r, config.pollSeconds * 1000));
  } while (!runOnce);

  // One pass done: stop the SDK's background timers and exit, so the terminal is
  // free again (the SDK keeps an asset-map refresh interval running otherwise).
  strat.close();
  funds?.close();
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
