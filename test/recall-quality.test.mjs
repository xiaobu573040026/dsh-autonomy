/**
 * recall-quality.test.mjs —— 证明「锚点召回准」，而不只是「能召回」。
 *
 * 为什么需要这个文件：模块 3（锚点记忆网络）是用户最核心的诉求，
 * 但在建立这个文件之前，所有断言只证明 `recall()` 返回了东西，
 * 没有一条证明「返回的第一条是对的」。一个把随机条目排第一的检索，
 * 和没有检索是同一种东西 —— 只是后者不会骗人。
 *
 * 判据（写死，不事后调整）：
 *   1. 10 个查询的 Top-1 必须 ≥ 8 条命中
 *   2. 同样 20 条数据、相反写入顺序 → 同一查询的 top-3 必须完全一致
 *   3. 无关查询不该凭空召回高分条目
 *   4. domain 过滤时该域优先
 *   5. 已知会漏的换词查询**单列为 known-miss 断言** —— 将来修好了这里会红，
 *      提醒我更新认知，而不是让它悄悄变成一条永远绿的噪声
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { writeAnchor, recall } from "../lib/core/anchors.js";

const PACKAGE_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TMP_ROOT = path.join(PACKAGE_ROOT, ".test-tmp", "recall-quality");

function freshState(label) {
  const dir = path.join(TMP_ROOT, label);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(path.join(dir, "anchors"), { recursive: true });
  return dir;
}

/** 20 条锚点：4 个域，每域 5 条，组内连成小链。 */
const SEEDS = [
  { title: "pre-step 注入必须交回 next", triggers: ["pre-step", "waterfall", "注入"], fact: "agent/pre-step 是 waterfall，不调 next() 会让宿主抛 Cannot read properties of undefined (reading 'kind')", domain: "dsh" },
  { title: "工具定义必须带 output", triggers: ["output", "工具注册", "render"], fact: "宿主校验必须声明 output { schema, render, presentationMeta? }，否则 register 抛错且工具不可见", domain: "dsh" },
  { title: "装上了不等于启用了", triggers: ["启用", "bundles", "安装"], fact: "profile package.json 的 dependencies 与 dsh.profile.bundles 是两件事，只装不列不加载", domain: "dsh" },
  { title: "改源码不等于改运行中的插件", triggers: ["重启", "源码", "生效"], fact: "宿主在进程启动时快照插件代码，改完必须重启并用 verify-host 判 stale-code-needs-restart", domain: "dsh" },
  { title: "客户端槽位要按包名守卫", triggers: ["槽位", "client", "面板"], fact: "plugins.detail.section 对每个详情页都挂载，不按 subject.pkg.name 守卫会把卡片画到别的插件上", domain: "dsh" },
  { title: "cred 只在高版本内核偏移稳定", triggers: ["cred", "offset", "task_struct"], fact: "5.10 上 OFF_TASK_REAL_CRED 为 0x778、OFF_TASK_CRED 为 0x780，跨版本必须重新量", domain: "kernel" },
  { title: "keyctl_read 小 buffer 读到全 0", triggers: ["keyctl", "buffer", "全零"], fact: "buffer 小于载荷时内核只回长度，读出来是全 0，看起来像「key 不存在」其实是 buffer 太小", domain: "kernel" },
  { title: "add_key 的 EDQUOT 不是 SELinux", triggers: ["add_key", "EDQUOT", "配额"], fact: "EDQUOT 表示 root 配额耗尽，与 SELinux DENIED 是完全不同的两件事，误判会否掉整条通道", domain: "kernel" },
  { title: "只读页写入两次崩在顺序", triggers: ["rodata", "store", "顺序"], fact: "__rb_erase_augmented 两笔 store 必须先 0x8 后 0x0，否则撞只读页崩溃用时 3.2ms", domain: "kernel" },
  { title: "getuid 不反映 cred 改动", triggers: ["getuid", "cred", "观测"], fact: "改 cred 之后 getuid() 与 /proc/status 都不变，用它们验证等于没验证", domain: "kernel" },
  { title: "adb shell 会吃掉管道里的竖线", triggers: ["adb", "grep", "管道"], fact: "adb shell 把未加引号的 | 当成本地管道，grep -E 的竖线会被拆坏", domain: "android" },
  { title: "toybox ls 在大文件上段错误", triggers: ["toybox", "ls", "段错误"], fact: "设备上的 toybox ls 对超大目录会崩，换成 find 或分页", domain: "android" },
  { title: "rootd 会继承 stdout 导致假死", triggers: ["rootd", "stdout", "卡住"], fact: "等待 adb shell 返回时看起来卡住，其实只是 rootd 继承了 stdout 管道", domain: "android" },
  { title: "fastboot flash 不可逆", triggers: ["fastboot", "刷机", "不可逆"], fact: "刷分区失败可能变砖，属于做完就回不来的操作，必须留证据", domain: "android" },
  { title: "adb reboot 是可恢复的", triggers: ["adb", "reboot", "重启"], fact: "adb reboot 之后设备还在数据还在，它是恢复干净状态的常规手段，不该被判不可逆", domain: "android" },
  { title: "派生指标禁止缓存", triggers: ["缓存", "KPI", "面板"], fact: "面板显示缓存值而磁盘已变，就是让面板撒谎；一个会撒谎的 KPI 比没有 KPI 更糟", domain: "general" },
  { title: "上限只判级不限量等于没上限", triggers: ["上限", "maxOpen", "闸门"], fact: "只在达到上限后改变拦截等级、却继续新建记录，open 会无界增长", domain: "general" },
  { title: "拦截会产生它自己要拦的失败", triggers: ["拦截", "自锁", "假设"], fact: "被 cancel 的调用仍进 tools/result 并 isError:true，会新建假设喂大 hard 判定，形成正反馈", domain: "general" },
  { title: "测试替身太宽容等于没测", triggers: ["测试", "替身", "断言"], fact: "假 ctx 不校验形状，于是 output 缺失这类错误在本地永远不暴露", domain: "general" },
  { title: "任何不该发生 X 的断言要配肯定版本", triggers: ["断言", "负对照"], fact: "只断言「没发生」时，如果整条链路没跑，断言也会通过", domain: "general" },
];

function seedAll(stateRoot, order) {
  const created = [];
  for (let i = 0; i < order.length; i += 1) {
    const seed = order[i];
    const links = i === 0 ? [] : [created[i - 1].id];
    created.push(
      writeAnchor(
        stateRoot,
        { ...seed, links, falsify: `若 ${seed.triggers[0]} 的行为与此不同则作废`, confidence: "probable" },
        { allowFirstWithoutLinks: true },
      ),
    );
  }
  return created;
}

/** 10 个查询，`want` 是**完整标题**（用前缀匹配是为了容忍将来微调措辞）。 */
const CASES = [
  { q: "keyctl_read 读出来全是零是怎么回事", want: "keyctl_read 小 buffer 读到全 0" },
  { q: "EDQUOT 是不是 SELinux 拒绝了", want: "add_key 的 EDQUOT 不是 SELinux" },
  { q: "插件改完代码要不要重启", want: "改源码不等于改运行中的插件" },
  { q: "工具注册报错 must declare output", want: "工具定义必须带 output" },
  { q: "面板显示的数字和磁盘不一致", want: "派生指标禁止缓存" },
  { q: "adb shell 里 grep 的竖线不生效", want: "adb shell 会吃掉管道里的竖线" },
  { q: "为什么测试全绿但真机报错", want: "测试替身太宽容等于没测" },
  { q: "rodata 写两次就崩", want: "只读页写入两次崩在顺序" },
  { q: "cred 的偏移跨版本还能用吗", want: "cred 只在高版本内核偏移稳定" },
  { q: "toybox 列目录崩了", want: "toybox ls 在大文件上段错误" },
];

/**
 * 已知会漏 —— 它缺的是**语义**不是分词：「open」在触发词里写作 maxOpen，
 * 查询里只有子串 open；没有 embedding 就没有同义能力，硬塞同义词表只会过拟合。
 * 把限制写成断言：将来谁修好了召回，这里会红，逼他更新这条认知。
 *
 * 记录（2026-11-29）：「闸门把自己锁死了怎么办 → 拦截会产生它自己要拦的失败」
 * 曾经也在这张表里，换了加权打分 + 2-gram 之后已经能召回，所以把它移出并上调下限。
 */
const KNOWN_MISSES = [
  { q: "open 一直涨没有停", want: "上限只判级不限量等于没上限" },
];

test("召回质量：Top-1 命中率 ≥ 8/10", () => {
  const stateRoot = freshState("top1");
  seedAll(stateRoot, SEEDS);

  const results = CASES.map((item) => {
    const { rows } = recall(stateRoot, { query: item.q, limit: 6 });
    const first = rows[0];
    return {
      q: item.q,
      want: item.want,
      got: first?.title ?? "（空）",
      score: first?._score ?? null,
      ok: Boolean(first) && String(first.title).startsWith(item.want.slice(0, 6)),
    };
  });

  const hits = results.filter((r) => r.ok).length;
  const misses = results.filter((r) => !r.ok).map((r) => `${r.q} → ${r.got}`);
  assert.ok(hits >= 8, `Top-1 只命中 ${hits}/10，未命中：\n  ${misses.join("\n  ")}`);

  // 每条都能追到「凭什么」：_why 不能是空的。
  const { rows } = recall(stateRoot, { query: CASES[0].q, limit: 3 });
  assert.ok(rows[0]._why.length > 0, "_why 必须说明命中原因，否则面板上「为什么是它」无法回答");
});

test("已知会漏的换词查询 —— 这些是限制，不是偶然", () => {
  const stateRoot = freshState("known-miss");
  seedAll(stateRoot, SEEDS);
  for (const item of KNOWN_MISSES) {
    const { rows } = recall(stateRoot, { query: item.q, limit: 6 });
    // 判据必须是 **top-1**，不是「出现在前 6 里」——
    // 第一版写成 rows.some(...)，于是只要它排在第 3 也算「能召回」，
    // 和 audit 脚本的 top-1 判据直接矛盾（A-DSH73：审计工具自己会给出很有说服力的错误结论）。
    const first = String(rows[0]?.title ?? "");
    assert.ok(!first.startsWith(item.want.slice(0, 6)), `这条已经能排到第一了（${item.q} → ${first}）：把它从 KNOWN_MISSES 删掉并上调 Top-1 下限`);
  }
});

function seedIsolated(stateRoot, order) {
  // 结构必须与写入顺序无关，否则测出来的是数据差异而不是检索缺陷：
  //   第一条（固定的 SEEDS[0]）当星形中心，其余每条都只连它。
  //   links 永远指向**标题固定**的那条，不指「上一条」——「上一条」会随逆序翻转。
  const center = writeAnchor(
    stateRoot,
    { ...SEEDS[0], links: [], falsify: `若 ${SEEDS[0].triggers[0]} 的行为与此不同则作废`, confidence: "probable" },
    { allowFirstWithoutLinks: true },
  );
  return order
    .filter((seed) => seed.title !== SEEDS[0].title)
    .map((seed) =>
      writeAnchor(stateRoot, {
        ...seed,
        links: [center.id],
        falsify: `若 ${seed.triggers[0]} 的行为与此不同则作废`,
        confidence: "probable",
      }),
    );
}

test("顺序稳定性：相反写入顺序给出完全相同的 top-3", () => {
  const forward = freshState("order-forward");
  const reverse = freshState("order-reverse");
  seedIsolated(forward, SEEDS);
  seedIsolated(reverse, [...SEEDS].reverse());

  const queries = ["面板显示的数字和磁盘不一致", "adb shell 里 grep 的竖线不生效", "插件改完代码要不要重启"];
  for (const q of queries) {
    const ta = recall(forward, { query: q, limit: 3 }).rows.map((r) => r.title);
    const tb = recall(reverse, { query: q, limit: 3 }).rows.map((r) => r.title);
    assert.deepEqual(ta, tb, `「${q}」在相反写入顺序下排序不同：\n  ${ta.join(" / ")}\n  ${tb.join(" / ")}`);
  }
});

test("同一份数据连查两次给出相同顺序（扩散也不能抖）", () => {
  const stateRoot = freshState("idempotent");
  seedAll(stateRoot, SEEDS);
  const q = "面板显示的数字和磁盘不一致";
  const a = recall(stateRoot, { query: q, limit: 5 }).rows.map((r) => r.title);
  const b = recall(stateRoot, { query: q, limit: 5 }).rows.map((r) => r.title);
  assert.deepEqual(a, b, "同一个查询跑两次结果不同 —— 排序里还有依赖 Map 插入顺序的成分");
});

test("无关查询不召回高分条目", () => {
  const stateRoot = freshState("noise");
  seedAll(stateRoot, SEEDS);
  const { rows } = recall(stateRoot, { query: "今天天气怎么样适合出去玩吗", limit: 3 });
  if (rows.length > 0) {
    assert.ok(rows[0]._score < 1.0, `无关查询最高分 ${rows[0]._score}（${rows[0].title}）过高 —— 宁可给空，不要给噪声`);
  }
});

test("domain 过滤时该域排前", () => {
  const stateRoot = freshState("domain");
  seedAll(stateRoot, SEEDS);
  const { rows } = recall(stateRoot, { query: "adb reboot", domain: "android", limit: 3 });
  assert.ok(rows.length > 0, "domain 过滤后不该一条都没有");
  assert.equal(rows[0].domain, "android", `首条应是 android 域，实际是 ${rows[0].domain}`);
});

test("空查询与超长查询都不崩", () => {
  const stateRoot = freshState("edge");
  seedAll(stateRoot, SEEDS);
  assert.equal(recall(stateRoot, { query: "" }).rows.length, 0, "空查询不该凭空召回");
  const long = recall(stateRoot, { query: "面".repeat(20000), limit: 2 });
  assert.ok(Array.isArray(long.rows), "超长查询必须返回数组而不是抛异常");
});

test("recall 的返回值是对象而不是数组（防止下游再次猜形状）", () => {
  const stateRoot = freshState("shape");
  seedAll(stateRoot, SEEDS);
  const out = recall(stateRoot, { query: "adb", limit: 2 });
  assert.deepEqual(Object.keys(out).sort(), ["indexed", "rows", "scanned"]);
  assert.ok(Array.isArray(out.rows));
  assert.equal(typeof out.scanned, "number");
  assert.equal(typeof out.indexed, "number");
});

test.after(() => {
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});
