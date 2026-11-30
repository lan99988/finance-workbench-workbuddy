import test from 'node:test';
import assert from 'node:assert/strict';
import * as api from '../src/feishu.mjs';
import * as schema from '../src/schema.mjs';
const tableIds = Object.freeze({
  accounts: 'tblAccounts', members: 'tblMembers', snapshots: 'tblSnapshots',
  flows: 'tblFlows', reconciliations: 'tblReconciliations', audit: 'tblAudit',
});
const token = 'secret-token-never-log';
const record = (id, fields = {}) => ({ record_id: id, fields });
const ok = (data) => new Response(JSON.stringify({ code: 0, data }));
const page = (items, extra = {}) => ok({ items, has_more: false, ...extra });
const make = (fetchImpl, options = {}) => {
  assert.equal(typeof api.FeishuAdapter, 'function', 'FeishuAdapter must be exported');
  return new api.FeishuAdapter({
    appToken: 'appFinance', tableIds, getToken: async () => token, fetchImpl, ...options,
  });
};
const typed = (kind) => (error) => {
  assert.ok(error instanceof api.FeishuError);
  assert.equal(error.kind, kind);
  assert.equal(error.retryable, false);
  assert.ok(!JSON.stringify(error).includes(token));
  assert.ok(!String(error).includes(token));
  return true;
};

test('exports six immutable schemas with human-readable and canonical fields', () => {
  assert.ok(Array.isArray(schema.SIX_TABLE_SCHEMAS), 'six schemas must be exported');
  assert.deepEqual(schema.SIX_TABLE_SCHEMAS.map((item) => item.key), Object.keys(tableIds));
  assert.deepEqual(schema.SIX_TABLE_SCHEMAS.map((item) => item.name),
    ['账户清单', '成员与份额', '资产快照', '期间收支', '月度对账', '录入与更正记录']);
  for (const table of schema.SIX_TABLE_SCHEMAS) {
    assert.ok(Object.isFrozen(table));
    assert.ok(Object.isFrozen(table.fields));
    const names = table.fields.map((field) => field.field_name);
    for (const name of ['记录键', '正文', '状态', '个人公有', '金额分', '本人应占分']) {
      assert.ok(names.includes(name), `${table.name} missing ${name}`);
    }
    assert.ok(names.includes('业务日期') || names.includes('月份'));
    assert.ok(table.fields.some((field) => field.field_name === '附件' && field.type === 17));
    assert.equal(table.fields.find((field) => field.field_name === '正文').type, 1);
    assert.equal(new Set(names).size, names.length);
  }
  assert.ok(schema.SIX_TABLE_SCHEMAS[0].fields.some((field) => field.field_name === '账户名称'));
});

test('lists every page, keeps API origin fixed, obtains token via callback', async () => {
  const calls = [];
  let tokens = 0;
  const adapter = make(async (url, init) => {
    calls.push([new URL(url), init]);
    return calls.length === 1
      ? page([record('rec1')], { has_more: true, page_token: 'next+/=' })
      : page([record('rec2')]);
  }, { getToken: async () => { tokens++; return token; } });
  assert.deepEqual((await adapter.listRecords('账户清单')).map((item) => item.record_id), ['rec1', 'rec2']);
  assert.equal(tokens, 2);
  assert.equal(calls[0][0].origin, 'https://open.feishu.cn');
  assert.equal(calls[0][0].pathname, '/open-apis/bitable/v1/apps/appFinance/tables/tblAccounts/records');
  assert.equal(calls[1][0].searchParams.get('page_token'), 'next+/=');
  assert.equal(calls[0][1].headers.Authorization, `Bearer ${token}`);
  assert.equal(calls[0][1].redirect, 'manual');
});

test('Workers-compatible manual redirects permit reads and never forward credentials',async()=>{
  const adapter=make(async(url,init)=>{if(init.redirect==='error')throw new TypeError('Unsupported redirect mode: error');assert.equal(init.redirect,'manual');return page([]);});
  assert.deepEqual(await adapter.listRecords('accounts'),[]);
  let calls=0;
  const redirecting=make(async(url,init)=>{calls++;assert.equal(init.redirect,'manual');return new Response(null,{status:302,headers:{location:'https://untrusted.example'}});});
  await assert.rejects(redirecting.listRecords('accounts'),typed('http'));assert.equal(calls,1);
});

test('rejects unbound tables and URL/path injection before fetching a token', async () => {
  let called = false;
  const adapter = make(async () => { called = true; }, {
    getToken: async () => { called = true; return token; },
  });
  for (const name of ['https://evil.example', '../tblOther', 'tblOther', 'constructor', '__proto__']) {
    await assert.rejects(adapter.listRecords(name), typed('validation'));
  }
  assert.equal(called, false);
  assert.throws(() => make(() => {}, { appToken: 'https://evil.example' }), typed('configuration'));
  assert.throws(() => make(() => {}, { apiBase: 'https://evil.example' }), typed('configuration'));
  assert.throws(() => make(() => {}, { tableIds: { accounts: 'tblOnly' } }), typed('configuration'));
  assert.throws(() => make(() => {}, { tableIds: { ...tableIds, arbitrary: 'tblOther' } }), typed('configuration'));
  assert.throws(() => make(() => {}, { tableIds: { ...tableIds, audit: 'tblAccounts' } }), typed('configuration'));
});

test('copies bindings so caller mutation cannot redirect subsequent requests', async () => {
  const ids = { ...tableIds };
  let path;
  const adapter = make(async (url) => { path = new URL(url).pathname; return page([]); }, { tableIds: ids });
  ids.accounts = 'tblUnbound';
  await adapter.listRecords('accounts');
  assert.ok(path.includes('/tblAccounts/'));
});

test('accepts six Chinese table names as configuration keys', async () => {
  const names = ['账户清单', '成员与份额', '资产快照', '期间收支', '月度对账', '录入与更正记录'];
  const ids = Object.fromEntries(names.map((name, index) => [name, Object.values(tableIds)[index]]));
  const adapter = make(async () => page([]), { tableIds: ids });
  assert.deepEqual(await adapter.listRecords('accounts'), []);
});

test('accepts a confirmed empty Feishu page when items is omitted',async()=>{
  assert.deepEqual(await make(async()=>ok({total:0,has_more:false})).listRecords('accounts'),[]);
  assert.deepEqual(await make(async()=>ok({total:0,has_more:false,items:null})).listRecords('accounts'),[]);
});
test('missing records are never converted to empty unless the provider confirms zero',async()=>{
  for(const data of [{total:1,has_more:false},{has_more:false},{total:0,has_more:true},{total:1,has_more:false,items:null},{total:0,has_more:false,items:{}}]) {
    await assert.rejects(make(async()=>ok(data)).listRecords('accounts'),typed('protocol'));
  }
});

test('rejects pagination with missing or repeated continuation tokens', async () => {
  const missing = make(async () => page([], { has_more: true }));
  await assert.rejects(missing.listRecords('accounts'), typed('protocol'));
  let count = 0;
  const repeating = make(async () => { count++; return page([], { has_more: true, page_token: 'same' }); });
  await assert.rejects(repeating.listRecords('accounts'), typed('protocol'));
  assert.equal(count, 2);
});

for (const [label, response, kind] of [
  ['HTTP error', () => new Response('denied', { status: 403 }), 'http'],
  ['business error', () => new Response(JSON.stringify({ code: 99991663, msg: token })), 'api'],
  ['missing code', () => new Response(JSON.stringify({ data: { items: [] } })), 'protocol'],
  ['string zero code', () => new Response(JSON.stringify({ code: '0', data: {} })), 'protocol'],
  ['malformed JSON', () => new Response('not-json'), 'protocol'],
  ['missing record list', () => ok({}), 'protocol'],
]) {
  test(`rejects ${label} with sanitized typed errors`, async () => {
    const adapter = make(async () => response());
    await assert.rejects(adapter.listRecords('accounts'), typed(kind));
  });
}

test('token failures are sanitized and do not issue API calls', async () => {
  let count = 0;
  const adapter = make(async () => { count++; }, {
    getToken: async () => { throw new Error(token); },
  });
  await assert.rejects(adapter.listRecords('accounts'), typed('authentication'));
  assert.equal(count, 0);
});

test('read network failures and timeouts stay typed read failures', async () => {
  await assert.rejects(make(async () => { throw new Error(token); }).listRecords('accounts'), typed('network'));
  await assert.rejects(make(() => new Promise(() => {}), { timeoutMs: 10 }).listRecords('accounts'), typed('network'));
});

test('upsert queries exact escaped record key and creates canonical body', async () => {
  const calls = [];
  const key = 'key"\\\n1';
  const adapter = make(async (url, init) => {
    calls.push([new URL(url), init]);
    return init.method === 'GET' ? page([]) : ok({ record: record('recNew', JSON.parse(init.body).fields) });
  });
  const result = await adapter.upsert('accounts', key, {
    账户名称: '现金', 正文: { z: 2, a: { y: 1, b: [3, 2] } }, 金额分: 1234,
  });
  assert.equal(result.record_id, 'recNew');
  assert.equal(calls.length, 2);
  assert.equal(calls[0][0].searchParams.get('filter'), `CurrentValue.[记录键]=${JSON.stringify(key)}`);
  assert.equal(calls[1][1].method, 'POST');
  const fields = JSON.parse(calls[1][1].body).fields;
  assert.equal(fields.记录键, key);
  assert.equal(fields.正文, '{"a":{"b":[3,2],"y":1},"z":2}');
  assert.equal(fields.账户名称, '现金');
});

test('same key and same contents are idempotent across explicit retries', async () => {
  const rows = [];
  let writes = 0;
  const adapter = make(async (url, init) => {
    if (init.method === 'GET') return page([...rows]);
    writes++;
    const saved = record('rec1', JSON.parse(init.body).fields);
    rows.push(saved);
    return ok({ record: saved });
  });
  const fields = { 正文: '{"z":1,"a":2}', 金额分: 100 };
  assert.equal((await adapter.upsert('flows', 'stable-key', fields)).record_id, 'rec1');
  assert.equal((await adapter.upsert('flows', 'stable-key', fields)).record_id, 'rec1');
  assert.equal(writes, 1);
  assert.equal(rows[0].fields.正文, '{"a":2,"z":1}');
});

test('compares server attachment metadata by file token when reconciling an unknown write', async () => {
  let remote;
  let writes = 0;
  const adapter = make(async (url, init) => {
    if (init.method === 'GET') return page(remote ? [remote] : []);
    writes++;
    remote = record('recSaved', {
      ...JSON.parse(init.body).fields,
      附件: [{ file_token: 'file1', name: 'receipt.png', size: 3, type: 'image/png' }],
    });
    throw new Error('acknowledgement lost');
  });
  const fields = { 正文: {}, 附件: [{ file_token: 'file1' }] };
  await assert.rejects(adapter.upsert('flows', 'key', fields), typed('unknown'));
  assert.equal((await adapter.upsert('flows', 'key', fields)).record_id, 'recSaved');
  assert.equal(writes, 1);
});

test('stale alternate payload cannot clear an unresolved unknown update', async () => {
  let writes = 0;
  const remote = record('rec1', { 记录键: 'key', 正文: '{}', 金额分: 1 });
  const adapter = make(async (url, init) => {
    if (init.method === 'GET') return page([remote]);
    writes++;
    throw new Error('update still possibly in flight');
  });
  await assert.rejects(adapter.upsert('flows', 'key', { 正文: {}, 金额分: 2 }), typed('unknown'));
  await assert.rejects(adapter.upsert('flows', 'key', { 正文: {}, 金额分: 1 }), typed('unknown'));
  await assert.rejects(adapter.upsert('flows', 'key', { 正文: {}, 金额分: 3 }), typed('unknown'));
  assert.equal(writes, 1);
});

test('updates by matched key rather than arbitrary record ID', async () => {
  const calls = [];
  const adapter = make(async (url, init) => {
    calls.push([new URL(url), init]);
    return init.method === 'GET'
      ? page([record('recExisting', { 记录键: 'key', 正文: '{}', 金额分: 1 })])
      : ok({ record: record('recExisting', JSON.parse(init.body).fields) });
  });
  await adapter.upsert('flows', 'key', { 正文: {}, 金额分: 2 });
  assert.equal(calls[1][1].method, 'PUT');
  assert.ok(calls[1][0].pathname.endsWith('/records/recExisting'));
});

test('query paginates fully and refuses duplicate matching keys', async () => {
  let count = 0;
  const adapter = make(async () => {
    count++;
    return count === 1
      ? page([record('rec1', { 记录键: 'key' })], { has_more: true, page_token: 'p2' })
      : page([record('rec2', { 记录键: 'key' })]);
  });
  await assert.rejects(adapter.upsert('flows', 'key', { 正文: {} }), typed('conflict'));
  assert.equal(count, 2);
});

test('does not create if key lookup itself fails', async () => {
  let count = 0;
  const adapter = make(async () => { count++; return new Response('{}', { status: 503 }); });
  await assert.rejects(adapter.upsert('flows', 'key', { 正文: {} }), typed('http'));
  assert.equal(count, 1);
});

test('validates canonical JSON, safe integer cents and key before network requests', async () => {
  let count = 0;
  const adapter = make(async () => { count++; });
  const cyclic = {}; cyclic.self = cyclic;
  for (const fields of [
    { 正文: '{bad' }, { 正文: cyclic }, { 正文: { value: undefined } },
    { 正文: { value: NaN } }, { 正文: { value: 1n } },
    { 正文: {}, 金额分: 0.1 }, { 正文: {}, 本人应占分: Number.MAX_SAFE_INTEGER + 1 },
    { 正文: {}, 记录键: 'another' },
  ]) await assert.rejects(adapter.upsert('flows', 'key', fields), typed('validation'));
  await assert.rejects(adapter.upsert('flows', '', { 正文: {} }), typed('validation'));
  assert.equal(count, 0);
});

test('canonicalization preserves JSON keys including __proto__', async () => {
  let sent;
  const adapter = make(async (url, init) => {
    if (init.method === 'GET') return page([]);
    sent = JSON.parse(init.body).fields;
    return ok({ record: record('rec1', sent) });
  });
  await adapter.upsert('audit', 'key', { 正文: '{"z":1,"__proto__":{"b":2,"a":1}}' });
  assert.equal(sent.正文, '{"__proto__":{"a":1,"b":2},"z":1}');
});

for (const [label, fail] of [
  ['transport rejection', async () => { throw new Error(token); }],
  ['timeout even when fetch ignores abort', () => new Promise(() => {})],
  ['body timeout', async () => ({ ok: true, status: 200, json: () => new Promise(() => {}) })],
  ['invalid response body', async () => new Response('broken')],
  ['missing record in success', async () => ok({})],
  ['HTTP 502 without a definitive API result', async () => new Response('bad gateway', { status: 502 })],
]) {
  test(`write ${label} yields unknown and never auto retries`, async () => {
    let writes = 0;
    const adapter = make(async (url, init) => {
      if (init.method === 'GET') return page([]);
      writes++;
      return fail();
    }, { timeoutMs: 10 });
    await assert.rejects(adapter.upsert('flows', 'key', { 正文: {} }), (error) => {
      typed('unknown')(error);
      assert.equal(error.outcome, 'unknown');
      return true;
    });
    assert.equal(writes, 1);
  });
}

test('unknown create may be reconciled by server key, not a local fake record', async () => {
  let remote;
  let writes = 0;
  const adapter = make(async (url, init) => {
    if (init.method === 'GET') return page(remote ? [remote] : []);
    writes++;
    remote = record('recActual', JSON.parse(init.body).fields);
    throw new Error('response lost');
  });
  await assert.rejects(adapter.upsert('flows', 'key', { 正文: {} }), typed('unknown'));
  assert.equal((await adapter.upsert('flows', 'key', { 正文: {} })).record_id, 'recActual');
  assert.equal(writes, 1);
});

test('unknown missing create blocks a blind subsequent duplicate write', async () => {
  let writes = 0;
  const adapter = make(async (url, init) => {
    if (init.method === 'GET') return page([]);
    writes++;
    throw new Error('response lost');
  });
  await assert.rejects(adapter.upsert('flows', 'key', { 正文: {} }), typed('unknown'));
  await assert.rejects(adapter.upsert('flows', 'key', { 正文: {} }), typed('unknown'));
  assert.equal(writes, 1);
});

test('serializes concurrent key upserts and queries remote on every operation', async () => {
  let remote;
  let active = 0;
  let maxActive = 0;
  let writes = 0;
  let reads = 0;
  const adapter = make(async (url, init) => {
    active++; maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 3));
    active--;
    if (init.method === 'GET') { reads++; return page(remote ? [remote] : []); }
    writes++;
    remote = record('rec1', JSON.parse(init.body).fields);
    return ok({ record: remote });
  });
  await Promise.all([1, 2, 3].map(() => adapter.upsert('flows', 'key', { 正文: {} })));
  assert.equal(maxActive, 1);
  assert.equal(writes, 1);
  assert.equal(reads, 3);
});

test('uploads attachments in order with correct multipart base binding', async () => {
  let active = 0;
  let maxActive = 0;
  const names = [];
  const adapter = make(async (url, init) => {
    assert.equal(String(url), 'https://open.feishu.cn/open-apis/drive/v1/medias/upload_all');
    assert.equal(init.method, 'POST');
    assert.ok(init.body instanceof FormData);
    assert.equal(init.body.get('parent_type'), 'bitable_file');
    assert.equal(init.body.get('parent_node'), 'appFinance');
    assert.equal(init.body.get('size'), '3');
    assert.equal(init.body.get('file').size, 3);
    assert.equal(init.headers['Content-Type'], undefined);
    active++; maxActive = Math.max(maxActive, active);
    names.push(init.body.get('file_name'));
    await new Promise((resolve) => setTimeout(resolve, 3));
    active--;
    return ok({ file_token: `file${names.length}` });
  });
  const result = await adapter.uploadAttachments([
    { name: '一.png', blob: new Blob(['abc']) }, { name: '二.pdf', blob: new Blob(['def']) },
  ]);
  assert.deepEqual(result, [{ file_token: 'file1' }, { file_token: 'file2' }]);
  assert.deepEqual(names, ['一.png', '二.pdf']);
  assert.equal(maxActive, 1);
});

test('parallel upload calls remain serial and upload errors stop later files', async () => {
  let active = 0;
  let maxActive = 0;
  let count = 0;
  const adapter = make(async () => {
    count++; active++; maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 2));
    active--;
    return ok({ file_token: `file${count}` });
  });
  const file = { name: 'x.txt', blob: new Blob(['x']) };
  await Promise.all([adapter.uploadAttachments([file]), adapter.uploadAttachments([file])]);
  assert.equal(maxActive, 1);
  let failedCalls = 0;
  const failing = make(async () => { failedCalls++; return new Response(JSON.stringify({ code: 42 })); });
  await assert.rejects(failing.uploadAttachments([file, file]), typed('api'));
  assert.equal(failedCalls, 1);
});

test('unknown upload never retries and retains successfully uploaded attachment tokens', async () => {
  let count = 0;
  const adapter = make(async () => {
    count++;
    if (count === 1) return ok({ file_token: 'file1' });
    throw new Error(token);
  });
  const file = { name: 'x.txt', blob: new Blob(['x']) };
  await assert.rejects(adapter.uploadAttachments([file, file, file]), (error) => {
    typed('unknown')(error);
    assert.deepEqual(error.uploadedAttachments, [{ file_token: 'file1' }]);
    assert.equal(error.attachmentIndex, 1);
    return true;
  });
  assert.equal(count, 2);
});

test('validates entire upload list before first write and rejects remote URL files', async () => {
  let count = 0;
  const adapter = make(async () => { count++; });
  await assert.rejects(adapter.uploadAttachments([
    { name: 'valid.txt', blob: new Blob(['a']) }, { name: 'invalid.txt', url: 'https://evil.example' },
  ]), typed('validation'));
  assert.equal(count, 0);
});

test('table initialization requires explicit authorization, creates only six schemas sequentially', async () => {
  assert.equal(typeof api.createSixTables, 'function', 'initialization function must be exported');
  let calls = 0;
  let active = 0;
  let maxActive = 0;
  const options = {
    appToken: 'appFinance', getToken: async () => token,
    fetchImpl: async (url, init) => {
      active++; maxActive = Math.max(maxActive, active);
      assert.equal(String(url), 'https://open.feishu.cn/open-apis/bitable/v1/apps/appFinance/tables');
      assert.equal(init.method, 'POST');
      const table = JSON.parse(init.body).table;
      assert.equal(table.name, schema.SIX_TABLE_SCHEMAS[calls].name);
      assert.deepEqual(table.fields, schema.SIX_TABLE_SCHEMAS[calls].fields);
      calls++;
      await new Promise((resolve) => setTimeout(resolve, 2));
      active--;
      return ok({ table_id: Object.values(tableIds)[calls - 1] });
    },
  };
  await assert.rejects(api.createSixTables(options), typed('authorization'));
  await assert.rejects(api.createSixTables({ ...options, authorized: 'true' }), typed('authorization'));
  assert.equal(calls, 0);
  assert.deepEqual(await api.createSixTables({ ...options, authorized: true }), tableIds);
  assert.equal(calls, 6);
  assert.equal(maxActive, 1);
});

test('initialization stops on uncertain result and exposes only confirmed table bindings', async () => {
  assert.equal(typeof api.createSixTables, 'function');
  let calls = 0;
  await assert.rejects(api.createSixTables({
    appToken: 'appFinance', getToken: async () => token, authorized: true,
    fetchImpl: async () => {
      calls++;
      if (calls === 1) return ok({ table_id: 'tblAccounts' });
      throw new Error(token);
    },
  }), (error) => {
    typed('unknown')(error);
    assert.deepEqual(error.createdTableIds, { accounts: 'tblAccounts' });
    assert.equal(error.tableKey, 'members');
    return true;
  });
  assert.equal(calls, 2);
});
