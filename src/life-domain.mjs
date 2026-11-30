import {parseMoney} from './domain.mjs';
import {LIFE_SCHEMAS} from './life-schema.mjs';
export const requireValue=(v,msg)=>{if(!v)throw Object.assign(new TypeError(msg),{safeMessage:msg,code:'life_validation'});};
export function day(s){requireValue(typeof s==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(s)&&new Date(s+'T00:00:00Z').toISOString().slice(0,10)===s,'日期须为有效YYYY-MM-DD');return s;}
export const days=(a,b)=>Math.round((Date.parse(day(b))-Date.parse(day(a)))/86400000);
export function categoryMatches(actual,target){if(!target)return true;if(!actual)return false;if(actual===target||actual.startsWith(target+'/'))return true;const groups=[['购物',/^(购物|网购|日常购物|生活购物)/],['交通',/^(交通|交通出行)/],['医疗健康',/^(医疗健康|医疗保健)/],['餐饮',/^餐饮/],['住房生活',/^(住房生活|住房)/],['娱乐社交',/^(娱乐社交|娱乐)/],['学习工作',/^学习工作/],['礼物人情',/^礼物人情/]];return groups.some(([name,pattern])=>name===target&&pattern.test(actual));}
export const text=v=>Array.isArray(v)&&v.every(x=>typeof x?.text==='string')?v.map(x=>x.text).join(''):v;
export const stable=v=>JSON.stringify(v,(_,x)=>x&&typeof x==='object'&&!Array.isArray(x)?Object.fromEntries(Object.entries(x).sort(([a],[b])=>a.localeCompare(b))):x);
export async function hash(v){return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(stable(v)))),b=>b.toString(16).padStart(2,'0')).join('');}
export function validateLife(module,input){
 const schema=LIFE_SCHEMAS.find(s=>s.key===module);requireValue(schema&&!['costs','metrics','events'].includes(module),'未知业务模块');
 requireValue(input&&typeof input==='object'&&!Array.isArray(input),'须提供结构化输入');
 const out={};for(const [k,v]of Object.entries(input)){const f=schema.fields.find(f=>f.key===k);requireValue(f&&f.type!=='attachment','含未支持输入字段');if(v===null||v===''){out[k]=null;continue;}
 if(f.type==='money'){requireValue(typeof v==='string','金额须为十进制字符串');requireValue(parseMoney(v)>=0,'金额不可负数');out[k]=v;}
 else if(f.type==='integer'){requireValue(Number.isSafeInteger(v)&&v>=0,'次数或时长须为非负整数');out[k]=v;}
 else if(f.type==='boolean'){requireValue(typeof v==='boolean','开关须为布尔值');out[k]=v;}
 else if(f.type==='date')out[k]=day(v);
 else if(f.type==='datetime'){requireValue(typeof v==='string'&&/T.*(?:Z|[+-]\d\d:\d\d)$/.test(v)&&Number.isFinite(Date.parse(v)),'时间须带时区');out[k]=v;}
 else{requireValue(typeof v==='string'&&v.length<=30000,'文本格式或长度无效');out[k]=v;}}
 requireValue(out.name?.trim(),'名称必填');out.status||=module==='items'?'在役':module==='decisions'?'冷静中':'有效';
 if(module==='items'){
  requireValue(['在役','退役','已出售'].includes(out.status),'物品状态应为在役/退役/已出售');requireValue(out.bought_at,'购入日期必填');requireValue(out.price!==undefined&&out.price!==null,'实付成本必填，可明确填0');
  requireValue(['个人','共同'].includes(out.ownership),'请明确个人或共同');requireValue(out.holders,'持有人必填');if(out.ownership==='共同')requireValue(out.shares,'共同持有比例须明确填写');
  if(out.retired_at)requireValue(out.retired_at>=out.bought_at,'退役不可早于购入');if(out.status!=='在役')requireValue(out.retired_at,'退役或出售须有日期');if(out.expire_at)requireValue(out.expire_at>=out.bought_at,'到期日不可早于购入');
  if(out.refund&&money(out.refund)>0)requireValue(out.refund_at,'退款金额须提供确认日期');if(out.refund_at)requireValue(out.refund_at>=out.bought_at,'退款日期不可早于购入');
  for(const k of ['target_uses','uses_limit'])if(out[k]!=null)requireValue(out[k]>0,'目标或限次须大于0');
 }
 if(module==='usages'){requireValue(out.item_id&&out.used_at&&out.count>0,'使用记录须包含物品、日期及正数次数');}
 if(module==='allocations'){requireValue(out.item_id&&out.flow_key&&out.amount&&['付款','退款','处置回款'].includes(out.type),'费用关联须有物品、收支键、金额和类型');}
 if(module==='decisions'){requireValue(out.started_at&&out.until&&out.until>=out.started_at,'冷静池起止日期必填且顺序正确');requireValue(['冷静中','已购买','避免支出','已放弃'].includes(out.status),'冷静状态无效');if(out.status!=='冷静中')requireValue(out.decided_at&&out.decided_at>=out.started_at,'决定日期必填');if(out.status==='已购买')requireValue(out.item_id,'已购买须关联物品');}
 if(module==='moods')requireValue(out.at&&out.mood>=1&&out.mood<=5,'情绪须为1至5并提供日期');
 if(module==='time')requireValue(out.started_at&&out.duration>0&&out.duration<=1440,'活动须有带时区开始时间和1至1440分钟时长');
 if(module==='goals'){
  requireValue(['金额上限','消费频次','购买前冷静期'].includes(out.type),'目标类型无效');requireValue(out.start&&out.end&&out.end>=out.start,'目标起止日期必填');requireValue(['个人','共同','全部'].includes(out.scope),'目标范围必填');
  requireValue(out.type==='金额上限'?out.limit_amount!=null:out.type==='消费频次'?out.limit_count!=null:out.cooling_days>0,'对应目标数值必填');
 }
 if(module==='reports')requireValue(out.start&&out.end&&out.end>=out.start,'复盘起止日期必填');
 if(module==='adjustments')requireValue(out.flow_key&&out.reason,'收支更正须提供记录键和原因');
 return out;
}
const money=(v)=>v==null?null:parseMoney(v);
export function itemStats(item,usages,asOf,allocations=[]){
 const end=item.retired_at&&item.retired_at<asOf?item.retired_at:asOf;
 if(item.bought_at>asOf)return null;
 const linked=allocations.filter(a=>a.item_id===item.id&&(!a.date||a.date<=asOf));
 const financial=(type,fallback)=>fallback!=null?money(fallback):linked.filter(a=>a.type===type).reduce((n,a)=>n+money(a.amount),0);
 const paid=money(item.price),refund=financial('退款',item.refund_at&&item.refund_at<=asOf?item.refund:null),sale=financial('处置回款',item.retired_at&&item.retired_at<=asOf?item.sale:null),net=Math.max(paid-refund-sale,0);
 const used=usages.filter(u=>u.item_id===item.id&&u.used_at>=item.bought_at&&u.used_at<=end),count=used.reduce((n,u)=>n+u.count,0),held=Math.max(days(item.bought_at,end)+1,1);
 const denom=item.expire_at?Math.max(days(item.bought_at,item.expire_at)+1,1):held;
 const daily=item.manual_daily!=null?money(item.manual_daily):net/denom;
 return {net_cost:net/100,daily_cost:daily/100,unit_cost:count?net/count/100:null,fixed_unit:item.uses_limit?net/item.uses_limit/100:null,uses:count,remaining:item.uses_limit?Math.max(item.uses_limit-count,0):null,progress:item.target_uses?Math.min(count/item.target_uses,1):null,daily_progress:item.target_daily&&daily>0?Math.min(money(item.target_daily)/daily,1):null,days_to_target:item.target_daily&&money(item.target_daily)>0&&item.manual_daily==null&&!item.expire_at?Math.max(Math.ceil(net/money(item.target_daily))-held,0):null,cost_basis:item.manual_daily!=null?'手动日均':item.expire_at?'到期日摊销':'实际持有天数',last_used:used.map(u=>u.used_at).sort().at(-1)||null,warranty_state:item.warranty_at?(item.warranty_at<asOf?'已过保':days(asOf,item.warranty_at)<=30?'30天内到期':'保修期内'):'未提供'};
}
export function goalStats(goal,activities,decisions,asOf){
 const end=goal.end<asOf?goal.end:asOf;
 const selected=activities.filter(r=>r.date>=goal.start&&r.date<=end&&categoryMatches(r.category,goal.category)&&(!goal.account_id||r.account_id===goal.account_id)&&(goal.scope==='全部'||r.ownership===goal.scope));
 const expense=selected.filter(r=>r.type==='expense'),amount=expense.reduce((n,r)=>n+r.amount_minor,0),complete=goal.coverage_confirmed===true;
 let verdict='资料不完整，尚不能判断达成';
 if(asOf<goal.start)verdict='尚未开始';
 else if(goal.type==='金额上限'&&amount>money(goal.limit_amount)||goal.type==='消费频次'&&expense.length>goal.limit_count)verdict='已超过上限';
 else if(goal.type==='购买前冷静期'){
  const buys=decisions.filter(d=>d.status==='已购买'&&d.decided_at>=goal.start&&d.decided_at<=end);
  verdict=buys.some(d=>days(d.started_at,d.decided_at)<goal.cooling_days)?'存在未满冷静期购买':complete&&buys.length?(asOf>=goal.end?'已达成':'当前符合，周期未结束'):'未取得完整购买前记录';
 }else if(complete)verdict=asOf>=goal.end?'已达成':'当前未超限，周期未结束';
 return {actual_amount:amount/100,actual_count:expense.length,goal_state:verdict,goal_coverage:complete?'用户已声明本期记录完整':'仅已确认明细；未知用途和期间汇总可能未覆盖'};
}
export function splitTime(record){const parts=[];let start=Date.parse(record.started_at),remaining=record.duration;while(remaining>0){const local=new Date(start+8*3600000).toISOString(),date=local.slice(0,10),next=Date.parse(date+'T00:00:00+08:00')+86400000,minutes=Math.min(remaining,(next-start)/60000);parts.push({date,duration:minutes,category:record.category||'未分类'});remaining-=minutes;start=next;}return parts;}
