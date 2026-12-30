// Round 5: OPERATOR_INDEX startup checks, using the real relayer entry point.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { encodeBbcAddress } from './bech32m.mjs';

const relayer = fileURLToPath(new URL('./relayer.mjs', import.meta.url));
const addr = (b, hrp = 'rbbc') => encodeBbcAddress(hrp, b.repeat(32));
const operators = [addr('a1'), addr('b2'), addr('c3')];

async function freePort() {
  const s = net.createServer();
  await new Promise((resolve) => s.listen(0, '127.0.0.1', resolve));
  const { port } = s.address();
  await new Promise((resolve) => s.close(resolve));
  return port;
}

// undefined override removes that variable.
async function start(overrides = {}, releases = '') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bbc-operator-index-'));
  const port = await freePort();
  const env = {
    PATH: process.env.PATH,
    HOME: dir,
    BBC_RPC: 'http://127.0.0.1:1/rpc',
    BBC_CHAIN_ID: '3149922307',
    BBC_GENESIS_ID: 'ab'.repeat(32),
    VAULT: addr('ab'),
    VAULT_HEX: '0x' + 'ab'.repeat(32),
    TOKEN: '0x' + '11'.repeat(20),
    EVM_CHAIN_ID: '84532',
    EVM_RPC: 'http://127.0.0.1:1',
    EVM_START_BLOCK: '0',
    START_HEIGHT: '0',
    OPERATOR_KEY: '0x' + '01'.repeat(32), // throwaway test key
    ALLOW_PLAINTEXT_OPERATOR_KEY: '1',
    SUBMIT_CLAIMS: '0',
    RELEASE_CMD: releases,
    STATE_FILE: path.join(dir, 'state.json'),
    HOST: '127.0.0.1',
    PORT: String(port),
    RPC_TIMEOUT_MS: '200',
    OPERATOR_INDEX: '1',
    VAULT_OPERATORS: operators.join(','),
    OPERATOR_BBC_ADDRESS: operators[1],
    ...overrides,
  };
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete env[k];
  const child = spawn(process.execPath, [relayer], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d; });
  let exited = false;
  const done = new Promise((resolve) => child.once('close', (code) => { exited = true; resolve(code); }));
  try {
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline && !exited) {
      try {
        const res = await fetch('http://127.0.0.1:' + port + '/status');
        if (res.ok) {
          await res.arrayBuffer();
          return { started: true, stderr };
        }
      } catch {}
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    if (!exited) throw new Error('relayer neither started nor exited: ' + stderr);
    const code = await done;
    return { started: false, code, stderr };
  } finally {
    if (!exited) child.kill('SIGTERM');
    await done;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function refused(r, pattern) {
  assert.equal(r.started, false, r.stderr);
  assert.notEqual(r.code, 0, r.stderr);
  assert.match(r.stderr, pattern);
}

test('OPERATOR_INDEX unset: relayer refuses to start', { timeout: 30000 }, async () => {
  refused(await start({ OPERATOR_INDEX: undefined }), /missing env OPERATOR_INDEX/);
  refused(await start({ OPERATOR_INDEX: undefined }, '/bin/false'), /missing env OPERATOR_INDEX/);
  refused(await start({ OPERATOR_INDEX: '' }), /missing env OPERATOR_INDEX/);
});

test('OPERATOR_INDEX invalid: relayer refuses to start', { timeout: 30000 }, async () => {
  for (const v of ['x', '1.5', ' 1', '1 ', '0x1', '+1', '01']) {
    refused(await start({ OPERATOR_INDEX: v }), /OPERATOR_INDEX must be 0, 1 or 2/);
  }
});

test('OPERATOR_INDEX out of range: relayer refuses to start', { timeout: 30000 }, async () => {
  for (const v of ['-1', '3', '99']) {
    refused(await start({ OPERATOR_INDEX: v }), /OPERATOR_INDEX must be 0, 1 or 2/);
  }
});

test('OPERATOR_INDEX mismatched position: relayer refuses to start', { timeout: 30000 }, async () => {
  refused(await start({ OPERATOR_INDEX: '0' }), /OPERATOR_INDEX 0 does not match OPERATOR_BBC_ADDRESS position 1/);
  refused(await start({ OPERATOR_INDEX: '2' }), /OPERATOR_INDEX 2 does not match OPERATOR_BBC_ADDRESS position 1/);
  refused(await start({ OPERATOR_BBC_ADDRESS: addr('d4') }), /OPERATOR_BBC_ADDRESS is not in VAULT_OPERATORS/);
});

test('missing or malformed pinned operator addresses: relayer refuses to start', { timeout: 30000 }, async () => {
  refused(await start({ VAULT_OPERATORS: undefined }), /missing env VAULT_OPERATORS/);
  refused(await start({ OPERATOR_BBC_ADDRESS: undefined }), /missing env OPERATOR_BBC_ADDRESS/);
  refused(await start({ OPERATOR_BBC_ADDRESS: 'rbbc1bad' }), /invalid BBC address/);
  refused(await start({ VAULT_OPERATORS: operators.slice(0, 2).join(',') }), /three distinct BBC addresses/);
  refused(await start({ VAULT_OPERATORS: [operators[0], operators[1], operators[1]].join(',') }), /three distinct BBC addresses/);
  refused(await start({ OPERATOR_BBC_ADDRESS: addr('b2', 'bbc') }), /does not match BBC_CHAIN_ID/);
});

test('correct OPERATOR_INDEX: relayer starts for each operator position', { timeout: 30000 }, async () => {
  for (const i of [0, 1, 2]) {
    const r = await start({ OPERATOR_INDEX: String(i), OPERATOR_BBC_ADDRESS: operators[i] });
    assert.equal(r.started, true, r.stderr);
  }
});
