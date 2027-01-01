# Roadmap to go-live

Nothing goes live without all three: a head of security review of the exact artifacts, an
independent audit, and the user's explicit OK. Target host: `bridge.blazarforce.net`.

## Networks
1. Local tests only (current stage).
2. Base Sepolia (chain id 84532) + a BBC test network or regtest for the vault.
3. Base mainnet (8453) + BBC beta mainnet, only after the gates above, with low caps.

## Threat model
- **Trusted 2-of-3 custody.** Any two operators can mint wBBC or release locked BBC (within the
  caps) and can pause or unpause the vault. The guardian on Base can pause the token. There is no
  upgrade path and no way to recover from two compromised operators beyond the caps and pauses.
- **Operator separation.** The three operators must run on separate machines with separate keys:
  `<OPERATOR_1_HOST>`, `<OPERATOR_2_HOST>`, and `<OPERATOR_3_HOST>`. Running them all on one
  machine would make it effectively a 1-of-1 bridge. Each operator runs its own BBC node.
- **PoW reorg risk.** BBC is proof of work and hashrate is low during beta, so an attacker who
  briefly out-mines the network could reverse a lock after wBBC was minted, or reverse a release.
  Confirmations reduce but do not remove this risk.
- **Confirmation policy.** Sign a lock only after `bbc_chainInfo.finality.recommended_confirmations`
  (120 blocks, about 1 hour, on mainnet as of December 2026). The relayer currently also refuses to
  sign while `finality.reorg_guard_enforced` is false; if mainnet nodes report the guard off, the
  bridge would stall, so this needs a decision before go-live. Burns on Base wait for the
  `finalized` block tag.
- **Caps as brakes.** Per-tx 100 BBC and 1,000 BBC per day on both sides bound the damage from
  stolen keys. Pause on both sides stops flows while investigating.
- **Missing logs.** If a node cannot serve some blocks' logs, the relayer stops instead of skipping
  them, so locks are not silently lost.

## TODO before go-live
- [ ] Set the three real operator addresses in the vault and the operator EVM addresses and guardian
      in the token; rebuild and re-pin hashes.
- [ ] Run the signer against a local regtest node end to end (release vote, second vote, payout,
      AlreadyExists path, pause). Confirm `bbc_sendRawTransaction` is enabled on the operator's node.
- [ ] Signer: wait for inclusion and check the receipt; handle nonce races if an operator key is
      also used for other transactions; vendor the chain crates so the signer builds standalone.
- [ ] Relayer: persist per-burn submission state from receipts rather than the signer exit code;
      decide the reorg-guard policy; add BBC chain id / genesis pinning so a relayer cannot follow
      the wrong BBC network.
- [ ] Check that `VAULT_HEX` matches `VAULT` (decode bech32m and compare) at startup.
- [ ] Cross-operator signature sharing: today each relayer serves its own signatures over HTTP and
      the web page asks the user for the other relayer URLs. Decide hosting and TLS.
- [ ] End-to-end test on Base Sepolia with test funds, after review.
- [ ] Web page: show pause state, caps, and confirmation progress; review claim grouping.
- [ ] Monitoring and alerting for pauses, cap usage, relayer stalls and unavailable blocks.
- [ ] Head of security review, independent audit, legal review, user's explicit OK.
- [ ] Hosting at `bridge.blazarforce.net` (not started; no server changes made).
