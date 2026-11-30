import {parseMoney} from './domain.mjs';
import {bankPdfTemplates, extractBankPdfRows} from './bank-pdf-templates.mjs';

export const bankStatementTemplates = Object.freeze(['auto',...bankPdfTemplates,'bocom_credit']);
const bankNames = {
  abc:/农业银行|农行|\babc\b/i, boc:/中国银行|中行|\bboc\b/i,
  bocom:/交通银行|交行|\bbocom\b/i, cmb:/招商银行|招行|\bcmb\b/i,
  other:/建设银行|建行|工商银行|工行|兴业银行|浦发银行|中信银行|邮储银行|平安银行|广发银行|民生银行|光大银行|华夏银行|汇丰银行/,
};
const bankLabel = {abc:'中国农业银行',boc:'中国银行',bocom:'交通银行',cmb:'招商银行'};
const clean = value => typeof value === 'string' ? value.normalize('NFKC').trim() : '';
const exactHeader = value => clean(value).replace(/\s/g,'');
const tailOf = value => clean(value).match(/(?:^|[\s*•●…]|\d)(\d{4})$/)?.[1];

function bankError(code, safeMessage) {
  return Object.assign(new Error(safeMessage), {code, safeMessage});
}

function validDay(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value ?? '')) return null;
  const day = new Date(value + 'T00:00:00Z');
  return Number.isFinite(+day) && day.toISOString().slice(0,10) === value ? value : null;
}

function resolveDay(value, period) {
  const date = clean(value);
  const full = /^(\d{4})(\d{2})(\d{2})$/.exec(date) ??
    /^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?$/.exec(date);
  if (full) return validDay(`${full[1]}-${full[2].padStart(2,'0')}-${full[3].padStart(2,'0')}`);
  const partial = /^(\d{1,2})[-/.月](\d{1,2})日?$/.exec(date);
  if (!partial) return null;
  const month = partial[1].padStart(2,'0'), day = partial[2].padStart(2,'0');
  const start = period.start, end = period.end;
  if (start && end) {
    const first = Number(start.slice(0,4)), last = Number(end.slice(0,4));
    if (last - first > 1) return null;
    const matches = [...new Set([first,last])].map(year => validDay(`${year}-${month}-${day}`))
      .filter(candidate => candidate && candidate >= start && candidate <= end);
    if (matches.length === 1) return matches[0];
  }
  // A printed statement month can establish the year for entries from that month.
  const billing = period.statement_month;
  return /^\d{4}-\d{2}$/.test(billing ?? '') && billing.slice(5) === month
    ? validDay(`${billing}-${day}`) : null;
}

function clockTime(value) {
  const time = clean(value).replace(/^(\d{2})(\d{2})(\d{2})$/,'$1:$2:$3');
  return /^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(time) ? time : null;
}

function currency(value) {
  const input = clean(value).toUpperCase();
  if (/^(?:CNY|RMB|人民币|人民币元|¥)$/.test(input)) return 'CNY';
  return input || null;
}

function amount(value) {
  const input = clean(value).replace(/[−–]/g,'-');
  const found = /^([+-]?)(CNY|RMB|人民币|[A-Z]{3}|¥)?\s*([+-]?)(\d{1,3}(?:,\d{3})+|\d+)(\.\d{1,2})?(?:\s*(元|CR|DR))?$/i.exec(input);
  if (!found || (found[1] && found[3])) return {minor:null,currency:null,explicitSign:false};
  const whole = found[4].replace(/,/g,'').replace(/^0+(?=\d)/,'');
  try {
    const minor = parseMoney((found[1] === '-' || found[3] === '-' ? '-' : '') + whole + (found[5] ?? ''));
    const marker = found[6]?.toUpperCase();
    return {minor, currency:currency(found[2] ?? (marker === '元' ? '人民币' : '')),
      explicitSign:Boolean(found[1] || found[3]), direction:marker === 'CR' ? 'in' : marker === 'DR' ? 'out' : null};
  } catch {
    return {minor:null,currency:null,explicitSign:false};
  }
}

function rawColumns(cells) {
  const values = new Map(Object.entries(cells ?? {}).map(([label,value]) => [exactHeader(label),clean(value)]));
  return (...keys) => keys.map(key => values.get(key)).find(Boolean) ?? '';
}

const repayment = /还款|还贷|偿还|约定扣款/;
const reversal = /退款|退货|退回|退单|退费|消费撤销/;
const corrections = /冲正|差错调整|账单转分期|分期本金|分期入账|余额调整/;

function movement(read, template, memo) {
  if (template === 'boc_credit') {
    const incoming = amount(read('存入','收入','贷方发生额'));
    const outgoing = amount(read('支出','借方发生额'));
    if (Boolean(incoming.minor) === Boolean(outgoing.minor)) return {minor:null,direction:null};
    return incoming.minor ? {...incoming,direction:'in'} : {...outgoing,direction:'out'};
  }
  const selected = template === 'bocom_credit' ? read('入账币种/金额','记账币种/金额','入账金额')
    : template === 'cmb_credit' ? read('人民币金额','入账人民币金额')
      : read('交易金额','金额','发生额');
  const result = amount(selected);
  if (result.minor === null) return result;
  if (template === 'cmb_credit') return {...result,direction:result.minor < 0 ? 'in' : 'out'};
  if (template === 'bocom_credit') {
    const direction = result.direction ?? (result.minor < 0 || repayment.test(memo) || reversal.test(memo) ? 'in' : 'out');
    return {...result,direction};
  }
  const marker = read('借贷','借贷标志','收支方向','收支');
  const declared = /^(?:贷|贷cr|cr|收入|入账)$/i.test(marker) ? 'in'
    : /^(?:借|借dr|dr|支出|出账)$/i.test(marker) ? 'out' : null;
  const direction = result.explicitSign ? (result.minor < 0 ? 'out' : 'in') : null;
  const stated = declared ?? result.direction;
  return {...result,direction:(marker && !declared) || (stated && direction && stated !== direction)
    ? null : stated ?? direction ?? 'in'};
}

function transactionType(memo, direction, credit) {
  if (!direction || corrections.test(memo)) return null;
  if (repayment.test(memo)) return credit ? (direction === 'in' ? 'transfer' : null)
    : direction === 'out' ? 'liability_payment' : null;
  if (reversal.test(memo)) return direction === 'in' ? 'refund' : null;
  if (/银证转账|证银转账|银行转证券|证券转银行|银转证|证转银|本人互转|同名转账|存取现|现金存入|现金支取|ATM取现|ATM存款/.test(memo)) return 'transfer';
  if (/理财申购|基金申购|基金认购/.test(memo)) return direction === 'out' ? 'buy' : null;
  if (/理财赎回|基金赎回/.test(memo)) return direction === 'in' ? 'sell' : null;
  if (/手续费|服务费|年费|利息费/.test(memo)) return direction === 'out' ? 'expense' : null;
  if (/结息|利息|分红|股息|红利/.test(memo)) return direction === 'in' ? 'income' : 'expense';
  if (direction === 'in') return /工资|薪酬|代发薪|奖金|补贴/.test(memo) ? 'income' : null;
  if (/充值|提现|代收代付|转账|汇款|代扣|调整|预授权|分期|取现|现金转出/.test(memo)) return null;
  if (credit && clean(memo)) return 'expense';
  return /消费|购物|刷卡|快捷支付|商户支付|消费支付|水电费|燃气费/.test(memo) ? 'expense' : null;
}

function normalizeRow(row, table, period) {
  const read = rawColumns(row.cells);
  const description = read('交易摘要','交易描述','交易说明','交易名称','摘要');
  const note = read('附言','交易附言','客户摘要');
  const memo = [read('交易类型','业务类型'),description,note].filter(Boolean).join(' ');
  const booking = resolveDay(read('记账日期','银行记账日','记账日','入账日'),period);
  const displayedDate = read('交易日期','交易日','发生日期');
  const transactionDate = resolveDay(displayedDate,period);
  const date = transactionDate ?? booking;
  const timeText = read('交易时间','记账时间');
  const time = clockTime(timeText);
  const info = movement(read,table.template,memo);
  const credit = table.template.endsWith('_credit');
  const explicitCurrency = currency(read('货币','币别','币种','入账币种'));
  // The CMB credit amount is explicitly denominated in renminbi. ABC's domestic
  // debit format has no currency column. Other formats need their stated basis.
  const defaultCurrency = ['abc_debit','cmb_credit','bocom_debit'].includes(table.template) ? 'CNY' : null;
  const bookedCurrency = info.currency ?? explicitCurrency ?? currency(row.currency) ?? defaultCurrency;
  const currencyConflict = info.currency && explicitCurrency && info.currency !== explicitCurrency;
  const amount_minor = bookedCurrency === 'CNY' && !currencyConflict && info.minor !== null ? Math.abs(info.minor) : null;
  const type = transactionType(memo,info.direction,credit);
  const balance = !credit && bookedCurrency === 'CNY' ? amount(read('联机余额','本次余额','余额','账户余额')).minor : null;
  const printTail = tailOf(row.account_tail) ?? tailOf(read('卡号末四位','卡号后四位','借记卡号','银行卡号'));
  const reference = read('日志号','交易流水号','银行流水号','交易编号','交易参考号');
  const id = date && reference && !/[*•…]/.test(reference) && reference.length <= 120 ? `${date}:${reference}` : null;
  const review = [
    row.issue,
    !date && '账单日期的年份或日期范围待核实',
    date && displayedDate && !transactionDate && '交易日待核实，已识别记账日',
    timeText && !time && '交易时间待核实',
    date && ((period.start && date < period.start) || (period.end && date > period.end)) && '日期超出本次账单期间',
    (bookedCurrency !== 'CNY' || currencyConflict) && '银行入账币种待核实，当前台账按人民币分记账',
    (!amount_minor || !info.direction) && '金额或收支方向待核实',
    !type && '资金用途待核实',
  ].filter(Boolean).join('。');
  const location = {...row.location,...(time && {displayed_time:time,time_precision:time.length === 5 ? 'minute' : 'second'})};
  return {location, occurred_at:date && time?.length === 8 ? `${date}T${time}+08:00` : date,
    amount_minor,type,direction:info.direction ?? null,
    merchant:read('对手信息','对方账户名','对方户名','交易商户','交易商户名称') || null,
    description:description || read('交易类型','业务类型') || null,note:note || null,
    ...(id ? {[type === 'refund' ? 'refund_id' : 'transaction_id']:id} : {}),
    state:review ? 'review' : 'active',...(review && {review}),
    raw:{cells:row.cells,currency:bookedCurrency,booking_date:booking,account_tail:printTail??null,
      ...(Number.isSafeInteger(balance) && {balance_after_minor:balance})},
  };
}

function balanceCheck(rows) {
  const dates = rows.map(row => row.occurred_at?.slice(0,10) ?? '');
  const ascending = dates.every((date,i) => !i || date >= dates[i-1]);
  const descending = dates.every((date,i) => !i || date <= dates[i-1]);
  if (ascending === descending) return {status:'unavailable',pairs:0,mismatches:0};
  const ordered = ascending ? rows : [...rows].reverse();
  let pairs = 0, mismatches = 0;
  for (let i = 1; i < ordered.length; i++) {
    const before = ordered[i-1], current = ordered[i];
    const start = before.raw.balance_after_minor, end = current.raw.balance_after_minor;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || !current.amount_minor || !current.direction ||
        before.raw.account_tail !== current.raw.account_tail) continue;
    pairs++;
    if (BigInt(end) - BigInt(start) !== BigInt(current.amount_minor) * (current.direction === 'in' ? 1n : -1n)) {
      mismatches++;
      current.state = 'review';
      current.review = [current.review,'相邻两笔的余额变化与此笔金额不符'].filter(Boolean).join('。');
    }
  }
  return {status:pairs ? (mismatches ? 'review' : 'matched') : 'unavailable',pairs,mismatches};
}

async function pdfPages(bytes) {
  const {getDocument} = await import('unpdf/pdfjs');
  const task = getDocument({data:bytes.slice(),isEvalSupported:false,useSystemFonts:false,useWorkerFetch:false,
    enableXfa:false,disableFontFace:true,isOffscreenCanvasSupported:false,stopAtErrors:true,maxImageSize:16_777_216,verbosity:0});
  try {
    const pdf = await task.promise;
    if (pdf.numPages > 100) throw bankError('bank_statement_page_limit','这份银行 PDF 超过 100 页，请按日期分段导出。');
    const pages = [];
    let textItems = 0;
    for (let index = 1; index <= pdf.numPages; index++) {
      const page = await pdf.getPage(index);
      const {items} = await page.getTextContent();
      textItems += items.length;
      if (items.length > 40_000 || textItems > 160_000) throw bankError('bank_statement_page_limit','银行 PDF 文字过多，请分段导出。');
      pages.push(items);
      page.cleanup();
    }
    return pages;
  } catch (error) {
    if (error.safeMessage) throw error;
    if (error.name === 'PasswordException') throw bankError('bank_statement_password_required','请先在本机解密银行 PDF，再上传已解密的文件。');
    throw bankError('bank_statement_pdf_invalid','无法读取这份银行 PDF，请重新从银行导出电子版账单。');
  } finally {
    await task.destroy().catch(() => {});
  }
}

export async function parseBankStatement(bytes,{filename, mime_type, bank_template='auto', period_start, period_end} = {}) {
  if (!bankStatementTemplates.includes(bank_template)) throw bankError('bank_statement_template_unsupported','未识别银行账单模板。');
  const header = new TextDecoder('latin1').decode(bytes.subarray(0,1024));
  const isPdf = header.includes('%PDF-');
  const isEml = /\.eml$/i.test(filename ?? '') || mime_type === 'message/rfc822';
  if (!isPdf && !isEml) throw bankError('bank_statement_file_unsupported','银行自动导入读取电子版 PDF 或交通银行信用卡 EML。');
  if ((isPdf && bank_template === 'bocom_credit') || (!isPdf && !['auto','bocom_credit'].includes(bank_template))) {
    throw bankError('bank_statement_format_mismatch','银行模板与文件格式不一致，请核对上传文件。');
  }
  const table = isPdf
    ? extractBankPdfRows(await pdfPages(bytes),bank_template)
    : await (await import('./bank-eml-template.mjs')).extractBankEmlRows(bytes,bank_template);
  if (!table.rows?.length) throw bankError('bank_statement_no_rows','没有找到逐笔明细，请上传包含交易页的银行原件。');
  const period = {start:validDay(table.period_start) ?? period_start, end:validDay(table.period_end) ?? period_end,
    statement_month:table.statement_month};
  const rows = table.rows.map(row => normalizeRow(row,table,period));
  const seen = rows.map(row => row.occurred_at?.slice(0,10)).filter(Boolean).sort();
  if (!seen.length) throw bankError('bank_statement_period_required','账单交易日缺少年份，请补充账单的开始和结束日期后预览。');
  const balance_check = balanceCheck(rows);
  return {template:table.template,account_tail:tailOf(table.account_tail),rows,coverage:{
    bank_template:table.template,source_label:bankLabel[table.template.split('_')[0]],
    source_format:isPdf ? 'pdf' : 'eml',declared_start:period.start??null,declared_end:period.end??null,
    observed_start:seen[0],observed_end:seen.at(-1),complete:false,balance_check,
    ...(table.warnings?.length && {warnings:table.warnings}),
  }};
}

export function bindBankStatementAccount(parsed, meta, accounts) {
  const active = accounts.filter(account => account.status !== 'inactive');
  const expectedBank = parsed.template.split('_')[0];
  const credit = parsed.template.endsWith('_credit');
  const observedTails = new Set([parsed.account_tail,...parsed.rows.map(row=>row.raw.account_tail)].filter(Boolean));
  const sourceInfo = account => [account.institution,account.name,account.kind,account.type].map(clean).join(' ');
  const accountTail = account => tailOf(account.last4 ?? account.account_last4 ?? account.card_last4) ??
    clean(account.name).match(/(?:尾号|末四位|后四位)\D{0,5}(\d{4})(?!\d)/)?.[1];
  const matchesKind = account => {
    const info = sourceInfo(account);
    return credit ? !/借记卡|储蓄卡|debit/i.test(info) : !/信用卡|贷记卡|credit/i.test(info);
  };
  const chosen = meta.account_id ?? (active.some(account => account.id === meta.source_account) ? meta.source_account : null);
  const matches = active.filter(account => chosen ? account.id === chosen
    : parsed.account_tail && observedTails.size === 1 && parsed.account_tail === accountTail(account) &&
      bankNames[expectedBank].test(sourceInfo(account)) && matchesKind(account));
  if (matches.length !== 1) throw bankError('bank_statement_account_required','请指定这份银行账单对应的已登记账户。');
  const account = matches[0];
  const conflicting = Object.entries(bankNames).some(([bank, name]) => bank !== expectedBank && name.test(sourceInfo(account)));
  if (conflicting || /支付宝|财付通|微信|证券账户|券商账户/.test(sourceInfo(account)) ||
      !matchesKind(account) || (meta.scope && meta.scope !== account.ownership)) {
    throw bankError('bank_statement_account_mismatch','账单银行、卡种或归属与所选账户不一致，请核对。');
  }
  const tail = accountTail(account);
  if (parsed.coverage.warnings?.includes('multiple_accounts') || observedTails.size > 1 ||
      (tail && observedTails.size && !observedTails.has(tail))) {
    throw bankError('bank_statement_account_mismatch','原件的卡号尾号有冲突，请按对应账户分别上传。');
  }
  return {...meta,account_id:account.id,source_account:account.id,scope:account.ownership};
}
