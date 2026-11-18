/**
 * Vault 生命周期：init / open / manifest / verify
 *
 * 单文件夹法则（方案 §16.1）：全部数据在 vault/ 一个目录，
 * 迁移 = 拷贝目录 + rebuild。这里落地的就是这件事。
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  DEFAULT_DOMAINS,
  REPO_ROOT,
  defaultVaultConfig,
  findVaultPath,
  loadVaultConfig,
  saveVaultConfig,
  vaultPaths,
} from './config.mjs';
import { openDb } from './db.mjs';
import {
  ensureDirSync,
  humanBytes,
  normalizeNfc,
  nowIso,
  readJsonl,
  appendJsonl,
  sha256File,
  todayIso,
  writeJsonSync,
} from './util.mjs';

/* ------------------------------------------------------------------ init */

export async function initVault(targetPath, { force = false, quiet = false } = {}) {
  const vaultDir = path.resolve(normalizeNfc(targetPath));
  const p = vaultPaths(vaultDir);
  if (fs.existsSync(p.config) && !force) {
    return { ok: false, alreadyExists: true, vaultDir };
  }
  ensureDirSync(vaultDir);
  for (const dir of [
    p.raw,
    p.notes,
    p.docs,
    p.entities,
    p.graph,
    p.attachments,
    p.self,
    path.join(p.self, 'decisions'),
    path.join(p.self, 'cases'),
    path.join(p.self, 'principles'),
    path.join(p.self, 'samples'),
    path.join(p.self, 'snapshots'),
    p.meta,
    p.migrations,
    p.exports,
    p.policy,
    p.indexVector,
    p.indexBm25,
    p.indexGraph,
    p.trash,
  ]) {
    ensureDirSync(dir);
  }

  // vault 配置
  if (!fs.existsSync(p.config) || force) writeJsonSync(p.config, defaultVaultConfig());

  // 关系真相层空文件（git 可 diff、grep 可读）
  for (const f of [p.graphEntities, p.graphEdges, p.graphCommunities, p.manifest]) {
    if (!fs.existsSync(f)) await fsp.writeFile(f, '', 'utf8');
  }
  if (!fs.existsSync(p.aliasMap)) writeJsonSync(p.aliasMap, {});
  if (!fs.existsSync(p.grants)) await fsp.writeFile(p.grants, '', 'utf8');
  if (!fs.existsSync(p.policyChanges)) await fsp.writeFile(p.policyChanges, '', 'utf8');

  // catalog.db
  const db = openDb(p.catalog);
  db.prepare('INSERT OR IGNORE INTO setting(k,v) VALUES(?,?)').run(
    'vault.created_at',
    JSON.stringify(nowIso()),
  );
  db.close();

  // 模板：把仓库 templates/ 拷进 vault/self/_模板/（分身语料从今天开始采集，方案 §17.3）
  await seedSelfTemplates(vaultDir);

  // 格式说明（十年后救命的那个文件，方案 §16.4）
  const formatDoc = path.join(vaultDir, 'README-FORMAT.md');
  if (!fs.existsSync(formatDoc)) await fsp.writeFile(formatDoc, README_FORMAT, 'utf8');

  if (!quiet) {
    // 顺带写一份使用说明
    ensureDirSync(path.join(vaultDir, 'notes'));
  }
  return { ok: true, vaultDir };
}

async function seedSelfTemplates(vaultDir) {
  const srcDir = path.join(REPO_ROOT, 'templates');
  const dstDir = path.join(vaultDir, 'self', '_模板');
  if (!fs.existsSync(srcDir)) return;
  ensureDirSync(dstDir);
  const files = await fsp.readdir(srcDir);
  for (const f of files) {
    if (!f.endsWith('.md')) continue;
    const dst = path.join(dstDir, f);
    if (!fs.existsSync(dst)) await fsp.copyFile(path.join(srcDir, f), dst);
  }
}

/* ------------------------------------------------------------------ open */

export function openVault(explicit, { readonly = false } = {}) {
  const dir = findVaultPath(explicit);
  if (!dir) {
    const err = new Error(
      '找不到 vault。请先初始化：kg init --path ./vault\n（或用 --vault/-V 指定，或设置环境变量 KG_HOME）',
    );
    err.code = 'NO_VAULT';
    throw err;
  }
  const cfg = loadVaultConfig(dir);
  const paths = vaultPaths(dir);
  const db = openDb(paths.catalog, { readonly });
  return { dir, cfg, paths, db, close: () => {
    try {
      db.close();
    } catch {
      /* ignore */
    }
  } };
}

export async function withVault(explicit, fn, opts) {
  const v = openVault(explicit, opts);
  try {
    return await fn(v);
  } finally {
    v.close();
  }
}

/* -------------------------------------------------------------- manifest */

/** 把原始文件落进 raw/<ab>/<sha256>.<ext>（内容寻址，永不修改） */
export async function storeRaw(paths, buffer, ext) {
  const { sha256Bytes } = await import('./util.mjs');
  const sha = sha256Bytes(buffer);
  const bucket = sha.slice(0, 2);
  const dir = path.join(paths.raw, bucket);
  ensureDirSync(dir);
  const cleanExt = (ext || 'bin').toLowerCase().replace(/[^a-z0-9]/g, '') || 'bin';
  const rel = `raw/${bucket}/${sha}.${cleanExt}`;
  const abs = path.join(paths.root, rel);
  if (!fs.existsSync(abs)) await fsp.writeFile(abs, buffer);
  return { sha256: sha, uri: rel, abs };
}

export async function appendManifest(paths, row) {
  await appendJsonl(paths.manifest, {
    sha256: row.sha256,
    uri: row.uri,
    bytes: row.bytes,
    orig_name: row.orig_name,
    doc_id: row.doc_id,
    added_at: nowIso(),
  });
}

export async function loadManifest(paths) {
  const rows = await readJsonl(paths.manifest);
  const map = new Map();
  for (const r of rows) if (r?.sha256) map.set(r.sha256, r);
  return map;
}

/** kg verify：全量 sha256 + 引用完整性（方案 §16.1「内容寻址 + 可校验」） */
export async function verifyVault(v, { deep = true } = {}) {
  const problems = [];
  const stats = { files: 0, bytes: 0, checked: 0, missing: 0, mismatched: 0, orphanChunks: 0, danglingEdges: 0, edgesWithoutEvidence: 0 };

  // 1) manifest ↔ 文件
  const manifest = await loadManifest(v.paths);
  for (const [sha, row] of manifest) {
    stats.files++;
    const abs = path.join(v.dir, row.uri);
    if (!fs.existsSync(abs)) {
      stats.missing++;
      problems.push({ level: 'error', kind: 'missing-file', detail: row.uri, doc_id: row.doc_id });
      continue;
    }
    const st = await fsp.stat(abs);
    stats.bytes += st.size;
    if (deep) {
      const real = await sha256File(abs);
      stats.checked++;
      if (real !== sha) {
        stats.mismatched++;
        problems.push({ level: 'error', kind: 'hash-mismatch', detail: row.uri, expect: sha, actual: real, doc_id: row.doc_id });
      }
    }
  }

  // 2) catalog 引用完整性
  const db = v.db;
  const orphan = db.prepare('SELECT COUNT(*) c FROM chunk c LEFT JOIN doc d ON d.doc_id=c.doc_id WHERE d.doc_id IS NULL').get();
  stats.orphanChunks = Number(orphan.c);
  if (stats.orphanChunks) problems.push({ level: 'warn', kind: 'orphan-chunk', detail: `${stats.orphanChunks} 个 chunk 找不到所属文档` });

  const dangling = db.prepare(`
    SELECT COUNT(*) c FROM edge e
    WHERE NOT EXISTS(SELECT 1 FROM entity s WHERE s.entity_id=e.src_id)
       OR NOT EXISTS(SELECT 1 FROM entity t WHERE t.entity_id=e.dst_id)`).get();
  stats.danglingEdges = Number(dangling.c);
  if (stats.danglingEdges) problems.push({ level: 'warn', kind: 'dangling-edge', detail: `${stats.danglingEdges} 条边指向不存在的实体` });

  const noEv = db.prepare(`
    SELECT COUNT(*) c FROM edge e
    WHERE NOT EXISTS(SELECT 1 FROM edge_evidence v WHERE v.edge_id=e.edge_id)`).get();
  stats.edgesWithoutEvidence = Number(noEv.c);
  if (stats.edgesWithoutEvidence) problems.push({ level: 'warn', kind: 'edge-without-evidence', detail: `${stats.edgesWithoutEvidence} 条边没有原文证据（违反铁律二）` });

  // 3) 图 JSONL 与 SQLite 行数差异（提示需要 kg graph sync，不算错误）
  const entRows = await readJsonl(v.paths.graphEntities);
  const entCount = Number(db.prepare('SELECT COUNT(*) c FROM entity').get().c);
  if (entRows.length !== entCount) {
    problems.push({
      level: 'info',
      kind: 'graph-jsonl-sync',
      detail: `graph/entities.jsonl=${entRows.length} 行，catalog.entity=${entCount} 行；执行 kg graph sync 可对齐`,
    });
  }

  return { ok: problems.filter((p) => p.level === 'error').length === 0, stats, problems };
}

/* --------------------------------------------------------------- 格式化文本 */

export const README_FORMAT = `# 这个目录是什么（README-FORMAT）

> 这是 kgrag 的 **vault** —— 唯一需要备份和迁移的东西。
> 十年后即使代码失传，只靠文本编辑器 + grep + sqlite3 也能读懂全部内容。
> 判定标准只有一句：**五年后不写代码了，这些数据还能读出来吗？**

## 目录

| 路径 | 内容 | 可删？ |
|---|---|---|
| \`vault.json\` | 本库配置：schema 版本、域清单、定级规则、策略（人可读、可手改） | 否 |
| \`catalog.db\` | SQLite 单文件：文档台账 / 分块 / 抽取 / 实体 / 边 / 证据 / 审核 / 外发审计 | 否 |
| \`manifest.jsonl\` | 每个原始文件的 sha256 + 大小 + 入库时间 + 来源 | 否 |
| \`raw/<ab>/<sha256>.<ext>\` | 原始文件，内容寻址（ab = 哈希前两位分桶），**永不修改** | 否 |
| \`notes/\` | 你手写的笔记（Markdown + YAML front matter） | 否 |
| \`docs/\` | 由原始文件解析出的 Markdown（人可读，可从 raw 重建） | 可重建 |
| \`graph/entities.jsonl\` | 实体真相（一行一条） | 否（可手改） |
| \`graph/edges.jsonl\` | 关系真相（一行一条，含证据引用） | 否（可手改） |
| \`graph/alias_map.json\` | 别名 → canonical 实体 ID（长期资产） | 否 |
| \`entities/<type>/<id>.md\` | 实体档案卡（人可读、可手改） | 可重建 |
| \`self/\` | 数字分身语料层：决策日志 / 情境-反应 / 原则自述 / 风格档案 | **否** |
| \`policy/grants.jsonl\` | 外发授权记录（只追加，历史永不改写） | 否 |
| \`policy/changes.jsonl\` | 敏感度变更记录（只追加） | 否 |
| \`index/\` | 向量 / 图物化 / 倒排缓存 | **可整目录删除**，\`kg rebuild\` 重建 |
| \`.kgmeta/migrations/\` | schema 升级脚本 | 否 |
| \`.trash/\` | 软删除，保留 90 天 | 可删 |

## 三种格式（真相层只允许这三种）

- **Markdown（UTF-8, LF）**：人类可读的正文与笔记
- **JSONL（一行一条 JSON）**：实体/边/清单，可 \`git diff\`、可 \`jq\`、可 \`grep\`
- **SQLite（单文件）**：台账与可审计账本，\`sqlite3 catalog.db ".dump"\` 即得纯文本

禁止：pickle/自定义二进制/只有某个软件能读的数据库。

## 关键字段

### 文档（catalog.db \`doc\` 表 / Markdown front matter）

| 字段 | 含义 |
|---|---|
| \`doc_id\` | 可读语义 ID：\`doc:2026-03-01-a1b2c3\`（日期 + sha256 前 8 位） |
| \`sha256\` | 原始文件内容哈希，用于去重与防篡改（\`kg verify\`） |
| \`uri\` | **vault 内相对路径**（换盘符、换系统都不影响） |
| \`domain\` | work / learn / life / home / health / finance |
| \`sensitivity\` | L0 public / L1 internal / L2 personal / L3 secret |
| \`status\` | registered / parsed / chunked / extracted / failed / needs_ocr |
| \`observed_at\` | **文档日期**（不是入库日期），支撑"长期演化"查询 |

### 分块（\`chunk\` 表）

\`chunk_id\` / \`doc_id\` / \`seq\` / \`section_path\`（如 \`3.2 接口设计 > 幂等性\`）/ \`text\` /
\`seg\`（二元组分词文本，供 FTS5 中文检索）/ \`char_start\` / \`char_end\`（相对解析后正文的字符偏移，一切溯源的锚）。

### 边（\`edge\` 表 + \`graph/edges.jsonl\`）

\`edge_id = src_id|TYPE|dst_id\`；\`weight\` = 支持该边的证据数（引用计数，删文档时减到 0 才真删）；
\`description\` 必须是一句话、自包含、不用代词（它会被向量化，直接决定多跳召回）。

### 证据（\`edge_evidence\` 表）

\`edge_id\` + \`chunk_id\` + \`char_start\` + \`char_end\` + \`quote\`。
**每条边都必须能追到"哪份文档的哪一段原文"**（铁律二）。quote 在原文里做宽松匹配，对不上的抽取结果直接丢弃。

## 三条可执行的验证

\`\`\`bash
# 1) 拔网、关服务，只用文本工具
grep -rn "数据中台" vault/notes vault/docs
sqlite3 vault/catalog.db "select doc_id,title,sensitivity from doc limit 10;"

# 2) 校验所有原始文件未损坏
kg verify

# 3) 带走全部数据
kg export --format=markdown --out ./export
\`\`\`
`;