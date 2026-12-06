/**
 * 并发推翻同一条锚点的 worker（第 50 轮外部审查 F7 的固化复现）。
 *
 * 为什么要单独一个进程：`supersedeAnchor` 的「这条还活着吗」判断以前只在锁外做一次抓照，
 * 两个进程都能通过它，后到的会把先到的 reason 覆盖掉。真宿主里插件与 CLI 就是两个进程。
 *
 * 退出码：0 = 成功推翻；3 = 以「已于…失效」被拒（期望）；4 = 其它错误。
 *
 * 用法：node supersede-worker.mjs <stateDir> <anchorId>
 */
import fs from "node:fs";
import { supersedeAnchor, loadAnchors } from "../../lib/core/anchors.js";

const [stateDir, id, startAtRaw, readyFile] = process.argv.slice(2);
if (!stateDir || !id) {
  console.error("用法：node supersede-worker.mjs <stateDir> <anchorId> [startAtEpochMs] [readyFile]");
  process.exit(2);
}

// 预热：先把分片读进页缓存，再对齐起跑。
try {
  loadAnchors(stateDir);
} catch {
  /* 预热失败不影响主流程 */
}

// 告诉测试「我已经启动完了」。node 冷启动 + 模块加载在负载高时能到几百毫秒，
// 测试若用固定延时猜这个时间，猜短了就等于两个 worker 先后执行 —— 那时后到的在锁外就被拦，
// 「锁内有没有重查」表现完全一样，变异体测不出来（第 50 轮实测：全量 verify 下 28/29 反复出现）。
if (readyFile) {
  try {
    fs.writeFileSync(readyFile, "1", "utf8");
  } catch {
    /* 写不出来也不能卡死主流程 */
  }
}

// 对齐起跑线：两个 worker 的 spawn 有先后，后到的那个会在**锁外**就读到「已经失效」，
// 于是根本没进锁 —— 那样即使锁内不重查，测试也会绿（第 50 轮实测：26/27）。
// 传**绝对时刻**而不是相对延时，两边才真正同一瞬间动手；相对延时会被 spawn 间隔整体平移。
const startAt = Math.max(0, Number(startAtRaw) || 0);
if (startAt > 0) {
  while (Date.now() < startAt) {
    /* 忙等：这里要的是精确对齐，sleep 的调度粒度不够 */
  }
}

try {
  supersedeAnchor(stateDir, id, {
    reason: "并发推翻：另一位写者已经先声明它失效，这里只验证「只能成功一次」",
  });
  process.exit(0);
} catch (error) {
  const message = String(error?.message ?? error);
  process.stderr.write(message);
  process.exit(message.includes("已于") ? 3 : 4);
}
