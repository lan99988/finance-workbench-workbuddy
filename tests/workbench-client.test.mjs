import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {setImmediate as settled} from 'node:timers/promises';
import {workbenchScript} from '../src/workbench-client.mjs';
import {monthlyTrend, trendBills} from './workbench-trend-fixture.mjs';

class Element extends EventTarget {
  children = [];
  attributes = new Map();
  dataset = {};
  text = '';
  value = '';

  get textContent() {
    return this.text + this.children.map(child => child.textContent).join('');
  }

  set textContent(text) {
    this.text = text;
    this.children = [];
  }

  append(...children) {
    this.children.push(...children);
    for (const child of children) child.parent = this;
  }

  after(element) {
    const siblings = this.parent.children;
    siblings.splice(siblings.indexOf(this) + 1, 0, element);
    element.parent = this.parent;
  }

  replaceChildren(...children) {
    this.textContent = '';
    this.append(...children);
  }

  setAttribute(key, value) { this.attributes.set(key, value); }
  removeAttribute(key) { this.attributes.delete(key); }
  focus() { this.focused = true; }
}

function start(hash = 'overview') {
  const ids = Object.fromEntries(['content', 'heading', 'subtitle', 'month', 'month-wrapper',
    'as-of', 'refresh', 'ledger'].map(id => [id, new Element()]));
  const toolbar = new Element();
  toolbar.append(ids['month-wrapper'], ids['as-of'], ids.refresh);
  const skip = new Element();
  const location = {hash: '#' + hash};
  const window = new EventTarget();
  let nextId = 0;
  const document = Object.assign(new EventTarget(), {
    visibilityState: 'visible',
    getElementById: id => ids[id],
    querySelector: () => skip,
    querySelectorAll: () => [],
    createElement: tag => Object.assign(new Element(), {tag}),
    createElementNS: (namespace, tag) => Object.assign(new Element(), {tag, namespace}),
    createTextNode: text => Object.assign(new Element(), {textContent: text})
  });
  const requests = [];
  const timers = [];
  vm.runInNewContext(workbenchScript, {
    window, location, document, URL, URLSearchParams, AbortController,
    crypto: {randomUUID: () => 'request-' + ++nextId},
    setInterval: (callback, interval) => timers.push({callback, interval}),
    fetch: (url, options) => new Promise(resolve => {
      const {pathname, searchParams: query} = new URL(url, 'https://finance.test');
      requests.push({
        pathname, query, method: options.method || 'GET', body: options.body && JSON.parse(options.body),
        section: query.get('section'), month: query.get('month'), refresh: query.get('refresh'),
        signal: options.signal,
        respond: async (body, status = 200) => {
          resolve({status, ok: status >= 200 && status < 300, json: async () => body});
          await settled();
        }
      });
    })
  });
  return {
    ids, toolbar, requests, timers, document,
    navigate(section) {
      location.hash = '#' + section;
      window.dispatchEvent(new Event('hashchange'));
    },
    select(month) {
      ids.month.value = month;
      ids.month.dispatchEvent(new Event('change'));
    },
    refresh() { ids.refresh.dispatchEvent(new Event('click')); },
    tick() { for (const timer of timers) timer.callback(); },
    get hash() { return location.hash; },
    get content() { return ids.content.textContent; },
    get status() { return toolbar.textContent; }
  };
}

function find(root, tag, label) {
  if (root.tag === tag && (label === undefined || root.text === label)) return root;
  for (const child of root.children) {
    const match = find(child, tag, label);
    if (match) return match;
  }
}

function findAll(root, predicate) {
  const matches = predicate(root) ? [root] : [];
  return matches.concat(root.children.flatMap(child => findAll(child, predicate)));
}

const click = (root, label) => find(root, 'button', label).dispatchEvent(new Event('click'));
function choose(root, label, value) {
  const select = find(find(root, 'label', label), 'select');
  assert.ok(select.children.some(option => option.value === value));
  select.value = value;
  select.dispatchEvent(new Event('change'));
  return select;
}

const categories = [{id: 'food', name: '餐饮'},
  {id: 'coffee', name: '咖啡', parent_id: 'food'}, {id: 'meal', name: '正餐', parent_id: 'food'}];
const queueRows = [
  {record_key: 'flow-1', version: 1, date: '2026-11-19T02:30:00Z', amount_minor: 1280,
    title: '燕麦拿铁', merchant: '示例咖啡店', source: {channel: '支付宝'}, suggestion: {category_id: 'coffee', source: 'habit'}},
  {record_key: 'flow-2', version: 2, date: '2026-11-20', amount_minor: 2200, title: '午餐'}
];
const inbox = (rows = queueRows) => ({status: 'completed', rows, total: rows.length, categories, preferences_version: 1});

async function openInbox(rows) {
  const page = start('transactions');
  await page.requests[0].respond(finance());
  click(page.ids.content, '打开待分类');
  await page.requests[1].respond(inbox(rows));
  return page;
}

test('待分类展示真实交易，点分类即提交，确认后进入下一笔并按新版本撤销', async () => {
  const page = await openInbox();
  const root = page.ids.content;
  assert.match(page.content, /燕麦拿铁.*12\.80.*10:30.*示例咖啡店.*支付宝.*推荐.*咖啡/);
  assert.doesNotMatch(page.content, /午餐/);
  choose(root, '学习模式', 'none');
  click(root, '餐饮 / 咖啡');
  const apply = page.requests[2];
  assert.equal(apply.pathname, '/v1/finance/classifications/apply');
  assert.equal(find(root, 'button', '餐饮'), undefined);
  assert.deepEqual(apply.body.items, [{record_key: 'flow-1', expected_version: 1, category_id: 'coffee', learn: 'none'}]);
  assert.match(page.content, /燕麦拿铁/);
  await apply.respond({status: 'completed', request_id: apply.body.request_id,
    items: [{record_key: 'flow-1', version: 3, category_id: 'coffee'}], learning: {status: 'not_requested'}});
  assert.match(page.content, /午餐/);
  click(root, '撤销上次分类');
  const undo = page.requests[3];
  assert.equal(undo.pathname, '/v1/finance/classifications/undo');
  assert.equal(undo.body.original_request_id, apply.body.request_id);
  assert.deepEqual(undo.body.items, [{record_key: 'flow-1', expected_version: 3}]);
  await undo.respond({status: 'completed', request_id: undo.body.request_id, items: [{record_key: 'flow-1', version: 4}]});
  await page.requests[4].respond(inbox());
  assert.match(page.content, /已撤销.*燕麦拿铁/);
});

test('下一笔仅切换浏览，批量只提交所选版本，冲突后需重新读取', async () => {
  const page = await openInbox();
  const root = page.ids.content;
  click(root, '下一笔');
  assert.equal(page.requests.length, 2);
  assert.match(page.content, /午餐/);
  click(root, '批量分类');
  const checks = [];
  function collect(node) {
    if (node.type === 'checkbox') checks.push(node);
    node.children.forEach(collect);
  }
  collect(root);
  for (const check of checks) {
    check.checked = true;
    check.dispatchEvent(new Event('change'));
  }
  choose(root, '统一分类', 'meal');
  click(root, '分配给勾选项');
  assert.equal(page.requests.length, 2);
  click(root, '保存 2 笔分类');
  const apply = page.requests[2];
  assert.deepEqual(apply.body.items.map(({record_key, expected_version}) => [record_key, expected_version]),
    [['flow-1', 1], ['flow-2', 2]]);
  await apply.respond({status: 'failed', code: 'version_conflict', conflicts: [
    {record_key: 'flow-1', expected_version: 1, current_version: 5, current: {category_id: 'coffee'}}
  ]}, 409);
  assert.match(page.content, /版本冲突/);
  assert.doesNotMatch(page.content, /已分类|没有待分类/);
  assert.equal(find(root, 'button', '保存 2 笔分类'), undefined);
  click(root, '重新读取待分类');
  await page.requests[3].respond(inbox(queueRows.slice(1)));
  assert.match(page.content, /午餐/);
  assert.equal(find(root, 'button', '保存 1 笔分类').disabled, false);
});

test('核对逐项金额后提交商品类别，无逐项金额时保留整笔分类', async () => {
  const page = await openInbox([
    {...queueRows[0], can_split: true, products: [
      {line_id: '1', name: '拿铁', amount_minor: 800, verified: true},
      {line_id: '2', name: '糕点', amount_minor: 480, verified: true}
    ]},
    {...queueRows[1], can_split: false, products: [{name: '便当', amount_minor: 2200}]}
  ]);
  const root = page.ids.content;
  click(root, '按商品分类');
  click(root, '餐饮 / 咖啡');
  assert.equal(page.requests.length, 2);
  click(root, '餐饮 / 正餐');
  assert.deepEqual(page.requests[2].body.items, [{
    record_key: 'flow-1', expected_version: 1, learn: 'default',
    products: [{line_id: '1', name: '拿铁', amount_minor: 800, category_id: 'coffee'},
      {line_id: '2', name: '糕点', amount_minor: 480, category_id: 'meal'}]
  }]);
  const request = page.requests[2];
  await request.respond({status: 'completed', request_id: request.body.request_id,
    items: [{record_key: 'flow-1', version: 3}], learning: {status: 'pending'}});
  assert.match(page.content, /规则学习待同步.*午餐/);
  assert.equal(find(root, 'button', '按商品分类'), undefined);
});

test('结果未知时保留交易，仅以原请求编号核对，即使恢复接口暂不可用', async () => {
  const page = await openInbox();
  const root = page.ids.content;
  choose(root, '学习模式', 'fixed_merchant');
  click(root, '餐饮 / 咖啡');
  const first = page.requests[2];
  assert.equal(first.body.items[0].learn, 'fixed_merchant');
  await first.respond({status: 'unknown'}, 503);
  assert.match(page.content, /结果待确认/);
  assert.match(page.content, new RegExp(first.body.request_id));
  assert.equal(find(root, 'button', '餐饮 / 咖啡'), undefined);
  assert.ok(find(root, 'button', '核对原批次'));
  click(root, '核对原批次');
  const resume = page.requests[3];
  assert.equal(resume.method, 'POST');
  assert.equal(resume.pathname, '/v1/finance/classifications/resume');
  assert.deepEqual(resume.body, {request_id: first.body.request_id});
  await resume.respond({status: 'not_found'}, 404);
  assert.match(page.content, /结果待确认.*燕麦拿铁/);
  assert.equal(find(root, 'button', '餐饮 / 咖啡'), undefined);
  click(root, '核对原批次');
  assert.deepEqual(page.requests[4].body, resume.body);
});

test('批量分类的多次进度保留勾选并锁定操作，原批次验证完成后才更新队列和撤销', async () => {
  const page = await openInbox();
  const root = page.ids.content;
  click(root, '批量分类');
  const firstCheck = find(root, 'input');
  firstCheck.checked = true;
  firstCheck.dispatchEvent(new Event('change'));
  choose(root, '统一分类', 'coffee');
  click(root, '分配给勾选项');
  click(root, '保存 1 笔分类');
  const apply = page.requests[2];
  assert.equal(apply.body.items.length, 1);
  const request_id = apply.body.request_id;
  const progress = {status: 'in_progress', request_id, phase: 'classification_ready', progress: {completed: 1, total: 2}};
  await apply.respond(progress, 202);
  assert.match(page.content, /处理中.*等待继续.*1 \/ 2.*燕麦拿铁/);
  assert.equal(find(root, 'input').checked, true);
  assert.equal(find(root, 'input').disabled, true);
  assert.equal(find(root, 'button', '餐饮 / 咖啡'), undefined);
  assert.equal(find(root, 'button', '撤销上次分类'), undefined);
  assert.equal(page.requests.length, 3);
  click(root, '继续原批次');
  const resume = page.requests[3];
  assert.equal(resume.pathname, '/v1/finance/classifications/resume');
  assert.deepEqual(resume.body, {request_id});
  assert.equal(find(root, 'button', '继续原批次'), undefined);
  await resume.respond({...progress, phase: 'commit', progress: {completed: 2, total: 2}}, 202);
  assert.match(page.content, /处理中.*commit.*2 \/ 2/);
  assert.equal(find(root, 'input').disabled, true);
  assert.equal(page.requests.length, 4);
  click(root, '继续原批次');
  assert.deepEqual(page.requests[4].body, {request_id});
  await page.requests[4].respond({status: 'completed', request_id,
    items: [{record_key: 'flow-1', version: 3}], learning: {status: 'completed'}});
  assert.match(page.content, /已分类 1 笔.*已记住分类习惯.*午餐/);
  assert.doesNotMatch(page.content, /燕麦拿铁/);
  click(root, '撤销上次分类');
  assert.deepEqual(page.requests[5].body.items, [{record_key: 'flow-1', expected_version: 3}]);
  assert.equal(page.requests[5].body.original_request_id, request_id);
});

test('撤销受另一批次阻塞时报告尚未开始，始终只核对本次撤销', async () => {
  const page = await openInbox();
  const root = page.ids.content;
  click(root, '餐饮 / 咖啡');
  const apply = page.requests[2];
  await apply.respond({status: 'completed', request_id: apply.body.request_id,
    items: [{record_key: 'flow-1', version: 3}]});
  click(root, '撤销上次分类');
  const undo = page.requests[3];
  const request_id = undo.body.request_id;
  await undo.respond({status: 'unknown', state: 'not_started', request_id: 'other-batch',
    attempted_request_id: request_id, blocker: {request_id: 'other-batch', status: 'unknown'}}, 202);
  assert.match(page.content, /本批次尚未开始.*other-batch.*结果待确认.*午餐/);
  assert.match(page.content, new RegExp(request_id));
  assert.doesNotMatch(page.content, /已撤销|燕麦拿铁/);
  assert.equal(find(root, 'button', '撤销上次分类'), undefined);
  click(root, '核对原批次');
  const resume = page.requests[4];
  assert.equal(resume.pathname, '/v1/finance/classifications/resume');
  assert.deepEqual(resume.body, {request_id});
  await resume.respond({status: 'busy', state: 'not_started', request_id, blocker: {
    request_id: 'other-batch', status: 'in_progress', progress: {completed: 7, total: 9}
  }}, 202);
  assert.match(page.content, /本批次尚未开始.*other-batch.*处理中.*午餐/);
  assert.doesNotMatch(page.content, /7 \/ 9/);
  click(root, '核对原批次');
  assert.deepEqual(page.requests[5].body, {request_id});
  await page.requests[5].respond({status: 'busy', request_id}, 202);
  assert.match(page.content, /原批次仍在处理.*午餐/);
  assert.equal(page.requests.length, 6);
  click(root, '核对原批次');
  assert.deepEqual(page.requests[6].body, {request_id});
  await page.requests[6].respond({status: 'in_progress', request_id, phase: 'classification_ready',
    progress: {completed: 0, total: 1}}, 202);
  assert.match(page.content, /处理中.*0 \/ 1.*午餐/);
  assert.equal(find(root, 'button', '撤销上次分类'), undefined);
  click(root, '继续原批次');
  assert.deepEqual(page.requests[7].body, {request_id});
  await page.requests[7].respond({status: 'completed', request_id, items: [{record_key: 'flow-1', version: 4}]});
  assert.equal(page.requests[8].pathname, '/v1/finance/classifications/inbox');
  await page.requests[8].respond(inbox());
  assert.match(page.content, /已撤销.*燕麦拿铁/);
  assert.equal(find(root, 'button', '撤销上次分类'), undefined);
});

test('重开待分类可接续服务端原批次，完成后重读当前面板且不生成撤销', async () => {
  const page = start('transactions');
  const root = page.ids.content;
  const request_id = 'previous-session';
  await page.requests[0].respond(finance());
  click(root, '打开待分类');
  await page.requests[1].respond({...inbox(), write_channel: {
    tool: 'apply_finance_classifications', request_id, status: 'in_progress', phase: 'classification_ready',
    progress: {completed: 1, total: 2}
  }});
  assert.match(page.content, /处理中.*1 \/ 2.*previous-session.*燕麦拿铁/);
  assert.equal(find(root, 'button', '餐饮 / 咖啡'), undefined);
  assert.equal(page.requests.length, 2);
  click(root, '查看分类规则');
  await page.requests[2].respond({status: 'completed', version: 1, categories,
    rules: [{id: 'rule-1', category_id: 'coffee', enabled: true}]});
  assert.ok(find(root, 'button', '停用规则'));
  assert.equal(find(root, 'button', '继续原批次'), undefined);
  click(root, '返回待分类');
  click(root, '批量分类');
  click(root, '继续原批次');
  const resume = page.requests[3];
  assert.equal(resume.pathname, '/v1/finance/classifications/resume');
  assert.equal(resume.method, 'POST');
  assert.deepEqual(resume.body, {request_id});
  await resume.respond({status: 'unknown', request_id}, 202);
  assert.ok(find(root, 'button', '返回逐笔分类'));
  assert.equal(find(root, 'button', '继续原批次'), undefined);
  click(root, '核对原批次');
  assert.deepEqual(page.requests[4].body, {request_id});
  await page.requests[4].respond({status: 'completed', request_id,
    items: [{record_key: 'flow-1', version: 3}], learning: {status: 'not_requested'}});
  const reload = page.requests[5];
  assert.equal(reload.pathname, '/v1/finance/classifications/inbox');
  assert.equal(reload.method, 'GET');
  await reload.respond(inbox(queueRows.slice(1)));
  assert.match(page.content, /已确认原批次完成.*午餐/);
  assert.doesNotMatch(page.content, /燕麦拿铁/);
  assert.ok(find(root, 'button', '返回逐笔分类'));
  assert.ok(find(root, 'button', '查看分类规则'));
  assert.equal(find(root, 'button', '核对原批次'), undefined);
  assert.equal(find(root, 'button', '撤销上次分类'), undefined);
});

test('服务端只确认同版本时保留待分类，不提供无效撤销', async () => {
  const page = await openInbox();
  const root = page.ids.content;
  click(root, '餐饮 / 咖啡');
  const request = page.requests[2];
  await request.respond({status: 'completed', request_id: request.body.request_id,
    items: [{record_key: 'flow-1', version: 1}]});
  assert.match(page.content, /结果待确认.*燕麦拿铁/);
  assert.equal(find(root, 'button', '撤销上次分类'), undefined);
});

test('核对学习复用原请求，保留已处理队列和较新的撤销批次', async () => {
  const page = await openInbox();
  const root = page.ids.content;
  click(root, '餐饮 / 咖啡');
  const first = page.requests[2];
  const result = {status: 'completed', request_id: first.body.request_id,
    items: [{record_key: 'flow-1', version: 3}], learning: {status: 'pending'}};
  await first.respond(result);
  click(root, '餐饮 / 正餐');
  const second = page.requests[3];
  await second.respond({status: 'completed', request_id: second.body.request_id,
    items: [{record_key: 'flow-2', version: 4}], learning: {status: 'completed'}});
  click(root, '核对规则');
  assert.equal(page.requests[4].pathname, '/v1/finance/classifications/resume');
  assert.deepEqual(page.requests[4].body, {request_id: first.body.request_id});
  await page.requests[4].respond({...result, learning: {status: 'completed'}});
  assert.match(page.content, /规则已同步.*没有待分类交易/);
  assert.equal(find(root, 'button', '核对规则'), undefined);
  click(root, '撤销上次分类');
  assert.equal(page.requests[5].body.original_request_id, second.body.request_id);
});

test('核对撤销的学习复用原撤销请求，不再次刷新或恢复队列', async () => {
  const page = await openInbox();
  const root = page.ids.content;
  click(root, '餐饮 / 咖啡');
  const apply = page.requests[2];
  await apply.respond({status: 'completed', request_id: apply.body.request_id, items: [{record_key: 'flow-1', version: 3}]});
  click(root, '撤销上次分类');
  const undo = page.requests[3];
  const result = {status: 'completed', request_id: undo.body.request_id, items: [{record_key: 'flow-1', version: 4}]};
  await undo.respond({...result, learning: {status: 'pending'}});
  await page.requests[4].respond(inbox());
  click(root, '核对规则');
  assert.equal(page.requests[5].pathname, '/v1/finance/classifications/resume');
  assert.deepEqual(page.requests[5].body, {request_id: undo.body.request_id});
  await page.requests[5].respond({...result, learning: {status: 'completed'}});
  assert.equal(page.requests.length, 6);
  assert.match(page.content, /规则已同步.*燕麦拿铁/);
  assert.equal(find(root, 'button', '撤销上次分类'), undefined);
});

test('待分类服务不可用时仍能单独读取规则，返回后可重读队列', async () => {
  const page = start('transactions');
  const root = page.ids.content;
  await page.requests[0].respond(finance());
  click(root, '查看分类规则');
  assert.equal(page.requests[1].pathname, '/v1/finance/classifications/preferences');
  await page.requests[1].respond({status: 'completed', version: 0, categories, rules: []});
  assert.match(page.content, /暂无分类规则/);
  click(root, '返回待分类');
  assert.equal(page.requests[2].pathname, '/v1/finance/classifications/inbox');
});

test('账单版本冲突后访问规则再返回，旧队列仍需重新读取', async () => {
  const page = await openInbox();
  const root = page.ids.content;
  click(root, '餐饮 / 咖啡');
  await page.requests[2].respond({status: 'failed', code: 'version_conflict', conflicts: []}, 409);
  click(root, '查看分类规则');
  await page.requests[3].respond({status: 'completed', version: 0, categories, rules: []});
  click(root, '返回待分类');
  assert.equal(page.requests[4]?.pathname, '/v1/finance/classifications/inbox');
  assert.equal(find(root, 'button', '餐饮 / 咖啡'), undefined);
});

test('轻量规则视图可纠正分类及停用，写入后重新读取服务端规则', async () => {
  const page = await openInbox();
  const root = page.ids.content;
  click(root, '查看分类规则');
  assert.equal(page.requests[2].pathname, '/v1/finance/classifications/preferences');
  const rule = {id: 'rule-1', version: 1, merchant: '示例咖啡店', mode: 'fixed', category_id: 'meal', enabled: true};
  await page.requests[2].respond({status: 'completed', version: 2, categories, rules: [rule]});
  choose(root, '规则分类', 'coffee');
  click(root, '保存规则分类');
  const correction = page.requests[3];
  assert.deepEqual(correction.body, {request_id: correction.body.request_id,
    expected_version: 2, action: 'update_rule', rule_id: 'rule-1', category_id: 'coffee'});
  await correction.respond({status: 'completed'});
  await page.requests[4].respond({status: 'completed', version: 3, categories, rules: [{...rule, version: 3, category_id: 'coffee'}]});
  click(root, '停用规则');
  assert.deepEqual(page.requests[5].body, {request_id: page.requests[5].body.request_id,
    expected_version: 3, action: 'update_rule', rule_id: 'rule-1', enabled: false});
});

test('物品使用投影标签的两级路径，切换一级时清除已选二级', async () => {
  const page = start('items');
  await page.requests[0].respond({...life('items'), items: [
    {name: '相机', category: '旧分类', category_label: '数码 → 摄影', category_id: 'camera'},
    {name: '手机', label: '数码 / 手机', category_id: 'phone'},
    {name: '水杯', category: '家居', label: '饮具', category_id: 'bottle'}
  ]});
  choose(page.ids.content, '一级标签', '数码');
  choose(page.ids.content, '二级标签', '摄影');
  assert.match(page.content, /相机.*数码 \/ 摄影/);
  assert.doesNotMatch(page.content, /水杯|购入与使用明细.*购入与使用明细/);
  choose(page.ids.content, '一级标签', '家居');
  assert.match(page.content, /水杯.*家居 \/ 饮具/);
  assert.doesNotMatch(page.content, /相机/);
});

test('跨页查看从服务端给出的偏移读取下一组待分类', async () => {
  const page = start('transactions');
  await page.requests[0].respond(finance());
  click(page.ids.content, '打开待分类');
  assert.equal(page.requests[1].query.get('limit'), '50');
  await page.requests[1].respond({...inbox(queueRows.slice(0, 1)), total: 2, next_offset: 1});
  click(page.ids.content, '下一组待分类');
  assert.equal(page.requests[2].query.get('offset'), '1');
  await page.requests[2].respond({...inbox(queueRows.slice(1)), total: 2, next_offset: null});
  assert.match(page.content, /午餐/);
  click(page.ids.content, '回到队列开头');
  assert.equal(page.requests[3].query.get('offset'), '0');
});

test('账单首屏使用快照，主动打开待分类后才加载队列，队列异常仍保留月账单', async () => {
  const page = start('transactions');
  await page.requests[0].respond(finance());
  assert.equal(page.requests.length, 1);
  assert.match(page.content, /账单 2026-11/);
  click(page.ids.content, '打开待分类');
  assert.equal(page.requests[1].pathname, '/v1/finance/classifications/inbox');
  assert.match(page.content, /正在读取待分类/);
  await page.requests[1].respond({status: 'unavailable'}, 502);
  assert.match(page.content, /暂时无法读取待分类/);
  assert.doesNotMatch(page.content, /没有待分类/);
  assert.match(page.content, /账单 2026-11/);
});

test('旧物品分类可见且可筛选，无分类物品仍出现在全部结果中', async () => {
  const page = start('items');
  await page.requests[0].respond({...life('items'), items: [
    {name: '相机', category: '摄影器材'},
    {name: '水杯'}
  ]});
  assert.match(page.content, /相机.*摄影器材.*水杯/);
  const category = find(find(page.ids.content, 'label', '一级标签'), 'select');
  const older = find(category, 'option', '摄影器材');
  category.value = older.value;
  category.dispatchEvent(new Event('change'));
  assert.match(page.content, /相机/);
  assert.doesNotMatch(page.content, /水杯/);
  assert.equal(page.requests.length, 1);
});

const months = ['2026-11', '2026-10', '2026-09'];
function finance(month = months[0], generation = 'g1', options = {}) {
  const period = {month, months, as_of: month + '-01'};
  return {
    status: 'completed', month, generation, stale: false, refreshed_at: '2026-11-19T02:30:00Z',
    base_url: 'https://example.feishu.cn/base/ledger',
    views: {
      overview: {...period, notes: ['总览 ' + month]},
      transactions: {...period, notes: ['账单 ' + month]},
      assets: {month: months[0], as_of: '2026-11-19', assets: [{name: '当前资产 ' + generation}]}
    },
    ...options
  };
}

function financeWithTrend(month = months[0], transactions = []) {
  const snapshot = finance(month);
  snapshot.views.overview.monthly_trend = monthlyTrend;
  snapshot.views.transactions.transactions = transactions;
  return snapshot;
}

test('月度资金走势图在空值处断线，单点可见，近期余额独立列出日期和覆盖', async () => {
  const page = start();
  await page.requests[0].respond(financeWithTrend());
  const title = find(page.ids.content, 'h2', '月度资金对比');
  assert.ok(title);
  const card = title.parent.parent;
  const plots = findAll(card, node => node.tag === 'svg');
  assert.equal(plots.length, 1);
  const [total, products, deposits] = findAll(plots[0], node => node.tag === 'g');
  assert.ok(total && products && deposits);
  const commands = series => find(series, 'path').attributes.get('d').match(/[ML]/g);
  assert.deepEqual(commands(total), ['M', 'L', 'M']);
  assert.deepEqual(commands(products), ['M']);
  assert.deepEqual(commands(deposits), ['M', 'L', 'L', 'M']);
  assert.equal(findAll(products, node => node.attributes.get('class') === 'trend-point').length, 1);
  const recent = find(card, 'h3', '近期余额').parent;
  assert.match(recent.textContent, /2026-11-05.*2026-11-18.*2,470\.00.*2\s*\/\s*3.*备用账户/);
  assert.match(card.textContent, /2026-11.*月内累计.*2026-11-18/);
});

test('卡内选月直接使用快照，按自然月比较余额和收支，保留零、未知和覆盖提示', async () => {
  const page = start();
  await page.requests[0].respond(financeWithTrend());
  const card = find(page.ids.content, 'h2', '月度资金对比')?.parent.parent;
  assert.ok(card);
  const chooser = choose(card, '对比月份', '2026-10');
  assert.equal(find(find(card, 'label', '对比月份'), 'select'), chooser);
  assert.equal(page.requests.length, 1);
  const table = find(card, 'table');
  assert.deepEqual(find(table, 'thead').children[0].children.map(cell => cell.textContent),
    ['项目', '2026-10', '2026-09', '变动']);
  assert.deepEqual(find(table, 'th', '利息').parent.children.slice(1).map(cell => cell.textContent),
    ['¥0.00', '待补', '待补']);
  assert.deepEqual(find(table, 'th', '退款').parent.children.slice(1).map(cell => cell.textContent),
    ['¥1.80', '¥0.00', '+¥1.80']);
  assert.deepEqual(find(table, 'button', '餐饮').parent.parent.children.slice(1).map(cell => cell.textContent),
    ['¥30.00', '¥25.00', '+¥5.00']);
  assert.match(card.textContent, /账户范围有变化.*部分账单尚待补齐/);
  assert.ok(find(card, 'h3', '近期余额'));
  choose(card, '对比月份', '2026-07');
  assert.deepEqual(find(find(card, 'table'), 'th', '总资金').parent.children.slice(1).map(cell => cell.textContent),
    ['¥1,200.00', '¥1,000.00', '+¥200.00']);
  assert.equal(page.requests.length, 1);
  page.navigate('transactions');
  assert.equal(page.requests[1].month, '2026-07');
  assert.equal(page.requests[1].refresh, null);
  await page.requests[1].respond(financeWithTrend('2026-07'));
  assert.equal(page.ids.month.value, '2026-07');
  assert.ok(page.ids.month.children.some(option => option.value === '2026-07'));
});

test('分类入口仅按记录键筛选对应月份的现有账单，并复用已读缓存', async () => {
  const page = start();
  await page.requests[0].respond(financeWithTrend());
  const root = page.ids.content;
  const openOctoberBills = () => {
    choose(root, '对比月份', '2026-10');
    click(root, '餐饮');
    assert.equal(page.hash, '#transactions');
    page.navigate('transactions');
  };
  const checkFilteredBills = () => {
    const listTitle = find(root, 'h2', '账单明细和期间汇总');
    assert.equal(listTitle.focused, true);
    assert.equal(page.ids.month.value, '2026-10');
    assert.match(listTitle.parent.parent.textContent, /餐饮.*共 2 条记录.*分类拆分午餐.*餐饮期间汇总/);
    assert.doesNotMatch(listTitle.parent.parent.textContent, /同分类未命中账单|previous-month-meal|activity:food-summary/);
  };
  openOctoberBills();
  assert.equal(page.requests[1].month, '2026-10');
  assert.equal(page.requests[1].refresh, null);
  await page.requests[1].respond(financeWithTrend('2026-10', trendBills));
  checkFilteredBills();
  click(root, '清除分类筛选');
  assert.match(page.content, /共 3 条记录/);
  assert.match(page.content, /同分类未命中账单/);
  page.navigate('overview');
  openOctoberBills();
  checkFilteredBills();
  assert.equal(page.requests.length, 2);
  page.navigate('overview');
  page.navigate('transactions');
  assert.match(page.content, /共 3 条记录/);
  assert.equal(page.requests.length, 2);
});

test('仅上月有金额的分类打开上月入账凭证', async () => {
  const page = start();
  await page.requests[0].respond(financeWithTrend());
  const root = page.ids.content;
  choose(root, '对比月份', '2026-10');
  click(root, '订阅');
  page.navigate('transactions');
  assert.equal(page.requests[1].month, '2026-09');
  await page.requests[1].respond(financeWithTrend('2026-09', [
    {key: 'activity:prior-subscription', record_key: 'prior-subscription', title: '上月订阅付款',
      date: '2026-09-04', kind: 'expense', amount_minor: 500}
  ]));
  assert.match(page.content, /上月订阅付款/);
  page.navigate('overview');
  assert.equal(find(find(root, 'label', '对比月份'), 'select').value, '2026-10');
});

const reimbursementPath = '/v1/finance/reimbursements';
const reimbursementRows = [
  {record_key: 'flow-1', version: 4, title: '测试代买', date: '2026-11-19', kind: 'expense',
    amount_minor: 1280, available_minor: 1280, roles: ['purchase', 'returned']},
  {record_key: 'flow-2', version: 5, title: '测试回款', date: '2026-11-20', kind: 'income',
    amount_minor: 2200, available_minor: 2200, roles: ['received', 'merchant_refund']}
];
const reimbursementData = (cases = [], rows = reimbursementRows, suggestions = []) => ({
  status: 'completed', cases, rows, suggestions,
  summary: {receivable_minor: 0, payable_minor: 0, open_count: 0}
});

function enter(root, label, value) {
  const input = find(find(root, 'label', label), 'input');
  input.value = value;
  input.dispatchEvent(new Event('input'));
}

test('待分类批量带入往来交易，保存结果待确认时按原请求恢复，并保留分类勾选', async () => {
  const page = await openInbox();
  const root = page.ids.content;
  click(root, '批量分类');
  click(root, '全选本页');
  click(root, '勾选项代买与报销');
  page.navigate('reimbursements');
  assert.equal(page.requests[2].pathname, reimbursementPath);
  assert.match(page.content, /正在读取往来/);
  await page.requests[2].respond(reimbursementData());
  assert.match(page.content, /已勾选 2 笔/);
  click(root, '新建往来');
  enter(root, '往来对象', '测试对象');
  enter(root, '事项名称', '测试代买与回款');
  const editor = find(root, 'fieldset');
  choose(editor, '交易用途', 'purchase');
  const refundRow = editor.children.find(child => child.className === 'reimbursement-link' &&
    child.textContent.includes('测试回款'));
  choose(refundRow, '交易用途', 'received');
  click(root, '保存往来');
  const save = page.requests[3];
  assert.equal(save.pathname, reimbursementPath);
  const [operation] = save.body.operations;
  assert.equal(operation.expected_version, 0);
  assert.ok(operation.case_id);
  assert.deepEqual(operation.links, [
    {record_key: 'flow-1', expected_version: 4, role: 'purchase', amount_minor: 1280},
    {record_key: 'flow-2', expected_version: 5, role: 'received', amount_minor: 2200}
  ]);
  const updated = {case_id: 'server-generated-case', version: 1, counterparty: '测试对象', title: '测试代买与回款',
    links: operation.links.map((link, i) => ({
      ...link, version: reimbursementRows[i].version, title: reimbursementRows[i].title, date: reimbursementRows[i].date
    }))};
  await save.respond({status: 'in_progress', progress: {completed: 1, total: 2}}, 202);
  assert.match(page.content, /已处理 1 \/ 2/);
  click(root, '核对原请求');
  const resume = page.requests[4];
  assert.equal(resume.pathname, reimbursementPath + '/resume');
  assert.deepEqual(resume.body, {request_id: save.body.request_id});
  await resume.respond({status: 'unknown'}, 202);
  assert.match(page.content, /结果待确认/);
  click(root, '核对原请求');
  assert.deepEqual(page.requests[5].body, resume.body);
  await page.requests[5].respond({status: 'completed', request_id: save.body.request_id, cases: [updated]});
  assert.match(page.content, /已确认保存.*测试代买与回款/s);
  assert.match(page.content, /待退.*9\.20/);
  await page.requests[6].respond(reimbursementData());
  assert.match(page.content, /测试代买与回款/);
  page.navigate('transactions');
  assert.match(page.content, /勾选 2 笔/);
});

test('账单以 record_key 打开已关联往来，编辑提交全量链接并处理版本冲突', async () => {
  const page = start('transactions');
  const root = page.ids.content;
  const bill = finance();
  bill.views.transactions.transactions = [{...reimbursementRows[1], date: '2026-11-20'}];
  await page.requests[0].respond(bill);
  click(root, '代买与报销');
  page.navigate('reimbursements');
  const existing = {case_id: 'case-a', version: 7, title: '测试营地', counterparty: '测试同伴',
    links: [{...reimbursementRows[0], role: 'purchase'}], balance_minor: 1280, status: 'open'};
  const suggestion = {case_id: 'case-a', record_key: 'flow-2', amount_minor: 800, role: 'merchant_refund'};
  await page.requests[1].respond(reimbursementData([existing], reimbursementRows, [suggestion]));
  click(root, '查看往来详情');
  assert.match(page.content, /测试代买.*2026-11-19.*商家付款/);
  assert.match(page.content, /建议配对.*测试回款.*商家退款.*8\.00/s);
  click(root, '编辑往来');
  click(root, '采用配对建议');
  const editor = find(root, 'fieldset');
  choose(editor, '原商家付款', 'flow-1');
  click(root, '保存往来');
  const save = page.requests[2];
  assert.deepEqual(save.body.operations, [{case_id: 'case-a', expected_version: 7,
    counterparty: '测试同伴', title: '测试营地', links: [
      {record_key: 'flow-1', expected_version: 4, role: 'purchase', amount_minor: 1280},
      {record_key: 'flow-2', expected_version: 5, role: 'merchant_refund', amount_minor: 800,
        related_purchase_key: 'flow-1'}
    ]}]);
  await save.respond({status: 'failed'}, 409);
  assert.match(page.content, /版本冲突/);
  assert.equal(find(root, 'button', '保存往来').disabled, true);
  click(root, '重新读取往来');
  await page.requests[3].respond(reimbursementData([{...existing, version: 8}]));
  assert.match(page.content, /测试营地/);
  assert.equal(find(root, 'button', '保存往来'), undefined);
});

test('总览进入往来待结，读取失败可以重试', async () => {
  const page = start('overview');
  await page.requests[0].respond(finance());
  click(page.ids.content, '往来待结');
  page.navigate('reimbursements');
  await page.requests[1].respond({status: 'failed'}, 502);
  assert.match(page.content, /暂时无法读取往来/);
  click(page.ids.content, '重新读取往来');
  await page.requests[2].respond(reimbursementData());
  assert.match(page.content, /暂无往来事项/);
});

test('收到预付款且没有商家付款时显示待代买，编辑保留已经关联的原付款键', async () => {
  const page = start('reimbursements');
  const root = page.ids.content;
  const prefund = {case_id: 'prefund', version: 1, title: '测试预收', counterparty: '示例对象',
    links: [{...reimbursementRows[1], role: 'received'}], balance_minor: -2200, status: 'open'};
  const refund = {case_id: 'refund', version: 1, title: '测试退款', counterparty: '示例对象',
    links: [{...reimbursementRows[0], role: 'purchase'}, {
      ...reimbursementRows[1], record_key: 'refund-flow', role: 'merchant_refund',
      amount_minor: 800, related_purchase_key: 'flow-1'
    }], balance_minor: 480, status: 'open'};
  await page.requests[0].respond(reimbursementData([prefund, refund]));
  assert.match(page.content, /待代买（已收待支）.*22\.00/);
  const list = find(root, 'ul');
  click(list.children[1], '查看往来详情');
  click(root, '编辑往来');
  enter(root, '事项名称', '已更名退款');
  click(root, '保存往来');
  assert.equal(page.requests[1].body.operations[0].links[1].related_purchase_key, 'flow-1');
});

function life(section, generation = 'g1') {
  const rows = section === 'items' ? [{name: '相机'}] : [{type: 'goal', name: '旅行'}];
  return {status: 'completed', section, [section]: rows, generation, stale: false, refreshed_at: '2026-11-19T02:30:00Z'};
}

function state(finance = {}, items = {}, plans = {}) {
  const group = {generation: 'g1', stale: false, refreshing: false};
  return {
    status: 'completed',
    groups: {finance: {...group, ...finance}, items: {...group, ...items}, plans: {...group, ...plans}}
  };
}

test('总览、账单和资产共用进行中的财务请求，返回已浏览页立即显示', async () => {
  const page = start();
  assert.equal(page.requests[0].section, 'finance');
  page.navigate('transactions');
  page.navigate('assets');
  assert.equal(page.requests.length, 1);
  assert.equal(page.requests[0].signal?.aborted ?? false, false);
  await page.requests[0].respond(finance());
  assert.match(page.content, /当前资产 g1/);
  assert.equal(page.ids['month-wrapper'].hidden, true);
  page.navigate('transactions');
  assert.match(page.content, /账单 2026-11/);
  page.navigate('overview');
  assert.match(page.content, /总览 2026-11/);
  assert.equal(page.requests.length, 1);
});

test('历史月份按月渲染，迟到的其他月份不会覆盖当前页或最新资产', async () => {
  const page = start();
  await page.requests[0].respond(finance());
  page.select(months[1]);
  page.select(months[2]);
  assert.deepEqual(page.requests.slice(1).map(({month}) => month), months.slice(1));
  await page.requests[2].respond(finance(months[2], 'g3'));
  await page.requests[1].respond(finance(months[1], 'g2'));
  assert.match(page.content, /总览 2026-09/);
  page.navigate('assets');
  assert.match(page.content, /当前资产 g3/);
  assert.match(page.status, /资料截至 2026-11-19/);
  page.navigate('transactions');
  assert.match(page.content, /账单 2026-09/);
  page.select(months[1]);
  assert.match(page.content, /账单 2026-10/);
  assert.equal(page.requests.length, 3);
});

test('较晚发起的月份请求返回较低版本时，当前资产仍使用较新版本', async () => {
  const page = start();
  await page.requests[0].respond(finance(months[0], 1));
  page.select(months[1]);
  page.select(months[2]);
  await page.requests[1].respond(finance(months[1], 3));
  await page.requests[2].respond(finance(months[2], 2, {stale: true}));
  assert.match(page.content, /总览 2026-09/);
  page.navigate('assets');
  assert.match(page.content, /当前资产 3/);
  assert.doesNotMatch(page.status, /旧数据/);
});

test('物品和计划按需读取，后台返回只填充自己的缓存', async () => {
  const page = start('items');
  assert.equal(page.requests[0].section, 'items');
  page.navigate('plans');
  assert.equal(page.requests[1].section, 'plans');
  await page.requests[1].respond(life('plans'));
  await page.requests[0].respond(life('items'));
  assert.match(page.content, /旅行/);
  assert.equal(page.requests[0].signal?.aborted ?? false, false);
  page.navigate('items');
  assert.match(page.content, /相机/);
  assert.equal(page.requests.length, 2);
});

test('可见时每 30 秒检查版本，只读取陈旧或有变化的数据', async () => {
  const page = start();
  await page.requests[0].respond(finance());
  assert.deepEqual(page.timers.map(({interval}) => interval), [30_000]);
  page.document.visibilityState = 'hidden';
  page.tick();
  assert.equal(page.requests.length, 1);
  page.document.visibilityState = 'visible';
  page.tick();
  page.tick();
  assert.equal(page.requests.length, 2);
  assert.equal(page.requests[1].section, 'state');
  await page.requests[1].respond(state({}, {generation: 'g2'}));
  assert.equal(page.requests.length, 2);
  page.tick();
  await page.requests[2].respond(state({generation: 'g2'}));
  assert.equal(page.requests[3].section, 'finance');
  assert.equal(page.requests[3].refresh, null);
  assert.match(page.content, /总览 2026-11/);
  await page.requests[3].respond(finance(months[0], 'g2'));
  page.tick();
  await page.requests[4].respond(state({generation: 'g2', stale: true, refreshing: true}));
  assert.equal(page.requests.length, 5);
  assert.match(page.status, /旧数据.*刷新中/);
  page.tick();
  await page.requests[5].respond(state({generation: 'g2', stale: true}));
  assert.equal(page.requests[6].section, 'finance');
});

test('手动刷新携带 refresh=1，并在刷新异常时保留原数据和更新时间', async () => {
  const page = start();
  await page.requests[0].respond(finance());
  assert.match(page.status, /更新于.*10:30/);
  page.refresh();
  assert.equal(page.requests[1].refresh, '1');
  assert.match(page.content, /总览 2026-11/);
  await page.requests[1].respond({status: 'unavailable'}, 502);
  assert.match(page.content, /总览 2026-11/);
  assert.match(page.status, /更新于.*10:30.*旧数据.*刷新失败/);
  page.refresh();
  await page.requests[2].respond(finance(months[0], 'g1', {stale: true, refresh_status: 'unavailable'}));
  assert.match(page.status, /旧数据.*刷新失败/);
  page.refresh();
  await page.requests[3].respond(finance(months[0], 'g2', {refreshed_at: '2026-11-19T02:35:00Z'}));
  assert.match(page.status, /更新于.*10:35/);
  assert.doesNotMatch(page.status, /旧数据|刷新失败/);
});

test('版本变化的非当前页在返回时先显示缓存，再按需更新', async () => {
  const page = start('items');
  await page.requests[0].respond(life('items'));
  page.navigate('plans');
  await page.requests[1].respond(life('plans'));
  page.tick();
  assert.equal(page.requests[2]?.section, 'state');
  await page.requests[2].respond(state({}, {generation: 'g2'}));
  assert.equal(page.requests.length, 3);
  page.navigate('items');
  assert.match(page.content, /相机/);
  assert.match(page.status, /旧数据/);
  assert.equal(page.requests[3].section, 'items');
  await page.requests[3].respond(life('items', 'g2'));
  assert.doesNotMatch(page.status, /旧数据/);
});

test('较早发起的状态检查不会把手动更新后的数据标为旧数据', async () => {
  const page = start();
  await page.requests[0].respond(finance());
  page.tick();
  assert.equal(page.requests[1]?.section, 'state');
  page.refresh();
  await page.requests[2].respond(finance(months[0], 'g2'));
  await page.requests[1].respond(state({stale: true}));
  assert.equal(page.requests.length, 3);
  assert.doesNotMatch(page.status, /旧数据|刷新中/);
});

test('状态检查得到 401 时清空所有页面缓存，进行中的请求也不能恢复旧数据', async () => {
  const page = start();
  await page.requests[0].respond(finance());
  page.navigate('items');
  await page.requests[1].respond(life('items'));
  page.navigate('plans');
  page.tick();
  assert.equal(page.requests[3]?.section, 'state');
  await page.requests[3].respond({}, 401);
  assert.match(page.content, /请登录 ChatGPT/);
  assert.equal(page.ids.ledger.hidden, true);
  await page.requests[2].respond(life('plans'));
  page.navigate('items');
  assert.match(page.content, /请登录 ChatGPT/);
  assert.doesNotMatch(page.content, /相机|旅行|2026-11/);
  page.refresh();
  await page.requests[4].respond(life('items'));
  page.navigate('overview');
  assert.equal(page.requests[5].section, 'finance');
  assert.doesNotMatch(page.content, /总览 2026-11/);
});

test('非当前页的数据请求得到 403 时也会清空已显示的数据', async () => {
  const page = start();
  await page.requests[0].respond(finance());
  page.navigate('plans');
  page.navigate('overview');
  assert.match(page.content, /总览 2026-11/);
  await page.requests[1].respond({}, 403);
  assert.match(page.content, /当前账户无法查看/);
  assert.equal(page.ids['month-wrapper'].hidden, true);
  assert.doesNotMatch(page.status, /更新于|资料截至/);
});

test('待分类显示付款详情、核实的商品行和可信来源链接', async () => {
  const url = 'https://my.feishu.cn/base/demo?table=tblFlows&record=recGood';
  const page = await openInbox([
    {...queueRows[0], source: {channel: '支付宝', url},
      details: {occurred_at: '2026-11-19T02:31:00Z', account: '生活账户', payment_method: '余额',
        description: '账单显示的文本', note: '收据补充说明'},
      products: [{name: '拿铁', amount_minor: 1280, verified: true, variant: '中杯', quantity: 1, unit: '杯'},
        {name: '未核实名称', verified: false}]},
    {...queueRows[1], source: {url: 'https://invalid.example/private'}}
  ]);
  const root = page.ids.content;
  assert.match(page.content, /10:31.*生活账户.*支付方式余额.*账单显示的文本.*收据补充说明.*商品明细.*拿铁.*中杯.*数量 1 杯.*实付.*12\.80/);
  assert.doesNotMatch(page.content, /未核实名称/);
  assert.equal(find(root,'a','打开来源记录').href,url);
  click(root,'下一笔');
  assert.match(page.content,/未提供已核实的商品明细/);
  assert.equal(find(root,'a','打开来源记录'),undefined);
});

test('新增分类的原号重试确认后应用至当前交易，下一次采用学习后的规则版本', async () => {
  const page = await openInbox();
  const root = page.ids.content;
  const create = name => {
    click(root, '＋ 新增分类');
    choose(root, '一级分类', 'food');
    const input = find(find(root,'label','新分类名称'),'input');
    input.value = name;
    input.dispatchEvent(new Event('input'));
    click(root, '添加并使用');
    return page.requests.at(-1);
  };

  const first = create('早餐');
  assert.equal(first.pathname,'/v1/finance/classifications/preferences');
  assert.equal(first.body.action,'save_category');
  assert.equal(first.body.expected_version,1);
  assert.deepEqual(first.body.category,{id:'custom.request-1',name:'早餐',parent_id:'food'});
  await first.respond({status:'unknown'},503);
  assert.match(page.content,/燕麦拿铁/);
  click(root,'重试原操作');
  const retry = page.requests.at(-1);
  assert.deepEqual(retry.body,first.body);
  await retry.respond({status:'completed',request_id:first.body.request_id,version:2,categories:[...categories,first.body.category]});
  const apply = page.requests.at(-1);
  assert.equal(apply.pathname,'/v1/finance/classifications/apply');
  assert.notEqual(apply.body.request_id,first.body.request_id);
  assert.deepEqual(apply.body.items,[{record_key:'flow-1',expected_version:1,category_id:first.body.category.id,learn:'default'}]);
  await apply.respond({status:'completed',request_id:apply.body.request_id,
    items:[{record_key:'flow-1',version:2,category_id:first.body.category.id}],learning:{status:'completed',version:3}});
  assert.match(page.content,/已记住分类习惯.*午餐/);
  assert.ok(find(root,'button','餐饮 / 早餐'));
  const second = create('简餐');
  assert.equal(second.body.expected_version,3);
});

function pickBatchCategory(root, key, value) {
  const picks = [];
  function visit(node) {
    if (node.tag === 'select' && node.dataset.recordKey) picks.push(node);
    node.children.forEach(visit);
  }
  visit(root);
  const pick = picks.find(pick => pick.dataset.recordKey === key);
  assert.ok(pick && !pick.disabled);
  pick.value = value;
  pick.dispatchEvent(new Event('change'));
  return pick;
}

test('每笔可不同分类，填入建议不覆盖草稿，整批只有一次保存', async () => {
  const rows = [...queueRows, {record_key:'flow-3',version:3,date:'2026-11-21',title:'晚餐',
    amount_minor:1880,suggestion:{category_id:'meal',source:'habit'}}];
  const page = await openInbox(rows);
  const root = page.ids.content;
  click(root, '批量分类');
  const first = pickBatchCategory(root, 'flow-1', 'meal');
  pickBatchCategory(root, 'flow-2', 'coffee');
  click(root, '填入本页建议（1）');
  assert.equal(first.value, 'meal');
  assert.equal(page.requests.length, 2);
  choose(root, '学习模式', 'none');
  click(root, '保存 3 笔分类');
  const apply = page.requests[2];
  assert.deepEqual(apply.body.items.map(i => [i.record_key,i.expected_version,i.category_id,i.learn]),
    [['flow-1',1,'meal','none'],['flow-2',2,'coffee','none'],['flow-3',3,'meal','none']]);
  await apply.respond({status:'completed',request_id:apply.body.request_id,
    items:rows.map(row=>({record_key:row.record_key,version:row.version+1})),learning:{status:'not_requested'}});
  assert.match(page.content,/已分类 3 笔.*没有待分类/);
});

test('一次保存自动接续已知进度，未知结果停下来并保持原批次', async () => {
  const rows = Array.from({length:11},(_,i)=>({record_key:'f'+i,version:1,date:'2026-11-19',title:'第'+i+'笔',amount_minor:100}));
  const page = await openInbox(rows);
  const root = page.ids.content;
  click(root, '批量分类');
  click(root, '全选本页');
  choose(root, '统一分类', 'meal');
  click(root, '分配给勾选项');
  assert.equal(page.requests.length,2);
  click(root, '保存 11 笔分类');
  const first = page.requests[2];
  const {request_id} = first.body;
  const progress = completed=>({status:'in_progress',request_id,phase:'classification_ready',progress:{completed,total:11}});
  await first.respond(progress(0),202);
  assert.equal(page.requests[3].pathname,'/v1/finance/classifications/resume');
  assert.deepEqual(page.requests[3].body,{request_id});
  await page.requests[3].respond(progress(10),202);
  assert.deepEqual(page.requests[4].body,{request_id});
  await page.requests[4].respond({status:'unknown',request_id},202);
  assert.equal(page.requests.length,5);
  assert.match(page.content,/结果待确认/);
  click(root, '核对原批次');
  await page.requests[5].respond(progress(11),202);
  assert.deepEqual(page.requests[6].body,{request_id});
  await page.requests[6].respond({status:'completed',request_id,
    items:rows.map(row=>({record_key:row.record_key,version:2})),learning:{status:'not_requested'}});
  assert.match(page.content,/已分类 11 笔/);
});
