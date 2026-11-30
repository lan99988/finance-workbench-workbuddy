import test from 'node:test';
import assert from 'node:assert/strict';
import { buildStatementPreview } from '../src/statement-matching.mjs';

function entry(entry_id, overrides = {}) {
  return {
    entry_id, document_id: 'document-1', platform: 'alipay', source_account: 'alice-alipay',
    account_id: 'wallet', scope: 'private', occurred_at: '2026-11-03T10:30:00+08:00',
    amount_minor: 2800, type: 'expense', direction: 'out', state: 'active',
    transaction_id: null, refund_id: null, original_transaction_id: null, order_id: null,
    payment_reference: null, merchant: 'Shop', description: 'Purchase', payment_method: 'balance',
    ...overrides,
  };
}

test('previews a funded active entry without mutating its source', async () => {
  const input = Object.freeze({
    entries: Object.freeze([Object.freeze(entry('purchase', { transaction_id: '000123' }))]),
    period: '2026-11',
  });
  const result = await buildStatementPreview(input);
  assert.deepEqual(result, await buildStatementPreview(input));
  const [event] = result.events;
  assert.match(event.event_id, /^statement-event:[a-f0-9]{64}$/);
  assert.deepEqual(result.items, [{ entry_id: 'purchase', status: 'new', event_id: event.event_id }]);
  assert.deepEqual(result.evidence, [{ entry_id: 'purchase', event_id: event.event_id, role: 'primary' }]);
  assert.equal(event.transaction_id, '000123');
  assert.equal(event.original_event_id, null);
  assert.equal(event.occurred_at, '2026-11-03T02:30:00.000Z');
  assert.deepEqual(event.planned_flows, [{
    record_key: event.flow_keys[0], account_id: 'wallet', amount_minor: 2800, kind: 'expense', date: '2026-11-03',
  }]);
  assert.equal(result.totals.new, 1);
  assert.deepEqual(result.totals.by_kind_minor, { expense: 2800 });
});

test('uses a channel, source account and type to match an exact ID across imports', async () => {
  const first = entry('first', { transaction_id: 'same-id' });
  const [stored] = (await buildStatementPreview({ entries: [first] })).events;
  const entries = [
    entry('different-id', { transaction_id: 'another-id' }),
    entry('overlap', { document_id: 'other-document', transaction_id: 'same-id' }),
    entry('different-account', { source_account: 'other-alipay', account_id: 'other-wallet', transaction_id: 'same-id' }),
    entry('different-type', { type: 'income', direction: 'in', transaction_id: 'same-id' }),
  ];
  const { items, events, evidence } = await buildStatementPreview({ entries, events: [stored] });
  assert.deepEqual(items.map(item => item.status), ['new', 'duplicate', 'new', 'new']);
  assert.equal(items[1].event_id, stored.event_id);
  assert.equal(events.length, 3);
  assert.deepEqual(evidence.find(row => row.entry_id === 'overlap'), {
    entry_id: 'overlap', event_id: stored.event_id, role: 'duplicate',
  });
});

test('a repeated exact source key in one preview always produces the same single event', async () => {
  const a = entry('a', { transaction_id: 'order', document_id: 'a-document' });
  const b = entry('b', { transaction_id: 'order', document_id: 'b-document' });
  const first = await buildStatementPreview({ entries: [b, a] });
  const second = await buildStatementPreview({ entries: [a, b] });
  assert.deepEqual(first.events, second.events);
  assert.deepEqual(first.items.map(row => row.status), ['duplicate', 'new']);
  assert.deepEqual(second.items.map(row => row.status), ['new', 'duplicate']);
});

test('conflicting amounts and multiple stored owners of an exact key require review', async () => {
  const source = entry('stored', { transaction_id: 'same-id' });
  const events = [{ ...source, event_id: 'event-1' }, { ...source, event_id: 'event-2' }];
  const ambiguous = await buildStatementPreview({ entries: [entry('new', { transaction_id: 'same-id' })], events });
  assert.equal(ambiguous.items[0].status, 'review');
  assert.deepEqual(ambiguous.items[0].candidate_ids, ['event-1', 'event-2']);
  const conflict = await buildStatementPreview({
    entries: [entry('new', { transaction_id: 'same-id', amount_minor: 2900 })], events: events.slice(0, 1),
  });
  assert.equal(conflict.items[0].status, 'review');
  assert.equal(conflict.events.length, 0);
});

test('skips inactive rows and sends uncertain classification or funding to review', async () => {
  const entries = [
    entry('void', { state: 'inactive' }),
    entry('parser-review', { state: 'review' }),
    entry('unknown-type', { type: 'unknown' }),
    entry('unmapped', { account_id: null, scope: null }),
    entry('mixed-unresolved', { payment_method: '组合支付' }),
    entry('mixed-mismatch', { funding_legs: [{ account_id: 'bank', amount_minor: 2700 }] }),
  ];
  const result = await buildStatementPreview({ entries });
  assert.deepEqual(result.items.map(row => row.status), ['inactive', 'review', 'review', 'review', 'review', 'review']);
  assert.deepEqual(result.events, []);
  assert.deepEqual(result.evidence, []);
});

test('projects a mixed payment once across its verified funding accounts', async () => {
  const split = entry('split', {
    account_id: null, payment_method: '组合支付', coverage_id: 'full-november',
    funding_legs: Object.freeze([
      Object.freeze({ account_id: 'wechat', amount_minor: 700 }),
      Object.freeze({ account_id: 'bank', amount_minor: 2100 }),
    ]),
  });
  const { events, totals } = await buildStatementPreview({ entries: [split] });
  assert.deepEqual(events[0].planned_flows.map(flow => [flow.account_id, flow.amount_minor, flow.coverage_id]), [
    ['bank', 2100, 'full-november'], ['wechat', 700, 'full-november'],
  ]);
  assert.equal(events[0].account_id, null);
  assert.equal(totals.by_kind_minor.expense, 2800);
});

test('uses the parser classification for transfers and investments', async () => {
  const { events, totals } = await buildStatementPreview({ entries: [
    entry('buy', { type: 'investment_buy' }),
    entry('in', { type: 'transfer', direction: 'in' }),
    entry('out', { type: 'transfer_out' }),
  ] });
  assert.deepEqual(events.map(event => event.planned_flows[0].kind), ['investment_buy', 'transfer_in', 'transfer_out']);
  assert.deepEqual(totals.by_kind_minor, { investment_buy: 2800, transfer_in: 2800, transfer_out: 2800 });
});

function bank(entry_id, overrides = {}) {
  return entry(entry_id, {
    platform: 'bank', source_account: 'bank-statement', account_id: 'bank-card',
    payment_method: null, ...overrides,
  });
}

test('a bank screenshot without a shared ID proposes the wallet receipt as primary and keeps time precision', async () => {
  const wallet = entry('z-wallet', {document_id:'wallet-document',account_id:'bank-card',
    transaction_id:'wallet-order',merchant:'广东财政',occurred_at:'2026-11-03T10:30:48+08:00'});
  const posting = bank('a-posting', {document_id:'bank-document',merchant:'财付通－微信支付－广东财政',
    occurred_at:'2026-11-03',location:{displayed_time:'10:30',time_precision:'minute'},
    raw:{balance_after_minor:12000}});
  wallet.platform='wechat';
  const initial = await buildStatementPreview({entries:[posting,wallet]});
  const [bankItem, walletItem] = initial.items;
  assert.equal(walletItem.status,'new');
  assert.equal(bankItem.status,'review');
  assert.deepEqual(bankItem.candidate_ids,[walletItem.event_id]);
  assert.equal(bankItem.match_suggestions[0].basis,'bank_and_payment_channel');
  assert.equal(bankItem.match_suggestions[0].time_relation,'same_minute');
  assert.equal(bankItem.match_suggestions[0].merchant_agrees,true);
  const accepted=await buildStatementPreview({entries:[posting,wallet],
    decisions:[{entry_id:posting.entry_id,action:'match',candidate_id:walletItem.event_id}]});
  assert.deepEqual(accepted.items.map(row=>row.status),['duplicate','new']);
  assert.equal(accepted.events[0].merchant,'广东财政');
  assert.deepEqual(accepted.totals.by_kind_minor,{expense:2800});
  assert.equal(accepted.evidence.length,2);
});

test('a day-only amount without comparable names does not become a time or merchant match', async () => {
  const receipt=entry('wallet-receipt',{account_id:'bank-card',platform:'alipay',document_id:'wallet',
    merchant:'便利店'});
  const masked=bank('posting',{merchant:'支付宝（支付宝-…）',document_id:'bank',
    occurred_at:'2026-11-03'});
  const result=await buildStatementPreview({entries:[receipt,masked]});
  const candidate=result.items[1].match_suggestions[0];
  assert.equal(candidate.time_relation,'unknown');
  assert.equal(candidate.merchant_agrees,false);
  assert.equal(result.items[1].status,'review');
});

test('different balances help distinguish same-minute rows from overlapping bank captures', async () => {
  const stored=(await buildStatementPreview({entries:[bank('earlier',{document_id:'first',
    merchant:'广东财政',raw:{balance_after_minor:125000}})]})).events;
  const same=bank('overlap',{document_id:'next',merchant:'广东财政',raw:{balance_after_minor:125000}});
  const different=bank('separate',{document_id:'next',merchant:'广东财政',raw:{balance_after_minor:122200}});
  const result=await buildStatementPreview({entries:[same,different],events:stored});
  assert.equal(result.items[0].status,'review');
  assert.equal(result.items[0].match_suggestions[0].balance_relation,'same');
  assert.equal(result.items[1].status,'review');
  assert.equal(result.items[1].match_suggestions[0].balance_relation,'different');
});

test('a bank recharge label cannot silently create a second debit beside a matching purchase', async () => {
  const purchase=entry('payment-order',{document_id:'alipay-export',account_id:'bank-card',
    merchant:'文具店',occurred_at:'2026-11-03T10:30:42+08:00'});
  const posting=bank('statement-row',{document_id:'cc-bank',type:'transfer',direction:'out',
    merchant:'支付宝－淘宝－文具店',occurred_at:'2026-11-03',location:{displayed_time:'10:30'}});
  const result=await buildStatementPreview({entries:[purchase,posting]});
  assert.equal(result.items[1].reason,'bank_economic_type_conflict');
  assert.deepEqual(result.totals.by_kind_minor,{expense:2800});
  assert.equal(result.items[1].match_suggestions[0].merchant_agrees,true);
});

test('a shared payment reference and corroborated bank-card funding link two channels', async () => {
  const wallet = entry('wallet-payment', {
    account_id: 'bank-card', transaction_id: 'wallet-id', payment_reference: 'ref-001',
    payment_method: 'bank_card',
  });
  const debit = bank('bank-posting', { transaction_id: 'bank-id', payment_reference: 'ref-001' });
  const { items, events, evidence } = await buildStatementPreview({ entries: [wallet, debit] });
  assert.equal(events.length, 1);
  assert.equal(items[0].event_id, items[1].event_id);
  assert.equal(evidence.length, 2);
  const reposted = await buildStatementPreview({
    entries: [{ ...wallet, entry_id: 'repost', payment_reference: null }], events,
  });
  assert.equal(reposted.items[0].status, 'duplicate');
  assert.equal(reposted.items[0].event_id, events[0].event_id);
});

test('a shared reference alone or different funding accounts cannot cause an automatic merge', async () => {
  const debit = bank('debit', { payment_reference: 'ref-001' });
  const unclear = entry('wallet', {
    account_id: 'bank-card', payment_reference: 'ref-001', payment_method: 'unknown',
  });
  const unverified = await buildStatementPreview({ entries: [unclear, debit] });
  assert.equal(unverified.evidence.filter(e => e.role === 'duplicate').length, 0);
  const different = await buildStatementPreview({
    entries: [{ ...unclear, account_id: 'other-card', payment_method: 'bank_card' }, debit],
  });
  assert.equal(different.events.length, 2);
});

test('a verified bank leg attaches as evidence to the gross mixed payment', async () => {
  const mixed = entry('mixed', {
    account_id: null, amount_minor: 3000, payment_method: 'mixed', payment_reference: 'mixed-ref',
    funding_legs: [{ account_id: 'bank-card', amount_minor: 2100 }, { account_id: 'wallet', amount_minor: 900 }],
  });
  const debit = bank('bank-leg', { amount_minor: 2100, payment_reference: 'mixed-ref' });
  const result = await buildStatementPreview({ entries: [debit, mixed] });
  assert.deepEqual(result.items.map(item => item.status), ['duplicate', 'new']);
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0].amount_minor, 3000);
  assert.equal(result.totals.by_kind_minor.expense, 3000);
  const oldLeg = await buildStatementPreview({ entries: [debit] });
  const pending = await buildStatementPreview({ entries: [mixed], events: oldLeg.events });
  assert.equal(pending.items[0].status, 'review');
  assert.equal(pending.events.length, 0);
});

test('a shared reference with multiple stored event candidates cannot pick a winner', async () => {
  const first = bank('a', { transaction_id: 'a-tx', payment_reference: 'conflict-ref' });
  const second = bank('b', { transaction_id: 'b-tx', payment_reference: 'conflict-ref' });
  const { events } = await buildStatementPreview({ entries: [first, second] });
  assert.equal(events.length, 2);
  const current = await buildStatementPreview({ events, entries: [entry('wallet', {
    transaction_id: 'wallet-tx', account_id: 'bank-card', payment_method: 'bank_card',
    payment_reference: 'conflict-ref',
  })] });
  assert.equal(current.items[0].status, 'review');
  assert.deepEqual(current.items[0].candidate_ids, events.map(event => event.event_id).sort());
});

function legacyFlow(record_key, overrides = {}) {
  return { record_key, data: {
    account_id: 'wallet', kind: 'expense', date: '2026-11-03', amount_minor: 2800,
    ...overrides,
  } };
}

test('links a legacy detail by exact source key without planning another flow', async () => {
  const result = await buildStatementPreview({
    entries: [entry('original-source')],
    flows: [legacyFlow('legacy-ledger-key', { source_id: 'original-source' })],
  });
  assert.equal(result.items[0].status, 'duplicate');
  assert.equal(result.events[0].existing_flow_key, 'legacy-ledger-key');
  assert.deepEqual(result.events[0].flow_keys, ['legacy-ledger-key']);
  assert.deepEqual(result.events[0].planned_flows, []);
  assert.deepEqual(result.totals.by_kind_minor, {});
});

test('same account, amount, day and kind surface deduplicated weak candidates', async () => {
  const flows = [legacyFlow('f2'), legacyFlow('f1'), legacyFlow('f1'),
    legacyFlow('summary', { mode: 'summary' }), { ...legacyFlow('void'), void: true }];
  const current = entry('incoming');
  let result = await buildStatementPreview({ entries: [current], flows });
  assert.equal(result.items[0].status, 'review');
  assert.deepEqual(result.items[0].candidate_ids, ['f1', 'f2']);

  result = await buildStatementPreview({ entries: [current], flows,
    decisions: [{ entry_id: 'incoming', action: 'match', candidate_id: 'f2' }] });
  assert.equal(result.items[0].status, 'duplicate');
  assert.equal(result.events[0].existing_flow_key, 'f2');

  result = await buildStatementPreview({ entries: [current], flows,
    decisions: [{ entry_id: 'incoming', action: 'match', candidate_id: 'summary' }] });
  assert.equal(result.items[0].status, 'review');
  assert.equal(result.items[0].reason, 'invalid_decision');

  result = await buildStatementPreview({ entries: [current], flows,
    decisions: [{ entry_id: 'incoming', action: 'new' }] });
  assert.equal(result.items[0].status, 'new');
  assert.equal(result.events[0].planned_flows.length, 1);
});

test('a weak event match validates the selected event and does not re-offer its ledger projection', async () => {
  const [stored] = (await buildStatementPreview({
    entries: [entry('old', { document_id: 'other', transaction_id: 'known-id' })],
  })).events;
  const flows = [legacyFlow(stored.flow_keys[0])];
  const incoming = entry('incoming');
  const preview = await buildStatementPreview({ entries: [incoming], events: [stored], flows });
  assert.deepEqual(preview.items[0].candidate_ids, [stored.event_id]);
  const decided = await buildStatementPreview({ entries: [incoming], events: [stored], flows,
    decisions: [{ entry_id: 'incoming', action: 'match', candidate_id: stored.event_id }] });
  assert.equal(decided.items[0].event_id, stored.event_id);
  assert.equal(decided.events.length, 0);
  const independent = await buildStatementPreview({
    entries: [{ ...incoming, transaction_id: 'different-id' }], events: [stored], flows,
  });
  assert.equal(independent.items[0].status, 'new');
});

test('classifies credit card repayment as a cash transfer', async () => {
  const { events } = await buildStatementPreview({ entries: [entry('repayment', { type: 'liability_payment' })] });
  assert.equal(events[0].type, 'liability_payment');
  assert.equal(events[0].planned_flows[0].kind, 'transfer_out');
});

test('confirmed source evidence can record economic movements with unknown cash accounts', async () => {
  const unknown = { account_id: null, scope: 'shared', payment_method: null };
  const rows = [
    entry('expense-evidence', unknown),
    entry('income-evidence', { ...unknown, type: 'income', direction: 'in' }),
    entry('refund-evidence', { ...unknown, type: 'refund', direction: 'in', refund_id: 'r1' }),
    entry('scope-unknown', { ...unknown, scope: null }),
    entry('unresolved-split', { ...unknown, payment_method: 'split', transaction_id: 'split-tx' }),
    entry('transfer-evidence', { ...unknown, type: 'transfer_out' }),
  ];
  const result = await buildStatementPreview({ entries: rows });
  assert.deepEqual(result.items.map(item => item.status), ['new', 'new', 'new', 'review', 'review', 'review']);
  for (const event of result.events) {
    assert.equal(event.account_id, null);
    assert.deepEqual(event.funding_legs, []);
    assert.deepEqual(event.planned_flows, []);
    assert.equal(event.funding_gap, true);
  }
  assert.deepEqual(result.totals.by_kind_minor, { expense: 2800, income: 2800, refund: 2800 });
  const repost = await buildStatementPreview({ entries: [rows[0]], events: result.events });
  assert.equal(repost.items[0].status, 'duplicate');
});

test('refunds use their own source ID and link to an earlier unique purchase across periods', async () => {
  const purchase = entry('purchase', {
    occurred_at: '2026-10-31', transaction_id: 'purchase-id', order_id: 'order-1',
  });
  const refund = entry('refund', {
    type: 'refund', direction: 'in', amount_minor: 700, refund_id: 'refund-id',
    transaction_id: 'purchase-id', original_transaction_id: 'purchase-id', order_id: 'order-1',
  });
  const result = await buildStatementPreview({ entries: [
    refund, purchase,
    { ...refund, entry_id: 'refund-overlap', document_id: 'reupload' },
    { ...refund, entry_id: 'refund-second', refund_id: 'refund-2' },
  ], period: '2026-11' });
  assert.deepEqual(result.items.map(item => item.status), ['new', 'new', 'duplicate', 'new']);
  const purchaseId = result.events.find(event => event.type === 'expense').event_id;
  assert.deepEqual(result.events.filter(event => event.type === 'refund').map(event => event.original_event_id),
    [purchaseId, purchaseId]);
  assert.deepEqual(result.totals.by_kind_minor, { refund: 1400 });
});

test('a refund leaves the original empty when order or provider evidence is ambiguous', async () => {
  const purchases = [
    entry('first', { transaction_id: 'first-paid', order_id: 'order-1' }),
    entry('second', { transaction_id: 'second-paid', order_id: 'order-1' }),
  ];
  const refund = entry('refund', {
    type: 'refund', direction: 'in', order_id: 'order-1', amount_minor: 100, refund_id: 'refund-id',
  });
  const result = await buildStatementPreview({ entries: [...purchases, refund] });
  assert.equal(result.events.find(event => event.type === 'refund').original_event_id, null);

  const [purchase] = result.events.filter(event => event.type === 'expense');
  const scoped = await buildStatementPreview({
    entries: [{ ...refund, original_transaction_id: purchase.transaction_id, source_account: 'other-source' }],
    events: [purchase],
  });
  assert.equal(scoped.events[0].original_event_id, null);
});

test('maps statement card-method labels with a resolved backing account', async () => {
  const payment = entry('payment', {
    payment_method: '招商银行储蓄卡（1234）', account_id: 'bank-card', payment_reference: 'card-reference',
  });
  const debit = bank('bank-debit', { payment_reference: 'card-reference' });
  const result = await buildStatementPreview({ entries: [payment, debit] });
  assert.equal(result.events.length, 1);
  assert.equal(result.items[0].event_id, result.items[1].event_id);
});

test('exact identities pointing to an existing event and a separate legacy flow need review', async () => {
  const prior = entry('old', { transaction_id: 'tx' });
  const [event] = (await buildStatementPreview({ entries: [prior] })).events;
  const incoming = { ...prior, entry_id: 'incoming' };
  const result = await buildStatementPreview({
    entries: [incoming], events: [event], flows: [legacyFlow('incoming')],
  });
  assert.equal(result.items[0].status, 'review');
  assert.deepEqual(result.items[0].candidate_ids, ['incoming', event.event_id]);
});

test('repeated identical source evidence is emitted only once', async () => {
  const source = entry('same-evidence');
  const result = await buildStatementPreview({ entries: [source, source] });
  assert.equal(result.events.length, 1);
  assert.equal(result.evidence.length, 1);
  assert.equal(result.evidence[0].role, 'primary');
});
