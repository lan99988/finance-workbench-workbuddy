import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const tableKeys = [
  'source_imports', 'source_documents', 'source_entries', 'economic_events',
  'event_evidence', 'purchase_orders', 'order_lines', 'item_candidates',
  'consumable_lots', 'item_history',
];
const schemaFields = [
  { field_name: '记录键', type: 1 },
  { field_name: '状态', type: 1 },
  { field_name: '正文', type: 1 },
  { field_name: '附件', type: 17 },
];
const bindings = Object.fromEntries(tableKeys.map((key, index) => [key, 'tblStatement' + index]));
const owner = 'owner';

function environment(fetchImpl, overrides) {
  return {
    OWNER_ID: owner,
    FEISHU_APP_TOKEN: 'bascTest',
    FEISHU_ACCESS_TOKEN: 'fakeAccessToken',
    FINANCE_STATEMENT_TABLE_IDS: JSON.stringify(bindings),
    FINANCE_FETCH: fetchImpl,
    ...overrides,
  };
}

const reply = (data) => Response.json({ code: 0, data });
const page = (items, extra) => reply({ items, has_more: false, total: items.length, ...extra });

test('creates a fixed uniform schema with independent bindings for the owner', async () => {
  const { STATEMENT_TABLES, createStatementStore } = await import('../src/statement-store.mjs');
  assert.deepEqual(STATEMENT_TABLES.map(({ key }) => key), tableKeys);
  for (const { fields } of STATEMENT_TABLES) assert.deepEqual(fields, schemaFields);
  const env = environment(() => assert.fail('binding validation must precede network requests'));
  assert.throws(() => createStatementStore(env, 'other'), /无权/);
  assert.throws(() => createStatementStore(environment(env.FINANCE_FETCH, { OWNER_ID: undefined })), /无权/);
  for (const value of [
    undefined, 'null', '{', '{}',
    JSON.stringify({ ...bindings, item_history: 'tblStatement0' }),
    JSON.stringify({ ...bindings, item_history: 'tbl/invalid' }),
    JSON.stringify({ ...bindings, item_history: undefined, flows: 'tblOther' }),
  ]) {
    assert.throws(() => createStatementStore({ ...env, FINANCE_STATEMENT_TABLE_IDS: value }, owner), /FINANCE_STATEMENT_TABLE_IDS/);
  }
  assert.throws(() => createStatementStore({
    ...env,
    FEISHU_TABLE_IDS: JSON.stringify({ flows: bindings.economic_events }),
  }, owner), /FEISHU_TABLE_IDS/);
  assert.equal(typeof createStatementStore(env, owner).list, 'function');
});

test('lists all pages and decodes rich-text cells and attachments', async () => {
  const { createStatementStore } = await import('../src/statement-store.mjs');
  const attachment = { file_token: 'file1', name: '原始账单.csv' };
  const store = createStatementStore(environment(async (input, options) => {
    const url = new URL(input);
    assert.equal(url.pathname, '/open-apis/bitable/v1/apps/bascTest/tables/tblStatement1/records');
    assert.equal(options.headers.Authorization, 'Bearer fakeAccessToken');
    if (!url.searchParams.has('page_token')) return page([
      { record_id: 'recBlank', fields: {} },
      { record_id: 'rec1', fields: {
        记录键: [{ text: 'document:' }, { text: '1' }],
        正文: [{ text: '{"state":' }, { text: '"parsed"}' }],
        附件: [attachment],
      } },
    ], { has_more: true, page_token: 'page+/=' });
    assert.equal(url.searchParams.get('page_token'), 'page+/=');
    return page([{ record_id: 'rec2', fields: { 记录键: 'document:2', 正文: '{}' } }]);
  }), owner);
  assert.deepEqual(await store.list('source_documents'), [
    { key: 'document:1', data: { state: 'parsed' }, attachments: [attachment] },
    { key: 'document:2', data: {}, attachments: [] },
  ]);
  await assert.rejects(store.list('toString'), /未知账单表/);
});

test('gets only the exact key and rejects duplicate matches across pages', async () => {
  const { createStatementStore } = await import('../src/statement-store.mjs');
  const key = 'origin:"京东"+1';
  let mode = 'empty';
  const store = createStatementStore(environment(async input => {
    const { searchParams } = new URL(input);
    assert.equal(searchParams.get('filter'), 'CurrentValue.[记录键]=' + JSON.stringify(key));
    if (mode === 'empty') return reply({ total: 0, has_more: false });
    const id = searchParams.has('page_token') ? 'rec2' : 'rec1';
    const row = { record_id: id, fields: { 记录键: mode === 'wrong' ? key + '-extra' : key, 正文: '{"amount":1}' } };
    if (mode === 'duplicate' && id === 'rec1') return page([row], { has_more: true, page_token: 'next' });
    return page([row]);
  }), owner);
  assert.equal(await store.get('source_entries', key), null);
  mode = 'exact';
  assert.deepEqual(await store.get('source_entries', key), { key, data: { amount: 1 }, attachments: [] });
  mode = 'wrong';
  await assert.rejects(store.get('source_entries', key), { kind: 'protocol' });
  mode = 'duplicate';
  await assert.rejects(store.get('source_entries', key), { kind: 'conflict' });
});

test('upserts one row and preserves omitted attachments while allowing explicit clearing', async () => {
  const { createStatementStore } = await import('../src/statement-store.mjs');
  const key = 'entry:1';
  const attachment = { file_token: 'file1', name: '账单.csv' };
  let record;
  const writes = [];
  const env = environment(async (input, { method, body }) => {
    const url = new URL(input);
    if (method === 'GET') {
      assert.equal(url.searchParams.get('filter'), 'CurrentValue.[记录键]="entry:1"');
      return page(record ? [record] : []);
    }
    assert.equal(url.pathname.endsWith('/records/rec1'), method === 'PUT');
    const { fields } = JSON.parse(body);
    writes.push({ method, fields });
    record = { record_id: 'rec1', fields: { ...record?.fields, ...fields } };
    if (fields.附件?.length) record.fields.附件 = [attachment];
    return reply({ record: { record_id: 'rec1', fields: method === 'POST' ? record.fields : fields } });
  });
  const store = createStatementStore(env, owner);
  const anotherStore = createStatementStore(env, owner);
  const data = { state: 'pending', amount: 0, meta: { b: 2, a: 1 } };
  const reordered = { meta: { a: 1, b: 2 }, amount: 0, state: 'pending' };
  assert.deepEqual(await Promise.all([
    store.put('source_entries', key, data, [{ file_token: 'file1' }]),
    anotherStore.put('source_entries', key, reordered, [{ file_token: 'file1' }]),
  ]), Array(2).fill({ key, data, attachments: [attachment] }));
  assert.equal(writes[0].fields.状态, 'pending');
  assert.equal(writes.length, 1);
  const updated = { state: 'confirmed', amount: 120 };
  assert.deepEqual(await store.put('source_entries', key, updated), { key, data: updated, attachments: [attachment] });
  assert.equal(writes[1].fields.状态, 'confirmed');
  assert.equal(Object.hasOwn(writes[1].fields, '附件'), false);
  assert.deepEqual(await store.put('source_entries', key, {}, []), { key, data: {}, attachments: [] });
  assert.equal(writes[2].fields.状态, null);
  assert.deepEqual(writes.map(write => write.method), ['POST', 'PUT', 'PUT']);
});

test('reconciles an uncertain put before issuing another write for that key', async () => {
  const { createStatementStore } = await import('../src/statement-store.mjs');
  let persisted;
  let visible = false;
  let writeCount = 0;
  const env = environment(async (_input, { method, body }) => {
    if (method === 'GET') return page(visible ? [persisted] : []);
    writeCount++;
    persisted = { record_id: 'rec1', fields: JSON.parse(body).fields };
    return Response.json({}, { status: 503 });
  });
  const data = { state: 'pending' };
  await assert.rejects(createStatementStore(env, owner).put('source_imports', 'import:1', data), { kind: 'unknown' });
  const store = createStatementStore(env, owner);
  await assert.rejects(store.put('source_imports', 'import:1', data), { kind: 'unknown' });
  visible = true;
  assert.deepEqual(await store.put('source_imports', 'import:1', data), {
    key: 'import:1', data, attachments: [],
  });
  assert.equal(writeCount, 1);
});

test('uploads the already downloaded Blob as an attachment for the bound Base', async () => {
  const { createStatementStore } = await import('../src/statement-store.mjs');
  let calls = 0;
  const store = createStatementStore(environment(async (url, { method, body, headers }) => {
    calls++;
    assert.equal(url, 'https://open.feishu.cn/open-apis/drive/v1/medias/upload_all');
    assert.equal(method, 'POST');
    assert.equal(headers.Authorization, 'Bearer fakeAccessToken');
    assert.equal(body.get('parent_type'), 'bitable_file');
    assert.equal(body.get('parent_node'), 'bascTest');
    assert.equal(body.get('size'), '3');
    assert.equal(body.get('file_name'), '账单.csv');
    assert.equal(await body.get('file').text(), 'a,b');
    return reply({ file_token: 'originalFile1' });
  }), owner);
  assert.deepEqual(await store.upload({ name: '账单.csv', blob: new Blob(['a,b']) }), [{ file_token: 'originalFile1' }]);
  await assert.rejects(store.upload({ name: '账单.csv', url: 'https://example.com/statement.csv' }), /Blob/);
  assert.equal(calls, 1);
});

function statementBatchApi(initialRows = [], { truncateFirstResponse = false } = {}) {
  const records = structuredClone(initialRows);
  const requests = [];
  let hideLastWrite = false;
  const fetchImpl = async (input, { method, body }) => {
    const url = new URL(input);
    assert.ok(url.pathname.includes('/tblStatement2/records'));
    if (method === 'GET') {
      assert.equal(url.searchParams.has('filter'), false, 'batch upsert should read the table once');
      const offset = Number(url.searchParams.get('page_token') || 0);
      requests.push({ action: 'list', offset });
      const visible = hideLastWrite ? records.slice(0, -1) : records;
      const has_more = offset + 500 < visible.length;
      return page(visible.slice(offset, offset + 500), { has_more, page_token: String(offset + 500) });
    }
    assert.equal(method, 'POST');
    const action = url.pathname.split('/').at(-1);
    assert.ok(['batch_create', 'batch_update'].includes(action));
    const { records: payload } = JSON.parse(body);
    assert.ok(payload.length > 0 && payload.length <= 500);
    requests.push({ action, payload });
    const saved = payload.map(({ record_id, fields }) => {
      if (action === 'batch_update') {
        const existing = records.find(row => row.record_id === record_id);
        assert.ok(existing);
        Object.assign(existing.fields, fields);
        return { record_id, fields };
      }
      assert.equal(record_id, undefined);
      const record = { record_id: 'recNew' + records.length, fields };
      records.push(record);
      return record;
    }).reverse();
    if (truncateFirstResponse) {
      truncateFirstResponse = false;
      hideLastWrite = true;
      return reply({ records: saved.slice(1) });
    }
    return reply({ records: saved });
  };
  return { fetchImpl, requests, showAllWrites() { hideLastWrite = false; } };
}

const entryRecord = (record_id, key, attachments = []) => ({
  record_id,
  fields: { 记录键: key, 状态: 'draft', 正文: '{"state":"draft"}', 附件: attachments },
});

test('batch upserts a draft larger than 500 rows from one catalog scan and preserves input order', async () => {
  const { createStatementStore } = await import('../src/statement-store.mjs');
  const attachment = { file_token: 'tokenA', name: '原件' };
  const { fetchImpl, requests } = statementBatchApi([
    entryRecord('recExisting', 'existing', [attachment]), entryRecord('recSame', 'unchanged'),
  ]);
  const store = createStatementStore(environment(fetchImpl), owner);
  const created = Array.from({ length: 501 }, (_, i) => ({
    key: 'new:' + i, data: { state: 'draft', amount: i },
  }));
  const updated = { key: 'existing', data: { state: 'reviewed' } };
  const unchanged = { key: 'unchanged', data: { state: 'draft' } };
  const input = [updated, ...created, unchanged];
  const expected = input.map(row => ({ ...row, attachments: row.key === updated.key ? [attachment] : [] }));
  assert.deepEqual(await store.putMany('source_entries', input), expected);
  assert.deepEqual(requests.filter(request => request.action === 'list'), [{ action: 'list', offset: 0 }]);
  const writes = requests.filter(request => request.action !== 'list');
  assert.deepEqual(writes.filter(request => request.action === 'batch_create').map(request => request.payload.length), [500, 1]);
  assert.deepEqual(writes.find(request => request.action === 'batch_update').payload, [{
    record_id: 'recExisting',
    fields: { 记录键: 'existing', 状态: 'reviewed', 正文: '{"state":"reviewed"}' },
  }]);
  requests.length = 0;
  assert.deepEqual(await store.putMany('source_entries', input), expected);
  assert.deepEqual(requests, [{ action: 'list', offset: 0 }, { action: 'list', offset: 500 }]);
});

test('batch upsert stops before any write when input or the manifest has a duplicate key', async () => {
  const { createStatementStore } = await import('../src/statement-store.mjs');
  const { fetchImpl, requests } = statementBatchApi([
    entryRecord('recFirst', 'duplicate'), entryRecord('recSecond', 'duplicate'),
  ]);
  const store = createStatementStore(environment(fetchImpl), owner);
  const duplicate = { key: 'duplicate', data: { state: 'draft' } };
  await assert.rejects(store.putMany('source_entries', [duplicate, duplicate]), { kind: 'conflict' });
  assert.deepEqual(requests, []);
  await assert.rejects(store.putMany('source_entries', [{ key: 'new', data: {} }, duplicate]), { kind: 'conflict' });
  assert.deepEqual(requests, [{ action: 'list', offset: 0 }]);
});

test('a truncated batch response stops later chunks until the uncertain records can be reconciled', async () => {
  const { createStatementStore } = await import('../src/statement-store.mjs');
  const { fetchImpl, requests, showAllWrites } = statementBatchApi([], { truncateFirstResponse: true });
  const env = environment(fetchImpl, { FEISHU_APP_TOKEN: 'bascUncertainBatch' });
  const input = Array.from({ length: 501 }, (_, i) => ({ key: 'uncertain:' + i, data: { state: 'draft' } }));
  const batchLengths = () => requests.filter(request => request.action === 'batch_create').map(request => request.payload.length);
  await assert.rejects(createStatementStore(env, owner).putMany('source_entries', input), { kind: 'unknown' });
  assert.deepEqual(batchLengths(), [500]);
  const store = createStatementStore(env, owner);
  await assert.rejects(store.putMany('source_entries', input), { kind: 'unknown' });
  assert.deepEqual(batchLengths(), [500]);
  showAllWrites();
  assert.equal((await store.putMany('source_entries', input)).length, 501);
  assert.deepEqual(batchLengths(), [500, 1]);
});

test('reports the structural diff from an injected table catalog', async () => {
  const { planStatementMigration } = await import('../scripts/statement-bootstrap.mjs');
  const plan = planStatementMigration([
    { table_id: 'tblExisting', name: 'source_imports', fields: schemaFields.slice(0, 3) },
    { table_id: 'tblComplete', name: 'source_documents', fields: schemaFields },
    { table_id: 'tblCustom', name: 'custom_table', fields: [] },
  ]);
  assert.deepEqual(plan.table_ids, { source_imports: 'tblExisting', source_documents: 'tblComplete' });
  assert.deepEqual(plan.changes.filter(change => change.action === 'add_field'), [
    { action: 'add_field', table: 'source_imports', table_id: 'tblExisting', field: schemaFields[3] },
  ]);
  assert.deepEqual(plan.changes.filter(change => change.action === 'create_table').map(change => change.table),
    tableKeys.slice(2));
  assert.deepEqual(plan.conflicts, []);
});

function catalogApi(initialTables) {
  const tables = structuredClone(initialTables);
  const writes = [];
  let rejectNextCreate = false;
  const fetchImpl = async (input, { method, body, headers }) => {
    assert.equal(headers.Authorization, 'Bearer fakeAccessToken');
    const url = new URL(input);
    const prefix = '/open-apis/bitable/v1/apps/bascIsolated/tables';
    assert.ok(url.pathname.startsWith(prefix), 'must use the explicitly specified isolated Base');
    if (url.pathname === prefix) {
      if (method === 'GET') {
        const metadata = tables.map(({ table_id, name }) => ({ table_id, name }));
        if (metadata.length < 2) return page(metadata);
        if (url.searchParams.has('page_token')) {
          assert.equal(url.searchParams.get('page_token'), 'next+/=');
          return page(metadata.slice(1));
        }
        return page(metadata.slice(0, 1), { has_more: true, page_token: 'next+/=' });
      }
      assert.equal(method, 'POST');
      const { table } = JSON.parse(body);
      const table_id = bindings[table.name];
      assert.ok(table_id);
      assert.deepEqual(table.fields, schemaFields);
      writes.push(table.name);
      tables.push({ ...table, table_id });
      if (rejectNextCreate) {
        rejectNextCreate = false;
        return Response.json({}, { status: 503 });
      }
      return reply({ table_id });
    }
    const table = tables.find(({ table_id }) => url.pathname === prefix + '/' + table_id + '/fields');
    assert.ok(table);
    if (method === 'GET') return page(table.fields);
    assert.equal(method, 'POST');
    const field = JSON.parse(body);
    writes.push(table.name + ':' + field.field_name);
    table.fields.push(field);
    return reply({ field: { ...field, field_id: 'fldNew' } });
  };
  return { fetchImpl, writes, failNextCreate() { rejectNextCreate = true; } };
}

test('bootstrap previews without mutations and resumes after partially applied schema changes', async () => {
  const { bootstrapStatement } = await import('../scripts/statement-bootstrap.mjs');
  const { fetchImpl, writes, failNextCreate } = catalogApi([
    { table_id: bindings.source_imports, name: 'source_imports', fields: schemaFields.slice(0, 3) },
  ]);
  const options = { env: environment(fetchImpl), baseToken: 'bascIsolated', fetchImpl };
  const preview = await bootstrapStatement(options);
  assert.equal(preview.status, 'plan');
  assert.equal(preview.changes.length, 10);
  assert.deepEqual(writes, []);
  failNextCreate();
  await assert.rejects(bootstrapStatement({ ...options, execute: true }), { kind: 'unknown' });
  assert.deepEqual(writes, ['source_imports:附件', 'source_documents']);
  const completed = await bootstrapStatement({ ...options, execute: true });
  assert.equal(completed.status, 'succeeded');
  assert.deepEqual(completed.table_ids, bindings);
  assert.deepEqual(writes, ['source_imports:附件', ...tableKeys.slice(1)]);
  const rerun = await bootstrapStatement({ ...options, execute: true });
  assert.deepEqual(rerun.table_ids, bindings);
  assert.deepEqual(rerun.changes, []);
  assert.equal(writes.length, 10);
});

test('bootstrap execution rejects missing, configured, or legacy-fact targets and incompatible fields', async () => {
  const { bootstrapStatement } = await import('../scripts/statement-bootstrap.mjs');
  const failFetch = () => assert.fail('invalid target should be rejected before accessing Feishu');
  const env = environment(failFetch);
  await assert.rejects(bootstrapStatement({ env, fetchImpl: failFetch, execute: true }), /--base-token/);
  await assert.rejects(bootstrapStatement({ env, fetchImpl: failFetch, execute: true, baseToken: env.FEISHU_APP_TOKEN }), /隔离/);
  for (const [table, expectedError, expectedEnv] of [
    [{ table_id: 'tblOldFacts', name: '期间收支', fields: [] }, /隔离/],
    [{ table_id: 'tblOldFacts', name: '已改名', fields: [] }, /隔离/,
      { FEISHU_TABLE_IDS: JSON.stringify({ flows: 'tblOldFacts' }) }],
    [{ table_id: 'tblExisting', name: 'item_history', fields: [{ field_name: '附件', type: 1 }] }, /冲突/],
  ]) {
    const { fetchImpl, writes } = catalogApi([table]);
    await assert.rejects(bootstrapStatement({
      env: { ...env, ...expectedEnv }, fetchImpl, execute: true, baseToken: 'bascIsolated',
    }), expectedError);
    assert.deepEqual(writes, []);
  }
});

test('statement bootstrap CLI defaults to an offline diff and needs a Base flag to execute', () => {
  const script = fileURLToPath(new URL('../scripts/statement-bootstrap.mjs', import.meta.url));
  const options = { encoding: 'utf8', windowsHide: true, env: {} };
  const dry = spawnSync(process.execPath, [script], options);
  assert.equal(dry.status, 0, dry.stderr);
  const result = JSON.parse(dry.stdout);
  assert.equal(result.status, 'plan');
  assert.deepEqual(result.changes.map(({ action, table }) => [action, table]),
    tableKeys.map(table => ['create_table', table]));
  const execute = spawnSync(process.execPath, [script, '--execute'], options);
  assert.equal(execute.status, 1);
  assert.match(execute.stderr, /--base-token/);
});
