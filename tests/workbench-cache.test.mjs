import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {seal} from '../src/auth.mjs';
import {LIFE_SCHEMAS} from '../src/life-schema.mjs';
import {SIX_TABLE_SCHEMAS} from '../src/schema.mjs';
import {callFinanceTool} from '../src/service.mjs';

const start = Date.parse('2026-11-17T16:05:00Z');
const user = 'fixture-owner';

async function api() {
  const module = await import('../src/workbench-cache.mjs').catch(error => {
    if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
    return {};
  });
  assert.equal(typeof module.readWorkbench, 'function');
  assert.equal(typeof module.invalidateWorkbench, 'function');
  return module;
}

function storage(t) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  for (const migration of ['0000_connections.sql', '0003_workbench_snapshot.sql']) {
    sqlite.exec(readFileSync(new URL('../drizzle/' + migration, import.meta.url), 'utf8'));
  }
  const db = {
    prepare(sql) {
      const statement = sqlite.prepare(sql);
      return {bind(...params) {
        return {
          async first() {return statement.get(...params) ?? null;},
          async all() {return {success: true, results: statement.all(...params)};},
          run() {return {success: true, meta: statement.run(...params)};}
        };
      }};
    },
    async batch(statements) {
      sqlite.exec('BEGIN');
      try {
        const result = statements.map(statement => statement.run());
        sqlite.exec('COMMIT');
        return result;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    }
  };
  return {db, sqlite};
}

function fixture(owner = user) {
  const ids = Object.fromEntries(SIX_TABLE_SCHEMAS.map(({key}) => [key, 'tbl' + key]));
  const lifeIds = Object.fromEntries(LIFE_SCHEMAS.map(({key}) => [key, 'tblLife' + key]));
  const tables = new Map(Object.values({...ids, ...lifeIds}).map(id => [id, []]));
  const reads = [];
  let recordCount = 0;
  const env = {
    OWNER_ID: owner, FEISHU_APP_TOKEN: 'appFixture', FEISHU_ACCESS_TOKEN: 'test-only-secret',
    FEISHU_TABLE_IDS: JSON.stringify(ids), FINANCE_LIFE_TABLE_IDS: JSON.stringify(lifeIds),
    FEISHU_BASE_URL: 'https://fixture.feishu.cn/base/appFixture',
    FINANCE_FETCH: async (url, {method, body}) => {
      const path = new URL(url);
      const parts = path.pathname.split('/tables/').at(-1).split('/');
      const rows = tables.get(parts[0]);
      assert.ok(rows, path.pathname);
      if (method === 'GET') {
        reads.push(parts[0]);
        const filter = path.searchParams.get('filter');
        const key = filter ? JSON.parse(filter.slice(filter.indexOf('=') + 1)) : null;
        return Response.json({code: 0, data: {items: key === null ? rows : rows.filter(row => row.fields.记录键 === key), has_more: false}});
      }
      const fields = JSON.parse(body).fields;
      const record = method === 'PUT' ? rows.find(row => row.record_id === parts.at(-1))
        : {record_id: 'recSeed' + ++recordCount};
      record.fields = fields;
      if (method !== 'PUT') rows.push(record);
      return Response.json({code: 0, data: {record}});
    }
  };
  function item(name) {
    tables.set(lifeIds.items, [{record_id: 'recFixture', fields: {
      业务编号: 'item', 名称: name, 私人备注: 'never-store-user-note', 处理状态: '已保存'
    }}]);
  }
  return {env, item, reads};
}

async function seedFinance(f) {
  const {env} = f;
  const account = await callFinanceTool('manage_finance_account', {request_id: 'test-account',
    account: {id: 'wallet', name: '测试钱包', note: 'never-store-account-note', ownership: 'private'}}, env, user);
  assert.equal(account.status, 'completed');
  const records = [
    {kind: 'snapshot', account_id: 'wallet', amount: '20.00', as_of: '2026-10-20'},
    {kind: 'activity', account_id: 'wallet', record_key: 'october', amount: '1.23', type: 'expense', occurred_at: '2026-10-23', name: '十月支出'},
    {kind: 'activity', account_id: 'wallet', record_key: 'november', amount: '4.56', type: 'expense', occurred_at: '2026-11-13', name: '十一月支出'}
  ];
  const result = await callFinanceTool('import_finance_records', {request_id: 'test-multi-month', records}, env, user);
  assert.equal(result.status, 'completed', JSON.stringify(result));
  f.reads.length = 0;
}

function gate() {
  let open;
  const waiting = new Promise(resolve => {open = resolve;});
  return {open, waiting};
}

test('D1 persists all monthly finance views from a single scan and scopes them to the owner', async t => {
  t.mock.timers.enable({apis: ['Date'], now: start});
  const {readWorkbench} = await api();
  const f = fixture();
  await seedFinance(f);
  const {db, sqlite} = storage(t);
  f.env.DB = db;
  const october = await readWorkbench({section: 'finance', month: '2026-10', env: f.env, user});
  assert.equal(october.status, 'completed');
  assert.equal(october.month, '2026-10');
  assert.equal(october.views.overview.summary.net_minor, 123);
  assert.equal(october.views.transactions.transactions[0].title, '十月支出');
  assert.equal(october.views.assets.month, '2026-11');
  assert.equal(october.views.assets.assets[0].balance_minor, 2000);
  const november = await readWorkbench({section: 'finance', env: {...f.env}, user});
  assert.equal(november.views.transactions.transactions[0].amount_minor, 456);
  assert.equal(november.generation, october.generation);
  assert.equal(november.stale, false);
  assert.equal(november.refreshed_at, new Date(start).toISOString());
  const missing = await readWorkbench({section: 'assets', month: '2026-09', env: f.env, user});
  assert.equal(missing.as_of, '2026-09-30');
  assert.equal(missing.summary.self_asset_minor, null);
  assert.equal(missing.month, '2026-09');
  assert.deepEqual(f.reads.sort(), ['tblaccounts', 'tblaudit', 'tblflows', 'tblmembers', 'tblreconciliations', 'tblsnapshots']);
  const state = await readWorkbench({section: 'state', env: f.env, user});
  assert.deepEqual(state.groups.finance, {generation: november.generation, snapshot_generation: november.generation,
    refreshed_at: november.refreshed_at, stale: false, refreshing: false});
  assert.equal(state.groups.items.generation, 0);
  assert.equal(state.groups.items.stale, true);
  assert.doesNotMatch(JSON.stringify(sqlite.prepare('SELECT payload FROM finance_workbench_pages').all()),
    /never-store-account-note|test-only-secret|projection_rows|original/);

  const other = fixture('other');
  other.env.DB = db;
  assert.equal((await readWorkbench({section: 'finance', env: f.env, user: 'other'})).status, 'forbidden');
  const empty = await readWorkbench({section: 'finance', env: other.env, user: 'other'});
  assert.deepEqual(empty.views.transactions.transactions, []);
});

test('a 120-second-old snapshot returns immediately and refreshes through waitUntil', async t => {
  t.mock.timers.enable({apis: ['Date'], now: start});
  const {readWorkbench} = await api();
  const f = fixture();
  f.env.DB = storage(t).db;
  const input = {section: 'items', env: f.env, user};
  f.item('旧名称');
  const before = await readWorkbench(input);
  f.item('新名称');
  t.mock.timers.setTime(start + 119999);
  assert.equal((await readWorkbench(input)).items[0].name, '旧名称');
  t.mock.timers.setTime(start + 120000);
  const background = [];
  const stale = await readWorkbench({...input, ctx: {waitUntil(promise) {background.push(promise);}}});
  assert.equal(stale.items[0].name, '旧名称');
  assert.equal(stale.stale, true);
  assert.equal(stale.generation, before.generation);
  assert.equal(background.length, 1);
  await background[0];
  const updated = await readWorkbench(input);
  assert.equal(updated.items[0].name, '新名称');
  assert.ok(updated.generation > before.generation);
  assert.equal(updated.stale, false);
});

test('a D1 generation change fences an in-flight refresh after a business write', async t => {
  t.mock.timers.enable({apis: ['Date'], now: start});
  const {readWorkbench, invalidateWorkbench} = await api();
  const {db, sqlite} = storage(t);
  const old = fixture(), current = fixture();
  old.env.DB = current.env.DB = db;
  old.item('旧快照');
  current.item('已完成业务写入');
  const read = {section: 'items', env: old.env, user};
  const before = await readWorkbench(read);
  t.mock.timers.setTime(start + 120000);
  old.item('扫描到的过时值');
  const seen = gate(), unblock = gate(), remote = old.env.FINANCE_FETCH;
  old.env.FINANCE_FETCH = async (url, init) => {
    const response = await remote(url, init);
    if (new URL(url).pathname.endsWith('/tblLifeitems/records')) {
      seen.open();
      await unblock.waiting;
    }
    return response;
  };
  const background = [];
  await readWorkbench({...read, ctx: {waitUntil(promise) {background.push(promise);}}});
  await seen.waiting;
  try {
    const inFlight = await readWorkbench({section: 'state', env: current.env, user});
    assert.equal(inFlight.groups.items.refreshing, true);
    const duplicate = await readWorkbench({...read, ctx: {waitUntil(promise) {background.push(promise);}}});
    assert.equal(duplicate.items[0].name, '旧快照');
    assert.equal(background.length, 1);
    await invalidateWorkbench(current.env, user, ['items']);
    const state = await readWorkbench({section: 'state', env: current.env, user});
    assert.ok(state.groups.items.generation > before.generation);
    assert.equal(state.groups.items.snapshot_generation, before.generation);
    assert.equal(state.groups.items.stale, true);
    assert.equal(state.groups.items.refreshing, false);
    assert.equal(state.groups.finance.generation, 0);
    const updated = await readWorkbench({...read, env: current.env, refresh: true});
    assert.equal(updated.items[0].name, '已完成业务写入');
    assert.equal(updated.stale, false);
  } finally {
    unblock.open();
    await background[0];
  }
  assert.equal((await readWorkbench({...read, env: current.env})).items[0].name, '已完成业务写入');
  assert.doesNotMatch(JSON.stringify(sqlite.prepare('SELECT payload FROM finance_workbench_pages').all()),
    /扫描到的过时值|never-store-user-note/);
});

test('a failed active refresh preserves the last successful snapshot and timestamp', async t => {
  t.mock.timers.enable({apis: ['Date'], now: start});
  const {readWorkbench} = await api();
  const f = fixture();
  f.env.DB = storage(t).db;
  f.item('上次成功');
  const input = {section: 'items', env: f.env, user};
  const first = await readWorkbench(input);
  t.mock.timers.setTime(start + 120000);
  f.env.FINANCE_FETCH = async () => {throw new Error('upstream-private-diagnostic');};
  const failed = await readWorkbench({...input, refresh: true});
  assert.equal(failed.items[0].name, '上次成功');
  assert.equal(failed.refresh_status, 'unavailable');
  assert.equal(failed.generation, first.generation);
  assert.equal(failed.refreshed_at, first.refreshed_at);
  assert.equal(failed.stale, true);
  assert.doesNotMatch(JSON.stringify(failed), /upstream-private-diagnostic/);
});

test('the no-binding fallback shares life snapshots across months and invalidates selected groups', async t => {
  t.mock.timers.enable({apis: ['Date'], now: start});
  const {readWorkbench, invalidateWorkbench} = await api();
  const f = fixture();
  f.item('物品');
  const input = {section: 'items', env: f.env, user};
  const first = await readWorkbench(input);
  const cached = await readWorkbench({...input, month: '2026-05'});
  assert.equal(cached.month, '2026-05');
  assert.equal(cached.generation, first.generation);
  assert.deepEqual(cached.items, first.items);
  assert.deepEqual(f.reads.sort(), ['tblLifeevents', 'tblLifeitems']);
  await invalidateWorkbench(f.env, user, ['items', 'plans']);
  const state = await readWorkbench({section: 'state', env: f.env, user});
  assert.equal(state.groups.finance.generation, 0);
  assert.equal(state.groups.plans.generation, 1);
  assert.equal(state.groups.items.generation, first.generation + 1);
  f.item('已改物品');
  assert.equal((await readWorkbench({...input, refresh: true})).items[0].name, '已改物品');
});

test('concurrent cold reads and manual refreshes join the lease across Worker environments', {timeout: 5000}, async t => {
  const {readWorkbench} = await api();
  const first = fixture(), second = fixture();
  first.env.DB = second.env.DB = storage(t).db;
  first.item('唯一上游扫描');
  second.item('重复上游扫描');
  const started = gate(), unblock = gate();
  t.after(unblock.open);
  const remote = first.env.FINANCE_FETCH;
  first.env.FINANCE_FETCH = async (url, init) => {
    if (new URL(url).pathname.endsWith('/tblLifeitems/records')) {
      started.open();
      await unblock.waiting;
    }
    return remote(url, init);
  };
  const request = {section: 'items', user};
  const initial = readWorkbench({...request, env: first.env});
  await started.waiting;
  const joining = [
    readWorkbench({...request, env: second.env}),
    readWorkbench({...request, env: second.env, refresh: true})
  ];
  await new Promise(resolve => setTimeout(resolve, 150));
  unblock.open();
  const results = await Promise.all([initial, ...joining]);
  assert.ok(results.every(result => result.items?.[0].name === '唯一上游扫描'));
  assert.ok(results.every(result => result.generation === results[0].generation));
  assert.deepEqual(second.reads, []);
});

test('a change to the Base binding cannot serve the prior snapshot, even when Feishu is unavailable', async t => {
  const {readWorkbench} = await api();
  const f = fixture();
  f.env.DB = storage(t).db;
  f.item('旧台账隐私内容');
  const request = {section: 'items', env: f.env, user};
  assert.equal((await readWorkbench(request)).items[0].name, '旧台账隐私内容');
  f.env.FEISHU_APP_TOKEN = 'appNewBinding';
  f.env.FINANCE_FETCH = async () => {throw new Error('upstream unavailable');};
  const result = await readWorkbench(request);
  assert.equal(result.status, 'unavailable');
  assert.doesNotMatch(JSON.stringify(result), /旧台账隐私内容/);
});

test('deleting an OAuth connection prevents reuse of its snapshot through the fallback token', async t => {
  const {readWorkbench} = await api();
  const f = fixture();
  const {db, sqlite} = storage(t);
  f.env.DB = db;
  f.env.TOKEN_ENCRYPTION_KEY = Buffer.alloc(32, 1).toString('base64');
  const ciphertext = await seal({access_token: 'oauth-fixture', expires_at: Date.now() + 3600000}, f.env, user);
  sqlite.prepare('INSERT INTO finance_connections (user_id, ciphertext, updated_at) VALUES (?, ?, ?)').run(user, ciphertext, Date.now());
  f.item('撤销前的内容');
  const request = {section: 'items', env: f.env, user};
  assert.equal((await readWorkbench(request)).items[0].name, '撤销前的内容');
  sqlite.prepare('DELETE FROM finance_connections WHERE user_id = ?').run(user);
  f.env.FINANCE_FETCH = async () => {throw new Error('upstream unavailable');};
  const result = await readWorkbench(request);
  assert.equal(result.status, 'unavailable');
  assert.doesNotMatch(JSON.stringify(result), /撤销前的内容/);
  delete f.env.FEISHU_ACCESS_TOKEN;
  assert.equal((await readWorkbench(request)).status, 'setup_required');
});

test('an expired lease cannot publish over its replacement in the same generation', {timeout: 5000}, async t => {
  t.mock.timers.enable({apis: ['Date'], now: start});
  const {readWorkbench} = await api();
  const before = fixture(), after = fixture();
  const {db, sqlite} = storage(t);
  before.env.DB = after.env.DB = db;
  before.item('已过期刷新');
  after.item('新租约刷新');
  const started = gate(), unblock = gate(), remote = before.env.FINANCE_FETCH;
  before.env.FINANCE_FETCH = async (url, init) => {
    const response = await remote(url, init);
    if (new URL(url).pathname.endsWith('/tblLifeitems/records')) {
      started.open();
      await unblock.waiting;
    }
    return response;
  };
  const options = {section: 'items', user};
  const oldRead = readWorkbench({...options, env: before.env});
  await started.waiting;
  t.mock.timers.setTime(start + 60_000);
  try {
    const newRead = await readWorkbench({...options, env: after.env, refresh: true});
    assert.equal(newRead.generation, 1);
    assert.equal(newRead.items[0].name, '新租约刷新');
  } finally {
    unblock.open();
  }
  assert.equal((await oldRead).items[0].name, '新租约刷新');
  assert.doesNotMatch(JSON.stringify(sqlite.prepare('SELECT payload FROM finance_workbench_pages').all()), /已过期刷新/);
});

test('a cold join returns a pending response after the bounded wait', {timeout: 10000}, async t => {
  const {readWorkbench} = await api();
  const leader = fixture(), follower = fixture();
  leader.env.DB = follower.env.DB = storage(t).db;
  const started = gate(), unblock = gate(), remote = leader.env.FINANCE_FETCH;
  leader.env.FINANCE_FETCH = async (url, init) => {
    if (new URL(url).pathname.endsWith('/tblLifeitems/records')) {
      started.open();
      await unblock.waiting;
    }
    return remote(url, init);
  };
  const options = {section: 'items', user};
  const initial = readWorkbench({...options, env: leader.env});
  await started.waiting;
  try {
    const pending = await readWorkbench({...options, env: follower.env});
    assert.equal(pending.status, 'refreshing');
    assert.equal(pending.items, undefined);
    assert.deepEqual(follower.reads, []);
  } finally {
    unblock.open();
    await initial;
  }
});
