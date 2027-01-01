#!/usr/bin/env node
// Read-only solvency monitor (review M-2, CW-4): checks wBBC totalSupply on finalized Base is
// not greater than the BBC held by the bridge vault. Never signs or sends anything.
//
// Env: BBC_RPC (default http://127.0.0.1:8645/rpc), VAULT (bech32m vault address),
//      EVM_RPC (Base RPC), EVM_CHAIN_ID (required, e.g. 84532), TOKEN (WrappedBBC address),
//      BBC_CHAIN_ID (default 3149922305), BBC_GENESIS_ID (default mainnet genesis;
//      required for any other BBC chain id).
// The vault code hash must equal the entry for (BBC_CHAIN_ID, EVM_CHAIN_ID) in
// scripts/expected/vault-pins.json (INT2-2).
// Exit codes: 0 solvent, 1 insolvent (totalSupply > vault balance), 2 error/misconfiguration.
import fs from 'node:fs';
import { decodeBbcAddress } from '../relayer/bech32m.mjs';
import { pinnedVaultCodeHash } from './vault-pin.mjs';

const env = process.env;
const BBC_RPC = env.BBC_RPC || 'http://127.0.0.1:8645/rpc';
const MAINNET_CHAIN_ID = 3149922305;
const MAINNET_GENESIS = '738bb68601a098ef8b43da612ea0ffd414ddccbb2d5372c822780c050f2991bd';
const TIMEOUT_MS = Number(env.RPC_TIMEOUT_MS || 15_000);
const strip0x = (s) => String(s ?? '').replace(/^0x/i, '').toLowerCase();

async function post(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
  const text = await res.text();
  if (text.length > 4 * 1024 * 1024) throw new Error('response too large');
  const j = JSON.parse(text);
  if (j.error) throw new Error(j.error.message || 'rpc error');
  return j.result;
}
const bbc = (method, params = {}) => post(BBC_RPC, { jsonrpc: '2.0', id: 1, method, params });
const evm = (method, params = []) => post(env.EVM_RPC, { jsonrpc: '2.0', id: 1, method, params });

function decimalEnv(name, fallback) {
  const raw = env[name] || fallback;
  if (raw === undefined || raw === '') throw new Error('missing env ' + name);
  if (!/^[0-9]+$/.test(raw)) throw new Error('bad ' + name);
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error('bad ' + name);
  return n;
}

async function main() {
  for (const k of ['VAULT', 'EVM_RPC', 'EVM_CHAIN_ID', 'TOKEN']) if (!env[k]) throw new Error('missing env ' + k);
  if (!/^0x[0-9a-fA-F]{40}$/.test(env.TOKEN)) throw new Error('TOKEN must be a 0x EVM address');

  const chainId = decimalEnv('BBC_CHAIN_ID', String(MAINNET_CHAIN_ID));
  const genesis = strip0x(env.BBC_GENESIS_ID ? env.BBC_GENESIS_ID.trim() : (chainId === MAINNET_CHAIN_ID ? MAINNET_GENESIS : ''));
  if (!/^[0-9a-f]{64}$/.test(genesis)) {
    throw new Error('BBC_GENESIS_ID must be 64 hex chars (required when BBC_CHAIN_ID is not mainnet)');
  }
  const evmChainId = decimalEnv('EVM_CHAIN_ID');

  const expectedHrp = new Map([
    [MAINNET_CHAIN_ID, 'bbc'],
    [3149922306, 'tbbc'],
    [3149922307, 'rbbc'],
  ]).get(chainId);
  if (!expectedHrp) throw new Error('unsupported BBC_CHAIN_ID ' + chainId);
  const vault = env.VAULT.trim().toLowerCase();
  const decoded = decodeBbcAddress(vault); // validates bech32m
  if (decoded.hrp !== expectedHrp) {
    throw new Error(`VAULT prefix ${decoded.hrp} does not match BBC_CHAIN_ID ${chainId} (expected ${expectedHrp})`);
  }
  if (env.VAULT_HEX && env.VAULT_HEX.toLowerCase() !== decoded.hex) {
    throw new Error('VAULT bech32m payload does not match VAULT_HEX');
  }
  const pinnedCodeHash = pinnedVaultCodeHash(chainId, genesis, evmChainId);

  const actualEvmChain = await evm('eth_chainId');
  if (typeof actualEvmChain !== 'string' || !/^0x[0-9a-fA-F]+$/.test(actualEvmChain)
      || BigInt(actualEvmChain) !== BigInt(evmChainId)) {
    throw new Error('EVM_RPC chain id mismatch: expected ' + evmChainId);
  }

  const info = await bbc('bbc_chainInfo');
  if (!info || info.chain_id === undefined || info.chain_id === null
      || !Number.isSafeInteger(Number(info.chain_id)) || Number(info.chain_id) !== chainId) {
    throw new Error('BBC_RPC chain_id mismatch');
  }
  if (typeof info.genesis_id !== 'string' || strip0x(info.genesis_id) !== genesis) {
    throw new Error('BBC_RPC genesis_id mismatch (or missing): expected pinned BBC_GENESIS_ID');
  }

  const acct = await bbc('bbc_getAccount', { address: vault });
  if (!acct || typeof acct.code_hash !== 'string' || strip0x(acct.code_hash) !== pinnedCodeHash) {
    throw new Error('VAULT code_hash mismatch: expected pinned ' + pinnedCodeHash);
  }
  if (typeof acct.balance !== 'string' || !/^[0-9]+$/.test(acct.balance)) {
    throw new Error('bbc_getAccount: bad vault balance');
  }
  const vaultBalance = BigInt(acct.balance);

  const supplyHex = await evm('eth_call', [{ to: env.TOKEN, data: '0x18160ddd' }, 'finalized']);
  if (typeof supplyHex !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(supplyHex)) {
    throw new Error('eth_call totalSupply: malformed response');
  }
  const totalSupply = BigInt(supplyHex);

  const out = {
    checkedAt: new Date().toISOString(),
    bbcChainId: chainId,
    bbcBestHeight: info.best_height,
    vaultCodeHash: pinnedCodeHash,
    evmChainId,
    evmBlockTag: 'finalized',
    vaultBalance: vaultBalance.toString(),
    wbbcTotalSupply: totalSupply.toString(),
    solvent: totalSupply <= vaultBalance,
  };
  console.log(JSON.stringify(out));
  if (!out.solvent) {
    console.error('ALERT: wBBC totalSupply exceeds the BBC vault balance');
    process.exit(1);
  }
}

main().catch((e) => {
  console.error('solvency check error:', e.message);
  process.exit(2);
});
