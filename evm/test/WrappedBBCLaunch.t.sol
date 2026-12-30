// SPDX-License-Identifier: MIT
pragma solidity 0.8.30;

import {Test} from "forge-std/Test.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";
import {RateLimiter} from "@openzeppelin/contracts/utils/RateLimiter.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {WrappedBBC} from "../src/WrappedBBC.sol";

contract WrappedBBCLaunchTest is Test {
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

    function _sigs(bytes32 id, uint256 amount) internal view returns (bytes[] memory) {
        bytes32 h = t.claimDigest(id, 0, 0, address(this), amount);
        uint256 k1 = 1;
        uint256 k2 = 2;
        if (vm.addr(k1) > vm.addr(k2)) (k1, k2) = (k2, k1);
        (uint8 v1, bytes32 r1, bytes32 s1) = vm.sign(k1, h);
        (uint8 v2, bytes32 r2, bytes32 s2) = vm.sign(k2, h);
        bytes[] memory sigs = new bytes[](2);
        sigs[0] = abi.encodePacked(r1, s1, v1);
        sigs[1] = abi.encodePacked(r2, s2, v2);
        return sigs;
    }

    function _mint(uint256 amount) internal {
        bytes32 id = _nextId();
        t.claim(id, 0, 0, address(this), amount, _sigs(id, amount));
    }

    function _burn(uint256 amount) internal {
        t.burnToBBC(bytes32(uint256(7)), amount);
    }

    function _expectClaimFail(uint256 amount, bytes memory reason) internal {
        bytes32 id = _nextId();
        bytes[] memory sigs = _sigs(id, amount);
        vm.expectRevert(reason);
        t.claim(id, 0, 0, address(this), amount, sigs);
    }

    function _assertLimits(uint208 mintLimit, uint208 burnLimit) internal view {
        (uint208 m, uint208 b) = t.emergencyLimits();
        assertEq(m, mintLimit);
        assertEq(b, burnLimit);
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

    function testDefaultOff() public view {
        _assertLimits(0, 0);
        assertFalse(t.paused());
        assertEq(t.EMERGENCY_WINDOW(), 1 days);
        assertFalse(t.hasRole(t.DEFAULT_ADMIN_ROLE(), address(this)));
        assertFalse(t.hasRole(t.PAUSER_ROLE(), address(this)));
    }

    function testFuzz_disabledNeverBlocksMintOrBurn(uint256 a, uint256 b) public {
        a = bound(a, 1, type(uint128).max);
        b = bound(b, 1, uint256(type(uint128).max) - 1_000_000 ether);
        _mint(a);
        _mint(b);
        _mint(1_000_000 ether);
        assertEq(t.totalSupply(), a + b + 1_000_000 ether);
        _burn(a);
        _burn(b + 1_000_000 ether);
        assertEq(t.totalSupply(), 0);
    }

    function testGuardianEnablesAndTightensOnly() public {
        vm.startPrank(guardian);
        t.restrictEmergencyLimits(100 ether, 50 ether);
        _assertLimits(100 ether, 50 ether);
        t.restrictEmergencyLimits(40 ether, 0);
        _assertLimits(40 ether, 50 ether);
        t.restrictEmergencyLimits(0, 20 ether);
        _assertLimits(40 ether, 20 ether);

        vm.expectRevert(WrappedBBC.LooseningNotAllowed.selector);
        t.restrictEmergencyLimits(41 ether, 0);
        vm.expectRevert(WrappedBBC.LooseningNotAllowed.selector);
        t.restrictEmergencyLimits(0, 21 ether);
        vm.stopPrank();

        _unauthorized(guardian, t.DEFAULT_ADMIN_ROLE());
        t.setEmergencyLimits(0, 0);
        _unauthorized(guardian, t.DEFAULT_ADMIN_ROLE());
        t.setEmergencyLimits(1000 ether, 1000 ether);
        _unauthorized(guardian, t.DEFAULT_ADMIN_ROLE());
        t.grantRole(bytes32(0), guardian);

        address[] memory strangers = new address[](3);
        strangers[0] = vm.addr(1);
        strangers[1] = safe;
        strangers[2] = address(0x999);
        for (uint256 i; i < strangers.length; i++) {
            _unauthorized(strangers[i], t.PAUSER_ROLE());
            t.restrictEmergencyLimits(1, 1);
            _unauthorized(strangers[i], t.DEFAULT_ADMIN_ROLE());
            t.setEmergencyLimits(0, 0);
        }
        _assertLimits(40 ether, 20 ether);

        _mint(30 ether);
        _burn(20 ether);
        vm.expectRevert(RateLimiter.RateLimitExceeded.selector);
        _burn(1);
        _expectClaimFail(11 ether, abi.encodeWithSelector(RateLimiter.RateLimitExceeded.selector));
        assertEq(t.totalSupply(), 10 ether);

        // Lowering below current usage blocks further mints until the bucket refills.
        vm.prank(guardian);
        t.restrictEmergencyLimits(20 ether, 0);
        _expectClaimFail(1, abi.encodeWithSelector(RateLimiter.RateLimitExceeded.selector));

        vm.warp(vm.getBlockTimestamp() + 1 days);
        (uint256 used,,,) = t.emergencyLimitState();
        assertEq(used, 10 ether);
        vm.warp(vm.getBlockTimestamp() + 12 hours);
        _mint(20 ether);
        _burn(20 ether);
    }

    function testTimelockLoosensAndDisablesOnlyAfterDelay() public {
        vm.prank(guardian);
        t.restrictEmergencyLimits(10 ether, 10 ether);
        _mint(10 ether);
        _burn(10 ether);

        _unauthorized(safe, t.DEFAULT_ADMIN_ROLE());
        t.setEmergencyLimits(50 ether, 30 ether);

        _timelock(abi.encodeCall(t.setEmergencyLimits, (50 ether, 30 ether)));
        _assertLimits(50 ether, 30 ether);
        _mint(50 ether);
        _burn(30 ether);

        _timelock(abi.encodeCall(t.setEmergencyLimits, (0, 30 ether)));
        _assertLimits(0, 30 ether);
        _mint(500 ether);

        _timelock(abi.encodeCall(t.setEmergencyLimits, (0, 0)));
        _assertLimits(0, 0);
        _burn(500 ether);
    }

    function testPauseUnchanged() public {
        _mint(5 ether);
        for (uint256 mode; mode < 2; mode++) {
            if (mode == 1) {
                vm.prank(guardian);
                t.restrictEmergencyLimits(100 ether, 100 ether);
            }
            vm.prank(guardian);
            t.pause();
            assertTrue(t.paused());
            _expectClaimFail(1, abi.encodeWithSelector(Pausable.EnforcedPause.selector));
            vm.expectRevert(Pausable.EnforcedPause.selector);
            _burn(1);

            _unauthorized(guardian, t.DEFAULT_ADMIN_ROLE());
            t.unpause();
            _timelock(abi.encodeCall(t.unpause, ()));
            assertFalse(t.paused());
        }
        vm.prank(vm.addr(1));
        t.pause();
        assertTrue(t.paused());
    }

    function _gasPair(string memory label) internal {
        bytes32 id = _nextId();
        bytes[] memory sigs = _sigs(id, 1 ether);
        uint256 g = gasleft();
        t.claim(id, 0, 0, address(this), 1 ether, sigs);
        uint256 mintGas = g - gasleft();
        g = gasleft();
        _burn(1 ether);
        uint256 burnGas = g - gasleft();
        emit log(label);
        emit log_named_uint("claim", mintGas);
        emit log_named_uint("burn", burnGas);
    }

    function testGasClaimAndBurn() public {
        _gasPair("off first");
        _gasPair("off next");
        vm.prank(guardian);
        t.restrictEmergencyLimits(100 ether, 100 ether);
        _gasPair("on first");
        _gasPair("on next");
    }
}
