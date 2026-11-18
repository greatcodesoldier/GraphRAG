/**
 * 定级（domain / sensitivity）
 *
 * 铁律（方案 §11.1⑱）：**默认值必须保守**——忘了定级就落到 personal(L2)，
 * 绝不能让一份体检报告因为"没填"而被当成 internal 发出去。
 * 定级来源优先级：显式参数 > 目录前缀规则 > 关键词规则 > 默认值。
 * 多条命中一律取**最高等级**（§4.3 设计点 2）。
 */

export const LEVELS = ['L0', 'L1', 'L2', 'L3'];
export const LEVEL_LABEL = { L0: 'public', L1: 'internal', L2: 'personal', L3: 'secret' };

export function levelNum(l) {
  const i = LEVELS.indexOf(String(l || '').toUpperCase());
  return i < 0 ? 3 : i; // 认不出来 = 当最敏感处理（fail-safe）
}

export function maxLevel(...ls) {
  let best = 'L0';
  for (const l of ls) if (levelNum(l) > levelNum(best)) best = String(l).toUpperCase();
  return ls.some((l) => l != null) ? best : 'L0';
}

export function minLevel(...ls) {
  let best = 'L3';
  for (const l of ls) if (levelNum(l) < levelNum(best)) best = String(l).toUpperCase();
  return best;
}

export function normalizeLevel(l) {
  if (!l) return null;
  const s = String(l).trim().toUpperCase();
  if (LEVELS.includes(s)) return s;
  const byLabel = Object.entries(LEVEL_LABEL).find(([, v]) => v === s.toLowerCase());
  if (byLabel) return byLabel[0];
  const n = Number(s);
  if (Number.isInteger(n) && n >= 0 && n <= 3) return `L${n}`;
  return null;
}

/** 仅凭 domain 推默认等级（vault 配置里的 domains 表） */
export function levelForDomain(cfg, domain) {
  const d = cfg.domains?.[domain];
  return normalizeLevel(d?.sensitivity) || normalizeLevel(cfg.defaults?.sensitivity) || 'L2';
}

export function routeForDomain(cfg, domain) {
  return cfg.domains?.[domain]?.route || cfg.defaults?.route || 'local_only';
}

function matchPrefixRule(relPath, rules) {
  const p = String(relPath || '').replace(/\\/g, '/');
  for (const r of rules || []) {
    const prefix = String(r.prefix || '').replace(/^\/+/, '');
    if (prefix && (p === prefix.replace(/\/$/, '') || p.startsWith(prefix))) return r;
  }
  return null;
}

function matchKeywordRule(sample, rules) {
  const s = String(sample || '');
  if (!s) return null;
  let hit = null;
  for (const r of rules || []) {
    const found = (r.keywords || []).filter((k) => k && s.includes(k));
    if (found.length) {
      const cand = { ...r, matched: found };
      if (!hit || levelNum(r.sensitivity) > levelNum(hit.sensitivity)) hit = cand;
    }
  }
  return hit;
}

/**
 * 计算最终定级。
 * @param {object} o
 * @param {object} o.cfg           vault 配置
 * @param {string} [o.relPath]     入库目标相对路径（用于前缀规则）
 * @param {string} [o.textSample]  内容抽样（前 4000 字）
 * @param {string} [o.domain]      显式域
 * @param {string} [o.sensitivity] 显式等级
 * @param {object} [o.front]       front matter
 * @returns {{domain:string, sensitivity:string, reasons:string[], needsReview:boolean}}
 */
export function classify({ cfg, relPath, textSample, domain, sensitivity, front } = {}) {
  const reasons = [];
  const levels = [];
  const domains = [];

  // 1) front matter 是作者本人的显式声明，优先级最高
  const fmDomain = front?.domain && typeof front.domain === 'string' ? front.domain.trim() : null;
  const fmSens = normalizeLevel(front?.sensitivity);
  if (fmDomain && cfg.domains?.[fmDomain]) {
    domains.push(fmDomain);
    reasons.push(`front matter domain=${fmDomain}`);
  }
  if (fmSens) {
    levels.push(fmSens);
    reasons.push(`front matter sensitivity=${fmSens}`);
  }

  // 2) 显式参数（命令行 / UI 选择）
  if (domain && cfg.domains?.[domain]) {
    domains.push(domain);
    levels.push(levelForDomain(cfg, domain));
    reasons.push(`显式域 ${domain}`);
  }
  const explicitSens = normalizeLevel(sensitivity);
  if (explicitSens) {
    levels.push(explicitSens);
    reasons.push(`显式等级 ${explicitSens}`);
  }

  // 3) 目录前缀规则
  const prefixRule = matchPrefixRule(relPath, cfg.path_rules);
  if (prefixRule) {
    if (prefixRule.domain && cfg.domains?.[prefixRule.domain]) domains.push(prefixRule.domain);
    if (prefixRule.sensitivity) levels.push(normalizeLevel(prefixRule.sensitivity) || 'L2');
    reasons.push(`路径前缀 ${prefixRule.prefix}`);
  }

  // 4) 关键词规则（内容命中，防止"懒定级"）
  const kw = matchKeywordRule(textSample, cfg.keyword_rules);
  if (kw) {
    if (kw.domain && cfg.domains?.[kw.domain]) domains.push(kw.domain);
    if (kw.sensitivity) levels.push(normalizeLevel(kw.sensitivity) || 'L3');
    reasons.push(`关键词命中 ${kw.matched.join('/')}`);
  }

  // 5) 兜底：保守默认
  const finalDomain =
    domains.find((d) => cfg.domains?.[d]) || cfg.defaults?.domain || 'life';
  const domainLevel = levelForDomain(cfg, finalDomain);
  const finalSens = levels.length
    ? maxLevel(...levels, ...(levels.some((l) => levelNum(l) >= 2) ? [] : [domainLevel]))
    : domainLevel;

  if (!reasons.length) reasons.push('未命中任何规则，使用保守默认值');

  const needsReview =
    levelNum(finalSens) >= 2 && !fmSens && !explicitSens && !!kw; // 关键词自动升级到 L2+ 的，留个复核点

  return {
    domain: finalDomain,
    sensitivity: finalSens,
    reasons,
    needsReview,
  };
}

/** 判断某路径是否命中 never_external 黑名单（优先级高于任何授权） */
export function matchesNeverExternal(relPath, patterns = []) {
  const p = String(relPath || '').replace(/\\/g, '/');
  for (const pat of patterns) {
    const g = String(pat).replace(/\\/g, '/');
    const re = new RegExp(
      '^' +
        g
          .replace(/[.+^${}()|[\]\\]/g, '\\$&')
          .replace(/\*\*/g, '\u0000')
          .replace(/\*/g, '[^/]*')
          .replace(/\u0000/g, '.*?') +
        '$',
    );
    if (re.test(p)) return pat;
  }
  return null;
}