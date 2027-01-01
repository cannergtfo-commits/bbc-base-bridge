#!/usr/bin/env node
// Submit a 2-of-3 WrappedBBC claim on Base Sepolia using signatures served by the relayers.
// Does not hold or read operator keys. The submitter is the deployer keystore (anyone may submit;
// the recipient is fixed inside the signed claim).
//
// Usage:
//   node e2e/submit-claim.mjs --recipient 0x... [--relayers http://127.0.0.1:8787,http://127.0.0.1:8788,http://127.0.0.1:8789] [--broadcast]
//
// Without --broadcast, verifies the collected signatures and prints the claim, and sends nothing.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { assertE2eConditions, checkRegtestDeployment, readE2eKeystore } from './common.mjs';

assertE2eConditions();

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.join(here, '../relayer/package.json'));
const { JsonRpcProvider, Wallet, Contract, verifyTypedData, getAddress } = require('ethers');

function arg(name, fallback) {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 ? process.argv[i + 1] : fallback;
}
const broadcast = process.argv.includes('--broadcast');
const recipient = getAddress(arg('recipient'));
const relayers = arg('relayers', process.env.RELAYER_URLS || 'http://127.0.0.1:8787,http://127.0.0.1:8788,http://127.0.0.1:8789').split(',').map((s) => s.trim()).filter(Boolean);
const rpc = process.env.BASE_SEPOLIA_RPC || 'https://sepolia.base.org';
const deploy = JSON.parse(fs.readFileSync(path.join(here, 'sepolia-deploy.json'), 'utf8'));
if (deploy.evm_chain_id !== 84532) throw new Error('sepolia-deploy.json is not Base Sepolia');

const collected = [];
for (const base of relayers) {
  const res = await fetch(base.replace(/\/$/, '') + '/claims/' + recipient.toLowerCase());
  if (!res.ok) { console.error('relayer', base, 'HTTP', res.status); continue; }
  const body = await res.json();
  for (const c of body) collected.push({ ...c, source: base });
}
if (collected.length === 0) throw new Error('no claims served for ' + recipient);

const groups = new Map();
for (const c of collected) {
  if (!groups.has(c.claimId)) groups.set(c.claimId, []);
  groups.get(c.claimId).push(c);
}
const wanted = arg('claim-id');
const claimId = wanted || [...groups.keys()][0];
const group = groups.get(claimId);
if (!group) throw new Error('claim id not found: ' + claimId);
const base = group[0];
for (const c of group) {
  for (const k of ['bbcTxId', 'bbcEventIndex', 'lockNonce', 'to', 'amount', 'bbcChainId']) {
    if (String(c[k]).toLowerCase() !== String(base[k]).toLowerCase()) throw new Error('relayers disagree on ' + k);
  }
}

const domain = { name: 'WrappedBBC', version: '1', chainId: 84532, verifyingContract: getAddress(deploy.token) };
const types = { Claim: [
  { name: 'bbcChainId', type: 'uint32' },
  { name: 'bbcVault', type: 'bytes32' },
  { name: 'bbcTxId', type: 'bytes32' },
  { name: 'bbcEventIndex', type: 'uint32' },
  { name: 'lockNonce', type: 'uint64' },
  { name: 'to', type: 'address' },
  { name: 'amount', type: 'uint256' },
]};
const vault = deploy.vault_hex.startsWith('0x') ? deploy.vault_hex : '0x' + deploy.vault_hex;
const message = {
  bbcChainId: Number(base.bbcChainId),
  bbcVault: vault,
  bbcTxId: base.bbcTxId,
  bbcEventIndex: Number(base.bbcEventIndex),
  lockNonce: BigInt(base.lockNonce),
  to: getAddress(base.to),
  amount: BigInt(base.amount),
};
if (message.bbcChainId !== 3149922307) throw new Error('claim bbcChainId is not regtest 3149922307');

const operators = new Set(deploy.operators_evm.map((a) => a.toLowerCase()));
const bySigner = new Map();
for (const c of group) {
  const signer = getAddress(verifyTypedData(domain, types, message, c.signature));
  if (!operators.has(signer.toLowerCase())) throw new Error('signature from non-operator ' + signer);
  if (!bySigner.has(signer.toLowerCase())) bySigner.set(signer.toLowerCase(), { signer, signature: c.signature });
}
const ordered = [...bySigner.values()].sort((a, b) => (BigInt(a.signer) < BigInt(b.signer) ? -1 : 1));
if (ordered.length < 2) throw new Error('need 2 distinct operator signatures, have ' + ordered.length);
const sigs = ordered.slice(0, 2).map((s) => s.signature);

console.log(JSON.stringify({
  claimId,
  bbcTxId: message.bbcTxId,
  bbcEventIndex: message.bbcEventIndex,
  lockNonce: message.lockNonce.toString(),
  to: message.to,
  amount: message.amount.toString(),
  signers: ordered.slice(0, 2).map((s) => s.signer),
}, null, 2));

if (!broadcast) { console.log('dry run; pass --broadcast to submit'); process.exit(0); }

if (!process.env.DEPLOYER_KEYSTORE || !process.env.DEPLOYER_PASSWORD_FILE) throw new Error('DEPLOYER_KEYSTORE and DEPLOYER_PASSWORD_FILE are required');
const ks = process.env.DEPLOYER_KEYSTORE;
const { json: keystoreJson, password: pw } = readE2eKeystore(ks, process.env.DEPLOYER_PASSWORD_FILE);
const provider = new JsonRpcProvider(rpc, 84532);
if ((await provider.getNetwork()).chainId !== 84532n) throw new Error('RPC is not Base Sepolia');
const wallet = (await Wallet.fromEncryptedJson(keystoreJson, pw)).connect(provider);
const abi = [
  'function claim(bytes32 bbcTxId,uint32 bbcEventIndex,uint64 lockNonce,address to,uint256 amount,bytes[] sigs)',
  'function balanceOf(address) view returns (uint256)',
  'function isClaimed(bytes32,uint32) view returns (bool)',
  'function bbcChainId() view returns (uint32)',
  'function bbcVault() view returns (bytes32)',
];
const token = new Contract(deploy.token, abi, wallet);
await checkRegtestDeployment({ deploy, provider, token });
const before = await token.balanceOf(message.to);
const tx = await token.claim(message.bbcTxId, message.bbcEventIndex, message.lockNonce, message.to, message.amount, sigs);
const rc = await tx.wait();
const after = await token.balanceOf(message.to);
console.log(JSON.stringify({
  tx: rc.hash,
  block: rc.blockNumber,
  status: rc.status,
  balanceBefore: before.toString(),
  balanceAfter: after.toString(),
  claimed: await token.isClaimed(message.bbcTxId, message.bbcEventIndex),
  basescan: 'https://sepolia.basescan.org/tx/' + rc.hash,
}, null, 2));
