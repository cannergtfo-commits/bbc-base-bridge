// INT2-1: releases run only when RELEASE_CMD is set AND ENABLE_RELEASE_CMD=1.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { encodeBbcAddress } from './bech32m.mjs';
import { testKeystore } from './test-keystore.mjs';

const vaultHex = '0x' + 'ab'.repeat(32);
const ops = ['a1', 'b2', 'c3'].map((b) => encodeBbcAddress('bbc', b.repeat(32)));

function startup(overrides) {
  const env = {
    PATH: process.env.PATH,
    BBC_RPC: 'http://bbc.invalid/rpc',
    BBC_CHAIN_ID: '3149922305',
    BBC_GENESIS_ID: '9e'.repeat(32),
    VAULT: encodeBbcAddress('bbc', vaultHex),
    VAULT_HEX: vaultHex,
    TOKEN: '0x' + '11'.repeat(20),
    EVM_CHAIN_ID: '84532',
    START_HEIGHT: '100',
    EVM_RPC: 'http://evm.invalid',
    EVM_START_BLOCK: '0',
    STATE_FILE: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bbc-gate-')), 'state.json'),
    OPERATOR_INDEX: '0',
    VAULT_OPERATORS: ops.join(','),
    OPERATOR_BBC_ADDRESS: ops[0],
    ...testKeystore(),
    ...overrides,
  };
  for (const [k, v] of Object.entries(overrides)) if (v === undefined) delete env[k];
  const r = spawnSync(process.execPath, ['-e', "import('./relayer.mjs').then(() => console.log('STARTED'))"], {
    cwd: path.dirname(new URL(import.meta.url).pathname), env, encoding: 'utf8', timeout: 20000,
  });
  return { ok: r.status === 0 && r.stdout.includes('STARTED'), err: r.stderr };
}

test('INT2-1: ENABLE_RELEASE_CMD must be 0, 1 or unset', () => {
  assert.equal(startup({ ENABLE_RELEASE_CMD: '1', RELEASE_CMD: '/bin/true' }).ok, true);
  assert.equal(startup({ ENABLE_RELEASE_CMD: '0' }).ok, true);
  assert.equal(startup({}).ok, true);
  const bad = startup({ ENABLE_RELEASE_CMD: 'yes' });
  assert.equal(bad.ok, false);
  assert.match(bad.err, /ENABLE_RELEASE_CMD must be 0, 1 or unset/);
});

import { spawn } from 'node:child_process';
import net from 'node:net';

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

async function bootLog(overrides) {
  const port = await freePort();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bbc-gate-boot-'));
  const env = {
    PATH: process.env.PATH,
    BBC_RPC: 'http://127.0.0.1:1/rpc',
    BBC_CHAIN_ID: '3149922305',
    BBC_GENESIS_ID: '9e'.repeat(32),
    VAULT: encodeBbcAddress('bbc', vaultHex),
    VAULT_HEX: vaultHex,
    TOKEN: '0x' + '11'.repeat(20),
    EVM_CHAIN_ID: '84532',
    START_HEIGHT: '100',
    EVM_RPC: 'http://127.0.0.1:1',
    EVM_START_BLOCK: '0',
    STATE_FILE: path.join(dir, 'state.json'),
    OPERATOR_INDEX: '0',
    VAULT_OPERATORS: ops.join(','),
    OPERATOR_BBC_ADDRESS: ops[0],
    PORT: String(port),
    HOST: '127.0.0.1',
    RPC_TIMEOUT_MS: '200',
    ...testKeystore(),
    ...overrides,
  };
  const child = spawn(process.execPath, [path.join(path.dirname(new URL(import.meta.url).pathname), 'relayer.mjs')], {
    env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const deadline = Date.now() + 8000;
  while (!/releases (ENABLED|DISABLED)/.test(out) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
  }
  child.kill('SIGTERM');
  await new Promise((r) => child.on('close', r));
  return out;
}

test('INT2-1: startup logs whether releases are enabled', { timeout: 30000 }, async () => {
  assert.match(await bootLog({ RELEASE_CMD: '/bin/true', ENABLE_RELEASE_CMD: '1' }), /releases ENABLED/);
  assert.match(await bootLog({ RELEASE_CMD: '/bin/true', ENABLE_RELEASE_CMD: '0' }), /releases DISABLED: RELEASE_CMD is set but ENABLE_RELEASE_CMD is not 1/);
  assert.match(await bootLog({ RELEASE_CMD: '/bin/true' }), /releases DISABLED/);
  assert.match(await bootLog({ ENABLE_RELEASE_CMD: '1' }), /releases DISABLED: ENABLE_RELEASE_CMD=1 but RELEASE_CMD is unset/);
  assert.match(await bootLog({}), /releases DISABLED/);
});

test('INT2-1: submit does not run RELEASE_CMD unless ENABLE_RELEASE_CMD=1', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bbc-gate-submit-'));
  const marker = path.join(dir, 'called');
  const shim = path.join(dir, 'signer.sh');
  fs.writeFileSync(shim, '#!/bin/sh\ntouch ' + marker + '\nexit 10\n', { mode: 0o755 });
  Object.assign(process.env, {
    BBC_RPC: 'http://bbc.invalid/rpc',
    BBC_CHAIN_ID: '3149922305',
    BBC_GENESIS_ID: '9e'.repeat(32),
    VAULT: encodeBbcAddress('bbc', vaultHex),
    VAULT_HEX: vaultHex,
    TOKEN: '0x' + '11'.repeat(20),
    EVM_CHAIN_ID: '84532',
    START_HEIGHT: '100',
    EVM_RPC: 'http://evm.invalid',
    EVM_START_BLOCK: '0',
    STATE_FILE: path.join(dir, 'state.json'),
    OPERATOR_INDEX: '0',
    VAULT_OPERATORS: ops.join(','),
    OPERATOR_BBC_ADDRESS: ops[0],
    RELEASE_CMD: shim,
    ...testKeystore(),
  });
  delete process.env.ENABLE_RELEASE_CMD;
  const { submit, state, computeBurnId } = await import('./relayer.mjs');
  const burnId = computeBurnId(7n);
  const pending = () => {
    state.releases = {
      [burnId.toLowerCase()]: {
        burnNonce: '7', burnId, bbcTo: '0x' + 'cc'.repeat(32), amount: String(10n ** 18n),
        payload: burnId.slice(2) + 'cc'.repeat(32) + '00'.repeat(16), state: 'pending',
        releaseTxids: [], receiptStatus: null, submitted: false, attempts: 0,
      },
    };
  };
  pending();
  await submit();
  assert.equal(fs.existsSync(marker), false, 'RELEASE_CMD ran while ENABLE_RELEASE_CMD was unset');
  process.env.ENABLE_RELEASE_CMD = '0';
  await submit();
  assert.equal(fs.existsSync(marker), false, 'RELEASE_CMD ran while ENABLE_RELEASE_CMD=0');
  process.env.ENABLE_RELEASE_CMD = '1';
  await submit();
  assert.equal(fs.existsSync(marker), true, 'RELEASE_CMD did not run with both settings');
});
