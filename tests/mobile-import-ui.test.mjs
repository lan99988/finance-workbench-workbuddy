import assert from 'node:assert/strict';
import {File} from 'node:buffer';
import test from 'node:test';
import {setImmediate as settled} from 'node:timers/promises';
import vm from 'node:vm';
import {parse} from 'parse5';
import {mobileImportScript, mobileImportStyles, renderMobileImport} from '../src/mobile-import-ui.mjs';

const endpoint = '/v1/finance/source-imports';
const options = {
  status: 'completed',
  accounts: [{id: 'shared-bank', name: '共同银行卡', ownership: 'shared'}],
  sources: {wechat: ['已登记微信'], alipay: ['已登记支付宝']}
};
const preview = {
  status: 'completed', preview_id: 'preview-test', revision: 'revision-1',
  summary: {new: 1, duplicate: 0, review: 0, inactive: 0},
  coverage: [], items: [], goods: [], reimbursement: {automatic: [], review: []}
};

class Element extends EventTarget {
  attributes = new Map();
  childNodes = [];
  files = [];
  classList = {
    toggle: (name, force) => {
      const classes = new Set(this.className.split(/\s+/).filter(Boolean));
      const add = force ?? !classes.has(name);
      if (add) classes.add(name);
      else classes.delete(name);
      this.className = [...classes].join(' ');
      return add;
    }
  };

  constructor(tag) {
    super();
    this.localName = tag;
  }

  get children() { return this.childNodes.filter(node => node instanceof Element); }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  removeAttribute(name) { this.attributes.delete(name); }
  get className() { return this.getAttribute('class') ?? ''; }
  set className(name) { this.setAttribute('class', name); }
  get id() { return this.getAttribute('id') ?? ''; }
  set id(id) { this.setAttribute('id', id); }
  get type() { return this.getAttribute('type') ?? (this.localName === 'button' ? 'submit' : 'text'); }
  set type(type) { this.setAttribute('type', type); }
  get hidden() { return this.attributes.has('hidden'); }
  set hidden(value) { value ? this.setAttribute('hidden', '') : this.removeAttribute('hidden'); }
  get disabled() { return this.attributes.has('disabled'); }
  set disabled(value) { value ? this.setAttribute('disabled', '') : this.removeAttribute('disabled'); }

  get textContent() { return this.childNodes.map(node => node instanceof Element ? node.textContent : node).join(''); }
  set textContent(text) { this.replaceChildren(String(text)); }
  get options() { return this.querySelectorAll('option'); }

  get value() {
    if (this.localName === 'output') return this.textContent;
    if (this.localName === 'select') {
      const selected = this.options.find(option => option.selected || option.attributes.has('selected'));
      return this.currentValue ?? (selected ?? this.options[0])?.value ?? '';
    }
    return this.currentValue ?? this.getAttribute('value') ?? (this.localName === 'option' ? this.textContent : '');
  }

  set value(value) {
    if (this.localName === 'output') this.textContent = value;
    else if (this.localName === 'select') this.currentValue = this.options.find(option => option.value === String(value))?.value ?? '';
    else {
      this.currentValue = String(value);
      if (this.type === 'file' && value === '') this.files = [];
    }
  }

  append(...nodes) {
    for (const node of nodes) {
      if (node instanceof Element) node.parentElement = this;
      this.childNodes.push(node);
    }
  }

  replaceChildren(...nodes) {
    for (const child of this.children) child.parentElement = null;
    this.childNodes = [];
    this.currentValue = undefined;
    this.append(...nodes);
  }

  querySelectorAll(selector) {
    const matches = node => selector.startsWith('#') ? node.id === selector.slice(1) : node.localName === selector;
    return this.children.flatMap(child => [...(matches(child) ? [child] : []), ...child.querySelectorAll(selector)]);
  }

  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
  focus() {}
}

function fromHTML(node) {
  if (node.nodeName === '#text') return [node.value];
  if (!node.tagName) return [];
  const element = new Element(node.tagName);
  for (const {name, value} of node.attrs) element.setAttribute(name, value);
  element.append(...node.childNodes.flatMap(fromHTML));
  return [element];
}

function fire(element, type) {
  const event = new Event(type, {bubbles: true, cancelable: true});
  Object.defineProperty(event, 'target', {value: element});
  for (let current = element; current && !event.cancelBubble; current = current.parentElement) {
    current.dispatchEvent(event);
  }
  return event;
}

function isAvailable(element) {
  if (!element || element.disabled) return false;
  for (let current = element; current; current = current.parentElement) {
    if (current.hidden || (current.localName === 'fieldset' && current.disabled)) return false;
  }
  return true;
}

async function openImport(storage = new Map()) {
  assert.equal(typeof mobileImportStyles, 'string');
  assert.equal(typeof mobileImportScript, 'string');
  const document = new Element('#document');
  document.append(...parse(renderMobileImport()).childNodes.flatMap(fromHTML));
  document.getElementById = id => document.querySelector('#' + id);
  document.createElement = name => new Element(name);

  const location = new URL('https://finance.test/import');
  let nextId = 0;
  const crypto = {randomUUID: () => 'request-' + ++nextId};
  const requests = [];
  function fetch(url, init = {}) {
    const target = new URL(url, location);
    assert.equal(target.origin, location.origin);
    return new Promise((resolve, reject) => requests.push({
      path: target.pathname, query: target.searchParams, method: init.method ?? 'GET', body: init.body,
      async respond(body, status = 200) {
        resolve(Response.json(body, {status}));
        await settled();
      },
      async disconnect() {
        reject(new TypeError('Failed to fetch'));
        await settled();
      }
    }));
  }

  const sessionStorage = {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, String(value)),
    removeItem: key => storage.delete(key)
  };
  const window = Object.assign(new EventTarget(), {document, location, crypto, fetch, sessionStorage});
  document.parentElement = window;
  vm.runInNewContext(mobileImportScript, {window, document, location, crypto, fetch, File, FormData, URL},
    {filename: 'mobile-import.js'});
  await settled();

  function get(id) {
    const element = document.getElementById(id);
    assert.ok(element, '找不到 #' + id);
    return element;
  }

  function request(method, path) {
    const call = requests.shift();
    assert.ok(call, '缺少 ' + method + ' ' + path);
    assert.deepEqual([call.method, call.path], [method, path]);
    return call;
  }

  await request('GET', '/api/finance/import/options').respond(options);
  return {
    get, request,
    available: id => isAvailable(document.getElementById(id)),
    assertIdle: () => assert.equal(requests.length, 0, '页面发出了额外的请求'),
    selectFiles(files) {
      const input = get('import-files');
      assert.equal(input.type, 'file');
      assert.ok(isAvailable(input));
      input.files = Object.assign([...files], {item: index => files[index] ?? null});
      fire(input, 'input');
      fire(input, 'change');
    },
    choose(id, value) {
      const select = get(id);
      assert.equal(select.localName, 'select');
      assert.ok(isAvailable(select), '#' + id + ' 当前不可用');
      assert.ok(select.options.some(option => option.value === value && !option.disabled), '#' + id + ' 缺少选项 ' + value);
      select.value = value;
      fire(select, 'input');
      fire(select, 'change');
    },
    async submit() {
      const form = get('import-form');
      assert.equal(form.localName, 'form');
      assert.ok(fire(form, 'submit').defaultPrevented);
      await settled();
    },
    async click(id) {
      const button = get(id);
      assert.equal(button.localName, 'button');
      assert.ok(isAvailable(button), '#' + id + ' 当前不可用');
      if (!fire(button, 'click').defaultPrevented && button.type === 'submit') {
        for (let parent = button.parentElement; parent; parent = parent.parentElement) {
          if (parent.localName === 'form') { fire(parent, 'submit'); break; }
        }
      }
      await settled();
    }
  };
}

const bankFile = () => new File([new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x00, 0xff])],
  '银行账单.pdf', {type: 'application/pdf'});

async function getUpload(page, originals) {
  const call = page.request('POST', endpoint + '/upload');
  const data = call.body;
  assert.ok(data instanceof FormData);
  const requestId = data.get('request_id');
  assert.equal(typeof requestId, 'string');
  assert.match(requestId, /\S/);
  const files = data.getAll('files');
  assert.equal(files.length, originals.length);
  for (const [index, file] of files.entries()) {
    const original = originals[index];
    assert.ok(file instanceof File);
    assert.equal(file.name, original.name);
    assert.equal(file.type, original.type);
    assert.deepEqual(await file.arrayBuffer(), await original.arrayBuffer());
  }
  return {call, requestId, documents: JSON.parse(data.get('documents'))};
}

async function uploadBank(page) {
  const files = [bankFile()];
  page.selectFiles(files);
  page.choose('import-platform-0', 'bank');
  await page.submit();
  return {files, ...await getUpload(page, files)};
}

function getCommit(page, draft, uploadId) {
  const call = page.request('POST', endpoint + '/commit');
  const body = JSON.parse(call.body);
  assert.equal(typeof body.request_id, 'string');
  assert.match(body.request_id, /\S/);
  assert.notEqual(body.request_id, uploadId);
  assert.deepEqual(body, {preview_id: draft.preview_id, revision: draft.revision, request_id: body.request_id});
  return {call, body};
}

async function checkOriginal(page, requestId) {
  assert.ok(page.available('import-request-id'));
  assert.ok(page.get('import-request-id').textContent.includes(requestId));
  await page.click('import-check');
  return page.request('GET', endpoint + '/requests/' + encodeURIComponent(requestId));
}

test('原文件及各自的配置随表单上传，预览后点击确认才提交', async () => {
  const page = await openImport();
  const files = [
    bankFile(),
    new File(['原始邮件'], '银行卡账单.eml', {type: 'message/rfc822'}),
    new File(['原始交易,¥1'], '微信账单.csv', {type: 'text/csv'}),
    new File([new Uint8Array([0x50, 0x4b, 0xff])], '支付宝账单.xlsx',
      {type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'})
  ];
  page.selectFiles(files);
  page.choose('import-platform-0', 'bank');
  page.choose('import-platform-1', 'bank');
  page.choose('import-account-1', 'shared-bank');
  page.choose('import-platform-2', 'wechat');
  page.choose('import-source-2', '已登记微信');
  page.choose('import-scope-2', 'shared');
  page.choose('import-platform-3', 'alipay');
  page.choose('import-source-3', 'custom');
  const custom = page.get('import-custom-source-3');
  assert.ok(isAvailable(custom));
  custom.value = '自定义支付宝账户';
  fire(custom, 'input');
  fire(custom, 'change');

  assert.equal(page.available('import-confirm'), false);
  await page.submit();
  const upload = await getUpload(page, files);
  assert.equal(upload.documents.length, files.length);
  const [bankAuto, bankBound, wechat, alipay] = upload.documents;
  assert.deepEqual(upload.documents.map(document => document.platform), ['bank', 'bank', 'wechat', 'alipay']);
  assert.ok(bankAuto.account_id == null, '已留空的银行账户应允许按卡尾号匹配');
  assert.equal(bankBound.account_id, 'shared-bank');
  assert.equal(wechat.source_account, '已登记微信');
  assert.equal(wechat.scope, 'shared');
  assert.equal(alipay.source_account, '自定义支付宝账户');
  assert.equal(Object.hasOwn(alipay, 'scope'), false, '留空的消费归属应省略');

  await upload.call.respond(preview);
  page.assertIdle();
  const status = page.get('import-status');
  assert.ok(status.localName === 'output' || ['status', 'alert'].includes(status.getAttribute('role'))
    || ['polite', 'assertive'].includes(status.getAttribute('aria-live')));
  assert.match(status.textContent, /\S/);
  await page.click('import-confirm');
  const commit = getCommit(page, preview, upload.requestId);
  await commit.call.respond({status: 'completed', request_id: commit.body.request_id,
    imported: 1, commit_confirmed: true, verified: true});
  page.assertIdle();
});

test('上传断网后按原号查询，允许重启后沿用原号及原文件配置', async () => {
  const page = await openImport();
  const first = await uploadBank(page);
  await first.call.disconnect();
  page.assertIdle();
  assert.equal(page.available('import-confirm'), false);

  const unknown = await checkOriginal(page, first.requestId);
  assert.equal(unknown.query.get('intent'),'preview');
  await unknown.respond({status: 'unknown', request_id: first.requestId}, 409);
  page.assertIdle();
  assert.equal(page.available('import-restart'), false);

  const checked = await checkOriginal(page, first.requestId);
  await checked.respond({status: 'restart'});
  page.assertIdle();
  await page.click('import-restart');
  const retry = await getUpload(page, first.files);
  assert.equal(retry.requestId, first.requestId);
  assert.deepEqual(retry.documents, first.documents);
  await retry.call.respond(preview);
  assert.ok(page.available('import-confirm'));
  page.assertIdle();
});

test('上传响应丢失时能按原号找回已生成的账单预览', async () => {
  const page = await openImport();
  const first = await uploadBank(page);
  await first.call.disconnect();
  const lookup = await checkOriginal(page, first.requestId);
  assert.equal(lookup.query.get('intent'), 'preview');
  await lookup.respond({...preview, request_id: first.requestId});
  page.assertIdle();
  assert.ok(page.available('import-confirm'));
});

test('确认提交结果未知时查提交号，允许重启后保持相同提交 JSON', async () => {
  const page = await openImport();
  const upload = await uploadBank(page);
  await upload.call.respond(preview);
  await page.click('import-confirm');
  const first = getCommit(page, preview, upload.requestId);
  await first.call.respond({status: 'unknown', request_id: first.body.request_id}, 409);
  page.assertIdle();
  assert.equal(page.available('import-confirm'), false);
  assert.equal(page.available('import-restart'), false);

  const checked = await checkOriginal(page, first.body.request_id);
  await checked.respond({status: 'restart'});
  page.assertIdle();
  await page.click('import-restart');
  const retry = getCommit(page, preview, upload.requestId);
  assert.deepEqual(retry.body, first.body);
  await retry.call.respond({status: 'completed', request_id: retry.body.request_id,
    imported: 1, commit_confirmed: true, verified: true});
  page.assertIdle();
});

test('过期预览返回新版本，须再次点击确认才提交该版本', async () => {
  const page = await openImport();
  const upload = await uploadBank(page);
  await upload.call.respond(preview);
  await page.click('import-confirm');
  const first = getCommit(page, preview, upload.requestId);
  const refreshed = {...preview, status: 'stale_preview', revision: 'revision-2',
    summary: {...preview.summary, duplicate: 1, new: 0}};
  await first.call.respond(refreshed, 409);
  page.assertIdle();
  await page.click('import-confirm');
  const second = getCommit(page, refreshed, upload.requestId);
  await second.call.respond({status: 'completed', request_id: second.body.request_id,
    imported: 0, commit_confirmed: true, verified: true});
  page.assertIdle();
});

test('刷新后仅保留原提交号，核实后由用户继续原请求', async () => {
  const storage = new Map();
  const original = await openImport(storage);
  const upload = await uploadBank(original);
  await upload.call.respond(preview);
  await original.click('import-confirm');
  const submitted = getCommit(original, preview, upload.requestId);
  await submitted.call.disconnect();

  const restarted = await openImport(storage);
  restarted.assertIdle();
  assert.equal(restarted.available('import-confirm'), false);
  const id = submitted.body.request_id;
  const check = await checkOriginal(restarted, id);
  await check.respond({status: 'unknown', request_id: id, code: 'statement_commit_pending',
    ready_to_finalize: true, verified: true, commit_confirmed: false}, 409);
  restarted.assertIdle();
  await restarted.click('import-restart');
  const continuation = restarted.request('POST', endpoint + '/requests/' + encodeURIComponent(id) + '/resume');
  assert.deepEqual(JSON.parse(continuation.body), {});
  await continuation.respond({status: 'succeeded', business_status: 'needs_review', request_id: id,
    preview_id: preview.preview_id, verified: true, commit_confirmed: true, imported: 1, review_count: 1});
  assert.match(restarted.get('import-status').textContent, /已入账 1 笔.*1 笔待核对/);
  assert.equal(restarted.available('import-check'), false);
  assert.equal(storage.size, 0);
  restarted.assertIdle();
});

test('明细分页携带版本与游标，版本过期时替换可见预览', async () => {
  const page = await openImport();
  const upload = await uploadBank(page);
  const coverage = [{document_id: 'bank-demo', platform: 'bank'}];
  const item = (amount_minor, status = 'new') => ({document_id: 'bank-demo', status, amount_minor});
  const previewPath = endpoint + '/' + preview.preview_id;
  await upload.call.respond({...preview, coverage, cursor: '1', items: [item(105)]});

  await page.click('import-more');
  const next = page.request('GET', previewPath);
  assert.deepEqual(Object.fromEntries(next.query), {cursor: '1', revision: preview.revision});
  await next.respond({...preview, coverage, cursor: '2', items: [item(250, 'review')]});
  assert.match(page.get('import-items').textContent, /银行.*1\.05.*待核对.*2\.50/);

  await page.click('import-more');
  const stale = page.request('GET', previewPath);
  assert.deepEqual(Object.fromEntries(stale.query), {cursor: '2', revision: preview.revision});
  await stale.respond({...preview, status: 'stale_preview', revision: 'revision-2', coverage, items: [item(499)]}, 409);
  assert.match(page.get('import-items').textContent, /4\.99/);
  assert.doesNotMatch(page.get('import-items').textContent, /1\.05|2\.50/);
  assert.equal(page.available('import-more'), false);
  assert.equal(page.available('import-confirm'), true);
  page.assertIdle();
});
