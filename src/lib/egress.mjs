/**
 * 唯一出口（方案 §7.5①）
 *
 * 全项目**只有这个文件**允许发起外部模型调用。所有业务代码必须走 call()。
 * 三道防绕过机制：
 *  1) 静态检查（kg policy check 扫描 src/ 里的 fetch(...)）
 *  2) 单测兜底（kg policy check 的攻击用例）
 *  3) 运行期审计（每一次调用无论成败都写 egress 表）
 *
 * 语义（方案 §4.3③ 的三级可用状态）：
 *  - route=external 且最高等级 ≤ L1 → 放行
 *  - route=local_only 且本地模型不可用 → 抛 LocalUnavailable（绝不降级到外部）
 *  - 需要外发的 L2+ 内容且无授权 → 抛 NeedsAuthorization（fail-closed）
 */
import { loadModels, loadSettings } from './config.mjs';
import { levelNum } from './classify.mjs';
import { activeGrants, auditEgress, checkQuota, decisionFor, needsAuthorization } from './policy.mjs';
import { getProvider, isLocalProvider, resolveTarget } from './providers/index.mjs';
import { nowIso } from './util.mjs';

export class NeedsAuthorization extends Error {
  constructor(payloads, decision) {
    super('该请求涉及 L2/L3 数据，当前不允许外发');
    this.code = 'NEEDS_AUTHORIZATION';
    this.payloads = payloads;
    this.decision = decision;
  }
}

export class LocalUnavailable extends Error {
  constructor(purpose, detail) {
    super(`本地模型不可用（purpose=${purpose}）：${detail || '未就绪'}`);
    this.code = 'LOCAL_UNAVAILABLE';
    this.purpose = purpose;
  }
}

export class EgressDenied extends Error {
  constructor(reason, decision) {
    super(reason);
    this.code = 'EGRESS_DENIED';
    this.decision = decision;
  }
}

/**
 * @param {{dir:string,cfg:object,paths:object,db:object}} v
 * @param {object} req
 * @param {'extract'|'embed'|'generate'|'rewrite'|'rerank'} req.purpose
 * @param {Array<{docId?:string,chunkId?:string,sensitivity?:string,uri?:string,text?:string}>} req.payloads
 * @param {string} [req.queryText]      查询文本本身也要定级
 * @param {string} [req.provider]
 * @param {string} [req.model]
 * @param {Array} [req.messages]        chat 入参
 * @param {Array<string>} [req.texts]   embed 入参
 * @param {boolean} [req.json]
 * @param {boolean} [req.dryRun]
 * @param {boolean} [req.forceLocal]    强制本地（生活域）
 */
export async function call(v, req) {
  const settings = loadSettings();
  const payloads = req.payloads || [];
  const decision = decisionFor({ cfg: v.cfg, payloads, queryText: req.queryText || null });
  const target = resolveTarget({ purpose: req.purpose, provider: req.provider, model: req.model });
  const localTarget = isLocalProvider(target.providerName);
  const bytes = payloads.reduce((a, p) => a + Buffer.byteLength(String(p.text || ''), 'utf8'), 0);

  const base = {
    purpose: req.purpose,
    provider: target.providerName,
    route: localTarget ? 'local_only' : 'external',
    decision: decision.decision,
    docIds: [...new Set(payloads.map((p) => p.docId).filter(Boolean))],
    chunkIds: [...new Set(payloads.map((p) => p.chunkId).filter(Boolean))],
    bytes,
    sensitivity: decision.ceiling,
    dryRun: !!req.dryRun,
  };

  const deny = (reason, decisionName = 'deny') => {
    auditEgress(v, { ...base, decision: decisionName, ok: false, error: reason, at: nowIso() });
    return { ok: false, error: reason };
  };

  if (req.dryRun) {
    const quota = checkQuota(v, { payloads });
    auditEgress(v, { ...base, ok: true, at: nowIso() });
    return {
      ok: true,
      dryRun: true,
      route: base.route,
      decision: decision.decision,
      ceiling: decision.ceiling,
      provider: base.provider,
      model: target.modelName,
      chunks: payloads.length,
      docs: base.docIds.length,
      bytes,
      estimateTokens: Math.ceil(bytes / 2),
      quota,
      reasons: decision.reasons,
    };
  }

  // ① 配额熔断
  const quota = checkQuota(v, { payloads });
  if (!quota.ok) return deny(quota.reason);

  // ② 本地路由：本地不可用则 fail-closed，绝不静默降级
  //    这里抛异常而不是返回 ok:false，是为了让上层（CLI / Web / 抽取）统一走
  //    "需要授权或需要本地模型" 的引导分支，而不是把拒绝当成一次普通的失败。
  if (decision.route === 'local_only' && !localTarget) {
    auditEgress(v, {
      ...base,
      decision: 'needs_authorization',
      ok: false,
      error: 'local_only but provider is external',
      at: nowIso(),
    });
    const err = new NeedsAuthorization(payloads, decision);
    err.missingDocs = [...new Set(payloads.map((p) => p.docId).filter(Boolean))];
    err.localOnly = true;
    err.detail =
      `上下文涉及 ${decision.ceiling} 数据，只能本地处理；当前 provider=${target.providerName}。` +
      '请启用本地模型（Ollama），或对该文档显式逐次授权（kg policy grant）。';
    throw err;
  }

  // ③ 授权检查（黑名单优先）
  const needAuth = needsAuthorization({ cfg: v.cfg, payloads });
  if (needAuth.length) {
    const blocked = needAuth.filter((p) => p.neverExternal);
    if (blocked.length) {
      return deny(`命中永不外发黑名单：${blocked.map((b) => b.neverExternal).join(', ')}`);
    }
    if (!localTarget) {
      const grants = activeGrants(v, { purpose: req.purpose });
      const okDocs = new Set(grants.map((g) => g.doc_id));
      const missing = [...new Set(needAuth.map((p) => p.docId))].filter((d) => !okDocs.has(d));
      if (missing.length) {
        auditEgress(v, { ...base, decision: 'needs_authorization', ok: false, error: 'no grant', at: nowIso() });
        const err = new NeedsAuthorization(needAuth, decision);
        err.missingDocs = missing;
        throw err;
      }
    }
  }

  // ④ 真正调用
  const provider = getProvider(target.providerName);
  const timeoutMs = loadModels().limits?.timeout_ms || 300000;
  try {
    let result;
    if (req.purpose === 'embed') {
      const texts = req.texts || payloads.map((p) => String(p.text));
      result = await provider.embed({ texts, model: target.modelName, timeoutMs });
    } else {
      result = await provider.chat({
        messages: req.messages,
        model: target.modelName,
        temperature: req.temperature ?? target.temperature,
        json: !!req.json,
        maxTokens: req.maxTokens || 4096,
        timeoutMs,
      });
    }
    auditEgress(v, {
      ...base,
      tokensIn: result.usage?.in || 0,
      tokensOut: result.usage?.out || 0,
      ok: true,
      at: nowIso(),
    });
    return {
      ok: true,
      route: base.route,
      provider: target.providerName,
      model: target.modelName,
      text: result.text,
      vectors: result.vectors,
      dim: result.dim,
      usage: result.usage,
    };
  } catch (e) {
    auditEgress(v, { ...base, ok: false, error: e.message, at: nowIso() });
    if (isLocalProvider(target.providerName)) {
      throw new LocalUnavailable(req.purpose, e.message);
    }
    throw e;
  }
}

function loadModelsLimitsUnused() {
  return loadModels().limits || {};
}

/** 本地模型就绪探测（写入 local_runtime 表，供三级可用状态判定） */
export async function probeLocal(v) {
  const checks = [];
  for (const p of ['ollama']) {
    try {
      const prov = getProvider(p);
      const r = await prov.ping({ timeoutMs: 3000 });
      checks.push({ name: p, ready: !!r.ok, detail: r.ok ? '可用' : r.error });
      v.db
        .prepare(
          'INSERT INTO local_runtime(name,ready,detail,checked_at) VALUES(?,?,?,?) ON CONFLICT(name) DO UPDATE SET ready=excluded.ready, detail=excluded.detail, checked_at=excluded.checked_at',
        )
        .run(p, r.ok ? 1 : 0, r.ok ? 'ok' : String(r.error).slice(0, 200), nowIso());
    } catch (e) {
      checks.push({ name: p, ready: false, detail: e.message });
    }
  }
  return checks;
}

export function localReady(v, providerName = 'ollama') {
  const r = v.db.prepare('SELECT ready, detail, checked_at FROM local_runtime WHERE name=?').get(providerName);
  return { ready: !!r?.ready, detail: r?.detail || '未探测', checkedAt: r?.checked_at || null };
}

/**
 * 问一句"本机这个端口上是不是我们自己的服务"。
 *
 * 放在 egress.mjs 的原因：全项目只有这个文件允许发起 HTTP 调用，
 * 静态扫描（kg policy check）靠这条约束兜底。这里限定只能访问回环地址，
 * 数据不出本机，因此不写 egress 审计表。
 */
export async function probeLoopback(url, { timeoutMs = 1500 } = {}) {
  const u = new URL(url);
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (!['127.0.0.1', 'localhost', '::1'].includes(host)) {
    throw new Error('probeLoopback 只允许回环地址（个人工具不对外探测）');
  }
  const res = await fetch(u, { signal: AbortSignal.timeout(timeoutMs) });
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

/** 给 UI / CLI 用的完整可用状态（方案 §4.3③） */
export function availabilityState(v) {
  const local = localReady(v);
  const highLevelDocs = Number(
    v.db.prepare("SELECT COUNT(*) c FROM doc WHERE status<>'trashed' AND sensitivity IN ('L2','L3')").get().c,
  );
  if (local.ready) return { state: 'full', label: '完整', detail: '本地模型就绪，生活域语义功能可用', highLevelDocs };
  if (highLevelDocs === 0)
    return { state: 'full', label: '完整（当前无生活数据）', detail: '库里还没有 L2/L3 资料', highLevelDocs };
  return {
    state: 'degraded',
    label: '降级',
    detail: '本地模型未就绪：生活数据仍可存储/解析/看原文/关键词检索，但不能被 LLM 加工',
    highLevelDocs,
    hint: '启用本地模型：安装 Ollama 并拉取 qwen3:8b，然后 kg doctor',
  };
}

void loadModelsLimitsUnused;
void loadSettings;