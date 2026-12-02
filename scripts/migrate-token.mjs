// migrate-token.mjs — 一次性把明文 token.json 迁到 DPAPI 密文 token.enc。
//
// 用法：node scripts/migrate-token.mjs [--verify-only]
//   --verify-only：只验证 token.enc 能解出与 token.json 相同的 token，不改动任何文件。
// 明文只在 PowerShell 进程内从 token.json 读到并加密，不经过 stdout、不落盘、不进日志。
// A-130：写 .tmp → assert → rename，绝不就地截断。
// PowerShell -Command 模式下额外参数会被拼到命令文本末尾当代码解析，路径用单引号字面量嵌入。
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SECRETS = path.resolve(HERE, "..", "..", "..", "tools", ".secrets");
const PLAIN = path.join(SECRETS, "token.json");
const ENC = path.join(SECRETS, "token.enc");
const ENC_TMP = path.join(SECRETS, "token.enc.tmp");
const SCOPE = "[System.Security.Cryptography.DataProtectionScope]::CurrentUser";
const verifyOnly = process.argv.includes("--verify-only");

function psQuote(p) {
  return "'" + String(p).replace(/'/g, "''") + "'";
}
function runPS(script) {
  return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 20000, windowsHide: true,
  }).trim();
}

if (!fs.existsSync(PLAIN)) {
  console.error(`明文 token 不存在：${PLAIN}`);
  process.exit(2);
}
const plainToken = String(JSON.parse(fs.readFileSync(PLAIN, "utf8")).token);
const plainHash = createHash("sha256").update(plainToken).digest("hex").slice(0, 16).toUpperCase();

const PS_FINGERPRINT = [
  "Add-Type -AssemblyName System.Security;",
  `$bytes=[System.IO.File]::ReadAllBytes(${psQuote(ENC)});`,
  `$plain=[System.Security.Cryptography.ProtectedData]::Unprotect($bytes,$null,${SCOPE});`,
  "$sha=[System.Security.Cryptography.SHA256]::Create().ComputeHash($plain);",
  "[Console]::Out.Write(([System.BitConverter]::ToString($sha)).Replace('-','').Substring(0,16))",
].join(" ");

if (verifyOnly) {
  if (!fs.existsSync(ENC)) {
    console.error(`密文不存在：${ENC}`);
    process.exit(2);
  }
  const encHash = runPS(PS_FINGERPRINT).toUpperCase();
  const ok = encHash === plainHash;
  console.log(JSON.stringify({ mode: "verify-only", plainHash, encHash, match: ok }));
  process.exit(ok ? 0 : 1);
}

const PS_ENCRYPT = [
  "Add-Type -AssemblyName System.Security;",
  `$j=Get-Content -Raw -LiteralPath ${psQuote(PLAIN)} | ConvertFrom-Json;`,
  "$plain=[System.Text.Encoding]::UTF8.GetBytes($j.token);",
  `$enc=[System.Security.Cryptography.ProtectedData]::Protect($plain,$null,${SCOPE});`,
  `[System.IO.File]::WriteAllBytes(${psQuote(ENC_TMP)},$enc);`,
  "[Console]::Out.Write('ENCRYPTED')",
].join(" ");

const out = runPS(PS_ENCRYPT);
if (out !== "ENCRYPTED" || !fs.existsSync(ENC_TMP) || fs.statSync(ENC_TMP).size < 100) {
  console.error(`加密失败：out=${out}`);
  process.exit(1);
}
// A-130：assert 临时文件存在且非空，再 rename 覆盖。
fs.renameSync(ENC_TMP, ENC);

const encHash = runPS(PS_FINGERPRINT).toUpperCase();
if (encHash !== plainHash) {
  console.error(`指纹不匹配：plain=${plainHash} enc=${encHash}`);
  process.exit(1);
}
console.log(JSON.stringify({ mode: "migrate", encBytes: fs.statSync(ENC).size, plainHash, encHash, match: true }));
console.log("TOKEN_MIGRATED=1 — token.enc 已生成并验证；下一步改 release.mjs 优先读密文，全链绿后删除明文 token.json");
