import 'dotenv/config';

function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing env var ${name} (copy .env.example to .env)`);
  return v;
}

function num(name: string, fallback: number): number {
  const v = process.env[name];
  return v == null || v === '' ? fallback : Number(v);
}

function bool(name: string, fallback: boolean): boolean {
  const v = process.env[name];
  if (v == null || v === '') return fallback;
  return v === '1' || v.toLowerCase() === 'true';
}

export const config = {
  // --- HyperEVM / vault ---
  rpcUrl: required('RPC_URL'),
  // Operator key: marks NAV and pulls idle USDC to the fixed strategy address. It never
  // holds funds, so it is the only vault key the 24/7 server needs.
  operatorKey: required('OPERATOR_PRIVATE_KEY'),
  // Strategy (custody) key: owns the USDC on HyperEVM and the Hyperliquid account. Only
  // for the manual commands on your own computer (`npm run fund`, `npm run withdraw`).
  // Leave it OUT of the server: there the agent trades with HL_AGENT_KEY only.
  strategyKey: process.env.STRATEGY_PRIVATE_KEY ?? '',
  vaultAddress: required('VAULT_ADDRESS'),
  usdcDecimals: num('USDC_DECIMALS', 6),

  // --- Hyperliquid ---
  // Write the Hyperliquid book value on-chain as the strategy's value (NAV). Off by
  // default: turn it on only once the pulled USDC actually sits in HL_ACCOUNT_ADDRESS,
  // otherwise an unrelated Hyperliquid balance would move the vault's share price.
  reportFromHl: bool('REPORT_FROM_HL', false),
  // Move USDC automatically between the strategy address on HyperEVM and the Hyperliquid
  // account (HyperCore). Needs: vault strategy = HL_ACCOUNT_ADDRESS = the address of
  // OPERATOR_PRIVATE_KEY, and the vault on HyperEVM. Off by default.
  bridge: bool('BRIDGE', false),
  // Circle CoreDepositWallet override (default: the official one for HL_TESTNET).
  coreDepositWallet: process.env.CORE_DEPOSIT_WALLET ?? '',
  hlApiUrl: process.env.HL_API_URL ?? 'https://api.hyperliquid-testnet.xyz',
  hlTestnet: bool('HL_TESTNET', true),
  // API agent (sub-)wallet key that signs exchange actions. NEVER the owner key.
  // Only needed to actually send orders: DRY_RUN works without it.
  hlAgentKey: bool('DRY_RUN', true) ? (process.env.HL_AGENT_KEY ?? '') : required('HL_AGENT_KEY'),
  // The main Hyperliquid account that holds the funds/position. Required when the
  // signer above is an API Agent wallet (the usual, safer setup).
  hlAccount: required('HL_ACCOUNT_ADDRESS'),

  // --- Strategy ---
  // Coin to run the delta-neutral book on. Needs BOTH a perp and a spot market on
  // Hyperliquid (e.g. HYPE, BTC, ETH). Legs used: <COIN>-SPOT (long) + <COIN>-PERP (short).
  strategyCoin: process.env.STRATEGY_COIN ?? 'HYPE',
  // Deploy idle vault cash to the strategy once it passes this many USDC.
  deployThresholdUsd: num('DEPLOY_THRESHOLD_USD', 50),
  // Max price slippage tolerated on the IOC "market" fills, in basis points.
  maxSlippageBps: num('MAX_SLIPPAGE_BPS', 30),
  // Basis guard: don't open/resize the book when spot and perp prices differ by more
  // than this (bps). 100 = 1%.
  maxBasisBps: num('MAX_BASIS_BPS', 100),
  // Re-balance the two legs back to delta-neutral when their size drifts past this (bps of notional).
  rebalanceToleranceBps: num('REBALANCE_TOLERANCE_BPS', 50),
  // If the perp funding rate (per hour) drops below this, the short is unwound: you'd be
  // paying funding instead of earning it. In bps per hour. 0 = break-even, go flat below it.
  minFundingBpsPerHour: num('MIN_FUNDING_BPS_PER_HOUR', 0),
  // ...but only after it stayed below for this many ticks in a row (60 × 60 s = 1 hour),
  // so a short negative spell doesn't make the agent pay fees to close and reopen.
  // 1 = close on the first tick below (needed for `npm run once`).
  fundingConfirmTicks: Math.max(1, num('FUNDING_CONFIRM_TICKS', 60)),

  // --- Loop ---
  pollSeconds: num('POLL_SECONDS', 60),
  // Safety switch: when true the agent logs everything it would do but sends nothing:
  // no Hyperliquid orders and no vault transactions (report / pull).
  dryRun: bool('DRY_RUN', true),
};

export type Config = typeof config;
