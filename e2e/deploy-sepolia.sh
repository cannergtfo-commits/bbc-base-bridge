#!/usr/bin/env bash
# Deploy WrappedBBC to Base Sepolia (84532) using coding wizard's regtest params.
# Testnet only. Reads the deployer key from an encrypted keystore; never takes a key on argv.
#
# Usage: e2e/deploy-sepolia.sh [--broadcast]
#   Without --broadcast: simulation only (still needs the params file).
#   With --broadcast: sends the deploy transaction on Base Sepolia.
#
# Inputs: PARAMS (default /workspace/bbc-base-bridge-cw/e2e/regtest-params.json)
#   expects: vault_hex, chain id 3149922307 (bbc_chain_id or chain_id), genesis,
#            3 operator EVM addresses (operator_evm_addresses or operators_evm).
# Deployer: DEPLOYER_KEYSTORE / DEPLOYER_PASSWORD_FILE
set -euo pipefail
export PATH="$HOME/.foundry/bin:$PATH"

HERE="$(cd "$(dirname "$0")" && pwd)"
BBC_RPC="${BBC_RPC:-http://127.0.0.1:18995/rpc}"
PARAMS="${PARAMS:-/workspace/bbc-base-bridge-cw/e2e/regtest-params.json}"
RPC="${BASE_SEPOLIA_RPC:-https://sepolia.base.org}"
: "${DEPLOYER_KEYSTORE:?set DEPLOYER_KEYSTORE to the deployer keystore path}"
: "${DEPLOYER_PASSWORD_FILE:?set DEPLOYER_PASSWORD_FILE to the deployer password-file path}"
BROADCAST=0
[ "${1:-}" = "--broadcast" ] && BROADCAST=1

export BBC_RPC
# BR2-2: this e2e requires manual claims and no BBC releases.
[ "${SUBMIT_CLAIMS:-}" = "0" ] || { echo "SUBMIT_CLAIMS=0 must be set explicitly" >&2; exit 2; }
[ "${RELEASE_CMD+x}" != x ] || { echo "RELEASE_CMD must be unset for this e2e" >&2; exit 2; }
case "${ENABLE_RELEASE_CMD:-0}" in
  0) ;;
  *) echo "ENABLE_RELEASE_CMD must be 0 or unset for this e2e" >&2; exit 2 ;;
esac

[ -f "$PARAMS" ] || { echo "params file not found: $PARAMS" >&2; exit 2; }
[ "$(cast chain-id --rpc-url "$RPC")" = "84532" ] || { echo "RPC is not Base Sepolia (84532)" >&2; exit 2; }

# BR2-1: only values read from PARAMS may reach Forge; never inherit deployment parameters.
unset BBC_VAULT_HEX BBC_CHAIN_ID BBC_GENESIS_ID OP1 OP2 OP3
PARSED="$(python3 - "$PARAMS" <<'EOF'
import json, sys, shlex
d = json.load(open(sys.argv[1]))
if not isinstance(d, dict): sys.exit("params must be a JSON object")
def pick(*ks):
    for k in ks:
        if k in d and d[k] not in (None, ""):
            return d[k]
    return None
for aliases in [("bbc_chain_id", "chain_id", "bbcChainId"), ("genesis", "genesis_id", "bbc_genesis_id")]:
    values = [d[k] for k in aliases if k in d and d[k] not in (None, "")]
    if aliases[0] == "genesis":
        normalized = [str(v).lower().removeprefix("0x") for v in values]
    else:
        normalized = [str(v) for v in values]
    if len(set(normalized)) > 1:
        sys.exit("conflicting params values for " + aliases[0])

vault = pick("vault_hex", "vaultHex", "VAULT_HEX")
cid = pick("bbc_chain_id", "chain_id", "bbcChainId")
gen = pick("genesis", "genesis_id", "bbc_genesis_id")
ops = pick("operator_evm_addresses", "operators_evm", "operator_evm", "evm_operators")
if isinstance(ops, list) and ops and isinstance(ops[0], dict):
    ops = [o.get("evm") or o.get("address") or o.get("evm_address") for o in ops]
missing = [n for n, v in [("vault_hex", vault), ("chain_id", cid), ("genesis", gen), ("operators", ops)] if v is None]
if missing:
    sys.exit("params missing: " + ", ".join(missing) + " (keys present: " + ", ".join(sorted(d)) + ")")
import re
if isinstance(cid, bool) or not isinstance(cid, (int, str)):
    sys.exit("invalid BBC chain id")
if str(cid) == "3149922305": sys.exit("refusing BBC mainnet chain id 3149922305")
if str(cid) != "3149922307": sys.exit("expected BBC regtest chain id 3149922307, got %s" % cid)
if not isinstance(vault, str): sys.exit("vault_hex must be 32 bytes hex")
vault = vault if vault.startswith("0x") else "0x" + vault
if not re.fullmatch(r"0x[0-9a-fA-F]{64}", vault) or int(vault, 16) == 0:
    sys.exit("vault_hex must be non-zero 32 bytes hex")
if not isinstance(ops, list) or len(ops) != 3:
    sys.exit("need 3 distinct operator EVM addresses")
for o in ops:
    if not isinstance(o, str) or not re.fullmatch(r"0x[0-9a-fA-F]{40}", o) or int(o, 16) == 0:
        sys.exit("invalid operator EVM address")
if len({o.lower() for o in ops}) != 3: sys.exit("need 3 distinct operator EVM addresses")
MAINNET_GENESIS = "738bb68601a098ef8b43da612ea0ffd414ddccbb2d5372c822780c050f2991bd"
if not isinstance(gen, str) or not re.fullmatch(r"(0x)?[0-9a-fA-F]{64}", gen):
    sys.exit("genesis must be 32 bytes hex")
gen = gen[2:] if gen.startswith("0x") else gen
gen = gen.lower()
if gen == "0" * 64: sys.exit("genesis must not be zero")
if gen == MAINNET_GENESIS: sys.exit("refusing BBC mainnet genesis")

import os, urllib.request
class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None
try:
    req = urllib.request.Request(
        os.environ["BBC_RPC"],
        data=json.dumps({"jsonrpc": "2.0", "id": 1, "method": "bbc_chainInfo", "params": {}}).encode(),
        headers={"content-type": "application/json"},
        method="POST",
    )
    with urllib.request.build_opener(NoRedirect).open(req, timeout=15) as resp:
        raw = resp.read(1024 * 1024 + 1)
    if len(raw) > 1024 * 1024: raise ValueError("response too large")
    body = json.loads(raw)
    if not isinstance(body, dict) or body.get("error") is not None or body.get("id") != 1:
        raise ValueError("invalid RPC response")
    info = body.get("result")
    if not isinstance(info, dict): raise ValueError("missing chain info")
except Exception as e:
    sys.exit("cannot read BBC regtest chain info: " + type(e).__name__)
if type(info.get("chain_id")) is not int or info["chain_id"] != 3149922307:
    sys.exit("BBC node is not regtest chain 3149922307")
if info.get("network") != "regtest":
    sys.exit("BBC node network is not regtest")
node_gen = info.get("genesis_id")
if not isinstance(node_gen, str) or node_gen.lower().removeprefix("0x") != gen:
    sys.exit("genesis does not match the BBC regtest node")

print("BBC_VAULT_HEX=" + shlex.quote(vault))
print("BBC_CHAIN_ID=3149922307")
print("BBC_GENESIS_ID=" + shlex.quote(str(gen)))
for i, o in enumerate(ops, 1):
    print("OP%d=%s" % (i, shlex.quote(o)))
EOF
)" || { echo "invalid deployment parameters; refusing to deploy" >&2; exit 2; }
[ -n "$PARSED" ] || { echo "parameter parser returned nothing; refusing to deploy" >&2; exit 2; }
eval "$PARSED"
export BBC_VAULT_HEX BBC_CHAIN_ID BBC_GENESIS_ID OP1 OP2 OP3
export THRESHOLD=2
export DEPLOY_TIMELOCK=true
# BR2-3: require private regular files before unlocking the deployer.
python3 - "$DEPLOYER_KEYSTORE" "$DEPLOYER_PASSWORD_FILE" <<'EOF' || exit 2
import json, os, stat, sys
for i, p in enumerate(sys.argv[1:]):
    try:
        st = os.lstat(p)
    except OSError:
        sys.exit("cannot read key file metadata: " + p)
    if not stat.S_ISREG(st.st_mode) or stat.S_IMODE(st.st_mode) != 0o600:
        sys.exit("refusing " + p + ": must be a regular file with mode 0600")
    if i == 0:
        try:
            with open(p) as f:
                d = json.load(f)
            if not isinstance(d, dict) or not isinstance(d.get("crypto", d.get("Crypto")), dict):
                raise ValueError()
        except (OSError, ValueError):
            sys.exit("deployer keystore must be an encrypted keystore")
EOF
# BR2-4: no implicit admin or guardian, and no zero-delay timelock.
export TIMELOCK_DELAY="${TIMELOCK_DELAY-60}"
python3 - <<'EOF' || exit 2
import os, re, sys
delay = os.environ.get("TIMELOCK_DELAY", "")
if not re.fullmatch(r"[1-9][0-9]{0,9}", delay):
    sys.exit("TIMELOCK_DELAY must be a positive integer number of seconds")
for name in ("ADMIN", "GUARDIAN"):
    value = os.environ.get(name, "")
    if not re.fullmatch(r"0x[0-9a-fA-F]{40}", value) or int(value, 16) == 0:
        sys.exit(name + " must be set explicitly to a non-zero EVM address")
EOF
DEPLOYER="$(cast wallet address --keystore "$DEPLOYER_KEYSTORE" --password-file "$DEPLOYER_PASSWORD_FILE")"
export ADMIN GUARDIAN

BAL="$(cast balance "$DEPLOYER" --rpc-url "$RPC")"
echo "deployer $DEPLOYER balance $BAL wei on Base Sepolia"
if [ "$BROADCAST" = 1 ] && [ "$BAL" = "0" ]; then echo "deployer has no Base Sepolia ETH" >&2; exit 3; fi

if [ "${BBC_CHAIN_ID:-}" = "3149922305" ] || [ "${BBC_CHAIN_ID:-}" != "3149922307" ]; then
  echo "refusing deployment: this e2e wrapper accepts only BBC regtest 3149922307" >&2
  exit 2
fi
: "${BBC_VAULT_HEX:?missing vault}" "${BBC_GENESIS_ID:?missing genesis}" "${OP1:?missing OP1}" "${OP2:?missing OP2}" "${OP3:?missing OP3}"

cd "$HERE/../evm"
ARGS=(script script/DeployWrappedBBC.s.sol:DeployWrappedBBC --rpc-url "$RPC" --keystore "$DEPLOYER_KEYSTORE" --password-file "$DEPLOYER_PASSWORD_FILE")
[ "$BROADCAST" = 1 ] && ARGS+=(--broadcast)
OUT="$(nice forge "${ARGS[@]}" 2>&1)" || { echo "$OUT" | tail -20; exit 1; }
echo "$OUT" | grep -E "deployed at|BBC Chain ID|SIMULATION|ONCHAIN" || true

if [ "$BROADCAST" = 1 ]; then
  TOKEN="$(echo "$OUT" | sed -n 's/.*WrappedBBC deployed at: \(0x[0-9a-fA-F]*\).*/\1/p' | tail -1)"
  TL="$(echo "$OUT" | sed -n 's/.*TimelockController deployed at: \(0x[0-9a-fA-F]*\).*/\1/p' | tail -1)"
  [ -n "$TOKEN" ] || { echo "could not find deployed token address" >&2; exit 1; }
  ONCHAIN_CID="$(cast call "$TOKEN" "bbcChainId()(uint32)" --rpc-url "$RPC" | awk '{print $1}')"
  [ "$ONCHAIN_CID" = "3149922307" ] || { echo "bbcChainId() = $ONCHAIN_CID, expected 3149922307" >&2; exit 1; }
  ONCHAIN_VAULT="$(cast call "$TOKEN" "bbcVault()(bytes32)" --rpc-url "$RPC")"
  [ "${ONCHAIN_VAULT,,}" = "${BBC_VAULT_HEX,,}" ] || { echo "bbcVault() mismatch" >&2; exit 1; }
  BLOCK=""
  RUN="broadcast/DeployWrappedBBC.s.sol/84532/run-latest.json"
  if [ -f "$RUN" ]; then
    TX="$(python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(next((t["hash"] for t in d["transactions"] if t.get("contractName")=="WrappedBBC"), ""))' "$RUN")"
    if [ -n "$TX" ]; then BLOCK="$(cast receipt "$TX" blockNumber --rpc-url "$RPC")"; fi
  fi
  [ -n "$BLOCK" ] || { echo "could not determine deploy block" >&2; exit 1; }
  python3 - "$HERE/sepolia-deploy.json" "$TOKEN" "$TL" "$BLOCK" "$ADMIN" "$DEPLOYER" "$BBC_VAULT_HEX" "$BBC_GENESIS_ID" "$OP1" "$OP2" "$OP3" <<'EOF'
import json, sys
p, token, tl, block, admin, deployer, vault, gen, o1, o2, o3 = sys.argv[1:]
json.dump({
  "network": "base-sepolia", "evm_chain_id": 84532,
  "token": token, "timelock": tl or None, "deploy_block": int(block),
  "admin": tl or admin, "timelock_proposer": admin, "deployer": deployer, "threshold": 2,
  "bbc_chain_id": 3149922307, "bbc_genesis_id": gen, "vault_hex": vault,
  "operators_evm": [o1, o2, o3],
  "basescan_token": "https://sepolia.basescan.org/address/" + token,
  "basescan_timelock": ("https://sepolia.basescan.org/address/" + tl) if tl else None,
}, open(p, "w"), indent=2)
print("wrote", p)
EOF
fi
