# Status (2026-12-28, PT)

**Beta · AI security-reviewed, not yet independently audited.** Not deployed anywhere. No testnet or
mainnet deploys, no hosting, no funds. Private repo.

## Done in the first hardening round

### Relayer (`relayer/relayer.mjs`)
- Bug fixed: the draft checked `page.unavailable_heights`, but `bbc_getLogs` returns
  `unavailable_blocks` (omitted when empty). The relayer now fails closed: if any blocks in the
  scanned range are unavailable, or the page is malformed, it signs nothing from that range and does
  not advance `state.next`; the range is retried on the next loop. The legacy name is also treated as
  missing logs.
- Field names checked against `crates/bbc-rpc/src/backend.rs`: `items`, `next_cursor`,
  `unavailable_blocks`, `log.contract`, `log.topic`, `log.data`, `best_height`,
  `finality.recommended_confirmations`, `finality.reorg_guard_enforced` all match.
- Addresses: the node prints `log.contract` as lowercase bech32m for its network (`bbc1...`,
  `tbbc1...`, `rbbc1...`) and only accepts bech32m in the `contract` filter (hex is rejected).
  `topic` and `data` are hex without `0x`. The relayer now lowercases and validates `VAULT` at
  startup and compares case-insensitively, so an uppercase or hex `VAULT` can no longer silently
  skip every lock (or fail every query).
- The scan loop only runs when executed directly, so the tests can import it.
- Tests: `relayer/relayer.test.mjs`, 7 passing, against a fake node shaped like bbc-rpc.

### Vault (`vault/`)
- Standalone Cargo workspace at the repo root; SDK crates vendored under `vendor/`.
- Pause / unpause by 2-of-3 operator vote. Votes are keyed by kind and an epoch that increases on
  every pause or unpause, so votes from an earlier cycle never carry over. While paused, `lock` and
  `release` are refused (pending release votes are kept and can finish after unpause).
- Wind-down starts off. The guardian or timelock enters it with enterWindDown(cutoffNonce). Wind-down is one-way; there is no exit. Only the timelock can raise the cutoff, using the helper to ensure it never exceeds the vault cutoff. Earlier locks remain claimable, and burns bypass the emergency burn limit unless the token is paused.
- The original unified vault matched the reviewed r6 vault at 2347942. This unified branch now includes unreviewed wind-down vote expiry and cancellation from 55600c5; the deployed regtest e2e vault remains the reviewed r6 build.
- No per-transaction or daily caps. Amounts must be non-zero. Base token emergency rate limits are off by default; the guardian can enable or tighten them, and only the timelock can loosen or disable them.
- Kept: one release per burn id, release votes keyed by the hash of the whole 80-byte proposal,
  value rejected on release.
- Added: a repeated vote by the same operator is rejected; placeholder or duplicate compiled-in
  operators make every entry refuse (fail closed until real operators are set).
- Unit tests on the SDK mock host: 13 passing.
- Reproducible wasm build: `scripts/build-vault.sh --check` (hashes in `scripts/expected/vault.txt`).
  These hashes are for the placeholder-operator build and change once operators are set.

### Signer (`signer/`)
- `bbc-bridge-signer <payload-hex>` (the relayer's `RELEASE_CMD` contract), or `pause` / `unpause`.
- Reads a BBCKEYS1 keystore and its password from files only; never takes secrets on argv and never
  prints them.
- Builds `Action::CallContract` with the chain crates (`bbc-types`, `bbc-sdk::sign`, ML-DSA-65),
  reads nonce / key scheme / fees over RPC, simulates twice (learn storage deposit, then check),
  and sends only if the simulation status is `success`. A release that reverts with AlreadyExists (5)
  exits 0 so the relayer stops retrying a burn another operator already released.
- Refuses non-loopback RPC URLs and a node whose network differs from `BBC_NETWORK`.
- Unit tests: 4 passing. **Not yet run against a node** (no regtest run yet).
- Depends by path on a sibling checkout `../blazar-bot-chain`; not vendored yet.

### EVM (`evm/`)
- Foundry project (solc 0.8.30, OpenZeppelin 5.7.0 vendored in `evm/lib`).
- There are no per-claim, per-burn or daily caps on `WrappedBBC`. Claims require a non-zero recipient address.
- Target documented as Base Sepolia (84532), later Base mainnet (8453).
- Tests: 12 passing (sorted signatures, unsorted, duplicate signer, non-operator, too few,
  replay, recipient/amount binding, wrong chain id, emergency limits, guardian pause,
  wind-down).

## Known gaps
See `docs/ROADMAP.md`.

## BBC-side review fixes, round 1 (branch `cw/bbc-side-r1`, based on Techno's `base-side` @ `00e27d7`)

Local branch only, not pushed. Nothing deployed. Unit tests only.
Source line numbers in this round-1 table refer to `c1d7190`; round-2 changes are listed below.

Commits:
- `0b9f01d` Vault read-only views, `burn_id` in release vote events, vendored chain crates (L-4).
- `1937489` Signer refuses a release to the vault itself (H-3).
- `8f2d27f` Signer H-1/H-2/M-3/M-5/L-1, relayer H-1 state machine, chain/genesis pinning, reorg policy, H-3/L-6 burn checks, solvency monitor.

| Finding | Status | Where |
|---|---|---|
| H-1 releases fire-and-forget | Fixed | Signer: signs `max_storage_deposit = MAX_STORAGE_DEPOSIT` (`signer/src/main.rs:596`), `DRY_RUN=1` exits 10 (`:658`), waits for inclusion and a receipt at >= 120 confirmations (`check_tx` `:437`), exit 0 only for confirmed success or a confirmed `VaultReleased` for the burn (`burn_released` `:366`); exit 5 pending, 6 included-but-failed. Relayer: `submit()` (`relayer/relayer.mjs:504`) marks done only on `confirmed` / `final_already_released`, tracks `releaseTxids`, and does not re-send while a tx is `sent` and unexpired. |
| H-2 BBC chain id in claim digest | Contract/relayer signing: done by Techno (`3638f01`, `0566a24`); `Claim` typehash includes `uint32 bbcChainId`. BBC-side pinning fixed here | Signer `pinned_chain`/`check_pinned_chain` (`signer/src/main.rs:301`, `:321`); relayer `assertPinnedChain` (`relayer/relayer.mjs:250`). Defaults: chain id 3149922305, genesis `738bb686…91bd`; non-mainnet chain ids must set `BBC_GENESIS_ID`. Missing or different values fail closed. |
| H-3 `bbcTo == vault` | Contract and web: Techno. BBC side fixed | Signer also refuses such a payload (exit 2, `signer/src/main.rs:497`). Relayer burn handling records such burns (also zero `bbcTo`, bad hex) as `manual_review` with no payload, never submitted (`relayer/relayer.mjs:355`). |
| H-4 RPC / custody isolation | Not in this round (operational, mainnet blocker) | — |
| M-1 multi-page leak | Fixed by Techno `716c9dd` (range buffering + PoC test); kept as is | `relayer/relayer.mjs` poll loop |
| M-2 confirmations, reorg policy, monitor | Fixed | >= 120 confirmations enforced, integer checks (`relayer/relayer.mjs` poll); `REORG_GUARD_POLICY=require` (default) or `allow-with-min-confs` (`:59`); read-only `scripts/check-solvency.mjs` (exit 1 if wBBC `totalSupply` > vault balance). Policy decision for mainnet remains the user's. |
| M-3 file modes, pause confirmation | Signer fixed; EVM keystore done by Techno `716c9dd` | `check_private_file` (`signer/src/main.rs:208`) refuses group/other bits; `pause`/`unpause` need `--yes`, else exit 11 (`:514`). |
| M-4 VAULT vs VAULT_HEX | Fixed by Techno `716c9dd`; added HRP vs chain id check | `relayer/relayer.mjs:79` |
| M-5 timeouts, size caps, HTTP status | Signer fixed; relayer timeouts/status by Techno, size cap added here | Signer connect/read/write timeouts, 4 MiB cap, HTTP 200 check; relayer `readCapped` (`relayer/relayer.mjs:141`). |
| M-6 pause governance | Techno `8b04c6f` (EVM) | — |
| L-1 `[::1]` parsing | Fixed | `split_host` (`signer/src/main.rs:71`) |
| L-2 day-boundary burst | Documented only | see below |
| L-3 token name, sigs length | Techno `8b04c6f` | — |
| L-4 unpinned path dependency | Fixed by vendoring `7e67347` | `vendor/bbc-chain/` (+ `SOURCE.md`), `signer/Cargo.toml:11-13` |
| L-5 fsync, 404, bounded status | Fixed by Techno `716c9dd`; `/status` extended here | `relayer/relayer.mjs:670` |
| L-6 amount range | Relayer part fixed; test shadowing is in `evm/` (Techno) | `relayer/relayer.mjs:358` |
| UI: vault views | Added | `paused`, `daily_remaining`, `day_index` (`vault/src/lib.rs:272`, `:294`, `:303`), exported at `:310`. Call with `bbc_call`. |
| UI: burn_id in vote event | Added | Release `VaultVote` is now 35 bytes: kind, operator, votes, burn_id[32] (`vault/src/lib.rs:211`). Pause/unpause votes stay 3 bytes. |
| CW-1 transaction lookup errors treated as unknown | Fixed (round 2) | Relayer `getTransactionOrNull` (`relayer/relayer.mjs:188`) and signer `lookup_tx` (`signer/src/main.rs:195`, deadline check `:893`). Only JSON-RPC error `-32004` with message `not found` means unknown. |
| CW-2 failed receipt acted on after 120 confirmations | Documented only; no code change | Delay described in round 2 below. |
| CW-3 `manual_review` recovery and alerts | Fixed (round 2), runbook and alerting | [`docs/MANUAL-REVIEW.md`](MANUAL-REVIEW.md), read-only `scripts/verify-manual-burn.mjs`, signer `--manual <payload> --yes` (`signer/src/main.rs:651`), `/status` `manualReview` (`relayer/relayer.mjs:780`) and stderr alerts (`:678`). External monitor notifications still need to be configured. |
| CW-4 solvency monitor checks | Fixed (round 2) | `scripts/check-solvency.mjs`: pinned BBC chain/genesis, bech32m prefix, Base `eth_chainId`, vault `code_hash`, finalized Base supply. |
| CW-5 unbounded release log scan | Fixed (round 2) | Vault view `released(burn_id[32]) -> u8` (`vault/src/lib.rs:275`); signer `burn_released` (`signer/src/main.rs:550`); relayer `burnReleasedConfirmed` (`relayer/relayer.mjs:509`). |
| CW-6 decrypted seed zeroization | Confirmed and hardened (round 2) | `decrypt_seed` returns `SecretSeed`, which implements `ZeroizeOnDrop`. The signer also wipes it explicitly after deriving the key pair (`signer/src/main.rs:293`). |
| UI: txids and state in `/status` | Added | Each release has `state` (`pending`, `sent`, `confirmed`, `failed_retryable`, `final_already_released`, plus `manual_review`), `releaseTxids`, `receiptStatus`; `/status` adds `releaseStateCounts` and `recentLocks` (lock txid + event index). Legacy `submitted` is true only when done. |

Vault wasm re-pinned for the reviewed round 6 vault: sha256 `76acad29a45519e39c4791f2d9d6a0891ebed864ea3150b807c766b06588560b`, code hash `e98e78198de31b12b15faeb1d4d3b59623ba9c5084b71f0ef7566a2f1f389934`, 14,669 bytes (`scripts/expected/vault.txt`).
Placeholder operators still compiled in, so these hashes change once real operators are set.

### No default amount caps
Neither the BBC vault nor the Base token has default per-transaction or daily amount caps.
Burns on Base must fit in uint128 because the BBC vault encodes release amounts as uint128.
The Base token has emergency rate limits, off by default. The guardian can enable or tighten
them; only the timelock can loosen or disable them. During wind-down, burns bypass the
emergency burn limit. See [the wind-down runbook](WIND-DOWN-RUNBOOK.md).
Amounts must be non-zero. The Vault day index remains available through `day_index()` for
compatibility. Pause still stops locks and releases. The temporary bridge accepts the risk that
two compromised operator keys can drain the vault.

### Signer exit codes (for `RELEASE_CMD`)
0 confirmed (or confirmed already released) · 2 bad input/config · 3 simulation refused ·
4 RPC failure · 5 pending (track the printed txid) · 6 included but failed (retryable) ·
10 dry run, nothing sent · 11 pause/unpause or `--manual` release without `--yes`.
Stdout lines: `txid <hex>` and `valid_until <height>` (printed only immediately before a broadcast is attempted), `broadcast none` (unsent pending result), `release_status <status>`.

## BBC-side review fixes, round 2

### CW-2: delay before retrying a failed receipt
The relayer and signer act on a failed transaction receipt only after the transaction has at
least 120 confirmations (about one hour at 30-second blocks), or more if a higher minimum is
configured. Until then the relayer record stays `sent` and nothing is resent. This is
intentional, so a shallow reorg cannot cause an early retry. It delays recovery only; the vault
still prevents a second release of the same burn. No code change was made.

### CW-5: looking up released burns
The signer and relayer first call the vault view `released(burn_id)` with `bbc_call`. If it
returns 0, the burn is not released. `bbc_call` reads the current tip, so if it returns 1 they
check only the unconfirmed tail (normally 119 blocks) for a matching `VaultReleased` log. If the
log is there, the release is not yet final; if the complete tail has no such log, the release is
at least 120 confirmations deep, and the view is read once more.

If the view is unavailable (for example an older vault without the view, or an RPC error), they
scan only the most recent confirmed blocks: `BBC_RELEASE_LOOKBACK_BLOCKS`, default 10,000,
maximum 100,000. A malformed successful view response is an error. If the fallback does not find
a release outside that window, it reports not proven; the relayer may retry, and the vault still
refuses a second release. Restore access to the view or inspect such a burn manually if fallback
warnings persist.

### CW-4: running the solvency monitor
`scripts/check-solvency.mjs` now requires `EVM_CHAIN_ID` and a single `EVM_RPC` URL, as
before. It compares that id with `eth_chainId`, reads `totalSupply` at `finalized`, pins the
BBC chain id and genesis like the relayer, checks the `VAULT` prefix against the BBC chain
(`bbc`, `tbbc`, `rbbc`), and compares `bbc_getAccount` `code_hash` with
`scripts/expected/vault.txt`. Any mismatch exits with 2.

## Integration for the e2e test (branch `e2e/integration-r2`)

Built on Techno's `base-side` @ `4557723` (BR2-1 to BR2-4 and the BR2-5 CORS change included)
merged with `cw/bbc-side-r1` @ `3c1b63e`. Local only; nothing pushed or deployed.

### Merge notes
`relayer/relayer.mjs` (5 conflicts) and `relayer/relayer.test.mjs` (4 conflicts) were resolved by hand:

- Config: one `strip0xSafe`, and `BBC_CHAIN_ID` plus `BBC_GENESIS_ID` are required with no mainnet
  default (Base side, BR1-2). The Base-side HRP map, including testnet `tbbc`, checks the `VAULT`
  prefix (BR1-6).
- BBC RPC: the Base-side `readJsonBounded` byte cap is used for BBC RPC and peer responses
  (BR1-7), and it also accepts test doubles that only implement `json()`. The BBC-side error
  handling is kept: `rpcNotFound` is set only for `-32004` "not found" (CW-1), and a missing
  `result` is an error. `RPC_MAX_BYTES` is the cap; `RPC_MAX_RESPONSE_BYTES` is an older alias
  used only when `RPC_MAX_BYTES` is unset.
- Polling: BBC-side `assertPinnedChain` and `REORG_GUARD_POLICY` (default `require`) with the
  120-confirmation floor. Base-side staged claim signing (BR1-5) merged cleanly and is kept.
- Releases: the BBC-side release state machine (`pending`, `sent`, `confirmed`,
  `failed_retryable`, `final_already_released`, `manual_review`) replaces the Base-side
  fire-and-forget `submit()`. Round 6 restored the `ENABLE_RELEASE_CMD` gate (INT2-1): releases run only when
  `RELEASE_CMD` is set and `ENABLE_RELEASE_CMD=1`. Leave
  `RELEASE_CMD` unset until the e2e reaches the release step.
- Tests: both suites are kept.

### BR2-6: out-of-range burns go to manual review
The Base-side L-6 check silently skipped burns with amount 0, amount over 100 BBC, or a
non-integer amount before the BBC-side check could record them. That skip is removed
(`relayer/relayer.mjs`, `pollBurns`). Only amounts that are not positive integers within uint128 remain out of range. Such burns, burns to the vault, to zero, or with a bad
recipient are stored as `manual_review` with `payload: null`, counted in `/status`
`manualReview`, and alerted every loop. Tests: `relayer/relayer.test.mjs` (H-3/L-6 and BR2-6/L-6).

### CW2-1: tip changes during the released check
Signer `burn_released` (`signer/src/main.rs`) and relayer `burnReleasedConfirmed`
(`relayer/relayer.mjs`) record the tip height and `best_id` before the first `released()` view
read, after the view, and after the tail scan and final view read. "Released and not in the
tail" counts as confirmed only if height and block id are unchanged across those reads. If the
tip changed, blocks added after the scanned tail are scanned: a log found there decides by its
own depth, otherwise the result is pending (signer `Unknown`, relayer `false`). A log found in
the tail decides by its depth only if the tip is unchanged since that scan. A missing or
malformed `best_id` is an error. Tests: signer `cw21_*` (3), relayer `CW2-1` (4); all fail on
the previous code.

### CW2-2: redirect authorization
`scripts/verify-manual-burn.mjs` now requires `BURNER_REDIRECT_SIGNATURE` when the corrected
recipient differs from the burned `bbcTo`. It rebuilds the EIP-191 message from
`docs/MANUAL-REVIEW.md` section 2 and verifies it against the `Burned` event's `from`. A missing
or invalid signature exits 2. ERC-1271 contract burners are still checked manually.

## Round 6 changes

- The vault no longer enforces per-transaction or daily lock/release caps, by the user's decision. Pause is kept. `daily_remaining()` stays exported and always returns u128::MAX.
- The vault has a one-way wind-down mode: `enter_wind_down()` is a 2-of-3 operator vote that refuses new locks while releases keep working. The signer accepts `enter_wind_down --yes`. The view `wind_down()` returns the cutoff; see `docs/WIND-DOWN.md`.
- The relayer no longer holds burns above 100 BBC for manual review. It holds an amount only if it is not a positive integer within u128.
- The signer requires `EXPECTED_OPERATOR_ADDRESS` and refuses to sign unless the decrypted keystore matches it (R5-6). Template: `scripts/templates/release-wrapper.sh.template`.
- `scripts/check-vault-operators.mjs` checks `VAULT_OPERATORS` against the pinned vault wasm and the deployment record (R5-7).
- Releases require both `RELEASE_CMD` and `ENABLE_RELEASE_CMD=1` (INT2-1).
- Plaintext `OPERATOR_KEY` is refused on every chain (BR1-4).
- Solvency and manual-review helpers read the vault code hash from `scripts/expected/vault-pins.json` (INT2-2).

### Wind-down vote expiry follow-up
Default vault: sha256 7d9dd6d0180887f6540638e27679d59d972e9ef5602f88e1ac8cb4706d60d2bd, code hash a9381335594d475e06ff724352879fc20337632336a40ab6b8e53ce5cb028260, 16103 bytes. Not yet security-reviewed. The joint regtest e2e remains on code hash 089f818c29fcd2adf17e6952547cedae5fead7df1f121bc912d5060871db32cf.
