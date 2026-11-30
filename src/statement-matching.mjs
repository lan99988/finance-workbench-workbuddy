const FLOW_DIRECTIONS = new Map([
  ['expense', 'out'], ['income', 'in'], ['refund', 'in'],
  ['transfer_out', 'out'], ['transfer_in', 'in'],
  ['investment_buy', 'out'], ['investment_sell', 'in'], ['liability_payment', 'out'],
]);

const text = value => typeof value === 'string' && value.trim() ? value.trim() : null;
const positiveMinor = value => Number.isSafeInteger(value) && value > 0;
const key = parts => JSON.stringify(parts);

function timestamp(value) {
  const input = text(value);
  const match = input?.match(/^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?)(Z|[+-]\d{2}:?\d{2})?)?$/i);
  if (!match) return {};
  const [, day, time, zone = '+08:00'] = match;
  const midnight = new Date(day);
  if (!Number.isFinite(+midnight) || midnight.toISOString().slice(0, 10) !== day) return {};
  if (!time) return { occurred_at: day, date: day, time_precision: 'day' };
  const instant = new Date(day + 'T' + time + zone.toUpperCase());
  if (!Number.isFinite(+instant)) return {};
  return {
    occurred_at: instant.toISOString(),
    date: new Date(+instant + 8 * 60 * 60 * 1000).toISOString().slice(0, 10),
    time_precision: time.length === 5 ? 'minute' : 'second',
  };
}

function observedTime(row) {
  const supplied = timestamp(row.occurred_at ?? row.statement_source?.occurred_at ?? row.date);
  const recordedPrecision = row.time_precision ?? row.statement_source?.time_precision;
  if (supplied.time_precision !== 'day') {
    return recordedPrecision === 'minute' ? {...supplied, time_precision:'minute'} : supplied;
  }
  // Screenshot rows can contain a time only to the minute. Keep that fact
  // distinct from a bank file's printed seconds, even after converting to UTC.
  const visible = row.location?.displayed_time ?? row.statement_source?.location?.displayed_time;
  if (/^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(visible ?? '')) {
    return timestamp(supplied.date + 'T' + visible);
  }
  return supplied;
}

function normalizeEntry(row) {
  const result = {};
  for (const field of [
    'entry_id', 'document_id', 'platform', 'source_account', 'account_id', 'scope',
    'transaction_id', 'refund_id', 'original_transaction_id', 'order_id',
    'payment_reference', 'merchant', 'description', 'payment_method',
  ]) result[field] = text(row[field]);
  const direction = text(row.direction);
  const type = flowType(row.type ?? row.kind, direction);
  const funding_legs = fundingLegs(row, result.account_id, result.payment_method);
  const observedBalance = row.balance_after_minor ?? row.statement_source?.balance_after_minor ?? row.raw?.balance_after_minor;
  return {
    ...result, ...observedTime(row),
    amount_minor: row.amount_minor, type, direction, state: row.state ?? 'active',
    ...(Number.isSafeInteger(observedBalance) ? { balance_after_minor: observedBalance } : {}),
    funding_legs,
    funding_verified: !!funding_legs?.length && (row.funding_verified ??
      (Array.isArray(row.funding_legs) && row.funding_legs.length > 0)),
    funding_invalid: (row.funding_legs != null || isMixed(result.payment_method)) && !funding_legs,
    ...(text(row.coverage_id) ? { coverage_id: text(row.coverage_id) } : {}),
  };
}

function flowType(type, direction) {
  switch (type) {
    case 'buy': return 'investment_buy';
    case 'sell': return 'investment_sell';
    case 'transfer': return direction === 'in' ? 'transfer_in' : direction === 'out' ? 'transfer_out' : type;
    default: return type;
  }
}

const isMixed = method => /组合支付|混合支付|(?:^|[ _-])(?:mixed|split)(?:[ _-]|$)/i.test(method ?? '');

function fundingLegs(row, account, method) {
  if (row.funding_legs == null || (Array.isArray(row.funding_legs) && !row.funding_legs.length)) {
    if (isMixed(method)) return null;
    if (row.funding_gap && !account) return [];
    return account ? [{ account_id: account, amount_minor: row.amount_minor }] : null;
  }
  if (!Array.isArray(row.funding_legs)) return null;
  const allocations = new Map();
  let total = 0;
  for (const leg of row.funding_legs) {
    const account_id = text(leg?.account_id);
    if (!account_id || !positiveMinor(leg.amount_minor)) return null;
    total += leg.amount_minor;
    allocations.set(account_id, (allocations.get(account_id) ?? 0) + leg.amount_minor);
  }
  if (total !== row.amount_minor) return null;
  return [...allocations].sort(([a], [b]) => compareText(a, b))
    .map(([account_id, amount_minor]) => ({ account_id, amount_minor }));
}

function reviewReason(row) {
  if (row.state !== 'active') return 'source_review';
  if (!FLOW_DIRECTIONS.has(row.type)) return 'unsupported_type';
  if (row.funding_invalid) return 'invalid_funding';
  if (row.direction && row.direction !== FLOW_DIRECTIONS.get(row.type)) return 'conflicting_direction';
  if (!row.entry_id || !row.date || !positiveMinor(row.amount_minor) ||
      (row.scope && !['private', 'shared'].includes(row.scope))) return 'invalid_entry';
  return null;
}

function sourceKey(row) {
  const identifier = row.type === 'refund' ? row.refund_id : row.transaction_id;
  if (!identifier || !row.platform || !row.source_account) return null;
  return key([row.platform, row.source_account, row.type, identifier]);
}

async function stableId(entry) {
  const identity = sourceKey(entry) ?? key(['entry', entry.entry_id]);
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity));
  const digest = Array.from(new Uint8Array(bytes), value => value.toString(16).padStart(2, '0')).join('');
  return 'statement-event:' + digest;
}

function makeEvent(row, event_id, funding_legs) {
  const planned_flows = funding_legs.map(({ account_id, amount_minor }, index) => ({
    record_key: 'statement:' + event_id + (funding_legs.length > 1 ? ':cash:' + index : ''),
    account_id, amount_minor, kind: cashKind(row), date: row.date,
    ...(row.coverage_id ? { coverage_id: row.coverage_id } : {}),
  }));
  return {
    ...row, event_id, direction: FLOW_DIRECTIONS.get(row.type), funding_legs,
    ...(!funding_legs.length ? { funding_gap: true } : {}),
    original_event_id: null, flow_keys: planned_flows.map(flow => flow.record_key), planned_flows,
  };
}

function addToIndex(index, id, value) {
  if (id === null || id === undefined) return;
  if (!index.has(id)) index.set(id, []);
  index.get(id).push(value);
}

const compareText = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const entryKey = row => row.entry_id && key(['entry', row.entry_id]);
const compatible = (a, b) => a.type === b.type && a.amount_minor === b.amount_minor &&
  (!a.scope || !b.scope || a.scope === b.scope) &&
  (!a.account_id || !b.account_id || a.account_id === b.account_id) &&
  (!a.funding_legs?.length || !b.funding_legs?.length || key(a.funding_legs) === key(b.funding_legs));

function exactGroups(rows, stored) {
  const storedKeys = new Map();
  for (const event of stored) {
    for (const observation of observations(event)) {
      const match = { event, observation };
      addToIndex(storedKeys, sourceKey(observation), match);
      addToIndex(storedKeys, entryKey(observation), match);
    }
  }
  const sources = new Map();
  for (const row of rows) addToIndex(sources, sourceKey(row) ?? entryKey(row), row);
  return Array.from(sources.values(), members => {
    const matching = new Map();
    let conflict = members.some((row, i) => members.slice(i + 1).some(other => !compatible(row, other)));
    for (const row of members) {
      for (const id of [sourceKey(row), entryKey(row)]) {
        for (const { event, observation } of storedKeys.get(id) ?? []) {
          matching.set(event.event_id, event);
          if (!compatible(row, observation)) conflict = true;
        }
      }
    }
    return {
      members, row: members.find(member => member.funding_legs?.length) ?? members[0],
      candidates: [...matching.values()], conflict,
    };
  });
}

const observations = event => [event, ...event.source_matches];
const sameScope = (a, b) => !a.scope || !b.scope || a.scope === b.scope;
const bankChannel = row => /^(?:bank|bank_csv|bank_statement)(?:[:_-]|$)/i.test(row.platform ?? '');
const paymentChannel = row => ['alipay','wechat','支付宝','微信','微信支付','财付通'].includes(row.platform);

function merchantName(value) {
  const normalized = (value??'').normalize('NFKC').trim()
    .replace(/^(?:\d{2}:\d{2}(?::\d{2})?\s*)?(?:(?:支付宝(?:消费)?|财付通|微信支付|淘宝|消费)[\s:：,，(（\p{Pd}]*)+/u,'')
    .replace(/[\p{P}\p{Z}\s]+/gu,'').toLowerCase();
  return normalized.length >= 2 ? normalized : '';
}

function timeRelation(a,b) {
  if (!a.time_precision || !b.time_precision || a.time_precision==='day' || b.time_precision==='day') return 'unknown';
  const left=Date.parse(a.occurred_at), right=Date.parse(b.occurred_at);
  if (!Number.isFinite(left)||!Number.isFinite(right)) return 'unknown';
  if (a.time_precision==='second'&&b.time_precision==='second'&&left===right) return 'same_second';
  if (Math.floor(left/60000)===Math.floor(right/60000)) return 'same_minute';
  return Math.abs(left-right)<=120000?'nearby':'different';
}

function bankMatchSuggestion(row, candidate) {
  const other = candidate.row;
  const bothBank = bankChannel(row)&&bankChannel(other);
  const crossChannel = bankChannel(row)&&paymentChannel(other)||bankChannel(other)&&paymentChannel(row);
  if (!bothBank&&!crossChannel) return null;
  const time = timeRelation(row,other);
  const left=merchantName(row.merchant), right=merchantName(other.merchant);
  const merchant_agrees=!!left&&!!right&&(left===right||
    (Math.min(left.length,right.length)>=3&&(left.startsWith(right)||right.startsWith(left))));
  const balance_relation=bothBank&&Number.isSafeInteger(row.balance_after_minor)&&Number.isSafeInteger(other.balance_after_minor)
    ? (row.balance_after_minor===other.balance_after_minor?'same':'different'):'unknown';
  return {
    candidate_id:candidate.id,
    basis:bothBank?'overlapping_bank_observations':'bank_and_payment_channel',
    account_id:row.funding_legs?.length===1?row.funding_legs[0].account_id:null,
    amount_minor:row.amount_minor,
    time_relation:time,
    merchant_agrees,
    balance_relation,
    ...(other.merchant?{candidate_merchant:other.merchant}:{}),
  };
}

function bankSuggestions(member,candidates) {
  return candidates.map(candidate=>bankMatchSuggestion(member,candidate)).filter(Boolean)
    .sort((a,b)=>{
      const score = row => (row.merchant_agrees?3:0)+
        ({same_second:5,same_minute:4,nearby:1,unknown:0,different:-3}[row.time_relation])+
        ({same:4,unknown:0,different:-6}[row.balance_relation]);
      return score(b)-score(a)||compareText(a.candidate_id,b.candidate_id);
    });
}
const namesFundingAccount = row => row.account_id &&
  (row.payment_method === 'account:' + row.account_id || row.payment_method === 'bank:' + row.account_id);
function bankPayment(row) {
  const method = row.payment_method?.normalize('NFKC') ?? '';
  return /^(?:bank|debit|credit)[ _-]card$/i.test(method) ||
    /^(?:[\p{Script=Han}]+银行)?(?:银行卡|储蓄卡|借记卡|信用卡)(?:\((?:尾号)?[0-9]{4}\))?$/u.test(method);
}

// The caller maps account_id and each explicit leg to an actual ledger account.
// A reference requires matching allocations plus explicit legs, account:<id> /
// bank:<id>, or a bank-card method corroborated by a bank statement row.
function crossCovers(a, b) {
  if (!a.platform || !b.platform || a.platform === b.platform || a.type !== b.type ||
      !a.date || a.date !== b.date || !sameScope(a, b) || !a.funding_legs?.length || !b.funding_legs?.length ||
      !a.payment_reference || a.payment_reference !== b.payment_reference) return false;

  if (a.amount_minor === b.amount_minor && key(a.funding_legs) === key(b.funding_legs)) {
    return a.funding_verified || b.funding_verified || namesFundingAccount(a) || namesFundingAccount(b) ||
      (bankChannel(a) && bankPayment(b)) || (bankChannel(b) && bankPayment(a));
  }
  return a.funding_verified && a.funding_legs.length > 1 && b.funding_legs.length === 1 &&
    ['expense', 'refund'].includes(a.type) && (bankChannel(b) || namesFundingAccount(b)) &&
    a.funding_legs.some(leg => key(leg) === key(b.funding_legs[0]));
}

const overlapsIdentity = (a, b) => a.platform && a.platform === b.platform &&
  a.source_account === b.source_account &&
  (sourceKey(a) !== sourceKey(b) || key(a.funding_legs) === key(b.funding_legs));

function matchReferences(groups, stored) {
  const pending = groups.filter(group => !group.candidates.length && !group.conflict);
  const nodes = [...pending, ...stored.map(event => ({ row: event, members: observations(event), event }))];
  const index = new Map();
  const edges = new Map(nodes.map(node => [node, new Set()]));
  for (const node of nodes) {
    for (const ref of new Set(node.members.map(row => row.payment_reference).filter(Boolean))) {
      for (const other of index.get(ref) ?? []) {
        if (node.event && other.event) continue;
        if (node.members.some(a => other.members.some(b => crossCovers(a, b) || crossCovers(b, a)))) {
          edges.get(node).add(other);
          edges.get(other).add(node);
        }
      }
      addToIndex(index, ref, node);
    }
  }

  const visited = new Set();
  const matches = new Map();
  for (const node of pending) {
    if (visited.has(node) || !edges.get(node).size) continue;
    const component = [node];
    visited.add(node);
    for (const current of component) {
      for (const other of edges.get(current)) {
        if (visited.has(other)) continue;
        visited.add(other);
        component.push(other);
      }
    }
    const persisted = component.filter(current => current.event);
    const ordered = [...component].sort((a, b) =>
      b.row.amount_minor - a.row.amount_minor ||
      Number(b.row.funding_verified) - Number(a.row.funding_verified) ||
      Number(!!sourceKey(b.row)) - Number(!!sourceKey(a.row)) ||
      compareText(a.row.entry_id, b.row.entry_id));
    const anchor = persisted[0] ?? ordered[0];
    const consistent = component.every((current, i) => component.slice(i + 1).every(other =>
      current.members.every(a => other.members.every(b => sameScope(a, b) && !overlapsIdentity(a, b)))));
    const covered = component.every(current => current === anchor || current.members.every(row =>
      anchor.members.some(primary => primary.amount_minor === anchor.row.amount_minor && crossCovers(primary, row))));
    if (persisted.length <= 1 && consistent && covered) {
      for (const current of component) if (!current.event) matches.set(current, { anchor, component });
    } else {
      const candidates = persisted.map(current => current.event.event_id).sort(compareText);
      for (const current of component) if (!current.event) matches.set(current, { candidates });
    }
  }
  return matches;
}

function cashKind(row) {
  return row.type === 'liability_payment' ? 'transfer_out' : row.type;
}

function prepareStored(events) {
  const stored = new Map();
  for (const input of events) {
    const event_id = text(input.event_id);
    if (!event_id || input.state === 'inactive') continue;
    const row = normalizeEntry(input);
    const existing = stored.get(event_id);
    if (existing) {
      existing.source_matches.push(row);
    } else {
      stored.set(event_id, {
        ...row, event_id, flow_keys: input.flow_keys ?? [],
        existing_flow_key: input.existing_flow_key,
        source_matches: (input.source_matches ?? []).map(normalizeEntry),
      });
    }
  }
  return [...stored.values()];
}

const weakKey = row => row.date && row.funding_legs?.length &&
  key([cashKind(row), row.date, row.amount_minor, row.funding_legs]);
const signedCashKey = row => row.date && row.funding_legs?.length===1 &&
  key([FLOW_DIRECTIONS.get(row.type), row.date, row.amount_minor, row.funding_legs]);

function ledgerCandidates(flows, stored) {
  const exact = new Map();
  const weak = new Map();
  const cash = new Map();
  const owners = new Map();
  for (const event of stored) {
    for (const id of [...event.flow_keys, event.existing_flow_key]) addToIndex(owners, id, event);
  }
  for (const flow of flows) {
    const data = flow.data ?? flow;
    const id = text(flow.record_key ?? data.record_key ?? data.id ?? flow.id);
    if (!id || flow.void || data.void || data.state === 'inactive' || data.mode === 'summary' ||
        (data.granularity && data.granularity !== 'detail')) continue;
    const row = normalizeEntry({
      ...data, platform: data.platform ?? data.channel, scope: data.scope ?? data.statement_scope, type: data.kind,
    });
    const attached = owners.get(id) ?? [];
    const candidates = attached.length
      ? attached.map(event => ({ id: event.event_id, event, row }))
      : [{ id, row, flow_key: id }];

    for (const candidate of candidates) {
      const sourceIds = new Set([id, text(data.source_id), row.entry_id].filter(Boolean));
      for (const sourceId of sourceIds) addToIndex(exact, entryKey({ entry_id: sourceId }), candidate);
      addToIndex(exact, sourceKey(row), candidate);
      if (!attached.length && !data.statement_event_id) {
        addToIndex(weak, weakKey(row), candidate);
        addToIndex(cash, signedCashKey(row), candidate);
      }
    }
  }
  return { exact, weak, cash };
}

const independent = (a, b) => a.platform && a.platform === b.platform &&
  a.source_account && a.source_account === b.source_account &&
  sourceKey(a) && sourceKey(b) && sourceKey(a) !== sourceKey(b);

function getDecisions(decisions) {
  const byEntry = new Map();
  for (const decision of decisions) {
    if (!decision?.entry_id) continue;
    addToIndex(byEntry, decision.entry_id, decision);
  }
  return byEntry;
}

function uniqueCandidates(candidates) {
  return [...new Map(candidates.map(candidate => [candidate.id, candidate])).values()];
}

function evaluateWeak(members, candidates, byEntry, claimed) {
  const requested = members.flatMap(member => byEntry.get(member.entry_id) ?? []);
  if (!requested.length) return candidates.length ? { reason: 'possible_duplicate' } : {};
  const [decision] = requested;
  if (requested.length === 1 && decision.action === 'new' && decision.candidate_id == null) return {};
  if (requested.length === 1 && decision.action === 'match') {
    const candidate = candidates.find(item => item.id === decision.candidate_id);
    if (candidate && !claimed.has(candidate.id)) return { candidate };
  }
  return { reason: 'invalid_decision' };
}

function canRecordFundingGap(row) {
  return !row.account_id && !!row.scope && !!row.platform && !!row.source_account &&
    !!(sourceKey(row) || (row.document_id && row.entry_id)) &&
    ['expense', 'income', 'refund'].includes(row.type);
}

function originalKeys(row, transactionId, orderId) {
  if (!row.platform || !row.source_account) return [];
  const scope = [row.platform, row.source_account];
  return [
    ...(transactionId ? [key([...scope, 'transaction', transactionId])] : []),
    ...(orderId ? [key([...scope, 'order', orderId])] : []),
  ];
}

function linkRefunds(events, stored) {
  const purchases = new Map();
  for (const event of [...stored, ...events]) {
    if (event.type !== 'expense') continue;
    for (const row of observations(event)) {
      for (const id of originalKeys(row, row.transaction_id, row.order_id)) addToIndex(purchases, id, event);
    }
  }
  for (const event of events) {
    if (event.type !== 'refund') continue;
    const originals = new Set();
    for (const row of observations(event)) {
      const keys = originalKeys(row, row.original_transaction_id,
        row.original_transaction_id ? null : row.order_id);
      for (const id of keys) {
        for (const purchase of purchases.get(id) ?? []) {
          if (!purchase.date || purchase.date > event.date || !sameScope(purchase, event) ||
              purchase.amount_minor < event.amount_minor) continue;
          if (purchase.occurred_at.length > 10 && event.occurred_at.length > 10 &&
              purchase.occurred_at > event.occurred_at) continue;
          originals.add(purchase.event_id);
        }
      }
    }
    if (originals.size === 1) [event.original_event_id] = originals;
  }
}

function inPeriod(day, period) {
  if (typeof period === 'string' && /^\d{4}-\d{2}$/.test(period)) return day.slice(0, 7) === period;
  if (period && typeof period === 'object') {
    return (!period.start || day > period.start) && (!period.end || day <= period.end);
  }
  return true;
}

/**
 * Pure statement preview. Decisions are { entry_id, action: 'match', candidate_id }
 * or { entry_id, action: 'new' }. They apply only to weak candidates.
 * Monetary totals cover new projections in YYYY-MM or (start, end] when supplied.
 */
export async function buildStatementPreview({ entries = [], events = [], flows = [], decisions = [], period } = {}) {
  const result = {
    items: [], events: [], evidence: [],
    totals: { new: 0, duplicate: 0, review: 0, inactive: 0, by_kind_minor: {} },
  };
  const rows = entries.map(normalizeEntry);
  const ordered = [...rows].sort((a, b) => compareText(a.entry_id, b.entry_id));
  const stored = prepareStored(events);
  const ledger = ledgerCandidates(flows, stored);
  const byEntry = getDecisions(decisions);
  const weakEvents = new Map();
  const cashEvents = new Map();
  const observe = (event,planned=false) => {
    const candidate={id:event.event_id,event,row:event,planned};
    addToIndex(weakEvents,weakKey(event),candidate);
    addToIndex(cashEvents,signedCashKey(event),candidate);
  };
  for (const event of stored) observe(event);
  const claimed = new Set();
  const representedFlows = new Set();
  const items = new Map();
  const linkedEvidence = new Set();
  function link(row, event_id, status, role = status === 'new' ? 'primary' : 'duplicate') {
    items.set(row, { entry_id: row.entry_id, status, event_id });
    const evidenceKey = key([row.entry_id, event_id]);
    if (!linkedEvidence.has(evidenceKey)) {
      linkedEvidence.add(evidenceKey);
      result.evidence.push({ entry_id: row.entry_id, event_id, role });
    }
  }
  function review(members, reason, candidates = []) {
    const candidate_ids = candidates.map(candidate => candidate.id).sort(compareText);
    for (const member of members) {
      const suggestions=bankSuggestions(member,candidates.filter(candidate=>candidate.row));
      items.set(member, {
        entry_id: member.entry_id, status: 'review', reason,
        ...(candidate_ids.length ? { candidate_ids } : {}),
        ...(suggestions.length?{match_suggestions:suggestions}:{}),
      });
    }
  }
  async function accept(row, associated, flowKey, existingLegs) {
    const event_id = await stableId(row);
    const event = makeEvent(row, event_id, existingLegs ?? row.funding_legs ?? []);
    event.source_matches = associated.filter(member => member.entry_id !== row.entry_id)
      .sort((a, b) => compareText(a.entry_id, b.entry_id));
    if (flowKey) {
      event.existing_flow_key = flowKey;
      event.flow_keys = [flowKey];
      event.planned_flows = [];
      claimed.add(flowKey);
      representedFlows.add(flowKey);
    }
    result.events.push(event);
    observe(event,!flowKey);
    for (const member of associated) {
      link(member, event_id, member === row && !flowKey ? 'new' : 'duplicate',
        member === row ? 'primary' : 'duplicate');
    }
    if (!flowKey && inPeriod(row.date, period)) {
      const total = (result.totals.by_kind_minor[row.type] ?? 0) + row.amount_minor;
      if (!Number.isSafeInteger(total)) throw new RangeError('Statement total exceeds safe integer range');
      result.totals.by_kind_minor[row.type] = total;
    }
  }
  const active = ordered.filter(row => {
    if (row.state === 'inactive') {
      items.set(row, { entry_id: row.entry_id, status: 'inactive' });
      return false;
    }
    const reason = reviewReason(row);
    if (!reason) return true;
    items.set(row, { entry_id: row.entry_id, status: 'review', reason });
    return false;
  });
  const groups = exactGroups(active, stored);
  const referenceMatches = matchReferences(groups, stored);
  const exactClaims = new Map();
  const claimants = new Map();
  for (const group of groups) {
    const claims = group.members.flatMap(row =>
      [sourceKey(row), entryKey(row)].flatMap(id => ledger.exact.get(id) ?? []));
    const unique = uniqueCandidates(claims);
    exactClaims.set(group, unique);
    for (const candidate of unique) if (candidate.flow_key) addToIndex(claimants, candidate.id, group);
  }
  for (const id of claimants.keys()) claimed.add(id);
  // With both receipts in the same batch, keep the payment-channel record as
  // the economic event and offer the bank posting as corroboration.
  const primaryFirst=[...groups].sort((a,b)=>Number(bankChannel(a.row))-Number(bankChannel(b.row)));
  for (const group of primaryFirst) {
    const { members, row, candidates, conflict } = group;
    const reference = referenceMatches.get(group);
    const knownEventIds = reference?.anchor?.event ? [reference.anchor.event.event_id] :
      candidates.map(event => event.event_id);
    const keys = exactClaims.get(group);
    const strong = uniqueCandidates([...knownEventIds.map(id => ({ id })), ...keys]);
    if (reference?.candidates) {
      review(members, 'ambiguous_payment_reference',
        uniqueCandidates([...strong, ...reference.candidates.map(id => ({ id }))]));
    } else if (reference && !reference.anchor.event && reference.anchor !== group) {
      continue;
    } else if (conflict || knownEventIds.length > 1) {
      review(members, conflict ? 'conflicting_source_identity' : 'ambiguous_source_identity', strong);
    } else if (knownEventIds.length === 1) {
      if (strong.length > 1) review(members, 'conflicting_source_flow', strong);
      else for (const member of members) link(member, knownEventIds[0], 'duplicate');
    } else {
      const associated = reference ? reference.component.flatMap(current => current.members) : members;
      const exact = uniqueCandidates(reference
        ? reference.component.flatMap(current => exactClaims.get(current)) : exactClaims.get(group));
      if (exact.length) {
        const [candidate] = exact;
        const sameCash = row.funding_legs?.length
          ? weakKey(row) === weakKey(candidate.row)
          : !row.account_id && !!weakKey(candidate.row) && row.date === candidate.row.date &&
            row.amount_minor === candidate.row.amount_minor && cashKind(row) === cashKind(candidate.row);
        const valid = exact.length === 1 && sameCash &&
          sameScope(row, candidate.row) && (claimants.get(candidate.id)?.length ?? 0) <= 1;
        if (!valid) review(associated, 'conflicting_source_flow', exact);
        else if (candidate.event) {
          for (const member of associated) link(member, candidate.id, 'duplicate');
        } else {
          await accept(row, associated, candidate.flow_key, candidate.row.funding_legs);
        }
        continue;
      }
      if (!row.funding_legs?.length && !canRecordFundingGap(row)) {
        review(associated, 'unresolved_funding');
        continue;
      }
      const identity = weakKey(row);
      const possible = [
        ...(ledger.weak.get(identity) ?? []).filter(candidate => !representedFlows.has(candidate.id)),
        ...(weakEvents.get(identity) ?? []),
      ].filter(candidate => {
        const known = candidate.event ? observations(candidate.event) : [candidate.row];
        return known.every(other => associated.every(member => sameScope(member, other) && !independent(member, other))) &&
          (!candidate.planned || known.some(other => associated.some(member => member.document_id !== other.document_id)));
      });
      const weak = uniqueCandidates(possible);
      if(!weak.length&&signedCashKey(row)){
        const cashKey=signedCashKey(row);
        const cashCandidates=uniqueCandidates([...(ledger.cash.get(cashKey)??[]),...(cashEvents.get(cashKey)??[])])
          .filter(candidate=>{
            if(cashKind(row)===cashKind(candidate.row)||!sameScope(row,candidate.row))return false;
            const support=bankMatchSuggestion(row,candidate);
            return support?.basis==='bank_and_payment_channel'&&support.merchant_agrees&&
              ['same_second','same_minute','nearby'].includes(support.time_relation);
          });
        if(cashCandidates.length){
          review(associated,'bank_economic_type_conflict',cashCandidates);
          continue;
        }
      }
      const chosen = evaluateWeak(associated, weak, byEntry, claimed);
      if (chosen.reason) review(associated, chosen.reason, weak);
      else if (chosen.candidate?.event) {
        claimed.add(chosen.candidate.id);
        for (const member of associated) link(member, chosen.candidate.id, 'duplicate');
      } else {
        await accept(row, associated, chosen.candidate?.flow_key);
      }
    }
  }
  linkRefunds(result.events, stored);
  result.items = rows.map(row => items.get(row));
  for (const { status } of result.items) result.totals[status]++;
  return result;
}
