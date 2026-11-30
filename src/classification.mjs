import {
  CLASSIFICATION_INBOX,CLASSIFICATION_MUTATION,ClassificationError,
  check,isObject,requiredString,strictFields,validateApply,
} from './classification-model.mjs';
import {
  getClassificationPreferences,manageClassificationPreferences,saveClassificationLearning,
} from './classification-rules.mjs';
export {suggestFinanceClassification} from './classification-rules.mjs';

const root = '/v1/finance/classifications/';
const methods = new Map([['inbox',['GET']],['apply',['POST']],['undo',['POST']],['resume',['POST']],['abort',['POST']],['preferences',['GET','POST']]]);
const conflicts = new Set(['version_conflict','request_conflict','manual_edit_needs_review','preferences_busy']);
function statusCode(result) {
  if (['completed','aborted'].includes(result.status)) return 200;
  if (['unknown','busy','in_progress','not_started'].includes(result.status)) return 202;
  if (result.status==='setup_required') return 503;
  if (conflicts.has(result.code)) return 409;
  if (result.code==='record_not_found'||result.code==='rule_not_found') return 404;
  if (result.code==='forbidden') return 403;
  if (result.code==='operation_failed'||result.code?.startsWith('feishu_')) return 503;
  return 400;
}
function reply(data,status=statusCode(data),headers={}) {
  return Response.json(data,{status,headers:{
    'cache-control':'private, no-store',
    'x-content-type-options':'nosniff',
    ...headers,
  }});
}
function parseInbox(params) {
  const raw = Object.fromEntries(params);
  strictFields(raw,['month','limit','offset','cursor','include_classified'],'待分类查询');
  check(!params.has('offset')||!params.has('cursor'),'invalid_input','offset 与 cursor 不能同时提供。');
  const args = {};
  if (params.has('month')) args.month=raw.month;
  const offset = raw.cursor ?? raw.offset;
  for (const [key,value] of [['limit',raw.limit],['offset',offset]]) {
    if (value===undefined) continue;
    check(/^(0|[1-9]\d*)$/.test(value),'invalid_input','分页参数须为非负整数。');
    args[key]=Number(value);
  }
  if (params.has('include_classified')) {
    check(['true','false','0','1'].includes(raw.include_classified),'invalid_input','include_classified 须为布尔值。');
    args.include_classified=raw.include_classified==='true'||raw.include_classified==='1';
  }
  return args;
}
async function readBody(request) {
  const raw = await request.text();
  check(raw.length<=256*1024,'invalid_input','分类请求超出合理长度。');
  let body;
  try { body=JSON.parse(raw); } catch { check(false,'invalid_input','分类请求须为 JSON 对象。'); }
  check(isObject(body),'invalid_input','分类请求须为 JSON 对象。');
  return body;
}

async function learningStatus(env,user,result) {
  try {
    return await saveClassificationLearning(env,user,result.request_id,result.classification_learning);
  } catch {
    return {status:'pending',request_id:result.request_id,code:'rule_write_unverified',
      message:'分类已保存，请保留原请求号核对规则学习。'};
  }
}

async function reconcileLearning(env,user,callFinance,args) {
  strictFields(args,['action','request_id'],'规则核对请求');
  requiredString(args.request_id,'request_id');
  const proof = await callFinance('get_finance_import_status',{request_id:args.request_id});
  if (['busy','failed','setup_required','unknown'].includes(proof.status)) return proof;
  check(proof.tool===CLASSIFICATION_MUTATION && proof.request_id===args.request_id,
    'invalid_input','该请求编号不属于分类批次。');
  if (proof.status!=='succeeded' || proof.verified!==true || proof.commit_confirmed!==true) {
    return {status:'unknown',request_id:args.request_id,code:'classification_commit_unverified',
      message:'原分类提交尚未确认，请按原请求号先核对该批次。'};
  }
  return {status:'completed',request_id:args.request_id,learning:await learningStatus(env,user,proof)};
}

export async function handleClassificationRequest(request,{env,user,callFinance}) {
  const url = new URL(request.url);
  const endpoint = url.pathname.startsWith(root) ? url.pathname.slice(root.length) : '';
  const allowed = methods.get(endpoint);
  if (!allowed) return reply({status:'not_found'},404);
  if (!user) return reply({status:'unauthenticated'},401);
  if (!env.OWNER_ID) return reply({status:'setup_required',message:'请先绑定私人台账维护人。'});
  if (env.OWNER_ID!==user) return reply({status:'forbidden',code:'forbidden'},403);
  if (!allowed.includes(request.method)) return reply({status:'method_not_allowed'},405,{allow:allowed.join(', ')});
  try {
    if (endpoint==='inbox') {
      const result = await callFinance(CLASSIFICATION_INBOX,parseInbox(url.searchParams));
      if(result.status!=='completed')return reply(result);
      let channel;
      try{channel=await callFinance('get_finance_write_status',{});}catch{}
      const active=channel?.tool===CLASSIFICATION_MUTATION&&['running','in_progress','unknown'].includes(channel.status);
      return reply({...result,next_cursor:result.next_offset===null?null:String(result.next_offset),
        ...(active?{write_channel:channel}:{})});
    }
    if (request.method==='GET') return reply(await getClassificationPreferences(env,user));
    const args = await readBody(request);
    if (endpoint==='preferences') {
      return reply(args.action==='reconcile_learning'
        ? await reconcileLearning(env,user,callFinance,args)
        : await manageClassificationPreferences(env,user,args));
    }
    if(endpoint==='resume'||endpoint==='abort'){
      strictFields(args,['request_id'],'分类批次请求');
      requiredString(args.request_id,'request_id');
      if(endpoint==='abort')return reply(await callFinance('abort_classification_write',args));
      const recovered=await callFinance('resume_finance_write',{...args,classification_only:true});
      if(recovered.status!=='succeeded'||!recovered.verified||!recovered.commit_confirmed)return reply(recovered);
      const {classification_learning,classification_action,...publicResult}=recovered;
      return reply({...publicResult,status:'completed',learning:await learningStatus(env,user,recovered)});
    }
    check((endpoint==='undo')===Object.hasOwn(args,'original_request_id'),'invalid_input','请使用匹配的分类操作路径。');
    validateApply(args);
    const result = await callFinance(CLASSIFICATION_MUTATION,args);
    if (result.status!=='completed') return reply(result);
    const {classification_learning,classification_action,...publicResult} = result;
    return reply({...publicResult,learning:await learningStatus(env,user,result)});
  } catch (error) {
    if (error instanceof ClassificationError) {
      return reply({status:error.code==='setup_required'?'setup_required':'failed',code:error.code,message:error.message,...error.details});
    }
    return reply({status:'failed',code:'classification_unavailable',message:'暂时无法处理分类，请保留原请求号核对。'},503);
  }
}
