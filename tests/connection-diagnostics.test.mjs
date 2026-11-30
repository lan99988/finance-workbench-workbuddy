import test from 'node:test';
import assert from 'node:assert/strict';
import * as auth from '../src/auth.mjs';

const owner='owner';
function environment(first=async()=>null){return {OWNER_ID:owner,TOKEN_ENCRYPTION_KEY:btoa('a'.repeat(32)),FEISHU_CLIENT_ID:'test-app',FEISHU_CLIENT_SECRET:'synthetic-private-secret',DB:{prepare(){return {bind(){return {first,run(){throw Error('diagnostics must not write')}}}}}}};}

test('connection diagnostics check encryption, storage, and provider without user authorization or writes',async t=>{
  let calls=0;
  t.mock.method(globalThis,'fetch',async(url,init)=>{calls++;const payload=JSON.parse(init.body);assert.equal(payload.code,'finance-connection-diagnostic-invalid-code');return new Response(JSON.stringify({code:20003,error:'invalid_grant'}),{status:400});});
  const r=await auth.diagnoseFeishuConnection(environment(),owner);
  assert.deepEqual({encryption:r.encryption,storage:r.storage,token_endpoint:r.token_endpoint,connection:r.connection},{encryption:'ok',storage:'ok',token_endpoint:'ok',connection:'not_authorized'});
  assert.equal(calls,1);assert.ok(!JSON.stringify(r).includes('synthetic-private-secret'));
});
test('invalid encryption configuration is detected before calling the provider',async t=>{
  t.mock.method(globalThis,'fetch',()=>{throw Error('must not fetch')});
  const r=await auth.diagnoseFeishuConnection({...environment(),TOKEN_ENCRYPTION_KEY:'invalid'},owner);
  assert.equal(r.encryption,'failed');assert.equal(r.stage,'credential_encrypt');
});
test('database failure is isolated from token transport and does not expose error text',async()=>{
  const r=await auth.diagnoseFeishuConnection(environment(async()=>{throw Error('secret-sql-message')}),owner);
  assert.equal(r.storage,'failed');assert.equal(r.stage,'credential_storage');assert.ok(!JSON.stringify(r).includes('secret-sql-message'));
});
test('provider transport failure is distinguishable without leaking exception text',async t=>{
  t.mock.method(globalThis,'fetch',async()=>{throw new TypeError('sensitive-provider-message')});
  const r=await auth.diagnoseFeishuConnection(environment(),owner);
  assert.equal(r.token_endpoint,'failed');assert.equal(r.code,'token_transport_failed');assert.ok(!JSON.stringify(r).includes('sensitive-provider-message'));
});
test('diagnostics cannot probe with a mismatching caller',async()=>{
  await assert.rejects(auth.diagnoseFeishuConnection(environment(),'another-user'),e=>e.code==='finance_owner_required');
});
test('token exchange works with Workers redirect modes while refusing redirects',async t=>{
  t.mock.method(globalThis,'fetch',async(url,init)=>{
    if(init.redirect==='error')throw new TypeError('Unsupported redirect mode: error');
    assert.equal(init.redirect,'manual');
    return new Response(JSON.stringify({code:20003,error:'invalid_grant'}),{status:400});
  });
  assert.equal((await auth.diagnoseFeishuConnection(environment(),owner)).token_endpoint,'ok');
});
