import test from 'node:test';
import assert from 'node:assert/strict';
import {classificationTotals, nativeCategoryRollups} from '../src/classification-chart.mjs';
import {buildDashboard} from '../src/display.mjs';
import {NATIVE_CLI_DISPLAY_FIELDS} from '../src/display-schema.mjs';
import {REIMBURSEMENT_TOOL, planReimbursements} from '../src/reimbursements.mjs';
import {getWorkbench} from '../src/workbench-data.mjs';

test('category rollups use the remainder and reject a gross product split', () => {
  const parts = JSON.stringify([{category_label: '测试商品', amount_minor: 1250}]);
  const transaction = {
    kind: 'expense', included: true, category: '购物', category_parts: parts,
    amount_minor: 1250, report_amount_minor: 450
  };
  assert.deepEqual(classificationTotals([transaction]), [{label: '购物', amount_minor: 450}]);
  const rows = nativeCategoryRollups([{table: 'activities', fields: {
    月份: '2026-10', 状态: 'active', 收支类型: 'expense', 纳入统计: '是', 分类: '购物',
    分类拆分: parts, 金额分: 1250, 收支统计分: 450
  }}]);
  assert.equal(rows[0].fields['金额（元）'], 4.5);
});

test('workbench exposes the gross amount, report amount, record key and reimbursement metadata', async () => {
  const month = '2026-10';
  const allocation = {purchase_minor: 800, received_minor: 0, returned_minor: 0,
    merchant_refund_minor: 0, case_ids: ['fixture-case']};
  const result = await getWorkbench({section: 'transactions', month, user: 'fixture-owner'}, {
    callFinanceTool: async () => ({
      status: 'completed', as_of: '2026-10-31', projection_rows: [
        {table: 'months', fields: {
          月份: month, '待收代垫（元）': 8, '待退代买（元）': 1.15, 往来未结笔数: 2
        }},
        {table: 'activities', record_key: 'activity:fixture:purchase', fields: {
          月份: month, 流水记录键: 'fixture:purchase', 流水版本: 3, 收支类型: 'expense', 纳入统计: '是',
          金额分: 1250, 收支统计分: 450, 往来分配明细: JSON.stringify(allocation),
          往来可分配分: 450, 往来可选角色: JSON.stringify(['purchase'])
        }}
      ]
    })
  });
  assert.equal(result.status, 'completed');
  const [row] = result.transactions;
  assert.equal(row.key, 'activity:fixture:purchase');
  assert.equal(row.record_key, 'fixture:purchase');
  assert.equal(row.version, 3);
  assert.equal(row.amount_minor, 1250);
  assert.equal(row.report_amount_minor, 450);
  assert.deepEqual(row.reimbursement, {...allocation, available_minor: 450, roles: ['purchase']});
  assert.equal(result.summary.reimbursement_receivable_minor, 800);
  assert.equal(result.summary.reimbursement_payable_minor, 115);
  assert.equal(result.summary.reimbursement_open_count, 2);
});

test('the native connector registers economic and outstanding amounts as numeric fields', () => {
  const fields = (table, names) => names.map(name =>
    NATIVE_CLI_DISPLAY_FIELDS[table].find(field => field.field_name === name)?.type);
  assert.deepEqual(fields('activities', ['收支统计分', '收支统计（元）']), ['number', 'number']);
  assert.deepEqual(fields('months', ['待收代垫（元）', '待退代买（元）', '往来未结笔数']),
    ['number', 'number', 'number']);
});

const owner = 'fixture-owner';
const october = '2026-10-31';
const november = '2026-11-30';
const account = (id, ownership) => ({data: {id, ownership, owner_id: owner, kind: 'bank'}});
const flow = (record_key, date, kind, amount_minor, extra = {}) => ({
  record_key, version: 1, _record_id: 'recFixture',
  data: {id: record_key, date, mode: 'detail', kind, amount_minor, account_id: 'bank', ...extra}
});
const snapshot = (as_of, balance_minor) => ({
  record_key: `fixture:${as_of}`, data: {account_id: 'bank', as_of, balance_minor}
});
function ledger(flows, snapshots = []) {
  return {
    active: {accounts: [account('bank', 'private'), account('joint', 'shared')],
      flows, snapshots, members: [], reconciliations: []},
    batches: [], pending: [], committed: new Set()
  };
}

const link = (record_key, role, amount_minor, extra = {}) => ({
  record_key, expected_version: 1, role, amount_minor, ...extra
});

function recordCases(state, ...links) {
  const request_id = 'fixture:confirmed-reimbursements';
  const result = planReimbursements({request_id, operations: links.map((group, index) => ({
    expected_version: 0, counterparty: `示例对方 ${index + 1}`, links: group
  }))}, state, owner);
  state.batches.push({tool: REIMBURSEMENT_TOOL, request_id, result});
  state.committed.add(request_id);
}

test('cross-month allocations remove only the assigned amounts and preserve gross cash evidence', async () => {
  const state = ledger([
    flow('purchase-mixed', october, 'expense', 1250, {classification: {products: [
      {line_id: 'fixture-product', category_id: 'food.meals', category_label: '测试商品', amount_minor: 1250}
    ]}}),
    flow('purchase-full', october, 'expense', 300),
    flow('received-mixed', '2026-11-02', 'income', 500),
    flow('received-full', '2026-11-03', 'transfer_in', 300),
    flow('returned-mixed', '2026-11-04', 'expense', 130),
    flow('refund-mixed', '2026-11-05', 'refund', 200),
    flow('shared', '2026-11-05', 'expense', 300, {account_id: 'joint'})
  ], [snapshot('2026-09-30', 10000), snapshot(october, 8450), snapshot(november, 9320)]);
  recordCases(state, [
    link('purchase-mixed', 'purchase', 800),
    link('received-mixed', 'received', 450),
    link('received-full', 'received', 300),
    link('returned-mixed', 'returned', 100),
    link('refund-mixed', 'merchant_refund', 150, {related_purchase_key: 'purchase-mixed'})
  ], [link('purchase-full', 'purchase', 300)]);

  const dashboard = buildDashboard(state, owner, november, {baseUrl:'https://fixture.feishu.cn/base/sampleLedger',tableIds:{flows:'tblSampleFlows'}});
  const fields = key => dashboard.projection_rows.find(row => row.record_key === key).fields;
  const periods = [fields('month:2026-10'), fields('month:2026-11')];
  assert.deepEqual(periods.map(row => [row.个人消费分, row.共同消费分, row.收入分, row.退款分, row.净支出分]),
    [[450, undefined, undefined, undefined, 450], [30, 300, 50, 50, 280]]);
  assert.deepEqual(periods.map(row => [row['待收代垫（元）'], row['待退代买（元）'], row.往来未结笔数]),
    [[11, 0, 2], [3, 0, 1]]);
  assert.deepEqual(periods.map(row => row['对账差额（元）']), [0, 0]);
  assert.equal(dashboard.month.net_expense_minor, 280);

  const purchase = fields('activity:purchase-mixed');
  assert.equal(purchase.金额分, 1250);
  assert.equal(purchase.收支统计分, 450);
  assert.equal(purchase['收支统计（元）'], 4.5);
  assert.equal(purchase['当日消费（元）'], 4.5);
  assert.equal(purchase.分类拆分, '');
  assert.equal(purchase.分类, '未分类');
  assert.equal(purchase.分类状态, '待分类');
  assert.equal(periods[0].待分类笔数, 1);
  assert.match(purchase.原图来源, /record=recFixture$/);
  const fullyAssigned = fields('activity:purchase-full');
  assert.deepEqual([fullyAssigned.金额分, fullyAssigned.收支统计分, fullyAssigned.纳入统计], [300, 0, '否']);
  assert.equal(fullyAssigned.分类状态, '不适用');
  assert.equal(fullyAssigned['当日消费（元）'], undefined);
  assert.deepEqual(['received-mixed', 'received-full', 'returned-mixed', 'refund-mixed'].map(key => {
    const row = fields(`activity:${key}`);
    return [row.金额分, row.收支统计分, row.纳入统计];
  }), [[500, 50, '是'], [300, 0, '否'], [130, 30, '是'], [200, 50, '是']]);
  assert.deepEqual(nativeCategoryRollups(dashboard.projection_rows).map(row =>
    [row.fields.月份, row.fields.分类, row.fields.金额分]),
  [['2026-10', '未分类', 450], ['2026-11', '未分类', 330]]);
  assert.equal(state.active.flows[0].data.classification.products[0].amount_minor, 1250);

  const result = await getWorkbench({section: 'transactions', month: '2026-10', user: owner}, {
    callFinanceTool: async () => dashboard
  });
  const billPurchase = result.transactions.find(row => row.record_key === 'purchase-mixed');
  assert.deepEqual([billPurchase.amount_minor, billPurchase.report_amount_minor, billPurchase.reimbursement.available_minor],
    [1250, 450, 450]);
  assert.deepEqual(result.categories, [{label: '未分类', amount_minor: 450}]);
});

test('aggregate coverage deducts linked detail once without counting the detail twice', () => {
  const state = ledger([
    flow('detail', october, 'expense', 400, {coverage_id: 'same'}),
    flow('summary', october, 'expense', 1000, {mode: 'summary', start: '2026-09-30',
      end: october, detail_complete: false, coverage_id: 'same'})
  ]);
  recordCases(state, [link('detail', 'purchase', 250)]);
  const dashboard = buildDashboard(state, owner, october);
  assert.equal(dashboard.month.personal_expense_minor, 750);
  const [, summary] = dashboard.projection_rows.filter(row => row.table === 'activities');
  assert.deepEqual([summary.fields.金额分, summary.fields.收支统计分], [1000, 750]);
});
