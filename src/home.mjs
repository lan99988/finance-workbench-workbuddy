export function renderHome(pluginUrl) {
  const url = typeof pluginUrl === 'string' && /^https:\/\/chatgpt\.com\/plugins\/[A-Za-z0-9_-]+$/.test(pluginUrl) ? pluginUrl : '';
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="description" content="在私人财务中心处理待分类账单、查看账户余额、按标签筛选物品和查看消费计划。">
  <title>财务中心</title>
  <link rel="stylesheet" href="/workbench.css">
  <script defer src="/workbench.js"></script>
</head>
<body>
  <a class="skip" href="#main">跳到主要内容</a>
  <aside class="rail">
    <a class="brand" href="#overview"><span class="brand-mark" aria-hidden="true">¥</span>财务中心</a>
    <nav aria-label="财务页面">
      <a href="#overview" data-section="overview" aria-current="page">总览</a>
      <a href="#transactions" data-section="transactions">账单</a>
      <a href="/import">导入账单</a>
      <a href="#assets" data-section="assets">资产</a>
      <a href="#items" data-section="items">物品</a>
      <a href="#plans" data-section="plans">计划</a>
    </nav>
    <div class="rail-bottom"><a id="ledger" target="_blank" rel="noopener noreferrer" hidden>飞书主账 ↗</a></div>
  </aside>
  <main id="main" tabindex="-1">
    <header class="mast">
      <div>
        <h1 id="heading">总览</h1>
        <p class="subtitle" id="subtitle">已确认的花费、资产和待处理事项</p>
      </div>
      ${url ? `<a class="button primary" id="open-plugin" href="${url}" target="_blank" rel="noopener noreferrer">打开记账插件 <span aria-hidden="true">↗</span></a>` : ''}
    </header>
    <div class="toolbar">
      <label id="month-wrapper" hidden>月份 <select id="month" aria-label="账单月份"></select></label>
      <span id="as-of"></span>
      <button class="button refresh" type="button" id="refresh">刷新</button>
    </div>
    <div id="content" aria-busy="true"><p class="notice" role="status">正在读取飞书主账…</p></div>
    <noscript><p class="notice">此页面需要 JavaScript 读取财务记录。</p></noscript>
  </main>
</body>
</html>`;
}
