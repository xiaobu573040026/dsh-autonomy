/**
 * 并发首写锚点的 worker（第 50 轮外部审查 F3 的固化复现）。
 *
 * 为什么要单独一个进程：id 重复只在**多进程**下发生 —— 同进程里
 * 「读锚点 → 算 id → 追加」是同步代码，不会被其它调用插进来。真宿主的插件与
 * CLI 是两个进程，这才是真实形态。
 *
 * 用法：node write-anchor-worker.mjs <stateDir> <tag>
 */
import { writeAnchor } from "../../lib/core/anchors.js";

const [stateDir, tag] = process.argv.slice(2);
if (!stateDir || !tag) {
  console.error("用法：node write-anchor-worker.mjs <stateDir> <tag>");
  process.exit(2);
}

const record = writeAnchor(
  stateDir,
  {
    title: `并发首写样本 ${tag}`,
    fact: `并发首写样本 ${tag}：用来验证 id 分配与追加在同一把锁内完成，不会出现两条锚点同号`,
    triggers: ["并发首写", "id 唯一", tag],
    falsify: "如果 id 分配在锁外，会看到两条锚点拿到同一个 A-00x",
    links: [],
    kind: "fact",
    confidence: "probable",
  },
  { skipLinkCheck: true, allowFirstWithoutLinks: true },
);

process.stdout.write(JSON.stringify({ id: record.id }));
