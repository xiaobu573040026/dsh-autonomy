#!/usr/bin/env node
/**
 * 一键发布脚本（dsh-autonomy）
 *
 *   node scripts/release.mjs --bump minor --notes "新增 XX"
 *   node scripts/release.mjs --version 0.1.1 --notes "修复 YY"
 *   node scripts/release.mjs --bump patch --notes "..." --dry-run
 *   node scripts/release.mjs --bump patch --notes "..." --no-push
 *
 * 固定顺序（不要改）：
 *   1. 校验    npm run verify（步数从 package.json 现算，不写死）
 *   2. bump    package.json 的 version
 *   3. 记账    CHANGELOG.md 在 [Unreleased] 之下插入本次版本小节
 *   4. 打包    releases/<name>-v<ver>.zip（排除 .git/.state/.test-tmp/releases 等）
 *   5. 提交    chore(release): v<ver>
 *   6. 打标    git tag -a v<ver>
 *   7. 推送    main + tag（HTTP/1.1 + 最多 5 次重试，见 A-077）
 *   8. 发布    GitHub Release + 上传 zip 资产（幂等；网络错误与 5xx 重试 5 次，失败记 deferred）
 *   9. 快照    release/<ver> 分支
 *
 * 凭据顺序（A-DSH17 / A-085）：GH_TOKEN → token.enc(DPAPI) → 明文 token.json → GCM。
 * token.enc 绑定当前 Windows 用户；明文仅过渡 fallback，全链验证后删除。
 * 本机 git 凭据来自 gh CLI keyring（credential.https://github.com.helper = !gh auth git-credential），
 * 但**不能只靠它**：它依赖交互环境与 keyring 会话，密文才是可复现的显式凭据。
 * 也因此「密文不见了」不能静默降级 —— 见 resolveToken() 里的告警。
 * token 绝不打印、不写进 .git/config。
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { pushRef, realError } from "./push-util.mjs";
import { readProtectedToken } from "./token-store.mjs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkgPath = path.join(ROOT, "package.json");
const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));

const argv = process.argv.slice(2);
const opt = (name, fallback = null) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? (argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : true) : fallback;
};
const flag = (name) => argv.includes(`--${name}`);

const dryRun = flag("dry-run");
const skipPush = flag("no-push");
const bump = opt("bump");
const explicit = opt("version");
const notes = String(opt("notes", "例行发布") || "例行发布");

function semverParts(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(v);
  if (!m) throw new Error(`package.json 里的 version 不合法：${v}`);
  return m.slice(1).map(Number);
}
function nextVersion() {
  if (explicit && explicit !== true) return String(explicit).replace(/^v/, "");
  const [major, minor, patch] = semverParts(pkg.version);
  if (!bump || bump === true) throw new Error("必须给 --bump patch|minor|major 或 --version x.y.z");
  if (bump === "major") return `${major + 1}.0.0`;
  if (bump === "minor") return `${major}.${minor + 1}.0`;
  if (bump === "patch") return `${major}.${minor}.${patch + 1}`;
  throw new Error(`未知的 --bump 值：${bump}`);
}

const version = nextVersion();
const tag = `v${version}`;
const zipName = `${pkg.name}-${tag}.zip`;
const zipPath = path.join(ROOT, "releases", zipName);
const today = new Date().toISOString().slice(0, 10);

const log = (...a) => console.log("•", ...a);

// junction 真宿主读的是 work/dsh-autonomy/package.json；发布副本 bump 后不同步会显示旧版本号。
function sourcePackagePath() {
  const publishedCopy = path.resolve(ROOT, "..", "..", "dsh-autonomy", "package.json");
  if (fs.existsSync(publishedCopy)) return publishedCopy;
  const sourceCopy = path.join(ROOT, "package.json");
  return fs.existsSync(sourceCopy) ? sourceCopy : "";
}

function syncSourcePackageVersion(v) {
  const sourcePkgPath = sourcePackagePath();
  if (!sourcePkgPath) return false;
  const sourcePkg = JSON.parse(fs.readFileSync(sourcePkgPath, "utf8"));
  if (sourcePkg.version === v) return false;
  sourcePkg.version = v;
  const localNl = String.fromCharCode(10);
  fs.writeFileSync(sourcePkgPath, JSON.stringify(sourcePkg, null, 2) + localNl, "utf8");
  log("源包版本 → " + v + "（junction 真宿主不显示旧号）");
  return true;
}

function run(cmd, args, opts = {}) {
  return execFileSync(cmd, args, {
    cwd: ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    ...opts,
  });
}

const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);


// ── 凭据（只用于 REST API，push 靠 URL 里注入） ────────────────────────────
function resolveToken() {
  if (process.env.GH_TOKEN) return process.env.GH_TOKEN;
  const dev = path.resolve(ROOT, "..", "..", "tools", ".secrets");
  // DPAPI 密文优先：绑定当前用户，复制到别处解不开。
  const enc = readProtectedToken(path.join(dev, "token.enc"));
  if (enc) return enc;
  // 密文不在就必须说出来。v0.3.59 发布时整个 .secrets 目录已不存在，凭据静默落到了
  // git credential fill（gh keyring）—— 版本照样发出去了，没人看见「冗余凭据没了」。
  // 静默降级比失败更危险：它会让人以为凭据链完好。
  if (!fs.existsSync(path.join(dev, "token.enc"))) {
    console.warn(`• 注意：没有 token.enc（${dev}）—— 回落到明文或 git 凭据助手；要恢复密文请跑 scripts/rotate-token.mjs`);
  }
  const plain = path.join(dev, "token.json");
  if (fs.existsSync(plain)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(plain, "utf8"));
      if (parsed && parsed.token) return String(parsed.token);
    } catch { /* fall through */ }
  }
  try {
    const out = execFileSync("git", ["credential", "fill"], {
      input: "protocol=https\nhost=github.com\n\n",
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" },
    });
    const line = out.split(/\r?\n/).find((l) => l.startsWith("password="));
    if (line) return line.slice("password=".length).trim();
  } catch { /* no GCM */ }
  return "";
}
const token = skipPush ? "" : resolveToken();

// ── 1. 校验 ────────────────────────────────────────────────────────────────
// 步数从 package.json 现算：写死过一次「13 步」，等 verify 长到 21 步时日志就开始说谎。
const verifySteps = String(JSON.parse(fs.readFileSync(pkgPath, "utf8")).scripts?.verify ?? "").split(" && ").filter(Boolean).length;
log(`跑 npm run verify（${verifySteps} 步）`);
// 上一次 verify 若被打断，.test-tmp 里可能留下半成品（Windows 句柄延迟释放），
// 下一轮 guard-vacuity 的「未变异基线」会先红，看起来像「测试未全绿」（第 50 轮实测踩到）。
// 只清 vacuity 的两个工作目录：release-atomicity 测试自己也在用 .test-tmp，不能整目录删。
for (const dir of ["vacuity", "vacuity-base"]) {
  try {
    fs.rmSync(path.join(ROOT, ".test-tmp", dir), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {}
}
try {
  // Windows 下没有 npm 可执行文件，只有 npm.cmd，且必须 shell:true（A-DSH 发布脚本通病）。
  const isWin = process.platform === "win32";
  const npmCmd = isWin ? "npm.cmd" : "npm";
  const out = execFileSync(npmCmd, ["run", "verify"], {
    cwd: ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    shell: isWin,
  });
  console.log(out.split(/\r?\n/).filter(Boolean).slice(-6).join("\n"));
} catch (e) {
  console.log(String(e.stdout || "").split(/\r?\n/).filter(Boolean).slice(-12).join("\n"));
  throw new Error("测试未全绿，已中止发布");
}
const entries = ["lib/index.js", "lib/client.js", "lib/panel.js", "lib/core/anchors.js", "bin/autonomy.mjs"].filter((p) =>
  fs.existsSync(path.join(ROOT, p)),
);
for (const entry of entries) run(process.execPath, ["--check", entry]);
log(`语法检查通过：${entries.length} 个入口`);

// ── 2. bump ────────────────────────────────────────────────────────────────
if (dryRun) {
  console.log(JSON.stringify({ stage: "dry-run", name: pkg.name, from: pkg.version, version, tag, zip: zipPath, notes }, null, 2));
  process.exit(0);
}
pkg.version = version;
fs.writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, "utf8");
log(`version → ${version}`);
// 第 43 轮：源包版本延后到 stage=released 才写；partial 发布不能让 junction 真宿主看见未上线版本号。

// ── 3. CHANGELOG ───────────────────────────────────────────────────────────
const changelogPath = path.join(ROOT, "CHANGELOG.md");
let changelog = fs.existsSync(changelogPath) ? fs.readFileSync(changelogPath, "utf8") : "# Changelog\n";
const section = `## [${version}] — ${today}\n\n- ${notes}\n`;
if (!changelog.includes(`## [${version}]`)) {
  if (changelog.includes("## [Unreleased]")) {
    const idx = changelog.indexOf("## [Unreleased]");
    const afterUnreleased = changelog.indexOf("\n## [", idx + 5);
    const at = afterUnreleased === -1 ? changelog.length : afterUnreleased + 1;
    changelog = `${changelog.slice(0, at)}${section}\n${changelog.slice(at)}`;
  } else {
    changelog = changelog.replace(/\n*$/, "\n\n") + section;
  }
  fs.writeFileSync(changelogPath, changelog, "utf8");
  log("CHANGELOG 已插入本次小节");
}

// ── 4. 打包 ────────────────────────────────────────────────────────────────
// 不用 PATH 里的 tar：本机 /usr/bin/tar 是 GNU tar，会把 `C:` 当成 rsh 远程主机
// （实测 `tar: Cannot connect to C: resolve failed`，退出 128 —— v0.3.60 发布就卡在这），
// 而 Windows 自带 bsdtar 在 MSYS 会话里又起不来。改成「先复制到暂存目录，再让
// PowerShell 的 Compress-Archive 压」：两条命令都是确定性的，排除规则能精确表达，
// 并且用 Get-ChildItem -Force 保住 .gitignore/.npmrc 这类隐藏文件。
fs.mkdirSync(path.dirname(zipPath), { recursive: true });
if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath);
// 暂存目录必须放在包外面：Node 的 cpSync 只要发现目标在源目录内部就抛
// ERR_FS_CP_EINVAL（「不能把目录复制到它自己的子目录」），放 .test-tmp 正好踩这条。
const staging = path.resolve(ROOT, "..", `.zip-stage-${version}`);
fs.rmSync(staging, { recursive: true, force: true });
const EXCLUDE_NAMES = new Set([".git", "node_modules", "vendor", ".state", ".test-tmp", "releases", "CON"]);
fs.cpSync(ROOT, staging, {
  recursive: true,
  filter: (src) => {
    const base = path.basename(src);
    if (EXCLUDE_NAMES.has(base)) return false;
    if (base.endsWith(".zip") || base.endsWith(".log") || base.endsWith(".bak")) return false;
    return true;
  },
});
run("powershell.exe", [
  "-NoProfile",
  "-NonInteractive",
  "-Command",
  [
    "$ErrorActionPreference='Stop'",
    `$items = Get-ChildItem -LiteralPath '${staging}' -Force | ForEach-Object { $_.FullName }`,
    `Compress-Archive -LiteralPath $items -DestinationPath '${zipPath}' -Force`,
  ].join("; "),
]);
fs.rmSync(staging, { recursive: true, force: true });
const zipBytes = fs.statSync(zipPath).size;
log(`打包 ${zipName}（${(zipBytes / 1024).toFixed(1)} KB）`);

// ── 5/6. 提交与打标 ────────────────────────────────────────────────────────
const ident = (() => {
  const read = (key, fallback) => {
    try {
      const v = run("git", ["config", "--get", key]).trim();
      return v || fallback;
    } catch {
      return fallback;
    }
  };
  return {
    name: process.env.GIT_AUTHOR_NAME || read("user.name", "xiaobu573040026"),
    email: process.env.GIT_AUTHOR_EMAIL || read("user.email", "xiaobu573040026@users.noreply.github.com"),
  };
})();
const identityArgs = ["-c", `user.name=${ident.name}`, "-c", `user.email=${ident.email}`];

run("git", ["add", "-A"]);
if (run("git", ["status", "--porcelain"]).trim()) {
  run("git", [...identityArgs, "commit", "-m", `chore(release): ${tag}`]);
  log(`已提交 ${tag}（author: ${ident.name}）`);
} else {
  log("工作区干净，跳过提交");
}

const tagExists = (() => {
  try {
    return run("git", ["rev-parse", "-q", "--verify", `refs/tags/${tag}`]).trim().length > 0;
  } catch {
    return false;
  }
})();
if (tagExists) {
  log(`tag ${tag} 已存在，跳过打标`);
} else {
  run("git", [...identityArgs, "tag", "-a", tag, "-m", `${pkg.name} ${tag}`]);
  log(`已打标 ${tag}`);
}

// ── 7. 推送（token 注入 URL + HTTP/1.1 + 重试） ───────────────────────────
if (!skipPush) {
  const origin = run("git", ["remote", "get-url", "origin"]).trim();
  const repoUrl = (pkg.repository && (pkg.repository.url || pkg.repository)) || origin;
  const m = /github\.com[/:]([^/]+)\/([^/.]+)/.exec(repoUrl);
  if (!m || !token) throw new Error("缺 token 或仓库地址，无法推送");
  const [, owner, repo] = m;
  const authUrl = `https://${encodeURIComponent(owner)}:${token}@github.com/${owner}/${repo}.git`;
  const pushed = pushRef(authUrl, ["HEAD:main", tag], { cwd: ROOT });
  if (!pushed.ok) throw new Error(`push 连续 5 次失败（${pushed.reason}），看 A-077（网络抖动，稍后重跑）`);
  log("已推送 main + tag");
}

// 没做成的步骤要计数，别让 stage:"released" 把缺项盖住
const deferred = [];

/**
 * 带重试的 GitHub 调用。
 *
 * 存在理由（2026-11-30 实测）：A-077 的老形态是 `git push` 抖，今天换了个形态 ——
 * `uploads.github.com` 连接超时 10s，脚本在**建好 Release 之后**崩掉：tag 已推、
 * Release 已建、资产没传、快照分支没推，而且连 stage JSON 都没打印（崩在 await 上，
 * 连 `deferred` 都来不及说）。已完成的步骤都是幂等的，重跑就能补齐 —— 但前提是
 * 脚本得先活到能打印结果。
 *
 * 判据：网络错误与 5xx 都重试（那是抖动），4xx 立刻返回（那是参数/权限错，重试没意义）。
 */
async function ghFetch(url, opts = {}, label = "GitHub API") {
  let lastError = null;
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    try {
      const res = await fetch(url, opts);
      if (res.status >= 500 && attempt < 5) {
        lastError = new Error(`${label}：${res.status} ${res.statusText}`);
        await new Promise((resolve) => setTimeout(resolve, attempt * 2000));
        continue;
      }
      return res;
    } catch (error) {
      lastError = error;
      if (attempt < 5) await new Promise((resolve) => setTimeout(resolve, attempt * 2000));
    }
  }
  throw new Error(
    `${label} 连续 5 次失败：${String(lastError?.message ?? lastError)}（网络抖动，稍后重跑；已完成的步骤是幂等的）`,
  );
}

// ── 8. GitHub Release + 资产（幂等） ──────────────────────────────────────
const repoUrl = (pkg.repository && (pkg.repository.url || pkg.repository)) || "";
const rm = /github\.com[/:]([^/]+)\/([^/.]+)/.exec(repoUrl);
let releaseUrl = null;
let assetUrl = null;
if (rm && token) {
  try {
  const [, owner, repo] = rm;
  const H = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "User-Agent": "dsh-autonomy-release",
    "Content-Type": "application/json; charset=utf-8",
  };
  let rel = null;
  // Release 的 name 有 256 字符上限（GitHub 422 name is too long）。notes 允许多行完整说明，
  // 但 title 只能取第一行 —— v0.3.60 就是把整段 notes 拼进 name 被服务器拒掉的。
  const releaseName = `${tag} — ${String(notes).split("\n")[0].trim().slice(0, 200)}`;
  if (releaseName.length > 256) throw new Error(`Release 标题过长（${releaseName.length} > 256 字符），先在本地拦下`);
  const got = await ghFetch(`https://api.github.com/repos/${owner}/${repo}/releases/tags/${tag}`, { headers: H, signal: AbortSignal.timeout(20000) });
  if (got.ok) rel = await got.json();
  if (!rel) {
    const create = await ghFetch(`https://api.github.com/repos/${owner}/${repo}/releases`, {
      method: "POST",
      headers: H,
      body: JSON.stringify({
        tag_name: tag,
        target_commitish: "main",
        name: releaseName,
        body: `- ${notes}\n\n完整变更见 [CHANGELOG.md](https://github.com/${owner}/${repo}/blob/main/CHANGELOG.md)。`,
        draft: false,
        prerelease: false,
      }),
      signal: AbortSignal.timeout(20000),
    });
    if (!create.ok) throw new Error(`创建 Release 失败：${create.status} ${await create.text()}"`);
    rel = await create.json();
  }
  releaseUrl = rel.html_url;
  log(`Release：${releaseUrl}`);

  const assets = await ghFetch(`https://api.github.com/repos/${owner}/${repo}/releases/${rel.id}/assets`, { headers: H, signal: AbortSignal.timeout(20000) });
  if (assets.ok) {
    for (const a of await assets.json()) {
      if (a.name === zipName) {
        // 删旧资产失败不该让整步崩（下一次上传会 422 自己报出来），但也不能一声不吭：
        // 2026-11-30 审查「失败被读成成功」时发现这里连 4xx 的返回值都没看过。
        const del = await ghFetch(`https://api.github.com/repos/${owner}/${repo}/releases/assets/${a.id}`, { method: "DELETE", headers: H, signal: AbortSignal.timeout(20000) });
        if (!del.ok && del.status !== 204) log(`警告：删旧资产 ${a.name} 返回 HTTP ${del.status}（继续，上传那一步会自己报错）`);
      }
    }
  } else {
    log(`警告：取资产列表返回 HTTP ${assets.status}，跳过「删同名旧资产」（若真的重名，上传会 422 报出来）`);
  }
  const upload = await ghFetch(`https://uploads.github.com/repos/${owner}/${repo}/releases/${rel.id}/assets?name=${encodeURIComponent(zipName)}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "dsh-autonomy-release", "Content-Type": "application/zip", "Content-Length": String(zipBytes) },
    body: fs.readFileSync(zipPath),
    signal: AbortSignal.timeout(120000),
  });
  if (!upload.ok) throw new Error(`上传资产失败：${upload.status} ${await upload.text()}`);
  assetUrl = (await upload.json()).browser_download_url;
  log(`资产已上传：${assetUrl}`);
  } catch (error) {
    // 第 8 步任何一环失败（建 Release / 删旧资产 / 传资产）都算「未完成」，
    // 交给 deferred 去说，而不是让整个脚本带着「看起来成功了」的假象退出去。
    const reason = String(error?.message ?? error);
    log(`GitHub Release 未完成：${reason}`);
    deferred.push({ step: "GitHub Release", reason });
  }
} else {
  log("跳过 GitHub Release（缺 token 或仓库地址）");
  deferred.push({ step: "GitHub Release", reason: skipPush ? "本次带 --no-push" : "缺 token 或仓库地址" });
}

// ── 9. 快照分支 ───────────────────────────────────────────────────────────
try {
  run("git", ["branch", "-f", `release/${version}`, tag]);
  if (!skipPush) {
    const origin = run("git", ["remote", "get-url", "origin"]).trim();
    const authUrl = origin.replace("https://", `https://${encodeURIComponent("xiaobu573040026")}:${token}@`);
    const pushed = pushRef(authUrl, [`release/${version}`], { cwd: ROOT });
    if (!pushed.ok) throw new Error(`快照分支推送失败：${pushed.reason}`);
  }
  log(`快照分支 release/${version} 已推送`);
} catch (e) {
  const reason = realError(e);
  console.log(`  快照分支推送失败：${reason}`);
  deferred.push({ step: `快照分支 release/${version}`, reason });
}

// ── 10. 远端自证（只问 git，不问 GitHub API）────────────────────────────
// 2026-11-30：v0.3.30 那次报 stage=released、复核脚本 16/16 全绿，可远端既没有 tag 也没有
// Release——复核脚本查的是 /releases/tags/<tag>，而 GitHub 的 Release 对象自带 tag_name 字段，
// 即使对应的 git ref 不存在也能返回 200。所以最后一步只用 git 协议问一句：
// main、tag、快照分支这三个 ref 到底在不在远端。缺一个就进 deferred，不许再假装成功。
if (!skipPush) {
  const wantRefs = ["refs/heads/main", `refs/tags/${tag}`, `refs/heads/release/${version}`];
  try {
    const origin = run("git", ["remote", "get-url", "origin"]).trim();
    const authUrl = origin.replace("https://", `https://${encodeURIComponent("xiaobu573040026")}:${token}@`);
    const out = run("git", ["ls-remote", authUrl, ...wantRefs]);
    const seen = new Set(
      out
        .split(/\r?\n/)
        .map((line) => line.split("\t")[1])
        .filter(Boolean),
    );
    const missing = wantRefs.filter((ref) => !seen.has(ref));
    if (missing.length > 0) {
      deferred.push({ step: "远端自证", reason: `远端查不到 ${missing.join("、")}` });
    } else {
      log(`远端自证：main / ${tag} / release/${version} 三个 ref 都在`);
    }
  } catch (e) {
    deferred.push({ step: "远端自证", reason: realError(e) });
  }
} else {
  deferred.push({ step: "远端自证", reason: "本次带 --no-push" });
}

// 少一步就是少一步：把「没做成的事」写进结果里。2026-11-30 实测 —— v0.3.20 的快照分支
// 推送失败只打了一行警告（被我 tail 截掉），直到远端复核 404 才发现：脚本说 released，
// 实际少一个产物。stage 与复核脚本用的是同一个词，就别让它撒谎。
const stage = deferred.length === 0 ? "released" : "released-partial";
// 第 43 轮：只有真的发布成功才把版本号暴露给 junction 真宿主。
// released-partial 时 tag / Release / 资产缺任何一项；提前写源包会让人以为能下载（A-151）。
// 重跑同一版本补齐后 stage 变 released，这里会自然补写 —— 脚本幂等。
if (stage === "released") syncSourcePackageVersion(version);
console.log(
  JSON.stringify(
    { stage, name: pkg.name, version, tag, zip: zipPath, releaseUrl, assetUrl, ...(deferred.length ? { deferred } : {}) },
    null,
    2,
  ),
);
if (deferred.length > 0) {
  console.log("");
  for (const d of deferred) console.log(`  ⚠ 未完成：${d.step} —— ${d.reason}`);
  console.log("  → 修好后重跑同一版本即可（脚本幂等）；网络抖动见 A-077。");
  process.exitCode = 2;
}
