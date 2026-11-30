import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { guardedCall, getWriteStatus } from '../src/guard.mjs';

const service = await import('../src/service.mjs').catch(e => {
  if (e.code === 'ERR_MODULE_NOT_FOUND') return {};
  throw e;
});
const ids = { accounts:'tblAccounts', members:'tblMembers', snapshots:'tblSnapshots', flows:'tblFlows', reconciliations:'tblReconciliations', audit:'tblAudit' };
const ok = data => new Response(JSON.stringify({ code:0, data }));
function fixture() {
  const tables = Object.fromEntries(Object.keys(ids).map(k => [k, []]));
  const calls = [];
  let lostTable, lostAfterSave = false, uploads = 0;
  const env = { FEISHU_APP_TOKEN:'appFinance', FEISHU_TABLE_IDS:JSON.stringify(ids), FEISHU_ACCESS_TOKEN:'test-secret', OWNER_ID:'me' };
  env.FINANCE_FETCH = async (url, init = {}) => {
    const u = new URL(url); calls.push({url:u, method:init.method || 'GET'});
    if (u.hostname === 'files.oaiusercontent.com') return new Response('original image', {headers:{'content-type':'image/png'}});
    if (u.pathname.endsWith('/medias/upload_all')) { uploads++; return ok({file_token:`file${uploads}`}); }
    const table = Object.keys(ids).find(k => u.pathname.includes(`/tables/${ids[k]}/`));
    assert.ok(table, `unexpected URL ${u}`);
    const rows = tables[table];
    if (init.method === 'GET' || !init.method) {
      const filter = u.searchParams.get('filter');
      const key = filter ? JSON.parse(filter.slice(filter.indexOf('=')+1)) : null;
      return ok({items:key === null ? rows : rows.filter(r => r.fields.记录键 === key), has_more:false});
    }
    const fields = JSON.parse(init.body).fields;
    if (table === lostTable && !lostAfterSave) throw new Error('response lost');
    let row;
    if (init.method === 'PUT') { row = rows.find(r => r.record_id === u.pathname.split('/').at(-1)); row.fields = fields; }
    else { row = {record_id:`rec${table}${rows.length}`, fields}; rows.push(row); }
    if (table === lostTable && lostAfterSave) throw new Error('response lost');
    return ok({record:row});
  };
  const call = (name,args={}) => {
    assert.equal(typeof service.callFinanceTool,'function','callFinanceTool must be exported');
    return service.callFinanceTool(name,args,env,'me');
  };
  return {tables,env,calls,call, lose(table, after=false){lostTable=table;lostAfterSave=after;}, restore(){lostTable=undefined;}, get uploads(){return uploads;}};
}
const account = { id:'cash', name:'现金', ownership:'private', owner_id:'me', currency:'CNY' };
const setup = f => f.call('manage_finance_account',{request_id:'account-1',account});
const snapshot = (amount='10.01',as_of='2026-10-31',extra={}) => ({kind:'snapshot',account_id:'cash',amount,as_of,...extra});
const bodies = (f,t) => f.tables[t].map(r=>JSON.parse(r.fields.正文));
function persistentWrites(t,f) {
  const database=new DatabaseSync(':memory:');
  t.after(()=>database.close());
  const migrations=new URL('../drizzle/',import.meta.url);
  for(const file of readdirSync(migrations).filter(file=>file.endsWith('.sql')).sort()) {
    database.exec(readFileSync(new URL(file,migrations),'utf8'));
  }
  f.env.DB={prepare(sql){return {bind(...params){return {
    async first(){return database.prepare(sql).get(...params)??null;},
    async run(){return {meta:{changes:Number(database.prepare(sql).run(...params).changes)}};},
  };}};}};
  return (name,args)=>guardedCall(f.env,'me',name,args,guard=>
    service.callFinanceTool(name,args,{...f.env,FINANCE_WRITE_CONTEXT:guard},'me'));
}
test('default overview/dashboard use Shanghai next month while audit keeps UTC instant',async(t)=>{
 t.mock.timers.enable({apis:['Date'],now:new Date('2026-11-30T16:00:00.000Z')});
 const f=fixture();await setup(f);await f.call('import_finance_records',{request_id:'shanghai-boundary',records:[snapshot('10.01','2026-12-01')]});
 const overview=await f.call('get_finance_overview'),dashboard=await f.call('get_finance_dashboard');
 assert.equal(overview.as_of,'2026-12-01');assert.equal(overview.total_minor,1001);assert.equal(dashboard.as_of,'2026-12-01');
 assert.equal(dashboard.projection_rows.find(r=>r.table==='months'&&r.fields.本月标记==='是').fields.月份,'2026-12');
 assert.equal(bodies(f,'audit').find(b=>b.request_id==='shanghai-boundary').created_at,'2026-11-30T16:00:00.000Z');
});
test('authenticated local Blob saves original once, journals trusted source and never base64',async()=>{
 const f=fixture();await setup(f);const bytes=new Uint8Array([137,80,78,71,13,10,26,10]);const sha=Buffer.from(await crypto.subtle.digest('SHA-256',bytes)).toString('hex'),file_id=`local-${sha}`;
 const file={source:'agent_upload',file_id,file_name:`${file_id}.png`,mime_type:'image/png',sha256:sha};
 f.env.FINANCE_SOURCE_AGENT='workbuddy';f.env.AGENT_UPLOADS=new Map([[file_id,{name:file.file_name,blob:new Blob([bytes],{type:'image/png'}),sha256:sha}]]);
 const args={request_id:'workbuddy-image0001',files:[file],records:[snapshot()]};const out=await f.call('import_finance_records',args);assert.equal(out.status,'completed');assert.equal(f.uploads,1);
 const audit=bodies(f,'audit').find(b=>b.request_id===args.request_id);assert.equal(audit.source_agent,'workbuddy');assert.equal(JSON.stringify(audit).includes('data_base64'),false);
 assert.equal((await f.call('import_finance_records',args)).status,'completed');assert.equal(f.uploads,1);
 f.env.AGENT_UPLOADS=new Map();const count=f.calls.length;const bad=await f.call('import_finance_records',{...args,request_id:'workbuddy-image0002'});assert.equal(bad.code,'unsafe_file');assert.equal(f.uploads,1);assert.ok(f.calls.slice(count).every(c=>c.method==='GET'));
});
test('dashboard sync is wired after writes and explicit sync replay does not rewrite projections',async()=>{
 const f=fixture(), remote=f.env.FINANCE_FETCH, displayIds={profiles:'tblP',assets:'tblS',activities:'tblF',months:'tblM',reviews:'tblR'}, display={};let writes=0;
 f.env.FINANCE_DISPLAY_TABLE_IDS=JSON.stringify(displayIds);
 f.env.FINANCE_FETCH=async(url,init={})=>{
  const u=new URL(url),key=Object.keys(displayIds).find(k=>u.pathname.includes(`/tables/${displayIds[k]}/`));if(!key)return remote(url,init);
  const rows=display[key]||=[];
  if(!init.method||init.method==='GET'){const filter=u.searchParams.get('filter'),id=filter?JSON.parse(filter.slice(filter.indexOf('=')+1)):null;return ok({items:id===null?rows:rows.filter(r=>r.fields.记录键===id),has_more:false});}
  writes++;const payload=JSON.parse(init.body);assert.ok(u.pathname.endsWith('/batch_create')||u.pathname.endsWith('/batch_update'));const result=payload.records.map(({fields,record_id})=>{let row=rows.find(r=>r.record_id===record_id||r.fields.记录键===fields.记录键);if(row)row.fields={...row.fields,...fields};else{row={record_id:`r${key}${rows.length}`,fields};rows.push(row);}return row;});return ok({records:result});
 };
 const created=await setup(f);assert.equal(created.sync.status,'completed');assert.ok(writes>0);
 const factCounts=Object.fromEntries(['accounts','members','snapshots','flows','reconciliations'].map(k=>[k,f.tables[k].length]));
 const first=await f.call('sync_finance_dashboard',{request_id:'sync-explicit'});assert.equal(first.sync.status,'completed');const count=writes;
 const verified=await f.call('get_finance_import_status',{request_id:'sync-explicit'});assert.equal(verified.status,'succeeded');assert.equal(verified.verified,true);assert.equal(verified.sync.status,'completed');
 assert.equal(verified.commit_confirmed,true);
 for(const [key,length]of Object.entries(factCounts))assert.equal(f.tables[key].length,length,'sync must not write facts');
 assert.deepEqual((await f.call('get_finance_dashboard')).pending_requests,[]);
 const again=await f.call('sync_finance_dashboard',{request_id:'sync-explicit'});assert.equal(again.sync.status,'completed');assert.equal(writes,count);
 const projection=Object.values(display).find(rows=>rows.length)[0];
 projection.fields.状态='obsolete';
 const phases=[];
 const stopped=await service.synchronizeFinance(f.env,'me','independent-projection',async phase=>{
  phases.push(phase);return false;
 });
 assert.equal(stopped.status,'superseded');
 assert.deepEqual(phases,[stopped.phase]);
 assert.match(stopped.phase,/^[a-z]+:batch_update$/);
 assert.equal(writes,count);
});
test('metadata-only member and review batches verify empty expected and never stay pending',async()=>{
 const f=fixture();await setup(f);
 const member=await f.call('manage_finance_member',{request_id:'member-metadata',member_id:'me',display_name:'蓝'});assert.equal(member.status,'completed');
 await f.call('import_finance_records',{request_id:'review-metadata-source',records:[{...snapshot(),needs_review:true,reason:'金额不清'}]});
 const review=await f.call('resolve_finance_review',{request_id:'review-metadata-close',review_id:'review:review-metadata-source:0',action:'dismiss',resolution:'核实为重复资料'});assert.equal(review.status,'completed');
 for(const request_id of ['member-metadata','review-metadata-close']){
  assert.deepEqual(bodies(f,'audit').find(b=>b.request_id===request_id).expected,[]);
  const out=await f.call('get_finance_import_status',{request_id});assert.equal(out.status,'succeeded');assert.equal(out.verified,true);
 }
 const dashboard=await f.call('get_finance_dashboard');assert.deepEqual(dashboard.pending_requests,[]);assert.equal(dashboard.review_count,0);
 const before=f.calls.filter(c=>c.method!=='GET').length;
 for(const name of ['get_finance_status','get_finance_overview'])assert.equal((await f.call(name)).review_count,0);
 assert.equal(f.calls.filter(c=>c.method!=='GET').length,before,'queries must stay read only');
});
test('verified fact rows alone do not confirm final audit commit',async()=>{
 const f=fixture();await setup(f);await f.call('import_finance_records',{request_id:'facts-before-commit',records:[snapshot()]});
 const row=f.tables.audit.find(r=>JSON.parse(r.fields.正文).request_id==='facts-before-commit'),b=JSON.parse(row.fields.正文);b.status='pending';row.fields.正文=JSON.stringify(b);
 const out=await f.call('get_finance_import_status',{request_id:'facts-before-commit'});assert.equal(out.status,'succeeded');assert.equal(out.verified,true);assert.equal(out.commit_confirmed,false);
});
test('uncommitted review resolution cannot close committed issue; pending remains separate',async()=>{
 const f=fixture();await setup(f);
 await f.call('import_finance_records',{request_id:'open-two',records:[{...snapshot(),needs_review:true},{...snapshot(),needs_review:true}]});
 await f.call('resolve_finance_review',{request_id:'close-one',review_id:'review:open-two:0',action:'dismiss',resolution:'重复'});
 for(const name of ['get_finance_status','get_finance_overview','get_finance_dashboard'])assert.equal((await f.call(name)).review_count,1);
 const row=f.tables.audit.find(r=>JSON.parse(r.fields.正文).request_id==='close-one'),batch=JSON.parse(row.fields.正文);batch.status='pending';row.fields.正文=JSON.stringify(batch);
 for(const name of ['get_finance_status','get_finance_overview','get_finance_dashboard']){const out=await f.call(name);assert.equal(out.review_count,2);assert.deepEqual(out.pending_requests,['close-one']);}
});
test('manual edit acceptance appends version and dashboard review closes',async()=>{
 const f=fixture();await setup(f);await f.call('import_finance_records',{request_id:'m1',records:[snapshot()]});f.tables.snapshots[0].fields.金额分=2000;
 assert.equal((await f.call('get_finance_dashboard',{as_of:'2026-10-31'})).review_count,1);
 const fixed=await f.call('correct_finance_record',{request_id:'m2',table:'snapshots',record_key:'snapshot:cash:2026-10-31',reason:'核实手改',accept_manual_edit:true,replacement:snapshot('20.00')});assert.equal(fixed.status,'completed');
 assert.equal(f.tables.snapshots.length,2);assert.equal((await f.call('get_finance_dashboard',{as_of:'2026-10-31'})).review_count,0);
});

test('missing configuration and authentication never produce fake success', async () => {
  assert.equal(typeof service.callFinanceTool,'function');
  assert.equal((await service.callFinanceTool('get_finance_overview',{}, {}, 'me')).status,'setup_required');
  const f=fixture();
  assert.equal((await service.callFinanceTool('get_finance_overview',{},f.env,'other')).status,'failed');
  assert.equal(f.calls.length,0);
});

test('account + decimal snapshot feed overview from actual remote reads',async()=>{
  const f=fixture(); assert.equal((await setup(f)).status,'completed');
  assert.equal((await f.call('import_finance_records',{request_id:'snap-1',records:[snapshot()]})).status,'completed');
  const out=await f.call('get_finance_overview',{as_of:'2026-10-31'});
  assert.equal(out.status,'completed'); assert.equal(out.total_minor,1001); assert.equal(out.self_minor,1001);
  assert.equal(bodies(f,'snapshots')[0].data.balance_minor,1001);
  assert.equal(f.tables.snapshots[0].fields.金额分,1001);
  assert.ok(f.calls.filter(c=>c.method==='GET').length>0);
});

test('request ID replay is read only and conflicting payload is rejected',async()=>{
  const f=fixture(); await setup(f);
  const writes=f.calls.filter(c=>c.method!=='GET').length;
  assert.equal((await setup(f)).status,'completed');
  assert.equal(f.calls.filter(c=>c.method!=='GET').length,writes);
  const out=await f.call('manage_finance_account',{request_id:'account-1',account:{...account,name:'changed'}});
  assert.equal(out.code,'request_conflict');
});

test('needs_review retains raw data in batch and never pollutes overview',async()=>{
  const f=fixture(); await setup(f);
  const raw=snapshot('看不清','2026-10-31',{needs_review:true});
  const out=await f.call('import_finance_records',{request_id:'review-1',records:[raw]});
  assert.equal(out.status,'needs_review'); assert.equal(f.tables.snapshots.length,0);
  assert.deepEqual(bodies(f,'audit').find(b=>b.request_id==='review-1').review_records,[raw]);
  const sum=await f.call('get_finance_overview',{as_of:'2026-10-31'});
  assert.equal(sum.total_minor,null);
});

test('validate entire import before any mutation; reject numeric or invalid precision',async()=>{
  const f=fixture(); await setup(f);
  for (const amount of [0.3,'1.001','1e2']) {
    const n=f.calls.filter(c=>c.method!=='GET').length;
    const out=await f.call('import_finance_records',{request_id:`bad-${String(amount)}`,records:[snapshot('1.00'),snapshot(amount,'2026-11-01')]});
    assert.equal(out.status,'failed');assert.equal(f.calls.filter(c=>c.method!=='GET').length,n);
  }
});

test('shares use explicit full batches and domain allocation',async()=>{
  const f=fixture();
  await f.call('manage_finance_account',{request_id:'joint',account:{id:'joint',ownership:'shared',name:'共同',currency:'CNY'}});
  await f.call('import_finance_records',{request_id:'j-snap',records:[{...snapshot('20000'),account_id:'joint'}]});
  assert.equal((await f.call('get_finance_overview',{as_of:'2026-10-31'})).self_minor,null);
  assert.equal((await f.call('set_finance_shares',{request_id:'share-1',account_id:'joint',effective_from:'2026-10-01',members:[{member_id:'me',bps:4000},{member_id:'you',bps:6000}]})).status,'completed');
  assert.equal((await f.call('get_finance_overview',{as_of:'2026-10-31'})).self_minor,800000);
  assert.equal((await f.call('set_finance_shares',{request_id:'bad-share',account_id:'joint',effective_from:'2026-11-01',members:[{member_id:'me',bps:4000}]})).status,'failed');
});

test('corrections append versions; void preserves all original source data',async()=>{
  const f=fixture(); await setup(f);
  await f.call('import_finance_records',{request_id:'original-valid',records:[snapshot('10')]});
  const root=bodies(f,'snapshots')[0];
  const corrected=await f.call('correct_finance_record',{request_id:'fix-1',table:'snapshots',record_key:root.record_key,reason:'金额识别错误',replacement:snapshot('20')});
  assert.equal(corrected.status,'completed'); assert.equal(f.tables.snapshots.length,2);
  assert.equal(bodies(f,'snapshots')[0].data.balance_minor,1000);
  assert.equal((await f.call('get_finance_overview',{as_of:'2026-10-31'})).total_minor,2000);
  assert.equal((await f.call('correct_finance_record',{request_id:'void-1',table:'snapshots',record_key:root.record_key,reason:'重复资料',void:true})).status,'completed');
  assert.equal(f.tables.snapshots.length,3);
  assert.equal((await f.call('get_finance_overview',{as_of:'2026-10-31'})).total_minor,null);
  assert.equal(f.calls.some(c=>c.method==='DELETE'),false);
});

test('unknown write remains blocked and import status only reads original batch',async()=>{
  const f=fixture();await setup(f);f.lose('snapshots');
  const args={request_id:'uncertain',records:[snapshot()]};
  assert.equal((await f.call('import_finance_records',args)).status,'unknown');f.restore();
  const n=f.calls.filter(c=>c.method!=='GET').length;
  assert.equal((await f.call('get_finance_import_status',{request_id:'uncertain'})).status,'unknown');
  assert.equal((await f.call('import_finance_records',args)).status,'unknown');
  assert.equal(f.calls.filter(c=>c.method!=='GET').length,n);
});

test('lost response after remote save is recovered without resend',async()=>{
  const f=fixture();await setup(f);f.lose('snapshots',true);
  assert.equal((await f.call('import_finance_records',{request_id:'saved-unknown',records:[snapshot()]})).status,'unknown');f.restore();
  const n=f.calls.filter(c=>c.method!=='GET').length;
  const status=await f.call('get_finance_import_status',{request_id:'saved-unknown'});
  assert.equal(status.status,'succeeded');assert.equal(status.request_id,'saved-unknown');assert.equal(status.recovered,true);
  assert.equal(f.calls.filter(c=>c.method!=='GET').length,n);
  assert.equal((await f.call('get_finance_overview',{as_of:'2026-10-31'})).total_minor,1001);
});

test('an existing pending batch returns its original ID before the new request can write', async () => {
  const f = fixture();
  await setup(f);
  f.lose('snapshots');
  await f.call('import_finance_records', { request_id: 'old-pending', records: [snapshot()] });
  f.restore();
  const before = f.calls.length;
  const out = await f.call('import_finance_records', { request_id: 'newer', records: [snapshot()] });
  assert.equal(out.request_id, 'old-pending');
  assert.equal(out.state, 'not_started');
  assert.equal(out.blocker.request_id, 'old-pending');
  assert.ok(f.calls.slice(before).every(call => call.method === 'GET'));
});

test('directed status reads the original audit and fact keys despite unrelated manual drift', async () => {
  const f = fixture();
  await setup(f);
  await f.call('import_finance_records', { request_id: 'original', records: [snapshot()] });
  await f.call('import_finance_records', { request_id: 'unrelated', records: [snapshot('20.00','2026-11-01')] });
  f.tables.snapshots[1].fields.金额分 = 2001;
  const before = f.calls.length;
  const out = await f.call('get_finance_import_status', { request_id: 'original' });
  assert.equal(out.status, 'succeeded');
  assert.equal(out.commit_confirmed, true);
  const queries = f.calls.slice(before);
  assert.equal(queries.length, 2);
  assert.ok(queries.every(call => call.method === 'GET' && call.url.searchParams.has('filter')));
});

test('after-commit handoff is awaited and replaces inline projection and its audit rewrite', async () => {
  const f = fixture();
  let handedOff;
  f.env.FINANCE_AFTER_COMMIT = async payload => {
    await Promise.resolve();
    assert.equal(bodies(f, 'audit').at(-1).status, 'completed');
    handedOff = payload;
    return { status: 'queued' };
  };
  const out = await setup(f);
  assert.equal(out.status, 'completed');
  assert.equal(out.sync.status, 'queued');
  assert.equal(handedOff.request_id, 'account-1');
  assert.equal(handedOff.result.status, 'completed');
  assert.equal(f.calls.filter(call => call.url.pathname.includes('/tblAudit/') && call.method !== 'GET').length, 2);
});

test('guard checkpoint brackets each import dispatch and failure cannot rewrite the journal', async () => {
  const f = fixture();
  await setup(f);
  const request_id = 'checkpointed';
  const steps = [];
  f.env.FINANCE_WRITE_CONTEXT = {
    user_id: 'me', request_id, tool: 'import_finance_records',
    async beforeWrite(phase, evidence) { steps.push(['before', phase, evidence]); },
    async confirmWrite(phase, evidence) { steps.push(['confirmed', phase, evidence]); },
  };
  f.env.FINANCE_AFTER_COMMIT = async () => assert.fail('unconfirmed facts');
  const upstream = f.env.FINANCE_FETCH;
  f.env.FINANCE_FETCH = async (url, init = {}) => {
    if (init.method && init.method !== 'GET') {
      assert.equal(steps.at(-1)?.[0], 'before');
      steps.push(['sent', steps.at(-1)[1]]);
    }
    return upstream(url, init);
  };
  f.lose('snapshots');
  const out = await f.call('import_finance_records', {
    request_id, records: [snapshot()],
    files: [{ download_url: 'https://files.oaiusercontent.com/1', file_id: 'file-1' }],
  });
  assert.equal(out.status, 'unknown');
  assert.deepEqual(steps.map(step => step.slice(0, 2)), [
    ['before','audit'], ['sent','audit'], ['confirmed','audit'],
    ['before','attachment'], ['sent','attachment'], ['confirmed','attachment'],
    ['before','attachment_journal'], ['sent','attachment_journal'], ['confirmed','attachment_journal'],
    ['before','fact'], ['sent','fact'],
  ]);
  assert.equal(bodies(f, 'audit').at(-1).status, 'pending');
  assert.equal(bodies(f, 'audit').at(-1).uploads_complete, true);
  assert.ok(!JSON.stringify(steps).includes('files.oaiusercontent.com'));
});

test('a verified lost final fact can recover the original commit without replaying facts', async t => {
  assert.equal(typeof service.recoverFinanceWrite,'function');
  const f=fixture();
  const write=persistentWrites(t,f);
  await write('manage_finance_account',{request_id:'account-1',account});
  f.lose('snapshots',true);
  const request_id='recover-original', args={request_id,records:[snapshot()],
    files:[{file_id:'recover-attachment',download_url:'https://files.oaiusercontent.com/1'}]};
  assert.equal((await write('import_finance_records',args)).status,'unknown');
  assert.equal((await getWriteStatus(f.env,'me',request_id)).phase,'fact');
  f.restore();
  const before=f.calls.length;
  let handoff;
  f.env.FINANCE_AFTER_COMMIT=async value=>{handoff=value;return {status:'queued'};};
  const proof=await service.readFinanceWriteStatus(f.env,'me',request_id);
  assert.equal(proof.verified,true);
  assert.equal(proof.commit_confirmed,false);
  assert.equal((await f.call('get_finance_overview')).total_minor,null);
  assert.ok(f.calls.slice(before).every(call=>call.method==='GET'));
  const out=await service.recoverFinanceWrite(f.env,'me',request_id);
  assert.equal(out.status,'succeeded');
  assert.equal(out.commit_confirmed,true);
  assert.equal(out.sync.status,'queued');
  assert.equal(handoff.request_id,request_id);
  assert.equal(f.uploads,1);
  assert.deepEqual(f.calls.slice(before).filter(call=>call.method!=='GET').map(call=>call.method),['PUT']);
  assert.equal((await getWriteStatus(f.env,'me')).status,'idle');
  assert.equal((await f.call('get_finance_overview')).total_minor,1001);
});

test('an unobserved commit leaves the original fence unknown and performs no retry', async t => {
  assert.equal(typeof service.recoverFinanceWrite,'function');
  const f=fixture();
  const write=persistentWrites(t,f);
  await write('manage_finance_account',{request_id:'account-1',account});
  const upstream=f.env.FINANCE_FETCH;
  f.env.FINANCE_FETCH=async (url,init={})=>{
    if(init.method==='PUT'&&new URL(url).pathname.includes('/tblAudit/'))throw new Error('commit response lost');
    return upstream(url,init);
  };
  const request_id='unknown-commit';
  assert.equal((await write('import_finance_records',{request_id,records:[snapshot()]})).status,'unknown');
  f.env.FINANCE_FETCH=upstream;
  const before=f.calls.length;
  const out=await service.recoverFinanceWrite(f.env,'me',request_id);
  assert.equal(out.status,'unknown');
  assert.equal((await getWriteStatus(f.env,'me',request_id)).phase,'commit');
  assert.ok(f.calls.slice(before).every(call=>call.method==='GET'));
});

test('confirmed lost-commit response auto-releases the real original, while a legacy pending audit never locks a new ID', async t => {
  const f=fixture(),write=persistentWrites(t,f),upstream=f.env.FINANCE_FETCH;
  await write('manage_finance_account',{request_id:'account-1',account});
  f.env.FINANCE_FETCH=async (url,init={})=>{
    const result=await upstream(url,init);
    if(init.method==='PUT'&&new URL(url).pathname.includes('/tblAudit/'))throw new Error('response lost after commit');
    return result;
  };
  const original={request_id:'lost-commit-confirmed',records:[snapshot()]};
  assert.equal((await write('import_finance_records',original)).status,'unknown');
  f.env.FINANCE_FETCH=upstream;
  f.env.FINANCE_VERIFY_BLOCKER=blocker=>service.readFinanceWriteStatus(f.env,'me',blocker.request_id);
  const next=await write('import_finance_records',{request_id:'next-after-commit',records:[snapshot('10.02','2026-11-01')]});
  assert.equal(next.status,'completed');
  assert.equal(next.resolved_blocker.request_id,original.request_id);
  assert.equal(f.tables.snapshots.length,2);
  assert.equal((await getWriteStatus(f.env,'me')).status,'idle');
  const row=f.tables.audit.at(-1),batch=JSON.parse(row.fields.正文);
  batch.status='pending';
  row.fields.正文=JSON.stringify(batch);
  const blocked=await write('import_finance_records',{request_id:'untouched',records:[snapshot('10.03','2026-11-02')]});
  assert.equal(blocked.status,'unknown');
  assert.equal(blocked.state,'not_started');
  assert.equal(blocked.request_id,batch.request_id);
  assert.equal((await getWriteStatus(f.env,'me')).status,'idle');
});

test('all files use HTTPS exact trusted hosts; SSRF rejected before mutation',async()=>{
  const f=fixture();await setup(f);
  for(const url of ['http://files.oaiusercontent.com/a','https://127.0.0.1/a','https://files.oaiusercontent.com.evil.test/a','https://user:pw@files.oaiusercontent.com/a','https://files.oaiusercontent.com:444/a','https://evil.test/a']) {
    const n=f.calls.filter(c=>c.method!=='GET').length;
    assert.equal((await f.call('import_finance_records',{request_id:`file-${url}`,records:[snapshot()],files:[{download_url:url,file_id:'x'}]})).status,'failed');
    assert.equal(f.calls.filter(c=>c.method!=='GET').length,n);
  }
});

test('every original file is uploaded and linked to durable batch',async()=>{
  const f=fixture();await setup(f);
  const files=[1,2].map(i=>({download_url:`https://files.oaiusercontent.com/${i}`,file_id:`id${i}`,file_name:`${i}.png`,mime_type:'image/png'}));
  assert.equal((await f.call('import_finance_records',{request_id:'files',records:[snapshot()],files})).status,'completed');
  assert.equal(f.uploads,2);
  assert.deepEqual(f.tables.audit.find(r=>JSON.parse(r.fields.正文).request_id==='files').fields.附件,[{file_token:'file1'},{file_token:'file2'}]);
});

test('stream limit and redirects rejected, including content-length lies',async()=>{
  assert.equal(typeof service.downloadChatGPTFile,'function');
  const file={download_url:'https://files.oaiusercontent.com/a',file_id:'x'};
  await assert.rejects(service.downloadChatGPTFile(file,async()=>new Response('',{status:302,headers:{location:'http://127.0.0.1'}})));
  let cancelled=false;
  const stream=new ReadableStream({start(c){for(let i=0;i<21;i++)c.enqueue(new Uint8Array(1024*1024));},cancel(){cancelled=true;}});
  await assert.rejects(service.downloadChatGPTFile(file,async()=>new Response(stream,{headers:{'content-length':'1'}})));
  assert.equal(cancelled,true);
});

test('original downloads use Workers-compatible manual mode and reject redirect targets',async()=>{
  const file={download_url:'https://files.oaiusercontent.com/a',file_id:'x'};
  const result=await service.downloadChatGPTFile(file,async(url,init)=>{if(init.redirect==='error')throw new TypeError('Unsupported redirect mode: error');assert.equal(init.redirect,'manual');return new Response('source-image');});
  assert.equal(await result.blob.text(),'source-image');
  let calls=0;
  await assert.rejects(service.downloadChatGPTFile(file,async(url,init)=>{calls++;assert.equal(init.redirect,'manual');return new Response(null,{status:302,headers:{location:'http://127.0.0.1'}});}));
  assert.equal(calls,1);
});

test('native file parameters accept the observed OpenAI storage host but reject lookalikes',async()=>{
  const file={download_url:'https://sdmntprkoreacentral.oaiusercontent.com/files/test.png?sig=synthetic',file_id:'native-file'};
  assert.equal(await (await service.downloadChatGPTFile(file,async()=>new Response('image'))).blob.text(),'image');
  for(const hostname of ['sdmntprkoreacentral.oaiusercontent.com.untrusted.example','untrusted.sdmntprkoreacentral.oaiusercontent.com']){
    await assert.rejects(service.downloadChatGPTFile({...file,download_url:'https://'+hostname+'/test'},async()=>{throw Error('must not fetch')}),e=>e.code==='unsafe_file');
  }
});

test('accepts signed native storage across regions and rejects other routes',async()=>{
  const file={file_id:'native-jpg'};
  for(const host of ['sdmntprindiasocentral.oaiusercontent.com','sdmntprseasia.oaiusercontent.com']){
    const result=await service.downloadChatGPTFile({...file,download_url:'https://'+host+'/files/example.jpg?sig=synthetic'},
      async(url,init)=>{
        assert.equal(new URL(url).hostname,host);
        assert.equal(init.redirect,'manual');
        return new Response('image',{headers:{'content-type':'image/jpeg'}});
      });
    assert.equal(await result.blob.text(),'image');
  }
  for(const url of [
    'https://sdmntprseasia.oaiusercontent.com.example/files/a?sig=synthetic',
    'https://sdmntprseasia.oaiusercontent.com/files/a',
    'https://sdmntprseasia.oaiusercontent.com/other/a?sig=synthetic',
    'https://untrusted.oaiusercontent.com/files/a?sig=synthetic',
  ]){
    await assert.rejects(service.downloadChatGPTFile({...file,download_url:url},async()=>{throw Error('must not fetch');}),
      error=>error.code==='unsafe_file');
  }
});

test('reconcile maps flows and demands actual snapshot boundary dates',async()=>{
  const f=fixture();await setup(f);
  await f.call('import_finance_records',{request_id:'period',records:[snapshot('10','2026-10-01'),snapshot('15'),{kind:'activity',type:'income',account_id:'cash',amount:'5',date:'2026-10-15',granularity:'detail',record_key:'salary-oct'}]});
  const out=await f.call('reconcile_finance_period',{request_id:'rec-1',account_id:'cash',start:'2026-10-01',end:'2026-10-31'});
  assert.equal(out.status,'completed');assert.equal(out.accounts[0].difference_minor,0);
  const bad=await f.call('reconcile_finance_period',{request_id:'rec-2',account_id:'cash',start:'2026-10-02',end:'2026-10-31'});
  assert.equal(bad.status,'failed');assert.equal(bad.code,'snapshot_range_mismatch');
});

test('corrupt canonical remote facts fail instead of silently returning zero',async()=>{
  const f=fixture();await setup(f);f.tables.accounts[0].fields.正文='{bad';
  assert.equal((await f.call('get_finance_overview',{as_of:'2026-10-31'})).status,'failed');
});

test('bootstrap defaults to a no-network six-table plan',async()=>{
  const boot=await import('../scripts/bootstrap.mjs').catch(()=>({}));
  assert.equal(typeof boot.bootstrap,'function');let calls=0;
  const plan=await boot.bootstrap({env:{FEISHU_APP_TOKEN:'appFinance',FEISHU_ACCESS_TOKEN:'never-output'},fetchImpl:()=>{calls++;}});
  assert.equal(plan.status,'plan');assert.equal(plan.tables.length,6);assert.equal(calls,0);
  assert.equal(JSON.stringify(plan).includes('never-output'),false);
});

test('current identity is discoverable and private account owner defaults to current user',async()=>{
  const f=fixture();
  const {owner_id,...input}=account;
  assert.equal((await f.call('manage_finance_account',{request_id:'default-owner',account:input})).status,'completed');
  assert.equal(bodies(f,'accounts')[0].data.owner_id,'me');
  assert.equal((await f.call('get_finance_status')).self_member_id,'me');
});

test('snapshot writes known self allocation; changed shares reproject readable fields with history',async()=>{
  const f=fixture();await setup(f);
  await f.call('import_finance_records',{request_id:'mine',records:[snapshot()]});
  assert.equal(f.tables.snapshots[0].fields.本人应占分,1001);
  await f.call('manage_finance_account',{request_id:'joint',account:{id:'joint',ownership:'shared',kind:'cash'}});
  await f.call('import_finance_records',{request_id:'joint-snapshot',records:[{...snapshot('20'),account_id:'joint'}]});
  const before=bodies(f,'snapshots').find(x=>x.data.account_id==='joint');
  assert.equal(before.data.self_minor,null);
  await f.call('set_finance_shares',{request_id:'shared',account_id:'joint',effective_from:'2026-10-01',members:[{member_id:'me',bps:4000},{member_id:'you',bps:6000}]});
  const versions=f.tables.snapshots.filter(x=>JSON.parse(x.fields.正文).data.account_id==='joint');
  assert.equal(versions.length,2);assert.equal(versions[1].fields.本人应占分,800);
  assert.equal(JSON.parse(versions[0].fields.正文).data.self_minor,null);
});

test('cannot falsely verify a completed batch with missing actual remote fact',async()=>{
  const f=fixture();await setup(f);
  f.tables.accounts.length=0;
  assert.equal((await f.call('get_finance_import_status',{request_id:'account-1'})).status,'unknown');
});

test('duplicate snapshot dates cannot be introduced by custom business keys',async()=>{
  const f=fixture();await setup(f);
  const out=await f.call('import_finance_records',{request_id:'double',records:[snapshot('10','2026-10-31',{record_key:'x'}),snapshot('20','2026-10-31',{record_key:'y'})]});
  assert.equal(out.status,'failed');assert.equal(f.tables.snapshots.length,0);
});

test('investment holdings are not falsely cash-reconciled',async()=>{
  const f=fixture();
  await f.call('manage_finance_account',{request_id:'invest',account:{...account,kind:'investment'}});
  await f.call('import_finance_records',{request_id:'positions',records:[snapshot('10','2026-10-01'),snapshot('15')]});
  assert.equal((await f.call('reconcile_finance_period',{request_id:'invest-rec',account_id:'cash',start:'2026-10-01',end:'2026-10-31'})).code,'investment_reconciliation_required');
});

test('bootstrap execute explicitly provisions link fields; plans never contain secrets',async()=>{
  const {bootstrap}=await import('../scripts/bootstrap.mjs');
  const calls=[];
  const output=await bootstrap({execute:true,env:{FEISHU_APP_TOKEN:'appFinance',FEISHU_ACCESS_TOKEN:'never-output-bootstrap-credential'},fetchImpl:async(url,init)=>{
    const body=JSON.parse(init.body);calls.push([String(url),body]);
    if(body.table)return ok({table_id:ids[Object.keys(ids)[calls.length-1]]});
    return ok({field:{field_id:`fld${calls.length}`}});
  }});
  assert.equal(output.status,'succeeded');
  assert.ok(calls.filter(([,b])=>b.type===18&&b.property?.table_id).length>=5);
  assert.equal(output.links_ready,true);
  assert.equal(JSON.stringify(output).includes('never-output-bootstrap-credential'),false);
});

test('manual numeric amount edits require review instead of silently returning canonical old balance',async()=>{
  const f=fixture();await setup(f);
  await f.call('import_finance_records',{request_id:'manual-source',records:[snapshot()]});
  f.tables.snapshots[0].fields.金额分=2000;
  const writes=f.calls.filter(c=>c.method!=='GET').length;
  const out=await f.call('get_finance_overview',{as_of:'2026-10-31'});
  assert.equal(out.status,'failed');assert.equal(out.code,'manual_edit_needs_review');
  assert.equal(out.total_minor,undefined);
  assert.equal((await f.call('get_finance_import_status',{request_id:'manual-source'})).code,'manual_edit_needs_review');
  assert.equal(f.calls.filter(c=>c.method!=='GET').length,writes);
});

test('display names or missing numeric projection do not cause manual-edit false conflicts',async()=>{
  const f=fixture();await setup(f);
  await f.call('import_finance_records',{request_id:'display-source',records:[snapshot()]});
  f.tables.snapshots[0].fields.账户名称='用户友好名称';
  delete f.tables.snapshots[0].fields.金额分;
  const out=await f.call('get_finance_overview',{as_of:'2026-10-31'});
  assert.equal(out.status,'completed');assert.equal(out.total_minor,1001);
});
