/**
 * 独立控制台（/dsh-autonomy/api/panel）的主题契约。
 *
 * 事故背景与内嵌面板同源：一开始整套配色都按深色写死在 CSS 里，宿主机是浅色
 * 桌面时，独立页打开就是「深色仪表盘」—— 能用，但与用户看到的一切割裂。
 * 现在默认深色、跟随系统浅色，且状态色/代码块底色全部提成变量，不许再散落
 * 写死的 rgba。这两条断言就是防它回退。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PANEL = path.join(path.dirname(HERE), "lib", "panel.js");
const SRC = fs.readFileSync(PANEL, "utf8");

test("独立控制台跟随系统浅色：声明 prefers-color-scheme:light 覆盖", () => {
  assert.match(SRC, /@media \(prefers-color-scheme:light\)/, "缺少浅色覆盖，浅色桌面上会是一块深色孤岛");
  assert.match(SRC, /--bg:#f7f8fa/, "浅色覆盖里应当有明确的浅背景");
});

test("独立控制台深色仍是默认（用户先看到的是深色）", () => {
  assert.match(SRC, /:root\{--bg:#0f1115;/, "深色必须是默认值，不能被浅色覆盖掉");
});

test("状态色与代码块底色走变量，不散落写死的 rgba", () => {
  for (const token of ["--ok-line", "--warn-line", "--bad-line", "--ok-bg", "--warn-bg", "--bad-bg", "--code", "--bar"]) {
    assert.ok(SRC.includes(`var(${token})`), `${token} 应当在样式里被引用`);
  }
  // 写死的深色底只允许出现在 :root 定义里
  const bodyStart = SRC.indexOf('"*{box-sizing:border-box}"');
  assert.ok(bodyStart > 0, "样式表应当有 body 规则起点");
  const tail = SRC.slice(bodyStart);
  const strays = [...tail.matchAll(/#0f1115|#171a21|#0b0d11|rgba\(15,17,21/g)].map((m) => m[0]);
  assert.deepEqual(strays, [], `:root 之外不允许再写死深色底，发现：${strays.join(" ")}`);
});
