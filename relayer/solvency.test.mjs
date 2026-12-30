// CW-4: read-only solvency monitor against local fake BBC and Base RPCs.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { encodeBbcAddress } from './bech32m.mjs';

const script = fileURLToPath(new URL('../scripts/check-solvency.mjs', import.meta.url));
const pinned = fs.readFileSync(new URL('../scripts/expected/vault.txt', import.meta.url), 'utf8')
  .match(/^code_hash ([0-9a-f]{64})$/m)[1];
const GENESIS = '738bb68601a098ef8b43da612ea0ffd414ddccbb2d5372c822780c050f2991bd';
const HEX = '0x' + 'ab'.repeat(32);
let server, url, fixture, calls;

before(async () => {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      const { method, params, id } = JSON.parse(body);
      calls.push({ side: req.url, method, params });
      let result;
      if (req.url === '/bbc' && method === 'bbc_chainInfo') result = fixture.info;
      else if (req.url === '/bbc' && method === 'bbc_getAccount') result = fixture.account;
      else if (req.url === '/evm' && method === 'eth_chainId') result = fixture.evmChain;
      else if (req.url === '/evm' && method === 'eth_call') result = fixture.supply;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id, result: result ?? null }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  url = 'http://127.0.0.1:' + server.address().port;
});
after(async () => { await new Promise((r) => server.close(r)); });

function reset() {
  calls = [];
  fixture = {
    info: { chain_id: 3149922305, genesis_id: GENESIS, best_height: 1000 },
    account: { balance: '100', code_hash: pinned },
    evmChain: '0x14a34', // 84532
    supply: '0x' + (100n).toString(16).padStart(64, '0'),
  };
}

async function run(overrides = {}) {
  const env = {
    PATH: process.env.PATH,
    BBC_RPC: url + '/bbc',
    EVM_RPC: url + '/evm',
    EVM_CHAIN_ID: '84532',
    VAULT: encodeBbcAddress('bbc', HEX),
    TOKEN: '0x' + '11'.repeat(20),
    ...overrides,
  };
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete env[k];
  const child = spawn(process.execPath, [script], { env });
  let stdout = '', stderr = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });
  const code = await new Promise((r) => child.on('close', r));
  return { code, stdout, stderr };
}

function expectError(r, pattern) {
  assert.equal(r.code, 2, r.stdout + r.stderr);
  assert.match(r.stderr, pattern);
  assert.equal(r.stdout, '');
}

test('CW-4: reads finalized Base supply and reports solvent or insolvent', async () => {
  reset();
  let r = await run();
  assert.equal(r.code, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.solvent, true);
  assert.equal(out.evmBlockTag, 'finalized');
  assert.equal(out.vaultCodeHash, pinned);
  const call = calls.find((c) => c.method === 'eth_call');
  assert.equal(call.params[1], 'finalized');
  assert.deepEqual(call.params[0], { to: '0x' + '11'.repeat(20), data: '0x18160ddd' });

  fixture.supply = '0x' + (101n).toString(16).padStart(64, '0');
  r = await run();
  assert.equal(r.code, 1);
  assert.equal(JSON.parse(r.stdout).solvent, false);

  fixture.supply = '0x';
  expectError(await run(), /malformed response/);
});

test('CW-4: refuses a wrong or unconfigured Base chain', async () => {
  reset();
  fixture.evmChain = '0x2105'; // Base mainnet
  expectError(await run(), /EVM_RPC chain id mismatch/);
  reset();
  fixture.evmChain = null;
  expectError(await run(), /EVM_RPC chain id mismatch/);
  reset();
  expectError(await run({ EVM_CHAIN_ID: undefined }), /missing env EVM_CHAIN_ID/);
  assert.equal(calls.length, 0);
});

test('CW-4: pins BBC chain id and genesis', async () => {
  reset();
  fixture.info.chain_id = 3149922307;
  expectError(await run(), /chain_id mismatch/);
  reset();
  fixture.info.genesis_id = '00'.repeat(32);
  expectError(await run(), /genesis_id mismatch/);
  reset();
  delete fixture.info.genesis_id;
  expectError(await run(), /genesis_id mismatch/);
  reset();
  delete fixture.info.chain_id;
  expectError(await run(), /chain_id mismatch/);
  reset();
  expectError(await run({ BBC_CHAIN_ID: '3149922307', VAULT: encodeBbcAddress('rbbc', HEX) }), /BBC_GENESIS_ID/);
  assert.equal(calls.length, 0);
  expectError(await run({ BBC_CHAIN_ID: 'nope' }), /bad BBC_CHAIN_ID/);
});

test('CW-4: checks the vault bech32m prefix against the BBC chain', async () => {
  reset();
  expectError(await run({ VAULT: encodeBbcAddress('rbbc', HEX) }), /VAULT prefix rbbc/);
  expectError(await run({ VAULT: encodeBbcAddress('tbbc', HEX) }), /VAULT prefix tbbc/);
  expectError(await run({ VAULT_HEX: '0x' + 'cd'.repeat(32) }), /VAULT_HEX/);
  assert.equal(calls.length, 0);

  for (const [id, hrp] of [[3149922306, 'tbbc'], [3149922307, 'rbbc']]) {
    reset();
    const g = '22'.repeat(32);
    fixture.info = { chain_id: id, genesis_id: g, best_height: 5 };
    const r = await run({ BBC_CHAIN_ID: String(id), BBC_GENESIS_ID: g, VAULT: encodeBbcAddress(hrp, HEX) });
    if (id === 3149922307) {
      // INT2-2: the pins file pins the regtest genesis, so a different genesis is refused.
      expectError(r, /genesis/);
      const rg = 'f1bf1c872a1dab376f182713cbd709759e9328e381027442f30eb0de056a5104';
      fixture.info = { chain_id: id, genesis_id: rg, best_height: 5 };
      // The regtest pin is the deployed e2e vault, not the default vault build.
      expectError(await run({ BBC_CHAIN_ID: String(id), BBC_GENESIS_ID: rg, VAULT: encodeBbcAddress(hrp, HEX) }), /code_hash mismatch/);
      fixture.account.code_hash = '089f818c29fcd2adf17e6952547cedae5fead7df1f121bc912d5060871db32cf';
      const ok = await run({ BBC_CHAIN_ID: String(id), BBC_GENESIS_ID: rg, VAULT: encodeBbcAddress(hrp, HEX) });
      assert.equal(ok.code, 0, ok.stderr);
    } else {
      // Testnet has no reviewed pin yet, so the helper fails closed.
      expectError(r, /not pinned yet|no single entry/);
    }
    expectError(await run({ BBC_CHAIN_ID: String(id), BBC_GENESIS_ID: g }), /VAULT prefix bbc/);
  }
  reset();
  expectError(await run({ BBC_CHAIN_ID: '1', BBC_GENESIS_ID: GENESIS }), /unsupported BBC_CHAIN_ID/);
});

test('CW-4: refuses a vault whose code hash differs from the pinned build', async () => {
  reset();
  fixture.account.code_hash = '33'.repeat(32);
  expectError(await run(), /code_hash mismatch/);
  fixture.account.code_hash = null;
  expectError(await run(), /code_hash mismatch/);
  delete fixture.account.code_hash;
  expectError(await run(), /code_hash mismatch/);
  assert.equal(calls.some((c) => c.method === 'eth_call'), false);
});

test('INT2-2: mainnet pins are selected by BBC 3149922305 and Base 8453, and PENDING fails closed', async () => {
  reset();
  fixture.evmChain = '0x2105';
  expectError(await run({ EVM_CHAIN_ID: '8453' }), /not pinned yet/);
});
