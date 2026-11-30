import{cli,state,save}from'./life-bootstrap.mjs';
import{LIFE_SCHEMAS}from'../src/life-schema.mjs';
const list=cli('+workflow-list').items||[];
for(const s of LIFE_SCHEMAS.filter(s=>!['costs','metrics','events'].includes(s.key))){
 for(const kind of ['add','edit']){
  const key=`native-${s.key}-${kind}`,title=`生活管理·${s.name}·${kind==='add'?'新增':'修改'}待同步`;
  let id=state.workflows[key]||list.find(w=>(w.title||w.name)===title)?.id;
  if(!id){
   const trigger=kind==='add'?{id:'input',title:'记录输入变化',type:'AddRecordTrigger',next:'mark',data:{table_name:s.name,watched_field_name:'名称',trigger_control_list:[]}}:{id:'input',title:'记录输入变化',type:'SetRecordTrigger',next:'mark',data:{table_name:s.name,field_watch_info:s.fields.filter(f=>f.type!=='attachment').map(f=>({field_name:f.name})),trigger_control_list:[],condition_list:null}};
   const definition={client_token:`life-native-20261117-${s.key}-${kind}`,title,steps:[trigger,{id:'mark',title:'标记等待同步',type:'SetRecordAction',next:null,data:{table_name:s.name,ref_info:{step_id:'input'},field_values:[{field_name:'处理状态',value:[{value_type:'text',value:'待同步'}]}]}}]};
   const r=cli('+workflow-create',{json:definition});id=r.workflow_id||r.id||r.workflow?.id||r.workflow?.workflow_id;
   if(!id){console.log(JSON.stringify(r));throw Error('workflow ID missing');}state.workflows[key]=id;save();
  }
  cli('+workflow-enable',{'workflow-id':id});console.log(title,id);
 }
}
