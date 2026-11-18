/**
 * OpenAI 兼容驱动（DeepSeek / 硅基流动 / 阿里百炼 / 智谱 / Ollama 的 /v1）
 *
 * ⚠️ 本文件是全系统仅有的两个允许发起外部 HTTP 的地方之一（另一个是 egress.mjs 的调度）。
 * 任何业务代码都不准出现 fetch/openai/requests —— kg policy check 会静态扫描拦住。
 */
import { parseArgs } from '../util.mjs';

export function createOpenAICompatibleProvider(name, cfg, { apiKey }) {
  const base = String(cfg.base_url || '').replace(/\/+$/, '');

  async function post(pathname, body, { timeoutMs = 120000, signal } = {}) {
    const url = `${base}${pathname}`;
    const headers = { 'content-type': 'application/json' };
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(new Error(`调用超时（${timeoutMs}ms）`)), timeoutMs);
    const onAbort = () => ctrl.abort(signal?.reason);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      const text = await res.text();
      if (!res.ok) {
        throw new Error(`${name} HTTP ${res.status}: ${text.slice(0, 400)}`);
      }
      try {
        return JSON.parse(text);
      } catch {
        throw new Error(`${name} 返回的不是 JSON：${text.slice(0, 200)}`);
      }
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    }
  }

  return {
    name,
    kind: 'openai-compatible',
    baseUrl: base,

    async chat({ messages, model, temperature = 0, json = false, maxTokens = 4096, timeoutMs = 120000 }) {
      const body = {
        model: model || cfg.chat_model,
        messages,
        temperature,
        max_tokens: maxTokens,
        stream: false,
      };
      if (json && cfg.supports_json_mode !== false) body.response_format = { type: 'json_object' };
      const data = await post('/chat/completions', body, { timeoutMs });
      const choice = data.choices?.[0];
      const content = choice?.message?.content ?? '';
      return {
        text: typeof content === 'string' ? content : JSON.stringify(content),
        usage: {
          in: data.usage?.prompt_tokens ?? 0,
          out: data.usage?.completion_tokens ?? 0,
        },
        raw: data,
      };
    },

    async embed({ texts, model, timeoutMs = 120000 }) {
      const data = await post(
        '/embeddings',
        { model: model || cfg.embedding_model, input: texts },
        { timeoutMs },
      );
      const vectors = (data.data || []).map((d) => d.embedding);
      if (!vectors.length) throw new Error('嵌入接口没有返回向量');
      return { vectors, dim: vectors[0].length, usage: { in: data.usage?.prompt_tokens ?? 0 } };
    },

    async ping({ timeoutMs = 5000 }) {
      try {
        const data = await post('/chat/completions', {
          model: cfg.chat_model,
          messages: [{ role: 'user', content: 'ping' }],
          max_tokens: 1,
        }, { timeoutMs });
        return { ok: !!data };
      } catch (e) {
        return { ok: false, error: e.message };
      }
    },
  };
}

// 避免未使用告警（保留给未来 CLI 解析用）
void parseArgs;