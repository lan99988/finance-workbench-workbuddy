const encoder=new TextEncoder();
const b64=b=>btoa(String.fromCharCode(...new Uint8Array(b)));
const bytes=s=>Uint8Array.from(atob(s),c=>c.charCodeAt(0));
async function key(env){if(!env.TOKEN_ENCRYPTION_KEY)throw Error('credential_key_missing');const raw=bytes(env.TOKEN_ENCRYPTION_KEY);if(raw.length!==32)throw Error('credential_key_invalid');return crypto.subtle.importKey('raw',raw,{name:'AES-GCM'},false,['encrypt','decrypt']);}
export async function seal(value,env,user){const iv=crypto.getRandomValues(new Uint8Array(12));const data=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:encoder.encode(user)},await key(env),encoder.encode(JSON.stringify(value)));return JSON.stringify({iv:b64(iv),data:b64(data)});}
export async function unseal(value,env,user){const x=JSON.parse(value);return JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({name:'AES-GCM',iv:bytes(x.iv),additionalData:encoder.encode(user)},await key(env),bytes(x.data))));}
// Explicit authorization is the only way to reset a crashed/unknown refresh.
// Incrementing version also fences any older refresh still in flight.
async function save(env,user,t){let ciphertext;try{ciphertext=await seal(t,env,user);}catch{throw authError('credential_encrypt_failed');}try{await env.DB.prepare("INSERT INTO finance_connections(user_id,ciphertext,updated_at,lease_until,version,refresh_status) VALUES(?,?,?,0,0,'ready') ON CONFLICT(user_id) DO UPDATE SET ciphertext=excluded.ciphertext,updated_at=excluded.updated_at,lease_until=0,version=finance_connections.version+1,refresh_status='ready'").bind(user,ciphertext,Date.now()).run();}catch{throw authError('credential_save_failed');}}
const authError=code=>Object.assign(Error(code),{code,status:'setup_required',safeMessage:'飞书授权需要处理。请打开插件连接页面，财务数据保持原状。'});
function requireOwner(env,user){if(typeof env.OWNER_ID!=='string'||!env.OWNER_ID.trim()||env.OWNER_ID!==user)throw authError('finance_owner_required');}
function timeoutMs(env){const n=env.FEISHU_AUTH_TIMEOUT_MS===undefined?15000:Number(env.FEISHU_AUTH_TIMEOUT_MS);if(!Number.isSafeInteger(n)||n<=0||n>30000)throw authError('auth_timeout_invalid');return n;}
async function exchange(env,payload){
 const duration=timeoutMs(env),controller=new AbortController();let timer;
 const timeout=new Promise((_,reject)=>{timer=setTimeout(()=>{controller.abort();reject(authError('refresh_result_uncertain'));},duration);});
 const request=(async()=>{
  let r;try{r=await fetch('https://accounts.feishu.cn/oauth/v3/token',{method:'POST',redirect:'manual',signal:controller.signal,headers:{'content-type':'application/json; charset=utf-8'},body:JSON.stringify(payload)});}catch{throw authError('token_transport_failed');}
  let j;try{j=await r.json();}catch{throw Object.assign(authError('token_response_not_json'),{httpStatus:r.status});}
  if(Number.isSafeInteger(j?.code)&&j.code!==0)throw Object.assign(authError('feishu_oauth_'+j.code),{upstreamCode:j.code,httpStatus:r.status});
  if(!r.ok||j?.code!==0||typeof j.access_token!=='string'||!j.access_token||/\s/.test(j.access_token)||!Number.isSafeInteger(j.expires_in)||j.expires_in<=0||!Number.isSafeInteger(Date.now()+j.expires_in*1000))throw authError('token_response_invalid');
  if(j.refresh_token!==undefined&&(typeof j.refresh_token!=='string'||!j.refresh_token||/\s/.test(j.refresh_token)))throw authError('token_response_invalid');
  return j;
 })();
 try{return await Promise.race([request,timeout]);}finally{clearTimeout(timer);}
}
async function readConnection(env,user){return env.DB.prepare('SELECT * FROM finance_connections WHERE user_id=?').bind(user).first();}
export async function diagnoseFeishuConnection(env,user){
 requireOwner(env,user);
 const result={encryption:'unchecked',storage:'unchecked',token_endpoint:'unchecked',connection:'not_authorized'};
 try{const probe=await seal({probe:'finance'},env,user);if((await unseal(probe,env,user)).probe!=='finance')throw Error();result.encryption='ok';}catch{return {...result,encryption:'failed',stage:'credential_encrypt',code:'credential_encrypt_failed'};}
 let row;try{row=await env.DB.prepare('SELECT version,refresh_status FROM finance_connections WHERE user_id=?').bind(user).first();result.storage='ok';}catch{return {...result,storage:'failed',stage:'credential_storage',code:'credential_storage_failed'};}
 if(row)return {...result,connection:'saved',refresh_status:row.refresh_status};
 try{await exchange(env,{grant_type:'authorization_code',client_id:env.FEISHU_CLIENT_ID,client_secret:env.FEISHU_CLIENT_SECRET,code:'finance-connection-diagnostic-invalid-code'});return {...result,token_endpoint:'unexpected_success',stage:'token_exchange'};}
 catch(e){if(e?.code==='feishu_oauth_20003')return {...result,token_endpoint:'ok'};const safeCode=typeof e?.code==='string'&&/^(feishu_oauth_\d+|token_transport_failed|token_response_not_json|token_response_invalid|refresh_result_uncertain)$/.test(e.code)?e.code:'token_exchange_failed';return {...result,token_endpoint:'failed',stage:'token_exchange',code:safeCode,...(Number.isSafeInteger(e?.httpStatus)?{http_status:e.httpStatus}:{})};}
}
async function readyToken(env,user,row){
 if(!row||row.refresh_status!=='ready'||!Number.isSafeInteger(row.version))throw authError('refresh_in_progress_or_uncertain');
 let t;try{t=await unseal(row.ciphertext,env,user);}catch{throw authError('credential_unavailable');}
 if(!t||typeof t.access_token!=='string'||!t.access_token)throw authError('credential_unavailable');
 return t;
}
export async function getFeishuToken(env,user){
 requireOwner(env,user);
 if(!env.DB){if(env.FEISHU_ACCESS_TOKEN)return env.FEISHU_ACCESS_TOKEN;throw authError('feishu_not_connected');}
 const row=await readConnection(env,user);
 if(!row){if(env.FEISHU_ACCESS_TOKEN)return env.FEISHU_ACCESS_TOKEN;throw authError('feishu_not_connected');}
 const t=await readyToken(env,user,row);if(t.expires_at>Date.now()+60000)return t.access_token;
 if(!env.FEISHU_CLIENT_ID||!env.FEISHU_CLIENT_SECRET||typeof t.refresh_token!=='string'||!t.refresh_token)throw authError('refresh_configuration_missing');
 timeoutMs(env);
 const lease=Date.now()+60000,version=row.version+1;
 if(!Number.isSafeInteger(version))throw authError('credential_version_invalid');
 // An expired lease is NEVER enough to reuse a refresh token: only ready may
 // acquire the lock. A worker crash leaves refreshing permanently blocked.
 const lock=await env.DB.prepare("UPDATE finance_connections SET refresh_status='refreshing',lease_until=?,version=version+1 WHERE user_id=? AND version=? AND refresh_status='ready'").bind(lease,user,row.version).run();
 if(!lock.meta?.changes){
  const latest=await readyToken(env,user,await readConnection(env,user));
  if(latest.expires_at>Date.now()+60000)return latest.access_token;
  throw authError('refresh_in_progress_or_uncertain');
 }
 try{
  const locked=await readConnection(env,user);
  if(!locked||locked.version!==version||locked.refresh_status!=='refreshing'||locked.lease_until!==lease)throw authError('refresh_fenced');
  const credential=await unseal(locked.ciphertext,env,user);
  const j=await exchange(env,{grant_type:'refresh_token',client_id:env.FEISHU_CLIENT_ID,client_secret:env.FEISHU_CLIENT_SECRET,refresh_token:credential.refresh_token});
  const ciphertext=await seal({...credential,...j,expires_at:Date.now()+j.expires_in*1000},env,user);
  const result=await env.DB.prepare("UPDATE finance_connections SET ciphertext=?,updated_at=?,lease_until=0,refresh_status='ready' WHERE user_id=? AND version=? AND refresh_status='refreshing' AND lease_until=? AND lease_until>?").bind(ciphertext,Date.now(),user,version,lease,Date.now()).run();
  if(!result.meta?.changes)throw authError('refresh_fenced');
  return j.access_token;
 }catch{
  // Fence the failure update too: never mark a newer OAuth connection unknown.
  try{await env.DB.prepare("UPDATE finance_connections SET refresh_status='unknown' WHERE user_id=? AND version=? AND refresh_status='refreshing' AND lease_until=?").bind(user,version,lease).run();}catch{/* Persisted refreshing still blocks retries if storage is unavailable. */}
  throw authError('refresh_result_uncertain');
 }
}
export async function authRoute(request,env,user){
 try{requireOwner(env,user);}catch{return new Response('需要绑定本人身份后连接飞书。',{status:403,headers:{'cache-control':'no-store'}});}
 const u=new URL(request.url);const fail=m=>new Response(m,{status:409,headers:{'content-type':'text/plain;charset=utf-8','cache-control':'no-store'}});
 if(!env.DB||!env.FEISHU_CLIENT_ID||!env.FEISHU_CLIENT_SECRET||!env.TOKEN_ENCRYPTION_KEY)return fail('首次连接尚未初始化：需要配置飞书应用及加密密钥。请由搭建助手继续完成配置，无需在聊天中发送密钥。');
 const redirect=u.origin+'/integrations/feishu/finish';
 if(u.pathname==='/connect'){
 const state=b64(crypto.getRandomValues(new Uint8Array(32))).replaceAll('+','-').replaceAll('/','_').replaceAll('=','');
 await env.DB.prepare('INSERT INTO finance_oauth_states(state,user_id,expires_at) VALUES(?,?,?)').bind(state,user,Date.now()+600000).run();
 const dest=new URL('https://accounts.feishu.cn/open-apis/authen/v1/authorize');for(const [k,v] of Object.entries({client_id:env.FEISHU_CLIENT_ID,redirect_uri:redirect,state,scope:'bitable:app drive:file:upload drive:file:download offline_access',response_type:'code'}))dest.searchParams.set(k,v);return Response.redirect(dest,302);
 }
 const state=u.searchParams.get('state');const row=await env.DB.prepare('DELETE FROM finance_oauth_states WHERE state=? AND user_id=? AND expires_at>? RETURNING user_id').bind(state,user,Date.now()).first();if(!row||!u.searchParams.get('code'))return fail('授权已失效或取消，请重新点击连接飞书。');
 try{const j=await exchange(env,{grant_type:'authorization_code',client_id:env.FEISHU_CLIENT_ID,client_secret:env.FEISHU_CLIENT_SECRET,code:u.searchParams.get('code'),redirect_uri:redirect});await save(env,user,{...j,expires_at:Date.now()+j.expires_in*1000});return Response.redirect(u.origin+'/?connected=1',302);}catch(e){const safeCode=typeof e?.code==='string'&&/^(feishu_oauth_\d+|token_response_invalid|token_response_not_json|token_transport_failed|credential_encrypt_failed|credential_save_failed|refresh_result_uncertain)$/.test(e.code)?e.code:'connection_save_failed';console.warn(JSON.stringify({event:'finance_oauth_failed',code:safeCode,...(Number.isSafeInteger(e?.upstreamCode)?{provider_code:e.upstreamCode}:{}),...(Number.isSafeInteger(e?.httpStatus)?{http_status:e.httpStatus}:{})}));return fail('飞书授权尚未完成，错误编号：'+safeCode+'。请将此编号告诉搭建助手。');}
}
