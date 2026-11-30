import test from 'node:test';
import assert from 'node:assert/strict';
import {DISPLAY_TABLE_SCHEMAS} from '../src/display-schema.mjs';
import {syncDisplayProjection} from '../src/display-sync.mjs';
import {nativeMonthlyComparisonRows, MONTHLY_TREND_SERIES} from '../src/monthly-trend-display.mjs';

const unknownBalance = {total_minor:null, products_minor:null, deposits_minor:null};
const noCashDelta = {income_minor:null, expense_minor:null, refund_minor:null, net_expense_minor:null};
const october = {
  month:'2026-10', closed:true, balances:unknownBalance, balance_deltas:unknownBalance,
  coverage:{known_accounts:0, account_count:2, missing_accounts:['储蓄卡','证券']},
  cashflow:{income_minor:45800, expense_minor:31004, refund_minor:0, net_expense_minor:31004},
  cashflow_deltas:{...noCashDelta, expense_minor:-2185},
  coverage_note:'按已确认小计比较，资料覆盖未核实',
  comparison:[{kind:'expense',category:'餐饮',current_minor:8903,previous_minor:11088,delta_minor:-2185}],
};
const november = {
  month:'2026-11', closed:false, balances:unknownBalance, balance_deltas:unknownBalance,
  cashflow:{income_minor:0, expense_minor:4800, refund_minor:0, net_expense_minor:4800},
  cashflow_deltas:noCashDelta, comparison:[], coverage_note:'本月至今',
};
const recent = {
  first_date:'2026-11-18',last_date:'2026-11-28', known_accounts:2, account_count:2,
  total_minor:123456,products_minor:47000,deposits_minor:76456,
};

test('native comparison keeps month-end gaps, current references and signed category deltas apart', () => {
  const rows = nativeMonthlyComparisonRows({months:[october, november], recent});
  const fields = key => rows.find(row => row.record_key === `month-compare:${key}`).fields;
  assert.equal(rows.length, 15);
  assert.ok(rows.every(row => row.table === 'activities' && row.fields.状态 === '月度对比' && row.fields.纳入统计 === '否'));
  assert.equal(new Set(rows.map(row => row.record_key)).size, rows.length);
  assert.equal(fields('2026-10:balance:total_minor')['本期（元）'], undefined);
  assert.match(fields('2026-10:balance:total_minor').对比说明, /0\/2.*储蓄卡/);
  assert.equal(fields('2026-11:recent:total_minor')['本期（元）'], 1234.56);
  assert.equal(fields('2026-11:recent:total_minor')['上月（元）'], undefined);
  assert.match(fields('2026-11:recent:total_minor').对比说明, /2026-11-18 至 2026-11-28/);
  assert.equal(fields('2026-10:cashflow:refund_minor')['本期（元）'], 0);
  assert.equal(fields('2026-10:cashflow:expense_minor')['上月（元）'], 331.89);
  assert.equal(fields('2026-10:category:expense:餐饮')['变化（元）'], -21.85);
  assert.equal(fields('2026-11:cashflow:expense_minor')['上月（元）'], 310.04);
  assert.equal(fields('2026-11:cashflow:expense_minor')['变化（元）'], undefined);
  const monthFields = DISPLAY_TABLE_SCHEMAS.find(table => table.key === 'months').fields;
  assert.ok(MONTHLY_TREND_SERIES.every(({field_name}) => monthFields.some(field =>
    field.field_name === field_name && field.type === 'number')));
});

test('native sync clears a previously published balance when its month-end evidence becomes unavailable', async () => {
  const record_key = 'month-compare:2026-10:balance:total_minor';
  const row = nativeMonthlyComparisonRows({months:[october]}).find(row => row.record_key === record_key);
  const writes = [];
  const result = await syncDisplayProjection({
    owner_id:'me', request_id:'native-corrected-balance', rows:[row], includeCategoryRollups:true,
    adapter:{
      listRecords:async table => table === 'activities' ? [{record_id:'rec1',fields:{
        ...row.fields, '本期（元）':42, 正文:JSON.stringify({owner_id:'me',projection:true}),
      }}] : [],
      batchDisplayRecords:async (...args) => writes.push(args),
    },
  });
  assert.equal(result.status, 'completed');
  assert.equal(writes.length, 1);
  assert.equal(writes[0][1], 'update');
  assert.equal(writes[0][2][0].fields['本期（元）'], null);
});
