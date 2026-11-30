// Statement table recognition adapted from deb-sig/bill-file-converter (Apache-2.0).
// https://github.com/deb-sig/bill-file-converter/blob/3fbf237166aab5aaa5ad5394c7675b7f4ec0c79b/src/adapters/bocom-credit/index.tsx
import PostalMime, { addressParser } from 'postal-mime';
import { parse } from 'parse5';

const TEMPLATE = 'bocom_credit';
const SHEET = '邮件账单明细';
const HEADERS = ['交易日期', '记账日期', '交易说明', '交易币种/金额', '入账币种/金额'];
const NON_CONTENT = new Set(['head', 'script', 'style', 'template', 'noscript', 'iframe', 'svg', 'math']);
const TEXT_BOUNDARIES = new Set(['br', 'div', 'p', 'li', 'table', 'td', 'th', 'tr']);
const DAY = String.raw`\d{4}\s*(?:年|[-/.])\s*\d{1,2}\s*(?:月|[-/.])\s*\d{1,2}\s*日?`;
const PERIOD = new RegExp(String.raw`[账帐]单\s*(?:周期|期间|区间|起止日期)\s*[:：]?\s*(${DAY})\s*(?:至|到|[-–—~～])\s*(${DAY})(?!\d)`, 'gu');
const CARD_TAIL = /(?:信用卡(?:卡号)?|卡片|卡号)\s*[（(]?\s*(?:尾号|(?:末|后)\s*[四4]\s*位(?:数字)?)\s*[）)]?\s*[:：]?\s*(\d{4})(?!\d)/gu;
const MASKED_CARD = /(?:信用卡\s*)?卡号\s*[:：]?\s*(?:\d{4,6}[\s-]*)?[*＊×xX●•]{2,}(?:[\s-]+[*＊×xX●•]+)*[\s-]*(\d{4})(?!\d)/gu;
const CURRENCY_ALIASES = new Map([
  ['人民币', 'CNY'], ['人民币元', 'CNY'], ['RMB', 'CNY'], ['¥', 'CNY'], ['元', 'CNY'],
  ['美元', 'USD'], ['港币', 'HKD'], ['港元', 'HKD'],
]);

function bankError(code, safeMessage) {
  return Object.assign(new Error(safeMessage), { code, safeMessage });
}

function unsupported() {
  return bankError('bank_statement_template_unsupported', '未识别交通银行信用卡电子账单，请上传银行发送的原始 EML。');
}

function isStatementMail(mail) {
  const from = mail.headers.filter(header => header.key === 'from');
  const subjects = mail.headers.filter(header => header.key === 'subject');
  if (from.length !== 1 || subjects.length !== 1) return false;

  const senders = addressParser(from[0].value);
  if (senders.length !== 1 || !/^[^@\s]+@(?:[a-z0-9-]+\.)*bankcomm\.com$/iu.test(senders[0].address ?? '')) {
    return false;
  }

  const subject = mail.subject?.normalize('NFKC').replace(/\s+/gu, '') ?? '';
  if (/^(?:re|fwd?|回复|转发):/iu.test(subject)) return false;
  const issuer = /交通银行|交行/u.exec(subject);
  const product = issuer ? subject.indexOf('信用卡', issuer.index) : -1;
  return product >= 0 && /[账帐]单/u.test(subject.slice(product));
}

function* contentNodes(root, omit) {
  const pending = [root];
  while (pending.length) {
    const node = pending.pop();
    if (node === null) {
      yield null;
      continue;
    }
    if (NON_CONTENT.has(node.tagName) || omit?.has(node)) continue;
    yield node;
    if (TEXT_BOUNDARIES.has(node.tagName)) pending.push(null);
    const children = node.childNodes ?? [];
    for (let index = children.length - 1; index >= 0; index--) pending.push(children[index]);
  }
}

function textOf(root, omit) {
  const chunks = [];
  for (const node of contentNodes(root, omit)) {
    if (node?.nodeName === '#text') chunks.push(node.value);
    else if (!node || TEXT_BOUNDARIES.has(node.tagName)) chunks.push(' ');
  }
  return chunks.join('').replace(/\s+/gu, ' ').trim();
}

function isDetailTable(node) {
  return node?.tagName === 'table' && node.attrs.some(attr => attr.name === 'id' && attr.value === 'table3');
}

function cellsOf(row) {
  return row.childNodes.filter(node => node.tagName === 'td' || node.tagName === 'th');
}

function hasColumns(cells, tag) {
  return cells.length === HEADERS.length && cells.every(cell => cell.tagName === tag &&
    !cell.attrs.some(attr => (attr.name === 'rowspan' || attr.name === 'colspan') && attr.value.trim() !== '1'));
}

function isoDay(value) {
  const [year, month, day] = value.match(/\d+/g);
  const iso = `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
  const date = new Date(iso + 'T00:00:00Z');
  return Number.isFinite(+date) && date.toISOString().slice(0, 10) === iso ? iso : undefined;
}

function metadata(text) {
  const warnings = [];
  const tails = new Set();
  for (const pattern of [CARD_TAIL, MASKED_CARD]) {
    for (const [, tail] of text.matchAll(pattern)) tails.add(tail);
  }
  const tail = tails.size === 1 ? tails.values().next().value : undefined;
  const issue = tails.size > 1 ? '邮件列出多个信用卡尾号，需核对交易所属卡片' : undefined;
  if (issue) warnings.push(issue);

  const ranges = new Map();
  let invalidPeriod = false;
  for (const [, from, to] of text.matchAll(PERIOD)) {
    const start = isoDay(from);
    const end = isoDay(to);
    if (!start || !end || start > end) invalidPeriod = true;
    else ranges.set(start + '/' + end, [start, end]);
  }
  if (invalidPeriod || ranges.size > 1) warnings.push('邮件中的账单周期需要核对');
  const [start, end] = !invalidPeriod && ranges.size === 1 ? ranges.values().next().value : [];
  return { tail, issue, start, end, warnings };
}

function bookedCurrency(value) {
  const text = value.normalize('NFKC');
  const prefix = /^(?:[+−-]\s*)?(人民币元?|美元|港[币元]|[a-z]{3}|¥)(?=\s*[+−(-]?\s*\d)/iu.exec(text);
  const suffix = /[\d)]\s*(人民币元?|美元|港[币元]|[a-z]{3}|元)$/iu.exec(text);
  const token = (prefix ?? suffix)?.[1].toUpperCase();
  return CURRENCY_ALIASES.get(token) ?? token;
}

function* detailRecords(tables) {
  let rowNumber = 0;
  for (const table of tables) {
    for (const node of contentNodes(table)) {
      if (node !== table && node?.tagName === 'table') throw unsupported();
    }
    const groups = table.childNodes.filter(node => ['thead', 'tbody', 'tfoot'].includes(node.tagName));
    if (groups[0]?.tagName !== 'thead' || groups.slice(1).some(group => group.tagName === 'thead')) throw unsupported();

    const headRows = groups[0].childNodes.filter(node => node.tagName === 'tr');
    if (headRows.length !== 1) throw unsupported();
    const header = cellsOf(headRows[0]);
    if (!hasColumns(header, 'th') || !header.every((cell, index) => textOf(cell) === HEADERS[index])) {
      throw unsupported();
    }

    // All recognized detail tables share one sheet. Count headers and skipped rows.
    for (const group of groups) {
      for (const row of group.childNodes) {
        if (row.tagName !== 'tr') continue;
        rowNumber++;
        if (group.tagName !== 'tbody') continue;
        const cells = cellsOf(row);
        const values = cells.map(cell => textOf(cell));
        if (!values.some(Boolean)) continue;
        if (!hasColumns(cells, 'td')) throw unsupported();
        yield { values, rowNumber };
      }
    }
  }
}

export async function extractBankEmlRows(bytes, template = 'auto') {
  if (template !== 'auto' && template !== TEMPLATE) throw unsupported();

  try {
    const input = bytes instanceof ArrayBuffer ? new Uint8Array(bytes)
      : ArrayBuffer.isView(bytes) ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      : null;
    if (!input?.byteLength) throw new TypeError('EML bytes required');
    const mail = await PostalMime.parse(input, { maxRfc822NestingDepth: 0 });
    if (!mail.html || !isStatementMail(mail)) throw unsupported();

    const document = parse(mail.html);
    const tables = new Set();
    for (const node of contentNodes(document)) {
      if (isDetailTable(node)) tables.add(node);
    }
    if (!tables.size) throw unsupported();

    const { tail, issue, start, end, warnings } = metadata(textOf(document, tables));
    const rows = [];
    for (const { values, rowNumber } of detailRecords(tables)) {
      const currency = bookedCurrency(values[4]);
      rows.push({
        cells: Object.fromEntries(HEADERS.map((header, index) => [header, values[index]])),
        location: { sheet: SHEET, row: rowNumber },
        ...(tail && { account_tail: tail }),
        ...(currency && { currency }),
        ...(issue && { issue }),
      });
    }

    return {
      template: TEMPLATE,
      rows,
      ...(tail && { account_tail: tail }),
      ...(start && { period_start: start, period_end: end }),
      ...(warnings.length && { warnings }),
    };
  } catch (error) {
    if (error?.code === 'bank_statement_template_unsupported') throw error;
    throw bankError('bank_statement_eml_invalid', '无法读取这份 EML，请重新导出银行原始账单邮件。');
  }
}
