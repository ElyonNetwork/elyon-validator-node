// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {ElyonToken} from "../../src/bsc/ElyonToken.sol";

contract ElyonTokenTest is Test {
    ElyonToken token;
    address holder = address(0x3E1101D5b8273394C7b0B5B25bD9628cf03dA86E);

    function setUp() public {
        token = new ElyonToken(holder);
    }

    function test_metadata_and_supply() public view {
        assertEq(token.name(), "Elyon");
        assertEq(token.symbol(), "ELN");
        assertEq(token.decimals(), 18);
        assertEq(token.totalSupply(), 1_000_000_000 ether);
        assertEq(token.TOTAL_SUPPLY(), 1_000_000_000 ether);
        assertEq(token.balanceOf(holder), 1_000_000_000 ether);
    }

    function test_zero_holder_refused() public {
        vm.expectRevert("ELN: zero holder");
        new ElyonToken(address(0));
    }

    function test_no_admin_surface() public {
        // No owner, mint, pause or blacklist selectors exist: calls to them revert.
        bytes4[5] memory selectors = [bytes4(keccak256("owner()")), bytes4(keccak256("mint(address,uint256)")), bytes4(keccak256("pause()")), bytes4(keccak256("blacklist(address)")), bytes4(keccak256("transferOwnership(address)"))];
        for (uint256 i = 0; i < selectors.length; i++) {
            (bool ok, ) = address(token).call(abi.encodeWithSelector(selectors[i], address(this), 1));
            assertFalse(ok);
        }
    }

    function testFuzz_transfers_keep_supply(address to, uint256 amount) public {
        vm.assume(to != address(0) && to != holder);
        amount = bound(amount, 0, 1_000_000_000 ether);
        vm.prank(holder);
        token.transfer(to, amount);
        assertEq(token.balanceOf(to), amount);
        assertEq(token.balanceOf(holder) + token.balanceOf(to), 1_000_000_000 ether);
        assertEq(token.totalSupply(), 1_000_000_000 ether);
    }

    function test_permit() public {
        uint256 pk = 0xA11CE;
        address signer = vm.addr(pk);
        vm.prank(holder);
        token.transfer(signer, 100 ether);
        uint256 deadline = block.timestamp + 1 hours;
        bytes32 structHash = keccak256(abi.encode(keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)"), signer, address(0xBEEF), 40 ether, token.nonces(signer), deadline));
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", token.DOMAIN_SEPARATOR(), structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        token.permit(signer, address(0xBEEF), 40 ether, deadline, v, r, s);
        assertEq(token.allowance(signer, address(0xBEEF)), 40 ether);
        assertEq(token.nonces(signer), 1);
    }
}
