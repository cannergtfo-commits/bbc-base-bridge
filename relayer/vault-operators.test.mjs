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
    bbc_chain_id: 3149922307,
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

test('R6-4: bech32m operator addresses must match the BBC chain id', () => {
  for (const [chain, hrp] of [[3149922305, 'bbc'], [3149922306, 'tbbc'], [3149922307, 'rbbc']]) {
    const f = fixture();
    const record = JSON.parse(fs.readFileSync(f.recordPath, 'utf8'));
    const save = () => fs.writeFileSync(f.recordPath, JSON.stringify(record));
    const encoded = ops.map((h) => encodeBbcAddress(hrp, '0x' + h));
    record.bbc_chain_id = chain;
    record.operator_bbc = encoded;
    save();
    let r = run(f, encoded.join(','));
    assert.equal(r.code, 0, r.err);

    for (const other of ['bbc', 'tbbc', 'rbbc'].filter((x) => x !== hrp)) {
      const wrong = [...encoded];
      wrong[1] = encodeBbcAddress(other, '0x' + ops[1]);
      r = run(f, wrong.join(','));
      assert.equal(r.code, 2);
      assert.match(r.err, /VAULT_OPERATORS\[1\] has address prefix/);

      record.operator_bbc = wrong;
      save();
      r = run(f, encoded.join(','));
      assert.equal(r.code, 2);
      assert.match(r.err, /record operator_bbc\[1\] has address prefix/);
      record.operator_bbc = encoded;
      save();
    }

    record.vault_bech32m = encodeBbcAddress(hrp === 'bbc' ? 'rbbc' : 'bbc', '0x' + 'ab'.repeat(32));
    save();
    r = run(f, encoded.join(','));
    assert.equal(r.code, 2);
    assert.match(r.err, /vault_bech32m has address prefix/);
  }
});

test('R6-4: missing, unknown or conflicting chain ids fail; raw hex needs no prefix', () => {
  const f = fixture();
  const record = JSON.parse(fs.readFileSync(f.recordPath, 'utf8'));
  const save = () => fs.writeFileSync(f.recordPath, JSON.stringify(record));
  record.bbc_chain_id = 1;
  save();
  let r = run(f, list(ops));
  assert.equal(r.code, 2);
  assert.match(r.err, /unsupported or missing bbc_chain_id/);

  delete record.bbc_chain_id;
  save();
  r = run(f, list(ops));
  assert.equal(r.code, 2);
  assert.match(r.err, /needs bbc_chain_id/);

  const pins = path.join(path.dirname(f.recordPath), 'pins.json');
  fs.writeFileSync(pins, JSON.stringify({ networks: [{
    name: 'regtest', bbc_chain_id: 3149922307, vault_sha256: record.vault_sha256,
  }] }));
  const pinned = () => spawnSync(process.execPath,
    [script, '--wasm', f.wasmPath, '--record', f.recordPath, '--operators', list(ops),
      '--pins', pins, '--network', 'regtest'], { encoding: 'utf8', env: { PATH: process.env.PATH } });
  r = pinned();
  assert.equal(r.status, 0, r.stderr);
  record.bbc_chain_id = 3149922305;
  save();
  r = pinned();
  assert.equal(r.status, 2);
  assert.match(r.stderr, /differs between/);

  delete record.bbc_chain_id;
  record.operator_bbc = ops.map((h) => '0x' + h);
  save();
  r = run(f, record.operator_bbc.join(','));
  assert.equal(r.code, 0, r.err);
});
