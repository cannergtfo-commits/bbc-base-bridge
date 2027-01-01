# BBC <-> Base bridge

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

- **main contains the reviewed r7.** The [e65e41e](https://github.com/cannergtfo-commits/bbc-base-bridge/commit/e65e41e6b500158895571743fb50bdea08442e2b) code, merged into main, passed the internal head of security review for BBC regtest and Base Sepolia only. It includes one-way 2-of-3 [wind-down](docs/WIND-DOWN.md) and relayer fixes for claims affected by a wind-down that is not yet final.
- **Testnet only.** Use BBC regtest and Base Sepolia and test funds only.
- **Not independently audited.** The internal review is not an independent security audit.
- **Mainnet has not launched.** The bridge is not approved for mainnet. Do not use it with real funds.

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
