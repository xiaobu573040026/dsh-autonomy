/**
 * 场景 2：一次失败就否定一个能力。
 *
 * 复刻 xaga 事故：投递载荷时只试了 skb / dgram 两种通道，就把整条路判死；
 * 第三种「root 配额的 add_key」根本没试过。
 *
 * 插件要拦住两件事：
 *  1. 结构上：同类失败攒够次数后，闸门升级为硬拦，模型不能靠"再试一次同样的东西"刷过；
 *     但必须始终保留自救通道（autonomy_* 与只读工具），否则变成死锁。
 *  2. 语言上：假设模板与工具可用性判定都必须区分「这里用不了」和「这个能力不存在」。
 */

import fs from "node:fs";
import path from "node:path";

import { apply } from "../../lib/index.js";
import { learnFromResult, flushCatalog } from "../../lib/core/catalog.js";
import { loadPending } from "../../lib/core/gate.js";
import { callTool, check, checkContains, exec, makeCtx, makeState, suite, tempState } from "./harness.mjs";

const DENIED = { content: [{ type: "text", text: "[exit code: 1] Operation not permitted" }] };

export async function run() {
  const box = suite("场景 2 · 一次失败否定能力");
  const stateDir = tempState("s2");
  const ctx = makeCtx();
  const state = makeState();
  apply(ctx, { stateDir, hardAfter: 3, maxOpen: 3, reportEvery: 0 });

  /* ------------------------------------------------ 1. 软闸门必须允许换样本重试 */
  await callTool(ctx, state, "pwsh", { command: "insmod payload_a.ko" }, DENIED);
  const retry = await callTool(ctx, state, "pwsh", { command: "modprobe payload_b" }, DENIED);
  check(
    "第一条假设未关时，换样本重试同一工具仍然放行（否则「试满 3 个样本」永远做不到）",
    retry.blocked === false,
    retry.decision.kind,
  );
  const two = loadPending(stateDir);
  check("两条不同路径的失败各自成为独立假设", two.length === 2, `${two.length} 条`);

  /* ------------------------------------------------ 2. 同指纹失败聚合，不刷屏 */
  await callTool(ctx, state, "pwsh", { command: "insmod payload_a.ko" }, DENIED);
  const afterRepeat = loadPending(stateDir);
  const repeated = afterRepeat.find((row) => String(row.args?.command ?? "").includes("payload_a"));
  check("重复同一条命令不新建假设（指纹聚合）", afterRepeat.length === 2, `${afterRepeat.length} 条`);
  check("重复会让 occurrences 累加", (repeated?.occurrences ?? 0) === 2, `occurrences=${repeated?.occurrences}`);

  /* ------------------------------------------------ 3. 重试豁免不覆盖不可逆操作 */
  const irreversible = await callTool(ctx, state, "pwsh", { command: "dd if=payload_evil of=/dev/mem" });
  check("软闸门里「换样本重试」的豁免不覆盖不可逆操作", irreversible.blocked === true, irreversible.decision.kind);
  checkContains("不可逆被拦时指出还有假设没关", irreversible.decision.reason, "待证伪假设");

  /* ------------------------------------------------ 4. 第三条路径 → 达到 maxOpen */
  await callTool(ctx, state, "pwsh", { command: "insmod payload_c.ko" }, DENIED);
  const pending = loadPending(stateDir);
  check("第三条独立路径成为第三条假设", pending.length === 3, `${pending.length} 条`);
  check("每条假设都带着「必须换 ≥3 个样本」的要求", pending.every((row) => (row.mustTest ?? []).length >= 3));
  check(
    "每条假设的措辞都把「工具链/参数/环境」与「能力不存在」并列，禁止二选一",
    pending.every((row) => String(row.hypothesis).includes("参数/环境/工具链") && String(row.hypothesis).includes("能力本身不存在")),
  );

  /* ------------------------------------------------ 3. maxOpen 触发硬拦 */
  // 第二拦截点的粒度是「同一条命令」，不是「同一个工具」。
  // 2026-11-28 真宿主事故：按工具名拦让 pwsh 与 edit 整类被锁死，连 `echo ok` 都
  // ABORTED_BEFORE_DISPATCH —— 同一个 pwsh 既能跑测试、也能查文件、也能自救，
  // 用工具名当粒度等于把整类能力判死刑（就是本插件该拦的那类判断）。
  const repeat = await callTool(ctx, state, "pwsh", { command: "insmod payload_c.ko" });
  check("达到上限后重复同一条命令被拦", repeat.blocked === true, repeat.decision.kind);
  checkContains("硬拦理由报出了假设条数", repeat.decision.reason, "3 条");
  checkContains("理由说明了「原样再跑一次不会产生新信息」", repeat.decision.reason, "同一条命令");

  const fresh = await callTool(ctx, state, "pwsh", { command: "echo probe" });
  check("换一条命令仍然放行（拦的是「重复」，不是「这个工具」）", fresh.blocked === false, fresh.decision.kind);

  const observational = await callTool(ctx, state, "toolbox", { action: "status" });
  // F4：真宿主事故里 hard 之后连 toolbox / skill / acp_status 都被拦，
  // 模型连自救的工具都拿不到。观测型工具现在**无条件**放行。
  check("硬拦阶段观测型工具仍然放行（拦推进不拦看清）", observational.blocked === false, observational.decision.kind);

  const selfHelp = await callTool(ctx, state, "autonomy_anchor", { action: "list" });
  check("自救工具 autonomy_anchor 在硬拦阶段仍可用（否则死锁）", selfHelp.blocked === false, selfHelp.decision.kind);

  /* ------------------------------------------------ 4. 锚点写入强制关联与反证 */
  await exec(ctx, "autonomy_anchor", {
    action: "write",
    title: "第一条锚点允许没有关联",
    fact: "空库时允许第一条锚点无 links，之后一律强制至少一条关联",
    triggers: ["锚点", "首条"],
    falsify: "若第二条锚点也能无 links 写入，则本规则失效",
    domain: "autonomy",
  });

  const orphan = await exec(ctx, "autonomy_anchor", {
    action: "write",
    title: "载荷投递通道不可用",
    fact: "skb 与 dgram 两种通道都失败了，所以投递这条路不成立",
    triggers: ["投递", "通道"],
    falsify: "若第三种通道成功，本结论作废",
    domain: "xaga",
  });
  checkContains("第二条锚点缺 links 被拒绝", orphan, "锚点被拒绝");
  checkContains("拒绝时回传候选关联供直接填", orphan, "候选关联");

  const badLink = await exec(ctx, "autonomy_anchor", {
    action: "write",
    title: "关联必须指向已存在的锚点",
    fact: "links 里写不存在的 id 会被拒绝，防止伪造关联",
    triggers: ["关联", "校验"],
    links: ["A-999"],
    falsify: "若 A-999 能写入成功，则本规则失效",
    domain: "autonomy",
  });
  checkContains("links 指向不存在的锚点被拒绝", badLink, "锚点被拒绝");

  const linked = await exec(ctx, "autonomy_anchor", {
    action: "write",
    title: "否定能力前必须试满三个样本",
    fact: "同一能力只试过 2 个样本不能判死；xaga 的 add_key 第三种通道从未尝试，却已把整条路否定",
    triggers: ["否定能力", "三个样本", "add_key"],
    links: ["A-001"],
    falsify: "若某次实测证明第三种通道也不存在，则本规则的前提需要修订",
    domain: "xaga",
    kind: "trap",
  });
  checkContains("给了 links 后写入成功", linked, "已写入 A-002");

  /* ------------------------------------------------ 4b. L2 硬约束：确认级结论必须有证据 */
  const noEvidence = await exec(ctx, "autonomy_anchor", {
    action: "write",
    title: "确认级结论必须有证据",
    fact: "confidence=verified 的锚点必须带 evidence，否则就是不可核查的断言",
    triggers: ["证据", "verified", "L2"],
    links: ["A-002"],
    falsify: "若 verified 不给 evidence 也能写入，本规则失效",
    domain: "autonomy",
    confidence: "verified",
  });
  checkContains("verified 锚点缺 evidence 被拒", noEvidence, "必须给 evidence");

  const withEvidence = await exec(ctx, "autonomy_anchor", {
    action: "write",
    title: "确认级结论必须有证据",
    fact: "confidence=verified 的锚点必须带 evidence，否则就是不可核查的断言",
    triggers: ["证据", "verified", "L2"],
    links: ["A-002"],
    falsify: "若 verified 不给 evidence 也能写入，本规则失效",
    domain: "autonomy",
    confidence: "verified",
    evidence: "test/scenarios/s2-one-failure.mjs:114 该断言本身即验证",
  });
  checkContains("带上 evidence 后写入成功", withEvidence, "已写入");

  const recallOut = await exec(ctx, "autonomy_recall", { query: "投递通道 add_key 样本", limit: 5 });
  checkContains("检索能命中锚点", recallOut, "A-002");
  checkContains("检索给出了命中原因", recallOut, "因为[");
  checkContains("检索能通过关联扩散到邻居", recallOut, "A-001");

  /* ------------------------------------------------ 5. 工具可用性的措辞纪律 */
  const catalogDir = tempState("s2-catalog");
  const catalogCtx = makeCtx();
  const catalogState = makeState();
  apply(catalogCtx, { stateDir: catalogDir, gateEnabled: false });

  for (let i = 0; i < 3; i += 1) {
    await callTool(catalogCtx, catalogState, "fastboot", { command: `flash boot${i}.img` }, DENIED);
  }
  const scan = await exec(catalogCtx, "autonomy_scan", { action: "status" });
  checkContains("三次全失败的工具被判为 suspect-unusable", scan, "suspect-unusable");
  checkContains("判定文案明确「这是这里用不了，不是不存在」", scan, "这里用不了");
  checkContains("并复述第二十原则", scan, "至少换 3 个样本");

  const diff = await exec(catalogCtx, "autonomy_scan", { action: "diff" });
  checkContains("能力增量视图报告被观测过的工具数", diff, "共");
  checkContains("能力增量视图点出可疑不可用", diff, "可疑不可用");

  /* ------------------------------------------------ 6. 能力清单发现（模块 6 的第二信号） */
  // 宿主不给我们枚举工具注册表的接口，但 toolbox / skill_catalog 的输出里写着答案。
  const TOOLBOX_OUTPUT = [
    "| id | category | purpose |",
    "|---|---|---|",
    "| jadx | android | dex 反编译 |",
    "| frida | instrumentation | 动态插桩 |",
    "",
    "MCP 工具：mcp__windows__Screenshot、mcp__github__search_repositories",
  ].join("\n");
  await callTool(catalogCtx, catalogState, "toolbox", { action: "catalog" }, { content: [{ type: "text", text: TOOLBOX_OUTPUT }] });

  const scanAfter = await exec(catalogCtx, "autonomy_scan", { action: "status" });
  checkContains("从 toolbox 输出里读到外部工具名", scanAfter, "jadx");
  checkContains("从输出里读到 MCP 工具名", scanAfter, "mcp__windows__Screenshot");
  checkContains("能力清单会说明来源是真实输出", scanAfter, "真实工具输出");

  // 反面：普通工具输出里满是反引号标识符，绝不能被当成工具名登记。
  // 注意这里必须用**全小写**的伪工具名：正则本身就只认小写，
  // 用 useState 这种大写名做对照是空断言 —— 它会被大小写挡住，而不是被白名单挡住。
  const NOISE = "| usestate | 状态钩子 |\n- `usememo`: 缓存钩子";
  await callTool(catalogCtx, catalogState, "read", { file_path: "src/app.js" }, { content: [{ type: "text", text: NOISE }] });
  // 第 37 轮起，工具统计的写盘是节流的（内存是真源，每 20 次或每 5 秒落盘一次）。
  // 下面这句是**直接读磁盘**，所以必须先显式 flush，否则读到的是还没落盘的状态
  // （实测：场景 2 因此报 ENOENT: tools.json 不存在）。
  flushCatalog(catalogDir, { force: true });
  const toolsJson = JSON.parse(fs.readFileSync(path.join(catalogDir, "tools.json"), "utf8"));
  const discoveredNames = JSON.stringify(toolsJson.discovered ?? {});
  check("普通工具输出不会被误当成能力清单", !discoveredNames.includes("usestate"), discoveredNames.slice(0, 160));
  check("普通工具输出里的 skill 样式行也不会被登记", !discoveredNames.includes("usememo"), discoveredNames.slice(0, 160));

  // 负对照的负对照：确认上面两条不是"正则根本匹配不上"造成的假通过。
  // 同一段噪声文本若来自 toolbox，就必须被登记 —— 否则说明这段断言什么也没测。
  const fromNoiseSource = learnFromResult(catalogDir, { name: "toolbox" }, NOISE, "call-noise");
  check("同一段噪声文本从 toolbox 出来时确实会被解析（证明白名单才是拦截原因）", Array.isArray(fromNoiseSource) && fromNoiseSource.length > 0, JSON.stringify(fromNoiseSource));

  return box.report();
}
