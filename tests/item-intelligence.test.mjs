import assert from 'node:assert/strict';
import test from 'node:test';
import {
  allocateOrderLines, calculateItemCosts, calculateNetWorth, classifyProduct, inferProduct,
} from '../src/item-intelligence.mjs';

test('extracts only explicit product evidence from a single purchase description', () => {
  assert.deepEqual(inferProduct('购买：乳清蛋白粉 500 g × 2 袋'), {
    status: 'identified', name: '乳清蛋白粉', kind: 'consumable',
    quantity: 2, unit: '袋', spec_quantity: 500, spec_unit: 'g',
    evidence: '购买：乳清蛋白粉 500 g × 2 袋',
  });
  assert.equal(inferProduct('苹果官方旗舰店').status, 'needs_review');
  assert.equal(inferProduct('微信支付 ¥1299').status, 'needs_review');
  assert.equal(inferProduct('蛋白粉 + 耳机').status, 'needs_review');
  assert.equal(inferProduct('商品：耳机店订单').status, 'needs_review');
  const headphone = inferProduct('索尼 WH-1000XM5 无线耳机');
  assert.equal(headphone.kind, 'durable');
  assert.equal(headphone.quantity, null);
  assert.equal(inferProduct('商品：备忘标签夹').name, '备忘标签夹');
});

test('allocates payment to the cent by stable largest remainder, honoring verified line amounts', () => {
  const lines = [{ line_id: 'c', paid_minor: 20 }, { line_id: 'b', base_minor: 150 }, { line_id: 'a', base_minor: 150 }];
  const result = allocateOrderLines({ paid_minor: 121, lines });
  assert.deepEqual(result, {
    status: 'allocated', unallocated_minor: 0, missing: [],
    lines: [
      { line_id: 'c', paid_minor: 20, basis: 'verified' },
      { line_id: 'b', paid_minor: 50, basis: 'largest_remainder' },
      { line_id: 'a', paid_minor: 51, basis: 'largest_remainder' },
    ],
  });
  assert.deepEqual(allocateOrderLines({ paid_minor: 121, lines: [...lines].reverse() }).lines, [...result.lines].reverse());
  const large = allocateOrderLines({ paid_minor: Number.MAX_SAFE_INTEGER, lines: [
    { line_id: 'a', base_minor: Number.MAX_SAFE_INTEGER },
    { line_id: 'b', base_minor: Number.MAX_SAFE_INTEGER - 2 },
  ] });
  assert.deepEqual(large.lines.map(x => x.paid_minor), [4503599627370496, 4503599627370495]);
  assert.equal(allocateOrderLines({ paid_minor: 20, lines: [{ line_id: 'a' }] }).lines[0].paid_minor, 20);
  assert.throws(() => allocateOrderLines({ paid_minor: 1.2, lines }), /paid_minor/u);
});

test('retains the order balance when allocation evidence is missing or conflicts', () => {
  assert.deepEqual(allocateOrderLines({ paid_minor: 120, lines: [
    { line_id: 'a', paid_minor: 20 },
    { line_id: 'b', base_minor: 150 },
    { line_id: 'c', paid_minor: 80, base_minor: 80, verified: false },
  ] }), {
    status: 'needs_review', unallocated_minor: 100, missing: ['allocation_basis'],
    lines: [
      { line_id: 'a', paid_minor: 20, basis: 'verified' },
      { line_id: 'b', paid_minor: null, basis: null },
      { line_id: 'c', paid_minor: null, basis: null },
    ],
  });
  const conflict = allocateOrderLines({ paid_minor: 120, lines: [{ line_id: 'a', paid_minor: 121 }] });
  assert.deepEqual(conflict.missing, ['line_amount_conflict']);
  assert.equal(conflict.unallocated_minor, 120);
  assert.equal(conflict.lines[0].paid_minor, null);
});

test('classifies verified product rows at the exact per-item thresholds', () => {
  const durable = { verified: true, kind: 'durable', quantity: 2, reasonable_resale: false };
  const classify = (paid_minor, expected_life_months, extra) =>
    classifyProduct({ ...durable, paid_minor, expected_life_months, ...extra });
  assert.equal(classify(39999, 6).level, 'L0');
  assert.equal(classify(40000, 5).level, 'L0');
  assert.equal(classify(40000, 6).level, 'L2');
  assert.equal(classify(99999, 6, { reasonable_resale: true }).level, 'L2');
  assert.equal(classify(100000, 6, { reasonable_resale: true }).level, 'L3');
  const pending = classify(100000, 6, { reasonable_resale: null });
  assert.equal(pending.level, 'L2');
  assert.deepEqual(pending.missing, ['reasonable_resale', 'ownership']);
  assert.equal(classify(100000, 6, { verified: false }).level, null);
  assert.equal(classify(100000, 6, { kind: 'service' }).level, 'L0');
  assert.equal(classify(10000, 5, { exception: { confirmed: false, level: 'L2' } }).level, 'L0');
  assert.equal(classify(10000, 5, { exception: { confirmed: true, level: 'L2' } }).level, 'L2');
  assert.equal(classify(10000, null, { exception: { confirmed: true, level: 'L3' } }).level, 'L3');
});

test('calculates purchase unit rates only with sufficient verified quantity and specification', () => {
  const product = { verified: true, kind: 'consumable', paid_minor: 2999, quantity: 2, unit: '袋', spec_quantity: 500, spec_unit: 'g' };
  const result = classifyProduct(product);
  assert.equal(result.level, 'L1');
  assert.equal(result.unit_cost_minor, 1499.5);
  assert.deepEqual(result.spec_unit_cost, { amount_minor: 2.999, unit: 'g' });
  assert.equal(result.candidate, false);
  assert.equal(classifyProduct({ ...product, quantity: null }).unit_cost_minor, null);
  assert.equal(classifyProduct({ ...product, spec_unit: null }).spec_unit_cost, null);
  assert.equal(classifyProduct({ ...product, verified: false }).unit_cost_minor, null);
});

const headset = { id: 'headset', level: 'L3', bought_at: '2026-01-01', enabled_at: '2026-01-02', purchase_minor: 10000 };
const entry = (type, date, fields = {}) => ({ type, date, ...fields });
const costFor = (overrides = {}) => calculateItemCosts({ item: headset, as_of: '2026-01-15', ...overrides });

test('counts active service days and dated cash and usage facts as of the cutoff', () => {
  const recorded = { item_id: 'headset', used_at: '2026-01-03', quantity: 2, unit: 'hour', source_event_id: 'a' };
  const result = costFor({
    item: { ...headset, estimate: { lifetime_cost_minor: 12000, lifetime_usage: 100, unit: 'hour' } },
    history: [entry('retire', '2026-01-12'), entry('resume', '2026-01-08'), entry('pause', '2026-01-05')],
    usages: [
      recorded, { ...recorded },
      { ...recorded, used_at: '2026-01-09', source_event_id: 'b', quantity: 1.5 },
      { ...recorded, used_at: '2026-01-06', source_event_id: 'c' },
      { ...recorded, used_at: '2026-01-12', source_event_id: 'd' },
      { ...recorded, item_id: 'other' },
    ],
    allocations: [
      entry('purchase', '2026-01-01', { amount_minor: 10000 }),
      entry('refund', '2026-01-04', { amount_minor: 800 }),
      entry('upgrade', '2026-01-05', { amount_minor: 2000 }),
      entry('maintenance', '2026-01-09', { amount_minor: 300 }),
      entry('refund', '2026-01-10', { amount_minor: 100, verified: false }),
      entry('refund', '2026-01-16', { amount_minor: 1000 }),
    ],
  });
  assert.equal(result.status, 'retired');
  assert.equal(result.service_days, 7);
  assert.deepEqual(result.cash, {
    purchase_minor: 10000, refund_minor: 800, upgrade_minor: 2000, maintenance_minor: 300, sale_minor: 0,
    net_cost_minor: 11500,
  });
  assert.equal(result.daily_cost_minor, 11500 / 7);
  assert.deepEqual(result.actual_usage, [{ unit: 'hour', quantity: 3.5, unit_cost_minor: 11500 / 3.5 }]);
  assert.deepEqual(result.estimated_usage, { unit: 'hour', quantity: 100, lifetime_cost_minor: 12000, unit_cost_minor: 120 });
});

test('keeps missing cost and zero usage distinct and supports legacy fields', () => {
  const unknown = costFor({ item: { ...headset, purchase_minor: null, enabled_at: null } });
  assert.equal(unknown.cash.net_cost_minor, null);
  assert.equal(unknown.daily_cost_minor, null);
  assert.equal(unknown.service_days, 0);
  assert.deepEqual(unknown.actual_usage, []);
  assert.equal(unknown.estimated_usage, null);
  for (const flag of ['purchase_cost', 'service_days', 'usage', 'usage_estimate']) assert.ok(unknown.missing.includes(flag));

  const legacy = {
    id: 'headset', bought_at: '2026-01-01', price: '0.00', status: '已出售', retired_at: '2026-01-03', sale: '1.00',
  };
  const sold = costFor({ item: legacy });
  assert.equal(sold.status, 'sold');
  assert.equal(sold.service_days, 2);
  assert.equal(sold.cash.net_cost_minor, -100);
  assert.equal(sold.daily_cost_minor, -50);
  assert.equal((costFor({ item: legacy, as_of: '2026-01-02' })).status, 'active');
  assert.equal(costFor({ item: legacy, as_of: '2025-12-31' }), null);
});

test('leaves conflicting use events unresolved and counts a verified closed period once', () => {
  const result = costFor({ usages: [
    { used_at: '2026-01-03', count: 3, source_event_id: 'duplicate' },
    { used_at: '2026-01-03', count: 7, source_event_id: 'duplicate' },
    { period_start: '2026-01-05', period_end: '2026-01-10', quantity: 4, unit: 'use' },
    { period_start: '2026-01-11', period_end: '2026-01-18', quantity: 20, unit: 'use' },
  ] });
  assert.deepEqual(result.actual_usage, [{ unit: 'use', quantity: 4, unit_cost_minor: 2500 }]);
  assert.ok(result.missing.includes('usage_event_conflict'));
});

test('depreciates carrying value prospectively across policy and capital changes', () => {
  const result = costFor({
    item: { ...headset, depreciation: { life_days: 10, residual_minor: 1000 } },
    as_of: '2026-01-07',
    history: [entry('depreciation', '2026-01-05', {
      policy: { method: 'straight_line', life_days: 6, residual_minor: 1300 },
      record_key: 'depreciation:headset', version: 2,
    })],
    allocations: [
      entry('upgrade', '2026-01-05', { amount_minor: 2000 }),
      entry('maintenance', '2026-01-05', { amount_minor: 500 }),
    ],
  });
  assert.equal(result.depreciation.amount_minor, 6700);
  assert.equal(result.depreciation.book_value_minor, 5300);
  assert.deepEqual(result.depreciation.segments, [
    { start: '2026-01-02', through: '2026-01-04', method: 'straight_line', basis_minor: 10000,
      residual_minor: 1000, amount_minor: 2700, book_value_minor: 7300, record_key: null, version: null },
    { start: '2026-01-05', through: '2026-01-07', method: 'straight_line', basis_minor: 9300,
      residual_minor: 1300, amount_minor: 4000, book_value_minor: 5300, record_key: 'depreciation:headset', version: 2 },
  ]);
  assert.equal(result.cash.net_cost_minor, 12500);
});

test('caps usage depreciation at residual value and stops depreciation on disposal day', () => {
  const input = {
    item: { ...headset, depreciation: { method: 'usage', lifetime_usage: 10, unit: 'hour', residual_minor: 1000 } },
    history: [entry('retire', '2026-01-09'), entry('dispose', '2026-01-12')],
    usages: [
      { used_at: '2026-01-03', quantity: 3.5, unit: 'hour' },
      { used_at: '2026-01-03', quantity: 42, unit: 'use' },
      { used_at: '2026-01-08', quantity: 10, unit: 'hour' },
      { used_at: '2026-01-12', quantity: 500, unit: 'hour' },
    ],
  };
  assert.equal((costFor({ ...input, as_of: '2026-01-04' })).depreciation.amount_minor, 3150);
  const sold = costFor(input);
  assert.equal(sold.depreciation.amount_minor, 9000);
  assert.equal(sold.depreciation.book_value_minor, 1000);
  assert.equal(sold.depreciation.segments[0].through, '2026-01-11');
  assert.deepEqual(sold.actual_usage.map(x => [x.unit, x.quantity]), [['hour', 13.5], ['use', 42]]);
});

test('keeps usage depreciation unknown when a period crosses a policy boundary', () => {
  const policy = { method: 'usage', lifetime_usage: 10, unit: 'hour', residual_minor: 1000 };
  const result = costFor({
    item: { ...headset, depreciation: policy },
    history: [entry('depreciation', '2026-01-05', { policy })],
    usages: [{ period_start: '2026-01-03', period_end: '2026-01-06', quantity: 2, unit: 'hour' }],
  });
  assert.equal(result.depreciation.amount_minor, null);
  assert.equal(result.actual_usage[0].quantity, 2);
  assert.ok(result.missing.includes('depreciation_usage_period'));
  const gold = costFor({ item: { ...headset, market_priced: true, depreciation: policy } });
  assert.equal(gold.depreciation, null);
  assert.equal(gold.missing.includes('depreciation_policy'), false);
});

const valuation = (date, fields = {}) => entry('valuation', date, {
  verified: true, expected_sale_minor: 55000, transaction_fees_minor: 5000,
  condition: 'good', evidence: 'verified-sale:1', ...fields,
});

test('rolls up verified resale value using effective ownership independent of payment share', () => {
  const current = {
    ...headset, payment_bps: 7000,
    owner_shares: [{ member_id: 'self', bps: 8000 }, { member_id: 'other', bps: 2000 }],
    history: [
      valuation('2026-01-01'), valuation('2026-02-01', { expected_sale_minor: 60000 }),
      entry('retire', '2026-01-12'),
      entry('ownership', '2026-01-13', { shares: [{ member_id: 'self', bps: 6000 }, { member_id: 'other', bps: 4000 }] }),
    ],
  };
  const financial = { self_minor: 200000, self_liabilities_minor: 30000 };
  const report = calculateNetWorth({ financial, items: [
    current,
    { ...current, id: 'disposed', sold_at: '2026-01-15' },
    { ...current, id: 'double-counted', included_in_financial: true },
    { ...current, id: 'future', bought_at: '2026-02-10' },
    { ...current, id: 'service', level: 'L0' },
  ], as_of: '2026-01-15', self_member_id: 'self' });
  assert.equal(report.financial_net_worth_minor, 170000);
  assert.equal(report.physical_net_worth_minor, 30000);
  assert.equal(report.expanded_net_worth_minor, 200000);
  assert.deepEqual(report.missing, []);
  assert.deepEqual(report.items.map(row => [row.item_id, row.status, row.value_minor, row.self_bps, row.self_minor]), [
    ['headset', 'included', 50000, 6000, 30000],
  ]);
  const before = calculateNetWorth({ financial, items: [current], as_of: '2026-01-12', self_member_id: 'self' });
  assert.equal(before.physical_net_worth_minor, 40000);
});

test('preserves known net-worth subtotals with expired valuations, unknown ownership and debts', () => {
  const active = { ...headset, owner_id: 'self', history: [valuation('2026-01-05')] };
  const report = calculateNetWorth({
    financial: { self_minor: null, known_self_minor: 10000, known_self_liabilities_minor: 2000 },
    items: [
      active,
      { ...active, id: 'stale', history: [valuation('2026-01-05', { expires_at: '2026-01-15' })] },
      { ...active, id: 'pending', history: [valuation('2026-01-05'), valuation('2026-01-13', { verified: false })] },
      { ...active, id: 'no-evidence', history: [valuation('2026-01-05', { condition: null })] },
      { ...active, id: 'ownership', owner_id: null, payment_bps: 5000 },
      { ...active, id: 'no-date', bought_at: null },
      { ...active, id: 'other', owner_id: 'other', history: [] },
    ], as_of: '2026-01-15', self_member_id: 'self',
  });
  assert.equal(report.financial_net_worth_minor, null);
  assert.equal(report.physical_net_worth_minor, null);
  assert.equal(report.expanded_net_worth_minor, null);
  assert.equal(report.known_financial_net_worth_minor, 8000);
  assert.equal(report.known_physical_net_worth_minor, 50000);
  assert.equal(report.known_expanded_net_worth_minor, 58000);
  assert.deepEqual(report.missing, [
    'financial_assets', 'financial_liabilities', 'item_valuation', 'item_ownership', 'item_holding',
  ]);
  const byId = Object.fromEntries(report.items.map(row => [row.item_id, row]));
  assert.equal(byId.stale.self_minor, null);
  assert.equal(byId.pending.self_minor, null);
  assert.equal(byId.ownership.value_minor, 50000);
  assert.equal(byId.ownership.self_minor, null);
  assert.equal(byId.other.self_minor, 0);
  assert.equal(byId['no-date'].self_minor, null);
});

test('rejects payment status labels and descriptions naming multiple products', () => {
  assert.equal(inferProduct('购买成功').status, 'needs_review');
  assert.equal(inferProduct('商品：支付完成').status, 'needs_review');
  assert.equal(inferProduct('笔记本电脑和耳机').status, 'needs_review');
  assert.equal(inferProduct('购买无线耳机').name, '无线耳机');
});

test('uses elapsed straight-line life even before capital costs exceed the residual', () => {
  const result = costFor({
    item: { ...headset, purchase_minor: 1000, depreciation: { life_days: 4, residual_minor: 1000 } },
    as_of: '2026-01-04',
    allocations: [entry('upgrade', '2026-01-04', { amount_minor: 1000 })],
  });
  assert.equal(result.depreciation.amount_minor, 500);
  assert.equal(result.depreciation.book_value_minor, 1500);
  assert.equal(result.rules_version, 1);
  assert.deepEqual(result.coverage.service_periods, [{ start: '2026-01-02', through: '2026-01-04' }]);
});

test('excludes a future-only legacy valuation from historical asset scope', () => {
  const result = calculateNetWorth({
    financial: { self_minor: 0, self_liabilities_minor: 0 },
    items: [{ ...headset, level: null, owner_id: 'self', history: [valuation('2026-01-16')] }],
    as_of: '2026-01-15', self_member_id: 'self',
  });
  assert.equal(result.expanded_net_worth_minor, 0);
  assert.deepEqual(result.items, []);
});

test('never substitutes a single account owner or payment share for shared item ownership', () => {
  const item = { ...headset, ownership: 'shared', owner_id: 'self', payment_bps: 10000, history: [valuation('2026-01-05')] };
  const result = calculateNetWorth({
    financial: { self_minor: 1000, self_liabilities_minor: 0 },
    items: [item], as_of: '2026-01-15', self_member_id: 'self',
  });
  assert.equal(result.items[0].self_bps, null);
  assert.deepEqual(result.missing, ['item_ownership']);
});
