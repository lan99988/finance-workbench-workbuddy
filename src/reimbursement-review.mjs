import {check,requiredString,strictFields} from './classification-model.mjs';
import {hash} from './life-domain.mjs';
import {reimbursementDB,historyReviewCandidates,reviewRecord,saveReviewProposals} from './reimbursement-review-store.mjs';
import {readHistoryScan,scanReimbursementHistory} from './reimbursement-history.mjs';
import {reimbursementReviewTransaction} from './reimbursement-matching.mjs';

const rows='finance_reimbursement_reviews', jobs='finance_reimbursement_review_requests';
const tool='manage_finance_reimbursements';
const terminal = result => result.status==='completed'||result.status==='failed'||result.status==='aborted';
const committed = result => result.status==='completed'||result.status==='succeeded'&&result.verified&&result.commit_confirmed;
const hasBeenStarted = result => result.code!=='batch_not_observed'&&result.state!=='not_started';
const limitSize=15;
const validId = id => typeof id==='string'&&/^[a-f0-9]{64}$/.test(id);
const params = length => Array.from({length},()=>'?').join(',');

function confirmable(item,candidate,actions) {
  const operations=item.operations??candidate.operations;
  check(Array.isArray(operations)&&operations.length>0&&operations.length<=4,'invalid_input','需选定要关联的原交易、角色和分配金额。');
  const participants=new Set(candidate.transactions.map(r=>r.record_key));
  const known=new Map(candidate.operations.filter(o=>o.case_id).map(o=>[o.case_id,o]));
  const prior=currentCasesFor(actions);
  for(const op of operations) {
    check(op&&Array.isArray(op.links)&&op.links.length>0,'invalid_input','往来关联须提供交易明细。');
    if(op.case_id)check(known.has(op.case_id),'invalid_input','候选未包含该往来，请在往来详情里手动选择。');
    const caseLinks=new Map((prior.get(op.case_id)?.links??[]).map(l=>[l.record_key,l]));
    const appended=op.links.filter(l=>l&&!caseLinks.has(l.record_key));
    check(appended.length>0&&appended.every(l=>participants.has(l.record_key)),'invalid_input','只能确认这组候选所列的原始交易。');
    for(const l of caseLinks.values()){
      check(op.links.some(d=>d&&d.record_key===l.record_key&&d.role===l.role&&
        d.amount_minor===l.amount_minor&&d.related_purchase_key===l.related_purchase_key),
      'version_conflict','原往来的已确认关联需要保留。');
    }
  }
  return operations;
}
const currentCasesFor = actions => new Map(actions.map(row=>[row.case_id,row]));

function refreshed(candidate,flowByKey,cases) {
  const currentByCase=currentCasesFor(cases);
  const {version,status,processing_request_id,...saved}=candidate;
  let changed=false, material=false;
  const transactions=saved.transactions.map(tx=>{
    const now=flowByKey.get(tx.record_key);
    if(!now||now.version!==tx.version){
      changed=true;
      if(!now||now.amount_minor!==tx.amount_minor||now.date!==tx.date||now.kind!==tx.kind)material=true;
      return {...tx,...(now?{version:now.version,amount_minor:now.amount_minor,date:now.date,kind:now.kind,
        available_minor:now.available_minor,roles:now.roles}:{available_minor:0,roles:[]})};
    }
    if(now.available_minor!==tx.available_minor||JSON.stringify(now.roles)!==JSON.stringify(tx.roles)){
      changed=true;material=true;
      return {...tx,available_minor:now.available_minor,roles:now.roles};
    }
    return tx;
  });
  const operations=saved.operations.map(op=>{
    if(op.case_id&&currentByCase.get(op.case_id)?.version!==op.expected_version){
      changed=true;material=true;
    }
    return {...op,links:op.links.map(l=>{
      const now=flowByKey.get(l.record_key);
      if(now?.version===l.expected_version)return l;
      changed=true;
      if(!now)material=true;
      return {...l,expected_version:now?.version};
    })};
  });
  if(!changed)return null;
  return {...saved,transactions,operations:material?[]:operations,
    reason:material?'原流水或往来已更新，请重新核对金额与归属。':saved.reason};
}

async function loadSelection(db,user,items) {
  const ids=items.map(i=>i.id);
  const fetched=await db.prepare('SELECT * FROM '+rows+' WHERE owner_id=? AND id IN ('+params(ids.length)+')')
    .bind(user,...ids).all();
  const byId=new Map(fetched.results.map(row=>[row.id,row]));
  return items.map(i=>{
    const row=byId.get(i.id);
    check(row&&row.version===i.expected_version&&row.status==='pending'&&!row.claimed_by,
      'version_conflict','候选已有更新或正在处理，请刷新后查看。',{id:i.id,current_version:row?.version});
    return reviewRecord(row);
  });
}

async function listReviews(db,user,args) {
  strictFields(args,['cursor','limit','status'],'往来审核查询');
  const limit=Number(args.limit??20),cursor=args.cursor??'';
  const status=args.status??'pending';
  check(Number.isInteger(limit)&&limit>0&&limit<=50&&(!cursor||validId(cursor))&&
    ['pending','confirmed','dismissed','all'].includes(status),'invalid_input','审核分页参数无效。');
  const filter='owner_id=?'+(status==='all'?'':' AND status=?');
  const bindings=status==='all'?[user]:[user,status];
  const [page,count,history]=await Promise.all([
    db.prepare('SELECT * FROM '+rows+' WHERE '+filter+' AND id>? ORDER BY id LIMIT ?').bind(...bindings,cursor,limit+1).all(),
    db.prepare('SELECT COUNT(*) AS total FROM '+rows+' WHERE '+filter).bind(...bindings).first(),
    readHistoryScan(db,user),
  ]);
  return {status:'completed',items:page.results.slice(0,limit).map(reviewRecord),total:count.total,
    cursor:page.results.length>limit?page.results[limit-1].id:null,history};
}

function findJob(db,user,requestId){
  return db.prepare('SELECT * FROM '+jobs+' WHERE owner_id=? AND request_id=?').bind(user,requestId).first();
}

async function claim(db,user,args,fingerprint,input){
  const {request_id,action,items}=args;
  const predicate=items.map(()=>'(id=? AND version=?)').join(' OR ');
  const selection=items.flatMap(i=>[i.id,i.expected_version]);
  const current="owner_id=? AND status='pending' AND claimed_by IS NULL AND ("+predicate+")";
  const [created]=await db.batch([
    db.prepare('INSERT OR IGNORE INTO '+jobs+
      " (owner_id,request_id,fingerprint,action,input,state) SELECT ?,?,?,?,?,'pending'"+
      ' WHERE (SELECT COUNT(*) FROM '+rows+' WHERE '+current+')=?')
      .bind(user,request_id,fingerprint,action,JSON.stringify(input),user,...selection,items.length),
    db.prepare('UPDATE '+rows+' SET claimed_by=? WHERE '+current+' AND EXISTS (SELECT 1 FROM '+jobs+
      " WHERE owner_id=? AND request_id=? AND fingerprint=? AND state='pending')")
      .bind(request_id,user,...selection,user,request_id,fingerprint),
  ]);
  return {job:await findJob(db,user,request_id),created:created.meta?.changes===1};
}

async function finish(db,user,job,result) {
  const {request_id,action}=job;
  const completed=result.status==='completed';
  const updateCandidate=completed&&action==='suggest';
  const status=completed&&action!=='suggest'?(action==='confirm'?'confirmed':'dismissed'):'pending';
  const statements=[];
  if(updateCandidate)for(const candidate of JSON.parse(job.input).candidates){
    statements.push(db.prepare('UPDATE '+rows+' SET candidate=? WHERE owner_id=? AND id=? AND claimed_by=?')
      .bind(JSON.stringify(candidate),user,candidate.id,request_id));
  }
  statements.push(db.prepare('UPDATE '+rows+' SET status=?,version=version+?,claimed_by=NULL,updated_at=CURRENT_TIMESTAMP'+
    ' WHERE owner_id=? AND claimed_by=?').bind(status,completed?1:0,user,request_id));
  statements.push(db.prepare('UPDATE '+jobs+" SET state='finished',result=? WHERE owner_id=? AND request_id=? AND state='pending'")
    .bind(JSON.stringify(result),user,request_id));
  await db.batch(statements);
  const observed=await findJob(db,user,request_id);
  return JSON.parse(observed.result);
}

async function applyJob(db,user,job,callFinance,{created=false}={}) {
  if(job.state==='finished')return {...JSON.parse(job.result),replayed:true};
  const request_id=job.request_id;
  const input=JSON.parse(job.input);
  if(job.action!=='confirm')return finish(db,user,job,{status:'completed',request_id,count:input.candidates.length});
  let result;
  if(!created){
    result=await callFinance('get_finance_import_status',{request_id});
    if(result.tool&&result.tool!==tool){
      return finish(db,user,job,{status:'failed',request_id,code:'request_conflict',message:'该编号已用于其他账本操作。'});
    }
    if(!committed(result)&&hasBeenStarted(result)&&result.status==='unknown')
      result=await callFinance('resume_finance_write',{request_id,reimbursement_only:true});
    if(result.code==='batch_not_observed'||result.state==='not_started')result=null;
  }
  if(!result)result=await callFinance(tool,{request_id,operations:input.operations});
  if(committed(result))return finish(db,user,job,{...result,status:'completed',request_id,count:input.candidates.length});
  if(terminal(result))return finish(db,user,job,{...result,request_id});
  return {...result,request_id};
}

export async function reimbursementReviewTool(name,args,{env,user,callFinance,loadLedger,loadEvidence,afterReview}) {
  try{
    const db=reimbursementDB(env,user);
    if(name==='get_finance_reimbursement_reviews')return await listReviews(db,user,args);
    strictFields(args,['action','request_id','items'],'往来审核操作');
    const request_id=requiredString(args.request_id,'request_id');
    const {action}=args;
    if(action==='scan_history') {
      check(args.items===undefined,'invalid_input','历史扫描无需传入审核项目。');
      const result=await scanReimbursementHistory({db,user,request_id,callFinance,loadLedger,loadEvidence});
      if(result.changed)await afterReview();
      return result;
    }
    if(action==='resume') {
      check(args.items===undefined,'invalid_input','按原号恢复无需重新提交候选。');
      const job=await findJob(db,user,request_id);
      check(job,'request_not_found','未找到该审核请求。');
      const result=await applyJob(db,user,job,callFinance);
      if(result.status==='completed')await afterReview();
      return result;
    }
    const {items}=args;
    if(action==='propose'){
      check(Array.isArray(items)&&items.length>0&&items.length<=10,'invalid_input','一次可补充最多 10 组 AI 候选。');
      const fingerprint=await hash(args);
      const prior=await findJob(db,user,request_id);
      if(prior){
        check(prior.fingerprint===fingerprint&&prior.action===action,'request_conflict','同一请求号须保持原建议。');
        return {...JSON.parse(prior.result),replayed:true};
      }
      const ledger=await loadLedger();
      check(ledger.status==='completed','setup_required','账本暂不可用。');
      const rowsByKey=new Map(ledger.reimbursement.flows.map(row=>[row.record_key,row]));
      const candidates=[];
      for(const item of items){
        strictFields(item,['record_keys','reason'],'AI 候选交易');
        const reason=requiredString(item.reason,'审核建议');
        const keys=item.record_keys;
        check(reason.length<=500&&Array.isArray(keys)&&keys.length>=2&&keys.length<=8&&new Set(keys).size===keys.length&&
          keys.every(k=>rowsByKey.has(k)),'invalid_input','候选须关联 2 至 8 笔已录入的真实流水。');
        const sourceRows=keys.map(k=>rowsByKey.get(k)).sort((a,b)=>a.record_key.localeCompare(b.record_key));
        check(sourceRows.some(r=>r.kind==='expense')&&sourceRows.some(r=>['income','transfer_in','refund','transfer_out'].includes(r.kind)),
          'invalid_input','须同时引用一笔采购和相关的收款、还款或退款。');
        check(sourceRows.some(r=>r.available_minor>0),'invalid_input','所有交易均已分配。');
        const id=await hash(['ai',sourceRows.map(r=>[r.record_key,r.amount_minor,r.date,r.kind]).sort()]);
        candidates.push({id,operations:[],reason:'AI 补充的可能关联，请核对原交易与承担金额。',ai_reason:reason,
          reason_codes:['ai_suggestion'],transactions:sourceRows.map(reimbursementReviewTransaction),difference_minor:null});
      }
      await saveReviewProposals(db,user,request_id,fingerprint,candidates);
      const observed=await findJob(db,user,request_id);
      check(observed?.fingerprint===fingerprint,'request_conflict','同一请求号须保持原建议。');
      await afterReview();
      return JSON.parse(observed.result);
    }
    check(['confirm','dismiss','suggest'].includes(action)&&Array.isArray(items)&&items.length>=1&&items.length<=limitSize,
      'invalid_input','一次审核须选择 1 至 15 组交易。');
    for(const item of items){
      strictFields(item,['id','expected_version',...(action==='confirm'?['operations']:action==='suggest'?['reason','operations']:[])],'审核候选');
      check(validId(item.id)&&Number.isSafeInteger(item.expected_version)&&item.expected_version>0,'invalid_input','须提供候选编号和当前版本。');
    }
    check(new Set(items.map(i=>i.id)).size===items.length,'invalid_input','同一候选只能处理一次。');
    const fingerprint=await hash(args);
    let job=await findJob(db,user,request_id),created=false;
    if(!job){
      const candidates=await loadSelection(db,user,items);
      const input={candidates};
      if(action==='confirm'||action==='suggest'&&items.some(i=>i.operations!==undefined)){
        const ledger=await loadLedger();
        check(ledger.status==='completed','setup_required','账本暂不可用，审核尚未提交。');
        const cases=ledger.reimbursement.cases;
        const flowByKey=new Map(ledger.reimbursement.flows.map(row=>[row.record_key,row]));
        if(action==='confirm'){
          const updates=candidates.map(c=>refreshed(c,flowByKey,cases)).filter(Boolean);
          if(updates.length){
            await historyReviewCandidates(db,user,updates);
            check(false,'version_conflict','原流水或往来已更新，请查看刷新后的金额和匹配。');
          }
          const reserved=new Set(), caseIds=new Set();
          input.operations=candidates.flatMap((candidate,i)=>{
            const operations=confirmable(items[i],candidate,cases);
            for(const op of operations){
              check(!op.case_id||!caseIds.has(op.case_id),'version_conflict','同一往来的候选须分组核对。');
              if(op.case_id)caseIds.add(op.case_id);
              const prior=new Set(cases.find(c=>c.case_id===op.case_id)?.links.map(l=>l.record_key)??[]);
              for(const l of op.links){
                if(prior.has(l.record_key))continue;
                check(!reserved.has(l.record_key),'version_conflict','同一笔交易出现在多个候选，请逐组确认。');
                const current=flowByKey.get(l.record_key);
                const expected=candidate.transactions.find(tx=>tx.record_key===l.record_key);
                check(current&&expected&&current.amount_minor===expected.amount_minor&&current.date===expected.date&&
                  current.kind===expected.kind,'version_conflict','原流水金额、日期或方向已更正，请重新核对。');
                reserved.add(l.record_key);
              }
            }
            return operations;
          });
        } else for(const [i,c] of candidates.entries())if(items[i].operations!==undefined){
          c.operations=confirmable(items[i],c,cases);
        }
      }
      if(action==='suggest')for(const [i,c] of candidates.entries()){
        const reason=requiredString(items[i].reason,'审核建议');
        check(reason.length<=500,'invalid_input','审核建议最长 500 字。');
        const {version,status,processing_request_id,...body}=c;
        candidates[i]={...body,ai_reason:reason};
      }
      ({job,created}=await claim(db,user,args,fingerprint,input));
    }
    check(job,'version_conflict','审核候选被其他请求更新，请刷新。');
    check(job.fingerprint===fingerprint,'request_conflict','同一请求号须保留原选择与操作。');
    const result=await applyJob(db,user,job,callFinance,{created});
    if(result.status==='completed')await afterReview();
    return result;
  }catch(error){
    return {status:error.code==='setup_required'?'setup_required':'failed',code:error.code??'reimbursement_review_unavailable',
      message:error.safeMessage??'往来审核暂不可用，已有请求可沿原编号恢复。',...(error.details??{})};
  }
}
