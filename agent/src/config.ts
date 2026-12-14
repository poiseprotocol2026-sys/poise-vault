import 'dotenv/config';

function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing env var ${name} (copy .env.example to .env)`);
  return v;
}

export const config = {
  rpcUrl: required('RPC_URL'),
  operatorKey: required('OPERATOR_PRIVATE_KEY'),
  vaultAddress: required('VAULT_ADDRESS'),

  // Mark the strategy on-chain from the Hyperliquid account value. Off by default:
  // only turn it on once the pulled USDC actually sits in that Hyperliquid account,
  // otherwise an unrelated HL balance would be written into the vault's NAV.
  reportFromHl: process.env.REPORT_FROM_HL === 'true',
  hlApiUrl: process.env.HL_API_URL ?? 'https://api.hyperliquid-testnet.xyz',
  hlAccount: process.env.REPORT_FROM_HL === 'true' ? required('HL_ACCOUNT_ADDRESS') : (process.env.HL_ACCOUNT_ADDRESS ?? ''),

  deployThresholdUsd: Number(process.env.DEPLOY_THRESHOLD_USD ?? '50'),
  pollSeconds: Number(process.env.POLL_SECONDS ?? '60'),
  usdcDecimals: Number(process.env.USDC_DECIMALS ?? '6'),
};
