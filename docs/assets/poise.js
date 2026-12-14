/* Poise: shared config and live readers (vault on HyperEVM + book on Hyperliquid). */
(function () {
  const CONFIG = {
    chainId: 999,
    chainHex: '0x3e7',
    chainName: 'HyperEVM',
    rpc: 'https://rpc.hyperliquid.xyz/evm',
    explorer: 'https://hyperevmscan.io',
    hlApi: 'https://api.hyperliquid.xyz/info',
    vault: '0x371bDC7dF8207Ea813A1A7aa54a2e1aEe1251Bc7',
    usdc: '0xb88339CB7199b77E23DB6E890353E22632Ba630f',
    safe: '0xca66caEe541908ea1a322a8Ef72B99dA32B2d5F8',
    strategy: '0x31e94df57baA147Ddb6023061641C87A56763760',
    coin: 'HYPE',
    spotPair: '@107',
    decimals: 6,
  };

  const VAULT_ABI = [
    'function totalAssets() view returns (uint256)',
    'function totalSupply() view returns (uint256)',
    'function strategyAssets() view returns (uint256)',
    'function depositCap() view returns (uint256)',
    'function maxDeployBps() view returns (uint256)',
    'function reportCooldown() view returns (uint256)',
    'function maxReportChangeBps() view returns (uint256)',
    'function lastReportAt() view returns (uint256)',
    'function owner() view returns (address)',
    'function convertToAssets(uint256) view returns (uint256)',
    'function maxDeposit(address) view returns (uint256)',
    'function balanceOf(address) view returns (uint256)',
    'function previewDeposit(uint256) view returns (uint256)',
    'function deposit(uint256 assets, address receiver) returns (uint256)',
    'function withdraw(uint256 assets, address receiver, address owner) returns (uint256)',
    'function redeem(uint256 shares, address receiver, address owner) returns (uint256)',
  ];
  const ERC20_ABI = [
    'function balanceOf(address) view returns (uint256)',
    'function allowance(address,address) view returns (uint256)',
    'function approve(address,uint256) returns (bool)',
  ];

  const readProvider = new ethers.JsonRpcProvider(CONFIG.rpc, CONFIG.chainId, { staticNetwork: true });
  const vaultRead = new ethers.Contract(CONFIG.vault, VAULT_ABI, readProvider);
  const usdcRead = new ethers.Contract(CONFIG.usdc, ERC20_ABI, readProvider);

  const toUsd = (v) => Number(ethers.formatUnits(v, CONFIG.decimals));

  async function readVault() {
    const one = 10n ** BigInt(CONFIG.decimals);
    const [total, supply, strat, idle, cap, deployBps, cooldown, changeBps, lastReport, owner, price] =
      await Promise.all([
        vaultRead.totalAssets(),
        vaultRead.totalSupply(),
        vaultRead.strategyAssets(),
        usdcRead.balanceOf(CONFIG.vault),
        vaultRead.depositCap(),
        vaultRead.maxDeployBps(),
        vaultRead.reportCooldown(),
        vaultRead.maxReportChangeBps(),
        vaultRead.lastReportAt(),
        vaultRead.owner(),
        vaultRead.convertToAssets(one),
      ]);
    return {
      total: toUsd(total),
      supply: toUsd(supply),
      strategy: toUsd(strat),
      idle: toUsd(idle),
      idleRaw: idle,
      cap: toUsd(cap),
      deployPct: Number(deployBps) / 100,
      cooldownMin: Number(cooldown) / 60,
      changePct: Number(changeBps) / 100,
      lastReport: Number(lastReport),
      owner,
      sharePrice: toUsd(price),
    };
  }

  async function hl(body) {
    const r = await fetch(CONFIG.hlApi, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!r.ok) throw new Error(`Hyperliquid answered ${r.status}`);
    return r.json();
  }

  async function readBook() {
    const [[meta, ctxs], mids, perp, spot] = await Promise.all([
      hl({ type: 'metaAndAssetCtxs' }),
      hl({ type: 'allMids' }),
      hl({ type: 'clearinghouseState', user: CONFIG.strategy }),
      hl({ type: 'spotClearinghouseState', user: CONFIG.strategy }),
    ]);
    const i = meta.universe.findIndex((u) => u.name === CONFIG.coin);
    const fundingHourly = i >= 0 ? Number(ctxs[i].funding) : NaN;
    const pos = (perp.assetPositions || []).find((p) => p.position.coin === CONFIG.coin);
    const perpSize = pos ? Number(pos.position.szi) : 0; // negative = short
    const bal = (spot.balances || []).find((b) => b.coin === CONFIG.coin);
    const spotSize = bal ? Number(bal.total) : 0;
    return {
      fundingApr: fundingHourly * 24 * 365 * 100,
      perpMid: Number(mids[CONFIG.coin]),
      spotMid: Number(mids[CONFIG.spotPair]),
      spotLong: spotSize,
      perpShort: perpSize < 0 ? -perpSize : 0,
      perpEquity: Number(perp.marginSummary?.accountValue ?? 0),
    };
  }

  const fmt = {
    usd: (n, d = 2) =>
      Number.isFinite(n)
        ? '$' + n.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d })
        : '–',
    num: (n, d = 4) => (Number.isFinite(n) ? n.toLocaleString('en-US', { maximumFractionDigits: d }) : '–'),
    pct: (n, d = 1) => (Number.isFinite(n) ? (n > 0 ? '+' : '') + n.toFixed(d) + '%' : '–'),
    short: (a) => a.slice(0, 6) + '…' + a.slice(-4),
    ago: (ts) => {
      if (!ts) return 'never';
      const s = Math.max(0, Date.now() / 1000 - ts);
      if (s < 90) return 'just now';
      if (s < 5400) return Math.round(s / 60) + ' minutes ago';
      if (s < 129600) return Math.round(s / 3600) + ' hours ago';
      return Math.round(s / 86400) + ' days ago';
    },
  };

  /* The balance beam: left pan = spot HYPE held, right pan = perp HYPE shorted.
     The beam tilts toward the heavier side; level means the book is hedged. */
  function drawBeam(svg, book) {
    // Without a short there is no hedge to weigh: any HYPE left over is dust below the
    // $10 order minimum, so the beam rests level with both pans empty.
    const hedged = !!book && book.perpShort > 0;
    const long = hedged ? book.spotLong : 0;
    const short = hedged ? book.perpShort : 0;
    const big = Math.max(long, short);
    const delta = big > 0 ? (long - short) / big : 0; // >0: more held than shorted
    // Heavier side goes down. Positive SVG rotation lowers the right end, so negate.
    const angle = Math.max(-9, Math.min(9, -delta * 60));
    svg.querySelector('[data-beam]').style.transform = `rotate(${angle}deg)`;
    svg.querySelectorAll('[data-pan]').forEach((pan) => {
      pan.style.transform = `rotate(${-angle}deg)`;
    });
    svg.querySelector('[data-left-label]').textContent = hedged ? fmt.num(long, 2) + ' HYPE' : 'nothing';
    svg.querySelector('[data-right-label]').textContent = hedged ? '−' + fmt.num(short, 2) + ' HYPE' : 'nothing';
    svg.querySelector('[data-left-weight]').style.transform = `scaleY(${big ? Math.max(0.15, long / big) : 0})`;
    svg.querySelector('[data-right-weight]').style.transform = `scaleY(${big ? Math.max(0.15, short / big) : 0})`;
  }

  window.Poise = { CONFIG, VAULT_ABI, ERC20_ABI, readProvider, readVault, readBook, fmt, drawBeam, toUsd };
})();
