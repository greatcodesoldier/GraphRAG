/**
 * kg 管理界面（原生 ES 模块，零构建、零依赖）
 *
 * 结构：helpers → state → router → 各视图 → 启动
 * 所有数据都来自 /api/*（与 CLI 共用同一套 lib，逻辑只写一份）
 */

/* ------------------------------------------------------------ DOM 助手 */

function append(parent, children) {
  for (const c of children.flat(4)) {
    if (c == null || c === false) continue;
    parent.appendChild(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c);
  }
}

export function el(tag, attrs, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'html') node.innerHTML = v;
    else if (k === 'text') node.textContent = v;
    else if (k === 'value') node.value = v;
    else if (k === 'checked') node.checked = !!v;
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'style' && typeof v === 'object') Object.assign(node.style, v);
    else if (k === 'dataset') Object.assign(node.dataset, v);
    else node.setAttribute(k, v === true ? '' : v);
  }
  append(node, children);
  return node;
}

const $ = (sel, root = document) => root.querySelector(sel);

function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
  return node;
}

/* ------------------------------------------------------------- API 层 */

async function api(path, { method = 'GET', body, raw, headers } = {}) {
  const opts = { method, headers: { ...(headers || {}) } };
  if (body !== undefined && !raw) {
    opts.headers['content-type'] = 'application/json';
    opts.body = JSON.stringify(body);
  } else if (body !== undefined) {
    opts.body = body;
  }
  const res = await fetch(`/api${path}`, opts);
  let data = null;
  try {
    data = await res.json();
  } catch {
    throw new Error(`接口返回异常（HTTP ${res.status}）`);
  }
  if (!data || data.ok === false) throw new Error((data && data.error) || `HTTP ${res.status}`);
  return data;
}

function toast(message, kind = '') {
  const node = el('div', { class: `toast ${kind}`, text: message });
  $('#toasts').appendChild(node);
  setTimeout(() => {
    node.style.transition = 'opacity .3s';
    node.style.opacity = '0';
    setTimeout(() => node.remove(), 320);
  }, kind === 'err' ? 6000 : 3200);
}

function modal({ title, body, footer, width }) {
  const root = $('#modalRoot');
  clear(root);
  const box = el(
    'div',
    { class: 'modal', style: width ? { width } : null },
    el('div', { class: 'modal-head' }, el('h3', { text: title }), el('div', { class: 'spacer', style: { flex: '1' } }), el('button', { class: 'ghost sm', text: '关闭', onClick: closeModal })),
    el('div', { class: 'modal-body' }, body),
    footer ? el('div', { class: 'modal-foot' }, footer) : null,
  );
  const mask = el('div', { class: 'modal-mask', onClick: (e) => { if (e.target === mask) closeModal(); } }, box);
  root.appendChild(mask);
  return { close: closeModal, box };
}

function closeModal() {
  clear($('#modalRoot'));
}

/* -------------------------------------------------------------- 格式化 */

const LEVEL_LABEL = { L0: 'public', L1: 'internal', L2: 'personal', L3: 'secret' };
const fmtBytes = (n) => {
  if (n == null) return '-';
  const u = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  let v = Number(n);
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v >= 10 || i === 0 ? Math.round(v) : v.toFixed(1)}${u[i]}`;
};
const fmtTime = (s) => (s ? String(s).replace('T', ' ').replace('Z', '').slice(0, 16) : '-');
const num = (n) => (n == null ? '-' : Number(n).toLocaleString('zh-CN'));

function levelTag(l) {
  return el('span', { class: `tag ${l || 'L3'}`, text: `${l || 'L3'} ${LEVEL_LABEL[l] || ''}`.trim() });
}
function domainTag(d) {
  return el('span', { class: 'tag domain', text: d || '-' });
}

/* ---------------------------------------------------------------- 状态 */

const state = { meta: null, stats: null, view: 'dashboard' };

async function refreshMeta() {
  state.meta = await api('/meta');
  const foot = $('#vaultFoot');
  foot.textContent = state.meta.vault.dir;
  foot.title = `vault_id: ${state.meta.vault.id}`;
  const avail = state.meta.availability;
  const badge = $('#availBadge');
  badge.className = `badge ${avail.state === 'full' ? 'ok' : 'warn'}`;
  badge.textContent = `可用状态：${avail.label}`;
  badge.title = avail.detail + (avail.hint ? `\n${avail.hint}` : '');
  const provs = state.meta.providers || [];
  const withKey = provs.filter((p) => p.has_key && p.name !== 'mock');
  const mb = $('#modelBadge');
  mb.className = `badge ${withKey.length ? 'accent' : 'warn'}`;
  mb.textContent = withKey.length ? `模型：${withKey[0].name}` : '模型：未配置 key';
  mb.title = provs.map((p) => `${p.name}: ${p.chat_model}${p.has_key ? '（已配 key）' : '（无 key）'}`).join('\n');
}

/* ---------------------------------------------------------------- 路由 */

const ROUTES = {
  dashboard: { title: '概览', render: viewDashboard },
  library: { title: '资料库', render: viewLibrary },
  search: { title: '全文检索', render: viewSearch },
  ask: { title: '提问', render: viewAsk },
  graph: { title: '实体与关系', render: viewGraph },
  review: { title: '审核队列', render: viewReview },
  data: { title: '数据库查询', render: viewData },
  self: { title: '数字分身', render: viewSelf },
  settings: { title: '设置', render: viewSettings },
};

async function route() {
  const hash = location.hash.replace(/^#\/?/, '') || 'dashboard';
  const name = hash.split('/')[0].split('?')[0];
  const view = ROUTES[name] || ROUTES.dashboard;
  state.view = ROUTES[name] ? name : 'dashboard';
  $('#viewTitle').textContent = view.title;
  document.querySelectorAll('.nav-item').forEach((a) => a.classList.toggle('active', a.dataset.route === state.view));
  const content = clear($('#content'));
  content.appendChild(el('div', { class: 'empty' }, el('span', { class: 'spinner' }), ' 加载中…'));
  try {
    const node = await view.render(hash);
    clear(content).appendChild(node);
  } catch (e) {
    clear(content).appendChild(
      el('div', { class: 'card' },
        el('h3', { text: '加载失败' }),
        el('div', { class: 'mono-block', text: e.message }),
        el('div', { class: 'hint', text: '如果是连接问题：确认 kg web 仍在运行；如果接口 500，查看终端日志。' }),
      ),
    );
  }
}

/* ============================================================== 概览 */

async function viewDashboard() {
  const [{ stats, graph, reviews }, health] = await Promise.all([
    api('/stats'),
    api('/health/graph').catch(() => null),
  ]);
  state.stats = stats;
  const c = stats.counts;
  const wrap = el('div', { class: 'view' });

  const avail = state.meta.availability;
  if (avail.state !== 'full') {
    wrap.appendChild(
      el('div', { class: 'card', style: { borderColor: 'rgba(229,181,103,.35)' } },
        el('h3', {}, '⚠ 当前处于降级状态'),
        el('div', { class: 'hint', text: avail.detail }),
        el('div', { class: 'hint', text: `涉及生活域资料 ${avail.highLevelDocs} 份。${avail.hint || ''}` }),
      ),
    );
  }

  wrap.appendChild(
    el('div', { class: 'grid c4' },
      statCard('资料', c.docs, '份', `${num(c.chars)} 字符 · ${num(c.mentions)} 处提及`),
      statCard('分块', c.chunks, '个', `平均 ${c.docs ? Math.round(c.chars / Math.max(1, c.chunks)) : 0} 字/块`),
      statCard('实体', c.entities, '个', `${num(c.edges)} 条关系 · ${num(c.evidences)} 条证据`),
      statCard('待审', c.reviews, '项', c.reviews ? '建议每周清一次' : '队列干净'),
    ),
  );

  // 域分布
  const domainRows = stats.byDomain || [];
  const sensRows = stats.bySens || [];
  const maxDomain = Math.max(1, ...domainRows.map((d) => d.c));
  wrap.appendChild(
    el('div', { class: 'grid c2' },
      el('div', { class: 'card' },
        el('h3', {}, '按域分布'),
        domainRows.length
          ? domainRows.map((d) =>
              el('div', { style: { marginBottom: '9px' } },
                el('div', { class: 'row', style: { fontSize: '12.5px', marginBottom: '3px' } },
                  domainTag(d.domain), el('span', { class: 'dim', text: `${d.c} 份` }),
                  el('span', { class: 'right muted', text: `${Math.round((d.c / Math.max(1, c.docs)) * 100)}%` })),
                el('div', { class: 'bar' }, el('i', { style: { width: `${(d.c / maxDomain) * 100}%` } })),
              ))
          : el('div', { class: 'empty', text: '还没有资料' }),
      ),
      el('div', { class: 'card' },
        el('h3', {}, '按敏感度分布', el('span', { class: 'sub', text: '决定模型路由' })),
        sensRows.map((s) =>
          el('div', { class: 'row', style: { marginBottom: '8px' } },
            levelTag(s.sensitivity), el('span', { class: 'dim', text: `${s.c} 份` }),
            el('span', { class: 'right muted', text: s.sensitivity === 'L2' || s.sensitivity === 'L3' ? '只能本地处理' : '可外发' })),
        ),
        el('div', { class: 'divider' }),
        el('div', { class: 'hint', text: 'L2/L3 资料的语义加工只能走本地模型；未就绪时仍可存储、看原文、关键词检索（fail-closed，不会降级到外部）。' }),
      ),
    ),
  );

  // 最近资料
  const recent = stats.recent || [];
  wrap.appendChild(
    el('div', { class: 'card' },
      el('h3', {}, '最近入库', el('span', { class: 'sub', text: '点标题看详情' })),
      recent.length
        ? el('div', { class: 'tbl-wrap' }, el('table', { class: 'tbl' },
            el('thead', {}, el('tr', {}, ['标题', '域', '等级', '状态', '入库时间'].map((t) => el('th', { text: t })))),
            el('tbody', {}, recent.map((d) =>
              el('tr', {},
                el('td', {}, el('a', { href: '#/library', class: 'rt', style: { cursor: 'pointer', color: 'inherit' }, text: d.title, onClick: () => openDoc(d.doc_id) })),
                el('td', {}, domainTag(d.domain)),
                el('td', {}, levelTag(d.sensitivity)),
                el('td', { class: 'muted', text: d.status }),
                el('td', { class: 'muted', text: fmtTime(d.created_at) }),
              ))),
          ))
        : el('div', { class: 'empty', text: '还没有资料，点右上角「＋ 入库」开始' }),
    ),
  );

  // 健康 + 快捷动作
  const findings = health?.findings || [];
  wrap.appendChild(
    el('div', { class: 'grid c2' },
      el('div', { class: 'card' },
        el('h3', {}, '图谱体检', el('span', { class: 'sub', text: '每月一次' })),
        el('div', { class: 'kv' },
          el('dt', { text: '实体' }), el('dd', { text: `${num(graph.entities)}（已合并 ${graph.merged}）` }),
          el('dt', { text: '边' }), el('dd', { text: `${num(graph.edges)} 条，证据 ${num(graph.evidence)} 条` }),
          el('dt', { text: '孤儿率' }), el('dd', { text: `${(graph.orphanRate * 100).toFixed(1)}%（目标 ≤20%）` }),
          el('dt', { text: 'RELATED_TO' }), el('dd', { text: `${(graph.relatedRatio * 100).toFixed(1)}%（目标 ≤15%）` }),
        ),
        el('div', { class: 'divider' }),
        findings.length
          ? findings.slice(0, 4).map((f) =>
              el('div', { style: { marginBottom: '7px', fontSize: '12.5px' } },
                el('span', { class: f.level === 'error' ? 'tag L3' : 'tag L2', text: f.level === 'error' ? '错误' : f.level === 'warn' ? '警告' : '提示' }),
                ' ', el('b', { text: f.title }), el('span', { class: 'muted', text: ` — ${f.detail}` })))
          : el('div', { class: 'hint', text: '✓ 没有发现问题' }),
      ),
      el('div', { class: 'card' },
        el('h3', {}, '快捷动作'),
        el('div', { class: 'row tight', style: { flexWrap: 'wrap' } },
          btn('入库资料', () => openUpload(), 'primary'),
          btn('全文检索', () => (location.hash = '#/search')),
          btn('提问', () => (location.hash = '#/ask')),
          btn('抽取实体', () => runExtractDialog()),
          btn('一致性校验', async () => {
            toast('正在校验 sha256…');
            const r = await api('/verify', { method: 'POST' });
            toast(r.ok ? `校验通过：${r.stats.files} 个文件、${r.stats.checked} 个哈希` : `发现 ${r.problems.length} 个问题`, r.ok ? 'ok' : 'warn');
            openVerifyResult(r);
          }),
          btn('备份', async () => {
            const r = await api('/backup', { method: 'POST' });
            toast(`备份完成：${fmtBytes(r.bytes)} → ${r.file}`, 'ok');
          }),
          btn('导出', () => openExport()),
        ),
        el('div', { class: 'divider' }),
        el('div', { class: 'hint' },
          '铁律：原始不改、产物可重建、一切带 run_id；每条边必须有原文引用；没有 Golden Set 就不许改 prompt；数据比代码活得久。'),
      ),
    ),
  );

  return wrap;
}

function statCard(k, v, unit, hint) {
  return el('div', { class: 'stat' },
    el('div', { class: 'k', text: k }),
    el('div', { class: 'v' }, num(v), el('small', { text: unit || '' })),
    el('div', { class: 'hint', text: hint || '' }),
  );
}

function btn(label, onClick, cls) {
  return el('button', { class: cls || '', text: label, onClick });
}

/* ============================================================= 资料库 */

async function viewLibrary() {
  const wrap = el('div', { class: 'view' });
  const filter = { q: '', domain: '', sensitivity: '', status: '' };

  const searchInput = el('input', { placeholder: '按标题 / 文件名 / doc_id 过滤…', style: { maxWidth: '280px' }, onInput: (e) => { filter.q = e.target.value; reload(); } });
  const domainSel = el('select', { style: { maxWidth: '150px' }, onChange: (e) => { filter.domain = e.target.value; reload(); } },
    el('option', { value: '', text: '全部域' }),
    ...Object.entries(state.meta.domains || {}).map(([k, d]) => el('option', { value: k, text: `${k}（${d.label || ''}）` })),
  );
  const sensSel = el('select', { style: { maxWidth: '140px' }, onChange: (e) => { filter.sensitivity = e.target.value; reload(); } },
    el('option', { value: '', text: '全部等级' }),
    ['L0', 'L1', 'L2', 'L3'].map((l) => el('option', { value: l, text: `${l} ${LEVEL_LABEL[l]}` })),
  );
  const statusSel = el('select', { style: { maxWidth: '140px' }, onChange: (e) => { filter.status = e.target.value; reload(); } },
    el('option', { value: '', text: '全部状态' }),
    ['chunked', 'extracted', 'parsed', 'needs_ocr', 'failed', 'registered'].map((s) => el('option', { value: s, text: s })),
  );

  const listHost = el('div');
  wrap.appendChild(
    el('div', { class: 'card' },
      el('div', { class: 'row' },
        searchInput, domainSel, sensSel, statusSel,
        el('div', { class: 'right row tight' },
          btn('＋ 入库资料', () => openUpload(), 'primary'),
          btn('刷新', () => { refreshMeta(); reload(); }),
        ),
      ),
    ),
  );
  wrap.appendChild(listHost);

  let page = { limit: 50, offset: 0 };
  async function reload() {
    const qs = new URLSearchParams({ limit: page.limit, offset: page.offset });
    for (const [k, v] of Object.entries(filter)) if (v) qs.set(k, v);
    const r = await api(`/docs?${qs}`);
    clear(listHost);
    if (!r.items.length) {
      listHost.appendChild(el('div', { class: 'card' }, el('div', { class: 'empty', text: '没有匹配的资料' })));
      return;
    }
    const table = el('table', { class: 'tbl' },
      el('thead', {}, el('tr', {}, ['标题', '域', '等级', '状态', '分块', '字数', '文档日期', '操作'].map((t) => el('th', { text: t })))),
      el('tbody', {}, r.items.map((d) =>
        el('tr', {},
          el('td', {}, el('a', { href: '#', style: { color: 'var(--text)', textDecoration: 'none', fontWeight: '520' }, text: d.title, onClick: (e) => { e.preventDefault(); openDoc(d.doc_id); } }),
            el('div', { class: 'muted mono', text: d.doc_id })),
          el('td', {}, domainTag(d.domain)),
          el('td', {}, levelTag(d.sensitivity)),
          el('td', { class: 'muted', text: d.status }),
          el('td', { class: 'num', text: d.chunks ?? 0 }),
          el('td', { class: 'num', text: num(d.char_count) }),
          el('td', { class: 'muted', text: d.observed_at || '-' }),
          el('td', {}, el('div', { class: 'row tight' },
            el('button', { class: 'sm ghost', text: '详情', onClick: () => openDoc(d.doc_id) }),
            el('button', { class: 'sm ghost', text: '重解析', onClick: async () => {
              try { const x = await api(`/doc/${encodeURIComponent(d.doc_id)}/reparse`, { method: 'POST' }); toast(`已重解析：${x.chunks ?? 0} 个分块`, 'ok'); reload(); }
              catch (e) { toast(e.message, 'err'); }
            } }),
          )),
        ))),
    );
    listHost.appendChild(
      el('div', { class: 'card' },
        el('div', { class: 'row', style: { marginBottom: '10px' } },
          el('span', { class: 'dim', text: `共 ${r.total} 份，显示 ${r.items.length} 份` }),
          el('div', { class: 'right row tight' },
            el('button', { class: 'sm', text: '上一页', disabled: page.offset === 0, onClick: () => { page.offset = Math.max(0, page.offset - page.limit); reload(); } }),
            el('button', { class: 'sm', text: '下一页', disabled: page.offset + page.limit >= r.total, onClick: () => { page.offset += page.limit; reload(); } }),
          )),
        el('div', { class: 'tbl-wrap' }, table),
      ),
    );
  }

  await reload();
  return wrap;
}

/* ------------------------------------------------------- 上传 */

function openUpload() {
  const fileInput = el('input', { type: 'file', multiple: true, style: { display: 'none' } });
  const domainSel = el('select', {}, el('option', { value: '', text: '自动判定（推荐）' }),
    ...Object.entries(state.meta.domains || {}).map(([k]) => el('option', { value: k, text: k })));
  const sensSel = el('select', {}, el('option', { value: '', text: '跟随域默认' }), ['L0', 'L1', 'L2', 'L3'].map((l) => el('option', { value: l, text: `${l} ${LEVEL_LABEL[l]}` })));
  const tagsInput = el('input', { placeholder: '标签，逗号分隔（可空）' });
  const resultHost = el('div');
  const dz = el('div', { class: 'dropzone' },
    el('span', { class: 'big', text: '⇪' }),
    el('div', { text: '拖拽文件到这里，或点击选择' }),
    el('div', { class: 'hint', style: { marginTop: '6px' }, text: '支持 md / txt / html / docx / xlsx / pdf（PDF 为尽力解析，扫描件会标记 needs_ocr）' }),
  );
  dz.addEventListener('click', () => fileInput.click());
  dz.addEventListener('dragover', (e) => { e.preventDefault(); dz.classList.add('over'); });
  dz.addEventListener('dragleave', () => dz.classList.remove('over'));
  dz.addEventListener('drop', (e) => {
    e.preventDefault();
    dz.classList.remove('over');
    doUpload([...e.dataTransfer.files]);
  });
  fileInput.addEventListener('change', () => doUpload([...fileInput.files]));

  async function doUpload(files) {
    if (!files.length) return;
    clear(resultHost);
    const rows = [];
    for (const f of files) {
      const row = el('div', { class: 'row', style: { padding: '6px 0', borderBottom: '1px solid var(--border)', fontSize: '13px' } },
        el('span', { text: f.name, style: { flex: '1', minWidth: '0', overflow: 'hidden', textOverflow: 'ellipsis' } }),
        el('span', { class: 'muted' }, el('span', { class: 'spinner' }), ' 解析中…'));
      rows.push({ f, row });
      resultHost.appendChild(row);
    }
    for (const { f, row } of rows) {
      const qs = new URLSearchParams({ name: f.name });
      if (domainSel.value) qs.set('domain', domainSel.value);
      if (sensSel.value) qs.set('sensitivity', sensSel.value);
      if (tagsInput.value) qs.set('tags', tagsInput.value);
      try {
        const r = await api(`/upload?${qs}`, { method: 'POST', body: f, raw: true, headers: { 'content-type': 'application/octet-stream' } });
        const x = r.result;
        clear(row);
        const ok = x.ok && !x.skipped;
        append(row, [
          el('span', { text: f.name, style: { flex: '1', minWidth: '0', overflow: 'hidden', textOverflow: 'ellipsis' } }),
          el('span', { class: ok ? 'tag L0' : 'tag L2', text: x.skipped ? '已存在' : ok ? '入库成功' : '失败' }),
          x.domain ? domainTag(x.domain) : null,
          x.sensitivity ? levelTag(x.sensitivity) : null,
          el('span', { class: 'muted', text: x.chunks != null ? `${x.chunks} 分块` : '' }),
          el('span', { class: 'muted', text: x.reason || (x.warnings || []).join('; ') || '' }),
        ]);
      } catch (e) {
        clear(row);
        append(row, [el('span', { text: f.name, style: { flex: '1' } }), el('span', { class: 'tag L3', text: '失败' }), el('span', { class: 'muted', text: e.message })]);
      }
    }
    toast('上传处理完成', 'ok');
    setTimeout(() => { refreshMeta(); route(); }, 600);
  }

  modal({
    title: '入库资料',
    body: el('div', {},
      el('div', { class: 'grid c3', style: { marginBottom: '12px' } },
        el('label', { class: 'field' }, el('span', { text: '域（不选则自动判定）' }), domainSel),
        el('label', { class: 'field' }, el('span', { text: '敏感度（不选则跟随域）' }), sensSel),
        el('label', { class: 'field' }, el('span', { text: '标签' }), tagsInput),
      ),
      dz, fileInput,
      el('div', { class: 'hint', style: { marginTop: '10px' } },
        '定级规则：显式选择 > 文件 front matter > 目录前缀 > 关键词规则 > 默认 personal。多条命中取最高等级。'),
      resultHost,
    ),
  });
}

/* ------------------------------------------------------- 文档详情 */

async function openDoc(docId) {
  let data;
  try {
    data = await api(`/doc/${encodeURIComponent(docId)}`);
  } catch (e) {
    return toast(e.message, 'err');
  }
  const { doc, chunks, edges, entities } = data;
  const body = el('div', {});

  body.appendChild(
    el('dl', { class: 'kv' },
      el('dt', { text: 'doc_id' }), el('dd', { class: 'mono', text: doc.doc_id }),
      el('dt', { text: '域 / 等级' }), el('dd', {}, domainTag(doc.domain), ' ', levelTag(doc.sensitivity)),
      el('dt', { text: '状态' }), el('dd', { text: `${doc.status} · ${doc.source_type} · ${fmtBytes(doc.bytes)} · ${num(doc.char_count)} 字符` }),
      el('dt', { text: '文档日期' }), el('dd', { text: `${doc.observed_at || '-'}（入库 ${fmtTime(doc.created_at)}）` }),
      el('dt', { text: '原始文件' }), el('dd', { class: 'mono', text: doc.uri }),
      el('dt', { text: '解析文本' }), el('dd', { class: 'mono', text: doc.parsed_uri || '（无）' }),
      doc.error ? el('dt', { text: '错误' }) : null, doc.error ? el('dd', { class: 'muted', text: doc.error }) : null,
    ),
  );

  // 元数据编辑
  const editDomain = el('select', {}, ['work', 'learn', 'life', 'home', 'health', 'finance'].map((d) => el('option', { value: d, text: d, selected: d === doc.domain })));
  editDomain.value = doc.domain;
  const editSens = el('select', {}, ['L0', 'L1', 'L2', 'L3'].map((l) => el('option', { value: l, text: `${l} ${LEVEL_LABEL[l]}`, selected: l === doc.sensitivity })));
  editSens.value = doc.sensitivity;
  const reasonInput = el('input', { placeholder: '降级必须写原因（留痕，方案 §16.6④）' });

  body.appendChild(el('div', { class: 'divider' }));
  body.appendChild(
    el('div', { class: 'row' },
      el('span', { class: 'dim', text: '调整定级：' }), el('div', { style: { width: '120px' } }, editDomain), el('div', { style: { width: '170px' } }, editSens),
      el('div', { style: { flex: '1', minWidth: '160px' } }, reasonInput),
      btn('保存', async () => {
        try {
          await api(`/doc/${encodeURIComponent(doc.doc_id)}`, { method: 'PATCH', body: { domain: editDomain.value, sensitivity: editSens.value, reason: reasonInput.value || undefined } });
          toast('已更新（变更已留痕）', 'ok');
          closeModal();
          route();
        } catch (e) { toast(e.message, 'err'); }
      }, 'primary sm'),
      btn('看全文', async () => {
        try {
          const r = await api(`/doc/${encodeURIComponent(doc.doc_id)}/markdown`);
          modal({ title: `全文：${r.title}`, body: el('div', { class: 'mono-block', style: { maxHeight: '68vh' }, text: r.markdown }) });
        } catch (e) { toast(e.message, 'err'); }
      }, 'sm'),
      btn('重解析', async () => {
        try { const x = await api(`/doc/${encodeURIComponent(doc.doc_id)}/reparse`, { method: 'POST' }); toast(`重解析完成：${x.chunks} 个分块`, 'ok'); closeModal(); route(); }
        catch (e) { toast(e.message, 'err'); }
      }, 'sm'),
      btn('删除', async () => {
        if (!confirm(`确定删除《${doc.title}》？会级联清理分块与证据（原始文件保留在 raw/）。`)) return;
        try { await api(`/doc/${encodeURIComponent(doc.doc_id)}`, { method: 'DELETE' }); toast('已删除', 'ok'); closeModal(); route(); }
        catch (e) { toast(e.message, 'err'); }
      }, 'sm danger'),
    ),
  );

  body.appendChild(el('div', { class: 'divider' }));
  body.appendChild(el('h3', { text: `分块（${chunks.length}）`, style: { fontSize: '13px' } }));
  const chunkHost = el('div', { class: 'scroll-y', style: { maxHeight: '320px' } });
  for (const c of chunks.slice(0, 300)) {
    const bodyEl = el('div', { class: 'chunk-body hidden', text: c.preview || '' });
    const head = el('div', { class: 'chunk-head' },
      el('span', { class: 'mono muted', text: `#${c.seq}` }),
      el('span', { text: c.section_path || '正文', style: { flex: '1', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }),
      el('span', { class: 'muted', text: `${c.char_end - c.char_start} 字` }),
      el('span', { class: 'mono muted', text: c.chunk_id }),
    );
    head.addEventListener('click', async () => {
      if (bodyEl.classList.contains('hidden')) {
        if (!bodyEl.dataset.loaded) {
          try {
            const r = await api(`/chunk/${encodeURIComponent(c.chunk_id)}`);
            bodyEl.textContent = r.chunk.text;
            bodyEl.dataset.loaded = '1';
          } catch (e) { bodyEl.textContent = e.message; }
        }
        bodyEl.classList.remove('hidden');
      } else bodyEl.classList.add('hidden');
    });
    chunkHost.appendChild(el('div', { class: 'chunk' }, head, bodyEl));
  }
  body.appendChild(chunkHost);

  if (entities.length) {
    body.appendChild(el('div', { class: 'divider' }));
    body.appendChild(el('h3', { text: `实体（${entities.length}）`, style: { fontSize: '13px' } }));
    body.appendChild(el('div', { class: 'row tight' },
      ...entities.slice(0, 60).map((e) => el('span', { class: 'tag', style: { cursor: 'pointer' }, text: `${e.type}·${e.name}`, onClick: () => { closeModal(); location.hash = `#/graph/${encodeURIComponent(e.entity_id)}`; } }))));
  }
  if (edges.length) {
    body.appendChild(el('div', { class: 'divider' }));
    body.appendChild(el('h3', { text: `关系（${edges.length}）`, style: { fontSize: '13px' } }));
    body.appendChild(el('div', {},
      ...edges.slice(0, 60).map((e) => el('div', { style: { fontSize: '12.5px', padding: '3px 0' } },
        el('span', { class: 'mono muted', text: e.src_id }),
        el('span', { text: ` —[${e.type}]→ `, style: { color: 'var(--accent)' } }),
        el('span', { class: 'mono muted', text: e.dst_id }),
        e.quote ? el('span', { class: 'muted', text: `  「${e.quote.slice(0, 40)}」` }) : null,
      ))));
  }

  modal({ title: doc.title, body });
}

/* ============================================================ 全文检索 */

async function viewSearch() {
  const wrap = el('div', { class: 'view' });
  const input = el('input', { placeholder: '输入中文/英文关键词或整句（自然语言问题也可以）…', autofocus: true });
  const domainSel = el('select', { style: { maxWidth: '150px' } },
    el('option', { value: '', text: '全部域' }),
    ...Object.keys(state.meta.domains || {}).map((k) => el('option', { value: k, text: k })));
  const maxSensSel = el('select', { style: { maxWidth: '150px' } },
    el('option', { value: '', text: '不限制等级' }),
    ['L0', 'L1', 'L2', 'L3'].map((l) => el('option', { value: l, text: `≤ ${l}` })));
  const limitSel = el('select', { style: { maxWidth: '100px' } }, [10, 20, 50].map((n) => el('option', { value: n, text: `${n} 条` })));
  const host = el('div');

  async function run() {
    const q = input.value.trim();
    if (!q) return;
    clear(host).appendChild(el('div', { class: 'card' }, el('div', { class: 'empty' }, el('span', { class: 'spinner' }), ' 检索中…')));
    const qs = new URLSearchParams({ q, limit: limitSel.value });
    if (domainSel.value) qs.set('domain', domainSel.value);
    if (maxSensSel.value) qs.set('maxSens', maxSensSel.value);
    try {
      const r = await api(`/search?${qs}`);
      clear(host);
      host.appendChild(
        el('div', { class: 'card' },
          el('div', { class: 'row', style: { marginBottom: '8px' } },
            el('span', { class: 'dim', text: `${r.items.length} 条结果` }),
            r.error ? el('span', { class: 'tag L3', text: r.error }) : null),
          r.items.length ? r.items.map(renderResult) : el('div', { class: 'empty', text: '没有结果。试试更短的词，或在「资料库」里确认已入库。' }),
        ),
      );
    } catch (e) {
      clear(host).appendChild(el('div', { class: 'card' }, el('div', { class: 'mono-block', text: e.message })));
    }
  }
  function renderResult(it, i) {
    return el('div', { class: 'result-item' },
      el('div', { class: 'rt', text: `${i + 1}. ${it.title}`, onClick: () => openDoc(it.doc_id) }),
      el('div', { class: 'meta' },
        el('span', { text: it.section_path || '正文' }), domainTag(it.domain), levelTag(it.sensitivity),
        el('span', { class: 'mono', text: it.chunk_id }), el('span', { text: `召回：${it.route}` })),
      el('div', { class: 'snip' }, ...(it.snippets || []).slice(0, 2).flatMap((s) =>
        [...partsToNodes(s), el('br', {})])),
      el('div', { class: 'hint', text: `来源：${it.parsed_uri || it.uri}` }),
    );
  }
  function partsToNodes(s) {
    if (Array.isArray(s.parts)) return s.parts.map((p) => (p.mark ? el('mark', { text: p.text }) : document.createTextNode(p.text)));
    return [document.createTextNode(s.text || '')];
  }

  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') run(); });
  wrap.appendChild(
    el('div', { class: 'card' },
      el('div', { class: 'row', style: { marginBottom: '10px' } }, input),
      el('div', { class: 'row' }, domainSel, maxSensSel, limitSel, btn('检索', run, 'primary'), el('div', { class: 'right hint', text: '中文用二元组分词 + BM25；长句自动放宽为 OR 召回' })),
    ),
  );
  wrap.appendChild(host);
  setTimeout(() => input.focus(), 60);
  return wrap;
}

/* ================================================================ 提问 */

async function viewAsk() {
  const wrap = el('div', { class: 'view' });
  const input = el('textarea', { placeholder: '用一句话提问，例如：生活数据外发需要什么授权？', style: { minHeight: '74px' } });
  const domainSel = el('select', { style: { maxWidth: '160px' } },
    el('option', { value: '', text: '全部域' }),
    ...Object.keys(state.meta.domains || {}).map((k) => el('option', { value: k, text: k })));
  const providerSel = el('select', { style: { maxWidth: '180px' } },
    el('option', { value: '', text: '默认 provider' }),
    ...(state.meta.providers || []).map((p) => el('option', { value: p.name, text: `${p.name}${p.has_key ? '' : '（无 key）'}` })));
  const retrieveOnly = el('input', { type: 'checkbox' });
  const host = el('div');

  async function run() {
    const question = input.value.trim();
    if (!question) return toast('请输入问题', 'warn');
    clear(host).appendChild(el('div', { class: 'card' }, el('div', { class: 'empty' }, el('span', { class: 'spinner' }), ' 检索并生成中…（生活域需本地模型；未就绪会 fail-closed）')));
    try {
      const r = await api('/ask', {
        method: 'POST',
        body: { question, domains: domainSel.value ? [domainSel.value] : undefined, provider: providerSel.value || undefined, retrieveOnly: retrieveOnly.checked },
      });
      clear(host);
      const card = el('div', { class: 'card' });
      card.appendChild(el('h3', {},
        retrieveOnly.checked ? '检索结果（未经过模型）' : '回答',
        el('span', { class: 'sub', text: `最高等级 ${r.ceiling || '-'}${r.provider ? ` · ${r.provider}/${r.model}` : ''}${r.route ? ` · 路由 ${r.route}` : ''}` })));
      if (r.error === 'NEEDS_AUTHORIZATION') {
        card.appendChild(el('div', { class: 'hint', style: { color: 'var(--yellow)' },
          html: '该请求涉及 L2/L3 数据，当前不允许外发。可选：<br>① 启用本地模型（Ollama）后重试<br>② 只查看原文（勾选「只检索不生成」）<br>③ 逐次授权：<code class="inline">kg policy grant --doc &lt;id&gt; --reason "…"</code>' }));
      } else if (r.error === 'LOCAL_UNAVAILABLE') {
        card.appendChild(el('div', { class: 'hint', style: { color: 'var(--yellow)' }, text: '本地模型未就绪，语义生成不可用（fail-closed，不会降级到外部 API）。下面是原文证据。' }));
      } else if (r.error) {
        card.appendChild(el('div', { class: 'hint', style: { color: 'var(--red)' }, text: r.error }));
      } else if (r.answer) {
        card.appendChild(el('div', { class: 'mono-block', style: { whiteSpace: 'pre-wrap', fontFamily: 'inherit', fontSize: '13.5px', lineHeight: '1.7' }, text: r.answer }));
      }
      const ev = r.evidence || [];
      if (ev.length) {
        card.appendChild(el('div', { class: 'divider' }));
        card.appendChild(el('h3', { style: { fontSize: '13px' }, text: `证据（${ev.length} 段）` }));
        ev.forEach((e, i) => {
          card.appendChild(el('div', { class: 'result-item' },
            el('div', { class: 'rt', text: `[A${i + 1}] ${e.title}`, onClick: () => openDoc(e.doc_id) }),
            el('div', { class: 'meta' }, el('span', { text: e.section_path || '正文' }), domainTag(e.domain), levelTag(e.sensitivity), el('span', { class: 'mono', text: e.chunk_id })),
            el('div', { class: 'snip', text: (e.text || '').slice(0, 420) })));
        });
      }
      if (r.relations?.length) {
        card.appendChild(el('div', { class: 'divider' }));
        card.appendChild(el('h3', { style: { fontSize: '13px' }, text: `图谱关系（${r.relations.length}）` }));
        card.appendChild(el('div', {}, ...r.relations.slice(0, 20).map((x, i) =>
          el('div', { style: { fontSize: '12.5px', padding: '2px 0' } },
            el('span', { class: 'muted', text: `[G${i + 1}] ` }),
            el('span', { class: 'mono', text: x.src_id }),
            el('span', { text: ` —[${x.type}]→ `, style: { color: 'var(--accent)' } }),
            el('span', { class: 'mono', text: x.dst_id })))));
      }
      host.appendChild(card);
    } catch (e) {
      clear(host).appendChild(el('div', { class: 'card' }, el('div', { class: 'mono-block', text: e.message })));
    }
  }

  wrap.appendChild(
    el('div', { class: 'card' },
      el('label', { class: 'field' }, el('span', { text: '问题' }), input),
      el('div', { class: 'row' },
        domainSel, providerSel,
        el('label', { class: 'row tight', style: { width: 'auto', gap: '6px' } }, retrieveOnly, el('span', { class: 'dim', text: '只检索不生成（零外发、秒回）' })),
        btn('提问', run, 'primary'),
      ),
      el('div', { class: 'hint', style: { marginTop: '10px' } },
        '回答严格基于资料并标注引用；资料不足时会明确说"不知道"。涉及 L2/L3 的上下文只能走本地模型。'),
    ),
  );
  wrap.appendChild(host);
  return wrap;
}

/* ============================================================ 图谱视图 */

async function viewGraph(hash) {
  const wrap = el('div', { class: 'view' });
  const params = hash.split('/').slice(1);
  let selectedId = params.length ? decodeURIComponent(params.join('/')) : null;

  const searchInput = el('input', { placeholder: '搜索实体名 / 别名…', onChange: (e) => loadList(e.target.value) });
  const listHost = el('div', { class: 'scroll-y' });
  const detailHost = el('div');

  async function loadList(q = '') {
    clear(listHost).appendChild(el('div', { class: 'empty' }, el('span', { class: 'spinner' })));
    const r = await api(`/entities?q=${encodeURIComponent(q)}&limit=80`);
    clear(listHost);
    if (!r.items.length) {
      listHost.appendChild(el('div', { class: 'empty', text: '没有实体。先「抽取实体」或手工添加。' }));
      return;
    }
    for (const e of r.items) {
      listHost.appendChild(
        el('div', { class: `list-item ${e.entity_id === selectedId ? 'active' : ''}`, onClick: () => { selectedId = e.entity_id; loadList(q); loadDetail(); } },
          el('span', { class: 'tag', text: e.type }),
          el('span', { text: e.name, style: { flex: '1', overflow: 'hidden', textOverflow: 'ellipsis' } }),
          el('span', { class: 'muted', text: `度 ${e.degree ?? 0}` }),
        ),
      );
    }
  }

  async function loadDetail() {
    clear(detailHost);
    if (!selectedId) {
      detailHost.appendChild(el('div', { class: 'card' }, el('div', { class: 'empty', text: '← 从左侧选一个实体，或点下方「随机看看」' }),
        el('div', { class: 'row', style: { justifyContent: 'center' } }, btn('随机看看', async () => {
          const r = await api('/entities?limit=50');
          if (r.items.length) { selectedId = r.items[Math.floor(Math.random() * r.items.length)].entity_id; loadList(searchInput.value); loadDetail(); }
        }))));
      return;
    }
    const [card, nb] = await Promise.all([
      api(`/entity/${encodeURIComponent(selectedId)}`),
      api(`/neighbors?id=${encodeURIComponent(selectedId)}&hops=1&limit=60`),
    ]);
    const e = card.entity;
    const box = el('div', { class: 'card' },
      el('h3', {}, el('span', { text: e.name }), el('span', { class: 'sub', text: `${e.type} · ${e.entity_id}` })),
      e.description ? el('div', { class: 'dim', style: { marginBottom: '10px' }, text: e.description }) : null,
      el('div', { class: 'row tight' }, domainTag(e.domain), levelTag(e.sensitivity),
        el('span', { class: 'muted', text: `置信 ${e.confidence ?? '-'} · 提及 ${card.mentions.length}` }),
        el('div', { class: 'right' }, btn('打开关系图', () => showGraphCanvas(nb), 'sm'))),
    );
    detailHost.appendChild(box);

    const relBox = el('div', { class: 'card' }, el('h3', { text: `关系（出 ${card.outgoing.length} / 入 ${card.incoming.length}）` }));
    const addRow = (x, dir) => {
      const otherId = dir === 'out' ? x.dst_id : x.src_id;
      relBox.appendChild(el('div', { class: 'result-item', style: { padding: '7px 0' } },
        el('div', { class: 'row', style: { fontSize: '12.8px' } },
          el('span', { class: 'mono muted', text: dir === 'out' ? e.name : otherId }),
          el('span', { text: dir === 'out' ? ` —[${x.type}]→ ` : ` ←[${x.type}]— `, style: { color: 'var(--accent)' } }),
          el('span', { class: 'mono', text: dir === 'out' ? otherId : e.name, style: { cursor: 'pointer', textDecoration: 'underline dotted' }, onClick: () => { selectedId = otherId; loadDetail(); } }),
          el('span', { class: 'right muted', text: `w=${x.weight}` })),
        x.description ? el('div', { class: 'hint', text: x.description }) : null));
    };
    card.outgoing.forEach((x) => addRow(x, 'out'));
    card.incoming.forEach((x) => addRow(x, 'in'));
    if (!card.outgoing.length && !card.incoming.length) relBox.appendChild(el('div', { class: 'empty', text: '还没有关系（可以在抽取后产生，或手工添加）' }));
    detailHost.appendChild(relBox);

    if (card.mentions.length) {
      const mb = el('div', { class: 'card' }, el('h3', { text: `出处（${card.mentions.length}）` }));
      card.mentions.slice(0, 20).forEach((m) => {
        mb.appendChild(el('div', { class: 'result-item', style: { padding: '6px 0' } },
          el('div', { class: 'rt', style: { fontSize: '13px' }, text: m.title, onClick: () => openDoc(m.doc_id) }),
          el('div', { class: 'meta' }, el('span', { class: 'mono', text: m.chunk_id }), el('span', { text: m.surface || '' }))));
      });
      detailHost.appendChild(mb);
    }
  }

  wrap.appendChild(
    el('div', { class: 'split' },
      el('div', {},
        el('div', { class: 'card' },
          el('h3', {}, '实体', el('span', { class: 'sub', text: '点选查看关系与证据' })),
          searchInput,
          el('div', { class: 'divider' }),
          listHost,
          el('div', { class: 'divider' }),
          el('div', { class: 'row tight' }, btn('全局关系图', () => showGlobalGraph(), 'sm'), btn('抽取实体', () => runExtractDialog(), 'sm')),
        ),
      ),
      detailHost,
    ),
  );
  await loadList();
  await loadDetail();
  return wrap;
}

/* ---------------------------------------------------- 关系图（canvas） */

function showGraphCanvas(nb) {
  const canvas = el('canvas', { id: 'graphCanvas' });
  modal({ title: `关系图（${nb.nodes.length} 节点 / ${nb.edges.length} 边）`, body: canvas, width: '900px' });
  setTimeout(() => drawForce(canvas, nb.nodes, nb.edges), 30);
}

async function showGlobalGraph() {
  const r = await api('/graph/view?n=60');
  const canvas = el('canvas', { id: 'graphCanvas' });
  modal({ title: `全局关系图（${r.nodes.length} 节点 / ${r.edges.length} 边，按度数取前 60）`, body: canvas, width: '900px' });
  setTimeout(() => drawForce(canvas, r.nodes, r.edges), 30);
}

function drawForce(canvas, rawNodes, rawEdges) {
  const dpr = window.devicePixelRatio || 1;
  const W = canvas.clientWidth || 860;
  const H = canvas.clientHeight || 460;
  canvas.width = W * dpr;
  canvas.height = H * dpr;
  const ctx = canvas.getContext('2d');
  ctx.scale(dpr, dpr);

  const nodes = rawNodes.map((n, i) => ({
    ...n,
    id: n.id || n.entity_id,
    x: W / 2 + Math.cos((i / rawNodes.length) * Math.PI * 2) * (120 + Math.random() * 90),
    y: H / 2 + Math.sin((i / rawNodes.length) * Math.PI * 2) * (90 + Math.random() * 70),
    vx: 0,
    vy: 0,
  }));
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const edges = rawEdges
    .map((e) => ({ ...e, s: byId.get(e.src_id), t: byId.get(e.dst_id) }))
    .filter((e) => e.s && e.t);

  let alpha = 1;
  let iter = 0;
  const tick = () => {
    // 斥力
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        const a = nodes[i];
        const b = nodes[j];
        let dx = b.x - a.x;
        let dy = b.y - a.y;
        let d2 = dx * dx + dy * dy;
        if (d2 < 1) { dx = Math.random() - 0.5; dy = Math.random() - 0.5; d2 = 1; }
        const f = 1600 / d2;
        const d = Math.sqrt(d2);
        a.vx -= (dx / d) * f;
        a.vy -= (dy / d) * f;
        b.vx += (dx / d) * f;
        b.vy += (dy / d) * f;
      }
    }
    // 引力（边）
    for (const e of edges) {
      const dx = e.t.x - e.s.x;
      const dy = e.t.y - e.s.y;
      const d = Math.sqrt(dx * dx + dy * dy) || 1;
      const f = (d - 90) * 0.012;
      e.s.vx += (dx / d) * f;
      e.s.vy += (dy / d) * f;
      e.t.vx -= (dx / d) * f;
      e.t.vy -= (dy / d) * f;
    }
    // 向心力 + 积分
    for (const n of nodes) {
      n.vx += (W / 2 - n.x) * 0.004;
      n.vy += (H / 2 - n.y) * 0.004;
      n.x += n.vx * alpha;
      n.y += n.vy * alpha;
      n.vx *= 0.82;
      n.vy *= 0.82;
      n.x = Math.max(24, Math.min(W - 24, n.x));
      n.y = Math.max(20, Math.min(H - 20, n.y));
    }
    alpha *= 0.985;
    iter++;

    // 绘制
    ctx.clearRect(0, 0, W, H);
    ctx.lineWidth = 1;
    for (const e of edges) {
      ctx.strokeStyle = 'rgba(91,157,255,0.22)';
      ctx.beginPath();
      ctx.moveTo(e.s.x, e.s.y);
      ctx.lineTo(e.t.x, e.t.y);
      ctx.stroke();
    }
    const palette = { Person: '#5b9dff', Organization: '#a78bfa', Project: '#3ecf8e', System: '#38bdf8', Concept: '#e5b567', Document: '#7dd3a0', Default: '#98a2b3' };
    for (const n of nodes) {
      const color = palette[n.type] || palette.Default;
      ctx.beginPath();
      ctx.arc(n.x, n.y, 5.5, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
      ctx.strokeStyle = 'rgba(0,0,0,.5)';
      ctx.stroke();
      ctx.fillStyle = 'rgba(230,233,239,.82)';
      ctx.font = '11px -apple-system, "Microsoft YaHei", sans-serif';
      ctx.textAlign = 'center';
      const label = String(n.name || '').slice(0, 10);
      ctx.fillText(label, n.x, n.y - 10);
    }
    if (iter < 260) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
}

/* ============================================================ 审核队列 */

async function viewReview() {
  const wrap = el('div', { class: 'view' });
  const host = el('div');
  const KIND_LABEL = { entity_merge: '实体合并候选', edge_low_conf: '低置信边', schema_miss: '本体外类型', doc_classify: '定级待复核' };

  async function load() {
    clear(host).appendChild(el('div', { class: 'card' }, el('div', { class: 'empty' }, el('span', { class: 'spinner' }))));
    const r = await api('/review');
    clear(host);
    if (!r.items.length) {
      host.appendChild(el('div', { class: 'card' }, el('div', { class: 'empty', text: '✓ 审核队列是空的' }),
        el('div', { class: 'hint', style: { textAlign: 'center' }, text: '方案建议：每周只审合并候选，其余一律放过——审核成本决定这个库能不能活。' })));
      return;
    }
    const table = el('table', { class: 'tbl' },
      el('thead', {}, el('tr', {}, ['类型', '内容', '时间', '操作'].map((t) => el('th', { text: t })))),
      el('tbody', {}, r.items.map((it) => {
        const p = it.payload || {};
        let summary = '';
        if (it.kind === 'entity_merge') summary = `${p.keepName || p.keepId} ⇄ ${p.dropName || p.dropId}（相似度 ${p.sim ?? '?'}）`;
        else if (it.kind === 'edge_low_conf') summary = `${p.src} —[${p.type}]→ ${p.dst}「${(p.quote || '').slice(0, 30)}」`;
        else if (it.kind === 'schema_miss') summary = (p.errors || []).join('; ');
        else if (it.kind === 'doc_classify') summary = `${p.title} → ${p.domain}/${p.sensitivity}（${(p.reasons || []).join('；')}）`;
        return el('tr', {},
          el('td', {}, el('span', { class: 'tag', text: KIND_LABEL[it.kind] || it.kind })),
          el('td', { text: summary, style: { maxWidth: '480px' } }),
          el('td', { class: 'muted', text: fmtTime(it.created_at) }),
          el('td', {}, el('div', { class: 'row tight' },
            el('button', { class: 'sm primary', text: '通过', onClick: async () => {
              try { await api(`/review/${encodeURIComponent(it.item_id)}/decide`, { method: 'POST', body: { approve: true } }); toast('已通过', 'ok'); load(); }
              catch (e) { toast(e.message, 'err'); }
            } }),
            el('button', { class: 'sm', text: '拒绝', onClick: async () => {
              const note = prompt('拒绝原因（可空）：') || '';
              try { await api(`/review/${encodeURIComponent(it.item_id)}/decide`, { method: 'POST', body: { approve: false, note } }); toast('已拒绝', 'ok'); load(); }
              catch (e) { toast(e.message, 'err'); }
            } }),
          )),
        );
      })),
    );
    host.appendChild(el('div', { class: 'card' },
      el('div', { class: 'row', style: { marginBottom: '8px' } },
        el('span', { class: 'dim', text: `${r.items.length} 项待审` }),
        el('div', { class: 'right' }, el('button', { class: 'sm', text: '刷新', onClick: load }))),
      el('div', { class: 'tbl-wrap' }, table)));
  }
  await load();
  wrap.appendChild(host);
  return wrap;
}

/* ============================================================ 数据查询 */

async function viewData() {
  const wrap = el('div', { class: 'view' });
  const tabs = [
    { key: 'sql', label: 'SQL 查询' },
    { key: 'stats', label: '规模统计' },
    { key: 'runs', label: '运行台账' },
    { key: 'audit', label: '外发审计' },
    { key: 'maint', label: '维护动作' },
  ];
  let cur = 'sql';
  const tabBar = el('div', { class: 'row', style: { marginBottom: '14px' } });
  const host = el('div');

  const sqlInput = el('textarea', { class: 'mono', style: { minHeight: '110px' }, text: 'SELECT doc_id, title, domain, sensitivity, status, char_count FROM doc ORDER BY created_at DESC LIMIT 20;' });
  const sqlOut = el('div');

  async function runSql() {
    clear(sqlOut).appendChild(el('div', { class: 'row' }, el('span', { class: 'spinner' }), ' 执行中…'));
    try {
      const r = await api('/sql', { method: 'POST', body: { sql: sqlInput.value } });
      clear(sqlOut);
      if (!r.rows.length) return sqlOut.appendChild(el('div', { class: 'empty', text: '（0 行）' }));
      const cols = r.columns;
      sqlOut.appendChild(
        el('div', { class: 'tbl-wrap' },
          el('table', { class: 'tbl' },
            el('thead', {}, el('tr', {}, cols.map((c) => el('th', { text: c })))),
            el('tbody', {}, r.rows.slice(0, 500).map((row) =>
              el('tr', {}, cols.map((c) => el('td', { text: row[c] == null ? '' : String(row[c]), style: { maxWidth: '320px', overflow: 'hidden', textOverflow: 'ellipsis' } }))))),
          )),
        el('div', { class: 'hint', text: `${r.rows.length} 行${r.rows.length > 500 ? '（只显示前 500）' : ''}` }),
      );
    } catch (e) {
      clear(sqlOut).appendChild(el('div', { class: 'mono-block', text: e.message }));
    }
  }

  const SCHEMA_HELP = [
    ['doc', '文档台账：doc_id/sha256/uri/title/domain/sensitivity/status/observed_at/char_count'],
    ['chunk', '分块：chunk_id/doc_id/seq/section_path/text/seg/char_start/char_end'],
    ['entity', '实体：entity_id/type/name/aliases_json/description/merged_into/confidence'],
    ['edge', '关系：edge_id/src_id/dst_id/type/description/weight/confidence/cross_domain'],
    ['edge_evidence', '证据：edge_id/chunk_id/doc_id/quote（每条边必须能追到原文）'],
    ['extraction', '抽取原样：payload_json/ok/reject_reason/chunk_hash'],
    ['review', '审核队列：kind/ref_id/payload_json/status'],
    ['egress', '外发审计：purpose/route/decision/doc_ids/tokens/ok'],
    ['run', '运行台账：stage/model/prompt_ver/tokens/cost/status'],
    ['self_log', '决策日志索引：date/domain/stakes/mood/confidence'],
  ];

  async function renderTab() {
    clear(host);
    if (cur === 'sql') {
      host.appendChild(el('div', { class: 'card' },
        el('h3', {}, '只读 SQL 控制台', el('span', { class: 'sub', text: 'catalog.db · 只允许 SELECT/PRAGMA/WITH/EXPLAIN' })),
        sqlInput,
        el('div', { class: 'row', style: { marginTop: '10px' } },
          btn('执行', runSql, 'primary'),
          btn('复制示例', () => { sqlInput.value = 'SELECT type, COUNT(*) c FROM entity GROUP BY type ORDER BY c DESC;'; }, 'sm ghost'),
          el('div', { class: 'right hint', text: '提示：Web 界面每张表都能查，也可以用 kg sql 或 sqlite3' })),
        el('div', { class: 'divider' }),
        el('div', { class: 'grid c2' }, SCHEMA_HELP.map(([t, d]) =>
          el('div', { style: { fontSize: '12.3px' } },
            el('code', { class: 'inline', text: t }), el('span', { class: 'muted', text: ` ${d}` })))),
      ));
      host.appendChild(el('div', { class: 'card' }, sqlOut));
      return;
    }
    if (cur === 'stats') {
      const s = await api('/stats');
      host.appendChild(el('div', { class: 'card' },
        el('h3', {}, '表行数'),
        el('div', { class: 'grid c4' }, Object.entries(s.tables).map(([k, v]) => statCard(k, v, '行'))),
      ));
      const block = (title, rows, k1, k2) => el('div', { class: 'card' },
        el('h3', {}, title),
        el('div', { class: 'tbl-wrap' }, el('table', { class: 'tbl' },
          el('thead', {}, el('tr', {}, el('th', { text: k1 }), el('th', { text: k2 }))),
          el('tbody', {}, rows.map((r) => el('tr', {}, el('td', { text: r[k1] || '-' }), el('td', { class: 'num', text: r[k2] ?? r.c })))))));
      host.appendChild(el('div', { class: 'grid c2' },
        block('按域', s.stats.byDomain, 'domain', 'c'),
        block('按等级', s.stats.bySens, 'sensitivity', 'c'),
        block('按状态', s.stats.byStatus, 'status', 'c'),
        block('按格式', s.stats.byType, 'source_type', 'c'),
        block('实体类型', s.stats.entByType, 'type', 'c'),
        block('关系类型', s.stats.edgeByType, 'type', 'c'),
      ));
      return;
    }
    if (cur === 'runs') {
      const r = await api('/runs');
      const head = el('tr', {}, ['run_id', 'stage', 'model', 'prompt', 'token', '耗时', '状态'].map((t) => el('th', { text: t })));
      const rows = r.items.map((x) =>
        el(
          'tr',
          {},
          el('td', { class: 'mono', text: x.run_id }),
          el('td', { text: x.stage }),
          el('td', { class: 'muted', text: x.model || '-' }),
          el('td', { class: 'muted', text: x.prompt_ver || '-' }),
          el('td', { class: 'num', text: `${x.tokens_in ?? 0}/${x.tokens_out ?? 0}` }),
          el('td', { class: 'muted', text: x.ended_at ? `${((Date.parse(x.ended_at) - Date.parse(x.started_at)) / 1000).toFixed(1)}s` : '运行中' }),
          el('td', { text: x.status }),
        ),
      );
      host.appendChild(
        el('div', { class: 'card' },
          el('h3', {}, 'run 台账', el('span', { class: 'sub', text: '一切下游产物都带 run_id，可重放' })),
          el('div', { class: 'tbl-wrap' }, el('table', { class: 'tbl' }, el('thead', {}, head), el('tbody', {}, rows))),
        ),
      );
      return;
    }
    if (cur === 'audit') {
      const eg = await api('/egress');
      const grants = await api('/grants');
      const egHead = el('tr', {}, ['时间', '用途', '路由', '决策', '等级', '文档', 'token', 'ok'].map((t) => el('th', { text: t })));
      const egRows = eg.items.map((x) =>
        el(
          'tr',
          {},
          el('td', { class: 'muted', text: fmtTime(x.at) }),
          el('td', { text: x.purpose }),
          el('td', {}, el('span', { class: `tag ${x.route === 'local_only' ? 'L2' : 'L0'}`, text: x.route })),
          el('td', { text: x.decision }),
          el('td', {}, levelTag(x.sensitivity)),
          el('td', { class: 'mono muted', text: String(x.doc_ids || '').replace(/[[\]"]/g, '').slice(0, 40) }),
          el('td', { class: 'num', text: `${x.tokens_in ?? 0}/${x.tokens_out ?? 0}` }),
          el('td', { text: x.ok ? '✓' : '✗' }),
        ),
      );
      const egBody = eg.items.length
        ? el('div', { class: 'tbl-wrap' }, el('table', { class: 'tbl' }, el('thead', {}, egHead), el('tbody', {}, egRows)))
        : el('div', { class: 'empty', text: '还没有外发记录' });
      host.appendChild(
        el('div', { class: 'card' },
          el('h3', {}, '外发审计', el('span', { class: 'sub', text: '每一次模型调用（含被拒绝的）都留档' })),
          egBody,
        ),
      );

      const gHead = el('tr', {}, ['grant_id', '文档', '期限', '状态', '原因'].map((t) => el('th', { text: t })));
      const gRows = grants.items.map((g) =>
        el(
          'tr',
          {},
          el('td', { class: 'mono', text: g.grant_id }),
          el('td', { class: 'mono muted', text: g.doc_id }),
          el('td', { class: 'muted', text: fmtTime(g.expires) }),
          el('td', {}, el('span', { class: `tag ${g.status === 'active' ? 'L0' : 'L3'}`, text: g.status })),
          el('td', { text: g.reason || '' }),
        ),
      );
      const gBody = grants.items.length
        ? el('div', { class: 'tbl-wrap' }, el('table', { class: 'tbl' }, el('thead', {}, gHead), el('tbody', {}, gRows)))
        : el('div', { class: 'empty', text: '没有授权记录（默认拒绝，这是好事）' });
      host.appendChild(
        el('div', { class: 'card' },
          el('h3', {}, '外发授权', el('span', { class: 'sub', text: '只追加、有时效、可撤销' })),
          gBody,
        ),
      );
      return;
    }
    // maint
    const policyBox = el('div', { class: 'mono-block' });
    api('/policy/check').then((r) => { policyBox.textContent = r.output; }).catch((e) => { policyBox.textContent = e.message; });
    host.appendChild(el('div', { class: 'grid c2' },
      el('div', { class: 'card' },
        el('h3', {}, '维护动作'),
        el('div', { class: 'row tight', style: { flexWrap: 'wrap' } },
          btn('一致性校验（kg verify）', async () => { const r = await api('/verify', { method: 'POST' }); openVerifyResult(r); }),
          btn('立即备份（kg backup）', async () => { const r = await api('/backup', { method: 'POST' }); toast(`备份完成 ${fmtBytes(r.bytes)}：${r.file}`, 'ok'); }),
          btn('导出 Markdown', async () => { const r = await api('/export', { method: 'POST', body: { format: 'markdown' } }); toast(`已导出到 ${r.out}`, 'ok'); }),
          btn('导出 JSONL', async () => { const r = await api('/export', { method: 'POST', body: { format: 'jsonl' } }); toast(`已导出到 ${r.out}`, 'ok'); }),
          btn('同步 graph JSONL', async () => { const r = await api('/graph/sync', { method: 'POST' }); toast(`已同步 ${r.entities} 实体 / ${r.edges} 边 / ${r.cards} 张卡片`, 'ok'); }),
          btn('抽取实体', () => runExtractDialog(), 'primary'),
        ),
        el('div', { class: 'divider' }),
        el('div', { class: 'hint', html: '备份会排除 <code class="inline">index/</code>（可重建）与 <code class="inline">.trash/</code>；<br>建议每季度做一次"恢复到空目录"的演练，否则备份等于没有。' }),
      ),
      el('div', { class: 'card' },
        el('h3', {}, '策略自检（攻击测试）', el('span', { class: 'sub', text: 'kg policy check' })),
        policyBox),
    ));
  }

  tabs.forEach((t) =>
    tabBar.appendChild(el('button', {
      class: cur === t.key ? 'primary sm' : 'sm',
      text: t.label,
      onClick: () => { cur = t.key; [...tabBar.children].forEach((b, i) => { b.className = tabs[i].key === cur ? 'primary sm' : 'sm'; }); renderTab().catch((e) => toast(e.message, 'err')); },
    })));

  wrap.appendChild(tabBar);
  wrap.appendChild(host);
  await renderTab();
  return wrap;
}

function openVerifyResult(r) {
  const s = r.stats;
  modal({
    title: r.ok ? '✓ 一致性校验通过' : '⚠ 校验发现问题',
    body: el('div', {},
      el('dl', { class: 'kv' },
        el('dt', { text: '文件' }), el('dd', { text: `${s.files} 个 / ${fmtBytes(s.bytes)}` }),
        el('dt', { text: '已校验哈希' }), el('dd', { text: String(s.checked) }),
        el('dt', { text: '缺失 / 失配' }), el('dd', { text: `${s.missing} / ${s.mismatched}` }),
        el('dt', { text: '孤儿分块' }), el('dd', { text: String(s.orphanChunks) }),
        el('dt', { text: '悬空边' }), el('dd', { text: String(s.danglingEdges) }),
        el('dt', { text: '无边证据' }), el('dd', { text: String(s.edgesWithoutEvidence) }),
      ),
      r.problems.length
        ? el('div', { class: 'mono-block', style: { marginTop: '12px' }, text: r.problems.map((p) => `[${p.level}] ${p.kind}: ${p.detail}`).join('\n') })
        : null,
    ),
  });
}

function openExport() {
  modal({
    title: '导出数据（退出机制）',
    body: el('div', {},
      el('p', { class: 'hint', text: '方案 §16.9：一条命令把数据带走。导出物必须能被 Obsidian / VS Code / 任何脚本读取。' }),
      el('div', { class: 'row' },
        btn('Markdown + 图谱 JSONL', async () => { const r = await api('/export', { method: 'POST', body: { format: 'markdown' } }); toast(`已导出 ${r.files} 个文件到 ${r.out}`, 'ok'); closeModal(); }, 'primary'),
        btn('纯 JSONL（给脚本用）', async () => { const r = await api('/export', { method: 'POST', body: { format: 'jsonl' } }); toast(`已导出 ${r.files} 个文件到 ${r.out}`, 'ok'); closeModal(); }),
      ),
    ),
  });
}

function runExtractDialog() {
  const providerSel = el('select', {}, ...[
    { v: '', t: '默认（models.json 配置）' },
    ...(state.meta.providers || []).map((p) => ({ v: p.name, t: `${p.name}${p.has_key ? '' : '（无 key）'}` })),
  ].map((o) => el('option', { value: o.v, text: o.t })));
  const limitInput = el('input', { type: 'number', value: 20, min: 1, max: 2000 });
  const statusHost = el('div', { class: 'mono-block', style: { maxHeight: '260px' } });
  let pollTimer = null;

  const start = async () => {
    try {
      const r = await api('/extract', { method: 'POST', body: { limit: Number(limitInput.value) || 20, provider: providerSel.value || undefined } });
      toast('抽取任务已启动', 'ok');
      statusHost.textContent = '任务已排队…\n';
      if (pollTimer) clearInterval(pollTimer);
      pollTimer = setInterval(async () => {
        try {
          const j = await api(`/jobs/${r.jobId}`);
          const job = j.job;
          const p = job.progress || {};
          statusHost.textContent =
            `状态：${job.status}\n进度：${p.done || 0}/${p.total || '?'}\n实体：${p.entities ?? 0} · 边：${p.edges ?? 0} · 拒绝：${p.rejected ?? 0} · 缓存：${p.skipped ?? 0}\n` +
            (job.result ? `\n完成：处理 ${job.result.done}/${job.result.total}，token ${job.result.tokensIn}/${job.result.tokensOut}` : '') +
            (job.error ? `\n错误：${job.error}` : '');
          if (job.status !== 'running') {
            clearInterval(pollTimer);
            pollTimer = null;
            refreshMeta();
            route();
          }
        } catch (e) {
          statusHost.textContent = `轮询失败：${e.message}`;
        }
      }, 900);
    } catch (e) {
      toast(e.message, 'err');
    }
  };

  modal({
    title: '抽取实体与关系（走唯一出口 + 策略引擎）',
    body: el('div', {},
      el('div', { class: 'grid c2' },
        el('label', { class: 'field' }, el('span', { text: '模型 provider' }), providerSel),
        el('label', { class: 'field' }, el('span', { text: '本批最多处理多少分块' }), limitInput)),
      el('div', {
        class: 'hint',
        style: { marginBottom: '10px' },
        html: '• 只有能建模的域（<code class="inline">graph:true</code>）会入库图谱；health/finance 默认<b>只存事实不建图</b>。<br>• L2/L3 资料只能走本地模型；无本地模型时会被<b>跳过并留审计</b>，绝不降级到外部。<br>• 断网或没 key 时可以先选 <code class="inline">mock</code> 跑通链路（质量仅供流程验证）。',
      }),
      statusHost),
    footer: [btn('关闭', closeModal), btn('开始抽取', start, 'primary')],
  });
}

/* ============================================================ 数字分身 */

async function viewSelf() {
  const wrap = el('div', { class: 'view' });
  const r = await api('/self');
  const s = r.stats;

  wrap.appendChild(el('div', { class: 'grid c4' },
    statCard('决策日志', s.decisions, '条', `连续 ${s.streak} 天`),
    statCard('原则自述', s.principles, '份', s.principles ? '' : '最高杠杆，建议先写'),
    statCard('情境-反应', s.cases, '条', '反应层 few-shot'),
    statCard('精选片段', s.samples, '条', '风格层主料'),
  ));

  const streakBar = el('div', { class: 'row', style: { gap: '6px' } },
    ...s.last7.map((d) => el('span', {
      style: { width: '26px', height: '26px', borderRadius: '6px', display: 'grid', placeItems: 'center', fontSize: '11px',
        background: d.have ? 'rgba(62,207,142,.18)' : 'var(--bg-3)', color: d.have ? 'var(--green)' : 'var(--text-faint)',
        border: `1px solid ${d.have ? 'rgba(62,207,142,.4)' : 'var(--border)'}` },
      title: d.date,
    }, d.have ? '✓' : '·')));

  wrap.appendChild(el('div', { class: 'card' },
    el('h3', {}, '近 7 天', el('span', { class: 'sub', text: '能坚持下来的粗糙数据，胜过坚持不下去的完美数据' })),
    streakBar,
    el('div', { class: 'divider' }),
    el('div', { class: 'hint', text: '方案 §17.3：四层语料 —— 知识（主库复用）/ 风格（原创文本）/ 判断（决策日志，唯一无法回溯）/ 反应（情境-反应配对）。分身 = RAG + 风格层 + 决策层，不微调基座。' }),
  ));

  // 30 秒版
  const domainSel = el('select', {}, Object.keys(state.meta.domains || {}).map((k) => el('option', { value: k, text: k, selected: k === 'work' })));
  domainSel.value = 'work';
  const choiceInput = el('input', { placeholder: '我选了什么，例如：发布+热修' });
  const whyInput = el('input', { placeholder: '为什么，例如：影响面小、推迟成本高' });
  const altInput = el('input', { placeholder: '差点选什么（可空）' });
  const quickHost = el('div', { class: 'mono-block', style: { display: 'none' } });

  const saveQuick = async () => {
    if (!choiceInput.value.trim()) return toast('至少要写"我选了什么"', 'warn');
    try {
      const res = await api('/self/log', { method: 'POST', body: {
        mode: 'quick', domain: domainSel.value,
        title: choiceInput.value.slice(0, 20),
        choice: choiceInput.value, why: whyInput.value, alternative: altInput.value,
      } });
      toast(`已保存：${res.path}`, 'ok');
      quickHost.style.display = 'block';
      quickHost.textContent = `已写入 ${res.path}` + (res.ingested?.ok ? `\n已入库检索（${res.ingested.chunks} 个分块）` : '');
      choiceInput.value = whyInput.value = altInput.value = '';
      setTimeout(() => route(), 500);
    } catch (e) { toast(e.message, 'err'); }
  };

  wrap.appendChild(el('div', { class: 'card' },
    el('h3', {}, '记一条决策（30 秒版）', el('span', { class: 'sub', text: '忙的那天用这个，别断' })),
    el('div', { class: 'grid c4' },
      el('label', { class: 'field' }, el('span', { text: '域' }), domainSel),
      el('label', { class: 'field' }, el('span', { text: '我选了什么' }), choiceInput),
      el('label', { class: 'field' }, el('span', { text: '为什么' }), whyInput),
      el('label', { class: 'field' }, el('span', { text: '差点选什么' }), altInput)),
    el('div', { class: 'row' }, btn('保存', saveQuick, 'primary'), el('div', { class: 'right hint', text: '保存后会自动入库，可在「全文检索」里搜到' })),
    quickHost,
  ));

  // 标准版
  const stdHost = el('div', { class: 'hidden' });
  const st = { situation: el('textarea', { placeholder: '发生了什么：时间、涉及谁、约束是什么（只描述不评价）' }), stakes: el('select', {}, ['低', '中', '高'].map((x) => el('option', { value: x, text: x }))), reversible: el('select', {}, ['是', '否'].map((x) => el('option', { value: x, text: x }))), mood: el('input', { placeholder: '疲惫 / 平静 / 焦虑…' }), confidence: el('input', { type: 'number', value: 70, min: 0, max: 100 }), options: el('input', { placeholder: '选项用 | 分隔，例如：照常发布 | 推迟两天 | 发布+热修' }), choice: el('input', { placeholder: '选了哪个 + 一句话' }), why: el('textarea', { placeholder: '写因果链，不要只写结论' }), alternative: el('input', { placeholder: '差点选什么，为什么没选' }), worry: el('input', { placeholder: '当时最不安的两三点' }) };
  stdHost.appendChild(el('div', { class: 'grid c2' },
    el('label', { class: 'field' }, el('span', { text: '情境' }), st.situation),
    el('div', {},
      el('div', { class: 'grid c2' },
        el('label', { class: 'field' }, el('span', { text: '利益相关（stakes）' }), st.stakes),
        el('label', { class: 'field' }, el('span', { text: '可撤销？' }), st.reversible)),
      el('div', { class: 'grid c2' },
        el('label', { class: 'field' }, el('span', { text: '情绪/精力' }), st.mood),
        el('label', { class: 'field' }, el('span', { text: '信心 0-100' }), st.confidence))),
  ));
  stdHost.appendChild(el('label', { class: 'field' }, el('span', { text: '我考虑了哪些选项' }), st.options));
  stdHost.appendChild(el('div', { class: 'grid c2' },
    el('label', { class: 'field' }, el('span', { text: '我选了什么' }), st.choice),
    el('label', { class: 'field' }, el('span', { text: '差点选什么（反事实，最稀缺）' }), st.alternative)));
  stdHost.appendChild(el('label', { class: 'field' }, el('span', { text: '为什么（因果链）' }), st.why));
  stdHost.appendChild(el('label', { class: 'field' }, el('span', { text: '当时担心什么' }), st.worry));
  stdHost.appendChild(el('div', { class: 'row' }, btn('保存标准版', async () => {
    try {
      const res = await api('/self/log', { method: 'POST', body: {
        mode: 'standard', domain: domainSel.value,
        situation: st.situation.value, stakes: st.stakes.value, reversible: st.reversible.value,
        mood: st.mood.value, confidence: Number(st.confidence.value) || undefined,
        options: st.options.value, choice: st.choice.value, why: st.why.value,
        alternative: st.alternative.value, worry: st.worry.value,
        title: (st.choice.value || st.situation.value || '决策').slice(0, 20),
      } });
      toast(`已保存：${res.path}`, 'ok');
      setTimeout(() => route(), 500);
    } catch (e) { toast(e.message, 'err'); }
  }, 'primary'), btn('填写 7 天后复盘槽位见文件内模板', () => toast('打开生成的 md 文件，填「### 实际结果」那一节'))));

  wrap.appendChild(el('div', { class: 'card' },
    el('h3', {},
      el('span', { text: '标准版（3–5 分钟）' }),
      el('div', { class: 'right' }, btn('展开/收起', () => stdHost.classList.toggle('hidden'), 'sm ghost'))),
    el('div', { class: 'hint', text: '模板骨架已替你填好，只填空。保存后建议 7 天后再来填复盘槽位——那是唯一能检验"我的判断是否可信"的数据。' }),
    el('div', { class: 'divider' }),
    stdHost,
  ));

  if (r.due.length) {
    wrap.appendChild(el('div', { class: 'card' },
      el('h3', {}, `到期该复盘（${r.due.length}）`, el('span', { class: 'sub', text: '7 天前的决策' })),
      el('div', { class: 'tbl-wrap' }, el('table', { class: 'tbl' },
        el('thead', {}, el('tr', {}, ['日期', 'ID', '域', '文件'].map((t) => el('th', { text: t })))),
        el('tbody', {}, r.due.map((d) => el('tr', {},
          el('td', { text: d.date }), el('td', { class: 'mono', text: d.id }),
          el('td', {}, domainTag(d.domain)), el('td', { class: 'mono muted', text: d.path }))))))));
  }

  wrap.appendChild(el('div', { class: 'card' },
    el('h3', {}, '分身目录（self/）'),
    el('div', { class: 'kv' },
      el('dt', { text: 'decisions/' }), el('dd', { text: '决策日志（今天不记，明天永久缺一块）' }),
      el('dt', { text: 'principles/' }), el('dd', { text: '原则自述：一次性写 20–50 条，杠杆最高' }),
      el('dt', { text: 'samples/' }), el('dd', { text: '高保真风格样例（你自己写的原文片段）' }),
      el('dt', { text: 'cases/' }), el('dd', { text: '情境-反应配对' }),
      el('dt', { text: 'style.md' }), el('dd', { text: '风格档案：句长、口头禅、标点习惯、幽默方式' })),
    el('div', { class: 'divider' }),
    el('div', { class: 'hint', text: '红线：分身只能"读"和"建议"，不能"代表"；对外使用必须显著标识。' }),
  ));

  return wrap;
}

/* ================================================================ 设置 */
async function viewSettings() {
  const wrap = el('div', { class: 'view' });
  const r = await api('/settings');
  const models = r.models;
  const provNames = Object.keys(models.providers || {});

  /* ---- 每个 provider 一张卡片 ---- */
  const provHost = el('div');
  for (const [name, p] of Object.entries(models.providers || {})) {
    const baseUrl = el('input', { value: p.base_url || '' });
    const chatModel = el('input', { value: p.chat_model || '' });
    const embModel = el('input', { value: p.embedding_model || '' });
    const dim = el('input', { type: 'number', value: p.embedding_dim || 1024 });
    const key = el('input', {
      type: 'password',
      placeholder: p.has_key
        ? `已配置（${p.key_source}，${p.key_hint}）；留空不修改`
        : '粘贴 API key（仅保存在本机 secrets.json）',
    });

    const statusTag = el('span', {
      class: `tag ${p.has_key ? 'L0' : 'L2'}`,
      text: p.has_key ? 'key 已配置' : '未配置 key',
    });

    const head = el('h3', {},
      el('span', { text: name }),
      el('span', { class: 'sub', text: p.label || '' }),
      el('div', { class: 'right' }, statusTag),
    );

    const fields = el('div', { class: 'grid c4' },
      el('label', { class: 'field' }, el('span', { text: 'base_url' }), baseUrl),
      el('label', { class: 'field' }, el('span', { text: '对话模型' }), chatModel),
      el('label', { class: 'field' }, el('span', { text: '嵌入模型' }), embModel),
      el('label', { class: 'field' }, el('span', { text: '嵌入维度' }), dim),
    );

    const hintText = name === 'ollama'
      ? '本地模型：生活域唯一的合法出路，装好后 kg doctor 会显示就绪'
      : name === 'mock'
        ? '离线自测：不联网、不花钱，质量仅供流程验证'
        : '任何兼容 OpenAI 协议的供应商都可：DeepSeek / 硅基流动 / 阿里百炼 / 智谱…';

    const saveProvider = async () => {
      try {
        const patch = {
          providers: {
            [name]: {
              base_url: baseUrl.value,
              chat_model: chatModel.value,
              embedding_model: embModel.value,
              embedding_dim: Number(dim.value) || 1024,
            },
          },
        };
        const body = { models: mergeDeep(models, patch) };
        if (key.value) body.secrets = { [name]: key.value };
        await api('/settings', { method: 'POST', body });
        toast('已保存', 'ok');
        refreshMeta();
      } catch (e) {
        toast(e.message, 'err');
      }
    };

    const row = el('div', { class: 'row' },
      btn('保存该 provider', saveProvider, 'primary sm'),
      el('div', { class: 'hint', text: hintText }),
    );

    provHost.appendChild(el('div', { class: 'card' }, head, fields,
      el('label', { class: 'field' }, el('span', { text: 'API key' }), key),
      row,
    ));
  }
  wrap.appendChild(provHost);

  /* ---- 路由 ---- */
  const provOptions = provNames.map((k) => el('option', { value: k, text: k }));
  const defProv = el('select', {}, provOptions.map((o) => o.cloneNode(true)));
  defProv.value = models.default_provider;
  const extProv = el('select', {}, el('option', { value: '', text: '跟随默认' }), provOptions.map((o) => o.cloneNode(true)));
  extProv.value = models.extraction?.provider || '';
  const genProv = el('select', {}, el('option', { value: '', text: '跟随默认' }), provOptions.map((o) => o.cloneNode(true)));
  genProv.value = models.generation?.provider || '';
  const timeout = el('input', { type: 'number', value: models.limits?.timeout_ms || 300000 });

  const saveRouting = async () => {
    try {
      const patch = {
        default_provider: defProv.value,
        extraction: { provider: extProv.value || null },
        generation: { provider: genProv.value || null },
        limits: { timeout_ms: Number(timeout.value) || 300000 },
      };
      await api('/settings', { method: 'POST', body: { models: mergeDeep(models, patch) } });
      toast('已保存', 'ok');
      refreshMeta();
    } catch (e) {
      toast(e.message, 'err');
    }
  };

  wrap.appendChild(el('div', { class: 'card' },
    el('h3', {}, '模型路由'),
    el('div', { class: 'grid c4' },
      el('label', { class: 'field' }, el('span', { text: '默认 provider' }), defProv),
      el('label', { class: 'field' }, el('span', { text: '抽取用' }), extProv),
      el('label', { class: 'field' }, el('span', { text: '生成用' }), genProv),
      el('label', { class: 'field' }, el('span', { text: '超时 (ms)' }), timeout),
    ),
    el('div', { class: 'row' }, btn('保存路由', saveRouting, 'primary sm')),
    el('div', {
      class: 'hint',
      style: { marginTop: '8px' },
      text: '建议：抽取用便宜快的模型（0 温度 + JSON 模式），生成用质量好的；生活域只能用 ollama。',
    }),
  ));

  /* ---- 安全边界（只读） ---- */
  const vc = r.vaultConfig;
  const kv = el('dl', { class: 'kv' },
    el('dt', { text: '默认值' }), el('dd', { text: `${vc.defaults.domain} / ${vc.defaults.sensitivity}（保守优先）` }),
    el('dt', { text: '标签传播' }), el('dd', { text: vc.propagation }),
    el('dt', { text: '上下文上限' }), el('dd', { text: vc.context_ceiling }),
    el('dt', { text: '永不外发' }), el('dd', { class: 'mono', text: (vc.never_external || []).join('  ') }),
    el('dt', { text: '配额' }), el('dd', { text: JSON.stringify(vc.egress_quota) }),
    el('dt', { text: '授权' }), el('dd', { text: `TTL ${vc.escalation.ttl_default}（最长 ${vc.escalation.ttl_max}），必须写原因` }),
  );

  wrap.appendChild(el('div', { class: 'card' },
    el('h3', {}, '安全边界（vault.json）', el('span', { class: 'sub', text: '改这里等于改安全墙，所以只读展示' })),
    el('div', { class: 'grid c2' },
      el('div', {}, kv),
      el('div', {
        class: 'hint',
        html: '三条硬规则：<br>1. work/learn 可外发（留审计）<br>2. life/home/health/finance <b>只能本地模型</b>，不可用则 fail-closed<br>3. L2/L3 外发必须逐次授权 + 永不外发黑名单<br><br>想改：编辑 <code class="inline">vault/vault.json</code>（纳管 git，每次放宽都在历史里），然后重启 kg web。',
      }),
    ),
  ));

  /* ---- 参数调优 ---- */
  const st2 = r.settings;
  const chunkTarget = el('input', { type: 'number', value: st2.chunk?.targetChars });
  const chunkMax = el('input', { type: 'number', value: st2.chunk?.maxChars });
  const topChunks = el('input', { type: 'number', value: st2.answer?.topChunks });
  const minQuote = el('input', { type: 'number', value: st2.extract?.minQuoteChars });
  const maxChunks = el('input', { type: 'number', value: st2.extract?.maxChunksPerRun });

  const saveParams = async () => {
    try {
      const patch = {
        chunk: { targetChars: Number(chunkTarget.value) || 650, maxChars: Number(chunkMax.value) || 1100 },
        answer: { topChunks: Number(topChunks.value) || 8 },
        extract: { minQuoteChars: Number(minQuote.value) || 4, maxChunksPerRun: Number(maxChunks.value) || 400 },
      };
      await api('/settings', { method: 'POST', body: { settings: patch } });
      toast('已保存（对之后新入库的内容生效；老内容可 kg reparse）', 'ok');
    } catch (e) {
      toast(e.message, 'err');
    }
  };

  wrap.appendChild(el('div', { class: 'card' },
    el('h3', {}, '参数调优', el('span', { class: 'sub', text: '改动只影响之后入库/提问的内容' })),
    el('div', { class: 'grid c4' },
      el('label', { class: 'field' }, el('span', { text: '分块目标字数' }), chunkTarget),
      el('label', { class: 'field' }, el('span', { text: '分块上限字数' }), chunkMax),
      el('label', { class: 'field' }, el('span', { text: '提问取几段证据' }), topChunks),
      el('label', { class: 'field' }, el('span', { text: 'quote 最短字符' }), minQuote),
    ),
    el('div', { class: 'grid c2' },
      el('label', { class: 'field' }, el('span', { text: '单批最多处理分块' }), maxChunks),
      el('div', {}),
    ),
    el('div', { class: 'row' }, btn('保存参数', saveParams, 'primary sm')),
  ));

  /* ---- 环境检查 ---- */
  const doctor = await api('/doctor').catch(() => ({ checks: [] }));
  const checkRows = doctor.checks.map((c) =>
    el('div', { style: { fontSize: '12.8px', padding: '3px 0' } },
      el('span', { class: `tag ${c.ok ? 'L0' : 'L2'}`, text: c.ok ? '✓' : '⚠' }),
      ' ',
      el('b', { text: c.name }),
      el('span', { class: 'muted', text: ` — ${c.detail}` }),
    ),
  );

  wrap.appendChild(el('div', { class: 'card' },
    el('h3', {}, '环境检查'),
    el('div', {}, checkRows),
    el('div', { class: 'divider' }),
    el('dl', { class: 'kv' },
      el('dt', { text: 'vault' }), el('dd', { class: 'mono', text: `${vc.vault_id}  ${state.meta.vault.dir}` }),
      el('dt', { text: 'schema' }), el('dd', { text: `v${vc.schema_version} · 工具 v0.1.0` }),
      el('dt', { text: '本体' }), el('dd', { text: `v${state.meta.ontology.version} · ${state.meta.ontology.entityTypes.length} 实体类型 / ${state.meta.ontology.relationTypes.length} 关系类型` }),
    ),
  ));

  return wrap;
}
function mergeDeep(a, b) {
  if (Array.isArray(a) || Array.isArray(b)) return b ?? a;
  if (typeof a !== 'object' || typeof b !== 'object' || !a || !b) return b ?? a;
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) out[k] = k in a ? mergeDeep(a[k], v) : v;
  return out;
}

/* ================================================================ 启动 */

function bindGlobal() {
  $('#btnQuickAdd').addEventListener('click', () => openUpload());
  document.querySelectorAll('.nav-item').forEach((a) => a.addEventListener('click', () => {
    /* 由 hashchange 处理 */
  }));
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeModal();
    if ((e.ctrlKey || e.metaKey) && e.key === 'k') {
      e.preventDefault();
      location.hash = '#/search';
      setTimeout(() => $('.view input')?.focus(), 120);
    }
  });
}

(async function boot() {
  bindGlobal();
  try {
    await refreshMeta();
  } catch (e) {
    clear($('#content')).appendChild(
      el('div', { class: 'card' },
        el('h3', { text: '无法连接后端' }),
        el('div', { class: 'mono-block', text: e.message }),
        el('div', { class: 'hint', text: '请在项目目录运行 kg web，然后用它打印的地址访问。' }),
      ),
    );
    return;
  }
  window.addEventListener('hashchange', route);
  await route();
  // 后台刷新统计（让侧栏/概览保持新鲜）
  setInterval(() => { refreshMeta().catch(() => {}); }, 60000);
})();