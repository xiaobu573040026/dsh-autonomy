/**
 * 反复原子写同一个文件的 worker（第 50 轮 writeAtomic 校验位置缺陷的复现）。
 *
 * 两个进程写**不同大小**的内容：如果字节校验读的是 rename 之后的目标路径，
 * 就会拿到对方那份，于是「别人写得更大」被误报成「我写坏了」。
 * 修好之后两边都不该抛错 —— 至于最终留下谁的内容不重要（last writer wins 是账本语义）。
 */
import { writeAtomic } from "../../lib/core/store.js";

const [file, sizeArg, roundsArg] = process.argv.slice(2);
const size = Number(sizeArg);
const rounds = Number(roundsArg ?? 30);
if (!file || !Number.isFinite(size) || size <= 0) {
  console.error("用法：node write-atomic-worker.mjs <file> <size> [rounds]");
  process.exit(2);
}

const payload = "x".repeat(size);

try {
  for (let i = 0; i < rounds; i += 1) {
    writeAtomic(file, `${payload}-${String(i).padStart(4, "0")}`);
  }
  process.stdout.write(JSON.stringify({ ok: true, rounds, size }));
} catch (error) {
  console.error(String(error?.message ?? error));
  process.exit(1);
}
