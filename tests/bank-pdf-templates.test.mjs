import assert from 'node:assert/strict';
import test from 'node:test';
import { bankPdfTemplates, extractBankPdfRows } from '../src/bank-pdf-templates.mjs';

const abc = ['交易⽇期', '交易时间', '交易摘要', '交易⾦额', '本次余额', '对⼿信息', '⽇ 志 号', '交易渠道', '交易附⾔'];
const bocCredit = ['交易日', '银行记账日', '卡号后四位', '交易描述', '存入', '支出'];
const bocDebit = ['记账日期', '记账时间', '币别', '金额', '余额', '交易名称', '渠道', '网点名称', '附言', '对方账户名', '对方卡号/账号', '对方开户行'];
const bocom = ['序号', '交易日期', '交易时间', '交易类型', '借贷', '交易金额', '余额', '对方账号', '对方户名', '交易地点', '摘要'];
const cmbCredit = ['交易日', '记账日', '交易摘要', '人民币金额', '卡号末四位', '交易地金额'];
const cmbDebit = ['记账日期', '货币', '交易金额', '联机余额', '交易摘要', '对手信息', '客户摘要'];
const x = col => 25 + col * 62;

function item(str, left, y, width = [...str].length * 3.6) {
  return { str, dir: 'ltr', transform: [8, 0, 0, 8, left, y], width, height: 8, fontName: 'fixture', hasEOL: false };
}

function line(values, y) {
  return values.flatMap((value, col) => value == null ? [] : [item(value, x(col), y)]);
}

const unsupported = error => error.code === 'bank_statement_template_unsupported' &&
  typeof error.safeMessage === 'string' && error.safeMessage.length > 0;

test('exports the six template IDs and rejects unknown, mismatched and mixed layouts', () => {
  assert.deepEqual(bankPdfTemplates, ['abc_debit', 'boc_credit', 'boc_debit', 'bocom_debit', 'cmb_credit', 'cmb_debit']);
  for (const pages of [
    [],
    [[{ type: 'beginMarkedContent' }, item('未知账单', 25, 800)]],
    [[item('招商银行信用卡对账单', 25, 800)]],
    [line(['交易日期', '交易金额', '摘要'], 750)],
    [line(abc, 750), line(cmbCredit, 750)],
  ]) {
    assert.throws(() => extractBankPdfRows(pages), unsupported);
  }
  assert.throws(() => extractBankPdfRows([line(abc, 750)], 'cmb_debit'), unsupported);
  assert.throws(() => extractBankPdfRows([line(abc, 750)], 'other'), unsupported);
});

test('ABC keeps PDF glyphs and signed text, recognizes split labels, and skips dated totals', () => {
  const values = ['20261102', '08:09:10', '测试消费', '−1,234.56', '200.00', ' 对手 ', '00012', '手机', '备注'];
  const header = line(abc, 710).filter(value => value.str !== '本次余额');
  const result = extractBankPdfRows([[
    item('中国农业银行交易明细', x(0), 800),
    item('交易区间：', x(0), 780), item('2026/11/01 ～ 2026/11/30', x(1), 780),
    item('卡号：', x(0), 760), item('6000 **** 0007', x(1), 760),
    { type: 'beginMarkedContent' }, ...header,
    item('本次', x(4), 710), item('余额', x(4) + 8, 710),
    ...line(values, 680), { type: 'endMarkedContent' },
    ...line(['20261103', '08:09:11', '测试收入', '+3.00', '203.00'], 650),
    ...line(['20261130', null, '本页合计', '1,237.56', '203.00'], 620),
    ...line(['20261130', null, '账单汇总', '1,237.56', '203.00'], 590),
  ]]);
  assert.equal(result.template, 'abc_debit');
  assert.deepEqual([result.period_start, result.period_end, result.account_tail], ['2026-11-01', '2026-11-30', '0007']);
  assert.equal(result.rows.length, 2);
  assert.deepEqual(result.rows[0], {
    cells: Object.fromEntries(abc.map((name, i) => [name, values[i]])),
    location: { page: 1, row: 1 }, account_tail: '0007',
  });
  assert.equal(result.rows[1].cells['交易⾦额'], '+3.00');
  assert.equal(result.rows[1].cells['交易附⾔'], '');
});

test('BOC debit uses centered columns, preserves wrapped text, and reuses first-page headers', () => {
  const result = extractBankPdfRows([[
    item('中国银行交易流水明细单', x(0), 800),
    item('借记卡号：****0031', x(0), 770),
    item('起始日期：2026年11月1日', x(0), 750), item('截止日期：20261130', x(4), 750),
    ...line(bocDebit, 720),
    item('2026-11-02', x(0) - 4, 690), item('2026-11-03', x(0) - 4, 650),
    item('08:00:00', x(1) - 4, 690), item('08:00:01', x(1) - 4, 650),
    item('人民币', x(2) - 1, 690), item('CNY', x(2) + 2, 650),
    item('-1.20', x(3) - 4, 690), item('3.00', x(3) - 1, 650),
    item('600.00', x(4) - 4, 690), item('603.00', x(4) - 4, 650),
    item('测试消费', x(5), 690), item('测试收入', x(5), 650),
    item('原始附言', x(8), 690),
    item('Synthetic', x(9) - 3, 690), item('Shop', x(9), 682),
    item('****0080', x(10), 690),
    item('合成支行', x(11), 690),
  ], line(['2026-11-04', '08:00:02', '港币', '-2.00', '42.00', '测试'], 750)]);
  assert.equal(result.template, 'boc_debit');
  assert.deepEqual([result.period_start, result.period_end, result.account_tail], ['2026-11-01', '2026-11-30', '0031']);
  assert.deepEqual(result.rows.map(value => [value.location, value.account_tail, value.currency, value.issue]), [
    [{ page: 1, row: 1 }, '0031', 'CNY', undefined],
    [{ page: 1, row: 2 }, '0031', 'CNY', undefined],
    [{ page: 2, row: 1 }, '0031', 'HKD', undefined],
  ]);
  assert.equal(result.rows[0].cells['对方账户名'], 'Synthetic\nShop');
  assert.equal(result.rows[0].cells['附言'], '原始附言');
  assert.equal(result.rows[0].cells['对方卡号/账号'], '****0080');
  assert.equal(result.rows[0].cells['对方开户行'], '合成支行');
  assert.equal(result.rows[0].cells['金额'], '-1.20');
  assert.deepEqual(Object.keys(result.rows[0].cells), bocDebit);
});

test('BOC debit keeps the following columns when an optional heading is absent', () => {
  const headers = bocDebit.map(value => value === '附言' ? null : value);
  const result = extractBankPdfRows([[
    ...line(headers, 750),
    ...line(['2026-11-03', null, '人民币', '-3.00', '603.00', '测试', null, null, null, '甲', '0000080', '支行'], 710),
  ]]);
  const [{ cells, issue }] = result.rows;
  assert.deepEqual([cells['附言'], cells['对方账户名'], cells['对方卡号/账号'], cells['对方开户行'], issue],
    [undefined, '甲', '0000080', '支行', undefined]);
  assert.equal(result.account_tail, undefined);
});

test('BOC credit bounds detail sections, carries currency, and stops at points and totals', () => {
  const result = extractBankPdfRows([[
    item('中国银行信用卡账单 2026年1月', x(0), 800),
    ...line(['12/31', '01/02', '9999', '账单总览', '', '18.00'], 690),
  ], [
    item('人民币账户交易明细', x(0), 780),
    ...line(bocCredit, 750),
    ...line(['12/31', '01/02', '0007', '测试入账', '18.00', '—'], 720),
    ...line(['01/02', '01/02', null, '总计', '18.00', '0.00'], 700),
    item('美元账户交易明细', x(0), 680),
    ...line(bocCredit, 660),
    ...line(['2026-01-03', '2026-01-04', '0031', '测试消费', '', '2.50'], 630),
  ], [
    ...line(['01/05', '01/06', '0031', '测试消费', '', '1.00'], 750),
    item('外币交易明细', x(0), 700),
    ...line(['01/06', '01/07', '0031', '测试消费', '', '3.00'], 660),
    item('积分奖励计划', x(0), 625),
    ...line(['01/07', '01/08', '9942', '积分', '200.00', '0.00'], 600),
  ]]);
  assert.equal(result.template, 'boc_credit');
  assert.deepEqual(result.rows.map(value => [value.location, value.cells['交易日'], value.account_tail, value.currency]), [
    [{ page: 2, row: 1 }, '12/31', '0007', 'CNY'],
    [{ page: 2, row: 2 }, '2026-01-03', '0031', 'USD'],
    [{ page: 3, row: 1 }, '01/05', '0031', 'USD'],
    [{ page: 3, row: 2 }, '01/06', '0031', undefined],
  ]);
  assert.equal(result.period_start, undefined);
  assert.equal(result.account_tail, undefined);
  assert.ok(result.warnings.includes('multiple_accounts'));
  assert.ok(result.warnings.includes('unknown_section_currency'));
});

test('BOC credit supports a one-page statement and keeps indeterminate amounts', () => {
  const result = extractBankPdfRows([[
    ...line(bocCredit, 750),
    ...line(['01/02', '01/03', '0007', '测试摘要', '5.101.00', ''], 720),
    ...line(['01/03', '01/03', '0007', '已为您减免本年度年费', '0.00', '—'], 690),
  ]], 'boc_credit');
  assert.equal(result.account_tail, '0007');
  assert.equal(result.rows[0].cells['存入'], '5.101.00');
  assert.equal(result.rows[0].issue, 'ambiguous_amount');
  assert.equal(result.rows[1].issue, undefined);
});

test('BOC credit keeps continued rows above the next currency section and excludes split totals', () => {
  const result = extractBankPdfRows([[
    item('人民币交易明细', x(0), 790), ...line(bocCredit, 750),
    ...line(['01/02', '01/03', '0007', '首笔', '5.10'], 710),
  ], [
    item('第2页', x(8), 800),
    ...line(['01/03', '01/04', '0007', '续页', '1.00'], 760),
    ...line(['01/04', '01/04', null, null, '1.00'], 735),
    item('本期消费合', x(3), 735), item('计', x(3) + 18, 735),
    item('美元账户交易明细', x(0), 690), ...line(bocCredit, 670),
    ...line(['01/04', '01/05', '0007', '美元消费', '', '1.00'], 640),
  ]]);
  assert.deepEqual(result.rows.map(({ location, currency, cells }) => [location, currency, cells['交易描述']]), [
    [{ page: 1, row: 1 }, 'CNY', '首笔'],
    [{ page: 2, row: 1 }, 'CNY', '续页'],
    [{ page: 2, row: 2 }, 'USD', '美元消费'],
  ]);
});

test('BOCOM groups unsorted cells under serials and stops at a split printing footer', () => {
  const row = ['007', '2026-11-01', '09:07:00', '测试转账', '贷', '10.00', '110.00', '0000042', '合成对手', null, '记录'];
  const items = line(row, 700);
  const result = extractBankPdfRows([[
    item('1', x(0), 790),
    ...line(bocom, 740),
    items[0], ...items.slice(1).reverse().map(value => {
      value.transform[4] -= 3;
      return value;
    }),
    item('打印', x(0), 680), item('完毕', x(0) + 8, 680),
    ...line(['008', '2026-11-30', '00:00:00', '分页汇总', '贷', '10.00', '110.00'], 660),
  ], [
    ...line(bocom, 740),
    ...line(['009', '2026-11-02', '08:07:00', '测试转账', '借', '1.01', '108.99'], 700),
  ]]);
  assert.equal(result.template, 'bocom_debit');
  assert.equal(result.account_tail, undefined);
  assert.deepEqual(result.rows.map(value => [value.location, value.issue]), [
    [{ page: 1, row: 1 }, undefined], [{ page: 2, row: 1 }, undefined],
  ]);
  assert.deepEqual(result.rows[0].cells, Object.fromEntries(bocom.map((name, i) => [name, row[i] ?? ''])));
});

test('CMB credit reuses layout on continuation pages and preserves month/day and optional tail', () => {
  const result = extractBankPdfRows([[
    item('招商银行信用卡对账单', x(0), 790),
    item('账单周期：2025-12-05至2026-01-04', x(0), 770),
    ...line(cmbCredit, 740),
    ...line(['12/31', '01/02', '测试消费', '12.34', '0042', 'USD 1.70'], 710),
  ], [
    ...line(['01/02', '01/03', '另一笔', '1.00', null, '1.00'], 720),
    ...line(['01/03', '01/04', '合计商店', '2.00', '0042'], 690),
    ...line(['01/04', '01/04', '交易金额合计：', '15.34'], 660),
  ]]);
  assert.equal(result.template, 'cmb_credit');
  assert.deepEqual([result.period_start, result.period_end, result.account_tail], ['2025-12-05', '2026-01-04', undefined]);
  assert.deepEqual(result.rows.map(value => [value.location, value.account_tail, value.currency, value.issue]), [
    [{ page: 1, row: 1 }, '0042', 'CNY', undefined],
    [{ page: 2, row: 1 }, undefined, 'CNY', undefined],
    [{ page: 2, row: 2 }, '0042', 'CNY', undefined],
  ]);
  assert.equal(result.rows[0].cells['交易地金额'], 'USD 1.70');
  assert.equal(result.rows[0].cells['交易日'], '12/31');
});

test('CMB debit honors optional and shifted headers, and keeps original ambiguous amounts', () => {
  const result = extractBankPdfRows([[
    ...line(cmbDebit, 780),
    ...line(['2026-11-02', '人民币', '-1.00', '20.00', '测试'], 740),
  ], [
    ...line(['记账日期', '交易金额', '联机余额', '客户摘要'], 780),
    ...line(['2026-11-03', '1.00 2.00', '19.00', '测试'], 740),
    ...line(['2026-11-04', null, '18.00', '测试'], 710),
    item('−', x(1), 710), item('1.00', x(1) + 4, 710),
    ...line(['2026-11-05', '1.00', '17.00', '多行'], 680),
    item('说明', x(3), 670),
  ]]);
  assert.equal(result.template, 'cmb_debit');
  assert.deepEqual(result.rows.map(value => value.issue), [undefined, 'ambiguous_amount', undefined, undefined]);
  assert.deepEqual(result.rows[1].cells, {
    记账日期: '2026-11-03', 交易金额: '1.00 2.00', 联机余额: '19.00', 客户摘要: '测试',
  });
  assert.equal(result.rows[2].cells['交易金额'], '−1.00');
  assert.equal(result.rows[3].cells['客户摘要'], '多行\n说明');
});

test('CMB credit reports a single official statement month when a period is absent', () => {
  const body = [...line(cmbCredit, 740), ...line(['12/31', '01/02', '测试', '12.34', '0042'], 710)];
  const title = (value, y) => item(value, x(0), y);
  const result = extractBankPdfRows([[
    title('招商银行信用卡对账单', 790), item('（２０２６年１月）', x(3), 790), ...body,
  ], [title('第2页 共2页', 790), ...line(['01/06', '01/06', '测试', '3.00', '0042'], 710)]]);
  assert.equal(result.statement_month, '2026-01');
  assert.equal(result.period_start, undefined);
  assert.equal(result.rows[0].cells['交易日'], '12/31');
  assert.equal(result.rows[1].location.page, 2);

  for (const lines of [
    [title('招商银行信用卡对账单（2026年1月5日）', 790)],
    [title('招商银行信用卡对账单', 790), title('仅供参考：2026年1月', 765)],
    [title('招商银行信用卡对账单（2026年1月）', 790),
      title('账单周期：2025-12-05至2026-01-04', 765)],
    [title('2026年1月招商银行信用卡对账单', 790), title('招商银行信用卡对账单（2026-02）', 765)],
  ]) {
    assert.equal(extractBankPdfRows([[...lines, ...body]]).statement_month, undefined);
  }
});

test('row location follows the visible table even when PDF paint order differs', () => {
  const result = extractBankPdfRows([[
    ...line(bocDebit, 780),
    ...line(['2026-11-03', '08:00:01', 'CNY', '3.00', '603.00', '测试'], 650),
    ...line(['2026-11-02', '08:00:00', 'CNY', '-1.20', '600.00', '测试'], 690),
  ]]);
  assert.deepEqual(result.rows.map(({ location, cells }) => [cells['记账日期'], location.row]), [
    ['2026-11-03', 2], ['2026-11-02', 1],
  ]);
});

test('a jammed column or an unreadable date retains its location for review', () => {
  const result = extractBankPdfRows([[
    ...line(cmbDebit, 780),
    ...line(['2026-11-02', '人民币'], 740), item('1.01 11.11', x(2), 740, 83), item('测试', x(4), 740),
    ...line(['日期缺字', '人民币', '2.00', '9.11', '测试'], 710),
    ...line(['2026-11-04', '人民币', '3.00', '6.11', '测试'], 680),
  ]]);
  assert.deepEqual(result.rows.map(value => [value.location, value.issue]), [
    [{ page: 1, row: 1 }, 'ambiguous_layout'],
    [{ page: 1, row: 2 }, 'invalid_date'],
    [{ page: 1, row: 3 }, undefined],
  ]);
  assert.equal(result.rows[0].cells['交易金额'], '1.01 11.11');
  assert.equal(result.rows[1].cells['记账日期'], '日期缺字');
});

test('distinct accounts with the same tail and inconsistent periods stay unresolved', () => {
  const row = line(['2026-11-03', '08:00:01', 'CNY', '3.00', '603.00', '测试'], 700);
  const result = extractBankPdfRows([
    [item('借记卡号：6000****0007', x(0), 820), item('查询区间：2026-11-01至2026-11-30', x(0), 800),
      ...line(bocDebit, 750), ...row],
    [item('借记卡号：9000****0007', x(0), 820), item('查询区间：2026-10-01至2026-11-30', x(0), 800),
      ...line(bocDebit, 750), ...row],
  ]);
  assert.equal(result.account_tail, undefined);
  assert.equal(result.period_start, undefined);
  assert.equal(result.period_end, undefined);
  assert.ok(result.rows.every(value => value.account_tail === undefined));
  assert.ok(result.warnings.includes('multiple_accounts'));
  assert.ok(result.warnings.includes('conflicting_period'));
});

test('two account identifiers in one label or card-tail cell prevent a single inferred account', () => {
  const result = extractBankPdfRows([[
    item('卡号：6000****0007 9000****0007', x(0), 810),
    ...line(cmbCredit, 750),
    ...line(['01/02', '01/03', '测试', '1.00', '0007'], 720),
  ]]);
  assert.equal(result.account_tail, undefined);
  assert.equal(result.rows[0].account_tail, '0007');
  assert.ok(result.warnings.includes('multiple_accounts'));

  const cell = extractBankPdfRows([[
    item('卡号：6000****0007', x(0), 810),
    ...line(cmbCredit, 750),
    ...line(['01/02', '01/03', '测试', '1.00', '0007 0042'], 720),
  ]]);
  assert.equal(cell.account_tail, undefined);
  assert.equal(cell.rows[0].account_tail, undefined);
  assert.equal(cell.rows[0].issue, 'ambiguous_layout');
  assert.equal(cell.rows[0].cells['卡号末四位'], '0007 0042');
  assert.ok(cell.warnings.includes('multiple_accounts'));
});
