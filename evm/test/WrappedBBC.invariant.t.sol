// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {StdInvariant} from "forge-std/StdInvariant.sol";
import {WrappedBBC} from "../src/WrappedBBC.sol";

contract BridgeHandler is Test {
    WrappedBBC public immutable token;
    uint256 internal immutable pk1;
    uint256 internal immutable pk2;
    uint256 internal immutable pk3;
    address internal immutable admin;
    address internal immutable guardian;

    // Cross-chain ghost ledger simulating the BBC vault.
    uint256 public ghostLockedOnBBC;
    uint256 public ghostReleasedOnBBC;
    uint64 public ghostLockSeq;

    address[] public actors;
    bytes32[] public claimedIds;

    // BR1-8: adversarial bookkeeping.
    uint256 internal constant PK4 = 0x3004; // spare key used for rotations
    uint256 internal constant PK_STRANGER = 0x3999;
    struct Lock { bytes32 txId; uint32 idx; uint64 nonce; address to; uint256 amount; }
    Lock[] public locks;
    mapping(address => uint256) public pkOf;
    address[] public activeOps;
    address[] public revokedOps;
    address[] public spareOps;
    address public currentAdmin;
    uint256 public ghostMintedFromSuccess;
    uint256 public ghostSuccessfulClaims;
    // Call counters prove the adversarial paths are actually exercised.
    mapping(bytes32 => uint256) public calls;
    mapping(bytes32 => uint256) public unexpectedSuccess;

    constructor(
        WrappedBBC _token,
        uint256 _pk1,
        uint256 _pk2,
        uint256 _pk3,
        address _admin,
        address _guardian
    ) {
        token = _token;
        pk1 = _pk1;
        pk2 = _pk2;
        pk3 = _pk3;
        admin = _admin;
        guardian = _guardian;
        actors.push(address(0xA001));
        actors.push(address(0xA002));
        actors.push(address(0xA003));
        actors.push(address(0xA004));
        pkOf[vm.addr(pk1)] = pk1;
        pkOf[vm.addr(pk2)] = pk2;
        pkOf[vm.addr(pk3)] = pk3;
        pkOf[vm.addr(PK4)] = PK4;
        activeOps.push(vm.addr(pk1));
        activeOps.push(vm.addr(pk2));
        activeOps.push(vm.addr(pk3));
        spareOps.push(vm.addr(PK4));
        currentAdmin = admin;
    }

    function _claimLock(Lock memory l, uint256 amount, bytes[] memory sigs) internal {
        token.claim(l.txId, l.idx, l.nonce, l.to, amount, sigs);
    }

    function revokedCount() external view returns (uint256) { return revokedOps.length; }
    function lockCount() external view returns (uint256) { return locks.length; }

    function actorCount() external view returns (uint256) {
        return actors.length;
    }

    function claimedIdCount() external view returns (uint256) {
        return claimedIds.length;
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

    /// @notice Simulates a finalized BBC VaultLocked event followed by an EVM claim.
    function lockAndClaim(uint256 actorSeed, uint256 amount, uint256 pairSeed) external {
        if (token.paused()) return;
        amount = bound(amount, 1, uint256(1000 ether));

        Lock memory l;
        l.to = actors[actorSeed % actors.length];
        l.nonce = ghostLockSeq++;
        l.txId = keccak256(abi.encode("bbc-lock", l.nonce));
        l.idx = 0;

        // Honest-majority operators only sign after BBC lock is finalized.
        ghostLockedOnBBC += amount;

        bytes32 digest = token.claimDigest(l.txId, l.idx, l.nonce, l.to, amount);
        uint256 n = activeOps.length;
        uint256 a = pairSeed % n;
        uint256 b = (a + 1 + ((pairSeed / n) % (n - 1))) % n;
        bytes[] memory all = _signPairSorted(pkOf[activeOps[a]], pkOf[activeOps[b]], digest);
        uint256 need = token.threshold();
        if (need > all.length) return;
        bytes[] memory sigs = new bytes[](need);
        for (uint256 i; i < need; i++) sigs[i] = all[i];

        uint256 before = token.totalMinted();
        _claimLock(l, amount, sigs);
        ghostMintedFromSuccess += token.totalMinted() - before;
        ghostSuccessfulClaims++;
        claimedIds.push(token.computeClaimId(l.txId, l.idx));
        l.amount = amount;
        locks.push(l);
    }

    // ----- BR1-8 adversarial actions: each must fail and must not change supply -----

    function _expectFail(bytes32 name, bool ok) internal {
        calls[name]++;
        if (ok) unexpectedSuccess[name]++;
    }

    /// @notice Replay an already claimed lock.
    function replayClaimedLock(uint256 seed) external {
        if (locks.length == 0 || token.paused()) return;
        Lock memory l = locks[seed % locks.length];
        bytes32 digest = token.claimDigest(l.txId, l.idx, l.nonce, l.to, l.amount);
        bytes[] memory sigs = _signPairSorted(pkOf[activeOps[0]], pkOf[activeOps[1]], digest);
        uint256 before = token.totalSupply();
        (bool ok,) = address(token).call(abi.encodeCall(WrappedBBC.claim, (l.txId, l.idx, l.nonce, l.to, l.amount, sigs)));
        _expectFail("replay", ok);
        assertEq(token.totalSupply(), before);
    }

    /// @notice A new lock signed by one operator plus a non-operator.
    function claimWithStrangerSignature(uint256 actorSeed, uint256 amount) external {
        if (token.paused()) return;
        amount = bound(amount, 1, uint256(1000 ether));
        address to = actors[actorSeed % actors.length];
        bytes32 txId = keccak256(abi.encode("bbc-stranger", ghostLockSeq, amount));
        bytes32 digest = token.claimDigest(txId, 0, ghostLockSeq, to, amount);
        bytes[] memory sigs = _signPairSorted(pkOf[activeOps[0]], PK_STRANGER, digest);
        uint256 before = token.totalSupply();
        (bool ok,) = address(token).call(abi.encodeCall(WrappedBBC.claim, (txId, uint32(0), ghostLockSeq, to, amount, sigs)));
        _expectFail("stranger", ok);
        assertEq(token.totalSupply(), before);
    }

    /// @notice Valid signatures in the wrong order, duplicated, or the wrong count.
    function claimWithBadSignatureShape(uint256 actorSeed, uint256 kind) external {
        if (token.paused()) return;
        address to = actors[actorSeed % actors.length];
        bytes32 txId = keccak256(abi.encode("bbc-shape", ghostLockSeq, kind));
        bytes32 digest = token.claimDigest(txId, 0, ghostLockSeq, to, 1 ether);
        bytes[] memory sorted = _signPairSorted(pkOf[activeOps[0]], pkOf[activeOps[1]], digest);
        bytes[] memory sigs;
        kind = kind % 3;
        if (kind == 0) { sigs = new bytes[](2); sigs[0] = sorted[1]; sigs[1] = sorted[0]; }
        else if (kind == 1) { sigs = new bytes[](2); sigs[0] = sorted[0]; sigs[1] = sorted[0]; }
        else { sigs = new bytes[](3); sigs[0] = sorted[0]; sigs[1] = sorted[1]; sigs[2] = sorted[0]; }
        uint256 before = token.totalSupply();
        (bool ok,) = address(token).call(abi.encodeCall(WrappedBBC.claim, (txId, uint32(0), ghostLockSeq, to, uint256(1 ether), sigs)));
        _expectFail("shape", ok);
        assertEq(token.totalSupply(), before);
    }

    /// @notice Signatures over a claim whose recipient or amount was changed afterwards.
    function claimWithTamperedFields(uint256 actorSeed, uint256 amount) external {
        if (token.paused()) return;
        amount = bound(amount, 2, uint256(1000 ether));
        address to = actors[actorSeed % actors.length];
        bytes32 txId = keccak256(abi.encode("bbc-tamper", ghostLockSeq, amount));
        bytes32 digest = token.claimDigest(txId, 0, ghostLockSeq, to, amount);
        bytes[] memory sigs = _signPairSorted(pkOf[activeOps[1]], pkOf[activeOps[2 % activeOps.length]], digest);
        uint256 before = token.totalSupply();
        (bool ok,) = address(token).call(
            abi.encodeCall(WrappedBBC.claim, (txId, uint32(0), ghostLockSeq, actors[(actorSeed + 1) % actors.length], amount - 1, sigs))
        );
        _expectFail("tamper", ok);
        assertEq(token.totalSupply(), before);
    }

    /// @notice A non-admin tries admin-only functions.
    function nonAdminCallsAdminFunctions(uint256 callerSeed, uint256 which) external {
        address caller = actors[callerSeed % actors.length];
        if (caller == currentAdmin) return;
        which = which % 5;
        bytes memory data;
        if (which == 0) data = abi.encodeCall(WrappedBBC.unpause, ());
        else if (which == 1) data = abi.encodeCall(WrappedBBC.addOperator, (vm.addr(PK_STRANGER)));
        else if (which == 2) data = abi.encodeCall(WrappedBBC.removeOperator, (activeOps[0]));
        else if (which == 3) data = abi.encodeCall(WrappedBBC.rotateOperator, (activeOps[0], vm.addr(PK_STRANGER)));
        else data = abi.encodeCall(WrappedBBC.setThreshold, (3));
        vm.prank(caller);
        (bool ok,) = address(token).call(data);
        _expectFail("nonAdmin", ok);
    }

    /// @notice Admin rotates one active operator to a spare key; the old key is revoked forever.
    function adminRotatesOperator(uint256 which) external {
        if (spareOps.length == 0) return;
        uint256 i = which % activeOps.length;
        address oldOp = activeOps[i];
        address newOp = spareOps[spareOps.length - 1];
        vm.prank(currentAdmin);
        (bool ok,) = address(token).call(abi.encodeCall(WrappedBBC.rotateOperator, (oldOp, newOp)));
        calls["rotate"]++;
        // Rotating to a previously revoked key must fail; any other failure is unexpected.
        if (!ok) { if (!token.revokedOperator(newOp)) unexpectedSuccess["rotateFailed"]++; return; }
        if (token.revokedOperator(newOp)) { unexpectedSuccess["rotateFailed"]++; return; }
        spareOps.pop();
        activeOps[i] = newOp;
        revokedOps.push(oldOp);
        spareOps.push(oldOp); // a revoked key offered again later must be rejected
    }

    /// @notice Admin tries to re-add a revoked key (A -> B -> A must be blocked).
    function adminTriesReaddRevoked(uint256 seed) external {
        if (revokedOps.length == 0) return;
        address r = revokedOps[seed % revokedOps.length];
        vm.prank(currentAdmin);
        (bool ok,) = address(token).call(abi.encodeCall(WrappedBBC.addOperator, (r)));
        _expectFail("readdRevoked", ok);
    }

    /// @notice Admin changes the threshold within or outside the valid range.
    function adminSetsThreshold(uint256 t) external {
        t = bound(t, 0, 5);
        vm.prank(currentAdmin);
        (bool ok,) = address(token).call(abi.encodeCall(WrappedBBC.setThreshold, (t)));
        calls["setThreshold"]++;
        bool valid = t >= 2 && t <= token.operatorCount();
        if (ok != valid) unexpectedSuccess["setThresholdWrong"]++;
    }

    /// @notice Admin removes an operator when possible; never below threshold.
    function adminRemovesOperator(uint256 which) external {
        address op = activeOps[which % activeOps.length];
        uint256 countBefore = token.operatorCount();
        vm.prank(currentAdmin);
        (bool ok,) = address(token).call(abi.encodeCall(WrappedBBC.removeOperator, (op)));
        calls["remove"]++;
        if (ok) {
            assertEq(token.operatorCount(), countBefore - 1);
            for (uint256 i; i < activeOps.length; i++) {
                if (activeOps[i] == op) { activeOps[i] = activeOps[activeOps.length - 1]; activeOps.pop(); break; }
            }
            revokedOps.push(op);
        } else {
            assertEq(token.operatorCount(), countBefore);
        }
    }

    /// @notice Simulates a user burning wBBC to redeem BBC on the vault.
    function burnAndRelease(uint256 actorSeed, uint256 amount, uint256 bbcToSeed) external {
        if (token.paused()) return;
        address from = actors[actorSeed % actors.length];
        uint256 bal = token.balanceOf(from);
        if (bal == 0) return;

        uint256 maxBurn = bal;
        amount = bound(amount, 1, maxBurn);
        bytes32 bbcTo = keccak256(abi.encode("bbc-addr", bbcToSeed));
        if (bbcTo == bytes32(0) || bbcTo == token.bbcVault()) bbcTo = bytes32(uint256(0xCAFE));

        vm.prank(from);
        token.burnToBBC(bbcTo, amount);

        // Vault releases at most what was burned.
        ghostReleasedOnBBC += amount;
    }

    /// @notice Simulates ERC-20 transfers between actors.
    function transferBetweenActors(uint256 fromSeed, uint256 toSeed, uint256 amount) external {
        address from = actors[fromSeed % actors.length];
        address to = actors[toSeed % actors.length];
        uint256 bal = token.balanceOf(from);
        if (bal == 0) return;
        amount = bound(amount, 1, bal);
        vm.prank(from);
        bool ok = token.transfer(to, amount);
        assertTrue(ok);
    }

    /// @notice Advances time across UTC days.
    function warpTime(uint256 delta) external {
        delta = bound(delta, 1, 2 days);
        vm.warp(vm.getBlockTimestamp() + delta);
    }

    /// @notice Exercises pause / unpause governance.
    function togglePause() external {
        if (token.paused()) {
            vm.prank(admin);
            token.unpause();
        } else {
            vm.prank(guardian);
            token.pause();
        }
    }
}

contract WrappedBBCInvariantTest is StdInvariant, Test {
    uint32 internal constant BBC_MAINNET_CHAIN_ID = 3_149_922_305;
    bytes32 internal constant VAULT = bytes32(uint256(0xBEEF));

    uint256 internal constant PK1 = 0x3001;
    uint256 internal constant PK2 = 0x3002;
    uint256 internal constant PK3 = 0x3003;

    WrappedBBC internal token;
    BridgeHandler internal handler;

    function setUp() public {
        vm.chainId(84532);
        address[] memory ops = new address[](3);
        ops[0] = vm.addr(PK1);
        ops[1] = vm.addr(PK2);
        ops[2] = vm.addr(PK3);

        address admin = address(0xAD01);
        address guardian = address(0x6A01);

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

        handler = new BridgeHandler(token, PK1, PK2, PK3, admin, guardian);
        targetContract(address(handler));
    }

    /// @notice Core supply conservation: totalSupply == totalMinted - totalBurned.
    function invariant_supplyEqualsMintedMinusBurned() public view {
        assertEq(token.totalSupply(), token.totalMinted() - token.totalBurned());
    }

    /// @notice Cross-chain backing invariant: minted <= locked and totalSupply <= vault balance.
    function invariant_mintedNeverExceedsLocked() public view {
        assertLe(token.totalMinted(), handler.ghostLockedOnBBC());
        assertLe(token.totalSupply(), handler.ghostLockedOnBBC() - handler.ghostReleasedOnBBC());
    }

    /// @notice Sum of all actor balances equals totalSupply.
    function invariant_sumOfBalancesEqualsTotalSupply() public view {
        uint256 sum;
        uint256 n = handler.actorCount();
        for (uint256 i; i < n; i++) {
            sum += token.balanceOf(handler.actors(i));
        }
        assertEq(sum, token.totalSupply());
    }

    /// @notice Emergency limits stay off unless guardian or admin enables them.
    function invariant_emergencyLimitsDefaultOff() public view {
        (uint208 mintLimit, uint208 burnLimit) = token.emergencyLimits();
        assertEq(mintLimit, 0);
        assertEq(burnLimit, 0);
    }

    /// @notice Operator threshold invariant always holds.
    function invariant_operatorThresholdValid() public view {
        assertGe(token.threshold(), 2);
        assertLe(token.threshold(), token.operatorCount());
        assertLe(token.operatorCount(), token.MAX_OPERATORS());
    }

    /// @notice BR1-8: totalMinted equals the sum of amounts from claims that actually succeeded.
    function invariant_mintedEqualsSuccessfulClaims() public view {
        assertEq(token.totalMinted(), handler.ghostMintedFromSuccess());
    }

    /// @notice BR1-8: no adversarial action ever succeeded unexpectedly.
    function invariant_adversarialActionsNeverSucceed() public view {
        for (uint256 i; i < ADV.length; i++) {
            assertEq(handler.unexpectedSuccess(ADV[i]), 0);
        }
    }

    bytes32[] internal ADV = [
        bytes32("replay"), bytes32("stranger"), bytes32("shape"), bytes32("tamper"), bytes32("nonAdmin"),
        bytes32("readdRevoked"), bytes32("rotateFailed"), bytes32("setThresholdWrong")
    ];

    /// @notice BR1-8: revoked operators stay revoked and are never active again.
    function invariant_revokedOperatorsStayRevoked() public view {
        uint256 n = handler.revokedCount();
        for (uint256 i; i < n; i++) {
            address r = handler.revokedOps(i);
            assertTrue(token.revokedOperator(r));
            assertFalse(token.isOperator(r));
        }
    }

    /// @notice Every recorded claimId remains permanently marked claimed.
    function invariant_claimedIdsMonotonic() public view {
        uint256 n = handler.claimedIdCount();
        for (uint256 i; i < n; i++) {
            assertTrue(token.claimed(handler.claimedIds(i)));
        }
    }
}
