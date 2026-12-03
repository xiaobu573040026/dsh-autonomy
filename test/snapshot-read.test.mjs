// 第 47 轮守卫：一次快照里同一份账本只能有一个答案（A-DSH98）
//
// 背景：buildState 一次会读同一份账本 3–5 遍（triage 读 evidenceLedger、selfAudit 读 recallHits、
// 各模块各读 gates）。版本戳缓存只在「文件一个字节都没变」时命中，所以只要文件在这几次读
// 之间被写一下，同一份快照里就会同时出现两个时刻的数字 —— 面板上「闸门 40 次」与
// 「自检说闸门 41 次」并存，谁都对，合起来就是错的。
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = path.dirname(HERE);
const TMP = path.join(PACKAGE_ROOT, ".test-tmp", "snapshot-read");
const STORE = path.join(PACKAGE_ROOT, "lib", "core", "store.js");

fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(TMP, { recursive: true });

const { readJsonl, withReadSnapshot, clearReadCache } = await import(pathToFileURL(STORE).href);

function fresh(name) {
  const file = path.join(TMP, name);
  fs.rmSync(file, { force: true });
  return file;
}

test("窗口内：文件在两次读之间被改，答案仍然是同一份", () => {
  const file = fresh("same-window.jsonl");
  fs.writeFileSync(file, '{"v":1}\n', "utf8");
  clearReadCache();
  withReadSnapshot(() => {
    const first = readJsonl(file);
    assert.equal(first.rows.length, 1);
    assert.equal(first.rows[0].v, 1);
    // 故意在窗口内改写（字节数还变了 ⇒ 版本戳一定会变）
    fs.writeFileSync(file, '{"v":2}\n{"v":3}\n', "utf8");
    const second = readJsonl(file);
    assert.equal(second.rows.length, 1, "窗口内不该看见新写进来的第二行");
    assert.equal(second.rows[0].v, 1, "窗口内必须还是第一次读到的那份字节");
  });
});

test("窗口外：同一份文件读到的是新内容（窗口不会泄漏成永久缓存）", () => {
  const file = fresh("outside-window.jsonl");
  fs.writeFileSync(file, '{"v":1}\n', "utf8");
  clearReadCache();
  withReadSnapshot(() => readJsonl(file));
  fs.writeFileSync(file, '{"v":2}\n{"v":3}\n', "utf8");
  const after = readJsonl(file);
  assert.equal(after.rows.length, 2);
  assert.equal(after.rows[1].v, 3);
});

test("嵌套窗口复用外层：内层结束后外层仍然只有一份答案", () => {
  const file = fresh("nested.jsonl");
  fs.writeFileSync(file, '{"v":"outer"}\n', "utf8");
  clearReadCache();
  withReadSnapshot(() => {
    assert.equal(readJsonl(file).rows[0].v, "outer");
    fs.writeFileSync(file, '{"v":"inner"}\n', "utf8");
    const inner = withReadSnapshot(() => readJsonl(file));
    assert.equal(inner.rows[0].v, "outer", "内层不该重读");
    assert.equal(readJsonl(file).rows[0].v, "outer", "内层结束后外层窗口仍然有效");
  });
  // 外层关掉之后才看得见新值
  assert.equal(readJsonl(file).rows[0].v, "inner");
});

test("返回的行是副本：调用方改行不会污染窗口缓存", () => {
  const file = fresh("copy.jsonl");
  fs.writeFileSync(file, '{"v":1}\n', "utf8");
  clearReadCache();
  withReadSnapshot(() => {
    const first = readJsonl(file);
    first.rows[0].v = 999;
    const second = readJsonl(file);
    assert.equal(second.rows[0].v, 1, "缓存里的行被调用方改坏了");
  });
});

test("空账本也进窗口：窗口内建成文件也不会换答案", () => {
  const file = fresh("empty-then-created.jsonl");
  clearReadCache();
  withReadSnapshot(() => {
    const empty = readJsonl(file);
    assert.equal(empty.rows.length, 0);
    fs.writeFileSync(file, '{"v":"late"}\n', "utf8");
    const again = readJsonl(file);
    assert.equal(again.rows.length, 0, "窗口内「刚才还不存在」这个答案必须保持一致");
  });
  assert.equal(readJsonl(file).rows.length, 1);
});

test("buildState 真的把快照包进只读窗口（源码钉）", () => {
  const stateSrc = fs.readFileSync(path.join(PACKAGE_ROOT, "lib", "core", "state.js"), "utf8");
  assert.ok(stateSrc.includes("return withReadSnapshot(() => collectState("), "buildState 没有走只读窗口");
  assert.ok(stateSrc.includes("function collectState(stateRoot, config = {}) {"), "collectState 不存在");
  const storeSrc = fs.readFileSync(STORE, "utf8");
  assert.ok(storeSrc.includes("export function withReadSnapshot(fn) {"), "store.js 没导出 withReadSnapshot");
  assert.ok(
    storeSrc.includes("if (readSnapshot && readSnapshot.has(file)) {"),
    "readJsonl 没有窗口命中分支 —— 窗口等于没开",
  );
});
