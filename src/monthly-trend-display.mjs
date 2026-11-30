const balances = [
  ['total_minor', '总资金', '总资金（元）', '总资金环比（元）'],
  ['products_minor', '金融产品', '金融产品（元）', '金融产品环比（元）'],
  ['deposits_minor', '存款资金', '存款资金（元）', '存款资金环比（元）'],
];
const cashflow = [
  ['income_minor', '收入'],
  ['expense_minor', '支出（退款前）'],
  ['refund_minor', '退款'],
  ['net_expense_minor', '净支出'],
];
const field = (field_name, type = 'text') => ({field_name, type});
export const MONTHLY_TREND_STATE = '月度对比';
export const MONTHLY_TREND_SERIES = balances.map(([, , field_name]) => ({field_name, rollup:'MAX'}));
export const MONTHLY_TREND_FIELDS = {
  months: [
    ...balances.flatMap(([, , value, delta]) => [field(value, 'number'), field(delta, 'number')]),
    field('月末覆盖'), field('趋势连续段'),
  ],
  activities: [
    field('对比组'), field('本期（元）', 'number'), field('上月（元）', 'number'),
    field('变化（元）', 'number'), field('对比说明'), field('对比顺序', 'number'),
  ],
};

const yuan = value => Number.isSafeInteger(value) ? value / 100 : undefined;
const previous = (value, delta) => Number.isSafeInteger(value) && Number.isSafeInteger(delta)
  ? value - delta : null;

function balanceNote(coverage = {}, hasDelta) {
  const {known_accounts, account_count, missing_accounts, scope_changed} = coverage;
  const notes = [];
  if (Number.isInteger(account_count)) notes.push(`月末快照覆盖 ${known_accounts ?? 0}/${account_count} 个个人账户`);
  if (missing_accounts?.length) notes.push(`缺快照 ${missing_accounts.join('、')}`);
  if (scope_changed) notes.push('相邻月份账户范围或余额口径不同');
  else if (!hasDelta && known_accounts === account_count && account_count > 0) notes.push('环比需要相邻月份的可比月末快照');
  return notes.join(' · ');
}

function recentNote(recent) {
  const dates = [recent.first_date, recent.last_date].filter(Boolean);
  const notes = ['近期参考值'];
  if (dates.length) notes.push(dates[0] === dates.at(-1) ? dates[0] : dates.join(' 至 '));
  notes.push(`已核实 ${recent.known_accounts}/${recent.account_count} 个个人账户`);
  if (recent.missing_accounts?.length) notes.push(`待补余额 ${recent.missing_accounts.join('、')}`);
  return notes.join(' · ');
}

// The activity table already hosts private chart projections. Keep these rows
// outside its transaction views and every income, expense and category rollup.
export function nativeMonthlyComparisonRows(trend) {
  if (!trend?.months) return [];
  const rows = [];
  const byMonth = new Map(trend.months.map(period => [period.month, period]));
  for (const month of trend.months) {
    const priorDate = new Date(month.month + '-01T00:00:00Z');
    priorDate.setUTCDate(0);
    const priorMonth = byMonth.get(priorDate.toISOString().slice(0, 7));
    let position = 0;
    const add = (key, name, group, current, prior, delta, note) => {
      const record_key = `month-compare:${month.month}:${key}`;
      const money = [
        ['本期（元）', yuan(current)], ['上月（元）', yuan(prior)], ['变化（元）', yuan(delta)],
      ].filter(([, amount]) => amount !== undefined);
      rows.push({table:'activities', record_key, fields:{
        记录键:record_key, 收支名称:name, 状态:MONTHLY_TREND_STATE, 纳入统计:'否',
        月份:month.month, 对比组:group, 对比顺序:++position, 对比说明:note,
        ...Object.fromEntries(money),
      }});
    };
    if (month.closed) {
      const note = balanceNote(month.coverage, Number.isSafeInteger(month.balance_deltas.total_minor));
      for (const [key, title] of balances) {
        const current = month.balances[key], delta = month.balance_deltas[key];
        const prior = priorMonth ? priorMonth.balances[key] : previous(current, delta);
        add(`balance:${key}`, title, '月末余额', current, prior, delta, note);
      }
    } else if (trend.recent) {
      const note = recentNote(trend.recent);
      for (const [key, title] of balances) add(`recent:${key}`, title, '近期已核实余额', trend.recent[key], null, null, note);
    }
    const note = month.coverage_note || '按本人已确认收支';
    for (const [key, title] of cashflow) {
      const current = month.cashflow[key], delta = month.cashflow_deltas[key];
      const prior = priorMonth ? priorMonth.cashflow[key] : previous(current, delta);
      add(`cashflow:${key}`, title, month.closed ? '收支合计' : '本月至今', current, prior, delta, note);
    }
    for (const entry of month.comparison) {
      const group = entry.kind === 'income' ? '收入分类' : '支出分类';
      add(`category:${entry.kind}:${entry.category}`, entry.category, group,
        entry.current_minor, entry.previous_minor, entry.delta_minor, note);
    }
  }
  return rows;
}
