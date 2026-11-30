import assert from 'node:assert/strict';
import test from 'node:test';
import {buildReimbursementMatches} from '../src/reimbursement-matching.mjs';

const row=(key,kind,amount_minor,extra={})=>({
  record_key:key,version:1,kind,amount_minor,available_minor:amount_minor,
  date:'2026-11-08',roles:kind==='expense'?['purchase','returned']:kind==='refund'?['merchant_refund']:['received'],...extra
});
const receipt={platform:'wechat',source_account:'test-one'};
const payment=row('purchase','expense',30000,{merchant:'器材工作室',statement_source:{...receipt,transaction_id:'pay-1'}});
const repayment=(key,amount,extra={})=>row(key,'transfer_in',amount,{counterparty:'第三方',description:'器材工作室报销',
  statement_source:{...receipt,reimbursement_reference:'pay-1',reimbursement_reference_kind:'transaction',
    reimbursement_counterparty:'实际委托人',reimbursement_amount_minor:amount,reimbursement_purchase_minor:30000,
    verified_reimbursement:true,...extra}});

test('proof matches a third-party partial repayment and merges two proven installments',async()=>{
  const a=repayment('part-a',11000),b=repayment('part-b',7000);
  const r=await buildReimbursementMatches({flows:[b,payment,a],focusKeys:[a.record_key]});
  assert.equal(r.automatic.length,1);
  assert.deepEqual(r.automatic[0].operations[0].links.map(l=>l.amount_minor).sort((a,b)=>a-b),[7000,11000,30000]);
  assert.equal(r.automatic[0].difference_minor,12000);
  assert.equal(r.automatic[0].operations[0].counterparty,'实际委托人');
});

test('unverified cross-name, cross-amount evidence is a review and keeps a stable ID across version changes',async()=>{
  const r=repayment('unverified',12000,{verified_reimbursement:false});
  const initial=await buildReimbursementMatches({flows:[payment,r]});
  const changed=await buildReimbursementMatches({flows:[payment,{...r,version:2}]});
  assert.equal(initial.automatic.length,0);
  assert.equal(initial.review[0].id,changed.review[0].id);
  assert.equal(initial.review[0].difference_minor,18000);
  const dismissed=await buildReimbursementMatches({flows:[payment,r],dismissed:initial.review.map(g=>g.id)});
  assert.equal(dismissed.review.length,0);
});

test('identical reference strings across accounts never establish the same payment',async()=>{
  const r=repayment('other-account',30000,{source_account:'different'});
  const result=await buildReimbursementMatches({flows:[payment,r]});
  assert.equal(result.automatic.length,0);
  assert.ok(result.review.length);
});

test('overpayment and unknown private funding are not automatic',async()=>{
  const a=repayment('big',18000),b=repayment('also-big',17000);
  const over=await buildReimbursementMatches({flows:[a,payment,b]});
  assert.equal(over.automatic.length,0);
  assert.equal(over.review.filter(g=>g.reason_codes.includes('competing')).length,2);
  const funding=await buildReimbursementMatches({flows:[a,{...payment,roles:[],available_minor:0}]});
  assert.equal(funding.automatic.length,0);
  assert.deepEqual(funding.review[0].operations,[]);
});

test('confirmed prepayment is suggested for a later purchase without a verified reference',async()=>{
  const advance=row('prepay','transfer_in',5000,{available_minor:0,description:'代购器材工作室配件'});
  const c={case_id:'open-advance',version:1,counterparty:'示例人',title:'器材工作室配件',balance_minor:-5000,
    links:[{record_key:advance.record_key,role:'received',amount_minor:5000,date:advance.date}]};
  const result=await buildReimbursementMatches({flows:[advance,payment],cases:[c],focusKeys:[payment.record_key]});
  assert.equal(result.automatic.length,0);
  assert.equal(result.review[0].operations[0].links.at(-1).amount_minor,5000);
});

test('two proven partial merchant refunds attach to a fully assigned original',async()=>{
  const allocated={...payment,available_minor:0,statement_event_id:'prior-event'};
  const c={case_id:'full-case',version:1,counterparty:'示例人',title:'代买',balance_minor:30000,
    links:[{record_key:allocated.record_key,role:'purchase',amount_minor:30000,date:allocated.date}]};
  const refund=(id,amount)=>row(id,'refund',amount,{statement_source:{...receipt,original_event_id:'prior-event',verified_original:true}});
  const result=await buildReimbursementMatches({flows:[allocated,refund('refund-1',5000),refund('refund-2',10000)],cases:[c]});
  assert.equal(result.automatic.length,1);
  assert.equal(result.automatic[0].difference_minor,15000);
  assert.equal(result.automatic[0].operations[0].expected_version,1);
});

test('ordinary matching names and equal amounts remain review only; internal transfers are excluded',async()=>{
  const a=repayment('plain',30000);
  const result=await buildReimbursementMatches({flows:[payment,{...a,statement_source:{},counterparty:payment.merchant},
    {...a,record_key:'credit-card',description:'信用卡还款'}]});
  assert.equal(result.automatic.length,0);
  assert.equal(result.review.length,1);
  assert.ok(result.review[0].transactions.every(t=>t.record_key!=='credit-card'));
});
