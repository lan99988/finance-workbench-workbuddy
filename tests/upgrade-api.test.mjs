import test from 'node:test';
import assert from 'node:assert/strict';
import {callClassification, isClassificationRoute, authorizeFinanceWrite} from '../src/upgrade-api.mjs';
const url='https://private.example/v1/finance/classifications/apply';
test('only matching site origin can write through browser routes',()=>{
 const request=(origin,method='POST')=>new Request(url,{method,headers:origin?{Origin:origin}:{}});
 assert.equal(authorizeFinanceWrite(request('https://another.example')),false);
 assert.equal(authorizeFinanceWrite(request()),false);
 assert.equal(authorizeFinanceWrite(request('https://private.example')),true);
 assert.equal(authorizeFinanceWrite(request(undefined,'GET')),true);
 assert.equal(isClassificationRoute(new URL(url)),true);
 assert.equal(isClassificationRoute(new URL(url+'/other')),false);
});
test('MCP maps public operation to the same classification route',async()=>{
 const input={request_id:'same-original-request',items:[{record_key:'f',expected_version:1,category_id:'food'}]};
 const out=await callClassification('classify_finance_entries',input,async request=>{
  assert.equal(new URL(request.url).pathname,'/v1/finance/classifications/apply');
  assert.deepEqual(await request.json(),input);
  return Response.json({status:'completed'});
 });
 assert.equal(out.status,'completed');
});

import {classificationTotals,nativeCategoryRollups} from '../src/classification-chart.mjs';
import {applyFeishuClassification} from '../src/feishu-classification.mjs';
test('monthly chart uses verified split once and ignores unbalanced split',()=>{
 const row={kind:'expense',included:true,category:'账单原类',amount_minor:1500};
 assert.deepEqual(classificationTotals([{...row,category_parts:[
  {category_label:'甲',amount_minor:1200},{category_label:'乙',amount_minor:300}
 ]},{...row,category_parts:[{category_label:'遗漏',amount_minor:1499}]}]),[
  {label:'账单原类',amount_minor:1500},{label:'甲',amount_minor:1200},{label:'乙',amount_minor:300}
 ]);
 const [rollup]=nativeCategoryRollups([{table:'activities',fields:{月份:'2026-11',状态:'active',本月标记:'是',收支类型:'expense',纳入统计:'是',分类:'账单原类',金额分:1500}}]);
 assert.equal(rollup.fields.状态,'分类汇总');
 assert.equal(rollup.fields.纳入统计,'否');
});
test('Feishu callback uses bound display row and one stable original version',async()=>{
 const recordId='recAbc123';const expected={record_key:'f010',expected_version:3,category_id:'ch',learn:'default'};
 const env={OWNER_ID:'owner',FINANCE_DISPLAY_TABLE_IDS:'{"activities":"tblDisplay"}',FINANCE_SOURCE_AGENT:'feishu_category'};
 const fields={正文:'{"owner_id":"owner","projection":true}',记录键:'activity:f010',收支类型:'expense',统计层级:'detail',流水版本:3,选择分类:'一级 → 二级'};
 const idempotency=[];
 const args={env,user:'owner',apiFor:{tablesPath:'/tables',async request(path,options){
   assert.equal(path,'/tables/tblDisplay/records/'+recordId);
   if(options)assert.deepEqual(options.json,{fields:{分类处理:'已保存'}});
   return {record:{record_id:recordId,fields}};
 }},callClassification:async (name,input)=>{
  if(name==='get_finance_classification_preferences')return {status:'completed',categories:[{id:'p',name:'一级'},{id:'ch',name:'二级',parent_id:'p'}]};
  assert.equal(name,'classify_finance_entries');assert.deepEqual(input.items,[expected]);idempotency.push(input.request_id);return {status:'completed'};
 }};
 assert.equal((await applyFeishuClassification(recordId,args)).status,'completed');
 assert.equal((await applyFeishuClassification(recordId,args)).status,'completed');
 assert.equal(idempotency[0],idempotency[1]);
 assert.equal((await applyFeishuClassification(recordId,{...args,env:{...env,FINANCE_SOURCE_AGENT:'workbuddy'}})).status,'forbidden');
});
