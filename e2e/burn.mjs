#!/usr/bin/env node
// Burn wrapped BBC on Base Sepolia back to a BBC address. The holder keystore signs the burn.
// Default holder is the deployer keystore, which is also the default claim recipient for this e2e.
//
// Usage:
//   node e2e/burn.mjs --bbc-to 0x<32-byte bbc address> --amount <wei> [--broadcast]
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { assertE2eConditions, checkRegtestDeployment, readE2eKeystore } from './common.mjs';

assertE2eConditions();

const here = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.join(here, '../relayer/package.json'));
const { JsonRpcProvider, Wallet, Contract } = require('ethers');

function arg(name, fallback) {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 ? process.argv[i + 1] : fallback;
}
const broadcast = process.argv.includes('--broadcast');
let bbcTo = arg('bbc-to');
if (!bbcTo) throw new Error('--bbc-to 0x<32 bytes> required');
if (!bbcTo.startsWith('0x')) bbcTo = '0x' + bbcTo;
if (!/^0x[0-9a-fA-F]{64}$/.test(bbcTo)) throw new Error('bbc-to must be 32 bytes hex');
const amountArg = arg('amount');
if (typeof amountArg !== 'string' || !/^[1-9][0-9]*$/.test(amountArg)) throw new Error('--amount must be a positive decimal integer');
const amount = BigInt(amountArg);
if (amount > (1n << 128n) - 1n) throw new Error('--amount exceeds the BBC vault amount encoding (uint128)');
const deploy = JSON.parse(fs.readFileSync(path.join(here, 'sepolia-deploy.json'), 'utf8'));
const vault = (deploy.vault_hex.startsWith('0x') ? deploy.vault_hex : '0x' + deploy.vault_hex).toLowerCase();
if (bbcTo.toLowerCase() === vault) throw new Error('bbc-to must not be the vault');
if (/^0x0{64}$/.test(bbcTo)) throw new Error('bbc-to must not be zero');

const rpc = process.env.BASE_SEPOLIA_RPC || 'https://sepolia.base.org';
const provider = new JsonRpcProvider(rpc, 84532);
const abi = [
  'function burnToBBC(bytes32 bbcTo,uint256 amount)',
  'function balanceOf(address) view returns (uint256)',
  'function burnNonce() view returns (uint256)',
  'function bbcChainId() view returns (uint32)',
  'function bbcVault() view returns (bytes32)',
  'event Burned(uint256 indexed burnNonce, bytes32 indexed burnId, address indexed from, bytes32 bbcTo, uint256 amount)',
];
const token = new Contract(deploy.token, abi, provider);
await checkRegtestDeployment({ deploy, provider, token });
console.log(JSON.stringify({ token: deploy.token, bbcTo, amount: amount.toString(), burnNonce: (await token.burnNonce()).toString() }, null, 2));
if (!broadcast) { console.log('dry run; pass --broadcast to burn'); process.exit(0); }

let ks, passwordFile;
if (process.env.HOLDER_KEYSTORE || process.env.HOLDER_PASSWORD_FILE) {
  ks = process.env.HOLDER_KEYSTORE;
  passwordFile = process.env.HOLDER_PASSWORD_FILE;
  if (!ks || !passwordFile) throw new Error('HOLDER_KEYSTORE and HOLDER_PASSWORD_FILE must be set together');
} else {
  if (!process.env.DEPLOYER_KEYSTORE || !process.env.DEPLOYER_PASSWORD_FILE) throw new Error('DEPLOYER_KEYSTORE and DEPLOYER_PASSWORD_FILE are required');
  ks = process.env.DEPLOYER_KEYSTORE;
  passwordFile = process.env.DEPLOYER_PASSWORD_FILE;
}
const { json: keystoreJson, password: pw } = readE2eKeystore(ks, passwordFile);
const wallet = (await Wallet.fromEncryptedJson(keystoreJson, pw)).connect(provider);
const before = await token.balanceOf(wallet.address);
const tx = await token.connect(wallet).burnToBBC(bbcTo, amount);
const rc = await tx.wait();
const burned = rc.logs.map((l) => { try { return token.interface.parseLog(l); } catch { return null; } }).find((e) => e && e.name === 'Burned');
console.log(JSON.stringify({
  tx: rc.hash,
  block: rc.blockNumber,
  from: wallet.address,
  balanceBefore: before.toString(),
  balanceAfter: (await token.balanceOf(wallet.address)).toString(),
  burnNonce: burned ? burned.args.burnNonce.toString() : null,
  burnId: burned ? burned.args.burnId : null,
  basescan: 'https://sepolia.basescan.org/tx/' + rc.hash,
}, null, 2));
