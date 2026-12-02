// 发布脚本的守卫（第 28 轮）。
//
// 背景：v0.3.39 发布时，脚本报出来的失败原因是
//   "快照分支推送失败：warning: Ignoring unavailable SSL backend 'openssl'; using 'schannel' instead"
// —— 那是一条每次都出现的噪声，真错误被盖住了。原因有两层：
//   ① push 在同一个脚本里写了两遍，第 9 步那遍参数不全、没有重试；
//   ② 错误原因统一用「stderr 第一行」，而第一行常常是 warning。
// 所以这里守两件事：行为上「真原因要能吐出来」，结构上「push 只有一处实现」。
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPTS = path.resolve(HERE, "..", "scripts");
const RELEASE = path.join(SCRIPTS, "release.mjs");
const UTIL = path.join(SCRIPTS, "push-util.mjs");

const hasScripts = fs.existsSync(RELEASE) && fs.existsSync(UTIL);
const skip = hasScripts ? false : "本工作副本不含发布脚本（scripts/ 未同步过来）";

// Windows 的绝对路径不能直接 import（ERR_UNSUPPORTED_ESM_URL_SCHEME），得转成 file:// URL。
const { realError, pushRef, PUSH_CFGS } = await import(pathToFileURL(UTIL).href);

// ── 行为级：真原因要能吐出来 ────────────────────────────────────────────────
test("真原因要盖过 SSL 后端那行 warning（2026-12-01 v0.3.39 实测：它盖住了全部信息）", () => {
  const stderr = [
    "warning: Ignoring unavailable SSL backend 'openssl'; using 'schannel' instead",
    "fatal: unable to access 'https://github.com/x/x.git/': schannel: failed to receive handshake",
  ].join("\n");
  const reason = realError({ stderr });
  assert.ok(reason.includes("fatal"), `应该吐出真原因，实际：${reason}`);
  assert.ok(!reason.includes("Ignoring unavailable SSL backend"), `不该把 warning 当原因，实际：${reason}`);
});

test("只有 warning 时也别吐空：退回最后一行，至少让人看得见发生了什么", () => {
  const stderr = "warning: Ignoring unavailable SSL backend 'openssl'; using 'schannel' instead";
  const reason = realError({ stderr });
  assert.ok(reason.length > 0, "原因不该是空串");
  assert.ok(reason.includes("warning"), `退回应保留最后一行，实际：${reason}`);
});

test("没有 stderr 也有 message 可用", () => {
  assert.equal(realError({ message: "boom" }), "boom");
});

// ── 行为级：push 的重试与失败原因 ───────────────────────────────────────────
test("push 失败会自动重试，次数到了才放弃，放弃时给的是真原因", () => {
  let calls = 0;
  const reason = realError({ stderr: "fatal: schannel: failed to receive handshake" });
  const res = pushRef("https://example.invalid/x.git", ["HEAD:main"], {
    attempts: 3,
    sleep: () => {},
    exec: () => {
      calls += 1;
      const err = new Error("failed");
      err.stderr = "fatal: schannel: failed to receive handshake";
      throw err;
    },
  });
  assert.equal(calls, 3, `应重试到 3 次，实际调用 ${calls} 次`);
  assert.equal(res.ok, false);
  assert.equal(res.attempts, 3);
  assert.equal(res.reason, reason);
});

test("push 中途成功就停：不再往下试", () => {
  let calls = 0;
  const res = pushRef("https://example.invalid/x.git", ["HEAD:main"], {
    attempts: 5,
    sleep: () => {},
    exec: () => {
      calls += 1;
      if (calls < 2) throw new Error("temporary");
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.attempts, 2);
  assert.equal(calls, 2);
});

// ── 结构级：push 只有一处实现，参数齐、原因只有一个出口 ──────────────────────
test("发布脚本里 push 只有一处实现：没有第二套裸 push，也没有 pushBase", { skip }, () => {
  const src = fs.readFileSync(RELEASE, "utf8");
  assert.ok(!src.includes("pushBase"), "还有 pushBase：说明 push 又被写了一遍");
  assert.ok(
    !src.includes('"-c", "http.version=HTTP/1.1", "push"'),
    "还有只带一个 -c 的裸 push：那次推送没有参数也没有重试",
  );
  const calls = src.split("pushRef(authUrl").length - 1;
  assert.equal(calls, 2, `pushRef 应被调用 2 次（main+tag、快照分支），实际 ${calls} 次`);
});

test("推的参数齐：HTTP/1.1 + postBuffer + sslBackend 都在 push-util 里", { skip }, () => {
  assert.deepEqual(PUSH_CFGS, [
    "-c",
    "http.version=HTTP/1.1",
    "-c",
    "http.postBuffer=524288000",
    "-c",
    "http.sslBackend=schannel",
  ]);
  const src = fs.readFileSync(RELEASE, "utf8");
  assert.ok(src.includes('import { pushRef, realError } from "./push-util.mjs";'), "release.mjs 没有引入共用零件");
  assert.ok(src.includes("{ cwd: ROOT }"), "pushRef 调用没传 cwd：发布脚本的仓库根不是 process.cwd()");
});

test("错误原因只有一个出口：不再从 stderr 第一行取", { skip }, () => {
  const src = fs.readFileSync(RELEASE, "utf8");
  assert.ok(!src.includes("e.stderr || e.message).split("), "还有地方在用 stderr 第一行当原因");
  const uses = src.split("realError(e)").length - 1;
  assert.ok(uses >= 2, `realError 至少该用在两处 catch 里，实际 ${uses} 处`);
});

test("发布失败不许被读成成功：deferred 与远端自证还在", { skip }, () => {
  const src = fs.readFileSync(RELEASE, "utf8");
  assert.ok(src.includes("released-partial"), "缺 stage=released-partial");
  assert.ok(src.includes("deferred.push"), "缺 deferred 记账");
  assert.ok(src.includes("ls-remote"), "缺远端自证");
});

test("源包版本只在 stage=released 后同步：partial 不许把未上线版本写进 junction 真宿主（第 43 轮）", { skip }, () => {
  const src = fs.readFileSync(RELEASE, "utf8");
  assert.ok(src.includes("function sourcePackagePath"), "发布脚本缺 sourcePackagePath()");
  assert.ok(src.includes("function syncSourcePackageVersion"), "发布脚本缺 syncSourcePackageVersion()");
  const line = 'if (stage === "released") syncSourcePackageVersion(version);';
  assert.ok(src.includes(line), "源包同步没有挂在 stage=released 之后");
  const syncAt = src.indexOf(line);
  const stageAt = src.indexOf("const stage = deferred.length === 0");
  const deferredAt = src.indexOf("const deferred = [];");
  assert.ok(stageAt > 0 && deferredAt > 0 && syncAt > stageAt && stageAt > deferredAt, "顺序错：deferred → stage → sync 必须是这个次序");
  const bumpBlock = src.slice(src.indexOf("pkg.version = version;"), src.indexOf("// ── 3. CHANGELOG"));
  assert.ok(!bumpBlock.includes("syncSourcePackageVersion(version);"), "bump 处仍有提前同步");
});
