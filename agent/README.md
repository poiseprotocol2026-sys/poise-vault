# Poise Agent

The off-chain operator for the Poise vault. It runs a loop that:

1. **Reports** the strategy's live value — reads the Hyperliquid account value and
   writes it on-chain via `reportStrategyAssets`, so the vault NAV tracks reality.
2. **Deploys** fresh deposits — when idle USDC in the vault passes a threshold it
   calls `pullToStrategy`, ready to be hedged on Hyperliquid.

## What works now vs. what you wire

- ✅ **Vault side** (`src/vault.ts`) — fully working with `ethers`.
- ✅ **Reading the strategy value** (`src/hyperliquid.ts` → `accountValueUsd`) —
  works via Hyperliquid's public `info` endpoint, no signing needed.
- ⏳ **Placing the hedge** (`StrategyExchange`) — not wired yet. Opening/closing
  the short perp needs a signed Hyperliquid exchange action (an API wallet you
  generate in the Hyperliquid UI). Implement `openShort` / `closeAll` with the
  official SDK once you have testnet keys.

Until the hedge is wired, the agent keeps the NAV in sync and moves cash to the
strategy; you place the short manually on Hyperliquid.

## Run

```bash
cd agent
npm install
cp .env.example .env    # then fill in the values
npm run once            # one pass, to check it connects
npm start               # the loop
```

Never commit `.env` — it holds the operator key.

## Safety

- The operator key controls only `pullToStrategy` / `returnFromStrategy` /
  `reportStrategyAssets`. It cannot touch user shares or vault ownership.
- Start on testnet with a low deposit cap.
