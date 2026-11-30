// 覆盖守卫：test/ 下每个测试文件都必须真的被 verify 跑过。
//
// 事故背景（2026-11-30）：install.test.mjs（10 条）、legacy-migration.test.mjs（5 条）、
// triage.test.mjs（14 条）三个文件写好了、单独跑也全过，却始终不在 package.json 的
// verify 链里 —— verify 一直报 42/42 全绿，而这 29 条断言从来没被跑过一次。
// 「测试写了」和「测试在跑」是两件事，靠人记名单迟早会漏，所以把这件事本身做成断言。
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// 第 6 条要拿 LAYOUT 当基准，所以从代码里读，不从注释里读。
import { LAYOUT } from "../lib/core/store.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(fs.readFileSync(path.join(here, "..", "package.json"), "utf8"));
const verify = String(pkg.scripts?.verify ?? "");

// 本文件自己不能计入期望（否则第一次加进来之前永远红）。
const SELF = "verify-coverage.test.mjs";

test("test/ 下每个 *.test.mjs 都出现在 verify 链里（写了不跑等于没写）", () => {
  const files = fs.readdirSync(here).filter((f) => f.endsWith(".test.mjs") && f !== SELF).sort();
  assert.ok(files.length >= 20, `测试文件数量异常（${files.length}），先确认目录没读错`);
  const missing = files.filter((f) => !verify.includes(`test/${f}`));
  assert.deepEqual(missing, [], `这些测试文件没被 verify 跑过：${missing.join("、")}`);
});

test("非 *.test.mjs 的场景脚本也必须挂进 verify", () => {
  for (const script of [
    "test/scenarios/run-all.mjs",
    "test/smoke-installed.mjs",
    "test/panel-behavior.test.mjs",
    "bin/api-report.mjs --check",
  ]) {
    assert.ok(verify.includes(script), `${script} 不在 verify 链里`);
  }
});

test("verify 链里没有重复步骤（重复跑只是浪费时间，还会掩盖顺序问题）", () => {
  const steps = verify.split(" && ").map((s) => s.trim()).filter(Boolean);
  const dup = steps.filter((s, i) => steps.indexOf(s) !== i);
  assert.deepEqual([...new Set(dup)], [], `重复步骤：${[...new Set(dup)].join("、")}`);
});

test("README 的命令表覆盖 CLI 的每个 case（新命令忘了写进文档，这里先红）", () => {
  const readme = fs.readFileSync(path.join(here, "..", "README.md"), "utf8");
  const cli = fs.readFileSync(path.join(here, "..", "bin", "autonomy.mjs"), "utf8");
  const cases = [...cli.matchAll(/case "([a-z]+)"/g)].map((m) => m[1]);
  assert.ok(cases.length >= 15, `CLI case 数异常（${cases.length}）`);
  const missing = [...new Set(cases)].filter(
    (name) => !readme.includes(`autonomy.mjs ${name}`) && !readme.includes("`" + name + "`")
  );
  assert.deepEqual(missing, [], `CLI 有但 README 没写的命令：${missing.join("、")}`);
});

test("文档标题里不许写模块数（写到「八个」时实际已经十三节）", () => {
  const design = fs.readFileSync(path.join(here, "..", "docs", "design.md"), "utf8");
  // 事故：标题长期写「## 2. 八个模块」，而 2.1–2.10 + 三个后续模块段实际是 13 节。
  // 数字型标题必然过期，所以直接禁止这一类写法；要表达规模就让它自己数出来。
  const bad = design.match(/^##+ .{0,8}[一二三四五六七八九十]+个模块.*$/m);
  assert.equal(bad, null, `标题里写死了模块数（会过期）：${bad?.[0] ?? ""}`);
  const sections = (design.match(/^### 2\.\d+ /gm) || []).length;
  assert.ok(sections >= 8, `design 的 2.x 小节只有 ${sections} 节，可能被误删`);
});

test("README 的状态目录清单必须与 LAYOUT 一致（文档不许列不存在的文件）", () => {
  // 事故背景（2026-11-30）：文件已改名 evidence-ledger.jsonl，README 与 design 的状态清单
  // 还写着 hypotheses.jsonl；同时 events.jsonl / registration.json / recall-hits.jsonl
  // 三个文件确实存在却从没被列出来过。清单靠人维护必然漂移，所以让文档与 LAYOUT 互相校对。
  const readme = fs.readFileSync(path.join(here, "..", "README.md"), "utf8");
  const start = readme.indexOf("## 状态目录");
  assert.ok(start >= 0, "README 里找不到「## 状态目录」章节");
  const end = readme.indexOf("\n---", start);
  const body = readme.slice(start, end < 0 ? readme.length : end);

  const known = new Set(Object.values(LAYOUT));
  const listed = [...body.matchAll(/^\s{2}([A-Za-z][\w.-]*\.(?:jsonl|json))/gm)].map((m) => m[1]);
  assert.ok(listed.length >= 8, `状态目录清单只解析出 ${listed.length} 个文件，正则可能失效：${listed}`);
  for (const name of listed) {
    assert.ok(known.has(name), `README 列了 ${name}，但 LAYOUT 里没有这个文件（文档在说谎）`);
  }

  for (const name of ["pending.jsonl", "gates.jsonl", "evidence-ledger.jsonl", "objectives.jsonl", "registration.json"]) {
    assert.ok(body.includes(name), `LAYOUT 里有 ${name}，README 的状态目录清单没列它`);
  }
});
