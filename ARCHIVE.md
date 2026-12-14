# 归档说明 · dsh-autonomy

**归档时间：2026-12-14（Asia/Shanghai）**  
**最后版本：v0.3.79**  
**状态：只读归档（Archived）· 不再维护**

## 归档意味着什么

- 仓库变为只读：不能 push、不能开新 issue、不能提 PR、不能发 release。
- 不再有功能更新、bug 修复、宿主版本适配。
- 代码保持公开可读，按 MIT 协议可 fork、可自用、可改名再发布（保留版权声明）。
- GitHub 会在仓库页顶部自动标注归档时间与「已归档，只读」；本文件是同一件事的详细版。

## 为什么归档

1. **维护重心转移**：本账户在 DSH 插件上的投入集中到了 [dsh-memory-nexus](https://github.com/xiaobu573040026/dsh-memory-nexus)（记忆 / 上下文）与 [dsh-omnihands](https://github.com/xiaobu573040026/dsh-omnihands)（工具层）。
2. **形态成本高于收益**：11 个工具 + 两个 waterfall + 常驻系统提示段，对单机使用来说维护成本高于它带来的约束力。原先由它在运行时强制的部分，已由规则文档（验证分级、锚点制度、反自我确认三件套）+ 记忆插件的锚点网络共同承担。

## 值得搬的设计（与宿主无关）

| 设计 | 为什么值得搬 |
|---|---|
| 验证分级闸门 | 按「不可逆 / 结论要用于决策 / 与已有信念冲突 / 异常地好」分级，避免把 L0 级忙碌当成 L2 级验证 |
| `confidence=verified` 必须带 evidence | 没证据的锚点直接拒绝写入 —— 把「冒充」挡在写入前，而不是靠事后复盘 |
| `calls≥3 && ok==0` 才判 `suspect-unusable` | 一次失败只说明这一次失败；判死必须多样本，且文案要写「可能只是环境限制」 |
| 可疑干净单独识别 | `all-zero` / `truncated` / `suspicious-clean` 三种形态分开判，避免「干净得可疑」被当成功 |
| 先 `await next()` 再加工 | waterfall 里 `next()` 只调一次，内部异常原样返回上游决定，绝不返回 `undefined` —— 不破坏宿主链路 |

## 许可证

MIT。见 [LICENSE](LICENSE)。
