# Poise trading agent

The off-chain operator for the Poise vault. It runs the market-neutral book and keeps
the vault's on-chain NAV in sync with the live position.

```
long  <COIN>-SPOT   +   short  <COIN>-PERP   (equal size)   →   net delta ≈ 0
```

You hold the asset at spot, short the same size of perp, and collect the perp **funding**
while price exposure cancels out. When funding turns negative the short is unwound, so the
vault never pays to stay in.

## What each tick does

1. **Report NAV** — with `REPORT_FROM_HL=true`, reads the live Hyperliquid value (perp
   equity + spot holdings) and writes it on-chain via `reportStrategyAssets`, so the share
   price tracks the real book. Off by default: turn it on only once the pulled USDC actually
   sits in `HL_ACCOUNT_ADDRESS`, otherwise an unrelated Hyperliquid balance moves the price.
2. **Deploy** — when the pullable USDC passes `DEPLOY_THRESHOLD_USD`, calls `pullToStrategy`
   to move it to the vault's `strategy` address. Pullable = idle USDC capped so the vault
   keeps its `maxDeployBps` buffer (90% deployable with `DeployTestnet`), so the pull never
   reverts with `ExceedsDeployCap`.
   With `BRIDGE=true` (vault on HyperEVM) the USDC on the strategy address is then sent to
   the Hyperliquid account's spot wallet (Circle's `CoreDepositWallet`), and spot USDC is
   moved to perp until the perp side holds about half the book, as margin for the short.
3. **Manage the hedge** — if funding ≥ `MIN_FUNDING_BPS_PER_HOUR`, rebalances the two legs
   back to delta-neutral (conservative: ~half capital long at spot, ~half as perp margin at
   ≈1x leverage). A spot buy is capped by the USDC in the spot wallet. If funding stays
   below the floor for `FUNDING_CONFIRM_TICKS` ticks in a row (default 60, about an hour),
   flattens the book; until then it holds. Two safety stops, which hold the book as it is
   (no orders) for that tick: the funding rate could not be read, or the spot and perp
   prices are more than `MAX_BASIS_BPS` apart (default 100 = 1%).

`DRY_RUN=true` (the default) logs every step and sends nothing: no Hyperliquid orders and no
vault transactions. It needs no `HL_AGENT_KEY`.

## Moving money: only from your own computer

These need `STRATEGY_PRIVATE_KEY` (the key of the strategy address = the Hyperliquid account),
which lives only in your local `.env`, never on the server:

```bash
npm run fund               # USDC pulled by the agent → Hyperliquid (spot, then half to perp)
npm run withdraw -- 50     # send $50 back to the vault
npm run withdraw -- all    # close the book, then send everything back
```

Perp margin → spot → HyperEVM (spotSend to the USDC system address) → `approve` →
`returnFromStrategy`. Respects `DRY_RUN`. A plain amount only uses USDC that is free; to
free more, close positions first (`all`).

## Running 24/7 on Railway

New service from this GitHub repo, **Root Directory** `agent`, **Start Command** `npm start`.
Put the values of your `.env` in the service's **Variables** (there is no `.env` file on the
server), **except `STRATEGY_PRIVATE_KEY`**: that key never goes on the server. Only one agent may run at a time: stop the local one first.

## Trust model (matches the contract)

- The server signs with an **operator key** on HyperEVM and an **API agent key** on
  Hyperliquid. Neither can withdraw user funds: on-chain, `pullToStrategy` only sends to the
  owner-set `strategy` address; on Hyperliquid, an API agent wallet can trade but not withdraw.
- The **strategy key** (it holds the money) is never on the server. An older setup where the
  operator was also the strategy is split once with `npm run new-operator` on your computer:
  it moves the old key to `STRATEGY_PRIVATE_KEY`, makes a new operator key, sends it a little
  HYPE for gas and prints the Safe transaction `setOperator(new)`.
- Keep every key out of git. They live only in your `.env` / your host's secret store.

## Setup

```bash
npm install
cp .env.example .env     # fill in the values
npm run typecheck        # tsc --noEmit
npm run once             # one tick (DRY_RUN=true by default — logs, sends nothing)
npm start                # loop every POLL_SECONDS
```

Before it can trade you (as vault **owner**) must have, once:
`setStrategy(<custody address>)` and `setMaxDeployBps(<e.g. 9000>)` on the vault, and funded
the Hyperliquid account's **spot and perp** wallets with USDC.

## ⚠️ Validate on testnet first — this is not a toy, it's not yet proven

This code is a complete, real implementation, but it has **not** been run against a live
Hyperliquid yet. Before trusting any real capital, on **testnet** with `DRY_RUN=false` and
tiny size, confirm:

- **Orders actually fill.** The usual rejects are size/price rounding vs the asset's
  `szDecimals`/tick (handled in `roundSz`/`roundPx`, but confirm per coin) and spot-vs-perp
  wallet funding. Watch the logs for `order rejected: ...`.
- **The SDK method shape.** Orders go through `hyperliquid`'s `exchange.placeOrder`; confirm
  the installed version's signature matches `src/hyperliquid.ts`.
- **NAV accounting** reflects your real book (perp equity + spot holdings valued at mid).
- **Funding sign/magnitude** — that `fundingBpsPerHour` reads the direction you expect for a
  short before you let it drive `closeAll`.

Only after a clean testnet run (orders fill, delta stays ≈ 0, NAV tracks) move to mainnet.

## Still open (next milestones)

- **Bridge custody:** with `BRIDGE=true` the strategy address is a plain wallet whose key
  sits in the agent's `.env`, and that key can move the funds on Hyperliquid. Fine for a
  small, owner-only start; before outside deposits, move custody to a contract or multisig.
- **Trustless NAV:** `reportStrategyAssets` is the agent's number in v1. Reading the position
  value directly from Hyperliquid on-chain is the end-state for the "Verify" promise.
