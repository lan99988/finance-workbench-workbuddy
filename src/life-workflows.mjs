import {LIFE_SCHEMAS} from './life-schema.mjs';
import {shanghaiToday} from './calendar.mjs';
export async function ensureLifeWorkflows(store,env){
 const origin=env.FINANCE_WORKFLOW_SITE_ORIGIN;
 if(!env.FINANCE_WORKFLOW_TOKEN||!env.FINANCE_SITES_SERVICE_ACCESS||
   typeof origin!=='string'||!/^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)*\.chatgpt\.site\/?$/i.test(origin)){
  return {status:'setup_required',message:'请配置自动工作流的私人站点地址和凭据'};
 }
 const base=`/base/v3/bases/${env.FEISHU_APP_TOKEN}/workflows`,listing=await store.api.request(base),existing=listing.items||listing.workflows||[];
 const definitions=LIFE_SCHEMAS.filter(s=>!['events','metrics','costs'].includes(s.key)).map(s=>({key:s.key,title:`财务生活·${s.name}输入后刷新`,trigger:{id:'input',type:'ChangeRecordTrigger',next:'refresh',data:{table_name:s.name,trigger_control_list:[],condition_list:[{conjunction:'and',conditions:[{field_name:'名称',operator:'isNotEmpty'}]}]}}}));
 definitions.push({key:'daily',title:'财务生活·每日00:10更新',trigger:{id:'timer',type:'TimerTrigger',next:'refresh',data:{rule:'DAILY',start_time:shanghaiToday(new Date(Date.now()+86_400_000))+' 00:10',is_never_end:true}}});
 const actions={id:'refresh',type:'HTTPClientAction',next:null,data:{method:'POST',url:[{value_type:'text',value:new URL('/agent/mcp',origin).href}],headers:[{key:'Content-Type',value:[{value_type:'text',value:'application/json'}]},{key:'Authorization',value:[{value_type:'text',value:`Bearer ${env.FINANCE_WORKFLOW_TOKEN}`}]},{key:'OAI-Sites-Authorization',value:[{value_type:'text',value:`Bearer ${env.FINANCE_SITES_SERVICE_ACCESS}`}]},{key:'X-Finance-Client-Id',value:[{value_type:'text',value:'feishu_workflow'}]}],body_type:'raw',raw_body:[{value_type:'text',value:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'sync_finance_life',arguments:{request_id:'workbuddy-workflow-refresh'}}})}],response_type:'json',response_value:JSON.stringify({jsonrpc:'2.0',id:1,result:{structuredContent:{status:'completed'}}})}};
 const configured=[];let created=0;
 for(const d of definitions){
  const old=existing.find(w=>(w.title||w.name)===d.title);let id=old?.id||old?.workflow_id;
  if(!id){if(created>=2)continue;const r=await store.api.request(base,{method:'POST',json:{client_token:`finance-life-v1-${d.key}`,title:d.title,steps:[d.trigger,actions]}});id=r.workflow_id||r.id||r.workflow?.id||r.workflow?.workflow_id;if(!id)throw Error('workflow_id_missing');created++;}
  if(!old||!['enabled','enable','active'].includes(String(old.status)))await store.api.request(`${base}/${id}/enable`,{method:'PATCH'});
  configured.push({id,title:d.title});
 }
 return {status:configured.length===definitions.length?'completed':'in_progress',configured,total:definitions.length,message:'创建与启用不等于运行成功；需核验实际触发结果'};
}
