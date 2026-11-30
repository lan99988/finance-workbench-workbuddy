export const CLASSIFICATION_MUTATION = 'apply_finance_classifications';
export const CLASSIFICATION_INBOX = 'get_finance_classification_inbox';
export const MAX_CLASSIFICATION_ITEMS = 50;

export const isObject = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));
export const stringValue = value => typeof value === 'string' && value.trim() ? value.trim() : null;
export const normalizeMatch = value => stringValue(value)?.normalize('NFKC').toLowerCase().replace(/\s+/g,' ') ?? null;
const emptyCategories = new Set(['未分类','待分类','待补','未识别','未知','unclassified','uncategorized']);
const unknownPurposes = new Set([...emptyCategories,'其他','消费','未知用途','一般消费','无','-','n/a']);
export const purposefulMatch = value => {
  const key = normalizeMatch(value);
  return key && !unknownPurposes.has(key) ? key : null;
};
export const legacyCategory = value => {
  const label = stringValue(value);
  return label && !emptyCategories.has(normalizeMatch(label)) ? label : null;
};
export const isExpenseDetail = data => data?.kind === 'expense' && data.statement_cash_only !== true &&
  (data.mode === 'detail' || (!data.mode && data.granularity === 'detail'));
export const isClassifiable = (record,account,user) => isExpenseDetail(record?.data) &&
  record._manual_amount === undefined && account?.ownership === 'private' && account.owner_id === user;

export class ClassificationError extends Error {
  constructor(code,message,details = {}) {
    super(message);
    this.code = code;
    this.details = details;
  }
}
export function check(condition,code,message,details) {
  if (!condition) throw new ClassificationError(code,message,details);
}
export function requiredString(value,name,max = 200) {
  check(typeof value === 'string' && value.trim() === value && value.length > 0 &&
    value.length <= max && !/[\u0000-\u001f]/.test(value),'invalid_input',name+'须为有效的非空字符串。');
  return value;
}
export function strictFields(value, allowed, name) {
  check(isObject(value) && Object.keys(value).every(key => allowed.includes(key)),
    'invalid_input',name+'含有不支持的字段。');
}

const builtins = [
  ['food','餐饮食品',null],
  ['food.meals','正餐','food'], ['food.drinks','饮品','food'], ['food.groceries','食材零食','food'],
  ['home','生活用品',null],
  ['home.cleaning','清洁用品','home'], ['home.personal','个人护理','home'], ['home.household','家居日用','home'],
  ['electronics','数码电器',null],
  ['electronics.headphones','耳机','electronics'], ['electronics.devices','设备','electronics'], ['electronics.accessories','配件','electronics'],
  ['transport','出行交通',null],
  ['transport.public','公共交通','transport'], ['transport.ride','打车租车','transport'],
  ['health','医疗健康',null], ['health.medical','医疗药品','health'], ['health.fitness','运动健身','health'],
  ['housing','居住缴费',null], ['housing.rent','房租物业','housing'], ['housing.utilities','水电通信','housing'],
  ['retail','服装购物',null], ['retail.clothing','服饰鞋包','retail'],
  ['education','学习工作',null], ['education.supplies','学习办公用品','education'], ['education.services','课程软件','education'],
  ['leisure','休闲娱乐',null], ['leisure.events','文娱活动','leisure'], ['leisure.travel','旅行住宿','leisure'],
  ['social','人情往来',null], ['social.gifts','礼物人情','social'],
  ['other','其他消费',null], ['other.other','其他','other'],
];
export const classificationCategories = (custom = []) => [...builtins.map(([id,name,parent_id]) => ({id,name,parent_id})),...custom];
const aliases = new Map([
  ['餐饮','food.meals'],['美食','food.meals'],['餐饮美食','food.meals'],['吃喝','food.meals'],['奶茶','food.drinks'],
  ['超市便利','food.groceries'],['日用品','home.household'],['生活日用','home.household'],['护理','home.personal'],
  ['交通','transport.public'],['交通出行','transport.public'],['医药','health.medical'],['医疗','health.medical'],
  ['水电煤','housing.utilities'],['服饰','retail.clothing'],['学习','education.services'],['娱乐','leisure.events'],
]);
export function categorySelection(categories,id) {
  const leaf = categories.find(c => c.id === id && c.parent_id);
  check(leaf,'invalid_category','请选择有效的二级分类。');
  const parent = categories.find(c => c.id === leaf.parent_id);
  return {category_id:leaf.id,category_label:leaf.name,category_path:[parent.name,leaf.name]};
}
function legacySelection(categories,legacy) {
  const label = legacyCategory(legacy);
  if (!label) return null;
  const key = normalizeMatch(label);
  const parts = label.split(/\s*[→>／/]\s*/).map(normalizeMatch);
  const leaf = categories.find(c => {
    if (!c.parent_id) return false;
    const parent = categories.find(p => p.id === c.parent_id);
    return parts.length === 2
      ? normalizeMatch(parent.name) === parts[0] && normalizeMatch(c.name) === parts[1]
      : c.id === key || normalizeMatch(c.name) === key;
  });
  const match = leaf?.id ?? aliases.get(key);
  return match ? categorySelection(categories,match) : {category_id:null,category_label:label,category_path:[label]};
}

export function currentClassification(data,categories = classificationCategories()) {
  if (isObject(data.classification)) {
    const {products,...classification} = data.classification;
    const refresh = stored => {
      const category = categories.find(c => c.id === stored.category_id && c.parent_id);
      return category ? {...stored,...categorySelection(categories,category.id)} : stored;
    };
    const split = Array.isArray(products) && hasFullAllocation(products,data.amount_minor) && products.every(row=>row.category_id);
    if (split || classification.category_id || stringValue(classification.category_label)) {
      return {...refresh(classification),...(split?{products:products.map(refresh)}:{})};
    }
  }
  const legacy = legacySelection(categories,data.category);
  return legacy && {...legacy,source:'legacy'};
}

// Only specific names supplied by a verified source can become product evidence.
export function financeProductEvidence(data, original = {}) {
  const candidates = data?.products ?? original?.products;
  if (!Array.isArray(candidates) || candidates.length > 50) return {products:[],complete:false};
  const products = candidates.flatMap((line,index) => {
    const name = stringValue(line?.name);
    if (line?.verified !== true || !name || name.length > 200 || /[\u0000-\u001f]/.test(name)) return [];
    const amount = line.amount_minor ?? line.paid_minor;
    return [{
      line_id:stringValue(line.line_id) ?? String(index+1),
      name, amount_minor:Number.isSafeInteger(amount) && amount >= 0 ? amount : null,
      variant:stringValue(line.variant ?? line.specification ?? line.sku),
      ...(Number.isFinite(line.quantity)&&line.quantity>0?{quantity:line.quantity,unit:stringValue(line.unit)}:{}),
      verified:true,
    }];
  });
  return {products,complete:products.length===candidates.length};
}
export function hasFullAllocation(products,total) {
  return products.length > 0 && Number.isSafeInteger(total) &&
    products.every(line => stringValue(line?.line_id) && Number.isSafeInteger(line.amount_minor) && line.amount_minor >= 0) &&
    new Set(products.map(line=>line.line_id)).size === products.length &&
    products.reduce((sum,line)=>sum+BigInt(line.amount_minor),0n) === BigInt(total);
}

export function validateApply(args) {
  const undo = Object.hasOwn(args,'original_request_id');
  strictFields(args,['request_id','items',...(undo?['original_request_id']:[])],'分类请求');
  requiredString(args.request_id,'request_id');
  if (undo) {
    requiredString(args.original_request_id,'original_request_id');
    check(args.original_request_id !== args.request_id,'invalid_input','撤销须使用独立请求号。');
  }
  check(Array.isArray(args.items) && args.items.length > 0 && args.items.length <= MAX_CLASSIFICATION_ITEMS,
    'invalid_input','每批须包含1至50笔流水。');
  const keys = new Set();
  for (const item of args.items) {
    strictFields(item,['record_key','expected_version',
      ...(undo?[]:['category_id','purpose','products','learn','use_learned_rule'])],'分类项');
    requiredString(item.record_key,'record_key');
    check(Number.isSafeInteger(item.expected_version) && item.expected_version > 0,'invalid_input','须提供有效的流水版本。');
    check(!keys.has(item.record_key),'duplicate_record','同批次流水编号不得重复。');
    keys.add(item.record_key);
    if (undo) continue;
    const learned = Object.hasOwn(item,'use_learned_rule');
    if (learned) check(item.use_learned_rule===true && item.learn==='none',
      'invalid_input','应用分类习惯须明确设置 use_learned_rule 为 true、learn 为 none。');
    if (Object.hasOwn(item,'category_id') && !(learned && item.category_id===null)) {
      requiredString(item.category_id,'category_id');
    }
    if (Object.hasOwn(item,'purpose')) requiredString(item.purpose,'用途');
    check(item.learn === undefined || ['default','none','fixed_merchant'].includes(item.learn),'invalid_input','学习方式无效。');
    if (Object.hasOwn(item,'products')) {
      check(Array.isArray(item.products) && item.products.length > 0 && item.products.length <= 50,'invalid_input','商品分类应包含1至50行。');
      for (const row of item.products) {
        strictFields(row,['line_id','name','amount_minor','category_id'],'商品分类项');
        requiredString(row.name,'商品名');
        requiredString(row.category_id,'商品分类ID');
        if (Object.hasOwn(row,'line_id')) requiredString(row.line_id,'商品行号');
        check(Number.isSafeInteger(row.amount_minor) && row.amount_minor >= 0,'invalid_input','商品分摊必须以整数分提供。');
      }
    }
    check(learned || item.category_id || item.products,'invalid_input','需要流水分类或有核实分摊的商品分类。');
  }
}

export function splitProducts(items,products,total,categories) {
  check(hasFullAllocation(products,total) && items.length === products.length,
    'unverified_allocation','流水须有完整核实的分摊，且商品分类须覆盖所有货品。');
  const remaining = [...products];
  const splits = [];
  for (const item of items) {
    const matches = remaining.filter(candidate => (!item.line_id || candidate.line_id === item.line_id) &&
      candidate.name === item.name && candidate.amount_minor === item.amount_minor);
    check(matches.length === 1,'unverified_allocation','商品名、行号及实付分摊须与已核实来源一致。');
    const matched = matches[0];
    remaining.splice(remaining.indexOf(matched),1);
    splits.push({...matched,...categorySelection(categories,item.category_id)});
  }
  return splits;
}

export function verifiedStatementRecordUrl(data) {
  const source = data?.statement_source;
  if (!source?.document_id || !source.entry_id || !source.record_url) return null;
  try {
    const url = new URL(source.record_url);
    const feishu = url.hostname === 'feishu.cn' || url.hostname.endsWith('.feishu.cn');
    if (url.protocol==='https:' && feishu && !url.username && !url.password && !url.port &&
      /^tbl[A-Za-z0-9_-]+$/.test(url.searchParams.get('table')??'') &&
      /^rec[A-Za-z0-9_-]+$/.test(url.searchParams.get('record')??'')) return url.href;
  } catch { /* An unverified URL is omitted from the private view. */ }
  return null;
}
