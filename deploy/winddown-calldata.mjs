// Read-only: generate Base wind-down calldata from a finalized BBC vault wind-down.
// node deploy/winddown-calldata.mjs <deployment.json> [--raise [newCutoffNonce]] [--wait]
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {E,rpc,address,hex32,bbcAddress,hash,need,same,json,sleep,endpoints,MAINNET_GENESIS} from './common.mjs';
import {decodeWindDown} from '../relayer/wind-down.mjs';

const tokenAbi=new E.Interface([
 'function enterWindDown(uint256 cutoffNonce)',
 'function raiseCutoff(uint256 newCutoffNonce)',
 'function windDown() view returns(bool)',
 'function windDownCutoffNonce() view returns(uint256)',
 'function bbcVault() view returns(bytes32)',
 'function bbcChainId() view returns(uint32)',
].filter((x)=>x));
const timelockAbi=new E.Interface([
 'function schedule(address target,uint256 value,bytes data,bytes32 predecessor,bytes32 salt,uint256 delay)',
 'function execute(address target,uint256 value,bytes payload,bytes32 predecessor,bytes32 salt) payable',
 'function getMinDelay() view returns(uint256)'
]);
const WOUND_TOPIC=Buffer.from('VaultWoundDown').toString('hex').padEnd(64,'0');
const strip=x=>typeof x==='string'?x.replace(/^0x/,'').toLowerCase():'';

export function parseArgs(args){
 need(args.length>=1&&!args[0].startsWith('--'),'usage: node deploy/winddown-calldata.mjs <deployment.json> [--raise [newCutoffNonce]] [--wait]');
 const out={file:args[0],raise:false,requested:null,wait:false};
 for(let i=1;i<args.length;i++){
  if(args[i]==='--wait'){need(!out.wait,'duplicate --wait');out.wait=true;}
  else if(args[i]==='--raise'){
   need(!out.raise,'duplicate --raise');out.raise=true;
   if(args[i+1]!==undefined&&/^\d/.test(args[i+1])){
    const v=args[++i];need(/^(0|[1-9][0-9]*)$/.test(v),'invalid requested cutoff');
    out.requested=BigInt(v);
   }
  }else throw new Error('unknown argument: '+args[i]);
 }
 return out;
}

export function correctionCutoff(vaultCutoff,currentCutoff,requested=null){
 const target=requested===null?vaultCutoff:requested;
 need(target<=vaultCutoff,'requested cutoff '+target+' exceeds vault cutoff_nonce '+vaultCutoff);
 need(target>currentCutoff,'correction must increase the current Base cutoff; no change generated');
 return target;
}

export async function readFinalizedWindDown({p,bbcRpc,wait=false},deps={}){
 const request=deps.rpc||rpc,pause=deps.sleep||sleep;
 const readInfo=async()=>{
  const info=await request(bbcRpc,'bbc_chainInfo',{});
  need(info&&info.chain_id===p.bbcChainId,'BBC chain mismatch');
  need(info.network===p.bbcNetwork,'BBC network mismatch');
  need(hex32(info.genesis_id,'BBC genesis')===hex32(p.bbcGenesis,'record genesis'),'BBC genesis mismatch');
  need(Number.isSafeInteger(info.best_height)&&info.best_height>=0,'BBC best_height unavailable');
  need(info.finality&&Number.isSafeInteger(info.finality.recommended_confirmations)&&info.finality.recommended_confirmations>0,'BBC finality information unavailable');
  need(info.finality.reorg_guard_enforced===true,'BBC reorg guard is not enforced');
  return info;
 };
 for(;;){
  const info=await readInfo();
  const account=await request(bbcRpc,'bbc_getAccount',{address:p.bbcVaultBech32m});
  need(account&&hex32(account.code_hash,'deployed vault code hash')===hex32(p.vaultCodeHash,'record vault code hash'),'BBC vault code hash mismatch');
  const view=await request(bbcRpc,'bbc_call',{address:p.bbcVaultBech32m,entry:'wind_down',args:'',gas_limit:1000000});
  need(view&&view.ok===true,'BBC vault wind_down view unavailable');
  const d=decodeWindDown(view.output);
  const required=Math.max(120,info.finality.recommended_confirmations);
  need(d.cutoffHeight<=BigInt(info.best_height),'BBC wind-down height is ahead of the tip');
  const height=Number(d.cutoffHeight);
  const confirmations=info.best_height-height+1;
  if(confirmations<required){
   const msg='BBC wind-down is not final: '+confirmations+'/'+required+' confirmations at height '+height;
   need(wait,msg);
   console.error(msg);
   await pause(15000);
   continue;
  }
  const block=await request(bbcRpc,'bbc_getBlock',{id_or_height:String(height)});
  need(block&&block.height===height,'BBC wind-down block unavailable');
  const blockId=hex32(block.id,'BBC wind-down block id');
  const logs=[];
  let cursor;
  for(let pageNo=0;;pageNo++){
   need(pageNo<100,'too many BBC log pages');
   const page=await request(bbcRpc,'bbc_getLogs',{from_height:height,to_height:height,contract:p.bbcVaultBech32m,...(cursor?{cursor}:{})});
   need(page&&Array.isArray(page.items),'BBC wind-down logs unavailable');
   for(const missing of [page.unavailable_blocks,page.unavailable_heights])
    need(missing===undefined||missing===null||(Array.isArray(missing)&&missing.length===0),'BBC wind-down block logs unavailable');
   logs.push(...page.items);
   cursor=page.next_cursor;
   if(!cursor)break;
  }
  const expected=Buffer.alloc(16);
  expected.writeBigUInt64LE(d.cutoffNonce,0);
  expected.writeBigUInt64LE(d.cutoffHeight,8);
  const matched=logs.filter(l=>l&&strip(l.topic)===WOUND_TOPIC);
  need(matched.length===1,'expected exactly one VaultWoundDown event at cutoff height');
  const ev=matched[0];
  need(ev.contract===p.bbcVaultBech32m&&ev.height===height,'VaultWoundDown event source mismatch');
  need(hex32(ev.block_id,'VaultWoundDown block id')===blockId,'VaultWoundDown block mismatch');
  need(strip(ev.data)===expected.toString('hex'),'VaultWoundDown event differs from wind_down view');

  const again=await request(bbcRpc,'bbc_call',{address:p.bbcVaultBech32m,entry:'wind_down',args:'',gas_limit:1000000});
  need(again&&again.ok===true,'BBC vault wind_down view unavailable');
  const d2=decodeWindDown(again.output);
  need(d2.cutoffNonce===d.cutoffNonce&&d2.cutoffHeight===d.cutoffHeight,'BBC wind-down changed while reading');
  const finalBlock=await request(bbcRpc,'bbc_getBlock',{id_or_height:String(height)});
  need(finalBlock&&finalBlock.height===height&&hex32(finalBlock.id,'BBC wind-down block id')===blockId,'BBC wind-down block changed while reading');
  const end=await readInfo();
  const requiredEnd=Math.max(120,end.finality.recommended_confirmations);
  need(end.best_height-height+1>=requiredEnd,'BBC wind-down is no longer final');
  return {...d,confirmations:end.best_height-height+1,requiredConfirmations:requiredEnd,blockId,txid:hex32(ev.txid,'VaultWoundDown txid')};
 }
}

export async function generate(record,args={raise:false,requested:null,wait:false},env=process.env,deps={}){
 const request=deps.rpc||rpc;
 need(record&&record.status==='complete','deployment record is not complete');
 need(record.simulation!==true||deps.allowSimulation===true,'deployment record is a local simulation; no public transaction');
 const p=record.params;
 need(p&&hash(p)===record.paramsHash,'deployment record parameters were modified');
 need(record.chainId===p.chainId&&[8453,84532].includes(p.chainId),'deployment chain mismatch');
 const mainnet=p.chainId===8453;
 need(p.bbcChainId===(mainnet?3149922305:3149922307),'BBC chain does not match Base chain');
 need(p.bbcNetwork===(mainnet?'mainnet':'regtest'),'BBC network does not match Base chain');
 if(mainnet)need(p.bbcGenesis===MAINNET_GENESIS,'mainnet BBC genesis mismatch');
 const v=bbcAddress(p.bbcVaultBech32m,mainnet?'bbc':'rbbc');
 need(v.hex===hex32(p.bbcVault,'record vault'),'record vault addresses differ');
 need(typeof env.BBC_RPC==='string'&&env.BBC_RPC.trim(),'missing input BBC_RPC');
 const token=address(record.addresses?.token,'token'),timelock=address(record.addresses?.timelock,'timelock');
 const safe=address(record.addresses?.safe,'safe');
 const base=(p,env)=>env.BASE_RPC||endpoints(p.chainId,{}).primary;
 const baseRpc=base(p,env);
 need(Number(await request(baseRpc,'eth_chainId'))===p.chainId,'Base RPC chain mismatch');
 const get=async(to,abi,name)=>{
  const out=await request(baseRpc,'eth_call',[{to,data:abi.encodeFunctionData(name,[])},'latest']);
  need(out&&out!=='0x',name+' returned no data');
  return abi.decodeFunctionResult(name,out)[0];
 };
 need(same(await get(token,tokenAbi,'bbcVault'),p.bbcVault),'Base token is bound to another BBC vault');
 need(Number(await get(token,tokenAbi,'bbcChainId'))===p.bbcChainId,'Base token is bound to another BBC chain');

 const d=await readFinalizedWindDown({p,bbcRpc:env.BBC_RPC.trim(),wait:args.wait},deps);
 const active=await get(token,tokenAbi,'windDown');
 const current=await get(token,tokenAbi,'windDownCutoffNonce');
 let fn,cutoff;
 if(args.raise){
  need(active===true,'Base token is not in wind-down; cannot raise cutoff');
  fn='raiseCutoff';
  cutoff=correctionCutoff(d.cutoffNonce,current,args.requested);
 }else{
  need(active===false,'Base token is already in wind-down; use --raise for a correction');
  fn='enterWindDown';cutoff=d.cutoffNonce;
 }
 const data=tokenAbi.encodeFunctionData(fn,[cutoff]);
 const result={
  chainId:p.chainId,bbcChainId:p.bbcChainId,vault:p.bbcVaultBech32m,vaultCodeHash:p.vaultCodeHash,
  cutoffNonce:d.cutoffNonce.toString(),cutoffHeight:d.cutoffHeight.toString(),
  confirmations:d.confirmations,requiredConfirmations:d.requiredConfirmations,
  bbcBlockId:d.blockId,bbcTransaction:d.txid,
  function:fn+'('+cutoff+')',
  transaction:{to:token,value:'0',data},
  warning:'Wind-down is permanent. Review the target and cutoff before signing.'
 };
 const delay=await get(timelock,timelockAbi,'getMinDelay');
 const salt='0x'+crypto.randomBytes(32).toString('hex');
 result.timelock={
  delaySeconds:delay.toString(),salt,
  schedule:{to:timelock,value:'0',data:timelockAbi.encodeFunctionData('schedule',[token,0,data,E.ZeroHash,salt,delay]),from:safe},
  executeAfterDelay:{to:timelock,value:'0',data:timelockAbi.encodeFunctionData('execute',[token,0,data,E.ZeroHash,salt]),from:safe}
 };
 result.allowedCallers=args.raise?{timelock,safe}:{guardian:p.guardian,timelock,safe};
 return result;
}

if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){
 try{
  const args=parseArgs(process.argv.slice(2));
  const record=JSON.parse(fs.readFileSync(path.resolve(args.file),'utf8'));
  console.log(json(await generate(record,args)));
 }catch(e){console.error('WIND-DOWN CALLDATA REFUSED: '+e.message);process.exitCode=1;}
}
