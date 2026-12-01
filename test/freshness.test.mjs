// 第 25 轮审查：快照很旧时，面板会不会假装新鲜？
//
// 事故现场（2026-12-01 09:0x）：四个出口各说各话，而且都在说「刚刚」。
//
//   ① lib/client.js 的 fetch 没有时间上限。宿主卡住 → 请求永远 pending →
//      await 永不返回 → 面板停在旧数据上，页脚还写着「每 5 秒刷新」。
//      「请求挂死」和「数据没变」在界面上长得一模一样，用户会以为数字是新的。
//   ② 客户端没有「上次成功刷新」的时钟。读失败时只说「读取状态失败」，
//      用户不知道是刚坏还是坏了半小时。
//   ③ lib/core/state.js 的 `at` 是**读取时刻**，不是**数据时刻**。
//      插件三小时没人用时，`at` 每次读都是现在，页脚于是显示一个新鲜时间戳。
//   ④ lib/panel.js 顶部徽章直接写 `new Date().toLocaleTimeString()` ——
//      浏览器当前时间，和这份数据是什么时候的毫无关系，却摆在最显眼的位置。
//
// 这组测试锁的是「界面不许把旧数据说成新的」，不是「界面好不好看」。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { at, LAYOUT } from "../lib/core/store.js";
import { buildState } from "../lib/core/state.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(HERE, "..");

function tmpState() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "dsh-autonomy-fresh-"));
}

function put(root, name, text) {
  const file = at(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, "utf8");
}

test("buildState 必须同时给出「读取时刻」和「数据时刻」，两者不是一回事", () => {
  const root = tmpState();
  const old = "2026-11-30T00:00:00.000Z";
  put(root, LAYOUT.gates, `{"callId":"c1","tool":"bash","kind":"allow","ts":"${old}"}\n`);

  const s = buildState(root, {});
  assert.equal(typeof s.at, "string", "读取时刻 at 必须还在");
  assert.equal(s.dataAt, old, "数据时刻必须取底层记录里最新的 ts，而不是读取时刻");
  assert.ok(s.dataAgeMs > 0, "数据年龄必须大于 0（数据是过去写的）");
  // 读取时刻和数据时刻必须能分开：数据是 11-30 写的，读取发生在今天。
  assert.notEqual(s.at, s.dataAt);
});

test("数据时刻取 gates 与 events 里较新的那个（只算 gates 会漏掉只写事件的时刻）", () => {
  const root = tmpState();
  const gateTs = "2026-11-30T01:00:00.000Z";
  const eventTs = "2026-11-30T02:00:00.000Z";
  put(root, LAYOUT.gates, `{"callId":"c1","tool":"bash","kind":"allow","ts":"${gateTs}"}\n`);
  put(root, LAYOUT.events, `{"ts":"${eventTs}","type":"anchor/write","id":"A-001"}\n`);

  const s = buildState(root, {});
  assert.equal(s.dataAt, eventTs, "events 里的时刻更新时，要取 events 的");
});

test("空库时数据时刻是 null，不是 0、也不是现在（没数据就是没数据）", () => {
  const root = tmpState();
  const s = buildState(root, {});
  assert.equal(s.dataAt, null, "空库不许拿当前时间冒充数据时刻");
  assert.equal(s.dataAgeMs, null, "空库的数据年龄是「不知道」，不是 0");
});

test("客户端的 fetch 必须有时间上限（挂死的请求会让界面假装在刷新）", () => {
  const src = fs.readFileSync(path.join(PKG_ROOT, "lib", "client.js"), "utf8");
  assert.match(src, /FETCH_TIMEOUT_MS\s*=/, "客户端必须定义读取超时上限");
  assert.match(src, /AbortController/, "必须用 AbortController 真的把挂死的请求掐断");
  // fetch 调用里必须带上 signal，否则 abort 只是摆设。
  const fetchBlock = src.slice(src.indexOf("await fetch(STATE_URL"));
  assert.match(fetchBlock.slice(0, 400), /signal:\s*controller\.signal/, "fetch 必须带 signal");
  // 超时必须报成「超时」，不能报成普通错误 —— 用户要知道是超时不是拒绝。
  assert.match(src, /读取超时/, "超时要单独说，不能混进普通错误文案");
});

test("客户端必须记「上次成功刷新」，读失败时要能说出已经多久没更新", () => {
  const src = fs.readFileSync(path.join(PKG_ROOT, "lib", "client.js"), "utf8");
  assert.match(src, /lastSuccessAt/, "客户端必须记录上一次成功读取的时刻");
  assert.match(src, /上一次成功读取/, "读失败时必须报出上一次成功读取的时刻");
});

test("页脚必须分清「读取于」与「数据最新于」，不许只给一个新鲜时间戳", () => {
  const src = fs.readFileSync(path.join(PKG_ROOT, "lib", "client.js"), "utf8");
  assert.match(src, /读取于/, "页脚要有读取时刻");
  assert.match(src, /数据最新于/, "页脚要有数据时刻");
  // 以前只有一个「快照」字样，读起来像「数据是此刻的」。
  assert.doesNotMatch(src, /"快照"/, "不许再用一个「快照」把两个时刻混成一个");
});

test("数据很久没变时，页面必须主动说明（数字旧不是坏了，但必须说出来）", () => {
  const src = fs.readFileSync(path.join(PKG_ROOT, "lib", "client.js"), "utf8");
  assert.match(src, /staleHint/, "必须有「数据旧」的提示逻辑");
  assert.match(src, /dataAgeMs/, "必须用服务端给的数据年龄判断新旧");
});

test("独立 HTML 控制台不许拿浏览器当前时间冒充数据时间（第 25 轮）", () => {
  const src = fs.readFileSync(path.join(PKG_ROOT, "lib", "panel.js"), "utf8");
  assert.doesNotMatch(
    src,
    /toLocaleTimeString\('zh-CN'\)/,
    "panel.js 不许用浏览器当前时间当时间戳",
  );
  assert.match(src, /数据最新于/, "panel.js 必须显示数据时刻");
  assert.match(src, /读取于/, "panel.js 必须显示读取时刻");
  assert.match(src, /AbortController/, "panel.js 的 fetch 也必须有超时上限");
});

test("命令行 status 必须报数据时刻（三个入口对同一个问题要给同一个答案）", () => {
  const src = fs.readFileSync(path.join(PKG_ROOT, "bin", "autonomy.mjs"), "utf8");
  assert.match(src, /数据时刻/, "CLI status 必须报数据时刻");
  const toolsSrc = fs.readFileSync(path.join(PKG_ROOT, "lib", "tools.js"), "utf8");
  assert.match(toolsSrc, /数据时刻/, "autonomy_state 工具也必须报数据时刻");
});
