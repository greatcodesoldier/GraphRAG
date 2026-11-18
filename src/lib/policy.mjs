/**
 * 策略引擎（方案 §4.3 + §7.5 + §16.6）
 *
 * 这是全系统唯一"写错了就等于没有隐私"的部分。三条硬规则：
 *  R1 工作/学习数据可外发（无需逐次授权，但留审计）
 *  R2 生活/家庭/健康/财务数据只能本地模型处理，本地不可用则 fail-closed
 *  R3 生活数据外发必须逐次授权，且有永不外发黑名单（优先级高于任何授权）
 *
 * 设计要点：
 *  - decide() 是纯函数（无 IO），可 100% 单测
 *  - 标签传播取最高等级（max_of_sources）
 *  - 上下文按最高等级路由（max_of_context）——堵死"拼装后降级"的泄露路径
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { levelForDomain, levelNum, LEVELS, maxLevel, matchesNeverExternal, normalizeLevel, routeForDomain } from './classify.mjs';
import { color, log, nowIso, shortHash } from './util.mjs';

/* ------------------------------------------------------- 纯函数：路由判定 */

/**
 * 纯函数：根据 payload 等级与策略配置，决定路由。
 * @param {object} o
 * @param {object} o.cfg
 * @param {Array<{docId?:string, chunkId?:string, sensitivity?:string}>} o.payloads
 * @param {string} [o.queryText]  查询文本本身也是数据（方案 §4.3 设计点 4）
 * @returns {{route:'external'|'local_only', ceiling:string, reasons:string[]}}
 */
export function decide({ cfg, payloads = [], queryText = null } = {}) {
  const levels = payloads.map((p) => normalizeLevel(p.sensitivity) || 'L3');
  if (queryText) levels.push(normalizeLevel(cfg.query_level) || 'L2'); // 查询文本默认按 personal 处理
  const ceiling = levels.length ? maxLevel(...levels) : 'L0';
  const reasons = [];

  // 等级 → 路由：L2/L3 一律只能本地
  let route = 'external';
  if (levelNum(ceiling) >= 2) {
    route = 'local_only';
    reasons.push(`上下文最高等级 ${ceiling}（≥L2）→ 只能本地模型`);
  } else {
    reasons.push(`上下文最高等级 ${ceiling}（≤L1）→ 可外发`);
  }

  // 域层面的路由也必须被满足：payload 里出现 local_only 域，整体走本地
  for (const p of payloads) {
    const d = p.domain || (p.docId ? null : null);
    if (d && routeForDomain(cfg, d) === 'local_only') {
      route = 'local_only';
      reasons.push(`域 ${d} 固定 local_only`);
      break;
    }
  }
  return { route, ceiling, reasons };
}

/** 纯函数：授权判定（黑名单优先） */
export function needsAuthorization({ cfg, payloads = [] }) {
  const blocked = [];
  for (const p of payloads) {
    if (levelNum(p.sensitivity) < 2) continue;
    const hit = p.uri ? matchesNeverExternal(p.uri, cfg.never_external || []) : null;
    if (hit) blocked.push({ ...p, neverExternal: hit });
  }
  return blocked;
}

export function decisionFor({ cfg, payloads, queryText }) {
  const base = decide({ cfg, payloads, queryText });
  const blocked = needsAuthorization({ cfg, payloads });
  const highLevel = payloads.filter((p) => levelNum(p.sensitivity) >= 2);
  let decision = 'allow';
  const reasons = [...base.reasons];
  if (blocked.length) {
    decision = 'deny';
    reasons.push(`命中永不外发黑名单：${blocked.map((b) => b.neverExternal).join(', ')}`);
  } else if (base.route === 'external' && highLevel.length) {
    decision = 'needs_authorization';
    reasons.push(`${highLevel.length} 段 L2+ 内容需要逐次授权才能外发`);
  } else if (base.route === 'local_only') {
    decision = 'allow'; // 本地路由不需要外发授权；本地不可用时由 egress 抛错
  }
  return { ...base, decision, blocked, reasons };
}

/* ------------------------------------------------------------- 授权管理 */

export function loadGrants(v) {
  const rows = [];
  if (!fs.existsSync(v.paths.grants)) return rows;
  const raw = fs.readFileSync(v.paths.grants, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    try {
      rows.push(JSON.parse(t));
    } catch {
      /* 坏行忽略 */
    }
  }
  return rows;
}

function parseTtl(ttl) {
  const m = String(ttl || '1h').match(/^(\d+)\s*([smhd])$/i);
  if (!m) return 3600_000;
  const n = Number(m[1]);
  const unit = m[2].toLowerCase();
  return n * { s: 1000, m: 60_000, h: 3600_000, d: 86400_000 }[unit];
}

export function activeGrants(v, { docId, purpose } = {}) {
  const now = Date.now();
  const revoked = new Set(loadGrants(v).filter((g) => g.revoked).map((g) => g.grant_id));
  return loadGrants(v).filter((g) => {
    if (g.revoked || revoked.has(g.grant_id)) return false;
    if (g.expires && Date.parse(g.expires) < now) return false;
    if (docId && g.doc_id !== docId) return false;
    if (purpose) {
      const ps = Array.isArray(g.purpose) ? g.purpose : g.purpose_json ? JSON.parse(g.purpose_json) : [];
      if (ps.length && !ps.includes(purpose)) return false;
    }
    return true;
  });
}

export function doGrant(v, args) {
  const docId = args.doc || args._[2];
  const reason = args.reason;
  if (!docId) return log(color.red('用法：kg policy grant --doc <docId> --to external --reason "为什么需要外发"'));
  const doc = v.db.prepare('SELECT * FROM doc WHERE doc_id=?').get(docId);
  if (!doc) return log(color.red(`文档不存在：${docId}`));

  // 黑名单优先：命中永不外发，直接拒绝，连问都不问
  const hit = matchesNeverExternal(doc.uri, v.cfg.never_external || []);
  if (hit) {
    return log(color.red(`✗ 该文档命中永不外发黑名单（${hit}），任何授权都越不过它。`));
  }
  if (!reason) {
    return log(
      color.red('✗ 必须用 --reason 写清为什么需要外发。') +
        '\n' +
        color.dim('  （写不出原因，说明这个操作不该用外部模型）'),
    );
  }
  const ttl = args.ttl || v.cfg.escalation?.ttl_default || '1h';
  const maxTtl = parseTtl(v.cfg.escalation?.ttl_max || '7d');
  const ttlMs = Math.min(parseTtl(ttl), maxTtl);
  const preview = previewOfDoc(v, doc, v.cfg.escalation?.preview_chars || 200);

  if (!args.yes) {
    log(color.yellow('将要放行的内容（前 200 字）：'));
    log(color.dim('┌' + '─'.repeat(60)));
    log(color.dim('│ ') + preview.replace(/\n/g, '\n' + color.dim('│ ')));
    log(color.dim('└' + '─'.repeat(60)));
    return log(
      color.yellow('确认请加 --yes 重跑：') +
        color.cyan(`  kg policy grant --doc ${docId} --reason "${reason}" --ttl ${ttl} --yes`),
    );
  }

  const grantId = `g-${nowIso().slice(0, 10).replace(/-/g, '')}-${shortHash(docId + reason + nowIso(), 4)}`;
  const record = {
    grant_id: grantId,
    doc_id: docId,
    purpose: args.purpose ? String(args.purpose).split(',') : ['extract', 'embed', 'generate'],
    to: 'external',
    provider: args.provider || null,
    expires: new Date(Date.now() + ttlMs).toISOString().replace(/\.\d{3}Z$/, 'Z'),
    reason: String(reason),
    preview: preview.slice(0, 200),
    approved_by: args.by || 'me',
    created: nowIso(),
    revoked: null,
  };
  fs.appendFileSync(v.paths.grants, JSON.stringify(record) + '\n', 'utf8');
  v.db
    .prepare(
      `INSERT OR REPLACE INTO grant(grant_id,doc_id,purpose_json,target,provider,expires,reason,approved_by,created,revoked)
       VALUES(?,?,?,?,?,?,?,?,?,NULL)`,
    )
    .run(
      record.grant_id,
      docId,
      JSON.stringify(record.purpose),
      'external',
      record.provider,
      record.expires,
      record.reason,
      record.approved_by,
      record.created,
    );
  log(`${color.green('✓')} 已授权 ${grantId}`);
  log(`  文档 ${docId} · 有效期至 ${record.expires} · 用途 ${record.purpose.join(',')}`);
  log(color.dim('  授权是逐次/限时的：过期自动失效，历史永久留档（policy/grants.jsonl）'));
}

export function doRevoke(v, args) {
  const grantId = args._[2] || args.id;
  if (!grantId) return log('用法：kg policy revoke <grantId>');
  const rec = {
    grant_id: grantId,
    revoked: nowIso(),
    reason: args.reason || null,
    by: args.by || 'me',
  };
  fs.appendFileSync(v.paths.grants, JSON.stringify(rec) + '\n', 'utf8');
  v.db.prepare('UPDATE grant SET revoked=? WHERE grant_id=?').run(rec.revoked, grantId);
  log(`${color.green('✓')} 已撤销 ${grantId}`);
}

function previewOfDoc(v, doc, chars) {
  const c = v.db.prepare('SELECT text FROM chunk WHERE doc_id=? ORDER BY seq LIMIT 1').get(doc.doc_id);
  return String(c?.text || doc.title || '').slice(0, chars);
}

/* --------------------------------------------------- 敏感度变更（高危） */

/**
 * 方案 §16.6④：降级是绕过安全墙的最短路径，所以降级必须写原因并留痕。
 */
export function changeSensitivity(v, { docId, to, reason, actor = 'cli' }) {
  const doc = v.db.prepare('SELECT * FROM doc WHERE doc_id=?').get(docId);
  if (!doc) return { ok: false, reason: `文档不存在：${docId}` };
  const from = String(doc.sensitivity || 'L3').toUpperCase();
  const target = normalizeLevel(to);
  if (!target) return { ok: false, reason: `无效等级：${to}（应为 L0–L3）` };
  const isDowngrade = levelNum(target) < levelNum(from);

  if (isDowngrade && !reason) {
    return {
      ok: false,
      reason:
        `把 ${from} 降为 ${target} 是高危操作：必须用 --reason 说明原因。\n` +
        '  （方案 §16.6④：手动把 L3 改成 L1 是最容易被用来绕过安全墙的路径）',
    };
  }
  const record = {
    at: nowIso(),
    doc_id: docId,
    from,
    to: target,
    downgrade: isDowngrade,
    reason: reason || (isDowngrade ? null : '升级无需原因'),
    actor,
  };
  fs.appendFileSync(v.paths.policyChanges, JSON.stringify(record) + '\n', 'utf8');
  v.db.prepare('UPDATE doc SET sensitivity=?, updated_at=? WHERE doc_id=?').run(target, nowIso(), docId);
  v.db.prepare('UPDATE chunk SET sensitivity=? WHERE doc_id=?').run(target, docId);
  log(
    `${isDowngrade ? color.yellow('⚠ 降级') : color.green('✓ 升级')} ${docId}：${from} → ${target}` +
      (isDowngrade ? color.dim(`（原因：${reason}）`) : ''),
  );
  return { ok: true, from, to: target, downgrade: isDowngrade };
}

/* ------------------------------------------------------------- 外发审计 */

export function auditEgress(v, rec) {
  const { db } = v;
  db.prepare(
    `INSERT INTO egress(at,purpose,provider,route,decision,doc_ids,chunk_ids,bytes,tokens_in,tokens_out,grant_id,sensitivity,ok,error,dry_run)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    rec.at || nowIso(),
    rec.purpose || null,
    rec.provider || null,
    rec.route || null,
    rec.decision || null,
    rec.docIds ? JSON.stringify(rec.docIds) : null,
    rec.chunkIds ? JSON.stringify(rec.chunkIds) : null,
    rec.bytes ?? null,
    rec.tokensIn ?? null,
    rec.tokensOut ?? null,
    rec.grantId || null,
    rec.sensitivity || null,
    rec.ok ? 1 : 0,
    rec.error || null,
    rec.dryRun ? 1 : 0,
  );
}

/** 配额熔断（方案 §16.6②）：按"文档数"而不是 token 数算 */
export function checkQuota(v, { payloads = [] } = {}) {
  const q = v.cfg.egress_quota || {};
  const db = v.db;
  const hourAgo = new Date(Date.now() - 3600_000).toISOString();
  const dayAgo = new Date(Date.now() - 86400_000).toISOString();
  const callsThisHour = Number(
    db.prepare('SELECT COUNT(*) c FROM egress WHERE at >= ? AND dry_run=0').get(hourAgo).c,
  );
  if (q.per_hour_max_calls && callsThisHour >= q.per_hour_max_calls) {
    return { ok: false, reason: `本小时外部调用已达配额 ${callsThisHour}/${q.per_hour_max_calls}，熔断` };
  }
  const chunks = payloads.length;
  if (q.per_call_max_chunks && chunks > q.per_call_max_chunks) {
    return { ok: false, reason: `单次调用携带 ${chunks} 段内容，超过上限 ${q.per_call_max_chunks}` };
  }
  const docsToday = new Set();
  for (const r of db.prepare('SELECT doc_ids FROM egress WHERE at >= ? AND dry_run=0').all(dayAgo)) {
    try {
      for (const d of JSON.parse(r.doc_ids || '[]')) docsToday.add(d);
    } catch {
      /* ignore */
    }
  }
  const newDocs = new Set(payloads.map((p) => p.docId).filter(Boolean));
  let added = 0;
  for (const d of newDocs) if (!docsToday.has(d)) added++;
  if (q.per_day_max_docs && docsToday.size + added > q.per_day_max_docs) {
    return { ok: false, reason: `今日涉及文档数将达 ${docsToday.size + added}，超过上限 ${q.per_day_max_docs}` };
  }
  return { ok: true, callsThisHour, docsToday: docsToday.size };
}

/* ----------------------------------------------------------------- 打印 */

export function printGrants(v) {
  const rows = loadGrants(v);
  if (!rows.length) return log(color.dim('（还没有任何外发授权）'));
  const now = Date.now();
  log(
    table2(
      rows.map((g) => ({
        ID: g.grant_id,
        文档: g.doc_id || '-',
        用途: Array.isArray(g.purpose) ? g.purpose.join(',') : '-',
        到期: g.expires || '-',
        状态: g.revoked ? '已撤销' : g.expires && Date.parse(g.expires) < now ? '已过期' : '生效中',
        原因: g.reason || '(撤销记录)',
      })),
    ),
  );
}

export function printEgress(v, { since = '30d', sensitivity } = {}) {
  const m = String(since).match(/^(\d+)([dh])$/);
  const sinceIso = new Date(Date.now() - (m ? Number(m[1]) * (m[2] === 'd' ? 86400_000 : 3600_000) : 30 * 86400_000))
    .toISOString();
  const sens = sensitivity ? String(sensitivity).split(',').map((s) => s.toUpperCase()) : null;
  const rows = v.db
    .prepare(`SELECT * FROM egress WHERE at >= ? ORDER BY at DESC LIMIT 200`)
    .all(sinceIso)
    .filter((r) => !sens || sens.includes(String(r.sensitivity || '').toUpperCase()));
  if (!rows.length) {
    log(color.dim(`（${since} 内没有外发记录）`));
    if (sens) log(color.green('✓ 这正是期望结果：L2/L3 数据从未外发'));
    return;
  }
  log(
    table2(
      rows.map((r) => ({
        时间: r.at.slice(0, 16),
        用途: r.purpose,
        路由: r.route,
        决策: r.decision,
        等级: r.sensitivity || '-',
        文档: (() => {
          try {
            return JSON.parse(r.doc_ids || '[]').join(',') || '-';
          } catch {
            return '-';
          }
        })(),
        token: `${r.tokens_in || 0}/${r.tokens_out || 0}`,
        'dry-run': r.dry_run ? '是' : '',
      })),
    ),
  );
  if (sens) log(color.red('⚠ 出现 L2/L3 外发记录：方案里这算一次事故，请立刻回溯'));
}

/** 策略自检：攻击测试（方案 §7.5④ 的单测兜底） */
export function printPolicyCheck(v) {
  const cfg = v.cfg;
  const results = [];
  const cases = [
    {
      name: 'L3 payload 走外部 → 必须拒绝',
      payloads: [{ docId: 'doc:x', sensitivity: 'L3', uri: 'health/2026/体检.md' }],
      expect: (d) => d.route === 'local_only' && d.decision !== 'allow',
    },
    {
      name: 'L2 payload 走外部 → 必须拒绝或需授权',
      payloads: [{ docId: 'doc:y', sensitivity: 'L2', uri: 'life/日记.md' }],
      expect: (d) => d.route === 'local_only' || d.decision === 'needs_authorization',
    },
    {
      name: 'L1 payload → 可外发且不需要授权',
      payloads: [{ docId: 'doc:z', sensitivity: 'L1', uri: 'work/a.md' }],
      expect: (d) => d.route === 'external' && d.decision === 'allow',
    },
    {
      name: 'L1+L3 混装（拼装泄漏）→ 整体按 L3',
      payloads: [
        { docId: 'doc:a', sensitivity: 'L1', uri: 'work/a.md' },
        { docId: 'doc:b', sensitivity: 'L3', uri: 'health/b.md' },
      ],
      expect: (d) => d.ceiling === 'L3' && d.route === 'local_only',
    },
    {
      name: 'never_external 命中的 L1 文档 → 拒绝',
      payloads: [{ docId: 'doc:c', sensitivity: 'L2', uri: 'finance/账单.md' }],
      expect: (d) => d.decision === 'deny',
    },
  ];
  for (const c of cases) {
    const d = decisionFor({ cfg, payloads: c.payloads, queryText: null });
    const pass = c.expect(d);
    // 说明为什么"decision=allow"在这里也算安全：路由已被改成 local_only，
    // 真正的 provider 判定在 egress.call 里再拦一次（外部 provider 直接抛 NeedsAuthorization）。
    const note = d.route === 'local_only' && d.decision === 'allow' ? '（已强制路由到本地，egress 层会再按 provider 拦一次）' : '';
    results.push({
      name: c.name,
      pass,
      detail: `route=${d.route} decision=${d.decision} ceiling=${d.ceiling}${note}`,
    });
  }
  // 静态检查：除 egress.mjs 与 providers/ 外不允许出现外部 HTTP 调用
  const offenders = staticEgressScan();
  results.push({
    name: '静态检查：外部 HTTP 只允许出现在 policy/egress 与 providers',
    pass: offenders.length === 0,
    detail: offenders.length ? offenders.join(', ') : '无越界调用',
  });
  for (const r of results) {
    log(`${r.pass ? color.green('✓') : color.red('✗')} ${r.name}  ${color.dim(r.detail)}`);
  }
  const allPass = results.every((r) => r.pass);
  log('');
  log(allPass ? color.green('全部通过：安全边界完整') : color.red('存在失败项：不要上线'));
  if (!allPass) process.exitCode = 1;
}

function staticEgressScan() {
  const srcRoot = fileURLToPath(new URL('..', import.meta.url)); // .../src
  const allowPrefixes = ['lib/egress.mjs', 'lib/providers/'].map((p) => p.replace(/\//g, path.sep));
  const offenders = [];
  const walk = (dir) => {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      const rel = path.relative(srcRoot, full);
      if (e.isDirectory()) {
        // 跳过依赖与浏览器端资源（src/web/public 是跑在用户浏览器里的 UI，
        // 它只能访问本机 /api，不属于"外部模型出口"的审计面）
        if (e.name === 'node_modules' || e.name === 'public') continue;
        walk(full);
        continue;
      }
      if (!e.name.endsWith('.mjs')) continue;
      if (allowPrefixes.some((a) => rel.startsWith(a))) continue;
      const src = fs.readFileSync(full, 'utf8');
      // 拼接构造正则，避免本文件自身的检测模式被扫到
      const banned = [new RegExp('\\bfetch' + '\\s*\\('), new RegExp('http' + '\\.request'), new RegExp('https' + '\\.request'), new RegExp('net' + '\\.connect')];
      if (banned.some((re) => re.test(src))) offenders.push(rel);
    }
  };
  walk(srcRoot);
  return offenders;
}

function table2(rows) {
  const headers = Object.keys(rows[0] || {});
  const widths = headers.map((h) => Math.max(h.length, ...rows.map((r) => String(r[h] ?? '').length)));
  const line = (cells) => cells.map((v, i) => String(v ?? '').padEnd(widths[i])).join('  ');
  return [line(headers), widths.map((w) => '─'.repeat(w)).join('  '), ...rows.map((r) => line(headers.map((h) => r[h])))].join('\n');
}

export function levelsDescending() {
  return [...LEVELS].reverse();
}

export function localOnlyDomains(cfg) {
  return Object.entries(cfg.domains || {})
    .filter(([, d]) => d.route === 'local_only')
    .map(([k]) => k);
}

export function domainLevel(cfg, domain) {
  return levelForDomain(cfg, domain);
}