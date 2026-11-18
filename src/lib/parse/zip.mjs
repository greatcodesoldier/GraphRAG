/**
 * 最小 ZIP 读取器（零依赖）
 * 用途：docx / xlsx / pptx 都是 ZIP；Node 只有 zlib，没有 zip 库。
 * 只支持 stored(0) 与 deflate(8)，足够覆盖 Office 文档。
 */
import zlib from 'node:zlib';

const SIG_EOCD = 0x06054b50;
const SIG_CD = 0x02014b50;
const SIG_LOCAL = 0x04034b50;

export function readZip(buf) {
  const entries = new Map();
  const eocd = findEocd(buf);
  if (!eocd) throw new Error('不是有效的 ZIP 文件（找不到 EOCD）');
  const total = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  for (let i = 0; i < total; i++) {
    if (off + 46 > buf.length) break;
    if (buf.readUInt32LE(off) !== SIG_CD) break;
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const uncompSize = buf.readUInt32LE(off + 24);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.toString('utf8', off + 46, off + 46 + nameLen);
    entries.set(name, { name, method, compSize, uncompSize, localOff });
    off += 46 + nameLen + extraLen + commentLen;
  }

  function read(name) {
    const e = entries.get(name);
    if (!e) return null;
    const lo = e.localOff;
    if (buf.readUInt32LE(lo) !== SIG_LOCAL) throw new Error('ZIP 本地头损坏');
    const nameLen = buf.readUInt16LE(lo + 26);
    const extraLen = buf.readUInt16LE(lo + 28);
    const dataStart = lo + 30 + nameLen + extraLen;
    const raw = buf.subarray(dataStart, dataStart + e.compSize);
    if (e.method === 0) return raw;
    if (e.method === 8) return zlib.inflateRawSync(raw);
    throw new Error(`不支持的 ZIP 压缩方法：${e.method}（${name}）`);
  }

  return { entries, read, names: () => [...entries.keys()] };
}

function findEocd(buf) {
  const min = Math.max(0, buf.length - 66000);
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === SIG_EOCD) return i;
  }
  return -1;
}

/** XML 实体反转义 */
export function decodeXmlEntities(s) {
  return String(s)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => safeFromCode(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => safeFromCode(parseInt(d, 10)))
    .replace(/&amp;/g, '&');
}

function safeFromCode(cp) {
  try {
    return String.fromCodePoint(cp);
  } catch {
    return '';
  }
}