import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {E,SAFE,ROLE,accessAbi,timeAbi,prepare,rpc,call,code,checkSafe,checkSafeInfrastructure,checkBbc,expectedRuntime,need,same,lower,hash,json} from './common.mjs';

const topicRole=accessAbi.getEvent('RoleGranted').topicHash;
const topicRevoke=accessAbi.getEvent('RoleRevoked').topicHash;
const topicAdmin=accessAbi.getEvent('RoleAdminChanged').topicHash;

async function logs(url,addresses,from,to){
 const all=[];
 let start=from,step=2000;
 while(start<=to){
  const end=Math.min(to,start+step-1);
  try{
   const got=await rpc(url,'eth_getLogs',[{address:addresses,fromBlock:'0x'+start.toString(16),toBlock:'0x'+end.toString(16),topics:[[topicRole,topicRevoke,topicAdmin]]}]);
   all.push(...got);start=end+1;
  }catch(e){
   if(step<=50)throw e;
   step=Math.max(50,Math.floor(step/4));
  }
 }
 return all;
}

export async function verify(ctx,record,url,{postLaunch=false}={}){
 const p=ctx.params;
 need(hash(record.params)===record.paramsHash,'deployment record parameters were modified');
 need(record.paramsHash===ctx.paramsHash,'current inputs or build differ from the deployment record');
 need(Number(await rpc(url,'eth_chainId'))===p.chainId,'verifier RPC chain mismatch');
 const blockHex=await rpc(url,'eth_blockNumber');
 const block=Number(blockHex);
 const checks=[];
 const roles={token:{},timelock:{}};
 const add=(name,ok,actual)=>{checks.push({name,ok:Boolean(ok),actual:typeof actual==='bigint'?actual.toString():actual});};
 const eq=(name,actual,expected)=>{
  const norm=v=>typeof v==='string'&&v.startsWith('0x')?lower(v):v&&typeof v==='object'?JSON.stringify(v):String(v);
  add(name,norm(actual)===norm(expected),actual);
 };
 await checkSafeInfrastructure(url,p.chainId);
 add('canonical Safe infrastructure code hashes',true,SAFE.version);
 const {safe,timelock,token}=record.addresses;
 need(safe&&timelock&&token,'deployment record is incomplete');
 need(new Set([safe,timelock,token].map(lower)).size===3,'deployed addresses are not distinct');

 const sc=await checkSafe(url,p,safe,blockHex);
 eq('Safe owners',sc.owners.map(lower).sort(),p.safe.owners.map(lower).sort());
 eq('Safe threshold',sc.threshold,p.safe.threshold);
 add('Safe proxy code hash, singleton, modules and guard',true,sc.codeHash);

 for(const [which,a] of [['timelock',timelock],['token',token]]){
  const actual=await code(url,a,blockHex);
  const expected=expectedRuntime(ctx,which,record.addresses);
  eq(which+' runtime code hash',E.keccak256(actual),E.keccak256(expected));
 }
 const txContracts=new Map();
 let firstBlock=block;
 for(const t of record.transactions){
  const tx=await rpc(url,'eth_getTransactionByHash',[t.hash]);
  const rc=await rpc(url,'eth_getTransactionReceipt',[t.hash]);
  need(tx&&rc,'missing transaction '+t.hash);
  eq(t.step+' transaction status',Number(rc.status),1);
  eq(t.step+' transaction sender',tx.from,p.deployer);
  eq(t.step+' transaction chain',Number(tx.chainId),p.chainId);
  eq(t.step+' transaction value',BigInt(tx.value),0n);
  firstBlock=Math.min(firstBlock,Number(rc.blockNumber));
  if(t.step==='timelock'||t.step==='token'){
   eq(t.step+' created address',rc.contractAddress,record.addresses[t.step]);
   txContracts.set(t.step,rc);
  }else if(t.step==='safe'){
   eq('safe factory',tx.to,SAFE.factory.address);
   txContracts.set('safe',rc);
  }
 }
 const expectedSteps=p.safe.mode==='new'?['safe','timelock','token']:['timelock','token'];
 eq('deployment transaction sequence',record.transactions.map(t=>t.step),expectedSteps);
 if(p.safe.mode==='existing')eq('existing Safe',safe,p.safe.address);
 if(txContracts.has('safe')){
  const {safeAbi}=await import('./common.mjs');
  const ev=txContracts.get('safe').logs.filter(l=>same(l.address,SAFE.factory.address)).map(l=>{try{return safeAbi.parseLog(l);}catch{return null;}}).filter(e=>e?.name==='ProxyCreation');
  need(ev.length===1,'missing Safe ProxyCreation event');
  eq('created Safe',ev[0].args.proxy,safe);
 }

 const ti=new E.Interface(ctx.art.token.abi);
 const get=n=>call(url,token,ti,n,[],blockHex);
 eq('token bbcChainId',await get('bbcChainId'),p.bbcChainId);
 eq('token bbcVault',await get('bbcVault'),p.bbcVault);
 const limits=await get('emergencyLimits');
 const state=await get('emergencyLimitState');
 eq('token emergency window',await get('EMERGENCY_WINDOW'),p.emergencyLimits.windowSeconds);
 if(!postLaunch){
  eq('token emergency mint limit off',limits[0],0n);
  eq('token emergency burn limit off',limits[1],0n);
  eq('token emergency usage empty',state.map(x=>x.toString()).join(','),'0,0,0,0');
 }else{
  add('token emergency limits (informational)',true,{mint:limits[0].toString(),burn:limits[1].toString()});
 }

 const windingDown=await get('windDown');
 const windDownNext=await get('windDownCutoffNonce');
 if(!postLaunch){
  eq('token wind-down off',windingDown,false);
  eq('token wind-down cutoff empty',windDownNext,0n);
 }else{
  add('token wind-down (informational)',true,{active:windingDown,cutoffNonce:windDownNext.toString()});
 }

 eq('token wind-down declared permanent',p.windDown?.permanent,true);
 const runtime=await code(url,token,blockHex);
 add('token has no exitWindDown function',!ctx.art.token.abi.some(x=>x.type==='function'&&/exit.*wind/i.test(x.name))&&!runtime.toLowerCase().includes(E.id('exitWindDown()').slice(2,10)),E.id('exitWindDown()').slice(0,10));
 add('token has raiseCutoff function',runtime.toLowerCase().includes('63'+E.id('raiseCutoff(uint256)').slice(2,10)),E.id('raiseCutoff(uint256)').slice(0,10));

 eq('token threshold',await get('threshold'),p.operatorThreshold);
 eq('token name',await get('name'),p.tokenName);
 eq('token symbol',await get('symbol'),p.tokenSymbol);
 eq('token decimals',await get('decimals'),18);
 eq('token EIP-712 domain',await get('domainSeparator'),E.TypedDataEncoder.hashDomain({name:'WrappedBBC',version:'1',chainId:p.chainId,verifyingContract:token}));
 const currentDelay=await call(url,timelock,timeAbi,'getMinDelay',[],blockHex);
 eq('timelock delay',currentDelay,p.timelockDelay);
 if(p.chainId===8453)add('mainnet timelock delay at least 48 hours',BigInt(currentDelay)>=172800n,currentDelay.toString());

 if(!postLaunch){
  eq('token operator count',await get('operatorCount'),p.operators.length);
  for(const o of p.operators)eq('operator '+o,await call(url,token,ti,'isOperator',[o],blockHex),true);
  eq('token paused',await get('paused'),false);
  eq('token initial supply',await get('totalSupply'),0n);
  eq('token timelock/deployer is operator',await call(url,token,ti,'isOperator',[p.deployer],blockHex),false);
 }else{
  add('token paused (informational)',true,await get('paused'));
  add('token total supply (informational)',true,await get('totalSupply'));
 }

 const events=await logs(url,[timelock,token],firstBlock,block);
 const candidates=new Map();
 for(const name of ['timelock','token'])candidates.set(name,[]);
 for(const [name,a,rs] of [
  ['token',token,{DEFAULT_ADMIN_ROLE:[timelock],PAUSER_ROLE:[timelock,p.guardian]}],
  ['timelock',timelock,{DEFAULT_ADMIN_ROLE:[timelock],PROPOSER_ROLE:[safe],EXECUTOR_ROLE:[safe],CANCELLER_ROLE:[safe]}]
 ]){
  const actualRoles={};
  for(const r of Object.keys(ROLE))actualRoles[ROLE[r]]=new Set();
  let unknown=false;
  for(const l of events.filter(l=>same(l.address,a))){
   const e=accessAbi.parseLog(l);
   if(e.name==='RoleAdminChanged'){unknown=true;continue;}
   if(!actualRoles[e.args.role]){actualRoles[e.args.role]=new Set();unknown=true;}
   if(e.name==='RoleGranted')actualRoles[e.args.role].add(lower(e.args.account));
   if(e.name==='RoleRevoked')actualRoles[e.args.role].delete(lower(e.args.account));
  }
  add(name+' no unexpected roles or role-admin changes',!unknown,unknown?events.length:0);
  for(const [r,id] of Object.entries(ROLE)){
   const expected=(rs[r]||[]).map(lower).sort();
   const fromEvents=[...actualRoles[id]].sort();
   eq(name+' '+r+' event holders',fromEvents,expected);
   const probe=[...new Set([E.ZeroAddress,p.deployer,p.guardian,safe,timelock,token,...p.safe.owners,...p.operators,...fromEvents].map(lower))];
   const holders=[];
   for(const who of probe)if(await call(url,a,accessAbi,'hasRole',[id,who],blockHex))holders.push(who);
   holders.sort();
   eq(name+' '+r+' on-chain holders',holders,expected);
   eq(name+' '+r+' admin',await call(url,a,accessAbi,'getRoleAdmin',[id],blockHex),E.ZeroHash);
   roles[name][r]=holders.map(x=>E.getAddress(x));
  }
 }
 const failed=checks.filter(c=>!c.ok);
 return {ok:failed.length===0,chainId:p.chainId,rpc:new URL(url).origin,block,paramsHash:ctx.paramsHash,addresses:record.addresses,roles,checks};
}

export function checkPostLaunchWindDown(active,cutoff,vault){
 const consistent=Boolean(vault)&&active===vault.active&&BigInt(cutoff)===BigInt(vault.cutoffNonce);
 return {name:'token wind-down cutoff equals BBC vault cutoff',ok:consistent,actual:{baseActive:active,baseCutoff:cutoff.toString(),vault}};
}

async function main(){
 const args=process.argv.slice(2);
 need(args.length>=1&&args.length<=2 && (args.length===1||args[1]==='--post-launch'),'usage: node deploy/verify.mjs <deployment.json> [--post-launch]');
 const record=JSON.parse(fs.readFileSync(path.resolve(args[0]),'utf8'));
 need(record.status==='complete','deployment record is not complete');
 const ctx=await prepare(process.env);
 const bbc=await checkBbc(ctx.params,process.env,{allowWindDown:args[1]==='--post-launch'});
 const results=[];
 for(const url of [ctx.urls.primary,ctx.urls.secondary])results.push(await verify(ctx,record,url,{postLaunch:args[1]==='--post-launch'}));
 if(args[1]==='--post-launch'){
  const urls=[ctx.urls.primary,ctx.urls.secondary];
  for(const [i,r] of results.entries()){
   const ti=new E.Interface(ctx.art.token.abi);
   const active=await call(urls[i],record.addresses.token,ti,'windDown');
   const cutoff=await call(urls[i],record.addresses.token,ti,'windDownCutoffNonce');
   r.checks.push(checkPostLaunchWindDown(active,cutoff,bbc.windDown));
   r.ok=r.ok&&r.checks.at(-1).ok;
  }
 }
 const out={ok:results.every(r=>r.ok),bbc,results};
 console.log(json(out));
 if(!out.ok)process.exitCode=1;
}
if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){
 main().catch(e=>{console.error('VERIFY FAILED: '+e.message);process.exitCode=1;});
}
