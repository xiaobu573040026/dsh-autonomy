/**
 * 没被变异体钉住、也还没被判断表覆盖的 trap 锚点。
 *
 * 为什么单列一张表，而不是允许「未决定就跳过」：
 * 锚点库是**多会话共享**的（同一份 .state），别的会话（如 dsh-cursor-ui）写进来的 trap
 * 与本包的代码毫无关系，硬要求「每条 trap 都被本包变异体钉住」会让 verify 因为别人的写入
 * 永久变红。但反过来，允许静默跳过就等于给缺口开了后门。
 *
 * 折中办法是把未决定集合**显式钉住**：当前未决定的 id 必须与这张表完全一致。
 * 于是新出现的未决定 trap 会立刻红一次，修法只有一行 —— 要么补变异体，要么在
 * `vacuity-decisions.mjs` 写明为什么做不了，要么登记在这里（并写清它属于谁）。
 * 三种出口都要动手，没有一种能让缺口悄悄躺在那里。
 */
export const KNOWN_UNDECIDED = {
  "A-255": "属 dsh-cursor-ui 会话（v2.29.0 回滚「删掉实验档」），锚点写进共享 .state，但对应代码不在本包，本包构造不出变异体。",
  "A-258": "属 dsh-cursor-ui 会话（v2.30.0 给侧栏加 40vw 上限，修 flex:0 0 锁宽挤掉主内容区），锚点写进共享 .state，但对应代码不在本包，本包构造不出变异体。",
  "A-262": "属 vscode-agent-bridge 会话（MCP stdio 必须是行分隔 JSON，LSP 的 Content-Length 帧会让握手静默失败），对应代码不在本包。",
  "A-265": "属 DSH 宿主（插件 client.js 改动必须完全退出 DeepSeekRuntime 再启动，刷新页面无效），本包内没有 client.js 的加载路径。",
  "A-267": "属 projects/vsab（vsix 必排 *.log、MCP stdin 分片必须串行测），对应打包脚本不在本包。",
  "A-270": "属 VS Code 扩展宿主（装了新 vsix 但不 Reload Window 仍在跑旧代码），本包不涉及。",
  "A-272": "DSH 工具注册要求 output 同时声明 schema 与 render —— 本包已在 lib/tools.js 末尾统一补齐（真宿主事故「8 个工具全部注册失败」之后加的），没有可变异点。",
  "A-274": "属 ops_edit_file（保留 mtime，同等长度改动会被 git 的 stat 缓存漏检）；本包 writeAtomic 走 rename，mtime 会更新，性质不同。",
  "A-277": "属 ops-ultra 会话（`portList` 集成测试依赖 netstat 采样时序会 flaky，修法是把解析抽成纯函数 `parseNetstat`/`filterPorts` 用固定样本断言），锚点写进共享 .state，但对应代码在 dsh-ops-ultra 包，不在本包。",
};
