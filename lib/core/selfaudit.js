// 自检（self-audit）：主动巡检 .state 里的"欠账"，而不是等用户撞上来。
//
// 为什么需要这个模块：triage 只管"未决假设能不能关"，闸门只管"这一次能不能过"。
// 但有几类问题谁都不管 —— 不可逆操作没留证据、锚点没有反证条件、知识库分片是空的、
// 闸门在空转（大量 suppressed）、能关的假设没人关。它们不会报错，只会慢慢烂掉。
//
// 外部先例：
//   - Google SRE 的"错误预算"：把可靠性变成可数的余额，耗尽就该停下来修
//   - 制造业的 CMMS 预防性巡检（preventive maintenance）：按周期查，不按故障查
//   - Dependabot / Renovate：不等人发现，主动列出"该处理但没处理"的项
//
// 设计纪律：
//   ① 每项检查都要能给出**具体条目**（callId / 假设 id / 锚点 id），只说"有 10 条"等于没说
//   ② 严重度只分三档 ok/warn/bad，不加"info"这种听起来没责任的档
//   ③ 纯读：巡检本身不写任何东西（要修就调对应工具），否则"看一眼"就改变了被看的东西
import { at, readJsonl, readJsonlHealth, LAYOUT } from "./store.js";
import { recallUsage } from "./recalllog.js";
import { loadAnchors } from "./anchors.js";
import { listDomains, readShard } from "./kb.js";
import { loadPending, requiresEvidence, validitySpan } from "./gate.js";
import { abandonedReview, triagePending, DEFAULT_STALE_DAYS } from "./triage.js";
import { fmtLocalTime } from "./time.js";

const DAY = 86400000;

/** 一条检查项的骨架。 */
const item = (id, title, severity, count, detail, advice, items = []) => ({ id, title, severity, count, detail, advice, items });

/**
 * @param {string} stateRoot
 * @param {{now?:Date, staleDays?:number, suppressedWindow?:number}} opts
 * @returns {{ts:string, checks:Array, score:{bad:number,warn:number,ok:number}, verdict:string}}
 */
/**
 * 第 9 项的严重度。1 条可疑算 warn（可能是巧合），≥3 条或占比 ≥20% 算 bad（系统性错账）。
 * 抽成纯函数是因为「多少条算系统性」是一条会变的政治判断，必须能单独测、单独改。
 */
export function abandonedVerdict(summary) {
  const suspicious = Number(summary?.suspicious ?? 0);
  const abandoned = Number(summary?.abandoned ?? 0);
  if (suspicious <= 0) return "ok";
  const ratio = abandoned > 0 ? suspicious / abandoned : 0;
  return suspicious >= 3 || ratio >= 0.2 ? "bad" : "warn";
}

export function selfAudit(stateRoot, opts = {}) {
  const now = opts.now instanceof Date ? opts.now : new Date(opts.now ?? Date.now());
  const staleDays = opts.staleDays ?? DEFAULT_STALE_DAYS;
  const suppressedWindow = opts.suppressedWindow ?? 200;

  const gates = readJsonl(at(stateRoot, LAYOUT.gates)).rows;
  const pending = loadPending(stateRoot);
  // 第 ⑨ 项要看 abandoned（已关闭）的记录，而 loadPending 默认只返 open ——
  // 拿 open 去复核 abandoned，结果永远是「没有被推翻的放弃」，那是自欺。
  const pendingAll = loadPending(stateRoot, { includeClosed: true });
  const anchors = loadAnchors(stateRoot);
  const records = readJsonl(at(stateRoot, LAYOUT.evidenceLedger)).rows;

  const checks = [];

  // ① 不可逆操作没有留下证据。这是最重的一档：L2 = 刷机/分区/删除/推送生产，
  //    做过却说不清凭什么，等于把不可复现的风险留在库里。
  //
  //    口径必须按 reasons 过滤（requiresEvidence）。第一版只看 level==="L2"，
  //    真实库报出 137 条欠账 —— 拆开是 134 条 suspicious-clean + 3 条 irreversible。
  //    把"输出可疑干净"算成"不可逆操作没留证据"，会让真正该补的 3 条淹没在噪声里。
  const l2 = gates.filter((row) => requiresEvidence(row) && !row.evidenceRef);
  checks.push(
    item(
      "l2-evidence",
      "不可逆操作缺证据",
      l2.length ? "bad" : "ok",
      l2.length,
      l2.length
        ? `${l2.length} 次 L2 级调用没有 evidenceRef —— 做过但说不清凭什么`
        : "所有 L2 级调用都有证据引用",
      // 建议文本只说「现在该做什么」：历史记在注释里。
      // 这一格曾长期写着 autonomy_mark_evidence —— 那个工具根本不存在，是空头支票
      // （第 24 轮发现）。2026-12-01 补了真入口（CLI 的 mark-evidence 命令）。
      // 事故留在注释里，命令行留给现在的人。
      "对这些 callId 跑 node bin/autonomy.mjs mark-evidence <callId> <锚点id|假设id> 把凭据补进记录",
      l2.slice(-5).map((row) => ({ id: row.callId ?? "(无 callId)", text: `${row.tool ?? "?"} · ${String(row.reason ?? row.head ?? "").slice(0, 80)}` })),
    ),
  );

  // ② 未决假设挂太久。只报条数看不出严重性，所以按"已挂多久"排序取最老的几条。
  const aged = pending
    .map((row) => ({ row, span: validitySpan(row, now) ?? 0 }))
    .filter((x) => x.span > staleDays * DAY)
    .sort((a, b) => b.span - a.span);
  checks.push(
    item(
      "pending-age",
      "假设挂得太久（存活时长）",
      aged.length ? "warn" : "ok",
      aged.length,
      aged.length ? `${aged.length} 条未决假设从创建到现在已超过 ${staleDays} 天（这是存活时长，不是多久没再出现）` : `没有从创建到现在超过 ${staleDays} 天的未决假设`,
      "先跑 triage（能自动关的就关），其余逐条 resolve 或明确 abandoned",
      aged.slice(0, 5).map((x) => ({ id: x.row.id, text: `${x.row.tool} · 已挂 ${Math.floor(x.span / DAY)} 天` })),
    ),
  );

  // ③ 锚点没有关联。孤立锚点等于没有锚点 —— 将来想不起来，也检索不到。
  const orphans = anchors.filter((a) => !(a.links ?? []).length);
  checks.push(
    item(
      "anchor-orphan",
      "孤立锚点",
      orphans.length ? "warn" : "ok",
      orphans.length,
      orphans.length ? `${orphans.length} 条锚点没有任何关联锚点` : "每条锚点都至少关联了一条",
      "给这些锚点补 links（先 recall 找同族），或合并进已有锚点",
      orphans.slice(0, 5).map((a) => ({ id: a.id, text: String(a.title ?? "").slice(0, 60) })),
    ),
  );

  // ④ 锚点没有反证条件。不可证伪的判断不是知识，是信念。
  const unfalsifiable = anchors.filter((a) => !String(a.falsify ?? "").trim());
  checks.push(
    item(
      "anchor-falsify",
      "锚点缺反证条件",
      unfalsifiable.length ? "warn" : "ok",
      unfalsifiable.length,
      unfalsifiable.length ? `${unfalsifiable.length} 条锚点没写"如果错了会看到什么"` : "每条锚点都写了反证条件",
      "补 falsify 字段：写出一个具体可观测的现象，出现即判本条作废",
      unfalsifiable.slice(0, 5).map((a) => ({ id: a.id, text: String(a.title ?? "").slice(0, 60) })),
    ),
  );

  // ⑤ 有锚点的域，知识库分片却是空的。锚点写进去了，但没沉淀成"下次直接能用"的条目。
  const anchorDomains = new Set(anchors.map((a) => String(a.domain ?? "general")));
  const emptyShards = [];
  for (const domain of anchorDomains) {
    const shard = readShard(stateRoot, domain);
    const filled = (shard.mechanism?.length ?? 0) + (shard.constraint?.length ?? 0) + (shard.index?.length ?? 0);
    if (filled === 0) emptyShards.push(domain);
  }
  const kbDomains = new Set(listDomains(stateRoot));
  checks.push(
    item(
      "kb-empty",
      "知识库分片是空的",
      emptyShards.length ? "warn" : "ok",
      emptyShards.length,
      emptyShards.length
        ? `${emptyShards.length} 个有锚点的域（${emptyShards.join("、")}）在知识库里一条都没沉淀`
        : `有锚点的 ${anchorDomains.size} 个域都至少有知识库条目（已建分片 ${kbDomains.size} 个）`,
      "对这些域跑 autonomy_kb（action=add）：把机制/约束各写一条，锚点 id 挂上",
      emptyShards.slice(0, 5).map((d) => ({ id: d, text: "该域知识库为空" })),
    ),
  );

  // ⑥ 闸门在空转：最近若干条判定里 suppressed 占比过高，说明上限一直在顶，
  //    "记下来但没建假设"的部分被吞掉了 —— 这会是下一轮"为什么没报警"的伏笔。
  const recent = gates.slice(-suppressedWindow);
  const suppressed = recent.filter((row) => row.kind === "suppressed").length;
  const rate = recent.length ? suppressed / recent.length : 0;
  checks.push(
    item(
      "gate-suppressed",
      "闸门空转（suppressed 占比偏高）",
      rate > 0.3 ? "warn" : "ok",
      suppressed,
      recent.length
        ? `最近 ${recent.length} 条判定里 ${suppressed} 条是 suppressed（${(rate * 100).toFixed(1)}%）${rate > 0.3 ? "，上限一直顶着" : ""}`
        : "还没有闸门判定记录",
      "看是哪条指纹在反复触发：真问题就修，误报就加豁免（并补负对照测试）",
      recent
        .filter((row) => row.kind === "suppressed")
        .slice(-5)
        .map((row) => ({ id: row.callId ?? "(无)", text: `${row.tool ?? "?"} · ${String(row.head ?? "").slice(0, 60)}` })),
    ),
  );

  // ⑦ 能关的假设没人关：triage 已经算出可关，但队列还挂着。
  const triage = triagePending({ pending, gates, records, now });
  checks.push(
    item(
      "triage-backlog",
      "可分诊的假设积压",
      triage.summary.refutable ? "warn" : "ok",
      triage.summary.refutable,
      triage.summary.refutable
        ? `${triage.summary.refutable} 条已经有"之后跑通过"的证据，可以自动关`
        : "没有可自动分诊的假设",
      "跑 node bin/autonomy.mjs triage --apply（或 autonomy_triage apply=true）",
      [],
    ),
  );

  // ⑧ 冷锚点：写完再也没被想起过 —— 触发词没起到「将来靠什么想起它」的作用。
  // 判据不掺"重要性"：冷不代表错，所以最高只到 warn。但一条永远想不起来的锚点，
  // 对将来的我等于不存在（design.md 缺口 ④ 的实测口径）。
  const coldWindowMs = (opts.coldWindowHours ?? 720) * 3600000;
  const { rows: hitRows } = readJsonl(at(stateRoot, LAYOUT.recallHits));
  const warm = new Set();
  const coldNow = now.getTime();
  for (const row of hitRows) {
    const hitAt = Date.parse(row.ts ?? "");
    if (!Number.isFinite(hitAt) || coldNow - hitAt > coldWindowMs) continue;
    for (const id of row.ids ?? []) warm.add(String(id));
  }
  const coldCut = coldNow - 7 * DAY;
  const cold = anchors.filter((anchor) => {
    const id = String(anchor.id ?? "");
    if (!id || warm.has(id)) return false;
    const born = Date.parse(anchor.createdAt ?? "");
    return !Number.isFinite(born) || born < coldCut;
  });
  checks.push(
    item(
      "anchor-cold",
      "从没被想起过的锚点",
      cold.length > 0 ? "warn" : "ok",
      cold.length,
      cold.length > 0
        ? `${cold.length} 条锚点 ${Math.round(coldWindowMs / DAY)} 天内一次都没被召回（库 ${anchors.length} 条）`
        : `没有冷锚点（库 ${anchors.length} 条）`,
      "把触发词改成「将来我真会问的那句话」，或并进相邻锚点；长期冷的结论值得怀疑还成不成立",
      cold.slice(0, 5).map((anchor) => ({ id: anchor.id, text: String(anchor.title ?? "").slice(0, 60) })),
    ),
  );

  // ⑨ 被放弃的能力后来其实能用：abandoned 不是结论，但时间一长会被当成结论用。
  // 判据同样只用客观事实：放弃之后该工具成功 ≥3 次就要求回去看一眼（AGENTS.md 第二十一条）。
  const review = abandonedReview({ pending: pendingAll, gates, records, now: coldNow });
  checks.push(
    item(
      "abandoned-suspicious",
      "被放弃的能力后来其实能用",
      // 一条可疑可能是巧合（工具偶尔跑通，但当初那条结论仍然错）；但「≥3 条」或「占比 ≥20%」
      // 已经不是巧合，是系统性地把"这次失败"写成"这条路不通"——那必须报 bad，
      // 否则 pre-step 只播 bad、它会一直静默（真实库 36 条 abandoned 里 22 条可疑 = 61%，
      // 第一版只报 warn，于是永远不会被注入提醒）。
      abandonedVerdict(review.summary),
      review.summary.suspicious,
      review.summary.suspicious > 0
        ? `${review.summary.suspicious} 条 abandoned 之后，同一工具又成功过 ≥${review.summary.minSuccesses} 次`
        : `${review.summary.abandoned} 条 abandoned 没有被推翻`,
      "跑 node bin/autonomy.mjs review 看清单；该改判的 resolve 成 refuted，别让「没找到方法」继续当「不可能」用。注意判据只到工具名：同工具成功≠同类操作成功，要对着当初的错误自己认",
      review.suspicious.slice(0, 5).map((row) => ({ id: row.id, text: `${row.tool} · 之后成功 ${row.successes} 次` })),
    ),
  );

  // ⑩ 召回噪声：反复被想起，却从来没被谁引用过。
  // 与 ⑧ 冷锚点正好互补 —— ⑧ 抓「想不起来」，这条抓「想起来了但没用」。
  // 判据只用三条客观事实：命中次数、被引用次数（recall-hits 在写锚点时回填）、入边条数。
  // 不掺"重要性"：一条只用来提醒的安全边界本来就不会被别的锚点引用，所以最高只到 warn，
  // 并明确写「看是不是触发词太宽」。
  // 为什么阈值得 ≥3：命中一次可能只是那次问题刚好路过；连着三次被想起却一次都没被用上，
  // 更像是触发词覆盖了太多无关提问（A-100 的反面：召回不是越多越好）。
  const hitCount = new Map();
  for (const row of hitRows) {
    for (const id of row.ids ?? []) {
      const key = String(id);
      hitCount.set(key, (hitCount.get(key) ?? 0) + 1);
    }
  }
  const inbound = new Map();
  for (const anchor of anchors) {
    for (const link of anchor.links ?? []) {
      const key = String(link);
      inbound.set(key, (inbound.get(key) ?? 0) + 1);
    }
  }
  const noiseHits = opts.noiseHits ?? 3;
  const usedCount = recallUsage(stateRoot);
  const noisy = anchors
    .filter((anchor) => {
      const id = String(anchor.id ?? "");
      if (!id || anchor.validUntil) return false;
      if ((hitCount.get(id) ?? 0) < noiseHits) return false;
      // 「命中后真被用上了」优先于入边：入边只说明别的锚点指向它，而 usedCount 记的是
      // 「这次召回之后紧接着就被写进了新锚点的 links」—— 那是当场用上的直接证据。
      // 有这条就不该再算噪声（2026-11-30 第十一轮：旧判据只有入边，会把"用上了但没编链"的锚点误报）。
      if ((usedCount.get(id) ?? 0) > 0) return false;
      return (inbound.get(id) ?? 0) === 0;
    })
    .map((anchor) => {
      const id = String(anchor.id ?? "");
      return {
        id,
        hits: hitCount.get(id) ?? 0,
        used: usedCount.get(id) ?? 0,
        title: String(anchor.title ?? ""),
      };
    })
    .sort((a, b) => b.hits - a.hits);
  checks.push(
    item(
      "recall-noise",
      "反复被召回但从未被引用",
      noisy.length > 0 ? "warn" : "ok",
      noisy.length,
      noisy.length > 0
        ? `${noisy.length} 条锚点被召回 ≥${noiseHits} 次：既没被别的锚点引用过，也没有「命中后立刻被写进新锚点 links」的记录`
        : "没有只被想起却没人用的锚点",
      "看触发词是不是太宽（命中一堆无关问题）；真只是提醒用的边界，可以留着但要知道它一直在占注入位",
      noisy.slice(0, 5).map((row) => ({
        id: row.id,
        text: `${row.title.slice(0, 40)} · 命中 ${row.hits} 次 · 被引用 ${row.used} 次`,
      })),
    ),
  );

  // ⑪ 状态文件有坏行。第 15 轮审查补的：`readJsonl` 一直老实返回 `{ rows, skipped }`，
  //    API 文档也写着「必须报出来，静默跳过等于把损坏伪装成干净」，但 14 个调用点
  //    （gate/catalog/driver/economics/kb/pack/recalllog/report/tools）全都解构掉了 skipped。
  //    于是半行 JSON（手改坏、磁盘满截断、进程被杀）会让条目静默消失：
  //    保真度算出假值、闸门少一条记录，而没有任何出口说过一句话。
  //    这条检查的意义不是「文件坏了要修」，而是「坏了以后有没有人知道」。
  const stateFiles = readJsonlHealth(stateRoot);
  checks.push(
    item(
      "state-files-corrupt",
      "状态文件有坏行",
      stateFiles.ok ? "ok" : "bad",
      stateFiles.corrupt.length,
      stateFiles.ok
        ? `${stateFiles.checked.length} 个 JSONL 全部可读（解析失败 0、形状异常 0）`
        : `${stateFiles.corrupt.length} 个文件有问题：${stateFiles.totalSkipped} 行解析失败、${stateFiles.totalBadShape} 行形状不对 —— 这些记录已经不在任何统计里了`,
      "解析失败 = 文件被写坏（查磁盘/进程/手改）；形状不对 = 写它的人没按格式写（查是谁写的）。两者修法不同，别一起处理。修完跑一次 audit 确认归零",
      stateFiles.corrupt.slice(0, 5).map((row) => ({
        id: row.file,
        text: row.error
          ? `读不出来：${row.error}`
          : `解析失败 ${row.skipped} 行 / 形状异常 ${row.badShape} 行 / 可读 ${row.rows} 行${row.shapeSamples.length ? `（缺 ${row.shapeSamples.join("、")}）` : ""}`,
      })),
    ),
  );

  const score = { bad: 0, warn: 0, ok: 0 };
  for (const check of checks) score[check.severity] += 1;
  // 空 .state（新装 / 刚清空）时状态文件里一行都没有，此时说「全部清爽」是假话：
  // 系统只是还没看过任何东西。判据必须用「读到多少行」，不能用 check.count ——
  // 后者是"这一项发现几个问题"，干净时本来就是 0（第一版这么写，把真库也判成了空库）。
  const inspected = (stateFiles?.checked ?? []).reduce((sum, file) => sum + (Number(file.rows) || 0), 0);
  const verdict = score.bad
    ? "有必须处理的项目"
    : score.warn
      ? "有该补的账"
      : inspected === 0
        ? "还没有可检查的数据（新装或刚清空，别当它已经查过了）"
        : "全部清爽";
  return { ts: now.toISOString(), checks, score, verdict, stateFiles };
}

/** 人看的排版。面板与 CLI 共用同一份结论（A-DSH98）。 */
/**
 * 把自检结果压成一条"要不要在系统提示里说"的提醒文本；没什么必须处理的事就返回 null。
 *
 * 为什么只报 bad 不报 warn：pre-step 的注入位有限（`maxInjectPerStep`，默认 1），
 * 前面还有目标、未决假设、L2 欠账在排队。warn 级别的「该补的账」挤进这个位置，
 * 就会把"下一步该干什么"顶掉 —— 那是把噪声放在信号前面。bad 的语义是
 * "这套机制现在正在骗自己"，值得占一个位置。
 *
 * 抽成纯函数是为了能测：注入逻辑在 index.js 的闭包里，闭包里的东西只能靠真宿主事件验，
 * 而"该返回什么文本"是纯数据变换，没理由让它跟着一起不可测。
 */
export function auditReminder(result, { maxItems = 3 } = {}) {
  const bad = (result?.checks ?? []).filter((check) => check.severity === "bad" && check.count > 0);
  if (bad.length === 0) return null;
  const lines = [`【自检：${bad.length} 项必须处理】`];
  for (const check of bad.slice(0, maxItems)) {
    lines.push(`- ${check.title}：${check.count} 项（${check.detail}）`);
    if (check.advice) lines.push(`  修法：${check.advice}`);
  }
  if (bad.length > maxItems) lines.push(`（另有 ${bad.length - maxItems} 项，跑 autonomy_audit 看全七项）`);
  lines.push("这些是这套自治理机制在自己骗自己，不是外面出的问题。");
  return lines.join("\n");
}

export function renderAudit(result) {
  const icon = { bad: "✗", warn: "!", ok: "·" };
  const lines = [`自检 ${fmtLocalTime(result.ts, { seconds: true })} —— ${result.verdict}`];
  for (const check of result.checks) {
    lines.push(`${icon[check.severity]} ${check.title}：${check.detail}`);
    for (const entry of check.items ?? []) {
      lines.push(`    ${entry.id}  ${entry.text}`);
    }
    if (check.severity !== "ok") lines.push(`    → ${check.advice}`);
  }
  // 小结只报计数，读者就得回头数「哪项该补」——2026-11-30 我自己就这么猜错过一次：
  // 看到「1 项该补」以为是 triage 积压，实际是知识库空。把标题直接写在计数下面。
  const warnTitles = result.checks.filter((check) => check.severity === "warn").map((check) => check.title);
  lines.push(
    `小结：${result.score.bad} 项必须处理 / ${result.score.warn} 项该补 / ${result.score.ok} 项干净` +
      (warnTitles.length > 0 ? `\n该补的是：${warnTitles.join("；")}` : ""),
  );
  return lines.join("\n");
}
