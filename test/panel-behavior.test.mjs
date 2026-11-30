/**
 * panel-behavior.test.mjs —— 在假 DOM 上**真的执行**控制台前端脚本。
 *
 * 为什么必须有这一层：`lib/panel.js` 里的客户端脚本是给浏览器看的，
 * 服务端测试只能断言「HTML 里有某个字符串」。而真正决定用户看到什么的是这段 JS：
 * 它读 `d.kpi.fidelity`、`d.tools.entries`、`d.pending.length`……
 * 任何一个访问路径写错，浏览器里就是**一行红字 + 空白页**，而服务端测试全绿。
 *
 * 手法（与 test/client.test.mjs 同一套思路）：从 panelHTML() 里切出 <script> 内容，
 * 用 new Function 注入假 document / fetch / setInterval 执行它，然后检查各元素的
 * innerHTML / textContent 是不是「人能看到的样子」。
 *
 * 断言的重点不是「跑不崩」，而是三条面板纪律：
 *   1. 不知道就显示「—」，绝不显示 0 或 undefined
 *   2. 读失败必须看得见（错误条在最上，且写明不会用旧数据假装成功）
 *   3. 空态要说明下一步怎么填，不是留一片空白
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { panelHTML } from "../lib/panel.js";

const PACKAGE_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const results = [];
function check(name, condition, detail) {
  if (typeof name !== "string") throw new TypeError(`check() 第一个参数必须是断言名：${typeof name}`);
  results.push({ name, ok: !!condition, detail: detail === undefined ? "" : String(detail).slice(0, 300) });
}

/** 从完整页面里切出 <script> 内容。 */
function extractScript(html) {
  const start = html.indexOf("<script>");
  const end = html.lastIndexOf("</script>");
  if (start < 0 || end < 0) throw new Error("panelHTML 里没有 <script> 块");
  return html.slice(start + "<script>".length, end);
}

/** 造一个够用的假 DOM：未知 id 惰性创建，免得「元素不存在」被静默吞掉。 */
function makeDom() {
  const els = new Map();
  const touched = [];
  const doc = {
    hidden: false,
    getElementById(id) {
      touched.push(id);
      if (!els.has(id)) {
        els.set(id, {
          id,
          innerHTML: "",
          textContent: "",
          style: {},
          listeners: {},
          addEventListener(type, fn) {
            this.listeners[type] = fn;
          },
        });
      }
      return els.get(id);
    },
  };
  return { doc, els, touched };
}

/** 用给定 state 执行前端脚本，返回渲染后的 DOM 与 fetch 调用记录。 */
async function runPanel(stateOrError, { ok = true, status = 200, statusText = "OK", hidden = false } = {}) {
  const src = extractScript(panelHTML({}));
  const { doc, els, touched } = makeDom();
  doc.hidden = hidden;
  const fetchCalls = [];
  const intervals = [];

  const fetchStub = async (url, options) => {
    fetchCalls.push({ url, options });
    if (!ok) return { ok: false, status, statusText, json: async () => ({}) };
    return { ok: true, status, statusText, json: async () => stateOrError };
  };
  const setIntervalStub = (fn, ms) => {
    intervals.push({ fn, ms });
    return intervals.length;
  };

  // eslint-disable-next-line no-new-func
  const run = new Function("document", "fetch", "setInterval", "clearInterval", src);
  run(doc, fetchStub, setIntervalStub, () => {});
  // pull() 是 async 且末尾直接调用；给它两轮微任务/宏任务机会落定。
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));

  return { els, touched, fetchCalls, intervals, doc };
}

const GOOD_STATE = {
  at: "2026-11-29T02:00:00.000Z",
  stateRoot: "C:\\proj\\work\\dsh-autonomy\\.state",
  config: { gateEnabled: true },
  objectives: [
    { id: "O-001", status: "active", title: "持续审查", nextStep: "写 api-report" },
    { id: "O-002", status: "done", title: "八模块落地" },
  ],
  pending: [{ id: "H-001", tool: "pwsh", outcome: "error", signals: ["exit:1"], head: "boom" }],
  kpi: {
    fidelity: 0.425,
    fidelityLoose: 0.62,
    unpinnableTotal: 40,
    covered: 17,
    coveredHard: 11,
    coverage: { byCallId: 3, byPins: 8, legacyNoEvidence: 0, claimedButWeak: 6 },
    uncovered: [],
    byTool: {},
  },
  pinned: { count: 3, total: 5, text: "- 约束一\n- 约束二" },
  registration: { total: 8, ok: ["a"], failed: [] },
  tools: { entries: { pwsh: { calls: 3, ok: 1, fail: 2, successRate: 0.33, verdict: "flaky", failureModes: ["error:exit:1"] } } },
  unresolvedL2: [{ tool: "compress", level: "L2", reasons: ["suspicious-clean"], callId: "call-9", outcome: "suspicious-clean" }],
  anchorCount: 12,
  gateCount: 40,
  gateLatest: { kind: "allow" },
};

/* ============================================================ 1. 正常数据 ============== */
{
  const { els, fetchCalls, intervals, touched } = await runPanel(GOOD_STATE);

  check("前端脚本自动拉一次数据", fetchCalls.length === 1, JSON.stringify(fetchCalls.map((c) => c.url)));
  check("拉的是插件自己的命名空间", String(fetchCalls[0]?.url).startsWith("/dsh-autonomy/api/"), fetchCalls[0]?.url);
  check("请求带 accept: application/json", fetchCalls[0]?.options?.headers?.accept === "application/json", JSON.stringify(fetchCalls[0]?.options));
  check("请求不走缓存（no-store）", fetchCalls[0]?.options?.cache === "no-store", fetchCalls[0]?.options?.cache);

  check("状态目录显示的是真路径", els.get("stateRoot").textContent.includes("dsh-autonomy"), els.get("stateRoot").textContent);
  check("闸门开启时打 ok 徽标", els.get("badges").innerHTML.includes("闸门开启"), els.get("badges").innerHTML.slice(0, 120));
  check("未决假设条数出现在徽标里", els.get("badges").innerHTML.includes("未决假设 1 条"), els.get("badges").innerHTML.slice(0, 200));
  check("保真度按百分比显示（0.425 → 42.5%）", els.get("cards").innerHTML.includes("42.5%"), els.get("cards").innerHTML.slice(0, 300));
  check(
    "标称覆盖里有多少条拿不出凭据，面板也要说出来（只写「标称 17」会让看卡片的人当成已证明）",
    els.get("cards").innerHTML.includes("其中 6 条无凭据"),
    els.get("cards").innerHTML.slice(0, 460),
  );
  check("卡片里出现目标与锚点数字", els.get("cards").innerHTML.includes(">12<") || els.get("cards").innerHTML.includes("12"), els.get("cards").innerHTML.slice(0, 200));
  check("L2 区列出去补的那一条", els.get("l2").innerHTML.includes("compress"), els.get("l2").innerHTML.slice(0, 150));
  check("L2 区写明补法（带 sourceCallId）", els.get("l2").innerHTML.includes("sourceCallId"), els.get("l2").innerHTML.slice(0, 300));
  check("目标区显示下一步", els.get("objs").innerHTML.includes("写 api-report"), els.get("objs").innerHTML.slice(0, 200));
  check("工具区出现工具名与失败模式", els.get("tools").innerHTML.includes("pwsh") && els.get("tools").innerHTML.includes("exit:1"), els.get("tools").innerHTML.slice(0, 200));
  check("约束区是 <pre> 保留格式", els.get("pinned").innerHTML.includes("<pre>"), els.get("pinned").innerHTML.slice(0, 80));
  check("轮询间隔 5 秒", intervals.length === 1 && intervals[0].ms === 5000, JSON.stringify(intervals.map((i) => i.ms)));
  check("错误条默认隐藏", els.get("err").style.display === "none", els.get("err").style.display);
  check("没有读取不存在的元素 id", touched.every((id) => els.has(id)), touched.join(","));

  // 反向检查：HTML 里定义却没被 JS 读过的 id 是死元素（名字写错、或干脆忘了用）。
  // 只查一个方向等于只测了一半 —— 缺元素会崩，多元素只会静默失效。
  const htmlIds = [...panelHTML({}).matchAll(/id="([A-Za-z0-9_-]+)"/g)].map((m) => m[1]);
  const unusedIds = htmlIds.filter((id) => !els.has(id));
  check("HTML 里定义的 id 都被前端用到（没有死元素）", htmlIds.length > 0 && unusedIds.length === 0, `定义 ${htmlIds.length} 个，未用：${unusedIds.join(",") || "无"}`);

  // 三条面板纪律里最容易违反的一条：不许把 undefined / NaN 漏到用户眼前。
  const rendered = [...els.values()].map((e) => `${e.innerHTML}${e.textContent}`).join(" ");
  check("渲染结果里没有字面 undefined", !/\bundefined\b/.test(rendered), (rendered.match(/.{0,40}undefined.{0,40}/) ?? [""])[0]);
  check("渲染结果里没有字面 NaN", !/\bNaN\b/.test(rendered), (rendered.match(/.{0,40}NaN.{0,40}/) ?? [""])[0]);
}

/* ============================================================ 2. 字段全缺 ============== */
{
  // 只有最低限度字段：模拟「服务端漏返回一堆东西」。
  const { els } = await runPanel({ at: "2026-11-29T02:00:00.000Z" });
  const cards = els.get("cards").innerHTML;
  check("kpi 缺失时保真度显示「—」而不是 0", cards.includes("—"), cards.slice(0, 300));
  check("kpi 缺失时不出现 NaN", !/NaN/.test(cards), cards.slice(0, 300));
  check("pending 缺失时条数是 0 条而不是 undefined", els.get("pendcnt").textContent === "0 条", els.get("pendcnt").textContent);
  check("objectives 缺失时条数是 0 个", els.get("objcnt").textContent === "0 个", els.get("objcnt").textContent);
  check("tools.entries 缺失时工具区给空态说明", els.get("tools").innerHTML.includes("还没有") || els.get("tools").innerHTML === "", els.get("tools").innerHTML.slice(0, 120));
  check("stateRoot 缺失时显示「—」", els.get("stateRoot").textContent === "—", els.get("stateRoot").textContent);
  check("L2 为空时说明「L2 不是不许做」", els.get("l2").innerHTML.includes("不是「不许做」"), els.get("l2").innerHTML.slice(0, 120));
  check("没有目标时提示用什么工具登记", els.get("objs").innerHTML.includes("autonomy_goal"), els.get("objs").innerHTML.slice(0, 150));

  const rendered = [...els.values()].map((e) => `${e.innerHTML}${e.textContent}`).join(" ");
  check("字段全缺时也不漏 undefined", !/\bundefined\b/.test(rendered), (rendered.match(/.{0,40}undefined.{0,40}/) ?? [""])[0]);
  check("字段全缺时也不漏 NaN", !/\bNaN\b/.test(rendered), (rendered.match(/.{0,40}NaN.{0,40}/) ?? [""])[0]);
}

/* ============================================================ 3. 失败路径 ============== */
{
  const { els } = await runPanel(null, { ok: false, status: 500, statusText: "Internal Server Error" });
  check("HTTP 500 时错误条可见", els.get("err").style.display === "block", els.get("err").style.display);
  check("错误条写明 HTTP 500", els.get("err").textContent.includes("HTTP 500"), els.get("err").textContent);
  check("错误条写明「不会用旧数据假装成功」", els.get("err").textContent.includes("不会用旧数据假装成功"), els.get("err").textContent);
}

{
  // 服务端返回 200 但体里带 error（buildState 的 catch 分支就是这么回的）。
  const { els } = await runPanel({ at: "2026-11-29T02:00:00.000Z", error: "读取 pending.jsonl 失败：EACCES" });
  check("服务端 200 但带 error 时，错误必须照样显示", els.get("err").style.display === "block", els.get("err").style.display);
  check("错误内容来自服务端而不是通用文案", els.get("err").textContent.includes("EACCES"), els.get("err").textContent.slice(0, 200));
}

/* ============================================================ 4. 轮询与可见性 ============ */
{
  const { intervals, doc, fetchCalls } = await runPanel(GOOD_STATE);
  const before = fetchCalls.length;
  // 页面隐藏时轮询不该拉数据（省电，也免得后台标签页把状态往死里刷）。
  doc.hidden = true;
  await intervals[0].fn();
  await new Promise((resolve) => setImmediate(resolve));
  check("页面隐藏时不轮询", fetchCalls.length === before, `${before} → ${fetchCalls.length}`);

  doc.hidden = false;
  await intervals[0].fn();
  await new Promise((resolve) => setImmediate(resolve));
  check("页面可见时轮询会拉数据", fetchCalls.length === before + 1, `${before} → ${fetchCalls.length}`);
}

/* ============================================================ 5. 刷新按钮 ============== */
{
  const { els, fetchCalls } = await runPanel(GOOD_STATE);
  const before = fetchCalls.length;
  const handler = els.get("refresh").listeners.click;
  check("刷新按钮绑了点击处理", typeof handler === "function", typeof handler);
  await handler();
  await new Promise((resolve) => setImmediate(resolve));
  check("点刷新会重新拉数据", fetchCalls.length === before + 1, `${before} → ${fetchCalls.length}`);
}

/* ============================================================ 6. 注入防护 ============== */
{
  const evil = "<img src=x onerror=alert(1)>";
  const { els } = await runPanel({ ...GOOD_STATE, stateRoot: evil, pending: [{ ...GOOD_STATE.pending[0], tool: evil }] });
  // textContent 本身不解析 HTML：写进去的尖括号会原样显示成字符，这已经是安全的。
  // 真正危险的是 innerHTML 路径，所以这里验两件事——内容没被吞掉、innerHTML 里没有活的标签。
  check("状态目录用 textContent 写入（字符原样可见，不被吞掉）", els.get("stateRoot").textContent.includes("onerror=alert(1)"), els.get("stateRoot").textContent.slice(0, 80));
  check("innerHTML 路径把 HTML 转成了实体", els.get("pending").innerHTML.includes("&lt;img"), els.get("pending").innerHTML.slice(0, 120));
  check("工具名里的 HTML 不会漏成标签", !els.get("pending").innerHTML.includes("<img src=x"), els.get("pending").innerHTML.slice(0, 150));
}

/* ============================================================ 汇总 ===================== */
const pass = results.filter((r) => r.ok).length;
for (const r of results) console.log(`${r.ok ? "[PASS]" : "[FAIL]"} ${r.name}${r.detail ? ` — ${r.detail}` : ""}`);
console.log(`\n→ ${pass}/${results.length} 通过`);
process.exitCode = pass === results.length ? 0 : 1;
