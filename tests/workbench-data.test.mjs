import test from 'node:test';
import assert from 'node:assert/strict';
import {buildDashboard} from '../src/display.mjs';
import {LIFE_SCHEMAS} from '../src/life-schema.mjs';
import {getWorkbench, getWorkbenchFinanceSnapshot, selectWorkbenchFinanceViews, WORKBENCH_SECTIONS} from '../src/workbench-data.mjs';
import {monthlyTrend} from './workbench-trend-fixture.mjs';

const user = 'fixture-owner';
const base = 'https://ledger.feishu.cn/base/appFixture';
const env = {FEISHU_BASE_URL: base};
const today = '2026-11-18';

function freezeShanghai(t, now = '2026-11-17T16:05:00Z') {
  t.mock.timers.enable({apis: ['Date'], now: new Date(now)});
}

function flow(key, data, flags = {}) {
  return {record_key: key, data: {id: key, account_id: 'bank', mode: 'detail', kind: 'expense', ...data}, ...flags};
}

function fixture() {
  return {
    active: {
      accounts: [
        {data: {id: 'bank', name: '样例银行卡', ownership: 'private', owner_id: user, note: '账户私密测试值'}},
        {data: {id: 'joint', name: '样例共同账户', ownership: 'shared'}}
      ],
      snapshots: [
        {record_key: 'bank-old', data: {account_id: 'bank', as_of: '2026-10-06', balance_minor: 40000}},
        {record_key: 'bank-new', data: {account_id: 'bank', as_of: '2026-11-14', balance_minor: 50000}},
        {record_key: 'joint', data: {account_id: 'joint', as_of: '2026-11-14', balance_minor: 10001}}
      ],
      members: [
        {data: {account_id: 'joint', effective_from: '2026-10-01', members: [{member_id: user, bps: 5000}, {member_id: 'fixture-other', bps: 5000}]}},
        {data: {account_id: 'joint', effective_from: '2026-11-17', members: [{member_id: user, bps: 6000}, {member_id: 'fixture-other', bps: 4000}]}}
      ],
      flows: [
        flow('historical', {date: '2026-10-31', amount_minor: 895}),
        flow('food-detail', {date: '2026-11-01', amount_minor: 400, coverage_id: 'food', category: '餐饮'}),
        flow('food-total', {mode: 'summary', granularity: 'category_total', start: '2026-10-31', end: today, amount_minor: 1100, coverage_id: 'food', detail_complete: false, category: '餐饮'}),
        flow('travel', {date: today, amount_minor: 125, category: '交通', name: '公交'}),
        flow('zero', {date: today, amount_minor: 0, account_id: 'joint', category: '交通'}),
        flow('refund', {date: today, amount_minor: 120, kind: 'refund', category: '餐饮'}),
        flow('income', {date: today, amount_minor: 6200, kind: 'income'}),
        flow('transfer', {date: today, amount_minor: 800, kind: 'transfer_out'}),
        flow('tomorrow', {date: '2026-11-19', amount_minor: 800}),
        flow('void', {date: today, amount_minor: 999}, {void: true}),
        flow('test', {date: today, amount_minor: 999}, {test: true})
      ],
      reconciliations: []
    },
    batches: [],
    pending: []
  };
}

function withDashboard(dashboard, calls = []) {
  return {
    callFinanceTool: async (...args) => {
      calls.push(args);
      return dashboard;
    },
    callLifeTool: async () => assert.fail('财务区不应读取生活模块')
  };
}

test('section and month validation happens before a service read', async t => {
  freezeShanghai(t);
  assert.deepEqual(WORKBENCH_SECTIONS, ['overview', 'transactions', 'assets', 'items', 'plans']);
  const calls = [];
  for (const input of [{section: 'secret'}, {section: 'overview', month: '2026-13'}, {section: 'items', month: '2026-1'}]) {
    const result = await getWorkbench({...input, env, user}, withDashboard(null, calls));
    assert.equal(result.status, 'bad_request');
    assert.equal(typeof result.message, 'string');
  }
  assert.deepEqual(calls, []);
});

test('current dashboard uses Shanghai cutoff, effective rows, refunds and exact cent totals', async t => {
  freezeShanghai(t);
  const dashboard = buildDashboard(fixture(), user, today);
  const calls = [];
  const result = await getWorkbench({section: 'transactions', env, user}, withDashboard(dashboard, calls));

  assert.deepEqual(calls, [['get_finance_dashboard', {as_of: today}, env, user]]);
  assert.equal(result.status, 'completed');
  assert.equal(result.month, '2026-11');
  assert.equal(result.as_of, today);
  assert.deepEqual(result.months, ['2026-11', '2026-10']);
  assert.deepEqual({net: result.summary.net_minor, personal: result.summary.personal_minor,
    shared: result.summary.shared_minor, income: result.summary.income_minor, refund: result.summary.refund_minor},
  {net: 1105, personal: 1225, shared: 0, income: 6200, refund: 120});
  assert.match(result.summary.coverage_text, /2026-11-01.*2026-11-18/);
  assert.deepEqual(result.categories, [{label: '餐饮', amount_minor: 1100}, {label: '交通', amount_minor: 125}]);
  const transactions = Object.fromEntries(result.transactions.map(row => [row.key, row]));
  assert.equal(transactions['activity:food-detail'].included, false);
  assert.equal(transactions['activity:food-total'].included, true);
  assert.equal(transactions['activity:food-total'].start, '2026-10-31');
  assert.equal(transactions['activity:zero'].scope, '共同');
  assert.equal(transactions['activity:refund'].kind, 'refund');
  assert.equal(transactions['activity:transfer'].included, true);
  for (const key of ['tomorrow', 'historical', 'void', 'test']) assert.equal(transactions[`activity:${key}`], undefined);
  assert.doesNotMatch(JSON.stringify(result), /fixture-owner|fixture-other|projection_rows|账户私密测试值/);
});

test('Shanghai month rollover includes the first day in the active period', async t => {
  freezeShanghai(t, '2026-10-31T16:00:00Z');
  const state = fixture();
  state.active.flows = [flow('first', {date: '2026-11-01', amount_minor: 500})];
  const result = await getWorkbench({section: 'transactions', env, user}, withDashboard(buildDashboard(state, user, '2026-11-01')));
  assert.equal(result.as_of, '2026-11-01');
  assert.equal(result.summary.net_minor, 500);
  assert.equal(result.transactions[0].included, true);
});

test('finance snapshots carry the monthly trend across months without exposing other dashboard fields', async t => {
  freezeShanghai(t);
  const trend = structuredClone(monthlyTrend);
  trend.months[1].comparison[1].proof_url = 'https://private.test/raw-proof';
  trend.recent.source_url = 'https://private.test/raw-balance';
  const dashboard = {...buildDashboard(fixture(), user, today), monthly_trend: trend};
  const calls = [];
  const snapshot = await getWorkbenchFinanceSnapshot({env, user}, withDashboard(dashboard, calls));
  assert.deepEqual(calls, [['get_finance_dashboard', {as_of: today}, env, user]]);
  assert.equal(snapshot.status, 'completed');
  const pages = new Map(JSON.parse(JSON.stringify([...snapshot.pages])));
  for (const month of ['2026-11', '2026-10', '2026-08', '2026-06']) {
    const views = selectWorkbenchFinanceViews(pages, month);
    assert.deepEqual(views.overview.monthly_trend, monthlyTrend);
    assert.equal(views.transactions.month, month);
    assert.equal(views.transactions.monthly_trend, undefined);
    assert.equal(views.assets.monthly_trend, undefined);
  }
  assert.deepEqual(pages.get('2026-11').overview.months, ['2026-11', '2026-10']);
  assert.doesNotMatch(JSON.stringify([...pages]), /private\.test/);
});

test('historical monthly projections do not reuse the current month or invent missing periods', async t => {
  freezeShanghai(t);
  const deps = withDashboard(buildDashboard(fixture(), user, today));
  const october = await getWorkbench({section: 'assets', month: '2026-10', env, user}, deps);
  assert.equal(october.as_of, '2026-10-31');
  assert.equal(october.summary.personal_minor, 895);
  assert.equal(october.summary.refund_minor, null);
  assert.equal(october.summary.self_asset_minor, null);
  assert.equal(october.summary.asset_known, 1);
  assert.equal(october.summary.accounts_total, 2);
  assert.deepEqual(october.assets.map(row => [row.key, row.date, row.balance_minor, row.self_minor]), [
    ['bank', '2026-10-06', 40000, 40000], ['joint', null, null, null]
  ]);

  const missing = await getWorkbench({section: 'overview', month: '2026-09', env, user}, deps);
  assert.equal(missing.status, 'completed');
  assert.equal(missing.summary.net_minor, null);
  assert.equal(missing.summary.self_asset_minor, null);
  assert.equal(missing.months.includes('2026-09'), false);
  assert.match([missing.summary.coverage_text, ...missing.notes].join(' '), /暂无|缺少/);
});

test('assets use ownership at the current cutoff and preserve explicit zero balances', async t => {
  freezeShanghai(t);
  const state = fixture();
  state.active.snapshots[1].data.balance_minor = 0;
  const result = await getWorkbench({section: 'assets', env, user}, withDashboard(buildDashboard(state, user, today)));
  assert.equal(result.summary.self_asset_minor, 6001);
  assert.equal(result.summary.asset_known, 2);
  assert.deepEqual(result.assets.map(row => [row.key, row.scope, row.self_minor, row.balance_minor]), [
    ['bank', '个人', 0, 0], ['joint', '共同', 6001, 10001]
  ]);
  state.active.accounts = [];
  const empty = await getWorkbench({section: 'overview', env, user}, withDashboard(buildDashboard(state, user, today)));
  assert.equal(empty.summary.asset_known, 0);
  assert.equal(empty.summary.accounts_total, 0);
  assert.equal(empty.summary.self_asset_minor, null);
});

test('only the current dashboard can show the subtotal of confirmed personal assets', async t => {
  freezeShanghai(t);
  const state = fixture();
  state.active.members = [];
  const dashboard = buildDashboard(state, user, today);
  assert.equal(dashboard.self_minor, null);
  assert.equal(dashboard.known_self_minor, 50000);
  const deps = withDashboard(dashboard);
  const current = await getWorkbench({section: 'assets', env, user}, deps);
  assert.equal(current.summary.self_asset_minor, 50000);
  assert.equal(current.summary.asset_known, 1);
  assert.equal(current.summary.accounts_total, 2);
  assert.equal(current.assets.find(row => row.key === 'joint').self_minor, null);
  assert.match(current.notes.join(' '), /小计.*1\/2/);

  const historical = await getWorkbench({section: 'overview', month: '2026-10', env, user}, deps);
  assert.equal(historical.summary.self_asset_minor, null);

  state.active.snapshots = state.active.snapshots.filter(row => row.data.account_id === 'joint');
  const noConfirmed = await getWorkbench({section: 'assets', env, user}, withDashboard(buildDashboard(state, user, today)));
  assert.equal(noConfirmed.summary.asset_known, 0);
  assert.equal(noConfirmed.summary.self_asset_minor, null);
});

test('cross-boundary totals remain visible for review with no counted expense or invented net', async t => {
  freezeShanghai(t);
  const state = fixture();
  state.active.flows = [flow('crossing', {mode: 'summary', start: '2026-10-15', end: '2026-11-06', coverage_id: 'overlap', amount_minor: 800})];
  const result = await getWorkbench({section: 'transactions', env, user}, withDashboard(buildDashboard(state, user, today)));
  assert.equal(result.summary.net_minor, null);
  assert.match(result.summary.coverage_text, /期间交叉或覆盖冲突/);
  assert.deepEqual(result.categories, []);
  assert.equal(result.transactions[0].included, false);
});

test('review and pending tasks expose stable unique keys and omit original or resolved data', async t => {
  freezeShanghai(t);
  const state = fixture();
  state.batches = [{request_id: 'example', review_records: [{reason: '日期需确认', note: '原始审计私密值'}, {}]},
    {tool: 'resolve_finance_review', result: {review_id: 'review:example:1', resolution: '已核实'}}];
  state.pending = ['incomplete', 'incomplete'];
  const dashboard = buildDashboard(state, user, today);
  dashboard.reviews.push({...dashboard.reviews[0]});
  const result = await getWorkbench({section: 'overview', env, user}, withDashboard(dashboard));
  assert.deepEqual(result.tasks.map(task => [task.id, task.kind]), [['review:example:0', 'review'], ['request:incomplete', 'request']]);
  assert.equal(result.summary.review_count, 1);
  assert.doesNotMatch(JSON.stringify(result), /原始审计私密值|review:example:1|已核实/);
});

test('proof links require the configured HTTPS Feishu origin and Base path', async t => {
  freezeShanghai(t);
  const dashboard = buildDashboard(fixture(), user, today);
  const activities = dashboard.projection_rows.filter(row => row.table === 'activities' && row.fields.月份 === '2026-11');
  const goodProof = `${base}?table=tblFixture&record=recFixture`;
  const links = [goodProof, goodProof.replace('appFixture', 'appOther'), goodProof.replace('ledger.', 'other.'), goodProof.replace('https:', 'http:'),
    goodProof.replace('ledger.feishu.cn', 'ledger.feishu.cn.unrelated.test'),
    goodProof.replace('ledger.feishu.cn', 'secret@ledger.feishu.cn'), goodProof.replace('.cn', '.cn:444')];
  links.forEach((url, index) => { activities[index].fields.原图来源 = url; });
  const result = await getWorkbench({section: 'transactions', env, user}, withDashboard(dashboard));
  assert.equal(result.base_url, base);
  assert.deepEqual(result.transactions.flatMap(row => row.proof_url ?? []), [goodProof]);
  for (const unsafeBase of ['javascript:alert(1)', 'https://ledger.feishu.cn.unrelated.test/base/appFixture', `https://secret@ledger.feishu.cn/base/appFixture`]) {
    const unsafe = await getWorkbench({section: 'transactions', user, env: {FEISHU_BASE_URL: unsafeBase}}, withDashboard(dashboard));
    assert.equal(unsafe.base_url, null);
    assert.equal(unsafe.transactions.some(row => Object.hasOwn(row, 'proof_url')), false);
  }
});

test('items follow only item pages and project known computed values at whole-cent precision', async t => {
  freezeShanghai(t);
  const calls = [];
  const result = await getWorkbench({section: 'items', env, user}, {
    callFinanceTool: async () => assert.fail('物品区不应读取资金流水'),
    callLifeTool: async (name, args, serviceEnv, serviceUser) => {
      calls.push([name, args.module, args.cursor]);
      assert.equal(serviceEnv, env);
      assert.equal(serviceUser, user);
      assert.equal(args.include_private, false);
      if (!args.cursor) return {status: 'completed', has_more: true, cursor: 'page-two', records: [
        {id: 'item-1', record_id: 'recFixtureOne', name: '测试物品', price: '22.19', net_cost: 20, daily_cost: 1.005,
          unit_cost: 5, uses: 0, cost_basis: '实际持有天数', warranty_state: '未提供', note: '物品私密测试值', holders: '私密人员测试值'}
      ]};
      return {status: 'completed', has_more: false, records: [
        {id: 'item-2', name: '零元物品', price: '0.00', net_cost: 0, daily_cost: 0, unit_cost: 0, uses: 1},
        {id: 'item-3', name: '金额待补', net_cost: 0, daily_cost: 0, unit_cost: 0},
        {id: 'item-4', name: '使用次数待补', price: '1.20', unit_cost: 1.20}
      ]};
    }
  });
  assert.deepEqual(calls, [['get_finance_life', 'items', undefined], ['get_finance_life', 'items', 'page-two']]);
  assert.deepEqual(result.items.map(row => [row.key, row.price_minor, row.net_minor, row.daily_minor, row.unit_minor, row.uses]), [
    ['item-1', 2219, 2000, 101, null, 0], ['item-2', 0, 0, 0, 0, 1],
    ['item-3', null, null, null, null, null], ['item-4', 120, null, null, null, null]
  ]);
  assert.doesNotMatch(JSON.stringify(result), /物品私密测试值|私密人员测试值|record_id|price"/);
});

test('plans read only their three modules and omit report bodies and private notes', async t => {
  freezeShanghai(t);
  const calls = [];
  const modules = {
    goals: {id: 'g', name: '目标示例', status: '有效', start: '2026-11-01', end: '2026-11-30', goal_state: '资料不完整，尚不能判断达成', note: '目标私密测试值'},
    decisions: {id: 'd', name: '决定示例', started_at: '2026-11-05', until: '2026-11-16', decision_state: '到期待决定', reason: '决定私密测试值'},
    reports: {id: 'r', name: '复盘示例', start: '2026-11-01', end: '2026-11-15', freshness: '依据仍有效', content: '报告私密正文', question: '复盘私密问题', include_private: true}
  };
  const result = await getWorkbench({section: 'plans', env, user}, {
    callFinanceTool: async () => assert.fail('计划区不应读取资金流水'),
    callLifeTool: async (name, args) => {
      assert.equal(name, 'get_finance_life');
      assert.equal(args.include_private, false);
      calls.push(args.module);
      return {status: 'completed', has_more: false, records: [modules[args.module]]};
    }
  });
  assert.deepEqual(calls.sort(), ['decisions', 'goals', 'reports']);
  assert.deepEqual(result.plans.map(plan => [plan.type, plan.status, plan.until]), [
    ['goal', '资料不完整，尚不能判断达成', '2026-11-30'], ['decision', '到期待决定', '2026-11-16'], ['report', '依据仍有效', '2026-11-15']
  ]);
  assert.doesNotMatch(JSON.stringify(result), /私密测试值|报告私密正文|复盘私密问题|include_private/);
});

test('failed services and broken pagination return a safe status without partial data', async t => {
  freezeShanghai(t);
  const result = await getWorkbench({section: 'overview', env: {}, user});
  assert.equal(result.status, 'setup_required');
  const failed = await getWorkbench({section: 'overview', env, user}, withDashboard({status: 'failed', message: '上游私密信息', diagnostics: {}}));
  assert.deepEqual(Object.keys(failed).sort(), ['message', 'status']);
  assert.equal(failed.status, 'unavailable');
  assert.doesNotMatch(failed.message, /上游私密信息/);

  let pages = 0;
  const repeated = await getWorkbench({section: 'items', env, user}, {
    callLifeTool: async () => {
      pages++;
      return {status: 'completed', has_more: true, cursor: 'same', records: [{id: 'partial'}]};
    }
  });
  assert.equal(pages, 2);
  assert.equal(repeated.status, 'unavailable');
  assert.equal(repeated.items, undefined);
});

test('one dashboard scan supplies three views for each month', async t => {
  freezeShanghai(t);
  const calls = [];
  const dashboard = buildDashboard(fixture(), user, today);
  const data = await import('../src/workbench-data.mjs');
  assert.equal(typeof data.getWorkbenchFinanceSnapshot, 'function');
  const snapshot = await data.getWorkbenchFinanceSnapshot({env, user}, withDashboard(dashboard, calls));
  assert.equal(snapshot.status, 'completed');
  assert.equal(snapshot.as_of, today);
  assert.deepEqual(calls, [['get_finance_dashboard', {as_of: today}, env, user]]);
  for (const month of ['2026-09', '2026-10', '2026-11', '2026-12']) {
    const views = data.selectWorkbenchFinanceViews(snapshot.pages, month);
    for (const section of ['overview', 'transactions', 'assets']) {
      assert.deepEqual(views[section], await getWorkbench({section, month, env, user}, withDashboard(dashboard)));
    }
  }
  assert.doesNotMatch(JSON.stringify([...snapshot.pages]), /projection_rows|账户私密测试值|fixture-other/);
});

function lifeFixture() {
  const ids = Object.fromEntries(LIFE_SCHEMAS.map(({key}) => [key, 'tbl' + key]));
  const rows = Object.fromEntries(Object.keys(ids).map(key => [key, []]));
  const reads = [];
  const configuration = {
    OWNER_ID: user, FEISHU_APP_TOKEN: 'appFixture', FEISHU_ACCESS_TOKEN: 'test-only',
    FEISHU_BASE_URL: base, FINANCE_LIFE_TABLE_IDS: JSON.stringify(ids),
    FINANCE_FETCH: async (url, {method}) => {
      assert.equal(method, 'GET');
      const parsed = new URL(url);
      const module = parsed.pathname.split('/').at(-2).slice(3);
      const cursor = parsed.searchParams.get('page_token');
      reads.push([module, cursor]);
      const offset = cursor ? Number(cursor) : 0;
      const page = rows[module].slice(offset, offset + 500);
      const has_more = offset + page.length < rows[module].length;
      return Response.json({code: 0, data: {items: page, has_more, page_token: has_more ? String(offset + page.length) : null}});
    }
  };
  return {rows, reads, configuration};
}

test('items use one Feishu table scan and one history scan across over 100 rows', async t => {
  freezeShanghai(t);
  const {rows, reads, configuration} = lifeFixture();
  for (let i = 0; i < 501; i++) {
    const id = 'item' + String(i).padStart(3, '0');
    const data = {id, version: 1, name: id, status: '在役', price: '1.20', note: '物品备注不得落盘'};
    rows.items.push({record_id: 'rec' + id, fields: {
      业务编号: id, 版本: 1, 名称: [{text: id}], 状态: data.status, 处理状态: '已保存', 私人备注: data.note,
      '实付成本（元）': 1.20, '日均成本（元）': 1.005
    }});
    rows.events.push({record_id: 'recEvent' + i, fields: {处理正文: JSON.stringify({status: 'completed', module: 'items', data})}});
  }
  rows.items.unshift({record_id: 'recRevoked', fields: {名称: '已撤销物品', 处理状态: '已撤销'}});
  const result = await getWorkbench({section: 'items', env: configuration, user});
  assert.equal(result.status, 'completed');
  assert.equal(result.items.length, 501);
  assert.equal(result.items[500].daily_minor, 101);
  assert.deepEqual(result.notes, []);
  assert.deepEqual(reads.sort(), [['events', '500'], ['events', null], ['items', '500'], ['items', null]].sort());
  assert.doesNotMatch(JSON.stringify(result), /物品备注不得落盘|已撤销物品/);
});

test('plans share one history scan and flag changes against the latest completed inputs', async t => {
  freezeShanghai(t);
  const {rows, reads, configuration} = lifeFixture();
  const records = [
    ['goals', {名称: '已同步目标', '目标开始日期': Date.parse('2026-11-01T00:00:00+08:00')}, {name: '已同步目标', start: '2026-11-01'}],
    ['decisions', {名称: '手改冷静池'}, {name: '手改前冷静池'}],
    ['reports', {名称: '已同步复盘', 分析报告: '私密正文', 包含私人备注: 'false'}, {name: '已同步复盘', content: '私密正文', include_private: false}]
  ];
  for (const [module, fields, input] of records) {
    rows[module].push({record_id: 'rec' + module, fields: {业务编号: module, 版本: 2, 处理状态: '已保存', ...fields}});
    for (const [status, version, data] of [['completed', 2, input], ['completed', 1, {...input, name: fields.名称}], ['pending', 3, {...input, name: fields.名称}]]) {
      rows.events.push({fields: {处理正文: JSON.stringify({status, module, data: {id: module, version, ...data}})}});
    }
  }
  const result = await getWorkbench({section: 'plans', env: configuration, user});
  assert.deepEqual(reads.map(([module]) => module).sort(), ['decisions', 'events', 'goals', 'reports']);
  assert.deepEqual(result.plans.map(row => [row.key, row.date]), [['goals', '2026-11-01'], ['decisions', null], ['reports', null]]);
  assert.match(result.notes.join(), /待同步/);
  assert.doesNotMatch(JSON.stringify(result), /私密正文/);
});
