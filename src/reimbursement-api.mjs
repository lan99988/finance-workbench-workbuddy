export const reimbursementRoot='/v1/finance/reimbursements';
export const reimbursementReviewPath=reimbursementRoot+'/reviews';
export const isReimbursementRoute=path=>[reimbursementRoot,reimbursementRoot+'/resume',reimbursementReviewPath].includes(path);
export const isReimbursementReviewTool=name=>['get_finance_reimbursement_reviews','review_finance_reimbursement_matches'].includes(name);

export async function reimbursementEndpoint(request,url,callFinance) {
  const resume=url.pathname===reimbursementRoot+'/resume';
  const review=url.pathname===reimbursementReviewPath;
  if(request.method==='GET'&&!resume)return callFinance(review?'get_finance_reimbursement_reviews':'get_finance_reimbursements',Object.fromEntries(url.searchParams));
  if(request.method!=='POST')return {status:'failed',code:'method_not_allowed'};
  const raw=await request.text();
  if(raw.length>256*1024)return {status:'failed',code:'invalid_input',message:'往来登记请求过大。'};
  const body=JSON.parse(raw);
  if(!body||typeof body!=='object'||Array.isArray(body))return {status:'failed',code:'invalid_input'};
  if(review)return callFinance('review_finance_reimbursement_matches',body);
  if(!resume)return callFinance('manage_finance_reimbursements',body);
  if(Object.keys(body).length!==1||typeof body.request_id!=='string')return {status:'failed',code:'invalid_input'};
  const result=await callFinance('resume_finance_write',{request_id:body.request_id,reimbursement_only:true});
  return result.status==='succeeded'&&result.verified&&result.commit_confirmed?{...result,status:'completed'}:result;
}

export function reimbursementHttpStatus(result) {
  if(result.status==='completed')return 200;
  if(['unknown','busy','in_progress','not_started'].includes(result.status))return 202;
  if(/conflict|in_use/.test(result.code??''))return 409;
  if(result.code==='method_not_allowed')return 405;
  if(result.code==='forbidden')return 403;
  if(result.status==='setup_required')return 503;
  return 400;
}

const descriptor = (name, description, properties, required, write) => ({
  name, description, inputSchema:{type:'object',properties,required,additionalProperties:false},
  annotations:{readOnlyHint:!write,destructiveHint:false,openWorldHint:write},
});
const str={type:'string'};
export const reimbursementTools=[
  descriptor('get_finance_reimbursements','查询代买、垫付、报销、未结余额与可关联流水。金额单位分。',
    {as_of:str},[],false),
  descriptor('manage_finance_reimbursements','登记或更正代买和报销往来。每项提供 case_id、expected_version 及完整 links。关联既有流水，核对对方和承担金额后提交。',
    {request_id:str,operations:{type:'array',items:{type:'object',additionalProperties:true}}},['request_id','operations'],true),
  descriptor('get_finance_reimbursement_reviews','优先查看账单疑似代买、报销的逐组凭证与建议及历史扫描进度。金额单位分。',
    {cursor:str,status:{type:'string',enum:['pending','confirmed','dismissed','all']},limit:{type:'integer'}},[],false),
  descriptor('review_finance_reimbursement_matches','处理代买报销候选。confirm/dismiss 只用于用户已确认的项目；suggest 保存 AI 判断，项含 id、expected_version 和 reason。propose 可按 record_keys 和 reason 补充新候选。这两项只留待审核。scan_history 用原扫描编号分段扫描，resume 用原审核编号恢复。',
    {request_id:str,action:{type:'string',enum:['confirm','dismiss','suggest','propose','scan_history','resume']},
      items:{type:'array',items:{type:'object',additionalProperties:true}}},['request_id','action'],true),
];
