// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";
import {RateLimiter} from "@openzeppelin/contracts/utils/RateLimiter.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {WrappedBBC} from "../src/WrappedBBC.sol";

contract WrappedBBCWindDownTest is Test {
    address internal safe = address(0xA11CE);
    address internal guardian = address(0xB0B);
    bytes32 internal constant VAULT = bytes32(uint256(0x1234));
    TimelockController internal tl;
    WrappedBBC internal t;
    uint256 internal nonce;

    function setUp() public {
        address[] memory owners = new address[](1);
        owners[0] = safe;
        tl = new TimelockController(48 hours, owners, owners, address(0));
        address[] memory ops = new address[](3);
        ops[0] = vm.addr(1);
        ops[1] = vm.addr(2);
        ops[2] = vm.addr(3);
        t = new WrappedBBC("Wrapped BBC", "wBBC", 3149922305, VAULT, ops, 2, address(tl), guardian);
    }

    function _nextId() internal returns (bytes32) {
        return bytes32(++nonce);
    }

    function _burn(uint256 amount) internal {
        t.burnToBBC(bytes32(uint256(7)), amount);
    }

    function _timelock(bytes memory data) internal {
        bytes32 salt = keccak256(abi.encode(++nonce));
        vm.startPrank(safe);
        tl.schedule(address(t), 0, data, bytes32(0), salt, 48 hours);
        vm.expectRevert();
        tl.execute(address(t), 0, data, bytes32(0), salt);
        vm.warp(vm.getBlockTimestamp() + 48 hours);
        tl.execute(address(t), 0, data, bytes32(0), salt);
        vm.stopPrank();
    }

    function _unauthorized(address who, bytes32 role) internal {
        vm.prank(who);
        vm.expectRevert(abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, who, role));
    }

    function _claimAt(uint64 lockNonce, uint256 amount) internal returns (bytes32 id) {
        bytes[] memory sigs;
        (id, sigs) = _prepare(lockNonce, amount);
        t.claim(id, 0, lockNonce, address(this), amount, sigs);
    }

    function _prepare(uint64 lockNonce, uint256 amount) internal returns (bytes32 id, bytes[] memory sigs) {
        id = _nextId();
        bytes32 h = t.claimDigest(id, 0, lockNonce, address(this), amount);
        uint256 k1 = 1;
        uint256 k2 = 2;
        if (vm.addr(k1) > vm.addr(k2)) (k1, k2) = (k2, k1);
        (uint8 v1, bytes32 r1, bytes32 s1) = vm.sign(k1, h);
        (uint8 v2, bytes32 r2, bytes32 s2) = vm.sign(k2, h);
        sigs = new bytes[](2);
        sigs[0] = abi.encodePacked(r1, s1, v1);
        sigs[1] = abi.encodePacked(r2, s2, v2);
    }

    function _rejectAt(uint64 lockNonce, bytes memory reason) internal {
        _rejectAt(lockNonce, reason, 1 ether);
    }

    function _rejectAt(uint64 lockNonce, bytes memory reason, uint256 amount) internal {
        (bytes32 id, bytes[] memory sigs) = _prepare(lockNonce, amount);
        vm.expectRevert(reason);
        t.claim(id, 0, lockNonce, address(this), amount, sigs);
    }

    function testWindDownDefaultOff() public {
        assertFalse(t.windDown());
        assertEq(t.windDownCutoffNonce(), 0);
        vm.prank(address(tl));
        vm.expectRevert(WrappedBBC.NotInWindDown.selector);
        t.raiseCutoff(1);
    }

    function testGuardianEntersWindDownIsPermanent() public {
        vm.expectEmit(true, false, false, true, address(t));
        emit WrappedBBC.WindDownEntered(guardian, 6);
        vm.prank(guardian);
        t.enterWindDown(6);
        assertTrue(t.windDown());
        assertEq(t.windDownCutoffNonce(), 6);

        vm.prank(guardian);
        vm.expectRevert(WrappedBBC.AlreadyInWindDown.selector);
        t.enterWindDown(100);
        vm.prank(guardian);
        vm.expectRevert(WrappedBBC.AlreadyInWindDown.selector);
        t.enterWindDown(1);
        assertEq(t.windDownCutoffNonce(), 6);

        address[] memory callers = new address[](3);
        callers[0] = guardian;
        callers[1] = address(tl);
        callers[2] = safe;
        for (uint256 i; i < callers.length; i++) {
            vm.prank(callers[i]);
            (bool success,) = address(t).call(abi.encodeWithSignature("exitWindDown()"));
            assertFalse(success);
        }
        vm.prank(address(tl));
        vm.expectRevert(WrappedBBC.AlreadyInWindDown.selector);
        t.enterWindDown(101);
        assertTrue(t.windDown());
        assertEq(t.windDownCutoffNonce(), 6);
        _rejectAt(100, abi.encodeWithSelector(WrappedBBC.WindDownClaimRejected.selector, uint64(100), uint256(6)));
    }

    function testTimelockEntersAndCorrects() public {
        _timelock(abi.encodeCall(t.enterWindDown, (3)));
        assertTrue(t.windDown());
        assertEq(t.windDownCutoffNonce(), 3);

        // Correcting a mistaken cutoff through the delayed timelock never reopens the bridge.
        bytes memory raiseData = abi.encodeCall(t.raiseCutoff, (5));
        _timelock(raiseData);
        assertTrue(t.windDown());
        assertEq(t.windDownCutoffNonce(), 5);
        _claimAt(4, 1 ether);
        _rejectAt(5, abi.encodeWithSelector(WrappedBBC.WindDownClaimRejected.selector, 5, 5));
    }

    function testUnauthorizedCannotChangeWindDown() public {
        _timelock(abi.encodeCall(t.enterWindDown, (1)));
        address[] memory who = new address[](4);
        who[0] = address(0x999);
        who[1] = vm.addr(1);
        who[2] = safe;
        who[3] = address(this);
        for (uint256 i; i < who.length; i++) {
            _unauthorized(who[i], t.PAUSER_ROLE());
            t.enterWindDown(1);
            _unauthorized(who[i], t.DEFAULT_ADMIN_ROLE());
            t.raiseCutoff(2);
        }
        assertTrue(t.windDown());
    }

    function testClaimsAtOrBelowCutoffAndRejectsLaterLocks() public {
        // Three accepted locks have nonces 0, 1 and 2; the next nonce is 3.
        vm.prank(guardian);
        t.enterWindDown(3);
        _claimAt(0, 1 ether);
        _claimAt(1, 2 ether);
        _claimAt(2, 3 ether);
        assertEq(t.totalSupply(), 6 ether);

        _rejectAt(3, abi.encodeWithSelector(WrappedBBC.WindDownClaimRejected.selector, uint64(3), uint256(3)));
        _rejectAt(4, abi.encodeWithSelector(WrappedBBC.WindDownClaimRejected.selector, uint64(4), uint256(3)));
    }

    function testRejectsRewrittenNonce() public {
        vm.prank(guardian);
        t.enterWindDown(3);
        (bytes32 id, bytes[] memory sigs) = _prepare(8, 1 ether);
        vm.expectRevert();
        t.claim(id, 0, 0, address(this), 1 ether, sigs);
        assertEq(t.totalSupply(), 0);
    }

    function testZeroAndInvalidCutoffs() public {
        vm.startPrank(guardian);
        vm.expectRevert(WrappedBBC.InvalidWindDownCutoff.selector);
        t.enterWindDown(uint256(type(uint64).max) + 2);
        t.enterWindDown(0);
        vm.stopPrank();
        _rejectAt(0, abi.encodeWithSelector(WrappedBBC.WindDownClaimRejected.selector, uint64(0), uint256(0)));
        _timelock(abi.encodeCall(t.raiseCutoff, (uint256(type(uint64).max) + 1)));
        _claimAt(0, 1 ether);
    }

    function testWindDownBurnsOpenDespiteEmergencyLimit() public {
        _claimAt(0, 100 ether);
        vm.startPrank(guardian);
        t.restrictEmergencyLimits(5 ether, 5 ether);
        t.enterWindDown(2);
        vm.stopPrank();

        _burn(60 ether);
        vm.prank(guardian);
        t.restrictEmergencyLimits(0, 1 ether);
        _burn(30 ether);
        assertEq(t.balanceOf(address(this)), 10 ether);

        // Existing mint limits still apply to pre-cutoff claims.
        _rejectAt(1, abi.encodeWithSelector(RateLimiter.RateLimitExceeded.selector), 6 ether);

        _timelock(abi.encodeCall(t.setEmergencyLimits, (0, 1 ether)));
        _claimAt(1, 6 ether);
        _burn(16 ether);
        assertEq(t.totalSupply(), 0);

        assertTrue(t.windDown());
        (uint208 mintLimit, uint208 burnLimit) = t.emergencyLimits();
        assertEq(mintLimit, 0);
        assertEq(burnLimit, 1 ether);
    }

    function testPauseTakesPrecedenceOverWindDown() public {
        _claimAt(0, 10 ether);
        vm.prank(guardian);
        t.pause();

        // Wind-down can be entered while paused, but no funds move.
        vm.prank(guardian);
        t.enterWindDown(2);
        _rejectAt(1, abi.encodeWithSelector(Pausable.EnforcedPause.selector));
        _rejectAt(2, abi.encodeWithSelector(Pausable.EnforcedPause.selector));
        vm.expectRevert(Pausable.EnforcedPause.selector);
        _burn(1 ether);

        _unauthorized(guardian, t.DEFAULT_ADMIN_ROLE());
        t.unpause();
        _timelock(abi.encodeCall(t.unpause, ()));
        assertTrue(t.windDown());
        _claimAt(1, 1 ether);
        _burn(11 ether);

        vm.prank(guardian);
        t.pause();
        _timelock(abi.encodeCall(t.raiseCutoff, (3)));
        assertTrue(t.windDown());
        assertTrue(t.paused());
        _rejectAt(3, abi.encodeWithSelector(Pausable.EnforcedPause.selector));
    }

    function testOnlyTimelockCanRaiseCutoff() public {
        vm.prank(address(tl));
        vm.expectRevert(WrappedBBC.NotInWindDown.selector);
        t.raiseCutoff(1);

        vm.prank(guardian);
        t.enterWindDown(1);
        address[] memory who = new address[](4);
        who[0] = guardian;
        who[1] = address(0x999);
        who[2] = vm.addr(1);
        who[3] = safe;
        for (uint256 i; i < who.length; i++) {
            _unauthorized(who[i], t.DEFAULT_ADMIN_ROLE());
            t.raiseCutoff(5);
        }
        assertEq(t.windDownCutoffNonce(), 1);
        _rejectAt(1, abi.encodeWithSelector(WrappedBBC.WindDownClaimRejected.selector, uint64(1), uint256(1)));

        vm.startPrank(address(tl));
        vm.expectRevert(WrappedBBC.WindDownCutoffNotRaised.selector);
        t.raiseCutoff(1);
        vm.expectRevert(WrappedBBC.WindDownCutoffNotRaised.selector);
        t.raiseCutoff(0);
        vm.expectRevert(WrappedBBC.InvalidWindDownCutoff.selector);
        t.raiseCutoff(uint256(type(uint64).max) + 2);
        vm.stopPrank();

        bytes memory data = abi.encodeCall(t.raiseCutoff, (3));
        bytes32 salt = keccak256("raise-event");
        vm.prank(safe);
        tl.schedule(address(t), 0, data, bytes32(0), salt, 48 hours);
        vm.warp(vm.getBlockTimestamp() + 48 hours);
        vm.expectEmit(true, false, false, true, address(t));
        emit WrappedBBC.WindDownCutoffRaised(address(tl), 1, 3);
        vm.prank(safe);
        tl.execute(address(t), 0, data, bytes32(0), salt);
        assertTrue(t.windDown());
        assertEq(t.windDownCutoffNonce(), 3);
        _claimAt(1, 1 ether);
        _claimAt(2, 1 ether);
        _rejectAt(3, abi.encodeWithSelector(WrappedBBC.WindDownClaimRejected.selector, uint64(3), uint256(3)));
    }

    function testFuzz_claimEligibilityDuringWindDown(uint64 lockNonce, uint64 cutoff) public {
        vm.prank(guardian);
        t.enterWindDown(cutoff);
        (bytes32 id, bytes[] memory sigs) = _prepare(lockNonce, 1 ether);
        if (lockNonce < cutoff) {
            t.claim(id, 0, lockNonce, address(this), 1 ether, sigs);
            assertEq(t.totalSupply(), 1 ether);
        } else {
            vm.expectRevert(
                abi.encodeWithSelector(WrappedBBC.WindDownClaimRejected.selector, lockNonce, uint256(cutoff))
            );
            t.claim(id, 0, lockNonce, address(this), 1 ether, sigs);
            assertEq(t.totalSupply(), 0);
        }
    }
}
