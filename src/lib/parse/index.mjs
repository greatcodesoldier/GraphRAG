/**
 * 解析分发器：按扩展名选择解析器
 * 统一返回 { markdown, front, title, warnings, pages, needsOcr }
 */
import path from 'node:path';
import { parseText } from './text.mjs';
import { parseDocx } from './docx.mjs';
import { parseXlsx } from './xlsx.mjs';
import { parsePdf } from './pdf.mjs';

export const SUPPORTED_EXT = ['md', 'markdown', 'txt', 'text', 'log', 'csv', 'json', 'html', 'htm', 'docx', 'xlsx', 'pdf'];
export const NO_PARSE_EXT = [
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg', 'heic',
  'doc', 'xls', 'ppt', 'pptx', 'zip', 'rar', '7z', 'gz',
  'mp3', 'mp4', 'wav', 'mov', 'avi', 'pdf_img',
];

export function sourceTypeOf(ext) {
  const e = String(ext || '').toLowerCase().replace(/^\./, '');
  if (['md', 'markdown'].includes(e)) return 'md';
  if (['txt', 'text', 'log', 'csv', 'json'].includes(e)) return 'txt';
  if (['html', 'htm'].includes(e)) return 'html';
  return e || 'bin';
}

export function isParseable(ext) {
  return SUPPORTED_EXT.includes(String(ext || '').toLowerCase().replace(/^\./, ''));
}

/**
 * @param {Buffer} buffer
 * @param {{ext?:string, name?:string}} opts
 */
export function parseBuffer(buffer, { ext, name } = {}) {
  const e = String(ext || path.extname(name || '') || '').toLowerCase().replace(/^\./, '');
  try {
    switch (e) {
      case 'md':
      case 'markdown':
        return { ...parseText(buffer, { ext: 'md' }), sourceType: 'md' };
      case 'txt':
      case 'text':
      case 'log':
      case 'csv':
      case 'json':
        return { ...parseText(buffer, { ext: 'txt' }), sourceType: sourceTypeOf(e) };
      case 'html':
      case 'htm':
        return { ...parseText(buffer, { ext: 'html' }), sourceType: 'html' };
      case 'docx':
        return { ...parseDocx(buffer), sourceType: 'docx' };
      case 'xlsx':
        return { ...parseXlsx(buffer), sourceType: 'xlsx' };
      case 'pdf':
        return { ...parsePdf(buffer), sourceType: 'pdf' };
      case 'pptx':
        return {
          markdown: '',
          front: null,
          title: null,
          warnings: ['PPTX 暂不支持结构化解析（方案建议：先把要点转成 Markdown 再入库）'],
          pages: null,
          needsOcr: true,
          sourceType: 'pptx',
        };
      case 'doc':
      case 'xls':
        return {
          markdown: '',
          front: null,
          title: null,
          warnings: [`旧版二进制 Office 格式（.${e}）无法在零依赖条件下解析，请另存为 .docx/.xlsx 后重新入库`],
          pages: null,
          needsOcr: true,
          sourceType: e,
        };
      default:
        return {
          markdown: '',
          front: null,
          title: null,
          warnings: [`不支持的格式 .${e}：已按内容寻址归档，不做文本解析`],
          pages: null,
          needsOcr: true,
          sourceType: e || 'bin',
        };
    }
  } catch (err) {
    return {
      markdown: '',
      front: null,
      title: null,
      warnings: [`解析失败：${err.message}`],
      pages: null,
      needsOcr: true,
      sourceType: sourceTypeOf(e),
      error: err.message,
    };
  }
}