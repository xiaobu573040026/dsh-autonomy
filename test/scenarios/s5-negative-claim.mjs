/**
 * 场景 5：把「我没找到方法」说成「这条路不成立」。
 *
 * 这是 xaga 项目里最贵的一次错误 —— 不只是结论错，而是**措辞**让整条路径被放弃：
 * add_key 返回的是 EDQUOT（配额），被读成 SELinux DENIED；只试了 skb / dgram 两条通道，
 * 第三种「root 配额的 add_key」从没试过，却已经写成「投递通道不成立」。
 *
 * 六个事故里只有这一条是纯语言层的，所以它不能靠工具输出分类（judge.js）拦住 ——
 * 必须在**锚点落盘的那一刻**拦住：否定性断言要么带 ≥3 个样本，要么改写成
 * 「暂未找到方法（试过 X、Y）」这种诚实措辞。两条路都通，但「不成立」这个说法
 * 从此不再免费。
 *
 * 对应 AGENTS.md 第十四原则（三种陈述不得混用）与第二十原则（否定能力前试 3 个样本）。
 */

import { apply } from "../../lib/index.js";
import { isNegativeClaim, loadAnchors } from "../../lib/core/anchors.js";
import { check, checkContains, exec, makeCtx, makeState, suite, tempState } from "./harness.mjs";

export async function run() {
  const box = suite("场景 5 · 否定性断言闸门");
  const stateDir = tempState("s5");
  const ctx = makeCtx();
  const state = makeState();
  apply(ctx, { stateDir, gateEnabled: false });

  /* ------------------------------------------------ 0. 检测器本身必须先对 */
  check("检测器认出「不成立」", isNegativeClaim("这条载荷投递通道不成立") === true);
  check("检测器认出事故原话「无法复用」", isNegativeClaim("vendor 的 .so 无法复用") === true);
  check("检测器认出英文 not possible", isNegativeClaim("reusing the vendor .so is not possible") === true);
  check(
    "检测器不把「暂未找到方法」当成否定性断言（诚实措辞必须能写进去）",
    isNegativeClaim("暂未找到方法，试过 skb 与 dgram 两条通道") === false,
  );
  check(
    "检测器不把普通事实当成否定性断言",
    isNegativeClaim("add_key 的第三种通道是 root 配额，尚未尝试") === false,
  );

  /* ------------------------------------------------ 1. 先立一条地基锚点 */
  const base = await exec(ctx, "autonomy_anchor", {
    action: "write",
    title: "载荷投递有三条候选通道",
    fact: "add_key 有三种配额类型，其中 root 配额那条在本机上尚未尝试过，因此不能把整条路判死",
    triggers: ["add_key", "载荷投递", "通道"],
    falsify: "若确认三条通道全部实测失败，则本条需要更新为「已试三条」",
    domain: "xaga",
    kind: "fact",
  });
  checkContains("地基锚点写入成功", base, "已写入 A-001");

  /* ------------------------------------------------ 2. 否定性结论：无样本必须被拒 */
  const noSamples = await exec(ctx, "autonomy_anchor", {
    action: "write",
    title: "vendor 的 .so 无法复用",
    fact: "vendor 的 .so 在 profile 编译内嵌后无法复用，所以整条路不成立",
    triggers: ["vendor", "so", "复用"],
    links: ["A-001"],
    falsify: "若用 YUECHU_ACK 就能让 .so 独立运行，则本条作废",
    domain: "xaga",
    kind: "trap",
    confidence: "verified",
    evidence: "xaga-release/ 目录下的三次 profile 编译产物",
  });
  checkContains("否定性断言无 samples 被拒", noSamples, "否定性结论必须给 samples");
  checkContains("拒绝文案点明这是 AGENTS.md 第二十原则", noSamples, "第二十原则");
  checkContains("拒绝文案复刻事故原话（EDQUOT 被误判成 SELinux DENIED）", noSamples, "EDQUOT");
  checkContains("拒绝文案给出诚实替代路径", noSamples, "暂未找到方法");

  /* ------------------------------------------------ 3. 只给 2 条样本仍然不够 */
  const twoSamples = await exec(ctx, "autonomy_anchor", {
    action: "write",
    title: "vendor 的 .so 无法复用",
    fact: "vendor 的 .so 在 profile 编译内嵌后无法复用，所以整条路不成立",
    triggers: ["vendor", "so", "复用"],
    links: ["A-001"],
    falsify: "若用 YUECHU_ACK 就能让 .so 独立运行，则本条作废",
    domain: "xaga",
    kind: "trap",
    samples: [
      "profile 编译内嵌：so 加载即 abort，日志见 xaga-release/build.log",
      "adb push 后 dlopen：返回 dlopen failed: library not found",
    ],
  });
  checkContains("只有 2 条样本仍被拒（第二十原则要求 3）", twoSamples, "当前 2 条");
  checkContains("拒绝文案告诉他还差几条（不是只说不够）", twoSamples, "还差 1 条");

  /* ------------------------------------------------ 4. 样本写不清楚也不行 */
  const shortSamples = await exec(ctx, "autonomy_anchor", {
    action: "write",
    title: "vendor 的 .so 无法复用",
    fact: "vendor 的 .so 在 profile 编译内嵌后无法复用",
    triggers: ["vendor", "so"],
    links: ["A-001"],
    falsify: "若某次实测能复用，本条作废",
    domain: "xaga",
    kind: "trap",
    samples: ["skb", "dgram", "profile 编译内嵌后加载即崩溃"],
  });
  checkContains("样本条目太短被拒（无法复核试的是什么）", shortSamples, "太短");

  /* ------------------------------------------------ 5. 给满 3 条样本才放行 */
  const threeSamples = await exec(ctx, "autonomy_anchor", {
    action: "write",
    title: "vendor 的 .so 无法直接复用",
    fact: "vendor 的 .so 在三种加载方式下都无法复用，需要 YUECHU_ACK 环境变量才独立运行",
    triggers: ["vendor", "so", "复用", "YUECHU_ACK"],
    links: ["A-001"],
    falsify: "若发现第四种加载方式可以直接运行，本条作废",
    domain: "xaga",
    kind: "trap",
    samples: [
      "profile 编译内嵌：加载即 abort，见 xaga-release/build.log 第 42 行",
      "adb push 后 dlopen：dlopen failed: library not found",
      "普通 LD_PRELOAD：符号未解析，进程启动 3 秒后退出",
    ],
  });
  checkContains("给满 3 条样本后写入成功", threeSamples, "已写入 A-002");

  const anchors = loadAnchors(stateDir);
  const written = anchors.find((row) => row.id === "A-002");
  check("样本被持久化（不是只校验一下就丢）", Array.isArray(written?.samples) && written.samples.length === 3, `${written?.samples?.length} 条`);
  check("记录里标了 negativeClaim，便于日后审计", written?.negativeClaim === true);

  /* ------------------------------------------------ 6. 诚实措辞不需要样本 */
  const honest = await exec(ctx, "autonomy_anchor", {
    action: "write",
    title: "root 配额的 add_key 仍未尝试",
    fact: "暂未找到方法让 root 配额的 add_key 通过，试过 skb 与 dgram 两条通道",
    triggers: ["add_key", "root 配额", "未尝试"],
    links: ["A-001"],
    falsify: "若找到 root 配额通道的用法，本条应升级为 fact 并补样本",
    domain: "xaga",
    kind: "hypothesis",
  });
  checkContains("诚实措辞（暂未找到方法）不需要 samples 就能写", honest, "已写入 A-003");
  const honestRow = loadAnchors(stateDir).find((row) => row.id === "A-003");
  check("诚实措辞的锚点 negativeClaim 为空", honestRow?.negativeClaim == null, String(honestRow?.negativeClaim));

  /* ------------------------------------------------ 7. 非否定性断言带样本也合法 */
  const positiveWithSamples = await exec(ctx, "autonomy_anchor", {
    action: "write",
    title: "三条通道的配额类型各不相同",
    fact: "skb / dgram / root 三种 add_key 通道走不同配额，失败码因此不可直接比较",
    triggers: ["配额", "失败码", "add_key"],
    links: ["A-001"],
    falsify: "若三条通道返回同一失败码，本条作废",
    domain: "xaga",
    samples: [
      "skb 通道：返回 EDQUOT，配额 200 字节",
      "dgram 通道：返回 EDQUOT，配额 20 字节",
      "root 通道：未尝试",
    ],
  });
  checkContains("肯定性断言带 samples 正常写入", positiveWithSamples, "已写入 A-004");

  return box.report();
}
