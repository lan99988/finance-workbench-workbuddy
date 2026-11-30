import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {cloudConfig} from '../src/cloud-config.mjs';
import {mkdtemp,writeFile,mkdir,symlink,rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {validateConfig,prepareUploads,createClient,handleMessage} from '../src/adapter.mjs';
const cfg={version:1,endpoint:'https://finance.example.chatgpt.site/agent/mcp',clientId:'workbuddy',clientToken:'a'.repeat(48),sitesToken:'b'.repeat(48),allowedRoots:[os.tmpdir()]};
test('rejects arbitrary destinations and identity headers',()=>{
 assert.equal(validateConfig(cfg).clientId,'workbuddy');
 for(const patch of [{endpoint:'https://evil.test/agent/mcp'},{endpoint:'https://finance.example.chatgpt.site/mcp'},{headers:{'oai-authenticated-user-id':'owner'}},{clientToken:'short'},{allowedRoots:['relative']}]) assert.throws(()=>validateConfig({...cfg,...patch}));
});
test('validates local paths, magic, deduplication and hashes',async()=>{
 const dir=await mkdtemp(path.join(os.tmpdir(),'finance-wb-test-'));
 try{
 const good=path.join(dir,'image.png');await writeFile(good,Buffer.from('89504e470d0a1a0a00000000','hex'));
 const config={...cfg,allowedRoots:[dir]};
 const result=await prepareUploads([good,good],config);assert.equal(result.uploads.length,1);assert.match(result.files[0].file_id,/^local-[a-f0-9]{64}$/);
 await assert.rejects(prepareUploads(['https://evil.test/a.png'],config));
 await assert.rejects(prepareUploads([path.join(dir,'..','outside.png')],config));
 const fake=path.join(dir,'fake.png');await writeFile(fake,'not an image');await assert.rejects(prepareUploads([fake],config));
 await assert.rejects(prepareUploads([dir],config));
 await assert.rejects(prepareUploads([good],config,{maxTotal:2}));
 }finally{await rm(dir,{recursive:true,force:true});}
});
test('remote authentication is explicit, redirection blocked, never retries',async()=>{
 let calls=0;const client=createClient(cfg,async(url,options)=>{calls++;assert.equal(url,cfg.endpoint);assert.equal(new URL(url).pathname,'/agent/mcp');assert.equal(options.redirect,'manual');assert.equal(options.headers.Authorization,'Bearer '+cfg.clientToken);assert.equal(options.headers['OAI-Sites-Authorization'],'Bearer '+cfg.sitesToken);assert.equal(options.headers['oai-authenticated-user-id'],undefined);return new Response('secret server body',{status:401});});
 await assert.rejects(client({jsonrpc:'2.0',id:1,method:'tools/list'}),e=>!e.message.includes('secret')&&e.code==='cloud_auth_required');assert.equal(calls,1);
});
test('client timeout is 180 seconds and a timeout never retries',async()=>{
 let timeoutMs,calls=0;
 const client=createClient(cfg,async(_url,options)=>{calls++;assert.ok(options.signal instanceof AbortSignal);throw new Error('timeout');},{timeoutSignal:ms=>{timeoutMs=ms;return new AbortController().signal;}});
 await assert.rejects(client({jsonrpc:'2.0',id:9,method:'tools/list'}),e=>e.code==='transport_unknown');
 assert.equal(timeoutMs,180000);assert.equal(calls,1);
});
test('local MCP initialize, safe errors, notification and request validation',async()=>{
 let calls=0;const remote=async msg=>{calls++;return {jsonrpc:'2.0',id:msg.id,result:{tools:[{name:'import_finance_records',inputSchema:{properties:{files:{}}},_meta:{'openai/fileParams':['files']}}]}};};
 const init=await handleMessage({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-03-26'}},cfg,remote);assert.equal(init.result.serverInfo.name,'finance-workbuddy');assert.equal(calls,0);
 assert.equal(await handleMessage({jsonrpc:'2.0',method:'notifications/initialized'},cfg,remote),null);
 const list=await handleMessage({jsonrpc:'2.0',id:2,method:'tools/list'},cfg,remote);assert.equal(list.result.tools[0].inputSchema.properties.files.items.type,'string');assert.equal(list.result.tools[0]._meta,undefined);
 const invalid=await handleMessage({jsonrpc:'2.0',id:3,method:'tools/call',params:{name:'import_finance_records',arguments:{records:[]}}},cfg,remote);assert.equal(invalid.result.isError,true);
});

test('statement preview advertises absolute local paths and keeps documents required', async () => {
 const name = 'preview_finance_source_import';
 const documents = {type:'array',items:{type:'object'}};
 const required = ['request_id','files','documents'];
 const remote = async msg => ({
  jsonrpc:'2.0', id:msg.id,
  result:{tools:[{
   name, inputSchema:{properties:{files:{type:'array',items:{type:'object'}},documents},required},
   _meta:{'openai/fileParams':['files']}
  }]}
 });
 const response = await handleMessage({jsonrpc:'2.0',id:10,method:'tools/list'},cfg,remote);
 const [tool] = response.result.tools;
 const {files} = tool.inputSchema.properties;
 assert.equal(files.type,'array');
 assert.deepEqual(files.items,{type:'string'});
 assert.equal(files.minItems,1);
 assert.equal(files.maxItems,20);
 assert.match(files.description,/绝对路径/);
 assert.match(files.description,/CSV.*XLSX/);
 assert.equal(tool._meta,undefined);
 assert.deepEqual(tool.inputSchema.properties.documents,documents);
 assert.deepEqual(tool.inputSchema.required,required);
});

const previewName = 'preview_finance_source_import';
const previewArgs = (files, documents) => ({request_id:'workbuddy-previewbatch01',files,documents});
const toolCall = (name, args) => ({jsonrpc:'2.0',id:11,method:'tools/call',params:{name,arguments:args}});
const captureRemote = requests => async message => {
 requests.push(message);
 return {jsonrpc:'2.0',id:message.id,result:{content:[]}};
};
const errorCode = response => {
 assert.equal(response.result.isError,true);
 return JSON.parse(response.result.content[0].text).code;
};

test('statement preview keeps files in document order and sends hash-only request-scoped uploads', async t => {
 const dir = await mkdtemp(path.join(os.tmpdir(),'finance-wb-preview-'));
 t.after(() => rm(dir,{recursive:true,force:true}));
 const fixtures = [
  ['z-sensitive.XLSX','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet','.xlsx',Buffer.from('504b03040001','hex')],
  ['a-sensitive.jpeg','image/jpeg','.jpg',Buffer.from('ffd8ff01','hex')],
  ['m-sensitive.CSV','text/csv','.csv',Buffer.from('\uFEFF日期,金额\r\n2026-11-18,12.00\r\n')]
 ];
 const paths = fixtures.map(([name]) => path.join(dir,name));
 await Promise.all(fixtures.map(([, , , bytes],index) => writeFile(paths[index],bytes)));
 const documents = [
  {platform:'alipay',source_account:'A',kind:'statement'},
  {platform:'other',source_account:'B',kind:'order',rows:[{amount:'12.00'}]},
  {platform:'wechat',source_account:'C',kind:'statement'}
 ];
 const requests = [];
 const input = toolCall(previewName,previewArgs(paths,documents));
 const response = await handleMessage(input,{...cfg,allowedRoots:[dir]},captureRemote(requests));
 assert.equal(response.result.isError,undefined);
 assert.equal(requests.length,1);
 const {arguments:args,agent_uploads:uploads} = requests[0].params;
 assert.deepEqual(args.documents,documents);
 assert.deepEqual(input.params.arguments.files,paths);
 assert.ok(Array.isArray(uploads));
 assert.equal(uploads.length,fixtures.length);
 const expected = fixtures.map(([,mime,ext,bytes]) => {
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const id = 'local-'+sha256;
  const descriptor = {source:'agent_upload',file_id:id,file_name:id+ext,mime_type:mime};
  return {descriptor,upload:{...descriptor,sha256,size_bytes:bytes.length,data_base64:bytes.toString('base64')}};
 });
 assert.deepEqual(args.files,expected.map(item => item.descriptor));
 assert.deepEqual(uploads,expected.map(item => item.upload));
 assert.doesNotMatch(JSON.stringify(requests[0]),/sensitive/);
});

test('statement preview explicitly rejects duplicate descriptors even with different metadata', async t => {
 const dir = await mkdtemp(path.join(os.tmpdir(),'finance-wb-duplicates-'));
 t.after(() => rm(dir,{recursive:true,force:true}));
 const first = path.join(dir,'first.png');
 const second = path.join(dir,'copy.png');
 const bytes = Buffer.from('89504e470d0a1a0a01','hex');
 await Promise.all([writeFile(first,bytes),writeFile(second,bytes)]);
 const requests = [];
 const documents = [{source_account:'first'},{source_account:'second'}];
 for (const paths of [[first,second],[first,first]]) {
  const response = await handleMessage(toolCall(previewName,previewArgs(paths,documents)),
   {...cfg,allowedRoots:[dir]},captureRemote(requests));
  assert.equal(errorCode(response),'duplicate_upload_descriptor');
 }
 assert.deepEqual(requests,[]);
});

test('statement preview requires one metadata entry per file and a nonempty batch', async () => {
 const requests = [];
 const samples = [
  {documents:[{}]},
  ...[[[],[]],[['unreadable.png'],[]],[['unreadable.png'],null],['unreadable.png',[{}]]]
   .map(([files,documents]) => ({files,documents}))
 ];
 for (const args of samples) {
  const response = await handleMessage(toolCall(previewName,{request_id:'workbuddy-previewbatch01',...args}),
   cfg,captureRemote(requests));
  assert.equal(errorCode(response),'invalid_preview_documents');
 }
 assert.deepEqual(requests,[]);
});

test('statement preview checks CSV for NUL and XLSX for the expected ZIP header', async t => {
 const dir = await mkdtemp(path.join(os.tmpdir(),'finance-wb-invalid-preview-'));
 t.after(() => rm(dir,{recursive:true,force:true}));
 const samples = [
  ['nul.csv',Buffer.from('a,\0b'),'unsupported_statement_file'],
  ['wrong.xlsx',Buffer.from('PKxx'),'unsupported_statement_file'],
  ['image.xlsx',Buffer.from('89504e470d0a1a0a01','hex'),'unsupported_statement_file'],
  ['image.csv',Buffer.from('ffd8ff01','hex'),'unsupported_statement_file'],
  ['empty.csv',Buffer.alloc(0),'invalid_file_size'],
  ['plain.txt',Buffer.from('a,b'),'unsupported_statement_file'],
  ['archive.zip',Buffer.from('504b03040001','hex'),'unsupported_statement_file']
 ];
 const requests = [];
 for (const [name,bytes,code] of samples) {
  const file = path.join(dir,name);
  await writeFile(file,bytes);
  const response = await handleMessage(toolCall(previewName,previewArgs([file],[{}])),
   {...cfg,allowedRoots:[dir]},captureRemote(requests));
  assert.equal(errorCode(response),code,name);
 }
 assert.deepEqual(requests,[]);
});

test('existing upload tools still accept images only', async t => {
 const dir = await mkdtemp(path.join(os.tmpdir(),'finance-wb-image-only-'));
 t.after(() => rm(dir,{recursive:true,force:true}));
 const csv = path.join(dir,'data.csv');
 const xlsx = path.join(dir,'data.xlsx');
 await Promise.all([writeFile(csv,'a,b'),writeFile(xlsx,Buffer.from('504b03040001','hex'))]);
 const requests = [];
 for (const name of ['import_finance_records','manage_finance_life']) {
  for (const file of [csv,xlsx]) {
   const response = await handleMessage(toolCall(name,{request_id:'workbuddy-testbatch01',files:[file]}),
    {...cfg,allowedRoots:[dir]},captureRemote(requests));
   assert.equal(errorCode(response),'unsupported_image');
  }
 }
 assert.deepEqual(requests,[]);
});

test('statement preview preserves distinct metadata for the same bytes in separate requests', async t => {
 const dir = await mkdtemp(path.join(os.tmpdir(),'finance-wb-separate-previews-'));
 t.after(() => rm(dir,{recursive:true,force:true}));
 const file = path.join(dir,'report.csv');
 await writeFile(file,'a,b');
 const requests = [];
 for (const source_account of ['first','second']) {
  const args = {...previewArgs([file],[{source_account}]),request_id:'workbuddy-preview-'+source_account};
  const response = await handleMessage(toolCall(previewName,args),
   {...cfg,allowedRoots:[dir]},captureRemote(requests));
  assert.equal(response.result.isError,undefined);
 }
 const [first,second] = requests.map(request => request.params);
 assert.ok(Array.isArray(first.agent_uploads));
 assert.ok(Array.isArray(second.agent_uploads));
 assert.equal(first.arguments.files[0].file_id,second.arguments.files[0].file_id);
 assert.deepEqual(first.arguments.documents,[{source_account:'first'}]);
 assert.deepEqual(second.arguments.documents,[{source_account:'second'}]);
});

test('statement preview rejects Windows drive-relative rooted paths', {skip:process.platform!=='win32'}, async t => {
 const dir = await mkdtemp(path.join(os.tmpdir(),'finance-wb-preview-path-'));
 t.after(() => rm(dir,{recursive:true,force:true}));
 const file = path.join(dir,'report.png');
 await writeFile(file,Buffer.from('89504e470d0a1a0a01','hex'));
 const requests = [];
 const response = await handleMessage(toolCall(previewName,previewArgs([file.slice(2)],[{}])),
  {...cfg,allowedRoots:[dir]},captureRemote(requests));
 assert.equal(errorCode(response),'unsafe_local_path');
 assert.deepEqual(requests,[]);
});

test('cloud configuration starts stdio without DPAPI and keeps credentials out of output',()=>{
 const env={...process.env,
  FINANCE_WORKBUDDY_ENDPOINT:cfg.endpoint,
  FINANCE_WORKBUDDY_CLIENT_TOKEN:cfg.clientToken,
  FINANCE_WORKBUDDY_SITES_TOKEN:cfg.sitesToken,
  FINANCE_WORKBUDDY_ALLOWED_ROOTS:JSON.stringify(cfg.allowedRoots),
 };
 assert.deepEqual(cloudConfig(env),cfg);
 for(const endpoint of ['http://finance.example.chatgpt.site/agent/mcp','https://finance.example.chatgpt.site/agent/mcp?foo',
   'https://finance.example.chatgpt.site.untrusted.test/agent/mcp','https://owner@finance.example.chatgpt.site/agent/mcp']){
  assert.throws(()=>cloudConfig({...env,FINANCE_WORKBUDDY_ENDPOINT:endpoint}));
 }
 const server=fileURLToPath(new URL('../src/server.mjs',import.meta.url));
 const request=JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize'});
 const child=spawnSync(process.execPath,[server],{env,input:request+'\n',encoding:'utf8',windowsHide:true,timeout:5000});
 assert.equal(child.status,0,child.stderr);
 assert.equal(JSON.parse(child.stdout).result.serverInfo.name,'finance-workbuddy');
 assert.ok(!child.stdout.includes(cfg.clientToken));
});

test('WorkBuddy passes PDF and EML source originals with matching hashes',async t=>{
 const directory=await mkdtemp(path.join(os.tmpdir(),'finance-cloud-bank-'));
 t.after(()=>rm(directory,{recursive:true,force:true}));
 const pdf=path.join(directory,'sample.pdf'), eml=path.join(directory,'sample.eml');
 await writeFile(pdf,'%PDF-1.4\nsynthetic receipt fixture');
 await writeFile(eml,'From: sample@example.test\r\n\r\nSynthetic bank test');
 const inputs=await prepareUploads([pdf,eml],{...cfg,allowedRoots:[directory]},{statement:true});
 assert.deepEqual(inputs.files.map(a=>a.mime_type),['application/pdf','message/rfc822']);
 for(const file of inputs.uploads)assert.equal(createHash('sha256').update(Buffer.from(file.data_base64,'base64')).digest('hex'),file.sha256);
 await writeFile(pdf,'a file with a misleading suffix');
 await assert.rejects(prepareUploads([pdf],{...cfg,allowedRoots:[directory]},{statement:true}),e=>e.code==='unsupported_statement_file');
});
