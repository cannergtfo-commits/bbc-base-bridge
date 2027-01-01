// CW-3: read-only manual burn verification helper.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseAbi, encodeAbiParameters, encodeEventTopics, keccak256, toFunctionSelector } from 'viem';
import { encodeBbcAddress } from './bech32m.mjs';
import { privateKeyToAccount } from 'viem/accounts';
import { getAddress } from 'viem';

const script = fileURLToPath(new URL('../scripts/verify-manual-burn.mjs', import.meta.url));
const pin = fs.readFileSync(new URL('../scripts/expected/vault.txt', import.meta.url), 'utf8')
  .match(/^code_hash ([0-9a-f]{64})$/m)[1];
const GENESIS = '738bb68601a098ef8b43da612ea0ffd414ddccbb2d5372c822780c050f2991bd';
const VHEX = '0x' + 'ab'.repeat(32);
const VAULT = encodeBbcAddress('bbc', VHEX);
const TOKEN = '0x' + '11'.repeat(20);
const TX = '0x' + 'aa'.repeat(32);
const BLOCK = '0x' + 'bb'.repeat(32);
const ZERO = '0x' + '00'.repeat(32);
const BURNER = privateKeyToAccount('0x' + '42'.repeat(32)); // throwaway test key
const burnId = keccak256(encodeAbiParameters(
  [{ type: 'uint256' }, { type: 'address' }, { type: 'uint32' }, { type: 'bytes32' }, { type: 'uint256' }],
  [84532n, TOKEN, 3149922305, VHEX, 4n],
));
const abi = parseAbi([
  'event Burned(uint256 indexed burnNonce, bytes32 indexed burnId, address indexed from, bytes32 bbcTo, uint256 amount)',
]);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bbc-manual-'));
const stateFile = path.join(dir, 'state.json');
let server, url, f;

before(async () => {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      const { method, params, id } = JSON.parse(body);
      let result;
      switch (method) {
        case 'eth_chainId': result = '0x14a34'; break;
        case 'eth_getTransactionReceipt': result = f.receipt; break;
        case 'eth_getBlockByNumber':
          result = params[0] === 'finalized' ? { number: f.finalized } : { hash: f.canonical };
          break;
        case 'eth_call':
          result = params[0].data === toFunctionSelector('bbcChainId()')
            ? '0x' + (3149922305).toString(16).padStart(64, '0')
            : VHEX;
          break;
        case 'bbc_chainInfo': result = { chain_id: 3149922305, genesis_id: GENESIS, best_height: 1000 }; break;
        case 'bbc_getAccount': result = { code_hash: f.codeHash }; break;
        case 'bbc_call': result = { ok: true, output: f.released }; break;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id, result: result ?? null }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  url = 'http://127.0.0.1:' + server.address().port;
});
after(async () => {
  await new Promise((r) => server.close(r));
  fs.rmSync(dir, { recursive: true, force: true });
});

function reset(amount = 5n) {
  const args = { burnNonce: 4n, burnId, from: BURNER.address, bbcTo: ZERO, amount };
  const topics = encodeEventTopics({ abi, eventName: 'Burned', args });
  const data = encodeAbiParameters([{ type: 'bytes32' }, { type: 'uint256' }], [ZERO, amount]);
  f = {
    receipt: {
      transactionHash: TX, status: '0x1', blockNumber: '0x10', blockHash: BLOCK,
      logs: [{ address: TOKEN, topics, data, logIndex: '0x2' }],
    },
    finalized: '0x10', canonical: BLOCK, codeHash: pin, released: '00',
  };
  fs.writeFileSync(stateFile, JSON.stringify({
    releases: {
      [burnId]: { burnId, txHash: TX, logIndex: 2, bbcTo: ZERO, amount: String(amount), state: 'manual_review', payload: null },
    },
  }));
}

async function run(...args) {
  return runEnv({}, ...args);
}

// CW2-2: the runbook message, signed by the burner unless overridden.
async function redirectSig(corrected, over = {}) {
  const message = [
    'BBC bridge manual redirect',
    'Base chain id: ' + (over.evmChainId ?? 84532),
    'WrappedBBC: ' + getAddress(TOKEN),
    'Burn id: ' + burnId,
    'BBC chain id: 3149922305',
    'BBC vault: ' + VAULT,
    'Corrected recipient: ' + corrected.trim().toLowerCase(),
    'Amount (base units): ' + (over.amount ?? '5'),
  ].join('\n');
  return (over.signer ?? BURNER).signMessage({ message });
}

async function runEnv(extraEnv, ...args) {
  const child = spawn(process.execPath, [script, burnId, ...args], {
    env: {
      PATH: process.env.PATH, BBC_RPC: url, VAULT, EVM_RPC: url,
      EVM_CHAIN_ID: '84532', TOKEN, STATE_FILE: stateFile, ...extraEnv,
    },
  });
  let stdout = '', stderr = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });
  const code = await new Promise((r) => child.on('close', r));
  return { code, stdout, stderr };
}

test('CW-3: verifies a finalized burn and builds the corrected release payload', async () => {
  reset();
  const corrected = encodeBbcAddress('bbc', '0x' + 'cc'.repeat(32));
  const r = await runEnv({ BURNER_REDIRECT_SIGNATURE: await redirectSig(corrected) }, corrected);
  assert.equal(r.code, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.redirectAuthorization, 'verified');
  assert.equal(out.payload, burnId.slice(2) + 'cc'.repeat(32) + '05' + '00'.repeat(15));
  assert.equal(out.redirected, true);
  assert.equal(out.alreadyReleasedAtBbcTip, false);

  f.released = '01';
  assert.equal(JSON.parse((await runEnv({ BURNER_REDIRECT_SIGNATURE: await redirectSig(corrected) }, corrected)).stdout).alreadyReleasedAtBbcTip, true);
});

test('CW-3: manual burn verification refuses unsafe or mismatched data', async () => {
  const good = encodeBbcAddress('bbc', '0x' + 'cc'.repeat(32));
  const goodSig = await redirectSig(good);
  const cases = [
    [() => {}, [], /corrected recipient is required/],
    [() => {}, [VAULT], /recipient is zero or the vault/],
    [() => {}, [encodeBbcAddress('rbbc', '0x' + 'cc'.repeat(32))], /prefix does not match/],
    [() => { f.finalized = '0xf'; }, [good], /not finalized/],
    [() => { f.receipt.status = '0x0'; }, [good], /did not succeed/],
    [() => { f.canonical = ZERO; }, [good], /not canonical/],
    [() => { f.receipt.logs[0].address = '0x' + '33'.repeat(20); }, [good], /matching Burned event/],
    [() => { f.codeHash = '33'.repeat(32); }, [good], /code_hash mismatch/],
  ];
  for (const [change, args, pattern] of cases) {
    reset();
    change();
    const r = await runEnv({ BURNER_REDIRECT_SIGNATURE: goodSig }, ...args);
    assert.equal(r.code, 2, r.stdout);
    assert.match(r.stderr, pattern);
  }
  // Round 6: caps removed; 101 BBC is no longer rejected for size.
  reset(101n * 10n ** 18n);
  const bigSig = await redirectSig(good, { amount: '101000000000000000000' });
  const r = await runEnv({ BURNER_REDIRECT_SIGNATURE: bigSig }, good);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).amountBaseUnits, '101000000000000000000');
  reset(0n);
  const z = await runEnv({ BURNER_REDIRECT_SIGNATURE: goodSig }, good);
  assert.equal(z.code, 2);
  assert.match(z.stderr, /not a positive integer/);
  reset(101n * 10n ** 18n);
  const large = await runEnv({ BURNER_REDIRECT_SIGNATURE: goodSig }, good);
  assert.equal(large.code, 2, large.stderr);
  assert.match(large.stderr, /burner redirect authorization signature is invalid/);
  reset(1n << 128n);
  const overflow = await runEnv({ BURNER_REDIRECT_SIGNATURE: goodSig }, good);
  assert.equal(overflow.code, 2);
  assert.match(overflow.stderr, /within u128/);
});

test('CW2-2: a redirected recipient needs a valid burner authorization signature', async () => {
  const good = encodeBbcAddress('bbc', '0x' + 'cc'.repeat(32));
  reset();
  let r = await run(good);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /requires the burner authorization signature/);

  reset();
  const stranger = privateKeyToAccount('0x' + '43'.repeat(32));
  r = await runEnv({ BURNER_REDIRECT_SIGNATURE: await redirectSig(good, { signer: stranger }) }, good);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /signature is invalid/);

  reset();
  r = await runEnv({ BURNER_REDIRECT_SIGNATURE: await redirectSig(encodeBbcAddress('bbc', '0x' + 'cd'.repeat(32))) }, good);
  assert.equal(r.code, 2, 'signature for a different corrected recipient');
  assert.match(r.stderr, /signature is invalid/);

  reset();
  r = await runEnv({ BURNER_REDIRECT_SIGNATURE: await redirectSig(good, { amount: '6' }) }, good);
  assert.equal(r.code, 2, 'signature for a different amount');

  reset();
  r = await runEnv({ BURNER_REDIRECT_SIGNATURE: await redirectSig(good) }, good);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).redirectAuthorization, 'verified');
});
