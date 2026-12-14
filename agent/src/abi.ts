// Minimal human-readable ABI for the functions the agent uses.
export const poiseVaultAbi = [
  'function asset() view returns (address)',
  'function totalAssets() view returns (uint256)',
  'function strategyAssets() view returns (uint256)',
  'function maxDeployBps() view returns (uint256)',
  'function operator() view returns (address)',
  'function strategy() view returns (address)',
  'function setOperator(address newOperator)',
  'function pullToStrategy(uint256 amount)',
  'function returnFromStrategy(uint256 amount)',
  'function reportStrategyAssets(uint256 newStrategyAssets)',
  'function reportCooldown() view returns (uint256)',
  'function maxReportChangeBps() view returns (uint256)',
  'function lastReportAt() view returns (uint256)',
];

export const erc20Abi = [
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function decimals() view returns (uint8)',
];
