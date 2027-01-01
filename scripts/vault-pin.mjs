// INT2-2: read the pinned vault code hash from the single reviewed pins file
// scripts/expected/vault-pins.json, selected by BBC chain id and Base chain id.
import fs from 'node:fs';

const strip = (s) => String(s ?? '').trim().toLowerCase().replace(/^0x/, '');

export function pinnedVaultCodeHash(bbcChainId, genesis, evmChainId, file = new URL('./expected/vault-pins.json', import.meta.url)) {
  const pins = JSON.parse(fs.readFileSync(file, 'utf8'));
  const rows = (pins.networks || []).filter(
    (n) => Number(n.bbc_chain_id) === Number(bbcChainId) && Number(n.evm_chain_id) === Number(evmChainId),
  );
  // Separate regtest chains share a chain id but have different genesis ids.
  // Only regtest may select among multiple entries by genesis; duplicates still fail.
  if (rows.length > 1 && Number(bbcChainId) === 3149922307) {
    const matching = rows.filter((n) => strip(n.bbc_genesis_id) === strip(genesis));
    if (matching.length === 0) {
      throw new Error('pinned genesis for regtest does not match BBC_GENESIS_ID');
    }
    rows.splice(0, rows.length, ...matching);
  }
  if (rows.length !== 1) {
    throw new Error('scripts/expected/vault-pins.json has no single entry for BBC chain ' + bbcChainId + ' and Base chain ' + evmChainId);
  }
  const row = rows[0];
  if (!/^[0-9a-f]{64}$/.test(strip(row.bbc_genesis_id))) {
    throw new Error('genesis for ' + row.name + ' is not pinned yet in scripts/expected/vault-pins.json');
  }
  if (strip(row.bbc_genesis_id) !== strip(genesis)) {
    throw new Error('pinned genesis for ' + row.name + ' does not match BBC_GENESIS_ID');
  }
  const hash = strip(row.vault_code_hash);
  if (!/^[0-9a-f]{64}$/.test(hash)) {
    throw new Error('vault code hash for ' + row.name + ' is not pinned yet in scripts/expected/vault-pins.json');
  }
  return hash;
}
