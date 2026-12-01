/**
 * 局部知识库：按域分片的**结构化压缩**，不是全文塞入。
 *
 * 借 Aider repo map 的核心思想：上下文里放的是"骨架 + 每个节点一行 + 按关联度排序"，
 * 而不是把所有原文倒进去。区别在于 repo map 压的是代码结构，这里压的是项目知识。
 *
 * 每片结构固定四段，缺段就显式写"（空）"——空段本身是信息：
 *   ## 索引       一句话说明这片讲什么 + 触发词
 *   ## 关键机制   原子要点，每条强制带锚点 id
 *   ## 约束       不许被压缩掉的数值/不变量/禁止项
 *   ## 未解问题   可证伪的开放问题
 */

import fs from "node:fs";
import path from "node:path";
import { LAYOUT, at, readJsonl, writeAtomic } from "./store.js";
import { pinReasons } from "./judge.js";
import { loadAnchors } from "./anchors.js";

const SECTIONS = [
  { key: "index", title: "索引" },
  { key: "mechanism", title: "关键机制" },
  { key: "constraint", title: "约束" },
  { key: "open", title: "未解问题" },
];

function shardPath(stateRoot, domain) {
  const safe = String(domain || "general").replace(/[^a-z0-9_-]+/gi, "_").toLowerCase();
  return at(stateRoot, LAYOUT.kb, `${safe}.md`);
}

function emptyShard(domain) {
  return {
    domain,
    index: [],
    mechanism: [],
    constraint: [],
    open: [],
  };
}

/** 解析已有分片。格式简单到可以正则解析 —— 不做 YAML front-matter，避免解析器成为故障点。 */
export function readShard(stateRoot, domain) {
  const file = shardPath(stateRoot, domain);
  const shard = emptyShard(domain);
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return shard;
  }
  let current = null;
  for (const line of text.split(/\r?\n/)) {
    const heading = /^##\s+(.+)$/.exec(line);
    if (heading) {
      const found = SECTIONS.find((s) => s.title === heading[1].trim());
      current = found ? found.key : null;
      continue;
    }
    const bullet = /^-\s+(.*)$/.exec(line);
    if (bullet && current) shard[current].push(bullet[1].trim());
  }
  return shard;
}

/**
 * 把一段的内容归一成条目数组。
 *
 * 存在理由（2026-11-29 实测）：`writeShard(root, "dsh", { index: "入口在 lib/index.js" })`
 * 传一个字符串进来时，`for (const item of items)` 会**按字符遍历**，
 * 落盘变成 `- 入` `- 口` `- 在` … 一整段知识被静默拆成单字，
 * 而且看不出报错 —— 分片文件长得就像正常写出来的。addNote 传的是数组所以平时不暴露，
 * 但 writeShard 是导出 API，任何调用方传字符串都会这么毁数据。
 */
function toItems(value) {
  if (Array.isArray(value)) {
    return value.map((item) => String(item ?? "").trim()).filter((item) => item.length > 0);
  }
  if (typeof value === "string") {
    const text = value.trim();
    return text.length > 0 ? [text] : [];
  }
  return [];
}

export function writeShard(stateRoot, domain, shard) {
  const lines = [`# ${domain}`, ""];
  for (const section of SECTIONS) {
    lines.push(`## ${section.title}`);
    const items = toItems(shard?.[section.key]);
    if (items.length === 0) lines.push("- （空）");
    else for (const item of items) lines.push(`- ${item}`);
    lines.push("");
  }
  const body = lines.join("\n");
  writeAtomic(shardPath(stateRoot, domain), body);
  return { path: shardPath(stateRoot, domain), bytes: body.length };
}

/**
 * 往某域某段加一条要点。强制带锚点 id —— 知识库里的每条都必须能追到锚点，
 * 否则它就是一段没人能验证的散文。
 */
export function addNote(stateRoot, input) {
  const domain = String(input.domain ?? "general").toLowerCase();
  const section = String(input.section ?? "mechanism");
  if (!SECTIONS.some((s) => s.key === section)) {
    throw new Error(`section 非法：${section}（允许 ${SECTIONS.map((s) => s.key).join("/")}）`);
  }
  const text = String(input.text ?? "").trim();
  if (text.length < 4) throw new Error("text 太短");
  const anchorId = String(input.anchorId ?? "").trim();
  if (!/^A-\d+$/.test(anchorId)) {
    throw new Error("必须提供 anchorId（形如 A-012）：知识库条目必须能追到锚点");
  }
  // 格式对不等于存在。挂一个不存在的 A-999 等于把知识库变成孤立散文 ——
  // 「能追到锚点」是可验证性，不是符号占位。
  if (!loadAnchors(stateRoot).some((anchor) => anchor.id === anchorId)) {
    throw new Error(`anchorId ${anchorId} 不存在：知识库条目必须挂到一条已落盘的锚点上（先 autonomy_anchor write）`);
  }
  const shard = readShard(stateRoot, domain);
  const entry = `${text} 〔${anchorId}〕`;
  if (!shard[section].some((item) => item.startsWith(`〔${anchorId}〕`) || item.includes(`〔${anchorId}〕`))) {
    shard[section].push(entry);
  }
  const written = writeShard(stateRoot, domain, shard);
  return { ...written, domain, section, entry };
}

/**
 * 在预算内生成该域的"压缩视图"。
 *
 * 排序规则：带数值/约束的条目优先（那些是压了会丢推理的），
 * 其次按锚点关联度、再按加入顺序。超出预算的条目**不做摘要**，直接裁掉并计数 ——
 * 摘要一条约束比删掉它还危险。
 */
export function digest(stateRoot, domain, budgetChars = 3000) {
  const shard = readShard(stateRoot, domain);
  const scored = [];
  for (const section of SECTIONS) {
    for (const item of shard[section] ?? []) {
      if (item === "（空）") continue;
      const pins = pinReasons(item);
      scored.push({ section, item, weight: pins.length * 10 + 1, pins });
    }
  }
  scored.sort((a, b) => b.weight - a.weight);
  const out = [`# ${domain}（结构化视图）`, ""];
  let used = out[0].length;
  let dropped = 0;
  for (const section of SECTIONS) {
    const items = scored.filter((row) => row.section === section.key);
    if (items.length === 0) continue;
    out.push(`## ${SECTIONS.find((s) => s.key === section.key).title}`);
    for (const row of items) {
      if (used + row.item.length > budgetChars) {
        dropped += 1;
        continue;
      }
      out.push(`- ${row.item}`);
      used += row.item.length;
    }
    out.push("");
  }
  if (dropped) out.push(`（另有 ${dropped} 条超出 ${budgetChars} 字符预算未展示 —— 用 autonomy_kb 指定 domain 读取全文）`);
  return { text: out.join("\n"), chars: used, dropped, domains: listDomains(stateRoot) };
}

export function listDomains(stateRoot) {
  try {
    return fs
      .readdirSync(at(stateRoot, LAYOUT.kb))
      .filter((name) => name.endsWith(".md") && name !== "ANCHORS.generated.md" && name !== "PINNED.md")
      .map((name) => name.replace(/\.md$/, ""));
  } catch {
    return [];
  }
}

/**
 * 生成"不许压缩"清单。这是给压缩器（含 billion-context 那层 LLM 压缩）看的：
 * 把它塞进 systemPrompt，压缩时就会保留这些行。
 *
 * 事故对照：__rb_erase_augmented 的两笔 store 约束被当冗长日志压掉，
 * 之后重复撞了两次只读页崩溃。
 */
export function renderPinned(stateRoot, { sessionId = "", persist = true } = {}) {
  const domains = listDomains(stateRoot);
  const rows = [];
  for (const domain of domains) {
    const shard = readShard(stateRoot, domain);
    for (const item of shard.constraint ?? []) {
      if (item === "（空）") continue;
      rows.push(`- [${domain}] ${item}`);
    }
    for (const item of shard.mechanism ?? []) {
      if (item === "（空）") continue;
      if (pinReasons(item).length > 0) rows.push(`- [${domain}] ${item}`);
    }
  }

  // 自动来源：被判"不可压"但还没有锚点覆盖的条目。
  // 这些是最危险的一类 —— 内容重要、又还没被落成可重建的锚点，
  // 一旦被压缩就再也找不回来（事故 6 就是这一步失守）。
  // 会话过滤（design.md 缺口 #5）：`hypotheses.jsonl` 是跨会话共享的，
  // 不过滤的话 B 会话的上下文里会看到 A 会话的失败噪声 —— 不拦人，只是噪声。
  // 判据取「没有 sessionId 的老记录也保留」：宁可多提醒一条，也不因为字段缺失漏掉约束。
  const { rows: pins } = readJsonl(at(stateRoot, LAYOUT.evidenceLedger));
  const scoped = pins.filter((item) => {
    if (item.coveredBy) return false;
    if (!sessionId) return true;
    return !item.sessionId || item.sessionId === sessionId;
  });
  for (const row of scoped.slice(-30)) {
    const head = String(row.head ?? "").replace(/\s+/g, " ").slice(0, 180);
    const hit = (row.pins ?? []).join(" / ");
    rows.push(`- [未覆盖 ${row.tool || "?"}/${row.outcome || "?"}] ${head}${hit ? `（命中：${hit}）` : ""}`);
  }

  // 陷阱的真相在锚点里：kind === "trap" 的锚点就是陷阱。
  // 原来这里读 LAYOUT.traps（traps.jsonl）—— 全仓没有任何写入点，那个文件也从来不存在，
  // 所以「陷阱」这一段一直是空的（第 37 轮实测：.state 里没有 traps.jsonl）。
  // 同一个问题只留一个答案（A-DSH98）：陷阱 = 锚点的一种 kind，不再另开账本。
  const trapAnchors = loadAnchors(stateRoot)
    .filter((anchor) => anchor.kind === "trap")
    .slice(-40);
  for (const anchor of trapAnchors) {
    const text = String(anchor.fact ?? anchor.title ?? "").replace(/\s+/g, " ").slice(0, 200);
    rows.push(`- [trap ${anchor.id ?? ""}] ${text}`);
  }
  // 约束在前、陷阱在后：总量超限时先砍陷阱（陷阱通常还能靠 recall 找回）。
  const limited = rows.slice(0, 60);
  const text = limited.length
    ? limited.join("\n") + (rows.length > limited.length ? `\n- （另有 ${rows.length - limited.length} 条未列出，用 autonomy_kb / autonomy_recall 取）` : "")
    : "- （暂无：还没有任何被标记为不可压缩的约束）";
  // 写盘是这一步的副作用：PINNED.md 是给压缩器读的缓存。
  // persist=false 时只在内存里算 —— 脚本用 --json 取数不该顺手改状态目录
  // （第 29 轮：只读命令在写文件，注释说「所有命令都只读状态目录」，不符）。
  if (persist) writeAtomic(at(stateRoot, LAYOUT.kb, "PINNED.md"), `# 不许压缩的约束\n\n${text}\n`);
  return { count: limited.length, total: rows.length, text };
}
