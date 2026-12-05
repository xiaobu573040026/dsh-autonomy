/**
 * 57 条 trap 锚点，每一条都必须有明确归属：被变异体钉住，或者写清为什么做不了。
 *
 * 为什么要有这条守卫：`bin/vacuity-candidates.mjs` 只是列候选，列出来不等于决定了 ——
 * 剩下的候选会年复一年地悬在那里，既没人做也没人说清做不了。
 * 这张表（`test/fixtures/vacuity-decisions.mjs`）把「缺口」变成「判断」，
 * 而这条测试保证判断不会悄悄失效：锚点撤了、变异体补上了、理由写得太敷衍，都会当场红。
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadAnchors } from "../lib/core/anchors.js";
import { MUTANTS } from "./fixtures/vacuity-variants.mjs";
import { DECISIONS } from "./fixtures/vacuity-decisions.mjs";
import { KNOWN_UNDECIDED } from "./fixtures/vacuity-known-undecided.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const STATE = path.join(HERE, "..", ".state");
const HAS_STATE = fs.existsSync(path.join(STATE, "anchors"));

/** 有变异体指向的 trap id。anchorId 为 null 的是「记得清来历但找不到对应锚点」。 */
function mutantAnchors() {
  return new Set(MUTANTS.map((m) => m.anchorId).filter((id) => typeof id === "string" && id.length > 0));
}

test("每条 live trap 都有归属：变异体钉住，或写明为什么做不了", { skip: HAS_STATE ? false : "发布副本不带 .state：归属完整性在开发库（源包）侧校验" }, () => {
  const traps = loadAnchors(STATE).filter((row) => row.kind === "trap" && !row.validUntil);
  assert.ok(traps.length > 40, `live trap 只有 ${traps.length} 条，先确认读到了锚点库`);

  const covered = mutantAnchors();
  const undecided = traps
    .filter((row) => !covered.has(row.id) && !Object.hasOwn(DECISIONS, row.id))
    .map((row) => row.id)
    .sort();

  // 锚点库是多会话共享的：别的会话写进来的 trap 本包管不了，但它们必须被显式登记。
  // 于是「未决定集合」=「已知未决定集合」，多一条就红 —— 三种出口都得动手，没有静默通道。
  assert.deepEqual(
    undecided,
    Object.keys(KNOWN_UNDECIDED).sort(),
    "未决定的 trap 集合变了：新增的要么补变异体、要么在 vacuity-decisions.mjs 写明为什么做不了、要么登记进 vacuity-known-undecided.mjs",
  );
});

test("判断理由不许敷衍：至少 15 个字符，且说的是「为什么现在做不了」", () => {
  const entries = Object.entries(DECISIONS);
  assert.ok(entries.length > 40, `判断表只有 ${entries.length} 条，与 live trap 数量对不上`);
  const thin = entries.filter(([, reason]) => typeof reason !== "string" || reason.trim().length < 15);
  assert.deepEqual(thin.map(([id]) => id), [], "理由太短等于没说：写清需要什么条件才能构造出变异体");
});

test("判断表不许过期：登记的 id 必须还是现存 trap，且不能与变异体重复", { skip: HAS_STATE ? false : "发布副本不带 .state" }, () => {
  const live = new Set(loadAnchors(STATE).filter((row) => row.kind === "trap" && !row.validUntil).map((row) => row.id));
  const covered = mutantAnchors();

  const stale = Object.keys(DECISIONS).filter((id) => !live.has(id));
  assert.deepEqual(stale, [], "这些 id 已经不是 live trap 了：锚点被撤或编号变了，判断表要同步");

  const both = Object.keys(DECISIONS).filter((id) => covered.has(id));
  assert.deepEqual(both, [], "这些 id 既有变异体又登记成「做不了」—— 两处说法必须一致");

  // 已知未决定的条目一旦被补上变异体或写进判断表，就必须从这张表里删掉，否则它会变成化石。
  const settled = Object.keys(KNOWN_UNDECIDED).filter((id) => covered.has(id) || Object.hasOwn(DECISIONS, id));
  assert.deepEqual(settled, [], "这些 id 已经定了（有变异体或判断记录），从 vacuity-known-undecided.mjs 里删掉");
});

test("变异体的 anchorId 必须指向现存锚点（含非 trap 类型的来历）", { skip: HAS_STATE ? false : "发布副本不带 .state" }, () => {
  const rows = loadAnchors(STATE);
  const byId = new Map(rows.map((row) => [row.id, row]));
  const dead = [];
  for (const mutant of MUTANTS) {
    if (!mutant.anchorId) continue;
    const row = byId.get(mutant.anchorId);
    if (!row) dead.push(`${mutant.id} → ${mutant.anchorId}（不存在）`);
    else if (row.validUntil) dead.push(`${mutant.id} → ${mutant.anchorId}（已撤）`);
  }
  assert.deepEqual(dead, []);
});
