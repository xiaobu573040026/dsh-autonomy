// 结论保真度的尺子本身必须被量一次（第 50 轮）。
//
// 这套 KPI 常年 3%–6%，最省事的解释是「锚点写得不够多」，但实测 4000 条账本后
// 真正的病因是**尺子错了**：旧判据 `pins.length > 0 → 不可压` 把「含 exit code /
// 5s / count=6」的确定性输出全登记成「删了就重建不了」，分母里 2198 条是这样的行。
// 用 3% 的分母去证明 3% 的分母，永远证明不了。
//
// 所以这里钉的不是「覆盖率数字好看」，而是**每一条判据的边界**：
// 通用词不算凭据、单次耗时不算凭据、读到的文本能重读、失败一定不可压、
// 类别覆盖要显式且拼错不生效、分母不含作废行。
// 这些边界一旦被放宽，KPI 会立刻变好 —— 那才是它最需要被钉住的时刻。

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const PACKAGE_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TMP_ROOT = path.join(PACKAGE_ROOT, ".test-tmp");

const judge = await import("../lib/core/judge.js");
const economics = await import("../lib/core/economics.js");
const store = await import("../lib/core/store.js");

let seq = 0;
function freshState() {
  seq += 1;
  const root = path.join(TMP_ROOT, `fidelity-ruler-${process.pid}-${seq}`);
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(path.join(root, "anchors"), { recursive: true });
  fs.mkdirSync(path.join(root, "kb"), { recursive: true });
  return root;
}

function ledger(root, rows) {
  // appendJsonl 是「追加一行」，一次给数组会把整行写成一个数组字面量 ——
  // 那样 readJsonl 只会读到 1 行，分母悄悄变成 1（第 50 轮踩过）。
  for (const row of rows) store.appendJsonl(store.at(root, store.LAYOUT.evidenceLedger), row);
}

test("失败一律不可压，并带上结构化错误类别", () => {
  const ssrf = judge.compressible({
    text: "SSRF blocked: api.github.com resolves to private address 198.18.0.43",
    outcome: "error",
    reversible: true,
  });
  assert.equal(ssrf.compressible, false, "失败证据重跑得不到，不许判可压");
  assert.equal(ssrf.reason, "failure-evidence");
  assert.equal(ssrf.errorClass, "ssrf-blocked", "失败必须能归到一类错误上，否则重建单位退回逐条");

  const editFail = judge.compressible({
    text: "Error: old_string was not found in \"lib/x.js\"",
    outcome: "error",
    reversible: true,
  });
  assert.equal(editFail.compressible, false);
  assert.equal(editFail.errorClass, "edit-not-found");
});

test("成功读到的文本可压：文件还在原处，随时能重读", () => {
  const read = judge.compressible({
    text: "README.md 第 217 行：四条面板纪律 第 221 行：必须重启宿主",
    outcome: "ok",
    reversible: true,
    textLike: true,
  });
  assert.equal(read.compressible, true);
  assert.equal(read.reason, "rebuildable-text");
});

test("只有实测耗时不算不可压：中位数已由 tools.json 记录", () => {
  const latency = judge.compressible({
    text: "100 次原子写 813ms（约 8ms/次，含 fsync）",
    outcome: "ok",
    reversible: true,
  });
  assert.equal(latency.compressible, true);
  assert.equal(latency.reason, "rebuildable-latency");
});

test("判别性量值（长地址/sha）仍然不可压 —— 放宽不等于全放", () => {
  // 注意：当前 `pinReasons` 只认长十六进制地址；短偏移（`+0x10`）、错误码、sha
  // 都提不出 pin（实测），所以「短偏移算不算判别量值」是另一个待办，不在本条断言里。
  const pin = judge.compressible({
    text: "SEGV at 0x00007ff6a1b2c3d4 rip=0x7ff6a1b2c3d4",
    outcome: "ok",
    reversible: true,
  });
  assert.equal(pin.compressible, false);
  // 理由名沿用对外契约 `carries-numbers-or-constraints`（场景 3 等历史守卫钉的就是它）；
  // 第 50 轮改的是判定条件（pins.length>0 → discriminatingPins/约束措辞），不是理由名。
  assert.equal(pin.reason, "carries-numbers-or-constraints");
  assert.ok(pin.signals.includes("hex-address"), `应认出 hex 信号，实得 ${JSON.stringify(pin.signals)}`);
});

test("通用 pin 不再单独构成不可压（第 50 轮修的正是这一条）", () => {
  const generic = judge.compressible({
    text: "[exit code: 0]",
    outcome: "ok",
    reversible: true,
  });
  assert.equal(generic.compressible, true, "「含 exit code」曾经被当成「删了就重建不了」，这是 KPI 虚低的直接原因");
  assert.equal(generic.reason, "rebuildable-output", "旧版会给出 carries-numbers-or-constraints");
});

test("明确不可重跑 + 无判别 pin → not-rebuildable", () => {
  const once = judge.compressible({
    text: "用户在对话里临时决定不做迁移",
    outcome: "ok",
    reversible: false,
  });
  assert.equal(once.compressible, false);
  assert.equal(once.reason, "not-rebuildable");
});

test("类别覆盖：显式声明生效，拼错的类别名被退回且不写盘", () => {
  const root = freshState();
  try {
    assert.deepEqual(economics.loadCoveredClasses(root), {}, "空状态必须是空表，不能是包装对象");

    const result = economics.markErrorClassCovered(root, ["ssrf-blocked", "bogus-class"], "A-TEST");
    assert.deepEqual(result.covered, ["ssrf-blocked"]);
    assert.deepEqual(result.ignored, ["bogus-class"], "拼错的类别名必须原样退回，静默生效等于凭空认领一类错误");

    const classes = economics.loadCoveredClasses(root);
    assert.equal(classes["ssrf-blocked"]?.anchorId, "A-TEST");
    assert.equal(classes["bogus-class"], undefined);

    // 回归坑：readJson 返回 { value, corrupt } 包装，误当值用会静默得到空表。
    assert.ok(fs.existsSync(store.at(root, store.LAYOUT.coveredClasses)) === false || Object.keys(classes).length > 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("分母不含作废行，类别覆盖能把失败条目算成硬覆盖", () => {
  const root = freshState();
  try {
    ledger(root, [
      {
        ts: "2026-12-04T01:00:00.000Z",
        callId: "c-ssrf",
        tool: "web_fetch",
        outcome: "error",
        reason: "failure-evidence",
        pins: [],
        head: "SSRF blocked: api.github.com resolves to private address 198.18.0.43",
        coveredBy: null,
      },
      {
        ts: "2026-12-04T01:01:00.000Z",
        callId: "c-latency",
        tool: "ops_bash",
        outcome: "ok",
        reason: "carries-numbers-or-constraints",
        pins: ["813ms"],
        head: "100 次原子写 813ms（约 8ms/次，含 fsync）",
        coveredBy: null,
      },
      {
        ts: "2026-12-04T01:02:00.000Z",
        callId: "c-generic",
        tool: "ops_bash",
        outcome: "ok",
        reason: "carries-numbers-or-constraints",
        pins: ["exit code"],
        head: "[exit code: 0]",
        coveredBy: null,
      },
    ]);

    const before = economics.computeKpi(root, { persist: false });
    assert.equal(before.unpinnableTotal, 1, "3 行里只有 SSRF 那条是真欠账，另两条按新尺子本来就该压");
    assert.equal(before.staleCount, 2, "作废行必须显式计数，而不是从总数里悄悄消失");
    assert.equal(before.fidelity, 0, "未覆盖时是 0，不是 null（分母非空）");
    assert.equal(before.coverage.byErrorClass, 0);

    economics.markErrorClassCovered(root, ["ssrf-blocked"], "A-SSRF");
    const after = economics.computeKpi(root, { persist: false });
    assert.equal(after.unpinnableTotal, before.unpinnableTotal, "声明覆盖不得改变分母");
    assert.equal(after.coveredHard, 1);
    assert.equal(after.fidelity, 1);
    assert.equal(after.coverage.byErrorClass, 1, "类别覆盖必须单独可见，不许混进 byPins 谎报成文本凭据");
    assert.equal(after.coverage.byPins, 0);

    // 撤销声明后必须回落到未覆盖 —— 覆盖不是一次性的自我加冕。
    store.writeJson(store.at(root, store.LAYOUT.coveredClasses), {});
    const revoked = economics.computeKpi(root, { persist: false });
    assert.equal(revoked.coveredHard, 0);
    assert.equal(revoked.fidelity, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("登记理由为 not-rebuildable 的行，重判时不许被当成 stale 剔出分母", () => {
  // 第 50 轮踩到：isLiveDebt 重判时把 reversible 写死成 true，于是「一次性观测」这类
  // 本来最该算欠账的行，反而在重判时被判作废 —— 分母少算一整类，比例虚高。
  // 不可重跑是**登记时的事实**，不能从文本重新推出来。
  const root = freshState();
  try {
    ledger(root, [
      {
        ts: "2026-12-04T02:00:00.000Z",
        callId: "c-oneshot",
        tool: "ig5_debug",
        outcome: "ok",
        reason: "not-rebuildable",
        pins: ["寄存器"],
        head: "寄存器现场已丢失，只此一次的观测",
        coveredBy: null,
      },
    ]);

    const kpi = economics.computeKpi(root, { persist: false });
    assert.equal(kpi.staleCount, 0, "not-rebuildable 不能因为「文本看着像普通输出」就被判作废");
    assert.equal(kpi.unpinnableTotal, 1, "一次性观测必须留在分母里 —— 它正是「删了就重建不了」的原型");
    assert.equal(kpi.fidelity, 0, "未覆盖时是 0（分母非空）");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("空库的 fidelity 是 null 而不是 0 或 1", () => {
  const root = freshState();
  try {
    const kpi = economics.computeKpi(root, { persist: false });
    assert.equal(kpi.unpinnableTotal, 0);
    assert.equal(kpi.fidelity, null, "没有分母时必须说「不知道」，说 0 就变成了一句可被引用的结论");
    assert.deepEqual(economics.loadCoveredClasses(root), {});
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("autonomy_anchor 暴露 coversErrorClasses，且拼错类别名不会被当成成功", async () => {
  const tools = await import("../lib/tools.js");
  const defs = tools.buildToolDefinitions({ stateRoot: TMP_ROOT, config: {}, ctx: {}, getTools: () => null });
  const anchor = defs.find((def) => def.name === "autonomy_anchor");
  assert.ok(anchor, "autonomy_anchor 必须注册");
  assert.ok(
    Object.keys(anchor.parameters.properties).includes("coversErrorClasses"),
    "没有这个字段，模型就永远无法声明「这类错误我解释过」，保真度只能靠人肉逐条写",
  );
  assert.match(String(anchor.parameters.properties.coversErrorClasses.description ?? ""), /拼错/);
});

test("纯大写缩写不算判别量值：EXIT / EOF / ELF 不是凭据", () => {
  // 第 50 轮实测：这六个词在 639 条未覆盖 ok 行里出现 125 次，被 pinReasons 提成
  // 「判别性 pin」。它们不是量值，只是英文缩写的巧合。
  for (const word of ["EXIT", "EOF", "ELF", "END", "ERR", "EVAL"]) {
    assert.equal(judge.isDiscriminatingPin(word), false, `${word} 不该被当成「删了就重建不了」的凭据`);
  }
  // 但数字型 token 仍然是凭据 —— 放宽不能变成全放。
  assert.equal(judge.isDiscriminatingPin("0x00007ff6a1b2c3d4"), true);
  assert.equal(judge.isDiscriminatingPin("stack_fds+0xB0"), true);
});

test("约束措辞压过耗时豁免：带「必须/顺序」的文本不许被当可重跑输出", () => {
  // 场景 3 抓到过：一段含 offset 与「必须按顺序执行」的反汇编，因为只有一个
  // 3.2ms 耗时数字，被判成 rebuildable-latency 压掉 —— 压掉的正是推理约束本身。
  const constraint = judge.compressible({
    text: "两笔 store 必须按顺序执行：先写 offset 0x8，再写 offset 0x0。顺序颠倒会在 3.2ms 内崩溃。",
    outcome: "ok",
    reversible: true,
  });
  assert.equal(constraint.compressible, false);
  assert.equal(constraint.reason, "carries-numbers-or-constraints");
  assert.ok(constraint.pins.includes("必须"), `约束措辞要进 pins，实得 ${JSON.stringify(constraint.pins)}`);
});

test("判据表本身不许退化成「什么都可压」", () => {
  // 反向守卫：如果有人把 compressible 改成恒 true，上面所有「不可压」用例会一起变绿，
  // 但这条会红 —— 它要求三类真实欠账仍然被判为不可压。
  const samples = [
    { text: "SSRF blocked: private address", outcome: "error", reversible: true },
    { text: "SEGV at 0x00007ff6a1b2c3d4 rip=0x7ff6a1b2c3d4", outcome: "ok", reversible: true },
    { text: "用户临时决定不做迁移", outcome: "ok", reversible: false },
  ];
  for (const sample of samples) {
    assert.equal(judge.compressible(sample).compressible, false, `这条不该被判可压：${sample.text}`);
  }
});

test("按工具统计与待补清单都必须认错误类别覆盖（review-impl F8）", () => {
  const root = freshState();
  const ledgerFile = store.at(root, store.LAYOUT.evidenceLedger);
  // 两条失败行都归到 ssrf-blocked 类，由同一条锚点（A-235）认领。
  store.appendJsonl(ledgerFile, {
    callId: "c-ssrf-1",
    tool: "ops_bash",
    outcome: "error",
    reason: "failure-evidence",
    pins: ["ssrf-blocked"],
    errorClass: "ssrf-blocked",
    head: "SSRF blocked: example.com resolves to private address 198.18.0.4",
  });
  store.appendJsonl(ledgerFile, {
    callId: "c-ssrf-2",
    tool: "web_fetch",
    outcome: "error",
    reason: "failure-evidence",
    pins: ["ssrf-blocked"],
    errorClass: "ssrf-blocked",
    head: "SSRF blocked: raw.githubusercontent.com resolves to private address 198.18.0.9",
  });
  economics.markErrorClassCovered(root, ["ssrf-blocked"], "A-235");
  const kpi = economics.computeKpi(root, { persist: false });
  assert.equal(kpi.unpinnableTotal, 2);
  assert.equal(kpi.coverage.byErrorClass, 2);
  // 顶层 fidelity 早就认类别覆盖了，按工具与待补清单也必须认 ——
  // 否则面板上「ops_bash 覆盖率」会系统偏低，而「待补证据」里反复出现已被认领的行。
  assert.equal(kpi.byTool.ops_bash.coveredHard, 1, "byTool 必须算上类别覆盖");
  assert.equal(kpi.byTool.web_fetch.coveredHard, 1, "byTool 必须算上类别覆盖");
  assert.equal(kpi.uncovered.length, 0, "已被类别认领的行不许出现在待补证据里");
});
