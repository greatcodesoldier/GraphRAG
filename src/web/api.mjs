/**
 * REST API（供 Web 管理界面使用）
 * 约定：所有响应都是 JSON；失败返回 {ok:false,error}
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  DEFAULT_DOMAINS,
  apiKeyFor,
  loadModels,
  loadOntology,
  loadSettings,
  saveModels,
  saveSecrets,
  saveSettings,
  saveVaultConfig,
  vaultPaths,
} from '../lib/config.mjs';
import { tableCounts } from '../lib/db.mjs';
import { availabilityState, probeLocal } from '../lib/egress.mjs';
import { docDetail, entityCard, globalStats, listDocs, neighbors, searchChunks, searchEntities } from '../lib/search.mjs';
import { ingestBuffer, purgeDoc, reparseDoc, updateDocMeta } from '../lib/ingest.mjs';
import { openDb } from '../lib/db.mjs';
import { verifyVault } from '../lib/vault.mjs';
import { changeSensitivity, doGrant, loadGrants, printPolicyCheck } from '../lib/policy.mjs';
import { backupVault, exportVault } from '../lib/backup.mjs';
import { healthReport } from '../lib/health.mjs';
import { listQueue, queueStats, decide } from '../lib/review.mjs';
import { printSelfStats, selfStats, snapshotSelf, dueReviews, logDecision } from '../lib/self.mjs';
import { graphStats } from '../lib/graph.mjs';
import { nowIso } from '../lib/util.mjs';
import { createJob, jobPush } from './server.mjs';

const MAX_BODY = 300 * 1024 * 1024;

export async function handleApi(ctx, req, res, url) {
  const { v } = ctx;
  const p = url.pathname.replace(/^\/api/, '');
  const method = req.method.toUpperCase();
  const seg = p.split('/').filter(Boolean);

  const json = (data, code = 200) => {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(data));
  };
  const bad = (msg, code = 400) => json({ ok: false, error: msg }, code);

  try {
    /* ---------------------------------------------------------- meta */
    if (p === '/meta' && method === 'GET') {
      const models = loadModels();
      const ontology = loadOntology();
      const avail = availabilityState(v);
      return json({
        ok: true,
        version: '0.1.0',
        vault: { dir: v.dir, id: v.cfg.vault_id, created_at: v.cfg.created_at },
        availability: avail,
        domains: v.cfg.domains,
        defaults: v.cfg.defaults,
        escalation: v.cfg.escalation,
        never_external: v.cfg.never_external,
        egress_quota: v.cfg.egress_quota,
        ontology: {
          version: ontology.version,
          entityTypes: Object.entries(ontology.entity_types).map(([k, d]) => ({ key: k, ...d })),
          relationTypes: Object.entries(ontology.relation_types).map(([k, d]) => ({ key: k, ...d })),
        },
        providers: Object.entries(models.providers || {}).map(([name, c]) => ({
          name,
          label: c.label,
          base_url: c.base_url,
          chat_model: c.chat_model,
          embedding_model: c.embedding_model,
          has_key: !!apiKeyFor(name).key,
        })),
        default_provider: models.default_provider,
        settings: loadSettings(),
        local_runtime: v.db.prepare('SELECT * FROM local_runtime').all(),
        now: nowIso(),
      });
    }

    if (p === '/stats' && method === 'GET') {
      return json({ ok: true, stats: globalStats(v), graph: graphStats(v), reviews: queueStats(v), tables: tableCounts(v.db) });
    }

    /* ---------------------------------------------------------- docs */
    if (p === '/docs' && method === 'GET') {
      const r = listDocs(v, {
        limit: url.searchParams.get('limit') || 50,
        offset: url.searchParams.get('offset') || 0,
        domains: url.searchParams.get('domain') ? String(url.searchParams.get('domain')).split(',') : undefined,
        status: url.searchParams.get('status') || undefined,
        sensitivity: url.searchParams.get('sensitivity') || undefined,
        q: url.searchParams.get('q') || undefined,
      });
      return json({ ok: true, ...r });
    }

    if (seg[0] === 'doc' && seg[1]) {
      const id = decodeURIComponent(seg[1]);
      if (seg[2] === 'markdown' && method === 'GET') {
        const d = v.db.prepare('SELECT parsed_uri, title FROM doc WHERE doc_id=?').get(id);
        if (!d?.parsed_uri) return bad('该文档没有解析文本', 404);
        const md = await fsp.readFile(path.join(v.dir, d.parsed_uri), 'utf8');
        return json({ ok: true, markdown: md, title: d.title });
      }
      if (seg[2] === 'chunks' && method === 'GET') {
        const rows = v.db
          .prepare('SELECT chunk_id, seq, section_path, char_start, char_end, token_count, text FROM chunk WHERE doc_id=? ORDER BY seq')
          .all(id);
        return json({ ok: true, items: rows });
      }
      if (seg[2] === 'reparse' && method === 'POST') {
        const r = await reparseDoc(v, id);
        return json({ ok: true, ...r });
      }
      if (!seg[2] && method === 'GET') {
        const d = docDetail(v, id);
        if (!d) return bad('文档不存在', 404);
        return json({ ok: true, ...d });
      }
      if (!seg[2] && (method === 'PATCH' || method === 'PUT')) {
        const body = await readJson(req);
        if (body.sensitivity) {
          const r = changeSensitivity(v, { docId: id, to: body.sensitivity, reason: body.reason, actor: 'web' });
          if (!r.ok) return bad(r.reason);
          delete body.sensitivity;
        }
        const r = updateDocMeta(v, id, body);
        return json({ ok: true, ...r });
      }
      if (!seg[2] && method === 'DELETE') {
        const r = await purgeDoc(v, id);
        return json({ ok: true, ...r });
      }
    }

    /* --------------------------------------------------------- upload */
    if (p === '/upload' && method === 'POST') {
      const name = url.searchParams.get('name') || 'upload.bin';
      const buf = await readBody(req, MAX_EXT());
      const r = await ingestBuffer(v, buf, {
        origName: name,
        ext: path.extname(name),
        domain: url.searchParams.get('domain') || undefined,
        sensitivity: url.searchParams.get('sensitivity') || undefined,
        tags: url.searchParams.get('tags') ? String(url.searchParams.get('tags')).split(',').filter(Boolean) : undefined,
        title: url.searchParams.get('title') || undefined,
        force: url.searchParams.get('force') === '1',
        relPathHint: url.searchParams.get('relPathHint') || '',
      });
      return json({ ok: true, result: r });
    }

    /* ---------------------------------------------------------- search */
    if (p === '/search' && method === 'GET') {
      const q = url.searchParams.get('q') || '';
      const r = searchChunks(v, {
        query: q,
        limit: url.searchParams.get('limit') || 12,
        domains: url.searchParams.get('domain') ? String(url.searchParams.get('domain')).split(',') : undefined,
        maxSensitivity: url.searchParams.get('maxSens') || undefined,
        docId: url.searchParams.get('doc') || undefined,
        loose: url.searchParams.get('loose') === '1',
      });
      return json({ ok: true, ...r });
    }

    /* -------------------------------------------------------- entities */
    if (p === '/entities' && method === 'GET') {
      const rows = searchEntities(v, {
        query: url.searchParams.get('q') || '',
        limit: url.searchParams.get('limit') || 30,
        domains: url.searchParams.get('domain') ? [String(url.searchParams.get('domain'))] : undefined,
        type: url.searchParams.get('type') || undefined,
      });
      return json({ ok: true, items: rows.map(withDegree) });
    }
    if (seg[0] === 'entity' && seg[1] && method === 'GET') {
      const card = entityCard(v, { entityId: decodeURIComponent(seg[1]) });
      if (!card) return bad('实体不存在', 404);
      return json({ ok: true, ...card });
    }
    if (p === '/neighbors' && method === 'GET') {
      const r = neighbors(v, {
        entityId: url.searchParams.get('id'),
        hops: Number(url.searchParams.get('hops') || 1),
        limit: Number(url.searchParams.get('limit') || 60),
      });
      return json({ ok: true, ...r });
    }
    if (p === '/graph/stats' && method === 'GET') return json({ ok: true, ...graphStats(v) });
    if (p === '/graph/sync' && method === 'POST') {
      const { syncJsonl } = await import('../lib/graph.mjs');
      const r = await syncJsonl(v);
      return json({ ok: true, ...r });
    }
    /* 图谱可视化数据：取度数最高的 N 个实体及其相互之间的边 */
    if (p === '/graph/view' && method === 'GET') {
      const n = Math.min(Number(url.searchParams.get('n') || 60), 200);
      const nodes = v.db
        .prepare(
          `SELECT e.entity_id AS id, e.name, e.type, e.domain, e.sensitivity,
                  (SELECT COUNT(*) FROM edge x WHERE x.src_id=e.entity_id OR x.dst_id=e.entity_id) AS degree
           FROM entity e WHERE e.merged_into IS NULL
           ORDER BY degree DESC LIMIT ?`,
        )
        .all(n);
      const ids = new Set(nodes.map((x) => x.id));
      const edges = v.db
        .prepare('SELECT edge_id, src_id, dst_id, type, weight, sensitivity FROM edge ORDER BY weight DESC')
        .all()
        .filter((e) => ids.has(e.src_id) && ids.has(e.dst_id));
      return json({ ok: true, nodes, edges });
    }

    /* ------------------------------------------------------------ ask */
    if (p === '/ask' && method === 'POST') {
      const body = await readJson(req);
      if (!body.question) return bad('缺少 question');
      const { ask } = await import('../lib/ask.mjs');
      const r = await ask(v, {
        question: body.question,
        domains: body.domains,
        limit: body.limit,
        retrieveOnly: !!body.retrieveOnly,
        provider: body.provider,
        silent: true,
      });
      return json({ ok: true, ...r });
    }

    /* --------------------------------------------------------- review */
    if (p === '/review' && method === 'GET') {
      return json({ ok: true, items: listQueue(v, { kind: url.searchParams.get('kind') || undefined }), stats: queueStats(v) });
    }
    if (seg[0] === 'review' && seg[1] && seg[2] === 'decide' && method === 'POST') {
      const body = await readJson(req);
      const r = decide(v, { itemId: decodeURIComponent(seg[1]), approve: !!body.approve, note: body.note });
      return json(r);
    }

    /* --------------------------------------------------- policy/audit */
    if (p === '/grants' && method === 'GET') {
      const rows = loadGrants(v);
      const now = Date.now();
      return json({
        ok: true,
        items: rows.map((g) => ({ ...g, status: g.revoked ? 'revoked' : g.expires && Date.parse(g.expires) < now ? 'expired' : 'active' })),
      });
    }
    if (p === '/grants' && method === 'POST') {
      const body = await readJson(req);
      // 复用 CLI 的授权逻辑，但不打印到终端
      const fakeArgs = {
        _: ['policy', 'grant'],
        doc: body.docId,
        reason: body.reason,
        ttl: body.ttl,
        yes: true,
        provider: body.provider,
        purpose: body.purpose,
      };
      const before = loadGrants(v).length;
      const origLog = console.log;
      void origLog;
      const sink = () => {};
      const origWrite = process.stdout.write;
      process.stdout.write = () => true;
      try {
        doGrant(v, fakeArgs);
      } finally {
        process.stdout.write = origWrite;
        void sink;
      }
      const after = loadGrants(v);
      if (after.length === before) return bad('授权失败（检查文档是否存在、是否命中黑名单、是否写了原因）');
      return json({ ok: true, grant: after[after.length - 1] });
    }
    if (p === '/policy/check' && method === 'GET') {
      const lines = [];
      const orig = process.stdout.write;
      process.stdout.write = (s) => {
        lines.push(String(s));
        return true;
      };
      try {
        printPolicyCheck(v);
      } finally {
        process.stdout.write = orig;
      }
      return json({ ok: true, output: lines.join('') });
    }
    if (p === '/egress' && method === 'GET') {
      const rows = v.db.prepare('SELECT * FROM egress ORDER BY id DESC LIMIT 200').all();
      return json({ ok: true, items: rows });
    }
    if (p === '/runs' && method === 'GET') {
      return json({ ok: true, items: v.db.prepare('SELECT * FROM run ORDER BY started_at DESC LIMIT 100').all() });
    }

    /* --------------------------------------------------------- doctor */
    if (p === '/doctor' && method === 'GET') {
      const checks = [];
      checks.push({ name: 'Node', ok: true, detail: process.versions.node });
      checks.push({ name: 'SQLite', ok: true, detail: v.db.prepare('select sqlite_version() v').get().v });
      const uv = v.db.prepare('PRAGMA user_version').get();
      checks.push({ name: 'schema', ok: Number(uv.user_version) === 1, detail: `user_version=${uv.user_version}` });
      const models = loadModels();
      for (const [name, c] of Object.entries(models.providers || {})) {
        if (name === 'mock' || name === 'ollama') {
          checks.push({ name: `provider ${name}`, ok: true, detail: name === 'mock' ? '离线自测用' : '本地（不产生外发）' });
          continue;
        }
        const { key, source } = apiKeyFor(name);
        checks.push({ name: `provider ${name}`, ok: !!key, detail: key ? `已配置（${source}）` : `未配置 ${c.api_key_env}` });
      }
      const local = await probeLocal(v).catch(() => []);
      for (const l of local) checks.push({ name: `本地模型 ${l.name}`, ok: l.ready, detail: l.detail });
      return json({ ok: true, checks, availability: availabilityState(v) });
    }
    if (p === '/verify' && method === 'POST') {
      const r = await verifyVault(v, { deep: url.searchParams.get('quick') !== '1' });
      return json({ ok: r.ok, ...r });
    }
    if (p === '/backup' && method === 'POST') {
      const r = await backupVault(v, {});
      return json({ ok: true, ...r });
    }
    if (p === '/export' && method === 'POST') {
      const body = await readJson(req).catch(() => ({}));
      const r = await exportVault(v, { format: body.format || 'markdown' });
      return json({ ok: true, ...r });
    }

    /* -------------------------------------------------------- extract */
    if (p === '/extract' && method === 'POST') {
      const body = await readJson(req).catch(() => ({}));
      const job = createJob(ctx, 'extract');
      const { runExtraction } = await import('../lib/extract.mjs');
      (async () => {
        try {
          const r = await runExtraction(v, {
            docIds: body.docIds || [],
            limit: Number(body.limit || 0) || undefined,
            provider: body.provider,
            onlyMissing: body.onlyMissing !== false,
            silent: true,
            onProgress: (i, total, stats) => {
              job.progress = { done: i, total, ...stats };
            },
          });
          job.status = 'done';
          job.result = r;
          jobPush(job, `完成：实体 ${r.entities} · 边 ${r.edges}`);
        } catch (e) {
          job.status = 'failed';
          job.error = e.message;
          jobPush(job, `失败：${e.message}`);
        }
      })();
      return json({ ok: true, jobId: job.id });
    }
    if (p === '/jobs' && method === 'GET') {
      return json({ ok: true, items: [...ctx.jobs.values()].sort((a, b) => b.startedAt - a.startedAt) });
    }
    if (seg[0] === 'jobs' && seg[1] && method === 'GET') {
      const job = ctx.jobs.get(seg[1]);
      if (!job) return bad('job 不存在', 404);
      return json({ ok: true, job });
    }

    /* ------------------------------------------------------- settings */
    if (p === '/settings' && method === 'GET') {
      const models = loadModels();
      const masked = {};
      for (const [name, c] of Object.entries(models.providers || {})) {
        const { key, source } = apiKeyFor(name);
        masked[name] = { ...c, key_set: !!key, key_source: source, key_hint: key ? `••••${String(key).slice(-4)}` : '' };
      }
      return json({
        ok: true,
        models: { ...models, providers: masked },
        settings: loadSettings(),
        vaultConfig: v.cfg,
      });
    }
    if (p === '/settings' && method === 'POST') {
      const body = await readJson(req);
      if (body.vaultConfig) {
        const next = { ...v.cfg, ...body.vaultConfig };
        saveVaultConfig(v.dir, next);
        v.cfg = next;
      }
      if (body.models) {
        const clean = JSON.parse(JSON.stringify(body.models));
        for (const prov of Object.values(clean.providers || {})) {
          delete prov.key_set;
          delete prov.key_source;
          delete prov.key_hint;
        }
        saveModels(clean);
      }
      if (body.settings) saveSettings(body.settings);
      if (body.secrets) {
        const s = {};
        for (const [k, val] of Object.entries(body.secrets)) if (val) s[k] = String(val);
        saveSecrets(s);
      }
      return json({ ok: true });
    }

    /* ----------------------------------------------------------- self */
    if (p === '/self' && method === 'GET') return json({ ok: true, stats: selfStats(v), due: dueReviews(v) });
    if (p === '/self/log' && method === 'POST') {
      const body = await readJson(req);
      const args = { _: ['self', 'log'], ...body, quick: body.mode === 'quick', deep: body.mode === 'deep' };
      const r = await logDecision(v, args);
      return json({ ok: true, ...r });
    }
    if (p === '/self/snapshot' && method === 'POST') {
      const body = await readJson(req).catch(() => ({}));
      const r = await snapshotSelf(v, { tag: body.tag });
      return json({ ok: true, ...r });
    }

    /* ------------------------------------------------------------ sql */
    if (p === '/sql' && method === 'POST') {
      const body = await readJson(req);
      const sql = String(body.sql || '').trim();
      if (!/^\s*(select|pragma|with|explain)\b/i.test(sql)) return bad('只允许只读查询（SELECT / PRAGMA / WITH / EXPLAIN）');
      const rows = v.db.prepare(sql).all();
      return json({ ok: true, rows, columns: rows.length ? Object.keys(rows[0]) : [] });
    }

    /* ------------------------------------------------ 单条分块 / 健康 */
    if (seg[0] === 'chunk' && seg[1] && method === 'GET') {
      const c = v.db.prepare('SELECT * FROM chunk WHERE chunk_id=?').get(decodeURIComponent(seg[1]));
      if (!c) return bad('分块不存在', 404);
      return json({ ok: true, chunk: c });
    }
    if (p === '/health/graph' && method === 'GET') return json({ ok: true, ...healthReport(v) });

    return bad(`未知接口：${method} ${p}`, 404);
  } catch (e) {
    if (process.env.KG_DEBUG) console.error(e);
    return bad(e.message || String(e), 500);
  }
}

/* ---------------------------------------------------------------- 工具 */

function MAX_EXT() {
  return MAX_BODY;
}

function withDegree(r) {
  return r;
}

async function readBody(req, maxBytes = MAX_BODY) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new Error('请求体过大');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJson(req) {
  const buf = await readBody(req, 8 * 1024 * 1024);
  if (!buf.length) return {};
  return JSON.parse(buf.toString('utf8'));
}

void fs;
void DEFAULT_DOMAINS;
void vaultPaths;
void openDb;
void printSelfStats;
void saveVaultConfig;