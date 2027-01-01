# Base mainnet deploy review — round 3

Supersedes base-mainnet-deploy-r2.md for the launch token. Earlier round 2 decisions remain: no per-transaction or daily caps, emergency rate limits off by default, unchanged pause behavior, and the same operator and claim-gas plan. **Not approved for mainnet broadcast.** No mainnet transaction was sent.

## Commits

Local branch base-side. Not pushed.

    b413fc47bac632b9b76e24f3661782ae47c5c5e5 docs: save second Base mainnet deploy review
    8a94aabd888f7f7c6c47e6b4c428f9f87752c367 evm: add Base wind-down with lock nonce cutoff
    fbf232d05e0230799d63a555dfeeffa1a3a634be deploy: verify initial wind-down state and document cutoff
    ece663c461b522b47b87c689268c2cfa8fe5e92c evm: align wind-down cutoff with r6 vault and allow timelock corrections
    adb967f5d964641d1e85ba8f7867b9ad7e21c223 deploy: add local fork simulation for wind-down

The Sepolia deployment and both final fork simulations used commit adb967f5d964641d1e85ba8f7867b9ad7e21c223.

## Wind-down behavior

- Wind-down starts off. The guardian or the timelock can call enterWindDown(uint256 cutoffNonce). Individual operators can still pause, but cannot enter wind-down.
- Only the timelock, controlled by the Safe, can call exitWindDown() or raiseWindDownCutoff(uint256 newCutoffNonce). The proposed mainnet delay is 48 hours; the Sepolia dry run uses 60 seconds.
- During wind-down, claims mint only if **lockNonce < windDownCutoffNonce**. Burns remain open and skip the emergency burn limit, including a burn limit enabled or tightened during wind-down. The emergency mint limit still applies to eligible claims.
- Pause takes precedence: while paused, both claims and burns revert, in or out of wind-down. Wind-down can be entered or exited while paused; neither action changes the pause state. Unpausing leaves wind-down as it was.
- Events: WindDownEntered(address indexed caller, uint256 cutoffNonce), WindDownCutoffRaised(address indexed caller, uint256 oldCutoffNonce, uint256 newCutoffNonce), WindDownExited(address indexed caller).

## Cutoff design

Every signed EIP-712 claim contains the uint64 lockNonce from the BBC VaultLocked event. Lock nonces start at 0 and increase by one. The signed claim format is unchanged.

Base cannot read BBC state, so the guardian or timelock supplies cutoffNonce when entering wind-down. This value is copied unchanged from cutoff_nonce in the r6 vault's wind_down() view. It is an exclusive upper bound. If the vault accepted three locks, their nonces are 0, 1 and 2, and cutoff_nonce is 3. Only nonces 0, 1 and 2 can then be claimed. Zero means no claim is eligible. The contract rejects values above 2^64.

Expected ordering:

1. The BBC vault enters wind-down first, through a 2-of-3 operator vote on enter_wind_down(). New BBC locks stop; releases continue.
2. Wait for that BBC transaction to finalize. Read wind_down() and confirm active = 1.
3. The guardian or timelock calls enterWindDown(cutoffNonce) on Base with the vault's cutoff_nonce.
4. Users claim earlier locks and burn wBBC to return to BBC. Only pause stops those operations.

Never enter wind-down on Base while the BBC vault still accepts locks, because locks accepted afterward could not be claimed.

A repeated enterWindDown call reverts for every caller, so the guardian cannot overwrite an existing cutoff, either to raise it or to lower it. Only the timelock can raise a cutoff with raiseWindDownCutoff, without leaving wind-down.

Base does not verify the supplied cutoff against BBC. If the guardian sets the initial cutoff too low, earlier unclaimed locks are blocked until the timelock corrects it. If it is set too high after the r6 vault has stopped, the vault still rejects new locks. A compromised guardian can already pause the whole token; it cannot use wind-down to block burns through the emergency burn limit.

The verifier requires wind-down to be off and the cutoff to be empty immediately after deployment. With --post-launch it reports the current wind-down state. The deployment plan records the initial wind-down state. The Safe salt includes a wind-down-r3 version so this dry run created a separate Safe.

## Coding wizard: r6 vault integration

Coding wizard is integrating 77dd594 into r6, and the mainnet vault will be the r6 build. This round changes no vault or relayer code. The behavior below was compared read-only with r6 commit 2347942 and its docs/WIND-DOWN.md; coding wizard's final encoding should still be checked.

- Keep lock nonces starting at 0, contiguous and monotonic, and keep the same nonce as the first 8 bytes of VaultLocked and in the signed claim. Do not reset or reuse nonces.
- r6 already stores cutoff_nonce as the next lock nonce, rejects new locks during wind-down, keeps releases open, and gives pause precedence. Its current wind_down() view returns 17 bytes: active u8, cutoff_nonce u64 little-endian, cutoff_height u64 little-endian. VaultWoundDown contains the two u64 values. Base ignores cutoff_height because claims do not carry a block height.
- The r6 vault wind-down is irreversible, while Base allows the timelock to exit. Exiting on Base alone must not be treated as reopening the bridge. If the bridge is ever to resume, coding wizard needs to add a delayed or restricted vault exit; otherwise leave Base in wind-down too. If vault exits are added, restore Base before the vault accepts new locks, and keep nonces increasing across cycles.
- Do not apply any vault release limit during wind-down that would block users from getting their BBC back. The BBC vault must also be unpaused for releases to complete.
- Signers and relayers should continue signing and submitting claims below the cutoff and all releases during wind-down, and should report claims at or above the cutoff instead of submitting them. The token enforces the cutoff even if a relayer does not.
- Before mainnet, bring the final r6 vault into the Base branch. deploy/deploy.mjs rejects a VAULT_SOURCE that differs from the repository's vault except for operators and threshold. Then rebuild the vault, regenerate the deployment plan and rerun verification.
- Once the final r6 vault is synced, consider making the initial deployment verifier check the vault's wind_down() view and refuse a vault already winding down. This was not added because the current Base branch vault, used for this Sepolia deployment, does not have that view.

## Base Sepolia dry run (84532)

| Contract | Address | Transaction | Block | Gas |
|---|---|---|---:|---:|
| Safe | 0xf8e566cADF617E1dD61C293792E6C2295E7eA74C | 0xf9b5629771e1dff637516eb078e79d6c4b02aec7e7a5c0e9dee8e54fcfd7476c | 78533889 | 306195 |
| Timelock | 0x3d39928B498C2Ce830b355a83b02c24b17699DC1 | 0xa7503225671ee8ee9b18f2851ec65e5bea7aee9ddce0c0ea44ad234ed2aad764 | 78533899 | 1608964 |
| WrappedBBC | 0x008349970bbb7c7B3Aa7BA54fc5e44c2852a1f10 | 0xa661267dc60abd25f867ffbe860a0bead8b7cbf1fc999ad7d0c6cbce3fa7da2d | 78533909 | 2772872 |

Deployment record: /workspace/bridge-mainnet-prep/r3/sepolia/deployment.json.
Params hash: 0x93a96537d22c3507d5e8292e603946374bed1219afff8a5aa63aec1cd54f21ae.
Total Sepolia cost: 0.000028128282246861 test ETH.
This deployment is bound to the same BBC regtest vault as round 2: 0x026935a03cc196f530352734b568dc0c4e8c658a89c59d0c402990360be534ba. That regtest vault is the round 2 build, not r6. Previous deployments were left untouched.

## Verification and fork simulations

- https://sepolia.base.org, block 78533997: 76/76 checks passed; wind-down off and cutoff 0.
- https://base-sepolia-rpc.publicnode.com, block 78534042: 76/76 checks passed; wind-down off and cutoff 0.
- BBC regtest check passed at height 1782; vault code hash 0xd65403e34b3e52721b3d8a928f3b8db443a9426fd8515b93db81194f71cafd09, not paused.
- Mainnet deployment fork at Base block 77191573: 76/76 checks passed. Simulated Safe 0xdA50246981C4769E75Ab8A312Fa3344bB8ecaDA3, timelock 0xE0d5fD591FF00eF44f6af4aAdfca6697DB6Db5A9, token 0xf961eA1FF444d8C989Fd45AC112F34C203A0e06A.
- Wind-down behavior fork of the deployed Sepolia contracts, block 78534182: 41/41 checks passed.
- Wind-down behavior fork of Base mainnet, block 77191787: 39/39 checks passed.
- A mainnet broadcast attempt without confirmation was refused before sending any transaction.

The behavioral simulations run only on local Anvil forks. They impersonate the guardian, users and Safe, and add or configure throwaway operator keys for signing claims; on the Sepolia fork those operators are added through the timelock. The local impersonation of the Safe does not exercise Safe multisignature collection. No wind-down transaction was sent to public Sepolia.

## Gas comparison

| Deployment | Round 2 | Round 3 | Delta |
|---|---:|---:|---:|
| Base Sepolia | 4515022 | 4688031 | 173009 |
| Base mainnet fork | 4514842 | 4687851 | 173009 |
| Token runtime bytes | 10410 | 11210 | 800 |

Estimated mainnet deployment cost at 0.006 gwei, including approximate L1 fees: **0.000028342278105781 ETH**.

## Tests

- Forge: 39/39 passed, including 11 new wind-down tests covering entry, exit, roles, cutoff changes, claims before and after the cutoff, burns during limits, and pause precedence.
- Deployment script tests: 5/5 passed.
- Relayer tests: 59/59 passed.
- Rust tests were not rerun this round because no Rust code changed.

## Remaining review notes

- Before mainnet, sync the final r6 vault and confirm its encoding, and decide how the irreversible vault wind-down relates to the timelock exit on Base.
- If usage is higher than a newly tightened limit, the bucket refills at the lower rate.
- The vault wasm hash is checked against the supplied configuration and the BBC chain, but the deployment script does not recompile it.
- Existing mainnet blockers in /workspace/bridge-e2e/MAINNET-SOFT-LAUNCH.md remain subject to security review.
- Open inputs: Safe owner addresses; guardian address; timelock delay (48 hours proposed); real operator addresses; mainnet deployer and funding approval; deployed BBC mainnet vault and reviewed build; final user approval.

## Contract, deployment and verifier changes since round 2

```diff
diff --git a/deploy/common.mjs b/deploy/common.mjs
index 6e8a7a2..4f691e6 100644
--- a/deploy/common.mjs
+++ b/deploy/common.mjs
@@ -310,6 +310,7 @@ export async function prepare(env=process.env,options={}){
   schema:2,chainId,deployer,safe,guardian,
   timelockDelay:delay.toString(),
   emergencyLimits:{mint:'0',burn:'0',windowSeconds:86400},
+  windDown:{initial:false,cutoff:'next-lock-nonce'},
   operators,operatorThreshold:Number(threshold),vaultOperators,
   bbcChainId,bbcNetwork:network,bbcGenesis:genesis,bbcVault:vault.hex,bbcVaultBech32m:vault.bech32m,
   vaultCodeHash:codeHash,vaultSha256:'0x'+sha(wasm),vaultSourceSha256:'0x'+sha(src),
@@ -322,7 +323,7 @@ export async function prepare(env=process.env,options={}){
   }:null
  };
  params.deploymentCode=Object.fromEntries(['deploy/common.mjs','deploy/deploy.mjs','deploy/verify.mjs','deploy/safe-1.4.1.json'].map(f=>[f,'0x'+sha(fs.readFileSync(path.join(ROOT,f)))]));
- safe.salt=BigInt(hash({chainId,deployer,owners:safe.owners,threshold:safe.threshold,guardian,bbcVault:vault.hex})).toString();
+ safe.salt=BigInt(hash({version:'wind-down-r3',chainId,deployer,owners:safe.owners,threshold:safe.threshold,guardian,bbcVault:vault.hex})).toString();
  return {params,paramsHash:hash(params),art,urls};
 }
 
diff --git a/deploy/verify.mjs b/deploy/verify.mjs
index de26874..54c1531 100644
--- a/deploy/verify.mjs
+++ b/deploy/verify.mjs
@@ -97,6 +97,15 @@ export async function verify(ctx,record,url,{postLaunch=false}={}){
   add('token emergency limits (informational)',true,{mint:limits[0].toString(),burn:limits[1].toString()});
  }
 
+ const windingDown=await get('windDown');
+ const windDownNext=await get('windDownCutoffNonce');
+ if(!postLaunch){
+  eq('token wind-down off',windingDown,false);
+  eq('token wind-down cutoff empty',windDownNext,0n);
+ }else{
+  add('token wind-down (informational)',true,{active:windingDown,cutoffNonce:windDownNext.toString()});
+ }
+
  eq('token threshold',await get('threshold'),p.operatorThreshold);
  eq('token name',await get('name'),p.tokenName);
  eq('token symbol',await get('symbol'),p.tokenSymbol);
diff --git a/evm/src/WrappedBBC.sol b/evm/src/WrappedBBC.sol
index 622092f..b68b301 100644
--- a/evm/src/WrappedBBC.sol
+++ b/evm/src/WrappedBBC.sol
@@ -17,7 +17,8 @@ import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
 /// - Trusted M-of-N (2-of-3) lock-and-mint bridge. Any `threshold` distinct active operators
 ///   can co-sign an EIP-712 claim to mint wBBC.
 /// - `PAUSER_ROLE` (held by an emergency guardian and admin) can pause mints and burns, and can
-///   enable or tighten the emergency rate limits. Loosening or disabling those limits requires the admin.
+///   enable or tighten the emergency rate limits and enter wind-down. Loosening or disabling those limits
+///   or leaving wind-down requires the admin.
 /// - `DEFAULT_ADMIN_ROLE` (intended to be an OpenZeppelin TimelockController owned by a Safe
 ///   multisig) can unpause, rotate/add/remove operators, and update `threshold`.
 /// - Non-upgradeable. Rotated/removed operator keys are permanently revoked (A -> B -> A blocked).
@@ -69,6 +70,12 @@ contract WrappedBBC is ERC20, EIP712, Pausable, ReentrancyGuard, AccessControl {
     RateLimiter.RefillingBucket private _mintLimiter;
     RateLimiter.RefillingBucket private _burnLimiter;
 
+    /// @notice Whether the bridge is winding down.
+    bool public windDown;
+    /// @notice During wind-down, claims are valid only for lock nonces below this value.
+    /// @dev This is the BBC vault's total number of accepted locks, i.e. its next lock nonce.
+    uint256 public windDownCutoffNonce;
+
     /// @notice Monotonic counter for burn-to-BBC events.
     uint256 public burnNonce;
 
@@ -103,6 +110,10 @@ contract WrappedBBC is ERC20, EIP712, Pausable, ReentrancyGuard, AccessControl {
         address caller
     );
 
+    event WindDownEntered(address indexed caller, uint256 cutoffNonce);
+    event WindDownExited(address indexed caller);
+    event WindDownCutoffRaised(address indexed caller, uint256 oldCutoffNonce, uint256 newCutoffNonce);
+
     event OperatorAdded(address indexed operator);
     event OperatorRemoved(address indexed operator);
     event ThresholdUpdated(uint256 oldThreshold, uint256 newThreshold);
@@ -124,6 +135,11 @@ contract WrappedBBC is ERC20, EIP712, Pausable, ReentrancyGuard, AccessControl {
     error OperatorPermanentlyRevoked(address operator);
     error AlreadyClaimed(bytes32 claimId);
     error LooseningNotAllowed();
+    error AlreadyInWindDown();
+    error NotInWindDown();
+    error InvalidWindDownCutoff();
+    error WindDownCutoffNotRaised();
+    error WindDownClaimRejected(uint64 lockNonce, uint256 cutoffNonce);
     error InvalidSignatureCount();
     error UnorderedOrDuplicateSigner(address signer);
     error InvalidSigner(address signer);
@@ -231,6 +247,9 @@ contract WrappedBBC is ERC20, EIP712, Pausable, ReentrancyGuard, AccessControl {
         if (bbcTxId == bytes32(0)) revert ZeroTxId();
         if (to == address(0) || to == address(this)) revert InvalidRecipient();
         if (amount == 0) revert InvalidAmount();
+        if (windDown && lockNonce >= windDownCutoffNonce) {
+            revert WindDownClaimRejected(lockNonce, windDownCutoffNonce);
+        }
 
         uint256 sigLen = sigs.length;
         if (sigLen != threshold) revert InvalidSignatureCount();
@@ -265,7 +284,7 @@ contract WrappedBBC is ERC20, EIP712, Pausable, ReentrancyGuard, AccessControl {
         if (bbcTo == bytes32(0) || bbcTo == bbcVault) revert InvalidRecipient();
         // BBC vault release amounts are encoded as u128; a larger burn could never be released.
         if (amount == 0 || amount > type(uint128).max) revert InvalidAmount();
-        _consumeEmergencyLimit(_burnLimiter, amount);
+        if (!windDown) _consumeEmergencyLimit(_burnLimiter, amount);
 
         uint256 nonce = burnNonce;
         burnNonce = nonce + 1;
@@ -294,6 +313,42 @@ contract WrappedBBC is ERC20, EIP712, Pausable, ReentrancyGuard, AccessControl {
         _unpause();
     }
 
+    // -------------------------------------------------------------------------
+    // Wind-down
+    // -------------------------------------------------------------------------
+
+    /// @notice Guardian or timelock stops claims for new BBC locks.
+    /// @param cutoffNonce BBC vault's next lock nonce after it has stopped accepting locks.
+    ///        Claims with lockNonce <= cutoffNonce - 1 remain valid. Zero means no lock is eligible.
+    /// @dev Allowed while paused. The BBC vault must stop taking locks first to avoid stranding funds.
+    ///      Repeated entry reverts, so neither the guardian nor anyone else can overwrite the cutoff here.
+    function enterWindDown(uint256 cutoffNonce) external onlyRole(PAUSER_ROLE) {
+        if (windDown) revert AlreadyInWindDown();
+        if (cutoffNonce > uint256(type(uint64).max) + 1) revert InvalidWindDownCutoff();
+        windDown = true;
+        windDownCutoffNonce = cutoffNonce;
+        emit WindDownEntered(_msgSender(), cutoffNonce);
+    }
+
+    /// @notice Timelock-only correction that raises the cutoff, for example to honor locks that were omitted.
+    /// @dev The bridge remains in wind-down throughout.
+    function raiseWindDownCutoff(uint256 newCutoffNonce) external onlyRole(DEFAULT_ADMIN_ROLE) {
+        if (!windDown) revert NotInWindDown();
+        if (newCutoffNonce > uint256(type(uint64).max) + 1) revert InvalidWindDownCutoff();
+        uint256 oldCutoffNonce = windDownCutoffNonce;
+        if (newCutoffNonce <= oldCutoffNonce) revert WindDownCutoffNotRaised();
+        windDownCutoffNonce = newCutoffNonce;
+        emit WindDownCutoffRaised(_msgSender(), oldCutoffNonce, newCutoffNonce);
+    }
+
+    /// @notice Timelock-only exit from wind-down. Existing emergency limits apply again.
+    function exitWindDown() external onlyRole(DEFAULT_ADMIN_ROLE) {
+        if (!windDown) revert NotInWindDown();
+        windDown = false;
+        windDownCutoffNonce = 0;
+        emit WindDownExited(_msgSender());
+    }
+
     // -------------------------------------------------------------------------
     // Emergency rate limits (off by default)
     // -------------------------------------------------------------------------
```
