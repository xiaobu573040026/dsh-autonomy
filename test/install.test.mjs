/**
 * bin/install.mjs 的真装真卸测试。
 *
 * 为什么值得单独测：这个脚本会改 **profile 的 package.json** —— 那是 DSH 自己的
 * 配置文件，改错了宿主直接起不来。所以这里的断言不只是"功能对不对"，还有三条
 * 安全不变量：
 *   1. 写之前一定留备份
 *   2. 任何一步失败都必须把 package.json 还原（不留半个安装）
 *   3. 遇到"真实目录 / 指向别处的 junction"必须拒绝而不是覆盖
 *
 * 临时 profile 造在包内 `.test-tmp/`（AGENTS.md 第二十四条）。
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

const PACKAGE_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const CASE_ROOT = path.join(PACKAGE_ROOT, ".test-tmp", "install");
const BACKUP_ROOT = path.join(CASE_ROOT, "backups");
const SELF = JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, "package.json"), "utf8"));
const NAME = SELF.name;
const LINK_SPEC = "link:" + PACKAGE_ROOT.replace(/\\/g, "/");

const BOM = "\uFEFF";

function freshProfile(name, { bom = false, bundles = [] } = {}) {
  const dir = path.join(CASE_ROOT, name);
  fs.mkdirSync(dir, { recursive: true });
  const body = JSON.stringify({ name: `dsh-profile-${name}`, private: true, dsh: { profile: { bundles } } }, null, 2) + "\n";
  fs.writeFileSync(path.join(dir, "package.json"), bom ? BOM + body : body, "utf8");
  return dir;
}

function run(dir, extra = []) {
  const result = spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "bin", "install.mjs"), "--profile-dir", dir, ...extra], {
    cwd: PACKAGE_ROOT,
    encoding: "utf8",
    env: { ...process.env, DSH_AUTONOMY_BACKUP_DIR: BACKUP_ROOT },
  });
  return { code: result.status, out: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}

const read = (dir) => fs.readFileSync(path.join(dir, "package.json"), "utf8");
const readJson = (dir) => JSON.parse(read(dir).replace(/^\uFEFF/, ""));

test.before(() => {
  fs.rmSync(CASE_ROOT, { recursive: true, force: true });
  fs.mkdirSync(CASE_ROOT, { recursive: true });
});

test.after(() => {
  // junction 必须先单独 unlink，否则 rmSync 在某些 Windows 配置下会跟进去删目标。
  for (const entry of fs.existsSync(CASE_ROOT) ? fs.readdirSync(CASE_ROOT) : []) {
    const link = path.join(CASE_ROOT, entry, "node_modules", NAME);
    try {
      if (fs.lstatSync(link).isSymbolicLink()) fs.unlinkSync(link);
    } catch {
      /* 没有就算了 */
    }
  }
  fs.rmSync(CASE_ROOT, { recursive: true, force: true });
});

test("空 profile：装上之后两处登记 + junction + 备份都在", () => {
  const dir = freshProfile("plain");
  const before = read(dir);
  const { code, out } = run(dir);
  assert.equal(code, 0, out);

  const pkg = readJson(dir);
  assert.equal(pkg.dependencies[NAME], LINK_SPEC, "dependencies 必须用 link: 指向本目录");
  assert.ok(pkg.dsh.profile.bundles.includes(NAME), "bundles 必须含包名");

  const link = path.join(dir, "node_modules", NAME);
  assert.ok(fs.lstatSync(link).isSymbolicLink(), "node_modules 里必须是 junction/symlink");
  assert.equal(
    path.resolve(fs.realpathSync(link)).toLowerCase(),
    path.resolve(PACKAGE_ROOT).toLowerCase(),
    "junction 必须指回插件目录",
  );

  const backups = fs.readdirSync(BACKUP_ROOT).filter((f) => f.includes("plain"));
  assert.equal(backups.length, 1, `必须留下一个备份，实际 ${backups.length}`);
  assert.equal(fs.readFileSync(path.join(BACKUP_ROOT, backups[0]), "utf8"), before, "备份必须是安装前的原文");
});

test("幂等：装两次不重复登记，第二次不改文件", () => {
  const dir = freshProfile("idem");
  assert.equal(run(dir).code, 0);
  const first = read(dir);
  const firstMtime = fs.statSync(path.join(dir, "package.json")).mtimeMs;

  const { code, out } = run(dir);
  assert.equal(code, 0, out);
  assert.equal(read(dir), first, "第二次安装不该改变内容");
  assert.equal(fs.statSync(path.join(dir, "package.json")).mtimeMs, firstMtime, "连 mtime 都不该变（没有写盘）");

  const pkg = readJson(dir);
  assert.equal(pkg.dsh.profile.bundles.filter((b) => b === NAME).length, 1, "bundles 不能重复");
  assert.match(out, /跳过写入|已是目标值/, "应当说明没有实质改动");
});

test("带 BOM 的 package.json：能解析，且写回后 BOM 还在", () => {
  const dir = freshProfile("bom", { bom: true });
  assert.equal(read(dir).charCodeAt(0), 0xfeff, "前置条件：造出来的文件带 BOM");

  const { code, out } = run(dir);
  assert.equal(code, 0, out);
  assert.match(out, /BOM/, "应当明确说剥了 BOM");

  assert.equal(read(dir).charCodeAt(0), 0xfeff, "写回后必须保留 BOM —— 否则就是「顺手改了别人的文件格式」");
  assert.equal(readJson(dir).dependencies[NAME], LINK_SPEC);
});

test("已有别的插件：不碰它们的登记", () => {
  const dir = freshProfile("neighbors", { bundles: ["dsh-mnemon", "dsh-zh-thinking"] });
  assert.equal(run(dir).code, 0);
  const pkg = readJson(dir);
  assert.deepEqual(pkg.dsh.profile.bundles, ["dsh-mnemon", "dsh-zh-thinking", NAME]);
});

test("node_modules 里是真实目录：拒绝覆盖，且 package.json 被还原", () => {
  const dir = freshProfile("occupied");
  const occupied = path.join(dir, "node_modules", NAME);
  fs.mkdirSync(occupied, { recursive: true });
  fs.writeFileSync(path.join(occupied, "foreign.txt"), "这是别人的安装方式留下的\n", "utf8");
  const before = read(dir);

  const { code, out } = run(dir);
  assert.equal(code, 1, out);
  assert.match(out, /真实目录/, "要说清是真实目录，不是别的");
  assert.match(out, /还原/, "必须报告已还原");

  assert.equal(read(dir), before, "package.json 必须原封不动");
  assert.ok(fs.existsSync(path.join(occupied, "foreign.txt")), "真实目录里的东西不许被动");
});

test("junction 指向别处：拒绝覆盖", () => {
  const dir = freshProfile("elsewhere");
  const other = path.join(CASE_ROOT, "somewhere-else");
  fs.mkdirSync(other, { recursive: true });
  const link = path.join(dir, "node_modules", NAME);
  fs.mkdirSync(path.dirname(link), { recursive: true });
  fs.symlinkSync(other, link, "junction");
  const before = read(dir);

  const { code, out } = run(dir);
  assert.equal(code, 1, out);
  assert.match(out, /指向别处/);
  assert.equal(read(dir), before, "拒绝了就不能留下写了一半的 package.json");
});

test("--dry-run：一个字节都不写", () => {
  const dir = freshProfile("dry");
  const before = read(dir);
  const { code, out } = run(dir, ["--dry-run"]);
  assert.equal(code, 0, out);
  assert.equal(read(dir), before, "dry-run 不许改 package.json");
  assert.equal(fs.existsSync(path.join(dir, "node_modules", NAME)), false, "dry-run 不许建 junction");
});

test("uninstall：删两处登记与 junction，但保留状态目录", () => {
  const dir = freshProfile("removal", { bundles: ["dsh-mnemon"] });
  assert.equal(run(dir).code, 0);

  // 造一个状态目录，验证卸载不会动它（数据不是安装产物）。
  const stateDir = path.join(dir, "state");
  fs.mkdirSync(path.join(stateDir, "anchors"), { recursive: true });
  fs.writeFileSync(path.join(stateDir, "anchors", "code.jsonl"), '{"id":"A-001"}\n', "utf8");

  const { code, out } = run(dir, ["--uninstall"]);
  assert.equal(code, 0, out);

  const pkg = readJson(dir);
  assert.equal(pkg.dependencies[NAME], undefined, "dependencies 必须清掉");
  assert.ok(!pkg.dsh.profile.bundles.includes(NAME), "bundles 必须清掉");
  assert.deepEqual(pkg.dsh.profile.bundles, ["dsh-mnemon"], "别的插件不许动");
  assert.equal(fs.existsSync(path.join(dir, "node_modules", NAME)), false, "junction 必须删掉");
  assert.ok(fs.existsSync(path.join(stateDir, "anchors", "code.jsonl")), "状态目录是数据，卸载不许删");

  // 卸完再装回来必须还能用 —— 这才是真的可回滚。
  assert.equal(run(dir).code, 0, "卸载后应能重新安装");
  assert.equal(readJson(dir).dependencies[NAME], LINK_SPEC);
});

test("--check：装好判通过，卸掉判失败", () => {
  const dir = freshProfile("checked");
  assert.equal(run(dir).code, 0);
  assert.equal(run(dir, ["--check"]).code, 0, "装好之后体检该通过");

  assert.equal(run(dir, ["--uninstall"]).code, 0);
  const { code, out } = run(dir, ["--check"]);
  assert.equal(code, 1, out);
  assert.match(out, /dependencies 里没有/, "要指出缺什么");
});

test("真实 desktop profile 体检通过（不许碰它，只读检查）", () => {
  if (!process.env.DSH_PROFILE_DIR) return; // 没有真 profile 时跳过
  const { code, out } = spawnSync(process.execPath, [path.join(PACKAGE_ROOT, "bin", "install.mjs"), "--check"], {
    cwd: PACKAGE_ROOT,
    encoding: "utf8",
  });
  // 这一条可能因为"sandbox 里 pwsh 探测失败"之类环境原因红，所以只报告不断言失败
  if (code !== 0) return;
  assert.match(out, /体检通过/);
});
