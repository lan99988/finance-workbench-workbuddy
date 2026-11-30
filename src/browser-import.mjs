import {MAX_ATTACHMENT_BATCH_BYTES,MAX_ATTACHMENT_BYTES} from './chatgpt-attachments.mjs';
import {createStatementStore} from './statement-store.mjs';
import {statementPreviewId} from './statement-service.mjs';
import {getWriteStatus} from './guard.mjs';

export const browserImportFiles = Symbol('verified owner uploads');

const documentKeys = new Set(['platform','kind','source_account','account_id','scope','period_start','period_end','bank_template']);
const fileTypes = {
  pdf:'application/pdf',
  eml:'message/rfc822',
  csv:'text/csv',
  xlsx:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};
const supported = {bank:new Set(['pdf','eml']), wechat:new Set(['csv','xlsx']), alipay:new Set(['csv','xlsx'])};
const identifier = value => typeof value === 'string' && value.length > 0 && value.length <= 200 &&
  value.trim() === value && !/[\u0000-\u001f]/.test(value);

function problem(code, safeMessage, httpStatus = 400) {
  return Object.assign(new Error(safeMessage), {code, safeMessage, httpStatus});
}

function tooLarge() {
  return problem('file_too_large','本次上传合计最多 24 MiB，每份文件最多 20 MiB。请按账期分批选择原件。',413);
}

async function readUploadForm(request) {
  const contentType = request.headers.get('content-type') ?? '';
  if (!/^multipart\/form-data;/i.test(contentType) || !request.body) {
    throw problem('attachment_reference_required','请在导入页面选择账单原件。',415);
  }
  const declared = request.headers.get('content-length');
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > MAX_ATTACHMENT_BATCH_BYTES)) throw tooLarge();
  const reader = request.body.getReader(), chunks = [];
  let size = 0;
  try {
    for (;;) {
      const {done,value} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_ATTACHMENT_BATCH_BYTES) {
        await reader.cancel();
        throw tooLarge();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  try {
    return await new Response(new Blob(chunks),{headers:{'content-type':contentType}}).formData();
  } catch {
    throw problem('invalid_upload_form','没有收到完整的上传表单，请重选原件后重试。');
  }
}

export async function prepareBrowserImport(request) {
  const form = await readUploadForm(request);
  const request_id = form.get('request_id'), sources = form.getAll('files');
  let docs;
  try { docs = JSON.parse(form.get('documents')); } catch {}
  if (!identifier(request_id) || form.getAll('request_id').length !== 1 || form.getAll('documents').length !== 1 ||
      [...form.keys()].some(key=>!['request_id','documents','files'].includes(key)) ||
      !sources.length || sources.length > 20 || !Array.isArray(docs) || docs.length !== sources.length) {
    throw problem('invalid_upload_form','每份账单原件需要一项来源信息，单批可选 1 至 20 份。');
  }
  const uploads = new Map(), files = [], documents = [];
  for (const [index,file] of sources.entries()) {
    const doc = docs[index];
    const cleanDocument = doc && typeof doc === 'object' && !Array.isArray(doc) &&
      Object.keys(doc).every(key=>documentKeys.has(key)) && (doc.kind ?? 'statement') === 'statement';
    if (!cleanDocument || !Object.hasOwn(supported,doc.platform) ||
        (doc.platform !== 'bank' && !identifier(doc.source_account))) {
      throw problem('invalid_upload_source','请为每份文件选择实际渠道，并填写微信或支付宝使用的来源账号。');
    }
    const name = file.name;
    const extension = typeof name === 'string' && name.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1];
    if (!(file instanceof Blob) || !file.size || !identifier(name) || /[/\\]/.test(name) || !supported[doc.platform].has(extension)) {
      throw problem('unsupported_upload_file','请选择对应渠道的原件。银行支持电子 PDF 和交行 EML，微信及支付宝支持 CSV 和 XLSX。');
    }
    if (file.size > MAX_ATTACHMENT_BYTES) throw tooLarge();
    // Store only short references in the write guard. The checked Blob is kept
    // in this invocation until the ordinary preview stores its original evidence.
    const sha256 = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',await file.arrayBuffer())),
      byte=>byte.toString(16).padStart(2,'0')).join('');
    const file_id = 'browser-' + sha256, descriptor = {
      source:'browser_upload',file_id,file_name:name,mime_type:fileTypes[extension],sha256,
    };
    const metadata = {...doc,kind:'statement'};
    const prior = uploads.get(file_id);
    if (prior) {
      if ([...documentKeys].every(key=>prior.document[key]===metadata[key])) continue;
      throw problem('upload_source_conflict','同一原件选了不同的来源信息，请核对后保留正确的一项。');
    }
    uploads.set(file_id,{name,blob:new Blob([file],{type:descriptor.mime_type}),sha256,document:metadata});
    files.push(descriptor);
    documents.push(metadata);
  }
  return {args:{request_id,files,documents},uploads};
}

export function verifiedBrowserFile(file, env) {
  const source = env[browserImportFiles]?.get(file?.file_id);
  if (!source || source.name !== file.file_name || source.blob.type !== file.mime_type || source.sha256 !== file.sha256) {
    throw problem('attachment_reference_required','这份文件没有随经过身份验证的上传请求到达。请在导入页面重新选择原件。');
  }
  return source;
}

export async function readBrowserImportStatus(env,user,request_id,readPreview) {
  if(!identifier(request_id))throw problem('invalid_request_id','请提供原请求编号。');
  const lock=await getWriteStatus(env,user,request_id);
  if(lock.tool && lock.tool!=='preview_finance_source_import'){
    return {status:'failed',code:'request_conflict',request_id,message:'此编号属于另一项写入。'};
  }
  if(lock.status==='running')return {status:'busy',request_id,message:'原账单仍在生成预览，请稍后核对原请求。'};
  if(lock.status==='unknown'){
    return {status:'unknown',request_id,phase:lock.phase,resume_available:true,
      message:'原预览仍需核实飞书凭证，可继续核对原请求。'};
  }
  if(lock.status!=='not_found')return lock;
  const result=await readPreview(await statementPreviewId(user,request_id));
  if(result.code==='preview_not_found'){
    return {status:'not_started',request_id,message:'当前没有这项上传的预览，可以按原编号重试原件。'};
  }
  return {...result,request_id};
}

export async function readBrowserImportOptions(env,user,loadLedger) {
  if (!env.FINANCE_STATEMENT_TABLE_IDS) return {status:'setup_required',message:'账单导入尚未绑定飞书来源表。'};
  const [ledger,documents] = await Promise.all([
    loadLedger(),
    createStatementStore(env,user).list('source_documents'),
  ]);
  if (ledger.status !== 'completed') return ledger;
  const accounts = ledger.accounts.filter(a=>a.status!=='inactive' && ['private','shared'].includes(a.ownership) && identifier(a.id))
    .map(a=>({id:a.id,name:typeof a.name==='string'&&a.name.trim()?a.name:a.id,ownership:a.ownership}))
    .sort((a,b)=>a.name.localeCompare(b.name,'zh-CN'));
  const sources = {wechat:[],alipay:[]};
  for (const {data} of documents) {
    if (data.state === 'retained' && data.kind === 'statement' && Object.hasOwn(sources,data.platform) &&
        identifier(data.source_account) && !sources[data.platform].includes(data.source_account)) {
      sources[data.platform].push(data.source_account);
    }
  }
  for (const values of Object.values(sources)) values.sort();
  return {status:'completed',accounts,sources};
}
