/**
 * 第 41 轮守卫：错误传播、状态新鲜度、缓存健康度、面板旧 DOM。
 * 临时目录一律放在包内 .test-tmp/，遵守 AGENTS.md 第二十四条。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = path.dirname(HERE);
const TMP_ROOT = path.join(PACKAGE_ROOT, ".test-tmp");

const { buildState } = await import("../lib/core/state.js");
const { clearReadCache, invalidateReadCache, LAYOUT } = await import("../lib/core/store.js");
const { clearArchiveStatsCache } = await import("../lib/core/archive.js");
const { catalogWriteStats } = await import("../lib/core/catalog.js");
const { panelHTML } = await import("../lib/panel.js");
const { apply } = await import("../lib/index.js");

const flush = () => new Promise((resolve) => setImmediate(resolve));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function freshState(label) {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  const root = fs.mkdtempSync(path.join(TMP_ROOT, "error-freshness-" + label + "-"));
  fs.mkdirSync(path.join(root, "anchors"), { recursive: true });
  fs.mkdirSync(path.join(root, "kb"), { recursive: true });
  return root;
}

function makeJsonl(p, rows = []) {
  const nl = String.fromCharCode(10);
  fs.writeFileSync(p, rows.map((r) => JSON.stringify(r)).join(nl) + (rows.length ? nl : ""), "utf8");
}

function setupFiles(root) {
  makeJsonl(path.join(root, LAYOUT.gates), [{ ts: "2026-12-02T10:00:00.000Z", kind: "ok" }]);
  makeJsonl(path.join(root, LAYOUT.events), []);
  makeJsonl(path.join(root, LAYOUT.pending), []);
  makeJsonl(path.join(root, LAYOUT.evidenceLedger), []);
  makeJsonl(path.join(root, LAYOUT.recallHits), []);
}

function clearCaches() {
  clearReadCache();
  clearArchiveStatsCache();
}

function cleanup(root) {
  clearCaches();
  fs.rmSync(root, { recursive: true, force: true });
}

function replaceWithDir(file) {
  fs.rmSync(file, { recursive: true, force: true });
  fs.mkdirSync(file, { recursive: false });
  invalidateReadCache(file);
  clearCaches();
}

function callState(handler) {
  return new Promise((resolve) => {
    let head = null;
    const res = {
      writeHead(status, headers) { head = { status, headers }; },
      end(payload) { resolve({ head, body: JSON.parse(payload) }); },
    };
    Promise.resolve(handler({ headers: {} }, res)).catch((e) => resolve({ thrown: String(e?.message ?? e) }));
  });
}

function mountApply(root) {
  const handlers = new Map();
  const webServer = { register(spec) { handlers.set(spec.path, spec.handler); } };
  const ctx = {
    webServer,
    logger: { info() {}, warn() {}, error() {} },
    effect(fn) { return typeof fn === "function" ? fn() : () => {}; },
    on() {},
    inject(names, cb) { if (names.every((n) => this[n] !== undefined)) cb(this); },
  };
  apply(ctx, { stateDir: root });
  const handler = handlers.get("/dsh-autonomy/api/state");
  assert.ok(handler, "apply 必须注册 /dsh-autonomy/api/state");
  return handler;
}

function extractScript(html) {
  const start = html.indexOf("<script>");
  const end = html.indexOf("</script>", start);
  assert.ok(start >= 0 && end > start, "panelHTML 必须带内联脚本");
  return html.slice(start + "<script>".length, end);
}

function makeDom() {
  const els = new Map();
  const make = () => ({
    innerHTML: "",
    textContent: "",
    style: {},
    listeners: {},
    addEventListener(type, fn) { this.listeners[type] = fn; },
    removeEventListener(type) { delete this.listeners[type]; },
  });
  const document = {
    hidden: false,
    getElementById(id) {
      if (!els.has(id)) els.set(id, make());
      return els.get(id);
    },
    addEventListener() {},
    removeEventListener() {},
  };
  return { document, els };
}

const GOOD_STATE = {
  at: "2026-12-02T12:00:00.000Z",
  dataAt: "2026-12-02T11:59:00.000Z",
  dataAgeMs: 60000,
  stateRoot: "C:\\state",
  config: { gateEnabled: true },
  objectives: [{ id: "O-001", status: "active", title: "继续审查" }],
  pending: [{ id: "H-001", status: "open" }],
  triage: { refutable: 0 },
  audit: { bad: 0, warn: 0, ok: 7, verdict: "ok", top: null },
  kpi: { fidelity: 0.425 },
  pinned: ["失败原因不可压"],
  steps: { count: 1, lastTool: "autonomy_state" },
  registration: { ok: 11, failed: 0 },
  registrationReadFailed: false,
  tools: { entries: { autonomy_state: { calls: 1, ok: 1, failed: 0 } } },
  unresolvedL2: [],
  anchorCount: 206,
  gateCount: 4000,
  gateLatest: null,
  archives: {},
  cacheHealth: {
    readJsonl: { files: 1, bytes: 12, maxBytes: 33554432, hits: 9, misses: 3, reads: 4, evictions: 1, oversized: 2 },
    catalog: { writes: 5, pending: 1, exitHookRegistered: true },
    archive: { files: 2, hits: 7, misses: 2 },
  },
};

function okResponse(body) {
  return { ok: true, status: 200, statusText: "OK", async json() { return body; } };
}

function badResponse(status = 500) {
  return { ok: false, status, statusText: status === 500 ? "Internal Server Error" : "Error", async json() { return {}; } };
}

async function runPanelSequence(responses) {
  const src = extractScript(panelHTML({}));
  const { document, els } = makeDom();
  let n = 0;
  let intervalFn = null;
  const fetchStub = async () => responses[Math.min(n++, responses.length - 1)];
  const setIntervalStub = (fn) => { intervalFn = fn; return 1; };
  const clearIntervalStub = () => {};
  new Function("document", "fetch", "setInterval", "clearInterval", src)(document, fetchStub, setIntervalStub, clearIntervalStub);
  await flush();
  await flush();
  return {
    els,
    async next() {
      assert.ok(intervalFn, "面板必须注册 5 秒轮询");
      await intervalFn();
      await flush();
      await flush();
    },
  };
}

test("局部读失败必须冒泡，不能吞成 audit=null 或 archives={}", () => {
  let root = freshState("selfaudit");
  try {
    setupFiles(root);
    replaceWithDir(path.join(root, LAYOUT.recallHits));
    assert.throws(() => buildState(root, {}), /自检统计读取失败/);
  } finally { cleanup(root); }

  root = freshState("archive");
  try {
    setupFiles(root);
    fs.mkdirSync(path.join(root, LAYOUT.gates + ".archive.jsonl"), { recursive: false });
    clearCaches();
    assert.throws(() => buildState(root, {}), /归档统计读取失败/);
  } finally { cleanup(root); }
});

test("buildState 必须带 cacheHealth，用户能看见读缓存/工具账本/归档缓存", () => {
  const root = freshState("cachehealth");
  try {
    setupFiles(root);
    clearCaches();
    const snap = buildState(root, {});
    assert.ok(snap.cacheHealth, "快照缺少 cacheHealth");
    for (const k of ["hits", "misses", "reads", "evictions", "oversized"]) {
      assert.equal(typeof snap.cacheHealth.readJsonl[k], "number", "readJsonl." + k);
    }
    assert.equal(typeof snap.cacheHealth.catalog.writes, "number");
    assert.equal(typeof snap.cacheHealth.catalog.pending, "number");
    assert.equal(snap.cacheHealth.catalog.exitHookRegistered, true);
    assert.equal(typeof snap.cacheHealth.archive.files, "number");
    assert.equal(typeof snap.cacheHealth.archive.hits, "number");
    assert.equal(typeof snap.cacheHealth.archive.misses, "number");
    assert.equal(catalogWriteStats(root).exitHookRegistered, true);
  } finally { cleanup(root); }
});

test("TTL 内状态指纹变化必须让失败和恢复都立刻可见，错误 body 不得复用", async () => {
  const oldTtl = process.env.DSH_AUTONOMY_STATE_TTL_MS;
  process.env.DSH_AUTONOMY_STATE_TTL_MS = "3000";
  const roots = [];
  try {
    const root = freshState("ttl");
    roots.push(root);
    setupFiles(root);
    clearCaches();
    const handler = mountApply(root);
    const ok1 = await callState(handler);
    assert.equal(ok1.body.error ?? null, null);
    assert.ok(ok1.body.cacheHealth);

    await sleep(5);
    replaceWithDir(path.join(root, LAYOUT.evidenceLedger));
    const bad = await callState(handler);
    assert.match(String(bad.body.error ?? ""), /EISDIR|自检统计读取失败|归档统计读取失败|账本读取时消失/);
    assert.notEqual(bad.body.at, ok1.body.at, "成功快照不得在 TTL 内遮住失败");

    await sleep(5);
    fs.rmSync(path.join(root, LAYOUT.evidenceLedger), { recursive: true, force: true });
    makeJsonl(path.join(root, LAYOUT.evidenceLedger), []);
    invalidateReadCache(path.join(root, LAYOUT.evidenceLedger));
    clearCaches();
    const recovered = await callState(handler);
    assert.equal(recovered.body.error ?? null, null, "恢复后不得复用旧 error");
    assert.notEqual(recovered.body.at, bad.body.at, "恢复后的成功快照必须是新读的");

    const badRoot = freshState("ttl-error");
    roots.push(badRoot);
    setupFiles(badRoot);
    replaceWithDir(path.join(badRoot, LAYOUT.evidenceLedger));
    const h2 = mountApply(badRoot);
    const e1 = await callState(h2);
    await sleep(5);
    const e2 = await callState(h2);
    assert.match(String(e1.body.error ?? ""), /EISDIR|自检统计读取失败|归档统计读取失败|账本读取时消失/);
    assert.match(String(e2.body.error ?? ""), /EISDIR|自检统计读取失败|归档统计读取失败|账本读取时消失/);
    assert.notEqual(e2.body.at, e1.body.at, "TTL 内每次错误都必须现算，不得复用旧 at");
  } finally {
    if (oldTtl === undefined) delete process.env.DSH_AUTONOMY_STATE_TTL_MS;
    else process.env.DSH_AUTONOMY_STATE_TTL_MS = oldTtl;
    for (const root of roots) cleanup(root);
  }
});

test("HTML 面板 HTTP 500 后六张卡不得保留旧数字", async () => {
  const panel = await runPanelSequence([okResponse(GOOD_STATE), badResponse(500)]);
  const before = String(panel.els.get("cards")?.innerHTML ?? "");
  assert.ok(before.includes("206") && before.includes("4000"), "首拉必须真的渲染出旧数字");
  await panel.next();
  const after = String(panel.els.get("cards")?.innerHTML ?? "");
  assert.ok(!after.includes("206") && !after.includes("4000"), "HTTP 500 后 cards 仍保留旧数字");
  const err = String(panel.els.get("err")?.textContent ?? "");
  assert.ok(err.includes("读取 /dsh-autonomy/api/state 失败"), "错误条必须说明读取失败");
  assert.ok(err.includes("面板不会用旧数据假装成功"), "错误条必须说明不用旧数据假装成功");
});

function makeReactLoop() {
  let slots = [];
  let index = 0;
  let effects = [];
  let dirty = false;
  let frameNodes = [];
  const nodes = [];
  let intervalFn = null;
  const React = {
    createElement(type, props, ...children) {
      const node = { type, props: props ?? {}, children: children.length === 1 ? children[0] : children };
      frameNodes.push(node);
      nodes.push(node);
      return node;
    },
    Fragment: "Fragment",
    useState(initial) {
      const i = index++;
      if (!(i in slots)) slots[i] = typeof initial === "function" ? initial() : initial;
      return [slots[i], (next) => {
        const value = typeof next === "function" ? next(slots[i]) : next;
        if (Object.is(value, slots[i])) return;
        slots[i] = value;
        dirty = true;
      }];
    },
    useEffect(fn, deps) {
      const i = index++;
      const prev = slots[i];
      const changed = !prev || !deps || deps.length !== prev.deps.length || deps.some((dep, k) => !Object.is(dep, prev.deps[k]));
      if (changed) effects.push(fn);
      slots[i] = { deps: deps ?? null };
    },
    useRef(initial) {
      const i = index++;
      if (!(i in slots)) slots[i] = { current: initial };
      return slots[i];
    },
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn(),
  };
  return {
    React,
    nodes,
    intervalFn: () => intervalFn,
    begin() { index = 0; effects = []; dirty = false; frameNodes = []; },
    frameNodes: () => frameNodes,
    isDirty: () => dirty,
    runEffects() {
      const realSetInterval = globalThis.setInterval;
      const realClearInterval = globalThis.clearInterval;
      globalThis.setInterval = (fn) => { intervalFn = fn; return 1; };
      globalThis.clearInterval = () => {};
      try { for (const fn of effects) fn(); }
      finally {
        globalThis.setInterval = realSetInterval;
        globalThis.clearInterval = realClearInterval;
      }
    },
  };
}

function makeSlots() {
  const registrations = [];
  return {
    registrations,
    inject(name, generator) { for (const reg of generator()) registrations.push({ slot: name, ...reg }); },
    register(spec, component) { return { spec, component }; },
  };
}

function makeClientCtx() {
  const slots = makeSlots();
  return { ctx: { slots }, registrations: slots.registrations };
}

function componentFor(registrations, name) {
  return registrations.find((r) => r.spec.name === name)?.component;
}

function loadClient(loop) {
  const source = fs.readFileSync(path.join(PACKAGE_ROOT, "lib/client.js"), "utf8");
  let payload = null;
  const fakeWindow = { __ModuleLoader__: { load(p) { payload = p; } } };
  new Function("window", source)(fakeWindow);
  assert.ok(payload, "client.js 必须调用 window.__ModuleLoader__.load");
  const exported = payload.factory((name) => {
    if (name === "react") return loop.React;
    throw new Error("客户端载荷 require 了未预期的模块：" + name);
  });
  return exported;
}

async function renderStable(Component, props, loop) {
  for (let round = 1; round <= 8; round += 1) {
    loop.begin();
    let tree = null;
    assert.doesNotThrow(() => { tree = Component(props); }, "第 " + round + " 轮渲染抛错");
    loop.runEffects();
    await sleep(25);
    if (!loop.isDirty()) return { tree, nodes: loop.frameNodes() };
  }
  assert.fail("组件渲染 8 轮仍未稳定");
}

test("React 完整页 ready→failed 后稳定帧不得保留旧数字", async () => {
  const loop = makeReactLoop();
  const oldFetch = globalThis.fetch;
  const oldDocument = globalThis.document;
  let n = 0;
  const responses = [okResponse(GOOD_STATE), badResponse(500)];
  globalThis.fetch = async () => responses[Math.min(n++, responses.length - 1)];
  globalThis.document = { hidden: false, addEventListener() {}, removeEventListener() {} };
  try {
    const exported = loadClient(loop);
    const { ctx, registrations } = makeClientCtx();
    exported.apply(ctx);
    const Component = componentFor(registrations, "main");
    assert.ok(Component, "main 槽必须注册完整页");

    const ready = await renderStable(Component, { t: (k) => k }, loop);
    const readyFlat = JSON.stringify(ready.nodes, (k, v) => (typeof v === "function" ? "[fn]" : v));
    assert.ok(readyFlat.includes("206") && readyFlat.includes("4000"), "ready 帧必须渲染旧数字");
    assert.ok(readyFlat.includes("缓存健康度") || readyFlat.includes("读缓存"), "ready 帧必须露出缓存健康度");

    const intervalFn = loop.intervalFn();
    assert.ok(intervalFn, "React 完整页必须注册 5 秒轮询");
    await intervalFn();
    await sleep(25);
    const failed = await renderStable(Component, { t: (k) => k }, loop);
    const failedFlat = JSON.stringify(failed.nodes, (k, v) => (typeof v === "function" ? "[fn]" : v));
    assert.ok(failedFlat.includes("读取状态失败"), "failed 帧必须显示读取状态失败");
    assert.ok(!failedFlat.includes("206") && !failedFlat.includes("4000"), "failed 帧仍保留旧数字");
  } finally {
    globalThis.fetch = oldFetch;
    if (oldDocument === undefined) delete globalThis.document;
    else globalThis.document = oldDocument;
  }
});

test("CLI 非 json status 必须露出缓存健康度，且静态源码出口都带 cacheHealth", () => {
  const root = freshState("cli");
  try {
    setupFiles(root);
    clearCaches();
    const result = spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "bin/autonomy.mjs"), "status"], {
      env: { ...process.env, DSH_AUTONOMY_STATE: root },
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    const stdout = String(result.stdout ?? "");
    assert.ok(stdout.includes("缓存健康度"), "CLI 人读输出缺少缓存健康度");
    assert.ok(stdout.includes("exitHook"), "CLI 人读输出缺少 exitHook");
  } finally { cleanup(root); }

  const sources = ["lib/core/state.js", "lib/client.js", "lib/panel.js", "bin/autonomy.mjs"];
  for (const rel of sources) {
    const text = fs.readFileSync(path.join(PACKAGE_ROOT, rel), "utf8");
    assert.ok(text.includes("cacheHealth"), rel + " 缺少 cacheHealth");
  }
});
