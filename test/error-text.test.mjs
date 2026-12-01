#!/usr/bin/env node
/**
 * error-text.test.mjs —— 第 31 轮：出错时说的是不是人话。
 *
 * 这一轮查的是「文案层」：面板 / CLI / 工具在出错时说的是不是人话，
 * 有没有把「我不知道」说成「我没有」。
 *
 * 为什么盯文案：措辞不是装饰，是判据的一部分。
 * 「registration.json 不存在」是一句断言 —— 其实我们并不知道它存不存在，
 * 只知道这一次没读到。把「没读到」写成「不存在」，等于自己造一个假事实；
 * 假事实进了界面，下一个人（或者三天后的我）会拿它做判断。
 *
 * 本文件守三件事：
 *   ① 「读失败」与「没读到」必须分开说；
 *   ② 不许把「没读到」断言成「不存在」；
 *   ③ 模型自查用的那个出口（autonomy_state）必须报工具注册状态 ——
 *      registration.json 是「宿主到底收没收我的工具」的唯一现场，
 *      而这个出口以前完全不提它（§0.1 的 F5/F10 事故：宿主拒收全部 8 个工具，
 *      插件毫无察觉）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { buildToolDefinitions } from "../lib/tools.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLIENT_FILE = path.join(ROOT, "lib", "client.js");
const PANEL_FILE = path.join(ROOT, "lib", "panel.js");
const TOOLS_FILE = path.join(ROOT, "lib", "tools.js");

function read(file) {
  return fs.readFileSync(file, "utf8");
}

/** 造一个临时状态目录（测试自己负责删）。 */
function tempDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `autonomy-${label}-`));
}

/** 跑一次 autonomy_state，拿它真正输出的文本。 */
async function stateOutput(stateRoot) {
  const definitions = buildToolDefinitions({ stateRoot, config: {}, ctx: {}, getTools: () => ({}) });
  const tool = definitions.find((definition) => definition.name === "autonomy_state");
  assert.ok(tool, "autonomy_state 没注册");
  return await tool.execute(
    {},
    { agent: { id: "t", session: { id: "t" } }, signal: { throwIfAborted() {} }, callId: "direct" },
  );
}

test("「读失败」和「没读到」必须分开说：三个出口都要能区分", () => {
  const client = read(CLIENT_FILE);
  const panel = read(PANEL_FILE);
  const tools = read(TOOLS_FILE);
  assert.ok(client.includes("registrationReadFailed"), "client.js 没用 registrationReadFailed —— 分不出读失败和没读到");
  assert.ok(panel.includes("registrationReadFailed"), "panel.js 没用 registrationReadFailed —— 分不出读失败和没读到");
  assert.ok(tools.includes("registration.json 读失败"), "tools.js 没把「读失败」单独说出来");
  assert.ok(tools.includes("还没读到 registration.json"), "tools.js 没把「还没读到」单独说出来");
});

test("不许把「没读到」写成「不存在」（那是断言，不是事实）", () => {
  for (const [label, file] of [
    ["client.js", CLIENT_FILE],
    ["panel.js", PANEL_FILE],
    ["tools.js", TOOLS_FILE],
  ]) {
    assert.ok(!read(file).includes("registration.json 不存在"), `${label} 把「没读到」写成了「不存在」`);
  }
});

test("autonomy_state 必须报工具注册状态：模型自查时最该先看这一行", async () => {
  const dir = tempDir("reg-ok");
  try {
    fs.writeFileSync(
      path.join(dir, "registration.json"),
      JSON.stringify({ at: "2026-12-01T00:00:00.000Z", ok: ["a", "b"], failed: [] }),
      "utf8",
    );
    const out = await stateOutput(dir);
    assert.ok(out.includes("## 工具注册"), "autonomy_state 输出里没有「工具注册」小节");
    assert.ok(/已注册 2 个，失败 0 个/.test(out), `已注册数字没报出来：\n${out}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("空库要说「还没读到」，坏文件要说「读失败」—— 两者不许混", async () => {
  const empty = tempDir("reg-empty");
  try {
    const outEmpty = await stateOutput(empty);
    assert.ok(outEmpty.includes("还没读到 registration.json"), `空库不该说「不存在」：\n${outEmpty}`);
  } finally {
    fs.rmSync(empty, { recursive: true, force: true });
  }

  const broken = tempDir("reg-broken");
  try {
    fs.writeFileSync(path.join(broken, "registration.json"), "{ this is not json", "utf8");
    const outBroken = await stateOutput(broken);
    assert.ok(outBroken.includes("registration.json 读失败"), `坏文件该说「读失败」：\n${outBroken}`);
    assert.ok(!outBroken.includes("还没读到"), "坏文件被说成「还没读到」—— 那是把读失败说成没写过");
  } finally {
    fs.rmSync(broken, { recursive: true, force: true });
  }
});
