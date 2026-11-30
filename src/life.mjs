import {getFeishuToken} from './auth.mjs';
import {client,FeishuAdapter} from './feishu.mjs';
import {callFinanceTool,downloadChatGPTFile} from './service.mjs';
import {LIFE_SCHEMAS,allFields} from './life-schema.mjs';
import {requireValue,validateLife,text,stable,hash,itemStats,goalStats,splitTime,day} from './life-domain.mjs';
import {shanghaiToday} from './calendar.mjs';
import {parseMoney} from './domain.mjs';
import {ensureLifeWorkflows} from './life-workflows.mjs';
const shape={type:'object',additionalProperties:true},str={type:'string'};
const tool=(name,description,properties,required=[],write=false)=>({name,description,inputSchema:{type:'object',properties,required,additionalProperties:false},annotations:{readOnlyHint:!write,destructiveHint:false,openWorldHint:write}});
export const lifeTools=[
 tool('manage_finance_life','登记或更正物品、使用、冷静池、情绪、时间、收藏、目标或复盘。module=items/usages/allocations/decisions/moods/time/goals/walls/reports；金额用十进制字符串。更正须record_id及expected_version。物品不自动产生消费。先get_finance_life获取字段说明。',{request_id:str,module:str,record_id:str,expected_version:{type:'integer'},data:shape,files:{type:'array',maxItems:3,items:{type:'object',properties:{download_url:{type:'string'},file_id:{type:'string'},file_name:{type:'string'},mime_type:{type:'string'}},required:['download_url','file_id']}},void:{type:'boolean'}},['request_id','module'],true),
 tool('get_finance_life','分页读取个人生活管理记录及字段说明，最多100条；默认不包含私人备注。模块为items/usages/allocations/decisions/moods/time/goals/walls/reports。',{module:str,cursor:str,limit:{type:'integer'},include_private:{type:'boolean'}},['module']),
 tool('get_finance_analysis','按期间读取全部有效消费和生活记录，单页最多100条，has_more时继续cursor；返回统一分析依据版本。不要从缺失记录推断消费习惯。',{start:str,end:str,scope:{type:'string',enum:['个人','共同','全部']},cursor:str,limit:{type:'integer'},include_private:{type:'boolean'}},['start','end']),
 tool('sync_finance_life','校验飞书手动新增修改，追加历史并刷新物品、目标和生活汇总。若不确定先get_finance_life_request核对同一请求；不重放资金流水。',{request_id:str},['request_id'],true),
 tool('get_finance_life_request','读取原生活管理任务处理状态；unknown时只核对原编号。',{request_id:str},['request_id']),
 tool('get_finance_source_images','读取指定生活记录的原图，最多3张，直接返回图片内容供识别；不向模型暴露鉴权或临时下载URL。',{module:str,record_id:str},['module','record_id'])
];
lifeTools[0]._meta={'openai/fileParams':['files']};
export const isLifeTool=name=>lifeTools.some(t=>t.name===name);
export function createLifeStore(env,user){
 requireValue(user===env.OWNER_ID,'无权访问当前私人账本');
 let bindings;try{bindings=JSON.parse(env.FINANCE_LIFE_TABLE_IDS||'{}')}catch{throw new TypeError('生活表绑定无效')}
 requireValue(LIFE_SCHEMAS.every(s=>/^tbl[A-Za-z0-9]+$/.test(bindings[s.key]||''))&&new Set(Object.values(bindings)).size===LIFE_SCHEMAS.length,'尚未配置生活管理表');
 const api=client({appToken:env.FEISHU_APP_TOKEN,getToken:()=>getFeishuToken(env,user),fetchImpl:env.FINANCE_FETCH||fetch});
 const path=m=>{requireValue(LIFE_SCHEMAS.some(s=>s.key===m),'未知表');return `${api.tablesPath}/${bindings[m]}/records`};
 async function write(m,id,fields){
  const phase=m+(id?':update':':create');
  await requireProjectionWrite(env,phase);
  const context=env.FINANCE_WRITE_CONTEXT;
  const evidence={module:m,record_id:id??null,body_hash:await hash(fields)};
  const {record}=await api.request(id?path(m)+'/'+id:path(m),{
   method:id?'PUT':'POST',json:{fields},
   beforeSend:context && (()=>context.beforeWrite(phase,evidence))
  });
  if(!/^rec[A-Za-z0-9]+$/.test(record?.record_id)||id&&record.record_id!==id){
   throw Object.assign(Error('life_record_unverified'),{kind:'unknown'});
  }
  if(context)await context.confirmWrite(phase,{...evidence,record_id:record.record_id});
  return record;
 }
 return {bindings,api,async list(m){let cursor='',rows=[],seen=new Set();do{const d=await api.request(path(m)+`?page_size=500${cursor?'&page_token='+encodeURIComponent(cursor):''}`);requireValue(Array.isArray(d.items)||(d.items==null&&d.has_more===false&&d.total===0),'记录响应格式无效');rows.push(...(d.items||[]));if(!d.has_more)break;requireValue(d.page_token&&!seen.has(d.page_token),'分页不完整');cursor=d.page_token;seen.add(cursor);}while(true);return rows;},async get(m,id){requireValue(/^rec[A-Za-z0-9]+$/.test(id),'记录编号无效');return (await api.request(path(m)+'/'+id)).record;},async create(m,fields){return write(m,null,fields);},async update(m,id,fields){return write(m,id,fields);}};
}
function decode(m,row){const s=LIFE_SCHEMAS.find(s=>s.key===m),d={record_id:row.record_id};for(const f of allFields(s)){let v=text(row.fields?.[f.name]);if(v==null||v==='')continue;if(f.type==='date')v=new Date(Number(v)+8*3600000).toISOString().slice(0,10);if(f.type==='datetime')v=new Date(Number(v)).toISOString();if(f.type==='money')v=Number(v).toFixed(2);if(f.type==='boolean'){requireValue([true,false,'true','false'].includes(v),'开关字段格式无效');v=v===true||v==='true';}if(f.type==='boolean'&&typeof v==='string'){requireValue(['true','false'].includes(v),'开关字段格式无效');v=v==='true';}if(['integer','number'].includes(f.type)){v=Number(v);requireValue(Number.isFinite(v),'数值字段格式无效');}d[f.key]=v;}return d;}
function encode(m,data,computed=false){const s=LIFE_SCHEMAS.find(s=>s.key===m),fields={};for(const [k,v]of Object.entries(data)){const f=allFields(s).find(f=>f.key===k);requireValue(f,'未知字段');if(!computed)requireValue(!s.computed.includes(f),'计算字段只读');fields[f.name]=v==null?null:f.type==='money'?parseMoney(v)/100:f.type==='date'?Date.parse(v+'T00:00:00+08:00'):f.type==='datetime'?Date.parse(v):v;}return fields;}
const inputs=(m,d)=>Object.fromEntries(LIFE_SCHEMAS.find(s=>s.key===m).fields.filter(f=>f.type!=='attachment'&&d[f.key]!==undefined).map(f=>[f.key,d[f.key]]));
const clean=(r,privateNotes=false)=>{const c={...r};if(!privateNotes)delete c.note;return c;};
const matchesFields=(actual,desired)=>Object.entries(desired).every(([k,v])=>{const a=text(actual[k]);if(v==null)return a==null||a===''||Array.isArray(a)&&a.length===0;if(typeof v==='number')return a!=null&&a!==''&&Number.isFinite(Number(a))&&Number(a)===v;if(typeof v==='boolean')return a===v||a===String(v);return stable(a)===stable(v);});
async function requestEvent(store,id){const matches=(await store.list('events')).filter(r=>text(r.fields.请求编号)===id);requireValue(matches.length<=1,'任务编号重复，需人工核对');if(!matches.length)return null;const row=matches[0];let event;try{event=JSON.parse(text(row.fields.处理正文))}catch{throw new TypeError('任务正文损坏')}return {...event,_record_id:row.record_id};}
async function saveEvent(store,event){const body={...event};delete body._record_id;const fields={请求编号:event.request_id,状态:event.status,处理正文:JSON.stringify(body)};const row=event._record_id?await store.update('events',event._record_id,fields):await store.create('events',fields);event._record_id=row.record_id;return event;}
async function listModule(store,m){return (await store.list(m)).map(r=>decode(m,r));}
async function applyAdjustment(d,env,user){
 const adapter=new FeishuAdapter({appToken:env.FEISHU_APP_TOKEN,tableIds:JSON.parse(env.FEISHU_TABLE_IDS),getToken:()=>getFeishuToken(env,user),fetchImpl:env.FINANCE_FETCH||fetch});
 const rows=(await adapter.listRecords('flows')).map(r=>{try{return JSON.parse(text(r.fields.正文))}catch{return null}}).filter(r=>r?.record_key===d.flow_key&&!r.void).sort((a,b)=>b.version-a.version);
 const old=rows[0];requireValue(old,'找不到对应有效收支，请核对记录键');const x=old.data;
 const replacement={kind:'activity',account_id:x.account_id,record_key:old.record_key,amount:d.amount??(x.amount_minor/100).toFixed(2),type:x.kind,granularity:x.granularity||'detail',...(x.mode==='detail'?{occurred_at:d.occurred_at||x.date}:{period_start:x.start,period_end:x.end,coverage_id:x.coverage_id,detail_complete:x.detail_complete}),...(x.category?{category:x.category}:{}),...(x.name?{name:x.name}:{}),...(x.purpose?{purpose:x.purpose}:{}),...(x.merchant?{merchant:x.merchant}:{}),...(x.channel?{channel:x.channel}:{})};
 if(d.category)replacement.category=d.category;if(d.purpose)replacement.purpose=d.purpose;if(d.channel)replacement.channel=d.channel;
 const request_id=`life-adjust-${(await hash([d.id,d.version])).slice(0,40)}`;
 const context=env.FINANCE_WRITE_CONTEXT?.scope('correct_finance_record',request_id);
 const r=await callFinanceTool('correct_finance_record',{request_id,table:'flows',record_key:d.flow_key,reason:d.reason,replacement},{...env,FINANCE_WRITE_CONTEXT:context},user);
 if(r.status==='unknown')throw Object.assign(Error('adjustment_unverified'),{kind:'unknown'});
 requireValue(['completed','succeeded','needs_review'].includes(r.status),'收支更正尚未确认；请核对原更正批次');return {result:`已生成更正历史；批次${request_id}`};
}
async function financial(env,user){const d=await callFinanceTool('get_finance_dashboard',{},env,user);requireValue(d.status==='completed','资金账本暂时无法读取');return d;}
function financialActivities(d){return d.projection_rows.filter(r=>r.table==='activities'&&r.fields.纳入统计==='是').map(r=>({id:r.record_key,flow_key:r.record_key.replace(/^activity:/,''),type:r.fields.收支类型,amount_minor:r.fields.金额分,date:r.fields.日期||null,start:r.fields.期间起||null,end:r.fields.期间止||null,granularity:r.fields.统计层级,category:r.fields.分类,merchant:r.fields.商户用途,ownership:r.fields.个人公有,account_id:r.fields.账户编号,channel:r.fields.支付渠道,source:r.fields.原图来源}));}
async function validateRelations(store,m,data,record_id,env,user){
 if(['usages','allocations','decisions'].includes(m)&&data.item_id){const items=await listModule(store,'items'),item=items.find(x=>x.id===data.item_id&&x.processing!=='已撤销');requireValue(item,'关联物品不存在');if(m==='usages')requireValue(data.used_at>=item.bought_at&&(!item.retired_at||data.used_at<=item.retired_at),'使用日期超出持有期间');}
 if(m==='allocations'){
  const d=await financial(env,user),flow=financialActivities(d).find(r=>r.flow_key===data.flow_key);requireValue(flow&&flow.date,'费用须关联已纳入统计的逐笔收支');
  requireValue(({付款:'expense',退款:'refund',处置回款:'income'})[data.type]===flow.type,'费用类型与收支性质不符');
  const other=(await listModule(store,'allocations')).filter(a=>a.record_id!==record_id&&a.flow_key===data.flow_key&&a.processing!=='已撤销');requireValue(other.reduce((n,a)=>n+parseMoney(a.amount),parseMoney(data.amount))<=flow.amount_minor,'分摊金额超过原收支金额');
 }
 if(m==='items'&&['退役','已出售'].includes(data.status)){const uses=(await listModule(store,'usages')).filter(u=>u.item_id===data.id&&u.processing!=='已撤销');requireValue(!uses.some(u=>u.used_at>data.retired_at),'退役之后仍有使用记录，请先核对');}
 if(m==='reports'&&data.content)requireValue(data.analysis_id&&data.evidence&&data.coverage,'报告须保留分析依据版本、记录编号和覆盖说明');
}
async function mutate(store,args,env,user){
 const {module:m,request_id}=args;requireValue(typeof request_id==='string'&&/^[A-Za-z0-9_-]{8,160}$/.test(request_id),'请求编号无效');
 const fingerprint=await hash({...args,files:args.files?.map(({file_id,file_name,mime_type})=>({file_id,file_name,mime_type}))});let event=await requestEvent(store,request_id);if(event){requireValue(event.fingerprint===fingerprint,'同一请求编号内容冲突');if(event.status==='completed')return {...event.result,replayed:true};}
 requireValue(LIFE_SCHEMAS.some(s=>s.key===m)&&!['costs','metrics','events'].includes(m),'模块不可手动写入');
 let existing=args.record_id?decode(m,await store.get(m,args.record_id)):null;
 if(!event){
  if(existing)requireValue(Number.isInteger(args.expected_version)&&args.expected_version===(existing.version||0),`记录已变化，请先读取最新版本（请求${args.expected_version??'未提供'}，当前${existing.version||0}）`);
  requireValue(!args.void||existing,'撤销须指向已有记录');
  const data=args.void?inputs(m,existing):validateLife(m,{...(existing?inputs(m,existing):{}),...args.data});
  await validateRelations(store,m,data,args.record_id,env,user);
  const id=existing?.id||`${m}-${(await hash([user,request_id])).slice(0,24)}`;
  event={request_id,fingerprint,status:'pending',module:m,target:args.record_id||null,before:existing,data:{...data,id,version:(existing?.version||0)+1,processing:args.void?'已撤销':'已保存',error:null,updated:new Date().toISOString()},source:env.FINANCE_SOURCE_AGENT||'chatgpt'};
  await saveEvent(store,event);
 }
 if(args.files?.length){
  requireValue(m==='items'&&args.files.length<=3,'物品图片最多3张');event.attachments||=[];
  const adapter=new FeishuAdapter({appToken:env.FEISHU_APP_TOKEN,tableIds:JSON.parse(env.FEISHU_TABLE_IDS),getToken:()=>getFeishuToken(env,user),fetchImpl:env.FINANCE_FETCH||fetch});
  for(let i=event.attachments.length;i<args.files.length;i++){const f=args.files[i];let file;if(f.source==='agent_upload'){requireValue(env.FINANCE_SOURCE_AGENT==='workbuddy'&&env.AGENT_UPLOADS?.has(f.file_id),'缺少匹配的认证原图');const local=env.AGENT_UPLOADS.get(f.file_id);file={name:local.name,blob:local.blob};}else file=await downloadChatGPTFile(f,env.FINANCE_FETCH||fetch);const context=env.FINANCE_WRITE_CONTEXT,phase='item:attachment';const evidence={index:i,file_id:f.file_id};const checkpoint=context&&{before:()=>context.beforeWrite(phase,evidence),confirmed:proof=>context.confirmWrite(phase,{...evidence,file_token:proof.file_token})};event.attachments.push(...await adapter.uploadAttachments([file],checkpoint));await saveEvent(store,event);}
 }
 const encoded=encode(m,event.data);if(event.attachments?.length)encoded.图片=event.attachments;
 const rows=await listModule(store,m),matches=rows.filter(r=>r.id===event.data.id);requireValue(matches.length<=1,'业务编号重复');existing=matches[0]||existing;
 if(existing&&existing.version===event.data.version){requireValue(stable(inputs(m,existing))===stable(inputs(m,event.data))&&existing.processing===event.data.processing,'相同版本内容冲突');}
 else{
  if(existing)requireValue((existing.version||0)===(event.before?.version||0),'并发变更，停止覆盖');
  const row=existing?await store.update(m,existing.record_id,encoded):await store.create(m,encoded);event.target=row.record_id;
 }
 event.status='completed';event.result={status:'completed',request_id,module:m,record_id:event.target||existing.record_id,id:event.data.id,version:event.data.version,source:'feishu',sync:{status:'pending',message:'请执行sync_finance_life刷新计算字段；事实已保存'}};await saveEvent(store,event);return event.result;
}
function dirtyLifeCount(raw, history, module){
 if(['costs','metrics'].includes(module))return raw.filter(d=>d.processing!=='已保存').length;
 const versions=new Map();
 for(const e of history){
  if(e?.module!==module||!e.data||e.status!=='completed')continue;
  const old=versions.get(e.data.id);
  if(!old||old.version<e.data.version)versions.set(e.data.id,e.data);
 }
 return raw.filter(d=>{
  const previous=versions.get(d.id);
  return d.processing!=='已保存'||!previous||stable(inputs(module,d))!==stable(inputs(module,previous));
 }).length;
}
const lifeHistory=async store=>(await store.list('events')).map(r=>{
 try{return JSON.parse(text(r.fields.处理正文));}catch{return null;}
});
async function visibleItemRows(raw,env,user){
 if(!env.FINANCE_STATEMENT_TABLE_IDS)return raw;
 const {getAutomaticItems}=await import('./statement-tools.mjs');
 const auto=await getAutomaticItems(env,user), existing=new Set(raw.map(row=>row.id));
 return [...raw,...auto.filter(item=>!existing.has(item.id)).map(item=>({
  ...item,record_id:item.record_id??item.id,management_level:item.management_level??item.grade
 }))];
}
export async function readLifeWorkbenchModules(modules,env,user){
 requireValue(modules.every(m=>['items','goals','decisions','reports'].includes(m)),'模块不可查询');
 const store=createLifeStore(env,user);
 const history=await lifeHistory(store);
 return Object.fromEntries(await Promise.all(modules.map(async module=>{
  const raw=(await listModule(store,module)).filter(d=>d.processing!=='已撤销');
  const pending_count=dirtyLifeCount(raw,history,module);
  const visible=module==='items'?await visibleItemRows(raw,env,user):raw;
  const records=visible.map(d=>clean(d)).sort((a,b)=>a.record_id.localeCompare(b.record_id));
  return [module,{status:'completed',records,has_more:false,sync_required:pending_count>0,pending_count}];
 })));
}
async function page(records,args){const limit=args.limit??100;requireValue(Number.isInteger(limit)&&limit>0&&limit<=100,'每页1至100条');const fingerprint=(await hash(records)).slice(0,20);let offset=0;if(args.cursor){const [h,n]=args.cursor.split(':');requireValue(h===fingerprint&&/^\d+$/.test(n),'数据已变化，请重新开始分页');offset=Number(n);requireValue(offset<=records.length,'分页游标无效');}const more=offset+limit<records.length;return {records:records.slice(offset,offset+limit),total:records.length,has_more:more,cursor:more?`${fingerprint}:${offset+limit}`:null};}
async function sync(store,args,env,user){
 const projectionOnly=env.FINANCE_LIFE_PROJECTION_ONLY===true, deferProjection=env.FINANCE_DEFER_LIFE===true&&!projectionOnly;
 requireValue(args.request_id,'同步请求编号必填');let event=await requestEvent(store,args.request_id);
 if(event?.status==='completed')return {...event.result,replayed:true};
 if(projectionOnly)requireValue(event&&['projection_ready','projection'].includes(event.stage)&&!event.attempt,'生活投影等待核对原处理步骤');
 if(deferProjection&&event?.stage==='projection_ready')return lifeProjectionQueued(event);
 if(!event){event={request_id:args.request_id,status:'pending',module:'sync',date:shanghaiToday(),stage:'adopt',cursor:0,source:env.FINANCE_SOURCE_AGENT||'chatgpt'};await saveEvent(store,event);}
 const modules=LIFE_SCHEMAS.filter(s=>!['costs','metrics','events'].includes(s.key)),data={};
 await Promise.all(modules.map(async s=>{data[s.key]=(await listModule(store,s.key)).filter(d=>d.processing!=='已撤销');}));
 // Each manual row is adopted through the same versioned mutation path. Computed fields never form input.
 const events=projectionOnly?[]:(await store.list('events')).map(r=>{try{return JSON.parse(text(r.fields.处理正文))}catch{return null}}).filter(e=>e?.status==='completed'&&e.data);
 const errors=projectionOnly?(event.errors||[]):[];
 if(!projectionOnly)for(const s of modules)for(const d of data[s.key]){
  try{
   const previous=events.filter(e=>e.module===s.key&&e.data.id===d.id).sort((a,b)=>b.data.version-a.data.version)[0];
   if(previous&&stable(inputs(s.key,previous.data))===stable(inputs(s.key,d))){if(d.processing==='待同步'){await store.update(s.key,d.record_id,{'处理状态':'已保存'});d.processing='已保存';}continue;}
   const normalized=validateLife(s.key,inputs(s.key,d)),request_id=`manual-${(await hash([s.key,d.record_id,normalized])).slice(0,40)}`;
   const result=await mutate(store,{module:s.key,request_id,record_id:d.record_id,expected_version:d.version||0,data:normalized},env,user);Object.assign(d,normalized,{id:result.id,version:result.version,processing:'已保存'});
  }catch(e){if(e.kind==='unknown')throw e;errors.push({module:s.key,record_id:d.record_id,message:e.safeMessage||'字段或关联无效，请核对'});await store.update(s.key,d.record_id,{'处理状态':'待核对','待核对说明':e.safeMessage||'字段或关联无效，请核对'});d.processing='待核对';}
 }
 const signature=await hash(Object.entries(data).sort(([a],[b])=>a.localeCompare(b)).map(([m,rs])=>[m,rs.map(d=>({record_id:d.record_id,id:d.id,version:d.version,...inputs(m,d)})).sort((a,b)=>a.record_id.localeCompare(b.record_id))]));
 const legacySignature=await hash(modules.map(s=>[s.key,data[s.key].map(d=>({record_id:d.record_id,id:d.id,version:d.version,...inputs(s.key,d)}))]));
 requireValue(!event.input_signature||event.input_signature===signature||event.input_signature===legacySignature,'同步期间输入已变化，已完成结果保留；请新建同步任务');event.input_signature=signature;
 if(deferProjection){
  for(const d of data.adjustments.filter(x=>x.processing==='已保存'&&!x.result?.startsWith('已生成'))){
   try{await store.update('adjustments',d.record_id,encode('adjustments',await applyAdjustment(d,env,user),true));}
   catch(e){
    if(e.kind==='unknown')throw e;
    errors.push({module:'adjustments',record_id:d.record_id,message:e.safeMessage||'更正尚未完成'});
    await store.update('adjustments',d.record_id,{'处理状态':'待核对','待核对说明':e.safeMessage||'更正尚未完成'});
   }
  }
  event.stage='projection_ready';event.errors=errors;await saveEvent(store,event);return lifeProjectionQueued(event);
 }
 event.stage='projection';await saveEvent(store,event);
 let step=0;const projections=[];
 const project=async(m,id,fields)=>{const index=step++;if(index>=(event.cursor||0))projections.push({module:m,record_id:id||null,fields,index});};
 const valid=m=>data[m].filter(d=>d.processing==='已保存'),today=event.date;
 if(!projectionOnly)for(const d of valid('adjustments')){if(d.result?.startsWith('已生成'))continue;try{const result=await applyAdjustment(d,env,user);await project('adjustments',d.record_id,encode('adjustments',result,true));}catch(e){errors.push({module:'adjustments',record_id:d.record_id,message:e.safeMessage||'更正尚未完成'});await project('adjustments',d.record_id,{'处理状态':'待核对','待核对说明':e.safeMessage||'更正尚未完成'});}}
 const finance=await financial(env,user),activities=financialActivities(finance);
 const allocations=valid('allocations').map(a=>({...a,date:activities.find(f=>f.flow_key===a.flow_key)?.date}));
 let currentDaily=0;
 for(const d of valid('items')){const c=itemStats(d,valid('usages'),today,allocations);if(!c)continue;const current=d.status==='在役'&&(!d.retired_at||d.retired_at>today);if(current)currentDaily+=c.daily_cost;c.warranty_state=d.warranty_at?(d.warranty_at<today?'已过保修期':Math.ceil((Date.parse(d.warranty_at)-Date.parse(today))/86400000)<=30?'30天内到期':'保修中'):'未提供';await project('items',d.record_id,encode('items',{...c,updated:new Date().toISOString()},true));}
 const oldCosts=await listModule(store,'costs');
 for(const c of oldCosts)if(!valid('items').some(d=>d.id===c.item_id))await project('costs',c.record_id,{'处理状态':'已撤销','更新时间':new Date().toISOString()});
 for(const d of valid('items')){const points=new Set([d.bought_at,today,d.retired_at,d.refund_at,...valid('usages').filter(u=>u.item_id===d.id).map(u=>u.used_at),...allocations.filter(a=>a.item_id===d.id).map(a=>a.date)].filter(x=>x&&x<=today));for(const at of [...points].sort()){const c=itemStats(d,valid('usages'),at,allocations);if(!c)continue;const id=`cost:${d.id}:${at}`,prior=oldCosts.find(x=>x.id===id),fields=encode('costs',{id,name:d.name,item_id:d.id,at,daily:c.daily_cost,unit:c.unit_cost,uses:c.uses,status:'有效',processing:'已保存',updated:new Date().toISOString()},true);if(prior)await project('costs',prior.record_id,fields);else await project('costs',null,fields);}}
 for(const d of valid('decisions'))await project('decisions',d.record_id,encode('decisions',{avoided:d.status==='避免支出'&&d.decided_at<=today&&d.planned!=null?parseMoney(d.planned)/100:0,decision_state:d.status!=='冷静中'?d.status:d.until<=today?'到期待决定':'冷静中'},true));
 for(const d of valid('goals'))await project('goals',d.record_id,encode('goals',goalStats(d,activities.filter(f=>f.date&&f.date>=d.start&&f.date<=d.end),valid('decisions'),today),true));
 for(const d of valid('walls')){const ids=(d.item_ids||'').split(/[\s,，、]+/).filter(Boolean),items=valid('items').filter(i=>ids.includes(i.id));await project('walls',d.record_id,encode('walls',{item_count:items.length,cost:items.reduce((n,i)=>n+parseMoney(i.price),0)/100},true));}
 for(const d of valid('reports')){let freshness='等待聊天AI分析';if(d.analysis_id){const latest=await analysis(store,{start:d.start,end:d.end,scope:d.scope||'全部',include_private:d.include_private===true,limit:1},env,user,{finance,life:data});freshness=latest.analysis_id===d.analysis_id?'依据仍有效':'依据已变化，待重新复盘';}await project('reports',d.record_id,{'依据状态':freshness});}
 const metrics=[['在役物品',valid('items').filter(d=>d.status==='在役').length,'件'],['在役物品日均成本',currentDaily,'元/天'],['避免计划支出',valid('decisions').filter(d=>d.status==='避免支出'&&d.decided_at<=today).reduce((n,d)=>n+(d.planned?parseMoney(d.planned):0),0)/100,'元'],['到期待决定',valid('decisions').filter(d=>d.status==='冷静中'&&d.until<=today).length,'件'],['习惯目标',valid('goals').filter(d=>d.status==='有效').length,'项'],['情绪记录',valid('moods').filter(d=>d.at<=today).length,'条'],['时间活动',valid('time').flatMap(splitTime).filter(t=>t.date<=today).reduce((n,t)=>n+t.duration,0),'分钟'],['待核对输入',errors.length,'条']];
 const oldMetrics=await listModule(store,'metrics');for(const [name,value,unit]of metrics){const old=oldMetrics.find(d=>d.name===name),fields=encode('metrics',{name,value,unit,scope:'已登记有效记录',status:'有效',detail:'未记录不等于没有发生；金额不并入金融资产',period:today,updated:new Date().toISOString(),processing:'已保存'},true);if(old)await project('metrics',old.record_id,fields);else await project('metrics',null,fields);}
 const deadline=Date.now()+18000;let wrote=0;
 for(let i=0;i<projections.length;){
  if(Date.now()>deadline&&wrote){await saveEvent(store,event);throw Object.assign(Error('yield'),{lifeYield:true,request_id:args.request_id});}
  const first=projections[i],mode=first.record_id?'batch_update':'batch_create',chunk=[];
  while(i<projections.length&&chunk.length<100&&projections[i].module===first.module&&Boolean(projections[i].record_id)===Boolean(first.record_id))chunk.push(projections[i++]);
  event.attempt={batch:chunk};await saveEvent(store,event);
  await requireProjectionWrite(env,first.module+':'+mode);
  const response=await store.api.request(`${store.api.tablesPath}/${store.bindings[first.module]}/records/${mode}`,{method:'POST',json:{records:chunk.map(p=>({...p.record_id?{record_id:p.record_id}:{},fields:p.fields}))}});
  if(!Array.isArray(response.records)||response.records.length!==chunk.length)throw Object.assign(Error('partial_projection'),{kind:'unknown'});
  event.cursor=chunk.at(-1).index+1;event.attempt=null;wrote+=chunk.length;await saveEvent(store,event);
 }
 event.status='completed';event.result={status:'completed',request_id:args.request_id,as_of:today,errors,sync:{status:'completed',updated_at:new Date().toISOString()},source:'feishu'};await saveEvent(store,event);return event.result;
}
function lifeProjectionQueued(event){
 return {status:'completed',request_id:event.request_id,errors:event.errors||[],sync:{status:'queued',kind:'life'}};
}
async function requireProjectionWrite(env,phase){
 if(env.FINANCE_PROJECTION_CAN_WRITE&&!await env.FINANCE_PROJECTION_CAN_WRITE(phase)){
  throw Object.assign(Error('projection_superseded'),{kind:'superseded'});
 }
}
export async function projectFinanceLife(env,user,requestId,canWrite){
 const projectEnv={...env,FINANCE_LIFE_PROJECTION_ONLY:true,FINANCE_PROJECTION_CAN_WRITE:canWrite};
 try{return await sync(createLifeStore(projectEnv,user),{request_id:requestId},projectEnv,user);}
 catch(e){
  return {status:e.lifeYield?'in_progress':e.kind==='unknown'?'unknown':e.kind==='superseded'?'superseded':'failed'};
 }
}
async function analysis(store,args,env,user,context={}){
 day(args.start);day(args.end);requireValue(args.start<=args.end,'分析期间无效');const finance=context.finance||await financial(env,user),scope=args.scope||'全部',all=[],pending_life_records=[];
 for(const f of financialActivities(finance)){const belongs=f.date?f.date>=args.start&&f.date<=args.end:f.start<args.end&&f.end>=args.start;if(belongs&&(scope==='全部'||f.ownership===scope))all.push({module:'activities',...f});}
 for(const m of ['items','usages','decisions','moods','time','goals'])for(const d of context.life?.[m]||await listModule(store,m)){
  if(m==='time'&&d.processing==='已保存'){const parts=splitTime(d).filter(p=>p.date>=args.start&&p.date<=args.end);if(parts.length)all.push({module:m,...clean(d,args.include_private===true),duration_in_period:parts.reduce((n,p)=>n+p.duration,0),period_parts:parts});continue;}
  if(d.processing!=='已保存'){if(d.processing!=='已撤销')pending_life_records.push({module:m,record_id:d.record_id,status:d.processing||'待同步'});continue;}const date=d.used_at||d.at||d.bought_at||d.decided_at||d.started_at?.slice(0,10)||d.start;if(date&&date>args.end)continue;if(['usages','moods','time'].includes(m)&&date<args.start)continue;
  if(scope!=='全部'&&m==='items'&&d.ownership!==scope)continue;if(scope!=='全部'&&m==='goals'&&d.scope!==scope&&d.scope!=='全部')continue;
  all.push({module:m,...clean(d,args.include_private===true)});
 }
 all.sort((a,b)=>(a.module+':'+a.id).localeCompare(b.module+':'+b.id));
 const analysis_id=await hash({start:args.start,end:args.end,scope,include_private:args.include_private===true,all:all.map(r=>{const x={...r};delete x.updated;for(const f of LIFE_SCHEMAS.find(s=>s.key===r.module)?.computed||[])delete x[f.key];return x;})}),result=await page(all,args);
 return {status:'completed',...result,analysis_id,pending_life_records,sync_required:pending_life_records.length>0,range:{start:args.start,end:args.end,scope},coverage:finance.coverage,open_questions:finance.review_count,financial_summary:finance.month,summary_period:finance.as_of.slice(0,7),warning:'月度小计仅适用summary_period；自定义期间须依据分页记录统计。仅分析提供的数据，不从用途不明推断浪费，不把情绪相关性说成因果。',source:'feishu'};
}
async function sourceImages(store,args,env,user){
 requireValue(['items'].includes(args.module),'当前图片读取支持物品清单');const row=await store.get(args.module,args.record_id),images=[];
 for(const file of (row.fields.图片||[]).slice(0,3)){
  requireValue(/^[A-Za-z0-9_-]+$/.test(file.file_token),'附件编号无效');
  const token=await getFeishuToken(env,user),r=await (env.FINANCE_FETCH||fetch)(`https://open.feishu.cn/open-apis/drive/v1/medias/${file.file_token}/download`,{headers:{Authorization:`Bearer ${token}`},redirect:'manual',signal:AbortSignal.timeout(20000)});
  requireValue(r.ok&&!r.redirected,'附件暂不可读取，原图仍保存在飞书');const type=(r.headers.get('content-type')||'').split(';')[0];requireValue(['image/png','image/jpeg','image/webp'].includes(type),'附件须为PNG/JPEG/WEBP');
  const reader=r.body.getReader(),chunks=[];let size=0;while(true){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>12*1024*1024){await reader.cancel();throw new TypeError('原图超过12MiB')}chunks.push(value);}const bytes=new Uint8Array(size);let offset=0;for(const c of chunks){bytes.set(c,offset);offset+=c.length;}let binary='';for(let i=0;i<bytes.length;i+=8192)binary+=String.fromCharCode(...bytes.subarray(i,i+8192));images.push({type:'image',mimeType:type,data:btoa(binary)});
 }
 return {status:images.length?'completed':'needs_review',message:images.length?'已读取飞书原图':'未找到原图，请补充图片',images};
}
export async function callLifeTool(name,args,env,user){try{const store=createLifeStore(env,user);
 if(name==='get_finance_life_request'){
  const event=await requestEvent(store,args.request_id);let verified=false;
  if(event?.status==='completed'){if(event.data){const current=decode(event.module,await store.get(event.module,event.result.record_id));verified=current.version>=event.data.version&&current.id===event.data.id;}else verified=event.module==='sync';}
  if(event?.status==='pending'&&event.attempt&&env.DB){const guard=await env.DB.prepare('SELECT request_id,status FROM finance_write_guards WHERE user_id=?').bind(user).first();if(guard?.status==='unknown'&&guard.request_id===args.request_id){const attempts=event.attempt.batch||[event.attempt];verified=true;for(const a of attempts){const rs=a.record_id?[await store.get(a.module,a.record_id)]:await store.list(a.module);if(!rs.some(r=>matchesFields(r.fields,a.fields))){verified=false;break;}}}}
  return event?{status:event.status,verified,request_id:event.request_id,stage:event.stage,result:event.result}:{status:'not_found',request_id:args.request_id};
 }
 if(name==='get_finance_life'){
  const schema=LIFE_SCHEMAS.find(s=>s.key===args.module);requireValue(schema&&schema.key!=='events','模块不可查询');
  const raw=(await listModule(store,args.module)).filter(d=>d.processing!=='已撤销');
  const history=['costs','metrics'].includes(args.module)?[]:await lifeHistory(store);
  const dirty=dirtyLifeCount(raw,history,args.module);
  const visible=args.module==='items'?await visibleItemRows(raw,env,user):raw;
  const records=visible.map(d=>clean(d,args.include_private===true)).sort((a,b)=>a.record_id.localeCompare(b.record_id));
  return {status:'completed',...(await page(records,args)),sync_required:dirty>0,pending_count:dirty,fields:schema.fields.filter(f=>args.include_private||f.key!=='note').map(f=>({key:f.key,label:f.name,type:f.type})),source:'feishu'};
 }
 if(name==='get_finance_analysis')return await analysis(store,args,env,user);
 if(name==='get_finance_source_images')return await sourceImages(store,args,env,user);
 if(name==='sync_finance_life'){
  let workflows;
  if(env.FINANCE_SOURCE_AGENT!=='feishu_workflow'&&env.FINANCE_WORKFLOW_TOKEN){try{workflows=await ensureLifeWorkflows(store,env);}catch(e){workflows={status:'setup_required',code:e.kind||'workflow_configuration',upstream_code:e.code||e.diagnostic?.code,http_status:e.status||e.diagnostic?.status,message:'自动工作流尚未接通；手动保存和刷新继续可用。'};}}
  if(env.FINANCE_SOURCE_AGENT==='feishu_workflow'){const snapshot=[];for(const s of LIFE_SCHEMAS.filter(s=>!['costs','events','metrics'].includes(s.key)))snapshot.push([s.key,(await listModule(store,s.key)).map(d=>({record_id:d.record_id,processing:d.processing==='已撤销'?'已撤销':null,...inputs(s.key,d)}))]);args={request_id:`workflow-${(await hash([shanghaiToday(),snapshot])).slice(0,48)}`};}
  return {...await sync(store,args,env,user),...(workflows?{workflows}:{})};
 }
 if(name==='manage_finance_life')return await mutate(store,args,env,user);
 throw new TypeError('未知生活工具');
 }catch(e){if(e.lifeYield)return {status:'in_progress',request_id:e.request_id,message:'已保存处理进度；沿用原编号继续同步。'};return {status:e.kind==='unknown'?'unknown':e.kind==='authentication'?'setup_required':'failed',code:e.code||'life_operation_failed',message:e.safeMessage||'操作未完成，请核对输入、授权及原任务；不换编号盲目重试。',...(e.kind?{diagnostics:{kind:e.kind,upstream_code:e.code||e.diagnostic?.code,http_status:e.status||e.diagnostic?.status}}:{}),request_id:args?.request_id};}}
