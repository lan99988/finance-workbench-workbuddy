import { pathToFileURL } from 'node:url';
import { SIX_TABLE_SCHEMAS, createSixTables } from '../src/feishu.mjs';

const relations=[
  {table:'accounts',field_name:'资产快照关联',target:'snapshots'},
  {table:'members',field_name:'账户关联',target:'accounts'},
  {table:'snapshots',field_name:'账户关联',target:'accounts'},
  {table:'flows',field_name:'账户关联',target:'accounts'},
  {table:'reconciliations',field_name:'账户关联',target:'accounts'},
  {table:'audit',field_name:'账户关联',target:'accounts'},
  {table:'audit',field_name:'资产快照关联',target:'snapshots'},
  {table:'audit',field_name:'期间收支关联',target:'flows'},
];

/** No I/O unless execute === true; no app creation, token persistence or secret output. */
export async function bootstrap({env=process.env,execute=false,fetchImpl=fetch}={}) {
  const plan={status:'plan',message:'仅生成已有Base的六表及关联字段初始化计划；只有显式--execute才创建。',tables:SIX_TABLE_SCHEMAS,relations};
  if(execute!==true)return plan;
  if(!env.FEISHU_APP_TOKEN||!env.FEISHU_ACCESS_TOKEN)throw new Error('执行初始化须通过环境变量提供已有FEISHU_APP_TOKEN及有效FEISHU_ACCESS_TOKEN');
  if(env.FEISHU_TABLE_IDS)throw new Error('已配置六表绑定，拒绝重复初始化；请先人工核对已有资源');
  const tableIds=await createSixTables({appToken:env.FEISHU_APP_TOKEN,getToken:async()=>env.FEISHU_ACCESS_TOKEN,authorized:true,fetchImpl});
  const confirmed=[];
  for(const relation of relations) {
    try {
      const response=await fetchImpl(`https://open.feishu.cn/open-apis/bitable/v1/apps/${encodeURIComponent(env.FEISHU_APP_TOKEN)}/tables/${tableIds[relation.table]}/fields`,{
        method:'POST',redirect:'error',signal:AbortSignal.timeout(30000),headers:{Authorization:`Bearer ${env.FEISHU_ACCESS_TOKEN}`,'Content-Type':'application/json'},
        body:JSON.stringify({field_name:relation.field_name,type:18,property:{table_id:tableIds[relation.target],multiple:true}}),
      });
      const data=await response.json();
      if(!response.ok||data.code!==0||!data.data?.field?.field_id)throw new Error('unverified_link_field');
      confirmed.push({...relation,field_id:data.data.field.field_id});
    } catch {
      throw Object.assign(new Error('初始化关联列结果未确认'),{kind:'unknown',createdTableIds:tableIds,confirmedRelations:confirmed,tableKey:relation.table});
    }
  }
  return {status:'succeeded',message:'请配置FEISHU_TABLE_IDS；关联列已创建，未保存secret；仪表盘尚未创建或验收。',table_ids:tableIds,links_ready:true,relations:confirmed};
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href) {
  const args=process.argv.slice(2);
  if(args.some(x=>x!=='--execute')){console.error('用法：node scripts/bootstrap.mjs [--execute]');process.exitCode=1;}
  else try{console.log(JSON.stringify(await bootstrap({execute:args.includes('--execute')}),null,2));}
  catch(error){console.error(JSON.stringify({status:error.kind==='unknown'?'unknown':'failed',message:'初始化未完成。不要盲目重跑--execute；先在已有Base核对实际创建结果。',confirmed_table_ids:error.createdTableIds||{},unverified_table:error.tableKey||null}));process.exitCode=1;}
}
