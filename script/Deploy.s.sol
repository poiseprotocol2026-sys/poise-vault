// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {PoiseVault} from "../src/PoiseVault.sol";

/// @notice Deploys PoiseVault.
/// Required env vars:
///   USDC_ADDRESS   - the USDC token on the target network (Elysium testnet while testing)
///   VAULT_OWNER    - admin address (can set operator, cap)
///   VAULT_OPERATOR - the trading agent address
///
/// Run (testnet):
///   forge script script/Deploy.s.sol:Deploy \
///     --rpc-url $RPC_URL --private-key $DEPLOYER_KEY --broadcast
///
/// After deploy, the owner calls setDepositCap(...) to open the vault with a low cap.
contract Deploy is Script {
    function run() external returns (PoiseVault vault) {
        address usdc = vm.envAddress("USDC_ADDRESS");
        address owner = vm.envAddress("VAULT_OWNER");
        address operator = vm.envAddress("VAULT_OPERATOR");

        vm.startBroadcast();
        vault = new PoiseVault(IERC20(usdc), owner, operator);
        vm.stopBroadcast();

        console2.log("PoiseVault deployed at:", address(vault));
        console2.log("  asset (USDC):", usdc);
        console2.log("  owner:       ", owner);
        console2.log("  operator:    ", operator);
    }
}
