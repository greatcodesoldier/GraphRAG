/**
 * YAML front matter 解析（零依赖，只支持本方案需要的子集）
 *
 * 支持：
 *   ---
 *   id: doc:2026-03-01-a1b2c3
 *   domain: work
 *   tags: [项目/数据中台, 决策]
 *   supersedes:
 *     - doc:xxx
 *   ---
 * 不认识的行一律忽略（人写的笔记不应该因为一个怪字段就入库失败）。
 */
import { normalizeNfc } from './util.mjs';

export function splitFrontMatter(raw) {
  const text = normalizeNfc(String(raw ?? '')).replace(/^\uFEFF/, '');
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!m) return { front: null, body: text };
  return { front: parseYamlSubset(m[1]), body: text.slice(m[0].length) };
}

export function parseYamlSubset(src) {
  const out = {};
  const lines = String(src ?? '').split(/\r?\n/);
  let lastKey = null;
  for (const rawLine of lines) {
    const line = rawLine.replace(/\s+$/, '');
    if (!line.trim() || line.trim().startsWith('#')) continue;
    // 块状列表
    const listItem = line.match(/^\s*-\s+(.*)$/);
    if (listItem && lastKey) {
      if (!Array.isArray(out[lastKey])) out[lastKey] = [];
      out[lastKey].push(scalar(listItem[1]));
      continue;
    }
    const kv = line.match(/^([A-Za-z0-9_.\-\u4e00-\u9fff]+)\s*:\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1];
    const rest = kv[2];
    lastKey = key;
    if (rest === '') {
      out[key] = undefined; // 可能是块状列表的父节点
      continue;
    }
    out[key] = scalar(rest);
  }
  for (const k of Object.keys(out)) if (out[k] === undefined) out[k] = [];
  return out;
}

function scalar(s) {
  const t = String(s).trim();
  if (!t) return '';
  if (t.startsWith('[') && t.endsWith(']')) {
    const inner = t.slice(1, -1).trim();
    if (!inner) return [];
    return inner.split(',').map((x) => unquote(x.trim()));
  }
  if (t === 'true') return true;
  if (t === 'false') return false;
  if (t === 'null' || t === '~') return null;
  if (/^-?\d+$/.test(t)) return Number(t);
  if (/^-?\d*\.\d+$/.test(t)) return Number(t);
  return unquote(t);
}

function unquote(s) {
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  return s;
}

/** 生成 front matter 文本（写回 Markdown 时用） */
export function buildFrontMatter(obj) {
  const lines = ['---'];
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    if (Array.isArray(v)) {
      lines.push(`${k}: [${v.map((x) => String(x)).join(', ')}]`);
    } else if (typeof v === 'object') {
      lines.push(`${k}: ${JSON.stringify(v)}`);
    } else {
      lines.push(`${k}: ${v}`);
    }
  }
  lines.push('---');
  return lines.join('\n') + '\n';
}