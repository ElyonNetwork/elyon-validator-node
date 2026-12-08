// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// A minimal Ownable contract used to prove the v10.5 contract-owner fee share on a live network:
/// its owner registers it in the ElyonContractRegistry, and every `ping()` sent to it earns the owner
/// the approved share of that transaction's priority fee.
contract ElyonFeeShareProbe {
    address public owner;
    uint256 public pings;

    event Ping(address indexed from, uint256 count);
    event OwnershipTransferred(address indexed from, address indexed to);

    constructor() {
        owner = msg.sender;
        emit OwnershipTransferred(address(0), msg.sender);
    }

    function ping() external {
        pings += 1;
        emit Ping(msg.sender, pings);
    }

    function transferOwnership(address to) external {
        require(msg.sender == owner, "PROBE: not owner");
        require(to != address(0), "PROBE: zero");
        emit OwnershipTransferred(owner, to);
        owner = to;
    }
}
