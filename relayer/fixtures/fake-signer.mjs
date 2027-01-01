#!/usr/bin/env node
//
// Fake BBC release signer — test fixture for relayer.test.mjs (the H-1 release
// state-machine tests). This is NOT a signer: it holds no key and talks to no
// network. It exists only to emulate the CLI contract relayer.mjs expects from
// RELEASE_CMD so the release state machine can be exercised fully offline.
//
// Contract (what relayer.mjs relies on):
//   argv[2]          the release payload — accepted and ignored
//   env FAKE_MODE    the outcome to simulate (see the switch below)
//   env FAKE_COUNTER path to a file holding the invocation count. It is
//                    incremented on every call so each call can emit a distinct
//                    txid (a re-send must produce a second, different txid).
//   stdout           lines the relayer parses with parseSignerOutput():
//                      "txid <64 lowercase hex>"
//                      "valid_until <n>"        (never emitted here)
//                      "release_status <word>"
//   exit code        0 success · 5 pending · 10 dry run
//
// Modes:
//   dry       exit 10, emits nothing parseable            -> release: failed_retryable
//   oldzero   exit 0 + a txid unknown to the node         -> stays 'sent'; not re-sent
//               while it can still be included
//   pending   exit 5 + a fresh txid                       -> 'sent'; tracked, never re-sent
//               while includable
//   confirmed exit 0 + a fresh txid                       -> the fake node then decides
//               confirmed / failed / sent for that txid
//   already   exit 0 + "release_status already_released"  -> final_already_released
//
// 'oldzero' and 'confirmed' emit the same shape (exit 0 + txid); the outcome is
// decided by what the fake node reports for that txid, not by the signer.

import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const mode = process.env.FAKE_MODE ?? '';
const counterPath = process.env.FAKE_COUNTER;

// Count this invocation so repeated calls within one test emit distinct txids.
let n = 0;
if (counterPath) {
  try {
    n = Number.parseInt(readFileSync(counterPath, 'utf8'), 10) || 0;
  } catch {
    n = 0;
  }
  n += 1;
  try {
    writeFileSync(counterPath, String(n));
  } catch {
    // Best effort: a stale counter only affects txid uniqueness, not correctness.
  }
}

// Deterministic, well-formed 64-hex txid that differs per invocation.
const txid = (k) => createHash('sha256').update('bbc-fake-release:' + k).digest('hex');

// Set exitCode and fall through instead of calling process.exit(): stdout is a pipe
// here, and an explicit exit could truncate the write before libuv flushes it.
switch (mode) {
  case 'dry':
    process.stdout.write('DRY_RUN: release would be signed; nothing broadcast\n');
    process.exitCode = 10;
    break;
  case 'already':
    process.stdout.write('release_status already_released\n');
    break;
  case 'pending':
    process.stdout.write('txid ' + txid(n) + '\n');
    process.exitCode = 5;
    break;
  case 'oldzero':
  case 'confirmed':
    process.stdout.write('txid ' + txid(n) + '\n');
    break;
  default:
    process.stderr.write('fake-signer: unknown FAKE_MODE ' + JSON.stringify(mode) + '\n');
    process.exitCode = 1;
    break;
}