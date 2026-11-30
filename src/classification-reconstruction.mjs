import {CLASSIFICATION_MUTATION,MAX_CLASSIFICATION_ITEMS,isClassifiable,isObject} from './classification-model.mjs';
import {statementCommitTools,verifyStatementManifest} from './statement-ledger.mjs';

const nonempty = value => typeof value === 'string' && value.length > 0;
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

function uniqueBy(rows,key) {
  const index = new Map();
  for (const row of rows) {
    const id = key(row);
    index.set(id,index.has(id) ? null : row);
  }
  return index;
}

function sameAttachments(expected,source) {
  return Array.isArray(expected) && Array.isArray(source) && expected.length === source.length &&
    expected.every((file,index) => isObject(file) && Object.keys(file).length === 1 &&
      nonempty(file.file_token) && file.file_token === source[index]?.file_token);
}

// The legacy planner walks back until it finds receipts or an explicit source.
async function classificationLineage(target,byStorage,verifyPrior) {
  let row = target;
  while (row) {
    const provenance = await verifyPrior(row);
    if (!provenance) return null;
    const {attachments} = provenance;
    if (!Array.isArray(attachments) || attachments.some(file => !nonempty(file?.file_token))) return null;
    if (attachments.length || row.classification_source_record_id || row.previous_storage_key === undefined) {
      const recordId = row.classification_source_record_id ?? row._record_id;
      const requestId = row.classification_source_request_id ?? row.request_id;
      if (!nonempty(recordId) || !nonempty(requestId)) return null;
      return {attachments,classification_source_record_id:recordId,classification_source_request_id:requestId};
    }
    const previous = byStorage.get(row.previous_storage_key);
    if (!previous || previous.record_key !== row.record_key || previous.version >= row.version) return null;
    row = previous;
  }
  return null;
}

/** Rebuild a legacy apply from the audit and committed ledger snapshot, without writing either. */
export async function reconstructClassificationEnvelopes(batch,state,user,{hash,stripStorage}) {
  const expected = batch?.expected;
  const items = batch?.result?.items;
  const flows = state?.all?.flows;
  if (!nonempty(user) || batch?.user !== user || batch.schema_version !== 1 || batch.kind !== 'operation' ||
      batch.tool !== CLASSIFICATION_MUTATION || Object.hasOwn(batch,'classification_continuation') ||
      batch.uploads_complete !== true || !Array.isArray(batch.files) || batch.files.length ||
      !Array.isArray(batch.attachments) || batch.attachments.length || !nonempty(batch.request_id) ||
      !nonempty(batch.created_at) || batch.result?.status !== 'completed' ||
      batch.result.classification_action !== 'apply' || !Array.isArray(expected) ||
      !expected.length || expected.length > MAX_CLASSIFICATION_ITEMS ||
      !Array.isArray(items) || items.length !== expected.length ||
      !Array.isArray(flows) || !Array.isArray(state.active?.flows) || !Array.isArray(state.active.accounts) ||
      !Array.isArray(state.batches) || !Array.isArray(state.pending) || !(state.committed instanceof Set)) return null;

  const byStorage = uniqueBy(flows,row => row?._storage_key);
  const byKey = uniqueBy(state.active.flows,row => row?.record_key);
  const accounts = uniqueBy(state.active.accounts,row => row?.data?.id);
  const batches = uniqueBy(state.batches,row => row?.request_id);
  const pending = new Set(state.pending);
  const statementProofs = new Map();

  async function verifyPrior(row) {
    if (row.schema_version !== 1 || row.kind !== 'fact' || row.table !== 'flows' ||
        row.user !== user || row.void || !nonempty(row._storage_key) ||
        byStorage.get(row._storage_key) !== row || !Number.isSafeInteger(row.version) || row.version < 1 ||
        row.request_id === batch.request_id || pending.has(row.request_id) ||
        !state.committed.has(row.request_id)) return null;

    const audit = batches.get(row.request_id);
    if (audit?.user !== user || audit.kind !== 'operation' || audit.schema_version !== 1 ||
        !['completed','needs_review'].includes(audit.status) || audit.status !== audit.result?.status ||
        (Object.hasOwn(audit,'_audit_status') && audit._audit_status !== audit.status) ||
        audit.uploads_complete !== true || !Array.isArray(audit.expected)) return null;

    if (statementCommitTools.has(audit.tool)) {
      if (!statementProofs.has(audit)) {
        statementProofs.set(audit,await verifyStatementManifest(audit,flows,{hashValue:hash,stripStorage}));
      }
      return statementProofs.get(audit) ? {attachments:audit.attachments ?? []} : null;
    }
    const matches = audit.expected.filter(entry => entry?.table === 'flows' && entry.storage_key === row._storage_key);
    const [entry] = matches;
    if (matches.length !== 1 || entry.record_key !== row.record_key || entry.version !== row.version ||
        !digest(entry.body_hash) || entry.body_hash !== await hash(stripStorage(row))) return null;
    return {attachments:entry.attachments ?? audit.attachments ?? []};
  }

  const requestHash = await hash([user,batch.request_id]);
  const reconstructed = [];
  const seen = new Set();
  for (const [index,entry] of expected.entries()) {
    const item = items[index];
    if (entry?.table !== 'flows' || !nonempty(entry.record_key) || seen.has(entry.record_key) ||
        !Number.isSafeInteger(entry.version) || entry.version < 2 || !digest(entry.body_hash) ||
        item?.record_key !== entry.record_key || item.version !== entry.version ||
        !isObject(item.current) || item.current.source !== 'manual') return null;
    seen.add(entry.record_key);

    const active = byKey.get(entry.record_key);
    if (!active || active._manual_amount !== undefined) return null;
    const prior = byStorage.get(active._storage_key);
    if (!prior || prior.record_key !== entry.record_key || prior.version !== entry.version - 1 ||
        !nonempty(prior.data?.account_id)) return null;

    const account = accounts.get(prior.data.account_id);
    if (account?.user !== user || account.void ||
        account.data.status === 'inactive' || !isClassifiable(prior,account.data,user) ||
        !Number.isSafeInteger(prior.data.amount_minor) || prior.data.amount_minor < 0 ||
        (prior.data.currency !== undefined && prior.data.currency !== 'CNY')) return null;

    const lineage = await classificationLineage(prior,byStorage,verifyPrior);
    if (!lineage || !sameAttachments(entry.attachments,lineage.attachments)) return null;
    const {classification_source_record_id,classification_source_request_id} = lineage;
    const storage_key = `fact:${await hash(['flows',entry.record_key])}:v${entry.version}:${requestHash}`;
    if (storage_key !== entry.storage_key) return null;
    const envelope = {
      schema_version:1,kind:'fact',table:'flows',user,request_id:batch.request_id,
      record_key:entry.record_key,version:entry.version,created_at:batch.created_at,
      data:{...structuredClone(prior.data),classification:structuredClone(item.current)},void:false,
      ...(prior.original === undefined ? {} : {original:structuredClone(prior.original)}),
      reason:'人工确认分类',previous_storage_key:prior._storage_key,
      classification_source_record_id,classification_source_request_id,
    };
    const body_hash = await hash(envelope);
    if (body_hash !== entry.body_hash) return null;
    reconstructed.push({storage_key,envelope,body_hash});
  }
  return reconstructed;
}
