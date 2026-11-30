import { getFeishuToken } from './auth.mjs';
import { client, FeishuError } from './feishu.mjs';
import { hash, stable, text } from './life-domain.mjs';

const fields = Object.freeze([
  { field_name: '记录键', type: 1 },
  { field_name: '状态', type: 1 },
  { field_name: '正文', type: 1 },
  { field_name: '附件', type: 17 },
].map(Object.freeze));

export const STATEMENT_TABLES = Object.freeze([
  'source_imports', 'source_documents', 'source_entries', 'economic_events',
  'event_evidence', 'purchase_orders', 'order_lines', 'item_candidates',
  'consumable_lots', 'item_history',
].map(key => Object.freeze({ key, name: key, fields })));

const bindingName = 'FINANCE_STATEMENT_TABLE_IDS';
const tableId = /^tbl[A-Za-z0-9]+$/;
const recordId = /^rec[A-Za-z0-9]+$/;
const fileToken = /^[A-Za-z0-9_-]+$/;
const batchSize = 500;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const validKey = key => typeof key === 'string' && key.trim() !== '' && key.length <= 1024;
const validAttachment = value => object(value) && typeof value.file_token === 'string' && fileToken.test(value.file_token);

// Feishu text keys are not unique. Share in-flight writes and unresolved
// outcomes across stores in the same runtime.
const tableWrites = new Map();

function writeToTable(path, action) {
  const write = tableWrites.get(path) ?? { done: Promise.resolve(), uncertain: new Map() };
  const operation = write.done.then(() => action(write.uncertain));
  const cleanup = () => {
    if (write.done === done && write.uncertain.size === 0) tableWrites.delete(path);
  };
  const done = operation.then(cleanup, cleanup);
  write.done = done;
  tableWrites.set(path, write);
  return operation;
}

function decodeRecord(record, kind = 'protocol') {
  if (typeof record?.record_id !== 'string' || !recordId.test(record.record_id) || !object(record.fields)) {
    throw new FeishuError(kind, '账单记录响应无效');
  }
  const key = text(record.fields.记录键);
  const body = text(record.fields.正文);
  const attachments = record.fields.附件 ?? [];
  if ((key == null || key === '') && (body == null || body === '') &&
      !text(record.fields.状态) && Array.isArray(attachments) && attachments.length === 0) return null;
  let data;
  try {
    if (typeof body === 'string') data = JSON.parse(body);
  } catch {
    throw new FeishuError(kind, '账单记录正文不是有效 JSON');
  }
  if (!validKey(key) || !object(data) || !Array.isArray(attachments) || !attachments.every(validAttachment)) {
    throw new FeishuError(kind, '账单记录的键、正文或附件无效');
  }
  return { key, data, attachments };
}

function writeFields(key, data, attachments) {
  if (!validKey(key) || !object(data)) throw new TypeError('账单记录须提供有效的键和正文对象');
  let snapshot;
  try {
    snapshot = JSON.parse(JSON.stringify(data));
  } catch {
    throw new TypeError('账单记录正文须可序列化为 JSON');
  }
  if (!object(snapshot) || (snapshot.state != null && typeof snapshot.state !== 'string')) {
    throw new TypeError('账单记录正文须为 JSON 对象，状态须为文本');
  }
  const fields = { 记录键: key, 状态: snapshot.state || null, 正文: stable(snapshot) };
  if (attachments !== undefined) {
    if (!Array.isArray(attachments) || !Array.from(attachments).every(validAttachment)) {
      throw new TypeError('账单附件须为含 file_token 的数组');
    }
    fields.附件 = attachments.map(({ file_token }) => ({ file_token }));
  }
  return fields;
}

function matches(existing, fields) {
  if (!existing || existing.row.key !== fields.记录键 || stable(existing.row.data) !== fields.正文 ||
      (text(existing.record.fields.状态) || null) !== fields.状态) return false;
  if (fields.附件 === undefined) return true;
  const { attachments } = existing.row;
  return attachments.length === fields.附件.length &&
    attachments.every(({ file_token }, index) => file_token === fields.附件[index].file_token);
}

function reconcile(uncertain, fields, existing) {
  const key = fields.记录键;
  if (!uncertain.has(key)) return;
  if (!matches(existing, uncertain.get(key))) {
    throw new FeishuError('unknown', '上次账单写入尚未确认');
  }
  uncertain.delete(key);
}

function confirmedRow(record, fields, existing) {
  const row = decodeRecord(record, 'unknown');
  if (!row || (existing && record.record_id !== existing.record.record_id) ||
      !matches({ record, row }, fields)) {
    throw new FeishuError('unknown', '飞书未确认账单写入结果');
  }
  if (fields.附件 === undefined && !Object.hasOwn(record.fields, '附件') && existing) {
    row.attachments = existing.row.attachments;
  }
  return row;
}

function readBindings(value, name) {
  try {
    const bindings = typeof value === 'string' ? JSON.parse(value) : value;
    if (object(bindings)) return bindings;
  } catch {
    // Report the binding name without exposing its value.
  }
  throw new TypeError(`${name} 须为表键到飞书表 ID 的 JSON 对象`);
}

function statementBindings(env) {
  const bindings = readBindings(env[bindingName], bindingName);
  const ids = Object.values(bindings);
  if (ids.length !== STATEMENT_TABLES.length || new Set(ids).size !== ids.length ||
      !STATEMENT_TABLES.every(({ key }) => Object.hasOwn(bindings, key) &&
        typeof bindings[key] === 'string' && tableId.test(bindings[key]))) {
    throw new TypeError(`${bindingName} 须为全部十张表配置互不重复的飞书表 ID`);
  }
  for (const name of ['FEISHU_TABLE_IDS', 'FINANCE_LIFE_TABLE_IDS', 'FINANCE_DISPLAY_TABLE_IDS']) {
    if (env[name] == null || env[name] === '') continue;
    const existing = Object.values(readBindings(env[name], name));
    if (ids.some(id => existing.includes(id))) {
      throw new TypeError(`${bindingName} 与 ${name} 的表 ID 重复`);
    }
  }
  return { ...bindings };
}

export function createStatementStore(env, user) {
  if (typeof env.OWNER_ID !== 'string' || !env.OWNER_ID.trim() || env.OWNER_ID !== user) {
    throw new TypeError('无权访问当前私人账本');
  }
  const bindings = statementBindings(env);
  const guard = env.FINANCE_WRITE_CONTEXT;
  if (env.FINANCE_STATEMENT_BASE_TOKEN && env.FINANCE_STATEMENT_BASE_TOKEN !== env.FEISHU_APP_TOKEN) {
    throw new TypeError('账单凭证表须与财务事实表使用同一 Base');
  }
  const api = client({
    appToken: env.FEISHU_APP_TOKEN,
    getToken: () => getFeishuToken(env, user),
    fetchImpl: env.FINANCE_FETCH || fetch,
  });
  const path = table => {
    if (typeof table !== 'string' || !Object.hasOwn(bindings, table)) throw new TypeError('未知账单表');
    return `${api.tablesPath}/${bindings[table]}/records`;
  };

  async function read(path, key) {
    const params = new URLSearchParams({ page_size: '500' });
    if (key !== undefined) params.set('filter', 'CurrentValue.[记录键]=' + JSON.stringify(key));
    const rows = [];
    const seen = new Set();
    while (true) {
      const { items, has_more, page_token, total } = await api.request(`${path}?${params}`);
      if (items == null && total === 0 && has_more === false && !params.has('page_token')) return rows;
      if (!Array.isArray(items) || typeof has_more !== 'boolean') {
        throw new FeishuError('protocol', '账单记录分页响应无效');
      }
      for (const record of items) {
        const row = decodeRecord(record);
        if (key !== undefined && row?.key !== key) {
          throw new FeishuError('protocol', '飞书返回了不匹配的账单记录键');
        }
        if (row) rows.push({ record, row });
      }
      if (!has_more) return rows;
      if (typeof page_token !== 'string' || !page_token || seen.has(page_token)) {
        throw new FeishuError('protocol', '账单记录分页游标无效');
      }
      seen.add(page_token);
      params.set('page_token', page_token);
    }
  }

  async function find(path, key) {
    if (!validKey(key)) throw new TypeError('账单记录键无效');
    const rows = await read(path, key);
    if (rows.length > 1) throw new FeishuError('conflict', '账单记录键重复');
    return rows[0] ?? null;
  }

  async function recordIntent(table, fields) {
    return {
      key: fields.记录键,
      body_hash: await hash(fields.正文),
      attachment_tokens: fields.附件?.map(file => file.file_token) ?? null,
    };
  }

  async function checkpoint(table, fields) {
    if (!guard) return {};
    const evidence = {table, rows: await Promise.all(fields.map(row => recordIntent(table,row)))};
    return {
      beforeSend: () => guard.beforeWrite('statement_rows', evidence),
      confirmed: () => guard.confirmWrite('statement_rows', evidence),
    };
  }

  async function writeBatch(table, path, mode, chunk, knownIds, results, uncertain) {
    const pending = new Map(chunk.map(change => [change.fields.记录键, change]));
    const payload = chunk.map(({ fields, existing }) => existing
      ? { record_id: existing.record.record_id, fields }
      : { fields });
    const mark = await checkpoint(table, chunk.map(change => change.fields));
    try {
      const { records } = await api.request(`${path}/batch_${mode}`, {
        method: 'POST', json: { records: payload }, beforeSend:mark.beforeSend,
      });
      if (!Array.isArray(records) || records.length !== chunk.length) {
        throw new FeishuError('unknown', '飞书批量写入响应不完整');
      }
      for (const record of records) {
        const key = text(record?.fields?.记录键);
        const change = pending.get(key);
        if (!change || (mode === 'create' && knownIds.has(record.record_id))) {
          throw new FeishuError('unknown', '飞书批量写入响应含意外或重复的记录');
        }
        results.set(key, confirmedRow(record, change.fields, change.existing));
        knownIds.add(record.record_id);
        pending.delete(key);
      }
      await mark.confirmed?.();
    } catch (error) {
      if (error.kind === 'authentication') throw error;
      // An incomplete response cannot establish which rows reached Feishu.
      for (const { fields } of chunk) uncertain.set(fields.记录键, fields);
      if (error.kind === 'unknown') throw error;
      throw new FeishuError('unknown', '账单批量写入结果未确认');
    }
  }

  return {
    async source(key) {
      const entry = await find(path('source_documents'), key);
      if (entry?.row.data.state !== 'retained' || entry.row.attachments.length !== 1) return null;
      const record_id = entry.record.record_id;
      const table_id = bindings.source_documents;
      const fallback = 'https://www.feishu.cn/base/' + encodeURIComponent(api.appToken);
      let url = new URL(fallback);
      if (env.FEISHU_BASE_URL) {
        try {
          const configured = new URL(env.FEISHU_BASE_URL);
          if (configured.protocol === 'https:' && !configured.username && !configured.password &&
              (configured.hostname === 'feishu.cn' || configured.hostname.endsWith('.feishu.cn'))) url = configured;
        } catch { /* The canonical Base URL remains usable. */ }
      }
      url.search = '';
      url.hash = '';
      url.searchParams.set('table', table_id);
      url.searchParams.set('record', record_id);
      return {record_id, table_id, record_url:url.href};
    },
    async verifyRows(evidence) {
      if (!evidence || !Array.isArray(evidence.rows) || !evidence.rows.length) return false;
      const rows = await read(path(evidence.table));
      const byKey = new Map();
      for (const entry of rows) {
        if (byKey.has(entry.row.key)) return false;
        byKey.set(entry.row.key, entry);
      }
      for (const expected of evidence.rows) {
        const actual = byKey.get(expected.key);
        if (!actual || await hash(stable(actual.row.data)) !== expected.body_hash ||
            (text(actual.record.fields.状态) || null) !== (actual.row.data.state || null)) return false;
        if (expected.attachment_tokens !== null && stable(expected.attachment_tokens) !==
            stable(actual.row.attachments.map(file => file.file_token))) return false;
      }
      return true;
    },
    async list(table) {
      return (await read(path(table))).map(({ row }) => row);
    },
    async get(table, key) {
      return (await find(path(table), key))?.row ?? null;
    },
    async put(table, key, data, attachments) {
      const recordsPath = path(table);
      const fields = writeFields(key, data, attachments);
      return writeToTable(recordsPath, async uncertain => {
        const existing = await find(recordsPath, key);
        reconcile(uncertain, fields, existing);
        if (matches(existing, fields)) return existing.row;
        const id = existing?.record.record_id;
        const mark = await checkpoint(table, [fields]);
        try {
          const { record } = await api.request(id ? `${recordsPath}/${id}` : recordsPath, {
            method: id ? 'PUT' : 'POST',
            json: { fields }, beforeSend:mark.beforeSend,
          });
          const saved = confirmedRow(record, fields, existing);
          await mark.confirmed?.();
          return saved;
        } catch (error) {
          if (error.kind === 'unknown') uncertain.set(key, fields);
          throw error;
        }
      });
    },
    async putMany(table, rows) {
      const recordsPath = path(table);
      if (!Array.isArray(rows)) throw new TypeError('账单批量写入须提供记录数组');
      const desired = new Map();
      for (const row of rows) {
        if (!object(row)) throw new TypeError('账单批量写入须提供记录对象');
        const { key, data, attachments } = row;
        if (desired.has(key)) throw new FeishuError('conflict', '账单批量输入含重复记录键');
        desired.set(key, writeFields(key, data, attachments));
      }
      if (!desired.size) return [];
      return writeToTable(recordsPath, async uncertain => {
        const manifest = new Map();
        const knownIds = new Set();
        for (const entry of await read(recordsPath)) {
          const { row: { key }, record: { record_id } } = entry;
          if (manifest.has(key) || knownIds.has(record_id)) {
            throw new FeishuError('conflict', '账单记录目录含重复键或记录 ID');
          }
          manifest.set(key, entry);
          knownIds.add(record_id);
        }

        const creates = [];
        const updates = [];
        const results = new Map();
        for (const [key, fields] of desired) {
          const existing = manifest.get(key);
          reconcile(uncertain, fields, existing);
          if (matches(existing, fields)) {
            results.set(key, existing.row);
          } else {
            (existing ? updates : creates).push({ fields, existing });
          }
        }
        for (const [mode, changes] of [['create', creates], ['update', updates]]) {
          for (let start = 0; start < changes.length; start += batchSize) {
            await writeBatch(table, recordsPath, mode, changes.slice(start, start + batchSize), knownIds, results, uncertain);
          }
        }
        return Array.from(desired.keys(), key => results.get(key));
      });
    },
    async upload(file, document) {
      if (!object(file) || typeof file.name !== 'string' || !file.name.trim() ||
          !(file.blob instanceof Blob) || 'url' in file || file.blob.size > 20 * 1024 * 1024) {
        throw new TypeError('附件须提供文件名及不超过 20 MiB 的 Blob');
      }
      const form = new FormData();
      form.set('file_name', file.name);
      form.set('parent_type', 'bitable_file');
      form.set('parent_node', api.appToken);
      form.set('size', String(file.blob.size));
      form.set('file', file.blob, file.name);
      if (guard && (!validKey(document?.document_id) || !object(document))) throw new TypeError('原件检查点缺少来源');
      const { file_token } = await api.request('/drive/v1/medias/upload_all', {
        method: 'POST', form, beforeSend:guard && (() => guard.beforeWrite('statement_upload', {document})),
      });
      if (!validAttachment({ file_token })) throw new FeishuError('unknown', '飞书未确认附件令牌');
      if (guard) await guard.confirmWrite('statement_upload', {document,file_token});
      return [{ file_token }];
    },
  };
}
