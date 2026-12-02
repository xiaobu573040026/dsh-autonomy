// token-store.test.mjs — 第 45 轮守卫：GitHub token 从 DPAPI 密文读取。
//
// 背景：明文 token.json（scope 含 delete_repo）长期落盘在 work/tools/.secrets/。
// 迁移到 DPAPI(CurrentUser) 密文 token.enc：绑定当前 Windows 用户，复制到别处解不开。
// 这里守两件事：
//   ① 静态：release.mjs 的 resolveToken 必须先读 token.enc 再读明文 token.json；
//   ② 行为：token-store.mjs 能解出符合 GitHub token 格式的明文（有 token.enc 时跑，没有则 skip）。
// 不打印 token、不钉具体指纹（轮换 token 不该让守卫变红）。
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = path.resolve(HERE, "..");
const RELEASE = path.join(PKG_ROOT, "scripts", "release.mjs");
const STORE = path.join(PKG_ROOT, "scripts", "token-store.mjs");
// 源目录 work/dsh-autonomy 与发布副本 work/release/dsh-autonomy 相对 work/tools 的深度不同，
// 两边都能找到同一份 work/tools/.secrets（向上探测，不写死层数）。
const SECRETS_CANDIDATES = [
  path.resolve(PKG_ROOT, "..", "tools", ".secrets"),
  path.resolve(PKG_ROOT, "..", "..", "tools", ".secrets"),
];
const SECRETS = SECRETS_CANDIDATES.find((d) => fs.existsSync(d)) ?? SECRETS_CANDIDATES[1];
const TOKEN_ENC = path.join(SECRETS, "token.enc");
const NL = String.fromCharCode(10);

function stripComments(src) {
  return src.split(NL).filter((l) => !String(l).trimStart().startsWith("//")).join(NL);
}

test("release.mjs 凭据顺序：DPAPI 密文优先于明文 token.json", () => {
  const src = stripComments(fs.readFileSync(RELEASE, "utf8"));
  assert.ok(src.includes('from "./token-store.mjs"'), "release.mjs 必须 import readProtectedToken");
  assert.ok(src.includes("readProtectedToken("), "resolveToken 必须调用 readProtectedToken");
  const importAt = src.indexOf('from "./token-store.mjs"');
  const encReadAt = src.indexOf("readProtectedToken(path.join(dev");
  const plainReadAt = src.indexOf('path.join(dev, "token.json")');
  assert.ok(importAt > 0 && encReadAt > importAt, "import 必须在读密文之前");
  assert.ok(plainReadAt > encReadAt, `密文读取必须在明文 fallback 之前（enc=${encReadAt} plain=${plainReadAt}）`);
});

test("token-store.mjs 用 DPAPI CurrentUser，且解出的 token 走白名单", () => {
  const src = stripComments(fs.readFileSync(STORE, "utf8"));
  assert.ok(src.includes("ProtectedData") && src.includes("Unprotect"), "必须用 DPAPI Unprotect");
  assert.ok(src.includes("CurrentUser"), "必须绑定 CurrentUser scope");
  assert.ok(/gh\[pousr\]_/.test(src), "必须有 GitHub token 前缀白名单，防噪声当 token");
  assert.ok(!/console\.(log|error)/.test(src), "token-store 不得打印任何东西（token 不能进日志）");
});

test("token.enc 能解出合法 GitHub token（本机有密文时）", {
  skip: fs.existsSync(TOKEN_ENC) ? false : "本机无 token.enc（干净 clone 无本机凭据）",
}, async () => {
  const { readProtectedToken } = await import(pathToFileURL(STORE).href);
  const token = readProtectedToken(TOKEN_ENC);
  assert.ok(token, "DPAPI 应能解出 token（当前用户/当前机器）");
  assert.match(token, /^gh[pousr]_[A-Za-z0-9_]+$/, "解出的必须是 GitHub token 格式");
});

// ── 第 45 轮补充：轮换脚本必须能换 token，且不靠命令行传明文 ──
const ROTATE = path.join(PKG_ROOT, "scripts", "rotate-token.mjs");
const rotateSrc = fs.existsSync(ROTATE) ? fs.readFileSync(ROTATE, "utf8") : "";

test("轮换脚本存在且有验活与指纹校验", () => {
  assert.ok(rotateSrc, "scripts/rotate-token.mjs 必须存在（换 token 要有一步到位的手段）");
  assert.ok(rotateSrc.includes("https://api.github.com/user"), "轮换前必须验活，否则换进去一个死 token");
  assert.ok(rotateSrc.includes("sha16(") && rotateSrc.includes("指纹不一致"), "必须比对新旧指纹，防止密文写坏");
  assert.ok(rotateSrc.includes("renameSync"), "必须原子替换，不能就地覆盖 token.enc");
});

test("轮换脚本不把明文放进命令行参数", () => {
  // 明文只允许经 stdin 送进 PowerShell；出现在 argv 或临时明文文件里都算泄露
  assert.ok(!/--token\b|argv\[.*token/i.test(rotateSrc), "不得提供 --token 这类明文字面参数");
  assert.ok(rotateSrc.includes("[Console]::In.ReadToEnd()"), "明文必须从 stdin 读，不落临时文件");
  assert.ok(rotateSrc.includes("ROTATE_TOKEN_OK=1"), "成功必须给一个可判定的标记");
  assert.ok(!/console\.log\([^)]*token\s*[,)]/.test(rotateSrc), "不得直接打印 token 变量");
});
