import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { seal, unseal, getFeishuToken, authRoute } from '../src/auth.mjs';

const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const success = (access = 'new-access', refresh = 'new-refresh') => new Response(JSON.stringify({ code: 0, access_token: access, refresh_token: refresh, expires_in: 7200 }));
async function fixture(t, tokens = { access_token: 'expired-access', refresh_token: 'old-refresh', expires_at: 0 }) {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../drizzle/0000_connections.sql', import.meta.url), 'utf8'));
  t.after(() => db.close());
  const base = { OWNER_ID: 'owner', TOKEN_ENCRYPTION_KEY: btoa('a'.repeat(32)), FEISHU_CLIENT_ID: 'test-client', FEISHU_CLIENT_SECRET: 'test-secret', FEISHU_AUTH_TIMEOUT_MS: 1000 };
  db.prepare('INSERT INTO finance_connections(user_id,ciphertext,updated_at,lease_until) VALUES(?,?,?,0)').run('owner', await seal(tokens, base, 'owner'), Date.now());
  const env = (hooks = {}) => ({ ...base, DB: { prepare(sql) { return { bind(...params) { return {
    async first() { const row = db.prepare(sql).get(...params) ?? null; await hooks.read?.(sql); return row; },
    async run() { await hooks.before?.(sql); const r = db.prepare(sql).run(...params); await hooks.after?.(sql); return { meta: { changes: Number(r.changes) } }; },
  }; } }; } } });
  const row = () => db.prepare('SELECT * FROM finance_connections WHERE user_id=?').get('owner');
  return { db, env, row, tokens: () => unseal(row().ciphertext, base, 'owner') };
}

test('credential encryption binds ciphertext to authenticated user', async () => {
  const env = { TOKEN_ENCRYPTION_KEY: btoa('a'.repeat(32)) };
  const value = await seal({ access_token: 'synthetic-secret' }, env, 'a');
  assert.ok(!value.includes('synthetic-secret'));
  assert.deepEqual(await unseal(value, env, 'a'), { access_token: 'synthetic-secret' });
  await assert.rejects(unseal(value, env, 'b'));
});
test('missing connection fails closed for the configured owner', async () => {
  await assert.rejects(getFeishuToken({ OWNER_ID: 'a' }, 'a'), e => e.code === 'feishu_not_connected');
});
test('static token requires an explicit matching owner', async () => {
  await assert.rejects(getFeishuToken({ FEISHU_ACCESS_TOKEN: 'secret' }, 'a'));
  await assert.rejects(getFeishuToken({ OWNER_ID: 'owner', FEISHU_ACCESS_TOKEN: 'secret' }, 'a'));
  assert.equal(await getFeishuToken({ OWNER_ID: 'a', FEISHU_ACCESS_TOKEN: 'secret' }, 'a'), 'secret');
});
test('migration adds credential version and refresh state', async t => {
  const f = await fixture(t);
  assert.equal(f.row().version, 0); assert.equal(f.row().refresh_status, 'ready');
});
test('OAuth tokens cannot be obtained without a matching owner', async t => {
  const f = await fixture(t, { access_token: 'valid', refresh_token: 'refresh', expires_at: Date.now() + 7200000 });
  const env = f.env(); delete env.OWNER_ID;
  await assert.rejects(getFeishuToken(env, 'owner'));
  await assert.rejects(getFeishuToken(f.env(), 'other'));
  assert.equal(await getFeishuToken(f.env(), 'owner'), 'valid');
});
test('refresh re-reads the credential after taking the lock', async t => {
  const f = await fixture(t); let reads = 0, observed = 0;
  const env = f.env({ read() { reads++; } });
  t.mock.method(globalThis, 'fetch', async () => { observed = reads; return success(); });
  assert.equal(await getFeishuToken(env, 'owner'), 'new-access');
  assert.ok(observed >= 2, 'must read after CAS lock');
  assert.equal(f.row().refresh_status, 'ready'); assert.ok(f.row().version > 0);
});
test('a stale competing Worker cannot refresh the previous credential version', async t => {
  const f = await fixture(t), both = deferred(), saved = deferred(); let reads = 0, requests = 0;
  const read = async () => { if (++reads <= 2) { if (reads === 2) both.resolve(); await both.promise; } };
  const a = f.env({ read, after(sql) { if (/^(INSERT INTO finance_connections|UPDATE finance_connections SET ciphertext)/.test(sql)) saved.resolve(); } });
  const b = f.env({ read, async before(sql) { if (/^UPDATE finance_connections SET (lease_until|refresh_status)/.test(sql)) await saved.promise; } });
  t.mock.method(globalThis, 'fetch', async () => { requests++; return success(); });
  assert.deepEqual(await Promise.all([getFeishuToken(a, 'owner'), getFeishuToken(b, 'owner')]), ['new-access', 'new-access']);
  assert.equal(requests, 1);
});
test('unknown refresh never retries after lease expiration', async t => {
  const f = await fixture(t); let now = Date.now(), requests = 0;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'fetch', async () => { requests++; throw Error('test-secret'); });
  await assert.rejects(getFeishuToken(f.env(), 'owner')); now += 120000;
  await assert.rejects(getFeishuToken(f.env(), 'owner'));
  assert.equal(requests, 1); assert.equal(f.row().refresh_status, 'unknown');
});
test('late refresh cannot overwrite a newer OAuth connection', async t => {
  const f = await fixture(t), env = f.env();
  f.db.prepare('INSERT INTO finance_oauth_states VALUES(?,?,?)').run('state', 'owner', Date.now() + 600000);
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (JSON.parse(init.body).grant_type === 'authorization_code') return success('reauthorized', 'reauthorized-refresh');
    const r = await authRoute(new Request('https://example.test/integrations/feishu/finish?state=state&code=code'), env, 'owner');
    assert.equal(r.status, 302); return success('late', 'late-refresh');
  });
  await assert.rejects(getFeishuToken(env, 'owner'));
  assert.equal((await f.tokens()).access_token, 'reauthorized'); assert.equal(f.row().refresh_status, 'ready');
});
for (const bodyStall of [false, true]) test(`refresh ${bodyStall ? 'body' : 'transport'} timeout aborts and blocks retries`, async t => {
  const f = await fixture(t), env = { ...f.env(), FEISHU_AUTH_TIMEOUT_MS: 10 }; let signal, timer;
  t.mock.method(globalThis, 'fetch', (url, init) => { signal = init.signal; return bodyStall ? Promise.resolve({ ok: true, json: () => new Promise(() => {}) }) : new Promise(() => {}); });
  const watchdog = new Promise(resolve => { timer = setTimeout(() => resolve('watchdog'), 200); });
  try {
    assert.equal(await Promise.race([getFeishuToken(env, 'owner').then(() => 'success', () => 'rejected'), watchdog]), 'rejected');
    assert.equal(signal?.aborted, true); assert.equal(f.row().refresh_status, 'unknown');
  } finally { clearTimeout(timer); }
});

test('OAuth callback preserves a safe provider error without leaking response details', async t => {
  const f=await fixture(t), env=f.env();
  f.db.prepare('INSERT INTO finance_oauth_states VALUES(?,?,?)').run('diagnostic-state','owner',Date.now()+600000);
  t.mock.method(console,'warn',()=>{});
  t.mock.method(globalThis,'fetch',async()=>new Response(JSON.stringify({code:20071,error:'invalid_request',error_description:'sensitive-provider-message'}),{status:400}));
  const r=await authRoute(new Request('https://example.test/integrations/feishu/finish?state=diagnostic-state&code=synthetic-code'),env,'owner');
  const body=await r.text();
  assert.equal(r.status,409); assert.match(body,/feishu_oauth_20071/);
  assert.ok(!body.includes('sensitive-provider-message')); assert.ok(!body.includes('test-secret'));
});

test('OAuth code exchange uses the current Feishu token endpoint', async t => {
  const f=await fixture(t), env=f.env();
  f.db.prepare('INSERT INTO finance_oauth_states VALUES(?,?,?)').run('fresh-state','owner',Date.now()+600000);
  let endpoint;
  t.mock.method(globalThis,'fetch',async(url)=>{endpoint=url;return success('new-authorization');});
  const r=await authRoute(new Request('https://example.test/integrations/feishu/finish?state=fresh-state&code=synthetic-code'),env,'owner');
  assert.equal(r.status,302);assert.equal(endpoint,'https://accounts.feishu.cn/oauth/v3/token');
  assert.equal((await f.tokens()).access_token,'new-authorization');
});
