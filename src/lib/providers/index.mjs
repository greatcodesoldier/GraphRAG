/**
 * Provider 注册表：把 models.json 的配置变成一个可调用的驱动
 * 支持的 provider：openai（兼容 API）/ ollama（走 /v1 兼容口）/ mock（离线自测）
 */
import { apiKeyFor, loadModels } from '../config.mjs';
import { createOpenAICompatibleProvider } from './openai.mjs';
import { createMockProvider } from './mock.mjs';

export function listProviders() {
  const models = loadModels();
  return Object.entries(models.providers || {}).map(([name, cfg]) => {
    const { key, source } = apiKeyFor(name);
    return {
      name,
      label: cfg.label,
      base_url: cfg.base_url,
      chat_model: cfg.chat_model,
      embedding_model: cfg.embedding_model,
      embedding_dim: cfg.embedding_dim,
      has_key: !!key || name === 'mock' || name === 'ollama',
      key_source: source,
    };
  });
}

/**
 * @param {string} [name] provider 名；缺省用 models.default_provider
 */
export function getProvider(name) {
  const models = loadModels();
  const providerName = name || models.default_provider || 'openai';
  const cfg = models.providers?.[providerName];
  if (!cfg) throw new Error(`未知 provider：${providerName}（可用：${Object.keys(models.providers || {}).join(', ')}）`);
  if (providerName === 'mock') return createMockProvider('mock', cfg);
  const { key } = apiKeyFor(providerName);
  if (!key && providerName !== 'ollama') {
    // 不抛错：交给 egress 决定策略（本地 provider 不需要 key）
    return {
      ...createOpenAICompatibleProvider(providerName, cfg, { apiKey: null }),
      noKey: true,
    };
  }
  return createOpenAICompatibleProvider(providerName, cfg, { apiKey: key });
}

/** 解析某个用途该用哪个 provider（显式指定 > models.json 的用途配置 > 默认） */
export function resolveTarget({ purpose, provider, model }) {
  const models = loadModels();
  const map = {
    extract: models.extraction,
    generate: models.generation,
    embed: models.embedding,
  };
  const conf = map[purpose] || {};
  const providerName = provider || conf.provider || models.default_provider;
  const providerConf = models.providers?.[providerName] || {};
  let modelName = model || conf.model;
  if (!modelName) {
    modelName =
      purpose === 'embed' ? providerConf.embedding_model : providerConf.chat_model;
  }
  return {
    providerName,
    modelName,
    temperature: conf.temperature ?? (purpose === 'generate' ? 0.2 : 0),
    providerConf,
  };
}

/** 本地 provider 判定：这些路由不产生外发（不需要授权） */
export function isLocalProvider(name) {
  return name === 'ollama' || name === 'mock';
}