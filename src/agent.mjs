// Worker-compatible: Web Crypto, Request, Blob; no Node imports or persistent state.
import {statementFeatureTools} from './statement-tools.mjs';
import {classificationTools} from './upgrade-api.mjs';
import {reimbursementTools} from './reimbursement-api.mjs';
export class AgentError extends Error {
 constructor(code,status=400){super(code);this.name='AgentError';this.code=code;this.status=status;this.safeMessage=code;}
}
const fail=(code,status)=>{throw new AgentError(code,status);};
const object=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const keys=(x,allowed)=>object(x)&&Object.keys(x).every(k=>allowed.includes(k));
const hex=bytes=>Array.from(bytes,b=>b.toString(16).padStart(2,'0')).join('');
const digest=async bytes=>hex(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)));
function same(a,b){let diff=a.length^b.length;for(let i=0;i<64;i++)diff|=(a.charCodeAt(i)||0)^(b.charCodeAt(i)||0);return diff===0;}
const extensionTools=new Map([...classificationTools,...statementFeatureTools,...reimbursementTools].map(tool=>[tool.name,tool]));
const SCHEMAS={
 ...Object.fromEntries([...classificationTools,...statementFeatureTools,...reimbursementTools].map(t=>[t.name,[Object.keys(t.inputSchema.properties),t.inputSchema.required]])),
 manage_finance_life:[['request_id','module','record_id','expected_version','data','files','void'],['request_id','module']],
 get_finance_life:[['module','cursor','limit','include_private'],['module']],
 get_finance_analysis:[['start','end','scope','cursor','limit','include_private'],['start','end']],
 sync_finance_life:[['request_id'],['request_id']],
 get_finance_life_request:[['request_id'],['request_id']],
 get_finance_source_images:[['module','record_id'],['module','record_id']],
 get_finance_dashboard:[['as_of'],[]],
 sync_finance_dashboard:[['request_id'],['request_id']],
 manage_finance_member:[['request_id','member_id','display_name'],['request_id','member_id','display_name']],
 resolve_finance_review:[['request_id','review_id','resolution','action','record_key'],['request_id','review_id','resolution','action']],
 get_finance_status:[[],[]],get_finance_write_status:[['request_id'],[]],resume_finance_write:[['request_id'],['request_id']],get_finance_overview:[['as_of'],[]],
 get_finance_import_status:[['request_id'],['request_id']],
 manage_finance_account:[['request_id','account'],['request_id','account']],
 set_finance_shares:[['request_id','account_id','effective_from','members'],['request_id','account_id','effective_from','members']],
 import_finance_records:[['request_id','records','files'],['request_id','records']],
 reconcile_finance_period:[['request_id','account_id','start','end'],['request_id','account_id','start','end']],
 correct_finance_record:[['request_id','table','record_key','reason','replacement','void','accept_manual_edit'],['request_id','table','record_key','reason']]
};
export async function authenticateAgent(request,env){
 if(!['/mcp','/agent/mcp'].includes(new URL(request.url).pathname)||request.method!=='POST')fail('agent_route_forbidden',403);
 if(!env.OWNER_ID)fail('agent_configuration_invalid',503);
 const visitor=request.headers.get('oai-authenticated-user-id');
 // This header must only be trusted behind Sites dispatch; never synthesize it.
 if(visitor&&visitor!==env.OWNER_ID)fail('owner_mismatch',403);
 const clientId=request.headers.get('X-Finance-Client-Id');
 if(!['workbuddy','feishu_workflow','feishu_category'].includes(clientId))fail('agent_unauthorized',401);
 let clients;try{clients=JSON.parse(env.FINANCE_AGENT_CLIENTS_JSON||'{}');}catch{fail('agent_configuration_invalid',503);}
 const client=['feishu_workflow','feishu_category'].includes(clientId)?{enabled:true,owner_id:env.OWNER_ID,token_sha256:clientId==='feishu_category'?env.FINANCE_CATEGORY_TOKEN_SHA256:env.FINANCE_WORKFLOW_TOKEN_SHA256}:object(clients)?clients[clientId]:null;
 if(!object(client)||client.enabled!==true||client.owner_id!==env.OWNER_ID||!/^([a-f0-9]{64})$/.test(client.token_sha256||''))fail('agent_unauthorized',401);
 const header=request.headers.get('Authorization')||'';
 const match=/^Bearer ([\x21-\x7e]{32,4096})$/.exec(header);
 if(!match||!same(await digest(new TextEncoder().encode(match[1])),client.token_sha256))fail('agent_unauthorized',401);
 return {user:env.OWNER_ID,source:clientId};
}
function validateMessage(message){
 if(!keys(message,['jsonrpc','id','method','params'])||message.jsonrpc!=='2.0'||!(typeof message.id==='number'||typeof message.id==='string')||!['initialize','ping','tools/list','tools/call'].includes(message.method))fail('invalid_agent_message');
 const p=message.params||{};
 if(message.method!=='tools/call'){
 if(message.method==='initialize'){if(!keys(p,['protocolVersion','capabilities','clientInfo']))fail('invalid_agent_params');}
 else if(!keys(p,[]))fail('invalid_agent_params');
 return;
 }
 if(!keys(p,['name','arguments','agent_uploads'])||!Object.hasOwn(SCHEMAS,p.name))fail('agent_tool_forbidden',403);
 const [allowed,required]=SCHEMAS[p.name],args=p.arguments||{};
 if(!keys(args,allowed)||required.some(k=>!Object.hasOwn(args,k)))fail('invalid_agent_arguments');
 const forbidden=x=>x&&typeof x==='object'&&(Object.keys(x).some(k=>['data_base64','agent_uploads','source_agent'].includes(k))||Object.values(x).some(forbidden));
 if(forbidden(args))fail('invalid_agent_arguments');
 const extended=extensionTools.get(p.name);
 const readOnly=extended?extended.annotations.readOnlyHint:p.name.startsWith('get_');
 const original=p.name==='resume_finance_write'||p.name==='manage_finance_classification_preferences'&&args.action==='reconcile_learning';
 if(!readOnly&&!original&&!/^workbuddy-[A-Za-z0-9_-]{8,120}$/.test(args.request_id||''))fail('stable_request_id_required');
 for(const [key,value] of Object.entries(args)){
 if(extended){
  const type=extended.inputSchema.properties[key].type;
  const valid=type==='array'?Array.isArray(value):type==='object'?object(value):type==='integer'?Number.isSafeInteger(value):type==='number'?Number.isFinite(value):typeof value===type;
  if(!valid)fail('invalid_agent_arguments');
  continue;
 }
 if(['members','records','files','items','decisions','documents','usages'].includes(key)){if(!Array.isArray(value))fail('invalid_agent_arguments');}
  else if(['account','replacement','data','category','valuation','history','event'].includes(key)){if(!object(value))fail('invalid_agent_arguments');}
  else if(['void','accept_manual_edit','include_private','enabled'].includes(key)){if(typeof value!=='boolean')fail('invalid_agent_arguments');}
  else if(['expected_version','limit'].includes(key)){if(!Number.isSafeInteger(value)||value<0)fail('invalid_agent_arguments');}
 else if(typeof value!=='string')fail('invalid_agent_arguments');
 }
}
export async function validateAgentUploads(input,{maxTotal=16*1024*1024,maxFile=12*1024*1024}={}){
 validateMessage(input);
 const message=structuredClone(input),p=message.params||{};const requestScopedUploads=new Map();
 if(message.method!=='tools/call'||!['import_finance_records','manage_finance_life','preview_finance_source_import'].includes(p.name)){
 if(Object.hasOwn(p,'agent_uploads'))fail('unexpected_agent_uploads');
 return {message,requestScopedUploads};
 }
 const uploads=p.agent_uploads||[],files=p.arguments?.files||[];
 if(!Array.isArray(uploads)||!Array.isArray(files)||uploads.length>20||files.length!==uploads.length)fail('invalid_upload_references');
 const refs=new Map();
 for(const f of files){if(!keys(f,['source','file_id','file_name','mime_type'])||f.source!=='agent_upload'||refs.has(f.file_id))fail('invalid_upload_descriptor');refs.set(f.file_id,f);}
 let total=0;
 for(const u of uploads){
 if(!keys(u,['source','file_id','file_name','mime_type','sha256','size_bytes','data_base64'])||u.source!=='agent_upload'||!/^[a-f0-9]{64}$/.test(u.sha256||'')||u.file_id!=='local-'+u.sha256||requestScopedUploads.has(u.file_id))fail('invalid_agent_upload');
 const ref=refs.get(u.file_id), source=p.name==='preview_finance_source_import';
  const formats={'image/png':'.png','image/jpeg':'.jpg','image/webp':'.webp',
   ...(source?{'text/csv':'.csv','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet':'.xlsx',
    'application/pdf':'.pdf','message/rfc822':'.eml'}:{})};
  const ext=formats[u.mime_type];
 if(!ref||!ext||u.file_name!==u.file_id+ext||ref.mime_type!==u.mime_type||ref.file_name!==u.file_name)fail('invalid_upload_references');
 if(!Number.isSafeInteger(u.size_bytes)||u.size_bytes<=0||u.size_bytes>maxFile)fail('invalid_upload_size');
 total+=u.size_bytes;if(total>maxTotal)fail('upload_total_exceeded');
 const s=u.data_base64;
 if(typeof s!=='string'||s.length!==4*Math.ceil(u.size_bytes/3)||! /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(s))fail('invalid_upload_base64');
 let raw;try{raw=atob(s);}catch{fail('invalid_upload_base64');}
 if(raw.length!==u.size_bytes||btoa(raw)!==s)fail('invalid_upload_base64');
 const bytes=Uint8Array.from(raw,c=>c.charCodeAt(0));
 const prefix=hex(bytes.subarray(0,12));
 const initialPart=raw.slice(0,1024);
 const bankType=ext==='.pdf'&&initialPart.includes('%PDF-')?'application/pdf'
  :ext==='.eml'&&/^(?:from|to|subject|content-type|date|received|mime-version):/i.test(initialPart)?'message/rfc822':null;
 const actual=bankType??(ext==='.csv'&&!raw.includes('\x00')?'text/csv':ext==='.xlsx'&&prefix.startsWith('504b0304')?u.mime_type:prefix.startsWith('89504e470d0a1a0a')?'image/png':prefix.startsWith('ffd8ff')?'image/jpeg':raw.slice(0,4)==='RIFF'&&raw.slice(8,12)==='WEBP'?'image/webp':null);
 if(actual!==u.mime_type||!same(await digest(bytes),u.sha256))fail('invalid_upload_content');
 requestScopedUploads.set(u.file_id,{name:u.file_name,blob:new Blob([bytes],{type:u.mime_type}),sha256:u.sha256});
 // Stable descriptor retained for canonical fingerprint; never persist base64.
 ref.sha256=u.sha256;
 }
 delete p.agent_uploads;
 return {message,requestScopedUploads};
}
export async function readAgentRequest(request,env,{maxBody=24*1024*1024,...limits}={}){
 const identity=await authenticateAgent(request,env); // Before touching body.
 const length=request.headers.get('content-length');if(length&&(!/^\d+$/.test(length)||Number(length)>maxBody))fail('agent_body_too_large',413);
 if(!request.body)fail('invalid_agent_message');
 const reader=request.body.getReader();let count=0;const chunks=[];
 try{while(true){const {value,done}=await reader.read();if(done)break;count+=value.byteLength;if(count>maxBody){await reader.cancel();fail('agent_body_too_large',413);}chunks.push(value);}}finally{reader.releaseLock();}
 const bytes=new Uint8Array(count);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.length;}
 let input;try{input=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));}catch{fail('invalid_agent_json');}
 if(identity.source==='feishu_category'){
  if(!keys(input,['jsonrpc','id','method','params'])||input.jsonrpc!=='2.0'||
   !['number','string'].includes(typeof input.id)||input.method!=='tools/call'||
   !keys(input.params,['name','arguments'])||input.params.name!=='apply_finance_feishu_classification'||
   !keys(input.params.arguments,['record_id'])||!/^rec[A-Za-z0-9]+$/.test(input.params.arguments.record_id||'')){
   fail('workflow_tool_forbidden',403);
  }
  return {...identity,message:input,requestScopedUploads:new Map()};
 }
 if(identity.source==='feishu_workflow'){
  if(input.method!=='tools/call'||input.params?.name!=='sync_finance_life')fail('workflow_tool_forbidden',403);
  input.params.arguments={request_id:'workbuddy-workflow-refresh'};
 }
 return {...identity,...await validateAgentUploads(input,limits)};
}
