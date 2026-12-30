import {checkPostLaunchWindDown} from './verify.mjs';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import {E,ROOT,encodeBbcAddress,prepare,vaultCodeHash,sha,MAINNET_GENESIS} from './common.mjs';
import {checkMainnetConfirmation,confirmation} from './deploy.mjs';

const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bridge-launch-test-'));
test.after(()=>fs.rmSync(dir,{recursive:true,force:true}));

// Public fixtures only; no private keys are generated or stored.
function fixture(chainId=8453){
 const mainnet=chainId===8453;
 const hrp=mainnet?'bbc':'rbbc';
 const addr=n=>E.getAddress('0x'+E.id('fixture-evm-'+n).slice(-40));
 const b=n=>'0x'+E.id('fixture-bbc-'+n).slice(2);
 const ops=[1,2,3].map(b);
 let source=fs.readFileSync(path.join(ROOT,'vault/src/lib.rs'),'utf8');
 const arr=ops.map(h=>'['+Array.from(Buffer.from(h.slice(2),'hex')).join(',')+']').join(',');
 source=source.replace('const OPERATORS: [Addr; 3] = [[0; 32]; 3];','const OPERATORS: [Addr; 3] = ['+arr+'];');
 const wasm=Buffer.concat([Buffer.from([0,97,115,109,1,0,0,0]),...ops.map(h=>Buffer.from(h.slice(2),'hex'))]);
 const genesis=mainnet?MAINNET_GENESIS:b('genesis');
 const cfg={bbc_chain_id:mainnet?3149922305:3149922307,genesis_id:genesis,vault_hex:b('vault'),
  vault_code_hash:vaultCodeHash(wasm),vault_sha256:'0x'+sha(wasm),
  operator_evm:[1,2,3].map(n=>addr('op'+n)),operator_bbc:ops.map(h=>encodeBbcAddress(hrp,h)),
  threshold:2};
 const sub=fs.mkdtempSync(path.join(dir,'case-'));
 fs.writeFileSync(path.join(sub,'vault.rs'),source);
 fs.writeFileSync(path.join(sub,'vault.wasm'),wasm);
 fs.writeFileSync(path.join(sub,'vault.json'),JSON.stringify(cfg));
 return {CHAIN_ID:String(chainId),SAFE_OWNERS:[1,2,3].map(n=>addr('owner'+n)).join(','),SAFE_THRESHOLD:'2',
  GUARDIAN:addr('guardian'),TIMELOCK_DELAY:'172800',
  OPERATORS:cfg.operator_evm.join(','),OPERATOR_THRESHOLD:'2',VAULT_OPERATORS:cfg.operator_bbc.join(','),
  VAULT_CONFIG:path.join(sub,'vault.json'),VAULT_SOURCE:path.join(sub,'vault.rs'),VAULT_WASM:path.join(sub,'vault.wasm'),
  BBC_VAULT:cfg.vault_hex,BBC_GENESIS_ID:genesis,DEPLOYER:addr('deployer')};
}
const prep=e=>prepare(e,{build:false});

test('accepts matching mainnet and Sepolia launch configurations',async()=>{
 for(const id of [8453,84532]){
  const c=await prep(fixture(id));
  assert.equal(c.params.chainId,id);
  assert.deepEqual(c.params.emergencyLimits,{mint:'0',burn:'0',windowSeconds:86400});
  assert.deepEqual(c.params.windDown,{initial:false,cutoff:'next-lock-nonce',permanent:true});
  assert.equal('perTxCap' in c.params,false);
  assert.equal('dailyCap' in c.params,false);
 }
});
test('fails closed when any required input is missing or empty',async()=>{
 const e=fixture();
 for(const k of Object.keys(e)){
  const x={...e};delete x[k];
  await assert.rejects(prep(x),/missing required input/,k);
  await assert.rejects(prep({...e,[k]:''}),/missing required input/,k);
 }
});
test('rejects wrong chains, obsolete caps, operators, thresholds and deployer privileges',async()=>{
 const e=fixture();
 const bad=[
  {CHAIN_ID:'1'},{CHAIN_ID:'08453'},{CHAIN_ID:'84532'},
  {PER_TX_CAP:'11'},{DAILY_CAP:'1000'},{PER_TX_CAP:'0'},
  {OPERATOR_THRESHOLD:'3'},{OPERATORS:e.OPERATORS.split(',').reverse().join(',')},
  {VAULT_OPERATORS:e.VAULT_OPERATORS.split(',').reverse().join(',')},
  {TIMELOCK_DELAY:'0'},{SAFE_THRESHOLD:'1'},{SAFE_THRESHOLD:'4'},
  {GUARDIAN:e.DEPLOYER},{GUARDIAN:e.OPERATORS.split(',')[0]},
  {DEPLOYER:e.SAFE_OWNERS.split(',')[0]},
  {DEPLOYER:'0x441e7a2560cf5894bEF43BAF9b159D12Bb581f46'},
  {BBC_GENESIS_ID:'0x'+'11'.repeat(32)},
  {VAULT_SOURCE:path.join(ROOT,'vault/src/lib.rs')}
 ];
 for(const change of bad)await assert.rejects(prep({...e,...change}),undefined,JSON.stringify(change));
});
test('mainnet confirmation is bound to the chain and parameters',async()=>{
 const e=fixture();
 const c=await prep(e);
 assert.throws(()=>checkMainnetConfirmation(c,{}),/mainnet broadcast refused/);
 assert.throws(()=>checkMainnetConfirmation(c,{CONFIRM_MAINNET:'yes'}),/mainnet broadcast refused/);
 assert.throws(()=>checkMainnetConfirmation(c,{CONFIRM_MAINNET:confirmation(84532,c.paramsHash)}),/mainnet broadcast refused/);
 assert.doesNotThrow(()=>checkMainnetConfirmation(c,{CONFIRM_MAINNET:confirmation(8453,c.paramsHash)}));
 const changed=await prep({...e,TIMELOCK_DELAY:'259200'});
 assert.notEqual(changed.paramsHash,c.paramsHash);
 assert.throws(()=>checkMainnetConfirmation(changed,{CONFIRM_MAINNET:confirmation(8453,c.paramsHash)}),/mainnet broadcast refused/);
});

test('rejects an old vault configuration that still declares caps',async()=>{ 
 const e=fixture();
 const cfg=JSON.parse(fs.readFileSync(e.VAULT_CONFIG,'utf8'));
 fs.writeFileSync(e.VAULT_CONFIG,JSON.stringify({...cfg,max_lock:'100'}));
 await assert.rejects(prep(e),/obsolete/);
 fs.writeFileSync(e.VAULT_CONFIG,JSON.stringify(cfg));
 fs.appendFileSync(e.VAULT_SOURCE,String.fromCharCode(10)+'pub const MAX_LOCK: u128 = 100;'+String.fromCharCode(10));
 await assert.rejects(prep(e),/VAULT_SOURCE differs/);
});

test('rejects the previous vault source that has no wind-down',async(t)=>{
 const e=fixture();
 if (!fs.existsSync(path.join(ROOT,'.git'))) {
  t.skip('git history is unavailable');
  return;
 }
 try {
  execFileSync('git',['cat-file','-e','c432960^{commit}'],{cwd:ROOT,stdio:'ignore'});
 } catch {
  t.skip('previous vault source commit is unavailable');
  return;
 }
 const previous=execFileSync('git',['show','c432960:vault/src/lib.rs'],{cwd:ROOT,encoding:'utf8'});
 const current=fs.readFileSync(e.VAULT_SOURCE,'utf8');
 const marker='const OPERATORS: [Addr; 3] = ';
 const start=current.indexOf(marker)+marker.length;
 const operators=current.slice(start,current.indexOf(';',start));
 const replacement=previous.replace(marker+'[[0; 32]; 3];',marker+operators+';');
 fs.writeFileSync(e.VAULT_SOURCE,replacement);
 await assert.rejects(prep(e),/VAULT_SOURCE differs/);
});

test('mainnet requires a timelock delay of at least 48 hours; Sepolia may use less',async()=>{
 const e=fixture(8453);
 for(const delay of ['1','60','86400','172799'])
  await assert.rejects(prep({...e,TIMELOCK_DELAY:delay}),/at least 172800/);
 for(const delay of ['172800','259200']){
  const c=await prep({...e,TIMELOCK_DELAY:delay});
  assert.equal(c.params.timelockDelay,delay);
 }
 const sepolia=await prep({...fixture(84532),TIMELOCK_DELAY:'60'});
 assert.equal(sepolia.params.timelockDelay,'60');
});

test('post-launch verification requires the Base and vault wind-down states and cutoffs to match',()=>{
 assert.equal(checkPostLaunchWindDown(false,0n,{active:false,cutoffNonce:'0'}).ok,true);
 assert.equal(checkPostLaunchWindDown(true,0n,{active:true,cutoffNonce:'0'}).ok,true);
 assert.equal(checkPostLaunchWindDown(true,3n,{active:true,cutoffNonce:'3'}).ok,true);
 assert.equal(checkPostLaunchWindDown(true,2n,{active:true,cutoffNonce:'3'}).ok,false);
 assert.equal(checkPostLaunchWindDown(true,4n,{active:true,cutoffNonce:'3'}).ok,false);
 assert.equal(checkPostLaunchWindDown(false,0n,{active:true,cutoffNonce:'0'}).ok,false);
 assert.equal(checkPostLaunchWindDown(true,0n,{active:false,cutoffNonce:'0'}).ok,false);
});
