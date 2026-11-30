import test from 'node:test';
import assert from 'node:assert/strict';
import worker,{tools} from '../src/worker.mjs';
import {validateAgentUploads} from '../src/agent.mjs';
const token='synthetic-agent-key-with-minimum-32-characters';
const sha=async s=>Buffer.from(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(s))).toString('hex');
async function env(){return {OWNER_ID:'owner',FINANCE_AGENT_CLIENTS_JSON:JSON.stringify({workbuddy:{enabled:true,owner_id:'owner',token_sha256:await sha(token)}})};}
function req(body={},headers={}){return new Request('https://private.test/mcp',{method:'POST',headers:{'X-Finance-Client-Id':'workbuddy',Authorization:`Bearer ${token}`,...headers},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list',...body})});}
test('authenticated agent lists current tools without forged user header',async()=>{const r=await worker.fetch(req(),await env());assert.equal(r.status,200);assert.equal((await r.json()).result.tools.length,tools.length);});
test('non-owner Site identity wins over valid client credentials',async()=>{const r=await worker.fetch(req({}, {'oai-authenticated-user-id':'stranger'}),await env());assert.equal(r.status,403);});
test('dedicated agent MCP route requires valid client and lists same tools',async()=>{
 const original=req();const r=await worker.fetch(new Request('https://private.test/agent/mcp',original),await env());
 assert.equal(r.status,200);assert.equal((await r.json()).result.tools.length,tools.length);
 const denied=await worker.fetch(new Request('https://private.test/agent/mcp',{method:'POST',body:'{}'}),await env());assert.equal(denied.status,401);
});
test('revoked agent cannot fall back to owner route',async()=>{const e=await env();e.FINANCE_AGENT_CLIENTS_JSON='{}';assert.equal((await worker.fetch(req({}, {'oai-authenticated-user-id':'owner'}),e)).status,401);});
test('agent cannot access connection route',async()=>{const r=await worker.fetch(new Request('https://private.test/connect',{headers:{'X-Finance-Client-Id':'workbuddy',Authorization:`Bearer ${token}`}}),await env());assert.equal(r.status,403);});
test('all agent tool schemas permit only declared arguments',async()=>{
 const samples={get_finance_status:{},get_finance_write_status:{},resume_finance_write:{request_id:'original-chatgpt-batch'},get_finance_overview:{},get_finance_dashboard:{},get_finance_import_status:{request_id:'r'},sync_finance_dashboard:{request_id:'workbuddy-sync0001'},manage_finance_member:{request_id:'workbuddy-member01',member_id:'owner',display_name:'蓝'},resolve_finance_review:{request_id:'workbuddy-review01',review_id:'r',resolution:'核实',action:'dismiss'},manage_finance_account:{request_id:'workbuddy-account1',account:{}},set_finance_shares:{request_id:'workbuddy-shares01',account_id:'a',effective_from:'2026-11-15',members:[]},import_finance_records:{request_id:'workbuddy-import01',records:[]},reconcile_finance_period:{request_id:'workbuddy-recon001',account_id:'a',start:'2026-11-01',end:'2026-11-15'},correct_finance_record:{request_id:'workbuddy-correct1',table:'flows',record_key:'f',reason:'核实',accept_manual_edit:true}};
 Object.assign(samples,{manage_finance_life:{request_id:'workbuddy-life0001',module:'items',data:{}},get_finance_life:{module:'items'},get_finance_analysis:{start:'2026-11-01',end:'2026-11-17'},sync_finance_life:{request_id:'workbuddy-sync-life001'},get_finance_life_request:{request_id:'workbuddy-life0001'},get_finance_source_images:{module:'items',record_id:'rec123'}});
 for(const tool of tools)if(!Object.hasOwn(samples,tool.name)){
  const example={string:'test-value',integer:1,boolean:true,object:{},array:[]};
  samples[tool.name]=Object.fromEntries(tool.inputSchema.required.map(k=>[k,k==='request_id'?'workbuddy-upgrade01':example[tool.inputSchema.properties[k].type]]));
 }
 assert.deepEqual(tools.map(t=>t.name).sort(),Object.keys(samples).sort());for(const t of tools){await validateAgentUploads({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:t.name,arguments:samples[t.name]}});}
 await assert.rejects(validateAgentUploads({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'get_finance_dashboard',arguments:{source_agent:'forged'}}}));
});
test('uploads verify bytes and remove base64 before service; bad hash rejected',async()=>{
 const bytes=Buffer.from([137,80,78,71,13,10,26,10]);
 const binaryHash=Buffer.from(await crypto.subtle.digest('SHA-256',bytes)).toString('hex'),file_id=`local-${binaryHash}`;
 const descriptor={source:'agent_upload',file_id,file_name:`${file_id}.png`,mime_type:'image/png'};
 const msg={jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'import_finance_records',arguments:{request_id:'workbuddy-upload001',records:[],files:[descriptor]},agent_uploads:[{...descriptor,sha256:binaryHash,size_bytes:bytes.length,data_base64:bytes.toString('base64')}]}};
 const out=await validateAgentUploads(msg);assert.equal(out.requestScopedUploads.size,1);assert.equal(JSON.stringify(out.message).includes('data_base64'),false);assert.equal(out.message.params.arguments.files[0].sha256,binaryHash);
 msg.params.agent_uploads[0].data_base64=Buffer.from([137,80,78,71,13,10,26,11]).toString('base64');await assert.rejects(validateAgentUploads(msg));
});
test('agent bank PDF and EML files stay on the statement-preview upload route',async()=>{
 for(const [extension,mime_type,content] of [
  ['pdf','application/pdf','%PDF-1.4\n%%EOF'],
  ['eml','message/rfc822','From: test@example.com\r\nSubject: statement\r\n\r\nTest mail'],
 ]){
  const bytes=Buffer.from(content),sha256=await sha(content),file_id=`local-${sha256}`;
  const descriptor={source:'agent_upload',file_id,file_name:`${file_id}.${extension}`,mime_type};
  const params={name:'preview_finance_source_import',arguments:{
   request_id:'workbuddy-bank-file',files:[descriptor],documents:[{platform:'bank',kind:'statement'}],
  },agent_uploads:[{...descriptor,sha256,size_bytes:bytes.length,data_base64:bytes.toString('base64')}]};
  const message={jsonrpc:'2.0',id:1,method:'tools/call',params};
  const result=await validateAgentUploads(message);
  assert.equal(result.requestScopedUploads.get(file_id).blob.type,mime_type);
  const wrong={...params,name:'import_finance_records',arguments:{
   request_id:'workbuddy-wrong-file',files:[descriptor],records:[],
  }};
  await assert.rejects(validateAgentUploads({...message,params:wrong}),{code:'invalid_upload_references'});
 }
});
test('homepage uses one ledger link without exposing dashboard identifiers or JSON',async()=>{const html=await(await worker.fetch(new Request('https://private.test/'),{})).text();assert.match(html,/<a id="ledger"[^>]+ hidden>/);assert.doesNotMatch(html,/blk[A-Za-z0-9]{12,}|href="\/api\//);});
