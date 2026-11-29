/**
 * 七个场景，端到端跑真插件（不是跑"设计"）。
 *
 * 前三个对应 xaga 项目里真实发生过的事故，并且**构造了当时的假象**：
 *   1. 把工具链假象当事实 —— 全 0 输出 / exit 0 却带 Permission denied；
 *   2. 一次失败否定能力 —— 三种通道全失败，模型想就此判死；
 *   3. 压缩丢约束 —— 带 offset 和顺序约束的反汇编被当冗长日志。
 * 第四个是覆盖审计的产物：`autonomy_goal` 与 HTTP 面板此前零断言 ——
 * 「永不停止驱动器」的主接口从没被测过，等于没实现。
 * 第五个是纯语言层的事故 1：把「我没找到方法」写成「这条路不成立」——
 * 它不是工具输出分类问题，只能在锚点落盘那一刻拦。
 * 第六个是第二次覆盖审计：抓法从"grep 测试文件"升级到"grep 调用点"，
 * 于是抓到 `gateLevel` 与 `associationsFor` 两个零调用函数。
 * **第七个是插件自己的事故**：装进真 profile 后把自己和整个会话锁死。
 * 前六个场景都没能发现它 —— 因为它们只测"拦住没有"，没测"拦住之后还能不能活"。
 * 第八个是第三次覆盖审计的产物：这次不看"拦得住吗"，看"跑久了会不会烂"——
 * `.state` 无界增长、写了没接线的函数、catalog 元信息被当成工具。
 *
 * 判据不是"插件有没有打印正确的话"，而是"模型还能不能继续做危险的那一步"，
 * 以及"插件失效时会不会把工具链一起带走"。
 */

import { run as s1 } from "./s1-false-fact.mjs";
import { run as s2 } from "./s2-one-failure.mjs";
import { run as s3 } from "./s3-compression.mjs";
import { run as s4 } from "./s4-goal-and-panel.mjs";
import { run as s5 } from "./s5-negative-claim.mjs";
import { run as s6 } from "./s6-l2-evidence.mjs";
import { run as s7 } from "./s7-gate-livelock.mjs";
import { run as s8 } from "./s8-bounded-growth.mjs";
import { cleanupTempStates } from "./harness.mjs";

const started = Date.now();
const outcomes = [];

for (const [label, fn] of [
  ["场景 1 把假象当事实", s1],
  ["场景 2 一次失败否定能力", s2],
  ["场景 3 压缩丢约束", s3],
  ["场景 4 目标栈与面板", s4],
  ["场景 5 否定性断言闸门", s5],
  ["场景 6 L2 证据链", s6],
  ["场景 7 闸门自锁事故回归", s7],
  ["场景 8 有界增长与单一真源", s8],
]) {
  try {
    outcomes.push([label, await fn()]);
  } catch (error) {
    console.error(`\n[${label}] 未捕获异常：`);
    console.error(error?.stack ?? String(error));
    outcomes.push([label, false]);
  }
}

const elapsed = ((Date.now() - started) / 1000).toFixed(1);
console.log("\n================ 汇总 ================");
for (const [label, pass] of outcomes) console.log(`${pass ? "通过" : "失败"}  ${label}`);
const allPass = outcomes.every(([, pass]) => pass);
console.log(`\n${allPass ? "全部场景通过" : "有场景未通过"}（${elapsed}s）`);
// 临时状态目录收尾清掉：测试产物也不许留在项目里堆着。
if (allPass) cleanupTempStates();
process.exitCode = allPass ? 0 : 1;
