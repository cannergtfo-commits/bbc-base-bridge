# Base bridge deployment

`node deploy/deploy.mjs --plan` (default) prints the plan and performs read-only checks.
`--fork` deploys to a temporary local Anvil fork. `--broadcast` sends transactions.
`node deploy/verify.mjs <deployment.json> [--post-launch]` verifies against two RPCs.
`node deploy/winddown-fork.mjs [deployment.json]` exercises wind-down on a temporary local fork, using the existing deployment if given.

The Safe salt includes the wind-down-r4 deployment version, so this version creates a separate Safe from the earlier Sepolia rounds.

The BBC vault must be deployed first. Deploy order on Base is Safe, TimelockController, WrappedBBC.

## Required configuration (no defaults)

| Variable | Value |
|---|---|
| CHAIN_ID | 8453 (Base mainnet, bound to BBC mainnet 3149922305) or 84532 (Base Sepolia, bound to BBC regtest 3149922307) |
| SAFE_OWNERS | Comma-separated or JSON array of distinct EVM addresses; new Safe requires this and SAFE_THRESHOLD |
| SAFE_THRESHOLD | Safe threshold, at least 2 and at most the number of owners |
| SAFE_ADDRESS | Alternative: existing canonical Safe 1.4.1 L2 proxy. If SAFE_OWNERS or SAFE_THRESHOLD are also supplied, they must match it |
| GUARDIAN | EVM address that can pause the token, enable or tighten emergency rate limits, and enter wind-down |
| TIMELOCK_DELAY | Integer seconds; Base mainnet (8453) requires at least 172800 (48 hours); Base Sepolia allows 1 or more; maximum 2592000 |
| OPERATORS | Three ordered Base operator addresses, matching VAULT_CONFIG |
| OPERATOR_THRESHOLD | 2 or 3, matching the vault |
| VAULT_OPERATORS | Three ordered BBC operator addresses, matching VAULT_CONFIG, VAULT_SOURCE and VAULT_WASM |
| VAULT_CONFIG | Path to the BBC vault JSON: bbc_chain_id, genesis_id, vault_hex, vault_code_hash, vault_sha256, operator_evm, operator_bbc. Mainnet also requires threshold |
| VAULT_SOURCE | Path to the configured vault/src/lib.rs; may differ from this repository only in operators and threshold; the vault has no caps |
| VAULT_WASM | Path to the vault wasm built from VAULT_SOURCE |
| BBC_VAULT | Deployed BBC vault address |
| BBC_GENESIS_ID | BBC genesis hash |
| BBC_RPC | BBC JSON-RPC URL; required except for a fork simulation |
| DEPLOYER | EVM address paying deployment gas; must not be a Safe owner, guardian or operator |

## Broadcast-only and optional inputs

- DEPLOYER_KEYSTORE and DEPLOYER_PASSWORD_FILE: encrypted keystore and password file, both mode 0600.
- DEPLOY_OUT: new output file outside the repository. Existing files are never overwritten.
- SUBMIT_CLAIMS=0 is required; RELEASE_CMD and ENABLE_RELEASE_CMD must be unset.
- CONFIRM_MAINNET: for mainnet broadcast, exactly `8453:<params hash>`, set only after the user approves that plan.
- BASE_RPC and BASE_RPC_SECONDARY: optional RPC overrides, checked against CHAIN_ID.

PARAMS_HASH is SHA-256 of canonical JSON containing the normalized parameters, contract artifact hashes, vault hashes, pinned Safe infrastructure and deployment script hashes.

Safe uses only official Safe 1.4.1 contracts pinned in deploy/safe-1.4.1.json. The Safe is the sole proposer, executor and canceller of the OpenZeppelin TimelockController. The timelock administers itself and the token. The token guardian can pause and can enable or tighten emergency rate limits. Active operators retain their existing ability to pause. Only the timelock can unpause, raise emergency limits or disable them.

Wind-down starts off.

The BBC vault must enter wind-down first through enter_wind_down(), a 2-of-3 operator vote. Wait for that BBC transaction to finalize, then read the vault's wind_down() view and confirm that active is 1. The guardian or timelock then calls enterWindDown(cutoffNonce) on Base, passing the view's cutoff_nonce unchanged. During wind-down, a claim mints only if the signed lockNonce < cutoffNonce. For example, cutoff_nonce 3 allows lock nonces 0, 1 and 2; cutoff_nonce 0 allows no claims. cutoff_height is informational and is not used by the token.

A second call to enterWindDown reverts, so the guardian cannot overwrite or raise an existing cutoff. Wind-down is **one-way** on both the BBC vault and Base: there is no exit function. Only the timelock can call raiseCutoff(newCutoffNonce), and only to increase the cutoff when the initial value was too low and stranded earlier locks. The corrected cutoff must never exceed the finalized BBC vault's wind_down().cutoff_nonce. Burns remain open during wind-down and are not subject to the emergency burn limit. A pause still stops both claims and burns.

**Required** read-only helper for every enterWindDown and raiseCutoff call (see [wind-down runbook](../docs/WIND-DOWN-RUNBOOK.md)): `node deploy/winddown-calldata.mjs <deployment.json>` reads the pinned BBC vault and prints enterWindDown calldata after the wind-down block has the node's recommended confirmations. Add `--wait` to wait for finality. Add `--raise` to generate delayed timelock correction calldata up to the vault cutoff, or `--raise <newCutoffNonce>` for a smaller increase. The helper sends no transactions.

The original unified vault source was the r6 vault at 23479426ea756f99f05091bca6924581daa6cac7, reviewed for regtest end-to-end testing. The current vault source includes the unreviewed changes from 55600c5. The existing regtest end-to-end test remains on the original deployed vault.

There are no per-transaction or daily caps at deployment. The token constructor takes no cap parameters. Obsolete PER_TX_CAP and DAILY_CAP inputs are rejected to catch stale configurations. Emergency limits use separate OpenZeppelin 5.7.0 RefillingBucket limiters for claims and burns, refilling fully every 24 hours.

## Planned mainnet operation

- The user remains the sole operator of the bridge.
- Two hot bridge operator keys run on separate machines. The third key stays in cold storage as a manual backup.
- The Safe is 2-of-3, using the cold key and hardware wallets if available. Owner addresses will be provided later. Use distinct addresses for BBC operator keys and EVM Safe owners unless the user explicitly chooses otherwise.
- Users are most likely to pay claim gas themselves. Keep SUBMIT_CLAIMS=0.
