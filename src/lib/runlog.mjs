/**
 * run 台账（铁律一：可重放）
 * 每条下游产物都带 run_id；run 表记录模型/prompt/本体版本/参数/成本。
 */
import { makeRunId, nowIso } from './util.mjs';

export function startRun(db, { stage, model = null, promptVer = null, ontologyVer = null, params = null, docScope = null }) {
  const run_id = makeRunId(stage);
  db.prepare(
    `INSERT INTO run(run_id,stage,model,prompt_ver,ontology_ver,params_json,doc_scope,started_at,status)
     VALUES(?,?,?,?,?,?,?,?,'running')`,
  ).run(
    run_id,
    stage,
    model,
    promptVer,
    ontologyVer,
    params ? JSON.stringify(params) : null,
    docScope,
    nowIso(),
  );
  return run_id;
}

export function endRun(db, runId, { status = 'ok', tokensIn = 0, tokensOut = 0, costUsd = 0, error = null } = {}) {
  db.prepare(
    `UPDATE run SET ended_at=?, status=?, tokens_in=?, tokens_out=?, cost_usd=?, error=? WHERE run_id=?`,
  ).run(nowIso(), status, tokensIn, tokensOut, costUsd, error, runId);
}

export async function withRun(db, meta, fn) {
  const runId = startRun(db, meta);
  try {
    const r = await fn(runId);
    endRun(db, runId, {
      status: r?.status || 'ok',
      tokensIn: r?.tokensIn || 0,
      tokensOut: r?.tokensOut || 0,
      costUsd: r?.costUsd || 0,
      error: r?.error || null,
    });
    return r;
  } catch (e) {
    endRun(db, runId, { status: 'failed', error: e.message });
    throw e;
  }
}