/**
 * 入库流水线（方案 §6.1 八步的前四步：登记 → 解析 → 清洗 → 分块 + 索引）
 * 抽取/对齐在 extract.mjs / graph.mjs（异步、可重跑）
 *
 * 每一步都幂等：同一份文件重复入库只会命中 sha256 直接跳过。
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { classify } from './classify.mjs';
import { chunkMarkdown } from './chunk.mjs';
import { loadSettings } from './config.mjs';
import { parseBuffer, isParseable, sourceTypeOf } from './parse/index.mjs';
import { buildFrontMatter } from './frontmatter.mjs';
import { endRun, startRun } from './runlog.mjs';
import {
  ensureDirSync,
  humanBytes,
  makeChunkId,
  makeDocId,
  normalizeDate,
  normalizeNfc,
  nowIso,
  safeFileName,
  sha256Bytes,
  todayIso,
  truncate,
} from './util.mjs';
import { appendManifest, storeRaw } from './vault.mjs';

/**
 * @param {{dir:string,cfg:object,paths:object,db:object}} v vault 上下文
 * @param {Buffer} buffer 文件内容
 * @param {object} opts {origName, ext, domain, sensitivity, tags, title, docDate, force, extractNow}
 */
export async function ingestBuffer(v, buffer, opts = {}) {
  const settings = loadSettings();
  const { db, cfg, paths } = v;
  const origName = normalizeNfc(opts.origName || 'untitled');
  const ext = String(opts.ext || path.extname(origName) || '').toLowerCase().replace(/^\./, '') || 'bin';
  const maxBytes = (settings.ingest?.maxFileMB || 200) * 1024 * 1024;
  if (buffer.length > maxBytes) {
    return { ok: false, skipped: true, reason: `文件过大（${humanBytes(buffer.length)} > 上限 ${settings.ingest?.maxFileMB}MB）` };
  }
  if (!buffer.length) return { ok: false, skipped: true, reason: '空文件' };

  const sha256 = sha256Bytes(buffer);

  // ① 登记：sha256 去重（同名不同内容/同内容不同名都能认出来）
  const existing = db.prepare('SELECT doc_id,status,title FROM doc WHERE sha256=?').get(sha256);
  if (existing && !opts.force) {
    return {
      ok: true,
      skipped: true,
      duplicate: true,
      docId: existing.doc_id,
      title: existing.title,
      reason: `内容已存在（sha256 命中 ${existing.doc_id}）`,
    };
  }

  // 解析（先解析，因为 front matter 决定域与等级）
  let parsed = {
    markdown: '',
    front: null,
    title: null,
    warnings: [],
    pages: null,
    needsOcr: false,
    sourceType: sourceTypeOf(ext),
  };
  if (isParseable(ext)) {
    parsed = parseBuffer(buffer, { ext, name: origName });
  } else {
    parsed.warnings = [`不支持的格式 .${ext}：只做内容寻址归档 + 元数据登记（方案 §2.2）`];
    parsed.needsOcr = false;
  }

  const markdown = String(parsed.markdown || '');
  const front = parsed.front || null;

  // ② 定级（显式 > front matter > 路径前缀 > 关键词 > 保守默认）
  const relHint = opts.relPathHint || '';
  const classified = classify({
    cfg,
    relPath: relHint,
    textSample: markdown.slice(0, 4000),
    domain: opts.domain,
    sensitivity: opts.sensitivity,
    front,
  });

  const title =
    normalizeNfc(opts.title || front?.title || parsed.title || stripExt(origName)).trim() || '未命名';
  const docDate =
    normalizeDate(opts.docDate || front?.date || front?.created) ||
    normalizeDate(opts.mtimeIso) ||
    todayIso();

  // ③ 落原始文件（内容寻址）
  const raw = await storeRaw(paths, buffer, ext);

  // 已存在但 force → 先清掉旧的下游产物
  if (existing && opts.force) await purgeDoc(v, existing.doc_id, { keepRaw: true, silent: true });

  const docId = makeDocId(docDate, sha256);
  const tags = Array.isArray(opts.tags)
    ? opts.tags
    : Array.isArray(front?.tags)
      ? front.tags.map(String)
      : [];
  const status = markdown.trim() ? 'parsed' : parsed.needsOcr ? 'needs_ocr' : 'registered';

  const runId = startRun(db, {
    stage: 'ingest',
    model: null,
    params: { ext, bytes: buffer.length, sha256 },
    docScope: docId,
  });

  const now = nowIso();
  db.prepare(
    `INSERT INTO doc(doc_id,sha256,uri,orig_name,title,source_type,domain,sensitivity,lang,bytes,pages,char_count,
                      status,tags_json,observed_at,supersedes_json,error,needs_graph,parsed_uri,created_at,updated_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(doc_id) DO UPDATE SET
       uri=excluded.uri, orig_name=excluded.orig_name, title=excluded.title, source_type=excluded.source_type,
       domain=excluded.domain, sensitivity=excluded.sensitivity, bytes=excluded.bytes, pages=excluded.pages,
       char_count=excluded.char_count, status=excluded.status, tags_json=excluded.tags_json,
       observed_at=excluded.observed_at, error=excluded.error, parsed_uri=excluded.parsed_uri, updated_at=excluded.updated_at`,
  ).run(
    docId,
    sha256,
    raw.uri,
    origName,
    title,
    parsed.sourceType || sourceTypeOf(ext),
    classified.domain,
    classified.sensitivity,
    'zh',
    buffer.length,
    parsed.pages ?? null,
    markdown.length,
    status,
    JSON.stringify(tags),
    docDate,
    front?.supersedes ? JSON.stringify(front.supersedes) : null,
    parsed.error || null,
    cfg.domains?.[classified.domain]?.graph === false ? 0 : 1,
    null,
    now,
    now,
  );

  let chunkCount = 0;
  let parsedUri = null;

  if (markdown.trim()) {
    // ④ 写人可读的 Markdown（docs/），便于 grep / Obsidian / VS Code
    parsedUri = await writeDocMarkdown(paths, {
      docId,
      docDate,
      sha256,
      title,
      domain: classified.domain,
      sensitivity: classified.sensitivity,
      tags,
      sourceUri: raw.uri,
      markdown,
      front,
    });

    // ⑤ 分块 + FTS5 索引
    chunkCount = insertChunks(v, {
      docId,
      markdown,
      title,
      domain: classified.domain,
      sensitivity: classified.sensitivity,
      runId,
    });

    db.prepare('UPDATE doc SET status=?, parsed_uri=?, char_count=? WHERE doc_id=?').run(
      chunkCount ? 'chunked' : 'parsed',
      parsedUri,
      markdown.length,
      docId,
    );
  }

  await appendManifest(paths, {
    sha256,
    uri: raw.uri,
    bytes: buffer.length,
    orig_name: origName,
    doc_id: docId,
  });

  indexSelfLog(db, { docId, docDate, front, domain: classified.domain, parsedUri });

  endRun(db, runId, { status: 'ok' });

  // 需要复核的自动定级（关键词升级到 L2+）进审核队列
  if (classified.needsReview) {
    db.prepare(
      `INSERT OR REPLACE INTO review(item_id,kind,ref_id,payload_json,status,created_at)
       VALUES(?,?,?,?,'pending',?)`,
    ).run(
      `rv:classify:${docId}`,
      'doc_classify',
      docId,
      JSON.stringify({
        doc_id: docId,
        title,
        domain: classified.domain,
        sensitivity: classified.sensitivity,
        reasons: classified.reasons,
        preview: truncate(markdown, 200),
      }),
      nowIso(),
    );
  }

  return {
    ok: true,
    docId,
    title,
    domain: classified.domain,
    sensitivity: classified.sensitivity,
    reasons: classified.reasons,
    chunks: chunkCount,
    chars: markdown.length,
    status: chunkCount ? 'chunked' : status,
    needsOcr: !!parsed.needsOcr,
    warnings: parsed.warnings || [],
    bytes: buffer.length,
    parsedUri,
    duplicateOf: existing?.doc_id || null,
  };
}

export async function ingestFile(v, filePath, opts = {}) {
  const st = await fsp.stat(filePath);
  if (st.isDirectory()) return { ok: false, skipped: true, reason: '是目录，请用 kg add <dir> 递归入库' };
  const buffer = await fsp.readFile(filePath);
  return ingestBuffer(v, buffer, {
    ...opts,
    origName: opts.origName || path.basename(filePath),
    ext: path.extname(filePath),
    mtimeIso: st.mtime.toISOString().slice(0, 10),
    relPathHint: opts.relPathHint || '',
  });
}

/** 递归扫描目录（跳过隐藏目录、node_modules、.git、trash、index） */
export async function collectFiles(target) {
  const out = [];
  const skip = new Set(['.git', 'node_modules', 'index', '.trash', '.kgmeta', 'vault', 'dist', '.vscode']);
  async function walk(dir) {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (skip.has(e.name) || e.name.startsWith('.')) continue;
        await walk(full);
      } else if (e.isFile()) {
        if (e.name.startsWith('~$')) continue; // Office 临时文件
        out.push(full);
      }
    }
  }
  const st = await fsp.stat(target);
  if (st.isDirectory()) await walk(target);
  else out.push(target);
  return out;
}

/* ------------------------------------------------------------- 内部实现 */

function stripExt(name) {
  const b = path.basename(String(name || ''));
  const i = b.lastIndexOf('.');
  return i > 0 ? b.slice(0, i) : b;
}

async function writeDocMarkdown(paths, d) {
  ensureDirSync(paths.docs);
  const base = safeFileName(`${d.docDate}-${d.sha256.slice(0, 8)}-${d.title}`, 90);
  const rel = `docs/${base}.md`;
  const front = {
    id: d.docId,
    domain: d.domain,
    sensitivity: d.sensitivity,
    title: d.title,
    source: d.sourceUri,
    date: d.docDate,
    tags: d.tags?.length ? d.tags : undefined,
    supersedes: d.front?.supersedes?.length ? d.front.supersedes : undefined,
    generator: 'kgrag',
  };
  const body = `${buildFrontMatter(front)}\n# ${d.title}\n\n${d.markdown}\n`;
  await fsp.writeFile(path.join(paths.root, rel), body, 'utf8');
  return rel;
}

export function insertChunks(v, { docId, markdown, title, domain, sensitivity, runId }) {
  const settings = loadSettings();
  const { db } = v;
  const chunks = chunkMarkdown(markdown, {
    title,
    ...(settings.chunk || {}),
  });

  // 先清掉该文档旧 chunk（幂等重跑）——注意顺序：先子表，后主表
  const oldIds = db.prepare('SELECT chunk_id FROM chunk WHERE doc_id=?').all(docId).map((r) => r.chunk_id);
  for (const cid of oldIds) {
    db.prepare('DELETE FROM chunk_fts WHERE chunk_id=?').run(cid);
    db.prepare('DELETE FROM mention WHERE chunk_id=?').run(cid);
  }
  db.prepare('DELETE FROM chunk WHERE doc_id=?').run(docId);

  const insChunk = db.prepare(
    `INSERT INTO chunk(chunk_id,doc_id,seq,section_path,text,seg,char_start,char_end,token_count,domain,sensitivity,run_id)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
  );
  const insFts = db.prepare(
    'INSERT INTO chunk_fts(seg,title,section_path,chunk_id,doc_id) VALUES(?,?,?,?,?)',
  );

  let n = 0;
  for (const c of chunks) {
    const chunkId = makeChunkId(docId, c.seq, c.text);
    insChunk.run(
      chunkId,
      docId,
      c.seq,
      c.sectionPath,
      c.text,
      c.seg,
      c.charStart,
      c.charEnd,
      c.tokenCount,
      domain,
      sensitivity,
      runId,
    );
    insFts.run(c.seg, title, c.sectionPath, chunkId, docId);
    n++;
  }
  return n;
}

/** 决策日志索引（D6：self/ 语料层，正文仍是 Markdown） */
function indexSelfLog(db, { docId, docDate, front, domain, parsedUri }) {
  if (!front) return;
  const looksDecision =
    /^dec:/.test(String(front.id || '')) ||
    front.stakes != null ||
    front.mood != null ||
    front.confidence != null;
  if (!looksDecision) return;
  db.prepare(
    `INSERT OR REPLACE INTO self_log(id,date,domain,stakes,reversible,mood,confidence,backfilled,reviewed,path,created_at)
     VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    String(front.id || docId),
    normalizeDate(front.date) || docDate,
    String(front.domain || domain || ''),
    front.stakes != null ? String(front.stakes) : null,
    front.reversible != null ? String(front.reversible) : null,
    front.mood != null ? String(front.mood) : null,
    front.confidence != null ? Number(front.confidence) : null,
    front.backfilled === true ? 1 : 0,
    /事后复盘|实际结果/.test(String(front.reviewed || '')) ? 1 : 0,
    parsedUri || null,
    nowIso(),
  );
}

/* --------------------------------------------------------- 删除 / 重建 */

/**
 * 级联清理一份文档（方案 §5.5⑤ / §8.3）
 * 关键：边用引用计数，别的文档还支持就不删；weight 减到 0 才真删。
 */
export async function purgeDoc(v, docId, { keepRaw = true, silent = false } = {}) {
  const { db, paths } = v;
  const doc = db.prepare('SELECT * FROM doc WHERE doc_id=?').get(docId);
  if (!doc) return { ok: false, reason: `文档不存在：${docId}` };

  const chunkIds = db.prepare('SELECT chunk_id FROM chunk WHERE doc_id=?').all(docId).map((r) => r.chunk_id);

  // 1) 找出本文档支撑的证据，按边统计次数
  const evid = db
    .prepare('SELECT edge_id, COUNT(*) c FROM edge_evidence WHERE doc_id=? GROUP BY edge_id')
    .all(docId);
  for (const e of evid) {
    db.prepare('UPDATE edge SET weight = weight - ? WHERE edge_id=?').run(Number(e.c), e.edge_id);
  }
  db.prepare('DELETE FROM edge_evidence WHERE doc_id=?').run(docId);

  // 2) weight <= 0 的边真删
  const dead = db.prepare('SELECT edge_id FROM edge WHERE weight <= 0').all();
  for (const d of dead) db.prepare('DELETE FROM edge WHERE edge_id=?').run(d.edge_id);

  // 3) chunk / fts / mention / extraction
  for (const cid of chunkIds) {
    db.prepare('DELETE FROM chunk_fts WHERE chunk_id=?').run(cid);
    db.prepare('DELETE FROM mention WHERE chunk_id=?').run(cid);
    db.prepare('DELETE FROM extraction WHERE chunk_id=?').run(cid);
  }
  db.prepare('DELETE FROM chunk WHERE doc_id=?').run(docId);
  db.prepare('DELETE FROM review WHERE ref_id=?').run(docId);
  db.prepare('DELETE FROM self_log WHERE path=?').run(doc.parsed_uri || '');

  // 4) 孤儿实体（度=0）留给图谱体检处理，不在这里删（可能靠别名表/手工维护）

  // 5) 文档行：软删除 + 把解析产物挪到 .trash
  db.prepare("UPDATE doc SET status='trashed', updated_at=? WHERE doc_id=?").run(nowIso(), docId);
  if (doc.parsed_uri) {
    const src = path.join(paths.root, doc.parsed_uri);
    if (fs.existsSync(src)) {
      ensureDirSync(paths.trash);
      const dst = path.join(paths.trash, path.basename(doc.parsed_uri));
      try {
        await fsp.rename(src, dst);
      } catch {
        /* ignore */
      }
    }
  }
  if (!keepRaw) {
    const rawAbs = path.join(paths.root, doc.uri);
    const stillUsed = db.prepare('SELECT COUNT(*) c FROM doc WHERE uri=? AND status<>?').get(doc.uri, 'trashed');
    if (Number(stillUsed.c) === 0 && fs.existsSync(rawAbs)) await fsp.rm(rawAbs, { force: true });
  }
  return { ok: true, docId, removedChunks: chunkIds.length, edges: evid.length, silent };
}

/** 重新解析 + 重新分块（不重新登记，不改 sha） */
export async function reparseDoc(v, docId, opts = {}) {
  const { db, paths } = v;
  const doc = db.prepare('SELECT * FROM doc WHERE doc_id=?').get(docId);
  if (!doc) throw new Error(`文档不存在：${docId}`);
  const abs = path.join(v.dir, doc.uri);
  if (!fs.existsSync(abs)) throw new Error(`原始文件缺失：${doc.uri}（先跑 kg verify）`);
  const buffer = await fsp.readFile(abs);
  const ext = path.extname(doc.uri).slice(1);
  const parsed = isParseable(ext) ? parseBuffer(buffer, { ext, name: doc.orig_name }) : { markdown: '', warnings: ['不能解析'] };
  const markdown = String(parsed.markdown || '');
  if (!markdown.trim()) {
    db.prepare('UPDATE doc SET status=?, error=?, updated_at=? WHERE doc_id=?').run(
      parsed.needsOcr ? 'needs_ocr' : 'failed',
      (parsed.warnings || []).join('; ').slice(0, 500),
      nowIso(),
      docId,
    );
    return { ok: false, docId, reason: '解析为空', warnings: parsed.warnings };
  }
  const parsedUri = await writeDocMarkdown(paths, {
    docId,
    docDate: doc.observed_at || todayIso(),
    sha256: doc.sha256,
    title: doc.title,
    domain: doc.domain,
    sensitivity: doc.sensitivity,
    tags: safeJson(doc.tags_json, []),
    sourceUri: doc.uri,
    markdown,
    front: null,
  });
  const runId = startRun(db, { stage: 'reparse', docScope: docId });
  const n = insertChunks(v, {
    docId,
    markdown,
    title: doc.title,
    domain: doc.domain,
    sensitivity: doc.sensitivity,
    runId,
  });
  db.prepare('UPDATE doc SET status=?, parsed_uri=?, char_count=?, error=NULL, updated_at=? WHERE doc_id=?').run(
    n ? 'chunked' : 'parsed',
    parsedUri,
    markdown.length,
    nowIso(),
    docId,
  );
  endRun(db, runId, { status: 'ok' });
  return { ok: true, docId, chunks: n, chars: markdown.length, warnings: parsed.warnings };
}

export function safeJson(v, fallback) {
  if (v == null) return fallback;
  try {
    return JSON.parse(v);
  } catch {
    return fallback;
  }
}

/** 修改文档元数据（域/等级/标题/标签）——降级是敏感操作，由 policy 层把关 */
export function updateDocMeta(v, docId, patch = {}) {
  const { db } = v;
  const doc = db.prepare('SELECT * FROM doc WHERE doc_id=?').get(docId);
  if (!doc) throw new Error(`文档不存在：${docId}`);
  const fields = [];
  const vals = [];
  if (patch.title != null) {
    fields.push('title=?');
    vals.push(String(patch.title));
  }
  if (patch.domain != null) {
    fields.push('domain=?');
    vals.push(String(patch.domain));
  }
  if (patch.sensitivity != null) {
    fields.push('sensitivity=?');
    vals.push(String(patch.sensitivity).toUpperCase());
  }
  if (patch.tags != null) {
    fields.push('tags_json=?');
    vals.push(JSON.stringify(patch.tags));
  }
  if (patch.observed_at != null) {
    fields.push('observed_at=?');
    vals.push(normalizeDate(patch.observed_at));
  }
  if (patch.needs_graph != null) {
    fields.push('needs_graph=?');
    vals.push(patch.needs_graph ? 1 : 0);
  }
  if (!fields.length) return { ok: true, changed: 0 };
  fields.push('updated_at=?');
  vals.push(nowIso(), docId);
  db.prepare(`UPDATE doc SET ${fields.join(', ')} WHERE doc_id=?`).run(...vals);
  // 分块继承文档等级（标签传播，方案 §4.3 设计点 2）
  if (patch.sensitivity != null || patch.domain != null) {
    db.prepare('UPDATE chunk SET sensitivity=COALESCE(?,sensitivity), domain=COALESCE(?,domain) WHERE doc_id=?').run(
      patch.sensitivity ? String(patch.sensitivity).toUpperCase() : null,
      patch.domain != null ? String(patch.domain) : null,
      docId,
    );
  }
  return { ok: true, changed: fields.length };
}