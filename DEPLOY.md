# Deploying Poise to Elysium testnet

Run everything from the repo root. You need two things only you can provide:
a throwaway **testnet wallet** (private key), and a little **testnet HYPE** for gas.

## Elysium testnet

| | |
| --- | --- |
| Chain ID | `99801` |
| RPC | `https://testnet-rpc.elysium.kinetiq.xyz` |
| Gas token | HYPE |
| Faucet | https://elysium.kinetiq.xyz/testnet-faucet |
| Bridge (HYPE from HyperEVM testnet) | https://elysium.kinetiq.xyz/testnet-bridge |
| Explorer | https://elysium.kinetiq.xyz/testnet-explorer |

## 1. Get gas

Open the faucet and send some testnet HYPE to your wallet address. If the faucet is
dry, bridge testnet HYPE from HyperEVM testnet with the bridge link.

## 2. Deploy — one command

This deploys a test USDC, the vault, mints you 10,000 test USDC, and sets a 100k cap:

```bash
export DEPLOYER_KEY=0xYOUR_TESTNET_PRIVATE_KEY
export VAULT_OPERATOR=0xYOUR_AGENT_ADDRESS   # your own address is fine while testing

forge script script/DeployTestnet.s.sol:DeployTestnet \
  --rpc-url https://testnet-rpc.elysium.kinetiq.xyz \
  --private-key $DEPLOYER_KEY --broadcast
```

The console prints the **TestUSDC** and **PoiseVault** addresses — save them.

## 3. Try the flow (optional)

Approve and deposit 100 test USDC (= `100000000` base units, 6 decimals):

```bash
export RPC=https://testnet-rpc.elysium.kinetiq.xyz
export USDC=0x...     # from step 2
export VAULT=0x...    # from step 2
export ME=0xYOUR_ADDRESS

cast send $USDC "approve(address,uint256)" $VAULT 100000000 --rpc-url $RPC --private-key $DEPLOYER_KEY
cast send $VAULT "deposit(uint256,address)" 100000000 $ME    --rpc-url $RPC --private-key $DEPLOYER_KEY
cast call $VAULT "totalAssets()(uint256)" --rpc-url $RPC
cast call $VAULT "balanceOf(address)(uint256)" $ME --rpc-url $RPC   # your pUSDC shares
```

## 4. Run the agent

Fill `agent/.env` (copy from `agent/.env.example`):

```
RPC_URL=https://testnet-rpc.elysium.kinetiq.xyz
VAULT_ADDRESS=<PoiseVault address from step 2>
OPERATOR_PRIVATE_KEY=<the operator key>
REPORT_FROM_HL=false
HL_API_URL=https://api.hyperliquid-testnet.xyz
HL_ACCOUNT_ADDRESS=<your Hyperliquid testnet account>
```

Keep `REPORT_FROM_HL=false` until the pulled USDC actually sits in `HL_ACCOUNT_ADDRESS`:
when it is `true` the agent writes that Hyperliquid account's value on-chain as the
strategy's value, so an unrelated balance there would move the share price.

Then:

```bash
cd agent && npm install && npm run once
```

The agent pulls idle USDC to the strategy, never more than the vault's `maxDeployBps`
allows (90% with `DeployTestnet`), runs the long-spot + short-perp book on Hyperliquid
(`STRATEGY_COIN`, default HYPE) and, with `REPORT_FROM_HL=true`, reports your Hyperliquid
book value on-chain.

It starts with `DRY_RUN=true`: every order and vault transaction is logged, nothing is sent.
To trade for real, create a **Hyperliquid API wallet** (testnet UI → API), put its key in
`HL_AGENT_KEY` and set `DRY_RUN=false`. See `agent/README.md` for what to check on testnet.

## Going to mainnet (HyperEVM)

Use `script/DeployMainnet.s.sol`, **not** `Deploy.s.sol`: in PoiseVault a `depositCap` of 0
means *unlimited*, and `DeployMainnet` sets a real cap, the strategy and `maxDeployBps` in the
same broadcast. It also refuses a token whose symbol is not `USDC` or that does not have 6
decimals. `TestUSDC` and `DeployTestnet` are testnet-only.

| | |
|---|---|
| Chain ID | `999` |
| RPC | `https://rpc.hyperliquid.xyz/evm` |
| Gas token | HYPE (on HyperEVM) |

Check the USDC address on Circle's page (https://developers.circle.com/stablecoins/usdc-contract-addresses,
row HyperEVM) before deploying, then:

```bash
USDC_ADDRESS=<usdc on HyperEVM> VAULT_OPERATOR=<agent address> DEPOSIT_CAP_USDC=100 \
VAULT_OWNER=<Safe address> \
forge script script/DeployMainnet.s.sol:DeployMainnet \
  --rpc-url https://rpc.hyperliquid.xyz/evm --private-key <key> --broadcast \
  --gas-estimate-multiplier 110
```

The vault deploy uses about 1.67M gas. HyperEVM's small blocks hold 2M gas, so keep the
multiplier at 110: forge's default (130) asks for about 2.2M and is refused.

`VAULT_OWNER` (optional) starts handing ownership to a Safe at the end of the same
broadcast; the script refuses an address with no contract, so a typo cannot give the vault
away. Ownership is two-step (`Ownable2Step`): the deployer stays owner until the Safe calls
`acceptOwnership()` (Safe app: New transaction → Transaction builder → the vault address →
`acceptOwnership`, signed by both owners). Vaults deployed before this change (such as
`0x371b…1Bc7`) used one-step ownership and are already owned by the Safe.

The vault rate-limits `reportStrategyAssets`: one report per `reportCooldown` (1 hour) and
at most `maxReportChangeBps` (1%) of change each. The agent waits for the cooldown and
clamps to the 1%, so a big move (or the 1 USDC fee of a new Hyperliquid account) shows up
over several hours. The owner can change both with `setReportLimits`.

### Running the agent on the HyperEVM vault

In `agent/.env`: `RPC_URL=https://rpc.hyperliquid.xyz/evm`, `VAULT_ADDRESS=<vault>`,
`HL_API_URL=https://api.hyperliquid.xyz`, `HL_TESTNET=false`, `BRIDGE=true`,
`HL_ACCOUNT_ADDRESS=<the strategy address>`, and `HL_AGENT_KEY` = an API wallet approved by
that account on app.hyperliquid.xyz. The first USDC that reaches a new Hyperliquid account
pays a 1 USDC account fee. Keep `DRY_RUN=true` for the first runs.

## Safety

- Use a fresh throwaway wallet for testnet, never your main one.
- Internal audit before any real-money deposits.
