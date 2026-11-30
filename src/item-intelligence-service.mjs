import {reimbursedPurchaseEvents} from './statement-ledger.mjs';
import { hash, stable, validateLife } from './life-domain.mjs';
import { calculateItemCosts, calculateNetWorth } from './item-intelligence.mjs';
import { allocateShares, parseMoney } from './domain.mjs';
import { shanghaiToday } from './calendar.mjs';
import { effectivePurchaseOrders } from './statement-service.mjs';

const str = { type: 'string' };
const int = { type: 'integer' };
const num = { type: 'number' };
const bool = { type: 'boolean' };
const object = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });

const ownerShares = { type: 'array', items: object({ member_id: str, bps: int }, ['member_id', 'bps']) };
const depreciationPolicy = object({ method: str, residual_minor: int, life_days: int, lifetime_usage: num, unit: str }, ['method', 'residual_minor']);
const historyKinds = ['enable', 'pause', 'resume', 'retire', 'dispose', 'ownership', 'depreciation'];

function descriptor(name, description, properties, required, write = false) {
  return {
    name, description, inputSchema: object(properties, required),
    annotations: { readOnlyHint: !write, destructiveHint: false, openWorldHint: write },
  };
}

export const itemTools = [
  descriptor('get_finance_item_candidates', '读取已提交订单的物品候选及确认状态。', {
    scope: str, status: str, limit: int, cursor: str,
  }),
  descriptor('confirm_finance_item_candidate', '确认订单物品候选。关联已有物品时须提供物品版本，创建只登记物品。', {
    request_id: str, candidate_id: str, expected_version: int, item_id: str, expected_item_version: int,
    name: str, category: str, ownership: str, holders: str, shares: str, owner_shares: ownerShares,
    included_in_financial: bool, financial_account_id: str, market_priced: bool, enabled_at: str,
    estimate: object({ lifetime_cost_minor: int, lifetime_usage: num, unit: str }, ['lifetime_cost_minor', 'lifetime_usage', 'unit']),
    depreciation: depreciationPolicy,
  }, ['request_id', 'candidate_id', 'expected_version'], true),
  descriptor('import_finance_item_usages', '批量补充已登记物品的使用记录，每条须提供稳定使用编号。', {
    request_id: str, item_id: str, usages: { type: 'array', minItems: 1, maxItems: 100, items: object({
      usage_id: str, item_id: str, used_at: str, count: int, expected_version: int,
      period_start: str, period_end: str, quantity: num, unit: str,
    }, ['usage_id']) },
  }, ['request_id', 'usages'], true),
  descriptor('get_finance_item_costs', '按指定日期计算已登记物品的成本、次数及已确认订单来源。', {
    item_id: str, as_of: str, limit: int, cursor: str,
  }),
  descriptor('add_finance_item_valuation', '追加有明确日期和依据的物品估值。须提供当前物品版本，金额为整数分。', {
    request_id: str, item_id: str, expected_version: int, expected_valuation_version: int, as_of: str,
    expected_sale_minor: int, transaction_fees_minor: int, condition: str, evidence: str,
    expires_at: str, owner_shares: ownerShares,
  }, ['request_id', 'item_id', 'expected_version', 'as_of', 'expected_sale_minor', 'transaction_fees_minor', 'condition', 'evidence'], true),
  descriptor('set_finance_item_history', '追加启用、暂停、恢复、退役、处置、份额或折旧参数版本。expected_version 使用成本记录的 history_version。', {
    request_id: str, item_id: str, expected_version: int, data: object({
      kind: { type: 'string', enum: historyKinds }, date: str,
      shares: ownerShares, expires_at: str, policy: depreciationPolicy,
    }, ['kind', 'date']),
  }, ['request_id', 'item_id', 'expected_version', 'data'], true),
  descriptor('get_finance_net_worth', '按指定日期汇总本人金融资产和具有明确估值的持有实物，保留缺失口径。', {
    as_of: str,
  }),
];

export const itemRoutes = {
  get_finance_item_candidates: getCandidates,
  confirm_finance_item_candidate: confirmCandidate,
  import_finance_item_usages: importUsages,
  get_finance_item_costs: getCosts,
  add_finance_item_valuation: addValuation,
  set_finance_item_history: appendItemHistory,
  get_finance_net_worth: getNetWorth,
};

function fail(code, message, status = 'failed') {
  throw Object.assign(new Error(message), { code, safeMessage: message, status });
}

function requireCondition(condition, code, message) {
  if (!condition) fail(code, message);
}

const nonblank = value => typeof value === 'string' && Boolean(value.trim());
const positiveInteger = value => Number.isSafeInteger(value) && value > 0;
const nonnegativeInteger = value => Number.isSafeInteger(value) && value >= 0;
const positiveNumber = value => Number.isFinite(value) && value > 0;

function candidateRecord(row) {
  const data = row?.data;
  if (!data?.product || !nonblank(data.candidate_id ?? row.key)) return null;
  return {
    candidate_id: data.candidate_id ?? row.key,
    product: data.product,
    order_line_id: data.order_line_id,
    ...(data.order_row_key?{order_row_key:data.order_row_key}:{}),
    ...(data.purchase_source?{purchase_source:data.purchase_source}:{}),
    event_ids: [...new Set((Array.isArray(data.event_ids) ? data.event_ids : [data.event_id]).filter(nonblank))].sort(),
    occurred_at: data.occurred_at,
    grade: data.grade ?? data.product.grade,
    scope: data.scope,
    request_id: data.request_id,
    version: data.version ?? 1,
  };
}

async function listCandidates(context) {
  const rows = await context.visibleCandidates();
  requireCondition(Array.isArray(rows), 'candidate_read_failed', '订单候选读取未完成。');
  return rows.map(candidateRecord).filter(Boolean);
}

async function paginate(records, args) {
  const limit = args.limit ?? 100;
  requireCondition(positiveInteger(limit) && limit <= 100, 'invalid_input', '每页须为1至100条。');
  const fingerprint = (await hash(records)).slice(0, 20);
  let offset = 0;
  if (args.cursor !== undefined) {
    const [value, index, extra] = typeof args.cursor === 'string' ? args.cursor.split(':') : [];
    offset = Number(index);
    requireCondition(value === fingerprint && /^\d+$/.test(index) && extra === undefined &&
      Number.isSafeInteger(offset) && offset <= records.length, 'invalid_cursor', '数据已变化或游标无效，请重新读取。');
  }
  const has_more = offset + limit < records.length;
  return {
    records: records.slice(offset, offset + limit), total: records.length, has_more,
    cursor: has_more ? `${fingerprint}:${offset + limit}` : null,
  };
}

async function getCandidates(args, context) {
  const [visible, history] = await Promise.all([listCandidates(context), listHistory(context)]);
  const confirmed = new Map(history.filter(entry => entry.kind === 'confirmation' && entry.status === 'completed')
    .map(entry => [entry.candidate_id, entry]));
  const candidates = visible
    .map(candidate => {
      const entry = confirmed.get(candidate.candidate_id);
      return entry ? { ...candidate, status: 'confirmed', version: entry.version, item_id: entry.item_id }
        : { ...candidate, status: 'pending' };
    })
    .filter(candidate => (!args.scope || args.scope === candidate.scope) && (!args.status || args.status === candidate.status))
    .sort((a, b) => a.candidate_id.localeCompare(b.candidate_id));
  return { status: 'completed', ...(await paginate(candidates, args)) };
}

export async function callItemTool(name, args = {}, context = {}) {
  try {
    const { user, env } = context;
    if (!nonblank(user) || user !== env?.OWNER_ID) {
      fail('finance_owner_required', '无权访问当前私人账本。');
    }
    if (!Object.hasOwn(itemRoutes, name)) fail('unknown_tool', '未知物品工具。');
    requireCondition(args && typeof args === 'object' && !Array.isArray(args), 'invalid_input', '须提供结构化输入。');
    return await itemRoutes[name](args, context);
  } catch (error) {
    return {
      status: typeof error.status === 'string' ? error.status : error.kind === 'unknown' ? 'unknown' : 'failed',
      code: error.safeMessage ? error.code : 'item_operation_failed',
      message: error.safeMessage || '物品操作未完成，请核对原请求。',
      ...(nonblank(args?.request_id) ? { request_id: args.request_id } : {}),
    };
  }
}

const historyTable = 'item_history';

async function itemKey(kind, identity, context) {
  return `${kind}:${await hash([context.user, identity])}`;
}

async function readHistory(key, context) {
  const row = await context.store.get(historyTable, key);
  if (!row) return null;
  requireCondition(row.key === key && row.data?.user === context.user, 'item_history_conflict', '物品历史记录编号或归属不一致。');
  return row.data;
}

async function listHistory(context) {
  const entries = new Map();
  for (const { key, data } of await context.store.list(historyTable)) {
    if (data?.user !== context.user) continue;
    const identity = data.kind === 'usage' ? `usage:${data.usage_id}` : key;
    const previous = entries.get(identity);
    requireCondition(!previous || stable(previous) === stable(data), 'item_history_conflict', '同一物品历史编号存在冲突。');
    entries.set(identity, data);
  }
  return [...entries.values()];
}

async function putRecord(table, key, data, context) {
  const expected = { ...data, state: data.status ?? 'pending', user: context.user };
  try {
    const saved = await context.store.put(table, key, expected);
    if (saved?.key === key && stable(saved.data) === stable(expected)) return;
  } catch (error) {
    if (['authentication', 'configuration'].includes(error.kind)) {
      fail('item_store_setup_required', '飞书授权或物品历史配置不可用。', 'setup_required');
    }
    if (['validation', 'api', 'http', 'conflict'].includes(error.kind)) {
      fail('item_store_write_failed', '物品历史写入失败，请核对权限、输入和原请求。');
    }
  }
  fail('item_write_uncertain', '物品历史写入结果待核对，请保留原请求编号。', 'unknown');
}

function historyConflict(condition) {
  requireCondition(condition, 'request_conflict', '原请求编号与本次内容不一致。');
}

async function writeRequest(kind, args, context) {
  requireCondition(typeof args.request_id === 'string' && /^[A-Za-z0-9_-]{8,160}$/.test(args.request_id),
    'invalid_request_id', '须提供稳定的请求编号。');
  const key = await itemKey('request', args.request_id, context);
  const fingerprint = await hash([kind, args]);
  const previous = await readHistory(key, context);
  if (previous) historyConflict(previous.fingerprint === fingerprint && previous.kind === kind);
  return { key, previous, fingerprint, kind, request_id: args.request_id };
}

async function beginRequest(request, data, context) {
  const { key, kind, fingerprint, request_id } = request;
  const record = { kind, fingerprint, request_id, ...data };
  await putRecord(historyTable, key, record, context);
  return record;
}

async function lifeRecords(module, context) {
  const { callLifeTool, env, user } = context;
  const records = [];
  const cursors = new Set();
  let cursor;
  do {
    const result = await callLifeTool('get_finance_life', { module, ...(cursor ? { cursor } : {}) }, env, user);
    requireCompleted(result, '生活记录读取未完成。');
    requireCondition(Array.isArray(result.records), 'invalid_life_response', '生活记录返回格式无效。');
    records.push(...result.records);
    if (!result.has_more) break;
    cursor = result.cursor;
    requireCondition(nonblank(cursor) && !cursors.has(cursor), 'invalid_life_response', '生活记录分页不完整。');
    cursors.add(cursor);
  } while (true);
  return records.filter(row => (row.processing == null || row.processing === '已保存') &&
    nonblank(row.id) && positiveInteger(row.version));
}

function requireCompleted(result, fallback) {
  if (result?.status === 'completed') return;
  const status = ['unknown', 'setup_required', 'needs_review'].includes(result?.status) ? result.status : 'failed';
  fail(result?.code ?? 'item_dependency_failed', result?.message ?? fallback, status);
}

function findItem(items, id) {
  requireCondition(nonblank(id), 'item_not_found', '须提供物品编号。');
  const matches = items.filter(item => item.id === id || item.record_id === id);
  requireCondition(matches.length === 1, 'item_not_found', '找不到唯一的已登记物品。');
  return matches[0];
}

function checkVersion(expected, actual) {
  requireCondition(positiveInteger(expected) && expected === actual, 'version_conflict', '记录版本已变化或缺失，请重新读取。');
}

function ownershipFromScope(scope) {
  return ['personal', 'private', '个人'].includes(scope) ? '个人' : ['shared', 'joint', '共同'].includes(scope) ? '共同' : undefined;
}

function minorAsMoney(value) {
  requireCondition(Number.isSafeInteger(value) && value >= 0, 'invalid_amount', '订单实付须为非负整数分。');
  return `${Math.floor(value / 100)}.${String(value % 100).padStart(2, '0')}`;
}

function calendarDate(value) {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const parsed = new Date(`${value}T00:00:00Z`);
    if (Number.isFinite(+parsed) && parsed.toISOString().slice(0, 10) === value) return value;
  }
  fail('invalid_date', '日期须为有效的 YYYY-MM-DD。');
}

function candidateDate(value) {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) return calendarDate(value);
  requireCondition(typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T.+(?:Z|[+-]\d{2}:\d{2})$/.test(value),
    'invalid_date', '订单日期无效或缺少时区。');
  calendarDate(value.slice(0, 10));
  const time = Date.parse(value);
  requireCondition(Number.isFinite(time), 'invalid_date', '订单日期无效或缺少时区。');
  return new Date(time + 8 * 3600000).toISOString().slice(0, 10);
}

function validateShares(shares, ownership, user) {
  if (shares === undefined) return;
  try {
    requireCondition(Array.isArray(shares) && shares.every(row => nonblank(row?.member_id) &&
      row.member_id === row.member_id.trim()), 'invalid_share', '份额须提供有效成员编号。');
    allocateShares(0, shares);
    requireCondition(ownership !== '个人' || shares.length === 1 && shares[0].member_id === user,
      'invalid_share', '个人物品须由本人全额持有。');
  } catch {
    fail('invalid_share', '持有份额须符合物品归属且合计10000基点。');
  }
}

function confirmationDetails(args, item, context) {
  validateShares(args.owner_shares, item.ownership, context.user);
  const { enabled_at, estimate, depreciation, market_priced, included_in_financial, financial_account_id, owner_shares } = args;
  if (enabled_at !== undefined) {
    requireCondition(calendarDate(enabled_at) >= item.bought_at, 'invalid_date', '启用日期不可早于购入日期。');
  }
  if (estimate !== undefined) {
    requireCondition(nonnegativeInteger(estimate?.lifetime_cost_minor) && positiveNumber(estimate.lifetime_usage) &&
      nonblank(estimate.unit), 'invalid_estimate', '估算须提供总成本、预计用量和单位。');
  }
  if (depreciation !== undefined) {
    validateDepreciation(depreciation);
  }
  requireCondition([market_priced, included_in_financial].every(value => value === undefined || typeof value === 'boolean') &&
    (financial_account_id === undefined || nonblank(financial_account_id)), 'invalid_input', '金融账户和估值设置无效。');
  return { enabled_at, estimate, depreciation, market_priced, included_in_financial, financial_account_id, owner_shares };
}

async function confirmCandidate(args, context) {
  const request = await writeRequest('confirmation_request', args, context);
  requireCondition(nonblank(args.candidate_id), 'invalid_input', '须提供候选编号。');
  const key = await itemKey('confirmation', args.candidate_id, context);
  const completed = await readHistory(key, context);
  if (completed) {
    requireCondition(completed.request_id === args.request_id, 'candidate_already_confirmed', '该候选已确认。');
    historyConflict(completed.fingerprint === request.fingerprint);
    return { ...completed.result, replayed: true };
  }

  const matches = (await listCandidates(context)).filter(candidate => candidate.candidate_id === args.candidate_id);
  requireCondition(matches.length === 1, 'candidate_not_found', '找不到唯一的已提交订单物品候选。');
  const candidate = matches[0];
  const boughtAt = candidateDate(candidate.occurred_at);
  checkVersion(args.expected_version, candidate.version);
  const planKey = await itemKey('confirmation-plan', candidate.candidate_id, context);
  const previous = await readHistory(planKey, context);
  if (previous) {
    historyConflict(previous.fingerprint === request.fingerprint);
    requireCondition(stable(previous.candidate) === stable(candidate), 'version_conflict', '订单候选已变化，请核对原请求。');
  }

  let plan = previous;
  if (!plan) {
    let item, life;
    const scope = ownershipFromScope(candidate.scope);
    if (args.item_id !== undefined) {
      requireCondition(nonblank(args.item_id), 'invalid_input', '关联物品编号无效。');
      item = findItem((await loadItemState(context)).items, args.item_id);
      checkVersion(args.expected_item_version, item.version);
      requireCondition(!scope || scope === item.ownership, 'item_scope_conflict', '订单与物品归属不一致。');
    } else {
      const ownership = ownershipFromScope(args.ownership) ?? scope;
      requireCondition(!scope || scope === ownership, 'item_scope_conflict', '订单与登记物品归属不一致。');
      const lifeRequest = `item-${await hash([context.user, candidate.candidate_id])}`;
      life = {
        module: 'items', request_id: lifeRequest,
        data: validateLife('items', {
          name: args.name ?? candidate.product.name,
          ...((args.category ?? candidate.product.category) == null ? {} : { category: args.category ?? candidate.product.category }),
          bought_at: boughtAt, price: minorAsMoney(candidate.product.paid_minor),
          ownership, holders: args.holders ?? (ownership === '个人' ? context.user : undefined),
          ...(args.shares === undefined ? {} : { shares: args.shares }),
        }),
      };
      item = { ...life.data, id: `items-${(await hash([context.user, lifeRequest])).slice(0, 24)}` };
    }
    const details = confirmationDetails(args, item, context);
    if (!request.previous) await beginRequest(request, { candidate_id: candidate.candidate_id }, context);
    plan = { kind: 'confirmation_plan', fingerprint: request.fingerprint, request_id: args.request_id,
      candidate_id: candidate.candidate_id, item_id: item.id, record_id: item.record_id, item_version: item.version,
      candidate, details, life };
    await putRecord(historyTable, planKey, plan, context);
  }

  let { item_id, record_id, item_version } = plan;
  if (plan.life) {
    let lifeResult;
    try {
        const guard=context.env.FINANCE_WRITE_CONTEXT;
      const intent={request_id:plan.life.request_id,item_id:plan.item_id};
      if (guard) await guard.beforeWrite('statement_item_life',intent);
      lifeResult = await context.callLifeTool('manage_finance_life', plan.life, context.env, context.user);
      if (guard && lifeResult.status==='completed' && lifeResult.id===plan.item_id &&
          nonblank(lifeResult.record_id) && positiveInteger(lifeResult.version)) {
        await guard.confirmWrite('statement_item_life',intent);
      }
    } catch {
      fail('item_write_uncertain', '物品创建结果待核对，请保留原请求编号。', 'unknown');
    }
    requireCompleted(lifeResult, '物品创建未完成。');
    ({ id: item_id, record_id, version: item_version } = lifeResult);
    if (!nonblank(item_id) || !nonblank(record_id) || !positiveInteger(item_version)) {
      fail('item_write_uncertain', '物品创建结果待核对，请保留原请求编号。', 'unknown');
    }
  }

  const version = candidate.version + 1;
  const result = { status: 'completed', request_id: args.request_id, candidate_id: candidate.candidate_id,
    version, item_id, record_id, item_version };
  await putRecord(historyTable, key, {
    kind: 'confirmation', status: 'completed', request_id: args.request_id, fingerprint: request.fingerprint,
    candidate_id: candidate.candidate_id, item_id, version, candidate, details: plan.details, result,
  }, context);
  return result;
}

function completedHistory(history, kind) {
  return history.filter(entry => entry.kind === kind && entry.status === 'completed');
}

export async function readAutomaticStatementItems(store, ledger, user, pendingEvents = []) {
  const rows = await store.list('item_history');
  const excluded=reimbursedPurchaseEvents(ledger);
  for(const event of pendingEvents)excluded.add(event);
  return rows.filter(({data}) => data?.kind==='statement_item' && data.user===user &&
    ledger.committed.has(data.request_id)&&!data.candidate?.event_ids?.some(id=>excluded.has(id)))
    .map(({data})=>({item:data.item,candidate:data.candidate}));
}
async function loadItemState(context) {
  // A visible life item must have had its plan written before this history read.
  const items = await lifeRecords('items', context);
  const history = await listHistory(context);
  const automatic = context.automaticItems ? await context.automaticItems() : [];
  const indexedItems = new Map(items.map(item=>[item.id,item]));
  const confirmedOrders = new Set(completedHistory(history,'confirmation').map(entry=>entry.candidate_id));
  for (const {item,candidate} of automatic) {
    if (!indexedItems.has(item.id)) indexedItems.set(item.id,item);
    if (!confirmedOrders.has(candidate.candidate_id)) {
      history.push({kind:'confirmation',status:'completed',item_id:item.id,candidate_id:candidate.candidate_id,candidate});
      confirmedOrders.add(candidate.candidate_id);
    }
  }
  const confirmed = new Set(completedHistory(history, 'confirmation').map(entry => entry.candidate_id));
  const staged = new Set(history.filter(entry => entry.kind === 'confirmation_plan' && entry.life && !confirmed.has(entry.candidate_id))
    .map(entry => entry.item_id));
  return { items: [...indexedItems.values()].filter(item => !staged.has(item.id)), history };
}

function normalizeUsage(raw, items, boundItem) {
  requireCondition(nonblank(raw?.usage_id) && raw.usage_id.length <= 160,
    'invalid_usage', '使用记录须包含稳定编号。');
  const item = raw.item_id === undefined && boundItem ? boundItem : findItem(items, raw.item_id);
  requireCondition(!boundItem || boundItem.id === item.id, 'item_scope_conflict', '使用记录与指定物品不一致。');
  const usage = { usage_id: raw.usage_id, item_id: item.id };
  if (raw.used_at !== undefined) {
    requireCondition(raw.period_start === undefined && raw.period_end === undefined,
      'invalid_usage_date', '单日和期间只能填写其一。');
    usage.used_at = calendarDate(raw.used_at);
  } else {
    usage.period_start = calendarDate(raw.period_start);
    usage.period_end = calendarDate(raw.period_end);
  }
  if (raw.quantity === undefined) {
    requireCondition(positiveInteger(raw.count) && raw.unit === undefined, 'invalid_usage', '次数须为正整数。');
    usage.count = raw.count;
  } else {
    requireCondition(raw.count === undefined && Number.isFinite(raw.quantity) && raw.quantity > 0 &&
      nonblank(raw.unit) && raw.unit.length <= 80, 'invalid_usage', '用量须为正数且提供单位。');
    usage.quantity = raw.quantity;
    usage.unit = raw.unit.trim();
  }
  return { item, usage };
}

function checkUsage(raw, usage, item) {
  if (raw.expected_version !== undefined) checkVersion(raw.expected_version, item.version);
  const start = usage.used_at ?? usage.period_start;
  const end = usage.used_at ?? usage.period_end;
  requireCondition(start <= end && start >= item.bought_at && (!item.retired_at || end <= item.retired_at),
    'invalid_usage_date', '使用日期超出持有期间。');
}

async function importUsages(args, context) {
  const request = await writeRequest('usage_request', args, context);
  requireCondition(Array.isArray(args.usages) && args.usages.length > 0 && args.usages.length <= 100,
    'invalid_input', '每次须提供1至100条使用记录。');
  const resultKey = await itemKey('usage-result', args.request_id, context);
  const previousResult = await readHistory(resultKey, context);
  if (previousResult) return { ...previousResult.result, replayed: true };

  const { items } = await loadItemState(context);
  const boundItem = args.item_id === undefined ? null : findItem(items, args.item_id);
  if (!request.previous) await beginRequest(request, {}, context);
  const records = [];
  const importedIds = new Set();
  for (const [index, raw] of args.usages.entries()) {
    let usage;
    const outcome = { index, ...(nonblank(raw?.usage_id) ? { usage_id: raw.usage_id } : {}) };
    try {
      const normalized = normalizeUsage(raw, items, boundItem);
      usage = normalized.usage;
      const key = await itemKey('usage', usage.usage_id, context);
      const previous = await readHistory(key, context);
      if (previous) {
        historyConflict(previous.kind === 'usage' && stable(previous.usage) === stable(usage));
        const sameRequest = previous.request_id === args.request_id && !importedIds.has(usage.usage_id);
        records.push({ ...outcome, status: sameRequest ? 'imported' : 'duplicate' });
        if (sameRequest) importedIds.add(usage.usage_id);
        continue;
      }
      checkUsage(raw, usage, normalized.item);
      await putRecord(historyTable, key, {
        kind: 'usage', status: 'completed', request_id: args.request_id, usage_id: usage.usage_id, usage,
      }, context);
      importedIds.add(usage.usage_id);
      records.push({ ...outcome, status: 'imported' });
    } catch (error) {
      if (error.status !== 'failed' || !error.safeMessage) throw error;
      records.push({ ...outcome, status: 'rejected', code: error.code, message: error.safeMessage });
    }
  }
  const rejected = records.filter(row => row.status === 'rejected').length;
  const result = { status: rejected ? 'needs_review' : 'completed', request_id: args.request_id, records,
    imported: importedIds.size, duplicates: records.filter(row => row.status === 'duplicate').length, rejected };
  await putRecord(historyTable, resultKey, { kind: 'usage_result', status: 'completed', result }, context);
  return result;
}

function queryDate(args) {
  return calendarDate(args.as_of ?? shanghaiToday());
}

async function costLedger(context, includeStatementEvidence) {
  const allocations = await lifeRecords('allocations', context);
  if (!allocations.length && !includeStatementEvidence) return { allocations, events: [], orders: [], lines: [], flows: [] };
  const ledger = await context.callFinanceTool('get_statement_ledger_internal', {}, context.env, context.user);
  requireCompleted(ledger, '资金账本暂时无法读取。');
  requireCondition(Array.isArray(ledger.flows) && typeof ledger.committed?.has === 'function',
    'invalid_finance_response', '资金账本返回格式无效。');

  const flows = ledger.flows.filter(flow => flow.mode === 'detail' && nonblank(flow.date));
  const byKey = new Map(flows.map(flow => [flow.record_key, flow]));
  const dated = allocations.map(allocation => {
    const flow = byKey.get(allocation.flow_key);
    const expected = { 付款: 'expense', 退款: 'refund', 处置回款: 'income' }[allocation.type];
    return { ...allocation, date: flow?.kind === expected ? flow?.date : undefined };
  });
  if (!includeStatementEvidence) return { allocations: dated, events: [], orders: [], lines: [], flows };

  const readCommitted = async table => (await context.store.list(table))
    .filter(({ data }) => ledger.committed.has(data?.request_id)).map(({ key, data }) => ({ ...data, storage_key: key }));
  const [events, orders, lines] = await Promise.all([
    readCommitted('economic_events'), readCommitted('purchase_orders'), readCommitted('order_lines'),
  ]);
  const activeOrders=effectivePurchaseOrders(orders.map(data=>({key:data.storage_key,data})));
  const activeKeys=new Set(activeOrders.map(row=>row.key));
  return {allocations:dated,events:events.map(row=>row.event).filter(Boolean),
    orders:activeOrders.map(row=>row.data),lines:lines.filter(row=>!row.order_row_key||activeKeys.has(row.order_row_key)),flows};
}

function eventFlows(event, flows) {
  return flows.filter(flow => flow.kind === event.type &&
    (flow.statement_event_id === event.event_id || event.flow_keys?.includes(flow.record_key)));
}

function economicFact(event, flows) {
  // Gross economic rows can coexist with separate cash-tracing rows.
  const economic = eventFlows(event, flows).filter(flow => flow.statement_cash_only !== true);
  if (!economic.length || !economic.every(flow => nonnegativeInteger(flow.amount_minor) && flow.date === economic[0].date)) return null;
  const amount_minor = economic.reduce((sum, flow) => sum + flow.amount_minor, 0);
  return nonnegativeInteger(amount_minor) ? { date: economic[0].date, amount_minor } : null;
}

function wholeOrderLine(candidate, payment, { orders, lines, flows }) {
  if (!payment || payment.type !== 'expense') return false;
  const paymentFor = order => order.payments?.find(part => part.event_id === payment.event_id) ??
    (order.event_id === payment.event_id && !order.payments?.length ? { amount_minor: order.paid_minor } : null);
  const linkedOrders = orders.filter(row => row.order && paymentFor(row.order));
  return linkedOrders.length === 1 && linkedOrders.some(row => {
    const { order } = row;
    const actual = economicFact(payment, flows);
    if (order.review || order.lines?.length !== 1 || !actual || actual.amount_minor !== payment.amount_minor ||
        paymentFor(order).amount_minor !== payment.amount_minor || candidate.product.paid_minor !== order.paid_minor) return false;
    if ([candidate.order_line_id, candidate.product.order_line_id].includes(order.lines[0])) return true;
    return lines.some(line => line.order_key === (row.order_key ?? row.storage_key) &&
      line.order_line_id === candidate.order_line_id && line.product?.paid_minor === order.paid_minor);
  });
}

function statementCashForItem(item, candidates, ledger, asOf) {
  const { allocations, events, flows } = ledger;
  const sources = [];
  const missing = new Set();
  for (const candidate of candidates) {
    // The verified line allocation is independently useful even if no later payment is linked.
    if (nonnegativeInteger(candidate.product.paid_minor)) {
      sources.push({ item_id: item.id, type: 'purchase', date: candidateDate(candidate.occurred_at),
        amount_minor: candidate.product.paid_minor });
    }
  }

  const paymentById = new Map(events.filter(event => event.type === 'expense').map(event => [event.event_id, event]));
  const seenRefunds = new Set();
  for (const refund of events) {
    if (refund.type !== 'refund' || seenRefunds.has(refund.event_id)) continue;
    seenRefunds.add(refund.event_id);
    const fact = economicFact(refund, flows);
    if (!fact || fact.date > asOf) continue;
    const candidatesForRefund = candidates.filter(candidate => candidate.event_ids.includes(refund.original_event_id) ||
      candidate.event_ids.includes(refund.event_id) || nonblank(refund.order_line_id) &&
      [candidate.order_line_id,candidate.product.order_line_id,candidate.product.source_line_id,candidate.product.line_id].includes(refund.order_line_id));
    if (!candidatesForRefund.length) continue;
    const linked = candidatesForRefund.filter(candidate => {
      if (nonblank(refund.order_line_id)) return [candidate.order_line_id,candidate.product.order_line_id,candidate.product.source_line_id,candidate.product.line_id].includes(refund.order_line_id);
      const payment = paymentById.get(refund.original_event_id);
      return candidate.event_ids.includes(refund.original_event_id) && wholeOrderLine(candidate, payment, ledger);
    });
    if (linked.length !== 1) {
      missing.add('refund_line');
      continue;
    }

    const refundFlows = eventFlows(refund, flows);
    if (allocations.some(allocation => allocation.type === '退款' && allocation.date &&
        refundFlows.some(flow => flow.record_key === allocation.flow_key))) continue;
    sources.push({ item_id: item.id, type: 'refund', ...fact });
  }
  return { sources, missing: [...missing] };
}

async function getCosts(args, context) {
  const asOf = queryDate(args);
  const { items, history } = await loadItemState(context);
  const selected = args.item_id === undefined ? items : [findItem(items, args.item_id)];
  const selectedIds = new Set(selected.map(item => item.id));
  const candidateLinks = completedHistory(history, 'confirmation')
    .filter(entry => selectedIds.has(entry.item_id) && candidateDate(entry.candidate.occurred_at) <= asOf);
  const [legacyUsages, ledger] = await Promise.all([
    lifeRecords('usages', context),
    costLedger(context, candidateLinks.some(entry => entry.candidate.event_ids?.length)),
  ]);
  const usages = [...legacyUsages, ...completedHistory(history, 'usage').map(entry => entry.usage)];
  const records = [];
  for (const item of selected.sort((a, b) => a.id.localeCompare(b.id))) {
    const enriched = itemFacts(item, history, asOf, context.user);
    const candidates = candidateLinks.filter(entry => entry.item_id === item.id)
      .map(entry => ({ ...entry.candidate, event_ids: entry.candidate.event_ids ?? [] }))
      .sort((a, b) => a.candidate_id.localeCompare(b.candidate_id));
    const { sources, missing } = statementCashForItem(item, candidates, ledger, asOf);
    const allocations = [...ledger.allocations, ...sources];
    const cost = calculateItemCosts({ item: enriched, usages, allocations, history: enriched.history, as_of: asOf });
    if (!cost) continue;
    const purchase_sources = candidates.map(({ candidate_id, order_line_id, occurred_at, product, grade, event_ids }) =>
      ({ candidate_id, order_line_id, occurred_at, product, grade, event_ids }));
    records.push({ item_id: item.id, record_id: item.record_id, name: item.name, version: item.version,
      ownership: item.ownership, history_version: historyVersion(item, history), ...cost, missing: [...cost.missing, ...missing], purchase_sources });
  }
  return { status: 'completed', as_of: asOf, amount_unit: 'CNY_minor', ...(await paginate(records, args)) };
}

async function addValuation(args, context) {
  const request = await writeRequest('valuation', args, context);
  if (request.previous) return { ...request.previous.result, replayed: true };
  requireCondition(nonblank(args.item_id) && nonblank(args.condition) && args.condition.length <= 500 &&
    nonblank(args.evidence) && args.evidence.length <= 2000, 'invalid_input', '须提供物品编号、使用状态和估值依据。');
  const date = calendarDate(args.as_of);
  requireCondition(nonnegativeInteger(args.expected_sale_minor) && nonnegativeInteger(args.transaction_fees_minor),
    'invalid_amount', '预期成交金额和交易费用须为非负整数分。');
  if (args.expires_at !== undefined) {
    requireCondition(calendarDate(args.expires_at) > date, 'invalid_valuation_date', '估值失效日须晚于估值日。');
  }

  const { items, history } = await loadItemState(context);
  const item = findItem(items, args.item_id);
  checkVersion(args.expected_version, item.version);
  const enriched = itemFacts(item, history, date, context.user);
  const holding = calculateItemCosts({ item: enriched, history: enriched.history, as_of: date });
  requireCondition(item.bought_at && holding && holding.status !== 'sold', 'invalid_valuation_date', '估值日期超出持有期间。');
  requireCondition(enriched.level === undefined || enriched.level === 'L3', 'item_valuation_ineligible', '此物品等级不纳入实物资产估值。');
  validateShares(args.owner_shares, item.ownership, context.user);

  const latestVersion = completedHistory(history, 'valuation').filter(entry => entry.item_id === item.id)
    .reduce((max, entry) => Math.max(max, entry.valuation.version), 0);
  requireCondition(args.expected_valuation_version === undefined || args.expected_valuation_version === latestVersion,
    'version_conflict', '估值版本已变化，请重新读取。');
  const valuation = {
    type: 'valuation', item_id: item.id, date, verified: true, version: latestVersion + 1,
    expected_sale_minor: args.expected_sale_minor, transaction_fees_minor: args.transaction_fees_minor,
    condition: args.condition.trim(), evidence: args.evidence.trim(), expires_at: args.expires_at,
  };
  const ownership = args.owner_shares && { type: 'ownership', item_id: item.id, date,
    shares: args.owner_shares, version: historyVersion(item, history) + 1 };
  const result = { status: 'completed', request_id: args.request_id, item_id: item.id, item_version: item.version, valuation };
  await beginRequest(request, { status: 'completed', item_id: item.id, valuation, ownership, result }, context);
  return result;
}

function itemFacts(item, history, asOf, user) {
  const confirmations = completedHistory(history, 'confirmation').filter(entry => entry.item_id === item.id &&
    candidateDate(entry.candidate.occurred_at) <= asOf)
    .sort((a, b) => a.candidate.candidate_id.localeCompare(b.candidate.candidate_id));
  const primary = confirmations.find(entry => entry.candidate.grade === 'L3') ?? confirmations[0];
  const grade = primary?.candidate.grade;
  const level = ['L2', 'L3'].includes(grade) ? grade : undefined;
  const facts = completedHistory(history, 'lifecycle').map(entry => entry.event)
    .filter(event => event?.item_id === item.id);
  for (const entry of completedHistory(history, 'valuation')) {
    if (entry.item_id !== item.id) continue;
    facts.push(entry.valuation);
    if (entry.ownership) facts.push(entry.ownership);
  }
  const legacyValuation = item.valuation != null && item.valuation_at
    ? { date: item.valuation_at, expected_sale_minor: parseMoney(item.valuation), verified: false } : undefined;
  const enabled_at = primary?.details?.enabled_at ?? (facts.some(fact => fact.type === 'enable') ? null : item.enabled_at);
  return { ...item, ...primary?.details, enabled_at, level, history: facts, valuation: legacyValuation,
    ...(item.ownership === '个人' ? { owner_id: user } : {}) };
}

async function getNetWorth(args, context) {
  const asOf = queryDate(args);
  const [{ items, history }, financial] = await Promise.all([
    loadItemState(context), context.callFinanceTool('get_finance_overview', { as_of: asOf }, context.env, context.user),
  ]);
  requireCompleted(financial, '资金账本暂时无法读取。');
  const physicalItems = items.sort((a, b) => a.id.localeCompare(b.id))
    .map(item => itemFacts(item, history, asOf, context.user));
  const report = calculateNetWorth({ financial, items: physicalItems, as_of: asOf, self_member_id: context.user });
  return { status: 'completed', amount_unit: 'CNY_minor', ...report };
}

function validateDepreciation(policy) {
  requireCondition(nonnegativeInteger(policy?.residual_minor) &&
    (policy.method === 'straight_line' && positiveInteger(policy.life_days) &&
      policy.lifetime_usage === undefined && policy.unit === undefined ||
     policy.method === 'usage' && positiveNumber(policy.lifetime_usage) &&
      nonblank(policy.unit) && policy.life_days === undefined),
  'invalid_depreciation', '须提供有效的折旧方法、残值及相应的年限或用量。');
  requireCondition(Object.keys(policy).every(key => Object.hasOwn(depreciationPolicy.properties, key)),
    'invalid_depreciation', '折旧参数含不支持的字段。');
}

function historyVersion(item, history) {
  const count = history.filter(entry => entry.status === 'completed' && entry.item_id === item.id &&
    ['lifecycle', 'valuation'].includes(entry.kind)).length;
  return item.version + count;
}

async function appendItemHistory(args, context) {
  const request = await writeRequest('lifecycle', args, context);
  if (request.previous) return { ...request.previous.result, replayed: true };
  const data = args.data;
  requireCondition(data && typeof data === 'object' && !Array.isArray(data) && historyKinds.includes(data.kind),
    'invalid_item_history', '须指定可用的变更类型和日期。');
  const allowed = ['kind', 'date', ...(data.kind === 'ownership' ? ['shares', 'expires_at'] :
    data.kind === 'depreciation' ? ['policy'] : [])];
  requireCondition(Object.keys(data).every(key => allowed.includes(key)), 'invalid_item_history', '变更含不适用的字段。');

  const date = calendarDate(data.date);
  const { items, history } = await loadItemState(context);
  const item = findItem(items, args.item_id);
  const previousVersion = historyVersion(item, history);
  checkVersion(args.expected_version, previousVersion);
  requireCondition(item.bought_at && date >= item.bought_at, 'invalid_item_history', '变更日期不可早于购入日期。');
  const current = itemFacts(item, history, date, context.user);
  const holding = calculateItemCosts({ item: current, history: current.history, as_of: date });
  requireCondition(holding && holding.status !== 'sold', 'invalid_item_history', '处置后的物品不可追加变更。');

  const version = previousVersion + 1;
  const event = { item_id: item.id, type: data.kind, date, version, verified: true };
  if (data.kind === 'ownership') {
    requireCondition(data.shares !== undefined, 'invalid_share', '持有份额必填。');
    validateShares(data.shares, item.ownership, context.user);
    if (data.expires_at !== undefined) {
      requireCondition(calendarDate(data.expires_at) > date, 'invalid_item_history', '份额失效日须晚于生效日。');
      event.expires_at = data.expires_at;
    }
    event.shares = data.shares;
  } else if (data.kind === 'depreciation') {
    validateDepreciation(data.policy);
    event.policy = data.policy;
  } else {
    const allowedStates = {
      enable: ['pending', 'active'], pause: ['active'], resume: ['paused'],
      retire: ['pending', 'active', 'paused'], dispose: ['pending', 'active', 'paused', 'retired'],
    };
    requireCondition(allowedStates[data.kind].includes(holding.status) &&
      (data.kind !== 'enable' || !current.enabled_at && !current.history.some(fact => fact.type === 'enable')),
    'invalid_item_history', '此日期的物品状态不支持该变更。');
  }

  const result = { status: 'completed', request_id: args.request_id, item_id: item.id,
    item_version: item.version, version, event };
  await beginRequest(request, { status: 'completed', item_id: item.id, event, result }, context);
  return result;
}
