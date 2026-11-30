export function renderMobileImport() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>导入账单 · 财务中心</title>
  <link rel="stylesheet" href="/workbench.css">
  <link rel="stylesheet" href="/import.css">
  <script defer src="/import.js"></script>
</head>
<body>
  <a class="skip" href="#main">跳到主要内容</a>
  <main class="import-page" id="main" tabindex="-1">
    <header>
      <a class="import-back" href="/">‹ 财务中心</a>
      <h1>导入账单</h1>
    </header>
    <form class="panel import-group" id="import-form" novalidate>
      <label for="import-files"><strong>选择账单原文件</strong></label>
      <p class="muted" id="import-form-hint">一次可选 1–20 个 PDF、EML、CSV 或 XLSX 文件。逐份核对平台和账号，再生成预览。</p>
      <input type="file" id="import-files" accept=".pdf,.eml,.csv,.xlsx" multiple aria-describedby="import-form-hint" disabled>
      <div id="import-options" hidden>
        <p class="muted" id="import-options-status" role="status"></p>
        <button class="button" type="button" id="import-refresh-options">重读账户和来源</button>
      </div>
      <div class="import-group" id="import-documents"></div>
      <button class="button primary" id="import-preview" type="submit" disabled>生成预览</button>
    </form>
    <div class="import-feedback">
      <p class="muted" id="import-status" role="status" aria-live="polite" aria-atomic="true" tabindex="-1"></p>
      <div class="import-group" id="import-recovery" hidden>
        <p class="muted">请求编号 <code id="import-request-id"></code></p>
        <div class="import-actions">
          <button class="button" type="button" id="import-check">核对原请求</button>
          <button class="button primary" type="button" id="import-restart" hidden>重试原请求</button>
        </div>
      </div>
    </div>
    <section class="panel import-group" id="import-preview-section" aria-labelledby="import-preview-heading" hidden>
      <h2 id="import-preview-heading" tabindex="-1">导入预览</h2>
      <dl class="import-summary" id="import-summary"></dl>
      <p class="muted" id="import-amounts" hidden></p>
      <ul class="import-coverage muted" id="import-coverage" hidden></ul>
      <p class="muted" id="import-confirm-hint">确认后提交本批，待核对的记录会留待处理。</p>
      <button class="button primary" type="button" id="import-confirm" disabled>确认入账</button>
      <h3 id="import-items-heading">逐笔明细</h3>
      <ul class="row-list" id="import-items" aria-labelledby="import-items-heading"></ul>
      <p class="muted" id="import-empty-items" hidden>此批暂无明细。</p>
      <button class="button" type="button" id="import-more" hidden>加载更多明细</button>
    </section>
    <noscript><p class="notice">请启用 JavaScript 后上传并预览账单。</p></noscript>
  </main>
</body>
</html>`;
}

export const mobileImportStyles = `
.import-page {
  display: grid;
  align-content: start;
  gap: 16px;
  max-width: 48rem;
  margin: 0 auto;
  padding: clamp(16px, 4vw, 36px) clamp(14px, 4vw, 32px) 44px;
}
.import-back { display: inline-flex; align-items: center; min-height: 44px; margin-bottom: 4px }
.import-group { display: grid; gap: 12px; min-width: 0 }
.import-page .button { justify-self: start; min-height: 44px; white-space: normal }
.import-page .button:disabled { cursor: default }
.import-page .panel { padding: clamp(14px, 4vw, 22px) }
.import-page input, .import-page select { width: 100%; max-width: 100%; min-width: 0; min-height: 44px }
.import-page input { padding: 7px 10px; border: 1px solid var(--line); border-radius: 8px; background: var(--paper) }
.import-page input[type="file"]::file-selector-button {
  margin-inline-end: 8px; padding: 3px 8px; color: var(--green); background: var(--tint);
  border: 1px solid var(--line); border-radius: 5px; font: inherit; cursor: pointer
}
.import-file {
  display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px 12px;
  min-width: 0; margin: 0; padding: 10px 12px 12px; border: 1px solid var(--line); border-radius: 9px
}
.import-file legend { max-width: 100%; padding: 0 5px; font-weight: 650; overflow-wrap: anywhere }
.import-field { display: grid; gap: 4px; min-width: 0 }
.import-field label { font-size: .9rem }
.import-file-error { grid-column: 1 / -1; color: var(--negative); font-size: .875rem }
.import-page [aria-invalid="true"] { border-color: var(--negative) }
.import-summary { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 6px }
.import-summary div { padding: 8px; border-radius: 8px; text-align: center; background: var(--tint) }
.import-summary dt { color: var(--quiet); font-size: .81rem }
.import-summary dd { font-weight: 700; font-variant-numeric: tabular-nums; overflow-wrap: anywhere }
.import-coverage { margin: 0; padding-left: 1.2rem; overflow-wrap: anywhere }
.import-entry { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 2px 10px; padding: 8px 0 }
.import-entry + .import-entry { border-top: 1px solid var(--line) }
.import-entry strong { font-variant-numeric: tabular-nums }
.import-entry .muted { grid-column: 1 / -1; overflow-wrap: anywhere }
.import-feedback { min-width: 0; overflow-wrap: anywhere }
.import-feedback code { font-size: .86em }
.import-feedback .warning { color: var(--negative) }
.import-feedback p:not(:empty) { margin-bottom: 6px }
.import-actions { display: flex; flex-wrap: wrap; gap: 8px }
#import-options button { margin-top: 6px }
@media (max-width: 520px) {
  .import-file { grid-template-columns: minmax(0, 1fr) }
  .import-page button.primary { justify-self: stretch }
}
`;

export const mobileImportScript = String.raw`
(() => {
  const byId = id => document.getElementById('import-' + id);
  const form = byId('form');
  const picker = byId('files');
  const previewButton = byId('preview');
  const confirmButton = byId('confirm');
  const checkButton = byId('check');
  const restartButton = byId('restart');
  const moreButton = byId('more');
  const optionsButton = byId('refresh-options');
  const status = byId('status');
  const base = '/v1/finance/source-imports';
  const storageKey = 'finance.mobile-import.pending.v1';
  const platforms = {bank: '银行', wechat: '微信支付', alipay: '支付宝'};
  const scopes = {private: '私有', shared: '共同'};
  const counts = {new: '新增', duplicate: '重复', review: '待核对', inactive: '不入账'};
  const money = new Intl.NumberFormat('zh-CN', {style: 'currency', currency: 'CNY', currencyDisplay: 'narrowSymbol'});
  const text = value => typeof value === 'string' ? value.trim() : '';
  const validId = value => typeof value === 'string' && value.trim() === value && value.length > 0 &&
    value.length <= 200 && !/[\x00-\x1f]/.test(value);
  const fileKey = file => JSON.stringify([file.name, file.size, file.lastModified]);
  const endpoint = id => base + '/requests/' + encodeURIComponent(id);
  const fileTypes = /\.(pdf|eml|csv|xlsx)$/i;
  let options = {accounts: [], sources: {wechat: [], alipay: []}};
  let loadingOptions = false;
  let rows = [];
  let preview = null;
  let cursor = null;
  let confirmed = false;
  let busy = false;
  let operation = restoredOperation();
  let originalFiles = null;
  let recovery = null;

  function element(tag, content, className) {
    const node = document.createElement(tag);
    if (content !== undefined) node.textContent = content;
    if (className) node.className = className;
    return node;
  }

  function restoredOperation() {
    try {
      const saved = JSON.parse(window.sessionStorage.getItem(storageKey));
      if (!validId(saved?.id)) return null;
      if (saved.kind === 'upload' && Array.isArray(saved.files) && saved.files.length > 0 &&
          saved.files.length <= 20 && saved.files.length === saved.documents?.length) return saved;
      if (saved.kind === 'commit' && validId(saved.preview_id) && validId(saved.revision)) return saved;
    } catch {}
    return null;
  }

  function remember(next) {
    operation = next;
    recovery = null;
    try {
      if (next) window.sessionStorage.setItem(storageKey, JSON.stringify(next));
      else window.sessionStorage.removeItem(storageKey);
    } catch {}
  }

  function note(message, warning = false) {
    status.textContent = message;
    status.classList.toggle('warning', warning);
  }

  function canPickOriginals() {
    return recovery === 'restart' && operation?.kind === 'upload' && !originalFiles;
  }

  function updateControls() {
    picker.disabled = busy || Boolean(operation && !canPickOriginals());
    for (const row of rows) row.card.disabled = busy || Boolean(operation);
    optionsButton.disabled = loadingOptions || busy || Boolean(operation);
    previewButton.disabled = busy || Boolean(operation) || !rows.length || Boolean(preview);
    confirmButton.hidden = confirmed;
    byId('confirm-hint').hidden = confirmed;
    confirmButton.disabled = busy || Boolean(operation) || !preview || confirmed;
    moreButton.hidden = !cursor;
    moreButton.disabled = busy || Boolean(operation);
    byId('recovery').hidden = !operation;
    byId('request-id').textContent = operation?.id ?? '';
    checkButton.disabled = busy || !operation;
    restartButton.hidden = !recovery;
    restartButton.disabled = busy || canPickOriginals();
    restartButton.textContent = recovery === 'resume' ? '继续核实原请求' :
      operation?.kind === 'commit' ? '按原确认重试入账' : '重试上传原文件';
  }

  async function request(path, init) {
    const response = await fetch(path, {cache: 'no-store', ...init});
    return {ok: response.ok, http: response.status, data: await response.json()};
  }

  function suggestPlatform(name) {
    const stem = name.replace(/\.[^.]+$/, '').normalize('NFKC');
    const bank = /银行|(?:^|[^a-z])(?:bank|icbc|ccb|cmb|bocom)(?=$|[^a-z])/i.test(stem);
    const wechat = /微信|(?:^|[^a-z])wechat(?=$|[^a-z])/i.test(stem);
    const alipay = /支付宝|(?:^|[^a-z])alipay(?=$|[^a-z])/i.test(stem);
    if (Number(bank) + Number(wechat) + Number(alipay) !== 1) return '';
    if (bank && /\.(pdf|eml)$/i.test(name)) return 'bank';
    if (!/\.(csv|xlsx)$/i.test(name)) return '';
    if (alipay) return 'alipay';
    if (wechat) return 'wechat';
    return '';
  }

  function field(card, index, name, label, control = element('select')) {
    const wrapper = element('div', undefined, 'import-field');
    const caption = element('label', label);
    control.id = 'import-' + name + '-' + index;
    caption.htmlFor = control.id;
    wrapper.append(caption, control);
    card.append(wrapper);
    return {wrapper, control};
  }

  function setChoices(select, choices, desired = select.value) {
    select.replaceChildren(...choices.map(([key, name]) => {
      const option = element('option', name);
      option.value = key;
      return option;
    }));
    select.value = choices.some(([key]) => key === desired) ? desired : choices[0][0];
  }

  function updateFields(row, changedPlatform = false) {
    const platform = row.platform.control.value;
    const bank = platform === 'bank';
    const wallet = platform === 'wechat' || platform === 'alipay';
    row.account.wrapper.hidden = !bank;
    row.source.wrapper.hidden = !wallet;
    row.scope.wrapper.hidden = !wallet;
    if (bank) {
      const choices = options.accounts.map(({id, name, ownership}) =>
        [id, name + (Object.hasOwn(scopes, ownership) ? '（' + scopes[ownership] + '）' : '')]);
      setChoices(row.account.control, [['', '自动按卡尾号匹配'], ...choices]);
    }
    if (wallet) {
      const sources = options.sources[platform];
      let customValue = 'custom';
      while (sources.includes(customValue)) customValue += '-';
      const wasCustom = row.source.control.value === row.customValue;
      row.customValue = customValue;
      const desired = changedPlatform ? '' : wasCustom ? customValue : row.source.control.value;
      setChoices(row.source.control, [['', '请选择来源账号'], ...sources.map(id => [id, id]), [customValue, '录入来源 ID']], desired);
    }
    row.customSource.wrapper.hidden = !wallet || row.source.control.value !== row.customValue;
  }

  async function loadOptions() {
    if (loadingOptions) return;
    loadingOptions = true;
    updateControls();
    try {
      const {ok, data} = await request('/api/finance/import/options');
      if (!ok || data?.status !== 'completed' || !Array.isArray(data.accounts)) throw new Error();
      options = {
        accounts: data.accounts.filter(account => validId(account?.id) && text(account.name)),
        sources: Object.fromEntries(['wechat', 'alipay'].map(platform => [
          platform, [...new Set((Array.isArray(data.sources?.[platform]) ? data.sources[platform] : []).filter(validId))]
        ]))
      };
      for (const row of rows) updateFields(row);
      byId('options').hidden = true;
    } catch {
      byId('options').hidden = false;
      byId('options-status').textContent = '暂时无法读取已登记的账户和来源。可按卡尾号匹配银行账户，或手动录入钱包来源 ID。';
    } finally {
      loadingOptions = false;
      updateControls();
    }
  }

  function clearError(row) {
    row.error.hidden = true;
    if (row.invalid) {
      row.invalid.removeAttribute('aria-invalid');
      row.invalid.removeAttribute('aria-describedby');
      row.invalid = null;
    }
  }

  function clearPreview() {
    preview = null;
    cursor = null;
    confirmed = false;
    byId('preview-section').hidden = true;
  }

  function makeRow(file, index) {
    const card = element('fieldset', undefined, 'import-file');
    card.append(element('legend', file.name));
    const custom = element('input');
    custom.type = 'text';
    custom.maxLength = 200;
    custom.autocomplete = 'off';
    custom.spellcheck = false;
    const row = {
      card, file,
      platform: field(card, index, 'platform', '平台'),
      account: field(card, index, 'account', '资金账户'),
      source: field(card, index, 'source', '来源账号'),
      customSource: field(card, index, 'custom-source', '固定使用的来源 ID', custom),
      scope: field(card, index, 'scope', '金额归属'),
      error: element('p', undefined, 'import-file-error')
    };
    row.error.id = 'import-file-error-' + index;
    row.error.hidden = true;
    card.append(row.error);
    setChoices(row.platform.control, [['', '请选择平台'], ...Object.entries(platforms)], suggestPlatform(file.name));
    setChoices(row.scope.control, [['', '留待确认'], ...Object.entries(scopes)]);
    card.addEventListener('change', event => {
      if (operation || busy) return;
      clearError(row);
      if (event.target === row.platform.control) {
        row.customSource.control.value = '';
        row.scope.control.value = '';
        updateFields(row, true);
      } else if (event.target === row.source.control) {
        row.customSource.wrapper.hidden = row.source.control.value !== row.customValue;
      }
      clearPreview();
      note('');
      updateControls();
    });
    updateFields(row);
    return row;
  }

  function pickFiles() {
    const picked = Array.from(picker.files ?? []);
    if (operation) {
      if (!canPickOriginals()) return;
      const remaining = [...picked];
      const ordered = operation.files.map(key => {
        const index = remaining.findIndex(file => key === fileKey(file));
        return index < 0 ? null : remaining.splice(index, 1)[0];
      });
      const sameBatch = !remaining.length && ordered.every(Boolean);
      if (sameBatch) originalFiles = ordered;
      else picker.value = '';
      note(sameBatch ? '已找到原文件，可以沿用原编号继续。' : '请重选同一批原文件。', !sameBatch);
      updateControls();
      return;
    }
    clearPreview();
    rows = [];
    if (picked.length > 20 || picked.some(file => !fileTypes.test(file.name))) {
      picker.value = '';
      note('请选择 1–20 个 PDF、EML、CSV 或 XLSX 原文件。', true);
    } else {
      rows = picked.map(makeRow);
      note('');
    }
    byId('documents').replaceChildren(...rows.map(row => row.card));
    updateControls();
  }

  function invalid(row, control, message) {
    row.error.hidden = false;
    row.error.textContent = message;
    row.invalid = control;
    control.setAttribute('aria-invalid', 'true');
    control.setAttribute('aria-describedby', row.error.id);
    control.focus();
    return null;
  }

  function documentsFromFiles() {
    const documents = [];
    for (const row of rows) {
      clearError(row);
      const platform = row.platform.control.value;
      if (!Object.hasOwn(platforms, platform)) return invalid(row, row.platform.control, '请为这份文件选择平台。');
      if ((platform === 'bank') !== /\.(pdf|eml)$/i.test(row.file.name)) {
        return invalid(row, row.platform.control, '银行请选择 PDF 或 EML 原件，微信和支付宝请选择 CSV 或 XLSX。');
      }
      const metadata = {platform, kind: 'statement'};
      if (platform === 'bank') {
        const id = row.account.control.value;
        if (id) metadata.account_id = id;
      } else {
        const source = row.source.control;
        const custom = source.value === row.customValue;
        const sourceAccount = custom ? text(row.customSource.control.value) : source.value;
        if (!validId(sourceAccount)) return invalid(row, custom ? row.customSource.control : source, '请选择来源账号或录入固定使用的来源 ID。');
        metadata.source_account = sourceAccount;
        const scope = row.scope.control.value;
        if (Object.hasOwn(scopes, scope)) metadata.scope = scope;
      }
      documents.push(metadata);
    }
    return documents;
  }

  const reviewLabels = {
    unsupported_type: '交易类型待核对',
    invalid_funding: '资金账户或金额待核对',
    conflicting_direction: '收支方向待核对',
    ambiguous_payment_reference: '付款凭证对应多笔交易',
    conflicting_source_identity: '来源交易标识有冲突',
    ambiguous_source_identity: '来源交易标识待核对',
    conflicting_source_flow: '来源与已有账单有冲突',
    unresolved_funding: '实际扣款账户或金额归属待核对',
    bank_economic_type_conflict: '银行与支付渠道的交易类型有冲突',
    possible_duplicate: '可能与已有账单重复',
    legacy_summary_overlap: '可能与历史汇总重复'
  };

  function channel(platform) {
    return Object.hasOwn(platforms, platform) ? platforms[platform] : '渠道待查';
  }

  function formatMinor(value) {
    return Number.isSafeInteger(value) ? money.format(value / 100) : '—';
  }

  function isPreview(data) {
    return validId(data?.preview_id) && validId(data.revision) && data.summary && Array.isArray(data.items);
  }

  function renderItems(data) {
    const channels = new Map(data.coverage.map(source => [source.document_id, source.platform]));
    const list = byId('items');
    for (const item of data.items) {
      const entry = element('li', undefined, 'import-entry');
      const state = Object.hasOwn(counts, item.status) ? ' · ' + counts[item.status] : '';
      entry.append(
        element('span', channel(item.platform ?? channels.get(item.document_id)) + state),
        element('strong', formatMinor(item.amount_minor))
      );
      if (item.status === 'review') {
        const reason = item.reason;
        const description = Object.hasOwn(reviewLabels, reason) ? reviewLabels[reason] :
          [item.issues, reason].find(value => /\p{Script=Han}/u.test(text(value))) || '请核对交易金额、渠道或归属。';
        entry.append(element('p', description, 'muted'));
      }
      list.append(entry);
    }
    byId('empty-items').hidden = list.children.length > 0 || Boolean(cursor);
  }

  function showPreview(data) {
    preview = {...data, coverage: Array.isArray(data.coverage) ? data.coverage : []};
    confirmed = false;
    cursor = text(data.cursor) || null;
    byId('preview-section').hidden = false;
    byId('summary').replaceChildren(...Object.entries(counts).map(([key, label]) => {
      const stat = element('div');
      const value = data.summary[key];
      stat.append(element('dt', label), element('dd', Number.isSafeInteger(value) ? value : '—'));
      return stat;
    }));
    const totals = data.summary.totals?.by_kind_minor;
    const amounts = Object.entries({expense: '新增支出', income: '新增收入', refund: '退款', transfer: '转账'})
      .filter(([key]) => Number.isSafeInteger(totals?.[key]) && totals[key] !== 0)
      .map(([key, label]) => label + ' ' + formatMinor(totals[key]));
    byId('amounts').textContent = amounts.join(' · ');
    byId('amounts').hidden = !amounts.length;
    const periods = preview.coverage.filter(source => text(source.observed_start) || text(source.observed_end));
    byId('coverage').replaceChildren(...periods.map(source => {
      const dates = [...new Set([text(source.observed_start), text(source.observed_end)].filter(Boolean))];
      return element('li', channel(source.platform) + ' · ' + dates.join(' 至 '));
    }));
    byId('coverage').hidden = !periods.length;
    byId('items').replaceChildren();
    renderItems(preview);
    byId('preview-heading').focus();
  }

  async function loadMore() {
    if (busy || operation || !preview || !cursor) return;
    const previous = cursor;
    busy = true;
    updateControls();
    note('正在读取更多明细…');
    try {
      const query = '?cursor=' + encodeURIComponent(previous) + '&revision=' + encodeURIComponent(preview.revision);
      const {ok, data} = await request(base + '/' + encodeURIComponent(preview.preview_id) + query);
      if (!isPreview(data) || data.preview_id !== preview.preview_id) throw new Error();
      if (data.status === 'stale_preview' || data.code === 'stale_preview' || (ok && data.revision !== preview.revision)) {
        showPreview(data);
        note('预览有更新，请核对新版本后再确认。', true);
      } else if (ok && data.status === 'completed') {
        cursor = text(data.cursor) !== previous ? text(data.cursor) || null : null;
        renderItems({...data, coverage: preview.coverage});
        note('已加载更多明细。');
        if (!cursor) status.focus();
      } else {
        throw new Error();
      }
    } catch {
      note('明细读取失败，可以重新加载本页。', true);
      status.focus();
    } finally {
      busy = false;
      updateControls();
    }
  }

  function jsonPost(body) {
    return {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)};
  }

  function sendOriginal(op) {
    if (op.kind === 'commit') {
      return request(base + '/commit', jsonPost({preview_id: op.preview_id, revision: op.revision, request_id: op.id}));
    }
    const body = new FormData();
    body.append('request_id', op.id);
    body.append('documents', JSON.stringify(op.documents));
    for (const file of originalFiles) body.append('files', file);
    return request(base + '/upload', {method: 'POST', body});
  }

  function finishCommit(result) {
    remember(null);
    confirmed = true;
    cursor = null;
    rows = [];
    picker.value = '';
    byId('documents').replaceChildren();
    const imported = Number.isSafeInteger(result.imported) ? '，已入账 ' + result.imported + ' 笔' : '';
    const review = result.review_count ?? result.summary?.review ?? preview?.summary.review;
    const pending = Number.isSafeInteger(review) && review > 0 ? '，' + review + ' 笔待核对' : '';
    note('本批已提交' + imported + pending + '。');
    status.focus();
  }

  function acceptResult(op, {ok, http, data}, action) {
    const result = data?.result ?? data;
    const next = data?.preview ?? result?.preview ?? result;
    const state = data?.status;
    const code = data?.code;
    const stale = state === 'stale_preview' || code === 'stale_preview';
    const responseId = data?.request_id ?? result?.request_id;
    const message = text(data?.message);

    if (op.kind === 'commit' && action === 'send' && code === 'preview_already_claimed' && validId(responseId)) {
      remember({...op, id: responseId, queryOnly: true});
      note('预览已有提交记录，请核对原请求。', true);
    } else if ((responseId && responseId !== op.id) || !state) {
      note('结果待核实，请按原请求编号核对。', true);
    } else if (isPreview(next) &&
        (op.kind === 'upload' || next.preview_id === op.preview_id) &&
        (stale || (ok && op.kind === 'upload' && ['completed', 'succeeded'].includes(state)))) {
      remember(null);
      originalFiles = null;
      showPreview(next);
      note(stale ? '预览有更新，请核对新版本后再确认。' : '预览已生成。', stale);
      return;
    } else if (ok && op.kind === 'commit' && (!result.preview_id || result.preview_id === op.preview_id) &&
        (state === 'succeeded' ? data.verified === true && data.commit_confirmed === true :
          ['completed', 'needs_review'].includes(state) && data.commit_confirmed !== false && data.verified !== false)) {
      finishCommit(result);
      return;
    } else if (!op.queryOnly && (state === 'restart' || code === 'restart' || state === 'not_started' ||
        (state === 'busy' && data.state === 'not_started' && responseId === op.id))) {
      recovery = 'restart';
      note(canPickOriginals() ? '可以沿用原编号继续。请先重选这一批原文件。' : '可以沿用原编号重试。');
    } else if (action !== 'resume' && (data.resume_available === true || data.ready_to_finalize === true ||
        (action === 'check' && state === 'unknown' && ['batch_not_observed', 'unverified_batch'].includes(code)))) {
      recovery = 'resume';
      note(data.ready_to_finalize === true ? '原批次已核实，可以继续完成提交。' :
        '原批次结果待核实，可以继续检查原写入进度。');
    } else if (action === 'send' && http < 500 && ['failed', 'forbidden', 'unauthenticated'].includes(state)) {
      remember(null);
      originalFiles = null;
      note(message || '请求未完成。请核对文件、平台和账户选项。', true);
    } else {
      note(message || '原请求结果待核实，请稍后重查。', true);
    }
    status.focus();
  }

  async function perform(action) {
    if (busy || !operation) return;
    const op = operation;
    recovery = null;
    busy = true;
    updateControls();
    note(action === 'send' ? (op.kind === 'upload' ? '正在上传原文件并生成预览…' : '正在提交已确认的预览…') : '正在核对原请求…');
    try {
      const result = action === 'send' ? await sendOriginal(op) : await request(
        endpoint(op.id) + (action === 'resume' ? '/resume' : '') + (op.kind === 'upload' ? '?intent=preview' : ''),
        action === 'resume' ? jsonPost({}) : undefined
      );
      acceptResult(op, result, action);
    } catch {
      note('连接中断或结果暂时不可读。请按原请求编号核对。', true);
      status.focus();
    } finally {
      busy = false;
      updateControls();
    }
  }

  picker.addEventListener('change', pickFiles);
  optionsButton.addEventListener('click', loadOptions);
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (previewButton.disabled) return;
    const documents = documentsFromFiles();
    if (!documents) return;
    originalFiles = rows.map(row => row.file);
    remember({kind: 'upload', id: crypto.randomUUID(), files: originalFiles.map(fileKey), documents});
    void perform('send');
  });
  confirmButton.addEventListener('click', () => {
    if (confirmButton.disabled) return;
    remember({kind: 'commit', id: crypto.randomUUID(), preview_id: preview.preview_id, revision: preview.revision});
    void perform('send');
  });
  checkButton.addEventListener('click', () => void perform('check'));
  restartButton.addEventListener('click', () => {
    if (!restartButton.disabled && recovery) void perform(recovery === 'resume' ? 'resume' : 'send');
  });
  moreButton.addEventListener('click', loadMore);
  if (operation) note('有一笔原请求待核对，请使用原编号查看结果。');
  updateControls();
  void loadOptions();
})();
`;
