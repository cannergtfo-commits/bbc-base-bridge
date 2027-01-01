# BBC <-> Base bridge

> **NOTICE: The `unify-r7-review` branch is unreviewed. Do not deploy this branch.** See [Current status / how to help](#current-status--how-to-help).

> **WARNING: Testnet/beta only. NOT independently audited. NOT deployed on mainnet.**
> This bridge will not launch on mainnet before the Blazar Bot Chain (BBC) beta ends (block 86400).
> **Do not send real funds.** Use test networks and test funds only.

Status: **Beta · AI security-reviewed, not yet independently audited.** Test deployments exist on BBC regtest and Base Sepolia only.
The original draft is preserved unchanged at tag [upstream-draft](https://github.com/cannergtfo-commits/bbc-base-bridge/tree/upstream-draft). See `docs/STATUS.md` and `docs/ROADMAP.md`.

Feedback is welcome. See [CONTRIBUTING.md](CONTRIBUTING.md), and report vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

Flow: lock BBC in the vault -> wait for finality -> each operator's relayer signs ->
user collects 2 signatures and calls `claim` on Base to mint wBBC.
Return trip: `burnToBBC` on Base -> operators' relayers build a `release` payload ->
`bbc-bridge-signer` signs and sends `release` to the vault (2-of-3).

EVM target: **Base Sepolia (chain id 84532)** first; Base mainnet (8453) only much later.

Operator procedure for burns held for manual review: [`docs/MANUAL-REVIEW.md`](docs/MANUAL-REVIEW.md).

## Current status / how to help

> **WARNING: Testnet/beta only. NOT independently audited. NOT deployed on mainnet.**
> **Do not send real funds.** Use test networks and test funds only.

- **Testnet only.** Deployments are limited to BBC regtest and Base Sepolia. The bridge is unaudited by an independent third party.
- **Internally reviewed baseline.** Commit [`2347942`](https://github.com/cannergtfo-commits/bbc-base-bridge/commit/23479426ea756f99f05091bca6924581daa6cac7) (round 6) passed the internal head of security review for the regtest end-to-end test only. It is not approved for mainnet. Round 6 covers operator binding, release gates, keystore-only keys, network pins, removal of per-transaction and daily caps, and one-way 2-of-3 [wind-down](https://github.com/cannergtfo-commits/bbc-base-bridge/blob/hardening-r6/docs/WIND-DOWN.md).
- **Under review / unreviewed changes.** The [`hardening-r6`](https://github.com/cannergtfo-commits/bbc-base-bridge/tree/hardening-r6) branch contains newer changes that **have not been security-reviewed and must not be deployed**:
  - [`895542d`](https://github.com/cannergtfo-commits/bbc-base-bridge/commit/895542d17fffc329f00c01ae6628abb4226d1c07): the relayer refuses claims at or after the wind-down cutoff.
  - [`55600c5`](https://github.com/cannergtfo-commits/bbc-base-bridge/commit/55600c5651afc0fba9ec11bc75971f144cffe7c6): expiry and cancellation of a lone wind-down vote, a check that the address prefix matches the chain id, and documentation updates. This commit changes the default vault build. The current joint end-to-end test still uses the previously reviewed vault.
  - Unifying this bridge with the Base-side work and preparing for mainnet also remain under review.
- **Unified review branch.** This branch combines Techno's unified BBC/Base commit `e897781` with the follow-up changes from `55600c5` (integrated commit [`40758b3`](https://github.com/cannergtfo-commits/bbc-base-bridge/commit/40758b30daeb1f0a571ae22f5e86de5a6123566d)). **The entire unified branch is awaiting security review and is not approved for deployment.** The current joint end-to-end test continues to use the approved `2347942` builds and the `089f818c` vault.
- **Feedback.** Public input, code review, tests, and documentation improvements are welcome. Open a [GitHub issue](https://github.com/cannergtfo-commits/bbc-base-bridge/issues) with the commit, a description, and, for bugs, steps to reproduce on a test network. You can also open a pull request.
- **Security vulnerabilities.** Do not post them in public issues. Report them privately through [GitHub private vulnerability reporting](https://github.com/cannergtfo-commits/bbc-base-bridge/security/advisories/new), as described in [SECURITY.md](SECURITY.md). Never include private keys, passwords, or other secrets.

## Layout
- `vault/` BBC WASM vault (lock, release, 2-of-3 pause/unpause, per-tx and daily release caps)
- `signer/` Rust operator CLI that signs and sends vault calls
- `evm/` Foundry project for `WrappedBBC.sol` (OpenZeppelin 5.7.0 vendored)
- `relayer/` Node relayer (viem) and its tests
- `web/` static bridge page served by the relayer
- `vendor/` BBC contract SDK, vendored from blazar-bot-chain (see `vendor/SOURCE.md`)

## Test locally (no chain, no funds)
```sh
cargo test --workspace                      # vault + signer unit tests
scripts/build-vault.sh --check              # reproducible wasm build + pinned hashes
(cd relayer && npm install && node --test)  # relayer tests against a fake node
(cd evm && forge test)                      # WrappedBBC tests
```

## Setup notes
1. Vault: set three distinct operator addresses in `OPERATORS` before building. While they are the
   zero placeholder every entry point refuses. Rebuild and re-pin `scripts/expected/vault.txt`.
2. Token: deploy `evm/src/WrappedBBC.sol` on Base Sepolia only after review and explicit approval.
3. Relayers: copy `.env.example`, set `RELEASE_CMD` to the built signer.

Trust and risk: trusted 2-of-3 custody; BBC finality is probabilistic. See `docs/ROADMAP.md`.

## License

This project is licensed under the [MIT License](LICENSE). Vendored third-party code remains under its own licenses.
