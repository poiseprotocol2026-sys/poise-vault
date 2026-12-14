// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {PoiseVault} from "../src/PoiseVault.sol";

/// @dev Simple 6-decimal USDC mock for tests.
contract MockUSDC is ERC20 {
    constructor() ERC20("USD Coin", "USDC") {}

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }
}

contract PoiseVaultTest is Test {
    MockUSDC usdc;
    PoiseVault vault;

    address owner = address(0xA11CE);
    address operator = address(0xBEEF);
    address alice = address(0xA1);
    address bob = address(0xB0B);

    uint256 constant ONE = 1e6; // 1 USDC

    function setUp() public {
        usdc = new MockUSDC();
        vault = new PoiseVault(IERC20(address(usdc)), owner, operator);

        usdc.mint(alice, 1_000 * ONE);
        usdc.mint(bob, 1_000 * ONE);
        usdc.mint(operator, 1_000 * ONE); // for returns incl. profit
    }

    function _deposit(address user, uint256 assets) internal returns (uint256 shares) {
        vm.startPrank(user);
        usdc.approve(address(vault), assets);
        shares = vault.deposit(assets, user);
        vm.stopPrank();
    }

    function test_DepositMintsShares() public {
        uint256 shares = _deposit(alice, 100 * ONE);
        assertEq(shares, 100 * ONE, "1:1 shares on first deposit");
        assertEq(vault.totalAssets(), 100 * ONE);
        assertEq(usdc.balanceOf(address(vault)), 100 * ONE);
    }

    function test_PullToStrategyKeepsNavFlat() public {
        _deposit(alice, 100 * ONE);
        uint256 ppsBefore = vault.convertToAssets(ONE);
        // (share price before the move)

        vm.prank(operator);
        vault.pullToStrategy(80 * ONE);

        assertEq(usdc.balanceOf(address(vault)), 20 * ONE, "idle reduced");
        assertEq(vault.strategyAssets(), 80 * ONE, "deployed at cost");
        assertEq(vault.totalAssets(), 100 * ONE, "NAV unchanged by the move");
        assertEq(vault.convertToAssets(ONE), ppsBefore, "share price unchanged");
    }

    function test_ReportIncreasesShareValue() public {
        _deposit(alice, 100 * ONE);

        vm.prank(operator);
        vault.pullToStrategy(100 * ONE);

        // Funding captured: strategy now worth 105 USDC.
        vm.prank(operator);
        vault.reportStrategyAssets(105 * ONE);

        assertEq(vault.totalAssets(), 105 * ONE);
        // Alice's 100 shares are now worth ~105 USDC (±1 wei from ERC-4626 rounding).
        assertApproxEqAbs(vault.convertToAssets(100 * ONE), 105 * ONE, 1, "profit accrues to shares");
    }

    function test_SecondDepositAtHigherNavGetsFewerShares() public {
        _deposit(alice, 100 * ONE);
        // Move the cash into the strategy, then mark it at 2x so NAV actually doubles.
        // (Reporting alone would leave the 100 USDC idle on top, making NAV 300.)
        vm.startPrank(operator);
        vault.pullToStrategy(100 * ONE);
        vault.reportStrategyAssets(200 * ONE);
        vm.stopPrank();

        uint256 bobShares = _deposit(bob, 100 * ONE);
        // Price per share doubled, so 100 USDC buys ~50 shares.
        assertApproxEqAbs(bobShares, 50 * ONE, 1);
    }

    function test_WithdrawAfterProfit() public {
        _deposit(alice, 100 * ONE);
        vm.prank(operator);
        vault.pullToStrategy(100 * ONE);
        vm.prank(operator);
        vault.reportStrategyAssets(110 * ONE); // +10 funding

        // Operator returns cash so the vault can pay out.
        vm.startPrank(operator);
        usdc.approve(address(vault), 110 * ONE);
        vault.returnFromStrategy(110 * ONE);
        vm.stopPrank();

        assertEq(vault.strategyAssets(), 0);
        assertEq(vault.totalAssets(), 110 * ONE);

        // Read the balance first: vm.prank applies to the next call, which must be redeem.
        uint256 aliceShares = vault.balanceOf(alice);
        vm.prank(alice);
        uint256 assetsOut = vault.redeem(aliceShares, alice, alice);
        assertApproxEqAbs(assetsOut, 110 * ONE, 2, "alice redeems principal + funding");
    }

    function test_DepositCapEnforced() public {
        vm.prank(owner);
        vault.setDepositCap(150 * ONE);

        _deposit(alice, 150 * ONE);
        assertEq(vault.maxDeposit(bob), 0, "cap reached");

        vm.startPrank(bob);
        usdc.approve(address(vault), ONE);
        vm.expectRevert();
        vault.deposit(ONE, bob);
        vm.stopPrank();
    }

    function test_OnlyOperatorCanPull() public {
        _deposit(alice, 100 * ONE);
        vm.prank(alice);
        vm.expectRevert(PoiseVault.NotOperator.selector);
        vault.pullToStrategy(ONE);
    }

    function test_OnlyOwnerSetsOperator() public {
        vm.prank(alice);
        vm.expectRevert();
        vault.setOperator(alice);
    }
}
