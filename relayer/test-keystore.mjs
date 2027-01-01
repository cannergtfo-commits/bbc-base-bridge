// Test helper (BR1-4): the relayer no longer accepts a plaintext OPERATOR_KEY, so tests load
// a throwaway encrypted V3 keystore holding the old test key 0x01..01. Generated once per
// test process into a private temp dir. Never a real key.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Wallet } from 'ethers';

export const TEST_OPERATOR_PRIVATE_KEY = '0x' + '01'.repeat(32);

let cached;
export function testKeystore() {
  if (cached) return cached;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bbc-relayer-test-ks-'));
  const ks = path.join(dir, 'operator.json');
  const pw = path.join(dir, 'operator.pass');
  fs.writeFileSync(ks, new Wallet(TEST_OPERATOR_PRIVATE_KEY).encryptSync('test-only-password'), { mode: 0o600 });
  fs.writeFileSync(pw, 'test-only-password\n', { mode: 0o600 });
  fs.chmodSync(ks, 0o600);
  fs.chmodSync(pw, 0o600);
  cached = { OPERATOR_KEYSTORE_FILE: ks, OPERATOR_KEYSTORE_PASSWORD_FILE: pw };
  return cached;
}
