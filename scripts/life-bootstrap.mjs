import {spawnSync} from 'node:child_process';
import {readFileSync,writeFileSync,existsSync} from 'node:fs';
import {resolve} from 'node:path';
import {LIFE_SCHEMAS,allFields,nativeField} from '../src/life-schema.mjs';
export const BASE=process.env.FEISHU_APP_TOKEN;
const stateFile=process.env.FINANCE_LIFE_STATE_FILE??resolve('life-bootstrap.private.json');
export const state=existsSync(stateFile)?JSON.parse(readFileSync(stateFile,'utf8')):{tables:{},views:{},dashboards:{},charts:{},forms:{},workflows:{}};
export const save=()=>writeFileSync(stateFile,JSON.stringify(state,null,2));
export function cli(command,args={}){
 if(!/^[A-Za-z0-9_-]+$/.test(BASE??''))throw Error('请在运行环境配置 FEISHU_APP_TOKEN');
 const argv=['base',command,'--base-token',BASE,'--as','user'];for(const [k,v]of Object.entries(args))argv.push('--'+k,typeof v==='string'?v:JSON.stringify(v));
 const r=spawnSync(process.env.FINANCE_LARK_CLI||'lark-cli',argv,{windowsHide:true,encoding:'utf8',maxBuffer:8*1024*1024,env:{...process.env,NO_PROXY:(process.env.NO_PROXY||'')+',accounts.feishu.cn,open.feishu.cn',no_proxy:(process.env.NO_PROXY||'')+',accounts.feishu.cn,open.feishu.cn'}});
 let d;try{d=JSON.parse((r.stdout||r.stderr).trim())}catch{throw Error(`${command}: invalid response, exit ${r.status}`)}if(r.status===0&&d.manifest_version)return d;if(!d.ok||r.status!==0)throw Error(`${command}: ${JSON.stringify(d.error||{status:r.status})}`);return d.data;
}
const resultId=r=>r.id||r.table_id||r.table?.id||r.table?.table_id||r.block_id||r.block?.id||r.dashboard_id||r.dashboard?.dashboard_id||r.view_id||r.view?.id||r.views?.[0]?.id||r.form_id||r.form?.id;
if(process.argv[2]==='catalog'){
 const blocks=cli('+base-block-list').blocks;
 if(!state.guide){state.guide=resultId(blocks.find(b=>b.type==='table'&&b.name==='生活管理字段说明')||cli('+table-create',{name:'生活管理字段说明',fields:['名称','对象','字段','类型','填写或计算规则','可编辑','示例'].map(name=>({name,type:'text'}))}));save();}
 const notes={ownership:'个人或共同；共同持有比例须明确填写',scope:'个人/共同/全部，不自动按份额拆消费',holders:'显示名称，例如本人、共同成员；与系统身份编号分开',shares:'明确比例，例如本人50%、共同成员50%；不默认平分',value_type:'成长投入/日常必需/冲动待评/未归类；不是资金账户',type:'按模块填写：目标=金额上限/消费频次/购买前冷静期；费用=付款/退款/处置回款',coverage_confirmed:'仅在你确认整个目标期间资料完整时勾选；不完整不可判定成功',processing:'系统状态：已保存/待核对/已撤销；清晰输入验证后保存',flow_key:'引用已存在收支业务记录键，不是银行账号，也不是飞书record_id',item_id:'引用物品的业务编号；请让AI查询，不要猜测',analysis_id:'由get_finance_analysis返回的分析依据版本',note:'私人备注默认不进入AI分析；用户明确指定后才读取',daily_cost:'手动日均优先；否则到期日摊销或实际持有天数。总日均为单品日均之和',unit_cost:'净摊销成本÷已记录使用次数；零使用保持未知',progress:'使用目标达成率，不是投资回报或收入',avoided:'避免的计划支出，不增加金融资产，后来购买不再计入',id:'系统稳定业务编号，名称更改不改变编号',version:'更正追加版本，不删除历史',started_at:'时间活动须带时区；冷静池为日期',status:'物品=在役/退役/已出售；冷静池=冷静中/已购买/避免支出/已放弃；其余通常有效'};
 const records=[];for(const s of LIFE_SCHEMAS)for(const f of allFields(s))records.push({名称:s.name+'·'+f.name,对象:s.name,字段:f.name,类型:f.type,'填写或计算规则':notes[f.key]||(f.type==='money'?'人民币元，两位小数；聊天工具用十进制字符串':f.type==='date'?'YYYY-MM-DD，上海时区':f.type==='integer'?'非负整数；次数和时长按字段要求填写':f.type==='boolean'?'勾选/不勾选':'依据真实资料填写，不明留空'),可编辑:s.computed.includes(f)||['id','version','updated','processing','error','body'].includes(f.key)?'系统维护':'可以填写',示例:f.key==='holders'?'本人':f.type==='money'?'128.00':f.type==='date'?'2026-01-01':''});
 const existing=cli('+record-list',{'table-id':state.guide,limit:2000});const count=existing.records_count??existing.record_id_list?.length??existing.items?.length??existing.data?.length??0;
 if(count===0)for(let i=0;i<records.length;i+=100){const path='life-field-guide-input.json';writeFileSync(path,JSON.stringify({create_records:records.slice(i,i+100)}));cli('+record-batch-create',{'table-id':state.guide,json:'@'+path});}
 console.log('字段说明',records.length,'条；表',state.guide);
 for(const [page,id]of Object.entries(state.dashboards)){const list=cli('+dashboard-block-list',{'dashboard-id':id,'page-size':100});for(const b of list.items||[]){state.charts[page+':'+(b.name||b.block_name)]=b.block_id||b.id;}save();}
}
if(process.argv[2]==='tables'){
 const blocks=cli('+base-block-list').blocks;
 for(const s of LIFE_SCHEMAS){if(state.tables[s.key])continue;const old=blocks.find(b=>b.type==='table'&&b.name===s.name);const r=old||cli('+table-create',{name:s.name,fields:allFields(s).map(nativeField)});state.tables[s.key]=resultId(r);if(!state.tables[s.key])throw Error('No table ID');save();console.log(s.name,state.tables[s.key]);}
}
if(process.argv[2]==='views'){
 for(const s of LIFE_SCHEMAS){
  const table=state.tables[s.key];const fs=cli('+field-list',{'table-id':table}).fields;const field=k=>fs.find(f=>f.name===allFields(s).find(x=>x.key===k)?.name)?.id;
  const missing=allFields(s).filter(f=>!fs.some(x=>x.name===f.name));if(missing.length)cli('+field-create',{'table-id':table,json:missing.map(nativeField)});
  const views=cli('+view-list',{'table-id':table}).views||[];const old=views.find(v=>v.type==='grid')||views[0];let view=old?.id||old?.view_id;
  if(!view)view=resultId(cli('+view-create',{'table-id':table,json:{name:s.name,type:'grid'}}));
  const visible=allFields(s).filter(f=>!['body'].includes(f.key)).map(f=>fs.find(x=>x.name===f.name)?.id).filter(Boolean);
  cli('+view-set-visible-fields',{'table-id':table,'view-id':view,json:{visible_fields:visible}});
  if(!['events','metrics'].includes(s.key))cli('+view-set-filter',{'table-id':table,'view-id':view,json:{logic:'and',conditions:[['处理状态','!=','已撤销']]}});
  state.views[s.key]=view;save();
  const make=(key,name,type,config)=>{const found=views.find(v=>v.name===name);if(!found&&!state.views[key])cli('+view-create',{'table-id':table,json:{name,type}});const id=found?.id||state.views[key]||name;state.views[key]=id;save();if(config)config(id);return id;};
  if(s.key==='items')make('items:gallery','我的物品画册','gallery',id=>{cli('+view-set-card',{'table-id':table,'view-id':id,json:{cover_field:'图片'}});cli('+view-set-visible-fields',{'table-id':table,'view-id':id,json:{visible_fields:['名称','物品分类','持有人','实付成本（元）','日均成本（元）','实际次均（元）','处理状态'].map(n=>fs.find(f=>f.name===n)?.id).filter(Boolean)}});});
  if(['moods','decisions'].includes(s.key)){const date=s.key==='moods'?'记录日期':'冷静截止日';make(s.key+':calendar',s.key==='moods'?'情绪日历':'冷静到期日历','calendar',id=>cli('+view-set-timebar',{'table-id':table,'view-id':id,json:{start_time:date,end_time:date,title:'名称'}}));}
  console.log('视图已配置',s.name);
 }
}
if(process.argv[2]==='dashboards'){
 const definitions={life:'消费生活概览',items:'物品与使用',habits:'消费习惯与复盘'};
 const blocks=cli('+base-block-list').blocks;
 for(const [k,name]of Object.entries(definitions)){if(!state.dashboards[k]){state.dashboards[k]=resultId(blocks.find(b=>b.type==='dashboard'&&b.name===name)||cli('+dashboard-create',{name}));save();}}
 const add=(page,name,type,config)=>{const key=page+':'+name;if(state.charts[key])return;const r=cli('+dashboard-block-create',{'dashboard-id':state.dashboards[page],name,type,'data-config':config});state.charts[key]=resultId(r);save();console.log(name);};
 const filter=(extra=[])=>({conjunction:'and',conditions:[{field_name:'处理状态',operator:'is',value:'已保存'},...extra]});
 const chart=(page,name,type,table,amount,group,extra=[])=>add(page,name,type,{table_name:table,series:[{field_name:amount,rollup:'SUM'}],group_by:[{field_name:group,mode:'integrated',sort:{type:'group',order:'asc'}}],filter:filter(extra)});
 add('life','日常使用与资料范围','text',{text:'## 消费生活概览\n截图或口述给AI，清晰事实保存到飞书；可在业务表修改输入，调用刷新后保留历史并重算。\n物品、使用、冷静池、情绪、时间和习惯目标均在下方目录。金融资产与物品成本分开。\n新模块尚无真实记录时显示数据积累中，不能从空白推断没有消费或闲置。最后成功时间见生活管理汇总。'});
 for(const unit of ['件','项','条','分钟','元','元/天'])chart('life','已登记生活指标·'+unit,'bar','生活管理汇总','数值','指标名称',[{field_name:'单位',operator:'is',value:unit}]);
 add('items','物品成本口径','text',{text:'## 物品与使用\n在物品清单填写名称、购入日期、实付成本、个人或共同、持有人。共同份额由你明确填写。\n已记录使用才计算实际次均。金额用元，日均/次均仅为成本指标，不并入金融资产。\n退役冻结持有天数；预计估值与实际处置回收分开。关联费用表可关联已有收支，不重复记消费。'});
 chart('items','在役物品成本','bar','物品清单','净摊销成本（元）','名称',[{field_name:'状态',operator:'is',value:'在役'}]);
 chart('items','日均持有成本','bar','物品清单','日均成本（元）','名称',[{field_name:'状态',operator:'is',value:'在役'}]);
 chart('items','实际次均成本','bar','物品清单','实际次均（元）','名称',[{field_name:'实际次均（元）',operator:'isNotEmpty'}]);
 chart('items','使用次数','bar','物品清单','已记录使用次数','名称');
 chart('items','避免计划支出','bar','冷静池','避免计划支出（元）','名称');
 add('habits','由你制定消费习惯','text',{text:'## 你定目标，AI辅助\n目标类型：金额上限、消费频次、购买前冷静期。指定期间、个人/共同范围和可选分类。\n记录不完整时只能判断已超限，不能自动宣称达成；你可明确声明本期记录完整。\n在消费复盘填写问题和期间，再让ChatGPT或WorkBuddy按记录编号分析。私人备注默认不进入分析。'});
 chart('habits','目标已确认消费','bar','消费习惯目标','已确认消费（元）','名称');
 chart('habits','目标已确认笔数','bar','消费习惯目标','已确认消费笔数','名称');
 add('habits','情绪记录分布','column',{table_name:'情绪记录',count_all:true,group_by:[{field_name:'情绪（1至5）',mode:'integrated',sort:{type:'group',order:'asc'}}],filter:filter()});
 chart('habits','时间投入分类','bar','时间活动','时长（分钟）','活动分类');
 for(const id of Object.values(state.dashboards))cli('+dashboard-arrange',{'dashboard-id':id});
 cli('+base-block-move',{'block-id':state.dashboards.life,'before-id':'blkSL6IAWS9jJumN'});
}
if(process.argv[2]==='forms')for(const key of ['items','usages','decisions','moods','time','goals','reports','adjustments']){
 const s=LIFE_SCHEMAS.find(s=>s.key===key),table=state.tables[key];
 if(!state.forms[key]){const r=cli('+form-create',{'table-id':table,name:'快速记录·'+s.name});const id=resultId(r);if(!id)throw Error(JSON.stringify(r));state.forms[key]=id;save();}
 const id=state.forms[key],fields=cli('+field-list',{'table-id':table}).fields;
 const keys={items:['name','price','bought_at','ownership','holders','shares','category','note','cover'],usages:['name','item_id','used_at','count','duration'],decisions:['name','planned','started_at','until','reason'],moods:['name','at','mood','tags','note'],time:['name','started_at','duration','category','item_ids','note'],goals:['name','type','scope','start','end','limit_amount','limit_count','cooling_days','category'],reports:['name','start','end','question','include_private'],adjustments:['name','flow_key','amount','occurred_at','category','purpose','channel','reason']}[key];
 cli('+view-set-visible-fields',{'table-id':table,'view-id':id,json:{visible_fields:keys.map(k=>fields.find(f=>f.name===s.fields.find(x=>x.key===k).name)?.id).filter(Boolean)}});
 console.log('表单已配置',s.name);
}
