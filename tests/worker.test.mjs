import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/worker.mjs';
test('mutation promise is registered with waitUntil before await and survives request abort',async()=>{
 let unblock,registered;const gate=new Promise(r=>unblock=r),ready=new Promise(r=>registered=r),background=[];
 const DB={prepare:sql=>({bind:()=>({run:async()=>{if(sql.startsWith('INSERT'))await gate;return {meta:{changes:1}};}})})};
 const controller=new AbortController();
 const request=new Request('https://example.test/mcp',{method:'POST',signal:controller.signal,headers:{'content-type':'application/json','oai-authenticated-user-id':'owner'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'manage_finance_account',arguments:{request_id:'abort-test',account:{}}}})});
 const response=worker.fetch(request,{OWNER_ID:'owner',DB},{waitUntil:p=>{background.push(p);registered();}});
 await ready;assert.equal(background.length,1);controller.abort();unblock();await background[0];assert.equal((await response).status,200);
});
test('private API refuses missing identity',async()=>{const r=await worker.fetch(new Request('https://example.test/api/status'),{});assert.equal(r.status,401)});
test('MCP lists file input descriptor',async()=>{const r=await worker.fetch(new Request('https://example.test/mcp',{method:'POST',headers:{'content-type':'application/json','oai-authenticated-user-id':'test'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list'})}),{});const j=await r.json();const t=j.result.tools.find(t=>t.name==='import_finance_records');assert.deepEqual(t._meta['openai/fileParams'],['files']);assert.deepEqual(t.inputSchema.properties.files.items.required,['download_url','file_id']);});
test('status is honest when Feishu is not configured',async()=>{const r=await worker.fetch(new Request('https://example.test/api/status',{headers:{'oai-authenticated-user-id':'test'}}),{});assert.equal((await r.json()).status,'setup_required')});
test('configured credentials cannot grant a caller authority without owner binding',async()=>{const r=await worker.fetch(new Request('https://example.test/mcp',{method:'POST',headers:{'content-type':'application/json','oai-authenticated-user-id':'another-user'},body:JSON.stringify({jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'manage_finance_account',arguments:{request_id:'x',account:{id:'a'}}}})}),{FEISHU_ACCESS_TOKEN:'synthetic',FEISHU_APP_TOKEN:'app'});const j=await r.json();assert.equal(j.result.isError,true);assert.equal(JSON.parse(j.result.content[0].text).status,'setup_required')});
