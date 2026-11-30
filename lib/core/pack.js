/**
 * memory pack —— 把「这台机器上这套自治理学到了什么」打成一个可移植文件。
 *
 * 为什么需要它：锚点、知识库、教训都躺在 `.state` 里，跟着一台机器的目录走。
 * 换台机器、开一个新会话、或者只是想给同事看一眼"你这个插件到底学到了什么"，
 * 现在只能靠人肉复制 `.state` 目录 —— 而 `.state` 里同时躺着 gates.jsonl 这种
 * 几十万字节的流水账，复制过去一半体积是噪声。
 *
 * 包的定位是**可移植的结论**，不是状态备份：
 *   - 收：锚点（结论）、知识库（分域要点）、教训聚合（refuted 假设按 tool+signal 归并）
 *   - 不收：gates / hypotheses / events 这些流水账，以及 objectives（目标绑定本机会话，
 *     搬到另一台机器上没有意义 —— 它记录的是"我这里要做到什么"，不是知识）
 *
 * 合并规则只有一条：**本地优先，只追加，不覆盖**。
 * 同一 title 的锚点已存在就跳过并计入 conflict，绝不静默改写本地版本 ——
 * 两个机器对同一件事得出不同结论时，正确做法是让人看见冲突，而不是让后导入的赢。
 *
 * 导入时锚点 ID 会重新分配（跨机器 ID 必然撞号），原 ID 留在 `originId` 里；
 * 包内互指的 links 会被重映射，指不到本机任何锚点的链接丢进 `linksDangling`，
 * 不删掉也不假装连上 —— 假连接比断链更难查。
 */
import fs from "node:fs";

import { LAYOUT, appendJsonl, at, readJsonl, writeAtomic } from "./store.js";
import { anchorFile, loadAnchors } from "./anchors.js";
import { readShard, writeShard } from "./kb.js";
import { fmtLocalTime } from "./time.js";

export const PACK_SCHEMA = "dsh-autonomy/pack@1";
export const KB_SECTIONS = Object.freeze(["index", "mechanism", "constraint", "open"]);

/** 打包时把锚点身上这些内部字段剔掉（`_shard` 是 loadAnchors 加的分片提示）。 */
function portableAnchor(anchor) {
  const out = {};
  for (const [key, value] of Object.entries(anchor)) {
    if (key.startsWith("_")) continue;
    out[key] = value;
  }
  return out;
}

function normalizeTitle(title) {
  return String(title ?? "").trim().toLowerCase();
}

/**
 * 教训聚合：把已证伪的假设按 `tool + 首个信号` 归并成几条结论性的句子。
 *
 * 为什么不在包里塞全部 1580 条流水：单条「这一次 ops_bash 失败了」对另一台机器毫无价值，
 * 而「ops_bash 报 suspicious-clean 共 68 次、集中在输出正文含 Error: 的那类命令」
 * 是一条能直接改变判断的结论。归并维度选 tool+signal 是因为这两者合起来才说明
 * "这个工具在这种信号上曾经骗过我"。
 */
function lessonGroups(pending, limit) {
  const groups = new Map();
  for (const row of pending) {
    if (row?.status !== "refuted") continue;
    const tool = String(row.tool ?? "?");
    const signal = String((row.signals ?? [])[0] ?? "(无信号)");
    const key = `${tool}|${signal}`;
    const seen = groups.get(key) ?? { tool, signal, count: 0, lastAt: "", example: "" };
    seen.count += 1;
    const stamp = String(row.resolution?.at ?? row.createdAt ?? "");
    if (stamp >= seen.lastAt) {
      seen.lastAt = stamp;
      seen.example = String(row.resolution?.evidence ?? "").slice(0, 240);
    }
    groups.set(key, seen);
  }
  return [...groups.values()].sort((a, b) => b.count - a.count).slice(0, limit);
}

/**
 * 打一个包。纯读 —— 不碰 `.state` 里的任何文件。
 */
export function buildPack(stateRoot, { now = new Date().toISOString(), lessons = 40 } = {}) {
  const anchors = loadAnchors(stateRoot).map(portableAnchor);

  const kb = [];
  let names = [];
  try {
    names = fs.readdirSync(at(stateRoot, LAYOUT.kb)).filter((name) => name.endsWith(".md"));
  } catch {
    names = [];
  }
  for (const name of names.sort()) {
    const domain = name.replace(/\.md$/u, "");
    if (!domain) continue;
    const shard = readShard(stateRoot, domain);
    const entry = { domain };
    for (const section of KB_SECTIONS) {
      entry[section] = (shard?.[section] ?? []).filter((item) => item !== "（空）");
    }
    kb.push(entry);
  }

  const { rows: pending } = readJsonl(at(stateRoot, LAYOUT.pending));

  return {
    schema: PACK_SCHEMA,
    createdAt: now,
    source: { stateRoot },
    counts: {
      anchors: anchors.length,
      kbDomains: kb.length,
      lessons: lessonGroups(pending, lessons).length,
      pendingSeen: pending.length,
    },
    anchors,
    kb,
    lessons: lessonGroups(pending, lessons),
  };
}

/** 写文件 —— 目录不存在就建，写完给出字节数好让调用方说人话。 */
export function writePackFile(pack, file) {
  const text = `${JSON.stringify(pack, null, 2)}\n`;
  writeAtomic(file, text);
  return { path: file, bytes: Buffer.byteLength(text, "utf8"), counts: pack?.counts ?? null };
}

/**
 * 读包并校验。schema 不认识就**拒绝**，不做"尽量解析"。
 *
 * 旧包混进新版本，最坏的结果是某些字段为空、而导入方以为"这台机器什么都没有" ——
 * 静默半解析比直接失败危险得多，所以这里只认精确版本。
 */
export function readPackFile(file) {
  const text = fs.readFileSync(file, "utf8");
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`不是合法的 JSON：${file}（${String(error?.message ?? error)}）`);
  }
  if (parsed?.schema !== PACK_SCHEMA) {
    throw new Error(
      `pack schema 不匹配：收到 ${String(parsed?.schema ?? "(缺)")}，本版本只认 ${PACK_SCHEMA}。` +
        "跨版本请用对应的旧版本导入，或手工迁移 —— 半解析会让你误以为这台机器什么都没有。",
    );
  }
  if (!Array.isArray(parsed.anchors) || !Array.isArray(parsed.kb)) {
    throw new Error(`pack 结构损坏：anchors/kb 必须是数组（${file}）`);
  }
  return parsed;
}

/** 本机下一个可用锚点 ID。跨域统一编号，跟 anchors.js 的 nextId 同规则。 */
function nextAnchorId(anchors) {
  let max = 0;
  for (const anchor of anchors) {
    const match = /^A-(\d+)$/u.exec(String(anchor?.id ?? ""));
    if (match) max = Math.max(max, Number(match[1]));
  }
  return () => {
    max += 1;
    return `A-${String(max).padStart(3, "0")}`;
  };
}

/**
 * 把包并进本机。`dryRun` 时只算不写（默认干跑，调用方必须显式 `dryRun: false`）。
 *
 * 返回的报告是给人看的：新增几条、跳过几条重复、有哪些冲突需要人判断。
 * 计数不做"合并成功 87%"这类百分比 —— 算的是条目数，没有分母可除。
 */
export function mergePack(stateRoot, pack, { dryRun = true, now = new Date().toISOString() } = {}) {
  const localAnchors = loadAnchors(stateRoot);
  const byTitle = new Map();
  for (const anchor of localAnchors) {
    byTitle.set(normalizeTitle(anchor.title), anchor);
  }

  const idOf = nextAnchorId(localAnchors);
  const remap = new Map();
  const toWrite = [];
  const conflicts = [];
  let skipped = 0;

  for (const anchor of pack.anchors) {
    const key = normalizeTitle(anchor?.title);
    if (!key) {
      skipped += 1;
      continue;
    }
    const existing = byTitle.get(key);
    if (existing) {
      skipped += 1;
      // 同 title 但结论不同的才算冲突 —— 同 title 同事实就是纯重复，不值得让人看。
      if (normalizeTitle(existing.fact) !== normalizeTitle(anchor.fact)) {
        conflicts.push({ title: anchor.title, localId: existing.id, incomingId: anchor.id });
      }
      continue;
    }
    const id = idOf();
    remap.set(String(anchor.id ?? ""), id);
    toWrite.push({ ...anchor, id, originId: anchor.id ?? null });
  }

  // 第二轮才修 links：包内互指的 ID 必须先全部映射完，否则先处理的锚点会指向还没分配的号。
  const dangling = [];
  for (const anchor of toWrite) {
    const kept = [];
    for (const link of anchor.links ?? []) {
      const local = remap.get(String(link));
      if (local) kept.push(local);
      else dangling.push({ anchor: anchor.id, link });
    }
    anchor.links = kept;
    if (dangling.some((item) => item.anchor === anchor.id)) {
      anchor.linksDangling = dangling.filter((item) => item.anchor === anchor.id).map((item) => item.link);
    }
  }

  // 知识库：逐段逐条去重，只追加。同一句话在本机已有就不再写。
  const kbPlan = [];
  for (const entry of pack.kb) {
    const domain = String(entry?.domain ?? "").trim();
    if (!domain) continue;
    const local = readShard(stateRoot, domain);
    // readShard 用「（空）」占位，合并时必须剔掉 —— 否则写回时它会长成一条真实条目，
    // 于是「空段」在几轮导入之后变成「有一段叫（空）的内容」。
    const base = (section) => (local?.[section] ?? []).filter((item) => String(item).trim() !== "（空）");
    const next = { domain };
    let added = 0;
    for (const section of KB_SECTIONS) {
      const have = new Set(base(section).map((item) => String(item).trim()));
      const merged = [...base(section)];
      for (const item of entry?.[section] ?? []) {
        const text = String(item ?? "").trim();
        if (!text || have.has(text)) continue;
        have.add(text);
        merged.push(text);
        added += 1;
      }
      next[section] = merged;
    }
    if (added > 0) kbPlan.push({ domain, shard: next, added });
  }

  const report = {
    dryRun,
    now,
    anchors: { added: toWrite.length, skipped, conflicts },
    kb: { domains: kbPlan.length, added: kbPlan.reduce((sum, item) => sum + item.added, 0) },
    danglingLinks: dangling.length,
    lessons: pack.lessons?.length ?? 0,
  };

  if (dryRun) return report;

  for (const anchor of toWrite) {
    appendJsonl(anchorFile(stateRoot, anchor.domain), anchor);
  }
  for (const item of kbPlan) {
    writeShard(stateRoot, item.domain, item.shard);
  }
  return report;
}

/** 人读摘要。CLI 与面板共用一份措辞（A-DSH98：一个系统对同一问题只一个答案）。 */
export function renderPack(pack) {
  const counts = pack?.counts ?? {};
  const lines = [
    `memory pack · ${pack?.schema ?? "(无 schema)"}`,
    `生成于 ${pack?.createdAt ?? "(未知时间)"}｜来源 ${pack?.source?.stateRoot ?? "(未知)"}`,
    `锚点 ${counts.anchors ?? 0} 条 · 知识库 ${counts.kbDomains ?? 0} 个域 · 教训 ${counts.lessons ?? 0} 组`,
  ];
  const lessons = pack?.lessons ?? [];
  if (lessons.length > 0) {
    lines.push("", "最常复现的教训（tool + 信号）：");
    for (const item of lessons.slice(0, 8)) {
      lines.push(`- ${item.tool} / ${item.signal} ×${item.count}${item.lastAt ? `（最近 ${fmtLocalTime(item.lastAt)}）` : ""}`);
    }
  }
  return lines.join("\n");
}
