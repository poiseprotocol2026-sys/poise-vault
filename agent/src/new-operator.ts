import { readFileSync, writeFileSync, copyFileSync } from 'node:fs';
import { ethers } from 'ethers';
import { config } from './config.js';
import { poiseVaultAbi } from './abi.js';

/**
 * One-time split of the keys (internal review PV-01). Run it on your own computer:
 *
 *   npm run new-operator
 *
 * Before: one key was both the vault's operator and the strategy (it holds the money).
 * After:
 *   STRATEGY_PRIVATE_KEY  = the old key, kept only in this .env (money moves: fund, withdraw)
 *   OPERATOR_PRIVATE_KEY  = a NEW key that can only mark NAV and pull to the strategy;
 *                           this is the one that goes on the server.
 *
 * It also sends the new operator a little HYPE for gas, and prints the data for the
 * Safe transaction `setOperator(new)`. It never prints a private key.
 */
const GAS_HYPE = '0.01';
const ENV = '.env';

async function main(): Promise<void> {
  const provider = new ethers.JsonRpcProvider(config.rpcUrl);
  const vault = new ethers.Contract(config.vaultAddress, poiseVaultAbi, provider);
  const [strategy, operator]: string[] = await Promise.all([vault.strategy(), vault.operator()]);
  const current = new ethers.Wallet(config.operatorKey, provider);
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

  let env = readFileSync(ENV, 'utf8');
  if (config.strategyKey || /^STRATEGY_PRIVATE_KEY=.+/m.test(env)) {
    throw new Error('STRATEGY_PRIVATE_KEY is already in .env: the keys are already split. Nothing changed.');
  }
  if (!same(current.address, strategy)) {
    throw new Error(`OPERATOR_PRIVATE_KEY is ${current.address}, not the vault's strategy ${strategy}. Nothing changed.`);
  }
  if (!/^OPERATOR_PRIVATE_KEY=.+$/m.test(env)) {
    throw new Error('OPERATOR_PRIVATE_KEY line not found in .env. Nothing changed.');
  }

  const fresh = ethers.Wallet.createRandom();
  copyFileSync(ENV, '.env.before-split');
  env = env.replace(
    /^OPERATOR_PRIVATE_KEY=(.*)$/m,
    (_m, old: string) => `STRATEGY_PRIVATE_KEY=${old}\nOPERATOR_PRIVATE_KEY=${fresh.privateKey}`,
  );
  writeFileSync(ENV, env, { mode: 0o600 });
  console.log('.env updated (old copy in .env.before-split):');
  console.log(`  STRATEGY_PRIVATE_KEY → ${current.address}  (same key as before, stays ONLY on this computer)`);
  console.log(`  OPERATOR_PRIVATE_KEY → ${fresh.address}  (NEW: this one goes on Railway)`);

  const tx = await current.sendTransaction({ to: fresh.address, value: ethers.parseEther(GAS_HYPE) });
  await tx.wait();
  console.log(`Sent ${GAS_HYPE} HYPE for gas to ${fresh.address}`);

  const data = vault.interface.encodeFunctionData('setOperator', [fresh.address]);
  console.log('\nSafe transaction (owner = Safe, 2 signatures):');
  console.log(`  To:    ${config.vaultAddress}`);
  console.log('  Value: 0');
  console.log(`  Data:  ${data}`);
  if (!same(operator, strategy)) console.log(`  (current operator on chain: ${operator})`);
}

main().catch((e) => {
  console.error('new-operator failed:', (e as Error).message);
  process.exit(1);
});
