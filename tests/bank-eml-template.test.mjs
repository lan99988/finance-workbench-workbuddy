import assert from 'node:assert/strict';
import test from 'node:test';
import { extractBankEmlRows } from '../src/bank-eml-template.mjs';
import { parseBankStatement } from '../src/bank-statement.mjs';

const headers = ['交易日期', '记账日期', '交易说明', '交易币种/金额', '入账币种/金额'];
const fromBank = '交通银行信用卡 <statement@creditcard.bankcomm.com>';
const subject = '交通银行信用卡2026年11月电子账单';
const purchase = ['2026/11/03', '2026/11/04', '咖啡 &amp; <span>面包</span>', 'USD 7.20', 'CNY 51.80'];
const repayment = ['2026/11/06', '2026/11/06', '自动还款', 'CNY -200.00', 'CNY -200.00'];
const row = (tag, cells) => '<tr>' + cells.map(value => '<' + tag + '>' + value + '</' + tag + '>').join('') + '</tr>';

function table(body, { id = 'table3', columns = headers } = {}) {
  return '<table id="' + id + '"><thead>' + row('th', columns) + '</thead><tbody>' + body + '</tbody></table>';
}

function eml(html, { from = fromBank, title = subject, replyTo, charset = 'UTF-8' } = {}) {
  const base64 = Buffer.from(html).toString('base64').match(/.{1,76}/g).join('\r\n');
  return new TextEncoder().encode([
    'From: ' + from,
    'Subject: =?UTF-8?B?' + Buffer.from(title).toString('base64') + '?=',
    ...(replyTo ? ['Reply-To: ' + replyTo] : []),
    'MIME-Version: 1.0',
    'Content-Type: multipart/alternative; boundary="synth-bocom"',
    '',
    '--synth-bocom',
    'Content-Type: text/plain; charset=UTF-8',
    '',
    'Synthetic billing email',
    '--synth-bocom',
    'Content-Type: text/html; charset=' + charset,
    'Content-Transfer-Encoding: base64',
    '',
    base64,
    '--synth-bocom--',
    '',
  ].join('\r\n'));
}

function unsupported(error) {
  assert.equal(error.code, 'bank_statement_template_unsupported');
  assert.equal(typeof error.safeMessage, 'string');
  assert.ok(error.safeMessage.length);
  return true;
}

test('extracts the BOCOM statement fields and records physical detail rows', async () => {
  const html = '<table><tr><td>信用卡卡号</td><td>**** 0012</td></tr></table>' +
    '<p>账单周期：2026年10月22日 至 2026年11月21日</p>' +
    table(row('td', purchase) + row('td', ['', '', '', '', '']) + row('td', repayment));
  const bytes = eml(html);
  const result = await extractBankEmlRows(bytes.buffer);
  assert.equal(result.template, 'bocom_credit');
  assert.equal(result.account_tail, '0012');
  assert.equal(result.period_start, '2026-10-22');
  assert.equal(result.period_end, '2026-11-21');
  assert.deepEqual(result.rows, [
    {
      cells: {
        交易日期: '2026/11/03',
        记账日期: '2026/11/04',
        交易说明: '咖啡 & 面包',
        '交易币种/金额': 'USD 7.20',
        '入账币种/金额': 'CNY 51.80',
      },
      location: { sheet: '邮件账单明细', row: 2 },
      account_tail: '0012',
      currency: 'CNY',
    },
    {
      cells: {
        交易日期: '2026/11/06',
        记账日期: '2026/11/06',
        交易说明: '自动还款',
        '交易币种/金额': 'CNY -200.00',
        '入账币种/金额': 'CNY -200.00',
      },
      location: { sheet: '邮件账单明细', row: 4 },
      account_tail: '0012',
      currency: 'CNY',
    },
  ]);
  const preview = await parseBankStatement(bytes, { filename:'statement.eml' });
  assert.equal(preview.coverage.source_format,'eml');
  assert.deepEqual(preview.rows.map(entry=>[entry.type,entry.direction,entry.amount_minor]),[
    ['expense','out',5180],['transfer','in',20000],
  ]);
});

test('tolerates an unknown encoding label and leaves inferred metadata absent', async () => {
  const bytes = eml(table(row('td', repayment)), { charset: 'unregistered-charset' });
  const prefix = Buffer.from('ignored prefix');
  const fenced = Buffer.concat([prefix, bytes, Buffer.from('ignored suffix')]);
  const result = await extractBankEmlRows(fenced.subarray(prefix.length, prefix.length + bytes.length), 'bocom_credit');
  assert.equal(result.rows[0].cells.交易说明, '自动还款');
  assert.equal(result.account_tail, undefined);
  assert.equal(result.period_start, undefined);
  assert.equal(result.period_end, undefined);
});

test('decodes GB18030 and preserves the credit marker in the booked amount', async () => {
  const marker = 'EVIDENCE';
  const html = table(row('td', [repayment[0], repayment[1], marker, 'USD 20.00', 'CNY 200.00 CR']));
  const [before, after] = html.replace(/[^\x00-\x7f]/gu, char => '&#' + char.codePointAt(0) + ';').split(marker);
  const body = Buffer.concat([Buffer.from(before), Buffer.from('d7d4b6afbbb9bfee', 'hex'), Buffer.from(after)]);
  const { rows: [record] } = await extractBankEmlRows(eml(body, { charset: 'GB18030' }));
  assert.equal(record.cells.交易说明, '自动还款');
  assert.equal(record.cells['入账币种/金额'], 'CNY 200.00 CR');
  assert.equal(record.currency, 'CNY');
});

test('leaves conflicting account tails and invalid dates for review', async () => {
  const html = '<p>信用卡卡号：****-****-****-0012</p><p>卡号后四位：0345</p>' +
    '<p>账单期间：2026-02-30 至 2026-03-29</p>' + table(row('td', purchase));
  const result = await extractBankEmlRows(eml(html));
  assert.equal(result.account_tail, undefined);
  assert.equal(result.rows[0].account_tail, undefined);
  assert.equal(result.period_start, undefined);
  assert.equal(result.period_end, undefined);
  assert.match(result.rows[0].issue, /多个信用卡尾号/);
  assert.equal(result.warnings.length, 2);
});

test('rejects a lookalike email even if the display name and reply address claim BOCOM', async () => {
  const bytes = eml(table(row('td', repayment)), {
    from: '交通银行信用卡 <statement@bankcomm.com.example.org>',
    replyTo: 'statement@creditcard.bankcomm.com',
  });
  await assert.rejects(extractBankEmlRows(bytes, 'bocom_credit'), unsupported);
});

test('requires the BOCOM statement subject', async () => {
  await assert.rejects(extractBankEmlRows(eml(table(row('td', repayment)), {
    title: '交通银行信用卡优惠活动',
  })), unsupported);
});

test('does not treat an inline attached message as the statement body', async () => {
  const attached = eml(table(row('td', purchase)));
  const outer = Buffer.from([
    'From: ' + fromBank,
    'Subject: ' + subject,
    'MIME-Version: 1.0',
    'Content-Type: multipart/mixed; boundary="synth-wrapper"',
    '',
    '--synth-wrapper',
    'Content-Type: text/html; charset=UTF-8',
    '',
    '<p>See attachment</p>',
    '--synth-wrapper',
    'Content-Type: message/rfc822',
    'Content-Disposition: inline',
    '',
    '',
  ].join('\r\n'));
  await assert.rejects(extractBankEmlRows(Buffer.concat([
    outer, attached, Buffer.from('\r\n--synth-wrapper--\r\n'),
  ])), unsupported);
});

test('requires the statement table ID and all five source headers in order', async () => {
  for (const html of [
    table(row('td', purchase), { id: 'unrelated' }),
    table(row('td', purchase), { columns: headers.slice(0, 4) }),
    table(row('td', purchase), { columns: [...headers, '说明'] }),
    table(row('td', purchase), { columns: [headers[1], headers[0], ...headers.slice(2)] }),
    '<table id="table3"><tbody>' + row('td', purchase) + '</tbody></table>',
  ]) {
    await assert.rejects(extractBankEmlRows(eml(html)), unsupported);
  }
});

test('rejects a statement with a heterogeneous detail table', async () => {
  const recognized = table(row('td', purchase));
  const foreign = table(row('td', repayment), { columns: ['日期', ...headers.slice(1)] });
  await assert.rejects(extractBankEmlRows(eml(recognized + foreign)), unsupported);
  await assert.rejects(extractBankEmlRows(eml(table(row('td', purchase.slice(0, 4))))), unsupported);
});

test('returns the safe unsupported error for an unknown template', async () => {
  await assert.rejects(extractBankEmlRows(eml(table(row('td', purchase))), 'foreign_template'), unsupported);
});
