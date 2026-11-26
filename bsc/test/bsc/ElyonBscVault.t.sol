// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {ElyonToken} from "../../src/bsc/ElyonToken.sol";
import {ElyonBscVault} from "../../src/bsc/ElyonBscVault.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

contract ElyonBscVaultTest is Test {
    ElyonToken token;
    ElyonBscVault vault;
    address treasury = address(0x3E1101D5b8273394C7b0B5B25bD9628cf03dA86E);
    address owner = address(0xA11CE);
    address operator = address(0x0B0B);
    address guardian = address(0x6A2D);
    address user = address(0xCAFE);
    address elyonUser = address(0xE1E1);
    uint256 constant ELN = 1e18;

    event Locked(uint256 indexed nonce, address indexed sender, address indexed elyonRecipient, uint256 amount);
    event Released(bytes32 indexed elyonTransfer, address indexed recipient, uint256 amount);

    function setUp() public {
        vm.warp(1_700_000_000);
        token = new ElyonToken(treasury);
        vault = new ElyonBscVault(IERC20(address(token)), owner, operator, guardian, 10 * ELN, 1_000_000 * ELN, 1_000_000 * ELN, 2_000_000 * ELN);
        vm.prank(treasury);
        token.transfer(user, 10_000_000 * ELN);
    }

    function _fundVault(uint256 amount) internal {
        vm.prank(treasury);
        token.transfer(address(vault), amount);
    }

    function test_constructor_rules() public {
        vm.expectRevert("VAULT: zero token");
        new ElyonBscVault(IERC20(address(0)), owner, operator, guardian, 1, 2, 1, 1);
        vm.expectRevert("VAULT: zero address");
        new ElyonBscVault(IERC20(address(token)), address(0), operator, guardian, 1, 2, 1, 1);
        vm.expectRevert("VAULT: bad limits");
        new ElyonBscVault(IERC20(address(token)), owner, operator, guardian, 0, 2, 1, 1);
        vm.expectRevert("VAULT: bad limits");
        new ElyonBscVault(IERC20(address(token)), owner, operator, guardian, 3, 2, 1, 1);
        vm.expectRevert("VAULT: bad limits");
        new ElyonBscVault(IERC20(address(token)), owner, operator, guardian, 1, 2, 5, 4);
        assertEq(address(vault.token()), address(token));
        assertEq(vault.owner(), owner);
        assertEq(vault.operator(), operator);
        assertEq(vault.guardian(), guardian);
    }

    function test_lock_records_and_emits() public {
        vm.startPrank(user);
        token.approve(address(vault), 100 * ELN);
        vm.expectEmit(true, true, true, true);
        emit Locked(1, user, elyonUser, 25 * ELN);
        assertEq(vault.lock(25 * ELN, elyonUser), 1);
        assertEq(vault.lock(10 * ELN, elyonUser), 2);
        vm.stopPrank();
        assertEq(vault.lockNonce(), 2);
        assertEq(vault.totalLocked(), 35 * ELN);
        assertEq(token.balanceOf(address(vault)), 35 * ELN);
        assertEq(vault.available(), 35 * ELN);
    }

    function test_lock_rules() public {
        vm.startPrank(user);
        token.approve(address(vault), type(uint256).max);
        vm.expectRevert("VAULT: no recipient");
        vault.lock(25 * ELN, address(0));
        vm.expectRevert("VAULT: below minimum");
        vault.lock(10 * ELN - 1, elyonUser);
        vm.expectRevert("VAULT: above maximum");
        vault.lock(1_000_000 * ELN + 1, elyonUser);
        vm.stopPrank();
        vm.prank(guardian);
        vault.pause();
        vm.prank(user);
        vm.expectRevert("VAULT: paused");
        vault.lock(25 * ELN, elyonUser);
    }

    function test_lock_needs_allowance() public {
        vm.prank(user);
        vm.expectRevert();
        vault.lock(25 * ELN, elyonUser);
    }

    function test_lock_with_permit() public {
        uint256 pk = 0xB0B0;
        address signer = vm.addr(pk);
        vm.prank(treasury);
        token.transfer(signer, 100 * ELN);
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 structHash = keccak256(abi.encode(keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)"), signer, address(vault), 30 * ELN, token.nonces(signer), deadline));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, keccak256(abi.encodePacked("\x19\x01", token.DOMAIN_SEPARATOR(), structHash)));
        // A front-runner uses the permit first: the lock still goes through on the allowance it created.
        token.permit(signer, address(vault), 30 * ELN, deadline, v, r, s);
        vm.prank(signer);
        assertEq(vault.lockWithPermit(30 * ELN, elyonUser, deadline, v, r, s), 1);
        assertEq(token.balanceOf(address(vault)), 30 * ELN);
        assertEq(token.balanceOf(signer), 70 * ELN);
    }

    function test_release_pays_once() public {
        _fundVault(100 * ELN);
        bytes32 id = keccak256("elyon:lock:1");
        vm.expectEmit(true, true, false, true);
        emit Released(id, address(0xBEEF), 40 * ELN);
        vm.prank(operator);
        vault.release(id, address(0xBEEF), 40 * ELN);
        assertEq(token.balanceOf(address(0xBEEF)), 40 * ELN);
        assertEq(vault.released(id), 40 * ELN);
        assertEq(vault.totalReleased(), 40 * ELN);
        vm.prank(operator);
        vm.expectRevert("VAULT: already released");
        vault.release(id, address(0xBEEF), 40 * ELN);
    }

    function test_release_rules() public {
        _fundVault(10_000_000 * ELN);
        vm.expectRevert("VAULT: not operator");
        vault.release(keccak256("a"), address(0xBEEF), ELN);
        vm.prank(owner);
        vm.expectRevert("VAULT: not operator");
        vault.release(keccak256("a"), address(0xBEEF), ELN);
        vm.startPrank(operator);
        vm.expectRevert("VAULT: no transfer id");
        vault.release(bytes32(0), address(0xBEEF), ELN);
        vm.expectRevert("VAULT: bad recipient");
        vault.release(keccak256("a"), address(0), ELN);
        vm.expectRevert("VAULT: bad recipient");
        vault.release(keccak256("a"), address(vault), ELN);
        vm.expectRevert("VAULT: bad amount");
        vault.release(keccak256("a"), address(0xBEEF), 0);
        vm.expectRevert("VAULT: above maximum");
        vault.release(keccak256("a"), address(0xBEEF), 1_000_000 * ELN + 1);
        vm.stopPrank();
        vm.prank(guardian);
        vault.pause();
        vm.prank(operator);
        vm.expectRevert("VAULT: paused");
        vault.release(keccak256("a"), address(0xBEEF), ELN);
    }

    function test_release_needs_the_eln() public {
        _fundVault(5 * ELN);
        vm.prank(operator);
        vm.expectRevert("VAULT: not enough ELN");
        vault.release(keccak256("a"), address(0xBEEF), 6 * ELN);
    }

    function test_daily_limit_and_next_day() public {
        _fundVault(20_000_000 * ELN);
        vm.startPrank(operator);
        vault.release(keccak256("1"), address(0xBEEF), 1_000_000 * ELN);
        vault.release(keccak256("2"), address(0xBEEF), 1_000_000 * ELN);
        assertEq(vault.releasableToday(), 0);
        vm.expectRevert("VAULT: daily limit");
        vault.release(keccak256("3"), address(0xBEEF), 1);
        vm.warp(block.timestamp + 1 days);
        assertEq(vault.releasableToday(), 2_000_000 * ELN);
        vault.release(keccak256("3"), address(0xBEEF), 1_000_000 * ELN);
        vm.stopPrank();
        assertEq(token.balanceOf(address(0xBEEF)), 3_000_000 * ELN);
    }

    function test_pause_and_roles() public {
        vm.expectRevert("VAULT: not guardian");
        vault.pause();
        vm.prank(guardian);
        vault.pause();
        assertTrue(vault.paused());
        vm.prank(guardian);
        vm.expectRevert("VAULT: not owner");
        vault.unpause();
        vm.prank(owner);
        vault.unpause();
        assertFalse(vault.paused());
        vm.prank(owner);
        vault.pause();
        vm.prank(owner);
        vault.unpause();

        vm.expectRevert("VAULT: not owner");
        vault.setOperator(address(1));
        vm.startPrank(owner);
        vm.expectRevert("VAULT: zero address");
        vault.setOperator(address(0));
        vault.setOperator(address(0x0B0C));
        vault.setGuardian(address(0x6A2E));
        vault.setLimits(1 * ELN, 5 * ELN, 5 * ELN, 5 * ELN);
        vm.expectRevert("VAULT: bad limits");
        vault.setLimits(1 * ELN, 5 * ELN, 6 * ELN, 5 * ELN);
        vm.stopPrank();
        assertEq(vault.operator(), address(0x0B0C));
        assertEq(vault.guardian(), address(0x6A2E));
        assertEq(vault.maxLock(), 5 * ELN);
    }

    function test_two_step_ownership() public {
        vm.prank(owner);
        vault.transferOwnership(address(0xD00D));
        assertEq(vault.owner(), owner);
        vm.expectRevert("VAULT: not pending owner");
        vault.acceptOwnership();
        vm.prank(address(0xD00D));
        vault.acceptOwnership();
        assertEq(vault.owner(), address(0xD00D));
        assertEq(vault.pendingOwner(), address(0));
    }

    /// Locks and releases never create or destroy ELN: the vault holds exactly what was funded + locked - released.
    function testFuzz_accounting(uint256 fund, uint256[4] memory locks, uint256[4] memory releases) public {
        fund = bound(fund, 0, 5_000_000 * ELN);
        _fundVault(fund);
        vm.prank(user);
        token.approve(address(vault), type(uint256).max);
        uint256 locked;
        uint256 paid;
        for (uint256 i = 0; i < 4; i++) {
            uint256 l = bound(locks[i], 10 * ELN, 1_000_000 * ELN);
            if (token.balanceOf(user) >= l) {
                vm.prank(user);
                vault.lock(l, elyonUser);
                locked += l;
            }
            uint256 r = bound(releases[i], 1, 1_000_000 * ELN);
            if (r <= vault.available() && r <= vault.releasableToday()) {
                vm.prank(operator);
                vault.release(keccak256(abi.encode("r", i)), address(0xBEEF), r);
                paid += r;
            }
        }
        assertEq(token.balanceOf(address(vault)), fund + locked - paid);
        assertEq(vault.totalLocked(), locked);
        assertEq(vault.totalReleased(), paid);
        assertEq(token.totalSupply(), 1_000_000_000 ether);
    }
}
