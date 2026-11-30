const balances = (total_minor, products_minor, deposits_minor) => ({total_minor, products_minor, deposits_minor});
const cashflow = (income_minor, expense_minor, refund_minor, net_expense_minor) =>
  ({income_minor, expense_minor, refund_minor, net_expense_minor});

function closedMonth(month, as_of, values, details = {}) {
  return {
    month, as_of, closed: true, chart_segment: 'closed', balances: values,
    balance_deltas: balances(null, null, null),
    coverage: {known_accounts: 3, account_count: 3, missing_accounts: [], scope_changed: false},
    cashflow: cashflow(null, null, null, null), cashflow_deltas: cashflow(null, null, null, null),
    coverage_note: null, comparison: [], ...details
  };
}

export const monthlyTrend = {
  as_of: '2026-11-18',
  recent: {
    first_date: '2026-11-05', last_date: '2026-11-18',
    ...balances(247000, 50000, 197000),
    known_accounts: 2, account_count: 3, missing_accounts: ['备用账户']
  },
  months: [
    closedMonth('2026-11', '2026-11-18', balances(null, null, null), {
      closed: false, chart_segment: null,
      coverage: {known_accounts: 0, account_count: 3, missing_accounts: ['日用账户', '金融产品账户', '备用账户'], scope_changed: false},
      cashflow: cashflow(9000, null, null, null),
      coverage_note: '本月账单仍在归集。',
      comparison: [
        {kind: 'income', category: '工资', current_minor: 9000, previous_minor: null, delta_minor: null, record_keys: ['salary']}
      ]
    }),
    closedMonth('2026-10', '2026-10-31', balances(152000, 0, 152000), {
      chart_segment: 'changed-scope',
      balance_deltas: balances(null, null, 17000),
      coverage: {known_accounts: 2, account_count: 3, missing_accounts: ['备用账户'], scope_changed: true},
      cashflow: cashflow(0, 3000, 180, 2820), cashflow_deltas: cashflow(null, 500, 180, 320),
      coverage_note: '部分账单尚待补齐。',
      comparison: [
        {kind: 'income', category: '利息', current_minor: 0, previous_minor: null, delta_minor: null, record_keys: []},
        {kind: 'expense', category: '餐饮', current_minor: 3000, previous_minor: 2500, delta_minor: 500,
          record_keys: ['meal', 'activity:food-summary', 'previous-month-meal']},
        {kind: 'expense', category: '订阅', current_minor: null, previous_minor: 500, delta_minor: null,
          record_keys: ['prior-subscription']}
      ]
    }),
    closedMonth('2026-09', '2026-09-30', balances(null, null, 135000), {
      cashflow: cashflow(null, 2500, 0, 2500)
    }),
    closedMonth('2026-08', '2026-08-31', balances(160000, null, 150000)),
    closedMonth('2026-07', '2026-07-31', balances(120000, null, 120000), {
      balance_deltas: balances(20000, null, 20000)
    })
  ]
};

export const trendBills = [
  {key: 'activity:meal', record_key: 'meal', title: '分类拆分午餐', category: '未分类', kind: 'expense',
    date: '2026-10-19', amount_minor: 1700},
  {key: 'activity:food-summary', title: '餐饮期间汇总', category: '餐饮', kind: 'expense',
    end: '2026-10-31', amount_minor: 1300},
  {key: 'activity:other', record_key: 'other', title: '同分类未命中账单', category: '餐饮', kind: 'expense',
    date: '2026-10-20', amount_minor: 2500}
];
