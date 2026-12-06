/**
 * 锚点记忆网络。
 *
 * 不是"存一段文本然后关键词检索"。三条硬规则：
 *  1. 每条锚点必须有触发词 —— 那是将来"想起它"的入口，没有触发词等于埋了。
 *  2. 每条锚点必须 ≥1 条关联 —— 孤立锚点等于没有锚点（AGENTS.md 第六原则）。
 *  3. 写入时必须回答"和哪条旧锚点冲突或互补" —— 拒答即拒写。
 *
 * 检索走两段：触发词命中 → 图扩散（1~2 跳）→ 关联评分排序。
 * 刻意不做纯向量：本机没有 embedding 保证，而且关联必须可解释（面板要能显示"因为哪两个词"）。
 */

import fs from "node:fs";
import path from "node:path";
import { LAYOUT, appendJsonl, at, readJson, readJsonl, rewriteJsonl, withFileLock, writeAtomic, writeJson, mutateJsonl } from "./store.js";
import { associationScore } from "./judge.js";
import { markRecallUsed } from "./recalllog.js";

// 这两个集合要 export：导入器（mdimport.js）要用它们校验 Markdown 里写的
// 类型 / 置信度 —— 猜一个「合法值名单」比直接用真源更容易错（本轮已犯过一次）。
export const KIND = new Set(["fact", "trap", "decision", "hypothesis", "evidence", "capability"]);
export const CONFIDENCE = new Set(["verified", "probable", "unverified"]);

/**
 * 否定性断言检测 —— 事故 1 的机器化。
 *
 * xaga 那次的原话是「vendor 的 .so 无法复用」「这条载荷投递通道不成立」，
 * 依据是 add_key 返回 EDQUOT（其实是配额，不是 SELinux DENIED），而且只试了
 * skb / dgram 两条通道，第三种 root 配额的 add_key 根本没试。
 *
 * 危险的不是"结论错了"，是**措辞把「没找到方法」说成了「这条路不成立」** ——
 * 后者会让后来的自己（和别的 agent）直接放弃整条路径，连试都不试。
 * 所以：任何否定性断言必须带 ≥3 个样本。3 这个数字来自 AGENTS.md 第二十原则，
 * 不是拍的：一次失败只说明这一次失败。
 *
 * 注意 `\b` 在中文里不成立（A-DSH24）：中文词一律不带 `\b`，英文才带。
 */
const NEGATIVE_CLAIM =
  /(不成立|不可能|不可行|不支持|做不到|无解|没有办法|没有这个方法|没有这个能力|被拒绝|被禁用|行不通|这条路死|无法复用|无法调用|无法加载|无法生效|无法利用|unsupported|impossible|not\s+possible|cannot\s+be|no\s+such|isn'?t\s+available|doesn'?t\s+work)/i;

/** 诚实措辞豁免：说了"暂未找到"的，本来就没有断言不可能，不要求 3 样本。 */
const SOFT_CLAIM = /(暂未找到|尚未找到|未找到方法|未尝试|没试过|还没试|待验证|待确认|还没有结论|不确定|无法判断)/;

export function isNegativeClaim(...texts) {
  const joined = texts.map((text) => String(text ?? "")).join(" ");
  if (SOFT_CLAIM.test(joined)) return false;
  return NEGATIVE_CLAIM.test(joined);
}

/**
 * 否定性断言的可信上界（Rule of three）。
 *
 * n 次试验零失败时，真实发生率的 95% 上界 ≈ 3/n：
 *   n=3 → 100%（等于没检验，这就是"试了三次就断定不可能"的真实分量）
 *   n=6 → 50%；n=15 → 20%
 *
 * 只作为**标注**用途：库里已有的历史锚点（39 条 n=0）不因为这条函数被删改，
 * 但它们从此带着 upperBound=1 的记号，读侧可以据此说「这是弱否定」。
 * 真正会拒绝的是 gate.js 的 confirmed 关闭。
 */
export function negativeClaimBound(sampleCount) {
  const n = Math.max(0, Math.floor(Number(sampleCount) || 0));
  const upperBound = n > 0 ? Math.min(1, 3 / n) : 1;
  return { n, upperBound: Number(upperBound.toFixed(4)), strong: n >= 6 };
}

export class AnchorRejected extends Error {
  constructor(reason, hint) {
    super(reason);
    this.reason = reason;
    this.hint = hint;
  }
}

// 导出给导入器用：它要在「所有 id 都落库之后」回到同一个文件里补 links
// （边写边校验会把跨块引用全裁掉，见 mdimport.js 的阶段 B）。
export function anchorFile(stateRoot, domain) {
  const safe = String(domain || "general").replace(/[^a-z0-9_-]+/gi, "_").toLowerCase();
  return at(stateRoot, LAYOUT.anchors, `${safe}.jsonl`);
}

/** 全部锚点（跨域），带分片文件名以便回写。 */
export function loadAnchors(stateRoot) {
  const dir = at(stateRoot, LAYOUT.anchors);
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((name) => name.endsWith(".jsonl"));
  } catch {
    return [];
  }
  const all = [];
  for (const name of names) {
    const { rows } = readJsonl(path.join(dir, name));
    for (const row of rows) all.push({ ...row, _shard: name });
  }
  return all;
}

function nextId(anchors) {
  let max = 0;
  for (const anchor of anchors) {
    const match = /^A-(\d+)$/.exec(anchor.id ?? "");
    if (match) max = Math.max(max, Number(match[1]));
  }
  return `A-${String(max + 1).padStart(3, "0")}`;
}

/**
 * 重建倒排索引 + 邻接表。任何写操作后调用一次（锚点数量级是几百，成本可忽略）。
 */
export function rebuildIndex(stateRoot) {
  const anchors = loadAnchors(stateRoot);
  const byTerm = {};
  const neighbors = {};
  for (const anchor of anchors) {
    for (const trigger of anchor.triggers ?? []) {
      const key = String(trigger).toLowerCase();
      byTerm[key] ??= [];
      if (!byTerm[key].includes(anchor.id)) byTerm[key].push(anchor.id);
    }
    neighbors[anchor.id] ??= [];
    for (const link of anchor.links ?? []) {
      if (!neighbors[anchor.id].includes(link)) neighbors[anchor.id].push(link);
      neighbors[link] ??= [];
      if (!neighbors[link].includes(anchor.id)) neighbors[link].push(anchor.id);
    }
  }
  const index = { version: 1, builtAt: new Date().toISOString(), count: anchors.length, byTerm, neighbors };
  writeJson(at(stateRoot, LAYOUT.index), index);
  return index;
}

function loadIndex(stateRoot) {
  const { value, corrupt } = readJson(at(stateRoot, LAYOUT.index), null);
  if (corrupt || !value) return rebuildIndex(stateRoot);
  return value;
}

/** 标题归一化：去空白、标点、大小写，只留字与数字。 */
function normalizeTitle(text) {
  return String(text ?? "").toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
}

/**
 * fact 的指纹：中文按相邻两字、英文/数字按整词，取集合。
 *
 * 不用分词器：锚点 fact 是自由中文，装一个分词库只为这一处判据不值得。
 * 二元组对中文足够（同一概念的两种说法会共享大量二元组），
 * 英文整词避免 "is/are" 之类噪声。
 */
function factFingerprint(text) {
  const raw = String(text ?? "").toLowerCase();
  const words = raw.match(/[a-z0-9_]{2,}/g) ?? [];
  const han = raw.match(/[\u4e00-\u9fa5]+/g) ?? [];
  const grams = new Set(words);
  for (const run of han) {
    if (run.length === 1) grams.add(run);
    for (let i = 0; i + 1 < run.length; i += 1) grams.add(run.slice(i, i + 2));
  }
  return grams;
}

/** 两条 fact 的 Jaccard 相似度（0~1）。 */
export function factSimilarity(a, b) {
  const left = factFingerprint(a);
  const right = factFingerprint(b);
  if (!left.size || !right.size) return 0;
  let shared = 0;
  for (const gram of left) if (right.has(gram)) shared += 1;
  return shared / (left.size + right.size - shared);
}

/**
 * 同概念、不同说法 —— 这才是真正的「冲突」。
 *
 * 现有 `associationScore` 把 fact 相似度当**正向**加权：越像分越高。
 * 后果是同一件事的两种相反说法（fact 差异大）反而分数低、进不了 conflicts，
 * 冲突检测对最该抓的那类失效。这里用独立判据补上：
 *  - 标题归一化后完全相等 → high（同一条概念写了两遍，必有一条该并或该撤）
 *  - 共享 ≥2 个触发词 且 fact 相似度 < 0.3 → medium（同一个入口，两种说法）
 * 只在两条都有效（未 superseded）时才报。
 */
export function factConflicts(stateRoot) {
  const anchors = loadAnchors(stateRoot).filter((row) => !row.validUntil);
  const out = [];
  for (let i = 0; i < anchors.length; i += 1) {
    for (let j = i + 1; j < anchors.length; j += 1) {
      const a = anchors[i];
      const b = anchors[j];
      const sameTitle = normalizeTitle(a.title) !== "" && normalizeTitle(a.title) === normalizeTitle(b.title);
      const trigA = new Set((a.triggers ?? []).map((t) => String(t).toLowerCase()));
      const shared = (b.triggers ?? []).map((t) => String(t).toLowerCase()).filter((t) => trigA.has(t));
      if (!sameTitle && shared.length < 2) continue;
      const similarity = Number(factSimilarity(a.fact, b.fact).toFixed(3));
      if (sameTitle) {
        // 同标题下 fact 高度相似 = 重复，不算冲突（那是该 merge 的重复条目）
        if (similarity >= 0.85) continue;
        out.push({ a: a.id, b: b.id, severity: "high", similarity, sharedTriggers: shared, titles: [a.title, b.title] });
      } else if (similarity < 0.3) {
        out.push({ a: a.id, b: b.id, severity: "medium", similarity, sharedTriggers: shared, titles: [a.title, b.title] });
      }
    }
  }
  out.sort((x, y) => (x.severity === y.severity ? x.similarity - y.similarity : x.severity === "high" ? -1 : 1));
  return out;
}

/**
 * 写入前的冲突/互补检查。
 *
 * 这是"主动联想器"的强制动作：不返回候选就不允许写。
 * 返回 { conflicts, complements, candidates }：
 *  - conflicts：同触发词但 fact 明显不同（触发词高度重叠）
 *  - complements：关联评分达标但触发词不完全重叠
 */
export function associationsFor(stateRoot, draft) {
  const anchors = loadAnchors(stateRoot);
  const scored = [];
  for (const anchor of anchors) {
    // 被 supersede 的锚点（validUntil 非空）不再参与召回：它的结论已经不成立，
    // 再把它当「候选 / 冲突」报出来，等于让旧结论继续影响新写入 —— 这正是
    // 「审计反复报同一对冲突、merge 却修不掉」的另一半原因（另一半是 merge 的追加语义）。
    // 冲突检测 `factConflicts`、写入前联想（第 347 行）、报告 `report.js:62` 都早已过滤，这里补齐。
    if (anchor.validUntil) continue;
    const result = associationScore(
      { triggers: draft.triggers, domain: draft.domain, fact: draft.fact, title: draft.title },
      { triggers: anchor.triggers, domain: anchor.domain, fact: anchor.fact, title: anchor.title },
    );
    if (result.score <= 0) continue;
    scored.push({
      id: anchor.id,
      title: anchor.title,
      domain: anchor.domain,
      kind: anchor.kind,
      fact: anchor.fact,
      score: result.score,
      signals: result.signals,
      related: result.related,
      sharedTriggers: result.sharedTriggers,
      sameTitle: String(anchor.title ?? "").trim() === String(draft.title ?? "").trim(),
    });
  }
  scored.sort((a, b) => b.score - a.score);
  const top = scored.slice(0, 8);
  const conflicts = top.filter((row) => row.sameTitle || (row.sharedTriggers.length > 0 && row.score >= 0.5));
  const complements = top.filter((row) => row.related && !conflicts.includes(row));
  return { conflicts, complements, candidates: top };
}

/**
 * 把「本该是数组」的参数归一化成字符串数组。
 *
 * 模型给 `triggers: 7`、`links: "A-001"`、`samples: {a:1}` 是常态 ——
 * 而 `(7).map` 会抛 TypeError，抛出去就变成宿主眼里一条**没有线索**的
 * 「工具调用失败」，模型既不知道错在哪也不知道怎么改（错误信息是接口，A-DSH41）。
 *
 * 归一化规则：数组逐项转字符串去空；字符串按逗号/中文逗号/空白切开
 * （模型常把多个值写成一串）；null/undefined/普通对象 → 空数组（不猜结构）；
 * 其它标量 → 单元素数组。
 */
function asList(value) {
  if (Array.isArray(value)) return value.map((item) => String(item).trim()).filter(Boolean);
  if (value === null || value === undefined) return [];
  if (typeof value === "string") return value.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean);
  if (typeof value === "object") return [];
  return [String(value).trim()].filter(Boolean);
}

/**
 * 写入一条锚点。校验失败抛 AnchorRejected —— 调用方（工具）把 reason 原样返回给模型，
 * 让模型自己补，而不是插件替它编。
 *
 * @param {string} stateRoot
 * @param {object} draft {title, fact, triggers[], links[], domain, kind, files[], falsify, confidence, source}
 * @param {object} options {allowFirstWithoutLinks}
 */
export function writeAnchor(stateRoot, draft, options = {}) {
  const anchors = loadAnchors(stateRoot);
  const errors = [];

  const title = String(draft.title ?? "").trim();
  if (title.length < 4) errors.push("title 太短（<4 字符），锚点标题必须能独立看懂");

  const fact = String(draft.fact ?? "").trim();
  if (fact.length < 8) errors.push("fact 太短（<8 字符），必须是可直接使用的事实/数值/结论");

  const triggers = asList(draft.triggers);
  if (triggers.length === 0) errors.push("缺少 triggers —— 没有触发词，将来不可能想起它");

  const falsify = String(draft.falsify ?? "").trim();
  if (falsify.length < 6) errors.push("缺少 falsify（反证条件）—— 不可证伪的不是知识");

  const links = asList(draft.links);
  const known = new Set(anchors.map((a) => a.id));
  const unknown = links.filter((id) => !known.has(id));
  if (unknown.length) errors.push(`links 指向不存在的锚点：${unknown.join(", ")}`);
  const isFirst = anchors.length === 0;
  // `skipLinkCheck` 是给批量导入留的口子：Markdown 里的关联是**整批**一起建立的，
  // 逐条写时看到的前 N 条必然没有 links（导入器随后在阶段 B 统一补）。
  // 它不能从工具层到达 —— `autonomy_anchor` 永远不传这个选项。
  if (links.length === 0 && !options.skipLinkCheck && !(isFirst && options.allowFirstWithoutLinks)) {
    errors.push("缺少 links —— 每条锚点至少关联 1 条旧锚点（孤立锚点等于没有锚点）");
  }

  const kind = String(draft.kind ?? "fact");
  if (!KIND.has(kind)) errors.push(`kind 非法：${kind}（允许 ${[...KIND].join("/")}）`);

  const confidence = String(draft.confidence ?? "probable");
  if (!CONFIDENCE.has(confidence)) errors.push(`confidence 非法：${confidence}`);

  // L2 硬约束（AGENTS.md 第九原则第 5 条「结论要写进交付物」）：
  // confidence=verified 的锚点必须带可核查的 evidence。
  // 「我确认了」不是证据 —— xaga 那次四次偏移推断全被推翻，每次都以"看起来对"当确认。
  const evidence = String(draft.evidence ?? "").trim();
  if (confidence === "verified" && evidence.length < 8) {
    errors.push(
      "confidence=verified 必须给 evidence（≥8 字符：E-003 / 文件:行号 / 可复现命令）—— 确认级结论没有证据就不能写进交付物",
    );
  }
  if (evidence.length > 0 && evidence.length < 8) errors.push("evidence 太短（<8 字符），无法核查");

  // 否定性断言闸门（事故 1）：把「我没找到方法」写成「这条路不成立」是最贵的错误，
  // 因为它会让后来的自己连试都不试。要求 ≥3 个样本，且每个样本写清"样本 + 原始结果"。
  const samples = asList(draft.samples);
  const negative = isNegativeClaim(title, fact);
  // `allowNegativeWithoutSamples` 只给批量导入用（导入的是**历史记录**：当初就没记样本）。
  // 它不放过判定，只是把「缺样本」变成记录上的一个显式标记 —— 丢掉这些锚点等于
  // 把已付出的代价抹掉，但装作它们合格更糟。工具层永远不传这个选项。
  const missingSamples = negative && samples.length < 3 && Boolean(options.allowNegativeWithoutSamples);
  if (negative && !missingSamples) {
    if (samples.length < 3) {
      errors.push(
        "这条锚点断言的是「某能力不存在 / 某条路不成立」—— 否定性结论必须给 samples ≥3 条" +
          `（当前 ${samples.length} 条${samples.length > 0 ? `，还差 ${3 - samples.length} 条` : ""}），` +
          "每条写清「样本 + 得到的原始结果」。" +
          "AGENTS.md 第二十原则：一次失败只说明这一次失败。事故对照：xaga 把 add_key 的 EDQUOT " +
          "误判成 SELinux DENIED，只试了 skb / dgram 两条通道就否定了整条载荷投递通道。" +
          "如果真相只是「还没找到」，请把措辞改成「暂未找到方法（试过 X、Y）」并把 confidence 降为 probable —— " +
          "那是诚实陈述，可以直接写",
      );
    } else if (samples.some((s) => s.length < 6)) {
      errors.push("samples 里有条目太短（<6 字符）：必须写清「样本是什么 + 得到什么原始结果」");
    }
  } else if (samples.length > 0 && samples.some((s) => s.length < 6)) {
    errors.push("samples 里有条目太短（<6 字符），无法复核");
  }

  if (errors.length) {
    throw new AnchorRejected(errors.join("；"), "先调用 autonomy_recall 找 1~2 条相关旧锚点，再带上 links 重写");
  }

  const verifiedLinks = links.filter((id) => known.has(id));
  // 显式 id（导入 Markdown 时用）：保留原编号，否则 ANCHORS.md 里的 `→ A-002`
  // 与库里的 id 对不上，关联全断。只在 id 合法且不重复时采纳。
  const explicitId = String(draft.id ?? "").trim().toUpperCase();
  const usableExplicit = /^A-[A-Z0-9]+$/.test(explicitId) && !known.has(explicitId) ? explicitId : "";
  // 模块 5：与旧库的冲突。必须在 record 之前算（写盘后新条目自己也在库里，
  // associationsFor 会拿它跟自己比）；也必须在 append 之前算。
  // associationsFor 只读库；失败时不该阻断写入 —— 冲突提示是增值信息。
  const assocConflicts = (() => {
    try {
      return associationsFor(stateRoot, draft).conflicts.map((row) => row.id);

  // 再叠一层「同概念不同说法」：associationScore 里 fact 相似度是正向加权，
  // 越不像分越低，真正的矛盾反而进不来（见 factConflicts 注释）。
  try {
    const draftTitle = normalizeTitle(draft.title);
    const draftTriggers = new Set((triggers ?? []).map((t) => String(t).toLowerCase()));
    for (const row of loadAnchors(stateRoot)) {
      if (row.validUntil) continue;
      const sameTitle = draftTitle !== "" && draftTitle === normalizeTitle(row.title);
      const shared = (row.triggers ?? []).map((t) => String(t).toLowerCase()).filter((t) => draftTriggers.has(t));
      if (!sameTitle && shared.length < 2) continue;
      const similarity = factSimilarity(draft.fact, row.fact);
      const isConflict = sameTitle ? similarity < 0.85 : similarity < 0.3;
      if (isConflict && !assocConflicts.includes(row.id)) assocConflicts.push(row.id);
    }
  } catch { /* 冲突提示失败不该拦住写锚点 */ }
    } catch {
      return [];
    }
  })();

  // 锚点也走 bi-temporal（与假设记录同一套语义，A-096）：validFrom 是它开始成立的时间，
  // validUntil 是被推翻/替换的时间。**不删记录** —— 留着才能回答「那天这条说的是什么」，
  // 也让 recall 能通过 includeSuperseded 查历史。左闭右开。时间戳只取一次，避免
  // 同一秒内 createdAt 与 validFrom 差几毫秒（那种偏差事后无法解释）。
  const nowIso = new Date().toISOString();
  const record = {
    id: usableExplicit || null,
    title,
    fact,
    triggers: [...new Set(triggers)],
    links: verifiedLinks,
    domain: String(draft.domain ?? "general").toLowerCase(),
    kind,
    files: (draft.files ?? []).map(String),
    falsify,
    confidence,
    evidence: evidence || null,
    // 否定性断言留下试过的样本 —— 没有这一栏，三个月后没人知道当初试了几条通道。
    samples: samples.length ? samples : null,
    negativeClaim: negative || null,
    // 否定性断言的证据强度：3/n 上界。n<6 时它不是证明，只是"我试过几次"。
    // 读侧（state/kb/面板）据此标注「弱否定」，不要把它当已验证事实。
    sampleBound: negative ? negativeClaimBound(samples.length) : null,
    // 历史条目：断言「不行」但当初没记样本。带回这个标记，别让它装成合格结论。
    missingSamples: missingSamples || null,
    // 主动联想器（模块 5）：写入**成功**时也要回答「和哪几条旧锚点疑似冲突」。
    // 之前只有「写入被拒」才检测 —— 而被拒是异常，常态是成功；冲突痕迹不落盘，
    // 三个月后没人知道这条当时跟谁矛盾。（assocConflicts 在函数体前面算好。）
    conflicts: assocConflicts.length ? assocConflicts : null,
    pinned: Boolean(draft.pinned),
    source: draft.source ?? null,
    validFrom: nowIso,
    validUntil: null,
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  // id 分配与追加必须在锁内：`nextId(anchors)` 用的是函数开头那份快照，两个进程同时写
  // 会算出同一个 id（第 50 轮外部审查 F3 实测：4 个进程并发首写全部拿到 A-001，另一半
  // 反被 links 校验拒掉）。锁必须与 `mutateJsonl` 用同一把 —— 分片文件的锁在
  // `dir/.lock`，所以这里走 `withFileLock(file, …)` 而不是 `withLock(stateRoot, …)`
  // （后者锁的是 `stateRoot/.lock`，与整份改写的锁不同名，等于没锁）。
  withFileLock(anchorFile(stateRoot, record.domain), () => {
    const fresh = loadAnchors(stateRoot);
    record.id = usableExplicit || nextId(fresh);
    appendJsonl(anchorFile(stateRoot, record.domain), record);
  });
  // 批量导入时逐条 rebuildIndex 是 O(n²)（每条都重读全部锚点再重建倒排）。
  // 导入器传 skipIndex，最后统一重建一次。
  if (!options.skipIndex) rebuildIndex(stateRoot);
  // 「这次召回真被用上了」的硬信号：新锚点的 links 指向谁，谁就是被引用过。
  // 放在索引之后、事件之前 —— 统计是副产物，失败绝不能拦住写锚点（同 recall-hits 的取舍）。
  try {
    markRecallUsed(stateRoot, record.links ?? [], "anchor-write");
  } catch {
    /* 统计失败不该让写锚点失败 */
  }
  appendJsonl(at(stateRoot, LAYOUT.events), {
    ts: record.createdAt,
    type: "anchor/write",
    id: record.id,
    title: record.title,
    links: record.links,
  });
  return record;
}

/**
 * 同一概念只留一个锚点：合并 = 并触发器、并关联、追加 fact。
 *
 * ⚠ 这是**就地合并**，不是「追加新版本 + mergedInto」。
 * 2026-11-29 审查发现 `docs/design.md` 三处声称「追加写，不就地改写」「追加新版本 + 标记 mergedInto」，
 * 而 `mergedInto` 在整个代码库里一次都没出现过 —— 文档在描述一个不存在的实现。
 * 就地合并没有完整回滚能力（旧值只在 `history` 里留摘要，不留整条记录），
 * 但它必须能回答一个具体问题：**上个月我往这条里塞了什么、原来的置信度是什么**。
 * 所以每次合并往 `history` 追加一条变更摘要；想真正回滚需要版本表，不在当前范围内，
 * 而这句限制必须写在这里，否则下一个人会以为它有版本历史。
 */
export function mergeAnchor(stateRoot, id, patch) {
  const anchors = loadAnchors(stateRoot);
  const target = anchors.find((a) => a.id === id);
  if (!target) throw new AnchorRejected(`锚点不存在：${id}`);
  const shard = anchorFile(stateRoot, target.domain);
  const now = new Date().toISOString();
  const addedFact = String(patch.fact ?? "").trim();
  const addedTriggers = asList(patch.triggers);
  const addedLinks = asList(patch.links);
  const addedFiles = asList(patch.files);
  let merged = null;

  // 走 mutateJsonl：读在锁内。之前用 readJsonl + rewriteJsonl，读发生在锁外，
  // 与插件同时写锚点时会整份覆盖（A-DSH83）。
  mutateJsonl(shard, (rows) => {
    const index = rows.findIndex((row) => row.id === id);
    if (index < 0) throw new AnchorRejected(`锚点不存在：${id}`);
    const row = rows[index];
    // merge 的语义是「合并」，但旧实现无条件 `${row.fact}\n+ ${addedFact}`：
    // 同一段话再写一遍就重复一段（实测 A-032 的探针结论出现两遍）。
    // 完全重复或高度相似（≥0.85）就不追加 —— 只并 triggers/links/files。
    const already = addedFact === "" || row.fact.includes(addedFact) || factSimilarity(row.fact, addedFact) >= 0.85;
    const appendedFact = addedFact && !already ? `${row.fact}\n+ ${addedFact}` : row.fact;
    const history = Array.isArray(row.history) ? row.history : [];
    history.push({
      at: now,
      addedFact: addedFact && !already ? addedFact : null,
      // 被判定为重复而没有追加的，也要留痕：否则「我明明 merge 了，fact 怎么没变」无从解释。
      dedupedFact: addedFact && already ? addedFact : null,
      addedTriggers: addedTriggers.length ? addedTriggers : null,
      addedLinks: addedLinks.length ? addedLinks : null,
      addedFiles: addedFiles.length ? addedFiles : null,
      confidenceFrom: row.confidence ?? null,
      confidenceTo: patch.confidence ?? row.confidence ?? null,
    });
    merged = {
      ...row,
      fact: appendedFact,
      triggers: [...new Set([...(row.triggers ?? []), ...addedTriggers])],
      links: [...new Set([...(row.links ?? []), ...addedLinks])],
      files: [...new Set([...(row.files ?? []), ...addedFiles])],
      confidence: patch.confidence ?? row.confidence,
      history,
      updatedAt: now,
    };
    rows[index] = merged;
    return rows;
  });

  rebuildIndex(stateRoot);
  // 合并也是「用上了」：新增的 links 说明这条旧锚点被真接过一次。
  try {
    markRecallUsed(stateRoot, merged.links ?? [], "anchor-merge");
  } catch {
    /* 同上：统计失败不该拦住合并 */
  }
  return merged;
}

/**
 * 检索：触发词 + 文本层 + 图扩散，三路加权求和。
 *
 * 为什么不是「触发器命中 or 整串包含」两段式（2026-11-29 审查）：
 *   - 旧实现一旦触发器命中就**完全不看文本**，命中一个错的就再也出不来正确答案；
 *   - 退路要求整个查询串作为子串出现，而模型现编的问法几乎不可能是某个 fact 的连续子串，
 *     所以那条退路在真实问法下等于不存在（实测 10 个查询里有 1 个直接返回空）；
 *   - 少一个命中只是排序靠后，权重全给同分又会让「命中两个触发词」和「命中一个」不分上下。
 * 改成加权求和之后，分数是「有多少证据支持它相关」，而不是「哪条路先看到它」。
 *
 * 确定性：最后用 id 兜底排序。旧实现同分时按 Map 插入顺序（= 域文件遍历顺序），
 * 同一份数据换个写入顺序就换一个答案 —— 一个今天说 A、明天说 B 的记忆比没有记忆更糟。
 *
 * @param {string} stateRoot
 * @param {{query:string, domain?:string, limit?:number, hops?:number}} input
 */
/**
 * 锚点在 t 时刻是否成立：左闭右开，与假设记录的 bi-temporal 一致（A-096）。
 * validUntil 为空 = 还没被推翻。
 */
export function anchorValidAt(row, t = new Date()) {
  const at = new Date(t).getTime();
  if (Number.isNaN(at)) return true;
  const from = Date.parse(row?.validFrom ?? row?.createdAt ?? "");
  const until = row?.validUntil ? Date.parse(row.validUntil) : Number.POSITIVE_INFINITY;
  if (Number.isNaN(from)) return true;
  return at >= from && at < until;
}

/**
 * 回放：这条锚点在 t 时刻的 fact 是什么。
 *
 * 锚点的 fact 只增不改（mergeAnchor 把新事实以 "\n+ 片段" 追加），
 * 所以「那一天它说的是什么」= 当前 fact 去掉 t 之后追加过的那些片段。
 * 这是能算的：不需要另存整份快照，history 里每条 addedFact 都在。
 */
export function anchorFactAt(row, t) {
  const fact = String(row?.fact ?? "");
  const at = new Date(t).getTime();
  if (Number.isNaN(at)) return fact;
  const later = (Array.isArray(row?.history) ? row.history : [])
    .filter((h) => h?.addedFact && Date.parse(h.at ?? "") > at)
    .map((h) => `\n+ ${h.addedFact}`);
  let out = fact;
  for (const piece of later) if (out.endsWith(piece)) out = out.slice(0, -piece.length);
  return out;
}

/**
 * 推翻一条锚点：钉住区间右端，记录留在库里。
 *
 * 在这之前「这条不再成立」只有一条路 —— 删掉。删了就没人知道它说过什么、
 * 为什么被撤、撤的那天谁还在引用它。所以这里只标时间与理由，不删行。
 */
export function supersedeAnchor(stateRoot, id, resolution = {}) {
  const why = String(resolution.reason ?? "").trim();
  if (why.length < 12) throw new AnchorRejected("supersede 必须给 reason（≥12 字符）：说清这条为什么不再成立");
  const evidence = String(resolution.evidence ?? "").trim();
  const anchors = loadAnchors(stateRoot);
  const target = anchors.find((a) => a.id === id);
  if (!target) throw new AnchorRejected(`锚点不存在：${id}`);
  if (target.validUntil) throw new AnchorRejected(`锚点 ${id} 已于 ${target.validUntil} 失效，不得重复推翻`);
  const shard = anchorFile(stateRoot, target.domain);
  const now = new Date().toISOString();
  let out = null;
  mutateJsonl(shard, (rows) => {
    const index = rows.findIndex((row) => row.id === id);
    if (index < 0) throw new AnchorRejected(`锚点不存在：${id}`);
    // 锁内重查：上面那次是锁外快照，两个并发 supersede 都能通过它，
    // 后到的那个会把先到的 reason 覆盖掉、还不报错（第 50 轮外部审查 F7）。
    // 判据必须在「真正要写的那一刻」成立，快照只能用来提前给一句好读的错误。
    if (rows[index].validUntil) {
      throw new AnchorRejected(`锚点 ${id} 已于 ${rows[index].validUntil} 失效，不得重复推翻`);
    }
    out = {
      ...rows[index],
      validUntil: now,
      supersededAt: now,
      supersededReason: why,
      supersededEvidence: evidence || null,
      updatedAt: now,
    };
    rows[index] = out;
    return rows;
  });
  rebuildIndex(stateRoot);
  // 撤之前先看清会牵连谁：这些锚点仍指向一条已经失效的结论。
  // dependents 只放在返回值上，**不落盘** —— 它是当时那一刻的查询结果，
  // 写进记录会让「后来又被谁引用」永久失真。
  const deps = linkedFrom(stateRoot, id);
  return { ...out, dependents: deps.anchors.map((row) => row.id), dependentsCount: deps.count };
}

/**
 * 入边：谁引用了这条锚点。
 *
 * 锚点的 `links` 是**出边**（我依赖谁），所以「撤掉这条会牵连谁」在库里本来查不到 ——
 * 只能整库扫。这里补上反向查询。不建持久索引：锚点数量级几百，一次扫比维护索引
 * 与失效更省事（同 rebuildIndex 的判断）。
 */
export function linkedFrom(stateRoot, id) {
  const target = String(id ?? "").trim().toUpperCase();
  const anchors = loadAnchors(stateRoot);
  const rows = anchors
    .filter((row) => row.id !== target && Array.isArray(row.links) && row.links.includes(target))
    .map((row) => ({ id: row.id, title: row.title, kind: row.kind, domain: row.domain, validUntil: row.validUntil ?? null }));
  return { id: target, count: rows.length, anchors: rows };
}

export function recall(stateRoot, input) {
  const limit = Math.max(1, Math.min(20, Math.trunc(input.limit ?? 6)));
  const hops = Math.max(0, Math.min(2, Math.trunc(input.hops ?? 1)));
  const index = loadIndex(stateRoot);
  const anchorsAll = loadAnchors(stateRoot);
  // 已失效（validUntil 非空）的锚点默认不进检索池：留着是为了能查「那天它说的是什么」，
  // 但继续拿它当依据，就是把撤掉的结论当现行结论用。要查历史就显式 includeSuperseded。
  const anchors = input.includeSuperseded ? anchorsAll : anchorsAll.filter((row) => !row.validUntil);
  const byId = new Map(anchors.map((a) => [a.id, a]));

  const query = String(input.query ?? "").toLowerCase().trim();
  /**
   * 候选词：英文/数字 token（≥2 字符）+ 中文 2-gram 滑窗。
   * 中文没有空格，整句当一个 token 会让「自锁」永远匹配不到「锁死」。
   * 2-gram 不解决同义，但它解决「换一种说法就一条都取不到」—— 实测那是更常见的失败。
   */
  const latin = query.split(/[^a-z0-9_]+/).filter((t) => t.length >= 2);
  const cjk = [];
  for (const run of query.match(/[\u4e00-\u9fff]+/g) ?? []) {
    if (run.length <= 2) { cjk.push(run); continue; }
    for (let i = 0; i + 2 <= run.length; i += 1) cjk.push(run.slice(i, i + 2));
  }
  const terms = [...new Set([...latin, ...cjk])];

  /** @type {Map<string,{score:number, why:Set<string>}>} */
  const hits = new Map();
  const add = (id, weight, why) => {
    const prev = hits.get(id) ?? { score: 0, why: new Set() };
    prev.score += weight;
    prev.why.add(why);
    hits.set(id, prev);
  };

  for (const term of terms) {
    const ids = index.byTerm?.[term];
    if (ids) for (const id of ids) add(id, 1.0, `trigger:${term}`);
  }

  // 文本层：触发器是人手写的，问法是模型现编的。权重低于触发器，但**始终参与**。
  if (terms.length) {
    for (const anchor of anchors) {
      const title = String(anchor.title ?? "").toLowerCase();
      const fact = String(anchor.fact ?? "").toLowerCase();
      let weight = 0;
      let signals = 0;
      for (const term of terms) {
        if (title.includes(term)) { weight += 0.35; signals += 1; }
        else if (fact.includes(term)) { weight += 0.15; signals += 1; }
      }
      if (weight > 0) add(anchor.id, Math.min(weight, 1.5), `text:${signals}项`);
    }
  }

  // 图扩散：命中的邻居拿基准分的四成，隔两跳拿一成五。
  //
  // 每一跳**先收集全部入边再统一写分**，而不是边走边写。
  // 旧实现是边走边写 + 「已被激活过就跳过」，于是同一个邻居只有**第一个到达的边**算数，
  // 扩散分取决于 frontier 的遍历顺序（= Map 插入顺序）。实测：同一份数据、相反的写入顺序，
  // 中心锚点分别拿到 1.40 与 0.54 —— 差了 2.6 倍，而两条路径的 base 分别是 3.5 和 1.35。
  // 取该跳内所有入边的**最大 base**：语义是「最近的相关来源有多强」，且与顺序无关。
  let frontier = [...hits.keys()];
  for (let hop = 1; hop <= hops; hop += 1) {
    const arrivals = new Map();
    for (const id of frontier) {
      const base = hits.get(id)?.score ?? 0;
      for (const neighbor of index.neighbors?.[id] ?? []) {
        if (neighbor === id) continue;
        const prev = arrivals.get(neighbor);
        if (prev === undefined || base > prev) arrivals.set(neighbor, base);
      }
    }
    if (arrivals.size === 0) break;
    for (const [neighbor, base] of arrivals) {
      add(neighbor, base * (hop === 1 ? 0.4 : 0.15), `hop${hop}`);
    }
    frontier = [...arrivals.keys()];
  }

  const rows = [...hits.entries()]
    .map(([id, meta]) => {
      const anchor = byId.get(id);
      if (!anchor) return null;
      const domainFactor = input.domain && anchor.domain !== String(input.domain).toLowerCase() ? 0.5 : 1;
      return { ...anchor, _score: Number((meta.score * domainFactor).toFixed(4)), _why: [...meta.why].sort() };
    })
    .filter(Boolean)
    .sort((a, b) =>
      // 先按 4 位小数的整数比较：图扩散是浮点累加，同样的分数在不同遍历顺序下
      // 会差最后几位，直接比浮点会让「同一份数据」给出不同排序。
      Math.round(b._score * 1e4) - Math.round(a._score * 1e4) ||
      b._why.length - a._why.length ||
      // 兜底用**标题**而不是 id：id 是按写入顺序发的，换个写入顺序同一组标题会拿到不同 id，
      // 于是「同一份数据、同一个查询」给出不同答案。一个今天说 A、明天说 B 的记忆比没有记忆更糟。
      String(a.title).localeCompare(String(b.title)))
    .slice(0, limit);

  return { rows, scanned: anchors.length, indexed: Object.keys(index.byTerm ?? {}).length };
}

/** 一致性检查：返回同域内"触发词共享但 fact 明确矛盾"的锚点对。 */
export function consistency(stateRoot) {
  // 已推翻的锚点不该再参与「谁跟谁矛盾」的统计：它已经不是当前信念，
  // 拿它去指认别人矛盾，会让人以为存在一个不存在的分歧（第 47 轮补的第 5 处）。
  const anchors = loadAnchors(stateRoot).filter((row) => !row.validUntil);
  const pairs = [];
  for (let i = 0; i < anchors.length; i += 1) {
    for (let j = i + 1; j < anchors.length; j += 1) {
      const a = anchors[i];
      const b = anchors[j];
      const score = associationScore(a, b);
      if (score.score >= 0.5 && score.sharedTriggers.length > 0) {
        pairs.push({ a: a.id, b: b.id, score: score.score, shared: score.sharedTriggers, titles: [a.title, b.title] });
      }
    }
  }
  pairs.sort((x, y) => y.score - x.score);
  return pairs.slice(0, 20);
}

/** 导出成 Markdown（面板与人工 review 用）。 */
export function renderAnchorsMarkdown(stateRoot) {
  const anchors = loadAnchors(stateRoot);
  const lines = [`# 锚点网络（${anchors.length} 条）`, ""];
  const byDomain = new Map();
  for (const anchor of anchors) {
    const list = byDomain.get(anchor.domain) ?? [];
    list.push(anchor);
    byDomain.set(anchor.domain, list);
  }
  for (const [domain, list] of [...byDomain.entries()].sort()) {
    lines.push(`## ${domain}`, "");
    for (const anchor of list.sort((a, b) => a.id.localeCompare(b.id))) {
      lines.push(`### ${anchor.id} ${anchor.title}`);
      lines.push(`- 触发词：${(anchor.triggers ?? []).join(" / ")}`);
      lines.push(`- 事实：${String(anchor.fact ?? "").replace(/\n/g, " ")}`);
      lines.push(`- 关联锚点：${(anchor.links ?? []).join(", ") || "（无）"}`);
      lines.push(`- 文件：${(anchor.files ?? []).join(" | ") || "（无）"}`);
      lines.push(`- 反证条件：${anchor.falsify}`);
      lines.push(`- 置信度：${anchor.confidence}｜类型：${anchor.kind}`);
      lines.push("");
    }
  }
  const md = lines.join("\n");
  writeAtomic(at(stateRoot, LAYOUT.kb, "ANCHORS.generated.md"), md);
  return { count: anchors.length, path: at(stateRoot, LAYOUT.kb, "ANCHORS.generated.md") };
}
