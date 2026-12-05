/**
 * 验证闸门 + 待证伪假设状态机。
 *
 * 核心不变量：**只要存在 open 的待证伪假设，就不允许继续推进。**
 * 这条不变量专门对付 xaga 项目的三种事故：
 *  - "我没找到方法" → "这条路不成立"（把 EDQUOT 当 SELinux DENIED，否定整条投递通道）
 *  - 一次失败否定一个能力（只试 2 种通道就否掉第 3 种）
 *  - 工具链假象当事实（keyctl_read 小 buffer 读全 0 / grep -E 竖线被拆坏 / toybox ls segfault）
 *
 * 关闸只有三条路，缺一不可：
 *  a) 拿到**对照证据**（同一能力换个样本/换条路成功）→ refuted（假设被证伪）
 *  b) 拿到**独立确认**（第二个来源也复现该失败）→ confirmed（假设成立，转成 trap 锚点）
 *  c) 显式放弃并写清代价 → abandoned（仍然要写下来，不许静默消失）
 */

import crypto from "node:crypto";
import { LAYOUT, appendJsonl, at, mutateJsonl, readJsonl, trimArchiveUnlocked } from "./store.js";
// Rule of three 的上界计算放在 anchors.js（锚点写入时也要用它标 sampleBound），
// 这里只借用同一个实现 —— 判据只允许有一份。
import { negativeClaimBound } from "./anchors.js";
import { OUTCOME, canonicalToolName, commandDigest, isIrreversible } from "./judge.js";
import { stripHostCwdPrefix } from "./redact.js";

const OPEN = "open";

/** 失败指纹：让"同一次失败重复出现"能聚合成一条，而不是刷屏。 */
export function fingerprint(execution, outcome, signals, text) {
  const name = String(execution?.name ?? "");
  const args = execution?.arguments ?? {};
  const command = [args.command, args.cmd, args.code, args.path, args.file_path, args.query]
    .filter((value) => typeof value === "string")
    .join(" ")
    .slice(0, 400);
  const normalized = command
    .replace(/\d+/g, "#")
    .replace(/\s+/g, " ")
    .trim();
  const digest = crypto.createHash("sha1").update(`${name}|${normalized}|${outcome}|${signals.join(",")}`).digest("hex");
  return digest.slice(0, 12);
}

/** 这些工具不算"推进"，可以在有未决假设时继续使用 —— 否则模型连自救都做不到。 */
const EXEMPT_PREFIX = "autonomy_";
const EXEMPT_READONLY = new Set([
  "read",
  "glob",
  "grep",
  "web_search",
  "web_fetch",
  "research",
  "route_task",
  "read_reference",
  "case_status",
  "list_agents",
  "job_list",
  "job_output",
  "session_search",
]);

export function isExempt(toolName) {
  const raw = String(toolName ?? "");
  if (raw.startsWith(EXEMPT_PREFIX)) return true;
  // 真机工具名带 ops_ 前缀（ops_grep / ops_glob / ops_inspect_local_file…）。
  // 只按硬名单查会把它们全判成"名单外的推进型工具"——同样是只读，换个名字就不认了。
  return EXEMPT_READONLY.has(raw) || EXEMPT_READONLY.has(canonicalToolName(raw));
}

/**
 * 读取未决假设。
 *
 * **按会话隔离**（F9）。曾经的实现是把所有会话的假设混在一个 pending.jsonl 里当全局
 * 闸门状态用 —— 结果是 A 会话的一个失败把 B、C、D 会话一起拦死。2026-11-28 的真宿主
 * 事故里，这个设计让"一个会话的失败"升级成"整个 profile 不可用"，用户其他对话里也
 * 全是工具报错。假设是**会话内的推理状态**，不是 profile 级配置，必须隔离。
 *
 * sessionId 为 null 的历史记录不再参与任何会话的判定（它们仍在文件里、面板可见），
 * 这只是"升级后旧账不再拦人"，不是丢弃证据。
 */
export function loadPending(stateRoot, { includeClosed = false, sessionId } = {}) {
  const { rows } = readJsonl(at(stateRoot, LAYOUT.pending));
  return rows.filter((row) => {
    if (!includeClosed && row.status !== OPEN) return false;
    // 三种调用形态必须区分开，混在一起就会把「看全量」和「只能看自己」弄反：
    //   undefined —— 调用方**不在会话语境里**（CLI、面板、测试、统计）：看全量
    //   null      —— 调用方**是某个会话但拿不到身份**：只认无归属的记录
    //   string    —— 调用方知道自己是哪个会话：严格匹配
    // 2026-11-29 的事故：默认值曾经写死成 `sessionId = null`，于是 CLI / 面板 / 测试
    // 全都走 null 分支、把每一条带 sessionId 的记录都过滤掉 —— 文件里明明有一条
    // H-001，loadPending 却返回 0 条，s1/s2/s7 的「假设一条都没有」全部由此而来。
    // （诊断记录：pending.jsonl 行数 = 1，loadPending 条数 = 0。）
    if (sessionId === undefined) return true;
    if (sessionId === null) return !row.sessionId;
    return row.sessionId === sessionId;
  });
}

/**
 * 记录一次失败，返回 {record, created, occurrences}。
 * 同指纹且 open → 只累加 occurrences 与证据，不新建。
 */
export function recordFailure(stateRoot, input) {
  const { execution, outcome, signals, text, sessionId, maxOpen = Infinity } = input;
  const fp = fingerprint(execution, outcome, signals, text);
  const pendingFile = at(stateRoot, LAYOUT.pending);

  // 整段「读 → 找同指纹 → 累加」必须在锁内完成。真宿主里插件与 CLI 会同时碰这个文件
  // （插件在 tools/result 里记失败，用户可能在另一个终端跑 resolve），
  // 读放在锁外时两边各自基于旧快照写回，一方的累加会被另一方整份覆盖 ——
  // test/concurrency.test.mjs 第 3 段实测到这种丢更新：一方标记从 10 条掉到 0 条。
  let existing = null;
  let openHypotheses = 0;
  // snapshot 是锁内那一刻的全量。新建分支要用它算下一个 id（maxId），
  // 所以必须提到外面 —— 第一版忘了提，`rows` 出了回调就没了作用域，
  // 于是每次新建都抛 ReferenceError 被上层吞掉，症状是「一条假设都不产生」。
  // `node --check` 查不出这种错（它只查语法），只有跑测试才会红。
  let snapshot = [];
  mutateJsonl(pendingFile, (rows) => {
    snapshot = rows;
    existing = rows.find((row) => row.status === OPEN && row.fp === fp) ?? null;
    openHypotheses = rows.filter((row) => row.status === OPEN && (!sessionId || row.sessionId === sessionId)).length;
    if (!existing) return null;
    existing.occurrences = (existing.occurrences ?? 1) + 1;
    existing.lastSeen = new Date().toISOString();
    existing.evidence = [...(existing.evidence ?? []), { ts: existing.lastSeen, outcome, signals, head: head(text, 400) }].slice(-8);
    return rows;
  });

  if (existing) {
    return { record: existing, created: false, occurrences: existing.occurrences, suppressed: false };
  }

  // F3：maxOpen 只判不封 → open 无上限增长（真宿主里从 3 涨到 18）。
  // 现在到了上限就不再新建，只把"又发生了一次同类事故"记进 gates，让面板看得见
  // suppressed 的条数。超过上限还继续新建，等于把闸门本身变成了失败源。
  // openHypotheses 已在上面的锁内算出（同一个全量快照），这里直接用，避免第二遍读文件
  // 又读到不同的快照（那正是丢更新的来源之一）。
  if (openHypotheses >= maxOpen) {
    appendJsonl(at(stateRoot, LAYOUT.gates), {
      ts: new Date().toISOString(),
      kind: "suppressed",
      tool: String(execution?.name ?? ""),
      callId: execution?.callId ?? null,
      outcome,
      signals,
      // 记上说这话的是哪个会话：上限撞了几次，只有分了会话才说得清 ——
      // 否则一个会话的噪声会让另一个会话看起来也很糟。
      sessionId: sessionId ?? null,
      openHypotheses,
      maxOpen,
      head: head(text, 200),
    });
    return { record: null, created: false, occurrences: 0, suppressed: true, openHypotheses };
  }

  // 新建也必须整段在锁内：`snapshot` 是第一次 mutateJsonl 那一刻的全量快照，
  // 两个进程各自基于它算 maxId 就会生成同一个 H-00x（第 50 轮外部审查 F2 实测：
  // 8 个进程并发首建，全部拿到 H-001）。所以「重读 → 算 id → push」合并成一次锁内改写。
  const now = new Date().toISOString();
  let created = null;
  mutateJsonl(pendingFile, (rows) => {
    const racer = rows.find((row) => row.status === OPEN && row.fp === fp) ?? null;
    if (racer) {
      // 两次加锁之间别人建了同指纹假设：并入它，不再新建 —— 否则同一次失败会留下两条假设，
      // 面板上看起来像「这类错误发生了两次」。
      racer.occurrences = (racer.occurrences ?? 1) + 1;
      racer.lastSeen = new Date().toISOString();
      racer.evidence = [
        ...(racer.evidence ?? []),
        { ts: racer.lastSeen, outcome, signals, head: head(text, 400) },
      ].slice(-8);
      created = { record: racer, created: false, occurrences: racer.occurrences, suppressed: false };
      return rows;
    }
    const maxId = rows.reduce((max, row) => {
      const match = /^H-(\d+)$/.exec(row.id ?? "");
      return match ? Math.max(max, Number(match[1])) : max;
    }, 0);
    const record = {
      id: `H-${String(maxId + 1).padStart(3, "0")}`,
      fp,
      status: OPEN,
      createdAt: now,
      lastSeen: now,
      // bi-temporal 的第一个时间戳：这条判断「从什么时候开始成立」。
      // 与 createdAt 同值不是冗余 —— createdAt 是"记录被写下来的那一刻"，
      // validFrom 是"这个判断覆盖的时间区间起点"。将来若支持回填/导入历史记录，
      // 两者会分开（导入一条三天前的失败，createdAt 是今天、validFrom 是三天前）。
      validFrom: now,
      // 关闭时写，见 resolveHypothesis。null = 现在还成立（区间右端敞开）。
      validUntil: null,
      occurrences: 1,
      sessionId: sessionId ?? null,
      // 记下 callId：面板、KPI 与 L2 证据链都要靠它把"一次调用"和"一条结论"对上。
      callId: execution?.callId ?? null,
      tool: String(execution?.name ?? ""),
      args: summarizeArgs(execution?.arguments),
      outcome,
      signals,
      head: head(text, 800),
      // 待证伪假设的默认形式：单次失败只允许推出"这一次失败了"，
      // 不允许推出"这个能力不存在"。措辞被写死在这个模板里，防止模型自己放大。
      hypothesis: `本次 ${execution?.name ?? "工具"} 调用以 ${outcome} 结束（信号：${signals.join(",")}）。待证伪：这是「参数/环境/工具链」问题，还是「能力本身不存在」？`,
      mustTest: [
        "换 ≥3 个不同样本/参数重试同一能力（记录每次原始错误）",
        "找一条独立的对照路径看同一现象是否复现",
        "确认是不是工具链假象（输出为空/全 0/被截断 ≠ 结果为空）",
      ],
      evidence: [{ ts: new Date().toISOString(), outcome, signals, head: head(text, 400) }],
      resolution: null,
    };
    rows.push(record);
    created = { record, created: true, occurrences: 1 };
    return rows;
  });

  if (!created) return { record: null, created: false, occurrences: 0 };
  appendJsonl(at(stateRoot, LAYOUT.events), {
    ts: created.record.createdAt,
    type: "hypothesis/open",
    id: created.record.id,
    tool: created.record.tool,
    outcome,
    signals,
  });
  return created;
}

/**
 * 关闭一条假设。
 * @param {'refuted'|'confirmed'|'abandoned'} verdict
 * @param {{evidence:string, note?:string}} resolution
 */
/** 关闭假设时带的样本清单：只留「写清样本 + 结果」的条目（≥6 字符），短于这个长度无法复核。 */
function asSampleList(value) {
  if (!Array.isArray(value)) return [];
  return value.map((item) => String(item ?? "").trim()).filter((item) => item.length >= 6);
}

export function resolveHypothesis(stateRoot, id, verdict, resolution) {
  if (!["refuted", "confirmed", "abandoned"].includes(verdict)) {
    throw new Error(`verdict 非法：${verdict}`);
  }
  const evidence = String(resolution?.evidence ?? "").trim();
  if (evidence.length < 12) {
    throw new Error("必须给出 evidence（≥12 字符）：哪一条观测支持这个结论？没有证据的关闭等于掩埋");
  }
  // confirmed 断言的是「这个能力真的不存在」。Rule of three：n 次零失败时 95% 上界 ≈ 3/n，
  // 所以 n=3 的上界是 100% —— 那不是证据，是「我只试了三次」。
  // 只要求 evidence ≥12 字符是数量级不够的：一句话就能把一条通道永久否掉。
  // 存量数据不受影响（这只拦新关闭）；triage 永不自动判 confirmed，也不受影响。
  const closeSamples = asSampleList(resolution?.samples);

  // 关闭也是「读 → 校验当前状态 → 改」：校验必须看到锁内的最新状态，
  // 否则两个 resolve 同时跑时，第二个会基于旧快照把第一个的关闭结果覆盖掉（假设重新变成 open）。
  let target = null;
  mutateJsonl(at(stateRoot, LAYOUT.pending), (rows) => {
    target = rows.find((row) => row.id === id) ?? null;
    if (!target) throw new Error(`假设不存在：${id}`);
    if (target.status !== OPEN) throw new Error(`假设 ${id} 已关闭（${target.status}），不得重复关闭`);
    if (verdict === "confirmed" && closeSamples.length < 6) {
      throw new Error(
        `confirmed 断言的是「这个能力真的不可用」，需要 ≥6 个独立样本（3/n 上界 ≤50%），当前 ${closeSamples.length} 个。` +
          "只试了几次就确认「做不到」，正是 AGENTS.md 第二十原则那条事故（probe_offset 试了 0xf8 " +
          "就断言内核拒绝函数内偏移，实际 0x00~0x80 全部可用）。" +
          "两条出路：① 如果真相是「暂时没找到方法」，用 verdict=abandoned 并把代价写进 evidence；" +
          "② 要确认就补 samples —— 每个写清「样本是什么 + 得到什么原始结果」，至少 6 条。",
      );
    }    const at = new Date().toISOString();
    target.status = verdict;
    // bi-temporal 的第二个时间戳：这个判断「到什么时候为止成立」。
    // 关键取舍：关闭**不是删除**，是把区间右端钉住 —— 记录继续留在库里，
    // 但不再算进"当前未决"。这样以后回看某天发生了什么，还查得到
    // "那条假设在 11-28 14:00 到 11-29 21:50 之间是成立的，之后被判否"。
    // 老记录（此字段引入前写的）没有 validFrom，读取侧用 createdAt 兜底，不做批量改写。
    target.validUntil = at;
    target.validFrom = target.validFrom ?? target.createdAt ?? at;
    target.resolution = {
      evidence,
      note: String(resolution?.note ?? ""),
      at,
      // 关闭时的证据强度：confirmed 的 n 与 3/n 上界，refuted/abandoned 记样本数便于复盘。
      bound: verdict === "confirmed" || closeSamples.length ? negativeClaimBound(closeSamples.length) : null,
      samples: closeSamples.length ? closeSamples : null,
    };
    return rows;
  });
  appendJsonl(at(stateRoot, LAYOUT.events), {
    ts: target.resolution.at,
    type: "hypothesis/close",
    id,
    verdict,
    evidence: evidence.slice(0, 400),
  });
  return target;
}

/**
 * 改判一条已关闭的假设（只允许 abandoned → refuted / confirmed）。
 *
 * 为什么必须留这条通道：abandoned 的语义是「先放下」，但它会被当成结论用 ——
 * "那个工具不行"、"这种操作做不到"，于是第二次、第三次都绕开它。
 * `abandonedReview()` 找出来的正是这种错账（实测 36 条 abandoned 里 22 条
 * 「放弃之后同一工具又成功过几百次」）。如果机制不允许改判，错账只能越留越像事实。
 *
 * 与 `resolveHypothesis` 的分工：那个是首次关闭（open → 终态），这个是改判（终态 → 终态）。
 * 因此三条硬约束：
 *   ① 只从 abandoned 改出 —— 不允许把 refuted/confirmed 再翻回去（防来回翻烙饼）
 *   ② 必须给 evidence + reason —— 改判比首次关闭更需要交代凭什么
 *   ③ 必须写 history —— 原来的 resolution 不删，改判是追加，不是覆盖
 * validFrom/validUntil 保持原值不动：那是「这条假设什么时候成立过」的客观事实，
 * 改判改变的是「我们现在怎么看它」，两者不能互相涂抹。
 */
export function reopenHypothesis(stateRoot, id, verdict, resolution) {
  if (!["refuted", "confirmed"].includes(verdict)) {
    throw new Error(`改判目标只能是 refuted / confirmed（abandoned 不是终点结论）：${verdict}`);
  }
  const evidence = String(resolution?.evidence ?? "").trim();
  if (evidence.length < 12) throw new Error("必须给出 evidence（≥12 字符）：改判比首次关闭更需要证据");
  const reason = String(resolution?.reason ?? "").trim();
  if (reason.length < 12) throw new Error("必须给出 reason（≥12 字符）：说明当初那条 abandoned 错在哪");
  // 改判成 confirmed（"能力真的坏了"）和首次确认一样要样本：改判通常比首次更重要，
  // 因为它推翻的是一条已经影响了后续决策的结论。
  const reopenSamples = asSampleList(resolution?.samples);

  let target = null;
  mutateJsonl(at(stateRoot, LAYOUT.pending), (rows) => {
    target = rows.find((row) => row.id === id) ?? null;
    if (!target) throw new Error(`假设不存在：${id}`);
    if (target.status !== "abandoned") {
      throw new Error(`只能改判 abandoned，当前是 ${target.status}（要重新打开先 reopen 再说）`);
    }
    if (verdict === "confirmed" && reopenSamples.length < 6) {
      throw new Error(
        `改判成 confirmed 需要 ≥6 个独立样本（3/n 上界 ≤50%），当前 ${reopenSamples.length} 个。` +
          "「我原来错了」和「它真的不行」是两件事，后者要更多次独立观测。",
      );
    }    const at = new Date().toISOString();
    target.history = [
      ...(target.history ?? []),
      {
        at,
        from: target.status,
        to: verdict,
        evidence: evidence.slice(0, 400),
        reason: reason.slice(0, 400),
        previousResolution: target.resolution ?? null,
      },
    ];
    target.status = verdict;
    target.reopenedAt = at;
    target.resolution = {
      evidence,
      note: String(resolution?.note ?? ""),
      at,
      reopened: true,
      bound: reopenSamples.length ? negativeClaimBound(reopenSamples.length) : null,
      samples: reopenSamples.length ? reopenSamples : null,
    };
    return rows;
  });
  appendJsonl(at(stateRoot, LAYOUT.events), {
    ts: target.reopenedAt,
    type: "hypothesis/reopen",
    id,
    verdict,
    evidence: evidence.slice(0, 400),
  });
  return target;
}

/**
 * 一条假设的时间区间。
 *
 * 外部先例：Zep/Graphiti 的 bi-temporal 模型区分「事件发生的时间」(valid time) 与
 * 「系统知道这件事的时间」(transaction time)。本项目此前只有后者（createdAt/updatedAt），
 * 于是"这条假设什么时候成立"只能靠猜 status。补上 validFrom/validUntil 后，
 * 「11-28 那天它成立过吗」变成一个可以直接算的问题。
 *
 * 兼容：字段引入前写下的老记录没有 validFrom，用 createdAt 兜底；没有 validUntil 的
 * 非 open 记录，用 resolution.at 兜底 —— 读取侧兼容，不批量改写历史文件。
 */
export function validityOf(row) {
  const from = row?.validFrom ?? row?.createdAt ?? null;
  const until = row?.validUntil ?? row?.resolution?.at ?? null;
  return { from, until, open: !!from && !until };
}

/** 这条判断在时刻 t 是否成立（左闭右开：区间右端那一刻已不成立）。 */
export function isValidAt(row, t = new Date()) {
  const { from, until } = validityOf(row);
  if (!from) return false;
  const at = t instanceof Date ? t.getTime() : new Date(t).getTime();
  if (Number.isNaN(at)) return false;
  const start = new Date(from).getTime();
  if (Number.isNaN(start) || at < start) return false;
  if (!until) return true;
  const end = new Date(until).getTime();
  if (Number.isNaN(end)) return true;
  return at < end;
}

/** 「挂了多久」：open 算到现在，已关闭算到右端。给面板和 CLI 用。 */
export function validitySpan(row, now = new Date()) {
  const { from, until } = validityOf(row);
  if (!from) return null;
  const start = new Date(from).getTime();
  const end = until ? new Date(until).getTime() : (now instanceof Date ? now : new Date(now)).getTime();
  if (Number.isNaN(start) || Number.isNaN(end)) return null;
  return Math.max(0, end - start);
}

/**
 * 闸门决策。
 *
 * 设计经受过一次真实的反噬（2026-11-28，真宿主）：初版语义是「有 ≥1 条 open 假设就
 * cancel 一切非豁免调用」，结果把整个 profile 锁死 —— 唯一能降 open 的 autonomy_resolve
 * 因注册失败不存在，而被 cancel 的调用又被记成新假设，open 从 3 涨到 18，用户其他对话
 * 一起报错。教训写死在这段代码的语义里：
 *
 *   拦「推进世界」，不拦「看清世界」；默认放行，只在能说清"为什么这次一定不产生新信息"时拦。
 *
 * @returns {{kind:'allow'} | {kind:'cancel', reason:string, displayReason:object}}
 */

/**
 * 同一形状（同工具 + 同命令）此前被拦过几次。
 *
 * 用 commandDigest 而不是整份 arguments：gates 行里只落了 command 摘要，
 * 拿不到完整形状；而"同一条命令"正是这条拦截唯一关心的粒度。
 */
function priorCancels(stateRoot, execution) {
  const name = String(execution?.name ?? "");
  const digest = commandDigest(execution);
  if (!digest) return 0;
  const { rows } = readJsonl(at(stateRoot, LAYOUT.gates));
  let hits = 0;
  for (const row of rows) {
    if (row.kind !== "cancel") continue;
    if (String(row.tool ?? "") !== name) continue;
    if (String(row.command ?? "") !== digest) continue;
    hits += 1;
  }
  return hits;
}

export function gateDecision(stateRoot, execution, options = {}) {
  if (!options.enabled) return { kind: "allow" };
  const name = String(execution?.name ?? "");
  if (isExempt(name)) return { kind: "allow" };

  // F4：只读/取证型工具**永远**放行，包括 hard 状态。
  // 真宿主事故里 hard 之后连 acp_status/skill/toolbox 都被拦，模型连自救的工具都拿不到；
  // 而闸门的目的从来不是阻止观测。这一条必须写在 hard 判定之前。
  if (isObservational(name)) return { kind: "allow" };

  const sessionId = options.sessionId ?? sessionIdOf(execution);
  const open = loadPending(stateRoot, { sessionId });
  if (open.length === 0) return { kind: "allow" };

  const worst = open.reduce((acc, row) => ((row.occurrences ?? 1) > (acc.occurrences ?? 1) ? row : acc), open[0]);
  const hard = (worst.occurrences ?? 1) >= (options.hardAfter ?? 3) || open.length >= (options.maxOpen ?? 3);

  // 唯一不容商量的拦截：不可逆操作 + 有未决假设。写磁盘/刷机/推生产之前，
  // 至少得先承认"我手上还有没解释的现象"。
  if (isIrreversible(execution)) {
    return cancelDecision(open, `${blockedList(open)}。这次调用被判定为**不可逆**：` +
      `在未决假设关闭之前执行它，等于用一个没解释清楚的状态去改写不可逆的东西。`);
  }

  // hard 之后只拦「重复同一件事」—— 那确实不产生新信息。
  //
  // 这里曾经按「同工具名」拦，在真宿主上直接变成功能坏掉：一次 `npm run verify`
  // 失败，就让之后所有 pwsh 调用（连 `echo ok`、连 `node --check`）一起被拦，
  // 用户看到的是「命令全部 abort」；而被拦的调用又喂大 open —— 正反馈自锁。
  // 工具名这个粒度太粗：同一个 pwsh 既能跑测试，也能查文件，也能自救。
  //
  // 正确粒度是**调用形状**：同工具 + 同参数（数字归一化）。换命令、换参数、换路径一律放行。
  const invocation = invocationKey(name, execution?.arguments);
  if (hard && open.some((row) => invocationKey(row.tool, row.args) === invocation)) {
    // 自适应降噪（缺口⑥ 的后半条）：同一个形状已经拦过 N 次，再来还是这条命令、
    // 还是没证据 —— 继续拦只是把工具链变成哑巴。放行并写一笔 level，让审计里看得见
    // "这里拦过、后来自己走了"，而不是靠人反复撞墙才发现。
    const blockedBefore = priorCancels(stateRoot, execution);
    if (blockedBefore >= (options.noiseAfter ?? 2)) {
      return {
        kind: "level",
        level: "L0",
        reason:
          `${blockedList(open)}。**但这条命令已经被拦过 ${blockedBefore} 次**，仍然没有新证据：` +
          `继续拦只会让你连试都试不了。这次放行，参数请自行确认 —— 真要推进，先拿证据关闭假设。`,
        displayReason: {
          en: `Gate: same command already blocked ${blockedBefore}x, letting it through once.`,
          zh: `闸门：同一条命令已拦过 ${blockedBefore} 次，这次放行一次。`,
        },
      };
    }
    return cancelDecision(open, `${blockedList(open)}。这次调用和 ${name} 上一条未解释的失败是**同一条命令**：` +
      `原样再跑一次不会产生新信息。改一个参数、换一条路径，或者先给出证据关闭假设。`);
  }

  return { kind: "allow" };
}

/**
 * 调用的「形状」：同工具 + 同参数（数字归一化）。
 *
 * 只用于一个判断：这次调用是不是在**原样重复**一条已经失败过的调用。
 * 数字归一化是因为 `--limit 20` / `--limit 50` 属于同一个实验的两个样本，
 * 而 `sleep 30` 和 `sleep 3000` 也不该被当成"新信息"。宁可把两个样本算成一次
 * （漏拦），也不要把不同的事算成同一件（误拦把工具全废掉）。
 */
function invocationKey(name, args) {
  let shape = "";
  try {
    shape = JSON.stringify(args ?? {});
  } catch {
    shape = String(args ?? "");
  }
  return `${String(name ?? "")}#${shape.replace(/\d+/g, "#").replace(/\s+/g, " ").slice(0, 400)}`;
}

export function sessionIdOf(execution) {
  // 与 lib/index.js 的 sessionIdOf 保持同一套候选顺序：真宿主上会话 id 的具体位置
  // 尚未在插件侧确证（.state/session-probe.json 会落盘真实形状），这里只是兜底。
  const session = execution?.agent?.session;
  return (
    session?.id ??
    session?.header?.id ??
    session?.header?.sessionId ??
    session?.sessionId ??
    execution?.agent?.sessionId ??
    execution?.sessionId ??
    null
  );
}

function blockedList(open) {
  const list = open
    .slice(0, 4)
    .map((row) => `${row.id} [${row.tool}/${row.outcome}] ${row.signals.join(",") || "no-signal"}`)
    .join("；");
  return `有 ${open.length} 条未关闭的待证伪假设 —— ${list}`;
}

function cancelDecision(open, detail) {
  return {
    kind: "cancel",
    reason:
      `${detail}` +
      `先取证：用 autonomy_state 看详情、autonomy_scan 看失败模式，拿到证据后用 autonomy_resolve 关闭` +
      `（refuted/confirmed/abandoned）。只读工具（read/grep/web_search/toolbox/skill 等）不受拦截，可随时用来自救。`,
    displayReason: {
      en: `Gate: ${open.length} unresolved falsifiable hypothesis(es). Resolve with evidence, or take a different path.`,
      zh: `闸门：${open.length} 条未决待证伪假设 —— 先给证据关闭，或换路径`,
    },
  };
}

/**
 * 观测型工具：只读、取证、不改变世界。
 *
 * 它们在 gateDecision 里**无条件**放行（F4）。曾经的实现只在 `!hard` 时放行，
 * 结果硬拦之后连 `acp_status` / `skill` / `toolbox` 都进不去 —— 闸门把自救工具一起锁了。
 * 拦「推进世界」不拦「看清世界」：这条边界比 hard 等级更优先。
 */
const OBSERVATIONAL = new Set([...EXEMPT_READONLY, "toolbox", "windows_mcp_doctor", "skill", "skill_catalog", "acp_status", "case_status"]);

function isObservational(name) {
  const raw = String(name ?? "");
  // 同 isExempt：先按原名查，再按归一化名查。`ops_bash` 归一化成 `bash`，
  // 不在只读集合里，仍然算推进型 —— 只读与推进的边界不因前缀而放宽。
  return OBSERVATIONAL.has(raw) || OBSERVATIONAL.has(canonicalToolName(raw));
}

function summarizeArgs(args) {
  if (!args || typeof args !== "object") return {};
  const out = {};
  for (const [key, value] of Object.entries(args)) {
    if (typeof value === "string") out[key] = value.slice(0, 300);
    else if (typeof value === "number" || typeof value === "boolean") out[key] = value;
    else if (Array.isArray(value)) out[key] = `[array:${value.length}]`;
    else if (value && typeof value === "object") out[key] = `[object:${Object.keys(value).slice(0, 6).join(",")}]`;
  }
  return out;
}

function head(text, n) {
  // 先剥宿主注入的 cwd 前缀（实测固定 91 字符、每次都一样、纯噪音）：
  // 不剥的话，被 200/400/500/800 截掉的那一截全是它，真正该留的命令开头反而没了。
  const value = stripHostCwdPrefix(String(text ?? "")).replace(/\s+/g, " ").trim();
  return value.length > n ? `${value.slice(0, n)}…` : value;
}

/** 闸门审计日志：每次判定都留痕，面板可回放。 */
export function auditGate(stateRoot, entry) {
  appendJsonl(at(stateRoot, LAYOUT.gates), { ts: new Date().toISOString(), ...entry });
}

/* ------------------------------------------------------------------ L2 证据链 */

/**
 * L2 级操作还没留证据 ID 的那些。
 *
 * 这是模块 2 的最后一环。`gateLevel()` 早就写好了，但一直**没有调用点**（和
 * autonomy_goal / webServer 是同一类病：函数存在、断言为零、等于没写）。
 * 判出等级只解决"知道这件事很重"，解决"重的事做完跟没做一样"要靠证据链：
 * 不可逆 / 与旧信念冲突 / 异常地好 —— 这几种操作要么落成锚点（autonomy_anchor
 * 带 sourceCallId），要么在关假设时带 evidence，否则下一轮 pre-step 会一直提醒。
 *
 * 不拦。L2 的正确处理不是"不许做"，是"做完必须能说清凭什么"。
 */
/**
 * 哪些 L2 才真的"必须留证据"。
 *
 * 事故对照（2026-11-29 自检第一次跑出来的）：真实库里有 137 条 L2 无 evidenceRef，
 * 看起来像「137 次不可逆操作都没留证据」的灾难现场。按 reasons 拆开才发现是
 * **134 条 suspicious-clean + 3 条 irreversible** —— 绝大部分根本不是不可逆操作，
 * 只是"输出可疑干净"。把这两类混在一个计数里，等于用一个吓人的数字掩盖真相：
 * 真正该补的只有 3 条，剩下 134 条该做的是加豁免/修判据，不是补证据。
 *
 * 判据：L2 是"这一级的操作需要人停下来看一眼"，其中**只有三类要求证据**：
 *   - irreversible：刷机/分区/删除/推送生产 —— 做过就必须说得清凭什么
 *   - self-claimed：模型自己声明这是 L2
 *   - conflicts-with-anchor：结论与已有锚点冲突 —— 要么改结论，要么改锚点
 * 其余（suspicious-clean / anomalously-clean）是"信号可疑"，留痕即可，不强制证据。
 */
export const REQUIRES_EVIDENCE = new Set(["irreversible", "self-claimed", "self-claimed-L2", "conflicts-with-anchor"]);

/** 这条 L2 记录是否属于"必须留证据"的那一类。 */
export function requiresEvidence(row) {
  if (row?.level !== "L2") return false;
  // 第 34 轮：判级理由列表的账本字段名从 reasons 改成 levelReasons（与拦截理由 reason 区分）。
  // 历史行仍写 reasons —— 读侧两个都认，不批量改写历史账本。
  const reasons = row.levelReasons ?? row.reasons ?? [];
  return reasons.some((reason) => REQUIRES_EVIDENCE.has(reason));
}

export function unresolvedL2(stateRoot, { limit = 5, evidenceRequiredOnly = true } = {}) {
  const { rows } = readJsonl(at(stateRoot, LAYOUT.gates));
  return rows
    .filter((row) => row.level === "L2" && !row.evidenceRef && (!evidenceRequiredOnly || requiresEvidence(row)))
    .slice(-limit);
}

/** 把某次 L2 调用标记为"已有证据"（锚点 id / 假设 id / E-id 都算）。 */
export function markEvidence(stateRoot, callId, evidenceRef) {
  if (!callId || !evidenceRef) return null;
  const file = at(stateRoot, LAYOUT.gates);
  let hit = null;
  // 锁内读改：gates.jsonl 是热文件（几乎每次工具调用都会 append），
  // 读在锁外的话，刚 append 进来的行会被这次整体写回覆盖掉（连审计记录一起丢）。
  mutateJsonl(file, (rows) => {
    hit = null;
    const next = rows.map((row) => {
      if (hit || row.level !== "L2" || row.evidenceRef || row.callId !== callId) return row;
      hit = { ...row, evidenceRef: String(evidenceRef), evidenceAt: new Date().toISOString() };
      return hit;
    });
    return hit ? next : null;
  });
  return hit;
}

/**
 * 归档已关闭的假设，保留全部 open。
 *
 * 存在理由（2026-11-29 实测）：`pending.jsonl` 长到 135 KB / 195 条，全部已关闭。
 * 每一行都还要被 `loadPending` 读进来再过滤掉 —— 关掉的假设是历史，不是状态。
 *
 * **open 一条都不动**：它们是闸门的判断依据，静默丢弃等于悄悄放行。
 * 归档不是删除：搬进 `pending.archive.jsonl`，仍然可查。
 */
export function compactPending(stateRoot, { keepClosed = 200 } = {}) {
  const archiveFile = at(stateRoot, "pending.archive.jsonl");
  let result = { archived: 0, open: 0, keptClosed: 0, archivedTo: null };
  // 归档也是「读全量 → 决定留哪些 → 整体写回」。读在锁外时，
  // 这中间 append 进来的新假设会被写回覆盖掉 —— 而新假设正是最不该丢的东西
  // （它代表一次还没解释的失败）。所以整段进锁。
  mutateJsonl(at(stateRoot, LAYOUT.pending), (rows) => {
    const open = rows.filter((row) => row.status === OPEN);
    const closed = rows.filter((row) => row.status !== OPEN);
    result = { archived: 0, open: open.length, keptClosed: closed.length, archivedTo: null };
    if (closed.length <= keepClosed) return null;
    const keep = closed.slice(closed.length - keepClosed);
    const drop = closed.slice(0, closed.length - keepClosed);
    for (const row of drop) appendJsonl(archiveFile, row);
    // 第 36 轮：pending 的归档文件同样要有界（否则它自己会无限长）。
    // 在锁内裁剪：archiveFile 与 pending.jsonl 在同一个目录 ⇒ 同一个锁文件，
    // 再调公开版 trimArchive 会自锁死，所以用 *_Unlocked 版本。
    const trimmed = trimArchiveUnlocked(archiveFile);
    result = { archived: drop.length, open: open.length, keptClosed: keep.length, archivedTo: archiveFile, archiveTrimmed: trimmed.trimmed };
    return [...open, ...keep];
  });
  return result;
}

export { OUTCOME };
