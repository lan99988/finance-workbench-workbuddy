import test from 'node:test';
import assert from 'node:assert/strict';
import {buildDashboard} from '../src/display.mjs';
import {planReimbursements, REIMBURSEMENT_TOOL} from '../src/reimbursements.mjs';

const user = 'owner';
const account = (id, extra = {}) => ({data: {id, ownership: 'private', owner_id: user, ...extra}});
const snapshot = (account_id, as_of, balance_minor, original = {}, extra = {}) => ({
  record_key: `snapshot:${account_id}:${as_of}`, data: {account_id, as_of, balance_minor, ...extra}, original
});
const flow = (record_key, date, kind, amount_minor, extra = {}) => ({
  record_key, version: 1, data: {id: record_key, account_id: 'bank', date, kind, mode: 'detail', amount_minor, ...extra}
});
const periodTotal = (key, start, end, kind, amount, extra = {}) => flow(key, end, kind, amount, {
  mode: 'summary', granularity: 'period_total', start, end, coverage_id: key, ...extra
});
const ledger = ({accounts = [account('bank')], snapshots = [], flows = []} = {}) => ({
  active: {accounts, snapshots, flows, members: [], reconciliations: []}, batches: [], pending: [], committed: new Set()
});
const balance = (total_minor, products_minor, deposits_minor) => ({total_minor, products_minor, deposits_minor});
const cash = (income_minor, expense_minor, refund_minor, net_expense_minor) =>
  ({income_minor, expense_minor, refund_minor, net_expense_minor});
const month = (dashboard, key) => dashboard.monthly_trend?.months.find(row => row.month === key);
const nativeMonth = (dashboard, key) => dashboard.projection_rows.find(row => row.record_key === 'month:' + key).fields;

test('the 13-month window compares its oldest month with the preceding leap-year month', () => {
  const asOf = '2025-03-15';
  const state = ledger({
    snapshots: [snapshot('bank', '2024-02-29', 1000), snapshot('bank', '2024-03-31', 1250), snapshot('bank', asOf, 1400)],
    flows: [flow('salary-feb', '2024-02-29', 'income', 100, {category: '工资'}),
      flow('salary-mar', '2024-03-01', 'income', 150, {category: '工资'})]
  });
  const dashboard = buildDashboard(state, user, asOf);
  const trend = dashboard.monthly_trend;
  assert.ok(trend);
  assert.equal(trend.as_of, asOf);
  assert.equal(trend.months.length, 13);
  assert.equal(trend.months.filter(row => row.closed).length, 12);
  assert.equal(trend.months.some(row => row.month === '2024-02'), false);
  const [first] = trend.months;
  assert.equal(first.month, '2024-03');
  assert.equal(first.as_of, '2024-03-31');
  assert.deepEqual(first.balances, balance(1250, 0, 1250));
  assert.deepEqual(first.balance_deltas, balance(250, 0, 250));
  assert.equal(first.cashflow_deltas.income_minor, 50);
  assert.deepEqual(first.comparison, [{kind: 'income', category: '工资', current_minor: 150, previous_minor: 100,
    delta_minor: 50, record_keys: ['salary-feb', 'salary-mar']}]);
  const current = trend.months.at(-1);
  assert.equal(current.closed, false);
  assert.equal(current.as_of, asOf);
  assert.deepEqual(current.balances, balance(null, null, null));
  assert.deepEqual(current.cashflow_deltas, cash(null, null, null, null));
  assert.deepEqual(current.comparison, []);
  assert.equal(nativeMonth(dashboard, '2024-02')['总资金（元）'], 10);
  assert.equal(dashboard.projection_rows.filter(row => row.table === 'months').length, 3);
});

test('month-end and recent balances use verified dates on eligible private accounts', () => {
  const state = ledger({
    accounts: [
      account('bank'), account('broker', {name: '信达证券', kind: 'cash'}),
      account('wallet', {opened_at: '2026-10-15'}),
      account('missing', {opened_at: '2026-12-01', name: '待补余额账户'}),
      account('future', {opened_at: '2026-12-10'}),
      account('joint', {ownership: 'shared'}), account('other', {owner_id: 'other'}),
      account('inactive', {status: 'inactive'}), {...account('test'), test: true}
    ],
    snapshots: [
      snapshot('bank', '2026-09-30', 600), snapshot('broker', '2026-09-30', 900, {balance_scope: 'total_assets'},
        {cash_minor: 200, positions_minor: 700}),
      snapshot('wallet', '2026-09-30', 500),
      snapshot('bank', '2026-10-30', 640), snapshot('wallet', '2026-10-31', 0),
      snapshot('broker', '2026-10-31', 100, {balance_scope: 'available_balance'}),
      snapshot('bank', '2026-11-30', 0), snapshot('wallet', '2026-11-28', 80),
      snapshot('broker', '2026-11-30', 940, {date_basis: '按首次上传日登记，截图无完整日期'}),
      snapshot('bank', '2026-12-03', null), snapshot('wallet', '2026-12-05', 15),
      snapshot('broker', '2026-12-06', 950, {balance_scope: 'total_assets'}),
      snapshot('broker', '2026-12-07', 900, {balance_scope: '持仓市值'}),
      ...['joint', 'other', 'inactive', 'test', 'future'].map(id => snapshot(id, '2026-12-08', 9999))
    ]
  });
  const dashboard = buildDashboard(state, user, '2026-12-08');
  assert.deepEqual(month(dashboard, '2026-09')?.balances, balance(1500, 900, 600));
  const october = month(dashboard, '2026-10');
  assert.deepEqual(october.balances, balance(null, null, null));
  assert.deepEqual(october.coverage, {known_accounts: 1, account_count: 3, missing_accounts: ['bank', '信达证券'],
    scope_changed: true});
  const november = month(dashboard, '2026-11');
  assert.deepEqual(november.balances, balance(null, null, null));
  assert.deepEqual(november.coverage, {known_accounts: 1, account_count: 3, missing_accounts: ['信达证券', 'wallet'],
    scope_changed: false});
  assert.equal(november.chart_segment, null);
  assert.equal(nativeMonth(dashboard, '2026-11').月末覆盖, '1/3');
  assert.equal(nativeMonth(dashboard, '2026-11')['存款资金（元）'], undefined);
  assert.deepEqual(dashboard.monthly_trend.recent, {
    first_date: '2026-11-30', last_date: '2026-12-06', ...balance(965, 950, 15),
    known_accounts: 3, account_count: 4, missing_accounts: ['待补余额账户']
  });
});

test('native MAX filter marks the last complete segment and balance deltas respect each account set and scope', () => {
  const accounts = [account('bank', {balance_scope: 'available_balance'}),
    account('broker', {kind: 'security'}), account('broker-new', {type: 'brokerage', opened_on: '2026-09-10'})];
  const snapshots = [];
  const dates = ['2026-05-31', '2026-06-30', '2026-08-31', '2026-09-30', '2026-10-31', '2026-11-30', '2026-12-31'];
  for (const [index, date] of dates.entries()) {
    snapshots.push(snapshot('bank', date, 1000 + 100 * index, index >= 4 ? {balance_scope: 'ledger_balance'} : {}),
      snapshot('broker', date, 2000 + 200 * index));
    if (index >= 3) snapshots.push(snapshot('broker-new', date, index < 6 ? index * 100 : 0));
  }
  const dashboard = buildDashboard(ledger({accounts, snapshots}), user, '2026-12-31');
  const at = key => month(dashboard, '2026-' + key);
  assert.ok(at('05')?.chart_segment);
  assert.equal(at('05').chart_segment, at('06').chart_segment);
  assert.equal(at('07').chart_segment, null);
  assert.notEqual(at('08').chart_segment, at('06').chart_segment);
  assert.notEqual(at('09').chart_segment, at('08').chart_segment);
  assert.deepEqual(at('09').balance_deltas, balance(null, null, 100));
  assert.notEqual(at('10').chart_segment, at('09').chart_segment);
  assert.equal(at('10').coverage.scope_changed, true);
  assert.deepEqual(at('10').balance_deltas, balance(null, 300, null));
  assert.equal(at('11').chart_segment, at('10').chart_segment);
  assert.deepEqual(at('11').balance_deltas, balance(400, 300, 100));
  assert.deepEqual(at('12').balances, balance(null, null, null));
  assert.deepEqual(at('12').balance_deltas, balance(null, null, null));
  assert.equal(at('12').chart_segment, null);
  assert.equal(nativeMonth(dashboard, '2026-12')['总资金（元）'], undefined);
  assert.equal(dashboard.monthly_trend.recent.total_minor, 4800);
  assert.equal(dashboard.monthly_trend.recent.last_date, '2026-12-31');
  assert.deepEqual(dashboard.projection_rows.filter(row => row.table === 'months' && row.fields.趋势连续段 === '是')
    .map(row => row.fields.月份), ['2026-10', '2026-11']);
  assert.deepEqual(['总资金（元）', '金融产品（元）', '存款资金（元）', '总资金环比（元）', '金融产品环比（元）', '存款资金环比（元）']
    .map(field => nativeMonth(dashboard, '2026-11')[field]), [50, 35, 15, 4, 3, 1]);
  assert.equal(nativeMonth(dashboard, '2026-10')['总资金环比（元）'], undefined);
});

test('the native segment excludes closed months outside the 12-month chart window', () => {
  const snapshots = Array.from({length: 14}, (_, index) => snapshot('bank',
    new Date(Date.UTC(2025, 10 + index, 0)).toISOString().slice(0, 10), 1000 + index));
  const dashboard = buildDashboard(ledger({snapshots}), user, '2026-12-01');
  const native = dashboard.projection_rows.filter(row => row.table === 'months' && row.fields.趋势连续段 === '是');
  assert.equal(native.length, 12);
  assert.equal(native[0].fields.月份, '2025-12');
  assert.equal(native.at(-1).fields.月份, '2026-11');
  assert.equal(nativeMonth(dashboard, '2025-11').趋势连续段, '否');
  assert.equal(nativeMonth(dashboard, '2025-11')['总资金（元）'], 10.01);
});

test('partial balance points cannot share a line across an account balance scope change', () => {
  const dashboard = buildDashboard(ledger({
    accounts: [account('bank'), account('broker', {kind: 'brokerage'})],
    snapshots: [snapshot('bank', '2026-10-31', 100, {balance_scope: 'available_balance'}),
      snapshot('bank', '2026-11-30', 90, {balance_scope: 'ledger_balance'})]
  }), user, '2026-12-01');
  const october = month(dashboard, '2026-10'), november = month(dashboard, '2026-11');
  assert.deepEqual(october.balances, balance(null, null, 100));
  assert.deepEqual(november.balances, balance(null, null, 90));
  assert.equal(november.balance_deltas.deposits_minor, null);
  assert.notEqual(october.chart_segment, november.chart_segment);
  assert.ok(dashboard.projection_rows.filter(row => row.table === 'months').every(row => row.fields.趋势连续段 === '否'));
});

test('private cashflow shares the selected facts, product splits and reimbursement remainder', () => {
  const oct = '2026-10-31', nov = '2026-11-30', asOf = '2026-12-12';
  const state = ledger({
    accounts: [account('bank'), account('other', {owner_id: 'other'}), account('joint', {ownership: 'shared'})],
    flows: [
      flow('old-salary', oct, 'income', 300, {category: '工资'}),
      flow('old-food', oct, 'expense', 800, {category: '正餐'}),
      flow('old-refund', oct, 'refund', 20),
      flow('salary', nov, 'income', 600, {category: '工资', classification: {category_id: 'food.meals'}}),
      flow('split', nov, 'expense', 700, {classification: {products: [
        {line_id: 'food', category_id: 'food.meals', amount_minor: 300},
        {line_id: 'transport', category_id: 'transport.public', amount_minor: 400}
      ]}}),
      flow('linked-detail', nov, 'expense', 400, {coverage_id: 'covered', category: '旧明细'}),
      flow('summary', nov, 'expense', 1000, {mode: 'summary', start: oct, end: nov, coverage_id: 'covered',
        detail_complete: false, category: '外包'}),
      flow('refund', nov, 'refund', 0),
      flow('outside-private', nov, 'expense', 9000, {statement_scope: 'shared'}),
      flow('outside-self', nov, 'income', 9000, {account_id: 'other', statement_scope: 'private'}),
      flow('joint', nov, 'expense', 9000, {account_id: 'joint', statement_scope: 'private'}),
      flow('unfunded', nov, 'expense', 90, {statement_scope: 'private', statement_event_id: 'statement-split', account_id: null}),
      flow('cash-leg', nov, 'expense', 90, {statement_cash_only: true, statement_event_id: 'statement-split'}),
      flow('private-share', nov, 'expense', 200, {category: '公摊账单', statement_payer_shares: [
        {member_id: user, bps: 2500}, {member_id: 'other', bps: 7500}
      ]}),
      flow('another-payer', nov, 'expense', 9000, {statement_payer_shares: [{member_id: 'other', bps: 10000}]}),
      flow('current-income', asOf, 'income', 1100, {category: '工资'})
    ]
  });
  const request_id = 'test-reimbursement';
  const result = planReimbursements({request_id, operations: [{
    expected_version: 0, counterparty: '样例', links: [
      {record_key: 'linked-detail', expected_version: 1, role: 'purchase', amount_minor: 250}
    ]
  }]}, state, user);
  state.batches.push({tool: REIMBURSEMENT_TOOL, request_id, result});
  state.committed.add(request_id);
  const dashboard = buildDashboard(state, user, asOf);
  const row = month(dashboard, '2026-11');
  assert.deepEqual(row?.cashflow, cash(600, 1590, 0, 1590));
  assert.deepEqual(row.cashflow_deltas, cash(300, 790, -20, 810));
  assert.deepEqual(row.comparison.slice(0, 2).map(value => [value.category, value.delta_minor]), [['正餐', -500], ['工资', 300]]);
  assert.ok(row.comparison.slice(2).every(value => value.delta_minor === null));
  const byCategory = Object.fromEntries(row.comparison.map(value => [value.category, value]));
  assert.deepEqual(byCategory.正餐, {kind: 'expense', category: '正餐', current_minor: 300, previous_minor: 800,
    delta_minor: -500, record_keys: ['old-food', 'split']});
  assert.deepEqual([byCategory.公共交通.current_minor, byCategory.公共交通.previous_minor, byCategory.公共交通.delta_minor],
    [400, null, null]);
  assert.equal(byCategory.外包.current_minor, 750);
  assert.equal(byCategory.公摊账单.current_minor, 50);
  assert.deepEqual(byCategory.未分类.record_keys, ['unfunded']);
  assert.equal(byCategory.旧明细, undefined);
  assert.deepEqual(month(dashboard, '2026-12').cashflow, cash(1100, null, null, null));
  assert.deepEqual(month(dashboard, '2026-12').comparison, [{kind: 'income', category: '工资', current_minor: 1100,
    previous_minor: null, delta_minor: null, record_keys: ['current-income']}]);
});

test('missing categories distinguish an explicit complete zero from a partial month', () => {
  const state = ledger({flows: [
    flow('old-expense', '2026-09-17', 'expense', 400, {category: '日常'}),
    periodTotal('oct-zero', '2026-09-30', '2026-10-31', 'expense', 0),
    flow('oct-refund', '2026-10-01', 'refund', 0),
    periodTotal('nov-total', '2026-10-31', '2026-11-30', 'expense', 700)
  ]});
  const dashboard = buildDashboard(state, user, '2026-12-01');
  const october = month(dashboard, '2026-10');
  assert.deepEqual(october?.cashflow, cash(null, 0, 0, 0));
  assert.deepEqual(october.comparison.find(row => row.category === '日常'), {
    kind: 'expense', category: '日常', current_minor: 0, previous_minor: 400, delta_minor: -400,
    record_keys: ['oct-zero', 'old-expense']
  });
  const november = month(dashboard, '2026-11');
  assert.deepEqual(november.cashflow, cash(null, 700, null, null));
  const unclassified = november.comparison.find(row => row.category === '未分类');
  assert.deepEqual([unclassified.current_minor, unclassified.previous_minor, unclassified.delta_minor], [700, 0, 700]);
});

test('cashflow selection and coverage conflicts leave only the affected private kind unknown', () => {
  const start = '2026-09-30', oct = '2026-10-31', nov = '2026-11-30';
  const state = ledger({
    accounts: [account('bank'), account('joint', {ownership: 'shared'})],
    flows: [
      periodTotal('joint-crossing', '2026-09-13', '2026-10-15', 'income', 400, {account_id: 'joint'}),
      periodTotal('oct-total', start, oct, 'expense', 99, {detail_complete: true}),
      flow('oct-detail', oct, 'expense', 100, {coverage_id: 'oct-total'}),
      flow('oct-income', oct, 'income', 50, {category: '工资'}),
      periodTotal('private-crossing', '2026-10-15', '2026-11-15', 'refund', 100),
      periodTotal('nov-total', oct, nov, 'expense', 500),
      flow('nov-overlap', nov, 'expense', 500),
      flow('nov-income', nov, 'income', 0, {category: '工资'})
    ]
  });
  const dashboard = buildDashboard(state, user, '2026-12-01');
  assert.deepEqual(month(dashboard, '2026-10')?.cashflow, cash(50, null, null, null));
  const november = month(dashboard, '2026-11');
  assert.deepEqual(november.cashflow, cash(0, null, null, null));
  assert.equal(november.cashflow_deltas.income_minor, -50);
  assert.match(november.coverage_note, /冲突/);
});

test('a summary that covers private and shared spending uses complete details or leaves the private amount unknown', () => {
  const oct = '2026-10-31', nov = '2026-11-30';
  const state = ledger({flows: [
    periodTotal('oct-total', '2026-09-30', oct, 'expense', 600, {detail_complete: true}),
    flow('oct-own', oct, 'expense', 200, {coverage_id: 'oct-total', category: '正餐'}),
    flow('oct-shared', oct, 'expense', 400, {coverage_id: 'oct-total', statement_scope: 'shared'}),
    periodTotal('nov-total', oct, nov, 'expense', 700, {detail_complete: false}),
    flow('nov-own', nov, 'expense', 200, {coverage_id: 'nov-total', category: '正餐'}),
    flow('nov-shared', nov, 'expense', 400, {coverage_id: 'nov-total', statement_scope: 'shared'})
  ]});
  const dashboard = buildDashboard(state, user, '2026-12-01');
  assert.equal(month(dashboard, '2026-10').cashflow.expense_minor, 200);
  const november = month(dashboard, '2026-11');
  assert.equal(november.cashflow.expense_minor, null);
  assert.deepEqual(november.comparison, [{kind: 'expense', category: '正餐', current_minor: null,
    previous_minor: 200, delta_minor: null, record_keys: ['oct-own']}]);
  assert.match(november.coverage_note, /冲突/);
});
