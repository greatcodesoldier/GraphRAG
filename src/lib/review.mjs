/**
 * 审核队列（方案 §9.3：只审需要的，一眼可判，批量模式）
 * 四类：entity_merge（合并候选）/ edge_low_conf（低置信边）/ schema_miss（本体外的类型）/ doc_classify（自动定级待复核）
 */
import { mergeEntities, markDistinct } from './graph.mjs';
import { color, log, nowIso, table, truncate } from './util.mjs';

const KIND_LABEL = {
  entity_merge: '实体合并候选',
  edge_low_conf: '低置信/单证据边',
  schema_miss: '本体外的类型',
  doc_classify: '自动定级待复核',
};

export function listQueue(v, { kind, status = 'pending', limit = 100 } = {}) {
  const where = ['status = ?'];
  const params = [status];
  if (kind) {
    where.push('kind = ?');
    params.push(kind);
  }
  return v.db
    .prepare(`SELECT * FROM review WHERE ${where.join(' AND ')} ORDER BY created_at DESC LIMIT ?`)
    .all(...params, limit)
    .map((r) => ({ ...r, payload: safeParse(r.payload_json) }));
}

export function queueStats(v) {
  const rows = v.db.prepare('SELECT kind, status, COUNT(*) c FROM review GROUP BY kind, status').all();
  const out = {};
  for (const r of rows) {
    out[r.kind] = out[r.kind] || { pending: 0, approved: 0, rejected: 0, edited: 0 };
    out[r.kind][r.status] = r.c;
  }
  return out;
}

export function printQueue(v, { kind } = {}) {
  const items = listQueue(v, { kind });
  if (!items.length) return log(color.dim('（审核队列是空的 —— 这是好事）'));
  const rows = items.map((r) => ({
    ID: r.item_id,
    类型: KIND_LABEL[r.kind] || r.kind,
    内容: summarize(r),
    时间: r.created_at?.slice(0, 16),
  }));
  log(table(rows));
  log('');
  log(color.dim('通过：kg review --approve <ID>   拒绝：kg review --reject <ID> [--note "原因"]'));
  log(color.dim('（方案建议：每周只审合并候选，其余一律放过——审核成本决定这个库能不能活）'));
}

function summarize(r) {
  const p = r.payload || {};
  if (r.kind === 'entity_merge') return `${p.keepName || p.keepId} ⇄ ${p.dropName || p.dropId}（相似度 ${p.sim ?? '?'}）`;
  if (r.kind === 'edge_low_conf') return `${p.src} —[${p.type}]→ ${p.dst}  ${truncate(p.quote || '', 24)}`;
  if (r.kind === 'schema_miss') return truncate((p.errors || []).join('; '), 60);
  if (r.kind === 'doc_classify') return `${p.title} → ${p.domain}/${p.sensitivity}（${truncate((p.reasons || []).join('；'), 40)}）`;
  return truncate(r.payload_json || '', 60);
}

export function decide(v, { itemId, approve, note }) {
  const item = v.db.prepare('SELECT * FROM review WHERE item_id=?').get(itemId);
  if (!item) return { ok: false, reason: '待审项不存在' };
  const p = safeParse(item.payload_json) || {};
  try {
    if (item.kind === 'entity_merge') {
      if (approve) {
        const r = mergeEntities(v, {
          keepId: p.keepId,
          dropId: p.dropId,
          reason: note || '审核确认合并',
          actor: 'review',
        });
        if (!r.ok) return r;
      } else {
        markDistinct(v, p.keepId, p.dropId, note || '人工判定不是同一实体');
      }
    } else if (item.kind === 'edge_low_conf') {
      if (!approve && p.edge_id) {
        v.db.prepare('DELETE FROM edge_evidence WHERE edge_id=?').run(p.edge_id);
        v.db.prepare('DELETE FROM edge WHERE edge_id=?').run(p.edge_id);
      }
    }
    v.db
      .prepare('UPDATE review SET status=?, reviewer=?, reviewed_at=?, note=? WHERE item_id=?')
      .run(approve ? 'approved' : 'rejected', 'me', nowIso(), note || null, itemId);
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: e.message };
  }
}

function safeParse(s) {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}