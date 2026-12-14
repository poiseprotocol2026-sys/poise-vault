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

  hlApiUrl: process.env.HL_API_URL ?? 'https://api.hyperliquid-testnet.xyz',
  hlAccount: required('HL_ACCOUNT_ADDRESS'),

  deployThresholdUsd: Number(process.env.DEPLOY_THRESHOLD_USD ?? '50'),
  pollSeconds: Number(process.env.POLL_SECONDS ?? '60'),
  usdcDecimals: Number(process.env.USDC_DECIMALS ?? '6'),
};
