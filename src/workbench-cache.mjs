import {shanghaiToday} from './calendar.mjs';
import {getWorkbench, getWorkbenchFinanceSnapshot, normalizeWorkbenchMonth, selectWorkbenchFinanceViews,
  WORKBENCH_SECTIONS, workbenchFailure} from './workbench-data.mjs';

const groups = ['finance', 'items', 'plans'];
const financeSections = WORKBENCH_SECTIONS.slice(0, 3);
const ttlMs = 120_000;
const leaseMs = 60_000;
const joinDelaysMs = [0, 100, 200, 400, 800, 1000, 1000, 1000];
const localStores = new WeakMap();
const groupTable = 'finance_workbench_groups';
const pageTable = 'finance_workbench_pages';
const stateColumns = 'cache_group, generation, snapshot_generation, refreshed_at, source_day, refresh_until, binding_key';

function accessFailure(env, user) {
  if (!env.OWNER_ID) return workbenchFailure('setup_required');
  if (user !== env.OWNER_ID) return {status: 'forbidden', message: '当前账户无法查看这份私人台账。'};
}

async function authorization(env, user) {
  const connection = env.DB
    ? await env.DB.prepare('SELECT ciphertext, refresh_status FROM finance_connections WHERE user_id = ?').bind(user).first()
    : null;
  if (connection) return connection.refresh_status !== 'unknown' && env.TOKEN_ENCRYPTION_KEY
    ? ['oauth', connection.ciphertext, env.TOKEN_ENCRYPTION_KEY, env.FEISHU_CLIENT_ID] : null;
  return env.FEISHU_ACCESS_TOKEN ? ['token', env.FEISHU_ACCESS_TOKEN] : null;
}

async function bindingKey(env, group, credential) {
  if (!credential || !env.FEISHU_APP_TOKEN) return null;
  try {
    const tables = JSON.parse(group === 'finance' ? env.FEISHU_TABLE_IDS : env.FINANCE_LIFE_TABLE_IDS);
    const entries = Object.entries(tables).sort(([a], [b]) => a.localeCompare(b));
    if (!entries.length) return null;
    const snapshotVersion = group === 'finance' ? 3 : 2;
    const material = JSON.stringify([snapshotVersion, env.FEISHU_APP_TOKEN, env.FEISHU_BASE_URL, entries, credential]);
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(material));
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  } catch {
    return null;
  }
}

function metadata(row, now, today, binding = row?.binding_key) {
  const generation = row?.generation ?? 0;
  const matches = Boolean(binding && row?.binding_key === binding);
  const snapshot_generation = matches ? row.snapshot_generation ?? null : null;
  return {
    generation, snapshot_generation,
    refreshed_at: snapshot_generation === null ? null : new Date(row.refreshed_at).toISOString(),
    stale: snapshot_generation !== generation || row?.source_day !== today || now - row.refreshed_at >= ttlMs,
    refreshing: matches && row.refresh_until > now
  };
}

function d1Store(db, user) {
  const bind = (sql, ...args) => db.prepare(sql).bind(...args);
  const fence = `EXISTS (SELECT 1 FROM ${groupTable}
    WHERE user_id = ? AND cache_group = ? AND generation = ? AND refresh_token = ?)`;
  return {
    async read(group, period, binding) {
      const readable = 'g.binding_key = ? AND g.snapshot_generation IS NOT NULL';
      return bind(`
        SELECT g.generation, g.snapshot_generation, g.refreshed_at, g.source_day, g.refresh_until, g.binding_key,
          COALESCE(p.period, '') AS period, COALESCE(p.payload, fallback.payload) AS payload,
          json_extract(current.payload, '$.assets') AS current_assets
        FROM ${groupTable} g
        LEFT JOIN ${pageTable} p ON p.user_id = g.user_id AND p.cache_group = g.cache_group AND p.period = ?
          AND ${readable}
        LEFT JOIN ${pageTable} fallback ON fallback.user_id = g.user_id AND fallback.cache_group = g.cache_group
          AND fallback.period = '' AND p.period IS NULL AND ${readable}
        LEFT JOIN ${pageTable} current ON current.user_id = g.user_id AND current.cache_group = g.cache_group
          AND g.cache_group = 'finance' AND current.period = substr(g.source_day, 1, 7) AND ${readable}
        WHERE g.user_id = ? AND g.cache_group = ?
      `, period, binding, binding, binding, user, group).first();
    },
    async state() {
      const result = await bind(`SELECT ${stateColumns} FROM ${groupTable} WHERE user_id = ?`, user).all();
      return new Map(result.results.map(row => [row.cache_group, row]));
    },
    async claim(group, generation, binding, token, now) {
      return bind(`
        INSERT INTO ${groupTable} (user_id, cache_group, binding_key, refresh_token, refresh_until) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (user_id, cache_group) DO UPDATE SET
          generation = generation + CASE WHEN binding_key IS NOT NULL AND binding_key <> excluded.binding_key THEN 1 ELSE 0 END,
          snapshot_generation = CASE WHEN binding_key = excluded.binding_key THEN snapshot_generation END,
          refreshed_at = CASE WHEN binding_key = excluded.binding_key THEN refreshed_at END,
          source_day = CASE WHEN binding_key = excluded.binding_key THEN source_day END,
          binding_key = excluded.binding_key,
          refresh_token = excluded.refresh_token, refresh_until = excluded.refresh_until
        WHERE generation = ? AND (binding_key IS NOT excluded.binding_key OR refresh_until <= ?)
        RETURNING generation
      `, user, group, binding, token, now + leaseMs, generation, now).first();
    },
    async release(group, generation, token) {
      await bind(`UPDATE ${groupTable} SET refresh_token = NULL, refresh_until = 0
        WHERE user_id = ? AND cache_group = ? AND generation = ? AND refresh_token = ?`,
      user, group, generation, token).run();
    },
    async publish(group, generation, token, sourceDay, refreshedAt, pages) {
      // D1 batch is atomic. The generation remains unchanged while every page
      // checks it, then advances in the final statement with the shared metadata.
      const guard = [user, group, generation, token];
      const statements = [
        bind(`DELETE FROM ${pageTable} WHERE user_id = ? AND cache_group = ? AND ${fence}`, user, group, ...guard)
      ];
      for (const [period, payload] of pages) {
        statements.push(bind(`INSERT INTO ${pageTable} (user_id, cache_group, period, payload)
          SELECT ?, ?, ?, ? WHERE ${fence}`, user, group, period, payload, ...guard));
      }
      statements.push(bind(`
        UPDATE ${groupTable} SET generation = generation + 1, snapshot_generation = generation + 1,
          refreshed_at = ?, source_day = ?, refresh_token = NULL, refresh_until = 0
        WHERE user_id = ? AND cache_group = ? AND generation = ? AND refresh_token = ?
      `, refreshedAt, sourceDay, ...guard));
      const result = await db.batch(statements);
      return Boolean(result.at(-1)?.meta?.changes);
    },
    async invalidate(selected) {
      await db.batch(selected.map(group => bind(`
        INSERT INTO ${groupTable} (user_id, cache_group, generation) VALUES (?, ?, 1)
        ON CONFLICT (user_id, cache_group) DO UPDATE SET
          generation = generation + 1, refresh_token = NULL, refresh_until = 0
      `, user, group)));
    }
  };
}

function localStore(env, user) {
  if (!localStores.has(env)) localStores.set(env, new Map());
  const users = localStores.get(env);
  if (!users.has(user)) users.set(user, new Map());
  const entries = users.get(user);
  return {
    async read(group, requestedPeriod, binding) {
      const row = entries.get(group);
      if (!row || row.binding_key !== binding || row.snapshot_generation == null) return row;
      return {...row, ...readPages(row.pages, row.source_day, group, requestedPeriod)};
    },
    async state() {
      return entries;
    },
    async claim(group, generation, binding, token, now) {
      const row = entries.get(group) ?? {generation: 0};
      const matches = row.binding_key === binding;
      if (row.generation !== generation || (matches && row.refresh_until > now)) return null;
      const nextGeneration = row.binding_key && !matches ? generation + 1 : generation;
      entries.set(group, {...(matches ? row : {}), generation: nextGeneration, binding_key: binding,
        refresh_token: token, refresh_until: now + leaseMs});
      return {generation: nextGeneration};
    },
    async release(group, generation, token) {
      const row = entries.get(group);
      if (row?.generation === generation && row.refresh_token === token) {
        entries.set(group, {...row, refresh_token: null, refresh_until: 0});
      }
    },
    async publish(group, generation, token, sourceDay, refreshedAt, pages) {
      const row = entries.get(group);
      if (row?.generation !== generation || row.refresh_token !== token) return false;
      entries.set(group, {...publishedMetadata(generation, row.binding_key, sourceDay, refreshedAt), pages});
      return true;
    },
    async invalidate(selected) {
      for (const group of selected) {
        const row = entries.get(group);
        entries.set(group, {...row, generation: (row?.generation ?? 0) + 1, refresh_token: null, refresh_until: 0});
      }
    }
  };
}

const workbenchStore = (env, user) => env.DB ? d1Store(env.DB, user) : localStore(env, user);

function publishedMetadata(generation, binding, sourceDay, refreshedAt) {
  return {
    generation: generation + 1, snapshot_generation: generation + 1,
    binding_key: binding, source_day: sourceDay, refreshed_at: refreshedAt, refresh_until: 0
  };
}

function readPages(pages, sourceDay, group, requestedPeriod) {
  if (!pages) return {};
  const period = pages.has(requestedPeriod) ? requestedPeriod : '';
  const current = group === 'finance' ? pages.get(sourceDay.slice(0, 7)) : null;
  return {period, payload: pages.get(period), current_assets: current && JSON.stringify(JSON.parse(current).assets)};
}

async function refreshSnapshot(store, {group, period, generation, binding, env, user}) {
  const token = crypto.randomUUID();
  let claim, saved = false;
  try {
    claim = await store.claim(group, generation, binding, token, Date.now());
    if (!claim) return {};
    const projection = group === 'finance'
      ? await getWorkbenchFinanceSnapshot({env, user})
      : await getWorkbench({section: group, env, user});
    const currentBinding = await bindingKey(env, group, await authorization(env, user));
    if (!currentBinding) return {failure: workbenchFailure('setup_required')};
    if (currentBinding !== binding) return {};
    if (projection.status !== 'completed') return {failure: projection};
    const pages = new Map();
    for (const [key, page] of projection.pages ?? [['', projection]]) pages.set(key, JSON.stringify(page));
    const refreshedAt = Date.now();
    saved = await store.publish(group, claim.generation, token, projection.as_of, refreshedAt, pages);
    if (!saved) return {};
    return {row: {
      ...publishedMetadata(claim.generation, binding, projection.as_of, refreshedAt),
      ...readPages(pages, projection.as_of, group, period)
    }};
  } catch {
    return {failure: workbenchFailure('unavailable')};
  } finally {
    if (claim && !saved) {
      try { await store.release(group, claim.generation, token); } catch { /* A failed release expires. */ }
    }
  }
}

function responseFor(row, section, month, refreshResult) {
  const now = Date.now();
  const {snapshot_generation, refreshed_at, stale, refreshing} = metadata(row, now, shanghaiToday(now));
  const extra = {
    generation: snapshot_generation, refreshed_at, stale: stale || Boolean(refreshResult),
    refreshing: refreshing || refreshResult?.status === 'refreshing',
    ...(refreshResult ? {refresh_status: refreshResult.status, refresh_message: refreshResult.message} : {})
  };
  const page = JSON.parse(row.payload);
  if (section === 'items' || section === 'plans') return {...page, month, ...extra};

  const views = selectWorkbenchFinanceViews(new Map([[row.period, page]]), month);
  if (section !== 'finance') return {...views[section], ...extra};
  const assets = row.current_assets ? JSON.parse(row.current_assets) : views.assets;
  return {
    status: 'completed', section, month, as_of: views.overview.as_of, months: views.overview.months,
    base_url: views.overview.base_url, views: {...views, assets}, ...extra
  };
}

export async function readWorkbench({section = 'overview', month, refresh, env = {}, user, ctx} = {}) {
  const denied = accessFailure(env, user);
  if (denied) return denied;
  if (!['finance', 'state', ...WORKBENCH_SECTIONS].includes(section)) {
    return workbenchFailure('bad_request', '工作台分区无效。');
  }
  const now = Date.now(), today = shanghaiToday(now);
  month = normalizeWorkbenchMonth(month, today);
  if (!month) return workbenchFailure('bad_request', '月份须为有效的 YYYY-MM。');

  const store = workbenchStore(env, user);
  try {
    let credential = await authorization(env, user);
    if (!credential) return workbenchFailure('setup_required');
    if (section === 'state') {
      const state = await store.state();
      const entries = await Promise.all(groups.map(async group =>
        [group, metadata(state.get(group), now, today, await bindingKey(env, group, credential))]));
      return {status: 'completed', groups: Object.fromEntries(entries)};
    }

    const group = financeSections.includes(section) ? 'finance' : section;
    const period = group === 'finance' ? month : '';
    let row, initialSnapshot;
    for (const delay of joinDelaysMs) {
      if (delay) {
        await new Promise(resolve => setTimeout(resolve, delay));
        credential = await authorization(env, user);
      }
      const binding = await bindingKey(env, group, credential);
      if (!binding) return workbenchFailure('setup_required');
      row = await store.read(group, period, binding);
      const checkedAt = Date.now();
      const info = metadata(row, checkedAt, shanghaiToday(checkedAt), binding);
      const refreshInput = {group, period, generation: info.generation, binding, env, user};

      if (!delay) {
        initialSnapshot = info.snapshot_generation;
        if (row?.payload && refresh !== true) {
          if (!info.stale || info.refreshing) return responseFor(row, section, month);
          if (typeof ctx?.waitUntil === 'function') {
            ctx.waitUntil(refreshSnapshot(store, refreshInput));
            return responseFor(row, section, month);
          }
        }
      } else if (row?.payload && info.snapshot_generation !== initialSnapshot && !info.stale) {
        return responseFor(row, section, month);
      }

      if (info.refreshing) continue;
      const result = await refreshSnapshot(store, refreshInput);
      if (result.row) return responseFor(result.row, section, month);
      if (result.failure) return row?.payload && result.failure.status !== 'setup_required'
        ? responseFor(row, section, month, result.failure) : result.failure;
    }
    const pending = {status: 'refreshing', message: '工作台数据正在刷新，请稍后查看。'};
    return row?.payload ? responseFor(row, section, month, pending) : pending;
  } catch {
    return workbenchFailure('unavailable');
  }
}

export async function invalidateWorkbench(env, user, selected) {
  if (accessFailure(env, user)) throw new TypeError('工作台缓存身份无效。');
  const requested = Array.isArray(selected) ? selected : [selected];
  if (requested.some(group => !groups.includes(group))) throw new TypeError('工作台缓存分组无效。');
  if (requested.length) await workbenchStore(env, user).invalidate([...new Set(requested)]);
}
