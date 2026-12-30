# WrappedBBC Claim & Burn Message Format (Base EVM)

> **Status:** Beta · AI security-reviewed, not yet independently audited.
> **Applies to:** `evm/src/WrappedBBC.sol`, `relayer/relayer.mjs`, `relayer/evm-submitter.mjs`, `web/index.html`, and any user-facing bridge UI.
> **Security review:** Incorporates Head of Security `H-2` (immutable `bbcChainId` in EIP-712 claim digest), `H-3` (`bbcTo != bbcVault` on burn), and `L-3` (`sigs.length == threshold`).

---

## 1. EIP-712 Domain

Operators sign mint claims using **EIP-712** (`OpenZeppelin EIP712("WrappedBBC", "1")`).

| Field | Type | Value |
|---|---|---|
| `name` | `string` | `"WrappedBBC"` |
| `version` | `string` | `"1"` |
| `chainId` | `uint256` | `84532` (Base Sepolia) or `8453` (Base Mainnet) |
| `verifyingContract` | `address` | Deployed `WrappedBBC` contract address on Base |

Domain typehash (standard EIP-712):
```text
EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)
```

---

## 2. Claim Struct & Types

```solidity
bytes32 public constant CLAIM_TYPEHASH = keccak256(
    "Claim(uint32 bbcChainId,bytes32 bbcVault,bytes32 bbcTxId,uint32 bbcEventIndex,uint64 lockNonce,address to,uint256 amount)"
);
```

| Field | Solidity Type | Source / Meaning |
|---|---|---|
| `bbcChainId` | `uint32` | Immutable on `WrappedBBC`: `3149922305` (`0xBBC00001`) for BBC mainnet, `3149922307` (`0xBBC00003`) for BBC regtest (**H-2**) |
| `bbcVault` | `bytes32` | Immutable 32-byte BBC vault contract address (raw decoded bech32m payload) |
| `bbcTxId` | `bytes32` | 32-byte BBC lock transaction id (`LogInfo.txid` from `bbc_getLogs`, non-zero) |
| `bbcEventIndex` | `uint32` | Event index within that BBC transaction (`LogInfo.index` from `bbc_getLogs`) |
| `lockNonce` | `uint64` | Monotonic vault lock nonce from `VaultLocked` event data (bytes `0..8`, LE), starting at 0. During wind-down, only signed claims with `lockNonce < windDownCutoffNonce` can mint |
| `to` | `address` | Fixed EVM recipient address (`!= address(0)`, `!= address(token)`) |
| `amount` | `uint256` | Amount in 18-decimal base units (`amount > 0`, matching BBC 18 decimals) |

### Replay Protection Key
Replay protection on `WrappedBBC` is keyed on **`(bbcTxId, bbcEventIndex)`**:

```solidity
bytes32 claimId = keccak256(abi.encode(bbcTxId, bbcEventIndex));
```

- Read helper: `token.isClaimed(bytes32 bbcTxId, uint32 bbcEventIndex) external view returns (bool)`
- Digest helper: `token.claimDigest(bytes32 bbcTxId, uint32 bbcEventIndex, uint64 lockNonce, address to, uint256 amount) external view returns (bytes32)`
- Claim id helper: `token.computeClaimId(bytes32 bbcTxId, uint32 bbcEventIndex) external pure returns (bytes32)`

---

## 3. `claim()` Function Signature & Signature Ordering Rule

```solidity
function claim(
    bytes32 bbcTxId,
    uint32 bbcEventIndex,
    uint64 lockNonce,
    address to,
    uint256 amount,
    bytes[] calldata sigs
) external;
```

### Signature Rules
1. **Exact count (`L-3`):** `sigs.length == threshold` (currently `2` for 2-of-3).
2. **Canonical 65-byte ECDSA (low-`s`):** Each signature is `r (32B) || s (32B) || v (1B, 27 or 28)`. OpenZeppelin `ECDSA.recover` rejects non-65-byte signatures, high-`s` malleable signatures (`s > secp256k1n / 2`), invalid `v`, and `address(0)`.
3. **Strict ascending signer order:** Signatures **MUST** be sorted by recovered signer address in strictly ascending numerical order:
   ```text
   uint160(signer_0) < uint160(signer_1) < ... < uint160(signer_{threshold - 1})
   ```
   This prevents duplicate signers and guarantees `signer_0 != address(0)`.
4. **Active operator check:** Every recovered signer must satisfy `token.isOperator(signer) == true`.
5. **Front-running safety:** Anyone (the recipient, a relayer, or a third party) may submit `claim(...)`; tokens are always minted to the signed, fixed `to` address.

### JavaScript / TypeScript Sorting Snippet
```js
// sigEntries: Array<{ signer: `0x${string}`, signature: `0x${string}` }>
const sortedSigs = [...sigEntries]
  .sort((a, b) => (BigInt(a.signer) < BigInt(b.signer) ? -1 : 1))
  .map((e) => e.signature);
```

---

## 4. Burn-to-BBC Interface (for UI completeness)

```solidity
function burnToBBC(bytes32 bbcTo, uint256 amount) external;

event Burned(
    uint256 indexed burnNonce,
    bytes32 indexed burnId,
    address indexed from,
    bytes32 bbcTo,
    uint256 amount
);
```

- `bbcTo`: 32-byte BBC recipient address (decoded from bech32m `bbc1...` / `tbbc1...` / `rbbc1...`). Must be non-zero and `!= bbcVault` (**H-3**).
- `amount`: `0 < amount <= 100 ether` (18 decimals).
- `burnId`: `keccak256(abi.encode(block.chainid, address(this), bbcChainId, bbcVault, burnNonce))`.

---

## 5. Worked Test Vector (Base Sepolia `84532`)

> Throwaway test keys only — never use on any live network.

### Domain
- `name`: `"WrappedBBC"`
- `version`: `"1"`
- `chainId`: `84532`
- `verifyingContract`: `0x1111111111111111111111111111111111111111`
- **`domainSeparator`**: `0x6ed37c8e5aad6a2c52ff300ccc651ef0d69b6233506ffb14200afe93e93bb272`

### Claim Fields
- `bbcChainId`: `3149922305` (`0xBBC00001`)
- `bbcVault`: `0xabababababababababababababababababababababababababababababababab`
- `bbcTxId`: `0xcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd`
- `bbcEventIndex`: `0`
- `lockNonce`: `42`
- `to`: `0x2222222222222222222222222222222222222222`
- `amount`: `10000000000000000000` (`10 wBBC`)

### Derived Hashes
- **`claimId`**: `0x729a52d3615aaf5465e9bc938bf65c128bdf72abd751cbe4c0c1ac724a02d3f2`
- **EIP-712 `digest`**: `0x69d646e6120068c6a40ff7762776fe1156204fa7724d211a2931ca6f1679cb25`

### Sorted Signatures (`sigs[0]` then `sigs[1]`)
1. **`sigs[0]`** — Signer `0x123ABAF7a75FE084F7F5Bf8dd7e3e6D9E6027B3b` (test key `0x...1001`):
   `0x5768dc3f5f699b02177194fd742fd9576d20dc263d43fd6f7c542f74228cf81877199309f0eae6548d550b965d3419d9666990af9427cdd0a7019d386866e33c1c`
2. **`sigs[1]`** — Signer `0x9B11740EA6d46b9176B1eBB69a1672BE9c2c63d8` (test key `0x...1002`):
   `0x9e328ae85f0ea6a540bee4d93d88c5e2e34eacc71f56010dadb404f751e327c830e998e190f5010d9d984c84b57256ad67ac6441674944a8cc7118a9b14dc68e1c`

Note: `0x123ABAF7... < 0x9B11740E...`, so `sigs = [sigs[0], sigs[1]]`.

### Verification (viem or ethers v6)
```js
// viem
import { recoverTypedDataAddress } from 'viem';
const recovered = await recoverTypedDataAddress({
  domain,
  types: { Claim: [
    { name: 'bbcChainId', type: 'uint32' },
    { name: 'bbcVault', type: 'bytes32' },
    { name: 'bbcTxId', type: 'bytes32' },
    { name: 'bbcEventIndex', type: 'uint32' },
    { name: 'lockNonce', type: 'uint64' },
    { name: 'to', type: 'address' },
    { name: 'amount', type: 'uint256' },
  ] },
  primaryType: 'Claim',
  message,
  signature: sig,
});
// Must equal expected operator address AND await token.isOperator(recovered) === true.

// ethers v6
const recoveredEthers = ethers.verifyTypedData(domain, types, message, sig);
```
