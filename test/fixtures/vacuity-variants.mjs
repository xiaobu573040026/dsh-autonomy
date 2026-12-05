// 变异体表：每一条都是「把某处实现改坏，看对应守卫能不能变红」。
//
// anchorId/anchorNote 是来历登记：能找到语义对应的历史 trap 锚点就填 id，
// 找不到就填 null 并在 note 里写清是哪一轮修的什么缺陷 —— 不允许为了「看起来有出处」
// 硬挂一条不相干的锚点（那正是本轮在修的「自报证据」问题）。
// test/vacuity-anchored.test.mjs 会逐条核对这两列。
export const MUTANTS = [
  {
    id: "no-fsync",
    why: "第 45 轮结论：不 fsync 就可能「名字是新的、内容是空的」。删掉 fsync 必须让耐久性守卫变红。",
    file: "lib/core/store.js",
    from: "fs.fsyncSync(fd);",
    to: "/* fs.fsyncSync(fd); -- vacuity mutant */",
    guard: "test/durability.test.mjs",
    // 来历：见 A-130
    anchorId: "A-130",
    anchorNote: "第 46 轮修：写文件必须 tmp+fsync+落盘字节校验；A-130 是同一族的截断事故",
  },
  {
    id: "no-size-check",
    why: "落盘字节数校验删掉后，「写一半」会被当成成功。",
    file: "lib/core/store.js",
    from: "if (landed !== expectedBytes) {",
    to: "if (false && landed !== expectedBytes) {",
    guard: "test/durability.test.mjs",
    // 来历：见 A-130
    anchorId: "A-130",
    anchorNote: "第 46 轮修：落盘后必须比对字节数；A-130 记录了原地写被截断的事故",
  },
  {
    id: "weak-waspresent",
    why: "第 40 轮：wasPresent 退回只看 stamp，rename 空窗里账本会被读成 0 行。",
    file: "lib/core/store.js",
    from: "const wasPresent = stamp !== null || jsonlCache.has(file);",
    to: "const wasPresent = stamp !== null; // vacuity mutant",
    guard: "test/write-concurrency.test.mjs",
    // 来历：无历史锚点（修复时未单独留痕）
    anchorId: null,
    anchorNote: "第 41 轮修：wasPresent 只看 stamp 会漏掉「缓存里已有旧值」这一态，修复时没单独留锚点",
  },
  {
    id: "stamp-no-ctime-ino",
    why: "第 39 轮：版本戳少了 ctimeMs/ino，同毫秒同大小改写会读到旧内容。",
    file: "lib/core/store.js",
    from: "return `${st.mtimeMs}:${st.size}:${st.ctimeMs}:${st.ino}`;",
    to: "return `${st.mtimeMs}:${st.size}`; // vacuity mutant",
    guard: "test/read-staleness.test.mjs",
    // 来历：无历史锚点（修复时未单独留痕）
    anchorId: null,
    anchorNote: "第 46 轮修：单 mtime 判据在同毫秒改写时永不失效，改成 mtime:size:ctime:ino",
  },
  {
    id: "catalog-cache-always-hit",
    why: "catalog 缓存恒命中 ⇒ 工具账本永远读到旧值，卫生守卫必须发现。",
    file: "lib/core/catalog.js",
    from: "if (meta.stamp === stamp) return cached;",
    to: "if (meta.stamp === stamp || true) return cached; // vacuity mutant",
    guard: "test/catalog-hygiene.test.mjs",
    // 来历：无历史锚点（修复时未单独留痕）
    anchorId: null,
    anchorNote: "第 46 轮修：catalog 缓存键换成四元组版本戳，单 mtime 会一直返回旧表",
  },
  {
    id: "weak-confirmed-gate",
    why: "第 46 轮：3/n 门槛被打回 n=1，「只试一次就断言能力不存在」会重新通过。",
    file: "lib/core/gate.js",
    from: 'if (verdict === "confirmed" && closeSamples.length < 6) {',
    to: 'if (verdict === "confirmed" && closeSamples.length < 1) { // vacuity mutant',
    guard: "test/evidence-strength.test.mjs",
    // 来历：无历史锚点（修复时未单独留痕）
    anchorId: null,
    anchorNote: "第 46 轮修：confirmed 要求 ≥6 个独立样本（3/n 上界 ≤50%），改判同门槛",
  },
  {
    id: "drop-supersede-from-whitelist",
    why: "第 46 轮：白名单漏掉 supersede 就又变成死代码 —— 声明与行为矛盾。",
    file: "lib/tools.js",
    from: 'autonomy_anchor: Object.freeze(["write", "merge", "list", "render", "refs", "supersede"]),',
    to: 'autonomy_anchor: Object.freeze(["write", "merge", "list", "render", "refs"]), // vacuity mutant',
    guard: "test/action-parity.test.mjs",
    // 来历：无历史锚点（修复时未单独留痕）
    anchorId: null,
    anchorNote: "第 46 轮修：schema enum 与执行期白名单改同源派生，否则 refs/supersede 分支不可达",
  },
  {
    id: "associate-superseded",
    why: "第 46 轮：associationsFor 不过滤 validUntil，被推翻的锚点会重新进候选。",
    file: "lib/core/anchors.js",
    from: "if (anchor.validUntil) continue;",
    to: "if (false && anchor.validUntil) continue; // vacuity mutant",
    guard: "test/merge-semantics.test.mjs",
    // 来历：无历史锚点（修复时未单独留痕）
    anchorId: null,
    anchorNote: "第 46 轮修：associationsFor 是四处消费方里唯一漏掉 validUntil 过滤的那处",
  },
  {
    id: "durations-unbounded",
    why: "耗时样本不设上限 ⇒ tools.json 无界增长（正是第 37 轮那条写放大的同类）。",
    file: "lib/core/catalog.js",
    from: ".slice(-20);",
    to: ".slice(-2000); // vacuity mutant",
    guard: "test/tool-duration.test.mjs",
    // 来历：无历史锚点（修复时未单独留痕）
    anchorId: null,
    anchorNote: "第 46 轮修：durations 只保留最近 20 条，否则状态文件随每次调用增长",
  },
  {
    id: "no-shard-filter",
    why: "读锚点时不排除 validUntil，冲突检测会把失效结论当现行结论（第 46 轮实测的 8 对冲突就是这么来的）。",
    file: "lib/core/anchors.js",
    from: "export function factConflicts(stateRoot) {\n  const anchors = loadAnchors(stateRoot).filter((row) => !row.validUntil);",
    to: "export function factConflicts(stateRoot) {\n  const anchors = loadAnchors(stateRoot); // vacuity mutant",
    // 这个变异落在 factConflicts 里，只有 contradictions 守卫读这条路径。
    guard: "test/contradictions.test.mjs",
    // 来历：无历史锚点（修复时未单独留痕）
    anchorId: null,
    anchorNote: "第 46 轮修：冲突检测必须滤掉已 supersede 的锚点，撤掉的结论不该继续报警",
  },
  {
    id: "ticker-resurrect",
    why: "startStateTicker 只判 stateTicker 不判 disposed ⇒ 清理后下一次请求把 ghost ticker 重新启动，清理等于没做（第 46 轮实测踩到的那条）。",
    file: "lib/index.js",
    from: "if (stateTicker || stateTickerDisposed) return;",
    to: "if (stateTicker) return; // vacuity mutant",
    guard: "test/ticker-lifecycle.test.mjs",
    // 来历：见 A-218
    anchorId: "A-218",
    anchorNote: "第 46 轮修：setTimeout 自续链没在 dispose 清理，hmr 后旧闭包继续写盘",
  },
  {
    id: "snapshot-window-off",
    why: "withReadSnapshot 开着但 readJsonl 不查窗口 ⇒ 同一份快照仍可能读到两个时刻（第 47 轮修的那条），守卫必须抓得住。",
    file: "lib/core/store.js",
    from: "if (readSnapshot && readSnapshot.has(file)) {",
    to: "if (false && readSnapshot.has(file)) { // vacuity mutant",
    guard: "test/snapshot-read.test.mjs",
    // 来历：无历史锚点（修复时未单独留痕）
    anchorId: null,
    anchorNote: "第 47 轮修：快照窗口开着但 readJsonl 不查窗口，同一快照会读到两个时刻",
  },
  {
    id: "empty-fidelity-zero",
    why: "空库 0/0 若算成 0%，界面会说「保真度 0%」——那是在没有数据时假装量过（A-152）。分母为 0 必须给 null。",
    file: "lib/core/economics.js",
    from: "const pct = (n) => (total ? Number((n / total).toFixed(3)) : null);",
    to: "const pct = (n) => (total ? Number((n / total).toFixed(3)) : 0); // vacuity mutant",
    guard: "test/fidelity-ruler.test.mjs",
    anchorId: "A-152",
    anchorNote: "第 50 轮守卫：空库 fidelity 必须是 null 不是 0",
  },
  {
    id: "canonical-name-raw",
    why: "工具名不归一化 ⇒ ops_bash 与 bash 算两个工具，成功样本各算一份，「这个工具总是坏」的判定会整体失效（A-094）。",
    file: "lib/core/judge.js",
    from: "if (TOOL_ALIASES.has(raw)) return TOOL_ALIASES.get(raw);",
    to: "if (false && TOOL_ALIASES.has(raw)) return TOOL_ALIASES.get(raw); // vacuity mutant",
    guard: "test/judge-matrix.test.mjs",
    anchorId: "A-094",
    anchorNote: "第 50 轮从 trap 候选清单（bin/vacuity-candidates.mjs）捞出来的：原本配给 triage 守卫时是空洞，已在 judge-matrix 补直接断言",
  },
  {
    id: "skipped-not-counted",
    why: "坏行计数恒 0 ⇒ 状态文件损坏会被读成「一切正常」，这正是 A-144 说的「底层老实但上层没人看」。",
    file: "lib/core/store.js",
    from: "      skipped += 1;",
    to: "      skipped += 0; // vacuity mutant",
    guard: "test/state-files.test.mjs",
    anchorId: "A-144",
    anchorNote: "第 50 轮从 trap 候选清单捞出来的：state-schema 只是提了一句「另一条测试会断言」，真正的断言在 state-files 的 gates.skipped === 2",
  },
  {
    id: "lockdown-ignores-include-closed",
    why: "loadPending 忽略 includeClosed ⇒ 自检第 9 项永远读不到已关闭的欠账，读数恒为 0（A-103 说的自欺机制）。",
    file: "lib/core/gate.js",
    from: "    if (!includeClosed && row.status !== OPEN) return false;",
    to: "    if (row.status !== OPEN) return false; // vacuity mutant",
    guard: "test/triage.test.mjs",
    anchorId: "A-103",
    anchorNote: "第 50 轮从 trap 候选清单捞出来的：triage.test.mjs:227 的「自检第 9 项必须用 includeClosed 读」正是这条缺陷的回归守卫",
  },
  {
    id: "live-debt-reversible-hardcoded",
    why: "重判时把 reversible 写死成 true ⇒ 登记理由为 not-rebuildable 的条目被当成 stale 剔除，分母少算一整类真欠账。",
    file: "lib/core/economics.js",
    from: '    reversible: row?.reason !== "not-rebuildable",',
    to: "    reversible: true, // vacuity mutant",
    guard: "test/fidelity-ruler.test.mjs",
    anchorId: null,
    anchorNote: "第 50 轮修：isLiveDebt 首版把 reversible 写死成 true，场景 3 因此把 5 条不可压读成 4 条",
  },
];
