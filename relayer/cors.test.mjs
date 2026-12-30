// CORS tests against a local relayer process; no external network.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { encodeBbcAddress } from './bech32m.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function freePort() {
  const s = net.createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const port = s.address().port;
  await new Promise((r) => s.close(r));
  return port;
}

async function start(t, overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bbc-cors-'));
  const port = await freePort();
  const vault = '0x' + 'ab'.repeat(32);
  const env = {
    PATH: process.env.PATH,
    HOME: dir,
    BBC_RPC: 'http://127.0.0.1:1/rpc',
    BBC_CHAIN_ID: '3149922307',
    BBC_GENESIS_ID: 'ab'.repeat(32),
    VAULT: encodeBbcAddress('rbbc', vault),
    VAULT_HEX: vault,
    TOKEN: '0x' + '11'.repeat(20),
    EVM_CHAIN_ID: '84532',
    EVM_RPC: 'http://127.0.0.1:1',
    EVM_START_BLOCK: '0',
    START_HEIGHT: '0',
    OPERATOR_KEY: '0x' + '01'.repeat(32), // throwaway test key
    ALLOW_PLAINTEXT_OPERATOR_KEY: '1',
    OPERATOR_INDEX: '0',
    VAULT_OPERATORS: ['a1', 'b2', 'c3'].map((b) => encodeBbcAddress('rbbc', b.repeat(32))).join(','),
    OPERATOR_BBC_ADDRESS: encodeBbcAddress('rbbc', 'a1'.repeat(32)),
    SUBMIT_CLAIMS: '0',
    ENABLE_RELEASE_CMD: '0',
    STATE_FILE: path.join(dir, 'state.json'),
    HOST: '127.0.0.1',
    PORT: String(port),
    ...overrides,
  };
  const child = spawn(process.execPath, [path.join(root, 'relayer/relayer.mjs')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  child.stdout.on('data', (d) => { logs += d; });
  child.stderr.on('data', (d) => { logs += d; });
  t.after(async () => {
    if (child.exitCode === null) {
      const exited = new Promise((r) => child.once('exit', r));
      child.kill('SIGKILL');
      await exited;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const base = 'http://127.0.0.1:' + port;
  for (let i = 0; i < 100; i++) {
    try {
      await fetch(base + '/status');
      return base;
    } catch {
      if (child.exitCode !== null) throw new Error('relayer exited: ' + logs);
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  throw new Error('relayer did not start: ' + logs);
}

async function get(base, route, origin) {
  return fetch(base + route, { headers: origin === undefined ? {} : { origin } });
}

test('BR2-5: legacy endpoints do not send wildcard CORS; claims use an exact allowlist', async (t) => {
  const base = await start(t);
  const claims = '/claims/0x' + '22'.repeat(20);
  for (const origin of ['https://bridge.blazarforce.net', 'https://nft.blazarforce.net']) {
    const r = await get(base, claims, origin);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('access-control-allow-origin'), origin);
    assert.equal(r.headers.get('access-control-allow-credentials'), null);
    assert.equal(r.headers.get('vary'), 'Origin');
    const bad = await get(base, '/claims/bad', origin);
    assert.equal(bad.status, 400);
    assert.equal(bad.headers.get('access-control-allow-origin'), origin);

    const status = await get(base, '/status', origin);
    assert.equal(status.status, 200);
    assert.equal(status.headers.get('access-control-allow-origin'), null);
  }
  for (const origin of [
    undefined, 'null', '*', 'https://evil.example', 'https://bridge.blazarforce.net.evil.example',
    'http://bridge.blazarforce.net', 'http://localhost:8787', 'http://127.0.0.1:8787',
  ]) {
    for (const route of [claims, '/status']) {
      const r = await get(base, route, origin);
      assert.equal(r.status, 200); // server-to-server reads remain available
      assert.equal(r.headers.get('access-control-allow-origin'), null, String(origin));
      assert.equal(r.headers.get('access-control-allow-credentials'), null);
    }
  }
});

test('BR2-5: development loopback CORS requires an explicit flag and is disabled on mainnet', async (t) => {
  const base = await start(t, { RELAYER_DEV_CORS: '1' });
  const claims = '/claims/0x' + '22'.repeat(20);
  for (const origin of ['http://localhost', 'http://localhost:8781', 'http://127.0.0.1:8782']) {
    assert.equal((await get(base, claims, origin)).headers.get('access-control-allow-origin'), origin);
    assert.equal((await get(base, '/status', origin)).headers.get('access-control-allow-origin'), null);
  }
  for (const origin of [
    'http://localhost.evil.example', 'http://localhost:65536', 'http://localhost:0',
    'https://localhost:8781', 'http://localhost:8781/path',
  ]) {
    assert.equal((await get(base, claims, origin)).headers.get('access-control-allow-origin'), null);
  }

  const main = await start(t, { RELAYER_DEV_CORS: '1', EVM_CHAIN_ID: '8453' });
  assert.equal((await get(main, claims, 'http://localhost:8781')).headers.get('access-control-allow-origin'), null);
});
