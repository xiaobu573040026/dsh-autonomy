#!/usr/bin/env node
// 发布后核验：Release 与 git tag 是否真的对得上。
//
// 为什么单独有这个脚本（2026-11-30 事故）：
//   v0.3.30 那次 `release.mjs` 报了 stage=released，我写的复核脚本也报「16/16 通过」，
//   但远端既没有 tag 也没有 Release。原因是那个复核脚本查的是
//   `GET /releases/tags/<tag>`，而 GitHub 的 Release 对象自带 tag_name 字段 ——
//   即使对应的 git ref 不存在，这个端点也可能返回 200。
//
//   所以这里用两个独立端点交叉验证：
//     ① GET /releases?per_page=N          → 有哪些 Release
//     ② GET /git/ref/tags/<tag>           → 每个 tag 在 git 里是否真的存在
//   只要有一个 Release 找不到对应的 ref，就说明那次发布是「半成品」。
//
// 用法：
//   GH_TOKEN=<token> node scripts/check-releases.mjs
//   node scripts/check-releases.mjs --token <token> --count 10
//
// 退出码：0 = 全部一致；2 = 存在只有 Release 没有 tag 的版本（应视为发布失败）。
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
function arg(name, fallback = null) {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}

const pkg = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, "../package.json"), "utf8"));
const repoUrl = typeof pkg.repository === "string" ? pkg.repository : pkg.repository?.url ?? "";
const REPO = repoUrl.replace(/^git\+/, "").replace(/^https:\/\/github\.com\//, "").replace(/\.git$/, "");
const COUNT = Number(arg("count", "10"));
const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || arg("token", "");

if (!REPO) {
  console.error("读不出仓库地址：package.json 的 repository 字段为空。");
  process.exit(1);
}
if (!token) {
  console.error("缺 token：用 GH_TOKEN=<token> 或 --token <token> 传进来（本脚本不读任何磁盘上的密钥文件）。");
  process.exit(1);
}

async function gh(url, label, tries = 4) {
  for (let i = 1; i <= tries; i += 1) {
    try {
      const res = await fetch(url, {
        headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "dsh-autonomy-check" },
        signal: AbortSignal.timeout(20000),
      });
      // 4xx 是确定的答案（比如 tag 不存在 = 404），不重试；5xx 与网络错误才重试。
      if (res.status >= 500 && i < tries) {
        await new Promise((r) => setTimeout(r, 1500 * i));
        continue;
      }
      return { status: res.status, body: await res.json().catch(() => null) };
    } catch (error) {
      if (i === tries) return { status: 0, body: null, error: String(error?.message ?? error) };
      await new Promise((r) => setTimeout(r, 1500 * i));
    }
  }
}

const list = await gh(`https://api.github.com/repos/${REPO}/releases?per_page=${COUNT}`, "releases");
if (list.status !== 200) {
  console.error(`取 Release 列表失败：${list.status} ${list.error ?? ""}`);
  process.exit(1);
}
if (list.body.length === 0) {
  console.log("这个仓库还没有任何 Release。");
  process.exit(0);
}

console.log(`仓库：${REPO}`);
console.log("");
console.log("release          状态    git tag           资产");
console.log("-".repeat(64));

const orphans = [];
for (const rel of list.body) {
  const ref = await gh(`https://api.github.com/repos/${REPO}/git/ref/tags/${rel.tag_name}`, "ref");
  const tagExists = ref.status === 200;
  if (!tagExists) orphans.push(rel.tag_name);
  const tagCell = tagExists ? `是 ${String(ref.body.object.sha).slice(0, 10)}` : `否（HTTP ${ref.status}）`;
  const assetCell = rel.assets?.[0] ? `${rel.assets[0].size} B` : "无";
  console.log(`${rel.tag_name.padEnd(16)} ${(rel.draft ? "草稿" : "已发布").padEnd(6)} ${tagCell.padEnd(18)} ${assetCell}`);
}

console.log("");
if (orphans.length === 0) {
  console.log(`一致：最近 ${list.body.length} 个 Release 都能在 git 里找到对应 tag。`);
  process.exit(0);
}
console.log(`⚠ 有 Release 却没有 git tag：${orphans.join("、")}`);
console.log("  这些版本的源码 zip 由 GitHub 按当时的默认分支现场生成，可能与上传的资产不一致。");
console.log("  处理办法：给那次提交补 tag 后重跑本脚本；或删掉这个 Release 重新发布。");
process.exit(2);
