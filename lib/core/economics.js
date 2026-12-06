/**
 * 上下文经济学。
 *
 * 先把 KPI 定义对：**不是 token 用量，是结论保真度。**
 * 省 token 而丢约束 = 降智，那是最坏的优化。
 *
 * 可测量定义：
 *   fidelity = 被判定"不可压"的条目中，**有凭据**证明已被锚点重建的比例
 *   coverage 判定：该条目的 callId 命中（硬凭据），或与锚点正文的**有辨识度** pin
 *                 相交（软凭据）。「必须 / exit code / offset」这类通用词能说明一条
 *                 结果不该压，但说明不了它已被重建 —— 拿它们认领会把几百条一次
 *                 标成已覆盖（2026-11-30 实测：454 条里 201 条站不住）。
 *   宽口径（fidelityLoose）保留做对照，报告里必须标明，不许当结论。
 *
 * 为什么能测：插件不真正删上下文（那是 billion-context 的活），它做的是
 * 把"哪些不许删"变成一份可被压缩器读到的清单（kb/PINNED.md + systemPrompt 段），
 * 然后检查模型有没有把不可压的东西真的落成锚点。没落 = 保真度漏洞，会被点名。
 *
 * 事故对照：__rb_erase_augmented 的两笔 store 约束被当冗长日志压掉 →
 * 之后重复撞两次只读页崩溃。那两条如果当时被 pin 且落成锚点，就不会重撞。
 */

import { LAYOUT, appendJsonl, at, mutateJsonl, readJson, readJsonl, writeJson } from "./store.js";
import { OUTCOME, FAILURE_CLASS_NAMES, classifyFailure, compressible, discriminatingPins, pinReasons } from "./judge.js";
import { stripHostCwdPrefix } from "./redact.js";

const pinsFile = (stateRoot) => at(stateRoot, LAYOUT.evidenceLedger);
const kpiFile = (stateRoot) => at(stateRoot, LAYOUT.kpi);
const classesFile = (stateRoot) => at(stateRoot, LAYOUT.coveredClasses);

/**
 * 判定一条结果该不该压，并把"不可压"登记下来待覆盖。
 * @returns {{compressible:boolean, reason:string, pins:string[], recorded:boolean}}
 */
export function decideCompression(stateRoot, input) {
  const verdict = compressible({ text: input.text, outcome: input.outcome, reversible: input.reversible !== false, textLike: input.textLike === true });
  if (verdict.compressible) return { ...verdict, recorded: false };

  const pins = [...new Set([...(verdict.pins ?? []), ...(pinReasons(input.text ?? "") ?? [])])];
  const { rows } = readJsonl(pinsFile(stateRoot));
  const callId = String(input.callId ?? "");
  // 同一调用只登记一次，避免重试刷屏。
  if (callId && rows.some((row) => row.callId === callId)) {
    return { ...verdict, pins, recorded: false };
  }
  appendJsonl(pinsFile(stateRoot), {
    ts: new Date().toISOString(),
    callId,
    tool: String(input.tool ?? ""),
    outcome: input.outcome,
    reason: verdict.reason,
    pins,
    // 失败证据的结构化类别：让「一类错误一条锚点」可审计（第 50 轮）。
    // null 表示没认出错误码，这类行只能按单条欠账处理。
    errorClass: verdict.errorClass ?? null,
    // 第 34 轮：剥掉宿主注入的 cwd 前缀（实测固定 91 字符）。不剥的话，
    // 500 字符预算里有 91 字符是每次都一样的环境噪音，被切掉的反而是命令开头。
    head: stripHostCwdPrefix(String(input.text ?? "")).replace(/\s+/g, " ").slice(0, 500),
    coveredBy: null,
  });
  return { ...verdict, pins, recorded: true };
}

/**
 * 覆盖标记：写入锚点/知识库后调用，把匹配的 pin 条目标成已覆盖。
 * 匹配规则用 callId 优先，退化为 pins 交集。
 */
export function markCovered(stateRoot, { callId, pins, anchorId }) {
  // 只拿有辨识度的 pin 去认领 —— 通用词（必须 / exit code / offset）能说明
  // 「这条不该压」，不能说明「这条已被重建」。混用会把几百条一次性标成已覆盖，
  // 详见 judge.js 的 GENERIC_PINS 与 2026-11-30 第十一轮审查记录。
  const anchorPins = discriminatingPins(pins);
  let touched = 0;
  let weakOnly = 0;
  // 第 40 轮：整段读-改-写进 mutateJsonl 的锁，避免两个进程各带旧快照互相覆盖。
  // 原来用 rewriteJsonl，锁只包住写盘；并发时后写方会抹掉先写方的 coveredBy。
  mutateJsonl(pinsFile(stateRoot), (rows) => {
    const updated = rows.map((row) => {
      if (row.coveredBy) return row;
      const byCall = !!callId && !!row.callId && row.callId === callId;
      const matched = anchorPins.filter((pin) => (row.pins ?? []).includes(pin));
      if (byCall || matched.length > 0) {
        touched += 1;
        return {
          ...row,
          coveredBy: anchorId ?? "kb",
          coveredAt: new Date().toISOString(),
          // 凭什么算覆盖：callId 是硬凭据（同一次工具调用），pins 是软凭据。
          // 不写这一栏，事后谁也说不清那几百条覆盖里哪些站得住。
          coveredVia: byCall ? "callId" : "pins",
          coveredPins: byCall ? [] : matched.slice(0, 5),
        };
      }
      if ((pins ?? []).some((pin) => (row.pins ?? []).includes(pin))) weakOnly += 1;
      return row;
    });
    return touched > 0 ? updated : null;
  });
  // weakOnly = 「本来会被旧规则误标、现在没标」的条数。调用方必须能把它说出来，
  // 否则「我以为覆盖了」还是静默失败。
  return { touched, weakOnly };
}

/**
 * 类别级覆盖账本：`{"ssrf-blocked": {"anchorId":"A-213","at":"..."}}`。
 * 读不到、坏 JSON、形状不对一律当空 —— 覆盖判定宁可少算，不可多算。
 */
export function loadCoveredClasses(stateRoot) {
  // readJson 返回的是 { value, corrupt } 包装，不是值本身（第 50 轮踩过：
  // 直接当对象遍历会静默得到空表 —— 和 mutateJsonl 必须返回数组是同一类坑）。
  const parsed = readJson(classesFile(stateRoot), {});
  const value = parsed?.value;
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out = {};
  for (const [name, entry] of Object.entries(value)) {
    const id = String(entry?.anchorId ?? "").trim();
    if (id) out[name] = { anchorId: id, at: String(entry?.at ?? "") };
  }
  return out;
}

/**
 * 声明「某个锚点覆盖了这些失败类别」。
 *
 * 为什么是显式声明而不是文本相似度：第 50 轮实测「自动覆盖」用 pin 字面量
 * 匹配锚点正文，命中的样本是 A-155 的 `20ms`、A-077 的 `10000ms` ——
 * 全是超时配置值到处出现，是 2026-11-30「通用词抬高覆盖」的翻版。
 * 类别必须由写锚点的人明确声明，才能事后指着它问「凭什么」。
 *
 * @returns {{covered:string[], ignored:string[]}} ignored = 不认识的类别名（拼错要看得见）
 */
export function markErrorClassCovered(stateRoot, classes, anchorId) {
  const id = String(anchorId ?? "").trim();
  const wanted = [...new Set((classes ?? []).map((c) => String(c ?? "").trim()).filter(Boolean))];
  if (!id || wanted.length === 0) return { covered: [], ignored: wanted };
  const known = new Set(FAILURE_CLASS_NAMES);
  const covered = wanted.filter((c) => known.has(c));
  const ignored = wanted.filter((c) => !known.has(c));
  if (covered.length === 0) return { covered: [], ignored };
  const next = { ...loadCoveredClasses(stateRoot) };
  const stamp = new Date().toISOString();
  for (const name of covered) next[name] = { anchorId: id, at: stamp };
  writeJson(classesFile(stateRoot), next);
  return { covered, ignored };
}

/**
 * 这一行现在还该不该算欠账。
 *
 * 第 50 轮改动：分母不再用 `rows.length`。账本是历史累积的 ——
 * 旧判据（文本里任何数字都算不可压）下登记的 4000 行里，按当前判据约 2600 行
 * 本来就该压（理由只是「含 exit code / 5s / count=6」）。把它们继续算进分母，
 * 等于用一个已经作废的尺子给现在的自己打分，指标越低越冤枉。
 *
 * 重判用同一把尺子（`judge.compressible`），文本用 `head`（已回填掉 cwd 前缀）。
 * `textLike` 传 false 是保守选择：历史行没记它，判成「可压」只会让分母变小，
 * 不会让覆盖率虚高。
 */
export function isLiveDebt(row) {
  if (row?.stale === true) return false;
  // suspicious-clean 不是「失败」，是「看起来成功但措辞可疑」—— 这个信号有它自己的通道
  // （`tools.json` 的 outcome 计数 + 闸门），不该同时占 fidelity 的分母。
  // 第 50 轮实测：310 条 suspicious-clean 里有 249 条的 head 是正常输出（截图坐标、Service 目录、
  // job 列表），重跑即得；把「结果正常」算成「删了重建不了的欠账」是采集器误判。
  // 但**不粗暴豁免**：按 ok 重判后仍有 61 条含真实判别信号（Error:/EISDIR 之类），它们照样进分母。
  const outcome = row?.outcome === "suspicious-clean" ? "ok" : row?.outcome;
  const verdict = compressible({
    text: String(row?.head ?? ""),
    outcome,
    // 「不可重跑」是登记时的事实，不是可以从文本里重新推出来的：重跑一次就得不出
    // 同一份观测。第 50 轮首版把这里写死成 true，结果所有 not-rebuildable 条目
    // 在重判时都变成 stale —— 分母少算一类真欠账。按原始理由回填。
    reversible: row?.reason !== "not-rebuildable",
    textLike: false,
  });
  return !verdict.compressible;
}

/** 这一行被哪个锚点按「错误类别」认领了（没有则 null）。 */
export function classCoverFor(row, classes) {
  const name = String(row?.errorClass ?? "").trim() || classifyFailure(row?.head ?? "");
  if (!name) return null;
  const hit = classes?.[name];
  return hit ? { errorClass: name, anchorId: hit.anchorId, at: hit.at } : null;
}

/**
 * 计算 KPI。
 *
 * `persist=false` 时**不写盘** —— 读一份指标不该改变被读的东西。
 * 面板每 5 秒轮询一次，`autonomy status` 每次刷新看一次；无条件写盘就是
 * 「打开面板这个动作本身在修改状态目录」，而且是每 5 秒一次（2026-11-29 审查发现）。
 * 落盘交给真正产生变化的那条路径（`captureResult`），读路径只算不写。
 */
/**
 * 一条覆盖记录算不算「硬覆盖」：事后能指着凭据复核。
 *   callId —— 同一次工具调用，最强。
 *   pins   —— 至少一个 pin 有辨识度（写覆盖时就按这把尺子筛过）。
 *   历史记录（没有 coveredVia 字段）—— 按现在这把尺子重判；「当时标过」不是凭据。
 */
function hardCovered(row) {
  if (!row.coveredBy) return false;
  if (row.coveredVia === "callId") return true;
  if (row.coveredVia === "pins") return (row.coveredPins ?? []).length > 0;
  return discriminatingPins(row.pins).length > 0;
}

export function computeKpi(stateRoot, { persist = true } = {}) {
  const { rows: allRows } = readJsonl(pinsFile(stateRoot));
  const coveredClasses = loadCoveredClasses(stateRoot);
  // 分母只算「按当前判据仍然删了重建不了」的行；旧判据留下的可压行单独报 staleCount。
  const rows = allRows.filter(isLiveDebt);
  const staleCount = allRows.length - rows.length;
  const total = rows.length;
  const covered = rows.filter((row) => row.coveredBy || classCoverFor(row, coveredClasses)).length;
  const coveredHard = rows.filter((row) => hardCovered(row) || classCoverFor(row, coveredClasses)).length;
  // 按工具统计也必须认「错误类别覆盖」—— 否则面板上按工具看覆盖率会系统偏低，
  // 而顶层 fidelity 已经把类别算进去了（review-impl F8，第 50 轮收口六补）。
  const byTool = {};
  for (const row of rows) {
    const byClass = classCoverFor(row, coveredClasses);
    byTool[row.tool] ??= { total: 0, covered: 0, coveredHard: 0 };
    byTool[row.tool].total += 1;
    if (row.coveredBy || byClass) byTool[row.tool].covered += 1;
    if (hardCovered(row) || byClass) byTool[row.tool].coveredHard += 1;
  }
  // 一条数据都没有时，保真度不是 0%，更不是 100% —— 是「还没有」。
  // 2026-11-30 在空 .state 上实测输出过「结论保真度：100.0%（不可压条目 0 条）」，
  // 直接违反面板纪律第一条（不知道就显示 —）。0/0 只能返回 null，让渲染层说人话。
  const pct = (n) => (total ? Number((n / total).toFixed(3)) : null);
  // 历史标记行（账本里有 coveredBy、但没有 coveredVia）当前命中的非通用词。
  // 只在内存里算：读指标不该改账本（A-143）。
  const legacyWordCounts = new Map();
  for (const row of rows) {
    if (!row.coveredBy || row.coveredVia) continue;
    for (const pin of discriminatingPins(row.pins)) {
      legacyWordCounts.set(pin, (legacyWordCounts.get(pin) ?? 0) + 1);
    }
  }
  const kpi = {
    computedAt: new Date().toISOString(),
    unpinnableTotal: total,
    // 被当前判据重判为「本来就该压」的历史行数。它们不进分母，但要让人看得见 ——
    // 否则「分母从 4000 掉到 1413」会被误读成「欠账消失了」。
    staleCount,
    covered,
    coveredHard,
    // fidelity 只认硬覆盖。2026-11-30 之前它等于 covered/total，被「必须」这类
    // 通用词撑高了近一倍（0.128 vs 真实 0.071）。一个可以被自己的采集方式抬高的
    // 指标，不能叫指标。
    fidelity: pct(coveredHard),
    // 宽口径留着做对照，报告里必须标明「宽口径」，不许拿它当结论。
    fidelityLoose: pct(covered),
    coverage: {
      // 按「错误类别」认领的行：一条锚点声明覆盖一类错误（第 50 轮）。
      // 这是唯一一种「一行锚点覆盖几百行」的合法方式 —— 前提是声明显式、可撤销。
      byErrorClass: rows.filter((row) => classCoverFor(row, coveredClasses)).length,
      byCallId: rows.filter((row) => row.coveredVia === "callId").length,
      byPins: rows.filter((row) => row.coveredVia === "pins").length,
      legacyNoEvidence: rows.filter((row) => row.coveredBy && !row.coveredVia).length,
      claimedButWeak: covered - coveredHard,
      // 「有凭据」要经得起追问：账本里写着命中了哪些词的才算。
      // 历史标记（没有 coveredVia 字段）靠「现在这把尺子重判」算进硬覆盖，
      // 可账本没记它命中了哪个词 —— 尺子一改，同一批行的判定就可能变，
      // 而账本解释不了为什么今天算。所以这部分单独报出来，不混进「有凭据」里。
      legacyRejudged: rows.filter(
        (row) => row.coveredBy && !row.coveredVia && discriminatingPins(row.pins).length > 0,
      ).length,
      // 这些行当前命中的词 —— 至少让「凭据」能被当场看到（读不改账本）。
      legacyRejudgedWords: [...legacyWordCounts.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 8)
        .map(([word, count]) => ({ word, count })),
    },
    // 待补证据 = 没有硬覆盖的全部（含「标了覆盖但拿不出凭据」的），
    // 只列 `!coveredBy` 会把最该看的那批藏起来。
    // 「待补证据」= 既没有硬覆盖、也没有被某个错误类别认领的行。
    // 漏算类别覆盖会让已被 A-235 之类锚点认领的行反复出现在这里（review-impl F8）。
    uncovered: rows
      .filter((row) => !hardCovered(row) && !classCoverFor(row, coveredClasses))
      .slice(-10)
      .map((row) => ({
        callId: row.callId,
        tool: row.tool,
        reason: row.reason,
        pins: row.pins,
        errorClass: String(row.errorClass ?? "").trim() || classifyFailure(row.head ?? "") || null,
        claimed: !!row.coveredBy,
        head: (row.head ?? "").slice(0, 160),
      })),
    byTool,
  };
  if (persist) writeJson(kpiFile(stateRoot), kpi);
  return kpi;
}

/**
 * 读 KPI。**永远重算，不复用 kpi.json 里的旧值；但不写盘。**
 *
 * 踩过的坑：初版 `readJson(kpiFile) ?? computeKpi()` 让 kpi.json 变成永久缓存 ——
 * 写锚点后 covered 明明变了，面板仍显示 fidelity=0。一个会撒谎的 KPI
 * 比没有 KPI 更糟：它会让"压缩是安全的"这个判断建立在过期数据上。
 *
 * 第二个坑（2026-11-29）：修成"永远重算"之后，每次读都会写一次 kpi.json，
 * 于是"读"变成了"写"—— 面板轮询在改状态目录。现在重算但不落盘。
 */
export function loadKpi(stateRoot) {
  return computeKpi(stateRoot, { persist: false });
}

/**
 * 压缩政策文本 —— 给 systemPrompt 和压缩器看。
 * 判据写死成一句话，避免每次都要重新论证：
 *   "删了之后还能不能重建这条推理"
 */
export const COMPRESSION_POLICY = [
  "上下文经济学（KPI 是结论保真度，不是 token 数）：",
  "1. 可压：命令与输出都在上下文里、重跑即得、确定性的结果。",
  "2. 不可压（必须保留原文或落成锚点）：失败原因与原始错误、数值/偏移/地址/时序、",
  "   约束与不变量（must/禁止/不得）、errno 与 exit code、以及任何「不可重跑」的观测。",
  "3. 判据只有一句：删掉之后，还能不能重建这条推理？不能 → 不许删，先写锚点。",
  "4. 压缩前后都必须能回答「上次为什么失败」——答不上来就是压错了。",
].join("\n");

/** 面板用的紧凑统计。 */
export function renderKpi(stateRoot) {
  const kpi = loadKpi(stateRoot);
  // 空库（不可压条目 0 条）时 fidelity 是 null，不是 0 也不是 100 —— 见 computeKpi 里 pct 的注释。
  const pctText = (value) => (typeof value === "number" ? `${(value * 100).toFixed(1)}%` : "—");
  const lines = kpi.unpinnableTotal === 0
    ? ["结论保真度：—（还没有不可压条目，谈不上保真度；先跑几轮再来问这个数）"]
    : [
      `结论保真度：${pctText(kpi.fidelity)}（不可压条目 ${kpi.unpinnableTotal} 条，硬覆盖 ${kpi.coveredHard} 条（其中 ${Math.max(0, kpi.coveredHard - (kpi.coverage?.legacyRejudged ?? 0))} 条账本里写着命中了哪些词）；标称覆盖 ${kpi.covered} 条，宽口径 ${pctText(kpi.fidelityLoose)}）`,
    ];
  if (kpi.coverage?.claimedButWeak) {
    lines.push(`⚠ 其中 ${kpi.coverage.claimedButWeak} 条标了覆盖但拿不出凭据（只跟通用词命中），不计入保真度。`);
  }
  if (kpi.coverage?.legacyRejudged > 0) {
    const words = (kpi.coverage.legacyRejudgedWords ?? []).map((row) => `${row.word}×${row.count}`).join("、");
    lines.push(
      `⚠ 其中 ${kpi.coverage.legacyRejudged} 条是历史标记、按当前尺子重判（账本没记凭据；尺子变了判定就会变）。当前尺子命中的词：${words || "（无）"}`,
    );
  }
  if (kpi.uncovered.length) {
    lines.push("未覆盖（这些推理一旦被压缩就再也重建不了）：");
    for (const row of kpi.uncovered.slice(0, 5)) {
      lines.push(`- [${row.tool}] ${row.reason}｜pin:${(row.pins ?? []).join(",").slice(0, 80)}｜${row.head}`);
    }
  }
  return lines.join("\n");
}

export { OUTCOME };
