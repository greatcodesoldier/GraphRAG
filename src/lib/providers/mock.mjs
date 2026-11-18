/**
 * Mock 驱动：完全离线、不花钱、结果确定。
 *
 * 用途：
 *  1) 没有 API key / 断网时仍能跑通「抽取 → 校验 → 入库 → 检索 → 回答」全链路
 *  2) 单元测试与回归测试的固定基线
 *
 * 注意：它产出的实体/关系来自简单启发式，**不是真实 LLM 质量**，
 * 界面上要明确标注，避免用户误以为是模型能力。
 */

/**
 * 实体提示只用 common 本体里的类型（Person/Concept/Document/Organization/Place/Event/Metric/Asset），
 * 这样任何域的校验都能通过；域的专有类型（System/Project/…）留给真实模型。
 */
const ENTITY_HINT = [
  { type: 'Person', re: /([A-Z][a-z]{2,15}|[\u4e00-\u9fff]{1,2}(?:总|经理|工程师|医生|老师|院长))/g },
  { type: 'Concept', re: /([\u4e00-\u9fff]{2,8}(?:模型|风险|机制|原则|规范|策略|算法|指标|架构|图谱|队列|缓存))/g },
  { type: 'Document', re: /(《[^》]{2,30}》|[\u4e00-\u9fff]{2,10}(?:设计方案|规范|手册|方案书|报告|白皮书))/g },
  { type: 'Organization', re: /([\u4e00-\u9fff]{2,10}(?:部|团队|公司|集团|委员会|小组))/g },
  { type: 'Place', re: /([\u4e00-\u9fff]{2,8}(?:市|省|区|路|大厦))/g },
];

export function createMockProvider(name = 'mock', cfg = {}) {
  return {
    name,
    kind: 'mock',
    baseUrl: 'mock://local',

    async chat({ messages, model, temperature = 0, json = false, maxTokens = 4096 }) {
      const system = messages.find((m) => m.role === 'system')?.content || '';
      const user = messages.filter((m) => m.role === 'user').map((m) => m.content).join('\n');
      const isExtract = /抽取|extraction|entities/i.test(system + user);
      if (isExtract) {
        const payload = mockExtraction(user);
        return {
          text: JSON.stringify(payload),
          usage: { in: Math.ceil(user.length / 3), out: Math.ceil(JSON.stringify(payload).length / 3) },
        };
      }
      const text = `【mock 模型输出】\n这是离线占位回答，用于验证链路是否通畅。\n问题片段：${user.slice(0, 200)}`;
      return { text, usage: { in: Math.ceil(user.length / 3), out: Math.ceil(text.length / 3) } };
    },

    async embed({ texts, model }) {
      const dim = Number(cfg.embedding_dim || 256);
      const vectors = texts.map((t) => hashEmbed(t, dim));
      return { vectors, dim, usage: { in: texts.reduce((a, t) => a + Math.ceil(t.length / 3), 0) } };
    },

    async ping() {
      return { ok: true, error: null };
    },
  };
}

function mockExtraction(text) {
  // 只保留"待抽取片段"部分
  const body = text.includes('【待抽取片段】') ? text.split('【待抽取片段】').pop() : text;
  const sample = body.slice(0, 3000);
  const entities = [];
  const seen = new Set();
  for (const { type, re } of ENTITY_HINT) {
    re.lastIndex = 0;
    for (const m of sample.matchAll(re)) {
      const name = m[0].replace(/^《|》$/g, '').trim();
      if (name.length < 2 || name.length > 24) continue;
      const key = `${type}:${name}`;
      if (seen.has(key) || entities.length >= 8) continue;
      seen.add(key);
      const idx = m.index ?? 0;
      // quote 必须是原文的逐字切片：先锁定命中所在的那一行，再取行内窗口，
      // 绝不跨行（跨行会把换行折成空格，导致 quote 校验失败）。
      const lineStart = sample.lastIndexOf('\n', idx) + 1;
      const nl = sample.indexOf('\n', idx);
      const lineEnd = nl < 0 ? sample.length : nl;
      const start = Math.max(lineStart, idx - 10);
      const end = Math.min(lineEnd, idx + name.length + 10);
      const quote = sample.slice(start, end).trim();
      if (quote.length < 4 || !quote.includes(name)) continue;
      entities.push({
        name,
        type,
        description: `（mock 规则抽取，非真实模型质量）文中出现的${name}`,
        aliases: [],
        quote,
      });
    }
  }
  const relations = [];
  // 只产出"类型能对上本体约束"的精确关系；对不上的一律不产（避免 RELATED_TO 占比超限）
  const pickRelation = (a, b) => {
    const pair = `${a.type}->${b.type}`;
    if (pair === 'Person->Organization') return 'BELONGS_TO';
    if (pair === 'Concept->Document' || pair === 'Organization->Document') return 'DEFINED_IN';
    if (b.type === 'Document') return 'MENTIONED_IN';
    if (a.type === 'Person' && b.type === 'Place') return 'LOCATED_AT';
    return null;
  };
  for (let i = 1; i < entities.length && relations.length < 3; i++) {
    const type = pickRelation(entities[0], entities[i]);
    if (!type) continue;
    relations.push({
      src: entities[0].name,
      dst: entities[i].name,
      type,
      description: `${entities[0].name}与${entities[i].name}在文中同时出现（mock 规则）`,
      quote: entities[i].quote,
    });
  }
  return { entities, relations };
}

function hashEmbed(text, dim) {
  const v = new Float32Array(dim);
  const s = String(text);
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    v[(c * 31 + i * 7) % dim] += 1;
    v[(c * 17 + i * 13) % dim] += 0.5;
  }
  let norm = 0;
  for (let i = 0; i < dim; i++) norm += v[i] * v[i];
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < dim; i++) v[i] /= norm;
  return Array.from(v);
}