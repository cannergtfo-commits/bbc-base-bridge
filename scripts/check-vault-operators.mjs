#!/usr/bin/env node
// R5-7: check VAULT_OPERATORS against the operators compiled into the pinned vault wasm and
// against the reviewed deployment record. Offline and read-only. No operators() view is added.
//
//   node scripts/check-vault-operators.mjs --wasm <vault.wasm> --record <deployment.json>
//        [--operators <a,b,c>] [--pins <scripts/expected/vault-pins.json>] [--network <name>]
//
// VAULT_OPERATORS defaults to the environment variable of that name.
// Deployment record fields used: vault_sha256, vault_code_hash, operator_bbc (3 addresses,
// bech32m or 0x hex, in compiled order), bbc_chain_id (required for bech32m addresses unless supplied by --pins).
// The wasm sha256 must equal the record and, when a pins file entry is selected, that pin.
// The three operator payloads must appear exactly once each, as three consecutive 32-byte
// values, in the compiled order. Exit 0 on success, 2 on any mismatch.
import fs from 'node:fs';
import crypto from 'node:crypto';
import { decodeBbcAddress } from '../relayer/bech32m.mjs';

function fail(msg) {
  console.error('vault operator check FAILED: ' + msg);
  process.exit(2);
}
function arg(name) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : undefined;
}
const strip = (s) => String(s ?? '').trim().toLowerCase().replace(/^0x/, '');

// R6-4: bech32m addresses must use the prefix of the chain in the deployment record.
const HRP_BY_CHAIN = new Map([
  ['3149922305', 'bbc'],
  ['3149922306', 'tbbc'],
  ['3149922307', 'rbbc'],
]);
let expectedHrp;

function payload(addr, label) {
  const a = String(addr ?? '').trim();
  if (/^(0x)?[0-9a-fA-F]{64}$/.test(a)) return strip(a);
  let decoded;
  try {
    decoded = decodeBbcAddress(a.toLowerCase());
  } catch {
    fail(label + ' is not a BBC address: ' + a);
  }
  if (!expectedHrp) fail(label + ': deployment record needs bbc_chain_id to check the address prefix');
  if (decoded.hrp !== expectedHrp) {
    fail(label + ' has address prefix ' + decoded.hrp + ', expected ' + expectedHrp + ' for the BBC chain');
  }
  return strip(decoded.hex);
}

const wasmPath = arg('--wasm');
const recordPath = arg('--record');
if (!wasmPath || !recordPath) fail('usage: --wasm <vault.wasm> --record <deployment.json> [--operators a,b,c]');
const operatorsRaw = arg('--operators') ?? process.env.VAULT_OPERATORS;
if (!operatorsRaw) fail('VAULT_OPERATORS is not set');

const wasm = fs.readFileSync(wasmPath);
const sha = crypto.createHash('sha256').update(wasm).digest('hex');
const codeHash = crypto.createHash('sha3-256')
  .update(Buffer.concat([Buffer.from([20]), Buffer.from('BBC/v1/contract-code'), wasm]))
  .digest('hex');

const record = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
if (strip(record.vault_sha256) !== sha) fail('wasm sha256 ' + sha + ' does not match deployment record ' + strip(record.vault_sha256));
if (record.vault_code_hash && strip(record.vault_code_hash) !== codeHash) fail('wasm code hash does not match deployment record');
if (!Array.isArray(record.operator_bbc) || record.operator_bbc.length !== 3) fail('deployment record needs operator_bbc with 3 addresses');

const pinsPath = arg('--pins');
if (pinsPath) {
  const pins = JSON.parse(fs.readFileSync(pinsPath, 'utf8'));
  const name = arg('--network');
  const entry = (pins.networks || []).find((n) => n.name === name);
  if (!entry) fail('pins file has no network named ' + name);
  if (!entry.vault_sha256 || entry.vault_sha256 === 'PENDING') fail('pins file entry ' + name + ' has no vault sha256 yet');
  if (strip(entry.vault_sha256) !== sha) fail('wasm sha256 does not match pins file entry ' + name);
  if (entry.vault_code_hash && strip(entry.vault_code_hash) !== codeHash) fail('wasm code hash does not match pins file entry ' + name);
}

const chains = [];
if (Object.hasOwn(record, 'bbc_chain_id')) chains.push(['deployment record', record.bbc_chain_id]);
if (pinsPath) {
  const entry = JSON.parse(fs.readFileSync(pinsPath, 'utf8')).networks.find((n) => n.name === arg('--network'));
  chains.push(['pins file entry', entry.bbc_chain_id]);
}
for (const [source, chain] of chains) {
  const id = String(chain);
  if (!HRP_BY_CHAIN.has(id)) fail(source + ' has an unsupported or missing bbc_chain_id: ' + id);
}
if (new Set(chains.map(([, c]) => String(c))).size > 1) {
  fail('bbc_chain_id differs between the deployment record and the pins file entry');
}
if (chains.length) expectedHrp = HRP_BY_CHAIN.get(String(chains[0][1]));
if (expectedHrp && record.vault_bech32m !== undefined) {
  let vault;
  try {
    vault = decodeBbcAddress(String(record.vault_bech32m));
  } catch {
    fail('record vault_bech32m is not a BBC address');
  }
  if (vault.hrp !== expectedHrp) {
    fail('record vault_bech32m has address prefix ' + vault.hrp + ', expected ' + expectedHrp);
  }
}

const configured = operatorsRaw.split(',').map((a, i) => payload(a, 'VAULT_OPERATORS[' + i + ']'));
if (configured.length !== 3) fail('VAULT_OPERATORS must list 3 addresses');
if (new Set(configured).size !== 3) fail('VAULT_OPERATORS addresses must be distinct');
const recorded = record.operator_bbc.map((a, i) => payload(a, 'record operator_bbc[' + i + ']'));

function occurrences(hex) {
  const needle = Buffer.from(hex, 'hex');
  const at = [];
  for (let i = wasm.indexOf(needle); i !== -1; i = wasm.indexOf(needle, i + 1)) at.push(i);
  return at;
}
const found = recorded.map(occurrences);
found.forEach((at, i) => {
  if (at.length !== 1) fail('record operator ' + i + ' appears ' + at.length + ' times in the wasm (expected exactly once)');
});
if (!(found[1][0] === found[0][0] + 32 && found[2][0] === found[0][0] + 64)) {
  fail('record operators are not stored as three consecutive 32-byte values in compiled order');
}
for (let i = 0; i < 3; i++) {
  if (configured[i] !== recorded[i]) {
    fail('VAULT_OPERATORS[' + i + '] does not match the operator compiled at position ' + i + ' in the pinned vault');
  }
}
console.log(JSON.stringify({
  ok: true,
  vaultSha256: sha,
  vaultCodeHash: codeHash,
  compiledOperatorsOffset: found[0][0],
  operators: recorded,
}));
