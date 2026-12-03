/**
 * 第 46 轮守卫：状态 ticker 的 ghost state —— 清理之后不许被下一次请求重新启动。
 *
 * 为什么必须做成行为测试，而不是钉字符串：既有 HTTP 测试的 `ctx.effect(fn)` 执行了 fn
 * 但把返回的 dispose 直接丢掉，于是「清理函数根本没接上」这类缺陷在那些测试里永远是绿的。
 * 第 46 轮实测踩到的正是这个坑：`startStateTicker()` 只判 `stateTicker`，不判 `stateTickerDisposed`，
 * 清理时状态被置 null，下一次 `readState()` 又把 ticker 启动起来 —— 清理等于没做，
 * 症状是插件重载后旧闭包带着旧 stateRoot 每 2 秒继续聚合写盘，而面板上一片正常。
 *
 * 临时目录放在包内 .test-tmp/（AGENTS.md 第二十四条）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const HERE = import.meta.dirname ?? path.dirname(new URL(import.meta.url).pathname);
const PACKAGE_ROOT = path.dirname(HERE);
const TMP_ROOT = path.join(PACKAGE_ROOT, ".test-tmp");

const { apply } = await import("../lib/index.js");
const { clearReadCache, LAYOUT } = await import("../lib/core/store.js");

function freshState(label) {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  const root = fs.mkdtempSync(path.join(TMP_ROOT, `ticker-lifecycle-${label}-`));
  fs.mkdirSync(path.join(root, "anchors"), { recursive: true });
  fs.mkdirSync(path.join(root, "kb"), { recursive: true });
  return root;
}

function makeJsonl(file, rows = []) {
  const nl = String.fromCharCode(10);
  const body = rows.map((row) => JSON.stringify(row)).join(nl);
  fs.writeFileSync(file, rows.length ? body + nl : "", "utf8");
}

function setupFiles(root) {
  makeJsonl(path.join(root, LAYOUT.gates), [{ ts: "2026-12-03T09:00:00.000Z", kind: "ok" }]);
  makeJsonl(path.join(root, LAYOUT.events), []);
  makeJsonl(path.join(root, LAYOUT.pending), []);
  makeJsonl(path.join(root, LAYOUT.evidenceLedger), []);
  makeJsonl(path.join(root, LAYOUT.recallHits), []);
}

test("ticker 清理之后，下一次请求不许再排延迟器（ghost state 回归）", async () => {
  const root = freshState("ghost");
  setupFiles(root);

  const timers = [];
  const realSetTimeout = globalThis.setTimeout;
  // 只统计 ≥1 秒的延迟器：ticker 的 boot 是 3000ms，其它短延迟与本次判据无关。
  globalThis.setTimeout = (fn, delay, ...rest) => {
    const handle = realSetTimeout(fn, delay, ...rest);
    if (Number(delay) >= 1000) timers.push({ delay: Number(delay), handle });
    return handle;
  };

  const handlers = new Map();
  const disposers = [];
  const ctx = {
    webServer: {
      register(spec) {
        handlers.set(spec.path, spec.handler);
      },
    },
    logger: { info() {}, warn() {}, error() {} },
    // 关键差别：这里把 dispose 收下来，既有测试是直接丢掉的。
    effect(fn, label) {
      const dispose = typeof fn === "function" ? fn() : null;
      if (typeof dispose === "function") disposers.push({ label, dispose });
      return dispose;
    },
    on() {},
    inject(names, callback) {
      if (names.every((name) => this[name] !== undefined)) callback(this);
    },
  };

  try {
    apply(ctx, { stateDir: root });

    const handler = handlers.get("/dsh-autonomy/api/state");
    assert.ok(handler, "apply 必须注册 /dsh-autonomy/api/state");

    const call = () =>
      new Promise((resolve) => {
        const res = { writeHead() {}, end() { resolve(); } };
        Promise.resolve(handler({ headers: {} }, res)).catch((error) => resolve(error));
      });

    await call();
    const afterFirst = timers.length;
    assert.ok(afterFirst >= 1, `第一次请求应启动 ticker（观测到 ${afterFirst} 个 ≥1s 延迟器）`);
    assert.ok(
      timers.every((item) => item.delay === 3000 || item.delay > 1000),
      `ticker 的 boot 应是 3000ms 级别，实测 ${JSON.stringify(timers.map((item) => item.delay))}`,
    );

    assert.ok(disposers.length >= 1, "apply 必须登记清理器（Cordis C1：注册即清理）");
    for (const item of disposers) item.dispose();

    await call();
    assert.equal(
      timers.length,
      afterFirst,
      `清理之后的新请求不许再排延迟器（清理前 ${afterFirst} 个，清理后 ${timers.length} 个）—— 这说明 startStateTicker 没判 disposed，ghost ticker 会复活`,
    );
  } finally {
    for (const item of timers) clearTimeout(item.handle);
    globalThis.setTimeout = realSetTimeout;
    clearReadCache();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
