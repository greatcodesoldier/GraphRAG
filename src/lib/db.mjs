/**
 * catalog.db —— SQLite 单文件台账（方案 §5.3）
 *
 * 这是「可审计的原始账本」，图库只是物化的查询视图。
 * 九条可移植性要点全部落实：
 *  1. 只用 SQLite 单文件
 *  2. schema 版本用 PRAGMA user_version + .kgmeta/migrations
 *  3. 备份用 VACUUM INTO
 *  4. 时间一律 UTC ISO-8601 文本
 *  5. 主键用可读语义 ID
 *  6. 原始文件不进 BLOB（放 raw/ 内容寻址）
 *  7. 中文全文用 FTS5 + 二元组分词文本
 *  8. 每张业务表都带 domain + sensitivity
 *  9. 所有路径都是 vault 内相对路径
 */
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ensureDirSync } from './util.mjs';

export const SCHEMA_VERSION = 1;

const SCHEMA_SQL = `
PRAGMA foreign_keys = ON;

-- 文档与版本
CREATE TABLE IF NOT EXISTS doc (
  doc_id      TEXT PRIMARY KEY,
  sha256      TEXT NOT NULL,
  uri         TEXT NOT NULL,              -- vault 内相对路径（raw/ab/xxxx.pdf）
  orig_name   TEXT,
  title       TEXT,
  source_type TEXT,                       -- md/txt/html/docx/xlsx/pdf/...
  domain      TEXT NOT NULL DEFAULT 'life',
  sensitivity TEXT NOT NULL DEFAULT 'L2',
  lang        TEXT DEFAULT 'zh',
  bytes       INTEGER,
  pages       INTEGER,
  char_count  INTEGER,
  status      TEXT DEFAULT 'registered',  -- registered/parsed/chunked/extracted/failed/needs_ocr
  tags_json   TEXT,
  observed_at TEXT,                       -- 文档日期（不是入库日期）
  supersedes_json TEXT,
  error       TEXT,
  needs_graph INTEGER DEFAULT 1,
  parsed_uri  TEXT,                       -- docs/xx.md 相对路径
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS doc_sha  ON doc(sha256);
CREATE INDEX IF NOT EXISTS doc_domain ON doc(domain, sensitivity);
CREATE INDEX IF NOT EXISTS doc_status ON doc(status);

-- 运行台账（铁律一：可重放）
CREATE TABLE IF NOT EXISTS run (
  run_id       TEXT PRIMARY KEY,
  stage        TEXT NOT NULL,       -- parse/chunk/extract/embed/community/align
  model        TEXT,
  prompt_ver   TEXT,
  ontology_ver TEXT,
  params_json  TEXT,
  doc_scope    TEXT,
  started_at   TEXT,
  ended_at     TEXT,
  tokens_in    INTEGER DEFAULT 0,
  tokens_out   INTEGER DEFAULT 0,
  cost_usd     REAL DEFAULT 0,
  status       TEXT,
  error        TEXT
);

-- 分块（带 char span，一切溯源的锚）
CREATE TABLE IF NOT EXISTS chunk (
  chunk_id    TEXT PRIMARY KEY,
  doc_id      TEXT NOT NULL,
  seq         INTEGER NOT NULL,
  section_path TEXT,
  text        TEXT NOT NULL,
  seg         TEXT NOT NULL,          -- 二元组分词文本（FTS5 索引用）
  char_start  INTEGER,
  char_end    INTEGER,
  token_count INTEGER,
  domain      TEXT,
  sensitivity TEXT,
  run_id      TEXT
);
CREATE INDEX IF NOT EXISTS chunk_doc ON chunk(doc_id, seq);
CREATE INDEX IF NOT EXISTS chunk_dom ON chunk(domain, sensitivity);

CREATE VIRTUAL TABLE IF NOT EXISTS chunk_fts USING fts5(
  seg,
  title,
  section_path,
  chunk_id UNINDEXED,
  doc_id UNINDEXED,
  tokenize = 'unicode61 remove_diacritics 2'
);

-- 抽取原样（保留 LLM 原始输出，便于事后重放与比对）
CREATE TABLE IF NOT EXISTS extraction (
  ext_id      TEXT PRIMARY KEY,
  chunk_id    TEXT NOT NULL,
  run_id      TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  ok          INTEGER,
  reject_reason TEXT,
  chunk_hash  TEXT,               -- 内容哈希缓存键（省钱 40%+）
  created_at  TEXT
);
CREATE INDEX IF NOT EXISTS extraction_chunk ON extraction(chunk_id);
CREATE INDEX IF NOT EXISTS extraction_hash ON extraction(chunk_hash);

-- 实体
CREATE TABLE IF NOT EXISTS entity (
  entity_id   TEXT PRIMARY KEY,     -- person:zhang-san / project:数据中台
  type        TEXT NOT NULL,
  name        TEXT NOT NULL,
  normalized  TEXT NOT NULL,
  aliases_json TEXT,
  description TEXT,
  merged_into TEXT,                 -- 对齐归并链（可逆）
  confidence  REAL,
  domain      TEXT,
  sensitivity TEXT,
  observed_at TEXT,
  source      TEXT,                 -- llm | manual | import
  created_at  TEXT
);
CREATE INDEX IF NOT EXISTS entity_type ON entity(type);
CREATE INDEX IF NOT EXISTS entity_norm ON entity(normalized);
CREATE INDEX IF NOT EXISTS entity_dom  ON entity(domain, sensitivity);

CREATE TABLE IF NOT EXISTS mention (
  mention_id TEXT PRIMARY KEY,
  chunk_id   TEXT NOT NULL,
  entity_id  TEXT NOT NULL,
  surface    TEXT,
  char_start INTEGER,
  char_end   INTEGER
);
CREATE INDEX IF NOT EXISTS mention_chunk ON mention(chunk_id);
CREATE INDEX IF NOT EXISTS mention_entity ON mention(entity_id);

CREATE TABLE IF NOT EXISTS edge (
  edge_id     TEXT PRIMARY KEY,     -- src|TYPE|dst
  src_id      TEXT NOT NULL,
  dst_id      TEXT NOT NULL,
  type        TEXT NOT NULL,
  description TEXT,
  weight      REAL DEFAULT 1,       -- 引用计数：支持该边的证据数
  confidence  REAL,
  domain      TEXT,
  sensitivity TEXT,
  cross_domain INTEGER DEFAULT 0,
  observed_at TEXT,
  valid_to    TEXT,
  source      TEXT,
  created_at  TEXT
);
CREATE INDEX IF NOT EXISTS edge_src ON edge(src_id);
CREATE INDEX IF NOT EXISTS edge_dst ON edge(dst_id);
CREATE INDEX IF NOT EXISTS edge_type ON edge(type);
CREATE INDEX IF NOT EXISTS edge_dom ON edge(domain, sensitivity);

CREATE TABLE IF NOT EXISTS edge_evidence (
  edge_id    TEXT NOT NULL,
  chunk_id   TEXT NOT NULL,
  doc_id     TEXT,
  char_start INTEGER,
  char_end   INTEGER,
  quote      TEXT NOT NULL,
  run_id     TEXT,
  PRIMARY KEY (edge_id, chunk_id, quote)
);
CREATE INDEX IF NOT EXISTS ev_chunk ON edge_evidence(chunk_id);
CREATE INDEX IF NOT EXISTS ev_doc ON edge_evidence(doc_id);

-- 别名表（长期资产，可手改）
CREATE TABLE IF NOT EXISTS alias (
  alias      TEXT PRIMARY KEY,
  entity_id  TEXT NOT NULL,
  source     TEXT,
  created_at TEXT
);

-- 已知不相同的负例（避免每次重跑都花钱判断同一对）
CREATE TABLE IF NOT EXISTS known_distinct (
  a TEXT NOT NULL,
  b TEXT NOT NULL,
  reason TEXT,
  created_at TEXT,
  PRIMARY KEY (a, b)
);

-- 审核队列
CREATE TABLE IF NOT EXISTS review (
  item_id     TEXT PRIMARY KEY,
  kind        TEXT,                -- entity_merge / edge_low_conf / schema_miss / doc_classify
  ref_id      TEXT,
  payload_json TEXT,
  status      TEXT DEFAULT 'pending', -- pending/approved/rejected/edited
  reviewer    TEXT,
  reviewed_at TEXT,
  note        TEXT,
  created_at  TEXT
);
CREATE INDEX IF NOT EXISTS review_status ON review(status, kind);

-- 外发审计（方案 §7.5④：无论成败都记录）
CREATE TABLE IF NOT EXISTS egress (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  at         TEXT NOT NULL,
  purpose    TEXT,
  provider   TEXT,
  route      TEXT,                -- external | local_only
  decision   TEXT,                -- allow | deny | needs_authorization
  doc_ids    TEXT,
  chunk_ids  TEXT,
  bytes      INTEGER,
  tokens_in  INTEGER,
  tokens_out INTEGER,
  grant_id   TEXT,
  sensitivity TEXT,
  ok         INTEGER,
  error      TEXT,
  dry_run    INTEGER DEFAULT 0
);
CREATE INDEX IF NOT EXISTS egress_at ON egress(at);

-- 授权（只追加；撤销也是追加一条）
CREATE TABLE IF NOT EXISTS grant (
  grant_id    TEXT PRIMARY KEY,
  doc_id      TEXT,
  purpose_json TEXT,
  target      TEXT,
  provider    TEXT,
  expires     TEXT,
  reason      TEXT,
  approved_by TEXT,
  created     TEXT,
  revoked     TEXT
);

-- 向量缓存（可丢弃、可重建）
CREATE TABLE IF NOT EXISTS vec (
  owner_id   TEXT PRIMARY KEY,
  kind       TEXT NOT NULL,        -- chunk | entity
  model      TEXT,
  dim        INTEGER,
  vec        BLOB,
  created_at TEXT
);
CREATE INDEX IF NOT EXISTS vec_kind ON vec(kind);

-- 决策日志索引（D6 / self/ 层，正文仍是 Markdown）
CREATE TABLE IF NOT EXISTS self_log (
  id         TEXT PRIMARY KEY,
  date       TEXT,
  domain     TEXT,
  stakes     TEXT,
  reversible TEXT,
  mood       TEXT,
  confidence INTEGER,
  backfilled INTEGER DEFAULT 0,
  reviewed   INTEGER DEFAULT 0,
  path       TEXT,
  created_at TEXT
);

-- 运行态探测结果（本地模型就绪状态等）
CREATE TABLE IF NOT EXISTS local_runtime (
  name       TEXT PRIMARY KEY,
  ready      INTEGER DEFAULT 0,
  detail     TEXT,
  checked_at TEXT
);

CREATE TABLE IF NOT EXISTS setting (
  k TEXT PRIMARY KEY,
  v TEXT
);
`;

export function openDb(dbPath, { readonly = false } = {}) {
  ensureDirSync(path.dirname(dbPath));
  const db = new DatabaseSync(dbPath, { readOnly: readonly });
  if (!readonly) {
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA synchronous = NORMAL');
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('PRAGMA foreign_keys = ON');
    migrate(db);
  }
  return db;
}

export function migrate(db) {
  const row = db.prepare('PRAGMA user_version').get();
  const current = Number(row?.user_version ?? 0);
  if (current === 0) {
    db.exec(SCHEMA_SQL);
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    return { from: 0, to: SCHEMA_VERSION };
  }
  if (current < SCHEMA_VERSION) {
    // 未来版本在这里按序执行迁移脚本（.kgmeta/migrations）
    db.exec(SCHEMA_SQL); // 幂等：CREATE IF NOT EXISTS 兜底
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    return { from: current, to: SCHEMA_VERSION };
  }
  return { from: current, to: current };
}

/* --------------------------------------------------------------- 便捷封装 */

export const q = {
  all: (db, sql, ...params) => db.prepare(sql).all(...params),
  get: (db, sql, ...params) => db.prepare(sql).get(...params),
  run: (db, sql, ...params) => db.prepare(sql).run(...params),
  pluck: (db, sql, ...params) => {
    const r = db.prepare(sql).get(...params);
    return r ? Object.values(r)[0] : undefined;
  },
};

export function ftsInsert(db, { seg, title, sectionPath, chunkId, docId }) {
  db.prepare(
    'INSERT INTO chunk_fts(seg, title, section_path, chunk_id, doc_id) VALUES (?, ?, ?, ?, ?)',
  ).run(seg, title || '', sectionPath || '', chunkId, docId);
}

export function ftsDeleteByDoc(db, docId) {
  db.prepare('DELETE FROM chunk_fts WHERE doc_id = ?').run(docId);
}

export function ftsDeleteByChunk(db, chunkId) {
  db.prepare('DELETE FROM chunk_fts WHERE chunk_id = ?').run(chunkId);
}

export function setSetting(db, k, v) {
  db.prepare('INSERT INTO setting(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(
    k,
    typeof v === 'string' ? v : JSON.stringify(v),
  );
}

export function getSetting(db, k, fallback = null) {
  const r = db.prepare('SELECT v FROM setting WHERE k = ?').get(k);
  if (!r) return fallback;
  try {
    return JSON.parse(r.v);
  } catch {
    return r.v;
  }
}

export function tableCounts(db) {
  const tables = [
    'doc',
    'chunk',
    'entity',
    'edge',
    'edge_evidence',
    'mention',
    'extraction',
    'review',
    'egress',
    'alias',
    'self_log',
    'run',
    'vec',
  ];
  const out = {};
  for (const t of tables) {
    try {
      out[t] = Number(Object.values(db.prepare(`SELECT COUNT(*) c FROM ${t}`).get())[0]);
    } catch {
      out[t] = null;
    }
  }
  return out;
}