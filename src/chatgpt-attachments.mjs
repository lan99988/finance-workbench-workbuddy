export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
export const MAX_ATTACHMENT_BATCH_BYTES = 24 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 30_000;
const MAX_REDIRECTS = 3;
const MAX_NAME_LENGTH = 200;
const CHATGPT_HOSTS = new Set(['chatgpt.com', 'chat.openai.com']);
const STORAGE_HOSTS = new Set([
  'files.oaiusercontent.com', 'files.openai.com', 'oaidalleapiprodscus.blob.core.windows.net',
]);
const REGIONAL_HOST = /^sdmntpr[a-z][a-z0-9]{2,40}\.oaiusercontent\.com$/;
const ESTUARY_PATH = '/backend-api/estuary/content';
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const URI_SCHEME = /^[a-z][a-z\d+.-]*:/i;
const AUTH_SEGMENT = /^(?:auth|oauth2?|authorize|login|log-in|signin|sign-in|sso)(?:\.html?)?$/i;

export class AttachmentError extends Error {
  constructor(code, safeMessage, status = 'failed') {
    super(safeMessage);
    this.name = 'AttachmentError';
    this.code = code;
    this.safeMessage = safeMessage;
    this.status = status;
  }
}

function fail(code, message) {
  throw new AttachmentError(code, message);
}

function unsafeURL() {
  fail('unsafe_file', '文件下载地址不是受信任的 HTTPS 文件路径');
}

function hasSignature(url) {
  const signatures = url.searchParams.getAll('sig');
  return signatures.length === 1 && /^[^\s\u0000-\u001f\u007f]+$/u.test(signatures[0]);
}

function trustedFileURL(reference, fileId, base) {
  if (typeof reference !== 'string' || !reference || /[\s\\#\u0000-\u001f\u007f]/u.test(reference)) unsafeURL();
  const [address] = reference.split('?', 1);
  if ((!base || URI_SCHEME.test(address)) && !/^https:\/\/[^/]/i.test(address)) unsafeURL();
  // Check before URL parsing, which normalizes dot segments away.
  if (address.startsWith('///') || /^(?:https:)?\/\/[^/]*@/i.test(address) ||
      /(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i.test(address)) unsafeURL();

  let url;
  try {
    url = new URL(reference, base);
  } catch {
    unsafeURL();
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash) unsafeURL();

  const { hostname, pathname } = url;
  if (CHATGPT_HOSTS.has(hostname) && pathname === ESTUARY_PATH) {
    const ids = url.searchParams.getAll('id');
    if (ids.length !== 1 || ids[0] !== fileId || !/^[A-Za-z0-9_-]+$/.test(fileId) || !hasSignature(url)) {
      fail('unsafe_file', 'ChatGPT 签名文件链接缺少签名或与附件 ID 不匹配');
    }
    return url;
  }

  const segments = pathname.split('/').map(segment => {
    try {
      return decodeURIComponent(segment);
    } catch {
      unsafeURL();
    }
  });
  if (segments.some(segment => /[\/\\\u0000-\u001f\u007f]|%[a-f0-9]{2}/i.test(segment) ||
      AUTH_SEGMENT.test(segment))) unsafeURL();
  if (CHATGPT_HOSTS.has(hostname) && /^\/backend-api\/files\/[^/]/.test(pathname)) return url;
  if (REGIONAL_HOST.test(hostname) && /^\/files\/[^/]/.test(pathname) && hasSignature(url)) return url;
  // These exact storage origins also serve legacy object paths without a fixed prefix.
  if (STORAGE_HOSTS.has(hostname) && /^\/[^/]/.test(pathname)) return url;
  unsafeURL();
}

function displayName(value) {
  if (typeof value !== 'string' || value.length > MAX_NAME_LENGTH ||
      /[\/\\\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/u.test(value)) return undefined;
  const name = value.trim();
  if (!name || name === '.' || name === '..' || /^[a-z]:/i.test(name)) return undefined;
  return name;
}

export function validateFile(file) {
  if (!file || typeof file !== 'object' || Array.isArray(file)) fail('unsafe_file', 'files 每项须为对象');
  const { download_url: reference, file_id: fileId, file_name: fileName, size_bytes: size, sha256 } = file;
  const trimmed = typeof reference === 'string' ? reference.trim() : reference;
  if (trimmed == null || trimmed === '' ||
      (typeof trimmed === 'string' && (/^(?:sandbox:|file:|[a-z]:)/i.test(trimmed) ||
        (!URI_SCHEME.test(trimmed) && !trimmed.startsWith('//'))))) {
    fail('attachment_reference_required', '请重新添加原始附件以提供可下载的文件引用');
  }
  if (typeof fileId !== 'string' || !fileId.trim() || fileId !== fileId.trim() ||
      fileId.length > 200 || /[\u0000-\u001f]/.test(fileId)) {
    fail('invalid_input', 'file_id 须为不超过 200 字的非空字符串');
  }
  const url = trustedFileURL(reference, fileId);
  if (fileName !== undefined && fileName !== '' && !displayName(fileName)) {
    fail('unsafe_file', '文件名无效');
  }
  if (size !== undefined) {
    if (!Number.isSafeInteger(size) || size < 0) fail('invalid_input', 'size_bytes 须为非负整数');
    if (size > MAX_ATTACHMENT_BYTES) fail('file_too_large', '每个文件最大 20 MiB');
  }
  if (sha256 !== undefined && (typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(sha256))) {
    fail('invalid_input', 'sha256 须为 64 位十六进制字符串');
  }
  return url;
}

function contentDispositionName(header) {
  if (!header) return undefined;
  const parameters = /;\s*([\w*-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;"]*))\s*(?=;|$)/g;
  let ordinaryName;
  for (const [, key, quoted, token] of header.matchAll(parameters)) {
    const value = quoted === undefined ? token.trim() : quoted.replace(/\\(["\\])/g, '$1');
    const field = key.toLowerCase();
    if (field === 'filename') ordinaryName ??= displayName(value);
    if (field !== 'filename*') continue;
    const encoded = /^utf-8'[^']*'(.*)$/i.exec(value)?.[1];
    if (!encoded) continue;
    try {
      const name = displayName(decodeURIComponent(encoded));
      if (name) return name;
    } catch {
      // A malformed extended parameter can still have a valid filename fallback.
    }
  }
  return ordinaryName;
}

function cancelBody(body) {
  if (body) void body.cancel().catch(() => {});
}

async function fetchFileResponse(url, fileId, fetchImpl, signal) {
  for (let redirects = 0; ; redirects++) {
    signal.throwIfAborted();
    let response;
    try {
      response = await fetchImpl(url.href, { redirect: 'manual', credentials: 'omit', signal });
    } catch {
      fail('file_download_failed', '原始文件无法安全下载');
    }
    if (signal.aborted) {
      cancelBody(response.body);
      signal.throwIfAborted();
    }
    if (response.redirected || response.type === 'opaqueredirect') {
      cancelBody(response.body);
      fail('file_redirect_rejected', '文件下载发生未经校验的跳转');
    }
    if (!REDIRECT_STATUSES.has(response.status)) return response;
    cancelBody(response.body);
    const location = response.headers.get('location');
    if (!location || redirects >= MAX_REDIRECTS) fail('file_redirect_rejected', '文件下载的跳转缺少地址或次数过多');
    url = trustedFileURL(location, fileId, url);
  }
}

function expiredLink() {
  fail('file_link_expired', '文件下载链接已失效或无法访问，请重新添加附件');
}

function loginRequired() {
  fail('file_login_required', '文件下载需要登录或访问权限，请重新添加附件以获取可下载链接');
}

async function checkResponseDocument(blob, mediaType) {
  const prefix = new TextDecoder().decode(await blob.slice(0, 4096).arrayBuffer()).trimStart();
  const html = mediaType === 'text/html' || mediaType === 'application/xhtml+xml' ||
    /^(?:<!--[\s\S]*?-->\s*)*<(?:!doctype\s+html\b|html\b|head\b|title\b|body\b|form\b)/i.test(prefix);
  const json = mediaType === 'application/json' || mediaType.endsWith('+json') ||
    prefix.startsWith('{') || prefix.startsWith('[');
  const errorEnvelope = json && /"(?:errors?|error_description|detail|message|code|status(?:_code)?|login(?:_url)?)"\s*:/i.test(prefix);
  if (!html && !errorEnvelope) return;
  if (/expired|not[\s_-]+found|invalid[\s_-]+signature/i.test(prefix) ||
      (json && /"(?:status(?:_code)?|code)"\s*:\s*"?(?:403|404|410)\b/i.test(prefix))) expiredLink();
  if (html || /(?:log|sign)[\s_-]*in|unauthori[sz]ed|forbidden|(?:access|permission)[\s_-]*denied|auth(?:entication)?[\s_-]*required|not[\s_-]*authenticated/i.test(prefix) ||
      /"(?:status(?:_code)?|code)"\s*:\s*"?401\b/i.test(prefix)) loginRequired();
  if (/"(?:errors?|error_description|detail)"\s*:/i.test(prefix)) fail('file_download_failed', '文件下载返回了错误信息');
}

function responseLength(headers) {
  const length = headers.get('content-length');
  if (length === null) return undefined;
  if (!/^\d+$/.test(length)) fail('file_length_mismatch', '文件响应的长度无效');
  const declared = Number(length);
  if (declared > MAX_ATTACHMENT_BYTES) fail('file_too_large', '每个文件最大 20 MiB');
  // Fetch may decompress the body even when Content-Length still counts encoded bytes.
  const encoding = headers.get('content-encoding')?.trim().toLowerCase();
  if (!encoding || encoding === 'identity') return declared;
  return undefined;
}

async function readFileResponse(response, file, signal) {
  let reader;
  const cancel = () => cancelBody(reader ?? response.body);
  signal.addEventListener('abort', cancel, { once: true });
  try {
    signal.throwIfAborted();
    if (response.status === 401) loginRequired();
    if ([403, 404, 410].includes(response.status)) expiredLink();
    if (!response.ok) fail('file_download_failed', '原始文件下载失败');
    const { headers } = response;
    if (response.status === 206 || headers.has('content-range')) {
      fail('file_length_mismatch', '下载响应只包含部分文件');
    }
    const declared = responseLength(headers);
    const expected = file.size_bytes ?? declared;
    const chunks = [];
    let size = 0;
    if (response.body) {
      reader = response.body.getReader();
      while (true) {
        let chunk;
        try {
          chunk = await reader.read();
        } catch {
          if (!signal.aborted && expected !== undefined && size < expected) {
            fail('file_length_mismatch', '文件下载在达到预期长度前中断');
          }
          fail('file_download_failed', '原始文件无法安全下载');
        }
        signal.throwIfAborted();
        if (chunk.done) break;
        size += chunk.value.byteLength;
        if (size > MAX_ATTACHMENT_BYTES) fail('file_too_large', '文件实际内容超过 20 MiB');
        if (chunk.value.byteLength) chunks.push(chunk.value);
      }
    }
    const mediaType = headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() ?? '';
    const blob = new Blob(chunks, { type: mediaType || file.mime_type || 'application/octet-stream' });
    if (size > 0) await checkResponseDocument(blob, mediaType);
    if ((declared !== undefined && size !== declared) || (expected !== undefined && size !== expected)) {
      fail('file_length_mismatch', '文件实际长度与声明长度不符');
    }
    if (size === 0) fail('empty_file', '原始文件为空');
    if (file.sha256 !== undefined) {
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()));
      const actual = Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
      if (actual !== file.sha256.toLowerCase()) fail('file_integrity_mismatch', '文件 SHA-256 校验未通过');
    }
    const name = displayName(file.file_name) ?? contentDispositionName(headers.get('content-disposition')) ??
      displayName(file.file_id + '.bin') ?? 'attachment.bin';
    return { name, blob };
  } catch (error) {
    cancel();
    throw error;
  } finally {
    signal.removeEventListener('abort', cancel);
    reader?.releaseLock();
  }
}

export async function downloadChatGPTFile(file, fetchImpl = fetch) {
  const url = validateFile(file);
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new AttachmentError('file_timeout', '文件下载超时'));
      controller.abort();
    }, DOWNLOAD_TIMEOUT_MS);
  });
  const job = fetchFileResponse(url, file.file_id, fetchImpl, controller.signal)
    .then(response => readFileResponse(response, file, controller.signal));
  try {
    return await Promise.race([job, timeout]);
  } catch (error) {
    controller.abort();
    if (error instanceof AttachmentError) throw error;
    fail('file_download_failed', '原始文件无法安全下载');
  } finally {
    clearTimeout(timer);
  }
}
