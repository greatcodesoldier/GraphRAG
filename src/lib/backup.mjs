/**
 * 备份与导出（方案 §16.3 / §16.9）
 *
 * kg backup 必须做的事（照这个写就不会错）：
 *  ① VACUUM INTO 拿 WAL 一致性快照（不要直接拷 .db）
 *  ② 打包时排除 index/ 与 .trash/（可重建 / 可弃）
 *  ③ 生成 sha256 校验文件
 *
 * 全部零依赖：tar 自己写（ustar 格式），gzip 用 node:zlib。
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { color, ensureDirSync, humanBytes, log, nowIso, sha256Bytes, todayIso } from './util.mjs';

const EXCLUDE_DIRS = new Set(['index', '.trash', 'node_modules', '.git']);

/* ---------------------------------------------------------------- backup */

export async function backupVault(v, { out } = {}) {
  const outDir = path.resolve(out || path.join(path.dirname(v.dir), 'backups'));
  ensureDirSync(outDir);
  const stamp = todayIso();
  const base = `kg-${path.basename(v.dir)}-${stamp}`;
  const tarPath = path.join(outDir, `${base}.tar.gz`);

  // ① WAL 一致性快照
  const cleanDb = path.join(outDir, `${base}.catalog.clean.db`);
  try {
    v.db.exec(`VACUUM INTO '${cleanDb.replace(/'/g, "''")}'`);
  } catch (e) {
    log(color.yellow(`⚠ VACUUM INTO 失败（继续用当前 db 文件）：${e.message}`));
  }

  const entries = [];
  const walk = async (dir, rel) => {
    const items = await fsp.readdir(dir, { withFileTypes: true });
    for (const it of items) {
      const full = path.join(dir, it.name);
      const r = rel ? `${rel}/${it.name}` : it.name;
      if (it.isDirectory()) {
        if (EXCLUDE_DIRS.has(it.name)) continue;
        await walk(full, r);
      } else if (it.isFile()) {
        // WAL/SHM 不进包（已用 VACUUM INTO 快照）
        if (/-(wal|shm)$/.test(it.name)) continue;
        entries.push({ rel: r, full });
      }
    }
  };
  await walk(v.dir, '');

  // 用干净快照替换 catalog.db
  const filtered = entries.filter((e) => e.rel !== 'catalog.db');
  if (fs.existsSync(cleanDb)) filtered.push({ rel: 'catalog.db', full: cleanDb });
  else {
    const orig = entries.find((e) => e.rel === 'catalog.db');
    if (orig) filtered.push(orig);
  }

  const chunks = [];
  for (const e of filtered) {
    const data = await fsp.readFile(e.full);
    chunks.push(tarHeader(e.rel, data.length, (await fsp.stat(e.full)).mtimeMs));
    chunks.push(data);
    const pad = (512 - (data.length % 512)) % 512;
    if (pad) chunks.push(Buffer.alloc(pad));
  }
  chunks.push(Buffer.alloc(1024)); // 两个空块结束
  const tarBuf = Buffer.concat(chunks);
  const gz = zlib.gzipSync(tarBuf, { level: 9 });
  await fsp.writeFile(tarPath, gz);
  const sha = sha256Bytes(gz);
  await fsp.writeFile(`${tarPath}.sha256`, `${sha}  ${path.basename(tarPath)}\n`, 'utf8');
  if (fs.existsSync(cleanDb)) await fsp.rm(cleanDb, { force: true });

  // 顺便把 manifest 刷新一遍（校验清单）
  return { ok: true, file: tarPath, bytes: gz.length, sha256: sha, files: filtered.length };
}

function tarHeader(relPath, size, mtimeMs) {
  const buf = Buffer.alloc(512, 0);
  const clean = relPath.replace(/\\/g, '/');
  let name = clean;
  let prefix = '';
  if (Buffer.byteLength(clean) > 100) {
    const idx = clean.lastIndexOf('/', 155);
    if (idx > 0 && Buffer.byteLength(clean.slice(0, idx)) <= 155) {
      prefix = clean.slice(0, idx);
      name = clean.slice(idx + 1);
    }
  }
  buf.write(name.slice(0, 100), 0, 'utf8');
  buf.write('0000644\0', 100, 'latin1');
  buf.write('0000000\0', 108, 'latin1');
  buf.write('0000000\0', 116, 'latin1');
  buf.write(size.toString(8).padStart(11, '0') + '\0', 124, 'latin1');
  const mtime = Math.floor((mtimeMs || Date.now()) / 1000);
  buf.write(mtime.toString(8).padStart(11, '0') + '\0', 136, 'latin1');
  buf.write('        ', 148, 'latin1'); // chksum 位置占位（空格）
  buf.write('0', 156, 'latin1'); // typeflag
  buf.write('ustar\0', 257, 'latin1');
  buf.write('00', 263, 'latin1');
  buf.write('kg', 265, 'latin1');
  buf.write('kg', 297, 'latin1');
  buf.write('0000000\0', 329, 'latin1');
  buf.write('0000000\0', 337, 'latin1');
  if (prefix) buf.write(prefix.slice(0, 155), 345, 'utf8');

  let sum = 0;
  for (let i = 0; i < 512; i++) sum += buf[i];
  buf.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'latin1');
  return buf;
}

/* ---------------------------------------------------------------- export */

/**
 * 退出机制（方案 §16.9）：一条命令把数据带走
 *  - markdown：notes/ docs/ entities/ 原样 + 一份索引清单（Obsidian/VS Code 直接可用）
 *  - jsonl：全部结构化数据 + 原文分块，给任何脚本用
 */
export async function exportVault(v, { format = 'markdown', out } = {}) {
  const outDir = path.resolve(out || path.join(v.paths.exports, `export-${todayIso()}`));
  ensureDirSync(outDir);
  let files = 0;
  let bytes = 0;

  const copyTree = async (srcDir, dstDir) => {
    if (!fs.existsSync(srcDir)) return;
    ensureDirSync(dstDir);
    const items = await fsp.readdir(srcDir, { withFileTypes: true });
    for (const it of items) {
      const s = path.join(srcDir, it.name);
      const d = path.join(dstDir, it.name);
      if (it.isDirectory()) await copyTree(s, d);
      else if (it.isFile()) {
        await fsp.copyFile(s, d);
        const st = await fsp.stat(d);
        files++;
        bytes += st.size;
      }
    }
  };

  const writeOut = async (name, content) => {
    const p = path.join(outDir, name);
    ensureDirSync(path.dirname(p));
    await fsp.writeFile(p, content, 'utf8');
    files++;
    bytes += Buffer.byteLength(content, 'utf8');
  };

  if (format === 'markdown' || format === 'md' || format === 'obsidian') {
    await copyTree(v.paths.notes, path.join(outDir, 'notes'));
    await copyTree(v.paths.docs, path.join(outDir, 'docs'));
    await copyTree(v.paths.entities, path.join(outDir, 'entities'));
    const docs = v.db.prepare("SELECT doc_id,title,domain,sensitivity,status,created_at,parsed_uri FROM doc WHERE status<>'trashed' ORDER BY created_at").all();
    const lines = [
      '# 知识库导出清单',
      '',
      `导出时间：${nowIso()}`,
      `来源 vault：${v.dir}`,
      '',
      `## 资料（${docs.length}）`,
      '',
      '| doc_id | 标题 | 域 | 等级 | 状态 | 入库 | 解析文件 |',
      '|---|---|---|---|---|---|---|',
      ...docs.map((d) => `| ${d.doc_id} | ${d.title} | ${d.domain} | ${d.sensitivity} | ${d.status} | ${d.created_at?.slice(0, 10)} | ${d.parsed_uri || '-'} |`),
      '',
      '> 用法：把 docs/ 与 notes/ 直接拖进 Obsidian / VS Code / 任何 Markdown 编辑器即可检索。',
    ];
    await writeOut('README-EXPORT.md', lines.join('\n') + '\n');
    await writeOut('graph-entities.jsonl', (await fsp.readFile(v.paths.graphEntities, 'utf8')) || '');
    await writeOut('graph-edges.jsonl', (await fsp.readFile(v.paths.graphEdges, 'utf8')) || '');
  } else if (format === 'jsonl') {
    const dump = (name, rows) => writeOut(name, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
    await dump('doc.jsonl', v.db.prepare('SELECT * FROM doc').all());
    await dump('chunk.jsonl', v.db.prepare('SELECT * FROM chunk').all());
    await dump('entity.jsonl', v.db.prepare('SELECT * FROM entity').all());
    await dump('edge.jsonl', v.db.prepare('SELECT * FROM edge').all());
    await dump('edge_evidence.jsonl', v.db.prepare('SELECT * FROM edge_evidence').all());
    await dump('mention.jsonl', v.db.prepare('SELECT * FROM mention').all());
    await dump('run.jsonl', v.db.prepare('SELECT * FROM run').all());
    await dump('self_log.jsonl', v.db.prepare('SELECT * FROM self_log').all());
    await writeOut('README-EXPORT.md', `# JSONL 导出\n\n导出时间：${nowIso()}\n\n每个 .jsonl 一行一条记录，可直接被 jq / pandas / 任何语言读取。\n`);
  } else {
    throw new Error(`不支持的导出格式：${format}（可用：markdown | jsonl）`);
  }

  return { ok: true, out: outDir, files, bytes };
}

export function printBackupResult(r) {
  log(`${color.green('✓')} 备份：${r.file}`);
  log(`  ${humanBytes(r.bytes)} · ${r.files} 个文件 · sha256 ${r.sha256.slice(0, 16)}…`);
}