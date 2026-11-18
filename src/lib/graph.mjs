/**
 * 图谱层：实体/边的写入、对齐、JSONL 真相层同步、体检
 *
 * 分工（方案 §5.1 D2′）：
 *  - 真相＝ `vault/graph/*.jsonl` + `catalog.db`（纯文本 + SQLite）
 *  - 物化＝ 内存图 / 可选 Neo4j（全部可由 JSONL 重建）
 * 所以这里**只要能写 SQLite 与 JSONL**，不需要任何图数据库就能用全部功能。
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { levelNum, maxLevel, normalizeLevel } from './classify.mjs';
import { quoteExists } from './util.mjs';
import {
  ensureDirSync,
  makeEdgeId,
  makeEntityId,
  nowIso,
  readJsonl,
  safeFileName,
  shortHash,
  slugName,
  withTx,
  writeJsonl,
} from './util.mjs';

/* ------------------------------------------------------------- 实体写入 */

/**
 * 幂等地写入/更新一个实体。
 * @returns {{entityId:string, created:boolean, merged:boolean}}
 */
export function upsertEntity(v, e) {
  const { db } = v;
  const type = String(e.type || 'Concept');
  const name = String(e.name || '').trim();
  if (!name) return { entityId: null, created: false };
  const normalized = slugName(name);
  let entityId = e.entityId || makeEntityId(type, name);

  // 别名表优先（长期资产，人可维护）
  const aliasHit = db.prepare('SELECT entity_id FROM alias WHERE alias=?').get(name);
  if (aliasHit) entityId = aliasHit.entity_id;
  // 也看看是不是已被归并
  let cur = db.prepare('SELECT * FROM entity WHERE entity_id=?').get(entityId);
  const mergedChain = [];
  while (cur?.merged_into) {
    mergedChain.push(cur.entity_id);
    cur = db.prepare('SELECT * FROM entity WHERE entity_id=?').get(cur.merged_into);
  }
  if (cur) entityId = cur.entity_id;

  const now = nowIso();
  const aliases = Array.isArray(e.aliases) ? e.aliases.filter(Boolean) : [];
  const existing = db.prepare('SELECT * FROM entity WHERE entity_id=?').get(entityId);
  let created = false;

  if (!existing) {
    db.prepare(
      `INSERT INTO entity(entity_id,type,name,normalized,aliases_json,description,merged_into,confidence,
                          domain,sensitivity,observed_at,source,created_at)
       VALUES(?,?,?,?,?,?,NULL,?,?,?,?,?,?)`,
    ).run(
      entityId,
      type,
      name,
      normalized,
      JSON.stringify(aliases),
      e.description || null,
      e.confidence ?? 0.7,
      e.domain || null,
      normalizeLevel(e.sensitivity) || 'L2',
      e.observedAt || null,
      e.source || 'llm',
      now,
    );
    created = true;
  } else {
    const oldAliases = safeJsonArr(existing.aliases_json);
    const allAliases = [...new Set([...oldAliases, ...aliases])];
    const betterDesc =
      e.description && String(e.description).length > String(existing.description || '').length
        ? e.description
        : existing.description;
    db.prepare(
      `UPDATE entity SET aliases_json=?, description=?, confidence=MAX(COALESCE(confidence,0),?),
        domain=COALESCE(?,domain), sensitivity=?, observed_at=COALESCE(?,observed_at) WHERE entity_id=?`,
    ).run(
      JSON.stringify(allAliases),
      betterDesc,
      e.confidence ?? 0.7,
      e.domain || null,
      normalizeLevel(e.sensitivity) || existing.sensitivity || 'L2',
      e.observedAt || null,
      entityId,
    );
  }

  // 别名登记（含自身名称）
  const insAlias = db.prepare('INSERT OR IGNORE INTO alias(alias,entity_id,source,created_at) VALUES(?,?,?,?)');
  insAlias.run(name, entityId, e.source || 'llm', now);
  for (const a of aliases) insAlias.run(String(a), entityId, e.source || 'llm', now);

  // 提及（溯源锚点）
  if (e.chunkId) {
    const mid = `m_${shortHash(`${e.chunkId}|${entityId}|${e.surface || name}`)}`;
    db.prepare(
      'INSERT OR IGNORE INTO mention(mention_id,chunk_id,entity_id,surface,char_start,char_end) VALUES(?,?,?,?,?,?)',
    ).run(mid, e.chunkId, entityId, e.surface || name, e.charStart ?? null, e.charEnd ?? null);
  }
  return { entityId, created, merged: mergedChain.length > 0 };
}

/* --------------------------------------------------------------- 边写入 */

/**
 * 幂等地写入一条边 + 证据。
 * 业务主键 = (src, type, dst)；weight = 支持该边的证据条数（引用计数）。
 */
export function upsertEdge(v, o) {
  const { db } = v;
  const { srcId, dstId, type } = o;
  if (!srcId || !dstId || !type) return null;
  const edgeId = makeEdgeId(srcId, type, dstId);
  const now = nowIso();

  const src = db.prepare('SELECT * FROM entity WHERE entity_id=?').get(srcId);
  const dst = db.prepare('SELECT * FROM entity WHERE entity_id=?').get(dstId);
  if (!src || !dst) return null;

  const crossDomain = src.domain && dst.domain && src.domain !== dst.domain ? 1 : 0;
  const sensitivity = maxLevel(
    normalizeLevel(src.sensitivity) || 'L2',
    normalizeLevel(dst.sensitivity) || 'L2',
    normalizeLevel(o.sensitivity) || 'L2',
  );
  const domain = src.domain || o.domain || null;

  const existing = db.prepare('SELECT * FROM edge WHERE edge_id=?').get(edgeId);
  if (!existing) {
    db.prepare(
      `INSERT INTO edge(edge_id,src_id,dst_id,type,description,weight,confidence,domain,sensitivity,
                        cross_domain,observed_at,valid_to,source,created_at)
       VALUES(?,?,?,?,?,0,?,?,?,?,?,?,?,?)`,
    ).run(
      edgeId,
      srcId,
      dstId,
      type,
      o.description || null,
      o.confidence ?? 0.7,
      domain,
      sensitivity,
      crossDomain,
      o.observedAt || null,
      o.validTo || null,
      o.source || 'llm',
      now,
    );
  } else {
    db.prepare(
      `UPDATE edge SET description=COALESCE(NULLIF(?,''),description), confidence=MAX(COALESCE(confidence,0),?),
        sensitivity=?, cross_domain=MAX(cross_domain,?), observed_at=COALESCE(?,observed_at) WHERE edge_id=?`,
    ).run(
      o.description || '',
      o.confidence ?? 0.7,
      sensitivity,
      crossDomain,
      o.observedAt || null,
      edgeId,
    );
  }

  // 证据（唯一：edge + chunk + quote）
  for (const ev of o.evidence || []) {
    if (!ev?.chunkId || !ev?.quote) continue;
    db.prepare(
      `INSERT OR IGNORE INTO edge_evidence(edge_id,chunk_id,doc_id,char_start,char_end,quote,run_id)
       VALUES(?,?,?,?,?,?,?)`,
    ).run(edgeId, ev.chunkId, ev.docId || null, ev.charStart ?? null, ev.charEnd ?? null, ev.quote, o.runId || null);
  }
  const cnt = Number(db.prepare('SELECT COUNT(*) c FROM edge_evidence WHERE edge_id=?').get(edgeId).c);
  db.prepare('UPDATE edge SET weight=? WHERE edge_id=?').run(cnt, edgeId);

  return { edgeId, created: !existing, weight: cnt };
}

/* ------------------------------------------------------------ 实体归并 */

/** 合并是可逆的：只写 merged_into，不物理删除（方案 §6.5 规则 2） */
export function mergeEntities(v, { keepId, dropId, reason, actor = 'cli' }) {
  const { db } = v;
  const keep = db.prepare('SELECT * FROM entity WHERE entity_id=?').get(keepId);
  const drop = db.prepare('SELECT * FROM entity WHERE entity_id=?').get(dropId);
  if (!keep || !drop) return { ok: false, reason: '实体不存在' };
  if (keep.type !== drop.type) return { ok: false, reason: `类型不同不能合并（${keep.type} vs ${drop.type}）` };

  // 1) 把 drop 的边迁到 keep（同一模式已存在则合并证据）
  for (const e of db.prepare('SELECT * FROM edge WHERE src_id=? OR dst_id=?').all(dropId, dropId)) {
    const srcId = e.src_id === dropId ? keepId : e.src_id === keepId ? keepId : e.src_id;
    const dstId = e.dst_id === dropId ? keepId : e.dst_id;
    if (srcId === dstId) {
      db.prepare('DELETE FROM edge WHERE edge_id=?').run(e.edge_id);
      continue;
    }
    const newId = makeEdgeId(srcId, e.type, dstId);
    if (newId === e.edge_id) continue;
    const clash = db.prepare('SELECT edge_id FROM edge WHERE edge_id=?').get(newId);
    if (clash) {
      // 证据并过去
      db.prepare('UPDATE OR IGNORE edge_evidence SET edge_id=? WHERE edge_id=?').run(newId, e.edge_id);
      db.prepare('DELETE FROM edge_evidence WHERE edge_id=?').run(e.edge_id);
      db.prepare('DELETE FROM edge WHERE edge_id=?').run(e.edge_id);
      const c = Number(db.prepare('SELECT COUNT(*) c FROM edge_evidence WHERE edge_id=?').get(newId).c);
      db.prepare('UPDATE edge SET weight=? WHERE edge_id=?').run(c, newId);
    } else {
      db.prepare('UPDATE edge SET edge_id=?, src_id=?, dst_id=? WHERE edge_id=?').run(newId, srcId, dstId, e.edge_id);
      db.prepare('UPDATE edge_evidence SET edge_id=? WHERE edge_id=?').run(newId, e.edge_id);
    }
  }
  // 2) 提及与别名
  db.prepare('UPDATE mention SET entity_id=? WHERE entity_id=?').run(keepId, dropId);
  db.prepare('UPDATE OR IGNORE alias SET entity_id=? WHERE entity_id=?').run(keepId, dropId);
  db.prepare('UPDATE alias SET alias=? WHERE entity_id=? AND alias=?').run(drop.name, keepId, drop.name);
  const keepAliases = new Set([...safeJsonArr(keep.aliases_json), drop.name, ...safeJsonArr(drop.aliases_json)]);
  db.prepare('UPDATE entity SET aliases_json=? WHERE entity_id=?').run(JSON.stringify([...keepAliases]), keepId);
  // 3) 归并链 + 审核记录
  db.prepare('UPDATE entity SET merged_into=? WHERE entity_id=?').run(keepId, dropId);
  db.prepare('INSERT OR REPLACE INTO review(item_id,kind,ref_id,payload_json,status,reviewer,reviewed_at,note,created_at) VALUES(?,?,?,?,?,?,?,?,?)').run(
    `rv:merge:${dropId}->${keepId}`,
    'entity_merge',
    dropId,
    JSON.stringify({ keepId, dropId, reason }),
    'approved',
    actor,
    nowIso(),
    reason || null,
    nowIso(),
  );
  return { ok: true, keepId, dropId };
}

/** 已知不相同的负例（避免每次重跑都花钱判断同一对，方案 §6.5） */
export function markDistinct(v, a, b, reason) {
  const [x, y] = [a, b].sort();
  v.db
    .prepare('INSERT OR REPLACE INTO known_distinct(a,b,reason,created_at) VALUES(?,?,?,?)')
    .run(x, y, reason || null, nowIso());
}

export function isKnownDistinct(v, a, b) {
  const [x, y] = [a, b].sort();
  return !!v.db.prepare('SELECT 1 x FROM known_distinct WHERE a=? AND b=?').get(x, y);
}

/* --------------------------------------------------- JSONL 真相层同步 */

function entityToJson(e) {
  return {
    entity_id: e.entity_id,
    type: e.type,
    name: e.name,
    aliases: safeJsonArr(e.aliases_json),
    description: e.description || '',
    domain: e.domain || null,
    sensitivity: e.sensitivity || 'L2',
    confidence: e.confidence ?? null,
    observed_at: e.observed_at || null,
    merged_into: e.merged_into || null,
    source: e.source || null,
  };
}

function edgeToJson(e, evidence) {
  return {
    edge_id: e.edge_id,
    src: e.src_id,
    dst: e.dst_id,
    type: e.type,
    description: e.description || '',
    weight: e.weight,
    confidence: e.confidence ?? null,
    domain: e.domain || null,
    sensitivity: e.sensitivity || 'L2',
    cross_domain: !!e.cross_domain,
    observed_at: e.observed_at || null,
    valid_to: e.valid_to || null,
    evidence: evidence.map((x) => ({
      chunk_id: x.chunk_id,
      doc_id: x.doc_id,
      char_start: x.char_start,
      char_end: x.char_end,
      quote: x.quote,
    })),
  };
}

/** 把 SQLite 真相写成 JSONL + 实体档案卡（人可读、可手改、可 git diff） */
export async function syncJsonl(v) {
  const { db, paths } = v;
  const entities = db.prepare('SELECT * FROM entity ORDER BY entity_id').all();
  const edges = db.prepare('SELECT * FROM edge ORDER BY src_id, type, dst_id').all();
  const evByEdge = new Map();
  for (const ev of db.prepare('SELECT * FROM edge_evidence ORDER BY edge_id, chunk_id').all()) {
    if (!evByEdge.has(ev.edge_id)) evByEdge.set(ev.edge_id, []);
    evByEdge.get(ev.edge_id).push(ev);
  }
  ensureDirSync(paths.graph);
  await writeJsonl(paths.graphEntities, entities.map(entityToJson));
  await writeJsonl(paths.graphEdges, edges.map((e) => edgeToJson(e, evByEdge.get(e.edge_id) || [])));

  // 别名映射（长期资产）
  const aliasMap = {};
  for (const a of db.prepare('SELECT alias, entity_id FROM alias ORDER BY alias').all()) aliasMap[a.alias] = a.entity_id;
  await fsp.writeFile(paths.aliasMap, JSON.stringify(aliasMap, null, 2) + '\n', 'utf8');

  // 实体档案卡（Obsidian / grep 可读）
  const cards = await writeEntityCards(v, entities, evByEdge);

  return { entities: entities.length, edges: edges.length, cards };
}

async function writeEntityCards(v, entities, evByEdge) {
  const { db, paths } = v;
  let n = 0;
  for (const e of entities) {
    if (e.merged_into) continue;
    const dir = path.join(paths.entities, e.type.toLowerCase());
    ensureDirSync(dir);
    const file = path.join(dir, `${safeFileName(slugName(e.name), 60)}.md`);
    const out = db
      .prepare(
        `SELECT x.*, s.name src_name, t.name dst_name FROM edge x
         JOIN entity s ON s.entity_id=x.src_id JOIN entity t ON t.entity_id=x.dst_id
         WHERE x.src_id=? OR x.dst_id=? ORDER BY x.weight DESC LIMIT 100`,
      )
      .all(e.entity_id, e.entity_id);
    const lines = [
      '---',
      `entity_id: ${e.entity_id}`,
      `type: ${e.type}`,
      `name: ${e.name}`,
      `domain: ${e.domain || ''}`,
      `sensitivity: ${e.sensitivity || ''}`,
      `aliases: [${safeJsonArr(e.aliases_json).join(', ')}]`,
      '---',
      '',
      `# ${e.name}`,
      '',
      e.description ? `${e.description}\n` : '',
      '## 关系',
      '',
    ];
    for (const x of out) {
      const arrow = x.src_id === e.entity_id ? '→' : '←';
      const other = x.src_id === e.entity_id ? x.dst_name : x.src_name;
      lines.push(`- ${arrow} \`${x.type}\` **${other}**${x.description ? ` — ${x.description}` : ''}（weight ${x.weight}）`);
    }
    const mentions = db
      .prepare(
        `SELECT d.title, d.doc_id FROM mention m JOIN chunk c ON c.chunk_id=m.chunk_id JOIN doc d ON d.doc_id=c.doc_id
         WHERE m.entity_id=? GROUP BY d.doc_id LIMIT 20`,
      )
      .all(e.entity_id);
    if (mentions.length) {
      lines.push('', '## 出处', '');
      for (const m of mentions) lines.push(`- ${m.title} (\`${m.doc_id}\`)`);
    }
    await fsp.writeFile(file, lines.join('\n') + '\n', 'utf8');
    n++;
  }
  return n;
}

/** 从 JSONL 重建 SQLite（迁移/手改后回灌用） */
export async function rebuildFromJsonl(v) {
  const { db, paths } = v;
  const entities = await readJsonl(paths.graphEntities);
  const edges = await readJsonl(paths.graphEdges);
  let en = 0;
  let ed = 0;
  db.exec('BEGIN');
  try {
    for (const e of entities) {
      upsertEntity(v, {
        entityId: e.entity_id,
        type: e.type,
        name: e.name,
        aliases: e.aliases || [],
        description: e.description,
        domain: e.domain,
        sensitivity: e.sensitivity,
        observedAt: e.observed_at,
        confidence: e.confidence,
        source: e.source || 'jsonl',
      });
      if (e.merged_into) db.prepare('UPDATE entity SET merged_into=? WHERE entity_id=?').run(e.merged_into, e.entity_id);
      en++;
    }
    for (const x of edges) {
      const r = upsertEdge(v, {
        srcId: x.src,
        dstId: x.dst,
        type: x.type,
        description: x.description,
        confidence: x.confidence,
        domain: x.domain,
        sensitivity: x.sensitivity,
        observedAt: x.observed_at,
        validTo: x.valid_to,
        source: x.source || 'jsonl',
        evidence: (x.evidence || []).map((ev) => ({
          chunkId: ev.chunk_id,
          docId: ev.doc_id,
          charStart: ev.char_start,
          charEnd: ev.char_end,
          quote: ev.quote,
        })),
      });
      if (r) ed++;
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
  return { entities: en, edges: ed };
}

/* ---------------------------------------------------------------- 体检 */

/**
 * 清空图谱产物（只删"可重建物"，文档/分块/原始文件一律不动）。
 * 什么时候用：换了解析器或 prompt、或者先用 mock 跑通了流程，
 * 想把噪声清掉再用真模型重抽。真相层文档不受影响，随时可重建。
 */
export function resetGraph(v, { documents = false } = {}) {
  const { db } = v;
  const before = {
    entities: Number(db.prepare('SELECT COUNT(*) c FROM entity').get().c),
    edges: Number(db.prepare('SELECT COUNT(*) c FROM edge').get().c),
    evidence: Number(db.prepare('SELECT COUNT(*) c FROM edge_evidence').get().c),
    mentions: Number(db.prepare('SELECT COUNT(*) c FROM mention').get().c),
    extractions: Number(db.prepare('SELECT COUNT(*) c FROM extraction').get().c),
    reviews: Number(db.prepare("SELECT COUNT(*) c FROM review WHERE kind IN ('entity_merge','edge_low_conf','schema_miss')").get().c),
  };
  withTx(db, () => {
    db.exec('DELETE FROM edge_evidence');
    db.exec('DELETE FROM edge');
    db.exec('DELETE FROM mention');
    db.exec('DELETE FROM entity');
    db.exec('DELETE FROM alias');
    db.exec('DELETE FROM extraction');
    db.exec("DELETE FROM review WHERE kind IN ('entity_merge','edge_low_conf','schema_miss')");
    if (documents) db.exec("UPDATE doc SET status='chunked' WHERE status='extracted'");
  });
  return { before, after: graphStats(v) };
}

export function graphStats(v) {
  const { db } = v;
  const one = (sql, ...p) => Number(db.prepare(sql).get(...p)?.c ?? 0);
  const entities = one('SELECT COUNT(*) c FROM entity');
  const merged = one('SELECT COUNT(*) c FROM entity WHERE merged_into IS NOT NULL');
  const edges = one('SELECT COUNT(*) c FROM edge');
  const evidence = one('SELECT COUNT(*) c FROM edge_evidence');
  const byType = db.prepare('SELECT type, COUNT(*) c FROM entity GROUP BY type ORDER BY c DESC').all();
  const orphans = one(`
    SELECT COUNT(*) c FROM entity e WHERE e.merged_into IS NULL
      AND NOT EXISTS(SELECT 1 FROM edge x WHERE x.src_id=e.entity_id OR x.dst_id=e.entity_id)`);
  const activeEntities = entities - merged;
  const related = one("SELECT COUNT(*) c FROM edge WHERE type='RELATED_TO'");
  const singletons = one('SELECT COUNT(*) c FROM edge WHERE weight <= 1');
  const noEvidence = one(`SELECT COUNT(*) c FROM edge e WHERE NOT EXISTS(SELECT 1 FROM edge_evidence v WHERE v.edge_id=e.edge_id)`);
  const crossDomain = one('SELECT COUNT(*) c FROM edge WHERE cross_domain=1');
  return {
    entities,
    merged,
    activeEntities,
    edges,
    evidence,
    byType,
    orphans,
    orphanRate: activeEntities ? orphans / activeEntities : 0,
    relatedRatio: edges ? related / edges : 0,
    singleEvidence: singletons,
    edgesWithoutEvidence: noEvidence,
    crossDomain,
  };
}

/** 图谱体检报告（方案 §8.4，每月跑一次） */
export function healthCheck(v) {
  const s = graphStats(v);
  const { db, cfg } = v;
  const findings = [];
  const add = (level, title, detail, advice) => findings.push({ level, title, detail, advice });

  if (s.relatedRatio > 0.15)
    add('warn', 'RELATED_TO 占比过高', `${(s.relatedRatio * 100).toFixed(1)}% > 15%`, '本体可能失效：补充更精确的关系类型，或检查抽取 prompt');
  if (s.orphanRate > 0.2)
    add('warn', '孤儿实体率偏高', `${(s.orphanRate * 100).toFixed(1)}% > 20%`, '模型抽了就扔的垃圾：检查抽取 prompt，或在审核队列里清掉');
  if (s.edgesWithoutEvidence > 0)
    add('error', '存在无边证据的边', `${s.edgesWithoutEvidence} 条`, '违反铁律二：必须补 quote 或删除（kg verify 也会报）');

  const dupPairs = findDuplicateCandidates(v, 0.9);
  if (dupPairs.length) add('info', '疑似重复实体未合并', `${dupPairs.length} 对`, '在 Web「审核」里批量确认合并');

  const noChunks = Number(db.prepare("SELECT COUNT(*) c FROM doc WHERE status IN ('registered','needs_ocr','failed')").get().c);
  if (noChunks) add('info', '有资料没有进入索引', `${noChunks} 份（registered/needs_ocr/failed）`, '不是 PDF 扫描件就 kg reparse；扫描件需 OCR');

  const stale = Number(
    db.prepare("SELECT COUNT(*) c FROM doc WHERE status<>'trashed' AND observed_at IS NULL").get().c,
  );
  if (stale) add('info', '文档日期缺失', `${stale} 份`, '影响"当前状态"查询的正确性（方案 §6.3③）');

  const localOnly = Object.entries(cfg.domains || {}).filter(([, d]) => d.route === 'local_only');
  if (localOnly.length) {
    const runtime = db.prepare("SELECT ready FROM local_runtime WHERE name='ollama'").get();
    if (!runtime?.ready)
      add('info', '生活域本地模型未就绪', `${localOnly.map(([k]) => k).join('/')} 只能存储与关键词检索`, '安装 Ollama 后 kg doctor 复核');
  }

  return { stats: s, findings };
}

/** 疑似重复：同类型 + 名称高度相似（去空白后互为前缀/包含） */
export function findDuplicateCandidates(v, threshold = 0.9) {
  const rows = v.db
    .prepare('SELECT entity_id, type, name, normalized, aliases_json FROM entity WHERE merged_into IS NULL')
    .all();
  const pairs = [];
  const byType = new Map();
  for (const r of rows) {
    if (!byType.has(r.type)) byType.set(r.type, []);
    byType.get(r.type).push(r);
  }
  for (const [, list] of byType) {
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const a = list[i];
        const b = list[j];
        const sim = nameSimilarity(a.normalized, b.normalized);
        if (sim >= threshold) pairs.push({ a, b, sim });
      }
    }
  }
  return pairs.sort((x, y) => y.sim - x.sim).slice(0, 100);
}

export function nameSimilarity(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.includes(b) || b.includes(a)) return 0.92;
  const setA = new Set(a);
  const setB = new Set(b);
  let inter = 0;
  for (const c of setA) if (setB.has(c)) inter++;
  return (2 * inter) / (setA.size + setB.size);
}

/* ---------------------------------------------------------------- 工具 */

function safeJsonArr(v) {
  if (!v) return [];
  try {
    const j = JSON.parse(v);
    return Array.isArray(j) ? j.map(String) : [];
  } catch {
    return [];
  }
}

/** 校验一条候选边是否满足本体约束（头尾类型） */
export function checkRelationType(ontology, type, srcType, dstType) {
  const def = ontology.relation_types[type];
  if (!def) return { ok: false, reason: `关系类型不在本体中：${type}` };
  const okHead = !def.head?.length || def.head.includes('*') || def.head.includes(srcType);
  const okTail = !def.tail?.length || def.tail.includes('*') || def.tail.includes(dstType);
  if (!okHead) return { ok: false, reason: `${type} 的头实体不允许是 ${srcType}` };
  if (!okTail) return { ok: false, reason: `${type} 的尾实体不允许是 ${dstType}` };
  return { ok: true };
}

void fs;
void levelNum;
void quoteExists;