// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {CampaignQuests} from "elyon-contracts/CampaignQuests.sol";

contract CampaignQuestsTest is Test {
    CampaignQuests internal quests;
    address internal user = makeAddr("user");

    function setUp() public {
        vm.warp(1_800_000_000);
        quests = new CampaignQuests{value: 100 ether}();
    }

    /// A wallet that has never claimed is eligible immediately, so the
    /// view must not report a future unlock time for it.
    function test_canClaimAt_neverClaimed_returnsZero() public view {
        assertEq(quests.lastClaim(user), 0);
        assertEq(quests.canClaimAt(user), 0);
    }

    function test_claim_neverClaimed_succeedsImmediately() public {
        vm.prank(user);
        quests.claim();
        assertEq(user.balance, quests.claimAmount());
        assertEq(quests.canClaimAt(user), block.timestamp + quests.claimCooldown());
    }

    function test_canClaimAt_afterClaim_returnsCooldownEnd() public {
        vm.prank(user);
        quests.claim();
        vm.warp(block.timestamp + 1 hours);
        assertEq(quests.canClaimAt(user), quests.lastClaim(user) + quests.claimCooldown());

        vm.prank(user);
        vm.expectRevert(bytes("claim: cooldown"));
        quests.claim();
    }
}
