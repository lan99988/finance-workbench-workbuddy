import {
  categorySelection,check,classificationCategories,currentClassification,
  financeProductEvidence,isClassifiable,splitProducts,validateApply,
} from './classification-model.mjs';
import {classificationMatcher,planClassificationLearning} from './classification-rules.mjs';
import {reimbursementAllocations} from './reimbursements.mjs';

function lineage(target,byStorage,batches) {
  let cursor = target;
  let source = target;
  while (cursor) {
    const batch = batches.get(cursor.request_id);
    const expected = batch?.expected.find(row=>row.storage_key===cursor._storage_key);
    const attachments = expected?.attachments ?? batch?.attachments ?? [];
    source = cursor;
    if (attachments.length || cursor.classification_source_record_id) {
      return {attachments:attachments.map(file=>({file_token:file.file_token})),
        classification_source_record_id:cursor.classification_source_record_id ?? cursor._record_id,
        classification_source_request_id:cursor.classification_source_request_id ?? cursor.request_id};
    }
    const previous = byStorage.get(cursor.previous_storage_key);
    if (!previous || previous.version>=cursor.version || previous.record_key!==cursor.record_key) break;
    cursor = previous;
  }
  return {attachments:[],classification_source_record_id:source._record_id,classification_source_request_id:source.request_id};
}

function validateLearnedSelection(item,automatic,total,categories) {
  const details = {record_key:item.record_key};
  check(automatic?.source==='habit','learned_rule_unavailable','该流水当前没有可应用的分类习惯。',details);
  check(!Object.hasOwn(item,'category_id') || item.category_id===automatic.category_id,
    'learned_rule_mismatch','流水分类与当前分类习惯不一致。',details);
  if (item.products) {
    check(automatic.products,'learned_rule_mismatch','当前分类习惯没有商品拆分。',details);
    const products = splitProducts(item.products,automatic.products,total,categories);
    const categoryByLine = new Map(automatic.products.map(line=>[line.line_id,line.category_id]));
    check(products.every(line=>line.category_id===categoryByLine.get(line.line_id)),
      'learned_rule_mismatch','商品分类与当前分类习惯不一致。',details);
  }
}

export function planFinanceClassifications(args,state,user,snapshot,reimbursementHolds=new Set()) {
  validateApply(args);
  const undo = Boolean(args.original_request_id);
  const categories = classificationCategories(snapshot.state.categories);
  const byKey = new Map(state.active.flows.map(row=>[row.record_key,row]));
  const accounts = new Map(state.active.accounts.map(row=>[row.data.id,row.data]));
  const pending = new Set(state.pending);
  const batches = new Map(state.batches.filter(batch=>batch.status!=='aborted' && !pending.has(batch.request_id))
    .map(batch=>[batch.request_id,batch]));
  const byStorage = new Map();
  const voided = new Map();
  for (const row of state.all.flows) {
    if (!batches.has(row.request_id)) continue;
    byStorage.set(row._storage_key,row);
    if (row.void && row.version > (voided.get(row.record_key)?.version??0)) {
      voided.set(row.record_key,row);
    }
  }
  const allocations=reimbursementAllocations(state);
  const selected = args.items.map(item=>{
    const target = byKey.get(item.record_key) ?? voided.get(item.record_key);
    check(target && isClassifiable(target,accounts.get(target.data.account_id),user),'record_not_found','流水不存在或不属于可分类的本人支出明细。');
    const allocation=allocations.get(item.record_key);
    const other=(allocation?.purchase_minor??0)+(allocation?.returned_minor??0);
    check(undo||other<target.data.amount_minor||!other,'reimbursement_in_use','整笔已用于代买结算，不能作为本人消费分类。');
    check(undo||!other||(!item.products&&!item.use_learned_rule&&item.learn!=='fixed_merchant'),
      'reimbursement_in_use','含代买的流水只能为本人承担部分选择整笔标签。');
    return {item,target,other};
  });
  const conflicts = selected.filter(({item,target})=>target.void || target.version!==item.expected_version ||
    (undo&&target.request_id!==args.original_request_id)).map(({item,target})=>({
    record_key:item.record_key,expected_version:item.expected_version,current_version:target.version,
    current:target.void?null:currentClassification(target.data,categories),
  }));
  check(!conflicts.length,'version_conflict','流水已有新版本，请根据最新分类重新核对。',{conflicts});
  if (undo) {
    const original = batches.get(args.original_request_id);
    check(original?.result?.classification_action==='apply','invalid_undo','仅可撤销已提交的分类批次。');
  }
  const planned = [];
  const learning = [];
  const items = [];
  let match;
  for (const {item,target,other} of selected) {
    const {record_key} = item;
    const version = target.version+1;
    const data = {...target.data};
    let observations = [];
    if (undo) {
      const prior = byStorage.get(target.previous_storage_key);
      check(prior?.record_key===record_key&&prior.version+1===target.version,
        'invalid_undo','缺少该笔流水的有效原分类版本。');
      if (Object.hasOwn(prior.data,'classification')) data.classification = prior.data.classification;
      else delete data.classification;
    } else if (item.use_learned_rule) {
      check(!reimbursementHolds.has(record_key),'reimbursement_in_use','请先核对代买或报销，再应用分类习惯。');
      match ??= classificationMatcher(snapshot);
      const {automatic} = match(data,target.original);
      validateLearnedSelection(item,automatic,data.amount_minor,categories);
      data.classification = automatic;
    } else {
      const evidence = financeProductEvidence(data,target.original);
      const productEvidence = evidence.complete?evidence.products:[];
      const products = item.products ? splitProducts(item.products,productEvidence,data.amount_minor,categories) : null;
      const classification = {
        source:'manual',
        ...(item.category_id ? categorySelection(categories,item.category_id) : {category_id:null}),
        ...(products ? {products} : {}),
        ...(item.purpose ? {purpose:item.purpose} : {}),
      };
      data.classification = classification;
      if(!other&&!reimbursementHolds.has(record_key))observations = planClassificationLearning(item,data,classification,productEvidence);
    }
    const original = target.original;
    const provenance = lineage(target,byStorage,batches);
    planned.push({table:'flows',record_key,data,version,previous_storage_key:target._storage_key,
      ...(original===undefined?{}:{original}),
      reason:undo?'撤销分类':(item.use_learned_rule?'应用分类习惯':'人工确认分类'),
      ...provenance});
    learning.push({record_key,version,observations});
    const current = currentClassification(data,categories);
    items.push({record_key,version,category_id:current?.category_id??null,current});
  }
  return {planned,result:{status:'completed',items,classification_action:undo?'undo':'apply',
    classification_learning:{records:learning,...(undo?{undo_of:args.original_request_id}:{})}}};
}
