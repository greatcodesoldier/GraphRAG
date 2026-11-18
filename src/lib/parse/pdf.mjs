/**
 * PDF 文本抽取（尽力而为，零依赖）
 *
 * 现实约束（方案 §11.1⑦）：PDF 是最容易有解析损耗的格式。
 * 本实现能覆盖大多数「数字版 PDF」（内容流 + ToUnicode CMap），
 * 但对扫描件（纯图片）无能为力 → 明确标记 needs_ocr，绝不假装成功。
 *
 * 实现步骤：
 *  1. 扫描所有间接对象，解压 FlateDecode 流
 *  2. 展开对象流（ObjStm，PDF 1.5+ 常见，ToUnicode 常在里面）
 *  3. 收集所有 ToUnicode CMap（bfchar / bfrange）合并成全局码表
 *  4. 从内容流里按 Tj / TJ / ' / " 抽字符串，按 Td / TD / T-star / ET 断行
 *  5. 用可读字符占比判断是否解析成功，失败则标 needs_ocr
 */
import zlib from 'node:zlib';

export function parsePdf(buffer) {
  const warnings = [];
  const latin = buffer.toString('latin1');

  const objects = new Map(); // num -> { dict, stream: Buffer|null }
  const objRe = /(\d+)\s+(\d+)\s+obj\b/g;
  let m;
  while ((m = objRe.exec(latin))) {
    const num = Number(m[1]);
    const bodyStart = m.index + m[0].length;
    const endIdx = latin.indexOf('endobj', bodyStart);
    const seg = latin.slice(bodyStart, endIdx < 0 ? Math.min(latin.length, bodyStart + 5_000_000) : endIdx);
    const streamIdx = seg.indexOf('stream');
    let dict = seg;
    let stream = null;
    if (streamIdx >= 0) {
      dict = seg.slice(0, streamIdx);
      let dataStart = bodyStart + streamIdx + 6;
      // 跳过 stream 后的 CRLF / LF / CR
      while (dataStart < buffer.length && (buffer[dataStart] === 0x0d || buffer[dataStart] === 0x0a)) dataStart++;
      const lenM = dict.match(/\/Length\s+(\d+)/);
      let dataEnd = -1;
      if (lenM) {
        const len = Number(lenM[1]);
        if (dataStart + len <= buffer.length) dataEnd = dataStart + len;
      }
      if (dataEnd < 0) {
        const e = latin.indexOf('endstream', dataStart);
        dataEnd = e < 0 ? buffer.length : e;
      }
      stream = buffer.subarray(dataStart, dataEnd);
    }
    objects.set(num, { dict, stream });
    objRe.lastIndex = endIdx < 0 ? bodyStart : endIdx;
  }

  const rawStreams = [];
  const objStmTexts = [];
  for (const [, obj] of objects) {
    if (!obj.stream) continue;
    const decoded = decodeStream(obj.dict, obj.stream, warnings);
    if (!decoded) continue;
    if (/\/Type\s*\/ObjStm/.test(obj.dict)) objStmTexts.push(decoded);
    rawStreams.push(decoded);
  }

  // 展开对象流里的对象文本
  const extraObjTexts = [];
  for (const decoded of objStmTexts) {
    const text = decoded.toString('latin1');
    const firstM = text.match(/\/First\s+(\d+)/);
    const n = Number((text.match(/\/N\s+(\d+)/) || [0, 0])[1]);
    if (!firstM || !n) continue;
    const first = Number(firstM[1]);
    const offsets = [];
    const head = text.slice(0, first);
    const nums = head.match(/-?\d+/g) || [];
    for (let i = 0; i + 1 < nums.length; i += 2) offsets.push({ num: Number(nums[i]), off: Number(nums[i + 1]) });
    for (let i = 0; i < offsets.length; i++) {
      const start = first + offsets[i].off;
      const end = i + 1 < offsets.length ? first + offsets[i + 1].off : text.length;
      extraObjTexts.push(text.slice(start, end));
    }
  }

  // 收集 ToUnicode CMap
  const cmap = new Map();
  const allTexts = [...rawStreams.map((b) => b.toString('latin1')), ...extraObjTexts];
  for (const t of allTexts) {
    if (t.includes('beginbfchar') || t.includes('beginbfrange')) collectCMap(t, cmap);
  }
  if (!cmap.size) warnings.push('PDF 未找到 ToUnicode 映射表，中文可能抽取失败（可考虑 OCR）');

  // 抽内容流
  const pieces = [];
  let pages = 0;
  for (const obj of objects.values()) {
    if (/\/Type\s*\/Page\b/.test(obj.dict) && !/\/Type\s*\/Pages\b/.test(obj.dict)) pages++;
  }
  for (const stream of rawStreams) {
    const text = stream.toString('latin1');
    if (!/\bBT\b/.test(text) && !/\bTj\b/.test(text) && !/\bTJ\b/.test(text)) continue;
    const extracted = extractTextOps(text, cmap);
    if (extracted.trim()) pieces.push(extracted);
  }

  let markdown = cleanup(pieces.join('\n\n'));
  const readable = readability(markdown);
  const needsOcr = markdown.replace(/\s/g, '').length < 20 || readable < 0.55;

  if (needsOcr) {
    warnings.push(
      'PDF 文本抽取结果不可用（很可能是扫描件/图片型 PDF）。已保留原件与哈希；请安装 OCR 后转成 .md 再入库。',
    );
  } else if (readable < 0.75) {
    warnings.push(`PDF 抽取质量偏低（可读字符占比 ${(readable * 100).toFixed(0)}%），建议人工抽查`);
  }

  return {
    markdown,
    front: null,
    title: null,
    warnings: [...new Set(warnings)],
    pages: pages || null,
    needsOcr,
  };
}

function decodeStream(dict, stream, warnings) {
  const filterM = dict.match(/\/Filter\s*(\[[^\]]*\]|\/\w+)/);
  const filter = filterM ? filterM[1] : '';
  const isFlate = /FlateDecode/.test(filter);
  if (!filter) return stream;
  if (!isFlate) {
    // LZW / ASCII85 / DCT 等一律跳过（DCT 是图片）
    return null;
  }
  try {
    return zlib.inflateSync(stream);
  } catch {
    try {
      return zlib.inflateRawSync(stream);
    } catch {
      return null;
    }
  }
}

function collectCMap(text, cmap) {
  // bfchar: <src> <dst> 或 <src> <dst1> <dst2>...
  for (const block of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const m of block[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]*)>/g)) {
      const src = parseInt(m[1], 16);
      cmap.set(src, hexToStr(m[2]));
    }
  }
  // bfrange: <start> <end> <dst> 或 <start> <end> [<d1> <d2> ...]
  for (const block of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    const body = block[1];
    for (const m of body.matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*(<[0-9A-Fa-f]*>|\[[^\]]*\])/g)) {
      const start = parseInt(m[1], 16);
      const end = parseInt(m[2], 16);
      if (end - start > 4096) continue;
      if (m[3].startsWith('[')) {
        const items = [...m[3].matchAll(/<([0-9A-Fa-f]*)>/g)].map((x) => hexToStr(x[1]));
        items.forEach((s, i) => cmap.set(start + i, s));
      } else {
        const base = m[3].slice(1, -1);
        if (!base) continue;
        const baseNum = parseInt(base, 16);
        const indiv = base.length <= 4;
        for (let c = start; c <= end; c++) {
          if (indiv) cmap.set(c, String.fromCodePoint(baseNum + (c - start)));
          else cmap.set(c, hexToStr((baseNum + (c - start)).toString(16).padStart(base.length, '0')));
        }
      }
    }
  }
}

function hexToStr(hex) {
  if (!hex) return '';
  const clean = hex.length % 2 ? '0' + hex : hex;
  const bytes = [];
  for (let i = 0; i < clean.length; i += 2) bytes.push(parseInt(clean.slice(i, i + 2), 16));
  // UTF-16BE（PDF CMap 的 dst 惯例）
  let s = '';
  for (let i = 0; i + 1 < bytes.length; i += 2) {
    const code = (bytes[i] << 8) | bytes[i + 1];
    if (code) s += String.fromCharCode(code);
  }
  if (s) return s;
  return String.fromCharCode(...bytes);
}

const OP_RE = /\((?:\\[\s\S]|[^\\()])*\)|<[0-9A-Fa-f\s]*>|\[|\]|\bTj\b|\bTJ\b|'|"|\bTd\b|\bTD\b|\bT\*\b|\bTm\b|\bET\b|\bBT\b|\bTL\b/g;

function extractTextOps(content, cmap) {
  let out = '';
  let arrayStack = null;
  const newlineOps = new Set(['Td', 'TD', 'T*', 'Tm', 'ET']);
  let lastWasString = false;

  for (const m of content.matchAll(OP_RE)) {
    const tok = m[0];
    if (tok === '[') {
      arrayStack = [];
      continue;
    }
    if (tok === ']') {
      if (arrayStack) {
        // 数组后面紧跟 TJ，先缓存，等 TJ 操作符时输出
        out += decodeAll(arrayStack, cmap);
        arrayStack = null;
        lastWasString = true;
      }
      continue;
    }
    if (tok.startsWith('(')) {
      const s = decodeLiteral(tok.slice(1, -1));
      if (arrayStack) arrayStack.push(s);
      else {
        out += s;
        lastWasString = true;
      }
      continue;
    }
    if (tok.startsWith('<')) {
      const hex = tok.slice(1, -1).replace(/\s+/g, '');
      const s = decodeHex(hex, cmap);
      if (arrayStack) arrayStack.push(s);
      else {
        out += s;
        lastWasString = true;
      }
      continue;
    }
    if (newlineOps.has(tok)) {
      if (lastWasString) out += '\n';
      lastWasString = false;
      continue;
    }
    if (tok === "'" || tok === '"') {
      out += '\n';
      lastWasString = false;
      continue;
    }
    // Tj / TJ / BT / TL：不动
    if (tok === 'BT') lastWasString = false;
  }
  return out;
}

function decodeAll(arr, cmap) {
  return arr.join('');
}

function decodeLiteral(s) {
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    const n = s[++i];
    if (n === undefined) break;
    if (n === 'n') out += '\n';
    else if (n === 'r') out += '\r';
    else if (n === 't') out += '\t';
    else if (n === 'b') out += '\b';
    else if (n === 'f') out += '\f';
    else if (n === '(' || n === ')' || n === '\\') out += n;
    else if (/[0-7]/.test(n)) {
      let oct = n;
      while (oct.length < 3 && /[0-7]/.test(s[i + 1] || '')) oct += s[++i];
      out += String.fromCharCode(parseInt(oct, 8));
    } else out += n;
  }
  // 内容流里字符串通常是单字节；若是合法 UTF-8 就按 UTF-8 解
  try {
    const buf = Buffer.from(out, 'latin1');
    const utf8 = buf.toString('utf8');
    if (!utf8.includes('\ufffd')) return utf8;
  } catch {
    /* ignore */
  }
  return out;
}

function decodeHex(hex, cmap) {
  if (!hex) return '';
  if (cmap.size) {
    const width = guessCodeWidth(hex, cmap);
    let out = '';
    for (let i = 0; i + width <= hex.length; i += width) {
      const code = parseInt(hex.slice(i, i + width), 16);
      const mapped = cmap.get(code);
      if (mapped !== undefined) out += mapped;
      else if (width === 2) out += String.fromCharCode(code);
    }
    if (out) return out;
  }
  // 没有 CMap：按 UTF-16BE 尝试
  const buf = Buffer.from(hex.length % 2 ? '0' + hex : hex, 'hex');
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return buf.toString('utf16le').slice(1);
  const utf16 = [];
  for (let i = 0; i + 1 < buf.length; i += 2) utf16.push((buf[i] << 8) | buf[i + 1]);
  const asUtf16 = utf16.map((c) => String.fromCharCode(c)).join('');
  const asLatin = buf.toString('latin1');
  return looksBetter(asUtf16) ? asUtf16 : asLatin;
}

function guessCodeWidth(hex, cmap) {
  // 码表以 2 字节为主；若长度是 4 的倍数且 2 字节切分命中率高，用 2
  const two = hex.length / 2;
  let hit = 0;
  for (let i = 0; i + 4 <= hex.length; i += 4) if (cmap.has(parseInt(hex.slice(i, i + 4), 16))) hit++;
  return hit > 0 && two > 0 ? 2 : 2;
}

function looksBetter(s) {
  let good = 0;
  for (const ch of s) if (/[\u4e00-\u9fff\u3000-\u303fA-Za-z0-9]/.test(ch)) good++;
  return good / Math.max(1, s.length) > 0.6;
}

function cleanup(s) {
  return s
    .replace(/\r/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .split('\n')
    .map((l) => l.trim())
    .join('\n')
    .trim();
}

function readability(s) {
  const t = String(s).replace(/\s/g, '');
  if (!t.length) return 0;
  let good = 0;
  for (const ch of t) {
    if (/[\u4e00-\u9fff\u3000-\u303fA-Za-z0-9，。、；：！？（）「」《》\-—,.%:;()!/?]/.test(ch)) good++;
  }
  return good / t.length;
}