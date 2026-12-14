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
HL_API_URL=https://api.hyperliquid-testnet.xyz
HL_ACCOUNT_ADDRESS=<your Hyperliquid testnet account>
```

Then:

```bash
cd agent && npm install && npm run once
```

The agent reads your Hyperliquid account value and reports it on-chain, and pulls idle
USDC to the strategy. Placing the actual short hedge needs a **Hyperliquid API wallet**
(create it in the Hyperliquid testnet UI) — wire it into `agent/src/hyperliquid.ts`
(`openShort` / `closeAll`).

## Going to mainnet later

Use `script/Deploy.s.sol` with a **real** USDC address (`USDC_ADDRESS`, `VAULT_OWNER`,
`VAULT_OPERATOR` env vars). `TestUSDC` and `DeployTestnet` are testnet-only.

## Safety

- Use a fresh throwaway wallet for testnet, never your main one.
- Internal audit before any real-money deposits.
