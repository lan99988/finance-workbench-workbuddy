import {MONTHLY_TREND_FIELDS} from './monthly-trend-display.mjs';

/** Native CLI fields; independent from the six canonical tables. */
const fields = (texts, numbers=[]) => [...texts.map(field_name=>({field_name,type:'text'})),...numbers.map(field_name=>({field_name,type:'number'})),...['记录键','状态','更新时间','来源记录键','正文'].map(field_name=>({field_name,type:'text'}))];
export const DISPLAY_TABLE_SCHEMAS = [
 {key:'profiles',name:'成员档案',fields:fields(['成员名称','成员编号','是否本人'])},
 {key:'assets',name:'资产分析',fields:fields(['账户名称','账户编号','日期','月份','个人公有','持有人','账户类型','当前快照','原图来源'],['金额分','本人应占分','金额（元）','本人应占（元）'])},
 {key:'activities',name:'收支分析',fields:fields(['收支名称','账户名称','账户编号','日期','期间起','期间止','月份','个人公有','收支类型','分类','商户用途','支付渠道','统计层级','纳入统计','原图来源','流水记录键','往来分配明细','往来可选角色'],['金额分','金额（元）','收支统计分','收支统计（元）','往来可分配分'])},
 {key:'months',name:'月度总览',fields:fields(['月份','资料完整度'],['总资产分','本人资产分','个人消费分','共同消费分','收入分','退款分','净支出分','总资产（元）','本人资产（元）','个人消费（元）','共同消费（元）','收入（元）','退款（元）','净支出（元）','待收代垫分','待收代垫（元）','待退代买分','待退代买（元）','往来未结笔数'])},
 {key:'reviews',name:'待核对项',fields:fields(['问题编号','问题原因','待补信息','处理结论','处理人','处理时间','原图来源'])}
];
DISPLAY_TABLE_SCHEMAS.find(t=>t.key==='months').fields.push(...fields(['快照覆盖','统计截止日期','本月标记','对账缺口'],['私有资产（元）','共同资产（元）','本人应占共同（元）','待核对数量','对账期初（元）','对账期末（元）','对账差额（元）']).filter(f=>!['记录键','状态','更新时间','来源记录键','正文'].includes(f.field_name)));
DISPLAY_TABLE_SCHEMAS.find(t=>t.key==='activities').name='收支分析明细';
for(const key of ['assets','activities'])DISPLAY_TABLE_SCHEMAS.find(t=>t.key===key).fields.push({field_name:'原图状态',type:'text'});
DISPLAY_TABLE_SCHEMAS.find(t=>t.key==='assets').fields.push(...['机构','账户尾号','币种','余额范围','账户备注','份额说明','资产分类','原始记录编号'].map(field_name=>({field_name,type:'text'})));
DISPLAY_TABLE_SCHEMAS.find(t=>t.key==='profiles').fields.push(...['持有账户','当前份额说明'].map(field_name=>({field_name,type:'text'})));
DISPLAY_TABLE_SCHEMAS.find(t=>t.key==='activities').fields.push({field_name:'本月标记',type:'text'},{field_name:'当日消费（元）',type:'number'},{field_name:'累计消费（元）',type:'number'},{field_name:'日曲线口径',type:'text'});
export const NATIVE_CLI_DISPLAY_FIELDS=Object.fromEntries(DISPLAY_TABLE_SCHEMAS.map(t=>[t.key,t.fields]));
export const DISPLAY_BINDING_ENV='FINANCE_DISPLAY_TABLE_IDS';
export const DISPLAY_CONTRACT={version:1,binding_example:{profiles:'tblProfiles',assets:'tblAssets',activities:'tblActivities',months:'tblMonths',reviews:'tblReviews'},row_shape:'{table,record_key,fields}',keys:{profiles:'profile:<member_id>',assets:'asset:<account_id>:<date>',activities:'activity:<record_key>',months:'month:<YYYY-MM>',reviews:'review:<request_id>:<index>'},money:'分为安全整数；元仅展示；未知字段省略，不补零',filters:'所有图表筛选状态=active；当前资产另筛当前快照=是；收支另筛纳入统计=是',sync:'完整期望集合；按记录键upsert，旧集合缺失行标obsolete，禁止删除原始事实',attachments:'原图来源仅指向来源记录，不代表附件已保存；原图状态按已核实来源批次附件数量展示，不声称逐图逐事实匹配；缺图不排除确认金额',period:'汇总期间(start,end]；不得按日摊分'};

DISPLAY_TABLE_SCHEMAS.find(t=>t.key==='activities').fields.push(
 {field_name:'分类编号',type:'text'}, {field_name:'流水版本',type:'number'},
 {field_name:'分类状态',type:'text'}, {field_name:'分类拆分',type:'text'},
 {field_name:'分类来源',type:'text'});
DISPLAY_TABLE_SCHEMAS.find(t=>t.key==='months').fields.push({field_name:'待分类笔数',type:'number'});
for (const [key, fields] of Object.entries(MONTHLY_TREND_FIELDS)) {
  DISPLAY_TABLE_SCHEMAS.find(table => table.key === key).fields.push(...fields);
}
