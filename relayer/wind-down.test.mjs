// Wind-down claim guard tests against fake BBC and EVM nodes.
import test, { beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { recoverTypedDataAddress } from 'viem';
import { encodeBbcAddress } from './bech32m.mjs';
import { testKeystore } from './test-keystore.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bbc-wind-down-'));
const VAULT_HEX = '0x' + 'ab'.repeat(32);
const VAULT = encodeBbcAddress('rbbc', VAULT_HEX);
const TO = '0x' + '33'.repeat(20);
const ops = ['a1', 'b2', 'c3'].map((b) => encodeBbcAddress('rbbc', b.repeat(32)));
const config = {
  OPERATOR_INDEX: '0',
  VAULT_OPERATORS: ops.join(','),
  OPERATOR_BBC_ADDRESS: ops[0],
  BBC_RPC: 'http://bbc.invalid/rpc',
  BBC_CHAIN_ID: '3149922307',
  BBC_GENESIS_ID: '9e'.repeat(32),
  VAULT,
  VAULT_HEX,
  TOKEN: '0x' + '11'.repeat(20),
  EVM_CHAIN_ID: '84532',
  START_HEIGHT: '100',
  EVM_RPC: 'http://127.0.0.1:1',
  EVM_START_BLOCK: '0',
  STATE_FILE: path.join(dir, 'state.json'),
  SUBMIT_CLAIMS: '0',
  ENABLE_RELEASE_CMD: '0',
  ...testKeystore(),
};
Object.assign(process.env, config);
delete process.env.OPERATOR_KEY;
delete process.env.PEER_URLS;

const realFetch = globalThis.fetch;
const { poll, sign, submitClaims, readWindDown, state } = await import('./relayer.mjs');
const { EIP712_TYPES, claimDomain, claimMessage } = await import('./evm-submitter.mjs');

function encoded(active, cutoff = 0n, height = active ? 150n : 0n) {
  const b = Buffer.alloc(17);
  b[0] = active;
  b.writeBigUInt64LE(BigInt(cutoff), 1);
  b.writeBigUInt64LE(BigInt(height), 9);
  return { ok: true, output: b.toString('hex'), error: null };
}
const OFF = encoded(0);
const LOCKED = Buffer.from('VaultLocked').toString('hex').padEnd(64, '0');
function log(nonce) {
  const b = Buffer.alloc(76);
  b.writeBigUInt64LE(BigInt(nonce), 0);
  b.fill(0x22, 8, 40);
  b.fill(0x33, 40, 60);
  b[60] = 1;
  return {
    height: 101,
    txid: (BigInt(nonce) + 1n).toString(16).padStart(64, '0'),
    index: 0,
    contract: VAULT,
    topic: LOCKED,
    data: b.toString('hex'),
  };
}

let logs, view, calls, reads;
beforeEach(() => {
  state.next = 100;
  state.claims = {};
  state.windDownDeferred = {};
  state.releases = {};
  state.submissions = {};
  logs = [];
  view = () => ok(OFF);
  calls = [];
  reads = 0;
  process.env.SUBMIT_CLAIMS = '0';
});
const response = (body, status = 200) => ({
  ok: status === 200, status, headers: { get: () => null },
  text: async () => JSON.stringify(body), json: async () => body,
});
globalThis.fetch = async (_url, init) => {
  const { method, params } = JSON.parse(init.body);
  calls.push({ method, params });
  let result;
  if (method === 'bbc_chainInfo') {
    result = { chain_id: 3149922307, genesis_id: '9e'.repeat(32), best_height: 400,
      finality: { reorg_guard_enforced: true, recommended_confirmations: 120 } };
  } else if (method === 'bbc_getLogs') {
    result = { items: logs, next_cursor: null };
  } else if (method === 'bbc_call') {
    assert.deepEqual(params, { address: VAULT, entry: 'wind_down', args: '', gas_limit: 1000000 });
    return view(++reads);
  } else throw new Error('unexpected ' + method);
  return response({ jsonrpc: '2.0', id: 1, result });
};
const ok = (result) => response({ jsonrpc: '2.0', id: 1, result });
const set = (v) => { view = () => ok(v); };
const nonces = () => Object.values(state.claims).map((c) => c.lockNonce).sort();

const errors = [];
const origError = console.error;
console.error = (...a) => { errors.push(a.join(' ')); };
after(() => {
  console.error = origError;
  globalThis.fetch = realFetch;
  fs.rmSync(dir, { recursive: true, force: true });
});

test('wind-down off: signs claims normally', async () => {
  logs = [log(0), log(1), log(2)];
  await poll();
  assert.deepEqual(nonces(), ['0', '1', '2']);
  for (const c of Object.values(state.claims)) {
    const who = await recoverTypedDataAddress({
      domain: claimDomain(84532, config.TOKEN), types: EIP712_TYPES, primaryType: 'Claim',
      message: claimMessage(3149922307, VAULT_HEX, c), signature: c.signature,
    });
    assert.equal(who.toLowerCase(), c.signer.toLowerCase());
  }
});

test('wind-down on: signs only nonces strictly below the little-endian cutoff', async () => {
  set(encoded(1, 2));
  logs = [log(0), log(2), log(1), log(3)];
  await poll();
  assert.deepEqual(nonces(), ['0', '1']);
  assert.equal(state.next, 281);
  assert.ok(errors.some((e) => e.includes('lockNonce 2 >= cutoff_nonce 2')));

  const target = {};
  await sign(log(5), target);
  assert.deepEqual(Object.keys(target), []);
});

test('wind-down before any lock: cutoff zero refuses every claim', async () => {
  set(encoded(1, 0));
  logs = [log(0)];
  await poll();
  assert.deepEqual(nonces(), []);
});

test('wind-down decodes the full u64 range without losing precision', async () => {
  const cutoff = (1n << 64n) - 2n;
  set(encoded(1, cutoff, 700));
  assert.deepEqual(await readWindDown(), { active: true, cutoffNonce: cutoff, cutoffHeight: 700n, finalized: false });
  logs = [log(cutoff - 1n), log(cutoff), log(cutoff + 1n)];
  await poll();
  assert.deepEqual(nonces(), [String(cutoff - 1n)]);
  set({ ...OFF, output: '0x' + OFF.output });
  assert.equal((await readWindDown()).active, false);
});

const failures = {
  'network error': () => { throw new Error('connection reset'); },
  'timeout': () => { throw new DOMException('timed out', 'TimeoutError'); },
  'HTTP error': () => response({}, 503),
  'RPC error': () => response({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'failed' } }),
  'missing result': () => response({ jsonrpc: '2.0', id: 1 }),
  'null result': () => ok(null),
  'legacy vault': () => ok({ ok: false, output: '', error: 'BadEntry' }),
  'ok flag missing': () => ok({ output: OFF.output }),
  'contradictory error': () => ok({ ...OFF, error: 'failed' }),
  'empty output': () => ok({ ok: true, output: '' }),
  'non-string output': () => ok({ ok: true, output: 0 }),
  'short output': () => ok({ ok: true, output: '00'.repeat(16) }),
  'long output': () => ok({ ok: true, output: '00'.repeat(18) }),
  'non-hex output': () => ok({ ok: true, output: 'zz'.repeat(17) }),
  'invalid active flag': () => ok(encoded(2)),
  'inactive with cutoff nonce': () => ok(encoded(0, 1, 0)),
  'inactive with cutoff height': () => ok(encoded(0, 0, 1)),
};
for (const [name, fail] of Object.entries(failures)) {
  test('wind-down fails closed: ' + name, async () => {
    logs = [log(0)];
    view = fail;
    const target = {};
    await assert.rejects(sign(log(0), target), /cannot read vault wind_down view/);
    assert.deepEqual(Object.keys(target), []);
    await assert.rejects(poll(), /cannot read vault wind_down view/);
    assert.deepEqual(nonces(), []);
    assert.equal(state.next, 100);

    set(OFF);
    await poll();
    assert.deepEqual(nonces(), ['0']);
  });
}

test('wind-down view failure mid-range publishes none of the staged claims', async () => {
  logs = [log(0), log(1)];
  view = (n) => n === 1 ? ok(OFF) : response({}, 502);
  await assert.rejects(poll(), /cannot read vault wind_down view/);
  assert.deepEqual(nonces(), []);
  assert.equal(state.next, 100);
});

test('wind-down is rechecked before publishing staged claims', async () => {
  logs = [log(0), log(1)];
  view = (n) => n <= 2 ? ok(OFF) : ok(encoded(1, 1));
  await poll();
  assert.deepEqual(nonces(), ['0']);

  state.next = 100;
  state.claims = {};
  reads = 0;
  view = (n) => n <= 2 ? ok(OFF) : response({}, 502);
  await assert.rejects(poll(), /cannot read vault wind_down view/);
  assert.deepEqual(nonces(), []);
  assert.equal(state.next, 100);
});

test('submitting stored claims also enforces the wind-down cutoff and fails closed', async () => {
  logs = [log(0), log(1)];
  await poll();
  process.env.SUBMIT_CLAIMS = '1';
  const seen = [];
  const client = {
    readContract: async ({ args }) => { seen.push(args[0]); return true; },
  };
  view = () => response({}, 502);
  await assert.rejects(submitClaims(client, {}), /cannot read vault wind_down view/);
  assert.deepEqual(seen, []);
  set(encoded(1, 1));
  await submitClaims(client, {});
  assert.deepEqual(seen, ['0x' + log(0).txid]);
});

test('release scanning does not depend on the wind-down view', async () => {
  view = () => { throw new Error('unexpected wind-down read'); };
  logs = [];
  await poll();
  assert.equal(reads, 0);
});

async function freePort() {
  const s = net.createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const port = s.address().port;
  await new Promise((r) => s.close(r));
  return port;
}

test('HTTP claims endpoint filters stored claims and returns 503 when the view is unreadable', async (t) => {
  logs = [log(0), log(1)];
  await poll();
  const stateFile = path.join(dir, 'http-state.json');
  fs.writeFileSync(stateFile, JSON.stringify(state), { mode: 0o600 });
  let mode = 'active';
  const fake = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const { method, params } = JSON.parse(body);
      res.setHeader('content-type', 'application/json');
      if (method === 'bbc_chainInfo') {
        res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {
          chain_id: 3149922307, genesis_id: '9e'.repeat(32), best_height: 400,
          finality: { reorg_guard_enforced: true, recommended_confirmations: 120 },
        } }));
      } else if (method === 'bbc_call' && params.entry === 'wind_down') {
        if (mode === 'error') { res.statusCode = 503; res.end('{}'); return; }
        res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: mode === 'active' ? encoded(1, 1) : OFF }));
      } else {
        res.statusCode = 503;
        res.end('{}');
      }
    });
  });
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  const port = await freePort();
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const child = spawn(process.execPath, [path.join(root, 'relayer/relayer.mjs')], {
    env: { PATH: process.env.PATH, HOME: dir, ...config, STATE_FILE: stateFile,
      BBC_RPC: 'http://127.0.0.1:' + fake.address().port + '/rpc',
      PORT: String(port), HOST: '127.0.0.1' },
    stdio: 'ignore',
  });
  t.after(async () => {
    if (child.exitCode === null) {
      const exited = new Promise((r) => child.once('exit', r));
      child.kill('SIGKILL');
      await exited;
    }
    fake.closeAllConnections();
    await new Promise((r) => fake.close(r));
  });
  const base = 'http://127.0.0.1:' + port;
  let ready = false;
  for (let i = 0; i < 150; i++) {
    try { await realFetch(base + '/status'); ready = true; break; }
    catch { await new Promise((r) => setTimeout(r, 40)); }
  }
  assert.ok(ready, 'relayer did not start');
  const get = () => realFetch(base + '/claims/' + TO);
  let r = await get();
  assert.equal(r.status, 200);
  assert.deepEqual((await r.json()).map((c) => c.lockNonce), ['0']);
  mode = 'error';
  r = await get();
  assert.equal(r.status, 503);
  assert.equal((await r.json()).error, 'cannot read vault wind_down view; claims withheld');
  mode = 'off';
  r = await get();
  assert.equal(r.status, 200);
  assert.equal((await r.json()).length, 2);
});

test('U7-1: a claim refused by an unfinalized wind-down is signed after that wind-down is reorged out', async () => {
  state.windDownDeferred = {};
  // cutoff height 350 at tip 400 is only 51 confirmations deep.
  set(encoded(1, 2, 350));
  logs = [log(0), log(1), log(2)];
  await poll();
  assert.deepEqual(nonces(), ['0', '1']);
  assert.equal(Object.keys(state.windDownDeferred).length, 1);
  assert.equal(state.next, 281);

  // The unfinalized wind-down is reorged out. The cursor has already advanced,
  // so the deferred lock must be signed on the next poll.
  set(OFF);
  logs = [];
  await poll();
  assert.deepEqual(nonces(), ['0', '1', '2']);
  assert.equal(Object.keys(state.windDownDeferred).length, 0);
});

test('U7-1: a claim refused by a finalized wind-down stays refused', async () => {
  state.windDownDeferred = {};
  set(encoded(1, 2, 150));
  logs = [log(0), log(2)];
  await poll();
  assert.deepEqual(nonces(), ['0']);
  assert.equal(Object.keys(state.windDownDeferred ?? {}).length, 0);
  logs = [];
  await poll();
  assert.deepEqual(nonces(), ['0']);
});


const diskState = () => JSON.parse(fs.readFileSync(config.STATE_FILE, 'utf8'));
const deferredLogs = (o) => Object.values(o ?? {});

async function deferTwoClaims() {
  set(encoded(1, 2, 350));
  logs = [log(0), log(2), log(3)];
  await poll();
  assert.deepEqual(nonces(), ['0']);
  assert.equal(deferredLogs(state.windDownDeferred).length, 2);
  logs = [];
}

async function restartPoll(currentView) {
  const restartFile = path.join(dir, 'restart-' + Date.now() + '-' + Math.random().toString(16).slice(2) + '.json');
  fs.copyFileSync(config.STATE_FILE, restartFile);
  const script = [
    "const view = JSON.parse(process.env.TEST_VIEW);",
    "globalThis.fetch = async (_url, init) => {",
    "  const { method, params } = JSON.parse(init.body);",
    "  let result;",
    "  if (method === 'bbc_chainInfo') result = { chain_id: 3149922307, genesis_id: '9e'.repeat(32), best_height: 400, finality: { reorg_guard_enforced: true, recommended_confirmations: 120 } };",
    "  else if (method === 'bbc_getLogs') result = { items: [], next_cursor: null };",
    "  else if (method === 'bbc_call' && params.entry === 'wind_down') result = view;",
    "  else throw new Error('unexpected ' + method);",
    "  return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }), { status: 200, headers: { 'content-type': 'application/json' } });",
    "};",
    "console.error = () => {};",
    "const r = await import(process.env.TEST_MODULE);",
    "const before = Object.keys(r.state.windDownDeferred).length;",
    "await r.poll();",
    "process.stdout.write(JSON.stringify({ before, claims: Object.values(r.state.claims).map(c => c.lockNonce).sort(), deferred: Object.keys(r.state.windDownDeferred).length }));",
    "process.exit(0);",
  ].join('\n');
  const { execFile } = await import('node:child_process');
  try {
    return await new Promise((resolve, reject) => {
      execFile(process.execPath, ['--input-type=module', '-e', script], {
        env: { PATH: process.env.PATH, HOME: dir, ...config, STATE_FILE: restartFile,
          TEST_VIEW: JSON.stringify(currentView),
          TEST_MODULE: new URL('./relayer.mjs', import.meta.url).href },
        timeout: 15000,
      }, (err, stdout, stderr) => {
        if (err) return reject(new Error(err.message + '\n' + stderr));
        try {
          const saved = JSON.parse(fs.readFileSync(restartFile, 'utf8'));
          resolve({ ...JSON.parse(stdout), diskDeferred: Object.keys(saved.windDownDeferred).length,
            diskClaims: Object.values(saved.claims).map((c) => c.lockNonce).sort() });
        } catch (e) { reject(e); }
      });
    });
  } finally {
    fs.rmSync(restartFile, { force: true });
  }
}

test('U7-1a: deferred claims survive an error on the final recheck read and a restart', async () => {
  await deferTwoClaims();
  let n = 0;
  view = () => (++n <= 2 ? ok(OFF) : response({}, 502));
  await assert.rejects(poll(), /cannot read vault wind_down view/);
  assert.equal(n, 3);
  assert.deepEqual(nonces(), ['0']);
  assert.equal(deferredLogs(state.windDownDeferred).length, 2);
  assert.equal(deferredLogs(diskState().windDownDeferred).length, 2);

  const stillWindDown = await restartPoll(encoded(1, 2, 350));
  assert.deepEqual(stillWindDown, { before: 2, claims: ['0'], deferred: 2, diskDeferred: 2, diskClaims: ['0'] });
  const recovered = await restartPoll(OFF);
  assert.deepEqual(recovered, { before: 2, claims: ['0', '2', '3'], deferred: 0, diskDeferred: 0, diskClaims: ['0', '2', '3'] });

  set(OFF);
  await poll();
  assert.deepEqual(nonces(), ['0', '2', '3']);
  assert.equal(deferredLogs(state.windDownDeferred).length, 0);
  assert.equal(deferredLogs(diskState().windDownDeferred).length, 0);
});

test('U7-1a: a new non-final wind-down on the final recheck read keeps deferred claims', async () => {
  await deferTwoClaims();
  let n = 0;
  view = () => (++n <= 2 ? ok(OFF) : ok(encoded(1, 2, 390)));
  await poll();
  assert.equal(n, 3);
  assert.deepEqual(nonces(), ['0']);
  assert.equal(deferredLogs(state.windDownDeferred).length, 2);
  assert.equal(deferredLogs(diskState().windDownDeferred).length, 2);

  const recovered = await restartPoll(OFF);
  assert.deepEqual(recovered, { before: 2, claims: ['0', '2', '3'], deferred: 0, diskDeferred: 0, diskClaims: ['0', '2', '3'] });

  set(encoded(1, 2, 150));
  await poll();
  assert.deepEqual(nonces(), ['0']);
  assert.equal(deferredLogs(state.windDownDeferred).length, 0);
  assert.equal(deferredLogs(diskState().windDownDeferred).length, 0);
});

test('U7-1a: an error while rechecking a later deferred claim keeps every earlier one', async () => {
  await deferTwoClaims();
  let n = 0;
  view = () => (++n === 1 ? ok(OFF) : response({}, 502));
  await assert.rejects(poll(), /cannot read vault wind_down view/);
  assert.deepEqual(nonces(), ['0']);
  assert.equal(deferredLogs(state.windDownDeferred).length, 2);
  assert.equal(deferredLogs(diskState().windDownDeferred).length, 2);
  set(OFF);
  await poll();
  assert.deepEqual(nonces(), ['0', '2', '3']);
  assert.equal(deferredLogs(diskState().windDownDeferred).length, 0);
});
