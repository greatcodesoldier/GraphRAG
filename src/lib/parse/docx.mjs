/**
 * DOCX 解析：ZIP → word/document.xml → 结构感知的 Markdown
 * 保留：标题样式（Heading 1..6）、段落、表格、列表
 */
import { readZip, decodeXmlEntities } from './zip.mjs';
import { normalizeMarkdown } from './text.mjs';

export function parseDocx(buffer) {
  const zip = readZip(buffer);
  const docXml = zip.read('word/document.xml');
  if (!docXml) throw new Error('DOCX 缺少 word/document.xml（不是有效的 Word 文档）');
  const xml = docXml.toString('utf8');

  // 样式表：styleId → 标题级别（Heading1 → 1）
  const styleLevel = new Map();
  const stylesXml = zip.read('word/styles.xml');
  if (stylesXml) {
    const s = stylesXml.toString('utf8');
    for (const m of s.matchAll(/<w:style\b[^>]*w:styleId="([^"]+)"[\s\S]*?<\/w:style>/g)) {
      const id = m[1];
      const nm = m[0].match(/<w:name w:val="([^"]+)"/);
      const name = nm ? nm[1] : id;
      const hm = name.match(/^(?:heading|标题)\s*(\d)$/i) || id.match(/^Heading(\d)$/i);
      if (hm) styleLevel.set(id, Number(hm[1]));
      else if (/^(title)$/i.test(name)) styleLevel.set(id, 1);
    }
  }

  const body = xml.replace(/^[\s\S]*?<w:body>/, '').replace(/<\/w:body>[\s\S]*$/, '');
  const out = [];
  const warnings = [];

  const blocks = splitTopLevelBlocks(body);
  for (const b of blocks) {
    if (b.startsWith('<w:tbl')) {
      const mdTable = tableToMarkdown(b);
      if (mdTable) out.push(mdTable);
      continue;
    }
    if (b.startsWith('<w:p')) {
      const { text, styleId, isList, listLevel } = paragraphInfo(b);
      if (!text.trim()) continue;
      const lvl = styleLevel.get(styleId) || guessHeadingLevel(text, styleId);
      if (lvl >= 1 && lvl <= 6) out.push(`\n${'#'.repeat(lvl)} ${text.trim()}\n`);
      else if (isList) out.push(`${'  '.repeat(Math.min(listLevel, 3))}- ${text.trim()}`);
      else out.push(`${text.trim()}\n`);
    }
  }

  // 页眉页脚会污染正文（方案 §6.1 步骤③）
  for (const n of zip.names()) {
    if (/^word\/(header|footer)\d*\.xml$/.test(n)) warnings.push('已忽略页眉/页脚文本');
  }

  const md = normalizeMarkdown(out.join('\n').replace(/\n{3,}/g, '\n\n'));
  const meta = coreProps(zip);
  return { markdown: md, front: null, title: meta.title || null, warnings: [...new Set(warnings)], pages: null, needsOcr: false };
}

/** 按 w:p / w:tbl 顶层切块（不进入嵌套结构，够用且稳） */
function splitTopLevelBlocks(body) {
  const blocks = [];
  let i = 0;
  while (i < body.length) {
    const pAt = body.indexOf('<w:p ', i);
    const pAt2 = body.indexOf('<w:p>', i);
    const tAt = body.indexOf('<w:tbl>', i);
    const tAt2 = body.indexOf('<w:tbl ', i);
    const cands = [pAt, pAt2, tAt, tAt2].filter((x) => x >= 0);
    if (!cands.length) break;
    const start = Math.min(...cands);
    if (body.startsWith('<w:tbl', start)) {
      const end = findMatching(body, start, 'w:tbl');
      blocks.push(body.slice(start, end));
      i = end;
    } else {
      const end = findMatching(body, start, 'w:p');
      blocks.push(body.slice(start, end));
      i = end;
    }
  }
  return blocks;
}

/**
 * 找闭合位置。必须做标签边界判断：`<w:p` 同时也是 `<w:pPr` 的前缀，
 * 直接用 indexOf 会把 <w:pPr> 当成嵌套的 <w:p>，深度永远不归零，
 * 结果整篇文档被当成一个段落（标题与正文黏在一起）。
 */
function findMatching(s, start, tag) {
  const open = `<${tag}`;
  const close = `</${tag}>`;
  const isBoundary = (ch) => ch === '>' || ch === '/' || ch === ' ' || ch === '\n' || ch === '\r' || ch === '\t';
  const findOpen = (from) => {
    let at = s.indexOf(open, from);
    while (at >= 0) {
      if (isBoundary(s[at + open.length] ?? '')) return at;
      at = s.indexOf(open, at + open.length);
    }
    return -1;
  };
  let depth = 0;
  let i = start;
  while (i < s.length) {
    const nextOpen = findOpen(i);
    const nextClose = s.indexOf(close, i);
    if (nextClose < 0) return s.length;
    if (nextOpen >= 0 && nextOpen < nextClose) {
      depth++;
      i = nextOpen + open.length;
    } else {
      depth--;
      i = nextClose + close.length;
      if (depth === 0) return i;
    }
  }
  return s.length;
}

function paragraphInfo(p) {
  const styleIdM = p.match(/<w:pStyle w:val="([^"]+)"/);
  const styleId = styleIdM ? styleIdM[1] : '';
  const isList = /<w:numPr>/.test(p);
  const ilvlM = p.match(/<w:ilvl w:val="(\d+)"/);
  const listLevel = ilvlM ? Number(ilvlM[1]) : 0;
  let text = '';
  for (const m of p.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:tab\s*\/>|<w:br\s*\/>/g)) {
    if (m[0] === '<w:tab/>' || m[0] === '<w:tab />') text += '\t';
    else if (m[0].startsWith('<w:br')) text += '\n';
    else text += decodeXmlEntities(m[1] || '');
  }
  if (!text.trim()) {
    // 有些段落把文本放在 w:instrText / w:delText 里，或者用 <w:sym>；忽略，但保留空行结构
    text = '';
  }
  return { text, styleId, isList, listLevel };
}

function guessHeadingLevel(text, styleId) {
  if (/^(Title|Subtitle)$/i.test(styleId)) return 1;
  const m = text.match(/^(\d+(?:\.\d+){0,3})[、.\s]\s*\S/);
  if (m && m[1].split('.').length <= 3 && text.length < 60) return Math.max(2, m[1].split('.').length + 1);
  if (/^第[一二三四五六七八九十百]+[章节]/.test(text) && text.length < 60) return 2;
  return 0;
}

function tableToMarkdown(tbl) {
  const rows = [];
  for (const trM of tbl.matchAll(/<w:tr\b[\s\S]*?<\/w:tr>/g)) {
    const cells = [];
    for (const tcM of trM[0].matchAll(/<w:tc\b[\s\S]*?<\/w:tc>/g)) {
      const texts = [...tcM[0].matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)].map((m) => decodeXmlEntities(m[1]));
      cells.push(texts.join(' ').replace(/\|/g, '/').trim());
    }
    if (cells.length) rows.push(cells);
  }
  if (!rows.length) return null;
  const width = Math.max(...rows.map((r) => r.length));
  const pad = (r) => [...r, ...Array(width - r.length).fill('')];
  const head = pad(rows[0]);
  const lines = [`| ${head.join(' | ')} |`, `| ${head.map(() => '---').join(' | ')} |`];
  for (const r of rows.slice(1)) lines.push(`| ${pad(r).join(' | ')} |`);
  return '\n' + lines.join('\n') + '\n';
}

function coreProps(zip) {
  try {
    const buf = zip.read('docProps/core.xml');
    if (!buf) return {};
    const s = buf.toString('utf8');
    const t = s.match(/<dc:title>([\s\S]*?)<\/dc:title>/);
    const created = s.match(/<dcterms:created[^>]*>([\s\S]*?)<\/dcterms:created>/);
    const author = s.match(/<dc:creator>([\s\S]*?)<\/dc:creator>/);
    return {
      title: t ? decodeXmlEntities(t[1]).trim() : null,
      created: created ? created[1].slice(0, 10) : null,
      author: author ? decodeXmlEntities(author[1]).trim() : null,
    };
  } catch {
    return {};
  }
}