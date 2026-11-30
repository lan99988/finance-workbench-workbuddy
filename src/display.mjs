import {overview, selectActivities, cashReconcile, sharesAt, allocateShares} from './domain.mjs';
import {DISPLAY_CONTRACT} from './display-schema.mjs';
import {isUnfundedStatementFlow} from './statement-ledger.mjs';
import {classificationCategories,currentClassification,isClassifiable,legacyCategory,verifiedStatementRecordUrl} from './classification-model.mjs';
import {listReimbursements,reimbursementAllocations} from './reimbursements.mjs';
import {buildMonthlyTrend} from './monthly-trend.mjs';
import {feishuBase,feishuRecordUrl} from './feishu.mjs';
const safeSum=values=>{const n=values.reduce((s,v)=>s+BigInt(v),0n);if(n>BigInt(Number.MAX_SAFE_INTEGER)||n<BigInt(Number.MIN_SAFE_INTEGER))throw new RangeError('金额溢出');return Number(n)};
const allocatedMinor=allocation=>allocation?
 safeSum([allocation.purchase_minor,allocation.received_minor,allocation.returned_minor,allocation.merchant_refund_minor]):0;
const eligible=r=>!r.void&&!r.test&&!r.data?.test&&!r.data?.is_test&&r.data?.environment!=='test';
const known=value=>typeof value==='string'&&value.trim()?value.trim():'待补';
const kindName=value=>({cash:'现金及存款',cash_management:'现金管理',investment:'证券投资',security:'证券投资',securities:'证券投资',stock:'股票投资',fund:'基金投资',bank:'银行存款',bank_account:'银行存款',wallet:'电子钱包'}[value]||'待补');
const percent=bps=>`${bps/100}%`;
const balanceScope=value=>({available_balance:'可用余额（不代表账户全部资产）',displayed_wallet_change:'截图展示的微信零钱余额'}[value]||(typeof value==='string'&&/[\u4e00-\u9fff]/.test(value)?value:'截图展示值，详见账户备注'));
const monthlyBalanceFields = [
 ['total_minor', '总资金（元）', '总资金环比（元）'],
 ['products_minor', '金融产品（元）', '金融产品环比（元）'],
 ['deposits_minor', '存款资金（元）', '存款资金环比（元）']
];

function periodReport(relevant, start, end, allocatedByFlow) {
 let selected = [], comparisons = [], selection_error;
 try {
  ({selected, comparisons} = selectActivities(relevant.map(row => row.data), start, end));
 } catch {
  selection_error = '期间交叉或覆盖冲突，未计入月合计';
 }
 // Kept monthly totals already cover their group details, including assigned portions.
 const coveredAllocations = new Map(comparisons.filter(group => group.selected_mode === 'summary').map(group => [
  group.summary_source, safeSum(group.detail_sources.map(row => allocatedByFlow.get(row) ?? 0))
 ]));
 const deductionOf = row => allocatedByFlow.get(row) ?? coveredAllocations.get(row) ?? 0;
 const reportByFlow = new Map(selected.filter(row => !row.statement_cash_only).map(row => [
  row, Math.max(0, row.amount_minor - deductionOf(row))
 ]));
 return {selected, comparisons, selection_error, deductionOf, reportByFlow};
}

function activityCategory(data, classification, deducted) {
 const parts = deducted === 0 ? classification?.products?.map(({category_id, category_label, amount_minor}) =>
  ({category_id, category_label, amount_minor})) : null;
 const category = (classification?.source === 'legacy' ? legacyCategory(data.category) : classification?.category_label) ||
  (parts?.length ? '按商品分类' : '未分类');
 return {category, parts};
}

export function buildDashboard(state,user,as_of,{baseUrl,tableIds={}}={}){
 const base=feishuBase(baseUrl);
 const active=Object.fromEntries(Object.entries(state.active).map(([k,v])=>[k,v.filter(eligible)]));
 const validIds=new Set(active.accounts.filter(r=>r.data.status!=='inactive').map(r=>r.data.id));
 active.accounts=active.accounts.filter(r=>validIds.has(r.data.id));
 for(const t of ['snapshots','flows','members','reconciliations'])active[t]=active[t].filter(r=>(validIds.has(r.data.account_id)||(t==='flows'&&isUnfundedStatementFlow(r.data)))&&r._manual_amount===undefined);
 const batches=state.batches.filter(eligible), rows=[], now=new Date().toISOString();
 const verifiedBatches=new Map(batches.filter(b=>!state.pending.includes(b.request_id)&&b.uploads_complete===true).map(b=>[b.request_id,b]));
 const imageCount=fact=>{
  const batch=verifiedBatches.get(fact.request_id);
  const attachments=fact.classification_source_request_id
   ? batch?.expected?.find(entry=>entry.storage_key===fact._storage_key)?.attachments
   : batch?.attachments;
  return Array.isArray(attachments)?attachments.length:0;
 };
 const imageStatus=fact=>verifiedStatementRecordUrl(fact.data)?'已保存（原始账单）':
  imageCount(fact)>0?`已保存（批次${imageCount(fact)}图）`:'待补原图';
 const add=(table,key,fields,source=[])=>rows.push({table,record_key:key,fields:{...fields,记录键:key,状态:'active',更新时间:now,来源记录键:source.join('、')}});
 const profiles=new Map([[user,'本人']]);
 for(const b of batches)if(b.tool==='manage_finance_member')profiles.set(b.result.member_id,b.result.display_name);
 for(const [id,name]of profiles)add('profiles',`profile:${id}`,{成员编号:id,成员名称:name,是否本人:id===user?'是':'否'});
 const shares=active.members.flatMap(x=>x.data.members.map(m=>({...m,account_id:x.data.account_id,effective_from:x.data.effective_from,...(x.data.effective_to?{effective_to:x.data.effective_to}:{})})));
 const accounts=active.accounts.map(x=>x.data), snaps=active.snapshots.map(x=>x.data);
 const categories=classificationCategories();
 const accountById=new Map(accounts.map(account=>[account.id,account]));
 const ownershipOf=flow=>flow.statement_scope??accountById.get(flow.account_id)?.ownership;
 const allocations=reimbursementAllocations(state,as_of);
 const classificationByFlow=new Map(active.flows.map(row=>{
   const current=currentClassification(row.data,categories);
   const allocated=allocatedMinor(allocations.get(row.record_key));
   return [row.record_key,allocated>0&&current?.products?.length?null:current];
 }));
 const allocatedByFlow=new Map(active.flows.flatMap(row=>{
  const allocation=allocations.get(row.record_key);
  return allocation?[[row.data,allocatedMinor(allocation)]]:[];
 }));
 const fullyAssigned=row=>allocatedByFlow.has(row)&&allocatedByFlow.get(row)>=row.amount_minor;
 const summary=overview(accounts,snaps,shares,as_of,user);
 for(const s of active.snapshots.filter(x=>x.data.as_of<=as_of)){
  const a=accounts.find(a=>a.id===s.data.account_id);if(!a)continue;
  const historical=overview([a],[s.data],shares,s.data.as_of,user).accounts?.[0];
  const self=historical?.self_minor??overview([a],[s.data],shares,s.data.as_of,user).self_minor;
  const latest=summary.accounts.find(x=>x.account_id===a.id)?.snapshot_source?.as_of===s.data.as_of;
  add('assets',`asset:${a.id}:${s.data.as_of}`,{账户名称:a.name||a.id,账户编号:a.id,日期:s.data.as_of,月份:s.data.as_of.slice(0,7),个人公有:a.ownership==='shared'?'共同':'个人',持有人:a.ownership==='private'?(profiles.get(a.owner_id)||a.owner_id):[...new Set(shares.filter(m=>m.account_id===a.id).map(m=>profiles.get(m.member_id)||m.member_id))].join('、'),账户类型:a.kind||a.type||'',金额分:s.data.balance_minor,'金额（元）':s.data.balance_minor/100,...(self===null?{}:{本人应占分:self,'本人应占（元）':self/100}),当前快照:latest?'是':'否',原图来源:s._record_id||''},[s.record_key]);
  if(s.data.balance_minor===null){delete rows.at(-1).fields.金额分;delete rows.at(-1).fields['金额（元）'];}
  const holders=a.ownership==='private'?[{member_id:a.owner_id,bps:10000}]:sharesAt(shares,a.id,s.data.as_of);
  const field=rows.at(-1).fields;
  const originalNote=s.original?.note;
  const dateBasis=known(s.data.date_basis||s.original?.date_basis||s.original?.date_source||s.original?.date_note||(typeof originalNote==='string'&&/日期|上传|截图时间|截屏时间|拍摄/.test(originalNote)?originalNote:undefined));
  Object.assign(field,{机构:known(a.institution),账户尾号:known(a.last4||a.account_last4||a.card_last4),币种:known(a.currency),余额范围:balanceScope(s.data.balance_scope||s.original?.balance_scope||a.balance_scope||a.balance_basis||a.scope),账户备注:`${known(a.note||a.notes||a.remark)}；日期依据：${dateBasis}`,份额说明:holders.length?holders.map(m=>`${profiles.get(m.member_id)||'待补姓名'}${percent(m.bps)}`).join('、'):'待补',资产分类:known(a.asset_category||a.category)==='待补'?kindName(a.kind||a.type):known(a.asset_category||a.category),账户类型:kindName(a.kind||a.type),持有人:holders.length?holders.map(m=>profiles.get(m.member_id)||'待补姓名').join('、'):'待补',原图来源:feishuRecordUrl(base,tableIds.snapshots,s._record_id)??'待补',原始记录编号:known(s._record_id)});
  if(s._record_id)field.来源记录键=[s.record_key,s._record_id].filter(Boolean).join('、');
  field.原图状态=imageStatus(s);
 }
 for(const row of rows.filter(r=>r.table==='profiles')){
  const member=row.fields.成员编号,holdings=[];
  for(const a of accounts){const share=a.ownership==='private'?(a.owner_id===member?10000:0):sharesAt(shares,a.id,as_of).find(m=>m.member_id===member)?.bps;
   if(share>0)holdings.push({name:known(a.name),share});
  }
  row.fields.持有账户=holdings.length?holdings.map(h=>h.name).join('、'):'当前无已确认持有账户';
  row.fields.当前份额说明=holdings.length?holdings.map(h=>`${h.name}：${percent(h.share)}`).join('；'):'待补';
 }
 const reviews=[];
 for(const r of state.manual||[]){const key=`manual:${r.table}:${r.record_key}:${r.version}`;reviews.push({review_id:key,status:'open',original:r.data});add('reviews',key,{问题编号:key,问题原因:'手改金额与有效正文不一致，已排除该记录统计',待补信息:'核实后使用correct_finance_record和accept_manual_edit生成新版本',原图来源:r._record_id||'',状态:'open'},[r.record_key]);rows.at(-1).fields.状态='open';}
 for(const b of batches)for(const [i,r]of (b.review_records||[]).entries()){
  const review_id=`review:${b.request_id}:${i}`;
  const resolution=batches.filter(x=>x.tool==='resolve_finance_review'&&x.result.review_id===review_id).sort((a,b)=>(a.created_at||'').localeCompare(b.created_at||'')).at(-1);
  const item={review_id,status:resolution?'closed':'open',source_request_id:b.request_id,index:i,original:r,resolution:resolution?.result.resolution};reviews.push(item);
  add('reviews',review_id,{问题编号:review_id,问题原因:r.reason||'录入资料需核对',待补信息:JSON.stringify(r),处理结论:item.resolution||'',处理人:resolution?profiles.get(user):'',处理时间:resolution?.created_at||'',原图来源:b._record_id||'',状态:item.status},[b.request_id]);
  rows.at(-1).fields.状态=item.status;
  rows.at(-1).fields.待补信息=[r.note||r.reason||'请核实金额、账户与发生日期',r.amount?`金额：${r.amount}`:'',r.as_of||r.date||r.occurred_at||'',r.account_id?`账户：${accounts.find(a=>a.id===r.account_id)?.name||'待确认'}`:''].filter(Boolean).join('；');
 }
 const review_count=reviews.filter(x=>x.status==='open').length;
 const monthKeys=new Set([as_of.slice(0,7),...snaps.filter(s=>s.as_of<=as_of).map(s=>s.as_of.slice(0,7)),...active.flows.map(s=>(s.data.date||s.data.end).slice(0,7)).filter(m=>m<=as_of.slice(0,7))]);
 const reportPeriod = (relevant, start, end) => periodReport(relevant, start, end, allocatedByFlow);
 const {monthly_trend, balancesByMonth, nativeChartMonths} = buildMonthlyTrend({
  accounts, snapshots: active.snapshots, flows: active.flows, user, asOf: as_of, projectionMonths: [...monthKeys],
  reportPeriod, categoryFor: (row, deducted) => row.data.kind === 'income'
   ? {category: legacyCategory(row.data.category) ?? '未分类'}
   : activityCategory(row.data, classificationByFlow.get(row.record_key), deducted)
 });
 let current;
 for(const month of [...monthKeys].sort()){
  const [y,m]=month.split('-').map(Number),start=new Date(Date.UTC(y,m-1,0)).toISOString().slice(0,10),end=month===as_of.slice(0,7)?as_of:new Date(Date.UTC(y,m,0)).toISOString().slice(0,10);
  const relevant=active.flows.filter(x=>x.data.mode==='summary'?x.data.end>start&&x.data.start<end:x.data.date>start&&x.data.date<=end);
  const {selected, selection_error, deductionOf, reportByFlow} = reportPeriod(relevant, start, end);
  const {summary:outstanding,rows:reimbursementRows}=listReimbursements(state,user,end);
  const reimbursementByKey=new Map(reimbursementRows.map(row=>[row.record_key,row]));
  const economic=Array.from(reportByFlow,([row,amount_minor])=>({...row,amount_minor}));
  const sum=(kind,ownership)=>{const rs=economic.filter(r=>r.kind===kind&&(!ownership||ownershipOf(r)===ownership));return rs.length?safeSum(rs.map(r=>r.amount_minor)):null};
  const data={personal_expense_minor:sum('expense','private'),shared_expense_minor:sum('expense','shared'),income_minor:sum('income'),refund_minor:sum('refund'),
   reimbursement_receivable_minor:outstanding.receivable_minor,reimbursement_payable_minor:outstanding.payable_minor,
   reimbursement_open_count:outstanding.open_count};
  const expenses=economic.filter(r=>r.kind==='expense'),refunds=economic.filter(r=>r.kind==='refund');
  data.net_expense_minor=expenses.length||refunds.length?safeSum([...expenses.map(r=>r.amount_minor),...refunds.map(r=>-r.amount_minor)]):null;
  const traced=expenses.filter(row=>Array.isArray(row.statement_payer_shares));
  if(traced.length)data.known_self_expense_minor=safeSum(traced.map(row=>
    allocateShares(row.amount_minor,row.statement_payer_shares).find(share=>share.member_id===user)?.amount_minor??0));
  const monthSummary=overview(accounts,snaps,shares,end,user);
  const fields={月份:month,资料完整度:selection_error||'已确认小计；未声明完整月度收支',统计截止日期:end,本月标记:month===as_of.slice(0,7)?'是':'否',快照覆盖:`${monthSummary.accounts.filter(a=>a.snapshot_source).length}/${accounts.length}`,待核对数量:review_count,对账缺口:'缺少完整期间声明；详情见对账事实表'};
  const trend = balancesByMonth.get(month);
  fields.月末覆盖 = `${trend.coverage.known_accounts}/${trend.coverage.account_count}`;
  fields.趋势连续段 = nativeChartMonths.has(month) ? '是' : '否';
  for (const [key, field, delta] of monthlyBalanceFields) {
   if (trend.balances[key] !== null) fields[field] = trend.balances[key] / 100;
   if (trend.balance_deltas[key] !== null) fields[delta] = trend.balance_deltas[key] / 100;
  }
  for(const [field,value]of [['总资产',monthSummary.total_minor],['本人资产',monthSummary.self_minor],['个人消费',data.personal_expense_minor],['共同消费',data.shared_expense_minor],['收入',data.income_minor],['退款',data.refund_minor],['净支出',data.net_expense_minor],['待收代垫',outstanding.receivable_minor],['待退代买',outstanding.payable_minor]])if(value!==null){fields[`${field}分`]=value;fields[`${field}（元）`]=value/100;}
  fields.往来未结笔数=outstanding.open_count;
  for(const [field,ownership]of [['私有资产','private'],['共同资产','shared']]){const rs=monthSummary.accounts.filter(a=>a.source.ownership===ownership);if(rs.every(r=>r.balance_minor!==null))fields[`${field}（元）`]=safeSum(rs.map(r=>r.balance_minor))/100;}
  const joint=monthSummary.accounts.filter(a=>a.source.ownership==='shared');if(joint.every(a=>a.self_minor!==null))fields['本人应占共同（元）']=safeSum(joint.map(a=>a.self_minor))/100;
  const reconciled=[];
  for(const a of accounts){
   const opening=snaps.filter(s=>s.account_id===a.id&&s.as_of===start),closing=snaps.filter(s=>s.account_id===a.id&&s.as_of===end);
   if(opening.length!==1||closing.length!==1||['investment','security','securities','fund','stock'].includes(a.kind||a.type))continue;
   try{reconciled.push(...cashReconcile(opening,closing,selected.filter(r=>r.account_id===a.id),start,end).accounts);}catch{/* gap remains explicit */}
  }
  if(reconciled.length){for(const [name,key]of [['对账期初（元）','opening_minor'],['对账期末（元）','closing_minor'],['对账差额（元）','difference_minor']])if(reconciled.every(r=>r[key]!==null))fields[name]=safeSum(reconciled.map(r=>r[key]))/100;fields.对账缺口=`仅${reconciled.length}/${accounts.length}账户有精确期初期末；收支完整性未声明，差额不代表错误或投资收益`;}
  if(relevant.some(r=>imageCount(r)===0&&!verifiedStatementRecordUrl(r.data)))fields.资料完整度+='；部分历史收支未保存原图';
  fields.待分类笔数=relevant.filter(r=>!fullyAssigned(r.data)&&isClassifiable(r,accountById.get(r.data.account_id),user)&&!classificationByFlow.get(r.record_key)).length;
  add('months',`month:${month}`,fields);
  for(const r of relevant){
   const d=r.data,a=accountById.get(d.account_id),classification=classificationByFlow.get(r.record_key);
   const allocation=allocations.get(r.record_key),candidate=reimbursementByKey.get(r.record_key);
   const deducted=deductionOf(d);
   const report=reportByFlow.get(d);
   const included=report!==undefined&&(report>0||deducted===0);
   const {category, parts} = activityCategory(d, classification, deducted);
   add('activities',`activity:${r.record_key}`,{
    收支名称:d.name||r.record_key,账户名称:a?.name||d.account_id||'待核实',账户编号:d.account_id||'',日期:d.date||'',期间起:d.start||'',期间止:d.end||'',
    月份:month,个人公有:ownershipOf(d)==='shared'?'共同':ownershipOf(d)==='private'?'个人':'待确认',收支类型:d.kind,
    分类:category,
    分类编号:classification?.category_id||'',分类来源:classification?.source||'',
    分类状态:fullyAssigned(d)?'不适用':classification?'已分类':isClassifiable(r,a,user)?'待分类':'不适用',
    分类拆分:parts?.length?JSON.stringify(parts):'',
    流水记录键:r.record_key,...(Number.isSafeInteger(r.version)?{流水版本:r.version}:{}),
    ...(allocation?{往来分配明细:JSON.stringify(allocation)}:{}),
    ...(candidate?{往来可分配分:candidate.available_minor,往来可选角色:JSON.stringify(candidate.roles)}:{}),
    商户用途:d.merchant||classification?.purpose||d.purpose||d.name||'',支付渠道:d.channel||'',统计层级:d.granularity||d.mode,
    纳入统计:included?'是':'否',金额分:d.amount_minor,'金额（元）':d.amount_minor/100,
    收支统计分:report??0,'收支统计（元）':(report??0)/100,原图来源:r._record_id||'',
   },[r.record_key]);
  }
  if(month===as_of.slice(0,7))current=data;
 }
 const daily=new Map();
 for(const r of rows.filter(r=>r.table==='activities')){
  const source=active.flows.find(x=>`activity:${x.record_key}`===r.record_key),note=source?.original?.note;
  r.fields.原图状态=imageStatus(source||{});
  const originalId=source?.classification_source_record_id??source?._record_id;
  r.fields.原图来源=verifiedStatementRecordUrl(source?.data)??feishuRecordUrl(base,tableIds.flows,originalId)??'待补来源记录';
  if(originalId)r.fields.来源记录键=[source.record_key,originalId].filter(Boolean).join('、');
  r.fields.收支名称=source?.data.name||note||({'expense':'消费','refund':'退款','income':'收入'}[source?.data.kind]||'资金变动');
  r.fields.商户用途=source?.data.merchant||source?.data.classification?.purpose||source?.data.purpose||note||source?.data.name||'待补用途';
  r.fields.支付渠道=r.fields.支付渠道||'待补';
  const f=r.fields;f.本月标记=f.月份===as_of.slice(0,7)?'是':'否';
  if(f.收支类型==='expense'&&f.纳入统计==='是'&&f.日期){if(!daily.has(f.日期))daily.set(f.日期,[]);daily.get(f.日期).push(r);}
 }
 let cumulative=0,lastMonth;
 for(const day of [...daily.keys()].sort()){if(day.slice(0,7)!==lastMonth)cumulative=0;lastMonth=day.slice(0,7);const group=daily.get(day),value=safeSum(group.map(r=>r.fields.收支统计分));cumulative=safeSum([cumulative,value]);Object.assign(group[0].fields,{'当日消费（元）':value/100,'累计消费（元）':cumulative/100,日曲线口径:'有日期明细小计'});}
 return {status:'completed',as_of,amount_unit:'CNY_minor',...summary,month:current,monthly_trend,review_count,reviews,pending_requests:state.pending,projection_rows:rows,projection_contract:DISPLAY_CONTRACT,sync:{status:'not_requested',writes:false},coverage:'已登记账户及已确认收支，非完整月度声明'};
}
