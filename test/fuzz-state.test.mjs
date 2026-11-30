/**
 * fuzz-state.test.mjs —— 状态损坏与极端输入的健壮性测试（从一次性审查脚本提升而来）。
 * 跑法：node --test test/fuzz-state.test.mjs，或 npm run verify。
 *
 * 动机：`.state` 里全是 JSON/JSONL，真宿主每次工具调用都往里写。
 * 断电、磁盘满、两个进程同时写、用户手改、杀进程中断 —— 任何一种都可能留下
 * 半行 JSON。**判据不是「不崩」，而是「崩不崩都要给出可解释的结果」**：
 *   - 坏行：跳过并计数，绝不静默当成「没有失败」（那是把损坏伪装成干净）
 *   - 好行：一条都不许丢
 *   - 目录不存在：按空状态初始化，不抛
 *   - 极端输入：要么接受，要么给出可读拒绝，不许 NaN / undefined 漏进输出
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TMP = path.join(PACKAGE_ROOT, ".test-tmp", "fuzz-state");
fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(TMP, { recursive: true });

const results = [];
function check(name, condition, detail) {
  if (typeof name !== "string") throw new TypeError(`check() 第一个参数必须是断言名：${typeof name}`);
  results.push({ name, ok: !!condition, detail: detail === undefined ? "" : String(detail).slice(0, 240) });
}
function checkThrows(name, fn, needle) {
  try {
    fn();
    check(name, false, "没有抛");
  } catch (error) {
    check(name, !needle || String(error?.message ?? error).includes(needle), error?.message);
  }
}

const store = await import("../lib/core/store.js");
const gate = await import("../lib/core/gate.js");
const judge = await import("../lib/core/judge.js");
const anchors = await import("../lib/core/anchors.js");
const catalog = await import("../lib/core/catalog.js");
const kb = await import("../lib/core/kb.js");
const economics = await import("../lib/core/economics.js");
const driver = await import("../lib/core/driver.js");

const dirs = [];
function freshDir(label) {
  const dir = path.join(TMP, label);
  fs.mkdirSync(dir, { recursive: true });
  dirs.push(dir);
  return dir;
}

/* ============================================================ 1. JSONL 半行 ============ */
{
  const dir = freshDir("jsonl-torn");
  const file = path.join(dir, "pending.jsonl");
  const good1 = { id: "H-001", status: "open", tool: "pwsh", sessionId: "s-1", createdAt: "2026-01-01T00:00:00Z", occurrences: 1, hypothesis: "x", signals: [], mustTest: [] };
  const good2 = { ...good1, id: "H-002" };
  fs.writeFileSync(file, `${JSON.stringify(good1)}\n{"id":"H-002","status":"op`, "utf8");
  const read = store.readJsonl(file);
  check("半行 JSON 被跳过而不是抛异常", read.rows.length === 1, `rows=${read.rows.length} skipped=${read.skipped}`);
  check("跳过的行被如实计数（不静默）", read.skipped === 1, read.skipped);
  check("完好行一条都没丢", read.rows[0].id === "H-001", read.rows[0]?.id);

  // 坏行不会把好行挤掉：先坏后好，好行仍要读到。
  fs.writeFileSync(file, `{oops\n${JSON.stringify(good1)}\n${JSON.stringify(good2)}\n`, "utf8");
  const read2 = store.readJsonl(file);
  check("坏行在前时后续好行仍全部读到", read2.rows.length === 2, `rows=${read2.rows.length}`);

  // 闸门读到坏行时不能把「读不出」当成「没有假设」以外的含义：
  // 这里断言的是**读到的那条仍然会拦人**（损坏不能让闸门失明）。
  // 注意文件在上一步已被改写为「坏行 + H-001 + H-002」，所以期望是 2 条。
  const pending = gate.loadPending(dir, { sessionId: "s-1" });
  check("闸门在损坏文件里仍读得到全部完好的记录", pending.length === 2, `open=${pending.length}`);
}

/* ============================================================ 2. JSON 损坏 ============ */
{
  const dir = freshDir("json-corrupt");
  fs.mkdirSync(path.join(dir, "anchors"), { recursive: true });
  fs.writeFileSync(path.join(dir, "index.json"), "{not json at all", "utf8");
  fs.writeFileSync(path.join(dir, "tools.json"), "[[[", "utf8");
  fs.writeFileSync(path.join(dir, "config.json"), "\uFEFF{broken", "utf8");

  const index = store.readJson(path.join(dir, "index.json"), { byTerm: {}, neighbors: {} });
  check("损坏的 index.json 退回 fallback 且标 corrupt", index.corrupt === true && typeof index.value === "object", `corrupt=${index.corrupt}`);
  const tools = store.readJson(path.join(dir, "tools.json"), null);
  check("损坏的 tools.json 退回 null 且标 corrupt", tools.value === null && tools.corrupt === true, `corrupt=${tools.corrupt}`);
  const config = store.readJson(path.join(dir, "config.json"), null);
  check("带 BOM 又损坏的 config.json 也不抛", config.corrupt === true, `corrupt=${config.corrupt}`);

  // 损坏后重建：rebuildIndex 必须能从空状态起来，不许因为 index.json 坏掉而永久失能。
  const rebuilt = anchors.rebuildIndex(dir);
  check("index.json 损坏后 rebuildIndex 仍能跑", rebuilt && typeof rebuilt === "object", JSON.stringify(rebuilt).slice(0, 80));
  // recall 返回的是 { rows, scanned, indexed }（对象），不是裸数组 ——
  // 这里第二次踩「凭印象猜返回形状」，所以断言照实写的形状来。
  const recalled = anchors.recall(dir, "任意触发词");
  check("index.json 损坏后 recall 仍返回可用的结构", Array.isArray(recalled?.rows), JSON.stringify(recalled).slice(0, 120));
}

/* ============================================================ 3. 目录不存在的初始化 ===== */
{
  const dir = path.join(TMP, "does-not-exist", "deeper");
  const loaded = gate.loadPending(dir, {});
  check("状态目录不存在时 loadPending 返回空数组", Array.isArray(loaded) && loaded.length === 0, loaded.length);
  const kpi = economics.computeKpi(dir);
  // 空库的 fidelity 从 2026-12-01 起是 null（0/0 不许冒充 0% 也不许冒充 100%），这里只要求「不是 NaN」。
  check("状态目录不存在时 computeKpi 不抛且保真度不是 NaN（空库给 null）", (kpi.fidelity === null || Number.isFinite(kpi.fidelity)) && Number.isFinite(kpi.unpinnableTotal), `${kpi.fidelity} / ${kpi.unpinnableTotal}`);
  const cat = catalog.loadCatalog(dir);
  check("状态目录不存在时 loadCatalog 给出空 entries", cat && typeof cat.entries === "object" && Object.keys(cat.entries).length === 0, Object.keys(cat.entries ?? {}).length);
  const rendered = kb.renderPinned(dir);
  check("状态目录不存在时 renderPinned 不抛且 count 是数字", Number.isFinite(rendered.count), rendered.count);
  const goalList = driver.loadObjectives(dir);
  check("状态目录不存在时 loadObjectives 返回数组", Array.isArray(goalList), Array.isArray(goalList));
}

/* ============================================================ 4. 半写入的 JSONL 追加 ===== */
{
  const dir = freshDir("append-torn");
  const file = path.join(dir, "gates.jsonl");
  fs.writeFileSync(file, '{"kind":"allow"}\n{"kind":"cancel"', "utf8"); // 末行没有换行
  store.appendJsonl(file, { kind: "allow", tool: "read" });
  const read = store.readJsonl(file);
  check("上一行没有换行符时，append 不会把两行粘成一条坏行", read.rows.length >= 2, `rows=${read.rows.length} skipped=${read.skipped}`);
  check("append 后的最后一行是完整的", read.rows.at(-1)?.kind === "allow" && read.rows.at(-1)?.tool === "read", JSON.stringify(read.rows.at(-1)));
}

/* ============================================================ 5. 轮转的不变式（含损坏行） == */
{
  const dir = freshDir("rotate-with-bad");
  const file = path.join(dir, "events.jsonl");
  const lines = [];
  for (let i = 0; i < 10; i += 1) lines.push(JSON.stringify({ i }));
  // 中间塞一条坏行：轮转后「归档 + 主文件」仍必须等于原始**行数**，坏行算进去。
  lines.splice(5, 0, "{broken");
  fs.writeFileSync(file, `${lines.join("\n")}\n`, "utf8");
  const before = store.readJsonl(file);
  const rotated = store.rotateJsonl(file, { keep: 4 });
  const after = store.readJsonl(file);
  const archive = store.readJsonl(rotated.archivedTo);
  check("轮转不变式：归档 + 主文件 = 原始行数（坏行也算一行）", after.rows.length + archive.rows.length === before.rows.length, `${after.rows.length}+${archive.rows.length} vs ${before.rows.length}`);
  check("轮转后主文件只留最近 keep 条", after.rows.length === 4, after.rows.length);
}

/* ============================================================ 6. 极端输入 ================ */
{
  const dir = freshDir("extreme");
  const huge = "x".repeat(100000);
  const longText = `${"约束:".repeat(20000)}必须保留 offset=0x778 的顺序`;
  const reasons = judge.pinReasons(longText);
  check("十万字符输入不抛且能给出 pin 判断", Array.isArray(reasons), Array.isArray(reasons));

  const classified = judge.classifyResult({ name: "pwsh", arguments: { command: "cat x" } }, { isError: false, content: [{ type: "text", text: huge }] });
  check("十万字符输出被判成合法 outcome 而不是 undefined", typeof classified.outcome === "string", classified.outcome);

  // 空输入
  const empty = judge.classifyResult({ name: "pwsh" }, { isError: false, content: [] });
  check("空 content 被判 empty", empty.outcome === judge.OUTCOME.EMPTY, empty.outcome);
  const nullish = judge.classifyResult({ name: "pwsh" }, null);
  check("result 为 null 时不抛", typeof nullish.outcome === "string", nullish.outcome);

  // 锚点：超长标题必须被截断成合法值，不许把 10 万字符写进磁盘
  let wrote = null;
  try {
    wrote = anchors.writeAnchor(dir, {
      title: "标题".repeat(5000),
      fact: "事实".repeat(5000),
      triggers: ["a"],
      links: ["A-001"],
      falsify: "反证条件写够六个字符",
    });
  } catch (error) {
    check("超长锚点被拒绝或截断，不许原样落盘", true, String(error?.message ?? error).slice(0, 100));
  }
  if (wrote) {
    check("超长锚点被截断到合理长度", wrote.title.length <= 200, wrote.title.length);
    check("磁盘上的锚点文件不会因为一条锚点而膨胀到十万字符量级", fs.statSync(wrote.__file ?? path.join(dir, "anchors", "domain-unspecified.jsonl")).size < 200000, "");
  }
}

/* ============================================================ 7. 并发写 rewriteJsonl ======= */
{
  const dir = freshDir("concurrent");
  const file = path.join(dir, "pending.jsonl");
  const rows = [];
  for (let i = 0; i < 40; i += 1) rows.push({ id: `H-${String(i).padStart(3, "0")}`, status: "open", tool: "pwsh", sessionId: "s", createdAt: new Date().toISOString() });
  store.rewriteJsonl(file, rows);
  check("rewriteJsonl 写满 40 行", store.readJsonl(file).rows.length === 40, store.readJsonl(file).rows.length);

  // 锁文件残留（进程被杀）不能让后续写入永久卡死。
  const lock = `${file}.lock`;
  fs.writeFileSync(lock, String(Date.now() - 60000), "utf8"); // 60 秒前的僵尸锁
  const started = Date.now();
  let ok = false;
  try {
    store.rewriteJsonl(file, rows.slice(0, 10));
    ok = true;
  } catch (error) {
    check("僵尸锁不会让写入永久卡死", false, String(error?.message ?? error).slice(0, 160));
  }
  if (ok) {
    check("僵尸锁被接管后写入成功", store.readJsonl(file).rows.length === 10, store.readJsonl(file).rows.length);
    check("接管僵尸锁没有等满整个超时预算", Date.now() - started < 5000, `${Date.now() - started}ms`);
  }
}

/* ============================================================ 8. 只读目录 ================ */
{
  const dir = freshDir("readonly");
  const file = path.join(dir, "pending.jsonl");
  store.appendJsonl(file, { id: "H-001" });
  fs.chmodSync(file, 0o444);
  let threw = null;
  try {
    store.appendJsonl(file, { id: "H-002" });
  } catch (error) {
    threw = error;
  }
  fs.chmodSync(file, 0o644);
  // Windows 上 chmod 对只读位基本无效，所以这里只断言「要么写成功，要么抛出可读错误」。
  check(
    "只读文件的写入要么成功要么抛可读错误（不许静默丢数据）",
    threw === null || /EBUSY|EPERM|EACCES|permission/i.test(String(threw.message)),
    threw ? threw.message : "写成功（Windows chmod 不影响写）",
  );
}

/* ============================================================ 汇总 ===================== */
fs.rmSync(TMP, { recursive: true, force: true });
const pass = results.filter((r) => r.ok).length;
for (const r of results) {
  console.log(`${r.ok ? "[PASS]" : "[FAIL]"} ${r.name}${r.detail ? ` — ${r.detail}` : ""}`);
}
console.log(`\n→ ${pass}/${results.length} 通过`);
process.exitCode = pass === results.length ? 0 : 1;
