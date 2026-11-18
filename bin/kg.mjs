#!/usr/bin/env node
/**
 * kg —— GraphRAG 个人知识库命令行
 *
 * 设计纪律（方案 §16.8）：init / verify / backup / export / migrate 这五类
 * "数据保命命令"必须完全离线可用，任何联网依赖都不许混进来。
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  REPO_ROOT,
  apiKeyFor,
  findVaultPath,
  loadModels,
  loadOntology,
  loadSettings,
  loadVaultConfig,
  saveVaultConfig,
  vaultPaths,
} from '../src/lib/config.mjs';
import { openDb, tableCounts } from '../src/lib/db.mjs';
import { openVault, initVault, verifyVault, withVault } from '../src/lib/vault.mjs';
import { collectFiles, ingestBuffer, ingestFile, purgeDoc, reparseDoc, updateDocMeta } from '../src/lib/ingest.mjs';
import { docDetail, entityCard, globalStats, listDocs, neighbors, searchChunks, searchEntities } from '../src/lib/search.mjs';
import {
  color,
  humanBytes,
  log,
  parseArgs,
  table,
  todayIso,
  truncate,
  fail,
} from '../src/lib/util.mjs';

const VERSION = '0.1.0';

const GLOBAL_FLAGS = {
  bool: ['help', 'json', 'force', 'all', 'quick', 'deep', 'verbose', 'dry-run', 'retrieve-only', 'raw-only', 'yes'],
  alias: { V: 'vault', h: 'help', v: 'version', n: 'limit', d: 'domain', s: 'sensitivity', k: 'limit' },
};

async function main() {
  const argv = process.argv.slice(2);
  const args = parseArgs(argv, GLOBAL_FLAGS);
  const cmd = args._[0];

  if (!cmd || args.help || cmd === 'help') return await cmdHelp(cmd);
  if (args.version || cmd === 'version') {
    log(`kg ${VERSION}  (repo: ${REPO_ROOT})`);
    return;
  }

  try {
    switch (cmd) {
      case 'init': return await cmdInit(args);
      case 'add': return await cmdAdd(args);
      case 'ls':
      case 'list': return await cmdLs(args);
      case 'show': return await cmdShow(args);
      case 'cat': return await cmdCat(args);
      case 'search':
      case 'find': return await cmdSearch(args);
      case 'entity': return await cmdEntity(args);
      case 'neighbors':
      case 'nb': return await cmdNeighbors(args);
      case 'stats': return await cmdStats(args);
      case 'verify': return await cmdVerify(args);
      case 'doctor': return await cmdDoctor(args);
      case 'rm':
      case 'remove': return await cmdRm(args);
      case 'reparse': return await cmdReparse(args);
      case 'meta': return await cmdMeta(args);
      case 'sql': return await cmdSql(args);
      case 'graph': return await cmdGraph(args);
      case 'extract': return await cmdExtract(args);
      case 'ask': return await cmdAsk(args);
      case 'self': return await cmdSelf(args);
      case 'policy': return await cmdPolicy(args);
      case 'review': return await cmdReview(args);
      case 'health': return await cmdHealth(args);
      case 'export': return await cmdExport(args);
      case 'backup': return await cmdBackup(args);
      case 'web':
      case 'serve': return await cmdWeb(args);
      case 'path': return cmdPath(args);
      default:
        fail(`未知命令：${cmd}`);
        await cmdHelp();
        process.exitCode = 2;
    }
  } catch (e) {
    if (e.code === 'NO_VAULT') {
      fail(color.red('✗ ') + e.message);
      process.exitCode = 2;
      return;
    }
    fail(color.red('✗ 执行失败：') + (e.stack || e.message));
    process.exitCode = 1;
  }
}

/* ------------------------------------------------------------------ help */

async function cmdHelp(cmd) {
  if (cmd && HELP_SPECIFIC[cmd]) {
    log(HELP_SPECIFIC[cmd]);
    return;
  }
  log(`${color.bold(`kg ${VERSION}`)} — GraphRAG 个人知识库管理工具（离线优先，零第三方依赖）

${color.bold('数据保命命令（全部离线可用）')}
  kg init [路径]                 创建 vault（目录 + catalog.db + manifest + 格式说明）
  kg add <文件|目录...>          入库：登记→解析→分块→全文索引
  kg verify [--quick]            校验全部 sha256 与引用完整性
  kg backup [--out 目录]         生成一致性归档（VACUUM INTO + tar，排除 index/）
  kg export --format md|jsonl    退出用：把数据导出成通用格式
  kg doctor                      环境体检：Node/SQLite/模型/索引一致性

${color.bold('日常使用')}
  kg ls [--domain work] [--q 关键词]      列出资料
  kg show <docId>                        看一份资料的详情（分块/实体/关系）
  kg cat <docId> [--chunk N]             看解析后的完整 Markdown / 单个分块
  kg search "<查询>" [--domain] [--limit] 全文检索（中文二元组 + BM25）
  kg entity "<名称>"                      实体卡片（关系 + 证据 + 提及）
  kg neighbors <entityId> [--hops 2]      图邻域探索
  kg stats                               规模统计
  kg rm <docId...>                       删除（级联清理证据与边）
  kg reparse <docId...>                  重新解析 + 重新分块
  kg meta <docId> [--domain] [--sensitivity]  修改元数据（降级需 --reason）

${color.bold('图谱与模型')}
  kg graph stats|sync|rebuild            图谱统计 / JSONL 对齐 / 从 JSONL 重建
  kg graph reset --yes                   清空图谱产物（换解析器或 prompt 后用）
  kg extract [--doc xxx] [--limit N]      LLM 抽取实体与关系（受 policy 管控）
  kg ask "<问题>" [--retrieve-only]       检索 + 引用式回答
  kg policy grants|egress|check          授权 / 外发审计 / 策略自检

${color.bold('其它')}
  kg web [--port 7788]                   启动 Web 管理界面（会自动打开浏览器）
  kg self log|stats                      决策日志（数字分身语料层）
  kg health                              图谱体检报告
  kg review [--approve|--reject]         审核队列
  kg sql "<SELECT ...>"                   只读查询 catalog.db
  kg path                                显示当前 vault 位置

${color.dim('全局：--vault/-V <路径>  --json  --help/-h')}`);
}

const HELP_SPECIFIC = {
  add: `kg add <文件|目录...> [选项]

  --domain <work|learn|life|home|health|finance>  指定域（不指定则按路径/关键词/默认值推断）
  --sensitivity <L0|L1|L2|L3>                     指定等级（不指定则推断，默认保守 personal）
  --tags <a,b>                                    标签
  --title <标题>                                   覆盖标题
  --force                                         同内容重新入库
  --extract                                       入库后立即抽取（需模型可用）
  --dry-run                                       只显示将要做什么，不落盘`,
  search: `kg search "<查询>" [选项]

  --limit/-n <N>        返回条数（默认 10）
  --domain <域>         限定域（可多次）
  --max-sens <L0..L3>   敏感度上限
  --doc <docId>         只在某文档内检索
  --json                输出 JSON`,
};

/* ----------------------------------------------------------------- init */

async function cmdInit(args) {
  const settings = loadSettings();
  const target = args._[1] || args.vault || settings.vault?.defaultPath || path.join(REPO_ROOT, 'vault');
  const r = await initVault(target, { force: !!args.force });
  if (!r.ok && r.alreadyExists) {
    log(color.yellow(`⚠ vault 已存在：${r.vaultDir}`));
    log(color.dim('  用 --force 可重建配置骨架（不会删除已有数据）'));
    return;
  }
  log(`${color.green('✓')} vault 已创建：${color.bold(r.vaultDir)}`);
  const p = vaultPaths(r.vaultDir);
  log(`  ${color.dim('catalog.db')}      SQLite 台账（文档/分块/实体/边/证据/审核/外发审计）`);
  log(`  ${color.dim('raw/<ab>/<sha>')}  原始文件，内容寻址，永不修改`);
  log(`  ${color.dim('docs/')}           解析后的 Markdown（人可读、可 grep）`);
  log(`  ${color.dim('graph/*.jsonl')}   实体与关系的文本真相`);
  log(`  ${color.dim('self/')}           数字分身语料层（含三份模板）`);
  log(`  ${color.dim('index/')}          可整目录删除的物化索引`);
  log('');
  log(`下一步：`);
  log(`  ${color.cyan('kg add <你的文件或目录>')}   入库第一批资料`);
  log(`  ${color.cyan('kg web')}                    打开 Web 管理界面`);
}

/* ------------------------------------------------------------------ add */

async function cmdAdd(args) {
  const targets = args._.slice(1);
  if (!targets.length) {
    fail('用法：kg add <文件|目录...> [--domain work] [--tags a,b]');
    process.exitCode = 2;
    return;
  }
  const v = openVault(args.vault);
  try {
    const results = [];
    for (const t of targets) {
      const abs = path.resolve(t);
      if (!fs.existsSync(abs)) {
        results.push({ file: t, ok: false, reason: '路径不存在' });
        continue;
      }
      const files = await collectFiles(abs);
      for (const f of files) {
        const rel = path.relative(v.dir, f);
        if (!rel.startsWith('..')) continue; // 不把 vault 自己的文件再收进来
        const r = await ingestFile(v, f, {
          domain: args.domain,
          sensitivity: args.sensitivity,
          tags: args.tags ? String(args.tags).split(',').map((s) => s.trim()).filter(Boolean) : undefined,
          title: args.title,
          force: !!args.force,
          relPathHint: path.relative(process.cwd(), f).replace(/\\/g, '/'),
        });
        results.push({ file: f, ...r });
      }
    }
    printIngestResults(results);
    if (args.extract) {
      log('');
      log(color.dim('→ 开始抽取（kg extract）'));
      await cmdExtract({ ...args, _: ['extract'] });
    }
  } finally {
    v.close();
  }
}

function printIngestResults(results) {
  const rows = results.map((r) => ({
    结果: r.ok ? (r.skipped ? '跳过' : '入库') : '失败',
    文件: truncate(path.basename(r.file || ''), 40),
    文档ID: r.docId || '-',
    域: r.domain || '-',
    等级: r.sensitivity || '-',
    分块: r.chunks ?? '-',
    说明: truncate(r.reason || (r.warnings?.length ? r.warnings.join('; ') : r.needsOcr ? '需要 OCR' : ''), 46),
  }));
  log(table(rows));
  const sum = results.reduce(
    (a, r) => {
      a.total++;
      if (r.skipped) a.skipped++;
      else if (r.ok) a.added++;
      else a.failed++;
      a.chunks += r.chunks || 0;
      return a;
    },
    { total: 0, added: 0, skipped: 0, failed: 0, chunks: 0 },
  );
  log('');
  log(
    `${color.green('✓')} 共 ${sum.total} 个：入库 ${sum.added}，跳过 ${sum.skipped}，失败 ${sum.failed}，新增分块 ${sum.chunks}`,
  );
  for (const r of results) {
    if (r.ok && r.reasons?.length && !r.skipped) {
      log(color.dim(`  · ${truncate(path.basename(r.file), 40)} → ${r.domain}/${r.sensitivity}（${r.reasons.join('；')}）`));
    }
  }
}

/* ------------------------------------------------------------------- ls */

async function cmdLs(args) {
  const v = openVault(args.vault);
  try {
    const r = listDocs(v, {
      limit: args.limit || 30,
      domains: args.domain ? String(args.domain).split(',') : undefined,
      status: args.status,
      sensitivity: args.sensitivity,
      q: args.q || args._[1],
    });
    if (args.json) return log(JSON.stringify(r, null, 2));
    if (!r.items.length) return log(color.dim('（没有资料，用 kg add 入库）'));
    log(
      table(
        r.items.map((d) => ({
          ID: d.doc_id,
          标题: truncate(d.title, 30),
          域: d.domain,
          等级: d.sensitivity,
          状态: d.status,
          分块: d.chunks,
          字符: d.char_count || 0,
          日期: d.observed_at || '',
        })),
      ),
    );
    log(color.dim(`\n共 ${r.total} 份（显示 ${r.items.length}）· vault：${v.dir}`));
  } finally {
    v.close();
  }
}

/* ----------------------------------------------------------------- show */

async function cmdShow(args) {
  const docId = args._[1];
  if (!docId) return fail('用法：kg show <docId>');
  const v = openVault(args.vault);
  try {
    const d = docDetail(v, docId);
    if (!d) return fail(`找不到文档：${docId}`);
    if (args.json) return log(JSON.stringify(d, null, 2));
    const doc = d.doc;
    log(`${color.bold(doc.title)}`);
    log(`${color.dim('doc_id')}     ${doc.doc_id}`);
    log(`${color.dim('域/等级')}     ${doc.domain} / ${doc.sensitivity}`);
    log(`${color.dim('状态')}        ${doc.status}    ${color.dim('类型')} ${doc.source_type}  ${color.dim('大小')} ${humanBytes(doc.bytes)}`);
    log(`${color.dim('文档日期')}    ${doc.observed_at || '-'}   ${color.dim('入库')} ${doc.created_at}`);
    log(`${color.dim('原始文件')}    ${doc.uri}`);
    if (doc.parsed_uri) log(`${color.dim('解析文本')}    ${doc.parsed_uri}`);
    if (doc.error) log(`${color.yellow('注意')}        ${doc.error}`);
    log(`${color.dim('分块')}        ${d.chunks.length} 个（显示前 ${Math.min(d.chunks.length, 50)}）`);
    log('');
    log(color.bold('分块（章节 / 字数 / 前 60 字）'));
    log(
      table(
        d.chunks.slice(0, 50).map((c) => ({
          seq: c.seq,
          章节: truncate(c.section_path || '正文', 34),
          字数: c.char_end - c.char_start,
          预览: truncate(String(c.preview || '').replace(/\s+/g, ' '), 56),
        })),
      ),
    );
    if (d.entities.length) {
      log('');
      log(color.bold(`实体（${d.entities.length}）`));
      log(table(d.entities.slice(0, 30).map((e) => ({ 类型: e.type, 名称: e.name, 置信: (e.confidence ?? 0).toFixed?.(2) ?? e.confidence }))));
    }
    if (d.edges.length) {
      log('');
      log(color.bold(`关系（${d.edges.length}）`));
      log(
        table(
          d.edges.slice(0, 30).map((e) => ({
            关系: e.type,
            头: e.src_id,
            尾: e.dst_id,
            权重: e.weight,
            证据: truncate(e.quote || '', 30),
          })),
        ),
      );
    }
  } finally {
    v.close();
  }
}

async function cmdCat(args) {
  const docId = args._[1];
  if (!docId) return fail('用法：kg cat <docId> [--chunk N]');
  const v = openVault(args.vault);
  try {
    const doc = v.db.prepare('SELECT * FROM doc WHERE doc_id=?').get(docId);
    if (!doc) return fail(`找不到文档：${docId}`);
    if (args.chunk != null) {
      const c = v.db.prepare('SELECT * FROM chunk WHERE doc_id=? AND seq=?').get(docId, Number(args.chunk));
      if (!c) return fail(`没有第 ${args.chunk} 个分块`);
      log(color.dim(`# chunk ${c.seq} · ${c.section_path} · chars ${c.char_start}-${c.char_end}`));
      log(c.text);
      return;
    }
    if (!doc.parsed_uri) return fail('该文档没有解析文本（可能需要 OCR 或格式不支持）');
    const md = await fsp.readFile(path.join(v.dir, doc.parsed_uri), 'utf8');
    log(md);
  } finally {
    v.close();
  }
}

/* --------------------------------------------------------------- search */

async function cmdSearch(args) {
  const query = args._.slice(1).join(' ').trim();
  if (!query) return fail('用法：kg search "<查询>"');
  const v = openVault(args.vault);
  try {
    const r = searchChunks(v, {
      query,
      limit: args.limit || 10,
      domains: args.domain ? String(args.domain).split(',') : undefined,
      maxSensitivity: args['max-sens'],
      docId: args.doc,
    });
    if (args.json) return log(JSON.stringify(r, null, 2));
    if (r.error) log(color.yellow(`⚠ ${r.error}`));
    if (!r.items.length) return log(color.dim('（无结果）试试更短的关键词，或先 kg add 入库'));
    r.items.forEach((it, i) => {
      log(`${color.cyan(`[${i + 1}]`)} ${color.bold(it.title)} ${color.dim(`· ${it.section_path || '正文'} · ${it.chunk_id} · ${it.domain}/${it.sensitivity} · ${it.route}`)}`);
      for (const s of it.snippets.slice(0, 2)) log('    ' + s.text.replace(/\n/g, ' '));
      log(color.dim(`    来源：${it.parsed_uri || it.uri}`));
      log('');
    });
  } finally {
    v.close();
  }
}

/* --------------------------------------------------------------- entity */

async function cmdEntity(args) {
  const name = args._.slice(1).join(' ');
  const v = openVault(args.vault);
  try {
    if (!name) {
      const list = searchEntities(v, { limit: args.limit || 30, domains: args.domain ? [String(args.domain)] : undefined });
      if (args.json) return log(JSON.stringify(list, null, 2));
      if (!list.length) return log(color.dim('（图谱还是空的：kg extract 抽取，或在 Web 界面手工添加）'));
      log(table(list.map((e) => ({ 类型: e.type, 名称: e.name, 度: e.degree, 域: e.domain || '-', ID: e.entity_id }))));
      return;
    }
    const card = entityCard(v, { name, entityId: args.id });
    if (!card) return fail(`找不到实体：${name}`);
    if (args.json) return log(JSON.stringify(card, null, 2));
    const e = card.entity;
    log(`${color.bold(e.name)}  ${color.dim(e.entity_id)}  ${color.dim(`[${e.type}]`)}`);
    if (e.description) log(`${e.description}`);
    log(`${color.dim('域/等级')} ${e.domain}/${e.sensitivity}  ${color.dim('置信')} ${e.confidence ?? '-'}  ${color.dim('别名')} ${e.aliases_json || '-'}`);
    log('');
    log(color.bold(`出边（${card.outgoing.length}）`));
    for (const x of card.outgoing) {
      log(`  ${e.name} —[${x.type}]→ ${x.dst_name}  ${color.dim(`weight=${x.weight} ${truncate(x.description || '', 40)}`)}`);
    }
    log(color.bold(`\n入边（${card.incoming.length}）`));
    for (const x of card.incoming) {
      log(`  ${x.src_name} —[${x.type}]→ ${e.name}  ${color.dim(`weight=${x.weight}`)}`);
    }
    if (card.mentions.length) {
      log(color.bold(`\n提及（${card.mentions.length}）`));
      for (const m of card.mentions.slice(0, 10)) log(`  ${truncate(m.surface || '', 14)} ← ${m.title} (${m.doc_id})`);
    }
  } finally {
    v.close();
  }
}

async function cmdNeighbors(args) {
  const id = args._[1];
  if (!id) return fail('用法：kg neighbors <entityId> [--hops 2]');
  const v = openVault(args.vault);
  try {
    const r = neighbors(v, { entityId: id, hops: Number(args.hops || 1) });
    if (args.json) return log(JSON.stringify(r, null, 2));
    if (!r.nodes.length) return fail(`找不到实体或没有邻居：${id}`);
    log(color.bold(`${r.nodes.length} 个节点 / ${r.edges.length} 条边`));
    for (const e of r.edges) {
      log(`  ${e.src_id} —[${e.type}]→ ${e.dst_id}  ${color.dim(`w=${e.weight} ${truncate(e.description || '', 30)}`)}`);
      for (const ev of e.evidence) log(color.dim(`      证据：${truncate(ev.quote, 60)}`));
    }
  } finally {
    v.close();
  }
}

/* ---------------------------------------------------------------- stats */

async function cmdStats(args) {
  const v = openVault(args.vault);
  try {
    const s = globalStats(v);
    if (args.json) return log(JSON.stringify(s, null, 2));
    log(color.bold('知识库规模'));
    log(`  资料 ${s.counts.docs} 份（回收站 ${s.counts.trashed}）· 分块 ${s.counts.chunks} · 字符 ${s.counts.chars}`);
    log(`  实体 ${s.counts.entities} · 关系 ${s.counts.edges} · 证据 ${s.counts.evidences} · 提及 ${s.counts.mentions}`);
    log(`  待审 ${s.counts.reviews} · 外发记录 ${s.counts.egress} · 决策日志 ${s.counts.selfLogs}`);
    const show = (title, rows, k1, k2) => {
      if (!rows.length) return;
      log(`\n${color.bold(title)}`);
      log('  ' + rows.map((r) => `${r[k1]}:${r.c}`).join('  '));
    };
    show('按域', s.byDomain, 'domain');
    show('按等级', s.bySens, 'sensitivity');
    show('按状态', s.byStatus, 'status');
    show('按格式', s.byType, 'source_type');
    show('实体类型', s.entByType, 'type');
    show('关系类型', s.edgeByType, 'type');
    if (s.recent.length) {
      log(`\n${color.bold('最近入库')}`);
      for (const d of s.recent) log(`  ${d.created_at.slice(0, 16)}  ${truncate(d.title, 40)}  ${color.dim(`${d.domain}/${d.sensitivity} ${d.status}`)}`);
    }
  } finally {
    v.close();
  }
}

/* --------------------------------------------------------------- verify */

async function cmdVerify(args) {
  const v = openVault(args.vault);
  try {
    const r = await verifyVault(v, { deep: !args.quick });
    if (args.json) return log(JSON.stringify(r, null, 2));
    const s = r.stats;
    log(`${color.bold('kg verify')}  ${r.ok ? color.green('通过') : color.red('有问题')}`);
    log(`  文件 ${s.files} 个 / ${humanBytes(s.bytes)}，已校验哈希 ${s.checked} 个`);
    log(`  缺失 ${s.missing} · 哈希失配 ${s.mismatched} · 孤儿分块 ${s.orphanChunks} · 悬空边 ${s.danglingEdges} · 无边证据 ${s.edgesWithoutEvidence}`);
    if (r.problems.length) {
      log('');
      for (const p of r.problems.slice(0, 40)) {
        const c = p.level === 'error' ? color.red : p.level === 'warn' ? color.yellow : color.dim;
        log(`  ${c(`[${p.level}]`)} ${p.kind}：${p.detail}`);
      }
      if (r.problems.length > 40) log(color.dim(`  …共 ${r.problems.length} 条`));
    } else {
      log(color.green('  ✓ 全部通过'));
    }
    if (!r.ok) process.exitCode = 1;
  } finally {
    v.close();
  }
}

/* --------------------------------------------------------------- doctor */

async function cmdDoctor(args) {
  const models = loadModels();
  const ontology = loadOntology();
  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, ok, detail });

  add('Node 版本', Number(process.versions.node.split('.')[0]) >= 22, process.versions.node);
  const vaultDir = findVaultPath(args.vault);
  add('vault 定位', !!vaultDir, vaultDir || '未找到（先 kg init）');

  let sqliteVersion = '?';
  let counts = {};
  if (vaultDir) {
    const v = openVault(vaultDir, { readonly: true });
    try {
      sqliteVersion = v.db.prepare('select sqlite_version() v').get().v;
      counts = tableCounts(v.db);
      const uv = v.db.prepare('PRAGMA user_version').get();
      add('schema 版本', Number(uv.user_version) === 1, `user_version=${uv.user_version}`);
    } finally {
      v.close();
    }
  }
  add('SQLite FTS5', true, sqliteVersion);

  for (const [name, p] of Object.entries(models.providers || {})) {
    if (name === 'mock') continue;
    if (name === 'ollama') continue;
    const { key, source } = apiKeyFor(name);
    add(`模型密钥 ${name}`, !!key, key ? `已配置（${source}）` : `未配置：设置环境变量 ${p.api_key_env} 或在 Web「设置」里填写`);
  }
  add('本体', Object.keys(ontology.entity_types).length > 0, `v${ontology.version} · ${Object.keys(ontology.entity_types).length} 实体类型 / ${Object.keys(ontology.relation_types).length} 关系类型`);

  if (!args.json) {
    for (const c of checks) {
      log(`${c.ok ? color.green('✓') : color.yellow('⚠')} ${c.name.padEnd(20)} ${color.dim(c.detail)}`);
    }
    if (vaultDir) {
      log('');
      log(color.dim(`台账：${JSON.stringify(counts)}`));
    }
  } else {
    log(JSON.stringify({ checks, counts }, null, 2));
  }
}

/* ------------------------------------------------------------- rm / meta */

async function cmdRm(args) {
  const ids = args._.slice(1);
  if (!ids.length) return fail('用法：kg rm <docId...>');
  const v = openVault(args.vault);
  try {
    for (const id of ids) {
      const r = await purgeDoc(v, id);
      if (r.ok) log(`${color.green('✓')} 已删除 ${id}（清理 ${r.removedChunks} 个分块、影响 ${r.edges} 条边）`);
      else log(`${color.yellow('⚠')} ${r.reason}`);
    }
  } finally {
    v.close();
  }
}

async function cmdReparse(args) {
  const ids = args._.slice(1);
  if (!ids.length) return fail('用法：kg reparse <docId...>');
  const v = openVault(args.vault);
  try {
    for (const id of ids) {
      const r = await reparseDoc(v, id);
      log(`${r.ok ? color.green('✓') : color.yellow('⚠')} ${id} → ${r.chunks ?? 0} 个分块 ${r.reason ? `(${r.reason})` : ''}`);
    }
  } finally {
    v.close();
  }
}

async function cmdMeta(args) {
  const id = args._[1];
  if (!id) return fail('用法：kg meta <docId> [--domain x] [--sensitivity L1] [--title 新标题] [--tags a,b]');
  const v = openVault(args.vault);
  try {
    const patch = {};
    if (args.domain) patch.domain = args.domain;
    if (args.sensitivity) patch.sensitivity = String(args.sensitivity).toUpperCase();
    if (args.title) patch.title = args.title;
    if (args.tags) patch.tags = String(args.tags).split(',').map((s) => s.trim()).filter(Boolean);
    if (args['observed-at']) patch.observed_at = args['observed-at'];
    const { changeSensitivity } = await import('../src/lib/policy.mjs');
    if (patch.sensitivity) {
      // 降级是敏感操作（方案 §16.6④）
      const r = changeSensitivity(v, { docId: id, to: patch.sensitivity, reason: args.reason, actor: 'cli' });
      if (!r.ok) return fail(r.reason);
      delete patch.sensitivity;
    }
    const r = updateDocMeta(v, id, patch);
    log(`${color.green('✓')} 已更新 ${id}（${r.changed} 个字段）`);
  } finally {
    v.close();
  }
}

/* ------------------------------------------------------------------- sql */

async function cmdSql(args) {
  const sql = args._.slice(1).join(' ').trim();
  if (!sql) return fail('用法：kg sql "SELECT * FROM doc LIMIT 5"');
  if (!/^\s*(select|pragma|with|explain)\b/i.test(sql)) {
    return fail('只允许只读查询（SELECT / PRAGMA / WITH / EXPLAIN）');
  }
  const v = openVault(args.vault, { readonly: true });
  try {
    const rows = v.db.prepare(sql).all();
    if (args.json) return log(JSON.stringify(rows, null, 2));
    if (!rows.length) return log('（0 行）');
    log(table(rows));
    log(color.dim(`\n${rows.length} 行`));
  } finally {
    v.close();
  }
}

/* ----------------------------------------------------------- placeholders */

async function cmdGraph(args) {
  const sub = args._[1] || 'stats';
  const mod = await import('../src/lib/graph.mjs');
  const v = openVault(args.vault);
  try {
    if (sub === 'sync') {
      const r = await mod.syncJsonl(v);
      log(`${color.green('✓')} 已同步：entities.jsonl ${r.entities} 行，edges.jsonl ${r.edges} 行，entities/*.md ${r.cards} 个`);
    } else if (sub === 'rebuild') {
      const r = await mod.rebuildFromJsonl(v);
      log(`${color.green('✓')} 已从 JSONL 重建：实体 ${r.entities}，边 ${r.edges}`);
    } else if (sub === 'reset') {
      const s = mod.graphStats(v);
      if (!s.entities && !s.edges) {
        log('图谱已经是空的');
      } else if (!args.yes) {
        log(color.yellow('将要清空图谱产物（文档与原文不动）：'));
        log(`  实体 ${s.entities} · 边 ${s.edges} · 证据 ${s.evidence}`);
        log(color.dim('  加 --yes 确认。清空后可用 kg extract 重新抽取（或 kg graph rebuild 从 JSONL 恢复）。'));
        process.exitCode = 1;
      } else {
        const r = mod.resetGraph(v, { documents: true });
        await mod.syncJsonl(v);
        log(`${color.green('✓')} 已清空：实体 ${r.before.entities} → ${r.after.entities}，边 ${r.before.edges} → ${r.after.edges}`);
        log(color.dim('  文档状态已回退为 chunked，可以重新抽取。'));
      }
    } else if (sub === 'stats') {
      const s = mod.graphStats(v);
      log(color.bold('图谱统计'));
      log(`  实体 ${s.entities}（合并链 ${s.merged}）· 边 ${s.edges} · 证据 ${s.evidence}`);
      log(`  孤儿实体 ${s.orphans}（${(s.orphanRate * 100).toFixed(1)}%）· RELATED_TO 占比 ${(s.relatedRatio * 100).toFixed(1)}%`);
      log(`  无边证据 ${s.edgesWithoutEvidence} · 单证据边 ${s.singleEvidence}`);
      for (const row of s.byType) log(`  ${row.type.padEnd(16)} ${row.c}`);
    } else {
      fail(`未知子命令：graph ${sub}（可用：stats / sync / rebuild / reset）`);
    }
  } finally {
    v.close();
  }
}

async function cmdExtract(args) {
  const mod = await import('../src/lib/extract.mjs');
  const v = openVault(args.vault);
  try {
    const r = await mod.runExtraction(v, {
      docIds: args.doc ? [].concat(args.doc) : args._.slice(1),
      limit: Number(args.limit || 0),
      provider: args.provider,
      dryRun: !!args['dry-run'],
      onlyMissing: !args.all,
    });
    mod.printExtractResult(r);
  } finally {
    v.close();
  }
}

async function cmdAsk(args) {
  const question = args._.slice(1).join(' ').trim();
  if (!question) return fail('用法：kg ask "<问题>" [--domain work] [--retrieve-only]');
  const v = openVault(args.vault);
  try {
    const askMod = await import('../src/lib/ask.mjs');
    await askMod.ask(v, {
      question,
      domains: args.domain ? String(args.domain).split(',') : undefined,
      limit: Number(args.limit || 0),
      retrieveOnly: !!args['retrieve-only'],
      json: !!args.json,
    });
  } finally {
    v.close();
  }
}

async function cmdSelf(args) {
  const mod = await import('../src/lib/self.mjs');
  const v = openVault(args.vault);
  try {
    const sub = args._[1] || 'stats';
    if (sub === 'log') {
      const r = await mod.logDecision(v, args);
      if (r.ok) log(`${color.green('✓')} 决策日志已保存：${r.path}`);
    } else if (sub === 'stats') {
      mod.printSelfStats(v);
    } else if (sub === 'review') {
      mod.printDueReviews(v);
    } else {
      fail(`未知子命令：self ${sub}（可用：log / stats / review）`);
    }
  } finally {
    v.close();
  }
}

async function cmdPolicy(args) {
  const mod = await import('../src/lib/policy.mjs');
  const v = openVault(args.vault);
  try {
    const sub = args._[1] || 'check';
    if (sub === 'grants') mod.printGrants(v);
    else if (sub === 'egress') mod.printEgress(v, { since: args.since, sensitivity: args.sensitivity });
    else if (sub === 'check') mod.printPolicyCheck(v);
    else if (sub === 'grant') mod.doGrant(v, args);
    else if (sub === 'revoke') mod.doRevoke(v, args);
    else fail(`未知子命令：policy ${sub}`);
  } finally {
    v.close();
  }
}

async function cmdReview(args) {
  const mod = await import('../src/lib/review.mjs');
  const v = openVault(args.vault);
  try {
    if (args.approve || args.reject) {
      const ids = args._.slice(1);
      for (const id of ids) {
        const r = mod.decide(v, { itemId: id, approve: !!args.approve, note: args.note });
        log(`${r.ok ? color.green('✓') : color.yellow('⚠')} ${id} ${r.ok ? (args.approve ? '已通过' : '已拒绝') : r.reason}`);
      }
    } else {
      mod.printQueue(v, { kind: args.kind });
    }
  } finally {
    v.close();
  }
}

async function cmdHealth(args) {
  const mod = await import('../src/lib/health.mjs');
  const v = openVault(args.vault);
  try {
    const r = mod.healthReport(v);
    mod.printHealth(r, { json: !!args.json });
  } finally {
    v.close();
  }
}

async function cmdExport(args) {
  const mod = await import('../src/lib/backup.mjs');
  const v = openVault(args.vault);
  try {
    const r = await mod.exportVault(v, { format: args.format || 'markdown', out: args.out });
    log(`${color.green('✓')} 已导出到 ${r.out}（${r.files} 个文件，${humanBytes(r.bytes)}）`);
  } finally {
    v.close();
  }
}

async function cmdBackup(args) {
  const mod = await import('../src/lib/backup.mjs');
  const v = openVault(args.vault);
  try {
    const r = await mod.backupVault(v, { out: args.out });
    log(`${color.green('✓')} 备份完成：${r.file}`);
    log(`  ${humanBytes(r.bytes)}  ·  sha256 ${r.sha256}`);
    log(color.dim('  注意：备份已排除 index/（可重建）；请每季度做一次恢复演练'));
  } finally {
    v.close();
  }
}

async function cmdWeb(args) {
  const mod = await import('../src/web/server.mjs');

  // 双击启动的友好路径：第一次用还没有 vault 时，自动建一个再开界面
  let vaultPath = args.vault;
  if (!findVaultPath(vaultPath)) {
    vaultPath = loadSettings().vault?.defaultPath || path.join(REPO_ROOT, 'vault');
    if (!findVaultPath(vaultPath)) {
      log(color.yellow(`首次使用：正在创建知识库 ${vaultPath}`));
      await initVault(vaultPath);
      log(color.green('✓'), '知识库已创建，接着打开管理界面…');
      log('');
    }
  }

  // 开浏览器：默认在"有人在看屏幕"时打开（终端里敲、双击 .bat）；
  // 被管道/后台任务调用时不弹窗，避免打扰；--open 强制、--no-open 禁止。
  const shouldOpen = args['no-open'] || process.env.KG_NO_OPEN ? false : Boolean(args.open) || Boolean(process.stdout.isTTY);

  const r = await mod.startServer({
    vaultPath,
    port: Number(args.port || process.env.KG_PORT || 7788),
    host: args.host || '127.0.0.1',
    open: shouldOpen,
  });
  if (r?.alreadyRunning) {
    log(color.dim('（这里是新开的窗口，可以直接关掉；服务在那个已经在运行的窗口里）'));
  }
}

function cmdPath(args) {
  const dir = findVaultPath(args.vault);
  if (!dir) return fail('未找到 vault（kg init 创建）');
  log(dir);
}

main();