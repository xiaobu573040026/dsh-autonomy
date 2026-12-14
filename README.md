# dsh-autonomy

> [!WARNING]
> ## 🔒 已归档 · 停止维护
>
> **本仓库已于 2026-12-14 归档（Archived），进入只读模式。**
> 不再接受 issue / PR / 功能请求，也不会再有新版本。最后版本：**v0.3.79**。
>
> 代码按 MIT 协议保持可读、可 fork、可自用。归档原因与「哪些结论仍然成立、哪些已经失效」的清单见 [ARCHIVE.md](ARCHIVE.md)。
>
> ⚠️ **这个仓库的价值不在能装**（归档后不再适配新版本宿主），在**它把「判断质量」写成了可执行的闸门**：
> 验证分级、`confidence=verified` 必须带 evidence、`calls≥3 && ok==0` 才判 `suspect-unusable`、可疑干净单独识别。
> 这些判据不依赖宿主，可以直接搬到别的 agent 框架里 —— 见 [ARCHIVE.md](ARCHIVE.md) 的「值得搬」表。

把「自主学习 / 自主纠错 / 自我强化」从愿望落成**宿主里真的会执行的规则**。运行在 DeepSeekRuntime（DSH）上，作为 profile 插件加载。

不是又一个记忆插件（那是 `dsh-mnemon` 的活），也不是又一个压缩插件（那是 `billion-context` 的活）。它管的是**判断质量**：拦住"用错的方法得出确信结论"这件事。

---

## 它到底拦什么

设计输入是上一个会话（Android 临时 root 项目）里真实发生的六次事故。每一次都不是"不知道怎么做"，而是**方法错了却得出了确信的结论**：

| 事故 | 插件怎么拦 |
|---|---|
| 把 `add_key` 的 `EDQUOT` 误判成 SELinux 拒绝，进而否定整条载荷投递通道 | 非零退出 / 全 0 / 截断 / "干净得可疑" 一律强制生成**可证伪假设**，假设模板里并列写着"可能是参数/环境/工具链"，不许单方面放大成"能力不存在" |
| 只试了 skb / dgram 两条通道就判死，第三条 root 配额通道从未试 | 假设里写死"必须换 ≥3 个样本"；工具统计 `calls≥3 && ok==0` 才判 `suspect-unusable`，且文案明说"可能只是环境限制" |
| 把工具链假象当事实（keyctl 小 buffer 读全 0、adb 拆坏 `grep -E`、toybox 大文件 segfault） | `all-zero` / `truncated` / `suspicious-clean` 三种异常形态单独识别，`head` 保留原始输出片段 |
| 用 `getuid()` 和 `/proc/status` 判断 cred 是否被改（两者都不反映 cred） | L2 判定；`confidence=verified` 的锚点**必须带 evidence**，否则写入被拒 |
| 等 `adb shell` 返回导致看起来"卡住"，其实只是 rootd 继承了 stdout | 连续 N 次只读无产出 → 停滞检测，注入里点名"是卡住还是在取证" |
| 上下文压缩把 `__rb_erase_augmented` 两笔 store 的顺序约束压掉，之后重复撞只读页崩溃 | 含地址/偏移/errno/约束/单位数值的条目一律标记**不可压**，并产出 `kb/PINNED.md` |

核心信念：**提示词里的规则没有强制力**。所以能"必须"的东西全部落在 `tools/pre-execute` 的 `{kind:"cancel"}` 和"不满足条件就不许写入"的校验上，而不是写在系统提示里。

---

## 装了什么（三条通道）

| 通道 | 钩子 | 干什么 |
|---|---|---|
| 事前 | `tools/pre-execute`（waterfall） | **只在两种情况下拦**：不可逆命令 + 有未决假设；hard 之后重复同一工具。只读/观测型工具**永远放行**。同时记录工具观测与步数节拍 |
| 事后 | `tools/result`（事件） | 异常结果 → 强制生成待证伪假设；登记不可压条目。自己拦下的调用、探测未命中、读取类工具的报错**不算失败** |
| 主动 | `agent/pre-step`（waterfall） | 每步前把未完成目标 / 本会话未决假设 / 不可压约束 / L2 欠账 / 降级警告 / 进度节拍插进上下文 |

外加 11 个工具（见下）、一个常驻系统提示段（`dsh-autonomy:rules`，order 10260）、一个可选只读 HTTP 路由 `/dsh-autonomy/api/state`。

**安全不变量**：两个 waterfall 都是先 `await next()` 再加工，`next()` 只调一次，任何内部异常都原样返回上游决定，绝不返回 `undefined`（否则宿主每个 turn 都会抛错）。这条不可配置。

---

## 11 个工具速查

| 工具 | 什么时候用 |
|---|---|
| `autonomy_state` | 开局看全局：目标 / 未决假设 / 锚点数 / 保真度 / 工具可用性 / 闸门审计 / 步数 |
| `autonomy_anchor` | 写锚点（`action=write`）、合并（`merge`）、列表（`list`）、渲染人读视图（`render`）。被拒时会回传**候选关联** |
| `autonomy_recall` | 按触发词 + 图扩散检索锚点，每条都显示命中原因（`trigger:...` / `via A-012`） |
| `autonomy_resolve` | 关假设：`verdict=refuted/confirmed/abandoned` + `evidence`（≥12 字符）。`makeAnchor=true` 可顺手把它变成锚点 |
| `autonomy_kb` | 知识库：`add`（必须挂到已存在的锚点）、`read`、`digest`（预算内视图）、`pinned`（不许压清单）、`domains` |
| `autonomy_goal` | 目标栈：`set` / `update` / `list`。标 `blocked` 必须给 ≥12 字符理由 |
| `autonomy_context` | 判定单条输出该不该压（`judge`）、看保真度 KPI（`kpi`）、看压缩政策（`policy`） |
| `autonomy_scan` | 工具自发现：`status`（每个工具的调用/成功率/判定 + 从工具输出里读到的能力清单）、`probe`（尝试枚举注册表，不能就如实说不能）、`diff`（新增/翻转能力） |
| `autonomy_audit` | 自检逐项巡检：L2 欠证据（只算不可逆/自报/与锚点冲突，**可疑干净不算**）、假设挂太久、孤立锚点、锚点缺反证、域知识库为空、闸门 suppressed 占比、可分诊积压、冷锚点（30 天没被召回）、放弃复核（abandoned 之后又成功过）、召回噪声（命中 ≥3 次，且既没有入边引用、也没有「命中后立刻被写进新锚点 links」的记录）、状态文件坏行（JSONL 里**解析失败**的条数，以及**解析成功但形状不对**的行 —— `readJsonl` 会给出 `skipped` 与 `badShape`，底层老实不代表有人看，这条是唯一的出口）。**纯读**，可以无脑定时跑 |
| `autonomy_triage` | 分诊未决假设：同工具在假设创建**之后**有过成功 → 建议 `refuted` 并给出成功次数；一直没有成功且静默超窗口 → `stale`；仍在复现 → 交人。默认干跑，`apply=true` 才落盘。**永不自动判 `confirmed`** |
| `autonomy_report` | 交接报告：自检逐项巡检 / 分诊 / 未决（含最久一条挂多久）/ 目标栈 / 锚点网络（按域·类型·置信度）/ 数据体量 / **运行跨度**，打成一份能带走的 Markdown。**纯读**，数字全部现算，不接受缓存。`section` 可只取一节 |

---

## 状态目录

默认落在**包目录下的 `.state/`**（`link:` 安装时就在项目里，不会散到桌面或 `%TEMP%`）。优先级：`config.stateDir` → 环境变量 `DSH_AUTONOMY_STATE` → 包目录。

```
.state/
  anchors/<domain>.jsonl    原子锚点，追加写，merge 也不覆盖旧版本
  index.json                倒排索引 + 邻接表（可丢弃，能重建）
  kb/<domain>.md            四段分片：索引 / 关键机制 / 约束 / 未解问题
  pending.jsonl             待证伪假设（H-001…）
  gates.jsonl               每次闸门判定留痕
  events.jsonl              锚点/能力/闸门事件流（不带 sessionId，跨会话统计不编）
  registration.json         上次加载时工具注册结果（几个成功、几个失败）
  recall-hits.jsonl         召回命中记录（结论保真度的分母）
  evidence-ledger.jsonl    每条不可压条目的判定结果（ok/error/suspicious-clean，待锚点覆盖）
  objectives.jsonl          目标栈
  steps.json / kpi.json     步数节拍 / KPI 快照
  tools.json                工具观测与可用性判定（内存是真源，写盘每 20 次或每 5 秒一次）
  kb/PINNED.md              不许压缩清单（导出给压缩器）
  kb/ANCHORS.generated.md   锚点人读视图
```

### 凭据脱敏（第 33 轮）

账本、归档、CLI 导出的文件里，GitHub token / `Authorization` 头 / URL 里的 `user:pass@` / `?token=`
一律抹成 `***`，**仓库路径与时刻保留** —— 那是证据（账本要记「发生了什么」，不是「用了哪个秘密」）。
收口只有一个出口：`lib/core/store.js` 的落盘层；`lib/` 下其余文件不许直接写文件
（`test/redact.test.mjs` 第 9 条盯着）。另一半是**代码不许被误伤**：`const token = process.env.X`
这种片段原样保留，抹掉它等于把证据毁成乱码。

### 发布凭据：只存 DPAPI 密文，明文不落盘（第 45 轮）

第 33 轮解决的是「日志里别出现 token」，第 45 轮解决的是「token 本身别以明文躺在磁盘上」。之前 `work/tools/.secrets/token.json` 是 143 B、权限 666、内容就是那串 `gho_` —— 任何能读这个目录的进程都能直接拿去用。

现在的形状：

| 文件 | 内容 | 权限 |
|---|---|---|
| `work/tools/.secrets/token.enc` | DPAPI(`CurrentUser`) 加密的 token，262 B | ACL 只留当前用户 |
| `work/tools/.secrets/token.json` | **已删除**（迁移脚本验证通过后才删） | —— |

`scripts/token-store.mjs` 负责解密读取（PowerShell 走 `ProtectedData::Unprotect` + `CurrentUser` scope，解出来的明文只在内存里，且要过 `gh[pousr]_` 白名单才被接受）；`scripts/migrate-token.mjs` 是一次性迁移（明文→密文，带 SHA256 前 16 位指纹比对，`--verify-only` 可只验不写）；`scripts/rotate-token.mjs` 是轮换入口。

`release.mjs` 的凭据顺序：`GH_TOKEN` → `token.enc`(DPAPI) → 明文 `token.json`（过渡 fallback）→ GCM。GCM 在本机已失效（`credential-manager is not a git command`），不能只靠它。

换 token 的正确姿势（明文不进命令行、不进临时文件）：

```bash
cd work/release/dsh-autonomy
node scripts/rotate-token.mjs                  # 交互粘贴
# 或：$env:GH_NEW_TOKEN="ghp_..."; node scripts/rotate-token.mjs --from-env
# 或：node scripts/rotate-token.mjs --from-file C:\tmp\new-token.txt
```

它做五件事：校验前缀/长度 → 打 GitHub `/user` 验活（换进去一个死 token 比不换更糟）→ DPAPI 加密写 `token.enc.tmp` → 解密回来比对指纹 → 原子 `rename` 覆盖并收紧 ACL。任一步失败都不动现有 `token.enc`，旧凭据仍可用。**换完之后记得去 GitHub 吊销旧 token** —— 脚本只能换本地这份，吊销得你点。

守卫：`test/token-store.test.mjs` 5 条（密文优先于明文的顺序、DPAPI scope、白名单、不打印、轮换脚本先验活且明文走 stdin）。

### 账本语义字典（第 34 轮）

`.state/` 里 9 个 JSONL、5 个 JSON、锚点分片，一共 88 个字段名 —— 每个都在
[`docs/state-schema.md`](docs/state-schema.md) 里有登记：类型、含义、单位、值域、写入点。
字典不是摆设：`test/state-schema.test.mjs` 每次 verify 都核对「账本里出现的字段名 ⊆ 字典收录」，
少登记一个就红。

同名字段不许有多义，这是硬规矩：

| 曾经一词多义 | 现在 |
|---|---|
| `open`（gates 行=未决假设条数 / pending 状态 / kb 分区 / UI 展开） | gates 那一项改名 `openHypotheses`；其余分属不同文件 |
| `reasons`（判级理由数组 vs `gateLevel()` 的返回值） | 账本字段改名 `levelReasons`；**函数返回值不动**（那是 API） |
| `status`（假设 / 目标 / 事件三套值域） | 三套值域各自写死在字典里，同一文件内不混用 |

另外两条：宿主塞在文本开头的 `[cwd: resolvedFrom=…]` 前缀（91 字符）不再挤掉命令开头
（先剥前缀再截断）；`writeAtomic` 的临时文件写完即清，陈旧的（上次进程被杀留下的）顺手扫掉。

### 工具观测账本（第 37 轮）

`tools.json` 记的是**统计**（这个工具在这里好不好用），不是账本真相。两件事因此要成立：

**① 名字白名单。** 宿主送来的 `execution.name` 是任意文本 —— 实测有一条 **613 字符的 assistant 消息**
被当成工具调用记进了账本。不合法的名字（形状不匹配 `[A-Za-z0-9_.-]{1,64}`）**不进 `entries`**，
只记 `ignoredCount` + 清洗过的样本（别的字符换 `·`、截断 80）。否则每来一条消息就多一个键，账本无界。

**② 写盘节流，内存是真源。** 修复前每次工具调用都要把 46 KB 的 `tools.json` 全量读一遍 + 全量写一遍
（**16.461 ms/次**同步阻塞宿主，历史 14066 次调用 ≈ 1.31 GB 写放大）。现在：
读走内存缓存（面板 5 秒轮询零写盘、且总是最新），写每 **20 次**或每 **5 秒**落盘一次，
维护点强制 flush。实测 **16.461 ms → 0.897 ms**，写放大降到 1/20。

代价说清楚：进程猝死会丢最近 ≤20 次**观测统计**（闸门与证据账本**没丢**）；
**CLI 是另一个进程**，读的是磁盘 ⇒ 最多滞后 5 秒。

**③ 耗时列（第 46 轮）。** 之前这条账本只有「调用了几次、成全了几次、怎么坏的」，用户问
「哪个工具慢」时一个字都答不出来。现在每条 entry 多三个字段：`lastMs`、`maxMs`（单值单调不减）、
`durations`（最近 20 次，**有界**），`renderCatalog` 多一列「中位耗时」。

取**中位数**而不是均值：一次 30 秒的卡顿会把均值拉到没有参考价值，中位数不受它影响。
取不到样本时显示 `—`，不是 `0`（「没观测到」和「耗时 0 毫秒」是两件事）。

取值链是 `tools/pre-execute` 记起点 → `tools/result` 结算 —— 这两个钩子本来就在挂，
**没有新挂 `tools/execute`**。它是工具执行的 around-dispatch waterfall，签名写错会让所有工具调用
一起挂掉（本插件对这个钩子的既有态度是「宁可少一个字段，不拿 11 个工具去冒风险」）。
配对用 `callId`，表满 200 条丢最旧的，避免长会话里无界增长。

---

## 配置

写在 profile 的 `cordis.patch.yml`，或直接改 `<stateDir>/config.json`（**config.json 优先**，否则每次重启都会把开关按回去）。

| 键 | 默认 | 含义 |
|---|---|---|
| `enabled` | `true` | 总开关 |
| `stateDir` | `""` | 空 = 包目录 `.state` |
| `gateEnabled` | `true` | 闸门开关（不影响观测与统计）。工具注册失败时自动降级为 `false` |
| `hardAfter` | `3` | 同类失败累计几次进入 hard（hard 后只拦**重复同一工具**） |
| `maxOpen` | `3` | 同时几条未决假设就不再新建（超出记 `suppressed`）；同时构成 hard 判定条件 |
| `reportEvery` | `25` | 每 N 次工具调用强制一次进度汇报（`0`=关） |
| `stallAfter` | `20` | 连续 N 次只读无产出判定停滞 |
| `injectEnabled` | `true` | 是否在 `agent/pre-step` 注入提醒 |
| `maxInjectPerStep` | `2` | 单步最多注入几条 |
| `allowFirstAnchorWithoutLinks` | `true` | 空库时允许第一条锚点无关联 |
| `audit` | `true` | 每次闸门判定写 `gates.jsonl` |

---

## 命令行（不依赖宿主、不经过模型）

宿主没起来、或者想直接在 shell 里看状态时用这条路径。零依赖，以只读为主。

```powershell
cd C:\Users\SGY666\Desktop\Note11Tpro\work\dsh-autonomy
node bin/autonomy.mjs status                  # 总览（默认命令）
node bin/autonomy.mjs pending                 # 未决假设 + 原始输出片段
node bin/autonomy.mjs anchors                 # 全部锚点（触发词/关联/反证条件）
node bin/autonomy.mjs anchors render          # 渲染 Markdown（落 kb/ANCHORS.generated.md）
node bin/autonomy.mjs resolve H-003 refuted "第 2 个样本换 root 配额成功，见 TIMELINE 19:20"
node bin/autonomy.mjs mark-evidence call_eb6218c5e09e4c67a9abf946 A-130   # 给某次 L2 调用补凭据（自检报「缺证据」时用；这个入口 2026-12-01 才补上，之前自检建议的 autonomy_mark_evidence 并不存在）
node bin/autonomy.mjs kpi                     # 结论保真度（不是 token 用量）
node bin/autonomy.mjs tools                   # 工具可用性（含 suspect-unusable 判定）
node bin/autonomy.mjs pinned                  # 不许压缩的约束清单
node bin/autonomy.mjs kb                      # 知识库域 + 约束
node bin/autonomy.mjs panel                   # 面板地址（宿主 webServer 上的只读 HTML）
node bin/autonomy.mjs dir                     # 状态目录体积
node bin/autonomy.mjs import ..\refs\ANCHORS.md   # 把 Markdown 锚点库整份导入（幂等）
node bin/autonomy.mjs export ..\refs\ANCHORS.export.md  # 反向导出成同样的 Markdown
node bin/autonomy.mjs anchors contradictions  # 冲突候选：同标题 fact 差异大 / 共享 ≥2 触发词
node bin/autonomy.mjs anchors refs A-001      # 入边：撒手之前先看清谁会跟着失效
node bin/autonomy.mjs triage [--apply]        # 分诊：同一工具之后跑通过的那些假设可以关（默认干跑）
node bin/autonomy.mjs audit                   # 自检逐项巡检：L2 欠账 / 挂太久 / 孤立锚点 / 冷锚点 / 召回噪声…（别名 `selfaudit`）
node bin/autonomy.mjs review                  # 放弃复核：abandoned 里「后来其实能用」的
node bin/autonomy.mjs report [--out f.md]     # 交接报告七节，纯读现算
node bin/autonomy.mjs pack export f.json      # 可移植包：只收结论（锚点/知识库/教训），不收流水账
node bin/autonomy.mjs pack import f.json      # 导入（默认干跑；--apply 才写，本地优先、只追加不覆盖）
node bin/autonomy.mjs uptime                  # 运行跨度：事件跨度 / 注册快照 / 工具齐全度四档判定
node bin/autonomy.mjs archive [gates|evidenceLedger|pending|all] [all]
                                           # 查归档里的历史行（第 36 轮：归档原本只写不读，「仍然可查」是假承诺）
                                           # 面板/CLI 的数字只算活动窗口，归档里的行在这里才查得到

> **发布包为什么带 `test/`**：Release 里的 zip 含 `test/` 全量（不排除，占了条目的一半左右），不是漏了排除 ——
> 包内要能跑 `npm run verify`。只带 `lib/` 的包用户拿到手只能读、无法自证，出了问题只能回来信我。
> `package.json` 的 `files` 白名单（不含 `test`）是给 `npm publish` 用的，两者不同：安装场景不需要测试，离线自验需要。
# 通用选项：--state <目录>    --json    --out <文件>
```

> **`--json` 支持哪些命令**（第 29 轮实测 + 守卫 `test/cli-json.test.mjs`）：只读命令全部支持 —— status / anchors / pending / uptime / report / audit / selfaudit / review / triage / tools / kpi / kb / pinned / panel / dir。写操作与需要子命令的（resolve / mark-evidence / import / export / pack）不提供 `--json`，它们的结果直接是人读文本。
> 以前帮助里只写「--json 机器可读输出」，实测 19 个命令里有 9 个不给 JSON —— 承诺存在却不兑现，比没有承诺更坏：脚本作者按帮助写 `kpi --json`，拿到的是一句中文句子，只能去解析句子或当成静默失败。

> **人跑 `kb` / `pinned` 命令会刷新 `kb/PINNED.md`**（那是给压缩器读的缓存文件）；`status --json`、HTTP `/state`、HTML/React 面板等状态快照走 `buildState(persist:false)`，**只读不写盘**。发布脚本会把 junction 源包版本同步到发布版本，避免真宿主显示旧版本号。

`--state` 不给时走与插件**完全相同**的解析路径（`config.stateDir` → `DSH_AUTONOMY_STATE` → 包内 `.state/`），所以 CLI 与插件看到的永远是同一份数据。

**在 Windows 上要把输出存成文件，用 `--out`，不要用 `>`。**

```powershell
node bin/autonomy.mjs status --json --out ..\tmp\status.json   # 对：CLI 自己按 UTF-8 写盘
node bin/autonomy.mjs status --json > ..\tmp\status.json       # 错：PowerShell 会写成 UTF-16LE
```

实测依据：`>` 版的前 8 字节是 `ff fe 7b 00`（UTF-16LE + BOM），下游 `JSON.parse` 报 `Unexpected token '\uFFFD'`；`--out` 版是 `7b 0a 20 20 22 73 74 61`（UTF-8 无 BOM），直接可解析。责任方是 PowerShell 的 `>`（走 `Out-File`，先解码再按 UTF-16LE 编码），不是 CLI —— cmd 的 `>>` 是原始字节透传，所以 `.bat` 里记日志没问题。

## 内嵌控制台（左侧边栏「小智」+ 完整页面 + 详情卡）

> **改名记录（2026-11-30）**：显示名由「智囊」改为「小智」。起因是用户两次反馈侧栏那个名字「看着像繁体字」——
> 放大截图对比后确认字体与「免费搜索」「记忆系统」完全一致，真正的原因是「囊」字 22 画，在 18px 高的侧栏行里糊成一团。
> 包名 `dsh-autonomy`、路由 `/dsh-autonomy/api/state`、目录名一律不变（改名只动用户看到的标签）。

显示名 **「小智」**（包名 `dsh-autonomy` 不变，改名只动用户看到的标签）。`lib/client.js` 是宿主 web 客户端的 bundle 载荷，注册**三个槽**：

| 槽位 | 贡献 | 点开后 |
|---|---|---|
| `sidebar.panellist`（order 30） | 左侧栏 18×18 小灯泡图标，`label: () => "小智"`（**必须是函数**，传字符串会让宿主整份菜单崩） | — |
| `main`（key 为包名） | `AutonomyPage` 完整页面 | 页头徽章 → 六张概览卡 → 五个折叠分区（目标栈 / 未决假设 / 工具可用性 / L2 / 不可压约束）→ 来源页脚 |
| `plugins.detail.section`（order 60） | 本插件详情页的只读状态卡，排在 dsh-ops 诊断卡之后 | — |

分区用原生 `<details>` 折叠，**不是按钮**——遵守「只读，不给按钮」纪律。三份界面（侧栏页、详情卡、HTTP 控制台）共用 `derive()` 抽出的同一份数字，一个系统对同一问题只给一个答案（A-DSH98）。

它显示：工具注册结果（11 个 / 失败几个）、闸门开关、未决假设数、锚点数、**结论保真度**（只认硬覆盖；没凭据的标称覆盖单独标「另有 N 条」并进 `claimedButWeak`，不四舍五入掉）、L2 待补证据数、未决假设列表（含 `id [tool/outcome]` 与 blocked 原因）、疑似不可用的工具（≥3 次全失败）、目标栈与下一步、不可压约束、状态目录与更新时间。5 秒自动刷新，标签页不可见时不拉。

四条面板纪律（和 `lib/panel.js` 一致）：**不知道就显示 `—` 绝不显示 0**；读失败必须看得见（错误条在最上面，且不保留旧数据冒充当前）；每条结论能追到凭什么；**只读，不给按钮**（一次误点就能改掉闸门状态）。

契约全部取自 `dsh-free-search` / `dsh-ops` 的源码实证（载荷形状、`exports{name,inject,apply}`、`slots.inject`+`slots.register` 签名、组件 `props{subject,t,api,plugins}`）。侧栏 `sidebar.panellist` + `main` 两槽的写法照 `dsh-free-search/lib/client.js`（`label: () => panelLabel()`、完整页注册到 `main`），详情卡沿用 `dsh-ops`；其中一条关键守卫写在详情卡组件第一行：`if (subject?.pkg?.name !== "dsh-autonomy") return null` —— 槽位对**每一个**详情页都挂载，不守卫就会把卡片画到别人的插件上（dsh-ops 源码注释里的原话）。

> 改这个文件后**必须重启宿主**才会生效（A-DSH62：改源码 ≠ 改运行中的插件），且客户端 bundle 由浏览器加载，刷新页面未必够。

### 装在真宿主里之后：什么改动需要重启，怎么确认它真的生效（第 42/45 轮实测）

这一节回答的是运维问题，不是开发问题：**代码写对了，运行中的实例却没换过来**，症状和「写错了」完全一样（面板显示旧版本号、`/state` 里没有新字段）。三轮真机事故（第 41 轮无 `cacheHealth`、第 42 轮 `/panel` 报 0.3.45、第 43 轮 partial 发布把未上线版本写进源包）都出自这一族。

| 改动位置 | 生效方式 | 不生效的表现 |
|---|---|---|
| `lib/client.js`（渲染层、侧栏槽位） | 刷新页面即可；宿主重新加载 client bundle 时自动换 | 页面渲染的是旧组件，`/dsh-autonomy/api/panel` 或 bundle 里搜不到新文案 |
| `lib/index.js` 与 `lib/core/*`（Host 半部、HTTP 路由、`buildState`） | **必须让宿主重新求值入口模块**（重启进程，或 `plugin_manager` 对 `include:autonomy` 做一次 `enabled:false→true` 的 reload） | `/dsh-autonomy/api/state` 返回的字段少一个，或 `<panel>` 里没有新代码 |
| `scripts/*.mjs`（发布/迁移/轮换工具） | 下次执行即生效，不涉及宿主 | —— |
| `package.json` 的 `version` | 只在下次启动/`readVersion()` 时被读 | 面板页脚版本号与源包不一致 |

三条判据，任选其一即可确认「换过来的确实是新代码」，不要凭感觉：

```bash
# 1) 运行态字段（最硬的证据：字段存在说明入口模块重新求值过）
node -e "fetch('http://127.0.0.1:52326/dsh-autonomy/api/state').then(r=>r.json()).then(s=>console.log('cacheHealth', Boolean(s.cacheHealth), 'anchors', s.anchorCount))"
# 2) 运行态版本（junction 安装时读的是源码 package.json）
node -e "fetch('http://127.0.0.1:52326/dsh-autonomy/api/panel').then(r=>r.text()).then(t=>console.log((t.match(/v?0\.3\.\d+/g)||[])[0]))"
# 3) 静态对照：磁盘文件已经是新的吗（用来区分「没写好」和「没换过来」）
node -p "require('./lib/core/state.js') && 'disk-ok'"
```

安装形态也会影响版本号的可信度：本机 profile 里 `node_modules/dsh-autonomy` 是指向工作源码的 **Windows Junction**（A-182），所以宿主的 `readVersion()` 读到的是**源码目录**的 `package.json`，而不是发布副本的版本。为此发布脚本在 `stage === "released"` 之后会显式把版本同步回源包（`syncSourcePackageVersion`），失败发布（`released-partial`）则**不得**同步 —— 否则真宿主会显示一个根本没上线的版本号（第 43 轮缺陷，`test/release-atomicity.test.mjs` 2 条守着）。

### 配色必须跟随宿主主题（2026-11-29 真机事故）

第一版把颜色按深色主题写死（`#e5e7eb` 文字 + `rgba(255,255,255,0.028)` 卡片底）。宿主切到浅色主题后，面板变成**白底白字**：六张卡的数据一个不少，人却几乎看不见。数据正确 ≠ 界面可用。

现在 `lib/client.js` 的 `T` 表把文字、背景、边框、圆角、字体全部映射到宿主的 `--dsw-*` 设计令牌（`--dsw-alias-label-primary` / `--dsw-alias-bg-layer-1` / `--dsw-alias-border-l2` / `--dsw-radius-md` / `--dsw-font-mono`…），每项都带回退值，因此宿主没定义时也不会掉成不可读。

令牌名不是猜的，有两条实证：宿主自己的 `assets/index-*.css` 里就在用它们（`background:var(--dsw-alias-bg-layer-1)`、`color:var(--dsw-alias-label-primary)` 等 110 个 `--dsw-*`；同文件还用 `light-dark()` 做深/浅切换），第三方插件 `dsh-better-sidebar` 也引用同一批。

三条静态契约把它钉住（`test/client.test.mjs`）：令牌表之外不允许出现任何写死的 6 位 hex；令牌表之外也不允许写死 `rgb()`/`rgba()`（hex 挡住了、`rgba()` 能溜过去——审查时就抓到卡片阴影写死深墨值，浅色主题看不出问题、深色主题下卡片糊成一片）；`T` 的每一项都必须以 `var(--dsw-` 开头。独立控制台（`lib/panel.js`）同理：深色仍是默认，另加 `@media (prefers-color-scheme:light)` 覆盖，状态色与代码块底色全部提成变量（`test/panel-theme.test.mjs`）。

### 界面重设计（2026-11-29）

重来一遍不是因为旧版难看，而是旧版**没有体积**：卡片只有 1px 边框、没有底色，六张卡在浅色主题下糊成一片网格，眼睛找不到分组边界。这一版改的是层次，不是贴图。

- **卡片 = 底色 + 边框 + 极轻投影**三件套（`bg-layer-2` + `border-l1` + `color-mix` 阴影）。只留边框，浅色下就是一片网格线。
- **六张指标卡用 `flex-wrap` 而不是 6 列 grid**：固定列数在窄侧栏下会剩一张孤卡吊在下一行，`flex: 1 1 150px` 会自己找平衡。
- **数字用 mono + `tabular-nums` + 26px**：5 秒轮询会让数字跳动，等宽数列才是稳的；比例数字（保真度）自带 `%`，不另外拼单位。
- **折叠用原生 `<details>`，左侧配 3px 语义色竖条**：不给按钮是纪律（一次误点能改掉闸门状态），竖条只用来区分「有事」和「没事」——绿=正常、橙=待补、灰=中性。
- **工具名 pill 固定 `minWidth: 138`**：让「调用次数/成功率/判定」三列对齐，一眼能纵向扫下来。
- **强调色不自己造**：宿主没有 info/accent 主色令牌，自造一个蓝就得再配一个深色主题专用的亮蓝，两套值迟早有一处对不上（A-086）。改走中性强调 + 语义色只在真有问题时出现 —— 颜色带信息，比颜色好看更重要。

**滚动与「分区只剩标题」是同一个病**：`CSS.page` 是 `display: flex; flex-direction: column`，子项默认 `flex-shrink: 1`。内容一超高，每个分区就被压扁，`<details>` 的 `overflow: hidden` 再把里面的列表裁掉 —— 界面上只剩五个标题，看着像「没有数据」，而且**永远不需要滚动**。只补 `overflowY: auto` 是治不好的，必须给 `head`/`grid`/`details`/`foot` 四个直接子项钉 `flexShrink: 0`。两条都钉了测试。

### 界面第二版（2026-12-01）：把「沉默」也算成一种错误

上一版解决「看不见」，这一版解决「看见了但被误导」。四处是同一类问题：界面没有撒谎，只是没说完整。

- **截断必须自报**：目标栈只画最近 12 条、未决假设 15 条、工具 24 条。现在每个分区顶部会写「共 N 个目标，这里只画最近 12 条（完整清单在 CLI）」。不写这句，用户会以为库里就这么几条。
- **空库要说人话**：全新安装时一条锚点、一次闸门判定都没有，六张卡全是 0 / —。这时顶部出现一条说明（「这不是坏了，用几轮就会长出来；这里不会预填示例数据」），而不是让人对着六个 0 猜。
- **保真度分母为 0 时**：卡片注释从「硬覆盖 / 不可压」改成「还没有不可压条目，谈不上保真度」—— 原来的注释在解释一个不存在的比值。
- **快照时间转本地并标注**：页脚以前直接贴 `2026-11-30T05:54:01.357Z`，UTC+8 的人会读成五小时前。现在显示本地时间 +「本地时间 · 每 5 秒刷新」，与 CLI 侧 `lib/core/time.js`（存储 UTC、展示本地）同一套说法。

三条都进了测试（`test/client.test.mjs` 27 条）：截断文案、空库文案、ISO 原始串不得出现在界面上。顺带发现假数据一直缺顶层 `anchorCount`/`gateCount`（服务端 `lib/core/state.js:82-83` 给的就是这两个字段），于是卡片上的「—」被当成「0」测过一整轮没人发现 —— **假数据不全，测试测的就是假系统**。

视觉迭代用 Edge headless 截图（`--headless=new --screenshot` + `python -m http.server`），5 轮定稿，深浅两套主题各验一遍，比等宿主重启快得多。

### 界面第三版（2026-12-01）：旧数据不许装作新数据

前两版解决「看不见」和「没说完整」，这一版解决「说的时间是假的」。

- **读取时刻 ≠ 数据时刻**。以前服务端快照里只有一个 `at`，那是**读这份文件的时刻**，不是**底层记录最后一次变化的时刻**。插件三小时没人用时，`at` 每次读都是现在 —— 页脚于是显示一个崭新的时间戳，而数字其实三小时没动过。现在快照多两个字段：`dataAt`（底层 gates/events 里最新的 ts）和 `dataAgeMs`（数据年龄）。空库时两个都是 `null`，不是 0、也不是现在。
- **页脚分成两行**：「读取于 09:42:31（本地时间 · 每 5 秒刷新）」和「数据最新于 09:41:58 · 1 分钟前」。以前只有一个「快照」字样，读起来像「数据是此刻的」。
- **fetch 必须有时间上限**。以前 `fetch` 没有任何超时：宿主一卡住，请求永远 pending，`await` 永不返回，界面就永远停在旧数据上，页脚还写着「每 5 秒刷新」。现在 8 秒超时（AbortController 真掐断请求），超时单独报「读取超时」，不混进普通错误。
- **读失败要说「上一次成功读取是什么时候」**。以前只说「读取状态失败」，用户不知道是刚坏还是坏了半小时。现在失败时一并报出上次成功读取的时刻。
- **数据很久没变时主动说明**。数据超过 10 分钟没变化，页面顶部出现一条说明：「这些数字最后一次变化于 … 前 —— 期间没有新的闸门判定或状态变动（不用插件时就是这样，不是坏了）」。不用插件不是故障，但界面不能假装在动。
- **独立 HTML 控制台不许拿浏览器当前时间冒充数据时间**。`lib/panel.js` 顶部徽章以前写的是 `new Date().toLocaleTimeString()` —— 浏览器此刻，和这份数据毫无关系，却摆在最显眼的位置。现在显示「读取于 / 数据最新于 / 数据年龄」。
- **命令行与工具也报数据时刻**。`autonomy status` 和 `autonomy_state` 工具现在都有一行「数据时刻」，三个入口对同一个问题给同一个答案。

九条新断言在 `test/freshness.test.mjs`：服务端两个时刻不同、空库为 null、events 的时刻更新时要取 events、客户端必须有超时且 fetch 真带 signal、超时文案单列、必须有「上次成功读取」、页脚必须分清两个时刻且不许再出现「快照」字样、必须有 staleHint、panel.js 不许出现 `toLocaleTimeString('zh-CN')`、CLI 与工具都必须报「数据时刻」。

## 验证

```powershell
cd C:\Users\SGY666\Desktop\Note11Tpro\work\dsh-autonomy
npm run verify                      # 全部 74 步：场景 + CLI + 客户端 + 状态目录 + 状态快照 + 冒烟 + fuzz + 并发 + judge + 工具 + 召回 + 合并 + 导入 + 面板 + 面板主题 + 签名表
node test/scenarios/run-all.mjs     # 八个场景，301 条断言
node --test test/cli.test.mjs       # CLI，18 个用例
node --test test/client.test.mjs    # 客户端面板载荷，27 个用例（桩 React + 假 ModuleLoader；三槽 / label 函数 / main 页 / 主题令牌契约 / 滚动与 flexShrink）
node --test test/selfaudit.test.mjs  # 自检口径，22 个用例（可疑干净不算欠账 / 冷锚点只报 warn / 召回噪声看命中·被引用·入边三条 / 纯读不改文件 / 只有 bad 才注入 / 小结必须列出待补项标题）
node --test test/recalllog.test.mjs  # 召回日志回填，7 个用例（写锚点即回填「用上了」/ 幂等 / 只回填最近 400 条窗口 / 脏 id 不污染 / 文件缺失不抛）
node --test test/report.test.mjs     # 交接报告七节齐全 + 纯读不改文件 + 空库不编造「最久一条」+ 与 pending 同口径，6 个用例
node --test test/uptime.test.mjs      # 运行跨度：空库=empty / 不足 1 小时=short / 注册缺工具=unverified，7 个用例
node --test test/state-files.test.mjs # 状态文件坏行巡检：半行 JSON / 非 JSON / 整个文件读不出（EISDIR）都算坏，好行仍要读出来；轮转与改写不许把坏行吃掉，9 个用例
node --test test/time.test.mjs # 时间口径：存储 UTC / 展示本地，源码里再出现「假本地截断」就失败，6 个用例
node --test test/freshness.test.mjs # 数据新鲜度：读取时刻≠数据时刻 / fetch 必须有超时 / 旧数据不许装作新的，9 个用例
node --test test/verify-coverage.test.mjs  # 覆盖守卫：test/ 下每个测试文件都必须在 verify 链里，且链里没有重复步骤，6 个用例
node --test test/gate-observational.test.mjs # 只读判定与自适应降噪，9 个用例（ops_grep 放行 / ops_bash 仍拦 / 未知工具默认放 / isExempt 归一化 / 无假设不拦 / 首次重跑仍拦 / 拦过 2 次降 level / 换命令不受影响 / noiseAfter 可调）
node --test test/contradictions.test.mjs # 同概念不同说法的机械判据，7 个用例（同标题 fact 差异大 / 同标题 fact 一样不报 / 共享 2 词才报 / 已撤不参与 / conflicts 落盘 / 相似度边界）
node --test test/anchor-time.test.mjs # 锚点侧 bi-temporal 与入边索引，8 个用例（validFrom / 左闭右开 / 时刻回放 / supersede 不删行 / 老记录兜底 / 入边查询 / dependents 不落盘 / 失效不等于消失）
node --test test/triage.test.mjs   # 假设分诊与放弃复核，17 个用例（同工具之后成功 ≥1 判可关 / 放弃后成功 ≥3 判可疑 / 只认 abandoned / 工具名两种写法必须归一化 / 静默与存活是两个量）
node --test test/bitemporal.test.mjs # bi-temporal 区间与改判，12 个用例（左闭右开 / 关闭钉住右端 / abandoned 改判留 history）
node --test test/pack.test.mjs  # 可移植包，10 个用例（收全 / ID 重分配 / linksDangling / 幂等 / 冲突不覆盖 / 干跑 / schema 拒绝 / 空段占位符）
node --test test/pinned.test.mjs  # pre-step 不可压约束的跨会话过滤，6 个用例
node --test test/store.test.mjs      # 状态目录解析，6 个用例（对象形式的 stateDir 必须抛错，不许变成 [object Object]）
node --test test/state-cache.test.mjs # 状态快照缓存，2 个用例（TTL 内复用同一份快照；聚合抛错仍返回对象）
node --test test/read-amplification.test.mjs # 读放大守卫，7 个用例（冷读一次 / 热读命中 / 写后立刻读新值 / 跨进程失效 / 隔离副本 / 归档统计缓存 / 源码不许退化）
node --test test/read-staleness.test.mjs # 陈旧读守卫，8 个用例（同戳改写 / 归档同款 / 迁移两分支 / LRU 驱逐 / 超大文件 / 并发边界 / 源码不许退化）
node --test test/write-concurrency.test.mjs # 写侧并发守卫，8 个用例（并发 append / ENOENT 不许空 / rename 不删目标 / 双进程认领 / 双进程回填 / 退出钩子 / 迁移进锁 / 源码不许退化）
node test/smoke-installed.mjs       # 用真 profile 的模块解析冒烟，25 条断言 + 1 条 INFO
node --test test/fuzz-state.test.mjs     # 状态文件损坏 fuzz，28 条
node --test test/concurrency.test.mjs    # 并发读改写，6 条（真的开子进程）
node --test test/judge-matrix.test.mjs   # judge 判定真值表，17 组
node --test test/tools-robust.test.mjs   # 11 个工具 × 9 类垃圾参数，8 条
node --test test/recall-quality.test.mjs # 召回质量（含反向写入顺序对照），8 条
node test/panel-behavior.test.mjs        # 面板前端真执行，43 条
node --test test/panel-theme.test.mjs     # 独立控制台主题契约，4 条（浅色覆盖 / 深色默认 / 状态色走变量）
node --test test/contract.test.mjs        # 对外承诺守卫，7 条（README/design 不许写死自检项数 / 描述与实现同口径 / 建议文本不许混历史 / manifest 的 inject 覆盖实际用到的服务）
node bin/api-report.mjs --check          # docs/api.md 与源码签名是否一致（160 个导出）
npm run verify-host                 # 宿主是否真的加载了本插件（看磁盘痕迹 + 源码是否比进程新）
npm run install -- --check          # profile 登记体检查（不写盘）
```

`run-all.mjs` 覆盖：
- **s1（38）**：全 0 输出是否被判成假象、**不可逆命令是否被拦 / 普通写文件是否必须放行**、同工具换样本是否仍放行、证据不足是否被拒、pre-step 注入结构是否合法、同 turn 是否重复注入、上游 cancel 是否被覆盖、**「不可压缩约束」是否由磁盘重新注入（不依赖对话历史）**、**失败证据是否被登记成不可重跑**、**宿主 `value` 包装与标量返回值是否仍被正确分类**
- **s2（35）**：软闸门放行换样本、同指纹聚合、`maxOpen` 达成后仍拦不可逆、锚点 links 校验、`verified` 缺 evidence 被拒、三次全失败判 `suspect-unusable`、**hard 阶段观测型工具仍然放行**、**能力清单发现是否只认可信来源**（`toolbox` 的输出会被解析成 jadx / MCP 工具名，同一段噪声从 `read` 出来不许登记）
- **s3（43）**：`__rb_erase_augmented` 两笔 store 顺序约束是否被判不可压、失败证据是否不可压、KPI 是否只报保真度不报 token、写锚点后 covered 是否上升、`PINNED.md` 是否落盘、知识库是否拒绝不存在的 anchorId、**`autonomy_context judge` 不传 outcome 时是否自动判结果类别、判级是否真的给出**（`conflictsWithBelief` / `dd of=/dev/mem` → L2，L0 明说「不必留证据」）
- **s4（51）**：目标栈的写入/校验/流转（title 太短、blocked 缺原因、非法 status、done 后仍可追溯）、**进度节拍是否真的注入**（走满 `reportEvery` 步 → `form=progress`，注入后清零，下一轮重新催）、`maxInjectPerStep` 截断、**`/dsh-autonomy/api/state` 路由是否被注册且返回六段数据**、**`registration` 字段：无失败时 `ok.length === 8`、删掉 `registration.json` 后变 `null`（不知道 ≠ 是零）**、**HTML 控制台路由**（`text/html`、`no-store`、只读、带错误条）、无 `webServer` 时是否静默降级、**系统提示段是否无状态**（写入目标后 section 文本不变）
- **s5（19）**：否定性断言闸门 —— 「vendor 的 .so 无法复用」这类话能不能白写（不能：要 ≥3 个样本，或改写成「暂未找到方法」）、拒绝文案是否说出「第二十原则」「EDQUOT」「还差几条」、诚实措辞是否**不需要**样本、样本是否真的落盘（`record.samples` / `negativeClaim`）
- **s6（21）**：L2 证据链 —— 不可逆操作**不拦**（该做），但 `gates.jsonl` 要留下 `kind:"level"` / `level=L2` / `evidenceRef=null` 的欠账；`unresolvedL2` 查得出来、面板与 `pre-step` 摆到眼前（「L2 不是「不许做」」）；带 `sourceCallId` 写锚点即销账、重复销账幂等；普通读操作不留账；`gates.jsonl` 有坏行时统计仍工作
- **s7（62）**：**插件自己制造的那次事故的回归** —— 自己拦下的调用不产生新假设、`read` 不存在的文件不建假设、读取类不跑词面扫描（同一段文字从 `pwsh` 出来仍要判可疑）、**查询类 shell 命令（`Get-Content`/`Select-String`/`Test-Path`）的输出算数据**（带写入重定向时仍扫词）、**自报告命令（`npm run verify` 退出码 0）不判可疑**（普通 `node x.mjs` 输出同样文字仍判）、超出 `maxOpen` 记 `suppressed` 而不是继续新建、**会话之间互不牵连**、hard 之后观测型工具全放行、8 个工具全注册失败时闸门自动降级为不拦、**有未决假设时 `edit` 放行**（事故里正是它被锁死，连修复都做不了）、**F8e 跨边界命令**（`wsl.exe`/`adb.exe` 输出里的 `errno=13 (Permission denied)` 是被测设备的返回值，不判可疑，但必须在 `gates.jsonl` 留 `kind=exempt` 痕迹；`wsl.exe` 只作为参数出现时仍判）、**F8f 真机工具名**（`ops_inspect_local_file` / `ops_bash` 的查询类调用必须和无前缀名同判 —— 原先按字面量比名字，真机上豁免一条都没生效）
- **s8（32）**：有界增长与四个配置键 —— `rotateJsonl` 轮转后「归档 + 主文件 = 原始行数」（一条都不许丢）、`compactPending` **open 一条都不动**（只归档已关闭）、`autonomy_scan tool=` 报某个工具的失败原文、`COMPRESSION_POLICY` 单一真源、`stallAfter`/`injectEnabled`/`audit`/`allowFirstAnchorWithoutLinks` 四个配置键真的生效（`stallAfter=2` 时第 3 次只读就报停滞）

`s5` 补的是前四个够不到的一层：s1/s2/s3 都在拦**工具输出**，而事故 1 发生在**模型的结论措辞**里。`judge.js` 看得见 `0000000000000000`，看不见「这条路不成立」—— 所以闸门必须落在 `anchors.writeAnchor()` 的硬校验上：否定性措辞要么带 3 个样本，要么写「暂未找到方法（试过 X、Y）」。两条路都通，只是「不成立」不再免费。

`s4` 是覆盖审计的产物：之前 `autonomy_goal` 与 `webServer` 在测试里出现 **0 次**，模块 7 的主接口没被断言过。写它时立刻抓到一个真缺陷：`reportEvery=3` 被 `Math.max(5, …)` 静默抬到 5 —— 配置写了但不生效，且没有任何提示。已改为精确执行。

### 一次快照 = 一次只读（第 47 轮）

`buildState()` 会读同一份账本好几遍（triage 读 evidenceLedger、自检读 recallHits、各模块读 gates）。
只要文件在这几次读之间被写一下，同一份快照里就会出现两个时刻的数字 —— 面板「闸门 40 次」与自检「41 次」并存，
各自都对、合起来是错的，而且不报错。现在整个快照包在 `withReadSnapshot()` 窗口里：窗口内每份账本只读一次，
`mtime` 变不变都不影响，答案永远是同一份字节；窗口外的读取仍然读最新内容。

```bash
node --test test/snapshot-read.test.mjs   # 6 条：窗口内不变 / 窗口外更新 / 嵌套复用 / 副本隔离 / 空账本一致
```

同轮还补了同源的一处：面板上那行「可能冲突的锚点 N 对」由 `consistency()` 计算，它原本没有排除
已被 `supersede` 的锚点 —— 于是撤掉的结论还在被指认矛盾，我据此误判过好几轮。现在它和另外四处一样
先过滤 `validUntil`，冲突数 8 → 0。

### 变异测试：守卫自己也会撒谎（第 46 轮）

verify 链里有一大半是「读源码 → 断言某个字符串/结构在」。这类守卫的失效模式不是变红，
而是**永远绿**：代码被改坏了，它照样通过。项目里已经踩过两次同源事故 ——
第 38 轮远端复核唯一的 FAIL 是把 `store.js:27` 注释里的旧写法当成实现；
第 40 轮「原子写不许删目标」那条把注释里的 `fs.rmSync(file)` 当成实现在删。

`test/guard-vacuity.test.mjs` 用变异测试把这件事变成可测量：

- 每条硬编码变异体都写清「为什么、在哪个文件、把什么换成什么、应归哪个守卫管」；
  例如 `fs.fsyncSync(fd);` → 注释、`stamp = mtime:size:ctime:ino` → 只留 `mtime:size`、
  `confirmed` 的样本门槛 `< 6` → `< 1`、白名单里删掉 `"supersede"`。
- 流程：整包逐项复制到 `.test-tmp/vacuity/<id>` → 注入一处变异 → 跑对应守卫 → **必须 exit≠0**。
  未变异的副本先跑一遍作基线，否则红可能是环境问题。
- 指标 `MKR = killed / total`，当前 **33/33**（空洞率 0）。挂在 verify 链里，红了就是有守卫在空转。
  每个变异体必须交代来历（`anchorId` 或「第 N 轮修了什么」），且每条 trap 锚点必须有归属：变异体钉住，或在 `test/fixtures/vacuity-decisions.mjs` 写明为什么构造不出变异体（50 条），`node bin/vacuity-candidates.mjs` 会把「有 trap 锚点但没变异体守护」的缺口列出来（候选数不写死在文档里 —— 每加一条变异体就要改一次文档，是自身制造漂移）。

**这套东西第一版给出了 10/10 全绿 —— 而那是假的。** 单点探针发现 `no-fsync` 那条
`COPY_HAS_MUTANT true / COPY_HAS_FSYNC false` 但守卫仍然 6/6 通过。继续追下去才发现更深的一层：
在 `node --test` 里再 spawn `node --test`，子进程退出码**恒为 0**（连故意 `throw` 的探针测试都返 0）。
原因是继承了 `NODE_TEST_CONTEXT` 之外的 `NODE_CHANNEL_FD` / `NODE_CHANNEL_SERIALIZATION_MODE` /
`NODE_UNIQUE_ID`，子进程把自己当成某个父进程的 IPC 子进程。四组环境变体实测：
`raw → GREEN(bad)`、`noTestCtx → GREEN(bad)`、`stripped → RED 1`、`minimal → RED 1`。

所以套件里加了一条比 MKR 更重要的自检：**复制包后写一个必然抛错的探针测试，跑它必须变红**。
通道坏了会给出「10/10 全绿」，看起来像守卫很好 —— 这本身就是项目最怕的那种假象。

真实基线是 6/10。剩下 4 条空洞各有各的成因，都已修：

| 空洞 | 为什么守卫看不见 | 修法 |
|---|---|---|
| `no-fsync` | 守卫数的是 `writeStats.fsyncCalls += 1`，而它在 `fs.fsyncSync(fd)` 之后同一 try 块里 —— **计数是自报的**，删掉 fsync 计数照增 | 测试里 patch `fs.fsyncSync` 拿 spy 证据，断言真被调用过 |
| `no-size-check` | 没有用例能造出「落盘字节不等于入参」 | patch `fs.writeSync` 故意只写一半，断言抛 `/原子写校验失败/` |
| `catalog-cache-always-hit` | 原用例只在同一进程里改内存，没从外部改写 `tools.json` | 外部改写后再 `loadCatalog`，必须读到新值 |
| `no-shard-filter` | 变异落在 `factConflicts`，配的守卫是 `associationsFor` 那条 —— **变异体与守卫不匹配** | 改配 `test/contradictions.test.mjs` |

四条都是「判据 ≠ 行为」的同一个病：**「测试通过」不是证据，「把代码改坏它还能红」才是。**

### 召回准不准是另一个问题

上面所有场景都只证明「能召回」，没有一条证明「召回的准」。2026-11-29 补了 `test/recall-quality.test.mjs`：20 条锚点、10 个查询、反向写入顺序对照、无关查询、domain 过滤。

- 旧实现 Top-1 **5/10**：触发器命中就完全不看文本，退路又要求整个查询串是某个 fact 的连续子串（真实问法几乎不可能）。
- 改成三路加权（触发器 1.0 / 标题 0.35 / 事实 0.15 / 扩散 0.4×base）+ 中文 2-gram 滑窗之后 **8/10**。
- 顺带修掉两个「同一份数据不同答案」的缺陷：tiebreak 用 id（id 按写入顺序发放）改成用标题；图扩散「边走边写 + 已激活就跳过」改成「每跳先收集全部入边、取最大 base」，实测中心锚点曾拿到 1.40 与 0.54。
- 天花板写成了断言：无 embedding 就没有同义能力，`open → maxOpen` 这类仍会漏。`KNOWN_MISSES` 里那一条将来修好了会让测试变红，逼着更新认知，而不是悄悄变成永远绿的噪声。

`s6` 是第二次覆盖审计的产物，抓法更狠：grep 的不是测试文件，而是**调用点**。`gateLevel()` 早就在 `lib/index.js:31` 被 import，然后整个仓库再没有第二处引用 —— L0/L1/L2 判级整整一个版本都是装饰。同一个病还查出 `associationsFor()`（模块 5 主动联想器）零调用、`tools.js` 自己手搓了一遍同样的评分。三处都已接上：判级进 `captureResult` 并落欠账、候选关联改走 `associationsFor` 并输出冲突提示、`classifyResult`/`gateLevel` 接到 `autonomy_context judge`。

**零调用有两种命运**：该删的死代码，与该接但忘了接的。区分办法只有一个 —— 问「这个能力有人需要吗」。

`verify-host.mjs` 的判据是**只有真宿主才会写的磁盘痕迹**：`steps.json` 的 `count` 只在 `tools/pre-execute` 被真实调用时增长（CLI 不 tick、测试用临时目录）。它还对比「宿主进程启动时间」与「profile 安装时间」—— 安装晚于进程启动时，直接判定 `not-loaded-needs-restart`，不用猜。

查进程启动时间这一步本身踩过两个环境坑：`spawnSync pwsh ENOENT`（`pwsh` 不在 PATH 里）与 `spawnSync powershell ETIMEDOUT`（5.1 冷启动在沙箱里能超过 12 秒）。所以候选表是「`pwsh` → `pwsh.exe` → 绝对路径的 `powershell.exe` → `powershell.exe` → `powershell`」，5.1 给 30 秒超时。全都拿不到时返回 `unclear` —— 探测失败从不被写成「未加载」或「已加载」。

`smoke-installed.mjs` 用 `createRequire(profile/package.json)` → `require.resolve("dsh-autonomy")` 走真实解析，断言 `export const name` / `apply` / `loadConfig` / 全部工具都注册成功 / section / 全部钩子 / patch 行。它抓到过一个本地测试永远抓不到的缺陷：插件没有导出 `name`。后来又加了七条**形状**断言（`output.schema` + 可调用的 `output.render`、`parameters.type === "object"` 且有 `properties`、工具名符合宿主命名规则、`description` 不空、`execute` 是函数、`render({}, "hello")` 返回 `[{type:"text",text:"hello"}]`、`render({}, null)` 返回空串），因为假 `ctx.register` 什么都不校验 —— **替身太宽容等于没测**。它**不再**断言「profile bundles 里有我」—— 装上了和启用了是两件事，把它写成断言会让「安全禁用」表现为「安装坏了」，所以那一条只以 `[INFO]` 输出。

---

## 真宿主里出过一次事故（2026-11-28）

装进 profile、用户重启后，插件**把自己和整个会话锁死了**：`tools/pre-execute` 被真实调用 28 次（加载确认成功），随后 `gates.jsonl` 里出现连续 27 条 `cancel`，`hypotheses.jsonl` 从 3 条涨到 22 条，用户报告「其他对话里出现大量工具调用的报错」。唯一能降 open 的 `autonomy_resolve` 恰好也在被拦的名单里，最终靠用户手动删掉 profile 里 `dsh.profile.bundles` 的一行才恢复。

九个缺陷（F1–F9）全在代码里，前六个测试场景一个都没能发现 —— **因为它们只测「拦住没有」，没测「拦住之后还能不能活」**。原设计「有未决假设就拦住一切推进」在真宿主里不是纪律，是死锁：

| 想法 | 真宿主里的后果 | 现在 |
|---|---|---|
| 有未决假设就别推进 | 什么都不能做 | 只拦**不可逆**操作 |
| hard 之后全部收紧 | 连 `acp_status`/`skill`/`toolbox` 都进不去 | 只拦**重复同一工具**，只读永远放行 |
| 拦下的调用算一次失败 | 拦一次 → 多一条假设 → 更紧（自锁） | 自己拦下的不记失败 |
| 上限只控制「多严」 | open 从 3 涨到 18 | 到上限就不新建，记 `suppressed` |
| 失败记录全局共享 | 一个会话坑死所有会话 | 按 `session.id` 隔离 |
| 8 个工具注册失败只 warn | 逃生舱不存在但闸门照常收紧 | 注册失败 → 闸门自动降级为不拦 + error 日志 + 每轮警告 |

完整缺陷表与证据引文见 [`docs/design.md`](docs/design.md) §0.1。回归测试是 `test/scenarios/s7-gate-livelock.mjs`。

**修完 F1–F9 装回去，又冒出第十个（F10）**：8 个工具的定义只写了 `{name, description, parameters, execute}`，而宿主要求每份定义带 `output.schema` + `output.render`。宿主因此**拒收了全部 8 个工具**，插件自己毫无察觉 —— 因为它用的假 `ctx.tools.register` 是恒等收集，从不校验形状，全部断言照样全绿。这是事故 3（把工具链假象当成事实）在一个更隐蔽的层面重演：**测试用的替身太宽容，等于没测**。修法之后烟测补了 7 条**形状**断言，真宿主在 22:36 重启后 `.state/registration.json` 给出 `{"total":8,"ok":[…8 个…],"failed":[]}`，F10 关闭。

现在定义层统一补 `output`，注册结果落盘成 `.state/registration.json`（宿主没有 logs 目录，`logger.warn` 在真机上读不到），冒烟测试也多出七条**形状**断言（`output.render({}, null)` 必须返回空串而不是 `"null"`）。判据不在源码里，只在 `.state/registration.json` 的 `ok` 列表里。

一句话总结：**一个把你锁死的约束不是约束，是故障。** 拦截换来的确定性，不如「每轮提醒 + 不挡路」换来的可住性。第二句：**改源码不等于改运行中的插件** —— 装上之后又改了代码，跑的还是装进去那一刻的版本。

---

## 能力边界（诚实清单）

| 想做的事 | 能做到吗 |
|---|---|
| 拦住不可逆命令（有未决假设时）/ hard 后重复同一工具 | ✅ 硬拦 |
| 每步前把提醒塞进上下文 | ✅ |
| 事后捕获异常结果 | ✅ 但只能观测，**不能改写工具结果** |
| 阻止 turn 结束（真正"永不停止"） | ❌ 已穷举确认：宿主 36 个真实钩子里没有续跑入口，`turn/end` 是 session 事件不是 waterfall |
| 枚举宿主的工具注册表 | ❓ 未确认：`ctx.tools` 只暴露 `register/guard/checkGuards/restrict`。`autonomy_scan action=probe` 会在真宿主上如实回答 |
| 接管上下文压缩 | ❌ 已被 `billion-context` 接管（`compaction-basic` 的 `auto:false` + preset 级 overlay），不该再写第二个 |
| 修改系统提示 / 加 HTTP 路由 | ✅ |
| 把状态卡内嵌进插件详情页 | ✅ 客户端 bundle（`lib/client.js`，`plugins.detail.section`，order 60）。契约取自 dsh-ops 实证；**真机已确认**（2026-11-29 07:46 截图：侧栏「小智」→ 页内六卡 = 锚点 196 / 目标 2 / 未决假设 11 / 闸门拦截 2809，与 `verify-host` 读数一致） |

「永不停止」因此落实为三件可做到底的事：**目标栈落盘**（允许停，但 `blocked` 必须写理由）+ **进度节拍注入**（汇报是插入不是替代）+ **停滞检测**（把"在等"和"在转圈"区分开）。

---

## 与其它插件的关系

- `dsh-mnemon`：管会话记忆与快照注入。本插件管判断纪律，两者都往 `agent/pre-step` 注入，靠 `source.kind` 区分（本插件是 `"dsh-autonomy"`），互不覆盖。
- `billion-context`：管上下文压缩。本插件产出"哪些条目不许压"的判定与清单，未来可接线。
- `dsh-zh-thinking`：管思考语言。两者都在 `tools/pre-execute` / `llm/stream` 层，均遵循"先 `await next()`"。

详细设计与逐模块失效模式见 [`docs/design.md`](docs/design.md)。
