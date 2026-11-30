import { FeishuAdapter, feishuBase } from './feishu.mjs';
import { SIX_TABLE_SCHEMAS } from './schema.mjs';
import { parseMoney, allocateShares, overview, cashReconcile } from './domain.mjs';
import { getFeishuToken } from './auth.mjs';
import { buildDashboard } from './display.mjs';
import {DISPLAY_TABLE_SCHEMAS} from './display-schema.mjs';
import {syncDisplayProjection,validateDisplayBindings} from './display-sync.mjs';
import {nativeMonthlyComparisonRows} from './monthly-trend-display.mjs';
import {ownsWriteGuard,reconcileWriteGuard} from './guard.mjs';
import {shanghaiToday} from './calendar.mjs';
import {CLASSIFICATION_INBOX,CLASSIFICATION_MUTATION,ClassificationError} from './classification-model.mjs';
import {classificationInbox,readClassificationState} from './classification-rules.mjs';
import {planFinanceClassifications} from './classification-ledger.mjs';
import {REIMBURSEMENT_TOOL,assertReimbursementCorrection,listReimbursements,planReimbursements,reimbursementAllocations} from './reimbursements.mjs';
import {reviewHoldKeys} from './reimbursement-review-store.mjs';
import {reconstructClassificationEnvelopes} from './classification-reconstruction.mjs';
import {classificationCheckpointObserved,classificationChunkSize,clearStagedClassification,
  loadStagedClassification,observedClassificationFacts,pauseClassification,stageClassification,writeClassificationChunk} from './classification-continuation.mjs';
import {inspectStatementSideEffect,isStatementSideEffect,isUnfundedStatementFlow,planStatementCommit,
  statementCommitTools,statementFactsObserved,statementFlowFields,statementLedgerView,statementManifest,
  verifyStatementManifest,verifyStatementSource,writeStatementFacts} from './statement-ledger.mjs';

import {AttachmentError,MAX_ATTACHMENT_BATCH_BYTES,validateFile,downloadChatGPTFile} from './chatgpt-attachments.mjs';

export {validateFile,downloadChatGPTFile};
const FACT_TABLES = ['accounts', 'members', 'snapshots', 'flows', 'reconciliations'];
const MUTATIONS = new Set(['sync_finance_dashboard','manage_finance_member','resolve_finance_review','manage_finance_account','set_finance_shares','import_finance_records','reconcile_finance_period','correct_finance_record',CLASSIFICATION_MUTATION,REIMBURSEMENT_TOOL,...statementCommitTools]);
function reimbursementLearningExclusions(state,cases) {
  const affected=new Set(cases.flatMap(c=>c.links.filter(l=>l.role==='purchase'||l.role==='returned').map(l=>l.record_key)));
  return state.batches.filter(b=>state.committed.has(b.request_id)&&b.tool===CLASSIFICATION_MUTATION)
    .flatMap(b=>(b.result.classification_learning?.records??[]).filter(r=>affected.has(r.record_key)&&r.observations?.length)
      .map(r=>({request_id:b.request_id,record_key:r.record_key})));
}
const queues = new Map();
const own = (o,k) => Object.prototype.hasOwnProperty.call(o,k);
const object = x => x !== null && typeof x === 'object' && !Array.isArray(x);
class FinanceError extends Error {
  constructor(code,message,status='failed') { super(message);this.code=code;this.safeMessage=message;this.status=status; }
}
function fail(code,message,status) { throw new FinanceError(code,message,status); }
function id(x,label='标识') {
  if(typeof x!=='string'||!x.trim()||x!==x.trim()||x.length>200||/[\u0000-\u001f]/.test(x)) fail('invalid_input',`${label}须为不超过200字的非空字符串`);
  return x;
}
function date(x) {
  if(typeof x!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(x)) fail('invalid_date','日期须为YYYY-MM-DD');
  const d=new Date(`${x}T00:00:00Z`);
  if(!Number.isFinite(d.getTime())||d.toISOString().slice(0,10)!==x) fail('invalid_date','日期不是有效日历日期');
  return x;
}
function canonical(value,seen=new Set()) {
  if(value===null||typeof value==='string'||typeof value==='boolean')return JSON.stringify(value);
  if(typeof value==='number'&&Number.isFinite(value))return JSON.stringify(value);
  if(!object(value)&&!Array.isArray(value)||seen.has(value)) fail('invalid_input','参数必须为有限、无循环的JSON');
  seen.add(value);
  try {return Array.isArray(value)?`[${value.map(v=>canonical(v,seen)).join(',')}]`:`{${Object.keys(value).sort().map(k=>`${JSON.stringify(k)}:${canonical(value[k],seen)}`).join(',')}}`;} finally {seen.delete(value);}
}
async function hash(x) {
  const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(typeof x==='string'?x:canonical(x)));
  return Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join('');
}
function text(x) {
  if(typeof x==='string')return x;
  if(Array.isArray(x)&&x.every(v=>typeof v?.text==='string'))return x.map(v=>v.text).join('');
  return null;
}
function decode(row,table) {
  let body;
  try{body=JSON.parse(text(row.fields?.正文));}catch{fail('corrupt_ledger',`${table}表存在无法解析的正文，请先核对原台账`);}
  if(!object(body)||body.schema_version!==1||typeof body.request_id!=='string'||typeof body.user!=='string') fail('incompatible_ledger',`${table}表存在不兼容的正文格式，不能忽略后计算汇总`);
  // Compare only existing numeric projections; display names may legitimately
  // differ from canonical IDs, and legacy schemas may omit the readable amount.
  const rawProjectedAmount=row.fields?.金额分;
  const projectedAmount=typeof rawProjectedAmount==='string'&&rawProjectedAmount.trim()?Number(rawProjectedAmount):rawProjectedAmount;
  const canonicalAmount=table==='snapshots'?body.data?.balance_minor:table==='flows'?body.data?.amount_minor:undefined;
  const storage={_storage_key:text(row.fields.记录键),_record_id:row.record_id,
    ...(table==='audit'?{_audit_status:text(row.fields.状态)}:{}),
    ...(body.classification_source_request_id?{_classification_attachments:row.fields?.附件}:{}),
  };
  if(Number.isFinite(projectedAmount)&&Number.isFinite(canonicalAmount)&&projectedAmount!==canonicalAmount) {
    return {...body,...storage,_manual_amount:projectedAmount};
  }
  return {...body,...storage};
}
async function read(adapter,table,user) {
  return (await adapter.listRecords(table)).map(r=>decode(r,table)).filter(b=>b.user===user);
}
function auditKey(user,requestId){return `request:${encodeURIComponent(user)}:${encodeURIComponent(requestId)}`;}
function stripStorage(body){const {_storage_key,_record_id,_manual_amount,_classification_attachments,_audit_status,...rest}=body;return rest;}
function factFields(envelope) {
  const d=envelope.data, f={正文:envelope,状态:envelope.void?'void':'active'};
  if(d.ownership)f.个人公有=d.ownership==='shared'?'公有':'个人';
  if(envelope.table==='accounts')Object.assign(f,{账户名称:d.name||d.id,账户类型:d.kind||d.type||'unspecified',持有人:d.owner_id||'',币种:d.currency||'CNY'});
  else if(d.account_id)f.账户名称=d.account_id;
  const day=d.as_of||d.date||d.effective_from||d.end;
  if(day&&envelope.table!=='reconciliations')f.业务日期=Date.parse(`${day}T00:00:00Z`);
  if(['snapshots','flows','reconciliations'].includes(envelope.table)&&day)f.月份=day.slice(0,7);
  if(Number.isSafeInteger(d.balance_minor))f.金额分=d.balance_minor;
  if(Number.isSafeInteger(d.amount_minor))f.金额分=d.amount_minor;
  if(Number.isSafeInteger(d.self_minor))f.本人应占分=d.self_minor;
  if(envelope.table==='members')Object.assign(f,{成员名称:d.members.map(m=>m.member_id).join('、'),份额分子:10000,份额分母:10000});
  if(envelope.table==='flows')Object.assign(f,{收支名称:d.name||envelope.record_key,收支类型:d.kind});
  if(envelope.table==='reconciliations') {
    f.对账名称=`${d.account_id} ${d.start}—${d.end}`;
    if(Number.isSafeInteger(d.accounts?.[0]?.difference_minor))f.差额分=d.accounts[0].difference_minor;
  }
  return f;
}
function writeCheckpoint(guard,phase,evidence) {
  if(!guard)return undefined;
  return {
    before:intent=>guard.beforeWrite(phase,{...evidence,...intent}),
    confirmed:receipt=>guard.confirmWrite(phase,{...evidence,...receipt}),
  };
}
async function saveBatch(adapter,batch,guard,phase,previousBody) {
  const storage_key=auditKey(batch.user,batch.request_id),body=stripStorage(batch);
  const checkpoint=guard&&writeCheckpoint(guard,phase,{table:'audit',storage_key,body_hash:await hash(body)});
  const record=await adapter.upsert('audit',storage_key,{
    操作名称:batch.tool,操作人:batch.user,状态:batch.status,
    关联记录键:batch.statement_source_key??(batch.tool===REIMBURSEMENT_TOOL?batch.result.cases.map(x=>x.case_id).join('、'):batch.expected.map(x=>x.record_key).join('、')),
    业务日期:Date.parse(`${batch.created_at.slice(0,10)}T00:00:00Z`),正文:body,附件:batch.attachments||[],
  },{...checkpoint,recordId:batch._record_id,createOnly:!batch._record_id,
    ...(previousBody?{previousFields:{正文:canonical(previousBody)}}:{})});
  batch._record_id=record.record_id;
}
const emptyBatchCanCommit = batch => batch.review_records?.length>0||
  ['sync_finance_dashboard','manage_finance_member','resolve_finance_review',REIMBURSEMENT_TOOL].includes(batch.tool);
// Recovery is strictly read-only. A negative read never proves a timed-out write failed.
async function resolveBatch(adapter,batch,user,cache) {
  if(!batch.uploads_complete||!Array.isArray(batch.expected)||(batch.files||[]).length!==(batch.attachments||[]).length)return {verified:false,batch};
  if(statementCommitTools.has(batch.tool)) {
    if(!batch.statement_manifest)return {verified:false,batch};
    const rows=cache?.get('flows')??await read(adapter,'flows',user);
    cache?.set('flows',rows);
    const verified=await verifyStatementManifest(batch,rows,{hashValue:hash,stripStorage,checkReadable:!cache});
    return {verified,batch,recovered:!isCommitted(batch)};
  }
  if(!batch.expected.length)return {verified:isCommitted(batch)&&emptyBatchCanCommit(batch)&&
    (batch.tool!==REIMBURSEMENT_TOOL||batch._audit_status===batch.status),batch};
  for(const expected of batch.expected) {
    if(!FACT_TABLES.includes(expected.table))fail('corrupt_ledger','批次含有非法目标表');
    let fact;
    const attachments=expected.attachments??batch.attachments;
    if(cache) {
      if(!cache.has(expected.table))cache.set(expected.table,await read(adapter,expected.table,user));
      const matches=cache.get(expected.table).filter(b=>b._storage_key===expected.storage_key);
      if(matches.length!==1)return {verified:false,batch};
      fact=matches[0];
      if(expected.attachments&&!attachmentsMatch({附件:fact._classification_attachments},attachments))return {verified:false,batch};
    } else {
      const row=await adapter.findRecordByKey(expected.table,expected.storage_key);
      if(!row||!attachmentsMatch(row.fields,attachments))return {verified:false,batch};
      fact=decode(row,expected.table);
      if(fact._manual_amount!==undefined)fail('manual_edit_needs_review','原批次可读金额与正文不一致，请核实后生成更正版本');
    }
    if(fact.user!==user||fact.request_id!==batch.request_id||fact.table!==expected.table||fact.kind!=='fact'||
      await hash(stripStorage(fact))!==expected.body_hash)return {verified:false,batch};
  }
  return {verified:true,batch,recovered:!['completed','needs_review'].includes(batch.status)};
}
async function ledger(adapter,user,allowManual=false,committedOnly=false) {
  const batches=await read(adapter,'audit',user);
  const unique=new Set();
  for(const b of batches) {
    if(b.kind!=='operation'||!Array.isArray(b.expected)||unique.has(b.request_id))fail('corrupt_ledger','操作台账存在不兼容或重复的批次');
    unique.add(b.request_id);
  }
  const cache=new Map(await Promise.all(FACT_TABLES.map(async table=>[table,await read(adapter,table,user)])));
  const committed=new Set(), pending=[];
  for(const b of batches) {
    if(isAbortedClassification(b))continue;
    const resolution=await resolveBatch(adapter,b,user,cache);
    if(resolution.verified&&(!(committedOnly||statementCommitTools.has(b.tool))||(isCommitted(b)&&b.status===b.result?.status)))committed.add(b.request_id);
    else pending.push(b.request_id);
  }
  const all={},active={};
  for(const table of FACT_TABLES) {
    const rows=cache.get(table);all[table]=rows;
    const versions=new Map();
    for(const row of rows) {
      if(row.kind!=='fact'||row.table!==table||!object(row.data)||!Number.isInteger(row.version)||row.version<1||!row.record_key)fail('corrupt_ledger',`${table}表事实版本格式不兼容`);
      if(!committed.has(row.request_id))continue;
      const previous=versions.get(row.record_key);
      if(previous?.version===row.version)fail('version_conflict','同一业务键出现重复版本，请核对并发写入');
      if(!previous||row.version>previous.version)versions.set(row.record_key,row);
    }
    active[table]=[...versions.values()].filter(x=>!x.void&&!x.test&&!x.data?.test&&!x.data?.is_test&&x.data?.environment!=='test');
  }
  const manual=Object.values(active).flat().filter(r=>r._manual_amount!==undefined);
  const enabled=new Set(active.accounts.filter(r=>r.data.status!=='inactive').map(r=>r.data.id));
  active.accounts=active.accounts.filter(r=>enabled.has(r.data.id));
  for(const t of ['members','snapshots','flows','reconciliations'])active[t]=active[t].filter(r=>enabled.has(r.data.account_id)||(t==='flows'&&isUnfundedStatementFlow(r.data)));
  if(manual.length&&!allowManual)fail('manual_edit_needs_review','可读金额与正文不一致，请核实后通过更正流程生成新版本');
  return {batches,all,active,pending,manual,committed};
}
/** Pure projection from verified batches only; no dashboard construction or IO. */
function openReviewCount(state){
  const pending=new Set(state.pending),open=new Set(),resolved=new Set();
  const batches=state.batches.filter(b=>!pending.has(b.request_id)&&!b.void&&!b.test&&!b.data?.test&&!b.data?.is_test&&b.data?.environment!=='test');
  for(const b of batches){
    for(let i=0;i<(b.review_records||[]).length;i++)open.add(`review:${b.request_id}:${i}`);
    if(b.tool==='resolve_finance_review'&&typeof b.result?.review_id==='string')resolved.add(b.result.review_id);
  }
  for(const key of resolved)open.delete(key);
  return open.size;
}
function accountData(input,user) {
  if(!object(input))fail('invalid_input','account须为对象');
  const d={...input};id(d.id,'account.id');
  if(!['private','shared'].includes(d.ownership))fail('invalid_input','ownership须为private或shared');
  if(d.ownership==='private'){d.owner_id=d.owner_id||user;id(d.owner_id,'owner_id');}
  if(d.currency!==undefined&&d.currency!=='CNY')fail('unsupported_currency','当前仅支持CNY');
  d.currency='CNY';return d;
}
function sharesData(args) {
  const account_id=id(args.account_id,'account_id'),effective_from=date(args.effective_from);
  if(!Array.isArray(args.members))fail('invalid_input','members须为完整份额数组');
  const members=args.members.map(m=>({...m}));
  allocateShares(0,members);
  const data={account_id,effective_from,members};
  if(args.effective_to!==undefined){data.effective_to=date(args.effective_to);if(data.effective_to<=effective_from)fail('invalid_date','到期日须晚于生效日');}
  return data;
}
function requireAccount(state,accountId) {
  const account=state.active.accounts.find(x=>x.data.id===accountId);
  if(!account)fail('account_not_found','请先创建对应账户，不能猜测账户归属');
  return account.data;
}
function correctionProvenance(target,state) {
  const batch=state.batches.find(row=>row.request_id===target.request_id);
  const expected=batch?.expected.find(row=>row.storage_key===target._storage_key);
  const attachments=(expected?.attachments??batch?.attachments??[]).map(({file_token})=>({file_token}));
  return {attachments,classification_source_record_id:target.classification_source_record_id??target._record_id,
    classification_source_request_id:target.classification_source_request_id??target.request_id};
}
function normalizeRecord(raw,state,statement=false) {
  if(!object(raw))fail('invalid_input','每条记录须为对象');
  const account_id=statement&&raw.account_id===null?null:id(raw.account_id,'account_id');
  if(account_id!==null)requireAccount(state,account_id);
  if(raw.currency!==undefined&&raw.currency!=='CNY')fail('unsupported_currency','当前仅支持CNY');
  const amount_minor=parseMoney(raw.amount);
  if(raw.kind==='snapshot'&&!statement) {
    const as_of=date(raw.as_of);
    return {table:'snapshots',record_key:raw.record_key?id(raw.record_key,'record_key'):`snapshot:${account_id}:${as_of}`,data:{account_id,as_of,balance_minor:amount_minor,currency:'CNY'}};
  }
  if(raw.kind!=='activity')fail('invalid_input','kind须为snapshot或activity');
  if(amount_minor<0)fail('invalid_input','流水金额须非负，方向由type表示');
  const types={income:'income',expense:'expense',refund:'refund',buy:'investment_buy',sell:'investment_sell',transfer_in:'transfer_in',transfer_out:'transfer_out',investment_buy:'investment_buy',investment_sell:'investment_sell'};
  let kind=types[raw.type];
  if(raw.type==='transfer') {
    if(!['in','out'].includes(raw.direction))fail('transfer_direction_required','transfer须明确direction=in/out，双边账户各提供一条');
    kind=raw.direction==='in'?'transfer_in':'transfer_out';
  }
  if(!kind)fail('invalid_input','不支持该activity.type');
  const record_key=id(raw.record_key||raw.source_id,'流水record_key/source_id');
  const granularity=raw.granularity||'detail';
  if(!['detail','category_total','period_total'].includes(granularity))fail('invalid_input','不支持该granularity');
  const data={account_id,kind,amount_minor,currency:'CNY',id:record_key,mode:granularity==='detail'?'detail':'summary',granularity};
  if(data.mode==='detail')data.date=date(raw.date||raw.occurred_at||raw.as_of);
  else {
    data.start=date(raw.period_start);data.end=date(raw.period_end);
    if(data.start>=data.end)fail('invalid_date','汇总期间须起始早于结束，边界为(start,end]');
    id(raw.coverage_id,'汇总coverage_id');
  }
  if(raw.coverage_id!==undefined)data.coverage_id=id(raw.coverage_id,'coverage_id');
  if(raw.detail_complete!==undefined){if(typeof raw.detail_complete!=='boolean')fail('invalid_input','detail_complete须为布尔值');data.detail_complete=raw.detail_complete;}
  if(raw.category!==undefined)data.category=raw.category;
  if(raw.name!==undefined)data.name=raw.name;
  for(const k of ['merchant','purpose','channel'])if(raw[k]!==undefined)data[k]=id(raw[k],k);
  if(statement)Object.assign(data,statementFlowFields(raw,data,id,fail));
  return {table:'flows',record_key,data};
}
export async function validatedLocalFile(file,env){
 if(env.FINANCE_SOURCE_AGENT!=='workbuddy'||!(env.AGENT_UPLOADS instanceof Map)||file.source!=='agent_upload'||typeof file.sha256!=='string'||file.file_id!==`local-${file.sha256}`)fail('unsafe_file','本地文件必须来自已认证agent请求');
 if(Object.keys(file).some(k=>!['source','file_id','file_name','mime_type','sha256'].includes(k)))fail('unsafe_file','本地文件描述符含非法字段');
 const local=env.AGENT_UPLOADS.get(file.file_id);
 if(!local||!(local.blob instanceof Blob)||local.sha256!==file.sha256||local.name!==file.file_name||local.blob.type!==file.mime_type)fail('unsafe_file','缺少匹配的认证原图；禁止URL回退');
 const actual=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',await local.blob.arrayBuffer())),b=>b.toString(16).padStart(2,'0')).join('');
 if(actual!==file.sha256)fail('unsafe_file','原图hash不匹配');
 return local;
}
function tableKey(value) {return SIX_TABLE_SCHEMAS.find(t=>t.key===value||t.name===value)?.key;}
function resultOf(batch,recovered=false) {
  return {...batch.result,request_id:batch.request_id,...(recovered?{recovered:true}:{})};
}
const isCommitted = batch => ['completed','needs_review'].includes(batch.status);
const isAbortedClassification = batch => batch.tool===CLASSIFICATION_MUTATION&&batch.status==='aborted'&&batch._audit_status==='aborted'&&
  batch.termination?.request_id===batch.request_id&&batch.termination.code==='classification_abandoned';
function attachmentsMatch(fields,attachments=[]) {
  if(!attachments.length)return true;
  const cell=fields?.附件;
  return Array.isArray(cell)&&cell.length===attachments.length&&attachments.every((attachment,index)=>
    typeof attachment.file_token==='string'&&attachment.file_token===cell[index]?.file_token);
}
async function originalBatch(adapter,user,requestId,env) {
  id(requestId,'request_id');
  const row=await adapter.findRecordByKey('audit',auditKey(user,requestId));
  if(!row)return null;
  const batch=decode(row,'audit');
  if(batch.user!==user||batch.request_id!==requestId||batch.kind!=='operation'||!object(batch.result)) {
    fail('corrupt_ledger','原批次的编号、归属或正文不匹配');
  }
  const auditState=text(row.fields.状态);
  const commitConfirmed=isCommitted(batch)&&auditState===batch.status&&batch.result.status===batch.status;
  if(batch.tool===CLASSIFICATION_MUTATION){
    if(isAbortedClassification(batch)&&auditState==='aborted')return {batch,commitConfirmed,auditState,resolution:{verified:false}};
    const classificationRows=await read(adapter,'flows',user);
    const observed=await observedClassificationFacts(batch,classificationRows,{hash,stripStorage});
    const verified=Boolean(observed&&observed.total===observed.completed&&attachmentsMatch(row.fields,batch.attachments));
    return {batch,resolution:{verified,recovered:!isCommitted(batch)},commitConfirmed,auditState,observed};
  }
  const resolution=attachmentsMatch(row.fields,batch.attachments)?await resolveBatch(adapter,batch,user):{verified:false};
  if(resolution.verified&&statementCommitTools.has(batch.tool)&&!await verifyStatementSource(env,user,batch)) {
    resolution.verified=false;
  }
  return {batch,resolution,commitConfirmed};
}
function originalStatus(found,requestId) {
  if(!found)return {status:'unknown',request_id:requestId,code:'batch_not_observed',message:'未查到原批次，不能据此判定写入失败或重发。'};
  const {batch,resolution,commitConfirmed,observed,auditState}=found;
  if(isAbortedClassification(batch)&&auditState==='aborted')return {status:'aborted',request_id:requestId,tool:batch.tool,verified:true,commit_confirmed:false};
  if(batch.tool===CLASSIFICATION_MUTATION&&!commitConfirmed)return {status:'unknown',request_id:requestId,tool:batch.tool,
    code:'unverified_batch',message:'原分类批次尚未完整提交，请使用原编号核对。',
    ...(observed?{progress:{completed:observed.completed,total:observed.total}}:{})};
  if(!resolution.verified)return {status:'unknown',request_id:requestId,tool:batch.tool,code:'unverified_batch',message:'原批次尚未核实完整，保留原request_id，禁止自动重发。',review_records:batch.review_records||[]};
  if(statementCommitTools.has(batch.tool)&&!commitConfirmed) {
    return {status:'unknown',request_id:requestId,tool:batch.tool,code:'statement_commit_pending',
      verified:true,commit_confirmed:false,ready_to_finalize:true};
  }
  return {...resultOf(batch,resolution.recovered),status:'succeeded',tool:batch.tool,business_status:batch.result.status,verified:true,commit_confirmed:commitConfirmed};
}
async function executeMutation(name,args,adapter,env,user) {
  id(args.request_id,'request_id');
  const guard=env.FINANCE_WRITE_CONTEXT;
  if(guard&&(guard.user_id!==user||guard.request_id!==args.request_id||guard.tool!==name)) {
    fail('write_context_mismatch','调用与持久写入上下文不匹配');
  }
  const statement=statementCommitTools.has(name);
  const fingerprint=await hash({name,args});
  const found=await originalBatch(adapter,user,args.request_id,env), old=found?.batch;
  if(old) {
    if(old.fingerprint!==fingerprint)fail('request_conflict','同一request_id不得用于不同工具或不同参数');
    if(isAbortedClassification(old)&&found.auditState==='aborted')return originalStatus(found,args.request_id);
    if(!found.resolution.verified||(guard&&!found.commitConfirmed))return {status:'unknown',request_id:args.request_id,message:'原批次尚未核实提交，不重发。'};
    return found.commitConfirmed?afterCommit(env,resultOf(old)):resultOf(old,found.resolution.recovered);
  }
  const state=await ledger(adapter,user,true,name===CLASSIFICATION_MUTATION);
  const pending=state.batches.find(batch=>!isAbortedClassification(batch)&&(state.pending.includes(batch.request_id)||!isCommitted(batch)));
  if(pending) {
    return {status:'unknown',state:'not_started',request_id:pending.request_id,attempted_request_id:args.request_id,
      code:'unresolved_batch',blocker:{request_id:pending.request_id,tool:pending.tool,phase:pending.phase??null,status:'unknown'},
      message:'本请求尚未开始，请先查询并核对原批次。'};
  }
  if(state.manual.length&&!(name==='correct_finance_record'&&args.accept_manual_edit===true)) {
    fail('manual_edit_needs_review','可读金额与正文不一致，请核实后通过更正流程生成新版本');
  }
  const planned=[],review_records=[];
  let result={status:'completed'}, files=[];
  if(name===REIMBURSEMENT_TOOL){
    result=planReimbursements(args,state,user);
    const exclusions=reimbursementLearningExclusions(state,result.cases);
    if(exclusions.length)result.learning_exclusions=exclusions;
  } else if(name===CLASSIFICATION_MUTATION) {
    const [preferences,holds]=await Promise.all([readClassificationState(env,user),reviewHoldKeys(env,user)]);
    const classification=planFinanceClassifications(args,state,user,preferences,holds);
    planned.push(...classification.planned);
    result=classification.result;
  } else if(name==='manage_finance_member') {
    const member_id=id(args.member_id,'member_id'),display_name=id(args.display_name,'display_name');
    const known=member_id===user||state.active.members.some(r=>r.data.members.some(m=>m.member_id===member_id))||state.active.accounts.some(r=>r.data.owner_id===member_id);
    if(!known)fail('member_not_found','只允许维护已有持有人显示名称，不创建或猜测身份');
    result={status:'completed',member_id,display_name};
  } else if(name==='resolve_finance_review') {
    const review_id=id(args.review_id,'review_id'),resolution=id(args.resolution,'resolution');
    const item=buildDashboard(state,user,shanghaiToday()).reviews.find(r=>r.review_id===review_id);
    if(!item||item.status==='closed')fail('review_not_open','问题不存在或已关闭');
    if(!['dismiss','linked_record'].includes(args.action))fail('invalid_input','action须为dismiss或linked_record');
    if(args.action==='linked_record'&&!['snapshots','flows'].some(t=>state.active[t].some(r=>r.record_key===args.record_key)))fail('record_not_found','须先保存核实后的事实再关联关闭');
    result={status:'completed',review_id,resolution,action:args.action,record_key:args.record_key||null};
  } else if(name==='manage_finance_account') {
    const d=accountData(args.account,user);
    if(state.active.accounts.some(x=>x.data.id===d.id))fail('record_exists','账户已存在，更正请使用correct_finance_record');
    planned.push({table:'accounts',record_key:`account:${d.id}`,data:d});result.account_id=d.id;
    if(d.ownership==='shared')result.shares_status='needs_confirmation';
  } else if(name==='set_finance_shares') {
    const d=sharesData(args);const account=requireAccount(state,d.account_id);
    if(account.ownership!=='shared')fail('invalid_ownership','仅共同账户设置成员份额');
    planned.push({table:'members',record_key:`shares:${d.account_id}:${d.effective_from}`,data:d});
  } else if(statement) {
    const statementPlan=planStatementCommit(args,state,{normalizeRecord,fail});
    for(const row of statementPlan.planned)planned.push(row);
    review_records.push(...statementPlan.review_records);
    result=statementPlan.result;
    if(args.reimbursement_operations?.length){
      const flows=planned.map(row=>({...row,version:1}));
      const nextState={...state,active:{...state.active,flows:[...state.active.flows,...flows]}};
      const {cases}=planReimbursements({request_id:args.request_id,operations:args.reimbursement_operations},nextState,user);
      result.reimbursement_cases=cases;
      const exclusions=reimbursementLearningExclusions(state,cases);
      if(exclusions.length)result.learning_exclusions=exclusions;
    }
    result.reimbursement={automatic_count:result.reimbursement_cases?.length??0,review_count:args.reimbursement_review_count??0};
  } else if(name==='import_finance_records') {
    if(!Array.isArray(args.records)||!args.records.length||args.records.length>500)fail('invalid_input','records须包含1至500条记录');
    files=args.files||[];if(!Array.isArray(files)||files.length>20)fail('invalid_input','files须为最多20个文件的数组');
    for(const file of files){if(file?.source==='agent_upload')await validatedLocalFile(file,env);else validateFile(file);}
    if(new Set(files.map(f=>f.file_id)).size!==files.length)fail('invalid_input','files中file_id不可重复');
    for(const raw of args.records) {
      if(object(raw)&&raw.needs_review===true)review_records.push(raw);
      else {if(raw?.needs_review!==undefined&&raw.needs_review!==false)fail('invalid_input','needs_review须为布尔值');planned.push({...normalizeRecord(raw,state),original:raw});}
    }
    result={status:review_records.length?'needs_review':'completed',imported:planned.length,review_count:review_records.length};
  } else if(name==='correct_finance_record') {
    const table=tableKey(args.table);if(!['accounts','members','snapshots','flows'].includes(table))fail('invalid_table','仅可更正账户、份额、快照和收支事实');
    const record_key=id(args.record_key,'record_key');id(args.reason,'reason');
    const target=state.active[table].find(x=>x.record_key===record_key);
    if(!target)fail('record_not_found','没有对应有效业务记录');
    if(state.manual?.length){
      if(state.manual.length!==1||target!==state.manual[0]||!['snapshots','flows'].includes(table)||args.void===true||parseMoney(args.replacement?.amount)!==target._manual_amount)fail('manual_edit_conflict','只允许单个有效记录的整数分手改与明确replacement一致；其他冲突须核对');
    }
    if(args.void!==undefined&&typeof args.void!=='boolean')fail('invalid_input','void须为布尔值');
    if(args.void===true&&args.replacement!==undefined)fail('invalid_input','撤销和替换不能同时提供');
    let data=target.data;
    const provenance=table==='flows'?correctionProvenance(target,state):{};
    if(args.void!==true) {
      if(!object(args.replacement))fail('invalid_input','更正须提供完整replacement或void=true');
      if(table==='accounts'){data=accountData(args.replacement,user);if(data.id!==target.data.id)fail('identity_change','账户更正不能改变id');}
      else if(table==='members'){data=sharesData(args.replacement);if(data.account_id!==target.data.account_id||data.effective_from!==target.data.effective_from)fail('identity_change','份额更正不能改变账户和生效日期');}
      else {
        const source=target.data;
        const statement=table==='flows'&&Boolean(source.statement_event_id);
        const replacement=table==='flows'?{
          ...(source.category===undefined?{}:{category:source.category}),
          ...args.replacement,
          ...Object.fromEntries(Object.entries(source).filter(([key])=>statement&&key.startsWith('statement_'))),
          ...(source.classification?{classification:source.classification}:{}),
          ...(source.products?{products:source.products}:{}),
        }:args.replacement;
        const normalized=normalizeRecord(replacement,state,statement);
        if(normalized.table!==table||normalized.data.account_id!==source.account_id)fail('identity_change','更正不能改变事实类型或账户');
        data=normalized.data;
        if(table==='flows'&&source.classification) data.classification=source.classification;
        if(table==='flows'&&source.products) data.products=source.products;
      }
    }
    if(table==='flows')assertReimbursementCorrection(state,target,args.void===true?null:data);
    if(table==='accounts'&&(data.ownership!==target.data.ownership||data.owner_id!==target.data.owner_id||data.status!==target.data.status)){
      const links=reimbursementAllocations(state);
      if(state.active.flows.some(row=>row.data.account_id===target.data.id&&links.has(row.record_key)))
        fail('reimbursement_in_use','账户仍有代买或报销流水，请先处理关联。');
    }
    if(table==='accounts'&&args.void===true&&['snapshots','flows','members'].some(t=>state.active[t].some(x=>x.data.account_id===target.data.id)))fail('account_in_use','账户仍有关联事实，须先逐项核对撤销');
    planned.push({table,record_key,data,version:target.version+1,previous_storage_key:target._storage_key,void:args.void===true,reason:args.reason,original:args.replacement||{void:true},...provenance});
    result.record_key=record_key;
  } else if(name==='reconcile_finance_period') {
    const account_id=id(args.account_id,'account_id'),start=date(args.start),end=date(args.end);
    if(start>=end)fail('invalid_date','start须早于end');
    const account=requireAccount(state,account_id);
    if(['investment','security','securities','fund','stock'].includes(account.kind||account.type))fail('investment_reconciliation_required','投资持仓须单列估值、交易与损益；不能使用现金余额对账推断总资产变化');
    const snapshots=state.active.snapshots.filter(x=>x.data.account_id===account_id);
    const opening=snapshots.filter(x=>x.data.as_of===start),closing=snapshots.filter(x=>x.data.as_of===end);
    if(opening.length!==1||closing.length!==1)fail('snapshot_range_mismatch','缺少精确对应start/end日期的有效快照，不能用附近日期替代');
    const rows=state.active.flows.filter(x=>x.data.account_id===account_id).map(x=>x.data);
    const relevant=rows.filter(r=>r.mode==='summary'?r.end>start&&r.start<end:r.date>start&&r.date<=end);
    const outcome=cashReconcile([opening[0].data],[closing[0].data],relevant,start,end);
    const coverage_gaps=[];
    for(const kind of ['income','expense','refund','transfer_in','transfer_out','investment_buy','investment_sell']) {
      if(!relevant.some(r=>r.kind===kind&&r.mode==='summary'&&r.start===start&&r.end===end))coverage_gaps.push({kind,reason:'未提供覆盖整个实际快照期间的完整性声明，明细可能不全'});
    }
    const d={account_id,start,end,...outcome,coverage_gaps,scope:'cash_account_only',opening_record_key:opening[0].record_key,closing_record_key:closing[0].record_key};
    planned.push({table:'reconciliations',record_key:`reconcile:${account_id}:${start}:${end}:${args.request_id}`,data:d});
    result={status:'completed',...d};
  }
  const duplicate=new Set();
  for(const p of planned) {
    const identity=canonical([p.table,p.record_key]);if(duplicate.has(identity))fail('duplicate_record','同批次包含重复业务记录键');duplicate.add(identity);
    if(!p.version&&state.all[p.table].some(x=>x.record_key===p.record_key))fail('record_exists','业务记录键已存在，请更正原记录，不能覆盖或换批次重录');
  }
  // Validate the resulting ledger before writing any journal or facts. Custom business
  // keys cannot bypass one-snapshot-per-account/date or ownership/share invariants.
  const prospective={};
  for(const table of FACT_TABLES) {
    prospective[table]=state.active[table].filter(r=>!planned.some(p=>p.table===table&&p.record_key===r.record_key)).map(r=>r.data);
    prospective[table].push(...planned.filter(p=>p.table===table&&!p.void).map(p=>p.data));
  }
  const prospectiveShares=prospective.members.flatMap(d=>d.members.map(m=>({...m,account_id:d.account_id,effective_from:d.effective_from,...(d.effective_to?{effective_to:d.effective_to}:{})})));
  const validationDate=[shanghaiToday(),...prospective.snapshots.map(x=>x.as_of),...prospective.members.map(x=>x.effective_from)].sort().at(-1);
  overview(prospective.accounts,prospective.snapshots,prospectiveShares,validationDate,user);
  const reproject=planned.some(p=>p.table==='accounts'||p.table==='members');
  for(const snapshotData of prospective.snapshots) {
    let p=planned.find(p=>p.table==='snapshots'&&!p.void&&p.data===snapshotData);
    if(!p&&!reproject)continue;
    const a=prospective.accounts.find(a=>a.id===snapshotData.account_id);
    if(!a)fail('account_not_found','快照引用了无效账户');
    const allocation=overview([a],[snapshotData],prospectiveShares,snapshotData.as_of,user).self_minor;
    if(p)p.data={...p.data,self_minor:allocation};
    else if(snapshotData.self_minor!==allocation) {
      const target=state.active.snapshots.find(x=>x.data===snapshotData);
      planned.push({table:'snapshots',record_key:target.record_key,version:target.version+1,previous_storage_key:target._storage_key,reason:'账户归属或份额变更后重新计算本人应占金额',data:{...snapshotData,self_minor:allocation}});
    }
  }
  const now=new Date().toISOString(), expected=[], envelopes=[];
  for(const p of planned) {
    const envelope={schema_version:1,kind:'fact',table:p.table,user,request_id:args.request_id,record_key:p.record_key,version:p.version||1,created_at:now,data:p.data,void:p.void||false};
    for(const k of ['original','reason','previous_storage_key','classification_source_record_id','classification_source_request_id'])if(p[k]!==undefined)envelope[k]=p[k];
    const storage_key=`fact:${await hash([p.table,p.record_key])}:v${envelope.version}:${await hash([user,args.request_id])}`;
    const body_hash=await hash(envelope);
    envelopes.push({storage_key,envelope,body_hash});expected.push({table:p.table,storage_key,record_key:p.record_key,version:envelope.version,body_hash,
      ...(p.attachments?{attachments:p.attachments}:{}),
    });
  }
  const batch={schema_version:1,kind:'operation',user,request_id:args.request_id,tool:name,fingerprint,created_at:now,status:'pending',expected,review_records,result,files:files.map(f=>({file_id:f.file_id,file_name:f.file_name||`${f.file_id}.bin`,mime_type:f.mime_type||'application/octet-stream'})),attachments:[],uploads_complete:files.length===0};
  batch.source_agent=env.FINANCE_SOURCE_AGENT==='workbuddy'?'workbuddy':'chatgpt';
  if(statement) {
    batch.expected=[];
    batch.statement_manifest=await statementManifest(expected.map(row=>[row.storage_key,row.body_hash]),hash);
    batch.statement_source_key=args.source_key;
    batch.statement_source_hash=args.source_hash;
  }
  const useContinuation=name===CLASSIFICATION_MUTATION&&envelopes.length>classificationChunkSize;
  if(useContinuation){
    batch.classification_continuation=1;
    await stageClassification(env,user,guard,envelopes,batch.fingerprint);
  }
  if((name===REIMBURSEMENT_TOOL||result.reimbursement_cases?.length)&&canonical(batch).length>80000)
    fail('invalid_input','往来审计内容过大，请分批保存。');
  const originals=[];
  let originalBytes=0;
  for(const file of files){
    await guard?.assertOwned?.();
    const original=file.source==='agent_upload'?await validatedLocalFile(file,env):await downloadChatGPTFile(file,env.FINANCE_FETCH||fetch);
    originalBytes+=original.blob.size;
    if(originalBytes>MAX_ATTACHMENT_BATCH_BYTES)fail('file_too_large','本批原件合计最多 24 MiB，请分批上传。');
    originals.push(original);
  }
  let phase='audit';
  try {
    await saveBatch(adapter,batch,guard,phase);
    if(useContinuation)return await pauseClassification(guard,0,envelopes.length);
    if(originals.length) {
      for(const [index,original] of originals.entries()) {
        phase='attachment';batch.attachments.push(...await adapter.uploadAttachments([original],writeCheckpoint(guard,phase,{file_index:index})));
        batch.uploads_complete=batch.attachments.length===files.length;
        phase='attachment_journal';await saveBatch(adapter,batch,guard,phase);
      }
    }
    phase=statement?'statement_facts':'fact';
    if(statement) await writeStatementFacts({env,user,guard,envelopes,factFields,canonical,hashValue:hash});
    else for(const [index,{storage_key,envelope}] of envelopes.entries()) {
      const fields=factFields(envelope);
      const attachments=expected[index].attachments??batch.attachments;
      if(attachments.length)fields.附件=attachments;
      const {table,body_hash}=expected[index];
      await adapter.upsert(table,storage_key,fields,{...writeCheckpoint(guard,phase,{table,storage_key,body_hash}),createOnly:true});
    }
    phase='commit';batch.status=result.status;await saveBatch(adapter,batch,guard,phase);
    if(name===REIMBURSEMENT_TOOL||result.reimbursement_cases?.length){
      const checked=await originalBatch(adapter,user,args.request_id,env);
      if(!checked?.commitConfirmed||!checked.resolution.verified||checked.batch.fingerprint!==fingerprint||
        await hash(stripStorage(checked.batch))!==await hash(stripStorage(batch)))throw Error('reimbursement_commit_unverified');
    }
  } catch(error) {
    // An uncertain dispatch keeps its own checkpoint. A repair PUT here could
    // overwrite a successful delayed commit or repeat an ambiguous audit create.
    return {status:'unknown',request_id:args.request_id,code:error instanceof FinanceError?error.code:'write_unverified',phase,message:'原批次未确认完整；部分原图或事实可能已保存。请查询原request_id，不要换号重发。'};
  }
  if(typeof env.FINANCE_AFTER_COMMIT==='function')return afterCommit(env,resultOf(batch));
  if(!env.DB) {
    batch.result.sync=await synchronize(adapter,env,user,args.request_id);
    try{await saveBatch(adapter,batch);}catch{batch.result.sync={status:'unknown',request_id:args.request_id,message:'同步结果日志未确认，不自动重放。'};}
  }
  return resultOf(batch);
}
async function afterCommit(env,result) {
  if(typeof env.FINANCE_AFTER_COMMIT!=='function')return result;
  const {request_id}=result;
  try {
    const sync=await env.FINANCE_AFTER_COMMIT({request_id,result});
    return object(sync)?{...result,sync}:result;
  } catch {
    return {...result,sync:{status:'failed',code:'after_commit_failed',request_id,message:'事实已保存，提交后任务登记未确认。'}};
  }
}
function dashboardSources(env){
 const tableIds=JSON.parse(env.FEISHU_TABLE_IDS);
 const binding=key=>tableIds[key]??tableIds[SIX_TABLE_SCHEMAS.find(schema=>schema.key===key).name];
 return {baseUrl:env.FEISHU_BASE_URL,tableIds:{snapshots:binding('snapshots'),flows:binding('flows')}};
}
async function synchronize(adapter,env,user,request_id,canWrite){
 if(!env.FINANCE_DISPLAY_TABLE_IDS)return {status:'setup_required',message:'未绑定五展示表；事实保存已完成。'};
 try{
  const ids=validateDisplayBindings(env.FINANCE_DISPLAY_TABLE_IDS,JSON.parse(env.FEISHU_TABLE_IDS));
  const state=await ledger(adapter,user,true,Boolean(env.DB));
  const dashboard=buildDashboard({...state,batches:state.batches.filter(b=>!state.pending.includes(b.request_id))},user,shanghaiToday(),dashboardSources(env));
  const display=new FeishuAdapter({appToken:env.FEISHU_APP_TOKEN,tableIds:ids,displaySchemas:DISPLAY_TABLE_SCHEMAS,getToken:()=>getFeishuToken(env,user),fetchImpl:env.FINANCE_FETCH||fetch});
  const rows=[...dashboard.projection_rows,...nativeMonthlyComparisonRows(dashboard.monthly_trend)];
  return await syncDisplayProjection({adapter:display,rows,owner_id:user,request_id,includeCategoryRollups:env.FINANCE_CATEGORY_NATIVE==='1',canWrite:canWrite??(()=>ownsWriteGuard(env,user,request_id))});
 }catch{return {status:'failed',request_id,message:'投影准备失败；事实保存状态独立，请查询台账和待核对项。'};}
}
function financeAdapter(env,user) {
  id(user,'用户身份');if(env.OWNER_ID&&env.OWNER_ID!==user)fail('forbidden','当前用户无权访问该私人台账');
  if(!env.FEISHU_APP_TOKEN||!env.FEISHU_TABLE_IDS)fail('missing_configuration','请配置已有飞书Base和六表绑定，并完成本人授权。','setup_required');
  let tableIds;try{tableIds=JSON.parse(env.FEISHU_TABLE_IDS);}catch{fail('invalid_configuration','FEISHU_TABLE_IDS须为六表名到id的JSON对象','setup_required');}
  return new FeishuAdapter({appToken:env.FEISHU_APP_TOKEN,tableIds,getToken:()=>getFeishuToken(env,user),fetchImpl:env.FINANCE_FETCH||fetch});
}

export async function synchronizeFinance(env,user,request_id,canWrite) {
  try {
    id(request_id,'request_id');
    return await synchronize(financeAdapter(env,user),env,user,request_id,canWrite);
  } catch(error) {
    return {status:error.status==='setup_required'?'setup_required':'failed',request_id,
      message:error.safeMessage||'投影准备失败；事实保存状态独立。'};
  }
}

export function readFinanceWriteStatus(env,user,requestId) {
  return callFinanceTool('get_finance_import_status',{request_id:requestId},env,user);
}

async function checkpointObserved(source,batch,adapter,user) {
  const {phase,checkpoint}=source;
  const expected=checkpoint?.evidence;
  if(checkpoint?.scope?.request_id!==batch.request_id||checkpoint.scope.tool!==batch.tool||!expected)return false;
  if(phase==='fact') {
    return batch.expected.some(item=>item.table===expected.table&&item.storage_key===expected.storage_key&&item.body_hash===expected.body_hash);
  }
  if(phase==='statement_facts'&&statementCommitTools.has(batch.tool)) {
    return statementFactsObserved(batch,expected,await read(adapter,'flows',user),hash,stripStorage);
  }
  if(!['audit','attachment_journal','commit','abort_classification'].includes(phase))return false;
  return expected.table==='audit'&&expected.storage_key===batch._storage_key&&
    (!expected.record_id||expected.record_id===batch._record_id)&&expected.body_hash===await hash(stripStorage(batch));
}

function sameUnclassifiedFact(previous,next) {
  const {classification:before,...beforeFields}=previous.data;
  const {classification:after,...afterFields}=next.data;
  return canonical(beforeFields)===canonical(afterFields);
}
function originalClassificationVersions(state,batch,envelopes) {
  const active=new Map(state.active.flows.map(row=>[row.record_key,row]));
  if(envelopes)return envelopes.every(({envelope})=>{
    const previous=active.get(envelope.record_key);
    return previous&&previous._manual_amount===undefined&&previous.version+1===envelope.version&&
      previous._storage_key===envelope.previous_storage_key&&sameUnclassifiedFact(previous,envelope);
  });
  return batch.expected.every(row=>{
    const previous=active.get(row.record_key);
    return previous&&previous._manual_amount===undefined&&previous.version+1===row.version;
  });
}
async function discardStagedClassification(env,user,batch) {
  if(batch.classification_continuation!==1)return;
  try{await clearStagedClassification(env,user,batch.request_id);}catch{
    console.warn(JSON.stringify({event:'finance_classification_stage_cleanup_pending'}));
  }
}

async function inspectClassificationContinuation({env,user,adapter,source,found,abort=false}) {
  const {batch,observed,auditState}=found;
  const proof=originalStatus(found,batch.request_id);
  const unavailable={result:{...proof,status:'unknown',code:'recovery_evidence_required',
    message:'分类批次的检查点或流水版本需核对，保留原请求号。'}};
  const scoped=source.checkpoint?.scope?.request_id===batch.request_id&&source.checkpoint?.scope?.tool===batch.tool;
  if(isAbortedClassification(batch)&&auditState==='aborted'){
    if(!scoped||source.phase!=='abort_classification'||!await checkpointObserved(source,batch,adapter,user))return unavailable;
    return {result:proof,resume:async()=>{
      await discardStagedClassification(env,user,batch);
      return proof;
    }};
  }
  if(!scoped||!observed||auditState!==batch.status||!['pending','unknown'].includes(batch.status)||
    !isCommitted(batch.result))return unavailable;
  const permittedPhase=['fact','classification_facts','classification_ready'].includes(source.phase);
  const auditedOnly=source.phase==='audit'&&observed.completed===0&&await checkpointObserved(source,batch,adapter,user);
  if(abort){
    if((!permittedPhase&&!auditedOnly)||observed.completed===observed.total)return unavailable;
    const result={status:'aborted',request_id:batch.request_id,tool:batch.tool,verified:true,commit_confirmed:false};
    return {result:proof,resume:async guard=>{
      const ended={...batch,status:'aborted',termination:{request_id:batch.request_id,code:'classification_abandoned',
        ended_at:new Date().toISOString(),observed:observed.completed,total:observed.total}};
      await saveBatch(adapter,ended,guard,'abort_classification',stripStorage(batch));
      const readBack=await originalBatch(adapter,user,batch.request_id,env);
      if(!readBack||!isAbortedClassification(readBack.batch)||
        await hash(stripStorage(readBack.batch))!==await hash(stripStorage(ended)))return unavailable.result;
      await discardStagedClassification(env,user,batch);
      return result;
    }};
  }
  if(!auditedOnly&&!(permittedPhase&&await classificationCheckpointObserved(batch,source,observed,hash)))return unavailable;
  return {result:proof,resume:async guard=>{
    const state=await ledger(adapter,user,true,true);
    let envelopes;
    if(batch.classification_continuation===1)envelopes=await loadStagedClassification(env,user,batch,hash);
    else if(observed.completed<observed.total)envelopes=await reconstructClassificationEnvelopes(batch,state,user,{hash,stripStorage});
    if((!envelopes&&(batch.classification_continuation===1||observed.completed<observed.total))||
      !originalClassificationVersions(state,batch,envelopes))return unavailable.result;
    const rows=await observedClassificationFacts(batch,state.all.flows,{hash,stripStorage});
    if(!rows||rows.completed!==observed.completed||rows.prefix!==observed.prefix)return unavailable.result;
    if(observed.completed<observed.total){
      try{
        const next=await writeClassificationChunk({env,user,guard,batch,envelopes,start:observed.completed,factFields,canonical,hash});
        return await pauseClassification(guard,next,observed.total);
      }catch{
        return {...unavailable.result,phase:'classification_facts',code:'write_unverified'};
      }
    }
    const completed={...batch,status:batch.result.status};
    let checked;
    try{
      await saveBatch(adapter,completed,guard,'commit',stripStorage(batch));
      checked=await originalBatch(adapter,user,batch.request_id,env);
    }catch{
      return {...unavailable.result,phase:'commit',code:'write_unverified'};
    }
    if(!checked?.commitConfirmed||!checked.resolution.verified||
      await hash(stripStorage(completed))!==await hash(stripStorage(checked.batch)))return unavailable.result;
    await discardStagedClassification(env,user,batch);
    const done=await afterCommit(env,resultOf(completed,true));
    return {...done,status:'succeeded',tool:batch.tool,business_status:batch.result.status,verified:true,commit_confirmed:true};
  }};
}

export async function abortClassificationWrite(env,user,requestId) {
  try {
    const adapter=financeAdapter(env,user);
    return await reconcileWriteGuard(env,user,requestId,async source=>{
      const found=source.tool===CLASSIFICATION_MUTATION&&await originalBatch(adapter,user,requestId,env);
      return found?inspectClassificationContinuation({env,user,adapter,source,found,abort:true}):
        {result:{status:'failed',request_id:requestId,code:'not_classification_batch'}};
    });
  } catch {
    return {status:'unknown',request_id:requestId,code:'write_recovery_unverified',message:'终止结果尚未核实，请保留原请求号。'};
  }
}

/** Resume from observed intent, including linking a confirmed statement file upload receipt. */
export async function recoverFinanceWrite(env,user,requestId,{classificationOnly=false,reimbursementOnly=false}={}) {
  const requiredTool=classificationOnly?CLASSIFICATION_MUTATION:reimbursementOnly?REIMBURSEMENT_TOOL:null;
  try {
    const adapter=financeAdapter(env,user);
    const result=await reconcileWriteGuard(env,user,requestId,async source=>{
      if(requiredTool&&source.tool!==requiredTool)return {result:{status:'failed',code:'wrong_write_channel',request_id:requestId}};
      if(statementsRecoverable(env,source)) {
        return inspectStatementSideEffect(source,{env,user,requestId,
          readLifeStatus:env.FINANCE_READ_LIFE_STATUS??(async request_id=>{
            const {callLifeTool}=await import('./life.mjs');
            return callLifeTool('get_finance_life_request',{request_id},env,user);
          })});
      }
      if(source.tool==='preview_finance_source_import'&&!source.phase&&!source.checkpoint){
        const retry={status:'not_started',request_id:requestId,code:'preview_not_dispatched'};
        return {result:retry,resume:async()=>retry};
      }
      if(source.tool&&!MUTATIONS.has(source.tool)) {
        return {result:{status:'unknown',request_id:requestId,code:'wrong_write_channel',message:'请通过原任务所属工具核对。'}};
      }
      const found=await originalBatch(adapter,user,requestId,env);
      const proof=originalStatus(found,requestId);
      if(!found){
        if(source.tool===CLASSIFICATION_MUTATION&&!source.phase&&!source.checkpoint){
          return {result:{status:'not_started',state:'not_started',request_id:requestId,code:'classification_not_dispatched',
            message:'原请求尚未发出任何飞书写入，可按原编号重新提交原参数。'}};
        }
        return {result:proof};
      }
      const {batch,resolution,commitConfirmed}=found;
      if(source.tool===CLASSIFICATION_MUTATION&&batch.tool===CLASSIFICATION_MUTATION&&
        (isAbortedClassification(batch)||(!commitConfirmed&&['audit','fact','classification_ready','classification_facts'].includes(source.phase)))){
        return inspectClassificationContinuation({env,user,adapter,source,found});
      }
      const legacy=!source.checkpoint&&(!source.phase||source.phase==='legacy');
      const pendingEmpty=!statementCommitTools.has(batch.tool)&&Array.isArray(batch.expected)&&batch.expected.length===0&&
        Array.isArray(batch.files)&&batch.files.length===0&&Array.isArray(batch.attachments)&&batch.attachments.length===0&&
        batch.uploads_complete&&emptyBatchCanCommit(batch);
      const complete=resolution.verified||pendingEmpty;
      const sameTool=!source.tool||source.tool===batch.tool;
      const observed=await checkpointObserved(source,batch,adapter,user);
      const canCommit=complete&&observed&&source.phase!=='commit'&&
        ['pending','unknown'].includes(batch.status)&&isCommitted(batch.result);
      if(!sameTool||!(canCommit||(commitConfirmed&&resolution.verified&&(observed||legacy)))) {
        return {result:{...proof,status:'unknown',code:'recovery_evidence_required',
          message:'原批次的发出结果还需核对，保留原任务和写入检查点。'}};
      }
      return {result:proof,resume:async guard=>{
        if(canCommit) {
          const previousBody=stripStorage(batch);
          batch.status=batch.result.status;
          try{await saveBatch(adapter,batch,guard,'commit',previousBody);}
          catch{return {status:'unknown',request_id:requestId,phase:'commit',code:'write_unverified',message:'原批次提交未确认，请继续针对原编号核对。'};}
        }
        if(batch.tool===CLASSIFICATION_MUTATION||batch.tool===REIMBURSEMENT_TOOL){
          const checked=await originalBatch(adapter,user,requestId,env);
          if(!checked?.commitConfirmed||!checked.resolution.verified)return {status:'unknown',request_id:requestId,code:'write_recovery_unverified'};
          await discardStagedClassification(env,user,batch);
        }
        const completeResult=await afterCommit(env,resultOf(batch,true));
        return {...completeResult,status:'succeeded',tool:batch.tool,business_status:batch.result.status,verified:true,commit_confirmed:true};
      }};
    });
    if(result.status!=='not_found')return result;
    const proof=await readFinanceWriteStatus(env,user,requestId);
    if(requiredTool&&proof.tool&&proof.tool!==requiredTool)return {status:'failed',code:'wrong_write_channel',request_id:requestId};
    if(proof.verified&&!proof.commit_confirmed) {
      return {...proof,status:'unknown',code:'recovery_checkpoint_missing',
        message:'缺少能确认原提交尚未发出的写入检查点，请核对原批次。'};
    }
    if(proof.tool===REIMBURSEMENT_TOOL&&proof.commit_confirmed&&proof.verified)return afterCommit(env,proof);
    return proof;
  } catch(error) {
    return {status:error.status==='setup_required'?'setup_required':'unknown',request_id:requestId,
      code:error instanceof FinanceError?error.code:'write_recovery_unverified',
      message:error.safeMessage||'原批次核对未完成，保留原任务和写入检查点。'};
  }
}

function statementsRecoverable(env,source) {
  return Boolean(env.FINANCE_STATEMENT_TABLE_IDS&&isStatementSideEffect(source.phase));
}
async function run(name,args,env,user) {
  if(!object(args))fail('invalid_input','arguments须为对象');
  canonical(args);
  if(!MUTATIONS.has(name)&&!['get_finance_dashboard','get_finance_status','get_finance_overview','get_finance_import_status','get_statement_ledger_internal','get_finance_reimbursements',CLASSIFICATION_INBOX].includes(name))fail('unknown_tool','未知财务工具');
  if(name===CLASSIFICATION_MUTATION||name===CLASSIFICATION_INBOX) {
    if(!env.OWNER_ID)fail('missing_configuration','请先绑定私人台账维护人。','setup_required');
    if(name===CLASSIFICATION_MUTATION&&(!env.DB||!env.FINANCE_WRITE_CONTEXT)) {
      fail('missing_write_context','分类写入需要持久化写入通道。','setup_required');
    }
  }
  if((name===REIMBURSEMENT_TOOL||name==='get_finance_reimbursements')&&!env.OWNER_ID)
    fail('missing_configuration','请先绑定私人台账维护人。','setup_required');
  if(name===REIMBURSEMENT_TOOL&&(!env.DB||!env.FINANCE_WRITE_CONTEXT))
    fail('missing_write_context','往来登记需要持久化写入通道。','setup_required');
  if(statementCommitTools.has(name)&&(env.FINANCE_STATEMENT_COMMIT!==true||!env.DB||!env.FINANCE_WRITE_CONTEXT)) {
    fail('missing_statement_context','账单提交须通过经确认的预览和持久化写入通道。','setup_required');
  }
  const adapter=financeAdapter(env,user);
  if(name==='get_finance_import_status')return originalStatus(await originalBatch(adapter,user,args.request_id,env),args.request_id);
  if(name==='get_statement_ledger_internal')return statementLedgerView(await ledger(adapter,user,false,true),user);
  if(MUTATIONS.has(name))return executeMutation(name,args,adapter,env,user);
  const state=await ledger(adapter,user,name==='get_finance_dashboard'||name===CLASSIFICATION_INBOX||name==='get_finance_reimbursements',Boolean(env.DB));
  if(name==='get_finance_reimbursements'){
    if(Object.keys(args).some(key=>key!=='as_of'))fail('invalid_input','仅支持查询截止日。');
    return listReimbursements(state,user,args.as_of===undefined?undefined:date(args.as_of));
  }
  if(name===CLASSIFICATION_INBOX)return classificationInbox(state,user,args,await readClassificationState(env,user),{
    base:feishuBase(env.FEISHU_BASE_URL),table:JSON.parse(env.FEISHU_TABLE_IDS).flows
  });
  if(name==='get_finance_dashboard')return buildDashboard({...state,batches:state.batches.filter(b=>!state.pending.includes(b.request_id))},user,date(args.as_of||shanghaiToday()),dashboardSources(env));
  if(name==='get_finance_status')return {status:'connected',verified:true,self_member_id:user,base_url:env.FEISHU_BASE_URL||null,pending_requests:state.pending,review_count:openReviewCount(state),authentication:{provider:'getFeishuToken',refresh_configured:!!(env.DB&&env.TOKEN_ENCRYPTION_KEY&&env.FEISHU_CLIENT_ID&&env.FEISHU_CLIENT_SECRET),message:'本次真实读取成功不代表授权永久在线；静态令牌过期后须重新提供。OAuth刷新由父进程授权模块负责，配置存在不代表已验收。'}};
  const as_of=date(args.as_of||shanghaiToday());
  const shares=state.active.members.flatMap(x=>x.data.members.map(m=>({...m,account_id:x.data.account_id,effective_from:x.data.effective_from,...(x.data.effective_to?{effective_to:x.data.effective_to}:{})})));
  const summary=overview(state.active.accounts.map(x=>x.data),state.active.snapshots.map(x=>x.data),shares,as_of,user);
  return {status:'completed',as_of,...summary,pending_requests:state.pending,review_count:openReviewCount(state),source:'feishu',amount_unit:'CNY_minor'};
}
/** Service boundary: safe structured errors; no provider bodies, signed URLs or tokens. */
export async function callFinanceTool(name,args={},env={},user) {
  const invoke=async()=>{
    try{return await run(name,args,env,user);}
    catch(error) {
      if(error instanceof ClassificationError)return {status:error.code==='setup_required'?'setup_required':'failed',code:error.code,message:error.message,...error.details,
        ...(typeof args?.request_id==='string'?{request_id:args.request_id}:{})};
      if(error instanceof FinanceError||error instanceof AttachmentError)return {status:error.status||'failed',code:error.code,message:error.safeMessage,...(typeof args?.request_id==='string'?{request_id:args.request_id}:{})};
      if(error.kind==='authentication'||error.kind==='configuration')return {status:'setup_required',code:`feishu_${error.kind}`,message:'飞书授权或六表配置不可用，请重新授权或核对配置；未返回模拟数据。'};
      if(error.kind)return {status:error.kind==='unknown'?'unknown':'failed',code:`feishu_${error.kind}`,message:'飞书操作未完成，请核对权限、配置及原批次。',...(error.diagnostic?{diagnostics:error.diagnostic}:{})};
      if(error instanceof TypeError||error instanceof RangeError)return {status:'failed',code:'invalid_input',message:'字段、金额、份额或期间存在无效值，未完成本次操作。'};
      return {status:'failed',code:'operation_failed',message:'操作未完成，未返回模拟数据。'};
    }
  };
  if(!MUTATIONS.has(name))return invoke();
  // Only a local safeguard. Cross-Worker serialization is supplied by the parent's D1 guard.
  const key=canonical([env.FEISHU_APP_TOKEN||'',user||'']);
  const previous=queues.get(key)||Promise.resolve();const current=previous.catch(()=>{}).then(invoke);queues.set(key,current);
  try{return await current;}finally{if(queues.get(key)===current)queues.delete(key);}
}
