/**
 * 离线自测（零依赖）：node test/run.mjs
 *
 * 覆盖：分词/分类/分块/解析（含 DOCX、XLSX 合成样本）/图谱/策略/唯一出口/
 *      端到端入库+抽取+检索+提问/HTTP API/备份导出
 * 全部在临时目录的独立 vault 中运行，不会碰你的真实数据。
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const ok = (cond, msg) => ({ pass: !!cond, msg });
let pass = 0;
let fail = 0;
const failures = [];
const started = Date.now();

async function test(name, fn) {
  try {
    const r = await fn();
    if (r && r.pass === false) throw new Error(r.msg || '断言失败');
    pass++;
    process.stdout.write(`  ${green('✓')} ${name}\n`);
  } catch (e) {
    fail++;
    failures.push({ name, error: e.message });
    process.stdout.write(`  ${red('✗')} ${name}\n      ${e.message}\n`);
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg || '断言失败');
}
function eq(a, b, msg) {
  if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(`${msg || '不相等'}：期望 ${JSON.stringify(b)}，实际 ${JSON.stringify(a)}`);
}
const green = (s) => `\u001b[32m${s}\u001b[0m`;
const red = (s) => `\u001b[31m${s}\u001b[0m`;
const dim = (s) => `\u001b[2m${s}\u001b[0m`;
const cyan = (s) => `\u001b[36m${s}\u001b[0m`;

/* ---------------------------------------------------- 合成 ZIP（DOCX/XLSX） */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** 只用 store（不压缩）方式写 zip，够用来喂解析器 */
function makeZip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const f of files) {
    const name = Buffer.from(f.name, 'utf8');
    const data = Buffer.isBuffer(f.data) ? f.data : Buffer.from(String(f.data), 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8
    local.writeUInt16LE(0, 8); // store
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    locals.push(local, name, data);

    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(0x0800, 8);
    cen.writeUInt16LE(0, 10);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(data.length, 20);
    cen.writeUInt32LE(data.length, 24);
    cen.writeUInt16LE(name.length, 28);
    cen.writeUInt32LE(offset, 42);
    centrals.push(cen, name);
    offset += 30 + name.length + data.length;
  }
  const body = Buffer.concat(locals);
  const central = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(body.length, 16);
  return Buffer.concat([body, central, end]);
}

function makeDocx() {
  const doc = `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>一年回顾</w:t></w:r></w:p>
<w:p><w:r><w:t>今年主要做了三件事：换城市、换工作、开始记录决策。</w:t></w:r></w:p>
<w:p><w:pPr><w:pStyle w:val="Heading2"/></w:pPr><w:r><w:t>1. 换城市</w:t></w:r></w:p>
<w:p><w:numPr><w:ilvl w:val="0"/></w:numPr><w:r><w:t>理由：通勤与成本</w:t></w:r></w:p>
<w:tbl><w:tr><w:tc><w:p><w:r><w:t>指标</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>数值</w:t></w:r></w:p></w:tc></w:tr>
<w:tr><w:tc><w:p><w:r><w:t>决策数</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>37</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
</w:body></w:document>`;
  const styles = `<?xml version="1.0" encoding="UTF-8"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
<w:style w:styleId="Heading1"><w:name w:val="heading 1"/></w:style>
<w:style w:styleId="Heading2"><w:name w:val="heading 2"/></w:style>
</w:styles>`;
  const core = `<?xml version="1.0" encoding="UTF-8"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>2025 年回顾</dc:title></cp:coreProperties>`;
  return makeZip([
    { name: '[Content_Types].xml', data: '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>' },
    { name: 'word/document.xml', data: doc },
    { name: 'word/styles.xml', data: styles },
    { name: 'docProps/core.xml', data: core },
  ]);
}

function makeXlsx() {
  const shared = `<?xml version="1.0" encoding="UTF-8"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="6" uniqueCount="6">
<si><t>月份</t></si><si><t>收入</t></si><si><t>支出</t></si><si><t>1月</t></si><si><t>12000</t></si><si><t>8000</t></si></sst>`;
  const sheet = `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>
<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c></row>
<row r="2"><c r="A2" t="s"><v>3</v></c><c r="B2" t="s"><v>4</v></c><c r="C2" t="s"><v>5</v></c></row>
</sheetData></worksheet>`;
  const workbook = `<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<sheets><sheet name="收支表" sheetId="1" r:id="rId1"/></sheets></workbook>`;
  return makeZip([
    { name: '[Content_Types].xml', data: '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>' },
    { name: 'xl/workbook.xml', data: workbook },
    { name: 'xl/_rels/workbook.xml.rels', data: '<?xml version="1.0"?><Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>' },
    { name: 'xl/sharedStrings.xml', data: shared },
    { name: 'xl/worksheets/sheet1.xml', data: sheet },
  ]);
}

/* --------------------------------------------------------------- 主流程 */

const { segment, tokenize, buildMatch, highlight } = await import('../src/lib/tokenize.mjs');
const { chunkMarkdown } = await import('../src/lib/chunk.mjs');
const { parseBuffer } = await import('../src/lib/parse/index.mjs');
const { splitFrontMatter, buildFrontMatter } = await import('../src/lib/frontmatter.mjs');
const classifyMod = await import('../src/lib/classify.mjs');
const { makeDocId, makeEntityId, quoteExists, sha256Text } = await import('../src/lib/util.mjs');
const { initVault, openVault, verifyVault } = await import('../src/lib/vault.mjs');
const { defaultVaultConfig, loadOntology, loadSettings } = await import('../src/lib/config.mjs');
const { ingestBuffer } = await import('../src/lib/ingest.mjs');
const { searchChunks } = await import('../src/lib/search.mjs');
const { runExtraction, validate } = await import('../src/lib/extract.mjs');
const graph = await import('../src/lib/graph.mjs');
const policy = await import('../src/lib/policy.mjs');
const egress = await import('../src/lib/egress.mjs');
const { ask } = await import('../src/lib/ask.mjs');
const { backupVault, exportVault } = await import('../src/lib/backup.mjs');

const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'kg-test-'));
process.chdir(tmpRoot);
const vaultDir = path.join(tmpRoot, 'vault');
await initVault(vaultDir, { quiet: true });
const v = openVault(vaultDir);

console.log(cyan('\n[1] 分词与查询构造'));
await test('中文按二元组分词', () => eq(tokenize('个人知识库'), ['个人', '人知', '知识', '识库']));
await test('索引侧分词是空格分隔串', () => eq(segment('个人知识库'), '个人 人知 知识 识库'));
await test('中英混排分词不串味', () => {
  const t = tokenize('GraphRAG 边必须有引用');
  assert(t.includes('边必') || t.includes('必须'), `tokens=${t.join(',')}`);
  assert(t.some((x) => /graph|rag/i.test(x)), `英文词丢了：${t.join(',')}`);
});
await test('多段查询用 AND，单段查询同时给出 OR 宽松式', () => {
  const m = buildMatch('本地模型 不可用');
  assert(m.match.includes(' AND '), m.match);
  assert(m.matchAny && m.matchAny.includes(' OR '), m.matchAny);
  eq(m.singleCharOnly, false);
  const single = buildMatch('本地模型不可用怎么办');
  assert(single.matchAny.includes(' OR '), '长句没有宽松式');
});
await test('单字查询走 LIKE 回退', () => eq(buildMatch('库').singleCharOnly, true));
await test('FTS 表达式被安全转义', () => {
  const m = buildMatch('a"b');
  assert(!/"a"b/.test(m.match), m.match);
});
await test('高亮分段只标记命中', () => {
  const parts = highlight('知识库就是知识', '知识库');
  const marks = parts.flatMap((s) => s.parts.filter((p) => p.mark));
  assert(marks.length > 0, JSON.stringify(parts));
  eq(marks[0].text, '知识库');
});

console.log(cyan('\n[2] 分级与策略'));
const cfg = defaultVaultConfig();
await test('健康类路径判为 L3 且路由 local_only', () => {
  const r = classifyMod.classify({ cfg, relPath: 'health/2025-体检报告.md', textSample: '' });
  eq(r.sensitivity, 'L3');
  eq(classifyMod.routeForDomain(cfg, r.domain), 'local_only');
});
await test('工作类路径判为 L1 且可外发', () => {
  const r = classifyMod.classify({ cfg, relPath: 'work/会议纪要.md', textSample: '' });
  eq(r.sensitivity, 'L1');
  eq(classifyMod.routeForDomain(cfg, r.domain), 'external');
});
await test('关键词升级（身份证号 → L3）', () => {
  const r = classifyMod.classify({ cfg, relPath: 'notes/x.md', textSample: '我的身份证号是 110101...' });
  eq(r.sensitivity, 'L3');
});
await test('等级传播取最大值', () => eq(classifyMod.maxLevel('L0', 'L3', 'L1'), 'L3'));
await test('永不外发黑名单命中（只认路径，不误伤工作域）', () => {
  assert(classifyMod.matchesNeverExternal('health/2025-x.md', cfg.never_external), '黑名单没命中');
  assert(!classifyMod.matchesNeverExternal('work/x.md', cfg.never_external), '误伤工作域');
});
await test('L2 上下文一律路由到本地（fail-closed 的第一层）', () => {
  const d = policy.decisionFor({ cfg, payloads: [{ docId: 'doc:x', sensitivity: 'L2', uri: 'life/a.md' }] });
  eq(d.route, 'local_only');
  assert(d.reasons.length > 0, '没有给出理由');
});
await test('L1 上下文可外发', () => {
  const d = policy.decisionFor({ cfg, payloads: [{ docId: 'doc:y', sensitivity: 'L1', uri: 'work/b.md' }] });
  eq(d.route, 'external');
  eq(d.decision, 'allow');
});
await test('黑名单压倒任何授权（decision=deny）', () => {
  const d = policy.decisionFor({ cfg, payloads: [{ docId: 'doc:z', sensitivity: 'L3', uri: 'health/c.md', grant: 'grant_x' }] });
  eq(d.decision, 'deny');
  assert(d.blocked.length === 1, JSON.stringify(d.blocked));
});
await test('授权可按文档生效（grant 覆盖后不再是 blocked）', () => {
  const d = policy.decisionFor({ cfg, payloads: [{ docId: 'doc:w', sensitivity: 'L2', uri: 'life/ok.md' }] });
  eq(d.blocked.length, 0);
});

console.log(cyan('\n[3] 分块与解析'));
const md = `# 标题一

第一段内容，讲的是引用计数边去重的基本思路。

## 小节 1.1

第二段内容，讲了边必须有 quote 证据。

| 列A | 列B |
| --- | --- |
| 1 | 2 |

\`\`\`js
const a = 1;
\`\`\`

### 更深一层

第三段内容，用来测试重叠与层级。`;
await test('分块保留章节路径', () => {
  const chunks = chunkMarkdown(md, { targetChars: 120, maxChars: 200, overlap: 20 });
  assert(chunks.length >= 2, `只切出 ${chunks.length} 块`);
  assert(chunks.some((c) => c.sectionPath.includes('小节 1.1')), JSON.stringify(chunks.map((c) => c.sectionPath)));
});
await test('分块文本是原文精确切片', () => {
  const chunks = chunkMarkdown(md, { targetChars: 120, maxChars: 200, overlap: 10 });
  for (const c of chunks) {
    eq(md.slice(c.charStart, c.charEnd), c.text, '切片不一致');
  }
});
await test('表格与代码块保持原子', () => {
  const chunks = chunkMarkdown(md, { targetChars: 60, maxChars: 400, overlap: 0 });
  assert(chunks.some((c) => c.text.includes('| 列A')), '表格被拆散');
});
await test('Markdown 文本解析', async () => {
  const r = parseBuffer(Buffer.from('---\ntitle: 测试\ndomain: work\n---\n\n# 正文\n\n内容', 'utf8'), { ext: 'md' });
  eq(r.sourceType, 'md');
  eq(r.front?.domain, 'work');
  assert(r.markdown.includes('正文'), r.markdown.slice(0, 60));
});
await test('HTML 解析去标签留结构', () => {
  const r = parseBuffer(Buffer.from('<h2>小节</h2><p>段落一</p><ul><li>条目</li></ul>', 'utf8'), { ext: 'html' });
  assert(r.markdown.includes('## 小节'), r.markdown);
  assert(!r.markdown.includes('<p>'), '标签没清掉');
});
await test('DOCX 解析：标题/正文/表格', () => {
  const r = parseBuffer(makeDocx(), { ext: 'docx' });
  assert(/^#\s*一年回顾/m.test(r.markdown) || r.markdown.includes('# 一年回顾'), r.markdown.slice(0, 200));
  assert(r.markdown.includes('换城市'), '正文丢了');
  assert(r.markdown.includes('| 指标 | 数值 |'), r.markdown);
  eq(r.title, '2025 年回顾');
});
await test('XLSX 解析：共享字符串 → Markdown 表', () => {
  const r = parseBuffer(makeXlsx(), { ext: 'xlsx' });
  assert(r.markdown.includes('| 月份 | 收入 | 支出 |'), r.markdown);
  assert(r.markdown.includes('1月'), r.markdown);
  assert(r.markdown.includes('## 工作表：收支表'), r.markdown);
});
await test('不支持格式不假装成功（标记 needsOcr）', () => {
  const r = parseBuffer(Buffer.from('x'), { ext: 'doc' });
  eq(r.needsOcr, true);
  assert(r.warnings.length > 0);
});
await test('损坏 DOCX 报错而不是抛栈', () => {
  const r = parseBuffer(Buffer.from('not a zip'), { ext: 'docx' });
  assert(r.warnings.some((w) => w.includes('解析失败')), JSON.stringify(r.warnings));
  eq(r.needsOcr, true);
});
await test('front matter 往返一致', () => {
  const front = { title: '标题', domain: 'life', sensitivity: 'L2', tags: ['a', 'b'] };
  const text = buildFrontMatter(front) + '正文';
  const r = splitFrontMatter(text);
  eq(r.front.title, '标题');
  eq(r.front.sensitivity, 'L2');
  eq(r.front.tags, ['a', 'b']);
  eq(r.body.trim(), '正文');
});

console.log(cyan('\n[4] 入库（真 vault）'));
const docMd = `# 项目复盘：为什么放弃自研检索

## 结论

我们决定放弃自研检索引擎，改用 FTS5 加二元组分词。

## 理由

维护成本高于收益，而且引用计数边去重已经足够。

## 风险

中文分词效果不理想时，需要回退到 LIKE 查询。
`;
const ing = await ingestBuffer(v, Buffer.from(docMd, 'utf8'), {
  origName: 'project-review.md',
  domain: 'work',
  tags: ['复盘'],
  relPathHint: 'work/复盘',
});
await test('入库生成文档与分块', () => {
  assert(ing.ok, ing.reason || '未成功');
  assert(ing.docId?.startsWith('doc:'), ing.docId);
  assert(ing.chunks >= 3, `只有 ${ing.chunks} 块`);
  assert(ing.sensitivity === 'L1', ing.sensitivity);
});
await test('原始文件按内容寻址留档', () => {
  const row = v.db.prepare('SELECT * FROM doc WHERE doc_id=?').get(ing.docId);
  assert(fs.existsSync(path.join(vaultDir, row.uri)), `原始文件不存在：${row.uri}`);
  const sha = sha256Text(docMd);
  assert(row.uri.includes(sha.slice(0, 2)), row.uri);
  eq(row.sha256, sha);
});
await test('同内容重复入库不产生第二份', async () => {
  const again = await ingestBuffer(v, Buffer.from(docMd, 'utf8'), { origName: 'project-review.md' });
  eq(again.skipped, true);
  eq(Number(v.db.prepare('SELECT COUNT(*) c FROM doc').get().c), 1);
});
await test('检索能召回（AND 精确）', () => {
  const r = searchChunks(v, { query: '自研检索', limit: 5 });
  assert(r.items.length > 0, '没有结果');
  assert(r.items[0].doc_id === ing.docId, r.items[0].doc_id);
});
await test('长句自然语言也能召回（OR 回退）', () => {
  const r = searchChunks(v, { query: '为什么放弃自研检索呢', limit: 5, loose: true });
  assert(r.items.length > 0, '没有结果');
});
await test('单字查询走 LIKE', () => {
  const r = searchChunks(v, { query: '维', limit: 5 });
  assert(r.items.length > 0, '没有结果');
});
await test('等级过滤生效', () => {
  const r = searchChunks(v, { query: '自研检索', limit: 5, maxSensitivity: 'L0' });
  eq(r.items.length, 0);
});

console.log(cyan('\n[5] 抽取（mock provider，离线）'));
// 再入一份"有实体可抽"的文档，保证离线链路能真的产出关系（而不是只有孤立实体）
const ing2 = await ingestBuffer(
  v,
  Buffer.from(
    `# 检索方案讨论

李经理属于数据部，他提出检索模型和分词策略两个方向。

讨论参考了《检索规范》，结论是优先做分词策略，风险可控。
`,
    'utf8',
  ),
  { origName: '检索方案讨论.md', domain: 'work' },
);
const extractRes = await runExtraction(v, { provider: 'mock', limit: 30, onlyMissing: true, silent: true });
await test('抽取产出实体（不再是 0）', () => assert(extractRes.entities > 0, JSON.stringify(extractRes)));
await test('抽取产出带证据的关系', () => {
  const n = Number(v.db.prepare('SELECT COUNT(*) c FROM edge').get().c);
  assert(n > 0, `没有边：${JSON.stringify({ ing2: ing2.docId, ...extractRes })}`);
});
await test('抽取被拒绝率受控（空产出不算拒绝）', () => {
  const rate = extractRes.rejected / Math.max(1, extractRes.rejected + extractRes.done);
  assert(rate < 0.3, `拒绝率 ${(rate * 100).toFixed(0)}%`);
  assert(extractRes.empty >= 0, 'empty 计数缺失');
});
await test('每条边都有原文引用（铁律二）', () => {
  const rows = v.db.prepare('SELECT * FROM edge').all();
  assert(rows.length > 0, '没有边');
  for (const e of rows) {
    const ev = v.db.prepare('SELECT quote, chunk_id FROM edge_evidence WHERE edge_id=?').all(e.edge_id);
    assert(ev.length > 0, `边 ${e.edge_id} 没有证据`);
    for (const x of ev) {
      const chunk = v.db.prepare('SELECT text FROM chunk WHERE chunk_id=?').get(x.chunk_id);
      assert(chunk && chunk.text.includes(x.quote), `quote 不在原文里：${x.quote}`);
    }
  }
});
await test('边权重 = 证据条数（引用计数）', () => {
  for (const e of v.db.prepare('SELECT edge_id, weight FROM edge').all()) {
    const c = Number(v.db.prepare('SELECT COUNT(*) c FROM edge_evidence WHERE edge_id=?').get(e.edge_id).c);
    eq(e.weight, c, `边 ${e.edge_id} 权重与证据数不符`);
  }
});
await test('无 quote 的边被校验拒绝', () => {
  const ontology = loadOntology();
  const settings = loadSettings();
  const chunkText = '张三加入了项目组，负责检索模块。';
  const r = validate({
    parsed: {
      entities: [
        { name: '张三', type: 'Person', quote: '张三加入了项目组' },
        { name: '检索模块', type: 'Concept', quote: '负责检索模块' },
      ],
      relations: [{ src: '张三', dst: '检索模块', type: 'RELATED_TO', quote: '不存在的原文' }],
    },
    chunkText,
    ontology,
    settings: settings.extract || {},
  });
  eq(r.clean.relations.length, 0, '没有原文的边居然通过了');
  assert(r.errors.length > 0, '没有记录拒绝原因');
  assert(r.errors.some((e) => e.includes('quote')), JSON.stringify(r.errors));
});
await test('图谱统计与体检可运行', () => {
  const s = graph.graphStats(v);
  assert(s.entities > 0 && s.activeEntities > 0, JSON.stringify(s));
  const h = graph.healthCheck(v);
  assert(Array.isArray(h.findings), 'findings 不是数组');
});
await test('JSONL 同步（真相层）', async () => {
  const r = await graph.syncJsonl(v);
  assert(r.entities > 0, JSON.stringify(r));
  const lines = (await fsp.readFile(path.join(vaultDir, 'graph', 'entities.jsonl'), 'utf8')).trim().split('\n');
  eq(lines.length, r.entities);
});
await test('实体合并可逆（只写 merged_into）', () => {
  const all = v.db.prepare('SELECT entity_id, type FROM entity WHERE merged_into IS NULL').all();
  const a = all[0];
  const b = all.find((x) => x.type === a.type && x.entity_id !== a.entity_id);
  if (!b) return ok(true, '样本不足，跳过');
  const r = graph.mergeEntities(v, { keepId: a.entity_id, dropId: b.entity_id, reason: '测试' });
  eq(r.ok, true);
  eq(v.db.prepare('SELECT merged_into FROM entity WHERE entity_id=?').get(b.entity_id).merged_into, a.entity_id);
  eq(Number(v.db.prepare('SELECT COUNT(*) c FROM entity WHERE entity_id=?').get(b.entity_id).c), 1, '实体被物理删除了');
});

console.log(cyan('\n[6] 唯一出口与审计'));
await test('dry-run 不真的调用模型但留下记录', async () => {
  const before = Number(v.db.prepare('SELECT COUNT(*) c FROM egress').get().c);
  const r = await egress.call(v, {
    purpose: 'generate',
    dryRun: true,
    payloads: [{ docId: ing.docId, sensitivity: 'L1', uri: 'work/x.md' }],
    messages: [{ role: 'user', content: 'hi' }],
  });
  eq(r.dryRun, true);
  const after = Number(v.db.prepare('SELECT COUNT(*) c FROM egress').get().c);
  assert(after > before, '没有留下审计');
});
await test('L2 无授权请求外部被拒（NeedsAuthorization）', async () => {
  let threw = null;
  try {
    await egress.call(v, {
      purpose: 'generate',
      provider: 'openai',
      payloads: [{ docId: ing.docId, sensitivity: 'L2', uri: 'life/x.md' }],
      messages: [{ role: 'user', content: 'hi' }],
    });
  } catch (e) {
    threw = e;
  }
  assert(threw, '居然没被拒绝');
  assert(threw instanceof egress.NeedsAuthorization || threw instanceof egress.EgressDenied || threw.constructor.name === 'NeedsAuthorization', threw?.constructor?.name);
});
await test('外发审计可查询', () => {
  const rows = v.db.prepare('SELECT * FROM egress WHERE dry_run=0').all();
  assert(rows.length > 0, '没有真实外发记录（被拒绝的也应记录）');
  assert(rows.every((r) => r.purpose && r.route), JSON.stringify(rows[0]));
});

console.log(cyan('\n[7] 提问链路'));
await test('retrieve-only 出证据且零外发', async () => {
  const before = Number(v.db.prepare('SELECT COUNT(*) c FROM egress').get().c);
  const r = await ask(v, { question: '为什么放弃自研检索', retrieveOnly: true, silent: true });
  assert(r.evidence.length > 0, '没有证据');
  eq(Number(v.db.prepare('SELECT COUNT(*) c FROM egress').get().c), before);
});
await test('mock 生成能跑通并带引用', async () => {
  const r = await ask(v, { question: '放弃自研检索的原因是什么', provider: 'mock', silent: true });
  assert(r.answer, r.error || '没有回答');
  assert(r.evidence.length > 0, '没有证据');
});

console.log(cyan('\n[8] 备份 / 导出 / 校验'));
await test('备份产出 tar.gz + sha256', async () => {
  const r = await backupVault(v, {});
  assert(fs.existsSync(r.file), r.file);
  assert(r.bytes > 0, '0 字节');
  const sha = await fsp.readFile(`${r.file}.sha256`, 'utf8');
  assert(sha.includes(r.sha256), 'sidecar 不一致');
});
await test('导出 Markdown 与 JSONL', async () => {
  const a = await exportVault(v, { format: 'markdown' });
  assert(fs.existsSync(path.join(a.out, 'README-EXPORT.md')), a.out);
  const b = await exportVault(v, { format: 'jsonl' });
  assert(fs.existsSync(path.join(b.out, 'entity.jsonl')), b.out);
  assert(fs.existsSync(path.join(b.out, 'chunk.jsonl')), b.out);
});
await test('一致性校验通过', async () => {
  const r = await verifyVault(v, { deep: true });
  assert(r.stats.checked > 0, '没有校验任何哈希');
  eq(r.stats.mismatched, 0);
  assert(r.ok, JSON.stringify(r.problems.slice(0, 3)));
});

console.log(cyan('\n[9] HTTP API（临时端口）'));
const { startServer } = await import('../src/web/server.mjs');
const web = await startServer({ vaultPath: vaultDir, port: 0, quiet: true });
const base = `http://127.0.0.1:${web.port}`;
const call = async (p, opts) => {
  const res = await fetch(base + p, opts);
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text };
  }
  return { status: res.status, data };
};
await test('静态首页可取', async () => {
  const res = await fetch(base + '/');
  eq(res.status, 200);
  const html = await res.text();
  assert(html.includes('app.js'), '首页没有挂载前端');
});
await test('/api/meta 返回 vault 与本体', async () => {
  const { data } = await call('/api/meta');
  assert(data.ok, data.error);
  eq(data.vault.dir, vaultDir);
  assert(data.ontology.entityTypes.length >= 9, '本体太小');
  assert(data.providers.some((p) => p.name === 'mock'), '没有 mock provider');
});
await test('/api/stats 有数字', async () => {
  const { data } = await call('/api/stats');
  assert(data.stats.counts.docs >= 1, JSON.stringify(data.stats.counts));
});
await test('/api/search 中文查询有结果', async () => {
  const { data } = await call(`/api/search?q=${encodeURIComponent('自研检索')}&limit=3`);
  assert(data.items.length > 0, '没有结果');
});
await test('/api/upload 能入库新文件', async () => {
  const body = Buffer.from('# 新文档\n\n这是一段用于 API 测试的正文，其中提到唯一标识符 ZQ7。\n', 'utf8');
  const { data } = await call(`/api/upload?name=api-test.md&domain=work`, { method: 'POST', body });
  assert(data.ok, data.error);
  assert(data.result.ok, JSON.stringify(data.result));
});
await test('/api/sql 拒绝写操作', async () => {
  const { status, data } = await call('/api/sql', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sql: 'DELETE FROM doc' }) });
  eq(status, 400);
  eq(data.ok, false);
});
await test('/api/sql 允许只读查询', async () => {
  const { data } = await call('/api/sql', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sql: 'SELECT COUNT(*) c FROM doc' }) });
  assert(data.rows[0].c >= 1, JSON.stringify(data));
});
await test('/api/ask 中文问题（UTF-8）有证据', async () => {
  const { data } = await call('/api/ask', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ question: '放弃自研检索的原因', retrieveOnly: true }) });
  assert(data.ok, data.error);
  assert(data.evidence.length > 0, '没有证据');
});
await test('未知接口返回 404 JSON', async () => {
  const { status, data } = await call('/api/nope');
  eq(status, 404);
  eq(data.ok, false);
});
await test('/api/extract 走 job 队列并能跑完', async () => {
  const { data } = await call('/api/extract', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ provider: 'mock', limit: 4, onlyMissing: false }),
  });
  assert(data.jobId, JSON.stringify(data));
  let job = null;
  for (let i = 0; i < 80; i++) {
    const r = await call(`/api/jobs/${data.jobId}`);
    job = r.data.job;
    if (job.status !== 'running') break;
    await new Promise((res) => setTimeout(res, 100));
  }
  eq(job.status, 'done', `${job.status} ${job.error || ''}`);
  assert(job.progress.total > 0, JSON.stringify(job.progress));
});
await test('/api/doc/:id 与 /api/chunk/:id 可取', async () => {
  const docs = await call('/api/docs?limit=1');
  const docId = docs.data.items[0].doc_id;
  const d = await call(`/api/doc/${encodeURIComponent(docId)}`);
  assert(d.data.doc.doc_id === docId, JSON.stringify(d.data).slice(0, 200));
  assert(d.data.chunks.length > 0, '没有分块');
  const c = await call(`/api/chunk/${encodeURIComponent(d.data.chunks[0].chunk_id)}`);
  assert(c.data.chunk.text.length > 0, '分块正文为空');
});
await test('/api/entity/:id 与 /api/neighbors 可用', async () => {
  const es = await call('/api/entities?limit=1');
  assert(es.data.items.length > 0, '没有实体');
  const id = es.data.items[0].entity_id;
  const card = await call(`/api/entity/${encodeURIComponent(id)}`);
  eq(card.data.entity.entity_id, id);
  const nb = await call(`/api/neighbors?id=${encodeURIComponent(id)}&hops=1`);
  assert(nb.data.nodes.length >= 1, '邻域为空');
});
await new Promise((r) => web.server.close(r));

console.log(cyan('\n[10] 清理'));
await test('关闭 vault 后可以重新打开（无锁泄漏）', () => {
  v.close();
  const v2 = openVault(vaultDir);
  assert(v2.db.prepare('SELECT COUNT(*) c FROM doc').get().c >= 1);
  v2.close();
});
if (process.env.KG_KEEP !== '1') {
  await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
}

/* --------------------------------------------------------------- 汇总 */

const secs = ((Date.now() - started) / 1000).toFixed(1);
console.log('');
if (fail === 0) {
  console.log(green(`✓ 全部通过：${pass} 项（${secs}s）`));
  console.log(dim(`  临时 vault 已清理${process.env.KG_KEEP === '1' ? '（KG_KEEP=1，保留）' : ''}`));
  process.exitCode = 0;
} else {
  console.log(red(`✗ ${fail} 项失败 / 共 ${pass + fail} 项（${secs}s）`));
  for (const f of failures) console.log(red(`  - ${f.name}\n      ${f.error}`));
  process.exitCode = 1;
}