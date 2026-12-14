// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {PoiseVault} from "../src/PoiseVault.sol";
import {TestUSDC} from "../src/mocks/TestUSDC.sol";

/// @notice One-shot testnet setup: deploys a mintable test USDC, the vault, mints
///         some test USDC to the deployer, and sets a low deposit cap. Testnet only.
///
/// Required env:
///   VAULT_OPERATOR - the trading agent address (can be your own address while testing)
///
/// Run on Elysium testnet (chain ID 99801):
///   forge script script/DeployTestnet.s.sol:DeployTestnet \
///     --rpc-url https://testnet-rpc.elysium.kinetiq.xyz \
///     --private-key $DEPLOYER_KEY --broadcast
contract DeployTestnet is Script {
    function run() external returns (PoiseVault vault, TestUSDC usdc) {
        address operator = vm.envAddress("VAULT_OPERATOR");

        vm.startBroadcast();
        address deployer = msg.sender;
        usdc = new TestUSDC();
        vault = new PoiseVault(IERC20(address(usdc)), deployer, operator);
        vault.setDepositCap(100_000 * 1e6); // 100k test USDC cap
        vault.setStrategy(deployer);        // custody/router: deployer while testing
        vault.setMaxDeployBps(9_000);       // up to 90% deployable, 10% stays idle
        usdc.mint(deployer, 10_000 * 1e6);  //  10k test USDC to play with
        vm.stopBroadcast();

        console2.log("TestUSDC:      ", address(usdc));
        console2.log("PoiseVault:    ", address(vault));
        console2.log("owner/deployer:", deployer);
        console2.log("operator:      ", operator);
        console2.log("strategy:      ", deployer);
    }
}
