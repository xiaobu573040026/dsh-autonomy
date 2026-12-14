# Changelog

All notable changes to this project will be documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and the project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Archived] — 2026-12-14

仓库进入只读归档（Archived），**不再维护**。最后版本 v0.3.79；此后不再接受 issue / PR，也不再有新版本。归档原因与「哪些结论仍然成立」的清单见 ARCHIVE.md。代码按 MIT 保持可读、可 fork。

## [Unreleased]

## [0.3.79] — 2026-12-06

- 第 50 轮收口九之二（文档）：把「复核脚本自己也会撒谎」写进 docs/design.md 2.45 与复现手册 24 节 —— 三条经实测的陷阱：判据追加在统计行后不计入计数、.ps1 里的中文注释会被 PS 5.1 当 GBK 解码并吞掉后续 Write-Output/exit、中文判据名在 GBK 下静默失配。远端复核从 59 条扩到 66 条，实测 REMOTE_CHECK_PASS=66 FAIL=0。本版只改文档与复核脚本，src 代码与判据未变：71 文件 / 593 用例 / verify 74 步 / 11 工具 / 160 导出；MKR 33/33。

## [0.3.78] — 2026-12-06

- 第 50 轮收口九：第三方冷启动复核抓到三处「说了但没做」——bin/reproduce-run.mjs 的 §5/§7 用 add(..., true, ...) 恒标 OK（一个用来证明结论的脚本有两节永远说真），autonomy_anchor 的 schema 从未声明 reason 而 supersede 分支一直读它，autonomy_resolve 同族缺 reopen/reason。修法：三节改机器判据（分母+作废≈账本行数 ±2 / consistency 项形状 / exitHookRegistered===true）、schema 补三参数、新增 test/schema-params.test.mjs 4 条防「schema 未声明但 execute 在读」。手册八处数字与一条重叠口径关系式（三者相加 525 vs 并集 499）修正；README 与 design 的写死数字换成结构性表述。规模：71 文件 / 593 用例 / verify 74 步 / 11 工具 / 160 导出；MKR 33/33。

## [0.3.77] — 2026-12-06

- 第 50 轮收口八之三：README 的 MKR 数字跟上 33/33（远端复核抓到的唯一真实漂移）。

# 第 50 轮收口八之三（v0.3.77）

- 远端复核 v0.3.76 报 `README mentions MKR 33/33` FAIL —— README:422 仍写 31/31。这是文档漂移，不是功能问题，但远端判据抓到就是抓到。
- 另一条 FAIL 是**判据本身写错**：我要求 `layout-sweep.test.mjs` 里出现 `fresh` 与 `foreign`，而文件里的标识符是 `freshRoot()` 与 `LAYOUT`（中文用例名「新鲜的 .tmp 是别人正在写的」在 PS 5.1 里按 GBK 读会静默失配）。判据改用 ASCII 标识符。
- 规模不变：70 文件 / 589 用例 / verify 73 步 / 160 导出 / MKR 33/33。

## [0.3.76] — 2026-12-06

- 第 50 轮收口八之二：sweepStaleTemps 接进启动路径（此前生产零调用），两路外部审查 19 条 finding 逐条处置（实现侧 9 修 1 边界，规格侧 1 修 1 边界 7 判否）。

# 第 50 轮收口八之二（v0.3.76）

- review-impl F6：`sweepStaleTemps` 生产零调用 —— 函数写好了、有单测，但 `grep -rn sweepStaleTemps lib bin scripts` 只命中定义处与测试。新增 `sweepLayoutTemps(stateRoot)` 覆盖整份 LAYOUT，`ensureLayout` 启动时调用，`sweepStaleTemps` 改为返回清理条数；`test/layout-sweep.test.mjs` 4 条。
- 19 条 finding 处置表进 `docs/design.md` §2.43：判否的 7 条都写了理由，其中三条 P0/P1 建立在「27 451 步真机运行没有相应症状」上，属运行证据而非契约证据，并写明将来什么征兆该回头。
- MKR 31/31 → 33/33（空洞率 0.0%）；70 文件 / 589 用例 / verify 73 步 / 160 导出。

## [0.3.75] — 2026-12-06

- 第 50 轮收口八：只追加时增量续读，工具调用路径上的全量解析 73ms → 4ms（readJsonl 四条判据，任一不成立退回全量）。# …MKR 29/29 → 31/31；verify 72 步 / 69 文件 / 585 用例。

## [0.3.74] — 2026-12-06

- 第 50 轮收口七：并发判据从「猜延时」改成「等报到」；supersedeAnchor 锁内重查（F7）；flushCatalog 写前比对版本戳（F4）。# …MKR 26/26 → 29/29；verify 71 步 / 68 文件 / 581 用例。

## [0.3.73] — 2026-12-06

- 第 50 轮收口六之二：KPI 的细项（byTool / uncovered）与末行解析（tailPartial）跟顶层用同一把尺子。F8：细项漏算错误类别覆盖，面板按工具看覆盖率系统偏低、待补证据里重复出现已认领的行。F9：把「别人 append 到一半」的末行当坏行，面板会报账本坏了——首版做成豁免立刻被 fuzz-state 抓红，改成「照计 + 另标」。MKR 24/24 → 26/26；67 文件 / 577 用例 / verify 70 步。

## [0.3.72] — 2026-12-05

- 第 50 轮收口六：mutateJsonl 的读改写窗口必须让路给并发追加（写前 stat 重检，最多 3 次重做，仍被打断就报错）；新守卫 test/jsonl-race.test.mjs 3 条 + 变异体 mutate-no-size-recheck；MKR 24/24。

## [0.3.71] — 2026-12-05

- 第 50 轮收口五：锁的互斥性质（LOCK_NONCE + 持有者存活判定 + rename 抢占 + 只删自己的锁）、writeAtomic 校验挪到 rename 之前比对 tmp、并发下锚点 id 唯一（withFileLock）；MKR 23/23；新守卫 test/lock-safety.test.mjs；README 的 MKR 数字回填 23/23。

## [0.3.70] — 2026-12-05

- 第 50 轮收口五：锁安全（LOCK_NONCE + 持有者活性检查 + 只删自己的锁）、writeAtomic 字节校验改校验自己的 tmp（并发不再误报）、lock-safety 5 条守卫、MKR 23/23、verify 68 步 / 65 文件 / 568 用例

## [0.3.69] — 2026-12-05

- 第 50 轮收口四：58 条 trap 锚点全部有归属（8 个变异体 + 49 条「为什么构造不出」的判断 + 1 条外部会话）；变异体 20/20 且空洞率 0%；清理失败与测试判定解耦（release-atomicity 每用例独立临时目录）；writeAtomic 的 rename 退避 15ms → 630ms（Windows Defender 持句柄）；64 文件 / 561 用例 / 67 步

## [0.3.68] — 2026-12-05

- 第 50 轮收口三：变异体 17/17（新增 includeClosed 与 isLiveDebt 两条，第三个守卫空洞已补），557 用例，全量 verify 全绿。

## [0.3.67] — 2026-12-05

- 第 50 轮续二：复现手册变命令（bin/reproduce-run.mjs）、变异体候选反查（bin/vacuity-candidates.mjs）、两个真空洞补齐（MKR 12/12 → 15/15）、EPERM 预算抬到 5 秒。

## [0.3.66] — 2026-12-05

- 第 50 轮收口：变异体必须交代来历（每条带 anchorId/anchorNote + 4 条守卫），数据模块移入 test/fixtures 修掉「文档 63 / 实际 62」的计数口径；Windows 句柄延迟释放用 retry 区分瞬时占用；发布脚本跑 verify 前自清 vacuity 残留。66 步 / 63 文件 / 555 用例 / 157 导出

## [0.3.65] — 2026-12-04

- 第 50 轮：结论保真度分母缺陷修掉（3.6% → 32.4%，按错误类别显式覆盖）；变异体必须交代来历（anchorId/anchorNote 两列 + 4 条守卫）；Windows 上 rmSync 的 EPERM 用重试区分瞬时占用；verify 66 步 / 63 文件 / 555 用例 / 157 导出

## [0.3.64] — 2026-12-04

- 第 49 轮补丁：修复并发测试 teardown 删共享 .test-tmp 根导致的 ENOTEMPTY 竞态；新增 tmp-isolation 守卫

## [0.3.63] — 2026-12-04

- 第 48 轮：runtime-readonly 版本死锁正解（纯本地 semver，不联网查 tag）；count-tests fix/check 对称（toolCountXClaims 纯函数 + 行为变异守卫）

## [0.3.62] — 2026-12-03

- 第 47 轮补丁：consistency() 也排除已推翻锚点（同类漏过滤第 5 处），面板「可能冲突的锚点」从 8 对归 0；变异套件 MKR 12/12

## [0.3.61] — 2026-12-03

- 第 47 轮：一次快照只读一遍账本 + 凭据密文缺失不再静默降级

- buildState() 现在整份快照只读一遍账本（withReadSnapshot）。此前一次聚合会重复读同一份
  账本 3–5 遍，文件在这几次读之间被写一下，同一份面板里就会出现「40 次」与「41 次」两个
  时刻的数字，各自都对、合起来是错的，还不报错。
- 新增守卫 test/snapshot-read.test.mjs（6 条）：窗口内改写答案不许变、窗口关闭后必须读到
  新内容、嵌套窗口复用外层、返回行是隔离副本、空账本也进窗口、源码钉。
- 变异套件加第 12 个变异体 snapshot-window-off，MKR 12/12（空洞 0）。通道自检
  [PROBE] passed=false 在位。
- scripts/release.mjs：token.enc 不存在时打印告警（不再静默回落到明文或 gh keyring）；
  注释里把过期的「GCM 失效」改成事实（本机凭据来自 gh CLI keyring，但不能只靠它）。
- 规模：verify 63 步 / 60 个测试文件 / 532 条用例 / 11 个工具 / 150 个导出。

## [0.3.60] — 2026-12-03

- 第 47 轮：一次快照只读一遍账本 + 凭据密文缺失不再静默降级

- buildState() 现在整份快照只读一遍账本（withReadSnapshot）。此前一次聚合会重复读同一份
  账本 3–5 遍，文件在这几次读之间被写一下，同一份面板里就会出现「40 次」与「41 次」两个
  时刻的数字，各自都对、合起来是错的，还不报错。
- 新增守卫 test/snapshot-read.test.mjs（6 条）：窗口内改写答案不许变、窗口关闭后必须读到
  新内容、嵌套窗口复用外层、返回行是隔离副本、空账本也进窗口、源码钉。
- 变异套件加第 12 个变异体 snapshot-window-off，MKR 12/12（空洞 0）。通道自检
  [PROBE] passed=false 在位。
- scripts/release.mjs：token.enc 不存在时打印告警（不再静默回落到明文或 gh keyring）；
  注释里把过期的「GCM 失效」改成事实（本机凭据来自 gh CLI keyring，但不能只靠它）。
- 规模：verify 63 步 / 60 个测试文件 / 532 条用例 / 11 个工具 / 150 个导出。

## [0.3.59] — 2026-12-03

- 第 46 轮收尾：ticker 清理后不许被下次请求复活（startStateTicker 判 disposed），新增行为守卫 test/ticker-lifecycle.test.mjs 与变异体 ticker-resurrect（MKR 11/11）；补 state-schema 的 sampleBound 字段；verify 62 步 / 59 文件 / 526 用例

## [0.3.58] — 2026-12-03

- 第 46 轮：action 白名单与 schema 同源派生（refs/supersede 不再不可达）、writeAtomic 补 fsync 与落盘字节校验、catalog 版本戳换四元组、ticker 清理、否定性断言 3/n 置信上界、merge 追加去重、工具耗时与中位耗时列；新增变异测试套件（MKR 10/10，含嵌套通道自检）

## [0.3.57] — 2026-12-02

- 第45轮：GitHub token 迁到 DPAPI 密文并删除明文；新增 rotate-token 轮换脚本（验活+指纹+原子替换）；README 增补宿主重启/重载判据

## [0.3.56] — 2026-12-02

- 第45轮：GitHub token 迁到 DPAPI 密文（token.enc）；明文 token.json 删除；凭据顺序 GH_TOKEN→token.enc→明文 fallback→GCM

## [0.3.55] — 2026-12-02

- 第43轮：发布 partial 不再提前写源包版本；源包同步只在 stage=released 后

## [0.3.54] — 2026-12-02

- 第42轮：只读状态快照不再写 PINNED.md；发布同步源包版本；真宿主显示发布号

## [0.3.53] — 2026-12-02

- 第41轮：错误传播与面板新鲜度；错误快照不进TTL；面板失败清旧数据；缓存健康度露出

## [0.3.52] — 2026-12-02

- 第40轮：写侧并发与丢数据治理（writeAtomic 不再删目标制造 ENOENT 空窗、readJsonl 认出刚存在账本被删并抛错、markCovered/markRecallUsed 整段进 mutateJsonl 锁、migrateLegacyFiles 进锁、catalog process exit hook 强制 flush）；新增守卫 test/write-concurrency.test.mjs 8 条；verify 51 步/48 文件/471 用例/144 导出

## [0.3.51] — 2026-12-02

- 第39轮：读缓存陈旧读治理（版本戳补 ctimeMs/ino，同 mtime 同尺寸改写不再返回旧值）、archiveStats 同款加固、migrateLegacyFiles 写出口补失效、32MiB 缓存改 LRU 驱逐且超大单文件记 oversized；新增守卫 test/read-staleness.test.mjs 8 条；verify 50 步/47 文件/463 用例/144 导出

## [0.3.50] — 2026-12-02

- 第38轮：面板轮询读放大治理（readJsonl 进程内缓存 mtime+size 版本戳，buildState 连续两次第二次零磁盘读）、archiveStats 文本级统计缓存、LAYOUT.traps 幽灵声明删除；新增守卫 test/read-amplification.test.mjs 7 条；verify 49 步/46 文件/455 用例/144 导出

## [0.3.49] — 2026-12-01

- 第37轮：工具观测账本有界化（内存真源+写盘节流，16.461ms→0.897ms）、工具名白名单拦下 613 字符假工具名、kb 陷阱段改读锚点分片（traps.jsonl 幽灵账本拆除）

## [0.3.48] — 2026-12-01

- 归档可查：新建 lib/core/archive.js 读侧 + 归档文件自己也有上限(ARCHIVE_KEEP=50000，裁剪时记录丢了多少条) + CLI archive 子命令 + 面板页脚说明归档行不在活动窗口的数字里

## [0.3.47] — 2026-12-01

- 第 35 轮：账本字段改名的向前兼容 —— 修 L2 待补证据列表漏读 levelReasons 导致原因静默变空；新增 test/ledger-compat.test.mjs（5 条，含守卫有效性自检）

## [0.3.46] — 2026-12-01

- 第 34 轮：账本语义字典 docs/state-schema.md + 字段多义词改名（open→openHypotheses、reasons→levelReasons）+ 宿主 cwd 前缀不再挤掉命令开头 + 陈旧临时文件自动清理

## [0.3.45] — 2026-12-01

- 第33轮：账本里不许躺着凭据 —— 新增 lib/core/redact.js，落盘层（writeAtomic/appendJsonl/legacy 迁移）与 CLI 导出统一脱敏（GitHub token / Authorization 头 / user:pass@ / ?token= / key=value），仓库路径与时刻保留为证据；lib/ 下除 store.js 外不许直接写文件（新增第 9 条守卫）；.state 里 16 行历史明文已清理

## [0.3.44] — 2026-12-01

- 第32轮：派生值能不能被独立重算 —— 标称覆盖里那批历史标记（账本有 coveredBy、无 coveredVia）其实没记凭据，现在单独报出 legacyRejudged 条数与当前尺子命中的词，面板/CLI/工具三处口径一致

## [0.3.43] — 2026-12-01

- 第31轮：出错时说的是不是人话 —— registration 三态（读到了/读失败/还没读到），panel 不再把没读到写成文件不存在；autonomy_state 新增工具注册小节（宿主拒收工具的唯一现场）；新增 test/error-text.test.mjs 4 条文案守卫

## [0.3.42] — 2026-12-01

- 第30轮：对外承诺审计 —— README/design 的自检描述补上形状异常、不再写死项数；自检建议文本只留命令（历史移进注释）；新增 test/contract.test.mjs 7 条对外承诺守卫

## [0.3.41] — 2026-12-01

- 第29轮：三个出口的同一问题 —— CLI 19 个命令里 9 个不兑现 --json 承诺，kpi/kb/pinned/panel/dir 补上结构化输出；只读命令 kb/pinned 改为 --json 不写盘；面板未决假设标注全部会话口径

## [0.3.40] — 2026-12-01

- 第28轮：发布脚本里 push 只保留一处实现（scripts/push-util.mjs：参数齐 + 5 次重试），失败原因统一走 realError（过滤 SSL warning 噪声）；发布脚本与守卫测试搬进源项目并进 files 白名单

## [0.3.39] — 2026-12-01

- 第27轮：文档里的规模数字改为由脚本计算（bin/count-tests.mjs 唯一口径：node:test 静态数 + 自制 harness 真跑数 + 工具数实读 lib/tools.js），--check 进 verify 链当红灯；修 README 9 处过期数字与 1 处自相矛盾的工具数

## [0.3.38] — 2026-11-30

- 界面第二版：截断必须自报（目标12/假设15/工具24 条要写「共 N 条」）、全新安装给一条说明而不是六个 0、保真度分母为 0 时不再解释一个不存在的比值、页脚快照时间转本地并标注；test/client.test.mjs 27 条（新增截断/空库/ISO 三条）

## [0.3.37] — 2026-11-30

- 第24轮：全新安装（空 .state）三处假话 —— 保真度 0/0 曾显示 100%、audit 曾把空库说成「全部清爽」、review 时间戳仍是 ISO UTC；并补上自检建议里那个根本不存在的 autonomy_mark_evidence（新增 CLI mark-evidence），新增 test/empty-state.test.mjs 4 条

## [0.3.35] — 2026-11-30

- 第23轮：状态里全是 UTC ISO，而展示层 7 处 slice(0,19).replace(T,空格) 把它当本地显示 —— UTC+8 下自检标题把下午 15:31 写成 07:31，跨日差一天，且同一份报告里有的标了 UTC 有的没标。新增 lib/core/time.js 作为时间展示唯一出口（fmtLocalTime / fmtSpan / localZoneLabel），约定存储一律 UTC、展示一律本地并注明；report 与 uptime 的（UTC）改为（本地时间，存储仍是 UTC）；补 test/time.test.mjs 6 条（含源码守卫：lib/ 与 bin/ 再出现假本地截断即失败）。

## [0.3.34] — 2026-11-30

- 第21轮：rotateJsonl 整段进锁、先写新内容再归档、readJsonl 对 ENOENT 重读一次，轮转窗口期不再把有数据读成 0 条。第22轮：readJsonl 额外返回 badLines，rotateJsonl/mutateJsonl 把解析失败的原始行原样搬回文件末尾并报出条数——此前每 5 分钟一次的轮转会把这些坏行从磁盘上永久抹掉，既不报错也不留痕。

## [0.3.33] — 2026-11-30

- 修复完整页白屏：client.js 把 derive() 的局部函数 spanText 裸用（漏 d. 前缀），loading 首帧不走到、数据到达后才抛 ReferenceError，React 卸载整树；已补 ready 态渲染测试（桩加渲染循环）。显示名「智囊」→「小智」（囊字 22 画在 18px 行高糊成一团，字体本身无问题）。侧栏图标改外环+中心点靶心。第 20 轮：配置项类型校验，字符串 "false" 不再被当成开闸。

## [0.3.32] — 2026-11-30

- 第19轮：①轮转清单里写着已改名的 hypotheses 键，LAYOUT 查不到就 continue，evidence-ledger.jsonl（3913 行）从改名起一次都没轮转过；缺键改 warn + 加守卫测试 ②rotateJsonl 读在锁外、写才进锁，与 driver.js 丢更新同形，维护撞上别的进程 append 会覆盖那一行；整段 withLockRetry + rewriteJsonlUnlocked

## [0.3.31] — 2026-11-30

- 第16轮：解析成功但形状不对的行（{}、{id:null}、["a"]）也会静默消失，readJsonlHealth 一并统计 badShape，自检第11项分开报。第17轮：driver.js 的 setObjective/updateObjective/tick 是读全量→改→写全量且锁只包住最后一笔写，实测12个并发进程只留下11条 note；改走 store.js 早有的 mutateJsonl / withLockRetry，补 test/concurrency.test.mjs 第4段（12进程各加一条 note，一条不许丢）

## [0.3.29] — 2026-11-30

- 发布脚本加固：5 处 GitHub API 调用全部改成 ghFetch（网络错误与 5xx 退避重试 5 次，4xx 立即返回），第 8 步整段包 try/catch 记 deferred。背景：v0.3.28 首发时 uploads.github.com 连接超时 10s，脚本崩在「tag 已推、Release 已建、资产没传、快照分支没推」的半途，连 stage JSON 都没打印——A-077 换了形态。

## [0.3.28] — 2026-11-30

- 第15轮审查：状态文件坏行巡检。readJsonl 一直老实返回 skipped，但 14 个调用点（gate/catalog/driver/economics/kb/pack/recalllog/report/tools）全把它丢了——半行 JSON 会让条目静默消失，保真度算出假值、闸门少一条记录，而所有出口都说正常。新增 readJsonlHealth 巡检 7 个 JSONL（坏行+整个文件读不出都算坏），自检加第 11 项「状态文件有坏行」（恒为 bad），自检从十项变十一项；report 段落标题去掉写死的数量（A-118）。

## [0.3.27] — 2026-11-30

- 第14轮审查：triage 三处裸取 row.tool 没走 canonicalToolName——真机 pending 里 ops_bash(97)/bash(2) 两种写法并存，gates 只记 ops_bash(2047)，那 2 条永远匹配不到成功样本、被判「要人看现场」。三处已归一化，加双向守卫测试（ops_bash↔bash 都要能匹配）；design 补上「判据粒度只到工具名，且工具名必须先归一化」。

## [0.3.26] — 2026-11-30

- 第13轮审查：①静默窗口(12h,会真关)与存活时长(3d,只提醒)是两个量，常量收敛到 triage.js 单一来源，标题分别改「静默」/「存活时长」②audit 小结原来只报计数，读者只能猜——现在把待补项标题直接列出来（我自己就猜错过一次：以为是 triage 积压，实际是知识库空）③按 audit 建议补 android-kernel(A-022/A-065)与 general(A-130) 知识库分片，自检十项首次全清

## [0.3.25] — 2026-11-30

- 第十二轮审查：同一个保真度在四处显示（工具文本/独立面板/CLI/内嵌页）统一口径，面板与 CLI 补上「其中 N 条拿不出凭据」；新增四文件源码守卫 + 假 DOM 断言防空回退

## [0.3.24] — 2026-11-30

- 第十一轮 B 项：召回日志补记「后来真用上了吗」。原来 recall-hits 只记「谁被想起过」，自检第 10 项只能拿锚点入边当近似——被召回后当场解决问题、只是没人写 links 指向它的锚点会被误报成「想起来了没人用」，而只被引用却从没被召回过的又永远进不了名单。现在写/合并锚点时，新锚点的 links 指向谁就回填谁（最近 400 条窗口、只回填一次），第 10 项变成三条客观事实：命中次数、被引用次数、入边条数。

## [0.3.23] — 2026-11-30

- 第十一轮审查：保真度指标被自己的采集方式篡改。同一 pins 交集既判「该不该压」又判「是否已被覆盖」，'必须' 一个词就覆盖了 372 条——标称 454 条里 218 条拿不出凭据，保真度虚高近一倍（12.6% → 6.5%）。现在拆成两把尺子：判压要宽（pinReasons 7 类），判覆盖要严（discriminatingPins 先剔 GENERIC_PINS）；KPI 给硬/宽双档并单列 claimedButWeak；覆盖记录写 coveredVia + coveredPins，没有证据的覆盖等于没覆盖。

## [0.3.22] — 2026-11-30

- 第十轮审查「报告是否默认说谎」：①闸门记录补 sessionId（5 处 auditGate + suppressed 行），uptime 能数会话且必须报样本量 ②review 的「放弃后又能用」判据降到工具名并写明软肋 ③修掉 catch {} 吞掉 ReferenceError 导致判级记录静默丢失

## [0.3.21] — 2026-11-30

- 发布脚本如实报告未完成步骤：第 9 步失败不再只打警告，stage 变 released-partial 并列出 deferred（v0.3.20 实测少一个快照分支，直到远端 404 才发现）

## [0.3.20] — 2026-11-30

- 发布包构成段去掉死数字：74 是 v0.3.15 的实测，v0.3.19 已 84；该看分类比例不是绝对数

## [0.3.19] — 2026-11-30

- 文档漂移守卫（第 6 条）：README 状态目录清单必须与 LAYOUT 一致；补齐 events/registration/recall-hits 三个从没被列出的文件；design 交代历史旧名不改写

## [0.3.18] — 2026-11-30

- LAYOUT 键名 hypotheses 改为 evidenceLedger：上一版只改了文件名，13 处引用仍写着旧名，旧概念继续在代码里误导

## [0.3.17] — 2026-11-30

- 要人看的假设必须提示「稍后重跑」：成功样本要等一会儿才产生（实测 H-261 首次判要人看，10 分钟后已有 18 次成功证据）

## [0.3.16] — 2026-11-29

- 文档补「发布包为什么带 test/」：包内要能跑 npm run verify（29 步 623 断言），files 白名单是 npm publish 的规则，两者用途不同；实测 v0.3.15 包 = 74 文件（test 40 / lib 19 / bin 4 / docs 3 / scripts 1 / 配置 7）

## [0.3.15] — 2026-11-29

- 覆盖守卫第 5 条：文档标题不许写死模块数（标题写「八个模块」时实际已 13 节：2.1–2.10 + 交接报告 + 可移植包 + 覆盖守卫）；断言 623 条

## [0.3.14] — 2026-11-29

- 覆盖守卫补第 4 条：README 的命令表必须覆盖 CLI 的每个 case（当时 19 个命令只写了 12 个，补上 triage/audit/review/report/pack/uptime/anchors 子命令）；断言 622 条

## [0.3.13] — 2026-11-29

- 覆盖守卫：test/ 下每个测试文件必须在 verify 链里（事故：install/legacy-migration/triage 三个文件共 29 条断言写好却从未被 verify 跑过）+ 非 .test.mjs 场景脚本也必须挂上 + 链里不许重复步骤；verify 25→29 步、断言 621 条

## [0.3.12] — 2026-11-29

- 缺口清单收尾：①上下文压缩接管——可读范围内未找到宿主钩子（入口未确认，已写明查过什么）；④触发词质量补第十项 recall-noise（抓太吵，与冷锚点互补）；⑦F10 判据改为期望 11 个工具 + sessionId 缺口的诚实说明；⑨abandoned 复核通道 + 真实库 22 条改判记录

## [0.3.11] — 2026-11-29

- 运行跨度：把「真宿主长跑未验证」变成可查读数（事件时间跨度 / 注册快照时间与工具齐全度 / 事件与闸门条数），verdict 四档 empty|short|unverified|ok；报告新增第 7 节「运行跨度」+ CLI uptime + 期望工具名单一致性测试

## [0.3.10] — 2026-11-29

- 自检第十项 recall-noise：反复被召回却没有任何锚点引用 → warn（与冷锚点互补，抓触发词太宽）；CLI resolve 支持 --evidence/--reason/--note 且不会把选项名写进证据

## [0.3.9] — 2026-11-29

- 交接报告模块：autonomy_report 工具 + CLI report + 六节 Markdown（自检/分诊/未决/目标栈/锚点网络/数据体量），纯读不落盘、数字全部现算；CLI emit 统一出口避免 0 字符覆盖

## [0.3.8] — 2026-11-29

- 缺口⑧ 改名：hypotheses.jsonl → evidence-ledger.jsonl，含两份并存的按行去重合并迁移（宿主启动与 CLI 各跑一次）

## [0.3.7] — 2026-11-29

- 自适应降噪：同一形状已拦过 2 次仍无证据时降为 level 放行一次并写明次数（不静默消失，不可逆边界不放宽）

## [0.3.6] — 2026-11-29

- 只读判定认 ops_ 前缀：ops_grep/ops_glob/ops_inspect_local_file 不再被当成推进型工具（ops_bash 仍算推进型）；新增 gate-observational 5 条测试

## [0.3.5] — 2026-11-29

- 冲突检测补机械层：factConflicts 抓「同概念、不同说法」（同标题 fact 差异大 → high；同触发词 ≥2 且 fact 差异大 → medium），独立于 associationScore 存在，因为它把 fact 相似度当正向加权、结构性地漏掉真矛盾；CLI anchors contradictions

## [0.3.4] — 2026-11-29

- 锚点入边索引：linkedFrom 现查不落盘（dependents 只在返回值上，写进记录会让「后来又被谁引用」失真）；supersede 回复自动提示会牵连谁；CLI anchors refs / 工具 action=refs

## [0.3.3] — 2026-11-29

- 发布脚本自查：verify 步数改为从 package.json 现算（写死过 13 步，长到 21 步后日志说谎）；同时带上锚点侧 bi-temporal 全套（v0.3.2 内容不变）

## [0.3.2] — 2026-11-29

- 锚点侧 bi-temporal：supersede 钉住 validUntil 且不删记录（撤掉一条结论不再等于删掉它）、anchorFactAt 回放「那天这条锚点说的是什么」、recall 默认跳过已失效锚点；21 步 verify + 549 条断言 + 109 个导出

## [0.3.1] — 2026-11-29

- 第 9 项严重度修正：可疑放弃达 3 条或占比 20% 才升级为 bad（原写死 warn，pre-step 只播 bad，等于发现机制被自己阈值关掉）；九项巡检 + 544 条断言 + 107 个导出

## [0.3.0] — 2026-11-29

- 自检第 9 项：放弃复核（abandoned 之后同工具成功 ≥3 次即判可疑）+ 改判通道 reopenHypothesis（只允许 abandoned → refuted/confirmed，留 history 不涂抹区间）+ 真实库改正 22 条错账；九项巡检 + 543 条断言 + 106 个导出

## [0.2.9] — 2026-11-29

- 自检第 8 项：冷锚点巡检 —— autonomy_recall 落盘 recall-hits.jsonl，超过 7 天没被想起的锚点会被点名（冷不代表错，最高 warn）；对应 design.md 缺口 ④「没有反馈能发现这条锚点永远没被想起」

## [0.2.8] — 2026-11-29

- 跨会话噪声修复：renderPinned 按 sessionId 过滤（6 条新测试）+ writeShard 收字符串会按字符拆开整段知识（改走 toItems 归一）+ design.md 缺口清单对齐实际：bi-temporal 已在 v0.2.4 实现，不再自称未实现

## [0.2.7] — 2026-11-29

- 跨会话可移植包 memory pack：锚点+知识库+教训聚合成一个可加载的整包，本地优先只追加、冲突只报不改；修 writeShard 传字符串会按字符拆开一整段知识的真 bug

## [0.2.6] — 2026-11-29

- 自检接进 pre-step 注入：bad 级问题在系统提示里自己出现，warn 级不占注入位

## [0.2.5] — 2026-11-29

- 自检模块：七项主动巡检（L2 欠证据 / 假设挂太久 / 孤立锚点 / 缺反证 / 空知识库 / 闸门空转 / 可分诊积压）+ L2 证据口径修正（只算不可逆/自报/冲突三类，可疑干净不再算欠账，真实库 137 条里有 134 条属此类）+ L2 审计行落命令原文 + 第 10 个工具 autonomy_audit + CLI audit

## [0.2.4] — 2026-11-29

- 时间语义：假设带 validFrom/validUntil 区间，关闭只钉右端不删记录（老记录用 createdAt/resolution.at 兜底）；CLI 显示「已挂 N 天」，面板显示「最久已挂」

## [0.2.3] — 2026-11-29

- 零缺陷：新增假设分诊（triage，按窗口内成功样本裁决，永不自动 confirmed）+ 工具名归一化（真机 ops_ 前缀导致 106 次系统性误报）+ 跨边界命令豁免（wsl/adb 输出是被测内核返回值，按可执行体归一化判断，留 exempt 痕迹）

## [0.2.2] — 2026-11-29

- 界面重设计（卡片层次/六卡 flex 布局/语义色竖条/工具名成列）+ 修复完整页无法上下滚动：给 CSS.page 的 head/grid/details/foot 钉 flexShrink:0（内容一超高就被压扁，分区只剩标题、页面永远不需要滚动）+ 三条静态契约（滚动三件套 / 子项不收缩 / 令牌表外不许写死 rgb 颜色）

## [0.2.1] — 2026-11-29

### 修掉一个会撒谎一百倍的数字

- **结论保真度口径错了**：上游 `kpi.fidelity` 是 0–1 的比率（`lib/core/economics.js` 的 `covered / total`），面板却直接 `toFixed(1) + "%"` —— `0.209` 被显示成 **0.2%**，真值是 **20.9%**。数字错比没有数字更糟：它会让用户以为「覆盖几乎为零」。已改为 ×100，并加静态契约测试，防止再写回去。
- 测试里旧口径的 fixture（`fidelity: 50`）同步改成 `0.5`，免得后来者照抄。
- 文档与元数据：README 验证清单与 `package.json` 对齐（十六步 / 客户端 19 个用例 / 补 `test/state-cache.test.mjs` 行）；`files` 白名单补上 `CHANGELOG.md` 与 `LICENSE`。


## [0.2.0] — 2026-11-29

- 首屏不再把「还没读到」画成「不知道」：统计值先显示 `…` 并给一行「正在读取插件状态…」，数据到达后自动换成数字；徽标与折叠区在数据到达前不渲染（空壳会让人以为插件真的没数据）
- 状态快照缓存：`/dsh-autonomy/api/state` 改为后台自适应刷新（间隔 = 上次聚合耗时 × 2，最短 2 秒），面板每 5 秒轮询不再各自触发一次全量聚合；`DSH_AUTONOMY_STATE_TTL_MS=0` 可关掉复用（测试与排障用）
- 新增 `test/state-cache.test.mjs`；`npm run verify` 扩到 16 步

## [0.1.2] — 2026-11-29

- 稳定性修复：列表 key 去 Math.random（防刷新丢焦点）、切回标签页 visibilitychange 立即拉数据

## [0.1.1] — 2026-11-29

- 同步真机修复：浅色主题配色令牌、stateDir 字符串化修复、summary 三角可发现性

## [0.1.0] — 2026-11-29

- 首个发布版本：自我治理插件（闸门 / 锚点 / 知识库 / 工具自发现 / 跨会话目标）。
- 内嵌控制台改造为三槽：`sidebar.panellist`（侧边栏「智囊」小图标）+ `main`（完整只读页面）+ `plugins.detail.section`（详情卡）。
- 显示名统一为「智囊」，包名保持 `dsh-autonomy`。
- 42/42 验证通过，客户端 13 用例覆盖三槽契约。
