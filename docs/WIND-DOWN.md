# Vault wind-down mode (round 6)

The bridge is temporary. Wind-down stops new inflows while users can still burn wBBC and get BBC back.

## Entering

- Entry point: `enter_wind_down()`. No input, no attached value.
- Only a compiled operator may call it. Two distinct operators must call it (2-of-3).
- The first vote emits `VaultVote` with data `kind=4 | operator index | votes` (3 bytes).
- The second distinct vote completes wind-down, stores the cutoff, and emits `VaultWoundDown` with 16 bytes: `cutoff_nonce u64 LE | cutoff_height u64 LE`.
- Wind-down is **one-way**. There is no exit entry point. After it is active, further `enter_wind_down()` calls fail with InvalidState.

## Effects

- `lock` is refused (InvalidState) while wind-down is active.
- `release` is unchanged by wind-down.
- Pause wins over everything: while `paused()` is 1, both locks and releases are refused, including during wind-down. Unpause does not clear wind-down.

## View

`wind_down()` is a read-only view. Call it with `bbc_call`, no input, no value. It returns exactly 17 bytes:

| Offset | Size | Field | Meaning |
|---|---|---|---|
| 0 | 1 | `active` | `1` if wind-down is active, else `0` |
| 1 | 8 | `cutoff_nonce` | u64 little-endian. The vault's next lock nonce at the moment wind-down completed |
| 9 | 8 | `cutoff_height` | u64 little-endian. BBC block height of the vote that completed wind-down |

While `active` is 0, both cutoff fields are 0.

A lock is pre-cutoff when its lock nonce is **strictly less than** `cutoff_nonce`. The lock nonce is the `lockNonce` in the claim and the first 8 bytes (u64 LE) of the `VaultLocked` event data. If wind-down is entered before any lock, `cutoff_nonce` is 0 and no lock is pre-cutoff.

The cutoff is recorded once and does not change later.

## Base side

The Base token should stop minting claims for locks with `lockNonce >= cutoff_nonce` once `active` is 1, and keep accepting claims for locks with `lockNonce < cutoff_nonce`, so locks made before wind-down are not stranded. Burns stay open. This is for Techno's token.

## Sync status

The vault source is the r6 vault reviewed by the head of security: cw/hardening-r6 at 23479426ea756f99f05091bca6924581daa6cac7. Mainnet deployment still requires the head of security's review of the unified commit and the final deployment configuration, plus the user's approval.

## Base wind-down

The Base token's wind-down is also one-way; it has no exit function. The timelock can only raise the cutoff with raiseCutoff, and the corrected value must never exceed the vault's cutoff_nonce. Every enterWindDown and raiseCutoff call **must** use node deploy/winddown-calldata.mjs to generate calldata after finality. See [the wind-down runbook](WIND-DOWN-RUNBOOK.md), including recovery when the Base cutoff is too low.

## Relayer claim guard

Before signing each claim, the relayer reads the current `wind_down()` view. While
`active` is 1, it refuses to sign claims whose `lockNonce >= cutoff_nonce` and still signs
earlier locks. Refused locks are logged and skipped so they do not block other claims.
If the view is unavailable or malformed, signing fails and the scan cursor does not advance;
the relayer retries on the next poll. The relayer rechecks staged claims before publishing
them and applies the same rules when serving stored claims over HTTP or submitting them.
Releases do not depend on this view. This relayer requires a vault that implements
`wind_down()`; older vaults without it cannot produce claims.
