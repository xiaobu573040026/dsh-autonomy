// 元级守卫：工具的 action「声明」与「执行期白名单」必须同源，且每个声明的 action 都真的可达。
//
// 诞生案例（2026-12-03）：autonomy_anchor 的 schema enum 声明了 refs / supersede，
// 执行期却只放行 write/merge/list/render —— 两个分支成了死代码。模型按 schema 调用，
// 收到「未知 action：supersede。合法取值：write / merge / list / render。」，
// 于是它（和我）都以为这个能力不存在，还据此写下了错误结论。
// 这不是表单校验问题，是「声明与行为矛盾」——比没有这个功能更糟。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TMP_ROOT = path.join(PACKAGE_ROOT, ".test-tmp");
const STATE_ROOT = path.join(TMP_ROOT, "action-parity");

const { buildToolDefinitions, ACTION_WHITELISTS } = await import("../lib/tools.js");

function makeDefinitions() {
  fs.rmSync(STATE_ROOT, { recursive: true, force: true });
  fs.mkdirSync(path.join(STATE_ROOT, "anchors"), { recursive: true });
  fs.mkdirSync(path.join(STATE_ROOT, "kb"), { recursive: true });
  const ctx = {
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    effect(fn) {
      return typeof fn === "function" ? fn() : () => {};
    },
    on() {
      return () => {};
    },
    inject() {
      return () => {};
    },
  };
  return buildToolDefinitions({
    stateRoot: STATE_ROOT,
    config: {},
    ctx,
    getRuntime: () => null,
  });
}

const definitions = makeDefinitions();
const byName = new Map(definitions.map((d) => [d.name, d]));
const SOURCE = fs.readFileSync(path.join(PACKAGE_ROOT, "lib", "tools.js"), "utf8");

test("每个工具都登记了 action 白名单，且工具真的存在", () => {
  for (const name of Object.keys(ACTION_WHITELISTS)) {
    assert.ok(byName.has(name), `工具 ${name} 没有出现在 buildToolDefinitions() 里`);
  }
});

test("schema 的 action enum 与白名单完全相等（顺序也一致）", () => {
  for (const [name, whitelist] of Object.entries(ACTION_WHITELISTS)) {
    const def = byName.get(name);
    const enumValues = def?.parameters?.properties?.action?.enum;
    assert.ok(Array.isArray(enumValues), `${name} 的 action 没有 enum —— 声明缺失就等于让模型猜`);
    assert.deepEqual(
      enumValues,
      [...whitelist],
      `${name} 的 enum 与 ACTION_WHITELISTS 漂移了：enum=${JSON.stringify(enumValues)} 白名单=${JSON.stringify(whitelist)}`,
    );
  }
});

test("每个声明的 action 在实现里都可达（有分支，或是唯一的 fallthrough）", () => {
  for (const [name, whitelist] of Object.entries(ACTION_WHITELISTS)) {
    // 只检查该工具自己那段实现：从它的 name 字面量到下一个工具名之间。
    const start = SOURCE.indexOf(`name: "${name}"`);
    assert.ok(start >= 0, `${name} 在源码里找不到 name 字面量`);
    const rest = SOURCE.slice(start);
    const nextTool = rest.slice(10).search(/\n      name: "/);
    const body = nextTool >= 0 ? rest.slice(0, nextTool + 10) : rest;

    // 判据：除「恰好一个 fallthrough」外，每个 action 都必须有显式分支。
    // 不绑定写法（`?? "x"` / 注释 / if-chain 末位都算），只绑定结构：
    // 一个工具最多允许一个动作靠落空执行，否则就是「声明了但进不去」。
    const withoutBranch = whitelist.filter((action) => !body.includes(`action === "${action}"`));
    assert.equal(
      withoutBranch.length,
      1,
      `${name} 的实现分支与声明不符：无分支的 action 有 ${withoutBranch.length} 个（${withoutBranch.join(", ")}），应恰好 1 个 fallthrough`,
    );
  }
});

test("refs 真的可达（不再返回「未知 action」）", async () => {
  const def = byName.get("autonomy_anchor");
  const out = await def.execute({ action: "refs", id: "A-999999" });
  assert.ok(
    !String(out).includes("未知 action"),
    `refs 仍被判为未知 action，schema 与白名单又漂了：${out}`,
  );
});

test("supersede 真的可达（走进业务逻辑，而不是被判未知 action）", async () => {
  const def = byName.get("autonomy_anchor");
  let out = "";
  let thrown = null;
  try {
    out = String(
      await def.execute({
        action: "supersede",
        id: "A-999999",
        evidence: "这是一条用于验证可达性的理由，长度足够",
      }),
    );
  } catch (error) {
    thrown = String(error?.message ?? error);
  }
  const seen = `${out} ${thrown ?? ""}`;
  assert.ok(!seen.includes("未知 action"), `supersede 仍被判为未知 action，schema 与白名单又漂了：${seen}`);
  // 锚点不存在是业务错，恰好证明分支已进入；只有「未知 action」才是回归。
  assert.ok(
    seen.includes("锚点不存在") || out.length > 0,
    `supersede 分支既没返回文案也没抛业务错，行为不可判定：${seen}`,
  );
});

test("未知 action 仍然被拦住（放行不等于不校验）", async () => {
  const def = byName.get("autonomy_anchor");
  const out = await def.execute({ action: "摧毁宇宙" });
  assert.ok(String(out).includes("未知 action"), `未知 action 没有被拦住：${out}`);
  assert.ok(
    String(out).includes("supersede"),
    `拒绝信息里应当列出真实合法取值（含 supersede），实际：${out}`,
  );
});

test("所有拒绝信息都带合法取值清单（错误要指对方向）", async () => {
  for (const [name, whitelist] of Object.entries(ACTION_WHITELISTS)) {
    const def = byName.get(name);
    const out = String(await def.execute({ action: "__nonsense__" }));
    assert.ok(out.includes("未知 action"), `${name} 没拦住非法 action：${out}`);
    for (const action of whitelist) {
      assert.ok(out.includes(action), `${name} 的拒绝信息漏了合法取值 ${action}：${out}`);
    }
  }
});
