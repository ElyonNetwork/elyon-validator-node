// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Permit.sol";

/// @title Elyon (ELN) on BNB Smart Chain
/// @notice The BEP-20 form of ELN, the native coin of Elyon Chain (chain ID 55452773).
///         The whole supply, 1,000,000,000 ELN, is created once in the constructor for `holder`.
///         The contract has no owner and no admin functions: nobody can create more ELN, freeze or blacklist an account,
///         pause transfers or charge a transfer tax. Holders can approve with a signature (EIP-2612 `permit`).
/// @dev ELN moves between BNB Smart Chain and Elyon Chain through ElyonBscVault (BSC) and ElyonBscBridge (Elyon Chain).
contract ElyonToken is ERC20, ERC20Permit {
    uint256 public constant TOTAL_SUPPLY = 1_000_000_000 ether;

    constructor(address holder) ERC20("Elyon", "ELN") ERC20Permit("Elyon") {
        require(holder != address(0), "ELN: zero holder");
        _mint(holder, TOTAL_SUPPLY);
    }
}
