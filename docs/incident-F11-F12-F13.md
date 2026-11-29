# 事故记录：F11 / F12 / F13（2026-11-28 22:20–23:50）

这一轮不是"功能迭代"，是三次把自己的东西当成了宿主/环境的行为。
三件事都符合插件要拦的那六类事故，而且都发生在插件自己身上。

---

## F11. `verify-host` 只判「加载过没有」，不判「加载的是哪一版」

**现象**：`verify-host` 判 `loaded-and-working`，而会话里 8 个工具全灭、日志里
`degraded` 注入说「8 个 autonomy_ 工具注册失败」。两个结论直接矛盾。

**根因**：判据用的是 `steps.json` 的 `count > 0` —— 这只证明 `tools/pre-execute`
**被调用过**，不证明跑的是**当前这版代码**。当时宿主进程启动于 20:37:11，
而 `lib/tools.js` 的 mtime 是 21:19、`lib/index.js` 是 21:50 —— 测的是两小时前的快照。

**修法**（`bin/verify-host.mjs`）：新增 `listStaleSources(hostStart)`，递归扫 `lib/`
下所有 `.js/.mjs`，把 `mtime > 宿主进程启动时间` 的文件列出来；判定链加一档

```
staleSources.length > 0 && stepCount > 0  →  stale-code-needs-restart（exit 1）
```

且**必须排在 `loaded-and-working` 之前**，否则「跑的是旧代码」会被误判成「一切正常」。
修完立刻读回 5 个过期文件，判定变成 `stale-code-needs-restart`。

**教训**：「加载过」「加载的是哪一版」「那一版工作正常吗」是三个独立问题，
一个观测只能回答一个问题。

---

## F12. 面板请求 404：`webServer.router` 这个属性根本不存在

**现象**：用户在插件详情页看到卡片（说明客户端 bundle 加载成功），
卡片里写着「读取状态失败：HTTP 404 Not Found / 面板不会用旧数据假装成功」。

**根因**：我按 `.get(path, handler)` 的形状写了

```js
const router = webServer?.router ?? webServer;
if (typeof router?.get !== "function") return;   // ← 静默 return，一句日志都没有
```

真宿主上 `webServer` 没有 `router` 属性，于是路由从来没挂上，服务端零痕迹。

**决定性对照**（同机唯一能工作的实现，`work/dsh-zh-thinking/lib/api.js`）：

```js
webServer.register({ kind: "exact", path: `${PREFIX}${suffix}`, handler: async (req, res) => {...} })
// 返回 disposer 函数（api.js:158-173）
ctx.effect(() => mountApi(wctx.webServer, opts), "zh-thinking: /zh-thinking/api routes")  // index.js:441-457
```

**修法**（`lib/index.js`）：

- 前缀改用自己的命名空间：`const HTTP_PREFIX = "/dsh-autonomy/api"`（不挤进宿主的 `/api/*`）。
- 响应走 `sendJsonResponse(res, status, body)` / `sendHtmlResponse(res, status, html)`，
  内部 `res.writeHead(status, headers)` + `res.end(payload)`。
- `sameOriginRequest(req)`：跨站 Origin 返回 403，无 Origin 放行。
- 两个路由（`/state`、`/panel`）包在 `ctx.effect(...)` 里逐个 `webServer.register`，
  返回的 disposer 收集后统一清理。
- `webServer.register` 不存在时 **`ctx.logger?.warn?.()` 打出拿到的键** —— 静默失败是不可接受的。

前缀改名波及 8 个文件（client.js / panel.js / bin/autonomy.mjs / 三个测试 / README / design.md），
用 `work/tmp/rename-http-prefix.mjs` 一次改完，改完确认 `lib/index.js:82` 与 `lib/client.js:45` 一致。

**教训**：静默 return 是这类 bug 的温床。**看不到的能力要发出声音**，
哪怕只是把"我拿到了哪些键"打出来。

---

## F13. 闸门把修闸门所需的工具一起锁死了

**现象**：`edit` 与 `pwsh` 全部返回 `Error: tool call aborted before dispatch`，
连 `echo ok` 都 abort；而 `read` / `write`（到 work/tmp）/ `autonomy_*` 正常。

**根因链**：

1. `sessionIdOf()` 的候选写的是 `agent.session?.id ?? agent.id ?? sessionId`，
   而真宿主上会话 id **不在**这几个位置 → 返回 `null`。
2. `loadPending(stateRoot, { sessionId: null })` 当时的过滤是
   `if (sessionId && row.sessionId !== sessionId) return false;` ——
   `sessionId` 为假值 ⇒ **完全不过滤** ⇒ 读到全部跨会话假设 6 条。
3. `6 >= hardAfter(3)` ⇒ `hard = true`。
4. `hard && open.some(row => row.tool === name)` 命中 `pwsh` 与 `edit`
   ⇒ 两个工具被拦 ⇒ **没有工具能改代码、也没有工具能跑测试**。

**自救**：`autonomy_resolve` 是 `autonomy_` 前缀、走豁免名单，所以还能用。
逐条关掉 6 条（H-042…H-047），最后一条关闭后返回「闸门已放行（无未决假设）」，
`pwsh` 立刻恢复，`gates.jsonl` 尾部变成 `{"kind":"allow","tool":"pwsh","open":0}`。

**修法（三条）**：

1. `lib/core/gate.js` `loadPending`：

   ```js
   if (sessionId) { if (row.sessionId !== sessionId) return false; }
   else if (row.sessionId) { return false; }
   ```

   拿不到 sessionId 时**只认能证明属于本会话的记录** —— 历史记录仍可见（面板里），
   但不再参与任何会话的拦截判定。

2. `lib/index.js` `sessionIdOf()`：删掉 `agent.id`（agent 实例 id 可能全进程共享，
   当会话 id 等于关掉隔离），候选改为
   `session?.id ?? session?.header?.id ?? session?.header?.sessionId ?? session?.sessionId ?? agent?.sessionId ?? execution?.sessionId ?? null`。

3. `lib/index.js` guard：第一次拿不到 sessionId 时把真实形状落到
   `.state/session-probe.json`（`executionKeys / agentKeys / sessionKeys / headerKeys / turnKeys / rootCallId`）——
   重启后照真形状改代码，而不是在源码里猜第二遍。

**教训**（这条比修法重要）：

- 闸门必须**先证明自己有资格拦**，再拦。拿不到会话身份 ≠ 可以全局拦。
- **拦截产生的新失败会喂大拦截条件**（F1 的同一逻辑）：被拦的调用变成新假设，
  新假设让 open 变大，open 变大让拦截更狠 —— 一个正反馈自锁。
  唯一的出口是**豁免名单必须覆盖自救通道**（A-DSH54）。
- 说「看不了」「做不了」之前先确认**拦它的是不是我自己**。

---

## 当前状态（2026-11-28 23:50）

| 项 | 状态 |
|---|---|
| F11 修复 | 已落盘并实测（判定 `stale-code-needs-restart`，exit 1） |
| F12 修复 | 已落盘（路由 `webServer.register` + `ctx.effect` + `/dsh-autonomy/api/*`） |
| F13 修复 | 已落盘（会话隔离 + sessionIdOf + session-probe） |
| 测试替身同步 | `harness.mjs` 补 `agent.session.id`、`s4` 假 webServer 改 `register`（已改，**未跑**） |
| 本地回归 | **未验证** —— 本会话 `pwsh` 渠道降级（连 `echo ok` 都 `ABORTED_BEFORE_DISPATCH`），需要重启 DeepSeekRuntime |
| 真机验收 | 待重启后：① `.state/registration.json` 的 `ok` 8 项 ② `npm run verify` 全绿 ③ 面板 `/dsh-autonomy/api/state` 返回 200 |

**为什么必须重启**：插件代码在进程启动时被 `import` 并缓存，改源文件不影响正在跑的进程。
这不是"大概要重启"，是 F11 修好之后**能证明的事实**（源文件 mtime > 进程启动时间）。
