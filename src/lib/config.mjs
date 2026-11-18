/**
 * 配置层：仓库配置（代码侧）+ vault 配置（数据侧）+ 本地密钥
 *
 * 设计依据：
 *  - 方案 §4.6②：vault 里一切路径都是 vault 内相对路径
 *  - 方案 §4.3④：policy 与 vault 一起迁移，人可读、可 diff、可 git
 *  - 零依赖：配置一律用 JSON（纯文本、可 diff、任何语言都能读）
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { readJsonSync, writeJsonSync, ensureDirSync, normalizeNfc } from './util.mjs';

export const REPO_ROOT = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
export const CONFIG_DIR = path.join(REPO_ROOT, 'config');

/* ------------------------------------------------------------- 仓库配置 */

let _cache = new Map();
function cached(key, fn) {
  if (_cache.has(key)) return _cache.get(key);
  const v = fn();
  _cache.set(key, v);
  return v;
}

export function clearConfigCache() {
  _cache = new Map();
}

export function loadSettings() {
  return cached('settings', () => ({
    vault: { defaultPath: path.join(REPO_ROOT, 'vault'), allowEnvOverride: true },
    chunk: { targetChars: 650, minChars: 260, maxChars: 1100, overlapChars: 90, contextPrefix: true },
    ingest: { maxFileMB: 200, keepRawCopy: true },
    search: { defaultLimit: 10, maxLimit: 100 },
    answer: { topChunks: 8, graphHops: 1, maxContextChars: 14000, temperature: 0.2 },
    extract: {
      maxEntitiesPerChunk: 25,
      minQuoteChars: 4,
      relatedToRatioLimit: 0.15,
      autoAcceptConfidence: 0.8,
      reviewBelowConfidence: 0.6,
      maxChunksPerRun: 400,
      cacheByChunkHash: true,
    },
    embed: { batchSize: 16, minCosToLink: 0.92 },
    ...readJsonSync(path.join(CONFIG_DIR, 'settings.json'), {}),
  }));
}

export function saveSettings(patch) {
  const cur = readJsonSync(path.join(CONFIG_DIR, 'settings.json'), {});
  writeJsonSync(path.join(CONFIG_DIR, 'settings.json'), deepMerge(cur, patch));
  clearConfigCache();
  return loadSettings();
}

export function loadModels() {
  return cached('models', () => readJsonSync(path.join(CONFIG_DIR, 'models.json'), defaultModels()));
}

export function saveModels(patch) {
  const cur = readJsonSync(path.join(CONFIG_DIR, 'models.json'), defaultModels());
  writeJsonSync(path.join(CONFIG_DIR, 'models.json'), deepMerge(cur, patch));
  clearConfigCache();
  return loadModels();
}

export function defaultModels() {
  return {
    default_provider: 'openai',
    providers: {
      openai: {
        label: 'OpenAI 兼容 API（DeepSeek / 硅基流动 / 阿里百炼 / 智谱…）',
        base_url: 'https://api.deepseek.com/v1',
        chat_model: 'deepseek-chat',
        embedding_model: 'BAAI/bge-m3',
        embedding_dim: 1024,
        api_key_env: 'KG_API_KEY',
        supports_embedding: true,
        supports_json_mode: true,
      },
      ollama: {
        label: '本地 Ollama（生活域推荐：数据不出机器）',
        base_url: 'http://127.0.0.1:11434/v1',
        chat_model: 'qwen3:8b',
        embedding_model: 'bge-m3',
        embedding_dim: 1024,
        api_key_env: 'OLLAMA_API_KEY',
        supports_embedding: true,
        supports_json_mode: true,
      },
      mock: {
        label: 'Mock（离线自测：不联网、不花钱，用规则产出示例结构）',
        base_url: 'mock://local',
        chat_model: 'mock',
        embedding_model: 'mock-hash',
        embedding_dim: 256,
        supports_embedding: true,
        supports_json_mode: true,
      },
    },
    extraction: { provider: null, model: null, temperature: 0, max_concurrency: 3 },
    generation: { provider: null, model: null, temperature: 0.2, max_context_tokens: 12000 },
    embedding: { provider: null, model: null, batch_size: 16 },
    limits: { max_cost_usd_per_run: 5, timeout_ms: 300000, retries: 2 },
  };
}

/* ----------------------------------------------------------------- 密钥 */

/** 密钥存放：环境变量优先 → 仓库根 secrets.json（已在 .gitignore） */
export function secretsPath() {
  return path.join(REPO_ROOT, 'secrets.json');
}

export function loadSecrets() {
  return readJsonSync(secretsPath(), {});
}

export function saveSecrets(patch) {
  writeJsonSync(secretsPath(), deepMerge(loadSecrets(), patch));
}

const ENV_ALIASES = {
  openai: ['KG_API_KEY', 'DEEPSEEK_API_KEY', 'OPENAI_API_KEY', 'SILICONFLOW_API_KEY', 'DASHSCOPE_API_KEY'],
  ollama: ['OLLAMA_API_KEY'],
};

/** 取某个 provider 的 api key（env > secrets.json > 空） */
export function apiKeyFor(providerName) {
  const models = loadModels();
  const p = models.providers?.[providerName] || {};
  const envName = p.api_key_env;
  const names = [envName, ...(ENV_ALIASES[providerName] || [])].filter(Boolean);
  for (const n of names) {
    if (process.env[n]) return { key: process.env[n], source: `env:${n}` };
  }
  const sec = loadSecrets();
  const k = sec[providerName] || sec[envName];
  if (k) return { key: k, source: 'secrets.json' };
  return { key: null, source: null };
}

/* ---------------------------------------------------------------- 本体 */

export function loadOntology() {
  return cached('ontology', () => {
    const dir = path.join(CONFIG_DIR, 'ontology');
    const files = fs.existsSync(dir)
      ? fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort()
      : [];
    let version = '0.0.0';
    const entity_types = {};
    const relation_types = {};
    const domain_hints = {};
    const extraction = {};
    for (const f of files) {
      const j = readJsonSync(path.join(dir, f), null);
      if (!j) continue;
      if (j.version) version = j.version;
      const domain = j.domain || null;
      for (const [k, v] of Object.entries(j.entity_types || {})) {
        entity_types[k] = { ...v, domain: v.domain || domain || 'common' };
      }
      for (const [k, v] of Object.entries(j.relation_types || {})) {
        relation_types[k] = { ...v, domain: v.domain || domain || 'common' };
      }
      Object.assign(extraction, j.extraction || {});
      if (domain && j.domain_hint) domain_hints[domain] = j.domain_hint;
    }
    return { version, entity_types, relation_types, domain_hints, extraction, files };
  });
}

export function ontologyForDomain(domain) {
  const o = loadOntology();
  const pick = (m) =>
    Object.fromEntries(
      Object.entries(m).filter(([, v]) => v.domain === 'common' || v.domain === domain || v.domain === 'self'),
    );
  return {
    version: o.version,
    entity_types: pick(o.entity_types),
    relation_types: pick(o.relation_types),
    extraction: o.extraction,
  };
}

/* ------------------------------------------------------- vault 定位与配置 */

export const VAULT_MARKER = 'vault.json';
export const DEFAULT_DOMAINS = {
  work: { sensitivity: 'L1', route: 'external', grant: 'not_required', graph: true, label: '工作' },
  learn: { sensitivity: 'L0', route: 'external', grant: 'not_required', graph: true, label: '学习' },
  life: { sensitivity: 'L2', route: 'local_only', grant: 'required', graph: true, label: '生活' },
  home: { sensitivity: 'L2', route: 'local_only', grant: 'required', graph: true, label: '家庭事务' },
  health: { sensitivity: 'L3', route: 'local_only', grant: 'required', graph: false, label: '健康' },
  finance: { sensitivity: 'L3', route: 'local_only', grant: 'required', graph: false, label: '财务' },
};

export function defaultVaultConfig() {
  return {
    schema_version: 1,
    tool_version: '0.1.0',
    created_at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    vault_id: `kg-${Date.now().toString(36)}`,
    // 方案 §11.1⑱：默认值必须保守（personal），宁可让工作文档多一道授权
    defaults: { domain: 'life', sensitivity: 'L2', route: 'local_only' },
    domains: DEFAULT_DOMAINS,
    propagation: 'max_of_sources',
    context_ceiling: 'max_of_context',
    // 定级规则：目录前缀 → 域（不填也安全）
    path_rules: [
      { prefix: 'notes/work/', domain: 'work', sensitivity: 'L1' },
      { prefix: 'notes/life/', domain: 'life', sensitivity: 'L2' },
      { prefix: 'notes/health/', domain: 'health', sensitivity: 'L3' },
      { prefix: 'notes/finance/', domain: 'finance', sensitivity: 'L3' },
      { prefix: 'self/', domain: 'life', sensitivity: 'L2' },
      { prefix: 'work/', domain: 'work', sensitivity: 'L1' },
      { prefix: 'learn/', domain: 'learn', sensitivity: 'L0' },
      { prefix: 'life/', domain: 'life', sensitivity: 'L2' },
      { prefix: 'home/', domain: 'home', sensitivity: 'L2' },
      { prefix: 'health/', domain: 'health', sensitivity: 'L3' },
      { prefix: 'finance/', domain: 'finance', sensitivity: 'L3' },
    ],
    // 关键词规则：靠内容也能识别（命中取最高等级）
    keyword_rules: [
      { keywords: ['体检', '血压', '血糖', '病历', '处方', '诊断', '用药', '化验'], domain: 'health', sensitivity: 'L3' },
      { keywords: ['工资', '银行卡', '保单', '账单', '还款', '投资', '基金', '还款额'], domain: 'finance', sensitivity: 'L3' },
      { keywords: ['身份证', '护照', '家庭住址', '密码'], domain: 'life', sensitivity: 'L3' },
    ],
    escalation: {
      explicit_command: true,
      reason_required: true,
      preview_chars: 200,
      ttl_default: '1h',
      ttl_max: '7d',
      forbid_global_grant: true,
    },
    never_external: ['health/**', 'finance/**', 'self/decisions/**'],
    egress_quota: { per_call_max_chunks: 40, per_hour_max_calls: 200, per_day_max_docs: 30, on_exceed: 'deny_and_alert' },
    cross_domain_edge: { materialize: true, in_external_context: false },
    mcp: { expose_raw: false },
    local_models: {},
  };
}

export function findVaultPath(explicit) {
  const candidates = [];
  if (explicit) candidates.push(explicit);
  if (process.env.KG_HOME) candidates.push(process.env.KG_HOME);
  // 从 cwd 向上找 vault.json
  let dir = process.cwd();
  for (let i = 0; i < 6; i++) {
    candidates.push(dir);
    candidates.push(path.join(dir, 'vault'));
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  candidates.push(path.join(REPO_ROOT, 'vault'));
  candidates.push(path.join(os.homedir(), 'KG'));

  for (const cand of candidates) {
    if (!cand) continue;
    const p = path.resolve(normalizeNfc(cand));
    if (fs.existsSync(path.join(p, VAULT_MARKER))) return p;
  }
  return null;
}

export function vaultConfigPath(vaultDir) {
  return path.join(vaultDir, VAULT_MARKER);
}

export function loadVaultConfig(vaultDir) {
  const j = readJsonSync(vaultConfigPath(vaultDir), null);
  if (!j) throw new Error(`不是有效的 vault（缺少 ${VAULT_MARKER}）：${vaultDir}`);
  return { ...defaultVaultConfig(), ...j };
}

export function saveVaultConfig(vaultDir, cfg) {
  writeJsonSync(vaultConfigPath(vaultDir), cfg);
  return cfg;
}

export function vaultPaths(vaultDir) {
  const p = (...a) => path.join(vaultDir, ...a);
  return {
    root: vaultDir,
    config: p(VAULT_MARKER),
    catalog: p('catalog.db'),
    manifest: p('manifest.jsonl'),
    raw: p('raw'),
    notes: p('notes'),
    docs: p('docs'),
    entities: p('entities'),
    graph: p('graph'),
    graphEntities: p('graph', 'entities.jsonl'),
    graphEdges: p('graph', 'edges.jsonl'),
    graphCommunities: p('graph', 'communities.jsonl'),
    aliasMap: p('graph', 'alias_map.json'),
    attachments: p('attachments'),
    self: p('self'),
    meta: p('.kgmeta'),
    migrations: p('.kgmeta', 'migrations'),
    exports: p('.kgmeta', 'exports'),
    policy: p('policy'),
    grants: p('policy', 'grants.jsonl'),
    policyChanges: p('policy', 'changes.jsonl'),
    trash: p('.trash'),
    index: p('index'),
    indexVector: p('index', 'vector'),
    indexBm25: p('index', 'bm25'),
    indexGraph: p('index', 'graph'),
    formatDoc: p('README-FORMAT.md'),
  };
}

/* ---------------------------------------------------------------- helpers */

export function deepMerge(a, b) {
  if (Array.isArray(a) || Array.isArray(b)) return b === undefined ? a : b;
  if (typeof a !== 'object' || typeof b !== 'object' || !a || !b) return b === undefined ? a : b;
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) out[k] = k in a ? deepMerge(a[k], v) : v;
  return out;
}

export function ensureRepoDirs() {
  ensureDirSync(CONFIG_DIR);
}