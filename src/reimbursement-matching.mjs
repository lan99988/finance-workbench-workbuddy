import {hash} from './life-domain.mjs';

const txt = v => typeof v === 'string' ? v.trim().slice(0,500) : '';
const normalized = v => txt(v).normalize('NFKC').toLowerCase().replace(/[\p{P}\p{Z}\s]/gu,'');
const note = r => [...new Set([r.note,r.description,r.purpose,r.statement_source?.note,r.statement_source?.description]
  .map(txt).filter(Boolean))].join(' ');
const hint = /代[买買购]|垫付|报[销銷]|还垫|代付|补款|分摊/;
const internal = /本人互转|本人账户互转|账户互转|信用卡还款|花呗还款|借呗还款|基金申购|理财申购|零钱充值|余额充值|零钱提现/;
const labels = {
  verified_refund:'平台原单指向同一笔已登记的代买付款',
  verified_allocation:'账单凭证明确列出原单和分配金额',
  same_party:'往来对象相同', near_date:'交易日期接近', same_amount:'可分配金额相符',
  note:'备注提到代买、垫付或报销', related_detail:'备注与商品、商户或已有往来相符',
  partial:'金额不同，可能为部分结算', combined:'可能是多笔合并结算',
  competing:'有其他候选占用相同交易或往来', funding_unconfirmed:'资金账户或归属待核对',
};
const signs = {purchase:1,received:-1,returned:1,merchant_refund:-1};
const money = n => Number.isSafeInteger(n) && n>0;
const day = row => Date.parse(row?.date+'T00:00:00Z')/86400000;
const party = row => normalized(row.counterparty||row.merchant);
const source = row => row.statement_source??{};
const can = (r,role) => r.roles.includes(role)&&money(r.available_minor);
const net = links => links.reduce((sum,l)=>sum+signs[l.role]*l.amount_minor,0);
const link = (r,role,amount_minor,related_purchase_key) => ({
  record_key:r.record_key,expected_version:r.version,role,amount_minor,
  ...(related_purchase_key?{related_purchase_key}:{}),
});
const operation = (c,links,counterparty,title) => links.length&&counterparty?[{
  ...(c?{case_id:c.case_id}:{}),expected_version:c?.version??0,counterparty,title:title||counterparty,links,
}]:[];
const index = (rows,keys) => {
  const map=new Map();
  for(const row of rows)for(const key of new Set(keys(row).filter(k=>k!==''&&k!=null))){
    if(!map.has(key))map.set(key,[]);
    map.get(key).push(row);
  }
  return map;
};
const existingLinks = (c,byKey) => c.links.map(l=>{
  const row=byKey.get(l.record_key);
  return row?link(row,l.role,l.amount_minor,l.related_purchase_key):null;
});
function receiptKey(r,reference,kind) {
  const {platform,source_account}=source(r);
  return platform&&source_account&&txt(reference)?JSON.stringify([platform,source_account,kind,reference]):'';
}
function contextMatches(r,p) {
  const words=[p.merchant,p.title,p.name,p.purpose,...(p.products??[]).slice(0,8).map(x=>x.name)].map(normalized);
  const body=normalized(note(r));
  return words.some(w=>w.length>=3&&!['商户消费','微信转账','支付宝转账','银行转账','合并报销待核对'].includes(w)&&body.includes(w));
}
function nearby(indexed,row,range=90) {
  const selected=[];
  for(let distance=0;distance<=range;distance++){
    for(const date of distance?[day(row)-distance,day(row)+distance]:[day(row)]) {
      const rows=indexed.get(date)??[];
      selected.push(...rows.slice(0,160-selected.length));
      if(selected.length===160)return selected;
    }
  }
  return selected;
}
export function reimbursementReviewTransaction(r) {
  const {location,record_url,platform}=source(r);
  return {record_key:r.record_key,version:r.version,date:r.date,kind:r.kind,amount_minor:r.amount_minor,
    available_minor:r.available_minor,roles:r.roles,title:txt(r.title||r.name||r.merchant||r.purpose),
    counterparty:txt(r.counterparty),merchant:txt(r.merchant),description:txt(note(r)),
    source:{location,platform,record_url:typeof record_url==='string'&&/^https:\/\/[a-z0-9.-]+\.feishu\.cn\/base\//i.test(record_url)?record_url:undefined}};
}

function mergeDistinctProofs(groups) {
  const proofKey=group=>{
    if(!group.proof||group.ops.length!==1)return [];
    const [op]=group.ops;
    const purchases=op.links.filter(l=>l.role==='purchase').map(l=>l.record_key);
    return [op.case_id?'case:'+op.case_id:purchases.length===1?'purchase:'+purchases[0]:null];
  };
  const merged=new Map();
  const omitted=new Set();
  for(const batch of index(groups,proofKey).values()){
    if(batch.length<2)continue;
    const [base]=batch,[op]=base.ops;
    if(batch.some(g=>normalized(g.ops[0].counterparty)!==normalized(op.counterparty)))continue;
    const exactLinks=new Map(), rows=new Map();
    let conflict=false;
    for(const group of batch){
      for(const r of group.rows)rows.set(r.record_key,r);
      for(const l of group.ops[0].links){
        const old=exactLinks.get(l.record_key);
        if(old&&JSON.stringify(old)!==JSON.stringify(l))conflict=true;
        exactLinks.set(l.record_key,l);
      }
    }
    if(conflict)continue;
    const links=[...exactLinks.values()];
    const refundCapacity=links.filter(l=>l.role==='purchase').every(p=>links.filter(l=>l.related_purchase_key===p.record_key)
      .reduce((sum,l)=>sum+l.amount_minor,0)<=p.amount_minor);
    // Competing exact repayments cannot collectively exceed the proven balance.
    if(!refundCapacity||links.length>100||
      (batch.every(g=>g.codes.includes('verified_allocation'))&&net(links)<0))continue;
    merged.set(base,{...base,rows:[...rows.values()],ops:[{...op,links}],codes:[...new Set(batch.flatMap(g=>g.codes))]});
    for(const group of batch.slice(1))omitted.add(group);
  }
  return groups.filter(g=>!omitted.has(g)).map(g=>merged.get(g)??g);
}

export async function buildReimbursementMatches({flows=[],cases=[],focusKeys=null,dismissed=[]}={}) {
  const focus=focusKeys===null?null:new Set(focusKeys);
  const hidden=new Set(dismissed),seen=new Set(),groups=[];
  const valid=flows.filter(r=>txt(r.record_key)&&money(r.amount_minor)&&Number.isFinite(day(r))&&!internal.test(note(r))&&
    ['expense','income','refund','transfer_in','transfer_out'].includes(r.kind))
    .map(r=>({...r,roles:r.roles??[],available_minor:r.available_minor??0}))
    .sort((a,b)=>a.record_key.localeCompare(b.record_key));
  const byKey=new Map(valid.map(r=>[r.record_key,r]));
  const purchases=valid.filter(r=>r.kind==='expense');
  const incoming=valid.filter(r=>['income','transfer_in'].includes(r.kind)&&(r.available_minor>0||!r.roles.length));
  const byReference=index(purchases,r=>[r.statement_event_id,receiptKey(r,source(r).transaction_id,'transaction'),
    receiptKey(r,source(r).order_id,'order')]);
  const casePayments=index(cases.flatMap(c=>c.links.filter(l=>l.role==='purchase').map(payment=>({c,payment}))),
    row=>[row.payment.record_key]);
  function add(rows,codes,ops,priority,proof=false) {
    const key=JSON.stringify([rows.map(r=>r.record_key).sort(),ops.map(o=>o.case_id??null).sort()]);
    if(seen.has(key))return;
    seen.add(key);
    groups.push({rows,codes,ops,priority,proof});
  }

  for(const r of valid.filter(x=>x.kind==='refund'&&x.available_minor>0)) {
    const e=source(r);
    const matches=byReference.get(e.original_event_id||receiptKey(r,e.original_transaction_id,'transaction'))??[];
    for(const p of matches){
      const matchesForPurchase=casePayments.get(p.record_key)??[];
      for(const {c,payment} of matchesForPurchase){
        const prior=existingLinks(c,byKey);
        if(prior.some(l=>!l||l.record_key===r.record_key))continue;
        const refundTotal=prior.filter(l=>l.role==='merchant_refund'&&l.related_purchase_key===p.record_key)
          .reduce((sum,l)=>sum+l.amount_minor,0);
        const amount=Math.min(payment.amount_minor-refundTotal,r.available_minor);
        if(amount<=0)continue;
        const proven=matches.length===1&&matchesForPurchase.length===1&&amount===r.available_minor&&
          payment.amount_minor===p.amount_minor&&can(r,'merchant_refund')&&e.verified_original===true;
        add([p,r],proven?['verified_refund']:['partial'],
          operation(c,can(r,'merchant_refund')?[...prior,link(r,'merchant_refund',amount,p.record_key)]:[],c.counterparty,c.title),20,proven);
      }
    }
  }

  for(const r of incoming) {
    const e=source(r);
    const matches=byReference.get(receiptKey(r,e.reimbursement_reference,e.reimbursement_reference_kind))??[];
    for(const p of matches) {
      const existing=casePayments.get(p.record_key)??[];
      const proposals=existing.length?existing.map(row=>row.c):[null];
      for(const c of proposals) {
        const prior=c?existingLinks(c,byKey):[];
        if(prior.some(l=>!l||l.record_key===r.record_key))continue;
        const counterparty=txt(c?.counterparty||e.reimbursement_counterparty||r.counterparty||r.merchant);
        const amount=e.reimbursement_amount_minor;
        const allocated=e.reimbursement_purchase_minor;
        const capacity=c?Math.max(0,net(prior)):p.available_minor;
        const compatible=can(r,'received')&&money(amount)&&amount<=r.available_minor&&amount<=capacity&&
          (c||can(p,'purchase')&&money(allocated)&&allocated>=amount&&allocated<=p.available_minor);
        const proof=Boolean(compatible&&counterparty&&matches.length===1&&existing.length<=1&&
          e.verified_reimbursement===true&&txt(e.reimbursement_counterparty)&&
          (!c||normalized(e.reimbursement_counterparty)===normalized(c.counterparty)));
        const links=compatible?[...(c?prior:[link(p,'purchase',allocated)]),link(r,'received',amount)]:[];
        add([p,r],proof?['verified_allocation']:['related_detail','partial'],
          operation(c,links,counterparty,c?.title??txt(p.merchant||p.name)),19,proof);
      }
    }
  }

  const availablePurchases=index(purchases.filter(p=>p.available_minor>0||!p.roles.length),p=>[day(p)]);
  const unsettled=index(cases.filter(c=>c.balance_minor>0).map(c=>({...c,date:c.links
    .map(l=>l.date||byKey.get(l.record_key)?.date).filter(Boolean).sort().at(-1)})).filter(c=>Number.isFinite(day(c))),c=>[day(c)]);
  const directionWindow=7;
  for(const r of incoming) {
    const candidates=[], shortlist=[];
    const explicit=hint.test(note(r));
    const counterparty=txt(r.counterparty||r.merchant);
    for(const c of nearby(unsettled,r)){
      const prior=existingLinks(c,byKey);
      const original=c.links.filter(l=>l.role==='purchase').map(l=>byKey.get(l.record_key)).find(Boolean);
      if(!original||prior.some(l=>!l||l.record_key===r.record_key))continue;
      const same=party(r)&&party(r)===normalized(c.counterparty);
      const matched=contextMatches(r,c)||contextMatches(r,original);
      const equal=r.amount_minor===c.balance_minor, close=Math.abs(day(r)-day(c))<=directionWindow;
      if(!(matched||same&&(explicit||equal)||explicit&&equal&&close))continue;
      const reasons=[...(explicit?['note']:[]),...(matched?['related_detail']:[]),...(same?['same_party']:[]),
        equal?'same_amount':'partial',...(close?['near_date']:[])];
      const links=can(r,'received')?[...prior,link(r,'received',Math.min(r.available_minor,c.balance_minor))]:[];
      candidates.push([[original,r],reasons,operation(c,links,c.counterparty,c.title),reasons.length+(matched?3:0)]);
    }
    for(const p of nearby(availablePurchases,r)) {
      const distance=Math.abs(day(r)-day(p));
      const matched=contextMatches(r,p), same=party(r)&&party(r)===party(p);
      const equal=r.amount_minor===p.amount_minor, signalled=explicit||hint.test(note(p));
      if(!(matched||signalled&&(distance<=3||equal&&distance<=14)||same&&equal&&distance<=7))continue;
      const reasons=[...(signalled?['note']:[]),...(matched?['related_detail']:[]),...(same?['same_party']:[]),
        equal?'same_amount':'partial',...(distance<=7?['near_date']:[])];
      const links=can(p,'purchase')&&can(r,'received')?
        [link(p,'purchase',p.available_minor),link(r,'received',Math.min(r.available_minor,p.available_minor))]:[];
      if(!links.length)reasons.push('funding_unconfirmed');
      candidates.push([[p,r],reasons,operation(null,links,counterparty,txt(p.merchant||p.name)),reasons.length+(matched?3:0)]);
      if(explicit&&can(p,'purchase')&&distance<=7&&p.available_minor<r.available_minor&&shortlist.length<12)shortlist.push(p);
    }
    if(explicit&&can(r,'received')){
      for(let i=0;i<shortlist.length;i++)for(let j=i+1;j<shortlist.length;j++){
        const a=shortlist[i],b=shortlist[j];
        if(a.available_minor+b.available_minor!==r.available_minor)continue;
        candidates.push([[a,b,r],['note','combined','same_amount'],
          operation(null,[link(a,'purchase',a.available_minor),link(b,'purchase',b.available_minor),
            link(r,'received',r.available_minor)],counterparty,'合并报销待核对'),7]);
      }
    }
    candidates.sort((a,b)=>b[3]-a[3]);
    for(const candidate of candidates.slice(0,4))add(...candidate);
    if(explicit&&!candidates.length)add([r],['note'],[],1);
  }
  for(const r of purchases)if(hint.test(note(r))&&!casePayments.has(r.record_key))add([r],['note'],[],1);

  const installments=index(groups.filter(g=>!g.proof&&g.rows.length===2&&
    g.codes.some(code=>['related_detail','same_party'].includes(code))),g=>{
    const purchase=g.rows.find(r=>r.kind==='expense');
    return [purchase?.record_key];
  });
  for(const ideas of installments.values()){
    if(ideas.length<2||ideas.length>4)continue;
    const [first]=ideas;
    const purchase=first.rows.find(r=>r.kind==='expense');
    const repayments=[...new Map(ideas.flatMap(g=>g.rows.filter(r=>['transfer_in','income'].includes(r.kind)))
      .map(r=>[r.record_key,r])).values()];
    if(repayments.length<2)continue;
    const expected=ideas[0].ops[0], common=ideas.every(g=>(g.ops[0]?.case_id??null)===(expected?.case_id??null));
    const repaid=repayments.reduce((sum,r)=>sum+r.available_minor,0);
    const links=new Map(ideas.flatMap(g=>g.ops[0]?.links??[]).map(l=>[l.record_key,l]));
    if(repaid<=0||repaid>purchase.amount_minor||repayments.some(r=>Math.abs(day(purchase)-day(r))>90))continue;
    const distinct=new Set(repayments.map(party));
    const operations=common&&expected&&(expected.case_id||distinct.size===1)&&links.size>2?
      [{...expected,links:[...links.values()]}]:[];
    add([purchase,...repayments],['related_detail','combined',repaid===purchase.amount_minor?'same_amount':'partial'],operations,9);
  }

  const prepaid=index(cases.filter(c=>c.balance_minor<0).map(c=>({...c,date:c.links
    .filter(l=>l.role==='received').map(l=>l.date||byKey.get(l.record_key)?.date).filter(Boolean).sort().at(-1)}))
    .filter(c=>Number.isFinite(day(c))),c=>[day(c)]);
  const spendOrReturn=valid.filter(r=>['expense','transfer_out'].includes(r.kind)&&r.available_minor>0);
  for(const r of spendOrReturn){
    const ideas=[];
    for(const c of nearby(prepaid,r)){
      const prior=existingLinks(c,byKey);
      const advance=c.links.filter(l=>l.role==='received').map(l=>byKey.get(l.record_key)).find(Boolean);
      if(!advance||prior.some(l=>!l||l.record_key===r.record_key))continue;
      const role=r.kind==='transfer_out'?'returned':'purchase';
      const ours=-c.balance_minor, distance=Math.abs(day(r)-day(c));
      const same=party(r)&&party(r)===normalized(c.counterparty);
      const context=contextMatches(r,c)||contextMatches(advance,r);
      const signalled=hint.test(note(r))||hint.test(note(advance));
      const equal=r.available_minor===ours;
      if(!(context||same&&(signalled||equal)||signalled&&equal&&distance<=7))continue;
      const codes=[...(context?['related_detail']:[]),...(same?['same_party']:[]),...(signalled?['note']:[]),
        equal?'same_amount':'partial',...(distance<=7?['near_date']:[])];
      const amount=Math.min(ours,r.available_minor);
      const links=can(r,role)?[...prior,link(r,role,amount)]:[];
      ideas.push([[advance,r],codes,operation(c,links,c.counterparty,c.title),codes.length+(context?3:0)]);
    }
    ideas.sort((a,b)=>b[3]-a[3]);
    for(const candidate of ideas.slice(0,3))add(...candidate);
  }

  const claimKeys=g=>g.ops.flatMap(o=>[o.case_id?'case:'+o.case_id:null,...o.links.map(l=>l.record_key)]);
  const candidates=mergeDistinctProofs(groups);
  const strong=index(candidates.filter(g=>g.proof),claimKeys);
  for(const group of candidates)if(group.proof&&claimKeys(group).some(k=>k&&strong.get(k).length>1)){
    group.proof=false;
    group.codes.push('competing');
  }
  const automaticKeys=new Set(candidates.filter(g=>g.proof).flatMap(g=>g.rows.map(r=>r.record_key)));
  const competing=index(candidates.filter(g=>!g.proof&&g.rows.length>1),g=>g.rows.map(r=>r.record_key));
  const selected=candidates.filter(g=>(!focus||g.rows.some(r=>focus.has(r.record_key)))&&
    (g.proof||!g.rows.some(r=>automaticKeys.has(r.record_key)))&&
    (g.rows.length>1||!competing.has(g.rows[0].record_key))).sort((a,b)=>b.priority-a.priority);
  const result={automatic:[],review:[]};
  for(const group of selected) {
    const id=await hash([group.rows.map(r=>[r.record_key,r.amount_minor,r.date,note(r),party(r),
      source(r).original_event_id??null,source(r).original_transaction_id??null,source(r).reimbursement_reference??null,
      source(r).verified_original===true,source(r).verified_reimbursement===true]).sort(),
      group.ops.map(o=>[o.case_id??null,o.links.map(l=>[l.record_key,l.role,l.amount_minor,l.related_purchase_key??null]).sort()]).sort()]);
    if(hidden.has(id))continue;
    const codes=!group.proof&&group.rows.some(r=>(competing.get(r.record_key)?.length??0)>1)?
      [...new Set([...group.codes,'competing'])]:group.codes;
    const difference=group.ops.length?group.ops.reduce((sum,o)=>sum+net(o.links),0):
      group.rows.reduce((sum,r)=>sum+(r.kind==='expense'?r.amount_minor:-r.amount_minor),0);
    const existingIds=new Set(group.ops.map(op=>op.case_id).filter(Boolean));
    const existing_link_keys=cases.filter(c=>existingIds.has(c.case_id)).flatMap(c=>c.links.map(l=>l.record_key));
    result[group.proof?'automatic':'review'].push({id,reason_codes:codes,reason:codes.map(c=>labels[c]).join('、'),
      operations:group.ops,transactions:group.rows.map(reimbursementReviewTransaction),difference_minor:difference,
      ...(existing_link_keys.length?{existing_link_keys}:{} )});
  }
  return result;
}
