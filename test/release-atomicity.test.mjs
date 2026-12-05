// 第 43 轮守卫：发布失败的原子性。
//
// 背景：v0.3.54 把 sourcePackagePath()/syncSourcePackageVersion() 加进 release.mjs，
// 但最初 syncSourcePackageVersion(version) 紧跟 bump 执行（第 159 行），而 deferred
// 到第 246 行才声明、stage 到第 400 行才算出来。于是在 --no-push / 远端 0 ref /
// 无 Release / 无资产的情况下（stage=released-partial），源包已经被写成未上线版本，
// junction 真宿主 /panel 会显示一个下载不到的版本号（A-151 同族）。
//
// 修法：sync 只在 stage === "released" 后调用。这里行为级跑隔离的 --no-push 发布，
// 断言 partial 时源包版本不变、副本版本已 bump；静态守卫在 release-script.test.mjs。
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(HERE, "..");
const PROJECT_ROOT = path.resolve(PKG_ROOT, "..", "..");
const TMP_BASE = path.join(PKG_ROOT, ".test-tmp", "release-atomicity");
const NL = String.fromCharCode(10);

const REAL_RELEASE_SCRIPT = path.join(PKG_ROOT, "scripts", "release.mjs");
const REAL_PUSH_UTIL = path.join(PKG_ROOT, "scripts", "push-util.mjs");
const REAL_TOKEN_STORE = path.join(PKG_ROOT, "scripts", "token-store.mjs");
const hasScripts = fs.existsSync(REAL_RELEASE_SCRIPT) && fs.existsSync(REAL_PUSH_UTIL) && fs.existsSync(REAL_TOKEN_STORE);

/**
 * 每个用例一个独立目录，用例之间不再共享 TMP。
 *
 * 为什么改：原来两个用例共用 `.test-tmp/release-atomicity`，前一个用例 finally 里的 rmSync
 * 撞上 EPERM（Windows 上 git 子进程 / 杀毒扫描的句柄要过一会儿才松手），**等 5 秒也删不掉**，
 * 于是后一个用例的 setup 一进来就红 —— 失败原因与它要验证的东西毫无关系。
 * 现在：目录名带 pid + 时间戳，删不掉就留给下一次（release.mjs 会清），不影响任何断言。
 */
function freshTmp() {
  const dir = path.join(TMP_BASE, `run-${process.pid}-${Date.now().toString(36)}`);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * 收尾：尽力删，删不掉只告警。
 *
 * 判据变了：清理失败**不是**测试结论的一部分（断言都已经跑完），把它抛出去等于让
 * 「杀毒软件扫描慢」冒充「发布脚本不原子」。真删不掉时目录会留在 .test-tmp 里，
 * 由 `scripts/release.mjs` 在下次发布前统一清（它只清 vacuity*，这里另需人工/系统清理）。
 */
function cleanup(p) {
  try {
    fs.rmSync(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch (err) {
    console.warn(`[release-atomicity] 临时目录没删掉（不影响判定）：${p} ${err?.code ?? err?.message}`);
  }
}
function readJson(p) {
  return JSON.parse(fs.readFileSync(p, "utf8"));
}
function writeJson(p, obj) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, `${JSON.stringify(obj, null, 2)}${NL}`, "utf8");
}
function git(args, cwd) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  assert.equal(r.status, 0, `git ${args.join(" ")} 失败：${r.stderr}`);
  return r.stdout;
}
function parseStage(log) {
  const re = /\{[\s\S]*?"stage"\s*:\s*"(released-partial|released|dry-run)"[\s\S]*?\n\}/g;
  const all = [...log.matchAll(re)].map((m) => {
    try {
      return JSON.parse(m[0]);
    } catch {
      return null;
    }
  });
  return all.filter(Boolean).pop() ?? null;
}

function setup(TMP) {
  const releaseRepo = path.join(TMP, "release", "dsh-autonomy");
  const sourcePkg = path.join(TMP, "dsh-autonomy", "package.json");
  fs.mkdirSync(path.join(releaseRepo, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(releaseRepo, "releases"), { recursive: true });
  writeJson(sourcePkg, {
    name: "dsh-autonomy",
    version: "0.3.54",
    scripts: { verify: "node -p 1" },
  });
  writeJson(path.join(releaseRepo, "package.json"), {
    name: "dsh-autonomy",
    version: "0.3.54",
    repository: { type: "git", url: "https://github.com/xiaobu573040026/dsh-autonomy.git" },
    scripts: { verify: "node -p 1" },
  });
  fs.writeFileSync(path.join(releaseRepo, "CHANGELOG.md"), `# Changelog${NL}${NL}## [Unreleased]${NL}${NL}`);
  fs.copyFileSync(REAL_RELEASE_SCRIPT, path.join(releaseRepo, "scripts", "release.mjs"));
  fs.copyFileSync(REAL_PUSH_UTIL, path.join(releaseRepo, "scripts", "push-util.mjs"));
  fs.copyFileSync(REAL_TOKEN_STORE, path.join(releaseRepo, "scripts", "token-store.mjs"));
  git(["init", "-q"], releaseRepo);
  git(["add", "-A"], releaseRepo);
  git(["-c", "user.name=guard43", "-c", "user.email=guard43@example.invalid", "commit", "-qm", "seed"], releaseRepo);
  return { releaseRepo, sourcePkg };
}

test("released-partial 发布不得把未上线版本写进 junction 真宿主源包", { skip: hasScripts ? false : "工作副本不含发布脚本" }, () => {
  const TMP = freshTmp();
  const { releaseRepo, sourcePkg } = setup(TMP);
  try {
    const r = spawnSync(
      process.execPath,
      ["scripts/release.mjs", "--bump", "patch", "--notes", "guard43 partial", "--no-push"],
      { cwd: releaseRepo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    const log = `${r.stdout ?? ""}${r.stderr ?? ""}`;
    const stage = parseStage(log);
    assert.ok(stage, `发布脚本没有打印 stage JSON：${log.slice(-600)}`);
    assert.equal(stage.stage, "released-partial", `--no-push 必须是 partial，实际 ${stage.stage}`);
    assert.equal(readJson(sourcePkg).version, "0.3.54", "partial 发布不应改源包版本（junction 真宿主会显示未上线号）");
    assert.equal(readJson(path.join(releaseRepo, "package.json")).version, "0.3.55", "发布副本自身应已 bump");
    assert.ok(Array.isArray(stage.deferred) && stage.deferred.length > 0, "partial 必须记账 deferred");
    const remote = git(["remote"], releaseRepo).trim();
    assert.equal(remote, "", "隔离仓库不该有 remote");
    assert.ok(!stage.releaseUrl && !stage.assetUrl, "partial 不该声称 Release/资产已上传");
  } finally {
    cleanup(TMP);
  }
});

test("dry-run 不 bump 任何 package.json，也不写源包", { skip: hasScripts ? false : "工作副本不含发布脚本" }, () => {
  const TMP = freshTmp();
  const { releaseRepo, sourcePkg } = setup(TMP);
  try {
    const r = spawnSync(
      process.execPath,
      ["scripts/release.mjs", "--bump", "patch", "--notes", "guard43 dry", "--dry-run"],
      { cwd: releaseRepo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    const log = `${r.stdout ?? ""}${r.stderr ?? ""}`;
    const stage = parseStage(log);
    assert.ok(stage && stage.stage === "dry-run", `dry-run 应打印 stage=dry-run：${log.slice(-400)}`);
    assert.equal(readJson(sourcePkg).version, "0.3.54", "dry-run 不应写源包");
    assert.equal(readJson(path.join(releaseRepo, "package.json")).version, "0.3.54", "dry-run 不应写副本");
  } finally {
    cleanup(TMP);
  }
});
