import test from 'node:test';
import assert from 'node:assert/strict';
import { buildDashboard } from '../src/display.mjs';
import {validateDisplayBindings,syncDisplayProjection} from '../src/display-sync.mjs';
const links={baseUrl:'https://fixture.feishu.cn/base/sampleLedger',tableIds:{snapshots:'tblSampleSnapshots',flows:'tblSampleFlows'}};
const empty=()=>Object.fromEntries(['accounts','members','snapshots','flows','reconciliations'].map(k=>[k,[]]));
test('image evidence reflects verified source batches without changing confirmed amounts or facts',()=>{
 const active=empty();active.accounts=[{data:{id:'cash',ownership:'private',owner_id:'me'}}];
 active.snapshots=[{request_id:'baseline',record_key:'s',_record_id:'recSnapshot',data:{account_id:'cash',as_of:'2026-11-15',balance_minor:10000}}];
 active.flows=[{request_id:'historical-no-image',record_key:'f',_record_id:'recFlow',data:{id:'f',account_id:'cash',date:'2026-11-15',kind:'expense',mode:'detail',amount_minor:1234}}];
 const state={active,batches:[{request_id:'baseline',uploads_complete:true,attachments:[{file_token:'img1'},{file_token:'img2'}]},{request_id:'historical-no-image',uploads_complete:true,attachments:[]}],pending:[]},before=JSON.stringify(state);
 const d=buildDashboard(state,'me','2026-11-15',links);assert.equal(d.month.personal_expense_minor,1234);assert.equal(d.total_minor,10000);
 const asset=d.projection_rows.find(r=>r.table==='assets'),flow=d.projection_rows.find(r=>r.table==='activities'),month=d.projection_rows.find(r=>r.table==='months');
 assert.equal(asset.fields.原图状态,'已保存（批次2图）');assert.equal(flow.fields.原图状态,'待补原图');assert.match(flow.fields.原图来源,/table=tblSampleFlows&record=recFlow/);assert.match(month.fields.资料完整度,/部分历史收支未保存原图/);assert.equal(JSON.stringify(state),before);
 state.pending=['baseline'];assert.equal(buildDashboard(state,'me','2026-11-15').projection_rows.find(r=>r.table==='assets').fields.原图状态,'待补原图');
});
test('card_last4 and readable balance scope retain source date basis without changing balances',()=>{
 const active=empty();active.accounts=[{data:{id:'bank',name:'银行卡',ownership:'private',owner_id:'me',card_last4:'1024',balance_scope:'available_balance'}},{data:{id:'wallet',ownership:'private',owner_id:'me',card_last4:'2048',scope:'displayed_wallet_change'}},{data:{id:'unknown',ownership:'private',owner_id:'me'}}];
 active.snapshots=active.accounts.map((a,i)=>({record_key:`s${i}`,original:i===0?{date_basis:'按首次上传日登记，截图无完整日期'}:{},data:{account_id:a.data.id,as_of:'2026-11-15',balance_minor:100+i}}));
 const state={active,batches:[],pending:[]},before=JSON.stringify(state),d=buildDashboard(state,'me','2026-11-15'),rows=d.projection_rows.filter(r=>r.table==='assets');
 assert.equal(rows[0].fields.账户尾号,'1024');assert.equal(rows[1].fields.账户尾号,'2048');assert.equal(rows[0].fields.余额范围,'可用余额（不代表账户全部资产）');assert.equal(rows[1].fields.余额范围,'截图展示的微信零钱余额');assert.equal(rows[2].fields.余额范围,'截图展示值，详见账户备注');assert.match(rows[0].fields.账户备注,/日期依据：按首次上传日登记/);assert.match(rows[2].fields.账户备注,/日期依据：待补/);assert.equal(d.total_minor,303);assert.equal(JSON.stringify(state),before);
});
test('asset metadata and names follow snapshot shares without altering financial history',()=>{
 const active=empty();active.accounts=[{data:{id:'joint',name:'共同储备金',ownership:'shared',kind:'cash_management',currency:'CNY',institution:'支付宝',note:'共同储备'}}];
 active.members=[{data:{account_id:'joint',effective_from:'2026-10-01',members:[{member_id:'me',bps:5000},{member_id:'sample-member',bps:5000}]}},{data:{account_id:'joint',effective_from:'2026-11-01',members:[{member_id:'me',bps:6000},{member_id:'sample-member',bps:4000}]}}];
 active.snapshots=[{record_key:'old',_record_id:'recOld',data:{account_id:'joint',as_of:'2026-10-15',balance_minor:12341}},{record_key:'new',_record_id:'recNew',data:{account_id:'joint',as_of:'2026-11-15',balance_minor:12341}}];
 const state={active,batches:[{tool:'manage_finance_member',result:{member_id:'sample-member',display_name:'共同成员'}}],pending:[]},before=JSON.stringify(state),d=buildDashboard(state,'me','2026-11-15',links);
 const assets=d.projection_rows.filter(r=>r.table==='assets');assert.equal(assets[0].fields.份额说明,'本人50%、共同成员50%');assert.equal(assets[1].fields.份额说明,'本人60%、共同成员40%');
 assert.equal(assets[0].fields.本人应占分,6171);assert.equal(assets[1].fields.本人应占分,7405);assert.equal(assets[0].fields.账户类型,'现金管理');assert.equal(assets[0].fields.机构,'支付宝');assert.equal(assets[0].fields.账户尾号,'待补');assert.match(assets[0].fields.原图来源,/table=tblSampleSnapshots&record=recOld/);assert.equal(assets[0].fields.原始记录编号,'recOld');
 const profiles=d.projection_rows.filter(r=>r.table==='profiles');assert.equal(profiles.find(r=>r.fields.成员名称==='本人').fields.当前份额说明,'共同储备金：60%');assert.equal(JSON.stringify(state),before);
});
test('null balance stays absent in chart; inactive account flows excluded',()=>{
 const active=empty();active.accounts=[{data:{id:'a',ownership:'private',owner_id:'me'}},{void:true,data:{id:'gone',ownership:'private',owner_id:'me'}}];
 active.snapshots=[{record_key:'s',data:{account_id:'a',as_of:'2026-11-15',balance_minor:null}}];
 active.flows=[{data:{account_id:'gone',kind:'expense',date:'2026-11-15',amount_minor:999,mode:'detail'}}];
 const d=buildDashboard({active,batches:[],pending:[]},'me','2026-11-15');assert.equal(d.total_minor,null);assert.equal(d.month.personal_expense_minor,null);assert.equal(d.projection_rows.find(r=>r.table==='assets').fields['金额（元）'],undefined);
});
test('daily totals occur once and summary is not spread over days',()=>{
 const active=empty();active.accounts=[{data:{id:'a',ownership:'private',owner_id:'me'}}];
 active.flows=[1,2].map((n)=>({record_key:`f${n}`,data:{id:`f${n}`,account_id:'a',kind:'expense',date:'2026-11-15',amount_minor:n*100,mode:'detail'}}));
 const d=buildDashboard({active,batches:[],pending:[]},'me','2026-11-15'),rows=d.projection_rows.filter(r=>r.table==='activities');
 assert.equal(d.month.personal_expense_minor,300);assert.equal(rows.filter(r=>r.fields['累计消费（元）']!==undefined).length,1);assert.equal(rows[0].fields['累计消费（元）'],3);assert.equal(rows[0].fields.本月标记,'是');
});
test('display bindings reject canonical aliases and sync never retries uncertain write',async()=>{
 assert.throws(()=>validateDisplayBindings({profiles:'tblA',assets:'tblB',activities:'tblC',months:'tblD',reviews:'tblE'},{accounts:'tblA'}));
 let calls=0;const adapter={listRecords:async()=>[],batchDisplayRecords:async()=>{calls++;throw Error('lost')}};
 const out=await syncDisplayProjection({adapter,owner_id:'me',request_id:'sync1',rows:[{table:'assets',record_key:'a',fields:{记录键:'a'}}]});assert.equal(out.status,'unknown');assert.equal(calls,1);
});
test('empty dashboard preserves unknown spend and returns five projection sets',()=>{
 const active=Object.fromEntries(['accounts','members','snapshots','flows','reconciliations'].map(k=>[k,[]]));
 const d=buildDashboard({active,batches:[],pending:[]},'me','2026-11-15');
 assert.equal(d.month.personal_expense_minor,null);
 assert.equal(d.projection_rows.filter(r=>r.table==='months').length,1);
});
test('resolved review is closed without removing source batch',()=>{
 const active=Object.fromEntries(['accounts','members','snapshots','flows','reconciliations'].map(k=>[k,[]]));
 const batches=[{request_id:'r',review_records:[{amount:'blur'}]},{tool:'resolve_finance_review',result:{review_id:'review:r:0',resolution:'已核实'}}];
 const d=buildDashboard({active,batches,pending:[]},'me','2026-11-15');
 assert.equal(d.review_count,0);assert.equal(d.reviews[0].status,'closed');
});
