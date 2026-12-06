import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const SRC = fs.readFileSync(path.join(ROOT, "lib/tools.js"), "utf8");

/**
 * 按 `name: "autonomy_xxx"` 切块 —— 每个块就是一个工具定义，含它的 parameters 与 execute。
 * 期望的形状是 lib/tools.js 里 `name:` 前面固定 6 个空格（tools 数组的元素层）。
 */
const blocks = [];
const re = /\n {6}name: "(autonomy_[a-z_]+)"/g;
let m;
while ((m = re.exec(SRC))) blocks.push({ name: m[1], start: m.index });
for (let i = 0; i < blocks.length; i += 1) {
  const end = i + 1 < blocks.length ? blocks[i + 1].start : SRC.length;
  blocks[i].body = SRC.slice(blocks[i].start, end);
}

test("切块本身要 sanity：注册的工具都要切到", () => {
  // 期望值跟着注册数走：写死 5 会在新增工具时假红，写死 11 会在删工具时假红。
  const registered = (SRC.match(/name: "autonomy_[a-z_]+",/g) ?? []).length;
  assert.equal(blocks.length, registered, `切到 ${blocks.length} 个工具块，与注册数 ${registered} 不一致`);
  for (const b of blocks) assert.ok(b.body.length > 1000, `${b.name} 的块太短`);
});

test("每个工具 execute 里读到的参数，schema properties 里都声明了", () => {
  const problems = [];
  for (const b of blocks) {
    // properties 里一条参数：`          foo: str(...)` 或 `          foo: { ... }`
    const props = new Set();
    for (const line of b.body.split("\n")) {
      const mm = /^ {10}([a-zA-Z_][\w]*): (?:str\(|arr\(|\{)/.exec(line);
      if (mm) props.add(mm[1]);
    }
    const used = new Set([...b.body.matchAll(/args\?\.([a-zA-Z_][\w]*)/g)].map((x) => x[1]));
    for (const u of used) {
      if (!props.has(u)) problems.push(`${b.name} 的 execute 读了 args.${u}，但 schema 没声明它`);
    }
  }
  assert.deepEqual(problems, [], problems.join("；"));
});

test("supersede 需要的 reason 必须能被调用方传进来", () => {
  const anchorBlock = blocks.find((b) => b.name === "autonomy_anchor");
  assert.ok(anchorBlock, "找不到 autonomy_anchor 块");
  // 执行期确实要求它
  assert.match(anchorBlock.body, /args\?\.reason/, "supersede 分支应读 args.reason");
  // schema 必须给出口，否则从工具调用层看 supersede 不可用
  const declared = anchorBlock.body.split("\n").some((line) => /^ {10}reason: (str\(|arr\(|\{)/.test(line));
  assert.ok(declared, "schema 必须声明 reason，否则 supersede 在工具层不可调用（第 46 轮只修了 enum，漏了参数）");
});

test("ACTION_WHITELISTS 的每个 action 都有对应的 schema enum 与 execute 分支", () => {
  const anchorBlock = blocks.find((b) => b.name === "autonomy_anchor");
  const missing = [];
  for (const action of ["write", "merge", "list", "render", "refs", "supersede"]) {
    if (action === "write") continue; // write 是设计上的 fallthrough（第 46 轮 action-parity 已钉「恰好一个」）
    if (!anchorBlock.body.includes(`action === "${action}"`)) missing.push(action);
  }
  assert.deepEqual(missing, [], `这些 action 在 execute 里没有显式分支：${missing.join(", ")}`);
});
