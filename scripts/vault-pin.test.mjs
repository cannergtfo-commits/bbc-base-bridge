import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {pinnedVaultCodeHash} from './vault-pin.mjs';

test('regtest pins with different genesis ids resolve independently; duplicates fail', (t) => {
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bbc-vault-pin-'));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const file=path.join(dir,'pins.json');
 const entry=(name,id,g,c)=>({name,bbc_chain_id:id,bbc_genesis_id:g.repeat(32),evm_chain_id:84532,vault_code_hash:c.repeat(32)});
 const a=entry('a',3149922307,'11','aa'),b=entry('b',3149922307,'22','bb');
 const m=entry('m',3149922305,'33','cc'),n=entry('n',3149922305,'44','dd');
 fs.writeFileSync(file,JSON.stringify({networks:[a,b,m,n]}));
 const get=(id,g)=>pinnedVaultCodeHash(id,g,84532,pathToFileURL(file));
 assert.equal(get(3149922307,a.bbc_genesis_id),a.vault_code_hash);
 assert.equal(get(3149922307,b.bbc_genesis_id),b.vault_code_hash);
 assert.throws(()=>get(3149922307,'55'.repeat(32)),/does not match/);
 assert.throws(()=>get(3149922305,m.bbc_genesis_id),/no single entry/);
 fs.writeFileSync(file,JSON.stringify({networks:[a,b,{...b,name:'duplicate'}]}));
 assert.throws(()=>get(3149922307,b.bbc_genesis_id),/no single entry/);
});
