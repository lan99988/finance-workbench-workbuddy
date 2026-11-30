// Bank-specific headers and row anchors adapted from deb-sig/bill-file-converter
// (Apache-2.0), commit 3fbf237166aab5aaa5ad5394c7675b7f4ec0c79b, src/adapters:
// https://github.com/deb-sig/bill-file-converter/tree/3fbf237166aab5aaa5ad5394c7675b7f4ec0c79b/src/adapters

const formats = {
  abc_debit: {
    headers: '交易日期 交易时间 交易摘要 交易金额 本次余额 对手信息 日志号 交易渠道 交易附言',
    required: ['交易日期', '交易金额'],
    distinct: ['本次余额', '日志号', '交易附言'],
    date: '交易日期', dateStyle: 'compact', amounts: ['交易金额'], mode: 'stream',
  },
  boc_credit: {
    headers: '交易日 银行记账日 卡号后四位 交易描述 存入 支出',
    required: ['交易日', '银行记账日', '存入', '支出'],
    date: '交易日', otherDate: '银行记账日', dateStyle: 'credit',
    amounts: ['存入', '支出'], tail: '卡号后四位', mode: 'centered',
  },
  boc_debit: {
    headers: '记账日期 记账时间 币别 金额 余额 交易名称 渠道 网点名称 附言 对方账户名 对方卡号/账号 对方开户行',
    required: ['记账日期', '金额'],
    distinct: ['记账时间', '币别', '交易名称', '对方卡号/账号'],
    date: '记账日期', dateStyle: 'iso', amounts: ['金额'], currency: '币别', mode: 'centered',
  },
  bocom_debit: {
    // The upstream adapter describes the export with counterparty columns enabled.
    headers: '序号 交易日期 交易时间 交易类型 借贷 交易金额 余额 对方账号 对方户名 交易地点 摘要',
    required: ['序号', '交易日期', '借贷', '交易金额'],
    distinct: ['对方账号', '对方户名'],
    date: '交易日期', dateStyle: 'full', serial: '序号', amounts: ['交易金额'], mode: 'stream',
  },
  cmb_credit: {
    headers: '交易日 记账日 交易摘要 人民币金额 卡号末四位 交易地金额',
    required: ['交易日', '记账日', '人民币金额'],
    date: '记账日', otherDate: '交易日', dateStyle: 'credit',
    amounts: ['人民币金额'], otherAmount: '交易地金额', tail: '卡号末四位', mode: 'baseline',
  },
  cmb_debit: {
    headers: '记账日期 货币 交易金额 联机余额 交易摘要 对手信息 客户摘要',
    required: ['记账日期', '交易金额'],
    distinct: ['货币', '联机余额', '客户摘要'],
    date: '记账日期', dateStyle: 'iso', amounts: ['交易金额'], currency: '货币', mode: 'stream',
  },
};

// Fixed array of accepted template IDs. 'auto' is a selector.
export const bankPdfTemplates = Object.freeze(Object.keys(formats));

const LINE_TOLERANCE = 2;
const FRAGMENT_GAP = 2;
const normalized = value => value.normalize('NFKC').trim();
const compact = (value = '') => normalized(value).replace(/\s+/g, '');

function unsupported() {
  const safeMessage = '无法识别银行 PDF 的明细表格，请核对模板并上传带有文字层的银行原件。';
  return Object.assign(new Error(safeMessage), {
    code: 'bank_statement_template_unsupported',
    safeMessage,
  });
}

function readLines(page) {
  const items = [];
  for (const [index, item] of page.entries()) {
    // PDF.js also returns TextMarkedContent objects, which have no str.
    if (typeof item?.str !== 'string' || !item.str.trim()) continue;
    const x = item.transform?.[4];
    const y = item.transform?.[5];
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    const width = Number.isFinite(item.width) ? Math.max(0, item.width) : 0;
    const height = Number.isFinite(item.height) ? Math.abs(item.height) : 0;
    items.push({ str: item.str, key: compact(item.str), x, right: x + width, y, height, index });
  }
  items.sort((a, b) => b.y - a.y || a.index - b.index);
  const lines = [];
  for (const item of items) {
    let line = lines.at(-1);
    if (!line || line.y - item.y > LINE_TOLERANCE) {
      line = { y: item.y, index: lines.length, items: [] };
      lines.push(line);
    }
    line.items.push(item);
    item.line = line.index;
  }
  for (const line of lines) {
    line.items.sort((a, b) => a.x - b.x || a.index - b.index);
    line.text = line.items.map(item => normalized(item.str)).join(' ');
    line.key = compact(line.text);
  }
  return lines;
}

function findLayout(line, id, titledCmbDebit) {
  const format = formats[id];
  const labels = format.headers.split(' ');
  const columns = [];
  const unmatched = [];
  const { items } = line;
  for (let start = 0; start < items.length; start++) {
    let key = '';
    let raw = '';
    let matched = false;
    for (let end = start; end < items.length; end++) {
      if (end > start && items[end].x - items[end - 1].right > FRAGMENT_GAP) break;
      key += items[end].key;
      raw += items[end].str;
      if (!labels.some(label => label.startsWith(key))) break;
      if (!labels.includes(key)) continue;
      const { x, index } = items[start];
      columns.push({ key, raw: raw.trim(), x, right: items[end].right, index });
      start = end;
      matched = true;
      break;
    }
    if (!matched) unmatched.push(items[start]);
  }

  const keys = new Set(columns.map(col => col.key));
  if (!format.required.every(key => keys.has(key))) return null;
  const optionalCmbDebit = id === 'cmb_debit' && (
    titledCmbDebit || (keys.has('交易摘要') && keys.has('对手信息')));
  if (format.distinct && !format.distinct.some(key => keys.has(key)) && !optionalCmbDebit) return null;
  if (keys.size !== columns.length || columns.some((col, i) => i > 0 && col.x <= columns[i - 1].x)) return null;

  // A partially recognized heading may hide a column between two known headings.
  const incomplete = unmatched.some(item => item.x >= columns[0].x && item.x < columns.at(-1).right);
  return { id, columns, incomplete };
}

function columnFor(item, layout, format) {
  const { columns, id } = layout;
  if (format.mode === 'centered') {
    const pad = id === 'boc_credit' ? 5 : 1;
    const matches = columns.filter(col => {
      const rightPad = id === 'boc_debit' && ['金额', '余额'].includes(col.key) ? 12 : pad;
      return item.x <= col.right + rightPad && item.right >= col.x - pad;
    });
    if (matches.length === 1) return { column: matches[0] };

    const center = (item.x + item.right) / 2;
    const first = columns[0];
    const last = columns.at(-1);
    if (!matches.length && (center < first.x || center > last.right + 12)) return {};
    const candidates = matches.length ? matches : columns;
    const distance = col => Math.abs(center - (col.x + col.right) / 2);
    const column = candidates.reduce((nearest, col) => distance(col) < distance(nearest) ? col : nearest);
    return { column, ambiguous: true };
  }

  const slop = id === 'bocom_debit' ? 5 : LINE_TOLERANCE;
  let index = columns.findLastIndex(col => col.x <= item.x + slop);
  if (index < 0) return {};
  if (index > 0 && item.x < columns[index].x && item.right <= columns[index].x) index--;
  const next = columns[index + 1];
  return { column: columns[index], ambiguous: Boolean(next && item.right > next.x + LINE_TOLERANCE) };
}

function cellText(items = []) {
  const ordered = [...items].sort((a, b) => a.line - b.line || a.x - b.x || a.index - b.index);
  let value = '';
  let previous;
  for (const item of ordered) {
    if (previous?.line !== item.line && previous) value += '\n';
    else if (previous && item.x - previous.right > FRAGMENT_GAP && !/\s$/u.test(value) && !/^\s/u.test(item.str)) value += ' ';
    value += item.str;
    previous = item;
  }
  return value;
}

const DATE = '(?:\\d{8}|\\d{4}(?:[-/.]\\d{1,2}[-/.]\\d{1,2}|年\\d{1,2}月\\d{1,2}日))';

function isoDay(value) {
  const parts = /^(\d{4})(?:(\d{2})(\d{2})|([-/.])(\d{1,2})\4(\d{1,2})|年(\d{1,2})月(\d{1,2})日)$/.exec(compact(value));
  if (!parts || parts[1] === '0000') return undefined;
  const day = [parts[1], (parts[2] ?? parts[5] ?? parts[7]).padStart(2, '0'),
    (parts[3] ?? parts[6] ?? parts[8]).padStart(2, '0')].join('-');
  const parsed = new Date(day + 'T00:00:00Z');
  return Number.isFinite(+parsed) && parsed.toISOString().slice(0, 10) === day ? day : undefined;
}

function dateMatches(value, style) {
  const text = compact(value);
  if (style === 'iso' && !/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  if (style === 'compact' && !/^\d{8}$/.test(text)) return false;
  if (style === 'credit') {
    if (/^\d{2}\/\d{2}$/.test(text)) return Boolean(isoDay('2000/' + text));
    if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return false;
  }
  return Boolean(isoDay(text));
}

const clockTime = /^(?:[01]\d|2[0-3])(?::?[0-5]\d){1,2}$/;
const placeholder = value => /^(?:[-—–−/]+|无|N\/A)?$/i.test(compact(value));
const moneyNumber = /^(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?$/;

function amountTextIsClear(value) {
  let text = normalized(value).replace(/[−–]/g, '-');
  if (text.startsWith('(') && text.endsWith(')')) text = text.slice(1, -1).trim();
  const parts = /^([+-]?)\s*(?:[A-Z]{3}|人民币|[$¥€£])?\s*([+-]?)\s*(.*?)\s*(?:元|CR|DR|\b[A-Z]{3})?$/i.exec(text);
  return Boolean(parts && !(parts[1] && parts[2]) && moneyNumber.test(parts[3]));
}

const currencyLabels = {
  人民币: 'CNY', 人民币元: 'CNY', RMB: 'CNY', '¥': 'CNY',
  美元: 'USD', 美金: 'USD', 港元: 'HKD', 港币: 'HKD', 欧元: 'EUR', 日元: 'JPY',
  英镑: 'GBP', 澳元: 'AUD', 加元: 'CAD', 新加坡元: 'SGD',
};

function currencyCode(value) {
  const text = compact(value).toUpperCase();
  return currencyLabels[text] ?? (/^[A-Z]{3}$/.test(text) ? text : undefined);
}

const SUMMARY_CONTEXT = '本页|本期|本月|本次|全部|分页|交易|账单|明细|余额|收入|支出|收支|存入|转入|转出|' +
  '借方|贷方|金额|笔数|累计|消费|退款|收款|付款|取现|还款|人民币|美元|外币';
const SUMMARY = new RegExp('^(?:(?:' + SUMMARY_CONTEXT +
  ')*(?:小计|合计|总计|汇总)(?:金额|笔数|收入|支出)?|总收入|总支出|账单总览|期[初末]余额|上期余额|' +
  '本期账单金额|本期应还款(?:金额)?|共\\d+笔(?:记录|交易)?)(?=$|[:(¥$\\d])');
const PAGE_NUMBER = /^(?:第\d+页(?:[,/]?共\d+页)?|页码:\d+(?:\/\d+)?)$/;
const PAGE_FOOTER = /^(?:打印完毕|温馨提示(?:[:：]|$))/;
const POINTS = /^积分(?:奖励计划|交易明细|变动明细|汇总|总览)/;
const CMB_CREDIT_TITLE = /^(?:\d{4}(?:年\d{1,2}月[份度]?|[-/.]\d{1,2}))?招商银行信用卡(?:对)?[账帐]单/;
const MONTH_IN_TITLE = /(?<!\d)((?!0000)\d{4})(?:年(0?[1-9]|1[0-2])月(?!\d)|[-/.](0?[1-9]|1[0-2])(?![\d/.-]))/g;

function detailSection(key) {
  const match = /^(人民币|美元|港[元币]|欧元|日元|英镑|外币|[A-Z]{3})(?:账户)?交易明细(?:$|[:(（])/i.exec(key);
  if (!match) return null;
  const currency = currencyCode(match[1]) ?? currencyCode(key.match(/\(([^()]+)\)/)?.[1]);
  return { currency };
}

function lineEndsTable(line) {
  if (PAGE_FOOTER.test(line.key) || SUMMARY.test(line.key)) return true;
  let run = '';
  let right = -Infinity;
  for (const item of line.items) {
    run = item.x - right > FRAGMENT_GAP ? item.key : run + item.key;
    if (SUMMARY.test(run) || SUMMARY.test(item.key)) return true;
    right = item.right;
  }
  return false;
}

const ACCOUNT_LABEL = '(?:本方|本人|查询|交易|账单)?(?:银行卡号|借记卡号|信用卡号|储蓄卡号|卡号/账号|账号/卡号|(?:卡号|账号|账户)(?:尾号|[末后]四位)?|账户号)';
const ACCOUNT_VALUE = /^[\d*Xx×•●·…]+(?:[ \t-]+[\d*Xx×•●·…]+)*/u;
const ACCOUNT_SEPARATOR = /^[,;、/]\s*/u;
const MULTIPLE_ACCOUNTS = /多(?:张(?:银行卡|借记卡|信用卡|卡)|个账户|账户)|(?:合计|共计?|涉及|包含)(?:[2-9]|\d{2,})(?:张(?:银行卡|借记卡|信用卡|卡)|个账户)/;
const CARD_TAIL = /^(?:\d{0,18}[*Xx×•●·…]+)?\d{4}$/u;
const START_LABEL = '(?:(?:查询|交易)?(?:起始|开始)(?:日期|时间)|起始日|开始日)';
const END_LABEL = '(?:(?:查询|交易)?(?:截止|结束|终止)(?:日期|时间)|截止日|结束日)';
const PERIOD_LABEL = '(?:本期)?(?:账单周期|账单期间|账单区间|账单日期范围|起止(?:日期|时间)|(?:交易|查询|账单)(?:日期(?:范围)?|时间范围|期间|区间|起止日期))';
const DATE_PREFIX = '[:=]?(?:[\\[(])?';
const DATE_SUFFIX = '(?:[\\])])?';
const periodPattern = new RegExp(PERIOD_LABEL + DATE_PREFIX + '(' + DATE + ')' + DATE_SUFFIX +
  '(?:至|到|~|—|–|-)' + DATE_PREFIX + '(' + DATE + ')', 'g');
const startPattern = new RegExp(START_LABEL + DATE_PREFIX + '(' + DATE + ')', 'g');
const endPattern = new RegExp(END_LABEL + DATE_PREFIX + '(' + DATE + ')', 'g');
const leadingMetadata = new RegExp('^(?:' + ACCOUNT_LABEL + '|户名|账户名称|币种|币别|货币|打印日期|打印时间|' +
  START_LABEL + '|' + END_LABEL + '|' + PERIOD_LABEL + ')\\s*[:=]');

function accountIdentity(text) {
  const value = compact(text).replace(/-/g, '').replace(/[*Xx×•●·…]+/gu, '*');
  if (/^\d{4,34}$/.test(value)) {
    return { tail: value.slice(-4), prefix: value.slice(0, -4), full: value.length > 4 ? value : undefined };
  }
  const match = /^(\d*)\*(\d*)$/.exec(value);
  if (!match) return undefined;
  const [, prefix, suffix] = match;
  return prefix || suffix ? { prefix, tail: suffix.length >= 4 ? suffix.slice(-4) : undefined } : undefined;
}

function accountIdentities(text, suffixOnly) {
  const separate = text.trim().split(/\s+/u).flatMap(token => {
    const identity = accountIdentity(token);
    return identity && (identity.full || (identity.tail && (suffixOnly || /\D/u.test(token)))) ? [identity] : [];
  });
  if (separate.length) return separate;
  const grouped = accountIdentity(text);
  return grouped ? [grouped] : [];
}

function incompatibleAccounts(accounts) {
  const full = new Set(accounts.map(identity => identity.full).filter(Boolean));
  const tails = new Set(accounts.map(identity => identity.tail).filter(Boolean));
  // Shortening or masking one identifier can still describe the same account.
  const prefixes = accounts.map(identity => identity.prefix).sort((a, b) => b.length - a.length);
  return full.size > 1 || tails.size > 1 || prefixes.some(prefix => !prefixes[0].startsWith(prefix));
}

function readCardTail(value, pieces, metadata) {
  if (placeholder(value)) return undefined;
  const text = compact(value);
  if (CARD_TAIL.test(text) && !pieces.some(item => item.ambiguous)) return text.slice(-4);
  metadata.uncertainTail = true;
  const tokens = normalized(value).split(/[\s,;、/]+/u);
  if (tokens.length > 1 && tokens.every(token => CARD_TAIL.test(token))) {
    if (incompatibleAccounts(tokens.map(accountIdentity))) metadata.multiple = true;
  }
  return undefined;
}

function readMetadata(line, metadata) {
  const accounts = new RegExp('(?:^|[\\s,;])' + ACCOUNT_LABEL + '\\s*[:=]\\s*', 'g');
  for (const label of line.text.matchAll(accounts)) {
    let rest = line.text.slice(label.index + label[0].length);
    while (true) {
      const value = ACCOUNT_VALUE.exec(rest)?.[0];
      if (!value) break;
      metadata.accounts.push(...accountIdentities(value, /尾号|[末后]四位/.test(label[0])));
      const separator = ACCOUNT_SEPARATOR.exec(rest.slice(value.length).trimStart())?.[0];
      if (!separator) break;
      rest = rest.slice(value.length).trimStart().slice(separator.length);
    }
  }
  if (MULTIPLE_ACCOUNTS.test(line.key)) metadata.multiple = true;

  function addDay(days, text) {
    const day = isoDay(text);
    if (day) days.add(day);
    else metadata.invalidPeriod = true;
  }
  for (const match of line.key.matchAll(periodPattern)) {
    addDay(metadata.starts, match[1]);
    addDay(metadata.ends, match[2]);
  }
  for (const match of line.key.matchAll(startPattern)) addDay(metadata.starts, match[1]);
  for (const match of line.key.matchAll(endPattern)) addDay(metadata.ends, match[1]);
}

function summarizeMetadata(metadata, rows, warnings) {
  const observed = new Set(rows.map(row => row.account_tail).filter(Boolean));
  const declared = new Set(metadata.accounts.map(identity => identity.tail).filter(Boolean));
  const tails = new Set([...observed, ...declared]);
  const multiple = metadata.multiple || tails.size > 1 || incompatibleAccounts(metadata.accounts);
  if (multiple) warnings.add('multiple_accounts');
  const account_tail = !multiple && !metadata.uncertainTail && tails.size === 1 &&
    (declared.size > 0 || rows.every(row => row.account_tail)) ? tails.values().next().value : undefined;

  const period_start = metadata.starts.values().next().value;
  const period_end = metadata.ends.values().next().value;
  const conflict = metadata.invalidPeriod || metadata.starts.size > 1 || metadata.ends.size > 1 ||
    Boolean(period_start && period_end && period_start > period_end);
  if (conflict) warnings.add('conflicting_period');

  return {
    ...(account_tail && { account_tail }),
    ...(!conflict && period_start && { period_start }),
    ...(!conflict && period_end && { period_end }),
  };
}

function mapLine(line, layout, format) {
  const cells = new Map();
  const items = line.items.map(item => {
    const entry = { ...item, ...columnFor(item, layout, format) };
    if (entry.column) {
      const key = entry.column.key;
      if (!cells.has(key)) cells.set(key, []);
      cells.get(key).push(entry);
    }
    return entry;
  });
  return { ...line, items, cells };
}

function findAnchor(line, format) {
  const get = key => cellText(line.cells.get(key));
  const date = get(format.date);
  const hasDate = dateMatches(date, format.dateStyle);
  const hasAmount = format.amounts.some(key => !placeholder(get(key)));
  const hasOtherDate = format.otherDate && dateMatches(get(format.otherDate), format.dateStyle);
  const hasTime = clockTime.test(compact(get('记账时间') || get('交易时间')));
  const debitEvidence = hasTime || (hasAmount && Boolean(
    currencyCode(get(format.currency)) || (get('余额') || get('联机余额') || get('本次余额'))));

  let key = format.date;
  if (format.serial) {
    if (!/^\d*[1-9]\d*$/.test(compact(get(format.serial))) || !(hasDate || debitEvidence)) return null;
    key = format.serial;
  } else if (!hasDate) {
    if (hasOtherDate && (date || hasAmount || line.cells.size >= 3)) key = format.otherDate;
    else if (!(date && debitEvidence && !format.otherDate)) return null;
  }

  const pieces = line.cells.get(key);
  return {
    line, y: line.y, height: Math.max(1, ...pieces.map(item => item.height)),
    order: Math.min(...pieces.map(item => item.index)), cells: new Map(),
    issue: hasDate ? undefined : 'invalid_date',
  };
}

function attach(row, item) {
  if (!item.column || item.ambiguous) row.layoutIssue = true;
  if (!item.column) return;
  const key = item.column.key;
  if (!row.cells.has(key)) row.cells.set(key, []);
  row.cells.get(key).push(item);
}

function geometricRow(item, anchors, id) {
  let nearest;
  let distance = Infinity;
  for (const row of anchors) {
    const offset = item.y - row.y;
    const below = id === 'boc_debit' ? row.height + 1 : id === 'boc_credit' ? item.height + 2 : 1;
    const above = row.height + (id === 'boc_credit' ? 2 : 1);
    if (offset < -below || offset > above) continue;
    if (Math.abs(offset) < distance) {
      distance = Math.abs(offset);
      nearest = row;
    }
  }
  return nearest;
}

function tableRows(lines, layout, sectionCurrency, reused, metadata, warnings) {
  const { id, columns } = layout;
  const format = formats[id];
  const mapped = lines.map(line => mapLine(line, layout, format));
  const anchors = mapped.map(line => findAnchor(line, format)).filter(Boolean);
  const byLine = new Map(anchors.map(row => [row.line.index, row]));
  const inStream = [...anchors].sort((a, b) => a.order - b.order);

  const items = mapped.flatMap(line => line.items).sort((a, b) => a.index - b.index);
  let current = -1;
  for (const item of items) {
    let row = byLine.get(item.line);
    if (!row && format.mode === 'stream') {
      while (inStream[current + 1]?.order <= item.index) current++;
      const prior = inStream[current];
      if (prior && item.y <= prior.y + LINE_TOLERANCE && prior.y - item.y <= Math.max(48, prior.height * 5)) row = prior;
    } else if (!row && item.column) {
      row = geometricRow(item, anchors, id);
    }
    if (row) attach(row, item);
  }

  return inStream.map(row => {
    const raw = new Map(columns.map(({ key }) => [key, cellText(row.cells.get(key))]));
    const amounts = format.amounts.map(key => raw.get(key)).filter(value => !placeholder(value));
    const otherAmount = raw.get(format.otherAmount);
    const ambiguousAmount = !amounts.length || amounts.some(value => !amountTextIsClear(value)) ||
      (!placeholder(otherAmount) && !amountTextIsClear(otherAmount));
    const tailText = raw.get(format.tail);
    const tail = readCardTail(tailText, row.cells.get(format.tail), metadata);
    const uncertainLayout = row.layoutIssue || layout.incomplete || (reused && format.mode === 'stream') ||
      (!placeholder(tailText) && !tail);
    const issue = uncertainLayout ? 'ambiguous_layout' : ambiguousAmount ? 'ambiguous_amount' : row.issue;
    const currency = id === 'cmb_credit' ? 'CNY' : currencyCode(raw.get(format.currency)) ?? sectionCurrency;
    if (sectionCurrency === null) warnings.add('unknown_section_currency');
    return {
      order: row.order,
      y: row.y,
      cells: Object.fromEntries(columns.map(({ key, raw: name }) => [name, raw.get(key)])),
      ...(tail && { account_tail: tail }),
      ...(currency && { currency }),
      ...(issue && { issue }),
    };
  });
}

/**
 * Extract PDF.js text layers. Rows follow the page's text stream. Locations
 * number visible detail rows from the top of each page, including review rows.
 * Cell keys retain the printed headers.
 */
export function extractBankPdfRows(pages, template = 'auto') {
  if (!Array.isArray(pages) || Array.from(pages).some(page => !Array.isArray(page)) ||
      (template !== 'auto' && !bankPdfTemplates.includes(template))) throw unsupported();

  const sheets = pages.map(readLines);
  const titledCmbDebit = sheets.some(lines => lines.some(line =>
    /^招商银行(?:一卡通|储蓄卡|借记卡|(?:个人)?(?:账户)?交易(?:流水|明细))/.test(line.key)));
  const detected = new Set();
  for (const lines of sheets) {
    for (const line of lines) {
      for (const id of bankPdfTemplates) {
        const layout = findLayout(line, id, titledCmbDebit);
        if (!layout) continue;
        detected.add(id);
        line.layout = layout;
      }
    }
  }
  const [id] = detected;
  if (detected.size !== 1 || (template !== 'auto' && id !== template)) throw unsupported();

  const scopedCredit = id === 'boc_credit' && sheets.some(lines => lines.some(line => detailSection(line.key)));
  let inDetails = !scopedCredit;
  let sectionCurrency;
  let carried;

  const warnings = new Set();
  const metadata = { accounts: [], starts: new Set(), ends: new Set() };
  const statementMonths = new Set();
  const rows = [];
  for (const [pageIndex, lines] of sheets.entries()) {
    const firstHeader = lines.findIndex(line => line.layout);
    const continuesBeforeHeader = id === 'boc_credit' && firstHeader > 0 &&
      lines.slice(0, firstHeader).some(line => detailSection(line.key));
    let active = inDetails && (firstHeader < 0 || continuesBeforeHeader) ? carried : undefined;
    let region = [];
    const pageRows = [];

    function endRegion() {
      if (active && region.length) {
        pageRows.push(...tableRows(region, active, sectionCurrency, firstHeader < 0, metadata, warnings));
      }
      active = undefined;
      region = [];
    }

    for (const line of lines) {
      if (line.layout) {
        endRegion();
        carried = line.layout;
        if (inDetails) active = carried;
        continue;
      }

      if (PAGE_NUMBER.test(line.key)) continue;
      if (id === 'cmb_credit' && CMB_CREDIT_TITLE.test(line.key)) {
        for (const [, year, chineseMonth, numericMonth] of line.key.matchAll(MONTH_IN_TITLE)) {
          statementMonths.add(year + '-' + (chineseMonth ?? numericMonth).padStart(2, '0'));
        }
        readMetadata(line, metadata);
        continue;
      }

      const section = id === 'boc_credit' ? detailSection(line.key) : null;
      if (section || POINTS.test(line.key)) {
        endRegion();
        if (id === 'boc_credit') {
          inDetails = Boolean(section);
          sectionCurrency = section ? section.currency ?? null : undefined;
          if (inDetails && (firstHeader < 0 || line.index > firstHeader)) active = carried;
        }
        continue;
      }

      if (lineEndsTable(line)) {
        endRegion();
        continue;
      }

      if (!active || leadingMetadata.test(line.text)) {
        readMetadata(line, metadata);
        if (region.length) endRegion();
        continue;
      }
      region.push(line);
    }
    endRegion();
    const visibleRow = new Map([...pageRows].sort((a, b) => b.y - a.y || a.order - b.order)
      .map((row, index) => [row.order, index + 1]));
    pageRows.sort((a, b) => a.order - b.order);
    for (const { order, y, ...row } of pageRows) {
      rows.push({ ...row, location: { page: pageIndex + 1, row: visibleRow.get(order) } });
    }
  }
  const info = summarizeMetadata(metadata, rows, warnings);
  if (info.account_tail && metadata.accounts.some(identity => identity.tail === info.account_tail)) {
    for (const row of rows) row.account_tail ??= info.account_tail;
  }
  const statement_month = statementMonths.size === 1 && !metadata.starts.size && !metadata.ends.size &&
    !metadata.invalidPeriod ? statementMonths.values().next().value : undefined;
  return { template: id, rows, ...info, ...(statement_month && { statement_month }),
    ...(warnings.size && { warnings: [...warnings] }) };
}
