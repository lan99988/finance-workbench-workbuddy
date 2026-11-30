const LEASE_MS = 60_000;
const WAIT_MS = 10_000;
const POLL_MS = 200;

const changed = result => Boolean(result.meta?.changes);
const permitted = (env, user) => typeof user === 'string' && Boolean(user) && (!env.OWNER_ID || env.OWNER_ID === user);
const validRequest = value => typeof value === 'string' && Boolean(value.trim()) && value === value.trim() && value.length <= 200 && !/[\u0000-\u001f]/.test(value);
const unavailable = () => ({status:'setup_required',message:'持久化防重存储尚未初始化，未执行写入。'});
const invalid = () => ({status:'failed',code:'invalid_request_id',message:'需要稳定的请求号。'});
const forbidden = () => ({status:'failed',code:'forbidden',message:'当前用户无权访问该写入任务。'});
const readGuard = (db, user) => db.prepare('SELECT * FROM finance_write_guards WHERE user_id=?').bind(user).first();
const live = (row, now = Date.now()) => row.status === 'running' && row.fence !== null && row.lease_until > now;
const reclaimable = row => row.status === 'running' && row.fence !== null && !live(row) &&
  row.phase === null && row.checkpoint_json === null;

function publicGuard(row) {
  const checkpoint = row.checkpoint_json ? JSON.parse(row.checkpoint_json) : null;
  const scope=checkpoint?.scope;
  const ready=row.status==='in_progress'&&row.phase==='classification_ready'&&checkpoint?.state==='prepared';
  return {
    request_id:row.request_id, tool:row.tool ?? null, phase:row.phase ?? null,
    status:live(row) ? 'running' : ready ? 'in_progress' : 'unknown',
    ...(ready?{progress:checkpoint.evidence}:{}),
    lease_until:row.lease_until || null, updated_at:row.updated_at || null,
    ...(scope?.request_id !== row.request_id && scope ? { checkpoint_request_id:scope.request_id, checkpoint_tool:scope.tool } : {}),
  };
}

function blocked(requestId, row) {
  const blocker = publicGuard(row);
  const same = requestId === row.request_id;
  if (blocker.status === 'in_progress') {
    return same?{...blocker,blocker}:{status:'busy',state:'not_started',request_id:requestId,blocker,
      message:'上一个分类批次正在分段处理，本请求尚未开始。'};
  }
  if (blocker.status === 'running') {
    return {
      status:'busy', state:same ? 'in_progress' : 'not_started', request_id:requestId, blocker,
      message:same ? '原请求仍在处理，请按原请求号查询状态。' : '上一笔写入仍在处理，本请求尚未开始。',
    };
  }
  return {
    status:'unknown', state:same ? 'unresolved' : 'not_started', request_id:row.request_id,
    ...(same ? {} : {attempted_request_id:requestId}), blocker,
    message:'请查询并核对原请求编号，保留原写入进度。',
  };
}

function fenceLost() {
  return Object.assign(new Error('写入租约已失效，请查询原请求。'), {
    code:'write_fence_lost', kind:'unknown', status:'unknown', safeMessage:'写入租约已失效，请查询原请求。',
  });
}

async function verifyWithin(verify,blocker,remaining) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(()=>verify(blocker)),
      new Promise(resolve=>{timer=setTimeout(()=>resolve(null),remaining);}),
    ]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function writeContext(db, user, requestId, tool, fence, scope = {request_id:requestId, tool}) {
  async function update(phase, evidence, state) {
    const now = Date.now();
    const owner = [user, requestId, fence, now];
    if (!state) {
      const result = await db.prepare("UPDATE finance_write_guards SET lease_until=?,updated_at=? WHERE user_id=? AND request_id=? AND fence=? AND status='running' AND lease_until>?")
        .bind(now + LEASE_MS, now, ...owner).run();
      if (!changed(result)) throw fenceLost();
      return true;
    }
    if (typeof phase !== 'string' || !/^[a-zA-Z0-9_.:-]{1,100}$/.test(phase)) throw new TypeError('Invalid checkpoint phase');
    const checkpoint = JSON.stringify({state, scope, evidence});
    const condition = state === 'confirmed'
      ? "phase=? AND json_extract(checkpoint_json,'$.state')='sent' AND json_extract(checkpoint_json,'$.scope.request_id')=? AND json_extract(checkpoint_json,'$.scope.tool')=?"
      : "COALESCE(json_extract(checkpoint_json,'$.state'),'')<>'sent'";
    const result = await db.prepare(`UPDATE finance_write_guards SET phase=?,checkpoint_json=?,lease_until=?,updated_at=? WHERE user_id=? AND request_id=? AND fence=? AND status='running' AND lease_until>? AND ${condition}`)
      .bind(phase, checkpoint, now + LEASE_MS, now, ...owner, ...(state === 'confirmed' ? [phase, scope.request_id, scope.tool] : [])).run();
    if (!changed(result)) throw fenceLost();
    return true;
  }
  return Object.freeze({
    user_id:user, ...scope, fence,
    scope:(childTool, childRequestId) => {
      if (typeof childTool !== 'string' || !childTool || !validRequest(childRequestId)) throw new TypeError('Invalid write scope');
      return writeContext(db, user, requestId, tool, fence, {request_id:childRequestId,tool:childTool});
    },
    assertOwned:() => update(),
    checkpoint:(phase, evidence = {}) => update(phase, evidence, 'prepared'),
    beforeWrite:(phase, evidence = {}) => update(phase, evidence, 'sent'),
    confirmWrite:(phase, evidence = {}) => update(phase, evidence, 'confirmed'),
  });
}

async function finalize(db, context, out, error) {
  const scope = [context.user_id, context.request_id, context.fence];
  if(out?.status==='in_progress'&&out.phase==='classification_ready'){
    const result=await db.prepare(`UPDATE finance_write_guards SET status='in_progress',lease_until=0,updated_at=?
      WHERE user_id=? AND request_id=? AND fence=? AND status='running' AND phase='classification_ready'
      AND json_extract(checkpoint_json,'$.state')='prepared'`).bind(Date.now(),...scope).run();
    if(changed(result))return false;
    return true;
  }
  // An unconfirmed dispatch remains durable even when the callback reports a
  // definite failure or returns a result out of order.
  const sent = "json_extract(checkpoint_json,'$.state')='sent'";
  const reportedUnknown = (out?.status === 'unknown' && out.state !== 'not_started') ||
    error?.kind === 'unknown' || error?.status === 'unknown';
  const failed = Boolean(error) || ['failed','setup_required'].includes(out?.status);
  const unknown = reportedUnknown ? '1' : failed ? `(${sent} OR (phase IS NOT NULL AND phase<>'legacy'))` : sent;
  const r = await db.prepare(`UPDATE finance_write_guards SET status='unknown',lease_until=0,updated_at=? WHERE user_id=? AND request_id=? AND fence=? AND (${unknown})`)
    .bind(Date.now(), ...scope).run();
  if (changed(r)) return true;
  await db.prepare('DELETE FROM finance_write_guards WHERE user_id=? AND request_id=? AND fence=?').bind(...scope).run();
  return false;
}

async function runOwned(db, context, fn) {
  let out;
  try {
    out = await fn(context);
  } catch (error) {
    await finalize(db, context, null, error);
    throw error;
  }
  const retained = await finalize(db, context, out);
  if (retained && out?.status !== 'unknown') {
    const row = await readGuard(db, context.user_id);
    if (row?.fence === context.fence) return blocked(context.request_id, row);
    return {status:'unknown',request_id:context.request_id,code:'write_outcome_unverified'};
  }
  return out;
}

async function claimGuard(db,user,requestId,tool,phase,fence) {
  const now=Date.now();
  const result=await db.prepare(`
    INSERT INTO finance_write_guards(user_id,request_id,status,tool,phase,fence,lease_until,updated_at)
    VALUES(?,?,'running',?,?,?,?,?)
    ON CONFLICT(user_id) DO UPDATE SET request_id=excluded.request_id,status='running',tool=excluded.tool,
      phase=excluded.phase,checkpoint_json=NULL,fence=excluded.fence,lease_until=excluded.lease_until,updated_at=excluded.updated_at
    WHERE finance_write_guards.status='running' AND finance_write_guards.fence IS NOT NULL
      AND finance_write_guards.lease_until<=excluded.updated_at AND finance_write_guards.phase IS NULL
      AND finance_write_guards.checkpoint_json IS NULL
  `).bind(user,requestId,tool,phase,fence,now+LEASE_MS,now).run();
  return changed(result);
}

/** Serializes writes per owner across Workers. Each upstream dispatch must use its fence. */
export async function guardedCall(env, user, name, args, fn) {
  if (name.startsWith('get_')) return fn();
  if (!permitted(env, user)) return forbidden();
  if (!env.DB) return unavailable();
  const requestId = args?.request_id;
  if (!validRequest(requestId)) return invalid();
  const db = env.DB;
  const fence = crypto.randomUUID();
  const phase = fn.length === 0 ? 'legacy' : null;
  const started = performance.now();
  const waitMs = () => Math.min(WAIT_MS, Math.round(performance.now() - started));
  let row, previous, resolvedBlocker, claimRaces = 0;
  while (true) {
    if (!row || reclaimable(row)) {
      if (previous && performance.now()-started>=WAIT_MS) break;
      // A callback that only uses the old contract has no guaranteed fenced
      // business idempotency. Production callbacks take the write context.
      if (previous?.request_id===requestId && phase==='legacy' && !row) {
        return {status:'not_started',state:'not_started',code:'original_finished',request_id:requestId,wait_ms:waitMs(),
          ...(resolvedBlocker?{resolved_blocker:resolvedBlocker}:{}),
          message:'原请求已离开写入锁，请按原请求号查询结果。'};
      }
      if (await claimGuard(db,user,requestId,name,phase,fence)) {
        const wait_ms=waitMs();
        const out=await runOwned(db,writeContext(db,user,requestId,name,fence),fn);
        return previous && out ? {...out,wait_ms,...(resolvedBlocker?{resolved_blocker:resolvedBlocker}:{})} : out;
      }
      row=await readGuard(db,user);
      if (!row || reclaimable(row)) {
        if (++claimRaces>=3) break;
        continue;
      }
    }
    claimRaces=0;
    previous = row;
    const remaining = WAIT_MS - (performance.now() - started);
    if (remaining <= 0) return {...blocked(requestId,row),wait_ms:waitMs()};
    if (!live(row)) {
      if(row.status==='in_progress')return {...blocked(requestId,row),wait_ms:waitMs()};
      if (typeof env.FINANCE_VERIFY_BLOCKER === 'function') {
        const blocker=publicGuard(row);
        const proof=await verifyWithin(env.FINANCE_VERIFY_BLOCKER,blocker,remaining);
        if (await releaseRow(db,row,proof)) {
          resolvedBlocker=blocker;
          row=null;
          continue;
        }
        const current=await readGuard(db,user);
        if (current?.request_id!==row.request_id||current.fence!==row.fence) {
          row=current;
          continue;
        }
      }
      return {...blocked(requestId,row),wait_ms:waitMs()};
    }
    await new Promise(resolve => setTimeout(resolve, Math.min(POLL_MS, remaining)));
    row=await readGuard(db,user);
  }
  return {status:'busy',state:'not_started',request_id:requestId,wait_ms:waitMs(),
    ...(previous?{blocker:publicGuard(previous)}:{}),...(resolvedBlocker?{resolved_blocker:resolvedBlocker}:{}),
    message:'写入等待结束，本请求尚未开始。'};
}

/** Authenticated owner, optionally scoped to an exact request. No lease mutation or checkpoint contents. */
export async function getWriteStatus(env, user, requestId) {
  if (!permitted(env, user)) return forbidden();
  if (requestId !== undefined && !validRequest(requestId)) return invalid();
  if (!env.DB) return unavailable();
  const row = await readGuard(env.DB, user);
  if (requestId === undefined) return row ? publicGuard(row) : {status:'idle'};
  if (row?.request_id !== requestId) {
    return {status:'not_found',request_id:requestId,message:'当前写入锁未观察到此编号，请定向查询原业务台账。'};
  }
  return publicGuard(row);
}

function committedProof(result, requestId) {
  return result?.status === 'succeeded' && result.verified === true && result.commit_confirmed === true && result.request_id === requestId;
}

const matchRow = 'user_id=? AND request_id=? AND fence IS ? AND status=? AND lease_until=? AND updated_at=? AND checkpoint_json IS ?';
const rowIdentity = row => [row.user_id,row.request_id,row.fence,row.status,row.lease_until,row.updated_at,row.checkpoint_json];

/** Server-only: verify a snapshot, then acquire its inactive fence by CAS before resuming. */
export async function reconcileWriteGuard(env,user,requestId,inspect) {
  if (!permitted(env,user)) return forbidden();
  if (!validRequest(requestId)) return invalid();
  if (!env.DB) return unavailable();
  const db = env.DB, row = await readGuard(db,user);
  if (!row || row.request_id !== requestId) return {status:'not_found',request_id:requestId};
  if (live(row)) return blocked(requestId,row);
  const checkpoint = row.checkpoint_json && JSON.parse(row.checkpoint_json);
  const {result,resume} = await inspect({tool:row.tool,phase:row.phase,checkpoint});
  if (!resume) return result;
  const now = Date.now(), fence = crypto.randomUUID();
  const confirmed = checkpoint?.state==='sent' ? JSON.stringify({...checkpoint,state:'confirmed'}) : row.checkpoint_json;
  const claim = await db.prepare(`
    UPDATE finance_write_guards SET status='running',fence=?,lease_until=?,updated_at=?,checkpoint_json=?
    WHERE ${matchRow}
  `).bind(fence,now+LEASE_MS,now,confirmed,...rowIdentity(row)).run();
  if (!changed(claim)) {
    const current = await readGuard(db,user);
    return current ? blocked(requestId,current) : {status:'not_found',request_id:requestId};
  }
  return runOwned(db,writeContext(db,user,requestId,row.tool,fence),resume);
}

/** Only call with server-verified evidence. A live fence cannot be released. */
export async function releaseVerifiedGuard(env, user, requestId, result) {
  if (!env.DB || !permitted(env, user) || !validRequest(requestId) || !committedProof(result, requestId)) return {released:false};
  const row = await readGuard(env.DB, user);
  return {released:row?.request_id===requestId && await releaseRow(env.DB,row,result)};
}

async function releaseRow(db,row,result) {
  if (!committedProof(result,row.request_id)||live(row)) return false;
  if (row.tool && result.tool && row.tool !== result.tool) return false;
  const checkpoint = row.checkpoint_json && JSON.parse(row.checkpoint_json);
  if (checkpoint?.state === 'sent' && checkpoint.scope?.request_id !== row.request_id) return false;
  const r = await db.prepare(`DELETE FROM finance_write_guards WHERE ${matchRow}`).bind(...rowIdentity(row)).run();
  return changed(r);
}
export async function ownsWriteGuard(env, user, requestId) {
  if (!env.DB) return true; // Direct service unit tests use no persistent guard.
  const context = env.FINANCE_WRITE_CONTEXT;
  const row = await readGuard(env.DB, user);
  return row?.request_id === requestId && live(row) && (!context || context.fence === row.fence);
}
