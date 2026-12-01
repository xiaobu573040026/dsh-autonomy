/**
 * 对外承诺守卫（第 30 轮）。
 *
 * 为什么单独测：前 29 轮抓到的不是「算错」，而是「说得含糊」与「承诺没兑现」——
 * 帮助里写了 --json 却有 9 个命令不给，README 写「自检十一项」而第 16 轮加了第 11 项后
 * 它变成了十项半，自检建议里塞着历史考古。这些都不会让任何功能测试变红，
 * 只会让读文档的人（人或模型）照着做却做不对。
 *
 * 所以这里守的不是功能，是**对外说的话与实现是否一致**。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PKG_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const README = path.join(PKG_ROOT, "README.md");
const DESIGN = path.join(PKG_ROOT, "docs", "design.md");
const SELFAUDIT = path.join(PKG_ROOT, "lib", "core", "selfaudit.js");
const TOOLS = path.join(PKG_ROOT, "lib", "tools.js");
const CLIENT = path.join(PKG_ROOT, "lib", "client.js");
const PKG = path.join(PKG_ROOT, "package.json");

const read = (file) => fs.readFileSync(file, "utf8");

test("README 不得写死自检项数：项数会随实现增长，写死的那天就开始过期", () => {
  const src = read(README);
  const hits = src.match(/自检[一二三四五六七八九十]+项/g) ?? [];
  assert.deepEqual(hits, [], `README 里还有写死的自检项数：${hits.join("、")}`);
});

test("README 描述自检第 11 项时必须同时说出「解析失败」与「形状不对」", () => {
  const src = read(README);
  const line = src.split("\n").find((l) => l.includes("`autonomy_audit`"));
  assert.ok(line, "README 里找不到 autonomy_audit 的说明行");
  assert.match(line, /解析失败/, "README 没说第 11 项管解析失败");
  assert.match(line, /形状不对/, "README 没说第 11 项还管「解析成功但形状不对」");
});

test("工具描述与 README 必须同口径：两处都要提到「形状不对」", () => {
  const tools = read(TOOLS);
  const audit = tools.split("\n").find((l) => l.includes("自检：主动巡检"));
  assert.ok(audit, "tools.js 里找不到 autonomy_audit 的描述行");
  assert.match(audit, /形状不对/, "工具描述没提「形状不对」");
  assert.match(read(README), /形状不对/, "README 没提「形状不对」");
});

test("自检建议文本只说现在该做什么：历史事故不许混在命令后面", () => {
  const src = read(SELFAUDIT);
  const adviceLine = src.split("\n").find((l) => l.includes("mark-evidence <callId>"));
  assert.ok(adviceLine, "找不到 mark-evidence 建议文本");
  assert.doesNotMatch(adviceLine, /并不存在|空头支票|补了真入口/, "建议文本里混进了历史考古");
  assert.doesNotMatch(src, /autonomy_mark_evidence[^"]*并不存在/, "建议文本还挂着那个不存在的工具名");
});

test("README 与 design.md 不得再出现「自检十一项」这类写死数量的对外表述", () => {
  for (const file of [README, DESIGN]) {
    const src = read(file);
    assert.doesNotMatch(src, /自检十一项/, `${path.basename(file)} 里还有「自检十一项」`);
    assert.doesNotMatch(src, /自检十项/, `${path.basename(file)} 里还有「自检十项」`);
  }
});

test("manifest 声明的 inject 必须覆盖 client.js 实际用到的服务", () => {
  const pkg = JSON.parse(read(PKG));
  const declared = pkg.dsh?.client?.inject ?? [];
  assert.ok(Array.isArray(declared), "package.json 的 dsh.client.inject 不是数组");
  const client = read(CLIENT);
  const used = [...client.matchAll(/ctx\.get\("([a-z]+)"\)/g)].map((m) => m[1]);
  for (const service of new Set(used)) {
    assert.ok(declared.includes(service), `client.js 用了 ctx.get("${service}")，manifest 的 inject 里却没有`);
  }
  assert.ok(declared.includes("slots"), "manifest 的 inject 少了 slots（侧栏与主页面都靠它）");
});

test("工具数量不许在源码里写死（数工具请用 count-tests.mjs）", () => {
  const tools = read(TOOLS);
  assert.doesNotMatch(tools, /工具面：\d+ 个工具/, "tools.js 顶部写死了工具数");
  assert.doesNotMatch(tools, /\d+ 项检查/, "tools.js 里写死了检查项数");
});
