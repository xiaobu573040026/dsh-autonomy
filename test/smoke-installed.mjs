/**
 * 装到 profile 后的烟测：**用真 profile 的模块解析**加载插件，不是相对路径。
 *
 * 它回答三个问题：
 *  1. profile 能不能解析到 dsh-autonomy（junction + package.json exports 是否成立）
 *  2. 真模块解析出来的 lib/index.js 能不能 apply 且把 11 个工具都注册上
 *  3. bundle patch 文件在不在、能不能读到 insert 行（宿主靠它加载）
 *
 * 它**不**回答"宿主重启后是否真的加载了" —— 那需要重启 DSH 才能观察到。
 */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

import { makeCtx } from "./scenarios/harness.mjs";

const PROFILE_DIR = process.env.DSH_PROFILE_DIR ?? "C:\\Users\\SGY666\\.dsh\\profiles\\desktop";
const requireFromProfile = createRequire(path.join(PROFILE_DIR, "package.json"));

const failures = [];
function check(name, ok, detail) {
  console.log(`  [${ok ? "PASS" : "FAIL"}] ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures.push(name);
}

console.log("=== 安装烟测 · 真 profile 解析 ===");

let entry = null;
try {
  entry = requireFromProfile.resolve("dsh-autonomy");
} catch (error) {
  check("profile 能解析到 dsh-autonomy", false, String(error.message));
}
if (entry) {
  check("profile 能解析到 dsh-autonomy", true, entry);

  const mod = await import(pathToFileURL(entry).href);
  check("导出 name", mod.name === "dsh-autonomy", String(mod.name));
  check("导出 apply 函数", typeof mod.apply === "function");
  check("导出 loadConfig（面板/测试可复用）", typeof mod.loadConfig === "function");

  const ctx = makeCtx();
  const stateDir = fs.mkdtempSync(path.join(process.env.TEMP ?? ".", "autonomy-smoke-"));
  const returned = mod.apply(ctx, { stateDir });
  if (returned && typeof returned.then === "function") await returned;

  const mine = ctx._tools.map((tool) => tool.name).filter((name) => name.startsWith("autonomy_"));
  check("注册了 11 个 autonomy_* 工具", mine.length === 11, mine.join(","));
  check("11 个工具名字齐全", ["state", "anchor", "recall", "resolve", "kb", "goal", "context", "scan", "triage", "audit", "report"].every((k) => mine.includes(`autonomy_${k}`)), mine.join(","));
  check("注册了系统提示 section", ctx._sections.some((s) => s.name === "dsh-autonomy:rules"), ctx._sections.map((s) => s.name).join(","));
  check("挂了 pre-execute 闸门", (ctx._handlers.get("tools/pre-execute") ?? []).length >= 1);
  check("挂了 tools/result 捕获", (ctx._handlers.get("tools/result") ?? []).length >= 1);
  check("挂了 agent/pre-step 注入", (ctx._handlers.get("agent/pre-step") ?? []).length >= 1);

  // ---- 真宿主会拒收形状不完整的定义（F10）。本地假 ctx 的 register 是恒等收集，
  // 从不校验 —— 所以"替身太宽容"这件事必须在替身外面补上，否则 217 条断言全绿
  // 也可能一个工具都没注册进宿主。这里做的是宿主会做的那几项检查。
  const mineDefs = ctx._tools.filter((tool) => String(tool.name).startsWith("autonomy_"));
  const shapeless = mineDefs.filter((tool) => !tool.output || !tool.output.schema || typeof tool.output.render !== "function");
  check("每个定义都带 output.schema + output.render（缺了宿主直接拒收）", shapeless.length === 0, shapeless.map((t) => t.name).join(",") || "全部合规");
  const badParam = mineDefs.filter((tool) => !tool.parameters || tool.parameters.type !== "object" || typeof tool.parameters.properties !== "object");
  check("每个定义都有 object 型 parameters.properties", badParam.length === 0, badParam.map((t) => t.name).join(",") || "ok");
  const badName = mineDefs.filter((tool) => !/^[a-z][a-z0-9_]*$/.test(String(tool.name)));
  check("工具名符合宿主命名规则（小写字母开头，仅小写/数字/下划线）", badName.length === 0, badName.map((t) => t.name).join(",") || "ok");
  const thinDesc = mineDefs.filter((tool) => typeof tool.description !== "string" || tool.description.length < 20);
  check("每个工具都有像样的 description（模型靠它选工具）", thinDesc.length === 0, thinDesc.map((t) => t.name).join(",") || "ok");
  const noExecute = mineDefs.filter((tool) => typeof tool.execute !== "function");
  check("每个定义都有 execute 函数", noExecute.length === 0, noExecute.map((t) => t.name).join(",") || "ok");
  if (mineDefs.length > 0) {
    const rendered = mineDefs[0].output.render({}, "hello");
    check("output.render 返回宿主认得的 [{type:'text',text}] 形状", Array.isArray(rendered) && rendered[0]?.type === "text" && rendered[0]?.text === "hello", JSON.stringify(rendered));
    const renderedNull = mineDefs[0].output.render({}, null);
    check("output.render 对 null 返回空串而不是 'null'", renderedNull[0]?.text === "", JSON.stringify(renderedNull));
  }

  const pkgDir = path.dirname(path.dirname(entry));
  const patchPath = path.join(pkgDir, "cordis.patch.yml");
  const patch = fs.existsSync(patchPath) ? fs.readFileSync(patchPath, "utf8") : "";
  check("cordis.patch.yml 存在", Boolean(patch), patchPath);
  check("patch 里有 insert 行", patch.includes("- insert:") && patch.includes("name: dsh-autonomy"), patch.slice(0, 60).replace(/\n/g, "\\n"));

  // 客户端 bundle：宿主在浏览器里用包名解析 `./client` 子路径来加载它。
  // 这里验证的是「安装之后能不能解析到」，契约本身（载荷形态 / 槽位注册 / 包名守卫）
  // 由 test/client.test.mjs 逐条断言 —— 两件事分开测，一个管装上，一个管对不对。
  let clientPath = "";
  try {
    clientPath = requireFromProfile.resolve("dsh-autonomy/client");
    check("profile 能解析到 dsh-autonomy/client", true, clientPath);
  } catch (error) {
    check("profile 能解析到 dsh-autonomy/client", false, String(error?.message ?? error));
  }
  if (clientPath) {
    const clientSource = fs.existsSync(clientPath) ? fs.readFileSync(clientPath, "utf8") : "";
    check("client bundle 是宿主认得的载荷形态", clientSource.includes("window.__ModuleLoader__.load"));
    check("client bundle 声明了插件 id", /id:\s*"dsh-autonomy"/.test(clientSource));
    const clientPkg = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8").replace(/^\uFEFF/, ""));
    check("package.json 声明 dsh.client.platform=web", clientPkg.dsh?.client?.platform === "web", clientPkg.dsh?.client?.platform);
    check("package.json 的 exports 里有 ./client", clientPkg.exports?.["./client"] === "./lib/client.js", String(clientPkg.exports?.["./client"]));
  }
}

const profilePkg = JSON.parse(fs.readFileSync(path.join(PROFILE_DIR, "package.json"), "utf8"));
check("profile dependencies 里有 dsh-autonomy", Boolean(profilePkg.dependencies?.["dsh-autonomy"]), profilePkg.dependencies?.["dsh-autonomy"]);
// 「装上了」和「启用了」是两件事。
//
// 2026-11-28 的事故之后，bundles 里没有 dsh-autonomy 是**合法状态**（用户手动禁用以自救）。
// 把它写成断言，会让"安全禁用"表现为"安装坏了"—— 那正是让维护者倾向于"赶紧装回去"的压力，
// 而这次事故的教训恰好相反：先证明安全，再启用。所以这里只报告，不判定。
const enabled = (profilePkg.dsh?.profile?.bundles ?? []).includes("dsh-autonomy");
console.log(
  enabled
    ? "  [INFO] profile bundles 已启用 dsh-autonomy"
    : "  [INFO] profile bundles 未启用 dsh-autonomy（合法状态：启用前先跑 npm run verify）",
);

console.log(failures.length ? `\n有 ${failures.length} 项未通过` : "\n安装烟测全部通过");
process.exitCode = failures.length ? 1 : 0;
