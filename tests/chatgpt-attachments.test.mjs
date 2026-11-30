import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AttachmentError,
  MAX_ATTACHMENT_BATCH_BYTES,
  MAX_ATTACHMENT_BYTES,
  downloadChatGPTFile,
  validateFile,
} from '../src/chatgpt-attachments.mjs';

const SDK_ID = 'file-A1b2C3d4E5f6G7h8J9k0Lm';
const OTHER_SDK_ID = 'file-Z1b2C3d4E5f6G7h8J9k0Lm';
const estuaryUrl = id => `https://chatgpt.com/backend-api/estuary/content?id=${id}&ts=495000&p=fs&cid=1&sig=${'a'.repeat(64)}&v=0`;
const sdkFile = { file_id: SDK_ID, download_url: estuaryUrl(SDK_ID) };
const storageFile = {
  file_id: 'mock-receipt',
  download_url: 'https://files.oaiusercontent.com/mock-receipt.png',
};
const regionalOrigin = 'https://sdmntprkoreacentral.oaiusercontent.com';
const regionalUrl = `${regionalOrigin}/files/mock-receipt.png?sig=synthetic`;
const mockImage = (body = 'abc', headers = {}) =>
  new Response(body, { headers: { 'content-type': 'image/png', ...headers } });
const redirect = (location, status = 302) =>
  new Response(null, { status, headers: { location } });

function mockFetch(...responses) {
  const calls = [];
  return {
    calls,
    async fetchImpl(url, init) {
      calls.push({ url: String(url), init });
      const response = responses[calls.length - 1];
      assert.ok(response, `unexpected mock request to ${url}`);
      return response;
    },
  };
}

function withAttachmentCode(code) {
  return error => {
    assert.ok(error instanceof AttachmentError, String(error));
    assert.equal(error.code, code);
    assert.equal(error.status, 'failed');
    assert.equal(typeof error.safeMessage, 'string');
    assert.ok(error.safeMessage.trim());
    return true;
  };
}

test('accepts an estuary URL only for its matching SDK file ID over HTTPS', async () => {
  const url = validateFile(sdkFile);
  assert.ok(url instanceof URL);
  assert.equal(url.href, sdkFile.download_url);

  const { fetchImpl, calls } = mockFetch();
  for (const file of [
    { ...sdkFile, file_id: OTHER_SDK_ID },
    { ...sdkFile, download_url: sdkFile.download_url.replace(/&sig=[^&]+/, '') },
    { ...sdkFile, download_url: sdkFile.download_url + '&sig=duplicate' },
    { ...sdkFile, download_url: sdkFile.download_url + '&id=' + OTHER_SDK_ID },
    { ...sdkFile, download_url: sdkFile.download_url.replace('/estuary/content', '/estuary/content/extra') },
    { ...sdkFile, download_url: sdkFile.download_url.replace('/estuary/content', '/estuary/../estuary/content') },
    { ...sdkFile, download_url: sdkFile.download_url.replace('https:', 'http:') },
    { ...storageFile, download_url: 'https://files.oaiusercontent.com.example.test/mock.png' },
  ]) {
    await assert.rejects(downloadChatGPTFile(file, fetchImpl), withAttachmentCode('unsafe_file'));
  }
  assert.deepEqual(calls, []);
});

test('requires a downloadable reference before making a request', async () => {
  const { fetchImpl, calls } = mockFetch();
  const missing = { file_id: SDK_ID };
  const localReferences = [
    'sandbox:/mnt/data/mock.png',
    'file:///C:/fixtures/mock.png',
    'C:\\fixtures\\mock.png',
    '/mnt/data/mock.png',
  ];
  for (const file of [missing, ...localReferences.map(download_url => ({ ...missing, download_url }))]) {
    await assert.rejects(downloadChatGPTFile(file, fetchImpl),
      withAttachmentCode('attachment_reference_required'), file.download_url ?? 'missing URL');
  }
  assert.deepEqual(calls, []);
});

test('keeps existing storage routes and passes through mocked image bytes', async () => {
  for (const download_url of [
    storageFile.download_url,
    'https://files.openai.com/mock-receipt.png',
    'https://oaidalleapiprodscus.blob.core.windows.net/fixtures/mock-receipt.png?sig=synthetic',
    `https://chatgpt.com/backend-api/files/${storageFile.file_id}/download`,
    `https://chat.openai.com/backend-api/files/${storageFile.file_id}/download`,
    regionalUrl,
  ]) {
    const { fetchImpl, calls } = mockFetch(mockImage());
    const { blob } = await downloadChatGPTFile({ ...storageFile, download_url }, fetchImpl);
    assert.equal(calls[0]?.url, download_url);
    assert.ok(blob instanceof Blob);
    assert.equal(blob.type, 'image/png');
    assert.equal(await blob.text(), 'abc');
  }
});

test('follows known file routes manually without credentials and reuses the signal', async () => {
  const finalLocation = '/files/mock-original.png?sig=synthetic';
  const { fetchImpl, calls } = mockFetch(redirect(regionalUrl), redirect(finalLocation, 307), mockImage());
  const { blob } = await downloadChatGPTFile(sdkFile, fetchImpl);
  assert.equal(await blob.text(), 'abc');
  assert.deepEqual(calls.map(({ url }) => url), [
    sdkFile.download_url,
    regionalUrl,
    `${regionalOrigin}${finalLocation}`,
  ]);

  const { signal } = calls[0].init;
  assert.ok(signal instanceof AbortSignal);
  for (const { init } of calls) {
    assert.equal(init.redirect, 'manual');
    assert.equal(init.credentials, 'omit');
    assert.equal(init.signal, signal);
    const headers = new Headers(init.headers);
    assert.equal(headers.has('authorization'), false);
    assert.equal(headers.has('cookie'), false);
  }
});

test('validates later redirect targets before fetching them', async () => {
  for (const target of [
    'https://downloads.example.test/mock.png',
    'https://127.0.0.1/mock.png',
    'https://unapproved-storage.blob.core.windows.net/fixtures/mock.png',
    'https://files.openai.com/login',
    'https://chatgpt.com/auth/login',
    `${regionalOrigin}/files/unsigned.png`,
    estuaryUrl(OTHER_SDK_ID),
  ]) {
    const { fetchImpl, calls } = mockFetch(redirect(regionalUrl), redirect(target));
    await assert.rejects(downloadChatGPTFile(sdkFile, fetchImpl), withAttachmentCode('unsafe_file'), target);
    assert.deepEqual(calls.map(({ url }) => url), [sdkFile.download_url, regionalUrl], target);
  }
});

test('bounds the number of requests even for distinct valid redirect targets', async () => {
  const redirects = Array.from({ length: 16 }, (_, index) =>
    redirect(`/files/mock-${index}.png?sig=synthetic`));
  const { fetchImpl, calls } = mockFetch(...redirects, mockImage());

  await assert.rejects(downloadChatGPTFile({ ...storageFile, download_url: regionalUrl }, fetchImpl),
    withAttachmentCode('file_redirect_rejected'));
  assert.equal(calls.length, 4);
});

test('rejects redirects without a location and responses already redirected by fetch', async () => {
  const alreadyRedirected = mockImage();
  Object.defineProperty(alreadyRedirected, 'redirected', { value: true });
  for (const response of [new Response(null, { status: 302 }), alreadyRedirected]) {
    const { fetchImpl, calls } = mockFetch(response);
    await assert.rejects(downloadChatGPTFile(sdkFile, fetchImpl), withAttachmentCode('file_redirect_rejected'));
    assert.equal(calls.length, 1);
  }
});

test('shares a 30-second deadline across redirects and cancels a stalled body', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let firstResponse, bodyStarted, cancelled = false;
  const firstHop = new Promise(resolve => { firstResponse = resolve; });
  const reading = new Promise(resolve => { bodyStarted = resolve; });
  const stalled = new ReadableStream({
    pull() { bodyStarted(); },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });

  let signal;
  const result = downloadChatGPTFile(sdkFile, async (url, init) => {
    signal = init.signal;
    return url === sdkFile.download_url ? firstHop : mockImage(stalled);
  });
  const rejection = assert.rejects(result, withAttachmentCode('file_timeout'));
  t.mock.timers.tick(20_000);
  firstResponse(redirect(regionalUrl));
  await reading;
  t.mock.timers.tick(9_999);
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(1);
  await rejection;
  assert.equal(signal.aborted, true);
  assert.equal(cancelled, true);
});

test('enforces the 20 MiB maximum for declared and streamed bytes', async () => {
  const byteLimit = 20 * 1024 * 1024;
  assert.equal(MAX_ATTACHMENT_BYTES, byteLimit);
  assert.equal(MAX_ATTACHMENT_BATCH_BYTES, 24 * 1024 * 1024);

  const stream = new ReadableStream({
    start(controller) {
      const chunk = new Uint8Array(1024 * 1024);
      for (let index = 0; index < 21; index += 1) controller.enqueue(chunk);
      controller.close();
    },
  });
  for (const [file, response] of [
    [storageFile, mockImage('abc', { 'content-length': String(byteLimit + 1) })],
    [storageFile, mockImage(stream)],
    [{ ...storageFile, size_bytes: byteLimit + 1 }, mockImage()],
  ]) {
    const { fetchImpl } = mockFetch(response);
    await assert.rejects(downloadChatGPTFile(file, fetchImpl), withAttachmentCode('file_too_large'));
  }
});

test('rejects an empty stream, a truncated body and a mismatched SDK length', async () => {
  const empty = new ReadableStream({ start(controller) { controller.close(); } });
  for (const [file, response, code] of [
    [storageFile, mockImage(empty), 'empty_file'],
    [storageFile, mockImage('abc', { 'content-length': '4' }), 'file_length_mismatch'],
    [storageFile, new Response('ab', { status: 206, headers: { 'content-range': 'bytes 0-1/3' } }), 'file_length_mismatch'],
    [{ ...storageFile, size_bytes: 2 }, mockImage(), 'file_length_mismatch'],
  ]) {
    const { fetchImpl } = mockFetch(response);
    await assert.rejects(downloadChatGPTFile(file, fetchImpl), withAttachmentCode(code));
  }
});

test('accepts matching size and SHA-256 and detects an equal-length content change', async () => {
  const file = {
    ...storageFile,
    size_bytes: 3,
    sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  };
  const valid = mockFetch(mockImage('abc', { 'content-length': '3' }));
  const { blob } = await downloadChatGPTFile(file, valid.fetchImpl);
  assert.equal(blob.size, 3);
  assert.equal(await blob.text(), 'abc');

  // Fetch exposes decoded bytes, while a compressed Content-Length counts the wire representation.
  const compressed = mockFetch(mockImage('abc', { 'content-length': '23', 'content-encoding': 'gzip' }));
  assert.equal((await downloadChatGPTFile(file, compressed.fetchImpl)).blob.size, 3);

  const changed = mockFetch(mockImage('abd', { 'content-length': '3' }));
  await assert.rejects(downloadChatGPTFile(file, changed.fetchImpl),
    withAttachmentCode('file_integrity_mismatch'));
});

test('distinguishes login pages and errors from expired or missing attachments', async () => {
  const htmlLogin = new Response('<!doctype html><html><title>Log in to ChatGPT</title>' +
    '<form action="/auth/login">Log in</form></html>', { headers: { 'content-type': 'text/html' } });
  const jsonLogin = Response.json({ error: { code: 'login_required', message: 'Login required' } });
  for (const response of [new Response(null, { status: 401 }), htmlLogin, jsonLogin]) {
    const { fetchImpl } = mockFetch(response);
    await assert.rejects(downloadChatGPTFile(sdkFile, fetchImpl), withAttachmentCode('file_login_required'));
  }

  const jsonExpired = Response.json({ error: { code: 'link_expired', message: 'File download link has expired' } });
  const jsonMissing = Response.json({ detail: 'File not found' });
  for (const response of [
    ...[403, 404, 410].map(status => new Response(null, { status })),
    jsonExpired,
    jsonMissing,
  ]) {
    const { fetchImpl } = mockFetch(response);
    await assert.rejects(downloadChatGPTFile(sdkFile, fetchImpl), withAttachmentCode('file_link_expired'));
  }
});

test('keeps signed URLs and provider messages out of surfaced transport errors', async () => {
  await assert.rejects(downloadChatGPTFile(sdkFile, async url => {
    throw new Error('private provider message ' + url);
  }), error => {
    withAttachmentCode('file_download_failed')(error);
    assert.doesNotMatch(error.stack, /sig=|private provider message/);
    assert.doesNotMatch(JSON.stringify(error), /sig=|private provider message/);
    return true;
  });
});

test('uses a safe display name in explicit, UTF-8 and plain header precedence', async () => {
  const utf8Header = `attachment; filename="legacy.png"; filename*=UTF-8''%E6%94%B6%E6%8D%AE.png`;
  for (const [file, disposition, expected] of [
    [{ ...storageFile, file_name: 'chosen.png' }, utf8Header, 'chosen.png'],
    [storageFile, utf8Header, '收据.png'],
    [storageFile, 'attachment; filename="receipt copy.png"', 'receipt copy.png'],
  ]) {
    const { fetchImpl } = mockFetch(mockImage('abc', { 'content-disposition': disposition }));
    assert.equal((await downloadChatGPTFile(file, fetchImpl)).name, expected);
  }

  const { fetchImpl } = mockFetch(mockImage('abc', {
    'content-disposition': `attachment; filename*=UTF-8''..%2Freceipt%0A.png`,
  }));
  const { name } = await downloadChatGPTFile(storageFile, fetchImpl);
  assert.ok(name.trim() && name !== '.' && name !== '..');
  assert.doesNotMatch(name, /[/\\\u0000-\u001f\u007f]/);
});
