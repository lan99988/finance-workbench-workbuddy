import { DOMParser } from '@xmldom/xmldom';
import { unzipSync } from 'fflate';
import { parseMoney } from './domain.mjs';

const COLUMNS = {
  time: ['交易时间', '交易日期', '交易创建时间', '创建时间', '付款时间', '支付时间', '入账时间', '记账时间'],
  amount: ['金额(元)', '金额', '交易金额(元)', '交易金额', '实际金额(元)', '实付金额(元)'],
  direction: ['收/支', '收支', '收支类型', '收支方向', '资金方向'],
  category: ['交易分类', '消费分类', '账单分类'],
  kind: ['交易类型', '交易分类', '交易类别', '业务类型', '交易场景', '类型'],
  status: ['当前状态', '交易状态', '状态', '支付状态'],
  transaction_id: ['交易单号', '交易订单号', '交易号', '交易流水号', '微信支付单号', '支付宝交易号'],
  refund_id: ['退款单号', '退款订单号', '退款交易号', '退款流水号', '退款编号'],
  original_transaction_id: ['原交易单号', '原交易订单号', '原交易号', '原交易流水号', '原支付单号'],
  order_id: ['商户单号', '商户订单号', '商家订单号', '商家单号', '订单号'],
  payment_reference: ['支付流水号', '支付参考号', '支付单号', '支付编号', '银行流水号', '业务流水号'],
  merchant: ['交易对方', '商户名称', '商家名称', '交易对方名称', '对方名称', '对方'],
  description: ['商品', '商品说明', '商品名称', '交易说明', '交易摘要', '摘要', '备注'],
  note: ['转账备注', '付款备注', '收款备注', '备注'],
  reimbursement_transaction_id: ['报销原交易号', '代买原交易号'],
  reimbursement_order_id: ['报销订单号', '代买订单号'],
  reimbursement_amount: ['本次报销金额', '本次代付款金额'],
  reimbursement_purchase: ['应报销金额', '代买承担金额'],
  reimbursement_counterparty: ['报销承担人', '代买委托人'],
  payment_method: ['支付方式', '收/付款方式', '收付款方式', '付款方式', '收款方式', '资金渠道'],
};

const KIND = new Map([
  ...['消费', '商户消费', '商家消费', '付款', '商户付款', '支出', 'expense'].map(x => [x, ['expense', 'out']]),
  ...['收入', '收款', '二维码收款', '商户收款', 'income'].map(x => [x, ['income', 'in']]),
  ...['退款', '商户退款', '商家退款', '退款入账', 'refund'].map(x => [x, ['refund', 'in']]),
  ...['转账', '微信转账', '微信红包', '红包', '转账红包', '群收款', 'transfer'].map(x => [x, ['transfer', null]]),
  ...['提现', '零钱提现', '零钱通转出', '余额提现'].map(x => [x, ['transfer', 'out']]),
  ...['充值', '零钱充值', '零钱通转入', '余额充值'].map(x => [x, ['transfer', 'in']]),
  ...['申购', '基金申购', '理财申购', '投资买入', 'buy'].map(x => [x, ['buy', 'out']]),
  ...['赎回', '基金赎回', '理财赎回', '投资卖出', 'sell'].map(x => [x, ['sell', 'in']]),
  ...['还款', '信用卡还款', '花呗还款', '借呗还款', 'liability_payment'].map(x => [x, ['liability_payment', 'out']]),
]);
const INFLOW = new Set(['收入', '收', '收款', '转入', '入账', 'in']);
const OUTFLOW = new Set(['支出', '支', '付款', '转出', '出账', 'out']);
const UNCOUNTED = new Set(['', '/', '-', '--', '不计收支', '不计入收支', '不计']);
const INACTIVE = new Set([
  '已取消', '取消', '订单取消', '交易取消', '已撤销', '撤销', '交易撤销', '已关闭', '关闭',
  '交易关闭', '订单关闭', '支付关闭', '交易失败', '付款失败', '支付失败', '退款失败',
  '转账失败', '提现失败', '充值失败', '还款失败', '失败', '已全额退还', '已退还',
  '取消交易', '已取消支付', 'cancelled', 'canceled', 'failed', 'closed',
]);
const SETTLED = new Set([
  '成功', '交易成功', '交易完成', '交易结束', '已完成', '完成', '支付成功', '已支付',
  '付款成功', '已付款', '收款成功', '已收款', '已收钱', '对方已收钱', '已存入零钱',
  '转账成功', '已转账', '提现成功', '已提现', '充值成功', '还款成功', '退款成功',
  '已到账', '已退款', '已全额退款', '已部分退款', '全额退款', '部分退款', 'success', 'completed',
]);
const ID_FIELDS = ['transaction_id', 'refund_id', 'original_transaction_id', 'order_id', 'payment_reference'];
const DAY_MS = 86400000;
const CHINA_MS = 8 * 3600000;

function clean(value) {
  return value?.trim() || '';
}

function token(value) {
  return clean(value).normalize('NFKC').replace(/\s+/g, '').toLowerCase();
}

function decodeCsv(bytes) {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
      throw new TypeError('CSV 的 UTF-8 内容无效');
    }
    try {
      return new TextDecoder('gb18030', { fatal: true }).decode(bytes);
    } catch (cause) {
      throw new TypeError('CSV 无法按 UTF-8 或 GB18030 解码', { cause });
    }
  }
}

function readCsv(bytes) {
  const contents = decodeCsv(bytes);
  if (contents.includes('\0')) throw new TypeError('CSV 含有 NUL 字符');
  const records = [];
  let cells = [];
  let cell = '';
  let line = 1;
  let row = 1;
  let mode = 'bare';

  for (let i = 0; i < contents.length; i++) {
    const char = contents[i];
    const newline = char === '\r' || char === '\n';
    const crlf = char === '\r' && contents[i + 1] === '\n';

    if (mode === 'quoted') {
      if (char === '"') {
        if (contents[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          mode = 'closed';
        }
      } else {
        cell += crlf ? '\r\n' : char;
        if (crlf) i++;
        if (newline) line++;
      }
    } else if (char === ',' || newline) {
      cells.push(cell);
      cell = '';
      mode = 'bare';
      if (newline) {
        records.push({ row, cells });
        cells = [];
        row = ++line;
        if (crlf) i++;
      }
    } else if (mode === 'closed') {
      if (char !== ' ' && char !== '\t') throw new TypeError('CSV 引号后有额外字符，行 ' + row);
    } else if (char === '"' && !cell) {
      mode = 'quoted';
    } else {
      // Some exports write spreadsheet text IDs as ="00123" in an unquoted cell.
      cell += char;
    }
  }
  if (mode === 'quoted') throw new TypeError('CSV 引号未闭合，行 ' + row);
  if (cells.length || cell || mode === 'closed') records.push({ row, cells: [...cells, cell] });
  return [{ sheet: null, records }];
}

function children(node, name) {
  return Array.from(node?.childNodes ?? []).filter(child => child.nodeType === 1 && child.localName === name);
}

function child(node, name) {
  return children(node, name)[0];
}

function storedText(node) {
  if (!node) throw new Error('缺少文本单元格内容');
  const simple = child(node, 't');
  if (simple) return simple.textContent;
  return children(node, 'r').map(run => child(run, 't')?.textContent ?? '').join('');
}

function workbookRows(sheet, strings) {
  const sheetData = child(sheet, 'sheetData');
  if (!sheetData) throw new Error('缺少工作表数据');
  let previous = 0;
  return children(sheetData, 'row').map(entry => {
    const row = Number(entry.getAttribute('r') ?? previous + 1);
    if (!Number.isInteger(row) || row <= previous || row > 1048576) throw new Error('无效工作表行号');
    previous = row;
    const cells = [];
    const numeric = new Set();
    let column = -1;
    for (const cell of children(entry, 'c')) {
      const reference = cell.getAttribute('r');
      if (reference) {
        const match = /^([A-Z]{1,3})([1-9]\d*)$/.exec(reference);
        if (!match || Number(match[2]) !== row) throw new Error('无效单元格位置');
        column = [...match[1]].reduce((index, letter) => index * 26 + letter.charCodeAt(0) - 64, 0) - 1;
      } else {
        column++;
      }
      if (column >= 16384 || Object.hasOwn(cells, column)) throw new Error('无效单元格列号');
      const value = child(cell, 'v')?.textContent ?? null;
      const type = cell.getAttribute('t') || 'n';
      if (type === 'inlineStr') {
        cells[column] = storedText(child(cell, 'is'));
      } else if (type === 's' && value !== null) {
        if (!/^\d+$/.test(value) || !Object.hasOwn(strings, Number(value))) throw new Error('无效共享字符串索引');
        cells[column] = strings[Number(value)];
      } else {
        cells[column] = value;
        if (type === 'n' && value !== null) numeric.add(column);
      }
    }
    return { row, cells: Array.from(cells, value => value ?? null), numeric };
  });
}

function readWorkbook(bytes) {
  try {
    let expandedSize = 0;
    const archive = unzipSync(bytes, {
      filter({ name, originalSize }) {
        if (!/^xl\/[^\\]+\.xml(?:\.rels)?$/.test(name)) return false;
        expandedSize += originalSize;
        if (expandedSize > 24 * 1024 * 1024) throw new Error('工作簿解压后超过 24 MiB');
        return true;
      },
    });
    const xmlParser = new DOMParser({ onError: (_level, message) => { throw new Error(message); } });
    const decoder = new TextDecoder('utf-8', { fatal: true });
    function xml(path, root) {
      if (!Object.hasOwn(archive, path)) throw new Error('工作簿缺少 ' + path);
      const doc = xmlParser.parseFromString(decoder.decode(archive[path]), 'application/xml');
      if (doc.doctype || doc.documentElement?.localName !== root) throw new Error('工作簿 XML 结构无效');
      return doc.documentElement;
    }

    const workbook = xml('xl/workbook.xml', 'workbook');
    const date1904 = ['true', '1'].includes(child(workbook, 'workbookPr')?.getAttribute('date1904'));
    const relationships = children(xml('xl/_rels/workbook.xml.rels', 'Relationships'), 'Relationship');
    const relationType = relation => relation.getAttribute('Type')?.split('/').pop();
    function pathFor(relation) {
      const target = relation?.getAttribute('Target');
      if (!target || relation.getAttribute('TargetMode') === 'External') throw new Error('无效工作簿引用');
      return new URL(target, 'https://workbook.invalid/xl/workbook.xml').pathname.slice(1);
    }

    const stringRelation = relationships.find(relation => relationType(relation) === 'sharedStrings');
    const strings = stringRelation ? children(xml(pathFor(stringRelation), 'sst'), 'si').map(storedText) : [];
    const sheetRelations = new Map(relationships.filter(relation => relationType(relation) === 'worksheet')
      .map(relation => [relation.getAttribute('Id'), relation]));
    const sheets = children(child(workbook, 'sheets'), 'sheet');
    return sheets.flatMap(sheet => {
      const id = Array.from(sheet.attributes).find(attribute => attribute.localName === 'id')?.value;
      if (!sheetRelations.has(id)) return [];
      return [{ sheet: sheet.getAttribute('name'), date1904,
        records: workbookRows(xml(pathFor(sheetRelations.get(id)), 'worksheet'), strings) }];
    });
  } catch (cause) {
    throw new TypeError('无效 XLSX 工作簿', { cause });
  }
}

function headerMap(cells, platform) {
  const headers = cells.map(token);
  const wechat = headers.includes('交易单号') && headers.includes('当前状态');
  const alipay = headers.includes('交易订单号') && headers.includes('交易分类');
  if ((platform === 'alipay' && wechat) || (platform === 'wechat' && alipay)) return null;

  const columns = Object.fromEntries(Object.entries(COLUMNS).map(([field, aliases]) => [
    field, aliases.flatMap(alias => headers.flatMap((header, index) => header === alias ? [index] : [])),
  ]));
  return columns.time.length && columns.amount.length && (columns.direction.length || columns.kind.length)
    ? columns : null;
}

function validDay(value) {
  if (typeof value !== 'string' || !/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(value + 'T00:00:00Z');
  return Number.isFinite(+parsed) && parsed.toISOString().startsWith(value);
}

function normalizeDay(year, month, day) {
  return [year, month.padStart(2, '0'), day.padStart(2, '0')].join('-');
}

function chinaTime(wallClock) {
  const value = new Date(wallClock);
  if (!Number.isFinite(+value) || value.getUTCFullYear() < 1 || value.getUTCFullYear() > 9999) return null;
  // The statement service accepts seconds; the original precision remains in raw.cells.
  return value.toISOString().slice(0, 19) + '+08:00';
}

function occurredAt(value, excelNumeric, date1904) {
  if (excelNumeric && /^\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(value)) {
    const serial = Number(value);
    if ((!date1904 && serial < 1) || (!date1904 && Math.floor(serial) === 60)) return null;
    const epoch = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, serial < 60 ? 31 : 30);
    return chinaTime(epoch + Math.round(serial * DAY_MS));
  }

  const input = clean(value).replace(/^(\d{4})年(\d{1,2})月(\d{1,2})日(?=[ \t])/, '$1-$2-$3');
  const match = /^(\d{4})([-/.])(\d{1,2})\2(\d{1,2})(?:T|[ \t]+)(\d{1,2}):(\d{2})(?::(\d{2})(\.\d{1,3})?)?(Z|[+-]\d{2}:?\d{2})?$/i.exec(input);
  if (!match) return null;
  const [, year, , month, day, hour, minute, second = '00', fraction = '', zone] = match;
  const date = normalizeDay(year, month, day);
  if (!validDay(date) || Number(hour) > 23 || Number(minute) > 59 || Number(second) > 59) return null;
  const time = date + 'T' + hour.padStart(2, '0') + ':' + minute + ':' + second + fraction;
  if (!zone) return chinaTime(Date.parse(time + 'Z'));
  return chinaTime(Date.parse(time + zone.toUpperCase()) + CHINA_MS);
}

function positiveAmount(value, excelNumeric) {
  const input = clean(value).normalize('NFKC');
  const match = /^([+-]?)\s*(?:¥\s*([+-]?)\s*)?(\d+|\d{1,3}(?:,\d{3})+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(input);
  if (!match) return null;
  const [, sign, inside = '', whole, fraction = '', exponent] = match;
  if ((sign && inside) || (exponent !== undefined && (!excelNumeric || Math.abs(Number(exponent)) > 20))) return null;
  const digits = whole.replaceAll(',', '') + fraction;
  const places = whole.replaceAll(',', '').length + Number(exponent ?? 0);
  const integer = (places > 0 ? digits.slice(0, places).padEnd(places, '0') : '0').replace(/^0+(?=\d)/, '');
  const decimals = (places < 0 ? '0'.repeat(-places) + digits : digits.slice(places)).replace(/0+$/, '');
  if (decimals.length > 2 || integer.length > 14) return null;
  try {
    const minor = parseMoney(integer + (decimals ? '.' + decimals : ''));
    return minor > 0 ? { minor, sign: sign || inside } : null;
  } catch {
    return null;
  }
}

function isUnavailable(value) {
  return /^(?:[-—–]+|\/|无|N\/A)?$/i.test(value);
}

function classify(kind, direction, status, sign, refundId) {
  const [explicitType, expected] = KIND.get(kind) ?? [null, null];
  const reported = INFLOW.has(direction) ? 'in' : OUTFLOW.has(direction) ? 'out' : null;
  const signed = sign === '-' ? 'out' : sign === '+' ? 'in' : null;
  const inactive = INACTIVE.has(status);
  const review = [];
  let type = explicitType;
  if (!type && (refundId || status === '退款成功')) type = 'refund';
  const evidence = new Set([reported, signed, expected ?? (type === 'refund' ? 'in' : null)].filter(Boolean));
  const flow = evidence.size === 1 ? evidence.values().next().value : null;
  type ??= flow === 'in' ? 'income' : flow === 'out' ? 'expense' : null;
  if (evidence.size > 1) review.push('conflicting_direction');
  if (!reported && !UNCOUNTED.has(direction)) review.push('unknown_direction');
  if (!type || !flow) review.push('unresolved_type_or_direction');
  if (status && !isUnavailable(status) && !inactive && !SETTLED.has(status) &&
    !/^已(?:全额|部分)?退款\([^()]+\)$/.test(status)) review.push('unconfirmed_status');
  return { type, direction: flow, inactive, review };
}

function availableCells(record, indexes) {
  return indexes.map(index => ({ value: clean(record.cells[index]), numeric: record.numeric?.has(index) }))
    .filter(({ value }) => !isUnavailable(value));
}

function normalizeRow(record, headers, columns, filename, table) {
  const location = { filename, sheet: table.sheet, row: record.row };
  const raw = { headers, cells: record.cells };
  const field = name => availableCells(record, columns[name])[0] ?? { value: '' };

  const time = field('time');
  const occurred_at = occurredAt(time.value, time.numeric, table.date1904);
  const amount = field('amount');
  const parsed = positiveAmount(amount.value, amount.numeric);
  if (!occurred_at || !parsed) {
    const error = new TypeError('账单行缺少有效' + (!occurred_at ? '交易时间' : '正金额') + '，行 ' + record.row);
    throw Object.assign(error, { code: 'invalid_statement_row', location, raw });
  }

  const unsafeIds = [];
  const ids = Object.fromEntries([...ID_FIELDS,'reimbursement_transaction_id','reimbursement_order_id'].map(name => {
    const values = new Set();
    for (const { value, numeric } of availableCells(record, columns[name])) {
      const identifier = (/^="([^"]+)"$/.exec(value)?.[1] ?? value.replace(/^'(?=\d)/, '')).trim();
      const scientific = /^[+-]?\d+(?:\.\d+)?e[+-]?\d+$/i.test(identifier);
      if (scientific || (numeric && !/^\d{1,15}$/.test(identifier))) {
        if (ID_FIELDS.includes(name)) unsafeIds.push('unsafe_' + name);
        return [name, null];
      }
      if (identifier) values.add(identifier);
    }
    if (values.size > 1) {
      if (ID_FIELDS.includes(name)) unsafeIds.push('conflicting_' + name);
      return [name, null];
    }
    return [name, values.values().next().value ?? null];
  }));
  const { type, direction, inactive, review } = classify(
    token(field('kind').value), token(field('direction').value), token(field('status').value),
    parsed.sign, ids.refund_id,
  );
  review.push(...unsafeIds);
  const {reimbursement_transaction_id,reimbursement_order_id,...transactionIds}=ids;
  const reference = reimbursement_transaction_id || reimbursement_order_id;
  const allocationAmount = name => {
    const cell=field(name);
    const value=positiveAmount(cell.value,cell.numeric);
    return value?.sign>=0?value.minor:null;
  };

  return {
    location, raw, occurred_at, amount_minor: parsed.minor, type, direction,
    ...(/充值|提现|转入零钱通|零钱通转出|本人互转|账户互转|信用卡还款|花呗还款|借呗还款/.test(field('kind').value)?{internal_transfer:true}:{}),
    state: inactive ? 'inactive' : review.length ? 'review' : 'active',
    ...transactionIds,
    merchant: field('merchant').value || null,
    ...(field('category').value ? {category:field('category').value} : {}),
    description: field('description').value || null,
    ...(field('note').value?{note:field('note').value}:{}),
    ...(reference && !(reimbursement_transaction_id&&reimbursement_order_id)?{
      reimbursement:{reference,reference_kind:reimbursement_transaction_id?'transaction':'order',
        amount_minor:allocationAmount('reimbursement_amount'),purchase_minor:allocationAmount('reimbursement_purchase'),
        counterparty:field('reimbursement_counterparty').value||null}
    }:{}),
    payment_method: field('payment_method').value || null,
    ...(review.length ? { review } : {}),
  };
}

function statementMetadata(cells, metadata, leading) {
  const text = cells.map(clean).filter(Boolean).join(' ').normalize('NFKC');
  if (!text || /^[-—_=]{3,}/.test(text)) return true;

  const boundaries = /(?:起始|开始|结束|终止)(?:时间|日期)\s*:\s*\[?(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T](\d{1,2}:\d{2}:\d{2}))?/g;
  const matches = [...text.matchAll(boundaries)];
  if (leading || /^(?:起始|开始|结束|终止)(?:时间|日期)\s*:/.test(text)) {
    for (const match of matches) {
      const [, year, month, day, time] = match;
      const start = /^(?:起始|开始)/.test(match[0]);
      const date = normalizeDay(year, month, day);
      (start ? metadata.starts : metadata.ends).add(date);
      if (!validDay(date) || (time && time.padStart(8, '0') !== (start ? '00:00:00' : '23:59:59'))) {
        metadata.partial = true;
      }
    }
    if (matches.length) return true;
    if (/^(?:起始|开始|结束|终止)(?:时间|日期)\s*:/.test(text)) metadata.partial = true;
  }

  const count = /^(?:共|合计|总计)\s*(\d+)\s*笔(?:记录|交易)?(?:\s|$)/.exec(text);
  if (count) {
    metadata.counts.add(Number(count[1]));
    return true;
  }
  const filter = /^(?:导出)?(?:交易类型|账单类型|收支类型|筛选条件)\s*:\s*(.+)$/.exec(text);
  if (filter) {
    if (!/^(?:全部|所有|全部交易|全部交易类型|全部收支|不限)$/.test(filter[1])) metadata.partial = true;
    return true;
  }
  return /^(?:收入|支出|不计收支|中性交易)\s*:\s*\d+\s*笔|^(?:说明|温馨提示|注)\s*:/.test(text);
}

/**
 * Parses a platform export. Locations use one-based physical rows; raw cells are
 * the decoded, untrimmed CSV values or XLSX values as stored (IDs stay strings).
 * Invalid time/amount fails with location and raw because both fields are required.
 */
export async function parseStatement(bytes, { platform, filename, period_start, period_end, retain_invalid_rows=false } = {}) {
  if (platform !== 'wechat' && platform !== 'alipay') throw new TypeError('无效 platform');
  if (typeof filename !== 'string' || !/\.(?:xlsx|csv)$/i.test(filename)) {
    throw new TypeError('账单格式须为 CSV 或 XLSX');
  }
  for (const [name, day] of [['period_start', period_start], ['period_end', period_end]]) {
    if (day != null && !validDay(day)) throw new TypeError(name + ' 必须是有效 YYYY-MM-DD');
  }
  if (period_start && period_end && period_start > period_end) throw new RangeError('period_start 晚于 period_end');
  if (bytes instanceof ArrayBuffer) bytes = new Uint8Array(bytes);
  else if (ArrayBuffer.isView(bytes)) bytes = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  else throw new TypeError('账单内容须为 ArrayBuffer 或其视图');

  const tables = /\.xlsx$/i.test(filename) ? readWorkbook(bytes) : readCsv(bytes);
  const rows = [];
  const starts = new Set();
  const ends = new Set();
  let found = false;
  let partial = false;
  let documentedEmpty = false;
  let observed_start = null;
  let observed_end = null;

  for (const table of tables) {
    let columns;
    let headers;
    let count = 0;
    const metadata = { starts: new Set(), ends: new Set(), counts: new Set(), partial: false };
    for (const record of table.records) {
      const mapping = headerMap(record.cells, platform);
      if (mapping) {
        columns = mapping;
        headers = record.cells;
        found = true;
        continue;
      }
      const hasTransactionTime = columns && availableCells(record, columns.time)
        .some(({ value, numeric }) => numeric || /^\d{4}[-/.年]/.test(value));
      if (!hasTransactionTime && statementMetadata(record.cells, metadata, !columns)) continue;
      if (!columns) continue;
      let row;
      try { row=normalizeRow(record,headers,columns,filename,table); }
      catch(error) {
        if(!retain_invalid_rows||error.code!=='invalid_statement_row')throw error;
        rows.push({location:error.location,raw:error.raw,occurred_at:null,amount_minor:null,type:null,state:'review',review:[error.message]});
        count++;
        partial=true;
        continue;
      }
      rows.push(row);
      count++;
      const day = row.occurred_at.slice(0, 10);
      if (!observed_start || day < observed_start) observed_start = day;
      if (!observed_end || day > observed_end) observed_end = day;
    }
    if (!columns) continue;
    for (const day of metadata.starts) starts.add(day);
    for (const day of metadata.ends) ends.add(day);
    if (metadata.partial || [...metadata.counts].some(declared => declared !== count)) partial = true;
    if (metadata.counts.has(0)) documentedEmpty = true;
  }
  if (!found) throw new TypeError('缺少所选平台的账单表头');

  const fileStart = starts.size === 1 ? starts.values().next().value : null;
  const fileEnd = ends.size === 1 ? ends.values().next().value : null;
  const declared_start = (validDay(fileStart) ? fileStart : null) ?? period_start ?? null;
  const declared_end = (validDay(fileEnd) ? fileEnd : null) ?? period_end ?? null;
  const conflict = starts.size > 1 || ends.size > 1 ||
    (fileStart && period_start && fileStart !== period_start) ||
    (fileEnd && period_end && fileEnd !== period_end);
  const complete = Boolean(!partial && !conflict && declared_start && declared_end &&
    declared_start <= declared_end && (rows.length
      ? observed_start >= declared_start && observed_end <= declared_end
      : documentedEmpty));
  return { rows, coverage: { declared_start, declared_end, observed_start, observed_end, complete } };
}
