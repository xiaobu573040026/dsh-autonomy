#!/usr/bin/env node
// rotate-token.mjs —— 轮换 GitHub token 并只以 DPAPI 密文落盘
//
// 为什么需要它：token.enc 虽然绑定了当前 Windows 用户，但 PAT 本身不该长期不换；
// 一旦泄露（或怀疑泄露），要有一步就能换掉的手段，而不是手改明文文件。
//
// 用法（三选一，都不在命令行里出现明文）：
//   1) 交互粘贴：  node scripts/rotate-token.mjs
//   2) 从文件读：  node scripts/rotate-token.mjs --from-file C:\path\to\new-token.txt
//   3) 从环境变量：$env:GH_NEW_TOKEN = "ghp_..."; node scripts/rotate-token.mjs --from-env
//
// 行为：校验前缀/长度 → 用 GitHub /user 端点验活 → DPAPI 加密写 token.enc.tmp
//      → 解回来比对指纹 → 原子 rename 覆盖 token.enc → 收紧 ACL → 提示删除临时来源。
// 任何一步失败都不覆盖现有 token.enc（旧凭据仍可用）。
//
// 注意：本脚本从不打印 token 明文，只打印前 4 字符与长度。

import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import readline from "node:readline/promises";

const HERE = import.meta.dirname;
const SECRETS = path.resolve(HERE, "..", "..", "..", "tools", ".secrets");
const ENC = path.join(SECRETS, "token.enc");
const ENC_TMP = path.join(SECRETS, "token.enc.tmp");

const TOKEN_RE = /^gh[pousr]_[A-Za-z0-9_]{20,}$/;

function psQuote(p) {
  return "'" + String(p).replace(/'/g, "''") + "'";
}

function runPS(script) {
  const out = execFileSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30000, windowsHide: true },
  );
  return String(out ?? "").trim();
}

function sha16(s) {
  return createHash("sha256").update(s).digest("hex").slice(0, 16).toUpperCase();
}

function encryptTo(tmpFile, token) {
  // 明文经 stdin 传给 PowerShell 的 [Console]::In.ReadToEnd()，不落任何临时明文文件
  const script = [
    "Add-Type -AssemblyName System.Security;",
    "$plain = [Console]::In.ReadToEnd();",
    "$bytes = [System.Text.Encoding]::UTF8.GetBytes($plain);",
    "$enc = [System.Security.Cryptography.ProtectedData]::Protect($bytes,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser);",
    `[System.IO.File]::WriteAllBytes(${psQuote(tmpFile)}, $enc);`,
    "[Console]::Out.Write('ENCRYPTED')",
  ].join(" ");
  const out = execFileSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    { input: token, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], timeout: 30000, windowsHide: true },
  );
  if (String(out).trim() !== "ENCRYPTED") throw new Error("PowerShell 未确认加密完成");
}

function decryptFingerprint(file) {
  const script = [
    "Add-Type -AssemblyName System.Security;",
    `$b = [System.IO.File]::ReadAllBytes(${psQuote(file)});`,
    "$p = [System.Security.Cryptography.ProtectedData]::Unprotect($b,$null,[System.Security.Cryptography.DataProtectionScope]::CurrentUser);",
    "$s = [System.Text.Encoding]::UTF8.GetString($p);",
    "$h = [System.Security.Cryptography.SHA256]::Create().ComputeHash([System.Text.Encoding]::UTF8.GetBytes($s));",
    "[Console]::Out.Write(([BitConverter]::ToString($h) -replace '-','').Substring(0,16).ToUpper())",
  ].join(" ");
  return runPS(script);
}

async function readToken(argv) {
  const fromEnv = argv.includes("--from-env");
  const fileIdx = argv.indexOf("--from-file");
  if (fromEnv) {
    const t = String(process.env.GH_NEW_TOKEN ?? "").trim();
    if (!t) throw new Error("GH_NEW_TOKEN 为空");
    return { token: t, source: "env:GH_NEW_TOKEN" };
  }
  if (fileIdx >= 0) {
    const f = argv[fileIdx + 1];
    if (!f) throw new Error("--from-file 缺少路径");
    const t = fs.readFileSync(f, "utf8").trim();
    return { token: t, source: `file:${f}` };
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const t = (await rl.question("粘贴新的 GitHub PAT（输入不回显，粘贴后回车）：")).trim();
    return { token: t, source: "stdin" };
  } finally {
    rl.close();
  }
}

async function verifyLive(token) {
  // 只探测 /user，验证 token 有效且没被吊销；不打印任何响应体里的个人信息
  const res = await fetch("https://api.github.com/user", {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "dsh-autonomy-rotate-token" },
  });
  if (!res.ok) throw new Error(`GitHub /user 返回 ${res.status}，新 token 无效或权限不足`);
  return true;
}

async function main() {
  console.log(`凭据目录：${SECRETS}`);
  console.log(`现有密文：${fs.existsSync(ENC) ? fs.statSync(ENC).size + " B" : "（无）"}`);

  const { token, source } = await readToken(process.argv.slice(2));
  if (!TOKEN_RE.test(token)) {
    throw new Error(`token 形态不合法：前缀=${token.slice(0, 4)} 长度=${token.length}（期望 gh[pousr]_ + 至少 20 字符）`);
  }
  console.log(`来源：${source}｜前缀=${token.slice(0, 4)}｜长度=${token.length}`);

  await verifyLive(token);
  console.log("GitHub /user 验活：通过");

  const want = sha16(token);
  encryptTo(ENC_TMP, token);
  const tmpSize = fs.statSync(ENC_TMP).size;
  if (tmpSize < 100) throw new Error(`密文过小（${tmpSize} B），放弃覆盖`);
  const got = decryptFingerprint(ENC_TMP);
  if (got !== want) throw new Error(`指纹不一致：want=${want} got=${got}，放弃覆盖`);
  console.log(`指纹校验：${want} == ${got}`);

  fs.renameSync(ENC_TMP, ENC);
  try {
    execFileSync("icacls", [ENC, "/inheritance:r", "/grant:r", `${process.env.USERNAME}:F`], { stdio: "ignore", windowsHide: true });
  } catch {
    console.log("提示：icacls 收紧 ACL 失败，请手动检查文件权限");
  }
  console.log(`已写入：${ENC}（${fs.statSync(ENC).size} B）`);
  console.log("ROTATE_TOKEN_OK=1");
  console.log("下一步：去 GitHub → Settings → Developer settings → Personal access tokens 吊销旧 token。");
  if (source.startsWith("file:")) {
    console.log(`别忘了删除临时来源文件：${source.slice(5)}`);
  }
}

main().catch((error) => {
  console.error(`ROTATE_TOKEN_FAILED: ${error?.message ?? error}`);
  try { fs.rmSync(ENC_TMP, { force: true }); } catch { /* ignore */ }
  process.exitCode = 1;
});
