// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {PoiseVault} from "../src/PoiseVault.sol";

/// @notice Real-money deploy (e.g. HyperEVM mainnet, chain ID 999). Deploys the vault on
///         the REAL USDC and opens it with a small deposit cap, all in one broadcast.
///
/// Why a separate script: in PoiseVault a depositCap of 0 means "no limit", so a bare
/// deploy (script/Deploy.s.sol) would leave the vault open to unlimited deposits.
///
/// Required env:
///   USDC_ADDRESS     - the real USDC token (checked on-chain: symbol "USDC", 6 decimals)
///   VAULT_OPERATOR   - the trading agent address
///   DEPOSIT_CAP_USDC - deposit cap in whole USDC, e.g. 100. Must be > 0.
/// Optional env:
///   VAULT_STRATEGY   - where pulled USDC goes (default: the deployer)
///   MAX_DEPLOY_BPS   - share of totalAssets the agent may pull (default 9000 = 90%)
///   VAULT_OWNER      - final owner, e.g. a Safe multisig (default: the deployer). The
///                      deployer sets everything up, then hands ownership over in the
///                      same broadcast. Ownership moves at once: check this address.
///   forge script script/DeployMainnet.s.sol:DeployMainnet \
///     --rpc-url https://rpc.hyperliquid.xyz/evm --private-key <key> --broadcast \
///     --gas-estimate-multiplier 110   (HyperEVM small blocks hold 2M gas; the vault needs ~1.67M)
contract DeployMainnet is Script {
    function run() external returns (PoiseVault vault) {
        address usdc = vm.envAddress("USDC_ADDRESS");
        address operator = vm.envAddress("VAULT_OPERATOR");
        uint256 capUsdc = vm.envUint("DEPOSIT_CAP_USDC");
        uint256 maxDeployBps = vm.envOr("MAX_DEPLOY_BPS", uint256(9_000));

        require(capUsdc > 0, "DEPOSIT_CAP_USDC must be > 0 (0 = unlimited in the vault)");
        require(maxDeployBps <= 10_000, "MAX_DEPLOY_BPS > 10000");
        require(usdc.code.length > 0, "USDC_ADDRESS has no contract on this chain");
        require(
            keccak256(bytes(IERC20Metadata(usdc).symbol())) == keccak256("USDC"),
            "USDC_ADDRESS symbol is not USDC"
        );
        require(IERC20Metadata(usdc).decimals() == 6, "USDC_ADDRESS decimals != 6");
        address ownerEnv = vm.envOr("VAULT_OWNER", address(0));
        // A typo here would hand the vault to nobody: a Safe is a contract, so insist on code.
        require(ownerEnv == address(0) || ownerEnv.code.length > 0, "VAULT_OWNER has no contract (a Safe does)");

        vm.startBroadcast();
        address deployer = msg.sender;
        address strategy = vm.envOr("VAULT_STRATEGY", deployer);
        vault = new PoiseVault(IERC20(usdc), deployer, operator);
        vault.setDepositCap(capUsdc * 1e6);
        vault.setStrategy(strategy);
        vault.setMaxDeployBps(maxDeployBps);
        if (ownerEnv != address(0) && ownerEnv != deployer) vault.transferOwnership(ownerEnv);
        vm.stopBroadcast();

        console2.log("chain id:      ", block.chainid);
        console2.log("PoiseVault:    ", address(vault));
        console2.log("USDC:          ", usdc);
        console2.log("deployer:      ", deployer);
        console2.log("owner:         ", vault.owner());
        if (vault.pendingOwner() != address(0)) {
            console2.log("pending owner: ", vault.pendingOwner(), "(must call acceptOwnership)");
        }
        console2.log("operator:      ", operator);
        console2.log("strategy:      ", strategy);
        console2.log("deposit cap:   ", capUsdc, "USDC");
        console2.log("maxDeployBps:  ", maxDeployBps);
    }
}
