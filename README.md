# Poise Vault

Minimal, verifiable **ERC-4626 vault** for the Poise market-neutral strategy on **Elysium**.

Users deposit USDC and receive `pUSDC` share tokens. A trading agent (the *operator*)
moves idle USDC to a delta-neutral position on **Hyperliquid**, captures funding, and
marks the strategy's value — which raises the share price over time. The strategy stays
flat to market price; the yield comes from funding, not direction.

> **v1 scope.** This contract is deliberately small. The strategy's value
> (`strategyAssets`) is currently *reported by the operator*. Trustless, on-chain
> verification of the Hyperliquid position — the "Verify" promise — is the next
> milestone and is **not** in this contract yet. The operator can only move cash through
> the deposit/withdraw plumbing and mark value; it never holds user shares or vault
> ownership.

## Contract

`src/PoiseVault.sol`

| Function | Who | What it does |
| --- | --- | --- |
| `deposit` / `mint` | anyone | put in USDC, get `pUSDC` shares |
| `withdraw` / `redeem` | anyone | burn shares, get USDC back |
| `totalAssets` | view | idle USDC in the vault **+** `strategyAssets` |
| `pullToStrategy` | operator | send idle USDC out to deploy (NAV unchanged) |
| `returnFromStrategy` | operator | bring USDC back into the vault |
| `reportStrategyAssets` | operator | mark the strategy value (moves the NAV) |
| `setOperator` / `setDepositCap` | owner | admin |

## Website

`site/` is poise.fund (served by Netlify): `index.html` is the main page, `app.html` the
mainnet deposit/withdraw app (`/app`), `testnet.html` the Sepolia demo (`/testnet`). Every
number is read live from the vault on HyperEVM and from Hyperliquid's public API. To publish,
drag the `site` folder onto the site's **Deploys** page on Netlify.

## Security

See [SECURITY-REVIEW.md](SECURITY-REVIEW.md): roles, findings, and one test per finding.

## Build & test

Requires [Foundry](https://book.getfoundry.sh/getting-started/installation).

```bash
forge install OpenZeppelin/openzeppelin-contracts foundry-rs/forge-std
forge build
forge test -vvv
```

## Deploy to Elysium testnet

```bash
forge create src/PoiseVault.sol:PoiseVault \
  --rpc-url <elysium-testnet-rpc> \
  --private-key <deployer-key> \
  --constructor-args <usdc-address> <owner-address> <operator-address>
```

Then: `setDepositCap` to a low number, deposit a little test USDC, and confirm the share
price behaves (deposit → `pullToStrategy` → `reportStrategyAssets` → `redeem`).

## Roadmap

1. **This contract** — vault + operator accounting (done).
2. **Trading agent** — opens/manages the delta-neutral position on Hyperliquid, calls
   `pullToStrategy` / `reportStrategyAssets`.
3. **On-chain Verify** — replace the reported value with the Hyperliquid position read
   directly on-chain, so NAV is provable, not declared.

## Security

Internal audit before any real-money deposits. v1 is for testnet only.

License: MIT.
