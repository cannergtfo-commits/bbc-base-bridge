import test from 'node:test';
import assert from 'node:assert/strict';
import {decodeWindDown,decodeWindDownStatus} from '../relayer/wind-down.mjs';
import {generate,parseArgs,correctionCutoff} from './winddown-calldata.mjs';
import {E,hash,encodeBbcAddress} from './common.mjs';

function enc(active,nonce=2n,height=500n){
 const b=Buffer.alloc(17);b[0]=active;b.writeBigUInt64LE(nonce,1);b.writeBigUInt64LE(height,9);return b.toString('hex');
}
test('decoder reads little-endian fields and rejects malformed or inactive values',()=>{
 assert.deepEqual(decodeWindDown(enc(1,0x010203n,0x0405n)),{active:true,cutoffNonce:0x010203n,cutoffHeight:0x0405n});
 assert.deepEqual(decodeWindDown('0x'+enc(1,0n,5n)),{active:true,cutoffNonce:0n,cutoffHeight:5n});
 assert.equal(decodeWindDown(Buffer.from(enc(1),'hex')).cutoffNonce,2n);
 for(const bad of [undefined,null,1,'',enc(1).slice(2),enc(1)+'00',enc(1)+'0','zz'.repeat(17),Buffer.alloc(16),Buffer.alloc(18),enc(0,0n,0n),enc(0),enc(2)])
  assert.throws(()=>decodeWindDown(bad));
 assert.equal(decodeWindDownStatus(enc(0,0n,0n)).active,false);
});

const vault='0x'+'11'.repeat(32),bech=encodeBbcAddress('rbbc','0x'+'11'.repeat(32));
const codeHash='0x'+'22'.repeat(32),genesis='0x'+'33'.repeat(32),blockId='0x'+'44'.repeat(32);
const a=n=>E.getAddress('0x'+n.toString(16).padStart(40,'0'));
const ti=new E.Interface([
 'function enterWindDown(uint256)','function raiseCutoff(uint256)',
 'function windDown() view returns(bool)','function windDownCutoffNonce() view returns(uint256)',
 'function bbcVault() view returns(bytes32)','function bbcChainId() view returns(uint32)',
 'function getMinDelay() view returns(uint256)'
]);
function fixture(){
 const p={chainId:84532,bbcChainId:3149922307,bbcNetwork:'regtest',bbcGenesis:genesis,bbcVault:vault,bbcVaultBech32m:bech,vaultCodeHash:codeHash,guardian:a(1)};
 const record={status:'complete',chainId:84532,simulation:false,params:p,paramsHash:hash(p),addresses:{safe:a(2),timelock:a(3),token:a(4)}};
 const s={view:enc(1),tip:619,bound:vault,active:false,current:0n,codeHash,event:null,blockChanges:false,blocks:0,guard:true};
 const mock=async(url,m,args=[])=>{
  if(m==='bbc_chainInfo')return {chain_id:p.bbcChainId,network:'regtest',genesis_id:genesis,best_height:s.tip,finality:{recommended_confirmations:120,reorg_guard_enforced:s.guard}};
  if(m==='bbc_getAccount')return {code_hash:s.codeHash};
  if(m==='bbc_call')return {ok:true,output:s.view};
  if(m==='bbc_getBlock'){s.blocks++;return {height:500,id:s.blockChanges&&s.blocks>1?'0x'+'55'.repeat(32):blockId};}
  if(m==='bbc_getLogs'){
   if(s.event===false)return {items:[],next_cursor:null};
   return {items:[{topic:Buffer.from('VaultWoundDown').toString('hex').padEnd(64,'0'),data:s.view.slice(2),contract:bech,height:500,block_id:blockId,txid:'66'.repeat(32)}],next_cursor:null};
  }
  if(m==='eth_chainId')return '0x'+p.chainId.toString(16);
  if(m==='eth_call'){
   const f=ti.parseTransaction({data:args[0].data}).name;
   const values={bbcVault:s.bound,bbcChainId:p.bbcChainId,windDown:s.active,windDownCutoffNonce:s.current,getMinDelay:60n};
   return ti.encodeFunctionResult(f,[values[f]]);
  }
  throw new Error('unexpected method '+m);
 };
 return {record,s,run:(args={}, )=>generate(record,{raise:false,requested:null,wait:false,...args},{BBC_RPC:'bbc'},{rpc:mock})};
}
test('helper generates exact entry calldata only after finality',async()=>{
 const f=fixture();
 const r=await f.run();
 assert.equal(r.transaction.to,a(4));
 assert.equal(r.transaction.data,ti.encodeFunctionData('enterWindDown',[2n]));
 assert.equal(r.transaction.data,E.id('enterWindDown(uint256)').slice(0,10)+'0'.repeat(63)+'2');
 assert.equal(r.confirmations,120);
 for(const change of [
  s=>s.tip=618,s=>s.view=enc(0,0n,0n),s=>s.view+='00',s=>s.codeHash='0x'+'77'.repeat(32),
  s=>s.bound='0x'+'88'.repeat(32),s=>s.event=false,s=>s.blockChanges=true,s=>s.guard=false,s=>s.active=true
 ]){
  const x=fixture();change(x.s);await assert.rejects(x.run());
 }
 const tampered=fixture();tampered.record.params.bbcVault='0x'+'99'.repeat(32);await assert.rejects(tampered.run());
});
test('helper correction never exceeds the vault cutoff and must increase',async()=>{
 const f=fixture();f.s.active=true;f.s.current=1n;
 const r=await f.run(parseArgs(['d.json','--raise']));
 assert.equal(r.transaction.data,ti.encodeFunctionData('raiseCutoff',[2n]));
 assert.equal(r.timelock.schedule.to,a(3));
 await assert.rejects(f.run(parseArgs(['d.json','--raise','3'])),/exceeds vault cutoff/);
 await assert.rejects(f.run(parseArgs(['d.json','--raise','1'])),/must increase/);
 await assert.rejects(f.run(parseArgs(['d.json','--raise','0'])),/must increase/);
 assert.equal(correctionCutoff(5n,1n,5n),5n);
 assert.throws(()=>parseArgs(['d.json','--raise','-1']));
});
