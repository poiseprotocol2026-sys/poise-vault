// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC4626} from "@openzeppelin/contracts/token/ERC20/extensions/ERC4626.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";

/// @title PoiseVault
/// @notice Minimal ERC-4626 vault for the Poise market-neutral strategy on Elysium.
///         Users deposit USDC and receive share tokens (pUSDC). The trading agent
///         (the `operator`) can move idle USDC toward the strategy and mark the
///         strategy's current value, which drives the share price (NAV).
/// @dev    Trust model, v1 (trust-minimized, not trustless):
///         - The `operator` (agent hot key) can only TRIGGER moves and MARK value.
///           It never receives vault funds and never holds shares or ownership.
///         - Pulled funds go ONLY to `strategy`, an address set by the `owner`
///           (intended to be a multisig or a constrained custody address), never to
///           the operator. A compromised operator key cannot drain the vault.
///         - `maxDeployBps` keeps a buffer of idle USDC in the vault so a fraction of
///           deposits always stays withdrawable on-chain regardless of the strategy.
///         - `reportStrategyAssets` is rate-limited: at most `maxReportChangeBps` of
///           change per report and one report per `reportCooldown`, so a stolen operator
///           key cannot jump the share price in one go (defaults: 1% per hour).
///         Still trusted in v1 and tracked as the next milestone: `reportStrategyAssets`
///         takes the operator's number for the Hyperliquid position's value. Reading
///         that value directly from the position on-chain is the "Verify" end-state and
///         is NOT part of this contract yet.
contract PoiseVault is ERC4626, Ownable2Step {
    using SafeERC20 for IERC20;

    uint256 private constant BPS = 10_000;

    /// @notice Agent address allowed to trigger strategy moves and mark its value.
    ///         Receives no funds — pulls are sent to `strategy`.
    address public operator;

    /// @notice Owner-governed address that custodies strategy funds and routes them to
    ///         Hyperliquid. Pulls go here; returns come from here. Not the operator.
    address public strategy;

    /// @notice USDC value currently deployed in the strategy, as reported by the operator.
    ///         Counted into totalAssets() on top of the idle USDC held by the vault.
    uint256 public strategyAssets;

    /// @notice Max share of totalAssets() that may be deployed to the strategy, in bps.
    ///         The remainder stays as idle, withdrawable USDC. 0 = nothing may be pulled.
    uint256 public maxDeployBps;

    /// @notice Maximum total assets the vault will accept (0 = uncapped).
    uint256 public depositCap;

    /// @notice Minimum time between two `reportStrategyAssets` calls, in seconds.
    uint256 public reportCooldown = 1 hours;

    /// @notice Max change of `strategyAssets` per report, in bps of its current value.
    uint256 public maxReportChangeBps = 100;

    /// @notice Timestamp of the last `reportStrategyAssets`.
    uint256 public lastReportAt;

    event OperatorSet(address indexed operator);
    event StrategySet(address indexed strategy);
    event MaxDeployBpsSet(uint256 bps);
    event DepositCapSet(uint256 cap);
    event PulledToStrategy(uint256 amount, uint256 strategyAssets);
    event ReturnedFromStrategy(uint256 amount, uint256 strategyAssets);
    event StrategyReported(uint256 strategyAssets);
    event ReportLimitsSet(uint256 cooldown, uint256 maxChangeBps);

    error NotOperator();
    error ZeroAddress();
    error StrategyNotSet();
    error ExceedsDeployCap();
    error InvalidBps();
    error ReportTooSoon();
    error ReportChangeTooLarge();

    modifier onlyOperator() {
        if (msg.sender != operator) revert NotOperator();
        _;
    }

    /// @param usdc            The vault's underlying asset (USDC on Elysium).
    /// @param initialOwner    Admin: sets operator, strategy, deploy cap, deposit cap.
    /// @param initialOperator The trading agent address.
    constructor(IERC20 usdc, address initialOwner, address initialOperator)
        ERC20("Poise USDC Vault", "pUSDC")
        ERC4626(usdc)
        Ownable(initialOwner)
    {
        if (initialOperator == address(0)) revert ZeroAddress();
        operator = initialOperator;
        emit OperatorSet(initialOperator);
    }

    // ---------------------------------------------------------------------
    // NAV
    // ---------------------------------------------------------------------

    /// @notice Total assets backing the shares = idle USDC in the vault + value
    ///         currently deployed in the strategy.
    function totalAssets() public view override returns (uint256) {
        return IERC20(asset()).balanceOf(address(this)) + strategyAssets;
    }

    // ---------------------------------------------------------------------
    // Operator actions (the trading agent triggers; funds custody is `strategy`)
    // ---------------------------------------------------------------------

    /// @notice Move idle USDC from the vault to the `strategy` address, to be deployed
    ///         on Hyperliquid. Accounted at cost: strategyAssets grows by `amount`, so
    ///         totalAssets() (and the share price) is unchanged by the move.
    /// @dev    Reverts unless `strategy` is set and the deployed total stays within
    ///         `maxDeployBps` of totalAssets() — keeping an idle, withdrawable buffer.
    function pullToStrategy(uint256 amount) external onlyOperator {
        if (strategy == address(0)) revert StrategyNotSet();
        uint256 newStrategyAssets = strategyAssets + amount;
        if (newStrategyAssets > (totalAssets() * maxDeployBps) / BPS) revert ExceedsDeployCap();
        strategyAssets = newStrategyAssets;
        IERC20(asset()).safeTransfer(strategy, amount);
        emit PulledToStrategy(amount, newStrategyAssets);
    }

    /// @notice Return USDC from the strategy back into the vault. The `strategy` address
    ///         must have approved the vault for `amount` first.
    function returnFromStrategy(uint256 amount) external onlyOperator {
        IERC20(asset()).safeTransferFrom(strategy, address(this), amount);
        strategyAssets = amount >= strategyAssets ? 0 : strategyAssets - amount;
        emit ReturnedFromStrategy(amount, strategyAssets);
    }

    /// @notice Mark the strategy's current USDC value (mark-to-market, including the
    ///         funding captured so far). This is what moves the NAV over time.
    /// @dev    v1 trusts the operator's number, within limits: one report per
    ///         `reportCooldown`, moving `strategyAssets` by at most `maxReportChangeBps`.
    ///         The next milestone replaces this with a value read directly from the
    ///         Hyperliquid position on-chain.
    function reportStrategyAssets(uint256 newStrategyAssets) external onlyOperator {
        if (block.timestamp < lastReportAt + reportCooldown) revert ReportTooSoon();
        uint256 current = strategyAssets;
        uint256 change = newStrategyAssets > current ? newStrategyAssets - current : current - newStrategyAssets;
        if (change * BPS > current * maxReportChangeBps) revert ReportChangeTooLarge();
        strategyAssets = newStrategyAssets;
        lastReportAt = block.timestamp;
        emit StrategyReported(newStrategyAssets);
    }

    // ---------------------------------------------------------------------
    // Admin
    // ---------------------------------------------------------------------

    function setOperator(address newOperator) external onlyOwner {
        if (newOperator == address(0)) revert ZeroAddress();
        operator = newOperator;
        emit OperatorSet(newOperator);
    }

    function setStrategy(address newStrategy) external onlyOwner {
        if (newStrategy == address(0)) revert ZeroAddress();
        strategy = newStrategy;
        emit StrategySet(newStrategy);
    }

    function setMaxDeployBps(uint256 bps) external onlyOwner {
        if (bps > BPS) revert InvalidBps();
        maxDeployBps = bps;
        emit MaxDeployBpsSet(bps);
    }

    /// @notice Owner sets how fast the operator may move the reported strategy value.
    function setReportLimits(uint256 cooldown, uint256 maxChangeBps) external onlyOwner {
        if (maxChangeBps > BPS) revert InvalidBps();
        reportCooldown = cooldown;
        maxReportChangeBps = maxChangeBps;
        emit ReportLimitsSet(cooldown, maxChangeBps);
    }

    function setDepositCap(uint256 cap) external onlyOwner {
        depositCap = cap;
        emit DepositCapSet(cap);
    }

    // ---------------------------------------------------------------------
    // Deposit cap enforcement (ERC-4626 limits)
    // ---------------------------------------------------------------------

    function maxDeposit(address) public view override returns (uint256) {
        if (depositCap == 0) return type(uint256).max;
        uint256 assets = totalAssets();
        return assets >= depositCap ? 0 : depositCap - assets;
    }

    function maxMint(address receiver) public view override returns (uint256) {
        uint256 maxAssets = maxDeposit(receiver);
        return maxAssets == type(uint256).max ? type(uint256).max : previewDeposit(maxAssets);
    }

    // ---------------------------------------------------------------------
    // Withdraw limits: only idle USDC can leave right away (ERC-4626 requires
    // maxWithdraw/maxRedeem to return amounts that do not revert)
    // ---------------------------------------------------------------------

    function maxWithdraw(address owner_) public view override returns (uint256) {
        uint256 own = super.maxWithdraw(owner_);
        uint256 idle = IERC20(asset()).balanceOf(address(this));
        return own < idle ? own : idle;
    }

    function maxRedeem(address owner_) public view override returns (uint256) {
        uint256 own = super.maxRedeem(owner_);
        uint256 idleShares = convertToShares(IERC20(asset()).balanceOf(address(this)));
        return own < idleShares ? own : idleShares;
    }
}
