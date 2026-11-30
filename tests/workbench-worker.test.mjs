import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import worker from '../src/worker.mjs';

const site = 'https://finance.example.test';
const get = (path, user, env, method = 'GET') => worker.fetch(new Request(site + path, {
  method,
  headers: user ? {'oai-authenticated-user-id': user} : {}
}), env);

test('workbench shell provides the five finance views without embedding ledger data', async () => {
  const response = await get('/');
  assert.equal(response.status, 200);
  const document = await response.text();
  for (const section of ['overview', 'transactions', 'assets', 'items', 'plans']) {
    assert.match(document, new RegExp('href="#' + section + '"'));
  }
  assert.match(document, /src="\/workbench\.js"/);
  assert.match(response.headers.get('content-security-policy'), /script-src 'self'/);
  const script = await get('/workbench.js');
  assert.equal(script.status, 200);
  assert.match(script.headers.get('content-type'), /javascript/);
  new vm.Script(await script.text());
});

test('workbench JSON requires the bound owner and is never cached', async () => {
  const route = '/api/workbench?section=overview';
  assert.equal((await get(route)).status, 401);
  assert.equal((await get(route, 'guest', {OWNER_ID: 'owner'})).status, 403);
  const unbound = await get(route, 'owner', {});
  assert.equal(unbound.status, 503);
  assert.equal((await unbound.json()).status, 'setup_required');
  const unavailable = await get(route, 'owner', {OWNER_ID: 'owner'});
  assert.equal(unavailable.status, 503);
  assert.match(unavailable.headers.get('cache-control'), /no-store/);
  assert.equal((await unavailable.json()).status, 'setup_required');
});

test('workbench rejects unsupported sections, months, and methods', async () => {
  const env = {OWNER_ID: 'owner'};
  assert.equal((await get('/api/workbench?section=secret', 'owner', env)).status, 400);
  assert.equal((await get('/api/workbench?month=2026-99', 'owner', env)).status, 400);
  assert.equal((await get('/api/workbench', 'owner', env, 'POST')).status, 405);
});
