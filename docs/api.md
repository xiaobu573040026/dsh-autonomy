# dsh-autonomy API 签名表

> **这个文件是自动生成的，不要手改。** 跑 `node bin/api-report.mjs` 重新生成。
>
> 存在的理由：会话里曾**七次**凭印象猜库函数的返回形状（`dirSize` 返 `{bytes}`、
> `readJson` 返 `{value,corrupt}`、`readJsonl` 返 `{rows,skipped}`、`renderAnchorsMarkdown`
> 返 `{count,path}` 且有写盘副作用、`recall` 返 `{rows,scanned,indexed}`、`runStep` 返
> decision 本身、`driver` 没有 `listObjectives`），每次都靠真跑才发现。
> 类型系统管不到跨文件的运行时形状，注释里的形状会过期 —— 形状只能由代码本身给出。

生成时间：2026-12-06T13:02:26.258Z｜文件 22 个｜导出 160 个

## 速查表（按文件）

| 文件 | 导出 | 参数 | 返回形状（从 return 提取） | 写盘 |
|---|---|---|---|---|
| `lib/core/anchors.js` | `anchorFactAt` | `row, t` | 变量 fact \| 数组（变量名 out） |  |
| `lib/core/anchors.js` | `anchorFile` | `stateRoot, domain` | 调用 at(stateRoot, LAYOUT.anchors, `${safe}.j(…) |  |
| `lib/core/anchors.js` | `associationsFor` | `stateRoot, draft` | { conflicts, complements, candidates, top } |  |
| `lib/core/anchors.js` | `consistency` | `stateRoot` | 数组 |  |
| `lib/core/anchors.js` | `factConflicts` | `stateRoot` | 数组 |  |
| `lib/core/anchors.js` | `factSimilarity` | `a, b` | number \| 变量 shared |  |
| `lib/core/anchors.js` | `isNegativeClaim` | `...texts` | boolean \| 变量 NEGATIVE_CLAIM |  |
| `lib/core/anchors.js` | `linkedFrom` | `stateRoot, id` | { id, target, count, anchors, rows } |  |
| `lib/core/anchors.js` | `loadAnchors` | `stateRoot` | 数组 |  |
| `lib/core/anchors.js` | `mergeAnchor` | `stateRoot, id, patch` | 数组（变量名 rows） \| 变量 merged |  |
| `lib/core/anchors.js` | `negativeClaimBound` | `sampleCount` | { n, upperBound, strong } |  |
| `lib/core/anchors.js` | `rebuildIndex` | `stateRoot` | 对象 | 是 |
| `lib/core/anchors.js` | `recall` | `stateRoot, input` | null \| { _score, _why } \| { rows, scanned, indexed } |  |
| `lib/core/anchors.js` | `renderAnchorsMarkdown` | `stateRoot` | { count, path } | 是 |
| `lib/core/anchors.js` | `supersedeAnchor` | `stateRoot, id, resolution = {}` | 数组（变量名 rows） \| { dependents, dependentsCount } |  |
| `lib/core/anchors.js` | `writeAnchor` | `stateRoot, draft, options = {}` | 调用 associationsFor(stateRoot, draft).confli(…) \| 数组 \| 对象 | 是 |
| `lib/core/archive.js` | `archiveCacheStats` | `（无）` | { files, hits, misses } |  |
| `lib/core/archive.js` | `archivePathsFor` | `stateRoot, fileName` | 数组 |  |
| `lib/core/archive.js` | `archiveStats` | `stateRoot, fileName` | { files } |  |
| `lib/core/archive.js` | `clearArchiveStatsCache` | `（无）` | 无 return（可能抛异常或纯副作用） |  |
| `lib/core/archive.js` | `readArchive` | `stateRoot, fileName` | { rows, files } |  |
| `lib/core/archive.js` | `readWithArchive` | `stateRoot, fileName` | 变量 ta \| 变量 all |  |
| `lib/core/catalog.js` | `catalogWriteStats` | `stateRoot` | 对象字面量 |  |
| `lib/core/catalog.js` | `diffCapabilities` | `stateRoot` | { fresh, flipped, total } |  |
| `lib/core/catalog.js` | `flushCatalog` | `stateRoot, { force = true } = {}` | boolean |  |
| `lib/core/catalog.js` | `isValidToolName` | `name` | 变量 TOOL_NAME_RE |  |
| `lib/core/catalog.js` | `learnFromResult` | `stateRoot, execution, text, callId` | null \| 数组 |  |
| `lib/core/catalog.js` | `loadCatalog` | `stateRoot` | 变量 cached \| 变量 catalog |  |
| `lib/core/catalog.js` | `medianOf` | `values` | null \| 数组（变量名 list） |  |
| `lib/core/catalog.js` | `observeToolCall` | `stateRoot, execution` | 变量 catalog |  |
| `lib/core/catalog.js` | `observeToolDuration` | `stateRoot, execution, durationMs` | 变量 catalog |  |
| `lib/core/catalog.js` | `observeToolResult` | `stateRoot, execution, outcome, signals` | 变量 catalog |  |
| `lib/core/catalog.js` | `probeToolRegistry` | `tools` | { ok, false, reason } \| 对象字面量 |  |
| `lib/core/catalog.js` | `recentFailures` | `stateRoot, name, limit = 5` | 数组（变量名 rows） |  |
| `lib/core/catalog.js` | `renderCatalog` | `stateRoot, limit = 40` | string \| 数组（变量名 rows） |  |
| `lib/core/catalog.js` | `renderDiscovered` | `stateRoot` | string \| 数组 |  |
| `lib/core/catalog.js` | `saveCatalog` | `stateRoot, catalog` | 变量 catalog | 是 |
| `lib/core/driver.js` | `loadObjectives` | `stateRoot, { includeClosed = false } = {}` | 变量 includeClosed |  |
| `lib/core/driver.js` | `loadSteps` | `stateRoot` | 变量 value \| { count, sinceReport, lastTool, null, lastTs, readonlyStreak } |  |
| `lib/core/driver.js` | `markReported` | `stateRoot` | 调用 resetReportCounter(stateRoot)(…) |  |
| `lib/core/driver.js` | `peek` | `stateRoot` | 调用 loadSteps(stateRoot)(…) |  |
| `lib/core/driver.js` | `progressPrompt` | `stateRoot` | 变量 lines |  |
| `lib/core/driver.js` | `renderDriverState` | `stateRoot` | string \| 变量 lines |  |
| `lib/core/driver.js` | `resetReportCounter` | `stateRoot` | 调用 mutateSteps(stateRoot, (steps) => {(…) \| 变量 steps |  |
| `lib/core/driver.js` | `saveSteps` | `stateRoot, steps` | 变量 steps | 是 |
| `lib/core/driver.js` | `setObjective` | `stateRoot, input` | 数组（变量名 rows） \| 变量 match \| 数组 \| 变量 saved | 是 |
| `lib/core/driver.js` | `tick` | `stateRoot, execution, options = {}` | 调用 mutateSteps(stateRoot, (steps) => {(…) \| { due, stalled, count, sinceReport, active, readonlyStreak } |  |
| `lib/core/driver.js` | `updateObjective` | `stateRoot, id, patch` | null \| 数组（变量名 rows） \| 变量 saved | 是 |
| `lib/core/economics.js` | `classCoverFor` | `row, classes` | null \| 变量 hit |  |
| `lib/core/economics.js` | `computeKpi` | `stateRoot, { persist = true } = {}` | 对象 | 是 |
| `lib/core/economics.js` | `decideCompression` | `stateRoot, input` | { recorded, false } \| { pins, recorded, false } \| { pins, recorded, true } | 是 |
| `lib/core/economics.js` | `isLiveDebt` | `row` | boolean \| 需读源码 |  |
| `lib/core/economics.js` | `loadCoveredClasses` | `stateRoot` | 对象字面量 \| 对象 |  |
| `lib/core/economics.js` | `loadKpi` | `stateRoot` | 调用 computeKpi(stateRoot, { persist: false }(…) |  |
| `lib/core/economics.js` | `markCovered` | `stateRoot, { callId, pins, anchorId }` | 变量 row \| 对象字面量 \| 变量 touched \| { touched, weakOnly } |  |
| `lib/core/economics.js` | `markErrorClassCovered` | `stateRoot, classes, anchorId` | { covered, ignored, wanted } \| { covered, ignored } | 是 |
| `lib/core/economics.js` | `renderKpi` | `stateRoot` | 变量 lines |  |
| `lib/core/gate.js` | `auditGate` | `stateRoot, entry` | 无 return（可能抛异常或纯副作用） | 是 |
| `lib/core/gate.js` | `compactPending` | `stateRoot, { keepClosed = 200 } = {}` | null \| 数组 \| 对象 | 是 |
| `lib/core/gate.js` | `fingerprint` | `execution, outcome, signals, text` | 变量 digest |  |
| `lib/core/gate.js` | `gateDecision` | `stateRoot, execution, options = {}` | { kind } \| 调用 cancelDecision(open, `${blockedList(open(…) \| 对象字面量 |  |
| `lib/core/gate.js` | `isExempt` | `toolName` | boolean \| 变量 EXEMPT_READONLY |  |
| `lib/core/gate.js` | `loadPending` | `stateRoot, { includeClosed = false, sessionId } = {}` | 数组（变量名 rows） \| boolean \| 需读源码 \| 变量 row |  |
| `lib/core/gate.js` | `markEvidence` | `stateRoot, callId, evidenceRef` | null \| 变量 row \| 变量 hit |  |
| `lib/core/gate.js` | `recordFailure` | `stateRoot, input` | null \| 数组（变量名 rows） \| { record, existing, created, false, occurrences, suppressed } \| { record, null, created, false, occurrences, suppressed, true, openHypotheses } | 是 |
| `lib/core/gate.js` | `reopenHypothesis` | `stateRoot, id, verdict, resolution` | 数组（变量名 rows） \| 变量 target | 是 |
| `lib/core/gate.js` | `requiresEvidence` | `row` | boolean \| 变量 reasons |  |
| `lib/core/gate.js` | `resolveHypothesis` | `stateRoot, id, verdict, resolution` | 数组（变量名 rows） \| 变量 target | 是 |
| `lib/core/gate.js` | `sessionIdOf` | `execution` | 需读源码 |  |
| `lib/core/gate.js` | `unresolvedL2` | `stateRoot, { limit = 5, evidenceRequiredOnly = true } = {}` | 数组（变量名 rows） |  |
| `lib/core/gate.js` | `validityOf` | `row` | { from, until, open } |  |
| `lib/core/judge.js` | `associationScore` | `a, b` | { score, signals, related, sharedTriggers } |  |
| `lib/core/judge.js` | `canonicalToolName` | `name` | 变量 TOOL_ALIASES \| 变量 bare \| 变量 raw |  |
| `lib/core/judge.js` | `classifyFailure` | `text` | null \| 变量 name |  |
| `lib/core/judge.js` | `classifyResult` | `execution, result` | { outcome, signals, text, bytes, exitCode } \| { outcome, signals, text, bytes, exitCode, code } |  |
| `lib/core/judge.js` | `commandDigest` | `execution, limit = 400` | string \| 变量 text |  |
| `lib/core/judge.js` | `compressible` | `input` | { compressible, false, reason, pins, errorClass } \| { compressible, true, reason, pins } \| { compressible, false, reason, pins, signals } \| { compressible, false, reason, pins } |  |
| `lib/core/judge.js` | `discriminatingPins` | `pins` | 数组 |  |
| `lib/core/judge.js` | `extractExitCode` | `text` | 变量 match \| undefined |  |
| `lib/core/judge.js` | `gateLevel` | `input` | { level, reasons } |  |
| `lib/core/judge.js` | `isAllZero` | `text` | boolean \| 需读源码 |  |
| `lib/core/judge.js` | `isCrossBoundary` | `execution` | boolean \| 变量 CROSS_BOUNDARY_NAMES |  |
| `lib/core/judge.js` | `isDiscriminatingPin` | `pin` | boolean |  |
| `lib/core/judge.js` | `isIrreversible` | `execution` | boolean \| 变量 IRREVERSIBLE_PATTERNS |  |
| `lib/core/judge.js` | `isLatencyOnly` | `text` | 变量 signals |  |
| `lib/core/judge.js` | `isProbeMiss` | `execution, text, outcome` | boolean \| 变量 PROBE_MISS |  |
| `lib/core/judge.js` | `isSelfReporting` | `execution` | boolean \| 变量 SELF_REPORTING |  |
| `lib/core/judge.js` | `isTextLike` | `execution` | boolean \| 变量 QUERY_LEAD \| 变量 SHELL_QUERY_LEAD |  |
| `lib/core/judge.js` | `looksTruncated` | `text` | boolean |  |
| `lib/core/judge.js` | `needsHypothesis` | `outcome` | 变量 outcome |  |
| `lib/core/judge.js` | `pinReasons` | `text` | 数组 |  |
| `lib/core/judge.js` | `resultText` | `result` | { text, blocks, bytes } \| { text, result, blocks, bytes } \| 变量 direct \| 变量 inner |  |
| `lib/core/judge.js` | `shouldReportProgress` | `step, everyN` | boolean \| 变量 step |  |
| `lib/core/judge.js` | `suspiciousWords` | `text` | 数组 |  |
| `lib/core/judge.js` | `unrebuildableSignals` | `text` | 数组 \| 变量 UNREBUILDABLE_SIGNALS |  |
| `lib/core/kb.js` | `addNote` | `stateRoot, input` | { domain, section, entry } |  |
| `lib/core/kb.js` | `digest` | `stateRoot, domain, budgetChars = 3000` | { text, chars, used, dropped, domains } |  |
| `lib/core/kb.js` | `listDomains` | `stateRoot` | 变量 fs \| 数组 |  |
| `lib/core/kb.js` | `readShard` | `stateRoot, domain` | 变量 shard |  |
| `lib/core/kb.js` | `renderPinned` | `stateRoot, { sessionId = "", persist = true } = {}` | boolean \| 需读源码 \| { count, total, text } | 是 |
| `lib/core/kb.js` | `writeShard` | `stateRoot, domain, shard` | { path, bytes } | 是 |
| `lib/core/mdimport.js` | `exportAnchorsMarkdown` | `stateRoot, { title = "ANCHORS.md — 锚点网络（导出）" } = {}` | { text, count, domains } |  |
| `lib/core/mdimport.js` | `importAnchors` | `stateRoot, entries, { skipIncomplete = true } = {}` | 数组（变量名 rows） \| 对象 |  |
| `lib/core/mdimport.js` | `importAnchorsFile` | `stateRoot, file` | { blocks, file } |  |
| `lib/core/mdimport.js` | `parseAnchorsMarkdown` | `text` | { entries, sections, blocks } |  |
| `lib/core/pack.js` | `readPackFile` | `file` | 变量 parsed |  |
| `lib/core/pack.js` | `renderPack` | `pack` | 变量 lines |  |
| `lib/core/pack.js` | `writePackFile` | `pack, file` | { path, file, bytes, counts, null } | 是 |
| `lib/core/recalllog.js` | `markRecallUsed` | `stateRoot, ids, kind = "anchor-link"` | { marked } \| null \| 变量 marked |  |
| `lib/core/recalllog.js` | `recallUsage` | `stateRoot` | 变量 used |  |
| `lib/core/redact.js` | `hasSecret` | `text` | boolean \| 需读源码 |  |
| `lib/core/redact.js` | `redact` | `text` | 变量 typeof \| 变量 text |  |
| `lib/core/redact.js` | `redactValue` | `value` | 调用 redact(value)(…) \| 变量 value \| 对象 |  |
| `lib/core/redact.js` | `stripHostCwdPrefix` | `text` | 变量 typeof \| 变量 text |  |
| `lib/core/report.js` | `fmtSpan` | `ms` | string \| 变量 hours |  |
| `lib/core/report.js` | `renderReport` | `report` | 数组 |  |
| `lib/core/selfaudit.js` | `abandonedVerdict` | `summary` | string \| 变量 suspicious |  |
| `lib/core/selfaudit.js` | `auditReminder` | `result, { maxItems = 3 } = {}` | null \| 变量 lines |  |
| `lib/core/selfaudit.js` | `renderAudit` | `result` | 变量 lines |  |
| `lib/core/selfaudit.js` | `selfAudit` | `stateRoot, opts = {}` | boolean \| 需读源码 \| 对象字面量 \| { ts, checks, score, verdict, stateFiles } |  |
| `lib/core/state.js` | `buildState` | `stateRoot, config = {}` | 调用 withReadSnapshot(() => collectState(stat(…) |  |
| `lib/core/store.js` | `appendJsonl` | `file, record` | 无 return（可能抛异常或纯副作用） | 是 |
| `lib/core/store.js` | `at` | `stateRoot, ...parts` | 变量 path |  |
| `lib/core/store.js` | `clearReadCache` | `（无）` | 无 return（可能抛异常或纯副作用） |  |
| `lib/core/store.js` | `dirSize` | `dir` | { bytes, total, files } |  |
| `lib/core/store.js` | `fileParts` | `file` | { size, mtimeMs, ctimeMs, ino } \| null |  |
| `lib/core/store.js` | `fileStamp` | `file` | string \| null |  |
| `lib/core/store.js` | `invalidateReadCache` | `file` | boolean |  |
| `lib/core/store.js` | `migrateLegacyFiles` | `stateRoot` | 数组 | 是 |
| `lib/core/store.js` | `mutateJsonl` | `file, mutate` | 调用 withLockRetry(path.join(path.dirname(fil(…) \| { changed, false, count, skipped, badLines } \| { changed, true, count, skipped, badLines } | 是 |
| `lib/core/store.js` | `readCacheStats` | `（无）` | 对象字面量 |  |
| `lib/core/store.js` | `readJson` | `file, fallback` | { value, fallback, corrupt, false } \| { value, corrupt, false } \| { value, fallback, corrupt, true, error } |  |
| `lib/core/store.js` | `readJsonl` | `file, limit = Infinity` | 对象字面量 \| { rows, skipped, badLines } |  |
| `lib/core/store.js` | `readJsonlHealth` | `stateRoot` | 对象字面量 |  |
| `lib/core/store.js` | `resolveStateDir` | `{ stateDir, packageRoot }` | 变量 path |  |
| `lib/core/store.js` | `rewriteJsonl` | `file, rows` | 无 return（可能抛异常或纯副作用） | 是 |
| `lib/core/store.js` | `rotateJsonl` | `file, { keep = 4000, archiveFile = null } = {}` | 调用 withLockRetry(path.join(path.dirname(fil(…) | 是 |
| `lib/core/store.js` | `rowShapeProblems` | `row, keys` | 数组 \| 变量 keys |  |
| `lib/core/store.js` | `sweepLayoutTemps` | `stateRoot` | 变量 removed |  |
| `lib/core/store.js` | `sweepStaleTemps` | `file` | 变量 removed | 是 |
| `lib/core/store.js` | `trimArchive` | `file, { keep = ARCHIVE_KEEP } = {}` | 调用 withLockRetry(path.join(path.dirname(fil(…) |  |
| `lib/core/store.js` | `trimArchiveUnlocked` | `file, keep = ARCHIVE_KEEP` | { trimmed, kept } \| { trimmed, cut, kept, keep } | 是 |
| `lib/core/store.js` | `withFileLock` | `file, fn` | 调用 withLockRetry(path.join(path.dirname(fil(…) |  |
| `lib/core/store.js` | `withLock` | `stateRoot, fn` | 调用 withLockPath(path.join(stateRoot, ".lock(…) |  |
| `lib/core/store.js` | `withLockPath` | `lock, fn` | { ran, false, reason } \| { ran, true, value } | 是 |
| `lib/core/store.js` | `withLockRetry` | `lock, fn, { tries = 10, waitMs = 50 } = {}` | 数组（变量名 result） |  |
| `lib/core/store.js` | `withReadSnapshot` | `fn` | 调用 fn()(…) |  |
| `lib/core/store.js` | `writeAtomic` | `file, text` | 无 return（可能抛异常或纯副作用） | 是 |
| `lib/core/store.js` | `writeAtomicStats` | `（无）` | 对象字面量 |  |
| `lib/core/store.js` | `writeJson` | `file, value` | 无 return（可能抛异常或纯副作用） | 是 |
| `lib/core/time.js` | `fmtLocalTime` | `iso, { seconds = false, dateOnly = false } = {}` | string \| 调用 String(iso)(…) \| 变量 day |  |
| `lib/core/triage.js` | `renderReview` | `result` | 变量 lines |  |
| `lib/core/triage.js` | `renderTriage` | `result` | string \| 数组 |  |
| `lib/core/uptime.js` | `fmtSpan` | `ms` | string |  |
| `lib/core/uptime.js` | `hasState` | `stateRoot` | 变量 fs \| boolean |  |
| `lib/core/uptime.js` | `renderSpan` | `span` | 数组 |  |
| `lib/index.js` | `apply` | `ctx, injectedConfig` | 变量 ctx \| undefined \| 调用 guard(execution, decision)(…) \| 变量 decision | 是 |
| `lib/index.js` | `loadConfig` | `raw` | 变量 config |  |
| `lib/panel.js` | `panelHTML` | `options = {}` | string |  |
| `lib/tools.js` | `buildToolDefinitions` | `deps` | 变量 best \| 调用 unresolvedL2(stateRoot, { limit: full ? (…) \| 数组 \| 调用 consistency(stateRoot)(…) | 是 |

## 已知会咬人的形状（人写的注释，不是生成的内容）

1. **`readJson(file, fallback)` 返回 `{ value, corrupt }`** —— 不是裸值。`corrupt: true` 表示文件存在但解析失败，此时 `value` 是 fallback。**必须同时看 corrupt**，否则「文件坏了」会被当成「文件里就是 fallback」。
2. **`readJsonl(file)` 返回 `{ rows, skipped }`** —— 不是数组。`skipped > 0` 表示有坏行，**必须报出来**，静默跳过等于把损坏伪装成干净。
3. **`dirSize(dir)` 返回 `{ bytes, files }`** —— 不是数字。直接做算术会得到 `NaN`。
4. **`recall(stateRoot, query)` 返回 `{ rows, scanned, indexed }`** —— 不是数组。
5. **`renderAnchorsMarkdown(stateRoot)` 返回 `{ count, path }` 且副作用是写盘** —— 要内容得自己读 `path`。
6. **`computeKpi(stateRoot)` 有写盘副作用**（写 `kpi.json`）—— 调一次就改状态，不是纯函数。
7. **`runStep`（测试替身）返回 decision 本身** `{ kind, messages }` —— 不是 `{ decisions }`。
8. **`loadPending(stateRoot, opts)` 的三态 `sessionId`**：`undefined` = 不在会话语境（CLI/面板/统计，看全量）；`null` = 在会话里但拿不到身份（只认无归属记录）；字符串 = 严格匹配。传错一态会把该看到的记录全过滤掉。

