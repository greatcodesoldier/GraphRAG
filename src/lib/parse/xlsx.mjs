/**
 * XLSX 解析：ZIP → sharedStrings.xml + worksheets/*.xml → Markdown 表格
 * 表格型数据本身就是"结构化真相"，这里转成 Markdown 表格以便人读与检索；
 * 真正的分析应该走 SQLite（方案 §2.2：表格型数据别硬塞进图谱）。
 */
import { readZip, decodeXmlEntities } from './zip.mjs';

export function parseXlsx(buffer) {
  const zip = readZip(buffer);
  const warnings = [];

  const shared = [];
  const ssBuf = zip.read('xl/sharedStrings.xml');
  if (ssBuf) {
    const s = ssBuf.toString('utf8');
    for (const m of s.matchAll(/<si>([\s\S]*?)<\/si>/g)) {
      const texts = [...m[1].matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((x) => decodeXmlEntities(x[1]));
      shared.push(texts.join(''));
    }
  }

  // workbook 里的 sheet 名与 r:id 对应关系
  const sheetNames = [];
  const wbBuf = zip.read('xl/workbook.xml');
  if (wbBuf) {
    const s = wbBuf.toString('utf8');
    for (const m of s.matchAll(/<sheet\b[^>]*name="([^"]*)"[^>]*\/?>/g)) sheetNames.push(decodeXmlEntities(m[1]));
  }
  const relBuf = zip.read('xl/_rels/workbook.xml.rels');
  const rels = [];
  if (relBuf) {
    for (const m of relBuf.toString('utf8').matchAll(/<Relationship\b[^>]*Id="([^"]+)"[^>]*Target="([^"]+)"/g)) rels.push({ id: m[1], target: m[2] });
  }

  const sheetPaths = zip
    .names()
    .filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n))
    .sort((a, b) => Number(a.match(/(\d+)\.xml$/)[1]) - Number(b.match(/(\d+)\.xml$/)[1]));

  const parts = [];
  let totalRows = 0;
  sheetPaths.forEach((sp, idx) => {
    const sheet = parseSheet(zip.read(sp).toString('utf8'), shared);
    totalRows += sheet.rows.length;
    if (!sheet.rows.length) return;
    const name = sheetNames[idx] || sp.match(/sheet(\d+)/)[1];
    parts.push(`## 工作表：${name}\n`);
    parts.push(rowsToMarkdown(sheet.rows));
    if (sheet.hasFormula) warnings.push(`工作表 ${name} 含公式，已取缓存值`);
  });

  if (totalRows > 2000) warnings.push(`共 ${totalRows} 行，建议改用 SQLite 表存储（方案 §2.2）`);

  return {
    markdown: parts.join('\n'),
    front: null,
    title: sheetNames[0] ? `${sheetNames[0]}` : null,
    warnings,
    pages: null,
    needsOcr: false,
    table: true,
  };
}

function parseSheet(xml, shared) {
  const rows = [];
  let hasFormula = false;
  for (const rm of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
    const cells = [];
    let maxIdx = -1;
    for (const cm of rm[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = cm[1] || '';
      const inner = cm[2] || '';
      const refM = attrs.match(/r="([A-Z]+)(\d+)"/);
      const colIdx = refM ? colToIndex(refM[1]) : cells.length;
      const typeM = attrs.match(/t="([^"]+)"/);
      const type = typeM ? typeM[1] : 'n';
      let val = '';
      if (/<f[\s>]/.test(inner)) hasFormula = true;
      const vM = inner.match(/<v>([\s\S]*?)<\/v>/);
      if (type === 's') {
        val = vM ? shared[Number(vM[1])] ?? '' : '';
      } else if (type === 'inlineStr') {
        const t = inner.match(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/);
        val = t ? decodeXmlEntities(t[1]) : '';
      } else if (type === 'str') {
        val = vM ? decodeXmlEntities(vM[1]) : '';
      } else {
        val = vM ? decodeXmlEntities(vM[1]) : '';
        // Excel 日期序列号：1900 体系，>=20000 且是整数的大概率是日期
        if (val && /^\d{5}(\.\d+)?$/.test(val) && Number(val) > 20000) {
          const d = new Date(Date.UTC(1899, 11, 30) + Number(val) * 86400000);
          if (!Number.isNaN(d.getTime())) val = d.toISOString().slice(0, 10);
        }
      }
      while (cells.length < colIdx) cells.push('');
      cells[colIdx] = String(val).replace(/\|/g, '/').replace(/\s+/g, ' ').trim();
      maxIdx = Math.max(maxIdx, colIdx);
    }
    if (maxIdx >= 0 && cells.some((c) => c !== '')) rows.push(cells);
  }
  return { rows, hasFormula };
}

function rowsToMarkdown(rows) {
  if (!rows.length) return '';
  const width = Math.max(...rows.map((r) => r.length));
  const pad = (r) => [...r, ...Array(Math.max(0, width - r.length)).fill('')];
  const head = pad(rows[0]);
  const lines = [`| ${head.join(' | ')} |`, `| ${head.map(() => '---').join(' | ')} |`];
  for (const r of rows.slice(1)) lines.push(`| ${pad(r).join(' | ')} |`);
  return lines.join('\n') + '\n';
}

function colToIndex(letters) {
  let n = 0;
  for (const ch of letters) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}