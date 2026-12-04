# .state 账本格式语义字典

> 第 34 轮产物。这个文件回答一个具体问题：**半年后另一个人打开 `.state/`，能不能看懂里面写的是什么。**
>
> 写它之前先做过一次全面审计（`work/tmp/audit-schema-34b.py` → `work/tmp/schema-34-report-v2.md`）：
> 9 个顶层 JSONL、54 个字段、26112 处时间戳、零条语义说明。
> 审计结论里有两条**好消息**和五条**真缺陷**，这一页就是那五条缺陷的修复凭证。
>
> 约定：**字段名一律 camelCase；时间一律 ISO 8601 毫秒 + UTC（`Z` 结尾）；计数一律整数，单位写在字典里，不写在字段名里。**

## 0. 一句话规则

| 规则 | 为什么 | 谁在守 |
|---|---|---|
| 时间戳只用 ISO 毫秒 UTC | 审计实测 26112 处 100% 合规，零例外；保持它 | `test/state-schema.test.mjs` |
| 一个字段名只能有一种含义 | 第 34 轮查出 `open` 有 5 种含义、`status` 3 套值域 | 同上 |
| 改名不改 API | `gateLevel()` 返回值 `{level, reasons}` 是公开 API，测试依赖它 | `test/judge-matrix.test.mjs` |
| 历史字段如实标注，不假装是现在的 | 账本里有些字段现在没有写入点 | 本文件「历史遗留字段」一节 |

---

## 1. 顶层 JSONL（6 个活动 + 3 个归档）

活动文件是「当前窗口」，归档文件是「更老的历史」—— schema 完全一致，只是更老。

**第 36 轮实测的坑**：归档有两种历史命名，读侧必须都认，否则旧文件会变成没人管的孤儿：

| 命名规则 | 谁写的 | 涉及账本 |
|---|---|---|
| `<file>.jsonl.archive.jsonl` | `lib/core/store.js` 的 `rotateJsonl` | gates / evidence-ledger / events |
| `<file>.archive.jsonl` | `lib/core/gate.js` 的 `compactPending`（旧规则，硬编码名） | pending |

读侧统一入口在 `lib/core/archive.js`：`archivePathsFor`（两种命名都认）、`readArchive`（读归档行）、`archiveStats`（条数 / 字节 / 首尾 ts，**不做 JSON 解析** —— 面板每 5 秒轮询一次，归档上万行时逐行 parse 会多花上百毫秒）。

### 1.0 归档的规则（第 36 轮）

| 规则 | 为什么 | 谁在守 |
|---|---|---|
| 归档本身也有上限（`ARCHIVE_KEEP = 50000` 行） | 活动文件有上限、归档没有 ⇒「有界增长」只对一半成立（实测 gates 归档曾达 12496 行 / 2.26 MB 且只增不减） | `test/archive-reachability.test.mjs` ③ |
| 裁剪时必须记录丢了多少条 | 静默丢弃等于账本骗人 | 同上 |
| 归档必须能被读到 | 「归档不是删除：仍然可查」曾经是假承诺：三处注释这么写，而 lib/ 与 bin/ 零处读归档 | 同上 ①④⑤ |
| 统计口径要分清活动窗口与归档 | 面板报的闸门条数只算活动窗口，不说出来就是误导 | 面板页脚 + `lib/core/state.js` 的 `archives` 字段 |
| 查归档的入口 | `node bin/autonomy.mjs archive [gates\|evidenceLedger\|pending\|all] [all]`（第二个 `all` 表示要全部行） | 同上 ⑤ |

### 1.1 events.jsonl — 事件流（只追加，永不改写）

| 字段 | 类型 | 含义 | 值域 / 单位 | 写入点 |
|---|---|---|---|---|
| `ts` | string | 事件发生的时刻 | ISO 毫秒 UTC | `lib/core/anchors.js:407`、`lib/core/driver.js:78,119`、`lib/core/gate.js:191,234,292` |
| `type` | string | 事件类型 | `anchor/write` \| `objective/set` \| `objective/update` \| `hypothesis/open` \| `hypothesis/close` \| `hypothesis/reopen` | 同上 |
| `id` | string | 事件关联对象 id（锚点 / 目标 / 假设） | — | 同上 |
| `title` | string | 目标标题（仅 `objective/set`） | 自由文本 | `lib/core/driver.js:78` |
| `status` | string | 目标状态（仅 `objective/update`） | `active` \| `done` \| `paused` \| `blocked` \| `dropped` | `lib/core/driver.js:119` |
| `verdict` | string | 假设结论（仅 `hypothesis/close`） | `refuted` \| `confirmed` \| `abandoned` | `lib/core/gate.js:234` |
| `links` | string[] | 锚点关联 id（仅 `anchor/write`） | 锚点 id 数组 | `lib/core/anchors.js:407` |
| `evidence` | string | 证据引用（随锚点记录透传，可空） | 自由文本 | `lib/core/anchors.js:407` |

### 1.2 pending.jsonl — 待证伪假设（题库）

| 字段 | 类型 | 含义 | 值域 / 单位 | 写入点 |
|---|---|---|---|---|
| `id` | string | 假设 id | `H-xxx` | `lib/core/gate.js:190` |
| `hypothesis` | string | 待证伪命题原文 | 自由文本 | `lib/core/gate.js:190` |
| `status` | string | 假设状态 | `open` \| `refuted` \| `confirmed` \| `abandoned` | `lib/core/gate.js:190`、`:234` |
| `createdAt` | string | 假设建立时刻 | ISO 毫秒 UTC | `lib/core/gate.js:190` |
| `lastSeen` | string | 最近一次命中时刻 | ISO 毫秒 UTC | `lib/core/gate.js:190` |
| `validFrom` | string | 生效时刻（双时态：事实何时成立） | ISO 毫秒 UTC | `lib/core/gate.js:190` |
| `validUntil` | string | 失效时刻（未结束则为 null） | ISO 毫秒 UTC | `lib/core/gate.js:190` |
| `resolution` | object \| null | 结案凭据（含 `at`、`verdict`、`evidence`） | — | `lib/core/gate.js:234` |
| `reopenedAt` | string | 重开时刻 | ISO 毫秒 UTC | `lib/core/gate.js:292` |
| `occurrences` | number | 同一假设被复现的次数 | 次 | 历史遗留 |
| `fp` | boolean | 是否误报标记 | — | 历史遗留 |
| `mustTest` | string[] | 判否之前必须补的样本 | 自由文本数组 | 历史遗留 |
| `args` | string | 工具调用参数摘要 | 自由文本 | `lib/core/gate.js:175` |
| `evidence` | string | 证据摘要 | 自由文本 | `lib/core/gate.js:190` |
| `sessionId` | string | 触发这次失败的会话 id | — | `lib/core/gate.js:190` |
| `signals` | object | 触发信号（工具名 / 错误类别等） | — | `lib/core/gate.js:190` |
| `history` | array | 变更历史 | — | 历史遗留（只在归档里出现） |

### 1.3 gates.jsonl — 闸门判定流水

| 字段 | 类型 | 含义 | 值域 / 单位 | 写入点 |
|---|---|---|---|---|
| `ts` | string | 判定时刻 | ISO 毫秒 UTC | `lib/core/gate.js:136`、`:527` |
| `kind` | string | 判定类型 | `allow` \| `level` \| `suppressed` \| `cancel` \| `exempt` \| `probe-miss` \| `external-abort` | `lib/core/gate.js:137,527` |
| `tool` | string | 被判定的工具名 | — | `lib/core/gate.js:138`、`lib/index.js` |
| `reason` | string | 这次为什么被拦（或被放行） | 自由文本 | `lib/index.js` |
| `levelReasons` | string[] | 判级理由列表（**第 34 轮由 `reasons` 改名**） | — | `lib/index.js:671`、`:691` |
| `level` | string | 判定等级 | `L0` \| `L1` \| `L2` | `lib/core/judge.js:544-551`、`lib/core/gate.js:418`、`lib/index.js:690` |
| `evidenceAt` | string | L2 证据补记时刻 | ISO 毫秒 UTC | `lib/core/gate.js:587` |
| `openHypotheses` | number | 判定当时未决假设条数（**第 34 轮由 `open` 改名**） | 条 | `lib/index.js:525` |
| `maxOpen` | number | 未决假设条数上限 | 条 | 配置项 |
| `step` | number | 驱动步数 | 步 | `lib/index.js:529` |
| `degraded` | boolean | 是否降级运行 | — | `lib/index.js:530` |
| `command` | string | 触发命令摘要 | 自由文本 | `lib/index.js` |
| `callId` | string | 工具调用 id | — | `lib/index.js` |
| `evidenceRef` | string | 证据引用 | — | `lib/index.js` |
| `outcome` | string | 调用结果分类 | `ok` \| `error` \| `suspicious-clean` \| `truncated` \| `empty` | `lib/index.js` |

### 1.4 evidence-ledger.jsonl — 覆盖凭据账本

| 字段 | 类型 | 含义 | 值域 / 单位 | 写入点 |
|---|---|---|---|---|
| `ts` | string | 证据记录时刻 | ISO 毫秒 UTC | `lib/core/economics.js` |
| `head` | string | 被引用文本的前 500 字符（**第 34 轮起先剥宿主 cwd 前缀**） | — | `lib/core/economics.js:51` |
| `tool` | string | 工具名 | — | `lib/core/economics.js` |
| `callId` | string | 工具调用 id | — | `lib/core/economics.js` |
| `outcome` | string | 结果分类 | 同 gates | `lib/core/economics.js` |
| `reason` | string | 记录理由 | 自由文本 | `lib/core/economics.js` |
| `coveredAt` | string | 结论被覆盖的时刻 | ISO 毫秒 UTC | `lib/core/economics.js` |
| `coveredBy` | string | 覆盖它的锚点 id | — | `lib/core/economics.js` |
| `coveredPins` | string[] | 命中的钉住条目 | — | `lib/core/economics.js` |
| `coveredVia` | string[] | 覆盖路径 | — | `lib/core/economics.js` |
| `pins` | string[] | 关联的钉住锚点 | — | `lib/core/economics.js` |
| `errorClass` | string | 失败类别名（第 50 轮；判断题） | 见 `FAILURE_CLASSES` 24 类 | `lib/core/economics.js` |
| `errorClassBackfilled` | boolean | 该字段是事后回填的，不是写入时判的（第 50 轮） | `true` 或缺省 | `work/tmp/backfill-errorclass-50.mjs` |

### 1.5 objectives.jsonl — 目标栈

| 字段 | 类型 | 含义 | 值域 / 单位 | 写入点 |
|---|---|---|---|---|
| `id` | string | 目标 id | `O-xxx` | `lib/core/driver.js` |
| `title` | string | 目标标题 | 自由文本 | `lib/tools.js:624` |
| `status` | string | 目标状态 | `active` \| `done` \| `paused` \| `blocked` \| `dropped` | `lib/tools.js:624` |
| `nextStep` | string | 下一步（要具体到能直接执行） | 自由文本 | `lib/core/driver.js:67-73` |
| `acceptance` | string | 验收标准 | 自由文本 | `lib/core/driver.js:67-73` |
| `progress` | object[] | 进展备注流水，形如 `{ts, note}` | — | `lib/core/driver.js:67-73` |
| `blockedReason` | string \| null | 阻塞原因（具体到别人能复核） | 自由文本 | `lib/core/driver.js:67-73` |
| `sessions` | string[] | 关联会话 id | — | `lib/core/driver.js:67-73` |
| `updatedAt` | string | 更新时刻 | ISO 毫秒 UTC | `lib/core/driver.js:67-73` |
| `createdAt` | string | 建立时刻 | ISO 毫秒 UTC | `lib/core/driver.js:67-73` |

### 1.6 recall-hits.jsonl — 召回命中流水

| 字段 | 类型 | 含义 | 值域 / 单位 | 写入点 |
|---|---|---|---|---|
| `ts` | string | 召回时刻 | ISO 毫秒 UTC | `lib/tools.js:458` |
| `ids` | string[] | 召回命中的锚点 id | — | `lib/tools.js:459` |
| `query` | string | 召回触发词（截断 120 字符） | 自由文本 | `lib/tools.js:460` |
| `usedAt` | string | 这次召回被真正用掉的时刻 | ISO 毫秒 UTC | `lib/core/recalllog.js:53` |
| `usedBy` | string | 召回的用途类别 | 自由文本 | `lib/core/recalllog.js:53` |
| `usedIds` | string[] | 实际被采用的锚点 id | — | `lib/core/recalllog.js:53` |

---

## 2. 顶层 JSON（整文件快照，不是流水）

| 文件 | 键 | 含义 | 单位 |
|---|---|---|---|
| `index.json` | `version` / `builtAt` / `count` / `byTerm` / `neighbors` | 倒排索引：触发词 → 锚点 id | `count` = 条 |
| `kpi.json` | `computedAt` / `unpinnableTotal` / `covered` / `fidelity` / `uncovered` / `byTool` | 上下文经济学 KPI 快照 | `fidelity` = 0–1 小数 |
| `steps.json` | `count` / `sinceReport` / `lastTool` / `lastTs` / `readonlyStreak` | 驱动步数快照 | 步 |
| `tools.json` | `version` / `builtAt` / `probe` / `entries` / `knownNames` / `ignoredCount` / `ignoredSamples` / `discovered` | 工具自发现结果 | 条 |
| `registration.json` | `at` / `total` / `ok` / `failed` | 宿主注册的工具清单 | `total` = 个 |

> `registration.json` 是宿主**拒收工具**的唯一现场：`total` 是宿主尝试注册的总数，`failed` 是被拒的明细。

### 2.1 tools.json — 统计，不是账本（第 37 轮重写）

`tools.json` 记的是**观测统计**（这个工具在这里好不好用），不是不可重放的事实账本。
因此它允许有损，但**不允许无界**。

| 键 | 含义 | 有界性 |
|---|---|---|
| `entries` | 每个工具名一条观测统计（15 个固定字段：`calls` / `ok` / `fail` / `outcomes` / `firstSeen` / `lastSeen` / `usage` / `argShapes` / `failureModes` / `successRate` / `verdict` / `name` / `durations` / `lastMs` / `maxMs`） | **键数无上限**（见下方「名字白名单」） |
| `argShapes` | 出现过的参数形态 | 每条最多 **5** 个（`slice(-5)`） |
| `failureModes` | 失败模式 | 每条最多 **6** 个（`slice(-6)`） |
| `durations` | 最近若干次调用的墙钟毫秒（原始值，不存平均值） | 每条最多 **20** 个（`slice(-20)`） |
| `lastMs` | 最近一次调用耗时（毫秒） | 单值；没观测过就没有这个键 |
| `maxMs` | 观测到的最长耗时（毫秒） | 单值，单调不减 |
| `outcomes` | 各判级计数 | 键数有限（判级是闭集） |
| `knownNames` | 上一次 diff 时的已知工具名 | 与 `entries` 同阶 |
| `discovered` | 从真实工具输出里解析到的能力清单 | 每个桶最多 **200** 条（`slice(-200)`） |
| `ignoredCount` / `ignoredSamples` | **被白名单拦下**的非法工具名次数与清洗后的样本 | 次数无上限（一个数字）；样本最多 **3** 条，每条 **≤80** 字符 |

**名字白名单（`TOOL_NAME_RE = /^[A-Za-z0-9_.\-]{1,64}$/`）**
宿主传进来的 `execution.name` 是**任意文本**，不是可信的工具名。第 37 轮实测：
`tools.json` 的 82 个条目里有一个 name 是 **613 字符的 assistant 消息**（还带 acp 标签与换行）——
宿主把一条聊天记录当成工具调用送进了 `tools/pre-execute`。
后果有两条：① `entries` 以 name 为键 ⇒ 每来一条这样的消息就多一个键 ⇒ **账本无界增长**；
② 名字会被渲染进 Markdown 表格 ⇒ 换行与超长会破版。
所以不合法的名字**不进 `entries`**，只留 `ignoredCount` + 清洗过的样本（样本里非白名单字符换成 `·`、空白折叠、截断 80）。
读盘时还会做一次同样的清洗（`sanitizeEntries`），把历史脏条目清出去 —— 实测 46761 B → 43656 B。

**写盘节流（内存是真源）**
第 37 轮 bench（真实函数、真实 46 KB 文件）：修复前 `observeToolCall + observeToolResult` = **16.461 ms / 每次工具调用**
（同步阻塞宿主主线程），历史 14066 次调用 ≈ **1.31 GB 写放大**（每次全量 parse + stringify + 原子写）。

修法不是「少记点数据」，而是**把真源从磁盘搬到内存**：

| 环节 | 行为 |
|---|---|
| 读（`loadCatalog`） | 走内存缓存；面板 5 秒轮询 ⇒ **零写盘**，且总是最新 |
| 写（`markDirty`） | 只标记 dirty；**每满 20 次**或**距上次落盘超 5 秒**才真写一次盘 |
| 强制落盘（`flushCatalog`） | 维护点（`runMaintenance`）与所有「读磁盘」的调用点显式 flush |

实测收益：**16.461 ms → 0.897 ms**（18.4 倍），50 次调用写盘 **5** 次，写放大 1.31 GB → 218 KB。

**代价（如实写在这里）**
1. 进程猝死（SIGKILL / 宿主崩溃）会丢最近 ≤20 次**观测统计** —— 统计不是账本真相，账本在 `gates.jsonl` / `evidence-ledger.jsonl` 里，**没有丢**。
2. **CLI 是另一个进程**，它读的是磁盘 ⇒ 最多滞后 5 秒。所以任何「读磁盘」的调用点都必须先 `flushCatalog`（测试里已照此改，见 `test/cli.test.mjs` 与 `test/scenarios/s2-one-failure.mjs`）。
3. 外部改动检测：磁盘比缓存新、或文件被删 ⇒ 以磁盘为准（多进程场景不瞎）。唯一例外是「磁盘本来就没有、缓存本来也空」⇒ 缓存有效（否则新目录的每次读都会丢统计 —— 实测 50 次调用只剩 31 次，这条已被守卫钉住）。

### 2.2 traps.jsonl — 声明了却从不存在的文件（第 37 轮拆除）

`LAYOUT.traps` 指向 `traps.jsonl`，读侧在 `kb.js` 里读它拼「陷阱」分段。
但全仓 grep 只有 **6 处**命中（1 处定义、1 处读、其余是 `kind` 字符串与文档），**没有任何写入点**，
`.state/` 里也从来没有这个文件。而 `readJsonl` 遇 ENOENT 返回空数组（不报错）⇒
**知识库里的「陷阱」分段一直是空的，而且看不出来是空的**。

真相在别处：`kind === "trap"` 的锚点真实落在 `.state/anchors/<domain>.jsonl`（`anchors.js` 的 `anchorFile` / `loadAnchors`）。
第 37 轮把 `kb.js` 改成直接读锚点分片并筛 `kind === "trap"`；第 38 轮连 `LAYOUT.traps` 这个声明也从 `store.js` 删掉了 —— 留着会让 `readJsonlHealth` 每次对一个不存在的文件白跑一次 `statSync` + 打开失败，那正是读放大的一种。

> 一般性教训：**「读侧遇缺失降级为空」会让「从未实现」看起来像「本来就没有内容」。**
> 降级是对的（不崩），但必须有一处守卫去证明「这里本该有东西」—— 否则沉默的缺失比崩溃更贵。

### 2.3 读缓存与归档统计缓存 — 进程内派生值，不是账本（第 38 轮）

`readJsonl` 加了一层进程内缓存：一次 `buildState` 实测要读 **56 次文件 / 24.6 MB / 1339 ms** —— `evidence-ledger.jsonl` 5 遍、`gates.jsonl` 4 遍、`pending.jsonl` 3 遍、每个锚点分片 3 遍（`buildState` / `selfAudit` / `renderPinned` 各读一遍）。乘上面板 5 秒轮询：**每分钟 289 MB、每小时 16.9 GB**，屏幕上其实只有一行数字变了；`archiveStats` 每次还把三个归档共 4.9 MB 读进内存再 `split` 成上万行，只为数行数和首尾时间戳（每分钟白读 58 MB）。

| 机制 | 值 | 含义 |
|---|---|---|
| `JSONL_CACHE_MAX_BYTES` | 32 MiB | 缓存的是解析后的行；第 39 轮起满了按 LRU 驱逐，不再「先来先占」 |
| 版本戳 | `mtimeMs` 加 `size` 加 `ctimeMs` 加 `ino` | 第 39 轮加固：`mtime` 被外部工具固定时同尺寸改写仍要靠 `ctimeMs` / `ino` 认出来；不用 TTL，外部进程改文件、文件被删都能认出来（磁盘本来没有且缓存本来也空，缓存仍有效，否则新目录每次读都会丢统计） |
| `invalidateReadCache` | 写出口 3 处 | `writeAtomic` / `appendJsonl` / `migrateLegacyFiles` 写完立刻作废，否则「写完读到旧值」 |
| `readCacheStats` | `hits` / `misses` / `reads` / `evictions` / `oversized` | 只用于守卫与诊断，不写进 `.state`；`oversized` 是单文件超 1/4 预算、故意不进常驻缓存的次数 |
| `readJsonl` 返回值 | 顶层隔离副本 | 调用方改行（例如 `recalllog.js` 的 `rows[i] = {...}`）不许污染下一次读；嵌套对象仍会污染，调用方自己深拷贝 |
| `archiveStats` | 文本级统计 | 命中 `statsCache` 时不读盘，未命中只数行不 `JSON.parse`；版本戳与 `store.js` 同款加固；热路径不许用 `readWithArchive` |

这不是「又一份账本」：磁盘上的 `gates.jsonl` / `evidence-ledger.jsonl` 仍是唯一真相，缓存只是同一份数据在**一次构建内**的复用（A-DSH98：一个系统对同一问题只一个答案）。因此：

1. 缓存里没有的新字段、新行，一律以磁盘为准 —— 写路径主动失效、外部改动按版本戳作废。
2. 跨进程看到的仍是磁盘文件；CLI 是另一个进程，不会因为本进程的缓存而看到不同答案。
3. 派生值（`gateCount` / `triage` / `kpi` / `archives`）每次仍从同一份行集合现算，只是不再把这份行集合从磁盘读 5 遍。

**失效模式与代价**：进程内存多占 ≤32 MiB；进程重启后缓存自然为空（第一次读会重新读盘，不会读到旧数据）；`mtime` 被外部工具固定、时间戳精度被截断的同尺寸改写，第 38 轮会认不出来（第 39 轮已用 `ctimeMs` + `ino` 修掉，见 §2.4）；嵌套对象改动仍会污染缓存；工作集真的大于 32 MiB 时 LRU 仍会抖动，那是容量不足不是缓存 bug；单文件超过 8 MiB 故意不进常驻缓存（记为 `oversized`），避免大归档片把小账本饿死；`migrateLegacyFiles` / `readPackFile` / `importAnchorsFile` / `readShard` 这四类整文件读不在热路径上，故意不进缓存。谁在守：`test/read-amplification.test.mjs` 7 个用例（冷读一次 / 热读命中 / 写后立刻读新值 / 外部改动认 / 隔离副本 / 归档统计缓存 / 源码不许退化）与 `test/read-staleness.test.mjs` 8 个用例（§2.4）。

### 2.4 陈旧读与并发边界 — 版本戳不是内容摘要（第 39 轮）

第 38 轮的缓存引入了三个没有证伪过的假设：`版本戳没变 ⇒ 内容没变`、`缓存满了大不了不收新的`、`写出口只有两个`。`work/tmp/audit-39.mjs` 与 `work/tmp/audit-39b.mjs` 用真实文件把它们逐条打掉：

| 假设 | 实测原始结果 | 结论 |
|---|---|---|
| `mtimeMs` + `size` 够用 | `audit-39b.mjs`：`fs.utimesSync` 把 mtime 固定到整数毫秒 `1796171995000`，再写一份**同样 8 字节**、`{"v":1}` → `{"v":2}` 的文件；`sameStamp_old:true`、`firstReadV=1`、`secondReadV=1`、`stale:true`、`stats.after={reads:1,hits:1}` | **已证伪**。备份还原、外部工具保留时间戳、文件系统时间精度截断都会这样 |
| 缓存满了不收新的没关系 | `audit-39.mjs` c1：四个 9 MiB 文件，前三个占满 32 MiB 后第四个永远进不来；第一遍 `reads=4`，第二遍 `readsSecondPass=1`，第三遍 `readsThirdPass=1` —— 每轮重读 9 MB | **已证伪**。先来先占 = 后来者饥饿，小账本也会被挤在门外 |
| 写出口只有 `writeAtomic` / `appendJsonl` | `audit-39.mjs` b1：`migrateLegacyFiles` 直接 `renameSync` / `appendFileSync` / `rmSync` 账本，`callsInvalidate:false`、`delegatesToWriteAtomic:false` | **已证伪**。它在 `lib/index.js:239` / `:306` 启动时跑，之后同进程内读到的是迁移前缓存 |
| 面板 5 秒轮询 + 后台 2 秒 `stateTicker` 会同时 miss 各读一遍 | `audit-39.mjs` d：交错读 A/B/A/B/A/B，`readsAdded=2`、`hitsAdded=4` | **无关**。`readJsonl` 全程同步 `readFileSync`，Node 单线程不存在两条路径同时 miss；守卫钉住不许换成异步 `readFile` |

| 修法 | 落在哪里 | 谁在守 |
|---|---|---|
| 版本戳改成 `mtimeMs:size:ctimeMs:ino`（同一路径改写 `ctimeMs` 必变，rename 换 `ino` 必变，stat 仍是 O(1)） | `lib/core/store.js` 的 `fileStamp`、`lib/core/archive.js` 的 `stampOf` | 同戳改写必须读到新值（两个用例分别钉 store 与 archive） |
| 缓存满按 LRU 驱逐（`evictFor`，命中挪到 Map 末尾）；单文件超 `JSONL_CACHE_MAX_SINGLE_BYTES`（8 MiB）不进常驻缓存，记 `oversized` | `lib/core/store.js` 的 `readJsonl` | 5 × 7 MiB 触发驱逐后小账本仍命中；9 MiB 文件不占坑 |
| 迁移两个分支都 `invalidateReadCache(prevPath)` / `(nextPath)` | `lib/core/store.js` 的 `migrateLegacyFiles` | 两份并存合并后读到旧文件独有行 + 旧名不留幽灵缓存；rename 分支同样钉 |
| 写出口集合钉成 `writeAtomic` / `appendJsonl` / `migrateLegacyFiles`，新写路径没补失效就红 | `test/read-staleness.test.mjs` 源码守卫 | 按函数归属扫 `fs.writeFileSync` / `appendFileSync` / `renameSync`，不许漏 |

这不是「又一份账本」：缓存里始终只是解析后的字节，任何结论仍从磁盘那份行集合现算（A-DSH25 / A-DSH98）。第 39 轮只是把「版本戳相同」从「内容相同」的**信念**降级成「`mtimeMs` + `size` + `ctimeMs` + `ino` 都相同」的**可证伪代理**：证不了就宁可多读一次，也不拿旧答案糊弄面板。

**仍存在的失效模式**（不假装修完）：同一路径上若 `ctimeMs` 也被外部工具伪造且 `ino` 复用，版本戳仍可能撞；`oversized` 文件每次都读盘（9 MiB 归档片是有意的取舍）；工作集真超 32 MiB 时 LRU 抖动会让一次 `buildState` 内重复读盘 —— 那时该调大预算或把归档拆片，而不是把缓存改成「缓存结论」。

### 2.5 写侧并发与丢数据 — 空窗、覆盖、退出钩子（第 40 轮）

`work/tmp/audit-40.mjs` 用真实多进程样本测写侧（不是推理）：

| 面 | 实测原始结果 | 结论 |
|---|---|---|
| 并发 `appendJsonl` | 8 writers × 100 行；`cleanLost=0` / `cleanBadLines=0`；半行种子 `halfGoodLines=800` / `halfBadLines=1`（只剩预置那一条） | O_APPEND 单行原子追加在本机复现（A-DSH74），保持不加锁 —— 加锁会让 verify 从 2.0s 变 20.5s |
| 原子写空窗 | `warmRows=3` / `windowRows=0` / `collapsedToEmpty=true` | `writeAtomic` 曾先 `rmSync(file)` 再 `rename`，那个窗口里 `readJsonl` 把 3 行账本静默返回成 0 行（A-172：读失败 ≠ 不存在） |
| 读-改-写 | `markRecallUsed` 双进程 `expectedUsed=2` / `actualUsed=1`；静态表 `economics_rewriteJsonl=1` / `recalllog_writeAtomic=1` | 锁只包写（或完全无锁）时，后写方用旧快照整份覆盖先写方 |
| 进程退出丢统计 | `noFlush_onDisk=0` / `withFlush_onDisk=3` / `lostWithoutHook=3` | `process.exit(0)` 不跑 5 分钟维护点，节流里未落盘的观测统计全丢 |
| 迁移竞争 | `migrateLegacyFiles` 无 `withLockRetry`，在 `lib/index.js:239` / `:306` 启动时各跑一次 | 启动/配置与别的写账本路径之间没有互斥 |

| 修法 | 落在哪里 | 谁在守 |
|---|---|---|
| `writeAtomic` 用 `WRITE_RENAME_RETRIES` 重试 `renameSync`，绝不删目标；仍失败保留旧文件、删 tmp、抛错 | `lib/core/store.js` | 覆盖已存在文件时不删目标、不制造 ENOENT 空窗 |
| `readJsonl` 记 `wasPresent = stamp !== null \|\| jsonlCache.has(file)`，ENOENT 重试 `READ_ENOENT_RETRIES` 次；曾存在仍消失就抛「账本读取时消失，拒绝当作空账本」 | `lib/core/store.js` | 从未存在的账本可以是空；曾经存在的账本被删后必须抛错 |
| `markCovered` / `markRecallUsed` 整段改 `mutateJsonl`（`withLockRetry` + 保留 `badLines`），`touched` / `marked` 为 0 返回 `null` 不写盘 | `lib/core/economics.js` / `lib/core/recalllog.js` | 双进程各认领不同 `callId` / `ids`，最终两条都在；坏行不丢 |
| `migrateLegacyFiles` 整段 `withLockRetry(path.join(stateRoot, ".lock"))`，进锁后重查旧文件；没旧文件不建锁 | `lib/core/store.js` | 两份并存仍合并去重、`.lock` 不残留、重复调用幂等 |
| `process.once("exit", flushAllCatalogs)` 遍历 `pending.keys()` 强制 `flushCatalog`；目录已删就 forget 不 recreate | `lib/core/catalog.js` | `process.exit(0)` 不丢节流里未落盘的统计 |

这不是「再给 append 加锁」：O_APPEND 在 Windows 同分区单行原子追加已用真实并发复现，换文件系统或网络盘时守卫第 1 条会先红。`process.once("exit")` 只覆盖正常退出与 `process.exit`；SIGKILL / 宿主硬崩溃仍丢最近 ≤20 次**观测统计**（统计不是账本真相，`gates.jsonl` / `evidence-ledger.jsonl` 不丢）。读侧重试 3 次 × 5 ms 是窗口兜底，不是无限等待：窗口更长时把错误抛给面板顶部红条，而不是拿空账本假装成功。`withLockRetry` 是同机文件锁，跨机器共享目录不在契约内。谁在守：`test/write-concurrency.test.mjs` 8 个用例。

## 2.6 错误传播与面板新鲜度（第 41 轮，2026-12-02）

`work/tmp/audit-41.mjs` 实测出四个失效模式：① `selfAudit` / `archiveStats` 的局部 catch 把真失败吞成 `audit=null` / `archives={}`；② 成功快照 3 秒 TTL 会遮住之后的账本失败，错误 body 本身也会被缓存并在恢复后重复显示；③ `readCacheStats()` / `catalogWriteStats()` / `archiveCacheStats()` 没有进入统一快照，用户看不见命中率、驱逐、oversized 与退出 flush 钩子；④ HTML 面板 HTTP 500 / 超时只显示错误条，却保留六张卡的旧数字。

修法：局部读失败带上下文抛出；`buildState` 返回 `cacheHealth`；`readState` 用状态目录指纹阻止陈旧成功快照复用，且错误快照不进 TTL；HTML 面板在 HTTP 失败时清空旧 DOM，200 带 `error` 时仍按 A-DSH82 只渲染当前残缺 body 能读到的部分；React 页脚、HTML 面板与 CLI 人读输出都显示缓存健康度。守卫是 `test/error-freshness.test.mjs`，它钉住「失败冒泡、错误不复用、恢复立刻可见、六张卡不留旧数字、cacheHealth 四处可见」。

## 2.7 只读状态快照与运行态版本（第 42 轮，2026-12-03）

`work/tmp/audit-42.mjs` 原始结果：`buildStateOk=true`，但 `PINNED.md` 从 `16 B / seed` 变成 `91 B / # 不许压缩的约束`；真宿主 `/state` 等待 3 秒强制重算后，`.state/kb/PINNED.md` 的 `mtimeMs` 从 `1796228019243.929` 变成 `1796228022298.8975`。因此 `/state`、`status --json` 与面板轮询这些只读入口都在写盘。

修法：`lib/core/state.js` 的 `pinned` 改 `renderPinned(stateRoot, { persist: false })`；状态快照不写 `PINNED.md`，也不写 kpi / 锁文件。`PINNED.md` 只在人跑 `pinned`、pre-step 注入等明确刷新点时更新。

版本一致性：live reload 后 `/state` 已带 `cacheHealth`，但 `/panel` 仍是 `<h1>小智控制台<small>v0.3.45</small></h1>`；源包 `package.json.version=0.3.45`、发布副本 `0.3.53`。发布脚本 bump 后同步 junction 源包版本，避免真宿主读旧号。

守卫：`test/runtime-readonly.test.mjs` 钉状态目录树三次 buildState 不变、`state.js` 不退回默认 `renderPinned`、`release.mjs` 有 `syncSourcePackageVersion(version);` 且能比对源包/发布副本版本；`test/release-script.test.mjs` 钉发布脚本结构与日志。
---

## 2.8 发布失败的原子性与源包版本（第 43 轮，2026-12-03）

失效模式：`released-partial` 的发布也会提前把新版本号写进 `work/dsh-autonomy/package.json`。
profile 里的 `dsh-autonomy` 是指向该目录的 junction，真宿主 `/panel` 的 `readVersion()` 会显示这个未上线版本。
实测（`work/tmp/audit-43-report.json`）：`partialStage=released-partial`、`remoteCount=0`、
`hasReleaseUrl=false`、`hasAssetUrl=false`、`sourceVersionAfterPartial=0.3.55`。

修法：`syncSourcePackageVersion(version)` 只在 `stage === "released"` 后调用。
守卫：`test/release-atomicity.test.mjs` 行为级隔离发布；`test/release-script.test.mjs` 静态钉次序。

## 2.9 发布凭据只存 DPAPI 密文（第 45 轮，2026-12-03）

失效模式：`work/tools/.secrets/token.json` 以明文保存 GitHub PAT（143 B、mode 666），
与 `release.mjs` 的 `resolveToken()` 直接读它 —— 任何能读该目录的进程都能复用，且仓库复制走即泄露。

修法：`scripts/migrate-token.mjs` 一次性把明文转成 `token.enc`（`ProtectedData::Protect(..., CurrentUser)`，
带 SHA256 前 16 位指纹比对，`--verify-only` 可只验不写）；`scripts/token-store.mjs` 负责解密读取并做
`gh[pousr]_` 白名单；`scripts/rotate-token.mjs` 提供轮换（验活 → 写 tmp → 指纹比对 → 原子 rename → 收紧 ACL）。
`release.mjs` 顺序改为 `GH_TOKEN` → `token.enc` → 明文 fallback → GCM。迁移验证通过后明文已删除，
目录内只剩 `token.enc`（ACL 仅当前用户）。

不在账本里：凭据本身从不进入 `.state/`；账本侧仍按第 33 轮脱敏规则抹成 `***`。

## 2.10 结论保真度的分母与「按错误类别覆盖」（第 50 轮，2026-12-05）

失效模式：KPI 的 `fidelity` 用 `total = rows.length` 当分母，而 `judge.js` 旧判据
`pins.length > 0 → carries-numbers-or-constraints` 把「重跑即得的确定性输出」也登记成不可压
（真实状态 4000 行里约 2459 行本就可压），于是保真度长期停在 3.6%，真欠账被噪声淹没。

修法：

1. `lib/core/judge.js` 的 `compressible()` 改成六级判据，顺序即优先级：
   ① 失败类（`outcome` 为 error / suspicious-clean / truncated）→ `failure-evidence`，带 `errorClass`；
   ② `textLike`（成功读取到的文件内容）→ `rebuildable-text`；
   ③ `reversible !== false && isLatencyOnly()`（只有实测耗时、无判别量值）→ `rebuildable-latency`；
   ④ `CONSTRAINT_PINS` 命中（必须 / 顺序 / 不变量 / offset…）或 `discriminatingPins(pins).length > 0` →
      `carries-numbers-or-constraints`，带 `signals`；
   ⑤ `reversible === false` → `not-rebuildable`；
   ⑥ 其余 → `rebuildable-output`。
2. `isDiscriminatingPin()` 增 `^[A-Z]{2,6}$ → false`：`EXIT` / `EOF` / `ELF` 这类缩写是简称不是量值。
3. `lib/core/economics.js` 的 `isLiveDebt(row)` 用当前判据重判每一行；被判可压的行记为「作废」
   （计入 `staleCount`），**不再进分母**，但行本身保留在账本里（不许删证据）。
   重判时 `reversible` 取 `row.reason !== "not-rebuildable"` —— 不可重跑是登记时的事实，不能从文本反推。
4. 新增 `covered-classes.json`（`LAYOUT.coveredClasses`）：键是 `FAILURE_CLASSES` 里的类别名，
   值是 `{ anchorId, at }`。一条锚点显式声明「我解释了这一类错误的成因与修法」，则该类所有未覆盖行
   都算硬覆盖。`autonomy_anchor` 的 `coversErrorClasses` 参数写入；拼错的类别名进 `ignored` 并当场回显，
   不静默生效。

`computeKpi()` 新增返回字段：`unpinnableTotal`（活跃分母）、`staleCount`（被重判作废的行数）、
`coverage.byErrorClass` / `byPins` / `byCallId`。`evidence-ledger.jsonl` 的行新增 `errorClass`（失败类别名）
与 `stale`（重判结果）。

口径：`fidelity = 硬覆盖 / unpinnableTotal`，空库为 `null`（不是 0 —— 0 意思是「一条都没覆盖」，
`null` 才是「还没有可统计的条目」）。第 50 轮实测从 3.6% 提到 31.9%：377 条来自类别覆盖、
69 条来自 pin 命中。剩余 900 余条里，大头是带一次性量值的成功输出
（写锚点等于把观测抄一遍，保持未覆盖是诚实的）。

两条边界，都是实测后改的，写在这里免得下次又被同一处绊：

- **`suspicious-clean` 不占分母**：它表示「看起来成功但措辞可疑」，这个信号有独立通道
  （`tools.json` 的 outcome 计数 + 闸门），不该同时算成「删了重建不了的欠账」。
  310 条里有 249 条 head 是正常输出（截图坐标、Service 目录、job 列表），重跑即得。
  但不粗暴豁免：按 `ok` 重判后仍有 61 条含真实判别信号（`Error:` / `EISDIR`），照样进分母。
- **errno 是判别性 pin 的例外**：全大写缩写（`EXIT` / `EOF` / `ELF`）不是量值，
  但 `ENOENT` / `EACCES` / `EISDIR` 指向具体失败成因。`isDiscriminatingPin()` 用
  `KNOWN_ERRNO`（45 个）先放行、再用 `^[A-Z]{2,6}$` 剔除缩写；一刀切会把 errno 也杀掉，
  现有守卫 `test/coverage.test.mjs` 会立刻报红。

## 3. anchors/ — 锚点分片

一个锚点一行 JSON，按域分片（`android-kernel` / `dsh` / `general` / `refs` / `tooling` / `trap` / `web`）。

| 字段 | 类型 | 含义 |
|---|---|---|
| `id` | string | 锚点 id（`A-xxx`） |
| `title` | string | 一句话概念标题 |
| `fact` | string | 可直接使用的事实 |
| `triggers` | string[] | 触发词（将来靠什么想起它） |
| `links` | string[] | 关联锚点 id（≥1） |
| `domain` | string | 所属域 |
| `kind` | string | `fact` / `trap` / `decision` / `hypothesis` / `evidence` / `capability` |
| `files` | string[] | 可复现路径或命令 |
| `falsify` | string | 反证条件（这条错了会看到什么） |
| `confidence` | string | `verified` / `probable` / `unverified` |
| `evidence` | string | 可核查证据 |
| `samples` | string[] | 否定性断言必须附的样本 |
| `negativeClaim` | boolean | 该锚点是否是一条否定性断言 |
| `sampleBound` | object \| null | 否定性断言的证据强度：`{n, upperBound, strong}`，`upperBound = 3/n`（Rule of three 的 95% 上界）。`n=3 → 1.0` 等于空检验，`n=6 → 0.5`，`n=15 → 0.2`。只有否定性断言才写，其它一律 `null` |
| `missingSamples` | string[] | 还欠哪些样本 |
| `conflicts` | string[] | 与之冲突的锚点 id |
| `pinned` | boolean | 是否「不许压缩」 |
| `source` | string | 来源 |
| `validFrom` / `validUntil` | string | 生效 / 失效时刻（ISO 毫秒 UTC） |
| `supersededAt` | string | 被推翻的时刻（ISO 毫秒 UTC）；与 `validUntil` 同值，分开写是为了让「失效」和「是谁推翻了它」在同一条记录里都能直接读 |
| `supersededReason` | string | 推翻理由（≥12 字符，`supersedeAnchor` 强制）；这是审计时唯一能回答「当初为什么撤」的字段 |
| `supersededEvidence` | string \| null | 推翻所依据的证据（可空） |
| `createdAt` / `updatedAt` | string | 建立 / 更新时刻（ISO 毫秒 UTC） |
| `history` | array | 变更历史（**可选**，只有部分分片的历史行带它） |

---

## 4. kb/ — 知识库（Markdown，人读）

| 文件 | 含义 |
|---|---|
| `PINNED.md` | 「不许压缩」的约束清单（自动生成） |
| `<domain>.md` | 每域一册，四段：`index` / `mechanism` / `constraint` / `open` |

> 域集合：`anchors/` 分片比 `kb/` 多 `tooling`、`web` —— 分片按「有锚点就建册」，知识库按「有内容才建册」，两者不必一一对应。

---

## 5. 多义词表（第 34 轮的重点）

同名不同义是账本最容易坑人的地方。**下表以外的字段名不允许一词多义**，新发现必须先改这里。

| 字段名 | 曾出现的多种含义 | 现状 |
|---|---|---|
| `open` | ① gates 行的未决假设条数（数字）② pending 的 `status:"open"`（字符串）③ `lib/core/kb.js` 的未解问题分区（数组）④ `lib/client.js` 的 UI 展开（布尔） | gates 的那一项**已改名** `openHypotheses`；其余三项分属不同文件、语义自洽 |
| `openCount` | ① 内部变量＝未决假设条数 ② gates 的 suppressed 行字段 | ①已改名 `openHypotheses` ②已改名 `openHypotheses` |
| `reasons` | ① gates 行的判级理由（数组）② `gateLevel()` 返回值的键 | ①账本字段**已改名** `levelReasons` ②**API 不动**（`test/judge-matrix.test.mjs` 依赖） |
| `status` | ① pending 假设状态 ② objectives 目标状态 ③ events 事件状态 | 三套值域分属三个文件，**各自在 §1 的表里写死**；同一文件内不再混用 |
| `reason` | ① gates 行的拦截理由（字符串） | 与 `levelReasons`（数组）分工明确：一个说「这次为什么拦」，一个说「为什么判成这个级」 |

---

## 6. 第 34 轮的其它两条修复

1. **宿主 cwd 前缀不再挤掉命令开头。**
   宿主会把 `[cwd: resolvedFrom="…"; cwdSource="…"] `（**91 字符**）拼在文本最前面，而 `head()` 原来直接 `slice(0, n)` —— 被切掉的正是命令开头。
   实测：evidence-ledger 83% 的 head 带前缀、77% 顶到 500 上限。
   现在 `lib/core/redact.js` 的 `stripHostCwdPrefix()` 先剥前缀再截断，`gate.js` 与 `economics.js:51` 都走它。

2. **临时文件不再留在永久目录里。**
   `writeAtomic` 的临时文件命名 `${file}.${pid}.${ts}.tmp`；进程被 SIGKILL / 宿主重启时它会永远留着（实测残留 `tools.json.1488952.1796035394071.tmp`，38490 字节，9 天前）。
   现在 `writeAtomic` 用 `finally` 清理，并在每次写完后顺手删掉同名的陈旧 tmp（mtime > 10 分钟）。

---

## 7. 历史遗留字段（当前源码无写入点）

| 字段 | 只出现在 | 状态 |
|---|---|---|
| `history` | pending 归档 | 保留：它是历史事实；不写进新代码：没人知道它的准确定义 |
| `fp` | pending | 同上 |
| `occurrences` | pending | 同上 |
| `mustTest` | pending | 同上 |

**保留它们**是因为归档是历史事实；**不把它们写进新代码**是因为没人知道它们的准确定义。

> 第 34 轮的一处自我纠错：`evidenceAt` 一开始被我归到「无写入点」，后来复核 `gate.js:587` 才发现它有写入点（L2 证据补记）。**审计脚本覆盖不全 ⇒ 结论也可能是错的** —— 所以字典里的每个「无写入点」都要重新对源码核一遍。
