// Minimal human-readable ABI for the functions the agent uses.
export const poiseVaultAbi = [
  'function asset() view returns (address)',
  'function totalAssets() view returns (uint256)',
  'function strategyAssets() view returns (uint256)',
  'function maxDeployBps() view returns (uint256)',
  'function operator() view returns (address)',
  'function pullToStrategy(uint256 amount)',
  'function returnFromStrategy(uint256 amount)',
  'function reportStrategyAssets(uint256 newStrategyAssets)',
];

export const erc20Abi = [
  'function balanceOf(address) view returns (uint256)',
  'function decimals() view returns (uint8)',
];
