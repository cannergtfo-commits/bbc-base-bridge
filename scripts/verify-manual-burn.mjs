#!/usr/bin/env node
// Read-only verification of a manual_review burn (docs/MANUAL-REVIEW.md, CW-3).
//   node scripts/verify-manual-burn.mjs <burnId> [corrected-bbc-bech32m]
// CW2-2: a corrected recipient that differs from the burned bbcTo is a redirect and needs
// the burner's EIP-191 authorization signature in BURNER_REDIRECT_SIGNATURE (see
// docs/MANUAL-REVIEW.md section 2 for the exact message).
// Env: BBC_RPC, VAULT, EVM_RPC (one URL), EVM_CHAIN_ID, TOKEN, BBC_CHAIN_ID,
//      BBC_GENESIS_ID, STATE_FILE. EVM_BURN_TX may name the Base transaction if the
//      state record has no txHash.
// Prints a JSON summary. Never reads keys, signs or sends transactions.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { decodeBbcAddress } from '../relayer/bech32m.mjs';
import { pinnedVaultCodeHash } from './vault-pin.mjs';

const require = createRequire(new URL('../relayer/package.json', import.meta.url));
const { parseAbi, parseAbiItem, decodeEventLog, encodeAbiParameters, keccak256, toFunctionSelector,
  verifyMessage, getAddress } = require('viem');

const env = process.env;
const low = (s) => String(s ?? '').toLowerCase();
const strip = (s) => low(s).replace(/^0x/, '');
function ensure(cond, msg) {
  if (!cond) throw new Error(msg);
}

async function rpc(url, method, params) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(Number(env.RPC_TIMEOUT_MS || 15000)),
  });
  ensure(res.ok, method + ': HTTP ' + res.status);
  const text = await res.text();
  ensure(text.length <= 4 * 1024 * 1024, method + ': response too large');
  const j = JSON.parse(text);
  if (j.error) throw new Error(method + ': ' + (j.error.message || 'rpc error'));
  ensure(j.result !== undefined, method + ': missing result');
  return j.result;
}

async function main() {
  const [burnArg, corrected] = process.argv.slice(2);
  ensure(process.argv.length <= 4 && burnArg && /^0x[0-9a-fA-F]{64}$/.test(burnArg),
    'usage: node scripts/verify-manual-burn.mjs <0xburnId> [corrected-bbc-bech32m]');
  for (const k of ['VAULT', 'EVM_RPC', 'EVM_CHAIN_ID', 'TOKEN']) ensure(env[k], 'missing env ' + k);
  const burnId = low(burnArg);
  const token = low(env.TOKEN);
  const evm = (m, p = []) => rpc(env.EVM_RPC, m, p);
  const bbc = (m, p = {}) => rpc(env.BBC_RPC || 'http://127.0.0.1:8645/rpc', m, p);
  const state = JSON.parse(fs.readFileSync(env.STATE_FILE || 'state.json', 'utf8'));
  const rec = state.releases?.[burnId];
  ensure(rec && rec.state === 'manual_review', 'no manual_review record for this burn id');

  const bbcChainId = Number(env.BBC_CHAIN_ID || 3149922305);
  const genesis = strip(env.BBC_GENESIS_ID || (bbcChainId === 3149922305
    ? '738bb68601a098ef8b43da612ea0ffd414ddccbb2d5372c822780c050f2991bd' : ''));
  ensure(/^[0-9a-f]{64}$/.test(genesis), 'BBC_GENESIS_ID required');
  const hrp = new Map([[3149922305, 'bbc'], [3149922306, 'tbbc'], [3149922307, 'rbbc']]).get(bbcChainId);
  ensure(hrp, 'unsupported BBC_CHAIN_ID');
  const vault = low(env.VAULT).trim();
  const v = decodeBbcAddress(vault);
  ensure(v.hrp === hrp, 'VAULT prefix does not match BBC_CHAIN_ID');

  const evmChainId = Number(env.EVM_CHAIN_ID);
  ensure(Number.isSafeInteger(evmChainId) && evmChainId > 0, 'bad EVM_CHAIN_ID');
  ensure(BigInt(await evm('eth_chainId')) === BigInt(evmChainId), 'EVM_RPC chain id mismatch');

  const txHash = env.EVM_BURN_TX || rec.txHash;
  ensure(/^0x[0-9a-fA-F]{64}$/.test(txHash || ''), 'Base transaction hash missing; set EVM_BURN_TX');
  const receipt = await evm('eth_getTransactionReceipt', [txHash]);
  ensure(receipt && low(receipt.transactionHash) === low(txHash), 'Base transaction receipt not found');
  ensure(receipt.status === '0x1', 'Base transaction did not succeed');
  const finalized = await evm('eth_getBlockByNumber', ['finalized', false]);
  ensure(finalized && BigInt(receipt.blockNumber) <= BigInt(finalized.number), 'Base burn is not finalized');
  const block = await evm('eth_getBlockByNumber', [receipt.blockNumber, false]);
  ensure(block && low(block.hash) === low(receipt.blockHash), 'Base burn block is not canonical');

  const event = parseAbiItem(
    'event Burned(uint256 indexed burnNonce, bytes32 indexed burnId, address indexed from, bytes32 bbcTo, uint256 amount)',
  );
  const matches = [];
  for (const l of receipt.logs || []) {
    if (low(l.address) !== token) continue;
    let d;
    try {
      d = decodeEventLog({ abi: parseAbi([
        'event Burned(uint256 indexed burnNonce, bytes32 indexed burnId, address indexed from, bytes32 bbcTo, uint256 amount)',
      ]), data: l.data, topics: l.topics });
    } catch {
      continue;
    }
    if (d.eventName === event.name && low(d.args.burnId) === burnId) matches.push({ l, a: d.args });
  }
  ensure(matches.length === 1, 'expected exactly one matching Burned event from TOKEN');
  const { l, a } = matches[0];
  ensure(!l.removed, 'Burned log was removed');
  if (rec.logIndex != null) ensure(BigInt(l.logIndex) === BigInt(rec.logIndex), 'log index differs from relayer record');

  const expected = keccak256(encodeAbiParameters(
    [{ type: 'uint256' }, { type: 'address' }, { type: 'uint32' }, { type: 'bytes32' }, { type: 'uint256' }],
    [BigInt(evmChainId), token, bbcChainId, v.hex, a.burnNonce],
  ));
  ensure(low(expected) === burnId, 'burn id does not bind this Base chain, token and BBC vault');

  const readToken = (fn) => evm('eth_call', [{ to: token, data: toFunctionSelector(fn) }, receipt.blockNumber]);
  ensure(BigInt(await readToken('bbcChainId()')) === BigInt(bbcChainId), 'token bbcChainId mismatch');
  ensure(strip(await readToken('bbcVault()')) === strip(v.hex), 'token bbcVault mismatch');

  // Round 6: caps removed. Only a positive amount that fits the vault u128 field is required.
  ensure(a.amount > 0n && a.amount <= (1n << 128n) - 1n,
    'burn amount is not a positive integer within u128; leave it in manual_review');
  ensure(String(a.amount) === String(rec.amount), 'amount differs from relayer record');
  ensure(strip(a.bbcTo) === strip(rec.bbcTo), 'original recipient differs from relayer record');

  const original = strip(a.bbcTo);
  let recipient = original;
  if (corrected) {
    const c = decodeBbcAddress(corrected);
    ensure(c.hrp === hrp, 'corrected recipient prefix does not match BBC_CHAIN_ID');
    recipient = strip(c.hex);
  } else {
    ensure(!/^0{64}$/.test(original) && original !== strip(v.hex),
      'original recipient is unusable; a corrected recipient is required');
  }
  ensure(!/^0{64}$/.test(recipient) && recipient !== strip(v.hex), 'recipient is zero or the vault itself');

  // CW2-2: redirected releases need the burner's authorization signature.
  const redirected = recipient !== original;
  let redirectAuthorization = 'not_required';
  if (redirected) {
    ensure(corrected, 'redirected recipient requires the corrected bech32m address');
    const sig = String(env.BURNER_REDIRECT_SIGNATURE || '').trim();
    ensure(/^0x[0-9a-fA-F]+$/.test(sig) && sig.length >= 132,
      'redirected recipient requires the burner authorization signature in BURNER_REDIRECT_SIGNATURE');
    const message = [
      'BBC bridge manual redirect',
      'Base chain id: ' + evmChainId,
      'WrappedBBC: ' + getAddress(token),
      'Burn id: ' + burnId,
      'BBC chain id: ' + bbcChainId,
      'BBC vault: ' + vault,
      'Corrected recipient: ' + corrected.trim().toLowerCase(),
      'Amount (base units): ' + String(a.amount),
    ].join('\n');
    let ok = false;
    try {
      ok = await verifyMessage({ address: getAddress(a.from), message, signature: sig });
    } catch {
      ok = false;
    }
    // A smart-contract burner (ERC-1271) is not verified here; the runbook keeps that manual.
    ensure(ok, 'burner redirect authorization signature is invalid for ' + low(a.from));
    redirectAuthorization = 'verified';
  }

  const info = await bbc('bbc_chainInfo');
  ensure(info.chain_id === bbcChainId || Number(info.chain_id) === bbcChainId, 'BBC chain_id mismatch');
  ensure(strip(info.genesis_id) === genesis, 'BBC genesis_id mismatch');
  const acct = await bbc('bbc_getAccount', { address: vault });
  const pin = pinnedVaultCodeHash(bbcChainId, genesis, evmChainId);
  ensure(strip(acct.code_hash) === pin, 'VAULT code_hash mismatch');
  const view = await bbc('bbc_call', { address: vault, entry: 'released', args: strip(burnId), gas_limit: 1000000 });
  ensure(view?.ok === true && ['00', '01'].includes(view.output), 'cannot read vault released view');

  const amount = Buffer.alloc(16);
  let rest = a.amount;
  for (let i = 0; i < 16; i++) {
    amount[i] = Number(rest & 255n);
    rest >>= 8n;
  }
  console.log(JSON.stringify({
    evmChainId,
    token,
    baseTx: low(txHash),
    baseBlock: Number(BigInt(receipt.blockNumber)),
    logIndex: Number(BigInt(l.logIndex)),
    burnedBy: low(a.from),
    burnId,
    bbcChainId,
    vault,
    originalRecipient: '0x' + original,
    recipient: '0x' + recipient,
    redirected,
    redirectAuthorization,
    amountBaseUnits: String(a.amount),
    alreadyReleasedAtBbcTip: view.output === '01',
    payload: strip(burnId) + recipient + amount.toString('hex'),
  }, null, 2));
}

main().catch((e) => {
  console.error('manual burn verification error:', e.message);
  process.exit(2);
});
