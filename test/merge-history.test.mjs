/**
 * merge-history.test.mjs —— 合并必须留下「上个月我往这条里塞了什么」。
 *
 * 2026-11-29 审查发现的文档与实现不一致：
 * `docs/design.md` 三处说「追加写，不就地改写」「追加新版本 + 标记 mergedInto」，
 * 而 `mergedInto` 在整个代码库里**一次都没出现过** —— 文档在描述一个不存在的实现。
 *
 * 实际实现是就地合并（`mutateJsonl` 里替换那一行）。就地合并没有完整回滚能力，
 * 这没问题；有问题的是**没有留下任何痕迹**：合并之后只看得到拼接后的 fact，
 * 看不出哪一半是哪次合并合进来的、置信度原来是几。
 *
 * 所以这里断言的是「能回答那个具体问题」，不是「有版本历史」。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { writeAnchor, mergeAnchor, loadAnchors, AnchorRejected } from "../lib/core/anchors.js";

const PACKAGE_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TMP_ROOT = path.join(PACKAGE_ROOT, ".test-tmp", "merge-history");

function freshState() {
  const dir = path.join(TMP_ROOT, "state");
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(path.join(dir, "anchors"), { recursive: true });
  return dir;
}

test("merge 留下变更摘要：合进来什么、置信度从几变到几", () => {
  const stateRoot = freshState();
  const base = writeAnchor(
    stateRoot,
    {
      title: "只读页写入两次崩在顺序",
      fact: "__rb_erase_augmented 两笔 store 必须先 0x8 后 0x0",
      triggers: ["rodata", "store"],
      falsify: "若顺序反过来不崩则作废",
      confidence: "probable",
    },
    { allowFirstWithoutLinks: true },
  );

  const merged = mergeAnchor(stateRoot, base.id, {
    fact: "实测崩溃用 3.2ms，两笔 store 之间没有其它写",
    triggers: ["顺序"],
    links: [],
    confidence: "verified",
  });

  assert.ok(Array.isArray(merged.history), "合并后必须有 history 数组");
  assert.equal(merged.history.length, 1, `history 应有 1 条，实际 ${merged.history.length}`);
  const entry = merged.history[0];
  assert.match(String(entry.addedFact), /3\.2ms/, "history 必须记下这次合进来的原文");
  assert.deepEqual(entry.addedTriggers, ["顺序"], "history 必须记下新增的触发词");
  assert.equal(entry.confidenceFrom, "probable", "history 必须记下原来的置信度");
  assert.equal(entry.confidenceTo, "verified", "history 必须记下改成的置信度");
  assert.ok(entry.at, "history 必须有时间戳");

  // 内容确实合并了，且是追加而不是覆盖。
  assert.match(merged.fact, /0x8 后 0x0/, "原 fact 不能被覆盖");
  assert.match(merged.fact, /3\.2ms/, "新 fact 必须追加进去");
  assert.ok(merged.triggers.includes("rodata") && merged.triggers.includes("顺序"), "触发词取并集");
});

test("多次合并累积，不是覆盖上一条", () => {
  const stateRoot = freshState();
  const base = writeAnchor(
    stateRoot,
    { title: "临时锚点用于测多次合并", fact: "初始事实内容足够长", triggers: ["合并"], falsify: "若合并失败则作废" },
    { allowFirstWithoutLinks: true },
  );
  mergeAnchor(stateRoot, base.id, { fact: "第一次追加的内容", triggers: [] });
  const second = mergeAnchor(stateRoot, base.id, { fact: "第二次追加的内容", triggers: [] });

  assert.equal(second.history.length, 2, `两次合并后 history 应有 2 条，实际 ${second.history.length}`);
  assert.equal(second.history[0].addedFact, "第一次追加的内容");
  assert.equal(second.history[1].addedFact, "第二次追加的内容");
});

test("合并不存在的锚点抛 AnchorRejected，且库里不多出一条", () => {
  const stateRoot = freshState();
  writeAnchor(
    stateRoot,
    { title: "库里有的一条锚点", fact: "内容足够长的占位事实", triggers: ["占位"], falsify: "若不存在则作废" },
    { allowFirstWithoutLinks: true },
  );
  const before = loadAnchors(stateRoot).length;
  assert.throws(() => mergeAnchor(stateRoot, "A-999", { fact: "x" }), AnchorRejected);
  assert.equal(loadAnchors(stateRoot).length, before, "合并失败不该改动库");
});

test("history 落在磁盘上，重新 load 也看得见", () => {
  const stateRoot = freshState();
  const base = writeAnchor(
    stateRoot,
    { title: "落盘持久性测试锚点", fact: "内容足够长的占位事实", triggers: ["落盘"], falsify: "若 history 丢失则作废" },
    { allowFirstWithoutLinks: true },
  );
  mergeAnchor(stateRoot, base.id, { fact: "这条追加必须能在磁盘上读到" });

  // 不信任内存里的返回值：重新从磁盘读。
  const reloaded = loadAnchors(stateRoot).find((a) => a.id === base.id);
  assert.ok(reloaded, "重新 load 必须能找到这条锚点");
  assert.ok(Array.isArray(reloaded.history) && reloaded.history.length === 1, "history 必须真的写进了 jsonl");
  assert.match(String(reloaded.history[0].addedFact), /磁盘上读到/);
});

test("写入成功也要留下「疑似冲突」痕迹（模块 5 的常态路径）", () => {
  const stateRoot = freshState();
  // 第一条：旧锚点。
  writeAnchor(
    stateRoot,
    {
      title: "闸门自锁的三条件",
      fact: "open 达到 maxOpen 且工具同名且不可逆时硬拦",
      triggers: ["自锁", "闸门"],
      falsify: "若缺任一条件也能锁死则作废",
    },
    { allowFirstWithoutLinks: true },
  );
  // 第二条：同触发词、同标题不同事实 —— associationsFor 必须把它标成冲突。
  const second = writeAnchor(
    stateRoot,
    {
      title: "闸门自锁的三条件",
      fact: "open 达到 maxOpen 且调用形状相同且不可逆时硬拦（按 invocationKey 不是按工具名）",
      triggers: ["自锁", "闸门"],
      falsify: "若形状不同也硬拦则作废",
      links: ["A-001"],
    },
    { allowFirstWithoutLinks: true },
  );
  assert.ok(Array.isArray(second.conflicts) && second.conflicts.includes("A-001"), `必须记录疑似冲突，实际：${JSON.stringify(second.conflicts)}`);

  // 不信任内存返回值：从磁盘重读。
  const reloaded = loadAnchors(stateRoot).find((a) => a.id === second.id);
  assert.ok(Array.isArray(reloaded.conflicts) && reloaded.conflicts.includes("A-001"), "conflicts 必须真的写进了 jsonl");

  // 无冲突的写入必须显式记 null —— 「没测过」与「测过且没有」是两种事实。
  const third = writeAnchor(
    stateRoot,
    { title: "完全无关的另一条锚点", fact: "比如 cli 输出编码要用 utf8 无 bom", triggers: ["编码"], falsify: "若编码无关则作废", links: ["A-002"] },
    { allowFirstWithoutLinks: true },
  );
  assert.equal(third.conflicts, null, "无冲突时要写 null，不能省略字段");
});

test.after(() => {
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});
