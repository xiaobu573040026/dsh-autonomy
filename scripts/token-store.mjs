// token-store.mjs — 从 DPAPI(CurrentUser) 加密文件读取 GitHub token。
//
// 设计（第 45 轮维护性迁移）：
//   磁盘上只有 DPAPI 密文 token.enc，绑定当前 Windows 用户，复制到别的机器/用户解不开。
//   明文只在进程内存里经 stdout 管道传给 release.mjs，绝不落盘、绝不写日志。
//   明文 token.json 仅作为过渡 fallback；迁移验证通过后删除。
//   解密失败一律返回 null（不抛、不打印），让 release.mjs 按既定凭据顺序降级。
import { execFileSync } from "node:child_process";
import fs from "node:fs";

const SCOPE = "[System.Security.Cryptography.DataProtectionScope]::CurrentUser";

// PowerShell -Command 模式下额外参数会被拼到命令文本末尾当代码解析（报 UnexpectedToken）。
// 因此路径必须用单引号字面量嵌入脚本；单引号在 PS 里转义成两个单引号。
function psQuote(p) {
  return "'" + String(p).replace(/'/g, "''") + "'";
}

export function readProtectedToken(file) {
  if (!file || !fs.existsSync(file)) return null;
  const ps = [
    "Add-Type -AssemblyName System.Security;",
    `$bytes=[System.IO.File]::ReadAllBytes(${psQuote(file)});`,
    `$plain=[System.Security.Cryptography.ProtectedData]::Unprotect($bytes,$null,${SCOPE});`,
    "[Console]::Out.Write([System.Text.Encoding]::UTF8.GetString($plain))",
  ].join(" ");
  try {
    const out = execFileSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", ps],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 20000, windowsHide: true },
    );
    const token = String(out).trim();
    // GitHub fine-grained / classic token 前缀白名单：防止把噪声当 token 传给 GitHub。
    return /^gh[pousr]_[A-Za-z0-9_]+$/.test(token) ? token : null;
  } catch {
    return null;
  }
}
