// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {PoiseVault} from "../src/PoiseVault.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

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
    address strategy = address(0x57A7); // owner-governed custody / Hyperliquid router
    address alice = address(0xA1);
    address bob = address(0xB0B);

    uint256 constant ONE = 1e6; // 1 USDC

    function setUp() public {
        usdc = new MockUSDC();
        vault = new PoiseVault(IERC20(address(usdc)), owner, operator);

        // Owner wires up the strategy custody address and allows full deployment by default.
        vm.startPrank(owner);
        vault.setStrategy(strategy);
        vault.setMaxDeployBps(10_000);
        // Most tests below exercise NAV maths, not the report limits: lift them here.
        // The report-limit tests use a fresh vault with the default limits.
        vault.setReportLimits(0, 10_000);
        vm.stopPrank();

        usdc.mint(alice, 1_000 * ONE);
        usdc.mint(bob, 1_000 * ONE);
        usdc.mint(strategy, 1_000 * ONE); // for returns incl. profit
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

    function test_PullSendsFundsToStrategyNotOperator() public {
        _deposit(alice, 100 * ONE);
        uint256 ppsBefore = vault.convertToAssets(ONE);

        vm.prank(operator);
        vault.pullToStrategy(80 * ONE);

        assertEq(usdc.balanceOf(address(vault)), 20 * ONE, "idle reduced");
        assertEq(usdc.balanceOf(strategy), 1_000 * ONE + 80 * ONE, "funds went to strategy");
        assertEq(usdc.balanceOf(operator), 0, "operator never receives funds");
        assertEq(vault.strategyAssets(), 80 * ONE, "deployed at cost");
        assertEq(vault.totalAssets(), 100 * ONE, "NAV unchanged by the move");
        assertEq(vault.convertToAssets(ONE), ppsBefore, "share price unchanged");
    }

    function test_PullRevertsWithoutStrategy() public {
        // Fresh vault with no strategy set.
        PoiseVault v = new PoiseVault(IERC20(address(usdc)), owner, operator);
        vm.prank(owner);
        v.setMaxDeployBps(10_000);
        vm.startPrank(alice);
        usdc.approve(address(v), 100 * ONE);
        v.deposit(100 * ONE, alice);
        vm.stopPrank();

        vm.prank(operator);
        vm.expectRevert(PoiseVault.StrategyNotSet.selector);
        v.pullToStrategy(ONE);
    }

    function test_PullRespectsDeployBuffer() public {
        vm.prank(owner);
        vault.setMaxDeployBps(8_000); // at most 80% may leave the vault

        _deposit(alice, 100 * ONE);

        vm.prank(operator);
        vault.pullToStrategy(80 * ONE); // exactly 80% — ok

        vm.prank(operator);
        vm.expectRevert(PoiseVault.ExceedsDeployCap.selector);
        vault.pullToStrategy(ONE); // would push deployed to 81% — reverts
    }

    function test_ReportIncreasesShareValue() public {
        _deposit(alice, 100 * ONE);

        vm.prank(operator);
        vault.pullToStrategy(100 * ONE);

        // Funding captured: strategy now worth 105 USDC.
        vm.prank(operator);
        vault.reportStrategyAssets(105 * ONE);

        assertEq(vault.totalAssets(), 105 * ONE);
        assertApproxEqAbs(vault.convertToAssets(100 * ONE), 105 * ONE, 1, "profit accrues to shares");
    }

    function test_SecondDepositAtHigherNavGetsFewerShares() public {
        _deposit(alice, 100 * ONE);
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

        // Strategy approves the vault; operator triggers the return.
        vm.prank(strategy);
        usdc.approve(address(vault), 110 * ONE);
        vm.prank(operator);
        vault.returnFromStrategy(110 * ONE);

        assertEq(vault.strategyAssets(), 0);
        assertEq(vault.totalAssets(), 110 * ONE);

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

    function test_OnlyOwnerSetsStrategy() public {
        vm.prank(alice);
        vm.expectRevert();
        vault.setStrategy(alice);
    }

    function test_MaxDeployBpsCapped() public {
        vm.prank(owner);
        vm.expectRevert(PoiseVault.InvalidBps.selector);
        vault.setMaxDeployBps(10_001);
    }

    // ------------------------------------------------------------ report limits

    function _limitedVault() internal returns (PoiseVault v) {
        v = new PoiseVault(IERC20(address(usdc)), owner, operator);
        vm.startPrank(owner);
        v.setStrategy(strategy);
        v.setMaxDeployBps(10_000);
        vm.stopPrank();
        vm.startPrank(alice);
        usdc.approve(address(v), 100 * ONE);
        v.deposit(100 * ONE, alice);
        vm.stopPrank();
        vm.prank(operator);
        v.pullToStrategy(100 * ONE);
        vm.warp(block.timestamp + 1 hours);
    }

    function test_ReportLimitDefaults() public {
        PoiseVault v = new PoiseVault(IERC20(address(usdc)), owner, operator);
        assertEq(v.reportCooldown(), 1 hours);
        assertEq(v.maxReportChangeBps(), 100);
    }

    function test_ReportWithinOnePercentOk() public {
        PoiseVault v = _limitedVault();
        vm.prank(operator);
        v.reportStrategyAssets(101 * ONE); // +1%
        assertEq(v.strategyAssets(), 101 * ONE);
    }

    function test_ReportTooLargeReverts() public {
        PoiseVault v = _limitedVault();
        vm.prank(operator);
        vm.expectRevert(PoiseVault.ReportChangeTooLarge.selector);
        v.reportStrategyAssets(101 * ONE + 1); // just over +1%
        vm.prank(operator);
        vm.expectRevert(PoiseVault.ReportChangeTooLarge.selector);
        v.reportStrategyAssets(98 * ONE); // -2%
    }

    function test_ReportTooSoonReverts() public {
        PoiseVault v = _limitedVault();
        vm.prank(operator);
        v.reportStrategyAssets(100 * ONE);
        vm.warp(block.timestamp + 1 hours - 1);
        vm.prank(operator);
        vm.expectRevert(PoiseVault.ReportTooSoon.selector);
        v.reportStrategyAssets(100 * ONE);
        vm.warp(block.timestamp + 1);
        vm.prank(operator);
        v.reportStrategyAssets(100 * ONE);
    }

    function test_StolenOperatorCannotJumpSharePrice() public {
        PoiseVault v = _limitedVault();
        // One report a hour, +1% each: after 10 hours the value is up ~10%, not 10x.
        for (uint256 i = 0; i < 10; i++) {
            uint256 next = (v.strategyAssets() * 101) / 100;
            vm.prank(operator);
            v.reportStrategyAssets(next);
            vm.warp(block.timestamp + 1 hours);
        }
        assertLt(v.strategyAssets(), 111 * ONE);
    }

    function test_OnlyOwnerSetsReportLimits() public {
        vm.prank(operator);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, operator));
        vault.setReportLimits(0, 10_000);
        vm.prank(owner);
        vm.expectRevert(PoiseVault.InvalidBps.selector);
        vault.setReportLimits(0, 10_001);
    }

    // ------------------------------------------------------------------
    // Internal security review (SECURITY-REVIEW.md): one test per finding
    // ------------------------------------------------------------------

    /// PV-01: whoever controls `strategy` controls every pulled dollar. When the operator
    /// key is also the strategy address, a stolen operator key can move up to
    /// maxDeployBps of the vault into its own custody. The buffer stays.
    function test_Review_PV01_OperatorAsStrategyReachesDeployedFunds() public {
        vm.startPrank(owner);
        vault.setStrategy(operator);
        vault.setMaxDeployBps(9_000);
        vm.stopPrank();
        _deposit(alice, 100 * ONE);

        vm.prank(operator);
        vault.pullToStrategy(90 * ONE);
        assertEq(usdc.balanceOf(operator), 90 * ONE, "deployed funds sit with the operator key");
        assertEq(usdc.balanceOf(address(vault)), 10 * ONE, "buffer stays in the vault");

        vm.prank(operator);
        vm.expectRevert(PoiseVault.ExceedsDeployCap.selector);
        vault.pullToStrategy(1);
    }

    /// PV-02 (fixed): maxWithdraw / maxRedeem only promise what the vault can pay now.
    function test_Review_PV02_MaxWithdrawCappedAtIdleCash() public {
        vm.prank(owner);
        vault.setMaxDeployBps(9_000);
        _deposit(alice, 100 * ONE);
        vm.prank(operator);
        vault.pullToStrategy(90 * ONE);

        assertEq(vault.maxWithdraw(alice), 10 * ONE);
        assertEq(vault.maxRedeem(alice), vault.convertToShares(10 * ONE));

        uint256 max = vault.maxWithdraw(alice);
        vm.prank(alice);
        vault.withdraw(max, alice, alice); // does not revert
        assertEq(vault.maxWithdraw(alice), 0);

        vm.prank(alice);
        vm.expectRevert();
        vault.withdraw(1, alice, alice);
    }

    /// PV-02 (fixed): a small holder still gets their whole position when cash covers it.
    function test_Review_PV02_SmallHolderUncapped() public {
        _deposit(alice, 100 * ONE);
        _deposit(bob, 5 * ONE);
        vm.prank(operator);
        vault.pullToStrategy(80 * ONE);
        assertEq(vault.maxWithdraw(bob), 5 * ONE);
        assertEq(vault.maxRedeem(bob), vault.balanceOf(bob));
    }

    /// PV-03 (fixed): ownership moves in two steps, so a wrong address cannot take it.
    function test_Review_PV03_OwnershipNeedsAccept() public {
        address safe = address(0x5AFE);
        vm.prank(owner);
        vault.transferOwnership(safe);
        assertEq(vault.owner(), owner, "still the old owner until accepted");
        assertEq(vault.pendingOwner(), safe);

        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, alice));
        vault.acceptOwnership();

        vm.prank(safe);
        vault.acceptOwnership();
        assertEq(vault.owner(), safe);
    }

    /// PV-04: a depositor who sees a +1% report coming can deposit first and exit after.
    /// The gain is bounded by maxReportChangeBps of the deployed part and by idle cash.
    function test_Review_PV04_ReportFrontRunBounded() public {
        PoiseVault v = _limitedVault(); // alice 100 USDC, all deployed; 1% per hour

        vm.startPrank(bob); // deposits just before a known +1% report
        usdc.approve(address(v), 100 * ONE);
        uint256 shares = v.deposit(100 * ONE, bob);
        vm.stopPrank();

        vm.prank(operator);
        v.reportStrategyAssets(101 * ONE); // +1% of the deployed 100

        uint256 gain = v.convertToAssets(shares) - 100 * ONE;
        assertLe(gain, ONE / 2 + 1, "bob gets at most his half of one 1% report");
        assertLe(v.maxWithdraw(bob), usdc.balanceOf(address(v)), "exit limited to idle cash");
    }

    /// PV-05: with no strategy value on the books, a report cannot create value from zero.
    function test_Review_PV05_ReportFromZeroBlocked() public {
        PoiseVault v = new PoiseVault(IERC20(address(usdc)), owner, operator); // default limits
        vm.warp(block.timestamp + 1 hours);
        assertEq(v.strategyAssets(), 0);
        vm.prank(operator);
        vm.expectRevert(PoiseVault.ReportChangeTooLarge.selector);
        v.reportStrategyAssets(1);
    }

    /// PV-06: first-depositor donation attack. OpenZeppelin's virtual share makes it lose
    /// money for the attacker; the victim's rounding loss stays small.
    function test_Review_PV06_DonationAttackUnprofitable() public {
        PoiseVault v = new PoiseVault(IERC20(address(usdc)), owner, operator);
        vm.startPrank(alice); // attacker
        usdc.approve(address(v), 1);
        v.deposit(1, alice);
        usdc.transfer(address(v), 100 * ONE); // donation
        vm.stopPrank();

        vm.startPrank(bob); // victim
        usdc.approve(address(v), 100 * ONE);
        uint256 shares = v.deposit(100 * ONE, bob);
        vm.stopPrank();

        uint256 attackerOut = v.convertToAssets(v.balanceOf(alice));
        assertLt(attackerOut, 100 * ONE + 1, "attacker does not get the donation back");
        assertGt(v.convertToAssets(shares), 49 * ONE, "victim keeps most of the deposit");
    }
}

