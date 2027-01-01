// Offline tests for the Base Sepolia e2e wrappers. Uses mock cast/forge only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Interface, Wallet } from 'ethers';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GENESIS = 'ab'.repeat(32);
const VAULT = '0x' + 'cd'.repeat(32);
const ADMIN = '0x' + '44'.repeat(20);
const GUARDIAN = '0x' + '55'.repeat(20);
const OPS = ['0x' + '11'.repeat(20), '0x' + '22'.repeat(20), '0x' + '33'.repeat(20)];

function run(cmd, args, env) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { env });
    let stdout = '', stderr = '';
    p.stdout.on('data', (d) => { stdout += d; });
    p.stderr.on('data', (d) => { stderr += d; });
    const timer = setTimeout(() => p.kill('SIGKILL'), 20000);
    p.on('error', reject);
    p.on('close', (status) => { clearTimeout(timer); resolve({ status, stdout, stderr, out: stdout + stderr }); });
  });
}

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bbc-e2e-br2-'));
  fs.mkdirSync(path.join(dir, 'repo/e2e'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'repo/evm'));
  fs.mkdirSync(path.join(dir, 'repo/relayer'));
  for (const name of fs.readdirSync(path.join(root, 'e2e'))) {
    const src = path.join(root, 'e2e', name);
    if (fs.statSync(src).isFile() && (name.endsWith('.sh') || name.endsWith('.mjs'))) {
      fs.copyFileSync(src, path.join(dir, 'repo/e2e', name));
    }
  }
  fs.symlinkSync(fs.realpathSync(path.join(root, 'relayer/node_modules')), path.join(dir, 'repo/relayer/node_modules'));
  fs.copyFileSync(path.join(root, 'relayer/package.json'), path.join(dir, 'repo/relayer/package.json'));

  const f = {
    dir,
    repo: path.join(dir, 'repo'),
    params: { vault_hex: VAULT, bbc_chain_id: 3149922307, genesis_id: GENESIS, operator_evm: [...OPS] },
    chain: { chain_id: 3149922307, genesis_id: GENESIS, network: 'regtest' },
    bbcFail: false,
    evmChain: 84532,
    tokenChain: 3149922307,
    tokenVault: VAULT,
    ks: path.join(dir, 'ks.json'),
    pw: path.join(dir, 'ks.pass'),
    log: path.join(dir, 'forge.log'),
    sent: 0,
  };
  f.wallet = Wallet.createRandom(); // throwaway test key
  fs.writeFileSync(f.ks, JSON.stringify({ crypto: {} }), { mode: 0o600 });
  fs.writeFileSync(f.pw, 'throwaway-test-password', { mode: 0o600 });

  const bin = path.join(dir, 'home/.foundry/bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'cast'), [
    '#!/usr/bin/env bash',
    'case "$1" in',
    '  chain-id) echo 84532 ;;',
    '  wallet) echo 0x6666666666666666666666666666666666666666 ;;',
    '  balance) echo 1000000000000000000 ;;',
    '  *) exit 9 ;;',
    'esac', ''
  ].join('\n'), { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'forge'), [
    '#!/usr/bin/env bash',
    'printf "%s|%s|%s|%s|%s|%s|%s\\n" "$BBC_CHAIN_ID" "$BBC_VAULT_HEX" "$BBC_GENESIS_ID" "$ADMIN" "$GUARDIAN" "$TIMELOCK_DELAY" "$*" >> "$MOCK_LOG"',
    "echo 'WrappedBBC deployed at: 0x7777777777777777777777777777777777777777'", ''
  ].join('\n'), { mode: 0o755 });

  const iface = new Interface([
    'function bbcChainId() view returns (uint32)',
    'function bbcVault() view returns (bytes32)',
    'function burnNonce() view returns (uint256)',
    'function balanceOf(address) view returns (uint256)',
  ]);
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const requests = JSON.parse(raw);
    const handle = (q) => {
      let result;
      if (q.method === 'bbc_chainInfo') {
        if (f.bbcFail) return { jsonrpc: '2.0', id: q.id, error: { code: -32000, message: 'unavailable' } };
        result = f.chain;
      } else if (q.method === 'eth_chainId') result = '0x' + f.evmChain.toString(16);
      else if (q.method === 'eth_blockNumber') result = '0x10';
      else if (q.method === 'eth_call') {
        const parsed = iface.parseTransaction({ data: q.params[0].data });
        const values = {
          bbcChainId: [f.tokenChain], bbcVault: [f.tokenVault], burnNonce: [0n], balanceOf: [10n ** 18n],
        };
        result = iface.encodeFunctionResult(parsed.name, values[parsed.name]);
      } else {
        if (q.method.startsWith('eth_send')) f.sent++;
        return { jsonrpc: '2.0', id: q.id, error: { code: -32601, message: 'mock unsupported ' + q.method } };
      }
      return { jsonrpc: '2.0', id: q.id, result };
    };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(Array.isArray(requests) ? requests.map(handle) : handle(requests)));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = 'http://127.0.0.1:' + server.address().port;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  f.env = (overrides = {}) => {
    const e = {
      PATH: process.env.PATH,
      HOME: path.join(dir, 'home'),
      PARAMS: path.join(dir, 'params.json'),
      BASE_SEPOLIA_RPC: url,
      BBC_RPC: url + '/rpc',
      DEPLOYER_KEYSTORE: f.ks,
      DEPLOYER_PASSWORD_FILE: f.pw,
      ADMIN, GUARDIAN,
      SUBMIT_CLAIMS: '0',
      MOCK_LOG: f.log,
      ...overrides,
    };
    for (const [k, v] of Object.entries(e)) if (v === undefined) delete e[k];
    return e;
  };
  f.deploy = async (overrides = {}, rawParams) => {
    fs.writeFileSync(path.join(dir, 'params.json'), rawParams ?? JSON.stringify(f.params));
    fs.rmSync(f.log, { force: true });
    const r = await run('/bin/bash', [path.join(f.repo, 'e2e/deploy-sepolia.sh')], f.env(overrides));
    r.forge = fs.existsSync(f.log) ? fs.readFileSync(f.log, 'utf8') : '';
    return r;
  };
  f.burn = async (overrides = {}, amount = '1000', flags = [], deployOverrides = {}) => {
    fs.writeFileSync(path.join(f.repo, 'e2e/sepolia-deploy.json'), JSON.stringify({
      evm_chain_id: 84532, bbc_chain_id: 3149922307, token: '0x' + '77'.repeat(20),
      vault_hex: VAULT, bbc_genesis_id: GENESIS, ...deployOverrides,
    }));
    return run(process.execPath, [path.join(f.repo, 'e2e/burn.mjs'), '--bbc-to', '0x' + 'ee'.repeat(32), '--amount', amount, ...flags], f.env(overrides));
  };
  return f;
}

function refused(r, pattern) {
  assert.notEqual(r.status, 0, r.out);
  assert.equal(r.forge, '', r.out);
  if (pattern) assert.match(r.out, pattern);
}

test('BR2-1: deploy uses only validated params and stops when parsing fails', async (t) => {
  const f = await fixture(t);
  const stale = { BBC_CHAIN_ID: '3149922305', BBC_VAULT_HEX: '0x' + '99'.repeat(32), BBC_GENESIS_ID: 'stale', OP1: 'stale' };
  const ok = await f.deploy(stale);
  assert.equal(ok.status, 0, ok.out);
  assert.ok(ok.forge.startsWith('3149922307|' + VAULT), ok.forge);

  f.params.bbc_chain_id = 3149922305;
  refused(await f.deploy(stale), /3149922305/);
  f.params.bbc_chain_id = 3149922306;
  refused(await f.deploy(stale));
  f.params.bbc_chain_id = 3149922307;
  refused(await f.deploy(stale, '{invalid'));
  refused(await f.deploy(stale, '[]'));
  f.params.operator_evm = [OPS[0], OPS[0], OPS[2]];
  refused(await f.deploy(stale));
  f.params.operator_evm = [...OPS];
  f.params.vault_hex = '0x' + 'zz'.repeat(32);
  refused(await f.deploy(stale));
  f.params.vault_hex = '0x' + '00'.repeat(32);
  refused(await f.deploy(stale));
});

test('BR2-2: deploy validates genesis against the regtest node and enforces e2e conditions', async (t) => {
  const f = await fixture(t);
  const mainnet = '738bb68601a098ef8b43da612ea0ffd414ddccbb2d5372c822780c050f2991bd';
  for (const g of ['abc', '0x' + '0'.repeat(64), 123, [GENESIS], mainnet, 'ef'.repeat(32)]) {
    f.params.genesis_id = g;
    refused(await f.deploy());
  }
  f.params.genesis_id = '0x' + GENESIS.toUpperCase();
  const ok = await f.deploy();
  assert.equal(ok.status, 0, ok.out);

  f.params.genesis = 'ef'.repeat(32);
  refused(await f.deploy(), /conflicting params/);
  delete f.params.genesis;
  f.params.chain_id = 3149922305;
  refused(await f.deploy(), /conflicting params/);
  delete f.params.chain_id;

  f.chain.genesis_id = 'ef'.repeat(32);
  refused(await f.deploy(), /genesis does not match/);
  f.chain.genesis_id = GENESIS;
  f.chain.chain_id = 3149922305;
  refused(await f.deploy(), /not regtest/);
  f.chain.chain_id = 3149922307;
  f.chain.network = 'mainnet';
  refused(await f.deploy(), /not regtest/);
  f.chain.network = 'regtest';
  f.bbcFail = true;
  refused(await f.deploy(), /cannot read BBC/);
  f.bbcFail = false;

  for (const env of [
    { SUBMIT_CLAIMS: undefined }, { SUBMIT_CLAIMS: '1' }, { SUBMIT_CLAIMS: '' },
    { RELEASE_CMD: '/bin/false' }, { RELEASE_CMD: '' }, { ENABLE_RELEASE_CMD: '1' },
  ]) {
    refused(await f.deploy(env), /SUBMIT_CLAIMS|RELEASE_CMD/);
    const b = await f.burn(env);
    assert.notEqual(b.status, 0, b.out);
    assert.match(b.out, /SUBMIT_CLAIMS|RELEASE_CMD/);
  }
});

test('BR2-2: burn checks deployment, token, genesis and amount; runbook uses only the wrapper', async (t) => {
  const f = await fixture(t);
  const ok = await f.burn();
  assert.equal(ok.status, 0, ok.out);
  for (const amount of ['0', '-1', '1.5', '0x10', String(1n << 128n)]) {
    assert.notEqual((await f.burn({}, amount)).status, 0);
  }
  // Round 6: caps removed, so an amount above the old 100 BBC limit is accepted.
  assert.equal((await f.burn({}, String(100n * 10n ** 18n + 1n))).status, 0);
  assert.notEqual((await f.burn({}, '1000', [], { evm_chain_id: 8453 })).status, 0);
  assert.notEqual((await f.burn({}, '1000', [], { bbc_chain_id: 3149922305 })).status, 0);
  assert.notEqual((await f.burn({}, '1000', [], { bbc_genesis_id: 'ef'.repeat(32) })).status, 0);
  f.tokenChain = 3149922305;
  assert.match((await f.burn()).out, /bbcChainId mismatch/);
  f.tokenChain = 3149922307;
  f.tokenVault = '0x' + '99'.repeat(32);
  assert.match((await f.burn()).out, /bbcVault mismatch/);
  f.tokenVault = VAULT;
  f.evmChain = 8453;
  assert.notEqual((await f.burn()).status, 0);
  assert.equal(f.sent, 0);

  const runbook = fs.readFileSync(path.join(root, 'docs/BASE-SEPOLIA-E2E.md'), 'utf8');
  assert.doesNotMatch(runbook, /forge\s+script/);
  assert.match(runbook, /e2e\/deploy-sepolia\.sh --broadcast/);
});

test('BR2-3: e2e scripts require 0600 keystore and password files', async (t) => {
  const f = await fixture(t);
  const { readE2eKeystore } = await import('../e2e/common.mjs');
  const encrypted = f.wallet.encryptSync('throwaway-test-password', { scrypt: { N: 1024 } });
  fs.writeFileSync(f.ks, encrypted);

  const ok = await f.deploy();
  assert.equal(ok.status, 0, ok.out);

  for (const file of [f.ks, f.pw]) {
    for (const mode of [0o644, 0o640, 0o660, 0o700, 0o400]) {
      fs.chmodSync(file, mode);
      refused(await f.deploy(), /0600/);
      assert.throws(() => readE2eKeystore(f.ks, f.pw), /0600/);
      const b = await f.burn({}, '1000', ['--broadcast']);
      assert.notEqual(b.status, 0);
      assert.match(b.out, /0600/);
    }
    fs.chmodSync(file, 0o600);
  }

  const link = path.join(f.dir, 'link.pass');
  fs.symlinkSync(f.pw, link);
  refused(await f.deploy({ DEPLOYER_PASSWORD_FILE: link }), /0600/);
  assert.throws(() => readE2eKeystore(f.ks, link));

  fs.writeFileSync(f.pw, 'throwaway-test-password\r\n');
  const loaded = readE2eKeystore(f.ks, f.pw);
  assert.equal(loaded.password, 'throwaway-test-password');
  assert.equal(Wallet.fromEncryptedJsonSync(loaded.json, loaded.password).address, f.wallet.address);

  const unpaired = await f.burn({ HOLDER_KEYSTORE: f.ks }, '1000', ['--broadcast']);
  assert.match(unpaired.out, /must be set together/);

  fs.writeFileSync(f.ks, JSON.stringify({ notEncrypted: true }));
  refused(await f.deploy(), /encrypted keystore/);
  assert.throws(() => readE2eKeystore(f.ks, f.pw), /encrypted keystore/);
  assert.equal(f.sent, 0);
});

test('BR2-4: deploy refuses zero or invalid timelock delay and requires explicit admin and guardian', async (t) => {
  const f = await fixture(t);
  const ok = await f.deploy();
  assert.equal(ok.status, 0, ok.out);
  assert.equal(ok.forge.split('|').slice(3, 6).join('|'), [ADMIN, GUARDIAN, '60'].join('|'));

  for (const delay of ['0', '00', '', '-1', '1.5', 'abc']) {
    refused(await f.deploy({ TIMELOCK_DELAY: delay }), /TIMELOCK_DELAY/);
  }
  for (const name of ['ADMIN', 'GUARDIAN']) {
    for (const value of [undefined, '', '0x' + '00'.repeat(20), 'not-an-address']) {
      refused(await f.deploy({ [name]: value }), new RegExp(name + ' must be set explicitly'));
    }
  }
});
