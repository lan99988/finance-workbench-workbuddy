import {hash} from './life-domain.mjs';
import {buildReimbursementMatches} from './reimbursement-matching.mjs';
import {historyReviewCandidates,reimbursementReviewDecisions} from './reimbursement-review-store.mjs';
import {createStatementStore} from './statement-store.mjs';

const table='finance_reimbursement_history';
const success=r=>r.status==='completed'||r.status==='succeeded'&&r.verified&&r.commit_confirmed;
const monthOf=r=>/^\d{4}-\d{2}-\d{2}$/.test(r.date??'')?r.date.slice(0,7):null;
function nextMonth(month) {
  const d=new Date(month+'-01T00:00:00Z');
  d.setUTCMonth(d.getUTCMonth()+1);
  return d.toISOString().slice(0,7);
}
const rawHistory=(db,user)=>db.prepare('SELECT * FROM '+table+' WHERE owner_id=?').bind(user).first();

export async function readHistoryScan(db,user) {
  const row=await rawHistory(db,user);
  if(!row)return {status:'not_started'};
  return {request_id:row.request_id,status:row.status,first_month:row.first_month,last_month:row.last_month,
    next_month:row.next_month,scanned_months:row.scanned_months,automatic_count:row.automatic,
    review_count:row.review_count,last_error:row.last_error,updated_at:row.updated_at,
    ...(row.pending_json?{pending_request_id:JSON.parse(row.pending_json).request_id}:{})};
}

export async function historicalStatementEvidence(env,user,ledger) {
  if(!env.FINANCE_STATEMENT_TABLE_IDS)return ledger.reimbursement;
  const store=createStatementStore(env,user);
  const [storedEvents,storedEvidence]=await Promise.all([store.list('economic_events'),store.list('event_evidence')]);
  const effective=(rows)=>rows.filter(({data})=>ledger.committed.has(data.request_id));
  const accepted=new Map();
  for(const {data:{event}} of effective(storedEvents)){
    if(!event)continue;
    // A later observation without an original reference must not erase the matched reference.
    const previous=accepted.get(event.event_id);
    if(!previous||event.original_event_id&&!previous.original_event_id)accepted.set(event.event_id,event);
  }
  const verified=new Map();
  for(const {data:{entry,evidence}} of effective(storedEvidence))if(entry?.kind==='statement'&&evidence?.event_id){
    const existing=verified.get(evidence.event_id)??[];
    existing.push(entry);verified.set(evidence.event_id,existing);
  }

  function isInternal(entry) {
    if(entry.internal_transfer)return true;
    const raw=entry.raw;
    const field=raw?.headers?.findIndex(name=>['交易类型','交易分类','交易类别','业务类型','交易场景','类型'].includes(name));
    return field>=0&&/充值|提现|转入零钱通|零钱通转出|本人互转|账户互转|信用卡还款|花呗还款|借呗还款/.test(raw.cells?.[field]??'');
  }

  const flows=ledger.reimbursement.flows.flatMap(row=>{
    const event=accepted.get(row.statement_event_id);
    const sources=verified.get(row.statement_event_id)??[];
    if(sources.some(isInternal))return [];
    if(!event||!sources.length)return [row];
    const entry=sources.find(e=>e.entry_id===event.entry_id)??sources[0];
    const original=event.original_event_id&&accepted.get(event.original_event_id);
    const namespaced=(a,b)=>a.platform===b.platform&&a.source_account===b.source_account;
    const exactOriginal=original&&sources.some(ref=>verified.get(original.event_id)?.some(purchase=>namespaced(ref,purchase)&&
      (ref.original_transaction_id?ref.original_transaction_id===purchase.transaction_id:
        ref.order_id&&ref.order_id===purchase.order_id)));
    const known=row.statement_source??{};
    return [{...row,statement_source:{...known,platform:known.platform??entry.platform,source_account:known.source_account??entry.source_account,
      note:known.note??entry.note,transaction_id:known.transaction_id??entry.transaction_id,order_id:known.order_id??entry.order_id,
      original_event_id:known.original_event_id??(exactOriginal?event.original_event_id:null),
      original_transaction_id:known.original_transaction_id??entry.original_transaction_id,
      verified_original:known.verified_original===true||Boolean(exactOriginal)}}];
  });
  return {...ledger.reimbursement,flows};
}

async function resumeAutomatic(callFinance,plan) {
  const {request_id,operations}=plan;
  const status=await callFinance('get_finance_import_status',{request_id});
  if(success(status))return status;
  if(status.tool&&status.tool!=='manage_finance_reimbursements')return {status:'failed',code:'request_conflict'};
  if(status.code==='batch_not_observed')return callFinance('manage_finance_reimbursements',{request_id,operations});
  if(status.status==='unknown')return callFinance('resume_finance_write',{request_id,reimbursement_only:true});
  return status;
}

function withinBatch(items) {
  const operations=[];
  let links=0,bytes=0;
  for(const item of items){
    const size=new TextEncoder().encode(JSON.stringify(item.operations)).length;
    const count=item.operations.reduce((sum,op)=>sum+op.links.length,0);
    if(operations.length+item.operations.length>16||links+count>100||bytes+size>40000)break;
    operations.push(...item.operations);
    links+=count;
    bytes+=size;
  }
  return operations;
}

export async function scanReimbursementHistory({db,user,request_id,callFinance,loadLedger,loadEvidence}) {
  let row=await rawHistory(db,user);
  if(row?.status==='completed')return {...await readHistoryScan(db,user),replayed:true};
  if(row&&row.request_id!==request_id)return {status:'failed',code:'request_conflict',request_id:row.request_id,
    message:'请沿历史扫描的原请求号继续。'};
  const ledger=await loadLedger();
  if(ledger.status!=='completed')return {...ledger,request_id};
  if(!row){
    const months=ledger.reimbursement.flows.map(monthOf).filter(Boolean).sort();
    const first=months[0]??null,last=months.at(-1)??null;
    await db.prepare('INSERT OR IGNORE INTO '+table+
      ' (owner_id,request_id,status,first_month,last_month,next_month) VALUES (?,?,?,?,?,?)')
      .bind(user,request_id,first?'in_progress':'completed',first,last,first).run();
    row=await rawHistory(db,user);
    if(row.request_id!==request_id||row.status==='completed')return readHistoryScan(db,user);
  }

  if(row.pending_json){
    const plan=JSON.parse(row.pending_json);
    const result=await resumeAutomatic(callFinance,plan);
    if(success(result)){
      await db.prepare('UPDATE '+table+
        ' SET pending_json=NULL,automatic=automatic+?,last_error=NULL,updated_at=CURRENT_TIMESTAMP'+
        ' WHERE owner_id=? AND request_id=? AND pending_json=?')
        .bind(plan.operations.length,user,request_id,row.pending_json).run();
      return {...await readHistoryScan(db,user),changed:true};
    }
    if(result.status==='failed'&&/version_conflict|record_not_found/.test(result.code??'')){
      await db.prepare('UPDATE '+table+
        ' SET pending_json=NULL,last_error=?,updated_at=CURRENT_TIMESTAMP WHERE owner_id=? AND pending_json=?')
        .bind(result.code,user,row.pending_json).run();
      return readHistoryScan(db,user);
    }
    await db.prepare('UPDATE '+table+
      ' SET last_error=?,updated_at=CURRENT_TIMESTAMP WHERE owner_id=? AND pending_json=?')
      .bind(result.code??result.status,user,row.pending_json).run();
    return {...await readHistoryScan(db,user),blocker:result.blocker??null};
  }

  const matching=await loadEvidence(ledger);
  const month=row.next_month;
  const focusKeys=matching.flows.filter(flow=>monthOf(flow)===month).map(flow=>flow.record_key);
  const {dismissed,deferred}=await reimbursementReviewDecisions(db,user);
  const groups=focusKeys.length?await buildReimbursementMatches({...matching,focusKeys,dismissed}):{automatic:[],review:[]};
  groups.review.push(...groups.automatic.filter(item=>deferred.has(item.id)).map(item=>({...item,deferred_automatic:true})));
  groups.automatic=groups.automatic.filter(item=>!deferred.has(item.id));
  const operations=withinBatch(groups.automatic);
  if(operations.length){
    const child='reimbursement-history-'+(await hash([request_id,month,operations])).slice(0,40);
    const plan=JSON.stringify({request_id:child,operations});
    await db.prepare('UPDATE '+table+
      ' SET pending_json=?,last_error=NULL,updated_at=CURRENT_TIMESTAMP WHERE owner_id=? AND request_id=? AND next_month=? AND pending_json IS NULL')
      .bind(plan,user,request_id,month).run();
    return readHistoryScan(db,user);
  }

  const toReview=[...groups.review,...groups.automatic.map(g=>({...g,reason:g.reason+'，本组较大，请确认分配'}))]
    .map(group=>({...group,history_scan:true}));
  const monthFinished=month===row.last_month;
  const count=await historyReviewCandidates(db,user,toReview);
  await db.prepare('UPDATE '+table+' SET status=?,next_month=?,scanned_months=scanned_months+1,'+
    " review_count=(SELECT COUNT(*) FROM finance_reimbursement_reviews WHERE owner_id=? AND json_extract(candidate,'$.history_scan')=1),"+
    ' last_error=NULL,updated_at=CURRENT_TIMESTAMP WHERE owner_id=? AND request_id=? AND next_month=? AND pending_json IS NULL')
    .bind(monthFinished?'completed':'in_progress',monthFinished?null:nextMonth(month),user,user,request_id,month).run();
  return {...await readHistoryScan(db,user),changed:count>0};
}
