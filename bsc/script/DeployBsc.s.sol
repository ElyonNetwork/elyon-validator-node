// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Script} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ElyonToken} from "../src/bsc/ElyonToken.sol";
import {ElyonBscVault} from "../src/bsc/ElyonBscVault.sol";

/// Deploys ELN and the bridge vault on BNB Smart Chain (testnet 97 or mainnet 56).
///   PRIVATE_KEY=... HOLDER=... OWNER=... OPERATOR=... forge script script/DeployBsc.s.sol --rpc-url bsc_testnet --broadcast
contract DeployBsc is Script {
    function run() external returns (ElyonToken token, ElyonBscVault vault) {
        address holder = vm.envAddress("HOLDER");
        address owner = vm.envAddress("OWNER");
        address operator = vm.envAddress("OPERATOR");
        vm.startBroadcast(vm.envUint("PRIVATE_KEY"));
        token = new ElyonToken(holder);
        vault = new ElyonBscVault(IERC20(address(token)), owner, operator, operator, 10 ether, 1_000_000 ether, 1_000_000 ether, 2_000_000 ether);
        vm.stopBroadcast();
    }
}
