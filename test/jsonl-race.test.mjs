/**
 * mutateJsonl 的读-改-写窗口（review-impl F1）。
 *
 * 旧实现是「锁内 readJsonl → mutate → writeAtomic 整份 rename」，而 appendJsonl 不加锁
 * （实测加锁会让 verify 从 2.0s 变成 20.5s）。两者并发时，读完之后别人追加的行会被
 * 整份覆盖一起吃掉 —— 一条 append 只花几十微秒，窗口却是整个读改写。
 *
 * 修法不是加锁，是写之前再 stat 一次：文件变大就说明手里这份是旧的，重读重做。
 */
import test from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { appendJsonl, mutateJsonl, readJsonl } from "../lib/core/store.js";

function tmpDir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `dsh-jsonl-race-${name}-`));
}

test("mutate 期间被 append 的行，不许被这次覆写吃掉", () => {
  const dir = tmpDir("append");
  const file = path.join(dir, "race.jsonl");
  appendJsonl(file, { id: "before" });

  let appended = false;
  const result = mutateJsonl(file, (rows) => {
    if (!appended) {
      appended = true;
      // 模拟另一个进程：在我们读完、还没写回的这段时间里追加一行。
      appendJsonl(file, { id: "racer" });
    }
    return [...rows, { id: "mine" }];
  });

  assert.equal(result.changed, true);
  const { rows } = readJsonl(file);
  const ids = rows.map((r) => r.id);
  assert.ok(ids.includes("racer"), `并发追加的行被覆盖掉了：${JSON.stringify(ids)}`);
  assert.ok(ids.includes("mine"), "本次改动应该写进去");
  assert.ok(ids.includes("before"), "原有行必须还在");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("连续三次被打断：报错并说明现场，不许静默覆盖", () => {
  const dir = tmpDir("storm");
  const file = path.join(dir, "race.jsonl");
  appendJsonl(file, { id: "before" });

  let n = 0;
  assert.throws(
    () =>
      mutateJsonl(file, (rows) => {
        n += 1;
        appendJsonl(file, { id: `racer-${n}` });
        return [...rows, { id: "mine" }];
      }),
    /连续 3 次在读写之间被追加打断/,
  );
  assert.equal(n, 3, "三次尝试都真的发生了 —— 重试要做实事，不是第一次就放弃");
  const { rows } = readJsonl(file);
  assert.ok(
    rows.every((r) => r.id !== "mine"),
    "反复失败时不许写进去半份结果",
  );
  fs.rmSync(dir, { recursive: true, force: true });
});

test("文件不存在时 mutate 正常工作（重试逻辑不许凭空抛错）", () => {
  const dir = tmpDir("missing");
  const file = path.join(dir, "new.jsonl");
  const result = mutateJsonl(file, (rows) => {
    assert.equal(rows.length, 0);
    return [{ id: "first" }];
  });
  assert.equal(result.changed, true);
  assert.equal(readJsonl(file).rows.length, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});
