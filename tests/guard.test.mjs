import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';
import { guardedCall, getWriteStatus, releaseVerifiedGuard } from '../src/guard.mjs';
import { FeishuError } from '../src/feishu.mjs';

// Exercise the actual migration and SQL. Separate env/binding objects model
// requests in different Workers sharing D1; no production financial data exists.
function fixture(t) {
  const sqlite = new DatabaseSync(':memory:');
  const migrations = new URL('../drizzle/', import.meta.url);
  for (const file of readdirSync(migrations).filter(file => file.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(new URL(file, migrations), 'utf8'));
  }
  t.after(() => sqlite.close());
  const environment = () => ({
    DB: {
      prepare(sql) {
        return {
          bind(...params) {
            return {
              async run() {
                const result = sqlite.prepare(sql).run(...params);
                return { meta: { changes: Number(result.changes) } };
              },
              async first() { return sqlite.prepare(sql).get(...params) ?? null; },
            };
          },
        };
      },
    },
  });
  return {
    environment,
    sqlite,
    guard(user = 'owner') {
      return sqlite.prepare('SELECT * FROM finance_write_guards WHERE user_id=?').get(user);
    },
  };
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

test('completed writes release persistent guard before the next Worker request', async (t) => {
  const f = fixture(t);
  let calls = 0;
  const first = await guardedCall(f.environment(), 'owner', 'manage_finance_account',
    { request_id: 'first' }, async () => { calls++; return { status: 'completed' }; });
  assert.equal(first.status, 'completed');
  assert.equal(f.guard(), undefined);
  const next = await guardedCall(f.environment(), 'owner', 'import_finance_records',
    { request_id: 'next' }, async () => { calls++; return { status: 'completed' }; });
  assert.equal(next.status, 'completed');
  assert.equal(calls, 2);
});

test('a different request waits for the live lock and then claims it by CAS', async (t) => {
  const f = fixture(t);
  const entered = deferred(), finish = deferred();
  const first = guardedCall(f.environment(), 'owner', 'manage_finance_account',
    { request_id: 'first' }, async () => {
      entered.resolve();
      await finish.promise;
      return { status: 'completed' };
    });
  await entered.promise;
  let invoked = false;
  const second = guardedCall(f.environment(), 'owner', 'import_finance_records',
    { request_id: 'second' }, async () => { invoked = true; return { status: 'completed' }; });
  try {
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(invoked, false);
    assert.equal(f.guard().status, 'running');
  } finally {
    finish.resolve();
    await first;
  }
  assert.equal((await second).status, 'completed');
  assert.equal(invoked, true);
  assert.equal(f.guard(), undefined);
});

test('unknown result survives new environments and blocks both replay and new request IDs', async (t) => {
  const f = fixture(t);
  await guardedCall(f.environment(), 'owner', 'import_finance_records',
    { request_id: 'uncertain' }, async () => ({ status: 'unknown' }));
  assert.equal(f.guard().status, 'unknown');
  let invoked = false;
  for (const request_id of ['uncertain', 'new-id']) {
    const out = await guardedCall(f.environment(), 'owner', 'import_finance_records',
      { request_id }, async () => { invoked = true; return { status: 'completed' }; });
    assert.equal(out.status, 'unknown');
    assert.equal(out.request_id, 'uncertain');
  }
  assert.equal(invoked, false);
});

test('typed unknown exception retains the persistent block across requests', async (t) => {
  const f = fixture(t);
  await assert.rejects(guardedCall(f.environment(), 'owner', 'import_finance_records',
    { request_id: 'uncertain' }, async () => { throw new FeishuError('unknown', 'transport timeout'); }),
  (error) => error.kind === 'unknown');
  assert.equal(f.guard().status, 'unknown');
  const next = await guardedCall(f.environment(), 'owner', 'import_finance_records',
    { request_id: 'next' }, async () => assert.fail('must remain blocked'));
  assert.equal(next.status, 'unknown');
});

test('read-only checks proceed during unknown and only matching verified recovery releases it', async (t) => {
  const f = fixture(t);
  await guardedCall(f.environment(), 'owner', 'import_finance_records',
    { request_id: 'uncertain' }, async () => ({ status: 'unknown' }));
  const result = await guardedCall(f.environment(), 'owner', 'get_finance_import_status',
    { request_id: 'uncertain' }, async () => ({ status: 'unknown', request_id: 'uncertain' }));
  await releaseVerifiedGuard(f.environment(), 'owner', 'uncertain', result);
  assert.equal(f.guard().status, 'unknown');
  await releaseVerifiedGuard(f.environment(), 'owner', 'wrong-id', {
    status: 'succeeded', verified: true, request_id: 'wrong-id',
  });
  await releaseVerifiedGuard(f.environment(), 'other-user', 'uncertain', {
    status: 'succeeded', verified: true, request_id: 'uncertain',
  });
  assert.equal(f.guard().status, 'unknown');
  await releaseVerifiedGuard(f.environment(), 'owner', 'uncertain', {
    status: 'succeeded', verified: true, commit_confirmed:true, request_id: 'uncertain',
  });
  assert.equal(f.guard(), undefined);
  const next = await guardedCall(f.environment(), 'owner', 'import_finance_records',
    { request_id: 'next' }, async () => ({ status: 'completed' }));
  assert.equal(next.status, 'completed');
});

test('a status read must not release an actively running writer', async (t) => {
  const f = fixture(t);
  const entered = deferred(), finish = deferred();
  const first = guardedCall(f.environment(), 'owner', 'import_finance_records',
    { request_id: 'in-flight' }, async () => {
      entered.resolve();
      await finish.promise;
      return { status: 'completed' };
    });
  await entered.promise;
  try {
    // Service recovery can already verify the fact rows while the original
    // invocation still has its final journal PUT in flight.
    await releaseVerifiedGuard(f.environment(), 'owner', 'in-flight', {
      status: 'succeeded', verified: true, recovered: true, request_id: 'in-flight',
    });
    assert.equal(f.guard()?.status, 'running', 'must not unlock an active writer');
    assert.equal(f.guard()?.request_id, 'in-flight');
  } finally {
    finish.resolve();
    await first;
  }
});

test('mutations fail closed when persistent guard storage is unavailable', async () => {
  let invoked = false;
  const out = await guardedCall({}, 'owner', 'import_finance_records',
    { request_id: 'no-db' }, async () => { invoked = true; return { status: 'completed' }; });
  assert.equal(invoked, false, 'a request must not silently bypass cross-Worker protection');
  assert.ok(['failed', 'setup_required'].includes(out.status));
});
test('verified release requires an inactive fence even with a committed source',async(t)=>{
 const f=fixture(t),entered=deferred(),finish=deferred();
 const first=guardedCall(f.environment(),'owner','import_finance_records',{request_id:'committed-source'},async()=>{entered.resolve();await finish.promise;return {status:'completed'}});
 await entered.promise;
 try{
  await releaseVerifiedGuard(f.environment(),'owner','committed-source',{status:'succeeded',verified:true,commit_confirmed:false,request_id:'committed-source'});assert.equal(f.guard().status,'running');
  await releaseVerifiedGuard(f.environment(),'owner','wrong',{status:'succeeded',verified:true,commit_confirmed:true,request_id:'wrong'});assert.equal(f.guard().status,'running');
  const proof={status:'succeeded',verified:true,commit_confirmed:true,request_id:'committed-source'};
  assert.deepEqual(await releaseVerifiedGuard(f.environment(),'owner','committed-source',proof),{released:false});
  f.sqlite.prepare('UPDATE finance_write_guards SET lease_until=0').run();
  assert.deepEqual(await releaseVerifiedGuard(f.environment(),'owner','committed-source',proof),{released:true});
 }finally{finish.resolve();await first;}
});

test('same-number requests wait and reenter the guarded business idempotency path', async (t) => {
  const f = fixture(t);
  const entered = deferred(), finish = deferred();
  const args = { request_id: 'same' };
  let saved = false, writes = 0;
  const first = guardedCall(f.environment(), 'owner', 'import_finance_records', args, async guard => {
    entered.resolve(); await finish.promise;
    await guard.assertOwned();
    saved = true; writes++;
    return { status: 'completed' };
  });
  await entered.promise;
  const second = guardedCall(f.environment(), 'owner', 'import_finance_records', args, async guard => {
    await guard.assertOwned();
    assert.equal(saved, true);
    return { status: 'completed', replayed: true };
  });
  await new Promise(resolve => setTimeout(resolve, 25));
  finish.resolve();
  await first;
  const out = await second;
  assert.equal(out.status,'completed');
  assert.equal(out.replayed,true);
  assert.ok(out.wait_ms > 0);
  assert.equal(writes,1);
});

test('an expired untouched fence can be replaced but an unconfirmed dispatch remains blocked', async (t) => {
  const f = fixture(t);
  const entered = deferred(), finish = deferred();
  const first = guardedCall(f.environment(), 'owner', 'import_finance_records', { request_id: 'expired' }, async guard => {
    entered.resolve(); await finish.promise;
    await assert.rejects(guard.beforeWrite('audit', {}), error => error.code === 'write_fence_lost');
    return { status: 'failed' };
  });
  await entered.promise;
  f.sqlite.prepare('UPDATE finance_write_guards SET lease_until=0').run();
  try {
    const second = await guardedCall(f.environment(), 'owner', 'import_finance_records', { request_id: 'uncertain' }, async guard => {
      await guard.beforeWrite('audit', { storage_key: 'redacted-in-status' });
      return { status: 'failed' };
    });
    assert.equal(second.status, 'unknown');
    const out = await guardedCall(f.environment(), 'owner', 'import_finance_records', { request_id: 'new' }, async () => assert.fail());
    assert.equal(out.blocker.request_id, 'uncertain');
    assert.equal(out.blocker.phase, 'audit');
    assert.ok(!JSON.stringify(out).includes('redacted-in-status'));
  } finally {
    finish.resolve(); await first;
  }
  assert.equal(f.guard().request_id, 'uncertain');
});

test('a different request automatically continues only after the original commit is verified', async t => {
  const f = fixture(t);
  const env = f.environment();
  await guardedCall(env,'owner','import_finance_records',{request_id:'original'},async guard => {
    await guard.beforeWrite('commit',{secret:'redact'});
    return {status:'unknown'};
  });
  const calls=[];
  env.FINANCE_VERIFY_BLOCKER=async blocker=>{
    calls.push(blocker);
    return {status:'succeeded',verified:true,commit_confirmed:false,request_id:'original'};
  };
  const held=await guardedCall(env,'owner','manage_finance_account',{request_id:'next'},async () => assert.fail());
  assert.equal(held.state,'not_started');
  assert.equal(held.blocker.phase,'commit');
  assert.equal(held.blocker.request_id,'original');
  assert.equal(f.guard().request_id,'original');
  assert.ok(!JSON.stringify(calls).includes('redact'));
  env.FINANCE_VERIFY_BLOCKER=async blocker=>({
    status:'succeeded',verified:true,commit_confirmed:true,request_id:blocker.request_id
  });
  const done=await guardedCall(env,'owner','manage_finance_account',{request_id:'next'},async guard=>{
    await guard.assertOwned();
    return {status:'completed'};
  });
  assert.equal(done.status,'completed');
  assert.equal(done.resolved_blocker.request_id,'original');
  assert.equal(f.guard(),undefined);
});

test('public lock status is read-only and scopes child uncertainty to its original parent', async t => {
  const f=fixture(t),env=f.environment();
  await guardedCall(env,'owner','sync_finance_life',{request_id:'parent'},async guard=>{
    const child=guard.scope('correct_finance_record','child');
    await child.beforeWrite('fact',{body_hash:'sensitive'});
    await assert.rejects(guard.confirmWrite('fact'),error=>error.code==='write_fence_lost');
    return {status:'unknown'};
  });
  const before=f.guard();
  const status=await getWriteStatus(env,'owner');
  assert.equal(status.request_id,'parent');
  assert.equal(status.checkpoint_request_id,'child');
  assert.equal(status.checkpoint_tool,'correct_finance_record');
  assert.ok(!JSON.stringify(status).includes('sensitive'));
  assert.equal((await getWriteStatus(env,'owner','other')).status,'not_found');
  assert.equal((await getWriteStatus(env,'other','parent')).status,'not_found');
  const release=await releaseVerifiedGuard(env,'owner','parent',{status:'succeeded',verified:true,commit_confirmed:true,request_id:'parent'});
  assert.equal(release.released,false);
  assert.deepEqual(f.guard(),before);
});

test('a live blocker past the wait budget reports the original metadata and definite not-started', async t => {
  const f=fixture(t), env=f.environment(), entered=deferred(), finish=deferred();
  let elapsed=0;
  t.mock.method(performance,'now',()=>elapsed);
  const first=guardedCall(env,'owner','manage_finance_account',{request_id:'long-original'},async guard=>{
    await guard.checkpoint('validation');
    entered.resolve();await finish.promise;
    return {status:'completed'};
  });
  await entered.promise;
  const second=guardedCall(env,'owner','import_finance_records',{request_id:'next'},async ()=>assert.fail('must not start'));
  try {
    await new Promise(resolve=>setImmediate(resolve));
    elapsed=10_001;
    const result=await second;
    assert.equal(result.status,'busy');
    assert.equal(result.state,'not_started');
    assert.equal(result.wait_ms,10_000);
    assert.equal(result.blocker.request_id,'long-original');
    assert.equal(result.blocker.tool,'manage_finance_account');
    assert.equal(result.blocker.phase,'validation');
  } finally {
    finish.resolve();await first;
  }
});
