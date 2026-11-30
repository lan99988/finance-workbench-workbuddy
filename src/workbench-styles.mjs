export const workbenchStyles = `
:root {
  color-scheme: light;
  --ink: #142d25;
  --quiet: #4e655c;
  --canvas: #f5f6f0;
  --paper: #fff;
  --line: #dce4db;
  --green: #155e47;
  --bright: #b5e0c7;
  --tint: #e8f3eb;
  --negative: #8b432f;
  --shadow: 0 3px 14px rgba(32, 60, 46, .045);
  font: 16px/1.55 "Microsoft YaHei UI", "PingFang SC", "Noto Sans CJK SC", system-ui, sans-serif;
}
*, *::before, *::after { box-sizing: border-box }
body { margin: 0; background: var(--canvas); color: var(--ink) }
[hidden] { display: none !important }
a { color: var(--green); text-underline-offset: .2em }
a:hover { color: #104333 }
:focus-visible { outline: 3px solid #427c62; outline-offset: 3px }
button, input, select { font: inherit; color: inherit }
button, select { cursor: pointer }
h1, h2, h3, p, dl, dd { margin: 0 }
h1 { font-size: clamp(1.85rem, 4.4vw, 2.65rem); line-height: 1.22; letter-spacing: -.045em }
h2 { font-size: 1.17rem; line-height: 1.4 }
h3 { font-size: 1rem }
small, .muted, .subtitle, .note { color: var(--quiet); font-size: .875rem }
.skip { position: fixed; top: -100px; left: 1rem; z-index: 10; background: var(--paper); padding: .75rem }
.skip:focus { top: 1rem }
.rail { position: fixed; inset: 0 auto 0 0; width: 212px; background: var(--paper); border-right: 1px solid var(--line); display: flex; flex-direction: column; padding: 34px 18px 18px }
.brand { display: flex; gap: 12px; align-items: center; margin: 0 8px 36px; font-size: 1.13rem; font-weight: 750; text-decoration: none; color: var(--ink) }
.brand-mark { display: grid; place-items: center; width: 35px; height: 35px; border-radius: 11px; color: white; background: var(--green); font-size: 1.15rem }
.rail nav { display: grid; gap: 6px }
.rail nav a { text-decoration: none; color: var(--quiet); border-radius: 9px; padding: 10px 14px; font-weight: 600 }
.rail nav a:hover, .rail nav a[aria-current="page"] { background: var(--tint); color: var(--green) }
.rail nav a[aria-current="page"] { box-shadow: inset 3px 0 var(--green) }
.rail-bottom { margin: auto 8px 0; padding-top: 20px; border-top: 1px solid var(--line); font-size: .875rem }
main { max-width: 1370px; min-height: 100vh; margin-left: 212px; padding: 42px clamp(20px, 4vw, 58px) 54px }
.mast { display: flex; align-items: center; justify-content: space-between; gap: 16px; margin-bottom: 26px }
.subtitle { margin-top: 8px }
.toolbar { display: flex; align-items: center; flex-wrap: wrap; column-gap: 16px; row-gap: 8px; margin: 0 0 16px; min-height: 42px; color: var(--quiet); font-size: .875rem }
.toolbar label { display: flex; align-items: center; gap: 8px; color: var(--ink) }
.toolbar button { margin-left: auto }
.workbench-status { font-variant-numeric: tabular-nums }
.workbench-status.warning { color: var(--negative) }
.button, select, input[type="search"] { border: 1px solid var(--line); border-radius: 8px; background: var(--paper); min-height: 40px; padding: 7px 12px }
.button { display: inline-flex; align-items: center; gap: 6px; font-weight: 650; text-decoration: none; justify-content: center; white-space: nowrap }
.button:hover { background: var(--tint) }
.button:disabled { opacity: .7; cursor: wait }
.primary { color: white; background: var(--green); border-color: var(--green); padding: 9px 14px }
.primary:hover { color: white; background: #104b39 }
.refresh { color: var(--green) }
.notice, .panel, .metric { background: var(--paper); border: 1px solid var(--line); box-shadow: var(--shadow); border-radius: 13px }
.notice { padding: 22px; color: var(--quiet) }
.notice .button { margin-top: 12px }
.stack { display: grid; gap: 16px }
.metric-grid, .overview-grid { display: grid; grid-template-columns: repeat(2,minmax(0,1fr)); gap: 16px }
.metric { padding: 20px 23px; min-height: 146px; overflow-wrap: anywhere }
.metric.emphasis { background: #14513e; border-color: #14513e; color: white }
.metric-label { font-size: .92rem; font-weight: 650 }
.metric-value { display: block; margin: 6px 0; font-size: clamp(1.55rem, 4vw, 2.45rem); letter-spacing: -.035em; font-variant-numeric: tabular-nums; line-height: 1.24 }
.metric.emphasis .muted { color: #cce7da }
.panel { min-width: 0; padding: 19px 21px }
.panel-heading { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: baseline; column-gap: 10px; row-gap: 4px; margin-bottom: 12px }
.panel-heading a { font-size: .875rem }
.monthly-trend .panel-heading label { display: flex; align-items: center; gap: 8px; color: var(--quiet); font-size: .875rem }
.trend-chart { display: grid; grid-template-columns: minmax(0, 1fr) minmax(12rem, 28%); gap: 12px }
.trend-history, .trend-recent { min-width: 0; padding: 14px; border: 1px solid var(--line); border-radius: 10px }
.trend-recent { background: #f5f8f5; overflow-wrap: anywhere }
.trend-recent dl { display: grid; gap: 5px; margin: 10px 0 }
.trend-recent dl > div { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 0 8px }
.trend-recent dt { color: var(--trend-ink); font-size: .875rem }
.trend-recent dd { font-weight: 650; font-variant-numeric: tabular-nums }
.trend-total { --trend-ink: #16674c; --trend-swatch: solid; --trend-dot: 8px }
.trend-products { --trend-ink: #2e5d97; --trend-swatch: dashed; --trend-dot: 7px }
.trend-deposits { --trend-ink: #93501e; --trend-swatch: dotted; --trend-dot: 5px }
.trend-legend { display: flex; flex-wrap: wrap; gap: 3px 16px; color: var(--quiet); padding: 0; margin: 5px 0 10px; list-style: none; font-size: .81rem }
.trend-legend li { display: inline-flex; align-items: center; gap: 6px }
.trend-legend li::before { content: ""; width: 18px; border-top: 2px var(--trend-swatch) var(--trend-ink) }
.trend-plot { display: grid; grid-template-columns: auto minmax(0, 1fr); grid-template-rows: clamp(7rem, 15vw, 11rem) auto; gap: 4px 8px }
.trend-plot svg { grid-area: 1 / 2; display: block; width: 100%; height: 100%; overflow: visible }
.trend-y-axis, .trend-x-axis { display: flex; justify-content: space-between; color: var(--quiet); font-size: .78rem; line-height: 1; font-variant-numeric: tabular-nums }
.trend-y-axis { grid-area: 1 / 1; flex-direction: column; align-items: end; padding: 3px 0 }
.trend-x-axis { grid-area: 2 / 2 }
.trend-x-axis span:only-child { margin-inline: auto }
.trend-gridline, .trend-selection, .trend-line, .trend-point { vector-effect: non-scaling-stroke }
.trend-gridline { stroke: #dbe5dd; stroke-width: 1px }
.trend-selection { stroke: #80a292; stroke-width: 1px; stroke-dasharray: 3 3 }
.trend-line, .trend-point { fill: none; stroke: var(--trend-ink); stroke-linecap: round }
.trend-line { stroke-width: 2.25px }
.trend-products .trend-line { stroke-dasharray: 7 4 }
.trend-deposits .trend-line { stroke-dasharray: .5 5 }
.trend-point { stroke-width: var(--trend-dot) }
.trend-empty { display: grid; align-items: center; min-height: 5rem }
.trend-comparison { display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; border-top: 1px solid var(--line); margin-top: 16px; padding-top: 14px }
.trend-periods { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px }
.trend-periods > div { background: #f5f8f5; padding: 8px 10px; border-radius: 8px; overflow-wrap: anywhere }
.trend-periods strong { font-size: .875rem }
.trend-table-wrap { overflow-x: auto; border: 1px solid var(--line); border-radius: 9px }
.trend-table { width: 100%; border-collapse: collapse; font-size: .875rem; font-variant-numeric: tabular-nums }
.trend-table th, .trend-table td { padding: 7px 10px; text-align: left; border-bottom: 1px solid #eaf0eb }
.trend-table td, .trend-table thead th:not(:first-child) { text-align: right; white-space: nowrap }
.trend-table th[scope="row"] { min-width: 3.7rem; line-height: 1.4; overflow-wrap: anywhere }
.trend-table thead, .trend-table-group { background: #eef4ee }
.trend-table tbody:last-child tr:last-child > * { border-bottom: 0 }
.trend-delta { font-weight: 650 }
.trend-category { background: transparent; border: 0; padding: 3px 0; min-height: 30px; color: var(--green); text-align: left; font: inherit; text-decoration: underline; text-underline-offset: .2em; overflow-wrap: anywhere }
.trend-category:hover { text-decoration-thickness: 2px }
.trend-bill-filter { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 12px; padding: 8px 10px; margin-bottom: 12px; border-radius: 8px; background: var(--tint); overflow-wrap: anywhere }
.note { padding: 0 1px }
.row-list, .bars { list-style: none; padding: 0; margin: 0 }
.bars { display: grid; gap: 12px }
.bar-label { display: flex; justify-content: space-between; gap: 8px; line-height: 1.35; font-size: .875rem }
.bar-label span { overflow-wrap: anywhere }
.bar-label strong { font-variant-numeric: tabular-nums; white-space: nowrap }
.bar { display: block; width: 100%; height: 6px; margin-top: 6px; border: 0; border-radius: 999px; background: #eaf1ea; overflow: hidden; appearance: none; color: var(--green) }
.bar::-webkit-progress-bar { background: #eaf1ea }
.bar::-webkit-progress-value { background: #438368; border-radius: 999px }
.bar::-moz-progress-bar { background: #438368; border-radius: 999px }
.task, .entry { border-bottom: 1px solid var(--line); padding: 12px 0; overflow-wrap: anywhere }
.task:first-child, .entry:first-child { padding-top: 4px }
.task:last-child, .entry:last-child { border-bottom: 0; padding-bottom: 0 }
.task p, .entry p { margin-top: 3px }
.entry { display: grid; grid-template-columns: minmax(0,1fr) auto; gap: 7px 12px; align-items: start }
.entry .money { text-align: right; font-weight: 680; font-variant-numeric: tabular-nums; white-space: nowrap }
.entry .expense { color: var(--negative) }
.entry .positive { color: var(--green) }
.entry .source { font-size: .875rem; text-align: right }
.entry .source button { font-size: .8rem }
.entry > details { grid-column: 1 / -1 }
.visit { padding-top: 8px }
details > summary { cursor: pointer; width: fit-content; color: var(--green); font-size: .9rem; padding: 5px 0 }
details > .bars, details > ul { margin-top: 10px }
.controls { display: flex; align-items: flex-end; gap: 8px 12px; flex-wrap: wrap; margin: 0 0 12px }
.controls label { display: grid; gap: 4px; color: var(--quiet); font-size: .86rem }
.controls input, .controls select { width: 100%; min-width: 110px }
.controls .search { flex: 1 1 180px }
.badge { display: inline-block; padding: 2px 7px; vertical-align: middle; color: var(--quiet); background: var(--tint); border-radius: 5px; font-size: .78rem; font-weight: 570 }
.more { margin-top: 15px }
.details { display: grid; grid-template-columns: repeat(auto-fit,minmax(120px,1fr)); gap: 8px 12px; margin: 6px 0 }
.details div { min-width: 0 }
.details dt { color: var(--quiet); font-size: .81rem }
.details dd { font-weight: 620; font-variant-numeric: tabular-nums }
.classification .panel-heading { margin-bottom: 10px }
.classification-area { display: grid; gap: 12px }
.classification-status { margin-bottom: 10px; overflow-wrap: anywhere }
.classification-status:empty, .classification-area p:empty, .classification-actions:empty { display: none }
.classification-status.warning { color: var(--negative) }
.classification-actions, .category-choices { display: flex; flex-wrap: wrap; gap: 8px }
.classification-card { background: #f7faf7; border: 1px solid var(--line); border-radius: 10px; padding: 14px; min-width: 0 }
.classification-title { display: flex; justify-content: space-between; align-items: baseline; gap: 6px 14px; overflow-wrap: anywhere }
.classification-title strong { white-space: nowrap; font-variant-numeric: tabular-nums }
.classification-card .details { margin: 10px 0 }
.classification-card .details dd { overflow-wrap: anywhere }
.classification-description, .classification-goods { padding: 9px 11px; margin: 8px 0; border: 1px solid var(--line); border-radius: 7px; background: #fff }
.classification-description p { margin-top: 4px; white-space: pre-wrap; overflow-wrap: anywhere }
.classification-goods { display: grid; gap: 7px; list-style: none }
.classification-goods li { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 3px 12px; overflow-wrap: anywhere }
.classification-card .visit { margin: 8px 0 }
.classification-custom { margin-top: 12px }
.classification-category-form { margin-top: 8px; padding: 10px 12px; border: 1px solid var(--line); border-radius: 8px; background: #fff }
.classification-category-form .controls { margin-top: 0 }
.classification-category-form input { min-width: 0; max-width: 100% }
.classification-batch-entry > details { margin: 0 12px 8px 30px; overflow-wrap: anywhere }
.classification-batch-entry summary { width: fit-content; color: var(--quiet); font-size: .83rem }
.classification-batch-main { display: grid; grid-template-columns: minmax(0, 1fr) minmax(10rem, 16rem); align-items: center; gap: 8px 12px; padding: 8px 10px }
.classification-batch-main select { width: 100% }
.classification-batch-toolbar { display: grid; gap: 8px }
.classification-batch-toolbar .controls, .classification-batch-footer .controls { margin: 0 }
.classification-batch-toolbar .classification-custom { margin: 0 }
.classification-batch-footer { display: flex; flex-wrap: wrap; align-items: end; gap: 8px 12px; border-top: 1px solid var(--line); padding-top: 9px }
.classification-batch-footer > p { flex: 1 1 10rem; align-self: center }
.classification-batch-footer .primary { order: 1 }
.classification-card .controls, .classification-rule .controls, .classification-product { margin: 12px 0 8px }
.classification-card .classification-actions { margin-top: 10px }
.classification-area .button { white-space: normal; overflow-wrap: anywhere }
.category-choices .button { min-width: 0; max-width: 100%; text-align: left; justify-content: flex-start }
.classification-batch { display: grid; gap: 6px; max-height: min(58vh, 34rem); overflow: auto }
.classification-batch-entry { border: 1px solid var(--line); border-radius: 8px; min-width: 0 }
.classification-check { display: flex; align-items: baseline; gap: 8px; min-width: 0; cursor: pointer }
.classification-batch-info { display: grid; gap: 2px; min-width: 0; overflow-wrap: anywhere }
.classification-check input { flex: none; margin: 0; accent-color: var(--green) }
.classification-rule .controls { margin-bottom: 0 }
.transaction-actions { grid-column: 1 / -1 }
.reimbursement a, .reimbursement .button { align-self: center }
.reimbursement .button { white-space: normal; overflow-wrap: anywhere }
.reimbursement .entry > .button { grid-column: 1 / -1; justify-self: start }
.reimbursement .entry .money { white-space: normal }
.reimbursement .notice { overflow-wrap: anywhere }
.reimbursement-status.warning { color: var(--negative) }
.reimbursement .panel > h3 { margin-top: 12px }
.reimbursement-candidates { margin-top: 8px }
.reimbursement .panel > .button { margin-top: 10px }
.reimbursement input[type="search"] { width: min(100%, 22rem); margin-bottom: 8px }
.reimbursement-fields { display: grid; min-inline-size: 0; gap: 12px; margin: 0 0 8px; padding: 0; border: 0 }
.reimbursement-fields legend { margin-bottom: 6px }
.reimbursement-controls { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 13rem), 1fr)); gap: 8px 12px }
.reimbursement-controls label { display: grid; gap: 4px; min-width: 0; font-size: .86rem; color: var(--quiet) }
.reimbursement-controls input, .reimbursement-controls select { min-width: 0; width: 100% }
.reimbursement-controls input { min-height: 40px; padding: 7px 12px; border: 1px solid var(--line); border-radius: 8px }
.reimbursement-link { display: grid; gap: 6px; padding: 12px; border: 1px solid var(--line); border-radius: 8px; overflow-wrap: anywhere }
.reimbursement-link > .button { justify-self: start }
.reimbursement-review .reimbursement-link > label:first-child { display: flex; gap: .55rem; align-items: center }
.reimbursement-review p { overflow-wrap: anywhere }
.reimbursement-review-edit > label { display: grid; gap: .25rem }
.reimbursement-review-edit input { width: 100%; max-width: 20rem; min-width: 0 }
.reimbursement .panel > .classification-actions { margin-top: 10px }
.classification-area select, .item-filters select { min-width: 0 }
.classification-area label, .item-filters label { min-width: 0; max-width: 100% }
.item-filters + p { margin-bottom: 8px }
@media (max-width: 870px) {
  .rail { width: 160px; padding: 28px 12px 14px }
  main { margin-left: 160px; padding: 30px 20px 46px }
}
@media (max-width: 760px) {
  .trend-chart { grid-template-columns: minmax(0, 1fr) }
}
@media (max-width: 660px) {
  .rail { position: static; width: auto; padding: 13px 14px 0; border-right: 0; border-bottom: 1px solid var(--line); display: grid; grid-template-columns: 1fr auto; align-items: center }
  .brand { margin: 0; font-size: 1rem }
  .brand-mark { width: 29px; height: 29px; border-radius: 8px }
  .rail-bottom { grid-area: 1 / 2; margin: 0; padding: 0; border: 0; font-size: .79rem }
  .rail nav { grid-column: 1 / -1; grid-template-columns: repeat(5,minmax(0,1fr)); gap: 3px; padding: 10px 0 7px }
  .rail nav a { padding: 8px 4px; text-align: center; font-size: .9rem }
  .rail nav a[aria-current="page"] { box-shadow: inset 0 -2px var(--green) }
  main { margin: 0; padding: 22px 14px 40px }
  .mast { align-items: flex-start; margin-bottom: 14px; gap: 9px }
  .mast .button { min-height: 37px; padding: 6px 9px; font-size: .8rem }
  .subtitle { margin-top: 5px; font-size: .79rem }
  .metric-grid { gap: 8px }
  .metric { min-height: 118px; padding: 12px }
  .metric-label, .metric .muted { font-size: .78rem }
  .metric-value { font-size: clamp(1.28rem, 5vw, 1.9rem) }
  .overview-grid { grid-template-columns: minmax(0,1fr) }
  .entry { column-gap: 8px }
  .panel { padding: 16px 14px }
  .monthly-trend .panel-heading { align-items: center }
  .monthly-trend select { min-height: 44px }
  .trend-history, .trend-recent { padding: 10px }
  .trend-legend { column-gap: 10px }
  .trend-table { font-size: .81rem }
  .trend-table th, .trend-table td { padding: 6px 5px }
  .trend-category, .trend-bill-filter .button { min-height: 44px }
  .classification-card { padding: 11px }
  .classification-batch-main { grid-template-columns: minmax(0, 1fr) }
  .classification-batch-main select { min-height: 44px }
  .classification-batch-footer .button { min-height: 44px }
  .classification-actions .button, .category-choices .button { min-height: 44px }
  .reimbursement .button, .transaction-actions .button, .reimbursement-controls input,
  .reimbursement-controls select { min-height: 44px }
}
`;
