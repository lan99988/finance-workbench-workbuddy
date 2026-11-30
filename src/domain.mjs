/**
 * 纯 JS ESM 财务领域核心，无 IO、无全局可变状态，适用于单维护人、CNY。
 * 所有 *_minor 均为安全整数分；运算内部使用 BigInt，输出溢出抛 RangeError。
 * 日期为真实日历日期 YYYY-MM-DD；不接收本地化日期或隐含时区的时间戳。
 * source / *_source / *_sources 始终指向输入原始行，不克隆、不修改输入。
 *
 * 数据约定：
 * accounts: { id, ownership: 'private'|'shared', owner_id?(私有必填), currency? }
 * snapshots: { account_id, as_of, balance_minor: number|null, currency? }
 * shares: { account_id, member_id, bps, effective_from, effective_to? }
 * 同账户同 effective_from 为一份全量份额批次，总计10000；区间[生效,到期)。
 *
 * opening / closing: [{ account_id, balance_minor: number|null, currency? }]
 * 调用方提供 start / end 时点的余额；缺行或 null 表示未知。
 * activities: { account_id, kind, amount_minor(非负), currency?, id?,
 *   mode?: 'detail'|'summary', date?(明细), start?(汇总), end?(汇总),
 *   coverage_id?, detail_complete?(汇总，默认true) }
 * kind: income, expense, refund, transfer_in, transfer_out,
 *       investment_buy, investment_sell。
 * 期间为(start,end]；转账需按账户分别提供收/付两条流水。
 * 同(账户,kind,coverage_id)是同一覆盖组，汇总必填coverage_id且每组仅一条。
 * 有明细默认选明细；summary.detail_complete=false选汇总。
 * 未分组明细独立计入，调用方须为同一批业务的汇总/明细提供相同coverage_id。
 * 汇总不可跨查询边界，同组明细不可超出汇总期间；不按天猜测/摊分金额。
 */

const MAX_MINOR = BigInt(Number.MAX_SAFE_INTEGER);
const FLOW_SIGNS = Object.freeze({
  income: 1n, expense: -1n, refund: 1n, transfer_in: 1n,
  transfer_out: -1n, investment_buy: -1n, investment_sell: 1n,
});

function list(value, label) {
  if (!Array.isArray(value)) throw new TypeError(`${label}必须为数组`);
  return value;
}

function record(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${label}必须为记录`);
  }
  return value;
}

function identifier(value, label) {
  if (typeof value !== 'string' || !value.trim() || value !== value.trim()) {
    throw new TypeError(`${label}必须为非空且无首尾空白的字符串`);
  }
  return value;
}

function currency(row) {
  if (row.currency !== undefined && row.currency !== 'CNY') {
    throw new TypeError('仅支持CNY');
  }
}

function minor(value, label = '金额') {
  if (!Number.isSafeInteger(value)) throw new TypeError(`${label}必须为安全整数分`);
  return value;
}

function safeNumber(value) {
  if (value > MAX_MINOR || value < -MAX_MINOR) throw new RangeError('金额超出安全整数分范围');
  return Number(value);
}

function sumMinor(values) {
  return safeNumber(values.reduce((sum, value) => sum + BigInt(value), 0n));
}

function date(value, label = '日期') {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new TypeError(`${label}必须为YYYY-MM-DD`);
  }
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
    throw new TypeError(`${label}不是有效日历日期`);
  }
  return value;
}

function period(start, end) {
  date(start, '开始日期');
  date(end, '结束日期');
  if (start >= end) throw new RangeError('期间开始日期必须早于结束日期');
}

/** 严格十进制字符串 -> 安全整数分。拒绝所有Number输入、指数和多余小数位。 */
export function parseMoney(value) {
  if (typeof value !== 'string' || !/^-?(?:0|[1-9]\d*)(?:\.\d{1,2})?$/.test(value)) {
    throw new TypeError('金额必须为至多两位小数的十进制字符串');
  }
  const negative = value.startsWith('-');
  const [whole, fraction = ''] = (negative ? value.slice(1) : value).split('.');
  const cents = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'));
  return safeNumber(negative ? -cents : cents);
}

function validateShares(rows) {
  list(rows, '份额');
  const seen = new Set();
  let total = 0;
  for (const row of rows) {
    record(row, '份额');
    identifier(row.member_id, 'member_id');
    if (seen.has(row.member_id)) throw new TypeError('同批次成员不可重复');
    seen.add(row.member_id);
    if (!Number.isInteger(row.bps) || row.bps < 0 || row.bps > 10000) {
      throw new TypeError('bps必须为0至10000的整数');
    }
    total += row.bps;
  }
  if (total !== 10000) throw new RangeError('份额总和必须为10000bps');
}

/** 最大余数法分币；余数相同按输入顺序。负金额按绝对值分配后恢复符号。 */
export function allocateShares(amountMinor, rows) {
  minor(amountMinor);
  validateShares(rows);
  const amount = BigInt(amountMinor);
  const magnitude = amount < 0n ? -amount : amount;
  const portions = rows.map((row, index) => {
    const numerator = magnitude * BigInt(row.bps);
    return { index, units: numerator / 10000n, remainder: numerator % 10000n };
  });
  let remaining = magnitude - portions.reduce((sum, part) => sum + part.units, 0n);
  const ranked = [...portions].sort((a, b) =>
    a.remainder === b.remainder ? a.index - b.index : a.remainder > b.remainder ? -1 : 1);
  for (const part of ranked) {
    if (remaining === 0n) break;
    part.units += 1n;
    remaining -= 1n;
  }
  return portions.map((part, index) => ({
    member_id: rows[index].member_id,
    bps: rows[index].bps,
    amount_minor: safeNumber(amount < 0n ? -part.units : part.units),
    source: rows[index],
  }));
}

/** 返回截止日最新全量份额批次；无历史或整批过期返回[]，不回退旧批次。 */
export function sharesAt(rows, accountId, asOf) {
  list(rows, '份额历史');
  identifier(accountId, 'accountId');
  date(asOf, 'asOf');
  let latest = null;
  const relevant = [];
  for (const row of rows) {
    record(row, '份额历史');
    if (row.account_id !== accountId) continue;
    date(row.effective_from, 'effective_from');
    if (row.effective_to !== undefined && row.effective_to !== null) {
      period(row.effective_from, row.effective_to);
    }
    if (row.effective_from <= asOf) {
      relevant.push(row);
      if (latest === null || row.effective_from > latest) latest = row.effective_from;
    }
  }
  const batch = relevant.filter(row => row.effective_from === latest);
  if (!batch.length) return [];
  validateShares(batch);
  const expiry = batch[0].effective_to ?? null;
  if (batch.some(row => (row.effective_to ?? null) !== expiry)) {
    throw new TypeError('同一份额批次的到期日期必须一致');
  }
  if (expiry !== null && expiry <= asOf) return [];
  return batch.map(row => ({ member_id: row.member_id, bps: row.bps, source: row }));
}

/**
 * 资产总览。total_minor/self_minor 仅在对应数据全部已知时返回金额，否则null；
 * known_* 为已知部分小计；coverage按账户个数计算，不代表金额加权覆盖率。
 */
export function overview(accounts, snapshots, shares, asOf, selfId) {
  list(accounts, '账户');
  list(snapshots, '资产快照');
  list(shares, '份额历史');
  date(asOf, 'asOf');
  identifier(selfId, 'selfId');
  const accountIds = new Set();
  for (const account of accounts) {
    record(account, '账户');
    identifier(account.id, '账户id');
    currency(account);
    if (accountIds.has(account.id)) throw new TypeError('账户id重复');
    accountIds.add(account.id);
    if (account.ownership === 'private') identifier(account.owner_id, 'owner_id');
    else if (account.ownership !== 'shared') throw new TypeError('ownership必须为private或shared');
  }
  const latest = new Map();
  const snapshotKeys = new Set();
  for (const snapshot of snapshots) {
    record(snapshot, '资产快照');
    if (!accountIds.has(snapshot.account_id)) continue;
    currency(snapshot);
    date(snapshot.as_of, '快照as_of');
    if (snapshot.balance_minor !== null) minor(snapshot.balance_minor);
    const key = JSON.stringify([snapshot.account_id, snapshot.as_of]);
    if (snapshotKeys.has(key)) throw new TypeError('同一账户同日快照重复');
    snapshotKeys.add(key);
    const previous = latest.get(snapshot.account_id);
    if (snapshot.as_of <= asOf && (!previous || previous.as_of < snapshot.as_of)) {
      latest.set(snapshot.account_id, snapshot);
    }
  }
  const results = accounts.map(account => {
    const snapshot = latest.get(account.id) ?? null;
    const balanceMinor = snapshot?.balance_minor ?? null;
    const history = account.ownership === 'shared' ? sharesAt(shares, account.id, asOf) : [];
    const selfBps = account.ownership === 'private'
      ? (account.owner_id === selfId ? 10000 : 0)
      : history.length ? (history.find(row => row.member_id === selfId)?.bps ?? 0) : null;
    // 直接向原始历史行分配，确保allocation.source也是原记录而非包装行。
    const allocations = balanceMinor !== null && history.length
      ? allocateShares(balanceMinor, history.map(row => row.source)) : [];
    const selfMinor = balanceMinor === null || selfBps === null ? null
      : account.ownership === 'private' ? (selfBps ? balanceMinor : 0)
        : allocations.find(row => row.member_id === selfId)?.amount_minor ?? 0;
    return {
      account_id: account.id, balance_minor: balanceMinor, self_bps: selfBps,
      self_minor: selfMinor, allocations,
      source: account, snapshot_source: snapshot, share_sources: history.map(row => row.source),
    };
  });
  const total = results.length;
  const balancesKnown = results.filter(row => row.balance_minor !== null);
  const selfKnown = results.filter(row => row.self_minor !== null);
  const knownTotal = sumMinor(balancesKnown.map(row => row.balance_minor));
  const knownSelf = sumMinor(selfKnown.map(row => row.self_minor));
  return {
    currency: 'CNY', as_of: asOf, accounts: results,
    total_minor: balancesKnown.length === total ? knownTotal : null,
    self_minor: selfKnown.length === total ? knownSelf : null,
    known_total_minor: knownTotal, known_self_minor: knownSelf,
    coverage: {
      accounts_total: total, balances_known: balancesKnown.length,
      ownership_known: results.filter(row => row.self_bps !== null).length,
      self_known: selfKnown.length,
      balance_ratio: total ? balancesKnown.length / total : 1,
      self_ratio: total ? selfKnown.length / total : 1,
    },
  };
}

function balanceMap(rows, label) {
  list(rows, label);
  const result = new Map();
  for (const row of rows) {
    record(row, label);
    identifier(row.account_id, 'account_id');
    currency(row);
    if (row.balance_minor !== null) minor(row.balance_minor);
    if (result.has(row.account_id)) throw new TypeError(`${label}账户重复`);
    result.set(row.account_id, row);
  }
  return result;
}

export function selectActivities(activities, start, end) {
  list(activities, '活动');
  const groups = new Map();
  const rows = [];
  const ids = new Set();
  const references = new Set();
  for (const row of activities) {
    record(row, '活动');
    if (!(row.account_id===null && typeof row.statement_event_id==='string' && row.mode==='detail' &&
      ['expense','income','refund'].includes(row.kind))) identifier(row.account_id, 'account_id');
    currency(row);
    if (!Object.hasOwn(FLOW_SIGNS, row.kind)) throw new TypeError('未知活动kind');
    minor(row.amount_minor);
    if (row.amount_minor < 0) throw new RangeError('活动金额必须非负，方向由kind表示');
    const mode = row.mode ?? 'detail';
    if (mode !== 'detail' && mode !== 'summary') throw new TypeError('mode必须为detail或summary');
    if (references.has(row)) throw new TypeError('活动记录重复');
    references.add(row);
    if (row.id !== undefined) {
      identifier(row.id, '活动id');
      const key = JSON.stringify([row.account_id, row.id]);
      if (ids.has(key)) throw new TypeError('同账户活动id重复');
      ids.add(key);
    }
    if (row.coverage_id !== undefined) identifier(row.coverage_id, 'coverage_id');
    if (mode === 'summary') {
      identifier(row.coverage_id, '汇总coverage_id');
      if (row.detail_complete !== undefined && typeof row.detail_complete !== 'boolean') {
        throw new TypeError('detail_complete必须为布尔值');
      }
      period(row.start, row.end);
      if (row.end <= start || row.start >= end) continue;
      if (row.start < start || row.end > end) throw new RangeError('汇总期间不可跨查询边界');
    } else {
      date(row.date, '活动date');
      if (row.date <= start || row.date > end) continue;
    }
    rows.push(row);
    if (row.coverage_id === undefined) continue;
    const key = JSON.stringify([row.account_id, row.kind, row.coverage_id]);
    if (!groups.has(key)) groups.set(key, { summary: null, details: [] });
    const group = groups.get(key);
    if (mode === 'summary') {
      if (group.summary) throw new TypeError('同一覆盖组只能有一条汇总');
      group.summary = row;
    } else group.details.push(row);
  }
  const excluded = new Set();
  const comparisons = [];
  for (const group of groups.values()) {
    if (!group.summary) continue;
    const aggregate = group.summary;
    if (group.details.some(row => row.date <= aggregate.start || row.date > aggregate.end)) {
      throw new RangeError('同组明细超出汇总期间');
    }
    const usesStatement = group.details.some(row=>row.statement_event_id);
    const matchingCoverage = usesStatement && group.details.every(row=>!row.statement_event_id||row.statement_coverage_complete) &&
      sumMinor(group.details.map(row=>row.amount_minor))===aggregate.amount_minor;
    const chooseDetail = group.details.length > 0 && aggregate.detail_complete !== false &&
      (!usesStatement || aggregate.detail_complete===true || matchingCoverage);
    if (chooseDetail) excluded.add(aggregate);
    else for (const detail of group.details) excluded.add(detail);
    const detailMinor = group.details.length ? sumMinor(group.details.map(row => row.amount_minor)) : null;
    comparisons.push({
      account_id: aggregate.account_id, kind: aggregate.kind, coverage_id: aggregate.coverage_id,
      selected_mode: chooseDetail ? 'detail' : 'summary',
      summary_minor: aggregate.amount_minor, detail_minor: detailMinor,
      difference_minor: detailMinor === null ? null : safeNumber(BigInt(detailMinor) - BigInt(aggregate.amount_minor)),
      summary_source: aggregate, detail_sources: [...group.details],
    });
  }
  return { selected: rows.filter(row => !excluded.has(row)), excluded: rows.filter(row => excluded.has(row)), comparisons };
}

/**
 * 各账户现金核对，无跨账户抵销；消费=expense-refund。
 * difference_minor=实际期末-预计期末；comparisons差异=明细-汇总。
 * 投资、转账只影响现金净流量，不计收入/消费。缺期初/期末保留null。
 */
export function cashReconcile(opening, closing, activities, start, end) {
  period(start, end);
  const openingMap = balanceMap(opening, '期初余额');
  const closingMap = balanceMap(closing, '期末余额');
  const { selected, excluded, comparisons } = selectActivities(activities, start, end);
  const accountIds = new Set([
    ...openingMap.keys(), ...closingMap.keys(), ...selected.map(row => row.account_id).filter(id=>id!==null),
  ]);
  const accounts = [...accountIds].map(accountId => {
    const openingSource = openingMap.get(accountId) ?? null;
    const closingSource = closingMap.get(accountId) ?? null;
    const openingMinor = openingSource?.balance_minor ?? null;
    const closingMinor = closingSource?.balance_minor ?? null;
    const sources = selected.filter(row => row.account_id === accountId);
    const totals = Object.fromEntries(Object.keys(FLOW_SIGNS).map(kind => [kind, 0n]));
    for (const row of sources) totals[row.kind] += BigInt(row.amount_minor);
    const net = Object.keys(FLOW_SIGNS).reduce((sum, kind) => sum + totals[kind] * FLOW_SIGNS[kind], 0n);
    const expected = openingMinor === null ? null : BigInt(openingMinor) + net;
    return {
      account_id: accountId, opening_minor: openingMinor, closing_minor: closingMinor,
      ...Object.fromEntries(Object.entries(totals).map(([kind, amount]) => [`${kind}_minor`, safeNumber(amount)])),
      consumption_minor: safeNumber(totals.expense - totals.refund),
      net_flow_minor: safeNumber(net),
      expected_closing_minor: expected === null ? null : safeNumber(expected),
      difference_minor: expected === null || closingMinor === null ? null : safeNumber(BigInt(closingMinor) - expected),
      opening_source: openingSource, closing_source: closingSource,
      selected_sources: sources, excluded_sources: excluded.filter(row => row.account_id === accountId),
    };
  });
  return { currency: 'CNY', start, end, accounts, comparisons };
}
