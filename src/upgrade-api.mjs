const root='/v1/finance/classifications/';
const endpoints={
 get_finance_classification_tasks:['inbox','GET'],
 classify_finance_entries:['apply','POST'],
 undo_finance_classifications:['undo','POST'],
 abort_finance_classification_batch:['abort','POST'],
 get_finance_classification_preferences:['preferences','GET'],
 manage_finance_classification_preferences:['preferences','POST']
};
const str={type:'string'}, obj={type:'object',additionalProperties:true};
const items={type:'array',items:obj};
function tool(name,description,properties={},required=[]){
 const write=endpoints[name][1]==='POST';
 return {name,description,inputSchema:{type:'object',properties,required,additionalProperties:false},
  annotations:{readOnlyHint:!write,destructiveHint:name==='abort_finance_classification_batch',openWorldHint:write}};
}
export const classificationTools=[
 tool('get_finance_classification_tasks','逐笔查询待分类支出和本人规则建议。',{month:str,limit:{type:'integer'},cursor:str}),
 tool('classify_finance_entries','按用户确认的标签分类并学习同款规则。金额与归属沿用原记录。',{request_id:str,items},['request_id','items']),
 tool('undo_finance_classifications','按原分类批次撤销用户指定的最新分类。',{request_id:str,original_request_id:str,items},['request_id','original_request_id','items']),
 tool('abort_finance_classification_batch','按原编号留痕终止尚未发出提交的分类批次，暂存版本不生效。',{request_id:str},['request_id']),
 tool('get_finance_classification_preferences','读取当前本人标签和分类习惯。'),
 tool('manage_finance_classification_preferences','按版本新增标签、调整或停用本人习惯。',{request_id:str,expected_version:{type:'integer'},action:str,rule_id:str,category_id:str,enabled:{type:'boolean'},category:obj},['request_id','action'])
];
export const isClassificationTool=name=>Object.hasOwn(endpoints,name);
export function isClassificationRoute(url){
 return ['inbox','apply','undo','resume','abort','preferences'].some(path=>url.pathname===root+path);
}
export function authorizeFinanceWrite(request) {
 if(['GET','HEAD'].includes(request.method))return true;
 return request.headers.get('origin')===new URL(request.url).origin;
}
export async function callClassification(name,args,handle){
 const [endpoint,method]=endpoints[name], url=new URL(root+endpoint,'https://finance.internal');
 const options={method};
 if(method==='POST'){
  options.headers={'content-type':'application/json','origin':url.origin};
  options.body=JSON.stringify(args);
 }else for(const [key,value] of Object.entries(args))url.searchParams.set(key,String(value));
 const reply=await handle(new Request(url,options));
 return reply instanceof Response?reply.json():reply;
}
