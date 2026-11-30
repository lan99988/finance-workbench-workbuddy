import {client} from './feishu.mjs';
import {getFeishuToken} from './auth.mjs';

const text=value=>{
 if(typeof value==='string')return value.trim();
 if(Array.isArray(value))return value.map(v=>text(v)).filter(Boolean).join('').trim();
 return typeof value?.text==='string'?value.text.trim():typeof value?.name==='string'?value.name.trim():'';
};
const choices='选择分类';
const progress='分类处理';

function selectedCategory(categories,label){
 const byId=new Map(categories.map(c=>[c.id,c]));
 const found=categories.filter(c=>c.parent_id&&c.enabled!==false&&
  (c.id===label||[byId.get(c.parent_id)?.name,c.name].filter(Boolean).join(' → ')===label));
 return found.length===1?found[0]:null;
}

export async function applyFeishuClassification(recordId,{env,user,callClassification,apiFor}){
 if(env.OWNER_ID!==user||env.FINANCE_SOURCE_AGENT!=='feishu_category')return {status:'forbidden'};
 if(typeof recordId!=='string'||!/^rec[A-Za-z0-9]+$/.test(recordId))return {status:'failed',code:'invalid_record'};
 const bindings=JSON.parse(env.FINANCE_DISPLAY_TABLE_IDS||'{}');
 if(!/^tbl[A-Za-z0-9]+$/.test(bindings.activities||''))return {status:'setup_required'};
 const api=apiFor??client({appToken:env.FEISHU_APP_TOKEN,getToken:()=>getFeishuToken(env,user),fetchImpl:env.FINANCE_FETCH||fetch});
 const path=api.tablesPath+'/'+bindings.activities+'/records/'+recordId;
 const {record}=await api.request(path);
 const fields=record?.fields;
 if(!fields||record.record_id!==recordId)return {status:'failed',code:'invalid_record'};
 let owner;
 try{owner=JSON.parse(text(fields.正文));}catch{return {status:'failed',code:'invalid_projection'};}
 const key=text(fields.记录键);
 const version=Number(fields.流水版本);
 if(owner?.owner_id!==user||owner.projection!==true||!key.startsWith('activity:')||
    text(fields.收支类型)!=='expense'||text(fields.统计层级)!=='detail'||!Number.isSafeInteger(version)||version<1){
  return {status:'failed',code:'invalid_projection'};
 }
 const choice=text(fields[choices]);
 if(!choice)return {status:'completed',code:'no_selection'};
 const prefs=await callClassification('get_finance_classification_preferences',{});
 if(prefs.status!=='completed')return prefs;
 const category=selectedCategory(prefs.categories??[],choice);
 if(!category)return {status:'failed',code:'unknown_category',message:'请从可用的二级分类重新选择。'};
 const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify([recordId,key,version,category.id])));
 const request_id='feishu-category-'+Array.from(new Uint8Array(bytes),n=>n.toString(16).padStart(2,'0')).slice(0,20).join('');
 const result=await callClassification('classify_finance_entries',{request_id,items:[
  {record_key:key.slice('activity:'.length),expected_version:version,category_id:category.id,learn:'default'}
 ]});
 const label=result.status==='completed'?'已保存':result.code==='version_conflict'?'版本已变化，请查看网页最新分类':
  ['busy','unknown'].includes(result.status)?'待处理，请按原请求号核对':'保存失败，请重新选择';
 try{
  const {record:recent}=await api.request(path);
  if(text(recent?.fields?.[choices])===choice)await api.request(path,{method:'PUT',json:{fields:{[progress]:label}}});
 }catch{
  return {...result,feishu_status:'pending'};
 }
 return result;
}

export async function setupFeishuClassification(env,user,{apiFor}={}){
 const token=env.FINANCE_CATEGORY_WORKFLOW_TOKEN,siteToken=env.FINANCE_CATEGORY_SITES_ACCESS;
 if(!token||!siteToken||!env.FINANCE_CATEGORY_SITE_ORIGIN)return {status:'setup_required',code:'classification_workflow_credentials'};
 const origin=new URL(env.FINANCE_CATEGORY_SITE_ORIGIN);
 if(origin.protocol!=='https:'||!origin.hostname.endsWith('.chatgpt.site')||origin.username||origin.password||origin.pathname!=='/')throw Error('classification_origin_invalid');
 const api=apiFor??client({appToken:env.FEISHU_APP_TOKEN,getToken:()=>getFeishuToken(env,user),fetchImpl:env.FINANCE_FETCH||fetch});
 const endpoint='/base/v3/bases/'+env.FEISHU_APP_TOKEN+'/workflows';
 const title='财务·人工选择分类';
 const first=await api.request(endpoint);
 const rows=first.items??first.workflows??[];
 let existing=rows.find(row=>(row.title??row.name)===title);
 const textValue=value=>({value_type:'text',value});
 const header=(key,value)=>({key,value:[textValue(value)]});
 if(!existing){
  const form={
   client_token:'finance-expense-category-v1',title,
   steps:[
    {id:'choice_changed',title:'分类选择变化',type:'SetRecordTrigger',next:'classify',data:{
     table_name:'收支分析明细',field_watch_info:[{field_name:choices,operator:'isNotEmpty'}],
     trigger_control_list:[],condition_list:null
    }},
    {id:'classify',title:'应用该行的分类',type:'HTTPClientAction',next:null,data:{
     method:'POST',url:[textValue(new URL('/agent/mcp',origin).href)],
     headers:[header('Content-Type','application/json'),header('X-Finance-Client-Id','feishu_category'),
      header('Authorization','Bearer '+token),header('OAI-Sites-Authorization','Bearer '+siteToken)],
     body_type:'raw',
     raw_body:[
      textValue('{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"apply_finance_feishu_classification","arguments":{"record_id":"'),
      {value_type:'ref',value:'$.choice_changed.recordId'},textValue('"}}}')
     ],response_type:'none'
    }}
   ]
  };
  const created=await api.request(endpoint,{method:'POST',json:form});
  existing=created.workflow??created;
 }
 const id=existing.id??existing.workflow_id;
 if(!/^wkf[A-Za-z0-9]+$/.test(id??''))return {status:'unknown',code:'workflow_id_unverified'};
 if(!['enabled','enable','active'].includes(existing.status))await api.request(endpoint+'/'+id+'/enable',{method:'PATCH'});
 const verified=await api.request(endpoint+'/'+id);
 const workflow=verified.workflow??verified;
 return {status:['enabled','enable','active'].includes(workflow.status)?'completed':'unknown',workflow_id:id};
}

export async function syncFeishuCategoryOptions(env,user,categories){
 const fieldId=env.FINANCE_CATEGORY_SELECT_FIELD_ID;
 if(!fieldId)return 'not_configured';
 if(env.OWNER_ID!==user||!/^fld[A-Za-z0-9]+$/.test(fieldId))throw Error('classification_field_invalid');
 const table=JSON.parse(env.FINANCE_DISPLAY_TABLE_IDS||'{}').activities;
 if(!/^tbl[A-Za-z0-9]+$/.test(table??''))throw Error('classification_table_invalid');
 const api=client({appToken:env.FEISHU_APP_TOKEN,getToken:()=>getFeishuToken(env,user),fetchImpl:env.FINANCE_FETCH||fetch});
 const path=api.tablesPath+'/'+table+'/fields/'+fieldId;
 const {field}=await api.request(path);
 if(field?.field_name!==choices||field.type!==3||!Array.isArray(field.property?.options))throw Error('classification_field_unverified');
 const parents=new Map(categories.filter(c=>!c.parent_id&&c.enabled!==false).map(c=>[c.id,c.name]));
 const values=categories.filter(c=>c.enabled!==false&&parents.has(c.parent_id)).map(c=>parents.get(c.parent_id)+' → '+c.name);
 const oldNames=new Set(field.property.options.map(option=>option.name));
 const additions=[...new Set(values)].filter(name=>!oldNames.has(name)).map(name=>({name}));
 if(additions.length){
  await api.request(path,{method:'PUT',json:{field_name:choices,type:3,
   property:{...field.property,options:[...field.property.options,...additions]}}});
 }
 return 'completed';
}
