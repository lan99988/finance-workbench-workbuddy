import test from 'node:test';
import assert from 'node:assert/strict';
import {planFinanceClassifications} from '../src/classification-ledger.mjs';
import {classificationInbox,classificationMatcher} from '../src/classification-rules.mjs';

const owner = 'owner';
const products = [
  {line_id:'coffee',name:'咖啡',amount_minor:800,verified:true},
  {line_id:'tissue',name:'纸巾',amount_minor:400,verified:true},
];
const productChoices = products.map(({verified,...line},index)=>({
  ...line,category_id:index===0?'food.drinks':'home.cleaning',
}));

function rule(id,scope,mode,category_id,evidence) {
  return {id,scope,mode,enabled:true,...evidence,
    observations:[{request_id:'training',record_key:id,version:2,category_id}]};
}

function preferences(...rules) {
  return {version:1,state:{categories:[],rules,retractions:[]}};
}

function fixture(data={},original={}) {
  const row = {record_key:'flow',version:1,request_id:'import',_storage_key:'import.flow',
    _record_id:'recFlow',original,data:{account_id:'cash',kind:'expense',mode:'detail',
      date:'2026-11-18',amount_minor:1200,merchant:'小店',...data}};
  const state = {pending:[],batches:[{request_id:'import',status:'completed',expected:[],
    attachments:[{file_token:'proof'}]}],active:{flows:[row],accounts:[
      {data:{id:'cash',ownership:'private',owner_id:owner}},
    ]},all:{flows:[row]}};
  return {row,state};
}

function apply(state,snapshot,fields={}) {
  return planFinanceClassifications({request_id:'apply',items:[{record_key:'flow',expected_version:1,
    use_learned_rule:true,learn:'none',...fields}]},state,owner,snapshot);
}

const productRule = rule('coffee','product','auto','food.drinks',{product:'咖啡'});
const tissueRule = rule('tissue','product','auto','home.cleaning',{product:'纸巾'});
const exactRule = rule('exact','merchant_purpose','auto','food.meals',{merchant:'小店',purpose:'生日聚餐'});
const fixedRule = rule('fixed','merchant','fixed_merchant','home.household',{merchant:'小店'});
const suggestionRule = rule('hint','merchant','suggest','food.meals',{merchant:'小店'});

test('learned apply uses the inbox match for a verified original product without recording observations',()=>{
  const {row,state} = fixture({}, {products:[products[0]]});
  const snapshot = preferences(productRule);
  const automatic = classificationMatcher(snapshot)(row.data,row.original).automatic;
  const inbox = classificationInbox(state,owner,{},snapshot);
  assert.deepEqual(inbox.rows[0].learned_classification,automatic);
  assert.equal(automatic.category_id,'food.drinks');
  assert.equal(classificationInbox(state,'outsider',{},snapshot).total,0);

  const {planned:[saved],result} = apply(state,snapshot);
  assert.deepEqual(saved.data,{...row.data,classification:automatic});
  assert.equal(saved.data.classification.source,'habit');
  assert.equal(saved.original,row.original);
  assert.equal(saved.previous_storage_key,row._storage_key);
  assert.deepEqual(saved.attachments,[{file_token:'proof'}]);
  assert.deepEqual(result.classification_learning.records,[{record_key:'flow',version:2,observations:[]}]);
});

test('learned apply validates a complete product allocation by line and stores server ordering',()=>{
  const {row,state} = fixture({products});
  const snapshot = preferences(productRule,tissueRule);
  const requestProducts = [...productChoices].reverse();
  const automatic = classificationMatcher(snapshot)(row.data,row.original).automatic;
  const {planned:[saved]} = apply(state,snapshot,{category_id:null,products:requestProducts});
  assert.deepEqual(saved.data.classification,automatic);
  assert.deepEqual(saved.data.classification.products.map(line=>line.line_id),['coffee','tissue']);
  for (const fields of [
    {category_id:'food.drinks'},
    {products:[{...productChoices[0],category_id:'food.meals'},productChoices[1]]},
  ]) {
    assert.throws(()=>apply(state,snapshot,fields),{code:'learned_rule_mismatch'});
  }
  for (const invalid of [
    [productChoices[0]],
    [{...productChoices[0],name:'拿铁'},productChoices[1]],
    [{...productChoices[0],amount_minor:799},productChoices[1]],
    [{...productChoices[0],line_id:'other'},productChoices[1]],
  ]) {
    assert.throws(()=>apply(state,snapshot,{products:invalid}),{code:'unverified_allocation'});
  }
});

test('learned apply accepts only the current matcher result for purpose and explicit merchant rules',()=>{
  const {state} = fixture({purpose:'生日聚餐'});
  assert.equal(apply(state,preferences(exactRule,fixedRule),{category_id:'food.meals'})
    .planned[0].data.classification.rule_id,'exact');
  assert.throws(()=>apply(state,preferences(exactRule,fixedRule),{category_id:'home.household'}),
    {code:'learned_rule_mismatch'});
  const noPurpose = fixture().state;
  assert.equal(apply(noPurpose,preferences(exactRule,fixedRule)).planned[0].data.classification.rule_id,'fixed');
  assert.throws(()=>apply(noPurpose,preferences(exactRule),{purpose:'生日聚餐'}),{code:'learned_rule_unavailable'});
  assert.throws(()=>apply(noPurpose,preferences(fixedRule),{products:productChoices}),{code:'learned_rule_mismatch'});
});

test('inbox and learned apply distinguish merchant suggestions, ambiguous evidence and existing classifications',()=>{
  const {state} = fixture();
  const snapshot = preferences(suggestionRule);
  const [row] = classificationInbox(state,owner,{},snapshot).rows;
  assert.equal(row.learned_classification,null);
  assert.equal(row.suggestion.source,'merchant_suggestion');
  assert.throws(()=>apply(state,snapshot),{code:'learned_rule_unavailable'});

  const ambiguous = {...productRule,observations:[...productRule.observations,
    {request_id:'conflict',record_key:'other',version:2,category_id:'home.cleaning'}]};
  for (const [data,rules] of [
    [{products:[products[0]]},[ambiguous]],
    [{products},[productRule,fixedRule]],
    [{products,amount_minor:1199},[productRule,tissueRule]],
    [{classification:{source:'manual',category_id:'food.meals'}},[fixedRule]],
    [{category:'餐饮'},[fixedRule]],
  ]) {
    const {state} = fixture(data);
    const snapshot = preferences(...rules);
    const [row] = classificationInbox(state,owner,{include_classified:true},snapshot).rows;
    assert.equal(row.learned_classification,null);
    assert.throws(()=>apply(state,snapshot),{code:'learned_rule_unavailable'});
  }
});

test('learned apply requires an explicit no-learning option and retains optimistic version checks',()=>{
  const {state} = fixture();
  const snapshot = preferences(fixedRule);
  for (const learn of [undefined,'default','fixed_merchant']) {
    assert.throws(()=>apply(state,snapshot,{learn,category_id:'home.household'}),{code:'invalid_input'});
  }
  assert.throws(()=>apply(state,snapshot,{expected_version:2}),{code:'version_conflict'});
  const manual = planFinanceClassifications({request_id:'manual',items:[
    {record_key:'flow',expected_version:1,category_id:'food.meals',purpose:'聚餐'},
  ]},state,owner,snapshot);
  assert.equal(manual.planned[0].data.classification.source,'manual');
  assert.equal(manual.planned[0].data.classification.purpose,'聚餐');
  assert.equal(manual.result.classification_learning.records[0].observations.length,2);
});

test('aborted audit versions cannot be used as classification targets or undo history',()=>{
  const {row,state} = fixture();
  state.batches.push({request_id:'aborted',status:'aborted',source_agent:'workbuddy',expected:[]});
  const abandoned = {...row,version:2,request_id:'aborted',_storage_key:'aborted.flow',void:true};
  state.all.flows.push(abandoned);
  state.active.flows = [];
  const snapshot = preferences(fixedRule);
  assert.throws(()=>apply(state,snapshot),{code:'record_not_found'});

  const current = {...row,version:3,request_id:'confirmed',_storage_key:'confirmed.flow',
    previous_storage_key:abandoned._storage_key,classification_source_request_id:'aborted'};
  state.batches.push({request_id:'confirmed',status:'completed',expected:[],
    result:{classification_action:'apply'}});
  state.active.flows = [current];
  state.all.flows.push(current);
  assert.equal(classificationInbox(state,owner,{},snapshot).rows[0].source.agent,null);
  assert.throws(()=>planFinanceClassifications({request_id:'undo',original_request_id:'confirmed',
    items:[{record_key:'flow',expected_version:3}]},state,owner,snapshot),{code:'invalid_undo'});
});
