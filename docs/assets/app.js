/* Poise app page: live vault view + deposit / withdraw with an injected wallet (Rabby, MetaMask). */
(function () {
  const { CONFIG, VAULT_ABI, ERC20_ABI, fmt, toUsd } = Poise;
  const $ = (id) => document.getElementById(id);
  const D = CONFIG.decimals;

  const state = { mode: 'dep', account: null, signer: null, vault: null, book: null, me: null, busy: false };

  // ---------------------------------------------------------------- reads
  async function refreshVault() {
    const [v, b] = await Promise.allSettled([Poise.readVault(), Poise.readBook()]);
    if (v.status === 'fulfilled') state.vault = v.value;
    if (b.status === 'fulfilled') state.book = b.value;
    renderVault(v.status === 'fulfilled', b.status === 'fulfilled');
  }

  async function refreshMe() {
    if (!state.account) return;
    const vault = new ethers.Contract(CONFIG.vault, VAULT_ABI, Poise.readProvider);
    const usdc = new ethers.Contract(CONFIG.usdc, ERC20_ABI, Poise.readProvider);
    const [bal, shares, maxDep] = await Promise.all([
      usdc.balanceOf(state.account),
      vault.balanceOf(state.account),
      vault.maxDeposit(state.account),
    ]);
    const assets = shares > 0n ? await vault.convertToAssets(shares) : 0n;
    state.me = { bal, shares, assets, maxDep };
    $('mine').hidden = false;
    $('my-usdc').textContent = fmt.usd(toUsd(bal));
    $('my-shares').textContent = fmt.num(toUsd(shares), 4);
    $('my-value').textContent = fmt.usd(toUsd(assets));
    updateForm();
  }

  function renderVault(okVault, okBook) {
    const v = state.vault;
    const b = state.book;
    if (v) {
      const room = Math.max(0, v.cap - v.total);
      const scale = Math.max(v.cap, v.total) || 1;
      $('bar-s').style.width = (v.strategy / scale) * 100 + '%';
      $('bar-i').style.width = (v.idle / scale) * 100 + '%';
      $('bar-label').setAttribute('aria-label',
        `${fmt.usd(v.strategy)} on Hyperliquid, ${fmt.usd(v.idle)} in cash, ${fmt.usd(room)} of room under the cap`);
      $('m-strat').textContent = fmt.usd(v.strategy);
      $('m-idle').textContent = fmt.usd(v.idle);
      $('m-room').textContent = fmt.usd(room);
      $('f-price').textContent = v.sharePrice.toFixed(6);
      $('f-report').textContent = v.lastReport
        ? `${fmt.ago(v.lastReport)}. Reports move the value by at most ${v.changePct}% each, one per ${v.cooldownMin} minutes.`
        : `No report yet. Reports move the value by at most ${v.changePct}% each, one per ${v.cooldownMin} minutes.`;
      const safe = v.owner.toLowerCase() === CONFIG.safe.toLowerCase();
      $('f-owner').innerHTML = `<a href="${CONFIG.explorer}/address/${v.owner}" target="_blank" rel="noopener">${fmt.short(v.owner)}</a>`
        + (safe ? ', the 2-of-2 Safe' : '');
      document.querySelectorAll('[data-cap]').forEach((n) => (n.textContent = v.cap.toFixed(0)));
      $('sub').textContent = `${fmt.usd(v.total)} in the vault, ${fmt.usd(room)} of room left under the ${fmt.usd(v.cap, 0)} beta cap.`;
    } else if (!okVault) {
      $('sub').textContent = 'Could not reach HyperEVM. The numbers will fill in when it answers; deposits still work through your wallet.';
    }
    if (b) {
      const f = $('f-funding');
      f.textContent = fmt.pct(b.fundingApr);
      f.style.color = b.fundingApr >= 0 ? 'var(--sea)' : 'var(--rust)';
      $('f-book').textContent = b.perpShort > 0
        ? `${fmt.num(b.spotLong, 2)} HYPE held, ${fmt.num(b.perpShort, 2)} HYPE shorted, HYPE at ${fmt.usd(b.perpMid)}`
        : `No hedge open. ${b.fundingApr > 0 ? 'The agent opens it on its next check.' : 'Funding is negative, so the vault waits in USDC.'}`;
    } else if (!okBook) {
      $('f-book').textContent = 'Hyperliquid did not answer. Try again in a minute.';
    }
    updateForm();
  }

  // ---------------------------------------------------------------- form
  function limits() {
    const me = state.me;
    if (!me) return null;
    if (state.mode === 'dep') {
      const max = me.bal < me.maxDep ? me.bal : me.maxDep;
      return { max, why: me.maxDep < me.bal ? 'cap' : 'balance' };
    }
    const idle = state.vault ? state.vault.idleRaw : 0n;
    const max = me.assets < idle ? me.assets : idle;
    return { max, why: me.assets > idle ? 'cash' : 'position' };
  }

  function parseAmount() {
    const raw = $('amt').value.trim().replace(',', '.');
    if (!raw) return null;
    try {
      const v = ethers.parseUnits(raw, D);
      return v > 0n ? v : null;
    } catch {
      return undefined; // not a number
    }
  }

  function updateForm() {
    const go = $('go');
    const hint = $('hint');
    const dep = state.mode === 'dep';
    $('amt-label').textContent = dep ? 'Amount to deposit' : 'Amount to withdraw';
    if (state.busy) return;
    if (!state.account) {
      go.textContent = 'Connect wallet';
      go.disabled = false;
      hint.textContent = window.ethereum ? 'Connect your wallet to see your balance.' : 'Install Rabby or MetaMask to deposit.';
      return;
    }
    const lim = limits();
    if (!lim) { go.disabled = true; go.textContent = 'Reading your balance…'; return; }
    const maxTxt = fmt.usd(toUsd(lim.max));
    if (dep) {
      hint.textContent = state.me.bal === 0n
        ? 'You have no USDC on HyperEVM in this wallet. Send some here first, then come back.'
        : lim.why === 'cap'
        ? `You can deposit up to ${maxTxt}: the vault is near its beta cap.`
        : `You can deposit up to ${maxTxt}.`;
    } else {
      hint.textContent = state.me.shares === 0n
        ? 'You have no pUSDC in this wallet yet, so there is nothing to withdraw.'
        : lim.why === 'cash'
        ? `You can withdraw ${maxTxt} now. The rest of your position is on Hyperliquid and comes back when the agent returns funds.`
        : `You can withdraw up to ${maxTxt}.`;
    }
    const amt = parseAmount();
    if (amt === undefined) { go.disabled = true; go.textContent = 'Enter a number'; return; }
    if (amt === null) { go.disabled = true; go.textContent = dep ? 'Enter an amount to deposit' : 'Enter an amount to withdraw'; return; }
    if (amt > lim.max) { go.disabled = true; go.textContent = `More than the ${maxTxt} available`; return; }
    go.disabled = false;
    go.textContent = `${dep ? 'Deposit' : 'Withdraw'} ${fmt.usd(toUsd(amt))} USDC`.replace('$', '');
  }

  function setMode(mode) {
    state.mode = mode;
    $('tab-dep').setAttribute('aria-selected', String(mode === 'dep'));
    $('tab-wd').setAttribute('aria-selected', String(mode === 'wd'));
    $('amt').value = '';
    showMsg('', '');
    updateForm();
  }

  function showMsg(kind, html) {
    const m = $('msg');
    m.className = 'msg' + (kind ? ' show ' + kind : '');
    m.innerHTML = html;
  }

  const txLink = (h) => `<a href="${CONFIG.explorer}/tx/${h}" target="_blank" rel="noopener">View the transaction</a>`;

  function errText(e) {
    if (e?.code === 'ACTION_REJECTED' || e?.code === 4001 || e?.info?.error?.code === 4001)
      return 'You cancelled the request in your wallet. Nothing was sent.';
    const t = e?.shortMessage || e?.reason || e?.message || String(e);
    if (/insufficient funds/i.test(t)) return 'Your wallet needs a little HYPE on HyperEVM to pay the network fee.';
    if (/ERC4626ExceededMaxDeposit/i.test(t)) return 'That is more than the vault can take under its cap. Lower the amount.';
    if (/ERC4626ExceededMax(Withdraw|Redeem)/i.test(t) || /ERC20InsufficientBalance/i.test(t))
      return 'The vault does not have that much cash right now. Withdraw a smaller amount.';
    return 'The transaction failed: ' + t;
  }

  // ---------------------------------------------------------------- wallet
  async function ensureChain() {
    const id = await window.ethereum.request({ method: 'eth_chainId' });
    if (parseInt(id, 16) === CONFIG.chainId) return;
    try {
      await window.ethereum.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: CONFIG.chainHex }] });
    } catch (e) {
      if (e.code !== 4902 && e?.data?.originalError?.code !== 4902) throw e;
      await window.ethereum.request({
        method: 'wallet_addEthereumChain',
        params: [{
          chainId: CONFIG.chainHex,
          chainName: CONFIG.chainName,
          nativeCurrency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 },
          rpcUrls: [CONFIG.rpc],
          blockExplorerUrls: [CONFIG.explorer],
        }],
      });
    }
  }

  async function connect() {
    if (!window.ethereum) {
      showMsg('err', 'No wallet found in this browser. Install <a href="https://rabby.io" target="_blank" rel="noopener">Rabby</a> or MetaMask, then reload this page.');
      return;
    }
    try {
      const accounts = await window.ethereum.request({ method: 'eth_requestAccounts' });
      await ensureChain();
      state.account = ethers.getAddress(accounts[0]);
      const provider = new ethers.BrowserProvider(window.ethereum, 'any');
      state.signer = await provider.getSigner(state.account);
      $('connect').textContent = fmt.short(state.account);
      showMsg('', '');
      await refreshMe();
    } catch (e) {
      showMsg('err', errText(e));
    }
  }

  async function act() {
    if (!state.account) return connect();
    const amt = parseAmount();
    if (!amt) return;
    state.busy = true;
    const go = $('go');
    go.disabled = true;
    try {
      await ensureChain();
      const vault = new ethers.Contract(CONFIG.vault, VAULT_ABI, state.signer);
      let tx;
      if (state.mode === 'dep') {
        const usdc = new ethers.Contract(CONFIG.usdc, ERC20_ABI, state.signer);
        const allowance = await usdc.allowance(state.account, CONFIG.vault);
        if (allowance < amt) {
          go.textContent = 'Approve USDC in your wallet (step 1 of 2)';
          showMsg('info', 'First your wallet asks to let the vault take this exact amount of USDC.');
          const a = await usdc.approve(CONFIG.vault, amt);
          go.textContent = 'Waiting for the approval…';
          await a.wait();
        }
        go.textContent = allowance < amt ? 'Confirm the deposit (step 2 of 2)' : 'Confirm the deposit in your wallet';
        tx = await vault.deposit(amt, state.account);
      } else {
        go.textContent = 'Confirm the withdrawal in your wallet';
        const me = state.me;
        // Taking (almost) everything: redeem all shares so no dust is left behind.
        const all = me && amt >= me.assets - 1n;
        tx = all ? await vault.redeem(me.shares, state.account, state.account) : await vault.withdraw(amt, state.account, state.account);
      }
      go.textContent = 'Waiting for HyperEVM…';
      showMsg('info', 'Sent. Waiting for the block. ' + txLink(tx.hash));
      await tx.wait();
      showMsg('ok', `${state.mode === 'dep' ? 'Deposited' : 'Withdrew'} ${fmt.usd(toUsd(amt))} USDC. ${txLink(tx.hash)}`);
      $('amt').value = '';
    } catch (e) {
      showMsg('err', errText(e));
    } finally {
      state.busy = false;
      await Promise.allSettled([refreshVault(), refreshMe()]);
      updateForm();
    }
  }

  // ---------------------------------------------------------------- wiring
  $('connect').addEventListener('click', connect);
  $('go').addEventListener('click', act);
  $('tab-dep').addEventListener('click', () => setMode('dep'));
  $('tab-wd').addEventListener('click', () => setMode('wd'));
  $('amt').addEventListener('input', updateForm);
  $('max').addEventListener('click', () => {
    const lim = limits();
    if (!lim) return connect();
    $('amt').value = ethers.formatUnits(lim.max, D);
    updateForm();
  });
  if (window.ethereum) {
    window.ethereum.on?.('accountsChanged', (a) => {
      state.account = a[0] ? ethers.getAddress(a[0]) : null;
      state.me = null;
      $('connect').textContent = state.account ? fmt.short(state.account) : 'Connect wallet';
      if (state.account) connect(); else { $('mine').hidden = true; updateForm(); }
    });
    window.ethereum.request({ method: 'eth_accounts' }).then((a) => { if (a && a[0]) connect(); }).catch(() => {});
  }

  refreshVault();
  setInterval(refreshVault, 30000);
  setInterval(() => { if (state.account && !state.busy) refreshMe().catch(() => {}); }, 30000);
  updateForm();
})();
