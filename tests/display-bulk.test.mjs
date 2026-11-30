import test from 'node:test';
import assert from 'node:assert/strict';
import {FeishuAdapter} from '../src/feishu.mjs';
import {DISPLAY_TABLE_SCHEMAS} from '../src/display-schema.mjs';
import {syncDisplayProjection} from '../src/display-sync.mjs';
const bindings=Object.fromEntries(DISPLAY_TABLE_SCHEMAS.map(t=>[t.key,`tbl${t.key}`]));
test('display bulk sends one batch without key lookup; canonical money null remains invalid',async()=>{
 let calls=0;
 const a=new FeishuAdapter({appToken:'appA',tableIds:bindings,displaySchemas:DISPLAY_TABLE_SCHEMAS,getToken:async()=>'token',fetchImpl:async(url,init)=>{calls++;assert.ok(url.endsWith('/records/batch_create'));const {records}=JSON.parse(init.body);assert.equal(records[0].fields.金额分,null);return new Response(JSON.stringify({code:0,data:{records:records.map((r,i)=>({...r,record_id:`rec${i}`}))}}));}});
 await a.batchDisplayRecords('assets','create',[{record_key:'a',fields:{记录键:'a',金额分:null}}]);assert.equal(calls,1);
 const ids={accounts:'tblA',members:'tblB',snapshots:'tblC',flows:'tblD',reconciliations:'tblE',audit:'tblF'};
 const facts=new FeishuAdapter({appToken:'appA',tableIds:ids,getToken:async()=>'token',fetchImpl:async()=>{throw Error('no network')}});
 await assert.rejects(facts.upsert('snapshots','a',{金额分:null}));await assert.rejects(facts.batchDisplayRecords('snapshots','create',[]));
});
test('unchanged projections skip updates; retire joins update batch; no per-row upsert',async()=>{
 const existing={record_id:'rec1',fields:{记录键:'one',状态:'active',更新时间:'old',正文:JSON.stringify({owner_id:'me',projection:true}),成员名称:'蓝'}};
 const retired={record_id:'rec2',fields:{记录键:'two',状态:'active',正文:JSON.stringify({owner_id:'me',projection:true})}};
 let reads=0;const batches=[];
 const adapter={listRecords:async table=>{reads++;return table==='profiles'?[existing,retired]:[];},batchDisplayRecords:async(...args)=>batches.push(args)};
 const out=await syncDisplayProjection({adapter,request_id:'s',owner_id:'me',rows:[{table:'profiles',record_key:'one',fields:{记录键:'one',状态:'active',更新时间:'new',成员名称:'蓝'}}]});
 assert.equal(out.status,'completed');assert.equal(reads,5);assert.equal(batches.length,1);assert.equal(batches[0][1],'update');assert.equal(batches[0][2][0].fields.状态,'obsolete');assert.equal(out.skipped,1);
});
test('partial provider result is unknown and never retried',async()=>{
 let calls=0;const a=new FeishuAdapter({appToken:'appA',tableIds:bindings,displaySchemas:DISPLAY_TABLE_SCHEMAS,getToken:async()=>'token',fetchImpl:async()=>{calls++;return new Response(JSON.stringify({code:0,data:{records:[]}}));}});
 await assert.rejects(a.batchDisplayRecords('profiles','create',[{record_key:'p',fields:{成员名称:'蓝'}}]),e=>e.kind==='unknown');assert.equal(calls,1);
});
test('501 creates split into 500/1; uncertain first chunk stops all later work',async()=>{
 const rows=Array.from({length:501},(_,i)=>({table:'profiles',record_key:`p${i}`,fields:{记录键:`p${i}`,状态:'active',成员名称:`成员${i}`}})),calls=[];
 const adapter={listRecords:async()=>[],batchDisplayRecords:async(t,m,rs)=>calls.push(rs.length)};
 const out=await syncDisplayProjection({adapter,rows,request_id:'batch501',owner_id:'me'});assert.equal(out.written,501);assert.deepEqual(calls,[500,1]);
 calls.length=0;adapter.batchDisplayRecords=async(t,m,rs)=>{calls.push(rs.length);throw Error('unknown')};
 const failed=await syncDisplayProjection({adapter,rows,request_id:'batch-unknown',owner_id:'me'});assert.equal(failed.status,'unknown');assert.equal(failed.written,0);assert.deepEqual(calls,[500]);
});
test('revoked guard stops old sync before each subsequent bulk without replay',async()=>{
 let owner=true,calls=0,checks=0;const rows=Array.from({length:501},(_,i)=>({table:'profiles',record_key:`p${i}`,fields:{记录键:`p${i}`,状态:'active'}}));
 const out=await syncDisplayProjection({adapter:{listRecords:async()=>[],batchDisplayRecords:async()=>{calls++;owner=false;}},rows,owner_id:'me',request_id:'old',canWrite:async()=>{checks++;return owner;}});
 assert.equal(out.status,'superseded');assert.equal(out.written,500);assert.equal(calls,1);assert.equal(checks,2);
});

test('classification split is sent as text and split recovery only creates unobserved projection keys', async ()=>{
 const split='[{"category_id":"food.meals","amount_minor":790}]';
 const observed={record_id:'recObserved',fields:{记录键:'activity:first',状态:'active',分类拆分:split,正文:JSON.stringify({owner_id:'me',projection:true})}};
 const rows=['first','second'].map(key=>({table:'activities',record_key:'activity:'+key,fields:{记录键:'activity:'+key,状态:'active',分类拆分:split}}));
 let sent=0;
 const remote=new FeishuAdapter({appToken:'appA',tableIds:bindings,displaySchemas:DISPLAY_TABLE_SCHEMAS,getToken:async()=>'token',fetchImpl:async(url,init)=>{
  if(init.method==='GET')return new Response(JSON.stringify({code:0,data:{items:url.includes('tblactivities')?[observed]:[],has_more:false}}));
  const {records}=JSON.parse(init.body);
  assert.equal(records.length,1);
  assert.equal(records[0].fields.记录键,'activity:second');
  assert.equal(records[0].fields.分类拆分,split);
  sent++;
  return new Response(JSON.stringify({code:0,data:{records:[{...records[0],record_id:'recNew'}]}}));
 }});
 const result=await syncDisplayProjection({adapter:remote,rows,request_id:'original',owner_id:'me'});
 assert.equal(result.status,'completed');
 assert.equal(result.skipped,1);
 assert.equal(sent,1);
});
