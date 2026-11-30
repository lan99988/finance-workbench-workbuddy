import path from 'node:path';
import {open,realpath,lstat} from 'node:fs/promises';
import {createHash} from 'node:crypto';
const endpointPattern=/^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)*\.chatgpt\.site\/agent\/mcp$/i;
const allowedKeys=new Set(['version','endpoint','clientId','clientToken','sitesToken','allowedRoots']);
const statementPreviewTool='preview_finance_source_import';
const uploadTools=new Set(['import_finance_records','manage_finance_life',statementPreviewTool]);
const previewInputErrors=new Map([
 ['invalid_preview_documents','请提供至少一个文件，并为每个文件按顺序填写一项 documents。'],
 ['duplicate_upload_descriptor','同一预览不能包含内容相同的文件。若确需为相同文件指定不同来源，请使用不同的请求编号分别预览。'],
 ['unsupported_statement_file','请提供银行 PDF、交行信用卡 EML、微信／支付宝 CSV 或 XLSX，或者原始交易截图。']
]);
function fail(code){throw Object.assign(new Error(code),{code});}
export function validateConfig(c){
 if(!c||Object.keys(c).some(k=>!allowedKeys.has(k))||c.version!==1||typeof c.endpoint!=='string'||!endpointPattern.test(c.endpoint)||c.clientId!=='workbuddy')fail('invalid_config');
 for(const k of ['clientToken','sitesToken'])if(typeof c[k]!=='string'||c[k].length<32||/[\r\n]/.test(c[k]))fail('invalid_config');
 if(!Array.isArray(c.allowedRoots)||!c.allowedRoots.length||c.allowedRoots.some(p=>typeof p!=='string'||!path.isAbsolute(p)))fail('invalid_roots');
 return c;
}
const inside=(root,file)=>{const rel=path.relative(root,file);return rel!==''&&!rel.startsWith('..'+path.sep)&&rel!=='..'&&!path.isAbsolute(rel);};
const isNetwork=p=>/^[/\\]{2}/.test(p)||/^[a-z]+:\/\//i.test(p);
function uploadType(bytes,input,statement){
 const hex=bytes.subarray(0,12).toString('hex');
 let imageType;
 if(hex.startsWith('89504e470d0a1a0a'))imageType=['image/png','.png'];
 else if(hex.startsWith('ffd8ff'))imageType=['image/jpeg','.jpg'];
 else if(hex.startsWith('52494646')&&hex.slice(16)==='57454250')imageType=['image/webp','.webp'];

 if(!statement){
  if(!imageType)fail('unsupported_image');
  return imageType;
 }
 const ext=path.extname(input).toLowerCase();
 if(ext==='.csv'){
  if(!imageType&&!bytes.includes(0))return ['text/csv',ext];
 }else if(ext==='.xlsx'){
  if(hex.startsWith('504b0304'))return ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',ext];
 }else if(ext==='.pdf'&&bytes.subarray(0,1024).toString('latin1').includes('%PDF-')){
  return ['application/pdf',ext];
 }else if(ext==='.eml'&&/^(?:from|to|subject|content-type|date|received|mime-version):/i.test(bytes.subarray(0,1024).toString('latin1'))){
  return ['message/rfc822',ext];
 }else if(!['.pdf','.eml'].includes(ext)&&imageType){
  return imageType;
 }
 fail('unsupported_statement_file');
}
export async function prepareUploads(paths,c,{maxTotal=16*1024*1024,maxFile=12*1024*1024,statement=false}={}){
 if(!Array.isArray(paths)||paths.length>20)fail('invalid_files');
 const roots=await Promise.all(c.allowedRoots.map(p=>realpath(p)));const uploads=[],files=[];let total=0;const seen=new Set();
 for(const input of paths){
 if(typeof input!=='string'||!path.isAbsolute(input)||isNetwork(input)||input.includes('\0')||(/^[A-Za-z]:/.test(input)&&input.slice(2).includes(':')))fail('unsafe_local_path');
 if(statement&&path.sep==='\\'&&!/^[A-Za-z]:[\\/]/.test(input))fail('unsafe_local_path');
 let resolved;try{resolved=await realpath(input);}catch{fail('local_file_unavailable');}
 if(!roots.some(r=>inside(r,resolved))||(await lstat(input)).isSymbolicLink())fail('outside_allowed_roots');
 const file=await open(resolved,'r');let bytes;
 try{const stat=await file.stat();if(!stat.isFile()||stat.size>maxFile)fail('invalid_file_size');bytes=await file.readFile();if(bytes.length>maxFile)fail('invalid_file_size');}finally{await file.close();}
 if(statement&&bytes.length===0)fail('invalid_file_size');
 const [mime,ext]=uploadType(bytes,input,statement);
 const sha256=createHash('sha256').update(bytes).digest('hex');
 if(seen.has(sha256)){
  // The server keys uploads by content hash, and preview documents are positional.
  if(statement)fail('duplicate_upload_descriptor');
  continue;
 }
 seen.add(sha256);
 total+=bytes.length;if(total>maxTotal)fail('upload_total_exceeded');
 const file_id='local-'+sha256;const descriptor={source:'agent_upload',file_id,file_name:file_id+ext,mime_type:mime};
 files.push(descriptor);uploads.push({...descriptor,sha256,size_bytes:bytes.length,data_base64:bytes.toString('base64')});
 }
 return {files,uploads};
}
export function createClient(config,fetchImpl=fetch,{timeoutSignal=ms=>AbortSignal.timeout(ms)}={}){
 validateConfig(config);
 return async msg=>{
 let res;try{res=await fetchImpl(config.endpoint,{method:'POST',redirect:'manual',signal:timeoutSignal(180000),headers:{'Content-Type':'application/json',Accept:'application/json','Authorization':'Bearer '+config.clientToken,'OAI-Sites-Authorization':'Bearer '+config.sitesToken,'X-Finance-Client-Id':config.clientId},body:JSON.stringify(msg)});}catch{fail('transport_unknown');}
 if(res.status===401||res.status===403)fail('cloud_auth_required');
 if(res.status>=300&&res.status<400)fail('redirect_rejected');
 if(!res.ok)fail('remote_unknown');
 if(!res.headers.get('content-type')?.includes('application/json'))fail('invalid_remote_response');
 let result;try{const data=await res.text();if(data.length>4*1024*1024)fail('invalid_remote_response');result=JSON.parse(data);}catch{fail('invalid_remote_response');}
 if(result.jsonrpc!=='2.0'||result.id!==msg.id||(!result.result&&!result.error))fail('invalid_remote_response');
 return result;
 };
}
export async function handleMessage(msg,config,remote){
 const reply=result=>({jsonrpc:'2.0',id:msg?.id??null,result});
 if(!msg||msg.jsonrpc!=='2.0'||typeof msg.method!=='string')return {jsonrpc:'2.0',id:msg?.id??null,error:{code:-32600,message:'Invalid request'}};
 if(msg.method.startsWith('notifications/'))return null;
 if(msg.method==='initialize')return reply({protocolVersion:msg.params?.protocolVersion||'2025-03-26',capabilities:{tools:{}},serverInfo:{name:'finance-workbuddy',version:'0.1.0'}});
 if(msg.method==='ping')return reply({});
 if(!['tools/list','tools/call'].includes(msg.method))return {jsonrpc:'2.0',id:msg.id??null,error:{code:-32601,message:'Unknown method'}};
 try{
 const forwarded={jsonrpc:'2.0',id:msg.id,method:msg.method,params:structuredClone(msg.params||{})};
 if(msg.method==='tools/call'){
 const a=forwarded.params.arguments||{}, name=forwarded.params.name||'';
 const readOnly=name.startsWith('get_finance_')||name==='preview_finance_matches';
 const original=name==='resume_finance_write'||(name==='manage_finance_classification_preferences'&&a.action==='reconcile_learning');
 if(!readOnly&&!original&&!/^workbuddy-[A-Za-z0-9_-]{8,120}$/.test(a.request_id||''))fail('stable_request_id_required');
 if(uploadTools.has(forwarded.params.name)){
  const statement=forwarded.params.name===statementPreviewTool;
  if(statement&&(!Array.isArray(a.files)||!a.files.length||
   !Array.isArray(a.documents)||a.documents.length!==a.files.length))fail('invalid_preview_documents');
  const prepared=await prepareUploads(a.files||[],config,{statement});
  a.files=prepared.files;
  forwarded.params.arguments=a;
  if(prepared.uploads.length)forwarded.params.agent_uploads=prepared.uploads;
 }
 }
 const response=await remote(forwarded);
 if(msg.method==='tools/list'&&response.result?.tools)for(const tool of response.result.tools){
 if(!uploadTools.has(tool.name))continue;
 delete tool._meta;
 const statement=tool.name===statementPreviewTool;
 tool.inputSchema.properties.files={
  type:'array',maxItems:tool.name==='manage_finance_life'?3:20,items:{type:'string'},
  description:statement
   ?'已允许目录中的 PNG/JPEG/WEBP、CSV、XLSX、银行 PDF 或交行信用卡 EML 的绝对路径。顺序与 documents 一致。'
   :'已允许目录中的本地 PNG/JPEG/WEBP 绝对路径；同内容自动去重。'
 };
 if(statement)tool.inputSchema.properties.files.minItems=1;
 }
 return response;
 }catch(e){
  const code=/^[a-z_]+$/.test(e.code||'')?e.code:'adapter_failed';
  const inputMessage=previewInputErrors.get(code);
  const text=JSON.stringify({
   status:inputMessage?'invalid':'unknown',
   code,
   message:inputMessage??'操作未确认；保留原 request_id，先查询原批次状态。'
  });
  return reply({isError:true,content:[{type:'text',text}]});
 }
}
