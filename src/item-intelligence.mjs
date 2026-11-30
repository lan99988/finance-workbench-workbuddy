import { allocateShares, parseMoney } from './domain.mjs';

const PRODUCT_NAMES = [
  ['consumable', /蛋白粉|洗发水|洗发露|牙膏|洗衣液|沐浴露|纸巾|湿巾|维生素|咖啡豆|矿泉水/u],
  ['durable', /耳机|笔记本电脑|平板电脑|手机|显示器|相机|跑鞋|冲锋衣|哑铃|电饭煲|机械键盘|黄金|金条/u],
];
const GENERIC_DESCRIPTION = /支付完成|支付成功|交易成功|^成功$|^完成$|旗舰店|专卖店|便利店|超市|有限[责公]|公司|商户|店铺|门店|商城|订单|网购|微信支付|支付宝|收款|付款|扣款|消费|^商品$|店$/u;
const QUANTITY = /(?:\s*[×xX*]\s*|\s+|(?<=[^\d.]))(\d+)\s*(件|个|瓶|袋|盒|包|份|双|台|副|支|片|册)?$/u;
const SPECIFICATION = /(\d+(?:\.\d+)?)\s*(千克|公斤|毫升|克|升|kg|ml|g|l)$/iu;
const CANONICAL_UNIT = { 千克: 'g', 公斤: 'g', kg: 'g', 克: 'g', 毫升: 'ml', 升: 'ml', l: 'ml' };
const UNIT_MULTIPLIER = { 千克: 1000, 公斤: 1000, kg: 1000, 升: 1000, l: 1000 };

/**
 * Extract one explicitly named product from a bill description. The original description
 * is evidence. Missing quantities, units and product kind are null. The result supplies
 * no payment or verification. An ambiguous description returns only status and evidence.
 * @param {string} description
 * @returns {{status:'identified',name:string,kind:'durable'|'consumable'|null,quantity:number|null,unit:string|null,spec_quantity:number|null,spec_unit:string|null,evidence:string}|{status:'needs_review',evidence:string|null}}
 */
export function inferProduct(description) {
  const evidence = typeof description === 'string' && description.trim() ? description : null;
  const unresolved = { status: 'needs_review', evidence };
  if (!evidence) return unresolved;
  let name = evidence.normalize('NFKC').trim();
  const label = /^(?:商品(?:名称)?\s*[:：]\s*|购买\s*[:：]?\s*|购入\s*[:：]?\s*)/u.exec(name);
  if (label) name = name.slice(label[0].length);
  if (GENERIC_DESCRIPTION.test(name) || /[+,，、/;&；\n\r￥¥]|以及|等\d*\s*(?:件|种)/u.test(name)) return unresolved;

  let quantity = null;
  let unit = null;
  const count = QUANTITY.exec(name);
  if (count && (count[2] || /[×xX*]/u.test(count[0]))) {
    quantity = Number(count[1]);
    if (!Number.isSafeInteger(quantity) || quantity < 1) return unresolved;
    unit = count[2] ?? null;
    name = name.slice(0, count.index).trim();
  }
  let spec_quantity = null;
  let spec_unit = null;
  const specification = SPECIFICATION.exec(name);
  if (specification) {
    const spec = specification[2].toLowerCase();
    spec_quantity = Number(specification[1]) * (UNIT_MULTIPLIER[spec] ?? 1);
    if (!Number.isFinite(spec_quantity) || spec_quantity <= 0) return unresolved;
    spec_unit = CANONICAL_UNIT[spec] ?? spec;
    name = name.slice(0, specification.index).trim();
  }
  const describedProducts = name.split(/[和与及]/u)
    .filter(part => PRODUCT_NAMES.some(([, pattern]) => pattern.test(part)));
  if (describedProducts.length > 1) return unresolved;
  const kind = PRODUCT_NAMES.find(([, pattern]) => pattern.test(name))?.[0] ?? null;
  if ((!label && !kind) || !/[\p{L}]/u.test(name) || /\s+和\s+|\s+与\s+/u.test(name)) return unresolved;
  return { status: 'identified', name, kind, quantity, unit, spec_quantity, spec_unit, evidence };
}


const nonnegativeInteger = value => Number.isSafeInteger(value) && value >= 0;
const positive = value => Number.isFinite(value) && value > 0;
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

function minor(value, field) {
  if (!nonnegativeInteger(value)) throw new RangeError(field + ' must be a nonnegative integer in cents');
  return BigInt(value);
}

function safeNumber(value) {
  const number = Number(value);
  if (!Number.isSafeInteger(number)) throw new RangeError('Result exceeds safe integer range');
  return number;
}

/**
 * @typedef {{line_id:string, paid_minor?:number|null, base_minor?:number|null, verified?:boolean}} OrderLine
 * @param {{paid_minor:number,lines:OrderLine[]}} order
 * Amounts are nonnegative safe integers. A unique, nonempty line_id breaks remainder ties
 * in ascending code-unit order. Callers provide trusted paid and base amounts. Explicitly
 * unverified rows block allocation of the remaining balance. A sole unresolved trusted
 * row may take the remaining amount. With multiple rows every unresolved base is needed.
 * @returns {{status:'allocated'|'needs_review',unallocated_minor:number,missing:string[],lines:{line_id:string,paid_minor:number|null,basis:'verified'|'order_balance'|'largest_remainder'|null}[]}}
 */
export function allocateOrderLines({ paid_minor, lines }) {
  const orderPaid = minor(paid_minor, 'paid_minor');
  const ids = new Set();
  const results = lines.map(({ line_id, paid_minor: paid, base_minor, verified }) => {
    if (typeof line_id !== 'string' || !line_id.trim() || ids.has(line_id)) {
      throw new TypeError('Each line needs a unique line_id');
    }
    ids.add(line_id);
    const trusted = verified !== false;
    const knownPaid = trusted && paid != null ? minor(paid, 'line paid_minor') : null;
    return {
      line_id, trusted, paid: knownPaid,
      weight: trusted && base_minor != null ? minor(base_minor, 'base_minor') : null,
      basis: knownPaid === null ? null : 'verified',
    };
  });
  const known = results.reduce((sum, line) => sum + (line.paid ?? 0n), 0n);
  const remaining = orderPaid - known;
  const open = results.filter(line => line.paid === null);
  const missing = [];
  let unallocated = remaining;

  if (remaining < 0n || (remaining > 0n && !open.length && results.length)) {
    missing.push('line_amount_conflict');
    for (const line of results) Object.assign(line, { paid: null, basis: null });
    unallocated = orderPaid;
  } else if (!results.length || open.some(line => !line.trusted)) {
    missing.push('allocation_basis');
  } else if (open.length === 1 || (open.length > 1 && remaining === 0n)) {
    for (const line of open) Object.assign(line, { paid: remaining, basis: 'order_balance' });
    unallocated = 0n;
  } else if (open.length > 1) {
    const totalWeight = open.reduce((sum, line) => sum + (line.weight ?? 0n), 0n);
    if (!totalWeight || open.some(line => line.weight === null)) {
      missing.push('allocation_basis');
    } else {
      const ranked = open.map(line => {
        const numerator = remaining * line.weight;
        line.paid = numerator / totalWeight;
        line.basis = 'largest_remainder';
        unallocated -= line.paid;
        return { line, remainder: numerator % totalWeight };
      });
      ranked.sort((a, b) => compare(b.remainder, a.remainder) || compare(a.line.line_id, b.line.line_id));
      for (const entry of ranked.slice(0, Number(unallocated))) entry.line.paid += 1n;
      unallocated = 0n;
    }
  }

  return {
    status: missing.length ? 'needs_review' : 'allocated',
    unallocated_minor: Number(unallocated),
    missing,
    lines: results.map(({ line_id, paid, basis }) => ({ line_id, paid_minor: paid === null ? null : Number(paid), basis })),
  };
}


/**
 * Verified purchase rows supply structured product facts and the allocated line total.
 * L3 requires ¥500 per item and a known resale market. L2 requires ¥200 per item and at
 * least six months of use. A confirmed L2/L3 exception applies to durable products.
 * Unit rates are in cents per declared purchase unit or specification unit and can
 * contain fractional cents. A specification describes the contents of one purchase unit.
 * @param {{verified:boolean,kind?:'service'|'daily'|'consumable'|'durable',paid_minor?:number,quantity?:number,unit?:string,spec_quantity?:number,spec_unit?:string,expected_life_months?:number,reasonable_resale?:boolean,ownership_confirmed?:boolean,exception?:{confirmed:boolean,level:'L2'|'L3'}}} product
 * @returns {{level:'L0'|'L1'|'L2'|'L3'|null,candidate:boolean,unit_cost_minor:number|null,unit:string|null,spec_unit_cost:{amount_minor:number,unit:string}|null,missing:string[]}}
 */
export function classifyProduct(product) {
  const result = {
    level: null, candidate: false, unit_cost_minor: null, unit: null,
    spec_unit_cost: null, missing: [],
  };
  if (product?.verified !== true) {
    result.missing.push('product_verification');
    return result;
  }

  const { kind, paid_minor, quantity, unit, spec_quantity, spec_unit, expected_life_months,
    reasonable_resale, ownership_confirmed, exception } = product;
  const knownPaid = nonnegativeInteger(paid_minor);
  const knownQuantity = positive(quantity);
  if (knownPaid && knownQuantity) {
    result.unit_cost_minor = paid_minor / quantity;
    result.unit = unit || null;
    if (positive(spec_quantity) && spec_unit && Number.isFinite(quantity * spec_quantity)) {
      result.spec_unit_cost = { amount_minor: result.unit_cost_minor / spec_quantity, unit: spec_unit };
    }
  }

  if (kind === 'service' || kind === 'daily') {
    result.level = 'L0';
  } else if (kind === 'consumable') {
    result.level = 'L1';
    if (!knownPaid) result.missing.push('paid_minor');
    if (!knownQuantity) result.missing.push('quantity');
    if (!positive(spec_quantity) || !spec_unit) result.missing.push('specification');
  } else if (kind === 'durable') {
    const knownCount = Number.isSafeInteger(quantity) && quantity > 0;
    const knownLife = nonnegativeInteger(expected_life_months);
    if (!knownPaid) result.missing.push('paid_minor');
    if (!knownCount) result.missing.push('quantity');
    if (knownPaid && knownCount) {
      const cost = BigInt(paid_minor);
      const count = BigInt(quantity);
      const resaleThreshold = cost >= 50000n * count;
      const trackingThreshold = cost >= 20000n * count;
      if (resaleThreshold && reasonable_resale === true) {
        result.level = 'L3';
      } else {
        if (resaleThreshold && typeof reasonable_resale !== 'boolean') result.missing.push('reasonable_resale');
        if (trackingThreshold && !knownLife) result.missing.push('expected_life_months');
        if (trackingThreshold && expected_life_months >= 6 && knownLife) {
          result.level = 'L2';
        } else if ((!trackingThreshold || knownLife) && (!resaleThreshold || reasonable_resale === false)) {
          result.level = 'L0';
        }
      }
    }

    if (exception?.confirmed === true && ['L2', 'L3'].includes(exception.level)) result.level = exception.level;
    result.candidate = result.level === 'L2' || result.level === 'L3';
    if (result.candidate && ownership_confirmed !== true) result.missing.push('ownership');
  } else {
    result.missing.push('product_kind');
  }
  return result;
}


const DAY_MS = 86_400_000;
const LIFECYCLE_ORDER = new Map(['enable', 'resume', 'pause', 'retire', 'dispose'].map((type, index) => [type, index]));
const ALLOCATION_TYPES = new Map([
  ['purchase', 'purchase'], ['付款', 'purchase'], ['采购', 'purchase'],
  ['refund', 'refund'], ['退款', 'refund'], ['upgrade', 'upgrade'], ['升级', 'upgrade'],
  ['maintenance', 'maintenance'], ['维护', 'maintenance'], ['sale', 'sale'], ['出售', 'sale'], ['处置回款', 'sale'],
]);

function dateIndex(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) return null;
  const timestamp = Date.parse(value + 'T00:00:00Z');
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString().startsWith(value) ? timestamp / DAY_MS : null;
}

function cutoff(value) {
  const date = dateIndex(value);
  if (date === null) throw new RangeError('as_of must be a valid YYYY-MM-DD business date');
  return date;
}

const formatDate = index => new Date(index * DAY_MS).toISOString().slice(0, 10);
const belongsTo = (row, item) => row.item_id == null || row.item_id === item.id;
const isEffective = (date, asOf) => date !== null && date <= asOf;

function effectiveHistory(item, history, asOf, includeUnverified = false) {
  return history
    .filter(row => belongsTo(row, item) && (includeUnverified || row.verified !== false))
    .map(row => ({ row, date: dateIndex(row.date) }))
    .filter(({ date }) => isEffective(date, asOf))
    .sort((a, b) => a.date - b.date || (a.row.version ?? 0) - (b.row.version ?? 0));
}

function lifecycleAt(item, history, asOf, bought) {
  const legacySold = ['sold', '已出售'].includes(item.status);
  const sold = dateIndex(item.sold_at ?? (legacySold ? item.retired_at : null));
  const enabled = item.enabled_at === undefined ? bought : dateIndex(item.enabled_at);
  const events = [
    { date: enabled, type: 'enable' },
    { date: dateIndex(item.retired_at), type: 'retire' },
    { date: sold, type: 'dispose' },
    ...history.map(({ row, date }) => ({ type: row.type, date })),
  ].filter(({ date, type }) => isEffective(date, asOf) && (bought === null || date >= bought) && LIFECYCLE_ORDER.has(type));
  events.sort((a, b) => a.date - b.date || LIFECYCLE_ORDER.get(a.type) - LIFECYCLE_ORDER.get(b.type));

  let status = 'pending';
  let start = null;
  let end = null;
  let disposed = null;
  let enabledAt = null;
  const active = [];
  for (const { date, type } of events) {
    if (status === 'sold' || (status === 'retired' && type !== 'dispose')) continue;
    if ((type === 'enable' && status === 'pending') || (type === 'resume' && status === 'paused')) {
      status = 'active';
      enabledAt ??= date;
      start = date;
    } else if ((type === 'pause' && status === 'active') || type === 'retire' || type === 'dispose') {
      if (start !== null && start < date) active.push({ start, end: date });
      start = null;
      status = type === 'dispose' ? 'sold' : type === 'retire' ? 'retired' : 'paused';
      if (status !== 'paused') end ??= date;
      if (status === 'sold') disposed = date;
    }
  }

  if (start !== null) active.push({ start, end: asOf + 1 });
  return { status, active, end, disposed, enabledAt };
}

function activeDays(active, from, until) {
  return active.reduce((sum, interval) => sum +
    Math.max(0, Math.min(interval.end, until) - Math.max(interval.start, from)), 0);
}

function knownMoney(modern, legacy) {
  if (modern != null) return nonnegativeInteger(modern) ? BigInt(modern) : null;
  if (typeof legacy !== 'string') return null;
  try {
    const amount = parseMoney(legacy);
    return nonnegativeInteger(amount) ? BigInt(amount) : null;
  } catch {
    return null;
  }
}

function linkedCash(item, allocations, asOf, bought, missing) {
  const result = [];
  for (const row of allocations) {
    const type = ALLOCATION_TYPES.get(row.type);
    if (!type || row.verified === false || !belongsTo(row, item)) continue;
    const date = dateIndex(row.date);
    if (date === null) {
      missing.add('allocation_date');
      continue;
    }
    if (date > asOf || (bought !== null && date < bought)) continue;
    const amount = knownMoney(row.amount_minor, row.amount);
    if (amount === null) {
      missing.add('allocation_amount');
      continue;
    }
    result.push({ type, date, amount });
  }
  return result;
}

function sumCash(rows, type, fallback) {
  const matches = rows.filter(row => row.type === type);
  return matches.length ? matches.reduce((sum, row) => sum + row.amount, 0n) : fallback;
}

function cashAt(item, rows, asOf, lifecycle) {
  const purchase = knownMoney(item.purchase_minor, item.price) ?? sumCash(rows, 'purchase', null);
  const manualRefund = isEffective(dateIndex(item.refund_at), asOf) ? knownMoney(item.refund_minor, item.refund) : null;
  const manualSale = lifecycle.disposed !== null ? knownMoney(item.sale_minor, item.sale) : null;
  const refund = sumCash(rows, 'refund', manualRefund ?? 0n);
  const upgrade = sumCash(rows, 'upgrade', 0n);
  const maintenance = sumCash(rows, 'maintenance', 0n);
  const sale = sumCash(rows, 'sale', manualSale ?? 0n);
  return {
    purchase_minor: purchase === null ? null : safeNumber(purchase),
    refund_minor: safeNumber(refund),
    upgrade_minor: safeNumber(upgrade),
    maintenance_minor: safeNumber(maintenance),
    sale_minor: safeNumber(sale),
    net_cost_minor: purchase === null ? null : safeNumber(purchase - refund + upgrade + maintenance - sale),
  };
}

function recordedUsage(item, usages, lifecycle, asOf, missing) {
  const independent = [];
  const bySource = new Map();
  for (const row of usages) {
    if (row.verified === false || !belongsTo(row, item)) continue;
    const start = dateIndex(row.used_at ?? row.period_start);
    const end = dateIndex(row.used_at ?? row.period_end);
    const quantity = row.quantity ?? row.count;
    const unit = row.unit ?? (row.quantity == null && row.count != null ? 'use' : null);
    if (end !== null && end > asOf) continue;
    if (start === null || end === null || start > end || !positive(quantity) || typeof unit !== 'string' || !unit.trim()) {
      missing.add('usage_details');
      continue;
    }
    const record = { start, end: end + 1, quantity, unit };
    if (!row.source_event_id) {
      independent.push(record);
      continue;
    }
    const key = JSON.stringify([row.source_type ?? null, row.source_event_id]);
    if (!bySource.has(key)) {
      bySource.set(key, record);
    } else {
      const first = bySource.get(key);
      if (first === null || start !== first.start || end + 1 !== first.end || quantity !== first.quantity || unit !== first.unit) {
        missing.add('usage_event_conflict');
        bySource.set(key, null);
      }
    }
  }
  return [...independent, ...[...bySource.values()].filter(Boolean)]
    .filter(({ start, end }) => (lifecycle.end === null || end <= lifecycle.end) && activeDays(lifecycle.active, start, end) > 0)
    .sort((a, b) => a.start - b.start || a.end - b.end || compare(a.unit, b.unit) || a.quantity - b.quantity);
}

function costByUnit(usage, netCost) {
  const totals = new Map();
  for (const { unit, quantity } of usage) totals.set(unit, (totals.get(unit) ?? 0) + quantity);
  return [...totals].sort(([a], [b]) => compare(a, b)).map(([unit, quantity]) => ({
    unit, quantity, unit_cost_minor: netCost === null ? null : netCost / quantity,
  }));
}

function estimateCost(estimate) {
  if (!nonnegativeInteger(estimate?.lifetime_cost_minor) ||
      !positive(estimate.lifetime_usage) || typeof estimate.unit !== 'string' || !estimate.unit.trim()) return null;
  return {
    unit: estimate.unit, quantity: estimate.lifetime_usage, lifetime_cost_minor: estimate.lifetime_cost_minor,
    unit_cost_minor: estimate.lifetime_cost_minor / estimate.lifetime_usage,
  };
}

/** @typedef {{method?:'straight_line'|'usage',life_days?:number,lifetime_usage?:number,unit?:string,residual_minor:number}} DepreciationPolicy */
/** @typedef {{type:'depreciation',date:string,item_id?:string,verified?:boolean,policy:DepreciationPolicy,record_key?:string,version?:number}} DepreciationEntry */
/** @typedef {{start:string,through:string,method:'straight_line'|'usage'|null,basis_minor:number|null,residual_minor:number|null,amount_minor:number|null,book_value_minor:number|null,record_key:string|null,version:number|null}} DepreciationSegment */
/** @typedef {{amount_minor:number|null,book_value_minor:number|null,segments:DepreciationSegment[]}} Depreciation */
/** @typedef {{id:string,record_key?:string,version?:number,depreciation?:DepreciationPolicy,market_priced?:boolean,level?:'L0'|'L1'|'L2'|'L3',bought_at?:string,enabled_at?:string|null,retired_at?:string,sold_at?:string,status?:string,purchase_minor?:number,price?:string,refund_minor?:number,refund?:string,refund_at?:string,sale_minor?:number,sale?:string,estimate?:{lifetime_cost_minor:number,lifetime_usage:number,unit:string}}} Item */
/** @typedef {{type:'enable'|'pause'|'resume'|'retire'|'dispose',date:string,item_id?:string,verified?:boolean,version?:number}} LifecycleEntry */
/** @typedef {{item_id?:string,verified?:boolean,used_at?:string,period_start?:string,period_end?:string,count?:number,quantity?:number,unit?:string,source_type?:string,source_event_id?:string}} Usage */
/** @typedef {{item_id?:string,verified?:boolean,date:string,type:string,amount_minor?:number,amount?:string}} CashAllocation */
/** @typedef {{service_periods:{start:string,through:string}[],observed_usage_range:{start:string,through:string}|null}} CostCoverage */

/**
 * Dates are local business dates. Service starts on enable/resume and excludes the
 * effective pause, retirement or sale day. With no enabled_at field it starts on
 * bought_at. Explicit null waits for an enable event. A closed usage period contributes
 * its reported quantity once. Distinct units are aggregated independently.
 * Input rows represent effective facts (filter revisions/voids before calling). Missing
 * item_id scopes a row to this item. Explicit verified:false excludes a fact.
 * Canonical purchase cost takes precedence over related payments. Dated linked
 * refund/sale amounts take precedence over the dated legacy summary for that type.
 * Cash amounts are whole cents. Cost rates are cents per unit and may be fractional.
 * Straight-line depreciation uses calendar days from enable through the day before
 * sale. A new policy specifies remaining life or usage as of its effective day. Dated
 * capital upgrades/refunds change carrying value prospectively without renewing
 * remaining life. Residual value is explicit. Markets and L0/L1 have no depreciation.
 * @param {{item:Item,history?:(LifecycleEntry|DepreciationEntry)[],usages?:Usage[],allocations?:CashAllocation[],as_of:string}} input
 * @returns {{rules_version:number,coverage:CostCoverage,as_of:string,status:'pending'|'active'|'paused'|'retired'|'sold',service_days:number,cash:{purchase_minor:number|null,refund_minor:number,upgrade_minor:number,maintenance_minor:number,sale_minor:number,net_cost_minor:number|null},daily_cost_minor:number|null,actual_usage:{unit:string,quantity:number,unit_cost_minor:number|null}[],estimated_usage:{unit:string,quantity:number,lifetime_cost_minor:number,unit_cost_minor:number}|null,depreciation:Depreciation|null,missing:string[]}|null}
 * A verified purchase dated after the cutoff returns null.
 */
export function calculateItemCosts({ item, history = [], usages = [], allocations = [], as_of }) {
  const asOf = cutoff(as_of);
  const bought = dateIndex(item.bought_at);
  if (bought !== null && bought > asOf) return null;
  const missing = new Set();
  if (bought === null) missing.add('purchase_date');
  const historyAt = effectiveHistory(item, history, asOf);
  const lifecycle = lifecycleAt(item, historyAt, asOf, bought);
  const cashRows = linkedCash(item, allocations, asOf, bought, missing);
  const cash = cashAt(item, cashRows, asOf, lifecycle);
  const service_days = activeDays(lifecycle.active, -Infinity, asOf + 1);
  const usage = recordedUsage(item, usages, lifecycle, asOf, missing);
  const actual_usage = costByUnit(usage, cash.net_cost_minor);
  const estimated_usage = estimateCost(item.estimate);
  const depreciation = depreciationAt(item, historyAt, usage, cashRows, cash, lifecycle, asOf, missing);
  if (cash.purchase_minor === null) missing.add('purchase_cost');
  if (service_days === 0) missing.add('service_days');
  if (!actual_usage.length) missing.add('usage');
  if (estimated_usage === null) missing.add('usage_estimate');
  return {
    rules_version: 1, as_of, status: lifecycle.status, service_days, cash,
    coverage: {
      service_periods: lifecycle.active.map(({ start, end }) => ({ start: formatDate(start), through: formatDate(end - 1) })),
      observed_usage_range: usage.length ? {
        start: formatDate(usage[0].start),
        through: formatDate(usage.reduce((last, row) => Math.max(last, row.end), usage[0].end) - 1),
      } : null,
    },
    daily_cost_minor: cash.net_cost_minor === null || !service_days ? null : cash.net_cost_minor / service_days,
    actual_usage, estimated_usage, depreciation, missing: [...missing],
  };
}


function depreciationPolicy(policy) {
  const method = policy?.method ?? 'straight_line';
  const residual = policy?.residual_minor;
  if (!nonnegativeInteger(residual)) return null;
  if (method === 'straight_line' && Number.isSafeInteger(policy.life_days) && policy.life_days > 0) {
    return { method, remaining: policy.life_days, residual };
  }
  if (method === 'usage' && positive(policy.lifetime_usage) && typeof policy.unit === 'string' && policy.unit.trim()) {
    return { method, remaining: policy.lifetime_usage, residual, unit: policy.unit };
  }
  return null;
}

function segmentDepreciation(policy, basis, start, end, usage, missing) {
  const depreciable = BigInt(Math.max(basis - policy.residual, 0));
  if (!policy.remaining) {
    if (!depreciable) return 0;
    missing.add('depreciation_remaining_life');
    return null;
  }
  if (policy.method === 'straight_line') {
    const days = Math.min(end - start, policy.remaining);
    const remaining = BigInt(policy.remaining);
    policy.remaining -= days;
    return Number((depreciable * BigInt(days) + remaining / 2n) / remaining);
  }

  const matches = usage.filter(row => row.unit === policy.unit && row.start < end && row.end > start);
  if (matches.some(row => row.start < start || row.end > end)) {
    if (!depreciable) return 0;
    missing.add('depreciation_usage_period');
    return null;
  }
  if (!matches.length || missing.has('usage_event_conflict') || missing.has('usage_details')) {
    if (!depreciable) return 0;
    missing.add('depreciation_usage');
    return null;
  }
  const quantity = matches.reduce((sum, row) => sum + row.quantity, 0);
  const used = Math.min(quantity, policy.remaining);
  const amount = Math.round(Number(depreciable) * (used / policy.remaining));
  policy.remaining = Math.max(0, policy.remaining - used);
  return amount;
}

function capitalChanges(rows, item, refundMinor, end) {
  const changes = new Map();
  const add = (date, amount) => changes.set(date, (changes.get(date) ?? 0n) + amount);
  const refundsLinked = rows.some(row => row.type === 'refund');
  for (const { type, date, amount } of rows) {
    if (date >= end) continue;
    if (type === 'refund') add(date, -amount);
    if (type === 'upgrade') add(date, amount);
  }
  const refundDate = dateIndex(item.refund_at);
  if (!refundsLinked && refundDate !== null && refundDate < end && refundMinor) add(refundDate, -BigInt(refundMinor));
  return changes;
}

function depreciationAt(item, history, usage, rows, cash, lifecycle, asOf, missing) {
  const changes = history.filter(({ row }) => row.type === 'depreciation');
  const relevant = item.level === 'L2' || item.level === 'L3' || item.depreciation || changes.length;
  if (!relevant || item.market_priced === true || ['L0', 'L1'].includes(item.level)) return null;
  const start = lifecycle.enabledAt;
  if (start === null) {
    missing.add('depreciation_start');
    return null;
  }
  const end = Math.min(asOf + 1, lifecycle.disposed ?? Infinity);
  const capital = capitalChanges(rows, item, cash.refund_minor, end);
  const policyByDate = new Map();
  let source = { policy: item.depreciation, version: item.version, record_key: item.record_key };
  for (const { date, row } of changes) {
    if (date <= start) source = row;
    else if (date < end) policyByDate.set(date, row);
  }

  const boundaries = [...new Set([start, end, ...policyByDate.keys(), ...[...capital.keys()].filter(date => date > start)])]
    .sort((a, b) => a - b);
  const openingChanges = [...capital].reduce((sum, [date, amount]) => date <= start ? sum + amount : sum, 0n);
  let basis = cash.purchase_minor === null ? null : safeNumber(BigInt(cash.purchase_minor) + openingChanges);
  if (basis !== null) basis = Math.max(0, basis);
  let policy = depreciationPolicy(source.policy);
  let total = 0n;
  const segments = [];
  for (let index = 0; index < boundaries.length - 1; index++) {
    const from = boundaries[index];
    const until = boundaries[index + 1];
    if (policyByDate.has(from)) {
      source = policyByDate.get(from);
      policy = depreciationPolicy(source.policy);
    }
    if (from !== start && basis !== null && capital.has(from)) {
      basis = Math.max(0, safeNumber(BigInt(basis) + capital.get(from)));
    }

    if (!policy) missing.add('depreciation_policy');
    const amount = policy && basis !== null ? segmentDepreciation(policy, basis, from, until, usage, missing) : null;
    const book = amount === null ? null : basis - amount;
    segments.push({
      start: formatDate(from), through: formatDate(until - 1), method: policy?.method ?? null,
      basis_minor: basis, residual_minor: policy?.residual ?? null, amount_minor: amount, book_value_minor: book,
      record_key: source.record_key ?? null, version: source.version ?? null,
    });
    if (amount !== null) total += BigInt(amount);
    basis = book;
  }
  return { amount_minor: basis === null ? null : safeNumber(total), book_value_minor: basis, segments };
}


const BPS_TOTAL = 10000;
const identifier = value => typeof value === 'string' && value.trim() && value === value.trim();

function latestValuation(item, history, asOf, bought) {
  const candidates = [
    { row: item.valuation, date: dateIndex(item.valuation?.date) },
    ...history.filter(({ row }) => row.type === 'valuation'),
  ].filter(({ date }) => isEffective(date, asOf) && (bought === null || date >= bought));
  candidates.sort((a, b) => a.date - b.date || (a.row.version ?? 0) - (b.row.version ?? 0));
  const latest = candidates.at(-1);
  if (!latest) return { value: null, date: null };
  const { row, date } = latest;
  const expiry = dateIndex(row.expires_at);
  const verified = row.verified === true && identifier(row.evidence) && identifier(row.condition) &&
    nonnegativeInteger(row.expected_sale_minor) && nonnegativeInteger(row.transaction_fees_minor) &&
    (row.expires_at == null || (expiry !== null && expiry > date && expiry > asOf));
  return { value: verified ? row.expected_sale_minor - row.transaction_fees_minor : null, date: formatDate(date) };
}

function ownershipPortion(item, history, asOf, selfId, value) {
  const revision = history.findLast(({ row }) => row.type === 'ownership');
  let shares;
  if (revision) {
    const { row, date } = revision;
    const expiry = dateIndex(row.expires_at);
    if (row.verified === false || (row.expires_at != null && (expiry === null || expiry <= date || expiry <= asOf))) {
      return null;
    }
    shares = row.shares;
  } else {
    const shared = item.ownership === 'shared' || item.ownership === '共同';
    shares = item.owner_shares ?? (!shared && identifier(item.owner_id) ?
      [{ member_id: item.owner_id, bps: BPS_TOTAL }] : null);
  }
  if (!Array.isArray(shares) || !shares.length || shares.some(row => !identifier(row?.member_id))) return null;
  try {
    const sorted = [...shares].sort((a, b) => compare(a.member_id, b.member_id));
    return allocateShares(value ?? 0, sorted).find(row => row.member_id === selfId) ??
      { bps: 0, amount_minor: 0 };
  } catch (error) {
    if (error instanceof TypeError || error instanceof RangeError) return null;
    throw error;
  }
}

function physicalAsset(item, asOf, selfId) {
  if (item.included_in_financial === true || item.financial_account_id) return null;
  const history = item.history ?? [];
  const bought = dateIndex(item.bought_at);
  if (bought !== null && bought > asOf) return null;
  const facts = effectiveHistory(item, history, asOf, true);
  const legacyDate = dateIndex(item.valuation?.date ?? item.valuation_at);
  const legacyValuation = item.level == null &&
    (isEffective(legacyDate, asOf) || facts.some(({ row }) => row.type === 'valuation'));
  if (item.level !== 'L3' && !legacyValuation) return null;
  const lifecycle = lifecycleAt(item, facts.filter(({ row }) => row.verified !== false), asOf, bought);
  if (lifecycle.status === 'sold') return null;

  const { value, date } = latestValuation(item, facts, asOf, bought);
  const ownership = ownershipPortion(item, facts, asOf, selfId, value);
  const self_bps = ownership?.bps ?? null;
  const ownNone = self_bps === 0;
  const missing = [];
  if (!ownNone) {
    if (bought === null || (['sold', '已出售'].includes(item.status) &&
        dateIndex(item.sold_at ?? item.retired_at) === null)) missing.push('item_holding');
    if (value === null) missing.push('item_valuation');
    if (self_bps === null) missing.push('item_ownership');
  }
  return {
    item_id: item.id, status: ownNone ? 'other_owner' : missing.length ? 'needs_review' : 'included',
    value_minor: value, valuation_at: date, self_bps,
    self_minor: missing.length ? null : ownership.amount_minor, missing,
  };
}

function financialTotals(financial, asOf, missing) {
  const timely = financial.as_of == null || dateIndex(financial.as_of) === asOf;
  if (!timely) missing.add('financial_date');
  const assets = timely && Number.isSafeInteger(financial.self_minor) ? financial.self_minor : null;
  const liabilities = timely && nonnegativeInteger(financial.self_liabilities_minor) ?
    financial.self_liabilities_minor : null;
  const knownAssets = assets ?? (timely && Number.isSafeInteger(financial.known_self_minor) ? financial.known_self_minor : 0);
  const knownLiabilities = liabilities ?? (timely && nonnegativeInteger(financial.known_self_liabilities_minor) ?
    financial.known_self_liabilities_minor : 0);
  if (assets === null) missing.add('financial_assets');
  if (liabilities === null) missing.add('financial_liabilities');
  return {
    self_minor: assets, known_self_minor: knownAssets,
    self_liabilities_minor: liabilities, known_self_liabilities_minor: knownLiabilities,
  };
}

/** @typedef {{member_id:string,bps:number}} OwnerShare */
/** @typedef {{date:string,verified:boolean,expected_sale_minor:number,transaction_fees_minor:number,condition:string,evidence:string,expires_at?:string,version?:number}} Valuation */
/** @typedef {{type:'ownership',date:string,shares:OwnerShare[],verified?:boolean,expires_at?:string,version?:number,item_id?:string}} OwnershipEntry */
/** @typedef {Item & {ownership?:'private'|'shared'|'个人'|'共同',owner_id?:string,owner_shares?:OwnerShare[],valuation?:Valuation|string,valuation_at?:string,included_in_financial?:boolean,financial_account_id?:string,history?:(LifecycleEntry|OwnershipEntry|(Valuation & {type:'valuation',item_id?:string}))[]}} NetWorthItem */
/** @typedef {{as_of?:string,self_minor?:number|null,known_self_minor?:number,self_liabilities_minor?:number|null,known_self_liabilities_minor?:number}} FinancialPosition */
/** @typedef {{item_id:string,status:'included'|'needs_review'|'other_owner',value_minor:number|null,valuation_at:string|null,self_bps:number|null,self_minor:number|null,missing:string[]}} PhysicalPosition */

/**
 * Financial inputs are self-attributed CNY cents (liabilities shown as nonnegative
 * magnitudes). Null or omitted totals mean incomplete coverage. A stated as_of must
 * match the cutoff. A complete zero liability balance must be supplied explicitly.
 * Physical scope is held L3 items and pre-classification items with a valuation record.
 * The latest dated valuation/ownership revision governs (expiry is exclusive). An
 * older valuation does not fill in for a current unverified or expired one. Only a
 * verified valuation with dated condition, evidence, sale price and fees contributes.
 * A private owner_id is 100%; owner_shares and each replacement must total 10000 bps.
 * Shares use order-independent largest-remainder cent allocation sorted by member_id.
 * Even when the full total is null, known_* gives a subtotal of verified components.
 * @param {{financial?:FinancialPosition,items?:NetWorthItem[],as_of:string,self_member_id:string}} input
 * @returns {{as_of:string,financial:FinancialPosition,items:PhysicalPosition[],financial_net_worth_minor:number|null,known_financial_net_worth_minor:number,physical_net_worth_minor:number|null,known_physical_net_worth_minor:number,expanded_net_worth_minor:number|null,known_expanded_net_worth_minor:number,missing:string[]}}
 */
export function calculateNetWorth({ financial = {}, items = [], as_of, self_member_id }) {
  const asOf = cutoff(as_of);
  if (!identifier(self_member_id)) throw new TypeError('self_member_id is required');
  const missing = new Set();
  const financialPosition = financialTotals(financial ?? {}, asOf, missing);
  const knownFinancial = BigInt(financialPosition.known_self_minor) - BigInt(financialPosition.known_self_liabilities_minor);
  const financialComplete = missing.size === 0;
  const ids = new Set();
  const physical = [];
  let knownPhysical = 0n;
  let physicalComplete = true;
  for (const item of items) {
    if (!identifier(item.id) || ids.has(item.id)) throw new TypeError('Each item needs a unique id');
    ids.add(item.id);
    const row = physicalAsset(item, asOf, self_member_id);
    if (!row) continue;
    if (row.self_minor === null) physicalComplete = false;
    else knownPhysical += BigInt(row.self_minor);
    for (const flag of row.missing) missing.add(flag);
    physical.push(row);
  }

  const knownExpanded = safeNumber(knownFinancial + knownPhysical);
  return {
    as_of, financial: financialPosition, items: physical,
    financial_net_worth_minor: financialComplete ? safeNumber(knownFinancial) : null,
    known_financial_net_worth_minor: safeNumber(knownFinancial),
    physical_net_worth_minor: physicalComplete ? safeNumber(knownPhysical) : null,
    known_physical_net_worth_minor: safeNumber(knownPhysical),
    expanded_net_worth_minor: financialComplete && physicalComplete ? knownExpanded : null,
    known_expanded_net_worth_minor: knownExpanded,
    missing: [...missing],
  };
}
