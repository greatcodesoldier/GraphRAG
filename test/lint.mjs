/**
 * 语法体检：用 node --check 逐个编译仓库里的 .mjs / .js（含零构建前端 app.js）。
 * 用法：node test/lint.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKIP_DIRS = new Set(['node_modules', 'vault', 'index', '.git', '.kgmeta', 'dist', 'secrets']);

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name.startsWith('.')) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name)) continue;
      walk(p, out);
    } else if (e.name.endsWith('.mjs') || e.name.endsWith('.js')) {
      out.push(p);
    }
  }
  return out;
}

const files = walk(ROOT);
const bad = [];
for (const f of files) {
  const rel = path.relative(ROOT, f).replace(/\\/g, '/');
  // stdio: 'ignore' 而不是 'pipe'：沙箱里捕获子进程输出会被拒绝
  const r = spawnSync(process.execPath, ['--check', f], { stdio: 'ignore' });
  if (r.status !== 0) bad.push(rel);
}

if (bad.length) {
  console.error(`✗ ${bad.length}/${files.length} 个文件语法有问题：`);
  for (const b of bad) console.error('  ' + b);
  console.error('  逐个跑 node --check <文件> 看具体位置');
  process.exitCode = 1;
} else {
  console.log(`✓ 语法检查通过：${files.length} 个文件`);
}