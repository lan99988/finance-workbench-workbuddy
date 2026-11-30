import {check} from './classification-model.mjs';

const table='finance_reimbursement_reviews';
const staged='finance_reimbursement_review_staging';

export function reimbursementDB(env,user) {
  check(env.OWNER_ID&&env.DB,'setup_required','代买报销审核库尚未配置。');
  check(env.OWNER_ID===user,'forbidden','当前用户无权读取代买报销审核。');
  return env.DB;
}

function candidateInsert(db,sql) {
  return db.prepare('INSERT INTO '+table+' (owner_id,id,candidate) '+sql+
    " ON CONFLICT(owner_id,id) DO UPDATE SET version=version+1,candidate=excluded.candidate,updated_at=CURRENT_TIMESTAMP "+
    "WHERE status='pending' AND claimed_by IS NULL AND candidate<>excluded.candidate");
}

export async function stageReimbursementReviews(env,user,requestId,candidates) {
  if(!candidates.length)return;
  const db=reimbursementDB(env,user);
  for(let i=0;i<candidates.length;i+=40){
    await db.batch(candidates.slice(i,i+40).map(candidate=>db.prepare('INSERT OR IGNORE INTO '+staged+
      ' (owner_id,request_id,id,candidate) VALUES (?,?,?,?)')
      .bind(user,requestId,candidate.id,JSON.stringify(candidate))));
  }
}

export async function activateReimbursementReviews(env,user,requestId) {
  const db=reimbursementDB(env,user);
  const activated=await db.batch([candidateInsert(db,'SELECT owner_id,id,candidate FROM '+staged+
    ' WHERE owner_id=? AND request_id=? ORDER BY id').bind(user,requestId),
    db.prepare('DELETE FROM '+staged+' WHERE owner_id=? AND request_id=?').bind(user,requestId)]);
  return activated[0]?.meta?.changes??0;
}

export async function historyReviewCandidates(db,user,candidates) {
  let updates=0;
  for(let index=0;index<candidates.length;index+=40){
    const results=await db.batch(candidates.slice(index,index+40).map(candidate=>
      candidateInsert(db,'VALUES (?,?,?)').bind(user,candidate.id,JSON.stringify(candidate))));
    updates+=results.reduce((count,result)=>count+(result.meta?.changes??0),0);
  }
  return updates;
}

export async function saveReviewProposals(db,user,requestId,fingerprint,candidates) {
  const jobs='finance_reimbursement_review_requests';
  const result={status:'completed',request_id:requestId,count:candidates.length};
  await db.batch([
    db.prepare('INSERT OR IGNORE INTO '+jobs+
      " (owner_id,request_id,fingerprint,action,input,state,result) VALUES (?,?,?,'propose','{}','finished',?)")
      .bind(user,requestId,fingerprint,JSON.stringify(result)),
    ...candidates.map(candidate=>candidateInsert(db,'SELECT ?,?,? WHERE EXISTS (SELECT 1 FROM '+jobs+
      " WHERE owner_id=? AND request_id=? AND fingerprint=? AND action='propose')")
      .bind(user,candidate.id,JSON.stringify(candidate),user,requestId,fingerprint)),
  ]);
}

export const reviewRecord = row => row?{...JSON.parse(row.candidate),id:row.id,version:row.version,
  status:row.status,...(row.claimed_by?{processing_request_id:row.claimed_by}:{})}:null;

export async function reimbursementReviewDecisions(db,user) {
  const {results}=await db.prepare('SELECT id,status FROM '+table+
    " WHERE owner_id=? AND (status='dismissed' OR (status='pending' AND json_extract(candidate,'$.deferred_automatic')=1))")
    .bind(user).all();
  return {dismissed:new Set(results.filter(r=>r.status==='dismissed').map(r=>r.id)),
    deferred:new Set(results.filter(r=>r.status==='pending').map(r=>r.id))};
}

export async function reviewHoldKeys(env,user) {
  if(!env.DB||!env.OWNER_ID||env.OWNER_ID!==user)return new Set();
  try{
    const {results}=await env.DB.prepare("SELECT DISTINCT json_extract(j.value,'$.record_key') AS record_key FROM "+
      table+" AS r, json_each(r.candidate,'$.transactions') AS j WHERE r.owner_id=? AND r.status='pending' "+
      "AND json_extract(j.value,'$.kind')='expense'").bind(user).all();
    return new Set(results.map(row=>row.record_key));
  }catch(error){
    // Older or isolated deployments can read already committed items until the new migration is applied.
    if(/no such table/.test(String(error)))return new Set();
    throw error;
  }
}

export async function reviewHoldEvents(env,user,ledger) {
  const keys=await reviewHoldKeys(env,user);
  return new Set((ledger.flows??[]).filter(flow=>keys.has(flow.record_key)).map(flow=>flow.statement_event_id).filter(Boolean));
}
