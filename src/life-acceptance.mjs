import {callLifeTool,createLifeStore} from './life.mjs';
import {FeishuAdapter} from './feishu.mjs';
import {getFeishuToken} from './auth.mjs';
import {text} from './life-domain.mjs';
// Explicitly enabled commissioning only. Every record is named synthetic and
// reversed through the normal versioned service; no financial facts are added.
export async function runLifeAcceptance(env,user){
 const store=createLifeStore(env,user),key='acceptance-life-20261117-v1';
 const matches=(await store.list('events')).filter(r=>text(r.fields.请求编号)===key);if(matches.length>1)throw Error('duplicate_acceptance_task');
 let row=matches[0],state=row?JSON.parse(text(row.fields.处理正文)):{stage:0,records:{},checks:[]};
 if(state.complete){const analysis=await callLifeTool('get_finance_analysis',{start:'2026-11-01',end:'2026-11-17',limit:100},env,user);return {status:'completed',checks:state.checks,synthetic_records_reversed:true,analysis};}
 const e={...env,FINANCE_SOURCE_AGENT:'acceptance'};delete e.FINANCE_WORKFLOW_TOKEN;
 const call=async(name,args)=>{const r=await callLifeTool(name,args,e,user);if(!['completed','in_progress'].includes(r.status))throw Object.assign(Error('acceptance_failed'),{safeMessage:r.message});return r;};
 const create=async(module,data)=>{const r=await call('manage_finance_life',{request_id:`qa-life-create-${module}-20261117-v1`,module,data});state.records[module]=r;return r;};
 const base={name:'验收专用·合成记录',source:'自动功能验收，不是真实资产或消费'};
 let progress=true;
 switch(state.stage){
 case 0:await create('items',{...base,name:'验收专用·合成物品',price:'100.00',bought_at:'2026-11-17',ownership:'个人',holders:'验收（合成）',note:'PRIVATE_QA_NOTE'});break;
 case 1:{const r=await create('items',{...base,name:'验收专用·合成物品',price:'100.00',bought_at:'2026-11-17',ownership:'个人',holders:'验收（合成）',note:'PRIVATE_QA_NOTE'});if(!r.replayed)throw Error('dedup_failed');state.checks.push('同一请求重放不重复创建');break;}
 case 2:await store.update('items',state.records.items.record_id,{'名称':'验收专用·人工更正后的合成物品','实付成本（元）':120});break;
 case 3:{const r=await call('sync_finance_life',{request_id:'qa-life-sync-manual-20261117-v2'});progress=r.status==='completed';if(progress){const d=await call('get_finance_life',{module:'items'}),item=d.records.find(x=>x.record_id===state.records.items.record_id);if(item.price!=='120.00'||item.version!==2||item.daily_cost!==120||item.note!==undefined)throw Error('manual_or_privacy_failed');state.records.items.version=item.version;state.checks.push('飞书手填更正生成版本并计算成本','私人备注默认不返回');}break;}
 case 4:{const adapter=new FeishuAdapter({appToken:env.FEISHU_APP_TOKEN,tableIds:JSON.parse(env.FEISHU_TABLE_IDS),getToken:()=>getFeishuToken(env,user),fetchImpl:env.FINANCE_FETCH||fetch});const raw=atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aT1cAAAAASUVORK5CYII=');const bytes=Uint8Array.from(raw,c=>c.charCodeAt(0));const attachments=await adapter.uploadAttachments([{name:'synthetic-life-qa.png',blob:new Blob([bytes],{type:'image/png'})}]);await store.update('items',state.records.items.record_id,{图片:attachments});state.checks.push('合成原图保存至飞书附件');break;}
 case 5:{const r=await call('get_finance_source_images',{module:'items',record_id:state.records.items.record_id});if(r.images?.length!==1)throw Error('image_roundtrip_failed');state.checks.push('飞书附件取回为AI可读图片');break;}
 case 6:await create('usages',{...base,item_id:state.records.items.id,used_at:'2026-11-17',count:2,duration:10});break;
 case 7:await create('decisions',{...base,planned:'200.00',started_at:'2026-11-16',until:'2026-11-17',decided_at:'2026-11-17',status:'避免支出',reason:'合成验收'});break;
 case 8:await create('goals',{...base,type:'金额上限',scope:'个人',start:'2026-11-01',end:'2026-11-30',limit_amount:'1000.00',coverage_confirmed:false});break;
 case 9:await create('moods',{...base,at:'2026-11-17',mood:3,tags:'合成验收',note:'PRIVATE_QA_NOTE'});break;
 case 10:await create('time',{...base,started_at:'2026-11-16T23:30:00+08:00',duration:90,category:'合成验收'});break;
 case 11:{const a=await call('get_finance_analysis',{start:'2026-11-01',end:'2026-11-17',limit:100});if(JSON.stringify(a).includes('PRIVATE_QA_NOTE'))throw Error('privacy_failed');await create('reports',{...base,start:'2026-11-01',end:'2026-11-17',scope:'全部',question:'合成验收',content:'这是功能验收报告，不是用户消费结论。',analysis_id:a.analysis_id,evidence:a.records.map(x=>x.id).join('\n'),coverage:a.coverage});state.checks.push('AI分析读取真实分页资料并保留依据');break;}
 case 12:{const r=await call('sync_finance_life',{request_id:'qa-life-sync-computed-20261117-v1'});progress=r.status==='completed';if(progress){const d=await call('get_finance_life',{module:'items'}),item=d.records.find(x=>x.record_id===state.records.items.record_id);if(item.unit_cost!==60||item.uses!==2)throw Error('usage_cost_failed');const goals=await call('get_finance_life',{module:'goals'}),goal=goals.records.find(x=>x.record_id===state.records.goals.record_id);if(!goal?.goal_state||goal.goal_state==='已达成')throw Error('goal_coverage_failed');state.checks.push('使用打卡及实际次均计算','冷静池、目标、情绪时间和报告保存','资料不完整时未判定目标达成');}break;}
 default:{const modules=['reports','time','moods','goals','decisions','usages','items'],index=state.stage-13;if(index<modules.length){const module=modules[index],d=await call('get_finance_life',{module}),record=d.records.find(x=>x.record_id===state.records[module].record_id);if(record)await call('manage_finance_life',{request_id:`qa-life-void-${module}-20261117-v1`,module,record_id:record.record_id,expected_version:record.version,void:true});}else{const r=await call('sync_finance_life',{request_id:'qa-life-sync-cleanup-20261117-v1'});progress=r.status==='completed';if(progress){state.complete=true;state.checks.push('验收业务记录已逐项撤销，历史保留');}}}
 }
 if(progress)state.stage++;
 const fields={请求编号:key,状态:state.complete?'completed':'pending',处理正文:JSON.stringify(state)};
 row=row?await store.update('events',row.record_id,fields):await store.create('events',fields);
 return {status:state.complete?'completed':'in_progress',stage:state.stage,checks:state.checks};
}
