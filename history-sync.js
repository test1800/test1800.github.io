// Independent source snapshots. A cursor belongs only to its own history URL;
// it must never be advanced by another market, Record file, or display range.
(() => {
 'use strict';
 const active=new Map(),memory=new Map(),validatorMemory=new Map();
 const workers=new Set([
  'financial-chart-history.rahdatair.workers.dev',
  'coin-chart-history.info-intoken.workers.dev',
  'crypto-chart-history.ftara1398.workers.dev'
 ]);
 const REUSE_MS=4000;
 function remember(key,value){
  memory.delete(key);memory.set(key,value);
  while(memory.size>12)memory.delete(memory.keys().next().value);
 }
 function rememberValidator(key,value){
  validatorMemory.delete(key);validatorMemory.set(key,value);
  while(validatorMemory.size>80)validatorMemory.delete(validatorMemory.keys().next().value);
 }
 function disk(key,value){
  return new Promise((resolve,reject)=>{
   if(!window.indexedDB){resolve(null);return;}
   const req=indexedDB.open('rah-history-responses-v1',1);
   req.onupgradeneeded=()=>{if(!req.result.objectStoreNames.contains('responses'))req.result.createObjectStore('responses')};
   req.onerror=req.onblocked=()=>reject(req.error||new Error('History cache database unavailable'));
   req.onsuccess=()=>{
    const db=req.result;let op;
    try{
     const tx=db.transaction('responses',value?'readwrite':'readonly'),store=tx.objectStore('responses');
     op=value?store.put(value,key):store.get(key);
     tx.oncomplete=()=>resolve(op?.result??null);
     tx.onabort=()=>reject(tx.error||new Error('History cache transaction aborted'));
     tx.onerror=()=>reject(tx.error||new Error('History cache transaction failed'));
    }catch(error){reject(error)}
    txSafeClose(db);
   };
  });
 }
 function txSafeClose(db){try{db.close()}catch{}}
 async function readValidator(target,legacy){
  const key='validator:'+target;
  let value=validatorMemory.get(key);
  if(!value)value=await disk(key).catch(()=>null);
  if(!value&&legacy?.target===target&&(legacy.etag||legacy.modified))value={etag:legacy.etag||'',modified:legacy.modified||'',checkedAt:Number(legacy.checkedAt||legacy.checked)||0};
  if(value)rememberValidator(key,value);
  return value||null;
 }
 async function saveValidator(target,response,checkedAt){
  const key='validator:'+target,prior=await readValidator(target,null);
  const unchanged=response?.status===304||response?.status===204;
  const value={
   etag:response?.headers?.get?.('etag')||(unchanged?prior?.etag:'')||'',
   modified:response?.headers?.get?.('last-modified')||(unchanged?prior?.modified:'')||'',
   checkedAt:Number(checkedAt)||Date.now()
  };
  rememberValidator(key,value);
  await disk(key,value).catch(()=>{});
  return value;
 }
 async function forgetValidator(target){
  if(!target)return;
  const key='validator:'+target;validatorMemory.delete(key);
  if(!window.indexedDB)return;
  await new Promise(resolve=>{
   const req=indexedDB.open('rah-history-responses-v1',1);
   req.onerror=req.onblocked=()=>resolve();
   req.onsuccess=()=>{const db=req.result;try{const tx=db.transaction('responses','readwrite');tx.objectStore('responses').delete(key);tx.oncomplete=tx.onerror=tx.onabort=()=>{txSafeClose(db);resolve()};}catch{txSafeClose(db);resolve()}};
  }).catch(()=>{});
 }
 function decode(text,url){
  let root;
  try{root=JSON.parse(String(text).replace(/^\uFEFF/,''))}catch{return null}
  let owner=root;
  if(Array.isArray(root)&&root.length===1&&root[0]?.type==='history')owner=root[0];
  if(owner&&typeof owner==='object'&&!Array.isArray(owner)){
   for(const key of ['result','record']){
    const nested=owner[key];
    if(nested&&typeof nested==='object'&&!Array.isArray(nested)&&['history','points','records','data'].some(k=>Array.isArray(nested[k]))){owner=nested;break}
   }
  }
  const field=['history','points','records','data'].find(k=>Array.isArray(owner?.[k]));
  const rows=field?owner[field]:owner;
  if(!Array.isArray(rows)||owner?.error||owner?.success===false||owner?.hasMore||owner?.has_more)return null;
  const expected=url.searchParams.get('symbol');
  if(expected&&owner.symbol&&String(owner.symbol).toUpperCase()!==expected.toUpperCase())return null;
  const map=new Map();let last=0;
  for(const row of rows){
   if(!row)return null;
   const stamp=Array.isArray(row)?row[0]:row.t??row.timestamp_ms??row.timestamp??row.timeMs??row.time??row.datetime??row.date??row.ts??row.x??row.createdAt??row.created_at;
   const price=Array.isArray(row)?row[1]:row.v??row.value??row.price??row.close??row.c??row.last??row.y??row.average??row.avg??row.averagePrice??row.average_price??row.priceAverage??row.price_average??row.liveAverage??row.live_average;
   const t=globalPulseHistoryTimestamp(stamp),v=Number(String(price).replace(/,/g,''));
   if(!Number.isFinite(t)||t<=0||t>Date.now()+86400000||!Number.isFinite(v)||v<=0)return null;
   map.set(t,row);if(t>last)last=t;
  }
  return {map,last,precision:owner?.precision===undefined||owner?.precision===null?null:Number(owner.precision)||0,pack(values){
   if(!field)return JSON.stringify(values);
   owner[field]=values;if('count' in owner)owner.count=values.length;
   return JSON.stringify(root);
  }};
 }
 function earliest(map){let value=Infinity;for(const stamp of map.keys())if(stamp<value)value=stamp;return value;}
 function mergeInto(previous,incoming){
  for(const [stamp,row] of incoming.map)previous.map.set(stamp,row);
  previous.last=Math.max(Number(previous.last)||0,Number(incoming.last)||0);
  return previous;
 }
 async function request(target,timeout,legacy){
  const validator=await readValidator(target,legacy);
  const headers={Accept:'application/json, application/x-ndjson'};
  if(validator?.etag)headers['If-None-Match']=validator.etag;
  if(validator?.modified)headers['If-Modified-Since']=validator.modified;
  const send=extraHeaders=>fetchWithTimeoutNetwork(target,{headers:extraHeaders,cache:'no-cache'},timeout);
  try{return await send(headers)}
  catch(error){
   // Conditional headers can trigger a CORS preflight on older Worker configs.
   // Retry once without validators; never suppress non-CORS/network errors.
   if(Object.keys(headers).length===1||!(error instanceof TypeError))throw error;
   return send({Accept:headers.Accept});
  }
 }
 async function sync(url,timeout){
  const key=url.href;
  const old=memory.get(key)||await disk(key).catch(()=>null);
  const oldChecked=Number(old?.checkedAt??old?.checked)||0;
  if(old?.text&&oldChecked>0&&Date.now()-oldChecked<REUSE_MS)return old;
  const previous=old?.text?decode(old.text,url):null;
  // Never request an incremental slice unless the existing complete archive
  // can be decoded and safely merged. Otherwise repair from the base URL.
  const incremental=!!(old?.last&&!old.static&&previous);
  const requestUrl=new URL(key);
  if(incremental)requestUrl.searchParams.set('since',String(old.last));
  let target=incremental?requestUrl.href:key;
  let response=await request(target,timeout,old?.target===target?old:null),fallbackToFull=false;
  if(incremental&&[400,404,405,416,422].includes(response.status)){
   target=key;fallbackToFull=true;response=await request(target,timeout,old?.target===target?old:null);
  }
  if(response.status===304){
   if(old?.text){
    const checkedAt=Date.now();await saveValidator(target,response,checkedAt);
    const result={...old,static:!!old.static||!!fallbackToFull,target,checkedAt,checked:checkedAt};remember(key,result);
    await disk(key,result).catch(()=>{});
    if(old.target&&old.target!==target&&old.target!==key)await forgetValidator(old.target);
    return result;
   }
   // A cacheless 304 is not usable. Retry once without conditional headers.
   response=await fetchWithTimeoutNetwork(target,{headers:{Accept:'application/json, application/x-ndjson'},cache:'no-cache'},timeout);
  }
  if(response.status===204&&old?.text){const checkedAt=Date.now();await saveValidator(target,response,checkedAt);const result={...old,static:!!old.static||!!fallbackToFull,target,checkedAt,checked:checkedAt};remember(key,result);await disk(key,result).catch(()=>{});return result;}
  if(!response.ok&&target!==key){
   target=key;fallbackToFull=true;response=await request(target,timeout,old?.target===target?old:null);
  }
  if(!response.ok)throw new Error('History HTTP '+response.status);
  let text=await response.text(),next=decode(text,url),fullOnly=!!old?.static||fallbackToFull;
  // Invalid, incompatible or non-decodable incremental payloads are never
  // returned alone: fetch the complete source to avoid losing older candles.
  if(incremental&&(!next||(next.map.size&&next.precision!==null&&next.precision!==previous.precision))){
   target=key;fallbackToFull=true;response=await request(target,timeout,old?.target===target?old:null);
   if(response.status===304&&old?.text){
    const checkedAt=Date.now();await saveValidator(target,response,checkedAt);
    const result={...old,static:!!old.static||!!fallbackToFull,target,checkedAt,checked:checkedAt};remember(key,result);await disk(key,result).catch(()=>{});if(old.target&&old.target!==target&&old.target!==key)await forgetValidator(old.target);return result;
   }
   if(!response.ok)throw new Error('History repair HTTP '+response.status);
   text=await response.text();next=decode(text,url);fullOnly=true;
  }
  if(!next){
   // Preserve the caller's established parser for legacy/NDJSON variants.
   // Do not store an undecodable cursor or replace a known-good full archive.
   if(old?.text&&incremental)return old;
   return {text};
  }
  if(old?.text){
   const base=previous||decode(old.text,url);
   if(base&&(next.precision===null||base.precision===next.precision)){
    if(next.precision===null)next.precision=base.precision;
    if(incremental){
     const archiveStart=earliest(base.map);
     // Workers that ignore `since` generally return the archive's first point
     // and a large fraction of its rows. Detect that once, then use the
     // validator-protected base URL on subsequent refreshes.
     if(next.map.size>=Math.max(1,Math.floor(base.map.size*0.8))&&Number.isFinite(archiveStart)&&next.map.has(archiveStart))fullOnly=true;
    }
    mergeInto(base,next);
    text=base.pack([...base.map].sort((a,b)=>a[0]-b[0]).map(entry=>entry[1]));
    next.last=base.last;
   }else if(incremental){
    // Do not combine incompatible precision/schema snapshots.
    return old;
   }
  }
  const checkedAt=Date.now();
  await saveValidator(target,response,checkedAt);
  if(old?.target&&old.target!==target&&old.target!==key)await forgetValidator(old.target);
  const result={text,last:next.last,precision:next.precision??old?.precision??0,static:fullOnly,target,checkedAt,checked:checkedAt};
  remember(key,result);
  if(!old||old.text!==text||old.target!==target||old.static!==fullOnly||old.last!==result.last||old.precision!==result.precision){
   await disk(key,result).catch(()=>{});
  }else{
   // Persist check time so a reload does not immediately repeat an unchanged fetch.
   await disk(key,result).catch(()=>{});
  }
  return result;
 }
 window.rahHistoryFetch=async(input,timeout=20000)=>{
  const url=new URL(input);
  if(!workers.has(url.hostname)||url.pathname!=='/history')return window.rahRecordResponse(url.href,timeout);
  const key=url.href;
  if(!active.has(key))active.set(key,sync(url,timeout).finally(()=>active.delete(key)));
  const result=await active.get(key);
  return new Response(result.text,{headers:{'Content-Type':'application/json'}});
 };
})();
