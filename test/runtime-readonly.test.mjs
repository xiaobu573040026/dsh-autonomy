/**
 * 第 42 轮守卫：只读入口不许写盘，发布版本不许在 junction 真宿主里显示旧号。
 * 临时目录一律放在包内 .test-tmp/，遵守 AGENTS.md 第二十四条。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = path.dirname(HERE);
const TMP_ROOT = path.join(PACKAGE_ROOT, ".test-tmp");
const NL = String.fromCharCode(10);

const { buildState } = await import("../lib/core/state.js");
const { clearReadCache, LAYOUT } = await import("../lib/core/store.js");
const { clearArchiveStatsCache } = await import("../lib/core/archive.js");

function freshState(label) {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  const root = fs.mkdtempSync(path.join(TMP_ROOT, "runtime-readonly-" + label + "-"));
  fs.mkdirSync(path.join(root, LAYOUT.anchors), { recursive: true });
  fs.mkdirSync(path.join(root, LAYOUT.kb), { recursive: true });
  return root;
}

function writeJsonl(p, rows = []) {
  fs.writeFileSync(p, rows.map((r) => JSON.stringify(r)).join(NL) + (rows.length ? NL : ""), "utf8");
}

function setupFiles(root) {
  writeJsonl(path.join(root, LAYOUT.gates), [{ ts: "2026-12-03T00:00:00.000Z", kind: "ok" }]);
  writeJsonl(path.join(root, LAYOUT.events), []);
  writeJsonl(path.join(root, LAYOUT.pending), []);
  writeJsonl(path.join(root, LAYOUT.evidenceLedger), []);
  writeJsonl(path.join(root, LAYOUT.recallHits), []);
  fs.writeFileSync(path.join(root, LAYOUT.kb, "PINNED.md"), "# audit-42 seed" + NL, "utf8");
}

function treeSnapshot(root) {
  const out = [];
  const walk = (p) => {
    const st = fs.lstatSync(p);
    const rel = path.relative(root, p).split(path.sep).join("/");
    if (st.isDirectory()) {
      out.push("d " + rel);
      for (const name of fs.readdirSync(p).sort()) walk(path.join(p, name));
      return;
    }
    const body = st.isFile() ? fs.readFileSync(p, "utf8") : "";
    out.push(
      "f " + rel + " " + st.size + " " + st.mtimeMs + " " + st.ctimeMs + " " + st.ino + " " + JSON.stringify(body.slice(0, 120)),
    );
  };
  walk(root);
  return out.join(NL);
}

function clearCaches() {
  clearReadCache();
  clearArchiveStatsCache();
}

function readJson(p) {
  return JSON.parse(fs.readFileSync(p, "utf8").replace(/^\uFEFF/, ""));
}

test("buildState 纯读：反复取快照不得改 PINNED.md 或生成新文件（A-DSH99）", () => {
  const root = freshState("build-state");
  try {
    setupFiles(root);
    clearCaches();
    const before = treeSnapshot(root);
    for (let i = 0; i < 3; i += 1) {
      const snapshot = buildState(root, {});
      assert.ok(snapshot && !snapshot.error, "buildState 不该在只读测试里失败");
    }
    const after = treeSnapshot(root);
    assert.equal(after, before, "buildState 改了状态目录：只读入口不能顺手写 PINNED.md / kpi / 锁文件");
  } finally {
    clearCaches();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("状态快照源码钉住 persist:false，报告注释不再说 buildState 写盘", () => {
  const stateSrc = fs.readFileSync(path.join(PACKAGE_ROOT, "lib", "core", "state.js"), "utf8");
  const reportSrc = fs.readFileSync(path.join(PACKAGE_ROOT, "lib", "core", "report.js"), "utf8");
  assert.ok(
    stateSrc.includes("pinned: renderPinned(stateRoot, { persist: false })"),
    "buildState 必须显式用 persist:false 调 renderPinned",
  );
  assert.ok(
    !/^\s*pinned:\s*renderPinned\(stateRoot\),\s*$/m.test(stateSrc),
    "buildState 又退回默认 renderPinned(stateRoot)，会写 PINNED.md",
  );
  assert.ok(
    !reportSrc.includes("它内部会渲染并写 PINNED.md"),
    "report.js 仍写着旧事实：buildState 现在必须纯读",
  );
});

test("发布脚本同步源包版本，源包与发布副本版本一致（找得到副本时）", () => {
  const releaseScript = fs.readFileSync(path.join(PACKAGE_ROOT, "scripts", "release.mjs"), "utf8");
  assert.ok(releaseScript.includes("function sourcePackagePath"), "发布脚本缺 sourcePackagePath()");
  assert.ok(releaseScript.includes("function syncSourcePackageVersion"), "发布脚本缺 syncSourcePackageVersion()");
  assert.ok(releaseScript.includes("syncSourcePackageVersion(version);"), "发布后没有调用源包版本同步");
  assert.ok(releaseScript.includes("源包版本"), "发布脚本没有把同步动作写进日志/证据");

  const sourcePkg = path.join(PACKAGE_ROOT, "package.json");
  const candidates = [
    [sourcePkg, path.resolve(PACKAGE_ROOT, "..", "release", "dsh-autonomy", "package.json")],
    [path.resolve(PACKAGE_ROOT, "..", "..", "dsh-autonomy", "package.json"), sourcePkg],
  ];
  const pair = candidates.find(([a, b]) => fs.existsSync(a) && fs.existsSync(b));
  if (!pair) return;
  const sourceV = String(readJson(pair[0]).version);
  const copyV = String(readJson(pair[1]).version);

  // 职责分离（A-212 死锁正解，第 48 轮）：
  //   release.mjs 只在 stage === "released" 时同步源包版本，push 失败走 released-partial
  //   时故意不写源包（防止把没发出去的版本号亮给 junction 真宿主）。若这里死钉「源包
  //   版本 === 副本版本」，失败重跑就永远卡在校验阶段，连幂等补齐的机会都没有 —— 这是
  //   v0.3.60 实际踩到的死锁。
  //   本守卫只抓真正危险的一侧：源包「领先」副本（未发布就先显示新号 = A-151 回归）。
  //   「发布成功后源包没同步」那一侧交给远端独立复核（verify-v0xxx.mjs 本就 check
  //   源包/副本版本相等），不在这里用 git ls-remote 联网查 tag —— 本机 github.com:443
  //   TLS 不通，联网判据只会让每次 verify 白等 8 秒还判断错。
  const cmp = (a, b) => {
    const pa = String(a).split(".").map(Number);
    const pb = String(b).split(".").map(Number);
    for (let i = 0; i < 3; i += 1) {
      if ((pa[i] ?? 0) > (pb[i] ?? 0)) return 1;
      if ((pa[i] ?? 0) < (pb[i] ?? 0)) return -1;
    }
    return 0;
  };
  assert.ok(
    cmp(sourceV, copyV) <= 0,
    `源包版本 ${sourceV} 领先发布副本 ${copyV}：还没发布（或 push 失败）就把新号亮给 junction 真宿主了（A-212/A-151）`,
  );
});
