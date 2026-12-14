import { ethers } from 'ethers';
import { Hyperliquid } from 'hyperliquid';
import { config } from './config.js';

/**
 * Real delta-neutral execution on Hyperliquid for the Poise strategy.
 *
 *   long  <COIN>-SPOT   +   short  <COIN>-PERP   (equal size)  →  net delta ≈ 0
 *
 * You hold the asset at spot, short the same size of perp, and collect the perp
 * funding while price exposure cancels out. When funding turns negative the short
 * is unwound so the vault never pays to stay in.
 *
 * Reads (prices, funding, positions, balances) use the public `info` endpoint
 * directly — stable and unsigned. Signed actions (orders) go through the
 * `hyperliquid` SDK, which handles EIP-712 action signing with your API agent key.
 *
 * ⚠️ MUST be validated on Hyperliquid TESTNET before mainnet. The two usual sources
 * of order rejects are (a) size/price rounding vs the asset's szDecimals/tick, and
 * (b) spot vs perp wallet funding. Both are handled here defensively, but confirm
 * on testnet with DRY_RUN=false and small size before trusting real capital.
 */

interface PerpPosition {
  coin: string;
  szi: string; // signed size: negative = short
}
interface ClearinghouseState {
  marginSummary: { accountValue: string };
  withdrawable: string;
  assetPositions: { position: PerpPosition }[];
}
interface SpotBalance {
  coin: string;
  total: string;
}
interface SpotClearinghouseState {
  balances: SpotBalance[];
}

/** Hyperliquid's minimum order value, in USD. */
const MIN_ORDER_USD = 10;

/** One entry of an order response's `statuses`. */
interface OrderStatus {
  error?: string;
  filled?: { totalSz: string; avgPx: string; oid: number };
  resting?: { oid: number };
}

export interface Snapshot {
  mid: number; // perp mid price
  spotMid: number; // mid of the <COIN>/USDC spot pair (can differ from the perp, esp. on testnet)
  fundingBpsPerHour: number; // NaN when the funding rate could not be read
  basisBps: number; // |spotMid - mid| / mid, in bps: how far apart the two books are
  spotLong: number; // coin units held at spot
  perpShort: number; // coin units shorted on perp
  deltaCoin: number; // spotLong - perpShort (target 0)
  navUsd: number; // total strategy value in USD (perp equity + spot holdings)
  spotUsdc: number; // USDC in the spot wallet (what a spot buy can spend)
  perpEquity: number; // perp account value (margin + PnL of the short)
}

export class HyperliquidStrategy {
  // Created on the first real order, so DRY_RUN needs no HL_AGENT_KEY.
  private sdkInstance?: Hyperliquid;
  readonly coin: string;
  readonly perpSym: string;
  readonly spotSym: string;
  private szDec = new Map<string, number>();
  private pxDec = new Map<string, number>();
  private usdcSpotCoin = 'USDC';
  // Key of the <COIN>/USDC spot pair in allMids / l2Book (e.g. "@1035"), set by init().
  spotPair = '';

  constructor() {
    this.coin = config.strategyCoin;
    this.perpSym = `${this.coin}-PERP`;
    this.spotSym = `${this.coin}-SPOT`;
  }

  /**
   * Address of the API agent wallet that signs orders. Throws a clear error when
   * HL_AGENT_KEY is missing or malformed (the SDK would only warn and then fail later
   * with "placeOrder is not a function").
   */
  static agentAddress(): string {
    const raw = config.hlAgentKey.trim();
    if (!raw) throw new Error('HL_AGENT_KEY is empty: it is required to send orders (DRY_RUN=false)');
    const key = raw.startsWith('0x') ? raw : `0x${raw}`;
    if (!/^0x[0-9a-fA-F]{64}$/.test(key)) {
      throw new Error(
        `HL_AGENT_KEY is not a valid private key: expected 0x + 64 hex characters, got ${key.length - 2} characters` +
          (/^0x[0-9a-fA-F]{40}$/.test(key) ? ' (that looks like an ADDRESS, not a private key)' : '') +
          '. Check for quotes, spaces or a partial copy.',
      );
    }
    return new ethers.Wallet(key).address;
  }

  /** Stop the SDK's background timers (asset-map refresh) so `--once` can exit. */
  close(): void {
    this.sdkInstance?.disconnect();
  }

  private get sdk(): Hyperliquid {
    if (!this.sdkInstance) {
      HyperliquidStrategy.agentAddress(); // fail fast with a readable reason
      this.sdkInstance = new Hyperliquid({
        privateKey: config.hlAgentKey,
        walletAddress: config.hlAccount,
        testnet: config.hlTestnet,
        enableWs: false,
      });
    }
    return this.sdkInstance;
  }

  // ------------------------------------------------------------------ reads

  private async info<T>(body: unknown): Promise<T> {
    const res = await fetch(`${config.hlApiUrl}/info`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`Hyperliquid info ${res.status}`);
    return (await res.json()) as T;
  }

  /** Load szDecimals / price decimals for the perp and spot legs from the metadata. */
  async init(): Promise<void> {
    // Perp metadata: { universe: [{ name, szDecimals }] }
    const meta = await this.info<{ universe: { name: string; szDecimals: number }[] }>({ type: 'meta' });
    const perp = meta.universe.find((u) => u.name === this.coin);
    if (perp) {
      this.szDec.set(this.perpSym, perp.szDecimals);
      this.pxDec.set(this.perpSym, Math.max(0, 6 - perp.szDecimals)); // perp: 6 - szDecimals
    }
    // Spot metadata: { tokens: [{ name, szDecimals, index }], universe: [{ name, tokens: [base, quote], index }] }
    const spot = await this.info<{
      tokens: { name: string; szDecimals: number; index: number }[];
      universe: { name: string; tokens: number[]; index: number }[];
    }>({ type: 'spotMeta' });
    const tok = spot.tokens?.find((t) => t.name === this.coin);
    if (tok) {
      this.szDec.set(this.spotSym, tok.szDecimals);
      this.pxDec.set(this.spotSym, Math.max(0, 8 - tok.szDecimals)); // spot: 8 - szDecimals
      const usdc = spot.tokens.find((t) => t.name === this.usdcSpotCoin);
      const pair = spot.universe?.find((u) => u.tokens[0] === tok.index && u.tokens[1] === usdc?.index);
      if (pair) this.spotPair = pair.name.startsWith('@') || pair.name.includes('/') ? pair.name : `@${pair.index}`;
    }
    if (!this.spotPair) console.warn(`[hl] could not find the ${this.coin}/USDC spot pair`);
    if (!this.szDec.has(this.perpSym) || !this.szDec.has(this.spotSym)) {
      console.warn(
        `[hl] could not resolve szDecimals for ${this.coin}; confirm it has both a perp and spot market on ${config.hlTestnet ? 'testnet' : 'mainnet'}.`,
      );
    }
  }

  /** Perp mid and spot-pair mid. The spot leg must be priced off its own book. */
  async midPrices(): Promise<{ mid: number; spotMid: number }> {
    const mids = await this.info<Record<string, string>>({ type: 'allMids' });
    const v = mids[this.coin] ?? mids[this.perpSym];
    if (v == null) throw new Error(`no mid price for ${this.coin}`);
    const sv = this.spotPair ? mids[this.spotPair] : undefined;
    if (sv == null) throw new Error(`no spot mid price for ${this.coin}/USDC (${this.spotPair || 'pair not found'})`);
    return { mid: Number(v), spotMid: Number(sv) };
  }

  /** Current perp funding rate, converted to basis points per hour. */
  async fundingBpsPerHour(): Promise<number> {
    const [meta, ctxs] = await this.info<[{ universe: { name: string }[] }, { funding: string }[]]>({
      type: 'metaAndAssetCtxs',
    });
    const i = meta.universe.findIndex((u) => u.name === this.coin);
    if (i < 0 || !ctxs[i]) throw new Error(`no funding ctx for ${this.coin}`);
    return Number(ctxs[i].funding) * 10_000; // decimal/hour → bps/hour
  }

  private async perpState(): Promise<ClearinghouseState> {
    return this.info<ClearinghouseState>({ type: 'clearinghouseState', user: config.hlAccount });
  }

  private async spotState(): Promise<SpotClearinghouseState> {
    return this.info<SpotClearinghouseState>({ type: 'spotClearinghouseState', user: config.hlAccount });
  }

  async snapshot(): Promise<Snapshot> {
    const [{ mid, spotMid }, fundingBpsPerHour, perp, spot] = await Promise.all([
      this.midPrices(),
      this.fundingBpsPerHour().catch((e) => {
        console.warn(`[funding] could not read funding rate: ${(e as Error).message}`);
        return NaN; // unknown — never treat a failed read as "0 = fine"
      }),
      this.perpState(),
      this.spotState(),
    ]);

    const pos = perp.assetPositions.find((p) => p.position.coin === this.coin)?.position;
    const perpSzi = pos ? Number(pos.szi) : 0;
    const perpShort = perpSzi < 0 ? -perpSzi : 0;

    const spotAsset = spot.balances.find((b) => b.coin === this.coin);
    const spotLong = spotAsset ? Number(spotAsset.total) : 0;
    const spotUsdc = Number(spot.balances.find((b) => b.coin === this.usdcSpotCoin)?.total ?? 0);

    const perpEquity = Number(perp.marginSummary.accountValue);
    const navUsd = perpEquity + spotUsdc + spotLong * spotMid;

    return {
      mid,
      spotMid,
      fundingBpsPerHour,
      basisBps: (Math.abs(spotMid - mid) / mid) * 10_000,
      spotLong,
      perpShort,
      deltaCoin: spotLong - perpShort,
      navUsd,
      spotUsdc,
      perpEquity,
    };
  }

  // ------------------------------------------------------------ order helpers

  private roundSz(sym: string, sz: number): number {
    const d = this.szDec.get(sym) ?? 2;
    const f = 10 ** d;
    // Round DOWN so we never oversize a leg; the epsilon stops float noise
    // (9.95 * 100 = 994.999…) from dropping a whole size step.
    return Math.floor(sz * f + 1e-9) / f;
  }

  private roundPx(sym: string, px: number): number {
    // Hyperliquid: max 5 significant figures, and max decimals = pxDec for the market.
    const maxDec = this.pxDec.get(sym) ?? 4;
    const sig = Number(px.toPrecision(5));
    const f = 10 ** maxDec;
    return Math.round(sig * f) / f;
  }

  /** IOC "market" order: cross the book by maxSlippageBps so it fills now. */
  private async marketOrder(
    sym: string,
    isBuy: boolean,
    sz: number,
    reduceOnly: boolean,
    refPx: number,
  ): Promise<number> {
    const size = this.roundSz(sym, sz);
    if (size <= 0) return 0;
    // Hyperliquid rejects orders worth less than $10 (reduce-only closes excepted).
    // Skip them instead of throwing, so one tiny leg can't block the rest of the tick.
    if (!reduceOnly && size * refPx < MIN_ORDER_USD) {
      console.log(
        `[hl] skip ${isBuy ? 'BUY' : 'SELL'} ${size} ${sym}: $${(size * refPx).toFixed(2)} is below the $${MIN_ORDER_USD} minimum`,
      );
      return 0;
    }
    const slip = config.maxSlippageBps / 10_000;
    const px = this.roundPx(sym, isBuy ? refPx * (1 + slip) : refPx * (1 - slip));
    const order = {
      coin: sym,
      is_buy: isBuy,
      sz: size,
      limit_px: px,
      order_type: { limit: { tif: 'Ioc' } },
      reduce_only: reduceOnly,
    };
    if (config.dryRun) {
      console.log(`[dry-run] ${isBuy ? 'BUY' : 'SELL'} ${size} ${sym} @ ${px}${reduceOnly ? ' (reduceOnly)' : ''}`);
      return size;
    }
    const res = (await (this.sdk.exchange as unknown as {
      placeOrder: (o: unknown) => Promise<{ status?: string; response?: unknown }>;
    }).placeOrder(order));
    // Whole-request failure: { status: 'err', response: '<reason>' }
    if (res?.status !== 'ok') throw new Error(`order rejected: ${JSON.stringify(res?.response ?? res)}`);
    const statuses =
      (res.response as { data?: { statuses?: OrderStatus[] } } | undefined)?.data?.statuses ?? [];
    const err = statuses.find((s) => s?.error)?.error;
    if (err) throw new Error(`order rejected: ${err}`);
    // An IOC fills what the book offers and cancels the rest: report the real fill.
    const fill = statuses.find((s) => s?.filled)?.filled;
    const filled = fill ? Number(fill.totalSz) : 0;
    const side = isBuy ? 'BUY' : 'SELL';
    if (filled + 1e-9 < size) {
      console.warn(
        `[order] ${side} ${sym}: filled ${filled} of ${size}${fill ? ` @ avg ${fill.avgPx}` : ''} (limit ${px}) — thin book, the rest is retried next tick`,
      );
    } else {
      console.log(`[order] ${side} ${filled} ${sym} @ avg ${fill?.avgPx} (limit ${px})`);
    }
    return filled;
  }

  // --------------------------------------------------------------- strategy

  /** Open/extend the book to a target USD notional per leg, keeping delta ≈ 0. */
  async rebalanceTo(targetNotionalUsd: number): Promise<void> {
    const s = await this.snapshot();
    const targetSize = targetNotionalUsd / s.mid;
    const tol = (config.rebalanceToleranceBps / 10_000) * targetSize;

    // 1) Spot leg → targetSize (buy more, or trim). A buy can only spend the USDC in
    //    the spot wallet, at the worst-case (slippage) price, or Hyperliquid rejects it.
    let spotDiff = targetSize - s.spotLong;
    if (spotDiff > 0) {
      const maxBuy = s.spotUsdc / (s.spotMid * (1 + config.maxSlippageBps / 10_000));
      if (spotDiff > maxBuy) {
        console.log(
          `[hl] spot wallet has $${s.spotUsdc.toFixed(2)} USDC: buying ${maxBuy.toFixed(4)} instead of ${spotDiff.toFixed(4)} ${this.coin}`,
        );
        spotDiff = maxBuy;
      }
    }
    let sent = 0;
    if (Math.abs(spotDiff) > tol) {
      sent = await this.marketOrder(this.spotSym, spotDiff > 0, Math.abs(spotDiff), false, s.spotMid);
    }

    // 2) Perp short → match the spot leg so net delta returns to ~0. Live: re-read the
    //    actual spot balance (an IOC can fill partly). Dry run: assume the full fill.
    let spotNow: number;
    if (sent > 0 && !config.dryRun) spotNow = (await this.snapshot()).spotLong;
    else spotNow = s.spotLong + (spotDiff > 0 ? sent : -sent);
    const perpDiff = spotNow - s.perpShort; // >0 → short more; <0 → buy back
    if (Math.abs(perpDiff) > tol) {
      if (perpDiff > 0) await this.marketOrder(this.perpSym, false, perpDiff, false, s.mid); // short more
      else await this.marketOrder(this.perpSym, true, -perpDiff, true, s.mid); // cover (reduceOnly)
    }
  }

  /** Flatten both legs completely (before returning cash to the vault). */
  async closeAll(): Promise<void> {
    const s = await this.snapshot();
    if (s.spotLong > 0) await this.marketOrder(this.spotSym, false, s.spotLong, false, s.spotMid); // sell spot
    if (s.perpShort > 0) await this.marketOrder(this.perpSym, true, s.perpShort, true, s.mid); // cover short
  }
}
