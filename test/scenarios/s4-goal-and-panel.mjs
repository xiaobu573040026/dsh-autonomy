/**
 * 场景 4：目标栈（模块 7 的唯一接口）与 HTTP 面板（模块 7/8 的对外出口）。
 *
 * 存在的理由：覆盖审计发现 `autonomy_goal` 与 `webServer` 路由在测试里
 * 出现次数都是 0 —— 「永不停止驱动器」这个模块的主接口从未被断言过。
 * 一个模块只要有零条断言，它就不是"实现了"，而是"写了"。
 *
 * 断言全部走真实链路（真 apply / callTool / runStep），不直接调内部函数，
 * 否则测的是函数而不是机制。
 */

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { apply } from "../../lib/index.js";
import { makeCtx, callTool, runStep, check, checkContains, suite, makeState, exec, tempState } from "./harness.mjs";

export async function run() {
  const parent = suite("场景 4：目标栈 + 进度节拍 + HTTP 面板");

  /* ---------------------------------------------------------------- 1. 目标栈 */
  {
    const dir = tempState("goal");
    const ctx = makeCtx();
    apply(ctx, { stateDir: dir, reportEvery: 0 });

    const shortTitle = await exec(ctx, "autonomy_goal", { action: "set", title: "ab" });
    checkContains("title < 4 字符被拒且不抛异常", shortTitle, "登记被拒");
    checkContains("拒绝原因点明 title 太短", shortTitle, "title 太短");

    const created = await exec(ctx, "autonomy_goal", {
      action: "set",
      title: "把 add_key 的三条通道各试一遍",
      nextStep: "read /proc/keys 确认是否落进 root keyring",
      acceptance: "三条通道都有独立结论（成功或明确 errno）",
    });
    checkContains("目标写入返回 id", created, "O-001");
    checkContains("目标写入回显下一步", created, "read /proc/keys");

    const listed = await exec(ctx, "autonomy_goal", { action: "list" });
    checkContains("list 显示 active 目标", listed, "O-001");
    checkContains("list 显示验收标准", listed, "三条通道都有独立结论");

    const noReason = await exec(ctx, "autonomy_goal", { action: "update", id: "O-001", status: "blocked" });
    checkContains("blocked 缺原因被拒", noReason, "blockedReason");

    const shortReason = await exec(ctx, "autonomy_goal", {
      action: "update",
      id: "O-001",
      status: "blocked",
      blockedReason: "卡住了",
    });
    checkContains("blocked 原因 < 12 字符被拒", shortReason, "blockedReason");

    const blocked = await exec(ctx, "autonomy_goal", {
      action: "update",
      id: "O-001",
      status: "blocked",
      blockedReason: "设备未 root，add_key 需要 CAP_SYS_ADMIN；等 fastboot 解锁后重试",
    });
    checkContains("合理原因后 blocked 生效", blocked, "status=blocked");
    checkContains("blocked 原因回显", blocked, "CAP_SYS_ADMIN");

    const ghost = await exec(ctx, "autonomy_goal", { action: "update", id: "O-404", status: "done" });
    checkContains("不存在的目标被拒", ghost, "目标不存在");

    const badStatus = await exec(ctx, "autonomy_goal", { action: "update", id: "O-001", status: "finished" });
    checkContains("非法 status 被拒", badStatus, "status 非法");

    // done 之后仍在 includeClosed=true 的 list 里 —— 目标栈是历史，不是待办清单。
    await exec(ctx, "autonomy_goal", { action: "update", id: "O-001", status: "done" });
    const afterDone = await exec(ctx, "autonomy_goal", { action: "list" });
    checkContains("已完成目标仍可追溯", afterDone, "[done]");

    fs.rmSync(dir, { recursive: true, force: true });
  }

  /* --------------------------------------------- 2. 进度节拍（永不停止的落点） */
  {
    const dir = tempState("beat");
    const ctx = makeCtx();
    apply(ctx, { stateDir: dir, reportEvery: 3, maxInjectPerStep: 4 });
    const state = makeState();

    await exec(ctx, "autonomy_goal", {
      action: "set",
      title: "复现只读页崩溃并定位第二笔 store",
      nextStep: "读到 __rb_erase_augmented 反汇编",
    });

    // 三次只读调用（不触发任何失败假设）→ sinceReport 达到 3。
    for (let index = 0; index < 3; index += 1) {
      await callTool(ctx, state, "read", { file_path: "/tmp/x" }, { content: [{ type: "text", text: "ok" }] });
    }

    const viewed = await runStep(ctx, { step: 1, turn: "turn-beat-1" });
    const forms = (viewed.messages ?? []).map((message) => message.source?.form);
    check("pre-step 返回 enter", viewed.kind === "enter", `kind=${viewed.kind}`);
    check("达到阈值后注入进度提醒", forms.includes("progress"), `forms=${forms.join(",")}`);
    const text = (viewed.messages ?? []).map((m) => m.content?.[0]?.text ?? "").join("\n");
    checkContains("进度提醒要求「汇报完继续」", text, "继续");

    // 注入后计数器清零：换一个新 turn，同一批消息里不应再有 progress。
    const again = await runStep(ctx, { step: 1, turn: "turn-beat-2" });
    const againForms = (again.messages ?? []).map((message) => message.source?.form);
    check("注入后 sinceReport 清零（不会每步都催）", !againForms.includes("progress"), `forms=${againForms.join(",")}`);

    // 再次走满 3 步 → 应重新触发。
    for (let index = 0; index < 3; index += 1) {
      await callTool(ctx, state, "read", { file_path: "/tmp/y" }, { content: [{ type: "text", text: "ok" }] });
    }
    const third = await runStep(ctx, { step: 1, turn: "turn-beat-3" });
    const thirdForms = (third.messages ?? []).map((message) => message.source?.form);
    check("下一轮再次走满步数会重新催", thirdForms.includes("progress"), `forms=${thirdForms.join(",")}`);

    fs.rmSync(dir, { recursive: true, force: true });
  }

  /* --------------------------------------------------- 3. 注入条数硬上限 */
  {
    const dir = tempState("cap");
    const ctx = makeCtx();
    apply(ctx, { stateDir: dir, reportEvery: 1, maxInjectPerStep: 1 });
    const state = makeState();

    await exec(ctx, "autonomy_goal", { action: "set", title: "测试注入条数上限", nextStep: "触发一次失败" });
    await callTool(
      ctx,
      state,
      "pwsh",
      { command: "cat /proc/kallsyms" },
      { content: [{ type: "text", text: "0000000000000000" }] },
    );

    const viewed = await runStep(ctx, { step: 1, turn: "turn-cap" });
    const count = (viewed.messages ?? []).length;
    check("maxInjectPerStep=1 时只注入 1 条", count === 1, `实际 ${count} 条`);

    fs.rmSync(dir, { recursive: true, force: true });
  }

  /* -------------------------------------------------------- 4. HTTP 面板路由 */
  {
    const dir = tempState("panel");
    const routes = [];
    const ctx = makeCtx();
    // 假 webServer：真宿主只提供 register({kind, path, handler}) 并返回 disposer
    // （契约取自 work/dsh-zh-thinking/lib/api.js:158-173 与 index.js:441-457）。
    // 初版造的是 router.get —— 宿主根本没有这个属性，于是服务端静默 return、
    // 面板在真机上 404（F12）。替身必须照真契约造，否则这个 bug 永远测不出来。
    ctx.webServer = {
      register(descriptor) {
        routes.push({ kind: descriptor.kind, path: descriptor.path, handler: descriptor.handler });
        return () => {};
      },
    };

    apply(ctx, { stateDir: dir, reportEvery: 0 });
    await exec(ctx, "autonomy_goal", { action: "set", title: "面板要能读到目标", nextStep: "curl 面板" });

    check("路由注册用了 exact 匹配", routes.every((row) => row.kind === "exact"), routes.map((r) => r.kind).join(","));

    const route = routes.find((row) => row.path === "/dsh-autonomy/api/state");
    check("webServer 路由已注册", Boolean(route), `routes=${routes.map((r) => r.path).join(",")}`);

    if (route) {
      let captured = null;
      const res = {
        status: 0,
        headers: {},
        writeHead(status, headers) {
          this.status = status;
          this.headers = headers ?? {};
        },
        end(payload) {
          captured = JSON.parse(payload);
        },
      };
      await route.handler({}, res);
      check("handler 返回对象", captured !== null && typeof captured === "object");
      for (const key of ["stateRoot", "config", "objectives", "pending", "kpi", "pinned"]) {
        check(`面板含 ${key}`, captured !== null && Object.hasOwn(captured, key));
      }
      // 面板能不能回答「工具到底注册成功没有」——这是 F5/F6 的直接证据。
      // 假 ctx 的 register 不校验，所以这里必然是 8 个全部成功；真宿主里可能是 failed。
      // 断言要能区分两种"红"：注册失败（failed 非空）与「压根不知道」（文件不存在 ⇒ null）。
      check("面板含 registration 字段", captured !== null && Object.hasOwn(captured, "registration"));
      check(
        "registration 记录了 11 个工具全部注册成功（假 ctx 不校验，所以这是预期的绿）",
        Array.isArray(captured?.registration?.ok) && captured.registration.ok.length === 11 && captured.registration.failed.length === 0,
        JSON.stringify(captured?.registration ?? null).slice(0, 120),
      );

      // 删掉 registration.json 之后，面板必须说「不知道」而不是「0 个工具成功」。
      // 把「不知道」渲染成 0，就是本插件存在的理由（事故 3：工具链假象当事实）。
      fs.rmSync(path.join(dir, "registration.json"), { force: true });
      // 面板默认复用 2 秒内的快照（轮询场景下这是对的）；这里要验证「删了文件立刻改口」，
      // 所以把复用关掉，等价于「下一个刷新周期」。
      const savedTtl = process.env.DSH_AUTONOMY_STATE_TTL_MS;
      process.env.DSH_AUTONOMY_STATE_TTL_MS = "0";
      let captured2 = null;
      await route.handler({}, {
        writeHead() {},
        end(payload) { captured2 = JSON.parse(payload); },
      });
      check("没有 registration.json 时面板给 null（不是 {} 也不是 0）", captured2?.registration === null, String(captured2?.registration));
      if (savedTtl === undefined) delete process.env.DSH_AUTONOMY_STATE_TTL_MS;
      else process.env.DSH_AUTONOMY_STATE_TTL_MS = savedTtl;
      check("面板目标里有刚写的那条", JSON.stringify(captured?.objectives ?? []).includes("面板要能读到目标"));
      check("面板 stateRoot 指向测试目录", String(captured?.stateRoot ?? "") === dir, String(captured?.stateRoot ?? ""));
      check("面板含 anchorCount / gateCount", captured !== null && Object.hasOwn(captured, "anchorCount") && Object.hasOwn(captured, "gateCount"));
      check("面板含 unresolvedL2 数组", Array.isArray(captured?.unresolvedL2));
    }

    /* 只读控制台 HTML：不依赖 client bundle 的那一版 */
    const panelRoute = routes.find((row) => row.path === "/dsh-autonomy/api/panel");
    check("控制台路由已注册", Boolean(panelRoute));
    if (panelRoute) {
      let html = null;
      let headers = null;
      const res = {
        writeHead(status, headerMap) {
          headers = {};
          for (const [name, value] of Object.entries(headerMap ?? {})) {
            headers[String(name).toLowerCase()] = value;
          }
        },
        end(body) {
          html = body;
        },
      };
      await panelRoute.handler({}, res);
      check("控制台返回 HTML 字符串", typeof html === "string" && html.length > 2000, `${typeof html} ${html?.length ?? 0}`);
      check("控制台 content-type 是 text/html", String(headers?.["content-type"] ?? "").startsWith("text/html"));
      check("控制台不缓存", String(headers?.["cache-control"] ?? "") === "no-store");
      check("控制台是完整文档", typeof html === "string" && html.startsWith("<!doctype html>") && html.trimEnd().endsWith("</html>"));
      check("控制台只读（无写按钮）", typeof html === "string" && !/<button[^>]*>\s*(保存|提交|删除|关闭假设)/.test(html));
      check("控制台带自动刷新与错误条", typeof html === "string" && html.includes("setInterval") && html.includes('id="err"'));
    }

    // 没有 webServer 的宿主：注入回调不该被调用，也不该记 error 日志。
    const bare = makeCtx();
    let threw = false;
    try {
      apply(bare, { stateDir: dir, reportEvery: 0 });
    } catch {
      threw = true;
    }
    check("无 webServer 时 apply 不抛", threw === false);
    const errors = bare._logs.filter((row) => row[0] === "error").length;
    check("无 webServer 时无 error 日志", errors === 0, `errors=${errors}`);

    fs.rmSync(dir, { recursive: true, force: true });
  }

  /* ---------------------------------------------------- 5. 目标进入上下文 */
  {
    const dir = tempState("prompt");
    const ctx = makeCtx();
    apply(ctx, { stateDir: dir, reportEvery: 0 });

    const section = ctx._sections.find((row) => row.name === "dsh-autonomy:rules");
    check("规则 section 已注册", Boolean(section));
    check("section order 是数字", typeof section?.order === "number", String(section?.order));
    checkContains("规则含目标制度的说明", section?.text ?? "", "autonomy_goal");
    checkContains("规则含工具速查", section?.text ?? "", "工具速查");

    // 静态 section 之后，目标还要通过 pre-step 注入才真的进得了上下文：
    // 断言"目标存在时注入里一定有它"，避免"写了 section 但目标永远不出现"。
    await exec(ctx, "autonomy_goal", { action: "set", title: "这条目标必须出现在注入里", nextStep: "看 messages" });

    // 反过来断言 section 是**无状态**的：写目标之后 section 文本一个字都不该变。
    //
    // 为什么这条必须存在：宿主「systemPrompt.section 的 text 是注册时求值一次，还是每轮
    // 重新读」这一点**未核实**（03 调研标了待核实）。若它是每轮重读，而我们把
    // renderDriverState 拼进去，会得到一份与 pre-step 注入重复且随时钟漂移的快照。
    // 我们不赌未核实的行为，所以 section 只放静态 RULES —— 这条断言就是那个决定的看门人。
    const sectionAfter = ctx._sections.find((row) => row.name === "dsh-autonomy:rules");
    check(
      "写入目标后 section 文本不变（无状态）",
      (sectionAfter?.text ?? "") === (section?.text ?? ""),
      "section 文本在写入目标后发生了变化 ⇒ 有人又把它做成动态快照了",
    );
    check(
      "section 不含动态目标标题",
      !(sectionAfter?.text ?? "").includes("这条目标必须出现在注入里"),
      "动态目标不该走 systemPrompt，它只该走 agent/pre-step 注入",
    );

    const viewed = await runStep(ctx, { step: 1, turn: "turn-prompt" });
    const joined = (viewed.messages ?? []).map((m) => m.content?.[0]?.text ?? "").join("\n");
    checkContains("目标通过 pre-step 注入进入上下文", joined, "这条目标必须出现在注入里");

    fs.rmSync(dir, { recursive: true, force: true });
  }

  return parent.report();
}

/* 允许直接 `node s4-goal-and-panel.mjs` 单跑。 */
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const ok = await run();
  if (!ok) process.exitCode = 1;
}
