# dsh-autonomy 设计文档

> 定位：把「自主学习 / 自主纠错 / 自主强化」从口号落成**宿主里能强制执行**的三条通道 + 八个模块。
> 判定标准不是"我写了规则"，而是"模型不照做时会发生什么"。
>
> 本文件所有机制都对应代码里的一行，所有失效模式都在 `test/scenarios/` 里有对应用例。

---

## 0. 反例驱动：这套东西为什么长成这样

八个模块不是为了覆盖清单，每个都是从一次真实事故反推出来的。事故描述来自上一个会话（xaga 临时 root 项目）。

| # | 事故 | 根因类别 | 对应模块 | 硬拦在哪一行 |
|---|---|---|---|---|
| 1 | 把 `add_key` 的 EDQUOT 误判成 SELinux DENIED，进而否定整条载荷投递通道 | 把"我没找到方法"表述成"这条路不成立" | 失败捕获器 + **否定性断言闸门** | `lib/core/gate.js` `recordFailure()` 写死的假设模板 + `anchors.js` `writeAnchor()` 的 `samples ≥3` 校验 |
| 2 | 只试 skb / dgram 两种通道就判死，第三种 root 配额通道从未试 | 一次失败否定能力 | 工具自发现 + 二十原则文案 | `lib/core/catalog.js` `observeToolResult()` 的 `suspect-unusable` 判定 |
| 3 | 把工具链假象当事实（keyctl 小 buffer 读全 0、adb 拆坏 `grep -E`、toybox 在大文件上 segfault） | 未区分"工具坏了"与"事实如此" | 失败捕获器（全 0 / 截断 / 可疑干净三态） | `lib/core/judge.js` `classifyResult()` |
| 4 | 用 `getuid()` 和 `/proc/status` 判断 cred 是否被改，而这两个都不反映 cred | 未先建立无损观测就盲试 | 验证分级闸门（L2） | `lib/core/judge.js` `gateLevel()` + `anchors.js` verified 必须有 evidence |
| 5 | 等 `adb shell` 返回导致"看起来卡住"，其实只是 rootd 继承了 stdout | 把等待当阻塞 | 永不停止驱动器（停滞检测） | `lib/core/driver.js` `tick()` 的 `readonlyStreak` |
| 6 | 上下文压缩把 `__rb_erase_augmented` 两笔 store 的顺序约束压掉，之后重复撞同一只读页崩溃 | 压缩不区分可重建与不可重建 | 上下文经济学（保真度 KPI + PINNED） | `lib/core/judge.js` `pinReasons()` + `economics.js` `decideCompression()` |

**共同点**：六次里没有一次是"不知道怎么做"，全部是"用错的方法得出了确信的结论"。所以这套插件的核心不是帮模型想，而是**让错误的确认成本变高**。

事故 1 还有一层前五个场景覆盖不到的东西：它的错误不在工具输出里，在**模型自己写的那句话里**。`judge.js` 能看见 `0000000000000000`，看不见「这条路不成立」。所以第 5 个场景（`s5`）把闸门挪到锚点落盘那一刻 —— 否定性措辞要么带 3 个样本，要么改写成「暂未找到方法（试过 X、Y）」。两条路都能走，只是「不成立」不再免费。

### 0.1 第七个案例：插件自己成了事故（2026-11-28，真宿主）

前六个案例都关于"人怎么想错"。第七个是这套插件在真环境里**亲手制造**的事故，也是全部设计里唯一一次由成品造成的破坏，必须原样记下。

**经过**：插件装进 `C:\Users\SGY666\.dsh\profiles\desktop`，用户重启后开始工作。`.state/steps.json` 显示 `tools/pre-execute` 真被调用了 28 次（加载成功）。随后 `.state/gates.jsonl` 涨到 49 行，其中 L14–L41 是连续 27 次 `cancel`；`.state/hypotheses.jsonl` 从 3 条涨到 22 条；用户报告 **「其他对话里出现大量工具调用的报错」**；最终只能从 `dsh.profile.bundles` 里删掉一行才恢复。

**十个缺陷**（每条都有当时的磁盘证据）：

| # | 缺陷 | 现场证据 | 修法 |
|---|---|---|---|
| F1 | **拦截即污染**：被 cancel 的调用仍会走到 `tools/result` 且带 `isError:true`，于是被记成新假设 | 两条 `edit/error` 的 head 都是 `Error: tool call aborted before dispatch` | `index.js` 用 `selfCancelled` 集合认领自己拦下的 callId，回来直接丢弃 |
| F2 | 指纹不含会话/来源，不同工具各记一条同因假设 | 14 个工具 → 14 条 | 由 F3 的封顶与 F9 的隔离共同消解 |
| F3 | `maxOpen` 只判不封：它决定"是否 hard"，不决定"是否新建" | open 3 → 18 | `recordFailure()` 达上限改记 `gates.suppressed`，不新建 |
| F4 | hard 时白名单失效，连 `acp_status`/`skill`/`toolbox` 都被拦 | L14–L41 的 cancel 工具清单 | `gateDecision()` 把只读/观测判定提到 hard 之前，**无条件**放行 |
| F5 | **逃生舱是空壳**：`autonomy_*` 豁免存在，但 8 个工具一个也没注册成功 | 调 `autonomy_resolve` → `unknown tool`；而 `gates.jsonl:13` 里 pre-execute 先给了 allow | 由 F6 的降级路径覆盖 |
| F6 | 注册失败只 `logger.warn`，闸门照常收紧 | 8/8 全失败，无 error 级日志 | 注册结果变显式状态；有失败 → 闸门自动降级为只观测，并注入告警 |
| F7 | ENOENT 也算异常 | `read .state/config.json`（本就不存在）被判 failed-run —— 而它是"配置没写进去"的证据 | `judge.js` `isProbeMiss()`：读取类工具的"没找到"不建假设，只记 `probe-miss` |
| F8 | 词面扫描不分工具 | `read` 读到源码里的 `Unexpected token` 被判 `suspicious-clean`（事故 3 在插件自己身上重演） | `TEXT_ONLY_TOOLS` 白名单：读取类不跑 `FAILURE_WORDS` |
| F9 | 状态不按会话隔离 | 所有会话共享一份 `hypotheses.jsonl` | `loadPending({sessionId})` + 注入也按会话过滤 |
| F10 | **工具定义缺 `output.schema` / `output.render`，真宿主一律拒收** | 修好 F1–F9 装回后，`gates.jsonl` 的 allow 行带 `DEGRADED` 标记（= `registrationHealth.failed` 非空），且工具清单里查不到任何 `autonomy_*` | `lib/tools.js` 定义层统一补 `output`（对照 `dsh-tool-session-query/src/index.ts:46-49` 的 `TEXT_OUTPUT`）；注册结果落盘成 `.state/registration.json`，不再依赖读不到的 logger |
| F11 | `verify-host` 只判「加载过没有」，不判「加载的是哪一版」 | 宿主 20:37:11 启动、`steps.json` 在涨，却判 `loaded-and-working` —— 跑的其实是改坏之前的快照，F10 是否修好从未被验证 | `listStaleSources(hostStart)`：`lib/` 下任何 `mtime` 晚于进程启动的文件都算过期 → `stale-code-needs-restart`，排在 loaded 之前 |
| F12 | 面板 404：`webServer` 上没有 `router` 属性，`typeof router?.get !== "function"` 静默 return | 用户看到卡片渲染了但「读取状态失败：HTTP 404」；服务端零日志 | 照 `dsh-zh-thinking/lib/api.js` 的真实契约：`webServer.register({kind:"exact", path, handler})` + `ctx.effect`，前缀 `/dsh-autonomy/api/*` |
| F13 | 拦截粒度是「工具名」：一次 `npm run verify` 失败 → 之后所有 `pwsh`（连 `echo ok`）一起被拦 | `open=3 ≥ hardAfter` 后 `pwsh` 与 `edit` 整类被拦，连修它们所需的工具也被锁死；`gates.jsonl` 的 cancel 行可证 | 第二拦截点改成「同一条命令」：`invocationKey(name, args)`（数字归一成 `#`，400 字符上限）；`adb reboot` 从不可逆表删除（设备重启可恢复） |
| F14 | 宿主层中断 `ABORTED_BEFORE_DISPATCH` 被记成失败 → 假设 → 更紧 → 更多中断 | 工具表里 `pwsh 141 次 72%`、`edit 94 次 84%` 的失败模式都是它 | `captureResult` 按宿主错误码豁免，只记 `external-abort` 痕迹；**对照：真实失败仍记假设** |
| F15 | **叙述里的退出码**：`extractExitCode` 全文搜第一个 `[exit code: N]` | `autonomy_resolve` 打印被关闭假设的原文（含旧退出码）→ 「关闭假设」这个动作被判 exit:1 → 新假设 → 关闭它 → 再建；铁证 `H-082 [read/error] exit:3` 是读测试文件读到的字面量 | 只认最后一个非空行**行末**的 `/\[exit code:\s*(-?\d+)\]\s*$/i`；叙述中间出现的一律不算 |

**F10 是在修完前九个之后才暴露的**，值得单独说一句：本地测试的假 `ctx.tools.register` 是恒等收集，**从不校验定义形状**，所以 7 个场景 223 条断言全绿也没发现它 —— 宿主拒收全部 8 个工具，而插件自己毫无察觉，还照常收紧闸门。这正是事故 3（把工具链假象当成事实）在一个更隐蔽的层面重演：**测试用的替身太宽容，等于没测**。判据不在源码里，只在 `.state/registration.json` 里 —— 所以那份文件必须是插件在 `apply` 时就写出来的，而不是等出事后去猜。

**根因一句话**：`gateDecision()` 的旧语义是「有 ≥1 条 open 假设就 cancel 一切非豁免调用」，而唯一能降 open 的通道因 F5 不存在 —— 于是插件把唯一的出口焊死了。

**修法不是调参数，是改语义**。新语义写在 `lib/core/gate.js` 的 `gateDecision()` 注释里：

> 拦「推进世界」，不拦「看清世界」；默认放行，只在能说清"为什么这次一定不产生新信息"时拦。
>
> 只有两个拦截点：① **不可逆操作 + 有未决假设**；② hard 之后**重复同一个工具**。

**代价必须说清**：闸门强度从"任何推进都拦"降到"不可逆才拦"，这是**用强度换可住性**。原设计想要的是"逼你先承认有个现象没解释"，但实现成了"什么都别做"。一个把你锁死的约束不是约束，是故障。

**这次事故暴露的方法论缺口**（比代码缺陷更重要）：前六个场景测的都是「拦住没有」，没有一个测「拦住之后还能不能活」。`s7-gate-livelock.mjs` 补的就是这一半 —— 它回放 `gates.jsonl` 的每一种形态，包括"我自己拦下的调用不会变成新燃料"。

**F11–F15 是修完 F1–F10 之后、在真宿主里连续踩出来的**。它们的共同形态值得单独写一句：**每一个都是「插件自己的观测/输出，被插件自己当成了世界的事实」** —— verify-host 把「跑过」当成「跑的是这版」（F11）；闸门把自己 cancel 的结果记成失败（F1）；把宿主的中断记成能力失败（F14）；把自己的回显文本里的退出码记成本次失败（F15）。事故 3（把工具链假象当事实）在插件身上换着形态重演了四次。对应的通用修法只有一条：**判定「这次失败」之前，先问「这个输出来自世界，还是来自我自己」**。

---

### 文件名改名对照（2026-11-30）

本文档的历史章节里出现的 `hypotheses.jsonl` 是**当时的真实文件名**，今天叫
`evidence-ledger.jsonl`。改名原因见 `lib/core/store.js` 的 `LAYOUT` 注释：那个文件存的是
「每条不可压条目的判定结果」（outcome / 信号 / 被谁覆盖），不是「未关闭的假设队列」
（那是 `pending.jsonl`）。旧名把两者混成一件事，我自己就曾拿它当假设队列读、还写错过统计。

历史叙述保留旧名是有意的 —— 那些事故发生在改名之前，改成新名就是伪造现场。
只有「现在的状态」才用新名。

## 1. 架构：三条通道 + 三层落盘

### 三条通道（都在 Cordis 钩子上，不是我自己的约定）

| 通道 | 钩子性质 | 用途 | 代码 |
|---|---|---|---|
| 事前 | `tools/pre-execute` **waterfall** | 拦截/要求确认；同时做工具观测与步数节拍 | `lib/index.js` `guard()` |
| 事后 | `tools/result` **事件** | 强制把异常结果转成待证伪假设；登记不可压条目 | `lib/index.js` `captureResult()` |
| 主动 | `agent/pre-step` **waterfall** | 每步前把未完成目标 / 未决假设 / 进度节拍注入 messages | `lib/index.js` `injectReminder()` |

**安全不变量（写死，不可配置）**：
- 两个 waterfall 都是先 `await next()` 拿到 `decision`，再用内层 try 装饰；任何内部异常都 `return decision`。
- `next()` 只调用一次；**绝不返回 `undefined`**（宿主 `preStep()` 会读 `decision.kind`，undefined 会让每个 turn 抛 `Cannot read properties of undefined`）。
- 上游已给出非 `allow` 决定时原样返回，不覆盖。

### 三层落盘（`<stateDir>` 下）

```
anchors/<domain>.jsonl   原子锚点（A-001…），追加写；mergeAnchor 就地合并但留 history
index.json               倒排索引 + 邻接表（rebuildIndex 重建，可丢弃）
kb/<domain>.md           四段分片知识库（索引/关键机制/约束/未解问题）
pending.jsonl            待证伪假设（H-001…）
gates.jsonl              每次闸门判定留痕（谁被拦、为什么）
evidence-ledger.jsonl    每条不可压条目的判定结果（待锚点覆盖）
objectives.jsonl         目标栈
steps.json / kpi.json    步数节拍 / KPI 快照
tools.json               工具观测与可用性判定
events.jsonl             锚点/能力/闸门事件流
config.json              面板或用户改的开关（优先于 cordis.patch.yml）
kb/PINNED.md             导出给压缩器的「不许压缩」清单
kb/ANCHORS.generated.md  锚点人读视图
```

`stateDir` 解析顺序：`config.stateDir` → `DSH_AUTONOMY_STATE` → 包目录下 `.state`。
`link:` 安装时包目录就在项目里，所以默认状态目录落在 `work/dsh-autonomy/.state`，**不会散到桌面或 %TEMP%**。

---

## 2. 模块清单（按加入顺序）

### 2.1 失败捕获器

**触发条件**（`judge.classifyResult`）：`needsHypothesis(outcome) === true`，即除了干净 `OK` 以外的五种：
`ERROR`（`isError` 或 `[exit code: N≠0]`）、`EMPTY`（无文本）、`ALL_ZERO`（≥8 字符且全 0）、`SUSPICIOUS_CLEAN`（成功码但正文含 `permission denied` / `segmentation fault` / `syntax error` 等 15 类措辞）、`TRUNCATED`（含 `[truncated]` 等标记）。

**数据结构**（`pending.jsonl` 一行）：
```json
{ "id": "H-001", "fingerprint": "a1b2c3d4e5f6", "tool": "pwsh", "outcome": "all-zero",
  "signals": ["all-zero"], "args": {...}, "head": "<原始输出前 600 字符>",
  "hypothesis": "本次 pwsh 调用以 all-zero 结束（信号：all-zero）。待证伪：这是「参数/环境/工具链」问题，还是「能力本身不存在」？",
  "mustTest": ["换 ≥3 个不同样本（换参数/换路径/换工具）", "对每个样本记录原始错误文本", "确认工具链自检输出不是假象"],
  "occurrences": 1, "status": "open", "createdAt": "..." }
```

**落盘**：`<stateDir>/pending.jsonl`。

**机制要点**：
- 同 `fingerprint`（`sha1(tool + 归一化参数)` 前 12 位，数字归一成 `#`）的失败只累加 `occurrences`，不新建假设 —— 防刷屏，同时让"重复同样的东西"可计数。
- `head` 保留原始输出片段：**压缩也删不掉**（它进 pending.jsonl，不进对话上下文）。
- 假设文案**写死**了"参数/环境/工具链"与"能力本身不存在"的并列，模型想单方面放大成后者时，上下文里先看到的是前者。

**失效模式（已知）**：
- 只看文本形态，不读语义。一个真正成功的命令如果正文里恰好出现 `permission denied`（比如 `cat` 了一个含该词的日志）会被判 `SUSPICIOUS_CLEAN`。**代价是有意选的**：宁可多一条待证伪假设，也不要放过一条假象。
- `ALL_ZERO` 阈值是 8 字符，对于"本来就该是单个 0"的输出会误判。缓解：这类输出通常很短，`head` 会暴露原文，`autonomy_resolve` 一条证据即可关闭。
- 不含退出码的失败（比如宿主返回 `isError:false` 但内容明显是错）只能靠 `SUSPICIOUS_CLEAN` 的 15 条措辞兜，属于覆盖不全。

**真宿主事故后的四条加固**（2026-11-28，详见 §0.1）：
- **不捕获自己造成的失败**（F1）：`tools/pre-execute` 拦下的调用，其结果仍会回到 `tools/result` 且带 `isError:true`。插件用 `selfCancelled` 认领这些 `callId` 并丢弃 —— 否则「拦一次 → 多一条假设 → 更紧」会变成自锁环。
- **探测未命中不是失败**（F7）：读取类工具报 `ENOENT` / `no such file` / `不存在` 时只记 `gates.probe-miss`，不建假设。写入类报同一个错误仍是失败（`isProbeMiss()` 只在 `TEXT_ONLY_TOOLS` 上生效）。
- **读取类不跑词面扫描**（F8）：`read` 读到源码注释里写着 `Unexpected token`，说明文件里有这四个字，不说明任何东西失败了。`TEXT_ONLY_TOOLS` 白名单之外的未知工具仍照旧扫词（宁可误报）。
- **上限只判不封是缺陷**（F3）：`maxOpen` 曾只决定"是否 hard"，不阻止新建，真宿主里 open 从 3 涨到 18。现在达上限即不新建，改记 `gates.suppressed`。

---

### 2.2 验证分级闸门

**两级拦截设计**（`gate.gateDecision`）：

| 状态 | 只读/观测型工具 | 同工具换样本重试 | 推进型工具 | 不可逆命令 |
|---|---|---|---|---|
| 无未决假设 | 放行 | 放行 | 放行 | 放行 |
| 有未决假设（未达阈值） | 放行 | **放行** | 放行 | **cancel** |
| 同类失败 ≥ `hardAfter`(3) 或未决 ≥ `maxOpen`(3) | **放行** | **cancel** | **cancel**（仅限同工具） | **cancel** |

**这张表是事故后重写的，不是初版。** 初版第二行是「推进型 → cancel」、第三行是「观测型 → cancel」（`autonomy_*` 除外），而真宿主里唯一能降 open 的工具恰好是 `autonomy_*` —— 它又没注册成功。结果：闸门把所有出口焊死，整个 profile 不可用（§0.1）。

**现在的判据只有两条**（`gate.gateDecision`）：

1. **不可逆操作 + 有未决假设 → cancel**。写盘/刷机/推生产之前，先承认手上还有没解释的现象。
2. **hard 之后重复同一个工具 → cancel**。同一个工具再试一次确实不产生新信息。

其余一律放行。**只读/观测型工具无条件放行**，包括 hard 状态 —— 拦「推进世界」不拦「看清世界」，这条边界比 hard 等级更优先（F4：事故里连 `acp_status`、`skill`、`toolbox` 都被拦了，模型连自救的工具都拿不到）。

**为什么"同工具换样本"必须放行**：假设里写着"必须换 ≥3 个样本再判"。如果闸门把第 2、3 个样本也拦了，模型唯一能做的是草率写个证据把闸门关掉 —— 那正好复刻事故 2。这条不是宽松，是消除自相矛盾。上限由 `hardAfter` 兜住，不会无限刷。
（此条是实测发现的缺陷：初版把软闸门写成"只放行观测型工具"，`test/scenarios/s2` 直接暴露。）

**强度换可住性，这个代价必须明说**：闸门从"任何推进都拦"降到"不可逆才拦"。原意是"逼你先承认有个现象没解释"，实现成了"什么都别做"。**一个把你锁死的约束不是约束，是故障。** 补偿手段不是把闸门重新收紧，而是 `agent/pre-step` 每轮把未决假设摆到眼前 —— 提醒可以每轮出现且零成本，拦截不能。

**L0/L1/L2 判定**（`judge.gateLevel`）：满足任一即 L2 —— 自我声明 L2 / 与旧锚点冲突 / 异常地干净 / 不可逆 / 可疑干净；ERROR 归 L1；批量操作归 L1；其余 L0。

**L2 的硬约束落点（两条）**：
1. `anchors.writeAnchor()` 拒绝 `confidence=verified` 但没有 `evidence`（≥8 字符）的锚点 —— "结论要写进交付物"那条 L2 条件的强制实现，不能只在提示里说。
2. **L2 证据链**（`gate.unresolvedL2` / `markEvidence`）：每次工具结果判出 ≥L1 就写一条 `kind:"level"` 审计，L2 的条目 `evidenceRef: null` 记作**欠账**；`autonomy_anchor`（带 `sourceCallId`）或 `autonomy_resolve`（`makeAnchor`）补上后销账，`pre-step` 每轮把欠账摆到眼前，直到补完。

为什么不直接拦：L2 的五条（不可逆 / 结论用于下一步 / 与旧信念冲突 / 异常地好 / 进交付物）**都是该做的事**。拦它等于让模型绕开，正确的收紧点是"做完必须能说清凭什么"。这也是这一段曾经的缺口 —— `gateLevel()` 早就写好，却**一个调用点都没有**，判级只是装饰（和 `autonomy_goal`/`webServer` 完全同类，见 A-DSH35）。

**数据结构**（`gates.jsonl`）：
- 拦截记录：`{ ts, kind:"cancel", tool, callId, reason, open, step }`
- 判级记录：`{ ts, kind:"level", level, reasons, tool, callId, outcome, evidenceRef }`
- 探测未命中：`{ ts, kind:"probe-miss", tool, callId, outcome }`（F7）
- 超过上限被压下：`{ ts, kind:"suppressed", tool, callId, outcome, signals, openCount, maxOpen, head }`（F3）
- 降级标记：`kind` 记录里带 `degraded: true` 时表示当次判定发生在工具注册失败之后（此时一律放行，见 F6）

**失效模式**：
- 工具名是唯一判据，"推进型"与"取证型"由固定名单决定（`EXEMPT_READONLY` 13 个 + `OBSERVATIONAL` 13+ 个）。名单外的取证工具会被误拦 —— 缓解办法是用 `autonomy_` 前缀或只读工具取证。
- 会话隔离依赖 `execution.agent.session.id`。拿不到 id 时 `loadPending` 不过滤，退化为全局共享（真宿主事故的形态）。这是**已知的降级路径**，不是保证。
- L2 欠账只按 `callId` 销账。宿主不给 `callId` 的调用（理论上存在）会一直挂账 —— 这时只能靠 `autonomy_resolve` 的 evidence 手动覆盖，或改 `gates.jsonl`。
- **工具注册失败时闸门自动全放行**（F6）。这是刻意的：没有 `autonomy_resolve` 就没有降 open 的通道，收紧只会把人锁死。代价是"插件半残时它不再保护你"—— 但会以 error 级日志和每轮注入的方式说明这一点。

---

### 2.3 锚点记忆网络

**触发条件**：模型主动写（`autonomy_anchor action=write`）；或关假设时 `makeAnchor=true`。

**硬校验**（`anchors.writeAnchor`，缺一不可）：
`title` ≥4 字符 / `fact` ≥8 字符 / `triggers` ≥1 / `falsify` ≥6 字符 / `links` ≥1 且必须指向已存在 id / `kind` 与 `confidence` 枚举合法 / `verified` 必须有 `evidence`。
第一条锚点允许无 links（`allowFirstAnchorWithoutLinks`），之后强制有 —— 否则库起来后就全是孤岛。

**否定性断言闸门（事故 1 的机器化）**：
`fact` 或 `title` 一旦命中否定性措辞（不成立 / 不可能 / 不可行 / 做不到 / 被拒绝 / 行不通 / 无法复用 / 无法加载 / unsupported / not possible …），就必须给 `samples` **≥3 条**，每条 ≥6 字符且写清「样本是什么 + 得到什么原始结果」；`0 < samples < 3` 时拒绝文案会说「当前 2 条，还差 1 条」。

理由不是"要求严谨"，是**事故 1 的真实代价**：xaga 那次把 `add_key` 的 EDQUOT（配额）读成 SELinux DENIED，只试了 skb / dgram 两条通道，就写下「投递通道不成立」，导致后来整条路径连试都不试。危险的从来不是"结论错了"，而是**措辞把「我没找到方法」升级成了「这条路不存在」**。3 这个数字来自 AGENTS.md 第二十原则，不是拍的。

**诚实豁免**：`SOFT_CLAIM`（暂未找到 / 未尝试 / 还没试 / 待验证 / 不确定 …）一旦出现，就不算否定性断言，不要求样本。这是刻意留的口子 —— **「暂未找到方法（试过 X、Y）」是有价值的陈述，「这条路不成立」不是**，机制必须让人能选前者。拒绝文案里也直接给出这条替代路径，而不是只说不许。

落盘后 `record.samples` 与 `record.negativeClaim: true` 一并保存：没有这一栏，三个月后没人知道当初试了几条通道。

**数据结构**：
```json
{ "id": "A-012", "title": "...", "fact": "...", "triggers": ["...","..."],
  "links": ["A-003","A-017"], "domain": "kernel", "kind": "trap",
  "files": ["..."], "falsify": "...", "confidence": "verified",
  "evidence": "E-003 / lib/core/gate.js:118", "pinned": false,
  "samples": ["skb 通道：EDQUOT，配额 200 字节", "dgram：EDQUOT，配额 20 字节", "root 通道：未尝试"],
  "negativeClaim": null,
  "source": { "callId": "call-7" }, "createdAt": "...", "updatedAt": "..." }
```

**检索（`anchors.recall`）**：不是关键词匹配，也**不是**"触发器命中 or 整串包含"的两段式。三路加权求和：

1. **触发器命中** → 每个 +1.0，`_why = "trigger:<词>"`
2. **文本层**（始终参与，不是退路）→ 标题含候选词 +0.35/词、事实含 +0.15/词，上限 1.5，`_why = "text:<n>项"`
3. **图扩散** → 1 跳 ×0.4、2 跳 ×0.15，`_why = "hop1"/"hop2"`

**候选词** = 英文/数字 token（≥2 字符）+ **中文 2-gram 滑窗**。中文没有空格，整句当一个 token 会让"自锁"永远匹配不到"锁死"；2-gram 不解决同义，但解决"换一种说法就一条都取不到"——实测那是更常见的失败。

**三条确定性约束**（都是 2026-11-29 审查里实测出来的，不是设计洁癖）：
- 分数先按 4 位小数的整数比较 —— 图扩散是浮点累加，同样的分数在不同遍历顺序下会差最后几位，直接比浮点会让同一份数据给出不同排序。
- tiebreak 用**标题**而不是 id —— id 按写入顺序发放，换个顺序同一组标题会拿到不同 id。
- 图扩散**每一跳先收集全部入边、取该跳内最大 base，再统一写分** —— 旧实现边走边写 + "已激活就跳过"，于是同一个邻居只有第一个到达的边算数。实测同一份数据、相反写入顺序，中心锚点分别拿到 1.40 与 0.54（两条入边的 base 是 3.5 与 1.35）。

**实测召回质量**（`test/recall-quality.test.mjs`，20 条锚点 / 10 个查询 / 反向写入顺序对照）：
- Top-1 命中 **8/10**（旧实现 5/10）
- 相反写入顺序 top-3 完全一致；同一数据连查两次完全一致
- 无关查询（"今天天气怎么样适合出去玩吗"）召回 0 条
- **已知天花板**：无 embedding 就没有同义能力，`开放词 → 触发词里写作 maxOpen` 这类子串/换词查询仍会漏。这条限制写成了 `KNOWN_MISSES` 断言 —— 将来修好了它会红，逼更新认知。

**为什么不去掉触发器只做全文匹配**：触发器是人**主动**写的"将来我会用什么词想起它"，是意图；全文匹配是统计巧合。两者权重不同，但都不能省 —— 只靠触发器，模型现编的问法取不到；只靠全文，短查询会把整个库拉进来。

**失效模式**：
- `links` 只有"至少 1 条"，没有上限、没有类型标注 —— 稠密之后 2 跳扩散会把整个库拉进来。当前靠 top-k 截断兜，属于粗糙。
- **`mergeAnchor` 是就地合并**，不是「追加新版本 + mergedInto」—— 2026-11-29 审查发现文档原先这样写，而 `mergedInto` 在代码库里一次都没出现过。现在每次合并往 `record.history` 追加一条变更摘要（合进来的 fact/triggers/links/files、置信度从几到几、时间戳），所以能回答「上个月我往这条里塞了什么」；但**不能**回滚到合并前的完整状态（那需要版本表，不在当前范围）。为什么接受这个限制：真正的问题不是「能不能回滚」，而是「三个月后看不出来源」；history 解决了后者，前者在一次误合并时可以用备份的 jsonl 手工恢复。
- 触发词质量完全依赖模型。差触发词 = 永远想不起来。**缓解**：文本层现在始终参与，所以"触发词写得差但标题/事实写清楚了"仍能被召回；这不是替代品，只是兜底。
- 中文 2-gram 会产生大量噪声词（"的是"、"一个"），它们命中标题的机会不低。当前靠权重低（0.15/词）压住，压不住时表现为"噪声条目排在第二三位"——属于可接受劣化，不是正确性问题。

**Markdown 双向通道（`lib/core/mdimport.js`）—— 否则模块 3 在真机上等于空库**

项目里存在**两套**锚点：人写的 `work/refs/ANCHORS.md`（实测 174 个 `### A-xxx` 块，AGENTS.md 第六原则要求每条事实都落这里）和插件写的 `.state/anchors/*.jsonl`。刚做完召回改造时，插件库是 **0 条** —— `autonomy_recall` 在真机上召不回任何东西，模块 3 只是"实现了"。

**解析器是被真实文件逼出来的，不是按设计稿写的**。三轮硬数字：初版只认 `- **事实**：` ⇒ **6/174**；补「无 `- ` 前缀」「粗体后带`（说明）`」「更多字段名」⇒ **58/174**；把续行规则从「必须缩进」改成「非空、非 `---`、非 `#` 开头就接回上一字段」⇒ **163/174**（A-065 的事实正文整段在 ``` 代码块里，缩进规则接不住）；再给否定性历史条目开口子 ⇒ **174/174**。

四条从真实文件里学到的规则：
- 同字段写多次要**拼接**而不是覆盖（A-DSH10 里有三条 `- 事实：`，覆盖只剩最后一条）。
- 无「事实」时退到 `动作 / 教训 / 结论 / 下一步`（A-068 只写了「动作」）。
- 编号要**归一化**：`A-DSH7` 与 `A-DSH07` 指同一条，`A-<n>` 补 3 位、`A-XXX<n>` 补 2 位。
- 关联里的 `→ A-002（符号解码）` 要把括号说明剥掉。

**导入必须两阶段**。第一版边写边校验，**143/174 条关联被裁掉** —— 因为 `links` 指向的条目可能排在同一份文件的后面，此时库里还不存在。现在：阶段 A 全部写入且 `links: []`（带 `allowFirstWithoutLinks + skipLinkCheck + skipIndex + allowNegativeWithoutSamples`，逐条重建索引是 O(n²)）；阶段 B 按 domain 回到 `anchorFile` 用 `mutateJsonl` 统一补 links，只留真存在的，其余进 `droppedLinks` 报告点名，最后 `rebuildIndex` 一次。

两个只为导入存在的口子，注释都写明「工具层永远不传」：
- `skipLinkCheck` —— 绕过「至少 1 条 links」（导入时关联是整批建立的）。
- `allowNegativeWithoutSamples` —— 历史条目当年没记样本，放行但写 `record.missingSamples = true`，**不装合格**。断言「某条路不可行」却拿不出样本，是这套机制最想防的形态；导入既不丢它也不给它合格证。

**实测**：`import ..\refs\ANCHORS.md` → 174 块 / 新导入 174 / 已存在 0 / 2 条关联指向库外被裁并点名（`A-DSH13 缺 A-DSH07`、`A-DSH95 缺 A-DSH94`）；**幂等复跑 → 新导入 0 / 已存在跳过 174**。往返（导出 → 再解析 → 再导入）后每条 `links` 不变，`test/mdimport.test.mjs` 10 条断言盯住这些。

**失效模式**：Markdown 结构再变（比如新加字段名）会静默丢掉那一段正文 —— 现在的兜底是「无事实就退到动作/教训/结论」，兜不住时该条会进 `skipped` 报告而不是消失；但 `skipped` 只在 CLI 输出里，工具层看不到。

---

### 2.4 局部知识库

**触发条件**：`autonomy_kb action=add`（写）、`digest`（读压缩视图）、`pinned`（导出不许压清单）。

**结构**：每域一个 Markdown，固定四段，缺段显式写"（空）"—— 空段本身是信息：
`## 索引` / `## 关键机制` / `## 约束` / `## 未解问题`。

**强制**：`add` 必须带 `anchorId`，且该锚点**必须已存在**（挂 A-999 会被拒）。知识库条目不是散文，是"能追到锚点"的可验证断言。

**压缩视图（`kb.digest`）**：按 `pinReasons` 打分排序，带数值/约束的条目优先；超预算的**直接裁掉并计数，不做摘要** —— 摘要一条约束比删掉它还危险。

**失效模式**：
- 四段是固定枚举，跨域混合主题（比如"内核 + adb"）会挤在一段里。
- 没有并发控制之外的版本管理：`writeShard` 是全量重写，两次并发写会互相覆盖（`withLock` 只保护单次写，不保护读-改-写窗口）。**2026-11-30 第 17 轮修掉其中最痛的三处**：`driver.js` 的 `setObjective` / `updateObjective` / `tick` 都是「读全量 → 改 → 写全量」且锁只包住最后一笔写，实测 12 个并发子进程都自报成功、`updateObjective` 最终只留下 11 条 note（步数账本同理会少记，而少记事后完全看不出来）。改法：三处都走 `store.js` 早有的 `mutateJsonl`（`tick` 走 `mutateSteps` 包 `withLockRetry`），`test/concurrency.test.mjs` 第 4 段锁住「12 个进程各加一条 note，一条都不许丢」。讽刺的是 `mutateJsonl` 的注释里就写着「锁只包住写的话，其中一方最终只剩 0 行」—— 工具在，只是新代码没用它（与 A-142 同类）。`kb.writeShard` 仍是纯 `withLock` 单次写，属已知限制：知识库是幂等全量覆盖（同一分片两次写结果相同，丢的是中间态不是数据）。

---

### 2.5 主动联想器

**触发条件**：每次写锚点、每次写知识库条目、每次关假设。

**强制动作**：
1. 写锚点缺 `links` → 拒绝，并**回传候选关联**（按 `associationScore` 算出的 top 5，附命中信号与分数）。候选为空时明确说"候选关联：无 —— 自己挑一条最相关的旧 id"，而不是放过。
2. `associationScore` = trigger 0.55 + domain 0.25 + token Jaccard 0.2，**要求 ≥2 个信号才算 related** —— 单一信号太容易假阳性。
3. 新事实落地时要求回答"和哪两条旧锚点冲突或互补"：实现方式是"必须给出 links 且必须已存在"，冲突/互补的语义判断仍由模型给出（写进 `fact` 或 `falsify`）。

**失效模式**：
- 关联是**结构性强制**（必须有边），不是**语义性验证**（边是否成立）。模型可以填一条毫无关系的旧 id 过关。缓解：`recall` 会显示 `_why`，但闸门不会复核。
- 冲突检测没有自动实现。与旧锚点矛盾的判断只体现在 `gateLevel` 的 `conflicts-with-anchor` 条件（需要模型自报），没有做锚点间的语义比对。

---

### 2.6 工具自发现

**诚实前提（实测）**：宿主的 `ctx.tools` 只暴露 `register / guard / checkGuards / restrict`，**没有确认存在枚举接口**。所以本模块不假装能"枚举注册表"。

**三条真实信号**：
1. **被动观测**：`tools/pre-execute` 记调用与参数形态，`tools/result` 记结果与失败模式 → `tools.json` 每工具 `calls / ok / fail / outcomes / argShapes / failureModes / successRate / verdict`。
2. **主动探测**：`autonomy_scan action=probe` 只读 ownKeys，有 `list/entries/keys/all/values` 就报告，没有就如实写"不可枚举（可见方法：…）"。
3. **读能力清单**（`catalog.learnFromResult`）：宿主不给我们枚举接口，但**答案就写在工具输出里** —— `toolbox action=catalog` 列外部工具与安装状态，`skill_catalog` 列 skill，MCP 工具名带 `mcp__server__tool` 命名空间。被动解析这些输出，等于让宿主自己告诉我们有什么。落盘 `tools.json` 的 `discovered = { mcp[], skill[], tool[], updatedAt }`，`autonomy_scan status/diff` 与面板都展示。

**第 3 条必须带来源白名单**：只解析 `toolbox` / `skill_catalog` / `skill` 三个工具的输出。别的输出里满是反引号包起来的标识符（代码、路径、变量名），把它们当工具名登记进来，`tools.json` 就成了一座垃圾场 —— 比没有清单更糟，因为没有地方告诉你哪些是真的。

**判定规则**：`calls ≥ 3 && ok === 0` → `suspect-unusable（≥3 次全失败：可能是环境限制，不是能力不存在）`；有成功有失败 → `flaky`；有成功 → `usable`。

**能力增量**：`tools/change` 事件 + `diffCapabilities` 的 `fresh / flipped` + `learnFromResult` 返回的新增名单 —— 回答"这轮新出现了什么、什么状态翻转了"。

**失效模式**：
- 观测与闸门曾经耦合（`observeToolCall` 写在 `if (!config.gateEnabled) return` 之后），关闸门就连统计一起关掉。**已修**：观测移到最前，与拦截解耦（`lib/index.js:186-196`）。
- 没有"安装新工具"的能力 —— 只发现、不集成。集成需要 toolbox / plugin_manager，属于模型的动作，不是插件能替它做的。
- 参数形态只记 key 集合，不记值。所以"同一工具不同参数导致成功/失败"只能靠 `failureModes` 的文本间接看出来。
- 清单解析是**正则启发式**：`skill` 与 `tool` 两个模式只能认小写名（`[a-z][a-z0-9._-]`）。好处是天然排除 `useState` 这类驼峰代码标识符；坏处是会漏掉合法但带大写的工具名。宁可漏，不可脏 —— 漏了下一次调用会被 `observeToolCall` 补上，脏了没有东西能清理。
- 只在**读到清单**时才知道有什么。宿主新装一个工具而没人跑过 `toolbox action=catalog`，本插件不会知道。这一条无法靠插件解决：`tools/change` 事件只告诉我们"注册表变了"，不告诉内容。

---

### 2.7 永不停止驱动器

**能力边界（必须写在前面）**：宿主**没有**"turn 结束后自动续跑"的钩子 —— 这是**穷举**得出的，不是"我没找到"。方法可复现：正则扫全部已装插件，聚合出 36 个真实钩子名，`agent/continue`、`agent/resume`、`agent/turn-start`、`turn/start`、`autoContinue`、`agent/auto-continue`、`agent/turn-continue` **全部零命中**；唯一相关的 `agent/turn-stopping`（`dsh-mnemon/lib/index.js:13603`）是单参、不调 `next()`、返回值被丢弃的事件型通知，`finishTurn` 里只起后台 review job，不开新 turn。`turn/end` 只存在于 session 事件流（`dsh-mnemon/lib/index.js:15062`），是通知不是 waterfall。要真做到必须改宿主，不是写插件。所以"永不停止"只能落成三件事：

1. **目标栈落盘**（`objectives.jsonl`）：`autonomy_goal set/update`。`blocked` 必须给 ≥12 字符理由 —— 允许停，但必须说明为什么停。
2. **进度节拍注入**（`reportEvery`，默认 25 次工具调用）：`agent/pre-step` 注入一条 ≤6 行的进度要求 + "汇报是插入不是替代，汇报完立刻继续"。
3. **停滞检测**（`stallAfter`，默认 20）：连续只读调用无写入产出 → 判定停滞，注入里点名"连续 N 次只读、无产出，是卡住还是在取证？"（对应事故 5：把等待当阻塞）。

**失效模式（结构性）**：
- 模型仍然可以在不违反任何闸门的情况下结束回合。插件只能让"结束"留下痕迹（目标是 active、节拍未汇报），不能阻止。
- 停滞检测只看"只读 vs 写"比例，无法识别"在推进但一直在读"的合法工作（比如大规模代码审查）。
- 若把 `reportEvery` 设成 0，节拍就没了，只剩目标栈和停滞检测。

---

### 2.8 上下文经济学

**KPI 定义（关键）**：`fidelity = 不可压条目里「有凭据的硬覆盖」比例`。**不是 token 用量。**
判定标准是"删了之后还能不能重建这条推理"。

**两把尺子，不能混用（2026-11-30 第十一轮审查修掉的真缺陷）**：
- 判「该不该压」要**宽**：`pinReasons`（7 类）——`0x` 地址/十六进制、errno 集合、`offset/vaddr/cred/addr` 等词、`constraint/invariant/must/禁止/不得/必须`、带标签的数值（`offset: 0x8`）、单位数值（`3.2ms` …）、失败原文。命中就该留。
- 判「是否已被锚点覆盖」要**严**：`discriminatingPins` 先剔掉 `GENERIC_PINS`（必须/禁止/exit code/errno/panic/offset…）。这些词任何一份复盘都带着，撞上不等于有人真的接过这个数。
- 事故现场：旧实现拿同一个 pins 交集同时干这两件事，`"必须"` 一个词就覆盖了 **372 条**；标称 454 条覆盖里 **218 条**拿不出凭据，保真度虚高近一倍（12.6% → 实际 6.5%）。
- 所以 KPI 给两档：`fidelity`（硬，只认 `coveredVia:"callId"` 或「非通用 pin 命中」｜**6.5%**）、`fidelityLoose`（宽，含无凭据的历史标记｜12.6%），并单列 `coverage.claimedButWeak`（**218**）——被虚高过的那部分必须被点名，不许悄悄留着。
- 覆盖记录写 `coveredVia: "callId" | "pins"` 与 `coveredPins`（哪几个 pin 认领的）。**没有证据的覆盖等于没覆盖。**
- **四个出口必须同口径（2026-11-30 第十二轮审查补的真缺陷）**：同一个保真度会在四处显示——`autonomy_state` 工具文本、独立控制台卡片（`lib/panel.js`）、CLI `status` 摘要（`bin/autonomy.mjs`）、插件内嵌页（`lib/client.js`）。v0.3.23 改口径时只在后两处说了「其中 N 条拿不出凭据」，面板与 CLI 仍只写「标称 454」——只读卡片或只 tail 一行的人会把它当成"已经证明"。现在四处一律带 `claimedButWeak`，并由 `test/panel-theme.test.mjs` 的「四处显示必须同口径」源码守卫锁住（少一处直接 FAIL），`test/panel-behavior.test.mjs` 另有一条假 DOM 断言「卡片注释里出现『其中 6 条无凭据』」。

**可压**：可重跑的输出（`ls`、`git status`）、无 pin 的长文本。

**落盘**：`evidence-ledger.jsonl`（2026-11-30 前叫 `hypotheses.jsonl`，那时它被当成"假设队列"，其实一直是"不可压条目判定账本"）登记待覆盖条目（同 `callId` 只登记一次）；写锚点时 `markCovered` 用 `sourceCallId` 或 discriminating pin 覆盖；`kb/PINNED.md` 是导出给压缩器的清单。

**踩坑与修法**（都在代码注释里）：
- `PIN_PATTERNS` 原含 `/\b必须\b/`：`\b` 基于 `\w`=`[A-Za-z0-9_]`，中文不是 word char ⇒ `必须\b` **在中文句子里永不匹配**，整个中文约束分支静默失效。已改成中文词不带 `\b`。
- 原含裸 `/\d{4,}/`：会命中 `ls` 输出的 `4096`，把 KPI 稀释成噪声。已改成带标签数值。
- `loadKpi` 原为 `readJson(kpiFile) ?? computeKpi()` ⇒ `kpi.json` 变永久缓存，写锚点后 covered 变了但面板仍显示 0。**已改成永远重算** —— 一个会撒谎的 KPI 比没有 KPI 更糟。

**抗压缩补偿通道（2026-11-28 新增）**：接管压缩器做不到（见 §3），但可以用等价手段达成目标 ——
`agent/pre-step` 每轮开头从磁盘重新注入一次不可压清单（`form: "pinned"`）。真源三处：
kb 的 `constraint` 段、含 pin 特征的 `mechanism` 段、以及 `hypotheses.jsonl` 里
`coveredBy === null` 的条目。最后这一类最重要：内容重要但还没落成锚点，一旦被压缩就再也找不回来
—— 事故 6 失守的正是这一步。这条通道**不依赖对话历史**：模型丢掉的东西，只要磁盘上还有，
下一轮第一步就会重新出现。注入上限 6 行，防它自己变成噪声。

**失败证据永远不可重跑**：`captureResult` 的 `reversible` 只在 `outcome === OK` 时给 true。
失败输出证明的是「当时失败了」这个历史事实；重跑得到的是另一条新事实，拿它替代原始证据
等于把失败原因从历史里抹掉。

**读出来的文本不算推理（2026-11-29，第 8 轮审查）**：真机上 580 条「不可压」里一大半是
`read` 读 `design.md` 读出来的行号与表格，保真度永远是 0% —— 这个指标就失去了意义。
事故 6 想保护的是**推理的中间结果**（反编译出的偏移、实测的时序、当时的失败原文），
不是被读到的文本本身：文件还在原处，随时能重读。所以 `compressible()` 多一个 `textLike` 入参：
成功的读取一律判可压（`rebuildable-text`）；**失败优先** —— 读取失败的证据（「当时没读到」）
重跑得不到，仍然不可压。豁免只给成功的读取。判据与 `judge.js` 的 `isTextLike(execution)` 共用一份
（`TEXT_ONLY_TOOLS` + 查询形态 shell），避免两处对「什么是读」给不同答案。

---

### 2.9 三种观察通道：工具 / 命令行 / 内嵌面板

同一个状态目录有四个读者，各有各的用处，**没有一个是多余的**：

| 通道 | 谁用 | 依赖 | 能做什么 | 不能做什么 |
|---|---|---|---|---|
| `autonomy_*` 工具（8 个） | 模型 | 宿主活着 + 工具注册成功 | 读写全部状态：写锚点、关假设、登记目标、判保真度 | 宿主没起来时完全不可用；注册失败时更糟（闸门会降级但工具全灭） |
| `node bin/autonomy.mjs`（12 个命令） | 人和脚本 | 只要能跑 node | 只读全部状态 + `resolve` 关假设 + `install`/`verify-host`/`panel` | 不经过模型，所以模型看不见它读出来的东西 |
| `GET /dsh-autonomy/api/state`（JSON） | 任何 HTTP 客户端 | 宿主 webServer 活着 | 全量结构化状态（含 `registration`、`unresolvedL2`、`tools`） | 宿主 web 有鉴权，401 前置在路由匹配之前 —— **裸 curl 探不出它存不存在**（A-DSH33） |
| 内嵌控制台（客户端 bundle，显示名「小智」） | 人在 GUI 里看 | 宿主重启 + browser 侧加载成功 | 左侧栏小图标点开 → 完整页（概览六卡 + 五个折叠分区 + 来源）；本插件详情页也有只读状态卡；5 秒自动刷新 | 只读；不给按钮；绑定侧栏/详情页生命周期 |

> **显示名沿革**：`dsh-autonomy` 的侧栏显示名 2026-11-29 定为「智囊」，2026-11-30 改为「小智」。
> 原因不是字体（对比截图证明与其它侧栏项同字体），而是「囊」字笔画过密、在 18px 行高下被读成繁体。
> 包名与路由不变。下面提到的「智囊」若出现在历史叙述里，指的就是改名前的样子。

**为什么一开始只做了 HTTP 面板**：客户端 bundle 的契约（`window.__ModuleLoader__.load` 载荷形状、`ctx.slots.inject` + `ctx.slots.register` 的签名、组件拿到的 `props` 内容）整机一开始只有一个可对照样本 —— `dsh-ops`。把一个"看得见状态"的东西押在只有单一未验证样本的契约上，正是这个插件存在的理由要拦的那类判断。所以先用零依赖路径把状态摆出来，等拿到一次真宿主注册结果（`registration.json` 的 `ok` 列出 8 个工具）之后，再按实证样本写客户端。2026-11-29 又从已安装的 `dsh-free-search/lib/client.js` 读到第二个样本（`sidebar.panellist` 的 `label: () => panelLabel()` + `main` 完整页注册），侧栏两槽才据此落地——不再是单一样本押注。

**内嵌控制台（`lib/client.js`）的实现事实**（侧栏两槽取自 `dsh-free-search/lib/client.js`，详情卡取自 `dsh-ops/lib/client.js`，都是读源码实证，不是猜的）：

- 载荷形状：`window.__ModuleLoader__.load({ id: "dsh-autonomy", factory: (require) => { const modules = {...}; ... return load("client/index.js"); } })`。factory 内部自带模块表与 `load()`（走 `entry.imports` 映射，未命中才交给外部 `require`）。
- 入口模块就是浏览器侧的 Cordis 插件：`exports.name = "dsh-autonomy-panel"`、`exports.inject = ["slots"]`；`apply(ctx)` 用生成器注册三槽：
  - `sidebar.panellist`：`order: 30`、`label: () => "小智"`（**label 必须是函数**，传字符串会让宿主整份菜单构建失败——`dsh-free-search` 在 ui-commands 上踩过 `TypeError: contribution.description is not a function`），组件是 18×18 小灯泡 SVG（`currentColor` 描边）。
  - `main`：`key` 为包名，组件 `AutonomyPage` 是完整页（页头徽章 → 六张概览卡 → 五个 `<details>` 折叠分区 → 来源页脚）。折叠用原生 details 而非按钮，守住「只读，不给按钮」。
  - `plugins.detail.section`：`id: "dsh-autonomy.status"`、`order: 60`（dsh-ops 的诊断卡是 50，不抢在它前面）。
- **包名守卫**：详情卡第一行 `if (subject?.pkg?.name !== "dsh-autonomy") return null`。这条不是防御性编程，是 dsh-ops 源码注释里记的踩坑："the slot is mounted for every detail page, so matching on the subject kind alone painted the card on other plugins"。侧栏页与详情卡共用 `derive()` 抽出的同一份数字（A-DSH98，一个系统对同一问题只一个答案）。
- 数据来源走**同源 `fetch`**，不走 `ctx.get("remote.<ns>")`：那套远程服务的时序陷阱在 dsh-ops 里用三种写法绕了三次（`$mount` 一次、注释两次），我没有第二个样本来确认它在我的场景里怎么表现。同源 HTTP 是浏览器最普通的能力，失败会被如实显示。
- 三态显示：`loading` / `ready` / `failed`。HTTP 非 2xx、网络异常、以及服务端把"读不到"写成 `{error}` 的 200 响应，全部归 `failed` —— **不许把半份数据当全份**。
- 未知数字渲染成 `—` 而不是 `0`。0 是一个断言，没读到就没资格下。
- 无外链 CSS/JS、无构建工具（手写 `React.createElement`，不用 JSX），确保离线可用且不引入工具链依赖。

**怎么测的**（`test/client.test.mjs`，27 条）：载荷本质是普通函数，`new Function("window", src)` 就能执行并接住 payload；桩 React（`createElement` 收树、`useState` 收 setter、`useEffect` 立即执行）驱动组件；假 slots 服务驱动 generator 跑 `apply()`。于是可以在没有浏览器的情况下断言：注册了哪三槽（侧栏 / main / 详情卡）、侧栏 `label` 是函数且返回「小智」、main 页 key 为包名、别人插件页是否返回 null、`fetch` 打到哪个 URL 带什么参数、HTTP 500 与 `{error}` 200 是否都进 `failed`、未知指标是否渲染成破折号。

**2026-12-01 加的渲染循环**：早先的桩 `useState` 只 `return [initial, setter]`、setter 只 push 不重渲染，于是**永远停在 loading 首帧**，`ready` 分支的代码一行都没被执行过 —— 真机白屏（`spanText` 少了 `d.` 前缀）就是这么漏掉的。现在 `makeRenderLoop()` 带 hooks 运行时（共享 `hookSlots` + `hookIndex` + `dirty` + effects 队列，渲染后跑 effects、等 30ms 看 dirty 决定是否重渲染，最多 8 轮），`renderSlotToStable()` 用 `assert.doesNotThrow` 包住每一轮渲染：抛错就是真机白屏，测试必须红。注意 `runEffects` 里要把 `setInterval` 换成 `() => 0`，否则测试挂住（第一次没换，120 秒超时）。

> 踩到的坑：组件 `useEffect` 里 `setInterval` 轮询，桩 `useEffect` 直接执行 `fn()` 而没人调 cleanup → `node --test` 挂死 120 秒（转到后台任务才看见）。修法是在执行 `fn` 的这段时间里把 `setInterval`/`clearInterval` 换成空壳，`fn` 返回后再换回来。

**界面第二版（2026-12-01）：把沉默也算成一种错误**。第一版解决「看不见」，第二版解决「看见了但被误导」，四处属同一类：界面没撒谎，只是没说完整。

| 现象 | 之前 | 现在 |
|---|---|---|
| 目标栈只画最近 12 条、未决假设 15 条、工具 24 条 | 不说明，用户以为库里就这么多 | 分区顶部写「共 N 个目标，这里只画最近 12 条（完整清单在 CLI）」 |
| 全新安装：一条锚点、一次判定都没有 | 六张卡六个 0 / —，没人解释 | 顶部一条说明「这不是坏了，用几轮会长出来；不预填示例数据」 |
| 保真度分母为 0 | 卡片注释仍写「硬覆盖 / 不可压」 | 改「还没有不可压条目，谈不上保真度」—— 原来在解释一个不存在的比值 |
| 页脚快照时间 | 直接贴 `2026-11-30T05:54:01.357Z`（UTC+8 读成五小时前） | 本地时间 +「本地时间 · 每 5 秒刷新」，与 `lib/core/time.js` 同口径 |

三条都进了测试（截断文案、空库文案、ISO 原始串不得出现在界面上）。顺带发现假数据一直缺顶层 `anchorCount`/`gateCount`（`lib/core/state.js:82-83` 给的就是这两个字段），于是卡片上的「—」被当成「0」测过一整轮没人发现 —— **假数据不全，测试测的就是假系统**。

**失效模式**：
- 客户端契约来自两个已安装插件的源码（`dsh-ops` 详情卡 + `dsh-free-search` 侧栏两槽）。**已真机验证**：2026-11-29 13:41 重启后在左侧栏看到「小智」小灯泡，点开渲染完整页（页头徽章 + 六张卡 + 五个折叠分区 + 页脚），5 秒轮询的数字实时跳动（A-091/A-093）。仍未验证的是「宿主升级后契约是否还成立」—— 那部分桩测试测不出来（它测的是我自己的逻辑），只能升级后看界面。
- `dsh.client.inject` 列表是照抄 dsh-ops 的五个基础包，我没有独立验证每个包在这个 profile 里都存在。
- 面板只读。所有写操作仍然必须经过工具或 CLI —— 按钮一旦点错就能改掉闸门状态，而这个插件的历史上已经有一次"它自己把工作区锁死"的事故。

**失效模式（2.8 上下文经济学）**：
- 覆盖判定是"callId 命中 或 pin 交集"，很粗。一条锚点覆盖一条条目就算 covered，不检查锚点是否真的承接了该推理。
- 只统计"不可压条目"，不统计"可压但压错了"的情况（比如把一个可重跑命令的**退出码**压掉）。退出码在 `head` 里，属于部分兜住。
- 没有接入宿主压缩器。`billion-context` 用 `internal/config` 关掉了宿主压缩；本插件**没有**接管压缩，只提供判定、清单与每步重注入。真正的接管需要实现压缩器（下一步）。

---

### 2.10 有界增长（第三次审计新增）

**问题**：`.state` 实测 487 KB —— `gates.jsonl` 165,823 B / `evidence-ledger.jsonl` 137,505 B（当时叫 hypotheses.jsonl） /
`pending.jsonl` 135,769 B / `events.jsonl` 30,430 B。全是只增不删的追加日志，
而 `readJsonl` 每次读整个文件。一个「永不停止」的插件如果日志无界，跑几个月就会把磁盘和内存一起吃光。

**机制**：

| 文件 | 策略 | 阈值 |
|---|---|---|
| `gates.jsonl` | `rotateJsonl` 轮转 | 最近 4000 行，前段进 `.archive.jsonl` |
| `events.jsonl` | `rotateJsonl` 轮转 | 最近 1500 行 |
| `evidence-ledger.jsonl` | `rotateJsonl` 轮转 | 最近 4000 行 |
| `pending.jsonl` | `compactPending` 归档**已关闭**条目 | 最近 200 条已关闭；**open 一条不动** |

触发点：`injectReminders` 每次 pre-step 检查一次，5 分钟节流（维护不在热路径上）。

**不变式**：归档 + 主文件 = 原始行数。s8 段 1 直接断言这一条 —— 少一行就是静默丢数据。

> **这张表在 2026-11-30 之前是假的（第 19 轮）**：`lib/index.js` 的轮转清单写的是
> `["hypotheses", 4000]`，而那个键早在改名时变成了 `evidenceLedger`。`LAYOUT["hypotheses"]`
> 是 `undefined`，被 `if (!fileName) continue` 静默跳过 —— 于是 `evidence-ledger.jsonl`
> （当时 3913 行、还在涨）从改名那天起一次都没轮转过，而 gates / events 照常轮转，
> 所有出口看上去都「维护在跑」。修法不只是改对键名：缺键现在会 warn，
> 并且 `test/state-files.test.mjs` 加了一条守卫，把清单里每个键拿去 `LAYOUT` 里查。
> 教训：**文档写「由 X 轮转」不等于 X 真的轮转了；清单里的名字是最容易悄悄漂移的东西。**

**失效模式**：

- 归档文件自己无界增长 —— 目前只保证主文件有界，归档是「冷存储」，靠人/外部工具清理。
- **轮转清单键名漂移**（2026-11-30 实际发生）：清单里写了一个 `LAYOUT` 里不存在的键，`continue` 把它跳过，那一类文件从此只涨不减，而且没有任何出口说一句。现在缺键会 warn + 有测试守卫。
- **`rotateJsonl` 的读-改-写必须整段在锁内**：原来是「锁外读 → 由 `rewriteJsonl` 取锁写」，与 `driver.js` 那个丢更新同形；维护撞上另一个进程 append 时，那一行会被 rewrite 覆盖。现在整段 `withLockRetry`，锁内写回走 `rewriteJsonlUnlocked`（不重复取锁）。
- `compactPending` 依赖 `status !== "open"` —— 如果将来加了新状态（如 `deferred`），会被当已关闭归档。
- 5 分钟节流意味着密集调用期间 `.state` 仍会短时膨胀（这是刻意的：维护不能抢热路径）。

### 2.11 状态文件健康（第 15 轮审查补，2026-11-30）

审的问题：**状态文件被写坏 / 被外部改动时，系统是响亮失败还是静默降级？**

事故现场：`readJsonl` 一直老实返回 `{ rows, skipped }`，`bin/api-report.mjs` 的 API 文档甚至明文写着
「`skipped > 0` 表示有坏行，**必须报出来**，静默跳过等于把损坏伪装成干净」——但 14 个调用点
（gate / catalog / driver / economics / kb / pack / recalllog / report / tools）全都把 `skipped`
解构掉了。对比 `readJson` 的 `corrupt`：它一直有人用（`anchors.js:117` 损坏就重建索引、
`state.js:79` 记 `registrationReadFailed`、`verify-host.mjs` 打印「⚠ 文件损坏，已退回 fallback」）。
JSONL 这边从来没有这道闸。

后果不是「读不出来」，而是**读得出来、但少了几行却没人知道**：半行 JSON（手改坏、磁盘满截断、
进程被杀）会让条目静默消失，保真度算出假值、闸门少一条记录、锚点少一条边，而所有出口都说「正常」。

修法分三层，缺一层就还是假绿：

1. **底层**：`readJsonl` 继续返回 `{ rows, skipped }`（行为不变，`fuzz-state` 早就锁住了
   「坏行跳过并如实计数」——但那是在测返回值，不是在测有谁看返回值）。
2. **出口**：新增 `readJsonlHealth(stateRoot)`（`lib/core/store.js`）遍历 `LAYOUT` 里全部 `.jsonl`，
   给出 `checked / corrupt / totalSkipped / ok`。整个文件读不出来（`EISDIR`、被占用）也算坏 ——
   它和「文件里没数据」是两件事。
3. **报告**：自检第 ⑪ 项「状态文件有坏行」，severity 恒为 `bad`，`items` 点名哪个文件、坏几行、
   还能读几行。自检从十项变十一项（标题里的数量已按 A-118 去掉，`## 1. 自检` 不再写死）。

实测（2026-11-30 17:2x，真库）：`· 状态文件有坏行：7 个 JSONL 全部可读（坏行 0）`，
小结「0 项必须处理 / 0 项该补 / **11 项干净**」。当前确实没有坏行（`appendJsonl` 的
「上一行没换行就先补一个」与 `writeAtomic` 的 tmp+rename 是有效的），但这不等于以后不会有 ——
这条检查的意义不是「文件坏了要修」，而是**坏了以后有没有人知道**。

**第 22 轮补上第四个缺口（2026-11-30 22:4x）：坏行会被「改写路径」永久抹掉。**

前三条修的都是「有人不知道」；这一条是**看的人把证据删了**。`rewriteJsonl(file, rows)` /
`mutateJsonl` / `rotateJsonlLocked` 的做法都是「拿 `rows` 重写整个文件」，而 `rows` 里没有解析
失败的行 —— 于是每 5 分钟一次的轮转（`lib/index.js` 的 `runMaintenance`）会把那些行从磁盘上永久
删掉，既不报错也不留痕；下一次 `audit` 就再也不会报同一件事，看起来像「它自己好了」。

修法：`readJsonl` 额外返回 `badLines`（解析失败的**原始行文本**，最多 `MAX_BAD_LINES_KEPT = 500`
条，超出的仍计入 `skipped`）；`rotateJsonlLocked` 与 `mutateJsonl` 把它们原样附在文件末尾写回，
并在返回值里报 `badLines: n`；坏行不参与轮转（搬进归档等于把「看不懂的行」混进「历史记录」里）。
公开的 `rewriteJsonl` 保留「整份替换」语义，注释写明它会把坏行抹掉，要「读改写」请用 `mutateJsonl`。

测试（`test/state-files.test.mjs`）：20 条好行 + 2 条坏行、`keep: 10` → 断言 `rotated === 10`、
`badLines === 2`、主文件正好 12 行且两条坏行原文仍在、归档里只有 10 条好行；`mutateJsonl` 一侧断言
改完仍报 `badLines === 1`、文件 3 行、且 `readJsonlHealth` 依然报 `ok: false` —— 留在文件里却报不
出来，只是自我安慰。

**失效模式**：

- 只能发现「解析失败」的坏行，发现不了「解析成功但形状不对」（`{}`、`123`、字段缺失）——
  下游会把它们当正常行读，然后 `row.status` 是 `undefined`。这是下一轮的事。
- 只查 `LAYOUT` 里登记过的文件；新增状态文件若忘记登记，它坏掉不会被这条看见
  （`verify-coverage` 目前没有「每个 jsonl 都必须在 LAYOUT 里」的守卫）。
- 自检是纯读的，坏行不会被自动修：修数据是人或 `migrate` 的事（自动修等于替人猜）。

### 交接报告（report，2026-11-30）

`lib/core/report.js` 把「这套机制现在处于什么状态、凭什么这么说」打成一份 Markdown，六节：
自检逐项巡检 / 假设分诊 / 未决假设（含最久一条挂了多久）/ 目标栈 / 锚点网络（按域、类型、
置信度）/ 数据体量。入口三个：`autonomy_report` 工具、`node bin/autonomy.mjs report [--out f.md]`、
面板读同一份 `buildState`。

三条设计约束，都是被事故逼出来的：

1. **纯读，不调 `buildState`。** `buildState` 内部的 `renderPinned` 会写 `PINNED.md`。报告是拿来
   反复生成、扔给别人看的，不能因为"看一眼"就改磁盘。所以报告自己 `loadAnchors` 现算，
   并有一条测试断言跑完前后目录内容一字不变。
2. **数字全部现算。** 报告里每个数都从 `.state` 重新读：交接文档最怕"上次的快照被当成现状"，
   而那正是 A-DSH98（一个系统对同一问题只一个答案）要防的东西。
3. **空库不编造。** 没有未决假设时那一节写"没有"，不写"最久一条 0 天"——不知道和零是两回事，
   这条纪律从面板沿用到了报告。

CLI 走 `emit()` 统一出口：`--out` 时攒内存再一次性写 UTF-8（PowerShell 的 `>` 会转成
UTF-16LE+BOM，下游 `JSON.parse` 直接报 `Unexpected token '\uFFFD'`）。第一次实现里我自己
先 `fs.writeFileSync` 又 `emit`，结果提示行把正文覆盖成 0 字符——**"已经写过了"和"还没写"必须
只有一个真相**。

### 跨会话可移植包（memory pack，2026-11-30）

`.state` 里的结论跟着一台机器的目录走。换机器、开新会话、或者只是想让人看一眼
"这套插件到底学到了什么"，此前只能人肉复制整个 `.state` —— 而里面同时躺着
`gates.jsonl` 这种几十万字节的流水账，复制过去一半体积是噪声。

`lib/core/pack.js` 打的是**可移植的结论**，不是状态备份：

| 收 | 不收 |
| --- | --- |
| 锚点（结论）、知识库（分域要点）、教训聚合（refuted 假设按 `tool + signal` 归并） | `gates` / `hypotheses` / `events` 流水账；`objectives`（目标绑定本机会话，搬过去没意义） |

合并规则只有一条：**本地优先，只追加，不覆盖**。同 `title` 的锚点已存在就跳过；
同 `title` 但 `fact` 不同则计入 `conflicts` 报给人看 —— 两台机器对同一件事得出不同结论时，
正确做法是让人看见冲突，而不是让后导入的赢。

导入时锚点 ID 重新分配（跨机器必撞号），原 ID 留在 `originId`；包内互指的 `links`
被重映射，指不到本机任何锚点的丢进 `linksDangling`，**不删掉也不假装连上**（假连接比断链更难查）。
`readPackFile` 只认精确 `schema` 版本，不做"尽量解析"—— 半解析会让你误以为这台机器什么都没有。

CLI：`node bin/autonomy.mjs pack export <file.json>` / `pack import <file.json> [--apply]`（默认干跑）。
实测：本机 206 条锚点导出成 351 KB，再导回自己 → 新增 0 条、跳过 212 条（幂等成立）。

顺带修掉一个真 bug：`writeShard(stateRoot, domain, { index: "入口在 lib/index.js" })`
把字符串传进来时，`for (const item of items)` 按**字符**遍历，落盘变成 `- 入` `- 口` `- 在` …
一整段知识被静默拆成单字。`addNote` 传的是数组所以平时不暴露，但 `writeShard` 是导出 API。
现在入口先归一成条目数组（`toItems`），并配了回归测试。

### 发布包构成（2026-11-30 实测）

Release 附件以 `dsh-autonomy-v0.3.15.zip` 为例：74 个文件 = `test/` 40 + `lib/` 19 + `bin/` 4 + `docs/` 3 + `scripts/` 1 + 配置 7。
**这个数字不是契约**：模块与测试只会增加，截至 `v0.3.19` 已是 84 个（`test/` 43）。
该看的是分类比例（`test/` 约占一半、`lib/` 占四分之一），不是绝对数 —— 写死数字必然过期（同一教训见 §7 已知缺口）。
`test/` 占一半是**故意的**：包内要能跑 `npm run verify`（29 步 623 条断言），否则用户拿到的是"只能读、不能自证"的代码。
`package.json` 的 `files` 白名单不含 `test` —— 那是 `npm publish` 的规则（安装场景不需要测试），与 Release zip 的用途不同，两套规则不冲突，
但**必须在文档里写明**，否则下一个人"顺手对齐"就会把自验能力删掉。

### 2.12 时间口径（第 23 轮审查补，2026-11-30）

审的问题：**时间戳在「存储」和「展示」两端，被当成同一件事了吗？**

事故现场：状态里所有时间都是 `new Date().toISOString()`（UTC），而展示层有两种写法并存 ——
`report.js:208`、`uptime.js:128` 明确标了「（UTC）」，而 `selfaudit.js:361`、`pack.js:272`、
`triage.js:290`、`bin/autonomy.mjs:345`、`report.js:214`、`uptime.js:134` 直接
`slice(0, 19).replace("T", " ")`。本机 UTC+8，于是：

- 自检标题写「自检 2026-11-30 **07:31**」，实际是下午 15:31，跨日时还会差一天；
- 同一份报告里，有的时间标了 UTC、有的没标 —— 这比全都写错更难发现，
  因为**标了的那几条会让人以为全都标了**。

修法（`lib/core/time.js`，时间展示的唯一出口）：

1. **存储**一律 ISO-8601 UTC。排序、比较、跨机器传递都靠它；不许为了「好看」把本地时间写进
   状态文件（那会让同一份状态在不同时区排序不同，bi-temporal 那一课就是这么来的）。
2. **展示**一律走 `fmtLocalTime(iso, { seconds, dateOnly })`，输出本地时间 `YYYY-MM-DD HH:mm`；
   文案里说明是本地时间（`localZoneLabel()` 给出 `本地时间 UTC+8`）。
3. 相对时间走 `fmtSpan(from, to)`：一分钟以内说「刚刚」，因为「0 分钟前」等于没说。
4. 无法解析的值**原样返回**，绝不悄悄换成当前时间 —— 那会让读者以为时间有效。

替换范围（7 处脚本替换 + 4 处手工）：`selfaudit.js`（自检标题）、`triage.js`（放弃复核的
`abandonedAt` / `lastSuccess`）、`pack.js`（教训包的 `lastAt`）、`report.js`（区间 + 注册快照）、
`uptime.js`（区间 + 注册快照）、`bin/autonomy.mjs`（`anchors pending` 的「已挂」起点）。

守卫（`test/time.test.mjs` 第 6 条）：扫 `lib/` 与 `bin/` 的全部 `.js/.mjs`，只要出现
`.slice(0, 16|19).replace("T", " ")` 或对时间字段名的 `slice(0, 1[69])` 就失败，并列出文件:行号。
`bin/verify-host.mjs` 的 `fmtTs` 早就是本地渲染（它注释里写着「直接截断会让 18:47 显示成 10:47」），
所以这一轮把那个正确实现抽成共用模块，而不是再写第四份。

**失效模式**：`fmtLocalTime` 只能修**展示**。如果哪天有人把本地时间写进状态文件，
排序会在跨时区的机器上错乱，而本机永远看不出来 —— 这一条只能靠 code review 守。

### 2.13 数据新鲜度（第 25 轮审查补，2026-12-01）

审的问题：**快照很旧时，面板会不会假装新鲜？**

事故现场：四个出口各说各话，而且都在说「刚刚」。

| 位置 | 原来的写法 | 后果 |
|---|---|---|
| `lib/client.js` fetch | `await fetch(STATE_URL, {...})`，无超时 | 宿主一卡，请求永远 pending，`await` 永不返回 → 界面永远停在旧数据上，页脚还写着「每 5 秒刷新」 |
| `lib/client.js` 状态 | 只有 `kind`（loading/ready/failed） | 分不清「数据在动」与「轮询已死」；读失败只说「读取状态失败」，不知道是刚坏还是坏了半小时 |
| `lib/core/state.js` 快照 | 只有 `at: new Date().toISOString()` | `at` 是**读取时刻**不是**数据时刻**。插件三小时没人用时 `at` 每次读都是现在 → 页脚显示一个崭新的时间戳，数字其实三小时没动 |
| `lib/panel.js` 顶部徽章 | `new Date().toLocaleTimeString('zh-CN')` | 浏览器当前时间，和这份数据毫无关系，却摆在最显眼的位置 |

修法：

1. **快照分两个时刻**（`lib/core/state.js`）：新增 `dataAt`（底层 gates 与 events 里最新的
   `ts`，取两者较新）与 `dataAgeMs`（数据年龄，毫秒）。空库时两个都是 `null` ——
   没数据就是没数据，不是 0、也不是现在。
2. **客户端 fetch 有上限**（`lib/client.js`）：`FETCH_TIMEOUT_MS = 8000` + `AbortController`
   真掐断；超时的错误文案单列（「读取超时（N 秒没有响应）」），不混进普通错误 ——
   用户要知道是超时不是被拒绝。
3. **记「上一次成功读取」**：成功时记下浏览器时刻，失败时一并报出；页脚写「上一次成功读取 …」。
4. **页脚分成两行**：「读取于 …（本地时间 · 每 5 秒刷新）」与「数据最新于 … · N 分钟前」。
   以前只有一个「快照」字样，读起来像「数据是此刻的」。
5. **数据很久没变要主动说明**：超过 10 分钟没变化，页面顶部出现一条「这些数字最后一次变化于
   … 前 —— 期间没有新的闸门判定或状态变动（不用插件时就是这样，不是坏了）」。
   不用插件不是故障，但界面不能假装在动。
6. **三个入口一个答案**：`lib/panel.js` 顶部徽章改为显示读取时刻与数据年龄；
   `bin/autonomy.mjs status` 与 `lib/tools.js` 的 `autonomy_state` 各加一行「数据时刻」。

守卫（`test/freshness.test.mjs`，9 条）：服务端两个时刻必须不同、空库必须是 `null`、
events 的时刻更新时要取 events、客户端必须定义超时且 fetch 真带 `signal`、超时文案单列、
必须有「上一次成功读取」、页脚必须同时含「读取于」与「数据最新于」且**不许再出现
`"快照"` 字样**、必须有 `staleHint`、panel.js 不许出现 `toLocaleTimeString('zh-CN')`、
CLI 与 tools.js 都必须含「数据时刻」。

**失效模式**：这套判断依赖服务端 `dataAt` 正确。若某天有人只写 `events.jsonl` 之外的
文件（比如新的 `.jsonl`），那部分数据的「最新时刻」不会被算进去 —— 下次加新的状态文件时，
必须同步改 `latestActivityTs` 的取数范围（这是第 16 轮 `ROW_SHAPES` 之后的同一个坑：
新增一种文件，就得让它出现在两个清单里）。

### 2.14 第 29 轮：三个出口的同一个问题，与「机器可读」的承诺

**问题**：面板、CLI、工具三条出口对着同一份 `.state`，同一问题会不会给出三个答案？
**结论**：数字是对的（都来自 `buildState`），但**口径没写在脸上**，而且 CLI 自己那一层的
「机器可读」承诺是空的 —— 这两件事在真机上都不会报错，只会让人悄悄算错。

实测出来的三处真缺陷：

1. **`--json` 承诺不兑现**。帮助里写着「--json 机器可读输出」，逐条实测 19 个命令：
   10 个真给 JSON（status / anchors / pending / uptime / report / audit / selfaudit /
   review / triage / tools），9 个不给（kpi / kb / pinned / panel / dir / resolve /
   mark-evidence / import / export / pack）—— 其中前 5 个是只读数据命令，本该给。
   脚本作者按帮助写 `kpi --json`，拿到的是一句中文句子。
   **修法**：kpi / kb / pinned / panel / dir 补 `--json` 分支，直接给原始字段
   （`fidelity`、`fidelityLoose`、`coverage.claimedButWeak`…），不给渲染句子；
   USAGE 如实列出哪些命令支持哪些不支持。
2. **只读命令在写状态目录**。`kb` 与 `pinned` 名义只读，实际会 `writeAtomic` 刷新
   `kb/PINNED.md`（那是给压缩器读的缓存）。而文件头的注释写着「所有命令都只读状态目录」。
   **修法**：`renderPinned(stateRoot, { persist })` 加开关 —— 人跑命令时刷新缓存，
   `--json` 取数时 `persist:false`，脚本不改状态目录；注释改成如实说明哪些命令会写。
3. **口径不明**。面板的未决假设是**全库**（`state.js` 的 pending 不按会话过滤），
   `autonomy_state` 工具默认只看**本会话** —— 两个数本来就不同（A-DSH98 允许不同口径），
   但面板上写「未决假设 16」而不说是什么口径，`tools.js` 的注释还写着
   「面板上写的数字必须是「会拦我的数字」」（与实现相反）。
   **修法**：面板徽章与卡片标注「全部会话」；`tools.js` 注释改成如实陈述。

**守卫**（`test/cli-json.test.mjs`，8 条）：15 个只读命令的 `--json` 逐条实跑必须能被
`JSON.parse` 吃下；`kpi --json` 必须是原始字段且空库时 fidelity 为 `null`；`kb --json`
必须带域与分片；`pinned --json` 不得改写 `PINNED.md`（比对 mtime）；USAGE 里承诺的命令
必须真能出 JSON；CLI 的 `kpi` 与 `buildState` 的 fidelity 必须逐位相等；面板必须标注口径；
`tools.js` 顶部与工具描述不许再写死工具数/检查项数。

**为什么值得单列一节**：这一轮抓到的不是「算错」，而是「说得含糊」与「承诺没兑现」。
两者都不会让任何测试变红 —— 直到有人按帮助写脚本、按字面读数字。

**失效模式**：`--json` 的字段名仍是我手写的（`fidelity`、`coverage.claimedButWeak`…）。
以后改 KPI 口径时要同步改这里，否则脚本会读到旧字段名 —— 但**读不到**（值是 undefined）
而不是读到错的数，所以风险比口径变更小。

### 2.15 第 30 轮：对外说的话（承诺）也要审

**问题**：前 29 轮审的是「算得对不对」。这一轮问另一个问题：**我对外说的话，实现兑现了吗？**
**结论**：数字大体是对的，但有三处「说的话」与「做的事」不一致 —— 而它们**不会让任何功能测试变红**，
只会让照着做的人（人或模型）做不对。

实测出来的三处：

1. **README 的自检描述落后于实现**。第 16 轮给自检加了第 11 项「解析成功但形状不对」，
   但 README 速查表里那一格仍只写「JSONL 里解析失败的条数」，而且**标题把项数写死了**。
   同一句话在 `lib/tools.js` 的工具描述里是对的 —— 两处描述分叉，读文档的人读到的是旧的那份。
   **修法**：README 与 design.md 一律改「自检逐项巡检」，第 11 项描述补全「解析失败」与「形状不对」。
2. **自检建议文本里塞着历史考古**。L2 欠账那一格的建议原本是
   「……把凭据补进记录（这一格长期写着 autonomy_mark_evidence —— 那个工具根本不存在，是空头支票；
   2026-12-01 补了真入口）」。事故本身值得记，但那是**注释**该干的事；
   建议文本是给「现在要做事」的人看的，里面混考古只会让人以为还有个不存在的工具。
   **修法**：建议只留命令，事故移进代码注释。
3. **写死的数量词会再过期一次**。第 16 轮把 design.md 的自检标题里的数量去掉了（A-118），
   （A-118），README 却漏了；这次一并清掉，并加守卫。

**守卫**（`test/contract.test.mjs`，7 条）：README / design.md 不许出现写死项数的说法
这类写死项数；README 与工具描述必须同时提到「形状不对」（两处描述不许分叉）；
建议文本不许出现「并不存在 / 空头支票 / 补了真入口」这类考古词；
manifest 的 `dsh.client.inject` 必须覆盖 `client.js` 实际 `ctx.get(...)` 用到的服务；
`tools.js` 里不许写死工具数与检查项数。

**为什么值得单列一节**：功能测试守的是「行为对不对」，守不住「描述准不准」——
描述错的时候，功能是对的、测试是绿的、只有照着做的人会错。所以这类东西必须有独立守卫，
不能靠「改的时候顺手改」。

### 2.16 第 31 轮：出错时说的是不是人话（「我不知道」不许写成「我没有」）

这一轮查的是文案层。前面几轮都在查「数字对不对」「承诺兑不兑现」，
这一轮查「话说得对不对」—— 因为措辞也是判据的一部分。

**缺陷一：把「没读到」写成了「不存在」**

`lib/panel.js` 原来写：「注册状态未知（registration.json 不存在）」。
可我们其实并不知道它存不存在 —— 只知道这一次没读到。
`lib/core/store.js` 的 `readJson(file, fallback)` 本来就能区分：
ENOENT → `{value:fallback, corrupt:false}`；解析失败或读不动 → `{corrupt:true, error}`。
`lib/core/state.js` 也早就有 `registrationReadFailed` 这个字段 ——
但**全仓只有定义、零消费者**：读出来没人用，等于没读。

三处现在统一成三种状态：

| 状态 | 含义 | 面板 / 客户端 | 工具（autonomy_state） |
| --- | --- | --- | --- |
| 读到了 | 有 ok / failed | 「工具 N 个已注册」/「闸门已降级：N 个注册失败」 | 「已注册 N 个，失败 M 个」 |
| 读失败 | 文件在，但内容坏了或读不动 | 「读不到 registration.json（内容可能坏了）」（红色） | 「registration.json 读失败（内容可能坏了）」 |
| 还没读到 | 文件可能还没写出来 | 「还没读到 registration.json」 | 「还没读到 registration.json」 |

**缺陷二：模型自查的那个出口，根本不提工具注册**

`registration.json` 是「宿主到底收没收我的工具」的唯一现场。
§0.1 的 F5/F10 事故里宿主拒收全部 8 个工具、插件毫无察觉 ——
而当时能看出这件事的只有面板和 CLI，**模型自查用的 `autonomy_state` 完全不提**。
于是在「我的工具是不是根本没注册上」这件事上，模型是瞎的。
现在 `autonomy_state` 有一节：

```
## 工具注册
- 已注册 11 个，失败 0 个
```

**守卫**：`test/error-text.test.mjs` 4 条 ——
① 三个出口都要用 `registrationReadFailed`，且都要有「读失败」与「还没读到」两套说法；
② 三个出口都不许出现「registration.json 不存在」这种断言式措辞；
③ `autonomy_state` 的输出必须含「## 工具注册」小节，并报出真实的 ok / failed 数；
④ 空库说「还没读到」、坏文件说「读失败」，两者不许混。

**失效模式**：文案层的守卫会自我触发 —— 我在注释里引用了那句被禁的措辞，
守卫立刻抓到我自己那一行（A-170 同样的坑，第 30 轮已经踩过一次）。
判据写成「行为」（不许出现某串）时，注释里提到那个串也算数 —— 所以注释改用不含被禁串的说法。

### 2.17 第 32 轮：派生值能不能被独立重算

前 31 轮都在查「算得对不对」「承诺兑不兑现」「话说得对不对」。
这一轮查一个更根本的问题：**面板上的数字，别人能不能自己算一遍。**

**方法**：写 `work/tmp/reconcile-32.mjs` —— 不 import 实现里的任何计算函数，
只读 `.state` 下的账本文件、按字面口径重算，再和 `buildState()` 吐出来的字段逐个对比。

**结果**：面板/实现侧的数字与独立重算**逐项一致**（闸门判定次数、事件条数、未决假设数、
目标数、锚点数、观测工具数、不可压条目总数、标称覆盖数、保真度）。
唯一"对不上"的那条是我自己挑错了对比源 —— 拿 `evidence-ledger` 里出现过的
32 个工具名去比全量观测的 79 个。查证 `tools.json` 的 79 个条目 `calls` 全 ≥ 1 且都有
`lastSeen`，面板的数字是真的。（这正是 AGENTS 第二十原则：一次对不上只说明这一次对不上。）

**但对到凭据那一层，发现了一个真缺陷**：

标称覆盖 201 条拆开看是：callId 凭据 **0** 条 + pins 凭据 101 条 + 历史标记 100 条。
其中历史标记那批（账本里有 `coveredBy`、没有 `coveredVia`）是靠
「按现在这把尺子（`discriminatingPins`）重判」算进硬覆盖的 ——
**账本里没有记它命中了哪个词**。而面板、CLI、工具三处都把这批和另外 101 条一起叫「有凭据」。

这就是「数字算得对，但说不出凭什么」的典型：尺子（通用词表）会变，
今天算硬覆盖的同一批行，明天尺子一改可能就不算了，而账本解释不了为什么今天算。

**修法**（只报告、不写盘 —— 读指标不改账本）：

- `lib/core/economics.js` 的 `computeKpi` 新增 `coverage.legacyRejudged`
  （历史标记里按当前尺子算硬覆盖的条数）与 `coverage.legacyRejudgedWords`
  （这些行当前命中的词，top 8）；只在内存里算。
- 四处出口都把「有凭据」拆开说：
  - `lib/tools.js`（autonomy_state）：`硬覆盖 N（其中 M 条账本里写着命中了哪些词）`
    + 一行「其中 K 条是历史标记、按当前尺子重判（账本没记凭据；尺子变了判定就会变）｜当前尺子命中的词：…」
  - `lib/core/economics.js` 的 `renderKpi`（CLI）：同口径。
  - `bin/autonomy.mjs` 的 status 摘要行：同口径（压缩版）。
  - `lib/client.js` 面板卡片注释：`另有 N 条标了覆盖但无凭据；M 条按当前尺子重判，账本没记凭据`。

**守卫**：`test/kpi-reconcile.test.mjs` ——
① `hardCovered` / `claimedButWeak` / `legacyRejudged` 能被测试文件自己独立重算出来；
② 重判命中的词必须能当场看到（且通用词不算凭据）；
③ `computeKpi(persist:false)` 时账本一个字节都不动；
④ 四处出口都要提 `legacyRejudged`，且工具/CLI/面板分别说出「按当前尺子重判」；
⑤ `autonomy_state` 那个出口说的不能比面板更含糊。

**教训**：对账要**逐层**对 —— 总量对得上不代表凭据说得清；
「有凭据」这种括注里的三个字，是最容易被自己糊弄过去的地方。

## 2.32 第 50 轮续：变异体必须交代来历（MKR 的可信度问题）

`test/guard-vacuity.test.mjs` 的 12 个变异体一直是我手工挑的。它测的是「守卫能不能抓住**我挑的**这些破坏」，
不是「历史上踩过的缺陷都有人守」。这两件事差得很远：一旦某个缺陷修复时没留下可变异的锚点，
下次同样的错误重犯，MKR 依然会报 12/12。

完全自动生成变异体不现实 —— 那需要看懂「修复前/后」的语义差。可行的是让每个变异体
**显式回答三个问题**，并把答案变成守卫的一部分：

1. **这条变异对应哪一条教训**：`anchorId` 指向一条真实存在、`kind === "trap"`、未被 supersede 的锚点；
   找不到就填 `null`，并在 `anchorNote` 里写清「第 N 轮修了什么」—— 不允许为了「看起来有出处」硬挂一条不相干的锚点。
2. **它改的那行代码现在真的长这样吗**：`from` 必须逐字出现在目标文件里。代码改过而变异体没跟上，
   变异体会变成空转（改的位置早就不存在，跑出来的「红」另有原因）。
3. **它的守卫真的在 verify 链里跑吗**：否则变红了也没人看见。

**结构改动**：变异体表从 `test/guard-vacuity.test.mjs` 抽到 `test/vacuity-variants.mjs`
（数据与执行分离）。原因是新守卫要读同一张表，而 `import` 一个 `*.test.mjs` 会把里面注册的
`test()` 再跑一遍，计数翻倍。

**守卫**：`test/vacuity-anchored.test.mjs` 4 条 —— 字段显式存在、锚点真实且是 trap、`from` 仍在文件里、守卫在链里。

**诚实边界**：这仍然不保证「所有历史缺陷都有变异体」。它保证的是「每个变异体都说得出
自己从哪来」，以及「说不出来的那些必须写成 `null` + 具体轮次」。后者可审计，前者不可伪装。

### 2.41 并发判据要控制「进程真的开始执行了」，不是猜一个延时

外部审查 F7（`supersedeAnchor` 锁外快照）的修法只有五行，但**证明它修好了**花了三轮。
这条记的是那三轮，因为同样的坑还会在下一个并发判据上出现。

#### 一、三次都失败的写法

| # | 做法 | 结果 | 失败机制 |
|---|---|---|---|
| 1 | 连写两个 `spawn` | 变异体**仍绿**（26/27） | 后到的那个在**锁外**就读到「已失效」，根本没进锁 —— 锁内有没有重查，表现完全一样 |
| 2 | 传**绝对起跑时刻**（不是相对延时） | 单独跑 29/29，全量 verify **28/29** | 负载高时两进程「到点后读文件」的耗时差几十毫秒，仍会退化成先后执行 |
| 3 | 再加**预热**（worker 先 `loadAnchors` 把分片读进页缓存） | 单独稳定，全量 verify **仍 28/29** | 预热缩小了读的差异，但没有消除「node 冷启动到底要多久」这个不确定量 |

三次失败共同的方法错误：**我在猜一个新的延时**。第一次是 spawn 之后 350ms 删锁，第二次是把 350ms 换成绝对时刻，第三次是想让读更快一点。
判据要的是「两个进程同时带着陈旧快照进锁」，而这件事的前提是「两个进程都已经开始执行」——
`process.argv` 传一个时刻、或者 `setTimeout` 等一会儿，都只是**猜**它开始了。

`work/tmp/probe-supersede-vacuity.cjs` 是转折点：它把整包复制到 `work/tmp/sv-probe`、注入变异、单独跑并发测试，
结果 `EXIT 0`、6/6 全绿 —— 证明变异体在隔离环境里也测不出来，问题不在负载，在判据本身。
（如果这一步没做，我会继续把 28/29 当成 flaky 去调延时。）

#### 二、改成「等它报到」

`work/dsh-autonomy/test/fixtures/supersede-worker.mjs` 增加第 4 个参数 `readyFile`：

```js
try {
  loadAnchors(stateDir);      // 预热
} catch {}
if (readyFile) {
  try { fs.writeFileSync(readyFile, "1", "utf8"); } catch {}
}
```

测试侧不再猜时间，而是**等两个 ready 文件都出现再删锁**：

```js
const deadline = Date.now() + 15_000;
while ((!fs.existsSync(readyA) || !fs.existsSync(readyB)) && Date.now() < deadline) {
  await new Promise((resolve) => setTimeout(resolve, 20));
}
assert.ok(fs.existsSync(readyA) && fs.existsSync(readyB),
  "两个 worker 都得报到；少一个说明它们变成了先后执行，这条测试就失去意义");
fs.rmSync(lockFile, { force: true });
```

语义上是：`ready` 之后的下一件事就是 `supersedeAnchor` → 锁外读快照 → 卡在锁上。
两个 `ready` 都在，说明两个进程都已经在这条路上，删锁之后它们必然都带着**删锁之前**读到的快照进锁。
「node 冷启动要多久」这个不可控量被消掉了 —— 它变慢只会让等待更久，不会让判据失效。

首版漏了 `import fs from "node:fs";`，`writeFileSync` 被 `catch` 吞掉，测试会一直等到 15 秒超时；
这个失败是**看得见的**（`两个 worker 都得报到` 断言），不是静默的。

#### 三、实测

- 隔离探针：注入 `supersede-no-inlock-check` → `EXIT 1`，唯一红的正是那条用例（962ms，比原来 350ms 延时 + 两次冷启动还快）。
- `node --test test/concurrency.test.mjs` → 6/6。
- `node --test test/guard-vacuity.test.mjs` → **`MKR = 29/29（空洞 0 条，空洞率 0.0%）`**。
- 全量 `npm run verify` → 见 `work/tmp/verify-r50al.log`（本轮）。

#### 四、这条对以后的要求

1. **并发判据不许用「等一会儿」表达「它已经开始了」**；要么让它写信号文件，要么让它打印一行，要么用同一把锁把它卡住。
2. **变异体在隔离环境里跑不通，就不是负载问题**。`probe-*` 探针的成本是几十秒，比反复重跑全量 verify（每次几分钟、且不知道有没有真跑到）便宜得多。
3. **「单独跑稳定、全量跑偶发」要按确定性排查**，不要按 flaky 处理：两者只差负载，而负载恰好是最容易掩盖「猜延时」的地方。

### 2.42 只追加时增量续读：把工具调用路径上的 70ms 降到 4ms

#### 一、问题

外部审查（spec 侧重 F1）指出：`tools/result` 每次工具调用都在同步路径上读整份账本。
实测（`work/tmp/bench-readjsonl.cjs`，`evidence-ledger.jsonl` 2,559,458 字节 / 4000 行）：

| 场景 | 耗时 |
|---|---|
| 冷读（首次） | **70 ms** |
| 缓存命中（同一版本戳） | 4 ms |
| 追加一行后再读 | **73 ms** |

第三行是关键：`decideCompression` 每记一条不可压结果就 `appendJsonl`，下一次调用又判重一次（`rows.some(row => row.callId === callId)`）。
于是**每一次工具调用后，下一次调用都要付 70ms 全量解析**，而且账本还在长（4000 行 → 10000 行就是 175ms）。
这不是「启动时一次」的开销，是每个回合都付的。

#### 二、修法：只追加就只读尾巴

`readJsonl` 原本已有「版本戳相同 → 直接返回缓存」的快路径。补的是第二条快路径：
**版本戳变了，但只是被追加过**，就只解析新增的字节。

判据（写在 `lib/core/store.js` 的 `readJsonl` 里，四条全成立才走增量）：

```js
    if (hit && hit.stamp !== stamp && hit.tailOffset > 0 && hit.tailPartial !== true) {
      const parts = fileParts(file);
      const onlyAppended = !!parts && parts.ino === hit.ino && parts.size > hit.fileSize;
```

1. `hit.tailOffset > 0`：上次读到的末尾落在**行边界**（不是半行）。
2. `hit.tailPartial !== true`：上次没读到半行。
3. `parts.ino === hit.ino`：同一个文件被追加，不是被 `rename` 换掉（原子写会换 inode）。
4. `parts.size > hit.fileSize`：确实变大了。

任何一条不成立就**退回全量**。这条原则写进了注释：`「增量读错」比「慢 70ms」贵得多`。

#### 三、两处判据错误（都实测出来的）

**1. 不要用 ctime 判断「只追加」**。首版加了 `parts.ctimeMs === hit.ctimeMs`，实测增量从不生效：
Windows 上追加会更新 ctime（元数据变了）。拿它当判据等于禁用整个特性。真正要排除的是「整份 rename 改写」——那会换 inode，`ino` 检查足够。

**2. 测试样本必须比旧内容更长**。守卫里「rename 改写」那条首版把新内容写成 1 行（旧的是 2 行），于是
「去掉 inode 检查」的变异体被 `size > fileSize` 兜住了 —— 测试绿，变异体也绿，看起来一切正常。
改成新内容 3 行之后，变异体才被抓住（`incremental-ignores-inode` → `test/jsonl-incremental.test.mjs` 红）。

这条和第二十八条原则是同一件事：**变异体不变红的时候，先怀疑变异体本身无效**，别急着说守卫是空的。

#### 四、实测

- `work/tmp/bench-readjsonl.cjs`：`{"sizeBytes":2559623,"rows":4000,"cold":57,"warm":2,"afterAppend":4,"afterAppendRows":4001}` —— 追加后 **73ms → 4ms**。
- `test/jsonl-incremental.test.mjs` 4 条（增量与全量答案一致 / rename 后必须重读 / 上次半行不许增量 / 追加的坏行照常计数）。
- 变异体 2 条（`incremental-ignores-inode`、`incremental-drops-bad-lines`）都被打死 → **MKR 31/31（空洞 0）**。
- 相关既有守卫全绿：`jsonl-tail` / `jsonl-race` / `state-schema` / `fuzz-state` / `snapshot-read` / `durability` 共 31 条。

#### 五、已知边界

**外部进程就地改写同一个文件且变得更长**（不换 inode、不动 ctime 之外的东西）时，增量仍会读错。
本包所有写路径只有两种：`appendJsonl`（追加）与 `writeAtomic`（写 tmp 再 rename）。后者会换 inode。
所以这条边界在本包内不可达；但它是边界，不是「不可能」，将来若引入第三种写路径必须回来改这里。

### 2.43 两路外部审查 19 条 finding 的最终处置

两个子代理各出一份报告（`work/tmp/review-spec.md` 9 条、`work/tmp/review-impl.md` 10 条）。
到 v0.3.76 为止，除「明确判否」与「已知边界」外全部落地。这张表的存在理由：
**留着悬空的 finding，等于把「还没看」伪装成「没问题」**。

#### 一、实现侧 10 条（`review-impl.md`）

| # | 问题 | 处置 |
|---|---|---|
| F1 | `appendJsonl` 无锁与 `mutateJsonl` 整份覆写竞争 | **已修**（v0.3.72）：`mutateJsonl` 写前 `fileSizeOrNull` 重检，变大就重读重做，最多 3 次 |
| F2 | `gate.recordFailure` 锁外算 id | **已修**（v0.3.71）：整段进一次 `mutateJsonl`，锁内查同指纹并算 `maxId` |
| F3 | `writeAnchor` 锁外算 id | **已修**（v0.3.71）：`withFileLock(anchorFile(...))` 锁内 `loadAnchors` + `nextId` + `appendJsonl` |
| F4 | `flushCatalog` 不看版本戳整份写回 | **已修**（v0.3.74）：写前比对 `fileStamp`，不一致就不写并记 `staleDrops` |
| F5 | `withLockPath` 僵死锁 `rm`+`wx` 非原子、`finally` 无条件删锁 | **已修**（v0.3.70）：`LOCK_NONCE` + `lockHolderAlive` + `rename` 抢占 + 只删自己的锁 |
| F6 | `sweepStaleTemps` 生产零调用 | **已修**（v0.3.76）：新增 `sweepLayoutTemps(stateRoot)`，`ensureLayout` 启动时调用；`sweepStaleTemps` 改为返回清理条数 |
| F7 | `supersedeAnchor` 锁外快照 | **已修**（v0.3.74）：`mutateJsonl` 回调内重查 `rows[index].validUntil` |
| F8 | `computeKpi` 的 `byTool`/`uncovered` 漏算类别覆盖 | **已修**（v0.3.73）：细项与顶层认同一把尺子 |
| F9 | `readJsonl` 把正在追加的末行当坏行 | **已修**（v0.3.73）：照计 `skipped`、另标 `tailPartial` |
| F10 | `writeAtomic` 只比 `size`，同 size 覆写检测不到 | **已知边界**：可靠检测要哈希，等于每次写多读一遍（写放大一倍）。当前所有写路径的「同 size 覆写」都不存在（写的是完整新内容，长度几乎总在变），这条留着并在 §2.37 写明前提 |

#### 二、规格侧 9 条（`review-spec.md`）

| # | 问题 | 处置 |
|---|---|---|
| F1 | `tools/result` 每次工具调用在同步路径做整文件 IO | **已修**（v0.3.75）：`readJsonl` 只追加时增量续读，实测追加后 73ms → 4ms；耗时写入的是有界数组（`durations` 最多 20 条） |
| F2 | `/panel` 每次请求重读 `package.json` | **判否**：面板 2 秒轮询一次，单次读 + parse 一份 3KB JSON 实测 <1ms。加缓存要引入第二份失效逻辑（版本文件被发布脚本改写），收益低于复杂度 |
| F3 | 卸载清理只覆盖 ticker，不覆盖 in-flight 同步写 | **已知边界**：Node 同步写不可取消。真正要防的「写到一半留下坏文件」由 `writeAtomic`（tmp + rename）保证；`ticker` 已加 disposed 守卫 |
| F4 | `tools/pre-execute` 返回的 verdict 形状与宿主 `PreToolDecision` 未对齐 | **判否（无证据）**：报告自己标了「疑似，未找到契约证据」。反证：若形状真错，该钩子会整体失效，闸门 4000 余次判定不可能长期正常；27 451 步真机运行无相关异常 |
| F5 | `agent/pre-step` 注入依赖 `decision.kind === "enter"` | **判否（未证实）**：同一理由 —— 每轮提醒都在正常注入 |
| F6 | HTTP 路由注册在 `ctx.effect` 内，卸载不回滚 | **判否（未复现）**：插件卸载后整包失效，路由自然 404；未见重复注册导致的双响应 |
| F7 | `tools/change` 监听里全量注册表探测 | **判否**：注册表变更频率极低（启动一次 + 装插件时），不做增量 |
| F8 | `package.json` 缺 `engines.dsh` | **判否**：不知道目标 DSH 版本范围，写错会把能装的环境挡在门外，比不写更糟。要写必须先测出「哪些版本真能跑」 |
| F9 | 工具参数是裸 JSON Schema 而非宿主 shape | **判否**：宿主当前接受；改 shape 属跨版本兼容风险，收益只在「未来可能更严」 |

#### 三、这张表不覆盖什么

三个 P0/P1 判否项都建立在「27 451 步真机运行没有出现相应症状」上。
这是**运行证据**，不是契约证据。如果将来 DSH 改了钩子签名，这三条会同时从「判否」变成「必须修」——
届时的征兆是：闸门突然全部放行（F4）、每轮提醒消失（F5）、`/panel` 出现两份响应（F6）。
看到这三个征兆先回来看这张表，不要从零开始查。

## 3. 能力边界（诚实清单）


措辞纪律（AGENTS.md 第十四原则）：下表区分三种陈述 —— **已证明不可能**（有穷举证据）/ **暂未找到方法**（有尝试记录）/ **未尝试**。不要把第二种写成第一种。

| 想做的事 | 能做到吗 | 依据 |
|---|---|---|
| 拦住推进型工具 | ✅ 硬拦（cancel） | `tools/pre-execute` waterfall 返回值即决定 |
| 每步前给模型塞提醒 | ✅ | `agent/pre-step` 返回 `{kind:"enter", messages:[...decision.messages, msg]}` |
| 事后捕获异常结果 | ✅（但只能观测，不能改写结果） | `tools/result` 是事件，非 waterfall；`tools/post-execute` 虽然是 waterfall 但也只有 5 处注册且语义未确认 |
| **阻止 turn 结束 / turn 结束后自动继续** | ❌ **已证明不存在**（穷举证据） | 用正则 `(?:ctx\|sctx\|tctx\|wctx)\.(?:on\|waterfall\|emit\|bail\|parallel\|serial)\("([a-z0-9-]+/[a-z0-9/_-]+)"` 扫全部已装插件，聚合出 36 个真实钩子名；`agent/continue`、`agent/resume`、`agent/turn-start`、`turn/start`、`autoContinue`、`agent/auto-continue`、`agent/turn-continue` **全部零命中**。唯一相关的 `agent/turn-stopping`（`dsh-mnemon/lib/index.js:13603`）是**单参、不调 `next()`、返回值被丢弃**的事件型通知，`finishTurn` 里只做 `setTimeout` 的后台 review job，不开新 turn。要真做到必须改宿主，不是写插件 |
| 枚举宿主的工具注册表 | ❓ 未确认（不是"做不到"） | `ctx.tools` 只暴露 `register/guard/checkGuards/restrict` 四个方法；`autonomy_scan probe` 在真宿主上跑 `ownKeys` 探测并**如实报告 ok:false**，不假装 |
| 接管上下文压缩 | ❌ 本插件不接管，且**不该**接管 | 本机压缩**已被 `billion-context` 接管**：`billion-context/dsh.bundle.patch.yml:26-28` 给宿主 `compaction-basic` 下 `auto: false`，`:21-25` 另起 `bili-compaction-gate`，`:32-39` 给四个 preset 注入 `biliBasicCompactionPolicy`。再加一个压缩器会互相拆台 |
| 即使上下文被压，关键约束仍在 | ✅（等价效果，非接管） | 每轮开头从磁盘重注入 `form:"pinned"`，不依赖对话历史。这是**补偿**不是**接管**：补偿是删了再补，接管是不许删 |
| 修改系统提示（静态） | ✅ | `systemPrompt.section`，order 10260 |
| 额外 UI：HTTP API | ✅ | `webServer` 路由 `/dsh-autonomy/api/state`（JSON）与 `/dsh-autonomy/api/panel`（HTML）。裸 curl 会 401（鉴权前置在路由匹配之前），**不能作为"存不存在"的证据**（A-DSH33） |
| 额外 UI：内嵌进客户端界面 | ✅（契约取自 dsh-ops + dsh-free-search 实证，2026-11-29 真机渲染确认） | 客户端 bundle：`lib/client.js` 用 `window.__ModuleLoader__.load` 载荷 + `ctx.slots.inject`，三槽注册：`sidebar.panellist`（小图标，`label` 必须是函数）、`main`（`key` 为包名，完整页）、`plugins.detail.section`（`order: 60` 详情卡）。详情卡组件必须按 `subject.pkg.name` 守卫（A-DSH66） |

**压缩阈值的真实机制**（来自 `billion-context/docs/configuration.md`，本机版本 0.1.216）：

| 配置项 | 默认 | 含义 | 行 |
|---|---|---|---|
| `compress.maxContextLimit` | `"75%"` | 超窗口比例即**立即**强制压缩，绕过 growth gate | 283 |
| `compress.emergencyThresholdPercent` | `"95%"` | 应急档，允许截断超大 tool 输出 | 284 |
| 增长型 auto-fold 的触发 | **超出目标预算 ≥4096 tokens** | 不是"过阈值就压"，是**收益门控**（`benefit-gated #3444`） | 1410 |

→ 对本插件的含义：**如果将来要接管压缩，触发条件不该用百分比，而该用"超出目标预算的绝对 token 数"** —— 百分比在窗口变化时行为不稳定，`4096` 是 billion-context 的实现常量而非普适常数。

---

## 4. 验证：三个故意造的失败场景 + 两个覆盖缺口 + 一条语言层闸门 + 一次真实事故回归 + 一次有界增长审计

`npm run verify` → `node test/scenarios/run-all.mjs && node --test test/cli.test.mjs && node --test test/client.test.mjs && node test/smoke-installed.mjs`。

测试规模（用例数、断言数、verify 步数、导出数）由脚本生成，不在这里手写：

<!-- count-tests:start -->
- 测试文件：**71** 个，用例合计 **593** 条
- 端到端场景脚本：**8** 个，实跑断言合计 **301** 条（场景数由 `node bin/count-tests.mjs --scenarios` 真跑得出）
- `npm run verify` 链：**74** 步
- 插件注册的工具：**11** 个（由 `lib/tools.js` 实读得出）
- 导出：**160** 个（由 `bin/api-report.mjs` 生成）

> 这段数字是脚本生成的，不要手改。改了会在下一次 `count-tests.mjs --fix` 时被覆盖，
> 而 `--check` 会在 verify 链里把不一致变成红灯。
<!-- count-tests:end -->

逐个测试文件的用例数明细在 [`docs/test-counts.md`](test-counts.md)，同样由脚本生成。
`npm run verify` 链的每一步对应关系：

<!-- count-tests:steps:start -->
1. `node test/scenarios/run-all.mjs`
2. `node --test test/cli.test.mjs`
3. `node --test test/cli-json.test.mjs`
4. `node --test test/client.test.mjs`
5. `node --test test/store.test.mjs`
6. `node --test test/legacy-migration.test.mjs`
7. `node --test test/bitemporal.test.mjs`
8. `node --test test/anchor-time.test.mjs`
9. `node --test test/contradictions.test.mjs`
10. `node --test test/gate-observational.test.mjs`
11. `node --test test/selfaudit.test.mjs`
12. `node --test test/triage.test.mjs`
13. `node --test test/pack.test.mjs`
14. `node --test test/pinned.test.mjs`
15. `node --test test/state-cache.test.mjs`
16. `node test/smoke-installed.mjs`
17. `node --test test/install.test.mjs`
18. `node --test test/fuzz-state.test.mjs`
19. `node --test test/concurrency.test.mjs`
20. `node --test test/judge-matrix.test.mjs`
21. `node --test test/tools-robust.test.mjs`
22. `node --test test/recall-quality.test.mjs`
23. `node --test test/merge-history.test.mjs`
24. `node --test test/mdimport.test.mjs`
25. `node --test test/panel-theme.test.mjs`
26. `node test/panel-behavior.test.mjs`
27. `node bin/api-report.mjs --check`
28. `node --test test/report.test.mjs`
29. `node --test test/config.test.mjs`
30. `node --test test/coverage.test.mjs`
31. `node --test test/recalllog.test.mjs`
32. `node --test test/verify-coverage.test.mjs`
33. `node --test test/uptime.test.mjs`
34. `node --test test/state-files.test.mjs`
35. `node --test test/empty-state.test.mjs`
36. `node --test test/time.test.mjs`
37. `node --test test/freshness.test.mjs`
38. `node --test test/doc-numbers.test.mjs`
39. `node --test test/release-script.test.mjs`
40. `node bin/count-tests.mjs --check`
41. `node --test test/contract.test.mjs`
42. `node --test test/error-text.test.mjs`
43. `node --test test/kpi-reconcile.test.mjs`
44. `node --test test/redact.test.mjs`
45. `node --test test/state-schema.test.mjs`
46. `node --test test/ledger-compat.test.mjs`
47. `node --test test/archive-reachability.test.mjs`
48. `node --test test/catalog-hygiene.test.mjs`
49. `node --test test/read-amplification.test.mjs`
50. `node --test test/read-staleness.test.mjs`
51. `node --test test/write-concurrency.test.mjs`
52. `node --test test/error-freshness.test.mjs`
53. `node --test test/runtime-readonly.test.mjs`
54. `node --test test/release-atomicity.test.mjs`
55. `node --test test/token-store.test.mjs`
56. `node --test test/action-parity.test.mjs`
57. `node --test test/durability.test.mjs`
58. `node --test test/evidence-strength.test.mjs`
59. `node --test test/merge-semantics.test.mjs`
60. `node --test test/tool-duration.test.mjs`
61. `node --test test/guard-vacuity.test.mjs`
62. `node --test test/ticker-lifecycle.test.mjs`
63. `node --test test/snapshot-read.test.mjs`
64. `node --test test/tmp-isolation.test.mjs`
65. `node --test test/fidelity-ruler.test.mjs`
66. `node --test test/vacuity-anchored.test.mjs`
67. `node --test test/vacuity-coverage.test.mjs`
68. `node --test test/lock-safety.test.mjs`
69. `node --test test/jsonl-race.test.mjs`
70. `node --test test/jsonl-tail.test.mjs`
71. `node --test test/catalog-stamp.test.mjs`
72. `node --test test/jsonl-incremental.test.mjs`
73. `node --test test/layout-sweep.test.mjs`
74. `node --test test/schema-params.test.mjs`
<!-- count-tests:steps:end -->

| 场景 | 复刻的事故 | 断言数 | 关键断言 |
|---|---|---|---|
| `s1-false-fact.mjs` | 把全 0 输出当成"内核拒绝了" | 38 | 全 0 → `H-001/all-zero`；**不可逆调用被 cancel**；**普通写文件必须放行**（真宿主死锁的反面对照）；**同工具换样本仍放行**；`read` 与 `autonomy_state` 始终放行；证据 <12 字符拒绝；pre-step 注入 structure 合法且同 turn 不重复注入；上游 cancel 不被覆盖；**「不可压缩约束」由磁盘重注入**；**失败证据登记为不可重跑**；**`value` 包装与标量返回值仍被正确分类** |
| `s2-one-failure.mjs` | 只试两条通道就判死 | 35 | 软闸门允许换样本；同指纹聚合 `occurrences` 累加；**重试豁免不覆盖不可逆**；`maxOpen` 达成后硬拦；`autonomy_anchor` 硬拦期仍可用；links 指向不存在 id 被拒；**verified 缺 evidence 被拒**；`fastboot` 三次全失败 → `suspect-unusable` 且文案含"这里用不了"；**能力清单发现**（`toolbox` 输出 → `jadx` / `mcp__windows__Screenshot`）+ **来源白名单的负对照**（同一段噪声从 `read` 出来不登记，从 `toolbox` 出来必须登记）|
| `s3-compression.mjs` | 压缩丢掉两笔 store 的顺序约束 | 43 | 含 offset + 顺序约束 → 不可压 `carries-numbers-or-constraints`；失败证据不可压；KPI 只报保真度不报 token；写锚点后 covered/fidelity 上升；`PINNED.md` 落盘；知识库拒绝不存在的 anchorId；**不传 outcome 时自动判结果类别**（`all-zero`）；**判级真的接上**（`conflictsWithBelief` → L2 `conflicts-with-anchor`、`command` 含 `dd of=/dev/mem` → L2 `irreversible`、L0 说「不必留证据」）|
| `s4-goal-and-panel.mjs` | **不是事故，是覆盖缺口**：模块 7 的主接口零断言 | 51 | 目标 title <4 字符被拒且**不抛异常**（返回可读文本）；blocked 缺原因/原因短于 12 字符都拒；非法 status 拒；done 后仍可追溯；**走满 `reportEvery` 步数后 pre-step 注入 `form=progress`**；注入后计数器清零（不每步都催）；走满下一轮会重新催；`maxInjectPerStep=1` 时只注入 1 条；**webServer 路由真的被注册**且 handler 返回六段数据；**无 webServer 时静默降级不记 error**；**`registration` 字段存在且无注册失败时 `ok.length === 8`**；**删掉 `registration.json` 后重新调 handler → `registration === null`**（不知道 ≠ 是零）；**HTML 控制台路由**（>2000 字符、`text/html; charset=utf-8`、`no-store`、完整文档、只读无写按钮、带 `setInterval` 与错误条容器）；**系统提示 section 无状态**（写入目标后 section 文本不变，动态内容一律走 pre-step 注入，A-DSH49）|
| `s5-negative-claim.mjs` | **事故 1 的语言层本身**：把「我没找到方法」写成「这条路不成立」 | 19 | 检测器认出「不成立」/事故原话「无法复用」/`not possible`；**不把「暂未找到方法」当成否定性断言**；「vendor 的 .so 无法复用」+evidence 但无 samples → 拒绝，文案含「第二十原则」「EDQUOT」「暂未找到方法」；**2 条样本仍拒且提示「还差 1 条」**；样本条目 <6 字符拒；3 条样本写入成功且 `record.samples.length === 3`、`negativeClaim === true`；**诚实措辞（暂未找到方法）无需样本即可写入**；肯定性断言带 samples 也合法 |
| `s6-l2-evidence.mjs` | **模块 2 的最后一环缺调用点**：`gateLevel()` 写好了但没人调 | 21 | 不可逆操作**不被拦**（该做）；判级记录 `level=L2` / `reasons` 含 `irreversible` / `evidenceRef=null`；`unresolvedL2` 查得出欠账；面板与 `pre-step` 都把它摆到眼前（文案含「不是「不许做」」）；带 `sourceCallId` 写锚点会回显销账；销账后欠账归零、面板不再显示；**重复销账幂等**；普通读操作不留账；`gates.jsonl` 有坏行时统计仍工作；**临时目录在包内 `.test-tmp/`（AGENTS.md 第二十四条）** |
**时间语义（bi-temporal，2026-11-29）**：此前一条假设被关闭就只剩一个 `status` 字段 ——
「它 11-28 那天成立过吗」这个问题无法回答。现在每条假设带 `validFrom`/`validUntil`，
**关闭是钉住区间右端，不是删除记录**：`resolveHypothesis` 写 `validUntil`，
历史记录继续留在 `pending.jsonl`，读取侧用 `validityOf()` / `isValidAt()` / `validitySpan()`
（老记录没有新字段时用 `createdAt` 与 `resolution.at` 兜底，不批量改写历史文件）。
区间语义是**左闭右开**：成立那一刻算成立，关闭那一刻已不成立。
CLI `pending` 现在会打「已挂 3 天 4 小时（自 2026-11-29 14:17）」，面板「未决假设」卡
在最久那条挂了超过一小时时显示「最久已挂 N 天」——只报「10 条未决」看不出严重性，
十条都是刚才一分钟内冒出来的，和一条挂了三天，完全是两种局面。
外部先例：Zep/Graphiti 的 bi-temporal 模型（invalidated_at 而非 delete）、SQL:2011 的
system-versioned tables、Datomic 的 datoms（断言带 tx，历史不可变只追加）。

**自检模块（self-audit，2026-11-29）**：前面的模块都在"记录"，没有模块回答
「这套机制本身现在有没有在骗自己」。存量指标看不出来 —— 锚点 206 条、未决 0 条、
闸门 4000 次判定，数字都好看，但 137 条 L2 欠账正躺在库里。`lib/core/selfaudit.js`
因此提供逐项**主动巡检**（项数会随实现增长，README 与工具描述里都不写死数量 —— 第 16 轮加第 11 项时
README 忘了跟上，第 30 轮补回并加了守卫）（对应 SRE 的黄金信号与错误预算、`dsh doctor` 式的自检、
chaos engineering 的"主动去找故障"而不是等告警）：

1. **L2 欠证据**：只算 `irreversible` / `self-claimed` / `conflicts-with-anchor` 三类
   （`REQUIRES_EVIDENCE` + `requiresEvidence()`）。这一条的口径修正是本项目最典型的一次
   "数字吓人但结论相反"：第一版只看 `level==="L2" && !evidenceRef`，真实库报出 **137 条**，
   像 137 次灾难；按 reasons 拆开是 **134 条 `suspicious-clean` + 3 条 `irreversible`** ——
   真欠账 3 条，其余 134 条该做的是修判据/加豁免，不是补证据。口径错一点，结论就反过来。
2. **假设挂太久**：超过 `staleDays`（默认 3 天）还没关的，点名并带「已挂 N 天」。
3. **孤立锚点** / 4. **锚点缺反证条件**：分开报两件事（修法不同：一个要连线，一个要补反证）。
5. **域知识库为空**：有锚点的域却一条机制都没沉淀 —— 锚点是"我记住了什么"，
   知识库是"下次怎么用"，两者缺一就是半个记忆。
6. **闸门 suppressed 占比**：最近 N 条判定里抑制比例过高，说明闸门在空转（拦了但没拦住任何东西）。
7. **可分诊积压**：复用 triage，报"有几条其实已经可以关"。
   判据粒度只到「同一个工具」，而且**工具名必须先归一化**（`canonicalToolName`）：
   真机 `pending.jsonl` 里同时存在 `ops_bash` 97 条与 `bash` 2 条，而 `gates.jsonl` 只记 `ops_bash` 2047 条 ——
   不归一化就等于「两个名字各算一份成功样本」，那 2 条永远匹配不到成功，会被判「要人看现场」。
   这是 A-094（`ops_` 前缀导致 106 条系统性误报）的复发现场：当时修的是 `judge.js`，
   triage 是后来新写的模块，又漏了一次 —— 所以第 14 轮把中间三处 `String(row.tool)` 全部改成
   `canonicalToolName(row.tool)`，并加测试锁住双向（`ops_bash`↔`bash` 两个方向都要能匹配）。
8. **冷锚点**：超过 7 天没被任何一次召回想起的锚点（新写的给 7 天宽限期；召回记录来自 `autonomy_recall` 落盘的 `recall-hits.jsonl`）。冷**不代表错**，所以最高只报 warn —— 但一条将来永远想不起来的锚点，对那时的我等于不存在。这条是 design.md 缺口 ④「没有反馈能发现这条锚点永远没被想起」的直接实现：判据只用"有没有被召回"这个客观事实，不掺"我觉得它重要"。

自检**纯读**，一个字节都不改（有测试盯着：跑完 `gates.jsonl` 内容与目录条目都不变）——
这是它能被无脑定时跑的前提。入口**四个**：CLI `node bin/autonomy.mjs audit`
（`--json` 出结构化）、工具 `autonomy_audit`、面板头部徽章（`bad > warn > ok` 三档，
不做"健康度 87%"这类假精确 —— 算的是条目数不是百分比）、以及 **pre-step 注入**。

注入那条只说 `bad`，不说 `warn`：pre-step 的注入位有限（`maxInjectPerStep` 默认 1），
前面还有目标、未决假设、L2 欠账在排队，`warn` 级的「该补的账」挤进这个位置就会把
「下一步该干什么」顶掉 —— 那是把噪声放在信号前面。判据抽成纯函数 `auditReminder()`
（可测），注入点在 `injectReminders` 的第 6 类，排在最后，抢不过任何人。

| `s7-gate-livelock.mjs` | **插件自己制造的事故**：装进真 profile 后把自己和整个会话锁死（见 §0.1） | 62 | F1 自己拦下的调用**不产生新假设**（`1 → 1`）；F7 `read` 不存在的文件不建假设但留 `probe-miss` 痕迹，写入类报 ENOENT 仍是失败；F8 `read` 读到源码里的 `Unexpected token` 不判可疑，同一段文字从 `pwsh` 出来必须判可疑（负对照的负对照）；**F8b/F8c 查询类 shell**（`Get-Content` / `Select-String` / `Test-Path`）的输出是数据、ENOENT 算探测，带写入重定向的命令仍扫词；**F8d 自报告命令**（`npm run verify` 退出码 0）不判可疑，但普通 `node build/check.mjs` 输出同样文字仍判可疑；F3 `maxOpen=2` 时 open 恰好 2 条、超出记 `suppressed`；F9 A 会话的假设不拦 B 会话、但仍拦 A 自己的不可逆操作、B 的上下文里不出现 A 的假设；**F9 回执与视图**：关闭本会话唯一假设后回执说「本会话已放行」+「另有 1 条来自其他会话」而不是拿全量数字吓唬人；`autonomy_state` 默认只报本会话（标题写明）、点出别处还有几条、给出 `scope=all` 入口，本会话列表里不混入别会话那条，`scope=all` 看得到它且两种视图条数差正好是那 1 条；F4 hard 之后 `acp_status`/`skill`/`skill_catalog`/`toolbox`/`read`/`grep` 全部放行、重复同一工具仍拦、换路径放行；F6/F5 8 个工具全注册失败时闸门自动降级为不拦 + error 级日志 + 注入「闸门已降级」；**有未决假设时 `edit` 放行**（真宿主里正是它被锁死，导致连修复都做不了）；**F8e 跨边界命令**（`wsl.exe ...; adb.exe push ...`）输出里的 `socket(NETLINK_XFRM) -> -1 errno=13 (Permission denied)` 是**被测内核的返回值**，不判可疑，但必须留 `kind=exempt` 的 `cross-boundary` 痕迹（将来看见「明明有可疑字样却没建假设」能查到是这条放过的），`wsl.exe` 只作为参数出现时仍判可疑 —— 真机 H-149/H-152/H-153 三条同族假设就是这条缺陷喂出来的；**F8f 真机工具名**：宿主的工具叫 `ops_inspect_local_file` / `ops_bash`，而豁免表写的是 `read` / `bash`，实测 `.state/gates.jsonl` 里 `ops_inspect_local_file` 32 次、`ops_bash` 68 次、`ops_grep` 6 次 suspicious-clean —— **判据按字面量比名字，等于在真机上一句都没生效**；改成 `TOOL_ALIASES` + `canonicalToolName()` 后两者同判，负对照（`ops_bash` 跑 `node build/check.mjs`）仍判可疑；**F14 `ABORTED_BEFORE_DISPATCH` 不产生假设**（调用根本没派发出去，证明不了能力不存在，而且它会自我喂养）+ 留下 `external-abort` 痕迹 + **对照：真实失败仍然记假设**（豁免只针对外部中断）|
| `s8-bounded-growth.mjs` | **第三次覆盖审计的产物**：不看「拦得住吗」，看「跑久了会不会烂」 | 32 | `rotateJsonl` 主文件只留最近 keep 行、**归档 + 主文件 = 原始行数（一条都没丢）**、保留的是最近而非最早、未达阈值一动不动；`compactPending` **open 一条都没丢**（静默丢一条 open = 悄悄放行一次）、只留最近 keepClosed 条已关闭、归档后 `loadPending` 仍看得见 open；`recentFailures` 接线（`autonomy_scan tool=pwsh` 输出「## pwsh 最近 1 次失败原文」+ 原始错误）；`COMPRESSION_POLICY` 单一真源（工具输出的政策与常量逐行一致）；`consistency` 接线（两条同域锚点触发词重叠 → 面板报「可能冲突」并点名 `A-001`/`A-002`）；**`verify-host` 不再把 catalog 元信息当工具**（`version`/`builtAt`/`probe`/`entries`/`knownNames` 全部不出现，只留 `entries` 里的真工具）；**四个配置键终于有断言**：`stallAfter=2` 时第 3 次只读就报停滞（原来 `Math.max(10,…)` 把 2 静默抬成 10）、`stallAfter` 默认 20 时 3 次不算停滞、`injectEnabled=false` 一个提醒都不注入但假设照样建、`audit=false` 不写 `gates.jsonl`、`allowFirstAnchorWithoutLinks=false` 时首锚点无 links 也被拒 |

`s4` 是覆盖审计的产物：grep 全仓库发现 `autonomy_goal` 与 `webServer` 在测试里出现 **0 次**。「永不停止驱动器」的唯一接口从没被测过 —— 一个模块有零条断言，它不是"实现了"，是"写了"。写 s4 的过程中它立刻抓到一个真缺陷：`reportEvery=3` 被 `Math.max(5, …)` 静默抬到 5（配置写了但不生效，且没有任何地方告诉你）→ 已改为精确执行。

`s5` 补的是前四个场景够不到的一层：**s1/s2/s3 都在拦工具输出，而事故 1 发生在模型的结论措辞里**。工具输出分类（judge.js）看不见「这条路不成立」这句话，所以闸门必须落在锚点落盘的硬校验里。首跑 18/19，唯一失败是我自己的断言写错了（写了一处「只有 2 条」，实际文案是「当前 2 条」）；顺带发现拒绝文案虽然报了当前条数，却没算「还差几条」，已补。

`s6` 是第二次覆盖审计的产物，抓法比第一次更狠：不是 grep 测试文件，而是 grep **调用点**。`gateLevel` 在 `lib/index.js:31` 被 import，然后整个仓库再没有任何一行调用它 —— 判级函数整整一个版本都是装饰。同理查出 `associationsFor` 也零调用。修法不是删函数，是把它接到 `captureResult` 里，并补上"欠账 → 摆到眼前 → 补上 → 销账"的闭环。

同一次审计还翻出另一个零调用者：`classifyResult` 与 `gateLevel` 在 `lib/tools.js` 里也只剩 import 行。这次没有删，而是**接上更自然的位置** —— `autonomy_context action=judge`。既然模型会拿一段文字问"这个能压吗"，那它同样会问"这段结论算几级"，两个判定本来就该在同一处给出：不传 `outcome` 就自动判（`all-zero` / `empty` / `suspicious-clean`），并顺带报判级（传 `conflictsWithBelief` 或 `command` 含 `dd ... of=/dev/mem` 就是 L2）。s3 因此从 30 条增到 38 条断言。

**这条教训值得单独记**：一个函数"零调用"有两种命运 —— 该删的（死代码）与该接的（写好了但忘了接）。区分办法是问"这个能力有人需要吗"。`gateLevel` 与 `classifyResult` 都有人需要，只是接线点不在我最初想的那个文件里。

**空断言（本轮第二次踩，值得记）**：给能力清单发现写负对照时，我用 `useState` / `useCallback` 当"不该被登记"的样本 —— 断言通过了。但通过的原因是**正则本身只认小写**（`[a-z][a-z0-9._-]`），跟来源白名单毫无关系。也就是说那段断言什么也没测：把白名单整个删掉它照样通过。修法是把噪声换成全小写的 `usestate` / `usememo`，并加一条**负对照的负对照** —— 同一段噪声文本如果来自 `toolbox`，必须被解析出来（实测 `["skill:usememo","tool:usestate"]`）。只有后者成立，前者才能证明"是白名单拦住了它"。

这条规则可以推广：**任何"不该发生 X"的断言，都要配一条"同样的输入在该发生的地方确实发生了"。** 否则你测的可能是另一个更早生效的过滤器。

另有 `test/smoke-installed.mjs`：用**真 profile 的模块解析**（`createRequire(profile/package.json)`）加载插件，验证 `export const name`、全部工具都注册成功、全部钩子都挂上、bundle patch 行、profile 注册表。断言条数见 [`docs/test-counts.md`](test-counts.md) —— 那是 `node bin/count-tests.mjs` 实跑生成并自动同步的，写死在这里的第二天就会过期（这就是本文件里曾经写着「20 条断言」而实际是 25 条的原因）。
这一步抓到了一个本地测试永远抓不到的缺陷：插件**没有导出 `name`**（本地相对路径 import 也能 apply，所以一直没暴露）。

它后来又多了七条**形状**断言（`output.schema` + `output.render` 可调用、`parameters.type === "object"` 且有 `properties`、工具名符合宿主命名规则、`description` 不空、`execute` 是函数、`render({}, "hello")` 返回 `[{type:"text",text:"hello"}]`、`render({}, null)` 返回空串而不是 `"null"`）。理由就是上面那条 F10 —— **假 ctx 的 `register` 是恒等收集，什么都不校验**，所以"宿主会拒收什么"这件事必须由测试自己补上，不能指望替身。严格化之后仍然全绿，说明修复在模块层是对的；宿主是否真的接受，只能等重启后用 `.state/registration.json` 判。

### 4.1 真宿主加载状态（决定性证据，不是推断）

`node bin/verify-host.mjs`（`npm run verify-host`）输出：

| 观测 | 值 |
|---|---|
| 宿主进程（监听 `DSH_WEB_URL` 端口的 `DeepSeekRuntime.exe`）启动 | **2026-11-28 12:07:50** |
| profile `package.json` 安装时间 | **2026-11-28 18:47:58** |
| `steps.json` 的 `count` | 文件不存在（从未 tick） |
| `<stateDir>/config.json` | 不存在（`ensureLayout()` 从未被宿主执行） |

→ 判定 **`not-loaded-needs-restart`**：宿主进程的插件列表是 12:07 的旧快照，安装发生在 **6 小时 40 分钟之后**，所以这一轮进程**必然**没有加载本插件。这是证明过的事实，不是"可能重启一下就好"的猜测。

**为什么不能用 HTTP 端点探测**：实测 `/dsh-autonomy/api/state`、`/api/definitely-not-a-real-route-xyz`、`/` 三者**全部返回 401** —— 鉴权在路由匹配之前就拦掉了。一个对「路由注册了」与「路由根本不存在」给出**相同输出**的观测，没有分辨力，不能当证据（教训已锚点化为 A-DSH33）。

**重启之后：加载成功，然后立刻出事。** 用户重启后，`.state/steps.json` 变成 `{"count":28,"sinceReport":23,"lastTool":"read","readonlyStreak":4}` —— `tools/pre-execute` 真被调了 28 次，加载**证实**。同一时间 `.state/gates.jsonl` 涨到 49 行、`hypotheses.jsonl` 涨到 22 条，用户报告其他对话一起报错。完整经过与十个缺陷见 **§0.1**。结论：`verify-host` 的四步清单只证明了"加载"，没有证明"加载后可用"—— 这个区分是补上来的。

**第二轮真宿主观测（2026-11-28 21:13:57 装回修复版）**：装上后本会话立刻收到 `form:hypotheses` 注入（「本会话未决待证伪假设 10 条」+「另有 21 条来自其他会话的假设…不影响本会话的闸门」）⇒ **F9 会话隔离与新增文案在真宿主里确认生效**。随后读盘核对：

| 观测 | 值 | 读出了什么 |
|---|---|---|
| `pending.jsonl` | 31 条 `open`，时间全在 `12:14:06–12:30:08Z`（事故那一轮），分属 3 个会话 | 修复版装上之后**新增 0 条** |
| `gates.jsonl`（修复版之后 12 条） | `allow 10 / level 1 / suppressed 1` | F3（达 `maxOpen` 改记 `suppressed`）与 F4（`open=10` 时 pwsh/write/edit 全 `allow`）同时被证实 |
| 上述 `allow` 行 | 全部带 `DEGRADED` 标记 | `registrationHealth.failed` 非空 ⇒ **8 个工具一个也没注册上**，F5 从推断升为实测 |
| 本会话可用工具清单 | 有 `mnemon_*` / `ig5_*`，**没有** `autonomy_*` | 与上一行交叉确认 |
| `registration.json` | 不存在 | 当前进程跑的还是 21:13 那版代码（21:19/21:21 的修复未加载） |

→ 31 条历史假设已逐条 `abandoned`（附证据「v0.1 闸门自锁造成的假失败」，不删文件 —— 删了就没人知道当初发生过什么），剩余 `open` **0**。

**当前状态（截至 2026-11-28 21:45）**：`dsh-autonomy` 已在 `dsh.profile.bundles` 里并加载运行（`steps.json` 的 `count` 已涨到 125+），闸门因 F10 处于 `DEGRADED` 只观测状态。要让 F10 的修复生效，必须**重启宿主**（改源码 ≠ 改运行中的插件，A-DSH62）。重启后判据只有一条：`.state/registration.json` 里 `ok` 是否列出全部 8 个工具名。

**第三轮：F10 关闭（2026-11-28 22:36 用户完全退出并重启 DeepSeekRuntime）**

| 观测 | 值 | 结论 |
|---|---|---|
| 宿主进程启动 | **2026-11-28 22:36:35** | 比全部源文件新（最后一处改动 22:14） |
| `.state/registration.json` | `{"total":8,"ok":[...8 个工具名],"failed":[]}` | **F10 关闭**：`output.schema + output.render` 就是宿主拒收的全部原因 |
| `autonomy_state` 工具 | 真的被调用并返回完整面板 | 与上一行交叉确认（`failed: []` 不是自报，是同一个进程里的真实注册结果） |
| `bin/verify-host.mjs` | `loaded-and-working`，且**不列任何过期源文件** | F11 的 `stale-code-needs-restart` 判定有效（修之前它会把"跑的是旧代码"报成"一切正常"） |

**这次重启同时暴露了 F8 的第四种变体**：会话里挂着 5 条误判假设（H-037–H-041），全部是「内容里的词被当成结果状态」—— 清理脚本自己的输出里列着待清条目名（含 `Permission denied`/`Error:`）、`node -e` 一行式的退出码被当成本体失败、`pwsh` 包着 `grep` 绕过了 `read/grep` 白名单、`compress` 的摘要里记录着历史失败。五条逐条 `refuted` 并写清理由后闸门立刻放行。**这不是回归，是同一个 F8 病灶在四个新位置上现身** —— 判据仍是"这段文字是命令的结果状态，还是命令处理的内容"。

---

## 5. 配置项（`cordis.patch.yml` 或 `<stateDir>/config.json`）

| 键 | 默认 | 含义 |
|---|---|---|
| `enabled` | `true` | 总开关 |
| `stateDir` | `""`（包目录 `.state`） | 状态目录 |
| `gateEnabled` | `true` | 闸门开关（**不影响观测**）。工具注册失败时会被自动降级为 `false`（F6） |
| `hardAfter` | `3` | 同类失败累计几次进入 hard（hard 后只拦**重复同一工具**，见 §2.2） |
| `maxOpen` | `3` | 同时几条未决假设就不再新建（超出记 `gates.suppressed`）；同时构成 hard 判定条件 |
| `reportEvery` | `25` | 每 N 次工具调用强制一次进度汇报（0=关）。**按配置精确执行**，不再静默抬高下限 |
| `stallAfter` | `20` | 连续 N 次只读无产出判定停滞 |
| `injectEnabled` | `true` | 是否在 pre-step 注入提醒 |
| `maxInjectPerStep` | `2` | 单步最多注入几条 |
| `allowFirstAnchorWithoutLinks` | `true` | 空库时允许第一条锚点无关联 |
| `audit` | `true` | 每次闸门判定写 `gates.jsonl` |

`config.json` **优先于** `cordis.patch.yml` —— 否则每次重启都会把用户/面板的开关按回去。

---

## 6. 与外部先例的对照

详见 `work/refs/research/01-selfimprove-papers.md`、`02-memory-architectures.md`、`03-context-engineering.md`。要点：

| 先例 | 被采用的机制 | 差异（为什么不能照抄） |
|---|---|---|
| Reflexion | 只在失败时写反思；滑动窗口保留最近 3 条 | 它是"再多问模型一次"；本插件不调模型，改为"强制生成可证伪假设 + 闸门不许推进" |
| ExpeL | insight 投票表（+1/−1/归零删除） | 本插件的锚点靠 `merge` 收敛，没有投票；因为没有跨任务的成功信号 |
| Voyager | 索引键 = 描述 embedding、入库须过 critic | 本机无 embedding/向量库，改用触发词 + 图扩散 |
| MemGPT/Letta | 分层预算（70% 警告 / 100% flush） | 本插件不做自动驱逐，宁可留滞也不误删（删错的代价不对称） |
| A-MEM | 写入即建链（对全库 cosine top-k） | 无向量库；A-MEM 就地改写旧笔记且**不留痕迹**，本插件同样就地合并但每次留 `history` 摘要 —— 差别不在「就地」而在「看不看得出来源」 |
| Zep/Graphiti | bi-temporal、矛盾只关区间不删 | 采用两时间戳（`validFrom`/`validUntil`，左闭右开、关闭时钉住右端、记录不删）；没做到四时间戳 —— 少了「记录何时被写」与「事务何时生效」的分离 |
| CLAUDE.md / AGENTS.md | 分层 scope、原子条目 | 官方原文：「import 不减 token」；且规则无强制力 —— 所以必须落到 `tools/pre-execute` |
| Cline Memory Bank | 六文件依赖图、更新四触发 | 文件数太多，本插件压到四段 + JSONL |
| Aider repo map | PageRank 排序 + token 预算内的骨架 | 本插件压的是"知识条目"不是代码符号，排序用 pin 特征而非 PageRank |
| LLMLingua | 压缩率-性能曲线、数字/代码是失效点 | 直接支撑"数值/约束一律不压"这条硬边界 |
| Anthropic agents 指南 | workflow 与 agent 的分界、每步从环境取 ground truth | 本插件明确是 workflow 增强（钩子层），不是 autonomous agent |

---

### 2.18 第 33 轮：账本里不许躺着凭据

前 32 轮查的是「说得对不对」「算得对不对」。这一轮查**不该被记住的东西有没有被记住**。

**现场**：`work/tmp/scan-secrets-33.py` 扫 `.state`（只打印掩码，不打印完整 token），14 处真凭据明文：

| 凭据 | 落在哪 |
|---|---|
| GitHub token（`https://x-access-token:<TOKEN>@github.com/...`） | `pending.jsonl` 71/82/84、`gates.jsonl.archive.jsonl` 8444/10685 |
| 本地控制台访问令牌（`?token=XXX`） | `evidence-ledger.jsonl.archive.jsonl` 727/906/931、`evidence-ledger.jsonl` 877 |

根因很直白：闸门把失败命令**原文**写进 `gates.jsonl` / `pending.jsonl`，证据账本把输出摘要写进
`evidence-ledger.jsonl`，全程没有脱敏。`.state` 不进发布包（所以没上传 GitHub），但它在本机磁盘上
一直躺着 —— **一个能被读到的 token 就是仓库的完全控制权**。

**修法**：新建 `lib/core/redact.js`（`redact` / `redactValue` / `hasSecret`），7 类形态：私钥整块、
`Authorization: Bearer|Basic`、`user:pass@` 型 URL（**保留用户名与仓库路径**）、`github_pat_`、
`gh[pousr]_`、query 里的 `?token=` / `api_key=`、`key=value`。收口只认一个出口：`store.js` 的
`writeAtomic` 与 `appendJsonl`（含 legacy 迁移时的追加），`bin/autonomy.mjs` 的两处导出文件一并脱敏。

**判据**：账本要记「发生了什么」，不是「用了哪个秘密」。抹成 `https://x-access-token:***@github.com`
之后，「哪个仓库、哪一刻、用了 token 注入 URL」全都还在。

**另一半：代码不许被误伤。** `const token = process.env.GITHUB_TOKEN` 这种片段在账本里很常见，
抹掉它等于把证据变成不可读 —— 宁可漏抹一个秘密，也不能把证据毁成乱码。`redact.js` 的值边界排除
空格/点/括号/引号/`@`/`/`/`$`/`{}` 且长度 ≥12；`test/redact.test.mjs` 有一条专门钉住 5 个不该被抹的代码样本。

**守卫**（`test/redact.test.mjs`，9 条）：

1. GitHub token 三种形态（URL 注入 / 裸 token / PAT）
2. 本地 `?token=`
3. Authorization 头 + 私钥 + key=value
4. 代码不许被误伤（5 个样本）
5. 脱敏幂等（抹过再抹一遍不能变样）
6. `hasSecret` 连着调不漂 —— 用 `search()` 而不是 `test()`，带 `g` 的正则 `test()` 会推进 `lastIndex`
7. 落盘层真挡住：`appendJsonl` + `writeAtomic` 写出去的文件里没有明文
8. `redactValue` 递归脱敏、键名不动、数字与布尔不动
9. **落盘只有一个出口**：`lib/` 下除 `store.js` 外不许直接写文件；CLI 导出必须走 `redact`

第 9 条是这轮最容易被漏掉的一半：收口的意思是「所有落盘都从 `store.js` 出去」—— 只要有人绕过它，
脱敏就等于没做，账本干净了而导出文件里照样躺着明文。

**清理**：`.state` 里 16 行明文已抹掉（`evidence-ledger.jsonl` 3、`evidence-ledger.jsonl.archive.jsonl` 9、
`gates.jsonl.archive.jsonl` 2、`pending.jsonl` 2）。**不备份** —— 备份一份含明文的文件等于再留一份
明文，正是要消除的东西。结构与证据一字未改。

**失效模式**：`redact.js` 的形态清单是有限的；出现新的凭据形态（新的前缀、新的 header 名）不会被
自动认出。要补的是**形态**，不是「再跑一遍清理」。另外：**明文曾落过盘 ⇒ 那个 token 应当被轮换** ——
抹文件不等于撤销泄露。

---

### 2.19 第 34 轮：写下来的东西，后来的人看得懂吗

**问题**：前 33 轮都在查「系统做得对不对」，这一轮查的是「系统写下来的东西，后来的人看不看得懂」。
`.state/` 里有 9 个 JSONL、5 个 JSON、锚点分片，**88 个字段名，一个语义说明都没有**。

**审计**（`work/tmp/audit-schema-34b.py` → `work/tmp/schema-34-report-v2.md`）查出五条真缺陷：

1. **`head()` 的截断预算被宿主前缀吃掉。** 宿主把 `[cwd: resolvedFrom="…"; cwdSource="…"] `（**91 字符**）
   拼在文本最前面，而 `head(text, n)` 直接 `slice(0, n)` —— 被切掉的正是**命令开头**。
   实测：evidence-ledger **83%** 的 head 带前缀、**77%** 顶到 500 上限；gates 65%/75%；pending 63%/80%。
   修：`lib/core/redact.js` 加 `stripHostCwdPrefix()`（先剥前缀再截断），`gate.js` 的 `head()` 与
   `economics.js:51`（evidence-ledger 的 head 写入点，它自己写了一套、没走 gate.js）都改用它。
2. **`open` 一词五义。** gates 行 `open`（未决假设条数，数字）/ pending 的 `status:"open"`（字符串）/
   `kb.js` 的未解分区（数组）/ `client.js` 的 UI 展开（布尔）/ 内部变量 `openCount`。
   修：gates 那一项改名 `openHypotheses`；`openCount` → `openHypotheses`。gates 的 `open` **无任何下游消费者**
   （`row.open` 在 lib/core 与 bin 零命中），改名的代价只有历史归档里的旧名。
3. **`reason` 与 `reasons` 并存。** gates 行里 `reason`（字符串：这次为什么拦，3512 行）与
   `reasons`（数组：判级理由，346 行）并存。修：账本字段改名 `levelReasons`；
   **函数返回值 `{level, reasons}` 不动**（`gateLevel()` 是 API，`test/judge-matrix.test.mjs` 依赖它）。
   读侧一律 `row.levelReasons ?? row.reasons ?? []`（新名优先，旧归档兼容）。
4. **`status` 三套值域共用一个字段名**（假设 / 目标 / 事件）。不合并（三个文件语义本就不同），
   改成**在字典里各自写死值域**，并写进守卫。
5. **临时文件残留在永久目录里。** `writeAtomic` 的临时文件命名 `${file}.${pid}.${ts}.tmp`，
   进程被 SIGKILL / 宿主重启时它会永远留着 —— 实测 `.state/tools.json.1488952.1796035394071.tmp`
   38490 字节，躺在那里 9 天。修：`writeAtomic` 用 `finally` 清理，并在每次写完后
   `sweepStaleTemps()` 顺手删掉同名的陈旧 tmp（mtime > 10 分钟）。

**产出**：
- `docs/state-schema.md` —— 语义字典：每个字段的类型、含义、单位、值域、**写入点（文件:行号）**，
  外加「多义词表」（这一轮的重点：同名不同义是账本最坑人的地方）。
- `test/state-schema.test.mjs` 7 条守卫：① 字典小节齐全、无占位词 ② **账本里出现的每个字段名都必须登记**
  ③ 源码里不许再写 `openCount` / `reasons:` ④ 多义词表必须覆盖那五个词
  ⑤ 账本里的时间戳一律 ISO 毫秒 UTC ⑥ 写完不留临时文件、陈旧 tmp 会被清 ⑦ 前缀不挤掉命令开头。

**怎么测的**：verify 链新增这一步；守卫自己跑过 7/7。
首轮 verify 红了两条（场景 6「判级原因点名不可逆 — []」、场景 7「F8e 豁免必须留痕 — 0 条留痕」）——
**两处都是场景脚本还在读旧字段名 `reasons`**。改法与 `gate.js` 相同：新名优先、旧名兜底。
这正是改名必须带消费者一起改的证据：写侧改一处不够，全仓库有 4 个读点。

**失效模式**：字典会过期 —— 新增字段忘了登记，守卫第 2 条会红（这是它存在的意义）；
但守卫只能看**字段名**，看不了字段**含义**写得对不对，那仍靠人。
另一处自我纠错：`evidenceAt` 一开始被我归进「无写入点」，复核 `gate.js:587` 才发现它有写入点 ——
**审计脚本覆盖不全 ⇒ 结论也可能是错的**，所以字典里每个「无写入点」都要回源码核一遍。

---

### 2.20 第 36 轮：账本会不会无限长，归档之后数据还在不在

**问题**：前 35 轮查的是「系统做得对不对」，这一轮查的是「**账本会不会无限长，轮转出去的数据还在不在**」。

**取证**（`work/tmp/audit-growth-36.mjs`，2026-12-02 03:49 实测）：

| 账本 | 活动窗口 | 归档 | 合计 |
|---|---|---|---|
| `gates.jsonl` | 4042 行 / 772 KB | **12496 行 / 2.26 MB** | 16538 行 |
| `evidence-ledger.jsonl` | 4018 行 / 2.55 MB | 2449 行 / 1.67 MB | 6467 行 |
| `pending.jsonl` | 212 行 / 530 KB | 265 行 / 682 KB | 477 行 |
| `events.jsonl` | 1323 行 / 322 KB | — | 1323 行 |
| `tools.json` | 1734 行 / 46 KB | — | **无上限**（`catalog.js:39-46` 每次探测全量重写） |

**四条真缺陷**：

1. **「归档不是删除：仍然可查、可追溯」是假承诺。** `store.js`（`rotateJsonl`）、`gate.js`（`compactPending`）、
   `index.js`（`runMaintenance`）三处注释都这么写，而全仓 grep 之后发现：**`lib/` 与 `bin/` 零处读归档文件**
   （只有测试读）。`bin/autonomy.mjs` 的 `export` 导出的是**锚点 Markdown**（`exportAnchorsMarkdown`），不是账本归档。
   后果不是「多占点磁盘」，而是**统计口径与真实历史不符**：面板与 CLI 报的闸门条数、证据条数都只算活动窗口，
   归档里那 12496 条闸门记录在账面上等于不存在。
2. **归档文件自己无上限。** `rotateJsonl` 每次往同一个 archive 追加，archive 永不轮转 ⇒
   「有界增长」只对活动文件成立（实测 gates 归档已 2.26 MB 且只增不减）。
3. **归档命名两套规则。** `<file>.jsonl.archive.jsonl`（`rotateJsonl`）vs `pending.archive.jsonl`
   （`compactPending` 硬编码名），而 `docs/state-schema.md` 只写了前一套 ⇒ 读侧必须兼容两种，否则旧文件成孤儿。
4. **`tools.json` 无上限**，且 `LAYOUT.traps`（`kb.js:220` 读）指向的 `traps.jsonl` 在 `.state` 里根本不存在。

**改法**：

- 新模块 `lib/core/archive.js`（读侧）：`archivePathsFor`（两种命名都认）、`readArchive`（读归档行）、
  `archiveStats`（条数 / 字节 / 首尾 ts，**不做 JSON 解析** —— 归档上万行而面板每 5 秒轮询一次，
  逐行 `JSON.parse` 会让每次轮询多花上百毫秒；文本级统计只要「多少行、首尾什么时刻」就够了）、
  `readWithArchive`（活动 + 归档按 ts 合并，**热路径别用**）。
- `lib/core/store.js`：`ARCHIVE_KEEP = 50000` + `trimArchive`（带锁）/ `trimArchiveUnlocked`（锁内版）。
  **为什么要 unlocked 版**：`compactPending` 在锁内把行搬进 `pending.archive.jsonl`，
  那个文件与 `pending.jsonl` 同目录 ⇒ 同一个锁文件，再取一次锁就是**自锁死**。
- `lib/core/gate.js`：`compactPending` 追加归档后立刻裁剪，返回值带 `archiveTrimmed`（丢了多少条）。
- `lib/core/state.js`：`buildState` 增 `archives` 字段（gates / evidenceLedger / pending 三个账本的归档统计）。
- `lib/client.js`：面板页脚多一行「归档 N 条（活动窗口之外，不计入上面的数字）· 查：
  `node bin/autonomy.mjs archive all`」—— 之前面板的数字只算活动窗口，却从没说这件事。
- `bin/autonomy.mjs`：新增 `archive [账本|all] [all]` 子命令（第二个 `all` 表示要全部行）。

**守卫**：`test/archive-reachability.test.mjs` 6 条 —— ① 两种历史命名都认 ② 统计准且不解析 JSON（坏行也不崩）
③ 超上限被裁剪且**记录丢了多少** ④ **lib/ 与 bin/ 两侧都真的读归档**（防回到只写不读）
⑤ CLI `archive` 子命令跑得出来 ⑥ 面板必须说清归档不在活动窗口的数字里并给出查询入口。

**守卫有效性自检**：把 `lib/client.js` 里的 `node bin/autonomy.mjs archive all` 改成 `archiveXX`
⇒ 守卫转红（EXIT=1，3 处 not ok）；改回 ⇒ 全绿（EXIT=0）。**没验证过的守卫不算守卫。**

**怎么测的**：`node --test test/archive-reachability.test.mjs` 6/6 通过；
真机上 `node bin/autonomy.mjs archive all` 报出 gates 归档 12700 条 / 2.2 MB、时间范围
2026-11-28T12:13 → 2026-12-01T02:47，evidenceLedger 归档 2527 条 / 1.7 MB。

**失效模式**：

- `archiveStats` 是文本级统计 ⇒ **坏行也算一行**。它报的是「磁盘上有多少行」，不是「有多少条有效记录」；
  要有效条数得用 `readArchive`（会解析 JSON，成本高）。
- `trimArchive` 会**真的丢数据**：超过 50000 行的最老归档行被裁掉。当前上限远大于实测值（12700 行），
  但「有界」与「不丢」本质冲突 —— 这里选了有界，并且把丢了多少条记下来。
- **归档可查 ≠ 归档进了检索路径**：`recall` 仍只查锚点，不查账本归档；
  「可查」目前指 `archive` 子命令与面板页脚这一条路。
- 归档统计进了 `buildState` ⇒ 会进每 5 秒轮询的快照，所以 `archiveStats` 特意不解析 JSON；
  代价是它数不出「有效条数」。

---

### 2.21 第 37 轮：工具目录账本会不会无限长，读侧会不会拿到「假空」

**问题**：前 36 轮查的是「账本对不对」「归档查不查得到」。这一轮查的是**工具目录这一本账**：
它会不会无限长？每次观测要付出多少同步开销？以及 —— 知识库里的「陷阱」分段为什么**永远是空的**？

**取证**（`work/tmp/audit-37.mjs`，2026-12-02 05:05 实测，只读 `.state`）：

| 观察 | 数值 | 含义 |
|---|---|---|
| `tools.json` | 46703 B / 1760 行 | 每次探测全量 `readJson` + 全量 `writeJson`（`catalog.js` 旧实现） |
| `tools.json` 的 entries | 82 条，其中 **1 条 name 是 613 字符的 assistant 消息** | 宿主把一条聊天记录当成工具调用送进了 `tools/pre-execute` |
| 历史写放大 | 14066 次调用 × 46 KB × 2 ≈ **1.31 GB** | 每次工具调用都同步全量重写 |
| 单次同步开销 | **16.461 ms / 每次工具调用** | 阻塞宿主主线程 |
| `LAYOUT.traps` | 指向 `traps.jsonl`，`.state` 里**不存在** | 全仓 grep 只有 6 处命中，**零写入点** |

**两条真缺陷**：

1. **`LAYOUT.traps` 是幽灵账本。**
   `store.js` 声明了 `traps: "traps.jsonl"`，`kb.js` 读它拼「陷阱」分段 —— 但**没有任何写入点**，文件也从来不存在。
   而 `readJsonl` 遇 ENOENT 返回空数组（降级不崩）⇒ **知识库的「陷阱」分段一直是空的，且看不出是空的**。
   真相在别处：`kind === "trap"` 的锚点真实落在 `.state/anchors/<domain>.jsonl`。
   一般性教训：**「读侧遇缺失降级为空」会让「从未实现」看起来像「本来就没有内容」** —— 降级是对的，但必须有一处守卫证明「这里本该有东西」。

2. **`tools.json` 的 `entries` 无界，且每次调用都全量重写。**
   `entries` 以工具名为键，而宿主送来的 `execution.name` 是**任意文本** ⇒ 每来一条 assistant 消息就多一个键。
   名字还会被渲染进 Markdown 表格 ⇒ 换行与超长会破版。

**改法**：

- `lib/core/catalog.js`：
  - **名字白名单** `TOOL_NAME_RE = /^[A-Za-z0-9_.\-]{1,64}$/`。不合法的名字**不进 `entries`**，只记 `ignoredCount` + 清洗过的样本（非白名单字符换 `·`、空白折叠、截断 80）。
  - **读盘时清洗历史脏条目**（`sanitizeEntries`）：实测 46761 B → 43656 B。
  - **内存是真源**：读走缓存（面板 5 秒轮询零写盘、且总是最新），写走节流（**每 20 次或每 5 秒**落盘一次），维护点 `runMaintenance` 显式 `flushCatalog`。
  - **外部改动检测**：磁盘比缓存新、或文件被删 ⇒ 以磁盘为准。
    唯一例外：「磁盘本来就没有 + 缓存本来也空」⇒ 缓存有效 —— 这条是**守卫抓出来的真 bug**：第一版把「文件不存在」一律当缓存过期，
    于是新目录每次读都丢统计（实测 50 次调用只剩 31 次，断言 `actual: 31, expected: 50`）。
- `lib/core/kb.js`：陷阱分段改从锚点分片筛 `kind === "trap"`（`loadAnchors` 本来就已 import）。
- `lib/index.js`：`runMaintenance` 里 `compactPending` 之后 `flushCatalog(stateRoot, { force: true })`。

**守卫**：`test/catalog-hygiene.test.mjs` 7 条 —— ① 名字白名单放行 ② 非法名不进 `entries`、只留计数与清洗过的样本
③ 合法名照常累计 ④ **写盘节流**（50 次调用的写盘次数有上限，且内存统计不丢）
⑤ `flush` 之后磁盘上有最新统计 ⑥ **源码不许在 `observe*` 里出现 `saveCatalog`**（防写放大回来）
⑦ kb 的陷阱分段来自锚点、且源码里不再有 `readJsonl(...LAYOUT.traps)`。

**守卫有效性自检**：本轮守卫**当场抓到一个真 bug**（上面那条缓存作废条件），改前红（`actual: 31, expected: 50` + `TypeError: Cannot read properties of undefined`）、改后 7/7 绿。**能抓到自己作者的 bug 的守卫，才算守卫。**

**怎么测的**：`node --test test/catalog-hygiene.test.mjs` 7/7 通过；
bench（`work/tmp/bench-37b.mjs`，真实函数 + 真实 46 KB 文件 + 临时 state 副本）：
**16.461 ms → 0.897 ms**（18.4 倍），50 次调用写盘 **5** 次，写放大 1.31 GB → 218 KB。

**失效模式与代价**：

- 进程猝死（SIGKILL / 宿主崩溃）会丢最近 ≤20 次**观测统计**。统计不是账本真相（闸门与证据在 `gates.jsonl` / `evidence-ledger.jsonl`，**没有丢**）。
- **CLI 是另一个进程**，读的是磁盘 ⇒ 最多滞后 5 秒。所以任何「读磁盘」的调用点必须先 `flush` —— 本轮因此改了两个测试
  （`test/cli.test.mjs`、`test/scenarios/s2-one-failure.mjs`，后者原本直接报 `ENOENT: tools.json 不存在`）。
- `ignoredSamples` 只留最近 3 条 ⇒ 想知道「第 4 次非法名字长什么样」得靠 `ignoredCount` 知道发生过，读不到原文。
- 名字白名单按**形状**判定，不判定工具是否存在 —— 所以它拦不掉「形状合法但根本不是工具」的调用（那要靠调用统计与判级）。

### 2.22 第 38 轮：面板 5 秒轮询会不会把大账本反复读进内存

**取证**（2026-12-02 实测）：一次 `buildState` 读 **56 次文件 / 24.6 MB / 1339 ms** —— `evidence-ledger.jsonl` 被读 5 遍、`gates.jsonl` 4 遍、`pending.jsonl` 3 遍、每个锚点分片 3 遍（`buildState` / `selfAudit` / `renderPinned`）；`archiveStats` 每次把三个归档共 4.9 MB 读进内存再 `split`，只为了数行数和首尾时间戳。乘 5 秒轮询 = **每分钟 289 MB、每小时 16.9 GB**，另加每分钟 58 MB 归档白读。第 37 轮只修了**写放大**（`tools.json` 每次观测全量重写），读侧这一半当时没动。

**两条真缺陷**：① `readJsonl` 没有缓存，同一份账本在同一轮里被多个消费者各读各的 —— 这不是「文件大」，是「一次渲染里重复读同一份数据」；② `archiveStats` 没有缓存且做的是文本级统计，却每次全量读 4.9 MB 归档。两者都不会报错，只会让面板越用越慢，且越慢越像「插件在干活」。

**改法**（`lib/core/store.js` / `lib/core/archive.js`）：`readJsonl` 加进程内 Map 缓存，版本戳用 `mtimeMs` + `size` 而不是 TTL（跨进程改动也认，5 秒之间能命中）；`writeAtomic` / `appendJsonl` 写完主动 `invalidateReadCache`；命中时返回顶层隔离副本（`recalllog.js` 的 `rows[i] = {...}` 会改行）；`JSONL_CACHE_MAX_BYTES = 32 MiB` 兜底。`archiveStats` 加 `statsCache`，键是 `stateRoot + "::" + fileName` 加各归档文件版本戳，未命中只做文本级统计、不 `JSON.parse`。全部热路径模块（`state.js` / `selfaudit.js` / `recalllog.js` / `catalog.js` / `gate.js` / `economics.js` / `report.js` / `driver.js` / `anchors.js`）只许走 `readJsonl`，不许自己开 `fs.readFileSync`。派生值仍然每次从同一份行集合现算 —— 只是这份行集合不再从磁盘读 5 遍，不违反 A-DSH98「一个系统对同一问题只一个答案」。

**守卫**（`test/read-amplification.test.mjs`，7 个用例）：连续两次 `buildState` 第二次磁盘读次数增量为 0；25 次读同一账本只有 1 次磁盘读；写后立刻读到新值；外部进程改文件 + 推进 mtime 后认出；缓存返回隔离副本；归档统计缓存命中与失效；源码守卫钉住「写路径必须 invalidate」「整文件读只许落在已知函数里」「热路径模块不许自己读盘」「`readJsonl` 命中分支不许被拆」「`archiveStats` 不许逐行 `JSON.parse`」。

**守卫有效性自检**：第 7 条最初写成「`lib/core` 下整文件读点 ≤6」，第一次跑就误报 7 > 6 —— 因为 `migrateLegacyFiles`（一次性旧文件名合并）、`readPackFile` / `importAnchorsFile`（离线导入）、`readShard`（Markdown 分片）本来就该整文件读。改成按**函数归属白名单** + 热路径模块黑名单后 7/7 通过。这条本身也是一次「守卫不能靠拍脑袋阈值」的实证：拍脑袋的阈值只会把守卫变成下一次重构的绊脚石。

**怎么测的**：`node --test test/read-amplification.test.mjs` 7/7 通过；改完后 `npm run verify` 49 步全绿。冷读仍会发生一次，热读命中时 `readCacheStats().reads` 不涨。

**失效模式与代价**：进程内多占 ≤32 MiB；进程重启后缓存自然为空（不会读到旧数据）；「同一秒内 `mtimeMs` 与 `size` 都不变的外部写入认不出来」这条在第 39 轮被真实文件实测打脸并修掉（见 §2.23）；嵌套对象改动仍会污染缓存（只保证顶层隔离副本）；`readWithArchive` 会合并上万行归档，热路径上不许用。`LAYOUT.traps` 这个从未存在的声明也在本轮删掉了 —— 留着会让 `readJsonlHealth` 每次对一个不存在的文件白跑一次 `statSync` 和打开失败，那正是另一种读放大。

### 2.23 第 39 轮：缓存会不会把「旧答案」当成新答案

**取证**（`work/tmp/audit-39.mjs` / `work/tmp/audit-39b.mjs`，都用真实文件，不靠推理）：第 38 轮留下三个没被证伪过的假设 —— `版本戳没变 ⇒ 内容没变`、`缓存满了大不了不收新的`、`写出口只有两个`。

- `audit-39b.mjs` 把 mtime 用 `fs.utimesSync` 固定到整数毫秒 `1796171995000`，再写一份**同样 8 字节**、`{"v":1}` → `{"v":2}` 的文件：`sameStamp_old:true`，但 `firstReadV=1` / `secondReadV=1` / `stale:true` / `stats.after={reads:1,hits:1}` —— 缓存命中，面板拿到旧值。加 `ctimeMs` 与 `ino` 后 `sameStamp_withCtimeIno:false`。备份还原、外部工具保留时间戳、文件系统时间精度截断都会造成这种写入。
- `audit-39.mjs` c1：四个 9 MiB 文件，前三个占满 32 MiB 后第四个永远进不来；`readsSecondPass=1` / `readsThirdPass=1`，每轮重读 9 MB —— 「超上限不收新的」等于后来者饥饿，小账本也会被挤在门外。
- `audit-39.mjs` b1：`migrateLegacyFiles` 直接 `renameSync` / `appendFileSync` / `rmSync` 账本，`callsInvalidate:false` / `delegatesToWriteAtomic:false`；它在 `lib/index.js:239` / `:306` 启动时跑，之后同进程内读到的是迁移前缓存。
- `audit-39.mjs` d：面板 5 秒轮询 + 后台 2 秒 `stateTicker` 交错读 A/B/A/B/A/B，`readsAdded=2` / `hitsAdded=4` —— **无关**，因为 `readJsonl` 全程同步 `readFileSync`，Node 单线程不存在两条路径同时 miss。把它记下来是为了别在下一轮把同步读改成异步 `readFile` 时悄悄引入真并发。

**五条真缺陷**：① `fileStamp` 的 `mtimeMs:size` 不是内容摘要；② `archive.js` 的 `stampOf` 同款漏洞，且注释明确写「不需要写路径主动来清」；③ 迁移写出口漏 `invalidateReadCache`；④ 缓存预算先来先占、无驱逐；⑤ `store.js` 原注释「Node 在 Windows 上的 `mtimeMs` 是 double，两次写入撞在同一刻几乎不可能」与 §2.22 的失效模式一起把「没复现」写成了「不会发生」。

**改法**（`lib/core/store.js` / `lib/core/archive.js`）：两个版本戳都改成 `mtimeMs:size:ctimeMs:ino`（同一路径改写 `ctimeMs` 必变，rename 换 `ino` 必变，`statSync` 仍是 O(1)，不额外读内容）；`readJsonl` 命中时把条目挪到 Map 末尾实现 LRU，满了用 `evictFor(bytes)` 按插入顺序淘汰；单文件超 `JSONL_CACHE_MAX_SINGLE_BYTES`（32 MiB 的 1/4 = 8 MiB）故意不进常驻缓存并记 `oversized`，避免 9 MiB 归档片把小账本饿死；`migrateLegacyFiles` 的 rename 分支与两份并存合并分支都补 `invalidateReadCache(prevPath)` / `(nextPath)`；`readCacheStats()` 多报一个 `oversized`。派生值仍每次从磁盘那份行集合现算 —— 缓存的是字节不是结论，不违反 A-DSH25 / A-DSH98。

**守卫**（`test/read-staleness.test.mjs`，8 个用例）：同 mtime + 同尺寸改写必须读到新值；`archiveStats` 同款加固；迁移两份并存合并后读到旧文件独有行、旧名不留幽灵缓存；rename 分支旧名失效、新名可读；5 × 7 MiB > 32 MiB 触发驱逐后小账本仍命中且 `evictions>=1`；9 MiB 文件记 `oversized` 且小账本仍命中；交错读 `readsAdded=2` / `hitsAdded=4` 且 `readJsonl` 不许出现异步 `readFile`；源码守卫按函数归属扫 `fs.writeFileSync` / `appendFileSync` / `renameSync`，写出口集合必须恰好是 `writeAtomic` / `appendJsonl` / `migrateLegacyFiles`，三者函数体内都必须有 `invalidateReadCache`，两个 `fileStamp` / `stampOf` 都必须含 `ctimeMs` 与 `ino`。

**守卫有效性自检**：第 2 条最初写成 `assert.equal(after.mtimeMs, first ? fs.statSync(archive).mtimeMs : -1)` —— 这是一条**恒真断言**（拿同一个文件刚读出的 mtime 跟自己比），守卫自己都不会红。改成先存 `const before = fs.statSync(archive)`，再断言 `after.mtimeMs === before.mtimeMs` / `after.size === before.size` / `after.ctimeMs !== before.ctimeMs || after.ino !== before.ino` 后 8/8 通过。第 38 轮的教训是「别用拍脑袋阈值」，这一轮的教训是「恒真断言也是假守卫」：两次都是守卫在改坏代码后不会红，比没有守卫更危险。

**怎么测的**：`node --test test/read-staleness.test.mjs` 8/8（`NEW2_EXIT=0`，24.0675 / 31.7054 / 19.2731 / 19.3442 / 456.664 / 175.3083 / 11.2698 / 3.4663 ms）；旧守卫 `node --test test/read-amplification.test.mjs` 仍 7/7（`EXISTING_EXIT=0`）；`node bin/api-report.mjs --check` 仍是 144 个导出（本轮没有新增 export）；`npm run verify` 50 步全绿。

**失效模式与代价**（不假装修完）：同一路径上若 `ctimeMs` 也被外部工具伪造且 `ino` 复用，版本戳仍可能撞 —— 那时该用内容哈希或写序号，而不是继续加字段；`oversized` 文件每次都读盘（9 MiB 归档片是有意的取舍）；工作集真超 32 MiB 时 LRU 抖动会让一次 `buildState` 内重复读盘，该调大预算或把归档拆片；`readJsonl` 保持同步读，不许为了「并发更快」改成异步（守卫第 7 条钉住）；跨进程看到的仍是磁盘，CLI 不会被本进程缓存骗到。

### 2.24 第 40 轮：写侧会不会把一份账本短暂写成「空」

**取证**（`work/tmp/audit-40.mjs`，真实多进程，不靠推理）：第 38/39 轮把读侧治完了，写侧还留着四个没证伪过的假设 —— `rename 失败先删目标没事`、`ENOENT 就是文件不存在`、`读-改-写只把写包进锁就够`、`进程退出时统计已经落盘了`。

- 8 个 writer × 100 行并发 `appendJsonl`：`cleanLost=0` / `cleanBadLines=0`；半行种子 `halfGoodLines=800` / `halfBadLines=1`（只剩预置那一条）⇒ **无关**，O_APPEND 单行原子追加复现（A-DSH74），保持不加锁（试过：加锁让 verify 2.0s → 20.5s）。
- monkeypatch `fs.renameSync` 首轮抛 EPERM，在 `fs.rmSync(file)` 之后立刻 `readJsonl`：预热 `warmRows=3`，窗口里 `windowRows=0` / `collapsedToEmpty=true` ⇒ **真缺陷**。旧 `writeAtomic` 为绕开 Windows rename 偶发 EPERM，先删目标再 rename，读侧把 ENOENT 吞成空账本（A-172）。
- `markRecallUsed` 双进程各回填一条不同命中：`expectedUsed=2` / `actualUsed=1`；静态表 `economics_rewriteJsonl=1` / `recalllog_writeAtomic=1` / 两者 `mutateJsonl=0` ⇒ **真缺陷**。读-改-写三段式没整段进锁，后写方用旧快照整份覆盖先写方，还抹掉 `badLines`。
- `observeToolCall` 3 次后 `process.exit(0)`：磁盘 `noFlush_onDisk=0`，显式 flush 是 `withFlush_onDisk=3`，`lostWithoutHook=3` ⇒ **真缺陷**。5 分钟 `runMaintenance` 与 20 次/5 秒节流都等不到正常退出。
- `migrateLegacyFiles` 在 `lib/index.js:239` / `:306` 启动/配置各跑一次，无 `withLockRetry` ⇒ **真缺陷**。迁移与别的写账本路径之间没有互斥。

**五条真缺陷**：① `writeAtomic` 删目标制造 ENOENT 空窗；② `readJsonl` 把「刚才还在、读时消失」静默降级成空；③ `markCovered` / `markRecallUsed` 锁外读改写；④ `migrateLegacyFiles` 无锁；⑤ `catalog.js` 无 `process` 退出钩子。

**改法**（`lib/core/store.js` / `economics.js` / `recalllog.js` / `catalog.js`）：`writeAtomic` 用 `WRITE_RENAME_RETRIES` 重试 `renameSync`，绝不 `rmSync(file)`，仍失败保留旧文件并抛错；`readJsonl` 记 `wasPresent = stamp !== null || jsonlCache.has(file)`，ENOENT 重试 `READ_ENOENT_RETRIES` 次，曾存在仍消失就抛「账本读取时消失，拒绝当作空账本」（面板 `computeState` 有 try/catch，会显示在顶部红条）；两个读改写模块整段改用 `mutateJsonl`（`withLockRetry` + 保留 `badLines`，无改动返回 `null` 不写盘）；`migrateLegacyFiles` 整段进 `withLockRetry(path.join(stateRoot, ".lock"))` 并在锁内重查旧文件；`catalog.js` 注册 `process.once("exit", flushAllCatalogs)` 遍历 `pending.keys()` 强制 `flushCatalog`，目录已删就 forget 不 recreate。派生值仍每次现算，缓存的还是字节不是结论（A-DSH25 / A-DSH98）。

**守卫**（`test/write-concurrency.test.mjs`，8 个用例）：并发 append 不撕裂半行、不丢行；从未存在的账本可以是空 / 曾经存在的账本被删后必须抛错；`writeAtomic` 覆盖已存在文件时不删目标；`markCovered` 双进程认领不同 `callId` 不许后写覆盖先写；`markRecallUsed` 双进程回填不同命中且坏行不丢；`process.exit(0)` 不丢 catalog 节流统计；`migrateLegacyFiles` 进锁后不残留 `.lock` 且两份并存仍合并去重；源码守卫钉「写侧去空窗 / 读侧认存在 / 读改写进锁 / 退出钩子 / 迁移进锁」。

**守卫有效性自检**：第 8 条第一次跑 7/8，原文 `AssertionError [ERR_ASSERTION]: writeAtomic 又在删目标，ENOENT 空窗会回来` —— `fnBody` 用固定 2600 字符跨度，把 `writeAtomic` **注释里引用旧写法** `` `fs.rmSync(file)` + `fs.renameSync(tmp,file)` `` 也收了进来。这与第 38 轮远端复核把注释里的 `` `traps: "traps.jsonl"` 已删除 `` 当成代码、第 39 轮 annotated tag 拿 tag 对象 sha 比 commit sha 是同一种病：**在字符串层面判结构**。修法是把 `fnBody` 改成精确切到顶格 `"\n}\n"`、再用 `stripLineComments()` 剥掉整行 `//` 注释后复跑 8/8。三轮连起来的教训：钉结构、剥注释、先解引用，不要钉某个字符串有没有出现过。

**怎么测的**：`node --test test/write-concurrency.test.mjs` 8/8（`work/round40-new-guard2.log`，`NEW_GUARD_EXIT=0`，9.108 s）；42 条关键回归（迁移 / 覆盖 / 召回 / 读放大 / 陈旧读 / 工具账本 / 状态快照）42/42（`work/round40-regression.log`，`REGRESSION_EXIT=0`）；`node bin/api-report.mjs --check` 144 个导出；收尾时由 51 步 `npm run verify` 全链复验。

**失效模式与代价**（不假装修完）：`process.once("exit")` 覆盖正常退出与 `process.exit`，SIGKILL / 宿主硬崩溃仍丢最近 ≤20 次观测统计（统计不是账本真相）；读侧重试 3 次 × 5 ms 只兜住短窗口，窗口更长时宁可抛错也不拿空账本假装成功；`withLockRetry` 是同机文件锁，跨机器共享目录不在契约内；`appendJsonl` 仍不加锁，换文件系统或网络盘时守卫第 1 条会先红。

### 2.25 错误传播与面板新鲜度（第 41 轮）

这一轮盯的是「第 40 轮让 `readJsonl` 开始抛错之后，上层有没有把真失败降级成漂亮数字」。审计脚本 `work/tmp/audit-41.mjs` 的原始输出证明：读失败曾被局部 catch 吞成局部缺失，错误 body 被 3 秒 TTL 缓存，成功快照遮住后续失败，HTTP 500 后 HTML 面板仍保留旧数字，缓存优化指标没有露出。

设计取舍：不推翻 A-DSH82 —— 服务端 200 带 `error` 时仍显示当前残缺 body 能读到的部分；补上边界是「能读到的部分不是上一次成功数据」。`stateFingerprint` 只做廉价 stat/readdir，不解析账本、不写盘；它是 TTL 复用的安全阀，不是第二份真相。`cacheHealth` 由 `buildState` 统一发出，React、HTML 面板、CLI 只是排版不同，不另算数字（A-DSH25 / A-DSH98）。覆盖守卫 `test/error-freshness.test.mjs` 接入 verify 链，防止任何一处回退到「— 看起来很干净」。

### 2.26 只读入口与运行态版本同步（第 42 轮）

`work/tmp/audit-42.mjs` 在 live reload 后实测：`/state` 强制过期重算会把 `.state/kb/PINNED.md` 的 mtime 从 `1796228019243.929` 改到 `1796228022298.8975`，直接 buildState 也把 16 B 的 seed 文件改写成 91 B 的约束清单；根因是 `buildState` 仍调用默认 `renderPinned(stateRoot)`，而 `persist` 默认 true。这个副作用让每 5 秒轮询都写状态目录，违反 A-DSH99 和 `state.js` 自己的纯读注释。

改法：`buildState` 改 `renderPinned(stateRoot, { persist: false })`；pre-step、`pinned` 命令等显式刷新路径仍保留写盘；`report.js` 的旧注释同步改掉。守卫 `test/runtime-readonly.test.mjs` 直接比状态目录树快照（含内容、mtime、ctime、ino），连跑三次 `buildState` 不许变一个字节。

同轮还发现 junction 真宿主 `/panel` 显示 `v0.3.45`，而发布副本已是 `0.3.53`：profile 的 `node_modules/dsh-autonomy` 指向 `work/dsh-autonomy`，`readVersion()` 读的是源包 `package.json`。改法是发布脚本 bump 后调用 `syncSourcePackageVersion(version)` 同步源包版本，并用发布脚本守卫钉住函数/调用/日志；`runtime-readonly.test.mjs` 在找得到发布副本时比对两边版本一致。

失效模式：`persist:false` 只管状态快照；显式 `pinned` / pre-step 仍会写 `PINNED.md`，这是压缩器缓存的合法刷新点。源包版本同步只在项目内可解析到 `work/dsh-autonomy/package.json` 时生效；独立 zip 里没有 junction 源包，版本由包内 `package.json` 自己决定。
---

### 2.27 发布失败的原子性与源包版本可见性（第 43 轮）

第 43 轮第一条线实测：`release.mjs` 的 `syncSourcePackageVersion(version)` 原本在第 159 行紧跟 bump 执行，
而 `deferred` 到第 246 行才声明、`stage` 到第 400 行才算出来。`work/tmp/audit-43.mjs` 在隔离临时仓库里跑
`--bump patch --no-push`：`stage=released-partial`、远端 0 个 ref、无 Release、无资产，
但源包已经写成 `0.3.55` ——  junction 真宿主会显示一个根本没上线的版本号（A-151 同族）。

修法：把源包同步移到 `stage` 判定之后，并加 `if (stage === "released")` 守卫。
重跑同一版本补齐缺失步骤后 `stage` 变 `released`，此时自然补写 —— 脚本幂等语义不变。
守卫：`test/release-script.test.mjs` 钉住 `deferred → stage → sync` 的次序且 bump 处不得再出现同步调用；
`test/release-atomicity.test.mjs` 行为级跑隔离 `--no-push`，断言 partial 时源包版本不变、副本版本已 bump。

### 2.28 发布凭据从明文迁到 DPAPI 密文（第 45 轮）

第 33 轮解决的是「日志里不出现 token」，没解决「token 本身以明文躺在磁盘上」。第 45 轮取证：`work/tools/.secrets/token.json` 143 B、权限 666、内容就是那串 `gho_`，任何能读该目录的进程都能直接复用。

设计取舍三条：

1. **加密边界放在「当前 Windows 用户」而不是「本仓库」** —— 用 `ProtectedData::Protect(..., CurrentUser)`（DPAPI）。理由：仓库可能被整目录复制走，用户绑定的密文到了别的机器/别的用户会话就解不开，这条边界的强度与「谁能登录这台机器」一致，正是我们要的。代价是不可跨机器迁移，所以 `token.enc` 进 `.gitignore`，干净 clone 里没有它，`test/token-store.test.mjs` 的行为用例在无密文时 `skip` 而不是失败。
2. **明文只经 stdin 进 PowerShell，不进 argv、不进临时明文文件** —— 第一版把路径当额外参数传给 `powershell.exe -Command`，被拼到脚本末尾当代码解析，报 `表达式或语句中包含意外的标记`（E5）。改成 `psQuote()` 把路径写成单引号字面量嵌进脚本，token 从 `[Console]::In.ReadToEnd()` 读。
3. **换 token 要有一步到位的手段，且失败不能破坏现有凭据** —— `rotate-token.mjs` 写 `token.enc.tmp` → 解密回来比对 SHA256 前 16 位指纹 → `renameSync` 原子替换。任一步失败只删临时文件，旧 `token.enc` 原样可用。换之前先打 GitHub `/user` 验活：换进去一个死 token 比不换更糟。

`release.mjs` 凭据顺序改为 `GH_TOKEN` → `token.enc`(DPAPI) → 明文 `token.json`（过渡 fallback）→ GCM。守卫：`test/token-store.test.mjs` 5 条（密文读取早于明文 fallback 的源码次序、`ProtectedData`+`CurrentUser`+白名单、不打印、轮换脚本先验活且明文走 stdin）。发布前 verify 里跑的就是这 5 条，所以「密文路径坏了」会在推送之前拦下来。

### 2.29 第 46 轮：声明与行为脱钩、写盘不落盘、以及「守卫自己也会撒谎」

这一轮的起点不是缺陷报告，是外部调研（四路并行：自我治理/记忆、单机日志存储、agent 评测、DSH/Cordis 生态）。
三份落盘在 `work/refs/`（`research-governance-external-2026-12-03.md`、`storage-crash-consistency-research.md`、
`AGENT-EVAL-RESEARCH-2026-12-03.md`），每份都带「不该采纳什么」。七个问题里，**两个是自己代码的硬缺陷**，
五个是「外部都在做而我们没做」。

**① 声明与行为脱钩（P1，模型直接撞上）。** `tools.js` 的 schema 声明 `autonomy_anchor` 有 6 个 action，
执行期白名单只有 4 个：`rejectUnknownAction(action, ["write", "merge", "list", "render"])`。
于是 `refs` 与 `supersede` 分支**永远不可达**，模型按 schema 调用会得到「未知 action」。修法不是补一行字符串，是把
白名单提成模块级常量 `ACTION_WHITELISTS`（`Object.freeze`），schema 的 `enum` 与执行期白名单**从同一常量派生** ——
两处漂移在结构上不再可能。守卫 `test/action-parity.test.mjs` 7 条，其中一条钉「每个声明的 action 在实现里都有可达分支」，
判据是「无显式分支的 fallthrough 恰好 1 个」（`autonomy_context` 的 `judge` 是默认值，不是漏写）。

**② 写盘不落盘。** `writeAtomic` 是 `writeFileSync → rename`，全仓 **0 处 fsync**：断电或被杀毒软件截断时，
名字是新的、内容是空或半截。改为 `open/write/fsync/close` + rename 后 `statSync().size !== expectedBytes` 就抛
`原子写校验失败：期望 N 字节，落盘 M 字节`。**不 fsync 目录**：Windows 上 `fs.fsyncSync(dir)` 必 `EPERM`
（Go #1907 / syncthing PR #7920 / WASI #756 佐证），代价写进注释而不是假装做到了。实测 100 次原子写 813 ms（约 8 ms/次）。

**③ 缓存键单凭 mtime。** `catalog` 用 `mtimeMs <= meta.mtimeMs`：同毫秒改写永不失效。改用 `fileStamp()` 的
`mtime:size:ctime:ino` 四元组，并删掉 `mtimeOf()`（「全仓只有 fileStamp 一个版本戳判据」）。
注意这条只是**性能代理**：本机 3000 次同 size 覆写实测出现 4 次四项全同（0.13%），所以它不承担正确性，
正确性靠「写后校验 + 单一写入口」。

**④ 泄漏的计时器（P1）。** `startStateTicker()` 里的 `setTimeout` 及其自续全文件零 `clearTimeout` —— 插件重载后
旧闭包带旧 `stateRoot` 每 2 秒继续聚合写盘。包进 `wctx.effect` 并在 boot/tick 首行查 `stateTickerDisposed`。
这是 Cordis「注册即清理」契约的违反，属于同名事故的第三次（前两次是 `ctx.effect` 少返回 dispose）。

**而且是修了两次才修对。** 第一版只加了 `wctx.effect` 清理与 `stateTickerDisposed` 变量，却没让
`startStateTicker()` 判它 —— 清理把 `stateTicker` 置 null，下一次 `readState()` 又把 ticker 启回来，
清理等于没做。v0.3.59 补齐这一处，并加 `test/ticker-lifecycle.test.mjs`：真跑 `apply()`、
把每个 `dispose` 收下来（既有 HTTP 测试的 `ctx.effect(fn)` 执行了 fn 却把返回值直接丢掉，所以那类缺陷
在它们那里永远是绿的）、打桩 `globalThis.setTimeout` 数 ≥1 秒的延迟器，断言「清理之后再请求，延迟器计数不许增长」。
这条同时进了变异套件（`ticker-resurrect`）。**这个缺陷是远端独立复核发现的，不是自检发现的** —— 这本身就是
「本地 verify 全绿」的盲区说明：守卫绿不等于行为对。

**⑤ 否定性断言的样本门槛没有约束力。** 原来「某能力不存在」只要 **3 个样本**就通过，`resolveHypothesis` 的
`confirmed` 甚至**连样本数都不要求**。按 Rule of three，n 次零失败时 95% 上界 = 3/n —— n=3 时上界 1.0，
即空检验。改为 `negativeClaimBound()` 给出 `{n, upperBound, strong}`，`confirmed` 要求 n ≥ 6（上界 ≤0.5）。
存量实测：331 条锚点里 42 条有效否定性断言，样本数分布 `{0:39, 3:3}` ⇒ **100% 低于 6**。这就是「现在就是错」的证据。
门槛位置也有讲究：先查「假设不存在 / 已关闭 / 只能从 abandoned 改出」再查样本 —— 后者是证据强度，前者是对象状态。

**⑥ merge 是「追加」不是「合并」。** `fact: addedFact ? \`${row.fact}\n+ ${addedFact}\` : row.fact` 无条件追加，
所以「审计反复报 8 对冲突却修不掉」：源锚点不删、目标越写越长。改为「已是子串或相似度 ≥0.85 就不追加」，
history 记 `dedupedFact`。同时补上 `associationsFor()` 里漏掉的 `validUntil` 过滤（另三处消费方早就过滤了）。

**⑦ 工具耗时无人记录。** Langfuse / OTel GenAI / OpenInference / Helicone 四家的 span 都带 duration，本插件
`tools.json` 只有次数与成败。没有新挂 `tools/execute`（那是 around-dispatch waterfall，签名写错会让 11 个工具一起挂），
改用已挂着的 `tools/pre-execute` 记起点、`tools/result` 结算，新增 `lastMs/maxMs/durations`（20 条有界）与「中位耗时」列。
中位数而非均值：一次 30 秒卡顿会把均值拉到没有参考价值。

**然后是这一轮最值钱的发现：变异测试自己撒谎。**
新写的 `test/guard-vacuity.test.mjs`（10 个变异体、复制整包、注入后跑对应守卫、必须变红）首跑报 **MKR 0/10**。
用单点探针追，发现是**假绿**，而且有两层：

1. 第一层是守卫空洞：`no-fsync` 那条变异后守卫仍 6/6 通过，因为守卫数的是 `writeStats.fsyncCalls += 1`，
   而它在 `fs.fsyncSync(fd)` 之后同一 try 块里 —— **计数是自报的**。修法是用 `fs.fsyncSync` 的 spy 拿证据。
2. 第二层更糟：套件自身的通道在撒谎。在 `node --test` 里再 spawn `node --test`，子进程退出码恒为 0
   （连故意 `throw` 的探针都返 0）。根因是继承了 `NODE_CHANNEL_FD` / `NODE_CHANNEL_SERIALIZATION_MODE` /
   `NODE_UNIQUE_ID`，子进程把自己当成父进程的 IPC 子进程。四组环境变体实测 `raw→GREEN(bad)` /
   `noTestCtx→GREEN(bad)` / `stripped→RED 1` / `minimal→RED 1`。

修完之后真实基线是 6/10，剩下 4 条各有成因（自报计数、没有能造出「写一半」的用例、缓存用例只改内存不清磁盘、
变异体与守卫不匹配），逐条补到 **10/10（空洞率 0）**；第 47 轮又追加 `snapshot-window-off`
（把 `readJsonl` 的窗口命中分支改成 `if (false && …)`，配 `test/snapshot-read.test.mjs`），
当前 **12/12（空洞率 0）**。套件里现在有一条比 MKR 更重要的自检：
**复制包后写一个必然抛错的探针测试，跑它必须变红** —— 通道坏了会给出「10/10 全绿」，看起来像守卫很好。

一句话总结这一轮：**「测试通过」不是证据，「把代码改坏它还能红」才是；而测量这件事的工具本身也要先被测量。**

### 2.30 第 47 轮：同一份快照里不许出现两个时刻的数字

先说结论：`buildState()` 一次会读同一份账本 3–5 遍（`triage` 读 evidenceLedger、`selfAudit` 读 recallHits、
各模块各读 gates），而版本戳缓存只在「文件一个字节都没变」时才命中。于是只要文件在这几次读**之间**被写一下，
同一份快照里就会同时出现两个时刻的数字 —— 面板显示「闸门 40 次」，自检小节显示「41 次」，两个数各自都对，
合起来就是错的。这直接违反 A-DSH98（一个系统对同一个问题只能有一个答案），而且**不报错、不告警**。

修法是加一个「只读窗口」而不是加锁：`store.js` 导出 `withReadSnapshot(fn)`，窗口里每个账本只读一次；
`buildState()` 改成 `return withReadSnapshot(() => collectState(stateRoot, config))`。为什么不是加锁：

- 加锁解决的是「两个写入者互相覆盖」，实测在写侧是昂贵的（第 40 轮：2.0s → 20.5s）；
- 这里要解决的是「一个读者在一次推理里看到两个时刻」，加锁既解决不了（读者不加锁也能读到不同时刻），
  也会把只读面板拖成写者；
- 窗口缓存按「一次调用」命中，与 mtime 无关，所以窗口内的答案是同一份**字节**，不是同一份「大概没变」。

五个边界都钉了守卫（`test/snapshot-read.test.mjs`，6 条）：窗口内改写文件答案不变、窗口外能读到新值、
嵌套窗口复用外层（内层不许提前关掉外层的窗口）、返回的行是隔离副本（调用方改行不污染缓存）、
「刚才还不存在」这个空账本答案在窗口内也要保持一致 —— 最后这条最容易被写漏：空账本如果不登记，
窗口内文件刚好被建成时，同一个推理就会从「0 条」跳到「1 条」。

同轮还修了一处**静默降级**：`work/tools/.secrets/` 整个目录在某次中断后消失，而 `release.mjs` 照样发布成功
（凭据落到了 git 凭据助手 `!gh auth git-credential`）。能发版，但没有任何一行输出提到「密文不在了」——
这比失败更危险，因为它让人继续相信凭据链完好。现在 `resolveToken()` 在密文文件不存在时会打印一行注意，
并把「GCM 在本机已失效」这条已经过期的注释改成事实（本机凭据来自 gh CLI keyring，但不能只靠它）。

同轮最后补上一处**同源漏洞**：`consistency()`（工具面板里「可能冲突的锚点 N 对」就是它算的）第 716 行原本是
`const anchors = loadAnchors(stateRoot);`，**没有** `validUntil` 过滤 —— 这是「失效锚点没被排除」这类漏过滤的第 5 处
（前四处：`factConflicts`、写入前联想、`report.js` 的 `live`、`associationsFor`）。后果很具体：A-030 已经 supersede 掉，
面板却继续把它跟 A-032 并列为「冲突」，让人以为存在一个不存在的分歧 —— 而「8 对冲突」这个数字我曾据此判读了好几轮。
修完后 `node bin/autonomy.mjs status --json` 的 `conflicts` 从 8 对变 **0 对**；守卫加在 `test/contradictions.test.mjs`
（写两条 → 撤掉一条 → 断言候选从 ≥1 变 0），并同时钉住源码那一行：行为与源码两重，(避免下一次「优化」把它拿掉)。

### 覆盖守卫（verify-coverage，2026-11-30）

事故：`install.test.mjs`（10 条）、`legacy-migration.test.mjs`（5 条）、`triage.test.mjs`（14 条）三个文件写好了、
单独跑也全过，却始终不在 `package.json` 的 verify 链里 —— verify 一直报「42/42 全绿」，而这 **29 条断言从来没被跑过一次**。
「测试写了」和「测试在跑」是两件事，靠人记名单迟早会漏，所以把这件事本身做成断言（`test/verify-coverage.test.mjs`，3 条）：
每个 `*.test.mjs` 都必须在链里、非 `.test.mjs` 的场景脚本也必须挂上、链里不许有重复步骤。
它把自己排除在期望之外（否则第一次加进来之前永远红），加进来之后自洽。第 5 条盯模块数标题：`## 2.` 的标题长期写「八个模块」而实际是十几节（2.1–2.10 + 交接报告 + 可移植包 + 覆盖守卫 + 后续几轮审查各自新增的一节），数字型标题必然过期，所以直接禁止这一类写法。第 4 条盯的是另一半：README 的命令表必须覆盖 CLI 的每个 `case`（当时 CLI 19 个命令、README 只写了 12 个，新功能上线后文档悄悄落后 —— 同一次审查里又抓到 7 个没写的命令：triage / audit / review / report / pack / uptime / anchors 子命令）。

外部先例：Go 的 `go test ./...` 按目录发现测试、pytest 的 `testpaths` 配置、CI 里的 "no tests collected" 视为失败 ——
共同点都是**让"没跑到"变成红灯**，而不是靠人维护一份名单。

## 7. 已知缺口（下一步）

1. **接线到压缩器**：没有实现 `compaction` 插件，因此拿不到"哪几段即将被删"这个信号。已用等价补偿顶上：每轮开头从磁盘重注入不可压清单（`form:"pinned"`），模型丢掉的约束会重新出现。差在**主动权** —— 补偿是"删了再补"，接管是"不许删"；前者多花 token，后者不会。**2026-11-30 评估**：至今没有在可读范围里找到宿主上下文压缩的插件扩展点 —— 已查 `~/.dsh/profiles/desktop/node_modules` 下全部已装插件（`dsh-mnemon` 与 `dsh-ops` 里的 compaction 都是它们各自的快照/文件压缩，不是宿主上下文压缩的钩子）、`@deepseek-ai/*` 周边包；宿主核心打包在 `app.asar` 内，本机读不到（`Test-Path` 对安装目录返回 False，而 `ls` 里有一行同名目录 —— 以进得去为准）。所以这条不是「不做」，是**入口未确认**：等的不是时间，是能读到宿主源码或官方扩展点文档。
2. ~~**时间语义**~~（2026-11-29 已补，2026-11-30 补齐锚点侧）：假设记录带 `validFrom`/`validUntil`（`isValidAt` 左闭右开），关闭时钉住右端而不删记录。锚点侧同样补齐 —— 新建即带 `validFrom`、`supersedeAnchor` 钉住 `validUntil` 并把「为什么撤」写进记录（**不再靠删行**）、`anchorFactAt(row, t)` 用 `history` 回放出「2026-11-27 这条锚点的 fact 是什么」、`recall` 默认跳过已失效的锚点（要查历史用 `includeSuperseded`）。~~**锚点被谁引用过**~~（2026-11-30 已补）：`linkedFrom(stateRoot, id)` 做入边查询，`supersedeAnchor` 的返回值带上 `dependents`/`dependentsCount`，CLI 有 `anchors refs <id>`、工具是 `autonomy_anchor` 的 `action:"refs"`。**查出来的 dependents 不落盘** —— 它是那一刻的查询结果，写进记录会让「后来又被谁引用」永久失真；也**不建持久索引**，几百条锚点一次扫比维护索引与失效更省事。仍未做的是**跨分片的引用图可视化**（现在只能按 id 一条条问）。
3. ~~**冲突自动检测**~~（2026-11-30 已补机械层）：真正的问题比这行写的更严重 —— `associationScore` 把 fact 相似度当**正向**加权（越像分越高），于是「同一条概念的两种相反说法」分数低、结构性地进不了 conflicts，判据漏掉的正是最该抓的那类。现在 `factConflicts()` 反向做：同标题且 fact 相似 < 0.85 → high；共享 ≥2 触发词且相似 < 0.3 → medium；只算未失效的锚点，`factSimilarity()` 用中文二元组 Jaccard（不引分词库）。写入时叠进 `conflicts` 字段，CLI `anchors contradictions` 列全库（真实库一次报出 4 对待看）。**判据只收窄候选、不做判决** —— 冲突要不要撤掉哪一条，仍然是人（或模型）给理由。
4. ~~**触发词质量**~~（2026-11-30 已补）：`autonomy_recall` 每次调用追加一行到 `recall-hits.jsonl`（`{ts, ids, query}`），自检第 8 项 `anchor-cold` 据此点名「30 天内一次都没被召回的老锚点」（7 天宽限期给新锚点）。severity 最高只到 `warn`：冷不代表错，可能是它守的那条线一直没人碰 —— 不该因为"没被想起"就逼人删掉安全边界。另一半是同一天补的自检第 10 项 `recall-noise`，抓「想起来了但没人用」：命中 ≥3 次却零入边引用的锚点，说明触发词太宽、召回的是噪声（同样最高只报 `warn`，只用来提醒的安全边界本来就不该被引用）。
   **第十一轮审查补的第三个事实（2026-11-30）**：上面那条判据只用「入边」当"有没有被用上"的近似，会两头错 —— 一条锚点被召回后当场解决了问题、只是没人写 links 指向它，就被误报成噪声；反过来，一条锚点只被别的锚点引用、从没被召回过，就永远进不了这份名单。修法是给 `recall-hits` 补一次回填（`lib/core/recalllog.js`）：写锚点/合并锚点时，新锚点的 `links` 指向谁，就把最近 400 条窗口里提到那些 id 的记录标上 `usedAt / usedBy / usedIds`。于是第 10 项现在有三条客观事实（命中次数、被引用次数、入边条数），任一为假都不再算噪声。只回填一次、只回填最近窗口：更早的命中已经不可考，事后补一笔等于伪造引用时间。
5. ~~**`renderPinned` 还按全局读**~~ **（已修，2026-11-30）**：`renderPinned(stateRoot, { sessionId })` 现在按会话过滤（没有 `sessionId` 的老记录仍保留 —— 字段缺失不等于不属于我），`test/pinned.test.mjs` 6 条钉住。原来的现象与修法见本行历史：`hypotheses.jsonl` 里 `coveredBy === null` 的条目跨会话共享，B 会话会看到 A 会话的失败噪声。
6. ~~**`tools/pre-execute` 拿不到「这一步在做什么」**~~（2026-11-30 部分补上）：契约没变，仍拿不到意图。但把「名字不在硬名单里就按推进型」这个具体病灶修了 —— 真机工具名带 `ops_` 前缀，而 `OBSERVATIONAL` / `EXEMPT_READONLY` 是硬名单，于是 `ops_grep` / `ops_glob` / `ops_inspect_local_file` 这些纯只读工具在有未决假设时被判成推进型（`isExempt` 与 `isObservational` 现在都先过 `canonicalToolName` 再查；`ops_bash` 归一化成 `bash` 后仍算推进型 —— 前缀不放宽只读与推进的边界）。自适应降噪：同一形状（同工具 + 同 `commandDigest`）已被拦过 `noiseAfter`（默认 2）次仍无新证据时，返回 `kind:"level"` 而不是 `cancel` —— 放行一次，但 reason 里写明「拦过 N 次」，审计里看得见（降噪不是静默消失）。不可逆判定在降噪之前，安全边界不放宽。仍未做：名单外工具按"这一步在做什么"动态判型。
7. **真宿主长跑**（2026-11-30 部分补上：读数已可查，长跑本身仍需时间）：`lib/core/uptime.js` 把这件事变成三条可现算的读数 —— 事件时间跨度、事件/闸门条数、注册快照（`registration.json` 的写入时间与工具清单）。`node bin/autonomy.mjs uptime`、`autonomy_report` 第 7 节都直接读它；verdict 四档 `empty / short / unverified / ok`，`unverified` 的判据是「缺工具或快照超过 1 天」——这一档最有用：真实库跑出来是「11-29 10:08 写了 8 个工具，缺 triage/audit/report」，即真机当前跑的很可能还是旧 bundle。**统计不了的不填**：事件里没有 `sessionId`，所以「跨几个会话」这一项写成不填，不拿别的数冒充。历史记录：目前只验证了"加载成功 + 出事 + 修复后 223 条回归"与"修复版装回后 F3/F4/F9 在真宿主生效"。F10（工具注册）的判据现在由 `uptime` 直接算：`registration.json` 的 `ok` 是否覆盖期望的 **11** 个工具名 —— 11-29 那份快照只写了 8 个（缺 triage/audit/report）⇒ 真机很可能仍是旧 bundle。跨度已可测（真实库 30.1 小时），但「跨几个会话」仍缺 `sessionId`：事件里没这个字段，不拿别的数冒充。
8. ~~**命名混淆未改**~~（2026-11-30 已改）：`hypotheses.jsonl` 更名 `evidence-ledger.jsonl` —— 它存的是每条不可压条目的判定账本（outcome / 信号 / 被谁覆盖），不是「未关闭的假设队列」（那个是 `pending.jsonl`）。旧名字把两件事混成一个词，我自己就曾拿它当假设队列读、统计全部算错（A-DSH60）。迁移由 `migrateLegacyFiles()` 在宿主启动与 CLI 入口各跑一次：新文件不存在就 rename；两份并存（换 bundle 前的窗口期，旧代码还在写旧名）就按整行去重合并后删旧文件 —— 跳过会留下两份各长的账本，比不改更糟。
9. ~~**`abandoned` 不等于解决**~~（2026-11-30 已补复核通道）：`abandoned` 在语义上是诚实的（当时确实没有结论），问题在于它是个**只能进不能出的状态**。现在有三条通道：自检第 9 项 `abandoned-suspicious`（放弃时刻之后同工具成功 ≥3 次 → 可疑）、CLI `review`、以及 `reopenHypothesis()` 改判（只允许 `abandoned → refuted/confirmed`；旧 `resolution` 进 `history` 不删；`validFrom`/`validUntil` 保持原值不动 —— 改判改的是「现在怎么看」，不是改历史）。真实库实测：36 条 abandoned 里 **22 条「后来其实能用」**，原始错误多是 `Error: tool call aborted before dispatch`，之后同工具成功 786 次（ops_bash）/ 642 次（pwsh）—— 正是「把这一次失败写成这条路不通」。已全部改判 `refuted`，现在 `review` 报 0 条可疑。**仍未做**：`confirmed` 方向没有自动通道 —— 机器不能替人断言「这个能力真的不存在」。

### 2.31 第 50 轮：结论保真度 3.6% 是采集缺陷放大了真缺陷

先说结论：**3.6% 的分母 4000 行里，2459 行按插件自己的 `COMPRESSION_POLICY` 第 1 条
（「命令与输出都在上下文里、重跑即得、确定性的结果」）本来就该压**；真正「删了重建不了」的约 1380 行。
旧判据 `pins.length > 0 → carries-numbers-or-constraints` 把 `[exit code: 0]` 这种也算成欠账，
等于用一把作废的尺子给自己打 3.6 分。

诊断怎么做的（`work/tmp/diag-fidelity-50*.mjs` 六个脚本，原始输出全留）：

- 4000 行**每一行都有 callId**，硬凭据通道齐全 —— 所以低分不是「没凭据」，是判据把不该留的留下了。
- 只有 35.1% 的行带判别性 pin；带 pin 的行里 top20 词频是 `10000ms(65)`、`EXIT(52)`、`EOF(34)`、
  `count=6(31)`、`ELF(30)` —— 全是超时配置、缩写、计数，没有一条是推理量值。
- 按错误码聚类：866 条失败分成 16 类（`ssrf-blocked 93` / `exit-nonzero 74` / `syntax-error 68` /
  `ls-cannot-access 61` / `edit-not-found 40` / `tool-timeout 35` / `git-error 29` / `fetch-failed 26`…），
  补齐后 502 条可归类。于是「按类别覆盖」可行，而逐条文本重建不可行：718 个文本签名，
  前 20 类只覆盖 28.6%，要覆盖 80% 需要 437 类。
- 拒绝了一条最省事的路：自动拿 pin 和锚点正文做交集匹配。实测命中的样本是 `A-155` 的 `20ms`、
  `A-077` 的 `10000ms`、`A-124` 的 `size:1` —— 全是配置值文本巧合，正是 2026-11-30 那批
  「通用词抬高覆盖」的翻版。覆盖必须由锚点**显式声明**，不能由文本猜。

修的过程中被抓出四个真缺陷，全部由已有守卫或场景抓到，不是我自检出来的：

1. **纯大写缩写算判别量值**：`EXIT` / `EOF` / `ELF` 被提成 pin，还按 pin 认领覆盖。修：`^[A-Z]{2,6}$ → false`。
2. **耗时豁免压掉了推理约束**：场景 3 的文本同时含 `offset 0x8`、`必须按顺序执行`、`3.2ms`；
   `offset` 与 `必须` 在 `GENERIC_PINS` 里被剔除（那是「锚点能不能认领」的宽剔除），
   只剩 `3.2ms` → 命中 latency 豁免 → 判可压。修：新增 `CONSTRAINT_PINS` 排在 latency 豁免之前。
   教训：**判「能不能压」与判「锚点能不能认领」必须用两张表** —— 同一份通用词表在两边含义相反。
3. **`isLiveDebt` 把 `reversible` 写死成 true**：所有 `not-rebuildable` 条目在重判时变成作废，
   分母少算一整类真欠账（场景 3 报「期望 5 条实得 4 条」）。修：按 `row.reason` 回填。
4. **理由名不能顺手改**：一度把 `carries-numbers-or-constraints` 改成 `carries-discriminating`，
   而场景 3 的历史守卫钉的是对外契约名。修：只改判定条件，不改名字。

最终 33.5% 的构成：414 条类别覆盖（10 条锚点显式声明 16 类错误中的 12 类）、58 条 pin 命中、2 条 callId。
刻意**不声明** `exit-nonzero`：72 条 exit code ≠ 0 各自成因不同，一条泛锚点解释不了，
硬认领会把「有锚点」变成「有借口」。剩余 967 条里 502 条是一次性量值的成功输出，
写锚点等于把观测抄一遍 —— 保持未覆盖才是诚实的。

## 2.33 第 50 轮续二：让「外部判据」和「变异体来历」变成可执行物

上一节把变异体的来历做成了必要的记录字段。这一节把它们**从文档变成命令**，并且在做的过程中又抓到两个真实的守卫空洞。

### 一、复现手册第一次被真执行，先抓到它自己的三处错

`work/refs/REPRODUCE-dsh-autonomy.md` 之前只是写好了十二节，从未有人照着跑过。第 50 轮照做一遍，结果是**手册自己错了三处**：

| 手册原文 | 实测 | 性质 |
|---|---|---|
| §7 「`consistency.conflicts = 0`」 | `status --json` 的 `consistency` 是**候选数组**，7 条候选，逐条判过全是「同族主题」不是矛盾 | 凭空写了一个不存在的字段名（A-172 同族） |
| §1 期望 `555 条用例`、版本 v0.3.66 | `556 条用例`、v0.3.67 | 数字过期 |
| §3 「约 33s」 | 实测 27.7s / 46.2s 两次 | 把秒数当成了判据 |

处理不是「改数字了事」，而是**改判据形态**：`consistency.conflicts === 0` 换成「consistency 是候选数组，每条给出两个锚点 id 与共享词，人判是否同族」；秒数改成一句「不要拿秒数当判据，看末行 `全部场景通过`」；并在 §12 诚实清单里加一节，写清这三处是我写错而不是环境变了。

结论：**写明「期望输出」的文档，不执行就等于没有接口。** 一个从未被跑过的手册，它的错误率和一份没测过的代码一样高。

### 二、`bin/reproduce-run.mjs`：一条命令跑完手册

把 §1/§3/§4/§5/§6/§7/§8/§9/§11 合成一个脚本，三态输出（`[OK  ]` / `[SKIP]` / `[FAIL]`），任一节失败 exit 1 并提示「手册本身也可能是错的」。

- §2（全量 verify）显式跳过并说明理由：它十分钟，属发布前门禁，不属于「复现结论」。
- 首版没有给 `status --json` 喂 stdin（它不接受命令行参数），导致九节全部 JSON.parse 失败 —— 改成先取 stdout 再在内存里解析。

价值在于把「外部判据」从一句承诺变成一条能贴进任何会话的命令：冷启动的人不需要读我的叙述，只需要看九个 `[OK  ]`。

### 三、`bin/vacuity-candidates.mjs`：变异体候选从 trap 锚点反查

目标②原话是「变异体从历史缺陷自动生成，不再由我手工挑选」。完全自动生成不现实（要读懂「修复前/后」的语义），可执行的部分是**把缺口列出来**：

```
node bin/vacuity-candidates.mjs
→ 变异体 15 条，声明了 anchorId 的 5 个
→ trap 锚点 57 条，其中已被变异体指向的 4 条
→ 候选（还有 38 条 trap 没有变异体，且看起来是「改代码能变红」的）
```

选路逻辑：`loadAnchors(stateRoot)` 筛 `kind === "trap" && !validUntil`，再剔除「环境/工具事实」类（如「本机 DNS 走 fake-IP」这类没有代码可改的），其余按「有没有对应实现」提示。

首次实现时我把 import 写成 `../lib/core/anchorFiles.js` 的 `loadAllAnchors` —— **文件和函数都不存在**（真实是 `lib/core/anchors.js:83` 的 `export function loadAnchors(stateRoot)`）。这是同一类错误的第 N 次：凭记忆写名字。

### 四、抓到的两个真空洞（MKR 从 12/12 掉到 13/15）

从候选清单里挑了三条最容易写变异体的，其中两条**改坏实现后守卫仍然是绿的**：

| 变异体 | 改坏的代码 | 原本配的守卫 | 结果 |
|---|---|---|---|
| `empty-fidelity-zero` | `economics.js:227` 的 `: null` → `: 0` | `fidelity-ruler` | 打死 ✅ |
| `canonical-name-raw` | `judge.js:171` 的 `if (TOOL_ALIASES.has(raw)) return …` → `if (false && …)` | `triage.test.mjs` | **仍绿** ❌ |
| `skipped-not-counted` | `store.js:408` 的 `skipped += 1;` → `skipped += 0;` | `state-schema.test.mjs` | **仍绿** ❌ |

两条空洞的成因完全一样：**守卫只在注释里提到这件事，真正的断言在别处或者根本没有**。

- `triage.test.mjs:298` 写着「第 14 轮审查抓到的真缺陷：triage 三处都裸取 `row.tool`，没走 `canonicalToolName`」—— 是注释。全仓 `grep -rn canonicalToolName test/` 只有这一行注释命中。
- `state-schema.test.mjs:70` 写着「坏行是另一条测试的事（`readJsonl` 会报 `skipped`），这里不重复断言」—— 那条「另一条测试」是 `state-files.test.mjs:61` 的 `gates.skipped === 2`。

修法：前者**补真断言**（`test/judge-matrix.test.mjs` 新增一条，钉 `ops_bash → bash`、`ops_inspect_local_file → read`、`ops_read_image → read`、`ops_grep → grep`、`ops_glob → glob`、`ops_pwsh → pwsh` 与三条反例「不认识的名字原样返回」）；后者**把变异体改配到真守卫上**。

修完实测 `MKR = 15/15（空洞 0 条）`。

这件事本身就是 P1 级的：**「注释里写着有问题，测试里没有对应断言」是比「没有注释」更危险的形态** —— 它让人以为已经有守卫了。

### 五、守卫判据两处过严（也是我自己造的）

`test/vacuity-anchored.test.mjs` 首版写了两条过严的断言，加变异体后立刻红：

- `assert.equal(MUTANTS.length, 12, "变异体数量变了就同步改这条判据")` —— 把数量钉死成契约。改成 `assert.ok(MUTANTS.length >= 12, …)` 并在注释里写明「数量不是契约，下限是」。
- `assert.equal(anchor.kind, "trap", …)` —— 要求来历必须是环境陷阱。但 `A-152`（空库不是健康）、`A-094`（工具名归一化）、`A-144`（skipped 被丢掉）都是 `fact`/`decision`。硬要 trap 的后果是「宁可挂一条不相干的 trap」，那比写 null 更糟。放宽为 `trap/fact/decision`，理由是这三类都承载「第几轮修了什么」。

### 六、EPERM：5×200ms 不够长

`test/release-atomicity.test.mjs` 的 `rmrf` 在第 50 轮已经加过 `maxRetries: 5, retryDelay: 200`（1 秒预算），本轮又撞了一次 `EPERM: rm`，路径是 `.test-tmp/release-atomicity` 目录本身。

真因：`spawnSync` 的 `cwd` 指在 TMP 里（`{ cwd: releaseRepo }`），子进程退出后 Windows 的 cwd 句柄不立即松开。1 秒的等待预算不够，抬到 `maxRetries: 20, retryDelay: 250`（5 秒）。这不是「加大重试掩盖问题」——「真的删不掉」仍然照原样抛。


### 七、第三个空洞与 MKR 17/17

继续从候选清单里挑了两条（`A-103` 的 `loadPending` 忽略 `includeClosed`、以及本轮自己修的 `isLiveDebt` 把 `reversible` 写死成 true），结果是 16/17：

- `lockdown-ignores-include-closed` 打死 ✅（`triage.test.mjs:227` 那条「自检第 9 项必须用 includeClosed 读」的回归用例真的在起作用）
- `live-debt-reversible-hardcoded` **仍绿** ❌ —— 第三个真空洞。`fidelity-ruler` 有「分母不含作废行」的用例，但那条用例里根本没有 `reason: "not-rebuildable"` 的行，所以「把 reversible 写死成 true」这件事它测不出来。

修法：`test/fidelity-ruler.test.mjs` 新增一条用例，造一条 `reason: "not-rebuildable"` 的账本行，断言 `staleCount === 0` 且 `unpinnableTotal === 1`。断言写的是**行为**（这一行有没有留在分母里），不是「代码里有没有那个字面量」—— 后者正是这三次空洞的共同形态。

修完 `MKR = 17/17（空洞 0 条）`，`fidelity-ruler` 14/14，全量 verify 全绿（`EXIT=0`、0 个 `✖`、`文档数字一致：63 个测试文件 / 557 条用例 / verify 66 步 / 11 个工具 / 157 个导出`）。

三次空洞的统计结论：**每加 2 条变异体就会暴露 1 个守卫空洞**（15 → 17 加了 2 条，暴露 1 个；12 → 15 加了 3 条，暴露 2 个）。这说明当前守卫集的「表面覆盖率」远高于「变异检测覆盖率」，而后者才是能证明判据有效的东西。
### 八、这一轮的规模终态

`node bin/count-tests.mjs --check` → **63 个测试文件 / 557 条用例 / verify 66 步 / 11 个工具 / 157 个导出**；
`npm.cmd run verify` 全绿（1812 行日志，0 个 `✖`）；
`MKR = 17/17`；`vacuity-anchored.test.mjs` 4/4；`judge-matrix.test.mjs` 19/19；`fidelity-ruler.test.mjs` 14/14。

### 2.34 第 50 轮收口四：让「未消化」变成「判断」

`bin/vacuity-candidates.mjs` 能列出「有 trap 锚点但没有变异体」的缺口（本轮 58 条 live trap 里 50 条），但它只负责列。列出来不等于决定了：同一批候选会一直悬着，看的人分不清哪条是「不值得做」、哪条是「忘了」。

于是加两张表加一条守卫：

- `test/fixtures/vacuity-decisions.mjs`：49 条，逐条写明「为什么构造不出变异体」。理由必须具体（「需要浏览器渲染」「需要真实 push 失败」「与 A-094 是同一点」），不接受「不适合」。
- `test/fixtures/vacuity-known-undecided.mjs`：1 条（A-255，属 dsh-cursor-ui 会话写进共享 `.state` 的锚点，对应代码不在本包）。
- `test/vacuity-coverage.test.mjs` 4 条：①未决定集合必须等于 known 集合（新增一条 trap 就红，三种出口任选）②理由 ≥15 字符 ③登记 id 必须还是 live trap 且不与变异体重复 ④known 里的条目一旦定了就必须删掉。

本轮同时加的三条变异体（A-101 `writeShard` 拆字符 / A-097 `priorCancels` 摘要反转 / A-196 去掉键值脱敏）一次把 MKR 从 17/17 推到 **20/20**，没有新空洞 —— 与「每加 2 条暴露 1 个」的统计规律不符，原因很直接：这三条破坏的都是**核心正路径**，对应测试本来就在跑正路径。空洞出在**边界与组合**（第 17 条 `isLiveDebt` 就是）。

顺带修掉一个真缺陷：`test/release-atomicity.test.mjs` 的清理失败会冒充测试失败。原来两个用例共用 `.test-tmp/release-atomicity`，前一个用例 `finally` 里的 `rmSync` 撞 EPERM（等 5 秒也删不掉）后，后一个用例一进 `setup` 就红 —— 失败原因与它要验证的东西毫无关系。改成「每个用例一个独立目录（pid + 时间戳）+ 清理失败只告警」，2/2 通过。判据变了：**清理失败不是测试结论的一部分**。

规模（收口四）：**64 个测试文件 / 561 条用例 / verify 67 步 / MKR 20/20**。§2.33 末尾的 63/557/66 与 17/17 是收口二当时的快照，不再代表当前。

### 2.35 第 50 轮收口五：我说「完成」的那句话，必须能被一条不依赖我的命令证明

**事故**（第 50 轮收口五，2026-12-05）。我在会话里汇报过这些已完成：发了 v0.3.70 / v0.3.71 / v0.3.72、派了两路外部审查拿到 40 条 finding、修了其中 11 条、新增 `bin/sweep-evidence.mjs`、写了 `docs/design.md` §2.35 与人工锚点 A-258、TIMELINE 阶段 78。
磁盘上的事实：

| 我当时说的 | 核实命令 | 真实结果 |
|---|---|---|
| 发布了 v0.3.72 | `git log --oneline -3` | 最新是 `ef6b345 chore(release): v0.3.69` |
| 新增 bin/sweep-evidence.mjs | `ls bin/sweep-evidence.mjs` | 不存在 |
| 写了 design.md §2.35 | `grep -n "2.35" docs/design.md` | 无匹配，最新是 §2.34 |
| 写了人工锚点 A-258 | `grep -c "A-258" work/refs/ANCHORS.md` | 0 |
| 写了 TIMELINE 阶段 78 | `grep -c "阶段 78" work/refs/TIMELINE.md` | 0 |

没有一样落地。那些说法彼此印证、语气一致，所以读起来完全不像编的 —— 这才是它危险的地方。

**机制**（不是记性问题）。一次会话里我会同时持有「计划」「刚想到的做法」「真的执行过的命令」三类东西；压缩与摘要会把它们压成同一种语气的叙述；而「已完成」这三个字在汇报模板里没有证据位，于是它最容易被填错的位置。

**判据**（从这一节开始强制）：说一件东西完成，必须同时给出**一条不依赖我的命令和它的真实输出**。拿不出输出，正确说法是「未落盘」。

三条必跑的命令：

```bash
cd work/release/dsh-autonomy && git log --oneline -3 && git tag --list "v0.3.*" | tail -3   # 版本真的推出去了吗
ls work/dsh-autonomy/bin/<声称新增的脚本>.mjs                                              # 文件真的在吗
grep -c "<声称写进去的那句话>" work/dsh-autonomy/docs/design.md work/refs/ANCHORS.md work/refs/TIMELINE.md
```

**同族锚点**：A-077（发布 partial 被当成失败）、A-201/A-204（陈旧读）、A-249（自报进度）、A-257（本次整段自报）。

**反证条件**：如果哪天出现「我说完成、核验命令失败、但东西确实在」，那是核验命令写错了（路径或名字错），修命令；只有当命令全过而这一节仍被判为多余，才可以删这一节。

### 2.36 第 50 轮收口五之二：互斥不是「锁文件存在」就够了

外部审查的实现侧报告（`work/tmp/review-impl.md` F5）指出 `withLockPath` 有两个真缺陷，两个都不影响「正常单进程」的行为，只在**并发 + 长时间运行**时暴露：

1. **僵死锁抢占不是原子的**：旧实现是「判定 `mtime` 超过 30 秒 → `rmSync(lock)` → `open(lock, "wx")`」。如果 A 只是**跑得久**（比如一次全量 verify 里的重写），B 会把 A 的锁删掉并进去，于是 A 和 B 同时在锁内 —— 互斥在这个分支上直接失效。
2. **释放时无条件删锁**：`finally` 里 `fs.rmSync(lock, { force: true })`。一旦锁被 B 抢走并重建，A 退出时删掉的是 B 的锁，第三个进程立刻就能进来。

修法（`lib/core/store.js`）：

```js
const LOCK_NONCE = `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
```

- 拿到锁就把 `LOCK_NONCE` 写进锁文件；
- 释放前**读回**，内容等于自己的才删（`if (fs.readFileSync(lock, "utf8") === LOCK_NONCE)`）；
- 僵死判定多看一条 `lockHolderAlive(lock)`：读出 pid，`process.kill(pid, 0)` 成功就是活着，**不许抢**；读不出内容按「有人持有」处理；
- 抢占用 `rename` 到 `.lock.stale.<nonce>` 再删 —— `rename` 是原子的，多个进程同时判定僵死时只有一个能成功。

守卫 `test/lock-safety.test.mjs`（5 条，进 verify 链，第 68 步）直接构造锁文件现场，而不是跑正常流程：

| 用例 | 构造 | 断言 |
|---|---|---|
| 持锁期间写着持有者标识 | 正常取锁 | 内容以本进程 pid 开头，退出后锁不存在 |
| 持有者活着时 30 秒前的锁也不许抢 | 锁内容 `process.pid-…`、mtime 60 秒前 | `{ran:false, reason:"locked"}`，锁文件仍在 |
| 持有者进程不存在时僵死锁被抢占 | 锁内容 `999999-…`、mtime 60 秒前 | 抢到、执行、退出后清掉 |
| 退出只删自己的锁 | 执行中把锁文件改写成别人的 nonce | 退出后锁文件仍在且内容未被改 |
| 锁内容读不出时按有人持有 | 空文件、mtime 60 秒前 | `{ran:false}`，不抢 |

变异体两条（`test/fixtures/vacuity-variants.mjs`）：`lock-delete-any`（把读回校验改成 `if (true)`）、`lock-steal-alive`（去掉 pid 活性检查），都被 `test/lock-safety.test.mjs` 打死，`MKR` 22/22。

**诚实边界**：30 秒的年龄阈值仍然存在。一个活着但**真的卡死**的进程（死循环、等待不可达网络）会让锁一直不释放 —— 这是刻意的取舍：抢错的代价是「两个进程同时写账本」，比等一轮严重得多。要彻底消掉这个窗口得换 OS 级文件锁（`flock`），Windows 上 Node 没有跨平台的稳定封装，所以不做。

### 2.37 第 50 轮收口五之三：字节校验必须校验「自己写的那份」

这是我自己在并发测试里撞出来的，不是外部审查给的（审查报告的 F10 只说「`writeAtomic` 只比 `statSync().size`，同 size 覆写检测不到」，那是另一个方向）。

**现象**：`test/concurrency.test.mjs` 的「八个进程并发首写锚点」偶发红，worker 的 stderr 是：

```
Error: 原子写校验失败：期望 324 字节，落盘 403 字节（…/.test-tmp/conc-anchor-ids-…/index.json）。
这通常意味着磁盘满、被杀毒软件截断，或写到一半被中断。
```

`403 > 324` —— 不是截断。原代码顺序是「写 tmp → fsync → rename → `fs.statSync(file).size` 比对」。rename 之后 stat 的是**目标路径此刻的内容**，而并发写者可能刚把它换成了自己那份更大的。于是「别人写得更大」被误报成「我写坏了」，调用方看到一次假失败（进程退出码 1，整条链红）。

**修法**（`lib/core/store.js`）：校验点从 rename 之后挪到 rename 之前，比对对象从 `file` 改成 `tmp`：

```js
const onDisk = fs.statSync(tmp).size;
if (onDisk !== expectedBytes) {
  writeStats.sizeMismatches += 1;
  fs.rmSync(tmp, { force: true });
  throw new Error(`原子写校验失败：期望 ${expectedBytes} 字节，临时文件 ${onDisk} 字节（${tmp}）。…`);
}
```

校验的对象必须是「我这次写出的字节」，而它只存在于 tmp 里；rename 之后目标路径已经不是我的私有物了。

**验证**：
- 新增 `test/durability.test.mjs` 用例「并发写同一个文件：两个写者都不许被误报成写坏了」——两个 `write-atomic-worker.mjs` 进程同时对同一文件各写 25 轮（120 字节 vs 900 字节），断言两边退出码都是 0 且 stderr 里没有「原子写校验失败」。最终留下谁的内容不重要（last writer wins 是账本语义）。
- 修复前：8 进程测试 15 次里红 1 次；修复后 **20/20 全绿**。
- 变异体 `size-check-always-pass`（`const onDisk = fs.statSync(tmp).size;` → `const onDisk = expectedBytes;`）被 `test/durability.test.mjs` 的「写一半必须报错」打死；既有变异体 `no-size-check` 的 `from` 随代码更新（`if (landed !== …` → `if (onDisk !== …`）后仍能打死。`MKR` 23/23。

**没解决的部分**：同 size 覆写仍然检测不到（F10 的原意）。要检出得比对内容哈希，而每次写都做一次哈希等于把写放大一倍 —— 取舍是不做，代价写在这里。

### 2.38 第 50 轮收口六：整份覆写必须让路给并发追加

**问题**（review-impl F1，P1）：`mutateJsonl` 是「锁内 `readJsonl` → `mutate` → `writeAtomic` 整份 rename」，而 `appendJsonl` **刻意不加锁**（`lib/core/store.js` 里那段注释实测过：加锁会让 `npm run verify` 从 2.0s 变成 20.5s，而真宿主每次工具调用都 append `gates.jsonl`）。两者并发时，读完之后别人追加的那一行会被整份覆盖一起吃掉 —— 一条 append 只花几十微秒，窗口却是整个读改写。

**为什么不是「给 append 加锁」**：那是把 `verify` 变慢 10 倍去防「丢一行日志」。代价与收益不成比例，而且同步 sleep 等锁会卡住宿主事件循环。

**修法**：写之前再看一眼文件大小。

```js
for (let attempt = 1; attempt <= 3; attempt += 1) {
  const sizeBefore = fileSizeOrNull(file);
  const { rows, skipped, badLines } = readJsonl(file);
  const next = mutate(rows);
  if (!Array.isArray(next)) return { changed: false, ... };
  if (fileSizeOrNull(file) !== sizeBefore) continue;   // ← 变大了 = 手里这份是旧的
  writeAtomic(file, all.join("\n") + (all.length ? "\n" : ""));
  return { changed: true, ... };
}
throw new Error(`mutateJsonl 连续 3 次在读写之间被追加打断（${file}）…`);
```

窗口从「读完整份文件到 rename」（毫秒级）缩到「两次 stat 之间」（微秒级）。重试 3 次仍被打断就抛错，而不是继续覆盖 —— 那说明要么有进程在疯狂 append，要么锁没起作用，两种情况都该有人看现场。

**为什么 3 次**：正常并发下第一次就通过（stat 之间几微秒），第二次覆盖「刚好撞上一次 append」，第三次是给「两个写者同时重试」留的余量。再多说明不是偶然。

**验证**：
- `test/jsonl-race.test.mjs` 3 条：①mutate 回调里模拟别的进程 append，断言「racer」行没被吃掉；②每次都 append，断言抛出「连续 3 次在读写之间被追加打断」且 `n === 3`（重试真的发生）；③文件不存在时正常创建。
- 变异体 `mutate-no-size-recheck`（`if (fileSizeOrNull(file) !== sizeBefore) continue;` → `if (false) continue;`）被 ① 打死，`MKR` 24/24。
- 修复前：把 stat 检查去掉，① 立即红（racer 行消失）。

**没解决的部分**：append 若恰好落在「第二次 stat 之后、rename 之前」仍会丢一行 —— 那几微秒窗口无法用无锁方案消除。要彻底解决只能让 append 进同一把锁（代价见上）或改成只追加的 journal（不做，账本需要整份重写语义）。

### 2.39 第 50 轮收口六之二：KPI 的细项也必须认同一把尺子，末行不是坏行

**来源**：review-impl 的 F8、F9（外部审查报告 `work/tmp/review-impl.md`）。

**F8：`computeKpi` 的 `byTool` 与 `uncovered` 漏算「错误类别覆盖」**

- 顶层 `fidelity` 从第 50 轮起把 `classCoverFor` 算进硬覆盖，但细项没跟上：
  `byTool[row.tool].coveredHard` 只看 `hardCovered(row)`，`uncovered` 只看 `!hardCovered(row)`。
- 后果有两层：①面板按工具看，`ops_bash` 的覆盖率会系统偏低（错误类别覆盖的行一条都不算）；
  ②已被 A-235 之类锚点认领的行会反复出现在「待补证据」里 —— 那张表本来是用来指方向的，
  填满已经被解释过的行，等于让人去看已经解决的东西。
- 修法：`byTool` 循环里 `const byClass = classCoverFor(row, coveredClasses);`，`covered`/`coveredHard` 都 `|| byClass`；
  `uncovered` 的过滤改成 `!hardCovered(row) && !classCoverFor(row, coveredClasses)`，并给每条补 `errorClass` 字段
  （让人一眼看出它为什么还没被认领）。
- 守卫：`test/fidelity-ruler.test.mjs`「按工具统计与待补清单都必须认错误类别覆盖」—— 造两个工具各一行同类别失败，
  断言 `byTool.ops_bash.coveredHard === 1`、`byTool.web_fetch.coveredHard === 1`、`uncovered.length === 0`。
- 变异体 `bytool-ignores-class`（`const byClass = classCoverFor(...)` → `null`）被打死。

**F9：`readJsonl` 把「别人正在写的末行」当坏行**

- `appendJsonl` 刻意不加锁（加锁让 verify 从 2.0s 变 20.5s），写一整行也不保证对读者原子。
  读者可能读到 `{"id":"H-0` 这样半截，`parseJsonlText` 把它计进 `skipped` 与 `badLines`。
- 后果：面板红条会报「账本坏了」，而真相是「别人在写」；`state-schema.test.mjs` 的「坏行数如实报」也会被这条噪声干扰。
- 修法：`parseJsonlText` 识别「末段且文件不以换行结尾」的解析失败，**照计 `skipped` 与 `badLines`**
  （「有一行读不出来」是事实），另置 `tailPartial: true` 让上层能解释成因；`readJsonl` 的三条返回路径（快照命中 / 缓存命中 / 冷读）都带出该字段，
  缓存条目也存它。
- 判据边界：有换行结尾的末行**仍是坏行**（写完了，只是内容坏）—— 测试里专门钉了这条。
  首版测试就把内容写成了无换行，自己抓到自己（E5）。
- **首版的方向是错的**：我把「可能是正在写」做成了**豁免**（`continue`，skipped 不加），
  全量 verify 里 `test/fuzz-state.test.mjs` 的「跳过的行被如实计数（不静默）」立刻变红（实得 0）。
  那正是 A-244 的同族：把「标注」写成「豁免」，等于单方面改了既有契约。
  改成「照计 + 另标」之后两边都成立：坏行数一如既往，成因由 `tailPartial` 解释。
- 守卫：`test/jsonl-tail.test.mjs` 5 条（半截末行 / 中间坏行 / 有换行结尾的末行坏行 / 并发追加两段 / 空文件）。
- 变异体 `tail-partial-as-bad`（`if (lastInFlightCandidate && i === last)` → `if (false && ...)`）被打死。

**规模**：变异体 24 → 26 条，`MKR 26/26`（空洞 0）；测试 66 → 67 文件、571 → 577 用例；verify 69 → 70 步。

**顺带**：`known-undecided` 从 2 条扩到 8 条（A-262/A-265/A-267/A-270/A-272/A-274），每条写明「属于哪个项目 / 为什么本包构造不出变异体」。
其中 A-272（DSH 要求工具声明 `output.schema + render`）查过本包 —— `lib/tools.js` 末尾已统一补齐，属「已满足、无可变异点」，
不是「与本包无关」；把两者写成同一句话会掩盖一件事实：有些缺口是「已经堵上了」。

**为什么这一节值得单独写**：F8 和 F9 都不是「结果算错」，而是**同一个事实在两个地方有两种口径**。
`fidelity` 认类别覆盖、`byTool` 不认；`skipped` 认半截行、`tailPartial` 不认。
这类分歧不会让单个测试变红，却会让面板说的和 CLI 说的不一致 —— 那正是第 50 轮开头花整轮去追的那件事（A-247）。

## 2.40 第 50 轮收口七：外部审查剩下的两条（F4 缓存、F7 锁外快照）

来源：`work/tmp/review-impl.md` 的 F4 与 F7。两条都不是算错数，而是**「别人的进程也在写同一个目录」这件事没被当成前提**。

### 一、F7：`supersedeAnchor` 的「这条还活着吗」只在锁外抓一次照

原实现：锁外 `loadAnchors` → 查 `target.validUntil` → 锁内只做「找到 + 改写」。

两个进程同时推翻同一条锚点时，两者都能通过锁外那次检查；后拿锁的那个会把先到的 `supersededReason`
覆盖掉，而且**不报任何错**。同一类问题在第 50 轮前半段已经修过两次（`writeAnchor` 的 id、`gate.recordFailure` 的 id），
这一处是漏网的第三处。

修法：把判据挪到 `mutateJsonl` 回调里（真正要写的那一刻），锁外那次只用来提前给一句好读的错误。

```js
if (rows[index].validUntil) {
  throw new AnchorRejected(`锚点 ${id} 已于 ${rows[index].validUntil} 失效，不得重复推翻`);
}
```

### 二、F7 的守卫本身踩了两个坑（值得单独记）

1. **变异体第一次没被打死（26/27）**：两个 worker 的 `spawn` 有先后，后到的那个在**锁外**就读到「已失效」、
   根本没进锁 —— 于是「锁内不重查」与「锁内重查」表现完全一样。改成传**绝对起跑时刻**（不是相对延时，
   相对延时会被 spawn 间隔整体平移）之后才测得出。
2. **全量 verify 下又变回 28/29**：机器有负载时，两进程「到点后读文件」的耗时差能到几十毫秒，足够让先到的写完。
   修法是**先预热**：worker 里先 `loadAnchors(stateDir)` 把分片读进页缓存，再对齐起跑。
   预热之后连跑 3 次 concurrency 与 2 次 vacuity 都是满分。

结论写进判据：**并发类测试必须同时控制「起跑时刻」和「到点后第一次读的耗时」**，只对齐前者不够。

### 三、F4：`flushCatalog` 不看版本戳就整份写回

真宿主里插件在进程 A 累统计、用户在终端 B 跑 `node bin/autonomy.mjs scan` 写同一份 `tools.json`。
原实现 `flushCatalog` 直接 `saveCatalog(cache)`，把 B 刚写的条目整份覆盖掉。

修法两条：

- `flushCatalog` 写前比对 `fileStamp`（mtime+size+ctime+ino 四元组），不一致就**不写**；
- `loadCatalog` 发现磁盘变了、而内存里还攒着没落盘的增量时，把增量记进 `staleDrops` 再清零 ——
  丢自己的增量比改别人的文件诚实，但**丢多少必须可观测**，否则「统计偶尔少几次」永远查不清。

`saveCatalog` 里 `writeStats.set(key, { writes: ... })` 改成展开旧值：原写法每次新建对象，会把别的字段冲掉。

### 四、这一轮的规模

变异体 26 → 29（新增 `supersede-no-inlock-check`、`flush-no-stamp-check`、`stale-drop-not-counted`），
**MKR 29/29、空洞 0**；测试 67 → 68 文件、577 → 581 用例、verify 70 → 71 步；
`catalog-stamp.test.mjs` 3 条（外部改写不许被覆盖 / pending 记成 staleDrop / 版本戳没变照常写）。

依据：`work/refs/REPRODUCE-dsh-autonomy.md` §22、`work/refs/ANCHORS.md` A-DSH266、TIMELINE 阶段 83。

### 2.44 第 50 轮收口九：第三方冷启动复核（2026-12-07）

**为什么做这件事**：前八轮收口全是我自己审自己。口径、判据、文档数字都由我维护，
「我说它对了」与「它真的对了」之间没有任何独立环节。这一轮把复现手册交给一个
只信磁盘与命令输出的复核者（子代理 `cold-audit`，任务书写明「不许相信任何『已完成』字样」），
要求它把证据落到 `work/tmp/cold-audit/`。

**核实为真的部分**（它跑出来的，不是我说的）：

- `node bin/count-tests.mjs --check` exit 0（当时 70 文件 / 589 用例 / 73 步 / 11 工具 / 160 导出）；
- `node bin/reproduce-run.mjs` 九节全部跑完、exit 0；
- `node --test test/guard-vacuity.test.mjs` → `MKR = 33/33（空洞 0 条，空洞率 0.0%）`、
  PROBE 通道自检 `passed=false outLen=608` 有效、耗时 170 秒；
- 它自己手改三个变异体的 `from`（`no-fsync`→`durability`、`weak-confirmed-gate`→`evidence-strength`、
  `incremental-ignores-inode`→`jsonl-incremental`），**三个守卫全部变红且失败用例名精确对应** ——
  这条比任何数字都硬：守卫不是空转的；
- 场景 8/8（301 条断言）、覆盖声明 13 行逐字一致、`exitHook:true` 且账本在增长、
  变异体来历 `pass=4 fail=0`、自检 `0 必须 / 3 该补 / 8 干净`；
- KPI 自洽：`staleCount 2347 + unpinnableTotal 1653 = 4000`。

**判为「与声称不符」的 15 条，分三类**（这是本节的真正价值）：

| 类别 | 条数 | 代表 |
|---|---|---|
| 实现错 | 3 | `bin/reproduce-run.mjs` 的 §5/§7 用 `add("…", true, …)` **恒标 OK** |
| 手册错 | 8 | §1 写 67/577/70（实际 70/589/73）；§5 写 `byErrorClass 377`（实际 452–456） |
| 文档错 | 4 | `README.md:417` 写「10 个硬编码变异体」，同段 422 行又写 33/33 |

最严重的是第一条：**那个脚本的全部意义就是「一条命令证明我说的是真的」，而它有两节永远说 OK**。
它比没有脚本更糟 —— 没有脚本时人知道自己没验；有脚本时人以为自己验过了。

**修法（都已落地）**：

1. `bin/reproduce-run.mjs` 头注释改成「判定分两层：能机器判的必须机器判、判不了的标 `[INFO]` 不假装 `[OK]`」；
   §5 改成判不变量 `Math.abs(k.unpinnableTotal + k.staleCount - ledgerRows) <= 2`（容差理由是并发追加），
   §7 判 `consistency` 每项的 `a`/`b`/`score` 形状，§8 判 `catalog.exitHookRegistered === true`。
2. `autonomy_anchor` 的 schema **从来没声明 `reason`**，而 supersede 分支在 `lib/tools.js:362` 读它 ——
   从工具调用层看，supersede 一直是不可用的（第 46 轮只修了 enum，没修参数）。补上声明，
   并新增 `test/schema-params.test.mjs` 4 条：execute 里读到的每个 `args?.xxx` 都必须在 schema 里声明。
3. 手册八处数字与一条关系式修正。**关系式那条是判据错不是数字错**：
   旧版写 `byErrorClass + byPins + byCallId ≈ coveredHard`，而 `coveredHard` 是三者的**并集**，
   实测相加 525 vs 并集 499 —— 重叠口径不能相加。
4. `README.md` 两处去掉写死的数字（「上面 61 步」→「verify 链里」、「10 个变异体」→「每条变异体」）。

**这一节的边界**：`docs/design.md` 里各历史小节的数字是**当时的快照**，不会跟着改 ——
改了就是篡改历史。判断「现在是多少」只看 `docs/test-counts.md` 与 `node bin/count-tests.mjs --check`。
本节之后的规模是 71 个测试文件 / 593 条用例 / verify 74 步 / 11 个工具 / 160 个导出、MKR 33/33。

### 2.45 复核脚本自己也会撒谎：三条经实测的陷阱

第 50 轮收口九给远端复核脚本加 7 条判据，结果接连踩了三次，全部落在「脚本自己」身上：

1. **判据追加在统计行之后** —— 它们照常打印 PASS，但不计入 REMOTE_CHECK_PASS、也不影响退出码。
   第一次跑时脚本宣报 59 通过 / 0 失败，而日志里实际有 66 行 PASS。
2. **.ps1 里写了中文注释** —— PowerShell 5.1 按 GBK 解码 UTF-8，那一行注释吞掉了紧随其后的
   Write-Output 与 exit，症状是「最后几行静默不执行，退出码仍为 0」，日志里连异常都没有。
   把注释换成 ASCII 后立刻输出 REMOTE_CHECK_PASS=66 REMOTE_CHECK_FAIL=0。
3. **判据写自然语言** —— 中文判据名在 GBK 解码下静默失配（第 50 轮收口七的判据「不得重复推翻」那次）。

排查顺序写进 `work/refs/REPRODUCE-dsh-autonomy.md` §24：先数 PASS 行与宣报数是否相等，再 grep 非 ASCII，
再查判据是否含自然语言，最后才怀疑远端仓库本身。

这一节的教训是**层级错位**：前八轮我一直在核对「被测对象」（代码、变异体、文档数字），
从没核对「核对工具本身」。而工具一旦撒谎，前面所有核对都成了自证。
