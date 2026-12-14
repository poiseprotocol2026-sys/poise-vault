// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC4626} from "@openzeppelin/contracts/token/ERC20/extensions/ERC4626.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

/// @title PoiseVault
/// @notice Minimal ERC-4626 vault for the Poise market-neutral strategy on Elysium.
///         Users deposit USDC and receive share tokens (pUSDC). An operator — the
///         trading agent — moves idle USDC to the Hyperliquid strategy and marks the
///         strategy's current value, which drives the share price (NAV).
/// @dev    v1 is intentionally minimal. `strategyAssets` is reported by the operator;
///         trustless on-chain verification of the Hyperliquid position (the "Verify"
///         promise) is the next milestone and is NOT part of this contract yet.
///         The operator can only move cash within the deposit/withdraw plumbing and
///         mark value — it never holds user share tokens or vault ownership.
contract PoiseVault is ERC4626, Ownable {
    using SafeERC20 for IERC20;

    /// @notice Address allowed to move funds to/from the strategy and to mark its value.
    address public operator;

    /// @notice USDC value currently deployed in the strategy, as reported by the operator.
    ///         Counted into totalAssets() on top of the idle USDC held by the vault.
    uint256 public strategyAssets;

    /// @notice Maximum total assets the vault will accept (0 = uncapped).
    uint256 public depositCap;

    event OperatorSet(address indexed operator);
    event DepositCapSet(uint256 cap);
    event PulledToStrategy(uint256 amount, uint256 strategyAssets);
    event ReturnedFromStrategy(uint256 amount, uint256 strategyAssets);
    event StrategyReported(uint256 strategyAssets);

    error NotOperator();
    error ZeroAddress();

    modifier onlyOperator() {
        if (msg.sender != operator) revert NotOperator();
        _;
    }

    /// @param usdc            The vault's underlying asset (USDC on Elysium).
    /// @param initialOwner    Admin: sets operator, cap, and (later) fees.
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
    // Operator actions (the trading agent)
    // ---------------------------------------------------------------------

    /// @notice Move idle USDC out of the vault to the operator, to be deployed on
    ///         Hyperliquid. Accounted at cost: strategyAssets grows by `amount`, so
    ///         totalAssets() (and therefore the share price) is unchanged by the move.
    function pullToStrategy(uint256 amount) external onlyOperator {
        strategyAssets += amount;
        IERC20(asset()).safeTransfer(operator, amount);
        emit PulledToStrategy(amount, strategyAssets);
    }

    /// @notice Return USDC from the strategy back into the vault. The operator must
    ///         have approved the vault for `amount` first.
    function returnFromStrategy(uint256 amount) external onlyOperator {
        IERC20(asset()).safeTransferFrom(operator, address(this), amount);
        strategyAssets = amount >= strategyAssets ? 0 : strategyAssets - amount;
        emit ReturnedFromStrategy(amount, strategyAssets);
    }

    /// @notice Mark the strategy's current USDC value (mark-to-market, including the
    ///         funding captured so far). This is what moves the NAV up over time.
    /// @dev    v1 trusts the operator's number. The next milestone replaces this with
    ///         a value read directly from the Hyperliquid position on-chain.
    function reportStrategyAssets(uint256 newStrategyAssets) external onlyOperator {
        strategyAssets = newStrategyAssets;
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
}
