/**
 * 结构感知分块（方案 §6.2）
 *
 * 原则：结构优先，长度兜底，永不断语义单元。
 *  - 先按 Markdown 标题层级切，章节路径存 section_path
 *  - 单节 < minChars → 与相邻同级节合并
 *  - 单节 > maxChars → 按段落切，段落优先、句子次之
 *  - 表格整表一块（超长按行组切并复制表头）；代码块/列表不跨块切开
 *  - overlap 用「向前扩展 char_start」实现，保证 chunk.text 永远等于
 *    markdown.slice(charStart, charEnd)（前缀除外）——这样 quote 校验与偏移量溯源都不会错
 */
import { segment, estimateTokens } from './tokenize.mjs';

export function chunkMarkdown(markdown, opts = {}) {
  const {
    title = '',
    targetChars = 650,
    minChars = 260,
    maxChars = 1100,
    overlapChars = 90,
    contextPrefix = true,
  } = opts;

  const md = String(markdown ?? '').replace(/\r\n?/g, '\n');
  if (!md.trim()) return [];

  const blocks = scanBlocks(md);
  const sections = groupSections(blocks, md, title);

  /** @type {Array<{sectionPath:string,start:number,end:number}>} */
  const ranges = [];
  for (const sec of sections) {
    for (const r of splitSection(sec, md, { targetChars, maxChars, overlapChars })) ranges.push(r);
  }

  // 合并过小的相邻块（同章节内）
  const merged = mergeSmall(ranges, md, { minChars, maxChars });

  return merged.map((r, i) => {
    const body = md.slice(r.start, r.end);
    const prefix = contextPrefix
      ? `文档：${title || '未命名'} ｜ 章节：${r.sectionPath || '正文'}\n`
      : '';
    const llmText = prefix + body;
    return {
      seq: i,
      sectionPath: r.sectionPath || '',
      // text = 正文精确切片（保证 chunk.text === markdown.slice(charStart, charEnd)，溯源不出错）
      text: body,
      // llmText = 带上下文前缀的版本（喂给 LLM 时用，方案 §6.2 规则 6）
      llmText,
      charStart: r.start,
      charEnd: r.end,
      tokenCount: estimateTokens(llmText),
      // seg 包含前缀 token，让"文档标题/章节名"也能被全文检索命中
      seg: segment(llmText),
    };
  });
}

/* ---------------------------------------------------------------- 扫描块 */

function scanBlocks(md) {
  const lines = md.split('\n');
  const blocks = [];
  let offset = 0;
  let i = 0;
  let inFence = false;
  let fenceStart = 0;
  let fenceLang = '';

  const push = (start, end, type, extra = {}) => {
    blocks.push({ start, end, type, ...extra });
  };

  while (i < lines.length) {
    const line = lines[i];
    const lineStart = offset;
    const lineEnd = offset + line.length;

    // 代码围栏
    const fence = line.match(/^\s*(```+|~~~+)\s*([\w+-]*)\s*$/);
    if (inFence) {
      if (fence && fence[1][0] === fenceLang) {
        inFence = false;
        push(fenceStart, lineEnd, 'code', { lang: fence[2] || '' });
      }
      offset = lineEnd + 1;
      i++;
      continue;
    }
    if (fence) {
      inFence = true;
      fenceLang = fence[1][0];
      fenceStart = lineStart;
      offset = lineEnd + 1;
      i++;
      continue;
    }

    // 标题
    const h = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (h) {
      push(lineStart, lineEnd, 'heading', { level: h[1].length, text: normalizeHeadingText(h[2]) });
      offset = lineEnd + 1;
      i++;
      continue;
    }

    // 空行
    if (!line.trim()) {
      offset = lineEnd + 1;
      i++;
      continue;
    }

    // 表格（连续以 | 开头的行）
    if (/^\s*\|/.test(line)) {
      let j = i;
      let end = lineEnd;
      while (j < lines.length && /^\s*\|/.test(lines[j])) {
        end = offset + (lines.slice(i, j + 1).join('\n')).length;
        j++;
      }
      // 重算精确 end
      const startOff = lineStart;
      const blockText = lines.slice(i, j).join('\n');
      end = startOff + blockText.length;
      push(startOff, end, 'table', { rows: blockText.split('\n') });
      offset = end + 1;
      i = j;
      continue;
    }

    // 列表（连续 - / * / 数字. 开头）
    if (/^\s*(?:[-*+]|\d+[.)])\s+/.test(line)) {
      let j = i;
      while (j < lines.length && (/^\s*(?:[-*+]|\d+[.)])\s+/.test(lines[j]) || /^\s{2,}\S/.test(lines[j]))) j++;
      const blockText = lines.slice(i, j).join('\n');
      push(lineStart, lineStart + blockText.length, 'list');
      offset = lineStart + blockText.length + 1;
      i = j;
      continue;
    }

    // 普通段落：连续非空、非特殊行
    let j = i;
    while (
      j + 1 < lines.length &&
      lines[j + 1].trim() &&
      !/^(#{1,6})\s+/.test(lines[j + 1]) &&
      !/^\s*\|/.test(lines[j + 1]) &&
      !/^\s*(?:[-*+]|\d+[.)])\s+/.test(lines[j + 1]) &&
      !/^\s*(```+|~~~+)/.test(lines[j + 1])
    ) {
      j++;
    }
    const blockText = lines.slice(i, j + 1).join('\n');
    push(lineStart, lineStart + blockText.length, 'para');
    offset = lineStart + blockText.length + 1;
    i = j + 1;
  }
  return blocks;
}

function normalizeHeadingText(t) {
  return String(t)
    .replace(/[*_`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/* -------------------------------------------------------------- 分节 */

function groupSections(blocks, md, title) {
  const sections = [];
  const stack = []; // {level, text}
  let cur = null;

  const flush = () => {
    if (!cur) return;
    const start = Math.min(...cur.starts);
    const end = Math.max(...cur.ends);
    if (end > start) sections.push({ path: cur.path, start, end });
    cur = null;
  };

  for (const b of blocks) {
    if (b.type === 'heading') {
      // 关闭层级 >= 当前标题的栈
      while (stack.length && stack[stack.length - 1].level >= b.level) stack.pop();
      flush();
      stack.push({ level: b.level, text: b.text });
      cur = { path: stack.map((s) => s.text).join(' > '), starts: [], ends: [] };
      // 标题本身算进章节起点（保留在 chunk 里，便于人读）
      cur.starts.push(b.start);
      cur.ends.push(b.end);
      continue;
    }
    const path = stack.length ? stack.map((s) => s.text).join(' > ') : title || '正文';
    if (!cur) cur = { path, starts: [], ends: [] };
    cur.starts.push(b.start);
    cur.ends.push(b.end);
  }
  flush();
  return sections;
}

/* ------------------------------------------------------------ 章节内切分 */

function splitSection(sec, md, { targetChars, maxChars, overlapChars }) {
  const text = md.slice(sec.start, sec.end);
  const len = sec.end - sec.start;
  if (len <= maxChars) return [{ sectionPath: sec.path, start: sec.start, end: sec.end }];

  // 在章节范围内重新扫描块，按目标长度打包
  const inner = scanBlocks(text);
  const out = [];
  let bufStart = null;
  let bufEnd = null;
  const pushBuf = () => {
    if (bufStart == null) return;
    out.push({ sectionPath: sec.path, start: sec.start + bufStart, end: sec.start + bufEnd });
    bufStart = null;
    bufEnd = null;
  };

  for (const b of inner) {
    const bLen = b.end - b.start;
    if (bLen > maxChars) {
      pushBuf();
      // 原子块超长 → 内部再切
      for (const [s, e] of splitOversizeBlock(text, b, { maxChars })) {
        out.push({ sectionPath: sec.path, start: sec.start + s, end: sec.start + e });
      }
      continue;
    }
    if (bufStart == null) {
      bufStart = b.start;
      bufEnd = b.end;
    } else if (bufEnd - bufStart + (b.end - b.start) <= targetChars) {
      bufEnd = b.end;
    } else {
      pushBuf();
      bufStart = b.start;
      bufEnd = b.end;
    }
  }
  pushBuf();

  // 加 overlap：把下一块起点向前挪，使其包含上一块尾部
  if (overlapChars > 0) {
    for (let i = 1; i < out.length; i++) {
      const prevEnd = out[i - 1].end;
      const minStart = out[i - 1].start + 1;
      const newStart = Math.max(minStart, Math.min(out[i].start, prevEnd - overlapChars));
      if (newStart < out[i].start) out[i].start = newStart;
    }
  }
  return out;
}

function splitOversizeBlock(text, block, { maxChars }) {
  const blockText = text.slice(block.start, block.end);
  if (block.type === 'table') {
    // 整表一块；超长按行组切并重复表头
    const rows = blockText.split('\n');
    const header = rows.slice(0, 2);
    const groups = [];
    let cur = [];
    let curLen = header.join('\n').length;
    for (const row of rows.slice(2)) {
      if (curLen + row.length > maxChars && cur.length) {
        groups.push([...header, ...cur]);
        cur = [];
        curLen = header.join('\n').length;
      }
      cur.push(row);
      curLen += row.length + 1;
    }
    if (cur.length) groups.push([...header, ...cur]);
    const out = [];
    let off = block.start;
    for (const g of groups) {
      const s = blockText.indexOf(g[g.length - 1], off - block.start);
      const seg = g.join('\n');
      out.push([off, off + seg.length]);
      off += seg.length;
    }
    return out.length ? out : [[block.start, block.end]];
  }
  if (block.type === 'code') {
    const lines = blockText.split('\n');
    const out = [];
    let cur = [];
    let curLen = 0;
    let off = block.start;
    for (const l of lines) {
      if (curLen + l.length > maxChars && cur.length) {
        const seg = cur.join('\n');
        out.push([off, off + seg.length]);
        off += seg.length + 1;
        cur = [];
        curLen = 0;
      }
      cur.push(l);
      curLen += l.length + 1;
    }
    if (cur.length) {
      const seg2 = cur.join('\n');
      out.push([off, off + seg2.length]);
    }
    return out;
  }
  // 段落：先按句号类切，再硬切
  const out = [];
  let cursor = block.start;
  while (cursor < block.end) {
    let end = Math.min(cursor + maxChars, block.end);
    if (end < block.end) {
      const window = text.slice(cursor, end);
      const cut = Math.max(
        window.lastIndexOf('。'),
        window.lastIndexOf('！'),
        window.lastIndexOf('？'),
        window.lastIndexOf('\n'),
        window.lastIndexOf('；'),
      );
      if (cut > maxChars * 0.4) end = cursor + cut + 1;
    }
    out.push([cursor, end]);
    cursor = end;
    // 跳过行首空白
    while (cursor < block.end && /\s/.test(text[cursor])) cursor++;
  }
  return out;
}

/* -------------------------------------------------------------- 合并小块 */

function mergeSmall(ranges, md, { minChars, maxChars }) {
  const out = [];
  for (const r of ranges) {
    const len = r.end - r.start;
    const prev = out[out.length - 1];
    if (
      prev &&
      len < minChars &&
      prev.sectionPath === r.sectionPath &&
      prev.end - prev.start + len <= maxChars
    ) {
      prev.end = r.end;
      continue;
    }
    out.push({ ...r });
  }
  // 末尾过小的块向前合并
  if (out.length > 1) {
    const last = out[out.length - 1];
    const prev = out[out.length - 2];
    if (last.end - last.start < minChars * 0.6 && prev.end - prev.start + (last.end - last.start) <= maxChars * 1.2) {
      prev.end = last.end;
      out.pop();
    }
  }
  return out;
}