/**
 * bin/api-report.mjs —— 从源码生成 docs/api.md：每个导出的签名 + 返回形状。
 *
 * 存在理由（2026-11-29 审查结论）：
 * 在一个会话里我**七次**凭印象猜库函数的返回形状，每次都猜错，每次都靠真跑才发现：
 *   1. `dirSize()` 返回 `{ bytes, files }`，不是数字（CLI 打出「体积 NaN KB」）
 *   2. `readJson(file, fb)` 返回 `{ value, corrupt }`，不是裸值（tools.json 被读成两个「工具」）
 *   3. `readJsonl()` 返回 `{ rows, skipped }`，不是数组（`hypotheses.filter is not a function`）
 *   4. `renderAnchorsMarkdown()` 返回 `{ count, path }` 且副作用是写盘（直接打印得到 [object Object]）
 *   5. `recall()` 返回 `{ rows, scanned, indexed }`（断言 `Array.isArray(recall(...))` 失败）
 *   6. `runStep()` 返回 decision 本身，不是 `{ decisions }`（`TypeError: reading 'length'`）
 *   7. `driver` 没有 `listObjectives`（是 `loadObjectives`）
 * 共同点：**类型系统管不到跨文件的运行时形状**，而注释里的形状描述会过期。
 * 所以形状必须由代码本身给出 —— 这个脚本扫 `export function` 的签名，并从函数体里
 * 提取 `return` 的字面量形状，生成一张可以随时 diff 的表。
 *
 * 用法：node bin/api-report.mjs [--out <path>] [--check]
 *   --check 时不写文件，只在 docs/api.md 与当前源码不一致时退出码 1
 *   —— 这样「改了函数忘了更新文档」会在 CI 里变成失败，而不是三个月后的一次误判。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const LIB = path.join(PACKAGE_ROOT, "lib");
const OUT = path.join(PACKAGE_ROOT, "docs", "api.md");

/** 递归列出 lib 下的 .js。 */
function listSources(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listSources(full));
    else if (entry.name.endsWith(".js")) out.push(full);
  }
  return out.sort();
}

/** 把函数体里的 `return X` 归类成可读的形状标签。
 *  只认字面量与最常见的几类表达式 —— 猜不准的时候诚实写「需读源码」，
 *  比编一个看起来精确的假形状好（A-DSH75：假形状会伪装成有数据）。 */
function returnShape(body) {
  const shapes = new Set();
  // 先把「变量声明时就定了形状」的情况记下来：
  // `const pairs = []` → 后面 `return pairs.slice(0, 20)` 就是数组。
  // 没有这一步，返回 `xxx.slice(...)` / `xxx.map(...)` 的函数只能落到「需读源码」，
  // 而这类恰恰是最需要一眼看清的（consistency 就是这类）。
  const declShape = new Map();
  for (const m of body.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(\[\]|\{)/g)) {
    declShape.set(m[1], m[2] === "[]" ? "数组" : "对象");
  }
  const returns = [...body.matchAll(/\breturn\s+([^;\n]{0,120})/g)].map((m) => m[1].trim());
  for (const expr of returns) {
    if (expr.startsWith("{")) {
      const keys = [...expr.slice(0, 200).matchAll(/(?:^|\s|,)([A-Za-z_$][\w$]*)\s*(?::|,|\}|$)/g)]
        .map((m) => m[1])
        .filter((k) => !["if", "return", "const", "let"].includes(k));
      shapes.add(keys.length ? `{ ${[...new Set(keys)].slice(0, 8).join(", ")} }` : "对象字面量");
    } else if (expr.startsWith("[")) {
      shapes.add("数组");
    } else if (/^Array\.isArray/.test(expr)) {
      shapes.add("boolean");
    } else if (/^(true|false)$/.test(expr)) {
      shapes.add("boolean");
    } else if (/^(null|undefined)$/.test(expr)) {
      shapes.add(expr);
    } else if (/^\d/.test(expr)) {
      shapes.add("number");
    } else if (/^(`|"|')/.test(expr)) {
      shapes.add("string");
    } else {
      // 变量 / 变量.方法(...) / 纯调用：先看声明形状，再看变量名线索，最后诚实地说不知道。
      const root = (expr.match(/^([A-Za-z_$][\w$]*)/) ?? [])[1];
      if (root && declShape.has(root)) {
        shapes.add(declShape.get(root));
      } else if (root && /^(rows|list|items|pairs|arr|out|result|entries|anchors|goals|tools)$/i.test(root)) {
        shapes.add(`数组（变量名 ${root}）`);
      } else if (/^\w+\(/.test(expr)) {
        shapes.add(`调用 ${expr.slice(0, 40)}(…)`);
      } else if (root) {
        shapes.add(`变量 ${root}`);
      } else {
        shapes.add("需读源码");
      }
    }
  }
  if (shapes.size === 0) return "无 return（可能抛异常或纯副作用）";
  return [...shapes].slice(0, 4).join(" | ");
}

/** 提取 export function 的 name / 参数 / 所在文件 / 是否有副作用（写盘）。 */
function scanFile(file) {
  const text = fs.readFileSync(file, "utf8");
  const rel = path.relative(PACKAGE_ROOT, file).replaceAll("\\", "/");
  const found = [];
  const re = /export\s+(async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(([^)]*)\)\s*\{/g;
  let match;
  while ((match = re.exec(text))) {
    const [whole, isAsync, name, params] = match;
    const start = match.index + whole.length;
    // 朴素括号配平取函数体（源码里没有裸字符串里带不平衡花括号的情况，够用；
    // 真出偏差也只是形状标签少几条，不会让报表失真到误导）。
    let depth = 1;
    let i = start;
    while (i < text.length && depth > 0) {
      const ch = text[i];
      if (ch === "{") depth += 1;
      else if (ch === "}") depth -= 1;
      i += 1;
    }
    const body = text.slice(start, i - 1);
    const writes = /\b(fs\.(write|append|rm|mkdir|rename|unlink)|writeJson|writeAtomic|appendJsonl|rewriteJsonl|rotateJsonl)\w*\(/.test(body);
    found.push({
      file: rel,
      name,
      async: Boolean(isAsync),
      params: params.replace(/\s+/g, " ").trim() || "（无）",
      shape: returnShape(body),
      writes,
    });
  }
  // export const X = (...) => ... 也要收，否则漏掉箭头函数导出。
  const reConst = /export\s+const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\(([^)]*)\)\s*=>/g;
  while ((match = reConst.exec(text))) {
    found.push({
      file: rel,
      name: match[1],
      async: /async/.test(match[0]),
      params: match[2].replace(/\s+/g, " ").trim() || "（无）",
      shape: "箭头函数（形状见源码）",
      writes: false,
    });
  }
  return found;
}

function render(entries) {
  const byFile = new Map();
  for (const e of entries) {
    if (!byFile.has(e.file)) byFile.set(e.file, []);
    byFile.get(e.file).push(e);
  }
  const lines = [
    "# dsh-autonomy API 签名表",
    "",
    "> **这个文件是自动生成的，不要手改。** 跑 `node bin/api-report.mjs` 重新生成。",
    ">",
    "> 存在的理由：会话里曾**七次**凭印象猜库函数的返回形状（`dirSize` 返 `{bytes}`、",
    "> `readJson` 返 `{value,corrupt}`、`readJsonl` 返 `{rows,skipped}`、`renderAnchorsMarkdown`",
    "> 返 `{count,path}` 且有写盘副作用、`recall` 返 `{rows,scanned,indexed}`、`runStep` 返",
    "> decision 本身、`driver` 没有 `listObjectives`），每次都靠真跑才发现。",
    "> 类型系统管不到跨文件的运行时形状，注释里的形状会过期 —— 形状只能由代码本身给出。",
    "",
    `生成时间：${new Date().toISOString()}｜文件 ${byFile.size} 个｜导出 ${entries.length} 个`,
    "",
    "## 速查表（按文件）",
    "",
    "| 文件 | 导出 | 参数 | 返回形状（从 return 提取） | 写盘 |",
    "|---|---|---|---|---|",
  ];
  for (const file of [...byFile.keys()].sort()) {
    for (const e of byFile.get(file).sort((a, b) => a.name.localeCompare(b.name))) {
      const paramCell = e.params.replaceAll("|", "\\|").slice(0, 70);
      lines.push(`| \`${file}\` | \`${e.name}\`${e.async ? " ⟨async⟩" : ""} | \`${paramCell}\` | ${e.shape.replaceAll("|", "\\|")} | ${e.writes ? "是" : ""} |`);
    }
  }
  lines.push("", "## 已知会咬人的形状（人写的注释，不是生成的内容）", "");
  lines.push(
    "1. **`readJson(file, fallback)` 返回 `{ value, corrupt }`** —— 不是裸值。`corrupt: true` 表示文件存在但解析失败，此时 `value` 是 fallback。**必须同时看 corrupt**，否则「文件坏了」会被当成「文件里就是 fallback」。",
    "2. **`readJsonl(file)` 返回 `{ rows, skipped }`** —— 不是数组。`skipped > 0` 表示有坏行，**必须报出来**，静默跳过等于把损坏伪装成干净。",
    "3. **`dirSize(dir)` 返回 `{ bytes, files }`** —— 不是数字。直接做算术会得到 `NaN`。",
    "4. **`recall(stateRoot, query)` 返回 `{ rows, scanned, indexed }`** —— 不是数组。",
    "5. **`renderAnchorsMarkdown(stateRoot)` 返回 `{ count, path }` 且副作用是写盘** —— 要内容得自己读 `path`。",
    "6. **`computeKpi(stateRoot)` 有写盘副作用**（写 `kpi.json`）—— 调一次就改状态，不是纯函数。",
    "7. **`runStep`（测试替身）返回 decision 本身** `{ kind, messages }` —— 不是 `{ decisions }`。",
    "8. **`loadPending(stateRoot, opts)` 的三态 `sessionId`**：`undefined` = 不在会话语境（CLI/面板/统计，看全量）；`null` = 在会话里但拿不到身份（只认无归属记录）；字符串 = 严格匹配。传错一态会把该看到的记录全过滤掉。",
    "",
  );
  return `${lines.join("\n")}\n`;
}

const argv = process.argv.slice(2);
const outIndex = argv.indexOf("--out");
const outPath = outIndex >= 0 ? path.resolve(argv[outIndex + 1]) : OUT;
const checkOnly = argv.includes("--check");

const entries = listSources(LIB).flatMap(scanFile);
const next = render(entries);

if (checkOnly) {
  const current = fs.existsSync(outPath) ? fs.readFileSync(outPath, "utf8") : "";
  // 生成时间每次都变，diff 时把它抹掉再比。
  const strip = (t) => t.replace(/^生成时间：.*$/m, "生成时间：<compare>");
  if (strip(current) !== strip(next)) {
    console.error(`docs/api.md 与源码不一致 —— 跑 node bin/api-report.mjs 重新生成`);
    process.exitCode = 1;
  } else {
    console.log(`docs/api.md 与源码一致（${entries.length} 个导出）`);
  }
} else {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, next, "utf8");
  console.log(`已写 ${path.relative(PACKAGE_ROOT, outPath)}：${entries.length} 个导出，${next.length} 字符`);
}
