// Local-only behavioral fork simulation for wind-down. Never sends to a public RPC.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {E,SAFE,FOUNDRY,safeAbi,timeAbi,prepare,rpc,call,code,expectedRuntime,need,json,sleep,run} from './common.mjs';
import {verify} from './verify.mjs';

const ctx=await prepare(process.env);
const p=ctx.params;
const existing=process.argv[2]?JSON.parse(fs.readFileSync(process.argv[2],'utf8')):null;
need(process.argv.length<=3,'usage: node deploy/winddown-fork.mjs [deployment.json]');
need(Number(await rpc(ctx.urls.primary,'eth_chainId'))===p.chainId,'fork source chain mismatch');
const forkBlock=Number(await rpc(ctx.urls.primary,'eth_blockNumber'));
const port=await new Promise(resolve=>{const s=net.createServer();s.listen(0,'127.0.0.1',()=>{const n=s.address().port;s.close(()=>resolve(n));});});
const url='http://127.0.0.1:'+port;
const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.startsWith('ETH_')&&!k.startsWith('FOUNDRY_')));
const proc=spawn(FOUNDRY('anvil'),['--host','127.0.0.1','--port',String(port),'--fork-url',ctx.urls.primary,'--fork-block-number',String(forkBlock),'--chain-id',String(p.chainId),'--hardfork','cancun','--silent'],{stdio:'ignore',env});
const local=async(m,a=[])=>{
 need(url==='http://127.0.0.1:'+port&&proc.exitCode===null,'local fork is not running');
 return await rpc(url,m,a);
};
const ti=new E.Interface([...ctx.art.token.abi,
 'error EnforcedPause()', 'error AccessControlUnauthorizedAccount(address account, bytes32 neededRole)',
 'error RateLimitExceeded()']);
const tlAbi=new E.Interface([
 'function scheduleBatch(address[] targets,uint256[] values,bytes[] payloads,bytes32 predecessor,bytes32 salt,uint256 delay)',
 'function executeBatch(address[] targets,uint256[] values,bytes[] payloads,bytes32 predecessor,bytes32 salt) payable'
]);
const checks=[];
const record=(name)=>{checks.push(name);console.error('PASS '+name);};
const get=(n,...a)=>call(url,A.token,ti,n,a);
const A={};
let counter=0;
const ether=n=>E.parseEther(String(n));

async function actor(a){
 await local('anvil_impersonateAccount',[a]);
 await local('anvil_setBalance',[a,'0xDE0B6B3A7640000']);
}
async function send(from,to,data){
 const tx={from,data,gas:'0x989680',...(to?{to}:{})};
 const h=await local('eth_sendTransaction',[tx]);
 let rc;for(let i=0;i<100&&!rc;i++){rc=await local('eth_getTransactionReceipt',[h]);if(!rc)await sleep(100);}
 assert.equal(Number(rc.status),1,'local transaction reverted');
 return rc;
}
function parseError(e){
 let d=e.data;
 if(d&&typeof d==='object')d=d.data||d.originalError?.data;
 if(!d){const m=String(e.message).match(/0x[0-9a-fA-F]{8,}/);if(m)d=m[0];}
 if(typeof d==='string'){
  try{const x=ti.parseError(d);if(x)return x.name;}catch{}
 }
 return String(d||e.message);
}
async function ok(name,from,fn,args=[]){
 const rc=await send(from,A.token,ti.encodeFunctionData(fn,args));
 record(name);return rc;
}
async function denied(name,from,fn,args,error){
 let failed=false;
 try{await local('eth_call',[{from,to:A.token,data:ti.encodeFunctionData(fn,args)},'latest']);}
 catch(e){
  failed=true;
  const actual=parseError(e);
  if(error)assert.equal(actual,error,name+': '+e.message+' '+JSON.stringify(e.data));
 }
 assert.equal(failed,true,name+' unexpectedly succeeded');
 record(name);
}
async function timelock(name,calls,{checkDelay=false}={}){
 const targets=calls.map(()=>A.token),values=calls.map(()=>0);
 const payloads=calls.map(([fn,args=[]])=>ti.encodeFunctionData(fn,args));
 const salt=E.id('winddown-fork-'+(++counter));
 await send(A.safe,A.timelock,tlAbi.encodeFunctionData('scheduleBatch',[targets,values,payloads,E.ZeroHash,salt,p.timelockDelay]));
 const execute=tlAbi.encodeFunctionData('executeBatch',[targets,values,payloads,E.ZeroHash,salt]);
 if(checkDelay){
  let failed=false;
  try{await local('eth_call',[{from:A.safe,to:A.timelock,data:execute},'latest']);}catch{failed=true;}
  assert.equal(failed,true,'timelock executed before delay');
  record(name+': blocked before delay');
 }
 await local('evm_increaseTime',[Number(p.timelockDelay)]);
 await local('evm_mine');
 const rc=await send(A.safe,A.timelock,execute);
 record(name);return rc;
}
function events(rc,name){
 return rc.logs.filter(l=>l.address.toLowerCase()===A.token.toLowerCase())
  .map(l=>{try{return ti.parseLog(l);}catch{return null;}}).filter(e=>e&&e.name===name);
}
try{
 let ready=false;
 for(let i=0;i<120;i++){
  try{if(await local('web3_clientVersion')){ready=true;break;}}catch{}
  await sleep(250);
 }
 need(ready,'could not start local fork');
 need(Number(await local('eth_chainId'))===p.chainId,'local fork chain mismatch');

 const signers=[E.Wallet.createRandom(),E.Wallet.createRandom()].sort((a,b)=>a.address.toLowerCase()<b.address.toLowerCase()?-1:1);
 const user=E.Wallet.createRandom().address;
 await actor(user);await actor(p.guardian);await actor(p.deployer);
 for(const o of p.operators)await actor(o);

 if(existing){
  Object.assign(A,existing.addresses);
  const v=await verify(ctx,existing,url);
  assert.equal(v.ok,true,'existing deployment verification failed on fork');
  record('existing deployment verified on local fork');
  await actor(A.safe);
  await timelock('local governance adds throwaway test operators',signers.map(s=>['addOperator',[s.address]]));
 }else{
  const init=safeAbi.encodeFunctionData('setup',[p.safe.owners,p.safe.threshold,E.ZeroAddress,'0x',SAFE.fallbackHandler.address,E.ZeroAddress,0,E.ZeroAddress]);
  const sr=await send(p.deployer,SAFE.factory.address,safeAbi.encodeFunctionData('createProxyWithNonce',[SAFE.singleton.address,init,p.safe.salt]));
  A.safe=sr.logs.map(l=>{try{return safeAbi.parseLog(l);}catch{return null;}}).find(e=>e?.name==='ProxyCreation').args.proxy;
  A.timelock=(await send(p.deployer,null,E.concat([ctx.art.timelock.bytecode.object,timeAbi.encodeDeploy([p.timelockDelay,[A.safe],[A.safe],E.ZeroAddress])]))).contractAddress;
  A.token=(await send(p.deployer,null,E.concat([ctx.art.token.bytecode.object,ti.encodeDeploy([p.tokenName,p.tokenSymbol,p.bbcChainId,p.bbcVault,signers.map(s=>s.address),2,A.timelock,p.guardian])]))).contractAddress;
  await actor(A.safe);
  record('Safe, timelock and token deployed on local fork');
 }
 assert.equal(E.keccak256(await code(url,A.token)),E.keccak256(expectedRuntime(ctx,'token',A)));
 record('token runtime matches build');

 async function claimArgs(lockNonce,amount=10){
  const id=E.id('winddown-fork-claim-'+(++counter));
  const digest=await get('claimDigest',id,0,lockNonce,user,ether(amount));
  return [id,0,lockNonce,user,ether(amount),signers.map(s=>E.Signature.from(s.signingKey.sign(digest)).serialized)];
 }
 const dest=E.zeroPadValue('0x07',32);
 const burn=[dest,ether(15)];

 assert.equal(await get('windDown'),false);
 assert.equal(await get('windDownCutoffNonce'),0n);
 record('wind-down initially off');

 await ok('claim before entering wind-down',user,'claim',await claimArgs(0));
 for(const [label,who] of [['stranger',user],['deployer',p.deployer],['operator',p.operators[0]],['Safe directly',A.safe]])
  await denied(label+' cannot enter wind-down',who,'enterWindDown',[3],'AccessControlUnauthorizedAccount');
 await denied('invalid cutoff rejected',p.guardian,'enterWindDown',[2n**64n+1n],'InvalidWindDownCutoff');

 await ok('guardian enables emergency limits',p.guardian,'restrictEmergencyLimits',[ether(100),ether(1)]);
 await denied('burn limit blocks burn before wind-down',user,'burnToBBC',[dest,ether(2)],'RateLimitExceeded');

 const entered=await ok('guardian enters wind-down with next lock nonce 3',p.guardian,'enterWindDown',[3]);
 const ev=events(entered,'WindDownEntered');
 assert.equal(ev.length,1);assert.equal(ev[0].args.caller,E.getAddress(p.guardian));assert.equal(ev[0].args.cutoffNonce,3n);
 record('WindDownEntered event');
 await denied('guardian cannot change cutoff by reentering',p.guardian,'enterWindDown',[9],'AlreadyInWindDown');
 await denied('guardian cannot raise cutoff',p.guardian,'raiseCutoff',[9],'AccessControlUnauthorizedAccount');
 for(const [label,who] of [['guardian',p.guardian],['timelock',A.timelock]]){
  let failed=false;
  try{await local('eth_call',[{from:who,to:A.token,data:E.id('exitWindDown()').slice(0,10)},'latest']);}catch{failed=true;}
  assert.equal(failed,true,label+' exit unexpectedly succeeded');
  record(label+' cannot exit wind-down: no exit function');
 }

 await ok('claim for earlier lock nonce 1',user,'claim',await claimArgs(1));
 await ok('claim for last eligible lock nonce 2',user,'claim',await claimArgs(2));
 await denied('claim for first new lock nonce 3 rejected',user,'claim',await claimArgs(3),'WindDownClaimRejected');
 await denied('claim for later lock nonce 4 rejected',user,'claim',await claimArgs(4),'WindDownClaimRejected');
 assert.equal(await get('balanceOf',user),ether(30));

 const burned=await ok('burn above emergency limit during wind-down',user,'burnToBBC',burn);
 assert.equal(events(burned,'Burned').length,1);
 record('Burned event during wind-down');
 await ok('pause during wind-down',p.guardian,'pause');
 await denied('pause blocks exit burn',user,'burnToBBC',[dest,ether(1)],'EnforcedPause');
 await denied('pause blocks claim after cutoff',user,'claim',await claimArgs(3),'EnforcedPause');
 await timelock('timelock unpauses',[ ['unpause'] ]);
 assert.equal(await get('windDown'),true);
 record('unpause preserves wind-down');

 const raised=await timelock('timelock raises cutoff to include lock 3',[['raiseCutoff',[4]]],{checkDelay:true});
 const raisedEvents=events(raised,'WindDownCutoffRaised');
 assert.equal(raisedEvents.length,1);
 assert.equal(raisedEvents[0].args.oldCutoffNonce,3n);
 assert.equal(raisedEvents[0].args.newCutoffNonce,4n);
 assert.equal(await get('windDown'),true);
 assert.equal(await get('windDownCutoffNonce'),4n);
 record('WindDownCutoffRaised event; still in wind-down');
 await ok('claim for newly included lock 3',user,'claim',await claimArgs(3));
 await denied('claim at raised cutoff still rejected',user,'claim',await claimArgs(4),'WindDownClaimRejected');
 await denied('cannot lower cutoff',A.timelock,'raiseCutoff',[3],'WindDownCutoffNotRaised');

 await actor(signers[0].address);
 await ok('pause after cutoff correction',signers[0].address,'pause');
 assert.equal(await get('windDown'),true);
 await denied('pause still blocks burns after correction',user,'burnToBBC',[dest,ether(1)],'EnforcedPause');
 await timelock('timelock unpauses second time',[['unpause']]);

 const balance=await get('balanceOf',user);
 await ok('user burns entire remaining balance',user,'burnToBBC',[dest,balance]);
 assert.equal(await get('totalSupply'),0n);
 record('all test tokens withdrawn');

 if(existing){
  const v=await verify(ctx,existing,url,{postLaunch:true});
  assert.equal(v.checks.find(c=>c.name==='token wind-down (informational)').actual.active,true);
  record('post-launch verifier reads active wind-down');
 }
 console.log(json({ok:true,simulation:true,chainId:p.chainId,forkBlock,commit:run('git',['rev-parse','HEAD']),existingDeployment:Boolean(existing),addresses:A,passed:checks.length,checks}));
}catch(e){
 console.error('WIND-DOWN FORK FAILED: '+(e.stack||e));
 process.exitCode=1;
}finally{
 proc.kill('SIGTERM');
}
