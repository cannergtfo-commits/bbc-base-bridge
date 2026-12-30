# Base mainnet deploy review — round 2

Supersedes base-mainnet-deploy-r1.md. For head of security review by Jan 8, 2027; mainnet deployment still requires approval. **Not approved for mainnet broadcast.** No mainnet transaction was sent.

## Commits

Local branch base-side. Not pushed. This round starts at 51f73d1 (round 1), which started from round-4 dbdf755.

```text
14781c662c8463ea3ebf41a92987ca7d75cf917d evm: remove default caps and add emergency rate limits
77dd594f4eb9e765d0c8742479808ad9df7b4fb0 vault, relayer: remove fixed bridge amount caps
7c3b233ef163d0a64c2c09a30800c0eff08f924f deploy: verify disabled emergency limits and record operator plan
1c3cc02c920e3973cbe61065de017c2a898f99fc docs: save first Base mainnet deploy review
```

## Changes

- The user decided there are no per-transaction or daily mint/burn caps. The Base token now has no default caps, and its constructor takes no cap parameters. The split between WrappedBBC and WrappedBBCLaunch was removed; the deployment uses WrappedBBC.
- Emergency limits are **off by default**. They use two independent OpenZeppelin 5.7.0 RateLimiter.RefillingBucket instances, one for claims and one for burns. Each refills linearly and is fully refilled after 24 hours.
- PAUSER_ROLE (guardian and timelock) can call restrictEmergencyLimits to enable a limit or lower it. Passing 0 to that function leaves the corresponding direction unchanged and never disables it.
- Only DEFAULT_ADMIN_ROLE (timelock, controlled by the Safe) can call setEmergencyLimits to raise or disable limits. Passing 0 there disables that direction. Disabling resets the bucket.
- Pause behavior is unchanged: guardian, timelock and active operators can pause; only the timelock can unpause.
- The guardian previously could only pause. The newly requested ability to enable or tighten limits is the only expansion of its permissions.
- A burn must still fit in uint128, because the BBC vault encodes release amounts as uint128. This prevents burning wBBC that could never be released; it is an encoding bound, not a transfer policy.
- The local BBC vault, relayer, signer and supporting scripts also had their fixed caps removed, so the whole bridge matches the decision. The BBC side belongs to coding wizard and this commit needs to be integrated there. The existing BBC vault emergency pause is unchanged; the new emergency rate limiter exists only on the Base token.
- PER_TX_CAP and DAILY_CAP were removed from the deployment inputs. The script rejects those obsolete inputs and rejects old capped vault sources or configurations.

## Operator and claim-gas plan

- The user remains the sole operator of the bridge. No external co-signer is planned.
- Bridge signing remains 2-of-3: two hot operator keys run on separate machines, and the third key is in cold storage as a manual backup.
- The Safe is 2-of-3, using the cold key and hardware wallets if available. Safe owner addresses will be provided later.
- The BBC operator keys and the Base Safe are separate signing systems. The final configuration must specify which key is used where; no addresses have been filled in for this plan.
- Users will most likely pay their own claim gas. Relayers should start with SUBMIT_CLAIMS=0.
- Security consequence: without default caps, compromise of both hot operators could mint unbacked wBBC or release the entire vault until someone pauses the bridge or enables limits. All three keys belong to the same person.

## Parameters schema


`node deploy/deploy.mjs --plan` (default) prints the plan and performs read-only checks.
`--fork` deploys to a temporary local Anvil fork. `--broadcast` sends transactions.
`node deploy/verify.mjs <deployment.json> [--post-launch]` verifies against two RPCs.

The BBC vault must be deployed first. Deploy order on Base is Safe, TimelockController, WrappedBBC.

### Required configuration (no defaults)

| Variable | Value |
|---|---|
| CHAIN_ID | 8453 (Base mainnet, bound to BBC mainnet 3149922305) or 84532 (Base Sepolia, bound to BBC regtest 3149922307) |
| SAFE_OWNERS | Comma-separated or JSON array of distinct EVM addresses; new Safe requires this and SAFE_THRESHOLD |
| SAFE_THRESHOLD | Safe threshold, at least 2 and at most the number of owners |
| SAFE_ADDRESS | Alternative: existing canonical Safe 1.4.1 L2 proxy. If SAFE_OWNERS or SAFE_THRESHOLD are also supplied, they must match it |
| GUARDIAN | EVM address that can pause the token and enable or tighten emergency rate limits |
| TIMELOCK_DELAY | Integer seconds, 1 through 2592000; 172800 is the proposed 48 hours |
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

### Broadcast-only and optional inputs

- DEPLOYER_KEYSTORE and DEPLOYER_PASSWORD_FILE: encrypted keystore and password file, both mode 0600.
- DEPLOY_OUT: new output file outside the repository. Existing files are never overwritten.
- SUBMIT_CLAIMS=0 is required; RELEASE_CMD and ENABLE_RELEASE_CMD must be unset.
- CONFIRM_MAINNET: for mainnet broadcast, exactly `8453:<params hash>`, set only after the user approves that plan.
- BASE_RPC and BASE_RPC_SECONDARY: optional RPC overrides, checked against CHAIN_ID.

PARAMS_HASH is SHA-256 of canonical JSON containing the normalized parameters, contract artifact hashes, vault hashes, pinned Safe infrastructure and deployment script hashes.

Safe uses only official Safe 1.4.1 contracts pinned in deploy/safe-1.4.1.json. The Safe is the sole proposer, executor and canceller of the OpenZeppelin TimelockController. The timelock administers itself and the token. The token guardian can pause and can enable or tighten emergency rate limits. Active operators retain their existing ability to pause. Only the timelock can unpause, raise emergency limits or disable them.

There are no per-transaction or daily caps at deployment. The token constructor takes no cap parameters. Obsolete PER_TX_CAP and DAILY_CAP inputs are rejected to catch stale configurations. Emergency limits use separate OpenZeppelin 5.7.0 RefillingBucket limiters for claims and burns, refilling fully every 24 hours.

### Planned mainnet operation

- The user remains the sole operator of the bridge.
- Two hot bridge operator keys run on separate machines. The third key stays in cold storage as a manual backup.
- The Safe is 2-of-3, using the cold key and hardware wallets if available. Owner addresses will be provided later. Use distinct addresses for BBC operator keys and EVM Safe owners unless the user explicitly chooses otherwise.
- Users are most likely to pay claim gas themselves. Keep SUBMIT_CLAIMS=0.


Safe infrastructure is unchanged from round 1: the script uses only the official Safe 1.4.1 addresses and code hashes pinned in deploy/safe-1.4.1.json.

## Base Sepolia dry run (84532)

Fresh 2-of-3 test Safe, separate test guardian, 60-second timelock. Deployed from commit 1c3cc02c920e3973cbe61065de017c2a898f99fc.

| Contract | Address | Transaction | Block | Gas used |
|---|---|---|---|---|
| Safe | 0x57b8BE51AB8e83eC5E6B7f764Fed47Ad808E145D | [0x57130cd6e0725e68810229b79b157d5913feb6c1fb32d1696a21dc2508397fac](https://sepolia.basescan.org/tx/0x57130cd6e0725e68810229b79b157d5913feb6c1fb32d1696a21dc2508397fac) | 78531340 | 306195 |
| TimelockController | 0x452e1d7cFA26fc86ef715285C10ce52813420F0a | [0x3d25a924472f922a3f0e8c43890b07225114b9936c320525a1cffc996bcaafbf](https://sepolia.basescan.org/tx/0x3d25a924472f922a3f0e8c43890b07225114b9936c320525a1cffc996bcaafbf) | 78531351 | 1608964 |
| WrappedBBC | 0x4c642b3e5b4BA656eF7A91351d5f1C1C85b00B0a | [0xbda782c7bbe699721d174ded283c0132329d687fe29e52fed88df37a4be1b1f5](https://sepolia.basescan.org/tx/0xbda782c7bbe699721d174ded283c0132329d687fe29e52fed88df37a4be1b1f5) | 78531360 | 2599863 |

Params hash: 0xbf4a9bf5bc3852dd2705f9d0b60745ac9e870c82afac0ac2533e92c98f44a714. Cost: 0.000027090260610933 Sepolia ETH. Remaining balance: 0.042898737725048141 Sepolia ETH.

Bound to a new uncapped vault on local BBC regtest: rbbc1qqpxjddq8nqedafsx5nnfdtgmsxyarr932yut8gvgq5eqdstu56t5prwvhc (0x026935a03cc196f530352734b568dc0c4e8c658a89c59d0c402990360be534ba), code hash d65403e34b3e52721b3d8a928f3b8db443a9426fd8515b93db81194f71cafd09, BBC tx d81c4b47c1c194bd6820ec2ec159d51f37097e586f481b4279bb6925c637b250, height 1782.

The previous Sepolia launch token, 0xa9B7607B21C990612C8215C9399fD18b7485be44, was left untouched and remains unpaused. The deployer cannot pause it; pausing would require its test guardian.

### Sepolia parameters

```json
{
  "schema": 2,
  "chainId": 84532,
  "deployer": "0x441e7a2560cf5894bEF43BAF9b159D12Bb581f46",
  "safe": {
    "mode": "new",
    "owners": [
      "0x350487456378eb9c818F59a1Fb415Ce5490eB3aa",
      "0xeF75bBb8457071d3B35d0315d5066C67eb8EBb57",
      "0x4230db4bC89d6e54326324b112FEcCC4A66416c2"
    ],
    "threshold": 2,
    "salt": "33774312149590172518361239504108404596651883683998924747337183637045339364749"
  },
  "guardian": "0xe38c3BF2E45905f8345A3cddD6515c8F8a55d656",
  "timelockDelay": "60",
  "emergencyLimits": {
    "mint": "0",
    "burn": "0",
    "windowSeconds": 86400
  },
  "operators": [
    "0x5359aC55DD476fc044122abeE0cfcc9FF63cB548",
    "0x0BE43d28d28a947F05aEfFC4c4f517E0822FF02B",
    "0x268Eb29f144D3a426B9676Bc072bAE271D0b4b97"
  ],
  "operatorThreshold": 2,
  "vaultOperators": [
    "0x3b118f557971c6465f5a331d0167695e15d30af26e591858dd30f1342f78a7d8",
    "0xdfa2bd2587fb86dcf704db3603d8be6e49e3d7f8d9283cae115ad5eb4ab2e2a3",
    "0x767aee4bb9f5c9954e4476046b1e10ae4bbc2af28f8d20b13588007649d21417"
  ],
  "bbcChainId": 3149922307,
  "bbcNetwork": "regtest",
  "bbcGenesis": "0xf1bf1c872a1dab376f182713cbd709759e9328e381027442f30eb0de056a5104",
  "bbcVault": "0x026935a03cc196f530352734b568dc0c4e8c658a89c59d0c402990360be534ba",
  "bbcVaultBech32m": "rbbc1qqpxjddq8nqedafsx5nnfdtgmsxyarr932yut8gvgq5eqdstu56t5prwvhc",
  "vaultCodeHash": "0xd65403e34b3e52721b3d8a928f3b8db443a9426fd8515b93db81194f71cafd09",
  "vaultSha256": "0x5d9ea88b62be23ac77a1729f1732af030b930757a121a49ad95dd0d20d7fb71e",
  "vaultSourceSha256": "0x20995d2013d5bc29497d78663cc4fbd5db6c3cf7fa9d047102b25b70859275b2",
  "tokenName": "Wrapped BBC (Base Sepolia)",
  "tokenSymbol": "wBBC",
  "safeInfrastructure": {
    "version": "1.4.1",
    "source": "https://github.com/safe-global/safe-deployments/tree/main/src/assets/v1.4.1",
    "chains": [
      8453,
      84532
    ],
    "factory": {
      "address": "0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67",
      "codeHash": "0x50c3cdc4074750a7a974204a716c999edd37482f907608d960b2b025ee0b3317"
    },
    "singleton": {
      "address": "0x29fcB43b46531BcA003ddC8FCB67FFE91900C762",
      "codeHash": "0xb1f926978a0f44a2c0ec8fe822418ae969bd8c3f18d61e5103100339894f81ff"
    },
    "fallbackHandler": {
      "address": "0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99",
      "codeHash": "0x7c6007a5d711cea8dfd5d91f5940ec29c7f200fe511eb1fc1397b367af3c42f9"
    }
  },
  "artifacts": {
    "tokenCreation": "0xc3632ba1296ad5f4a2dafe6ae6317f5f77259b735505b3a2dd4246e2684345cf",
    "tokenRuntime": "0x2af836ea8f4913637b1c6a3532484a237eef431fc383f447c6d4b533acc4fe40",
    "timelockCreation": "0xb32d1d94121036a72cf16a59f7ca63907a91a4f6f83d8cc8b1414467b6b6d289",
    "timelockRuntime": "0xf946a6f5601723f1f3f7876656856811193141253fb1d77123a05064a4fc8fa5"
  },
  "deploymentCode": {
    "deploy/common.mjs": "0xea72bd5e4db9e207cf11c79e3c0d5b392503950b3641a23f37c286751a8415d3",
    "deploy/deploy.mjs": "0x5f3166995868e83d300a21d7c55efb820b9ee246be284d780cd3f5f9806edba7",
    "deploy/verify.mjs": "0x4dba1764f9b3809549c915e0b0c2c6a09457a140021df0297506f5fdba2f7b55",
    "deploy/safe-1.4.1.json": "0xf4252b962d0e2fa987c3c7482f209d20712c51bdce9580927a663f376cb889d5"
  }
}
```

## Verifier output

Overall: **PASS**. BBC check: {"checked":true,"height":1782,"codeHash":"0xd65403e34b3e52721b3d8a928f3b8db443a9426fd8515b93db81194f71cafd09","paused":false}

- https://sepolia.base.org: PASS, 74/74 checks at block 78531485
- https://base-sepolia-rpc.publicnode.com: PASS, 74/74 checks at block 78531527

```json
{
  "token": {
    "DEFAULT_ADMIN_ROLE": [
      "0x452e1d7cFA26fc86ef715285C10ce52813420F0a"
    ],
    "PAUSER_ROLE": [
      "0x452e1d7cFA26fc86ef715285C10ce52813420F0a",
      "0xe38c3BF2E45905f8345A3cddD6515c8F8a55d656"
    ],
    "PROPOSER_ROLE": [],
    "EXECUTOR_ROLE": [],
    "CANCELLER_ROLE": []
  },
  "timelock": {
    "DEFAULT_ADMIN_ROLE": [
      "0x452e1d7cFA26fc86ef715285C10ce52813420F0a"
    ],
    "PAUSER_ROLE": [],
    "PROPOSER_ROLE": [
      "0x57b8BE51AB8e83eC5E6B7f764Fed47Ad808E145D"
    ],
    "EXECUTOR_ROLE": [
      "0x57b8BE51AB8e83eC5E6B7f764Fed47Ad808E145D"
    ],
    "CANCELLER_ROLE": [
      "0x57b8BE51AB8e83eC5E6B7f764Fed47Ad808E145D"
    ]
  }
}
```

| Check | https://sepolia.base.org | https://base-sepolia-rpc.publicnode.com |
|---|---|---|
| canonical Safe infrastructure code hashes | PASS "1.4.1" | PASS "1.4.1" |
| Safe owners | PASS ["0x350487456378eb9c818f59a1fb415ce5490eb3aa","0x4230db4bc89d6e54326324b112feccc4a66416c2","0xef75bbb8457071d3b35d0315d5066c67eb8ebb57"] | PASS ["0x350487456378eb9c818f59a1fb415ce5490eb3aa","0x4230db4bc89d6e54326324b112feccc4a66416c2","0xef75bbb8457071d3b35d0315d5066c67eb8ebb57"] |
| Safe threshold | PASS 2 | PASS 2 |
| Safe proxy code hash, singleton, modules and guard | PASS "0xd7d408ebcd99b2b70be43e20253d6d92a8ea8fab29bd3be7f55b10032331fb4c" | PASS "0xd7d408ebcd99b2b70be43e20253d6d92a8ea8fab29bd3be7f55b10032331fb4c" |
| timelock runtime code hash | PASS "0x069b95480b6f13b11a2290ae8c0b1664b72c2d9d88e0787c1eaa57fcc7738d03" | PASS "0x069b95480b6f13b11a2290ae8c0b1664b72c2d9d88e0787c1eaa57fcc7738d03" |
| token runtime code hash | PASS "0x5fa84a6bf41a682f58328f05e63a9745c648789d3ea5544beecb4c0771d51271" | PASS "0x5fa84a6bf41a682f58328f05e63a9745c648789d3ea5544beecb4c0771d51271" |
| safe transaction status | PASS 1 | PASS 1 |
| safe transaction sender | PASS "0x441e7a2560cf5894bef43baf9b159d12bb581f46" | PASS "0x441e7a2560cf5894bef43baf9b159d12bb581f46" |
| safe transaction chain | PASS 84532 | PASS 84532 |
| safe transaction value | PASS "0" | PASS "0" |
| safe factory | PASS "0x4e1dcf7ad4e460cfd30791ccc4f9c8a4f820ec67" | PASS "0x4e1dcf7ad4e460cfd30791ccc4f9c8a4f820ec67" |
| timelock transaction status | PASS 1 | PASS 1 |
| timelock transaction sender | PASS "0x441e7a2560cf5894bef43baf9b159d12bb581f46" | PASS "0x441e7a2560cf5894bef43baf9b159d12bb581f46" |
| timelock transaction chain | PASS 84532 | PASS 84532 |
| timelock transaction value | PASS "0" | PASS "0" |
| timelock created address | PASS "0x452e1d7cfa26fc86ef715285c10ce52813420f0a" | PASS "0x452e1d7cfa26fc86ef715285c10ce52813420f0a" |
| token transaction status | PASS 1 | PASS 1 |
| token transaction sender | PASS "0x441e7a2560cf5894bef43baf9b159d12bb581f46" | PASS "0x441e7a2560cf5894bef43baf9b159d12bb581f46" |
| token transaction chain | PASS 84532 | PASS 84532 |
| token transaction value | PASS "0" | PASS "0" |
| token created address | PASS "0x4c642b3e5b4ba656ef7a91351d5f1c1c85b00b0a" | PASS "0x4c642b3e5b4ba656ef7a91351d5f1c1c85b00b0a" |
| deployment transaction sequence | PASS ["safe","timelock","token"] | PASS ["safe","timelock","token"] |
| created Safe | PASS "0x57b8BE51AB8e83eC5E6B7f764Fed47Ad808E145D" | PASS "0x57b8BE51AB8e83eC5E6B7f764Fed47Ad808E145D" |
| token bbcChainId | PASS "3149922307" | PASS "3149922307" |
| token bbcVault | PASS "0x026935a03cc196f530352734b568dc0c4e8c658a89c59d0c402990360be534ba" | PASS "0x026935a03cc196f530352734b568dc0c4e8c658a89c59d0c402990360be534ba" |
| token emergency window | PASS "86400" | PASS "86400" |
| token emergency mint limit off | PASS "0" | PASS "0" |
| token emergency burn limit off | PASS "0" | PASS "0" |
| token emergency usage empty | PASS "0,0,0,0" | PASS "0,0,0,0" |
| token threshold | PASS "2" | PASS "2" |
| token name | PASS "Wrapped BBC (Base Sepolia)" | PASS "Wrapped BBC (Base Sepolia)" |
| token symbol | PASS "wBBC" | PASS "wBBC" |
| token decimals | PASS "18" | PASS "18" |
| token EIP-712 domain | PASS "0xe9459afe047cc1e9e95c6cab9e61332d2920be586cb31d1df0cfea2cffddbc1c" | PASS "0xe9459afe047cc1e9e95c6cab9e61332d2920be586cb31d1df0cfea2cffddbc1c" |
| timelock delay | PASS "60" | PASS "60" |
| token operator count | PASS "3" | PASS "3" |
| operator 0x5359aC55DD476fc044122abeE0cfcc9FF63cB548 | PASS true | PASS true |
| operator 0x0BE43d28d28a947F05aEfFC4c4f517E0822FF02B | PASS true | PASS true |
| operator 0x268Eb29f144D3a426B9676Bc072bAE271D0b4b97 | PASS true | PASS true |
| token paused | PASS false | PASS false |
| token initial supply | PASS "0" | PASS "0" |
| token timelock/deployer is operator | PASS false | PASS false |
| token no unexpected roles or role-admin changes | PASS 0 | PASS 0 |
| token DEFAULT_ADMIN_ROLE event holders | PASS ["0x452e1d7cfa26fc86ef715285c10ce52813420f0a"] | PASS ["0x452e1d7cfa26fc86ef715285c10ce52813420f0a"] |
| token DEFAULT_ADMIN_ROLE on-chain holders | PASS ["0x452e1d7cfa26fc86ef715285c10ce52813420f0a"] | PASS ["0x452e1d7cfa26fc86ef715285c10ce52813420f0a"] |
| token DEFAULT_ADMIN_ROLE admin | PASS "0x0000000000000000000000000000000000000000000000000000000000000000" | PASS "0x0000000000000000000000000000000000000000000000000000000000000000" |
| token PAUSER_ROLE event holders | PASS ["0x452e1d7cfa26fc86ef715285c10ce52813420f0a","0xe38c3bf2e45905f8345a3cddd6515c8f8a55d656"] | PASS ["0x452e1d7cfa26fc86ef715285c10ce52813420f0a","0xe38c3bf2e45905f8345a3cddd6515c8f8a55d656"] |
| token PAUSER_ROLE on-chain holders | PASS ["0x452e1d7cfa26fc86ef715285c10ce52813420f0a","0xe38c3bf2e45905f8345a3cddd6515c8f8a55d656"] | PASS ["0x452e1d7cfa26fc86ef715285c10ce52813420f0a","0xe38c3bf2e45905f8345a3cddd6515c8f8a55d656"] |
| token PAUSER_ROLE admin | PASS "0x0000000000000000000000000000000000000000000000000000000000000000" | PASS "0x0000000000000000000000000000000000000000000000000000000000000000" |
| token PROPOSER_ROLE event holders | PASS [] | PASS [] |
| token PROPOSER_ROLE on-chain holders | PASS [] | PASS [] |
| token PROPOSER_ROLE admin | PASS "0x0000000000000000000000000000000000000000000000000000000000000000" | PASS "0x0000000000000000000000000000000000000000000000000000000000000000" |
| token EXECUTOR_ROLE event holders | PASS [] | PASS [] |
| token EXECUTOR_ROLE on-chain holders | PASS [] | PASS [] |
| token EXECUTOR_ROLE admin | PASS "0x0000000000000000000000000000000000000000000000000000000000000000" | PASS "0x0000000000000000000000000000000000000000000000000000000000000000" |
| token CANCELLER_ROLE event holders | PASS [] | PASS [] |
| token CANCELLER_ROLE on-chain holders | PASS [] | PASS [] |
| token CANCELLER_ROLE admin | PASS "0x0000000000000000000000000000000000000000000000000000000000000000" | PASS "0x0000000000000000000000000000000000000000000000000000000000000000" |
| timelock no unexpected roles or role-admin changes | PASS 0 | PASS 0 |
| timelock DEFAULT_ADMIN_ROLE event holders | PASS ["0x452e1d7cfa26fc86ef715285c10ce52813420f0a"] | PASS ["0x452e1d7cfa26fc86ef715285c10ce52813420f0a"] |
| timelock DEFAULT_ADMIN_ROLE on-chain holders | PASS ["0x452e1d7cfa26fc86ef715285c10ce52813420f0a"] | PASS ["0x452e1d7cfa26fc86ef715285c10ce52813420f0a"] |
| timelock DEFAULT_ADMIN_ROLE admin | PASS "0x0000000000000000000000000000000000000000000000000000000000000000" | PASS "0x0000000000000000000000000000000000000000000000000000000000000000" |
| timelock PAUSER_ROLE event holders | PASS [] | PASS [] |
| timelock PAUSER_ROLE on-chain holders | PASS [] | PASS [] |
| timelock PAUSER_ROLE admin | PASS "0x0000000000000000000000000000000000000000000000000000000000000000" | PASS "0x0000000000000000000000000000000000000000000000000000000000000000" |
| timelock PROPOSER_ROLE event holders | PASS ["0x57b8be51ab8e83ec5e6b7f764fed47ad808e145d"] | PASS ["0x57b8be51ab8e83ec5e6b7f764fed47ad808e145d"] |
| timelock PROPOSER_ROLE on-chain holders | PASS ["0x57b8be51ab8e83ec5e6b7f764fed47ad808e145d"] | PASS ["0x57b8be51ab8e83ec5e6b7f764fed47ad808e145d"] |
| timelock PROPOSER_ROLE admin | PASS "0x0000000000000000000000000000000000000000000000000000000000000000" | PASS "0x0000000000000000000000000000000000000000000000000000000000000000" |
| timelock EXECUTOR_ROLE event holders | PASS ["0x57b8be51ab8e83ec5e6b7f764fed47ad808e145d"] | PASS ["0x57b8be51ab8e83ec5e6b7f764fed47ad808e145d"] |
| timelock EXECUTOR_ROLE on-chain holders | PASS ["0x57b8be51ab8e83ec5e6b7f764fed47ad808e145d"] | PASS ["0x57b8be51ab8e83ec5e6b7f764fed47ad808e145d"] |
| timelock EXECUTOR_ROLE admin | PASS "0x0000000000000000000000000000000000000000000000000000000000000000" | PASS "0x0000000000000000000000000000000000000000000000000000000000000000" |
| timelock CANCELLER_ROLE event holders | PASS ["0x57b8be51ab8e83ec5e6b7f764fed47ad808e145d"] | PASS ["0x57b8be51ab8e83ec5e6b7f764fed47ad808e145d"] |
| timelock CANCELLER_ROLE on-chain holders | PASS ["0x57b8be51ab8e83ec5e6b7f764fed47ad808e145d"] | PASS ["0x57b8be51ab8e83ec5e6b7f764fed47ad808e145d"] |
| timelock CANCELLER_ROLE admin | PASS "0x0000000000000000000000000000000000000000000000000000000000000000" | PASS "0x0000000000000000000000000000000000000000000000000000000000000000" |

## Mainnet fork simulation

Local Anvil fork of Base mainnet at block 77188643, with synthetic addresses and a 48-hour delay. **PASS**, 74/74 checks. Run at commit 7c3b233ef163d0a64c2c09a30800c0eff08f924f; the following commit 1c3cc02 only added the previous review document. The BBC mainnet check was skipped only for this local fork. No mainnet broadcast occurred. A mainnet broadcast attempt without CONFIRM_MAINNET was refused.

```json
{
  "localAddresses": {
    "safe": "0xE32867fBd283d1254BAAF79C307f8542E2b774B8",
    "timelock": "0xE0d5fD591FF00eF44f6af4aAdfca6697DB6Db5A9",
    "token": "0xf961eA1FF444d8C989Fd45AC112F34C203A0e06A"
  },
  "paramsHash": "0xbf7c1d7cf4fb47f412be41cda1b4e3aa52adf1979a00854606334fef7fd35862",
  "emergencyLimits": {
    "mint": "0",
    "burn": "0",
    "windowSeconds": 86400
  },
  "gas": [
    {
      "step": "safe",
      "gasUsed": "306195"
    },
    {
      "step": "timelock",
      "gasUsed": "1608976"
    },
    {
      "step": "token",
      "gasUsed": "2599671"
    }
  ]
}
```

## Gas comparison

| Deployment (Base Sepolia) | Round 1 | Round 2 | Delta |
|---|---:|---:|---:|
| safe | 306195 | 306195 | 0 |
| timelock | 1608964 | 1608964 | 0 |
| token | 2300918 | 2599863 | 298945 |
| Total | 4216077 | 4515022 | 298945 |

Token runtime bytecode grew from 9022 to 10410 bytes because the OpenZeppelin limiter was added. The mainnet fork deployment increased by 298957 gas, to 4514842 gas. At 0.006 gwei (Base block 77189052), estimated mainnet cost including approximate L1 fees is **0.000027240743898877 ETH**. At 1 gwei it would be 0.004515 ETH.

| Operation (Foundry) | Round 1 | Round 2, limits off | Round 2, limits on |
|---|---:|---:|---:|
| First claim | 169,620 | 151,438 | 158,197 |
| Subsequent claim | 135,438 | 134,351 | 141,074 |
| First burn | 89,147 | 91,432 | 81,079 |
| Subsequent burn | 54,947 | 57,232 | 63,979 |

The enabled first-use numbers above were measured after the disabled first and second operations, so some token storage already existed.

## Tests

- Forge: 28/28 passed, including default-off behavior, large mint/burn amounts, guardian restrictions, delayed timelock changes and pause.
- Deployment script tests: 5/5 passed.
- Relayer tests: 59/59 passed.
- Rust: vault 16/16, signer 19/19, e2e-lock 4/4 passed.
- Default vault hash in scripts/expected/vault.txt was updated from one new build. The mainnet build still needs the planned double reproducible build.
- Enabling, loosening and disabling limits were tested in Foundry, not by additional public Sepolia transactions.

## Remaining review notes

- If usage is higher than a newly tightened limit, the bucket refills at the lower rate, so recovery can take longer than 24 hours.
- The vault wasm hash is checked against the supplied configuration and the BBC chain, but the deployment script does not recompile it.
- Existing mainnet blockers in /workspace/bridge-e2e/MAINNET-SOFT-LAUNCH.md remain subject to security review.
- Open inputs: Safe owner addresses; guardian address; timelock delay (48 hours proposed); real operator addresses; mainnet deployer and funding approval; deployed BBC mainnet vault and reviewed build; final user approval.

## Contract changes

```diff
diff --git a/evm/src/WrappedBBC.sol b/evm/src/WrappedBBC.sol
index 4f6a3bd..622092f 100644
--- a/evm/src/WrappedBBC.sol
+++ b/evm/src/WrappedBBC.sol
@@ -6,6 +6,7 @@ import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
 import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
 import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
 import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
+import {RateLimiter} from "@openzeppelin/contracts/utils/RateLimiter.sol";
 import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
 
 /// @title WrappedBBC
@@ -14,8 +15,9 @@ import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
 ///
 /// Trust model:
 /// - Trusted M-of-N (2-of-3) lock-and-mint bridge. Any `threshold` distinct active operators
-///   can co-sign an EIP-712 claim to mint wBBC within per-claim and daily caps.
-/// - `PAUSER_ROLE` (held by an emergency guardian and admin) can only pause mints and burns.
+///   can co-sign an EIP-712 claim to mint wBBC.
+/// - `PAUSER_ROLE` (held by an emergency guardian and admin) can pause mints and burns, and can
+///   enable or tighten the emergency rate limits. Loosening or disabling those limits requires the admin.
 /// - `DEFAULT_ADMIN_ROLE` (intended to be an OpenZeppelin TimelockController owned by a Safe
 ///   multisig) can unpause, rotate/add/remove operators, and update `threshold`.
 /// - Non-upgradeable. Rotated/removed operator keys are permanently revoked (A -> B -> A blocked).
@@ -27,7 +29,7 @@ import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
 ///   `totalSupply() <= vaultLockedBBC`.
 /// - Each `(bbcTxId, bbcEventIndex)` pair can be claimed at most once.
 /// - `threshold >= 2` and `threshold <= operatorCount <= MAX_OPERATORS`.
-abstract contract WrappedBBCBase is ERC20, EIP712, Pausable, ReentrancyGuard, AccessControl {
+contract WrappedBBC is ERC20, EIP712, Pausable, ReentrancyGuard, AccessControl {
     /// @notice Role allowed to trigger emergency pause (cannot unpause or change operators).
     bytes32 public constant PAUSER_ROLE = keccak256("PAUSER_ROLE");
 
@@ -39,16 +41,6 @@ abstract contract WrappedBBCBase is ERC20, EIP712, Pausable, ReentrancyGuard, Ac
     /// @notice Maximum operators allowed (bounds signature-verification loop gas).
     uint256 public constant MAX_OPERATORS = 15;
 
-    /// @notice Per-claim mint cap; matches the BBC vault's MAX_LOCK. Set once at deployment.
-    uint256 public immutable MAX_CLAIM;
-
-    /// @notice Per-burn redeem cap; matches the BBC vault's MAX_RELEASE. Set once at deployment.
-    uint256 public immutable MAX_BURN;
-
-    /// @notice Daily mint cap (UTC day bucket); matches the BBC vault's DAILY_RELEASE_LIMIT (1,000 BBC).
-    /// @dev Discrete 24h UTC day bucket: up to 2x DAILY_MINT_LIMIT is possible across a midnight boundary.
-    uint256 public immutable DAILY_MINT_LIMIT;
-
     /// @notice BBC chain id bound into every claim digest (0xBBC00001 = 3149922305 on mainnet).
     uint32 public immutable bbcChainId;
 
@@ -70,8 +62,12 @@ abstract contract WrappedBBCBase is ERC20, EIP712, Pausable, ReentrancyGuard, Ac
     /// @notice Replay protection keyed on `keccak256(abi.encode(bbcTxId, bbcEventIndex))`.
     mapping(bytes32 => bool) public claimed;
 
-    /// @notice Cumulative amount minted on each UTC day (`block.timestamp / 1 days`).
-    mapping(uint256 => uint256) public mintedOnDay;
+    using RateLimiter for RateLimiter.RefillingBucket;
+
+    /// @notice Emergency limits refill fully over 24 hours. A limit of 0 means off.
+    uint48 public constant EMERGENCY_WINDOW = 1 days;
+    RateLimiter.RefillingBucket private _mintLimiter;
+    RateLimiter.RefillingBucket private _burnLimiter;
 
     /// @notice Monotonic counter for burn-to-BBC events.
     uint256 public burnNonce;
@@ -96,11 +92,15 @@ abstract contract WrappedBBCBase is ERC20, EIP712, Pausable, ReentrancyGuard, Ac
     );
 
     event Burned(
-        uint256 indexed burnNonce,
-        bytes32 indexed burnId,
-        address indexed from,
-        bytes32 bbcTo,
-        uint256 amount
+        uint256 indexed burnNonce, bytes32 indexed burnId, address indexed from, bytes32 bbcTo, uint256 amount
+    );
+
+    event EmergencyLimitsUpdated(
+        uint208 indexed oldMintLimit,
+        uint208 indexed oldBurnLimit,
+        uint208 newMintLimit,
+        uint208 newBurnLimit,
+        address caller
     );
 
     event OperatorAdded(address indexed operator);
@@ -112,7 +112,6 @@ abstract contract WrappedBBCBase is ERC20, EIP712, Pausable, ReentrancyGuard, Ac
     // -------------------------------------------------------------------------
 
     error ZeroAddress();
-    error InvalidCaps();
     error ZeroBbcChainId();
     error ZeroBbcVault();
     error ZeroTxId();
@@ -124,7 +123,7 @@ abstract contract WrappedBBCBase is ERC20, EIP712, Pausable, ReentrancyGuard, Ac
     error OperatorNotActive(address operator);
     error OperatorPermanentlyRevoked(address operator);
     error AlreadyClaimed(bytes32 claimId);
-    error DailyMintLimitExceeded();
+    error LooseningNotAllowed();
     error InvalidSignatureCount();
     error UnorderedOrDuplicateSigner(address signer);
     error InvalidSigner(address signer);
@@ -141,7 +140,7 @@ abstract contract WrappedBBCBase is ERC20, EIP712, Pausable, ReentrancyGuard, Ac
     /// @param initialOperators Distinct non-zero initial operator addresses.
     /// @param initialThreshold Required signature count (>= 2 and <= initialOperators.length).
     /// @param admin_ Address granted DEFAULT_ADMIN_ROLE and PAUSER_ROLE (Safe + TimelockController in prod).
-    /// @param guardian_ Address granted PAUSER_ROLE only (emergency pause).
+    /// @param guardian_ Address granted PAUSER_ROLE only (emergency pause and rate limiting).
     constructor(
         string memory name_,
         string memory symbol_,
@@ -150,15 +149,8 @@ abstract contract WrappedBBCBase is ERC20, EIP712, Pausable, ReentrancyGuard, Ac
         address[] memory initialOperators,
         uint256 initialThreshold,
         address admin_,
-        address guardian_,
-        uint256 perTxCap_,
-        uint256 dailyCap_
+        address guardian_
     ) ERC20(name_, symbol_) EIP712("WrappedBBC", "1") {
-        if (perTxCap_ == 0 || dailyCap_ < perTxCap_ || dailyCap_ > type(uint128).max) revert InvalidCaps();
-        MAX_CLAIM = perTxCap_;
-        MAX_BURN = perTxCap_;
-        DAILY_MINT_LIMIT = dailyCap_;
-
         if (bbcChainId_ == 0) revert ZeroBbcChainId();
         if (bbcVault_ == bytes32(0)) revert ZeroBbcVault();
         if (admin_ == address(0) || guardian_ == address(0)) revert ZeroAddress();
@@ -200,13 +192,11 @@ abstract contract WrappedBBCBase is ERC20, EIP712, Pausable, ReentrancyGuard, Ac
     }
 
     /// @notice Computes the EIP-712 digest that operators sign for a claim.
-    function claimDigest(
-        bytes32 bbcTxId,
-        uint32 bbcEventIndex,
-        uint64 lockNonce,
-        address to,
-        uint256 amount
-    ) public view returns (bytes32) {
+    function claimDigest(bytes32 bbcTxId, uint32 bbcEventIndex, uint64 lockNonce, address to, uint256 amount)
+        public
+        view
+        returns (bytes32)
+    {
         bytes32 structHash = keccak256(
             abi.encode(CLAIM_TYPEHASH, bbcChainId, bbcVault, bbcTxId, bbcEventIndex, lockNonce, to, amount)
         );
@@ -240,7 +230,7 @@ abstract contract WrappedBBCBase is ERC20, EIP712, Pausable, ReentrancyGuard, Ac
     ) external nonReentrant whenNotPaused {
         if (bbcTxId == bytes32(0)) revert ZeroTxId();
         if (to == address(0) || to == address(this)) revert InvalidRecipient();
-        if (amount == 0 || amount > MAX_CLAIM) revert InvalidAmount();
+        if (amount == 0) revert InvalidAmount();
 
         uint256 sigLen = sigs.length;
         if (sigLen != threshold) revert InvalidSignatureCount();
@@ -248,10 +238,6 @@ abstract contract WrappedBBCBase is ERC20, EIP712, Pausable, ReentrancyGuard, Ac
         bytes32 claimId = computeClaimId(bbcTxId, bbcEventIndex);
         if (claimed[claimId]) revert AlreadyClaimed(claimId);
 
-        uint256 day = block.timestamp / 1 days;
-        uint256 nextDayTotal = mintedOnDay[day] + amount;
-        if (nextDayTotal > DAILY_MINT_LIMIT) revert DailyMintLimitExceeded();
-
         bytes32 digest = claimDigest(bbcTxId, bbcEventIndex, lockNonce, to, amount);
         address lastSigner = address(0);
         // forge-lint: disable-start(require-revert-in-loop)
@@ -265,7 +251,7 @@ abstract contract WrappedBBCBase is ERC20, EIP712, Pausable, ReentrancyGuard, Ac
 
         // Effects before mint
         claimed[claimId] = true;
-        mintedOnDay[day] = nextDayTotal;
+        _consumeEmergencyLimit(_mintLimiter, amount);
         totalMinted += amount;
 
         emit Claimed(claimId, bbcTxId, bbcEventIndex, lockNonce, to, amount);
@@ -274,10 +260,12 @@ abstract contract WrappedBBCBase is ERC20, EIP712, Pausable, ReentrancyGuard, Ac
 
     /// @notice Burns wBBC from `msg.sender` and emits a `Burned` event for BBC vault release.
     /// @param bbcTo 32-byte recipient address on BBC (must be non-zero and not `bbcVault`).
-    /// @param amount Amount of wBBC to burn in 18-decimal base units (0 < amount <= MAX_BURN).
+    /// @param amount Amount of wBBC to burn in 18-decimal base units (amount > 0).
     function burnToBBC(bytes32 bbcTo, uint256 amount) external nonReentrant whenNotPaused {
         if (bbcTo == bytes32(0) || bbcTo == bbcVault) revert InvalidRecipient();
-        if (amount == 0 || amount > MAX_BURN) revert InvalidAmount();
+        // BBC vault release amounts are encoded as u128; a larger burn could never be released.
+        if (amount == 0 || amount > type(uint128).max) revert InvalidAmount();
+        _consumeEmergencyLimit(_burnLimiter, amount);
 
         uint256 nonce = burnNonce;
         burnNonce = nonce + 1;
@@ -306,6 +294,72 @@ abstract contract WrappedBBCBase is ERC20, EIP712, Pausable, ReentrancyGuard, Ac
         _unpause();
     }
 
+    // -------------------------------------------------------------------------
+    // Emergency rate limits (off by default)
+    // -------------------------------------------------------------------------
+
+    /// @notice Current emergency mint and burn limits. Zero means that limit is off.
+    function emergencyLimits() external view returns (uint208 mintLimit, uint208 burnLimit) {
+        return (_mintLimiter._capacity, _burnLimiter._capacity);
+    }
+
+    /// @notice Current usage and remaining allowance. Only meaningful while the corresponding limit is on.
+    function emergencyLimitState()
+        external
+        view
+        returns (uint256 mintUsed, uint256 mintAvailable, uint256 burnUsed, uint256 burnAvailable)
+    {
+        (mintUsed, mintAvailable) = _mintLimiter.state(bytes32(0));
+        (burnUsed, burnAvailable) = _burnLimiter.state(bytes32(0));
+    }
+
+    /// @notice Guardian or admin enables or lowers limits. A zero argument leaves that direction unchanged.
+    /// @dev Cannot raise or disable a limit. Use pause() to stop all claims and burns.
+    function restrictEmergencyLimits(uint208 newMintLimit, uint208 newBurnLimit) external onlyRole(PAUSER_ROLE) {
+        uint208 oldMint = _mintLimiter._capacity;
+        uint208 oldBurn = _burnLimiter._capacity;
+        uint208 mintLimit = oldMint;
+        uint208 burnLimit = oldBurn;
+        if (newMintLimit != 0) {
+            if (oldMint != 0 && newMintLimit > oldMint) revert LooseningNotAllowed();
+            mintLimit = newMintLimit;
+        }
+        if (newBurnLimit != 0) {
+            if (oldBurn != 0 && newBurnLimit > oldBurn) revert LooseningNotAllowed();
+            burnLimit = newBurnLimit;
+        }
+        _setEmergencyLimits(mintLimit, burnLimit);
+    }
+
+    /// @notice Admin-only (timelock) setting of both limits. Zero disables that direction.
+    function setEmergencyLimits(uint208 newMintLimit, uint208 newBurnLimit) external onlyRole(DEFAULT_ADMIN_ROLE) {
+        _setEmergencyLimits(newMintLimit, newBurnLimit);
+    }
+
+    function _setEmergencyLimits(uint208 mintLimit, uint208 burnLimit) private {
+        uint208 oldMint = _mintLimiter._capacity;
+        uint208 oldBurn = _burnLimiter._capacity;
+        _updateLimiter(_mintLimiter, mintLimit);
+        _updateLimiter(_burnLimiter, burnLimit);
+        emit EmergencyLimitsUpdated(oldMint, oldBurn, mintLimit, burnLimit, _msgSender());
+    }
+
+    function _updateLimiter(RateLimiter.RefillingBucket storage limiter, uint208 limit) private {
+        uint208 old = limiter._capacity;
+        if (old == limit) return;
+        if (limit == 0) {
+            limiter.reset(bytes32(0));
+            limiter.updateSettings(0, 0);
+        } else {
+            if (old != 0) limiter.sync(bytes32(0));
+            limiter.updateSettings(EMERGENCY_WINDOW, limit);
+        }
+    }
+
+    function _consumeEmergencyLimit(RateLimiter.RefillingBucket storage limiter, uint256 amount) private {
+        if (limiter._capacity != 0) limiter.consume(bytes32(0), amount);
+    }
+
     /// @notice Adds a new operator. Permanently revoked keys cannot be re-added.
     function addOperator(address op) external onlyRole(DEFAULT_ADMIN_ROLE) {
         _addOperator(op);
@@ -362,33 +416,3 @@ abstract contract WrappedBBCBase is ERC20, EIP712, Pausable, ReentrancyGuard, Ac
         operatorCount += 1;
     }
 }
-
-/// @notice Original fixed-cap token (100 BBC per transaction, 1,000 BBC per day), kept for existing deployment scripts.
-contract WrappedBBC is WrappedBBCBase {
-    constructor(
-        string memory name_,
-        string memory symbol_,
-        uint32 bbcChainId_,
-        bytes32 bbcVault_,
-        address[] memory initialOperators,
-        uint256 initialThreshold,
-        address admin_,
-        address guardian_
-    ) WrappedBBCBase(name_, symbol_, bbcChainId_, bbcVault_, initialOperators, initialThreshold, admin_, guardian_, 100 ether, 1_000 ether) {}
-}
-
-/// @notice Token whose caps are chosen at deployment to match the BBC vault. Caps cannot be changed afterwards.
-contract WrappedBBCLaunch is WrappedBBCBase {
-    constructor(
-        string memory name_,
-        string memory symbol_,
-        uint32 bbcChainId_,
-        bytes32 bbcVault_,
-        address[] memory initialOperators,
-        uint256 initialThreshold,
-        address admin_,
-        address guardian_,
-        uint256 perTxCap_,
-        uint256 dailyCap_
-    ) WrappedBBCBase(name_, symbol_, bbcChainId_, bbcVault_, initialOperators, initialThreshold, admin_, guardian_, perTxCap_, dailyCap_) {}
-}
```

## Deployment script: deploy/deploy.mjs

```js
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import {spawn} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {ROOT,E,SAFE,FOUNDRY,ROLE,accessAbi,safeAbi,timeAbi,prepare,checkBbc,checkSafeInfrastructure,checkSafe,rpc,run,need,same,json,sleep,code} from './common.mjs';
import {verify} from './verify.mjs';

export function confirmation(chainId,paramsHash){return String(chainId)+':'+paramsHash;}
export function checkMainnetConfirmation(ctx,env){
 if(ctx.params.chainId!==8453)return;
 need(env.CONFIRM_MAINNET===confirmation(8453,ctx.paramsHash),'mainnet broadcast refused: CONFIRM_MAINNET must equal 8453:'+ctx.paramsHash);
}

function keyFiles(env){
 const ks=env.DEPLOYER_KEYSTORE,pw=env.DEPLOYER_PASSWORD_FILE;
 need(ks&&pw,'DEPLOYER_KEYSTORE and DEPLOYER_PASSWORD_FILE are required for broadcast');
 for(const f of [ks,pw]){
  const st=fs.lstatSync(f);
  need(st.isFile()&&(st.mode&0o777)===0o600,'key file must be a regular file with mode 0600: '+f);
 }
 const d=JSON.parse(fs.readFileSync(ks,'utf8'));
 need(d&&typeof (d.crypto??d.Crypto)==='object','deployer keystore must be encrypted');
 return [ks,pw];
}
function cleanEnv(){
 return Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.startsWith('ETH_')&&!k.startsWith('FOUNDRY_')));
}
function save(file,record,initial=false){
 const data=json(record)+'\n';
 if(initial){fs.writeFileSync(file,data,{flag:'wx',mode:0o600});return;}
 const tmp=file+'.tmp';
 fs.writeFileSync(tmp,data,{mode:0o600});
 fs.renameSync(tmp,file);
}
async function freePort(){
 return await new Promise((resolve,reject)=>{
  const s=net.createServer();s.on('error',reject);
  s.listen(0,'127.0.0.1',()=>{const port=s.address().port;s.close(()=>resolve(port));});
 });
}
async function startFork(ctx){
 const remote=ctx.urls.primary;
 need(Number(await rpc(remote,'eth_chainId'))===ctx.params.chainId,'fork source RPC chain mismatch');
 const forkBlock=Number(await rpc(remote,'eth_blockNumber'));
 const port=await freePort();
 const proc=spawn(FOUNDRY('anvil'),['--host','127.0.0.1','--port',String(port),'--fork-url',remote,'--fork-block-number',String(forkBlock),'--chain-id',String(ctx.params.chainId),'--hardfork','cancun','--silent'],{stdio:['ignore','ignore','pipe'],env:cleanEnv()});
 let err='';proc.stderr.on('data',d=>{err=(err+d).slice(-4000);});
 const url='http://127.0.0.1:'+port;
 try{
  for(let i=0;i<120;i++){
   if(proc.exitCode!==null)throw new Error('anvil exited: '+err);
   try{
    const v=await rpc(url,'web3_clientVersion');
    if(v){
     need(Number(await rpc(url,'eth_chainId'))===ctx.params.chainId,'local fork chain mismatch');
     await rpc(url,'anvil_impersonateAccount',[ctx.params.deployer]);
     await rpc(url,'anvil_setBalance',[ctx.params.deployer,'0xDE0B6B3A7640000']);
     return {url,forkBlock,stop:()=>proc.kill('SIGTERM')};
    }
   }catch{}
   await sleep(500);
  }
  throw new Error('anvil did not start: '+err);
 }catch(e){proc.kill('SIGTERM');throw e;}
}

async function receipt(url,h){
 for(let i=0;i<120;i++){
  const r=await rpc(url,'eth_getTransactionReceipt',[h]);
  if(r)return r;
  await sleep(1000);
 }
 throw new Error('timed out waiting for '+h+'; do not rerun until its status is checked');
}

function safeInitializer(p){
 return safeAbi.encodeFunctionData('setup',[p.safe.owners,p.safe.threshold,E.ZeroAddress,'0x',SAFE.fallbackHandler.address,E.ZeroAddress,0,E.ZeroAddress]);
}

async function execute(ctx,url,file,fork){
 const p=ctx.params,env=process.env;
 const record={status:'started',chainId:p.chainId,simulation:Boolean(fork),paramsHash:ctx.paramsHash,
  commit:run('git',['rev-parse','HEAD']),params:p,addresses:{safe:p.safe.mode==='existing'?p.safe.address:null,timelock:null,token:null},transactions:[]};
 if(fork)record.forkBlock=fork.forkBlock;
 save(file,record,true);
 const keys=fork?null:keyFiles(env);

 const send=async(step,to,data)=>{
  need(Number(await rpc(url,'eth_chainId'))===p.chainId,'RPC chain changed');
  if(!fork)checkMainnetConfirmation(ctx,env);
  const nonce=Number(await rpc(url,'eth_getTransactionCount',[p.deployer,'latest']));
  const pending=Number(await rpc(url,'eth_getTransactionCount',[p.deployer,'pending']));
  need(nonce===pending,'deployer has a pending transaction');
  const request={from:p.deployer,data,value:'0x0',...(to?{to}:{})};
  await rpc(url,'eth_call',[request,'latest']);
  const estimate=BigInt(await rpc(url,'eth_estimateGas',[request]));
  const gasLimit=estimate*125n/100n;
  const latest=await rpc(url,'eth_getBlockByNumber',['latest',false]);
  const priority=BigInt(await rpc(url,'eth_maxPriorityFeePerGas'));
  const maxFee=BigInt(latest.baseFeePerGas)*2n+priority;
  let h;
  if(fork){
   need(url===fork.url&&/^http:\/\/127\.0\.0\.1:[0-9]+$/.test(url),'fork transaction must stay on local anvil');
   h=await rpc(url,'eth_sendTransaction',[{...request,nonce:'0x'+nonce.toString(16),gas:'0x'+gasLimit.toString(16),maxFeePerGas:'0x'+maxFee.toString(16),maxPriorityFeePerGas:'0x'+priority.toString(16)}]);
   record.transactions.push({step,hash:h});
  }else{
   const [ks,pw]=keys;
   const args=['mktx'];
   if(to)args.push(to);
   args.push('--chain',String(p.chainId),'--nonce',String(nonce),'--gas-limit',String(gasLimit),
    '--gas-price',String(maxFee),'--priority-gas-price',String(priority),'--keystore',ks,'--password-file',pw);
   let raw;
   try{
    raw=to?run(FOUNDRY('cast'),[...args,data],{env:cleanEnv()}):run(FOUNDRY('cast'),[...args,'--create',data],{env:cleanEnv()});
   }catch{throw new Error('could not sign '+step+' with the deployer keystore');}
   const tx=E.Transaction.from(raw);
   need(tx.chainId===BigInt(p.chainId),'signed transaction chain mismatch');
   need(same(tx.from,p.deployer),'signed transaction sender mismatch');
   need((to===null&&tx.to===null)||same(tx.to,to),'signed transaction target mismatch');
   need(same(tx.data,data)&&tx.value===0n&&tx.nonce===nonce,'signed transaction content mismatch');
   h=tx.hash;
   record.transactions.push({step,hash:h});
   save(file,record);
   need(Number(await rpc(url,'eth_chainId'))===p.chainId,'RPC chain changed before broadcast');
   checkMainnetConfirmation(ctx,env);
   const sent=await rpc(url,'eth_sendRawTransaction',[raw]);
   need(sent===h,'RPC returned a different transaction hash');
  }
  const rc=await receipt(url,h);
  const t=record.transactions.at(-1);
  t.block=Number(rc.blockNumber);t.gasUsed=BigInt(rc.gasUsed).toString();
  t.effectiveGasPrice=BigInt(rc.effectiveGasPrice).toString();
  t.l1Fee=rc.l1Fee?BigInt(rc.l1Fee).toString():'0';
  t.costWei=(BigInt(rc.gasUsed)*BigInt(rc.effectiveGasPrice)+BigInt(t.l1Fee)).toString();
  save(file,record);
  need(Number(rc.status)===1,step+' transaction reverted: '+h);
  console.error(step+' '+h+' block '+t.block+' gas '+t.gasUsed);
  return rc;
 };

 try{
  let safe=record.addresses.safe;
  if(p.safe.mode==='new'){
   const rc=await send('safe',SAFE.factory.address,safeAbi.encodeFunctionData('createProxyWithNonce',[SAFE.singleton.address,safeInitializer(p),p.safe.salt]));
   const ev=rc.logs.filter(l=>same(l.address,SAFE.factory.address)).map(l=>{try{return safeAbi.parseLog(l);}catch{return null;}}).filter(e=>e?.name==='ProxyCreation');
   need(ev.length===1,'Safe creation event missing');
   safe=E.getAddress(ev[0].args.proxy);
   record.addresses.safe=safe;save(file,record);
  }
  await checkSafe(url,p,safe);

  const tlData=E.concat([ctx.art.timelock.bytecode.object,timeAbi.encodeDeploy([p.timelockDelay,[safe],[safe],E.ZeroAddress])]);
  const tl=await send('timelock',null,tlData);
  record.addresses.timelock=E.getAddress(tl.contractAddress);save(file,record);

  const tokenData=E.concat([ctx.art.token.bytecode.object,new E.Interface(ctx.art.token.abi).encodeDeploy([
   p.tokenName,p.tokenSymbol,p.bbcChainId,p.bbcVault,p.operators,p.operatorThreshold,record.addresses.timelock,p.guardian
  ])]);
  const tk=await send('token',null,tokenData);
  record.addresses.token=E.getAddress(tk.contractAddress);
  record.deployBlock=Number(tk.blockNumber);
  record.status='deployed';save(file,record);
  const result=await verify(ctx,record,url);
  record.verification=result;
  record.status=result.ok?'complete':'verification-failed';
  save(file,record);
  need(result.ok,'post-deploy verification failed; see '+file);
  return record;
 }catch(e){
  if(record.status!=='verification-failed'){record.status='failed';record.error=e.message;save(file,record);}
  throw e;
 }
}

export async function main(){
 const args=process.argv.slice(2);
 need(args.length<=1&&(!args.length||['--plan','--fork','--broadcast'].includes(args[0])),'usage: node deploy/deploy.mjs [--plan|--fork|--broadcast]');
 const mode=args[0]||'--plan';
 const env=process.env;
 const ctx=await prepare(env);
 const p=ctx.params;
 console.log('DEPLOYMENT PLAN');
 console.log(json({commit:run('git',['rev-parse','HEAD']),order:[...(p.safe.mode==='new'?['create Safe 1.4.1']:['use existing Safe 1.4.1']),'deploy TimelockController','deploy WrappedBBC'],governance:'Safe -> timelock -> token admin',deployerRolesAfterDeployment:[],params:p}));
 console.log('PARAMS_HASH '+ctx.paramsHash);
 if(p.chainId===8453)console.log('Required mainnet confirmation after user approval: CONFIRM_MAINNET='+confirmation(8453,ctx.paramsHash));

 if(mode==='--broadcast')checkMainnetConfirmation(ctx,env);
 await checkSafeInfrastructure(ctx.urls.primary,p.chainId);
 if(mode!=='--fork')await checkSafeInfrastructure(ctx.urls.secondary,p.chainId);
 if(p.safe.mode==='existing')await checkSafe(ctx.urls.primary,p,p.safe.address);
 const bbc=await checkBbc(p,env,{fork:mode==='--fork'});
 console.log('BBC CHECK '+JSON.stringify(bbc));

 if(mode==='--plan'){
  console.log('PLAN ONLY: no transactions sent. Use --fork for a full local simulation.');
  return;
 }
 if(mode==='--fork'){
  const file=path.resolve(env.DEPLOY_OUT||path.join(ROOT,'deploy','fork-'+p.chainId+'-'+Date.now()+'.json'));
  need(!fs.existsSync(file),'deployment output already exists: '+file);
  const fork=await startFork(ctx);
  try{
   const r=await execute(ctx,fork.url,file,fork);
   console.log('FORK SIMULATION PASSED (local only)\n'+json({file,addresses:r.addresses,transactions:r.transactions,deployBlock:r.deployBlock}));
  }finally{fork.stop();}
  return;
 }

 // The earlier Sepolia e2e left this local deployment record untracked.
 const dirty=run('git',['status','--porcelain','--untracked-files=all']).split('\n').filter(l=>l&&l!=='?? e2e/sepolia-deploy.json');
 need(dirty.length===0,'broadcast requires a clean git worktree: '+dirty.join(', '));
 need(env.SUBMIT_CLAIMS==='0','SUBMIT_CLAIMS=0 must be set explicitly');
 need(!Object.prototype.hasOwnProperty.call(env,'RELEASE_CMD'),'RELEASE_CMD must be unset');
 need(!Object.prototype.hasOwnProperty.call(env,'ENABLE_RELEASE_CMD'),'ENABLE_RELEASE_CMD must be unset');
 const [ks,pw]=keyFiles(env);
 const signer=run(FOUNDRY('cast'),['wallet','address','--keystore',ks,'--password-file',pw],{env:cleanEnv()});
 need(same(signer,p.deployer),'keystore address does not match DEPLOYER');
 need(env.DEPLOY_OUT,'missing required input DEPLOY_OUT');
 const file=path.resolve(env.DEPLOY_OUT);
 need(!fs.existsSync(file),'deployment output already exists: '+file);
 need(!file.startsWith(ROOT+path.sep),'DEPLOY_OUT must be outside the repository');
 const balance=BigInt(await rpc(ctx.urls.primary,'eth_getBalance',[p.deployer,'pending']));
 const latest=await rpc(ctx.urls.primary,'eth_getBlockByNumber',['latest',false]);
 const priority=BigInt(await rpc(ctx.urls.primary,'eth_maxPriorityFeePerGas'));
 const budget=8000000n*(BigInt(latest.baseFeePerGas)*2n+priority);
 need(balance>=budget,'insufficient deployer balance for conservative deployment budget: '+E.formatEther(budget)+' ETH');
 for(const url of [ctx.urls.primary,ctx.urls.secondary]){
  const a=await rpc(url,'eth_getTransactionCount',[p.deployer,'latest']);
  const b=await rpc(url,'eth_getTransactionCount',[p.deployer,'pending']);
  need(a===b,'deployer has pending transactions');
 }
 const r=await execute(ctx,ctx.urls.primary,file,null);
 console.log('DEPLOYMENT COMPLETE\n'+json({file,addresses:r.addresses,transactions:r.transactions,deployBlock:r.deployBlock}));
}
if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){
 main().catch(e=>{console.error('DEPLOY FAILED: '+e.message);process.exitCode=1;});
}
```

## Shared input validation and checks: deploy/common.mjs

```js
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';

export const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const require=createRequire(path.join(ROOT,'relayer/package.json'));
export const E=require('ethers');
// The canonical dependency location is relayer/node_modules; fail if it cannot be loaded there.
require.resolve('ethers');

export const {decodeBbcAddress,encodeBbcAddress}=await import(path.join(ROOT,'relayer/bech32m.mjs'));
export const SAFE=JSON.parse(fs.readFileSync(path.join(ROOT,'deploy/safe-1.4.1.json'),'utf8'));
export const FOUNDRY=name=>{
 const local=path.join(process.env.HOME||'/home/<USER>','.foundry/bin',name);
 return fs.existsSync(local)?local:name;
};
export const sleep=ms=>new Promise(r=>setTimeout(r,ms));
export const sha=b=>crypto.createHash('sha256').update(b).digest('hex');
export const json=v=>JSON.stringify(v,(_,x)=>typeof x==='bigint'?x.toString():x,2);
export function need(cond,msg){if(!cond)throw new Error(msg);}
export const lower=x=>String(x).toLowerCase();
export const same=(a,b)=>typeof a==='string'&&typeof b==='string'&&lower(a)===lower(b);
export const ROLE={
 DEFAULT_ADMIN_ROLE:E.ZeroHash,
 PAUSER_ROLE:E.id('PAUSER_ROLE'),
 PROPOSER_ROLE:E.id('PROPOSER_ROLE'),
 EXECUTOR_ROLE:E.id('EXECUTOR_ROLE'),
 CANCELLER_ROLE:E.id('CANCELLER_ROLE')
};
export const TEST_ACCOUNTS=[
 '0x441e7a2560cf5894bEF43BAF9b159D12Bb581f46',
 '0x5359aC55DD476fc044122abeE0cfcc9FF63cB548',
 '0x0BE43d28d28a947F05aEfFC4c4f517E0822FF02B',
 '0x268Eb29f144D3a426B9676Bc072bAE271D0b4b97'
].map(lower);
export const MAINNET_GENESIS='0x738bb68601a098ef8b43da612ea0ffd414ddccbb2d5372c822780c050f2991bd';

export const accessAbi=new E.Interface([
 'function hasRole(bytes32,address) view returns(bool)',
 'function getRoleAdmin(bytes32) view returns(bytes32)',
 'event RoleGranted(bytes32 indexed role,address indexed account,address indexed sender)',
 'event RoleRevoked(bytes32 indexed role,address indexed account,address indexed sender)',
 'event RoleAdminChanged(bytes32 indexed role,bytes32 indexed previousAdminRole,bytes32 indexed newAdminRole)'
]);
export const safeAbi=new E.Interface([
 'function setup(address[] _owners,uint256 _threshold,address to,bytes data,address fallbackHandler,address paymentToken,uint256 payment,address payable paymentReceiver)',
 'function createProxyWithNonce(address _singleton,bytes initializer,uint256 saltNonce) returns(address)',
 'function proxyCreationCode() view returns(bytes)',
 'function getOwners() view returns(address[])',
 'function getThreshold() view returns(uint256)',
 'function getModulesPaginated(address start,uint256 pageSize) view returns(address[],address)',
 'function VERSION() view returns(string)',
 'event ProxyCreation(address indexed proxy,address singleton)'
]);
export const timeAbi=new E.Interface([
 'constructor(uint256 minDelay,address[] proposers,address[] executors,address admin)',
 'function getMinDelay() view returns(uint256)'
]);

export function run(cmd,args,opts={}){
 const r=spawnSync(cmd,args,{encoding:'utf8',cwd:ROOT,maxBuffer:32*1024*1024,timeout:180000,...opts});
 if(r.error)throw r.error;
 if(r.status!==0)throw new Error(path.basename(cmd)+' '+args[0]+' failed: '+String(r.stderr||'').slice(-2000));
 return r.stdout.trim();
}
export function canonical(v){
 if(typeof v==='bigint')return v.toString();
 if(Array.isArray(v))return v.map(canonical);
 if(v&&typeof v==='object')return Object.fromEntries(Object.keys(v).sort().map(k=>[k,canonical(v[k])]));
 return v;
}
export const hash=v=>'0x'+sha(JSON.stringify(canonical(v)));
export function address(v,name){
 need(typeof v==='string'&&/^0x[0-9a-fA-F]{40}$/.test(v),name+' must be an EVM address');
 let a;try{a=E.getAddress(v);}catch{throw new Error(name+' has an invalid checksum');}
 need(a!==E.ZeroAddress&&a!==E.getAddress('0x0000000000000000000000000000000000000001'),name+' is a reserved address');
 return a;
}
export function integer(v,name,{min=1n,max=(1n<<63n)-1n}={}){
 const s=typeof v==='number'&&Number.isSafeInteger(v)?String(v):v;
 need(typeof s==='string'&&/^(0|[1-9][0-9]*)$/.test(s),name+' must be a base-10 integer');
 const n=BigInt(s);need(n>=min&&n<=max,name+' is out of range');return n;
}
export function hex32(v,name){
 need(typeof v==='string'&&/^(0x)?[0-9a-fA-F]{64}$/.test(v),name+' must be 32-byte hex');
 const h='0x'+lower(v.replace(/^0x/,''));
 need(h!==E.ZeroHash,name+' must be non-zero');return h;
}
export function unique(a,name){
 need(new Set(a.map(lower)).size===a.length,name+' contains duplicates');return a;
}
export function list(v,name){
 try{
  const a=v.trim().startsWith('[')?JSON.parse(v):v.split(',').map(x=>x.trim());
  need(Array.isArray(a)&&a.length>0&&a.every(x=>typeof x==='string'&&x.length>0),name+' must be a non-empty list');
  return a;
 }catch(e){throw new Error(name+': '+e.message);}
}
export function bbcAddress(v,hrp,name){
 need(typeof v==='string',name+' must be a BBC address');
 if(v.startsWith('0x')){const h=hex32(v,name);return {hex:h,bech32m:encodeBbcAddress(hrp,h)};}
 let d;try{d=decodeBbcAddress(v);}catch{throw new Error(name+': invalid BBC address');}
 need(d.hrp===hrp,name+' must use prefix '+hrp);
 need(encodeBbcAddress(hrp,d.hex)===v,name+' is not canonical');
 return {hex:hex32(d.hex,name),bech32m:v};
}
function readJson(p,name){
 try{return JSON.parse(fs.readFileSync(p,'utf8'));}catch(e){throw new Error(name+': cannot read JSON: '+e.message);}
}

// Parse only the production declarations written by the vault build.
export function parseVaultSource(src){
 const strip=src.replace(/\/\*[\s\S]*?\*\//g,'').replace(/\/\/[^\n]*/g,'');
 const decl=(name,type)=>{
  const re=new RegExp('(?:pub\\s+)?const\\s+'+name+'\\s*:\\s*'+type+'\\s*=\\s*([^;]+);','g');
  return [...strip.matchAll(re)].map(m=>m[1].trim());
 };
 const ops=decl('OPERATORS','\\[Addr;\\s*3\\]');
 need(ops.length===1,'vault source must declare exactly one OPERATORS');
 let operators;
 if(ops[0].replace(/\s/g,'')==='[[0;32];3]')throw new Error('vault source still has placeholder operators');
 const inner=[...ops[0].matchAll(/\[([^\[\]]*)\]/g)];
 need(inner.length===3,'vault OPERATORS must contain three byte arrays');
 operators=inner.map(m=>{
  const bytes=m[1].split(',').map(x=>x.trim()).filter(Boolean);
  need(bytes.length===32,'vault operator must be 32 bytes');
  return '0x'+Buffer.from(bytes.map(b=>{
   need(/^(0x[0-9a-fA-F]{1,2}|[0-9]{1,3})$/.test(b),'unsupported vault operator byte');
   const n=Number(b);need(n>=0&&n<=255,'invalid vault operator byte');return n;
  })).toString('hex');
 });
 const t=decl('THRESHOLD','u32');need(t.length===1,'vault source must declare one THRESHOLD');
 const threshold=integer(t[0],'vault THRESHOLD',{min:2n,max:3n});
 return {operators,threshold};
}

function normalizeVault(src){
 let s=src.replace('const OPERATORS: [Addr; 3] = [[0; 32]; 3];','const OPERATORS: [Addr; 3] = CONFIGURED;');
 for(const [name,type] of [['OPERATORS','\\[Addr;\\s*3\\]'],['THRESHOLD','u32']]){
  const re=new RegExp('((?:pub\\s+)?const\\s+'+name+'\\s*:\\s*'+type+'\\s*=\\s*)([^;]+);','g');
  s=s.replace(re,'$1CONFIGURED;');
 }
 return s;
}
export function vaultCodeHash(b){
 return '0x'+sha3(Buffer.concat([Buffer.from([20]),Buffer.from('BBC/v1/contract-code'),b]));
}
function sha3(b){return crypto.createHash('sha3-256').update(b).digest('hex');}

let artifactCache;
export function build(){
 if(artifactCache)return artifactCache;
 run(FOUNDRY('forge'),['build','--root',path.join(ROOT,'evm'),'--offline','--deny','warnings','--ast']);
 const read=p=>{
  try{return JSON.parse(fs.readFileSync(path.join(ROOT,'evm/out',p),'utf8'));}
  catch(e){throw new Error('missing build artifact '+p+': '+e.message);}
 };
 const token=read('WrappedBBC.sol/WrappedBBC.json');
 const timelock=read('TimelockController.sol/TimelockController.json');
 const asts=[token.ast,read('EIP712.sol/EIP712.json').ast];
 const names={};
 const walk=x=>{
  if(!x||typeof x!=='object')return;
  if(x.nodeType==='VariableDeclaration'&&x.mutability==='immutable')names[x.id]=x.name;
  for(const v of Object.values(x)){if(v&&typeof v==='object')walk(v);}
 };
 asts.forEach(walk);
 for(const id of Object.keys(token.deployedBytecode.immutableReferences||{}))need(names[id],'cannot resolve immutable '+id);
 artifactCache={token,timelock,names};
 return artifactCache;
}

export async function rpc(url,method,params=[]){
 let last;
 for(let attempt=0;attempt<3;attempt++){
  try{
   const r=await fetch(url,{method:'POST',redirect:'error',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params}),signal:AbortSignal.timeout(30000)});
   if(!r.ok)throw new Error('HTTP '+r.status);
   const b=await r.json();
   if(b.error){const e=new Error(method+': '+b.error.message);e.data=b.error.data;e.rpc=true;throw e;}
   return b.result;
  }catch(e){
   last=e;
   if(e.rpc||method.startsWith('eth_send')||method.startsWith('anvil_'))throw e;
   await sleep(500*(attempt+1));
  }
 }
 throw new Error(method+' failed: '+last.message);
}
export async function call(url,to,iface,name,args=[],block='latest'){
 const data=iface.encodeFunctionData(name,args);
 const out=await rpc(url,'eth_call',[{to,data},block]);
 need(out&&out!=='0x',name+' returned no data from '+to);
 const d=iface.decodeFunctionResult(name,out);
 return d.length===1?d[0]:d;
}
export const code=(url,a,block='latest')=>rpc(url,'eth_getCode',[a,block]);

export function endpoints(chainId,env=process.env){
 const defaults=chainId===8453
  ?['https://mainnet.base.org','https://base-rpc.publicnode.com']
  :['https://sepolia.base.org','https://base-sepolia-rpc.publicnode.com'];
 const primary=env.BASE_RPC||defaults[0];
 const secondary=env.BASE_RPC_SECONDARY||defaults.find(x=>x!==primary)||defaults[1];
 need(primary!==secondary,'BASE_RPC and BASE_RPC_SECONDARY must differ');
 return {primary,secondary};
}

export async function prepare(env=process.env,options={}){
 const req=name=>{
  const v=env[name];
  need(typeof v==='string'&&v.trim()!=='', 'missing required input '+name);
  return v.trim();
 };
 const chainText=req('CHAIN_ID');
 need(chainText==='8453'||chainText==='84532','CHAIN_ID must be 8453 or 84532');
 const chainId=Number(chainText);
 const mainnet=chainId===8453;
 const hasExisting=Boolean(env.SAFE_ADDRESS&&env.SAFE_ADDRESS.trim());
 const missing=[];
 const required=['GUARDIAN','TIMELOCK_DELAY','OPERATORS','OPERATOR_THRESHOLD','VAULT_OPERATORS','VAULT_CONFIG','VAULT_SOURCE','VAULT_WASM','BBC_VAULT','BBC_GENESIS_ID','DEPLOYER'];
 if(!hasExisting)required.push('SAFE_OWNERS','SAFE_THRESHOLD');
 for(const k of required)if(typeof env[k]!=='string'||env[k].trim()==='')missing.push(k);
 need(missing.length===0,'missing required input(s): '+missing.join(', '));

 const bbcChainId=mainnet?3149922305:3149922307;
 const network=mainnet?'mainnet':'regtest';
 const hrp=mainnet?'bbc':'rbbc';
 const deployer=address(req('DEPLOYER'),'DEPLOYER');
 const guardian=address(req('GUARDIAN'),'GUARDIAN');
 const delay=integer(req('TIMELOCK_DELAY'),'TIMELOCK_DELAY',{min:1n,max:30n*86400n});
 for(const k of ['PER_TX_CAP','DAILY_CAP'])need(env[k]===undefined,k+' is obsolete and must be unset; deployment has no caps');
 const operators=unique(list(req('OPERATORS'),'OPERATORS').map((x,i)=>address(x,'OPERATORS['+i+']')),'OPERATORS');
 need(operators.length===3,'OPERATORS must contain exactly three EVM addresses');
 const threshold=integer(req('OPERATOR_THRESHOLD'),'OPERATOR_THRESHOLD',{min:2n,max:3n});
 const vaultOperators=unique(list(req('VAULT_OPERATORS'),'VAULT_OPERATORS').map((x,i)=>bbcAddress(x,hrp,'VAULT_OPERATORS['+i+']').hex),'VAULT_OPERATORS');
 need(vaultOperators.length===3,'VAULT_OPERATORS must contain exactly three BBC addresses');
 const vault=bbcAddress(req('BBC_VAULT'),hrp,'BBC_VAULT');
 const genesis=hex32(req('BBC_GENESIS_ID'),'BBC_GENESIS_ID');
 if(mainnet)need(genesis===MAINNET_GENESIS,'BBC_GENESIS_ID is not the BBC mainnet genesis');
 else need(genesis!==MAINNET_GENESIS,'Base Sepolia must not bind to BBC mainnet');

 const cfgPath=path.resolve(req('VAULT_CONFIG'));
 const sourcePath=path.resolve(req('VAULT_SOURCE'));
 const wasmPath=path.resolve(req('VAULT_WASM'));
 const cfg=readJson(cfgPath,'VAULT_CONFIG');
 const src=fs.readFileSync(sourcePath,'utf8');
 const wasm=fs.readFileSync(wasmPath);
 need(wasm.length>4&&wasm.subarray(0,4).equals(Buffer.from([0,97,115,109])),'VAULT_WASM is not a wasm module');
 const parsed=parseVaultSource(src);
 need(normalizeVault(src)===normalizeVault(fs.readFileSync(path.join(ROOT,'vault/src/lib.rs'),'utf8')),'VAULT_SOURCE differs from this repository vault beyond operators, threshold and caps');
 need(Number(cfg.bbc_chain_id)===bbcChainId&&typeof cfg.bbc_chain_id!=='boolean','vault config bbc_chain_id mismatch');
 need(hex32(cfg.genesis_id,'vault config genesis_id')===genesis,'vault config genesis mismatch');
 need(hex32(cfg.vault_hex,'vault config vault_hex')===vault.hex,'vault config address mismatch');
 if(cfg.vault_bech32m!==undefined)need(cfg.vault_bech32m===vault.bech32m,'vault config bech32m mismatch');
 const codeHash=vaultCodeHash(wasm);
 need(hex32(cfg.vault_code_hash,'vault config vault_code_hash')===codeHash,'VAULT_WASM code hash does not match vault config');
 need(hex32(cfg.vault_sha256,'vault config vault_sha256')==='0x'+sha(wasm),'VAULT_WASM sha256 does not match vault config');
 need(Array.isArray(cfg.operator_evm)&&cfg.operator_evm.length===3,'vault config operator_evm must have three entries');
 need(Array.isArray(cfg.operator_bbc)&&cfg.operator_bbc.length===3,'vault config operator_bbc must have three entries');
 for(let i=0;i<3;i++){
  need(same(address(cfg.operator_evm[i],'vault config operator_evm'),operators[i]),'OPERATORS does not match vault config at index '+i);
  need(bbcAddress(cfg.operator_bbc[i],hrp,'vault config operator_bbc').hex===vaultOperators[i],'VAULT_OPERATORS does not match vault config at index '+i);
  need(parsed.operators[i]===vaultOperators[i],'VAULT_OPERATORS does not match vault source at index '+i);
  need(wasm.includes(Buffer.from(vaultOperators[i].slice(2),'hex')),'VAULT_WASM does not contain operator '+i);
 }
 need(parsed.threshold===threshold,'OPERATOR_THRESHOLD does not match vault source');
 if(cfg.threshold!==undefined)need(integer(cfg.threshold,'vault config threshold')===threshold,'OPERATOR_THRESHOLD does not match vault config');
 else need(!mainnet,'mainnet vault config must include threshold');
 for(const k of ['max_lock','max_release','daily_release_limit'])need(cfg[k]===undefined,'vault config '+k+' is obsolete; use an uncapped vault');

 const urls=endpoints(chainId,env);
 let safe;
 if(hasExisting){
  const existing=address(env.SAFE_ADDRESS.trim(),'SAFE_ADDRESS');
  need(Number(await rpc(urls.primary,'eth_chainId'))===chainId,'RPC chain id does not match CHAIN_ID');
  const owners=(await call(urls.primary,existing,safeAbi,'getOwners')).map(x=>E.getAddress(x));
  const t=await call(urls.primary,existing,safeAbi,'getThreshold');
  if(env.SAFE_OWNERS!==undefined&&env.SAFE_OWNERS!==''){
   const want=unique(list(env.SAFE_OWNERS,'SAFE_OWNERS').map((x,i)=>address(x,'SAFE_OWNERS['+i+']')),'SAFE_OWNERS');
   need(json(want.map(lower).sort())===json(owners.map(lower).sort()),'existing Safe owners do not match SAFE_OWNERS');
  }
  if(env.SAFE_THRESHOLD!==undefined&&env.SAFE_THRESHOLD!=='')need(integer(env.SAFE_THRESHOLD,'SAFE_THRESHOLD')===t,'existing Safe threshold does not match SAFE_THRESHOLD');
  safe={mode:'existing',address:existing,owners,threshold:Number(t)};
 }else{
  const owners=unique(list(req('SAFE_OWNERS'),'SAFE_OWNERS').map((x,i)=>address(x,'SAFE_OWNERS['+i+']')),'SAFE_OWNERS');
  need(owners.length<=15,'too many Safe owners');
  const t=integer(req('SAFE_THRESHOLD'),'SAFE_THRESHOLD',{min:1n,max:BigInt(owners.length)});
  safe={mode:'new',owners,threshold:Number(t)};
 }
 need(safe.threshold>=2,'Safe threshold must be at least 2');
 need(safe.threshold<=safe.owners.length,'invalid Safe threshold');
 need(!safe.owners.some(x=>same(x,deployer)),'deployer must not be a Safe owner');
 need(!same(guardian,deployer),'deployer must not be the guardian');
 need(!operators.some(x=>same(x,deployer)),'deployer must not be a bridge operator');
 need(!operators.some(x=>same(x,guardian)),'guardian must be separate from bridge operators');
 if(mainnet){
  const all=[deployer,guardian,...operators,...safe.owners].map(lower);
  need(!all.some(x=>TEST_ACCOUNTS.includes(x)),'mainnet configuration contains a known test account');
  const testVaultOps=['3b118f557971c6465f5a331d0167695e15d30af26e591858dd30f1342f78a7d8','dfa2bd2587fb86dcf704db3603d8be6e49e3d7f8d9283cae115ad5eb4ab2e2a3','767aee4bb9f5c9954e4476046b1e10ae4bbc2af28f8d20b13588007649d21417'];
  need(!vaultOperators.some(x=>testVaultOps.includes(x.slice(2))),'mainnet configuration contains a known test BBC operator');
 }

 const art=options.build===false?null:build();
 const name=mainnet?'Wrapped BBC':'Wrapped BBC (Base Sepolia)';
 const params={
  schema:2,chainId,deployer,safe,guardian,
  timelockDelay:delay.toString(),
  emergencyLimits:{mint:'0',burn:'0',windowSeconds:86400},
  operators,operatorThreshold:Number(threshold),vaultOperators,
  bbcChainId,bbcNetwork:network,bbcGenesis:genesis,bbcVault:vault.hex,bbcVaultBech32m:vault.bech32m,
  vaultCodeHash:codeHash,vaultSha256:'0x'+sha(wasm),vaultSourceSha256:'0x'+sha(src),
  tokenName:name,tokenSymbol:'wBBC',safeInfrastructure:SAFE,
  artifacts:art?{
   tokenCreation:'0x'+sha(art.token.bytecode.object),
   tokenRuntime:'0x'+sha(art.token.deployedBytecode.object),
   timelockCreation:'0x'+sha(art.timelock.bytecode.object),
   timelockRuntime:'0x'+sha(art.timelock.deployedBytecode.object)
  }:null
 };
 params.deploymentCode=Object.fromEntries(['deploy/common.mjs','deploy/deploy.mjs','deploy/verify.mjs','deploy/safe-1.4.1.json'].map(f=>[f,'0x'+sha(fs.readFileSync(path.join(ROOT,f)))]));
 safe.salt=BigInt(hash({chainId,deployer,owners:safe.owners,threshold:safe.threshold,guardian,bbcVault:vault.hex})).toString();
 return {params,paramsHash:hash(params),art,urls};
}

export async function checkBbc(p,env=process.env,{fork=false}={}){
 if(fork&&!env.BBC_RPC)return {checked:false,reason:'fork simulation only; BBC_RPC not provided'};
 need(env.BBC_RPC&&env.BBC_RPC.trim(),'missing required input BBC_RPC');
 const info=await rpc(env.BBC_RPC,'bbc_chainInfo',{});
 need(info.chain_id===p.bbcChainId,'BBC RPC chain mismatch');
 need(info.network===p.bbcNetwork,'BBC RPC network mismatch');
 need(hex32(info.genesis_id,'BBC node genesis')===p.bbcGenesis,'BBC RPC genesis mismatch');
 const a=await rpc(env.BBC_RPC,'bbc_getAccount',{address:p.bbcVaultBech32m});
 need(a&&typeof a.code_hash==='string'&&hex32(a.code_hash,'BBC account code_hash')===p.vaultCodeHash,'deployed BBC vault code hash mismatch');
 const paused=await rpc(env.BBC_RPC,'bbc_call',{address:p.bbcVaultBech32m,entry:'paused',args:'',gas_limit:1000000});
 need(paused&&paused.ok===true&&paused.output==='00','BBC vault is paused or pause state is unavailable');
 return {checked:true,height:info.best_height,codeHash:p.vaultCodeHash,paused:false};
}

export async function checkSafeInfrastructure(url,chainId){
 need(Number(await rpc(url,'eth_chainId'))===chainId,'RPC chain id does not match CHAIN_ID');
 for(const [name,c] of [['factory',SAFE.factory],['singleton',SAFE.singleton],['fallbackHandler',SAFE.fallbackHandler]]){
  const cde=await code(url,c.address);
  need(cde!=='0x'&&E.keccak256(cde)===c.codeHash,'canonical Safe '+name+' code hash mismatch');
 }
}

const word=v=>E.zeroPadValue(E.toBeHex(v),32).slice(2);
function shortString(s){
 const b=Buffer.from(s,'utf8');need(b.length<=31,'token name too long');
 const out=Buffer.alloc(32);b.copy(out);out[31]|=b.length;return out.toString('hex');
}
export function expectedRuntime(ctx,which,addresses){
 const p=ctx.params;
 if(which==='timelock'){
  need(Object.keys(ctx.art.timelock.deployedBytecode.immutableReferences||{}).length===0,'unexpected timelock immutables');
  return ctx.art.timelock.deployedBytecode.object;
 }
 const a=ctx.art.token.deployedBytecode;
 const out=Buffer.from(a.object.slice(2),'hex');
 const domain=E.TypedDataEncoder.hashDomain({name:'WrappedBBC',version:'1',chainId:p.chainId,verifyingContract:addresses.token});
 const vals={
  _cachedDomainSeparator:domain.slice(2),
  _cachedChainId:word(p.chainId),
  _cachedThis:word(addresses.token),
  _hashedName:E.id('WrappedBBC').slice(2),
  _hashedVersion:E.id('1').slice(2),
  _name:shortString('WrappedBBC'),
  _version:shortString('1'),
  bbcChainId:word(p.bbcChainId),bbcVault:p.bbcVault.slice(2)
 };
 for(const [id,refs] of Object.entries(a.immutableReferences||{})){
  const n=ctx.art.names[id];need(vals[n]!==undefined,'unhandled immutable '+n);
  for(const r of refs){need(r.length===32,'unexpected immutable length');Buffer.from(vals[n],'hex').copy(out,r.start);}
 }
 return '0x'+out.toString('hex');
}

export async function checkSafe(url,p,safe,block='latest'){
 const singleton=await rpc(url,'eth_getStorageAt',[safe,E.ZeroHash,block]);
 need(same('0x'+singleton.slice(-40),SAFE.singleton.address),'Safe singleton mismatch');
 const singletonCode=await code(url,SAFE.singleton.address,block);
 need(E.keccak256(singletonCode)===SAFE.singleton.codeHash,'Safe singleton code hash mismatch');
 const actual=await code(url,safe,block);
 need(E.keccak256(actual)===SAFE_PROXY_RUNTIME_HASH,'Safe proxy runtime code mismatch');
 const owners=(await call(url,safe,safeAbi,'getOwners',[],block)).map(x=>E.getAddress(x));
 need(json(owners.map(lower).sort())===json(p.safe.owners.map(lower).sort()),'Safe owners mismatch');
 need(Number(await call(url,safe,safeAbi,'getThreshold',[],block))===p.safe.threshold,'Safe threshold mismatch');
 need(await call(url,safe,safeAbi,'VERSION',[],block)===SAFE.version,'Safe version mismatch');
 const sentinel='0x0000000000000000000000000000000000000001';
 const modules=await call(url,safe,safeAbi,'getModulesPaginated',[sentinel,10],block);
 need(modules[0].length===0&&same(modules[1],sentinel),'Safe has enabled modules');
 const guard=await rpc(url,'eth_getStorageAt',[safe,E.id('guard_manager.guard.address'),block]);
 need(BigInt(guard)===0n,'Safe has a guard');
 const fallback=await rpc(url,'eth_getStorageAt',[safe,E.id('fallback_manager.handler.address'),block]);
 need(same('0x'+fallback.slice(-40),SAFE.fallbackHandler.address),'Safe fallback handler mismatch');
 return {owners,threshold:p.safe.threshold,codeHash:E.keccak256(actual)};
}

export const SAFE_PROXY_RUNTIME_HASH='0xd7d408ebcd99b2b70be43e20253d6d92a8ea8fab29bd3be7f55b10032331fb4c';
```

## Post-deploy verifier: deploy/verify.mjs

```js
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {E,SAFE,ROLE,accessAbi,timeAbi,prepare,rpc,call,code,checkSafe,checkSafeInfrastructure,checkBbc,expectedRuntime,need,same,lower,hash,json} from './common.mjs';

const topicRole=accessAbi.getEvent('RoleGranted').topicHash;
const topicRevoke=accessAbi.getEvent('RoleRevoked').topicHash;
const topicAdmin=accessAbi.getEvent('RoleAdminChanged').topicHash;

async function logs(url,addresses,from,to){
 const all=[];
 let start=from,step=2000;
 while(start<=to){
  const end=Math.min(to,start+step-1);
  try{
   const got=await rpc(url,'eth_getLogs',[{address:addresses,fromBlock:'0x'+start.toString(16),toBlock:'0x'+end.toString(16),topics:[[topicRole,topicRevoke,topicAdmin]]}]);
   all.push(...got);start=end+1;
  }catch(e){
   if(step<=50)throw e;
   step=Math.max(50,Math.floor(step/4));
  }
 }
 return all;
}

export async function verify(ctx,record,url,{postLaunch=false}={}){
 const p=ctx.params;
 need(hash(record.params)===record.paramsHash,'deployment record parameters were modified');
 need(record.paramsHash===ctx.paramsHash,'current inputs or build differ from the deployment record');
 need(Number(await rpc(url,'eth_chainId'))===p.chainId,'verifier RPC chain mismatch');
 const blockHex=await rpc(url,'eth_blockNumber');
 const block=Number(blockHex);
 const checks=[];
 const roles={token:{},timelock:{}};
 const add=(name,ok,actual)=>{checks.push({name,ok:Boolean(ok),actual:typeof actual==='bigint'?actual.toString():actual});};
 const eq=(name,actual,expected)=>{
  const norm=v=>typeof v==='string'&&v.startsWith('0x')?lower(v):v&&typeof v==='object'?JSON.stringify(v):String(v);
  add(name,norm(actual)===norm(expected),actual);
 };
 await checkSafeInfrastructure(url,p.chainId);
 add('canonical Safe infrastructure code hashes',true,SAFE.version);
 const {safe,timelock,token}=record.addresses;
 need(safe&&timelock&&token,'deployment record is incomplete');
 need(new Set([safe,timelock,token].map(lower)).size===3,'deployed addresses are not distinct');

 const sc=await checkSafe(url,p,safe,blockHex);
 eq('Safe owners',sc.owners.map(lower).sort(),p.safe.owners.map(lower).sort());
 eq('Safe threshold',sc.threshold,p.safe.threshold);
 add('Safe proxy code hash, singleton, modules and guard',true,sc.codeHash);

 for(const [which,a] of [['timelock',timelock],['token',token]]){
  const actual=await code(url,a,blockHex);
  const expected=expectedRuntime(ctx,which,record.addresses);
  eq(which+' runtime code hash',E.keccak256(actual),E.keccak256(expected));
 }
 const txContracts=new Map();
 let firstBlock=block;
 for(const t of record.transactions){
  const tx=await rpc(url,'eth_getTransactionByHash',[t.hash]);
  const rc=await rpc(url,'eth_getTransactionReceipt',[t.hash]);
  need(tx&&rc,'missing transaction '+t.hash);
  eq(t.step+' transaction status',Number(rc.status),1);
  eq(t.step+' transaction sender',tx.from,p.deployer);
  eq(t.step+' transaction chain',Number(tx.chainId),p.chainId);
  eq(t.step+' transaction value',BigInt(tx.value),0n);
  firstBlock=Math.min(firstBlock,Number(rc.blockNumber));
  if(t.step==='timelock'||t.step==='token'){
   eq(t.step+' created address',rc.contractAddress,record.addresses[t.step]);
   txContracts.set(t.step,rc);
  }else if(t.step==='safe'){
   eq('safe factory',tx.to,SAFE.factory.address);
   txContracts.set('safe',rc);
  }
 }
 const expectedSteps=p.safe.mode==='new'?['safe','timelock','token']:['timelock','token'];
 eq('deployment transaction sequence',record.transactions.map(t=>t.step),expectedSteps);
 if(p.safe.mode==='existing')eq('existing Safe',safe,p.safe.address);
 if(txContracts.has('safe')){
  const {safeAbi}=await import('./common.mjs');
  const ev=txContracts.get('safe').logs.filter(l=>same(l.address,SAFE.factory.address)).map(l=>{try{return safeAbi.parseLog(l);}catch{return null;}}).filter(e=>e?.name==='ProxyCreation');
  need(ev.length===1,'missing Safe ProxyCreation event');
  eq('created Safe',ev[0].args.proxy,safe);
 }

 const ti=new E.Interface(ctx.art.token.abi);
 const get=n=>call(url,token,ti,n,[],blockHex);
 eq('token bbcChainId',await get('bbcChainId'),p.bbcChainId);
 eq('token bbcVault',await get('bbcVault'),p.bbcVault);
 const limits=await get('emergencyLimits');
 const state=await get('emergencyLimitState');
 eq('token emergency window',await get('EMERGENCY_WINDOW'),p.emergencyLimits.windowSeconds);
 if(!postLaunch){
  eq('token emergency mint limit off',limits[0],0n);
  eq('token emergency burn limit off',limits[1],0n);
  eq('token emergency usage empty',state.map(x=>x.toString()).join(','),'0,0,0,0');
 }else{
  add('token emergency limits (informational)',true,{mint:limits[0].toString(),burn:limits[1].toString()});
 }

 eq('token threshold',await get('threshold'),p.operatorThreshold);
 eq('token name',await get('name'),p.tokenName);
 eq('token symbol',await get('symbol'),p.tokenSymbol);
 eq('token decimals',await get('decimals'),18);
 eq('token EIP-712 domain',await get('domainSeparator'),E.TypedDataEncoder.hashDomain({name:'WrappedBBC',version:'1',chainId:p.chainId,verifyingContract:token}));
 eq('timelock delay',await call(url,timelock,timeAbi,'getMinDelay',[],blockHex),p.timelockDelay);

 if(!postLaunch){
  eq('token operator count',await get('operatorCount'),p.operators.length);
  for(const o of p.operators)eq('operator '+o,await call(url,token,ti,'isOperator',[o],blockHex),true);
  eq('token paused',await get('paused'),false);
  eq('token initial supply',await get('totalSupply'),0n);
  eq('token timelock/deployer is operator',await call(url,token,ti,'isOperator',[p.deployer],blockHex),false);
 }else{
  add('token paused (informational)',true,await get('paused'));
  add('token total supply (informational)',true,await get('totalSupply'));
 }

 const events=await logs(url,[timelock,token],firstBlock,block);
 const candidates=new Map();
 for(const name of ['timelock','token'])candidates.set(name,[]);
 for(const [name,a,rs] of [
  ['token',token,{DEFAULT_ADMIN_ROLE:[timelock],PAUSER_ROLE:[timelock,p.guardian]}],
  ['timelock',timelock,{DEFAULT_ADMIN_ROLE:[timelock],PROPOSER_ROLE:[safe],EXECUTOR_ROLE:[safe],CANCELLER_ROLE:[safe]}]
 ]){
  const actualRoles={};
  for(const r of Object.keys(ROLE))actualRoles[ROLE[r]]=new Set();
  let unknown=false;
  for(const l of events.filter(l=>same(l.address,a))){
   const e=accessAbi.parseLog(l);
   if(e.name==='RoleAdminChanged'){unknown=true;continue;}
   if(!actualRoles[e.args.role]){actualRoles[e.args.role]=new Set();unknown=true;}
   if(e.name==='RoleGranted')actualRoles[e.args.role].add(lower(e.args.account));
   if(e.name==='RoleRevoked')actualRoles[e.args.role].delete(lower(e.args.account));
  }
  add(name+' no unexpected roles or role-admin changes',!unknown,unknown?events.length:0);
  for(const [r,id] of Object.entries(ROLE)){
   const expected=(rs[r]||[]).map(lower).sort();
   const fromEvents=[...actualRoles[id]].sort();
   eq(name+' '+r+' event holders',fromEvents,expected);
   const probe=[...new Set([E.ZeroAddress,p.deployer,p.guardian,safe,timelock,token,...p.safe.owners,...p.operators,...fromEvents].map(lower))];
   const holders=[];
   for(const who of probe)if(await call(url,a,accessAbi,'hasRole',[id,who],blockHex))holders.push(who);
   holders.sort();
   eq(name+' '+r+' on-chain holders',holders,expected);
   eq(name+' '+r+' admin',await call(url,a,accessAbi,'getRoleAdmin',[id],blockHex),E.ZeroHash);
   roles[name][r]=holders.map(x=>E.getAddress(x));
  }
 }
 const failed=checks.filter(c=>!c.ok);
 return {ok:failed.length===0,chainId:p.chainId,rpc:new URL(url).origin,block,paramsHash:ctx.paramsHash,addresses:record.addresses,roles,checks};
}

async function main(){
 const args=process.argv.slice(2);
 need(args.length>=1&&args.length<=2 && (args.length===1||args[1]==='--post-launch'),'usage: node deploy/verify.mjs <deployment.json> [--post-launch]');
 const record=JSON.parse(fs.readFileSync(path.resolve(args[0]),'utf8'));
 need(record.status==='complete','deployment record is not complete');
 const ctx=await prepare(process.env);
 const bbc=await checkBbc(ctx.params,process.env);
 const results=[];
 for(const url of [ctx.urls.primary,ctx.urls.secondary])results.push(await verify(ctx,record,url,{postLaunch:args[1]==='--post-launch'}));
 const out={ok:results.every(r=>r.ok),bbc,results};
 console.log(json(out));
 if(!out.ok)process.exitCode=1;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){
 main().catch(e=>{console.error('VERIFY FAILED: '+e.message);process.exitCode=1;});
}
```
