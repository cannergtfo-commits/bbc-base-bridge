// One relayer per operator, each with its own key and its own BBC node.
// Security hardening: HoS M-1 (range-level log buffering before signing), M-3 (encrypted V3
// keystore support with 0600 check), M-4 (bech32m VAULT <-> VAULT_HEX verification),
// M-5 (HTTP timeouts + status checks), L-5 (fsync state save, cached static assets, 404, bounded /status).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import {
  encodeAbiParameters,
  keccak256,
  getAddress,
  createPublicClient,
  createWalletClient,
  fallback,
  http as evmHttp,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { Wallet } from 'ethers';
import { decodeBbcAddress } from './bech32m.mjs';
import { decodeWindDownStatus } from './wind-down.mjs';
import {
  WRAPPED_BBC_ABI,
  EIP712_TYPES,
  claimDomain,
  claimMessage,
  submitClaimTx,
} from './evm-submitter.mjs';

const env = process.env;
// BR1-2: BBC_CHAIN_ID and BBC_GENESIS_ID are required; there is no mainnet default.
for (const k of ['BBC_RPC', 'BBC_CHAIN_ID', 'BBC_GENESIS_ID', 'VAULT', 'VAULT_HEX', 'TOKEN', 'EVM_CHAIN_ID', 'START_HEIGHT', 'EVM_RPC', 'EVM_START_BLOCK']) {
  if (!env[k]) throw new Error('missing env ' + k);
}
// BR1-4: the plaintext OPERATOR_KEY fallback is removed on every chain, including regtest.
// ALLOW_PLAINTEXT_OPERATOR_KEY no longer has any effect. Use an encrypted V3 keystore.
const keystoreConfigured = Boolean(env.OPERATOR_KEYSTORE_FILE && env.OPERATOR_KEYSTORE_PASSWORD_FILE);
if (env.OPERATOR_KEY) {
  throw new Error('refusing plaintext OPERATOR_KEY: the plaintext fallback is removed; use OPERATOR_KEYSTORE_FILE + OPERATOR_KEYSTORE_PASSWORD_FILE');
}
if (!keystoreConfigured) {
  throw new Error('missing operator key: set OPERATOR_KEYSTORE_FILE + OPERATOR_KEYSTORE_PASSWORD_FILE');
}

// INT2-1: releases run only when RELEASE_CMD is set AND ENABLE_RELEASE_CMD=1.
if (env.ENABLE_RELEASE_CMD !== undefined && env.ENABLE_RELEASE_CMD !== '' && !['0', '1'].includes(env.ENABLE_RELEASE_CMD)) {
  throw new Error('ENABLE_RELEASE_CMD must be 0, 1 or unset');
}
// Read at call time so the gate reflects the environment submit() sees.
function releasesEnabled() {
  return Boolean(env.RELEASE_CMD) && env.ENABLE_RELEASE_CMD === '1';
}
function releaseGateMessage() {
  if (releasesEnabled()) return 'releases ENABLED: RELEASE_CMD is set and ENABLE_RELEASE_CMD=1';
  if (env.RELEASE_CMD && env.ENABLE_RELEASE_CMD !== '1') {
    return 'releases DISABLED: RELEASE_CMD is set but ENABLE_RELEASE_CMD is not 1; no release will be signed or broadcast';
  }
  if (!env.RELEASE_CMD && env.ENABLE_RELEASE_CMD === '1') {
    return 'releases DISABLED: ENABLE_RELEASE_CMD=1 but RELEASE_CMD is unset; no release will be signed or broadcast';
  }
  return 'releases DISABLED: RELEASE_CMD is unset and ENABLE_RELEASE_CMD is not 1; no release will be signed or broadcast';
}

function strip0xSafe(s) { return String(s ?? '').trim().replace(/^0x/i, '').toLowerCase(); }
const LOCKED_TOPIC = Buffer.from('VaultLocked').toString('hex').padEnd(64, '0');
const BBC_CHAIN_ID = Number(env.BBC_CHAIN_ID);
// BR1-6: BBC chain id -> bech32m HRP (bbc-types params.rs, bbc-crypto address.rs).
const HRP_BY_BBC_CHAIN_ID = { 3149922305: 'bbc', 3149922306: 'tbbc', 3149922307: 'rbbc' };
const EXPECTED_HRP = HRP_BY_BBC_CHAIN_ID[BBC_CHAIN_ID];
if (!EXPECTED_HRP) throw new Error('BBC_CHAIN_ID must be 3149922305 (mainnet), 3149922306 (testnet) or 3149922307 (regtest)');
const BBC_GENESIS_ID = strip0xSafe(env.BBC_GENESIS_ID);
if (!/^[0-9a-f]{64}$/.test(BBC_GENESIS_ID)) throw new Error('BBC_GENESIS_ID must be 64 hex chars');
const BBC_MIN_CONFIRMATIONS = Math.max(120, Number(env.BBC_MIN_CONFIRMATIONS || 120));
const EVM_CHAIN_ID = Number(env.EVM_CHAIN_ID);
const TOKEN_ADDR = getAddress(env.TOKEN);
const EVM_RESCAN_BLOCKS = Math.max(0, Number(env.EVM_RESCAN_BLOCKS || 5));
const RPC_TIMEOUT_MS = Number(env.RPC_TIMEOUT_MS || 15_000);
const RPC_MAX_RESPONSE_BYTES = Number(env.RPC_MAX_RESPONSE_BYTES || 4 * 1024 * 1024);


// M-2: reorg-guard policy. `require` (default): do not sign while the node reports the guard
// off. `allow-with-min-confs`: sign anyway, still only after >= 120 confirmations.
const REORG_GUARD_POLICY = env.REORG_GUARD_POLICY || (env.ALLOW_WITHOUT_REORG_GUARD === '1' ? 'allow-with-min-confs' : 'require');
if (!['require', 'allow-with-min-confs'].includes(REORG_GUARD_POLICY)) {
  throw new Error('REORG_GUARD_POLICY must be require or allow-with-min-confs');
}
if (!Number.isFinite(BBC_MIN_CONFIRMATIONS)) throw new Error('bad BBC_MIN_CONFIRMATIONS');

// Round 5: stagger the first release attempt by operator index so the three operators do not
// all broadcast into the same BBC block (the third vote would revert once two votes landed).
// Operator index 0 goes immediately; index i waits i * STAGGER_BLOCKS BBC blocks after this
// relayer first saw the burn as Base-finalized. Only the first attempt is delayed.
function boundedIntEnv(name, fallback, min, max) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  if (!/^[0-9]+$/.test(raw)) throw new Error(name + ' must be an integer from ' + min + ' to ' + max);
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new Error(name + ' must be an integer from ' + min + ' to ' + max);
  return n;
}
const STAGGER_BLOCKS = boundedIntEnv('STAGGER_BLOCKS', 3, 0, 5);
// Required for every relayer, including claims-only mode: there is no default operator index.
if (env.OPERATOR_INDEX === undefined || env.OPERATOR_INDEX === '') {
  throw new Error('missing env OPERATOR_INDEX (required, 0, 1 or 2)');
}
if (!/^[012]$/.test(env.OPERATOR_INDEX)) {
  throw new Error('OPERATOR_INDEX must be 0, 1 or 2');
}
const OPERATOR_INDEX = Number(env.OPERATOR_INDEX);

// Release states (H-1). Only `confirmed` and `final_already_released` are done.
export const RELEASE_STATES = ['pending', 'sent', 'confirmed', 'failed_retryable', 'final_already_released'];
const DONE_STATES = new Set(['confirmed', 'final_already_released']);
const ONE_BBC = 10n ** 18n;
// Round 6: the per-transaction and daily caps are removed by the user's decision. A burn is
// held for manual review only if its amount is not a positive integer that fits the u128
// amount field of the vault release payload (16 bytes little-endian).
const MAX_U128 = (1n << 128n) - 1n;

// M-4: Decode VAULT bech32m at startup and verify it matches VAULT_HEX.
const vaultAddr = env.VAULT.trim().toLowerCase();
if (!/^0x[0-9a-fA-F]{64}$/.test(env.VAULT_HEX)) throw new Error('VAULT_HEX must be 0x + 64 hex chars');
const VAULT_HEX = env.VAULT_HEX.toLowerCase();
const decodedVault = decodeBbcAddress(vaultAddr);
if (decodedVault.hex !== VAULT_HEX) {
  throw new Error('VAULT bech32m payload does not match VAULT_HEX');
}
// BR1-6: the VAULT prefix must match the configured BBC network.
if (decodedVault.hrp !== EXPECTED_HRP) {
  throw new Error('VAULT prefix ' + decodedVault.hrp + ' does not match BBC_CHAIN_ID ' + BBC_CHAIN_ID + ' (expected ' + EXPECTED_HRP + '1...)');
}

// Round 5: the vault exports no operator-list view, and the relayer only knows a RELEASE_CMD
// wrapper path. Verify against public pinned configuration instead, without reading BBC keystores.
function operatorBbcAddress(name, value) {
  if (!value) throw new Error('missing env ' + name);
  let d;
  try {
    if (value !== value.trim()) throw new Error('whitespace');
    d = decodeBbcAddress(value);
  } catch (e) {
    throw new Error(name + ': invalid BBC address: ' + e.message);
  }
  if (d.hrp !== EXPECTED_HRP) throw new Error(name + ' does not match BBC_CHAIN_ID ' + BBC_CHAIN_ID);
  if (/^0x0{64}$/.test(d.hex)) throw new Error(name + ' must not be the zero address');
  return d.hex;
}
if (!env.VAULT_OPERATORS) throw new Error('missing env VAULT_OPERATORS');
const vaultOperators = env.VAULT_OPERATORS.split(',').map((a) => operatorBbcAddress('VAULT_OPERATORS', a));
if (vaultOperators.length !== 3 || new Set(vaultOperators).size !== 3) {
  throw new Error('VAULT_OPERATORS must contain three distinct BBC addresses in vault order');
}
const operatorBbc = operatorBbcAddress('OPERATOR_BBC_ADDRESS', env.OPERATOR_BBC_ADDRESS);
const actualOperatorIndex = vaultOperators.indexOf(operatorBbc);
if (actualOperatorIndex < 0) {
  throw new Error('OPERATOR_BBC_ADDRESS is not in VAULT_OPERATORS');
}
if (actualOperatorIndex !== OPERATOR_INDEX) {
  throw new Error('OPERATOR_INDEX ' + OPERATOR_INDEX + ' does not match OPERATOR_BBC_ADDRESS position ' + actualOperatorIndex + ' in VAULT_OPERATORS');
}

// M-3: Prefer encrypted V3 keystore with 0600 permission check; fallback to OPERATOR_KEY for tests.
// BR1-4 / M-3: Windows has no POSIX mode bits. Check the ACL instead: only the current
// user, SYSTEM and Administrators may appear. Fails closed if icacls cannot be read.
export function windowsAclIsPrivate(icaclsOutput, filePath, username) {
  const allowed = new Set(['nt authority\\system', 'builtin\\administrators', String(username).toLowerCase()]);
  const lines = String(icaclsOutput).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let entries = 0;
  for (let line of lines) {
    if (line.toLowerCase().startsWith(String(filePath).toLowerCase())) line = line.slice(String(filePath).length).trim();
    if (/successfully processed/i.test(line)) continue;
    const m = line.match(/^(.+?):\(/);
    if (!m) continue;
    entries++;
    if (!allowed.has(m[1].trim().toLowerCase())) return false;
  }
  return entries > 0;
}

function checkMode0600(filePath) {
  if (process.platform === 'win32') {
    let out;
    try {
      out = execFileSync('icacls', [filePath], { encoding: 'utf8', timeout: 15_000 });
    } catch {
      throw new Error('cannot read Windows ACL for ' + filePath + '; refusing to load key material');
    }
    const user = (process.env.USERDOMAIN ? process.env.USERDOMAIN + '\\' : '') + (process.env.USERNAME || '');
    if (!windowsAclIsPrivate(out, filePath, user)) {
      throw new Error('refusing insecure Windows ACL on ' + filePath + ' (only the owner, SYSTEM and Administrators may have access)');
    }
    return;
  }
  const st = fs.statSync(filePath);
  if ((st.mode & 0o077) !== 0) {
    throw new Error('refusing insecure permissions on ' + filePath + ' (must be 0600)');
  }
}

function loadOperatorAccount() {
  if (keystoreConfigured) {
    checkMode0600(env.OPERATOR_KEYSTORE_FILE);
    checkMode0600(env.OPERATOR_KEYSTORE_PASSWORD_FILE);
    const json = fs.readFileSync(env.OPERATOR_KEYSTORE_FILE, 'utf8');
    const pass = fs.readFileSync(env.OPERATOR_KEYSTORE_PASSWORD_FILE, 'utf8').replace(/\r?\n$/, '');
    const wallet = Wallet.fromEncryptedJsonSync(json, pass);
    return privateKeyToAccount(wallet.privateKey);
  }
  throw new Error('refusing plaintext OPERATOR_KEY: the plaintext fallback is removed');
}

const strip0x = (s) => String(s ?? '').replace(/^0x/, '').toLowerCase();
const account = loadOperatorAccount();
const file = env.STATE_FILE || 'state.json';
const defaultState = () => ({
  next: Number(env.START_HEIGHT),
  evmNext: Number(env.EVM_START_BLOCK),
  claims: {},
  releases: {},
  submissions: {},
  windDownDeferred: {},
});
const state = fs.existsSync(file)
  ? { ...defaultState(), ...JSON.parse(fs.readFileSync(file, 'utf8')) }
  : defaultState();

// L-5: Atomic write with fsync before rename to survive power loss on operator hosts.
const save = () => {
  const tmp = file + '.tmp';
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeSync(fd, JSON.stringify(state, null, 2));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
  // L-5: fsync the directory so the rename itself survives power loss (POSIX only).
  if (process.platform !== 'win32') {
    const dir = path.dirname(path.resolve(file));
    const dfd = fs.openSync(dir, 'r');
    try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); }
  }
};

// Multi-RPC fallback transport for Base.
const evmUrls = env.EVM_RPC.split(',').map((u) => u.trim()).filter(Boolean);
const evmTransport = evmUrls.length > 1
  ? fallback(evmUrls.map((u) => evmHttp(u, { timeout: RPC_TIMEOUT_MS })))
  : evmHttp(evmUrls[0], { timeout: RPC_TIMEOUT_MS });
const evm = createPublicClient({ transport: evmTransport });
const evmWallet = createWalletClient({ account, transport: evmTransport });
const run = promisify(execFile);

const RPC_MAX_BYTES = Number(env.RPC_MAX_BYTES || env.RPC_MAX_RESPONSE_BYTES || 4 * 1024 * 1024);
const PEER_MAX_BYTES = Number(env.PEER_MAX_BYTES || 64 * 1024);

// BR1-7 / M-5: read a response body with a hard byte cap, checking Content-Length first
// and counting streamed bytes (a missing or lying Content-Length cannot bypass the cap).
export async function readJsonBounded(res, maxBytes) {
  const declared = Number(res.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) throw new Error('response too large: ' + declared + ' > ' + maxBytes);
  if (!res.body || typeof res.body.getReader !== 'function') {
    const text = typeof res.text === 'function' ? await res.text() : JSON.stringify(await res.json());
    if (Buffer.byteLength(text) > maxBytes) throw new Error('response too large');
    return JSON.parse(text);
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error('response too large: > ' + maxBytes);
    }
    chunks.push(Buffer.from(value));
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

// M-5: Enforce HTTP status check and AbortSignal.timeout on every BBC RPC call.
async function rpc(method, params = {}) {
  const res = await fetch(env.BBC_RPC, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
  });
  if (res.ok === false) throw new Error('BBC RPC HTTP ' + res.status);
  const body = await readJsonBounded(res, RPC_MAX_BYTES);
  if (body.error) {
    const e = new Error(body.error.message);
    e.rpcNotFound = body.error.code === -32004
      && body.error.message === 'not found'
      && body.result === undefined
      && (body.id === undefined || body.id === 1);
    throw e;
  }
  if (body.result === undefined) throw new Error(`BBC RPC ${method}: missing result`);
  return body.result;
}

// CW-1: only the node's explicit not-found error (-32004) means the transaction is unknown.
async function getTransactionOrNull(txid) {
  let tx;
  try {
    tx = await rpc('bbc_getTransaction', { txid });
  } catch (e) {
    if (e?.rpcNotFound === true) return null;
    throw e;
  }
  if (!tx || typeof tx !== 'object' || Array.isArray(tx)) {
    throw new Error('bbc_getTransaction: malformed response');
  }
  if (tx.height !== null && !Number.isSafeInteger(tx.height)) {
    throw new Error('bbc_getTransaction: malformed height');
  }
  return tx;
}

const le = (b) => BigInt('0x' + (Buffer.from(b).reverse().toString('hex') || '0'));

export function computeClaimId(bbcTxId, bbcEventIndex) {
  return keccak256(
    encodeAbiParameters(
      [{ type: 'bytes32' }, { type: 'uint32' }],
      [bbcTxId, Number(bbcEventIndex)],
    ),
  );
}

export function computeBurnId(burnNonce) {
  return keccak256(
    encodeAbiParameters(
      [
        { type: 'uint256' },
        { type: 'address' },
        { type: 'uint32' },
        { type: 'bytes32' },
        { type: 'uint256' },
      ],
      [BigInt(EVM_CHAIN_ID), TOKEN_ADDR, BBC_CHAIN_ID, VAULT_HEX, BigInt(burnNonce)],
    ),
  );
}

// Wind-down view: active u8 | cutoff_nonce u64 LE | cutoff_height u64 LE.
// Read fresh before signing; never treat an unreadable or malformed view as inactive.
export async function readWindDown() {
  try {
    const view = await rpc('bbc_call', {
      address: vaultAddr,
      entry: 'wind_down',
      args: '',
      gas_limit: 1_000_000,
    });
    if (!view || view.ok !== true || (view.error !== undefined && view.error !== null)) {
      throw new Error('vault wind_down view unavailable: ' + (view?.error ?? 'malformed response'));
    }
    if (typeof view.output !== 'string' || !/^(0x)?[0-9a-fA-F]{34}$/.test(view.output)) {
      throw new Error('vault wind_down view returned malformed output');
    }
    const b = Buffer.from(strip0x(view.output), 'hex');
    const active = b[0];
    const cutoffNonce = b.readBigUInt64LE(1);
    const cutoffHeight = b.readBigUInt64LE(9);
    if (active !== 0 && active !== 1) throw new Error('vault wind_down view returned invalid active flag');
    if (active === 0 && (cutoffNonce !== 0n || cutoffHeight !== 0n)) {
      throw new Error('vault wind_down view returned inconsistent inactive state');
    }
    // U7-1: bbc_call reads the tip, so a wind-down younger than the confirmation
    // depth is not final. Refusals based on it are kept and rechecked.
    const info = await rpc('bbc_chainInfo');
    assertPinnedChain(info);
    if (!Number.isSafeInteger(info.best_height) || info.best_height < 0) {
      throw new Error('bbc_chainInfo: best_height is not a non-negative integer');
    }
    const rec = info.finality?.recommended_confirmations;
    if (rec !== undefined && (!Number.isSafeInteger(rec) || rec < 0)) {
      throw new Error('bbc_chainInfo: recommended_confirmations is not a non-negative integer');
    }
    const required = Math.max(120, BBC_MIN_CONFIRMATIONS, rec ?? 0);
    const confirmations = active === 1 ? info.best_height - Number(cutoffHeight) + 1 : 0;
    const finalized = active === 1 && confirmations >= required && info.finality?.reorg_guard_enforced === true;
    return { active: active === 1, cutoffNonce, cutoffHeight, finalized };
  } catch (e) {
    throw new Error('refusing claim: cannot read vault wind_down view: ' + e.message, { cause: e });
  }
}

function allowedByWindDown(view, lockNonce) {
  if (!view.active) return true;
  if (typeof lockNonce === 'bigint') return lockNonce >= 0n && lockNonce < view.cutoffNonce;
  if (typeof lockNonce !== 'string' || !/^(0|[1-9][0-9]*)$/.test(lockNonce)) return false;
  return BigInt(lockNonce) < view.cutoffNonce;
}

async function sign(log, target = state.claims, resolved = null) {
  const d = Buffer.from(strip0x(log.data), 'hex');
  if (typeof log.contract !== 'string' || log.contract.toLowerCase() !== vaultAddr) return;
  if (strip0x(log.topic) !== LOCKED_TOPIC || d.length !== 76) return;

  const rawTxId = strip0x(log.txid);
  if (!/^[0-9a-f]{64}$/.test(rawTxId)) {
    throw new Error('bbc_getLogs: VaultLocked log missing valid 32-byte txid');
  }
  const bbcTxId = '0x' + rawTxId;
  const bbcEventIndex = log.index;
  if (!Number.isInteger(bbcEventIndex) || bbcEventIndex < 0 || bbcEventIndex > 0xffffffff) {
    throw new Error('bbc_getLogs: VaultLocked log missing valid uint32 event index');
  }

  const lockNonce = le(d.subarray(0, 8));
  const to = getAddress('0x' + d.subarray(40, 60).toString('hex'));
  const amount = le(d.subarray(60, 76));
  const claimId = computeClaimId(bbcTxId, bbcEventIndex);

  if (state.claims[claimId] || target[claimId]) return;

  const claim = {
    claimId,
    bbcChainId: BBC_CHAIN_ID,
    bbcVault: VAULT_HEX,
    bbcTxId,
    bbcEventIndex,
    lockNonce: String(lockNonce),
    to,
    amount: String(amount),
    height: log.height ?? null,
  };

  const windDown = await readWindDown();
  if (!allowedByWindDown(windDown, lockNonce)) {
    if (!windDown.finalized) {
      state.windDownDeferred ??= {};
      state.windDownDeferred[claimId] = log;
      console.error(
        'deferring claim ' + claimId + ': wind-down is not final and lockNonce ' +
        lockNonce + ' >= cutoff_nonce ' + windDown.cutoffNonce,
      );
      return;
    }
    if (target === state.claims) {
      if (state.windDownDeferred) delete state.windDownDeferred[claimId];
    } else if (resolved) {
      resolved.add(claimId);
    }
    console.error(
      'refusing to sign claim ' + claimId + ': wind-down is active and lockNonce ' +
      lockNonce + ' >= cutoff_nonce ' + windDown.cutoffNonce,
    );
    return;
  }
  const signature = await account.signTypedData({
    domain: claimDomain(EVM_CHAIN_ID, TOKEN_ADDR),
    types: EIP712_TYPES,
    primaryType: 'Claim',
    message: claimMessage(BBC_CHAIN_ID, VAULT_HEX, claim),
  });

  target[claimId] = { ...claim, signer: account.address, signature };
  if (target === state.claims) {
    if (state.windDownDeferred) delete state.windDownDeferred[claimId];
  } else if (resolved) {
    resolved.add(claimId);
  }
}

// H-2 / BR1-2: refuse to work with a node on another BBC chain or genesis.
export function assertPinnedChain(info) {
  if (!info || !Number.isSafeInteger(Number(info.chain_id)) || info.chain_id === undefined || info.chain_id === null) {
    throw new Error('bbc_chainInfo: missing chain_id');
  }
  if (Number(info.chain_id) !== BBC_CHAIN_ID) {
    throw new Error('BBC_RPC chain_id mismatch: got ' + info.chain_id + ', expected ' + BBC_CHAIN_ID);
  }
  if (typeof info.genesis_id !== 'string' || strip0x(info.genesis_id) !== BBC_GENESIS_ID) {
    throw new Error('BBC_RPC genesis_id mismatch (or missing): expected pinned BBC_GENESIS_ID');
  }
}

// U7-1a: keep deferred claims until this whole recheck commits a final decision:
// the signed claim is stored, or a finalized wind-down refuses it.
async function recheckDeferredClaims() {
  const deferred = state.windDownDeferred;
  if (!deferred || !Object.keys(deferred).length) return;
  const entries = Object.entries(deferred);
  const staged = {};
  const resolved = new Set();
  for (const [id, log] of entries) {
    if (state.claims[id]) {
      resolved.add(id);
      continue;
    }
    await sign(log, staged, resolved);
  }
  if (Object.keys(staged).length) {
    const windDown = await readWindDown();
    for (const [id, claim] of Object.entries(staged)) {
      if (!allowedByWindDown(windDown, claim.lockNonce)) {
        delete staged[id];
        if (windDown.finalized) {
          resolved.add(id);
        } else {
          resolved.delete(id);
          deferred[id] = entries.find(([entryId]) => entryId === id)[1];
        }
      }
    }
  }
  const beforeDeferred = { ...deferred };
  const added = Object.keys(staged);
  Object.assign(state.claims, staged);
  for (const id of resolved) delete deferred[id];
  try {
    save();
  } catch (e) {
    for (const id of added) delete state.claims[id];
    for (const id of Object.keys(deferred)) delete deferred[id];
    Object.assign(deferred, beforeDeferred);
    throw e;
  }
}

async function poll() {
  const info = await rpc('bbc_chainInfo');
  assertPinnedChain(info);
  if (!info.finality?.reorg_guard_enforced && REORG_GUARD_POLICY === 'require') {
    return console.warn('reorg guard off, waiting (REORG_GUARD_POLICY=require)');
  }
  if (!Number.isSafeInteger(info.best_height) || info.best_height < 0) {
    throw new Error('bbc_chainInfo: best_height is not a non-negative integer');
  }
  const rec = info.finality?.recommended_confirmations;
  if (rec !== undefined && (!Number.isSafeInteger(rec) || rec < 0)) {
    throw new Error('bbc_chainInfo: recommended_confirmations is not a non-negative integer');
  }
  // M-2: never fewer than 120 confirmations, whatever the node recommends.
  const requiredConfs = Math.max(120, BBC_MIN_CONFIRMATIONS, rec ?? 0);
  const safe = info.best_height - requiredConfs;
  await recheckDeferredClaims();
  while (state.next <= safe) {
    const to = Math.min(state.next + 999, safe);
    // M-1: Buffer ALL pages for [state.next, to] before signing/committing any claim.
    // If a later page reports unavailable_blocks, zero signatures from earlier pages leak.
    const rangeLogs = [];
    let cursor;
    do {
      const page = await rpc('bbc_getLogs', {
        from_height: state.next,
        to_height: to,
        contract: vaultAddr,
        ...(cursor && { cursor }),
      });
      if (!page || !Array.isArray(page.items)) throw new Error('bbc_getLogs: malformed page');
      const missing = page.unavailable_blocks ?? page.unavailable_heights;
      if (missing !== undefined && (!Array.isArray(missing) || missing.length)) {
        throw new Error('node is missing logs (unavailable_blocks); not advancing, use an archive node');
      }
      rangeLogs.push(...page.items);
      cursor = page.next_cursor;
    } while (cursor);

    // BR1-5: sign into a temporary map and merge only after every log in the range
    // succeeded, so a malformed log mid-range leaves nothing visible in state.claims.
    const staged = {};
    const resolved = new Set();
    for (const log of rangeLogs) await sign(log, staged, resolved);
    // Wind-down may have completed while this range was being signed.
    if (Object.keys(staged).length) {
      const windDown = await readWindDown();
      for (const [id, claim] of Object.entries(staged)) {
        if (!allowedByWindDown(windDown, claim.lockNonce)) {
          if (!windDown.finalized) {
            resolved.delete(id);
            const source = rangeLogs.find((log) => computeClaimId('0x' + strip0x(log.txid), log.index) === id);
            if (source) {
              state.windDownDeferred ??= {};
              state.windDownDeferred[id] = source;
            }
            console.error('deferring claim ' + id + ': lockNonce ' + claim.lockNonce +
              ' >= wind-down cutoff_nonce ' + windDown.cutoffNonce + ' before wind-down is final');
          } else {
            resolved.add(id);
            console.error('discarding claim ' + id + ': lockNonce ' + claim.lockNonce +
              ' >= wind-down cutoff_nonce ' + windDown.cutoffNonce);
          }
          delete staged[id];
        }
      }
    }
    Object.assign(state.claims, staged);
    if (state.windDownDeferred) {
      for (const id of resolved) delete state.windDownDeferred[id];
    }
    state.next = to + 1;
    save();
  }
}

async function fetchBurnLogsChunked(client, fromBlock, toBlock, initialStep = 500) {
  let step = initialStep;
  let cur = fromBlock;
  const all = [];
  while (cur <= toBlock) {
    const end = Math.min(cur + step - 1, toBlock);
    try {
      const logs = await client.getContractEvents({
        address: TOKEN_ADDR,
        abi: WRAPPED_BBC_ABI,
        eventName: 'Burned',
        fromBlock: BigInt(cur),
        toBlock: BigInt(end),
      });
      all.push(...logs);
      cur = end + 1;
    } catch (err) {
      if (step <= 10) throw err;
      step = Math.max(10, Math.floor(step / 2));
    }
  }
  return all;
}

async function pollBurns(client = evm) {
  staggerAnchorCache = undefined;
  if ((await client.getChainId()) !== EVM_CHAIN_ID) {
    throw new Error('EVM_RPC is on the wrong chain');
  }
  const { number } = await client.getBlock({ blockTag: 'finalized' });
  const finalizedHeight = Number(number);
  if (finalizedHeight < state.evmNext) return;

  const scanFrom = Math.max(Number(env.EVM_START_BLOCK), state.evmNext - EVM_RESCAN_BLOCKS);
  const logs = await fetchBurnLogsChunked(client, scanFrom, finalizedHeight, 500);

  for (const log of logs) {
    const { args } = log;
    const expectedId = computeBurnId(args.burnNonce);
    if (args.burnId.toLowerCase() !== expectedId.toLowerCase()) {
      throw new Error('Burned event burnId mismatch for nonce ' + args.burnNonce);
    }
    const key = expectedId.toLowerCase();
    if (state.releases[key]) {
      // Round 5: fill in a missing stagger anchor once (records from older relayers).
      const old = state.releases[key];
      if (old.payload && !Number.isSafeInteger(old.staggerBbcHeight) && (old.attempts || 0) === 0) {
        const h = await staggerAnchorHeight();
        if (h !== null) old.staggerBbcHeight = h;
      }
      continue;
    }
    // BR2-6: no silent skip here. Out-of-range amounts fall through to the manual_review
    // check below, so operators are alerted instead of the burn disappearing.

    // H-3 (BBC side) and L-6: never build a release the vault would refuse or that would
    // strand funds. Such burns are recorded for manual handling and never submitted.
    const bbcTo = String(args.bbcTo ?? '').toLowerCase();
    let manualReason = null;
    if (!/^0x[0-9a-f]{64}$/.test(bbcTo)) manualReason = 'bbcTo is not 32-byte hex';
    else if (bbcTo === VAULT_HEX) manualReason = 'bbcTo is the vault itself (vault.release refuses it)';
    else if (/^0x0{64}$/.test(bbcTo)) manualReason = 'bbcTo is the zero address';
    else if (typeof args.amount !== 'bigint' || args.amount <= 0n || args.amount > MAX_U128) {
      manualReason = 'amount is not a positive integer within u128';
    }
    if (manualReason) {
      console.error('!!! ALERT: release', String(args.burnNonce), 'marked manual_review:', manualReason, '- see docs/MANUAL-REVIEW.md');
      state.releases[key] = {
        burnNonce: String(args.burnNonce),
        burnId: expectedId,
        txHash: log.transactionHash ?? null,
        logIndex: log.logIndex ?? null,
        blockNumber: log.blockNumber != null ? Number(log.blockNumber) : null,
        bbcTo: args.bbcTo ?? null,
        amount: String(args.amount),
        payload: null,
        state: 'manual_review',
        manualReason,
        releaseTxids: [],
        receiptStatus: null,
        submitted: false,
        attempts: 0,
      };
      continue;
    }

    const staggerBbcHeight = await staggerAnchorHeight();

    const le16 = Buffer.from(args.amount.toString(16).padStart(32, '0'), 'hex').reverse().toString('hex');
    state.releases[key] = {
      burnNonce: String(args.burnNonce),
      burnId: expectedId,
      txHash: log.transactionHash ?? null,
      logIndex: log.logIndex ?? null,
      blockNumber: log.blockNumber != null ? Number(log.blockNumber) : null,
      bbcTo: args.bbcTo,
      amount: String(args.amount),
      payload: expectedId + args.bbcTo.slice(2) + le16,
      state: 'pending',
      releaseTxids: [],
      receiptStatus: null,
      submitted: false,
      attempts: 0,
      ...(staggerBbcHeight !== null ? { staggerBbcHeight } : {}),
    };
  }
  state.evmNext = finalizedHeight + 1;
  save();
}

// Round 5: BBC tip height when a burn is first seen as Base-finalized. Cached per pollBurns
// call. Returns null if the height cannot be read; the anchor is then set on a later poll or
// on the first submit pass, and the stagger is never allowed to block a release for good.
let staggerAnchorCache;
async function staggerAnchorHeight() {
  if (staggerAnchorCache !== undefined) return staggerAnchorCache;
  try {
    const info = await rpc('bbc_chainInfo');
    assertPinnedChain(info);
    staggerAnchorCache = Number.isSafeInteger(info.best_height) && info.best_height >= 0 ? info.best_height : null;
  } catch (e) {
    console.warn('release stagger: cannot read BBC height for the stagger anchor:', e.message);
    staggerAnchorCache = null;
  }
  return staggerAnchorCache;
}

// Normalise records written by older relayer versions (submitted: true/false).
function releaseState(r) {
  if (r.state) return r.state;
  // Old submitted: true only meant the signer exited 0, which included dry runs and
  // unconfirmed broadcasts. Treat it as sent with no txid so it is re-verified.
  return r.submitted ? 'sent' : 'pending';
}

function parseSignerOutput(out) {
  const s = String(out ?? '');
  const txid = /^txid ([0-9a-fA-F]{64})\s*$/m.exec(s)?.[1]?.toLowerCase() ?? null;
  const vu = /^valid_until (\d+)\s*$/m.exec(s)?.[1];
  const status = /^release_status (\w+)\s*$/m.exec(s)?.[1] ?? null;
  return { txid, validUntil: vu ? Number(vu) : null, status };
}

const RELEASED_TOPIC = Buffer.from('VaultReleased').toString('hex').padEnd(64, '0');

// CW-5: fallback log scan is bounded. Default 10,000 confirmed blocks.
const RELEASE_LOOKBACK = env.BBC_RELEASE_LOOKBACK_BLOCKS ? Number(env.BBC_RELEASE_LOOKBACK_BLOCKS) : 10_000;
if (!Number.isSafeInteger(RELEASE_LOOKBACK) || RELEASE_LOOKBACK < 1 || RELEASE_LOOKBACK > 100_000) {
  throw new Error('BBC_RELEASE_LOOKBACK_BLOCKS must be an integer from 1 to 100000');
}

// Find the height of a VaultReleased log for this burn in [from, to], or null.
async function findReleaseLog(want, from, to) {
  for (let hi = to; hi >= from;) {
    const lo = Math.max(from, hi - 999);
    let cursor;
    let pagesSeen = 0;
    do {
      if (++pagesSeen > 1000) throw new Error('bbc_getLogs: too many pages');
      const page = await rpc('bbc_getLogs', {
        from_height: lo,
        to_height: hi,
        contract: vaultAddr,
        topic: RELEASED_TOPIC,
        ...(cursor && { cursor }),
      });
      if (!page || !Array.isArray(page.items)) throw new Error('bbc_getLogs: malformed page');
      const missing = page.unavailable_blocks ?? page.unavailable_heights;
      if (missing !== undefined && (!Array.isArray(missing) || missing.length)) {
        throw new Error('node is missing logs (unavailable_blocks)');
      }
      for (const log of page.items) {
        if (strip0x(log.data).startsWith(want)) {
          const height = log.height;
          if (!Number.isSafeInteger(height) || height < lo || height > hi) {
            throw new Error('bbc_getLogs: release log has an invalid height');
          }
          return height;
        }
      }
      cursor = page.next_cursor;
    } while (cursor);
    hi = lo - 1;
  }
  return null;
}

async function releasedView(want) {
  const view = await rpc('bbc_call', {
    address: vaultAddr,
    entry: 'released',
    args: want,
    gas_limit: 1_000_000,
  });
  if (!view || view.ok !== true) {
    throw new Error('vault released view unavailable: ' + (view?.error ?? 'malformed response'));
  }
  const out = typeof view.output === 'string' ? strip0x(view.output) : '';
  if (out === '00') return false;
  if (out === '01') return true;
  const e = new Error('vault released view returned malformed output');
  e.malformedView = true;
  throw e;
}

// CW2-1: snapshot of the tip (height and block id) so a reorg or new block during the
// released check is detected instead of being mistaken for a deep release.
async function tipSnapshot() {
  const info = await rpc('bbc_chainInfo');
  assertPinnedChain(info);
  if (!Number.isSafeInteger(info.best_height) || info.best_height < 0) throw new Error('bbc_chainInfo: bad best_height');
  const id = typeof info.best_id === 'string' ? strip0x(info.best_id) : '';
  if (!/^[0-9a-f]{64}$/.test(id)) throw new Error('bbc_chainInfo: missing or malformed best_id');
  return { height: info.best_height, id };
}
const sameTip = (a, b) => a.height === b.height && a.id === b.id;

// True only if the burn was released at least minConfs deep. Uses the vault's released view;
// bbc_call reads the current tip, so a positive view is checked against the short unconfirmed
// tail to make sure the release itself is deep enough. Bounded logs are the fallback.
// CW2-1: the tip (height and block id) is recorded before the first view read and again after
// the tail scan and the final view read. A positive result that rests on "not in the tail"
// is accepted only if the tip did not change; if it changed, blocks added after the scanned
// tail are scanned and the answer is pending (false) unless that scan finds the log itself.
// A release log found in the scanned range decides by its own depth.
async function burnReleasedConfirmed(burnId, minConfs = 120) {
  const start = await tipSnapshot();
  const confs = Math.max(120, minConfs);
  const tip = start.height - confs + 1;
  if (tip < 0) return false;
  const want = strip0x(burnId);
  if (!/^[0-9a-f]{64}$/.test(want)) throw new Error('bad burn id');

  let view;
  let viewAvailable = true;
  try {
    view = await releasedView(want);
  } catch (e) {
    if (e?.malformedView) throw e;
    viewAvailable = false;
    console.warn('released view failed; using bounded log scan:', e.message);
  }
  if (viewAvailable) {
    if (!view) return false;
    // Read the tip again after the view so a release included between the two reads is
    // still inside the scanned tail.
    const after = await tipSnapshot();
    if (after.height < start.height) {
      console.warn('release ' + want + ': chain rolled back during release check; pending');
      return false;
    }
    const tailFrom = tip + 1;
    let tailTo = after.height;
    let scannedTip = after; // tip the located log's scan was made against
    if (tailTo - tailFrom + 1 > Math.max(RELEASE_LOOKBACK, confs)) {
      throw new Error('unconfirmed release window is too large');
    }
    let recent = tailTo >= tailFrom ? await findReleaseLog(want, tailFrom, tailTo) : null;
    if (recent === null) {
      // Not in the unconfirmed tail: the release is at or below tip, unless a reorg removed it.
      const again = await releasedView(want);
      const end = await tipSnapshot();
      if (!again) return false;
      if (sameTip(start, after) && sameTip(after, end)) return true;
      // CW2-1: the tip moved. Scan anything added after the tail on the latest tip.
      if (end.height > tailTo) {
        if (end.height - tailFrom + 1 > Math.max(RELEASE_LOOKBACK, confs)) {
          throw new Error('unconfirmed release window is too large');
        }
        recent = await findReleaseLog(want, tailTo + 1, end.height);
        tailTo = end.height;
        scannedTip = end;
      }
      if (recent === null) {
        console.warn('release ' + want + ': tip changed during release check; pending');
        return false;
      }
    }
    const latest = await tipSnapshot();
    // CW2-1: a tip change after the log was located can mean the log's block was replaced.
    if (!sameTip(latest, scannedTip)) {
      console.warn('release ' + want + ': tip changed after locating the release log; pending');
      return false;
    }
    if (latest.height < recent) return false;
    return latest.height - recent + 1 >= confs;
  }

  const from = Math.max(0, tip - RELEASE_LOOKBACK + 1);
  const found = await findReleaseLog(want, from, tip);
  if (found !== null) return found <= tip;
  if (from > 0) {
    console.warn('release ' + want + ': not found in the last ' + RELEASE_LOOKBACK + ' confirmed blocks');
  }
  return false;
}

// Check a sent release by its tracked txids. Returns the new state.
async function checkSentRelease(r) {
  const txids = r.releaseTxids || [];
  if (!txids.length) {
    // Legacy record or signer died before printing a txid: ask the chain whether the burn
    // was released; otherwise retry (the vault refuses a second release of the same burn).
    return (await burnReleasedConfirmed(r.burnId)) ? 'final_already_released' : 'failed_retryable';
  }
  let anyPending = false;
  let lastStatus = null;
  for (const txid of txids) {
    // CW-1: any error other than an explicit not-found throws; submit() keeps the record
    // `sent` and checks again on the next loop.
    const tx = await getTransactionOrNull(txid);
    if (!tx || tx.height === null || tx.height === undefined) {
      const info = await rpc('bbc_chainInfo');
      assertPinnedChain(info);
      if (r.validUntil != null && Number.isSafeInteger(info.best_height) && info.best_height > r.validUntil) {
        lastStatus = 'dropped';
        continue;
      }
      anyPending = true;
      continue;
    }
    if (!Number.isSafeInteger(tx.confirmations) || tx.confirmations < Math.max(120, BBC_MIN_CONFIRMATIONS)) {
      anyPending = true;
      continue;
    }
    const rcpt = await rpc('bbc_getReceipt', { txid });
    lastStatus = rcpt?.status ?? 'unknown';
    r.receiptStatus = lastStatus;
    r.includedHeight = tx.height;
    if (lastStatus === 'success') return 'confirmed';
  }
  if (anyPending) return 'sent';
  if (await burnReleasedConfirmed(r.burnId)) return 'final_already_released';
  r.receiptStatus = lastStatus ?? r.receiptStatus ?? null;
  return 'failed_retryable';
}

function setReleaseState(r, st) {
  r.state = st;
  r.submitted = DONE_STATES.has(st); // legacy field: true only when done
}

// H-1: a release is done only when the signer reports a confirmed success receipt or a
// confirmed VaultReleased for the burn. Pending txids are tracked and never re-sent while
// they can still be included.
async function submit() {
  if (!releasesEnabled()) return;
  for (const r of Object.values(state.releases)) {
    let st = releaseState(r);
    if (DONE_STATES.has(st) || st === 'manual_review') continue;
    if (!r.payload) continue;
    r.releaseTxids = r.releaseTxids || [];

    // Round 5: delay only this operator's first attempt for this burn.
    if (await staggerHolds(r, st)) continue;

    if (st === 'sent') {
      try {
        st = await checkSentRelease(r);
      } catch (e) {
        r.lastError = e.message;
        save();
        continue;
      }
      setReleaseState(r, st);
      save();
      if (st === 'sent' || DONE_STATES.has(st)) continue;
    }

    r.attempts = (r.attempts || 0) + 1;
    let out = '';
    let code = 0;
    let errOut = '';
    try {
      const res = await run(env.RELEASE_CMD, [r.payload], { timeout: 900_000 });
      out = res.stdout;
    } catch (e) {
      out = e.stdout ?? '';
      errOut = String(e.stderr ?? '');
      code = typeof e.code === 'number' ? e.code : -1;
      r.lastError = e.message;
    }
    const parsed = parseSignerOutput(out);
    // R3-S1: ignore tracking data when the signer says this invocation sent nothing.
    // Ambiguous broadcast failures do not carry these markers and remain tracked.
    const legacyUnsent = code === 5 && /^error: (?:released view is positive but no confirmed VaultReleased yet; not broadcasting, retry later|AlreadyExists but no confirmed VaultReleased for this burn; retry later)\s*$/m.test(errOut);
    const unsent = /^broadcast none\s*$/m.test(String(out)) || legacyUnsent;
    if (unsent) {
      parsed.txid = null;
      parsed.validUntil = null;
    }
    if (parsed.txid && !r.releaseTxids.includes(parsed.txid)) r.releaseTxids.push(parsed.txid);
    if (parsed.validUntil != null) r.validUntil = parsed.validUntil;

    if (code === 0) {
      if (parsed.status === 'already_released') {
        // R3-S2: verify at least 120 confirmations ourselves before finalizing.
        const done = await burnReleasedConfirmed(r.burnId).catch(() => false);
        setReleaseState(r, done ? 'final_already_released' : (parsed.txid ? 'sent' : 'pending'));
      } else if (parsed.txid) {
        // Exit 0 is only trusted after we verify the receipt ourselves.
        setReleaseState(r, 'sent');
        const v = await checkSentRelease(r).catch(() => 'sent');
        setReleaseState(r, v);
      } else {
        const done = await burnReleasedConfirmed(r.burnId).catch(() => false);
        setReleaseState(r, done ? 'final_already_released' : 'failed_retryable');
      }
      if (DONE_STATES.has(r.state)) r.lastError = null;
    } else if (code === 5) {
      // Pending: with a txid, a broadcast was attempted and is tracked. Without a txid,
      // nothing was sent: remain pending and retry on the normal 30 s loop.
      setReleaseState(r, parsed.txid ? 'sent' : 'pending');
      if (r.state === 'pending' && (await burnReleasedConfirmed(r.burnId).catch(() => false))) {
        setReleaseState(r, 'final_already_released');
      }
    } else if (parsed.txid && code === -1) {
      setReleaseState(r, 'sent'); // killed or timed out after signing: track the txid
    } else {
      // 10 dry run, 6 included-but-failed, 3 simulation refused, other errors.
      const done = code === 6 && (await burnReleasedConfirmed(r.burnId).catch(() => false));
      setReleaseState(r, done ? 'final_already_released' : 'failed_retryable');
    }
    save();
    if (!DONE_STATES.has(r.state)) console.error('release', r.burnNonce, r.state, r.lastError ?? '');
  }
}

// Round 5: true while this operator must keep waiting before its first release attempt.
// The stagger never applies once an attempt was made (attempts > 0), a txid is tracked, or
// the record is `sent`, so retries are never delayed. If the BBC height cannot be read, or
// the chain is more than STAGGER_MAX_ROLLBACK blocks below the anchor (a deep reorg or a
// replaced node), the operator proceeds instead of waiting.
const STAGGER_MAX_ROLLBACK = 120;
async function staggerHolds(r, st) {
  const wait = OPERATOR_INDEX * STAGGER_BLOCKS;
  if (wait === 0) return false;
  if ((r.attempts || 0) > 0 || r.releaseTxids.length > 0 || st === 'sent') return false;
  let best;
  try {
    const info = await rpc('bbc_chainInfo');
    assertPinnedChain(info);
    if (!Number.isSafeInteger(info.best_height) || info.best_height < 0) throw new Error('bad best_height');
    best = info.best_height;
  } catch (e) {
    console.warn('release', r.burnNonce, 'stagger: cannot read BBC height; not delaying:', e.message);
    return false;
  }
  if (!Number.isSafeInteger(r.staggerBbcHeight) || r.staggerBbcHeight < 0) {
    r.staggerBbcHeight = best;
    save();
  }
  if (best < r.staggerBbcHeight - STAGGER_MAX_ROLLBACK) {
    console.warn('release', r.burnNonce, 'stagger: BBC height far below the anchor; not delaying');
    return false;
  }
  if (best >= r.staggerBbcHeight + wait) return false;
  return true;
}

// CW-3: unresolved manual_review burns hold user funds until two operators resolve them.
function manualReviewStatus() {
  const count = Object.values(state.releases).filter((r) => releaseState(r) === 'manual_review').length;
  return { count, alert: count > 0 };
}

function alertManualReview() {
  const m = manualReviewStatus();
  if (m.alert) {
    console.error(
      `!!! ALERT: ${m.count} release(s) in manual_review require 2-of-3 operator action. See docs/MANUAL-REVIEW.md !!!`,
    );
  }
  return m;
}

async function submitClaims(client = evm, wallet = evmWallet) {
  if (env.SUBMIT_CLAIMS !== '1') return;
  const peerUrls = (env.PEER_URLS || '').split(',').map((u) => u.trim()).filter(Boolean);
  const dryRun = env.DRY_RUN !== '0';
  const maxGasWei = BigInt(env.MAX_GAS_WEI || '5000000000000000');

  for (const claim of Object.values(state.claims)) {
    const sub = state.submissions[claim.claimId];
    if (sub?.status === 'confirmed' || sub?.status === 'already_claimed') continue;

    const windDown = await readWindDown();
    if (!allowedByWindDown(windDown, claim.lockNonce)) {
      console.error('refusing to submit claim ' + claim.claimId + ': wind-down cutoff');
      continue;
    }

    const sigs = [claim.signature];
    for (const url of peerUrls) {
      try {
        const r = await fetch(url.replace(/\/$/, '') + '/claims/' + claim.to, {
          signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
        });
        if (!r.ok) continue;
        const list = await readJsonBounded(r, PEER_MAX_BYTES);
        const match = Array.isArray(list)
          ? list.find((c) => c.claimId === claim.claimId && c.signature)
          : null;
        if (match) sigs.push(match.signature);
      } catch {
        // Peer unavailable; continue with remaining peers.
      }
    }

    try {
      const res = await submitClaimTx({
        publicClient: client,
        walletClient: wallet,
        submitterAddress: account.address,
        tokenAddress: TOKEN_ADDR,
        evmChainId: EVM_CHAIN_ID,
        bbcChainId: BBC_CHAIN_ID,
        bbcVault: VAULT_HEX,
        claim,
        signatures: sigs,
        pending: sub,
        maxGasWei,
        dryRun,
        persist: async (rec) => {
          if (rec === null) delete state.submissions[claim.claimId];
          else state.submissions[claim.claimId] = rec;
          save();
        },
      });
      if (res.status === 'reverted') delete state.submissions[claim.claimId];
      else state.submissions[claim.claimId] = { ...state.submissions[claim.claimId], ...res };
      save();
    } catch (e) {
      console.error('submitClaim', claim.claimId, e.message);
    }
  }
}

export { poll, pollBurns, submit, submitClaims, sign, state, burnReleasedConfirmed, manualReviewStatus, alertManualReview };

// Legacy relayer endpoints: /status is same-origin only. /claims may be read cross-origin
// only by these exact origins. Never send wildcard CORS or allow credentials.
const LEGACY_CORS_ORIGINS = new Set(['https://bridge.blazarforce.net', 'https://nft.blazarforce.net']);
const LEGACY_DEV_CORS = env.RELAYER_DEV_CORS === '1' && EVM_CHAIN_ID !== 8453 && BBC_CHAIN_ID !== 3149922305;

export function legacyCorsHeaders(urlPath, origin, devCors = LEGACY_DEV_CORS) {
  const headers = { 'content-type': 'application/json', vary: 'Origin' };
  if (!urlPath.startsWith('/claims/') || typeof origin !== 'string') return headers;
  let allowed = LEGACY_CORS_ORIGINS.has(origin);
  if (!allowed && devCors) {
    const m = /^http:\/\/(?:localhost|127\.0\.0\.1)(?::([1-9][0-9]{0,4}))?$/.exec(origin);
    allowed = Boolean(m && (!m[1] || Number(m[1]) <= 65535));
  }
  if (allowed) headers['access-control-allow-origin'] = origin;
  return headers;
}

const isMain = process.argv[1] && import.meta.url === (await import('node:url')).pathToFileURL(process.argv[1]).href;
if (isMain) {
  // L-5: Cache static assets in memory at startup.
  const cachedHtml = fs.readFileSync(new URL('../web/index.html', import.meta.url));
  const cachedEthers = fs.readFileSync(new URL('./node_modules/ethers/dist/ethers.umd.min.js', import.meta.url));

  http.createServer((req, res) => {
    res.setHeader('x-frame-options', 'DENY');
    res.setHeader('x-content-type-options', 'nosniff');
    const urlPath = (req.url || '/').split('?')[0];
    if (req.method !== 'GET') {
      res.writeHead(405, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: 'method not allowed' }));
    }
    if (urlPath === '/ethers.js') {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
      return res.end(cachedEthers);
    }
    if (urlPath === '/' || urlPath === '/index.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(cachedHtml);
    }
    if (urlPath === '/wind-down') {
      void (async () => {
      try {
        const info = await rpc('bbc_chainInfo');
        assertPinnedChain(info);
        const view = await rpc('bbc_call', { address: vaultAddr, entry: 'wind_down', args: '', gas_limit: 1_000_000 });
        if (!view || view.ok !== true) throw new Error('vault wind_down view unavailable');
        const d = decodeWindDownStatus(view.output);
        const rec = info.finality?.recommended_confirmations;
        if (!Number.isSafeInteger(rec) || rec <= 0 || !Number.isSafeInteger(info.best_height)) throw new Error('BBC finality information unavailable');
        const required = Math.max(120, BBC_MIN_CONFIRMATIONS, rec);
        const confirmations = d.active ? info.best_height - Number(d.cutoffHeight) + 1 : 0;
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({
          vault: vaultAddr,
          active: d.active,
          cutoffNonce: d.cutoffNonce.toString(),
          cutoffHeight: d.cutoffHeight.toString(),
          confirmations,
          requiredConfirmations: required,
          finalized: d.active && confirmations >= required && info.finality?.reorg_guard_enforced === true,
        }));
      } catch (e) {
        res.writeHead(503, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: e.message }));
      }
      })();
      return;
    }
    if (urlPath === '/status') {
      const allReleases = Object.values(state.releases);
      res.writeHead(200, legacyCorsHeaders(urlPath, req.headers.origin));
      return res.end(JSON.stringify({
        token: TOKEN_ADDR,
        vault: vaultAddr,
        vaultHex: VAULT_HEX,
        chainId: EVM_CHAIN_ID,
        bbcChainId: BBC_CHAIN_ID,
        scannedBbc: state.next,
        scannedEvm: state.evmNext,
        totalReleases: allReleases.length,
        recentReleases: allReleases.slice(-50).map((r) => ({
          ...r,
          state: releaseState(r),
          releaseTxids: r.releaseTxids ?? [],
          receiptStatus: r.receiptStatus ?? null,
        })),
        manualReview: manualReviewStatus(),
        releaseStateCounts: allReleases.reduce((acc, r) => {
          const st = releaseState(r);
          acc[st] = (acc[st] ?? 0) + 1;
          return acc;
        }, {}),
        // Lock txids (BBC) behind each signed claim, keyed by (bbcTxId, bbcEventIndex).
        totalClaims: Object.keys(state.claims).length,
        recentLocks: Object.values(state.claims).slice(-50).map((c) => ({
          claimId: c.claimId,
          lockTxid: c.bbcTxId,
          bbcEventIndex: c.bbcEventIndex,
          lockNonce: c.lockNonce,
          height: c.height ?? null,
        })),
      }));
    }
    if (urlPath.startsWith('/claims/')) {
      const who = urlPath.slice('/claims/'.length).toLowerCase();
      if (!/^0x[0-9a-f]{40}$/.test(who)) {
        res.writeHead(400, legacyCorsHeaders(urlPath, req.headers.origin));
        return res.end(JSON.stringify({ error: 'invalid evm address' }));
      }
      const claims = Object.values(state.claims).filter((c) => c.to.toLowerCase() === who);
      if (!claims.length) {
        res.writeHead(200, legacyCorsHeaders(urlPath, req.headers.origin));
        return res.end(JSON.stringify([]));
      }
      readWindDown().then((windDown) => {
        res.writeHead(200, legacyCorsHeaders(urlPath, req.headers.origin));
        res.end(JSON.stringify(claims.filter((c) => allowedByWindDown(windDown, c.lockNonce))));
      }).catch((e) => {
        console.error(e.message);
        res.writeHead(503, legacyCorsHeaders(urlPath, req.headers.origin));
        res.end(JSON.stringify({ error: 'cannot read vault wind_down view; claims withheld' }));
      });
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  }).listen(Number(env.PORT || 8787), env.HOST || '127.0.0.1');
  console.log(releaseGateMessage());

  for (;;) {
    for (const job of [poll, pollBurns, submit, submitClaims]) {
      await job().catch((e) => console.error(job.name, e.message));
    }
    alertManualReview();
    await new Promise((r) => setTimeout(r, 30_000));
  }
}
