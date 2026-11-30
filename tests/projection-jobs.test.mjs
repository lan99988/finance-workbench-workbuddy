import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {enqueueProjection, runProjection, projectionStatus} from '../src/projection-jobs.mjs';

function database(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(readFileSync(new URL('../drizzle/0001_projection_jobs.sql',import.meta.url),'utf8').replaceAll('--> statement-breakpoint',''));
  return {db,DB:{prepare(sql){return {bind(...params){return {
    async run(){return {meta:{changes:Number(db.prepare(sql).run(...params).changes)}}},
    async first(){return db.prepare(sql).get(...params) ?? null}
  }}}}}};
}

test('projection failures stay in their own lane and preserve task status', async t => {
  const env = database(t);
  await enqueueProjection(env,'owner','display','first');
  await enqueueProjection(env,'owner','display','second');
  assert.equal((await runProjection(env,'owner','display','first', async guard => {
    assert.equal(await guard.beforeWrite('flows:batch_create'),true);
    return {status:'unknown'};
  })).status,'unknown');
  assert.equal((await projectionStatus(env,'owner','display','second')).status,'queued');
  assert.equal((await runProjection(env,'owner','display','second',async () => assert.fail('overlap'))).status,'queued');
  await enqueueProjection(env,'owner','life','third');
  assert.equal((await runProjection(env,'owner','life','third',async () => ({status:'completed'}))).status,'completed');
  assert.equal((await projectionStatus(env,'other','display','first')).status,'not_found');
});

test('queued projection runs once when more than one Worker tries to claim it', async t => {
  const env = database(t);
  await enqueueProjection(env,'owner','display','first');
  let entered, finish;
  const ready = new Promise(r => entered = r), end = new Promise(r => finish = r);
  const pending = runProjection(env,'owner','display','first',async guard => {
    assert.equal(await guard.beforeWrite('update'), true);
    entered();
    await end;
    return {status:'completed'};
  });
  await ready;
  try {
    assert.equal((await runProjection(env,'owner','display','first',async () => assert.fail('duplicate call'))).status, 'running');
  } finally {
    finish();
    assert.equal((await pending).status,'completed');
  }
});

test('same-id display recovery reconciles expired work without allowing another request to bypass it', async t => {
  const env = database(t);
  await enqueueProjection(env,'owner','display','interrupted');
  await enqueueProjection(env,'owner','display','another');
  env.db.prepare("UPDATE finance_projection_jobs SET status='running',phase='activities:batch_create',updated_at=?,lease_until=? WHERE request_id='interrupted'")
    .run(Date.now()-120_000,Date.now()-60_000);
  const unexpected = async () => assert.fail('blocked request reached the provider');
  assert.equal((await runProjection(env,'owner','display','another',unexpected,{resumeDisplay:true})).status,'queued');
  assert.equal((await runProjection(env,'owner','display','interrupted',unexpected)).status,'unknown');
  const recovered = await runProjection(env,'owner','display','interrupted',async ({beforeWrite})=>{
    assert.equal(await beforeWrite('activities:batch_update'),true);
    return {status:'completed'};
  },{resumeDisplay:true});
  assert.equal(recovered.status,'completed');
  assert.equal((await runProjection(env,'owner','display','another',async()=>({status:'completed'}))).status,'completed');
});
