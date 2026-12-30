// Decoder for the r6 vault view wind_down(): active u8 | cutoff_nonce u64 LE | cutoff_height u64 LE.
export function decodeWindDownStatus(output){
 let b;
 if(typeof output==='string'){
  const h=output.startsWith('0x')?output.slice(2):output;
  if(h.length!==34||!/^[0-9a-fA-F]{34}$/.test(h))throw new Error('wind_down: expected exactly 17 bytes');
  b=Buffer.from(h,'hex');
 }else if(output instanceof Uint8Array){
  if(output.length!==17)throw new Error('wind_down: expected exactly 17 bytes');
  b=Buffer.from(output);
 }else throw new Error('wind_down: expected exactly 17 bytes');
 const active=b[0];
 if(active!==0&&active!==1)throw new Error('wind_down: invalid active flag');
 const cutoffNonce=b.readBigUInt64LE(1);
 const cutoffHeight=b.readBigUInt64LE(9);
 if(active===0&&(cutoffNonce!==0n||cutoffHeight!==0n))throw new Error('wind_down: inactive view has nonzero cutoff');
 return {active:active===1,cutoffNonce,cutoffHeight};
}

// Strict decoder for producing transactions: inactive vaults fail closed.
export function decodeWindDown(output){
 const d=decodeWindDownStatus(output);
 if(!d.active)throw new Error('wind_down: vault wind-down is not active');
 return d;
}
