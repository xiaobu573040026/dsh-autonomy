/**
 * 探针：为什么 autonomy_scan 报告「还没观测到任何工具调用」。
 * 只做一件事 —— 真实 apply 插件 + 按 s2 顺序触发失败，然后把 tools.json 原样打出来。
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

import { callTool, makeCtx, makeState } from "./harness.mjs";
import { loadCatalog } from "../../lib/core/catalog.js";
import { LAYOUT, at } from "../../lib/core/store.js";
import { apply } from "../../lib/index.js";

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-autonomy-probe-"));
const ctx = makeCtx();
const state = makeState();

const returned = apply(ctx, { stateDir, gateEnabled: true });
if (returned && typeof returned.then === "function") await returned;

console.log("after apply handlers =", [...ctx._handlers.keys()].join(","));
console.log("registered tools     =", ctx._tools.map((t) => t.name).join(","));

const DENIED = { isError: true, error: { message: "insmod: failed" }, content: [{ type: "text", text: "insmod: Operation not permitted" }] };

await callTool(ctx, state, "pwsh", { command: "insmod payload_a.ko" }, DENIED);
await callTool(ctx, state, "pwsh", { command: "modprobe payload_b" }, DENIED);
await callTool(ctx, state, "pwsh", { command: "insmod payload_c.ko" }, DENIED);

const toolsPath = at(stateDir, LAYOUT.tools);
console.log("stateDir    =", stateDir);
console.log("files       =", fs.readdirSync(stateDir).join(","));
console.log("tools.json  =", toolsPath, "exists=", fs.existsSync(toolsPath));
console.log("catalog     =", JSON.stringify(loadCatalog(stateDir), null, 2).slice(0, 1500));
if (fs.existsSync(toolsPath)) console.log("raw(400)    =", fs.readFileSync(toolsPath, "utf8").slice(0, 400));
console.log("logs        =", JSON.stringify(ctx._logs));
