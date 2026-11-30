import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import worker from '../src/worker.mjs';
import {STATEMENT_TABLES} from '../src/statement-store.mjs';
import {dispatchStatement,getAutomaticItems} from '../src/statement-tools.mjs';
import {callFinanceTool} from '../src/service.mjs';

const asJson=data=>new Response(JSON.stringify({code:0,data}));
function fixture(t) {
 const owner='owner', tables=new Map();
 const ids=keys=>Object.fromEntries(keys.map(key=>{
   const id='tbl'+key.replaceAll('_','');
   tables.set(id,[]);
   return [key,id];
 }));
 const core=ids(['accounts','members','snapshots','flows','reconciliations','audit']);
 const extension=ids(STATEMENT_TABLES.map(({key})=>key));
 const sqlite=new DatabaseSync(':memory:');
 t.after(()=>sqlite.close());
 const migrations=new URL('../drizzle/',import.meta.url);
 for (const file of readdirSync(migrations).filter(name=>name.endsWith('.sql')).sort()) {
   sqlite.exec(readFileSync(new URL(file,migrations),'utf8'));
 }
 const db={prepare:sql=>({bind:(...args)=>({
   first:async()=>sqlite.prepare(sql).get(...args)??null,
   run:async()=>({meta:{changes:Number(sqlite.prepare(sql).run(...args).changes)}}),
   all:async()=>({results:sqlite.prepare(sql).all(...args)}),
   apply:()=>({meta:{changes:Number(sqlite.prepare(sql).run(...args).changes)}}),
 })}),batch:async operations=>{
   sqlite.exec('BEGIN');
   try{const results=operations.map(command=>command.apply());sqlite.exec('COMMIT');return results;}
   catch(error){sqlite.exec('ROLLBACK');throw error;}
 }};
 const files={
   '/wechat.csv':'交易时间,交易类型,交易对方,商品,收/支,金额(元),支付方式,当前状态,交易单号,商户单号\n2026-11-05 08:00:00,商户消费,测试店,蛋白粉 500g ×2袋,支出,49.90,零钱,支付成功,wx-test-1,order-1\n',
   '/alipay.csv':'交易时间,交易分类,交易对方,商品说明,收/支,金额,收/付款方式,交易状态,交易订单号,商家订单号\n2026-11-05 09:00:00,日用百货,另一家店,日用品,支出,22.00,余额,交易成功,ali-test-1,order-2\n',
 };
 let count=0, uploads=0, bulkWrites=0, lostBulk;
 const env={OWNER_ID:owner,DB:db,FEISHU_APP_TOKEN:'baseTest',FEISHU_ACCESS_TOKEN:'test-only',
   FEISHU_TABLE_IDS:JSON.stringify(core), FINANCE_STATEMENT_TABLE_IDS:JSON.stringify(extension),
   FINANCE_FETCH:async (address,options={})=>{
     const url=new URL(address);
     if(url.hostname==='chatgpt.com'&&url.pathname==='/backend-api/estuary/content') {
       assert.equal(options.redirect,'manual');
       if(url.searchParams.get('id')==='file_expired')return new Response(null,{status:410});
       return new Response(null,{status:302,headers:{location:'https://files.oaiusercontent.com/wechat.csv'}});
     }
     if(url.hostname==='files.oaiusercontent.com')return new Response(files[url.pathname]??'synthetic proof',{headers:{'content-type':files[url.pathname]?'text/csv':'image/png'}});
     if(url.pathname.endsWith('/upload_all'))return asJson({file_token:'file'+(++uploads)});
     const [,table,suffix]=/\/tables\/(tbl[A-Za-z]+)\/records(?:\/([^/]+))?$/.exec(url.pathname)??[];
     assert.ok(tables.has(table),'request uses a configured table');
     const records=tables.get(table);
     if(!options.method||options.method==='GET'){
       const filter=url.searchParams.get('filter');
       const key=filter?JSON.parse(filter.slice(filter.indexOf('=')+1)):null;
       const items=key===null?records:records.filter(row=>row.fields.记录键===key);
       return asJson({items,has_more:false,total:items.length});
     }
     const body=JSON.parse(options.body);
     function save(record){
       const existing=records.find(row=>row.record_id===record.record_id);
       if(existing){existing.fields={...existing.fields,...record.fields};return existing;}
       const added={record_id:'rec'+(++count),fields:record.fields};records.push(added);return added;
     }
     if(suffix?.startsWith('batch_')) {
       if (table===core.flows && ++bulkWrites && lostBulk==='before') throw Error('synthetic loss before delivery');
       const written=body.records.map(save);
       if (table===core.flows && lostBulk==='after') throw Error('synthetic lost acknowledgement');
       return asJson({records:written});
     }
     return asJson({record:save({...body,...(options.method==='PUT'?{record_id:suffix}: {})})});
   }};
 const request=async (pathname,{method='GET',data}={})=>{
   const response=await worker.fetch(new Request('https://test.site'+pathname,{method,
     headers:{'oai-authenticated-user-id':owner,origin:'https://test.site'},...(data?{body:JSON.stringify(data)}:{})}),env);
   return response.json();
 };
 const mcp=async(name,args)=>{
   const response=await request('/mcp',{method:'POST',data:{jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}}});
   return response.result.structuredContent;
 };
 return {owner,env,core,extension,tables,request,mcp, files,loseBulk:kind=>{lostBulk=kind;}, counts:()=>({uploads,bulkWrites})};
}

const csvInput={request_id:'first-preview',files:['wechat','alipay'].map(platform=>({
   file_id:platform,file_name:platform+'.csv',download_url:'https://files.oaiusercontent.com/'+platform+'.csv'
 })),documents:['wechat','alipay'].map(platform=>({platform,source_account:platform+'-profile',scope:'private',...(platform==='wechat'?{payer_shares:[{member_id:'owner',bps:7000},{member_id:'another-member',bps:3000}]}:{})}))};

test('only verified reimbursement evidence commits automatically with the statement; weak groups are cross-client reviews',async t=>{
 const {mcp,files,request,loseBulk}=fixture(t);
 const account=await mcp('manage_finance_account',{request_id:'reimburse-account',account:{
   id:'private-bank',name:'测试本人银行',ownership:'private',institution:'测试银行',type:'bank'}});
 assert.equal(account.status,'completed',JSON.stringify(account));
 files['/reimburse.csv']=[
   '交易时间,交易类型,交易对方,商品,收/支,金额(元),支付方式,当前状态,交易单号,报销原交易号,本次报销金额,应报销金额,报销承担人,转账备注',
   '2026-10-20 08:00:00,商户消费,文具店,办公材料,支出,300.00,银行卡,支付成功,pay-one,,,,,',
   '2026-11-05 10:00:00,微信转账,李四,,收入,200.00,银行卡,转账成功,repay-one,pay-one,200.00,300.00,张三,代张三报销',
   '2026-11-10 08:00:00,商户消费,测试器材店,课设耗材,支出,80.00,银行卡,支付成功,pay-two,,,,,',
   '2026-11-11 10:00:00,微信转账,另一位,,收入,20.00,银行卡,转账成功,repay-two,,,,,测试器材店报销',
 ].join('\n');
 const input={request_id:'preview-reimbursements',files:[{file_id:'reimburse-csv',file_name:'reimburse.csv',
   download_url:'https://files.oaiusercontent.com/reimburse.csv'}],
   documents:[{platform:'wechat',source_account:'test-profile',account_id:'private-bank'}]};
 const view=await mcp('preview_finance_source_import',input);
 assert.equal(view.status,'completed',JSON.stringify(view));
 assert.equal(view.reimbursement.automatic_count,1,JSON.stringify(view.reimbursement));
 assert.equal(view.reimbursement.automatic[0].difference_minor,10000);
 assert.ok(view.reimbursement.review.some(r=>r.difference_minor===6000));
 assert.equal((await mcp('get_finance_reimbursement_reviews',{})).total,0);

 const put={request_id:'save-reimbursements',preview_id:view.preview_id,revision:view.revision};
 loseBulk('after');
 assert.equal((await mcp('commit_finance_source_import',put)).status,'unknown');
 assert.equal((await mcp('get_finance_reimbursements',{})).cases.length,0);
 assert.equal((await mcp('get_finance_reimbursement_reviews',{})).total,0);
 loseBulk(null);
 const proof=await mcp('resume_finance_write',{request_id:put.request_id});
 assert.equal(proof.commit_confirmed,true,JSON.stringify(proof));
 const linked=await mcp('get_finance_reimbursements',{});
 assert.equal(linked.cases.length,1);
 assert.equal(linked.cases[0].counterparty,'张三');
 assert.equal(linked.summary.receivable_minor,10000);
 const list=await request('/v1/finance/reimbursements/reviews');
 const candidate=list.items.find(r=>r.difference_minor===6000&&r.operations.length);
 assert.ok(candidate,JSON.stringify(list));
 const selection={id:candidate.id,expected_version:candidate.version};
 const suggestion=await mcp('review_finance_reimbursement_matches',{action:'suggest',request_id:'ar-suggest',
   items:[{...selection,reason:'报销备注含店名，可能先偿还其中一部分。'}]});
 assert.equal(suggestion.status,'completed',JSON.stringify(suggestion));
 assert.equal((await mcp('get_finance_reimbursements',{})).cases.length,1);
 const updated=(await mcp('get_finance_reimbursement_reviews',{})).items.find(r=>r.id===candidate.id);
 assert.equal(updated.version,2);
 assert.ok(updated.ai_reason);
 const old=await request('/v1/finance/reimbursements/reviews',{method:'POST',data:{
   action:'confirm',request_id:'ar-confirm-stale',items:[selection]}});
 assert.equal(old.code,'version_conflict');
 const decision={action:'confirm',request_id:'ar-confirm',items:[{...selection,expected_version:updated.version}]};
 const saved=await request('/v1/finance/reimbursements/reviews',{method:'POST',data:decision});
 assert.equal(saved.status,'completed',JSON.stringify(saved));
 assert.equal((await mcp('get_finance_reimbursements',{})).summary.receivable_minor,16000);
 assert.equal((await mcp('review_finance_reimbursement_matches',decision)).replayed,true);
 assert.equal((await mcp('get_finance_reimbursement_reviews',{status:'confirmed'})).total,1);
 let history;
 for(let n=0;n<5;n++){
   history=await mcp('review_finance_reimbursement_matches',{action:'scan_history',request_id:'ar-history'});
   if(history.status==='completed')break;
 }
 assert.equal(history.status,'completed',JSON.stringify(history));
 assert.equal(history.scanned_months,2);
 assert.equal(history.automatic_count,0);
});
test('owner previews two synthetic CSV uploads through the real parser, verifies a batch and reuses original evidence',async t=>{
 const {request,mcp,core,extension,tables,counts}=fixture(t);
 const input=csvInput;
 const view=await request('/v1/finance/source-imports/preview',{method:'POST',data:input});
 assert.equal(view.status,'completed',JSON.stringify(view));
 assert.equal(view.summary.new,2);
 assert.equal(view.goods[0].lines[0].unit_minor,2495);
 assert.match(view.coverage[0].record_url,/table=tblsourcedocuments&record=rec/);
 assert.equal((await mcp('get_finance_dashboard',{as_of:'2026-11-05'})).month.personal_expense_minor,null);
 const commit={request_id:'first-commit',preview_id:view.preview_id,revision:view.revision};
 const result=await mcp('commit_finance_source_import',commit);
 assert.equal(result.status,'completed',JSON.stringify(result));
 assert.equal(result.imported,2);
 const month=(await mcp('get_finance_dashboard',{as_of:'2026-11-05'})).month;
 assert.equal(month.personal_expense_minor,7190);
 assert.equal(month.known_self_expense_minor,3493);
 assert.equal((await request('/v1/finance/source-imports/requests/first-commit')).verified,true);
 const again=await mcp('preview_finance_source_import',{...input,request_id:'another-preview'});
 assert.equal(again.summary.duplicate,2);
 assert.equal(counts().uploads,2);
 assert.equal(tables.get(core.flows).length,2);
 assert.equal(tables.get(extension.consumable_lots).length,1);
});

test('mobile ChatGPT signed references and a trusted redirect reach the actual preview parser',async t=>{
 const {mcp,counts}=fixture(t);
 const file_id='file_00000000000000000000000000000012';
 const view=await mcp('preview_finance_source_import',{
   request_id:'mobile-signed-reference',
   files:[{file_id,file_name:'wechat.csv',download_url:`https://chatgpt.com/backend-api/estuary/content?id=${file_id}&sig=synthetic`}],
   documents:[{platform:'wechat',source_account:'wx-mobile',scope:'private'}],
 });
 assert.equal(view.status,'completed',JSON.stringify(view));
 assert.equal(view.summary.new,1);
 assert.equal(counts().uploads,1);
 const missing=await mcp('preview_finance_source_import',{
   request_id:'mobile-no-file-reference',files:[],documents:[],
 });
 assert.equal(missing.code,'attachment_reference_required');
 assert.equal(counts().uploads,1);
});

test('a later expired mobile attachment leaves the write channel available',async t=>{
 const {mcp,counts}=fixture(t);
 const request_id='mobile-expired-reference';
 const input={request_id,files:[
   {file_id:'first-valid',file_name:'wechat.csv',download_url:'https://files.oaiusercontent.com/wechat.csv'},
   {file_id:'file_expired',file_name:'alipay.csv',download_url:'https://chatgpt.com/backend-api/estuary/content?id=file_expired&sig=synthetic'},
 ],documents:[
   {platform:'wechat',source_account:'wx-mobile',scope:'private'},
   {platform:'alipay',source_account:'ali-mobile',scope:'private'},
 ]};
 const expired=await mcp('preview_finance_source_import',input);
 assert.equal(expired.status,'failed',JSON.stringify(expired));
 assert.equal(expired.code,'file_link_expired');
 assert.equal(expired.upload_url,'https://test.site/import');
 assert.equal(counts().uploads,0);
 assert.equal((await mcp('get_finance_write_status',{})).status,'idle');
 const refreshed=await mcp('preview_finance_source_import',{...input,files:[input.files[0],
   {...input.files[1],download_url:'https://files.oaiusercontent.com/alipay.csv'},
 ]});
 assert.equal(refreshed.status,'completed',JSON.stringify(refreshed));
 assert.equal(refreshed.summary.new,2);
 assert.equal(counts().uploads,2);
});

test('the owner mobile file picker previews actual bytes before confirmed commit and deduplicates reuploads',async t=>{
 const {owner,env,mcp,request,files,counts}=fixture(t);
 const origin='https://test.site',path='/v1/finance/source-imports/upload';
 const form=id=>{
   const body=new FormData();
   body.set('request_id',id);
   body.set('documents',JSON.stringify([{platform:'wechat',kind:'statement',source_account:'wx-mobile',scope:'private'}]));
   body.append('files',new Blob([files['/wechat.csv']],{type:'text/csv'}),'微信明细.csv');
   return body;
 };
 const post=(id,headers={})=>worker.fetch(new Request(origin+path,{
   method:'POST',headers:{'oai-authenticated-user-id':owner,origin,...headers},body:form(id),
 }),env);
 const denied=await post('mobile-denied-origin',{origin:'https://untrusted.test'});
 assert.equal(denied.status,403);
 assert.equal((await post('mobile-denied-user',{'oai-authenticated-user-id':'other-user'})).status,403);
 const unauthenticated=await worker.fetch(new Request(origin+path,{method:'POST',headers:{origin},body:form('mobile-missing-auth')}),env);
 assert.equal(unauthenticated.status,401);
 assert.equal(counts().uploads,0);
 const drafts='/v1/finance/source-imports/requests/';
 const noUpload=await request(drafts+'mobile-browser-not-sent?intent=preview');
 assert.equal(noUpload.status,'not_started',JSON.stringify(noUpload));
 const first=await post('mobile-browser-preview');
 assert.equal(first.status,200);
 const view=await first.json();
 assert.equal(view.status,'completed',JSON.stringify(view));
 assert.equal(view.summary.new,1);
 assert.equal(counts().uploads,1);
 const recovered=await request(drafts+'mobile-browser-preview?intent=preview');
 assert.equal(recovered.status,'completed',JSON.stringify(recovered));
 assert.equal(recovered.preview_id,view.preview_id);
 assert.equal(recovered.revision,view.revision);
 assert.equal(counts().uploads,1);
 assert.equal((await mcp('get_finance_dashboard',{as_of:'2026-11-05'})).month.personal_expense_minor,null);
 const options=await request('/api/finance/import/options');
 assert.equal(options.status,'completed');
 assert.deepEqual(options.sources.wechat,['wx-mobile']);
 const commit=await request('/v1/finance/source-imports/commit',{method:'POST',data:{
   request_id:'mobile-browser-commit',preview_id:view.preview_id,revision:view.revision,
 }});
 assert.equal(commit.status,'completed',JSON.stringify(commit));
 assert.equal(commit.imported,1);
 const repeat=await (await post('mobile-browser-again')).json();
 assert.equal(repeat.summary.duplicate,1);
 assert.equal(counts().uploads,1);
});

test('original v28 recovery finalizes a fully observed bulk write only once',async t=>{
 const f=fixture(t);
 const view=await f.mcp('preview_finance_source_import',csvInput);
 const args={request_id:'recover-statement',preview_id:view.preview_id,revision:view.revision};
 f.loseBulk('after');
 const lost=await f.mcp('commit_finance_source_import',args);
 assert.equal(lost.status,'unknown',JSON.stringify(lost));
 assert.equal(lost.phase,'statement_facts');
 assert.equal(f.tables.get(f.core.flows).length,2);
 const before=await f.mcp('get_finance_dashboard',{as_of:'2026-11-05'});
 assert.equal(before.month.personal_expense_minor,null);
 assert.equal((await f.mcp('get_finance_import_status',{request_id:args.request_id})).ready_to_finalize,true);
 const resumed=await f.mcp('resume_finance_write',{request_id:args.request_id});
 assert.equal(resumed.status,'succeeded',JSON.stringify(resumed));
 assert.equal(resumed.commit_confirmed,true);
 assert.equal(resumed.sync.status,'not_configured');
 assert.equal(f.counts().bulkWrites,1);
 assert.equal((await f.mcp('get_finance_dashboard',{as_of:'2026-11-05'})).month.personal_expense_minor,7190);
 const replay=await f.mcp('commit_finance_source_import',args);
 assert.equal(replay.status,'completed');
 assert.equal(f.counts().bulkWrites,1);
 const another=await f.mcp('commit_finance_source_import',{...args,request_id:'different-request'});
 assert.equal(another.code,'preview_already_claimed');
});

test('a negative read stays unresolved and recovery never reissues the missing bulk write',async t=>{
 const f=fixture(t);
 const view=await f.mcp('preview_finance_source_import',csvInput);
 const args={request_id:'unobserved-statement',preview_id:view.preview_id,revision:view.revision};
 f.loseBulk('before');
 assert.equal((await f.mcp('commit_finance_source_import',args)).status,'unknown');
 const resumed=await f.mcp('resume_finance_write',{request_id:args.request_id});
 assert.equal(resumed.status,'unknown',JSON.stringify(resumed));
 assert.equal(resumed.code,'recovery_evidence_required');
 assert.equal(f.counts().bulkWrites,1);
 assert.equal(f.tables.get(f.core.flows).length,0);
});

test('one approval posts split cash once, archives L2, keeps L3 pending and traces a partial refund',async t=>{
 const f=fixture(t);
 for (const id of ['funding-a','funding-b']) {
   const result=await f.mcp('manage_finance_account',{request_id:'add-'+id,account:{id,ownership:'private'}});
   assert.equal(result.status,'completed',JSON.stringify(result));
 }
 const transaction=(transaction_id,order_id,amount_minor,extra={})=>({
   transaction_id,order_id,amount_minor,type:'expense',occurred_at:'2026-11-03T10:00:00+08:00',
   merchant:'合成商家',description:'支付完成',...extra,
 });
 const receipt={kind:'transactions',platform:'wechat',source_account:'synthetic-wx',scope:'private',rows:[
   transaction('pay-l2','order-l2',30000,{funding_legs:[{account_id:'funding-a',amount_minor:10000},{account_id:'funding-b',amount_minor:20000}]}),
   transaction('pay-l3','order-l3',60000,{account_id:'funding-a'}),
   {type:'refund',refund_id:'refund-l2',original_transaction_id:'pay-l2',amount_minor:5000,occurred_at:'2026-11-04T09:00:00+08:00'},
 ]};
 const order={kind:'order',platform:'merchant',source_account:'synthetic-shop',rows:[
   {order_id:'order-l2',amount_minor:30000,lines:[{name:'合成耳机',quantity:1,kind:'durable',expected_life_months:12,
     reasonable_resale:false,ownership_confirmed:true}]},
   {order_id:'order-l3',amount_minor:60000,lines:[{name:'合成相机',quantity:1,kind:'durable',reasonable_resale:true}]},
 ]};
 const docs=[receipt,order];
 const files=docs.map(({kind})=>({file_id:kind,file_name:kind+'.png',download_url:'https://files.oaiusercontent.com/'+kind+'.png'}));
 const view=await f.mcp('preview_finance_source_import',{request_id:'preview-goods',files,documents:docs});
 assert.equal(view.status,'completed',JSON.stringify(view));
 assert.deepEqual(view.goods.map(row=>row.lines[0].grade),['L2','L3']);
 assert.deepEqual(await getAutomaticItems(f.env,f.owner),[]);
 const result=await f.mcp('confirm_finance_matches',{request_id:'commit-goods',preview_id:view.preview_id,revision:view.revision,decisions:[]});
 assert.equal(result.status,'completed',JSON.stringify(result));
 assert.equal(result.auto_items,1);
 const coreFacts=f.tables.get(f.core.flows).map(row=>JSON.parse(row.fields.正文).data);
 assert.equal(coreFacts.filter(row=>row.kind==='expense').length,4);
 assert.equal(coreFacts.filter(row=>row.statement_cash_only).length,2);
 const economic=coreFacts.find(row=>row.statement_scope==='private' && row.account_id===null && row.kind==='expense');
 assert.equal(economic.products[0].name,'合成耳机');
 assert.equal(economic.products[0].amount_minor,30000);
 assert.equal(economic.products[0].source_kind,'order');
 const dashboard=await f.mcp('get_finance_dashboard',{as_of:'2026-11-05'});
 assert.equal(dashboard.month.personal_expense_minor,90000);
 assert.equal(dashboard.month.refund_minor,5000);
 assert.equal(dashboard.month.net_expense_minor,85000);
 assert.equal(dashboard.projection_rows.filter(row=>row.table==='activities'&&row.fields.纳入统计==='是').length,3);
 const automatic=await getAutomaticItems(f.env,f.owner);
 assert.equal(automatic.length,1);
 assert.equal(automatic[0].name,'合成耳机');
 assert.equal(automatic[0].price,'300.00');
 assert.match(automatic[0].purchase_source.record_url,/table=tblsourcedocuments&record=rec/);
 const candidates=await f.mcp('get_finance_item_candidates',{});
 assert.equal(candidates.total,1);
 assert.equal(candidates.records[0].grade,'L3');
 const life=async (_name,{module})=>({status:'completed',records:module==='items'?automatic:[]});
 const costs=await dispatchStatement('get_finance_item_costs',{as_of:'2026-11-05'},f.env,f.owner,callFinanceTool,life);
 assert.equal(costs.status,'completed',JSON.stringify(costs));
 assert.equal(costs.total,1);
 assert.equal(costs.records[0].cash.purchase_minor,30000);
 assert.equal(costs.records[0].cash.refund_minor,5000);
 assert.equal(costs.records[0].cash.net_cost_minor,25000);
});

test('later verified order lines take priority over the bill description without another expense',async t=>{
 const f=fixture(t);
 const first=await f.mcp('preview_finance_source_import',csvInput);
 const saved=await f.mcp('commit_finance_source_import',{request_id:'bill-before-order',preview_id:first.preview_id,revision:first.revision});
 assert.equal(saved.status,'completed',JSON.stringify(saved));
 const initialOrders=f.tables.get(f.extension.purchase_orders);
 assert.equal(initialOrders.length,1);
 const originalOrderKey=initialOrders[0].fields.记录键;
 const docs=[{kind:'order',platform:'merchant',source_account:'synthetic-shop',rows:[{
   order_id:'order-1',amount_minor:4990,lines:[{name:'合成官方补充粉剂',quantity:2,kind:'consumable',spec_quantity:500,spec_unit:'g'}]
 }]}];
 const view=await f.mcp('preview_finance_source_import',{request_id:'official-order-only',
   files:[{file_id:'official-order',file_name:'official.png',download_url:'https://files.oaiusercontent.com/official.png'}],documents:docs});
 assert.equal(view.status,'completed',JSON.stringify(view));
 assert.equal(view.goods[0].lines[0].name,'合成官方补充粉剂');
 assert.deepEqual(view.goods[0].supersedes_order_rows,[originalOrderKey]);
 const supplement=await f.mcp('commit_finance_source_import',{request_id:'supplement-order',preview_id:view.preview_id,revision:view.revision});
 assert.equal(supplement.status,'completed',JSON.stringify(supplement));
 assert.equal(supplement.imported,0);
 assert.equal(f.tables.get(f.core.flows).length,2);
 assert.equal((await f.mcp('get_finance_import_status',{request_id:'supplement-order'})).commit_confirmed,true);
});
