const leaseMs = 60_000;
const safeState = row => row ? {
  status:row.status, request_id:row.request_id, phase:row.phase, updated_at:row.updated_at
} : {status:'not_found'};

export async function projectionStatus(env, user, kind, requestId) {
  if (!env.DB) return {status:'setup_required'};
  const row = requestId === undefined
    ? await env.DB.prepare(`SELECT request_id,status,phase,updated_at FROM finance_projection_jobs
       WHERE user_id=? AND kind=? ORDER BY (status='unknown') DESC,updated_at DESC LIMIT 1`).bind(user,kind).first()
    : await env.DB.prepare(`SELECT request_id,status,phase,updated_at FROM finance_projection_jobs
       WHERE user_id=? AND kind=? AND request_id=?`).bind(user,kind,requestId).first();
  return safeState(row);
}

export async function enqueueProjection(env, user, kind, requestId) {
  if (!env.DB) return {status:'setup_required'};
  await env.DB.prepare(`INSERT INTO finance_projection_jobs(user_id,kind,request_id,status,updated_at)
    VALUES(?,?,?,'queued',?) ON CONFLICT(user_id,kind,request_id) DO NOTHING`).bind(user,kind,requestId,Date.now()).run();
  return projectionStatus(env,user,kind,requestId);
}

export async function runProjection(env, user, kind, requestId, project, {resumeDisplay=false}={}) {
  const now = Date.now(), token = crypto.randomUUID();
  const allowResume = kind==='display'&&resumeDisplay ? 1 : 0;
  await env.DB.prepare(`UPDATE finance_projection_jobs
    SET status=CASE WHEN phase='read' THEN 'queued' ELSE 'unknown' END,token=NULL
    WHERE user_id=? AND kind=? AND status='running' AND lease_until<=?`).bind(user,kind,now).run();
  const claimed = await env.DB.prepare(`UPDATE finance_projection_jobs
    SET status='running',phase='read',token=?,lease_until=?,updated_at=?
    WHERE user_id=? AND kind=? AND request_id=?
    AND (status IN ('queued','in_progress') OR (?=1 AND (status='failed' OR (status='unknown' AND updated_at<=?))))
    AND NOT EXISTS (SELECT 1 FROM finance_projection_jobs WHERE user_id=? AND kind=? AND request_id<>? AND status IN ('running','unknown'))`)
    .bind(token,now+leaseMs,now,user,kind,requestId,allowResume,now-leaseMs,user,kind,requestId).run();
  if (!claimed.meta?.changes) return projectionStatus(env,user,kind,requestId);
  let dispatched = false;
  const beforeWrite = async phase => {
    const at = Date.now();
    const result = await env.DB.prepare(`UPDATE finance_projection_jobs SET phase=?,lease_until=?,updated_at=?
      WHERE user_id=? AND kind=? AND request_id=? AND token=? AND status='running' AND lease_until>?`)
      .bind(phase||'write',at+leaseMs,at,user,kind,requestId,token,at).run();
    dispatched ||= Boolean(result.meta?.changes);
    return Boolean(result.meta?.changes);
  };
  let result;
  try {
    result = await project({beforeWrite});
    if(result.status==='unknown'&&!dispatched)result={...result,status:'failed'};
  } catch {
    result = {status:dispatched?'unknown':'failed'};
  }
  await env.DB.prepare(`UPDATE finance_projection_jobs SET status=?,token=NULL,lease_until=0,updated_at=?
    WHERE user_id=? AND kind=? AND request_id=? AND token=?`)
    .bind(result.status,Date.now(),user,kind,requestId,token).run();
  return {...result,request_id:requestId};
}

// Take one more queued display refresh after the current attempt finishes.
export async function nextDisplayProjection(env,user) {
  const row = await env.DB.prepare(`SELECT request_id FROM finance_projection_jobs
    WHERE user_id=? AND kind='display' AND status='queued'
    ORDER BY updated_at,request_id LIMIT 1`).bind(user).first();
  return row?.request_id;
}
