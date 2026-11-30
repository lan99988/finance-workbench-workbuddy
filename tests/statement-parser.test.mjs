import assert from 'node:assert/strict';
import test from 'node:test';
import { parseStatement } from '../src/statement-parser.mjs';

const period = { period_start: '2026-11-01', period_end: '2026-11-30' };
const wechatHeader = '交易时间,交易类型,交易对方,商品,收/支,金额(元),支付方式,当前状态,交易单号,商户单号,备注';
const alipayHeader = '交易时间,交易分类,交易对方,商品说明,收/支,金额（元）,交易状态,交易订单号,商家订单号';
const at = '2026-11-03 08:09:10';
const utf8 = value => new TextEncoder().encode(value);
const wechat = (lines, options = {}) => parseStatement(utf8(lines.join('\r\n')), {
  platform: 'wechat', filename: '微信.csv', ...options,
});

test('WeChat CSV preserves original headers, multiline cells, physical rows and long IDs', async () => {
  const result = await wechat([
    '\uFEFF微信支付账单明细',
    '起始时间：[2026-11-01 00:00:00] 结束时间：[2026-11-30 23:59:59]',
    '共2笔记录',
    '----------------------微信支付账单明细列表--------------------',
    wechatHeader,
    `${at},商户消费,"金,店","第一行\r\n第二行 ""引号""",支出,￥1.09,零钱,支付成功,\t000123456789012345678,=\x220078\x22, 附注 `,
    '2026/11/04 8:10:00,二维码收款,甲,收款,收入,8,零钱,已收款,111,,',
    '----------------------微信支付账单明细列表结束--------------------',
  ]);
  assert.deepEqual(result.rows[0], {
    location: { filename: '微信.csv', sheet: null, row: 6 },
    raw: {
      headers: wechatHeader.split(','),
      cells: [at, '商户消费', '金,店', '第一行\r\n第二行 "引号"', '支出', '￥1.09', '零钱',
        '支付成功', '\t000123456789012345678', '="0078"', ' 附注 '],
    },
    occurred_at: '2026-11-03T08:09:10+08:00',
    amount_minor: 109,
    type: 'expense', direction: 'out', state: 'active',
    transaction_id: '000123456789012345678', refund_id: null, original_transaction_id: null,
    order_id: '0078', payment_reference: null, merchant: '金,店',
    description: '第一行\r\n第二行 "引号"', note: '附注', payment_method: '零钱',
  });
  assert.equal(result.rows[1].location.row, 8);
  assert.equal(result.rows[1].occurred_at, '2026-11-04T08:10:00+08:00');
  assert.equal(result.rows[1].type, 'income');
  assert.deepEqual(result.coverage, {
    declared_start: '2026-11-01', declared_end: '2026-11-30',
    observed_start: '2026-11-03', observed_end: '2026-11-04', complete: true,
  });
});

test('AliPay GB18030 supports export aliases and four-byte Chinese characters', async () => {
  const bytes = Buffer.from(
    '1qe4trGmvbvS17zHwrzD98+4DQrG8Mq8yNXG2qO6WzIwMjYtMTEtMDEgMDA6MDA6MDBdINbV1rnI1cbao7pbMjAyNi0xMS0zMCAyMzo1OTo1OV0NCrmyMbHKvMfCvA0KvbvS18qxvOQsvbvS17fWwOAsvbvS17bUt70syczGt8u1w/csytUv1qcsvfC27qOo1KqjqSy9u9LX17TMrCy9u9LXtqm1pbrFDQoyMDI2LTExLTAzIDEyOjEwOjA5LLLN0vvDwMqzLJU0sjXSsLzSLM7nss0s1qez9iwxMi4zNCy9u9LXs8m5piwyMDI2MTEwMzAwMDAwMDAwMDAwMDAxMjMNCg==',
    'base64',
  );
  const { rows, coverage } = await parseStatement(bytes, { platform: 'alipay', filename: '支付宝.csv', ...period });
  assert.equal(rows[0].merchant, '𠮷野家');
  assert.equal(rows[0].description, '午餐');
  assert.equal(rows[0].amount_minor, 1234);
  assert.equal(rows[0].transaction_id, '202611030000000000000123');
  assert.equal(rows[0].type, 'expense');
  assert.equal(coverage.complete, true);
});

test('statuses and explicit transaction kinds control direction and review', async () => {
  const details = [
    ['商户消费', '支出', '支付失败', '手机'],
    ['转账', '收入', '已撤销', ''],
    ['转账', '支出', '对方已收钱', ''],
    ['零钱提现', '不计收支', '提现成功', ''],
    ['理财申购', '不计收支', '交易成功', ''],
    ['理财赎回', '不计收支', '交易成功', ''],
    ['信用卡还款', '不计收支', '还款成功', ''],
    ['其他', '不计收支', '交易成功', '商品包含退款、申购'],
    ['商户消费', '支出', '等待付款', ''],
    ['退款', '支出', '退款成功', ''],
    ['商户消费', '支出', '已全额退款', ''],
  ];
  const { rows } = await wechat([
    wechatHeader,
    ...details.map(([type, direction, status, item], index) =>
      `${at},${type},,${item},${direction},${index === 9 ? '-2.00' : '2.00'},,${status},${index},,`),
  ]);
  assert.deepEqual(rows.map(row => [row.type, row.direction, row.state]), [
    ['expense', 'out', 'inactive'], ['transfer', 'in', 'inactive'],
    ['transfer', 'out', 'active'], ['transfer', 'out', 'active'],
    ['buy', 'out', 'active'], ['sell', 'in', 'active'], ['liability_payment', 'out', 'active'],
    [null, null, 'review'], ['expense', 'out', 'review'], ['refund', null, 'review'],
    ['expense', 'out', 'active'],
  ]);
  assert.ok(rows[7].review);
  assert.ok(rows[8].review);
  assert.ok(rows[9].review);
});

test('refund rows keep separate refund, original transaction, merchant order and payment references', async () => {
  const value = [
    alipayHeader + ',退款单号,原交易订单号,支付流水号,收/付款方式',
    `${at},退款,商户,售后,不计收支,1.20,退款成功,T1,M1,R1,T0,P1,余额`,
  ].join('\n');
  const { rows: [row] } = await parseStatement(utf8(value).buffer, { platform: 'alipay', filename: '退货.CSV' });
  assert.deepEqual([
    row.type, row.direction, row.state, row.transaction_id, row.order_id, row.refund_id,
    row.original_transaction_id, row.payment_reference, row.payment_method,
  ], ['refund', 'in', 'active', 'T1', 'M1', 'R1', 'T0', 'P1', '余额']);
});

test('legacy Alipay headers resolve trade creation time and optional fields', async () => {
  const value = [
    '交易号,商户订单号,交易创建时间,付款时间,交易对方,商品名称,金额（元）,收/支,交易状态',
    'A1,M1,2026-11-03 08:00:00,2026-11-03 08:05:00,商户,商品,10.20,支出,交易关闭',
    '--------------------支付宝交易记录明细列表结束--------------------',
  ].join('\n');
  const { rows: [row] } = await parseStatement(utf8(value), { platform: 'alipay', filename: '历史.csv' });
  assert.equal(row.occurred_at, '2026-11-03T08:00:00+08:00');
  assert.equal(row.transaction_id, 'A1');
  assert.equal(row.order_id, 'M1');
  assert.equal(row.state, 'inactive');
});

test('coverage uses China calendar days, detects conflict, short exports and filtered statements', async () => {
  const data = '2026-10-31T16:30:00Z,商户消费,甲,商品,支出,1.00,零钱,支付成功,T1,,';
  const result = await wechat([wechatHeader, data], period);
  assert.equal(result.rows[0].occurred_at, '2026-11-01T00:30:00+08:00');
  assert.deepEqual(result.coverage, {
    declared_start: '2026-11-01', declared_end: '2026-11-30',
    observed_start: '2026-11-01', observed_end: '2026-11-01', complete: true,
  });
  const cases = [
    { lines: ['起始日期：2026-11-01 结束日期：2026-11-02', wechatHeader, data], options: period },
    { lines: ['共2笔记录', wechatHeader, data], options: period },
    { lines: ['交易类型：支出', wechatHeader, data], options: period },
    { lines: ['起始时间：[2026-11-01 12:00:00] 结束时间：[2026-11-30 23:59:59]', wechatHeader, data], options: period },
    { lines: [wechatHeader, data], options: { ...period, period_start: '2026-11-02' } },
    { lines: [wechatHeader, data], options: {} },
    { lines: [wechatHeader], options: period },
  ];
  for (const { lines, options } of cases) {
    assert.equal((await wechat(lines, options)).coverage.complete, false, lines.join(' / '));
  }
  assert.deepEqual((await wechat(['共0笔记录', wechatHeader], period)).coverage, {
    declared_start: '2026-11-01', declared_end: '2026-11-30',
    observed_start: null, observed_end: null, complete: true,
  });
});

test('malformed required cells fail with source provenance and exact decimal amounts stay safe', async () => {
  const line = (time, amount) => `${time},商户消费,甲,,支出,${amount},零钱,支付成功,T1,,`;
  for (const time of ['2026-02-29 12:00:00', '2026-11-31 12:00:00', '2026-11-03 24:00:00',
    '2026-11-03 12:60:00', '2026-11-03', '2026-11-03T12:00:00+24:00']) {
    await assert.rejects(wechat([wechatHeader, line(time, '1')]), error => (
      error.code === 'invalid_statement_row' && error.location.row === 2 && error.raw.cells[0] === time
    ));
  }
  for (const amount of ['0', '1.001', '90071992547409.92', '1e2', '"12,34.00"', 'USD 1.00']) {
    await assert.rejects(wechat([wechatHeader, line(at, amount)]), error => (
      error.code === 'invalid_statement_row' && error.location.row === 2
    ));
  }
  const { rows } = await wechat([wechatHeader, line(at, '"￥90,071,992,547,409.91"')]);
  assert.equal(rows[0].amount_minor, Number.MAX_SAFE_INTEGER);
});

test('invalid file, header, period and CSV quoting fail rather than reporting empty coverage', async () => {
  await assert.rejects(wechat(['不是账单']), /表头/);
  await assert.rejects(wechat([alipayHeader]), /表头/);
  await assert.rejects(wechat([wechatHeader], { ...period, period_start: '2026-11-31' }), /period_start/);
  await assert.rejects(wechat([wechatHeader], { ...period, period_start: '2026-12-01' }), /period/);
  await assert.rejects(wechat([wechatHeader, at + ',商户消费,"未闭合']), /CSV/);
  await assert.rejects(wechat([wechatHeader, at + ',商户消费,"已闭合"多余字符']), /CSV/);
  await assert.rejects(wechat([wechatHeader], { filename: '账单.xls' }), /CSV.*XLSX/i);
  await assert.rejects(wechat([wechatHeader], { platform: 'other' }), /platform/);
});

function xmlCell(column, row, value) {
  const ref = String.fromCharCode(65 + column) + row;
  if (typeof value === 'object') return `<c r="${ref}" t="${value.type}"><v>${value.value}</v></c>`;
  const escaped = value.replaceAll('&', '&amp;').replaceAll('<', '&lt;');
  return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${escaped}</t></is></c>`;
}

async function xlsx(sheets, date1904) {
  const { zipSync } = await import('fflate');
  const NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const PKG = 'http://schemas.openxmlformats.org/package/2006/relationships';
  const TYPES = 'http://schemas.openxmlformats.org/package/2006/content-types';
  const files = {
    '[Content_Types].xml': `<Types xmlns="${TYPES}">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="xml" ContentType="application/xml"/>
      <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
      <Override PartName="/xl/strings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>
      ${sheets.map((_, i) => `<Override PartName="/xl/worksheets/tab${i}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}
    </Types>`,
    '_rels/.rels': `<Relationships xmlns="${PKG}"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    'xl/workbook.xml': `<workbook xmlns="${NS}" xmlns:r="${REL}">
      <workbookPr date1904="${date1904 ? 1 : 0}"/>
      <sheets>${sheets.map(([name], i) => `<sheet name="${name}" sheetId="${i + 1}" r:id="s${i}"/>`).join('')}</sheets>
    </workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships xmlns="${PKG}">
      <Relationship Id="strings" Type="${REL}/sharedStrings" Target="strings.xml"/>
      ${sheets.map((_, i) => `<Relationship Id="s${i}" Type="${REL}/worksheet" Target="/xl/worksheets/tab${i}.xml"/>`).join('')}
    </Relationships>`,
    'xl/strings.xml': `<sst xmlns="${NS}"><si><r><t>0001</t></r><r><t>234567890123456789</t></r></si></sst>`,
  };
  for (const [i, [, rows]] of sheets.entries()) {
    files[`xl/worksheets/tab${i}.xml`] = `<worksheet xmlns="${NS}"><sheetData>
      ${rows.map(([row, cells]) => `<row r="${row}">${cells.map((cell, column) =>
        xmlCell(column, row, cell)).join('')}</row>`).join('')}
    </sheetData></worksheet>`;
  }
  return zipSync(Object.fromEntries(Object.entries(files).map(([name, contents]) => [name, utf8(contents)])));
}

test('XLSX locates bill sheets, retains physical rows, Excel dates and exact text IDs', async () => {
  const serial = (Date.UTC(2026, 10, 3, 6) - Date.UTC(1904, 0, 1)) / 86400000;
  const bytes = await xlsx([
    ['说明', [[1, ['导出说明']]]],
    ['账单', [
      [2, wechatHeader.split(',')],
      [5, [{ type: 'n', value: serial }, '商户消费', '甲&乙', '', '支出', { type: 'n', value: '12.30' },
        '零钱', '支付成功', { type: 's', value: '0' }, { type: 'n', value: '1.234567890123456E+17' }]],
      [7, [at, '商户消费', '乙', '', '支出', '1', '零钱', '支付成功', '000999999999999999999']],
    ]],
  ], true);
  const padded = new Uint8Array(bytes.length + 4);
  padded.set(bytes, 2);
  const { rows } = await parseStatement(padded.subarray(2, -2), {
    platform: 'wechat', filename: '微信.XLSX', ...period,
  });
  assert.deepEqual(rows[0].location, { filename: '微信.XLSX', sheet: '账单', row: 5 });
  assert.equal(rows[0].raw.cells[0], String(serial));
  assert.equal(rows[0].raw.cells[5], '12.30');
  assert.equal(rows[0].raw.cells[9], '1.234567890123456E+17');
  assert.equal(rows[0].merchant, '甲&乙');
  assert.equal(rows[0].occurred_at, '2026-11-03T06:00:00+08:00');
  assert.equal(rows[0].amount_minor, 1230);
  assert.equal(rows[0].transaction_id, '0001234567890123456789');
  assert.equal(rows[0].order_id, null);
  assert.equal(rows[0].state, 'review');
  assert.equal(rows[1].location.row, 7);
  assert.equal(rows[1].transaction_id, '000999999999999999999');
  assert.equal(rows[1].state, 'active');
});

test('XLSX verifies the workbook and rejects Excel’s fictitious 1900 leap day', async () => {
  await assert.rejects(wechat(['无效表格'], { filename: '微信.xlsx' }), /XLSX/);
  const bytes = await xlsx([['账单', [[1, wechatHeader.split(',')], [
    2, [{ type: 'n', value: '60.5' }, '商户消费', '', '', '支出', '1'],
  ]]]], false);
  await assert.rejects(parseStatement(bytes, { platform: 'wechat', filename: '微信.xlsx' }),
    error => error.code === 'invalid_statement_row' && error.location.row === 2);
});

test('aliased headers preserve transactions whose first cell resembles a note', async () => {
  const rows = [
    ['商户名称', '交易摘要', '实际金额（元）', '资金方向', '记账时间', '业务类型', '摘要', '摘要'],
    ['说明：合成测试店', '商品', '+0.12', '收入', '2024年2月29日 01:02:03.999', '收款', '甲', '乙'],
  ];
  const { rows: [row] } = await wechat(rows.map(row => row.join(',')));
  assert.equal(row.merchant, '说明：合成测试店');
  assert.equal(row.occurred_at, '2024-02-29T01:02:03+08:00');
  assert.equal(row.amount_minor, 12);
  assert.equal(row.state, 'active');
  assert.deepEqual(row.raw, { headers: rows[0], cells: rows[1] });
});

test('exported filter conditions and midnight-exclusive bounds affect coverage', async () => {
  const header = '起始时间：[2026-11-01 00:00:00] 结束时间：[2026-11-30 23:59:59]';
  const row = at + ',商户消费,甲,,支出,1,零钱,支付成功,T1,,';
  assert.equal((await wechat(['导出交易类型：仅支出', header, wechatHeader, row])).coverage.complete, false);
  assert.equal((await wechat(['导出交易类型：全部', header, wechatHeader, row])).coverage.complete, true);
  assert.equal((await wechat([header.replace('23:59:59', '00:00:00'), wechatHeader, row])).coverage.complete, false);
});

test('conflicting identifier aliases leave both values available for review', async () => {
  const header = wechatHeader + ',交易流水号';
  const [different, identical] = (await wechat([
    header,
    at + ',商户消费,甲,,支出,1,零钱,支付成功,0001,,,0002',
    at + ',商户消费,乙,,支出,1,零钱,支付成功,0003,,,0003',
  ])).rows;
  assert.equal(different.state, 'review');
  assert.equal(different.transaction_id, null);
  assert.equal(different.raw.cells[8], '0001');
  assert.equal(different.raw.cells[11], '0002');
  assert.equal(identical.state, 'active');
  assert.equal(identical.transaction_id, '0003');
});

test('import mode preserves malformed source rows beside clear records',async()=>{
 const csv='交易时间,交易类型,交易对方,商品,收/支,金额(元),支付方式,当前状态,交易单号,商户单号\n'+
  '2026-11-05 08:00:00,商户消费,商家,商品,支出,12.00,零钱,支付成功,wx-1,mo-1\n'+
  '日期模糊,商户消费,商家,商品,支出,1_2,零钱,支付成功,wx-2,mo-2';
 const result=await parseStatement(Buffer.from(csv),{platform:'wechat',filename:'synthetic.csv',retain_invalid_rows:true});
 assert.equal(result.rows[0].state,'active');
 assert.equal(result.rows[1].state,'review');
 assert.equal(result.rows[1].location.row,3);
 assert.ok(result.rows[1].raw.cells.includes('日期模糊'));
 assert.equal(result.coverage.complete,false);
});
