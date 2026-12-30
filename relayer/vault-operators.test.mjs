// R5-7: VAULT_OPERATORS must match the operators compiled into the pinned vault wasm and the deployment record.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { encodeBbcAddress } from './bech32m.mjs';

const script = fileURLToPath(new URL('../scripts/check-vault-operators.mjs', import.meta.url));
const ops = ['3b', 'df', '76'].map((b) => b.repeat(32));

function fixture({ wasmOps = ops, recordOps = ops, sha } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bbc-vault-ops-'));
  const wasm = Buffer.concat([Buffer.from('wasm-prefix'), ...wasmOps.map((h) => Buffer.from(h, 'hex')), Buffer.from('tail')]);
  const wasmPath = path.join(dir, 'vault.wasm');
  fs.writeFileSync(wasmPath, wasm);
  const record = {
    vault_sha256: sha ?? crypto.createHash('sha256').update(wasm).digest('hex'),
    operator_bbc: recordOps.map((h) => encodeBbcAddress('rbbc', '0x' + h)),
  };
  const recordPath = path.join(dir, 'record.json');
  fs.writeFileSync(recordPath, JSON.stringify(record));
  return { wasmPath, recordPath };
}

function run(f, operators) {
  const r = spawnSync(process.execPath, [script, '--wasm', f.wasmPath, '--record', f.recordPath], {
    env: { PATH: process.env.PATH, ...(operators === undefined ? {} : { VAULT_OPERATORS: operators }) },
    encoding: 'utf8',
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
const list = (hs) => hs.map((h) => encodeBbcAddress('rbbc', '0x' + h)).join(',');

test('R5-7: matching VAULT_OPERATORS, compiled wasm and record pass', () => {
  const r = run(fixture(), list(ops));
  assert.equal(r.code, 0, r.err);
  assert.equal(JSON.parse(r.out).ok, true);
});

test('R5-7: swapped, wrong, missing or unpinned inputs fail', () => {
  let r = run(fixture(), list([ops[1], ops[0], ops[2]]));
  assert.equal(r.code, 2);
  assert.match(r.err, /does not match the operator compiled/);

  r = run(fixture(), list([ops[0], ops[1], '99'.repeat(32)]));
  assert.equal(r.code, 2);

  r = run(fixture(), undefined);
  assert.equal(r.code, 2);
  assert.match(r.err, /VAULT_OPERATORS is not set/);

  r = run(fixture({ recordOps: [ops[0], ops[2], ops[1]] }), list(ops));
  assert.equal(r.code, 2);
  assert.match(r.err, /consecutive/);

  r = run(fixture({ sha: '00'.repeat(32) }), list(ops));
  assert.equal(r.code, 2);
  assert.match(r.err, /sha256/);
});
