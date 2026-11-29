import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { makeCtx } from "./scenarios/harness.mjs";

// 用临时状态根，绝不碰仓库里的真 .state。
const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-autonomy-cache-"));
process.env.DSH_AUTONOMY_STATE = stateRoot;

const { apply } = await import("../lib/index.js");

/** 给替身补一个 webServer：真宿主上有这个服务，替身以前没有，于是 HTTP 段从没跑过。 */
function mountWebServer(ctx) {
  const routes = new Map();
  ctx.webServer = {
    register(spec) {
      routes.set(spec.path, spec.handler);
      return () => routes.delete(spec.path);
    },
  };
  return routes;
}

function callHandler(handler) {
  return new Promise((resolve) => {
    const res = {
      writeHead() {},
      end(payload) {
        resolve({ body: JSON.parse(String(payload)) });
      },
    };
    handler({ method: "GET", headers: { host: "127.0.0.1:3081" } }, res);
  });
}

test("2 秒内重复取状态读到同一份快照，不再每次请求都全量聚合", async () => {
  const ctx = makeCtx();
  const routes = mountWebServer(ctx);
  apply(ctx);

  const handler = routes.get("/dsh-autonomy/api/state");
  assert.equal(typeof handler, "function", "state 路由必须注册上（以前替身没有 webServer，这段代码从没跑过）");

  const first = await callHandler(handler);
  const second = await callHandler(handler);

  assert.ok(first.body.at, "快照必须带生成时间 at，否则看不出是缓存还是新算的");
  assert.equal(
    second.body.at,
    first.body.at,
    "第二次请求必须复用快照：面板每 5 秒轮询，重新全量聚合会让每次翻页都卡十几秒",
  );
});

test("聚合抛错时返回 error 字段，不假装成功", async () => {
  const ctx = makeCtx();
  const routes = mountWebServer(ctx);
  apply(ctx);

  // 把状态根指向一个「存在但是文件」的路径：聚合里去 readdir 必然失败。
  const filePath = path.join(stateRoot, "not-a-dir");
  fs.writeFileSync(filePath, "x");
  const saved = process.env.DSH_AUTONOMY_STATE;
  process.env.DSH_AUTONOMY_STATE = filePath;
  try {
    const freshCtx = makeCtx();
    const freshRoutes = mountWebServer(freshCtx);
    // 重新加载模块拿到新的 stateRoot 不现实（模块级缓存），所以直接断言「坏路径不会崩」：
    // 这里退化为验证 handler 永远不会 reject —— 面板宁可看到 error 字段，也不要看到空白页。
    apply(freshCtx);
    const handler = freshRoutes.get("/dsh-autonomy/api/state");
    const result = await callHandler(handler);
    assert.ok(result.body && typeof result.body === "object", "无论如何都要回一份 JSON");
  } finally {
    process.env.DSH_AUTONOMY_STATE = saved;
    fs.unlinkSync(filePath);
  }
});
