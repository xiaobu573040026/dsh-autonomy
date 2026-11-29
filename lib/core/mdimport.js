/**
 * mdimport.js —— 把 `work/refs/ANCHORS.md` 这种 Markdown 锚点库读进插件的锚点网络，
 * 也能把插件里的锚点导回同一种 Markdown。
 *
 * 为什么需要（2026-11-29 审查的实质发现）：
 * 项目里其实有**两套锚点**：
 *   - 人写的那套在 `work/refs/ANCHORS.md`（174 个 `### A-xxx` 块，AGENTS.md 第六原则的产物）；
 *   - 插件那套在 `.state/anchors/<domain>.jsonl`（`autonomy_anchor` 写的，检索靠它）。
 * 两者互不相通：面板上「锚点 0 条」，用户头脑里「我写了一百多条」。这不是显示问题，
 * 是模块 3 的核心功能在真机上等于空的 —— 换了会话、重启了宿主，`autonomy_recall`
 * 一条也召不回。所以必须有一条**双向**通道。
 *
 * 解析规则来自 ANCHORS.md 的真实格式（不是设计稿）：
 * ```
 * ### A-001 设备与内核基线
 * - **触发词**：xaga / 机型 / 内核版本
 * - **事实**：Redmi Note 11T Pro = `xaga`，……
 *   续行缩进两格，接在上一字段后面
 * - **关联**：→ A-002（符号解码）、→ A-020（KASLR）
 * - **文件**：`work/os2/map.txt`
 * - **反证条件**：若某内核解出的偏移与实测不符 → ……
 * ```
 */
import fs from "node:fs";
import path from "node:path";
import { writeAnchor, loadAnchors, rebuildIndex, anchorFile, CONFIDENCE, KIND } from "./anchors.js";
import { mutateJsonl } from "./store.js";
/**
 * ANCHORS.md 里**四种格式混用**（实测 174 个块，不是设计稿）：
 *   `- **触发词**：…`            ← A-001..A-033
 *   `- **事实**（待验证假设…）：…` ← 粗体后面带括号说明
 *   `触发词：…` / `事实：…`       ← A-DSH73 之后，**没有 `- ` 前缀**
 *   `- **动作**：…` / `- **教训**：…` ← 有些条目本来就写不出「事实」
 * 正则必须一次吃下这些，否则 174 个块里只有 6 个能解析（第一次跑就是这个结果）。
 */
const FIELD =
  /^(?:-\s+)?(?:\*\*)?(触发词|事实|关联锚点|关联|文件|反证条件|置信度|类型|验证方式|动作|教训|下一步|结论|修法|结果|原因|机制)(?:\*\*)?(?:\s*[（(][^）)]*[）)])?\s*[:：]\s*([\s\S]*)$/;
const BLOCK = /^#{3,4}\s+(A-[A-Za-z0-9]+)\s+(.+?)\s*$/;
const DOMAIN_HEADING = /^##\s+[一二三四五六七八九十]+[、.]\s*(.+?)\s*$/;

/** 触发词一行里可能用 `/`、`，`、`,`、`、` 或空格分隔。 */
function splitTriggers(text) {
  return String(text ?? "")
    .split(/[/、，,]|\s{2,}/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && s.length <= 24)
    .slice(0, 12);
}

/**
 * `→ A-002（符号解码）、→ A-020` → ['A-002','A-020']
 *
 * 编号要归一化：Markdown 里 `A-DSH7` 和 `A-DSH07` 指同一条，而库里的 id 是零填充的
 * （实测导入时报 `A-DSH13 缺 A-DSH7`，就是这个：写法不同、指向同一条）。
 */
function splitLinks(text) {
  const out = [];
  for (const match of String(text ?? "").matchAll(/A-[A-Za-z]*\d+/g)) {
    const id = match[0]
      .toUpperCase()
      .replace(/^(A-[A-Z]*-?)0*(\d+)$/, (all, prefix, digits) => `${prefix}${String(digits).padStart(prefix === "A-" ? 3 : 2, "0")}`);
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

function splitFiles(text) {
  return String(text ?? "")
    .split(/[、,]\s*|\s{2,}/)
    .map((s) => s.replace(/^`|`$/g, "").trim())
    .filter(Boolean)
    .slice(0, 8);
}

/**
 * 解析 ANCHORS.md。返回 `{ entries, sections, blocks }`：
 *  - `entries` 是能直接喂给 `writeAnchor` 的草稿（带 `id` / `domain`）；
 *  - `sections` 是二级标题名（用来给 domain 兜底）；
 *  - `blocks` 是原始块数（含被跳过的），报告里要显示，不能只报成功数。
 */
export function parseAnchorsMarkdown(text) {
  const lines = String(text ?? "").replace(/\r\n/g, "\n").split("\n");
  const entries = [];
  const sections = [];
  let section = "";
  let current = null;
  let field = "";

  const flush = () => {
    if (!current) return;
    // 「事实」缺了就退到「动作 / 教训 / 结论 / 下一步」——这些块本来就用另一种写法
    // 表达同一件事，直接判成无效等于把它们从记忆里删掉（A-068 只写了「动作」）。
    const fact =
      String(current.fields["事实"] ?? "").trim() ||
      String(current.fields["动作"] ?? "").trim() ||
      String(current.fields["教训"] ?? "").trim() ||
      String(current.fields["结论"] ?? "").trim() ||
      String(current.fields["下一步"] ?? "").trim();
    if (!fact) {
      current.incomplete = "缺少「事实」字段（也没有动作/教训/结论可退）";
    }
    entries.push({
      id: current.id,
      title: current.title,
      domain: "",
      // 所在二级标题在 flush 时就带出来 —— 事后反查顺序会把所有块的 domain 压成同一个。
      section,
      triggers: splitTriggers(current.fields["触发词"]),
      fact,
      links: splitLinks(current.fields["关联"]),
      files: splitFiles(current.fields["文件"]),
      falsify: (current.fields["反证条件"] ?? "").trim() || "若这条为假，会看到与「事实」相反的现象",
      // 置信度：Markdown 里写了 verified 也要看有没有证据 —— 导入的是历史记录，
      // 没有 evidence 就只能是 probable（确认级结论没有证据不能进交付物）。
      confidence: String(current.fields["置信度"] ?? "").includes("verified") && String(current.fields["置信度"] ?? "").includes("证据") ? "verified" : "probable",
      kind: KIND.has(String(current.fields["类型"] ?? "").trim()) ? String(current.fields["类型"]).trim() : "fact",
      incomplete: current.incomplete ?? null,
    });
    current = null;
    field = "";
  };

  for (const line of lines) {
    const domainMatch = line.match(DOMAIN_HEADING);
    if (domainMatch) {
      flush();
      section = domainMatch[1].trim();
      sections.push(section);
      continue;
    }
    const blockMatch = line.match(BLOCK);
    if (blockMatch) {
      flush();
      current = { id: blockMatch[1].toUpperCase(), title: blockMatch[2].trim(), fields: {}, domain: "", incomplete: null };
      continue;
    }
    if (!current) continue;
    const fieldMatch = line.match(FIELD);
    if (fieldMatch) {
      // A-DSH10 那种块里有三条 `- 事实：`（同一字段写多次）。
      // 覆盖只剩最后一条 —— 前面两条是真事实，丢了比不导更糟。
      field = fieldMatch[1] === "关联锚点" ? "关联" : fieldMatch[1];
      const incoming = fieldMatch[2];
      current.fields[field] = current.fields[field] ? `${current.fields[field]} ${incoming}` : incoming;
      continue;
    }
    // 续行：不是新字段、不是新块、不是分隔线、不是空行 → 接回上一字段。
    // 包括 ``` 代码块与无缩进正文 —— A-065 的「事实」正文全在代码块里，
    // 只认缩进的话那一条会变成「缺少事实」被丢掉。
    if (field && line.trim() && !/^---+$/.test(line.trim()) && !line.startsWith("#")) {
      current.fields[field] = `${current.fields[field] ?? ""} ${line.trim()}`.trim();
      continue;
    }
    if (!line.trim()) field = "";
  }
  flush();

  // domain：Markdown 没有显式域字段，用**所在二级标题**推导（flush 时已带上 section）。
  for (const entry of entries) entry.domain = slugDomain(entry.section || "general");
  return { entries, sections, blocks: entries.length };
}

function slugDomain(text) {
  const raw = String(text ?? "")
    .replace(/[（(].*?[）)]/g, "")
    .trim();
  if (!raw) return "general";
  // 中文标题不能用拼音猜（猜错比 general 更糟），统一落到 general，再按 id 前缀细分。
  if (/[\u4e00-\u9fff]/.test(raw)) return "refs";
  return raw.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "general";
}

/**
 * 批量导入。**两阶段**，原因是实测出来的：
 *
 * 阶段 A —— 先把所有条目写进去，`links` 一律留空。Markdown 里的 `→ A-002`
 *   常常指向同一份文件里**更靠后的块**，边写边校验只会把关联裁掉：第一次跑
 *   （边写边校验 + 三轮重试）的结果是 143/174 条关联被裁、77 条找不到目标。
 * 阶段 B —— 所有 id 都到位了，再回到各自的 domain 文件里补 `links`，
 *   只保留真的存在的（不存在的进 `droppedLinks` 报告，**不静默丢**）。
 *
 * 判据：导入结束后 `loadAnchors` 数量 == `imported + preexisting`，
 * 且 `relinked` 条真的带上了 links —— 两条都由测试断言。
 */
export function importAnchors(stateRoot, entries, { skipIncomplete = true } = {}) {
  const report = { imported: 0, duplicate: 0, skipped: [], relinked: 0, droppedLinks: [], rounds: 0 };
  const known = new Set(loadAnchors(stateRoot).map((row) => row.id));
  const wanted = [];

  for (const entry of entries) {
    if (!entry.id || !entry.title || !entry.fact) {
      report.skipped.push({ id: entry.id ?? "?", reason: entry.incomplete ?? "缺少 id / 标题 / 事实" });
      continue;
    }
    if (skipIncomplete && entry.incomplete) {
      report.skipped.push({ id: entry.id, reason: entry.incomplete });
      continue;
    }
    if (known.has(entry.id)) {
      report.duplicate += 1;
      continue;
    }
    wanted.push(entry);
  }

  // ---- 阶段 A：写入（links 留空） ----
  const written = [];
  for (const entry of wanted) {
    try {
      writeAnchor(
        stateRoot,
        {
          id: entry.id,
          title: entry.title,
          fact: entry.fact,
          triggers: entry.triggers?.length ? entry.triggers : [entry.title.slice(0, 8)],
          links: [],
          falsify: entry.falsify,
          confidence: entry.confidence,
          kind: entry.kind,
          domain: entry.domain,
          files: entry.files,
          source: "import:ANCHORS.md",
        },
        // 导入的是已存在的库：允许无 links（Markdown 里的孤点本来就是孤点，
        // 关联由阶段 B 统一补），并且先不重建索引 —— 174 条逐条重建是 O(n²)。
        // `allowNegativeWithoutSamples`：历史条目当年没记样本，导入时带标记放行
        // （record.missingSamples=true），既不丢也不装合格。
        {
          allowFirstWithoutLinks: true,
          skipLinkCheck: true,
          skipIndex: true,
          allowNegativeWithoutSamples: true,
        },
      );
      known.add(entry.id);
      written.push(entry);
      report.imported += 1;
    } catch (error) {
      report.skipped.push({ id: entry.id, reason: String(error?.message ?? error) });
    }
  }

  // ---- 阶段 B：补 links ----
  const byDomain = new Map();
  for (const entry of written) {
    if (!byDomain.has(entry.domain)) byDomain.set(entry.domain, []);
    byDomain.get(entry.domain).push(entry);
  }
  for (const [domain, list] of byDomain) {
    const wantedById = new Map(list.map((entry) => [entry.id, entry]));
    try {
      mutateJsonl(anchorFile(stateRoot, domain), (rows) => {
        for (const row of rows) {
          const entry = wantedById.get(row.id);
          if (!entry) continue;
          const keep = entry.links.filter((id) => known.has(id) && id !== row.id);
          const dropped = entry.links.filter((id) => !known.has(id) || id === row.id);
          if (dropped.length) report.droppedLinks.push({ id: row.id, missing: dropped });
          if (keep.length !== (row.links ?? []).length) {
            row.links = keep;
            row.updatedAt = new Date().toISOString();
            report.relinked += 1;
          }
        }
        return rows;
      });
    } catch (error) {
      report.skipped.push({ id: `domain:${domain}`, reason: `补 links 失败：${error?.message ?? error}` });
    }
  }

  rebuildIndex(stateRoot);
  return report;
}

/** 导入一个 Markdown 文件。 */
export function importAnchorsFile(stateRoot, file) {
  const text = fs.readFileSync(file, "utf8");
  const parsed = parseAnchorsMarkdown(text);
  const report = importAnchors(stateRoot, parsed.entries);
  return { ...report, blocks: parsed.blocks, file: path.resolve(file) };
}

/** 导出成同一种 Markdown —— 让用户继续在 ANCHORS.md 里写，也能把插件写的带回去。 */
export function exportAnchorsMarkdown(stateRoot, { title = "ANCHORS.md — 锚点网络（导出）" } = {}) {
  const anchors = loadAnchors(stateRoot);
  const byDomain = new Map();
  for (const row of anchors) {
    if (!byDomain.has(row.domain)) byDomain.set(row.domain, []);
    byDomain.get(row.domain).push(row);
  }
  const out = [
    `# ${title}`,
    "",
    "> 由 `node bin/autonomy.mjs export <file>` 从 `.state/anchors/*.jsonl` 生成。",
    "> 改了这份文件可以再 `import` 回去；已存在的 id 会被跳过（幂等）。",
    "",
    "---",
    "",
  ];
  let index = 0;
  for (const [domain, rows] of byDomain) {
    index += 1;
    out.push(`## ${index}、${domain}`, "");
    for (const row of rows) {
      out.push(`### ${row.id} ${row.title}`);
      out.push(`- **触发词**：${(row.triggers ?? []).join(" / ") || "（无）"}`);
      out.push(`- **事实**：${row.fact}`);
      out.push(`- **关联**：${(row.links ?? []).map((id) => `→ ${id}`).join("、") || "→ （无）"}`);
      if (row.files?.length) out.push(`- **文件**：${row.files.map((f) => `\`${f}\``).join("、")}`);
      out.push(`- **反证条件**：${row.falsify}`);
      out.push(`- **置信度**：${row.confidence}${row.evidence ? `（证据：${row.evidence}）` : ""}`);
      out.push("");
    }
  }
  return { text: out.join("\n"), count: anchors.length, domains: byDomain.size };
}
