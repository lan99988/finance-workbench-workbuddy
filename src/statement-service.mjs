import {reimbursedPurchaseEvents} from './statement-ledger.mjs';
import { allocateShares } from './domain.mjs';
import { hash } from './life-domain.mjs';
import { statementSourceManifest } from './statement-ledger.mjs';
import { parseStatement } from './statement-parser.mjs';
import { bankStatementTemplates, bindBankStatementAccount, parseBankStatement } from './bank-statement.mjs';
import { buildStatementPreview } from './statement-matching.mjs';
import { allocateOrderLines, classifyProduct, inferProduct } from './item-intelligence.mjs';
import { buildReimbursementMatches } from './reimbursement-matching.mjs';
import { flowReimbursementRoles } from './reimbursements.mjs';
import {MAX_ATTACHMENT_BATCH_BYTES} from './chatgpt-attachments.mjs';

const encoder = new TextEncoder();
const sourceTypes = new Set(['statement','transactions','order','invoice']);
const platforms = new Set(['wechat','alipay','bank','unionpay','wallet','other','merchant']);
const allowedTypes = new Set(['expense','income','refund','transfer','buy','sell','liability_payment']);

function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().filter(key => value[key] !== undefined)
      .map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}
async function digest(value) {
  const bytes = value instanceof Uint8Array ? value : encoder.encode(canonical(value));
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), byte => byte.toString(16).padStart(2,'0')).join('');
}
export async function statementPreviewId(user,requestId) {
  return 'preview-' + await digest([user,requestId]);
}
function requireInput(condition, message) {
  if (!condition) throw new TypeError(message);
}
function validId(value) {
  return typeof value === 'string' && value.trim() === value && value.length > 0 && value.length <= 200 && !/[\x00-\x1f]/.test(value);
}
function isDay(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value ?? '')) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0,10) === value;
}
function sanitizeMetadata(meta) {
  const kind = meta?.kind ?? 'statement';
  const bank = kind === 'statement' && meta?.platform === 'bank';
  requireInput(sourceTypes.has(kind) && platforms.has(meta?.platform) &&
    (validId(meta.source_account) || (bank && meta.source_account == null)), '须指定资料类型、渠道及来源账号');
  requireInput(meta.account_id == null || validId(meta.account_id), '资金账户编号无效');
  requireInput(meta.scope == null || ['private','shared'].includes(meta.scope), '消费归属须为个人或共同');
  requireInput(meta.period_start == null || isDay(meta.period_start), '开始日期无效');
  requireInput(meta.period_end == null || isDay(meta.period_end), '结束日期无效');
  requireInput(!meta.period_start || !meta.period_end || meta.period_start <= meta.period_end, '账号导出期间无效');
  if(meta.funding_accounts!=null)requireInput(Object.getPrototypeOf(meta.funding_accounts)===Object.prototype&&Object.values(meta.funding_accounts).every(validId),'资金账户映射须使用已登记账户编号');
  if (bank) {
    const bank_template = meta.bank_template ?? 'auto';
    requireInput(bankStatementTemplates.includes(bank_template) && meta.rows == null,'银行原件须使用有效的银行模板');
    return {...meta,kind,bank_template};
  }
  if (kind === 'statement') requireInput(['wechat','alipay'].includes(meta.platform), '此渠道请使用逐笔截图');
  if (kind !== 'statement') requireInput(Array.isArray(meta.rows) && meta.rows.length && meta.rows.length <= 500, '请提供截图或订单中可见的逐笔资料');
  return {...meta,kind};
}
function validActivity(row) {
  return allowedTypes.has(row.type) && Number.isSafeInteger(row.amount_minor) && row.amount_minor > 0 &&
    isDay(row.occurred_at?.slice(0,10)) &&
    (/^\d{4}-\d{2}-\d{2}$/.test(row.occurred_at) ||
      (/T\d{2}:\d{2}:\d{2}\+08:00$/.test(row.occurred_at) && Number.isFinite(Date.parse(row.occurred_at)))) &&
    (row.type !== 'transfer' || ['in','out'].includes(row.direction));
}
function accountOf(id, ledger) {
  return ledger.accounts.find(a => a.id === id);
}
function normalizeEntry(row, meta, entry_id, document_id, ledger) {
  const mapping=meta.funding_accounts??{};
  const mapped=Object.hasOwn(mapping,row.payment_method)?mapping[row.payment_method]:null;
  const account_id = row.account_id ?? mapped ?? meta.account_id ?? null;
  const account = account_id === null ? null : accountOf(account_id, ledger);
  const {state, review, ...data} = row;
  const needsReview = state !== 'inactive' && (state === 'review' || !validActivity(row) || (account_id && !account));
  return {...data, entry_id, document_id, platform:meta.platform, source_account:meta.source_account,
    account_id, scope:row.scope ?? meta.scope ?? account?.ownership ?? null,
    kind:meta.kind, ...(row.payer_shares||meta.payer_shares?{payer_shares:row.payer_shares??meta.payer_shares}:{}), state:needsReview ? 'review' : state === 'inactive' ? 'inactive' : 'active',
    ...(needsReview ? {review:review ?? '金额、日期、类型或实际资金账户待核实'} : {})};
}
function summarize(items, totals) {
  const counts = { new:0, duplicate:0, review:0, inactive:0 };
  for (const item of items) if (Object.hasOwn(counts,item.status)) counts[item.status]++;
  return {...counts, totals};
}
function errorResult(error, request_id) {
  const known = error instanceof TypeError || error instanceof RangeError || error.safeMessage;
  return {status:error.status === 'unknown' || error.kind === 'unknown' ? 'unknown' : error.kind === 'configuration' || error.status === 'setup_required' ? 'setup_required' : 'failed',
    code:typeof error.code === 'string' ? error.code : 'statement_input_or_storage',
    message:error.safeMessage ?? (known ? '请核对输入字段、文件内容或数据表绑定。' : '本次操作未确认，请按原批次核对。'),
    ...(request_id ? {request_id} : {})};
}
export function effectivePurchaseOrders(rows) {
  const superseded=new Set(rows.flatMap(row=>row.data.order?.supersedes_order_rows??[]));
  return rows.filter(row=>!superseded.has(row.key));
}

export async function visibleStatementRows(store, table, ledger) {
  const rows = await store.list(table);
  return rows.filter(row => ledger.committed.has(row.data.request_id));
}

function transactionKind(event) {
  if(event.type==='liability_payment')return 'transfer_out';
  if(event.type==='transfer')return 'transfer_'+event.direction;
  if(event.type==='buy')return 'investment_buy';
  if(event.type==='sell')return 'investment_sell';
  return event.type;
}
function coverageGuard(analysis,ledger,decisions,coverage) {
  const decisionsByEntry=new Map(decisions.filter(d=>d?.kind==='coverage').map(d=>[d.entry_id,d]));
  const skipped=new Map();
  const events=analysis.events.filter(event=>{
    if(event.existing_flow_key || event.flow_keys?.some(key=>ledger.flows.some(flow=>flow.record_key===key)))return true;
    const day=event.date??event.occurred_at?.slice(0,10);
    const accounts=event.funding_legs?.map(leg=>leg.account_id)??[event.account_id];
    const candidates=ledger.flows.filter(flow=>flow.mode==='summary'&&flow.kind===transactionKind(event)&&flow.start<day&&day<=flow.end&&
      (!event.account_id&&!accounts.length||accounts.includes(flow.account_id)));
    if(!candidates.length)return true;
    const decision=decisionsByEntry.get(event.entry_id);
    if(decision?.action==='separate')return true;
    const matching=candidates.filter(flow=>flow.coverage_id===(decision?.coverage_id??event.coverage_id));
    if(matching.length===1&&accounts.length===1&&matching[0].account_id===accounts[0]) {
      event.coverage_id=matching[0].coverage_id;
      const doc=coverage.find(item=>item.document_id===event.document_id);
      const previousDay=new Date(Date.parse(doc?.declared_start??'')-86400000);
      event.statement_coverage_complete=!!(doc?.complete&&Number.isFinite(+previousDay)&&
        previousDay.toISOString().slice(0,10)===matching[0].start&&doc.declared_end===matching[0].end);
      return true;
    }
    skipped.set(event.event_id,candidates.map(flow=>flow.record_key));
    return false;
  });
  if(!skipped.size)return {...analysis,events};
  const items=analysis.items.map(item=>skipped.has(item.event_id)?{
    entry_id:item.entry_id,status:'review',reason:'legacy_summary_overlap',candidate_ids:skipped.get(item.event_id)
  }:item);
  const evidence=analysis.evidence.filter(item=>!skipped.has(item.event_id));
  const totals={...analysis.totals,new:0,duplicate:0,review:0,inactive:0,by_kind_minor:{}};
  for(const item of items)if(Object.hasOwn(totals,item.status))totals[item.status]++;
  for(const event of events)totals.by_kind_minor[event.type]=(totals.by_kind_minor[event.type]??0)+event.amount_minor;
  return {...analysis,events,items,evidence,totals};
}

async function inspectDraft(draft, ctx, decisions = []) {
  const ledger = await ctx.loadLedger();
  const [savedEntries,savedEvents,savedEvidence,savedOrders,itemHistory] = await Promise.all([
    ctx.store.list('source_entries'),visibleStatementRows(ctx.store,'economic_events',ledger),
    visibleStatementRows(ctx.store,'event_evidence',ledger),visibleStatementRows(ctx.store,'purchase_orders',ledger),
    ctx.store.list('item_history'),
  ]);
  const rows = savedEntries.filter(row => row.data.preview_id === draft.preview_id).map(row=>row.data.entry);
  requireInput(rows.length === draft.entry_count,'预览行数与清单不符');
  const previous = savedEvents.map(row => row.data.event);
  const byId = new Map(previous.map(event => [event.event_id,event]));
  // Prior evidence may carry another channel's stable provider key for the same event.
  for (const row of savedEvidence) {
    const {entry,evidence} = row.data;
    const event = byId.get(evidence.event_id);
    if (entry && event) previous.push({...event,...entry,event_id:event.event_id});
  }
  requireInput(Array.isArray(decisions)&&decisions.length<=3000,'核对决定格式无效');
  const matched = await buildStatementPreview({
    entries:rows.filter(row=>!['order','invoice'].includes(row.kind)), events:previous,
    flows:ledger.flows, decisions:decisions.filter(decision=>!decision?.kind), period:draft.period,
  });
  const analysis=coverageGuard(matched,ledger,decisions,draft.coverage);
  const originals=new Map(rows.map(row=>[row.entry_id,row]));
  for(const event of analysis.events){
    const source = originals.get(event.entry_id);
    if (source?.order_line_id) event.order_line_id = source.order_line_id;
    const shares=source?.payer_shares;
    if(shares!==undefined){allocateShares(event.amount_minor,shares);event.payer_shares=shares;}
  }
  const protectedOrderRows=new Set(itemHistory.filter(({data})=>data.user===ctx.user &&
    (data.kind==='confirmation'&&data.status==='completed' ||
      ['statement_item','statement_item_link'].includes(data.kind)&&ledger.committed.has(data.request_id)))
    .map(({data})=>data.candidate?.order_row_key).filter(Boolean));
  const activeFlowKeys=new Set(ledger.flows.map(row=>row.record_key));
  const livePurchases=new Map([...byId].filter(([,event])=>
    (event.flow_keys??[]).some(key=>activeFlowKeys.has(key)) || activeFlowKeys.has(event.existing_flow_key)));
  const goods = buildGoods(rows,analysis.events,livePurchases,effectivePurchaseOrders(savedOrders),decisions,protectedOrderRows);
  const reimbursement=await inspectReimbursements(analysis,rows,draft,ledger,ctx);
  const revision = await digest({items:analysis.items, events:analysis.events, goods, decisions,reimbursement});
  const summary = summarize(analysis.items,analysis.totals);
  return {analysis, rows, summary, goods, revision, ledger,reimbursement};
}

function paymentSource(source,event,document) {
  const receipt=source.reimbursement;
  return {entry_id:source.entry_id,document_id:source.document_id,location:source.location,
    platform:source.platform,source_account:source.source_account,occurred_at:event.occurred_at??null,
    time_precision:event.time_precision??null,
    ...(Number.isSafeInteger(source.raw?.balance_after_minor)?{balance_after_minor:source.raw.balance_after_minor}:{}),
    description:source.description??null,note:source.note??null,payment_method:source.payment_method??null,
    transaction_id:event.transaction_id??null,order_id:event.order_id??null,
    original_event_id:event.original_event_id??null,original_transaction_id:event.original_transaction_id??null,
    verified_original:source.kind==='statement'&&Boolean(event.original_event_id),
    ...(receipt?{reimbursement_reference:receipt.reference,reimbursement_reference_kind:receipt.reference_kind,
      reimbursement_amount_minor:receipt.amount_minor,reimbursement_purchase_minor:receipt.purchase_minor,
      reimbursement_counterparty:receipt.counterparty,verified_reimbursement:source.kind==='statement'}:{}),
    ...(document?.record_url?{record_url:document.record_url}:{})};
}

async function inspectReimbursements(analysis,rows,draft,ledger,ctx) {
  const entries=new Map(rows.map(row=>[row.entry_id,row]));
  const documents=new Map(draft.coverage.map(source=>[source.document_id,source]));
  const matching=ledger.reimbursement??{flows:[],cases:[]};
  const prior=new Map(matching.flows.map(row=>[row.record_key,row]));
  const focus=new Set();
  for(const event of analysis.events){
    const entry=entries.get(event.entry_id);
    if(!entry||entry.internal_transfer||event.type==='liability_payment')continue;
    const statement_source=paymentSource(entry,event,documents.get(entry.document_id));
    const record_key=event.existing_flow_key??keyFor(event);
    if(event.existing_flow_key){
      const old=prior.get(record_key);
      if(!old)continue;
      focus.add(record_key);
      if(!old.statement_source)prior.set(record_key,{...old,statement_source:{...statement_source,
        verified_original:false,verified_reimbursement:false}});
      continue;
    }
    const legs=event.funding_legs??[];
    const account_id=legs.length===1?legs[0].account_id:null;
    const data={kind:event.type,amount_minor:event.amount_minor,date:event.date??event.occurred_at?.slice(0,10),
      mode:'detail',account_id,direction:event.direction,statement_scope:event.scope,
      statement_payer_shares:event.payer_shares,statement_event_id:event.event_id};
    const roles=flowReimbursementRoles({data},accountOf(account_id,ledger),ctx.user);
    prior.set(record_key,{...data,record_key,version:1,roles,available_minor:roles.length?event.amount_minor:0,
      merchant:event.merchant,counterparty:entry.counterparty,purpose:entry.purpose,description:entry.description,statement_source});
    focus.add(record_key);
  }
  if(!focus.size)return {automatic:[],review:[]};
  const found=await buildReimbursementMatches({flows:[...prior.values()],cases:matching.cases,focusKeys:focus});
  const decisions=ctx.reimbursementDecisions&&(found.automatic.length||found.review.length)?await ctx.reimbursementDecisions():null;
  const automatic=[],review=found.review.filter(item=>!decisions?.dismissed.has(item.id));
  let links=0,bytes=0;
  for(const item of found.automatic){
    if(decisions?.dismissed.has(item.id))continue;
    if(decisions?.deferred.has(item.id)){
      review.push({...item,deferred_automatic:true});
      continue;
    }
    const count=item.operations.reduce((sum,op)=>sum+op.links.length,0);
    const size=encoder.encode(JSON.stringify(item.operations)).length;
    if(automatic.length>=30||links+count>100||bytes+size>42000){
      review.push({...item,reason:item.reason+'，请确认这组额外关联'});
      continue;
    }
    automatic.push(item);
    links+=count;
    bytes+=size;
  }
  return {automatic,review};
}
function productResult(product, amount, row, index) {
  const raw = {verified:true,...product, paid_minor:amount};
  const grade = classifyProduct(raw);
  return {
    ...raw, grade:typeof grade === 'string' ? grade : grade?.level ?? null,
    ...(grade && typeof grade === 'object' ? {classification:grade} : {}),
    unit_minor:grade?.unit_cost_minor ?? null,
    ...(validId(product.line_id??product.order_line_id)?{source_line_id:product.line_id??product.order_line_id}:{}),
    order_line_id:row.entry_id + ':' + index,
  };
}
const sourcePreference=kind=>kind==='order'?0:kind==='invoice'?1:2;

function buildGoods(rows, events, previous, priorOrders, decisions, protectedOrderRows) {
  const entries = new Map(rows.map(row=>[row.entry_id,row]));
  const purchases = new Map([...previous.values(),...events].filter(event=>event.type==='expense').map(event=>[event.event_id,event]));
  const orders = [];
  const allocationsByEvent = new Map();
  const reserved=new Set();
  const superseded=new Set();
  for(const row of priorOrders) {
    const order=row.data.order;
    if(!order?.payments?.length||order.review||!order.order_key||reserved.has(order.order_key))continue;
    reserved.add(order.order_key);
    for(const payment of order.payments??[]) {
      allocationsByEvent.set(payment.event_id,(allocationsByEvent.get(payment.event_id)??0)+payment.amount_minor);
    }
  }
  const orderDecisions=new Map(decisions.filter(d=>d?.kind==='order_link').map(d=>[d.entry_id,d]));
  const explicit = rows.filter(item=>['order','invoice'].includes(item.kind));
  explicit.sort((a,b) => sourcePreference(a.kind)-sourcePreference(b.kind));
  for (const row of explicit) {
    if (!validId(row.order_id) || !Array.isArray(row.lines) || !row.lines.length) continue;
    const order_key=canonical([row.platform,row.source_account,row.order_id]);
    const possible = [...purchases.values()].filter(event => (event.order_id === row.order_id ||
      (row.payment_reference && [event.payment_reference,event.transaction_id].includes(row.payment_reference))));
    const event=possible.length===1?possible[0]:null;
    const paid=row.amount_minor??event?.amount_minor??null;
    const confirmed=orderDecisions.get(row.entry_id)?.payments;
    const requested=confirmed??(event?[{event_id:event.event_id,amount_minor:paid}]:[]);
    const only=Array.isArray(requested)&&requested.length===1?requested[0]:null;
    const replaceable=only&&purchases.get(only.event_id)?.amount_minor===only.amount_minor
      ? priorOrders.filter(({key,data:{order}})=>!superseded.has(key)&&!protectedOrderRows.has(key)&&order&&!order.review&&
        sourcePreference(order.source_kind)>sourcePreference(row.kind)&&order.payments?.length===1&&
        order.payments[0].event_id===only.event_id&&order.payments[0].amount_minor===only.amount_minor)
      : [];
    if(reserved.has(order_key)&&!replaceable.some(({data})=>data.order.order_key===order_key))continue;
    const released=replaceable.length===1?only.amount_minor:0;
    const valid=Array.isArray(requested)&&requested.length>0&&new Set(requested.map(x=>x?.event_id)).size===requested.length&&
      requested.every(link=>purchases.has(link?.event_id)&&Number.isSafeInteger(link.amount_minor)&&link.amount_minor>0&&
        link.amount_minor<=purchases.get(link.event_id).amount_minor-(allocationsByEvent.get(link.event_id)??0)+released);
    const linked=valid&&Number.isSafeInteger(paid)&&paid>0&&
      requested.reduce((sum,link)=>sum+BigInt(link.amount_minor),0n)===BigInt(paid);
    const payments=linked?requested:[];
    let allocation=null;
    if(linked) {
      try {allocation=allocateOrderLines({paid_minor:paid,lines:row.lines.map((line,index)=>({...line,line_id:row.entry_id+':'+index}))});}
      catch { /* Preserve the original row for manual reconciliation. */ }
    }
    const allocated=allocation?.status==='allocated';
    const earlier=orders.findIndex(order=>order.order_key===order_key);
    if (earlier>=0) {
      if (!orders[earlier].review||!allocated) continue;
      orders.splice(earlier,1);
    }
    const supersedes_order_rows=allocated&&replaceable.length===1?[replaceable[0].key]:[];
    for (const key of supersedes_order_rows) {
      superseded.add(key);
      allocationsByEvent.set(only.event_id,(allocationsByEvent.get(only.event_id)??0)-released);
    }
    if (allocated) for (const part of payments) {
      allocationsByEvent.set(part.event_id,(allocationsByEvent.get(part.event_id)??0)+part.amount_minor);
    }
    const primary=linked?purchases.get(payments[0].event_id):null;
    orders.push({order_key,order_id:row.order_id,entry_id:row.entry_id,source_kind:row.kind,event_id:primary?.event_id??null,paid_minor:paid,payments,
      occurred_at:primary?.occurred_at??null, scope:primary?.scope??null,
      ...(supersedes_order_rows.length?{supersedes_order_rows}:{}),
      payment_candidates:possible.map(candidate=>candidate.event_id),
      lines:row.lines.map((line,index)=>{
        const inferred=typeof line.name==='string'?inferProduct(line.name):null;
        return productResult({...inferred,...line},allocation?.lines[index]?.paid_minor??null,row,index);
      }),
      review:!linked?'付款关联待核实':allocation?.status!=='allocated'?'商品金额待分配':null});
    if (allocated) reserved.add(order_key);
  }
  for (const event of events) {
    if (event.type !== 'expense' || allocationsByEvent.has(event.event_id)) continue;
    const source = entries.get(event.entry_id ?? event.source_entry_id);
    if(!source||orders.some(order=>order.order_id&&order.order_id===source.order_id))continue;
    const explicitProducts = source.products ?? source.lines;
    const inferred = inferProduct(source.description ?? '');
    const products = Array.isArray(explicitProducts) && explicitProducts.length ? explicitProducts : inferred ? [inferred] : [];
    if (!products.length || products.some(product=>!validId(product?.name))) continue;
    let allocation;
    try { allocation=allocateOrderLines({paid_minor:event.amount_minor,lines:products.map((line,index)=>({...line,line_id:source.entry_id+':'+index}))}); }
    catch { /* Record the source and leave the allocation for review. */ }
    const order_key=canonical([source.platform,source.source_account,source.order_id??event.event_id]);
    if(reserved.has(order_key))continue;
    orders.push({order_key,order_id:source.order_id??event.event_id,entry_id:source.entry_id,source_kind:source.kind,event_id:event.event_id,
      paid_minor:event.amount_minor,payments:[{event_id:event.event_id,amount_minor:event.amount_minor}],
      occurred_at:event.occurred_at,scope:event.scope,
      lines:products.map((product,index)=>productResult(product,allocation?.lines[index]?.paid_minor??null,source,index)),
      review:allocation?.status==='allocated' && products.every(product=>product.quantity>0)?null:'商品金额或数量待核实'});
    reserved.add(order_key);
  }
  return orders;
}
function publicDraft(draft, view, args={}, status='completed') {
  const offset = Number(args.cursor ?? 0), goodsOffset=Number(args.goods_cursor??0), limit = args.limit ?? 100;
  requireInput(Number.isSafeInteger(offset) && offset >= 0 && offset <= view.analysis.items.length &&
    Number.isSafeInteger(limit) && limit > 0 && limit<=100 && Number.isSafeInteger(goodsOffset) && goodsOffset>=0 && goodsOffset<=view.goods.length,'无效预览分页');
  const entries = new Map(view.rows.map(row=>[row.entry_id,row]));
  const byEvent=new Map(view.analysis.events.map(event=>[event.event_id,event]));
  const items = view.analysis.items.slice(offset,offset+limit).map(item=>{
    const row = entries.get(item.entry_id);
    const event=byEvent.get(item.event_id);
    return {...item,document_id:row?.document_id,location:row?.location,amount_minor:row?.amount_minor,
      ...(row?.kind==='transactions'||(row?.platform==='bank'&&row.kind==='statement')?{occurred_at:row.occurred_at,direction:row.direction,
        reported_type:row.type,
        ...(Number.isSafeInteger(row.raw?.balance_after_minor)?{balance_after_minor:row.raw.balance_after_minor}:{})
      }:{}),
      merchant:row?.merchant,description:row?.description,note:row?.note,issues:row?.review,
      ...(event?{record_key:event.existing_flow_key??keyFor(event)}:{})};
  });
  const reviewOffset=Number(args.reimbursement_cursor??0), review=view.reimbursement.review;
  requireInput(Number.isSafeInteger(reviewOffset)&&reviewOffset>=0&&reviewOffset<=review.length,'无效往来建议分页');
  return {status,preview_id:draft.preview_id,revision:view.revision,coverage:draft.coverage,summary:view.summary,items,
    reimbursement:{automatic:view.reimbursement.automatic,review:review.slice(reviewOffset,reviewOffset+limit),
      automatic_count:view.reimbursement.automatic.length,review_count:review.length,
      review_cursor:reviewOffset+limit<review.length?String(reviewOffset+limit):null},
    goods:view.goods.slice(goodsOffset,goodsOffset+limit),goods_total:view.goods.length,
    goods_cursor:goodsOffset+limit<view.goods.length?String(goodsOffset+limit):null,
    cursor:offset+limit<view.analysis.items.length?String(offset+limit):null};
}

async function writeRows(store, table, rows) {
  if(store.putMany)return store.putMany(table,rows);
  for(const {key,data,attachments} of rows)await store.put(table,key,data,attachments);
}
async function createDraft(args, ctx) {
  if (!Array.isArray(args.files) || !args.files.length) {
    const safeMessage = '没有收到正式账单附件。请在聊天中选择原件，或在财务中心的导入页面直接选文件。';
    throw Object.assign(new Error(safeMessage),{safeMessage,code:'attachment_reference_required'});
  }
  requireInput(validId(args.request_id) && args.files.length<=20 &&
    Array.isArray(args.documents) && args.documents.length===args.files.length,'每份文件须有一组来源信息');
  if(ctx.validateSourceFile)for(const file of args.files)ctx.validateSourceFile(file);
  const metadata = args.documents.map(sanitizeMetadata);
  const preview_id = await statementPreviewId(ctx.user,args.request_id);
  const signature = await digest({files:args.files.map(file=>file.file_id),metadata});
  const old = await ctx.store.get('source_imports',preview_id);
  if (old) {
    requireInput(signature===old.data.signature,'请求编号已用于另一份预览');
    return publicDraft(old.data,await inspectDraft(old.data,ctx,old.data.decisions));
  }
  const coverage=[], entries=[], documents=[], ledger=await ctx.loadLedger();
  let originalBytes=0;
  // Finish checking the originals before any Feishu write can occupy the write channel.
  for (const [index,file] of args.files.entries()) {
    await ctx.env?.FINANCE_WRITE_CONTEXT?.assertOwned?.();
    let meta = metadata[index];
    const original = await ctx.downloadFile(file);
    originalBytes+=original.blob.size;
    if(originalBytes>MAX_ATTACHMENT_BATCH_BYTES){
      const safeMessage='账单原件合计最多 24 MiB，请按账期分批。';
      throw Object.assign(new Error(safeMessage),{code:'file_too_large',safeMessage});
    }
    const bytes = new Uint8Array(await original.blob.arrayBuffer());
    const sha256 = await digest(bytes);
    const bank = meta.kind === 'statement' && meta.platform === 'bank';
    const parsed = bank ? await parseBankStatement(bytes,{...meta,filename:original.name,mime_type:original.blob.type})
      : meta.kind==='statement'
        ? await (ctx.parse??parseStatement)(bytes,{...meta,filename:original.name,retain_invalid_rows:true})
        : {rows:meta.rows,coverage:{observed_start:null,observed_end:null,complete:false}};
    if (bank) meta = bindBankStatementAccount(parsed,meta,ledger.accounts);
    const document_id = 'doc-' + await digest([ctx.user,meta.platform,meta.source_account,meta.kind,sha256]);
    requireInput(parsed.rows.length<=3000 && entries.length+parsed.rows.length<=3000,'每批最多3000条原始行，请分开期间');
    const document={state:'retained',document_id,sha256,platform:meta.platform,source_account:meta.source_account,
      kind:meta.kind,original_name:original.name,coverage:parsed.coverage,parser_version:1};
    documents.push({original,document});
    for (const [rowIndex,row] of parsed.rows.entries()) {
      const location=row.location??{row:rowIndex+1};
      const entry_id = 'entry-' + await digest([document_id,location]);
      const entry = normalizeEntry({...row,location,raw:row.raw??row},meta,entry_id,document_id,ledger);
      entries.push({entry_id,entry});
    }
  }
  requireInput(new Set(documents.map(({document})=>document.document_id)).size===documents.length&&
    new Set(entries.map(row=>row.entry_id)).size===entries.length,'同一原文件在预览中重复');
  for(const {original,document} of documents){
    const {document_id,sha256,platform,source_account,kind}=document;
    const seenDocument=await ctx.store.get('source_documents',document_id);
    if(seenDocument){
      requireInput(seenDocument.data.state==='retained'&&seenDocument.data.sha256===sha256&&
        seenDocument.attachments.length===1,'原文件上传结果待核实，请从来源凭证表核对原附件');
    }else{
      const attachments=await ctx.store.upload(original,document);
      requireInput(attachments.length===1,'原始附件上传结果待核实');
      await ctx.store.put('source_documents',document_id,document,attachments);
    }
    const source=ctx.store.source?await ctx.store.source(document_id):{};
    requireInput(source,'原件及来源记录未能核实');
    coverage.push({document_id,platform,source_account,kind,...document.coverage,...source});
  }
  await writeRows(ctx.store,'source_entries',entries.map(({entry_id,entry})=>({key:preview_id+':'+entry_id,data:{state:'evidence',preview_id,entry}})));
  const draft = {state:'draft',preview_id,request_id:args.request_id,actor:ctx.user,entry_count:entries.length,signature,coverage};
  const view=await inspectDraft(draft,ctx);
  await ctx.store.put('source_imports',preview_id,{...draft,revision:view.revision});
  return publicDraft(draft,view);
}

function formatted(amount) {
  const exact=BigInt(amount);
  return (exact/100n) + '.' + String(exact%100n).padStart(2,'0');
}
function keyFor(event,leg=null) {
  return 'statement:' + event.event_id + (leg===null?'':':cash:'+leg);
}
function project(event,ledger,metadata) {
  if (event.existing_flow_key) return [];
  const cash = event.funding_legs?.length ? event.funding_legs :
    event.account_id ? [{account_id:event.account_id,amount_minor:event.amount_minor}] : [];
  const checked = cash.every(leg=>accountOf(leg.account_id,ledger) && Number.isSafeInteger(leg.amount_minor)&&leg.amount_minor>0);
  requireInput(checked && (!cash.length || cash.reduce((sum,leg)=>sum+BigInt(leg.amount_minor),0n)===BigInt(event.amount_minor)),
    '资金分腿合计与实付不符');
  const type = event.type === 'liability_payment' ? 'transfer' : event.type;
  const base = {kind:'activity',type,direction:event.direction ?? (event.type==='liability_payment'?'out':undefined),
    date:event.date??event.occurred_at.slice(0,10),channel:event.platform, amount:formatted(event.amount_minor),granularity:'detail',
    ...metadata,record_key:keyFor(event),statement_event_id:event.event_id,statement_scope:event.scope??null,...(event.payer_shares?{statement_payer_shares:event.payer_shares}:{}),statement_coverage_complete:event.statement_coverage_complete===true,
    ...(validId(event.merchant)?{merchant:event.merchant}:{}),...(validId(event.coverage_id)?{coverage_id:event.coverage_id}:{})};
  const withoutUndefined = record=>Object.fromEntries(Object.entries(record).filter(([,value])=>value!==undefined));
  if (cash.length===1) return [withoutUndefined({...base,account_id:cash[0].account_id})];
  const records = ['expense','income','refund'].includes(type) ? [withoutUndefined({...base,account_id:null})] : [];
  for (const [index,leg] of cash.entries()) {
    records.push(withoutUndefined({...base,account_id:leg.account_id,amount:formatted(leg.amount_minor),
      record_key:keyFor(event,index),statement_cash_only:records[0]?.account_id===null}));
  }
  return records;
}
async function projectRecords(view, draft, ctx) {
  const entries = new Map(view.rows.map(entry=>[entry.entry_id,entry]));
  const documents = new Map(draft.coverage.map(source=>[source.document_id,source]));
  const goods = new Map();
  for (const order of view.goods) {
    if (order.payments.length !== 1 || !order.lines.length ||
        !order.lines.every(line=>line.verified && validId(line.name) && Number.isSafeInteger(line.paid_minor))) continue;
    const [{event_id}] = order.payments;
    const products = goods.get(event_id) ?? [];
    for (const line of order.lines) {
      if (line.verified && validId(line.name) && Number.isSafeInteger(line.paid_minor)) {
        products.push({line_id:line.order_line_id, name:line.name, amount_minor:line.paid_minor, paid_minor:line.paid_minor, verified:true, quantity:line.quantity??null,
          unit:line.unit??null, specification:line.specification??(line.spec_quantity&&line.spec_unit?`${line.spec_quantity} ${line.spec_unit}`:null),
          source_kind:order.source_kind, source_entry_id:order.entry_id});
      }
    }
    goods.set(event_id,products);
  }
  const records = [];
  const holds=new Set([...view.reimbursement.automatic,...view.reimbursement.review]
    .flatMap(group=>group.transactions.filter(row=>row.kind==='expense').map(row=>row.record_key)));
  for (const event of view.analysis.events) {
    if (event.existing_flow_key) continue;
    const source = entries.get(event.entry_id);
    const original = documents.get(source?.document_id);
    requireInput(source && original, '拟入账流水缺少原始来源');
    const metadata = {statement_source:paymentSource(source,event,original),
      ...(source.internal_transfer||event.type==='liability_payment'?{statement_internal_transfer:true}:{})};
    if (validId(source.category)) metadata.category=source.category;
    if (validId(source.purpose)) metadata.purpose=source.purpose;
    const lines=goods.get(event.event_id)??[];
    const products=lines.length<=50&&lines.reduce((sum,line)=>sum+BigInt(line.amount_minor),0n)===BigInt(event.amount_minor)
      ? lines : [];
    if (products.length) metadata.products=products;
    if (source.classification && typeof source.classification==='object' && !Array.isArray(source.classification)) {
      metadata.classification=source.classification;
    } else if (ctx.matchCategory && event.type === 'expense'&&!holds.has(keyFor(event))) {
      const classification = await ctx.matchCategory({kind:event.type,amount_minor:event.amount_minor,category:metadata.category,
        classification:source.classification??null,merchant:event.merchant,purpose:metadata.purpose,products});
      if (classification) metadata.classification=classification;
    }
    records.push(...project(event,view.ledger,metadata));
  }
  return records;
}

function automaticItem(line, order, candidate, user) {
  const name = line.name;
  const bought_at = candidate.occurred_at?.slice(0,10);
  if (line.grade!=='L2' || order.review || line.verified!==true ||
      line.ownership_confirmed!==true || candidate.scope!=='private' || line.quantity!==1 ||
      line.classification.missing.length || !validId(name) || !isDay(bought_at)) return null;
  return {id:'statement-item:'+candidate.candidate_id,version:1,name,bought_at,price:formatted(line.paid_minor),purchase_minor:line.paid_minor,price_minor:line.paid_minor,
    ...(validId(line.category)?{category:line.category}:{}), ownership:'个人',holders:user,
    grade:'L2',processing:'已保存',source:'statement',order_line_id:candidate.order_line_id,purchase_source:candidate.purchase_source};
}

async function commit(args,ctx) {
  requireInput(validId(args.request_id)&&validId(args.preview_id)&&validId(args.revision),'缺少批次编号或预览版本');
  const draft=await ctx.store.get('source_imports',args.preview_id);
  requireInput(draft?.data.state==='draft','预览不存在');
  const root = 'commit-' + await digest([ctx.user,args.preview_id]);
  const old = await ctx.store.get('source_imports',root);
  const signature=await digest(args);
  if (!old) {
    const existing=await ctx.status(args.request_id);
    if (existing.status!=='unknown' || (existing.code && existing.code!=='batch_not_observed')) {
      return {status:'failed',code:'request_conflict',request_id:args.request_id,message:'请求编号已用于另一项写入。'};
    }
  }
  if (old) {
    if (old.data.request_id!==args.request_id) return {status:'failed',code:'preview_already_claimed',
      request_id:old.data.request_id,message:'此预览已经关联原提交请求，请沿用原编号核对。'};
    requireInput(signature===old.data.signature,'请求编号已用于其他提交参数');
    const result = await ctx.status(args.request_id);
    if (result.status!=='unknown') {
      const replay = result.status==='succeeded' && result.commit_confirmed===true
        ? {...result,status:result.business_status??'completed'} : result;
      return ctx.afterReplay ? ctx.afterReplay(replay) : replay;
    }
    if (result.code!=='batch_not_observed') return result;
  }
  const fresh=await inspectDraft(draft.data,ctx,draft.data.decisions);
  const view=args.decisions===undefined ? fresh : await inspectDraft(draft.data,ctx,args.decisions);
  const changed=JSON.stringify(view.reimbursement.automatic)!==JSON.stringify(fresh.reimbursement.automatic);
  if(args.revision!==view.revision&&(args.revision!==fresh.revision||changed))
    return publicDraft(draft.data,view,{},'stale_preview');
  const skipped=args.skip_reimbursement_ids??[];
  requireInput(Array.isArray(skipped)&&new Set(skipped).size===skipped.length&&
    skipped.every(id=>view.reimbursement.automatic.some(row=>row.id===id)),'移除的自动关联编号不属于当前预览');
  if(skipped.length){
    const removed=new Set(skipped);
    view.reimbursement={automatic:view.reimbursement.automatic.filter(row=>!removed.has(row.id)),
      review:[...view.reimbursement.review,...view.reimbursement.automatic.filter(row=>removed.has(row.id))
        .map(row=>({...row,deferred_automatic:true}))]};
  }
  const records=await projectRecords(view,draft.data,ctx);
  requireInput(records.length<=3000,'每批最多3000条拟入账记录，请拆分账期');
  const reviews=[...view.analysis.items.filter(item=>item.status==='review'),...view.goods.filter(order=>order.review).map(order=>({entry_id:order.entry_id,reason:order.review}))].map(item=>({
    reason:item.reason??'账单交易需要核对', source_id:item.entry_id, needs_review:true
  }));
  const entryMap=new Map(view.rows.map(entry=>[entry.entry_id,entry]));
  const version = {version:1,request_id:args.request_id,actor:ctx.user,state:'staged',preview_id:args.preview_id};
  const projectedKeys = new Map();
  for (const record of records) {
    const keys=projectedKeys.get(record.statement_event_id)??[];
    keys.push(record.record_key);
    projectedKeys.set(record.statement_event_id,keys);
  }
  const events=view.analysis.events.map(event=>{
    const projected=projectedKeys.get(event.event_id)??[];
    return {key:event.event_id+':'+root,data:{...version,event:{...event,flow_keys:projected.length?projected:event.flow_keys??[]}}};
  });
  const evidence=view.analysis.evidence.map(e=>({
    key:e.entry_id+':'+root,data:{...version,evidence:e,entry:entryMap.get(e.entry_id)??null}
  }));
  for(const candidate of view.reimbursement.review){
    evidence.push({key:'reimbursement:'+candidate.id+':'+root,data:{...version,kind:'reimbursement_review',candidate}});
  }
  const stage = {economic_events:events,event_evidence:evidence,purchase_orders:[],order_lines:[],item_candidates:[],consumable_lots:[],item_history:[]};
  const auto = new Set();
  const excluded=reimbursedPurchaseEvents(view.ledger);
  const confirmedPurchases=new Set(view.reimbursement.automatic.flatMap(group=>group.operations.flatMap(op=>op.links
    .filter(link=>link.role==='purchase').map(link=>link.record_key))));
  const heldPurchases=new Set(view.reimbursement.review.flatMap(group=>group.transactions.filter(row=>row.kind==='expense')
    .map(row=>row.record_key)));
  const keysByEvent=new Map(view.analysis.events.map(event=>[event.event_id,event.existing_flow_key??keyFor(event)]));
  const documents=new Map(draft.data.coverage.map(source=>[source.document_id,source]));
  for (const order of view.goods) {
    if (order.review && !order.event_id) continue;
    const orderKey='order-'+await digest(order.order_key);
    const source=entryMap.get(order.entry_id);
    const document=documents.get(source?.document_id);
    const purchase_source={document_id:source.document_id,entry_id:source.entry_id,location:source.location,
      ...(document?.record_url?{record_url:document.record_url}:{})};
    const orderRowKey=orderKey+':'+root;
    stage.purchase_orders.push({key:orderRowKey,data:{...version,order_key:orderKey,purchase_source,
      order:{...order,lines:order.lines.map(line=>line.order_line_id)}}});
    for (const [index,line] of order.lines.entries()) {
      const lineKey='line-'+await digest([order.order_key,index]);
      const key=lineKey+':'+root;
      stage.order_lines.push({key,data:{...version,order_key:orderKey,order_row_key:orderRowKey,order_line_id:lineKey,product:line}});
      if (!order.event_id || order.review || order.payments.some(payment=>excluded.has(payment.event_id)||
          confirmedPurchases.has(keysByEvent.get(payment.event_id))) || !Number.isSafeInteger(line.paid_minor) ||
          !['L1','L2','L3'].includes(line.grade)) continue;
      const candidate={...version,candidate_id:lineKey,product:line,order_line_id:lineKey,grade:line.grade,
        occurred_at:order.occurred_at??entryMap.get(order.entry_id)?.occurred_at??null,scope:order.scope??null,
        event_ids:order.payments.map(payment=>payment.event_id),order_key:orderKey,order_row_key:orderRowKey,purchase_source};
      const item=automaticItem(line,order,candidate,ctx.user);
      if (item) {
        if(!order.payments.some(payment=>heldPurchases.has(keysByEvent.get(payment.event_id))))auto.add(item.id);
        stage.item_history.push({key,data:{...version,kind:'statement_item',user:ctx.user,item,candidate}});
      } else {
        const table=line.grade==='L1'?'consumable_lots':'item_candidates';
        stage[table].push({key,data:candidate});
      }
    }
  }
  const sources=Object.fromEntries(await Promise.all(Object.entries(stage).filter(([,rows])=>rows.length)
    .map(async ([table,rows])=>[table,await statementSourceManifest(rows)])));
  const marker={...version,signature,revision:view.revision,summary:view.summary,projection_count:records.length,
    document_ids:draft.data.coverage.map(document=>document.document_id),sources};
  if (!old) await ctx.store.put('source_imports',root,{...marker,state:'staging'});
  for (const [table,rows] of Object.entries(stage)) if (rows.length) await writeRows(ctx.store,table,rows);
  await ctx.store.put('source_imports',root,marker);
  if(ctx.stageReimbursements&&view.reimbursement.review.length)
    await ctx.stageReimbursements(args.request_id,view.reimbursement.review);
  return ctx.writeLedger({request_id:args.request_id, preview_id:args.preview_id, revision:view.revision, records, reviews,
    summary:view.summary,auto_items:auto.size, source_key:root,source_hash:await hash(marker),
    reimbursement_operations:view.reimbursement.automatic.flatMap(row=>row.operations),
    reimbursement_review_count:view.reimbursement.review.length});
}

export async function runStatementTool(name,args,ctx) {
  try {
    if (name==='preview_finance_source_import') return await createDraft(args,ctx);
    if (name==='commit_finance_source_import'||name==='confirm_finance_matches') return await commit(args,ctx);
    if (name==='get_finance_source_import_preview'||name==='preview_finance_matches') {
      const draft=await ctx.store.get('source_imports',args.preview_id);
      if(draft?.data.state!=='draft'){
        return {status:'failed',code:'preview_not_found',message:'未查到该预览。'};
      }
      const view=await inspectDraft(draft.data,ctx,draft.data.decisions);
      if ((args.cursor||args.goods_cursor||args.reimbursement_cursor)&&args.revision!==view.revision) return publicDraft(draft.data,view,{},'stale_preview');
      return publicDraft(draft.data,view,args,view.revision===(args.revision??draft.data.revision)?'completed':'stale_preview');
    }
    throw new TypeError('未知导入工具');
  } catch (error) {
    return errorResult(error,args?.request_id);
  }
}
