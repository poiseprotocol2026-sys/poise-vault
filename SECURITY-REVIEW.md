# Poise vault: internal security review

Review of the Poise smart contract and of how it is run in production, done by the Poise team.

| | |
|---|---|
| Scope | `src/PoiseVault.sol`, `script/DeployMainnet.s.sol`, the production setup (keys, Safe, agent) |
| Deployed vault | `0x371bDC7dF8207Ea813A1A7aa54a2e1aEe1251Bc7` on HyperEVM (chain 999) |
| Owner | 2-of-2 Safe `0xca66caEe541908ea1a322a8Ef72B99dA32B2d5F8` |
| Base | OpenZeppelin Contracts v5.1.0 (`ERC4626`, `Ownable2Step`, `SafeERC20`) |
| Method | line-by-line read, threat model per role, one Foundry test per finding (`test_Review_*` in `test/PoiseVault.t.sol`) |

## Who can do what

| Role | Today | Can | Cannot |
|---|---|---|---|
| Depositor | anyone | deposit up to the cap, withdraw up to the vault's idle cash | touch other users' shares |
| Operator (agent key) | `0x31e9…3760` | send idle USDC to `strategy` (keeping a 10% buffer), take it back, report the strategy's value (±1% per hour) | change any rule, the operator, the strategy or the cap |
| Strategy | `0x31e9…3760`, also the Hyperliquid account | hold the deployed USDC and trade it on Hyperliquid | pull from the vault by itself |
| Owner | 2-of-2 Safe | set operator, strategy, limits, cap | move user funds directly |

## Findings

| ID | Severity | Title | Status |
|---|---|---|---|
| PV-01 | High | The operator key is also the strategy custody key | Open: fix on the roadmap |
| PV-02 | Medium | `maxWithdraw` / `maxRedeem` promised more than the vault could pay | Fixed in code |
| PV-03 | Low | One-step ownership transfer | Fixed in code |
| PV-04 | Low | Deposits can front-run a known positive report | Accepted, bounded |
| PV-05 | Info | No report is possible while `strategyAssets` is 0 | Accepted, by design |
| PV-06 | Info | First-depositor donation attack | Not exploitable |
| PV-07 | Info | `depositCap = 0` means unlimited | Accepted, documented |
| PV-08 | Info | The owner is trusted | Mitigated by the 2-of-2 Safe |

### PV-01 (High): the operator key is also the strategy custody key

`pullToStrategy` sends USDC only to `strategy`, never to the operator. In production both are
the same address (`0x31e9…3760`), and that key also controls the Hyperliquid account. Whoever
steals that key from the server can move up to `maxDeployBps` (90%) of the vault to itself and
withdraw what sits on Hyperliquid.

What still holds: the 10% buffer stays in the vault, the key cannot change any rule, and the
reported value moves at most 1% per hour.

Test: `test_Review_PV01_OperatorAsStrategyReachesDeployedFunds`.

Fix (next milestone): the agent keeps only a Hyperliquid **API wallet**, which can trade and
cannot withdraw. The Hyperliquid account and the `strategy` address move under multisig
control, so moving money out of Hyperliquid needs the multisig. Until then the vault is
capped at 100 USDC.

### PV-02 (Medium): withdraw limits promised more than the vault could pay (fixed)

ERC-4626 requires `maxWithdraw` and `maxRedeem` to return amounts that do not revert. The
inherited versions returned the user's whole position even when most of the USDC was on
Hyperliquid, so a wallet or integrator calling `withdraw(maxWithdraw)` got a revert.

Fix: both are capped at the vault's idle USDC. Tests: `test_Review_PV02_*`.

The deployed vault `0x371b…1Bc7` runs the earlier code. The app at poise.fund/app already
caps withdrawals at the idle cash, so users do not hit the revert. The fix goes live with the
next vault deployment.

### PV-03 (Low): one-step ownership transfer (fixed)

With `Ownable`, a typo in `transferOwnership` loses the vault for good. The vault now uses
`Ownable2Step`: the new owner must call `acceptOwnership`. The deploy script already refused
a `VAULT_OWNER` without code; now the Safe also has to accept.

Test: `test_Review_PV03_OwnershipNeedsAccept`.

### PV-04 (Low): deposits can front-run a known positive report (accepted)

Reports arrive about once an hour. Someone who expects a positive one can deposit just
before it and withdraw just after. Two limits bound the gain: it is at most their share of a
1% move on the deployed part, and the exit is limited to idle cash.

Test: `test_Review_PV04_ReportFrontRunBounded`. To revisit if the cap is raised a lot
(options: a deposit fee, or a withdrawal delay).

### PV-05 (Info): no report while `strategyAssets` is 0 (by design)

A report is capped at ±1% of the current value. From 0, any non-zero report fails, so value
cannot be created out of nothing. Side effect: profit left on Hyperliquid after a full return
only shows up after the next `pullToStrategy`.

Test: `test_Review_PV05_ReportFromZeroBlocked`.

### PV-06 (Info): first-depositor donation attack (not exploitable)

OpenZeppelin v5's virtual share and asset make the classic "deposit 1 wei, donate, steal
the next deposit" attack lose money for the attacker. The vault also already holds real
deposits.

Test: `test_Review_PV06_DonationAttackUnprofitable`.

### PV-07 (Info): `depositCap = 0` means unlimited (accepted)

This is documented in the contract and in DEPLOY.md, and the deploy script refuses a cap of 0.
To stop deposits, set the cap to 1 (one base unit), not to 0.

### PV-08 (Info): the owner is trusted (mitigated)

The owner can change the operator, the strategy and the limits, including
`setReportLimits(0, 10000)`. The owner is a 2-of-2 Safe on two separate devices, and every
change is public on-chain.

## Operational checks

- Safe `0xca66…d5F8`: owners `0x14f4…a88c` and `0x6a49…CE68`, threshold 2. Checked on-chain.
- Vault owner is the Safe. Operator and strategy are `0x31e9…3760`. Cap 100 USDC. Deploy cap 90%. Checked on-chain.
- Previous vault `0x6d9c…29a6` is empty, owned by an EOA, and not used.
- The agent runs only on Railway. Keys live only in Railway variables and the owner's local `.env`.

## Result

The contract itself has no open issue above Low. The main risk is operational (PV-01): one hot
key controls the deployed funds. Fixing PV-01 is the condition for raising the 100 USDC cap.
