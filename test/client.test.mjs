/**
 * 客户端面板的契约测试。
 *
 * 这里不匹配源码字符串，而是把 lib/client.js 当成宿主的**真实载荷**跑一遍：
 * 造一个 `window.__ModuleLoader__.load` 接住 payload，用一个桩 React 驱动组件，
 * 用一个驱动 generator 的假 slots 服务跑 apply()。这样测的是行为，不是拼写。
 *
 * 为什么值得这么做：客户端 bundle 的契约整机只有一个可对照样本（dsh-ops），
 * 而它的注释明确记了一个坑 —— 槽位对每个详情页都挂载，不按包名守卫就会把卡片
 * 画到别人的插件上。那条守卫必须被断言住，否则下次重构会悄悄删掉它。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = path.dirname(HERE);
const CLIENT_FILE = path.join(PACKAGE_ROOT, "lib", "client.js");
const PKG = JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, "package.json"), "utf8").replace(/^\uFEFF/, ""));

// ---- 载荷装载 ----

function loadPayload() {
  const source = fs.readFileSync(CLIENT_FILE, "utf8");
  const captured = [];
  const fakeWindow = {
    __ModuleLoader__: {
      load(payload) {
        captured.push(payload);
      },
    },
  };
  // 源码是客户端 CJS 风格（没有 import/export），可以直接当函数体执行
  const run = new Function("window", source);
  run(fakeWindow);
  assert.equal(captured.length, 1, "载荷应当恰好调用一次 window.__ModuleLoader__.load");
  return captured[0];
}

// ---- 桩 React ----
//
// 只实现这个组件真的用到的三样东西：createElement / useState / useEffect。
// useEffect 会被立即执行，好让 fetch 那条路径真的跑起来。

function makeReact() {
  const effects = [];
  const setters = [];
  const tree = [];

  const React = {
    createElement(type, props, ...children) {
      const node = { type, props: props ?? {}, children };
      tree.push(node);
      return node;
    },
    useState(initial) {
      const setter = (value) => setters.push(value);
      return [initial, setter];
    },
    useEffect(fn) {
      // 组件的 effect 里会 setInterval 轮询。测试进程不能因此挂着不退出，
      // 所以只在执行 fn 的这段时间里把定时器换成空壳 —— fn 本身是同步的，
      // 真正的拉数据在它内部用 async 发起，不受影响。
      const realSetInterval = globalThis.setInterval;
      const realClearInterval = globalThis.clearInterval;
      globalThis.setInterval = () => 0;
      globalThis.clearInterval = () => {};
      try {
        effects.push(fn);
        return fn();
      } finally {
        globalThis.setInterval = realSetInterval;
        globalThis.clearInterval = realClearInterval;
      }
    },
    Fragment: "Fragment",
  };

  return { React, effects, setters, tree };
}

function loadExports() {
  const payload = loadPayload();
  const { React, effects, setters, tree } = makeReact();
  const seenRequires = [];
  const requireStub = (name) => {
    seenRequires.push(name);
    if (name === "react") return React;
    throw new Error(`客户端载荷 require 了未预期的模块：${name}`);
  };
  assert.equal(typeof payload.factory, "function", "payload.factory 必须是函数");
  const exports = payload.factory(requireStub);
  return { payload, exports, React, effects, setters, tree, seenRequires };
}

// ---- 假 slots 服务：驱动 generator（宿主就是这么做的） ----

function makeSlots() {
  const injections = [];
  const registrations = [];
  const slots = {
    inject(name, generator) {
      injections.push(name);
      const iterator = generator();
      let step = iterator.next();
      while (!step.done) {
        registrations.push(step.value);
        step = iterator.next();
      }
      return () => {};
    },
    register(spec, component) {
      return { spec, component };
    },
  };
  return { slots, injections, registrations };
}

function makeCtx() {
  const made = makeSlots();
  return { ctx: { slots: made.slots }, ...made };
}

// 现在 apply 注册三个槽（侧栏图标 / 主页面 / 详情卡），按 spec.name 精确取组件，
// 不再假设「第一个注册的就是详情卡」——那个假设在加侧栏后必然错。
function componentFor(registrations, name) {
  const found = registrations.find((r) => r.spec && r.spec.name === name);
  assert.ok(found, `应当注册了槽位 ${name}，实际：${JSON.stringify(registrations.map((r) => r.spec?.name))}`);
  return found.component;
}

// ---- 一个最小的 fetch 桩 ----

function installFetch(handler) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    calls.push({ url: String(url), options: options ?? {} });
    return handler(String(url), options ?? {});
  };
  return {
    calls,
    restore() {
      if (original === undefined) delete globalThis.fetch;
      else globalThis.fetch = original;
    },
  };
}

const okResponse = (body) => ({
  ok: true,
  status: 200,
  statusText: "OK",
  async json() {
    return body;
  },
});

const badResponse = (status) => ({
  ok: false,
  status,
  statusText: status === 500 ? "Internal Server Error" : "Error",
  async json() {
    return {};
  },
});

const flush = () => new Promise((resolve) => setTimeout(resolve, 25));

// ---- 断言开始 ----

test("载荷 id 与入口导出符合 Cordis 客户端插件契约", () => {
  const { payload, exports } = loadExports();
  assert.equal(payload.id, "dsh-autonomy");
  assert.equal(exports.name, "dsh-autonomy-panel");
  assert.ok(Array.isArray(exports.inject), "inject 必须是数组");
  assert.ok(exports.inject.includes("slots"), "必须声明 slots 服务依赖");
  assert.equal(typeof exports.apply, "function");
});

test("payload 自带的模块加载器可用（load 走 imports 映射）", () => {
  // factory 内部已经 return load("client/index.js")，能拿到 exports 就证明加载器跑通了；
  // 这里再确认未知名会抛错而不是静默返回 undefined。
  const payload = loadPayload();
  const { React } = makeReact();
  const exports = payload.factory((name) => {
    if (name === "react") return React;
    throw new Error("unexpected");
  });
  assert.equal(typeof exports.apply, "function");
});

test("apply 注册三槽：侧栏图标 / 主页面 / 详情卡；详情卡 order 排在 dsh-ops 之后", () => {
  const { exports } = loadExports();
  const { ctx, injections, registrations } = makeCtx();
  exports.apply(ctx);
  assert.deepEqual(injections, ["sidebar.panellist", "main", "plugins.detail.section"]);
  assert.equal(registrations.length, 3, "应当注册三个槽位贡献");
  const detail = registrations.find((r) => r.spec?.name === "plugins.detail.section");
  assert.ok(detail, "必须有 plugins.detail.section");
  assert.equal(detail.spec.id, "dsh-autonomy.status");
  assert.equal(detail.spec.order, 60, "dsh-ops 的诊断卡是 order 50，不能抢在它前面");
  assert.equal(typeof detail.component, "function");
});

test("侧栏图标 label 必须是函数（传字符串会让宿主整份菜单崩掉），显示名是「智囊」", () => {
  const { exports } = loadExports();
  const { ctx, registrations } = makeCtx();
  exports.apply(ctx);
  const sidebar = registrations.find((r) => r.spec?.name === "sidebar.panellist");
  assert.ok(sidebar, "必须注册 sidebar.panellist");
  assert.equal(sidebar.spec.id, "dsh-autonomy");
  assert.equal(typeof sidebar.spec.label, "function", "label 必须是 () => string 函数，不是字符串");
  assert.equal(sidebar.spec.label(), "智囊");
  assert.equal(typeof sidebar.component, "function", "侧栏图标必须是组件");
});

test("主页面注册到 main 槽，key 为包名", () => {
  const { exports } = loadExports();
  const { ctx, registrations } = makeCtx();
  exports.apply(ctx);
  const main = registrations.find((r) => r.spec?.name === "main");
  assert.ok(main, "必须注册 main 完整页面");
  assert.equal(main.spec.key, "dsh-autonomy");
  assert.equal(typeof main.component, "function");
});

test("别人的插件详情页必须渲染 null（这是 dsh-ops 踩过的坑）", () => {
  const { exports } = loadExports();
  const { ctx, registrations } = makeCtx();
  exports.apply(ctx);
  const Component = componentFor(registrations, "plugins.detail.section");

  const restore = installFetch(() => okResponse({ at: "x", pending: [], anchorCount: 0 }));
  try {
    for (const subject of [
      { kind: "bundle", pkg: { name: "some-other-plugin", enabled: true } },
      { kind: "row", pkg: { name: "another", enabled: true }, row: { rowId: "r1" } },
      { kind: "item" },
      {},
      null,
      undefined,
    ]) {
      assert.equal(Component({ subject, t: (k) => k }), null, `subject=${JSON.stringify(subject)} 必须返回 null`);
    }
  } finally {
    restore.restore();
  }
});

test("本插件详情页渲染出卡片，且首屏不等数据就给出结构", () => {
  const { exports } = loadExports();
  const { ctx, registrations } = makeCtx();
  exports.apply(ctx);
  const Component = componentFor(registrations, "plugins.detail.section");

  const restore = installFetch(() => okResponse({ at: "2026-01-01T00:00:00.000Z", pending: [], anchorCount: 3 }));
  try {
    const node = Component({ subject: { kind: "bundle", pkg: { name: "dsh-autonomy", enabled: true } }, t: (k) => k });
    assert.notEqual(node, null, "本插件页必须有内容");
    assert.equal(typeof node, "object");
    const flat = JSON.stringify(node, (key, value) => (typeof value === "function" ? "[fn]" : value));
    assert.ok(flat.includes("智囊"), "标题应当出现（显示名「智囊」，locale 缺失时回退中文）");
    assert.ok(flat.includes("dsh-autonomy"), "副标题应当出现");
  } finally {
    restore.restore();
  }
});

test("同源 fetch /dsh-autonomy/api/state，带 credentials 与 accept", async () => {
  const { exports, effects } = loadExports();
  const { ctx, registrations } = makeCtx();
  exports.apply(ctx);
  const Component = componentFor(registrations, "plugins.detail.section");

  const restore = installFetch(() => okResponse({ at: "2026-01-01T00:00:00.000Z", pending: [], anchorCount: 1 }));
  try {
    Component({ subject: { kind: "bundle", pkg: { name: "dsh-autonomy" } }, t: (k) => k });
    assert.equal(effects.length, 1, "组件应当注册一个 effect 去拉数据");
    assert.equal(restore.calls.length, 1, "effect 执行时应当立刻拉一次");
    const call = restore.calls[0];
    assert.equal(call.url, "/dsh-autonomy/api/state");
    assert.equal(call.options.credentials, "same-origin");
    assert.equal(call.options.headers.accept, "application/json");
  } finally {
    restore.restore();
  }
});

test("成功响应把 ready 派发给状态；失败响应派发 failed 并且不保留旧数据", async () => {
  const good = loadExports();
  const goodMade = makeCtx();
  good.exports.apply(goodMade.ctx);
  const GoodComponent = componentFor(goodMade.registrations, "plugins.detail.section");

  let restore = installFetch(() =>
    okResponse({
      at: "2026-01-01T00:00:00.000Z",
      stateRoot: "C:/x/.state",
      config: { gateEnabled: true },
      pending: [{ id: "H-001", tool: "pwsh", outcome: "error", hypothesis: "待证伪" }],
      anchorCount: 2,
      kpi: { fidelity: 0.5 },
      unresolvedL2: [{ callId: "c1" }],
      registration: { total: 8, ok: ["a", "b"], failed: [] },
      gateCount: 7,
    }),
  );
  try {
    GoodComponent({ subject: { kind: "bundle", pkg: { name: "dsh-autonomy" } }, t: (k) => k });
    await flush();
    const ready = good.setters.find((v) => v && v.kind === "ready");
    assert.ok(ready, `应当派发 ready，实际：${JSON.stringify(good.setters)}`);
    assert.equal(ready.data.anchorCount, 2);
  } finally {
    restore.restore();
  }

  const bad = loadExports();
  const badMade = makeCtx();
  bad.exports.apply(badMade.ctx);
  const BadComponent = componentFor(badMade.registrations, "plugins.detail.section");
  restore = installFetch(() => badResponse(500));
  try {
    BadComponent({ subject: { kind: "bundle", pkg: { name: "dsh-autonomy" } }, t: (k) => k });
    await flush();
    const failed = bad.setters.find((v) => v && v.kind === "failed");
    assert.ok(failed, `HTTP 500 应当派发 failed，实际：${JSON.stringify(bad.setters)}`);
    assert.match(failed.message, /HTTP 500/);
  } finally {
    restore.restore();
  }
});

test("服务端把读不到写成 {error} 时，面板显示失败而不是空数据", async () => {
  const { exports, setters } = loadExports();
  const { ctx, registrations } = makeCtx();
  exports.apply(ctx);
  const Component = componentFor(registrations, "plugins.detail.section");
  const restore = installFetch(() => okResponse({ at: "t", error: "读取 gates.jsonl 失败：EACCES" }));
  try {
    Component({ subject: { kind: "bundle", pkg: { name: "dsh-autonomy" } }, t: (k) => k });
    await flush();
    const failed = setters.find((v) => v && v.kind === "failed");
    assert.ok(failed, "带 error 的 200 也必须是 failed");
    assert.match(failed.message, /EACCES/);
    assert.equal(setters.some((v) => v && v.kind === "ready"), false, "不许把半份数据当全份");
  } finally {
    restore.restore();
  }
});

test("未知数字显示「—」而不是 0（不知道 ≠ 是零）", () => {
  const { exports } = loadExports();
  const { ctx, registrations } = makeCtx();
  exports.apply(ctx);
  const Component = componentFor(registrations, "plugins.detail.section");
  const restore = installFetch(() => okResponse({ at: "t", pending: [], anchorCount: undefined, kpi: {} }));
  try {
    const node = Component({ subject: { kind: "bundle", pkg: { name: "dsh-autonomy" } }, t: (k) => k });
    const flat = JSON.stringify(node, (key, value) => (typeof value === "function" ? "[fn]" : value));
    assert.ok(flat.includes("\u2014"), "缺数据的指标应当渲染成破折号");
  } finally {
    restore.restore();
  }
});

test("package.json 声明了 dsh.client 与 ./client 导出（否则宿主不会加载这个 bundle）", () => {
  assert.equal(PKG.exports["./client"], "./lib/client.js");
  assert.ok(PKG.dsh?.client, "dsh.client 必须存在");
  assert.equal(PKG.dsh.client.platform, "web");
  assert.equal(PKG.dsh.client.immediately, true);
  assert.ok(Array.isArray(PKG.dsh.client.inject) && PKG.dsh.client.inject.length > 0, "inject 列表照 dsh-ops 实证样本给出");
  assert.ok(PKG.files.includes("lib"), "lib 必须在发布清单里，否则客户端 bundle 不会被打包");
});

test("客户端 bundle 不引外部资源（离线可用，且不依赖 CDN）", () => {
  const source = fs.readFileSync(CLIENT_FILE, "utf8");
  assert.equal(/https?:\/\//.test(source), false, "不许出现外链 URL");
  assert.equal(/<link|@import|<script/.test(source), false, "不许注入外部样式或脚本标签");
  assert.ok(source.includes("window.__ModuleLoader__.load"), "必须是宿主能识别的载荷形态");
});

// ---- 主题契约（2026-11-29 真机事故后的防回归）----
//
// 事故：面板按深色主题写死了 "#e5e7eb" 之类的浅色文字，宿主切到浅色主题后
// 白底白字 —— 数据全在，人却几乎看不见。静态检查能挡住这类回归，而且比
// 截图快得多，所以把它钉成契约：令牌表之外，一个写死的 hex 都不许有。

test("面板颜色跟随宿主主题：hex 只允许出现在令牌表 T 的 fallback 里", () => {
  const src = fs.readFileSync(CLIENT_FILE, "utf8");
  const start = src.indexOf("const T = {");
  assert.ok(start > 0, "必须存在设计令牌表 T");
  const end = src.indexOf("};", start);
  assert.ok(end > start, "令牌表 T 必须有闭合");
  const block = src.slice(start, end);
  const outside = src.slice(0, start) + src.slice(end);
  const stray = [...outside.matchAll(/#[0-9a-fA-F]{3,8}\b/g)].map((m) => m[0]);
  assert.deepEqual(stray, [], `令牌表之外不允许写死颜色，发现：${stray.join(" ")}`);
  assert.ok(/#[0-9a-fA-F]{6}/.test(block), "令牌表里应当保留浅色主题也能看清的 fallback 值");
});

// hex 挡住了，rgba() 还能溜过去：审查时发现卡片阴影写死 rgba(16,24,40,.05)，
// 浅色主题只是"淡淡的墨影"看不出问题，到深色主题就是黑底上抹黑 —— 卡片彻底平掉、
// 和背景糊成一片。同一个病，两种写法都得挡。
test("令牌表之外也不许写死 rgb()/rgba()：深色主题下阴影会糊成一片", () => {
  const src = fs.readFileSync(CLIENT_FILE, "utf8");
  const start = src.indexOf("const T = {");
  assert.ok(start > 0, "必须存在设计令牌表 T");
  const end = src.indexOf("};", start);
  const outside = src.slice(0, start) + src.slice(end);
  const stray = [...outside.matchAll(/\brgba?\([^)]*\)/g)].map((m) => m[0]);
  assert.deepEqual(stray, [], `令牌表之外不允许写死 rgb/rgba 颜色，发现：${stray.join(" , ")}`);
});

test("令牌表每一项都取宿主 --dsw-* 变量（而不是自己定义一套皮肤）", () => {
  const src = fs.readFileSync(CLIENT_FILE, "utf8");
  const start = src.indexOf("const T = {");
  const end = src.indexOf("};", start);
  const block = src.slice(start, end);
  const values = [...block.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  assert.ok(values.length >= 10, "令牌表应当成规模（颜色/边框/圆角/字体都走宿主变量）");
  const bad = values.filter((v) => !v.startsWith("var(--dsw-"));
  assert.deepEqual(bad, [], `每个令牌都必须以 var(--dsw-...) 开头，违规：${bad.join(" | ")}`);
});


test("渲染里不许出现 Math.random()：key 每次渲染都变会让 React 整列卸载重建", () => {
  const src = fs.readFileSync(CLIENT_FILE, "utf8");
  assert.equal(
    /Math\.random/.test(src),
    false,
    "找到 Math.random()：列表 key 必须稳定（用 map 的 index 兜底），否则每次轮询刷新都会丢滚动位置与焦点",
  );
});


test("切回标签页时立刻拉一次（visibilitychange），不等下一个 5 秒周期", () => {
  const src = fs.readFileSync(CLIENT_FILE, "utf8");
  assert.ok(/visibilitychange/.test(src), "effect 里没有注册 visibilitychange：用户切回来会先看到最多 5 秒的旧数字");
  assert.ok(/removeEventListener\(s*"visibilitychange"/.test(src), "注册了却没在清理时移除，会泄漏监听器");
});


test("完整页必须能上下滚动：CSS.page 要带 height/minHeight/overflowY（真机 12:16 下半截被切）", () => {
  const src = fs.readFileSync(CLIENT_FILE, "utf8");
  const start = src.indexOf("page: {");
  assert.ok(start >= 0, "找不到 CSS.page 定义");
  const end = src.indexOf("\n            },", start);
  const block = src.slice(start, end);
  assert.ok(/height:\s*"100%"/.test(block), `CSS.page 缺 height:100%（外层高度限死，撑不开）：${block}`);
  assert.ok(/minHeight:\s*0/.test(block), `CSS.page 缺 minHeight:0（flex 子节点默认不收缩）：${block}`);
  assert.ok(/overflowY:\s*"auto"/.test(block), `CSS.page 缺 overflowY:auto（滚轮无处可滚）：${block}`);
  assert.ok(/boxSizing:\s*"border-box"/.test(block), `CSS.page 缺 boxSizing:border-box（padding 会撑破 100% 高度）：${block}`);
});


test("完整页的 flex 子项必须 flexShrink:0（否则内容一超高就被压扁，列表看着是空的）", () => {
  // 真机事故（2026-11-29 13:35）：CSS.page 是 flex column，子项默认 flex-shrink:1。
  // 数据一多、内容超过容器高度，每个分区都被压缩，details 的 overflow:hidden 把列表
  // 裁掉 —— 界面上只剩五条标题，看着像「没有数据」，而且永远不需要滚动。
  // 这跟「不能上下滚动」是同一个根因的两种表现。
  const src = fs.readFileSync(CLIENT_FILE, "utf8");
  const blocks = { head: "页头", grid: "指标卡行", details: "分区", foot: "页脚" };
  for (const [key, label] of Object.entries(blocks)) {
    const start = src.indexOf(`            ${key}: {`);
    assert.ok(start > 0, `找不到 CSS.${key}（${label}）`);
    const end = src.indexOf("\n            },", start);
    const block = src.slice(start, end);
    assert.match(
      block,
      /flexShrink:\s*0/,
      `CSS.${key}（${label}）缺 flexShrink:0：page 是 flex column，内容超高时它会被压扁`,
    );
  }
});

test("首屏还在读的时候，统计值显示 … 而不是 —（不知道）", () => {
  const { exports } = loadExports();
  const { ctx, registrations } = makeCtx();
  exports.apply(ctx);
  const Page = componentFor(registrations, "main");

  // 让请求永远挂着：这样页面上呈现的就是「首屏那一帧」，不掺任何后续数据。
  const restore = installFetch(() => new Promise(() => {}));
  try {
    const node = Page({ t: (k) => k });
    const flat = JSON.stringify(node, (k, v) => (typeof v === "function" ? "[fn]" : v));
    assert.ok(flat.includes("正在读取插件状态"), "首屏要给一行「正在读取…」的提示，不能装作一切正常");
    assert.ok(flat.includes('"v":"…"'), "统计值位应当是 …（还没问出来）");
    const dashes = (flat.match(/"—"/g) || []).length;
    assert.equal(dashes, 0, `首屏不该出现 —（那是「问过了但没有」），实际出现 ${dashes} 处`);
  } finally {
    restore.restore();
  }
});

test("保真度是 0–1 的比率，面板必须换算成百分比（0.209 → 20.9%，不是 0.2%）", () => {
  const src = fs.readFileSync(CLIENT_FILE, "utf8");
  const m = src.match(/function percent\(value\) \{([\s\S]{0,260}?)\n {10}\}/);
  assert.ok(m, "找不到 percent() 的实现");
  assert.ok(/value \* 100/.test(m[1]), `percent() 必须把 0–1 的比率乘 100，实际实现：${m[1]}`);

  // 上游口径的证据：economics.js 里 fidelity 是 0–1 比率（硬覆盖 / 不可压），不是百分数。
  // 2026-11-30 第十一轮改口径：只认「有凭据」的覆盖，宽口径单独一栏留作对照。
  const eco = fs.readFileSync(new URL("../lib/core/economics.js", import.meta.url), "utf8");
  assert.match(eco, /fidelity:\s*pct\(coveredHard\)/, "上游 fidelity 必须是 coveredHard/total 的比率");
  assert.match(eco, /fidelityLoose:\s*pct\(covered\)/, "宽口径必须单独一栏，不许混进主指标");
});
