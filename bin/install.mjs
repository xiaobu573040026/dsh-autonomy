#!/usr/bin/env node
/**
 * dsh-autonomy · 安装 / 卸载 / 体检
 *
 * 为什么要有这个文件：这个插件的安装过程（改 profile 的 package.json 两处 +
 * 在 node_modules 里建一个 junction）原本只存在于我的终端历史里。手工步骤
 * 不可复现、不可回滚、换台机器就重来一遍 —— 违反「产物必须可复现」。
 *
 * 用法：
 *   node bin/install.mjs                    # 装到 $DSH_PROFILE（默认 desktop）
 *   node bin/install.mjs --profile other
 *   node bin/install.mjs --profile-dir D:/x/profiles/y
 *   node bin/install.mjs --dry-run          # 只说要做什么，不动磁盘
 *   node bin/install.mjs --uninstall        # 卸载（保留状态目录）
 *   node bin/install.mjs --check            # 只体检，不改
 *   node bin/install.mjs --json             # 机器可读
 *
 * 安全约定：
 * - 写 profile 之前一定先备份 package.json，备份落在**项目内**
 *   `work/tmp/profile-backups/`（AGENTS.md 第二十四条：产物不许落项目外）。
 * - 任何一步失败都把 package.json 还原成备份内容，不留半个安装。
 * - 幂等：已装再装不重复写；node_modules 里若是**真目录**（不是 junction）
 *   则拒绝覆盖并说明原因 —— 那可能是别的安装方式留下的，覆盖会毁掉别人的东西。
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const PACKAGE_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SELF = JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, "package.json"), "utf8"));
const NAME = SELF.name;
// 项目根 = 插件目录的上两级（work/dsh-autonomy → work → Note11Tpro）。
// 初版写成 path.join(PACKAGE_ROOT, "work", "tmp", ...)，于是备份落进
// work/dsh-autonomy/work/tmp/ —— 路径能写成功，所以没有任何报错，只有事后看输出才发现。
const PROJECT_ROOT = path.resolve(PACKAGE_ROOT, "..", "..");
const BACKUP_ROOT = process.env.DSH_AUTONOMY_BACKUP_DIR
  ? path.resolve(process.env.DSH_AUTONOMY_BACKUP_DIR)
  : path.join(PROJECT_ROOT, "work", "tmp", "profile-backups");

/* ------------------------------------------------------------------ argv */
function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith("--")) {
      out._.push(token);
      continue;
    }
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      out[key] = next;
      i++;
    } else {
      out[key] = true;
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
if (args.h || args.help) {
  console.log(`用法：
  node bin/install.mjs [--profile <name> | --profile-dir <path>] [--dry-run]
  node bin/install.mjs --uninstall [--profile ...]
  node bin/install.mjs --check [--profile ...]

说明：
  安装 = profile 的 package.json 里两处登记（dependencies 用 link: + dsh.profile.bundles）
        + node_modules/<包名> 建 junction 指向本目录。
  卸载 = 反过来，并删掉 junction。状态目录（anchors/kb/*.jsonl）**不删**。`);
  process.exit(0);
}

const DRY = Boolean(args["dry-run"]);
const MODE = args.uninstall ? "uninstall" : args.check ? "check" : "install";

/* --------------------------------------------------------------- profile */
function resolveProfileDir() {
  if (typeof args["profile-dir"] === "string") return path.resolve(args["profile-dir"]);
  const name = typeof args.profile === "string" ? args.profile : process.env.DSH_PROFILE ?? "desktop";
  const home = process.env.DSH_HOME ?? path.join(os.homedir(), ".dsh");
  return path.join(home, "profiles", name);
}

const PROFILE_DIR = resolveProfileDir();
const PROFILE_PKG = path.join(PROFILE_DIR, "package.json");
const MODULES_DIR = path.join(PROFILE_DIR, "node_modules");
const LINK_PATH = path.join(MODULES_DIR, NAME);
const LINK_SPEC = "link:" + PACKAGE_ROOT.replace(/\\/g, "/");

const report = {
  name: NAME,
  mode: MODE,
  dryRun: DRY,
  packageRoot: PACKAGE_ROOT,
  profileDir: PROFILE_DIR,
  linkSpec: LINK_SPEC,
  steps: [],
  ok: false,
  problems: [],
};

function step(text, detail) {
  report.steps.push(detail === undefined ? text : `${text} —— ${detail}`);
  if (!args.json) console.log(`  · ${text}${detail === undefined ? "" : ` —— ${detail}`}`);
}

function problem(text) {
  report.problems.push(text);
  if (!args.json) console.log(`  ✗ ${text}`);
}

function finish(code) {
  report.ok = report.problems.length === 0;
  if (args.json) console.log(JSON.stringify(report, null, 2));
  else {
    console.log("");
    if (report.ok) console.log(`结论：${MODE === "uninstall" ? "已卸载" : MODE === "check" ? "体检通过" : "已安装（重启 DSH 才会加载）"}`);
    else console.log(`结论：${report.problems.length} 个问题需要处理`);
  }
  process.exit(code ?? (report.ok ? 0 : 1));
}

if (!args.json) {
  console.log(`dsh-autonomy · ${MODE}${DRY ? "（dry-run，不动磁盘）" : ""}`);
  console.log(`  插件目录 ${PACKAGE_ROOT}`);
  console.log(`  profile  ${PROFILE_DIR}`);
  console.log("");
}

if (!fs.existsSync(PROFILE_PKG)) {
  problem(`profile 里没有 package.json：${PROFILE_PKG}`);
  problem("先确认 DSH 装过并初始化过该 profile；本脚本只登记，不会凭空造一个 profile");
  finish(2);
}

// Windows 上的 package.json 有可能是记事本 / PowerShell 5.1 写的，带 UTF-8 BOM。
// 带 BOM 的 JSON 用 JSON.parse 会直接抛 `Unexpected token ''` —— 而用记事本改过
// 配置的人是常态，不是边缘情况。所以读时剥掉、写回时按原样还原。
const rawText = fs.readFileSync(PROFILE_PKG, "utf8");
const hadBOM = rawText.charCodeAt(0) === 0xfeff;
const originalRaw = rawText;
const originalText = hadBOM ? rawText.slice(1) : rawText;
if (hadBOM) step("package.json 带 UTF-8 BOM，已剥掉后解析（写回时还原）");
let pkg;
try {
  pkg = JSON.parse(originalText);
} catch (error) {
  problem(`package.json 不是合法 JSON：${error.message}`);
  finish(2);
}

pkg.dependencies = pkg.dependencies ?? {};
pkg.dsh = pkg.dsh ?? {};
pkg.dsh.profile = pkg.dsh.profile ?? {};
const bundles = Array.isArray(pkg.dsh.profile.bundles) ? pkg.dsh.profile.bundles : (pkg.dsh.profile.bundles = []);

/* ------------------------------------------------------------- link 状态 */
function linkState() {
  let stat;
  try {
    stat = fs.lstatSync(LINK_PATH);
  } catch {
    return { kind: "missing" };
  }
  if (stat.isSymbolicLink()) {
    let target = null;
    try {
      target = fs.realpathSync(LINK_PATH);
    } catch {
      return { kind: "broken-symlink" };
    }
    const same = path.resolve(target).toLowerCase() === path.resolve(PACKAGE_ROOT).toLowerCase();
    return { kind: same ? "junction-to-self" : "junction-elsewhere", target };
  }
  if (stat.isDirectory()) return { kind: "real-directory" };
  return { kind: "file" };
}

/* ------------------------------------------------------------------ 体检 */
if (MODE === "check") {
  if (pkg.dependencies[NAME] === LINK_SPEC) step(`dependencies 已登记 ${LINK_SPEC}`);
  else problem(`dependencies 里没有 ${NAME}: "${LINK_SPEC}"（当前值：${pkg.dependencies[NAME] ?? "无"}）`);

  if (bundles.includes(NAME)) step(`dsh.profile.bundles 含 ${NAME}`);
  else problem(`dsh.profile.bundles 里没有 ${NAME}`);

  const state = linkState();
  if (state.kind === "junction-to-self") step(`node_modules/${NAME} 是指向本目录的 junction`);
  else problem(`node_modules/${NAME} 状态异常：${state.kind}${state.target ? ` → ${state.target}` : ""}`);

  // 真解析一次：从 profile 出发 require.resolve，才是宿主会走的路径。
  try {
    const require = createRequire(PROFILE_PKG);
    const resolved = require.resolve(NAME);
    step("从 profile 解析模块成功", resolved);
    const mod = await import(new URL(`file:///${resolved.replace(/\\/g, "/")}`).href);
    if (!mod.name) problem("模块没有 export name —— 宿主不会注册它（本地相对 import 也能 apply，所以这条只能在这一层查出来）");
    else step(`export name = ${mod.name}`);
    if (typeof mod.apply !== "function") problem("模块没有 export apply");
    else step("export apply 是函数");
    if (!mod.loadConfig) problem("模块没有 export loadConfig");
    else step("export loadConfig 是函数");
  } catch (error) {
    problem(`从 profile 解析模块失败：${error.message}`);
  }

  // 注意：**不要** import verify-host.mjs —— 那个文件是脚本，import 会执行它并
  // 直接 process.exit。只检查它在不在。
  const verifyHostPath = path.join(PACKAGE_ROOT, "bin", "verify-host.mjs");
  if (fs.existsSync(verifyHostPath)) step("安装完成后可用 `npm run verify-host` 判定宿主是否已加载");
  else problem("缺 bin/verify-host.mjs，装完无法判断宿主是否真的加载了插件");

  finish();
}

/* ------------------------------------------------------------------ 卸载 */
if (MODE === "uninstall") {
  let mutated = false;
  if (pkg.dependencies[NAME] !== undefined) {
    if (!DRY) delete pkg.dependencies[NAME];
    step("从 dependencies 删除", NAME);
    mutated = true;
  } else {
    step("dependencies 里本来就没有它");
  }

  const at = bundles.indexOf(NAME);
  if (at >= 0) {
    if (!DRY) bundles.splice(at, 1);
    step("从 dsh.profile.bundles 删除", NAME);
    mutated = true;
  } else {
    step("bundles 里本来就没有它");
  }

  const state = linkState();
  if (state.kind === "junction-to-self" || state.kind === "junction-elsewhere" || state.kind === "broken-symlink") {
    if (!DRY) fs.unlinkSync(LINK_PATH);
    step("删除 junction", LINK_PATH);
    mutated = true;
  } else if (state.kind === "real-directory") {
    problem(`${LINK_PATH} 是真实目录不是 junction，不敢删 —— 上面可能装着别的东西，请人工确认`);
  } else {
    step("node_modules 里没有它");
  }

  if (mutated && !DRY) {
    backup();
    writePackage();
    step("package.json 已写回", PROFILE_PKG);
  }
  step("状态目录保留不动", "anchors/kb/*.jsonl 是数据，不是安装产物；要清就手动删");
  finish();
}

/* ------------------------------------------------------------------ 安装 */
function backup() {
  if (DRY) {
    step("（dry-run）本应备份 package.json 到", BACKUP_ROOT);
    return null;
  }
  fs.mkdirSync(BACKUP_ROOT, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const target = path.join(BACKUP_ROOT, `package.json.${path.basename(PROFILE_DIR)}.${stamp}.bak`);
  fs.writeFileSync(target, originalRaw, "utf8");
  step("备份 package.json", target);
  return target;
}

function writePackage() {
  const next = JSON.stringify(pkg, null, 2) + "\n";
  if (next === originalText) {
    step("package.json 内容无变化，跳过写入");
    return;
  }
  fs.writeFileSync(PROFILE_PKG, (hadBOM ? "\uFEFF" : "") + next, "utf8");
}

const backupPath = backup();

try {
  if (pkg.dependencies[NAME] === LINK_SPEC) step("dependencies 已是目标值");
  else {
    if (!DRY) pkg.dependencies[NAME] = LINK_SPEC;
    step("dependencies 登记", LINK_SPEC);
  }

  if (bundles.includes(NAME)) step("bundles 已含它");
  else {
    if (!DRY) bundles.push(NAME);
    step("bundles 追加", NAME);
  }

  const state = linkState();
  if (state.kind === "junction-to-self") {
    step("node_modules junction 已就位");
  } else if (state.kind === "missing") {
    if (!DRY) {
      fs.mkdirSync(MODULES_DIR, { recursive: true });
      fs.symlinkSync(PACKAGE_ROOT, LINK_PATH, "junction");
    }
    step("创建 junction", `${LINK_PATH} → ${PACKAGE_ROOT}`);
  } else if (state.kind === "real-directory") {
    throw new Error(
      `${LINK_PATH} 是一个真实目录，不是 junction —— 拒绝覆盖。` +
      `如果要改用本目录，请先手工移走它（可能是 npm install 或别的安装方式留下的）`,
    );
  } else if (state.kind === "junction-elsewhere") {
    throw new Error(`${LINK_PATH} 指向别处（${state.target}），不是本目录 —— 拒绝覆盖`);
  } else if (state.kind === "broken-symlink") {
    if (!DRY) {
      fs.unlinkSync(LINK_PATH);
      fs.symlinkSync(PACKAGE_ROOT, LINK_PATH, "junction");
    }
    step("修复断链 junction");
  } else {
    throw new Error(`${LINK_PATH} 是普通文件，拒绝覆盖`);
  }

  if (!DRY) writePackage();

  // 写完立刻验一遍：不做「写完就算成功」。
  if (!DRY) {
    // 校验也要剥 BOM：文件可能是带 BOM 写回的，直接 JSON.parse 会炸。
    // 这一处曾经漏掉：BOM profile 装完之后校验自炸 → 回滚 → 装不上。
    const verify = JSON.parse(fs.readFileSync(PROFILE_PKG, "utf8").replace(/^\uFEFF/, ""));
    if (verify.dependencies?.[NAME] !== LINK_SPEC) throw new Error("写回后 dependencies 校验失败");
    if (!verify.dsh?.profile?.bundles?.includes(NAME)) throw new Error("写回后 bundles 校验失败");
    step("写回后校验通过");

    const require = createRequire(PROFILE_PKG);
    const resolved = require.resolve(NAME);
    const mod = await import(new URL(`file:///${resolved.replace(/\\/g, "/")}`).href);
    if (!mod.name || typeof mod.apply !== "function") throw new Error("真解析出来的模块缺 name/apply");
    step("从 profile 解析并导出 name/apply", resolved);
  }
} catch (error) {
  problem(error.message);
  if (backupPath && !DRY) {
    fs.writeFileSync(PROFILE_PKG, originalRaw, "utf8");
    step("已把 package.json 还原成备份内容（不留半个安装）");
  }
  finish(1);
}

/* --------------------------------------------------------- 安装后：真宿主 */
const pkgStat = fs.statSync(PROFILE_PKG);
const installedAt = pkgStat.mtime;
if (!args.json) {
  console.log("");
  console.log(`安装时间 ${installedAt.toLocaleString("zh-CN", { hour12: false })}`);
  console.log("下一步：重启 DSH（进程启动早于安装时间，这一轮必然没加载）");
  console.log("重启后跑 `npm run verify-host`，看到「steps.count > 0」才算真的生效。");
}
finish(0);
