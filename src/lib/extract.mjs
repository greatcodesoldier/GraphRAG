/**
 * 抽取流水线（方案 §6.4 / §6.5 / §9.1 的七道防线前四道）
 *
 *  抽取 → 校验（schema / quote 存在性 / 类型白名单 / 头尾约束）→ 对齐 → 入库
 *
 * 关键设计：
 *  - 一切调用都走 egress.call()（唯一出口，受 policy 管控）
 *  - quote 必须能在 chunk 里匹配到，否则整条丢弃（防幻觉主战场）
 *  - 按 chunk 内容哈希缓存，重跑同内容不重复付费（省钱 40%+）
 *  - 低置信 / 新类型进审核队列，不静默入库
 */
import fs from 'node:fs';
import path from 'node:path';
import { CONFIG_DIR, loadOntology, loadSettings, ontologyForDomain } from './config.mjs';
import { call, LocalUnavailable, NeedsAuthorization } from './egress.mjs';
import { checkRelationType, isKnownDistinct, nameSimilarity, upsertEdge, upsertEntity } from './graph.mjs';
import { endRun, startRun } from './runlog.mjs';
import { quoteExists, color, log, nowIso, sha256Text, shortHash, slugName, truncate } from './util.mjs';

const PROMPT_FILE = path.join(CONFIG_DIR, 'prompts', 'extract_v1.json');

export function loadPrompt() {
  const raw = fs.readFileSync(PROMPT_FILE, 'utf8');
  const j = JSON.parse(raw);
  return j;
}

/* ---------------------------------------------------------------- 主流程 */

export async function runExtraction(v, opts = {}) {
  const settings = loadSettings();
  const prompt = loadPrompt();
  const { db } = v;
  const limit = Number(opts.limit || 0) || settings.extract?.maxChunksPerRun || 400;
  const provider = opts.provider;

  const candidates = pickChunks(v, { docIds: opts.docIds, limit, onlyMissing: opts.onlyMissing !== false });
  if (!candidates.length) {
    return { ok: true, total: 0, done: 0, skipped: 0, rejected: 0, entities: 0, edges: 0, message: '没有需要抽取的分块' };
  }

  if (opts.dryRun) {
    const preview = await call(v, {
      purpose: 'extract',
      provider,
      dryRun: true,
      payloads: candidates.map((c) => ({ docId: c.doc_id, chunkId: c.chunk_id, sensitivity: c.sensitivity, uri: c.uri, text: c.text })),
    });
    return { ok: true, dryRun: true, preview, total: candidates.length };
  }

  const runId = startRun(db, {
    stage: 'extract',
    model: null,
    promptVer: prompt.version,
    ontologyVer: loadOntology().version,
    params: { limit, provider: provider || null },
    docScope: [...new Set(candidates.map((c) => c.doc_id))].join(','),
  });

  const result = {
    ok: true,
    runId,
    total: candidates.length,
    done: 0,
    skipped: 0,
    rejected: 0,
    empty: 0,
    entities: 0,
    edges: 0,
    tokensIn: 0,
    tokensOut: 0,
    failures: [],
    needsLocal: 0,
    needsAuth: 0,
  };

  let i = 0;
  for (const c of candidates) {
    i++;
    try {
      await runOneChunk(c);
    } finally {
      // 进度必须"每处理完一个分块就报一次"，否则命中缓存/空产出的批次会一直是 0/0
      if (typeof opts.onProgress === 'function') {
        opts.onProgress(i, candidates.length, {
          entities: result.entities,
          edges: result.edges,
          rejected: result.rejected,
          empty: result.empty,
          skipped: result.skipped,
        });
      } else if (!opts.silent && (i % 5 === 0 || i === candidates.length)) {
        process.stdout.write(
          `\r  [${i}/${candidates.length}] 实体 ${result.entities} · 边 ${result.edges} · 拒绝 ${result.rejected} · 缓存 ${result.skipped}   `,
        );
      }
    }
  }
  if (!opts.silent) process.stdout.write('\n');

  async function runOneChunk(c) {
    const chunkHash = sha256Text(`${prompt.version}\u0000${c.text}`);
    // 缓存命中：同内容同 prompt 版本不重复付费
    if (settings.extract?.cacheByChunkHash !== false) {
      const cached = db.prepare('SELECT * FROM extraction WHERE chunk_hash=? AND ok=1 LIMIT 1').get(chunkHash);
      if (cached) {
        result.skipped++;
        applyExistingExtraction(v, c, cached, runId, result);
        return;
      }
    }

    const ontology = ontologyForDomain(c.doc_domain);
    const payload = {
      docId: c.doc_id,
      chunkId: c.chunk_id,
      sensitivity: c.sensitivity,
      uri: c.uri,
      domain: c.doc_domain,
      text: c.text,
    };
    let resp;
    try {
      resp = await call(v, {
        purpose: 'extract',
        provider,
        json: true,
        temperature: 0,
        payloads: [payload],
        messages: buildMessages({ prompt, ontology, chunk: c }),
      });
    } catch (e) {
      if (e instanceof LocalUnavailable) {
        result.needsLocal++;
        result.failures.push({ chunkId: c.chunk_id, error: `本地模型不可用：${e.message}` });
        return;
      }
      if (e instanceof NeedsAuthorization) {
        result.needsAuth++;
        result.failures.push({ chunkId: c.chunk_id, error: '需要外发授权（kg policy grant）' });
        return;
      }
      result.failures.push({ chunkId: c.chunk_id, error: e.message });
      return;
    }

    result.tokensIn += resp.usage?.in || 0;
    result.tokensOut += resp.usage?.out || 0;

    const parsed = parseJsonLoose(resp.text);
    if (!parsed) {
      storeExtraction(v, {
        chunkId: c.chunk_id,
        runId,
        chunkHash,
        payload: { raw: resp.text?.slice(0, 4000) },
        ok: false,
        reason: '输出不是合法 JSON',
      });
      result.rejected++;
      return;
    }

    const v2 = validate({ parsed, chunkText: c.text, ontology, settings: settings.extract || {} });
    // "这段文本里确实没有可入图的实体"是**合法结果**，不是模型输出不合格：
    // 记成 ok 但零产出，不计入拒绝率（否则拒绝率会被空段落污染，指标失去意义）。
    const empty = v2.empty === true;
    storeExtraction(v, {
      chunkId: c.chunk_id,
      runId,
      chunkHash,
      payload: parsed,
      ok: v2.ok || empty,
      reason: v2.ok || empty ? null : v2.errors.join('; '),
    });

    if (empty) {
      result.empty++;
      result.done++;
      return;
    }

    if (!v2.ok) {
      result.rejected++;
      queueReviewIfNeeded(v, { chunk: c, parsed, errors: v2.errors });
      return;
    }

    const wrote = writeGraph(v, { chunk: c, parsed: v2.clean, runId, ontology, settings });
    result.entities += wrote.entities;
    result.edges += wrote.edges;
    result.done++;
  }

  endRun(db, runId, {
    status: result.failures.length && !result.done ? 'failed' : 'ok',
    tokensIn: result.tokensIn,
    tokensOut: result.tokensOut,
  });

  // 更新文档状态
  for (const docId of new Set(candidates.map((c) => c.doc_id))) {
    const left = Number(
      db.prepare(
        `SELECT COUNT(*) c FROM chunk c2 WHERE c2.doc_id=? AND c2.chunk_id NOT IN (SELECT chunk_id FROM extraction WHERE ok=1)`,
      ).get(docId).c,
    );
    if (!left) db.prepare("UPDATE doc SET status='extracted', updated_at=? WHERE doc_id=? AND status<>'trashed'").run(nowIso(), docId);
  }
  try {
    const { syncJsonl } = await import('./graph.mjs');
    await syncJsonl(v);
  } catch {
    /* JSONL 同步失败不影响已入库数据 */
  }
  return result;
}

export function printExtractResult(r) {
  if (r.dryRun) {
    const p = r.preview || {};
    log(color.bold('kg extract --dry-run（未发送任何数据）'));
    log(`  将处理 ${r.total} 个分块`);
    log(`  路由：${p.route} · 决策：${p.decision} · 最高等级：${p.ceiling}`);
    log(`  提供商：${p.provider} / ${p.model}`);
    log(`  涉及文档 ${p.docs} 份，约 ${p.estimateTokens} token`);
    if (p.quota) log(`  配额：本小时 ${p.quota.callsThisHour} 次，今日涉及文档 ${p.quota.docsToday} 份`);
    for (const reason of p.reasons || []) log(color.dim(`  · ${reason}`));
    return;
  }
  if (!r.total) return log(color.dim(r.message || '没有需要抽取的分块'));
  log(`${color.green('✓')} 抽取完成：处理 ${r.done}/${r.total} 个分块·缓存命中 ${r.skipped}·空产出 ${r.empty || 0}·拒绝 ${r.rejected}`);
  log(`  新增/更新实体 ${r.entities} · 边 ${r.edges} · token ${r.tokensIn}/${r.tokensOut}`);
  if (r.needsLocal) log(color.yellow(`  ⚠ ${r.needsLocal} 个分块因本地模型不可用被跳过（生活域 fail-closed，不会降级到外部）`));
  if (r.needsAuth) log(color.yellow(`  ⚠ ${r.needsAuth} 个分块需要外发授权：kg policy grant --doc <id> --reason "…"`));
  if (r.failures?.length) {
    log(color.dim(`  失败 ${r.failures.length} 个，前 3 条：`));
    for (const f of r.failures.slice(0, 3)) log(color.dim(`   · ${truncate(f.error, 100)}`));
  }
  if (r.rejected > 0) {
    const rate = r.rejected / Math.max(1, r.done + r.rejected);
    const hint = rate > 0.3 ? '（>30%，检查 prompt 或模型是否合适）' : '（健康区间 5–15%）';
    log(color.dim(`  校验拒绝率 ${(rate * 100).toFixed(0)}% ${hint}`));
  }
  if (r.empty) log(color.dim(`  ${r.empty} 个分块没有可入图的实体（合法结果，已记录但不算失败）`));
}

/* ------------------------------------------------------------ 候选分块 */

function pickChunks(v, { docIds = [], limit = 400, onlyMissing = true } = {}) {
  const { db } = v;
  const ids = (Array.isArray(docIds) ? docIds : [docIds]).filter(Boolean);
  const where = ["d.status <> 'trashed'", 'd.needs_graph = 1', "LENGTH(c.text) > 60"];
  const params = [];
  if (ids.length) {
    where.push(`c.doc_id IN (${ids.map(() => '?').join(',')})`);
    params.push(...ids);
  }
  if (onlyMissing) {
    where.push('c.chunk_id NOT IN (SELECT chunk_id FROM extraction WHERE ok=1)');
  }
  const rows = db
    .prepare(
      `SELECT c.chunk_id, c.doc_id, c.seq, c.section_path, c.text, c.sensitivity, c.domain,
              d.title, d.domain AS doc_domain, d.sensitivity AS doc_sensitivity, d.uri, d.observed_at
       FROM chunk c JOIN doc d ON d.doc_id=c.doc_id
       WHERE ${where.join(' AND ')}
       ORDER BY d.domain, c.doc_id, c.seq LIMIT ?`,
    )
    .all(...params, limit);
  return rows.map((r) => ({ ...r, sensitivity: r.sensitivity || r.doc_sensitivity, doc_domain: r.doc_domain || r.domain }));
}

/* ---------------------------------------------------------------- Prompt */

function buildMessages({ prompt, ontology, chunk }) {
  const entityTypes = Object.entries(ontology.entity_types)
    .map(([k, d]) => `- ${k}：${d.description || ''}${d.aliases?.length ? `（别名：${d.aliases.join('/')}）` : ''}`)
    .join('\n');
  const relationTypes = Object.entries(ontology.relation_types)
    .map(([k, d]) => `- ${k}：${d.description || ''} 头=[${(d.head || ['*']).join(',')}] 尾=[${(d.tail || ['*']).join(',')}]`)
    .join('\n');
  const fewShot = (prompt.few_shot || [])
    .map((ex, i) => `示例${i + 1}${ex.note ? `（${ex.note}）` : ''}\n输入：${ex.input}\n输出：${JSON.stringify(ex.output)}`)
    .join('\n\n');
  const user = prompt.user
    .replace('{entity_types}', entityTypes)
    .replace('{relation_types}', relationTypes)
    .replace('{doc_title}', chunk.title || '未命名')
    .replace('{section_path}', chunk.section_path || '正文')
    .replace('{few_shot}', fewShot)
    .replace('{chunk_text}', chunk.text);
  return [
    { role: 'system', content: prompt.system },
    { role: 'user', content: user },
  ];
}

/* ---------------------------------------------------------------- 校验 */

export function validate({ parsed, chunkText, ontology, settings }) {
  const errors = [];
  const clean = { entities: [], relations: [] };
  const minQuote = settings.minQuoteChars || 4;
  const maxEntities = settings.maxEntitiesPerChunk || 25;

  const rawEntities = Array.isArray(parsed.entities) ? parsed.entities : [];
  const rawRelations = Array.isArray(parsed.relations) ? parsed.relations : [];

  const seen = new Set();
  for (const e of rawEntities.slice(0, maxEntities)) {
    const name = String(e?.name || '').trim();
    const type = String(e?.type || '').trim();
    const quote = String(e?.quote || '').trim();
    if (!name || name.length > 60) {
      errors.push(`实体名为空或过长：${truncate(name, 20)}`);
      continue;
    }
    if (!ontology.entity_types[type]) {
      errors.push(`实体类型不在本体中：${type}`);
      continue;
    }
    if (quote.length < minQuote) {
      errors.push(`quote 过短：${truncate(quote, 20)}`);
      continue;
    }
    if (!quoteExists(quote, chunkText)) {
      errors.push(`quote 在原文中找不到：${truncate(quote, 24)}`);
      continue;
    }
    const key = `${type}:${name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    clean.entities.push({
      name,
      type,
      description: String(e.description || '').trim(),
      aliases: Array.isArray(e.aliases) ? e.aliases.map((a) => String(a).trim()).filter(Boolean).slice(0, 8) : [],
      quote,
    });
  }

  const names = new Set(clean.entities.map((e) => e.name));
  const typeOf = new Map(clean.entities.map((e) => [e.name, e.type]));
  let relatedCount = 0;
  for (const r of rawRelations) {
    const src = String(r?.src || '').trim();
    const dst = String(r?.dst || '').trim();
    const type = String(r?.type || '').trim();
    const quote = String(r?.quote || '').trim();
    if (!names.has(src) || !names.has(dst)) {
      errors.push(`关系端点不在实体列表里：${src} → ${dst}`);
      continue;
    }
    if (!ontology.relation_types[type]) {
      errors.push(`关系类型不在本体中：${type}`);
      continue;
    }
    if (quote.length < minQuote || !quoteExists(quote, chunkText)) {
      errors.push(`关系 quote 校验失败：${type}`);
      continue;
    }
    const tc = checkRelationType(ontology, type, typeOf.get(src), typeOf.get(dst));
    if (!tc.ok) {
      errors.push(tc.reason);
      continue;
    }
    if (type === 'RELATED_TO') relatedCount++;
    clean.relations.push({
      src,
      dst,
      type,
      description: String(r.description || '').trim(),
      quote,
    });
  }
  const ratio = clean.relations.length ? relatedCount / clean.relations.length : 0;
  const blockReject = ratio > 0.5;
  if (blockReject) errors.push(`RELATED_TO 占比过高（${(ratio * 100).toFixed(0)}%）`);

  // 空产出：模型明确返回了空数组（或什么都没抽到）且没有任何格式错误
  const empty = rawEntities.length === 0 && rawRelations.length === 0 && errors.length === 0;

  // 单条坏记录只丢那一条；坏记录占比过高才否掉整块
  const totalRecords = rawEntities.length + rawRelations.length;
  const errorBudget = Math.max(1, Math.floor(totalRecords * 0.2));
  const ok = clean.entities.length > 0 && !blockReject && errors.length <= errorBudget;
  return { ok, clean, errors, empty };
}

/* ---------------------------------------------------------------- 写入 */

function writeGraph(v, { chunk, parsed, runId, ontology, settings }) {
  let entities = 0;
  let edges = 0;
  const doc = v.db.prepare('SELECT domain, sensitivity, observed_at FROM doc WHERE doc_id=?').get(chunk.doc_id);
  const domain = doc?.domain || chunk.doc_domain;
  const sensitivity = doc?.sensitivity || chunk.sensitivity;
  const observedAt = doc?.observed_at || null;

  // 域不允许建图（health/finance 默认 graph=false）→ 只存事实，不建图
  if (v.cfg.domains?.[domain]?.graph === false) return { entities: 0, edges: 0 };

  const idMap = new Map();
  for (const e of parsed.entities) {
    const r = upsertEntity(v, {
      name: e.name,
      type: e.type,
      description: e.description,
      aliases: e.aliases,
      domain,
      sensitivity,
      observedAt,
      confidence: 0.8,
      source: 'llm',
      chunkId: chunk.chunk_id,
      surface: e.name,
    });
    if (r.entityId) {
      idMap.set(e.name, r.entityId);
      if (r.created) entities++;
      // 合并候选进审核队列（同类型、名字相似）
      maybeQueueMerge(v, r.entityId, e);
    }
  }
  for (const r of parsed.relations) {
    const srcId = idMap.get(r.src);
    const dstId = idMap.get(r.dst);
    if (!srcId || !dstId) continue;
    const res = upsertEdge(v, {
      srcId,
      dstId,
      type: r.type,
      description: r.description,
      confidence: 0.75,
      domain,
      sensitivity,
      observedAt,
      source: 'llm',
      runId,
      evidence: [
        {
          chunkId: chunk.chunk_id,
          docId: chunk.doc_id,
          quote: r.quote,
          charStart: null,
          charEnd: null,
        },
      ],
    });
    if (res?.created) edges++;
    if ((res?.weight || 0) === 1 && r.type !== 'RELATED_TO' && Math.random() < 0.15) {
      // 只用单篇支持的边，抽 15% 进审核（方案 §9.1 防线 5）
      v.db
        .prepare(
          `INSERT OR REPLACE INTO review(item_id,kind,ref_id,payload_json,status,created_at) VALUES(?,?,?,?,'pending',?)`,
        )
        .run(
          `rv:edge:${res.edgeId}`,
          'edge_low_conf',
          res.edgeId,
          JSON.stringify({ edge_id: res.edgeId, src: r.src, dst: r.dst, type: r.type, quote: r.quote, doc_id: chunk.doc_id }),
          nowIso(),
        );
    }
  }
  return { entities, edges };
}

/** 同类型且名字高度相似 → 进审核队列由人确认（方案 §6.5：核心实体合并一律人工确认） */
function maybeQueueMerge(v, entityId, e) {
  const same = v.db
    .prepare('SELECT entity_id, name, normalized FROM entity WHERE type=? AND entity_id<>? AND merged_into IS NULL LIMIT 20')
    .all(e.type, entityId);
  const norm = slugName(e.name);
  for (const s of same) {
    if (isKnownDistinct(v, entityId, s.entity_id)) continue;
    const sim = nameSimilarity(norm, s.normalized);
    if (sim < 0.85) continue;
    v.db
      .prepare(
        `INSERT OR REPLACE INTO review(item_id,kind,ref_id,payload_json,status,created_at) VALUES(?,?,?,?,'pending',?)`,
      )
      .run(
        `rv:merge:${entityId}|${s.entity_id}`,
        'entity_merge',
        entityId,
        JSON.stringify({ keepId: entityId, dropId: s.entity_id, keepName: e.name, dropName: s.name, sim: Number(sim.toFixed(3)) }),
        nowIso(),
      );
  }
}

function queueReviewIfNeeded(v, { chunk, parsed, errors }) {
  const schemaMiss = errors.some((e) => e.includes('不在本体中'));
  if (!schemaMiss) return;
  v.db
    .prepare(`INSERT OR REPLACE INTO review(item_id,kind,ref_id,payload_json,status,created_at) VALUES(?,?,?,?,'pending',?)`)
    .run(
      `rv:schema:${shortHash(chunk.chunk_id + errors.join('|'))}`,
      'schema_miss',
      chunk.chunk_id,
      JSON.stringify({ chunk_id: chunk.chunk_id, doc_id: chunk.doc_id, errors: errors.slice(0, 6), raw: parsed }),
      nowIso(),
    );
}

function storeExtraction(v, { chunkId, runId, chunkHash, payload, ok, reason }) {
  v.db
    .prepare(
      `INSERT OR REPLACE INTO extraction(ext_id,chunk_id,run_id,payload_json,ok,reject_reason,chunk_hash,created_at)
       VALUES(?,?,?,?,?,?,?,?)`,
    )
    .run(
      `x_${shortHash(chunkId + runId)}`,
      chunkId,
      runId,
      JSON.stringify(payload),
      ok ? 1 : 0,
      reason || null,
      chunkHash,
      nowIso(),
    );
}

function applyExistingExtraction(v, chunk, cached, runId, result) {
  const parsed = parseJsonLoose(typeof cached.payload_json === 'string' ? cached.payload_json : '');
  if (!parsed) return;
  const ontology = ontologyForDomain(chunk.doc_domain);
  const val = validate({ parsed, chunkText: chunk.text, ontology, settings: loadSettings().extract || {} });
  if (!val.ok) return;
  const w = writeGraph(v, { chunk, parsed: val.clean, runId, ontology, settings: loadSettings() });
  result.entities += w.entities;
  result.edges += w.edges;
}

/* ---------------------------------------------------------------- 工具 */

/** 容错 JSON 解析：去代码围栏、截取第一个完整 JSON 对象 */
export function parseJsonLoose(text) {
  if (!text) return null;
  let s = String(text).trim();
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) s = fence[1].trim();
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  const body = s.slice(start, end + 1);
  try {
    return JSON.parse(body);
  } catch {
    // 常见问题：尾逗号
    try {
      return JSON.parse(body.replace(/,\s*([}\]])/g, '$1'));
    } catch {
      return null;
    }
  }
}