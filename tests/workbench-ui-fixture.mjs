import {createServer} from 'node:http';
import {renderHome} from '../src/home.mjs';
import {workbenchScript} from '../src/workbench-client.mjs';
import {workbenchStyles} from '../src/workbench-styles.mjs';
import {monthlyTrend, trendBills} from './workbench-trend-fixture.mjs';

const categories = [
  {id: 'food', name: '餐饮'},
  {id: 'coffee', name: '咖啡', parent_id: 'food'},
  {id: 'lunch', name: '正餐', parent_id: 'food'}
];
const rows = [
  {record_key: 'one', version: 1, date: '2026-11-19T02:30:00Z', amount_minor: 1280,
    title: '燕麦拿铁', merchant: '测试咖啡店', source: {label: '支付宝', url: 'https://my.feishu.cn/base/demo?table=tblFlows&record=recDemo'},
    details: {description: '燕麦奶拿铁（现制）', note: '到店自取', payment_method: '余额', account: '日常支付'},
    products: [{name: '燕麦拿铁', amount_minor: 1280, verified: true, variant: '中杯', quantity: 1, unit: '杯'}],
    suggestion: {category_id: 'coffee', category_path: ['餐饮', '咖啡'], source: 'habit'}},
  {record_key: 'two', version: 2, date: '2026-11-20', amount_minor: 2200, title: '测试午餐',
    merchant: '测试餐馆', source: '微信支付'}
];
const rules = [
  {id: 'rule-1', version: 1, merchant: '测试咖啡店', mode: 'fixed_merchant', category_id: 'coffee', enabled: true}
];
let preferenceVersion = 1;
const applied = new Map();
const confirmed = new Map();
const month = '2026-11';
const snapshot = {status: 'completed', month, months: [month, '2026-10', '2026-09'], generation: 1, stale: false, as_of: month + '-20'};
const active = () => rows.filter(row => !applied.has(row.record_key));
const files = new Map([
  ['/', ['text/html', renderHome()]],
  ['/workbench.css', ['text/css', workbenchStyles]],
  ['/workbench.js', ['text/javascript', workbenchScript]]
]);

async function route(request, response) {
  const url = new URL(request.url, 'http://127.0.0.1');
  const file = files.get(url.pathname);
  if (file) {
    response.setHeader('Content-Type', file[0] + '; charset=utf-8');
    if (url.pathname === '/') response.setHeader('Content-Security-Policy',
      "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'");
    response.end(file[1]);
    return;
  }
  const send = (data, code = 200) => {
    response.writeHead(code, {'Content-Type': 'application/json; charset=utf-8'});
    response.end(JSON.stringify(data));
  };
  if (url.pathname === '/api/workbench') {
    const section = url.searchParams.get('section');
    if (section === 'finance') {
      const transaction = {title: '本地测试账单', date: snapshot.as_of, kind: 'expense', amount_minor: 3480};
      const salary = {record_key: 'salary', title: '本地测试收入', date: monthlyTrend.as_of, kind: 'income', amount_minor: 9000};
      const selected = url.searchParams.get('month') ?? month;
      const period = {...snapshot, month: selected, as_of: selected === month ? snapshot.as_of : selected + '-01'};
      const transactions = selected === '2026-10' ? trendBills : selected === month ? [transaction, salary] : [];
      return send({...period, views: {overview: {...period, monthly_trend: monthlyTrend}, assets: snapshot, transactions: {
        ...period, summary: {net_minor: 3480}, transactions
      }}});
    }
    if (section === 'items') return send({...snapshot, items: [
      {name: '测试相机', category: '旧分类', category_label: '数码 → 摄影', category_id: 'camera'},
      {name: '测试手机', category_label: '数码 → 手机', category_id: 'phone'},
      {name: '测试水杯', category: '家居'}
    ]});
    if (section === 'state') return send({status: 'completed', groups: {finance: snapshot, items: snapshot}});
  }
  const prefix = '/v1/finance/classifications/';
  if (!url.pathname.startsWith(prefix)) return send({status: 'not_found'}, 404);
  const endpoint = url.pathname.slice(prefix.length);
  if (request.method === 'GET' && endpoint === 'inbox') {
    return send({status: 'completed', rows: active(), total: active().length, next_offset: null, preferences_version: preferenceVersion, categories});
  }
  if (request.method === 'GET' && endpoint === 'preferences') {
    return send({status: 'completed', version: preferenceVersion, categories, rules});
  }
  if (request.method !== 'POST') return send({status: 'not_found'}, 404);
  if (request.headers.origin !== 'http://' + request.headers.host) return send({status: 'failed'}, 403);
  let raw = '';
  for await (const chunk of request) raw += chunk;
  const body = JSON.parse(raw);
  if (confirmed.has(body.request_id)) {
    const prior = confirmed.get(body.request_id);
    const result = {...prior, learning: {status: 'completed'}};
    confirmed.set(body.request_id, result);
    return send(result);
  }
  if (endpoint === 'preferences') {
    if (body.action === 'save_category') {
      if (body.expected_version !== preferenceVersion) return send({status: 'failed', code: 'version_conflict'}, 409);
      categories.push(body.category);
      const result = {status: 'completed', request_id: body.request_id, version: ++preferenceVersion, categories, rules};
      confirmed.set(body.request_id, result);
      return send(result);
    }
    const rule = rules.find(rule => rule.id === body.rule_id && preferenceVersion === body.expected_version);
    if (!rule) return send({status: 'failed', code: 'version_conflict', conflicts: []}, 409);
    if (body.category_id !== undefined) rule.category_id = body.category_id;
    if (body.enabled !== undefined) rule.enabled = body.enabled;
    rule.version = ++preferenceVersion;
    return send({status: 'completed', request_id: body.request_id});
  }
  const selected = body.items.map(item => rows.find(row => row.record_key === item.record_key));
  if (selected.some((row, index) => row?.version !== body.items[index].expected_version)) {
    return send({status: 'failed', code: 'version_conflict', conflicts: body.items}, 409);
  }
  if (endpoint === 'apply') {
    for (const row of selected) applied.set(row.record_key, body.request_id);
  } else if (endpoint === 'undo' && selected.every(row => applied.get(row.record_key) === body.original_request_id)) {
    for (const row of selected) applied.delete(row.record_key);
  } else {
    return send({status: 'failed'}, 400);
  }
  const items = selected.map((row, index) => ({
    record_key: row.record_key, version: ++row.version, category_id: body.items[index].category_id
  }));
  const learning = endpoint === 'apply' && body.items.some(item => item.learn !== 'none') ? 'pending' : 'not_requested';
  const result = {status: 'completed', request_id: body.request_id, items, learning: {status: learning}};
  confirmed.set(body.request_id, result);
  send(result);
}

createServer((request, response) => {
  route(request, response).catch(() => response.writeHead(500).end());
}).listen(0, '127.0.0.1', function () {
  console.log('http://127.0.0.1:' + this.address().port);
});
