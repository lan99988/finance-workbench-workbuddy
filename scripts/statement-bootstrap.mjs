import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { getFeishuToken } from '../src/auth.mjs';
import { client, FeishuError, SIX_TABLE_SCHEMAS } from '../src/feishu.mjs';
import { STATEMENT_TABLES } from '../src/statement-store.mjs';

const validTableId = id => typeof id === 'string' && /^tbl[A-Za-z0-9]+$/.test(id);
const statementNames = new Set(STATEMENT_TABLES.map(({ name }) => name));
const factNames = new Set(SIX_TABLE_SCHEMAS.flatMap(({ key, name }) => [key, name]));

function factBindings(raw) {
  if (!raw) return new Set();
  let bindings;
  try {
    bindings = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch {
    throw new TypeError('无法解析 FEISHU_TABLE_IDS 以核对隔离 Base');
  }
  if (!bindings || typeof bindings !== 'object' || Array.isArray(bindings)) {
    throw new TypeError('FEISHU_TABLE_IDS 须为表绑定对象');
  }
  return new Set(Object.values(bindings));
}

function validateTables(tables) {
  if (!Array.isArray(tables) || tables.some(table =>
    !validTableId(table?.table_id) || typeof table.name !== 'string' || !table.name) ||
    new Set(tables.map(table => table.table_id)).size !== tables.length) {
    throw new FeishuError('protocol', '飞书表目录无效或含重复表 ID');
  }
}

/** Catalog entries use Feishu table metadata plus a fields array. */
export function planStatementMigration(catalog = []) {
  validateTables(catalog);
  const changes = [];
  const conflicts = [];
  const table_ids = {};
  for (const { key, name, fields } of STATEMENT_TABLES) {
    const matches = catalog.filter(table => table.name === name);
    if (matches.length > 1) {
      conflicts.push({ table: key, reason: 'duplicate_table_name' });
      continue;
    }
    const current = matches[0];
    if (!current) {
      changes.push({ action: 'create_table', table: key, name, fields });
      continue;
    }
    const { table_id, fields: currentFields } = current;
    if (!Array.isArray(currentFields) || currentFields.some(field =>
      typeof field?.field_name !== 'string' || !Number.isInteger(field.type))) {
      throw new FeishuError('protocol', '飞书字段目录无效');
    }
    table_ids[key] = table_id;
    for (const field of fields) {
      const matches = currentFields.filter(existing => existing.field_name === field.field_name);
      if (matches.length === 0) {
        changes.push({ action: 'add_field', table: key, table_id, field });
      } else if (matches.length > 1 || matches[0].type !== field.type) {
        conflicts.push({
          table: key, table_id, field: field.field_name, expected_type: field.type,
          actual_types: matches.map(match => match.type),
          reason: matches.length > 1 ? 'duplicate_field_name' : 'field_type_mismatch',
        });
      }
    }
  }
  return { changes, conflicts, table_ids };
}

async function listCatalogEntries(api, path) {
  const params = new URLSearchParams({ page_size: '100' });
  const entries = [];
  const seen = new Set();
  while (true) {
    const { items, has_more, page_token, total } = await api.request(`${path}?${params}`);
    if (items == null && total === 0 && has_more === false && !params.has('page_token')) return entries;
    if (!Array.isArray(items) || typeof has_more !== 'boolean') {
      throw new FeishuError('protocol', '飞书目录分页响应无效');
    }
    entries.push(...items);
    if (!has_more) return entries;
    if (typeof page_token !== 'string' || !page_token || seen.has(page_token)) {
      throw new FeishuError('protocol', '飞书目录分页游标无效');
    }
    seen.add(page_token);
    params.set('page_token', page_token);
  }
}

async function readCatalog(api, protectedIds, financeBase = false) {
  const tables = await listCatalogEntries(api, api.tablesPath);
  validateTables(tables);
  if (protectedIds && tables.some(table => financeBase
    ? statementNames.has(table.name) && protectedIds.has(table.table_id)
    : factNames.has(table.name) || protectedIds.has(table.table_id))) {
    throw new TypeError(financeBase?'账单目标表与旧事实表绑定冲突':'目标 Base 含有旧事实表，请指定隔离 Base');
  }
  const catalog = [];
  for (const table of tables.filter(({ name }) => statementNames.has(name))) {
    const fields = await listCatalogEntries(api, `${api.tablesPath}/${table.table_id}/fields`);
    catalog.push({ ...table, fields });
  }
  return catalog;
}

async function applyChange(api, change) {
  if (change.action === 'create_table') {
    const { table_id } = await api.request(api.tablesPath, {
      method: 'POST',
      json: { table: { name: change.name, fields: change.fields } },
    });
    if (!validTableId(table_id)) throw new FeishuError('unknown', '飞书未确认新账单表 ID');
  } else {
    const { field } = await api.request(`${api.tablesPath}/${change.table_id}/fields`, {
      method: 'POST', json: change.field,
    });
    if (field?.field_name !== change.field.field_name || field.type !== change.field.type ||
        typeof field.field_id !== 'string' || !field.field_id) {
      throw new FeishuError('unknown', '飞书未确认新账单字段');
    }
  }
}

/** Apply only planned changes. The live Base requires an explicit flag. */
export async function bootstrapStatement({
  env = process.env, execute = false, financeBase = false, baseToken, fetchImpl = env.FINANCE_FETCH || fetch,
} = {}) {
  const applying = execute === true;
  if (baseToken === undefined) {
    if (applying) throw new TypeError('执行迁移须通过 --base-token 显式指定隔离 Base');
    return { status: 'plan', ...planStatementMigration() };
  }
  if (typeof baseToken !== 'string' || !/^[A-Za-z0-9_-]+$/.test(baseToken)) {
    throw new TypeError('--base-token 须为有效 Base 标识');
  }
  if (financeBase && baseToken !== env.FEISHU_APP_TOKEN) {
    throw new TypeError('--finance-base 必须与已配置的 FEISHU_APP_TOKEN 一致');
  }
  if (applying && !financeBase && baseToken === env.FEISHU_APP_TOKEN) {
    throw new TypeError('目标是当前财务 Base，请指定隔离 Base');
  }
  const protectedIds = applying ? factBindings(env.FEISHU_TABLE_IDS) : null;
  const api = client({
    appToken: baseToken,
    getToken: () => getFeishuToken(env, env.OWNER_ID),
    fetchImpl,
  });
  const plan = planStatementMigration(await readCatalog(api, protectedIds, financeBase));
  if (!applying) return { status: 'plan', ...plan };
  if (plan.conflicts.length) {
    throw Object.assign(new Error('账单表结构冲突，迁移未执行'), { conflicts: plan.conflicts });
  }
  if (!plan.changes.length) return { status: 'succeeded', ...plan };
  for (const change of plan.changes) await applyChange(api, change);
  const verified = planStatementMigration(await readCatalog(api, protectedIds, financeBase));
  if (verified.changes.length || verified.conflicts.length) {
    throw new FeishuError('unknown', '账单表结构尚未通过写后核对');
  }
  return { status: 'succeeded', ...plan, table_ids: verified.table_ids };
}

const usage = [
  '用法：node scripts/statement-bootstrap.mjs [--base-token BASE] [--finance-base] [--execute]',
  '默认输出结构差异。指定 Base 时，使用 OWNER_ID 和 FEISHU_ACCESS_TOKEN 读取目录。',
  '执行须提供 --execute 和 --base-token；现有主账须另加 --finance-base。',
].join('\n');

async function main(args) {
  let values;
  try {
    ({ values } = parseArgs({
      args,
      options: { 'base-token': { type: 'string' }, 'finance-base': { type: 'boolean' }, execute: { type: 'boolean' }, help: { type: 'boolean' } },
    }));
  } catch {
    console.error(usage);
    process.exitCode = 1;
    return;
  }
  if (values.help) {
    console.log(usage);
    return;
  }
  try {
    console.log(JSON.stringify(await bootstrapStatement({
      baseToken: values['base-token'], financeBase: values['finance-base'], execute: values.execute,
    }), null, 2));
  } catch (error) {
    console.error(JSON.stringify({
      status: error.kind === 'unknown' ? 'unknown' : 'failed',
      message: error.message,
      ...(error.conflicts ? { conflicts: error.conflicts } : {}),
    }));
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main(process.argv.slice(2));
}
