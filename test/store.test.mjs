/**
 * 状态目录解析的契约测试。
 *
 * 事故背景（2026-11-29）：仓库里凭空多出一个叫 `[object Object]` 的目录，里面
 * 躺着 events/gates/hypotheses/pending/steps/tools 一整套状态文件。成因是
 * `resolveStateDir` 里写了 `String(stateDir || "")` —— 配置给个对象，`String({})`
 * 就是 "[object Object]"，于是 `path.resolve` 把状态写到了一个谁也没配过的目录，
 * 而人以为写到了配置的位置。悄悄换地方存，比当场失败危险得多。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { resolveStateDir } from "../lib/core/store.js";

const PKG = path.join("C:", "pkg");

test("没配 stateDir 时落在 packageRoot/.state", () => {
  assert.equal(resolveStateDir({ packageRoot: PKG }), path.join(PKG, ".state"));
});

test("字符串 stateDir 被采用，并 resolve 成绝对路径", () => {
  const r = resolveStateDir({ stateDir: "C:/data/state", packageRoot: PKG });
  assert.equal(r, path.resolve("C:/data/state"));
  assert.ok(path.isAbsolute(r));
});

test("对象形式的 stateDir 必须抛错，不允许静默变成 [object Object]", () => {
  assert.throws(() => resolveStateDir({ stateDir: {}, packageRoot: PKG }), TypeError);
  assert.throws(() => resolveStateDir({ stateDir: {}, packageRoot: PKG }), /必须是字符串路径/);
  // 数字、布尔同样不接受：它们看着「像路径」的时候最容易骗过人
  assert.throws(() => resolveStateDir({ stateDir: 42, packageRoot: PKG }), TypeError);
  assert.throws(() => resolveStateDir({ stateDir: true, packageRoot: PKG }), TypeError);
});

test("空白字符串等于没配（回落默认目录）", () => {
  assert.equal(resolveStateDir({ stateDir: "   ", packageRoot: PKG }), path.join(PKG, ".state"));
});

test("环境变量 DSH_AUTONOMY_STATE 可作回退", () => {
  const prev = process.env.DSH_AUTONOMY_STATE;
  process.env.DSH_AUTONOMY_STATE = "C:/env/state";
  try {
    assert.equal(resolveStateDir({ packageRoot: PKG }), path.resolve("C:/env/state"));
  } finally {
    if (prev === undefined) delete process.env.DSH_AUTONOMY_STATE;
    else process.env.DSH_AUTONOMY_STATE = prev;
  }
});

test("显式配置优先于环境变量", () => {
  const prev = process.env.DSH_AUTONOMY_STATE;
  process.env.DSH_AUTONOMY_STATE = "C:/env/state";
  try {
    assert.equal(
      resolveStateDir({ stateDir: "C:/cfg/state", packageRoot: PKG }),
      path.resolve("C:/cfg/state"),
    );
  } finally {
    if (prev === undefined) delete process.env.DSH_AUTONOMY_STATE;
    else process.env.DSH_AUTONOMY_STATE = prev;
  }
});
