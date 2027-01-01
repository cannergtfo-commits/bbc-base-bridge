import fs from 'node:fs';
import {decodeWindDownStatus} from '../relayer/wind-down.mjs';
import path from 'node:path';
import crypto from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';

export const ROOT=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const require=createRequire(path.join(ROOT,'relayer/package.json'));
export const E=require('ethers');
// The canonical dependency location is relayer/node_modules; fail if it cannot be loaded there.
require.resolve('ethers');

export const {decodeBbcAddress,encodeBbcAddress}=await import(path.join(ROOT,'relayer/bech32m.mjs'));
export const SAFE=JSON.parse(fs.readFileSync(path.join(ROOT,'deploy/safe-1.4.1.json'),'utf8'));
export const FOUNDRY=name=>{
 const local=path.join(process.env.HOME||'/home/<USER>','.foundry/bin',name);
 return fs.existsSync(local)?local:name;
};
export const sleep=ms=>new Promise(r=>setTimeout(r,ms));
export const sha=b=>crypto.createHash('sha256').update(b).digest('hex');
export const json=v=>JSON.stringify(v,(_,x)=>typeof x==='bigint'?x.toString():x,2);
export function need(cond,msg){if(!cond)throw new Error(msg);}
export const lower=x=>String(x).toLowerCase();
export const same=(a,b)=>typeof a==='string'&&typeof b==='string'&&lower(a)===lower(b);
export const ROLE={
 DEFAULT_ADMIN_ROLE:E.ZeroHash,
 PAUSER_ROLE:E.id('PAUSER_ROLE'),
 PROPOSER_ROLE:E.id('PROPOSER_ROLE'),
 EXECUTOR_ROLE:E.id('EXECUTOR_ROLE'),
 CANCELLER_ROLE:E.id('CANCELLER_ROLE')
};
export const TEST_ACCOUNTS=[
 '0x441e7a2560cf5894bEF43BAF9b159D12Bb581f46',
 '0x5359aC55DD476fc044122abeE0cfcc9FF63cB548',
 '0x0BE43d28d28a947F05aEfFC4c4f517E0822FF02B',
 '0x268Eb29f144D3a426B9676Bc072bAE271D0b4b97'
].map(lower);
export const MAINNET_GENESIS='0x738bb68601a098ef8b43da612ea0ffd414ddccbb2d5372c822780c050f2991bd';

export const accessAbi=new E.Interface([
 'function hasRole(bytes32,address) view returns(bool)',
 'function getRoleAdmin(bytes32) view returns(bytes32)',
 'event RoleGranted(bytes32 indexed role,address indexed account,address indexed sender)',
 'event RoleRevoked(bytes32 indexed role,address indexed account,address indexed sender)',
 'event RoleAdminChanged(bytes32 indexed role,bytes32 indexed previousAdminRole,bytes32 indexed newAdminRole)'
]);
export const safeAbi=new E.Interface([
 'function setup(address[] _owners,uint256 _threshold,address to,bytes data,address fallbackHandler,address paymentToken,uint256 payment,address payable paymentReceiver)',
 'function createProxyWithNonce(address _singleton,bytes initializer,uint256 saltNonce) returns(address)',
 'function proxyCreationCode() view returns(bytes)',
 'function getOwners() view returns(address[])',
 'function getThreshold() view returns(uint256)',
 'function getModulesPaginated(address start,uint256 pageSize) view returns(address[],address)',
 'function VERSION() view returns(string)',
 'event ProxyCreation(address indexed proxy,address singleton)'
]);
export const timeAbi=new E.Interface([
 'constructor(uint256 minDelay,address[] proposers,address[] executors,address admin)',
 'function getMinDelay() view returns(uint256)'
]);

export function run(cmd,args,opts={}){
 const r=spawnSync(cmd,args,{encoding:'utf8',cwd:ROOT,maxBuffer:32*1024*1024,timeout:180000,...opts});
 if(r.error)throw r.error;
 if(r.status!==0)throw new Error(path.basename(cmd)+' '+args[0]+' failed: '+String(r.stderr||'').slice(-2000));
 return r.stdout.trim();
}
export function canonical(v){
 if(typeof v==='bigint')return v.toString();
 if(Array.isArray(v))return v.map(canonical);
 if(v&&typeof v==='object')return Object.fromEntries(Object.keys(v).sort().map(k=>[k,canonical(v[k])]));
 return v;
}
export const hash=v=>'0x'+sha(JSON.stringify(canonical(v)));
export function address(v,name){
 need(typeof v==='string'&&/^0x[0-9a-fA-F]{40}$/.test(v),name+' must be an EVM address');
 let a;try{a=E.getAddress(v);}catch{throw new Error(name+' has an invalid checksum');}
 need(a!==E.ZeroAddress&&a!==E.getAddress('0x0000000000000000000000000000000000000001'),name+' is a reserved address');
 return a;
}
export function integer(v,name,{min=1n,max=(1n<<63n)-1n}={}){
 const s=typeof v==='number'&&Number.isSafeInteger(v)?String(v):v;
 need(typeof s==='string'&&/^(0|[1-9][0-9]*)$/.test(s),name+' must be a base-10 integer');
 const n=BigInt(s);need(n>=min&&n<=max,name+' is out of range');return n;
}
export function hex32(v,name){
 need(typeof v==='string'&&/^(0x)?[0-9a-fA-F]{64}$/.test(v),name+' must be 32-byte hex');
 const h='0x'+lower(v.replace(/^0x/,''));
 need(h!==E.ZeroHash,name+' must be non-zero');return h;
}
export function unique(a,name){
 need(new Set(a.map(lower)).size===a.length,name+' contains duplicates');return a;
}
export function list(v,name){
 try{
  const a=v.trim().startsWith('[')?JSON.parse(v):v.split(',').map(x=>x.trim());
  need(Array.isArray(a)&&a.length>0&&a.every(x=>typeof x==='string'&&x.length>0),name+' must be a non-empty list');
  return a;
 }catch(e){throw new Error(name+': '+e.message);}
}
export function bbcAddress(v,hrp,name){
 need(typeof v==='string',name+' must be a BBC address');
 if(v.startsWith('0x')){const h=hex32(v,name);return {hex:h,bech32m:encodeBbcAddress(hrp,h)};}
 let d;try{d=decodeBbcAddress(v);}catch{throw new Error(name+': invalid BBC address');}
 need(d.hrp===hrp,name+' must use prefix '+hrp);
 need(encodeBbcAddress(hrp,d.hex)===v,name+' is not canonical');
 return {hex:hex32(d.hex,name),bech32m:v};
}
function readJson(p,name){
 try{return JSON.parse(fs.readFileSync(p,'utf8'));}catch(e){throw new Error(name+': cannot read JSON: '+e.message);}
}

// Parse only the production declarations written by the vault build.
export function parseVaultSource(src){
 const strip=src.replace(/\/\*[\s\S]*?\*\//g,'').replace(/\/\/[^\n]*/g,'');
 const decl=(name,type)=>{
  const re=new RegExp('(?:pub\\s+)?const\\s+'+name+'\\s*:\\s*'+type+'\\s*=\\s*([^;]+);','g');
  return [...strip.matchAll(re)].map(m=>m[1].trim());
 };
 const ops=decl('OPERATORS','\\[Addr;\\s*3\\]');
 need(ops.length===1,'vault source must declare exactly one OPERATORS');
 let operators;
 if(ops[0].replace(/\s/g,'')==='[[0;32];3]')throw new Error('vault source still has placeholder operators');
 const inner=[...ops[0].matchAll(/\[([^\[\]]*)\]/g)];
 need(inner.length===3,'vault OPERATORS must contain three byte arrays');
 operators=inner.map(m=>{
  const bytes=m[1].split(',').map(x=>x.trim()).filter(Boolean);
  need(bytes.length===32,'vault operator must be 32 bytes');
  return '0x'+Buffer.from(bytes.map(b=>{
   need(/^(0x[0-9a-fA-F]{1,2}|[0-9]{1,3})$/.test(b),'unsupported vault operator byte');
   const n=Number(b);need(n>=0&&n<=255,'invalid vault operator byte');return n;
  })).toString('hex');
 });
 const t=decl('THRESHOLD','u32');need(t.length===1,'vault source must declare one THRESHOLD');
 const threshold=integer(t[0],'vault THRESHOLD',{min:2n,max:3n});
 return {operators,threshold};
}

function normalizeVault(src){
 let s=src.replace('const OPERATORS: [Addr; 3] = [[0; 32]; 3];','const OPERATORS: [Addr; 3] = CONFIGURED;');
 for(const [name,type] of [['OPERATORS','\\[Addr;\\s*3\\]'],['THRESHOLD','u32']]){
  const re=new RegExp('((?:pub\\s+)?const\\s+'+name+'\\s*:\\s*'+type+'\\s*=\\s*)([^;]+);','g');
  s=s.replace(re,'$1CONFIGURED;');
 }
 return s;
}
export function vaultCodeHash(b){
 return '0x'+sha3(Buffer.concat([Buffer.from([20]),Buffer.from('BBC/v1/contract-code'),b]));
}
function sha3(b){return crypto.createHash('sha3-256').update(b).digest('hex');}

let artifactCache;
export function build(){
 if(artifactCache)return artifactCache;
 run(FOUNDRY('forge'),['build','--root',path.join(ROOT,'evm'),'--offline','--deny','warnings','--ast']);
 const read=p=>{
  try{return JSON.parse(fs.readFileSync(path.join(ROOT,'evm/out',p),'utf8'));}
  catch(e){throw new Error('missing build artifact '+p+': '+e.message);}
 };
 const token=read('WrappedBBC.sol/WrappedBBC.json');
 const timelock=read('TimelockController.sol/TimelockController.json');
 const asts=[token.ast,read('EIP712.sol/EIP712.json').ast];
 const names={};
 const walk=x=>{
  if(!x||typeof x!=='object')return;
  if(x.nodeType==='VariableDeclaration'&&x.mutability==='immutable')names[x.id]=x.name;
  for(const v of Object.values(x)){if(v&&typeof v==='object')walk(v);}
 };
 asts.forEach(walk);
 for(const id of Object.keys(token.deployedBytecode.immutableReferences||{}))need(names[id],'cannot resolve immutable '+id);
 artifactCache={token,timelock,names};
 return artifactCache;
}

export async function rpc(url,method,params=[]){
 let last;
 for(let attempt=0;attempt<3;attempt++){
  try{
   const r=await fetch(url,{method:'POST',redirect:'error',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params}),signal:AbortSignal.timeout(30000)});
   if(!r.ok)throw new Error('HTTP '+r.status);
   const b=await r.json();
   if(b.error){const e=new Error(method+': '+b.error.message);e.data=b.error.data;e.rpc=true;throw e;}
   return b.result;
  }catch(e){
   last=e;
   if(e.rpc||method.startsWith('eth_send')||method.startsWith('anvil_'))throw e;
   await sleep(500*(attempt+1));
  }
 }
 throw new Error(method+' failed: '+last.message);
}
export async function call(url,to,iface,name,args=[],block='latest'){
 const data=iface.encodeFunctionData(name,args);
 const out=await rpc(url,'eth_call',[{to,data},block]);
 need(out&&out!=='0x',name+' returned no data from '+to);
 const d=iface.decodeFunctionResult(name,out);
 return d.length===1?d[0]:d;
}
export const code=(url,a,block='latest')=>rpc(url,'eth_getCode',[a,block]);

export function endpoints(chainId,env=process.env){
 const defaults=chainId===8453
  ?['https://mainnet.base.org','https://base-rpc.publicnode.com']
  :['https://sepolia.base.org','https://base-sepolia-rpc.publicnode.com'];
 const primary=env.BASE_RPC||defaults[0];
 const secondary=env.BASE_RPC_SECONDARY||defaults.find(x=>x!==primary)||defaults[1];
 need(primary!==secondary,'BASE_RPC and BASE_RPC_SECONDARY must differ');
 return {primary,secondary};
}

export async function prepare(env=process.env,options={}){
 const req=name=>{
  const v=env[name];
  need(typeof v==='string'&&v.trim()!=='', 'missing required input '+name);
  return v.trim();
 };
 const chainText=req('CHAIN_ID');
 need(chainText==='8453'||chainText==='84532','CHAIN_ID must be 8453 or 84532');
 const chainId=Number(chainText);
 const mainnet=chainId===8453;
 const hasExisting=Boolean(env.SAFE_ADDRESS&&env.SAFE_ADDRESS.trim());
 const missing=[];
 const required=['GUARDIAN','TIMELOCK_DELAY','OPERATORS','OPERATOR_THRESHOLD','VAULT_OPERATORS','VAULT_CONFIG','VAULT_SOURCE','VAULT_WASM','BBC_VAULT','BBC_GENESIS_ID','DEPLOYER'];
 if(!hasExisting)required.push('SAFE_OWNERS','SAFE_THRESHOLD');
 for(const k of required)if(typeof env[k]!=='string'||env[k].trim()==='')missing.push(k);
 need(missing.length===0,'missing required input(s): '+missing.join(', '));

 const bbcChainId=mainnet?3149922305:3149922307;
 const network=mainnet?'mainnet':'regtest';
 const hrp=mainnet?'bbc':'rbbc';
 const deployer=address(req('DEPLOYER'),'DEPLOYER');
 const guardian=address(req('GUARDIAN'),'GUARDIAN');
 const delay=integer(req('TIMELOCK_DELAY'),'TIMELOCK_DELAY',{min:1n,max:30n*86400n});
 need(!mainnet||delay>=172800n,'TIMELOCK_DELAY on Base mainnet (8453) must be at least 172800 seconds (48 hours)');
 for(const k of ['PER_TX_CAP','DAILY_CAP'])need(env[k]===undefined,k+' is obsolete and must be unset; deployment has no caps');
 const operators=unique(list(req('OPERATORS'),'OPERATORS').map((x,i)=>address(x,'OPERATORS['+i+']')),'OPERATORS');
 need(operators.length===3,'OPERATORS must contain exactly three EVM addresses');
 const threshold=integer(req('OPERATOR_THRESHOLD'),'OPERATOR_THRESHOLD',{min:2n,max:3n});
 const vaultOperators=unique(list(req('VAULT_OPERATORS'),'VAULT_OPERATORS').map((x,i)=>bbcAddress(x,hrp,'VAULT_OPERATORS['+i+']').hex),'VAULT_OPERATORS');
 need(vaultOperators.length===3,'VAULT_OPERATORS must contain exactly three BBC addresses');
 const vault=bbcAddress(req('BBC_VAULT'),hrp,'BBC_VAULT');
 const genesis=hex32(req('BBC_GENESIS_ID'),'BBC_GENESIS_ID');
 if(mainnet)need(genesis===MAINNET_GENESIS,'BBC_GENESIS_ID is not the BBC mainnet genesis');
 else need(genesis!==MAINNET_GENESIS,'Base Sepolia must not bind to BBC mainnet');

 const cfgPath=path.resolve(req('VAULT_CONFIG'));
 const sourcePath=path.resolve(req('VAULT_SOURCE'));
 const wasmPath=path.resolve(req('VAULT_WASM'));
 const cfg=readJson(cfgPath,'VAULT_CONFIG');
 const src=fs.readFileSync(sourcePath,'utf8');
 const wasm=fs.readFileSync(wasmPath);
 need(wasm.length>4&&wasm.subarray(0,4).equals(Buffer.from([0,97,115,109])),'VAULT_WASM is not a wasm module');
 const parsed=parseVaultSource(src);
 need(normalizeVault(src)===normalizeVault(fs.readFileSync(path.join(ROOT,'vault/src/lib.rs'),'utf8')),'VAULT_SOURCE differs from this repository vault beyond operators, threshold and caps');
 need(Number(cfg.bbc_chain_id)===bbcChainId&&typeof cfg.bbc_chain_id!=='boolean','vault config bbc_chain_id mismatch');
 need(hex32(cfg.genesis_id,'vault config genesis_id')===genesis,'vault config genesis mismatch');
 need(hex32(cfg.vault_hex,'vault config vault_hex')===vault.hex,'vault config address mismatch');
 if(cfg.vault_bech32m!==undefined)need(cfg.vault_bech32m===vault.bech32m,'vault config bech32m mismatch');
 const codeHash=vaultCodeHash(wasm);
 need(hex32(cfg.vault_code_hash,'vault config vault_code_hash')===codeHash,'VAULT_WASM code hash does not match vault config');
 need(hex32(cfg.vault_sha256,'vault config vault_sha256')==='0x'+sha(wasm),'VAULT_WASM sha256 does not match vault config');
 need(Array.isArray(cfg.operator_evm)&&cfg.operator_evm.length===3,'vault config operator_evm must have three entries');
 need(Array.isArray(cfg.operator_bbc)&&cfg.operator_bbc.length===3,'vault config operator_bbc must have three entries');
 for(let i=0;i<3;i++){
  need(same(address(cfg.operator_evm[i],'vault config operator_evm'),operators[i]),'OPERATORS does not match vault config at index '+i);
  need(bbcAddress(cfg.operator_bbc[i],hrp,'vault config operator_bbc').hex===vaultOperators[i],'VAULT_OPERATORS does not match vault config at index '+i);
  need(parsed.operators[i]===vaultOperators[i],'VAULT_OPERATORS does not match vault source at index '+i);
  need(wasm.includes(Buffer.from(vaultOperators[i].slice(2),'hex')),'VAULT_WASM does not contain operator '+i);
 }
 need(parsed.threshold===threshold,'OPERATOR_THRESHOLD does not match vault source');
 if(cfg.threshold!==undefined)need(integer(cfg.threshold,'vault config threshold')===threshold,'OPERATOR_THRESHOLD does not match vault config');
 else need(!mainnet,'mainnet vault config must include threshold');
 for(const k of ['max_lock','max_release','daily_release_limit'])need(cfg[k]===undefined,'vault config '+k+' is obsolete; use an uncapped vault');

 const urls=endpoints(chainId,env);
 let safe;
 if(hasExisting){
  const existing=address(env.SAFE_ADDRESS.trim(),'SAFE_ADDRESS');
  need(Number(await rpc(urls.primary,'eth_chainId'))===chainId,'RPC chain id does not match CHAIN_ID');
  const owners=(await call(urls.primary,existing,safeAbi,'getOwners')).map(x=>E.getAddress(x));
  const t=await call(urls.primary,existing,safeAbi,'getThreshold');
  if(env.SAFE_OWNERS!==undefined&&env.SAFE_OWNERS!==''){
   const want=unique(list(env.SAFE_OWNERS,'SAFE_OWNERS').map((x,i)=>address(x,'SAFE_OWNERS['+i+']')),'SAFE_OWNERS');
   need(json(want.map(lower).sort())===json(owners.map(lower).sort()),'existing Safe owners do not match SAFE_OWNERS');
  }
  if(env.SAFE_THRESHOLD!==undefined&&env.SAFE_THRESHOLD!=='')need(integer(env.SAFE_THRESHOLD,'SAFE_THRESHOLD')===t,'existing Safe threshold does not match SAFE_THRESHOLD');
  safe={mode:'existing',address:existing,owners,threshold:Number(t)};
 }else{
  const owners=unique(list(req('SAFE_OWNERS'),'SAFE_OWNERS').map((x,i)=>address(x,'SAFE_OWNERS['+i+']')),'SAFE_OWNERS');
  need(owners.length<=15,'too many Safe owners');
  const t=integer(req('SAFE_THRESHOLD'),'SAFE_THRESHOLD',{min:1n,max:BigInt(owners.length)});
  safe={mode:'new',owners,threshold:Number(t)};
 }
 need(safe.threshold>=2,'Safe threshold must be at least 2');
 need(safe.threshold<=safe.owners.length,'invalid Safe threshold');
 need(!safe.owners.some(x=>same(x,deployer)),'deployer must not be a Safe owner');
 need(!same(guardian,deployer),'deployer must not be the guardian');
 need(!operators.some(x=>same(x,deployer)),'deployer must not be a bridge operator');
 need(!operators.some(x=>same(x,guardian)),'guardian must be separate from bridge operators');
 if(mainnet){
  const all=[deployer,guardian,...operators,...safe.owners].map(lower);
  need(!all.some(x=>TEST_ACCOUNTS.includes(x)),'mainnet configuration contains a known test account');
  const testVaultOps=['3b118f557971c6465f5a331d0167695e15d30af26e591858dd30f1342f78a7d8','dfa2bd2587fb86dcf704db3603d8be6e49e3d7f8d9283cae115ad5eb4ab2e2a3','767aee4bb9f5c9954e4476046b1e10ae4bbc2af28f8d20b13588007649d21417'];
  need(!vaultOperators.some(x=>testVaultOps.includes(x.slice(2))),'mainnet configuration contains a known test BBC operator');
 }

 const art=options.build===false?null:build();
 const name=mainnet?'Wrapped BBC':'Wrapped BBC (Base Sepolia)';
 const params={
  schema:2,chainId,deployer,safe,guardian,
  timelockDelay:delay.toString(),
  emergencyLimits:{mint:'0',burn:'0',windowSeconds:86400},
  windDown:{initial:false,cutoff:'next-lock-nonce',permanent:true},
  operators,operatorThreshold:Number(threshold),vaultOperators,
  bbcChainId,bbcNetwork:network,bbcGenesis:genesis,bbcVault:vault.hex,bbcVaultBech32m:vault.bech32m,
  vaultCodeHash:codeHash,vaultSha256:'0x'+sha(wasm),vaultSourceSha256:'0x'+sha(src),
  tokenName:name,tokenSymbol:'wBBC',safeInfrastructure:SAFE,
  artifacts:art?{
   tokenCreation:'0x'+sha(art.token.bytecode.object),
   tokenRuntime:'0x'+sha(art.token.deployedBytecode.object),
   timelockCreation:'0x'+sha(art.timelock.bytecode.object),
   timelockRuntime:'0x'+sha(art.timelock.deployedBytecode.object)
  }:null
 };
 params.deploymentCode=Object.fromEntries(['relayer/wind-down.mjs','deploy/common.mjs','deploy/deploy.mjs','deploy/verify.mjs','deploy/safe-1.4.1.json'].map(f=>[f,'0x'+sha(fs.readFileSync(path.join(ROOT,f)))]));
 safe.salt=BigInt(hash({version:'wind-down-r4',chainId,deployer,owners:safe.owners,threshold:safe.threshold,guardian,bbcVault:vault.hex})).toString();
 return {params,paramsHash:hash(params),art,urls};
}

export async function checkBbc(p,env=process.env,opts={}){
 const {fork=false}=opts;
 if(fork&&!env.BBC_RPC)return {checked:false,reason:'fork simulation only; BBC_RPC not provided'};
 need(env.BBC_RPC&&env.BBC_RPC.trim(),'missing required input BBC_RPC');
 const info=await rpc(env.BBC_RPC,'bbc_chainInfo',{});
 need(info.chain_id===p.bbcChainId,'BBC RPC chain mismatch');
 need(info.network===p.bbcNetwork,'BBC RPC network mismatch');
 need(hex32(info.genesis_id,'BBC node genesis')===p.bbcGenesis,'BBC RPC genesis mismatch');
 const a=await rpc(env.BBC_RPC,'bbc_getAccount',{address:p.bbcVaultBech32m});
 need(a&&typeof a.code_hash==='string'&&hex32(a.code_hash,'BBC account code_hash')===p.vaultCodeHash,'deployed BBC vault code hash mismatch');
 const paused=await rpc(env.BBC_RPC,'bbc_call',{address:p.bbcVaultBech32m,entry:'paused',args:'',gas_limit:1000000});
 need(paused&&paused.ok===true&&paused.output==='00','BBC vault is paused or pause state is unavailable');
 const view=await rpc(env.BBC_RPC,'bbc_call',{address:p.bbcVaultBech32m,entry:'wind_down',args:'',gas_limit:1000000});
 need(view&&view.ok===true,'BBC vault wind_down view unavailable; r6 vault required');
 const w=decodeWindDownStatus(view.output);
 // Existing deployments may legitimately be in wind-down during post-launch verification.
 need(opts.allowWindDown===true||!w.active,'BBC vault is already in wind-down');
 return {checked:true,height:info.best_height,codeHash:p.vaultCodeHash,paused:false,windDown:{active:w.active,cutoffNonce:w.cutoffNonce.toString(),cutoffHeight:w.cutoffHeight.toString()}};
}

export async function checkSafeInfrastructure(url,chainId){
 need(Number(await rpc(url,'eth_chainId'))===chainId,'RPC chain id does not match CHAIN_ID');
 for(const [name,c] of [['factory',SAFE.factory],['singleton',SAFE.singleton],['fallbackHandler',SAFE.fallbackHandler]]){
  const cde=await code(url,c.address);
  need(cde!=='0x'&&E.keccak256(cde)===c.codeHash,'canonical Safe '+name+' code hash mismatch');
 }
}

const word=v=>E.zeroPadValue(E.toBeHex(v),32).slice(2);
function shortString(s){
 const b=Buffer.from(s,'utf8');need(b.length<=31,'token name too long');
 const out=Buffer.alloc(32);b.copy(out);out[31]|=b.length;return out.toString('hex');
}
export function expectedRuntime(ctx,which,addresses){
 const p=ctx.params;
 if(which==='timelock'){
  need(Object.keys(ctx.art.timelock.deployedBytecode.immutableReferences||{}).length===0,'unexpected timelock immutables');
  return ctx.art.timelock.deployedBytecode.object;
 }
 const a=ctx.art.token.deployedBytecode;
 const out=Buffer.from(a.object.slice(2),'hex');
 const domain=E.TypedDataEncoder.hashDomain({name:'WrappedBBC',version:'1',chainId:p.chainId,verifyingContract:addresses.token});
 const vals={
  _cachedDomainSeparator:domain.slice(2),
  _cachedChainId:word(p.chainId),
  _cachedThis:word(addresses.token),
  _hashedName:E.id('WrappedBBC').slice(2),
  _hashedVersion:E.id('1').slice(2),
  _name:shortString('WrappedBBC'),
  _version:shortString('1'),
  bbcChainId:word(p.bbcChainId),bbcVault:p.bbcVault.slice(2)
 };
 for(const [id,refs] of Object.entries(a.immutableReferences||{})){
  const n=ctx.art.names[id];need(vals[n]!==undefined,'unhandled immutable '+n);
  for(const r of refs){need(r.length===32,'unexpected immutable length');Buffer.from(vals[n],'hex').copy(out,r.start);}
 }
 return '0x'+out.toString('hex');
}

export async function checkSafe(url,p,safe,block='latest'){
 const singleton=await rpc(url,'eth_getStorageAt',[safe,E.ZeroHash,block]);
 need(same('0x'+singleton.slice(-40),SAFE.singleton.address),'Safe singleton mismatch');
 const singletonCode=await code(url,SAFE.singleton.address,block);
 need(E.keccak256(singletonCode)===SAFE.singleton.codeHash,'Safe singleton code hash mismatch');
 const actual=await code(url,safe,block);
 need(E.keccak256(actual)===SAFE_PROXY_RUNTIME_HASH,'Safe proxy runtime code mismatch');
 const owners=(await call(url,safe,safeAbi,'getOwners',[],block)).map(x=>E.getAddress(x));
 need(json(owners.map(lower).sort())===json(p.safe.owners.map(lower).sort()),'Safe owners mismatch');
 need(Number(await call(url,safe,safeAbi,'getThreshold',[],block))===p.safe.threshold,'Safe threshold mismatch');
 need(await call(url,safe,safeAbi,'VERSION',[],block)===SAFE.version,'Safe version mismatch');
 const sentinel='0x0000000000000000000000000000000000000001';
 const modules=await call(url,safe,safeAbi,'getModulesPaginated',[sentinel,10],block);
 need(modules[0].length===0&&same(modules[1],sentinel),'Safe has enabled modules');
 const guard=await rpc(url,'eth_getStorageAt',[safe,E.id('guard_manager.guard.address'),block]);
 need(BigInt(guard)===0n,'Safe has a guard');
 const fallback=await rpc(url,'eth_getStorageAt',[safe,E.id('fallback_manager.handler.address'),block]);
 need(same('0x'+fallback.slice(-40),SAFE.fallbackHandler.address),'Safe fallback handler mismatch');
 return {owners,threshold:p.safe.threshold,codeHash:E.keccak256(actual)};
}

export const SAFE_PROXY_RUNTIME_HASH='0xd7d408ebcd99b2b70be43e20253d6d92a8ea8fab29bd3be7f55b10032331fb4c';
