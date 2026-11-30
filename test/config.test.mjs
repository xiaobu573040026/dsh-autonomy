// 第 20 轮审查（2026-11-30）：配置项是不是真的都接上了？
//
// 这一轮没抓到「某个键忘了接线」——十个键全都有读取点、也都有测试。真正抓到的是
// 「接线的路上没有任何检查」：
//   - `{ ...DEFAULTS, ...raw }` 原样收下任何值。用户写 `"gateEnabled": "false"`（带引号），
//     字符串 `"false"` 在 JS 里是**真值** → `if (!config.gateEnabled)` 永远为假 → 闸门关不掉，
//     而界面上一切正常。`injectEnabled` 同坑。
//   - 拼错的键（`gateEnable`）既不报错也不生效，用的人以为设了。
//
// 这组测试锁的是「写错了会不会有人知道」，不是「配置能不能用」。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULTS, loadConfig } from "../lib/index.js";

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "dsh-autonomy-config-"));
}

test("字符串 \"false\" 不算 false：类型不对就忽略，并留下问题记录", () => {
  const dir = tmpDir();
  const config = loadConfig({ stateDir: dir, gateEnabled: "false", injectEnabled: "false" });

  assert.equal(config.gateEnabled, true, "字符串 \"false\" 是真值 —— 以前它会悄悄让闸门关不掉，现在必须回落到默认值 true");
  assert.equal(config.injectEnabled, true);

  const issues = config.__issues ?? [];
  assert.ok(
    issues.some((row) => row.key === "gateEnabled" && /期望 boolean/.test(row.problem)),
    `gateEnabled 的类型问题必须被记下来（实际记录：${JSON.stringify(issues)}）`,
  );
  assert.ok(issues.some((row) => row.key === "injectEnabled"), "injectEnabled 同坑，也要报");
});

test("拼错的配置键会被点名，而不是安静地不生效", () => {
  const dir = tmpDir();
  const config = loadConfig({ stateDir: dir, gateEnable: false, maxOpen: 5 });

  assert.equal(config.maxOpen, 5, "正确的键照常生效");
  const keys = (config.__issues ?? []).map((row) => row.key);
  assert.ok(keys.includes("gateEnable"), `未知键必须报出来（实际记录：${keys.join("、")}）`);
});

test("数字写成字符串也按类型拒绝（reportEvery: \"5\" 不许变成 5，也不许静默生效）", () => {
  const dir = tmpDir();
  const config = loadConfig({ stateDir: dir, reportEvery: "5" });

  assert.equal(config.reportEvery, DEFAULTS.reportEvery, "类型不对就用默认值，不许猜用户的意思");
  assert.ok((config.__issues ?? []).some((row) => row.key === "reportEvery"));
});

test("stateDir 的空串是合法值（表示「用包目录/.state」），不算类型错误", () => {
  const config = loadConfig({ stateDir: "" });
  assert.equal(config.stateDir, "");
  assert.equal(
    (config.__issues ?? []).some((row) => row.key === "stateDir"),
    false,
    "空串是「未指定」的合法写法，不许被当成错误刷警告",
  );
});

test("类型全对时不留 __issues；有错时该字段也不可枚举（不许漏进状态快照）", () => {
  const dir = tmpDir();
  const clean = loadConfig({ stateDir: dir, maxOpen: 4, gateEnabled: false, reportEvery: 10 });
  assert.equal(clean.__issues, undefined);
  assert.equal(clean.maxOpen, 4);
  assert.equal(clean.gateEnabled, false);

  const dirty = loadConfig({ stateDir: dir, gateEnabled: "no" });
  assert.equal(Object.keys(dirty).includes("__issues"), false, "__issues 不能出现在 Object.keys 里");
  assert.equal(JSON.stringify(dirty).includes("__issues"), false, "__issues 不能出现在 JSON 里");
  assert.match(JSON.stringify(dirty), /"gateEnabled":true/, "序列化出去的仍是生效后的值");
});

test("config.json 里写错同样会被点名，并且已知键以文件为准", () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ maxOpen: 7, audit: "true" }), "utf8");

  const config = loadConfig({ stateDir: dir, maxOpen: 3 });
  assert.equal(config.maxOpen, 7, "已知键以 config.json 为准（面板/用户手改的优先级高于插件参数）");
  assert.equal(config.audit, true, "字符串 \"true\" 被拒，回落默认值 true");

  const row = (config.__issues ?? []).find((x) => x.key === "audit");
  assert.ok(row, "config.json 里的类型错误也要报");
  assert.equal(row.from, "config.json", "问题要能追溯到来源 —— 「哪里写错了」比「写错了」更有用");
});
