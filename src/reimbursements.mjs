import {check, normalizeMatch, requiredString, strictFields, stringValue} from './classification-model.mjs';

export const REIMBURSEMENT_TOOL = 'manage_finance_reimbursements';

const MAX_OPERATIONS = 50;
const MAX_LINKS = 100;
const rolesByKind = new Map([
  ['expense', ['purchase','returned']],
  ['income', ['received']],
  ['transfer_in', ['received']],
  ['transfer_out', ['returned']],
  ['refund', ['merchant_refund']],
]);
const balanceSign = {purchase:1n, received:-1n, returned:1n, merchant_refund:-1n};
const unique = (map, key, value) => {
  const previous = map.get(key);
  map.set(key, previous === undefined ? value : null);
};

function minor(value) {
  const result = Number(value);
  check(Number.isSafeInteger(result),'invalid_input','往来金额超过可精确处理的整数分范围。');
  return result;
}

function snapshotCases(state) {
  const cases = new Map();
  for (const batch of state.batches) {
    const rows=batch.tool===REIMBURSEMENT_TOOL?batch.result?.cases:batch.result?.reimbursement_cases;
    if (batch.tool!==REIMBURSEMENT_TOOL&&rows===undefined) continue;
    if (!state.committed?.has(batch.request_id)) continue;
    check(Array.isArray(rows),'corrupt_ledger','已提交往来批次缺少可核对的审计记录。');
    for (const row of rows) {
      const previous = cases.get(row.case_id);
      check(previous?.version !== row.version,'version_conflict','往来存在重复的已提交版本，请核对审计记录。');
      if (!previous || previous.version < row.version) cases.set(row.case_id,row);
    }
  }
  return cases;
}

function datedCases(state, asOf) {
  if (asOf !== undefined) {
    const time = new Date(asOf + 'T00:00:00Z');
    check(typeof asOf === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(asOf) &&
      Number.isFinite(time.getTime()) && time.toISOString().slice(0,10) === asOf,
    'invalid_input','往来查询日期须为有效的 YYYY-MM-DD。');
  }
  const current = [...snapshotCases(state).values()];
  if (asOf === undefined) return current;
  return current.flatMap(row => {
    const links = row.links.filter(link => link.date <= asOf);
    return links.length || !row.links.length ? [{...row,links}] : [];
  });
}

const emptyAllocation = () => ({
  purchase_minor:0, received_minor:0, returned_minor:0, merchant_refund_minor:0, case_ids:[],
});

function allocationsFor(cases) {
  const allocations = new Map();
  for (const row of cases) {
    for (const link of row.links) {
      const key = link.role + '_minor';
      const allocation = allocations.get(link.record_key) ?? emptyAllocation();
      allocation[key] = minor(allocation[key] + link.amount_minor);
      allocation.case_ids.push(row.case_id);
      allocations.set(link.record_key,allocation);
    }
  }
  return allocations;
}

export function reimbursementAllocations(state, asOf) {
  return allocationsFor(datedCases(state,asOf));
}

export function flowReimbursementRoles(record, account, user) {
  const data = record?.data;
  if (!data || !user || account?.ownership !== 'private' || account.owner_id !== user ||
      account.status === 'inactive' || data.statement_scope === 'shared' ||
      data.statement_payer_shares?.some(share => share.bps > 0 && share.member_id !== user) ||
      data.statement_cash_only === true || data.statement_internal_transfer === true || record._manual_amount !== undefined ||
      !(data.mode === 'detail' || (!data.mode && data.granularity === 'detail')) ||
      !data.date || !Number.isSafeInteger(data.amount_minor) || data.amount_minor <= 0) return [];
  const roles = rolesByKind.get(data.kind) ?? [];
  const direction = data.kind === 'expense' || data.kind === 'transfer_out' ? 'out' : 'in';
  return data.direction && data.direction !== direction ? [] : roles;
}

function eligibleFlows(state, user, {includeVoided = false} = {}) {
  const accounts = new Map(state.active.accounts.map(({data}) => [data.id,data]));
  const eligible = new Map();
  for (const record of state.active.flows) {
    const roles = flowReimbursementRoles(record,accounts.get(record.data.account_id),user);
    if (roles.length) eligible.set(record.record_key,{record,roles});
  }
  if (includeVoided) {
    const active = new Set(state.active.flows.map(record => record.record_key));
    const voided = new Map();
    for (const record of state.all?.flows ?? []) {
      if (record.void && !active.has(record.record_key) && state.committed.has(record.request_id) &&
          record.version > (voided.get(record.record_key)?.record.version ?? 0)) {
        const roles = flowReimbursementRoles(record,accounts.get(record.data.account_id),user);
        if (roles.length) voided.set(record.record_key,{record,roles});
      }
    }
    for (const [key,entry] of voided) eligible.set(key,entry);
  }
  return eligible;
}

const flowTitle = ({data,record_key}) => stringValue(data.name) ?? stringValue(data.title) ??
  stringValue(data.merchant) ?? stringValue(data.purpose) ?? record_key;

const balance = links => links.reduce((sum,link) => sum + balanceSign[link.role] * BigInt(link.amount_minor),0n);

function caseSummary(cases) {
  let receivable = 0n;
  let payable = 0n;
  let open_count = 0;
  for (const row of cases) {
    const amount = balance(row.links);
    if (amount > 0n) receivable += amount;
    if (amount < 0n) payable -= amount;
    if (amount !== 0n) open_count++;
  }
  return {receivable_minor:minor(receivable),payable_minor:minor(payable),open_count};
}

function metadata(record) {
  return {version:record.version,title:flowTitle(record),date:record.data.date};
}

function referenceValues(record, fields) {
  const sources = [record?.data,record?.original,record?.data?.statement_source,record?.original?.statement_source];
  return new Set(sources.flatMap(source => fields.map(field => stringValue(source?.[field])).filter(Boolean)));
}

const identity = (record, role) => normalizeMatch(record.data.counterparty ?? record.original?.counterparty ??
  (role === 'purchase' ? null : record.data.merchant ?? record.original?.merchant));

function addCandidate(index, key, candidate) {
  const candidates = index.get(key) ?? new Set();
  candidates.add(candidate);
  index.set(key,candidates);
}

const matchKey = (role, counterparty, amount) => JSON.stringify([role,counterparty,amount]);
const paymentReferences = ['payment_reference','transaction_id','statement_event_id'];
const linkedReferences = ['related_purchase_key','original_transaction_id','original_event_id','payment_reference'];

function suggestionsFor(cases, rows, eligible) {
  const exact = new Map();
  const referenced = new Map();
  const recordsByCase = new Map();
  for (const row of cases) {
    const party = normalizeMatch(row.counterparty);
    const caseBalance = minor(balance(row.links));
    const roleAmounts = {purchase:-caseBalance, received:caseBalance, returned:-caseBalance};
    const refunded = refundTotals(row.links);
    recordsByCase.set(row.case_id,new Set(row.links.map(link => link.record_key)));
    for (const [role, amount] of Object.entries(roleAmounts)) {
      if (party && amount > 0) unique(exact,matchKey(role,party,amount),row.case_id);
    }
    const settlement = {case_id:row.case_id,party,roleAmounts};
    for (const link of row.links) {
      const record = eligible.get(link.record_key)?.record;
      const ids = referenceValues(record,paymentReferences);
      ids.add(link.record_key);
      const refund = link.role === 'purchase' ? {case_id:row.case_id,
        related_purchase_key:link.record_key,
        capacity:link.amount_minor - minor(refunded.get(link.record_key) ?? 0n)} : null;
      for (const id of ids) {
        addCandidate(referenced,id,settlement);
        if (refund) addCandidate(referenced,id,refund);
      }
    }
  }
  const proposals = [];
  for (const row of rows) {
    if (!row.available_minor) continue;
    const {record} = eligible.get(row.record_key);
    const ids = referenceValues(record,linkedReferences);
    const byReference = new Set([...ids].flatMap(id => [...(referenced.get(id) ?? [])]));
    const amount = row.available_minor;
    const alreadyLinked = caseId => recordsByCase.get(caseId).has(row.record_key);
    const strong = [];
    const weak = [];
    for (const role of row.roles) {
      if (role === 'merchant_refund') {
        const purchases = [...byReference].filter(candidate => candidate.related_purchase_key !== undefined);
        if (purchases.length === 1) {
          const [{case_id,related_purchase_key,capacity}] = purchases;
          if (capacity >= amount && !alreadyLinked(case_id)) strong.push({case_id,role,related_purchase_key});
        }
        continue;
      }
      const party = identity(record,role);
      for (const candidate of byReference) {
        if (candidate.roleAmounts?.[role] >= amount && (!party || party === candidate.party) &&
            !alreadyLinked(candidate.case_id)) {
          strong.push({case_id:candidate.case_id,role});
        }
      }
      const case_id = exact.get(matchKey(role,party,amount));
      if (case_id && !alreadyLinked(case_id)) weak.push({case_id,role});
    }
    const matches = strong.length ? strong : weak;
    if (matches.length === 1) proposals.push({
      ...matches[0],record_key:row.record_key,amount_minor:row.available_minor,confirmedReference:strong.length > 0,
    });
  }
  const byCaseRole = new Map();
  for (const suggestion of proposals) {
    const key = JSON.stringify([suggestion.case_id,suggestion.role,suggestion.related_purchase_key]);
    const matches = byCaseRole.get(key) ?? [];
    matches.push(suggestion);
    byCaseRole.set(key,matches);
  }
  return [...byCaseRole.values()].flatMap(matches => {
    const strong = matches.filter(entry => entry.confirmedReference);
    const selected = strong.length ? strong : matches;
    if (selected.length !== 1) return [];
    const {confirmedReference,...suggestion} = selected[0];
    return [suggestion];
  });
}

export function reimbursementMatchingState(state,user) {
  const accounts=new Map(state.active.accounts.map(({data})=>[data.id,data]));
  const cases=datedCases(state).map(row=>({...row,balance_minor:minor(balance(row.links))}));
  const allocations=allocationsFor(cases);
  const flows=state.active.flows.filter(row=>row.data.mode==='detail'&&!row.data.statement_cash_only&&
    !row.data.statement_internal_transfer&&row._manual_amount===undefined).map(row=>{
    const {data,record_key,version}=row;
    const linked=allocations.get(record_key);
    const roles=flowReimbursementRoles(row,accounts.get(data.account_id),user);
    const assigned=linked&&roles.find(role=>linked[role+'_minor']>0);
    return {...data,record_key,version,title:flowTitle(row),
      counterparty:data.counterparty??row.original?.counterparty,
      description:data.statement_source?.description??row.original?.description,
      roles:assigned?[assigned]:roles,available_minor:roles.length?
        data.amount_minor-(assigned?linked[assigned+'_minor']:0):0};
  });
  return {flows,cases};
}

export function listReimbursements(state, user, asOf) {
  const current = datedCases(state,asOf);
  const allocations = allocationsFor(current);
  const eligible = eligibleFlows(state,user);
  const rows = [];
  for (const [record_key,{record,roles}] of eligible) {
    if (asOf !== undefined && record.data.date > asOf) continue;
    const {kind,amount_minor} = record.data;
    const allocation = allocations.get(record_key);
    const assigned = allocation ? roles.find(role => allocation[role + '_minor'] > 0) : null;
    rows.push({record_key,...metadata(record),kind,amount_minor,
      available_minor:amount_minor - (assigned ? allocation[assigned + '_minor'] : 0),
      roles:assigned ? [assigned] : [...roles]});
  }
  rows.sort((a,b) => b.date.localeCompare(a.date) || a.record_key.localeCompare(b.record_key));
  const cases = current.map(({case_id,version,counterparty,title,links}) => {
    const balance_minor = minor(balance(links));
    return {case_id,version,counterparty,title,links:links.map(link => {
      const record = eligible.get(link.record_key)?.record;
      return {...link,...(record ? metadata(record) : {})};
    }),balance_minor,status:balance_minor === 0 ? 'settled' : 'open'};
  });
  return {status:'completed',cases,summary:caseSummary(current),rows,suggestions:suggestionsFor(current,rows,eligible)};
}

// Synchronous name-based UUID for audit identity. These IDs are not credentials.
function newCaseId(user, requestId, index) {
  const name = new TextEncoder().encode(JSON.stringify([REIMBURSEMENT_TOOL,user,requestId,index]));
  let hash = 0x6c62272e07bb014262b821756295c58dn;
  for (const byte of name) hash = BigInt.asUintN(128,(hash ^ BigInt(byte)) * 0x1000000000000000000013bn);
  const hex = hash.toString(16).padStart(32,'0');
  const variant = (8 | (parseInt(hex[16],16) & 3)).toString(16);
  return [hex.slice(0,8),hex.slice(8,12),'8'+hex.slice(13,16),variant+hex.slice(17,20),hex.slice(20)].join('-');
}

function refundTotals(links) {
  const totals = new Map();
  for (const link of links) {
    if (link.role !== 'merchant_refund') continue;
    const key = link.related_purchase_key;
    totals.set(key,(totals.get(key) ?? 0n) + BigInt(link.amount_minor));
  }
  return totals;
}

function validateRefunds(row) {
  const purchases = new Map(row.links.filter(link => link.role === 'purchase').map(link => [link.record_key,link]));
  for (const [record_key,refunded] of refundTotals(row.links)) {
    const purchase = purchases.get(record_key);
    check(purchase && refunded <= BigInt(purchase.amount_minor),'version_conflict',
      '商户退款须对应同一往来的代买流水，累计退款不得超过该笔代买的关联金额。',{case_id:row.case_id,record_key});
  }
}

function rawLink(input, case_id, eligible) {
  strictFields(input,['record_key','expected_version','role','amount_minor','related_purchase_key'],'往来关联');
  const record_key = requiredString(input.record_key,'record_key');
  const {role,amount_minor,expected_version} = input;
  check(Number.isSafeInteger(expected_version) && expected_version > 0,'invalid_input','须提供有效的流水版本。');
  check(typeof role === 'string' && Object.hasOwn(balanceSign,role) && Number.isSafeInteger(amount_minor) && amount_minor > 0,
    'invalid_input','请选择有效的往来角色并填写正整数分。');
  const related = role === 'merchant_refund';
  if (related) requiredString(input.related_purchase_key,'related_purchase_key');
  else check(input.related_purchase_key === undefined,'invalid_input','仅商户退款可指定对应的代买流水。');
  const target = eligible.get(record_key);
  check(target,'record_not_found','流水不存在或不属于可关联的本人账户。',{record_key});
  const {record,roles} = target;
  check(!record.void && record.version === expected_version,'version_conflict','流水已更新或作废，请根据当前流水重新核对。',{
    conflicts:[{case_id,record_key,expected_version,current_version:record.version}],
  });
  check(roles.includes(role),'version_conflict','往来角色与流水类型或收支方向不符。',{case_id,record_key});
  return {record_key,...metadata(record),role,amount_minor,
    ...(related ? {related_purchase_key:input.related_purchase_key} : {})};
}

export function planReimbursements(args, state, user) {
  strictFields(args,['request_id','operations'],'往来请求');
  requiredString(args.request_id,'request_id');
  check(Array.isArray(args.operations) && args.operations.length > 0 && args.operations.length <= MAX_OPERATIONS,
    'invalid_input','单次须提供 1 至 50 笔往来操作。');
  const current = snapshotCases(state);
  const eligible = eligibleFlows(state,user,{includeVoided:true});
  const updated = new Set();
  const affected = new Set();
  let linkCount = 0;
  const cases = args.operations.map((operation,index) => {
    strictFields(operation,['case_id','expected_version','counterparty','title','links'],'往来操作');
    const {expected_version} = operation;
    check(Number.isSafeInteger(expected_version) && expected_version >= 0,'invalid_input','须提供有效的往来版本。');
    const suppliedId = operation.case_id;
    if (suppliedId != null && suppliedId !== '') requiredString(suppliedId,'case_id');
    const old = current.get(suppliedId);
    const case_id = expected_version === 0 ? newCaseId(user,args.request_id,index) : suppliedId;
    const current_version = old?.version ?? 0;
    check((expected_version === 0 || Boolean(old)) && current_version === expected_version &&
      !updated.has(case_id) && (expected_version !== 0 || !current.has(case_id)),
    'version_conflict','往来版本有变化或同批次重复修改，请重新核对。',{
      conflicts:[{case_id:suppliedId || case_id,expected_version,current_version}],
    });
    updated.add(case_id);
    const counterparty = requiredString(operation.counterparty ?? old?.counterparty,'往来对象');
    const title = requiredString(operation.title ?? old?.title ?? counterparty,'往来标题');
    check(Array.isArray(operation.links),'invalid_input','须提供往来的完整关联数组。');
    linkCount += operation.links.length;
    check(linkCount <= MAX_LINKS,'invalid_input','单次最多提交 100 条往来关联。');
    const links = operation.links.map(link => rawLink(link,case_id,eligible));
    check(new Set(links.map(link => link.record_key)).size === links.length,
      'version_conflict','同一往来中不能重复关联同一流水。',{case_id});
    const row = {case_id,version:minor(expected_version + 1),counterparty,title,links};
    validateRefunds(row);
    for (const link of [...(old?.links ?? []),...links]) affected.add(link.record_key);
    return row;
  });
  for (const row of cases) current.set(row.case_id,row);
  const finalCases = [...current.values()];
  const allocations = allocationsFor(finalCases);
  for (const record_key of affected) {
    const allocation = allocations.get(record_key);
    if (!allocation) continue;
    const {record,roles} = eligible.get(record_key) ?? {};
    const used = Object.keys(balanceSign).filter(role => allocation[role + '_minor'] > 0);
    check(record && !record.void && used.length === 1 && roles.includes(used[0]) &&
      allocation[used[0] + '_minor'] <= record.data.amount_minor,'version_conflict',
    '流水只能使用一种往来角色，跨往来合计不得超过原始流水金额。',{record_key});
  }
  caseSummary(finalCases);
  return {status:'completed',cases};
}

export function assertReimbursementCorrection(state, target, replacementData) {
  const allocation = reimbursementAllocations(state).get(target.record_key);
  if (!allocation) return;
  const unchanged = ['account_id','amount_minor','kind','date','currency'].every(
    key => replacementData?.[key] === target.data[key],
  );
  check(replacementData && unchanged &&
    (replacementData.mode === 'detail' || (!replacementData.mode && replacementData.granularity === 'detail')) &&
    replacementData.statement_cash_only !== true && replacementData.statement_scope !== 'shared' &&
    (!replacementData.direction || replacementData.direction ===
      (target.data.kind === 'expense' || target.data.kind === 'transfer_out' ? 'out' : 'in')),
  'version_conflict','请先解除往来关联，再作废流水或更正其金额、日期、账户和收支方向。',
  {record_key:target.record_key,case_ids:allocation.case_ids});
}
