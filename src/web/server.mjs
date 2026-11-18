/**
 * Web 管理界面的 HTTP 服务（node:http，零依赖）
 *
 * 设计原则：
 *  - 只监听 127.0.0.1（个人工具，不对外）
 *  - 静态资源从 src/web/public 读，API 在 /api/*
 *  - 长任务（抽取/入库）走内存 job 队列，前端轮询进度，避免请求超时
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openVault } from '../lib/vault.mjs';
import { probeLoopback } from '../lib/egress.mjs';
import { handleApi } from './api.mjs';
import { color, log } from '../lib/util.mjs';

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json',
};

export async function startServer({ vaultPath, port = 7788, host = '127.0.0.1', quiet = false, open = false } = {}) {
  const v = openVault(vaultPath);
  const ctx = { v, jobs: new Map(), startedAt: Date.now() };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    try {
      if (url.pathname.startsWith('/api/')) {
        await handleApi(ctx, req, res, url);
        return;
      }
      await serveStatic(req, res, url);
    } catch (e) {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: e.message, stack: process.env.KG_DEBUG ? e.stack : undefined }));
      } else {
        try {
          res.end();
        } catch {
          /* ignore */
        }
      }
      if (process.env.KG_DEBUG) log(color.red(e.stack || e.message));
    }
  });

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, resolve);
    });
  } catch (e) {
    // 端口被占用：如果是"另一个 kg web 已经在跑"，就直接打开它，而不是报错
    if (e.code === 'EADDRINUSE') {
      const running = await probeKgServer(host, port);
      if (running) {
        v.close();
        const url = `http://${host}:${port}/`;
        if (!quiet) {
          log('');
          log(`${color.green('✓')} 已经有一个 kg web 在运行：${color.bold(url)}`);
          log(color.dim(`  vault：${running.dir || '(未知)'}`));
          if (open) openBrowser(url);
          log('');
        }
        return { server: null, url, port, ctx: null, alreadyRunning: true, vaultDir: running.dir };
      }
      v.close();
      const err = new Error(
        `端口 ${port} 已被别的程序占用。换一个端口再试：kg web --port ${port + 1}（或连点两次时先关掉旧的窗口）`,
      );
      err.code = 'NO_PORT';
      throw err;
    }
    v.close();
    throw e;
  }

  const actualPort = server.address().port;
  const url = `http://${host}:${actualPort}/`;
  if (!quiet) {
    log('');
    log(`${color.green('✓')} kg web 已启动：${color.bold(url)}`);
    log(`  vault：${v.dir}`);
    if (open) log(color.dim('  已尝试打开浏览器；没弹出来的话手动复制上面的地址'));
    log(color.dim('  这个窗口是服务本体，关掉窗口 = 停止服务'));
    log('');
  }
  if (open) openBrowser(url);

  const shutdown = () => {
    if (!quiet) log(color.dim('\n正在关闭…'));
    server.close(() => {
      v.close();
      process.exit(0);
    });
    setTimeout(() => {
      v.close();
      process.exit(0);
    }, 1500).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  return { server, url, port: actualPort, ctx };
}

/* ------------------------------------------------- 浏览器打开 / 端口探测 */

/** 用系统默认浏览器打开地址（失败就算了，界面上已经打印了 URL） */
export function openBrowser(url) {
  if (process.env.KG_NO_OPEN) return false; // 测试/无头环境用
  const cmds =
    process.platform === 'win32'
      ? [['cmd', ['/c', 'start', '', url]]]
      : process.platform === 'darwin'
        ? [['open', [url]]]
        : [['xdg-open', [url]], ['gio', ['open', url]]];
  for (const [cmd, argv] of cmds) {
    try {
      const child = spawn(cmd, argv, { stdio: 'ignore', detached: true, windowsHide: true });
      child.unref();
      return true;
    } catch {
      /* 换下一个 */
    }
  }
  return false;
}

/** 端口被占用时，判断是不是"另一个 kg web 已经在跑" */
async function probeKgServer(host, port) {
  const targets = [`http://${host}:${port}/api/meta`, `http://127.0.0.1:${port}/api/meta`];
  for (const t of targets) {
    try {
      const { data } = await probeLoopback(t);
      if (data && data.ok && data.vault && data.version) return { dir: data.vault.dir, version: data.version };
    } catch {
      /* 不是我们的服务，或还没起来 */
    }
  }
  return null;
}

async function serveStatic(req, res, url) {
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const full = path.join(PUBLIC_DIR, rel);
  if (!full.startsWith(PUBLIC_DIR)) {
    res.writeHead(403).end('forbidden');
    return;
  }
  try {
    const st = await fs.promises.stat(full);
    if (st.isDirectory()) {
      res.writeHead(404).end('not found');
      return;
    }
    const ext = path.extname(full).toLowerCase();
    res.writeHead(200, {
      'content-type': MIME[ext] || 'application/octet-stream',
      'cache-control': 'no-cache',
      'content-length': st.size,
    });
    fs.createReadStream(full).pipe(res);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('404 未找到（前端资源缺失）');
  }
}

/* --------------------------------------------------------- job（长任务） */

export function createJob(ctx, name) {
  const id = `job_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const job = { id, name, status: 'running', progress: { done: 0, total: 0 }, result: null, error: null, startedAt: Date.now(), log: [] };
  ctx.jobs.set(id, job);
  // 只保留最近 20 个
  if (ctx.jobs.size > 20) {
    const oldest = [...ctx.jobs.values()].sort((a, b) => a.startedAt - b.startedAt)[0];
    ctx.jobs.delete(oldest.id);
  }
  return job;
}

export function jobPush(job, message) {
  job.log.push({ at: Date.now(), message });
  if (job.log.length > 200) job.log.shift();
}