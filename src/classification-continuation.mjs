import {FeishuError,client} from './feishu.mjs';
import {getFeishuToken} from './auth.mjs';
import {CLASSIFICATION_MUTATION,MAX_CLASSIFICATION_ITEMS} from './classification-model.mjs';

export const classificationChunkSize=10;
const table='finance_classification_continuations';
const exactText=value=>typeof value==='string'?value:Array.isArray(value)?value.map(part=>part?.text??'').join(''):null;

export async function stageClassification(env,user,guard,envelopes,fingerprint) {
  const existing=await env.DB.prepare(`SELECT fingerprint FROM ${table} WHERE owner_id=? AND request_id=? LIMIT 1`)
    .bind(user,guard.request_id).first();
  if(existing&&existing.fingerprint!==fingerprint)throw new FeishuError('conflict','同一分类请求号对应不同的拟写入计划');
  const now=Date.now();
  const updates=envelopes.map((item,index)=>env.DB.prepare(`
    INSERT INTO ${table}(owner_id,request_id,ordinal,fingerprint,envelope_json)
    SELECT ?,?,?,?,? WHERE EXISTS (
      SELECT 1 FROM finance_write_guards
      WHERE user_id=? AND request_id=? AND fence=? AND status='running' AND phase IS NULL AND lease_until>?
    ) ON CONFLICT(owner_id,request_id,ordinal) DO UPDATE SET envelope_json=excluded.envelope_json
  `).bind(user,guard.request_id,index,fingerprint,JSON.stringify(item),user,guard.request_id,guard.fence,now));
  const results=await env.DB.batch(updates);
  if(results.some(row=>row.meta?.changes!==1))throw new FeishuError('unknown','分类拟写入计划的锁已失效');
}

export async function loadStagedClassification(env,user,batch,hash) {
  if(batch.classification_continuation!==1)return null;
  const rows=(await env.DB.prepare(`SELECT ordinal,fingerprint,envelope_json FROM ${table}
    WHERE owner_id=? AND request_id=? ORDER BY ordinal`).bind(user,batch.request_id).all()).results;
  if(!rows||rows.length!==batch.expected.length)return null;
  const envelopes=[];
  for(const [index,row] of rows.entries()){
    const expected=batch.expected[index],entry=JSON.parse(row.envelope_json);
    const {storage_key,body_hash,envelope}=entry;
    if(row.ordinal!==index||row.fingerprint!==batch.fingerprint||!envelope||storage_key!==expected.storage_key||body_hash!==expected.body_hash||
      envelope.user!==user||envelope.request_id!==batch.request_id||envelope.record_key!==expected.record_key||
      envelope.table!=='flows'||envelope.version!==expected.version||await hash(envelope)!==body_hash)return null;
    envelopes.push(entry);
  }
  return envelopes;
}

export async function clearStagedClassification(env,user,requestId) {
  await env.DB.prepare(`DELETE FROM ${table} WHERE owner_id=? AND request_id=?`).bind(user,requestId).run();
}

function attachmentTokens(values) {
  return Array.isArray(values)?values.map(file=>file?.file_token):[];
}

export async function observedClassificationFacts(batch,rows,{hash,stripStorage}) {
  if(batch.tool!==CLASSIFICATION_MUTATION||!Array.isArray(batch.expected)||!batch.expected.length||
    batch.expected.length>MAX_CLASSIFICATION_ITEMS||!batch.uploads_complete||batch.files?.length||batch.attachments?.length)return null;
  const expected=new Map(),keys=new Set();
  for(const row of batch.expected){
    if(row?.table!=='flows'||typeof row.storage_key!=='string'||typeof row.record_key!=='string'||
      !Number.isSafeInteger(row.version)||row.version<2||!/^([a-f0-9]{64})$/.test(row.body_hash??'')||
      expected.has(row.storage_key)||keys.has(row.record_key))return null;
    expected.set(row.storage_key,row);
    keys.add(row.record_key);
  }
  const observed=new Set();
  for(const row of rows){
    const key=row._storage_key,entry=expected.get(key);
    if(!entry&&row.request_id!==batch.request_id)continue;
    if(!entry||observed.has(key)||row.user!==batch.user||row.request_id!==batch.request_id||row.table!=='flows'||
      row.kind!=='fact'||row.void||row.record_key!==entry.record_key||row.version!==entry.version||
      row._manual_amount!==undefined||await hash(stripStorage(row))!==entry.body_hash||
      JSON.stringify(attachmentTokens(row._classification_attachments))!==JSON.stringify(attachmentTokens(entry.attachments)))return null;
    observed.add(key);
  }
  const firstMissing=batch.expected.findIndex(row=>!observed.has(row.storage_key));
  return {completed:observed.size,total:batch.expected.length,prefix:firstMissing<0?batch.expected.length:firstMissing};
}

const manifest=(expected,start,end)=>expected.slice(start,end).map(row=>[row.storage_key,row.body_hash]);

export async function classificationCheckpointObserved(batch,source,observed,hash) {
  const {phase,checkpoint}=source, evidence=checkpoint?.evidence;
  if(!observed||observed.prefix!==observed.completed||!evidence||checkpoint.scope?.tool!==batch.tool||
    checkpoint.scope?.request_id!==batch.request_id)return false;
  const {completed,total}=observed;
  if(phase==='classification_ready')return checkpoint.state==='prepared'&&evidence.total===total&&evidence.completed===completed;
  if(!['sent','confirmed'].includes(checkpoint.state))return false;
  if(phase==='fact'){
    const last=batch.expected[completed-1];
    return Boolean(last&&evidence.method==='POST'&&evidence.table==='flows'&&
      evidence.storage_key===last.storage_key&&evidence.body_hash===last.body_hash);
  }
  if(phase==='classification_facts'){
    const {start,end,table:target,digest}=evidence;
    return target==='flows'&&Number.isSafeInteger(start)&&start>=0&&end===completed&&end>start&&end-start<=classificationChunkSize&&
      digest===await hash(manifest(batch.expected,start,end));
  }
  return false;
}

export async function pauseClassification(guard,completed,total) {
  const progress={completed,total};
  await guard.checkpoint('classification_ready',progress);
  return {status:'in_progress',request_id:guard.request_id,tool:CLASSIFICATION_MUTATION,phase:'classification_ready',progress};
}

export async function writeClassificationChunk({env,user,guard,batch,envelopes,start,factFields,canonical,hash}) {
  const end=Math.min(envelopes.length,start+classificationChunkSize);
  const expected=new Map();
  const records=envelopes.slice(start,end).map(({storage_key,envelope},index)=>{
    const attachments=batch.expected[start+index].attachments;
    const fields={...factFields(envelope),记录键:storage_key,正文:canonical(envelope),...(attachments?.length?{附件:attachments}:{})};
    expected.set(storage_key,fields);
    return {fields};
  });
  const bindings=JSON.parse(env.FEISHU_TABLE_IDS);
  const tableId=bindings.flows??bindings['期间收支'];
  if(!/^tbl[A-Za-z0-9_-]+$/.test(tableId??''))throw new FeishuError('configuration','流水表绑定无效');
  const api=client({appToken:env.FEISHU_APP_TOKEN,getToken:()=>getFeishuToken(env,user),fetchImpl:env.FINANCE_FETCH||fetch});
  const evidence={table:'flows',start,end,digest:await hash(manifest(batch.expected,start,end))};
  const data=await api.request(`${api.tablesPath}/${tableId}/records/batch_create`,{
    method:'POST',json:{records},beforeSend:()=>guard.beforeWrite('classification_facts',evidence)
  });
  if(!Array.isArray(data.records)||data.records.length!==records.length||new Set(data.records.map(record=>record?.record_id)).size!==records.length)
    throw new FeishuError('unknown','分类写入响应数量不符');
  for(const record of data.records){
    const fields=record?.fields,key=exactText(fields?.记录键),wanted=expected.get(key);
    if(!wanted||!/^rec[A-Za-z0-9_-]+$/.test(record.record_id??'')||exactText(fields.正文)!==wanted.正文||
      Number(fields.金额分)!==wanted.金额分)throw new FeishuError('unknown','分类写入响应与原拟写入内容不符');
    expected.delete(key);
  }
  await guard.confirmWrite('classification_facts',evidence);
  return end;
}
