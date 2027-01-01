// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {WrappedBBC} from "../src/WrappedBBC.sol";

contract WrappedBBCFuzzTest is Test {
    uint32 internal constant BBC_MAINNET_CHAIN_ID = 3_149_922_305;
    bytes32 internal constant VAULT = bytes32(uint256(0xBEEF));

    uint256 internal constant PK1 = 0x2001;
    uint256 internal constant PK2 = 0x2002;
    uint256 internal constant PK3 = 0x2003;

    WrappedBBC internal token;

    function setUp() public {
        vm.chainId(84532);
        address[] memory ops = new address[](3);
        ops[0] = vm.addr(PK1);
        ops[1] = vm.addr(PK2);
        ops[2] = vm.addr(PK3);
        token = new WrappedBBC(
            "Wrapped BBC (Base Sepolia)",
            "wBBC",
            BBC_MAINNET_CHAIN_ID,
            VAULT,
            ops,
            2,
            address(0xAD01),
            address(0x6A01)
        );
    }

    function _signPairSorted(uint256 pkA, uint256 pkB, bytes32 digest) internal pure returns (bytes[] memory sigs) {
        (uint8 vA, bytes32 rA, bytes32 sA) = vm.sign(pkA, digest);
        (uint8 vB, bytes32 rB, bytes32 sB) = vm.sign(pkB, digest);
        sigs = new bytes[](2);
        if (vm.addr(pkA) < vm.addr(pkB)) {
            sigs[0] = abi.encodePacked(rA, sA, vA);
            sigs[1] = abi.encodePacked(rB, sB, vB);
        } else {
            sigs[0] = abi.encodePacked(rB, sB, vB);
            sigs[1] = abi.encodePacked(rA, sA, vA);
        }
    }

    function testFuzz_claimAndBurnConserveSupply(
        bytes32 txId,
        uint32 eventIdx,
        uint64 lockNonce,
        address recipient,
        uint256 mintAmt,
        uint256 burnAmt,
        bytes32 bbcTo
    ) public {
        if (txId == bytes32(0)) txId = bytes32(uint256(1));
        if (recipient == address(0) || recipient == address(token)) recipient = address(0xA11CE);
        if (bbcTo == bytes32(0) || bbcTo == VAULT) bbcTo = bytes32(uint256(0xCAFE));

        mintAmt = bound(mintAmt, 1, uint256(type(uint128).max));
        burnAmt = bound(burnAmt, 1, mintAmt);

        bytes32 digest = token.claimDigest(txId, eventIdx, lockNonce, recipient, mintAmt);
        bytes[] memory sigs = _signPairSorted(PK1, PK2, digest);
        token.claim(txId, eventIdx, lockNonce, recipient, mintAmt, sigs);

        assertEq(token.balanceOf(recipient), mintAmt);
        assertEq(token.totalSupply(), token.totalMinted() - token.totalBurned());

        vm.prank(recipient);
        token.burnToBBC(bbcTo, burnAmt);

        assertEq(token.balanceOf(recipient), mintAmt - burnAmt);
        assertEq(token.totalSupply(), mintAmt - burnAmt);
        assertEq(token.totalMinted(), mintAmt);
        assertEq(token.totalBurned(), burnAmt);
        assertEq(token.totalSupply(), token.totalMinted() - token.totalBurned());
    }

    function testFuzz_tamperedFieldInvalidatesSignatures(
        bytes32 txId,
        uint32 eventIdx,
        uint64 lockNonce,
        address recipient,
        uint256 amount,
        uint8 tamperWhich
    ) public {
        if (txId == bytes32(0)) txId = bytes32(uint256(1));
        if (recipient == address(0) || recipient == address(token)) recipient = address(0xA11CE);
        amount = bound(amount, 1, uint256(type(uint128).max));
        tamperWhich = uint8(bound(tamperWhich, 0, 4));

        bytes32 digest = token.claimDigest(txId, eventIdx, lockNonce, recipient, amount);
        bytes[] memory sigs = _signPairSorted(PK1, PK3, digest);

        bytes32 tTxId = txId;
        uint32 tEventIdx = eventIdx;
        uint64 tNonce = lockNonce;
        address tTo = recipient;
        uint256 tAmt = amount;

        if (tamperWhich == 0) tTxId = bytes32(uint256(txId) ^ 1);
        else if (tamperWhich == 1) tEventIdx = eventIdx ^ 1;
        else if (tamperWhich == 2) tNonce = lockNonce ^ 1;
        else if (tamperWhich == 3) tTo = recipient == address(0xBEEF) ? address(0xCAFE) : address(0xBEEF);
        else tAmt = amount == 1 ? 2 : amount - 1;

        if (tTxId == bytes32(0)) tTxId = bytes32(uint256(2));

        vm.expectRevert();
        token.claim(tTxId, tEventIdx, tNonce, tTo, tAmt, sigs);
    }
}
