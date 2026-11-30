function initWorkbench() {
  const sections = {
    overview: ['总览', '已确认的花费、资产和待处理事项'],
    transactions: ['账单', '处理待分类交易，按月查看收支和来源'],
    reimbursements: ['往来待结', '核对代买、报销、预收款和退款'],
    assets: ['资产', '已登记账户的余额和本人份额'],
    items: ['物品', '按标签查找已建档物品、使用成本和保修信息'],
    plans: ['计划', '消费目标、冷静清单和已保存复盘']
  };
  const kinds = {expense:'消费', income:'收入', refund:'退款', transfer:'划转', buy:'买入', sell:'卖出'};
  const levels = {detail:'交易明细', category_total:'分类汇总', period_total:'期间汇总', summary:'期间汇总'};
  const money = new Intl.NumberFormat('zh-CN',{style:'currency',currency:'CNY',currencyDisplay:'narrowSymbol'});
  const compactMoney = new Intl.NumberFormat('zh-CN', {
    style: 'currency', currency: 'CNY', currencyDisplay: 'narrowSymbol',
    notation: 'compact', minimumFractionDigits: 0, maximumFractionDigits: 2
  });
  const trendBalanceSeries = [
    ['total_minor', '总资金', 'trend-total'],
    ['products_minor', '金融产品', 'trend-products'],
    ['deposits_minor', '存款资金', 'trend-deposits']
  ];
  const trendCashflowSeries = [
    ['income_minor', '收入'], ['expense_minor', '支出（退款前）'],
    ['refund_minor', '退款'], ['net_expense_minor', '净支出']
  ];
  const number = new Intl.NumberFormat('zh-CN');
  const updatedTime = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  });
  const $ = id => document.getElementById(id);
  const content = $('content');
  const cache = new Map();
  const pending = new Map();
  const errors = new Map();
  const currentFinance = 'finance.current';
  const unavailable = '暂时无法读取主账，请稍后刷新。';
  const loading = '正在读取飞书主账…';
  let month = '';
  let section;
  let sequence = 0;
  let session = 0;
  let authMessage = '';
  let state;
  let stateFailed = false;
  let rendered;
  let listedMonths;
  let listedExtraMonth;
  let trendMonth;
  let trendBillFilter;
  let classificationPanel;
  let reimbursementPanel;
  let financeRefreshPending = false;

  function el(tag, value = '', className = '') {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (value !== '') node.textContent = String(value);
    return node;
  }

  function link(label, href) {
    const anchor = el('a', label);
    anchor.href = href;
    if (href.startsWith('https://')) {
      anchor.target = '_blank';
      anchor.rel = 'noopener noreferrer';
    }
    return anchor;
  }

  function safeSource(value) {
    if (!value) return null;
    try {
      const u = new URL(value);
      const validHost = ['feishu.cn','larksuite.com'].some(h => u.hostname === h || u.hostname.endsWith('.' + h));
      return u.protocol === 'https:' && validHost && !u.username && !u.password && !u.port ? u.href : null;
    } catch {
      return null;
    }
  }
  const amount = minor => isAmount(minor) ? money.format(minor / 100) : '待补';
  const isAmount = minor => Number.isSafeInteger(minor);
  const parts = (...values) => values.filter(Boolean).join(' · ');
  const text = value => typeof value === 'string' ? value.trim() : '';
  const hasVersion = value => Number.isSafeInteger(value) && value > 0;
  const classificationPageSize = 50;
  const currentSection = () => {
    const hash = location.hash.slice(1);
    return Object.hasOwn(sections, hash) ? hash : 'overview';
  };

  function panel(title, extra) {
    const box = el('section', '', 'panel');
    const head = el('div', '', 'panel-heading');
    head.append(el('h2', title));
    if (extra) head.append(extra);
    box.append(head);
    return box;
  }

  function button(label, action, className = 'button') {
    const control = el('button', label, className);
    control.type = 'button';
    control.addEventListener('click', action);
    return control;
  }

  function setOptions(select, values) {
    select.replaceChildren(...values.map(([value, label]) => {
      const option = el('option', label);
      option.value = value;
      return option;
    }));
    select.value = values[0]?.[0] ?? '';
  }

  function selectControl(parent, label, values) {
    const wrap = el('label', label);
    const select = el('select');
    setOptions(select, values);
    wrap.append(select);
    parent.append(wrap);
    return select;
  }

  function metric(label, value, description, emphasis = false) {
    const box = el('section', '', emphasis ? 'metric emphasis' : 'metric');
    box.append(el('h2', label, 'metric-label'), el('strong', amount(value), 'metric-value'), el('p', description, 'muted'));
    return box;
  }

  function appendNotes(box, notes) {
    for (const note of new Set(notes.filter(Boolean))) box.append(el('p', note, 'note'));
  }

  function detailsPair(values) {
    const grid = el('dl', '', 'details');
    for (const [label, value] of values) {
      if (value == null || value === '') continue;
      const entry = el('div');
      entry.append(el('dt', label), el('dd', value));
      grid.append(entry);
    }
    return grid;
  }

  function chart(rows, compact) {
    const box = panel('分类支出（退款前）', compact ? link('查看账单', '#transactions') : null);
    const positive = rows.filter(x => isAmount(x.amount_minor) && x.amount_minor > 0);
    if (!positive.length) {
      box.append(el('p', '本期暂无计入分类的消费。', 'muted'));
      return box;
    }
    const max = positive.reduce((n, row) => Math.max(n, row.amount_minor), 1);
    function bars(values) {
      const list = el('ul', '', 'bars');
      for (const row of values) {
        const li = el('li');
        const label = el('div', '', 'bar-label');
        label.append(el('span', row.label), el('strong', amount(row.amount_minor)));
        const bar = el('progress', '', 'bar');
        bar.value = row.amount_minor;
        bar.max = max;
        bar.setAttribute('aria-hidden', 'true');
        li.append(label, bar);
        list.append(li);
      }
      return list;
    }
    const count = compact ? 4 : 6;
    box.append(bars(positive.slice(0, count)));
    if (!compact && positive.length > count) {
      const more = el('details', '', 'more');
      more.append(el('summary', '其他分类（' + (positive.length - count) + '）'), bars(positive.slice(count)));
      box.append(more);
    }
    return box;
  }

  function tasks(rows) {
    const box = panel('当前待处理', rows.length ? el('span', number.format(rows.length) + ' 项', 'muted') : null);
    if (!rows.length) {
      box.append(el('p', '暂无待处理事项。', 'muted'));
      return box;
    }
    function list(data) {
      const items = el('ul', '', 'row-list');
      for (const row of data) {
        const item = el('li', '', 'task');
        item.append(el('h3', row.title));
        if (row.detail) item.append(el('p', row.detail, 'muted'));
        const url = safeSource(row.href);
        if (url) item.append(link('查看记录', url));
        if (row.id) {
          const ref = el('details');
          ref.append(el('summary', '核对编号'), el('p', row.id, 'muted'));
          item.append(ref);
        }
        items.append(item);
      }
      return items;
    }
    box.append(list(rows.slice(0, 4)));
    if (rows.length > 4) {
      const more = el('details', '', 'more');
      more.append(el('summary', '其余待处理事项（' + (rows.length - 4) + '）'), list(rows.slice(4)));
      box.append(more);
    }
    return box;
  }

  function spendingDescription(s) {
    return parts(
      isAmount(s.personal_minor) ? '个人 ' + amount(s.personal_minor) : '',
      isAmount(s.shared_minor) ? '共同 ' + amount(s.shared_minor) : '',
      isAmount(s.refund_minor) ? '退款 ' + amount(s.refund_minor) : ''
    ) || '等待该月收支资料';
  }

  function svgMark(tag, attributes) {
    const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, String(value));
    return node;
  }

  function monthIndex(month) {
    return Number(month.slice(0, 4)) * 12 + Number(month.slice(5));
  }

  function balanceTrendGraph(months, selected) {
    const closed = months.filter(row => row.closed);
    const values = closed.flatMap(row => trendBalanceSeries.map(([key]) => row.balances?.[key])).filter(isAmount);
    if (!values.length) return el('p', '已结月份暂无可绘制的余额。', 'muted trend-empty');

    const width = 640, height = 168, inset = 10;
    const low = Math.min(0, ...values), high = Math.max(0, low + 100, ...values);
    const first = monthIndex(closed[0].month), span = monthIndex(closed.at(-1).month) - first;
    const x = index => span ? inset + (index - first) / span * (width - 2 * inset) : width / 2;
    const y = value => inset + (high - value) / (high - low) * (height - 2 * inset);
    const plot = svgMark('svg', {
      viewBox: '0 0 ' + width + ' ' + height, preserveAspectRatio: 'none', role: 'img',
      'aria-label': '已结月份资金走势图。可选择对比月份查看具体金额。'
    });
    const ticks = el('div', '', 'trend-y-axis');
    const labels = el('div', '', 'trend-x-axis');
    ticks.setAttribute('aria-hidden', 'true');
    labels.setAttribute('aria-hidden', 'true');
    for (const value of [high, low + (high - low) / 2, low]) {
      const gridY = y(value);
      plot.append(svgMark('line', {x1: 0, x2: width, y1: gridY, y2: gridY, class: 'trend-gridline'}));
      ticks.append(el('span', compactMoney.format(value / 100)));
    }
    const dates = span ? [closed[0].month, closed.at(-1).month] : [closed[0].month];
    labels.append(...dates.map(date => el('span', date)));
    if (closed.some(row => row.month === selected)) {
      const mark = x(monthIndex(selected));
      plot.append(svgMark('line', {x1: mark, x2: mark, y1: 0, y2: height, class: 'trend-selection'}));
    }

    for (const [key, , style] of trendBalanceSeries) {
      const series = svgMark('g', {class: style});
      const path = [], markers = [];
      let previous;
      for (const row of closed) {
        const value = row.balances?.[key];
        if (!isAmount(value)) {
          previous = undefined;
          continue;
        }
        const index = monthIndex(row.month);
        const pointX = x(index).toFixed(2), pointY = y(value).toFixed(2);
        const continuous = row.chart_segment != null && previous?.index === index - 1 &&
          previous.segment === row.chart_segment;
        path.push((continuous ? 'L' : 'M') + ' ' + pointX + ' ' + pointY);
        markers.push(svgMark('line', {x1: pointX, x2: pointX, y1: pointY, y2: pointY, class: 'trend-point'}));
        previous = {index, segment: row.chart_segment};
      }
      if (path.length) series.append(svgMark('path', {class: 'trend-line', d: path.join(' ')}), ...markers);
      plot.append(series);
    }
    const graph = el('div', '', 'trend-plot');
    graph.append(ticks, plot, labels);
    return graph;
  }

  function trendCoverageLabel(coverage = {}, label = '余额覆盖') {
    const {known_accounts, account_count, missing_accounts, scope_changed} = coverage;
    return parts(
      known_accounts != null || account_count != null
        ? label + ' ' + (known_accounts ?? '待补') + ' / ' + (account_count ?? '待补') + ' 个账户' : label + '待补',
      scope_changed ? '账户范围有变化或余额口径不同' : '',
      missing_accounts?.length ? '待补余额 ' + missing_accounts.join('、') : ''
    );
  }

  function recentTrendBalances(recent) {
    const box = el('div', '', 'trend-recent');
    box.append(el('h3', '近期余额'));
    if (!recent) {
      box.append(el('p', '暂无近期余额记录。', 'muted'));
      return box;
    }
    const dates = [...new Set([recent.first_date, recent.last_date].filter(Boolean))];
    const balances = el('dl');
    const partial = isAmount(recent.known_accounts) && recent.known_accounts < recent.account_count;
    for (const [key, label, style] of trendBalanceSeries) {
      const item = el('div', '', style);
      item.append(el('dt', key === 'total_minor' && partial ? label + '小计' : label), el('dd', amount(recent[key])));
      balances.append(item);
    }
    box.append(el('p', dates.join(' 至 ') || '快照日期待补', 'muted'), balances,
      el('p', trendCoverageLabel(recent), 'muted'));
    return box;
  }

  function trendPeriod(month, row) {
    const info = el('div');
    info.append(el('strong', parts(month, row ? (row.closed ? '已结月' : '月内累计') : '覆盖资料待补')));
    if (row) {
      info.append(el('p', row.as_of ? '截至 ' + row.as_of : '截止日期待补', 'muted'),
        el('p', trendCoverageLabel(row.coverage, '月末余额覆盖'), 'muted'));
      if (row.coverage_note) info.append(el('p', row.coverage_note, 'muted'));
    }
    return info;
  }

  function openTrendBills(selectedMonth, billMonth, entry) {
    trendMonth = selectedMonth;
    trendBillFilter = {month: billMonth, label: entry.category, keys: new Set(entry.record_keys), moveFocus: true};
    location.hash = '#transactions';
  }

  function trendComparison(months, selected) {
    const cutoff = new Date(selected + '-01T00:00:00Z');
    cutoff.setUTCDate(0);
    const previous = cutoff.toISOString().slice(0, 7);
    const currentRow = months.get(selected), previousRow = months.get(previous);
    const periods = el('div', '', 'trend-periods');
    periods.append(trendPeriod(selected, currentRow), trendPeriod(previous, previousRow));
    const title = el('h3', '余额与账单收支');
    const viewport = el('div', '', 'trend-table-wrap');
    viewport.tabIndex = 0;
    viewport.setAttribute('role', 'region');
    viewport.setAttribute('aria-label', '余额与账单收支对比表');
    const table = el('table', '', 'trend-table');
    const thead = el('thead'), headers = el('tr');
    for (const name of ['项目', selected, previous, '变动']) {
      const th = el('th', name);
      th.setAttribute('scope', 'col');
      headers.append(th);
    }
    thead.append(headers);
    table.append(thead);

    function addGroup(label, rows) {
      if (!rows.length) return;
      const group = el('tbody'), heading = el('tr', '', 'trend-table-group');
      const th = el('th', label);
      th.setAttribute('colspan', '4');
      th.setAttribute('scope', 'rowgroup');
      heading.append(th);
      group.append(heading);
      for (const {name, value, prior, change, entry} of rows) {
        const tr = el('tr'), cell = el('th');
        cell.setAttribute('scope', 'row');
        if (entry?.record_keys?.length) {
          const hasPriorBills = isAmount(prior) && prior !== 0;
          const billMonth = (!isAmount(value) || value === 0) && hasPriorBills ? previous : selected;
          const control = button(name, () => openTrendBills(selected, billMonth, entry), 'trend-category');
          control.setAttribute('aria-label', name + '，查看 ' + billMonth + ' 的账单');
          cell.append(control);
        } else {
          cell.textContent = name;
        }
        const delta = (change > 0 ? '+' : '') + amount(change);
        tr.append(cell, el('td', amount(value)), el('td', amount(prior)), el('td', delta, 'trend-delta'));
        group.append(tr);
      }
      table.append(group);
    }

    function metrics(series, bucket, deltas) {
      return series.map(([key, name]) => {
        const value = currentRow?.[bucket]?.[key], change = currentRow?.[deltas]?.[key];
        // The first displayed month can still have a delta to the month before the trend window.
        const prior = previousRow ? previousRow[bucket]?.[key]
          : isAmount(value) && isAmount(change) ? value - change : null;
        return {name, value, prior, change};
      });
    }

    addGroup('个人账户月末余额', metrics(trendBalanceSeries, 'balances', 'balance_deltas'));
    addGroup('本人账单收支', metrics(trendCashflowSeries, 'cashflow', 'cashflow_deltas'));
    const comparison = currentRow?.comparison || [];
    for (const [kind, label] of [['income', '收入分类'], ['expense', '支出分类']]) {
      addGroup(label, comparison.filter(entry => entry.kind === kind).map(entry => ({
        name: entry.category, value: entry.current_minor, prior: entry.previous_minor, change: entry.delta_minor, entry
      })));
    }
    viewport.append(table);
    return [title, periods, el('p', '待补表示金额未知。', 'muted'), viewport];
  }

  function monthlyFunds(d) {
    const trend = d.monthly_trend;
    const byMonth = new Map(trend.months.map(row => [row.month, row]));
    const pageMonth = d.month || trend.as_of?.slice(0, 7);
    const keys = [...new Set([...byMonth.keys(), pageMonth].filter(Boolean))].sort().reverse();
    const sorted = [...byMonth.values()].sort((a, b) => a.month.localeCompare(b.month));
    if (!keys.includes(trendMonth)) trendMonth = undefined;

    const box = panel('月度资金对比');
    box.className += ' monthly-trend';
    if (!keys.length) {
      box.append(recentTrendBalances(trend.recent), el('p', '暂无可比较的月份。', 'muted'));
      return box;
    }
    const selector = selectControl(box.children[0], '对比月份', keys.map(key => [key, key]));
    selector.value = trendMonth ?? pageMonth ?? keys[0];
    selector.setAttribute('aria-controls', 'monthly-comparison');
    const chart = el('div', '', 'trend-chart');
    const history = el('div', '', 'trend-history');
    const legend = el('ul', '', 'trend-legend');
    for (const [, label, style] of trendBalanceSeries) legend.append(el('li', label, style));
    const plot = el('div');
    history.append(el('h3', '已结月份资金走势'), legend, plot);
    chart.append(history, recentTrendBalances(trend.recent));
    const comparison = el('div', '', 'trend-comparison');
    comparison.id = 'monthly-comparison';
    function render() {
      plot.replaceChildren(balanceTrendGraph(sorted, selector.value));
      comparison.replaceChildren(...trendComparison(byMonth, selector.value));
    }
    selector.addEventListener('change', () => {
      trendMonth = selector.value;
      render();
    });
    box.append(chart, comparison);
    render();
    return box;
  }

  function overview(root, d) {
    const s = d.summary || {};
    const metrics = el('div', '', 'metric-grid');
    const known = Number.isInteger(s.asset_known) && Number.isInteger(s.accounts_total) && s.accounts_total > 0;
    const assetCoverage = known ? '已确认份额 ' + s.asset_known + ' / ' + s.accounts_total + ' 个账户' : '按已登记资金账户统计';
    metrics.append(metric('当月净支出', s.net_minor, spendingDescription(s), true),
      metric('本人金融资产' + (known && s.asset_known < s.accounts_total ? '小计' : ''), s.self_asset_minor, assetCoverage));
    const lower = el('div', '', 'overview-grid');
    lower.append(tasks(d.tasks || []), chart(d.categories || [], true));
    const reimbursement = panel('代买与报销', button('往来待结', () => openReimbursements()));
    root.append(metrics);
    if (Array.isArray(d.monthly_trend?.months)) root.append(monthlyFunds(d));
    else trendMonth = undefined;
    root.append(reimbursement, lower);
    appendNotes(root, [s.coverage_text, ...(d.notes || [])]);
  }

  function entry(name, metadata, value, kind) {
    const row = el('li', '', 'entry');
    const left = el('div');
    left.append(el('h3', name));
    if (metadata) left.append(el('p', metadata, 'muted'));
    row.append(left);
    if (value) row.append(el('span', value, 'money ' + (kind || '')));
    return row;
  }

  function addSource(details, url, state) {
    const safe = safeSource(url);
    if (safe || state) {
      const row = el('p', '', 'muted visit');
      if (safe) row.append(link('打开来源记录', safe));
      if (state) row.append(document.createTextNode((safe ? ' · ' : '') + state));
      details.append(row);
    }
  }

  function transaction(row) {
    const date = row.date || (row.start && row.end ? row.start + ' 至 ' + row.end : row.end || row.start || '日期待补');
    const label = kinds[row.kind] || '资金变动';
    const state = row.included === false ? '未纳入月统计' : '';
    const et = entry(row.title || row.merchant || label, parts(date, label, row.scope, state),
      amount(row.amount_minor), row.kind === 'expense' ? 'expense' : ['income','refund'].includes(row.kind) ? 'positive' : '');
    const d = el('details');
    d.append(el('summary', '分类和来源'), detailsPair([
      ['分类', row.category], ['商户或用途', row.merchant],
      ['支付渠道', row.channel], ['记录层级', levels[row.granularity] || row.granularity]
    ]));
    addSource(d, row.proof_url, row.proof_state);
    et.append(d);
    if (text(row.record_key)) {
      const actions = el('div', '', 'transaction-actions');
      actions.append(button('代买与报销', () => openReimbursements([row.record_key])));
      et.append(actions);
    }
    return et;
  }

  function appendFilteredRows(box, rows, trendFilter) {
    const controls = el('div', '', 'controls');
    const searchWrap = el('label', '搜索', 'search');
    const search = el('input');
    search.type = 'search';
    search.placeholder = '名称、商户、分类或渠道';
    searchWrap.append(search);
    controls.append(searchWrap);
    const scope = selectControl(controls, '归属', [['', '全部'], ['个人', '个人'], ['共同', '共同']]);
    const kind = selectControl(controls, '类型', [['', '全部'], ...Object.entries(kinds)]);
    const count = el('p', '', 'muted');
    count.setAttribute('role', 'status');
    const list = el('ul', '', 'row-list');
    const more = el('button', '显示更多账单', 'button more');
    more.type = 'button';
    let max = 30;
    function render() {
      const key = search.value.trim().toLowerCase();
      const filtered = rows.filter(r => (!trendFilter || trendFilter.keys.has(r.record_key) || trendFilter.keys.has(r.key)) &&
        (!scope.value || scope.value === r.scope) &&
        (!kind.value || kind.value === r.kind) &&
        (!key || [r.title,r.merchant,r.category,r.channel].join(' ').toLowerCase().includes(key)));
      count.textContent = filtered.length ? '共 ' + number.format(filtered.length) + ' 条记录' : '没有符合条件的记录。';
      list.replaceChildren(...filtered.slice(0,max).map(transaction));
      more.hidden = max >= filtered.length;
    }
    function reset() { max = 30; render(); }
    search.addEventListener('input', reset);
    scope.addEventListener('change', reset);
    kind.addEventListener('change', reset);
    more.addEventListener('click', () => { max += 30; render(); });
    if (trendFilter) {
      const selection = el('div', '', 'trend-bill-filter');
      selection.append(el('p', parts(trendFilter.month, '分类对比', trendFilter.label)),
        button('清除分类筛选', () => {
          trendFilter = undefined;
          trendBillFilter = undefined;
          selection.hidden = true;
          reset();
          search.focus();
        }));
      box.append(selection);
    }
    box.append(controls, count, list, more);
    render();
  }

  async function financeRequest(path, requestSession, body) {
    const options = {cache: 'no-store'};
    if (body !== undefined) Object.assign(options, {
      method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)
    });
    const response = await fetch('/v1/finance/' + path, options);
    if (requestSession !== session || expiredSession(response.status)) return {};
    const data = await response.json().catch(() => undefined);
    if (requestSession !== session) return {};
    return {ok: response.ok, status: response.status, data};
  }

  function classificationRequest(path, requestSession, body) {
    return financeRequest('classifications/' + path, requestSession, body);
  }

  function categoryOptions(categories) {
    const names = new Map(categories.filter(category => text(category?.id) && text(category.name))
      .map(category => [category.id, category.name]));
    return new Map(categories.filter(category => names.has(category?.id) && names.has(category.parent_id)).map(category => [
      category.id, names.get(category.parent_id) + ' / ' + names.get(category.id)
    ]));
  }

  function classificationName(value, choices) {
    const path = Array.isArray(value?.category_path) ? value.category_path.map(text).filter(Boolean).join(' / ') : '';
    return choices.get(value?.category_id) || path || text(value?.category_label) || text(value?.label) || text(value?.name);
  }

  function sourceName(source) {
    const labels = {manual: '人工确认', legacy: '历史分类', habit: '已学习规则', merchant_suggestion: '商户建议'};
    if (typeof source === 'string') return Object.hasOwn(labels, source) ? labels[source] : text(source);
    return text(source?.label) || parts(text(source?.channel), text(source?.agent)) || text(source?.name);
  }

  function classificationDate(value) {
    if (!value) return '时间待补';
    if (typeof value === 'string' && /T.*(?:Z|[+-]\d{2}:?\d{2})$/i.test(value)) {
      const date = new Date(value);
      if (Number.isFinite(date.getTime())) return updatedTime.format(date);
    }
    return text(value) || '时间待补';
  }

  function itemizedProducts(row) {
    const products = row.products;
    if (row.can_split === false || !Array.isArray(products) || !products.length || !isAmount(row.amount_minor)) return [];
    if (!products.every(product => text(product?.name) && product.verified !== false &&
      isAmount(product.amount_minor) && product.amount_minor >= 0)) return [];
    const lines = new Set(products.map(product => text(product.line_id) || JSON.stringify([product.name, product.amount_minor])));
    const total = products.reduce((sum, product) => sum + BigInt(product.amount_minor), 0n);
    return lines.size === products.length && total === BigInt(row.amount_minor) ? products : [];
  }

  function createClassificationPanel() {
    const count = el('span', '', 'muted');
    const box = panel('待分类', count);
    box.className += ' classification';
    const status = el('p', '', 'muted classification-status');
    status.setAttribute('role', 'status');
    status.setAttribute('aria-atomic', 'true');
    const area = el('div', '', 'classification-area');
    box.append(status, area);

    let inbox;
    let preferences;
    let mode = '';
    let pageOffset = 0;
    let position = 0;
    let learning = 'default';
    let productDraft;
    let categoryDraft;
    let undo;
    let busy = false;
    let blocked = false;
    let retry;
    let inboxBatch;
    let staleInbox = false;
    let message = '';
    let warning = false;
    const selected = new Set();
    const batchDrafts = new Map();
    const pendingLearning = new Map();

    function note(value, isWarning = false) {
      message = value;
      warning = isWarning;
    }

    function resetDrafts() {
      productDraft = undefined;
      categoryDraft = undefined;
      selected.clear();
    }

    async function load(view, {keepMessage = false, offset = 0} = {}) {
      if (busy || retry) return;
      const resource = view === 'rules' ? 'preferences' :
        'inbox?' + new URLSearchParams({limit: classificationPageSize, offset});
      mode = view;
      busy = true;
      blocked = false;
      if (!keepMessage) note('');
      render();
      const requestSession = session;
      try {
        const {ok, data} = await classificationRequest(resource, requestSession);
        if (requestSession !== session) return;
        if (!ok || data?.status !== 'completed' || !Array.isArray(data.categories)) throw new Error();
        if (view === 'rules') {
          if (!Array.isArray(data.rules)) throw new Error();
          preferences = data;
        } else {
          const {rows, total} = data;
          if (!Array.isArray(rows) || !Number.isSafeInteger(total) || total < rows.length ||
              !rows.every(row => text(row?.record_key)) || new Set(rows.map(row => row.record_key)).size !== rows.length) {
            throw new Error();
          }
          const visible = new Map(rows.map(row => [row.record_key, row.version]));
          const choices = categoryOptions(data.categories);
          for (const [key, draft] of batchDrafts) {
            if (visible.get(key) !== draft.version || !choices.has(draft.category_id)) batchDrafts.delete(key);
          }
          inbox = data;
          const channel = data.write_channel;
          inboxBatch = undefined;
          if (channel?.tool === 'apply_finance_classifications' && text(channel.request_id) &&
              ['running', 'in_progress', 'unknown'].includes(channel.status)) {
            const label = channel.status === 'unknown' ? '结果待确认' : '原批次处理中';
            inboxBatch = {request_id: channel.request_id, inProgress: channel.status === 'in_progress',
              message: progressMessage(label, channel)};
          }
          pageOffset = offset;
          position = 0;
          staleInbox = false;
          resetDrafts();
        }
      } catch {
        if (requestSession !== session) return;
        blocked = true;
        if (view !== 'rules') staleInbox = true;
        const failure = view === 'rules' ? '暂时无法读取分类规则，请稍后重试。' : '暂时无法读取待分类，请稍后重试。';
        note(parts(message, failure), true);
      } finally {
        if (requestSession === session) {
          busy = false;
          render(true);
        }
      }
    }

    function verifiedItems(data, body) {
      if (data.request_id !== body.request_id || !Array.isArray(data.items) || data.items.length !== body.items.length) return false;
      const versions = new Map(data.items.filter(item => hasVersion(item?.version)).map(item => [item.record_key, item.version]));
      return body.items.every(item => versions.get(item.record_key) > item.expected_version);
    }

    function progressMessage(label, data) {
      const {completed, total} = data.progress ?? {};
      const validProgress = Number.isSafeInteger(completed) && Number.isSafeInteger(total) && completed >= 0 && total >= completed;
      const phase = data.phase === 'classification_ready' ? '等待继续' : text(data.phase);
      return parts(label, phase && '阶段 ' + phase, validProgress ? '已处理 ' + completed + ' / ' + total : '') + '。';
    }

    function adoptLearningVersion(learningResult) {
      const version = learningResult?.version;
      if (inbox && Number.isSafeInteger(version) && version > inbox.preferences_version) {
        inbox = {...inbox, preferences_version: version};
      }
    }

    async function write(command, resume = false) {
      if (busy) return;
      const {path, body} = command;
      const {request_id} = body;
      const isPreferences = path === 'preferences';
      const fromInbox = path === 'resume';
      if (fromInbox && (retry || inboxBatch?.request_id !== request_id || mode === 'rules')) return;
      const requestSession = session;
      busy = true;
      retry = undefined;
      note(resume ? '正在核对原批次…' : '正在提交…');
      render();
      let reload;
      let afterSave;

      function keepBatch(message, inProgress = false) {
        if (fromInbox) {
          inboxBatch = {request_id, inProgress, message};
          note('');
          return;
        }
        retry = {command, inProgress};
        note(message + ' 批次编号 ' + request_id + '。', !inProgress);
      }

      try {
        let response = await classificationRequest(
          resume ? 'resume' : path, requestSession, resume ? {request_id} : body);
        let previous = -1;
        const remainingSteps = command.autoContinue ? Math.ceil(body.items.length / 10) + 2 : 0;
        for (let step = 0; step < remainingSteps && requestSession === session; step++) {
          const result = response.data;
          const completed = result?.progress?.completed;
          if (response.status !== 202 || result?.status !== 'in_progress' ||
              result.request_id !== request_id || result.phase !== 'classification_ready' ||
              result.progress?.total !== body.items.length || !Number.isSafeInteger(completed) ||
              completed < 0 || completed <= previous || completed > body.items.length) break;
          previous = completed;
          note(progressMessage('正在保存分类', result));
          status.textContent = message;
          response = await classificationRequest('resume', requestSession, {request_id});
        }
        const {ok, status: responseStatus, data} = response;
        if (requestSession !== session) return;
        const responseId = text(data?.request_id);
        const blockerId = text(data?.blocker?.request_id);
        const otherBlocker = blockerId && blockerId !== request_id;
        if (!isPreferences && (data?.state === 'not_started' || otherBlocker || (responseId && responseId !== request_id))) {
          const result = data.state === 'not_started' ? '本批次尚未开始。' : '结果待确认。';
          const blockerStatus = data.blocker?.status;
          const blockerState = blockerStatus === 'unknown' ? '结果待确认' :
            ['running', 'in_progress'].includes(blockerStatus) ? '处理中' : '';
          const blocker = otherBlocker ? '受另一批次阻塞（' + parts('编号 ' + blockerId, blockerState) + '）。' : '';
          keepBatch(result + blocker);
        } else if (!isPreferences && responseStatus === 202 && responseId === request_id && data.status === 'in_progress') {
          keepBatch(progressMessage(path === 'undo' ? '撤销处理中' : '分类处理中', data), true);
        } else if (!isPreferences && responseStatus === 202 && responseId === request_id && data.status === 'busy') {
          keepBatch('原批次仍在处理，请稍后核对。');
        } else if (!fromInbox && responseStatus === 409 && (data?.code === 'version_conflict' || Array.isArray(data?.conflicts))) {
          retry = undefined;
          blocked = true;
          if (!isPreferences) staleInbox = true;
          if (path === 'undo') undo = undefined;
          resetDrafts();
          const conflictCount = data.conflicts?.length;
          note('版本冲突。' + (conflictCount ? conflictCount + ' 条记录已变更。' : '') + '请重新读取并核对后再操作。', true);
        } else if (ok && data?.status === 'completed') {
          if (fromInbox) {
            if (data.request_id !== request_id || data.verified === false || data.commit_confirmed === false ||
                !Array.isArray(data.items) || !data.items.length ||
                !data.items.every(item => text(item?.record_key) && hasVersion(item.version)) ||
                new Set(data.items.map(item => item.record_key)).size !== data.items.length) throw new Error();
            inboxBatch = undefined;
            undo = undefined;
            note(parts('已确认原批次完成。', data.learning?.status === 'pending' ? '规则学习待同步' : ''));
            reload = mode;
            return;
          }
          if (!isPreferences && !verifiedItems(data, body)) throw new Error();
          if (!isPreferences && data.learning?.status === 'pending') pendingLearning.set(request_id, command);
          adoptLearningVersion(data.learning);
          if (path === 'apply') {
            const done = new Set(body.items.map(item => item.record_key));
            for (const key of done) batchDrafts.delete(key);
            const next = nextOffset();
            inbox = {...inbox, rows: inbox.rows.filter(row => !done.has(row.record_key)),
              total: inbox.total - done.size, next_offset: next === null ? null : next - done.size};
            position = Math.min(position, Math.max(0, inbox.rows.length - 1));
            undo = {original_request_id: data.request_id, items: data.items.map(item => ({
              record_key: item.record_key, expected_version: item.version
            }))};
            note(parts('已分类 ' + done.size + ' 笔',
              data.learning?.status === 'completed' ? '已记住分类习惯' : data.learning?.status === 'pending' ? '规则学习待同步' : ''));
          } else if (path === 'undo') {
            undo = undefined;
            note(parts('已撤销上次分类。', data.learning?.status === 'pending' ? '规则撤销待同步' : ''));
            reload = 'single';
          } else if (command.onCategorySaved) {
            const id = body.category.id;
            if (data.request_id !== body.request_id || !Number.isSafeInteger(data.version) ||
                data.version <= body.expected_version || !Array.isArray(data.categories) ||
                !data.categories.some(category => category?.id === id && category.parent_id === body.category.parent_id)) {
              throw new Error();
            }
            inbox = {...inbox, preferences_version: data.version, categories: data.categories};
            categoryDraft = undefined;
            note('已新增分类。');
            afterSave = () => command.onCategorySaved(id);
          } else {
            staleInbox = true;
            note('规则已更新。');
            reload = 'rules';
          }
          if (!afterSave) resetDrafts();
        } else if (resume || responseStatus >= 500 || responseStatus === 202 || ['unknown', 'busy', 'pending'].includes(data?.status) ||
          data?.code === 'preferences_busy') {
          throw new Error();
        } else {
          note(parts('提交失败。', text(data?.message) || '请核对选择后重试。'), true);
          if (!command.onCategorySaved) resetDrafts();
        }
      } catch {
        if (requestSession !== session) return;
        if (isPreferences) {
          retry = {command};
          note('结果待确认。请重试原操作，核对编号 ' + request_id + '。', true);
        } else keepBatch('结果待确认。请核对原批次。');
      } finally {
        if (requestSession === session) {
          busy = false;
          if (afterSave) afterSave();
          if (reload) void load(reload, {keepMessage: true, offset: fromInbox ? pageOffset : 0});
          else if (!busy) render(true);
        }
      }
    }

    function submit(path, fields, onCategorySaved, autoContinue = false) {
      if (busy || blocked || retry || (inboxBatch && path !== 'preferences')) return;
      void write({path, body: {request_id: crypto.randomUUID(), ...fields}, onCategorySaved, autoContinue});
    }

    async function checkLearning() {
      if (busy || blocked || retry) return;
      const command = pendingLearning.values().next().value;
      if (!command) return;
      const {body} = command;
      const requestSession = session;
      busy = true;
      note('正在核对规则…');
      render();
      let confirmed = false;
      try {
        const {ok, data} = await classificationRequest('resume', requestSession, {request_id: body.request_id});
        if (requestSession !== session) return;
        confirmed = Boolean(ok && data?.status === 'completed' && verifiedItems(data, body) &&
          ['completed', 'not_requested'].includes(data.learning?.status));
        if (confirmed) adoptLearningVersion(data.learning);
      } catch {
        // Keep the entry available for another check with the same request ID.
      } finally {
        if (requestSession === session) {
          if (confirmed) pendingLearning.delete(body.request_id);
          note(confirmed ? '规则已同步。' : '规则仍待同步。核对编号 ' + body.request_id + '。', !confirmed);
          busy = false;
          if (confirmed && mode === 'rules') void load('rules', {keepMessage: true});
          else render(true);
        }
      }
    }

    function submitCategory(rows, category_id, products) {
      if (!rows.length || rows.length > classificationPageSize || rows.some(row => !hasVersion(row.version))) return;
      const items = rows.map(row => ({
        record_key: row.record_key, expected_version: row.version,
        ...(products ? {products} : {category_id}),
        learn: learning
      }));
      submit('apply', {items});
    }

    function switchMode(view) {
      if (busy || retry) return;
      if (view === 'rules' || (view === 'single' && (staleInbox || !inbox))) {
        load(view);
        return;
      }
      mode = view;
      blocked = false;
      resetDrafts();
      note('');
      render(true);
    }

    function nextOffset() {
      if (!inbox) return null;
      const end = pageOffset + inbox.rows.length;
      const offset = Object.hasOwn(inbox, 'next_offset') ? inbox.next_offset :
        Object.hasOwn(inbox, 'next_cursor') ? (/^\d+$/.test(inbox.next_cursor) ? Number(inbox.next_cursor) : null) : end;
      return Number.isSafeInteger(offset) && offset >= pageOffset && offset < inbox.total ? offset : null;
    }

    function actionRow() {
      const actions = el('div', '', 'classification-actions');
      if (!mode) actions.append(button('打开待分类', () => load('single'), 'button primary'),
        button('批量分类', () => load('batch')), button('查看分类规则', () => load('rules')));
      else if (busy) return actions;
      else if (retry) {
        const {command, inProgress} = retry;
        const resume = command.path !== 'preferences';
        const label = resume ? (inProgress ? '继续原批次' : '核对原批次') : '重试原操作';
        actions.append(button(label, () => write(command, resume)));
      } else if (blocked) {
        actions.append(button(mode === 'rules' ? '重新读取分类规则' : '重新读取待分类', () => load(mode, {offset: mode === 'rules' ? 0 : pageOffset})));
        if (mode === 'rules') actions.append(button('返回待分类', () => load('single')));
        else actions.append(button('查看分类规则', () => load('rules')));
      } else if (mode === 'rules') {
        actions.append(button('返回待分类', () => switchMode('single')));
      } else {
        if (mode === 'batch') actions.append(button('返回逐笔分类', () => switchMode('single')));
        else if (inbox?.rows.length > 1) {
          actions.append(button('下一笔', () => {
            position = (position + 1) % inbox.rows.length;
            resetDrafts();
            note('');
            render(true);
          }), button('批量分类', () => switchMode('batch')));
        }
        if (undo && !inboxBatch) actions.append(button('撤销上次分类', () => submit('undo', undo)));
        actions.append(button('查看分类规则', () => switchMode('rules')));
        const next = nextOffset();
        function changePage(offset) {
          if (batchDrafts.size) {
            note('本页有分类草稿。请先在批量分类中保存或清空草稿。', true);
            render(true);
          } else void load(mode, {offset});
        }
        if (next !== null) actions.append(button('下一组待分类', () => changePage(next)));
        if (pageOffset) actions.append(button('回到队列开头', () => changePage(0)));
      }
      if (mode !== 'rules' && !retry && inboxBatch) {
        const {request_id, inProgress} = inboxBatch;
        actions.append(button(inProgress ? '继续原批次' : '核对原批次',
          () => write({path: 'resume', body: {request_id}}, true)));
      }
      if (!blocked && !retry && pendingLearning.size) actions.append(button('核对规则', checkLearning));
      return actions;
    }

    function renderChoices(choices, suggestion, apply) {
      const options = el('div', '', 'category-choices');
      for (const [id, label] of choices) {
        const option = button(label, () => { if (!option.disabled) apply(id); }, id === suggestion ? 'button primary' : 'button');
        option.dataset.categoryId = id;
        options.append(option);
      }
      if (!choices.size) options.append(el('p', '暂无可用分类，请检查分类设置。', 'muted'));
      return options;
    }

    function learningSelect(target, changed) {
      const controls = el('div', '', 'controls');
      const select = selectControl(controls, '学习模式', [
        ['default', '默认'], ['none', '仅这笔'], ['fixed_merchant', '固定商户']
      ]);
      select.value = learning;
      select.addEventListener('change', () => {
        learning = select.value;
        changed();
      });
      target.append(controls);
    }

    function categoryEditor(target, apply) {
      const parentCategories = inbox.categories.filter(category => !category.parent_id && category.enabled !== false);
      if (!parentCategories.length || !Number.isSafeInteger(inbox.preferences_version)) return () => {};
      const wrap = el('div', '', 'classification-custom');
      const add = button('＋ 新增分类', () => {
        if (categoryDraft) {
          categoryDraft = undefined;
          render();
          return;
        }
        categoryDraft = {parent: '', name: ''};
        render();
        box.querySelector?.('.classification-custom input')?.focus();
      });
      add.setAttribute('aria-expanded', String(Boolean(categoryDraft)));
      wrap.append(add);
      let save;
      let currentAllowed = false;
      if (categoryDraft) {
        const form = el('form', '', 'classification-category-form');
        const fields = el('div', '', 'controls');
        const parent = selectControl(fields, '一级分类', [['', '选择一级分类'],
          ...parentCategories.map(category => [category.id, category.name])]);
        parent.value = categoryDraft.parent;
        const nameLabel = el('label', '新分类名称');
        const name = el('input');
        name.type = 'text';
        name.maxLength = 40;
        name.placeholder = '例如 跑步装备';
        name.value = categoryDraft.name;
        nameLabel.append(name);
        fields.append(nameLabel);
        const actions = el('div', '', 'classification-actions');
        function update() {
          categoryDraft = {parent: parent.value, name: name.value};
          save.disabled = !currentAllowed || !parent.value || !name.value.trim();
        }
        function create() {
          if (save.disabled || !currentAllowed) return;
          const category = {id: 'custom.' + crypto.randomUUID(), name: name.value.trim(), parent_id: parent.value};
          submit('preferences', {action: 'save_category', expected_version: inbox.preferences_version, category}, apply);
        }
        save = button('添加并使用', create, 'button primary');
        form.addEventListener('submit', event => { event.preventDefault(); create(); });
        parent.addEventListener('change', update);
        name.addEventListener('input', update);
        actions.append(save, button('取消', () => { categoryDraft = undefined; render(true); }));
        form.append(fields, actions);
        wrap.append(form);
        update();
      }
      target.append(wrap);
      return allowed => {
        currentAllowed = allowed;
        add.disabled = !allowed && !categoryDraft;
        if (save) save.disabled = !allowed || !categoryDraft.parent || !categoryDraft.name.trim();
      };
    }

    function choicesForRows(target, choices, rows, suggestion, apply, drafts = []) {
      const required = el('p', '', 'muted');
      const options = renderChoices(choices, suggestion, apply);
      let updateEditor;
      function update() {
        const requested = rows();
        const valid = requested.length && requested.every(row => hasVersion(row.version));
        const missingMerchant = learning === 'fixed_merchant' && requested.some(row => !text(row.merchant));
        const fixedCategory = learning === 'fixed_merchant' && drafts[0]?.category_id;
        const mixedCategories = fixedCategory && drafts.some(item => item.category_id !== fixedCategory);
        required.textContent = !requested.length ? '请选择要分类的交易。' :
          !valid ? '有交易缺少版本，请重新读取待分类。' :
          missingMerchant ? '固定商户需要已记录的商户。' :
          mixedCategories ? '已选商品分类不同，请改用默认或仅这笔。' :
          fixedCategory ? '固定商户模式下，各商品须使用同一分类。' : '';
        updateEditor?.(Boolean(valid && !missingMerchant && !fixedCategory));
        for (const option of options.children) {
          if (!option.dataset.categoryId) continue;
          option.disabled = !valid || missingMerchant || Boolean(mixedCategories ||
            (fixedCategory && fixedCategory !== option.dataset.categoryId));
        }
      }
      learningSelect(target, update);
      target.append(required, options);
      updateEditor = categoryEditor(target, apply);
      update();
      return update;
    }

    function appendClassificationDetails(card, row, choices) {
      const details = row.details ?? {};
      const description = text(details.description);
      const note = text(details.note);
      card.append(detailsPair([
        ['时间', classificationDate(text(details.occurred_at) || row.date)],
        ['商户', text(row.merchant)], ['用途', text(row.purpose)],
        ['付款账户', text(details.account)], ['支付方式', text(details.payment_method)],
        ['来源', sourceName(row.source) || '待补'],
        ['当前分类', parts(classificationName(row.current, choices), sourceName(row.current?.source))],
        ['推荐', parts(classificationName(row.suggestion, choices), sourceName(row.suggestion?.source)) || '暂无推荐']
      ]));
      for (const [label, value] of [['账单说明', description], ['原始备注', note]]) {
        if (!value || value === text(row.title) || (label === '原始备注' && value === description)) continue;
        const field = el('div', '', 'classification-description');
        field.append(el('h4', label), el('p', value));
        card.append(field);
      }
      const products = Array.isArray(row.products)
        ? row.products.filter(product => product?.verified !== false && text(product?.name)) : [];
      if (products.length) {
        const list = el('ul', '', 'classification-goods');
        for (const product of products) {
          const quantity = Number.isFinite(product.quantity) && product.quantity > 0
            ? '数量 ' + number.format(product.quantity) + (text(product.unit) ? ' ' + text(product.unit) : '') : '';
          const line = el('li');
          line.append(el('strong', product.name), el('span', parts(text(product.variant), quantity,
            isAmount(product.amount_minor) ? '实付 ' + amount(product.amount_minor) : ''), 'muted'));
          list.append(line);
        }
        card.append(el('h4', '商品明细'), list);
      } else {
        card.append(el('p', '这笔账单未提供已核实的商品明细。', 'muted'));
      }
      addSource(card, row.source?.url);
    }

    function renderRow(row, choices, interactive) {
      const card = el('div', '', 'classification-card');
      const title = el('div', '', 'classification-title');
      title.append(el('h3', text(row.title) || text(row.merchant) || '交易'), el('strong', amount(row.amount_minor)));
      card.append(title);
      appendClassificationDetails(card, row, choices);
      area.append(card);
      if (!interactive) return;
      const products = itemizedProducts(row);
      const controls = el('div', '', 'classification-actions');
      controls.append(button('代买与报销', () => openReimbursements([row.record_key])));
      if (products.length) {
        controls.append(button(productDraft ? '改为整笔分类' : '按商品分类', () => {
          productDraft = productDraft ? undefined : [];
          categoryDraft = undefined;
          render(true);
        }));
      }
      card.append(controls);
      if (productDraft) {
        const product = products[productDraft.length];
        card.append(el('p', '商品 ' + (productDraft.length + 1) + ' / ' + products.length + ' · ' +
          product.name + ' · ' + amount(product.amount_minor), 'classification-product'));
        choicesForRows(card, choices, () => [row], product.category_id, category_id => {
          productDraft.push({name: product.name, category_id, amount_minor: product.amount_minor,
            ...(text(product.line_id) ? {line_id: product.line_id} : {})});
          if (productDraft.length === products.length) submitCategory([row], undefined, productDraft);
          else render(true);
        }, productDraft);
      } else {
        choicesForRows(card, choices, () => [row], row.suggestion?.category_id, id => submitCategory([row], id));
      }
    }

    function renderBatch(choices, interactive) {
      const rows = inbox.rows;
      const list = el('div', '', 'classification-batch');
      const toolbar = el('div', '', 'classification-batch-toolbar');
      const controls = el('div', '', 'controls');
      const summary = el('p', '', 'muted');
      summary.setAttribute('role', 'status');
      const inputs = new Map();
      const valid = rows.filter(row => hasVersion(row.version));
      const options = [['', '选择分类'], ...choices];
      const group = selectControl(controls, '统一分类', options);
      const selectedRows = () => valid.filter(row => selected.has(row.record_key));
      const reimburse = button('勾选项代买与报销', () => {
        if (!reimburse.disabled) openReimbursements(selectedRows().map(row => row.record_key));
      });
      const suggestedRows = () => valid.filter(row => !batchDrafts.has(row.record_key) && choices.has(row.suggestion?.category_id));
      const draftedRows = () => valid.filter(row => choices.has(batchDrafts.get(row.record_key)?.category_id));
      const footer = el('div', '', 'classification-batch-footer');
      const applyGroup = button('分配给勾选项', () => {
        if (!applyGroup.disabled) stage(selectedRows(), () => group.value);
      });
      controls.append(applyGroup);
      const selectPage = button('全选本页', () => {
        if (selectPage.disabled) return;
        const all = selectedRows().length === valid.length;
        for (const row of valid) {
          if (all) selected.delete(row.record_key);
          else selected.add(row.record_key);
          inputs.get(row.record_key).check.checked = !all;
        }
        update();
      });
      const fill = button('填入本页建议', () => {
        if (!fill.disabled) stage(suggestedRows(), row => row.suggestion.category_id);
      });
      const save = button('保存分类', () => {
        if (save.disabled) return;
        const items = draftedRows().map(row => ({
          record_key: row.record_key, expected_version: row.version,
          category_id: batchDrafts.get(row.record_key).category_id, learn: learning
        }));
        submit('apply', {items}, undefined, true);
      }, 'button primary');
      const clear = button('清空草稿', () => {
        if (!clear.disabled) stage(draftedRows(), () => '');
      });
      let updateEditor = () => {};

      function stage(targets, choose) {
        for (const row of targets) {
          const category_id = choose(row);
          if (category_id) batchDrafts.set(row.record_key, {category_id, version: row.version});
          else batchDrafts.delete(row.record_key);
          if (choices.has(category_id) || !category_id) inputs.get(row.record_key).pick.value = category_id;
        }
        update();
      }

      function update() {
        const picked = selectedRows().length;
        const drafts = draftedRows();
        const count = drafts.length;
        const byMerchant = new Map();
        let fixedError = '';
        if (learning === 'fixed_merchant') {
          for (const row of drafts) {
            const merchant = text(row.merchant).normalize('NFKC').toLowerCase().replace(/\s+/g, ' ');
            const id = batchDrafts.get(row.record_key).category_id;
            if (!merchant) { fixedError = '固定商户模式需要每笔都有商户。'; break; }
            if (byMerchant.has(merchant) && byMerchant.get(merchant) !== id) {
              fixedError = '同一商户分到不同类时，请换用默认或仅这笔。';
              break;
            }
            byMerchant.set(merchant, id);
          }
        }
        const suggestionCount = suggestedRows().length;
        summary.textContent = parts('草稿 ' + count + ' 笔', picked ? '勾选 ' + picked + ' 笔' : '', fixedError);
        save.textContent = count ? '保存 ' + count + ' 笔分类' : '保存分类';
        save.disabled = !interactive || !count || Boolean(fixedError);
        clear.disabled = !interactive || !count;
        selectPage.textContent = valid.length && picked === valid.length ? '取消全选' : '全选本页';
        selectPage.disabled = !interactive || !valid.length;
        reimburse.disabled = !interactive || !picked;
        fill.textContent = suggestionCount ? '填入本页建议（' + suggestionCount + '）' : '填入本页建议';
        fill.disabled = !interactive || !suggestionCount;
        group.disabled = !interactive || !picked;
        applyGroup.disabled = !interactive || !picked || !choices.has(group.value);
        updateEditor(interactive && picked > 0);
      }

      for (const row of rows) {
        const label = el('label', '', 'classification-check');
        const check = el('input');
        check.type = 'checkbox';
        check.checked = selected.has(row.record_key);
        check.disabled = !interactive || !hasVersion(row.version);
        check.addEventListener('change', () => {
          if (check.checked) selected.add(row.record_key);
          else selected.delete(row.record_key);
          update();
        });
        const title = text(row.title) || text(row.merchant) || '交易';
        const suggestion = classificationName(row.suggestion, choices);
        const info = el('span', '', 'classification-batch-info');
        info.append(el('strong', title), el('span', parts(classificationDate(row.date), amount(row.amount_minor),
          text(row.merchant) === title ? '' : text(row.merchant), suggestion ? '建议 ' + suggestion : ''), 'muted'));
        label.append(check, info);
        const pick = el('select');
        pick.setAttribute('aria-label', title + '的分类');
        pick.dataset.recordKey = row.record_key;
        setOptions(pick, options);
        pick.value = batchDrafts.get(row.record_key)?.category_id || '';
        pick.disabled = !interactive || !hasVersion(row.version) || !choices.size;
        pick.addEventListener('change', () => { if (!pick.disabled) stage([row], () => pick.value); });
        inputs.set(row.record_key, {check, pick});
        const entry = el('div', '', 'classification-batch-entry');
        const main = el('div', '', 'classification-batch-main');
        main.append(label, pick);
        const detail = el('details');
        detail.append(el('summary', '交易详情'));
        appendClassificationDetails(detail, row, choices);
        entry.append(main, detail);
        list.append(entry);
      }
      if (interactive) {
        const quickActions = el('div', '', 'classification-actions');
        quickActions.append(selectPage, fill, reimburse);
        toolbar.append(quickActions, controls);
        group.addEventListener('change', update);
        updateEditor = categoryEditor(toolbar, id => stage(selectedRows(), () => id));
        footer.append(summary, clear, save);
        learningSelect(footer, update);
        area.append(toolbar, list, footer);
      } else {
        area.append(list, summary);
      }
      update();
    }

    function renderRules(interactive) {
      if (!preferences) return;
      const choices = categoryOptions(preferences.categories);
      const rules = preferences.rules;
      const states = {active: '生效中', disabled: '已停用', conflict: '存在冲突'};
      if (!rules.length) {
        area.append(el('p', '暂无分类规则。', 'muted'));
        return;
      }
      const list = el('ul', '', 'row-list');
      for (const rule of rules) {
        const row = el('li', '', 'task classification-rule');
        const label = choices.get(rule.category_id);
        row.append(el('h3', parts(text(rule.merchant), text(rule.product), text(rule.purpose)) || '分类规则'),
          el('p', parts(rule.enabled === false ? '已停用' : states[rule.state] || (rule.enabled === true ? '已启用' : ''),
            label, ['fixed', 'fixed_merchant'].includes(rule.mode) ? '固定商户' : ''), 'muted'));
        if (interactive && text(rule.id) && Number.isSafeInteger(preferences.version) && preferences.version >= 0) {
          const controls = el('div', '', 'controls');
          const select = selectControl(controls, '规则分类', [['', '选择分类'], ...choices]);
          select.value = label ? rule.category_id : '';
          const update = fields => submit('preferences', {
            action: 'update_rule', rule_id: rule.id, expected_version: preferences.version, ...fields
          });
          const save = button('保存规则分类', () => update({category_id: select.value}));
          save.disabled = true;
          select.addEventListener('change', () => { save.disabled = !select.value || select.value === rule.category_id; });
          if (choices.size) controls.append(save);
          if (rule.enabled === true) controls.append(button('停用规则', () => update({enabled: false})));
          row.append(controls);
        }
        list.append(row);
      }
      area.append(list);
    }

    function render(focus = false) {
      const interactive = !busy && !blocked && !retry && (mode === 'rules' || !inboxBatch);
      const batch = !busy && !retry && mode !== 'rules' ? inboxBatch : undefined;
      count.textContent = mode && mode !== 'rules' && inbox && !blocked && !staleInbox ?
        '跨月待分类 · 共 ' + number.format(inbox.total) + ' 笔' : '';
      status.className = warning || (batch && !batch.inProgress) ? 'muted classification-status warning' : 'muted classification-status';
      status.textContent = parts(message, batch && batch.message + ' 批次编号 ' + batch.request_id + '。') ||
        (busy && (mode === 'rules' ? '正在读取分类规则…' : '正在读取待分类…')) || '';
      const actions = actionRow();
      area.replaceChildren(actions);
      area.setAttribute('aria-busy', String(busy));
      if (pendingLearning.size > 1) area.append(el('p', '还有 ' + pendingLearning.size + ' 项规则待同步。', 'muted'));
      if (mode === 'rules') {
        renderRules(interactive);
      } else if (mode && inbox) {
        const choices = categoryOptions(inbox.categories);
        if (mode === 'batch' && inbox.rows.length) renderBatch(choices, interactive);
        else if (inbox.rows[position]) renderRow(inbox.rows[position], choices, interactive);
        else if (interactive && !inbox.total) area.append(el('p', '没有待分类交易。', 'muted'));
        else if (interactive) area.append(el('p', '请重新读取其余待分类交易。', 'muted'));
      }
      if (focus && section === 'transactions') {
        const heading = box.children[0].children[0];
        heading.tabIndex = -1;
        heading.focus?.({preventScroll: true});
      }
    }

    render();
    return box;
  }

  const reimbursementRoles = {
    purchase: '商家付款', received: '收到预付款或报销款',
    returned: '退回对方余款', merchant_refund: '商家退款'
  };

  function openReimbursements(keys = []) {
    reimbursementPanel ??= createReimbursementPanel();
    reimbursementPanel.enter(section, keys);
    location.hash = '#reimbursements';
  }

  function reimbursementAmount(value) {
    const match = /^([+-]?)(\d+)(?:\.(\d{1,2}))?$/.exec(value.trim());
    return match ? Number(match[1] + match[2] + (match[3] || '').padEnd(2, '0')) : NaN;
  }

  function reimbursementAmountInput(value) {
    if (!isAmount(value)) return '';
    const digits = String(Math.abs(value)).padStart(3, '0');
    return (value < 0 ? '-' : '') + digits.slice(0, -2) + '.' + digits.slice(-2);
  }

  function createReimbursementPanel() {
    const route = 'reimbursements';
    const storageKey = 'finance.reimbursements.pending';
    const box = el('div', '', 'stack reimbursement');
    const status = el('p', '', 'notice reimbursement-status');
    status.setAttribute('role', 'status');
    status.setAttribute('aria-atomic', 'true');
    const area = el('div', '', 'stack');
    box.append(status, area);

    const selected = new Set();
    const confirmed = new Map();
    let data, draft, caseId;
    let back = 'overview';
    let search = '';
    let limit = 30;
    let message = '';
    let readError = false;
    let conflict = false;
    let busy = '';
    let pendingWrite;
    const review = createReimbursementReviews(() => load());
    let reviewing = false;
    try {
      const stored = JSON.parse(window.sessionStorage?.getItem(storageKey) || 'null');
      if (text(stored?.request_id) && text(stored.case_id) &&
          (stored.expected_version === 0 || hasVersion(stored.expected_version))) pendingWrite = stored;
    } catch {}

    function remember(write) {
      pendingWrite = write;
      try {
        if (write) window.sessionStorage?.setItem(storageKey, JSON.stringify(write));
        else window.sessionStorage?.removeItem(storageKey);
      } catch {}
    }

    const validLink = link => text(link?.record_key) && hasVersion(link.version) &&
      Object.hasOwn(reimbursementRoles, link.role) && isAmount(link.amount_minor);
    const validCaseLinks = item => text(item?.case_id) && hasVersion(item.version) &&
      Array.isArray(item.links) && item.links.every(validLink);
    const validCase = item => validCaseLinks(item) && isAmount(item.balance_minor) &&
      ['open', 'settled'].includes(item.status);
    const currentCases = () => [...new Map([...(data?.cases || []), ...confirmed.values()]
      .map(item => [item.case_id, item])).values()];
    const activeCase = () => currentCases().find(item => item.case_id === caseId);
    const matchesSelection = item => item.links.some(link => selected.has(link.record_key));
    const suggestedFor = item => data?.suggestions.some(suggestion =>
      suggestion?.case_id === item.case_id && selected.has(suggestion.record_key));
    const canEdit = () => data && !busy && !pendingWrite && !readError && !conflict && !confirmed.size;
    const caseName = item => text(item.title) || text(item.counterparty) || '往来事项';
    function balance(item) {
      if (!item.balance_minor) return '已结清';
      const label = item.balance_minor > 0 ? '待收' :
        item.links.some(link => link.role === 'purchase') ? '待退' : '待代买（已收待支）';
      return label + ' ' + amount(Math.abs(item.balance_minor));
    }

    function completeCase(result, request_id, case_id, expected_version) {
      if (result?.status !== 'completed' || !Array.isArray(result.cases) ||
          (result.request_id && result.request_id !== request_id) ||
          result.verified === false || result.commit_confirmed === false) return;
      const item = result.cases.find(item => item?.case_id === case_id) ||
        (expected_version === 0 && result.cases.length === 1 ? result.cases[0] : undefined);
      if (!validCaseLinks(item) || item.version <= expected_version) return;
      if (validCase(item)) return item;
      const balance_minor = Number(item.links.reduce((sum, link) => {
        const cents = BigInt(Math.abs(link.amount_minor));
        return ['purchase', 'returned'].includes(link.role) ? sum + cents : sum - cents;
      }, 0n));
      if (isAmount(balance_minor)) return {...item, balance_minor, status: balance_minor ? 'open' : 'settled'};
    }

    async function load() {
      if (busy) return;
      const requestSession = session;
      busy = '正在读取往来…';
      readError = false;
      render();
      try {
        const {ok, data: result} = await financeRequest(route, requestSession);
        if (requestSession !== session) return;
        if (!ok || result?.status !== 'completed' || !Array.isArray(result.cases) ||
            !result.cases.every(validCase) || !Array.isArray(result.rows) ||
            !result.rows.every(row => text(row?.record_key) && hasVersion(row.version) && Array.isArray(row.roles) &&
              isAmount(row.amount_minor) && isAmount(row.available_minor))) throw new Error();
        data = {...result, suggestions: Array.isArray(result.suggestions) ? result.suggestions : []};
        for (const item of result.cases) {
          if (item.version >= confirmed.get(item.case_id)?.version) confirmed.delete(item.case_id);
        }
        if (!caseId && !draft && !pendingWrite) openSelectedCase();
        if (conflict) {
          draft = undefined;
          conflict = false;
          message = '已重新读取往来，请核对最新记录后编辑。';
        }
      } catch {
        if (requestSession !== session) return;
        readError = true;
      } finally {
        if (requestSession === session) {
          busy = '';
          render();
        }
      }
    }

    function addRow(row, suggestion) {
      if (!row || !row.available_minor || draft.links.some(link => link.record_key === row.record_key)) return;
      draft.links.push({
        record_key: row.record_key, expected_version: row.version,
        role: suggestion?.role || '', value: reimbursementAmountInput(suggestion?.amount_minor ?? row.available_minor),
        title: row.title, date: row.date
      });
    }

    function startDraft(item) {
      if (!canEdit() || draft) return;
      draft = {
        case_id: item?.case_id ?? crypto.randomUUID(), expected_version: item?.version ?? 0,
        counterparty: text(item?.counterparty), title: text(item?.title),
        links: (item?.links ?? []).map(link => ({
          ...link, original_role: link.role, expected_version: link.version, value: reimbursementAmountInput(link.amount_minor)
        }))
      };
      if (!item) for (const row of data.rows.filter(row => selected.has(row.record_key))) addRow(row);
      message = '';
      render();
    }

    function operation() {
      const {case_id, expected_version, counterparty, title, links} = draft;
      if (expected_version > 0 && activeCase()?.version !== expected_version) {
        return {error: '往来版本已改变，请取消编辑后重新打开详情。'};
      }
      if (!text(counterparty) || !text(title)) return {error: '请填写往来对象和事项名称。'};
      if (!links.length && !expected_version) return {error: '请至少加入一笔交易。'};
      const result = [];
      for (const link of links) {
        const {record_key, expected_version, role, related_purchase_key} = link;
        const row = data.rows.find(row => row.record_key === record_key);
        if (row && row.version !== expected_version) return {error: '交易版本已改变，请取消编辑后重新选择。'};
        if (!Object.hasOwn(reimbursementRoles, role)) return {error: '请逐笔选择交易用途。'};
        const amount_minor = reimbursementAmount(link.value);
        const original = link.amount_minor ?? 0;
        const available = row?.available_minor ?? 0;
        const capacity = Math.abs(available) + Math.abs(original);
        if (!isAmount(amount_minor) || Math.sign(amount_minor) !== Math.sign(original || available) ||
            amount_minor === 0 || Math.abs(amount_minor) > capacity) {
          return {error: '请填写在可关联金额内的非零金额，最多两位小数。'};
        }
        if (role === 'merchant_refund' && !links.some(purchase =>
          purchase.role === 'purchase' && purchase.record_key === related_purchase_key)) {
          return {error: '请为每笔商家退款选择同一事项的原商家付款。'};
        }
        result.push({record_key, expected_version, role, amount_minor,
          ...(role === 'merchant_refund' ? {related_purchase_key} : {})});
      }
      return {case_id, expected_version, counterparty: text(counterparty), title: text(title), links: result};
    }

    async function write(change) {
      if (busy || (change && !canEdit()) || (!change && !pendingWrite)) return;
      if (change) remember({request_id: crypto.randomUUID(), case_id: change.case_id, expected_version: change.expected_version});
      const {request_id, case_id, expected_version} = pendingWrite;
      const requestSession = session;
      busy = change ? '正在保存往来…' : '正在核对原请求…';
      message = '';
      render();
      let saved = false;
      try {
        const {ok, status: code, data: result} = await financeRequest(change ? route : route + '/resume',
          requestSession, change ? {request_id, operations: [change]} : {request_id});
        if (requestSession !== session) return;
        const matching = !result?.request_id || result.request_id === request_id;
        const item = ok && completeCase(result, request_id, case_id, expected_version);
        if (item) {
          confirmed.set(item.case_id, item);
          caseId = item.case_id;
          draft = undefined;
          selected.clear();
          remember(undefined);
          financeRefreshPending = true;
          message = '已确认保存往来。';
          saved = true;
        } else if (code === 409 && matching &&
            !['in_progress', 'running', 'unknown', 'busy', 'pending'].includes(result?.status)) {
          remember(undefined);
          conflict = true;
          message = '版本冲突或关联已变更。重新读取后会清除本次编辑草稿。';
        } else if (change && (result?.state === 'not_started' || result?.status === 'not_started')) {
          remember(undefined);
          message = '本次保存尚未开始，请稍后重试。';
        } else if (matching && (['in_progress', 'running'].includes(result?.status) ||
            result?.state === 'in_progress' || (code === 202 && !result?.status))) {
          const {completed, total} = result?.progress || {};
          const progress = Number.isSafeInteger(completed) && Number.isSafeInteger(total) &&
            completed >= 0 && total >= completed;
          message = progress ? '原请求处理中，已处理 ' + completed + ' / ' + total + '。' : '原请求处理中。';
        } else if (change && matching && [400, 422].includes(code) && result?.status === 'failed') {
          remember(undefined);
          message = '保存未通过。' + (text(result.message) || '请检查交易用途和金额。');
        } else {
          message = '结果待确认，请核对原请求。';
        }
      } catch {
        if (requestSession === session) message = '结果待确认，请核对原请求。';
      } finally {
        if (requestSession === session) {
          busy = '';
          if (saved) load();
          else render();
        }
      }
    }

    function showSummary(cases) {
      if (!data) return;
      const summary = confirmed.size ? {
        receivable_minor: cases.reduce((sum, item) => sum + Math.max(0, item.balance_minor), 0),
        payable_minor: cases.reduce((sum, item) => sum + Math.max(0, -item.balance_minor), 0),
        open_count: cases.filter(item => item.status === 'open').length
      } : data.summary || {};
      const grid = el('div', '', 'metric-grid');
      const payable = isAmount(summary.payable_minor) ? Math.abs(summary.payable_minor) : undefined;
      grid.append(metric('待收', summary.receivable_minor,
        Number.isSafeInteger(summary.open_count) ? number.format(summary.open_count) + ' 件未结' : ''),
        metric('待付', payable, ''));
      area.append(grid);
    }

    function showCases(cases) {
      const create = button('新建往来', () => startDraft(), 'button primary');
      create.disabled = !canEdit() || Boolean(draft);
      const list = panel('往来事项', create);
      const rows = el('ul', '', 'row-list');
      const relevance = item => matchesSelection(item) ? 2 : Number(Boolean(suggestedFor(item)));
      const sorted = [...cases].sort((a, b) => relevance(b) - relevance(a));
      for (const item of sorted) {
        const row = entry(caseName(item), parts(text(item.counterparty), item.status === 'settled' ? '已结清' : '未结',
          matchesSelection(item) ? '含所选交易' : suggestedFor(item) ? '有配对建议' : ''),
          balance(item), item.balance_minor < 0 ? 'expense' : 'positive');
        const view = button('查看往来详情', () => {
          if (view.disabled) return;
          caseId = item.case_id;
          render();
          focusDetails();
        });
        view.setAttribute('aria-label', '查看往来详情：' + caseName(item));
        view.disabled = Boolean(draft);
        row.append(view);
        rows.append(row);
      }
      list.append(cases.length ? rows : el('p', '暂无往来事项。', 'muted'));
      area.append(list);
    }

    function showDetails(item) {
      const edit = button('编辑往来', () => startDraft(item));
      edit.disabled = !canEdit() || Boolean(draft);
      const detail = panel(caseName(item), edit);
      detail.children[0].children[0].id = 'reimbursement-detail';
      detail.children[0].children[0].tabIndex = -1;
      detail.append(el('p', parts(text(item.counterparty), balance(item)), 'muted'));
      const links = el('ul', '', 'row-list');
      for (const link of item.links) {
        const purchase = item.links.find(row => row.record_key === link.related_purchase_key);
        links.append(entry(text(link.title) || '关联交易', parts(classificationDate(link.date),
          reimbursementRoles[link.role], purchase && '原付款 ' + (text(purchase.title) || '关联交易')), amount(link.amount_minor)));
      }
      detail.append(el('h3', '已关联交易'), links);
      if (!item.links.length) detail.append(el('p', '暂无关联交易。', 'muted'));
      const suggestions = (data?.suggestions || []).filter(s => s?.case_id === caseId &&
        Object.hasOwn(reimbursementRoles, s.role) && isAmount(s.amount_minor) && s.amount_minor !== 0 &&
        !item.links.some(link => link.record_key === s.record_key));
      if (suggestions.length) {
        const proposed = el('ul', '', 'row-list');
        detail.append(el('h3', '建议配对'), proposed);
        for (const suggestion of suggestions) {
          const row = data.rows.find(row => row.record_key === suggestion.record_key);
          if (!row) continue;
          const proposal = entry(text(row.title) || '交易', parts(classificationDate(row.date),
            reimbursementRoles[suggestion.role]), amount(suggestion.amount_minor));
          if (draft?.case_id === item.case_id && row.available_minor && row.roles.includes(suggestion.role) &&
              !draft.links.some(link => link.record_key === row.record_key)) {
            const adopt = button('采用配对建议', () => {
              if (adopt.disabled) return;
              addRow(row, suggestion);
              render();
            });
            adopt.disabled = !canEdit();
            proposal.append(adopt);
          }
          proposed.append(proposal);
        }
      }
      area.append(detail);
    }

    function focusDetails() {
      $('reimbursement-detail')?.focus?.();
    }

    function showCandidates() {
      if (!data) return;
      const panelBody = panel('选择交易');
      const list = el('ul', '', 'row-list reimbursement-candidates');
      const count = el('p', '', 'muted');
      count.setAttribute('role', 'status');
      const input = el('input');
      input.type = 'search';
      input.setAttribute('aria-label', '搜索可关联交易');
      input.placeholder = '搜索交易名称或日期';
      input.value = search;
      const add = button('将勾选交易加入此事项', () => {
        if (add.disabled) return;
        for (const row of candidates.filter(row => selected.has(row.record_key))) addRow(row);
        render();
      });
      const candidates = data.rows.filter(row => row.available_minor &&
        row.roles.some(role => Object.hasOwn(reimbursementRoles, role)));
      const eligibleKeys = new Set(candidates.map(row => row.record_key));
      const linkedKeys = new Set(currentCases().flatMap(item => item.links.map(link => link.record_key)));
      const more = button('显示更多交易', () => { limit += 30; draw(); });
      function updateSelection() {
        const picked = candidates.filter(row => selected.has(row.record_key));
        const unavailable = [...selected].filter(key => !eligibleKeys.has(key) && !linkedKeys.has(key)).length;
        const linked = selected.size - picked.length - unavailable;
        count.textContent = parts('已勾选 ' + selected.size + ' 笔',
          linked ? linked + ' 笔可在已关联事项中查看' : '',
          unavailable ? unavailable + ' 笔当前不可关联' : '');
        add.disabled = !canEdit() || !draft || !picked.some(row =>
          !draft.links.some(link => link.record_key === row.record_key));
      }
      function draw() {
        const matches = candidates.filter(row => [row.title, row.date].some(value =>
          text(value).toLowerCase().includes(search.trim().toLowerCase())));
        matches.sort((a, b) => Number(selected.has(b.record_key)) - Number(selected.has(a.record_key)));
        list.replaceChildren(...matches.slice(0, limit).map(row => {
          const wrapper = el('li', '', 'entry');
          const control = el('label', '', 'classification-check');
          const check = el('input');
          check.type = 'checkbox';
          check.checked = selected.has(row.record_key);
          check.disabled = !canEdit();
          check.addEventListener('change', () => {
            if (check.checked) selected.add(row.record_key);
            else selected.delete(row.record_key);
            updateSelection();
          });
          const details = el('span', '', 'classification-batch-info');
          details.append(el('strong', text(row.title) || '交易'), el('span',
            parts(classificationDate(row.date), kinds[row.kind], '可关联 ' + amount(row.available_minor)), 'muted'));
          control.append(check, details);
          wrapper.append(control, el('span', amount(row.amount_minor), 'money'));
          return wrapper;
        }));
        if (!matches.length) list.append(el('li', '暂无符合条件的可关联交易。', 'muted'));
        more.hidden = matches.length <= limit;
        updateSelection();
      }
      input.addEventListener('input', () => { search = input.value; limit = 30; draw(); });
      panelBody.append(input, count);
      if (draft) panelBody.append(add);
      panelBody.append(list, more);
      area.append(panelBody);
      draw();
    }

    function showEditor() {
      const editor = panel(draft.expected_version ? '编辑往来' : '新建往来');
      const fields = el('fieldset', '', 'reimbursement-fields');
      fields.disabled = !canEdit();
      fields.append(el('legend', '往来对象与关联交易', 'muted'));
      const notices = el('p', '', 'muted');
      const actions = el('div', '', 'classification-actions');
      const save = button('保存往来', () => {
        if (!save.disabled) write(operation());
      }, 'button primary');
      const cancel = button('取消编辑', () => {
        if (cancel.disabled) return;
        draft = undefined;
        render();
      });
      cancel.disabled = Boolean(busy || pendingWrite);
      actions.append(save, cancel);
      function validate() {
        const change = operation();
        save.disabled = !canEdit() || Boolean(change.error);
        notices.textContent = change.error || '';
      }
      function field(parent, label, value, change, decimal = false) {
        const control = el('label', label);
        const input = el('input');
        input.type = 'text';
        if (decimal) input.inputMode = 'decimal';
        input.value = value;
        input.addEventListener('input', () => { change(input.value); validate(); });
        control.append(input);
        parent.append(control);
      }
      const identity = el('div', '', 'reimbursement-controls');
      field(identity, '往来对象', draft.counterparty, value => { draft.counterparty = value; });
      field(identity, '事项名称', draft.title, value => { draft.title = value; });
      fields.append(identity);
      const refunds = [];
      for (const link of draft.links) {
        const row = data.rows.find(row => row.record_key === link.record_key);
        const card = el('div', '', 'reimbursement-link');
        card.append(el('h3', text(link.title) || '交易'),
          el('p', parts(classificationDate(link.date), row && '可新增关联 ' + amount(row.available_minor)), 'muted'));
        const controls = el('div', '', 'reimbursement-controls');
        const roles = new Set([...(row?.roles ?? []), ...(link.original_role ? [link.original_role] : [])]);
        const role = selectControl(controls, '交易用途', [['', '选择用途'],
          ...Object.entries(reimbursementRoles).filter(([key]) => roles.has(key))]);
        role.value = link.role;
        field(controls, '关联金额（元）', link.value, value => { link.value = value; }, true);
        role.addEventListener('change', () => { link.role = role.value; updateRefunds(); validate(); });
        if (roles.has('merchant_refund')) {
          const purchase = selectControl(controls, '原商家付款', []);
          refunds.push({link, purchase, label: controls.children[controls.children.length - 1]});
          purchase.addEventListener('change', () => { link.related_purchase_key = purchase.value; validate(); });
        }
        card.append(controls, button('移除关联', () => {
          if (!canEdit()) return;
          draft.links = draft.links.filter(item => item !== link);
          render();
        }));
        fields.append(card);
      }
      function updateRefunds() {
        const purchases = draft.links.filter(link => link.role === 'purchase')
          .map(link => [link.record_key, parts(text(link.title) || '交易', classificationDate(link.date), link.value + ' 元')]);
        for (const {link, purchase, label} of refunds) {
          label.hidden = link.role !== 'merchant_refund';
          setOptions(purchase, [['', '选择原付款'], ...purchases]);
          purchase.value = purchases.some(([key]) => key === link.related_purchase_key) ? link.related_purchase_key : '';
        }
      }
      editor.append(fields, notices, actions);
      area.append(editor);
      updateRefunds();
      validate();
    }

    function render() {
      if(reviewing){
        status.hidden=true;
        const controls=el('div','','classification-actions');
        controls.append(button('返回往来',()=>{reviewing=false;render();}));
        area.replaceChildren(controls,review.box);
        review.render();
        return;
      }
      const cases = currentCases();
      const retry = readError || conflict || confirmed.size;
      status.textContent = parts(busy, message,
        readError ? '暂时无法读取往来，请重试。' : '',
        !busy && !readError && confirmed.size ? '列表正在同步，已保存的事项仍可查看。' : '',
        pendingWrite ? (busy || message ? '' : '结果待确认，请核对原请求。') : '',
        pendingWrite ? '请求编号 ' + pendingWrite.request_id : '');
      status.hidden = !status.textContent;
      status.className = 'notice reimbursement-status' + (readError || conflict ? ' warning' : '');
      if (section === route) $('refresh').disabled = Boolean(busy);
      box.setAttribute('aria-busy', String(Boolean(busy)));
      const controls = el('div', '', 'classification-actions');
      controls.append(link(back === 'transactions' ? '返回账单' : '返回总览', '#' + back));
      controls.append(button('待审核',()=>{reviewing=true;render();review.load();}));
      if (retry) {
        const reload = button('重新读取往来', load);
        reload.disabled = Boolean(busy);
        controls.append(reload);
      }
      if (pendingWrite) {
        const resume = button('核对原请求', () => write());
        resume.disabled = Boolean(busy);
        controls.append(resume);
      }
      area.replaceChildren(controls);
      showSummary(cases);
      if (data || cases.length) showCases(cases);
      const item = activeCase();
      if (item) showDetails(item);
      if (draft && data) showEditor();
      showCandidates();
    }

    function openSelectedCase() {
      const cases = currentCases();
      const linked = cases.filter(matchesSelection);
      const matches = linked.length ? linked : cases.filter(suggestedFor);
      caseId = matches.length === 1 ? matches[0].case_id : undefined;
    }

    return {
      box,
      enter(from, keys) {
        back = from === 'transactions' ? from : 'overview';
        if (keys.length) {
          selected.clear();
          for (const key of keys) selected.add(key);
          search = '';
          limit = 30;
          if (!draft && !pendingWrite) openSelectedCase();
        }
      },
      show(force) {
        if(reviewing){render();if(force)review.load();}
        else if (force || (!data && !readError)) load();
        else render();
      }
    };
  }

  function createReimbursementReviews(reloadBalances) {
    const endpoint='reimbursements/reviews';
    const storage='finance.reimbursements.review-request';
    const box=panel('待审核');
    const body=el('div','','stack reimbursement-review');
    box.append(body);
    const selected=new Set();
    let data,loading=false,message='',pending,editId;
    try{pending=window.sessionStorage?.getItem(storage)||null;}catch{}
    function remember(id){
      pending=id;
      try{
        if(id)window.sessionStorage?.setItem(storage,id);
        else window.sessionStorage?.removeItem(storage);
      }catch{}
    }
    async function load(cursor) {
      if(loading)return;
      const activeSession=session;
      loading=true;
      render();
      try{
        const result=await financeRequest(endpoint+(cursor?'?cursor='+encodeURIComponent(cursor):''),activeSession);
        if(activeSession!==session)return;
        if(!result.ok||result.data?.status!=='completed'||!Array.isArray(result.data.items))throw Error();
        data=result.data;
        selected.clear();
      }catch{if(activeSession===session)message='暂时无法读取待审核交易。';}
      finally{if(activeSession===session){loading=false;render();}}
    }
    const fields=item=>({id:item.id,expected_version:item.version});
    const rows=item=>(item.transactions||[]).map(tx=>tx.record_key);
    function actionsFor(selection) {
      const occupied=new Set(),caseIds=new Set();
      return selection.every(item=>{
        if(item.processing_request_id||!item.operations?.length)return false;
        const keys=rows(item);
        const ids=item.operations.map(op=>op.case_id).filter(Boolean);
        if(keys.some(k=>occupied.has(k))||ids.some(id=>caseIds.has(id)))return false;
        for(const k of keys)occupied.add(k);
        for(const id of ids)caseIds.add(id);
        return true;
      });
    }
    async function submit(action,items) {
      if(loading||pending&&action!=='resume')return;
      const requestSession=session;
      const id=action==='resume'?pending:crypto.randomUUID();
      remember(id);
      loading=true;message='';render();
      let reload=false;
      try{
        const response=await financeRequest(endpoint,requestSession,{request_id:id,action,...(items?{items}:{})});
        if(requestSession!==session)return;
        const result=response.data;
        if(result?.status==='completed'){
          remember(null);editId=undefined;reload=true;
          message=action==='dismiss'?'已排除所选候选。':'审核处理完成。';
          reloadBalances();
        }else if(['failed','aborted'].includes(result?.status)&&
          !['reimbursement_review_unavailable','reimbursement_request_failed'].includes(result?.code)){
          remember(null);reload=true;
          message=text(result.message)||'请核对最新流水后再审核。';
        }else message='结果待确认，请按原请求核对。';
      }catch{if(requestSession===session)message='结果待确认，请按原请求核对。';}
      finally{
        if(requestSession===session){
          loading=false;
          if(reload)await load();
          else render();
        }
      }
    }
    function editor(item) {
      const form=el('div','','stack reimbursement-review-edit');
      const operation=item.operations?.[0];
      if(!operation&&!(item.transactions||[]).some(tx=>tx.roles?.length))return form;
      const label=el('label','往来对象');
      const who=el('input');
      who.value=text(operation?.counterparty)||text(item.transactions?.find(t=>t.kind==='transfer_in'||t.kind==='income')?.counterparty);
      who.maxLength=120;
      // Editing an existing case leaves its identity and confirmed links intact.
      who.disabled=Boolean(operation?.case_id);
      label.append(who);
      form.append(label);
      const controls=el('div','','reimbursement-controls');
      const editable=[];
      const prior=(operation?.links||[]).filter(l=>!rows(item).includes(l.record_key));
      for(const tx of item.transactions||[]){
        const proposed=operation?.links?.find(l=>l.record_key===tx.record_key);
        const retained=operation?.case_id&&proposed&&item.existing_link_keys?.includes(tx.record_key);
        if(retained){prior.push(proposed);continue;}
        if(!tx.roles?.length)continue;
        const role=el('select');
        const allow=tx.roles.filter(r=>r!=='merchant_refund'||proposed?.related_purchase_key);
        for(const [value,name] of [['','不关联这笔'],...allow.map(r=>[r,reimbursementRoles[r]])]){
          const opt=el('option',name);opt.value=value;role.append(opt);
        }
        role.value=proposed?.role||'';
        const value=el('input');value.inputMode='decimal';
        value.value=reimbursementAmountInput(proposed?.amount_minor??tx.available_minor);
        const block=el('div','','reimbursement-link');
        const key=el('label',text(tx.title)||'交易用途');key.append(role);
        const part=el('label','分配金额（元）');part.append(value);
        block.append(key,part);controls.append(block);
        editable.push({tx,proposed,role,value});
      }
      const warning=el('p','','muted');
      warning.setAttribute('role','status');
      const save=button('保存这组关联',()=>{
        if(!who.value.trim()){warning.textContent='请填写往来对象。';return;}
        const links=[...prior];
        for(const {tx,proposed,role,value} of editable){
          if(!role.value)continue;
          const minor=reimbursementAmount(value.value);
          if(!minor||minor>tx.available_minor){warning.textContent='请输入有效的分配金额，并核对原流水可用余额。';return;}
          links.push({record_key:tx.record_key,expected_version:tx.version,role:role.value,amount_minor:minor,
            ...(role.value==='merchant_refund'?{related_purchase_key:proposed.related_purchase_key}:{})});
        }
        if(links.length===prior.length){warning.textContent='请至少选择一笔新的关联交易。';return;}
        void submit('confirm',[{...fields(item),operations:[{...(operation?.case_id?{case_id:operation.case_id}:{}),
          expected_version:operation?.expected_version??0,counterparty:who.value.trim(),
          title:operation?.title||'代买与报销',links}]}]);
      });
      save.disabled=loading||Boolean(pending);
      form.append(controls,warning,save);
      return form;
    }
    function render(){
      const actions=el('div','','classification-actions');
      if(pending){
        const recover=button('核对原审核请求',()=>submit('resume'));
        recover.disabled=loading;actions.append(recover);
      }
      const info=el('p',parts(loading?'正在处理…':'',message,
        data?'待审核 '+data.total+' 组':'',pending?'请求编号 '+pending:''),'muted');
      info.setAttribute('role','status');
      const selection=()=>(data?.items||[]).filter(item=>selected.has(item.id));
      const current=selection();
      const confirm=button('确认所选关联',()=>submit('confirm',selection().map(fields)));
      confirm.disabled=loading||Boolean(pending)||!current.length||!actionsFor(current);
      const dismiss=button('排除所选',()=>submit('dismiss',selection().map(fields)));
      dismiss.disabled=loading||Boolean(pending)||!current.length||current.length>15;
      const refresh=button('刷新',()=>load());refresh.disabled=loading;
      if(data?.items.length)actions.append(confirm,dismiss);
      actions.append(refresh);
      body.replaceChildren(info,actions);
      if(data?.history?.status==='in_progress'){
        const h=data.history;
        body.append(el('p',parts('正在扫描历史流水',text(h.next_month),'已扫 '+h.scanned_months+' 个月'),'muted'));
      }
      if(data&&!data.items.length)body.append(el('p','暂无待审核交易。','muted'));
      for(const item of data?.items||[]){
        const card=el('section','','stack reimbursement-link');
        const toggle=el('input');toggle.type='checkbox';toggle.checked=selected.has(item.id);
        toggle.disabled=loading||Boolean(pending||item.processing_request_id);
        const caption=el('label');
        caption.append(toggle,el('strong',item.operations?.[0]?.counterparty||'疑似代买或报销'));
        toggle.addEventListener('change',()=>{
          if(toggle.checked)selected.add(item.id);else selected.delete(item.id);
          confirm.disabled=!selected.size||selected.size>15||!actionsFor(data.items.filter(row=>selected.has(row.id)));
          dismiss.disabled=!selected.size||selected.size>15;
        });
        card.append(caption,el('p',parts(item.reason,isAmount(item.difference_minor)?
          '按建议结算后差额 '+amount(item.difference_minor):''),'muted'));
        if(text(item.ai_reason))card.append(el('p','AI 建议 · '+item.ai_reason,'muted'));
        const list=el('ul','','row-list');
        for(const tx of item.transactions||[]){
          const proposed=item.operations?.flatMap(op=>op.links).find(l=>l.record_key===tx.record_key);
          const e=entry(text(tx.title)||text(tx.description)||'交易',parts(classificationDate(tx.date),
            text(tx.counterparty)||text(tx.merchant),text(tx.description),
            proposed?reimbursementRoles[proposed.role]+' '+amount(proposed.amount_minor):'',
            tx.source?.location?.row?'原件第 '+tx.source.location.row+' 行':''),amount(tx.amount_minor));
          if(tx.source?.record_url)addSource(e,tx.source.record_url,'verified');
          list.append(e);
        }
        card.append(list);
        const options=el('div','','classification-actions');
        const single=button('确认关联',()=>submit('confirm',[fields(item)]));
        single.disabled=loading||Boolean(pending)||!actionsFor([item]);
        const edit=button(editId===item.id?'收起编辑':'调整后确认',()=>{editId=editId===item.id?undefined:item.id;render();});
        edit.disabled=loading||Boolean(pending||item.processing_request_id)||!item.transactions?.some(tx=>tx.roles?.length);
        options.append(single,edit);
        const no=button('排除此建议',()=>submit('dismiss',[fields(item)]));
        no.disabled=loading||Boolean(pending||item.processing_request_id);options.append(no);
        if(item.processing_request_id&&!pending){
          options.append(button('核对处理中请求',()=>{remember(item.processing_request_id);void submit('resume');}));
        }
        card.append(options);
        if(editId===item.id)card.append(editor(item));
        body.append(card);
      }
      if(data?.cursor){const next=button('下一页',()=>load(data.cursor));next.disabled=loading;body.append(next);}
    }
    return {box,load,render};
  }

  function transactions(root, d) {
    classificationPanel ??= createClassificationPanel();
    root.append(classificationPanel);
    const s = d.summary || {};
    const metrics = el('div', '', 'metric-grid');
    metrics.append(metric('当月净支出', s.net_minor, spendingDescription(s), true),
      metric('当月收入', s.income_minor, isAmount(s.income_minor) ? '已确认收入小计' : '暂无已确认收入记录'));
    root.append(metrics);
    appendNotes(root, [s.coverage_text, ...(d.notes || [])]);
    root.append(chart(d.categories || [], false));
    const box = panel('账单明细和期间汇总');
    const filter = trendBillFilter?.month === d.month ? trendBillFilter : undefined;
    if (filter || d.transactions?.length) appendFilteredRows(box, d.transactions || [], filter);
    else box.append(el('p', '这个月暂无账单记录。', 'muted'));
    root.append(box);
    if (filter?.moveFocus) {
      filter.moveFocus = false;
      const heading = box.children[0].children[0];
      heading.tabIndex = -1;
      return heading;
    }
  }

  function simpleList(box, rows, makeRow, empty) {
    if (!rows.length) {
      box.append(el('p', empty, 'muted'));
      return;
    }
    const list = el('ul', '', 'row-list');
    list.append(...rows.map(makeRow));
    box.append(list);
  }

  function assets(root, d) {
    const s = d.summary || {};
    const a = Number.isInteger(s.asset_known) && s.accounts_total > 0;
    root.append(metric('本人金融资产' + (a && s.asset_known < s.accounts_total ? '小计' : ''),
      s.self_asset_minor, a ? '已确认份额 ' + s.asset_known + ' / ' + s.accounts_total + ' 个账户' : '按已登记资金账户统计', true));
    appendNotes(root, d.notes || []);
    const box = panel('资金账户');
    simpleList(box, d.assets || [], row => {
      const e = entry(row.name, parts(row.scope, row.date ? '余额日 ' + row.date : '余额日待补'),
        amount(row.self_minor));
      const d = el('details');
      d.append(el('summary', '余额、份额和来源'),
        detailsPair([['账户余额', amount(row.balance_minor)], ['本人应占', amount(row.self_minor)], ['余额口径', row.coverage]]));
      addSource(d, row.proof_url, row.proof_state);
      e.append(d);
      return e;
    }, '暂无已登记的账户余额。');
    root.append(box);
  }

  function items(root, d) {
    appendNotes(root, d.notes || []);
    const box = panel('已建档物品');
    root.append(box);
    const rows = d.items || [];
    if (!rows.length) {
      box.append(el('p', '暂无已建档物品。', 'muted'));
      return;
    }
    const tagged = rows.map(row => {
      const category = text(row.category);
      const label = text(row.category_label) || text(row.label);
      const levels = (label || category).split(/\s*[→>／/]\s*/, 2);
      const [primary, secondary] = levels.length > 1 ? levels : [category || label, category && category !== label ? label : ''];
      return {row, primary: primary || category, secondary};
    });
    const choices = values => [...new Set(values.filter(Boolean))]
      .sort((a, b) => a.localeCompare(b, 'zh-CN')).map(value => [value, value]);
    const controls = el('div', '', 'controls item-filters');
    const primary = selectControl(controls, '一级标签', [['', '全部一级标签'], ...choices(tagged.map(x => x.primary))]);
    const secondary = selectControl(controls, '二级标签', []);
    const count = el('p', '', 'muted');
    count.setAttribute('role', 'status');
    const list = el('div');
    box.append(controls, count, list);

    function renderItem({row, primary, secondary}) {
      const daily = isAmount(row.daily_minor);
      const unit = isAmount(row.unit_minor);
      const e = entry(row.name, parts(row.state, row.warranty !== '未提供' ? row.warranty : ''),
        daily ? amount(row.daily_minor) + ' / 天' : unit ? amount(row.unit_minor) + ' / 次' : '');
      if (primary || secondary) e.children[0].append(el('p', [primary, secondary].filter(Boolean).join(' / '), 'badge'));
      const details = el('details');
      details.append(el('summary', '购入与使用明细'), detailsPair([
        ['购入成本', amount(row.price_minor)], ['净成本', amount(row.net_minor)],
        ['日均成本', amount(row.daily_minor)], ['实际次均', amount(row.unit_minor)],
        ['已记录使用', Number.isInteger(row.uses) ? number.format(row.uses) + ' 次' : '待补'],
        ['成本依据', row.method]
      ]));
      addSource(details, row.href);
      e.append(details);
      return e;
    }
    function updateResults() {
      const filtered = tagged.filter(x => (!primary.value || primary.value === x.primary) &&
        (!secondary.value || secondary.value === x.secondary));
      count.textContent = number.format(filtered.length) + ' 件物品';
      list.replaceChildren();
      simpleList(list, filtered, renderItem, '没有符合标签条件的物品。');
    }
    function updateSecondary() {
      const values = choices(tagged.filter(x => !primary.value || x.primary === primary.value).map(x => x.secondary));
      setOptions(secondary, [['', '全部二级标签'], ...values]);
      secondary.disabled = !values.length;
      updateResults();
    }
    primary.addEventListener('change', updateSecondary);
    secondary.addEventListener('change', updateResults);
    updateSecondary();
  }

  function plans(root, d) {
    appendNotes(root, d.notes || []);
    for (const [key, title, empty] of [
      ['goal', '消费目标', '暂无消费目标。'],
      ['decision', '冷静清单', '暂无待决定或已登记的购买计划。'],
      ['report', '消费复盘', '暂无已保存的消费复盘。']
    ]) {
      const box = panel(title);
      simpleList(box, (d.plans || []).filter(p => p.type === key), row => {
        const period = row.date && row.until && row.date !== row.until ? row.date + ' 至 ' + row.until : row.until || row.date;
        const e = entry(row.name, parts(row.status, period));
        const url = safeSource(row.href);
        if (row.detail || url) {
          const detail = el('details');
          detail.append(el('summary', '查看详情'));
          if (row.detail) detail.append(el('p', row.detail, 'muted'));
          addSource(detail, url);
          e.append(detail);
        }
        return e;
      }, empty);
      root.append(box);
    }
  }

  const renderers = {overview, transactions, assets, items, plans};
  const freshness = el('span', '', 'workbench-status');
  freshness.setAttribute('role', 'status');
  $('as-of').after(freshness);

  function isMonthly() {
    return section === 'overview' || section === 'transactions';
  }

  function activeResource() {
    const group = isMonthly() || section === 'assets' ? 'finance' : section;
    const requestedMonth = group === 'finance' ? month : '';
    const requestKey = group === 'finance' ? 'finance:' + requestedMonth : group;
    return {group, requestedMonth, requestKey, cacheKey: section === 'assets' ? currentFinance : requestKey};
  }

  function groupState(group, entry) {
    if (entry && state?.checkedAt > entry.receivedAt) return state.groups[group];
  }

  function outdated(data, group) {
    return data.stale || group?.stale || (group?.generation !== undefined && group.generation !== data.generation);
  }

  function refreshFailed(data) {
    return data.refresh_error || ['unavailable', 'setup_required'].includes(data.refresh_status);
  }

  function updateToolbar(view, data, group, busy, error) {
    const latestFinance = cache.get(currentFinance)?.data;
    const available = latestFinance?.months ?? latestFinance?.views.overview?.months ??
      latestFinance?.views.transactions?.months;
    const selector = $('month');
    const extraMonth = isMonthly() && latestFinance && month && !available?.includes(month) ? month : '';
    $('month-wrapper').hidden = !isMonthly() || !(available?.length || extraMonth);
    if (listedMonths !== available || listedExtraMonth !== extraMonth) {
      listedMonths = available;
      listedExtraMonth = extraMonth;
      const options = extraMonth ? [...(available || []), extraMonth].sort().reverse() : available || [];
      selector.replaceChildren(...options.map(key => {
        const option = el('option', key);
        option.value = key;
        return option;
      }));
    }
    selector.value = month;
    const asOf = view?.as_of ?? data?.as_of;
    $('as-of').textContent = asOf ? '资料截至 ' + asOf : '';
    const ledger = safeSource(view?.base_url ?? data?.base_url ?? latestFinance?.base_url);
    $('ledger').hidden = !ledger;
    if (ledger) $('ledger').href = ledger;
    else $('ledger').removeAttribute('href');

    const failed = data && (error || refreshFailed(data));
    const stale = data && (outdated(data, group) || failed);
    const refreshed = data?.refreshed_at;
    const date = refreshed ? new Date(refreshed) : null;
    const message = parts(
      date && Number.isFinite(date.getTime()) ? '更新于 ' + updatedTime.format(date) : '',
      stale ? '当前为旧数据' : '',
      data && (busy || group?.refreshing) ? '刷新中…' : '',
      failed ? '刷新失败' : '',
      data && !failed && stateFailed ? '检查更新失败' : ''
    );
    freshness.hidden = !message;
    freshness.className = stale || stateFailed ? 'workbench-status warning' : 'workbench-status';
    if (freshness.textContent !== message) freshness.textContent = message;
  }

  function renderActive() {
    if (section === 'reimbursements') {
      updateToolbar();
      if (authMessage) $('refresh').disabled = false;
      content.setAttribute('aria-busy', 'false');
      if (!authMessage) reimbursementPanel ??= createReimbursementPanel();
      const value = authMessage || reimbursementPanel.box;
      if (rendered?.section !== section || rendered.value !== value) {
        rendered = {section, value};
        content.replaceChildren(authMessage ? notice(authMessage) : value);
      }
      return;
    }
    const resource = activeResource();
    const entry = cache.get(resource.cacheKey);
    const data = entry?.data;
    const view = resource.group === 'finance' ? data?.views[section] : data;
    const error = errors.get(resource.requestKey);
    const busy = pending.has(resource.requestKey);
    updateToolbar(view, data, groupState(resource.group, entry), busy, error);
    $('refresh').disabled = busy;
    content.setAttribute('aria-busy', busy && !view ? 'true' : 'false');

    const value = view || authMessage || error || loading;
    if (rendered?.section === section && rendered.value === value) return;
    rendered = {section, value};
    if (view) {
      const root = el('div', '', 'stack');
      const focusTarget = renderers[section](root, view);
      content.replaceChildren(root);
      focusTarget?.focus();
    } else {
      content.replaceChildren(notice(value));
    }
  }

  function notice(message) {
    const state = el('p', message, 'notice');
    state.setAttribute('role', 'status');
    return state;
  }

  function clearSession(message) {
    session++;
    authMessage = message;
    cache.clear();
    pending.clear();
    errors.clear();
    state = undefined;
    stateFailed = false;
    classificationPanel = undefined;
    reimbursementPanel = undefined;
    financeRefreshPending = false;
    trendMonth = undefined;
    trendBillFilter = undefined;
    month = '';
    renderActive();
  }

  function expiredSession(status) {
    if (status === 401) clearSession('请登录 ChatGPT 后刷新此页面。');
    else if (status === 403) clearSession('当前账户无法查看这份私人台账。');
    else return false;
    return true;
  }

  async function readWorkbench(query, requestSession, retries = 3) {
    try {
      const r = await fetch('/api/workbench?' + query, {cache: 'no-store'});
      if (requestSession !== session || expiredSession(r.status)) return {};
      const data = await r.json();
      if (requestSession !== session) return {};
      if (r.status === 202 && data?.status === 'refreshing' && retries > 0) {
        const next = new URLSearchParams(query);
        next.delete('refresh');
        await new Promise(resolve => setTimeout(resolve, 800));
        if (requestSession === session) return readWorkbench(next, requestSession, retries - 1);
        return {};
      }
      if (query.get('section') === 'state' && data?.status === 'setup_required') {
        clearSession(data.message || '飞书授权需重新核验，请处理后刷新。');
        return {};
      }
      if (r.ok && data?.status === 'completed') return {data};
      return {error: data?.message || unavailable};
    } catch {
      return {error: unavailable};
    }
  }

  function storeCurrentFinance(entry) {
    const current = cache.get(currentFinance);
    const storedGeneration = current?.data.generation;
    const generation = entry.data.generation;
    // Monthly requests can finish in either order and carry different snapshots.
    const newerGeneration = Number.isSafeInteger(generation) && Number.isSafeInteger(storedGeneration) &&
      generation !== storedGeneration;
    if (newerGeneration ? generation > storedGeneration : !current || entry.startedAt > current.startedAt) {
      cache.set(currentFinance, entry);
    }
  }

  function requestData({group, requestedMonth, requestKey}, force) {
    if (pending.has(requestKey)) {
      renderActive();
      return pending.get(requestKey);
    }
    const requestSession = session;
    const startedAt = ++sequence;
    const query = new URLSearchParams({section: group});
    if (requestedMonth) query.set('month', requestedMonth);
    if (force) query.set('refresh', '1');
    const request = readWorkbench(query, requestSession).then(({data, error}) => {
      if (requestSession !== session) return;
      pending.delete(requestKey);
      if (!data || (group === 'finance' && !data.views)) {
        errors.set(requestKey, error || unavailable);
      } else {
        if (refreshFailed(data)) errors.set(requestKey, unavailable);
        else errors.delete(requestKey);
        const entry = {data, startedAt, receivedAt: sequence};
        if (group === 'finance') {
          const resolvedMonth = data.month ?? requestedMonth;
          cache.set('finance:' + resolvedMonth, entry);
          storeCurrentFinance(entry);
          if (!month) month = resolvedMonth;
        } else {
          cache.set(requestKey, entry);
        }
      }
      renderActive();
    });
    pending.set(requestKey, request);
    renderActive();
    return request;
  }

  function showPage({loadMissing = false, force = false} = {}) {
    if (section === 'reimbursements') {
      renderActive();
      if (!authMessage) reimbursementPanel.show(force);
      return;
    }
    const resource = activeResource();
    const entry = cache.get(resource.cacheKey);
    const group = groupState(resource.group, entry);
    const afterReimbursement = financeRefreshPending && resource.group === 'finance';
    if (afterReimbursement) financeRefreshPending = false;
    if (!authMessage && (force || afterReimbursement || (!entry && loadMissing) ||
      (group && !group.refreshing && outdated(entry.data, group)))) {
      return requestData(resource, force);
    }
    renderActive();
  }

  function checkState() {
    if (document.visibilityState !== 'visible' || authMessage || section === 'reimbursements') return;
    if (pending.has('state')) return pending.get('state');
    const requestSession = session;
    const checkedAt = ++sequence;
    const request = readWorkbench(new URLSearchParams({section: 'state'}), requestSession).then(({data}) => {
      if (requestSession !== session) return;
      pending.delete('state');
      stateFailed = !data?.groups;
      if (!stateFailed) {
        state = {checkedAt, groups: data.groups};
        for (const [key, entry] of cache) {
          const group = key === currentFinance || key.startsWith('finance:') ? 'finance' : key;
          if (data.groups[group]?.snapshot_generation === null && entry.receivedAt <= checkedAt) cache.delete(key);
        }
        if (document.visibilityState === 'visible') {
          const resource = activeResource();
          return showPage({loadMissing: Boolean(!data.groups[resource.group]?.refreshing && !cache.has(resource.cacheKey))});
        }
      }
      renderActive();
    });
    pending.set('state', request);
    return request;
  }

  function navigate() {
    const next = currentSection();
    if (section === 'overview' && next === 'transactions' && trendMonth) month = trendBillFilter?.month ?? trendMonth;
    if (next !== 'transactions') trendBillFilter = undefined;
    section = next;
    const [heading, subtitle] = sections[section];
    $('heading').textContent = heading;
    $('subtitle').textContent = subtitle;
    document.title = heading + ' · 财务中心';
    for (const tab of document.querySelectorAll('nav [data-section]')) {
      if (tab.dataset.section === section) tab.setAttribute('aria-current', 'page');
      else tab.removeAttribute('aria-current');
    }
    showPage({loadMissing: true});
  }

  document.querySelector('.skip').addEventListener('click', event => {
    event.preventDefault();
    $('main').focus();
  });
  $('refresh').addEventListener('click', () => {
    authMessage = '';
    showPage({force: true});
  });
  $('month').addEventListener('change', event => {
    month = event.target.value;
    trendMonth = undefined;
    trendBillFilter = undefined;
    showPage({loadMissing: true});
  });
  window.addEventListener('hashchange', () => {
    if (currentSection() !== section) navigate();
  });
  if (location.hash === '#main') $('main').focus();
  navigate();
  setInterval(checkState, 30_000);
}

export const workbenchScript = '(' + initWorkbench.toString() + ')();';
