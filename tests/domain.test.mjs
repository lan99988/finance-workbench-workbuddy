/**
 * 测试记录：2026-11-14，Node v26.8.2，node --test tests/domain.test.mjs。
 * RED：仅有未实现的导出占位时，29项中24失败、5通过（异常用例）。
 * GREEN：实现后29项全部通过，0失败、0跳过。
 * 随后收紧异常断言，只接受TypeError/RangeError，防止普通占位错误误通过。
 * 数据全部为本地合成数据，无外部财务账户访问。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseMoney, allocateShares, sharesAt, overview, cashReconcile } from '../src/domain.mjs';

const START = '2026-10-01';
const END = '2026-10-31';
const share = (account_id, member_id, bps, effective_from = START, extra = {}) =>
  ({ account_id, member_id, bps, effective_from, ...extra });
const balance = (account_id, balance_minor) => ({ account_id, balance_minor });
const activity = (account_id, kind, amount_minor, extra = {}) =>
  ({ account_id, kind, amount_minor, date: '2026-10-15', ...extra });
const summary = (account_id, kind, amount_minor, coverage_id, extra = {}) =>
  ({ account_id, kind, amount_minor, mode: 'summary', start: START, end: END, coverage_id, ...extra });
const reconcile = (rows, opening = [balance('a', 10000)], closing = [balance('a', 10000)]) =>
  cashReconcile(opening, closing, rows, START, END);
const rejectsInvalid = action => assert.throws(action,
  error => error instanceof TypeError || error instanceof RangeError);

test('parseMoney：十进制字符串精确转分，支持负数与零', () => {
  for (const [input, expected] of [['0', 0], ['0.01', 1], ['12.3', 1230], ['30000', 3000000], ['-0.01', -1], ['-0.00', 0]]) {
    assert.equal(parseMoney(input), expected);
  }
});

test('parseMoney：安全整数上下限不经浮点乘法', () => {
  assert.equal(parseMoney('90071992547409.91'), Number.MAX_SAFE_INTEGER);
  assert.equal(parseMoney('-90071992547409.91'), -Number.MAX_SAFE_INTEGER);
  assert.throws(() => parseMoney('90071992547409.92'), RangeError);
  assert.throws(() => parseMoney('-90071992547409.92'), RangeError);
});

test('parseMoney：拒绝 Number、科学计数、超两位小数及含糊格式', () => {
  for (const input of [0.1 + 0.2, 12, NaN, Infinity, null, '', ' 1.00', '1.00 ', '1e2', '1.001', '.5', '1.', '01', '+1', '1,000', '￥2']) {
    assert.throws(() => parseMoney(input), TypeError, String(input));
  }
});

test('allocateShares：最大余数、同余数按输入顺序分配且保存来源', () => {
  const rows = [{ member_id: 'a', bps: 3333 }, { member_id: 'b', bps: 3333 }, { member_id: 'c', bps: 3334 }];
  const result = allocateShares(2, rows);
  assert.deepEqual(result.map(x => x.amount_minor), [1, 0, 1]);
  assert.equal(result.reduce((sum, x) => sum + x.amount_minor, 0), 2);
  assert.strictEqual(result[0].source, rows[0]);
  assert.deepEqual(rows.map(x => x.bps), [3333, 3333, 3334]);
});

test('allocateShares：负金额、零份额、安全整数极值均守恒', () => {
  const rows = [{ member_id: 'a', bps: 4000 }, { member_id: 'b', bps: 6000 }, { member_id: 'c', bps: 0 }];
  assert.deepEqual(allocateShares(-3, rows).map(x => x.amount_minor), [-1, -2, 0]);
  assert.deepEqual(allocateShares(0, rows).map(x => x.amount_minor), [0, 0, 0]);
  const result = allocateShares(Number.MAX_SAFE_INTEGER, rows);
  assert.equal(result.reduce((sum, x) => sum + BigInt(x.amount_minor), 0n), BigInt(Number.MAX_SAFE_INTEGER));
});

test('allocateShares：拒绝错误总份额、重复成员、负或非整数份额及不安全金额', () => {
  for (const rows of [[], [{ member_id: 'a', bps: 9999 }], [{ member_id: 'a', bps: 5000 }, { member_id: 'a', bps: 5000 }], [{ member_id: 'a', bps: -1 }, { member_id: 'b', bps: 10001 }], [{ member_id: 'a', bps: 10000.1 }]]) {
    rejectsInvalid(() => allocateShares(100, rows));
  }
  for (const amount of [0.1, Number.MAX_SAFE_INTEGER + 1, NaN]) {
    rejectsInvalid(() => allocateShares(amount, [{ member_id: 'a', bps: 10000 }]));
  }
});

test('sharesAt：无序历史按账户和整批生效时间选择，保留原始行', () => {
  const old = share('joint', 'me', 4000, '2026-01-01');
  const next = share('joint', 'me', 6000, '2026-11-01');
  const rows = [next, share('other', 'me', 10000), old, share('joint', 'you', 6000, '2026-01-01'), share('joint', 'you', 4000, '2026-11-01')];
  const result = sharesAt(rows, 'joint', END);
  assert.deepEqual(result.map(x => [x.member_id, x.bps]), [['me', 4000], ['you', 6000]]);
  assert.strictEqual(result[0].source, old);
  assert.equal(sharesAt(rows, 'joint', '2026-11-01')[0].bps, 6000);
  assert.deepEqual(sharesAt(rows, 'joint', '2025-12-31'), []);
});

test('sharesAt：历史批次是全量替换，不把旧成员带入新批次', () => {
  const rows = [share('a', 'old', 10000, '2026-01-01'), share('a', 'new', 10000, START)];
  assert.deepEqual(sharesAt(rows, 'a', END).map(x => x.member_id), ['new']);
});

test('sharesAt：到期日不含当天，过期不回退旧批次', () => {
  const rows = [share('a', 'old', 10000, '2026-01-01'), share('a', 'me', 10000, START, { effective_to: END })];
  assert.equal(sharesAt(rows, 'a', '2026-10-30').length, 1);
  assert.deepEqual(sharesAt(rows, 'a', END), []);
});

test('sharesAt：不完整份额及非法日历日期拒绝计算', () => {
  assert.throws(() => sharesAt([share('a', 'me', 4000)], 'a', END), RangeError);
  assert.throws(() => sharesAt([], 'a', '2026-02-30'), TypeError);
  assert.throws(() => sharesAt([share('a', 'me', 10000, '2026-02-30')], 'a', END), TypeError);
});

test('overview：私有3万加公有2万的40%得到本人3.8万', () => {
  const accounts = [{ id: 'private', ownership: 'private', owner_id: 'me' }, { id: 'joint', ownership: 'shared' }];
  const snapshots = [{ account_id: 'private', as_of: END, balance_minor: 3000000 }, { account_id: 'joint', as_of: END, balance_minor: 2000000 }];
  const shares = [share('joint', 'me', 4000), share('joint', 'you', 6000)];
  const result = overview(accounts, snapshots, shares, END, 'me');
  assert.equal(result.currency, 'CNY');
  assert.equal(result.total_minor, 5000000);
  assert.equal(result.self_minor, 3800000);
  assert.equal(result.coverage.balance_ratio, 1);
  assert.equal(result.coverage.self_ratio, 1);
  assert.strictEqual(result.accounts[0].source, accounts[0]);
  assert.strictEqual(result.accounts[1].snapshot_source, snapshots[1]);
  assert.strictEqual(result.accounts[1].share_sources[0], shares[0]);
});

test('overview：缺失估值和未知份额返回null，已知小计与覆盖率独立展示', () => {
  const accounts = [{ id: 'known', ownership: 'private', owner_id: 'me' }, { id: 'missing', ownership: 'private', owner_id: 'me' }, { id: 'unknown-shares', ownership: 'shared' }];
  const snapshots = [{ account_id: 'known', as_of: END, balance_minor: 3000000 }, { account_id: 'unknown-shares', as_of: END, balance_minor: 2000000 }];
  const result = overview(accounts, snapshots, [], END, 'me');
  assert.equal(result.total_minor, null);
  assert.equal(result.self_minor, null);
  assert.equal(result.known_total_minor, 5000000);
  assert.equal(result.known_self_minor, 3000000);
  assert.equal(result.accounts[1].balance_minor, null);
  assert.equal(result.accounts[2].self_minor, null);
  assert.equal(result.coverage.balance_ratio, 2 / 3);
  assert.equal(result.coverage.self_ratio, 1 / 3);
});

test('overview：截止日取最新快照，显式null不回退且未来快照不污染', () => {
  const accounts = [{ id: 'a', ownership: 'private', owner_id: 'me' }];
  const snapshots = [{ account_id: 'a', as_of: '2026-09-30', balance_minor: 10 }, { account_id: 'a', as_of: END, balance_minor: null }, { account_id: 'a', as_of: '2026-11-01', balance_minor: 20 }];
  assert.equal(overview(accounts, snapshots, [], END, 'me').total_minor, null);
  assert.equal(overview(accounts, snapshots, [], '2026-10-15', 'me').total_minor, 10);
});

test('overview：公有分币用同一最大余数规则，其他人的私有账户本人为零', () => {
  const accounts = [{ id: 'a', ownership: 'shared' }, { id: 'b', ownership: 'private', owner_id: 'you' }];
  const snapshots = [{ account_id: 'a', as_of: END, balance_minor: 1 }, { account_id: 'b', as_of: END, balance_minor: 50 }];
  const rows = [share('a', 'me', 5000), share('a', 'you', 5000)];
  assert.equal(overview(accounts, snapshots, rows, END, 'me').self_minor, 1);
});

test('overview：拒绝非CNY、重复账户/同日快照及汇总溢出', () => {
  const a = { id: 'a', ownership: 'private', owner_id: 'me' };
  assert.throws(() => overview([{ ...a, currency: 'USD' }], [], [], END, 'me'), TypeError);
  assert.throws(() => overview([a, a], [], [], END, 'me'), TypeError);
  assert.throws(() => overview([a], [{ account_id: 'a', as_of: END, balance_minor: 1, currency: 'USD' }], [], END, 'me'), TypeError);
  const snap = { account_id: 'a', as_of: END, balance_minor: 1 };
  assert.throws(() => overview([a], [snap, { ...snap }], [], END, 'me'), TypeError);
  assert.throws(() => overview([a, { ...a, id: 'b' }], [{ ...snap, balance_minor: Number.MAX_SAFE_INTEGER }, { ...snap, account_id: 'b' }], [], END, 'me'), RangeError);
});

test('overview：空账户集合具有完整覆盖率与零总额', () => {
  const result = overview([], [], [], END, 'me');
  assert.equal(result.total_minor, 0);
  assert.equal(result.self_minor, 0);
  assert.equal(result.coverage.balance_ratio, 1);
});

test('cashReconcile：收入、消费、退款、转账和投资影响余额，投资不计消费', () => {
  const rows = [activity('a', 'income', 5000), activity('a', 'expense', 2000), activity('a', 'refund', 500), activity('a', 'transfer_in', 1000), activity('a', 'transfer_out', 300), activity('a', 'investment_buy', 4000), activity('a', 'investment_sell', 6000)];
  const result = reconcile(rows, [balance('a', 10000)], [balance('a', 16200)]);
  const account = result.accounts[0];
  assert.equal(account.income_minor, 5000);
  assert.equal(account.expense_minor, 2000);
  assert.equal(account.refund_minor, 500);
  assert.equal(account.consumption_minor, 1500);
  assert.equal(account.net_flow_minor, 6200);
  assert.equal(account.expected_closing_minor, 16200);
  assert.equal(account.difference_minor, 0);
  assert.strictEqual(account.selected_sources[0], rows[0]);
});

test('cashReconcile：每个账户独立核对，双边转账不当作收入或消费', () => {
  const rows = [activity('a', 'transfer_out', 300), activity('b', 'transfer_in', 300)];
  const result = reconcile(rows, [balance('a', 1000), balance('b', 1000)], [balance('a', 700), balance('b', 1200)]);
  assert.deepEqual(result.accounts.map(x => x.difference_minor), [0, -100]);
  assert.deepEqual(result.accounts.map(x => x.consumption_minor), [0, 0]);
  assert.deepEqual(result.accounts.map(x => x.income_minor), [0, 0]);
});

test('cashReconcile：期间边界为(start,end]，区间外流水排除', () => {
  const rows = [activity('a', 'income', 100, { date: START }), activity('a', 'income', 200, { date: END }), activity('a', 'income', 400, { date: '2026-11-01' })];
  assert.equal(reconcile(rows).accounts[0].income_minor, 200);
});

test('cashReconcile：同一覆盖组默认明细优先，不重复算并保留汇总差异', () => {
  const aggregate = summary('a', 'expense', 1000, 'oct');
  const first = activity('a', 'expense', 400, { coverage_id: 'oct' });
  const second = activity('a', 'expense', 500, { coverage_id: 'oct' });
  const result = reconcile([aggregate, first, second], [balance('a', 10000)], [balance('a', 9100)]);
  const account = result.accounts[0];
  assert.equal(account.expense_minor, 900);
  assert.equal(account.difference_minor, 0);
  assert.deepEqual(account.selected_sources, [first, second]);
  assert.strictEqual(account.excluded_sources[0], aggregate);
  const comparison = result.comparisons[0];
  assert.equal(comparison.selected_mode, 'detail');
  assert.equal(comparison.difference_minor, -100);
  assert.strictEqual(comparison.summary_source, aggregate);
  assert.strictEqual(comparison.detail_sources[0], first);
});

test('cashReconcile：明确明细不全时使用汇总，仍保留部分明细差异', () => {
  const aggregate = summary('a', 'expense', 1000, 'oct', { detail_complete: false });
  const detail = activity('a', 'expense', 400, { coverage_id: 'oct' });
  const result = reconcile([aggregate, detail]);
  assert.equal(result.accounts[0].expense_minor, 1000);
  assert.strictEqual(result.accounts[0].selected_sources[0], aggregate);
  assert.equal(result.comparisons[0].selected_mode, 'summary');
  assert.equal(result.comparisons[0].difference_minor, -600);
});

test('cashReconcile：仅汇总也能计算，明细未知差异为null', () => {
  const result = reconcile([summary('a', 'income', 5000, 'oct')]);
  assert.equal(result.accounts[0].income_minor, 5000);
  assert.equal(result.comparisons[0].detail_minor, null);
  assert.equal(result.comparisons[0].difference_minor, null);
});

test('cashReconcile：覆盖组按账户及收支类型隔离，未分组明细独立计入', () => {
  const result = reconcile([summary('a', 'expense', 1000, 'same'), activity('a', 'expense', 900, { coverage_id: 'same' }), activity('b', 'expense', 300, { coverage_id: 'same' }), activity('a', 'refund', 100, { coverage_id: 'same' }), activity('a', 'expense', 50)]);
  assert.equal(result.accounts.find(x => x.account_id === 'a').consumption_minor, 850);
  assert.equal(result.accounts.find(x => x.account_id === 'b').consumption_minor, 300);
});

test('cashReconcile：缺期初或期末不填零，仍返回已知净流量与来源', () => {
  const opening = balance('a', 1000);
  const closing = balance('b', 2000);
  const result = reconcile([activity('a', 'expense', 100), activity('b', 'income', 200)], [opening], [closing]);
  const [a, b] = result.accounts;
  assert.equal(a.expected_closing_minor, 900);
  assert.equal(a.closing_minor, null);
  assert.equal(a.difference_minor, null);
  assert.equal(b.opening_minor, null);
  assert.equal(b.expected_closing_minor, null);
  assert.equal(b.difference_minor, null);
  assert.strictEqual(a.opening_source, opening);
  assert.strictEqual(b.closing_source, closing);
});

test('cashReconcile：退款可超过当期消费，跨期退款不改写历史', () => {
  const account = reconcile([activity('a', 'refund', 2000)]).accounts[0];
  assert.equal(account.consumption_minor, -2000);
  assert.equal(account.net_flow_minor, 2000);
});

test('cashReconcile：拒绝重复汇总、重复流水ID、未知类型、负金额与非CNY', () => {
  const aggregate = summary('a', 'income', 1, 'oct');
  assert.throws(() => reconcile([aggregate, { ...aggregate }]), TypeError);
  const detail = activity('a', 'income', 1, { id: '1' });
  assert.throws(() => reconcile([detail, { ...detail }]), TypeError);
  assert.throws(() => reconcile([activity('a', 'mystery', 10)]), TypeError);
  assert.throws(() => reconcile([activity('a', 'income', -1)]), RangeError);
  assert.throws(() => reconcile([activity('a', 'income', 1, { currency: 'USD' })]), TypeError);
  assert.throws(() => reconcile([], [balance('a', 1), balance('a', 2)]), TypeError);
});

test('cashReconcile：拒绝跨查询边界汇总、汇总范围外明细及非法日期', () => {
  assert.throws(() => reconcile([summary('a', 'income', 1000, 'x', { start: '2026-09-01' })]), RangeError);
  assert.throws(() => reconcile([summary('a', 'income', 1000, 'x', { end: '2026-10-10' }), activity('a', 'income', 10, { coverage_id: 'x' })]), RangeError);
  assert.throws(() => cashReconcile([], [], [], END, START), RangeError);
  assert.throws(() => reconcile([activity('a', 'income', 1, { date: '2026-02-30' })]), TypeError);
});

test('cashReconcile：计算中间值允许精确抵消，最终输出溢出则拒绝', () => {
  const max = Number.MAX_SAFE_INTEGER;
  const result = reconcile([activity('a', 'income', max), activity('a', 'expense', max)], [balance('a', 0)], [balance('a', 0)]);
  assert.equal(result.accounts[0].net_flow_minor, 0);
  assert.throws(() => reconcile([activity('a', 'income', max), activity('a', 'income', 1)]), RangeError);
});

test('所有API不修改调用方冻结数据，source继续引用原记录', () => {
  const accounts = Object.freeze([Object.freeze({ id: 'a', ownership: 'shared' })]);
  const snapshots = Object.freeze([Object.freeze({ account_id: 'a', as_of: END, balance_minor: 100 })]);
  const shares = Object.freeze([Object.freeze(share('a', 'me', 10000))]);
  assert.equal(overview(accounts, snapshots, shares, END, 'me').self_minor, 100);
  const row = Object.freeze(activity('a', 'income', 100));
  assert.strictEqual(reconcile(Object.freeze([row])).accounts[0].selected_sources[0], row);
});
