import {classificationTotals} from './classification-chart.mjs';
import {shanghaiToday} from './calendar.mjs';
import {feishuBase,feishuRecordUrl} from './feishu.mjs';
import {parseMoney} from './domain.mjs';
import {callFinanceTool as readFinance} from './service.mjs';
import {callLifeTool as readLife, readLifeWorkbenchModules} from './life.mjs';

export const WORKBENCH_SECTIONS = Object.freeze(['overview', 'transactions', 'assets', 'items', 'plans']);

const lifeModules = {items: ['items'], plans: ['goals', 'decisions', 'reports']};
const monthPattern = /^\d{4}-(0[1-9]|1[0-2])$/;
const text = value => typeof value === 'string' && value.trim() ? value.trim() : null;
const minor = value => Number.isSafeInteger(value) ? value : null;
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const list = value => Array.isArray(value) ? value : [];
const scope = value => ({private: '个人', shared: '共同', 个人: '个人', 共同: '共同'})[value] ?? null;

function day(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const parsed = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value ? value : null;
}

function monthEnd(month) {
  const date = new Date(`${month}-01T00:00:00Z`);
  date.setUTCMonth(date.getUTCMonth() + 1, 0);
  return date.toISOString().slice(0, 10);
}

export function normalizeWorkbenchMonth(month, today = shanghaiToday()) {
  month ??= today.slice(0, 7);
  return typeof month === 'string' && monthPattern.test(month) ? month : null;
}

function yuanMinor(value) {
  if (typeof value === 'string') {
    try {
      return parseMoney(value);
    } catch {
      return null;
    }
  }
  if (!Number.isFinite(value)) return null;
  // Life's calculated costs are yuan numbers and can have fractional cents.
  const [mantissa, exponent = '0'] = String(value).split('e');
  return minor(Math.round(Number(`${mantissa}e${Number(exponent) + 2}`)));
}

function projectionJson(value) {
  try {
    return typeof value === 'string' ? JSON.parse(value) : null;
  } catch {
    return null;
  }
}

function reimbursementRow(fields) {
  const allocation = projectionJson(fields.往来分配明细);
  const available_minor = minor(fields.往来可分配分);
  if (!allocation && available_minor === null) return null;
  return {
    purchase_minor: minor(allocation?.purchase_minor) ?? 0,
    received_minor: minor(allocation?.received_minor) ?? 0,
    returned_minor: minor(allocation?.returned_minor) ?? 0,
    merchant_refund_minor: minor(allocation?.merchant_refund_minor) ?? 0,
    case_ids: list(allocation?.case_ids).filter(id => text(id)),
    available_minor, roles: list(projectionJson(fields.往来可选角色)).filter(role => text(role))
  };
}

function verifiedLink(value, base) {
  if (!base) return null;
  const url = feishuBase(value);
  if (!url || url.origin !== base.origin) return null;
  return url.pathname.replace(/\/$/, '') === base.pathname.replace(/\/$/, '') ? url.href : null;
}

export function workbenchFailure(status, message) {
  const messages = {
    setup_required: '请完成飞书授权并核对台账配置。',
    unavailable: '暂时无法读取工作台数据，请稍后重试。',
    bad_request: '工作台查询参数无效。'
  };
  return {status, message: message ?? messages[status]};
}

function serviceFailure(error) {
  const kind = error?.kind ?? error?.diagnostics?.kind;
  if (error?.status === 'setup_required' || kind === 'authentication' || kind === 'configuration') {
    return workbenchFailure('setup_required');
  }
  return workbenchFailure(error?.status === 'bad_request' ? 'bad_request' : 'unavailable');
}

function emptySummary(coverage_text) {
  return {
    net_minor: null, personal_minor: null, shared_minor: null, income_minor: null, refund_minor: null,
    reimbursement_receivable_minor: null, reimbursement_payable_minor: null, reimbursement_open_count: null,
    self_asset_minor: null, coverage_text, asset_known: null, accounts_total: null, review_count: null
  };
}

function monthlyTransactions(rows, base) {
  const byKey = new Map();
  for (const {record_key, fields} of rows) {
    if (!text(record_key) || byKey.has(record_key)) continue;
    const proof = verifiedLink(fields.原图来源, base);
    byKey.set(record_key, {
      key: record_key, record_key: text(fields.流水记录键) ??
        (record_key.startsWith('activity:') ? text(record_key.slice('activity:'.length)) : null),
      date: day(fields.日期), start: day(fields.期间起), end: day(fields.期间止),
      title: text(fields.收支名称) ?? '资金变动', merchant: text(fields.商户用途),
      kind: text(fields.收支类型), scope: scope(fields.个人公有), channel: text(fields.支付渠道),
      category: text(fields.分类) ?? '未分类', category_id: text(fields.分类编号),
      category_source: text(fields.分类来源), category_state: text(fields.分类状态), category_parts: text(fields.分类拆分),
      version: minor(fields.流水版本), amount_minor: minor(fields.金额分),
      report_amount_minor: minor(fields.收支统计分 ?? (fields.纳入统计 === '是' ? fields.金额分 : 0)),
      reimbursement: reimbursementRow(fields),
      ...(proof ? {proof_url: proof} : {}), proof_state: text(fields.原图状态),
      granularity: text(fields.统计层级), included: fields.纳入统计 === '是'
    });
  }
  return [...byKey.values()].sort((a, b) =>
    (b.date ?? b.end ?? '').localeCompare(a.date ?? a.end ?? '') || a.key.localeCompare(b.key));
}

function assetRows(dashboard, rows, month, asOf, hasPeriod, current, base) {
  const latest = new Map();
  if (hasPeriod) {
    for (const {fields} of rows) {
      const id = text(fields.账户编号), date = day(fields.日期);
      if (id && date && date <= asOf && (!latest.has(id) || latest.get(id).日期 < date)) latest.set(id, fields);
    }
  }
  const accounts = Array.isArray(dashboard.accounts)
    ? dashboard.accounts : [...latest.keys()].map(account_id => ({account_id}));
  return accounts.filter(account => text(account?.account_id)).map(account => {
    const fields = latest.get(account.account_id) ?? {};
    const date = day(current ? account.snapshot_source?.as_of ?? fields.日期 : fields.日期);
    const balance_minor = minor(current && Object.hasOwn(account, 'balance_minor') ? account.balance_minor : fields.金额分);
    const self_minor = minor(current && Object.hasOwn(account, 'self_minor') ? account.self_minor : fields.本人应占分);
    const evidence = date && date === fields.日期;
    const proof = evidence ? verifiedLink(fields.原图来源, base) : null;
    const basis = text(fields.余额范围);
    const coverage = balance_minor === null ? '缺少已确认余额'
      : [date && date.slice(0, 7) !== month ? '沿用此前快照' : null, basis].filter(Boolean).join('。') || null;
    return {
      key: account.account_id, name: text(fields.账户名称) ?? text(account.source?.name) ?? '未命名账户',
      scope: scope(fields.个人公有 ?? account.source?.ownership), balance_minor, self_minor, date, coverage,
      ...(proof ? {proof_url: proof} : {}), proof_state: evidence ? text(fields.原图状态) : null
    };
  });
}

function openTasks(dashboard, base) {
  const reviews = list(dashboard.reviews);
  const closed = new Set(reviews.filter(review => review?.status === 'closed').map(review => review.review_id));
  const display = new Map(list(dashboard.projection_rows)
    .filter(row => row?.table === 'reviews' && row.fields?.状态 === 'open')
    .map(row => [row.record_key, row.fields]));
  const tasks = new Map();
  for (const review of reviews) {
    const id = text(review?.review_id);
    if (!id || review.status !== 'open' || closed.has(id) || tasks.has(id)) continue;
    const fields = display.get(id);
    const href = verifiedLink(fields?.原图来源, base);
    tasks.set(id, {
      id, title: '资料待核对', detail: text(fields?.问题原因) ?? '请核对原始资料。',
      ...(href ? {href} : {}), kind: 'review'
    });
  }
  const review_count = Array.isArray(dashboard.reviews) ? tasks.size : count(dashboard.review_count);
  for (const request of list(dashboard.pending_requests)) {
    if (!text(request)) continue;
    const id = `request:${request}`;
    tasks.set(id, {id, title: '批次待确认', detail: `请查询原批次 ${request}`, kind: 'request'});
  }
  return {tasks: [...tasks.values()], review_count};
}

const trendBalanceKeys = ['total_minor', 'products_minor', 'deposits_minor'];
const trendCashflowKeys = ['income_minor', 'expense_minor', 'refund_minor', 'net_expense_minor'];
const trendAmounts = (value, keys) => Object.fromEntries(keys.map(key => [key, minor(value?.[key])]));
const trendStrings = values => list(values).map(text).filter(Boolean);

function trendCoverage(value) {
  return {
    known_accounts: count(value?.known_accounts), account_count: count(value?.account_count),
    missing_accounts: trendStrings(value?.missing_accounts)
  };
}

function projectMonthlyTrend(trend) {
  if (!Array.isArray(trend?.months)) return undefined;
  const {recent} = trend;
  return {
    as_of: day(trend.as_of),
    recent: recent ? {
      first_date: day(recent.first_date), last_date: day(recent.last_date),
      ...trendAmounts(recent, trendBalanceKeys), ...trendCoverage(recent)
    } : null,
    months: trend.months.filter(row => typeof row?.month === 'string' && monthPattern.test(row.month)).map(row => ({
      month: row.month, as_of: day(row.as_of), closed: row.closed === true,
      chart_segment: text(row.chart_segment) ?? minor(row.chart_segment),
      balances: trendAmounts(row.balances, trendBalanceKeys),
      balance_deltas: trendAmounts(row.balance_deltas, trendBalanceKeys),
      coverage: {...trendCoverage(row.coverage), scope_changed: row.coverage?.scope_changed === true},
      cashflow: trendAmounts(row.cashflow, trendCashflowKeys),
      cashflow_deltas: trendAmounts(row.cashflow_deltas, trendCashflowKeys),
      coverage_note: text(row.coverage_note),
      comparison: list(row.comparison).filter(entry =>
        ['income', 'expense'].includes(entry?.kind) && text(entry.category)).map(entry => ({
        kind: entry.kind, category: text(entry.category),
        current_minor: minor(entry.current_minor), previous_minor: minor(entry.previous_minor),
        delta_minor: minor(entry.delta_minor), record_keys: trendStrings(entry.record_keys)
      }))
    }))
  };
}

function financeProjection(dashboard, base, today) {
  const dashboardDate = day(dashboard.as_of) ?? today;
  const periods = new Map(), activityRows = new Map(), assets = [];
  for (const row of dashboard.projection_rows) {
    const fields = row?.fields;
    if (!fields || (fields.状态 !== undefined && fields.状态 !== 'active')) continue;
    const month = fields.月份;
    if (row.table === 'assets') assets.push(row);
    if (row.table === 'months' && monthPattern.test(month) && month <= today.slice(0, 7)) periods.set(month, fields);
    if (row.table === 'activities' && monthPattern.test(month)) {
      if (!activityRows.has(month)) activityRows.set(month, []);
      activityRows.get(month).push(row);
    }
  }
  return {dashboard, base, today, dashboardDate, periods, activityRows, assets,
    months: [...periods.keys()].sort().reverse(), monthly_trend: projectMonthlyTrend(dashboard.monthly_trend),
    ...openTasks(dashboard, base)};
}

function financeViews(projection, month) {
  const {dashboard, base, today, dashboardDate, periods, activityRows, months, tasks, review_count} = projection;
  const period = periods.get(month);
  const asOf = [today, dashboardDate, month && monthEnd(month), day(period?.统计截止日期)].filter(Boolean).sort()[0];
  const atDashboardDate = asOf === dashboardDate && dashboardDate.slice(0, 7) === month;
  const current = atDashboardDate ? dashboard.month : null;
  const hasPeriod = Boolean(period || current);
  const monthlyMinor = (label, key) => minor(period?.[`${label}分`] ?? current?.[key]);
  const accountsTotal = count(dashboard.coverage?.accounts_total) ??
    (Array.isArray(dashboard.accounts) ? dashboard.accounts.length : null);
  const assets = assetRows(dashboard, projection.assets, month, asOf, hasPeriod, atDashboardDate, base);
  const assetKnown = atDashboardDate && hasPeriod
    ? count(dashboard.coverage?.self_known) ?? assets.filter(row => row.self_minor !== null).length
    : assets.filter(row => row.self_minor !== null).length;
  const fullSelfAsset = hasPeriod && accountsTotal !== 0
    ? minor(atDashboardDate ? dashboard.self_minor : period?.本人资产分) : null;
  const mayShowSubtotal = hasPeriod && atDashboardDate && asOf === today && assetKnown > 0 && accountsTotal !== 0;
  const selfAsset = fullSelfAsset ?? (mayShowSubtotal ? minor(dashboard.known_self_minor) : null);
  const coverage = text(period?.资料完整度) ?? '已确认小计，月度资料完整性待核对';
  const coverageText = hasPeriod ? `${month}-01 至 ${asOf}。${coverage.replaceAll('；', '。')}`
    : month ? `${month} 暂无有效月度统计期间。` : null;
  const notes = [];
  if (accountsTotal === 0) notes.push('暂无已登记资产账户。');
  else if (fullSelfAsset === null) {
    const knownAccounts = accountsTotal === null ? `${assetKnown}` : `${assetKnown}/${accountsTotal}`;
    if (selfAsset !== null) notes.push(`本人资产为已确认小计，覆盖 ${knownAccounts} 个账户。`);
    else if (accountsTotal === null) notes.push('本人资产合计缺少足够资料。');
    else notes.push(`${knownAccounts} 个账户有已确认的本人值，本人资产合计待补齐。`);
  }
  const summary = {
    net_minor: monthlyMinor('净支出', 'net_expense_minor'),
    personal_minor: monthlyMinor('个人消费', 'personal_expense_minor'),
    shared_minor: monthlyMinor('共同消费', 'shared_expense_minor'),
    income_minor: monthlyMinor('收入', 'income_minor'),
    refund_minor: monthlyMinor('退款', 'refund_minor'),
    reimbursement_receivable_minor: monthlyMinor('待收代垫', 'reimbursement_receivable_minor') ??
      yuanMinor(period?.['待收代垫（元）']),
    reimbursement_payable_minor: monthlyMinor('待退代买', 'reimbursement_payable_minor') ??
      yuanMinor(period?.['待退代买（元）']),
    reimbursement_open_count: count(period?.往来未结笔数 ?? current?.reimbursement_open_count),
    self_asset_minor: selfAsset, coverage_text: coverageText, asset_known: assetKnown,
    accounts_total: accountsTotal, review_count
  };
  const result = {status: 'completed', month, as_of: asOf, base_url: base?.href ?? null, months, summary, notes};
  const assetNotes = !atDashboardDate && hasPeriod
    ? [...notes, '历史资产明细使用截止日前最近快照，明细中的本人应占按快照日计算。'] : notes;
  const transactions = monthlyTransactions(activityRows.get(month) ?? [], base);
  const categories = classificationTotals(transactions);
  const {monthly_trend} = projection;
  return {
    overview: {...result, section: 'overview', tasks, categories, ...(monthly_trend ? {monthly_trend} : {})},
    transactions: {...result, section: 'transactions', categories, transactions},
    assets: {...result, section: 'assets', notes: assetNotes, assets}
  };
}

async function loadFinanceProjection(env, user, today, callFinanceTool) {
  const dashboard = await callFinanceTool('get_finance_dashboard', {as_of: today}, env, user);
  if (dashboard?.status !== 'completed' || !Array.isArray(dashboard.projection_rows)) return serviceFailure(dashboard);
  return financeProjection(dashboard, feishuBase(env.FEISHU_BASE_URL), today);
}

export async function getWorkbenchFinanceSnapshot({env = {}, user}, {callFinanceTool = readFinance} = {}) {
  const today = shanghaiToday();
  try {
    const projection = await loadFinanceProjection(env, user, today, callFinanceTool);
    if (projection.status) return projection;
    const months = new Set([...projection.months, ...projection.activityRows.keys(),
      today.slice(0, 7), projection.dashboardDate.slice(0, 7)]);
    const pages = new Map([['', financeViews(projection, null)]]);
    for (const month of months) pages.set(month, financeViews(projection, month));
    return {status: 'completed', as_of: today, pages};
  } catch (error) {
    return serviceFailure(error);
  }
}

export function selectWorkbenchFinanceViews(pages, month) {
  if (pages.has(month)) return pages.get(month);
  const end = monthEnd(month);
  return Object.fromEntries(Object.entries(pages.get('')).map(([section, view]) => [section, {
    ...view, month, as_of: view.as_of < end ? view.as_of : end,
    summary: {...view.summary, coverage_text: `${month} 暂无有效月度统计期间。`}
  }]));
}

function lifeBindings(env) {
  try {
    return JSON.parse(env.FINANCE_LIFE_TABLE_IDS ?? '{}') ?? {};
  } catch {
    return {};
  }
}

function itemRow(common, record) {
  const price = yuanMinor(record.price);
  const uses = count(record.uses);
  return {
    ...common, state: text(record.status ?? record.processing),
    price_minor: price, net_minor: price === null ? null : yuanMinor(record.net_cost),
    daily_minor: yuanMinor(record.manual_daily) ?? (price === null ? null : yuanMinor(record.daily_cost)),
    unit_minor: price !== null && uses > 0 ? yuanMinor(record.unit_cost) : null,
    uses, warranty: text(record.warranty_state ?? record.warranty_at),
    method: text(record.cost_basis), category: text(record.category) ?? '待分类',
    category_label: text(record.category) ?? '待分类', category_id: text(record.category_id), management_level: text(record.management_level)
  };
}

function planRow(common, module, record) {
  if (module === 'goals') return {
    ...common, type: 'goal', status: text(record.goal_state ?? record.status),
    date: day(record.start), until: day(record.end), detail: text(record.type)
  };
  if (module === 'decisions') return {
    ...common, type: 'decision', status: text(record.decision_state ?? record.status),
    date: day(record.started_at), until: day(record.until), detail: text(record.category)
  };
  return {
    ...common, type: 'report', status: text(record.freshness ?? record.status),
    date: day(record.start), until: day(record.end), detail: text(record.scope)
  };
}

async function lifeSection(response, base, env, user, callLifeTool) {
  const modules = lifeModules[response.section], bindings = lifeBindings(env);
  const batchRead = callLifeTool === readLife;
  if (batchRead &&
      (!env.FEISHU_APP_TOKEN || !modules.every(module => /^tbl[A-Za-z0-9]+$/.test(bindings[module])))) {
    return workbenchFailure('setup_required');
  }
  const batch = batchRead ? await readLifeWorkbenchModules(modules, env, user) : null;
  const rows = [];
  let needsSync = false;
  for (const module of modules) {
    const cursors = new Set(), keys = new Set();
    let cursor;
    for (;;) {
      const page = batchRead ? batch?.[module]
        : await callLifeTool('get_finance_life', {module, limit: 100, include_private: false, ...(cursor ? {cursor} : {})}, env, user);
      if (page?.status !== 'completed' || !Array.isArray(page.records) || typeof page.has_more !== 'boolean') {
        return serviceFailure(page);
      }
      if (batchRead && page.has_more) return workbenchFailure('unavailable');
      needsSync ||= page.sync_required === true;
      for (const record of page.records) {
        const key = text(record?.id) ?? text(record?.record_id);
        if (!key || record.processing === '已撤销' || keys.has(key)) continue;
        keys.add(key);
        const href = feishuRecordUrl(base, bindings[module], record.record_id) ?? verifiedLink(record.purchase_source?.url ?? record.purchase_source?.record_url,base);
        const common = {key, name: text(record.name) ?? '未命名记录', ...(href ? {href} : {})};
        rows.push(module === 'items' ? itemRow(common, record) : planRow(common, module, record));
      }
      if (!page.has_more) break;
      cursor = page.cursor;
      if (typeof cursor !== 'string' || !cursor || cursors.has(cursor)) return workbenchFailure('unavailable');
      cursors.add(cursor);
    }
  }
  const month = response.as_of.slice(0, 7);
  const summary = emptySummary('按当前生活记录展示。');
  return {
    ...response, months: [month], summary, [response.section]: rows,
    notes: needsSync ? ['部分生活记录待同步，计算值以最近同步为准。'] : []
  };
}

export async function getWorkbench(
  {section, month, env = {}, user} = {},
  {callFinanceTool = readFinance, callLifeTool = readLife} = {}
) {
  section ??= 'overview';
  if (!WORKBENCH_SECTIONS.includes(section)) return workbenchFailure('bad_request', '工作台分区无效。');
  const today = shanghaiToday();
  month = normalizeWorkbenchMonth(month, today);
  if (!month) return workbenchFailure('bad_request', '月份须为有效的 YYYY-MM。');
  try {
    if (Object.hasOwn(lifeModules, section)) {
      const base = feishuBase(env.FEISHU_BASE_URL);
      const response = {status: 'completed', section, month, as_of: today, base_url: base?.href ?? null};
      return await lifeSection(response, base, env, user, callLifeTool);
    }
    const projection = await loadFinanceProjection(env, user, today, callFinanceTool);
    return projection.status ? projection : financeViews(projection, month)[section];
  } catch (error) {
    return serviceFailure(error);
  }
}
