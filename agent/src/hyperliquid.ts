import { config } from './config.js';

/**
 * Reads the USD account value of the Hyperliquid account that holds the strategy,
 * via the public `info` endpoint (clearinghouseState). This is the number the agent
 * writes on-chain through reportStrategyAssets, so the vault NAV tracks the real
 * position value including unrealized PnL and captured funding.
 *
 * This read path works today — no signing required.
 */
export async function accountValueUsd(): Promise<number> {
  const res = await fetch(`${config.hlApiUrl}/info`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'clearinghouseState', user: config.hlAccount }),
  });
  if (!res.ok) throw new Error(`Hyperliquid info ${res.status}`);
  const data = (await res.json()) as { marginSummary?: { accountValue?: string } };
  const v = data?.marginSummary?.accountValue;
  if (v == null) throw new Error('clearinghouseState returned no accountValue');
  return Number(v);
}

/**
 * Trading interface for the delta-neutral hedge on Hyperliquid.
 *
 * NOT WIRED YET. Placing or adjusting orders needs a signed Hyperliquid exchange
 * action (an API wallet / agent key you generate in the Hyperliquid UI). Implement
 * this with the official SDK once you have testnet keys. The read path above is
 * already enough to keep the on-chain NAV honest.
 */
export interface StrategyExchange {
  /** Open or increase a short perp so the strategy stays flat to spot price. */
  openShort(coin: string, notionalUsd: number): Promise<void>;
  /** Flatten the whole position (before returning cash to the vault). */
  closeAll(): Promise<void>;
}

export class UnwiredExchange implements StrategyExchange {
  async openShort(): Promise<void> {
    throw new Error('openShort not wired — add the Hyperliquid signer/SDK and testnet keys');
  }
  async closeAll(): Promise<void> {
    throw new Error('closeAll not wired — add the Hyperliquid signer/SDK and testnet keys');
  }
}
