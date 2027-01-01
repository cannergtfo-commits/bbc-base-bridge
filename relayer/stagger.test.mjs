// Round 5: release stagger tests. Each operator index runs in its own child process because
// OPERATOR_INDEX and STAGGER_BLOCKS are read once at module load.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { encodeBbcAddress } from './bech32m.mjs';
import { testKeystore } from './test-keystore.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const VAULT_HEX = '0x' + 'ab'.repeat(32);
const VAULT = encodeBbcAddress('bbc', VAULT_HEX);
const GENESIS = '738bb68601a098ef8b43da612ea0ffd414ddccbb2d5372c822780c050f2991bd';

const driver = [
"import fs from 'node:fs';",
"import path from 'node:path';",
"const dir = process.env.R5_DIR;",
"const steps = JSON.parse(process.env.R5_STEPS);",
"const chainFile = path.join(dir, 'chain.json');",
"const countFile = path.join(dir, 'signer-calls');",
"const chain = () => JSON.parse(fs.readFileSync(chainFile, 'utf8'));",
"const json = (body) => ({ ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify(body), json: async () => body });",
"globalThis.fetch = async (_url, init) => {",
"  const { method, params } = JSON.parse(init.body);",
"  const c = chain();",
"  let result;",
"  if (method === 'bbc_chainInfo') {",
"    if (c.heightError) return { ok: false, status: 503, headers: { get: () => null }, text: async () => '{}', json: async () => ({}) };",
"    result = { chain_id: 3149922305, genesis_id: process.env.BBC_GENESIS_ID, best_height: c.best, best_id: c.best.toString(16).padStart(64, '0'), finality: { reorg_guard_enforced: true, recommended_confirmations: 120 } };",
"  } else if (method === 'bbc_getTransaction') {",
"    const t = c.txs?.[params.txid];",
"    if (!t) return json({ jsonrpc: '2.0', id: 1, error: { code: -32004, message: 'not found' } });",
"    result = t;",
"  } else if (method === 'bbc_getReceipt') {",
"    result = { status: c.receipts?.[params.txid] ?? 'success' };",
"  } else if (method === 'bbc_call') {",
"    result = { ok: true, output: c.released ? '01' : '00', error: null };",
"  } else if (method === 'bbc_getLogs') {",
"    result = { items: [], next_cursor: null };",
"  } else throw new Error('unexpected ' + method);",
"  return json({ jsonrpc: '2.0', id: 1, result });",
"};",
"const rel = await import(process.env.R5_RELAYER);",
"const out = [];",
"for (const step of steps) {",
"  if (step.pollBurns) {",
"    const fakeEvm = {",
"      getChainId: async () => 84532,",
"      getBlock: async () => ({ number: 200n }),",
"      getContractEvents: async () => [{",
"        transactionHash: '0x' + 'aa'.repeat(32), logIndex: 0, blockNumber: 150n,",
"        args: { burnNonce: 0n, burnId: rel.computeBurnId(0n), from: '0x' + '22'.repeat(20), bbcTo: '0x' + 'cc'.repeat(32), amount: 5n * 10n ** 17n },",
"      }],",
"    };",
"    await rel.pollBurns(fakeEvm);",
"  }",
"  if (step.addRelease) {",
"    const burnId = rel.computeBurnId(0n);",
"    rel.state.releases[burnId.toLowerCase()] = {",
"      burnNonce: '0', burnId, bbcTo: '0x' + 'cc'.repeat(32), amount: String(5n * 10n ** 17n),",
"      payload: burnId.slice(2) + 'cc'.repeat(32) + '00'.repeat(16), state: 'pending', releaseTxids: [],",
"      receiptStatus: null, submitted: false, attempts: 0, ...step.addRelease,",
"    };",
"    fs.writeFileSync(process.env.STATE_FILE, JSON.stringify(rel.state));",
"  }",
"  if (step.submit) await rel.submit();",
"  const r = Object.values(rel.state.releases)[0] ?? null;",
"  out.push({",
"    signerCalls: fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, 'utf8')) : 0,",
"    release: r && { state: r.state, attempts: r.attempts, staggerBbcHeight: r.staggerBbcHeight ?? null, releaseTxids: r.releaseTxids },",
"  });",
"}",
"console.log('R5RESULT ' + JSON.stringify(out));",
""].join('\n');

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bbc-r5-'));
  const shim = path.join(dir, 'signer.sh');
  fs.writeFileSync(shim, [
    '#!/usr/bin/env node',
    "const fs = require('fs');",
    'const f = ' + JSON.stringify(path.join(dir, 'signer-calls')) + ';',
    "const n = fs.existsSync(f) ? Number(fs.readFileSync(f, 'utf8')) : 0; fs.writeFileSync(f, String(n + 1));",
    "const mode = fs.readFileSync(" + JSON.stringify(path.join(dir, 'signer-mode')) + ", 'utf8').trim();",
    "if (mode === 'fail') { console.log('release_status rejected'); process.exit(3); }",
    "if (mode === 'unsent') { console.log('broadcast none'); console.log('release_status pending'); process.exit(5); }",
    "console.log('txid ' + 'ee'.repeat(32));",
    "console.log('valid_until 99000');",
    "console.log('release_status pending'); process.exit(5);",
    '',
  ].join('\n'), { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'signer-mode'), 'pending');
  fs.writeFileSync(path.join(dir, 'driver.mjs'), driver);
  return { dir, shim };
}

function run(ctx, { index, stagger, steps, chain = {}, state }) {
  fs.writeFileSync(path.join(ctx.dir, 'chain.json'), JSON.stringify({ best: 1000, ...chain }));
  fs.rmSync(path.join(ctx.dir, 'signer-calls'), { force: true });
  const stateFile = path.join(ctx.dir, 'state-' + (state ?? 'a') + '.json');
  const env = {
    PATH: process.env.PATH,
    BBC_RPC: 'http://bbc.invalid/rpc',
    BBC_CHAIN_ID: '3149922305',
    BBC_GENESIS_ID: GENESIS,
    VAULT, VAULT_HEX,
    TOKEN: '0x' + '11'.repeat(20),
    EVM_CHAIN_ID: '84532',
    ...testKeystore(),
    ENABLE_RELEASE_CMD: '1',
    START_HEIGHT: '100',
    EVM_RPC: 'http://127.0.0.1:1',
    EVM_START_BLOCK: '0',
    STATE_FILE: stateFile,
    RELEASE_CMD: ctx.shim,
    R5_DIR: ctx.dir,
    R5_STEPS: JSON.stringify(steps),
    R5_RELAYER: path.join(here, 'relayer.mjs'),
  };
  const operators = ['a1', 'b2', 'c3'].map((b) => encodeBbcAddress('bbc', b.repeat(32)));
  env.VAULT_OPERATORS = operators.join(',');
  env.OPERATOR_BBC_ADDRESS = operators[['0', '1', '2'].includes(String(index)) ? Number(index) : 0];
  if (index !== undefined) env.OPERATOR_INDEX = String(index);
  if (stagger !== undefined) env.STAGGER_BLOCKS = String(stagger);
  const res = spawnSync(process.execPath, [path.join(ctx.dir, 'driver.mjs')], { env, encoding: 'utf8', timeout: 30000 });
  return { res, stateFile, line: (res.stdout.split('\n').find((l) => l.startsWith('R5RESULT ')) ?? '').slice(9) };
}
function ok(r) {
  assert.equal(r.res.status, 0, r.res.stderr);
  return JSON.parse(r.line);
}

test('R5: operators attempt in index order, STAGGER_BLOCKS apart, default 3', () => {
  const ctx = setup();
  try {
    const first = [{ pollBurns: true }, { submit: true }];
    const seen = {};
    for (const index of [0, 1, 2]) {
      seen[index] = ok(run(ctx, { index, steps: first, state: 'op' + index }))[1];
      assert.equal(seen[index].release.staggerBbcHeight, 1000);
    }
    assert.deepEqual([seen[0].signerCalls, seen[1].signerCalls, seen[2].signerCalls], [1, 0, 0], 'at the anchor only index 0 attempts');

    const again = [{ submit: true }];
    const at = (index, best) => ok(run(ctx, { index, steps: again, chain: { best }, state: 'op' + index }))[0].signerCalls;
    assert.equal(at(1, 1002), 0);
    assert.equal(at(1, 1003), 1, 'index 1 attempts after 3 blocks');
    assert.equal(at(2, 1005), 0, 'index 2 still waiting at 5 blocks');
    assert.equal(at(2, 1006), 1, 'index 2 attempts after 6 blocks');
  } finally { fs.rmSync(ctx.dir, { recursive: true, force: true }); }
});

test('R5: STAGGER_BLOCKS is configurable and bounded 0-5; OPERATOR_INDEX bounded 0-2', () => {
  const ctx = setup();
  try {
    const steps = [{ pollBurns: true }, { submit: true }];
    assert.equal(ok(run(ctx, { index: 2, stagger: 0, steps, state: 's0' }))[1].signerCalls, 1, 'stagger 0 disables');
    assert.equal(ok(run(ctx, { index: 2, stagger: 5, steps, state: 's5' }))[1].signerCalls, 0);
    assert.equal(ok(run(ctx, { index: 2, stagger: 5, steps: [{ submit: true }], chain: { best: 1009 }, state: 's5' }))[0].signerCalls, 0);
    assert.equal(ok(run(ctx, { index: 2, stagger: 5, steps: [{ submit: true }], chain: { best: 1010 }, state: 's5' }))[0].signerCalls, 1);
    const missing = run(ctx, { steps, state: 'dflt' });
    assert.notEqual(missing.res.status, 0, 'unset OPERATOR_INDEX refuses to start');
    assert.match(missing.res.stderr, /missing env OPERATOR_INDEX/);
    for (const bad of [{ stagger: 6 }, { stagger: -1 }, { stagger: 'x' }, { stagger: '2.5' }, { index: 3 }, { index: 'a' }]) {
      const r = run(ctx, { index: 1, steps, state: 'bad', ...bad });
      assert.notEqual(r.res.status, 0, JSON.stringify(bad));
      assert.match(r.res.stderr, /STAGGER_BLOCKS|OPERATOR_INDEX/);
    }
  } finally { fs.rmSync(ctx.dir, { recursive: true, force: true }); }
});

test('R5: if operator 0 fails, operators 1 and 2 still release after their stagger', () => {
  const ctx = setup();
  try {
    fs.writeFileSync(path.join(ctx.dir, 'signer-mode'), 'fail');
    const s0 = ok(run(ctx, { index: 0, steps: [{ pollBurns: true }, { submit: true }, { submit: true }], state: 'f0' }));
    assert.equal(s0[2].release.state, 'failed_retryable');
    assert.ok(s0[2].signerCalls >= 2);

    fs.writeFileSync(path.join(ctx.dir, 'signer-mode'), 'pending');
    for (const [index, ready] of [[1, 1003], [2, 1006]]) {
      const st = 'f' + index;
      const early = ok(run(ctx, { index, steps: [{ pollBurns: true }, { submit: true }], state: st }));
      assert.equal(early[1].signerCalls, 0);
      const later = ok(run(ctx, { index, steps: [{ submit: true }], chain: { best: ready }, state: st }))[0];
      assert.equal(later.signerCalls, 1, 'index ' + index + ' releases even though operator 0 failed');
      assert.equal(later.release.state, 'sent');
    }
  } finally { fs.rmSync(ctx.dir, { recursive: true, force: true }); }
});

test('R5: retries are never delayed by the stagger', () => {
  const ctx = setup();
  try {
    fs.writeFileSync(path.join(ctx.dir, 'signer-mode'), 'unsent');
    ok(run(ctx, { index: 2, steps: [{ pollBurns: true }], state: 'r' }));
    const r = ok(run(ctx, { index: 2, steps: [{ submit: true }], chain: { best: 1006 }, state: 'r' }));
    assert.equal(r[0].signerCalls, 1);
    assert.equal(r[0].release.attempts, 1);
    const r2 = ok(run(ctx, { index: 2, steps: [{ submit: true }], chain: { best: 1006 }, state: 'r' }))[0];
    assert.equal(r2.signerCalls, 1, 'retry ran the signer again at the same height');
    assert.equal(r2.release.attempts, 2);
  } finally { fs.rmSync(ctx.dir, { recursive: true, force: true }); }
});

test('R5: a restart mid-stagger keeps the original anchor', () => {
  const ctx = setup();
  try {
    const a = ok(run(ctx, { index: 2, steps: [{ pollBurns: true }, { submit: true }], chain: { best: 1000 }, state: 'm' }));
    assert.equal(a[1].signerCalls, 0);
    const b = ok(run(ctx, { index: 2, steps: [{ pollBurns: true }, { submit: true }], chain: { best: 1004 }, state: 'm' }));
    assert.equal(b[1].signerCalls, 0);
    assert.equal(b[1].release.staggerBbcHeight, 1000);
    const saved = JSON.parse(fs.readFileSync(path.join(ctx.dir, 'state-m.json'), 'utf8'));
    assert.equal(Object.values(saved.releases)[0].staggerBbcHeight, 1000);
    const c = ok(run(ctx, { index: 2, steps: [{ submit: true }], chain: { best: 1006 }, state: 'm' }));
    assert.equal(c[0].signerCalls, 1);
  } finally { fs.rmSync(ctx.dir, { recursive: true, force: true }); }
});

test('R5: stagger never blocks liveness when the BBC height is unreadable or far below the anchor', () => {
  const ctx = setup();
  try {
    const a = ok(run(ctx, { index: 2, steps: [{ addRelease: { staggerBbcHeight: 1000 } }, { submit: true }], chain: { heightError: true }, state: 'l1' }));
    assert.equal(a[1].signerCalls, 1, 'unreadable height does not delay');
    const b = ok(run(ctx, { index: 2, steps: [{ addRelease: { staggerBbcHeight: 5000 } }, { submit: true }], chain: { best: 1000 }, state: 'l2' }));
    assert.equal(b[1].signerCalls, 1, 'anchor far in the future does not delay');
    const c = ok(run(ctx, { index: 1, steps: [{ addRelease: {} }, { submit: true }], chain: { best: 1000 }, state: 'l3' }));
    assert.equal(c[1].signerCalls, 0);
    assert.equal(c[1].release.staggerBbcHeight, 1000);
  } finally { fs.rmSync(ctx.dir, { recursive: true, force: true }); }
});
