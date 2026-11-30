import {allocateShares} from './domain.mjs';

const balanceKeys = ['total_minor', 'products_minor', 'deposits_minor'];
const flowLabels = {income: '收入', expense: '支出', refund: '退款'};
const flowKinds = Object.keys(flowLabels);
const cashflowKeys = [...flowKinds.map(kind => kind + '_minor'), 'net_expense_minor'];
const maxMinor = BigInt(Number.MAX_SAFE_INTEGER);
const securityKinds = new Set(['investment', 'security', 'securities', 'stock', 'broker', 'brokerage']);
const scopeAliases = new Map([
  ['可用余额', 'available_balance'],
  ['可用余额(不代表账户全部资产)', 'available_balance'],
  ['截图展示的微信零钱余额', 'displayed_wallet_change'],
  ['总资产', 'total_assets'],
  ['账户总资产', 'total_assets'],
  ['account_total', 'total_assets'],
  ['total_balance', 'total_assets']
]);

const valuesFor = (keys, valueOf = () => null) => Object.fromEntries(keys.map(key => [key, valueOf(key)]));
const label = value => typeof value === 'string' ? value.trim() : '';
const token = value => label(value).normalize('NFKC').toLowerCase().replace(/\s+/g, ' ');
const toMinor = amount => amount >= -maxMinor && amount <= maxMinor ? Number(amount) : null;
const sumMinor = amounts => toMinor(amounts.reduce((sum, amount) => sum + BigInt(amount), 0n));
const difference = (current, previous) => current === null || previous === null
  ? null : toMinor(BigInt(current) - BigInt(previous));

function shiftMonth(month, offset) {
  const day = new Date(month + '-01T00:00:00Z');
  day.setUTCMonth(day.getUTCMonth() + offset);
  return day.toISOString().slice(0, 7);
}

function monthEnd(month) {
  const day = new Date(month + '-01T00:00:00Z');
  day.setUTCMonth(day.getUTCMonth() + 1, 0);
  return day.toISOString().slice(0, 10);
}

function isDay(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const day = new Date(value + 'T00:00:00Z');
  return Number.isFinite(+day) && day.toISOString().slice(0, 10) === value;
}

function privateAccounts(accounts, user) {
  return new Map(accounts.filter(account => account.ownership === 'private' && account.owner_id === user)
    .map(account => {
      const {id, name, opened_on, opened_at, opening_date, open_date} = account;
      const dates = new Set([opened_on, opened_at, opening_date, open_date].filter(isDay));
      const security = securityKinds.has(token(account.kind || account.type)) ||
        [name, account.institution, account.asset_category, account.category].some(value =>
          /券商|证券(?:账户|投资|公司|有限|股份|[ (·-]|$)|\b(?:securities|brokerage)\b/.test(token(value)));
      return [id, {
        id, name: label(name) || id, opened: dates.size === 1 ? dates.values().next().value : null,
        bucket: security ? 'products_minor' : 'deposits_minor',
        scope: token(account.balance_scope || account.balance_basis || account.scope)
      }];
    }));
}

const openedBy = (account, day) => !account.opened || account.opened <= day;

function confirmedSnapshot(row, account, cutoff) {
  const {data, original = {}} = row;
  if (!Number.isSafeInteger(data.balance_minor) || data.as_of > cutoff || !openedBy(account, data.as_of)) return null;
  const guess = [data, original].some(source =>
    source?.date_confirmed === false || [source?.date_basis, source?.date_source, source?.date_note, source?.note]
      .some(value => /date[_ -]?(?:unknown|estimated)|^(?:first[_ -]?)?upload[_ -]?(?:date|day)$|^estimated$|按.{0,8}上传[日时]|日期.{0,6}(?:待核实|不明|不详|未确认|推定)|截图无完整日期/.test(token(value))));
  if (guess) return null;
  const rawScope = token(data.balance_scope || data.balance_basis || original?.balance_scope || original?.balance_basis) || account.scope;
  const scope = scopeAliases.get(rawScope) ?? rawScope;
  if (account.bucket === 'products_minor' && (
    /可用余额|可用资金|资金余额|持仓市值|证券市值|股票市值/.test(scope) ||
    /^(?:available[_ -](?:balance|cash|funds)|cash(?:[_ -](?:balance|only))?|market[_ -]value|(?:position|holdings|securities)[_ -](?:value|only))$/.test(scope)
  )) return null;
  return {date: data.as_of, amount: data.balance_minor, scope};
}

function indexSnapshots(snapshots, accounts, asOf) {
  const exact = new Map(), recent = new Map();
  for (const row of snapshots) {
    const {account_id: id} = row.data;
    const account = accounts.get(id);
    if (!account) continue;
    const snapshot = confirmedSnapshot(row, account, asOf);
    if (!snapshot) continue;
    if (!exact.has(snapshot.date)) exact.set(snapshot.date, new Map());
    exact.get(snapshot.date).set(id, snapshot);
    if (!recent.has(id) || recent.get(id).date < snapshot.date) recent.set(id, snapshot);
  }
  return {exact, recent};
}

function coveredBalances(accounts, known, requireComplete) {
  const coverage = {
    known_accounts: known.size, account_count: accounts.size,
    missing_accounts: [...accounts.keys()].sort().filter(id => !known.has(id)).map(id => accounts.get(id).name)
  };
  const balances = valuesFor(balanceKeys, key => {
    const group = [...accounts.values()].filter(account => key === 'total_minor' || account.bucket === key);
    const amounts = group.filter(account => known.has(account.id)).map(account => known.get(account.id).amount);
    if (requireComplete && amounts.length !== group.length) return null;
    if (amounts.length) return sumMinor(amounts);
    return !group.length && known.size ? 0 : null;
  });
  return {accounts, known, coverage, balances};
}

function changesScope(current, previous, key) {
  const ids = state => [...state.accounts.values()]
    .filter(account => key === 'total_minor' || account.bucket === key).map(account => account.id);
  const currentIds = ids(current), previousIds = new Set(ids(previous));
  return currentIds.length !== previousIds.size || currentIds.some(id => {
    if (!previousIds.has(id)) return true;
    const before = previous.known.get(id), after = current.known.get(id);
    return before && after && before.scope !== after.scope;
  });
}

function isOwnedFlow({data, user: actor}, user, accounts) {
  if (!Object.hasOwn(flowLabels, data.kind) || data.statement_cash_only || data.statement_internal_transfer ||
      (actor && actor !== user)) return false;
  const account = accounts.get(data.account_id);
  if (account) return openedBy(account, data.date || data.end);
  // An economic statement entry may represent multiple cash legs or have an unverified funding account.
  return data.account_id === null && data.statement_scope === 'private' && typeof data.statement_event_id === 'string';
}

function isPersonalFlow(data, user) {
  const shares = data.statement_payer_shares;
  return (data.statement_scope == null || data.statement_scope === 'private') &&
    (!shares || shares.some(share => share.member_id === user && share.bps > 0));
}

function summarizesMonth(data, accounts, start, end) {
  if (data.mode !== 'summary' || data.granularity !== 'period_total' || data.end !== end) return false;
  const opening = accounts.get(data.account_id)?.opened;
  return data.start === start || (opening > start && data.start < opening);
}

function categoryAmounts(records, categoryFor) {
  const amounts = new Map();
  for (const {source, amount, reportAmount, deducted} of records) {
    if (amount === 0 && deducted > 0) continue;
    const {category, parts} = categoryFor(source, deducted);
    if (source.data.granularity === 'period_total' && !amount && category === '未分类') continue;
    const portions = amount === reportAmount && parts?.length &&
      parts.every(part => label(part.category_label)) && source.data.amount_minor === amount
      ? parts : [{category_label: category === '按商品分类' ? '未分类' : label(category) || '未分类', amount_minor: amount}];
    for (const part of portions) {
      const name = part.category_label.trim();
      if (!amounts.has(name)) amounts.set(name, {sum: 0n, keys: new Set()});
      const entry = amounts.get(name);
      entry.sum += BigInt(part.amount_minor);
      if (source.record_key) entry.keys.add(source.record_key);
    }
  }
  return amounts;
}

function summarizeKind(rows, accounts, start, end, user, reportPeriod, categoryFor) {
  const personalRows = rows.filter(({data}) => isPersonalFlow(data, user));
  const personal = new Set(personalRows.map(row => row.data));
  const groupKey = data => JSON.stringify([data.account_id, data.coverage_id]);
  const personalGroups = new Set(personalRows.filter(({data}) => data.coverage_id).map(({data}) => groupKey(data)));
  // Keep the detail coverage group intact during selection, then take only the owner's contribution.
  const groupedRows = rows.filter(({data}) => personal.has(data) || personalGroups.has(groupKey(data)));
  const {reportByFlow, deductionOf, comparisons, selection_error} = reportPeriod(groupedRows, start, end);
  const mixedSummary = comparisons.some(group => group.selected_mode === 'summary' && personal.has(group.summary_source) &&
    group.detail_sources.some(data => !personal.has(data) ||
      data.statement_payer_shares?.some(share => share.member_id !== user && share.bps > 0)));
  const totals = personalRows.filter(row => summarizesMonth(row.data, accounts, start, end));
  const conflictingTotal = totals.some(({data}) => personalRows.some(({data: other}) =>
    other !== data && other.account_id === data.account_id && other.coverage_id !== data.coverage_id));
  const conflictingDetail = comparisons.some(group => group.difference_minor !== null && group.difference_minor !== 0 &&
    (group.selected_mode === 'detail' || (group.summary_source.detail_complete !== false &&
      group.detail_sources.every(row => row.statement_coverage_complete))));
  if (selection_error || mixedSummary || conflictingTotal || conflictingDetail) {
    return {amount: null, categories: new Map(), complete: false, zeroKeys: null, conflict: true};
  }

  const records = personalRows.flatMap(source => {
    const reportAmount = reportByFlow.get(source.data);
    if (reportAmount === undefined) return [];
    const shares = source.data.statement_payer_shares;
    const amount = shares ? allocateShares(reportAmount, shares).find(share => share.member_id === user).amount_minor : reportAmount;
    return [{source, amount, reportAmount, deducted: deductionOf(source.data)}];
  });
  const categories = categoryAmounts(records, categoryFor);
  const covered = new Set(totals.map(row => row.data.account_id));
  const complete = Boolean(accounts.size && covered.size === accounts.size &&
    personalRows.every(row => accounts.has(row.data.account_id)));
  const zeroKeys = complete && !(categories.get('未分类')?.sum > 0n) ? totals.map(row => row.record_key).filter(Boolean) : null;
  return {amount: records.length ? sumMinor(records.map(record => record.amount)) : null, categories, complete, zeroKeys, conflict: false};
}

function summarizeCashflow(flows, accounts, start, end, user, reportPeriod, categoryFor) {
  const relevant = flows.filter(({data}) => data.mode === 'summary' ? data.end > start && data.start < end :
    data.date > start && data.date <= end);
  const byKind = valuesFor(flowKinds, kind => summarizeKind(relevant.filter(row => row.data.kind === kind),
    accounts, start, end, user, reportPeriod, categoryFor));
  const cashflow = valuesFor(cashflowKeys, key => key === 'net_expense_minor'
    ? difference(byKind.expense.amount, byKind.refund.amount) : byKind[key.slice(0, -6)].amount);
  return {cashflow, byKind};
}

function compareCategories(current, previous) {
  const rows = ['income', 'expense'].flatMap(kind => {
    const before = previous?.byKind[kind], after = current.byKind[kind];
    const categories = new Set([...after.categories.keys(), ...(before?.categories.keys() ?? [])]);
    return [...categories].sort().map(category => {
      const present = after.categories.get(category), prior = before?.categories.get(category);
      const current_minor = present ? toMinor(present.sum) : after.zeroKeys ? 0 : null;
      const previous_minor = prior ? toMinor(prior.sum) : before?.zeroKeys ? 0 : null;
      return {kind, category, current_minor, previous_minor, delta_minor: difference(current_minor, previous_minor),
        record_keys: [...new Set([...(present?.keys ?? after.zeroKeys ?? []), ...(prior?.keys ?? before?.zeroKeys ?? [])])].sort()};
    });
  });
  const magnitude = ({delta_minor}) => delta_minor === null ? -1 : Math.abs(delta_minor);
  return previous ? rows.sort((a, b) => magnitude(b) - magnitude(a)) : rows;
}

function coverageNote(period, report) {
  const {account_count, known_accounts, scope_changed} = period.coverage;
  const notes = [!period.closed ? `本月截至 ${period.as_of}。` : '',
    `本人账户月末快照覆盖 ${known_accounts}/${account_count}。`];
  if (scope_changed) notes.push('与上月的账户范围或余额口径不同。');
  const conflicts = flowKinds.filter(kind => report.byKind[kind].conflict).map(kind => flowLabels[kind]);
  if (conflicts.length) notes.push(`${conflicts.join('、')}资料有冲突，金额待核对。`);
  if (flowKinds.some(kind => !report.byKind[kind].complete)) notes.push('收支为已确认小计，完整性待核对。');
  return notes.join('');
}

export function buildMonthlyTrend({accounts, snapshots, flows, user, asOf, projectionMonths, reportPeriod, categoryFor}) {
  const current = asOf.slice(0, 7);
  const trendKeys = Array.from({length: 14}, (_, index) => shiftMonth(current, index - 13));
  const balanceMonths = new Set([...trendKeys, ...projectionMonths, ...projectionMonths.map(month => shiftMonth(month, -1))]);
  const privateById = privateAccounts(accounts, user);
  const accountsAt = cutoff => new Map([...privateById].filter(([, account]) => openedBy(account, cutoff)));
  const {exact, recent: latest} = indexSnapshots(snapshots, privateById, asOf);
  const recent = coveredBalances(accountsAt(asOf), latest, false);
  const dates = [...latest.values()].map(snapshot => snapshot.date).sort();

  const balancesByMonth = new Map();
  for (const month of [...balanceMonths].sort()) {
    const closed = month !== current;
    const as_of = closed ? monthEnd(month) : asOf;
    const position = coveredBalances(accountsAt(as_of), (closed && exact.get(as_of)) || new Map(), true);
    const previous = closed ? balancesByMonth.get(shiftMonth(month, -1)) : null;
    const scope_changed = Boolean(previous && changesScope(position, previous, 'total_minor'));
    const balance_deltas = valuesFor(balanceKeys, key => previous && !changesScope(position, previous, key)
      ? difference(position.balances[key], previous.balances[key]) : null);
    const amounts = Object.values(position.balances);
    const complete = closed && amounts.every(amount => amount !== null);
    const comparable = complete && previous?.complete && !scope_changed;
    const chart_segment = amounts.some(amount => amount !== null) ? (comparable ? previous.chart_segment : month) : null;
    balancesByMonth.set(month, {...position, month, as_of, closed, complete, chart_segment, balance_deltas,
      coverage: {...position.coverage, scope_changed}});
  }
  const chartPeriods = trendKeys.slice(1, -1).map(month => balancesByMonth.get(month));
  const latestSegment = chartPeriods.findLast(period => period.complete)?.chart_segment;
  const nativeChartMonths = new Set(chartPeriods.filter(period => period.complete && period.chart_segment === latestSegment)
    .map(period => period.month));

  const ownedFlows = flows.filter(row => isOwnedFlow(row, user, privateById));
  let previousReport;
  const months = trendKeys.flatMap((month, index) => {
    const period = balancesByMonth.get(month);
    const start = monthEnd(shiftMonth(month, -1));
    const report = summarizeCashflow(ownedFlows, period.accounts, start, period.as_of, user, reportPeriod, categoryFor);
    const {as_of, closed, chart_segment, balances, balance_deltas, coverage} = period;
    const row = {
      month, as_of, closed, chart_segment, balances, balance_deltas, coverage, cashflow: report.cashflow,
      cashflow_deltas: valuesFor(cashflowKeys, key => closed && previousReport
        ? difference(report.cashflow[key], previousReport.cashflow[key]) : null),
      coverage_note: coverageNote(period, report),
      comparison: compareCategories(report, closed ? previousReport : null)
    };
    previousReport = report;
    return index === 0 ? [] : [row];
  });
  return {
    monthly_trend: {
      as_of: asOf, recent: {first_date: dates[0] ?? null, last_date: dates.at(-1) ?? null, ...recent.balances, ...recent.coverage}, months
    },
    balancesByMonth, nativeChartMonths
  };
}
