// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {ElyonBscBridge} from "../../src/elyon/ElyonBscBridge.sol";

contract RefusesEln {
    receive() external payable {
        revert("no");
    }

    function claimTo(ElyonBscBridge bridge, address payable to) external {
        bridge.claim(to);
    }
}

contract BurnsGas {
    uint256 public spins;

    receive() external payable {
        for (;;) spins += 1;
    }
}

contract ReentersRelease {
    ElyonBscBridge public bridge;

    constructor(ElyonBscBridge bridge_) {
        bridge = bridge_;
    }

    receive() external payable {
        bridge.release(keccak256("again"), payable(address(this)), msg.value);
    }
}

contract ElyonBscBridgeTest is Test {
    ElyonBscBridge bridge;
    address owner = address(0xA11CE);
    address operator = address(0x0B0B);
    address guardian = address(0x6A2D);
    address user = address(0xCAFE);
    address bscUser = address(0xB5C);
    uint256 constant ELN = 1e18;

    event Locked(uint256 indexed nonce, address indexed sender, address indexed bscRecipient, uint256 amount);
    event Released(bytes32 indexed bscTransfer, address indexed recipient, uint256 amount, bool delivered);

    function setUp() public {
        vm.warp(1_700_000_000);
        bridge = new ElyonBscBridge(owner, operator, guardian, 10 * ELN, 1_000_000 * ELN, 1_000_000 * ELN, 2_000_000 * ELN);
        vm.deal(user, 100_000_000 * ELN);
    }

    function _fund(uint256 amount) internal {
        vm.deal(address(this), amount);
        bridge.fund{value: amount}();
    }

    function test_lock_records_and_emits() public {
        vm.expectEmit(true, true, true, true);
        emit Locked(1, user, bscUser, 25 * ELN);
        vm.prank(user);
        uint256 nonce = bridge.lock{value: 25 * ELN}(bscUser);
        assertEq(nonce, 1);
        assertEq(bridge.lockNonce(), 1);
        assertEq(bridge.totalLocked(), 25 * ELN);
        assertEq(address(bridge).balance, 25 * ELN);
        vm.prank(user);
        assertEq(bridge.lock{value: 10 * ELN + 1}(bscUser), 2);
    }

    function test_lock_rules() public {
        vm.startPrank(user);
        vm.expectRevert("BRIDGE: no recipient");
        bridge.lock{value: 25 * ELN}(address(0));
        vm.expectRevert("BRIDGE: below minimum");
        bridge.lock{value: 10 * ELN - 1}(bscUser);
        vm.expectRevert("BRIDGE: above maximum");
        bridge.lock{value: 1_000_000 * ELN + 1}(bscUser);
        vm.stopPrank();
        vm.prank(guardian);
        bridge.pause();
        vm.prank(user);
        vm.expectRevert("BRIDGE: paused");
        bridge.lock{value: 25 * ELN}(bscUser);
    }

    function test_plain_transfer_is_refused() public {
        vm.prank(user);
        (bool ok, ) = address(bridge).call{value: 1 ether}("");
        assertFalse(ok);
        assertEq(address(bridge).balance, 0);
    }

    function test_fund() public {
        vm.expectRevert("BRIDGE: nothing sent");
        bridge.fund();
        _fund(7 * ELN);
        assertEq(bridge.totalFunded(), 7 * ELN);
        assertEq(bridge.available(), 7 * ELN);
    }

    function test_release_pays_once() public {
        _fund(100 * ELN);
        address payable to = payable(address(0xBEEF));
        bytes32 id = keccak256("bsc:lock:1");
        vm.expectEmit(true, true, false, true);
        emit Released(id, to, 40 * ELN, true);
        vm.prank(operator);
        bridge.release(id, to, 40 * ELN);
        assertEq(to.balance, 40 * ELN);
        assertEq(bridge.released(id), 40 * ELN);
        assertEq(bridge.totalReleased(), 40 * ELN);
        vm.prank(operator);
        vm.expectRevert("BRIDGE: already released");
        bridge.release(id, to, 40 * ELN);
    }

    function test_release_rules() public {
        _fund(10_000_000 * ELN);
        address payable to = payable(address(0xBEEF));
        vm.expectRevert("BRIDGE: not operator");
        bridge.release(keccak256("a"), to, ELN);
        vm.prank(owner);
        vm.expectRevert("BRIDGE: not operator");
        bridge.release(keccak256("a"), to, ELN);
        vm.startPrank(operator);
        vm.expectRevert("BRIDGE: no transfer id");
        bridge.release(bytes32(0), to, ELN);
        vm.expectRevert("BRIDGE: bad recipient");
        bridge.release(keccak256("a"), payable(address(0)), ELN);
        vm.expectRevert("BRIDGE: bad recipient");
        bridge.release(keccak256("a"), payable(address(bridge)), ELN);
        vm.expectRevert("BRIDGE: bad amount");
        bridge.release(keccak256("a"), to, 0);
        vm.expectRevert("BRIDGE: above maximum");
        bridge.release(keccak256("a"), to, 1_000_000 * ELN + 1);
        vm.stopPrank();
        vm.prank(guardian);
        bridge.pause();
        vm.prank(operator);
        vm.expectRevert("BRIDGE: paused");
        bridge.release(keccak256("a"), to, ELN);
    }

    function test_release_needs_the_eln() public {
        _fund(5 * ELN);
        vm.prank(operator);
        vm.expectRevert("BRIDGE: not enough ELN");
        bridge.release(keccak256("a"), payable(address(0xBEEF)), 6 * ELN);
    }

    function test_daily_limit_and_next_day() public {
        _fund(20_000_000 * ELN);
        vm.startPrank(operator);
        bridge.release(keccak256("1"), payable(address(0xBEEF)), 1_000_000 * ELN);
        bridge.release(keccak256("2"), payable(address(0xBEEF)), 1_000_000 * ELN);
        assertEq(bridge.releasableToday(), 0);
        vm.expectRevert("BRIDGE: daily limit");
        bridge.release(keccak256("3"), payable(address(0xBEEF)), 1);
        vm.warp(block.timestamp + 1 days);
        assertEq(bridge.releasableToday(), 2_000_000 * ELN);
        bridge.release(keccak256("3"), payable(address(0xBEEF)), 1_000_000 * ELN);
        vm.stopPrank();
        assertEq(address(0xBEEF).balance, 3_000_000 * ELN);
    }

    function test_refusing_recipient_is_owed_and_claims() public {
        _fund(50 * ELN);
        RefusesEln r = new RefusesEln();
        vm.prank(operator);
        bridge.release(keccak256("x"), payable(address(r)), 20 * ELN);
        assertEq(bridge.owed(address(r)), 20 * ELN);
        assertEq(bridge.totalOwed(), 20 * ELN);
        assertEq(bridge.available(), 30 * ELN);
        // An owed amount cannot be released again to someone else.
        vm.prank(operator);
        vm.expectRevert("BRIDGE: not enough ELN");
        bridge.release(keccak256("y"), payable(address(0xBEEF)), 31 * ELN);
        // Claim still works while paused.
        vm.prank(guardian);
        bridge.pause();
        r.claimTo(bridge, payable(address(0xBEEF)));
        assertEq(address(0xBEEF).balance, 20 * ELN);
        assertEq(bridge.owed(address(r)), 0);
        assertEq(bridge.totalOwed(), 0);
        vm.expectRevert("BRIDGE: nothing owed");
        r.claimTo(bridge, payable(address(0xBEEF)));
    }

    function test_gas_burning_recipient_cannot_block_release() public {
        _fund(50 * ELN);
        BurnsGas b = new BurnsGas();
        vm.prank(operator);
        bridge.release(keccak256("g"), payable(address(b)), 5 * ELN);
        assertEq(bridge.owed(address(b)), 5 * ELN);
    }

    function test_only_owner_sets_operator() public {
        vm.prank(operator);
        vm.expectRevert("BRIDGE: not owner");
        bridge.setOperator(address(0x1234));
    }

    function test_reentrancy_guard_holds() public {
        _fund(50 * ELN);
        ReentersRelease r = new ReentersRelease(bridge);
        vm.prank(owner);
        bridge.setOperator(address(r));
        // The re-entering recipient is the operator: its nested release hits the guard, so the payment fails and is owed.
        vm.prank(address(r));
        bridge.release(keccak256("first"), payable(address(r)), 5 * ELN);
        assertEq(bridge.owed(address(r)), 5 * ELN);
        assertEq(bridge.released(keccak256("again")), 0);
    }

    function test_pause_and_roles() public {
        vm.expectRevert("BRIDGE: not guardian");
        bridge.pause();
        vm.prank(guardian);
        bridge.pause();
        vm.prank(guardian);
        vm.expectRevert("BRIDGE: not owner");
        bridge.unpause();
        vm.prank(owner);
        bridge.unpause();
        vm.startPrank(owner);
        vm.expectRevert("BRIDGE: zero address");
        bridge.setGuardian(address(0));
        bridge.setLimits(1 * ELN, 5 * ELN, 5 * ELN, 5 * ELN);
        vm.expectRevert("BRIDGE: bad limits");
        bridge.setLimits(0, 5 * ELN, 5 * ELN, 5 * ELN);
        vm.stopPrank();
        assertEq(bridge.minLock(), 1 * ELN);
    }

    function test_two_step_ownership() public {
        vm.prank(owner);
        bridge.transferOwnership(address(0xD00D));
        vm.expectRevert("BRIDGE: not pending owner");
        bridge.acceptOwnership();
        vm.prank(address(0xD00D));
        bridge.acceptOwnership();
        assertEq(bridge.owner(), address(0xD00D));
    }

    /// The bridge always holds funded + locked - delivered releases - claimed.
    function testFuzz_accounting(uint256 fund, uint256[4] memory locks, uint256[4] memory releases) public {
        fund = bound(fund, 0, 5_000_000 * ELN);
        if (fund > 0) _fund(fund);
        uint256 locked;
        uint256 paid;
        for (uint256 i = 0; i < 4; i++) {
            uint256 l = bound(locks[i], 10 * ELN, 1_000_000 * ELN);
            vm.prank(user);
            bridge.lock{value: l}(bscUser);
            locked += l;
            uint256 r = bound(releases[i], 1, 1_000_000 * ELN);
            if (r <= bridge.available() && r <= bridge.releasableToday()) {
                vm.prank(operator);
                bridge.release(keccak256(abi.encode("r", i)), payable(address(0xBEEF)), r);
                paid += r;
            }
        }
        assertEq(address(bridge).balance, fund + locked - paid);
        assertEq(bridge.totalLocked(), locked);
        assertEq(bridge.totalReleased(), paid);
    }
}
