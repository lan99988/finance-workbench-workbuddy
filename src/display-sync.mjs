import {nativeCategoryRollups} from './classification-chart.mjs';
import {DISPLAY_TABLE_SCHEMAS} from './display-schema.mjs';
const text=v=>Array.isArray(v)&&v.every(x=>typeof x?.text==='string')?v.map(x=>x.text).join(''):v;
const body=v=>{try{return typeof v==='string'?JSON.parse(v):JSON.parse(text(v));}catch{return null;}};
const same=(old,desired)=>Object.entries(desired).filter(([k])=>!['正文','更新时间'].includes(k)).every(([k,v])=>JSON.stringify(text(old[k])??null)===JSON.stringify(v??null));
/** Owner guard required. Five complete reads then <=500 records per batch.
 * No per-record IO and no retries after uncertain or partial responses. */
export async function syncDisplayProjection({adapter,rows,request_id,owner_id,canWrite=async()=>true,includeCategoryRollups=false}){
 if(!request_id||!owner_id||!Array.isArray(rows))throw new TypeError('stable sync request and owner required');
 if(includeCategoryRollups)rows=[...rows,...nativeCategoryRollups(rows)];
 const keys=new Set(DISPLAY_TABLE_SCHEMAS.map(t=>t.key)),seen=new Set();
 for(const r of rows){const k=JSON.stringify([r.table,r.record_key]);if(!keys.has(r.table)||!r.record_key||r.fields?.记录键!==r.record_key||seen.has(k))throw new TypeError('invalid or duplicate projection key');seen.add(k);}
 let written=0,skipped=0,phase='read';
 try{
  const old=new Map(await Promise.all([...keys].map(async table=>[table,await adapter.listRecords(table)])));
  const plans=[];
  for(const schema of DISPLAY_TABLE_SCHEMAS){
   const table=schema.key,index=new Map(),creates=[],updates=[];
   for(const r of old.get(table)){const key=text(r.fields.记录键);if(index.has(key))throw Error('duplicate projection key');index.set(key,r);}
   const clear=Object.fromEntries(schema.fields.map(f=>[f.field_name,null]));
   for(const r of rows.filter(r=>r.table===table)){
    const existing=index.get(r.record_key),existingBody=body(existing?.fields.正文);
    if(existing&&existingBody?.owner_id!==owner_id)throw Error('projection ownership conflict');
    const fields={...clear,...r.fields,正文:{owner_id,request_id,projection:true}};
    if(existing&&same(existing.fields,fields)){skipped++;continue;}
    (existing?updates:creates).push({record_key:r.record_key,...(existing?{record_id:existing.record_id}:{}),fields});
   }
   for(const r of old.get(table)){
    const b=body(r.fields.正文),key=text(r.fields.记录键);
    if(b?.owner_id!==owner_id||!b.projection||seen.has(JSON.stringify([table,key]))||text(r.fields.状态)==='obsolete')continue;
    updates.push({record_id:r.record_id,record_key:key,fields:{记录键:key,状态:'obsolete',更新时间:new Date().toISOString(),正文:{owner_id,request_id,projection:true}}});
   }
   plans.push({table,creates,updates});
  }
  for(const p of plans)for(const [mode,records]of [['create',p.creates],['update',p.updates]])for(let i=0;i<records.length;i+=500){phase=`${p.table}:batch_${mode}`;if(!await canWrite(phase))return {status:'superseded',request_id,written,skipped,phase,message:'原写入锁已释放或易主，停止旧投影同步；未重放事实。'};const chunk=records.slice(i,i+500);await adapter.batchDisplayRecords(p.table,mode,chunk);written+=chunk.length;}
  return {status:'completed',request_id,written,skipped};
 }catch(error){
  if(error?.kind==='api'||error?.kind==='validation')return {status:'failed',request_id,written,skipped,phase,provider_code:error.code};
  return {status:'unknown',request_id,written,skipped,phase,message:'检查原同步批次；不自动重试。事实账本保存状态独立。'};
 }
}
export function validateDisplayBindings(value,factIds={}){
 const ids=typeof value==='string'?JSON.parse(value):value,keys=DISPLAY_TABLE_SCHEMAS.map(t=>t.key);
 if(!ids||Object.keys(ids).length!==keys.length||keys.some(k=>typeof ids[k]!=='string'||!/^tbl[A-Za-z0-9]+$/.test(ids[k]))||new Set(Object.values(ids)).size!==5||Object.values(ids).some(v=>Object.values(factIds).includes(v)))throw new TypeError('five independent display bindings required');return ids;
}
