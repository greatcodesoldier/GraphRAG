/**
 * self/ 语料层（D6 数字分身，方案 §17.3 + §17.9）
 *
 * 核心判断：**决策日志是唯一"今天不做，明天就永久缺一块"的数据**。
 * 所以这里的实现目标不是功能多，而是**摩擦小到能坚持十年**：
 *  - 30 秒版：一行就够，忙的那天别断
 *  - 标准版：模板骨架替你填好，只填空
 *  - 连续记录可视化：断了会心疼，这就是动力
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { buildFrontMatter } from './frontmatter.mjs';
import { ingestBuffer } from './ingest.mjs';
import { color, ensureDirSync, log, normalizeDate, nowIso, safeFileName, table, todayIso, truncate } from './util.mjs';

/* ---------------------------------------------------------------- 记录 */

export async function logDecision(v, args) {
  const mode = args.quick ? 'quick' : args.deep ? 'deep' : 'standard';
  const date = normalizeDate(args.date) || todayIso();
  const domain = args.domain || 'life';
  const text = args._.slice(2).join(' ').trim();

  const [y, m] = date.split('-');
  const dir = path.join(v.paths.self, 'decisions', y, m);
  ensureDirSync(dir);
  const existing = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.startsWith(date)).length : 0;
  const seq = String(existing + 1).padStart(2, '0');
  const slug = safeFileName(args.title || (mode === 'quick' ? 'decision' : slugFromText(text) || 'decision'), 40);
  const rel = path.join('self', 'decisions', y, m, `${date}-${seq}-${slug}.md`);
  const abs = path.join(v.root, rel);

  const id = `dec:${date}-${seq}`;
  const front = {
    id,
    date,
    domain,
    stakes: args.stakes || (mode === 'quick' ? undefined : '中'),
    reversible: args.reversible ?? undefined,
    mood: args.mood || undefined,
    confidence: args.confidence != null ? Number(args.confidence) : undefined,
    backfilled: date !== todayIso() ? true : undefined,
    audience: args.audience || '独处',
    rawness: args.rawness != null ? Number(args.rawness) : 5,
    sensitivity: String(args.sensitivity || 'L2').toUpperCase(),
    typical: args.typical || undefined,
  };

  let body;
  if (mode === 'quick') {
    const line = text || [date, domain, args.choice || '<我选了什么>', args.why || '<为什么>', args.alternative || ''].filter(Boolean).join(' | ');
    body = `${line}\n\n<!-- 30 秒版格式：日期 | 领域 | 我选了什么 | 为什么 | 差点选什么（可省） -->\n`;
  } else {
    body = renderStandard({ date, front, args, text, deep: mode === 'deep' });
  }

  await fsp.writeFile(abs, `${buildFrontMatter(front)}\n${body}`, 'utf8');

  // 顺手入库，让决策日志也能被检索（这就是"分身复用 RAG"的接口）
  let ingested = null;
  try {
    const buf = await fsp.readFile(abs);
    ingested = await ingestBuffer(v, buf, {
      origName: path.basename(abs),
      ext: 'md',
      relPathHint: rel.replace(/\\/g, '/'),
      docDate: date,
      title: args.title || `决策日志 ${date}-${seq}`,
      tags: ['决策日志'],
    });
  } catch (e) {
    ingested = { ok: false, reason: e.message };
  }

  return { ok: true, path: rel, id, mode, ingested };
}

function slugFromText(t) {
  return String(t || '')
    .replace(/[^\u4e00-\u9fffA-Za-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 30);
}

function renderStandard({ date, front, args, text, deep }) {
  const g = (k, fallback) => args[k] || fallback;
  const lines = [];
  lines.push('## 情境');
  lines.push(g('situation', text || '<发生了什么。要具体：时间、涉及谁、约束是什么。不要评价，只描述>'));
  lines.push('');
  lines.push('## 我考虑了哪些选项');
  const opts = Array.isArray(args.option) ? args.option : args.options ? String(args.options).split('|') : [];
  if (opts.length) opts.forEach((o, i) => lines.push(`${i + 1}. ${o}`));
  else lines.push('1. <选项 A>', '2. <选项 B>', '3. <选项 C>');
  lines.push('');
  lines.push('## 我选了什么');
  lines.push(g('choice', '<编号 + 一句话>'));
  lines.push('');
  lines.push('## 为什么（写因果链，不要只写结论）');
  lines.push(g('why', '<我的判断链条：A 的成本是…，B 的风险是…，所以我倾向…>'));
  lines.push('');
  lines.push('## 我差点选什么（反事实）');
  lines.push(g('alternative', '<最接近的备选是什么？为什么最后没选它？>'));
  lines.push('');
  lines.push('## 当时担心什么');
  lines.push(g('worry', '<最让我不安的两三点。这比"为什么"更能暴露我的风险偏好>'));
  lines.push('');
  lines.push('## 身体 / 情绪状态');
  lines.push(g('mood', '<睡了几小时、累不累、有没有情绪。这类状态如何影响了这个选择>'));
  if (deep) {
    lines.push('');
    lines.push('## 我排除了什么，为什么排除');
    lines.push(g('excluded', '<被淘汰的选项，以及淘汰的理由>'));
    lines.push('');
    lines.push('## 如果我是反对者，我会怎么攻击这个决定');
    lines.push(g('attack', '<站在对立面，找出最脆弱的三个点>'));
    lines.push('');
    lines.push('## 这个决定 5 年后还重要吗（10/10/10）');
    lines.push('- 10 分钟后我怎么看：');
    lines.push('- 10 个月后我怎么看：');
    lines.push('- 10 年后我怎么看：');
    lines.push('');
    lines.push('## 有没有受这些影响（快速自检）');
    lines.push('- [ ] 锚定（第一个数字/方案影响了我）');
    lines.push('- [ ] 沉没成本（因为已经投入所以继续）');
    lines.push('- [ ] 从众（因为大家都这么做）');
    lines.push('- [ ] 情绪（愤怒 / 焦虑 / 兴奋驱动）');
    lines.push('');
    lines.push('## 谁受影响？我告知了吗？');
    lines.push(g('stakeholders', '<利益相关方>'));
  }
  lines.push('');
  lines.push('---');
  lines.push('');
  lines.push(`## 事后复盘（填写日期：<YYYY-MM-DD>）`);
  lines.push('');
  lines.push('### 实际结果');
  lines.push('<发生了什么。尽量用可核对的事实，不用感觉>');
  lines.push('');
  lines.push('### 现在还会这么选吗');
  lines.push('<会 / 不会 / 会但做法要改 → 具体改什么>');
  lines.push('');
  lines.push('### 这条经验要不要进原则卡');
  lines.push('<要 →「<一句话原则>」→ principles/xxx.md>');
  void front;
  void date;
  return lines.join('\n') + '\n';
}

/* ---------------------------------------------------------------- 统计 */

export function selfStats(v) {
  const { db, paths } = v;
  const decisions = db.prepare('SELECT date, domain, stakes, mood, confidence, backfilled FROM self_log ORDER BY date').all();
  const byDomain = {};
  for (const d of decisions) byDomain[d.domain || '?'] = (byDomain[d.domain || '?'] || 0) + 1;

  const countFiles = (sub) => {
    const dir = path.join(paths.self, sub);
    if (!fs.existsSync(dir)) return 0;
    let n = 0;
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        if (e.isDirectory()) walk(path.join(d, e.name));
        else if (e.name.endsWith('.md') && !e.name.startsWith('_')) n++;
      }
    };
    walk(dir);
    return n;
  };

  // 连续记录天数
  const dates = [...new Set(decisions.map((d) => d.date).filter(Boolean))].sort();
  let streak = 0;
  let cursor = new Date(todayIso() + 'T00:00:00Z');
  const dateSet = new Set(dates);
  for (let i = 0; i < 4000; i++) {
    const iso = cursor.toISOString().slice(0, 10);
    if (dateSet.has(iso)) {
      streak++;
      cursor = new Date(cursor.getTime() - 86400000);
    } else if (i === 0) {
      cursor = new Date(cursor.getTime() - 86400000); // 今天还没写不算断
    } else break;
  }

  const last7 = [];
  for (let i = 0; i < 7; i++) {
    const iso = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10);
    last7.push({ date: iso, have: dateSet.has(iso) });
  }

  return {
    decisions: decisions.length,
    byDomain,
    streak,
    last7: last7.reverse(),
    principles: countFiles('principles'),
    cases: countFiles('cases'),
    samples: countFiles('samples'),
    styleWritten: fs.existsSync(path.join(paths.self, 'style.md')),
    avgConfidence: decisions.length
      ? Math.round(decisions.filter((d) => d.confidence != null).reduce((a, d) => a + d.confidence, 0) / Math.max(1, decisions.filter((d) => d.confidence != null).length))
      : null,
    backfilled: decisions.filter((d) => d.backfilled).length,
    dates,
  };
}

export function printSelfStats(v) {
  const s = selfStats(v);
  log(color.bold('分身语料覆盖度（四层）'));
  log(`  知识层  资料 ${v.db.prepare("SELECT COUNT(*) c FROM doc WHERE status<>'trashed'").get().c} 份 / 分块 ${v.db.prepare('SELECT COUNT(*) c FROM chunk').get().c}（复用主库）`);
  log(`  风格层  精选片段 ${s.samples} 条 · 风格档案 ${s.styleWritten ? color.green('已写') : color.yellow('未写')} → ${color.dim('self/style.md')}`);
  log(`  判断层  决策日志 ${s.decisions} 条 · 原则自述 ${s.principles} 份${s.principles === 0 ? color.yellow(' ← 最高杠杆，建议这周写') : ''}`);
  log(`  反应层  情境-反应配对 ${s.cases} 条`);
  log('');
  log(`${color.bold('记录连续性')}  连续 ${color.green(s.streak)} 天`);
  log('  ' + s.last7.map((d) => (d.have ? color.green('■') : color.dim('□'))).join(' ') + color.dim(`  （近 7 天，从 ${s.last7[0].date} 起）`));
  if (s.decisions) {
    log('');
    log(`  按域：${Object.entries(s.byDomain).map(([k, n]) => `${k}:${n}`).join('  ')}`);
    if (s.avgConfidence != null) log(`  平均信心 ${s.avgConfidence} · 补记 ${s.backfilled} 条`);
  }
  if (!s.decisions) {
    log('');
    log(color.yellow('  今天还没有记录。'));
    log(`  ${color.cyan('kg self log --quick "今天 | work | 我选了A | 因为B | 差点选C"')}`);
    log(color.dim('  方案 §17.3：决策日志是唯一无法回溯补做的数据，今天不记，明天就永久缺一块。'));
  }
}

/** 7 天到期该复盘的条目（方案 §17.3.2④） */
export function dueReviews(v) {
  const due = [];
  const cutoff = new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10);
  const rows = v.db
    .prepare("SELECT id, date, domain, path FROM self_log WHERE date <= ? AND reviewed = 0 ORDER BY date")
    .all(cutoff);
  for (const r of rows) {
    const abs = r.path ? path.join(v.root, r.path) : null;
    let hasReview = false;
    if (abs && fs.existsSync(abs)) {
      const txt = fs.readFileSync(abs, 'utf8');
      hasReview = /实际结果[\s\S]{0,200}?<\s*发生了什么/.test(txt) === false && /###\s*实际结果/.test(txt);
    }
    if (!hasReview) due.push(r);
  }
  return due;
}

export function printDueReviews(v) {
  const due = dueReviews(v);
  if (!due.length) return log(color.green('✓ 没有到期待复盘的决策'));
  log(color.bold(`${due.length} 条 7 天前到期、还没复盘`));
  log(
    table(
      due.map((d) => ({
        日期: d.date,
        ID: d.id,
        域: d.domain,
        文件: d.path,
      })),
    ),
  );
  log('');
  log(color.dim('复盘是唯一能检验"我的判断是否可信"的数据：打开文件，填「### 实际结果」那一节。'));
  log(color.dim('（别省这一步——没有它，你只记录了"我怎么想"，记录不到"我想到底对不对"）'));
}

/** 人格快照（配合 git tag，方案 §16.5②） */
export async function snapshotSelf(v, { tag }) {
  const dir = path.join(v.paths.self, 'snapshots');
  ensureDirSync(dir);
  const stamp = tag || todayIso();
  const out = path.join(dir, `snapshot-${stamp}.md`);
  const s = selfStats(v);
  const principles = [];
  const pdir = path.join(v.paths.self, 'principles');
  if (fs.existsSync(pdir)) {
    for (const f of fs.readdirSync(pdir)) {
      if (f.endsWith('.md')) principles.push(`- ${f}: ${truncate(fs.readFileSync(path.join(pdir, f), 'utf8').replace(/\s+/g, ' '), 120)}`);
    }
  }
  const body = [
    `# 人格快照 ${stamp}`,
    '',
    `生成时间：${nowIso()}`,
    '',
    '## 规模',
    `- 决策日志 ${s.decisions} 条（连续 ${s.streak} 天）`,
    `- 原则自述 ${s.principles} 份，情境-反应 ${s.cases} 条，精选片段 ${s.samples} 条`,
    '',
    '## 原则摘要',
    principalOrEmpty(),
    ...principles,
    '',
    '> 这是"过去的你的镜像"。用它复盘，不用它决策（方案 §17.7①）。',
  ].join('\n');
  await fsp.writeFile(out, body, 'utf8');
  return { out };

  function principalOrEmpty() {
    return principles.length ? '' : '（还没有 principles/，建议先写 20–50 条原则自述）';
  }
}