// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {WrappedBBC} from "../src/WrappedBBC.sol";

contract WrappedBBCTest is Test {
    uint32 internal constant BBC_MAINNET_CHAIN_ID = 3_149_922_305; // 0xBBC00001
    bytes32 internal constant VAULT = bytes32(uint256(0xBEEF));
    bytes32 internal constant BBC_RECIPIENT = bytes32(uint256(0xCAFE));

    // secp256k1 curve order for malleability test
    uint256 internal constant SECP256K1_N =
        0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;

    // Throwaway test keys only.
    uint256 internal constant PK1 = 0x1001;
    uint256 internal constant PK2 = 0x1002;
    uint256 internal constant PK3 = 0x1003;
    uint256 internal constant PK4 = 0x1004;
    uint256 internal constant PK_STRANGER = 0x9999;

    address internal op1;
    address internal op2;
    address internal op3;
    address internal op4;
    address internal admin = address(0xAD01);
    address internal guardian = address(0x6A01);
    address internal alice = address(0xA11CE);
    address internal relayer = address(0xBE1A);

    WrappedBBC internal token;

    function setUp() public {
        vm.chainId(84532); // Base Sepolia
        op1 = vm.addr(PK1);
        op2 = vm.addr(PK2);
        op3 = vm.addr(PK3);
        op4 = vm.addr(PK4);

        address[] memory ops = new address[](3);
        ops[0] = op1;
        ops[1] = op2;
        ops[2] = op3;

        token = new WrappedBBC(
            "Wrapped BBC (Base Sepolia)",
            "wBBC",
            BBC_MAINNET_CHAIN_ID,
            VAULT,
            ops,
            2,
            admin,
            guardian
        );
    }

    // -------------------------------------------------------------------------
    // Helpers
    // -------------------------------------------------------------------------

    function _signRaw(uint256 pk, bytes32 digest) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }

    function _signPairSorted(
        uint256 pkA,
        uint256 pkB,
        bytes32 digest
    ) internal pure returns (bytes[] memory sigs) {
        address a = vm.addr(pkA);
        address b = vm.addr(pkB);
        sigs = new bytes[](2);
        if (a < b) {
            sigs[0] = _signRaw(pkA, digest);
            sigs[1] = _signRaw(pkB, digest);
        } else {
            sigs[0] = _signRaw(pkB, digest);
            sigs[1] = _signRaw(pkA, digest);
        }
    }

    function _claim(
        bytes32 txId,
        uint32 eventIdx,
        uint64 lockNonce,
        address to,
        uint256 amount,
        uint256 pkA,
        uint256 pkB
    ) internal {
        bytes32 digest = token.claimDigest(txId, eventIdx, lockNonce, to, amount);
        bytes[] memory sigs = _signPairSorted(pkA, pkB, digest);
        token.claim(txId, eventIdx, lockNonce, to, amount, sigs);
    }

    // -------------------------------------------------------------------------
    // Metadata & Constructor
    // -------------------------------------------------------------------------

    function test_metadataAndInitialState() public view {
        assertEq(token.decimals(), 18);
        assertEq(token.bbcChainId(), BBC_MAINNET_CHAIN_ID);
        assertEq(token.bbcVault(), VAULT);
        assertEq(token.threshold(), 2);
        assertEq(token.operatorCount(), 3);
        assertTrue(token.isOperator(op1));
        assertTrue(token.isOperator(op2));
        assertTrue(token.isOperator(op3));
        assertTrue(token.hasRole(token.DEFAULT_ADMIN_ROLE(), admin));
        assertTrue(token.hasRole(token.PAUSER_ROLE(), admin));
        assertTrue(token.hasRole(token.PAUSER_ROLE(), guardian));
        assertFalse(token.hasRole(token.DEFAULT_ADMIN_ROLE(), guardian));
    }

    function test_constructorRejectsBadParams() public {
        address[] memory ops = new address[](3);
        ops[0] = op1;
        ops[1] = op2;
        ops[2] = op3;

        vm.expectRevert(WrappedBBC.ZeroBbcChainId.selector);
        new WrappedBBC("w", "w", 0, VAULT, ops, 2, admin, guardian);

        vm.expectRevert(WrappedBBC.ZeroBbcVault.selector);
        new WrappedBBC("w", "w", BBC_MAINNET_CHAIN_ID, bytes32(0), ops, 2, admin, guardian);

        vm.expectRevert(WrappedBBC.ZeroAddress.selector);
        new WrappedBBC("w", "w", BBC_MAINNET_CHAIN_ID, VAULT, ops, 2, address(0), guardian);

        vm.expectRevert(WrappedBBC.ZeroAddress.selector);
        new WrappedBBC("w", "w", BBC_MAINNET_CHAIN_ID, VAULT, ops, 2, admin, address(0));

        vm.expectRevert(WrappedBBC.InvalidThreshold.selector);
        new WrappedBBC("w", "w", BBC_MAINNET_CHAIN_ID, VAULT, ops, 1, admin, guardian);

        vm.expectRevert(WrappedBBC.InvalidThreshold.selector);
        new WrappedBBC("w", "w", BBC_MAINNET_CHAIN_ID, VAULT, ops, 4, admin, guardian);

        // Duplicate operator
        address[] memory dup = new address[](2);
        dup[0] = op1;
        dup[1] = op1;
        vm.expectRevert(abi.encodeWithSelector(WrappedBBC.OperatorAlreadyActive.selector, op1));
        new WrappedBBC("w", "w", BBC_MAINNET_CHAIN_ID, VAULT, dup, 2, admin, guardian);

        // Zero operator
        address[] memory z = new address[](2);
        z[0] = op1;
        z[1] = address(0);
        vm.expectRevert(WrappedBBC.ZeroAddress.selector);
        new WrappedBBC("w", "w", BBC_MAINNET_CHAIN_ID, VAULT, z, 2, admin, guardian);
    }

    // -------------------------------------------------------------------------
    // Claim: Happy Paths & Front-Running Safety
    // -------------------------------------------------------------------------

    function test_claimWithTwoSortedSignatures() public {
        bytes32 txId = keccak256("lock-tx-1");
        bytes32 claimId = token.computeClaimId(txId, 0);

        vm.expectEmit(true, true, true, true);
        emit WrappedBBC.Claimed(claimId, txId, 0, 1, alice, 10 ether);

        _claim(txId, 0, 1, alice, 10 ether, PK1, PK2);

        assertEq(token.balanceOf(alice), 10 ether);
        assertEq(token.totalSupply(), 10 ether);
        assertEq(token.totalMinted(), 10 ether);
        assertTrue(token.isClaimed(txId, 0));
        assertFalse(token.isClaimed(txId, 1));
    }

    function test_claimFrontRunStillPaysFixedRecipient() public {
        bytes32 txId = keccak256("lock-tx-frontrun");
        bytes32 digest = token.claimDigest(txId, 2, 7, alice, 25 ether);
        bytes[] memory sigs = _signPairSorted(PK2, PK3, digest);

        // Relayer / front-runner submits the tx, but tokens MUST go to alice.
        vm.prank(relayer);
        token.claim(txId, 2, 7, alice, 25 ether, sigs);

        assertEq(token.balanceOf(alice), 25 ether);
        assertEq(token.balanceOf(relayer), 0);
    }

    function test_claimSameTxDifferentEventIndexAllowed() public {
        bytes32 txId = keccak256("multi-event-tx");
        _claim(txId, 0, 1, alice, 5 ether, PK1, PK2);
        _claim(txId, 1, 2, alice, 7 ether, PK2, PK3);
        assertEq(token.balanceOf(alice), 12 ether);
    }

    // -------------------------------------------------------------------------
    // Claim: Replay, Signature & Domain-Separation Security
    // -------------------------------------------------------------------------

    function test_claimRejectsReplay() public {
        bytes32 txId = keccak256("lock-tx-replay");
        bytes32 digest = token.claimDigest(txId, 0, 1, alice, 10 ether);
        bytes[] memory sigs = _signPairSorted(PK1, PK2, digest);
        token.claim(txId, 0, 1, alice, 10 ether, sigs);

        bytes32 claimId = token.computeClaimId(txId, 0);
        vm.expectRevert(abi.encodeWithSelector(WrappedBBC.AlreadyClaimed.selector, claimId));
        token.claim(txId, 0, 1, alice, 10 ether, sigs);
    }

    function test_claimRejectsUnsortedAndDuplicateSigners() public {
        bytes32 txId = keccak256("lock-tx-order");
        bytes32 digest = token.claimDigest(txId, 0, 1, alice, 10 ether);
        bytes[] memory sorted = _signPairSorted(PK1, PK2, digest);

        // Reverse order
        bytes[] memory reversed = new bytes[](2);
        reversed[0] = sorted[1];
        reversed[1] = sorted[0];
        vm.expectRevert();
        token.claim(txId, 0, 1, alice, 10 ether, reversed);

        // Duplicate signer
        bytes[] memory dup = new bytes[](2);
        dup[0] = sorted[0];
        dup[1] = sorted[0];
        vm.expectRevert();
        token.claim(txId, 0, 1, alice, 10 ether, dup);
    }

    function test_claimRejectsHighSMalleability() public {
        bytes32 txId = keccak256("lock-tx-malleable");
        bytes32 digest = token.claimDigest(txId, 0, 1, alice, 10 ether);

        (uint8 v1, bytes32 r1, bytes32 s1) = vm.sign(PK1, digest);
        uint256 highS = SECP256K1_N - uint256(s1);
        uint8 flippedV = v1 == 27 ? 28 : 27;
        bytes memory malleableSig = abi.encodePacked(r1, bytes32(highS), flippedV);
        bytes memory goodSig2 = _signRaw(PK2, digest);

        bytes[] memory sigs = new bytes[](2);
        if (op1 < op2) {
            sigs[0] = malleableSig;
            sigs[1] = goodSig2;
        } else {
            sigs[0] = goodSig2;
            sigs[1] = malleableSig;
        }

        vm.expectRevert(
            abi.encodeWithSelector(ECDSA.ECDSAInvalidSignatureS.selector, bytes32(highS))
        );
        token.claim(txId, 0, 1, alice, 10 ether, sigs);
    }

    function test_claimRejectsNonOperatorAndBadSigCounts() public {
        bytes32 txId = keccak256("lock-tx-nonop");
        bytes32 digest = token.claimDigest(txId, 0, 1, alice, 10 ether);

        // Stranger signature
        bytes[] memory badSigs = _signPairSorted(PK1, PK_STRANGER, digest);
        vm.expectRevert(
            abi.encodeWithSelector(WrappedBBC.InvalidSigner.selector, vm.addr(PK_STRANGER))
        );
        token.claim(txId, 0, 1, alice, 10 ether, badSigs);

        // Too few signatures
        bytes[] memory oneSig = new bytes[](1);
        oneSig[0] = _signRaw(PK1, digest);
        vm.expectRevert(WrappedBBC.InvalidSignatureCount.selector);
        token.claim(txId, 0, 1, alice, 10 ether, oneSig);

        // Too many signatures (!= threshold, L-3)
        bytes[] memory threeSigs = new bytes[](3);
        vm.expectRevert(WrappedBBC.InvalidSignatureCount.selector);
        token.claim(txId, 0, 1, alice, 10 ether, threeSigs);
    }

    function test_claimDomainSeparationAcrossChainIdContractAndBbcChainId() public {
        bytes32 txId = keccak256("lock-tx-domain");
        bytes32 digestSepolia = token.claimDigest(txId, 0, 1, alice, 10 ether);
        bytes[] memory sigsSepolia = _signPairSorted(PK1, PK2, digestSepolia);

        // 1. Different EVM chain id (Base Mainnet 8453 vs Base Sepolia 84532)
        vm.chainId(8453);
        bytes32 digestMainnet = token.claimDigest(txId, 0, 1, alice, 10 ether);
        assertTrue(digestSepolia != digestMainnet);
        vm.expectRevert();
        token.claim(txId, 0, 1, alice, 10 ether, sigsSepolia);

        // 2. Different verifying contract on same chain
        vm.chainId(84532);
        address[] memory ops = new address[](3);
        ops[0] = op1;
        ops[1] = op2;
        ops[2] = op3;
        WrappedBBC otherToken = new WrappedBBC(
            "Wrapped BBC (Base Sepolia)",
            "wBBC",
            BBC_MAINNET_CHAIN_ID,
            VAULT,
            ops,
            2,
            admin,
            guardian
        );
        assertTrue(otherToken.claimDigest(txId, 0, 1, alice, 10 ether) != digestSepolia);
        vm.expectRevert();
        otherToken.claim(txId, 0, 1, alice, 10 ether, sigsSepolia);

        // 3. Different BBC chain id (regtest 0xBBC00003 vs mainnet 0xBBC00001)
        WrappedBBC regtestToken = new WrappedBBC(
            "Wrapped BBC (Regtest)",
            "wBBC",
            0xBBC00003,
            VAULT,
            ops,
            2,
            admin,
            guardian
        );
        assertTrue(regtestToken.claimDigest(txId, 0, 1, alice, 10 ether) != digestSepolia);
        vm.expectRevert();
        regtestToken.claim(txId, 0, 1, alice, 10 ether, sigsSepolia);
    }

    function test_claimRejectsInvalidInputsAndCaps() public {
        bytes32 txId = keccak256("lock-tx-inputs");
        bytes[] memory empty = new bytes[](2);

        vm.expectRevert(WrappedBBC.ZeroTxId.selector);
        token.claim(bytes32(0), 0, 1, alice, 1 ether, empty);

        vm.expectRevert(WrappedBBC.InvalidRecipient.selector);
        token.claim(txId, 0, 1, address(0), 1 ether, empty);

        vm.expectRevert(WrappedBBC.InvalidRecipient.selector);
        token.claim(txId, 0, 1, address(token), 1 ether, empty);

        vm.expectRevert(WrappedBBC.InvalidAmount.selector);
        token.claim(txId, 0, 1, alice, 0, empty);

        _claim(txId, 0, 1, alice, 100 ether + 1, PK1, PK2);
        assertEq(token.balanceOf(alice), 100 ether + 1);
    }

    function test_dailyMintIsUnlimitedWhileEmergencyLimitOff() public {
        for (uint256 i; i < 10; i++) {
            _claim(keccak256(abi.encode("day1", i)), 0, uint64(i), alice, 100 ether, PK1, PK2);
        }
        _claim(keccak256("day1-over"), 0, 10, alice, 5_000 ether, PK1, PK2);
        assertEq(token.totalSupply(), 6_000 ether);
        vm.warp(vm.getBlockTimestamp() + 1 days);
        _claim(keccak256("day2"), 0, 11, alice, 5_000 ether, PK1, PK2);
        assertEq(token.totalSupply(), 11_000 ether);
    }

    // -------------------------------------------------------------------------
    // Burn-to-BBC
    // -------------------------------------------------------------------------

    function test_burnToBBCEmitsBurnIdAndUpdatesAccounting() public {
        _claim(keccak256("for-burn"), 0, 1, alice, 50 ether, PK1, PK2);
        bytes32 expectedBurnId = token.computeBurnId(0);

        vm.expectEmit(true, true, true, true);
        emit WrappedBBC.Burned(0, expectedBurnId, alice, BBC_RECIPIENT, 20 ether);

        vm.prank(alice);
        token.burnToBBC(BBC_RECIPIENT, 20 ether);

        assertEq(token.balanceOf(alice), 30 ether);
        assertEq(token.totalSupply(), 30 ether);
        assertEq(token.totalMinted(), 50 ether);
        assertEq(token.totalBurned(), 20 ether);
        assertEq(token.burnNonce(), 1);
    }

    function test_burnToBBCRejectsInvalidRecipientAndCaps() public {
        _claim(keccak256("for-burn-caps"), 0, 1, alice, 100 ether, PK1, PK2);
        _claim(keccak256("for-burn-caps-2"), 0, 2, alice, 50 ether, PK1, PK2);

        vm.startPrank(alice);
        vm.expectRevert(WrappedBBC.InvalidRecipient.selector);
        token.burnToBBC(bytes32(0), 1 ether);

        // Cannot burn to the vault address itself (vault rejects self-release!)
        vm.expectRevert(WrappedBBC.InvalidRecipient.selector);
        token.burnToBBC(VAULT, 1 ether);

        vm.expectRevert(WrappedBBC.InvalidAmount.selector);
        token.burnToBBC(BBC_RECIPIENT, 0);

        token.burnToBBC(BBC_RECIPIENT, 100 ether + 1);
        vm.stopPrank();
        assertEq(token.balanceOf(alice), 50 ether - 1);
    }

    // -------------------------------------------------------------------------
    // Pause & Role Governance
    // -------------------------------------------------------------------------

    function test_guardianCanPauseOnlyAdminCanUnpause() public {
        bytes32 pauserRole = token.PAUSER_ROLE();
        bytes32 adminRole = token.DEFAULT_ADMIN_ROLE();

        vm.prank(alice);
        vm.expectRevert(
            abi.encodeWithSelector(
                IAccessControl.AccessControlUnauthorizedAccount.selector,
                alice,
                pauserRole
            )
        );
        token.pause();

        vm.prank(guardian);
        token.pause();
        assertTrue(token.paused());

        // Claim and burn revert while paused
        bytes32 txId = keccak256("paused-claim");
        bytes32 digest = token.claimDigest(txId, 0, 1, alice, 1 ether);
        bytes[] memory sigs = _signPairSorted(PK1, PK2, digest);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        token.claim(txId, 0, 1, alice, 1 ether, sigs);

        // Guardian CANNOT unpause
        vm.prank(guardian);
        vm.expectRevert(
            abi.encodeWithSelector(
                IAccessControl.AccessControlUnauthorizedAccount.selector,
                guardian,
                adminRole
            )
        );
        token.unpause();

        // Admin CAN unpause
        vm.prank(admin);
        token.unpause();
        assertFalse(token.paused());

        // Any 1-of-3 active operator can trigger emergency pause (M-6), but cannot unpause
        vm.prank(op1);
        token.pause();
        assertTrue(token.paused());

        vm.prank(op1);
        vm.expectRevert(
            abi.encodeWithSelector(
                IAccessControl.AccessControlUnauthorizedAccount.selector,
                op1,
                adminRole
            )
        );
        token.unpause();

        vm.prank(admin);
        token.unpause();
        assertFalse(token.paused());

        token.claim(txId, 0, 1, alice, 1 ether, sigs);
        assertEq(token.balanceOf(alice), 1 ether);
    }

    function test_operatorRotationPermanentlyRevokesOldKey() public {
        vm.prank(admin);
        token.rotateOperator(op3, op4);

        assertFalse(token.isOperator(op3));
        assertTrue(token.revokedOperator(op3));
        assertTrue(token.isOperator(op4));
        assertEq(token.operatorCount(), 3);

        // Old operator signature now rejected
        bytes32 txId = keccak256("after-rotate");
        bytes32 digest = token.claimDigest(txId, 0, 1, alice, 5 ether);
        bytes[] memory oldSigs = _signPairSorted(PK1, PK3, digest);
        vm.expectRevert(abi.encodeWithSelector(WrappedBBC.InvalidSigner.selector, op3));
        token.claim(txId, 0, 1, alice, 5 ether, oldSigs);

        // New operator signature works
        bytes[] memory newSigs = _signPairSorted(PK1, PK4, digest);
        token.claim(txId, 0, 1, alice, 5 ether, newSigs);
        assertEq(token.balanceOf(alice), 5 ether);

        // Re-adding revoked op3 (A -> B -> A) is permanently blocked
        vm.prank(admin);
        vm.expectRevert(abi.encodeWithSelector(WrappedBBC.OperatorPermanentlyRevoked.selector, op3));
        token.addOperator(op3);
    }

    function test_removeOperatorPreservesThresholdAndAdminCannotRenounce() public {
        vm.startPrank(admin);
        token.removeOperator(op3);
        assertEq(token.operatorCount(), 2);

        // Cannot drop operatorCount below threshold (2)
        vm.expectRevert(WrappedBBC.InvalidThreshold.selector);
        token.removeOperator(op2);

        // Cannot lower threshold below 2
        vm.expectRevert(WrappedBBC.InvalidThreshold.selector);
        token.setThreshold(1);

        // Cannot renounce DEFAULT_ADMIN_ROLE
        bytes32 adminRole = token.DEFAULT_ADMIN_ROLE();
        vm.expectRevert(WrappedBBC.DefaultAdminRenounceDisabled.selector);
        token.renounceRole(adminRole, admin);
        vm.stopPrank();
    }
}
