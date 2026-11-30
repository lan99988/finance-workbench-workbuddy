import {statementFeatureTools,canDispatchStatement,dispatchStatement,statementEndpoint} from './statement-tools.mjs';
import {readAgentRequest} from './agent.mjs';
import {isReimbursementReviewTool,isReimbursementRoute,reimbursementEndpoint,reimbursementHttpStatus,reimbursementTools} from './reimbursement-api.mjs';
import {suppressReimbursementLearning} from './classification-rules.mjs';
import {activateReimbursementReviews} from './reimbursement-review-store.mjs';
import {classificationTools,isClassificationTool,isClassificationRoute,authorizeFinanceWrite,callClassification} from './upgrade-api.mjs';
import {renderHome} from './home.mjs';
import {renderMobileImport,mobileImportScript,mobileImportStyles} from './mobile-import-ui.mjs';
import {browserImportFiles,prepareBrowserImport,readBrowserImportOptions,readBrowserImportStatus,verifiedBrowserFile} from './browser-import.mjs';
import {workbenchScript} from './workbench-client.mjs';
import {workbenchStyles} from './workbench-styles.mjs';
import {readWorkbench,invalidateWorkbench} from './workbench-cache.mjs';
import {lifeTools,isLifeTool,callLifeTool,projectFinanceLife} from './life.mjs';
import {enqueueProjection,runProjection,projectionStatus,nextDisplayProjection} from './projection-jobs.mjs';
const fileSchema={type:'object',properties:{download_url:{type:'string'},file_id:{type:'string'},mime_type:{type:'string'},file_name:{type:'string'},size_bytes:{type:'integer'},sha256:{type:'string'}},required:['download_url','file_id'],additionalProperties:false};
const descriptor=(name,description,properties={},required=[],write=false)=>({name,description,inputSchema:{type:'object',properties,required,additionalProperties:false},annotations:{readOnlyHint:!write,destructiveHint:false,openWorldHint:write}});
const str={type:'string'},obj={type:'object',additionalProperties:true};
function keepAlive(ctx,operation){
 if(ctx?.waitUntil)ctx.waitUntil(operation.catch(()=>{}));
}
async function registerDisplay(env,user,requestId,pending){
 if(!env.FINANCE_DISPLAY_TABLE_IDS)return {status:'not_configured'};
 try{
  const job=await enqueueProjection(env,user,'display',requestId);
  if(job.status==='queued')pending.add(requestId);
  return job;
 }catch{return {status:'failed',message:'已核实入账，看板任务登记失败。'};}
}
async function invalidate(env,user,groups){
 try{await invalidateWorkbench(env,user,groups);}
 catch{console.warn(JSON.stringify({event:'finance_view_invalidation_failed'}));}
}
async function runDisplay(env,user,requestId,service,{resumeDisplay=false}={}){
 const result=await runProjection(env,user,'display',requestId,
  ({beforeWrite})=>service.synchronizeFinance(env,user,requestId,beforeWrite),{resumeDisplay});
 if(result.status==='completed'){
  const next=await nextDisplayProjection(env,user);
  if(next)await runProjection(env,user,'display',next,({beforeWrite})=>service.synchronizeFinance(env,user,next,beforeWrite));
 }
 return result;
}
function logWrite(name,result,started){
 console.log(JSON.stringify({
  event:'finance_task',tool:name,status:result.status,phase:result.phase??result.blocked_by?.phase,
  code:/^[a-z][a-z0-9_]{0,63}$/.test(result.code??'')?result.code:undefined,
  wait_ms:result.wait_ms,duration_ms:Date.now()-started
 }));
}
async function financeCall(name,args,env,user,ctx){
 const service=await import('./service.mjs'), guard=await import('./guard.mjs');
 const started=Date.now();
 if(isReimbursementReviewTool(name)){
  const {reimbursementReviewTool}=await import('./reimbursement-review.mjs');
  const {historicalStatementEvidence}=await import('./reimbursement-history.mjs');
  return reimbursementReviewTool(name,args,{env,user,callFinance:(tool,input)=>financeCall(tool,input,env,user,ctx),
   loadLedger:()=>service.callFinanceTool('get_statement_ledger_internal',{},env,user),
   loadEvidence:ledger=>historicalStatementEvidence(env,user,ledger),
   afterReview:()=>invalidate(env,user,['finance','items','plans'])});
 }
 if(isClassificationTool(name)||name==='apply_finance_feishu_classification'){
  const {handleClassificationRequest}=await import('./classification.mjs');
  const callFinance=(tool,input)=>financeCall(tool,input,env,user,ctx);
  const runClassification=(tool,input)=>callClassification(tool,input,request=>handleClassificationRequest(request,{env,user,callFinance}));
  if(name==='apply_finance_feishu_classification'){
   const {applyFeishuClassification}=await import('./feishu-classification.mjs');
   return applyFeishuClassification(args.record_id,{env,user,callClassification:runClassification});
  }
  return runClassification(name,args);
 }
 if(name==='get_finance_status'){
  const status=await liveStatus(env,user,true);
  if(status.status==='connected'&&env.DB&&ctx?.waitUntil)keepAlive(ctx,(async()=>{
   for(const section of ['finance','items','plans'])await readWorkbench({section,env,user,ctx});
  })());
  if(env.DB)try{status.write_channel=await guard.getWriteStatus(env,user);}catch{}
  return status;
 }
 if(name==='get_finance_write_status')return guard.getWriteStatus(env,user,args.request_id);
 const pending=new Set();
 if(name==='sync_finance_dashboard'){
  if(typeof args.request_id!=='string'||!args.request_id.trim())return {status:'failed',message:'需要稳定的请求号。'};
  const job=await registerDisplay(env,user,args.request_id,pending);
  if(['queued','running','unknown','failed','in_progress'].includes(job.status)){
   // An explicit same-ID retry checks the live projection before sending only missing changes.
   const attempt=runDisplay(env,user,args.request_id,service,{resumeDisplay:true});
   keepAlive(ctx,attempt);
   const result=await attempt;
   return {...result,sync:result};
  }
  return {...job,sync:job};
 }
 async function verifyBlocker(blocker){
  if(['manage_finance_life','sync_finance_life'].includes(blocker.tool)){
   const life=await callLifeTool('get_finance_life_request',{request_id:blocker.request_id},env,user);
   return life.status==='completed'&&life.verified===true
    ? {status:'succeeded',request_id:blocker.request_id,tool:blocker.tool,verified:true,commit_confirmed:true}:null;
  }
  return service.readFinanceWriteStatus(env,user,blocker.request_id);
 }
 async function syncReimbursementLearning(request_id,result){
  if(!result?.learning_exclusions?.length)return null;
  try{return await suppressReimbursementLearning(env,user,request_id,result.learning_exclusions);}
  catch{return {status:'pending',message:'往来已保存，可用原号补办分类规则的同步。'};}
 }
 const scoped={...env,FINANCE_DEFER_LIFE:true,FINANCE_VERIFY_BLOCKER:verifyBlocker,
  FINANCE_READ_LIFE_STATUS:id=>callLifeTool('get_finance_life_request',{request_id:id},env,user),
  FINANCE_AFTER_COMMIT:async ({request_id,result})=>{
   const learning=await syncReimbursementLearning(request_id,result);
   let reviews;
   if(result?.reimbursement?.review_count)try{
    await activateReimbursementReviews(env,user,request_id);
    reviews={status:'completed'};
   }catch{reviews={status:'pending',request_id};}
   await invalidate(env,user,['finance','items','plans']);
   const projection=await registerDisplay(env,user,request_id,pending);
   return {...projection,...(learning?{learning}:{}),...(reviews?{reviews}:{})};
  }};
 if(name==='abort_classification_write')return service.abortClassificationWrite(scoped,user,args.request_id);
 if(name==='resume_finance_write'){
  const recovery=service.recoverFinanceWrite(scoped,user,args.request_id,{classificationOnly:args.classification_only===true,reimbursementOnly:args.reimbursement_only===true});
  keepAlive(ctx,recovery);
  const result=await recovery;
  if(ctx?.waitUntil)for(const id of pending)keepAlive(ctx,runDisplay(env,user,id,service));
  logWrite(name,result,started);
  return result;
 }
 const dispatch=async writeContext=>{
  const requestEnv={...scoped,FINANCE_WRITE_CONTEXT:writeContext};
  if(canDispatchStatement(name)){
   const {suggestFinanceClassification}=await import('./classification.mjs');
   const matchCategory=async record=>(await suggestFinanceClassification(env,user,record)).automatic;
   const downloadFile=async file=>{
    if(file?.source==='browser_upload')return verifiedBrowserFile(file,requestEnv);
    if(file?.source==='agent_upload'){
     const local=requestEnv.AGENT_UPLOADS?.get(file.file_id);
     if(!local||local.sha256!==file.sha256)throw Object.assign(Error('upload_unverified'),{safeMessage:'原文件校验未通过。'});
     return local;
    }
    return service.downloadChatGPTFile(file,env.FINANCE_FETCH||fetch);
   };
   const validateSourceFile=file=>{
    if(file?.source==='browser_upload')verifiedBrowserFile(file,requestEnv);
    else if(file?.source!=='agent_upload')service.validateFile(file);
   };
   return dispatchStatement(name,args,requestEnv,user,service.callFinanceTool,callLifeTool,downloadFile,{matchCategory,validateSourceFile});
  }
  return isLifeTool(name)?callLifeTool(name,args,requestEnv,user):service.callFinanceTool(name,args,requestEnv,user);
 };
 const readOnly=tools.find(tool=>tool.name===name)?.annotations?.readOnlyHint===true;
 const operation=readOnly?dispatch():guard.guardedCall(scoped,user,name,args,dispatch);
 if(!readOnly&&!name.startsWith('get_'))keepAlive(ctx,operation);
 let data=await operation;
 if(data.resolved_blocker){
  await invalidate(env,user,['finance','items','plans']);
  await registerDisplay(env,user,data.resolved_blocker.request_id,pending);
 }
 if(name==='get_finance_life_request'&&data.status==='completed'&&data.verified===true){
  await guard.releaseVerifiedGuard(env,user,args.request_id,{status:'succeeded',verified:true,commit_confirmed:true,request_id:args.request_id});
 }
 if(name==='get_finance_import_status'){
  const released=await guard.releaseVerifiedGuard(env,user,args.request_id,data);
  if(released.released){
   await invalidate(env,user,['finance','items','plans']);
   await registerDisplay(env,user,args.request_id,pending);
  }
  if(data.verified&&data.commit_confirmed&&data.learning_exclusions?.length){
   const learning=await syncReimbursementLearning(args.request_id,data);
   data={...data,learning};
  }
  if(data.verified&&data.commit_confirmed&&data.reimbursement?.review_count)try{
   await activateReimbursementReviews(env,user,args.request_id);
   data={...data,review_sync:{status:'completed'}};
  }catch{data={...data,review_sync:{status:'pending',request_id:args.request_id}};}
  if(env.DB&&['succeeded','unknown'].includes(data.status)){
   try{
    const sync=await projectionStatus(env,user,'display',args.request_id);
    if(sync.status!=='not_found')data={...data,sync};
   }catch{}
  }
 }
 if(name==='manage_finance_life'&&data.status==='completed'&&!data.replayed)await invalidate(env,user,['items','plans']);
 if(name==='sync_finance_life'&&data.status==='completed'&&data.sync?.kind==='life'&&env.DB){
  const id=data.request_id;
  try{
   await invalidate(env,user,['items','plans']);
   let state=await enqueueProjection(env,user,'life',id);
   if(['queued','in_progress'].includes(state.status)){
    const process=runProjection(env,user,'life',id,async ({beforeWrite})=>{
     const result=await projectFinanceLife(env,user,id,beforeWrite);
     if(result.status==='completed')await invalidate(env,user,['items','plans']);
     return result;
    });
    if(ctx?.waitUntil)keepAlive(ctx,process);else state=await process;
   }
   data={...data,sync:state};
  }catch{data={...data,sync:{status:'failed'}};}
 }
 if(ctx?.waitUntil)for(const id of pending)keepAlive(ctx,runDisplay(env,user,id,service));
 if(!name.startsWith('get_'))logWrite(name,data,started);
 return data;
}
export const tools=[
 descriptor('sync_finance_dashboard','按当前有效账本重算并同步五展示表；原批次unknown时不换号盲重试。',{request_id:str},['request_id'],true),
 descriptor('get_finance_dashboard','读取统一有效版本统计及五展示表完整期望投影；只读，不写飞书。',{as_of:str}),
 descriptor('manage_finance_member','维护已存在持有人显示名称，身份编号和历史份额不变。',{request_id:str,member_id:str,display_name:str},['request_id','member_id','display_name'],true),
 descriptor('resolve_finance_review','以说明排除疑问，或关联已保存的核实事实关闭疑问；保留原图原文。',{request_id:str,review_id:str,resolution:str,action:{type:'string',enum:['dismiss','linked_record']},record_key:str},['request_id','review_id','resolution','action'],true),
 descriptor('get_finance_status','查询连接状态、飞书台账入口和待处理事项。'),
 descriptor('get_finance_write_status','查看当前写入通道或指定原批次的处理阶段和最近进展。',{request_id:str}),
 descriptor('resume_finance_write','按原编号核验并继续批次。分类批次可能返回分段进度，请沿用原编号。',{request_id:str},['request_id'],true),
 ...reimbursementTools,
 descriptor('get_finance_overview','读取实际飞书记录，查询本人私有资产和应占共同资产。缺失数据不当零。',{as_of:str}),
 descriptor('manage_finance_account','创建或更正独立资金账户。共同账户不会默认平分，缺少成员份额时返回待确认。',{request_id:str,account:obj},['request_id','account'],true),
 descriptor('set_finance_shares','设置明确指定且合计100%的持有份额，按生效日期保留版本。',{request_id:str,account_id:str,effective_from:str,members:{type:'array',items:obj}},['request_id','account_id','effective_from','members'],true),
 {...descriptor('import_finance_records','将用户截图识别出的结构化快照或收支批量录入飞书。先识图，金额以十进制字符串传入；模糊项设needs_review。记录字段：kind(snapshot/activity), account_id, amount, as_of；activity另需type(income/expense/refund/transfer/buy/sell)、occurred_at、granularity(detail/category_total/period_total)、period_start/end。只传用户已提供事实，不填造缺失数字。',{request_id:str,files:{type:'array',items:fileSchema},records:{type:'array',items:obj}},['request_id','records'],true),_meta:{'openai/fileParams':['files']}},
 descriptor('reconcile_finance_period','按两次快照和期间实际收支核对，返回未解释差额与覆盖缺口。',{account_id:str,start:str,end:str,request_id:str},['account_id','start','end','request_id'],true),
 descriptor('correct_finance_record','按业务记录键生成更正版本，撤销保留原文。accept_manual_edit仅在核实手改金额且replacement一致时使用。',{request_id:str,table:str,record_key:str,reason:str,replacement:obj,void:{type:'boolean'},accept_manual_edit:{type:'boolean'}},['request_id','table','record_key','reason'],true),
 descriptor('get_finance_import_status','查询原批次结果。unknown时只核对原批次，不换号重发。',{request_id:str},['request_id'])
,...lifeTools,...classificationTools,...statementFeatureTools];
const json=(data,status=200)=>new Response(JSON.stringify(data),{status,headers:{'content-type':'application/json; charset=utf-8','cache-control':'private, no-store','x-content-type-options':'nosniff'}});
async function liveStatus(env,user,diagnose=false){if(!env.FEISHU_APP_TOKEN||!env.FEISHU_TABLE_IDS||!env.OWNER_ID)return {...connectionStatus({}),message:'请先完成飞书授权、维护人绑定和六表初始化。',self_member_id:user};const {callFinanceTool}=await import('./service.mjs');let data;try{data=await callFinanceTool('get_finance_status',{},env,user);}catch{data={status:'setup_required',code:'feishu_authentication',message:'飞书连接需要处理。'};}if(diagnose&&data.status==='setup_required'){const {diagnoseFeishuConnection}=await import('./auth.mjs');data.diagnostics=await diagnoseFeishuConnection(env,user);}return {...data,self_member_id:user,life_capabilities:{configured:!!env.FINANCE_LIFE_TABLE_IDS,analysis:'chat_tools',manual_edit_sync:'dirty_marker_then_ai_sync',scheduled_recalculation:false,automatic_ai_review:false}};}
export function connectionStatus(env){return {status:env.FEISHU_APP_TOKEN&&env.FEISHU_TABLE_IDS&&env.FEISHU_ACCESS_TOKEN?'configured':'setup_required',message:'首次需完成飞书授权与台账初始化。未接通时不展示模拟资产。',base_url:env.FEISHU_BASE_URL||null,dashboard_url:env.FEISHU_DASHBOARD_URL||null};}
const workbenchCsp = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'";
const webResponse = (body,type,extra={}) => new Response(body,{headers:{
 'content-type':type+'; charset=utf-8',
 'cache-control':'private, no-store',
 'x-content-type-options':'nosniff',
 'referrer-policy':'no-referrer',
 ...extra
}});

function attachmentHelp(result,url) {
 if(!['attachment_reference_required','file_link_expired','file_login_required','file_redirect_rejected',
       'file_download_failed','file_timeout','file_length_mismatch','file_integrity_mismatch','unsafe_file'].includes(result.code))return result;
 return {...result,upload_url:new URL('/import',url.origin).href};
}

function statementResponse(result) {
 const status=['busy','unknown','conflict','stale_preview'].includes(result.status)?409
  :result.status==='setup_required'?503:result.status==='failed'?400:200;
 return json(result,status);
}

async function browserImportRoute(request,url,env,user,ctx) {
 if(!env.OWNER_ID||!authorizeFinanceWrite(request))return json({status:'forbidden'},403);
 try {
  if(url.pathname==='/api/finance/import/options'){
   if(request.method!=='GET')return json({status:'method_not_allowed'},405);
   const {callFinanceTool}=await import('./service.mjs');
   const result=await readBrowserImportOptions(env,user,()=>callFinanceTool('get_statement_ledger_internal',{},env,user));
   return statementResponse(result);
  }
  if(request.method!=='POST')return json({status:'method_not_allowed'},405);
  const {args,uploads}=await prepareBrowserImport(request);
  const scoped={...env,[browserImportFiles]:uploads};
  const result=await financeCall('preview_finance_source_import',args,scoped,user,ctx);
  return statementResponse(attachmentHelp(result,url));
 } catch(error){
  return json(attachmentHelp({status:'failed',code:error.code||'statement_request_failed',
   message:error.safeMessage||'账单暂时无法预览，请核对原件和连接状态。'},url),error.httpStatus||400);
 }
}

async function workbenchRoute(request,url,env,user,ctx) {
 if(request.method!=='GET')return json({status:'method_not_allowed'},405);
 if(!env.OWNER_ID)return json({status:'setup_required',message:'请先在记账插件完成主账绑定。'},503);
 try {
  const started=Date.now();
  const section=url.searchParams.get('section')??'overview';
  const data=await readWorkbench({
   section,
   month:url.searchParams.get('month')??undefined,
   refresh:url.searchParams.get('refresh')==='1',env,user,ctx
  });
  const status={completed:200,refreshing:202,bad_request:400,forbidden:403,setup_required:503,unavailable:502};
  if(['finance','items','plans','overview','transactions','assets'].includes(section)){
   console.log(JSON.stringify({event:'finance_view',section,status:data.status,stale:data.stale,duration_ms:Date.now()-started}));
  }
  return json(data,status[data.status]??502);
 }catch {
  return json({status:'unavailable',message:'暂时无法读取飞书主账，请稍后刷新。'},502);
 }
}
export default {async fetch(request,env={},ctx){
 const u=new URL(request.url); let user=request.headers.get('oai-authenticated-user-id'),agentMessage;
 if(user&&env.OWNER_ID&&user!==env.OWNER_ID)return json({status:'forbidden'},403);
 if(request.headers.has('X-Finance-Client-Id')){
  try{const agent=await readAgentRequest(request,env);user=agent.user;agentMessage=agent.message;env={...env,AGENT_UPLOADS:agent.requestScopedUploads,FINANCE_SOURCE_AGENT:agent.source};}
  catch(e){return json({status:'failed',code:e.code||'agent_request_failed'},Number.isInteger(e.status)?e.status:400);}
 }
 if(u.pathname==='/')return webResponse(renderHome(env.FINANCE_CHATGPT_PLUGIN_URL),'text/html',{'content-security-policy':workbenchCsp});
 if(u.pathname==='/workbench.css')return webResponse(workbenchStyles,'text/css');
 if(u.pathname==='/workbench.js')return webResponse(workbenchScript,'text/javascript');
 if(u.pathname==='/import.js')return webResponse(mobileImportScript,'text/javascript');
 if(u.pathname==='/import.css')return webResponse(mobileImportStyles,'text/css');
 if(!user)return json({status:'unauthenticated'},401);
 if(env.OWNER_ID&&user!==env.OWNER_ID)return json({status:'forbidden'},403);
 if(u.pathname==='/connect'||u.pathname==='/integrations/feishu/finish'){const {authRoute}=await import('./auth.mjs');return authRoute(request,env,user);}
 if(u.pathname==='/api/workbench')return workbenchRoute(request,u,env,user,ctx);
 if(u.pathname==='/import'){
  if(request.method!=='GET')return json({status:'method_not_allowed'},405);
  if(!env.OWNER_ID)return json({status:'setup_required'},503);
  return webResponse(renderMobileImport(),'text/html',{'content-security-policy':workbenchCsp});
 }
 if(u.pathname==='/api/finance/import/options'||u.pathname==='/v1/finance/source-imports/upload') {
  return browserImportRoute(request,u,env,user,ctx);
 }
 if(isClassificationRoute(u)){
  if(!env.OWNER_ID||!authorizeFinanceWrite(request))return json({status:'forbidden'},403);
  try{
   const {handleClassificationRequest}=await import('./classification.mjs');
   return await handleClassificationRequest(request,{env,user,callFinance:(name,args)=>financeCall(name,args,env,user,ctx)});
  }catch{
   return json({status:'failed',code:'classification_unavailable',message:'分类处理暂时不可用。'},503);
  }
 }
 if(isReimbursementRoute(u.pathname)){
  if(!env.OWNER_ID||!authorizeFinanceWrite(request))return json({status:'forbidden'},403);
  try{
   const result=await reimbursementEndpoint(request,u,(name,args)=>financeCall(name,args,env,user,ctx));
   return json(result,reimbursementHttpStatus(result));
  }catch{return json({status:'failed',code:'reimbursement_request_failed',message:'请核对往来登记内容及原请求编号。'},400);}
 }
 if(u.pathname.startsWith('/v1/finance/')){
  if(!env.OWNER_ID||!authorizeFinanceWrite(request))return json({status:'forbidden'},403);
  try{
   const target=await statementEndpoint(request,u);
   if(!target)return json({status:'not_found'},404);
   const previewStatus=()=>readBrowserImportStatus(env,user,target.args.request_id,preview_id=>
    financeCall('get_finance_source_import_preview',{preview_id},env,user,ctx));
   const uploadIntent=u.searchParams.get('intent')==='preview';
   if(uploadIntent&&target.name==='get_finance_import_status')return statementResponse(await previewStatus());
   const result=await financeCall(target.name,target.args,env,user,ctx);
   if(uploadIntent&&target.name==='resume_finance_write'&&result.status==='not_started')return statementResponse(await previewStatus());
   return statementResponse(target.name==='preview_finance_source_import'?attachmentHelp(result,u):result);
  }catch(e){
   return json({status:'failed',code:'statement_request_failed',message:e.safeMessage||'请核对提交内容和原请求状态。'},400);
  }
 }
 if(u.pathname==='/api/status')return json(await liveStatus(env,user));
 if(u.pathname==='/api/dashboard'){const {callFinanceTool}=await import('./service.mjs');return json(await callFinanceTool('get_finance_dashboard',{},env,user));}
 if((u.pathname!=='/mcp'&&!(u.pathname==='/agent/mcp'&&agentMessage))||request.method!=='POST')return json({status:'not_found'},404);
 let msg;try{msg=agentMessage||await request.json()}catch{return json({error:{code:-32700,message:'Invalid JSON'}},400)}
 const reply=result=>json({jsonrpc:'2.0',id:msg.id??null,result});
 if(msg.method==='server/discover')return reply({supportedVersions:['2026-07-28'],capabilities:{tools:{}}});
 if(msg.method==='initialize')return reply({protocolVersion:msg.params?.protocolVersion||'2025-03-26',capabilities:{tools:{}},serverInfo:{name:'private-finance-center',version:'0.1.0'}});
 if(msg.method?.startsWith('notifications/'))return new Response(null,{status:202});
 if(msg.method==='tools/list')return reply({tools});
 if(msg.method==='ping')return reply({});
 if(msg.method!=='tools/call')return json({jsonrpc:'2.0',id:msg.id,error:{code:-32601,message:'Unknown method'}});
 if(!tools.some(tool=>tool.name===msg.params?.name)&&!(env.FINANCE_SOURCE_AGENT==='feishu_category'&&msg.params?.name==='apply_finance_feishu_classification'))return reply({isError:true,content:[{type:'text',text:JSON.stringify({status:'failed',code:'unknown_tool'})}]});
 if(msg.params?.name!=='get_finance_status'&&!env.OWNER_ID)return reply({isError:true,content:[{type:'text',text:JSON.stringify({status:'setup_required',message:'维护人尚未绑定，未读取或修改财务数据。'})}]});
 try{
  const data=await financeCall(msg.params?.name,msg.params?.arguments||{},env,user,ctx);
  const {images=[],...payload}=msg.params?.name==='preview_finance_source_import'?attachmentHelp(data,u):data;
  return reply({
   content:[{type:'text',text:JSON.stringify(payload)},...images],structuredContent:payload,
   isError:['failed','unknown','busy','setup_required'].includes(payload.status)
  });
 }catch(e){
  return reply({isError:true,content:[{type:'text',text:JSON.stringify({
   status:typeof e.status==='string'?e.status:'failed',message:e.safeMessage||'操作未完成，请核对原批次后恢复。',
   code:e.code||'operation_failed'
  })}]});
 }
}};
