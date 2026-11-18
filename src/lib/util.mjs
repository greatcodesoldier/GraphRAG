/**
 * 通用工具：哈希 / ID / 时间 / 文本规范化 / 参数解析 / 终端输出
 * 设计约束（方案 §16.2）：
 *  - 时间一律 UTC ISO-8601 文本
 *  - 文件名与文本一律 NFC 规范化（跨 OS 迁移）
 *  - 主键用可读语义 ID（grep 友好）
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

/* ------------------------------------------------------------------ 时间 */

export function nowIso() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
}

export function todayIso() {
  return nowIso().slice(0, 10);
}

/** 把各种日期写法归一为 YYYY-MM-DD（读不出来就返回输入本身） */
export function normalizeDate(v) {
  if (!v) return null;
  const s = String(v).trim();
  let m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (m) return `${m[1]}-${String(m[2]).padStart(2, '0')}-${String(m[3]).padStart(2, '0')}`;
  m = s.match(/^(\d{4})-(\d{2})-(\d{2})T/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  return s;
}

/* ---------------------------------------------------------------- 哈希/ID */

export function sha256Bytes(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function sha256Text(str) {
  return sha256Bytes(Buffer.from(str, 'utf8'));
}

export async function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  const stream = fs.createReadStream(filePath);
  return await new Promise((resolve, reject) => {
    stream.on('data', (c) => hash.update(c));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

/** 文本 → 可读短哈希（用于 chunk_id 等） */
export function shortHash(str, len = 12) {
  return sha256Text(str).slice(0, len);
}

/** doc_id = doc:<文档日期>-<sha8>（方案 §5.3 要点 5） */
export function makeDocId(dateOrNull, sha256) {
  const d = normalizeDate(dateOrNull) || todayIso();
  return `doc:${d}-${sha256.slice(0, 8)}`;
}

export function makeChunkId(docId, seq, text) {
  return `c_${shortHash(`${docId}#${seq}#${text.slice(0, 120)}`)}`;
}

export function makeRunId(stage) {
  return `run:${stage}:${nowIso().replace(/[-:]/g, '').replace('T', '-').replace('Z', '')}-${crypto
    .randomBytes(2)
    .toString('hex')}`;
}

/** 实体名 → 语义 slug：保留中文，latin 小写，去空白与标点 */
export function slugName(name) {
  const s = normalizeNfc(String(name || ''))
    .trim()
    .toLowerCase()
    // 去掉标点与空白（保留中文、字母、数字、连字符）
    .replace(/[\s\u3000]+/g, '')
    .replace(/[!-\/:-@\[-`{-~\u2010-\u2027\u3001-\u303f\uff01-\uff65]/g, '')
    .replace(/[（）()【】\[\]《》〈〉「」『』"'“”‘’·、，。；：！？…—－]/g, '')
    .replace(/-{2,}/g, '-');
  return s || shortHash(name, 8);
}

export function makeEntityId(type, name) {
  return `${String(type || 'thing').toLowerCase()}:${slugName(name)}`;
}

export function makeEdgeId(srcId, type, dstId) {
  return `${srcId}|${type}|${dstId}`;
}

/* -------------------------------------------------------------- 文本规范化 */

export function normalizeNfc(s) {
  return String(s ?? '').normalize('NFC');
}

/** 用于 quote 校验的宽松归一化：去空白、统一全半角、去标点差异 */
export function looseText(s) {
  return normalizeNfc(s ?? '')
    .replace(/[\s\u3000]+/g, '')
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[\uff01-\uff5e]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/[，。；：、（）【】《》？！“”‘’…—－·]/g, '')
    .toLowerCase();
}

/** quote 是否真的存在于原文（方案 §6.4 的防幻觉硬闸门） */
export function quoteExists(quote, text) {
  if (!quote || !text) return false;
  const q = looseText(quote);
  if (q.length < 2) return false;
  return looseText(text).includes(q);
}

/** 文件系统安全名（Windows 保留名 / 非法字符） */
const WIN_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
export function safeFileName(name, maxLen = 100) {
  let base = normalizeNfc(String(name || 'file'))
    .replace(/[\\/:*?"<>|\r\n\t]/g, '-')
    .replace(/\s+/g, ' ')
    .replace(/[. ]+$/, '')
    .trim();
  if (!base) base = 'file';
  if (WIN_RESERVED.test(base)) base = `_${base}`;
  if (base.length > maxLen) {
    const ext = path.extname(base).slice(0, 12);
    base = base.slice(0, maxLen - ext.length) + ext;
  }
  return base;
}

export function humanBytes(n) {
  if (n == null) return '-';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let v = Number(n);
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 10 || i === 0 ? Math.round(v) : v.toFixed(1)}${u[i]}`;
}

/* ------------------------------------------------------------------- 文件 */

export function ensureDirSync(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

export function readJsonSync(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

export function writeJsonSync(file, data) {
  ensureDirSync(path.dirname(file));
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n', 'utf8');
}

export async function readJsonl(file) {
  let raw;
  try {
    raw = await fsp.readFile(file, 'utf8');
  } catch {
    return [];
  }
  const out = [];
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    try {
      out.push(JSON.parse(t));
    } catch {
      /* 坏行跳过，verify 会单独报告 */
    }
  }
  return out;
}

export async function appendJsonl(file, obj) {
  ensureDirSync(path.dirname(file));
  await fsp.appendFile(file, JSON.stringify(obj) + '\n', 'utf8');
}

export async function writeJsonl(file, rows) {
  ensureDirSync(path.dirname(file));
  await fsp.writeFile(file, rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''), 'utf8');
}

/* --------------------------------------------------------------- 参数解析 */

/**
 * 迷你 argv 解析：支持 --key value / --key=value / --flag / 位置参数
 * 例：parseArgs(argv, {bool:['all'], alias:{d:'domain'}})
 */
export function parseArgs(argv, { bool = [], alias = {} } = {}) {
  const out = { _: [] };
  const boolSet = new Set(bool);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      out._.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith('--')) {
      let key = a.slice(2);
      let val;
      const eq = key.indexOf('=');
      if (eq >= 0) {
        val = key.slice(eq + 1);
        key = key.slice(0, eq);
      }
      if (alias[key]) key = alias[key];
      if (val === undefined) {
        if (boolSet.has(key)) {
          val = true;
        } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
          val = argv[++i];
        } else {
          val = true;
        }
      }
      if (out[key] !== undefined) {
        out[key] = Array.isArray(out[key]) ? [...out[key], val] : [out[key], val];
      } else out[key] = val;
    } else if (a.startsWith('-') && a.length > 1 && a !== '-') {
      const key = alias[a.slice(1)] || a.slice(1);
      if (boolSet.has(key)) out[key] = true;
      else if (i + 1 < argv.length && !argv[i + 1].startsWith('-')) out[key] = argv[++i];
      else out[key] = true;
    } else {
      out._.push(a);
    }
  }
  return out;
}

/* ----------------------------------------------------------------- 终端 */

const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const c = (code) => (s) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : String(s));
export const color = {
  dim: c('2'),
  bold: c('1'),
  red: c('31'),
  green: c('32'),
  yellow: c('33'),
  blue: c('34'),
  magenta: c('35'),
  cyan: c('36'),
  gray: c('90'),
};

export function table(rows, headers) {
  if (!rows.length) return '';
  const cols = headers || Object.keys(rows[0]);
  const width = cols.map((k) =>
    Math.max(displayWidth(k), ...rows.map((r) => displayWidth(fmtCell(r[k])))),
  );
  const line = (cells) => cells.map((v, i) => pad(fmtCell(v), width[i])).join('  ');
  const out = [line(cols), width.map((w) => '─'.repeat(w)).join('  ')];
  for (const r of rows) out.push(line(cols.map((k) => r[k])));
  return out.join('\n');
}

function fmtCell(v) {
  if (v == null) return '';
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : v.toFixed(2);
  return String(v);
}

function displayWidth(s) {
  let w = 0;
  for (const ch of String(s)) w += /[\u1100-\u115f\u2e80-\ua4cf\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/.test(ch) ? 2 : 1;
  return w;
}

function pad(s, w) {
  const diff = w - displayWidth(s);
  return diff > 0 ? s + ' '.repeat(diff) : s;
}

export function log(msg = '') {
  process.stdout.write(msg + '\n');
}

export function fail(msg) {
  process.stderr.write(color.red(msg) + '\n');
}

/** 简单事务包装（node:sqlite 无内置事务 API） */
export function withTx(db, fn) {
  db.exec('BEGIN');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* ignore */
    }
    throw e;
  }
}

export function chunkArray(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function truncate(s, n = 80) {
  const str = String(s ?? '').replace(/\s+/g, ' ');
  return str.length > n ? str.slice(0, n) + '…' : str;
}