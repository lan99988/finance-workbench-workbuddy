function splitRows(value, amount){
 if(typeof value==='string')try{value=JSON.parse(value);}catch{return null;}
 if(!Number.isSafeInteger(amount)||!Array.isArray(value)||!value.length)return null;
 let sum=0n;
 for(const row of value){
  if(typeof row?.category_label!=='string'||!row.category_label.trim()||!Number.isSafeInteger(row.amount_minor)||row.amount_minor<0)return null;
  sum+=BigInt(row.amount_minor);
 }
 return sum===BigInt(amount)?value:null;
}
export function classificationTotals(transactions){
 const totals=new Map();
 for(const {kind,included,category,category_parts,amount_minor,report_amount_minor=amount_minor} of transactions){
  if(kind!=='expense'||!included||!Number.isSafeInteger(report_amount_minor))continue;
  const parts=report_amount_minor===amount_minor?splitRows(category_parts,amount_minor):null;
  for(const part of parts??[{category_label:category||'未分类',amount_minor:report_amount_minor}]){
   const label=part.category_label.trim();
   totals.set(label,(totals.get(label)??0n)+BigInt(part.amount_minor));
  }
 }
 return [...totals].map(([label,total])=>({
  label,amount_minor:total<=BigInt(Number.MAX_SAFE_INTEGER)&&total>=BigInt(Number.MIN_SAFE_INTEGER)?Number(total):null
 })).sort((a,b)=>(b.amount_minor??-1)-(a.amount_minor??-1)||a.label.localeCompare(b.label));
}
export function nativeCategoryRollups(rows){
 const months=new Map();
 for(const {table,fields:f} of rows){
  if(table!=='activities'||!/^\d{4}-\d{2}$/.test(f.月份)||f.状态!=='active')continue;
  const month=months.get(f.月份)??{rows:[],current:f.本月标记};
  months.set(f.月份,month);
  month.rows.push({kind:f.收支类型,included:f.纳入统计==='是',category:f.分类,category_parts:f.分类拆分,
   amount_minor:f.金额分,report_amount_minor:f.收支统计分});
 }
 return [...months].flatMap(([month,{rows,current}])=>classificationTotals(rows).flatMap(({label,amount_minor})=>{
  if(amount_minor===null)return [];
  const record_key='category:'+month+':'+label;
  return [{table:'activities',record_key,fields:{
   记录键:record_key,状态:'分类汇总',月份:month,本月标记:current,纳入统计:'否',分类:label,
   收支名称:label,金额分:amount_minor,'金额（元）':amount_minor/100,
   收支统计分:amount_minor,'收支统计（元）':amount_minor/100
  }}];
 }));
}
