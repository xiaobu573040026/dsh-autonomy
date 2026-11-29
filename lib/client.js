/**
 * dsh-autonomy（显示名：智囊）的客户端面板 bundle。
 *
 * 这个文件是宿主 web 客户端的 bundle 载荷，不是 Node 模块：宿主在浏览器里用
 * `window.__ModuleLoader__.load({ id, factory })` 加载它，factory 返回入口模块的
 * exports。入口模块仍然是一个 Cordis 插件（name / inject / apply），只是跑在浏览器里。
 *
 * 两个挂载点（都是实证契约，不是猜的 —— A-083）：
 *   1. 左侧栏图标  sidebar.panellist  → 一个小 SVG，label 必须是【函数】() => string；
 *                 传字符串会让整份侧栏菜单失败（ui-commands :4365-4367 的前车之鉴）。
 *   2. 完整页面    main               → 点侧栏图标后显示的整页组件，key 为包名。
 *   3. 详情页卡片  plugins.detail.section（保留）—— 按包名守卫，不画到别人的插件上
 *     （dsh-ops 的原话：the slot is mounted for every detail page）。
 * 契约来源：本机已装 dsh-free-search/lib/client.js :4291-4349（侧栏 + main）与
 *   dsh-ops/lib/components/panel（详情页守卫）。
 *
 * 数据来源：同源 fetch `/dsh-autonomy/api/state`（服务端 lib/index.js 挂的路由）。
 * 不走 remote 契约：那套 `ctx.get('remote.<ns>')` 的时序陷阱在 dsh-ops 里用三种写法
 * 绕了三次，没有第二个样本去验证它在我的情况下怎么表现。同源 HTTP 是浏览器最
 * 普通的能力，失败会如实显示，不会悄悄给半份数据。
 *
 * 面板纪律（与 lib/panel.js 一致，重设计也不许丢）：
 *   1. 不知道就显示「—」，绝不显示 0；
 *   2. 读失败必须看见（错误条在最上面，且不保留上一次的数据冒充当前）；
 *   3. 每条结论都要能追到凭什么（数字旁边标来源，悬停给原始字段）；
 *   4. 只读 —— 不给按钮，一次误点就能改掉闸门状态（折叠分区用原生 <details>）。
 */

window.__ModuleLoader__.load({
  id: "dsh-autonomy",
  factory: (require) => {
    const modules = {
      "client/index.js": {
        imports: {},
        run(module, exports, require) {
          "use strict";

          Object.defineProperty(exports, "__esModule", { value: true });

          const React = require("react");
          const h = React.createElement;

          const PACKAGE = "dsh-autonomy";
          const DISPLAY_NAME = "智囊"; // 用户看到的显示名；包名/路由保持不变（HANDOFF §5）
          const STATE_URL = "/dsh-autonomy/api/state";
          const POLL_MS = 5000;

          // ---- 宿主设计令牌 ----
          //
          // 面板嵌在宿主页面里，必须跟随宿主的浅色/深色主题：颜色、边框、圆角
          // 一律取宿主的 --dsw-* 变量，只在变量缺失时回退到一套「浅色主题也能
          // 看清」的中性值。
          //
          // 血泪教训（2026-11-29 真机验证）：写死 T.label1 这类深色主题专用的
          // 浅色文字，一到浅色主题就是白底白字 —— 数据全在，人却几乎看不见。
          const T = {
            label1: "var(--dsw-alias-label-primary, #1f2328)",
            label2: "var(--dsw-alias-label-secondary, #414750)",
            label3: "var(--dsw-alias-label-tertiary, #6b7280)",
            bg1: "var(--dsw-alias-bg-layer-1, rgba(0,0,0,0.035))",
            line1: "var(--dsw-alias-border-l1, rgba(0,0,0,0.07))",
            line2: "var(--dsw-alias-border-l2, rgba(0,0,0,0.11))",
            font: "var(--dsw-font-family, inherit)",
            mono: "var(--dsw-font-mono, ui-monospace,SFMono-Regular,Menlo,monospace)",
            rSm: "var(--dsw-radius-sm, 8px)",
            rMd: "var(--dsw-radius-md, 12px)",
            ok: "var(--dsw-alias-state-success-primary, #0f7b4f)",
            warn: "var(--dsw-alias-state-warn-primary, #a15c00)",
            bad: "var(--dsw-alias-state-error-primary, #b42318)",
            badBg: "var(--dsw-alias-bg-layer-1, rgba(180,35,24,0.08))",
          };

          // ---- 取数 ----
          //
          // 三态：loading / ready / failed。绝不用旧数据冒充当前数据 —— 这条是
          // 整个插件存在的理由，面板自己先破例就等于没有。
          function useAutonomyState() {
            const [view, setView] = React.useState({ kind: "loading" });

            React.useEffect(() => {
              let alive = true;
              let timer = 0;

              const pull = async () => {
                if (!alive) return;
                // 页面不可见时不拉：省下的不是 token，是不让后台标签页一直打接口
                if (typeof document !== "undefined" && document.hidden) return;
                try {
                  const response = await fetch(STATE_URL, {
                    credentials: "same-origin",
                    headers: { accept: "application/json" },
                  });
                  if (!response.ok) {
                    throw new Error(`HTTP ${response.status} ${response.statusText}`);
                  }
                  const data = await response.json();
                  if (!alive) return;
                  if (data && data.error) {
                    // 服务端把「读不到」也如实返回了，这里不能在界面上抹平它
                    setView({ kind: "failed", message: String(data.error), at: data.at });
                  } else {
                    setView({ kind: "ready", data });
                  }
                } catch (error) {
                  if (!alive) return;
                  setView({
                    kind: "failed",
                    message: error instanceof Error ? error.message : String(error),
                  });
                }
              };

              pull();
              timer = setInterval(pull, POLL_MS);
              // 切回标签页时立刻拉一次：否则用户回到这个页面会先看到最多 5 秒的旧数字，
              // 而「旧」和「真的没变」在界面上长得一模一样。
              const onVisible = () => {
                if (typeof document !== "undefined" && !document.hidden) pull();
              };
              if (typeof document !== "undefined") {
                document.addEventListener("visibilitychange", onVisible);
              }
              return () => {
                alive = false;
                clearInterval(timer);
                if (typeof document !== "undefined") {
                  document.removeEventListener("visibilitychange", onVisible);
                }
              };
            }, []);

            return view;
          }

          // ---- 小样式件 ----

          const CSS = {
            card: {
              border: `1px solid ${T.line2}`,
              borderRadius: T.rMd,
              padding: "14px 16px",
              marginBottom: 12,
              background: T.bg1,
            },
            page: {
              fontFamily: T.font,
              maxWidth: 1040,
              margin: "0 auto",
              padding: "24px 28px 64px",
              // main 槽宿主把外层高度限死且 overflow:hidden。页面自己不给高度也不
              // overflowY:auto，下半截就被切掉、鼠标滚轮也无处可滚（真机 12:16 实测）。
              // 对照 dsh-free-search/lib/client.js:151 的 .dshfs-page 同款三件套。
              height: "100%",
              minHeight: 0,
              overflowY: "auto",
              boxSizing: "border-box",
              display: "flex",
              flexDirection: "column",
              gap: 18,
            },
            pageHead: {
              display: "flex",
              alignItems: "baseline",
              justifyContent: "space-between",
              gap: 12,
              flexWrap: "wrap",
              paddingBottom: 12,
              borderBottom: `1px solid ${T.line2}`,
            },
            pageTitle: { fontSize: 22, fontWeight: 650, color: T.label1, margin: 0 },
            pageLead: { fontSize: 12, color: T.label3, marginTop: 4 },
            grid: {
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit,minmax(148px,1fr))",
              gap: 12,
            },
            stat: {
              border: `1px solid ${T.line2}`,
              borderRadius: T.rMd,
              padding: "12px 14px",
              background: T.bg1,
            },
            statK: { fontSize: 12, color: T.label3, marginBottom: 6 },
            statV: {
              fontSize: 24,
              fontWeight: 600,
              color: T.label1,
              fontFamily: T.mono,
              letterSpacing: "-0.5px",
              fontVariantNumeric: "tabular-nums",
              overflowWrap: "anywhere",
            },
            statN: { fontSize: 11, color: T.label3, marginTop: 5 },
            loadBar: { fontSize: 12, color: T.label3, padding: "0 0 2px" },
            details: {
              border: `1px solid ${T.line2}`,
              borderRadius: T.rMd,
              background: T.bg1,
              overflow: "hidden",
            },
            summary: {
              // 这里曾经写 listStyle:"none" 去掉原生三角 —— 结果「可以点开」这件事
              // 在界面上完全看不出来，五个分区像五块死掉的标题。可发现性优先于干净。
              cursor: "pointer",
              padding: "11px 15px",
              fontSize: 13,
              fontWeight: 600,
              color: T.label1,
            },
            sectionBody: { padding: "2px 15px 12px" },
            cnt: { color: T.label3, fontWeight: 400, marginLeft: 8, fontFamily: T.mono },
            head: {
              display: "flex",
              alignItems: "baseline",
              justifyContent: "space-between",
              gap: 12,
              marginBottom: 10,
            },
            title: { fontSize: 14, fontWeight: 600, color: T.label1 },
            sub: { fontSize: 11, color: T.label3 },
            tags: { display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 12 },
            row: {
              display: "flex",
              flexWrap: "wrap",
              gap: "6px 22px",
              marginBottom: 10,
            },
            cell: { display: "flex", alignItems: "baseline", gap: 6, fontSize: 12 },
            label: { color: T.label3 },
            value: { color: T.label1, fontFamily: T.mono, overflowWrap: "anywhere" },
            list: { margin: 0, padding: 0, listStyle: "none" },
            item: {
              fontSize: 12,
              lineHeight: 1.6,
              color: T.label2,
              overflowWrap: "anywhere",
              padding: "5px 0",
              borderTop: `1px solid ${T.line1}`,
            },
            mono: { fontFamily: T.mono, color: T.label1 },
            err: {
              border: `1px solid ${T.bad}`,
              background: T.badBg,
              color: T.bad,
              borderRadius: T.rSm,
              padding: "8px 10px",
              fontSize: 12,
              marginBottom: 10,
            },
            hint: { fontSize: 11, color: T.label3, marginTop: 8 },
          };

          const tone = {
            ok: { color: T.ok, background: T.bg1, border: T.ok },
            warn: { color: T.warn, background: T.bg1, border: T.warn },
            bad: { color: T.bad, background: T.bg1, border: T.bad },
            mute: { color: T.label3, background: T.bg1, border: T.line2 },
          };

          function Badge({ kind, children }) {
            const t = tone[kind] ?? tone.mute;
            return h(
              "span",
              {
                style: {
                  fontSize: 11,
                  lineHeight: "18px",
                  padding: "0 8px",
                  borderRadius: 999,
                  color: t.color,
                  background: t.background,
                  border: `1px solid ${t.border}`,
                  whiteSpace: "nowrap",
                },
              },
              children,
            );
          }

          function Cell({ label, value, color }) {
            return h(
              "span",
              { style: CSS.cell },
              h("span", { style: CSS.label }, label),
              h("span", { style: { ...CSS.value, color: color ?? CSS.value.color } }, value),
            );
          }

          function StatCard({ k, v, n }) {
            return h(
              "div",
              { style: CSS.stat },
              h("div", { style: CSS.statK }, k),
              h("div", { style: CSS.statV }, v),
              n != null ? h("div", { style: CSS.statN }, n) : null,
            );
          }

          // 折叠分区用原生 details —— 只读，不给按钮（面板纪律第 4 条）。
          function Section({ title, count, open, children }) {
            return h(
              "details",
              { style: CSS.details, open: open ? true : undefined },
              h(
                "summary",
                { style: CSS.summary },
                title,
                count != null ? h("span", { style: CSS.cnt }, String(count)) : null,
              ),
              h("div", { style: CSS.sectionBody }, children),
            );
          }

          // 「—」表示不知道。0 是一个断言，我们没资格随便下。
          function num(value) {
            return typeof value === "number" && Number.isFinite(value) ? value : "—";
          }

          // 比率转百分比：上游 kpi.fidelity 是 0–1（economics.js 的 covered/total），
          // 直接拼 % 会把 0.209 说成 "0.2%"，比真值小 100 倍。数字错比没有更糟。
          function percent(value) {
            if (typeof value !== "number" || !Number.isFinite(value)) return "—";
            return `${(value * 100).toFixed(1)}%`;
          }

          // locale 缺失时回退中文，不把 key 原样显示给用户
          function makeTr(t) {
            return (key, fallback) => {
              if (typeof t === "function") {
                try {
                  const said = t(key);
                  if (typeof said === "string" && said.length > 0 && said !== key) return said;
                } catch {
                  /* 字典缺失不是错误 */
                }
              }
              return fallback;
            };
          }

          // 一份数据、一处派生：卡片与完整页共用，避免两种排版两种数字（A-DSH98）
          function derive(view, tr) {
            const data = view.kind === "ready" ? view.data : null;
            const pending = Array.isArray(data?.pending) ? data.pending : null;
            const pendingCount = pending ? pending.length : null;
            const anchors = num(data?.anchorCount);
            const fidelity = data?.kpi?.fidelity;
            const l2 = Array.isArray(data?.unresolvedL2) ? data.unresolvedL2 : null;
            const registration = data?.registration ?? null;
            const tools = data?.tools?.entries ?? null;
            const toolNames = tools ? Object.keys(tools) : null;
            const suspect = tools
              ? Object.entries(tools).filter(([, row]) => String(row?.verdict ?? "").startsWith("suspect-unusable"))
              : null;
            const registeredOk = registration && Array.isArray(registration.ok) ? registration.ok.length : null;
            const registeredFailed = registration && Array.isArray(registration.failed) ? registration.failed.length : null;

            // 头部徽章：先写「现在的真相」，再写细节
            const badges = [];
            if (registeredFailed === null || registeredOk === null) {
              badges.push(h(Badge, { key: "reg", kind: "mute" }, tr("regUnknown", "工具注册：— （未读到 registration.json）")));
            } else if (registeredFailed > 0) {
              badges.push(h(Badge, { key: "reg", kind: "bad" }, tr("regFailed", `闸门已降级：${registeredFailed} 个工具注册失败`)));
            } else {
              badges.push(h(Badge, { key: "reg", kind: "ok" }, tr("regOk", `工具 ${registeredOk} 个已注册`)));
            }
            if (data?.config) {
              const on = data.config.gateEnabled !== false;
              badges.push(
                h(Badge, { key: "gate", kind: on ? "ok" : "warn" }, on ? tr("gateOn", "闸门：开") : tr("gateOff", "闸门：关")),
              );
            }
            if (pendingCount !== null) {
              badges.push(
                h(Badge, { key: "hyp", kind: pendingCount > 0 ? "warn" : "ok" }, tr("hypCount", `未决假设 ${pendingCount}`)),
              );
            }
            if (l2 && l2.length > 0) {
              badges.push(h(Badge, { key: "l2", kind: "warn" }, tr("l2Count", `L2 待补证据 ${l2.length}`)));
            }

            return {
              data, pending, pendingCount, anchors, fidelity, l2, registration, tools, toolNames,
              suspect, registeredOk, registeredFailed, badges,
            };
          }

          // 错误条永远在最上面：读失败必须看见，不用旧数据冒充当前
          function errorBar(view, tr) {
            if (view.kind !== "failed") return null;
            return h(
              "div",
              { key: "err", style: CSS.err },
              `${tr("readFailed", "读取状态失败")}：${view.message}`,
              h("div", { style: { marginTop: 4, opacity: 0.85 } }, tr("readFailedHint", "面板不会用旧数据假装成功。")),
            );
          }

          function sourceFoot(view, d, tr) {
            return h(
              "div",
              { key: "foot", style: CSS.hint },
              tr("readonly", "只读面板：写操作走 autonomy_* 工具或 node bin/autonomy.mjs"),
              d?.stateRoot ? ` · ${d.stateRoot}` : "",
              view.kind === "ready" && d?.at ? ` · ${String(d.at)}` : "",
            );
          }

          // ---- 详情页卡片（保留，标题改为显示名） ----

          function AutonomyStatus(props) {
            const { subject, t } = props;
            const view = useAutonomyState();
            const tr = makeTr(t);

            // 槽位对每一个详情页都会挂载，不按包名守卫就会把卡片画到别人的插件上
            const isOurs = !!subject && typeof subject === "object" && subject?.pkg?.name === PACKAGE;
            if (!isOurs) return null;

            const d = derive(view, tr);
            const body = [errorBar(view, tr)];

            body.push(
              h(
                "div",
                { key: "metrics", style: CSS.row },
                h(Cell, { label: tr("anchors", "锚点"), value: d.anchors }),
                h(Cell, { label: tr("fidelity", "结论保真度"), value: percent(d.fidelity) }),
                h(Cell, { label: tr("toolsKnown", "观测到的工具"), value: d.toolNames ? d.toolNames.length : "—" }),
                h(Cell, {
                  label: tr("suspect", "疑似不可用"),
                  value: d.suspect ? d.suspect.length : "—",
                  color: d.suspect && d.suspect.length > 0 ? T.warn : undefined,
                }),
                h(Cell, { label: tr("gates", "闸门判定"), value: num(d.data?.gateCount) }),
              ),
            );

            if (d.pending && d.pending.length > 0) {
              body.push(
                h("div", { key: "hypHead", style: CSS.sub },
                  tr("hypHead", "未决待证伪假设（这些关掉之前，闸门只会拦不可逆操作与重复同一工具）")),
                h(
                  "ul",
                  { key: "hypList", style: CSS.list },
                  d.pending.slice(0, 4).map((row, i) =>
                    h(
                      "li",
                      { key: row?.id ?? `h${i}`, style: CSS.item },
                      h("span", { style: CSS.mono }, String(row?.id ?? "?")),
                      " ",
                      h("span", { style: { color: T.label3 } }, `[${row?.tool ?? "?"}/${row?.outcome ?? "?"}]`),
                      " ",
                      String(row?.hypothesis ?? "").length > 110 ? `${String(row.hypothesis).slice(0, 110)}…` : String(row?.hypothesis ?? ""),
                    ),
                  ),
                  d.pending.length > 4
                    ? h("li", { style: { ...CSS.item, color: T.label3 } }, `…还有 ${d.pending.length - 4} 条`)
                    : null,
                ),
              );
            } else if (d.pending && d.pending.length === 0) {
              body.push(
                h("div", { key: "hypEmpty", style: { ...CSS.item, borderTop: "none", color: T.label3 } },
                  tr("hypEmpty", "无未决假设 —— 闸门放行。")),
              );
            }

            if (d.suspect && d.suspect.length > 0) {
              body.push(
                h("div", { key: "suspectHead", style: { ...CSS.sub, marginTop: 10 } },
                  tr("suspectHead", "疑似不可用（≥3 次全失败 —— 可能是环境限制，不是能力不存在）")),
                h(
                  "div",
                  { key: "suspectList", style: { ...CSS.item, borderTop: "none" } },
                  d.suspect.slice(0, 6)
                    .map(([name, row]) => `${name} ${row?.calls ?? "?"}次 ${Math.round(Number(row?.successRate ?? 0) * 100)}%`)
                    .join(" · "),
                ),
              );
            }

            body.push(sourceFoot(view, d.data, tr));

            return h(
              "div",
              { style: CSS.card },
              h(
                "div",
                { style: CSS.head },
                h("span", { style: CSS.title }, `${DISPLAY_NAME} · 自我治理`),
                h("span", { style: CSS.sub }, PACKAGE),
              ),
              h("div", { style: CSS.tags }, d.badges),
              ...body,
            );
          }

          // ---- 完整页面（侧边栏点开后显示）：概览 → 分区 → 来源 ----

          function AutonomyPage(props) {
            const t = props?.t;
            const view = useAutonomyState();
            const tr = makeTr(t);
            const d = derive(view, tr);
            const data = d.data;
            // 「正在读」和「读到了但没有」必须在界面上分得开：
            // 前者是 …（还没问出来），后者是 —（问了，但没有）。混成一个就是对用户撒谎。
            const loading = view.kind === "loading";
            const val = (v) => (loading ? "…" : v);

            const objectives = Array.isArray(data?.objectives) ? data.objectives : null;
            const pinned = data?.pinned ?? null;

            const sections = [
              h(
                Section,
                { key: "obj", title: tr("objectives", "目标栈"), count: objectives ? objectives.length : null, open: true },
                objectives && objectives.length > 0
                  ? h(
                      "ul",
                      { style: CSS.list },
                      objectives.slice(-12).reverse().map((o, i) =>
                        h(
                          "li",
                          { key: o?.id ?? `g${i}`, style: CSS.item },
                          h("span", { style: { color: T.label3 } }, `[${String(o?.status ?? "?")}] `),
                          String(o?.title ?? ""),
                          o?.nextStep ? h("div", { style: CSS.sub }, `下一步：${String(o.nextStep)}`) : null,
                        ),
                      ),
                    )
                  : h("div", { style: CSS.hint }, objectives ? "还没有目标。" : "—"),
              ),
              h(
                Section,
                { key: "hyp", title: tr("hypHead", "未决待证伪假设"), count: d.pendingCount, open: true },
                d.pending && d.pending.length > 0
                  ? h(
                      "ul",
                      { style: CSS.list },
                      d.pending.slice(0, 15).map((row, i) =>
                        h(
                          "li",
                          { key: row?.id ?? `h${i}`, style: CSS.item },
                          h("span", { style: CSS.mono }, String(row?.id ?? "?")),
                          " ",
                          h("span", { style: { color: T.label3 } }, `[${row?.tool ?? "?"}/${row?.outcome ?? "?"}]`),
                          " ",
                          String(row?.hypothesis ?? "").slice(0, 200),
                        ),
                      ),
                    )
                  : h("div", { style: CSS.hint }, d.pending ? "无未决假设 —— 闸门放行。" : "—"),
              ),
              h(
                Section,
                { key: "tools", title: tr("tools", "工具可用性（观测得出，不是猜的）"), count: d.toolNames ? d.toolNames.length : null, open: false },
                d.toolNames && d.toolNames.length > 0
                  ? h(
                      "ul",
                      { style: CSS.list },
                      d.toolNames.slice(0, 24).map((name) => {
                        const row = d.tools[name] ?? {};
                        return h(
                          "li",
                          { key: name, style: CSS.item },
                          h("span", { style: CSS.mono }, name),
                          " ",
                          h("span", { style: { color: T.label3 } },
                            `${num(row.calls)} 次 · ${row.successRate == null ? "—" : `${Math.round(Number(row.successRate) * 100)}%`} · ${String(row.verdict ?? "—")}`),
                        );
                      }),
                    )
                  : h("div", { style: CSS.hint }, d.toolNames ? "还没有工具调用被观测到。" : "—"),
              ),
              h(
                Section,
                { key: "l2", title: tr("l2", "L2 级操作待补证据"), count: d.l2 ? d.l2.length : null, open: false },
                d.l2 && d.l2.length > 0
                  ? h(
                      "ul",
                      { style: CSS.list },
                      d.l2.map((row, i) =>
                        h(
                          "li",
                          { key: row?.callId ?? `l${i}`, style: CSS.item },
                          h("span", { style: CSS.mono }, String(row?.tool ?? "?")),
                          " ",
                          h("span", { style: { color: T.label3 } }, `callId ${String(row?.callId ?? "—")} · ${String(row?.outcome ?? "—")}`),
                        ),
                      ),
                    )
                  : h("div", { style: CSS.hint }, d.l2 ? "没有待补证据的 L2 操作。" : "—"),
              ),
              h(
                Section,
                { key: "pinned", title: tr("pinned", "不可压缩约束"), count: pinned && pinned.count != null ? pinned.count : null, open: false },
                pinned && pinned.text
                  ? h("pre", { style: { ...CSS.mono, whiteSpace: "pre-wrap", margin: 0 } }, String(pinned.text))
                  : h("div", { style: CSS.hint }, pinned ? "没有不可压缩条目。" : "—"),
              ),
            ];

            return h(
              "div",
              { style: CSS.page },
              h(
                "header",
                { style: CSS.pageHead },
                h(
                  "div",
                  null,
                  h("h1", { style: CSS.pageTitle }, tr("displayName", DISPLAY_NAME)),
                  h("div", { style: CSS.pageLead }, tr("pageLead", "自我治理控制台 · 只读 · 数据来自插件实时快照")),
                ),
                loading ? null : h("div", { style: CSS.tags }, d.badges),
              ),
              errorBar(view, tr),
              loading
                ? h(
                    "div",
                    { style: CSS.loadBar },
                    tr("loading", "正在读取插件状态…（首次全量聚合较慢，几秒后数字会自动出现）"),
                  )
                : null,
              h(
                "div",
                { style: CSS.grid },
                h(StatCard, { k: tr("anchors", "锚点"), v: val(d.anchors) }),
                h(StatCard, { k: tr("fidelity", "结论保真度"), v: val(percent(d.fidelity)), n: "覆盖 / 不可压" }),
                h(StatCard, { k: tr("objectives", "目标"), v: val(objectives ? objectives.length : "—"), n: "含已关闭" }),
                h(StatCard, { k: tr("hyp", "未决假设"), v: val(d.pendingCount == null ? "—" : d.pendingCount), n: "关闭前不下结论" }),
                h(StatCard, { k: tr("tools", "观测工具"), v: val(d.toolNames ? d.toolNames.length : "—") }),
                h(StatCard, { k: tr("gates", "闸门判定"), v: val(num(data?.gateCount)) }),
              ),
              ...(loading ? [] : sections),
              sourceFoot(view, data, tr),
            );
          }

          // ---- 侧边栏小图标（18x18 SVG，label 必须是函数） ----

          function AutonomyPanelIcon() {
            return h(
              "svg",
              { width: 18, height: 18, viewBox: "0 0 24 24", fill: "none", "aria-hidden": "true" },
              h("path", { d: "M12 3a7 7 0 0 0-4 12.7V19h8v-3.3A7 7 0 0 0 12 3z", stroke: "currentColor", strokeWidth: "1.8", strokeLinejoin: "round" }),
              h("path", { d: "M9.5 22h5", stroke: "currentColor", strokeWidth: "1.8", strokeLinecap: "round" }),
            );
          }

          // ---- Cordis 插件入口（浏览器侧） ----

          exports.name = "dsh-autonomy-panel";
          exports.inject = ["slots"];

          exports.apply = function apply(ctx) {
            // 客户端 bundle 跑在浏览器里，宿主服务端没有日志证明它加载到哪一步（A-DSH19），
            // 所以这里刻意留 console 痕迹：打开浏览器控制台筛 [dsh-autonomy] 即知卡在哪。
            try {
              const slots =
                ctx && ctx.slots && typeof ctx.slots.inject === "function"
                  ? ctx.slots
                  : ctx && typeof ctx.get === "function"
                    ? ctx.get("slots")
                    : null;

              if (!slots || typeof slots.inject !== "function") {
                console.error(
                  "[dsh-autonomy] 客户端已加载，但拿不到 slots 服务 —— 面板不会出现。ctx 上的键：" +
                    (ctx ? Object.keys(ctx).join(",") : "ctx 为空"),
                );
                return;
              }

              console.info(`[dsh-autonomy] ${DISPLAY_NAME} 客户端已加载，正在注册侧栏 + 主页面 + 详情卡`);

              // 用生成器把注册挂到槽位生命周期上：槽位卸载时注册自动撤掉。
              // 1) 左侧栏图标：label 必须是函数，传字符串会让整份菜单失败。
              slots.inject("sidebar.panellist", function* () {
                yield slots.register(
                  { name: "sidebar.panellist", id: PACKAGE, order: 30, label: () => DISPLAY_NAME },
                  AutonomyPanelIcon,
                );
                console.info(`[dsh-autonomy] ${DISPLAY_NAME} 侧栏图标注册完成`);
              });

              // 2) 完整页面：点侧栏图标后显示，key 为包名（与 dsh-free-search 同一契约）。
              slots.inject("main", function* () {
                yield slots.register({ name: "main", key: PACKAGE }, AutonomyPage);
                console.info(`[dsh-autonomy] ${DISPLAY_NAME} 主页面注册完成`);
              });

              // 3) 详情页卡片（保留，order 60 排在 dsh-ops 诊断卡之后）。
              slots.inject("plugins.detail.section", function* () {
                yield slots.register(
                  { name: "plugins.detail.section", id: "dsh-autonomy.status", order: 60 },
                  AutonomyStatus,
                );
                console.info("[dsh-autonomy] plugins.detail.section 注册完成");
              });
            } catch (error) {
              console.error("[dsh-autonomy] 客户端注册失败：", error);
            }
          };
        },
      },
    };

    const cache = Object.create(null);

    function load(id) {
      if (cache[id]) return cache[id].exports;
      const entry = modules[id];
      if (!entry) throw new Error(`Unknown dsh-autonomy browser module: ${id}`);
      const module = { exports: {} };
      cache[id] = module;
      entry.run(module, module.exports, (request) =>
        Object.hasOwn(entry.imports, request) ? load(entry.imports[request]) : require(request),
      );
      return module.exports;
    }

    return load("client/index.js");
  },
});
