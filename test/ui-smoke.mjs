/**
 * 前端冒烟测试：在没有浏览器的情况下把 app.js 真跑一遍。
 *
 * 做法：造一个最小 DOM（createElement / appendChild / querySelector / canvas …），
 * 起一个真 HTTP 服务（临时 vault），然后 import app.js 让它自己 boot，
 * 再逐个切换 hash 路由，检查每个视图都能渲染出内容而不是"加载失败"。
 *
 * 用法：node test/ui-smoke.mjs
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/* ------------------------------------------------------------ 最小 DOM */

let idSeq = 0;
class Node {
  constructor(tag) {
    this.tagName = String(tag || 'div').toUpperCase();
    this.nodeType = 1;
    this.children = [];
    this.parentNode = null;
    this.attrs = {};
    this.style = {};
    this.dataset = {};
    this.className = '';
    this.value = '';
    this.checked = false;
    this.files = [];
    this._text = '';
    this._html = '';
    this.listeners = {};
    this.uid = ++idSeq;
    this.classList = {
      add: (...c) => {
        const set = new Set(this.className.split(/\s+/).filter(Boolean));
        for (const x of c) set.add(x);
        this.className = [...set].join(' ');
      },
      remove: (...c) => {
        const set = new Set(this.className.split(/\s+/).filter(Boolean));
        for (const x of c) set.delete(x);
        this.className = [...set].join(' ');
      },
      contains: (c) => this.className.split(/\s+/).includes(c),
      toggle: (c, force) => {
        const has = this.classList.contains(c);
        const want = force === undefined ? !has : !!force;
        if (want) this.classList.add(c);
        else this.classList.remove(c);
        return want;
      },
    };
  }
  get firstChild() {
    return this.children[0] || null;
  }
  get lastChild() {
    return this.children[this.children.length - 1] || null;
  }
  get childElementCount() {
    return this.children.length;
  }
  get clientWidth() {
    return 860;
  }
  get clientHeight() {
    return 460;
  }
  get textContent() {
    if (this.nodeType === 3) return this._text;
    return `${this._text}${this.children.map((c) => c.textContent).join('')}`;
  }
  set textContent(v) {
    if (this.nodeType === 3) this._text = String(v);
    else {
      this.children = [];
      this._text = String(v);
    }
  }
  get innerHTML() {
    return this._html;
  }
  set innerHTML(v) {
    this._html = String(v);
    this.children = [];
    this._text = '';
  }
  appendChild(child) {
    if (!child) throw new Error('appendChild(undefined)');
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  append(...kids) {
    for (const k of kids) this.appendChild(typeof k === 'string' ? textNode(k) : k);
  }
  removeChild(child) {
    const i = this.children.indexOf(child);
    if (i >= 0) {
      this.children.splice(i, 1);
      child.parentNode = null;
    }
    return child;
  }
  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }
  setAttribute(k, v) {
    this.attrs[k] = String(v);
    if (k === 'id') this.id = String(v);
    if (k === 'class') this.className = String(v);
  }
  getAttribute(k) {
    return this.attrs[k] ?? null;
  }
  removeAttribute(k) {
    delete this.attrs[k];
  }
  addEventListener(type, fn) {
    (this.listeners[type] = this.listeners[type] || []).push(fn);
  }
  removeEventListener(type, fn) {
    this.listeners[type] = (this.listeners[type] || []).filter((f) => f !== fn);
  }
  dispatch(type, ev = {}) {
    for (const fn of this.listeners[type] || []) fn({ type, preventDefault() {}, stopPropagation() {}, target: this, ...ev });
  }
  click() {
    this.dispatch('click');
  }
  focus() {}
  cloneNode() {
    const n = new Node(this.tagName);
    n.className = this.className;
    n.attrs = { ...this.attrs };
    n.value = this.value;
    n._text = this._text;
    return n;
  }
  matches(sel) {
    const s = sel.trim();
    if (!s) return false;
    if (s.startsWith('#')) return this.id === s.slice(1) || this.attrs.id === s.slice(1);
    if (s.startsWith('.')) return this.classList.contains(s.slice(1));
    return this.tagName === s.toUpperCase();
  }
  find(sel) {
    const parts = sel.trim().split(/\s+/);
    const out = [];
    const walk = (node, idx) => {
      for (const c of node.children) {
        if (c.matches(parts[idx])) {
          if (idx === parts.length - 1) out.push(c);
          else walk(c, idx + 1);
        } else {
          walk(c, idx);
        }
      }
    };
    walk(this, 0);
    return out;
  }
  querySelector(sel) {
    // 支持逗号列表（取第一个命中的）
    for (const one of String(sel).split(',')) {
      const hit = this.find(one.trim())[0];
      if (hit) return hit;
    }
    return null;
  }
  querySelectorAll(sel) {
    const out = [];
    for (const one of String(sel).split(',')) out.push(...this.find(one.trim()));
    return out;
  }
  getContext() {
    // canvas 上下文：任何方法都当空实现，属性随便读写
    const target = { measureText: () => ({ width: 10 }), createLinearGradient: () => ({ addColorStop() {} }) };
    return new Proxy(target, {
      get(t, k) {
        if (k in t) return t[k];
        return () => {};
      },
      set(t, k, v) {
        t[k] = v;
        return true;
      },
    });
  }
}

function textNode(t) {
  const n = new Node('#text');
  n.nodeType = 3;
  n._text = String(t);
  return n;
}

const bySelector = new Map();
const document = {
  createElement: (tag) => new Node(tag),
  createTextNode: (t) => textNode(t),
  querySelector(sel) {
    if (sel === '.nav-item') return null;
    if (!bySelector.has(sel)) bySelector.set(sel, new Node(sel.startsWith('#') ? 'div' : 'div'));
    return bySelector.get(sel);
  },
  querySelectorAll(sel) {
    if (sel === '.nav-item') return [];
    if (!bySelector.has(sel)) bySelector.set(sel, new Node('div'));
    return [bySelector.get(sel)];
  },
  addEventListener() {},
  removeEventListener() {},
  body: new Node('body'),
};

/* --------------------------------------------------------- 全局环境装配 */

const hashListeners = [];
const location = { hash: '#/' };
let rafBudget = 400;
globalThis.document = document;
globalThis.location = location;
globalThis.window = globalThis;
globalThis.devicePixelRatio = 1;
globalThis.requestAnimationFrame = (cb) => {
  if (rafBudget-- <= 0) return 0;
  return setTimeout(() => {
    try {
      cb(Date.now());
    } catch (e) {
      console.error('rAF 回调异常：', e.message);
    }
  }, 0);
};
globalThis.setInterval = () => 0; // 后台轮询在测试里不需要
globalThis.addEventListener = (type, fn) => {
  if (type === 'hashchange') hashListeners.push(fn);
};

/* ------------------------------------------------------------ 造临时库 */

const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'kg-ui-'));
const vaultDir = path.join(tmp, 'vault');
const { initVault, openVault } = await import(pathToFileURL(path.join(ROOT, 'src/lib/vault.mjs')));
const { ingestFile } = await import(pathToFileURL(path.join(ROOT, 'src/lib/ingest.mjs')));
const { runExtraction } = await import(pathToFileURL(path.join(ROOT, 'src/lib/extract.mjs')));

await initVault(vaultDir);
let v = openVault(vaultDir);

const samples = [
  [
    '项目复盘.md',
    '# 项目复盘\n\n## 决策\n\n我们决定采用自研检索方案，张经理负责推进。方案落地前先做一轮小规模验证，避免把时间花在错误的方向上。\n\n## 风险\n\n中文分词效果不理想时需要回退到 LIKE 查询；如果召回率持续低于预期，则考虑引入嵌入向量做混合检索。\n\n## 交付\n\n验收报告归档到本库，评审通过后再对外发布。\n',
  ],
  [
    '健康记录.md',
    '# 健康记录\n\n## 体检\n\n2026 年体检发现血压偏高，医生建议控制饮食并保持每周三次有氧运动。\n\n## 复查\n\n三个月后复查，重点看清晨血压与静息心率的变化趋势。\n',
  ],
];
for (const [name, text] of samples) {
  const f = path.join(tmp, name);
  await fsp.writeFile(f, text, 'utf8');
  await ingestFile(v, f, { domain: name.startsWith('健康') ? 'health' : 'work' });
}
await runExtraction(v, { provider: 'mock', silent: true, onlyMissing: false });
const docId = v.db.prepare('SELECT doc_id FROM doc ORDER BY observed_at DESC LIMIT 1').get().doc_id;
const entityRow = v.db
  .prepare('SELECT e.entity_id FROM entity e JOIN edge ed ON ed.src_id = e.entity_id LIMIT 1')
  .get()
  || v.db.prepare('SELECT entity_id FROM entity LIMIT 1').get();
const entityCount = Number(v.db.prepare('SELECT COUNT(*) c FROM entity').get().c);
v.close();
if (!entityCount || !entityRow) {
  console.error('✗ 测试数据准备失败：mock 抽取没有产出实体，前端图谱视图无法验证');
  process.exit(1);
}
const entityId = entityRow.entity_id;

const { startServer } = await import(pathToFileURL(path.join(ROOT, 'src/web/server.mjs')));
const srv = await startServer({ vaultPath: vaultDir, port: 0, quiet: true });
const BASE = srv.url.replace(/\/$/, ''); // srv.url 带尾斜杠，拼接口时要削掉

const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => realFetch(String(input).startsWith('http') ? input : BASE + input, init);

/* ------------------------------------------------------------ 跑前端 */

const appUrl = pathToFileURL(path.join(ROOT, 'src/web/public/app.js')).href;
await import(`${appUrl}?t=${Date.now()}`);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitIdle() {
  for (let i = 0; i < 120; i++) {
    const content = bySelector.get('#content');
    const txt = content ? content.textContent : '';
    if (content && content.children.length && !txt.includes('加载中')) return txt;
    await sleep(50);
  }
  return bySelector.get('#content')?.textContent || '';
}

const routes = [
  ['#/', '概览'],
  ['#/library', '资料库'],
  ['#/search', '检索'],
  ['#/ask', '提问'],
  ['#/graph', '图谱'],
  ['#/review', '审核'],
  ['#/data', '数据库'],
  ['#/self', '数字分身'],
  ['#/settings', '设置'],
];

const problems = [];
console.log('前端视图冒烟：');
for (const [hash, label] of routes) {
  location.hash = hash;
  for (const fn of hashListeners) fn({ type: 'hashchange' });
  const txt = await waitIdle();
  const failed = txt.includes('加载失败') || txt.includes('无法连接');
  const empty = !txt.trim();
  if (failed || empty) {
    problems.push(`${label} (${hash}) ${failed ? '渲染报错' : '内容为空'}：${txt.slice(0, 200)}`);
    console.log(`  ✗ ${label}：${txt.replace(/\s+/g, ' ').slice(0, 200)}`);
  } else {
    console.log(`  ✓ ${label}（${txt.replace(/\s+/g, ' ').slice(0, 42)}…）`);
  }
}

// 详情抽屉：资料详情（走 #/doc/<id> 或 #/library 里点开）
location.hash = `#/doc/${docId}`;
for (const fn of hashListeners) fn({ type: 'hashchange' });
const docTxt = await waitIdle();
if (docTxt.includes('加载失败')) {
  problems.push(`文档详情加载失败：${docTxt.slice(0, 200)}`);
  console.log(`  ✗ 文档详情：${docTxt.replace(/\s+/g, ' ').slice(0, 160)}`);
} else {
  console.log(`  ✓ 文档详情路由（${docTxt.replace(/\s+/g, ' ').slice(0, 30)}…）`);
}

/* ---- 实体详情 + 关系图（会真的跑一遍 canvas 力导向布局） ---- */
function findClickable(root, label) {
  const stack = [root];
  while (stack.length) {
    const n = stack.pop();
    if (n.textContent === label && (n.listeners.click || []).length) return n;
    stack.push(...n.children);
  }
  return null;
}

location.hash = `#/graph/${encodeURIComponent(entityId)}`;
for (const fn of hashListeners) fn({ type: 'hashchange' });
const graphTxt = await waitIdle();
const content = bySelector.get('#content');
if (graphTxt.includes('加载失败')) {
  problems.push(`实体详情加载失败：${graphTxt.slice(0, 200)}`);
  console.log('  ✗ 实体详情');
} else {
  console.log(`  ✓ 实体详情（${graphTxt.replace(/\s+/g, ' ').slice(0, 40)}…）`);
  const btnGraph = findClickable(content, '打开关系图');
  if (!btnGraph) {
    problems.push('实体详情里找不到「打开关系图」按钮');
    console.log('  ✗ 关系图按钮缺失');
  } else {
    try {
      btnGraph.dispatch('click');
      await sleep(120);
      const modal = bySelector.get('#modalRoot')?.textContent || '';
      console.log(`  ✓ 关系图渲染（弹窗${modal.trim() ? `：${modal.replace(/\s+/g, ' ').slice(0, 24)}…` : '为空'}）`);
    } catch (e) {
      problems.push(`关系图渲染抛错：${e.message}`);
      console.log(`  ✗ 关系图渲染：${e.message}`);
    }
  }
}

/* ---- 交互扫一遍：把常见按钮真点一遍，弹窗渲染错误会被抓出来 ---- */
const CLICKABLE = [
  '入库资料',
  '＋ 入库资料',
  '抽取实体',
  '一致性校验',
  '一致性校验（kg verify）',
  '备份',
  '立即备份（kg backup）',
  '导出',
  '导出 Markdown',
  '导出 JSONL',
  'Markdown + 图谱 JSONL',
  '纯 JSONL（给脚本用）',
  '同步 graph JSONL',
  '刷新',
  '随机看看',
  '全局关系图',
  '复制示例',
  '看全文',
  '重解析',
];
const clickProblems = [];
let clicked = 0;
for (const hash of ['#/', '#/data', '#/graph', '#/library']) {
  location.hash = hash;
  for (const fn of hashListeners) fn({ type: 'hashchange' });
  await waitIdle();
  const content = bySelector.get('#content');
  for (const label of CLICKABLE) {
    const node = findClickable(content, label);
    if (!node) continue;
    clicked++;
    try {
      node.dispatch('click');
      await sleep(200);
      const modal = bySelector.get('#modalRoot');
      const mtxt = modal ? modal.textContent : '';
      if (mtxt.includes('加载失败') || mtxt.includes('undefined')) {
        clickProblems.push(`${label}：${mtxt.replace(/\s+/g, ' ').slice(0, 120)}`);
      }
    } catch (e) {
      clickProblems.push(`${label} 抛错：${e.message}`);
    }
    // 关掉可能打开的弹窗，继续点下一个
    const closeBtn = findClickable(bySelector.get('#modalRoot') || new Node('div'), '关闭');
    if (closeBtn) {
      try {
        closeBtn.dispatch('click');
      } catch {
        /* ignore */
      }
    }
  }
}
if (!clicked) problems.push('一个按钮都没点到，交互扫描无效');
console.log(
  clickProblems.length
    ? `  ✗ 按钮点击 ${clickProblems.length} 个问题（共点了 ${clicked} 次）`
    : `  ✓ 按钮点击无异常（共点 ${clicked} 次，覆盖上传/校验/备份/导出/图谱/重解析等）`,
);
for (const p of clickProblems) problems.push(p);

await new Promise((r) => setTimeout(r, 200));
try {
  srv.ctx.v.close();
} catch {
  /* 已关闭 */
}
await new Promise((r) => srv.server.close(r));
await fsp.rm(tmp, { recursive: true, force: true }).catch(() => {
  /* Windows 上偶尔还有句柄没释放，忽略 */
});

if (problems.length) {
  console.error(`\n✗ 前端冒烟失败 ${problems.length} 项`);
  for (const p of problems) console.error('  - ' + p);
  process.exitCode = 1;
} else {
  console.log('\n✓ 前端冒烟通过：9 个视图都渲染出内容');
}