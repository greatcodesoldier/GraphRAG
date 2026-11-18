/**
 * 问答（方案 §7.1 检索链路 + §7.5⑤ 授权交互 + §7.6⑧ 单 vault 跨域体验）
 *
 * 流程：
 *  (0) 限定域 + 等级上限（每条召回都带过滤）
 *  (1) 多路召回：FTS5 分块 + 实体链接 + 图邻域
 *  (2) 上下文组装（结构化分区 + 编号引用）
 *  (3) context_ceiling = 所有入选证据的最高等级 → 决定走外部还是本地
 *  (4) 生成（唯一出口 egress.call）+ 引用
 */
import { loadSettings } from './config.mjs';
import { levelNum, maxLevel } from './classify.mjs';
import { call, NeedsAuthorization, LocalUnavailable } from './egress.mjs';
import { decisionFor } from './policy.mjs';
import { searchChunks } from './search.mjs';
import { color, log, nowIso, truncate } from './util.mjs';

export async function ask(v, o = {}) {
  const settings = loadSettings();
  const question = String(o.question || '').trim();
  const limit = Number(o.limit || 0) || settings.answer?.topChunks || 8;
  const hops = Number(o.hops ?? settings.answer?.graphHops ?? 1);
  const emit = o.silent ? () => {} : log;

  // (0) 域与等级上限
  const domains = o.domains?.length ? o.domains : null;
  const maxSensitivity = o.maxSensitivity || null;

  // (1) 多路召回（自然语言问题用 loose 模式：二元组 OR + bm25 排序，否则长句几乎必定 0 命中）
  const hits = searchChunks(v, { query: question, limit, domains, maxSensitivity, loose: true });
  const linked = linkEntities(v, question, { domains, limit: 8 });
  const graph = expandGraph(v, linked, { hops, limit: 40 });

  const evidence = hits.items;
  const ceiling = maxLevel(
    ...evidence.map((e) => e.sensitivity || 'L3'),
    ...linked.map((e) => e.sensitivity || 'L3'),
    ...graph.edges.map((e) => e.sensitivity || 'L3'),
  );

  if (o.json) {
    const payload = {
      question,
      ceiling,
      evidence: evidence.map((e) => ({
        chunk_id: e.chunk_id,
        doc_id: e.doc_id,
        title: e.title,
        section: e.section_path,
        domain: e.domain,
        sensitivity: e.sensitivity,
        text: e.text,
      })),
      entities: linked.map((e) => ({ id: e.entity_id, name: e.name, type: e.type })),
      relations: graph.edges.map((e) => ({ src: e.src_id, type: e.type, dst: e.dst_id, quote: e.evidence?.[0]?.quote || null })),
    };
    if (o.silent) return payload;
    return log(JSON.stringify(payload, null, 2));
  }

  // --retrieve-only：1 秒内出结果，不花一分钱、不发一个字节（方案 §7.6③ 手段 8）
  if (o.retrieveOnly) {
    if (!o.silent) printEvidence(evidence, graph, linked, ceiling);
    return { ceiling, evidence, entities: linked, relations: graph.edges };
  }

  if (!evidence.length && !graph.edges.length) {
    emit(color.yellow('资料中没有足够信息。') + color.dim('（检索无结果：先 kg add 入库，或换个关键词）'));
    return { ceiling, evidence, noEvidence: true };
  }

  const decision = decisionFor({
    cfg: v.cfg,
    payloads: evidence.map((e) => ({ docId: e.doc_id, chunkId: e.chunk_id, sensitivity: e.sensitivity, uri: e.uri })),
    queryText: question,
  });

  const messages = buildMessages({ question, evidence, graph, linked, settings });

  try {
    const resp = await call(v, {
      purpose: 'generate',
      provider: o.provider,
      temperature: o.temperature ?? settings.answer?.temperature ?? 0.2,
      payloads: evidence.map((e) => ({
        docId: e.doc_id,
        chunkId: e.chunk_id,
        sensitivity: e.sensitivity,
        uri: e.uri,
        text: e.text,
      })),
      queryText: question,
      messages,
    });
    if (!resp.ok) {
      emit(color.red('✗ ') + resp.error);
      if (!o.silent) printEvidence(evidence, graph, linked, ceiling);
      return { ceiling, evidence, error: resp.error };
    }
    emit(color.bold('回答') + color.dim(`（${resp.provider}/${resp.model} · 路由 ${resp.route} · 最高等级 ${ceiling}）`));
    emit('');
    emit(resp.text);
    emit('');
    emit(color.dim('—— 引用 ——'));
    for (const [i, e] of evidence.entries()) {
      emit(color.dim(`[A${i + 1}] ${e.title} · ${e.section_path || '正文'} · ${e.chunk_id} · ${e.parsed_uri || e.uri}`));
    }
    for (const [i, g] of graph.edges.entries()) {
      emit(color.dim(`[G${i + 1}] ${g.src_id} —[${g.type}]→ ${g.dst_id}`));
    }
    return {
      ceiling,
      evidence,
      answer: resp.text,
      route: resp.route,
      provider: resp.provider,
      model: resp.model,
      usage: resp.usage,
      entities: linked,
      relations: graph.edges,
      decision,
    };
  } catch (e) {
    if (e instanceof NeedsAuthorization) {
      if (!o.silent) printAuthGuidance(v, question, evidence, e);
      return { ceiling, evidence, entities: linked, relations: graph.edges, error: 'NEEDS_AUTHORIZATION', missingDocs: e.missingDocs };
    }
    if (e instanceof LocalUnavailable) {
      if (!o.silent) printLocalGuidance(v, evidence, e);
      return { ceiling, evidence, entities: linked, relations: graph.edges, error: 'LOCAL_UNAVAILABLE', detail: e.message };
    }
    emit(color.red('✗ 生成失败：') + e.message);
    if (!o.silent) printEvidence(evidence, graph, linked, ceiling);
    return { ceiling, evidence, error: e.message };
  }
}

/* ------------------------------------------------------------ 上下文组装 */

function buildMessages({ question, evidence, graph, linked, settings }) {
  const blocks = [];
  evidence.forEach((e, i) => {
    blocks.push(
      `【资料 A${i + 1}】来源：《${e.title}》${e.section_path ? ` ${e.section_path}` : ''}  (chunk: ${e.chunk_id}, 域 ${e.domain}/${e.sensitivity})\n<原文>\n${truncate(e.text, 1800)}\n</原文>`,
    );
  });
  if (graph.edges.length) {
    const lines = graph.edges
      .map((x, i) => `- [G${i + 1}] ${nameOf(graph, x.src_id)} —[${x.type}]→ ${nameOf(graph, x.dst_id)}${x.description ? `：${x.description}` : ''}`)
      .join('\n');
    blocks.push(`【图谱关系（来自知识图谱，带证据）】\n${lines}`);
  }
  if (linked.length) {
    blocks.push(
      `【相关实体】\n${linked.map((e) => `- ${e.name}（${e.type}）${e.description ? `：${e.description}` : ''}`).join('\n')}`,
    );
  }
  const system = `你是基于个人知识库回答问题的助手。只能使用下面给出的资料，不要使用外部知识。
若资料不足以回答，明确说"资料中没有足够信息"，并说明缺什么。禁止编造。

要求：
1. 每个结论后标注引用编号，如 [A1]；图谱关系用 [G1]。
2. 多跳结论必须写出推理链：A --(关系)--> B --(关系)--> C。
3. 资料之间冲突时，列出冲突并指出各自的来源与时间。
4. 不要输出与问题无关的寒暄。`;
  const user = `${blocks.join('\n\n')}\n\n【问题】\n${question}\n\n【上下文预算】约 ${settings.answer?.maxContextChars || 14000} 字符`;
  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

function nameOf(graph, id) {
  return graph.nodes.find((n) => n.entity_id === id)?.name || id;
}

/* ------------------------------------------------------------- 实体链接 */

function linkEntities(v, question, { domains, limit = 8 } = {}) {
  const q = String(question || '');
  if (!q.trim()) return [];
  const rows = v.db
    .prepare(
      `SELECT * FROM entity WHERE merged_into IS NULL
       AND (instr(?, name) > 0 OR name = ? OR instr(?, COALESCE(aliases_json,'')) > 0)
       ORDER BY LENGTH(name) DESC LIMIT ?`,
    )
    .all(q, q, q, limit);
  const filtered = domains ? rows.filter((r) => !r.domain || domains.includes(r.domain)) : rows;
  return filtered;
}

function expandGraph(v, entities, { hops = 1, limit = 40 } = {}) {
  const nodes = new Map();
  const edges = [];
  for (const e of entities) {
    nodes.set(e.entity_id, e);
    let frontier = [e.entity_id];
    for (let h = 0; h < hops; h++) {
      const next = [];
      for (const id of frontier) {
        const rows = v.db
          .prepare('SELECT * FROM edge WHERE src_id=? OR dst_id=? ORDER BY weight DESC LIMIT 12')
          .all(id, id);
        for (const r of rows) {
          if (edges.some((x) => x.edge_id === r.edge_id)) continue;
          edges.push({ ...r, evidence: v.db.prepare('SELECT quote, chunk_id FROM edge_evidence WHERE edge_id=? LIMIT 1').all(r.edge_id) });
          for (const other of [r.src_id, r.dst_id]) {
            if (!nodes.has(other)) {
              const n = v.db.prepare('SELECT * FROM entity WHERE entity_id=?').get(other);
              if (n) {
                nodes.set(other, n);
                next.push(other);
              }
            }
          }
        }
      }
      frontier = next;
      if (edges.length > limit) break;
    }
  }
  return { nodes: [...nodes.values()], edges: edges.slice(0, limit) };
}

/* ----------------------------------------------------------------- 打印 */

function printEvidence(evidence, graph, linked, ceiling) {
  if (!evidence.length && !graph.edges.length) {
    log(color.dim('（没有找到相关证据）'));
    return;
  }
  log(color.bold(`证据片段（最高等级 ${ceiling}）`));
  evidence.forEach((e, i) => {
    log('');
    log(`${color.cyan(`[A${i + 1}]`)} ${color.bold(e.title)} ${color.dim(`· ${e.section_path || '正文'} · ${e.chunk_id} · ${e.domain}/${e.sensitivity}`)}`);
    log(truncate(e.text, 600));
    log(color.dim(`    来源：${e.parsed_uri || e.uri}`));
  });
  if (graph.edges.length) {
    log('');
    log(color.bold('图谱关系'));
    for (const [i, g] of graph.edges.slice(0, 10).entries()) {
      log(`  [G${i + 1}] ${nameOf(graph, g.src_id)} —[${g.type}]→ ${nameOf(graph, g.dst_id)} ${color.dim(`w=${g.weight}`)}`);
      if (g.evidence?.[0]?.quote) log(color.dim(`        证据：${truncate(g.evidence[0].quote, 70)}`));
    }
  }
  if (linked.length) {
    log('');
    log(color.dim(`相关实体：${linked.map((e) => e.name).join('、')}`));
  }
}

function printAuthGuidance(v, question, evidence, err) {
  const docs = [...new Set(evidence.map((e) => e.doc_id))];
  log(color.yellow('✗ 该请求涉及 L2/L3 数据，当前不允许外发。'));
  log('');
  log(color.bold('  可选操作：'));
  log(`    1) 启用本地模型后重试              → ${color.cyan('kg doctor')} / 安装 Ollama 并拉取 qwen3:8b`);
  log(`    2) 仅查看原文（不经过模型，零外发）  → ${color.cyan(`kg ask --retrieve-only "${truncate(question, 30)}"`)}`);
  log(`    3) 逐次授权外发（必须写原因）        → ${color.cyan(`kg policy grant --doc ${docs[0] || '<docId>'} --reason "…"`)}`);
  log('');
  log(color.dim('  注意：查询文本本身也属于该域数据，同样不能外发。'));
  log(color.dim(`  涉及文档：${docs.join(', ') || '(无)'}`));
  void err;
}

function printLocalGuidance(v, evidence, err) {
  log(color.yellow('✗ 本地模型未就绪：语义生成暂不可用（这是 fail-closed，不会降级到外部 API）。'));
  log('');
  log(color.dim('  已保留原文与关键词检索；向量检索与图谱问答需要本地模型。'));
  log(`  只检索不生成：${color.cyan('kg ask --retrieve-only "…"')}`);
  log(`  启用本地模型：安装 Ollama → ${color.cyan('ollama pull qwen3:8b')} → ${color.cyan('kg doctor')}`);
  if (evidence.length) {
    log('');
    printEvidence(evidence, { nodes: [], edges: [] }, [], evidence[0]?.sensitivity || 'L2');
  }
  void err;
  void v;
}

/* --------------------------------------------------- 可用状态（给 UI 用） */

export function askPreview(v, { question, domains, limit }) {
  const settings = loadSettings();
  const n = Number(limit || 0) || settings.answer?.topChunks || 8;
  const hits = searchChunks(v, { query: question, limit: n, domains });
  const ceiling = maxLevel(...hits.items.map((h) => h.sensitivity || 'L3'));
  return {
    ceiling,
    levelNum: levelNum(ceiling),
    count: hits.items.length,
    docs: [...new Set(hits.items.map((h) => h.doc_id))],
    generatedAt: nowIso(),
  };
}