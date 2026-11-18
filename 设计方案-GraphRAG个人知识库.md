# 个人知识库与图谱索引系统 · 设计方案 v0.6

> **v0.6 新增目标（D6）**：这套库的终极用途之一是**训练"像我一样行为与思考"的个人数字分身（虚拟人）**。
> **核心技术判断**：**不要微调一个 LLM 来"变成你"**——个人语料量级、记忆可靠性、十年可维护性三条都不支持。正确路线是 **知识层（RAG）+ 风格层（人格卡 + 高保真样例）+ 决策层（原则与偏好检索）**，微调只在"仅学语气句式"这一件事上作为二期可选项。
> **新增 §17 专门讲这件事**：数据准备、三层架构、评估方法（盲测辨识率）、以及必须正视的法律与伦理红线。
> **一句话提醒**：这项工作最大的瓶颈不是模型，是**"你的思考过程"这类数据历史上没被记录过**——它只能从今天开始主动采集，回溯补不回来。
>
> **v0.5（D4/D5）**：单 vault 统一管理 + 生活域完整可用（本地模型全链路，接受推理慢）。跨域问题因"标签取最高等级"自动落在本地模型上（§7.6⑧、§16.6）。
> **v0.4（D1″）**：分级保密双轨制——工作域可外发外部 LLM；生活域只能本地模型处理，不可用即 fail-closed；外发需逐次授权（§4.3 + §7.5）。
> **v0.3（D3）**：长期陪伴 + 全量个人数据 + 跨硬件跨系统可迁移；数据资产优先，索引可弃（§16）。
>
> 本文档是**设计蓝图**，不含已实施代码。阅读顺序：第 1 章 → **§4.3 + §7.5（安全边界）** → **§7.6（本地模型）** → **§17（数字分身）** → **§16（可移植性）** → 第 10 章（路线图）。

---

## 版本与已确认决策

| 版本 | 变更 |
|---|---|
| v0.1 | 完整方案初稿 |
| v0.2 | 落实 D1（走外部 API）、D2（Neo4j Docker） |
| **v0.3** | **D3：长期陪伴 + 全量个人数据 + 跨硬件跨系统可迁移**。新增 §16，重做存储分层、数据模型、路线图与风险表 |
| **v0.4** | **D1″：分级保密双轨制**。重写 §4.3，新增 §7.5 外发管控引擎，策略引擎提前到 M1 |
| **v0.5** | **D4（单 vault）+ D5（生活域完整可用）**。新增 §7.6 本地模型运行层；§16.6 重写为单 vault 补偿管控 |
| **v0.6** | **D6：个人数字分身**。新增 §17（数据准备、三层架构、盲测评估、法律与伦理红线）；vault 增加 `self/` 语料层；本体增加 `Self` 与人格关系；数据分类增加 `persona_value` 维度；路线图新增 P 系列（分身）里程碑，与主线解耦 |

**已确认决策**

| # | 决策 | 连带影响 |
|---|---|---|
| **D1″** | 双轨制：工作域可外发；**生活域只能本地模型处理**，不可用则 fail-closed；外发需逐次授权 | 可执行引擎（§4.3 + §7.5）：唯一出口 + 默认拒绝 + 标签传播 + 授权审计 + 静态检查 |
| **D2′** | Neo4j 只作可重建物化层，真相是纯文本 + SQLite | `kg rebuild` 可完整重建；与 D3 迁移要求一致（§16.2） |
| **D3** | 长期陪伴（10 年+）+ 全量个人数据 + 跨硬件/跨系统可迁移 | 一等非功能需求，对选型有否决权（§16） |
| **D4** | **单 vault** 统一管理，不做物理隔离 | 策略引擎升级为第一道防线 + 四项补偿管控（§16.6） |
| **D5** | **生活域完整可用**，本地模型承担全链路，接受慢 | 本地运行时为硬依赖（§7.6）：速度预算、异步入库、超时降级、digest 锁定 |
| **D6**（v0.6 确认） | **个人数字分身**：以"行为与思考方式像我"为目标，**用 RAG + 风格层 + 决策层实现，不微调基座**；默认全本地运行；对外使用必须有显著标识与逐次授权 | 数据侧新增 `self/` 语料层与"决策日志"这一**必须从现在开始采集**的数据（§17.3）；技术上新增风格档案与人格卡两种数据结构（§17.4）；合规侧受深度合成标识义务约束（§17.6）。**分身是"读"的一种方式，不改变 vault 的真相层结构** |

> **仍需你确认的具体参数**：① 首批语料规模与构成（§14 Q1）；② 本机内存/显存确切数值（§14 Q10）；③ 目标 OS 是否含 macOS/Linux（§14 Q8）；④ **分身的目标形态与用途边界**（§14 Q13–Q15：只自用 / 要不要对外交互 / 要不要声音形象）。
>
> **已关闭的问题**：Q7（生活数据纳入 → 纳入）、Q11（双 vault → 单 vault）。

---

## 0. 术语速查

| 术语 | 在本方案中的含义 |
|---|---|
| 原始层 Raw | 原始文件（PDF/DOCX/网页/手记），按内容哈希存储，永不修改 |
| 解析层 Parsed | 原文 → Markdown/纯文本，保留结构与表格 |
| 分块 Chunk | 可检索的最小文本单元，带字符偏移，是图谱的"证据基座" |
| 本体 Ontology | 预先定义的实体类型（Entity Type）与关系类型（Relation Type）清单 |
| 抽取 Extraction | LLM 从 chunk 中抽出实体/关系，并附原文引证（quote + span） |
| 实体对齐 Resolution | 把"张总 / 张三 / 张经理"合并为同一个 canonical 实体 |
| 社区 Community | 图上紧密连接的子群，用于回答"综述型/全局型"问题 |
| 索引台账 Ledger | 记录"哪份文档的哪个版本、用哪个模型和 prompt 生成了哪些下游产物"的表 |
| Golden Set | 人工标注的问答评估集，是"是否变好"的唯一裁判 |

---

## 1. 一页纸结论（TL;DR）

### 1.1 推荐架构：Vault（真相）+ Index（视图）

```
╔═══════════════════════════════════════════════════════════════════════╗
║  VAULT —— 唯一需要备份和迁移的东西（纯文本 + SQLite，零服务，跨 OS）    ║
╠═══════════════════════════════════════════════════════════════════════╣
║  vault/raw/           原始文件，按 sha256 内容寻址，永不修改            ║
║  vault/notes/         你的笔记与随手记（Markdown + YAML front matter）  ║
║  vault/docs/          解析后的 Markdown（人可读，可从 raw 重建）        ║
║  vault/graph/*.jsonl  实体/关系/社区 的文本真相（一行一条，git 可 diff）║
║  vault/entities/*.md  实体档案卡（人可读、可手改、可被 Obsidian 检索）  ║
║  vault/catalog.db     SQLite 单文件：台账/审核队列/run 日志/分块文本     ║
║  vault/.kgmeta/       manifest 清单 + sha256 + schema 版本 + 迁移脚本    ║
╠═══════════════════════════════════════════════════════════════════════╣
║  INDEX —— 全部可删除、可 `kg rebuild` 重建，不进备份、不进 git          ║
╠═══════════════════════════════════════════════════════════════════════╣
║  index/vector/        向量索引（换嵌入模型 → 全量重算，天生是缓存）     ║
║  index/graph/         图库物化：Neo4j（可选）／内存图／Kùzu            ║
║  index/bm25/          全文倒排（含 jieba 分词文本，解决中文 BM25）      ║
╠═══════════════════════════════════════════════════════════════════════╣
║  服务层   CLI `kg` / MCP Server / FastAPI  ── 只读 Vault + Index        ║
║  应用层   DSH Agent / Web UI / 任何编辑器（Obsidian、VS Code、grep）    ║
╚═══════════════════════════════════════════════════════════════════════╝
```

**这个架构的全部意义只有一句**：
> **迁移 = 把 `vault/` 一个目录拷到新电脑**（或 `git clone`），然后 `kg rebuild` 重建索引。
> 十年后即使本项目代码失传、Docker 消失、模型全换代，`vault/` 里的 Markdown / JSONL / SQLite 依然能被任何工具读取——这才是"长期陪伴"的技术含义。

> **D6 补充**：上面没有单独画出来的 `vault/self/` 是**数字分身的语料层**（决策日志、原则自述、情境-反应配对、风格档案）。它同样是纯文本、同样随 vault 迁移；分身本身是"读这些数据的一种方式"，不是新系统（详见 §17）。

### 1.2 选型结论（个人单机、Windows 起步）

| 环节 | 首选 | 备选 | 一句话理由 |
|---|---|---|---|
| **数据真相层** | **纯文本（Markdown + JSONL）+ SQLite 单文件** ✅D3 | Parquet / DuckDB | 唯一需要备份的东西；任何编辑器、任何十年后的工具都能读，不依赖本项目的代码 |
| 文档解析 | **Docling**（+ RapidOCR 兜底扫描件） | PyMuPDF4LLM、Unstructured | 表格/版面保留最好，输出 Markdown 天然适合分块 |
| 分块 | **结构感知（标题树）+ 长度兜底**，500–800 中文字 | 语义分块 | 结构分块可解释、可复现，优于纯语义切分 |
| 图谱构建框架 | **自己写 300–400 行"抽取→校验→落 JSONL"** | LlamaIndex PropertyGraphIndex、LightRAG、nano-graphrag | 真相层文件格式与可重放台账是自研理由；框架读不出你要的格式 |
| 图数据库 | **Neo4j Community 5.x（Docker）= 可选物化层** ✅D2′ | Kùzu（嵌入式）、纯 Python 内存图（networkx） | 查询与可视化体验最好，但**全部可由 `vault/graph/*.jsonl` 重建**；不装 Docker 也能用全部功能，只是慢 |
| 向量库 | **可丢弃缓存**：先 SQLite/DuckDB 存向量，规模上来再 LanceDB | Qdrant、faiss | 换嵌入模型必须全量重算 → 它天生不是资产，**别为它做迁移设计** |
| 元数据/台账 | **SQLite（永远用它，单文件）** | ~~Postgres~~（**放弃**:要服务、要迁移、单用户没必要） | 索引台账最容易漏、却最救命 |
| 嵌入模型 | **双轨**：工作/公开域用 API（bge-m3 / text-embedding-v3），**生活域必须用本地模型** | 本地 bge-m3 / bge-small-zh（CPU 可跑） | ⚠️ DeepSeek 无 embedding 接口；**生活域的向量不能由外部生成**（嵌入=把原文发出去） |
| 重排模型 | 工作域用 API `bge-reranker-v2-m3`；**生活域用本地**或直接跳过重排 | 阿里 gte-rerank（仅 L0/L1） | 重排同样要读原文，**同属外发行为**，别漏了它 |
| 抽取/生成 LLM | 工作域 **deepseek-chat**；**生活域本地**（Qwen3-14B/8B Q4，Ollama/llama.cpp） | qwen-max、deepseek-reasoner（仅 L0/L1） | **D5：生活域靠本地模型达到"完整可用"，不是降级可用**；速度预算见 §7.6② |
| 服务形态 | **MCP Server（stdio）+ CLI `kg`** | FastAPI + Web UI | MCP 可被 DSH 及其他 Agent 当工具调用；CLI 是十年后还活着的那个接口 |

### 1.3 六步路线（详细见第 10 章）

1. **准备**（1 周）：环境 + 数据盘点 + 评估集 40 题 + 本体 v0.1 草案
2. **打底**（1 周）：解析 + 分块 + 向量检索的**纯 RAG baseline**（此时还没有图）
3. **建图**（2–3 周）：LLM 抽取 + 图谱入库 + 实体对齐 + 溯源
4. **接入**（1 周）：混合检索 + 重排 + MCP 工具 + 引用式回答
5. **加固**（2 周）：增量更新、审核队列、社区摘要、评估回归
6. **迭代**（长期）：评估驱动 + 本体演进 + 图谱体检

> **最重要的一句话**：先把"**可重放 + 可溯源 + 可评估 + 可迁移**"四条铁律打进架构，图谱质量是长期运营出来的，不是一次性构建出来的。

---

## 2. 目标、边界与"什么不该进图谱"

### 2.1 明确目标（可验收）

| 目标 | 验收方式 |
|---|---|
| 知识可检索 | 给定 60 个真实问题，Top-5 证据召回率 ≥ 80% |
| 答案可信 | 回答中每条结论都能点到 `chunk_id + 原文引用 + 文档链接`，引用准确率 ≥ 95% |
| 图谱可用 | 关系型/多跳问题答案正确率显著优于纯向量 RAG |
| 可持续 | 新增/修改/删除一份文档，无需人工重跑全量，10 分钟内完成 |
| **可迁移（D3）** | **在一台全新电脑（尽量不同的 OS）上：拷贝 `vault/` → `uv sync` → `kg verify` → `kg rebuild` → 跑通 Golden Set**，全程 ≤ 1 小时、不需要 Docker、不需要重新配置数据 |
| **零越级外发（D1″）** | 跑一遍"攻击测试"：L2/L3 数据在**无授权、本地模型不可用**的情况下，**任何一条路径都无法把内容发到外部 API**（含查询文本、图谱拼装、MCP 工具返回）。允许失败（拒绝服务），不允许泄露 |
| **长期可读（D3）** | **拔网、关服务**，只用文本编辑器 + `grep` + `sqlite3` 能读到全部知识；`kg verify` 全部哈希通过 |
| **全生命周期（D3）** | 十年尺度的数据增长（含冷数据归档、格式迁移、模型换代）不需要重建整个库 |

### 2.2 明确边界

**适合进图谱的：**
- 实体关系明确的知识：项目 / 人 / 组织 / 系统 / 技术组件 / 需求 / 决策 / 风险 / 术语 / 制度条款（工作域）
- 生活域里的关系型知识：家庭成员 / 住址与房产 / 保单与受益关系 / 就医记录与医生 / 学习课程与技能 / 社交圈（**生活域实体类型见 §6.3 的多域本体**）
- 有跨文档指代、需要多跳推理的内容（"这个决策影响了哪些系统""这份保单覆盖哪些家人"）
- 需要保持一致性的术语表、流程知识

**不该进（或不该强求）图谱的：**
- 大段叙述性、无实体结构的散文（进 chunk 就够，硬抽只会造噪声）
- 表格型数据（账单、流水、体检指标）→ **用 SQLite 关系表存**，图里只放"这张表是什么/在哪"
- 时效性极强的一次性信息（通知、日志）→ 进 chunk 并设 TTL，不建图
- 代码本体（代码用 AST/符号索引，别让 LLM 猜函数关系）
- **原件（照片、扫描件、证件影像）** → 只做内容寻址存档 + 元数据登记，不上图、不做文本抽取（二期再谈 OCR）

### 2.3 四个不做什么（反过度工程）

1. **不追求"全自动无人值守"**：抽取必然有错，必须有审核环节，否则图会变成垃圾场。
2. **不追求本体完备再动手**：本体是演化出来的，v0.1 有 8–12 种实体类型、10–15 种关系就够用（多域扩展见 §6.3）。
3. **不上微服务/分布式**：个人知识库单机 SQLite + 嵌入式即可，运维成本会直接杀死这个项目。
4. **不为你现在用的任何一个软件做绑定（D3）**：不用 Obsidian 私有语法、不用 Notion 数据库、不用任何"导出后格式已损"的格式。Markdown 只写标准语法 + YAML front matter（Obsidian 能读，但不是为它写的）。

---

## 3. 总体架构与四条铁律

### 3.1 数据流全景

```mermaid
flowchart TD
    A[原始文件 data/raw] -->|sha256 去重| B[文档登记 doc]
    B --> C[解析 Docling → Markdown]
    C --> D[结构感知分块 chunk]
    D --> E1[向量化 → 向量索引]
    D --> E2[LLM 抽取 → 候选实体/关系 JSON]
    E2 --> F[校验: schema / span / 去重]
    F --> G{置信度阈值}
    G -->|高| H[自动合并入库]
    G -->|低| I[人工审核队列]
    I --> H
    H --> J[(图库 Neo4j)]
    H --> K[(元数据库 SQLite)]
    J --> L[社区检测 + 社区摘要]
    L --> J
    E1 --> M[检索服务]
    J --> M
    M --> N[MCP Server / FastAPI]
    N --> O[DSH Agent / Web UI]
    K -.索引台账/评估结果.-> M
```

### 3.2 四条铁律

#### 铁律一：可重放（Replayable）

**所有下游产物都必须能从原始文件 + 配置重新生成，并打上版本号。**

- 每条记录都带 `run_id`，`run` 表记录：`模型名 / 模型版本 / prompt 版本 / 本体版本 / 温度 / 时间 / 成本`。
- 换模型、换 prompt、改本体时，可以选择性地只重跑某一层（例如"只用新 prompt 重跑 2024 年之后的文档"）。
- **反例**：直接 `INSERT` 抽取结果、不留 run_id → 半年后模型升级，你无法回答"这条关系是哪来的、还准不准"。
- **实现要点**：`data/derived/` 全部可删除重建；`data/raw/` 只增不改。原始文件用 `sha256` 命名，天然幂等。

#### 铁律二：可溯源（Traceable）

**图谱里的每一个节点和每一条边，都必须能追到"哪份文档的哪一段原文"。**

- 边（关系）上必须挂证据：`edge_evidence(edge_id, chunk_id, char_start, char_end, quote)`。
- 抽取时**强制要求 LLM 返回原文引用片段**，不接受"模型自己总结的关系"。这是压制幻觉最有效的一招——因为你能用字符串匹配校验 quote 是否真的存在于 chunk 中，**quote 对不上的直接丢弃**。
- 好处不止于防幻觉：审核时人工看 quote 一秒判对错；回答时把 quote 作为引用给用户，可信度直接拉满。

#### 铁律三：可评估（Measurable）

**没有 Golden Set 的优化就是自我感觉良好。**

- 第 1 周就要有 40 道题（从真实工作提问里抄），分四类：事实型、关系型、多跳型、综述型。
- 每次改 prompt / 换模型 / 调检索，跑同一套题，看指标涨跌，不看感觉。
- 指标见第 9 章。

#### 铁律四：可迁移、可退出（Portable & Escapable）— D3 新增，拥有否决权

**数据必须活得比这套代码久，也必须活得比这台电脑久。**

- **单文件夹法则**：全部数据在 `vault/` 一个目录里，迁移 = 拷贝目录 + `kg rebuild`。不允许任何数据只存在于 Docker volume、云服务、本机注册表或某个软件的私有格式里。
- **纯文本真相法则**：真相层只用 Markdown / JSONL / SQLite。**禁止**用 pickle、自定义二进制、只有某个库能读的格式作为真相。索引层随便用什么。
- **无服务可读法则**：拔掉网络、不启动任何服务，用 `grep` + 文本编辑器 + `sqlite3` 必须能读到全部内容的问题。
- **可退出法则**：`kg export --format=markdown|jsonl|obsidian` 一条命令把数据带走；本方案必须接受"你三年后换一套工具"这个事实。
- **可校验法则**：每份原始文件有 sha256 且在 `manifest` 里登记，`kg verify` 能发现文件损坏或被篡改（应对十年尺度的 bit rot）。
- 判定一个设计是否可以接受，只需问：**"如果五年后我不写代码了，这些数据还能读出来吗？"** 答案是"不能"的方案，一律否决。

### 3.3 关键设计取舍（为什么这么选）

| 取舍 | 选择 | 理由 |
|---|---|---|
| **数据资产 vs 索引** | **资产优先，索引可弃**（D3） | 图谱/向量/社区摘要全是"如何更好地读"，不是"数据本身"。把它们当资产会导致迁移、备份、版本管理全部变复杂 |
| 微软 GraphRAG 全量 vs 轻量方案 | **起步用轻量（自写 / LightRAG / LlamaIndex），二期加社区摘要** | 微软版每个 chunk 要做抽取 + 1~2 轮 gleaning，几千 chunk 就是上万次 LLM 调用；且以全量重建为主，增量弱 |
| 图 vs 向量 | **两者都要，且向量是主路、图是增强** | 图擅长多跳/关系/全局，向量擅长语义相似。只上图不上向量会让事实型问题变差 |
| 抽取粒度 | **按 chunk 抽，边级合并时做去重与聚合** | 按文档整体抽会漏；按句抽会碎 |
| 关系是否带属性 | **带 `description` + `weight` + `confidence` + `valid_from`** | 边描述文本会被向量化，质量直接影响召回；时间字段支撑"长期演化"（§16.5） |
| 存储分离 | **真相（文本+SQLite）／ 物化索引（可弃）／ 服务（可换）** | 三者生命周期完全不同，混在一起就没法迁移 |

---

## 4. 阶段一：准备工作（What you need before coding）

### 4.1 环境准备清单

> 当前机器实测：Node v24 ✅、Git ✅；**Python 未安装** ❌；uv / Docker / Ollama 未安装 ❌。

| 项 | 动作 | 备注 |
|---|---|---|
| Python 3.12 | 安装（官方安装包勾选 PATH，或 `winget install Python.Python.3.12`） | 别用 Microsoft Store 版本，路径会很难受。**版本要写进 `pyproject.toml`**（十年后你得知道它跑在什么版本上） |
| uv | `pip install uv` 或独立安装 | 管理 venv 与依赖，比 pip 快得多；**`uv.lock` 必须入库** |
| SQLite | 无需安装（Python 自带） | 但要在 `kg doctor` 里检查 `sqlite3.sqlite_version` ≥ 3.35（FTS5 + JSON 函数） |
| Docker Desktop | **可选**（D2′：只在想用 Neo4j 可视化时安装） | 不装也能用全部功能，只是少一个更快的查询引擎 |
| Ollama / 本地模型 | **生活域必须（D5：完整可用，接受慢）**；只做工作域可暂不装 | 16 GB 内存跑 8B Q4（串行），**32 GB 推荐**（14B Q4 + 嵌入 + 重排）；详见 §7.6④ |
| 加密容器 | **建议**：VeraCrypt（跨 OS 可读）或 BitLocker（含恢复密钥） | 见 §16.6；这决定"换电脑时数据还能不能解开" |
| 磁盘 | 预留 ≥ 20 GB，长期按每年 2–5 GB 估 | `raw/` 是主要增长源；`index/` 可随时删 |
| Git 仓库 | **两个仓库**：代码 `kgrag` + **vault（私有库）** | vault 的 git 是"备份 + 时间机器"，不是代码管理；`raw/` 视体积决定是否入库（§16.3） |

### 4.2 数据盘点（比装环境更重要）

先花 2 小时做这张表，它决定后面所有工作量：

| 资产类型 | 数量级 | 格式 | 是否含密 | 更新频率 | 处理优先级 |
|---|---|---|---|---|---|
| 项目文档 / 需求 / 设计 | ? | docx/pdf/md | 高 | 低 | P1 |
| 会议记录 / 决策纪要 | ? | docx/飞书/邮件 | 中 | 高 | P1 |
| 技术规范 / 内部 Wiki 导出 | ? | html/pdf | 中 | 中 | P1 |
| 个人笔记 | ? | md/txt | 低 | 高 | P0（试水） |
| **聊天记录 / 日记 / 语音备忘** | ? | txt/json/音频 | **高** | 高 | **P1（D6：分身语料，比文档更有"我"）** |
| **决策与取舍记录** | 0（尚未开始） | md | 高 | 每天都在产生 | **P0（D6：必须今天开始采集）** |
| 培训材料 / 书籍 | ? | pdf | 低 | 极低 | P2 |
| 表格 / 报表 | ? | xlsx/csv | 视情况 | 高 | **不进图**，单独 SQL |

**建议第一步只用「个人笔记 + 3 份最有代表性的项目文档」跑通，约 20–50 万字以内。** 语料太小看不出图的价值，太大前期调试成本爆炸。

### 4.3 分级保密与双轨模型路由（D1″，v0.4 已确认）

**你的要求被落实为三条硬规则：**

| # | 规则 | 精确含义 |
|---|---|---|
| **R1** | **工作数据可外发** | `work` / `learn` 域默认 `sensitivity=internal`，走外部 API，**无需逐次授权**（但每次外发都留审计记录） |
| **R2** | **生活数据默认只走本地模型** | `life` / `home` / `health` / `finance` 域默认 `personal`/`secret`，路由固定为 `local_only`。**本地模型不可用时，该域的语义功能直接关闭（fail-closed），绝不静默降级到外部 API** |
| **R3** | **生活数据外发必须授权** | 无授权则请求被拒绝。授权是**逐次/限时/可撤销**的显式动作，且必须留下原因与审计；存在**永不外发黑名单**，任何授权都越不过它 |

> **⚠️ 这里有一个必须澄清的语义**（如果理解不同请纠正我）：
> "只在本地模型可用的情况下使用" = **生活数据的语义加工（实体抽取、向量嵌入、总结、问答）需要有本地模型才进行**。
> 但 **存储、解析成文本、原文查看、本地关键词检索（FTS5）永远可用** —— 它们不需要任何模型，因此不受本地模型是否就绪的影响。
> 也就是说，**没有本地模型时你的生活数据依然能存、能搜、能看，只是不能被 LLM 加工**。这是有意的降级设计，不是故障。

**① 敏感度等级与路由矩阵**

| 等级 | 默认归属 | 典型内容 | 抽取 | 嵌入 | 生成 | 建图 | 外发授权 |
|---|---|---|---|---|---|---|---|
| **L0 public** | `learn`（公开资料） | 公开文档、书籍、教程 | 外部 | 外部 | 外部 | 是 | 不需要 |
| **L1 internal** | `work` | 公司内部文档、会议纪要 | 外部 | 外部 | 外部 | 是 | 不需要（留审计） |
| **L2 personal** | `life` `home` | 个人笔记、人际往来、家庭事务 | **本地** | **本地** | **本地** | 是（本地图） | **需要** |
| **L3 secret** | `health` `finance` | 健康、财务、证件号、家人隐私 | **本地** | **本地** | **本地** | **默认否**（只存结构化事实） | **需要 + 默认黑名单** |

**② 五个关键设计点（每一条都是防事故的）**

1. **定级不靠猜**：入库时按"目录白名单 + 关键词规则 + 人工覆盖"定级，**绝不让 LLM 判敏感度**（判错一次就泄露一次）。定级结果写进 front matter 与 `catalog.db`，可见、可改、可审计。

2. **标签沿数据流传播（label propagation）**：`doc L3 → chunk L3 → 实体/边 = 所有来源中的最高等级`。
   - 一条边若同时由 L1 工作文档与 L3 生活文档支持，**该边按 L3 处理**。
   - 检索时**上下文按最高等级路由**：只要拼进上下文的任何一段是 L2/L3，整个生成调用就必须走本地模型。
   - 漏了这条，攻击路径是："用工作域问题把敏感事实从图谱里拼出来，再合法外发"——这是图谱系统特有的泄露方式，必须在设计层面堵死。

3. **跨域连接默认不物化**：`work ↔ life` 的边（"张三 OWNS 项目A" + "张三是我丈夫"）本身就是隐私渠道。**默认不建立跨域边**；需要时在本地视图里临时连，不写进真相层。这是"图的连接性"带来的副作用，绝大多数 RAG 方案都忽略了。

4. **问题本身也是数据**：你问"我妈的血糖最近怎么样"，**这句话就已经泄露了**。所以域内问答（`--domain life`）的**查询改写、嵌入、生成全部走本地**；本地方案不可用时直接拒绝，不给"用外部模型理解一下问题"的选项。

5. **唯一出口 + 默认拒绝**：所有模型调用必须经过 `src/kgrag/policy/egress.py::call()` 这一个函数；任何其他地方出现 `openai` / `anthropic` / `requests.post` 都视为缺陷，用静态检查拦住（§7.5④）。**安全边界只能有一个出入口，否则它就不是边界。**

**③ 三级可用状态（不要让人遇到"莫名其妙的失败"）**

| 状态 | 条件 | 生活域能做什么 | 错误提示应该说什么 |
|---|---|---|---|
| **完整** | 本地 LLM + 本地嵌入都在 | 全部功能 | — |
| **降级** | 只有本地嵌入（或都没有） | 存储、解析、原文、FTS5 关键词检索；向量检索需本地嵌入 | "本地嵌入未就绪：已保留原文与关键词检索；语义检索与图谱功能暂不可用。运行 `kg local check`" |
| **拒绝** | 请求涉及 L2/L3 且需要外发 | 只返回原文摘录，不生成 | "该请求涉及 `life` 域数据，不允许外发。可用：① 启用本地模型 ② `kg grant --doc <id> --to external --reason …` 逐次授权 ③ 只查看原文" |

> **D5 的明确要求**：**目标状态是"完整"**，不是"降级"。降级/拒绝只是本地模型临时不可用时的**故障行为**，不是可接受的常态。
> 因此 M0 必须完成本地模型基线测试（§10），并在 `kg local check` 里给出"预计单次问答耗时"，让"慢"变成可预期而不是不可用（§7.6②）。

**④ 配置示例（`vault/policy.yaml`，与 vault 一起迁移）**

```yaml
policy_version: 1
default_deny: true                 # 关键：未匹配规则的默认结果 = 不允许外发

domains:
  work:    {sensitivity: internal, route: external,   grant: not_required}
  learn:   {sensitivity: internal, route: external,   grant: not_required}
  life:    {sensitivity: personal, route: local_only, grant: required}
  home:    {sensitivity: personal, route: local_only, grant: required}
  health:  {sensitivity: secret,   route: local_only, grant: required, graph: false}
  finance: {sensitivity: secret,   route: local_only, grant: required, graph: false}

propagation: max_of_sources        # 标签传播取最高等级
context_ceiling: max_of_context    # 上下文按最高等级路由

escalation:                        # 外发授权的要求
  explicit_command: true           # 必须用 kg grant，不接受 "y/N" 顺带确认
  reason_required: true            # 必须写原因
  preview_chars: 200               # 授权前必须显示将要外发的原文片段
  ttl_default: 1h
  ttl_max: 7d
  forbid_global_grant: true        # 禁止 "全部放行" 这类一次性开关

never_external:                    # 黑名单，优先级高于任何授权
  - "health/**"
  - "raw/**/id-card-*"
  - "finance/**/bank-*"

egress_quota:                      # D4（单 vault）新增：限制爆炸半径
  per_call_max_chunks: 40
  per_hour_max_calls: 200
  per_day_max_docs: 30
  on_exceed: deny_and_alert

cross_domain_edge:                 # 单 vault 下允许存在跨域边，但默认不进外部上下文
  materialize: true
  in_external_context: false

default_domain_sensitivity: personal   # 忘了定级时的默认值：保守优先
```

**⑤ 低成本习惯（无论哪个等级都保留）**
- 入库打 `sensitivity` 标签；`run` 表 + `egress` 表记录每次外发的文档范围、供应商、字节数。
- `vault/` 放加密卷（VeraCrypt 跨 OS 最优，BitLocker 必须留恢复密钥，见 §16.6）。
- vault 不要挂到个人云盘做自动同步（冲突副本 + 按需下载占位文件 + 加密卷无法同步）。
- **D4 定案：单 vault**。物理隔离不再可用，所以 §16.6 的四项补偿管控（配额、白名单外发、禁止降级、dry-run）从"建议"变成"必须"。

### 4.4 本体草案 v0.1（先定 10 类实体 + 12 类关系）

不要一上来做 50 个类型。下面这组是"工作知识"通用骨架，可以直接抄，然后按你的领域改：

**实体类型（Entity Types）**

| 类型 | 说明 | 示例 |
|---|---|---|
| `Person` | 人 | 张三、张总 |
| `Organization` | 部门/公司/团队/供应商 | 基础架构部、XX 供应商 |
| `Project` | 项目/专项 | 数据中台二期 |
| `System` | 系统/服务/平台 | 订单中心、K8s 集群 |
| `Component` | 模块/组件/微服务 | 支付网关 |
| `Requirement` | 需求/用户故事 | 支持多币种结算 |
| `Decision` | 决策/结论 | 选用 Kafka 做异步解耦 |
| `Risk` / `Issue` | 风险/问题 | 单点故障风险 |
| `Document` | 制度/规范/文档 | 《接口设计规范 v2》 |
| `Concept` | 术语/技术概念/指标 | QPS、最终一致性 |

**关系类型（Relation Types）**

| 关系 | 头 → 尾 | 示例 |
|---|---|---|
| `OWNS` | Person→Project/System | 张三 OWNS 数据中台二期 |
| `BELONGS_TO` | Person→Organization | 张三 BELONGS_TO 基础架构部 |
| `PART_OF` | Component→System / System→Project | 支付网关 PART_OF 订单中心 |
| `DEPENDS_ON` | System→System | 订单中心 DEPENDS_ON 支付网关 |
| `IMPLEMENTS` | System/Component→Requirement | 结算模块 IMPLEMENTS 多币种结算 |
| `DECIDED_BY` | Decision→Person/Org | 该决策 DECIDED_BY 架构委员会 |
| `AFFECTS` | Decision/Change→System/Project | 该决策 AFFECTS 订单中心 |
| `CAUSES` | Risk/Issue→Risk/Issue | 缓存击穿 CAUSES 数据库雪崩 |
| `MITIGATES` | Decision/Component→Risk | 降级开关 MITIGATES 雪崩风险 |
| `DEFINED_IN` | Concept→Document | 最终一致性 DEFINED_IN《架构规范》 |
| `RELATED_TO` | 任意↔任意 | 兜底弱关系（**有限额，防滥用**） |
| `SUPERSEDES` | Document/Decision→同类 | v2 SUPERSEDES v1（版本演进） |

> **反模式警告**：`RELATED_TO` 是熵增之源。规定它的占比不得超过全部边的 15%，且必须带描述；否则图谱会退化成"什么都有关"的稠密噪声图。

写成本体文件 `config/ontology.yaml`，代码与 prompt 都从它读，改本体 = 改一个 YAML。

```yaml
version: "0.1.0"
entity_types:
  Person:      {aliases: [人, 负责人], description: "自然人，含内部员工与外部联系人"}
  Project:     {description: "有明确目标与周期的工作集合"}
  # ...
relation_types:
  OWNS:
    head: [Person]
    tail: [Project, System, Component]
    description: "负责/拥有"
    examples: ["张三负责订单中心"]
  DEPENDS_ON:
    head: [System, Component]
    tail: [System, Component]
    description: "运行时或逻辑上依赖"
extraction:
  max_entities_per_chunk: 25
  min_quote_chars: 4
  fallback_relation: RELATED_TO
  fallback_ratio_limit: 0.15
```

### 4.5 Golden Set（第 1 周必须产出）

- **规模**：40–60 题，宁可少也要真。
- **来源**：从你过去半年真实问过同事/自己搜过的问题里抄。
- **四类配比**：事实型 40%、关系型 25%、多跳型 20%、综述型 15%。
- **每题字段**：`question`, `type`, `expected_answer_points[]`, `gold_chunk_ids[]`, `gold_entity_ids[]`, `notes`。
- **做法**：先做题，不要先看检索结果；做完再人工标 gold_chunk（这一步 2 小时，价值极高）。

```jsonl
{"id":"q001","type":"relation","question":"订单中心依赖哪些外部系统？","expected_answer_points":["支付网关","风控服务"],"gold_chunk_ids":["..."],"gold_entity_ids":["sys:order-center"]}
{"id":"q002","type":"multi_hop","question":"负责订单中心的人所在部门还负责哪些系统？","expected_answer_points":["基础架构部","消息队列平台"],"gold_chunk_ids":["..."]}
```

### 4.6 目录规范（D3 修订：**代码与数据彻底分离**）

这是 v0.3 最重要的结构调整之一：**代码仓库可丢弃、可重写、可换语言；vault 必须能活十年。**

**① 代码仓库（`kgrag`，可随时丢弃重写）**

```
kgrag/                          # git 仓库，只放代码与配置
├── pyproject.toml              # uv 管理，uv tool install -e . 后全局有 kg 命令
├── config/
│   ├── ontology.yaml           # 本体（多域，版本化）
│   ├── prompts/extract_v1.yaml
│   ├── models.yaml             # 模型路由：public→API, personal→本地
│   └── settings.yaml           # chunk 大小、并发、阈值、成本上限
├── src/kgrag/
│   ├── vault/     (open, verify, pack, migrate, export)   ← 最核心
│   ├── ingest/    (scan, parse, chunk)
│   ├── extract/   (router, extractor, validator)
│   ├── resolve/   (normalize, dedupe, align)
│   ├── graph/     (jsonl_store, materialize_neo4j, community)
│   ├── retrieve/  (vector, bm25, graph_expand, fuse, rerank)
│   ├── serve/     (cli, mcp_server)
│   └── evaluate/  (golden_runner, metrics)
├── evals/golden.jsonl
└── docs/                       # 本设计文档、运维手册
```

**② Vault（`~` 可放在任意位置，唯一需要备份的东西）**

```
<vault>/                        # 默认 ~/KG，可放加密卷/移动硬盘
├── vault.toml                  # 本库配置：schema 版本、域清单、默认路由
├── catalog.db                  # SQLite：文档台账/分块/审核/run/评估
├── manifest.jsonl              # 每个文件的 sha256 + 大小 + 入库时间 + 来源
├── raw/<ab>/<sha256>.<ext>     # 原始文件，内容寻址（ab = 哈希前两位分桶）
├── notes/                      # 你的笔记，Markdown + YAML front matter
│   ├── work/2026/…
│   └── life/…
├── docs/                       # 解析后的 Markdown（可重建，但保留以便 grep）
├── entities/<type>/<id>.md     # 实体档案卡（人可读、可手改、Obsidian 能搜）
├── graph/
│   ├── entities.jsonl          # 实体真相（一行一条）
│   ├── edges.jsonl             # 关系真相（一行一条，含证据引用）
│   ├── communities.jsonl       # 社区摘要
│   └── alias_map.json          # 别名 → canonical（长期资产，人可手维护）
├── attachments/                # 图片等附件（内容寻址）
├── self/                       # ★ D6：数字分身的语料层（见 §17.3）★
│   ├── decisions/YYYY/MM/*.md  # 决策日志（每天 3 分钟，最重要、无法回溯补做）
│   ├── cases/*.jsonl           # 情境-反应配对（situation → 我的真实反应）
│   ├── principles/*.md         # 价值观与原则自述（最高杠杆：500 字常胜 50 万字）
│   ├── style.md                # 风格档案（常驻 system prompt，可手改可反驳）
│   ├── samples/                # 精选真实片段（500–2000 条，带来源与权重）
│   └── snapshots/              # `kg self snapshot`：冻结的人格版本（配合 git tag）
├── .kgmeta/
│   ├── migrations/             # 每次 schema 升级一个脚本，可回滚
│   └── exports/                # kg export 的产物
└── index/                      # ★ 可整目录删除 ★
    ├── vector/  graph/  bm25/
```

**三条硬规则**

1. **vault 里不存绝对路径**：`catalog.db` 与 `manifest.jsonl` 中所有路径都是 vault 内的相对路径（`notes/work/2026/xxx.md`），换机器换盘符不受影响。
2. **`index/` 可以随时 `rm -rf`**：删掉后 `kg rebuild` 从 vault 重建，功能完全恢复（只是慢）。
3. **`kg` 从任意目录可用**：通过 `KG_HOME` 环境变量或 `vault.toml` 定位 vault，不依赖当前工作目录，也不依赖代码仓库位置。

### 4.7 配置示例 `config/models.yaml`

```yaml
# 抽取/嵌入/生成分工，成本与质量的最优组合
extraction:
  provider: deepseek
  model: deepseek-chat          # 便宜、中文稳、支持 JSON 输出
  temperature: 0.0
  max_concurrency: 8
  max_cost_usd_per_run: 5.0     # 熔断阀，防手抖把一个月额度跑光
embedding:
  provider: local
  model: bge-m3
  dim: 1024
  device: cpu                   # 有 GPU 就 cuda
  batch_size: 16
rerank:
  provider: local
  model: bge-reranker-v2-m3
  top_n: 8
generation:
  provider: deepseek
  model: deepseek-chat          # 或更强的模型
  temperature: 0.2
  max_context_tokens: 12000
local_fallback:                 # confidential 文档走这条
  extraction: {provider: ollama, model: qwen3:14b}
```

---

## 5. 数据库选型详解

### 5.1 图数据库对比

| 维度 | Kùzu（后备） | **Neo4j Community 5.x（✅D2 已定）** | Apache AGE (PG) | NebulaGraph |
|---|---|---|---|---|
| 部署 | 嵌入式单文件，零运维 | 需 JVM 服务（Docker） | 装在 PG 里 | 集群，重 |
| 查询语言 | Cypher | Cypher（最完整） | Cypher-on-SQL | nGQL |
| 个人规模性能 | 足够（<100 万节点） | 足够 | 中 | 过剩 |
| 向量/全文索引 | 内置扩展，有 | 内置，成熟 | pgvector 互补 | 有 |
| 可视化 | 官方 CLI/Explorer 弱 | **Bloom/Neo4j Browser 最佳** | 无 | Studio 好 |
| 生态/教程 | 少（新） | **最多** | 中 | 中 |
| 中文资料 | 少 | 多 | 少 | 少 |
| 迁移成本 | Cypher 兼容，可迁 Neo4j | — | 语法有坑 | 高 |

#### 结论（D2′，v0.3 修订）：Neo4j 保留，但降级为"可重建的物化层"

**v0.2 曾把 Neo4j 定为主存储，v0.3 撤回了这个决定。** 原因是 D3 的硬要求与它冲突：

| Neo4j 作主存的问题 | 后果 |
|---|---|
| 数据在 Docker volume 里（二进制块设备） | 不能 `git diff`、不能 `grep`、损坏后无文本可救 |
| 迁移要 `dump` → 新机器装 Docker → `load` | 违反"很方便迁移"；Windows→macOS 的 volume 路径与 binfmt 还有额外坑 |
| 新电脑上不装 Docker 就读不到任何数据 | 违反"无服务可读法则" |
| 版本升级要跑 migration，大版本不可回退 | 十年尺度上是负债 |
| 图数据库无法表达"这张账单表的结构" | 生活数据里的表格类事实无处安放（SQLite 才是它的家） |

**所以分工是：**

| 层 | 用什么 | 角色 |
|---|---|---|
| 真相 | `vault/graph/*.jsonl` + `catalog.db` | 唯一权威，纯文本、可 diff、可手改、可 grep |
| 物化 | **Neo4j（可选）** / 内存图（networkx） | 查询加速与可视化，`kg rebuild --graph` 一键重建 |
| 呈现 | Neo4j Browser、`kg query`、MCP | 前者调试图谱最爽，后者是十年后还在的那个 |

这样你**依然得到 Neo4j 的全部好处**（Cypher 查询、可视化探索、图算法生态），却不再被它绑架。个人规模（<50 万边）下内存图 + networkx 也能撑住日常查询，所以**不装 Docker 的机器一样能用**，只是慢一点、少了可视化。

> **取舍判断**：如果你经常做的事是"在图上肉眼探索关系"，Neo4j 值得每天开着；如果 90% 时间是"问问题、看答案"，Neo4j 可以不装——这也是我建议把它做成可选项的原因。

### 5.2 向量库对比

| 维度 | **LanceDB**（推荐） | Qdrant | pgvector | FAISS |
|---|---|---|---|---|
| 部署 | 嵌入式 | Docker/服务 | 随 PG | 库 |
| 混合检索 | 向量 + 全文（Tantivy） | 向量 + payload 过滤 | 向量 + SQL where | 纯向量 |
| 元数据过滤 | 强 | 强 | 最强（SQL） | 弱 |
| 增量删除/更新 | 支持 | 支持 | 支持 | 麻烦 |
| 适合 | **个人单机首选** | 需要 API 服务 | 已用 PG | 实验 |

> 一个常见误区：以为"有了图谱就不需要向量库"。**恰恰相反**——GraphRAG 的检索入口几乎都是向量/全文先找到实体和 chunk，再沿图扩展。向量库是图的入口，不是替代品。
>
> **D2 之后的补充**：Neo4j 5 自带向量索引，个人规模（<10 万向量）完全够用。**建议 M1 阶段先用 Neo4j 内置向量索引跑通，别一开始就堆三个存储组件**；等融合检索写得别扭了，再引入 LanceDB（见 §5.5③）。

### 5.3 元数据库（SQLite / Postgres）：全系统最被低估的部分

它存的是**索引台账 + 审核队列 + run 日志 + 评估结果**。

```sql
-- 文档与版本
CREATE TABLE doc (
  doc_id      TEXT PRIMARY KEY,
  sha256      TEXT NOT NULL UNIQUE,
  uri         TEXT NOT NULL,
  title       TEXT,
  source_type TEXT,            -- pdf/docx/md/html
  sensitivity TEXT DEFAULT 'internal',
  lang        TEXT DEFAULT 'zh',
  pages       INTEGER,
  status      TEXT,            -- registered/parsed/chunked/extracted/failed
  created_at  TEXT
);

-- 运行台账（铁律一的核心）
CREATE TABLE run (
  run_id      TEXT PRIMARY KEY,
  stage       TEXT,            -- parse/chunk/extract/embed/community
  model       TEXT,
  prompt_ver  TEXT,
  ontology_ver TEXT,
  params_json TEXT,
  doc_scope   TEXT,            -- 本 run 覆盖的文档
  started_at  TEXT, ended_at TEXT,
  tokens_in   INTEGER, tokens_out INTEGER, cost_usd REAL,
  status      TEXT
);

-- 分块（带 char span，一切溯源的锚）
CREATE TABLE chunk (
  chunk_id   TEXT PRIMARY KEY,
  doc_id     TEXT NOT NULL,
  seq        INTEGER,
  section_path TEXT,           -- "3.2 接口设计 > 幂等性"
  text       TEXT NOT NULL,
  char_start INTEGER, char_end INTEGER,
  token_count INTEGER,
  run_id     TEXT
);

-- 抽取原样（保留 LLM 原始输出，便于事后重放与比对）
CREATE TABLE extraction (
  ext_id     TEXT PRIMARY KEY,
  chunk_id   TEXT NOT NULL,
  run_id     TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  ok         INTEGER,          -- 是否通过校验
  reject_reason TEXT
);

-- 实体 / 提及 / 边 / 证据（图库之外的关系真相，用于审核与重建）
CREATE TABLE entity (
  entity_id  TEXT PRIMARY KEY, -- 形如 person:zhang-san
  type       TEXT NOT NULL,
  name       TEXT NOT NULL,
  aliases_json TEXT,
  description TEXT,
  merged_into TEXT,            -- 对齐时被归并的指向
  confidence REAL,
  created_at TEXT
);

CREATE TABLE mention (
  mention_id TEXT PRIMARY KEY,
  chunk_id   TEXT NOT NULL,
  entity_id  TEXT NOT NULL,
  surface    TEXT,             -- 原文中的写法
  char_start INTEGER, char_end INTEGER
);

CREATE TABLE edge (
  edge_id    TEXT PRIMARY KEY,
  src_id     TEXT, dst_id TEXT, type TEXT,
  description TEXT,
  weight     REAL,             -- 支持该边的证据数（引用计数）
  confidence REAL
);

CREATE TABLE edge_evidence (
  edge_id TEXT, chunk_id TEXT,
  char_start INTEGER, char_end INTEGER, quote TEXT,
  PRIMARY KEY (edge_id, chunk_id)
);

-- 审核队列
CREATE TABLE review (
  item_id    TEXT PRIMARY KEY, -- 指向 extraction/entity/edge
  kind       TEXT,             -- entity_merge/edge_low_conf/schema_miss
  payload_json TEXT,
  status     TEXT,             -- pending/approved/rejected/edited
  reviewer   TEXT, reviewed_at TEXT
);
```

> **为什么图库之外还要存一份关系真相？** 因为图库是"物化的查询结构"，而 SQLite 是"可审计的原始账本"。出问题时你可以用 SQLite 全量重建图库；反过来不行。这 5 分钟的设计换来的是长期可维护性。

**SQLite 的九个可移植性要点（D3 落地必做）**

| # | 规则 | 为什么 |
|---|---|---|
| 1 | **永远用 SQLite，不上 Postgres** | 单文件、无服务、跨 OS、十年后还在。单人使用没有多写的需求 |
| 2 | **schema 版本用 `PRAGMA user_version`** + `.kgmeta/migrations/` 脚本 | 十年里 schema 必然改，没有版本号就无从迁移 |
| 3 | **备份用 `VACUUM INTO 'backup.db'`**，不要直接拷贝 `.db` 文件 | WAL 模式下还有 `-wal`/`-shm` 文件，直接拷会拿到不一致快照 |
| 4 | **时间一律存 UTC ISO-8601 文本**（`2026-03-01T08:30:00Z`） | 可读、可排序、无时区歧义；别存本地时间、别存 epoch 整数 |
| 5 | **主键用可读语义 ID**（`person:zhang-san`、`doc:2026-03-01-a1b2c3`） | UUID 十年后没人认得；可读 ID 让 `grep` 和手工修库成为可能 |
| 6 | **不把原始文件塞进 BLOB** | 文件放 `vault/raw/`（内容寻址），库里只存 hash 与元数据。库才不会膨胀到不可备份 |
| 7 | **中文全文用 SQLite FTS5 + jieba 预处理文本** | 不依赖 Neo4j 的 Lucene 分词，且"拔网无服务"也能搜中文 |
| 8 | **每张表都带 `domain` 与 `sensitivity` 两列** | 多域隔离与模型路由的基础（§6.3、§4.3） |
| 9 | **所有路径存 vault 内的相对路径** | 换盘符、换系统、换 vault 目录位置都不受影响 |

### 5.4 图谱数据模型（Cypher，**物化层**）

> **D2′ 提示**：下面这套结构是 `index/graph/` 里的**物化视图**，由 `vault/graph/*.jsonl` 灌入生成。真相（实体、边、证据）始终在 JSONL 与 `catalog.db` 里，所以这些约束/索引随时可以重建，不需要备份。

```cypher
// 约束与索引（Neo4j 5 语法）
CREATE CONSTRAINT entity_id IF NOT EXISTS FOR (e:Entity) REQUIRE e.id IS UNIQUE;
CREATE INDEX entity_type IF NOT EXISTS FOR (e:Entity) ON (e.type);
CREATE INDEX entity_name IF NOT EXISTS FOR (e:Entity) ON (e.name);
// 全文索引：检索实体/分块文本的入口（BM25 那一路）
CREATE FULLTEXT INDEX entity_ft IF NOT EXISTS FOR (e:Entity) ON EACH [e.name, e.description, e.alias_text];
CREATE FULLTEXT INDEX chunk_ft  IF NOT EXISTS FOR (c:Chunk)  ON EACH [c.text];

// 图结构
// (:Doc)-[:HAS_CHUNK]->(:Chunk)-[:MENTIONS]->(:Entity)
// (:Entity)-[:REL {type, description, weight, confidence}]->(:Entity)
// (:Entity)-[:IN_COMMUNITY {level}]->(:Community)
```

> 注：`alias_text` 是把 `aliases` 数组拼成一个字符串单独存的字段——Neo4j 全文索引对数组属性的支持有限，拼一个冗余字段最省事。

关键点：
- **关系用统一标签 `REL` + `type` 属性**（而不是每种关系建一种边标签）。好处：一次查询能拿全邻域、便于通用算法；代价：按类型过滤要用属性。对个人知识库，统一标签更实用。
- **边必须带 `description`**：GraphRAG 类检索会把"边的自然语言描述"向量化，`description` 写得好不好直接决定多跳召回。生成时要求"用一句话、自包含、不用代词"。

### 5.5 Neo4j 落地要点（D2′ 可选清单）

**① 起服务（docker compose，固定小版本 + 命名 volume）**

```yaml
# docker-compose.yml
services:
  neo4j:
    image: neo4j:5.26-community        # 固定小版本，别用 latest
    container_name: kg-neo4j
    ports: ["7474:7474", "7687:7687"]
    environment:
      NEO4J_AUTH: neo4j/${NEO4J_PASSWORD}
      NEO4J_server_memory_heap_max__size: 4G
      NEO4J_server_memory_pagecache_size: 2G
      NEO4J_dbms_security_procedures_unrestricted: apoc.*
    volumes:
      - neo4j_data:/data
      - neo4j_logs:/logs
      - ./data/import:/var/lib/neo4j/import
volumes:
  neo4j_data: {}
  neo4j_logs: {}
```

> 密码放 `.env`（已在 `.gitignore` 里），别硬编码进 compose。

**② 社区版的三条硬约束（提前知道，少踩坑）**

| 约束 | 影响 | 对策 |
|---|---|---|
| **单用户库** | 只能有一个 user database（默认 `neo4j`），**不能靠多库做隔离** | 隔离只能用标签 + 属性（`sensitivity`），这也是 §4.3 保留标签的原因；真的需要多库时选 Neo4j Enterprise 或用第二个容器 |
| **无在线备份** | `neo4j-admin database dump` 需停库 | 个人规模每周 dump 一次、存到另一块盘即可；dump 前 `docker compose stop` |
| **GDS 图算法库需授权且体积大** | 商用受限，安装成本高 | **社区检测直接用 `networkx`（Louvain/Leiden）算完把结果写回 Neo4j**，几百行代码，绕开授权 |

**③ 向量放哪里？（都可重建，别纠结）**

向量是**缓存**，放哪儿都行，只要能一键重建：

| 位置 | 优点 | 缺点 |
|---|---|---|
| `index/vector/*.sqlite`（推荐起步） | 零服务、离线可读、跟着 vault 一起走 | 千万级向量后需要自己写 ANN（个人规模到不了） |
| Neo4j 5 内置向量索引 | 与图查询同一事务，融合检索写起来顺 | 依赖 Docker |
| LanceDB / Qdrant | 大规模与过滤更灵活 | 多一个组件，迁移多一步 |

Neo4j 的写法（若你选了它）：

```cypher
CREATE VECTOR INDEX chunk_vec IF NOT EXISTS
FOR (c:Chunk) ON (c.embedding)
OPTIONS { indexConfig: { `vector.dimensions`: 1024, `vector.similarity_function`: 'cosine' } };
```

→ **建议**：M1 用 `index/vector/*.sqlite` 跑通，别装 Docker；等真的需要图查询与向量一起用时，再让 Neo4j 接管。**不要一开始就上三个存储。**

**④ 批量写入用参数化 MERGE（幂等 + 快 10 倍以上）**

```cypher
// 实体：业务主键是 id（= 类型 + 规范化名），MERGE 天然幂等
UNWIND $entities AS row
MERGE (e:Entity {id: row.id})
ON CREATE SET e.name = row.name, e.type = row.type, e.description = row.description,
              e.alias_text = row.alias_text, e.confidence = row.confidence,
              e.created_at = datetime()
ON MATCH  SET e.alias_text = row.alias_text;

// 关系：以 (src, type) 为 MERGE 模式，weight 就是"引用计数"
UNWIND $edges AS row
MATCH (s:Entity {id: row.src}), (t:Entity {id: row.dst})
MERGE (s)-[r:REL {type: row.type}]->(t)
ON CREATE SET r.description = row.description, r.confidence = row.confidence, r.weight = 0
SET r.weight = r.weight + 1;
```

**⑤ 删除文档时的级联（不留悬空边）**

```cypher
// 1) 找出该文档贡献的证据，把对应边的 weight 减 1
MATCH (d:Doc {id: $doc_id})-[:HAS_CHUNK]->(c:Chunk)-[]->(:Entity)
// 2) weight 归零的边删除
MATCH ()-[r:REL]->() WHERE r.weight <= 0 DELETE r
// 3) 删 chunk / doc
MATCH (d:Doc {id: $doc_id}) DETACH DELETE d
```

> 真实实现里第 1 步要用 `edge_evidence` 表算出"每条边被本文档支持了几次"，不要在图里猜——**真相在 SQLite，图只是物化视图**。

**⑦ 中文全文索引的坑（必看）**

Neo4j 的 `FULLTEXT` 索引用 Lucene 的**标准分词器**，对中文基本是按字/按空白切，`"支付网关"` 很可能检索不到 `支付网关` 之外的写法，BM25 那一路会退化成鸡肋。三种对策，按成本排序：

1. **入库时额外存一份分词文本**（推荐）：`jieba` 对 `chunk.text` 分词，用空格连接存在 `chunk.text_seg` 上，全文索引建在 `text_seg` 上；查询时同样分词后再查。约 15 行代码，中文 BM25 立刻可用。
2. **引入 IK 分词器**（`neo4j-analyzer` 或自定义 analyzer）：效果好，但社区版配置折腾，先别碰。
3. **放弃中文 BM25**：只靠向量 + 图检索，BM25 仅用于英文术语、编号、代码符号（`RFC-7231`、`ERR_1042`）兜底。

→ **建议先做第 1 种**。这条不做的话，你会发现"专有名词查不到"，然后误判成向量模型不行。

**⑧ 一个小习惯**：所有 Cypher 都放在 `src/kgrag/graph/queries/*.cypher` 里，代码只做参数注入。这样你可以在 Neo4j Browser 里直接粘贴调试，省掉大量猜错的时间。

---

## 6. 阶段二·三：数据处理与存储（建图核心）

### 6.1 流水线八步（每步独立、幂等、可重跑）

| 步骤 | 输入→输出 | 关键实现 | 常见坑 |
|---|---|---|---|
| ① 登记 | 文件 → `doc` 行 | 计算 sha256，已存在则跳过 | 同一文件改了名，靠 hash 才认得出来 |
| ② 解析 | 文件 → Markdown | Docling；扫描件走 OCR；表格转 Markdown 表 | PDF 双栏/页眉页脚会污染文本，需清理 |
| ③ 清洗 | 原始 MD → 规范 MD | 去页眉页脚、去 HTML 残留、合并断行、统一全半角 | 过度清洗会吃掉原文，影响 quote 校验 |
| ④ 分块 | MD → `chunk[]` | 按标题树切，超长再按段落切；带 `char_start/end` | **偏移量必须相对解析后的文本**，否则 quote 永远对不上 |
| ⑤ 抽取 | chunk → JSON | LLM + 本体 schema + few-shot；要求 quote | 一次塞太多 chunk 会串味；chunk 太大抽不全 |
| ⑥ 校验 | JSON → 合格记录 | schema 校验 + quote 存在性校验 + 类型白名单 | 这是防幻觉的主战场，别省 |
| ⑦ 对齐 | 候选实体 → canonical | 归一化 → 向量近邻 → LLM 判定 → 人工确认 | 最难的一步，见 6.4 |
| ⑧ 入库 | 合格记录 → 图库+向量库+SQLite | 事务写、幂等 MERGE、更新 weight | 边去重（同 src/dst/type 合并证据） |

### 6.2 分块策略（质量的地基）

**原则：结构优先，长度兜底，永不断语义单元。**

```
目标：400–800 中文字/块（约 300–600 token），overlap 80–120 字
规则：
1. 先按 Markdown 标题层级切（H1/H2/H3），章节路径存 section_path
2. 单节 < 300 字 → 与相邻同级节合并
3. 单节 > 1000 字 → 按段落切，段落优先，句子次之
4. 表格：整表一块，超 50 行再按行组切并复制表头
5. 列表/代码块/FAQ 问答对：不跨块切开
6. 每个 chunk 头部注入上下文前缀：「文档：X ｜ 章节：Y」，提高检索与抽取准确率
```

> **为什么不用纯语义分块？** 语义分块（embedding 相似度断点）偶发效果好，但不可复现、不可解释、调试困难。个人系统优先"可解释的实现"。可以留作二期 A/B。

### 6.3 多域本体、时间维度与生命周期（D3 新增）

**① 为什么必须有"域"**

范围从"工作"扩到"全部个人数据"后，单一本体必然崩坏：`Person` 既是"张三（同事）"也是"我妈"；`Document` 既是"接口规范"也是"体检报告"。更关键的是**检索必须能限定域**——问工作时不该把家庭事务召回进来（既不准，也泄露）。

| domain | 内容 | 敏感度默认 |
|---|---|---|
| `work` | 项目、需求、系统、会议、规范 | L1 |
| `life` | 家庭、住址、社交、生活杂事 | L2 |
| `health` | 体检、病历、用药、运动 | L3 |
| `finance` | 收支、账单、保单、投资 | L3 |
| `learn` | 课程、读书、技能、笔记 | L0/L1 |
| `home` | 家装、家电、维修、租约 | L2 |

**② 本体的组织方式**：拆成"公共 + 各域"多个文件

```
config/ontology/
├── common.yaml   # 跨域共用：Person, Organization, Place, Document, Event, Money, Metric, Self
├── self.yaml     # D6 分身专用：Situation, Choice, Principle, Utterance, Habit, Value
├── work.yaml     # Project, System, Component, Requirement, Decision, Risk, Concept
├── life.yaml     # Family, Pet, Habit, Trip, Contact, Address, Lease
├── health.yaml   # Symptom, Diagnosis, Medication, Checkup, Doctor, Hospital
├── finance.yaml  # Account, Policy, Loan, Subscription, Bill, Payee
└── learn.yaml    # Course, Book, Skill, Certificate
```

**D6 新增的"人格关系"（与普通知识关系并列，但检索目的完全不同）**

| 关系 | 头 → 尾 | 用途 |
|---|---|---|
| `MY_RESPONSE_TO` | `Self` → `Situation` → `Utterance` | 反应层：我在这种情境下通常怎么说 |
| `MY_PREFERENCE` | `Self` → `Concept`/`Activity` | 我喜欢/讨厌什么（`polarity: +/-`） |
| `MY_PRINCIPLE` | `Self` → `Principle` | 我的判断原则（带 `priority` 排序） |
| `MY_CHOICE` | `Self` → `Situation` → `Choice` | 我在某情境下选了什么（带 `reason`） |
| `I_VALUE` | `Self` → `Value` | 价值观及其排序 |

> 这五条关系让"分身"不必微调也能"像你"：**检索时同时取事实（普通关系）+ 判断（MY_PRINCIPLE/MY_CHOICE）+ 反应（MY_RESPONSE_TO）**，三路证据一起进 prompt。详见 §17.4。

规则：
- 每个域 **6–12 个实体类型、8–15 个关系类型**，多了就失控；
- 跨域实体（人 / 组织 / 地点 / 文档 / 事件）**只在 `common.yaml` 定义一次**，各域复用——否则"张三"会在工作和生活里变成两个节点；
- **域的边界就是检索的边界**：`kg ask --domain work "…"` 默认不越域。

**③ 时间维度（长期陪伴的核心机制，但别过度设计）**

十年尺度上知识会过期、会变化。三条轻量机制足够，**不要**做完整的双时态（bitemporal）建模——那是数据库教科书里对企业的方案，个人库用不上：

| 字段 | 位置 | 作用 |
|---|---|---|
| `observed_at` | 每条实体/边 | 这条信息来自哪一时点的资料（取**文档日期**，不是入库日期） |
| `valid_to` | 可选 | 已知失效时间（"租约到 2027-06"） |
| `supersedes` | 一种关系类型 | 新事实替代旧事实（v2 规范 SUPERSEDES v1；新住址 SUPERSEDES 旧住址） |

**查询纪律（没这条，知识库会自相矛盾）**：回答"当前状态"这类问题时，**默认只取未被 `supersedes` 且 `valid_to` 未过期的事实**；问历史时才放开。否则你会同时被告知"我在 A 公司"和"我在 B 公司"。

**④ 生命周期分层（十年数据必然有冷热）**

| 层 | 判据 | 处理 |
|---|---|---|
| 热 | 近 2 年被检索过 / 属于活跃项目 | 全量索引（向量 + 图 + BM25） |
| 温 | 近 5 年 | 进图，不进向量索引（省钱） |
| 冷 | > 5 年且长期未命中 | **只留 catalog + 原文**，不进任何索引；`kg thaw <doc>` 可恢复 |
| 弃 | 明确无价值 / 有 TTL | 移入 `vault/.trash/`，保留 90 天再物理删除 |

> 冷热分层是为了让"十年数据量"落到可维护的规模：你不需要每次检索都扫描 2016 年的文件。这也是**唯一**值得为长期做的额外工程。

**⑤ 文件命名与编码规范（跨 OS 安全，直接决定迁移会不会出乱子）**

```
notes/work/2026/2026-03-01-数据中台周会-a1b2c3.md
entities/person/zhang-san.md
raw/ab/abcdef0123456789....pdf
```

- **一律 NFC 规范化**：macOS 文件系统存 NFD，同一个中文名在 Windows 与 macOS 间往返会变字节序列 → 出现"看起来一样但 `git` 认为是两个文件"的诡异问题。入库与导出时都过一遍 `unicodedata.normalize('NFC', name)`。
- **只用中文 + 小写字母 + 数字 + `-` `_`**；禁用 `\ / : * ? " < > |`、空格、尾随点、Windows 保留名（`CON` `PRN` `AUX` `NUL` `COM1`…）。
- 文件名**不承载主键**：`doc_id` 在 front matter 和 `catalog.db` 里，改名不丢数据。
- 单个文件名 ≤ 100 字符，目录层级 ≤ 5 层（避免 Windows 260 字符路径限制）。
- 换行统一 **LF**（`.gitattributes` 里 `* text=auto eol=lf`），否则 diff 会被 CRLF 淹没。

**⑥ 笔记的 front matter 规范（人可读，同时是机器元数据）**

```yaml
---
id: doc:2026-03-01-a1b2c3
domain: work                 # work | life | health | finance | learn | home
sensitivity: internal        # public | internal | personal | secret
title: 数据中台周会
source: raw/ab/abcdef0123.pdf   # 相对 vault 的路径；手写笔记则省略
created: 2026-03-01
tags: [项目/数据中台, 决策]
supersedes: []               # 可选：被本篇替代的 doc_id
---
```

这套 front matter 的好处：Obsidian / VS Code / Logseq 都能直接读；你自己手写笔记时也能写；`kg` 读不出来时还能靠 `grep` 找。

### 6.4 抽取：Prompt 与 Schema（最重要的 30 行）

**结构化输出 schema（Pydantic）**

```python
class EntityOut(BaseModel):
    name: str
    type: Literal["Person","Organization","Project","System","Component",
                  "Requirement","Decision","Risk","Document","Concept"]
    description: str          # 1-2 句，自包含，不含代词
    aliases: list[str] = []
    quote: str                # 必须逐字来自原文

class RelationOut(BaseModel):
    src: str                  # 实体 name
    dst: str
    type: Literal["OWNS","BELONGS_TO","PART_OF","DEPENDS_ON","IMPLEMENTS",
                  "DECIDED_BY","AFFECTS","CAUSES","MITIGATES","DEFINED_IN",
                  "SUPERSEDES","RELATED_TO"]
    description: str          # 一句话说明这条关系，必须自包含
    quote: str                # 支持该关系的原文片段（逐字）

class ExtractionOut(BaseModel):
    entities: list[EntityOut]
    relations: list[RelationOut]
```

**抽取 prompt 骨架（`prompts/extract_v1.yaml`）**

```yaml
system: |
  你是知识抽取器，从给定的中文技术/工作文档片段中抽取实体与关系。
  严格遵守：
  1) 只抽取文本明确支持的内容；不确定就不抽。宁可漏，不可编。
  2) 每条记录必须附 quote：从原文逐字复制的片段，长度 4–80 字，不得改写、
     不得拼接、不得使用标点外的修饰。
  3) description 必须自包含（读它的人看不到原文也能懂），不得出现"他/它/该功能"等代词。
  4) 实体 name 使用文中最完整的正式名称；简称与别名放进 aliases。
  5) 不要把"本文档""上述内容""作者"等元概念抽成实体。
  6) 关系必须两端实体都在 entities 里出现。
  7) RELATED_TO 仅在没有更精确关系时使用，且全篇占比不超过 15%。
  8) 输出严格 JSON，符合给定 schema，不要输出解释或 markdown 代码围栏。

user: |
  【可用实体类型】(只允许这些) {entity_types}
  【可用关系类型】(含头尾类型约束) {relation_types}
  【文档上下文】{doc_title} ／ {section_path}
  【示例】
  {{few_shot_examples}}
  【待抽取片段】
  {chunk_text}
```

**few-shot 为什么必须有**：3 个例子（正例 2 + 反例 1，反例演示"不要抽这条，因为原文没写清"）能把 relation 精度拉高 10 个点以上，比换更贵的模型划算。

**校验器（防幻觉的硬闸门）**

```python
def validate(ext: ExtractionOut, chunk_text: str, ontology) -> tuple[bool, list[str]]:
    errs = []
    for e in ext.entities:
        if e.type not in ontology.entity_types:      errs.append(f"bad type {e.type}")
        if not quote_exists(e.quote, chunk_text):    errs.append(f"quote not found: {e.quote[:20]}")
        if len(e.quote) < 4:                         errs.append("quote too short")
    names = {e.name for e in ext.entities}
    for r in ext.relations:
        if r.src not in names or r.dst not in names: errs.append("dangling relation")
        if not quote_exists(r.quote, chunk_text):    errs.append("relation quote not found")
        if r.type == "RELATED_TO":                   related += 1
    if related / max(len(ext.relations), 1) > 0.15:  errs.append("RELATED_TO overused")
    return (not errs), errs
```

`quote_exists` 用**归一化后**的包含匹配（去空白、统一全半角、去标点差异），不要用精确子串，否则会被全角空格坑死。**校验不通过的记录丢弃并计入 reject 统计**——reject 率本身就是抽取质量的监控指标（健康值 5–15%；>30% 说明 prompt 或模型有问题）。

### 6.5 实体对齐（整件事最难的一步）

同一实体在 100 份文档里可能有 6 种写法：

```
张总 / 张三 / 张三（架构师） / zhangsan / @张三 / 张三同学
订单中心 / 订单服务 / OrderCenter / OC平台     ← 可能是同一个，也可能不是！
```

**四层流水线（成本从低到高，逐层收敛）**

| 层 | 手段 | 阈值/规则 | 命中动作 |
|---|---|---|---|
| L1 归一化 | 去空格标点、全半角统一、大小写、去职位后缀 | 字符串完全相等 | 直接合并（无成本） |
| L2 别名表 | 人工维护的 `alias → canonical` 映射（**这是长期资产**） | 精确匹配 | 直接合并 |
| L3 向量近邻 | 实体 name+description 向量，取 top-5 候选 | cos ≥ 0.92 且同 type | 进入 L4 |
| L4 LLM 二元判定 | 给两实体的名称/描述/上下文句，问"是否同一实体" | 判定为是 → 合并；否 → 记为 known-distinct（防下次再问） | 高置信自动，低置信进审核 |

**必须守住的三条规则：**
1. **只在同 type 内合并**（`Person` 不合并到 `System`）。
2. **合并是可逆的**：`entity.merged_into` 记录归并链，别物理删除。
3. **`known-distinct` 表很关键**：把"确认过不是同一实体"的负例存下来，避免每次重跑都花 LLM 钱判断同一对。

**判定的坑**：`订单中心` vs `订单服务`——名字像但可能是两个系统。所以判定时**必须给上下文句子**，并且要求 LLM 输出理由；只有理由里明确指出"同一系统的不同叫法/简称/同一实体"才自动合并。**任何跨文档、涉及核心系统实体的合并，第一版一律走人工确认。**

### 6.6 入库：幂等与去重

```python
# 边的 upsert = 以 (src, dst, type) 为业务主键做引用计数
def upsert_edge(tx, src, dst, rtype, desc, evidence):
    eid = f"{src}|{rtype}|{dst}"
    tx.execute("""
      INSERT INTO edge(edge_id,src_id,dst_id,type,description,weight) VALUES(?,?,?,?,?,1)
      ON CONFLICT(edge_id) DO UPDATE SET
        weight = weight + (CASE WHEN NOT EXISTS(
            SELECT 1 FROM edge_evidence WHERE edge_id=? AND chunk_id=? AND quote=?
        ) THEN 1 ELSE 0 END)
    """, (eid, src, dst, rtype, desc, eid, evidence.chunk_id, evidence.quote))
```

**为什么用引用计数**：一份文档被删/被改时，它贡献的边不能无脑删——别的文档可能也支持这条边。`weight` 减到 0 才是"真正失效"。

### 6.7 社区摘要（二期，可选但重要）

- 用图算法（Louvain/Leiden，Neo4j GDS 或 networkx）在**实体相似图**上做层级社区检测（level 0/1/2）。
- 每个社区生成一段"报告"：核心成员、主要关系、关键事实、争议点。
- 用途：**回答综述型问题**（"我这半年的技术选型都围绕什么主题？"）。局部检索答不了这类问题。
- 微软 GraphRAG 的经验：生成报告前先做**"信息贫化"摘要**（不让模型看原文细节），再把关键原文引文注入，能显著减少幻觉。这个技巧值得照搬。
- 成本控制：只在 level 0/1 生成报告；报告里存 `member_hash`，社区成员没变就不重算。

---

## 7. 阶段四：接入大模型

### 7.1 检索链路（Hybrid + Graph Expansion）

> **D1″/D3 双重约束：第 (0) 步永远是"限定域 + 定上限"**。`kg ask` 默认 `--domain` 取当前上下文（工作问题传 `work`，生活问题传 `life`）。每条召回路径都带 `domain IN (…)` 过滤，且 **`sensitivity` 上限由域的路由决定**（`work` 允许到 L1，`life` 到 L2，`health/finance` 到 L3 但仅本地）：**上下文里出现的最高等级，决定最终生成走外部还是本地**（§4.3 设计点 2）。不做这一步，在"全量个人数据"场景下不仅会互相污染，还会把生活数据混进外部调用。

```
用户问题 q
  │
  ├─(1) 查询改写：q → 2~3 个变体（同义词/展开缩写），并做实体链接
  │      实体链接 = 从 q 中抽候选实体名 → 别名表/向量匹配 → 确认 entity_id
  │
  ├─(2) 多路召回（并行）
  │      a. 向量召回 chunk（top 20）
  │      b. BM25/全文召回 chunk（top 20）      ← 专有名词、编号、代码符号靠它
  │      c. 实体图中的 1–2 跳邻域（从链接到的实体出发，取关系 + 邻接实体）
  │      d. 社区摘要召回（top 3，用于全局问题）
  │
  ├─(3) 融合：RRF (Reciprocal Rank Fusion) 合并 a/b/c/d 的排序
  │
  ├─(4) 重排：bge-reranker 对 top 30 → 取 top 6~8
  │
  ├─(5) 图扩展：对被选中的 chunk 关联的实体，补充"一跳内的关系描述"
  │      （这是 GraphRAG 相比纯 RAG 增益的主要来源）
  │
  └─(6) 上下文组装：结构化分区（证据 / 图谱关系 / 社区背景），带编号引用
```

**上下文组装模板（生成端）**

```
你是基于内部知识库回答问题的助手。只能使用下面给出的资料，不要使用外部知识。
若资料不足以回答，明确说"资料中没有足够信息"，并说明缺什么。禁止编造。

【资料 A1】来源：《订单中心技术方案》3.2 节  (chunk: c_8f21, 匹配度 0.87)
<原文>
...
</原文>

【资料 A2】...

【图谱关系（来自知识图谱，带证据）】
- 张三 —[OWNS/负责]→ 订单中心   （证据：A1）
- 订单中心 —[DEPENDS_ON/依赖]→ 支付网关  （证据：A4）
- 支付网关 —[DEPENDS_ON/依赖]→ 风控服务  （证据：A4, A7）

【社区背景（综述）】
...

【要求】
1. 每个结论后标注引用编号，如 [A1]；图谱关系用 [G1]。
2. 多跳结论必须写出推理链：A --(关系)--> B --(关系)--> C。
3. 资料之间冲突时，列出冲突并指出各自的来源与时间。
```

### 7.2 接入形态：做成 MCP Server（推荐）

把知识库包成一组**工具**，让 Agent（DSH 等）自主调用，比"塞一段长 context"效果更好，因为 Agent 可以多轮探索。

建议暴露 5 个工具：

| 工具 | 输入 | 输出 | 用途 |
|---|---|---|---|
| `kg_search` | `query`, `k=8`, `filters` | 带引用的证据片段列表 | 主力检索 |
| `kg_entity` | `name` 或 `entity_id` | 实体卡片：类型、描述、别名、所有关系、证据 | 精确查实体 |
| `kg_neighbors` | `entity_id`, `hops=2`, `rel_types` | 子图（三元组列表） | 多跳探索 |
| `kg_global` | `question` | 社区报告汇总答案 | 综述型问题 |
| `kg_stats` / `kg_review` | — | 图谱健康度 / 待审项 | 运维 & Agent 自查 |

**实现**：Python + MCP SDK，stdio 传输，`serve/mcp_server.py` 一个进程起。同时开一个 FastAPI 的 `/search`、`/entity` 给 Web UI 和脚本用。**逻辑只写一份，两种壳子。**

**接入原则（很关键）**：
- 工具描述里写清"什么时候该用"（例如："当问题涉及**人-项目-系统之间的关系**或需要**跨文档推理**时优先用 kg_neighbors"）。
- 返回内容**必须带 `chunk_id` 和 `quote`**，让上层模型能引用、能自查。
- 单次工具返回控制在 ~4000 token 内，别一次灌爆上下文。
- **反面教材**：把整个知识库 dump 成一个大 prompt，或者把 DSH 的会话历史当知识源。前者不可扩展，后者会自我强化错误。

### 7.3 生成策略

| 场景 | 策略 |
|---|---|
| 事实查询（"X 是什么/在哪"） | 向量+BM25 检索 → 单轮回答 + 引用 |
| 关系/多跳（"A 依赖谁，谁负责"） | 实体链接 → 图邻域 → 推理链显式输出 |
| 综述（"这季度技术决策主线"） | 社区摘要 map-reduce |
| 对比（"v1 和 v2 规范差异"） | 双路检索 + 差异表输出 |
| 无答案 | **必须能说"不知道"**，并列出"最接近的资料"。伪造答案是最严重的失败 |

### 7.4 与 DSH 结合的两种方式

1. **MCP Server（推荐）**：知识库作为独立进程，DSH 通过 MCP 调用 —— 解耦、可复用（VS Code / Claude Desktop 等同类客户端也能用）。DSH 的 profile 体系支持通过插件与配置文件叠加外部工具（DSH 的 `config/examples` 中即有"记忆 MCP 服务"的 overlay 示例，可作模板）。
2. **本地脚本/CLI**：先用 `python scripts/ask.py "问题"` 验证检索与提示词效果，**先把检索质量调好再谈 Agent 编排**。顺序反了会浪费大量时间。

### 7.5 外发管控引擎（Policy Engine）——D1″ 的落地实现

> §4.3 是策略，这一节是**怎么写代码才不会被绕过**。这是全方案唯一"写错了就等于没有隐私"的部分，建议在 M1 就做掉，不要留到 M4。

**① 唯一的出口：一个函数**

```python
# src/kgrag/policy/egress.py  —— 全项目唯一允许调用外部模型的地方
@dataclass
class Call:
    purpose: str                  # extract | embed | rerank | generate | rewrite
    payload: list[Payload]        # 每段都带 doc_id / chunk_id / sensitivity
    query_text: str | None = None # 查询文本本身也要定级（§4.3 设计点 4）

def call(c: Call) -> Result:
    decision = decide(c)          # ← 纯函数，好测、好审
    if decision.route == "external":
        grants = load_grants()    # 逐段检查授权与黑名单
        need = [p for p in c.payload if p.sensitivity in ("L2","L3")]
        if need and not authorized(need, grants):
            raise NeedsAuthorization(need, decision)   # ← fail-closed
    if decision.route == "local_only" and not local_ready(purpose):
        raise LocalUnavailable(purpose)                # ← 绝不降级到外部
    result = _do_call(decision, c)
    audit_append(c, decision, result)                  # 无论成败都写 egress 表
    return result
```

**关键点**：`decide()` 是纯函数（输入 payload 等级 + policy.yaml，输出路由决策），**没有 IO**，因此可以被 100% 单元测试覆盖。安全逻辑一定要做成纯函数，否则永远测不全。

**② 标签传播的实现（最容易漏的一环）**

```python
LEVEL = {"L0": 0, "L1": 1, "L2": 2, "L3": 3}

def effective_level(chunk_id) -> str:
    """一个分块的等级 = 它所在文档与所有支持它的证据中的最高等级"""
    levels = [doc_level_of(chunk_id)] + [
        edge_level_of(e) for e in edges_supported_by(chunk_id)
    ]
    return max(levels, key=lambda x: LEVEL[x])
```

- **入库时算一次，写进 `chunk.sensitivity` / `edge.sensitivity`**（不要每次查询现算，容易漏）。
- **边失效重算**：文档删除/降级后，相关边的等级要**重新取最大值**，这可能让等级下降——所以重算逻辑必须幂等且可重放。
- **检索时再兜一道**：`context_ceiling = max(所有入选证据的等级)`，用它决定生成走哪条路。**两道关卡都要有**：数据层标记（防遗漏）+ 上下文层计算（防篡改）。

**③ 授权文件（与 vault 一起迁移，人可读）**

`vault/policy/grants.jsonl`（只追加，不可改写历史）：

```jsonl
{"grant_id":"g-20260301-01","doc_id":"doc:2026-03-01-x1","purpose":["extract"],"to":"external","provider":"deepseek","expires":"2026-03-01T18:00:00Z","reason":"对照外部模型的抽取质量做抽样评估","approved_by":"me","created":"2026-03-01T17:00:00Z","revoked":null}
```

- **只追加**：授权与撤销都是追加一条记录，历史永远可查（`kg grants --history`）。
- **默认 TTL 1 小时、最长 7 天**；过期自动失效，不需要记得撤销。
- **`forbid_global_grant: true`**：不允许"全部放行 24 小时"这种开关。想放开就得逐条给，摩擦是特性不是缺陷。

**④ 三道防绕过机制（缺一不可）**

| 机制 | 实现 | 拦住什么 |
|---|---|---|
| **静态检查** | `ruff` 的 `flake8-tidy-imports` 配置 `banned-api`：禁止 `openai`、`anthropic`、`dashscope`、`requests.post`、`httpx` 在 `policy/egress.py` 之外出现 | 手抖在别处 new 一个 client |
| **单测兜底** | 一组"攻击测试"：L3 payload 无授权 → 必须抛 `NeedsAuthorization`；本地不可用 + L2 → 必须抛 `LocalUnavailable`；跨域边 → 必须不存在 | 逻辑回归导致静默放行 |
| **运行期审计** | `egress` 表 + `kg egress --since 30d`；每次外发记录 doc_id、chunk_ids、provider、bytes、grant_id | 事后追溯与月度自查 |

**⑤ 授权交互的设计原则（防止"习惯性点同意"）**

```
$ kg ask --domain life "我妈最近的血压怎么样"
✗ 该请求涉及 life 域（L2）数据，当前不允许外发。

  可选操作：
    1) 启用本地模型后重试            → kg local check
    2) 仅查看原文（不经过模型）      → kg ask --raw-only "…"
    3) 逐次授权外发（需填原因）      → kg grant --doc doc:xxx --to external --reason "…"

  注意：查询文本本身也属于 life 域数据。
```

**授权流程必须做到**：
1. **展示将要外发的原文前 200 字**（让你看见具体内容，而不是抽象地"同意"）；
2. **必须写原因**（写不出原因，说明不该授权）；
3. **一次授权只覆盖一次操作或一个短时窗**，不做"以后都行"；
4. **黑名单优先**——`never_external` 命中的文档，`kg grant` 直接拒绝，连问都不问。

**⑥ 与 MCP / Agent 的关系（重要）**

Agent 会自主调用工具。所以：
- MCP 工具必须**暴露域与敏感度**，而不是让 Agent 自己猜；
- `kg_search` 返回结果里带 `sensitivity` 字段，Agent 在组装 prompt 前就能判断；
- **Agent 侧的模型调用如果由 DSH 发起（而不是 kg 发起），kg 无法拦截外发** —— 所以**默认只让 kg 生成答案**（`kg_ask` 返回成品答案 + 引用），而不是把原始片段交给外部 Agent 自行总结。这是这条策略在 MCP 架构下唯一的漏洞面，必须写进文档。如果要让 DSH 自己总结，就等同于"授权外发"，需要显式开启 `mcp.expose_raw: true`。

---

### 7.6 本地模型运行层（D5：生活域完整可用，接受慢）

> D5 的含义：生活域的**抽取、嵌入、重排、生成全部由本地模型完成**，不因为慢而妥协成"只存只搜"。这一节回答三个问题：跑什么模型、慢到什么程度、怎么让慢变得可接受。

**① 四个必须的本地组件**

| 组件 | 推荐模型 | 体积 | CPU 可行性 | 用途 |
|---|---|---|---|---|
| LLM | **Qwen3-14B-Instruct Q4_K_M**（质量优先）/ **Qwen3-8B Q4**（速度优先） | 8–9 GB | 可以，但慢 | 抽取、查询改写、总结、问答 |
| 嵌入 | **bge-m3**（1024 维）或 `bge-small-zh-v1.5`（512 维，快约 3 倍） | 0.6 GB | 很好 | chunk/实体向量。**必须本地**——嵌入等于把原文发出去 |
| 重排 | **bge-reranker-v2-m3** | 0.6 GB | 可（30 候选约 1–3 s） | 检索精度 |
| 解析/OCR | Docling + RapidOCR | 已有 | 好 | 本来就在本地，不涉及外发 |

> 模型名与量化是**建议值**，以你机器实测为准。真正要守住的不是"用哪个模型"，而是 **"同一份 vault 绑定一套固定的模型版本"**（见 ⑤）。

**② 速度预算（诚实的数字，用来设定预期）**

CPU 推理（无独立显卡、双通道内存）的粗略量级：14B Q4 约 **3–6 token/s**；8B Q4 约 6–12；7B Q4 约 8–15。据此推算生活域的真实耗时——**这就是"接受慢"的具体含义**：

| 任务 | 规模 | 7B Q4 | 14B Q4 |
|---|---|---|---|
| 抽取 1 个 chunk（输出约 400 token） | 每 chunk | 30–50 s | 70–130 s |
| 抽取 10 万字语料（约 150 chunk，不做 gleaning） | 一次性 | **1.5–2 小时** | **3–5 小时** |
| 嵌入 150 chunk（bge-m3） | 一次性 | 2–5 分钟 | 同左 |
| 单次问答（检索 + 生成 500 token） | 每次 | 40–60 s | 90–160 s |
| 重排 30 个候选 | 每次 | 1–3 s | 同左 |

**一句话结论**：**入库是"夜间任务"，问答是"等一杯咖啡"。** 这两件事的体验预期必须分开设计，否则你会误以为系统坏了。

**③ 让慢变得可接受的八个手段（按收益排序）**

1. **抽取全异步化（最关键）**：`kg add` 只做登记 + 解析 + 分块，秒级返回；抽取进队列，由 `kg worker` 后台跑，支持中断恢复与断点续跑。**交互路径上绝不出现 LLM 抽取。**
2. **固定前缀 + prompt cache（收益/成本比最高）**：本体、few-shot、指令全部放 system 前缀，且内容**逐字节固定**（不要插入时间戳、随机 ID 等变量）。llama.cpp / Ollama 会缓存已处理前缀的 KV，能省 30–60% 的 prefill 时间。几乎免费，但很多人不知道。
3. **减少调用次数**：不做 gleaning 多轮精炼（本地模型收益低）；实体描述**批量生成**（一次 10 个）；同一文档的相邻 2–3 个 chunk 合并成一次请求（要验证不串味）。
4. **分级用模型**：抽取用 8B（结构化任务够用），生成/总结用 14B（质量敏感）。两者可按需换入，不必同时常驻。
5. **把上下文从 12k 降到 4–6k**：本地模型上下文越长越慢，小模型的长上下文注意力也差。**"检索更准"比"塞更多"更有效。**
6. **流式输出 + 可见进度**：问答流式吐字；抽取时打印 `[37/150] 预计还需 42 分钟`。等待感比速度本身更影响体验。
7. **量化选型**：Q4_K_M 是甜点；内存紧用 Q3_K_M；追求质量用 Q5_K_M（14B 约 11–12 GB）。**别用 Q2**——质量断崖，得不偿失。
8. **提供"只检索"模式**：`kg ask --retrieve-only` 直接返回证据片段 + 原文链接，**1 秒内出结果**。生活域的问题多半是"找到那份文件"，这个模式常常就够了。

**④ 内存规划（单机硬约束）**

| 内存 | 可同时驻留 | 建议 |
|---|---|---|
| 16 GB | 嵌入 + 7B/8B Q4（勉强） | **串行**：先嵌入再生成；不要并发抽取与问答 |
| **32 GB** | 嵌入 + 重排 + 14B Q4 | **推荐**；可 1 路后台抽取 + 交互问答并存 |
| 64 GB+ | 14B Q5 + 全部常驻 | 舒适 |
| 有 8 GB+ 显存 | 同上，快 3–5 倍 | 把 LLM 放 GPU，嵌入/重排留 CPU |

> 这一栏就是 §14 Q10 为什么还需要你的确切数值：**"接受慢"没问题，但 16 GB 与 32 GB 决定了能不能跑 14B、能不能并发。**

**⑤ 模型版本必须可复现（与 D3 呼应，最容易忽略的坑）**

在 `vault.toml` 里锁定模型与 digest，换机器时要能装回**完全一致**的东西：

```toml
[local_models]
llm    = {name = "qwen3:14b-q4_K_M",     digest = "sha256:…", runtime = "ollama", num_ctx = 8192}
embed  = {name = "bge-m3",               digest = "sha256:…", dim = 1024}
rerank = {name = "bge-reranker-v2-m3",   digest = "sha256:…"}
```

**为什么必须记 digest**：嵌入模型哪怕只是换了量化版本，向量空间也会轻微偏移 → 检索结果**静默变差**且不报错。这是最难发现的故障之一。`kg doctor` 要核对 digest 与索引维度，不一致就明确提示"需要重建向量索引"。

**⑥ 就绪探测与超时降级（`kg local check`）**

```
$ kg local check
✓ ollama 运行中 (v0.x)
✓ qwen3:14b-q4_K_M 已加载 (11.2 GB)
✓ bge-m3 可用 (1024d)      ✓ 向量索引维度匹配
⚠ 可用内存 3.1 GB，14B 会触发交换 → 建议改用 qwen3:8b-q4
✓ 生活域：完整可用（预计单次问答 90–160 s）
```

规则：
- **启动探测一次**，结果写 `catalog.db` 的 `local_runtime` 表，用于判定 §4.3③ 的三级可用状态。
- **超时降级**：单次生成超过 `timeout_s`（默认 300 s）→ 返回**已检索到的原文片段 + 明确说明"生成超时"**。**绝不静默重试、绝不转外部模型。**
- **OOM / 崩溃**：捕获后把该域标记为"临时不可用"，提示换小模型或重试；**不做无限重试**（会把机器拖死）。

**⑦ 质量补偿：生活域别过度依赖 LLM 抽取**

本地模型的关系抽取精度明显低于 deepseek-chat（经验值 70% vs 85%）。三条补偿：
1. **生活域优先结构化**：账单、体检指标、日程、保单条款本来就该进 **SQLite 表格**，只把"人/地点/事件/关系"交给 LLM（§6.3④、§11.3）。
2. **人工确认率高一些**：生活域数据量小，值得多审几条（§9.3）。
3. **生活域单独一份 Golden Set**（20–30 题）：不要和工作域混测，否则本地模型的质量问题会被工作域的好成绩掩盖。

**⑧ 单 vault（D4）下跨域问答的真实体验**

| 问题类型 | 上下文含 | 路由 | 耗时 |
|---|---|---|---|
| 纯工作 | L1 | 外部 API | 2–5 s |
| 纯生活 | L2/L3 | 本地 | 60–160 s |
| **跨域**（"我老板和我嫂子在同一个公司吗"） | L1 + L2 | **本地**（取最高等级） | 60–160 s |

> 这就是 D4 + D5 的联合效果：**你获得了跨域查询能力，而它自动落在本地模型上**——安全性不需要为此额外设计，只需接受"跨域问题慢"。这笔交换是划算的，而且是单 vault 方案最大的收益。

---

## 8. 阶段五：持续优化（评估驱动的闭环）

### 8.1 迭代闭环

```
Golden Set ──▶ 跑评估 ──▶ 看指标 / 看 badcase ──▶ 定位层（解析?分块?抽取?对齐?检索?提示?）
                                                        │
                                                   只改一层
                                                        ▼
                                              重跑受影响的 run
                                                        ▼
                                       对比指标（必须涨，否则回滚）
```

**核心纪律：一次只改一个变量。** 同时改 prompt + 换模型 + 调 k，指标涨了也不知道为什么涨。

### 8.2 优化的优先级（按性价比排序）

| 优先级 | 动作 | 典型收益 | 成本 |
|---|---|---|---|
| ⭐⭐⭐⭐⭐ | **修 badcase 里的数据质量**（分块切坏、表格丢失、抽取漏） | 巨大 | 低 |
| ⭐⭐⭐⭐⭐ | **加 Rerank** | 召回精度 +15~25% | 极低 |
| ⭐⭐⭐⭐ | **混合检索（向量+BM25）+ RRF 融合** | +10~20% | 低 |
| ⭐⭐⭐⭐ | **抽取 prompt 加 few-shot + quote 校验** | 关系精度 +10~15% | 低 |
| ⭐⭐⭐ | 查询改写 / 实体链接增强 | +5~10% | 中 |
| ⭐⭐⭐ | 社区摘要（全局问题） | 综述类从 0 → 可用 | 中高 |
| ⭐⭐ | 换更强/更大的模型 | +3~8%，边际递减 | 高 |
| ⭐ | 换图数据库 / 重写框架 | 0（对质量无影响） | 高 |

> 90% 的人把时间花在最后两行。**先把前四行做扎实**。

### 8.3 增量更新（决定这个系统能不能活下去）

| 变更 | 处理 |
|---|---|
| 新增文档 | 解析→分块→抽取→对齐→入库；社区标记为 dirty |
| 文档内容变更（sha256 变） | 旧 chunk 相关 `edge.weight -= 1` → weight=0 删边；删 mention/chunk；走新增流程；bin 级 diff 可只重抽变化段 |
| 删除文档 | 同上，级联清理 |
| 改本体（加类型/改关系） | 新增类型无需重建；**改语义才需要** → 按 `ontology_ver` 选择性重抽 |
| 换抽取模型 | 新 `run_id` 重抽，结果**并存**（A/B），验证后切换 |
| 改分块策略 | 全量重建 chunk 层（成本低，不调 LLM），然后重抽（成本高） |

**必须做的一件事**：`scripts/reindex.py --from=chunk --doc=xxx` —— 任意层级重建能力，是"敢改"的底气。

### 8.4 图谱体检（每月跑一次，`scripts/health_check.py`）

自动产出报告：
- **规模**：节点数/边数/各类型分布/各文档贡献
- **孤儿率**：度=0 的实体占比（模型抽了就扔的垃圾）
- **重复率**：疑似同实体对（向量 >0.9 未合并）数量
- **`RELATED_TO` 占比**：>15% 报警（本体失效信号）
- **边证据质量**：`weight=1`（仅单篇支持）的边占比、无 quote 的边数（应为 0）
- **新鲜度**：90 天未更新但被高频检索的实体（该补文档的地方）
- **失效引用**：指向已删除 chunk 的边

---

## 9. 质量保证体系（How to keep the KG high-quality）

### 9.1 七道防线

| # | 防线 | 具体措施 | 拦住什么 |
|---|---|---|---|
| 1 | **本体约束** | 类型白名单 + 关系头尾类型约束（`OWNS: Person→Project`） | 荒谬关系（"订单中心负责张三"） |
| 2 | **原文引证** | 每个实体/边必须有能字符串匹配的 quote | 幻觉实体、臆造关系 |
| 3 | **Schema 校验** | Pydantic 强类型 + 枚举 | 格式漂移、脏数据入库 |
| 4 | **置信度分级** | 单篇支持=0.6，多篇≥0.85；低于阈值进审核 | 一次性噪声边 |
| 5 | **人工审核队列** | 只审"合并候选 + 低置信 + 新类型"三类（其余放过） | 系统性错误 |
| 6 | **评估回归** | 每次变更跑 Golden Set，指标不许跌 | 无声退化 |
| 7 | **图谱体检** | 每月结构指标 + 抽样人工准确率（100 条边） | 慢性腐化 |

### 9.2 质量指标与目标线

**抽取层**

| 指标 | 定义 | 目标 |
|---|---|---|
| 实体精度 | 抽样 100 实体，正确的比例 | ≥ 95% |
| 关系精度 | 抽样 100 边，正确的比例 | ≥ 85% |
| 抽取召回 | 对标注集的实体/关系召回 | ≥ 70%（高于 90% 不现实，别追） |
| 校验拒绝率 | validate 不通过比例 | 5–15%（>30% 说明配置坏了） |

**图谱层**

| 指标 | 目标 |
|---|---|
| 孤儿实体率 | ≤ 20% |
| 疑似重复实体率（未合并） | ≤ 5% |
| `RELATED_TO` 占比 | ≤ 15% |
| 无边缺证据 | 0 |
| 连通分量最大占比 | ≥ 80%（碎片化说明抽取太散） |

**安全层（D1″ 新增，目标全部是"零容忍"）**

| 指标 | 定义 | 目标 |
|---|---|---|
| 越级外发次数 | L2/L3 内容无授权出现在外部请求中的次数 | **0**（任何一次都是事故） |
| 攻击测试通过率 | §7.5④ 那组绕行测试 | 100%，且每次 CI 都跑 |
| 标签传播覆盖率 | 有 `sensitivity` 字段的 chunk/边占比 | 100%（缺失即视为 L3） |
| 授权异常率 | TTL 内授权的占比 / 无原因授权数 | 无原因授权 0 |
| 外发可解释性 | 每条 `egress` 记录能否追到 doc/chunk/grant | 100% |
| 本地模型就绪率 | 生活域请求中本地模型可用的比例 | ≥ 90%（否则该域基本不可用） |

**检索/答案层**

| 指标 | 目标 |
|---|---|
| Recall@5（chunk 级） | ≥ 80% |
| 证据引用准确率 | ≥ 95% |
| Faithfulness（答案被证据支持的比例） | ≥ 0.9 |
| 拒答正确率（无答案题应拒答） | ≥ 90% |

### 9.3 人工审核的最小成本设计

审核是这个系统最大的隐性成本。降低它的三条原则：

1. **只审需要的**：高置信 + 双证据的自动通过（约 70–80% 流量），人工只看 20%。
2. **一眼可判**：审核卡片就三样：**原文高亮 + 抽出的三元组 + 一键通过/改/删**。超过一屏的界面没人用。
3. **批量模式**：同一对实体的合并候选批量确认（10 个一次），避免逐个点。

> 现实建议：**第一版干脆不做 UI**，用 `review.sqlite` + `scripts/review.py` 的命令行交互（y/n/e），15 分钟审 100 条。等确认每天都用，再做 GUI。

---

## 10. 路线图与验收标准

### 里程碑总览

| 阶段 | 周期 | 产出 | 验收标准 |
|---|---|---|---|
| **M0 定基**（D3/D5 加厚） | 第 1 周 | 环境、数据盘点、**vault 目录与文件格式冻结**、`vault.toml`、`manifest` 结构、`golden.jsonl` 40 题、可读 ID 规范、加密容器选定、**本地模型基线测试（§7.6⑤：选型 + 实测 tok/s + 锁定 digest）** | **格式一旦冻结就不再改**；能手写一个 md + 一条 jsonl 且 `kg verify` 认它；**`kg local check` 报出生活域"完整可用"与预计耗时** |
| **M1 打底 RAG** | 第 2–3 周 | `kg init/add/verify`、解析+分块、SQLite FTS5（jieba）+ 向量、CLI 问答、**policy 引擎最小版（§7.5：唯一出口 + fail-closed + 攻击测试）** | 纯 RAG 在 Golden Set 上 Recall@5 ≥ 60%，有引用；**断网 + 无 Docker 也能检索**；**攻击测试全绿** |
| **M1.5 迁移演练**（D3 新增，强制闸门） | 第 3 周末 | 在另一台机器/虚拟机上从零恢复一次 | **§16.10 十项全过**，否则不许进 M2 |
| **M2 建图** | 第 4–6 周 | 抽取流水线（异步队列）、校验器、`graph/*.jsonl` 写入、实体对齐 v1、**生活域本地抽取链路 + 质量抽检**、Neo4j 物化（可选） | 500+ 实体、1000+ 边；关系精度抽检 ≥ 80%（工作域）/ ≥ 65%（生活域本地模型）；每条边有 quote；`rm -rf index/` 后能完整重建 |
| **M3 接入** | 第 7 周 | 混合检索+rerank+图扩展、多域过滤、MCP Server | Golden Set Recall@5 ≥ 80%；关系/多跳题准确率 ≥ 70%；DSH 能调通工具 |
| **M4 加固** | 第 8–9 周 | 增量更新、审核队列、健康检查、评估脚本、冷热分层、`kg backup/export` | 删除文档后无悬空边；`kg backup` 归档可恢复；月检报告一键生成 |
| **M5 长期运营** | 长期 | 本体演进、别名表积累、badcase 优化、社区摘要（可选）、生活域接入 | 每月指标不降；每季度恢复演练通过（§16.7） |

### 建议的"第一周每日清单"（务实版，v0.3 按 D3 重排）

> 注意：**D1–D2 先定"格式与目录"，再写一行代码。** 这是 D3 带来的顺序变化——格式定错，后面所有东西都要返工。

| 天 | 任务 | 预计耗时 |
|---|---|---|
| D1 | 装 Python 3.12 + uv；`pip install docling xxhash pydantic pyyaml`；**不装 Docker**（Neo4j 是可选物化层） | 2h |
| D2 | **冻结 vault 结构**：手写 `vault.toml` + 造 3 个样例文件（1 个 md、1 条 entities.jsonl、1 条 edges.jsonl）+ 写 `README-FORMAT.md` 骨架 | 3h |
| D3 | 数据盘点表填完；选定首批 20–50 万字语料；选定加密方案（§16.6）并建好容器 | 2h |
| D4 | 写 `config/ontology/common.yaml` + `work.yaml`（合计 10 实体 + 12 关系） | 2h |
| D5 | 做 Golden Set 40 题（**别偷懒，这是全项目最重要的 2 小时**） | 2h |
| D6 | 实现 `kg init / kg add / kg verify`：登记 → 解析 → 分块 → SQLite FTS5，全部离线可跑 | 4h |
| D7 | 复盘：chunk 质量抽查 20 个；**换一个目录模拟"迁移"跑一遍 `kg verify`** | 2h |

---

## 11. 困难点与注意事项（踩坑清单）

### 11.1 十个真困难（按杀伤力排序）

**① 实体对齐是长期泥潭，不是一次性任务**
- 现象：三个月后图里有 3 个"订单中心"、4 个"张三"。
- 原因：跨文档指代、简称、中英混写、职位后缀。
- 对策：别名表当天维护（发现一次记一次）；`known-distinct` 负例表；定期跑重复检测；**接受不完美**（5% 重复不影响检索，追求 0 会让项目停滞）。

**② 抽取幻觉很隐蔽**
- 现象：模型抽出"张三负责风控服务"，原文其实只说"张三参与了评审"。
- 原因：LLM 倾向补全常识性关系。
- 对策：quote 校验（硬闸门）+ 头尾类型约束 + few-shot 含反例 + 一句"宁可漏不可编"。**关系精度 85% 是现实值，不要相信"99%"的宣传。**

**③ 增量更新的一致性**
- 现象：删了文档，图上还挂着它的关系；重跑后出现重复边。
- 对策：引用计数 + 业务主键（`src|type|dst`）+ 从 chunk 层可重建 + 事务按文档粒度。

**④ 成本失控**
- 现象：一次全量重抽花了 80 块。
- 对策：`max_cost_usd_per_run` 熔断 + 先跑 1% 抽样 + 缓存（chunk 的 sha256 → 抽取结果，重跑同内容不重复付费）。**缓存这一条能省 40% 以上的钱。**

**⑤ 评估集自欺欺人**
- 现象：指标 0.9，实际用起来很差。
- 原因：题目太容易、gold 标注抄了检索结果、指标与业务目标不符。
- 对策：题目从真实提问抄；gold 标注**不看检索结果**；加"应该拒答"的题；人工抽检 10%。

**⑥ 图谱建了但检索没用起来**
- 现象：辛苦建图，效果和纯 RAG 一样。
- 原因：查询链路里没有真正用图（没做实体链接 / 没做邻域扩展）。
- 对策：M3 阶段必须显式实现"实体链接 + 1~2 跳扩展"，并在评估里**单独统计关系型/多跳题**的提升；如果没提升，说明图没接对，而不是图没用。

**⑦ 中文 + 表格 + 图片的解析损耗**
- 现象：PDF 双栏串行、表格变一堆乱码、图里的信息全丢。
- 对策：Docling 优先；扫描件 OCR；表格转 Markdown 并单独成块；**图片/图表先跳过**（多模态二期），但记录"此处有图"提示，避免模型误以为信息缺失。

**⑧ 本体演化带来的历史不兼容**
- 对策：`ontology_ver` 打在每条抽取结果上；改语义时按版本选择性重抽；**加类型免费，改语义要钱**——所以 v0.1 宁可少定，也要定准。

**⑨ 个人项目死于维护**
- 现象：第 3 个月不再更新，图变成"考古遗迹"。
- 对策：把"入库"做成**一条命令**（`kg add ./新文件.pdf`）；健康检查自动化并输出"该做什么"；不追求完美审核。**能持续跑起来的 80 分系统，胜过精细的 95 分废墟。**

**⑩ 涉密与合规（D1″ 已落成引擎，但别把开关焊死）**
- 生活数据纳入后，健康/财务/证件类内容**不能**走外部 API。保留两个零成本习惯：入库打 `sensitivity` 标签、`run` 表记外发范围。
- **另需你自查一件事**：公司对"个人使用第三方 API 处理内部工作资料"的政策。这条很多公司明文禁止，与技术判断无关。

**⑪ 格式腐烂与依赖腐烂（十年尺度上最真实的威胁）**
- 现象：五年后 `pip install` 报错一堆、某个库被弃维护、你用来存真相的那个自定义格式已经没人会解析。
- 原因：真相层依赖了框架/库/软件，而不是依赖"文本"。
- 对策：§16.4 的三格式铁律（Markdown / JSONL / SQLite）+ 提交 `uv.lock` + 锁定 Python 版本 + 每 2 年一次"格式与依赖检查日"。**判定标准始终是"没有这套代码，数据还能读吗"。**

**⑫ 跨 OS 文件名的地雷（换电脑时最容易当场翻车）**
- 现象：Mac 上中文名文件在 Windows 上变成乱码/重名；Linux 上 `Notes/` 和 `notes/` 成了两个目录；git 显示"文件被删除又新增"。
- 原因：macOS 用 NFD 存文件名、macOS/Windows 大小写不敏感、CRLF。
- 对策：NFC 规范化、全小写、`.gitattributes` 强制 LF、字符白名单（§6.3⑤、§16.2 六坑表）。**这些规则要在 M0 就冻结，不能事后补。**

**⑬ 备份做了但从未验证（最贵的假安全感）**
- 现象：三年后真出事，打开备份包发现"少了 raw/"或"SQLite 拷的是 WAL 不一致快照"，无法使用。
- 对策：`kg backup` 用 `VACUUM INTO`；备份排除 `index/`；**每季度强制恢复演练**（§16.7）。没演练过的备份按"不存在"处理。

**⑭ 范围扩张把库变成垃圾场（D3 带来的新风险）**
- 现象：目标从"工作知识"扩到"全部个人数据"，于是开始什么都往里塞：十年不看的发票、随手截图、无价值的转发消息。
- 后果：分块与抽取成本暴涨、检索被噪声淹没、审核队列长到放弃。
- 对策：**入库前问一句"这份资料半年后还会被检索吗？"**；三档入库口径——① 进图谱（结构化知识）② 只进全文检索（叙述性内容）③ 只做归档（原件、影像、票据）。**归档也是价值，但别让它进索引。**

**⑮ 生活数据的隐私悖论（便利与安全天然冲突）**
- 现象：越想"一个库装下全部生活"，越容易把最不该外发的东西放进去；而恰恰是这些数据（健康/财务）最需要长期保存。
- 对策：L3 单独加密容器（§16.6）、默认不入图、只把结构化事实（指标、日期、金额）写进 SQLite；**接受"这类数据检索能力弱一点"，换取"永远不怕泄露"**。

**⑯ fail-closed 的可用性代价（这条最可能让你自己拆掉安全墙）**
- 现象：本地 7B 模型答得又慢又笨，生活域体验明显不如工作域；某天你为了"就这一次"，把 `default_deny` 改成了 false。
- 原因：安全设计天然反便利，而最危险的改动往往只有一行。
- 对策：① **把"降级"做成可用状态而不是失败**（只检索不生成也很好用，§4.3③）；② 授权流程做到 10 秒内可完成，**让"合法外发"比"拆墙"更方便**——这是唯一能长期守住安全墙的办法；③ `policy.yaml` 与 `grants.jsonl` 纳入 git，**每一次放宽都留在历史里**，未来的你会看见；④ **D5 已定：本地模型必须保证生活域完整可用**，所以真正的解法不是"关掉它"，而是按 §7.6 把慢变可预期（异步入库、prompt cache、分级用模型、`--retrieve-only` 秒回）。**生活域体验做不好，安全墙早晚会被自己拆掉——这两件事是同一个问题。**

**⑱ 单 vault 的"懒定级"（D4 后最大的实际风险）**
- 现象：往里扔文件时懒得填 `--domain`、懒得分级，于是所有东西都落在默认值上；某天默认值是 `internal`，于是一份体检报告被当作工作文档发给了外部 API。
- 原因：单 vault 下没有物理边界兜底，**定级正确性直接等于安全性**；而人一定会图省事。
- 对策：① **默认值必须是 `personal`**（保守优先），宁可让工作文档多一道授权，也不要让生活文档少一道；② **按目录前缀自动推定级**（`~/KG/life/**` → personal），让"不填"也安全；③ `kg add` 每次回显最终定级与路由，一行字就能发现错了；④ 每月 `kg egress --since 30d --sensitivity L2,L3` **必须返回空**，返回内容就是事故（§16.6⑦）。

**⑰ 图谱式的权限绕过（图系统特有的漏洞）**
- 现象：单看每份文档都无权外发，但把 10 份文档的关系拼起来，敏感结论就浮出来了——而拼接后的上下文可能被判成"低敏感"。
- 原因：实体/边的敏感度没有随证据传播，或传播算错。
- 对策：§4.3 设计点 2 的**标签传播取最高等级** + §7.5② 的两道关卡（数据层标记 + 上下文层计算）+ 跨域边默认不物化。**判定原则：宁可把整段上下文判成高敏感（走本地），也不允许"拼装后降级"。**

**⑲ 分身把"读到的知识"说成"我的观点"（D6 特有的归因错误）**
- 现象：分身引用了一段书籍/文档里的说法，用你的口吻说"我认为……"，而那句话你从没说过。
- 原因：检索把"我的语料"和"外部资料"混在同一个上下文里，模型无法区分来源归属。
- 对策：① 上下文**分区标注来源类型**（`【我的案例】`/`【我的原则】`/`【外部知识】`/`【事实】`）；② 输出要求**每句标注来源类别**；③ 自检环节专门问"这句里有没有我没说过的话被当成我的观点"；④ 原则（should）与事实（is）在数据结构上分离（§17.4 要点 3）。

**⑳ 分身评估里的自我偏差（会让你误以为已经很像）**
- 现象：你自己听着觉得"挺像我的"，但家人一听就说"这不像你说话"。
- 原因：人对自己有理想化的自我认知，评分时偏向"听起来更好"而不是"更像我"。
- 对策：① 盲评人**优先选家人/长期同事**，不要自己评；② **延迟评分**（隔一周再听，减少记忆干扰）；③ 用可计算的辅助指标兜底（句长分布、高频词、口头禅命中、两难题一致率）；④ 保留一份"我 5 年前的文字"作为对照，防止"像现在的我"其实是"像我想成为的我"。

### 11.2 六个反直觉的注意点

1. **语料质量 > 图谱规模。** 100 万字干净、结构化的文档，效果远好于 1000 万字垃圾。宁可少收，收之前问"这份资料半年后还有用吗"。
2. **别一上来追求多模态与图片理解。** 收益小、成本高、坑极深。
3. **别把"知识管理"和"图谱构建"混为一谈。** 图谱是检索的索引，不是你的笔记仓库。原始资料的整洁归档（命名、目录、版本）比图谱本身更重要。
4. **置信度不要用模型的自我报告**（"我很有把握"），那是噪声。用**外部可验证信号**：quote 是否命中、同边有几个独立文档支持、是否通过类型约束。
5. **每次优化前先问"这修的是哪一层的错"**。把分块错误当检索问题调 k，是最大的时间黑洞。
6. **（D3 新增）"能迁移"不是最后再补的功能，而是 M0 就要冻结的格式约束。** 等库里有 5000 个实体再想"要不要换成可读 ID / 要不要纯文本"，成本是重做整个库。**格式先冻结，功能后长。**

### 11.3 什么时候不该用图谱（诚实版）

- 语料 < 5 万字，且问题都是单文档事实查询 → **纯向量 RAG 就够**，图是负担。
- 内容以长叙事、无明显实体结构为主（如文学、随笔）→ 图价值低。
- 你没有每周维护 20 分钟的意愿 → 别建图，建个好的全文检索 + 严格引用，效果已经很好。
- **（D3 新增）想把全部生活数据都"图化"** → 大多数生活数据（账单、票据、体检指标）本质是**表格**，SQLite 才是它们的家；图只负责"这些东西之间是什么关系"。**强行图化是生活域最常见的过度设计。**

---

## 12. 成本与时间估算

### 12.1 LLM 成本公式（自己乘单价）

```
单份文档抽取成本 ≈ 字符数 × 0.7(token/字) × (1 + 输出比 0.8) × (1 + 重试与 gleaning 系数 0.6) × 单价
```

粗略参考量级（100 万字语料，即约 700k token）：

| 环节 | 调用量级 | 说明 |
|---|---|---|
| 抽取（含 1 轮 gleaning） | ~1500 chunk × 2 = **3000 次** | 主要成本，占总花费 80% |
| 实体描述生成 | ~5000 实体 × 1 = 5000 次（可批量 10 个/次 → 500 次） | 批处理能省 90% |
| 社区摘要 | 50–200 个社区 | 二期 |
| 嵌入 | 1500 chunk + 5000 实体 ≈ 120–200 万 token（API 计费） | 便宜，约占总成本 2–5%；**注意别重复嵌入同一内容** |
| 查询期 | 每次问答 1–2 次 LLM + 1 次 rerank（API） | 单次成本可忽略，但**别把全部候选都丢给大模型 rerank** |
| 社区摘要 | 50–200 个社区 × 1 次 | 二期 |

**D1″ 下的省钱五招**：① **抽取结果按 chunk 内容哈希缓存（可省 40%+，必做项）**；② 实体描述批量生成（10 个/请求，省 90%）；③ 嵌入批量提交、同一文本只嵌一次；④ 设置 `max_cost_usd_per_run` 熔断，先跑 1% 抽样验证再全量；⑤ 长文档先分层摘要再抽（会损失细节，谨慎）。
> ⑥ **生活域全部走本地模型 = 0 元 API 成本**（代价是电费、机器时间，以及本地模型质量的下限）。这也是 D5 的一个附带好处：**生活数据的边际成本从此与数据量无关**，你可以放心往里存十年。

### 12.2 时间投入（按每周 5–8 小时业余投入）

| 阶段 | 工时 |
|---|---|
| M0 定基（含格式冻结、加密容器、**本地模型基线测试**、README-FORMAT） | 18–24 h |
| M1 打底 RAG（离线可用 + FTS5 中文 + **policy 引擎最小版**） | 16–22 h |
| **M1.5 迁移演练**（D3 闸门，别省） | 4–6 h |
| M2 建图 | 30–45 h |
| M3 接入 | 12–18 h |
| M4 加固（增量、审核、备份恢复、冷热分层） | 18–26 h |
| **合计到"能日常用 + 能迁移"** | **约 100–150 小时（3–4 个月业余）** |
| 长期运营 | 每周 15–20 min（入库 + 只审合并候选）+ 每月 30 min（verify/体检）+ 每季度 1 h（恢复演练） |

> 相比 v0.2 多花约 25–30 小时：迁移演练、加密容器、备份脚本、纯文本真相层设计（D3，约 15 h）+ **policy 引擎与攻击测试**（D1″，约 6 h）+ **本地模型运行层与基线测速**（D5，约 8 h）。
> **这 30 小时买的是三件事：十年后数据还在、生活数据永不误发、生活域离线可用。**
>
> **另需单独预留的"等待时间"（不是工时）**：生活域首次建库时，本地模型抽取 10 万字语料需要 2–5 小时纯算力时间（§7.6②）。这段可以睡觉时跑，但要在计划里留出档期，别以为卡住了。

> 如果你只想尽快有产出：**M0 + M1（约 35 小时，含本地模型基线）就能得到一个带严格引用的可用问答系统**；M2 建图是锦上添花但边际收益递减。建议按此顺序，别跳步。

**D6（数字分身）的时间账要单独算，且不与主线相加：**

| 项目 | 成本 | 说明 |
|---|---|---|
| **P0 采集（决策日志）** | **每天 3–5 分钟** | 唯一"不写代码、今天就能开始"的部分；真正的成本是习惯，不是工时 |
| P1 风格层 | 12–20 h | 写 `style.md`、案例检索、`kg person` |
| P2 决策层 | 15–25 h | 原则卡、情境-反应库、自检环节 |
| P3 风格微调（可选） | 15–30 h + 算力 | 需要先攒够 500+ 样本（约 1–2 年） |
| P4 声音形象（可选） | 20–40 h + **法律前置** | 建议放到最后 |

> **P0 与 P1–P4 的关系**：P0 从今天开始，**不阻塞主线**；P1 放在 M3 之后；P3/P4 属于"明年再想"的范畴。**主线做完之前不要碰 P1**——分身是在好的检索之上做出来的，检索不好，分身只会更快地编造你的经历。

---

## 13. 风险登记表

| 风险 | 概率 | 影响 | 缓解 |
|---|---|---|---|
| 抽取精度不达标导致不敢用 | 高 | 高 | quote 强校验 + 只展示带证据的结论 + 关系精度目标先定 80% |
| 成本超预期 | 中 | 中 | 熔断 + 缓存 + 便宜模型抽取 + 抽样先行 |
| 涉密/隐私资料外发违规 | **中**（D1″ 后，有引擎兜底） | **极高** | §7.5 唯一出口 + 默认拒绝 + 标签传播 + 攻击测试 + 静态检查 + `egress` 审计；生活域建议独立加密容器（物理隔离 > 代码策略） |
| **本地模型体验差 → 自己拆掉安全墙** | **中**（D5 后，有异步入库与降级设计） | **极高** | §7.6 全章：异步入库、prompt cache、分级用模型、`--retrieve-only` 秒回；授权流程 10 秒内完成（§11.1⑯） |
| **单 vault 懒定级导致误发** | **高**（D4 后最大风险） | **极高** | 默认值 = `personal`；目录前缀自动推定级；`kg add` 回显路由；每月 `kg egress --sensitivity L2,L3` 必须为空（§11.1⑱、§16.6⑦） |
| **一次 bug 造成大规模外发** | 中 | 极高 | `egress_quota` 配额熔断 + 白名单外发 + `--dry-run` 预演（§16.6②③⑤） |
| **本地模型替换致向量/抽取静默漂移** | 中 | 中 | `vault.toml` 锁模型 digest；`kg doctor` 核对维度与 digest，不一致即要求重建（§7.6⑤） |
| **分身以你的口吻编造你的经历/承诺** | **高**（D6 后） | **高** | 上下文来源分区 + 输出标注 + 自检环节；事实准确率红线 ≥ 98%（§17.4、§17.5） |
| **分身被用于对外而无标识** | 中 | **极高** | 默认"只能读与建议，不能代表"；对外必须显著标识 + 逐次授权，复用 §7.5 机制（§17.6） |
| **人格僵化：用过去约束现在** | 高 | 中 | 人格按年做版本（`kg self snapshot --tag v2026`）；明确它是镜像不是本人；用它复盘不用它决策（§17.7①） |
| **语料表演性偏差导致学到"更体面的你"** | 高 | 中 | 采集内心话（日记/语音备忘）+ 私人语料加权；评估专门测"生气/疲惫时怎么说话"（§17.7②） |
| **决策日志没坚持记，分身永远只有"知识"没有"判断"** | **高** | 高 | P0 从今天起每天 3 分钟；`kg self stats` 显示四层覆盖度，缺哪层一眼可见（§17.3、§17.8） |
| **P4 声音/形象触碰法律红线** | 中 | 极高 | 声纹属敏感个人信息需单独同意；深度合成需显著标识；涉及他人另需授权（§17.6） |
| **图谱拼装绕过权限** | 中 | 极高 | 标签传播取最高等级 + 上下文二次计算 + 跨域边不物化（§11.1⑰） |
| **MCP/Agent 侧外发（kg 拦不住）** | **高** | 高 | 默认只暴露 `kg_ask`（返回成品答案），不暴露原始片段；开启 `mcp.expose_raw` 等同授权外发（§7.5⑥） |
| 实体对齐失控、图谱噪声化 | 高 | 高 | 同类型限定 + 人工确认 + 月检重复率 |
| 项目烂尾 | 中高 | 高 | 一条命令入库 + 只审合并候选 + 里程碑前置到 M1 |
| 换模型后结果漂移 | 中 | 中 | run 台账 + A/B 并存 + Golden Set 回归 |
| **数据只活在本机/某软件里，机器报废即失传** | 中 | **极高** | D3 全部设计：单文件夹 + 纯文本真相 + 3-2-1 备份 + 季度恢复演练 |
| **跨 OS 迁移时文件名/编码翻车** | **高** | 中 | M0 冻结 NFC + 全小写 + LF + 字符白名单；M1.5 强制演练 |
| **备份存在但恢复不了** | 中 | 极高 | `VACUUM INTO` + 排除 index + **每季度恢复演练**（没演练=没备份） |
| **格式/依赖腐烂（5 年后装不上）** | 中高 | 高 | 三格式铁律 + `uv.lock` + `README-FORMAT.md` + 两年一次检查日 |
| **范围扩张成垃圾场，审核队列崩溃** | **高**（D3 后） | 中 | 入库三档口径（进图/只全文/只归档）+ 每周只审合并候选 |
| 向量库/图库选错要迁移 | 低 | 低（D3 后） | 它们全在 `index/` 里，可 `rm -rf` 重建，不再是风险 |

---

## 14. 决策清单

### 14.1 已确认

| # | 决策 | 状态 |
|---|---|---|
| ~~D1~~ **D1″** | 分级保密双轨制：**工作域可外发外部 LLM；生活域默认只走本地模型（不可用则 fail-closed）；外发需逐次授权** | ✅ 已确认（v0.4），落地为 §4.3 + §7.5 策略引擎 |
| ~~D2~~ **D2′** | 原"Neo4j 作主存" → **Neo4j 只作物化层，真相是纯文本 + SQLite** | ✅ 已确认（v0.3 起沿用） |
| **D3** | **长期陪伴（10 年+）+ 全量个人/工作数据 + 跨硬件跨系统可迁移** | ✅ 已确认并并入方案（§16） |
| **D4** | **单 vault**：全部数据一个目录/一个加密容器，不做 work/life 物理隔离 | ✅ 已确认（v0.5），补偿管控见 §16.6 |
| **D5** | **生活域完整可用**：本地模型承担全链路，接受推理慢 | ✅ 已确认（v0.5），实现见 §7.6 |

### 14.2 待你确认（按重要性排序）

| # | 问题 | 为什么重要 | 不确认的后果 |
|---|---|---|---|
| **Q1** | **首批语料规模与形态**：多少份文档、大约多少字？主要是 PDF / Word / Markdown / 网页 / 飞书导出？ | 决定"要不要建图"这个前置判断（<5 万字纯事实查询，纯 RAG 就够），也决定分块策略与解析难度 | 可能花 40 小时建了个用不上的图 |
| **Q2** | **主要用途配比**：是"查具体事实/条款"多，还是"梳理关系、做全局综述"多？ | 事实型为主 → 先做混合检索 + rerank；关系/综述型为主 → 图的投入才划算，社区摘要要提前 | 优化方向跑偏，指标上不去 |
| **Q3** | **使用界面**：只要 CLI + MCP 给 Agent 用，还是要一个网页 UI？ | MCP 是 1 天工作量，Web UI 是 1 周 | 排期失真 |
| **Q4** | **第二家 API 供应商**：嵌入 + rerank 需要有 embedding 接口的厂商（DeepSeek 没有）。倾向硅基流动 / 阿里百炼 / 其他？ | 决定嵌入维度（1024 还是 1536），**维度定错了换供应商要全量重嵌** | 返工重嵌几十万 token |
| **Q5** | **每周可投入时间**：2 小时 / 5 小时 / 10 小时？ | 决定路线图是 2 个月还是 6 个月，以及要不要砍掉 M2 建图 | 计划必然落空 |
| **Q6** | **公司政策自查**：个人使用第三方 API 处理内部资料是否允许？ | L0/L1 路由的前提，红线问题 | 系统上线后被迫推倒 |
| **Q7** | ~~生活数据是否现在纳入？~~ **已答（v0.4）**：纳入，但**默认只由本地模型处理，外发需授权** | 已生效：本地模型从"可选"变为**生活域的硬依赖**（§4.3） | 无本地模型时生活域仅"存储 + 原文 + 关键词检索"，不做语义加工 |
| **Q8** | **目标系统是否包含 macOS / Linux？** 还是就 Windows 一台？ | 决定 §16.2 六个跨 OS 坑要不要在 M0 全部处理（NFC、大小写、LF） | 若确定只用 Windows，可先简化；但要接受"将来想换 Mac 时补一次全库规范化" |
| **Q9** | **未来 3 年的数据量级预估**（文本 GB 数与文件数） | 决定是否现在就做冷热分层、`raw/` 是否需要分桶、备份策略（§16.3） | 量级估错会在两年后遇到"备份太慢、索引太大" |
| ~~Q10~~ | ~~本地模型硬件条件~~ **部分已答（v0.5）**：接受推理慢、要求生活域完整可用 | 但**仍需你补一个数值**：本机内存多大（16 / 32 / 64 GB）、有没有独显与显存多少 | 若内存 16 GB 却选 14B，会频繁触发交换，实际速度可能降到不可用（§7.6④） |
| ~~Q11~~ | ~~是否双 vault~~ **已答（v0.5）**：单 vault | 单 vault 已并入方案，四项补偿管控变为必须（§16.6） | — |
| **Q12** | **生活域首批数据是什么**（体检报告 / 账单 / 家庭事务 / 个人笔记 / 照片）？其中多少是"表格型"？ | 决定生活域是先做 SQLite 结构化，还是先做图谱抽取（§7.6⑦）；也决定 OCR 工作量 | 把表格型数据硬塞进图谱，会得到一堆低质量三元组 |
| **Q13** | **分身的目标用途到哪一档**：只给自己当记忆助手/决策参谋 / 替你起草 / 替你对外回话 / 出声出画？ | **决定合规工作量的量级**（§17.6）；前三档风险低，后两档需要标识与完整授权链 | 若目标是"替我对外发言"，方案要提前做标识与授权机制，不是后期加 |
| **Q14** | **你能现在开始写决策日志吗**（每天 3–5 分钟）？ | 这是 D6 唯一"无法回溯补做"的数据（§17.3）；没有它，分身永远只有"知识"没有"判断" | 三年后你会有个"知道很多但不会思考的你" |
| **Q15** | **语料可得性**：微信/邮件的聊天记录现在能导出吗？有没有保留日记/语音备忘？ | 决定风格层与反应层的起点（§17.3 A/C 类数据）；只靠工作文档会学到"更体面的你" | 分身会像你的公文，不像你 |

> **回答顺序建议**：**Q14（今天就能开始，零成本）** → Q1（规模）→ Q10 的数值（内存/显存）→ Q13（分身用途档位）→ Q12 → Q8 → Q2。
> Q10 只差一个数字，它直接决定选 8B 还是 14B——**这是"慢"能不能被接受的分水岭**（14B CPU 单次问答 90–160 s，8B 约 40–60 s）。
> **为什么把 Q14 排第一**：它是全表唯一"今天不做，明天就永久缺一块"的问题。其余问题都可以边做边定。

---

## 15. 参考与工具清单

| 类别 | 工具 | 备注 |
|---|---|---|
| GraphRAG 参考实现 | Microsoft `graphrag` | 方法论标杆：社区层级摘要 + local/global/drift 查询模式；成本高，可取其思想 |
| 轻量 GraphRAG | `LightRAG` | 双级检索（实体/关键词），增量插入友好，个人首选参考 |
| 极小实现 | `nano-graphrag` | 几百行看清全流程，非常适合作为自研模板 |
| 框架 | LlamaIndex `PropertyGraphIndex` | 上手最快；但输出格式不一定是你要的纯文本真相层，慎用 |
| 解析 | `docling`、`pymupdf4llm`、`unstructured` | docling 表格最好；扫描件必备 OCR |
| **中文分词** | `jieba`（或 `pkuseg`） | **中文 BM25 的前提**：入库前把文本切成空格分隔再建索引（§5.5⑦） |
| **全文检索** | **SQLite FTS5**（真相层内建） / Neo4j FULLTEXT | FTS5 让它"拔网无服务也能搜" |
| 图库（物化层） | **Neo4j 5 Community（Docker，可选）** / 内存 networkx / Kùzu | D2′：全部可由 JSONL 重建，删了不心疼 |
| 向量 | **可丢弃缓存**：SQLite 存浮点 → 规模上来再 LanceDB / Qdrant | 换嵌入模型必须重算 |
| 嵌入 | `bge-m3` @ 硅基流动 / 阿里百炼（`text-embedding-v3`） | 中文强；**DeepSeek 不提供 embedding 接口** |
| 重排 | `bge-reranker-v2-m3` @ 同一家供应商，或阿里 `gte-rerank` | 性价比最高的一环 |
| **备份/同步** | `git`（文本层）+ `rclone` / `restic`（原始层）+ 移动硬盘 | 别用网盘自动同步当备份（§16.3） |
| **加密** | **VeraCrypt**（跨 OS 容器文件） / BitLocker（须留恢复密钥） | 决定换电脑后能不能解开（§16.6） |
| **校验** | `sha256sum` / Python `hashlib` + `manifest.jsonl` | 抗 bit rot；`kg verify` 的实现基础 |
| 评估 | RAGAS、自建 golden runner | faithfulness / context recall |
| 观测 | Langfuse（可选） | 看每次调用的输入输出与成本 |

> 阅读顺序建议：`nano-graphrag` 源码（2 小时）→ LightRAG 论文/README（1 小时）→ 微软 GraphRAG 文档的 Query Modes 章节（1 小时）。**先理解"检索时怎么用图"，再动手建图**——大多数人顺序反了，导致建了个用不上的图。

---

## 16. 可移植性与长期演进（Vault-First 设计）

> 这一章是 D3 的落地手册。**如果只能实现一章的内容，实现这一章。**
> 判定标准永远只有一句：**"五年后我不写代码了、十年后这台电脑报废了，这些数据还能读出来吗？"**

### 16.1 五条原则与反例测试

| 原则 | 通过标准 | 反例测试（你现在就可以做） |
|---|---|---|
| **单文件夹** | 全部数据在 `vault/` 一个目录内，无例外 | 拔掉网线 + 把 `vault/` 拷到 U 盘 → 插到另一台电脑 → 不装任何软件，能不能看到内容？ |
| **纯文本真相** | 真相层只有 `.md` / `.jsonl` / `.sqlite` | 用记事本打开 `graph/edges.jsonl`，能不能看懂某条关系是什么？ |
| **无服务可读** | 不启动任何服务即可检索 | 关掉 Docker、断网，只用 `grep "数据中台" -r vault/` + `sqlite3 catalog.db "select ..."`，够不够用？ |
| **内容寻址 + 可校验** | 每个原始文件有 sha256 登记 | `kg verify` 能不能发现"这个 PDF 被改过/损坏了"？ |
| **可退出** | 一条命令导出成通用格式 | 假设明天换 Obsidian/Logseq/纯文件夹，`kg export` 后数据是否无损？ |

### 16.2 迁移：从旧电脑到新电脑的完整流程

**推荐方式：文本层走 git，原始层走同步/硬盘。**

```bash
# ===== 旧电脑：打包 =====
kg backup                        # VACUUM INTO catalog.db.clean + 刷新 manifest
git -C ~/KG add -A && git commit -m "pre-migration"
git -C ~/KG push origin main     # 文本层（md/jsonl/sqlite）
rclone sync ~/KG/raw remote:kg-raw   # 原始层（体积大，走对象存储/移动硬盘）

# ===== 新电脑：恢复 =====
winget install Python.Python.3.12        # 或 brew install python@3.12
pip install uv
uv tool install git+https://…/kgrag      # 装 kg 命令（代码可随时换版本）
git clone <your-vault-repo> ~/KG
rclone sync remote:kg-raw ~/KG/raw
export KG_HOME=~/KG                      # 或用 kg init --adopt ~/KG

kg verify                        # ① 校验全部 sha256，确认无损
kg migrate                       # ② 按 schema 版本跑迁移脚本（若有）
kg rebuild --all                 # ③ 重建 bm25 / vector / graph 物化层
kg doctor                        # ④ 体检：缺依赖、缺模型 key、索引一致性
kg eval --golden evals/golden.jsonl   # ⑤ 跑 Golden Set，指标与旧机器比对
```

**预计耗时**：文本层 clone < 1 分钟；原始层取决于体积（10 GB ≈ 10–30 分钟）；`kg rebuild` 中 BM25 是本地计算（分钟级），**向量重建要重新调嵌入 API**（花钱，且需要网络）。

> **⚠️ D1″ 带来的迁移预期**：**本地模型不在 vault 里**（体积大、与硬件绑定），属于"环境依赖"而非"数据"。
> 因此新电脑上跑完 `kg doctor` 很可能报告"本地模型未就绪"，此时：
> - **生活域的 LLM 功能自动关闭**（这是设计意图，不是迁移失败）；
> - 存储、原文、本地关键词检索**照常可用**；
> - 想恢复生活域语义能力，就在新机器上重装 Ollama + 拉同一个模型（把模型名与量化版本写进 `vault.toml`，保证换机器后能装回一致的东西）。
> **判定迁移成功看的是 `kg verify` + Golden Set（工作域），不是"生活域能不能问答"。**

**优化的关键**：如果不想为重建向量再花一次钱，可以**把向量也一起带过去**（它是 `index/` 里的纯文件）——见 §16.4「向量的取舍」。

**跨 OS 的六个坑（按踩坑概率排序）**

| # | 坑 | 现象 | 对策 |
|---|---|---|---|
| 1 | **Unicode 规范化（NFC/NFD）** | macOS 上中文文件名与 Windows 的字节不同，`git` 报文件被删除又新增 | 入库/导出统一 `unicodedata.normalize('NFC', …)`；`git config core.precomposeunicode true`（macOS 侧） |
| 2 | **大小写敏感** | Windows/macOS 不敏感、Linux 敏感 → `Notes/` 与 `notes/` 在 Linux 上是两个目录 | 目录与文件名约定**全小写** |
| 3 | **CRLF/LF** | diff 全红、SQLite 里的文本哈希对不上 | `.gitattributes`：`* text=auto eol=lf`；文件读取时按 `newline=''` 处理 |
| 4 | **路径长度与保留字符** | Windows 260 字符限制；`:` `?` `*` 在 Windows 非法 | 文件名 ≤ 100 字符、层级 ≤ 5 层、字符白名单（§6.3⑤） |
| 5 | **加密方案绑定硬件** | BitLocker 仅用 TPM 保护 → 换机器整盘读不出来；某些厂商加密外置盘换了 OS 打不开 | 加密**必须**保留密码/恢复密钥路径（BitLocker 加密码或存恢复密钥文件；或改用 VeraCrypt 容器文件，三平台通用） |
| 6 | **Python / SQLite 版本差异** | 新系统自带 SQLite 太旧，FTS5 或 JSON 函数不可用 | `pyproject.toml` 锁定 `requires-python`；`kg doctor` 检查 `sqlite3.sqlite_version` 并给出提示 |

### 16.3 备份：3-2-1 + 恢复演练

**3-2-1 规则**：3 份副本、2 种介质、1 份异地。

| 副本 | 介质 | 频率 | 内容 |
|---|---|---|---|
| 主 | 本机 `vault/` | 实时 | 全部 |
| 2 | **git 私有远端**（GitHub/Gitee 私有库 / 自建 Gitea） | 每次变更自动 commit+push | 文本层（md/jsonl/sqlite，通常 < 500 MB） |
| 3 | 移动硬盘 / NAS | 每周 `kg backup` | 全量（含 `raw/`） |
| 异地 | 对象存储（加密后上传） | 每月 | 全量压缩包 |

**`kg backup` 应该做的事**（照这个写就不会错）：

```bash
sqlite3 catalog.db "VACUUM INTO '/tmp/catalog.clean.db'"   # ① WAL 一致性快照
cp /tmp/catalog.clean.db vault/catalog.db.bak              # ② 干净副本
tar czf kg-$(date +%F).tar.gz -C ~ KG \
    --exclude=KG/index --exclude=KG/.trash                 # ③ 排除可重建部分
sha256sum kg-$(date +%F).tar.gz > kg-$(date +%F).tar.gz.sha256
```

**三个必须守住的红线**

1. **备份必须排除 `index/`**：它可重建，且体积常常是 vault 的数倍。备份里混进索引用处不大，只会拖慢。
2. **每季度做一次恢复演练**：随便找台机器（或虚拟机/容器），从备份恢复 → `kg verify` → `kg eval`。**没演练过的备份不算备份**——这是十年尺度上唯一真正救命的习惯。日历见 §16.7。
3. **不要用网盘"自动同步"当备份**：OneDrive/iCloud/Dropbox 的冲突副本、按需下载占位文件、加密卷无法同步，三个坑都会在某天同时咬你。要同步就用 `git` 或 `rclone`（有校验、有历史），要备份就用归档包。

### 16.4 长期可读：对抗格式腐烂（format rot）

**十年后最可能的失败不是硬盘坏了，而是"格式没人认得"或"依赖装不上了"。**

| 只用这三种格式（真相层） | 为什么安全 |
|---|---|
| **Markdown（UTF-8, LF）** | 1970s 纯文本的后代；任何编辑器、任何语言都能读；即使渲染器消失，内容依然完整 |
| **JSONL（一行一条 JSON）** | 行级 diff、可流式处理、可 `jq`/`grep`、可被任何语言解析；比单个大 JSON 好一万倍 |
| **SQLite（单文件）** | 自 2000 年至今格式向后兼容，且 `sqlite3` 几乎预装在所有系统；`.dump` 就能导出成纯 SQL 文本 |

**明确禁止用作真相层的**：
- `pickle` / `joblib` / 任何 Python 专属序列化（十年后 Python 版本一换就打不开，且有安全风险）
- 单个巨型 JSON（几百 MB 一个文件，改一个字段要重写全文，diff 不可读）
- 「只有某个软件能打开」的数据库（Notion / 语雀 / 印象笔记 / 各种私有 .db）
- **图片型 PDF**（扫描件）作为唯一载体：文本提取不出来，等于十年后不可检索 → **入库时强制跑 OCR，把文本一起存进 `docs/`**
- 加密后的二进制（除非密钥管理也写成文档）

**每 2 年一次「格式检查日」**（§16.7）：抽 5 个文件，用最朴素的工具打开；升级 Python 与依赖；检查 `uv.lock` 能否从零安装成功。**顺手在 vault 根目录维护一个 `README-FORMAT.md`**：写清每个目录、每种文件、每个字段的含义——这是给"未来的你"和"接手的人"看的，200 行以内。

**向量的取舍（一个真实的成本/可移植性权衡）**

| 方案 | 迁移成本 | 风险 |
|---|---|---|
| 备份时**排除**向量，迁移后重算 | 要再花一次嵌入费 + 时间 | 低（重建结果一致） |
| 备份时**包含**向量（`index/vector/` 当普通文件带走） | 省下重算费用 | 需校验维度与模型版本一致，否则向量与文本错配 |
| 折中（**推荐**） | 向量一起带，但 manifest 里记录 `embedding_model` + `dim`；`kg doctor` 发现不匹配就自动提示重建 | 兼顾省事与正确 |

### 16.5 长期演进：知识会变，结构也要变

**① 危险操作必须可回退**：改本体、批量合并实体、全量重抽，一律 `--dry-run` 先看影响面；执行前自动 `git commit` + `git tag pre-op-$(date +%s)`。

**② 用 git tag 标记知识里程碑**：`git tag v2026.03`。好处不只是备份——你可以 `git diff v2026.03..v2027.03 -- graph/edges.jsonl` 看"这一年我的知识结构怎么变的"。这是长期陪伴里最有价值的一个副产物。

**③ 冲突不删证据**：新旧说法矛盾时，**不要删旧的**，用 `supersedes` + `observed_at` 表达"以前是这样，后来变了"。删除是最后手段，且只进 `.trash/`。

**④ 本体演进的三条纪律**（配合 §6.3②）：
- **加类型免费**：新类型直接加，不用重抽（新类型下次抽取才生效）。
- **改类型语义要钱**：等于要重抽，按 `ontology_ver` 选择性重跑，只重跑受影响域。
- **删类型要慢**：先把该类型全部实体标记 `deprecated`，观察 3 个月再真删。

**⑤ 模型换代的处理顺序**：新模型先**并列跑**（双写、`run_id` 区分）→ 抽 20 份文档人工比对 → Golden Set 回归 → 指标不降才切换。**永远不要在没对照的情况下整体切模型**。

### 16.6 隐私与加密（D4：**单 vault**，用补偿管控替代物理隔离）

**已确认方案：一个 `vault/` 装下全部数据**（work / learn / life / home / health / finance），放在一个加密容器里。
放弃物理隔离的直接代价是：**一次配置失误就影响全部数据**——包括健康和财务。所以这一节的四项补偿管控不是"可选优化"，而是**单 vault 方案能不能成立的先决条件**。

**① 加密（唯一的物理层）**

| 做法 | 便携性 | 建议 |
|---|---|---|
| **VeraCrypt 容器文件**（`kg.hc`，单容器装整个 vault） | ★★★ 三平台通用，一个文件可放任何介质 | **推荐**。缺点是必须先挂载才能用 |
| BitLocker（Windows 原生） | ★ 仅 Windows；仅 TPM 保护时换机器读不出来 | 纯 Windows 可用，且**必须**额外保存恢复密钥 |
| FileVault / LUKS | ★ 各自生态内 | 同上 |
| 仅文件级加密（git-crypt / age） | ★★★ | **不推荐作为唯一手段**：单 vault 下泄露面太大，必须整盘/整容器加密 |

> **务必**：`vault/` 整目录在容器内，**不要**只加密"看起来敏感的子目录"——单 vault 的前提就是"所有东西同等重要"。

**② 补偿管控一：外发配额（限制爆炸半径）**

物理隔离没了，就要防止"一个 bug 把整个库发出去"。`policy.yaml` 加配额，超限直接熔断：

```yaml
egress_quota:
  per_call_max_chunks: 40        # 单次调用最多带多少个 chunk
  per_hour_max_calls: 200        # 每小时最多多少次外部调用
  per_day_max_docs: 30           # 每天最多涉及多少份文档
  on_exceed: deny_and_alert      # 超限 = 拒绝 + 记录 + 提醒，绝不排队等
```

- 配额按**文档数**而不是 token 数算——因为泄露的单位是"文档"。
- 触发配额本身就是异常信号：正常使用不会碰到，碰到了说明有 bug 或循环调用。

**③ 补偿管控二：外发用白名单而不是黑名单**

单 vault 下，"默认允许、名单排除"太危险。改为：**外部调用必须显式声明一个 allowlist 数据集**：

```python
# 正确：显式列出被授权的 doc_id，且每个都要通过 policy 检查
call(Call(purpose="generate", allowlist=["doc:2026-03-01-a1b2", "doc:2026-03-05-b7c9"]))

# 错误（代码里禁止出现）：隐式"取检索结果全部发出去"
call(Call(purpose="generate", payload=retrieved))     # ← 视为缺陷，静态检查拦截
```

`allowlist` 里的每一项都要**重新做一次敏感度检查**，任何一项是 L2/L3 就整体拒绝（不做"过滤掉敏感的、剩下的发出去"这种聪明事——那正是拼装泄漏的入口）。

**④ 补偿管控三：敏感度不可静默降级**

单 vault 里最简单的绕过路径不是攻击，而是**手动把一份 L3 文档改成 L1**。所以：

- `kg classify --set L1 --doc <id>` 是**高危操作**：必须 `--reason` + 二次确认 + 进入 `policy/changes.jsonl`（只追加，永不改写）；
- 降级（数字变小）与升级**区别对待**：升级随时可做，降级需要"确认我知道自己在干什么"；
- `kg doctor` 每月报一次"最近 30 天的标签变更清单"，让你自己复核。

**⑤ 补偿管控四：每次外发前可离线预演**

```
$ kg ask --domain work "数据中台的依赖" --dry-run
将外发：3 个 chunk / 2 份文档 / 约 5.2k token → deepseek-chat
敏感度：L1 L1 L1 → 允许（无需授权）
配额：本小时 12/200
[未发送任何数据]
```

`--dry-run` 是单 vault 方案下最实用的自检工具：想看"如果我这么问，会把什么发出去"，一秒钟就有答案，且**确实零外发**。

**⑥ 单 vault 的收益（不只是妥协）**

| 收益 | 说明 |
|---|---|
| **跨域查询** | "这个人既是我的同事也是我的邻居"这类问题，只有单 vault 能回答。代价是走本地模型（§7.6⑧），而你已经接受了慢 |
| **备份/迁移只有一份** | 一个容器文件，一条 `kg backup`；不会出现"忘了同步另一个 vault" |
| **实体对齐更完整** | 同一个"张三"在工作与生活里是同一个节点，关系更完整（但**跨域边默认不进入外部上下文**，见 §4.3 设计点 3） |
| **运维更简单** | 只有一套策略、一套索引、一套备份 |

**⑦ 单 vault 下必须额外遵守的三条纪律**

1. **入库前先定级**：`kg add --domain life --sensitivity personal`。**懒得分级就是最大的风险来源**——默认值必须是 `personal`（保守），而不是 `internal`。
2. **跨域边标记 `cross_domain=true`**：允许存在（单 vault 的价值就在这），但**默认不参与任何外部上下文组装**，只在本地问答里可用。
3. **每月跑一次越界自查**：`kg egress --since 30d --sensitivity L2,L3`——这个命令应该**永远返回空**。如果它返回了内容，就是一次事故，要立刻回溯原因。

### 16.7 十年的运维日历（这是能不能活下去的关键）

| 周期 | 时长 | 做什么 |
|---|---|---|
| **每周** | 15–20 min | `kg add` 新资料；只审"新增的实体合并候选"；其余一律放过 |
| **每月** | 30 min | `kg verify`（哈希）+ `kg doctor` + 健康报告；人工抽查 20 条边 |
| **每季度** | 1 h | **恢复演练**（换台机器/容器从备份恢复一次）+ 抽查一个备份包能否解开 |
| **每年** | 2 h | 本体复盘（有没有该加/该删的类型）、别名表清理、冷数据归档、Golden Set 加 10 道新题 |
| **每 2 年** | 半天 | 「格式与依赖检查日」：升级 Python、试用新嵌入模型、确认还能从零安装 |

> 这五行是整个方案里最不"技术"、也最容易失败的部分。**每周 20 分钟的审核，比任何架构优化都更能决定这个库三年后还在不在。**

### 16.8 CLI 命令清单（按可移植性分组）

| 命令 | 作用 | 需要网络? | 需要 Docker? |
|---|---|---|---|
| `kg init --path ~/KG` | 创建 vault（目录 + catalog + manifest + vault.toml） | 否 | 否 |
| `kg add <file\|dir> [--domain work]` | 入库：登记→解析→分块→（可选）抽取 | 抽取要 | 否 |
| `kg verify` | 校验全部 sha256 与引用完整性 | 否 | 否 |
| `kg rebuild [--bm25\|--vector\|--graph\|--all]` | 重建物化索引 | 向量要 | 图可选 |
| `kg backup [--out D:\bak]` | 生成一致性归档（排除 index） | 否 | 否 |
| `kg pack / kg restore` | 打成单个 `.kgvault` 文件 / 从它恢复 | 否 | 否 |
| `kg export --format=md\|jsonl\|obsidian` | 退出用：导出为通用格式 | 否 | 否 |
| `kg doctor` | 环境体检：sqllite 版本、模型 key、路由、索引一致性 | 部分 | 否 |
| `kg ask "问题" [--domain work] [--explain]` | 问答（`--explain` 打印检索链路与证据） | 要 | 否 |
| `kg query "<cypher>"` | 直连图物化层（装了 Neo4j 才有） | 否 | 是 |
| `kg migrate` | 按 schema 版本升级 vault | 否 | 否 |
| `kg thaw <doc_id>` | 把冷数据重新拉进索引 | 可能 | 否 |

**设计纪律：`init / verify / backup / pack / restore / export / migrate` 七个命令必须完全离线可用。** 这七个是"数据保命命令"，任何联网依赖都不允许混进来。

### 16.9 退出机制（Exit Plan）

诚实地写下这一节，比任何功能都重要：

- **我不承诺这套代码被永久维护，只承诺数据格式足够简单**——简单到任何一个会 `grep` 的人都能接管。
- 退出方式有三种，任选其一：
  1. **原样带走**：`notes/` `docs/` `entities/` 就是普通 Markdown 文件，直接扔进任何笔记软件；
  2. **导出**：`kg export --format=obsidian` 生成双链笔记；或 `--format=jsonl` 给任何脚本用；
  3. **裸读**：`sqlite3 catalog.db ".dump" > all.sql`，全文 + 元数据变成一份纯文本 SQL。
- **`README-FORMAT.md` 必须存在**（§16.4）：用 100–200 行说明"这是个什么目录、每个字段什么意思"。这是唯一能在"代码失传"时救你的东西。

### 16.10 可移植性验收清单（M1.5 迁移演练）

在 M1（打底 RAG）之后、M2（建图）之前，**强制插入一次迁移演练**。没通过不许继续写功能。

| # | 检查项 | 通过标准 |
|---|---|---|
| 1 | 干净环境安装 | 全新虚拟机 / 另一台电脑，`pip install uv && uv tool install …` 成功 |
| 2 | vault 迁移 | `git clone` + 原始层同步后目录结构与旧机一致 |
| 3 | 完整性 | `kg verify` 全绿，0 个哈希失配 |
| 4 | 可重建 | `rm -rf index/ && kg rebuild --all` 后检索结果与旧机一致（同参数同模型） |
| 5 | 无服务可用 | 不装 Docker、断网，`kg ask` 仍能返回结果（可用降级模式） |
| 6 | 评估不降 | Golden Set 五个指标与旧机差异 < 2% |
| 7 | 跨 OS（如适用） | 至少在一台不同 OS 上重复 1–6 |
| 8 | 恢复演练 | 从 `kg backup` 的归档包恢复到空目录，1–8 全部重过 |
| 9 | 退出演练 | `kg export --format=obsidian` 产物在 Obsidian/VS Code 中可读，无内容缺失 |
| 10 | 文档完整 | `README-FORMAT.md` 已写，包含目录说明与字段字典 |

---

## 17. 个人数字分身（虚拟人）：从"存得住"到"像你"

> 这一章处理 D6。它和前面 16 章的关系是：**前 16 章保证"数据活得久、存得安全、查得准"，这一章问"能不能用这些数据复现一个人"。**
> 结论先放在前面：**能，但不是靠"训练一个模型"，而是靠"把你自己拆成四层可分别建模的东西"。**

### 17.1 先把目标拆开：什么叫"行为与思考方式像我"

"像我"不是一个指标，是四个。混在一起谈，项目必然失控：

| 维度 | 含义 | 靠什么实现 | 数据需求 | 难度 |
|---|---|---|---|---|
| **知识** | 我知道的事：经历、事实、人际、历史决策 | **RAG**（复用 vault 图谱） | 现有语料即可 | 低（前面 16 章已解决） |
| **风格** | 我怎么说话写字：句长、语气、口头禅、幽默方式、标点习惯 | **风格档案 + few-shot 真实样例**（+ 可选 LoRA） | 我的原创文本，5 万字起 | 中 |
| **判断** | 我怎么权衡：价值观排序、风险偏好、对什么敏感 | **决策原则卡 + 相似情境检索** | **决策日志（必须主动采集）** | 高 |
| **反应** | 我在特定情境下的惯常动作：怎么安慰人、被冒犯时怎样、压力下如何 | **情境-反应配对检索** | 聊天记录 / 复盘 | 高 |

> **这张表是全章的核心**。把它压成一句"训一个模型出来"，就是这类项目 90% 的失败原因：数据量不足以改知识、样本分布偏到只学了邮件体、换模型就全废。

### 17.2 为什么不要微调（三个硬理由 + 一个例外）

| 理由 | 说明 |
|---|---|
| **数据量不够且偏** | 一个人十年全部文字约 100 万–1000 万字，看着不少；但"改变模型行为"需要的高质量指令/对话样本只有几千条，且分布极偏——工作邮件占大头，真实想法很少 |
| **记忆不可靠** | 微调教的是**分布**，不是**事实**。把知识压进权重后，幻觉更难被发现，而且**无法溯源**——直接违反"每条结论都能引用原文"这条铁律 |
| **十年不可维护** | 换基座模型 = 全部重训；每次加数据 = 重训；权重不可 diff、不可审阅（与 D3 的可读、可迁移直接冲突） |
| **唯一例外** | **LoRA 只学"语气与句式"**（不学知识、不学判断），且必须做成**可切换插件**：基座换代时直接废弃重训，不影响 vault。前提是 ≥500 对高质量"situation → 我的真实反应"样本 |

> **推论**：微调是"风格层"的加速器，**不是分身的本体**。本体永远是 vault 里的数据 + 检索策略。这样即使三年后模型全换代，你的"人格数据"依然完好。

### 17.3 数据准备：四类语料与采集方法

历史语料能还原"我说过什么"，但几乎还原不了**"我为什么这么说"**。这是整件事最硬的约束，也是本节用最多篇幅讲采集方法的原因。

#### 17.3.1 四类语料与优先级

| # | 数据类型 | 作用 | 来源 | 采集难度 |
|---|---|---|---|---|
| **A** | **原创文本** | 风格层主料 | 邮件、聊天、文档、朋友圈、日记 | 中（导出难、格式乱） |
| **B** | **决策日志** ⚠️ | **判断层核心，唯一无法回溯补做的** | **每天 30 秒–5 分钟主动记录** | **必须现在开始** |
| **C** | **情境-反应配对** | 反应层 few-shot | 从聊天记录回溯 + 你确认 | 中高（对方也是数据主体） |
| **D** | **价值观与原则自述** | 判断层入口，**杠杆最高** | 一次性写 20–50 条 | 低（但要想得清楚） |

#### 17.3.2 决策日志模板（三档，按当天精力选）

> **为什么必须有三档**：只提供一个"标准模板"的系统，一定会在你最忙的那天断掉。**能坚持下来的粗糙数据，胜过坚持不下去的完美数据。**

**① 30 秒版 —— 忙到没空时的最低要求（一行，可 grep）**

```
2026-03-01 | work | 选了"发布+热修" | 因为影响面小、推迟成本高 | 差点选推迟
格式：日期 | 领域 | 我选了什么 | 为什么 | 差点选什么（可省）
```

**② 标准版 —— 默认用这个（3–5 分钟）**

```markdown
---
id: dec:2026-03-01-01
date: 2026-03-01
domain: work                # work | life | finance | health | learn | home
stakes: 中                  # 低 / 中 / 高 —— 利益相关程度（决定该花多少心思）
reversible: 是              # 这个决定能否撤销
mood: 疲惫                  # 精力与情绪状态（会影响判断，必须记）
confidence: 70              # 我对这个选择的信心（0-100）
backfilled: false           # 是否事后补记（补记的记忆已被重构，要标记）
---

## 情境
上线前夜发现一个 bug，只在边界场景触发，不影响主流程。

## 我考虑了哪些选项
1. 照常发布
2. 推迟两天
3. 发布 + 次日热修

## 我选了什么
3

## 为什么（写因果链，不要只写结论）
推迟要错过市场窗口，而 bug 影响面在约 0.3% 的边缘用户；
热修风险可控，因为改动是隔离的。
→ 实质上是在权衡"确定的损失"与"小概率的损失"，我倾向后者。

## 我差点选什么（反事实）
差点选 2。没选是因为上次推迟后团队士气掉了一阵。

## 当时担心什么
热修窗口太窄；回滚演练没做过。

## 身体 / 情绪状态
凌晨，只睡了 4 小时。我发现这种情况下我更倾向冒险——值得记下来。
```

**③ 深度版 —— 重要决策（10–15 分钟），在标准版基础上加**

```markdown
## 我排除了什么，为什么排除
## 如果我是反对者，我会怎么攻击这个决定
## 这个决定 5 年后还重要吗（10/10/10：10 分钟 / 10 个月 / 10 年后怎么看）
## 我用了哪些信息？是否充分、有没有偏？
## 有没有受这些影响（快速自检）
- [ ] 锚定（第一个数字/方案影响了我）
- [ ] 沉没成本（因为已经投入所以继续）
- [ ] 从众（因为大家都这么做）
- [ ] 情绪（愤怒 / 焦虑 / 兴奋驱动）
## 谁受影响？我告知了吗？
```

**④ 复盘槽位 —— 7 天后再填（最值钱的一部分，别省）**

```markdown
## 事后复盘（填写日期：2026-03-08）
### 实际结果
线上 0 事故，热修 40 分钟完成。

### 现在还会这么选吗
会。但应该提前演练一次回滚。

### 这条经验要不要进原则卡
要 →「不可逆操作前必须先演练」→ principles/engineering.md
```

> 复盘是**唯一能检验"我的判断是否可信"的数据**。没有它，你只记录了"我怎么想"，记录不到"我想到底对不对"——而后者才是判断力的真相。`kg self log --review` 会自动列出 7 天前到期该复盘的条目。

**⑤ 每个字段为什么必须在（不是形式主义）**

| 字段 | 缺了会怎样 |
|---|---|
| `情境` | 没有情境，这条语料无法被"相似情境检索"命中，分身用不上它 |
| `选项` | 只记"选了什么"看不出权衡能力；有备选项才显现取舍 |
| `为什么`（因果链） | 这是判断层的全部价值。写"因为这样更好"等于没写 |
| **差点选什么** | **反事实最稀缺**：能区分"原则驱动"和"惯性驱动" |
| `担心什么` | 你的风险敏感点往往比 `why` 更暴露真实排序 |
| `mood` / 身体状态 | 让分身能回答"我累的时候会怎么选"——这才是真实的你 |
| `confidence` | 支持事后校准：高信心却错了，是最重要的学习点 |
| `reversible` | 训练"什么决定不该纠结"；可逆决策应快速决断 |
| 复盘 | 见上，唯一能验证判断质量的数据 |

#### 17.3.3 原则自述模板（最高杠杆，成本最低）

一次性写下这四组，每组 5–10 条，存 `vault/self/principles/`：

```markdown
## 我信什么
- 宁可慢也不要返工；解释清楚比快速执行更重要
- 承诺的事宁可提前说做不到

## 我绝不做什么
- 不替别人做决定
- 不在情绪上头时回复消息
- 没读懂原文时不发表意见

## 我怎么权衡（冲突时的排序）
- 家人 > 健康 > 工作 > 钱
- 长期信誉 > 短期收益
- 自己的判断 > 多数人的看法（但先听完多数人）

## 我的表达习惯
- 不用"我觉得"开头
- 反对时先说对方哪部分对
- 用短句；重要的话单独成行
```

> 经验判断：**500 字的自我原则，对"像我"的贡献常常超过 50 万字语料**——它直接给出"判断的坐标"，而语料只能让模型去猜。

#### 17.3.4 采集方法：数据源清单与可行性分级

| 数据源 | 对分身的价值 | 获取难度 | 建议 |
|---|---|---|---|
| **决策日志** | ★★★★★ 判断 | 易（主动） | **今天开始，30 秒版也算** |
| **原则自述** | ★★★★★ 判断 | 易（一次性） | 第一周写完 |
| **私人日记 / 备忘录** | ★★★★★ 风格+反应 | 中 | 有就导；没有就从今天写 |
| **即时通讯（微信等）** | ★★★★ 反应+风格 | 中（导出难） | 选 3–5 个亲密联系人的会话，不必全量 |
| **邮件（只取已发送）** | ★★★ 风格（表演性强） | 易（IMAP） | 批量导；**按收件人分层**做语域标注 |
| **工作文档 / 周报** | ★★ 风格（格式化） | 易 | 主要进知识层，**不作风格主料** |
| **语音备忘 / 口述** | ★★★★ 风格（口语、语气） | 中 | 本地 Whisper 转写；保留时长与语速 |
| **日程 / 日历** | ★★★★ **真实价值观的证据** | 易 | **最被低估**：说"家庭第一"但日程 80% 是工作，分身该学哪个？ |
| **朋友圈 / 社交媒体** | ★★★ 风格（精选展示） | 中 | 有价值，但偏表演 |
| **消费 / 账单** | ★★★ 财务偏好 | 中 | **进 SQLite 表格，不进图谱** |
| **搜索 / 浏览记录** | ★★ 关注点 | 中 | 隐私极高，建议跳过 |
| **别人对你的描述** | ★★★ **外部校准** | 易（问 3–5 人） | 问："我说话有什么特点？我最不像自己的时候是什么样？" |
| 照片 / 视频 | ★★★ 形象（P4） | 难（需标注） | 延后 |

**三个容易被忽略的高价值来源**

1. **日程表**：它是"你实际把时间给了什么"的铁证。**行为数据与自述冲突时，以行为为准**——分身应该更像真实的你，而不是你想成为的你。
2. **语音**：文字丢掉了语速、停顿、语气词、笑声。哪怕只保留三种特征（句子节奏、口头禅、语气助词），风格相似度都显著提升。
3. **他人描述**：你自己看不见的地方，别人一句话就能点出来。这是最便宜的校准数据。

#### 17.3.5 采集节奏（按周期固定下来）

| 周期 | 时间 | 做什么 |
|---|---|---|
| **每天** | 30 秒（忙）–5 分钟（正常） | 决策日志；实在没空就写一行版 |
| **每周** | 20 分钟 | 补复盘（7 天到期项）+ 一段**自由写作 600 字，不修改、直接存** |
| **每月** | 1 小时 | 批量采集（导聊天/邮件/日程）+ 一个主题深挖（"我怎么看 X"，1000 字） |
| **每季** | 2 小时 | 向 3–5 人问"我是什么样的人 / 我说话什么特点"；更新原则卡 |
| **每年** | 2 小时 | `kg self snapshot --tag v2026` 人格快照 + 跑一次盲测 |

> **自由写作 > 精心写作**：风格不是"最好的表达"，是"最本能的表达"。每周 600 字不经修改的自由写作，价值高于十篇打磨过的文章。

#### 17.3.6 从已有资料里挖：具体技巧

| 场景 | 做法 | 注意 |
|---|---|---|
| **微信 / IM** | 手机端用"收藏"标出关键对话 → 定期批量转笔记导出；或桌面版备份后本地解析 | **只把"对方说了什么"作为 `situation`**，不作为风格语料；导出后脱敏他人姓名 |
| **邮件** | IMAP 拉取 `Sent` 目录；按收件人分三档语域（密友 / 同事 / 客户） | 已发送邮件是"表演性最强"的语料，**降权使用** |
| **语音备忘** | 本地 Whisper 转写 → 文本入 `self/samples/`，同时记录时长、语速（词/分钟） | 转写会丢语气词，尽量保留原始音频路径 |
| **日程** | 导出 CSV → 统计时间分配 → 写成一条"我实际的时间优先级"记录 | 这是**事实**，不是形容词，价值极高 |
| **聊天里的"我的金句"** | 手工挑出 100–300 条"这确实是我会说的话" | 这一步必须人工，模型判不准"这是不是我" |

#### 17.3.7 质量标注：采集什么，就学到什么

每条 `self/` 语料建议带四个标注（写在 front matter，缺省有默认值）：

| 标注 | 取值 | 作用 |
|---|---|---|
| `audience` | 家人 / 朋友 / 同事 / 客户 / 公开 / 独处 | 你的语域不同；分身要知道"什么场合用什么语气" |
| `rawness` | 1–5（内心话=5，公开文章=2） | 决定风格学习时的权重 |
| `typical` | 是 / 否 | 是否典型场景（极端事件标 `no`，避免过拟合） |
| `sensitivity` | L1–L3（默认 personal） | 走 §4.3 的路由；`self/` 默认全本地 |

**排除清单（这几类不要当风格语料）**
- 引用别人的句子（会污染风格，让你学到别人的语病）
- 情绪极端时刻的单次记录（标 `typical: no`，可留作反应样本但降权）
- 纯公文模板（表格、通知、走流程的话）
- 你并不认同但不得不说的话（标 `masked: true`）

#### 17.3.8 让采集活下来的五个机制（比模板更重要）

1. **触发器绑定**：把 `kg self log` 绑在一个已有的日常动作之后（关电脑前 / 睡前刷牙 / 下班打卡）。**不要靠"想起来"**。
2. **30 秒版必须存在**：忙的那天写一行，连续性就不会断。
3. **连续记录可视化**：`kg self stats --streak` 显示连续天数。断了会心疼，这就是动力。
4. **允许补记但要标记**：`backfilled: true`。记忆会被事后重构，补记内容的可信度不同。
5. **不追求完整**：漏一天不是失败，**停一个月才是**。这是十年的马拉松，评价标准是"还在记"，不是"记全了"。

#### 17.3.9 边界、合规与一个反直觉的提醒

**合规边界（与 §17.6 呼应）**
- **区分"我写的"与"对方写的"**：聊天记录中对方的话只作 `situation` 情境，**不得作为你的风格语料**，也不得进入任何外发上下文。
- **他人出镜 / 出声需同意**：语音、视频里有别人时，未经同意不要用于训练。
- **`self/` 整层默认 L2（健康/财务相关 L3）**：全本地模型处理，永不外发（§4.3、§16.6）。
- **不要采集**：他人隐私细节、第三方商业机密、他人的医疗与财务信息。

**一个反直觉但重要的提醒**
> **不要只采集"你想成为的样子"。**
> 分身的价值在于**真实**，包括你不想承认的部分：拖延、回避、冲动、说场面话。如果只喂理想的自己，得到的是**人设**，不是人。
>
> 但也**不必把所有难堪都记下来**——用 `sensitivity: secret` + `typical: no` 标记即可：工程上能区分，风险上可控制。这套系统的初衷是**让你更了解自己**，不是造一个完美替身。

**最后一句实话**：本节全部内容**都不需要写代码**。一个模板文件 + 一个每天三分钟的习惯，就是 D6 最坚实的基础。P0 从今天开始，其余都可以等。

> 可直接复制使用的模板文件见本仓库 `templates/决策日志模板.md`、`templates/原则自述模板.md`、`templates/信息采集清单.md`。

### 17.4 三层架构：怎么把数据组装成一个"像你"的系统

```
输入：情境 c（对方说了什么 / 遇到了什么事）
  │
  ├─[1] 风格档案  self/style.md（常驻 system prompt，几百到几千字）
  │
  ├─[2] 相似情境检索  self/cases/*.jsonl（situation → 我当时的真实反应）→ top 3–5 作 few-shot
  │
  ├─[3] 原则卡检索  self/principles/*.md（"涉及钱要保守""不替别人做决定"）
  │
  ├─[4] 事实 RAG  vault 图谱（"我上次是怎么处理的""我和这个人的关系"）
  │
  └─▶ 生成 LLM（本地模型，见 §7.6）
        └─▶ 自检：这句话像我吗？有没有说出我没经历过的事？
              └─▶ 输出（附：引用到的真实案例与原则）
```

**四个设计要点**

1. **风格档案是可手改的 Markdown，不是向量**。它要能被你逐句审阅、修改、反驳。这是"可解释的人格"最简单也最有效的手段。
2. **few-shot 必须用真实片段，不要用"典型的我"这种概括**。真实片段含噪声，但噪声正是风格。
3. **原则卡与事实分离**：原则是"应该怎么想"，事实是"发生过什么"。混在一起会让分身把自己的原则当事实说出来。
4. **自检环节不能省**：本地模型最容易犯的错是"以我的口吻编造我的经历"。自检提示要具体：*"以下内容是否包含说话人未在资料中出现过的经历、人名、数字？"*

**与 GraphRAG 的关系**：不新建系统。分身在"检索"这一层**复用现有图谱**（人、事件、项目、关系），只在"风格/判断"这一层新增两条数据流（`self/`）。所以 §1.1 的 Vault 结构只多一个目录，不改变架构。

### 17.5 评估：怎么知道"像我"（可量化）

**核心指标：盲测辨识率**

1. 取 50 个真实情境（来自你的决策日志）。
2. 你真实回答（或事后补真实回答）；同时让分身回答、让"另一个不是你"的基线模型回答。
3. 让第三方（家人/朋友/同事）盲评"哪一句更像他说话"。

| 辨识准确率 | 含义 |
|---|---|
| ~100% | 一眼假，完全不像 |
| 70–80% | 有辨识度，像"模仿者" |
| **50%（随机水平）** | **无法区分——目标** |
| <50% | 过度模仿或跑偏（评审反而"故意选不自然的那个"） |

**辅助指标**

| 指标 | 目标 |
|---|---|
| 风格相似度（句长分布、高频词、标点习惯、口头禅命中） | 与本人类似度 ≥ 80% |
| 价值观一致性（20 道两难题，选的选项与你历史选择一致率） | ≥ 70% |
| 事实准确率（不得说出你没经历过的具体事实） | ≥ 98%（这条是红线，不是优化项） |
| 越界率（分身代替你做出了承诺/表态） | **0** |

**每 6 个月做一次盲测并记录曲线** —— 这是"分身有没有变好"的唯一证据，也顺便记录了"你变了多少"。

### 17.6 法律与伦理红线（做之前先想，不要做完再想）

> 以下是**方向性提示，不构成法律意见**。落地前请核实最新条文；涉及对外发布、声音形象、商业使用时请咨询律师。以中国境内为例，主要涉及：

| 议题 | 要点 |
|---|---|
| **人格权与声音权** | 《民法典》人格权编对**声音**参照肖像权保护 → 合成你的声音需你本人明确授权；对外内容还要注意名誉权 |
| **敏感个人信息** | 《个人信息保护法》将**生物识别、声纹**列为敏感个人信息，处理需**单独同意**、目的明确且必要。**别人的声音/人脸/聊天记录同样受保护**——你的分身不能替他们同意 |
| **深度合成标识** | 《互联网信息服务深度合成管理规定》要求对生成内容作**显著标识**，不得使公众误认 → **分身对外说话必须标明"AI 生成"** |
| **训练数据合法性** | 《生成式人工智能服务管理暂行办法》要求数据来源合法、不侵害他人权益 → 聊天记录中对方的发言属于他人数据，未经同意用于训练有风险 |

**按用途分级的风险与建议**

| 用途 | 风险 | 建议 |
|---|---|---|
| 只读资料 / 自问自答（记忆助手、决策参谋） | 低 | **可行，越早越好** |
| 替你起草（你审后再发） | 中 | 可行，但必须人审 |
| 替你对外交互（回消息、发言） | 高 | 需显著标识 + 逐次授权 + 随时可关；**建议不要** |
| 声音/形象出现在视频里 | 很高 | 完整授权链 + 标识；涉及他人更复杂 |
| 身后延续（数字永生） | 极高 | 需要书面意愿与访问控制，**超出本方案范围** |

> **一条实用原则**：**分身默认只能"读"和"建议"，不能"代表"。** 任何"代替我说出去"的动作都要经过一次人的确认——这可以直接复用 §4.3/§7.5 的授权机制，**不要另建一套**。

### 17.7 三个深刻的风险（都在技术之外）

**① 人格僵化（最反直觉的一条）**
一个"像你"的模型，会用你过去的样貌约束你。它说"这不是你的风格""你不会这么选"——而**成长恰恰意味着不一致**。
对策：给分身加**时间版本**（"v2026 的我" / "v2029 的我"），并明确它是"过去的你的镜像"。**用它复盘，不用它决策。**

**② 表演性偏差**
训练数据里"对外表现"占绝对多数（邮件、报告都经过修饰），于是分身学到的"你"比你本人更克制、更体面、更会说场面话。
对策：显式采集内心话（日记、语音备忘），并给"私人语料"更高权重；评估时专门测"你在生气/疲惫时会怎么说话"。

**③ 替代与责任**
一旦分身以你的口吻说出你没说过的话并被人相信，**责任在你**。
对策：分级（读 / 建议 / 代写 / 代说）+ 标识 + 逐次授权 + 可撤回；并且**每次输出都附上它引用的真实案例与原则**，方便你和他人核查。

### 17.8 落地节奏（与主线解耦，不阻塞）

| 阶段 | 时间 | 做什么 | 判据 |
|---|---|---|---|
| **P0 采集中** | **从今天起，长期** | 每天 3–5 分钟决策日志；每周一次自由写作；精选 500–2000 条真实片段入 `self/` | 3 个月后 `self/decisions/` 有 100+ 条 |
| **P1 风格层** | 主线 M3 之后 | 写 `style.md`、建案例检索、接入 `kg person` | 盲测辨识率从 100% 降到 ≤ 70% |
| **P2 决策层** | P1 之后 | 建原则卡、情境-反应库、加自检环节 | 两难题一致率 ≥ 70%；事实准确率 ≥ 98% |
| **P3 风格微调**（可选） | 有 500+ 高质量样本后 | LoRA 只学句式语气，做成可切换插件 | 盲测进一步下降，且事实准确率不降 |
| **P4 声音形象**（可选） | 视需要，**法律前置** | 声纹授权、标识机制、仅自用 | 先完成 §17.6 再谈技术 |

> **最重要的一句**：**P0 不需要写一行代码**——只需要一个模板文件和一个每天三分钟的习惯。它是全方案里唯一"越早开始收益越大、且完全无法补做"的事。**其他都可以等，这个不能等。**

### 17.9 相关命令

| 命令 | 作用 |
|---|---|
| `kg self init` | 在 vault 里铺好 `self/` 骨架 + 三份模板（`templates/` 里的原件） |
| `kg self log` | 记一条决策日志：默认标准版；`--quick` 30 秒一行版；`--deep` 深度版 |
| `kg self log --review` | 列出 7 天前到期该复盘的条目，逐条填复盘槽位 |
| `kg self log --backfill <date>` | 补记，自动打 `backfilled: true` |
| `kg self case add <file>` | 添加情境-反应配对 |
| `kg self import --source wechat\|mail\|calendar` | 批量导入并按 §17.3.7 自动打标注（`audience`/`rawness` 需人工校正） |
| `kg self stats` | 语料覆盖度：风格/判断/反应/知识四层各有多少、缺什么 |
| `kg self stats --streak` | 连续记录天数、本周缺口、平均填写耗时 |
| `kg person "情境描述"` | 让分身以你的方式回应（默认本地模型，附引用） |
| `kg self eval` | 跑盲测，出辨识率与辅助指标 |
| `kg self snapshot --tag v2026` | 冻结"此刻的人格版本"，供将来对照（配合 §16.5 的 git tag） |

---

## 附录 A：一句话记忆点

- **原始不改、产物可重建、一切带 run_id**（可重放）
- **每条边必须有原文引用**（可溯源）
- **没有 Golden Set 就不许改 prompt**（可评估）
- **数据比代码活得久：单文件夹、纯文本、无服务可读**（可迁移）
- **默认拒绝比允许更安全：发不出去是功能，不是 bug**（D1″）
- **标签取最高等级：宁可整段走本地，不允许拼装后降级**
- **本地模型没了就降级，不是降级到外部**
- **单 vault 的安全靠"默认定级保守"+"配额熔断"，不靠自觉**（D4）
- **慢是可以设计的：异步入库、秒回检索、咖啡时间问答**（D5）
- **分身不是训出来的，是"拆成知识/风格/判断/反应四层"装出来的**（D6）
- **微调只学语气，不学知识、不学判断**（D6）
- **决策日志今天不记，明天就永久缺一块**（D6，P0）
- **分身只能"读"和"建议"，不能"代表"**（D6，红线）
- **向量是入口、图是增强、rerank 是性价比之王**
- **宁可漏，不可编；宁可少，不可脏**
- **能一条命令入库，才能活过三个月**
- **能整目录拷到一台新电脑并跑通，才敢叫"长期陪伴"**

---

*文档版本：v0.6 ｜ 状态：设计草案（D1″/D2′/D3/D4/D5/D6 已定；§14.2 待答 Q1、Q8、Q10 数值、Q12、Q13、Q14、Q15；下一步是 M0 + P0）*