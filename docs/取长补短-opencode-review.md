# 取长补短：opencode-review 调研（2026-11-20）

> **调研对象**：`sun-praise/opencode-review`（OpenCode CLI 的自动代码审查插件，HEAD `e8ecabe`），对照 `ig-imanish/opencode-review`（命令式 shell 方案，HEAD `82963e6`）
> **方法**：`git clone --depth 1` 后**读源码**（不是只读 README）
> **读过的文件**：`src/index.ts`（116 行）、`src/agent.ts`（345 行，部分）、`src/config.ts`（71 行）、`src/dimensions/index.ts`（165 行，部分）、`src/tools/review-changes.ts`（68 行）、`CHANGELOG.md`
> **没读的**：`agent.ts` 全文、`dimensions` 全文、测试用例细节、CI workflow ⇒ 结论强度以"读到的这几处"为限

## 一、它是什么

OpenCode CLI 的**插件**（TypeScript，挂 OpenCode 的 `config` / `tool` / `event` 钩子），把"AI 审代码"做成一件**会自动发生**的事：

- **`session.idle` 时自动触发审查**，带 `cooldown_seconds` 防重复
- 审查 agent **只读**（`write:false / edit:false / bash:false`），bash 只允许 `git diff|log|show`
- **审查 / 修复分离**：`review` agent 只读，`review:fixer` 子 agent 才可写
- 三维范围：`staged` / `last-commit` / `branch`（vs 默认分支）
- 5 个**维度子 agent 并行**（code-quality / security / performance / testing / documentation），`task:false` 防递归
- 输出三级：`critical / suggestion / highlight`
- **明写 Non-Goals**：不做 agent 间辩论、不做共识评分

## 二、它比我们强在哪（**这是我们最该补的三条**）

| # | 它的做法 | 出处 | 我们的现状 |
|---|---|---|---|
| **1** | **`session.idle` 自动触发 + 冷却** | `src/index.ts` 的 `event` 钩子（约 L100-118） | **门要人/模型手动跑** —— 我上一轮自己就说过"门造好了没人跑等于没有门"，`gate:all` 只解决了"能一条命令跑"，**没解决"什么时候跑"** |
| **2** | **审查 agent 的最小工具面**：`write:false, edit:false, bash:false`；bash 白名单 `git diff* / git log* / git show*` | `src/index.ts` L24-42 | 我们的**门**是只读的，但**调用门的模型 agent** 仍是全能的（能写能跑）⇒ §④ F1 那条"审查 agent 零工具零密钥"我们只写在文档里，**没落到配置里** |
| **3** | **diff 范围三选一 + 截断显式警告**（`max_lines` 默认 500，超了打 `⚠️ Diff truncated`） | `src/tools/review-changes.ts` L10-56 | 我们是**全仓扫**；只有断言探针支持 `--changed` 做映射。**没有"只审这次改动"的能力** ⇒ 大仓慢、噪音多、也难做 CI 门 |

**次一级值得抄的**：

- **`temperature: 0.1` + `steps: 30`** 固定（`src/index.ts` L26-31）—— 审查要稳定，不要发挥
- **三级 severity 含 `highlight`**（正向发现）—— 报告不只报坏消息，更容易被接受
- **维度子 agent `task:false`** —— 防审查 agent 递归再派 agent（爆炸风险）
- **配置里 `dimensions` 可开关 + `parallel` 开关可回退单 agent**（`CHANGELOG 0.2.0`）—— 渐进式上线

## 三、我们比它强在哪（**别妄自菲薄，这四条它没有**）

| 我们的 | 它的 |
|---|---|
| **确定性判据 + 退出码语义**（0/2/3/4 一个码一个意思） | 只有模型输出，**没有退出码** ⇒ 接 CI 只能靠人读 |
| **阴性对照 `--self-test` + 规则自检 `--rule-check`**（8/8 规则可触发） | 无"门能不能红"的证明 |
| **覆盖账 / 逐行清单 / 未评估项**三段式 | 只有一份 AI 报告文本 |
| **自我声明的防绕过锚定**（realpath + SHA-256） | 无此机制（因为无排除机制） |
| **收口命令 `gate:all`**（六门一次跑完，优先级 ERROR>RED>MANUAL>GREEN） | 无（每次触发只跑一个 review agent） |

⇒ **结论**：**它是"模型审查层"，我们是"确定性门层"**。它缺的是"可核"，我们缺的是"会自动发生 + 只审改动"。

## 四、给我们的进步项（按性价比排序）

### P0 · 自动触发（把"门存在"变成"门被执行"）

- **做法**：DSH 插件挂 **`turn/end`**（durable 事件），带**冷却**（同 session N 秒内不重复），只跑**与改动相关的门**（见 P1），结果以**一条 Chat 卡片 / 状态通知**回呈。
- **依据**：`src/index.ts` 的 `session.idle` 钩子 + `cooldown_seconds`。
- **判据**：连续两次不产生重复报告；关掉开关后真的不跑；**报告里必须带本次跑的门与退出码**。
- **代价**：要处理"turn 结束时还没写盘"的时序，以及噪音控制（不能让每次对话都弹审查）。

### P1 · diff 范围（只审改动面）

- **做法**：给 `gate:all` 与危险模式/断言探针加 `--staged` / `--last-commit` / `--since <ref>`，把扫描文件集收敛到 diff 涉及的文件；**截断必须显式警告**。
- **依据**：`src/tools/review-changes.ts` 的三范围 + `max_lines` 截断提示。
- **判据**：`--staged` 在干净工作区上必须判 **MANUAL(3)**（可审 0 个），**不许绿**（我们 F2 的教训）。
- **代价**：要处理 rename / delete / 二进制；**删除文件也要能审**（删了测试文件是危险信号）。

### P2 · 审查 agent 的最小工具面（把纪律落到配置）

- **做法**：为"调用门的 agent"做一个只读 preset：`write:false / edit:false`，shell 白名单只放 `git diff/log/show` 与 `node cli/gate-all.mjs`。
- **依据**：`src/index.ts` L24-42 的 tools 白名单写法。
- **判据**：该 preset 下尝试写文件必须**被拒**（阳性拒止测试）。
- **代价**：DSH 侧要写 agent preset（不是插件），且要确认 preset 的工具面能收得这么紧。

### P3 · 报告加 `highlight`（正向发现）

- **做法**：门在报告里额外列 1-3 条**做得好的地方**（例如"测试有真断言 12 条""危险模式 0 命中"），放在结论前。
- **依据**：它的三级 severity 含 `highlight`。
- **判据**：`highlight` **不得影响红绿**（只能装饰）。
- **代价**：低。但要注意别变成"报喜不报忧"。

### P4 · 维度并行（仅在将来做 L2 模型审查层时）

- 我们目前**没有 L2**（模型审查层）。若将来做，照它的"5 维度子 agent 并行 + `task:false` + 去重合并"骨架。
- **但**：它的 Non-Goals 明确不做辩论/共识评分 —— 我们也不该做（成本高、结论不可核）。

## 五、不建议照搬的

| 它的做法 | 为什么不抄 |
|---|---|
| **`review:fixer` 自动改代码** | 我们的门**只报不修**是刻意的：自动修复会引入"AI 改 AI 的代码"这一层新的不可核。若要做，必须是**独立子 agent + 可回滚 + 人签**（与 §⑧ 责任一致） |
| **shell 脚本式方案**（`ig-imanish/opencode-review` 用 `.opencode/commands/*.md` + install.sh） | 无判据、无退出码、无自检；只适合"给个人提个醒" |
| 它的 **5 维度 prompt 全文** | 维度划分本身可借鉴，但 prompt 内容是我们的业务（我们已有 8 类危险模式规则 + 4 类边界条件），照抄会丢判据 |

## 六、未验项（诚实交代）

- **未在 OpenCode 里实跑过它**（本机没有 OpenCode CLI）⇒ 它的"自动触发"实际体验（噪音、时序）**未亲验**。
- 只读了 `sun-praise` 的 4 个源文件，**`agent.ts` 全文与 5 个维度 prompt 全文未逐字读完**。
- 未评估其 **CI 方案**（`.github/workflows/opencode-review.yml` 只看到文件名）。
- 未核其**依赖与供应链**（本次是"取长补短"式阅读，不是装前审查；若真装须走 `vet-thirdparty` 四步口径）。
- 另一候选 `ig-imanish/opencode-review` 只看了文件树与 README 前 30 行，**未读实现**。

## 七、出处

- `https://github.com/sun-praise/opencode-review`（HEAD `e8ecabe`）
- `https://github.com/ig-imanish/opencode-review`（HEAD `82963e6`）
- 二手描述（仅用于定位，**结论以源码为准**）：
  - [opencode-review README 片段（vendored）](https://github.com/paddione/bachelorprojekt/blob/1768d36f2a9ef19e7ec1a8800638cd3153e525b7/.opencode/plugins/opencode-review-src/README.md)
  - [多 agent 并行审查的 design.md](https://github.com/paddione/bachelorprojekt/blob/1768d36f2a9ef19e7ec1a8800638cd3153e525b7/.opencode/plugins/opencode-review-src/openspec/changes/multi-agent-parallel-review/design.md)
