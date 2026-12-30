import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import {spawn} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {ROOT,E,SAFE,FOUNDRY,ROLE,accessAbi,safeAbi,timeAbi,prepare,checkBbc,checkSafeInfrastructure,checkSafe,rpc,run,need,same,json,sleep,code} from './common.mjs';
import {verify} from './verify.mjs';

export function confirmation(chainId,paramsHash){return String(chainId)+':'+paramsHash;}
export function checkMainnetConfirmation(ctx,env){
 if(ctx.params.chainId!==8453)return;
 need(env.CONFIRM_MAINNET===confirmation(8453,ctx.paramsHash),'mainnet broadcast refused: CONFIRM_MAINNET must equal 8453:'+ctx.paramsHash);
}

function keyFiles(env){
 const ks=env.DEPLOYER_KEYSTORE,pw=env.DEPLOYER_PASSWORD_FILE;
 need(ks&&pw,'DEPLOYER_KEYSTORE and DEPLOYER_PASSWORD_FILE are required for broadcast');
 for(const f of [ks,pw]){
  const st=fs.lstatSync(f);
  need(st.isFile()&&(st.mode&0o777)===0o600,'key file must be a regular file with mode 0600: '+f);
 }
 const d=JSON.parse(fs.readFileSync(ks,'utf8'));
 need(d&&typeof (d.crypto??d.Crypto)==='object','deployer keystore must be encrypted');
 return [ks,pw];
}
function cleanEnv(){
 return Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.startsWith('ETH_')&&!k.startsWith('FOUNDRY_')));
}
function save(file,record,initial=false){
 const data=json(record)+'\n';
 if(initial){fs.writeFileSync(file,data,{flag:'wx',mode:0o600});return;}
 const tmp=file+'.tmp';
 fs.writeFileSync(tmp,data,{mode:0o600});
 fs.renameSync(tmp,file);
}
async function freePort(){
 return await new Promise((resolve,reject)=>{
  const s=net.createServer();s.on('error',reject);
  s.listen(0,'127.0.0.1',()=>{const port=s.address().port;s.close(()=>resolve(port));});
 });
}
async function startFork(ctx){
 const remote=ctx.urls.primary;
 need(Number(await rpc(remote,'eth_chainId'))===ctx.params.chainId,'fork source RPC chain mismatch');
 const forkBlock=Number(await rpc(remote,'eth_blockNumber'));
 const port=await freePort();
 const proc=spawn(FOUNDRY('anvil'),['--host','127.0.0.1','--port',String(port),'--fork-url',remote,'--fork-block-number',String(forkBlock),'--chain-id',String(ctx.params.chainId),'--hardfork','cancun','--silent'],{stdio:['ignore','ignore','pipe'],env:cleanEnv()});
 let err='';proc.stderr.on('data',d=>{err=(err+d).slice(-4000);});
 const url='http://127.0.0.1:'+port;
 try{
  for(let i=0;i<120;i++){
   if(proc.exitCode!==null)throw new Error('anvil exited: '+err);
   try{
    const v=await rpc(url,'web3_clientVersion');
    if(v){
     need(Number(await rpc(url,'eth_chainId'))===ctx.params.chainId,'local fork chain mismatch');
     await rpc(url,'anvil_impersonateAccount',[ctx.params.deployer]);
     await rpc(url,'anvil_setBalance',[ctx.params.deployer,'0xDE0B6B3A7640000']);
     return {url,forkBlock,stop:()=>proc.kill('SIGTERM')};
    }
   }catch{}
   await sleep(500);
  }
  throw new Error('anvil did not start: '+err);
 }catch(e){proc.kill('SIGTERM');throw e;}
}

async function receipt(url,h){
 for(let i=0;i<120;i++){
  const r=await rpc(url,'eth_getTransactionReceipt',[h]);
  if(r)return r;
  await sleep(1000);
 }
 throw new Error('timed out waiting for '+h+'; do not rerun until its status is checked');
}

function safeInitializer(p){
 return safeAbi.encodeFunctionData('setup',[p.safe.owners,p.safe.threshold,E.ZeroAddress,'0x',SAFE.fallbackHandler.address,E.ZeroAddress,0,E.ZeroAddress]);
}

async function execute(ctx,url,file,fork){
 const p=ctx.params,env=process.env;
 const record={status:'started',chainId:p.chainId,simulation:Boolean(fork),paramsHash:ctx.paramsHash,
  commit:run('git',['rev-parse','HEAD']),params:p,addresses:{safe:p.safe.mode==='existing'?p.safe.address:null,timelock:null,token:null},transactions:[]};
 if(fork)record.forkBlock=fork.forkBlock;
 save(file,record,true);
 const keys=fork?null:keyFiles(env);

 const send=async(step,to,data)=>{
  need(Number(await rpc(url,'eth_chainId'))===p.chainId,'RPC chain changed');
  if(!fork)checkMainnetConfirmation(ctx,env);
  const nonce=Number(await rpc(url,'eth_getTransactionCount',[p.deployer,'latest']));
  const pending=Number(await rpc(url,'eth_getTransactionCount',[p.deployer,'pending']));
  need(nonce===pending,'deployer has a pending transaction');
  const request={from:p.deployer,data,value:'0x0',...(to?{to}:{})};
  await rpc(url,'eth_call',[request,'latest']);
  const estimate=BigInt(await rpc(url,'eth_estimateGas',[request]));
  const gasLimit=estimate*125n/100n;
  const latest=await rpc(url,'eth_getBlockByNumber',['latest',false]);
  const priority=BigInt(await rpc(url,'eth_maxPriorityFeePerGas'));
  const maxFee=BigInt(latest.baseFeePerGas)*2n+priority;
  let h;
  if(fork){
   need(url===fork.url&&/^http:\/\/127\.0\.0\.1:[0-9]+$/.test(url),'fork transaction must stay on local anvil');
   h=await rpc(url,'eth_sendTransaction',[{...request,nonce:'0x'+nonce.toString(16),gas:'0x'+gasLimit.toString(16),maxFeePerGas:'0x'+maxFee.toString(16),maxPriorityFeePerGas:'0x'+priority.toString(16)}]);
   record.transactions.push({step,hash:h});
  }else{
   const [ks,pw]=keys;
   const args=['mktx'];
   if(to)args.push(to);
   args.push('--chain',String(p.chainId),'--nonce',String(nonce),'--gas-limit',String(gasLimit),
    '--gas-price',String(maxFee),'--priority-gas-price',String(priority),'--keystore',ks,'--password-file',pw);
   let raw;
   try{
    raw=to?run(FOUNDRY('cast'),[...args,data],{env:cleanEnv()}):run(FOUNDRY('cast'),[...args,'--create',data],{env:cleanEnv()});
   }catch{throw new Error('could not sign '+step+' with the deployer keystore');}
   const tx=E.Transaction.from(raw);
   need(tx.chainId===BigInt(p.chainId),'signed transaction chain mismatch');
   need(same(tx.from,p.deployer),'signed transaction sender mismatch');
   need((to===null&&tx.to===null)||same(tx.to,to),'signed transaction target mismatch');
   need(same(tx.data,data)&&tx.value===0n&&tx.nonce===nonce,'signed transaction content mismatch');
   h=tx.hash;
   record.transactions.push({step,hash:h});
   save(file,record);
   need(Number(await rpc(url,'eth_chainId'))===p.chainId,'RPC chain changed before broadcast');
   checkMainnetConfirmation(ctx,env);
   const sent=await rpc(url,'eth_sendRawTransaction',[raw]);
   need(sent===h,'RPC returned a different transaction hash');
  }
  const rc=await receipt(url,h);
  const t=record.transactions.at(-1);
  t.block=Number(rc.blockNumber);t.gasUsed=BigInt(rc.gasUsed).toString();
  t.effectiveGasPrice=BigInt(rc.effectiveGasPrice).toString();
  t.l1Fee=rc.l1Fee?BigInt(rc.l1Fee).toString():'0';
  t.costWei=(BigInt(rc.gasUsed)*BigInt(rc.effectiveGasPrice)+BigInt(t.l1Fee)).toString();
  save(file,record);
  need(Number(rc.status)===1,step+' transaction reverted: '+h);
  console.error(step+' '+h+' block '+t.block+' gas '+t.gasUsed);
  return rc;
 };

 try{
  let safe=record.addresses.safe;
  if(p.safe.mode==='new'){
   const rc=await send('safe',SAFE.factory.address,safeAbi.encodeFunctionData('createProxyWithNonce',[SAFE.singleton.address,safeInitializer(p),p.safe.salt]));
   const ev=rc.logs.filter(l=>same(l.address,SAFE.factory.address)).map(l=>{try{return safeAbi.parseLog(l);}catch{return null;}}).filter(e=>e?.name==='ProxyCreation');
   need(ev.length===1,'Safe creation event missing');
   safe=E.getAddress(ev[0].args.proxy);
   record.addresses.safe=safe;save(file,record);
  }
  await checkSafe(url,p,safe);

  const tlData=E.concat([ctx.art.timelock.bytecode.object,timeAbi.encodeDeploy([p.timelockDelay,[safe],[safe],E.ZeroAddress])]);
  const tl=await send('timelock',null,tlData);
  record.addresses.timelock=E.getAddress(tl.contractAddress);save(file,record);

  const tokenData=E.concat([ctx.art.token.bytecode.object,new E.Interface(ctx.art.token.abi).encodeDeploy([
   p.tokenName,p.tokenSymbol,p.bbcChainId,p.bbcVault,p.operators,p.operatorThreshold,record.addresses.timelock,p.guardian
  ])]);
  const tk=await send('token',null,tokenData);
  record.addresses.token=E.getAddress(tk.contractAddress);
  record.deployBlock=Number(tk.blockNumber);
  record.status='deployed';save(file,record);
  const result=await verify(ctx,record,url);
  record.verification=result;
  record.status=result.ok?'complete':'verification-failed';
  save(file,record);
  need(result.ok,'post-deploy verification failed; see '+file);
  return record;
 }catch(e){
  if(record.status!=='verification-failed'){record.status='failed';record.error=e.message;save(file,record);}
  throw e;
 }
}

export async function main(){
 const args=process.argv.slice(2);
 need(args.length<=1&&(!args.length||['--plan','--fork','--broadcast'].includes(args[0])),'usage: node deploy/deploy.mjs [--plan|--fork|--broadcast]');
 const mode=args[0]||'--plan';
 const env=process.env;
 const ctx=await prepare(env);
 const p=ctx.params;
 console.log('DEPLOYMENT PLAN');
 console.log(json({commit:run('git',['rev-parse','HEAD']),order:[...(p.safe.mode==='new'?['create Safe 1.4.1']:['use existing Safe 1.4.1']),'deploy TimelockController','deploy WrappedBBC'],governance:'Safe -> timelock -> token admin',deployerRolesAfterDeployment:[],params:p}));
 console.log('PARAMS_HASH '+ctx.paramsHash);
 if(p.chainId===8453)console.log('Required mainnet confirmation after user approval: CONFIRM_MAINNET='+confirmation(8453,ctx.paramsHash));

 if(mode==='--broadcast')checkMainnetConfirmation(ctx,env);
 await checkSafeInfrastructure(ctx.urls.primary,p.chainId);
 if(mode!=='--fork')await checkSafeInfrastructure(ctx.urls.secondary,p.chainId);
 if(p.safe.mode==='existing')await checkSafe(ctx.urls.primary,p,p.safe.address);
 const bbc=await checkBbc(p,env,{fork:mode==='--fork'});
 console.log('BBC CHECK '+JSON.stringify(bbc));

 if(mode==='--plan'){
  console.log('PLAN ONLY: no transactions sent. Use --fork for a full local simulation.');
  return;
 }
 if(mode==='--fork'){
  const file=path.resolve(env.DEPLOY_OUT||path.join(ROOT,'deploy','fork-'+p.chainId+'-'+Date.now()+'.json'));
  need(!fs.existsSync(file),'deployment output already exists: '+file);
  const fork=await startFork(ctx);
  try{
   const r=await execute(ctx,fork.url,file,fork);
   console.log('FORK SIMULATION PASSED (local only)\n'+json({file,addresses:r.addresses,transactions:r.transactions,deployBlock:r.deployBlock}));
  }finally{fork.stop();}
  return;
 }

 // The earlier Sepolia e2e left this local deployment record untracked.
 const dirty=run('git',['status','--porcelain','--untracked-files=all']).split('\n').filter(l=>l&&l!=='?? e2e/sepolia-deploy.json');
 need(dirty.length===0,'broadcast requires a clean git worktree: '+dirty.join(', '));
 need(env.SUBMIT_CLAIMS==='0','SUBMIT_CLAIMS=0 must be set explicitly');
 need(!Object.prototype.hasOwnProperty.call(env,'RELEASE_CMD'),'RELEASE_CMD must be unset');
 need(!Object.prototype.hasOwnProperty.call(env,'ENABLE_RELEASE_CMD'),'ENABLE_RELEASE_CMD must be unset');
 const [ks,pw]=keyFiles(env);
 const signer=run(FOUNDRY('cast'),['wallet','address','--keystore',ks,'--password-file',pw],{env:cleanEnv()});
 need(same(signer,p.deployer),'keystore address does not match DEPLOYER');
 need(env.DEPLOY_OUT,'missing required input DEPLOY_OUT');
 const file=path.resolve(env.DEPLOY_OUT);
 need(!fs.existsSync(file),'deployment output already exists: '+file);
 need(!file.startsWith(ROOT+path.sep),'DEPLOY_OUT must be outside the repository');
 const balance=BigInt(await rpc(ctx.urls.primary,'eth_getBalance',[p.deployer,'pending']));
 const latest=await rpc(ctx.urls.primary,'eth_getBlockByNumber',['latest',false]);
 const priority=BigInt(await rpc(ctx.urls.primary,'eth_maxPriorityFeePerGas'));
 const budget=8000000n*(BigInt(latest.baseFeePerGas)*2n+priority);
 need(balance>=budget,'insufficient deployer balance for conservative deployment budget: '+E.formatEther(budget)+' ETH');
 for(const url of [ctx.urls.primary,ctx.urls.secondary]){
  const a=await rpc(url,'eth_getTransactionCount',[p.deployer,'latest']);
  const b=await rpc(url,'eth_getTransactionCount',[p.deployer,'pending']);
  need(a===b,'deployer has pending transactions');
 }
 const r=await execute(ctx,ctx.urls.primary,file,null);
 console.log('DEPLOYMENT COMPLETE\n'+json({file,addresses:r.addresses,transactions:r.transactions,deployBlock:r.deployBlock}));
}
if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){
 main().catch(e=>{console.error('DEPLOY FAILED: '+e.message);process.exitCode=1;});
}
