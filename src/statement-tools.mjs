
import { createStatementStore } from './statement-store.mjs';
import { effectivePurchaseOrders, runStatementTool, visibleStatementRows } from './statement-service.mjs';
import { itemTools, callItemTool, readAutomaticStatementItems } from './item-intelligence-service.mjs';
import {reimbursedPurchaseEvents} from './statement-ledger.mjs';
import {stageReimbursementReviews,reviewHoldEvents,reimbursementReviewDecisions} from './reimbursement-review-store.mjs';

const str={type:'string'}, obj={type:'object',additionalProperties:true};
const arr=items=>({type:'array',items});
const integer={type:'integer'};
const fileSchema={type:'object',properties:{download_url:str,file_id:str,file_name:str,mime_type:str,size_bytes:integer,sha256:str},
  required:['download_url','file_id'],additionalProperties:false};

function descriptor(name,description,properties,required=[],write=false) {
  return {name,description,inputSchema:{type:'object',properties,required,additionalProperties:false},
    annotations:{readOnlyHint:!write,destructiveHint:false,openWorldHint:write}};
}

const previewArgs={preview_id:str,revision:str,cursor:str,goods_cursor:str,reimbursement_cursor:str,limit:integer};
const commitArgs={request_id:str,preview_id:str,revision:str,decisions:arr(obj),skip_reimbursement_ids:arr(str)};
const statementTools=[
  {...descriptor('preview_finance_source_import','预览微信、支付宝 CSV／Excel、银行 PDF／交行信用卡 EML 或交易截图。使用 ChatGPT 正式附件，每份对应 documents 中一项。若返回 upload_url，可打开私人导入页直接选原件。银行原件用 platform=bank、kind=statement，优先传已登记账户 account_id，或由文件中的银行和尾号匹配。bank_template 可省略或设 auto。仅在文件缺年份时补 period_start、period_end。微信、支付宝传 source_account；截图和订单按原资料指定 kind 并提供可见逐笔 rows。',{request_id:str,files:arr(fileSchema),documents:arr(obj)},['request_id','files','documents'],true),_meta:{'openai/fileParams':['files']}},
  descriptor('get_finance_source_import_preview','按原预览版本分页查阅新增、重复及待核对交易。',previewArgs,['preview_id']),
  descriptor('commit_finance_source_import','按用户确认的预览版本提交账单，稳定 request_id 可查原批次。',commitArgs,['request_id','preview_id','revision'],true),
  descriptor('preview_finance_matches','查看已有预览的匹配证据和待核对候选。',previewArgs,['preview_id']),
  descriptor('confirm_finance_matches','通过选定的关联决定刷新并提交账单预览。',commitArgs,['request_id','preview_id','revision','decisions'],true),
];

export const statementFeatureTools=[...statementTools,...itemTools];
export function canDispatchStatement(name) {
  return statementFeatureTools.some(tool=>tool.name===name);
}

export async function dispatchStatement(name,args,env,user,legacy,life,download,{matchCategory,validateSourceFile}={}) {
  if (!env.FINANCE_STATEMENT_TABLE_IDS) return {status:'setup_required',message:'请先配置账单导入的飞书表绑定。'};
  const descriptor=statementFeatureTools.find(tool=>tool.name===name);
  if (!descriptor) return {status:'failed',code:'unknown_tool'};
  if (!descriptor.annotations.readOnlyHint && !env.FINANCE_WRITE_CONTEXT) {
    return {status:'setup_required',code:'write_context_required',message:'账单写入需要 v28 持久化写入上下文。'};
  }
  const store=createStatementStore(env,user);
  let ledger;
  const loadLedger=()=>ledger??=legacy('get_statement_ledger_internal',{},env,user).then(result=>{
    if(result.status!=='completed')throw Object.assign(new Error('台账读取失败'),result,{safeMessage:result.message});
    return result;
  });
  let holds;
  const pendingEvents=async()=>holds??=await reviewHoldEvents(env,user,await loadLedger());
  const context={store,user,env,
    loadLedger, matchCategory, validateSourceFile,
    stageReimbursements:(id,candidates)=>stageReimbursementReviews(env,user,id,candidates),
    reimbursementDecisions:env.DB?()=>reimbursementReviewDecisions(env.DB,user):null,
    downloadFile:file=>download(file,env),
    writeLedger:input=>legacy(name,input,{...env,FINANCE_STATEMENT_COMMIT:true},user),
    afterReplay:async result=>{
      if (!result.commit_confirmed || !env.FINANCE_AFTER_COMMIT) return result;
      try {
        const sync=await env.FINANCE_AFTER_COMMIT({request_id:result.request_id,result});
        return sync ? {...result,sync} : result;
      } catch {
        return {...result,sync:{status:'failed',code:'after_commit_failed',request_id:result.request_id}};
      }
    },
    status:request_id=>legacy('get_finance_import_status',{request_id},env,user),
    callLifeTool:(tool,input)=>life(tool,input,env,user),
    callFinanceTool:(tool,input)=>legacy(tool,input,env,user),
    visibleCandidates:async()=>{
      const ledger=await loadLedger();
      const excluded=reimbursedPurchaseEvents(ledger);
      for(const event of await pendingEvents())excluded.add(event);
      const candidates=(await visibleStatementRows(store,'item_candidates',ledger))
        .filter(row=>!row.data.event_ids?.some(event_id=>excluded.has(event_id)));
      if(!candidates.some(row=>row.data.order_row_key))return candidates;
      const orders=effectivePurchaseOrders(await visibleStatementRows(store,'purchase_orders',ledger));
      const active=new Set(orders.map(row=>row.key));
      return candidates.filter(row=>!row.data.order_row_key||active.has(row.data.order_row_key));
    },
    automaticItems:async()=>readAutomaticStatementItems(store,await loadLedger(),user,await pendingEvents()),
  };
  return itemTools.some(tool=>tool.name===name) ? callItemTool(name,args,context) : runStatementTool(name,args,context);
}

const endpoints=[
  ['POST','source-imports/preview','preview_finance_source_import'],
  ['POST','source-imports/commit','commit_finance_source_import'],
  ['POST','source-imports/requests/([^/]+)/resume','resume_finance_write','request_id'],
  ['GET','source-imports/requests/([^/]+)','get_finance_import_status','request_id'],
  ['GET','source-imports/([^/]+)','get_finance_source_import_preview','preview_id'],
  ['GET','matches/preview','preview_finance_matches'],
  ['POST','matches/preview','preview_finance_matches'],
  ['POST','matches/confirm','confirm_finance_matches'],
  ['GET','items/candidates','get_finance_item_candidates'],
  ['POST','items/candidates/([^/]+)/confirm','confirm_finance_item_candidate','candidate_id'],
  ['POST','items/([^/]+)/usages/batch','import_finance_item_usages','item_id'],
  ['GET','items/([^/]+)/costs','get_finance_item_costs','item_id'],
  ['POST','items/([^/]+)/valuations','add_finance_item_valuation','item_id'],
  ['POST','items/([^/]+)/history','set_finance_item_history','item_id'],
  ['GET','net-worth','get_finance_net_worth'],
];

export async function statementEndpoint(request,url) {
  for (const [method,pattern,name,id] of endpoints) {
    if(method!==request.method)continue;
    const match=new RegExp('^/v1/finance/'+pattern+'$').exec(url.pathname);
    if(!match)continue;
    let args;
    if(method==='POST') {
      const content=await request.text();
      if(content.length>4*1024*1024)throw new RangeError('请求过大');
      args=JSON.parse(content);
      if(!args||typeof args!=='object'||Array.isArray(args))throw new TypeError('请求格式有误');
    } else {
      args=Object.fromEntries(url.searchParams);
      if(args.limit!==undefined)args.limit=Number(args.limit);
    }
    if(id)args[id]=decodeURIComponent(match[1]);
    return {name,args};
  }
  return null;
}

/** Committed auto-created items, ready to merge into the owner's items list before pagination. */
export async function getAutomaticItems(env,user) {
  if (!env.FINANCE_STATEMENT_TABLE_IDS) return [];
  const store=createStatementStore(env,user);
  const {callFinanceTool}=await import('./service.mjs');
  const ledger=await callFinanceTool('get_statement_ledger_internal',{},env,user);
  if (ledger.status!=='completed') {
    throw Object.assign(new Error('自动物品台账读取未完成'),{safeMessage:ledger.message,code:ledger.code});
  }
  return (await readAutomaticStatementItems(store,ledger,user,await reviewHoldEvents(env,user,ledger))).map(({item})=>item);
}
