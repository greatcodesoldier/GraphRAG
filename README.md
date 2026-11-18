# kg · GraphRAG 个人知识库管理工具

一个**离线优先、零第三方依赖**的个人知识库：把资料整理好、存下来，能全文检索、能查图谱、能基于资料回答问题，而且**十年后还能跑**。

所有实现都对照 `设计方案-GraphRAG个人知识库.md`（v0.6）写的，七条铁律一条没破：

1. 原始文件不可变（内容寻址 + sha256 校验）
2. 产物可重建（`index/` 删了不心疼）
3. 每次运行都有 `run_id`（token 与成本可追溯）
4. **每条边必须有原文引用**（没有 quote 的边在校验阶段就被丢掉）
5. 没有 Golden Set 不许改 prompt（prompt 带版本号，按 chunk_hash 缓存）
6. 数据比代码活得久（纯文本 + SQLite，一个文件夹拷走就能用）
7. 默认不外发（唯一出口 + 默认拒绝 + 标签传播取最高等级）

---

## 30 秒上手

### 最省事：双击 `启动知识库.bat`

项目根目录有个 **`启动知识库.bat`**，双击它就行：

1. 弹出一个黑窗口（这就是服务本体，**用的时候别关**）
2. 浏览器自动打开 `http://127.0.0.1:7788/`，直接开始入库和查询
3. 用完关掉那个黑窗口 = 停止服务

第一次双击会自动创建知识库（`vault/`），不需要先跑任何命令。窗口里会打印实际地址，浏览器没自动弹出来就手动复制打开。

> **双击两次不会打架**：第二个窗口会识别出「已经有一个在运行」，直接打开浏览器后退出，把多余窗口关掉即可。
> 换端口：`启动知识库.bat --port 7799`（4 位以上随意；被占用时把它加在快捷方式的「目标」后面）。
> 如果 Windows 弹防火墙提示：服务只监听 `127.0.0.1`（本机回环），点「取消」也照样能用。

### 想用命令行（等价操作）

```powershell
cd D:\GitRepository\dsh\code\GraphRAG

# 1. 创建 vault（默认在 ./vault，已 gitignore）
node --disable-warning=ExperimentalWarning bin/kg.mjs init

# 2. 入库（md / txt / html / docx / xlsx；pdf 尽力解析）
node --disable-warning=ExperimentalWarning bin/kg.mjs add "我的资料目录\" --domain work

# 3. 打开 Web 管理界面（自动开浏览器；加 --no-open 不弹窗）
node --disable-warning=ExperimentalWarning bin/kg.mjs web
#   → http://127.0.0.1:7788/
```

> 嫌命令长？先 `npm link`（或 `node bin/kg.mjs` 加别名），之后直接 `kg add ...`。
> 所有命令都自动加 `--disable-warning=ExperimentalWarning` 是因为用了 Node 内置的 `node:sqlite`。

### 让抽取/问答真正跑起来

`kg add` 只做解析与索引（不需要任何模型）。要让 LLM 抽实体、回答问题，需要一个模型：

```powershell
# 方式 A：外部 API（工作/学习资料，L0/L1 可外发）
$env:KG_API_KEY = "sk-..."        # 或写进仓库根目录 secrets.json（已 gitignore）
node bin/kg.mjs doctor             # 确认 key 被识别
node bin/kg.mjs extract --limit 20
node bin/kg.mjs ask "某某决策的原因是什么"

# 方式 B：本地模型（生活/健康/财务域唯一出路，装 Ollama 后可用）
ollama serve
ollama pull qwen3:8b
node bin/kg.mjs doctor             # 本地模型显示"可用"后，生活域语义功能才打开

# 方式 C：离线自测（不联网不花钱，只验证链路是否通）
node bin/kg.mjs extract --provider mock --limit 20
```

`config/models.json` 里默认接的是 DeepSeek 的 OpenAI 兼容接口；任何兼容 `/v1/chat/completions` 的供应商都能用（硅基流动、阿里百炼、智谱、vLLM…），在 Web 的「设置」页填 base_url + key 即可。

---

## 两个界面，同一套逻辑

**CLI**：适合批量入库、脚本化、SSH。
**Web**（双击 `启动知识库.bat`，或 `kg web`）：适合日常整理与查询，页面全部是原生 JS，零构建零依赖。

| 页面 | 能做什么 |
|---|---|
| 概览 | 规模、域/等级分布、最近入库、图谱体检、可用状态横幅、快捷动作 |
| 资料库 | 拖拽上传、按域/等级/状态过滤、详情抽屉（分块/实体/关系/全文）、改定级、重解析、删除 |
| 全文检索 | 中文二元组 + BM25，命中的片段高亮，可按域与等级上限过滤 |
| 提问 | 检索 + 引用式回答，可切「只检索不生成」（零外发、秒回） |
| 实体与关系 | 实体卡片（关系 + 出处）、力导向关系图、全局图谱 |
| 审核队列 | 合并候选、低置信边、本体外类型、定级待复核，一键通过/拒绝 |
| 数据库查询 | 只读 SQL 控制台、表行数、run 台账、外发审计、授权、维护动作 |
| 数字分身 | 决策日志（30 秒版 / 标准版）、连续天数、到期复盘 |
| 设置 | provider 与 key、路由、分块与检索参数、安全边界（只读展示）、环境检查 |

---

## 目录结构

```
启动知识库.bat            双击即用的入口（起服务 + 自动开浏览器）
bin/kg.mjs                 CLI 入口（所有子命令）
config/
  settings.json            分块/抽取/回答参数
  models.json              provider 配置（默认 openai 兼容 → DeepSeek）
  ontology/*.json          本体：44 实体类型 / 35 关系类型，按域加载
  prompts/extract_v1.json  抽取 prompt（带版本号，改动要过 Golden Set）
src/lib/
  vault.mjs  db.mjs  config.mjs         vault 生命周期 / SQLite schema / 配置
  parse/{text,docx,xlsx,pdf,zip}.mjs    手写解析器（ZIP/DOCX/XLSX/PDF 零依赖）
  chunk.mjs  tokenize.mjs               结构感知分块 / 中文二元组分词 + FTS5 查询构造
  classify.mjs  policy.mjs  egress.mjs  定级 / 策略引擎 / 唯一外发出口
  ingest.mjs  search.mjs  extract.mjs   入库 / 检索 / 抽取（校验 + 缓存 + 审核）
  graph.mjs  ask.mjs  review.mjs        图谱写入与合并 / 问答 / 审核
  self.mjs  backup.mjs  health.mjs      决策日志 / 备份导出 / 体检
  providers/{openai,mock}.mjs           OpenAI 兼容 provider / 离线 mock
src/web/                  server.mjs（node:http）+ api.mjs（REST）+ public/（前端）
test/run.mjs              63 项离线自测：node test/run.mjs
test/lint.mjs             语法体检（含零构建前端 app.js）
test/ui-smoke.mjs         前端冒烟：最小 DOM 里把 9 个视图真跑一遍
docs/IMPLEMENTATION.md    设计方案逐条对照（做了什么、故意没做什么、为什么）
```

### vault 里有什么

```
vault/
  vault.json               策略配置（域/等级/路径规则/黑名单/配额）← 纳入 git，放宽留痕
  catalog.db               SQLite：文档、分块、实体、边、证据、抽取原样、审核、审计、run
  raw/<ab>/<sha>.<ext>     原始文件（内容寻址，永不改写）
  docs/<date>-<sha8>-<标题>.md   人工可读的解析结果（Obsidian 可直接打开）
  graph/entities.jsonl     图谱真相层（edges.jsonl / alias_map.json / entities/*.md）
  self/                    决策日志 principles/ samples/ cases/ style.md
  policy/grants.jsonl      外发授权（只追加、有时效、可撤销）
  policy/changes.jsonl     定级变更留痕
  .kgmeta/                 manifest、备份、导出（可重建）
```

原则：**`raw/` 与 `docs/` 是你的数据资产；`index/` 与 SQLite 里的一切都可以重建。**

---

## 安全边界（这部分写错就等于没有隐私）

| 等级 | 谁 | 语义加工 | 外发 |
|---|---|---|---|
| L0 public | learn | 外部 API | 可外发 |
| L1 internal | work | 外部 API | 可外发（留审计） |
| L2 personal | life / home | **只能本地模型** | 需逐次授权 |
| L3 secret | health / finance | **只能本地模型** | 需授权 + 默认黑名单 |

- **唯一出口**：`src/lib/egress.mjs` 的 `call()` 是全项目唯一能发外部请求的地方；`kg policy check` 会静态扫描源码，其他文件出现 `fetch(` 就报错。
- **fail-closed**：本地模型不可用时，生活域的语义功能直接关闭并抛错，**绝不静默降级到外部 API**。存储、看原文、关键词检索永远可用。
- **标签传播取最高等级**：拼装上下文时按最高等级路由，堵死"1 份 L1 + 1 份 L3 打包外发"的泄漏路径。
- **黑名单压倒授权**：`health/**`、`finance/**`、`self/decisions/**` 即便有授权也不外发。
- **一切留痕**：每次模型调用（含被拒绝的）都写 `egress` 表；降级敏感度必须写原因。

随时自查：

```powershell
node bin/kg.mjs policy check      # 5 个攻击用例 + 静态扫描
node bin/kg.mjs policy egress     # 最近外发记录
node bin/kg.mjs verify            # sha256 与引用完整性
```

---

## 验证与维护

```powershell
node test/lint.mjs                 # 语法体检：36 个文件逐个 node --check
node test/run.mjs                  # 63 项离线自测（临时 vault，不碰真实数据）
node test/ui-smoke.mjs             # 前端冒烟：无浏览器把 9 个视图 + 弹窗真跑一遍
node bin/kg.mjs doctor             # 环境与配置体检
node bin/kg.mjs health             # 图谱体检（孤儿率 / RELATED_TO 占比 / 无边证据）
node bin/kg.mjs verify             # 一致性校验
node bin/kg.mjs backup             # 一致性归档（VACUUM INTO + tar.gz + sha256）
node bin/kg.mjs export --format md # 退出机制：一条命令把数据带走
node bin/kg.mjs graph reset --yes  # 换 prompt/解析器后清空图谱产物重抽
```

`npm run check` 一次跑完 lint + 自测。

**恢复演练**：每季度把 `backup` 产物解开到一个空目录，把 `raw/` + `docs/` + `graph/` 拷进去，跑 `kg verify`。没演练过的备份等于没有备份。

---

## 已知边界（故意的，不是 bug）

- **PDF 是尽力而为**：文本型 PDF 能抽出来，扫描件会标 `needs_ocr` 而不是假装成功。要 OCR 请先转成文本再入库。
- **没有向量检索**：`vec` 表已就位但未启用。个人库规模下 FTS5 + BM25 + 图谱足够；加嵌入需要额外供应商，会破坏"零依赖"（见 `docs/IMPLEMENTATION.md`）。
- **不做 work/life 物理隔离**（D4）：靠策略引擎 + 审计做补偿管控。
- **配置用 JSON 不是 TOML**：零依赖下 JSON 解析是安全的，TOML 要自己写解析器（偏离点与理由见 `docs/IMPLEMENTATION.md`）。
- **图谱不建给 health/finance**：这类域默认 `graph:false`，只存结构化事实。

---

## 下一步可以做什么

按价值排序的建议路线（都在设计方案里有对应章节）：

1. **Golden Set + 评测脚本**：60 个真实问题，Top-5 召回率与引用准确率（§8.1）——没有它就不该改 prompt。
2. **嵌入 + 混合检索（RRF）**：等你有第二个供应商的 embedding key 再开，维度定错要全量重嵌。
3. **MCP server**：让 Claude/Cursor 之类的 Agent 直接查这个库（1 天工作量）。
4. **社区摘要 / 全局综述**：关系型与综述型问题占比上来之后才划算。
5. **反思期与原则沉淀**：把 `self/decisions/` 里攒下来的决策周期性总结成 `principles/`。