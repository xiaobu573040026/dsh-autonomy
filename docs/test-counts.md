# 测试规模（由脚本生成，不要手改）

这份表是 `node bin/count-tests.mjs --fix` 生成的。
手改会在下一次生成时被覆盖；数字过期请改脚本的统计口径，或改测试本身。

- 测试文件：**71** 个，用例合计 **593** 条
- 端到端场景脚本：**8** 个，实跑断言合计 **301** 条（场景数由 `node bin/count-tests.mjs --scenarios` 真跑得出）
- `npm run verify` 链：**74** 步
- 插件注册的工具：**11** 个（由 `lib/tools.js` 实读得出）
- 导出：**160** 个（由 `bin/api-report.mjs` 生成）

> 这段数字是脚本生成的，不要手改。改了会在下一次 `count-tests.mjs --fix` 时被覆盖，
> 而 `--check` 会在 verify 链里把不一致变成红灯。

| 测试文件 | 用例数 | 口径 |
| --- | --- | --- |
| `test/action-parity.test.mjs` | 7 | 静态 |
| `test/anchor-time.test.mjs` | 8 | 静态 |
| `test/archive-reachability.test.mjs` | 6 | 静态 |
| `test/bitemporal.test.mjs` | 12 | 静态 |
| `test/catalog-hygiene.test.mjs` | 8 | 静态 |
| `test/catalog-stamp.test.mjs` | 3 | 静态 |
| `test/cli-json.test.mjs` | 8 | 静态 |
| `test/cli.test.mjs` | 18 | 静态 |
| `test/client.test.mjs` | 27 | 静态 |
| `test/concurrency.test.mjs` | 6 | 静态 |
| `test/config.test.mjs` | 6 | 静态 |
| `test/contract.test.mjs` | 7 | 静态 |
| `test/contradictions.test.mjs` | 7 | 静态 |
| `test/coverage.test.mjs` | 6 | 静态 |
| `test/doc-numbers.test.mjs` | 5 | 静态 |
| `test/durability.test.mjs` | 9 | 静态 |
| `test/empty-state.test.mjs` | 4 | 静态 |
| `test/error-freshness.test.mjs` | 6 | 静态 |
| `test/error-text.test.mjs` | 4 | 静态 |
| `test/evidence-strength.test.mjs` | 8 | 静态 |
| `test/fidelity-ruler.test.mjs` | 15 | 静态 |
| `test/freshness.test.mjs` | 9 | 静态 |
| `test/fuzz-state.test.mjs` | 28 | 实跑 |
| `test/gate-observational.test.mjs` | 9 | 静态 |
| `test/guard-vacuity.test.mjs` | 2 | 静态 |
| `test/install.test.mjs` | 10 | 静态 |
| `test/jsonl-incremental.test.mjs` | 4 | 静态 |
| `test/jsonl-race.test.mjs` | 3 | 静态 |
| `test/jsonl-tail.test.mjs` | 5 | 静态 |
| `test/judge-matrix.test.mjs` | 19 | 静态 |
| `test/kpi-reconcile.test.mjs` | 5 | 静态 |
| `test/layout-sweep.test.mjs` | 4 | 静态 |
| `test/ledger-compat.test.mjs` | 5 | 静态 |
| `test/legacy-migration.test.mjs` | 5 | 静态 |
| `test/lock-safety.test.mjs` | 5 | 静态 |
| `test/mdimport.test.mjs` | 10 | 静态 |
| `test/merge-history.test.mjs` | 5 | 静态 |
| `test/merge-semantics.test.mjs` | 3 | 静态 |
| `test/pack.test.mjs` | 10 | 静态 |
| `test/panel-behavior.test.mjs` | 43 | 实跑 |
| `test/panel-theme.test.mjs` | 4 | 静态 |
| `test/pinned.test.mjs` | 6 | 静态 |
| `test/read-amplification.test.mjs` | 7 | 静态 |
| `test/read-staleness.test.mjs` | 8 | 静态 |
| `test/recall-quality.test.mjs` | 8 | 静态 |
| `test/recalllog.test.mjs` | 7 | 静态 |
| `test/redact.test.mjs` | 9 | 静态 |
| `test/release-atomicity.test.mjs` | 2 | 静态 |
| `test/release-script.test.mjs` | 12 | 静态 |
| `test/report.test.mjs` | 6 | 静态 |
| `test/runtime-readonly.test.mjs` | 3 | 静态 |
| `test/schema-params.test.mjs` | 4 | 静态 |
| `test/selfaudit.test.mjs` | 22 | 静态 |
| `test/smoke-installed.mjs` | 25 | 实跑 |
| `test/snapshot-read.test.mjs` | 6 | 静态 |
| `test/state-cache.test.mjs` | 2 | 静态 |
| `test/state-files.test.mjs` | 9 | 静态 |
| `test/state-schema.test.mjs` | 7 | 静态 |
| `test/store.test.mjs` | 6 | 静态 |
| `test/ticker-lifecycle.test.mjs` | 1 | 静态 |
| `test/time.test.mjs` | 6 | 静态 |
| `test/tmp-isolation.test.mjs` | 2 | 静态 |
| `test/token-store.test.mjs` | 5 | 静态 |
| `test/tool-duration.test.mjs` | 8 | 静态 |
| `test/tools-robust.test.mjs` | 8 | 静态 |
| `test/triage.test.mjs` | 17 | 静态 |
| `test/uptime.test.mjs` | 7 | 静态 |
| `test/vacuity-anchored.test.mjs` | 4 | 静态 |
| `test/vacuity-coverage.test.mjs` | 4 | 静态 |
| `test/verify-coverage.test.mjs` | 6 | 静态 |
| `test/write-concurrency.test.mjs` | 8 | 静态 |
| **合计（不含场景脚本）** | **593** | |

| 场景脚本 | 实跑断言数 |
| --- | --- |
| `test/scenarios/s1-false-fact.mjs` | 38 |
| `test/scenarios/s2-one-failure.mjs` | 35 |
| `test/scenarios/s3-compression.mjs` | 43 |
| `test/scenarios/s4-goal-and-panel.mjs` | 51 |
| `test/scenarios/s5-negative-claim.mjs` | 19 |
| `test/scenarios/s6-l2-evidence.mjs` | 21 |
| `test/scenarios/s7-gate-livelock.mjs` | 62 |
| `test/scenarios/s8-bounded-growth.mjs` | 32 |
| **场景合计** | **301** |
