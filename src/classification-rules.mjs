import {
  categorySelection,check,classificationCategories,currentClassification,hasFullAllocation,
  financeProductEvidence,isClassifiable,legacyCategory,normalizeMatch,purposefulMatch,requiredString,strictFields,
  stringValue,verifiedStatementRecordUrl,
} from './classification-model.mjs';
import {feishuRecordUrl} from './feishu.mjs';
import {reimbursementAllocations} from './reimbursements.mjs';

const emptyState = () => ({categories:[],rules:[],retractions:[]});
const initial = () => ({version:0,state:emptyState()});
const COMMIT_ATTEMPTS = 6;

function ownerOnly(env,user) {
  check(env.OWNER_ID,'setup_required','请先绑定私人台账维护人。');
  check(user && env.OWNER_ID === user,'forbidden','当前用户无权访问私人分类偏好。');
}
function database(env,user) {
  ownerOnly(env,user);
  check(env.DB,'setup_required','分类偏好存储尚未初始化。');
  return env.DB;
}
function sorted(value) {
  if (Array.isArray(value)) return value.map(sorted);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key=>[key,sorted(value[key])]));
  }
  return value;
}
async function digest(value) {
  const data = new TextEncoder().encode(JSON.stringify(sorted(value)));
  const bytes = await crypto.subtle.digest('SHA-256',data);
  return Array.from(new Uint8Array(bytes),byte=>byte.toString(16).padStart(2,'0')).join('');
}
function deserialize(row) {
  return row ? {version:row.version,state:JSON.parse(row.state_json)} : initial();
}
function latest(db,user) {
  return db.prepare('SELECT version,state_json FROM finance_classification_preferences WHERE owner_id=? ORDER BY version DESC LIMIT 1').bind(user).first();
}
export async function readClassificationState(env,user) {
  return deserialize(await latest(database(env,user),user));
}
const retractionKey = (requestId,recordKey) => JSON.stringify([requestId,recordKey]);

function visibleRule(rule,retractions,version) {
  const byFlow = new Map();
  for (const record of rule.observations) {
    if (retractions.has(retractionKey(record.request_id,record.record_key))) continue;
    const prior = byFlow.get(record.record_key);
    if (!prior || prior.version < record.version) {
      byFlow.set(record.record_key,{version:record.version,categories:new Set([record.category_id])});
    } else if (prior.version===record.version) prior.categories.add(record.category_id);
  }
  const categories = [...new Set([...byFlow.values()].flatMap(record=>[...record.categories]))];
  const category_id = rule.category_override ?? (categories.length===1 ? categories[0] : null);
  const ruleState = !rule.enabled ? 'disabled' : category_id ? 'active' : categories.length ? 'conflict' : 'inactive';
  const {id,scope,mode,merchant,product,variant,purpose,enabled} = rule;
  return {id,version,scope,mode,merchant,product,variant,purpose,category_id,enabled,state:ruleState,category_ids:categories};
}
function visible(snapshot) {
  const {version,state} = snapshot;
  const retractions = new Set(state.retractions);
  return {status:'completed',version,categories:classificationCategories(state.categories),
    rules:state.rules.map(rule=>visibleRule(rule,retractions,version)).filter(rule=>rule.state!=='inactive')};
}
export async function getClassificationPreferences(env,user) {
  return visible(await readClassificationState(env,user));
}

async function commit(env,user,operation,args,edit) {
  const db = database(env,user);
  const fingerprint = await digest(args);
  for (let attempt=0; attempt<COMMIT_ATTEMPTS; attempt++) {
    const original = await db.prepare(
      'SELECT version,state_json,fingerprint FROM finance_classification_preferences WHERE owner_id=? AND operation=? AND request_id=?'
    ).bind(user,operation,args.request_id).first();
    if (original) {
      check(original.fingerprint===fingerprint,'request_conflict','同一请求号须保持原操作及参数。');
      return {...deserialize(original),replayed:true};
    }
    const {state,version} = deserialize(await latest(db,user));
    if (args.expected_version !== undefined) {
      check(args.expected_version===version,'version_conflict','分类偏好已有更新。',{current_version:version});
    }
    await edit(state);
    // A single statement checks the latest version and appends the operation and its
    // result together. A lost response is resolved by the request lookup above.
    const saved = await db.prepare(
      'INSERT INTO finance_classification_preferences(owner_id,version,operation,request_id,fingerprint,state_json) '+
      'SELECT ?,?,?,?,?,? WHERE COALESCE((SELECT MAX(version) FROM finance_classification_preferences WHERE owner_id=?),0)=? '+
      'ON CONFLICT DO NOTHING'
    ).bind(user,version+1,operation,args.request_id,fingerprint,JSON.stringify(state),user,version).run();
    if (saved.meta?.changes===1) return {state,version:version+1};
  }
  check(false,'preferences_busy','分类偏好正在更新，请使用原请求号再核对。');
}

export async function manageClassificationPreferences(env,user,args) {
  strictFields(args,['request_id','expected_version','action','rule_id','category_id','enabled','category'],'分类偏好请求');
  requiredString(args.request_id,'request_id');
  check(Number.isSafeInteger(args.expected_version)&&args.expected_version>=0,'invalid_input','需要当前分类偏好版本。');
  check(['update_rule','save_category'].includes(args.action),'invalid_input','分类偏好操作无效。');
  const saved = await commit(env,user,'preferences',args,state=>{
    const categories = classificationCategories(state.categories);
    if (args.action==='update_rule') {
      strictFields(args,['request_id','expected_version','action','rule_id','category_id','enabled'],'规则更新请求');
      const rule = state.rules.find(row=>row.id===args.rule_id);
      check(rule,'rule_not_found','分类规则不存在。');
      check(Object.hasOwn(args,'enabled')||Object.hasOwn(args,'category_id'),'invalid_input','需要状态或分类。');
      if (Object.hasOwn(args,'enabled')) {
        check(typeof args.enabled==='boolean','invalid_input','enabled 须为布尔值。');
        rule.enabled=args.enabled;
      }
      if (Object.hasOwn(args,'category_id')) {
        rule.category_override=args.category_id===null ? null : categorySelection(categories,args.category_id).category_id;
      }
      return;
    }
    strictFields(args,['request_id','expected_version','action','category'],'标签更新请求');
    const category = args.category;
    strictFields(category,['id','name','parent_id'],'标签');
    requiredString(category.id,'标签 ID',100);
    requiredString(category.name,'标签名称',40);
    check(/^custom[.][a-z0-9][a-z0-9._-]*$/.test(category.id),'invalid_category','自定义标签 ID 须以 custom. 开头。');
    const parent = category.parent_id===null ? null : categories.find(row=>row.id===category.parent_id && !row.parent_id);
    check(category.parent_id===null || parent && parent.id!==category.id,'invalid_category','上级标签须为一级分类。');
    const old = state.categories.find(row=>row.id===category.id);
    check(!old || Boolean(old.parent_id)===Boolean(category.parent_id),'invalid_category','已保存标签的级别不可更改。');
    check(!categories.some(row=>row.id!==category.id&&row.parent_id===category.parent_id&&
      normalizeMatch(row.name)===normalizeMatch(category.name)),'invalid_category','同级已存在相同名称。');
    if (old) Object.assign(old,category);
    else state.categories.push(category);
  });
  return {...visible(saved),request_id:args.request_id,...(saved.replayed?{replayed:true}:{})};
}

function ruleIdentity(scope,{merchant,product,variant,purpose}) {
  return [scope,normalizeMatch(merchant),normalizeMatch(product),normalizeMatch(variant),purposefulMatch(purpose)];
}
function observation(scope,mode,category_id,data,line = null,purpose = null) {
  const merchant = scope==='product' ? null : data.merchant;
  if (scope!=='product'&&!normalizeMatch(merchant)) return null;
  return {scope,mode,category_id,merchant,product:line?.name??null,variant:line?.variant??null,purpose};
}

// A manual choice is the evidence for the category. The product identity itself
// comes from the verified source row, never from a merchant or generic listing.
export function planClassificationLearning(item,data,classification,products) {
  if (item.learn==='none') return [];
  if (item.learn==='fixed_merchant') {
    const category_id = classification.category_id ?? classification.products?.[0]?.category_id;
    check(category_id && (!classification.products || classification.products.every(line=>line.category_id===category_id)),
      'invalid_input','商户固定规则需要一个完整付款分类。');
    const fixed = observation('merchant','fixed_merchant',category_id,data);
    check(fixed,'invalid_input','商户固定规则需要实际商户名。');
    return [fixed];
  }
  if (classification.products) {
    return classification.products.map(line=>observation('product','auto',line.category_id,data,line));
  }
  const category_id = classification.category_id;
  if (products.length===1) return [observation('product','auto',category_id,data,products[0])];
  const purpose = item.purpose ?? data.purpose;
  const exact = purposefulMatch(purpose) && purposefulMatch(purpose)!==normalizeMatch(data.merchant)
    ? observation('merchant_purpose','auto',category_id,data,null,purpose) : null;
  const hint = observation('merchant','suggest',category_id,data);
  return [exact,hint].filter(Boolean);
}

export async function saveClassificationLearning(env,user,requestId,learning) {
  if (!learning || (!learning.records.some(record=>record.observations.length) && !learning.undo_of)) {
    return {status:'not_requested'};
  }
  const operation = learning.undo_of ? 'undo' : 'apply';
  const saved = await commit(env,user,operation,{request_id:requestId,learning},async state=>{
    if (learning.undo_of) {
      for (const {record_key} of learning.records) {
        const ref = retractionKey(learning.undo_of,record_key);
        if (!state.retractions.includes(ref)) state.retractions.push(ref);
      }
      return;
    }
    const rules = new Map(state.rules.map(rule=>[rule.id,rule]));
    for (const {record_key,version,observations} of learning.records) {
      for (const {category_id,...candidate} of observations) {
        const id = 'rule.' + await digest([candidate.mode,...ruleIdentity(candidate.scope,candidate)]);
        let rule = rules.get(id);
        if (!rule) {
          rule = {id,...candidate,enabled:true,category_override:null,observations:[]};
          state.rules.push(rule);
          rules.set(id,rule);
        }
        rule.observations.push({request_id:requestId,record_key,version,category_id});
      }
    }
  });
  return {status:'completed',version:saved.version};
}

export async function suppressReimbursementLearning(env,user,request_id,refs) {
  if(!refs?.length)return {status:'not_requested'};
  await commit(env,user,'undo',{request_id,reimbursement:refs},state=>{
    const existing=new Set(state.retractions);
    for(const ref of refs){
      const key=retractionKey(ref.request_id,ref.record_key);
      if(!existing.has(key)){state.retractions.push(key);existing.add(key);}
    }
  });
  return {status:'completed'};
}

function matchingRules(snapshot) {
  const preferences = visible(snapshot);
  const categories = preferences.categories;
  const rules = new Map(preferences.rules.filter(rule=>rule.state==='active').map(rule=>[
    JSON.stringify([rule.mode,...ruleIdentity(rule.scope,rule)]),rule,
  ]));
  function find(scope,mode,value) {
    const rule = rules.get(JSON.stringify([mode,...ruleIdentity(scope,value)]));
    return rule && {...categorySelection(categories,rule.category_id),rule_id:rule.id,
      source:mode==='suggest'?'merchant_suggestion':'habit'};
  }
  return find;
}
export function classificationMatcher(snapshot) {
  const find = matchingRules(snapshot);
  return (record,original = {}) => {
    if (record.kind!=='expense' || record.classification || legacyCategory(record.category)) {
      return {automatic:null,suggestion:null};
    }
    const {products,complete} = financeProductEvidence(record,original);
    const productMatches = products.map(line=>find('product','auto',{product:line.name,variant:line.variant}));
    if (complete && products.length===1 && productMatches[0]) {
      return {automatic:productMatches[0],suggestion:productMatches[0]};
    }
    if (complete && products.length>1 && productMatches.every(Boolean) && hasFullAllocation(products,record.amount_minor)) {
      const split = products.map((line,index)=>({...line,...productMatches[index]}));
      return {automatic:{source:'habit',category_id:null,products:split},suggestion:null};
    }
    const {merchant,purpose} = record;
    const exact = normalizeMatch(merchant) && purposefulMatch(purpose)
      ? find('merchant_purpose','auto',{merchant,purpose}) : null;
    const fixed = normalizeMatch(merchant) ? find('merchant','fixed_merchant',{merchant}) : null;
    const automatic = productMatches.some(Boolean) ? null : exact ?? fixed ?? null;
    return {automatic,suggestion:automatic ?? (normalizeMatch(merchant)?find('merchant','suggest',{merchant}):null) ?? null};
  };
}

export async function suggestFinanceClassification(env,user,record) {
  ownerOnly(env,user);
  if (!record || record.kind!=='expense' || record.classification || legacyCategory(record.category)) {
    return {automatic:null,suggestion:null};
  }
  const snapshot = await readClassificationState(env,user);
  return classificationMatcher(snapshot)(record);
}
export async function resolveImportedClassification(env,user,record) {
  return (await suggestFinanceClassification(env,user,record)).automatic;
}

function transactionDetails(data,original,account) {
  const source = data.statement_source;
  const bounded = value => stringValue(value)?.slice(0,2000) ?? null;
  return {
    occurred_at:bounded(source?.occurred_at ?? original?.occurred_at),
    description:bounded(source?.description ?? original?.description),
    note:bounded(original?.note ?? original?.remark),
    account:bounded(account?.name),
    payment_method:bounded(source?.payment_method ?? original?.payment_method),
  };
}

export function classificationInbox(state,user,args,snapshot,{base,table}={}) {
  strictFields(args,['month','limit','offset','include_classified'],'待分类查询');
  const {month,limit=100,offset=0,include_classified=false} = args;
  check(month===undefined || /^\d{4}-(0[1-9]|1[0-2])$/.test(month),'invalid_input','月份须为YYYY-MM。');
  check(Number.isSafeInteger(limit)&&limit>=1&&limit<=200&&Number.isSafeInteger(offset)&&offset>=0,'invalid_input','分页参数无效。');
  check(typeof include_classified==='boolean','invalid_input','include_classified 须为布尔值。');
  const categories = classificationCategories(snapshot.state.categories);
  const accounts = new Map(state.active.accounts.map(row=>[row.data.id,row.data]));
  const originalBatches = new Map(state.batches.filter(batch=>batch.status!=='aborted')
    .map(batch=>[batch.request_id,batch]));
  const match = classificationMatcher(snapshot);
  const allocations=reimbursementAllocations(state);
  const rows = state.active.flows.flatMap(row=>{
    const {data,original,record_key,version} = row;
    const account = accounts.get(data.account_id);
    if (!isClassifiable(row,account,user)||
      (month&&!data.date?.startsWith(month+'-'))) return [];
    const allocation=allocations.get(record_key);
    const other=(allocation?.purchase_minor??0)+(allocation?.returned_minor??0);
    if(other&&other>=data.amount_minor)return [];
    const priorClassification = currentClassification(data,categories);
    const current = other&&priorClassification?.products?.length?null:priorClassification;
    if (current&&!include_classified) return [];
    const sourceId = row.classification_source_record_id ?? row._record_id ?? null;
    const requestId = row.classification_source_request_id ?? row.request_id;
    const agent = originalBatches.get(requestId)?.source_agent ?? null;
    const source = {request_id:requestId,record_id:sourceId,agent,channel:data.channel ?? null,
      url:verifiedStatementRecordUrl(data) ?? feishuRecordUrl(base,table,sourceId),
      label:data.channel ?? (agent==='workbuddy'?'WorkBuddy':agent==='chatgpt'?'飞书主账':null)};
    const {products,complete} = other?{products:[],complete:false}:financeProductEvidence(data,original);
    const details = transactionDetails(data,original,account);
    const {automatic=null,suggestion=null} = current||other ? {} : match(data,original);
    return [{record_key,version,date:data.date,amount_minor:data.amount_minor-other,...(other?{cash_amount_minor:data.amount_minor}:{}),
      title:stringValue(data.name) ?? products[0]?.name ?? details.description ?? details.note ?? data.merchant ?? data.purpose ?? '消费',
      merchant:data.merchant ?? null,purpose:current?.purpose ?? data.purpose ?? null,products,details,source,current,
      can_split:complete&&hasFullAllocation(products,data.amount_minor),suggestion,learned_classification:automatic}];
  });
  rows.sort((a,b)=>b.date.localeCompare(a.date)||a.record_key.localeCompare(b.record_key));
  const end = offset+limit;
  return {status:'completed',rows:rows.slice(offset,end),total:rows.length,
    next_offset:end<rows.length?end:null,preferences_version:snapshot.version,categories};
}
