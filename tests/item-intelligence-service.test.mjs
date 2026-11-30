import test from 'node:test';
import assert from 'node:assert/strict';
import { hash } from '../src/life-domain.mjs';
import { callItemTool, itemTools, itemRoutes } from '../src/item-intelligence-service.mjs';

const candidate = {
  key: 'candidate-storage-1',
  data: {
    candidate_id: 'candidate-1',
    product: { name: '咖啡机', category: '家电', quantity: 1, unit: '台', paid_minor: 12345, unit_minor: 12345, grade: 'A' },
    order_line_id: 'line-1', occurred_at: '2026-10-01', grade: 'A', scope: 'personal', request_id: 'order-import-1',
  },
};

function fixture({ candidates = [candidate], items = [], usages = [], allocations = [], finance = {}, writeLife,
  ledger = { flows: [], committed: new Set() }, extensionRows = {} } = {}) {
  const history = new Map();
  const calls = [];
  const context = {
    user: 'owner',
    env: { OWNER_ID: 'owner' },
    visibleCandidates: async () => structuredClone(candidates),
    store: {
      async list(table) {
        return structuredClone(table === 'item_history' ? [...history.values()] : extensionRows[table] ?? []);
      },
      async get(table, key) {
        assert.equal(table, 'item_history');
        return structuredClone(history.get(key) ?? null);
      },
      async put(table, key, data, attachments = []) {
        assert.equal(table, 'item_history');
        const row = { key, data, attachments };
        history.set(key, structuredClone(row));
        return structuredClone(row);
      },
    },
    // Worker wrappers forward their captured environment and owner regardless of extra call arguments.
    async callLifeTool(name, args) {
      calls.push([name, args]);
      if (name === 'get_finance_life') {
        const records = { items, usages, allocations }[args.module];
        assert.ok(records);
        return { status: 'completed', records: structuredClone(records), has_more: false };
      }
      assert.equal(name, 'manage_finance_life');
      assert.ok(writeLife);
      return writeLife(args);
    },
    async callFinanceTool(name, args) {
      calls.push([name, args]);
      if (name === 'get_statement_ledger_internal') return { status: 'completed', ...structuredClone(ledger) };
      assert.equal(name, 'get_finance_overview');
      return { status: 'completed', total_minor: 90000, self_minor: 55000, ...finance };
    },
  };
  return { call: (name, args, overrides) => callItemTool(name, args, { ...context, ...overrides }), history, calls, context };
}

test('exposes seven matching routes and reads only committed candidates for the owner', async () => {
  const { call } = fixture();
  assert.deepEqual(itemTools.map(({ name }) => name).sort(), Object.keys(itemRoutes).sort());
  assert.equal(itemTools.length, 7);
  assert.equal(itemTools.find(({ name }) => name === 'confirm_finance_item_candidate').annotations.readOnlyHint, false);

  const result = await call('get_finance_item_candidates', {});
  assert.equal(result.status, 'completed');
  assert.equal(result.records.length, 1);
  assert.equal(result.records[0].candidate_id, 'candidate-1');
  assert.equal(result.records[0].version, 1);
  assert.deepEqual(result.records[0].product, candidate.data.product);

  const forbidden = await call('get_finance_item_candidates', {}, {
    user: 'other',
    visibleCandidates: () => assert.fail('unauthorized read'),
  });
  assert.equal(forbidden.code, 'finance_owner_required');
});

const coffeeMachine = {
  id: 'item-coffee', record_id: 'recCoffee', name: '咖啡机', version: 2, processing: '已保存',
  status: '在役', ownership: '个人', holders: 'owner', bought_at: '2026-10-01', price: '123.45',
};

const confirmation = { request_id: 'confirm-001', candidate_id: 'candidate-1', expected_version: 1 };
const link = { ...confirmation, item_id: coffeeMachine.id, expected_item_version: 2 };

test('links a committed candidate to a versioned existing item without invoking a write callback', async () => {
  const { call, calls } = fixture({ items: [coffeeMachine] });
  assert.equal((await call('confirm_finance_item_candidate', { ...link, expected_version: 2 })).code, 'version_conflict');
  assert.equal((await call('confirm_finance_item_candidate', { ...link, expected_item_version: 1 })).code, 'version_conflict');
  assert.equal((await call('confirm_finance_item_candidate', { ...link, candidate_id: 'uncommitted' })).code, 'candidate_not_found');
  const result = await call('confirm_finance_item_candidate', link);
  assert.equal(result.status, 'completed');
  assert.equal(result.item_id, coffeeMachine.id);
  assert.equal((await call('confirm_finance_item_candidate', link)).replayed, true);
  assert.equal((await call('confirm_finance_item_candidate', { ...link, expected_item_version: 3 })).code, 'request_conflict');
  const { records } = await call('get_finance_item_candidates', { status: 'confirmed' });
  assert.equal(records[0].item_id, coffeeMachine.id);
  assert.ok(calls.every(([name]) => name === 'get_finance_life'));
});

test('reuses a stable life creation after the confirmation history write is interrupted', async () => {
  const created = new Map();
  const items = [];
  const { call, context } = fixture({
    items,
    async writeLife(args) {
      assert.equal(args.module, 'items');
      assert.equal(args.data.price, '123.45');
      assert.equal(args.data.bought_at, '2026-10-01');
      assert.equal(args.data.ownership, '个人');
      if (!created.has(args.request_id)) {
        const id = `items-${(await hash(['owner', args.request_id])).slice(0, 24)}`;
        const row = { ...args.data, id, record_id: 'recCreated', version: 1 };
        items.push(row);
        created.set(args.request_id, { status: 'completed', request_id: args.request_id,
          id, record_id: row.record_id, version: row.version });
      }
      return created.get(args.request_id);
    },
  });
  const put = context.store.put;
  let interrupted = false;
  context.store.put = async (...args) => {
    if (args[2].kind === 'confirmation' && !interrupted) {
      interrupted = true;
      throw new Error('transport response lost');
    }
    return put(...args);
  };

  assert.equal((await call('confirm_finance_item_candidate', confirmation)).status, 'unknown');
  const incomplete = await call('get_finance_item_candidates', {});
  assert.equal(incomplete.records[0].status, 'pending');
  assert.equal((await call('get_finance_item_costs', { as_of: '2026-10-31' })).total, 0);
  const result = await call('confirm_finance_item_candidate', confirmation);
  assert.equal(result.status, 'completed');
  assert.equal(result.item_id, items[0].id);
  assert.equal((await call('get_finance_item_costs', { as_of: '2026-10-31' })).total, 1);
  assert.equal(created.size, 1);
});

test('counts independently valid uses with distinct stable IDs and never adds a retried use twice', async () => {
  const { call } = fixture({
    items: [coffeeMachine],
    usages: [{ id: 'legacy-use', version: 1, item_id: coffeeMachine.id, used_at: '2026-10-02', count: 1 }],
  });
  const use = { item_id: coffeeMachine.id, used_at: '2026-10-03', count: 2 };
  const batch = {
    request_id: 'usages-001',
    usages: [
      { ...use, usage_id: 'watch-1' },
      { ...use, usage_id: 'watch-2' },
      { ...use, usage_id: 'before-purchase', used_at: '2026-09-01' },
    ],
  };
  const imported = await call('import_finance_item_usages', batch);
  assert.equal(imported.imported, 2);
  assert.equal(imported.rejected, 1);
  assert.equal((await call('import_finance_item_usages', batch)).replayed, true);
  const another = await call('import_finance_item_usages', { ...batch, request_id: 'usages-002', usages: batch.usages.slice(0, 1) });
  assert.equal(another.duplicates, 1);
  const conflict = await call('import_finance_item_usages', {
    request_id: 'usages-003', usages: [{ ...use, usage_id: 'watch-1', count: 3 }],
  });
  assert.equal(conflict.rejected, 1);
  const costs = await call('get_finance_item_costs', { item_id: coffeeMachine.id, as_of: '2026-10-03' });
  assert.equal(costs.status, 'completed');
  assert.equal(costs.records[0].actual_usage[0].quantity, 5);
  assert.equal(costs.records[0].cash.net_cost_minor, 12345);
  assert.equal(costs.records[0].actual_usage[0].unit_cost_minor, 2469);
});

test('includes a saved use even if the next independent write is interrupted', async () => {
  const { call, context } = fixture({ items: [coffeeMachine] });
  const use = { item_id: coffeeMachine.id, used_at: '2026-10-03', count: 1 };
  const batch = { request_id: 'usages-interrupted', usages: [{ ...use, usage_id: 'first' }, { ...use, usage_id: 'second' }] };
  const put = context.store.put;
  let interrupted = false;
  context.store.put = async (...args) => {
    if (args[2].usage_id === 'second' && !interrupted) {
      interrupted = true;
      throw new Error('interrupted');
    }
    return put(...args);
  };
  assert.equal((await call('import_finance_item_usages', batch)).status, 'unknown');
  const query = { item_id: coffeeMachine.id, as_of: '2026-10-03' };
  assert.equal((await call('get_finance_item_costs', query)).records[0].actual_usage[0].quantity, 1);
  assert.equal((await call('import_finance_item_usages', batch)).imported, 2);
  assert.equal((await call('get_finance_item_costs', query)).records[0].actual_usage[0].quantity, 2);
});

test('selects the latest explicit valuation as of a date and keeps unknown financial amounts unknown', async () => {
  const personal = { ...coffeeMachine, valuation: '300.00', valuation_at: '2026-10-02' };
  const shared = { ...coffeeMachine, id: 'item-shared', record_id: 'recShared', ownership: '共同', holders: 'owner 和另一位', shares: '60/40' };
  const sold = { ...coffeeMachine, id: 'item-sold', record_id: 'recSold', status: '已出售', retired_at: '2026-10-04', valuation: '200.00', valuation_at: '2026-10-03' };
  const { call } = fixture({ items: [personal, shared, sold], finance: { self_minor: null } });
  const prior = { request_id: 'valuation-001', item_id: personal.id, expected_version: 2, as_of: '2026-10-11',
    expected_sale_minor: 27000, transaction_fees_minor: 1000, condition: '使用正常', evidence: '二手成交对照',
  };
  assert.equal((await call('add_finance_item_valuation', { ...prior, expected_version: 1 })).code, 'version_conflict');
  assert.equal((await call('add_finance_item_valuation', prior)).status, 'completed');
  assert.equal((await call('add_finance_item_valuation', prior)).replayed, true);
  assert.equal((await call('add_finance_item_valuation', { ...prior, expected_sale_minor: 0 })).code, 'request_conflict');
  assert.equal((await call('add_finance_item_valuation', {
    ...prior, item_id: shared.id, request_id: 'valuation-002', expected_sale_minor: 51000,
    owner_shares: [{ member_id: 'owner', bps: 6000 }, { member_id: 'partner', bps: 4000 }],
  })).status, 'completed');

  const old = await call('get_finance_net_worth', { as_of: '2026-10-05' });
  assert.equal(old.status, 'completed');
  assert.equal(old.items.find(row => row.item_id === personal.id).value_minor, null);
  assert.ok(old.missing.includes('item_valuation'));
  assert.ok(!old.items.some(row => row.item_id === sold.id));
  const recent = await call('get_finance_net_worth', { as_of: '2026-10-12' });
  assert.equal(recent.financial.self_minor, null);
  assert.equal(recent.items.find(row => row.item_id === personal.id).value_minor, 26000);
  assert.equal(recent.items.find(row => row.item_id === shared.id).self_minor, 30000);
  assert.equal(recent.expanded_net_worth_minor, null);
  assert.ok(recent.missing.includes('financial_liabilities'));
});

test('costs use the pure cost engine and keep imported units separate', async () => {
  const { call } = fixture({ items: [coffeeMachine] });
  const result = await call('import_finance_item_usages', {
    request_id: 'usages-units', usages: [
      { usage_id: 'meter-1', item_id: coffeeMachine.id, period_start: '2026-10-02', period_end: '2026-10-04', quantity: 12.5, unit: '小时' },
      { usage_id: 'manual-1', item_id: coffeeMachine.id, used_at: '2026-10-03', count: 3 },
    ],
  });
  assert.equal(result.imported, 2);
  const { records } = await call('get_finance_item_costs', { as_of: '2026-10-04' });
  assert.equal(records[0].service_days, 4);
  assert.equal(records[0].cash.net_cost_minor, 12345);
  assert.deepEqual(records[0].actual_usage.map(({ unit, quantity }) => [unit, quantity]), [['use', 3], ['小时', 12.5]]);
});

test('the REST usage path binds every usage to its top-level item', async () => {
  const other = { ...coffeeMachine, id: 'item-other', record_id: 'recOther' };
  const { call } = fixture({ items: [coffeeMachine, other] });
  const use = { used_at: '2026-10-04', count: 1 };
  const result = await call('import_finance_item_usages', {
    request_id: 'usages-rest', item_id: coffeeMachine.id,
    usages: [
      { ...use, usage_id: 'watch-rest-1' },
      { ...use, usage_id: 'watch-rest-2', item_id: other.id },
    ],
  });
  assert.equal(result.imported, 1);
  assert.equal(result.records[1].code, 'item_scope_conflict');
});

test('a confirmed L3 holding without a current verified estimate leaves expanded net worth incomplete', async () => {
  const { call } = fixture({
    items: [coffeeMachine],
    candidates: [{ ...candidate, data: { ...candidate.data, grade: 'L3' } }],
    finance: { self_liabilities_minor: 1000 },
  });
  await call('confirm_finance_item_candidate', link);
  const report = await call('get_finance_net_worth', { as_of: '2026-10-05' });
  assert.equal(report.financial_net_worth_minor, 54000);
  assert.equal(report.expanded_net_worth_minor, null);
  assert.equal(report.known_expanded_net_worth_minor, 54000);
  assert.equal(report.items[0].value_minor, null);
});

test('reads later committed single-line refunds exactly once and leaves unidentified refunds out of item cost', async () => {
  const visible = { ...candidate, data: { ...candidate.data, event_ids: ['purchase-2', 'purchase-1'] } };
  const evidence = (event, request_id = 'settled-import') => ({ key: event.event_id, data: { request_id, event } });
  const refund = (id, details) => ({ event_id: id, type: 'refund', original_event_id: 'purchase-1',
    date: '2026-10-10', amount_minor: 2000, flow_keys: [id], ...details });
  const flow = (id, kind, date, amount_minor, other = {}) => ({
    statement_event_id: id, record_key: id, kind, mode: 'detail', date, amount_minor, ...other,
  });
  const ledger = { committed: new Set(['settled-import']), flows: [
    flow('purchase-1', 'expense', '2026-10-01', 10345),
    flow('purchase-2', 'expense', '2026-10-02', 2000),
    flow('refund-1', 'refund', '2026-10-10', 2000),
    flow('refund-1', 'refund', '2026-10-10', 2000, { record_key: 'refund-cash', statement_cash_only: true }),
    flow('unidentified', 'refund', '2026-10-10', 2000),
    flow('pending', 'refund', '2026-10-10', 2000),
  ] };
  const { call, context } = fixture({
    candidates: [visible], items: [coffeeMachine], ledger, extensionRows: {
      economic_events: [
        evidence({ event_id: 'purchase-1', type: 'expense', date: '2026-10-01', amount_minor: 10345, flow_keys: ['purchase-1'] }),
        evidence({ event_id: 'purchase-2', type: 'expense', date: '2026-10-02', amount_minor: 2000, flow_keys: ['purchase-2'] }),
        evidence(refund('refund-1', { original_event_id: 'purchase-2', flow_keys: ['refund-1', 'refund-cash'] })),
        evidence(refund('unidentified', { original_event_id: null })),
        evidence(refund('pending'), 'pending-import'),
      ],
      purchase_orders: [{ key: 'order-1', data: { request_id: 'settled-import',
        order: { event_id: 'purchase-1', paid_minor: 12345, lines: ['source-line-1'],
          payments: [{ event_id: 'purchase-1', amount_minor: 10345 }, { event_id: 'purchase-2', amount_minor: 2000 }],
        } } }],
      order_lines: [{ key: 'line-1', data: { request_id: 'settled-import', order_key: 'order-1',
        order_line_id: 'line-1', product: { order_line_id: 'source-line-1', paid_minor: 12345 } } }],
    },
  });
  await call('confirm_finance_item_candidate', link);
  const early = await call('get_finance_item_costs', { as_of: '2026-10-09' });
  assert.equal(early.records[0].cash.refund_minor, 0);
  const costs = await call('get_finance_item_costs', { as_of: '2026-10-10' });
  assert.equal(costs.records[0].cash.refund_minor, 2000);
  assert.equal(costs.records[0].cash.net_cost_minor, 10345);
  assert.deepEqual(costs.records[0].purchase_sources[0].event_ids, ['purchase-1', 'purchase-2']);

  const list = context.store.list;
  context.store.list = async table => {
    const rows = await list(table);
    if (table === 'purchase_orders') rows[0].data.order.lines.push('a-second-line');
    return rows;
  };
  const ambiguous = await call('get_finance_item_costs', { as_of: '2026-10-10' });
  assert.equal(ambiguous.records[0].cash.refund_minor, 0);
  assert.ok(ambiguous.records[0].missing.includes('refund_line'));
});

test('worker dispatch binds both dependency callbacks to the original environment and owner', async () => {
  const [{ dispatchStatement }, { STATEMENT_TABLES }] = await Promise.all([
    import('../src/statement-tools.mjs'), import('../src/statement-store.mjs'),
  ]);
  const env = {
    OWNER_ID: 'owner', FEISHU_APP_TOKEN: 'bascTest', FEISHU_ACCESS_TOKEN: 'mock-token',
    FINANCE_STATEMENT_TABLE_IDS: JSON.stringify(Object.fromEntries(
      STATEMENT_TABLES.map(({ key }, index) => [key, 'tblBound' + index]),
    )),
    FINANCE_FETCH: async (_url, init) => {
      assert.equal(init.method, 'GET');
      return Response.json({ code: 0, data: { items: [], has_more: false, total: 0 } });
    },
  };
  const calls = [];
  const wrap = value => async (name, args, providedEnv, user) => {
    assert.equal(providedEnv, env);
    assert.equal(user, 'owner');
    calls.push([name, args]);
    return { status: 'completed', ...value };
  };
  const result = await dispatchStatement('get_finance_net_worth', { as_of: '2026-10-05' }, env, 'owner',
    wrap({ self_minor: 1000, self_liabilities_minor: 25, committed:new Set() }), wrap({ records: [], has_more: false }));
  assert.equal(result.expanded_net_worth_minor, 975);
  assert.deepEqual(calls.sort(([a], [b]) => a.localeCompare(b)), [
    ['get_finance_life', { module: 'items' }], ['get_finance_overview', { as_of: '2026-10-05' }],
    ['get_statement_ledger_internal', {}],
  ]);
});

test('item history appends versioned pause, resume, ownership and depreciation updates', async () => {
  const shared = { ...coffeeMachine, ownership: '共同', holders: 'owner 和另一位', shares: '按登记份额' };
  const { call } = fixture({
    items: [shared], candidates: [{ ...candidate, data: { ...candidate.data, grade: 'L3', scope: 'shared' } }],
    finance: { self_liabilities_minor: 0 },
  });
  await call('confirm_finance_item_candidate', link);
  const update = (request_id, expected_version, data) =>
    call('set_finance_item_history', { request_id, item_id: shared.id, expected_version, data });
  const first = { kind: 'pause', date: '2026-10-03' };
  assert.equal((await update('history-01', 2, first)).version, 3);
  assert.equal((await update('history-01', 2, first)).replayed, true);
  assert.equal((await update('history-02', 2, { kind: 'resume', date: '2026-10-05' })).code, 'version_conflict');
  assert.equal((await update('history-02', 3, { kind: 'resume', date: '2026-10-05' })).version, 4);
  assert.equal((await update('history-03', 4, {
    kind: 'ownership', date: '2026-10-05', shares: [{ member_id: 'owner', bps: 7500 }, { member_id: 'partner', bps: 2500 }],
  })).version, 5);
  assert.equal((await update('history-04', 5, {
    kind: 'depreciation', date: '2026-10-05', policy: { method: 'straight_line', residual_minor: 0, life_days: 365 },
  })).version, 6);
  assert.equal((await update('history-05', 6, {
    kind: 'depreciation', date: '2026-10-06', policy: { method: 'straight_line', residual_minor: 0, life_days: -1 },
  })).code, 'invalid_depreciation');

  const costs = await call('get_finance_item_costs', { as_of: '2026-10-06' });
  assert.equal(costs.records[0].service_days, 4);
  assert.equal(costs.records[0].history_version, 6);
  assert.equal(costs.records[0].depreciation.segments.at(-1).method, 'straight_line');
  const netWorth = await call('get_finance_net_worth', { as_of: '2026-10-06' });
  assert.equal(netWorth.items[0].self_bps, 7500);
});

test('a concurrent reader cannot count a newly visible life item whose confirmation is still staged', async () => {
  const { call, context } = fixture({ items: [coffeeMachine] });
  const getLife = context.callLifeTool;
  context.callLifeTool = async (name, args) => {
    if (args.module === 'items') {
      await context.store.put('item_history', 'in-flight', {
        user: 'owner', kind: 'confirmation_plan', candidate_id: 'candidate-1', item_id: coffeeMachine.id,
        life: { module: 'items', request_id: 'life-in-flight' },
      });
    }
    return getLife(name, args);
  };
  const result = await call('get_finance_item_costs', { as_of: '2026-10-06' });
  assert.equal(result.status, 'completed');
  assert.equal(result.total, 0);
});

test('replicated reads of an identical usage row count its stable ID once', async () => {
  const { call, context } = fixture({ items: [coffeeMachine] });
  await call('import_finance_item_usages', {
    request_id: 'usage-replica', item_id: coffeeMachine.id,
    usages: [{ usage_id: 'one-use', used_at: '2026-10-03', count: 2 }],
  });
  const list = context.store.list;
  context.store.list = async table => {
    const rows = await list(table);
    return table === 'item_history' ? [...rows, ...rows.filter(row => row.data.kind === 'usage')] : rows;
  };
  const cost = await call('get_finance_item_costs', { as_of: '2026-10-04' });
  assert.equal(cost.records[0].actual_usage[0].quantity, 2);
});
