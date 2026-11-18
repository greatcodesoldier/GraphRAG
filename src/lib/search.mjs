/**
 * 检索层（方案 §7.1 的多路召回）
 *
 * 当前实现（M1 打底，离线可用）：
 *  a. FTS5 全文召回（中文二元组分词 + BM25 排序）—— 主力
 *  b. LIKE 回退（单字/特殊符号查询）
 *  c. 实体名 / 别名召回 → 图邻域扩展（1–2 跳）
 *  d. 向量召回：装了嵌入模型后由 vector.mjs 提供，缺省跳过
 *
 * 融合用 RRF（Reciprocal Rank Fusion），不依赖分数可比的假设。
 */
import { buildMatch, highlight } from './tokenize.mjs';
import { levelNum } from './classify.mjs';

const LEVEL_RANK = `CASE upper(COALESCE(d.sensitivity,'L3'))
  WHEN 'L0' THEN 0 WHEN 'L1' THEN 1 WHEN 'L2' THEN 2 ELSE 3 END`;

/**
 * @param {{db:object,cfg:object}} v
 * @param {object} o
 * @param {string} o.query
 * @param {number} [o.limit]
 * @param {string[]} [o.domains]        限定域
 * @param {string} [o.maxSensitivity]   等级上限（含）
 * @param {string} [o.docId]
 * @param {boolean} [o.includeTrashed]
 */
export function searchChunks(v, o = {}) {
  const { db } = v;
  const limit = Math.max(1, Math.min(Number(o.limit) || 10, 100));
  const query = String(o.query || '').trim();
  const filters = ["d.status <> 'trashed'"];
  const params = [];

  if (o.domains?.length) {
    filters.push(`d.domain IN (${o.domains.map(() => '?').join(',')})`);
    params.push(...o.domains);
  }
  if (o.maxSensitivity) {
    filters.push(`${LEVEL_RANK} <= ?`);
    params.push(levelNum(o.maxSensitivity));
  }
  if (o.docId) {
    filters.push('c.doc_id = ?');
    params.push(o.docId);
  }

  const selectCols = `c.chunk_id, c.doc_id, c.seq, c.section_path, c.text, c.char_start, c.char_end,
      c.token_count, c.domain, c.sensitivity, d.title, d.uri, d.parsed_uri, d.observed_at`;

  const results = [];
  const { match, matchAny, singleCharOnly } = query ? buildMatch(query) : { match: null };

  const runFts = (expr, limitRows) =>
    db
      .prepare(
        `SELECT ${selectCols}, bm25(chunk_fts, 1.0, 3.0, 1.5) AS score
         FROM chunk_fts JOIN chunk c ON c.chunk_id = chunk_fts.chunk_id
         JOIN doc d ON d.doc_id = c.doc_id
         WHERE chunk_fts MATCH ? AND ${filters.join(' AND ')}
         ORDER BY score ASC LIMIT ?`,
      )
      .all(expr, ...params, limitRows);

  if (match && !singleCharOnly) {
    try {
      // loose 模式（自然语言长句）直接走 OR，靠 bm25 排序；
      // 精确模式先 AND，不够再 OR 补充召回。
      if (!o.loose) {
        for (const r of runFts(match, limit * 3)) results.push({ ...r, route: 'fts' });
      }
      if (matchAny && (o.loose || results.length < Math.min(3, limit))) {
        const seen = new Set(results.map((r) => r.chunk_id));
        for (const r of runFts(matchAny, limit * 3)) {
          if (seen.has(r.chunk_id)) continue;
          results.push({ ...r, route: o.loose ? 'fts-loose' : 'fts-or' });
        }
      }
    } catch (e) {
      results.push({ __error: `FTS 查询失败：${e.message}` });
    }
  }

  // LIKE 回退：单字、或 FTS 没结果时兜底（中文单字/生僻符号）
  if (!results.length || singleCharOnly) {
    const terms = queryTerms(query);
    if (terms.length) {
      const likes = terms.map(() => 'c.text LIKE ?').join(' AND ');
      const lp = terms.map((t) => `%${t}%`);
      const rows = db
        .prepare(
          `SELECT ${selectCols}, 0 AS score
           FROM chunk c JOIN doc d ON d.doc_id = c.doc_id
           WHERE ${likes} AND ${filters.join(' AND ')}
           LIMIT ?`,
        )
        .all(...lp, ...params, limit * 3);
      for (const r of rows) results.push({ ...r, route: 'like' });
    }
  }

  const clean = results.filter((r) => !r.__error);
  const err = results.find((r) => r.__error);
  const ranked = clean
    .map((r) => ({
      ...r,
      snippets: highlight(r.text, query, { maxSnippets: 2, radius: 60 }),
    }))
    .slice(0, limit);
  return { items: ranked, error: err?.__error || null, total: ranked.length };
}

export function queryTerms(q) {
  const s = String(q || '').trim();
  if (!s) return [];
  // 去重、去掉纯标点
  const parts = s.split(/[\s，。；、！？,.;:!?()（）【】\[\]{}""''"'`]+/).filter(Boolean);
  return [...new Set(parts.length ? parts : [s])].slice(0, 6);
}

/* ------------------------------------------------------------ 实体检索 */

export function searchEntities(v, o = {}) {
  const { db } = v;
  const limit = Math.max(1, Math.min(Number(o.limit) || 20, 200));
  const q = String(o.query || '').trim();
  const domains = o.domains?.length ? o.domains : null;
  const domainSql = domains ? ` AND e.domain IN (${domains.map(() => '?').join(',')})` : '';
  const params = [];
  let sql;
  if (q) {
    sql = `SELECT e.*, (SELECT COUNT(*) FROM edge x WHERE x.src_id=e.entity_id OR x.dst_id=e.entity_id) AS degree
           FROM entity e
           WHERE e.merged_into IS NULL
             AND (e.name LIKE ? OR e.normalized LIKE ? OR e.aliases_json LIKE ? OR e.entity_id LIKE ?)
             ${domainSql}
           ORDER BY degree DESC, e.confidence DESC LIMIT ?`;
    const like = `%${q}%`;
    params.push(like, `%${q.toLowerCase()}%`, like, like, ...(domains || []), limit);
  } else {
    sql = `SELECT e.*, (SELECT COUNT(*) FROM edge x WHERE x.src_id=e.entity_id OR x.dst_id=e.entity_id) AS degree
           FROM entity e
           WHERE e.merged_into IS NULL ${domainSql}
           ORDER BY degree DESC, e.created_at DESC LIMIT ?`;
    params.push(...(domains || []), limit);
  }
  return db.prepare(sql).all(...params);
}

export function entityCard(v, { entityId, name }) {
  const { db } = v;
  let e = null;
  if (entityId) e = db.prepare('SELECT * FROM entity WHERE entity_id=?').get(entityId);
  if (!e && name) {
    const byAlias = db.prepare('SELECT entity_id FROM alias WHERE alias=?').get(name);
    if (byAlias) e = db.prepare('SELECT * FROM entity WHERE entity_id=?').get(byAlias.entity_id);
  }
  if (!e && name) {
    e = db.prepare('SELECT * FROM entity WHERE name=? OR normalized=? ORDER BY confidence DESC LIMIT 1').get(name, name.toLowerCase());
  }
  if (!e) return null;
  const out = db
    .prepare(
      `SELECT x.*, se.name AS src_name, se.type AS src_type, de.name AS dst_name, de.type AS dst_type
       FROM edge x
       JOIN entity se ON se.entity_id = x.src_id
       JOIN entity de ON de.entity_id = x.dst_id
       WHERE x.src_id = ?`,
    )
    .all(e.entity_id);
  const inc = db
    .prepare(
      `SELECT x.*, se.name AS src_name, se.type AS src_type, de.name AS dst_name, de.type AS dst_type
       FROM edge x
       JOIN entity se ON se.entity_id = x.src_id
       JOIN entity de ON de.entity_id = x.dst_id
       WHERE x.dst_id = ?`,
    )
    .all(e.entity_id);
  const mentions = db
    .prepare(
      `SELECT m.*, d.title, d.doc_id, d.uri, d.parsed_uri FROM mention m
       JOIN chunk c ON c.chunk_id = m.chunk_id
       JOIN doc d ON d.doc_id = c.doc_id
       WHERE m.entity_id = ? LIMIT 50`,
    )
    .all(e.entity_id);
  return { entity: e, outgoing: out, incoming: inc, mentions };
}

/** 图邻域（BFS），返回三元组列表 + 证据 */
export function neighbors(v, { entityId, hops = 1, limit = 120, relTypes = [] }) {
  const { db } = v;
  const seen = new Set([entityId]);
  const nodes = [];
  const edges = [];
  let frontier = [entityId];
  const typeSql = relTypes.length ? ` AND type IN (${relTypes.map(() => '?').join(',')})` : '';
  for (let h = 0; h < Math.max(1, Math.min(hops, 3)); h++) {
    const next = [];
    for (const id of frontier) {
      const rows = db
        .prepare(`SELECT * FROM edge WHERE (src_id=? OR dst_id=?) ${typeSql} ORDER BY weight DESC LIMIT ?`)
        .all(id, id, ...(relTypes.length ? relTypes : []), Math.ceil(limit / frontier.length));
      for (const r of rows) {
        if (edges.some((e) => e.edge_id === r.edge_id)) continue;
        edges.push(r);
        for (const other of [r.src_id, r.dst_id]) {
          if (!seen.has(other)) {
            seen.add(other);
            next.push(other);
          }
        }
      }
    }
    frontier = next.slice(0, 30);
    if (!frontier.length) break;
  }
  for (const id of seen) {
    const e = db.prepare('SELECT * FROM entity WHERE entity_id=?').get(id);
    if (e) nodes.push(e);
  }
  const withEv = edges.map((e) => ({
    ...e,
    evidence: db
      .prepare('SELECT chunk_id, doc_id, quote FROM edge_evidence WHERE edge_id=? LIMIT 2')
      .all(e.edge_id),
  }));
  return { nodes, edges: withEv };
}

/* ------------------------------------------------------- 文档级工具函数 */

export function listDocs(v, o = {}) {
  const { db } = v;
  const limit = Math.max(1, Math.min(Number(o.limit) || 50, 500));
  const offset = Math.max(0, Number(o.offset) || 0);
  const where = ["status <> 'trashed'"];
  const params = [];
  if (o.domains?.length) {
    where.push(`domain IN (${o.domains.map(() => '?').join(',')})`);
    params.push(...o.domains);
  }
  if (o.status) {
    where.push('status = ?');
    params.push(o.status);
  }
  if (o.sensitivity) {
    where.push('sensitivity = ?');
    params.push(String(o.sensitivity).toUpperCase());
  }
  if (o.q) {
    where.push('(title LIKE ? OR orig_name LIKE ? OR doc_id LIKE ?)');
    const like = `%${o.q}%`;
    params.push(like, like, like);
  }
  const w = where.join(' AND ');
  const total = Number(db.prepare(`SELECT COUNT(*) c FROM doc WHERE ${w}`).get(...params).c);
  const rows = db
    .prepare(
      `SELECT d.*, (SELECT COUNT(*) FROM chunk c WHERE c.doc_id=d.doc_id) AS chunks,
              (SELECT COUNT(*) FROM edge_evidence e WHERE e.doc_id=d.doc_id) AS evidences
       FROM doc d WHERE ${w} ORDER BY d.created_at DESC LIMIT ? OFFSET ?`,
    )
    .all(...params, limit, offset);
  return { items: rows, total, limit, offset };
}

export function docDetail(v, docId) {
  const { db } = v;
  const doc = db.prepare('SELECT * FROM doc WHERE doc_id=?').get(docId);
  if (!doc) return null;
  const chunks = db
    .prepare('SELECT chunk_id, seq, section_path, char_start, char_end, token_count, substr(text,1,400) AS preview FROM chunk WHERE doc_id=? ORDER BY seq LIMIT 500')
    .all(docId);
  const edges = db
    .prepare(
      `SELECT x.*, (SELECT quote FROM edge_evidence e WHERE e.edge_id=x.edge_id AND e.doc_id=? LIMIT 1) AS quote
       FROM edge x WHERE x.edge_id IN (SELECT edge_id FROM edge_evidence WHERE doc_id=?) ORDER BY x.weight DESC LIMIT 200`,
    )
    .all(docId, docId);
  const entities = db
    .prepare(
      `SELECT DISTINCT e.* FROM entity e
       WHERE e.entity_id IN (SELECT m.entity_id FROM mention m JOIN chunk c ON c.chunk_id=m.chunk_id WHERE c.doc_id=?)
       ORDER BY e.name LIMIT 200`,
    )
    .all(docId);
  return { doc, chunks, edges, entities };
}

export function globalStats(v) {
  const { db } = v;
  const one = (sql, ...p) => Number(db.prepare(sql).get(...p)?.c ?? 0);
  const byDomain = db.prepare('SELECT domain, COUNT(*) c FROM doc WHERE status<>\'trashed\' GROUP BY domain ORDER BY c DESC').all();
  const bySens = db.prepare('SELECT sensitivity, COUNT(*) c FROM doc WHERE status<>\'trashed\' GROUP BY sensitivity ORDER BY sensitivity').all();
  const byStatus = db.prepare('SELECT status, COUNT(*) c FROM doc GROUP BY status ORDER BY c DESC').all();
  const byType = db.prepare('SELECT source_type, COUNT(*) c FROM doc WHERE status<>\'trashed\' GROUP BY source_type ORDER BY c DESC').all();
  const entByType = db.prepare('SELECT type, COUNT(*) c FROM entity GROUP BY type ORDER BY c DESC').all();
  const edgeByType = db.prepare('SELECT type, COUNT(*) c FROM edge GROUP BY type ORDER BY c DESC').all();
  const recent = db.prepare('SELECT doc_id, title, domain, sensitivity, status, created_at FROM doc WHERE status<>\'trashed\' ORDER BY created_at DESC LIMIT 8').all();
  return {
    counts: {
      docs: one("SELECT COUNT(*) c FROM doc WHERE status<>'trashed'"),
      trashed: one("SELECT COUNT(*) c FROM doc WHERE status='trashed'"),
      chunks: one('SELECT COUNT(*) c FROM chunk'),
      entities: one('SELECT COUNT(*) c FROM entity WHERE merged_into IS NULL'),
      edges: one('SELECT COUNT(*) c FROM edge'),
      evidences: one('SELECT COUNT(*) c FROM edge_evidence'),
      mentions: one('SELECT COUNT(*) c FROM mention'),
      reviews: one("SELECT COUNT(*) c FROM review WHERE status='pending'"),
      runs: one('SELECT COUNT(*) c FROM run'),
      egress: one('SELECT COUNT(*) c FROM egress WHERE dry_run=0'),
      selfLogs: one('SELECT COUNT(*) c FROM self_log'),
      chars: one('SELECT COALESCE(SUM(char_count),0) c FROM doc'),
    },
    byDomain,
    bySens,
    byStatus,
    byType,
    entByType,
    edgeByType,
    recent,
  };
}