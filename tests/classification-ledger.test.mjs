import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readdirSync,readFileSync} from 'node:fs';
import {guardedCall,getWriteStatus} from '../src/guard.mjs';
import {abortClassificationWrite,callFinanceTool,recoverFinanceWrite,readFinanceWriteStatus} from '../src/service.mjs';
import {handleClassificationRequest,suggestFinanceClassification} from '../src/classification.mjs';
import worker from '../src/worker.mjs';

const owner='owner';
const ids={accounts:'tblAccounts',members:'tblMembers',snapshots:'tblSnapshots',flows:'tblFlows',reconciliations:'tblReconciliations',audit:'tblAudit'};
const ok=data=>Response.json({code:0,data});
const body=row=>JSON.parse(row.fields.正文);
const expense=(key,merchant='示例商家',extra={})=>({
  kind:'activity',type:'expense',record_key:key,account_id:'cash',amount:'12.34',date:'2026-11-18',merchant,...extra,
});
const item=(record_key,expected_version=1,extra={})=>({record_key,expected_version,category_id:'food.meals',...extra});
const undoArgs=(request_id,original_request_id,record_key,expected_version)=>(
  {request_id,original_request_id,items:[{record_key,expected_version}]}
);
async function fixture(t){
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const migrations=new URL('../drizzle/',import.meta.url);
  for(const file of readdirSync(migrations).filter(name=>name.endsWith('.sql')).sort()){
    db.exec(readFileSync(new URL(file,migrations),'utf8'));
  }
  const tables=Object.fromEntries(Object.keys(ids).map(key=>[key,[]]));
  const writes=[];
  let lose,failRules;
  const env={
    OWNER_ID:owner,FEISHU_APP_TOKEN:'appFinance',FEISHU_TABLE_IDS:JSON.stringify(ids),FEISHU_ACCESS_TOKEN:'test-secret',
    FEISHU_BASE_URL:'https://fixture.feishu.cn/base/sampleLedger',
    DB:{
      prepare(sql){return {bind(...args){return {
        first(){return db.prepare(sql).get(...args)??null;},
        all(){return {results:db.prepare(sql).all(...args)};},
        run(){
          const failure=/INSERT INTO finance_classification_preferences/i.test(sql)?failRules:null;
          if(failure==='before')throw Error('response lost');
          const changes=Number(db.prepare(sql).run(...args).changes);
          if(failure==='after')throw Error('response lost');
          return {meta:{changes}};
        },
      };}};},
      batch(statements){
        db.exec('BEGIN');
        try{
          const result=statements.map(statement=>statement.run());
          db.exec('COMMIT');
          return result;
        }catch(error){
          db.exec('ROLLBACK');
          throw error;
        }
      },
    },
    async FINANCE_FETCH(url,init={}){
      const u=new URL(url);
      if(u.hostname==='files.oaiusercontent.com')return new Response('receipt',{headers:{'content-type':'image/png'}});
      if(u.pathname.endsWith('/medias/upload_all'))return ok({file_token:'proof1'});
      const table=Object.keys(ids).find(key=>u.pathname.includes('/tables/'+ids[key]+'/'));
      assert.ok(table);
      const rows=tables[table];
      if(!init.method||init.method==='GET'){
        const filter=u.searchParams.get('filter');
        const key=filter?JSON.parse(filter.slice(filter.indexOf('=')+1)):null;
        return ok({items:key===null?rows:rows.filter(row=>row.fields.记录键===key),has_more:false});
      }
      const payload=JSON.parse(init.body);
      if(u.pathname.endsWith('/batch_create')){
        const added=[];
        for(const {fields} of payload.records){
          const value=JSON.parse(fields.正文);
          writes.push({table,fields,bulk:true});
          const stage=lose?.(table,value);
          if(stage==='before')throw Error('response lost');
          const row={record_id:'rec'+table+rows.length,fields};
          rows.push(row);
          added.push(row);
          if(stage==='after')throw Error('response lost');
        }
        return ok({records:added});
      }
      const {fields}=payload;
      writes.push({table,fields});
      const stage=lose?.(table,JSON.parse(fields.正文));
      if(stage==='before')throw Error('response lost');
      let row;
      if(init.method==='PUT'){
        row=rows.find(r=>r.record_id===u.pathname.split('/').at(-1));
        row.fields=fields;
      }else{
        row={record_id:'rec'+table+rows.length,fields};
        rows.push(row);
      }
      if(stage==='after')throw Error('response lost');
      return ok({record:row});
    },
  };
  env.FINANCE_VERIFY_BLOCKER=blocker=>readFinanceWriteStatus(env,owner,blocker.request_id);
  const call=(name,args)=>guardedCall(env,owner,name,args,guard=>callFinanceTool(name,args,{...env,FINANCE_WRITE_CONTEXT:guard},owner));
  const http=async(path,data,user=owner)=>{
    const request=new Request('https://workbench.test/v1/finance/classifications/'+path,
      data===undefined?{}:{method:'POST',body:JSON.stringify(data),headers:{'content-type':'application/json'}});
    const response=await handleClassificationRequest(request,{env,user,callFinance:call});
    assert.equal(response.headers.get('cache-control'),'private, no-store');
    return {http:response.status,...await response.json()};
  };
  const addAccount=async (id,ownership,owner_id)=>assert.equal((await call('manage_finance_account',
    {request_id:'account-'+id,account:{id,ownership,owner_id}})).status,'completed');
  await addAccount('cash','private',owner);
  const load=async(records,files=[])=>assert.equal((await call('import_finance_records',
    {request_id:'import-'+records[0].record_key,records,files})).status,'completed');
  const match=(merchant,extra={})=>suggestFinanceClassification(env,owner,{kind:'expense',merchant,...extra});
  return {env,db,tables,writes,call,http,load,addAccount,match,lose(fn){lose=fn;},failRules(mode){failRules=mode;}};
}

test('owner inbox is read-only and one batch keeps source, amount and receipts per flow',async t=>{
  const f=await fixture(t);
  await f.load([expense('a')],[{file_id:'proof',download_url:'https://files.oaiusercontent.com/receipt.png',file_name:'receipt.png'}]);
  await f.load([expense('b')]);
  await f.addAccount('joint','shared',owner);
  await f.load([expense('joint','示例商家',{account_id:'joint'})]);
  const initial=f.tables.flows.slice(0,2).map(body);
  const writeCount=f.writes.length;
  assert.equal((await f.http('inbox',undefined,'outsider')).http,403);
  assert.equal((await f.http('preferences',undefined,'outsider')).http,403);
  assert.equal((await f.http('inbox')).total,2);
  assert.equal((await f.http('inbox?limit=1')).next_cursor,'1');
  assert.equal(f.writes.length,writeCount);
  const args={request_id:'classify-two',items:[item('a'),item('b',1,{category_id:'home.cleaning',learn:'none'})]};
  const out=await f.http('apply',args);
  assert.equal(out.http,200);
  assert.deepEqual(out.items.map(row=>row.version),[2,2]);
  for(const [index,row] of f.tables.flows.slice(-2).entries()){
    const {classification,...unchanged}=body(row).data;
    assert.ok(classification.category_id);
    assert.deepEqual(unchanged,initial[index].data);
    assert.deepEqual(body(row).original,initial[index].original);
    assert.deepEqual(row.fields.附件,index===0?[{file_token:'proof1'}]:undefined);
  }
  const after=f.writes.length;
  assert.equal((await f.http('apply',args)).http,200);
  assert.equal(f.writes.length,after);
  assert.equal((await f.http('apply',{...args,items:[item('a',2)]})).code,'request_conflict');
  assert.equal((await f.http('inbox')).total,0);
  assert.equal((await f.http('apply',{request_id:'shared',items:[item('joint')]})).http,404);
  const dashboard=await f.call('get_finance_dashboard',{as_of:'2026-11-19'});
  const projected=dashboard.projection_rows.find(row=>row.record_key==='activity:a').fields;
  assert.equal(projected.流水版本,2);
  assert.equal(projected.分类编号,'food.meals');
  assert.equal(projected.分类状态,'已分类');
  assert.match(projected.原图状态,/已保存/);
  assert.match(projected.原图来源,/recflows0$/);
});

test('cross-channel stale version rejects all rows and undo restores only the original batch',async t=>{
  const f=await fixture(t);
  await f.load([expense('a'),expense('b')]);
  assert.equal((await f.http('apply',{request_id:'web',items:[item('a')]})).http,200);
  const before=f.writes.length;
  const conflict=await f.http('apply',{request_id:'feishu',items:[item('b'),item('a')]});
  assert.equal(conflict.http,409);
  assert.equal(conflict.conflicts[0].current.category_id,'food.meals');
  assert.equal(conflict.conflicts[0].current_version,2);
  assert.equal(f.writes.length,before);
  const undone=await f.http('undo',undoArgs('undo-web','web','a',2));
  assert.equal(undone.http,200);
  assert.equal(undone.items[0].version,3);
  assert.equal(undone.items[0].category_id,null);
  assert.equal((await f.http('inbox')).total,2);
  assert.equal((await f.http('undo',undoArgs('another-undo','web','a',3))).http,409);
  assert.equal((await f.http('apply',{request_id:'web2',items:[item('a',3)]})).http,200);
  assert.equal((await f.call('correct_finance_record',{request_id:'correction',table:'flows',record_key:'a',
    reason:'核实金额',replacement:expense('a','示例商家',{amount:'12.00'})})).status,'completed');
  assert.equal((await f.http('undo',undoArgs('undo-corrected','web2','a',4))).http,409);
});

test('all split amounts come from verified original lines and display exactly the original payment',async t=>{
  const f=await fixture(t);
  const products=[{name:'餐点',verified:true,amount_minor:1000},{name:'纸巾',verified:true,paid_minor:234}];
  await f.load([expense('a','商家',{products}),expense('b')]);
  const split=[{name:'餐点',amount_minor:1000,category_id:'food.meals'},{name:'纸巾',amount_minor:234,category_id:'home.cleaning'}];
  const apply=(request_id,record_key,products)=>f.http('apply',{request_id,items:[{record_key,expected_version:1,products}]});
  assert.equal((await apply('fabricated','b',split)).code,'unverified_allocation');
  assert.equal((await apply('unbalanced','a',[{...split[0],amount_minor:999},split[1]])).code,'unverified_allocation');
  assert.equal((await apply('valid','a',split)).http,200);
  const fields=(await f.call('get_finance_dashboard',{as_of:'2026-11-19'})).projection_rows.find(row=>row.record_key==='activity:a').fields;
  assert.equal(fields.金额分,1234);
  assert.equal(fields.分类,'按商品分类');
  assert.deepEqual(JSON.parse(fields.分类拆分).map(part=>[part.category_id,part.amount_minor]),
    [['food.meals',1000],['home.cleaning',234]]);
  const out=await f.match('同一个商家',{amount_minor:1234,products});
  assert.deepEqual(out.automatic.products.map(part=>part.category_id),['food.meals','home.cleaning']);
  assert.equal((await f.match('同一个商家',{amount_minor:1233,products})).automatic,null);
});

test('lost acknowledgement leaves all classification rows invisible until the original fenced commit resumes',async t=>{
  const f=await fixture(t);
  await f.load([expense('a'),expense('b')]);
  f.lose((table,row)=>table==='flows'&&row.record_key==='b'&&row.request_id==='recover-me'?'after':null);
  const args={request_id:'recover-me',items:[item('a'),item('b')]};
  const out=await f.http('apply',args);
  assert.equal(out.status,'unknown');
  assert.equal((await getWriteStatus(f.env,owner,'recover-me')).phase,'fact');
  assert.equal((await f.http('preferences',{action:'reconcile_learning',request_id:'recover-me'})).http,202);
  assert.equal((await f.http('inbox')).total,2);
  assert.equal((await f.http('preferences')).rules.length,0);
  f.lose(null);
  const recovered=await recoverFinanceWrite(f.env,owner,'recover-me');
  assert.equal(recovered.commit_confirmed,true);
  assert.equal((await f.http('apply',args)).http,200);
  assert.equal(f.tables.flows.length,4);
  assert.equal((await f.http('inbox')).total,0);
});

test('a partially saved classification remains hidden and the remote batch is never blindly reissued',async t=>{
  const f=await fixture(t);
  await f.load([expense('a'),expense('b')]);
  f.lose((table,row)=>table==='flows'&&row.record_key==='b'&&row.request_id==='partial'?'before':null);
  const args={request_id:'partial',items:[item('a'),item('b')]};
  assert.equal((await f.http('apply',args)).status,'unknown');
  const count=f.writes.length;
  f.lose(null);
  assert.equal((await recoverFinanceWrite(f.env,owner,'partial')).status,'unknown');
  assert.equal((await f.http('apply',args)).status,'unknown');
  assert.equal(f.writes.length,count);
  assert.equal((await f.http('inbox')).total,2);
});

test('learning write failure or lost acknowledgement may be checked with the original request',async t=>{
  const f=await fixture(t);
  const products=[{name:'手冲咖啡',verified:true}];
  await f.load([expense('a','小店',{products}),expense('b','另一商家',{purpose:'生日聚餐'})]);
  const args={request_id:'learn',items:[item('a')]};
  f.failRules('before');
  const first=await f.http('apply',args);
  assert.equal(first.http,200);
  assert.equal(first.learning.status,'pending');
  f.failRules('after');
  assert.equal((await f.http('apply',args)).learning.status,'pending');
  f.failRules(null);
  assert.equal((await f.http('preferences',{action:'reconcile_learning',request_id:'learn'})).learning.status,'completed');
  assert.equal((await f.http('apply',args)).learning.status,'completed');
  assert.equal((await f.http('preferences')).version,1);
  assert.equal((await f.match('别家',{products})).automatic.category_id,'food.meals');
  assert.equal((await f.match('小店',{description:'手冲咖啡'})).automatic,null);
  assert.equal((await f.match('小店',{products:[{name:'手冲咖啡'}]})).automatic,null);
  assert.equal((await f.match('小店',{products,classification:{source:'manual',category_id:'home.cleaning'}})).automatic,null);
  assert.equal((await f.http('undo',undoArgs('retract','learn','a',2))).http,200);
  assert.equal((await f.http('apply',args)).learning.status,'completed');
  assert.equal((await f.match('小店',{products})).automatic,null);
  const second={request_id:'late-learn',items:[item('b')]};
  f.failRules('before');
  assert.equal((await f.http('apply',second)).learning.status,'pending');
  f.failRules(null);
  assert.equal((await f.http('undo',undoArgs('undo-late','late-learn','b',2))).learning.status,'completed');
  assert.equal((await f.http('apply',second)).learning.status,'completed');
  assert.equal((await f.match('另一商家',{purpose:'生日聚餐'})).automatic,null);
});

test('merchant hints, exact purpose, fixed merchant, conflicts, opt-out and management have distinct behavior',async t=>{
  const f=await fixture(t);
  await f.load([expense('a'),expense('b'),expense('c'),expense('d'),expense('e','不记住')]);
  assert.equal((await f.http('apply',{request_id:'hint',items:[item('a',1,{purpose:'聚餐'})]})).http,200);
  assert.equal((await f.match('示例商家')).suggestion.source,'merchant_suggestion');
  assert.equal((await f.match('示例商家')).automatic,null);
  assert.equal((await f.match('示例商家',{purpose:'聚餐'})).automatic.category_id,'food.meals');
  assert.equal((await f.match('示例商家',{purpose:'缴费'})).automatic,null);
  assert.equal((await f.match('示例商家',{purpose:'未分类'})).automatic,null);
  assert.equal((await f.http('apply',{request_id:'hint-conflict',items:[item('b',1,{category_id:'home.cleaning'})]})).http,200);
  assert.equal((await f.match('示例商家')).suggestion,null);
  assert.equal((await f.http('apply',{request_id:'pin',items:[item('c',1,{category_id:'home.household',learn:'fixed_merchant'})]})).http,200);
  assert.equal((await f.match('示例商家')).automatic.category_id,'home.household');
  assert.equal((await f.match('示例商家',{purpose:'聚餐'})).automatic.category_id,'food.meals');
  const prefs=await f.http('preferences');
  const fixed=prefs.rules.find(rule=>rule.mode==='fixed_merchant');
  assert.ok(fixed);
  const update={request_id:'disable',expected_version:prefs.version,action:'update_rule',rule_id:fixed.id,enabled:false};
  assert.equal((await f.http('preferences',update)).http,200);
  assert.equal((await f.http('preferences',update)).replayed,true);
  assert.equal((await f.http('preferences',{...update,request_id:'stale'})).http,409);
  assert.equal((await f.match('示例商家')).automatic,null);
  const after=await f.http('preferences');
  const hint=after.rules.find(rule=>rule.mode==='suggest'&&rule.state==='conflict');
  assert.equal((await f.http('preferences',{request_id:'fix-hint',expected_version:after.version,
    action:'update_rule',rule_id:hint.id,enabled:true,category_id:'home.cleaning'})).http,200);
  assert.equal((await f.match('示例商家')).suggestion.category_id,'home.cleaning');
  assert.equal((await f.http('apply',{request_id:'opt-out',items:[item('e',1,{learn:'none'})]})).learning.status,'not_requested');
  assert.equal((await f.match('不记住')).suggestion,null);
});

test('legacy names map to two levels and owner custom leaves can be selected',async t=>{
  const f=await fixture(t);
  await f.load([expense('legacy','样例',{category:'数码电器 → 耳机'}),expense('pending','样例',{category:'待分类'})]);
  const inbox=await f.http('inbox?include_classified=1');
  assert.equal(inbox.rows.find(row=>row.record_key==='legacy').current.category_id,'electronics.headphones');
  assert.equal((await f.http('inbox')).total,1);
  const args={request_id:'new-leaf',expected_version:0,action:'save_category',category:{id:'custom.tools',name:'工具耗材',parent_id:'home'}};
  assert.equal((await f.http('preferences',args)).http,200);
  assert.equal((await f.http('preferences',{...args,category:{...args.category,name:'其它'}})).code,'request_conflict');
  assert.equal((await f.http('apply',{request_id:'parent-invalid',items:[item('pending',1,{category_id:'home'})]})).code,'invalid_category');
  const saved=await f.http('apply',{request_id:'custom-apply',items:[item('pending',1,{category_id:'custom.tools',learn:'none'})]});
  assert.deepEqual(saved.items[0].current.category_path,['生活用品','工具耗材']);
});

test('identical product names need stable line identifiers and conflicting evidence never learns a guess',async t=>{
  const f=await fixture(t);
  const products=[
    {name:'商品A',line_id:'1',amount_minor:617,verified:true,variant:'大号'},
    {name:'商品A',line_id:'2',amount_minor:617,verified:true,variant:'大号'},
  ];
  await f.load([expense('duplicate','样例',{products}),expense('incomplete','样例',{products:[
    {...products[0],amount_minor:1234},{...products[1],verified:false},
  ]})]);
  const make=(record_key,request_id,products)=>({request_id,items:[{record_key,expected_version:1,products}]});
  const duplicate=[
    {name:'商品A',amount_minor:617,category_id:'food.meals'},
    {name:'商品A',amount_minor:617,category_id:'home.cleaning'},
  ];
  assert.equal((await f.http('apply',make('duplicate','ambiguous',duplicate))).code,'unverified_allocation');
  assert.equal((await f.http('apply',make('incomplete','omit-unverified',[{...duplicate[0],amount_minor:1234}]))).code,'unverified_allocation');
  assert.equal((await f.http('apply',make('duplicate','same-sku',
    duplicate.map((line,index)=>({...line,line_id:products[index].line_id}))))).http,200);
  assert.equal((await f.http('preferences')).rules.find(rule=>rule.product==='商品A').state,'conflict');
  assert.equal((await f.match('样例',{products:[products[0]]})).automatic,null);
});

test('concurrent frontends serialize under the owner fence and a later void reports a version conflict',async t=>{
  const f=await fixture(t);
  await f.load([expense('a')]);
  const results=await Promise.all(['left','right'].map(request_id=>f.http('apply',{request_id,items:[item('a')]})));
  assert.deepEqual(results.map(result=>result.http).sort((a,b)=>a-b),[200,409]);
  assert.equal(f.tables.flows.length,2);
  assert.equal((await f.call('correct_finance_record',{request_id:'void',table:'flows',record_key:'a',
    reason:'核实为无效记录',void:true})).status,'completed');
  const conflict=await f.http('apply',{request_id:'stale-after-void',items:[item('a',2)]});
  assert.equal(conflict.http,409);
  assert.deepEqual(conflict.conflicts[0],{record_key:'a',expected_version:2,current_version:3,current:null});
});

test('wired browser and MCP endpoints share the canonical classification versions',async t=>{
  const f=await fixture(t);
  await f.load([expense('a')]);
  const headers={'oai-authenticated-user-id':owner,'content-type':'application/json',origin:'https://workbench.test'};
  const fetchWorker=(path,data)=>worker.fetch(new Request('https://workbench.test'+path,
    {headers,...(data===undefined?{}:{method:'POST',body:JSON.stringify(data)})}),f.env);
  const mcp=async(name,args)=>{
    const response=await fetchWorker('/mcp',{jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}});
    return (await response.json()).result.structuredContent;
  };
  assert.equal((await mcp('get_finance_classification_tasks',{})).rows[0].version,1);
  const web=await fetchWorker('/v1/finance/classifications/apply',{request_id:'wired-web',items:[item('a')]});
  assert.equal(web.status,200);
  assert.equal((await web.json()).items[0].version,2);
  const generation=()=>f.env.DB.prepare("SELECT generation FROM finance_workbench_groups WHERE user_id=? AND cache_group='finance'").bind(owner).first().generation;
  assert.equal(generation(),1);
  const stale=await mcp('classify_finance_entries',{request_id:'wired-mcp',items:[item('a')]});
  assert.equal(stale.code,'version_conflict');
  assert.equal(stale.conflicts[0].current.category_id,'food.meals');
  const undone=await mcp('undo_finance_classifications',undoArgs('wired-undo','wired-web','a',2));
  assert.equal(undone.items[0].version,3);
  assert.equal(generation(),2);
  assert.equal((await (await fetchWorker('/v1/finance/classifications/inbox')).json()).rows[0].version,3);
});

test('transaction detail keeps ledger provenance and a custom leaf is learned from verified products',async t=>{
  const f=await fixture(t);
  f.env.FEISHU_BASE_URL='https://my.feishu.cn/base/demo?table=tblOther';
  const products=[{name:'钢笔墨囊',line_id:'ink',amount_minor:1234,verified:true,quantity:2,unit:'盒',specification:'黑色'}];
  await f.load([expense('detail','文具店',{description:'账单原文',note:'购买的补充备注',occurred_at:'2026-11-18T01:15:24Z',
    payment_method:'余额',products})]);
  const {rows:[row]}=await f.http('inbox');
  assert.deepEqual(row.details,{occurred_at:'2026-11-18T01:15:24Z',description:'账单原文',note:'购买的补充备注',
    account:null,payment_method:'余额'});
  assert.match(row.source.url,/^https:\/\/my\.feishu\.cn\/base\/demo\?table=tblFlows&record=recflows/);
  assert.deepEqual(row.products[0],{line_id:'ink',name:'钢笔墨囊',amount_minor:1234,verified:true,quantity:2,unit:'盒',variant:'黑色'});
  const category={id:'custom.pen-ink',name:'钢笔耗材',parent_id:'home'};
  const added=await f.http('preferences',{request_id:'category-new',action:'save_category',expected_version:0,category});
  assert.equal(added.http,200);
  assert.equal((await f.match('另一文具店',{amount_minor:1234,products})).automatic,null);
  const result=await f.http('apply',{request_id:'category-use',items:[item('detail',1,{category_id:category.id})]});
  assert.deepEqual(result.learning,{status:'completed',version:2});
  assert.equal((await f.match('另一文具店',{amount_minor:1234,products})).automatic.category_id,category.id);
});

test('serial interruption at 10 of 31 recovers the original hash-matched tail and exactly one commit',async t=>{
  const f=await fixture(t);
  const keys=Array.from({length:31},(_,i)=>'oct'+String(i+1).padStart(2,'0'));
  await f.load(keys.map(key=>expense(key)));
  const request_id='oct-recovery-31', args={request_id,items:keys.map(key=>item(key,1,{learn:'none'}))};
  const initial=await f.http('apply',args);
  assert.equal(initial.http,202);
  assert.deepEqual(initial.progress,{completed:0,total:31});
  const audit=f.tables.audit.find(row=>body(row).request_id===request_id);
  const legacy=body(audit);
  delete legacy.classification_continuation;
  audit.fields.正文=JSON.stringify(legacy);
  const stage=f.db.prepare('SELECT envelope_json FROM finance_classification_continuations WHERE request_id=? ORDER BY ordinal').all(request_id)
    .map(row=>JSON.parse(row.envelope_json));
  for(const entry of stage.slice(0,10)){
    f.tables.flows.push({record_id:'recflows'+f.tables.flows.length,fields:{
      记录键:entry.storage_key,状态:'active',正文:JSON.stringify(entry.envelope),金额分:entry.envelope.data.amount_minor
    }});
  }
  f.db.prepare('DELETE FROM finance_classification_continuations WHERE request_id=?').run(request_id);
  const {storage_key,body_hash}=stage[9];
  const checkpoint=JSON.stringify({state:'sent',scope:{tool:'apply_finance_classifications',request_id},
    evidence:{method:'POST',table:'flows',storage_key,body_hash}});
  f.db.prepare("UPDATE finance_write_guards SET phase='fact',status='running',lease_until=0,checkpoint_json=? WHERE request_id=?").run(checkpoint,request_id);
  assert.equal((await f.http('inbox')).total,31);
  assert.deepEqual((await f.call('get_finance_import_status',{request_id})).progress,{completed:10,total:31});
  f.lose((table,row)=>table==='flows'&&row.record_key==='oct20'&&row.request_id===request_id?'after':null);
  assert.equal((await recoverFinanceWrite(f.env,owner,request_id)).status,'unknown');
  f.lose(null);
  const contention=await Promise.all([recoverFinanceWrite(f.env,owner,request_id),recoverFinanceWrite(f.env,owner,request_id)]);
  assert.equal(contention.filter(row=>row.progress?.completed===30&&row.status==='in_progress').length,1);
  assert.equal((await f.http('inbox')).total,31);
  assert.equal((await recoverFinanceWrite(f.env,owner,request_id)).progress.completed,31);
  f.lose((table,row)=>table==='audit'&&row.request_id===request_id&&row.status==='completed'?'after':null);
  assert.equal((await recoverFinanceWrite(f.env,owner,request_id)).status,'unknown');
  f.lose(null);
  const final=await recoverFinanceWrite(f.env,owner,request_id);
  assert.equal(final.commit_confirmed,true);
  assert.equal((await getWriteStatus(f.env,owner)).status,'idle');
  const inserted=f.tables.flows.filter(row=>body(row).request_id===request_id);
  assert.equal(inserted.length,31);
  assert.equal(new Set(inserted.map(row=>row.fields.记录键)).size,31);
  assert.equal(f.writes.filter(row=>row.bulk).length,21);
  assert.equal(f.writes.filter(row=>row.table==='audit'&&JSON.parse(row.fields.正文).request_id===request_id&&
    JSON.parse(row.fields.正文).status==='completed').length,1);
  assert.equal((await f.http('inbox')).total,0);
  assert.equal((await f.http('preferences',{action:'reconcile_learning',request_id})).learning.status,'not_requested');
});

test('new chunks retain the plan during pauses and an uncertain partial can be closed with an audit',async t=>{
  const f=await fixture(t);
  const keys=Array.from({length:13},(_,i)=>'batch'+i);
  await f.load(keys.map(key=>expense(key)));
  const request_id='segmented', args={request_id,items:keys.map(key=>item(key))};
  assert.equal((await f.http('apply',args)).status,'in_progress');
  assert.equal((await getWriteStatus(f.env,owner)).status,'in_progress');
  assert.equal((await f.http('apply',{request_id:'unrelated',items:[item(keys[0])]})).state,'not_started');
  assert.equal((await recoverFinanceWrite(f.env,owner,request_id)).progress.completed,10);
  f.lose((table,row)=>table==='flows'&&row.record_key===keys[11]&&row.request_id===request_id?'before':null);
  assert.equal((await recoverFinanceWrite(f.env,owner,request_id)).status,'unknown');
  f.lose(null);
  const writeCount=f.writes.length;
  assert.equal((await recoverFinanceWrite(f.env,owner,request_id)).status,'unknown');
  assert.equal(f.writes.length,writeCount);
  assert.equal((await f.http('inbox')).total,13);
  assert.equal((await abortClassificationWrite(f.env,owner,request_id)).status,'aborted');
  assert.equal((await f.call('get_finance_import_status',{request_id})).status,'aborted');
  assert.equal((await getWriteStatus(f.env,owner)).status,'idle');
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM finance_classification_continuations').get().n,0);
  assert.equal(f.tables.flows.filter(row=>body(row).request_id===request_id).length,11);
  assert.equal((await f.http('preferences')).rules.length,0);
  assert.equal((await f.http('apply',{request_id:'after-abort',items:[item(keys[0],1,{learn:'none'})]})).status,'completed');
  assert.equal((await f.http('inbox')).total,12);
});

test('new staged plans finish without a repeated POST and then apply original learning',async t=>{
  const f=await fixture(t);
  const keys=Array.from({length:11},(_,i)=>'full'+i);
  await f.load(keys.map(key=>expense(key,'学习示例商户',{purpose:'家庭聚餐'})));
  const request_id='finish-staged', args={request_id,items:keys.map(key=>item(key))};
  assert.equal((await f.http('apply',args)).status,'in_progress');
  assert.equal((await recoverFinanceWrite(f.env,owner,request_id)).progress.completed,10);
  assert.equal((await recoverFinanceWrite(f.env,owner,request_id)).progress.completed,11);
  assert.equal((await f.http('inbox')).total,11);
  const result=await recoverFinanceWrite(f.env,owner,request_id);
  assert.equal(result.commit_confirmed,true);
  assert.equal((await f.http('inbox')).total,0);
  assert.equal((await f.http('preferences',{action:'reconcile_learning',request_id})).learning.status,'completed');
  assert.equal((await f.match('学习示例商户',{purpose:'家庭聚餐'})).automatic.category_id,'food.meals');
  assert.equal(f.writes.filter(row=>row.bulk).length,11);
});

test('reimbursements share guarded web and MCP writes, keep cash facts and recover an audit receipt',async t=>{
  const f=await fixture(t);
  await f.load([
    expense('advance','示例商户',{amount:'300.00',date:'2026-10-30',purpose:'代买说明'}),
    {...expense('paid-back','张三',{amount:'200.00',date:'2026-11-02'}),type:'income'}
  ]);
  const before=f.tables.flows.map(row=>JSON.stringify(row.fields));
  const learned=await f.http('apply',{request_id:'prior-personal-choice',items:[item('advance')]});
  assert.equal(learned.learning.status,'completed');
  assert.ok((await f.http('preferences')).rules.length);
  const origin='https://workbench.test';
  const pending=[];
  async function web(path,content,actor=owner,requestOrigin=origin){
    const init={headers:{'oai-authenticated-user-id':actor}};
    if(content!==undefined)Object.assign(init,{method:'POST',body:JSON.stringify(content),
      headers:{...init.headers,origin:requestOrigin,'content-type':'application/json'}});
    const response=await worker.fetch(new Request(origin+path,init),f.env,{waitUntil:task=>pending.push(task)});
    return {http:response.status,...await response.json()};
  }
  const path='/v1/finance/reimbursements';
  assert.equal((await web(path,undefined,'outsider')).http,403);
  assert.equal((await web(path,{},owner,'https://other.test')).http,403);
  const empty=await web(path);
  assert.equal(empty.summary.open_count,0);
  const case_id='ffbe8939-d81c-4c07-a99f-0b2b78f8fe81';
  const request_id='reimburse-recover-example';
  const args={request_id,operations:[{case_id,expected_version:0,counterparty:'张三',title:'代买示例',
    links:[{record_key:'advance',expected_version:2,role:'purchase',amount_minor:30000},
      {record_key:'paid-back',expected_version:1,role:'received',amount_minor:20000}]}]};
  f.lose((table,row)=>table==='audit'&&row.request_id===request_id&&row.status==='pending'?'after':null);
  const started=await web(path,args);
  assert.equal(started.status,'unknown');
  assert.equal((await web(path)).summary.open_count,0);
  f.lose(null);
  const result=await web(path+'/resume',{request_id});
  assert.equal(result.status,'completed');
  assert.equal(result.commit_confirmed,true);
  const saved=await web(path);
  assert.deepEqual(saved.summary,{receivable_minor:10000,payable_minor:0,open_count:1});
  assert.equal(saved.cases[0].version,1);
  assert.equal(saved.cases[0].balance_minor,10000);
  assert.equal((await web(path+'?as_of=2026-10-31')).summary.receivable_minor,30000);
  assert.equal((await f.http('preferences')).rules.length,0);
  assert.deepEqual(f.tables.flows.slice(0,2).map(row=>JSON.stringify(row.fields)),before);
  assert.equal(f.tables.flows.length,3);
  const blocked=await f.call('correct_finance_record',{request_id:'cant-change-linked',record_key:'advance',
    table:'flows',void:true,reason:'演示关联保护'});
  assert.equal(blocked.code,'version_conflict');
  const getTool=await web('/mcp',{jsonrpc:'2.0',id:3,method:'tools/call',params:{name:'get_finance_reimbursements',arguments:{}}});
  assert.match(JSON.stringify(getTool),/receivable_minor/);
  await Promise.allSettled(pending);
});
