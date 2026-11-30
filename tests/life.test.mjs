import test from 'node:test';
import assert from 'node:assert/strict';
import {validateLife,itemStats,goalStats,splitTime} from '../src/life-domain.mjs';
import {callLifeTool} from '../src/life.mjs';
import {LIFE_SCHEMAS} from '../src/life-schema.mjs';
import {SIX_TABLE_SCHEMAS} from '../src/schema.mjs';
const item={name:'相机',status:'在役',ownership:'个人',holders:'蓝',price:'1000.00',bought_at:'2026-11-01',id:'i'};
test('life input validates explicit money ownership dates and goals',()=>{
 assert.equal(validateLife('items',Object.fromEntries(Object.entries(item).filter(([k])=>k!=='id'))).price,'1000.00');assert.throws(()=>validateLife('items',{...item,price:1000}));assert.throws(()=>validateLife('items',{...item,ownership:'共同'}));assert.throws(()=>validateLife('moods',{name:'心情',at:'2026-02-30',mood:3}));assert.throws(()=>validateLife('goals',{name:'节制',type:'金额上限',start:'2026-11-01',end:'2026-11-30',scope:'个人'}));
});
test('item cost handles zero usage free items retirement and fixed uses separately',()=>{
 const first=itemStats(item,[],'2026-11-01');assert.equal(first.daily_cost,1000);assert.equal(first.unit_cost,null);
 const used=itemStats({...item,target_uses:10,uses_limit:5},[{item_id:'i',used_at:'2026-11-02',count:2}], '2026-11-10');assert.equal(used.daily_cost,100);assert.equal(used.unit_cost,500);assert.equal(used.fixed_unit,200);assert.equal(used.progress,.2);
 assert.equal(itemStats({...item,price:'0.00'},[],'2026-11-02').net_cost,0);
 assert.equal(itemStats({...item,status:'退役',retired_at:'2026-11-02'},[],'2026-11-15').daily_cost,500);
 assert.equal(itemStats({...item,manual_daily:'3.00'},[],'2026-11-02').daily_cost,3);
 assert.equal(itemStats({...item,price:'10.00',sale:'20.00',retired_at:'2026-11-02'},[],'2026-11-03').net_cost,0);
});
test('goals never call an incomplete period successful and confirmed overrun is known',()=>{
 const g={type:'金额上限',limit_amount:'100.00',scope:'个人',start:'2026-11-01',end:'2026-11-30'};
 assert.match(goalStats(g,[],[],'2026-11-17').goal_state,/不完整/);
 assert.equal(goalStats(g,[{type:'expense',amount_minor:11000,ownership:'个人',date:'2026-11-02'}],[],'2026-11-17').goal_state,'已超过上限');
 assert.equal(goalStats({...g,coverage_confirmed:true},[],[],'2026-12-01').goal_state,'已达成');
});
test('time splits at Shanghai midnight and does not multiply by linked items',()=>{assert.deepEqual(splitTime({started_at:'2026-11-17T23:30:00+08:00',duration:90,item_ids:'a,b'}).map(x=>[x.date,x.duration]),[['2026-11-17',30],['2026-11-18',60]]);});
function fixture(){const tables={},bindings={};let id=0;for(const s of LIFE_SCHEMAS){bindings[s.key]='tbl'+s.key;tables[s.key]=[];}
 const factBindings={};for(const s of SIX_TABLE_SCHEMAS){factBindings[s.key]='tblfact'+s.key;tables['fact'+s.key]=[];}
 const env={OWNER_ID:'owner',FEISHU_APP_TOKEN:'appTest',FEISHU_TABLE_IDS:JSON.stringify(factBindings),FEISHU_ACCESS_TOKEN:'synthetic',FINANCE_LIFE_TABLE_IDS:JSON.stringify(bindings),FINANCE_FETCH:async(url,init={})=>{
  const p=new URL(url).pathname,parts=p.split('/'),ti=parts.indexOf('tables'),module=parts[ti+1].slice(3),record=parts[ti+3];let out;
  if(record?.startsWith('batch_')&&init.method==='POST'){const b=JSON.parse(init.body),records=b.records.map(x=>{let r=x.record_id?tables[module].find(r=>r.record_id===x.record_id):null;if(r)r.fields={...r.fields,...x.fields};else{r={record_id:'rec'+(++id),fields:x.fields};tables[module].push(r);}return r;});return Response.json({code:0,data:{records}});}
  if((init.method||'GET')==='GET')out=record?{record:tables[module].find(x=>x.record_id===record)}:{items:tables[module].length?tables[module]:null,has_more:false,total:tables[module].length};
  else{const b=JSON.parse(init.body);let r=record?tables[module].find(x=>x.record_id===record):null;if(r)r.fields={...r.fields,...b.fields};else{r={record_id:'rec'+(++id),fields:b.fields};tables[module].push(r);}out={record:r};}
  return Response.json({code:0,data:out});
 }};return {env,tables};}
test('Feishu life mutations deduplicate, reject stale edits and redact notes on reads',async()=>{
 const {env,tables}=fixture(),args={request_id:'test-item-0001',module:'items',data:{...item,note:'私人正文'}};delete args.data.id;
 const r=await callLifeTool('manage_finance_life',args,env,'owner');assert.equal(r.status,'completed');assert.equal((await callLifeTool('manage_finance_life',args,env,'owner')).replayed,true);assert.equal(tables.items.length,1);
 const edited=await callLifeTool('manage_finance_life',{request_id:'test-edit-0001',module:'items',record_id:r.record_id,expected_version:0,data:{name:'新名称'}},env,'owner');assert.equal(edited.status,'failed');
 const query=await callLifeTool('get_finance_life',{module:'items'},env,'owner');assert.equal(query.records[0].note,undefined);assert.ok(!JSON.stringify(query).includes('私人正文'));
 const explicit=await callLifeTool('get_finance_life',{module:'items',include_private:true},env,'owner');assert.equal(explicit.records[0].note,'私人正文');
 const denied=await callLifeTool('get_finance_life',{module:'items'},env,'other');assert.equal(denied.status,'failed');
});
test('life pagination caps batches and detects a stale cursor',async()=>{const {env}=fixture();assert.equal((await callLifeTool('get_finance_life',{module:'items',limit:101},env,'owner')).status,'failed');assert.equal((await callLifeTool('get_finance_life',{module:'items',cursor:'stale:1'},env,'owner')).status,'failed');});
test('sync adopts manual input, computes cost history and replays without duplication',async()=>{
 const {env,tables}=fixture();tables.items.push({record_id:'recmanual',fields:{名称:'手填相机','实付成本（元）':300,'购入日期':Date.parse('2026-11-16T00:00:00+08:00'),'个人或共同':'个人',持有人:'蓝'}});
 const r=await callLifeTool('sync_finance_life',{request_id:'manual-sync-0001'},env,'owner');assert.equal(r.status,'completed',JSON.stringify(r));assert.equal(tables.items[0].fields.版本,1);assert.ok(tables.items[0].fields['日均成本（元）']>0);assert.ok(tables.costs.length>0);
 const n=tables.events.length,c=tables.costs.length;assert.equal((await callLifeTool('sync_finance_life',{request_id:'manual-sync-0001'},env,'owner')).replayed,true);assert.equal(tables.events.length,n);assert.equal(tables.costs.length,c);
});
test('a lost life write response is recovered by business ID without another creation',async()=>{
 const {env,tables}=fixture(),fetch=env.FINANCE_FETCH;let lost=false;
 env.FINANCE_FETCH=async(url,init)=>{const r=await fetch(url,init);if(!lost&&url.endsWith('/tblitems/records')&&init?.method==='POST'){lost=true;throw Error('lost_response');}return r;};
 const data={...item};delete data.id;const args={request_id:'test-lost-life-0001',module:'items',data};
 assert.equal((await callLifeTool('manage_finance_life',args,env,'owner')).status,'unknown');
 const recovered=await callLifeTool('manage_finance_life',args,env,'owner');assert.equal(recovered.status,'completed');assert.equal(tables.items.length,1);
});
test('historical cost excludes a later refund and includes it on its effective date',()=>{
 const d={...item,price:'100.00',refund:'20.00',refund_at:'2026-11-18'};
 assert.equal(itemStats(d,[],'2026-11-17').net_cost,100);assert.equal(itemStats(d,[],'2026-11-18').net_cost,80);
});
test('daily target is distinct from usage target and same-day expiry includes one day',()=>{
 const d={...item,bought_at:'2026-11-17',price:'100.00',target_daily:'10.00',target_uses:5};const c=itemStats(d,[],'2026-11-01');assert.equal(c,null);
 const c2=itemStats({...d,bought_at:'2026-11-17'},[],'2026-11-17');assert.equal(c2.progress,0);assert.equal(c2.daily_progress,.1);assert.equal(c2.days_to_target,9);
 assert.equal(itemStats({...d,bought_at:'2026-11-17',expire_at:'2026-11-17'},[],'2026-11-17').daily_cost,100);
});

test('budget categories include explicit children and preserve unknown purposes',()=>{const g={type:'金额上限',category:'餐饮',scope:'个人',start:'2026-11-01',end:'2026-11-30',limit_amount:'100.00'};const a=[{type:'expense',date:'2026-11-03',ownership:'个人',category:'餐饮/正餐',amount_minor:2000},{type:'expense',date:'2026-11-03',ownership:'个人',category:'生活服务/美团订单（待细分）',amount_minor:5600}];assert.equal(goalStats(g,a,[],'2026-11-17').actual_amount,20);});

test('partial payment evidence does not replace the explicitly recorded purchase cost',()=>{const i={...item,id:'i',price:'100.00',bought_at:'2026-11-17'};const c=itemStats(i,[],'2026-11-17',[{item_id:'i',type:'付款',amount:'40.00',date:'2026-11-17'}]);assert.equal(c.net_cost,100);});
test('formatted numbers and checkboxes are normalized on Feishu reads',async()=>{const {env,tables}=fixture();tables.goals.push({record_id:'rectypes',fields:{名称:'类型验收',版本:'1','次数上限':'3','本期记录完整':'false'}});const r=await callLifeTool('get_finance_life',{module:'goals'},env,'owner');assert.equal(r.records[0].version,1);assert.equal(r.records[0].limit_count,3);assert.equal(r.records[0].coverage_confirmed,false);});
