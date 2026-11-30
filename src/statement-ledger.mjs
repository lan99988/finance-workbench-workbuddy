import { getFeishuToken } from './auth.mjs';
import { client, FeishuError } from './feishu.mjs';
import { SIX_TABLE_SCHEMAS } from './schema.mjs';
import { allocateShares } from './domain.mjs';
import { hash, stable, text } from './life-domain.mjs';
import { createStatementStore, STATEMENT_TABLES } from './statement-store.mjs';
import {reimbursementAllocations,reimbursementMatchingState} from './reimbursements.mjs';

export const statementCommitTools = new Set(['commit_finance_source_import', 'confirm_finance_matches']);
const economicTypes = new Set(['expense', 'income', 'refund']);
const recoveryPhases = new Set(['statement_rows', 'statement_upload', 'statement_item_life']);

export function statementLedgerView(state,user) {
  const reimbursements=reimbursementAllocations(state);
  return {
    status: 'completed',
    reimbursement: reimbursementMatchingState(state,user),
    accounts: state.active.accounts.map(row => row.data),
    flows: state.active.flows.map(row => ({...row.data,record_key:row.record_key,
      ...(typeof row.original?.occurred_at==='string'&&row.original.occurred_at.slice(0,10)===row.data.date?
        {occurred_at:row.original.occurred_at}:{}),
      ...(reimbursements.get(row.record_key)?.purchase_minor>0?{reimbursement_purchase_minor:reimbursements.get(row.record_key).purchase_minor}:{})})),
    committed: state.committed,
  };
}

export function reimbursedPurchaseEvents(ledger) {
  return new Set((ledger?.flows??[]).filter(row=>row.reimbursement_purchase_minor>0&&row.statement_event_id).map(row=>row.statement_event_id));
}

export function isUnfundedStatementFlow(data) {
  return data.account_id === null && typeof data.statement_event_id === 'string' &&
    economicTypes.has(data.kind) && data.mode === 'detail';
}

export function statementFlowFields(raw, data, id, fail) {
  if (data.mode !== 'detail') fail('invalid_statement_activity','账单只可新增逐笔流水');
  const statement_event_id = id(raw.statement_event_id, 'statement_event_id');
  if (![null, 'private', 'shared'].includes(raw.statement_scope)) {
    fail('invalid_ownership', '账单收支归属无效');
  }
  if (!/^statement-event:[a-f0-9]{64}$/.test(statement_event_id)) {
    fail('invalid_statement_activity', '账单流水缺少有效的交易引用');
  }
  const fields = {statement_event_id, statement_scope:raw.statement_scope};
  if (data.account_id === null && (!economicTypes.has(data.kind) || raw.statement_cash_only)) {
    fail('invalid_statement_activity', '未核实资金账户的流水无法用于现金对账');
  }
  if (raw.statement_cash_only === true) fields.statement_cash_only = true;
  if (raw.statement_internal_transfer === true) fields.statement_internal_transfer = true;
  if (raw.statement_coverage_complete === true) fields.statement_coverage_complete = true;
  if (raw.statement_payer_shares && !fields.statement_cash_only) {
    const shares = raw.statement_payer_shares.map(({member_id,bps}) => ({member_id,bps}));
    allocateShares(data.amount_minor, shares);
    fields.statement_payer_shares = shares;
  }
  if (raw.classification && !fields.statement_cash_only) fields.classification = raw.classification;
  if (raw.statement_source) fields.statement_source = raw.statement_source;
  if (Array.isArray(raw.products) && !fields.statement_cash_only) fields.products=raw.products;
  return fields;
}

export function planStatementCommit(args, state, { normalizeRecord, fail }) {
  if (!Array.isArray(args.records) || args.records.length > 3000 || !Array.isArray(args.reviews) ||
      typeof args.preview_id !== 'string' || typeof args.revision !== 'string' ||
      !/^commit-[a-f0-9]{64}$/.test(args.source_key ?? '')) {
    fail('invalid_input', '账单提交须引用有效的预览，单批最多3000条拟入账记录');
  }
  const usedKeys = new Set(state.all.flows.map(row => row.record_key));
  const planned = args.records.map(raw => {
    const row = normalizeRecord(raw,state,true);
    if (row.table !== 'flows' || usedKeys.has(row.record_key) ||
        !raw.statement_source || typeof raw.statement_source.entry_id !== 'string' ||
        ![row.data.statement_event_id, row.data.statement_event_id + ':cash:'].some((event,index) =>
          index ? row.record_key.startsWith('statement:' + event) : row.record_key === 'statement:' + event)) {
      fail('duplicate_statement_flow','账单流水键已存在或来源引用无效');
    }
    usedKeys.add(row.record_key);
    return {...row,original:raw};
  });
  const review_records = args.reviews.length > 50
    ? [{needs_review:true, source_id:args.preview_id, reason:'本批多条流水待核对，请分页查看导入预览'}]
    : args.reviews;
  return {planned, review_records, result:{
    status:review_records.length?'needs_review':'completed',
    preview_id:args.preview_id, revision:args.revision, summary:args.summary,
    imported:planned.length, review_count:args.reviews.length, auto_items:args.auto_items ?? 0,
  }};
}

const orderByKey = entries => [...entries].sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0);
export async function statementManifest(entries, hashValue) {
  return {count:entries.length, hash:await hashValue(orderByKey(entries))};
}

export async function verifyStatementManifest(batch, rows, {
  hashValue, stripStorage, checkReadable = false,
}) {
  const matching = rows.filter(row => row.request_id === batch.request_id);
  if (!batch.statement_manifest || matching.length !== batch.statement_manifest.count ||
      new Set(matching.map(row => row._storage_key)).size !== matching.length ||
      matching.some(row => row.user !== batch.user || row.table !== 'flows' || row.kind !== 'fact' ||
        (checkReadable && row._manual_amount !== undefined))) return false;
  const entries = await Promise.all(matching.map(async row => [row._storage_key, await hashValue(stripStorage(row))]));
  return (await statementManifest(entries,hashValue)).hash === batch.statement_manifest.hash;
}

export async function writeStatementFacts({env,user,guard,envelopes,factFields,canonical,hashValue}) {
  if (!envelopes.length) return;
  const bindings = JSON.parse(env.FEISHU_TABLE_IDS);
  const definition = SIX_TABLE_SCHEMAS.find(table => table.key === 'flows');
  const tableId = bindings.flows ?? bindings[definition.name];
  if (typeof tableId !== 'string' || !/^[A-Za-z0-9_-]+$/.test(tableId)) {
    throw new FeishuError('configuration', '流水表绑定无效');
  }
  const api = client({appToken:env.FEISHU_APP_TOKEN, getToken:() => getFeishuToken(env,user), fetchImpl:env.FINANCE_FETCH || fetch});
  const path = `${api.tablesPath}/${tableId}/records/batch_create`;
  for (let from = 0; from < envelopes.length; from += 200) {
    const chunk = envelopes.slice(from,from+200);
    const payload = chunk.map(({storage_key,envelope}) =>
      ({fields:{...factFields(envelope), 记录键:storage_key, 正文:canonical(envelope)}}));
    const expected = new Map(payload.map(({fields}) => [fields.记录键, fields]));
    const evidence = {
      table:'flows', count:chunk.length,
      chunk_hash:await hashValue(orderByKey(chunk.map(row => [row.storage_key,row.body_hash]))),
      keys:chunk.map(row => row.storage_key),
    };
    const {records} = await api.request(path,{
      method:'POST', json:{records:payload},
      beforeSend:guard && (() => guard.beforeWrite('statement_facts',evidence)),
    });
    if (!Array.isArray(records) || records.length !== payload.length ||
        new Set(records.map(row => row?.record_id)).size !== records.length) {
      throw new FeishuError('unknown','飞书账单流水响应不完整');
    }
    for (const row of records) {
      const key = text(row?.fields?.记录键), desired = expected.get(key);
      if (!desired || !/^rec[A-Za-z0-9_-]+$/.test(row?.record_id ?? '') ||
          text(row.fields.正文) !== desired.正文 || Number(row.fields.金额分) !== desired.金额分) {
        throw new FeishuError('unknown','飞书账单流水响应与拟入账内容不符');
      }
      expected.delete(key);
    }
    if (guard) await guard.confirmWrite('statement_facts',evidence);
  }
}

export async function statementFactsObserved(batch, evidence, rows, hashValue, stripStorage) {
  if (evidence?.table !== 'flows' || !Array.isArray(evidence.keys) ||
      evidence.count !== evidence.keys.length || !evidence.count ||
      new Set(evidence.keys).size !== evidence.count) return false;
  const keys = new Set(evidence.keys);
  const matches = rows.filter(row => row.user === batch.user && row.request_id === batch.request_id && keys.has(row._storage_key));
  if (matches.length !== keys.size || new Set(matches.map(row=>row._storage_key)).size !== keys.size) return false;
  const entries = await Promise.all(matches.map(async row => [row._storage_key,await hashValue(stripStorage(row))]));
  return (await statementManifest(entries,hashValue)).hash === evidence.chunk_hash;
}

export async function statementSourceManifest(rows) {
  const entries = await Promise.all(rows.map(async ({key,data})=>[key,await hash(data)]));
  return statementManifest(entries,hash);
}

const stagingTables = new Set(STATEMENT_TABLES.map(table=>table.key)
  .filter(key=>!['source_imports','source_documents','source_entries'].includes(key)));

export async function verifyStatementSource(env,user,batch) {
  const store=createStatementStore(env,user);
  const marker=(await store.get('source_imports',batch.statement_source_key))?.data;
  if (marker?.request_id!==batch.request_id || marker.actor!==user ||
      marker.preview_id!==batch.result.preview_id || marker.revision!==batch.result.revision ||
      marker.projection_count!==batch.statement_manifest.count || marker.state!=='staged' ||
      !Array.isArray(marker.document_ids) || !marker.sources ||
      await hash(marker)!==batch.statement_source_hash) return false;
  const docs=await Promise.all(marker.document_ids.map(id=>store.source(id)));
  if (docs.some(doc=>!doc)) return false;
  const checks=await Promise.all(Object.entries(marker.sources).map(async ([table,expected])=>{
    if (!stagingTables.has(table)) return false;
    const rows=(await store.list(table)).filter(row=>row.data.request_id===batch.request_id &&
      row.data.preview_id===batch.result.preview_id);
    if (new Set(rows.map(row=>row.key)).size!==rows.length) return false;
    const observed=await statementSourceManifest(rows);
    return observed.count===expected.count && observed.hash===expected.hash;
  }));
  return checks.every(Boolean);
}

export function isStatementSideEffect(phase) {
  return recoveryPhases.has(phase);
}

export async function inspectStatementSideEffect(source, {env,user,requestId,readLifeStatus}) {
  const {phase, checkpoint, tool} = source;
  const evidence = checkpoint?.evidence;
  const pending = {status:'unknown',request_id:requestId,phase,code:'statement_recovery_evidence_required',
    message:'来源或物品写入尚待原操作核实。请保留原请求编号。'};
  if (!evidence || checkpoint.scope?.request_id !== requestId || checkpoint.scope.tool !== tool) {
    return {result:pending};
  }
  const store = createStatementStore(env,user);
  let observed;
  if (phase === 'statement_rows') observed = await store.verifyRows(evidence);
  if (phase === 'statement_upload') {
    const document = evidence.document;
    const saved = await store.get('source_documents',document.document_id);
    observed = saved?.data.state === 'retained' && saved.data.sha256 === document.sha256 && saved.attachments.length === 1;
    if (!observed && checkpoint.state === 'confirmed' && evidence.file_token &&
        (!saved || saved.data.sha256 === document.sha256)) {
      return {result:pending,resume:async guard=>{
        await createStatementStore({...env,FINANCE_WRITE_CONTEXT:guard},user)
          .put('source_documents',document.document_id,document,[{file_token:evidence.file_token}]);
        return statementRetry(requestId);
      }};
    }
  }
  if (phase === 'statement_item_life') {
    const life = await readLifeStatus(evidence.request_id);
    observed = life?.status === 'completed' && life.verified === true && life.result?.id === evidence.item_id;
  }
  return observed ? {result:pending,resume:async () => statementRetry(requestId)} : {result:pending};
}

function statementRetry(request_id) {
  return {status:'not_started',state:'not_started',request_id,code:'statement_checkpoint_verified',
    message:'原检查点已核实，可以沿用原请求编号继续处理。'};
}
