import { SIX_TABLE_SCHEMAS } from './schema.mjs';
import { DISPLAY_TABLE_SCHEMAS } from './display-schema.mjs';

export function feishuBase(value) {
  if (typeof value !== 'string' || !/^https:\/\/[^\s\\]+$/i.test(value)) return null;
  try {
    const url = new URL(value);
    if (!/(^|\.)feishu\.cn$/.test(url.hostname) || url.port || url.username || url.password ||
        !/^\/base\/[A-Za-z0-9_-]+\/?$/.test(url.pathname)) return null;
    const destination = new URL(url.pathname, url.origin);
    for (const key of ['table', 'view', 'record']) {
      const id = url.searchParams.get(key);
      if (id && /^[A-Za-z0-9_-]+$/.test(id)) destination.searchParams.set(key, id);
    }
    return destination;
  } catch {
    return null;
  }
}

export function feishuRecordUrl(base, table, recordId) {
  if (!base || !/^tbl[A-Za-z0-9]+$/.test(table) || !/^rec[A-Za-z0-9]+$/.test(recordId)) return null;
  const url = new URL(base.pathname, base.origin);
  url.searchParams.set('table', table);
  url.searchParams.set('record', recordId);
  return url.href;
}

export { SIX_TABLE_SCHEMAS } from './schema.mjs';
export const FEISHU_API_BASE = 'https://open.feishu.cn/open-apis';
const ID = /^[A-Za-z0-9_-]+$/;
const tableKeys = SIX_TABLE_SCHEMAS.map(({ key }) => key);
const tableNames = new Map(SIX_TABLE_SCHEMAS.flatMap(({ key, name }) => [[key, key], [name, key]]));
const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Deliberately excludes raw responses, token callback errors, URLs and causes. */
export class FeishuError extends Error {
  constructor(kind, message, details = {}) {
    super(message);
    this.name = 'FeishuError';
    this.kind = kind;
    this.outcome = kind === 'unknown' ? 'unknown' : 'rejected';
    this.retryable = false;
    if (Number.isInteger(details.code)) this.code = details.code;
    if (Number.isInteger(details.status)) this.status = details.status;
    if (object(details.diagnostic)) this.diagnostic = details.diagnostic;
  }
}

function fail(kind, message, details) {
  throw new FeishuError(kind, message, details);
}

function checkId(value, kind = 'configuration') {
  if (typeof value !== 'string' || !ID.test(value)) fail(kind, 'Invalid Feishu resource binding');
  return value;
}

/** Serialize JSON directly so integer-like keys and __proto__ stay canonical. */
function canonicalJSON(value, ancestors = new Set()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (typeof value !== 'object' || value === null || ancestors.has(value)) {
    fail('validation', 'Value must be finite, acyclic JSON');
  }
  const prototype = Object.getPrototypeOf(value);
  if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) {
    fail('validation', 'JSON objects must be plain objects');
  }
  if (Object.getOwnPropertySymbols(value).length) fail('validation', 'JSON cannot contain symbol keys');
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return `[${Array.from(value, (item) => canonicalJSON(item, ancestors)).join(',')}]`;
    }
    return `{${Object.keys(value).sort().map((key) =>
      `${JSON.stringify(key)}:${canonicalJSON(value[key], ancestors)}`).join(',')}}`;
  } finally {
    ancestors.delete(value);
  }
}

function normalizeFields(recordKey, fields,display=false) {
  if (typeof recordKey !== 'string' || !recordKey.trim() || recordKey.length > 1024 || !object(fields)) {
    fail('validation', 'A stable recordKey and fields object are required');
  }
  // Snapshot before joining the queue so caller mutations cannot change a write.
  const normalized = JSON.parse(canonicalJSON(fields));
  if (own(normalized, '记录键') && normalized.记录键 !== recordKey) {
    fail('validation', 'Record key must match the external key');
  }
  normalized.记录键 = recordKey;
  if (own(normalized, '正文')) {
    let body = normalized.正文;
    if (typeof body === 'string') {
      try { body = JSON.parse(body); } catch { fail('validation', '正文 must contain valid JSON'); }
    }
    normalized.正文 = canonicalJSON(body);
  }
  for (const [key, value] of Object.entries(normalized)) {
    if (key.endsWith('分') && !(display&&(value===null||key==='分类拆分')) && !Number.isSafeInteger(value)) {
      fail('validation', 'Money fields must be safe integer cents');
    }
  }
  return normalized;
}

function textValue(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.every((item) => object(item) && typeof item.text === 'string')) {
    return value.map((item) => item.text).join('');
  }
  return undefined;
}

function sameFields(existing, desired) {
  try {
    return Object.entries(desired).every(([key, value]) => {
      let actual = existing[key];
      // Feishu enriches attachment cells with names, MIME types and URLs.
      // Identity is the file_token, not those response-only properties.
      if (key === '附件' && Array.isArray(actual) && Array.isArray(value)) {
        return canonicalJSON(actual.map((item) => item.file_token)) ===
          canonicalJSON(value.map((item) => item.file_token));
      }
      if (typeof value === 'string') actual = textValue(actual);
      if (key === '正文' && typeof actual === 'string') actual = canonicalJSON(JSON.parse(actual));
      return actual !== undefined && canonicalJSON(actual) === canonicalJSON(value);
    });
  } catch {
    return false;
  }
}

/** Private fixed-origin client. No method accepts a caller-supplied URL. */
export function client(options) {
  const { appToken, getToken, fetchImpl = globalThis.fetch, timeoutMs = 15000 } = options;
  checkId(appToken);
  for (const key of ['apiBase', 'baseUrl', 'baseURL', 'url']) {
    if (own(options, key)) fail('configuration', 'Feishu API origin is fixed');
  }
  if (typeof getToken !== 'function' || typeof fetchImpl !== 'function' ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2147483647) {
    fail('configuration', 'getToken, fetchImpl and a positive timeoutMs are required');
  }
  const tablesPath = `/bitable/v1/apps/${appToken}/tables`;

  async function request(path, { method = 'GET', json, form, beforeSend } = {}) {
    const write = method !== 'GET';
    let accessToken;
    try { accessToken = await getToken(); } catch { fail('authentication', 'Token provider failed'); }
    if (typeof accessToken !== 'string' || !accessToken || /\s/.test(accessToken)) {
      fail('authentication', 'Token provider returned an invalid token');
    }
    const controller = new AbortController();
    const headers = { Authorization: `Bearer ${accessToken}` };
    if (json !== undefined) headers['Content-Type'] = 'application/json';
    const init = {
      method, headers, signal: controller.signal, redirect:'manual',
      ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
      ...(form !== undefined ? { body: form } : {}),
    };
    if (write && beforeSend) await beforeSend();
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new FeishuError(write ? 'unknown' : 'network', 'Feishu request timed out'));
      }, timeoutMs);
    });
    const operation = async () => {
      let response;
      try {
        response = await fetchImpl(`${FEISHU_API_BASE}${path}`, init);
      } catch {
        fail(write ? 'unknown' : 'network', 'Feishu transport failed');
      }
      if (!response || typeof response.ok !== 'boolean' || !Number.isInteger(response.status)) {
        fail(write ? 'unknown' : 'protocol', 'Invalid Feishu HTTP response');
      }
      if (!response.ok) {
        fail(write && response.status >= 500 ? 'unknown' : 'http', 'Feishu HTTP request failed', {
          status: response.status,
        });
      }
      let envelope;
      try { envelope = await response.json(); } catch { fail(write ? 'unknown' : 'protocol', 'Invalid Feishu JSON response'); }
      if (!object(envelope) || !Number.isInteger(envelope.code)) {
        fail(write ? 'unknown' : 'protocol', 'Missing numeric Feishu response code');
      }
      if (envelope.code !== 0) fail('api', 'Feishu API rejected the request', { code: envelope.code, status: response.status });
      if (!object(envelope.data)) fail(write ? 'unknown' : 'protocol', 'Missing Feishu response data');
      return envelope.data;
    };
    try {
      return await Promise.race([operation(), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }
  return { request, tablesPath, appToken };
}

function validateRecord(value, write = false) {
  if (!object(value) || typeof value.record_id !== 'string' || !ID.test(value.record_id) || !object(value.fields)) {
    fail(write ? 'unknown' : 'protocol', 'Missing valid Feishu record');
  }
  return value;
}

/**
 * Runtime APIs bind exactly one Base and six tables. Financial facts are always
 * read from Feishu. The queue/pending set contain transport coordination only.
 * Serialization is per instance; deployments must serialize writes per Base
 * (e.g. a Durable Object) because Feishu has no unique-field transaction here.
 */
export class FeishuAdapter {
  #client;
  #tableIds;
  #names;
  #display=false;
  #queue = Promise.resolve();
  #unknown = new Map();

  constructor(options = {}) {
    this.#client = client(options);
    const { tableIds } = options;
    if(options.displaySchemas&&options.displaySchemas!==DISPLAY_TABLE_SCHEMAS)fail('configuration','Only fixed display schemas allowed');
    this.#display=options.displaySchemas===DISPLAY_TABLE_SCHEMAS;
    const schemas=options.displaySchemas||SIX_TABLE_SCHEMAS;
    const keys=schemas.map(t=>t.key), names=new Map(schemas.flatMap(t=>[[t.key,t.key],[t.name,t.key]]));
    this.#names=names;
    if (!object(tableIds) || Object.keys(tableIds).length !== keys.length) {
      fail('configuration', 'Exactly six table IDs must be bound');
    }
    const bindings = {};
    for (const [name, id] of Object.entries(tableIds)) {
      const key = names.get(name);
      if (!key || own(bindings, key)) fail('configuration', 'Unknown or duplicate table binding');
      bindings[key] = checkId(id);
    }
    if (!keys.every((key) => own(bindings, key)) || new Set(Object.values(bindings)).size !== keys.length) {
      fail('configuration', 'Six distinct table IDs are required');
    }
    this.#tableIds = Object.freeze(bindings);
  }

  #table(name) {
    const key = this.#names.get(name);
    if (!key) fail('validation', 'Table is outside the six bound finance tables');
    return { key, path: `${this.#client.tablesPath}/${this.#tableIds[key]}/records` };
  }

  #enqueue(operation) {
    const result = this.#queue.then(operation);
    this.#queue = result.catch(() => {});
    return result;
  }

  async #list(path, filter) {
    const records = [];
    const seen = new Set();
    let pageToken;
    do {
      const params = new URLSearchParams({ page_size: '500' });
      if (filter !== undefined) params.set('filter', filter);
      if (pageToken !== undefined) params.set('page_token', pageToken);
      const data = await this.#client.request(`${path}?${params}`);
      if ((!own(data,'items') || data.items===null) && data.total===0 && data.has_more===false && pageToken===undefined) return records;
      if (!Array.isArray(data.items) || typeof data.has_more !== 'boolean') {
        fail('protocol', 'Invalid Feishu records page', {diagnostic:{reason:'invalid_records_page',items_present:own(data,'items'),items_is_array:Array.isArray(data.items),has_more_type:typeof data.has_more,total_type:typeof data.total,total_is_zero:data.total===0}});
      }
      for (const item of data.items) records.push(validateRecord(item));
      if (!data.has_more) return records;
      if (typeof data.page_token !== 'string' || !data.page_token || seen.has(data.page_token)) {
        fail('protocol', 'Missing or repeated Feishu pagination token');
      }
      seen.add(data.page_token);
      pageToken = data.page_token;
    } while (true);
  }

  async listRecords(tableName) {
    return this.#list(this.#table(tableName).path);
  }

  /** Exact-key lookup for reconciliation; a negative read is not write evidence. */
  async findRecordByKey(tableName, recordKey) {
    return this.#findRecord(this.#table(tableName), recordKey);
  }

  async #findRecord(table, recordKey) {
    if (typeof recordKey !== 'string' || !recordKey.trim() || recordKey.length > 1024) {
      fail('validation', 'A stable record key is required');
    }
    const records = await this.#list(table.path, `CurrentValue.[记录键]=${JSON.stringify(recordKey)}`);
    if (records.some(item => textValue(item.fields.记录键) !== recordKey)) {
      fail('protocol', 'Feishu key query returned an unexpected record');
    }
    if (records.length > 1) fail('conflict', 'Multiple Feishu records have the same external key');
    return records[0] ?? null;
  }

  /** Query key first, then create/update; never auto-retry an uncertain write. */
  async upsert(tableName, recordKey, fields, checkpoint) {
    const table = this.#table(tableName);
    const desired = normalizeFields(recordKey, fields,this.#display);
    return this.#enqueue(async () => {
      const uncertaintyKey = JSON.stringify([table.key, recordKey]);
      const existing = await this.#findRecord(table, recordKey);
      if (checkpoint?.recordId && existing?.record_id !== checkpoint.recordId) {
        fail('conflict', 'The previously confirmed Feishu record could not be matched');
      }
      const pendingFields = this.#unknown.get(uncertaintyKey);
      // Reconcile the original intent, never a different payload that happens
      // to match an older server version while the first write is in flight.
      if (pendingFields) {
        if (!existing || !sameFields(existing.fields, pendingFields)) {
          fail('unknown', 'Earlier write is unresolved; reconcile in Feishu before writing again');
        }
        this.#unknown.delete(uncertaintyKey);
      }
      if (existing && sameFields(existing.fields, desired)) {
        return existing;
      }
      if (existing && (checkpoint?.createOnly ||
          (checkpoint?.previousFields && !sameFields(existing.fields, checkpoint.previousFields)))) {
        fail('conflict', 'The existing Feishu record differs from the verified write intent');
      }
      const intent = { method:existing ? 'PUT' : 'POST', ...(existing ? {record_id:existing.record_id} : {}) };
      try {
        const data = await this.#client.request(existing ? `${table.path}/${existing.record_id}` : table.path, {
          method:intent.method, json:{fields:desired},
          beforeSend:checkpoint?.before && (() => checkpoint.before(intent)),
        });
        const record = validateRecord(data.record, true);
        if (existing && record.record_id !== existing.record_id) fail('unknown', 'Unexpected Feishu record ID');
        if (checkpoint?.confirmed) await checkpoint.confirmed({...intent,record_id:record.record_id});
        return record;
      } catch (error) {
        if (error instanceof FeishuError && error.kind === 'unknown') this.#unknown.set(uncertaintyKey, desired);
        throw error;
      }
    });
  }

  async batchDisplayRecords(tableName,mode,records){
    if(!this.#display||!['create','update'].includes(mode)||!Array.isArray(records)||records.length<1||records.length>500)fail('validation','Invalid display batch');
    const table=this.#table(tableName),keys=new Set(),ids=new Set();
    const payload=records.map(r=>{
      if(keys.has(r.record_key))fail('validation','Duplicate display key');keys.add(r.record_key);
      const fields=normalizeFields(r.record_key,r.fields,true);
      if(mode==='update'){checkId(r.record_id,'validation');if(ids.has(r.record_id))fail('validation','Duplicate display record');ids.add(r.record_id);return {record_id:r.record_id,fields};}
      return {fields};
    });
    return this.#enqueue(async()=>{
      try{
        const data=await this.#client.request(`${table.path}/batch_${mode}`,{method:'POST',json:{records:payload}});
        if(!Array.isArray(data.records)||data.records.length!==payload.length)fail('unknown','Incomplete display batch response');
        const result=data.records.map(r=>validateRecord(r,true));
        if(new Set(result.map(r=>r.record_id)).size!==result.length||mode==='update'&&result.some(r=>!ids.has(r.record_id)))fail('unknown','Unexpected display batch records');return result;
      }catch(error){
        if(error instanceof FeishuError&&error.kind==='api')throw error;
        fail('unknown','Display batch uncertain; inspect original batch, never auto retry');
      }
    });
  }

  /** Input is local Blob data only. All calls share the mutation queue. */
  async uploadAttachments(files, checkpoint) {
    if (!Array.isArray(files)) fail('validation', 'Attachments must be an array');
    const snapshots = files.map((file) => {
      if (!object(file) || typeof file.name !== 'string' || !file.name.trim() ||
          !(file.blob instanceof Blob) || own(file, 'url') || file.blob.size > 20 * 1024 * 1024) {
        fail('validation', 'Attachment requires a name and Blob no larger than 20 MiB');
      }
      return { name: file.name, blob: file.blob };
    });
    return this.#enqueue(async () => {
      const uploaded = [];
      for (const [index, file] of snapshots.entries()) {
        try {
          const form = new FormData();
          form.set('file_name', file.name);
          form.set('parent_type', 'bitable_file');
          form.set('parent_node', this.#client.appToken);
          form.set('size', String(file.blob.size));
          form.set('file', file.blob, file.name);
          const intent = {method:'POST',index};
          const data = await this.#client.request('/drive/v1/medias/upload_all', {
            method:'POST', form, beforeSend:checkpoint && (() => checkpoint.before(intent)),
          });
          if (typeof data.file_token !== 'string' || !ID.test(data.file_token)) fail('unknown', 'Missing uploaded file token');
          if (checkpoint) await checkpoint.confirmed({...intent,file_token:data.file_token});
          uploaded.push({ file_token: data.file_token });
        } catch (error) {
          error.uploadedAttachments = uploaded;
          error.attachmentIndex = index;
          throw error;
        }
      }
      return uploaded;
    });
  }
}

/**
 * Explicit provisioning only. No business rows or demo facts are created.
 * On failure, createdTableIds contains confirmed progress; do not restart a
 * partial/unknown initialization without first reconciling the Base in Feishu.
 */
export async function createSixTables(options = {}) {
  if (options.authorized !== true) fail('authorization', 'Explicit initialization authorization is required');
  const connection = client(options);
  const tableIds = {};
  for (const table of SIX_TABLE_SCHEMAS) {
    try {
      const data = await connection.request(connection.tablesPath, {
        method: 'POST', json: { table: { name: table.name, fields: table.fields } },
      });
      if (typeof data.table_id !== 'string' || !ID.test(data.table_id) || Object.values(tableIds).includes(data.table_id)) {
        fail('unknown', 'Missing distinct created table ID');
      }
      tableIds[table.key] = data.table_id;
    } catch (error) {
      error.createdTableIds = { ...tableIds };
      error.tableKey = table.key;
      throw error;
    }
  }
  return tableIds;
}
