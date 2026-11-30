import assert from 'node:assert/strict';
import test from 'node:test';
import {ClassificationError} from '../src/classification-model.mjs';
import {
  REIMBURSEMENT_TOOL, listReimbursements, planReimbursements,
  reimbursementAllocations, assertReimbursementCorrection,
} from '../src/reimbursements.mjs';

const user = 'example-owner';
const day = '2026-11-18';
const account = (id, ownership = 'private', owner_id = user) => ({data:{id, ownership, owner_id}});
const flow = (record_key, kind, amount_minor, extra = {}, envelope = {}) => ({
  record_key, version:1,
  data:{kind, amount_minor, date:day, mode:'detail', name:record_key, account_id:'personal', ...extra},
  ...envelope,
});
const ledger = (...flows) => ({
  active:{accounts:[account('personal'), account('joint','shared'), account('other','private','other-owner')], flows},
  batches:[], committed:new Set(),
});
const link = (record_key, role, amount_minor, extra = {}) => ({
  record_key, expected_version:1, role, amount_minor, ...extra,
});
const create = (links, extra = {}) => ({expected_version:0, counterparty:'示例甲', title:'代买用品', links, ...extra});
const replace = (row, links, extra = {}) => ({case_id:row.case_id, expected_version:row.version, links, ...extra});
const plan = async (state, request_id, ...operations) => planReimbursements({request_id, operations},state,user);
function audit(state, request_id, result, committed = true, tool = REIMBURSEMENT_TOOL) {
  state.batches.push({tool, request_id, result});
  if (committed) state.committed.add(request_id);
}
const conflicts = error => error instanceof ClassificationError && error.code === 'version_conflict';

test('audit-only case IDs are stable UUIDs and case snapshots omit computed fields', async () => {
  assert.equal(REIMBURSEMENT_TOOL,'manage_finance_reimbursements');
  const state = ledger(flow('purchase','expense',3200),flow('received','income',1700));
  const operations = [
    create([link('purchase','purchase',3000),link('received','received',1000)]),
    create([link('received','received',600)],{case_id:null,counterparty:'示例乙',title:undefined}),
  ];
  const result = planReimbursements({request_id:'synthetic-create',operations},state,user);
  assert.equal(result.status,'completed');
  assert.deepEqual(result,await plan(state,'synthetic-create',...operations));
  assert.deepEqual(Object.keys(result),['status','cases']);
  assert.equal(state.batches.length,0);
  const [a,b] = result.cases;
  assert.match(a.case_id,/^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[89ab][a-f\d]{3}-[a-f\d]{12}$/);
  assert.notEqual(a.case_id,b.case_id);
  assert.deepEqual(a,{case_id:a.case_id,version:1,counterparty:'示例甲',title:'代买用品',links:[
    {record_key:'purchase',version:1,role:'purchase',amount_minor:3000,title:'purchase',date:day},
    {record_key:'received',version:1,role:'received',amount_minor:1000,title:'received',date:day},
  ]});
  assert.equal(b.title,'示例乙');

  audit(state,'synthetic-create',result);
  const listed = listReimbursements(state,user);
  assert.equal(listed.status,'completed');
  assert.deepEqual(listed.summary,{receivable_minor:2000,payable_minor:600,open_count:2});
  assert.equal(listed.cases.find(row=>row.case_id===b.case_id).balance_minor,-600);
  assert.equal(listed.cases.find(row=>row.case_id===a.case_id).status,'open');
  assert.deepEqual(listed.rows.find(row=>row.record_key==='purchase'),{
    record_key:'purchase',version:1,title:'purchase',date:day,kind:'expense',amount_minor:3200,
    available_minor:200,roles:['purchase'],
  });
  assert.deepEqual(reimbursementAllocations(state).get('received'),{
    purchase_minor:0,received_minor:1600,returned_minor:0,merchant_refund_minor:0,
    case_ids:[a.case_id,b.case_id],
  });
});

test('confirmed snapshots supersede earlier versions without counting pending operations', async () => {
  const state = ledger(flow('purchase','expense',2000),flow('received','transfer_in',2000,{date:'2026-11-20'}));
  const first = await plan(state,'synthetic-first',create([link('purchase','purchase',2000)]));
  audit(state,'first',first);
  const [previous] = first.cases;
  const second = await plan(state,'synthetic-second',replace(previous,[
    link('purchase','purchase',2000),link('received','received',2000),
  ]));
  audit(state,'second',second,false);
  audit(state,'different-tool',second,true,'another_tool');
  assert.equal(listReimbursements(state,user).cases[0].version,1);
  state.committed.add('second');
  state.batches.reverse();
  const [settled] = listReimbursements(state,user).cases;
  assert.equal(settled.status,'settled');
  assert.equal(settled.balance_minor,0);
  assert.equal(settled.version,2);
  assert.equal(listReimbursements(state,user,'2026-11-19').cases[0].balance_minor,2000);
  assert.equal(reimbursementAllocations(state,'2026-11-19').has('received'),false);
  assert.equal(listReimbursements(state,user,'2026-11-17').cases.length,0);
  const removal = await plan(state,'synthetic-clear',replace(settled,[]));
  audit(state,'clear',removal);
  assert.equal(reimbursementAllocations(state).size,0);
  assert.equal(first.cases[0].links.length,1);
});

test('full-batch replacement validates against the final allocations across all cases', async () => {
  const state = ledger(flow('purchase','expense',2000));
  const first = await plan(state,'initial',create([link('purchase','purchase',1600)]),create([]));
  audit(state,'initial',first);
  const [a,b] = first.cases;
  await assert.rejects(plan(state,'too-high',replace(b,[link('purchase','purchase',500)])),conflicts);
  await assert.rejects(plan(state,'mixed',replace(b,[link('purchase','returned',400)])),conflicts);
  const moved = await plan(state,'move',replace(b,[link('purchase','purchase',2000)]),replace(a,[]));
  assert.equal(moved.cases[0].links[0].amount_minor,2000);
  const changedRole = await plan(state,'change-role',replace(b,[link('purchase','returned',2000)]),replace(a,[]));
  assert.equal(changedRole.cases[0].links[0].role,'returned');
  assert.equal(reimbursementAllocations(state).get('purchase').purchase_minor,1600);
  await assert.rejects(plan(state,'same-case',replace(a,[]),replace(a,[])),conflicts);
});

test('ledger versions must be current while saved linked metadata stays historical', async () => {
  const state = ledger(flow('purchase','expense',2000),flow('received','income',2000));
  const first = await plan(state,'first',create([link('purchase','purchase',2000)]));
  audit(state,'first',first);
  const [a] = first.cases;
  state.active.flows[0] = flow('purchase','expense',2000,{name:'updated title'},{version:2});
  const [fresh] = listReimbursements(state,user).cases;
  assert.equal(fresh.links[0].version,2);
  assert.equal(fresh.links[0].title,'updated title');
  assert.equal(a.links[0].version,1);
  assert.equal(a.links[0].title,'purchase');
  await assert.rejects(plan(state,'bad-flow',replace(a,[
    link('purchase','purchase',2000),link('received','received',2000),
  ])),error => conflicts(error) && error.details.conflicts[0].current_version === 2);
  await assert.rejects(plan(state,'bad-case',replace(a,[],{expected_version:2})),conflicts);
  await assert.rejects(plan(state,'unknown-case',{case_id:'missing',expected_version:1,links:[]}),conflicts);
  const updated = await plan(state,'change',replace(a,[link('purchase','purchase',2000,{expected_version:2})]));
  assert.equal(updated.cases[0].links[0].version,2);
});

test('a flow voided after selection reports the latest version as a conflict', async () => {
  const original = flow('voided','expense',2000,{}, {request_id:'import'});
  const voided = {...original,version:2,void:true,request_id:'void'};
  const state = ledger();
  state.all = {flows:[voided,original]};
  state.committed = new Set(['import','void']);
  await assert.rejects(plan(state,'stale-void',create([link('voided','purchase',1000)])),
    error => conflicts(error) && error.details.conflicts[0].current_version === 2);
  state.committed.delete('void');
  await assert.rejects(plan(state,'unverified-void',create([link('voided','purchase',1000)])),{code:'record_not_found'});
});

test('refunds must reference a purchase in the same case and respect its cumulative allocation', async () => {
  const state = ledger(flow('purchase','expense',2000),flow('refund-a','refund',500),flow('refund-b','refund',600),
    flow('received','income',1200),flow('returned','transfer_out',600));
  const refund = (key, amount, related_purchase_key = 'purchase') =>
    link(key,'merchant_refund',amount,{related_purchase_key});
  await assert.rejects(plan(state,'other-case',create([link('purchase','purchase',1000)]),
    create([refund('refund-a',500)])),conflicts);
  await assert.rejects(plan(state,'above-purchase',create([link('purchase','purchase',1000),
    refund('refund-a',500),refund('refund-b',600)])),conflicts);
  await assert.rejects(plan(state,'missing-reference',create([
    link('purchase','purchase',1000),link('refund-a','merchant_refund',500),
  ])),{code:'invalid_input'});
  const result = await plan(state,'partial-refund',create([link('purchase','purchase',1200),
    link('received','received',1200),refund('refund-a',500),refund('refund-b',100),link('returned','returned',600)]));
  audit(state,'partial-refund',result);
  const [row] = listReimbursements(state,user).cases;
  assert.equal(row.balance_minor,0);
  assert.equal(row.status,'settled');
  assert.equal(result.cases[0].links[2].related_purchase_key,'purchase');
  assert.deepEqual(row.links[2],{record_key:'refund-a',version:1,role:'merchant_refund',amount_minor:500,
    title:'refund-a',date:day,related_purchase_key:'purchase'});
});

test('eligibility requires valid directions, private detail accounts and real economic flows', async () => {
  const state = ledger(
    flow('purchase','expense',700,{classification:{products:[{line_id:'1',amount_minor:700,category_id:'food.meals'}]}}),
    flow('bad-direction','expense',700,{direction:'in'}),
    flow('shared','expense',700,{account_id:'joint'}),
    flow('other','expense',700,{account_id:'other'}),
    flow('summary','expense',700,{mode:'summary'}),
    flow('cash-only','expense',700,{statement_cash_only:true}),
    flow('unfunded','expense',700,{account_id:null,statement_scope:'private'}),
    flow('shared-scope','expense',700,{statement_scope:'shared'}),
    flow('shared-funding','expense',700,{statement_payer_shares:[{member_id:user,bps:5000},{member_id:'other-owner',bps:5000}]}),
    flow('edited','expense',700,{}, {_manual_amount:600}),
    flow('investment','investment_sell',700),
    flow('refund','refund',700),
  );
  const rows = listReimbursements(state,user).rows;
  assert.deepEqual(rows.map(row=>row.record_key).sort(),['purchase','refund']);
  assert.deepEqual(rows.find(row=>row.record_key==='purchase').roles,['purchase','returned']);
  assert.deepEqual(rows.find(row=>row.record_key==='refund').roles,['merchant_refund']);
  await assert.rejects(plan(state,'shared',create([link('shared','purchase',700)])),{code:'record_not_found'});
  await assert.rejects(plan(state,'direction',create([link('purchase','received',100)])),conflicts);
  await assert.rejects(plan(state,'decimals',create([link('purchase','purchase',1.5)])),{code:'invalid_input'});
  const partial = await plan(state,'partial',create([link('purchase','purchase',300)]));
  audit(state,'partial',partial);
  assert.equal(listReimbursements(state,user).rows.find(row=>row.record_key==='purchase').available_minor,400);
  assert.equal(state.active.flows[0].data.classification.products[0].amount_minor,700);
});

test('suggestions require unambiguous identity and amount or an explicit payment reference', async () => {
  const state = ledger(
    flow('purchase','expense',1400,{transaction_id:'purchase-proof'}),
    flow('second-purchase','expense',1000),
    flow('exact','transfer_in',1400,{counterparty:'示例甲'}),
    flow('possibly-related','income',1400,{counterparty:'示例甲的同事'}),
    flow('no-party','income',1400),
    flow('wrong-amount','transfer_in',1000,{counterparty:'示例甲'}),
    flow('reference','refund',150,{original_transaction_id:'purchase-proof'}),
  );
  const first = await plan(state,'suggest',create([link('purchase','purchase',1400)]));
  audit(state,'suggest',first);
  const [a] = first.cases;
  const suggestions = () => listReimbursements(state,user).suggestions;
  assert.deepEqual(suggestions().sort((a,b)=>a.record_key.localeCompare(b.record_key)),[
    {record_key:'exact',case_id:a.case_id,role:'received',amount_minor:1400},
    {record_key:'reference',case_id:a.case_id,role:'merchant_refund',amount_minor:150,related_purchase_key:'purchase'},
  ]);
  assert.equal(reimbursementAllocations(state).size,1);
  state.active.flows.push(flow('duplicate','income',1400,{merchant:'示例甲'}));
  assert.deepEqual(suggestions().map(row=>row.record_key),['reference']);
  state.active.flows.pop();
  const ambiguous = await plan(state,'suggest-ambiguous',create([link('second-purchase','purchase',1000)]));
  audit(state,'suggest-ambiguous',ambiguous);
  state.active.flows.push(flow('third-purchase','expense',1400));
  const sameOutstanding = await plan(state,'suggest-same',create([link('third-purchase','purchase',1400)]));
  audit(state,'suggest-same',sameOutstanding);
  assert.equal(suggestions().some(row=>row.record_key==='exact'),false);
});

test('suggestions omit transactions already linked to the matching case', async () => {
  const state = ledger(flow('purchase','expense',2000),flow('received','income',2000,{counterparty:'示例甲'}));
  const written = await plan(state,'partial-match',create([link('purchase','purchase',2000),link('received','received',1000)]));
  audit(state,'partial-match',written);
  const {rows,suggestions} = listReimbursements(state,user);
  assert.equal(rows.find(row=>row.record_key==='received').available_minor,1000);
  assert.deepEqual(suggestions,[]);
});

test('a merchant refund suggestion is omitted when its explicit reference matches two purchases', async () => {
  const state = ledger(
    flow('purchase-a','expense',2000,{payment_reference:'shared-proof'}),
    flow('purchase-b','expense',100,{payment_reference:'shared-proof'}),
    flow('refund','refund',200,{payment_reference:'shared-proof'}),
  );
  const written = await plan(state,'shared-reference',create([link('purchase-a','purchase',2000),link('purchase-b','purchase',100)]));
  audit(state,'shared-reference',written);
  assert.deepEqual(listReimbursements(state,user).suggestions,[]);
});

test('an explicit original statement event matches its funded purchase', async () => {
  const state = ledger(
    flow('statement:purchase-event','expense',500,{statement_event_id:'purchase-event'}),
    flow('statement:refund-event','refund',100,{statement_source:{original_event_id:'purchase-event'}}),
  );
  const written = await plan(state,'statement-refund',create([link('statement:purchase-event','purchase',500)]));
  audit(state,'statement-refund',written);
  assert.deepEqual(listReimbursements(state,user).suggestions,[{
    case_id:written.cases[0].case_id,record_key:'statement:refund-event',
    role:'merchant_refund',amount_minor:100,related_purchase_key:'statement:purchase-event',
  }]);
});

test('limits each audit commit to 50 operations and 100 submitted links', async () => {
  const flows = Array.from({length:101},(_,index)=>flow('row-'+index,'expense',50));
  const state = ledger(...flows);
  const empty = Array.from({length:51},()=>create([]));
  await assert.rejects(plan(state,'too-many-cases',...empty),{code:'invalid_input'});
  const links = flows.map(({record_key})=>link(record_key,'purchase',50));
  await assert.rejects(plan(state,'too-many-links',create(links.slice(0,60)),create(links.slice(60))),{code:'invalid_input'});
  const accepted = await plan(state,'at-limit',...empty.slice(0,49),create(links.slice(0,100)));
  assert.equal(accepted.cases.length,50);
  assert.equal(accepted.cases.at(-1).links.length,100);
});

test('linked corrections may change display metadata but preserve economic facts or require unlinking', async () => {
  const original = flow('purchase','expense',2000);
  const state = ledger(original);
  const first = await plan(state,'correction',create([link('purchase','purchase',1000)]));
  audit(state,'correction',first);
  assert.doesNotThrow(()=>assertReimbursementCorrection(state,original,{...original.data,name:'new title'}));
  assert.throws(()=>assertReimbursementCorrection(state,original,{...original.data,amount_minor:1999}),conflicts);
  assert.throws(()=>assertReimbursementCorrection(state,original,{...original.data,kind:'income'}),conflicts);
  assert.throws(()=>assertReimbursementCorrection(state,original,null),conflicts);
  const clear = await plan(state,'unlink',replace(first.cases[0],[]));
  audit(state,'unlink',clear);
  assert.doesNotThrow(()=>assertReimbursementCorrection(state,original,null));
});
