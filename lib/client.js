/**
 * dsh-autonomy（显示名：小智）的客户端面板 bundle。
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
 *
 * 视觉规格（2026-11-29 重设计，A-093）：
 *   - 颜色只取宿主 --dsw-* 令牌；写死色值在浅色主题下等于白底白字（A-086）。
 *   - 强调色不自己造：宿主没有 info/accent 这类主色令牌，自造一个蓝在深色主题下
 *     就得再配一个亮蓝，两套值迟早有一处对不上（A-086 的教训）。改用中性强调 +
 *     语义色（绿/橙/红）只在「真的有事」时出现 —— 颜色带信息，比颜色好看更重要。
 *   - 填充/阴影一律用 color-mix 按 label-primary 调透明度，浅色得半透明墨、
 *     深色得半透明白，一套值自动适配两套主题（A-087 说令牌值只能运行时拿）。
 *   - 卡片用 bg-layer-2 + 1px 边框 + 极轻投影做出体积；纯边框在浅色下会糊成一片网格。
 *   - 六张指标卡用 flex-wrap（不是 6 列 grid）：固定列数在窄屏会剩一张孤卡。
 *   - 全部内联样式，不引 styles Builtin —— inject 里写 styles 会让插件永远等待激活
 *     （A-092），为一个 hover 效果冒这个风险不值得。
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
          const DISPLAY_NAME = "小智"; // 用户看到的显示名；包名/路由保持不变（HANDOFF §5）
          const STATE_URL = "/dsh-autonomy/api/state";
          const POLL_MS = 5000;
          // 读取必须有时间上限（第 25 轮审查，2026-12-01）。
          // 没有上限时：宿主卡住 → fetch 永远 pending → await 永不返回 →
          // 面板停在旧数据上，页脚还写着「每 5 秒刷新」。请求挂死和「数据没变」
          // 在界面上长得一模一样，而用户会以为数字是新的。
          const FETCH_TIMEOUT_MS = 8000;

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
            bg1: "var(--dsw-alias-bg-layer-1, rgba(0,0,0,0.028))",
            bg2: "var(--dsw-alias-bg-layer-2, rgba(0,0,0,0.045))",
            bg3: "var(--dsw-alias-bg-layer-3, rgba(0,0,0,0.062))",
            line1: "var(--dsw-alias-border-l1, rgba(0,0,0,0.07))",
            line2: "var(--dsw-alias-border-l2, rgba(0,0,0,0.11))",
            font: "var(--dsw-font-family, inherit)",
            mono: "var(--dsw-font-mono, ui-monospace,SFMono-Regular,Menlo,monospace)",
            rSm: "var(--dsw-radius-sm, 8px)",
            rMd: "var(--dsw-radius-md, 12px)",
            ok: "var(--dsw-alias-state-success-primary, #0f7b4f)",
            warn: "var(--dsw-alias-state-warn-primary, #a15c00)",
            bad: "var(--dsw-alias-state-error-primary, #b42318)",
          };

          // 强调色不引入第二套皮肤：测试钉死了「hex 只许出现在 T 表里，且每项必须是
          // var(--dsw-*)」，而宿主并没有 info/accent 这类主色令牌 —— 自己造一个蓝，
          // 在深色主题下就得再配一个亮蓝，两套值迟早有一处对不上（A-086 的教训）。
          // 所以走中性强调 + 语义色（绿/橙/红）只在「真的有事」时出现：
          // 颜色带信息，比颜色好看更重要。
          // 进度条填充：用 label1 的透明度调制，而不是 label2 —— label2 太接近卡片底色，
          // 深色主题下"填满了"和"空着"几乎看不出区别（v3 截图实测）。
          // 半透明写法让它自动适配深浅两套主题：浅色得半透明墨，深色得半透明白。
          const SOFT_FILL = `linear-gradient(90deg, color-mix(in srgb, ${T.label1} 58%, transparent), color-mix(in srgb, ${T.label1} 24%, transparent))`;
          const soft = (state) => `color-mix(in srgb, ${state} 8%, transparent)`;
          const softLine = (state) => `color-mix(in srgb, ${state} 30%, transparent)`;
          // 阴影也必须跟着主题走：写死深墨半透明阴影，到深色主题就是黑底上抹黑，
          // 卡片彻底平掉、和背景糊成一片。用 label1 调透明度：
          // 浅色得半透明墨影，深色得半透明亮边 —— 一套值两种主题都对。
          const SHADOW = `0 1px 2px color-mix(in srgb, ${T.label1} 7%, transparent), 0 1px 3px color-mix(in srgb, ${T.label1} 5%, transparent)`;

          // ---- 取数 ----
          //
          // 三态：loading / ready / failed。绝不用旧数据冒充当前数据 —— 这条是
          // 整个插件存在的理由，面板自己先破例就等于没有。
          function useAutonomyState() {
            const [view, setView] = React.useState({ kind: "loading" });

            React.useEffect(() => {
              let alive = true;
              let timer = 0;
              // 上一次**成功**读到数据的时刻（浏览器时钟）。
              // 为什么单独记：读失败时界面显示的是错误条，但用户真正想知道的是
              // 「我已经多久没拿到新数据了」—— 只有失败那一刻不够，
              // 「上一次成功」才能说清这个坏掉了多久。
              let lastSuccessAt = 0;

              const pull = async () => {
                if (!alive) return;
                // 页面不可见时不拉：省下的不是 token，是不让后台标签页一直打接口
                if (typeof document !== "undefined" && document.hidden) return;
                // 超时闸：AbortController 让挂死的请求能被放弃。
                // 只有 Promise.race + setTimeout 不够 —— 那个定时器挂掉后
                // 仍然占着连接，而 abort 才是真的把请求掐断。
                const controller = typeof AbortController === "function" ? new AbortController() : null;
                let timedOut = false;
                const timeoutTimer =
                  typeof setTimeout === "function"
                    ? setTimeout(() => {
                        timedOut = true;
                        try {
                          controller?.abort();
                        } catch {
                          /* 忽略：没有 controller 时靠下面的超时分支兜底 */
                        }
                      }, FETCH_TIMEOUT_MS)
                    : 0;
                try {
                  const response = await fetch(STATE_URL, {
                    credentials: "same-origin",
                    headers: { accept: "application/json" },
                    ...(controller ? { signal: controller.signal } : {}),
                  });
                  if (!response.ok) {
                    throw new Error(`HTTP ${response.status} ${response.statusText}`);
                  }
                  const data = await response.json();
                  if (!alive) return;
                  if (data && data.error) {
                    // 服务端把「读不到」也如实返回了，这里不能在界面上抹平它
                    setView({ kind: "failed", message: String(data.error), at: data.at, lastSuccessAt });
                  } else {
                    lastSuccessAt = Date.now();
                    setView({ kind: "ready", data, lastSuccessAt });
                  }
                } catch (error) {
                  if (!alive) return;
                  setView({
                    kind: "failed",
                    message: timedOut
                      ? `读取超时（${Math.round(FETCH_TIMEOUT_MS / 1000)} 秒没有响应）`
                      : error instanceof Error
                        ? error.message
                        : String(error),
                    lastSuccessAt,
                  });
                } finally {
                  if (timeoutTimer) clearTimeout(timeoutTimer);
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

          // ---- 样式表（内联对象，不引 styles Builtin —— 见文件头 A-092 说明） ----

          const CSS = {
            page: {
              fontFamily: T.font,
              maxWidth: 1080,
              margin: "0 auto",
              padding: "30px 34px 64px",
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

            // 页头：图标块 + 标题组 + 右侧徽章，底部分隔线收束视线
            head: {
              flexShrink: 0,
              display: "flex",
              alignItems: "flex-start",
              gap: 14,
              flexWrap: "wrap",
              paddingBottom: 18,
              borderBottom: `1px solid ${T.line1}`,
            },
            logo: {
              width: 44,
              height: 44,
              flex: "0 0 44px",
              borderRadius: 13,
              // 中性浮雕块：靠上下渐变 + 1px 内描边立起来，不借任何主色。
              background: `linear-gradient(180deg, ${T.bg3}, ${T.bg1})`,
              color: T.label1,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              boxShadow: `inset 0 0 0 1px ${T.line2}`,
            },
            headText: { flex: "1 1 240px", minWidth: 0, paddingTop: 1 },
            title: { margin: 0, fontSize: 21, fontWeight: 680, letterSpacing: "-0.3px", lineHeight: 1.2, color: T.label1 },
            lead: { marginTop: 4, fontSize: 12, color: T.label3, lineHeight: 1.5 },
            badges: { display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center", paddingTop: 4 },

            // 徽章：语义色只在「有话说」时出现，正常状态用中性灰
            badge: {
              display: "inline-flex",
              alignItems: "center",
              gap: 5,
              fontSize: 11.5,
              lineHeight: "21px",
              padding: "0 9px",
              borderRadius: 7,
              border: `1px solid ${T.line1}`,
              background: T.bg1,
              color: T.label2,
              whiteSpace: "nowrap",
              fontWeight: 500,
            },
            badgeDot: { width: 5, height: 5, borderRadius: "50%", background: "currentColor", flex: "0 0 auto" },

            // 指标卡：flex 均分，窄屏自动换行（固定列数会剩孤卡）
            grid: { flexShrink: 0, display: "flex", flexWrap: "wrap", gap: 10 },
            stat: {
              display: "flex",
              flexDirection: "column",
              flex: "1 1 150px",
              minWidth: 150,
              border: `1px solid ${T.line1}`,
              borderRadius: 13,
              padding: "13px 14px 12px",
              background: T.bg2,
              boxShadow: SHADOW,
              boxSizing: "border-box",
            },
            statK: {
              fontSize: 11,
              fontWeight: 560,
              color: T.label3,
              letterSpacing: "0.3px",
              whiteSpace: "nowrap",
              overflow: "hidden",
              textOverflow: "ellipsis",
            },
            statRow: { display: "flex", alignItems: "baseline", gap: 2, marginTop: 7 },
            statV: {
              fontSize: 26,
              fontWeight: 640,
              lineHeight: 1,
              letterSpacing: "-0.8px",
              fontFamily: T.mono,
              fontVariantNumeric: "tabular-nums",
              color: T.label1,
            },
            statU: { fontSize: 11.5, color: T.label3, fontWeight: 500, marginLeft: 2 },
            statFoot: { marginTop: "auto" },
            statN: { fontSize: 10.5, color: T.label3, marginTop: 6, lineHeight: 1.35 },
            bar: { height: 4, borderRadius: 999, background: T.line1, marginTop: 8, overflow: "hidden" },
            barFill: {
              display: "block",
              height: "100%",
              borderRadius: 999,
              background: SOFT_FILL,
            },

            // 分区：一整块卡片，展开时 summary 变色 + 分隔线，折叠/展开状态一眼可辨
            details: {
              flexShrink: 0,
              border: `1px solid ${T.line1}`,
              borderRadius: 13,
              background: T.bg2,
              boxShadow: SHADOW,
              overflow: "hidden",
            },
            summary: {
              // 保留原生三角：写 listStyle:"none" 去掉它，「可以点开」这件事在界面上
              // 就完全看不出来了，五个分区像五块死掉的标题。可发现性优先于干净。
              cursor: "pointer",
              display: "flex",
              alignItems: "center",
              gap: 9,
              padding: "12px 16px",
              fontSize: 13,
              fontWeight: 600,
              color: T.label1,
            },
            accentBar: { width: 3, height: 13, borderRadius: 2, background: T.label2, flex: "0 0 auto" },
            cnt: {
              marginLeft: "auto",
              fontFamily: T.mono,
              fontSize: 11,
              fontWeight: 600,
              color: T.label2,
              background: T.bg1,
              border: `1px solid ${T.line1}`,
              borderRadius: 6,
              padding: "0 7px",
              lineHeight: "18px",
            },
            sectionBody: { padding: "4px 16px 10px", borderTop: `1px solid ${T.line1}` },

            // 列表：圆点 + 等宽标签 + 正文，三段落对齐
            list: { margin: 0, padding: 0, listStyle: "none" },
            item: {
              display: "flex",
              alignItems: "baseline",
              gap: 9,
              padding: "8px 0",
              fontSize: 12.5,
              lineHeight: 1.6,
              color: T.label2,
              borderTop: `1px solid ${T.line1}`,
            },
            itemFirst: { borderTop: "none" },
            bullet: { flex: "0 0 auto", width: 5, height: 5, borderRadius: "50%", background: T.line2, position: "relative", top: -2 },
            pill: {
              flex: "0 0 auto",
              fontFamily: T.mono,
              fontSize: 10.5,
              lineHeight: "17px",
              padding: "0 6px",
              borderRadius: 5,
              background: T.bg1,
              border: `1px solid ${T.line1}`,
              color: T.label2,
            },
            pillFixed: { flex: "0 0 auto", minWidth: 138, fontFamily: T.mono, fontSize: 11, color: T.label1, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" },
            pillSoft: { flex: "0 0 auto", fontFamily: T.mono, fontSize: 10.5, color: T.label3 },
            grow: { minWidth: 0, flex: "1 1 auto", overflowWrap: "anywhere" },
            sub: { fontSize: 11, color: T.label3, marginTop: 3, lineHeight: 1.5 },

            // 加载/错误
            loadBar: { fontSize: 12, color: T.label3, padding: "0 0 2px" },
            err: {
              border: `1px solid ${T.bad}`,
              background: soft(T.bad),
              color: T.bad,
              borderRadius: T.rSm,
              padding: "10px 12px",
              fontSize: 12,
              lineHeight: 1.6,
            },

            // 页脚：一行说明 + 一行来源，都在灰阶里退到最后
            foot: {
              flexShrink: 0,
              fontSize: 10.5,
              color: T.label3,
              lineHeight: 1.8,
              paddingTop: 10,
              borderTop: `1px solid ${T.line1}`,
              display: "flex",
              flexDirection: "column",
              gap: 1,
            },
            footRow: { display: "flex", gap: 6, flexWrap: "wrap", alignItems: "baseline" },
            code: {
              fontFamily: T.mono,
              fontSize: 10,
              background: T.bg2,
              padding: "0 4px",
              borderRadius: 3,
              wordBreak: "break-all",
            },

            // 详情页卡片（窄栏，比整页紧凑一档）
            card: {
              border: `1px solid ${T.line1}`,
              borderRadius: 13,
              padding: "14px 16px",
              background: T.bg2,
              boxShadow: SHADOW,
              fontFamily: T.font,
            },
            cardHead: { display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 12, marginBottom: 10 },
            cardTitle: { fontSize: 14, fontWeight: 640, color: T.label1 },
            cardSub: { fontSize: 10.5, color: T.label3, fontFamily: T.mono },
            cellRow: { display: "flex", flexWrap: "wrap", gap: "8px 20px", marginBottom: 10 },
            cell: { display: "flex", alignItems: "baseline", gap: 5, fontSize: 12, minWidth: 92 },
            cellK: { color: T.label3, fontSize: 11 },
            cellV: { color: T.label1, fontFamily: T.mono, fontVariantNumeric: "tabular-nums", overflowWrap: "anywhere" },
            // 首次运行的引导条：样式贴住卡片（同底色同圆角），不做成显眼横幅 ——
            // 它是说明不是警告，警告的活留给 errorBar。flexShrink:0 是 A-093 的教训：
            // page 的直接子项不钉住就会被压扁，内容「自己消失」。
            intro: {
              fontSize: 12,
              lineHeight: 1.7,
              color: T.label2,
              background: T.bg2,
              border: `1px solid ${T.line1}`,
              borderRadius: T.rMd,
              padding: "10px 14px",
              flexShrink: 0,
            },
            hint: { fontSize: 11, color: T.label3, marginTop: 6 },
            mono: { fontFamily: T.mono, color: T.label1 },
            pre: { fontFamily: T.mono, whiteSpace: "pre-wrap", margin: 0, fontSize: 11.5, color: T.label2, lineHeight: 1.6 },
          };

          // 语义色的四种基调：正常/警示/错误/中性
          const tone = {
            ok: { color: T.ok, background: soft(T.ok), border: softLine(T.ok) },
            warn: { color: T.warn, background: soft(T.warn), border: softLine(T.warn) },
            bad: { color: T.bad, background: soft(T.bad), border: softLine(T.bad) },
            mute: { color: T.label2, background: T.bg1, border: T.line1 },
          };

          function Badge({ kind, children }) {
            const t = tone[kind] ?? tone.mute;
            return h(
              "span",
              { style: { ...CSS.badge, color: t.color, background: t.background, border: `1px solid ${t.border}` } },
              h("i", { style: CSS.badgeDot }),
              children,
            );
          }

          function Cell({ label, value, color }) {
            return h(
              "span",
              { style: CSS.cell },
              h("span", { style: CSS.cellK }, label),
              h("span", { style: { ...CSS.cellV, color: color ?? CSS.cellV.color } }, value),
            );
          }

          // 指标卡：k 标签 / v 数字 / u 单位 / n 注释 / bar 0–1 进度
          // tone 只有 warn / bad 两种语义（绿/红表示"这里有数值异常"），
          // 没有 accent —— 没有异常的数字就该是中性墨色，不靠颜色争视线。
          function StatCard({ k, v, u, n, tone: kind, bar }) {
            const valueStyle =
              kind === "warn" ? { ...CSS.statV, color: T.warn }
                : kind === "bad" ? { ...CSS.statV, color: T.bad }
                  : CSS.statV;
            const hasBar = typeof bar === "number" && Number.isFinite(bar);
            return h(
              "div",
              { style: CSS.stat },
              h("div", { style: CSS.statK }, k),
              h(
                "div",
                { style: CSS.statRow },
                h("span", { style: valueStyle }, v),
                u ? h("span", { style: CSS.statU }, u) : null,
              ),
              hasBar || n
                ? h(
                    "div",
                    { style: CSS.statFoot },
                    hasBar
                      ? h("div", { style: CSS.bar }, h("i", { style: { ...CSS.barFill, width: `${Math.max(0, Math.min(1, bar)) * 100}%` } }))
                      : null,
                    n ? h("div", { style: CSS.statN }, n) : null,
                  )
                : null,
            );
          }

          // 折叠分区用原生 details —— 只读，不给按钮（面板纪律第 4 条）。
          function Section({ title, count, tone: kind, open, children, note }) {
            const barColor = kind === "warn" ? T.warn : kind === "ok" ? T.ok : T.label2;
            return h(
              "details",
              { style: CSS.details, open: open ? true : undefined },
              h(
                "summary",
                { style: CSS.summary },
                h("i", { style: { ...CSS.accentBar, background: barColor } }),
                title,
                count != null ? h("span", { style: CSS.cnt }, String(count)) : null,
              ),
              h(
                "div",
                { style: CSS.sectionBody },
                // 截断必须自己说出来。不说的后果：用户以为「库里就只有 12 条目标」，
                // 而实际是我只画了 12 条 —— 两边都没撒谎，错在那句话没人写（A-144 家族）。
                note ? h("div", { style: CSS.hint }, note) : null,
                children,
              ),
            );
          }

          // 统一列表项：圆点 + 可选标签 + 正文（+ 可选的次要行）
          function Item({ first, dot, pills, children, sub }) {
            return h(
              "li",
              { style: first ? { ...CSS.item, ...CSS.itemFirst } : CSS.item },
              h("i", {
                style: {
                  ...CSS.bullet,
                  background: dot === "ok" ? T.ok : dot === "warn" ? T.warn : dot === "bad" ? T.bad : T.line2,
                },
              }),
              pills,
              h("span", { style: CSS.grow }, children, sub ? h("div", { style: CSS.sub }, sub) : null),
            );
          }

          // 「—」表示不知道。0 是一个断言，我们没资格随便下。
          function num(value) {
            return typeof value === "number" && Number.isFinite(value) ? value : "—";
          }

          // 比率转百分比：上游 kpi.fidelity 是 0–1（economics.js 的 coveredHard/total，
          // 只认有凭据的覆盖），直接拼 % 会把 0.209 说成 "0.2%"，比真值小 100 倍。
          // 数字错比没有更糟；口径含糊比数字错更隐蔽 —— 所以卡片注释里写明是「硬覆盖」。
          function percent(value) {
            if (typeof value !== "number" || !Number.isFinite(value)) return "—";
            return `${(value * 100).toFixed(1)}%`;
          }

          function ratio(value) {
            return typeof value === "number" && Number.isFinite(value) ? value : null;
          }

          // 快照时间在状态里是 ISO UTC（"2026-11-30T05:54:01.357Z"），
          // 直接贴给用户看，UTC+8 的人会读成「五小时前」。这里转成本地时间并标注，
          // 与 CLI 的 lib/core/time.js 保持同一套说法（存储 UTC、展示本地）。
          // 不用「N 分钟前」：那是相对量，每 5 秒重渲染一次就得跟着变，
          // 而页面真正要回答的是「这个快照是什么时候的」，绝对时间更准。
          function fmtLocal(iso) {
            const when = new Date(String(iso ?? ""));
            if (!Number.isFinite(when.getTime())) return null;
            const pad = (n) => String(n).padStart(2, "0");
            return `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())} ${pad(when.getHours())}:${pad(when.getMinutes())}:${pad(when.getSeconds())}`;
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
            // 最久那条未决假设挂了多久。为什么要这个数：只报「10 条未决」看不出严重性 ——
            // 十条都是刚才一分钟内冒出来的，和一条挂了三天，完全是两种局面。
            // 时间戳来自服务端快照（validFrom，缺失时退回 createdAt），差值用浏览器当前时间算 ——
            // 即「服务端说它从 11-28 07:00 挂着」+「浏览器现在几点」。代价是客户端时钟跑偏时
            // 这个数会跟着偏；换来的是不必等下一次轮询就能显示实时时长。面板本来就是只读展示，
            // 偏差只影响这一句人话，不影响闸门与分诊的任何判断（那些都在服务端算）。
            const oldestPending = (() => {
              if (!pending || !pending.length) return null;
              const now = Date.now();
              let oldest = 0;
              for (const row of pending) {
                const from = row?.validFrom ?? row?.createdAt;
                if (!from) continue;
                const start = new Date(from).getTime();
                if (Number.isNaN(start)) continue;
                oldest = Math.max(oldest, now - start);
              }
              return oldest;
            })();
            const spanText = (ms) => {
              if (ms == null) return "—";
              const h = Math.floor(ms / 3600000);
              if (h < 1) return `${Math.max(1, Math.floor(ms / 60000))} 分钟`;
              if (h < 48) return `${h} 小时`;
              return `${Math.floor(h / 24)} 天`;
            };
            const anchors = num(data?.anchorCount);
            const fidelity = data?.kpi?.fidelity;
            // 覆盖的证据强度：coveredHard 是有凭据的，claimedButWeak 是「标了但站不住」。
            // 面板只显示硬档，但要把弱的那部分说出来 —— 否则用户以为差的那截是漏记，
            // 其实可能是「写过的锚点正文里只有『必须』这类通用词」。
            const coverage = data?.kpi?.coverage ?? null;
            const l2 = Array.isArray(data?.unresolvedL2) ? data.unresolvedL2 : null;
            const registration = data?.registration ?? null;
            const tools = data?.tools?.entries ?? null;
            const toolNames = tools ? Object.keys(tools) : null;
            const suspect = tools
              ? Object.entries(tools).filter(([, row]) => String(row?.verdict ?? "").startsWith("suspect-unusable"))
              : null;
            const registeredOk = registration && Array.isArray(registration.ok) ? registration.ok.length : null;
            const registeredFailed = registration && Array.isArray(registration.failed) ? registration.failed.length : null;
            // 分诊结果：插件在服务端算好（state.js 的 triage 字段），面板只负责说人话。
            // 为什么要在面板露出：未决假设 10 条时，人分不清哪条还算数、哪条只是
            // 三天前一次工具抖动的残影。分诊把它们分成「可以关 / 已经静默 / 还要人看」，
            // 面板不显示这个数字，用户就只能靠 autonomy_triage 才知道有这回事。
            const triage = data?.triage ?? null;
            // 自检摘要（服务端 selfAudit 算好，只带 score/verdict/top）。
            // 为什么值得占一个徽章位：锚点数、未决数这些是"存量"，看得见的是数量，
            // 看不见的是"机制在骗自己"——比如 137 条 L2 看起来像 137 次灾难，
            // 实际只有 3 条真欠账。存量指标不会告诉你这件事，主动巡检会。
            const audit = data?.audit ?? null;
            // 数据时刻 vs 读取时刻（第 25 轮审查）。
            // dataAt 是「底层记录最后一次变化是什么时候」，服务端算好传过来；
            // at 是「这份快照是什么时候读的」。插件卡住两小时不动时，at 每次都是现在，
            // 只有 dataAt 会老 —— 把两个时间混着显示，界面就在假装新鲜。
            const dataAt = typeof data?.dataAt === "string" ? data.dataAt : null;
            const dataAgeMs = typeof data?.dataAgeMs === "number" && Number.isFinite(data.dataAgeMs) ? data.dataAgeMs : null;
            // 客户端时钟：上一次成功读到数据的时刻（读失败时页脚要报它）。
            const lastSuccessAt = typeof view.lastSuccessAt === "number" && view.lastSuccessAt > 0 ? view.lastSuccessAt : null;
            // 第 36 轮：归档条数。面板上的闸门数、未决数、保真度都只算**活动窗口**
            // （轮转后主文件只留最近 N 行）。归档里的历史行确实存在，但不在这些数字里。
            // 不说出来，用户就会把「活动窗口」当成「全部历史」——这是第 36 轮查出的
            // 真缺陷：注释写着「归档不是删除，仍然可查」，而当时 lib/ 与 bin/ 零处读归档。
            const archives = data?.archives && typeof data.archives === "object" ? data.archives : null;
            const archivedRows = archives
              ? Object.values(archives).reduce((sum, item) => sum + (Number(item?.rows) || 0), 0)
              : null;
            // 第 41 轮：缓存健康度是快照字段，不是客户端自己猜出来的派生数。
            const cacheHealth = data?.cacheHealth && typeof data.cacheHealth === "object" ? data.cacheHealth : null;

            // 头部徽章：先写「现在的真相」，再写细节
            const badges = [];
            if (audit) {
              // 三档：有必须处理的（bad）> 有该补的账（warn）> 清爽（ok）。
              // 文案刻意不写"健康度 87%"这类假精确 —— 自检算的是条目数，不是百分比。
              if (audit.bad > 0) {
                badges.push(
                  h(
                    Badge,
                    { key: "audit", kind: "bad" },
                    tr("auditBad", `自检：${audit.bad} 项必须处理${audit.top ? `（${audit.top}）` : ""}`),
                  ),
                );
              } else if (audit.warn > 0) {
                badges.push(
                  h(
                    Badge,
                    { key: "audit", kind: "warn" },
                    tr("auditWarn", `自检：${audit.warn} 项该补${audit.top ? `（${audit.top}）` : ""}`),
                  ),
                );
              } else {
                badges.push(h(Badge, { key: "audit", kind: "ok" }, tr("auditOk", "自检：七项全清爽")));
              }
            }
            // registration 有三种截然不同的状态，混成一句就是把「我不知道」说成「我没有」：
            //   读到了（有 ok/failed）→ 报真实数字；
            //   没读到，但文件读失败 → 读失败（内容可能坏了），和「没写过」不是一回事；
            //   没读到，也没读失败 → 文件可能还没写出来（插件刚装上时就是这样）。
            // 第 31 轮：以前第二种和第三种共用一句话，panel.js 还写成「文件不存在」——
            // 「不存在」是断言，「没读到」才是事实。
            const registrationBroken = data?.registrationReadFailed === true;
            if (registeredFailed === null || registeredOk === null) {
              badges.push(
                h(
                  Badge,
                  { key: "reg", kind: registrationBroken ? "bad" : "mute" },
                  registrationBroken
                    ? tr("regBroken", "工具注册：读不到 registration.json（内容可能坏了）")
                    : tr("regUnknown", "工具注册：— （还没读到 registration.json）"),
                ),
              );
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
                // 口径要写明：面板的未决假设是**全库**（所有会话），而 autonomy_state
                // 工具默认只看本会话。两处数字本来就不同（A-DSH98 允许不同口径），
                // 不允许的是「看的人不知道自己看的是哪个口径」（第 29 轮）。
                h(Badge, { key: "hyp", kind: pendingCount > 0 ? "warn" : "ok" }, tr("hypCount", `未决假设 ${pendingCount}（全部会话）`)),
              );
            }
            if (triage && triage.refutable > 0) {
              badges.push(
                h(
                  Badge,
                  { key: "triage", kind: "warn" },
                  tr("triageHint", `可分诊 ${triage.refutable} 条（同工具之后跑通过，可关）`),
                ),
              );
            }
            if (l2 && l2.length > 0) {
              badges.push(h(Badge, { key: "l2", kind: "warn" }, tr("l2Count", `L2 待补证据 ${l2.length}`)));
            }

            return {
              data, pending, pendingCount, oldestPending, spanText, triage, audit, anchors, fidelity, l2, registration, tools, toolNames,
              suspect, registeredOk, registeredFailed, badges, coverage, dataAt, dataAgeMs, lastSuccessAt,
              archives, archivedRows, cacheHealth,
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
            // 「多久没更新」要说人话：数据时刻和读取时刻不是一回事。
            // 数据时刻用相对量（多久之前）—— 它回答的是「这些数字有多旧」，
            // 而绝对时间回答的是「这份快照是什么时候读的」，两者各管一件事。
            const ageText = (ms) => {
              if (ms == null) return null;
              const s = Math.max(0, Math.floor(ms / 1000));
              if (s < 60) return `${s} 秒前`;
              const m = Math.floor(s / 60);
              if (m < 60) return `${m} 分钟前`;
              const h = Math.floor(m / 60);
              if (h < 24) return `${h} 小时前`;
              return `${Math.floor(h / 24)} 天前`;
            };
            const dataAge = ageText(d?.dataAgeMs ?? null);
            const cache = d?.cacheHealth && typeof d.cacheHealth === "object" ? d.cacheHealth : null;
            const n2 = (v) => (v === null || v === undefined ? "—" : String(v));
            const cacheText = cache
              ? "读缓存 hits=" + n2(cache.readJsonl?.hits) + " misses=" + n2(cache.readJsonl?.misses)
                + " reads=" + n2(cache.readJsonl?.reads) + " evictions=" + n2(cache.readJsonl?.evictions)
                + " oversized=" + n2(cache.readJsonl?.oversized)
                + "；工具账本 writes=" + n2(cache.catalog?.writes) + " pending=" + n2(cache.catalog?.pending)
                + " exitHook=" + (cache.catalog?.exitHookRegistered ? "已注册" : "—")
                + "；归档缓存 files=" + n2(cache.archive?.files) + " hits=" + n2(cache.archive?.hits)
                + " misses=" + n2(cache.archive?.misses)
              : null;
            return h(
              "div",
              { key: "foot", style: CSS.foot },
              h(
                "div",
                { style: CSS.footRow },
                tr("readonly", "只读面板 · 写操作走"),
                h("code", { style: CSS.code }, "autonomy_*"),
                tr("or", "工具或"),
                h("code", { style: CSS.code }, "node bin/autonomy.mjs"),
              ),
              d?.stateRoot
                ? h("div", { style: CSS.footRow }, tr("stateRoot", "状态目录"), h("code", { style: CSS.code }, String(d.stateRoot)))
                : null,
              cacheText
                ? h("div", { style: CSS.footRow }, tr("cacheHealth", "缓存健康度"), " ", cacheText)
                : null,
              // 归档说明（第 36 轮）：上面的数字只算活动窗口，归档里的历史行还在，
              // 但不在那些数字里。给出查询入口 —— 「仍然可查」必须是能点的，不是注释里的说法。
              d?.archivedRows
                ? h(
                    "div",
                    { style: CSS.footRow },
                    `${tr("archived", "归档")} ${d.archivedRows} ${tr("archivedNote", "条在归档里（活动窗口之外，不计入上面的数字）· 查：")}`,
                    h("code", { style: CSS.code }, "node bin/autonomy.mjs archive all"),
                  )
                : null,
              view.kind === "ready" && d?.at
                ? h(
                    "div",
                    { style: CSS.footRow },
                    `${tr("snapshot", "读取于")} ${fmtLocal(d.at) ?? String(d.at)} · ${tr("refresh", "本地时间 · 每 5 秒刷新")}`,
                  )
                : null,
              // 数据时刻：底层记录最后一次变化是什么时候。空库没有数据时刻，
              // 就直说没有 —— 不拿读取时刻顶替（那等于假装数据是新的）。
              d?.dataAt
                ? h(
                    "div",
                    { style: CSS.footRow },
                    `${tr("dataAt", "数据最新于")} ${fmtLocal(d.dataAt) ?? String(d.dataAt)}${dataAge ? ` · ${dataAge}` : ""}`,
                  )
                : view.kind === "ready"
                  ? h("div", { style: CSS.footRow }, tr("dataAtEmpty", "数据最新于 —（还没有任何记录）"))
                  : null,
              // 读失败时：说清「已经多久没拿到新数据」。没有这一行，
              // 用户只看到一句「读取状态失败」，不知道是刚坏还是坏了半小时。
              view.kind === "failed" && view.lastSuccessAt
                ? h(
                    "div",
                    { style: CSS.footRow },
                    `${tr("lastSuccess", "上一次成功读取")} ${fmtLocal(new Date(view.lastSuccessAt).toISOString()) ?? "—"}`,
                  )
                : null,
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
                { key: "metrics", style: CSS.cellRow },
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
                h("div", { key: "hypHead", style: CSS.hint },
                  tr("hypHead", "未决待证伪假设（这些关掉之前，闸门只会拦不可逆操作与重复同一工具）")),
                h(
                  "ul",
                  { key: "hypList", style: CSS.list },
                  d.pending.slice(0, 4).map((row, i) =>
                    h(
                      Item,
                      { key: row?.id ?? `h${i}`, first: i === 0, dot: "warn",
                        pills: h("span", { style: CSS.pill }, String(row?.id ?? "?")) },
                      h("span", { style: { color: T.label3, fontFamily: T.mono, fontSize: 10.5 } }, `[${row?.tool ?? "?"}/${row?.outcome ?? "?"}] `),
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
                h("div", { key: "hypEmpty", style: CSS.hint },
                  tr("hypEmpty", "无未决假设 —— 闸门放行。")),
              );
            }

            if (d.suspect && d.suspect.length > 0) {
              body.push(
                h("div", { key: "suspectHead", style: { ...CSS.hint, marginTop: 10 } },
                  tr("suspectHead", "疑似不可用（≥3 次全失败 —— 可能是环境限制，不是能力不存在）")),
                h(
                  "div",
                  { key: "suspectList", style: { fontSize: 11.5, color: T.label2, lineHeight: 1.6 } },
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
                { style: CSS.cardHead },
                h("span", { style: CSS.cardTitle }, `${DISPLAY_NAME} · 自我治理`),
                h("span", { style: CSS.cardSub }, PACKAGE),
              ),
              h("div", { style: CSS.badges }, d.badges),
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

            // 所有列表都有上限（12 / 15 / 24），上限本身是好的（一页画一万行没人看），
            // 坏的是画了却不告诉人被砍过。这行就是把那句话补上。
            const trunc = (shown, total, unit) =>
              typeof total === "number" && total > shown
                ? `共 ${total} ${unit}，这里只画最近 ${shown} 条（完整清单在 CLI：node bin/autonomy.mjs …）`
                : null;

            // 全新安装：一条锚点、一次闸门判定都没有。
            // 这种时候六张卡全是 0 / —，不说话会被当成「坏了」；
            // 说「正在加载」也不对（已经读完了），所以给一条只出现一次的说明。
            const isEmptyLib = view.kind === "ready" && d.anchors === 0 && Number(data?.gateCount) === 0;

            // 数据旧 ≠ 坏了，但必须说出来（第 25 轮审查）。
            // 以前页脚只有「快照 <刚刚>」，读起来像「这些数字是此刻的」——
            // 其实它们是「最后一次有活动时的」。插件 3 小时没人用，数字就该是 3 小时前的，
            // 这不是故障；但界面不区分「读取时刻」和「数据时刻」，就等于在假装新鲜。
            // 所以这里给一条中性的说明：数字多久没变，以及「不用插件时就是这样」。
            const staleHintMs = 10 * 60 * 1000;
            const staleHint =
              view.kind === "ready" && d.dataAgeMs != null && d.dataAgeMs >= staleHintMs
                ? `${tr("staleHint", "这些数字最后一次变化于")} ${d.spanText(d.dataAgeMs)}${tr("staleHint2", "前 —— 期间没有新的闸门判定或状态变动（不用插件时就是这样，不是坏了）")}`
                : null;

            // 保真度是「有凭据的覆盖 / 不可压条目」。分母为 0 时它是 null 而不是 0：
            // 这时候卡片的注释不能还是「硬覆盖 / 不可压」——那是在解释一个不存在的比值。
            // 「有凭据」要经得起追问（第 32 轮）：账本里写着命中了哪些词的才算；
            // 历史标记、按当前尺子重判的那部分尺子会变、账本也没记凭据，单独说。
            const legacyRejudged = d.coverage && Number(d.coverage.legacyRejudged) > 0
              ? Number(d.coverage.legacyRejudged)
              : 0;
            const fidelityNote =
              d.fidelity == null
                ? tr("fidelityEmpty", "还没有不可压条目，谈不上保真度")
                : legacyRejudged > 0
                  ? `${tr("fidelityNote", "硬覆盖 / 不可压")}（另有 ${d.coverage.claimedButWeak ?? 0} 条标了覆盖但无凭据；${legacyRejudged} 条按当前尺子重判，账本没记凭据）`
                  : d.coverage && Number(d.coverage.claimedButWeak) > 0
                    ? `${tr("fidelityNote", "硬覆盖 / 不可压")}（另有 ${d.coverage.claimedButWeak} 条标了覆盖但无凭据）`
                    : tr("fidelityNote", "硬覆盖 / 不可压");

            const objectives = Array.isArray(data?.objectives) ? data.objectives : null;
            const pinned = data?.pinned ?? null;
            const objectiveCount = objectives ? objectives.length : null;

            const sections = [
              h(
                Section,
                { key: "obj", title: tr("objectives", "目标栈"), count: objectiveCount, open: true, note: trunc(12, objectiveCount, "个目标") },
                objectives && objectives.length > 0
                  ? h(
                      "ul",
                      { style: CSS.list },
                      objectives.slice(-12).reverse().map((o, i) =>
                        h(
                          Item,
                          {
                            key: o?.id ?? `g${i}`,
                            first: i === 0,
                            dot: o?.status === "done" ? "ok" : o?.status === "active" ? "warn" : undefined,
                            pills: h("span", { style: { ...CSS.pill, color: o?.status === "done" ? T.ok : T.label2 } }, String(o?.status ?? "?")),
                            sub: o?.nextStep ? `下一步：${String(o.nextStep)}` : null,
                          },
                          String(o?.title ?? ""),
                        ),
                      ),
                    )
                  : h("div", { style: CSS.hint }, objectives ? "还没有目标。" : "—"),
              ),
              h(
                Section,
                { key: "hyp", title: tr("hypHead", "未决待证伪假设"), count: d.pendingCount, tone: d.pendingCount > 0 ? "warn" : undefined, open: true, note: trunc(15, d.pendingCount, "条未决假设") },
                d.pending && d.pending.length > 0
                  ? h(
                      "ul",
                      { style: CSS.list },
                      d.pending.slice(0, 15).map((row, i) =>
                        h(
                          Item,
                          {
                            key: row?.id ?? `h${i}`,
                            first: i === 0,
                            dot: "warn",
                            pills: [
                              h("span", { key: "id", style: CSS.pill }, String(row?.id ?? "?")),
                              h("span", { key: "tool", style: CSS.pillSoft }, String(row?.tool ?? "?")),
                            ],
                          },
                          String(row?.hypothesis ?? "").slice(0, 200),
                        ),
                      ),
                    )
                  : h("div", { style: CSS.hint }, d.pending ? "无未决假设 —— 闸门放行。" : "—"),
              ),
              h(
                Section,
                { key: "tools", title: tr("tools", "工具可用性（观测得出，不是猜的）"), count: d.toolNames ? d.toolNames.length : null, tone: "mute", open: true, note: trunc(24, d.toolNames ? d.toolNames.length : null, "个工具") },
                d.toolNames && d.toolNames.length > 0
                  ? h(
                      "ul",
                      { style: CSS.list },
                      d.toolNames.slice(0, 24).map((name, i) => {
                        const row = d.tools[name] ?? {};
                        const rate = row.successRate == null ? null : Number(row.successRate);
                        const verdict = String(row.verdict ?? "—");
                        const dot = verdict.startsWith("suspect-unusable") ? "bad" : rate != null && rate < 0.9 ? "warn" : "ok";
                        return h(
                          Item,
                          { key: name, first: i === 0, dot,
                            pills: h("span", { style: CSS.pillFixed }, name) },
                          h("span", { style: { color: T.label3 } },
                            `${num(row.calls)} 次 · ${rate == null ? "—" : `${Math.round(rate * 100)}%`} · ${verdict}`),
                        );
                      }),
                    )
                  : h("div", { style: CSS.hint }, d.toolNames ? "还没有工具调用被观测到。" : "—"),
              ),
              h(
                Section,
                { key: "l2", title: tr("l2", "L2 级操作待补证据"), count: d.l2 ? d.l2.length : null, tone: "mute", open: false },
                d.l2 && d.l2.length > 0
                  ? h(
                      "ul",
                      { style: CSS.list },
                      d.l2.map((row, i) =>
                        h(
                          Item,
                          { key: row?.callId ?? `l${i}`, first: i === 0, dot: "bad",
                            pills: h("span", { style: CSS.pillFixed }, String(row?.tool ?? "?")) },
                          h("span", { style: { color: T.label3 } },
                            `callId ${String(row?.callId ?? "—")} · ${String(row?.outcome ?? "—")}`),
                        ),
                      ),
                    )
                  : h("div", { style: CSS.hint }, d.l2 ? "没有待补证据的 L2 操作。" : "—"),
              ),
              h(
                Section,
                { key: "pinned", title: tr("pinned", "不可压缩约束"), count: pinned && pinned.count != null ? pinned.count : null, tone: "mute", open: false },
                pinned && pinned.text
                  ? h("pre", { style: { ...CSS.pre, padding: "6px 0" } }, String(pinned.text))
                  : h("div", { style: CSS.hint }, pinned ? "没有不可压缩条目。" : "—"),
              ),
            ];

            return h(
              "div",
              { style: CSS.page },
              h(
                "header",
                { style: CSS.head },
                h("div", { style: CSS.logo }, h(AutonomyPanelIcon, { size: 24 })),
                h(
                  "div",
                  { style: CSS.headText },
                  h("h1", { style: CSS.title }, tr("displayName", DISPLAY_NAME)),
                  h("div", { style: CSS.lead }, tr("pageLead", "自我治理控制台 · 只读 · 数据来自插件实时快照")),
                ),
                loading ? null : h("div", { style: CSS.badges }, d.badges),
              ),
              errorBar(view, tr),
              staleHint
                ? h("div", { key: "stale", style: { ...CSS.intro, marginTop: 8 } }, staleHint)
                : null,
              isEmptyLib
                ? h(
                    "div",
                    { style: CSS.intro },
                    tr(
                      "firstRun",
                      "全新安装：还没有锚点，也没有一次闸门判定，所以六张卡都是 0 或 —。这不是坏了 —— 正常用几轮之后数字会自己长出来。这里不会预填示例数据：假数字比空着更难被发现。",
                    ),
                  )
                : null,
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
                h(StatCard, { k: tr("anchors", "锚点"), v: val(d.anchors), u: "条", n: "原子记录" }),
                h(StatCard, {
                  k: tr("fidelity", "结论保真度"),
                  v: val(percent(d.fidelity)),
                  bar: loading ? null : ratio(d.fidelity),
                  n: fidelityNote,
                }),
                h(StatCard, { k: tr("objectives", "目标"), v: val(objectiveCount == null ? "—" : objectiveCount), u: "项", n: "含已关闭" }),
                h(StatCard, {
                  k: tr("hyp", "未决假设"),
                  v: val(d.pendingCount == null ? "—" : d.pendingCount),
                  u: "条",
                  tone: d.pendingCount > 0 ? "warn" : undefined,
                  n: d.pendingCount > 0 ? `最久已挂 ${d.spanText(d.oldestPending)} · 全部会话` : "关闭前不下结论",
                }),
                h(StatCard, { k: tr("tools", "观测工具"), v: val(d.toolNames ? d.toolNames.length : "—"), u: "个", n: "有调用记录" }),
                h(StatCard, { k: tr("gates", "闸门判定"), v: val(num(data?.gateCount)), u: "次", n: "拦截 + 放行" }),
              ),
              ...(loading ? [] : sections),
              sourceFoot(view, data, tr),
            );
          }

          // ---- 侧边栏小图标（18x18 SVG，label 必须是函数） ----

          // 同一枚灯泡图标两处用：侧栏 18px、页头 24px。尺寸走 props，
          // 免得为了一个页头再画一遍路径（两处形状一旦不一致，品牌感就没了）。
          // 侧栏图标：外环 + 中心点（靶心）。刻意做到「三个形状以内」——
          // 18px 是宿主侧栏的真实高度，灯泡那种「玻璃罩 + 灯丝 + 底座」到 18px
          // 只剩一团灰，用户两次说不满意就是这个原因（2026-11-30）。
          // 用 currentColor 描边，浅色/深色主题自动跟随，不需要第二套颜色（A-086）。
          function AutonomyPanelIcon(props) {
            const size = props && typeof props.size === "number" ? props.size : 18;
            return h(
              "svg",
              { width: size, height: size, viewBox: "0 0 24 24", fill: "none", "aria-hidden": "true" },
              h("circle", { cx: "12", cy: "12", r: "8.2", stroke: "currentColor", strokeWidth: "1.7" }),
              h("circle", { cx: "12", cy: "12", r: "3", fill: "currentColor" }),
            );
          }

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
