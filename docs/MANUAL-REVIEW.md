# Manual review of held burns (CW-3)

**Beta · AI security-reviewed, not yet independently audited.**

The relayer records a Base burn as `manual_review`, with `payload: null`, when its recipient
is not 32-byte hex, is the vault itself or is zero, or when its amount is not a positive integer within u128. Round 6 removed the 100 BBC size limit.
It never submits these records automatically. The current WrappedBBC contract already rejects
burns to the vault and to zero, and out-of-range amounts.

There is no refund or re-mint path on Base. Recovery is a BBC release for the **same burn id**.
The vault records that burn id under `D || burn_id`, so it pays each burn at most once, even if
the recipient differs. Never create a new burn id to recover a burn.

## Alerts

- `GET /status` returns `"manualReview": { "count": N, "alert": N > 0 }`. The count also
  remains in `releaseStateCounts.manual_review`.
- The relayer writes an `!!! ALERT` line to stderr when it records such a burn and again after
  every 30-second loop while any remain. Set up log monitoring or a poll of `/status` to notify
  the operators.
- Find the record in the relayer's `STATE_FILE` (default `state.json`) under
  `releases[<burnId>]`. It contains `manualReason`, `txHash`, `logIndex`, `blockNumber`,
  `bbcTo` and `amount`.

## 1. Decide whether recovery is possible

| Reason | Action |
|---|---|
| Unusable recipient (vault, zero, malformed) | Redirect only if the Base address that burned the tokens (the `from` field of `Burned`) authorizes a corrected recipient. |
| Amount is zero | Nothing was burned. Leave the record unchanged and record the decision in the incident log. |
| Amount above 100 BBC | The immutable vault cannot release more than 100 BBC in one release, and each burn id can be released only once. Do **not** invent other burn ids or release a partial amount, which would forfeit the rest. Leave it held and escalate to the project owner. |

If two operators do not agree, or anything looks like an incident, do not release. Two operators
can pause the vault with `bbc-bridge-signer pause --yes`.

## 2. Verify the burn on Base (each operator, independently)

Each of at least two operators does this on their own machine, using their own Base RPC provider
and their own BBC node. Load the same public bridge settings the relayer uses.
`EVM_RPC` for the verification helper must be a single URL. Run from the repository root, and
set `STATE_FILE` to the relayer's state file.

For a redirected burn, the burner signs a personal-message request (EIP-191) with the Base
address that emitted the burn, for example:

```text
BBC bridge manual redirect
Base chain id: <EVM_CHAIN_ID>
WrappedBBC: <TOKEN>
Burn id: <burnId>
BBC chain id: <BBC_CHAIN_ID>
BBC vault: <VAULT>
Corrected recipient: <bech32m address>
Amount (base units): <amount>
```

Verify the signature and store the message with the incident record:

```sh
cast wallet verify --address <burner-address> "$(cat "$MESSAGE_FILE")" "$SIGNATURE"
```

If the burner is a smart-contract wallet, verify its authorization under that wallet's rules
(ERC-1271) instead. If command substitution removed a trailing newline, use exactly the message
that was signed.

Then verify the burn:

```sh
BURN_ID=0x...            # burnId from the relayer record
CORRECTED=bbc1...        # corrected recipient, as requested by the burner

node scripts/verify-manual-burn.mjs "$BURN_ID" "$CORRECTED"
```

CW2-2: for a redirected recipient, also pass the burner's signature:

```sh
BURNER_REDIRECT_SIGNATURE=0x... node scripts/verify-manual-burn.mjs "$BURN_ID" "$CORRECTED"
```

The helper rebuilds the message above (fields exactly as printed: `WrappedBBC` checksummed,
`Burn id` lowercase 0x hex, `BBC vault` as configured, `Corrected recipient` lowercase bech32m)
and checks the EIP-191 signature against the `Burned` event's `from`. It refuses a redirect with
a missing or invalid signature. `redirectAuthorization` in the output is `verified` or
`not_required`. A smart-contract burner (ERC-1271) is not checked by the helper.

The helper is read-only. It checks the Base chain id, a successful and finalized receipt in the
canonical block, the `Burned` event emitted by `TOKEN`, the burn id, the token's BBC chain and
vault, the BBC chain id and genesis, and the pinned vault code hash. It recomputes
`keccak256(abi.encode(Base chain id, token, BBC chain id, BBC vault, burn nonce))`.
If the record has no `txHash`, set `EVM_BURN_TX` to the Base transaction. Omit `$CORRECTED`
to pay the original recipient.

The output contains the 80-byte `payload`: `burn_id[32] | recipient[32] | amount u128 LE`.
Compare its `burnedBy` and other fields with the signed redirect request.

To inspect the raw Base receipt as well:

```sh
cast chain-id --rpc-url "$EVM_RPC"
cast receipt <base-tx-hash> --rpc-url "$EVM_RPC" --json
cast block finalized --rpc-url "$EVM_RPC" --field number
```

If `alreadyReleasedAtBbcTip` is true, do not send another release. Wait until that release has
at least 120 confirmations and go to step 5.

## 3. Record approval by two operators

Save an incident record containing the burn id, Base transaction, verification output, the
burner's redirect authorization (if any), the exact payload, and the names of the two approving
operators with timestamps. Each approving operator must independently produce the **same
payload**. Votes for different payloads never combine.

## 4. Run the signer

The first operator runs these commands on their own host, with the signer's usual environment:
`KEYSTORE_FILE`, `KEYSTORE_PASSWORD_FILE`, `VAULT`, `BBC_RPC`, `BBC_NETWORK`, and for
regtest `BBC_CHAIN_ID` and `BBC_GENESIS_ID`.

```sh
PAYLOAD=<payload printed by verify-manual-burn.mjs>

# Preview the decoded payload; exits 11 before loading a key.
bbc-bridge-signer --manual "$PAYLOAD"

# Simulate only; exits 10 and sends nothing.
DRY_RUN=1 bbc-bridge-signer --manual "$PAYLOAD" --yes

# Send this operator's vote.
DRY_RUN=0 bbc-bridge-signer --manual "$PAYLOAD" --yes
```

The first vote is complete when that command exits 0 after at least 120 confirmations.
Then the second operator runs the same three commands with the identical payload. The second
distinct vote pays out. The third operator should not send anything unless one of the first two
transactions has definitely failed or expired.

The relayer continues to call `bbc-bridge-signer <payload>` for automatic releases; do not add
`--manual` to `RELEASE_CMD`.

| Signer result | Next step |
|---|---|
| exit 0 | Release or vote confirmed. Run the verification helper to see whether the burn is released. |
| exit 5 | Pending. Do not resend immediately. Track the printed `txid` with `bbc_getTransaction`. After `valid_until`, rerun the verification helper before retrying. |
| exit 3 | Simulation refused, for example because the vault is paused, the daily cap is reached, or this operator already voted. Check the vault before retrying. |
| exit 6 | Included but failed, or expired without inclusion. Rerun the verification helper and a dry run before sending again. |
| exit 10 | Dry run only; nothing was sent. |
| exit 11 | Confirmation `--yes` missing. |

## 5. Close the record on every relayer

After the second vote, check the payout transaction returned by the BBC node:

```sh
curl -s "$BBC_RPC" -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"bbc_getTransaction","params":{"txid":"<payout-txid>"}}'
curl -s "$BBC_RPC" -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"bbc_getReceipt","params":{"txid":"<payout-txid>"}}'
```

The transaction needs at least 120 confirmations, the receipt status must be `success`, and the
success must refer to the payout (the second operator's transaction), not only the first vote.
Rerun the verification helper: `alreadyReleasedAtBbcTip` must be `true`.

Then, on **each** relayer that recorded the burn, including the third operator's:

1. Stop that relayer. A running relayer keeps its state in memory and would overwrite edits.
2. Back up its `STATE_FILE`.
3. Edit the existing record. Keep the record, because the relayer skips burn ids it already has
   when rescanning. Set `state` to `final_already_released` and `submitted` to `true`,
   store the verified `payload`, and add a `manualResolution` object with the incident
   reference, the two approving operators, and the payout txid. Keep the original
   `manualReason` for the audit trail.
4. Validate the JSON, for example with `node -e 'JSON.parse(require("fs").readFileSync(process.argv[1]))' "$STATE_FILE"`,
   and restart the relayer.
5. Check that `/status` `manualReview.count` decreased and run
   `node scripts/check-solvency.mjs`.
