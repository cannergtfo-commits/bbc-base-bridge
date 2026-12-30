# Base (EVM) Operator, Key Custody & Signature-Serving Plan

> **Status:** Beta · AI security-reviewed, not yet independently audited.
> **Scope:** Base Sepolia (`84532`) and Base Mainnet (`8453`) side of the 2-of-3 BBC-to-Base bridge.
> **Addresses:** Head of Security `H-4` (operator/RPC isolation), `M-2` (confirmation floor & solvency monitoring), `M-3` (encrypted keystores), `M-6` (pause/unpause governance).

---

## 1. Operator Placement (Strict 1-Key-Per-Host Rule)

**Hard rule:** Never place two operator keys on the same machine, backup volume, or password manager entry.

| Operator | Host | OS / Supervision | Local BBC Node | Independent Base RPC Provider (`H-4`) |
|---|---|---|---|---|
| **Operator 1** | Cloud server (`<OPERATOR_1_HOST>`) | Linux `systemd` (`bbc-bridge-relayer.service`, non-root user `bbc-bridge`) | Loopback `127.0.0.1:8645` archive node (do **not** alter `bbc-node` or `<OTHER_COLOCATED_SERVICE>` without explicit OK) | Primary: Alchemy (Base); Fallback: `https://mainnet.base.org` |
| **Operator 2** | <OPERATOR_2_HOST> | Windows Service / Scheduled Task (or WSL2 systemd) | Local loopback BBC node | Primary: QuickNode or Infura (Base); Fallback: `https://base.drpc.org` |
| **Operator 3** | <OPERATOR_3_HOST> | Dedicated non-admin user service | Local loopback BBC node | Primary: `https://base-rpc.publicnode.com`; Fallback: `https://1rpc.io/base` |

### Mitigating Correlated 2-of-3 Failure (`H-4`)
- **Independent Base RPCs:** Each operator uses a different primary Base RPC provider so a single compromised/stale RPC cannot spoof finalized `Burned` events to 2 operators simultaneously.
- **Host & Credential Isolation:** Distinct OS accounts, no shared SSH keys between <OPERATOR_2_HOST>, <OPERATOR_3_HOST>, and cloud server, and no shared synced folders (OneDrive/Dropbox/git) containing keys or `state.json`.
- **Honest Trust-Model Disclosure:** Because <OPERATOR_2_HOST> and <OPERATOR_3_HOST> share a home LAN and all three hosts are user-operated, this is a **single-owner 2-of-3** deployment at launch. Public UI/docs must state this plainly; bringing on 1–2 independent external co-signers is recommended before raising caps above beta levels.

---

## 2. Key Storage & Role Separation

| Key / Role | Purpose | Storage | Never Co-Located With |
|---|---|---|---|
| **Operator 1/2/3 EVM key** | Signs EIP-712 `Claim` digests only (holds minimal ETH only if `SUBMIT_CLAIMS=1`) | Encrypted Ethereum V3 keystore (`OPERATOR_KEYSTORE_FILE`, `0600`, or a Windows ACL limited to the owner, SYSTEM and Administrators) + separate password file (`0600`) outside `/workspace`. Plaintext `OPERATOR_KEY` is refused unless `ALLOW_PLAINTEXT_OPERATOR_KEY=1` (local tests only) | Any other operator key or admin key |
| **Operator 1/2/3 BBC key** | Signs `vault.release` / `pause` / `unpause` via `bbc-bridge-signer` | Encrypted `BBCKEYS1` keystore (`0600`) + password file (`0600`) | Any other operator key |
| **Deployer key** | One-time `DeployWrappedBBC` broadcast | Ephemeral hardware/keystore wallet; receives **zero** post-deploy roles | Admin / Operators |
| **`DEFAULT_ADMIN_ROLE`** | `unpause()`, `rotateOperator()`, `addOperator()`, `removeOperator()`, `setThreshold()` | **OpenZeppelin `TimelockController`** (48h delay on mainnet) whose proposer/executor is a **Safe 2-of-3 multisig** on hardware signers | Hot relayer hosts |
| **`PAUSER_ROLE` (Guardian)** | Emergency `pause()` only (cannot unpause or touch operators) | Dedicated Safe multisig or hardware key (plus any 1-of-3 active operator can also call `pause()`, per `M-6`) | Admin timelock |

---

## 3. Claim Signature Sharing & Serving Architecture

### Recommended Production Design: Cryptographically Authenticated Signature Board
Rather than exposing operator hosts directly to the public internet, each operator's relayer **pushes** its signed EIP-712 claims outbound over HTTPS to a stateless, zero-key **Signature Board** at `https://bridge.blazarforce.net/api/sigs` (behind Caddy TLS on the cloud server, optionally mirrored to a secondary static/Cloudflare Worker board).

1. **Write path (`POST /api/sigs`):**
   - Payload (<= 1 KiB JSON): `{ bbcTxId, bbcEventIndex, lockNonce, to, amount, signer, signature }`.
   - **Authentication without shared secrets:** The board recovers the EIP-712 signer from `(domain, Claim, signature)` and checks `WrappedBBC.isOperator(recovered)` (cached with 60s TTL). Non-operator or invalid signatures are rejected with `403` before touching storage.
   - **Idempotency & dedupe:** Stored in SQLite keyed by `(claimId, signer)`. Duplicate posts return `200 OK`.
   - **Rate limits:** Max 30 writes/min per operator address; max body 1 KiB.
   - The write path is server-to-server only: no CORS headers, and browser requests are rejected.
2. **Read path (`GET /api/claims/:evmAddress`, `GET /api/claim/:claimId`):**
   - Public, read-only, short-lived caching. The address listing is paginated.
   - Per-IP rate limit at Caddy (e.g. 60 req/min/IP).
   - CORS, without credentials, allows only `https://bridge.blazarforce.net`,
     `https://nft.blazarforce.net`, and `http://localhost:<port>` when development CORS is enabled.
   - Response JSON, errors, pagination and CORS are defined in [SIG-BOARD-API.md](SIG-BOARD-API.md).
     The board itself is not implemented yet.
3. **Permissionless Submission:**
   - The user's browser (or any relayer with `SUBMIT_CLAIMS=1`) fetches the signatures, verifies them
     locally against `WrappedBBC.isOperator`, sorts strictly ascending by signer address, and calls
     `WrappedBBC.claim(...)` with exactly `threshold` signatures (BR1-1).
   - Front-running is harmless: `to` is fixed inside the signed EIP-712 struct.
4. **Availability & DoS Resilience:**
   - **Zero custody risk:** The board holds no private keys; a compromised board cannot forge claims or steal funds.
   - **Board outage fallback:** Every operator persists its own signatures in local `state.json` (`0600`, fsynced) and serves `GET /claims/:addr` locally. During a board outage, operators can re-push from `state.json` once restored, or users/submitters can query a fallback board or operator endpoint over Tailscale/VPN.

---

## 4. Failure & Incident Runbooks

### Scenario A: One Operator Host Down (1 of 3 offline)
- **Impact:** None on liveness — remaining 2 operators still meet the 2-of-3 threshold for both Base claims and BBC vault releases.
- **Response:** Alert fires after 5 min of stalled `scannedBbc`/`scannedEvm`. Bring host back online; relayer resumes idempotently from `state.json` (5-block Base rescan overlap, exact BBC height cursor).

### Scenario B: One Operator Host Compromised (1 of 3 keys stolen)
- **Impact:** Attacker **cannot** mint wBBC or release BBC alone (needs 2 of 3).
- **Response:**
  1. **Pause immediately:** Guardian or either honest operator calls `WrappedBBC.pause()` on Base (instant, no timelock); the 2 honest operators vote `vault.pause()` on BBC.
  2. **Rotate on Base:** Safe multisig schedules `WrappedBBC.rotateOperator(compromisedOp, freshOp)` on `TimelockController` (48h delay on mainnet). `compromisedOp` is **permanently revoked** (`A -> B -> A` blocked).
  3. **BBC vault note:** Because BBC vault operators are compiled in, a compromised BBC operator key requires draining/migrating to a newly deployed vault with fresh operators before unpausing.
  4. **Verify & unpause:** Confirm `totalSupply() <= vaultBBCBalance`, then execute `unpause()` via timelocked Safe.

### Scenario C: Two Operator Hosts Compromised (2 of 3 keys stolen)
- **Wind-down:** Enter wind-down on the BBC vault first and wait for finality. Read `wind_down()` and confirm it is active. The guardian or timelock then calls `enterWindDown(cutoffNonce)` with the vault's `cutoff_nonce`. Only claims with `lockNonce < cutoffNonce` mint during wind-down. The guardian cannot change an existing cutoff; only the timelock can raise it with raiseCutoff, and never above the vault's cutoff_nonce. Wind-down is one-way on both chains; there is no exit. Burns during wind-down bypass the emergency burn limit. Pause overrides wind-down and stops both directions. Every `enterWindDown` and `raiseCutoff` call **must** use calldata from `deploy/winddown-calldata.mjs`; see [the wind-down runbook](WIND-DOWN-RUNBOOK.md), including recovery from a cutoff that is too low.
- **Damage ceiling:** No default per-transaction or daily caps. Two compromised operator keys can mint unbacked wBBC and release the entire vault until the bridge is paused. This full-loss risk is accepted for the temporary bridge. The guardian can enable or tighten emergency rate limits on Base claims and burns; only the timelock can loosen or disable them.
- **Response:** Guardian calls `WrappedBBC.pause()` immediately (cannot be unpaused by operators!). Freeze bridge permanently and coordinate recovery from remaining honest balances.

---

## 5. Production Relayer Operations & Monitoring

### Finality & Reorg Policy
- **BBC -> Base:** Wait for `max(120, bbc_chainInfo.finality.recommended_confirmations)` blocks (~60 min; BBC max reorg depth is 100). Buffer all `bbc_getLogs` pages for a range before signing any claim (`M-1`). Fail closed on `unavailable_blocks`. `BBC_CHAIN_ID` and `BBC_GENESIS_ID` are required at startup (no defaults), and the relayer fails closed if the node omits `chain_id` or `genesis_id` or either differs (BR1-2). The `VAULT` bech32m prefix must match `BBC_CHAIN_ID` (BR1-6). Pages are signed into a temporary map that is merged only after the whole range succeeds (BR1-5).
- **Base -> BBC:** Scan `Burned` events strictly up to Base `finalized` block tag (Ethereum L1 finality, immune to L2 sequencer reorgs), with 5-block idempotent rescan overlap and adaptive `eth_getLogs` chunk halving (500 -> 10 blocks).
- **RPC CU Budget (Base):** Polling `eth_blockNumber`/`getBlock(finalized)` + 1 `eth_getLogs` every 30s = ~2,880 polls/day (~86k polls/month), comfortably inside free tiers.

### systemd Unit Template (Linux hosts)
```ini
[Unit]
Description=BBC-Base Bridge Relayer (Operator)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=bbc-bridge
Group=bbc-bridge
WorkingDirectory=/opt/bbc-bridge/relayer
EnvironmentFile=/etc/bbc-bridge/operator.env
ExecStart=/usr/local/bin/node /opt/bbc-bridge/relayer/relayer.mjs
Restart=on-failure
RestartSec=10
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ReadWritePaths=/var/lib/bbc-bridge

[Install]
WantedBy=multi-user.target
```

### Mandatory Alerts (`M-2`)
1. **Solvency invariant:** Page immediately if `WrappedBBC.totalSupply() > bbc_getBalance(VAULT)` (should NEVER happen).
2. **Pause event:** Alert on any `Paused` / `Unpaused` or `VaultPaused` / `VaultUnpaused` event.
3. **Emergency limits:** Alert on every `EmergencyLimitsUpdated` event and monitor unusually large claims and burns.
4. **Stalled relayer / missing logs:** Alert if `scannedBbc` or `scannedEvm` does not advance for > 15 min, or on any `unavailable_blocks` error.
5. **Submitter gas floor:** Alert if submitter ETH balance on Base drops below `0.01 ETH` (when `SUBMIT_CLAIMS=1`).

## Required release stagger configuration (round 5)

Every relayer, including one running with releases off, requires these settings and refuses to start if any is missing or inconsistent:
- OPERATOR_INDEX: 0, 1 or 2.
- VAULT_OPERATORS: the three public BBC addresses, comma-separated, in the exact order of OPERATORS compiled into the deployed vault.
- OPERATOR_BBC_ADDRESS: the public BBC address corresponding to the BBC keystore used by this relayer's release wrapper.

The relayer decodes and validates these addresses and requires OPERATOR_BBC_ADDRESS to be at position OPERATOR_INDEX in VAULT_OPERATORS. Also set the same STAGGER_BLOCKS (0-5, default 3) on all three relayers.

The deployed vault has no view that returns its operator list. Adding one would change the vault wasm and require a new deployment. The relayer receives only the path of RELEASE_CMD, a wrapper that sets its own BBC keystore, and it only loads its Base signing key, so it cannot derive its BBC address itself. The Base token stores operators as an unordered mapping, which can also change when operators are rotated. For these reasons the check uses pinned public configuration. The launcher must take both address settings from the reviewed deployment record, and each OPERATOR_BBC_ADDRESS must match the keystore in that operator's wrapper. The check detects inconsistent configuration; it does not prove which key the wrapper will use.

## Round 6 operator checks

Each release wrapper must set `EXPECTED_OPERATOR_ADDRESS` to that operator's `OPERATOR_BBC_ADDRESS`. The signer refuses to sign, exits 2, and prints no txid unless the address derived from the decrypted BBC keystore equals it. See `scripts/templates/release-wrapper.sh.template`.

Before starting relayers, run `node scripts/check-vault-operators.mjs --wasm <pinned vault.wasm> --record <deployment record>` with `VAULT_OPERATORS` set. It checks the configured list against the operators compiled into the pinned wasm and against the deployment record. The vault still has no `operators()` view.

The per-transaction and daily caps are removed by the user's decision. The accepted risk is that a compromise of two operator keys, or a critical bug, can drain the vault.

## Planned mainnet operation

The user remains the sole operator. Two hot operator keys run on separate machines; the third key is in cold storage as a manual backup. The Safe is 2-of-3, with the cold key and hardware wallets if available; owner addresses follow later. Users will most likely pay their own claim gas (`SUBMIT_CLAIMS=0`).
