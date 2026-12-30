// BBC-side review r2: CW-1, CW-3, CW-5.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { encodeBbcAddress } from './bech32m.mjs';

const realFetch = globalThis.fetch;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bbc-r2-'));
const VAULT_HEX = '0x' + 'ab'.repeat(32);
const VAULT = encodeBbcAddress('bbc', VAULT_HEX);
const GENESIS = '738bb68601a098ef8b43da612ea0ffd414ddccbb2d5372c822780c050f2991bd';
const countFile = path.join(dir, 'count');
const shim = path.join(dir, 'signer.sh');
fs.writeFileSync(shim, [
  '#!/usr/bin/env node',
  "const fs = require('fs');",
  'const f = ' + JSON.stringify(countFile) + ';',
  "fs.writeFileSync(f, String(Number(fs.readFileSync(f, 'utf8')) + 1));",
  "console.log('txid " + 'ee'.repeat(32) + "');",
  "console.log('valid_until 99000');",
  "process.exit(5);",
  "",
].join('\n'), { mode: 0o755 });

const baseEnv = {
  BBC_RPC: 'http://bbc.invalid/rpc',
  BBC_CHAIN_ID: '3149922305',
  BBC_GENESIS_ID: GENESIS,
  VAULT,
  VAULT_HEX,
  TOKEN: '0x' + '11'.repeat(20),
  EVM_CHAIN_ID: '84532',
  OPERATOR_KEY: '0x' + '01'.repeat(32), // throwaway test key
  ALLOW_PLAINTEXT_OPERATOR_KEY: '1', // BR1-4: local tests only
  START_HEIGHT: '100',
  EVM_RPC: 'http://127.0.0.1:1',
  EVM_START_BLOCK: '0',
  STATE_FILE: path.join(dir, 'state.json'),
  RELEASE_CMD: shim,
  OPERATOR_INDEX: '0',
  VAULT_OPERATORS: ['a1', 'b2', 'c3'].map((b) => encodeBbcAddress('bbc', b.repeat(32))).join(','),
  OPERATOR_BBC_ADDRESS: encodeBbcAddress('bbc', 'a1'.repeat(32)),
  BBC_MIN_CONFIRMATIONS: '120',
};
Object.assign(process.env, baseEnv);

const rel = await import('./relayer.mjs');
const { submit, burnReleasedConfirmed, state, computeBurnId, pollBurns } = rel;

test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

let chain;
function reset() {
  chain = {
    best: 50000,
    tx: () => ({ error: { code: -32004, message: 'not found' } }),
    receipt: { status: 'failed' },
    logs: [],
    view: null, // null = derive from logs
    missing: false,
    calls: [],
  };
  state.releases = {};
  state.evmNext = 0;
  fs.writeFileSync(countFile, '0');
}
const signerCalls = () => Number(fs.readFileSync(countFile, 'utf8'));
const json = (body, status = 200) => ({ ok: status === 200, status, json: async () => body });

globalThis.fetch = async (_url, init) => {
  const { method, params } = JSON.parse(init.body);
  chain.calls.push({ method, params });
  let result;
  if (method === 'bbc_chainInfo') {
    result = { chain_id: 3149922305, genesis_id: GENESIS, best_height: chain.best, best_id: chain.bestId ?? chain.best.toString(16).padStart(64, '0') };
  } else if (method === 'bbc_getTransaction') {
    const t = await chain.tx(params.txid);
    if (t && t.override) return t.override;
    if (t && t.error) return json({ jsonrpc: '2.0', id: 1, error: t.error });
    result = t;
  } else if (method === 'bbc_getReceipt') {
    result = chain.receipt;
  } else if (method === 'bbc_call') {
    assert.equal(params.address, VAULT);
    assert.equal(params.entry, 'released');
    if (chain.view === 'legacy') {
      result = { ok: false, output: '', error: 'BadEntry' };
    } else if (chain.view === 'transport') {
      throw new Error('connection reset');
    } else if (chain.view === 'malformed') {
      result = { ok: true, output: '02', error: null };
    } else {
      const found = chain.logs.some((l) => l.data.startsWith(params.args));
      result = { ok: true, output: found ? '01' : '00', error: null };
    }
  } else if (method === 'bbc_getLogs') {
    assert.ok(params.to_height - params.from_height < 1000);
    result = {
      items: chain.logs.filter((l) => l.height >= params.from_height && l.height <= params.to_height),
      next_cursor: null,
      ...(chain.missing ? { unavailable_blocks: [params.from_height] } : {}),
    };
  } else {
    throw new Error('unexpected ' + method);
  }
  return json({ jsonrpc: '2.0', id: 1, result });
};

function addRelease(overrides = {}) {
  const burnId = computeBurnId(1n);
  const r = {
    burnNonce: '1', burnId, bbcTo: '0x' + 'cc'.repeat(32), amount: String(10n ** 18n),
    payload: burnId.slice(2) + 'cc'.repeat(32) + '00'.repeat(16),
    state: 'sent', releaseTxids: ['dd'.repeat(32)], validUntil: 1000,
    receiptStatus: null, submitted: false, attempts: 1,
    ...overrides,
  };
  state.releases[burnId.toLowerCase()] = r;
  return r;
}
const releaseLog = (burnId, height) => ({ height, data: burnId.replace(/^0x/, '') + '00'.repeat(48) });
const logCalls = () => chain.calls.filter((c) => c.method === 'bbc_getLogs');

test('CW-1: transaction lookup errors keep an expired release in sent and resend nothing', async () => {
  reset();
  const r = addRelease();
  const failures = [
    async () => { throw new DOMException('timed out', 'TimeoutError'); },
    async () => { throw new Error('connection refused'); },
    async () => ({ override: json({}, 503) }),
    async () => ({ override: json({ error: { code: -32004, message: 'not found' } }, 500) }),
    async () => ({ error: { code: -32007, message: 'unavailable' } }),
    async () => ({ error: { code: -32008, message: 'busy' } }),
    async () => ({ error: { message: 'not found' } }),
    async () => ({ error: { code: -32007, message: 'not found' } }),
    async () => ({ override: json({ jsonrpc: '2.0', id: 1 }) }),
    async () => null,
    async () => ({ height: 'bad' }),
    async () => ({ override: { ok: true, status: 200, json: async () => { throw new SyntaxError('bad json'); } } }),
  ];
  for (const f of failures) {
    chain.tx = f;
    await submit();
    assert.equal(r.state, 'sent');
    assert.equal(r.submitted, false);
    assert.equal(signerCalls(), 0);
  }

  // One failing lookup among several tracked transactions also keeps the record sent.
  r.releaseTxids.push('ab'.repeat(32));
  chain.tx = async (id) => {
    if (id === 'ab'.repeat(32)) throw new Error('timeout');
    return { error: { code: -32004, message: 'not found' } };
  };
  await submit();
  assert.equal(r.state, 'sent');
  assert.equal(signerCalls(), 0);

  // Recovery: the transaction was included after all.
  r.releaseTxids = ['dd'.repeat(32)];
  chain.tx = async () => ({ height: 49000, confirmations: 1001 });
  chain.receipt = { status: 'success' };
  await submit();
  assert.equal(r.state, 'confirmed');
  assert.equal(signerCalls(), 0);
});

test('CW-1: only an explicit not-found after expiry allows a retry', async () => {
  reset();
  const r = addRelease({ validUntil: 60000 });
  await submit();
  assert.equal(r.state, 'sent', 'not expired');
  assert.equal(signerCalls(), 0);

  r.validUntil = 1000;
  await submit();
  assert.equal(signerCalls(), 1, 'expired and explicitly not found');
  assert.equal(r.state, 'sent');
});

test('CW-3: manual_review count is exposed and alerted loudly', async () => {
  reset();
  const errors = [];
  const orig = console.error;
  console.error = (...a) => errors.push(a.join(' '));
  try {
    assert.deepEqual(rel.manualReviewStatus(), { count: 0, alert: false });
    rel.alertManualReview();
    assert.equal(errors.length, 0);

    const logs = [0n, 1n].map((n) => ({
      transactionHash: '0x' + 'aa'.repeat(32),
      logIndex: Number(n),
      blockNumber: 10n,
      args: { burnNonce: n, burnId: computeBurnId(n), bbcTo: VAULT_HEX, amount: 1n },
    }));
    await pollBurns({
      getChainId: async () => 84532,
      getBlock: async () => ({ number: 20n }),
      getContractEvents: async () => logs,
    });
    assert.deepEqual(rel.manualReviewStatus(), { count: 2, alert: true });
    errors.length = 0;
    await submit();
    assert.equal(signerCalls(), 0, 'manual reviews are never submitted automatically');
    rel.alertManualReview();
    assert.equal(errors.length, 1);
    assert.match(errors[0], /ALERT: 2 release\(s\) in manual_review/);

    for (const r of Object.values(state.releases)) r.state = 'final_already_released';
    assert.deepEqual(rel.manualReviewStatus(), { count: 0, alert: false });
  } finally {
    console.error = orig;
  }
});

async function freePort() {
  const srv = http.createServer();
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

test('CW-3: running relayer serves manualReview on /status and logs the alert', { timeout: 20000 }, async () => {
  reset();
  const burnId = computeBurnId(3n);
  const stateFile = path.join(dir, 'server-state.json');
  fs.writeFileSync(stateFile, JSON.stringify({
    next: 0, evmNext: 0, claims: {}, submissions: {},
    releases: { [burnId]: { burnId, state: 'manual_review', payload: null } },
  }));
  const port = await freePort();
  const child = spawn(process.execPath, [fileURLToPath(new URL('./relayer.mjs', import.meta.url))], {
    env: {
      ...process.env, ...baseEnv,
      BBC_RPC: 'http://127.0.0.1:1/rpc',
      STATE_FILE: stateFile,
      RELEASE_CMD: '',
      PORT: String(port),
      HOST: '127.0.0.1',
      RPC_TIMEOUT_MS: '200',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d; });
  try {
    let status;
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      try {
        const res = await realFetch(`http://127.0.0.1:${port}/status`);
        status = await res.json();
        if (stderr.includes('ALERT')) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.deepEqual(status?.manualReview, { count: 1, alert: true }, stderr);
    assert.equal(status.releaseStateCounts.manual_review, 1);
    assert.match(stderr, /ALERT: 1 release\(s\) in manual_review/);
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => child.exitCode !== null || child.signalCode !== null ? r() : child.once('exit', r));
  }
});

test('CW-5: released view avoids log scans for unreleased burns', async () => {
  reset();
  const burn = computeBurnId(1n);
  assert.equal(await burnReleasedConfirmed(burn), false);
  assert.equal(chain.calls.filter((c) => c.method === 'bbc_call').length, 1);
  assert.equal(logCalls().length, 0);
});

test('CW-5: released view requires 120 confirmations using only the unconfirmed tail', async () => {
  reset();
  const burn = computeBurnId(1n);
  chain.logs = [releaseLog(burn, 10)];
  assert.equal(await burnReleasedConfirmed(burn), true);
  assert.equal(logCalls().length, 1);
  assert.equal(logCalls()[0].params.from_height, chain.best - 119 + 1);
  assert.equal(logCalls()[0].params.to_height, chain.best);

  chain.calls = [];
  chain.logs = [releaseLog(burn, chain.best - 118)]; // 119 confirmations
  assert.equal(await burnReleasedConfirmed(burn), false);

  chain.logs = [releaseLog(burn, chain.best - 119)]; // 120 confirmations
  assert.equal(await burnReleasedConfirmed(burn), true);

  chain.missing = true;
  chain.logs = [releaseLog(burn, 10)];
  await assert.rejects(burnReleasedConfirmed(burn), /unavailable_blocks/);

  chain.missing = false;
  chain.view = 'malformed';
  chain.calls = [];
  await assert.rejects(burnReleasedConfirmed(burn), /malformed/);
  assert.equal(logCalls().length, 0);
});

test('CW-5: unavailable view falls back to a bounded log scan', async () => {
  for (const view of ['legacy', 'transport']) {
    reset();
    chain.view = view;
    const burn = computeBurnId(1n);
    const tip = chain.best - 120 + 1;
    chain.logs = [releaseLog(burn, tip - 9999)];
    assert.equal(await burnReleasedConfirmed(burn), true);

    chain.calls = [];
    chain.logs = [releaseLog(burn, tip - 10000)]; // just outside the window
    assert.equal(await burnReleasedConfirmed(burn), false);
    const q = logCalls();
    assert.equal(q.length, 10);
    assert.equal(q[0].params.to_height, tip);
    assert.equal(q.at(-1).params.from_height, tip - 9999);

    chain.logs = [releaseLog(burn, chain.best)]; // unconfirmed
    assert.equal(await burnReleasedConfirmed(burn), false);
  }
});

// ---- CW2-1: a reorg or tip change during the released check must not look confirmed ----
// Wraps fetch so `onCall(method, nthCallOfThatMethod)` can mutate the chain mid-check.
function hookRpc(onCall) {
  const prev = globalThis.fetch;
  const seen = {};
  globalThis.fetch = async (url, init) => {
    const { method } = JSON.parse(init.body);
    seen[method] = (seen[method] ?? 0) + 1;
    onCall(method, seen[method]);
    return prev(url, init);
  };
  return () => { globalThis.fetch = prev; };
}

// HoS probe: the first view sees a recent release; a reorg removes it before the tail scan;
// it is re-included above the scanned tail; the second view sees it released again.
test('CW2-1: reorg between the view read and the tail scan returns pending, not final', async () => {
  reset();
  const burn = computeBurnId(1n);
  chain.logs = [releaseLog(burn, chain.best - 5)];
  const restore = hookRpc((method, n) => {
    if (method === 'bbc_getLogs' && n === 1) {
      chain.logs = [];               // reorged out: tail scan finds nothing
      chain.bestId = 'ee'.repeat(32);
    }
    if (method === 'bbc_call' && n === 2) {
      chain.best += 2;               // re-included at the new tip, 1 confirmation deep
      chain.logs = [releaseLog(burn, chain.best)];
    }
  });
  try {
    assert.equal(await burnReleasedConfirmed(burn), false, 'tip changed: pending');
  } finally {
    restore();
  }
});

test('CW2-1: same-height reorg (block id changes) returns pending', async () => {
  reset();
  const burn = computeBurnId(1n);
  chain.logs = [releaseLog(burn, 10)]; // deep release
  assert.equal(await burnReleasedConfirmed(burn), true);
  const restore = hookRpc((method, n) => {
    if (method === 'bbc_chainInfo' && n === 3) chain.bestId = 'dd'.repeat(32);
  });
  try {
    assert.equal(await burnReleasedConfirmed(burn), false);
  } finally {
    restore();
  }
});

test('CW2-1: tip growth during the check scans the new blocks and stays pending if absent', async () => {
  reset();
  const burn = computeBurnId(1n);
  chain.logs = [releaseLog(burn, 10)];
  const restore = hookRpc((method, n) => {
    if (method === 'bbc_chainInfo' && n === 2) chain.best += 3;
  });
  try {
    assert.equal(await burnReleasedConfirmed(burn), false);
  } finally {
    restore();
  }
  // Stable tip: the same deep release is confirmed.
  reset();
  chain.logs = [releaseLog(burn, 10)];
  assert.equal(await burnReleasedConfirmed(burn), true);
});

test('CW2-1: missing best_id fails closed', async () => {
  reset();
  const burn = computeBurnId(1n);
  chain.logs = [releaseLog(burn, 10)];
  chain.bestId = 'zz';
  await assert.rejects(burnReleasedConfirmed(burn), /best_id/);
});

// Round 3c: unsent exit 5 and relayer-side verification of already_released.
const r3cShim = path.join(dir, 'r3c-signer.cjs');
const r3cTxid = 'ab'.repeat(32);
fs.writeFileSync(r3cShim, [
  '#!/usr/bin/env node',
  "const fs = require('fs');",
  'const countFile = ' + JSON.stringify(countFile) + ';',
  'const chainFile = ' + JSON.stringify(path.join(dir, 'r3c-chain.json')) + ';',
  'const broadcastFile = ' + JSON.stringify(path.join(dir, 'r3c-broadcasts')) + ';',
  "fs.writeFileSync(countFile, String(Number(fs.readFileSync(countFile, 'utf8')) + 1));",
  "const c = JSON.parse(fs.readFileSync(chainFile, 'utf8'));",
  "if (c.mode === 'already') { console.log('release_status already_released'); process.exit(0); }",
  "if (c.mode === 'legacy') {",
  "  console.log('txid " + r3cTxid + "');",
  "  console.log('valid_until 50500');",
  "  console.error('error: released view is positive but no confirmed VaultReleased yet; not broadcasting, retry later');",
  "  console.log('release_status pending'); process.exit(5);",
  "}",
  "if (c.mode === 'broadcast_error') {",
  "  console.log('txid " + r3cTxid + "');",
  "  console.log('valid_until 50500');",
  "  console.error('error: broadcast failed: connection reset');",
  "  console.log('release_status pending'); process.exit(5);",
  "}",
  "if (c.released) {",
  "  console.log('broadcast none');",
  "  console.log('release_status pending');",
  "  process.exit(5);",
  "}",
  "fs.appendFileSync(broadcastFile, 'sent\\n');",
  "console.log('txid " + r3cTxid + "');",
  "console.log('valid_until 50500');",
  "console.log('sent release txid " + r3cTxid + "');",
  "console.log('release_status pending');",
  "process.exit(5);",
  "",
].join('\n'), { mode: 0o755 });

async function withR3cSigner(body) {
  const original = process.env.RELEASE_CMD;
  process.env.RELEASE_CMD = r3cShim;
  reset();
  const broadcastFile = path.join(dir, 'r3c-broadcasts');
  fs.writeFileSync(broadcastFile, '');
  const r = addRelease({ state: 'pending', releaseTxids: [], validUntil: undefined, attempts: 0 });
  const setChain = (height, mode = 'normal') => {
    chain.logs = height == null ? [] : [releaseLog(r.burnId, height)];
    fs.writeFileSync(path.join(dir, 'r3c-chain.json'), JSON.stringify({ released: height != null, mode }));
  };
  const broadcasts = () => fs.readFileSync(broadcastFile, 'utf8').split('\n').filter(Boolean).length;
  try {
    await body({ r, setChain, broadcasts });
  } finally {
    process.env.RELEASE_CMD = original;
    reset();
  }
}

test('R3-S1: shallow release stays pending; after it reorgs out the next loop broadcasts', async () => {
  await withR3cSigner(async ({ r, setChain, broadcasts }) => {
    setChain(chain.best - 1);
    await submit();
    assert.equal(signerCalls(), 1);
    assert.equal(r.state, 'pending');
    assert.deepEqual(r.releaseTxids, []);
    assert.equal(r.validUntil, undefined);
    assert.equal(broadcasts(), 0);

    // Still shallow: next loop checks again without broadcasting.
    await submit();
    assert.equal(signerCalls(), 2);
    assert.equal(r.state, 'pending');
    assert.equal(broadcasts(), 0);

    // The release disappears. No blocks need to pass for the next loop to retry.
    setChain(null);
    chain.bestId = 'ab'.repeat(32);
    await submit();
    assert.equal(signerCalls(), 3);
    assert.equal(broadcasts(), 1);
    assert.equal(r.state, 'sent');
    assert.deepEqual(r.releaseTxids, [r3cTxid]);
    assert.equal(r.validUntil, 50500);

    // The broadcast transaction is tracked; do not broadcast again.
    chain.tx = () => ({ height: null });
    await submit();
    assert.equal(signerCalls(), 3);
    assert.equal(broadcasts(), 1);
    assert.equal(r.state, 'sent');
  });
});

test('R3-S1: legacy unsent exit 5 is pending, ambiguous broadcast failure stays sent', async () => {
  await withR3cSigner(async ({ r, setChain }) => {
    setChain(null, 'legacy');
    await submit();
    assert.equal(r.state, 'pending');
    assert.deepEqual(r.releaseTxids, []);
    assert.equal(r.validUntil, undefined);

    setChain(null, 'broadcast_error');
    await submit();
    assert.equal(signerCalls(), 2);
    assert.equal(r.state, 'sent');
    assert.deepEqual(r.releaseTxids, [r3cTxid]);
    assert.equal(r.validUntil, 50500);
  });
});

test('R3-S2: already_released becomes final only after the relayer sees 120 confirmations', async () => {
  await withR3cSigner(async ({ r, setChain }) => {
    setChain(chain.best - 118, 'already'); // 119 confirmations
    await submit();
    assert.equal(r.state, 'pending');
    assert.equal(r.submitted, false);

    chain.view = 'malformed';
    await submit();
    assert.equal(signerCalls(), 2);
    assert.equal(r.state, 'pending');
    assert.equal(r.submitted, false);

    chain.view = null;
    setChain(null, 'already');
    await submit();
    assert.equal(signerCalls(), 3);
    assert.equal(r.state, 'pending');

    setChain(chain.best - 119, 'already'); // 120 confirmations
    await submit();
    assert.equal(signerCalls(), 4);
    assert.equal(r.state, 'final_already_released');
    assert.equal(r.submitted, true);

    await submit();
    assert.equal(signerCalls(), 4);
  });
});

test('R3-S2: unverified already_released after a broadcast remains sent', async () => {
  await withR3cSigner(async ({ r, setChain }) => {
    const custom = path.join(dir, 'r3c-sent.sh');
    fs.writeFileSync(custom, [
      '#!/bin/sh',
      'echo txid ' + r3cTxid,
      'echo valid_until 50500',
      'echo release_status already_released',
      '',
    ].join('\n'), { mode: 0o755 });
    process.env.RELEASE_CMD = custom;
    setChain(chain.best - 1);
    await submit();
    assert.equal(r.state, 'sent');
    assert.equal(r.submitted, false);
    assert.deepEqual(r.releaseTxids, [r3cTxid]);
  });
});
