# 设计方案 → 实现对照表

对照 `设计方案-GraphRAG个人知识库.md`（v0.6，2470 行）。状态含义：
✅ 已实现并自测 · 🟡 部分实现（说明了缺口） · ⏳ 未实现（说明了为什么现在不做）

---

## 一、铁律（§0/§1）落地位置

| 铁律 | 实现 | 状态 |
|---|---|---|
| 一 原始文件不可变 | `vault.raw/<ab>/<sha>.<ext>` 内容寻址 + `manifest.jsonl` + `kg verify` sha256 | ✅ |
| 二 产物可重建 | `index/`、SQLite、`graph/*.jsonl` 全部可由 `raw/` + `docs/` 重建；`kg graph rebuild` | ✅ |
| 三 每次运行有 run_id | `run` 表（stage/model/prompt_ver/tokens/cost/status），`startRun/endRun` 包裹每次抽取 | ✅ |
| 四 每条边必须有 quote | `extract.validate()` 逐条校验 `quoteExists`，无引用直接丢弃并记录原因 | ✅ |
| 五 不改 prompt 不上线 | `config/prompts/extract_v1.json` 带 `version`；chunk_hash 缓存键包含 prompt 版本 | 🟡（缺 Golden Set 与评测脚本） |
| 六 数据比代码活得久 | 纯文本 + SQLite；`kg export` 一键导出 Markdown/JSONL；零第三方依赖 | ✅ |
| 七 默认不外发 | `policy.decide()` 默认拒绝 + `egress.call()` 唯一出口 + 静态扫描 | ✅ |

---

## 二、决策清单（§14）

| 决策 | 实现 | 备注 |
|---|---|---|
| **D1″** 分级保密双轨制 | `classify.mjs` 定级（front matter > 显式 > 路径 > 关键词 > 保守默认），`policy.mjs` 路由 | ✅ 五条攻击用例写在 `kg policy check` |
| **D2′** Neo4j 只作物化层 | 完全用 SQLite 承载图（entity/edge/edge_evidence/mention）；`graph/*.jsonl` 是真相 | ✅ 不需要 Neo4j 也有全部功能 |
| **D3** 十年可迁移 | 一个文件夹、纯文本、无服务、无外部依赖；Node 内置能力 | ✅ |
| **D4** 单 vault | 单目录统一管理，域由标签区分，策略引擎做补偿管控 | ✅ work/life 不做物理隔离 |
| **D5** 生活域完整可用 | 本地模型链路（ollama provider）、fail-closed、`--retrieve-only` 降级 | 🟡 代码就绪，本机未安装 Ollama，未能实测 |
| **D6** 个人数字分身 | `self/` 语料层 + `kg self log`（30 秒版/标准版）+ 决策日志自动入库 + 到期复盘提醒 | 🟡 采集与索引完成，人格卡生成与盲测未做 |

---

## 三、阶段与模块

### 阶段一 准备（§4）
| 要求 | 实现 | 状态 |
|---|---|---|
| 分级与双轨路由矩阵 | `vault.json` 的 `domains` 表（含 `route`/`graph`/`fixed_sensitivity`） | ✅ |
| 三级可用状态（完整/降级/拒绝） | `egress.availabilityState()`，Web 顶部横幅、`kg doctor` | ✅ |
| 永不外发黑名单 | `never_external: ["health/**","finance/**","self/decisions/**"]` | ✅ |
| 配额熔断 | `egress_quota`（每小时调用数/每日文档数/KB 字节），`checkQuota` | ✅ |

### 阶段二 入库与索引（§5–§6）
| 要求 | 实现 | 状态 |
|---|---|---|
| 多格式解析 | md/txt/html/csv/json/docx/xlsx 手写；pdf 尽力（含 ToUnicode CMap、ObjStm） | ✅（pdf 不做 OCR） |
| 结构感知分块 | `chunk.mjs`：按标题层级切、表格与代码块原子、token 估算、重叠 | ✅ |
| 中文全文检索 | CJK 二元组入 FTS5（`chunk.seg`），查询侧短语 AND + OR 回退 + 单字 LIKE | ✅ |
| 抽取结果原样保存 | `extraction` 表（payload_json / ok / reject_reason / chunk_hash） | ✅ |
| 实体对齐与合并 | `alias` 表 + `merged_into` 链 + 相似度候选进审核队列 + `known_distinct` | ✅ |
| 引用计数去重 | `edge.weight = COUNT(edge_evidence)`，触发器式重算 | ✅ |

### 阶段三 图谱（§7–§8）
| 要求 | 实现 | 状态 |
|---|---|---|
| 本体约束 | `config/ontology/*`：44 实体类型 / 35 关系类型，头尾类型校验 | ✅ |
| 关系抽取校验 | 端点必须在实体列表、类型必须在本体、quote 必须逐字出现在原文、RELATED_TO ≤50% | ✅ |
| 图谱体检 | 孤儿率、RELATED_TO 占比、无边证据、单证据边、跨域边 | ✅ |
| 社区摘要 | — | ⏳ 等"综述型问题"占比上来再做（§2.1 的前置判断） |
| 混合检索 RRF + rerank | — | ⏳ 需要 embedding 供应商；`vec` 表已建好 |
| 全局综述 | — | ⏳ 同上 |

### 阶段四 问答（§7.1/§7.6）
| 要求 | 实现 | 状态 |
|---|---|---|
| 多路召回 | FTS 分块 + 实体链接 + 图邻域（1 跳） | ✅ |
| 上下文分区 + 编号引用 | `【资料 A1】/【图谱关系 G1】`，回答必须点到 chunk_id | ✅ |
| context_ceiling 取最高等级 | `ask()` 用 `maxLevel(evidence, entities, edges)` | ✅ |
| 只检索不生成 | `kg ask --retrieve-only`、Web「提问」页勾选 | ✅ |
| 授权交互（10 秒内可完成） | `kg policy grant --doc --reason --ttl`，Web 显示引导文案 | ✅ |
| 本地模型不可用时的引导 | `LocalUnavailable` → 明确提示"装 Ollama / 授权 / 只看原文" | ✅ |

### 阶段五 运维（§9–§16）
| 要求 | 实现 | 状态 |
|---|---|---|
| 审核队列（成本可控） | `review` 表 + `kg review` + Web 审核页；合并候选/低置信边/本体外/定级复核 | ✅ |
| 备份与恢复演练 | `kg backup`（VACUUM INTO + 手写 ustar tar + gzip + sha256 sidecar） | ✅（演练流程写在 README，需人工执行） |
| 一致性校验 | `kg verify`：文件、哈希、孤儿分块、悬空边、无边证据 | ✅ |
| 退出机制 | `kg export --format md|jsonl` + Web 导出按钮 | ✅ |
| 迁移与加密容器 | — | ⏳ L3 单独容器（§16.6）未做；当前靠文件系统权限 |
| MCP server | — | ⏳ 计划中（§13） |
| 数字分身盲测辨识率 | — | ⏳ 需要成规模语料后才能评估（§17） |

---

## 四、故意的偏离（以及为什么）

1. **配置用 `vault.json` 而不是 `vault.toml`**  
   方案里写的是 TOML。零依赖前提下 TOML 要自己写解析器（表数组、多行字符串、日期…），出错风险换来的是"人写的配置文件好看一点"。JSON 是 `JSON.parse` 一行的事。代价：手写注释不行，所以策略变更改成**只追加的 `policy/changes.jsonl`**，反而比注释更难被抹掉。

2. **图谱跑在 SQLite 上，不用 Neo4j**  
   这是 D2′ 的直读：真相是纯文本 + SQLite，Neo4j 只是可弃的物化层。个人库规模（万级实体）下 `node:sqlite` 的递归查询完全够用，少一个 Java 服务就少一个十年后跑不起来的东西。

3. **中文分词用二元组，不用 jieba**  
   jieba 是 Python 生态；Rust/Go 版本要么带 native 依赖，要么体积巨大。二元组 + 短语匹配在个人库规模下召回收损很小（`test/run.mjs` 里 4 项检索用例覆盖），换来的是"任何机器上 `node` 就能跑"。单字查询退化为 LIKE 扫描，个人库毫秒级。

4. **mock provider 保留在仓库里**  
   不是给用户用的模型，而是给**测试与离线验收**用的确定性桩：`test/run.mjs` 里整条 抽取→校验→写图→检索 链路靠它才能在无网络环境下跑通。质量明显低于真模型（README 与界面里都有提示），跑完建议 `kg graph reset --yes` 清掉。

5. **PDF 不做 OCR，扫描件标 `needs_ocr`**  
   零依赖下 OCR 不可能（要 Tesseract）。方案 §6.1 也说了"解析失败要显式标出来"，所以这里选择**诚实地标记失败**，而不是伪造文本进索引——后者会污染检索与图谱，是最难排查的一类 bug。

---

## 五、自测覆盖

三层，全部离线、全部跑在临时目录的独立 vault 里：

### 1. 语法体检 `node test/lint.mjs`
36 个文件逐个 `node --check`（含零构建前端 `app.js`）。加这一层是因为前端文件不走任何构建，
语法错误只有在真打开浏览器时才会暴露——`app.js` 里就真的藏过一次括号不匹配。

### 2. 单元/集成自测 `node test/run.mjs`（63 项）
- **分词/查询构造**（7）：二元组、中英混排、AND/OR 双式、单字回退、FTS 注入转义、高亮
- **分级与策略**（9）：路径规则、关键词升级、等级传播、黑名单、三档路由、授权覆盖
- **分块与解析**（10）：章节路径、原文精确切片、表格原子、Markdown/HTML/DOCX/XLSX（合成样本）、损坏文件、front matter 往返
- **入库**（7）：内容寻址、sha256、幂等去重、三种检索模式、等级过滤
- **抽取**（9）：实体/边产出、拒绝率（空产出不算拒绝）、每条边都有原文引用、权重=证据数、无 quote 拒绝、体检、JSONL 同步、合并可逆
- **唯一出口**（3）：dry-run 留痕、L2 外部被拒、审计可查
- **问答**（2）：retrieve-only 零外发、mock 生成带引用
- **备份/导出/校验**（3）
- **HTTP API**（13）：静态资源、meta/stats/search/upload/sql/ask、job 队列、文档/分块/实体详情、404
- **锁与清理**（1）

### 3. 前端冒烟 `node test/ui-smoke.mjs`
没有浏览器也能验：造一个最小 DOM（createElement / appendChild / querySelector / canvas 上下文），
起真 HTTP 服务，`import` 前端模块让它自己 boot，然后逐个切换 hash 路由，检查：

- 9 个视图（概览/资料库/检索/提问/图谱/审核/数据库/数字分身/设置）都渲染出内容，且没有「加载失败」
- 资料详情、实体详情两个抽屉能出数据
- 「打开关系图」按钮 → 力导向布局真的跑一遍（canvas 绘制路径不抛错）
- 12 次真实按钮点击（入库/校验/备份/导出/图谱/重解析…）都不抛异常，弹窗里不出现 `undefined`

这件事的价值：UI 的每一处字段名都必须和 `src/lib/*` 的返回结构对得上，
对不上就会渲染出 `undefined`——那是纯前端 bug，CLI 测不到。