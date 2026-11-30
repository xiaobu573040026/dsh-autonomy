// 并发测试用 worker：只做一件事 —— 给同一个目标加一条 note。
// 用来量「updateObjective 是读全量→改→写全量」时的真实丢更新数。
// 注意 import 说明符用相对路径（fixtures 在 test/fixtures/ 下），不要写 Windows 绝对路径：
// 那样 ESM 会报 ERR_UNSUPPORTED_ESM_URL_SCHEME，worker 一行都写不出去，测试会假装「没丢」。
import { updateObjective } from "../../lib/core/driver.js";

const [stateRoot, id, i] = process.argv.slice(2);
try {
  updateObjective(stateRoot, id, { note: `worker ${i}` });
  process.stdout.write("OK");
} catch (error) {
  process.stderr.write(String(error?.message ?? error));
  process.exit(3);
}
