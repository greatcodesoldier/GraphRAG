/**
 * 纯文本类解析：md / txt / html
 * 目标：得到「干净的正文 + 尽量保留结构」，因为下游的分块与 quote 校验都依赖结构。
 */
import { normalizeNfc } from '../util.mjs';
import { splitFrontMatter } from '../frontmatter.mjs';

export function parseText(buffer, { ext = 'txt' } = {}) {
  const raw = normalizeNfc(buffer.toString('utf8')).replace(/^\uFEFF/, '');
  if (ext === 'html' || ext === 'htm') return parseHtml(raw);
  const { front, body } = splitFrontMatter(raw);
  const text = ext === 'md' || ext === 'markdown' ? normalizeMarkdown(body) : normalizePlain(body);
  return { markdown: text, front, warnings: [], pages: null, needsOcr: false };
}

function normalizePlain(s) {
  return s
    .replace(/\r\n?/g, '\n')
    .replace(/\u00a0/g, ' ')
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{4,}/g, '\n\n\n')
    .trim();
}

/** Markdown 只做「不破坏语义」的清洗：合并多余空行、去尾部空白、去残留 HTML 标签 */
export function normalizeMarkdown(s) {
  let md = s
    .replace(/\r\n?/g, '\n')
    .replace(/\u00a0/g, ' ')
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .replace(/[ \t]+$/gm, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/?(div|span|section|p|article)[^>]*>/gi, '\n')
    .replace(/\n{4,}/g, '\n\n\n');
  md = joinWrappedLines(md);
  return md.trim();
}

// Markdown 结构行（标题 / 列表 / 表格 / 代码块 / 引用）一旦被合并就会丢结构，
// 所以只在"两行都是普通正文"时才把硬折行的中文段落接回去。
const STRUCT_LINE = /^(#{1,6}\s|\s*([-*+]|\d{1,3}[.)])\s|\s*\|)|^\s*(```|~~~|>)/;
const CJK_HEAD = /^[\u4e00-\u9fff]/;
const CJK_TAIL = /[\u4e00-\u9fff，、；：,;:（(]$/;

function joinWrappedLines(md) {
  const out = [];
  for (const line of md.split('\n')) {
    const prev = out[out.length - 1];
    const joinable =
      prev !== undefined &&
      prev.trim() !== '' &&
      line.trim() !== '' &&
      !STRUCT_LINE.test(prev) &&
      !STRUCT_LINE.test(line) &&
      CJK_TAIL.test(prev) &&
      CJK_HEAD.test(line) &&
      !/\s$/.test(prev); // 行尾两个空格 = 显式换行，保留
    if (joinable) out[out.length - 1] = prev + line;
    else out.push(line);
  }
  return out.join('\n');
}

export function parseHtml(html) {
  let s = String(html).replace(/<!--[\s\S]*?-->/g, '');
  const titleM = s.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleM ? decodeEntities(stripTags(titleM[1])).trim() : null;
  s = s.replace(/<(script|style|noscript|svg|head)[\s\S]*?<\/\1>/gi, '');
  let md = '';
  const lines = s.split(/\n/);
  for (const line of lines) {
    const h = line.match(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/i);
    if (h) {
      md += `\n\n${'#'.repeat(Number(h[1]))} ${cleanInline(h[2])}\n\n`;
      continue;
    }
    const li = line.match(/<li[^>]*>([\s\S]*?)<\/li>/i);
    if (li) {
      md += `- ${cleanInline(li[1])}\n`;
      continue;
    }
    const tr = line.match(/<tr[^>]*>([\s\S]*?)<\/tr>/i);
    if (tr) {
      const cells = [...tr[1].matchAll(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/gi)].map((m) => cleanInline(m[1]));
      if (cells.length) md += `| ${cells.join(' | ')} |\n`;
      continue;
    }
    const p = line.match(/<p[^>]*>([\s\S]*?)<\/p>/i);
    if (p) {
      md += `\n${cleanInline(p[1])}\n`;
      continue;
    }
    md += cleanInline(line);
  }
  md = normalizeMarkdown(
    md
      .replace(/\n{3,}/g, '\n\n')
      .replace(/[ \t]{2,}/g, ' '),
  );
  return { markdown: md, front: null, title, warnings: [], pages: null, needsOcr: false };
}

function cleanInline(s) {
  return decodeEntities(stripTags(s)).replace(/[ \t]{2,}/g, ' ').trim();
}

function stripTags(s) {
  return String(s).replace(/<[^>]+>/g, '');
}

function decodeEntities(s) {
  return String(s)
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&amp;/gi, '&');
}