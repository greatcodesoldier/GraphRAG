/**
 * 中文友好的分词 + FTS5 查询构造
 *
 * 为什么不用 jieba：本工具要求零第三方依赖（离线、十年可跑）。
 * 用「CJK 二元组（bigram）+ latin 词」的方案：
 *  - 索引侧：把 "支付网关" 落成 "支付 付网 网关"（重叠二元组）
 *  - 查询侧：同样的切法，用「短语」匹配，既能命中专有名词又不依赖词典
 *  - 单字查询退化为 LIKE 扫描（个人库规模下毫秒级）
 * 这是 SQLite FTS5 做中文 BM25 的常见零依赖做法（方案 §5.5⑦ 的等价实现）。
 */

const CJK = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff]/;
const WORDY = /[0-9a-z_\-+#@.]/i;

/** 把文本切成 token 数组 */
export function tokenize(text) {
  const s = String(text ?? '');
  const tokens = [];
  let cjkRun = [];
  let wordRun = '';

  const flushCjk = () => {
    if (!cjkRun.length) return;
    if (cjkRun.length === 1) tokens.push(cjkRun[0]);
    else for (let i = 0; i < cjkRun.length - 1; i++) tokens.push(cjkRun[i] + cjkRun[i + 1]);
    cjkRun = [];
  };
  const flushWord = () => {
    if (!wordRun) return;
    tokens.push(wordRun.toLowerCase());
    wordRun = '';
  };

  for (const ch of s) {
    if (CJK.test(ch)) {
      flushWord();
      cjkRun.push(ch);
    } else if (WORDY.test(ch)) {
      flushCjk();
      wordRun += ch;
    } else {
      flushCjk();
      flushWord();
    }
  }
  flushCjk();
  flushWord();
  return tokens;
}

/** 索引侧：文本 → 空格分隔的分词文本（存进 chunk.seg 与 FTS5） */
export function segment(text) {
  return tokenize(text).join(' ');
}

/** 把一次查询切成若干「短语组」，每组内部是相邻 token（用短语匹配） */
export function queryGroups(q) {
  const s = String(q ?? '').trim();
  const groups = [];
  let cjkRun = [];
  let wordRun = '';

  const flushCjk = () => {
    if (!cjkRun.length) return;
    if (cjkRun.length === 1) groups.push([cjkRun[0]]);
    else {
      const toks = [];
      for (let i = 0; i < cjkRun.length - 1; i++) toks.push(cjkRun[i] + cjkRun[i + 1]);
      groups.push(toks);
    }
    cjkRun = [];
  };
  const flushWord = () => {
    if (!wordRun) return;
    groups.push([wordRun.toLowerCase()]);
    wordRun = '';
  };

  for (const ch of s) {
    if (CJK.test(ch)) {
      flushWord();
      cjkRun.push(ch);
    } else if (WORDY.test(ch)) {
      flushCjk();
      wordRun += ch;
    } else {
      flushCjk();
      flushWord();
    }
  }
  flushCjk();
  flushWord();
  return groups;
}

const esc = (t) => `"${t.replace(/"/g, '""')}"`;

/**
 * 用户查询 → 安全的 FTS5 MATCH 表达式。
 * 返回：
 *  - match          精确式（各短语 AND，召回准但可能过严）
 *  - matchAny       宽松式（全部二元组 OR，召回全，用于自然语言长句/补充召回）
 *  - singleCharOnly 单字查询（二元组索引命中不了，需 LIKE 回退）
 */
export function buildMatch(q) {
  const groups = queryGroups(q);
  if (!groups.length) return { match: null, matchAny: null, singleCharOnly: false };
  const singleCharOnly = groups.every((g) => g.length === 1 && g[0].length === 1);
  const parts = groups.map((g) => (g.length === 1 ? esc(g[0]) : `"${g.join(' ')}"`));
  const toks = [...new Set(tokenize(q))].filter(Boolean);
  return {
    match: parts.join(' AND '),
    matchAny: toks.length > 1 ? toks.map(esc).join(' OR ') : null,
    singleCharOnly,
    groups,
    tokens: toks,
  };
}

/**
 * 查询里的"原始词条"：CJK 连续串整体保留、拉丁词整体保留。
 * 高亮与 snippet 必须用原始词条——二元组直接拼回去会重复中间的汉字
 * （"知识库" → 知识 + 识库 → "知识识库"），永远匹配不到原文。
 */
export function queryTerms(q) {
  const s = String(q ?? '');
  const terms = [];
  let buf = '';
  let mode = null;
  for (const ch of s) {
    const m = CJK.test(ch) ? 'cjk' : WORDY.test(ch) ? 'word' : null;
    if (m !== mode) {
      if (buf) terms.push(buf);
      buf = '';
      mode = m;
    }
    if (m) buf += ch;
  }
  if (buf) terms.push(buf);
  return terms;
}

/** 极简高亮：把查询词在原文中出现的片段包上 <mark>（用于 Web 与 CLI） */
export function highlight(text, q, { radius = 40, maxSnippets = 3 } = {}) {
  const src = String(text ?? '');
  const terms = queryTerms(q).filter((t) => t.length >= 1);
  if (!terms.length) return [{ parts: [{ text: src.slice(0, radius * 2) }], text: src.slice(0, radius * 2) }];
  const spans = [];
  for (const term of terms) {
    let idx = 0;
    while (spans.length < maxSnippets * 4) {
      const at = src.indexOf(term, idx);
      if (at < 0) break;
      spans.push([at, at + term.length]);
      idx = at + term.length;
    }
  }
  if (!spans.length) return [{ parts: [{ text: src.slice(0, radius * 2) }], text: src.slice(0, radius * 2) }];
  spans.sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const sp of spans) {
    const last = merged[merged.length - 1];
    if (last && sp[0] <= last[1] + 4) last[1] = Math.max(last[1], sp[1]);
    else merged.push([...sp]);
  }
  const out = [];
  for (const [s, e] of merged.slice(0, maxSnippets)) {
    const parts = [];
    const from = Math.max(0, s - radius);
    const to = Math.min(src.length, e + radius);
    if (from > 0) parts.push({ text: '…' });
    parts.push({ text: src.slice(from, s) });
    parts.push({ text: src.slice(s, e), mark: true });
    parts.push({ text: src.slice(e, to) });
    if (to < src.length) parts.push({ text: '…' });
    out.push({ parts, text: parts.map((p) => p.text).join('') });
  }
  return out;
}

/** 估算 token 数（中文按字 ~0.7，英文按 4 字符 1 token 的粗略口径） */
export function estimateTokens(text) {
  const s = String(text ?? '');
  let cjk = 0;
  let other = 0;
  for (const ch of s) {
    if (CJK.test(ch)) cjk++;
    else other++;
  }
  return Math.ceil(cjk * 0.75 + other / 4);
}