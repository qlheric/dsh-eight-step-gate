# dsh-eight-step-gate · 第二批（README）

> 本文件是**第二批**的交付说明（§①②⑦⑧四道门）。
> 第一批（第③步危险模式门 + 第⑥步假测试断言探针）的说明见 [`README.md`](README.md)。
> 全文方法论出处：`G:\Obsidian\超级大脑\30-工程\AI代码八步质量门.md`（老大 2026-11-10 拍板开工）。

**本批交付四道门**：

| 步 | 门 | 文件 | CLI |
|---|---|---|---|
| ① | 需求覆盖账门 | `lib/requirement-coverage.js` | `cli/requirement-coverage.mjs` |
| ② | 边界条件门 | `lib/edge-conditions.js` | `cli/edge-conditions.mjs` |
| ⑦ | 监控回滚存在性门 | `lib/observability-rollback.js` | `cli/observability-rollback.mjs` |
| ⑧ | 签字门 | `lib/signoff.js` | `cli/signoff.mjs` |

**硬约束全部遵守**：零运行时依赖（只用 Node 内置）、**全程只读**（绝不修改被审目标项目）、
每道门自带 `--self-test`（注入坏样本 ⇒ `exit 2`）、退出码语义唯一。

---

## 一、四道门的工具名与参数

工具 spec 在**独立文件** `lib/tools-batch2.js`（第一批还在并行改 `lib/tools.js`，
分开写 ⇒ 零写冲突）。

**合并方式（Lead 侧一行）**：

```js
// lib/tools.js
import { TOOLS_BATCH2 } from './tools-batch2.js'
export const TOOLS = [assertionProbeTool, dangerousPatternsTool, ...TOOLS_BATCH2]
```

### `gate_requirement_coverage` —— 第①步需求覆盖账门

| 参数 | 类型 | 说明 |
|---|---|---|
| `repoRoot` | string | 被审项目根目录（省略则用 `DSH_WORKSPACE` / 当前目录） |
| `map` | json | 需求映射表对象：`{ requirements: [{ id, text, refs: [{ file, line }], testIds: [string] }] }` |
| `mapPath` | string | 需求映射表文件路径（相对 `repoRoot`）；与 `map` 二选一 |
| `verifyTestIds` | boolean（默认 true） | true = 核 testId 在测试文件里能不能找到（找不到**只作候选**） |
| `strict` | boolean（默认 false） | true = 候选级发现也判红 |

### `gate_edge_conditions` —— 第②步边界条件门

| 参数 | 类型 | 说明 |
|---|---|---|
| `repoRoot` | string | 被审项目根目录 |
| `strict` | boolean（默认 false） | true = 候选级发现（索引访问/幂等键/边界用例）也判红 |
| `externalCommands` | json[] | **外部命令插拔位**（PBT / 变异测试接入口）：`[{ label, command, args, cwd }]` |

### `gate_observability_rollback` —— 第⑦步监控回滚存在性门

| 参数 | 类型 | 说明 |
|---|---|---|
| `repoRoot` | string | 被审项目根目录 |
| `runbookPath` | string | 显式指定 runbook（相对 `repoRoot`）；省略则自动发现 |
| `rollbackPath` | string | 显式指定回滚脚本（相对 `repoRoot`）；省略则自动发现 |
| `alertPath` | string | 显式指定告警规则文件（相对 `repoRoot`）；省略则自动发现 |
| `skipHelpRun` | boolean（默认 false） | true = 只静态检查，不 spawn 回滚脚本（OR-07 未评估） |
| `strict` | boolean（默认 false） | true = 候选级发现也判红 |

### `gate_signoff` —— 第⑧步签字门

| 参数 | 类型 | 说明 |
|---|---|---|
| `repoRoot` | string | 被审项目根目录 |
| `signoffPath` | string | 显式指定签字记录（相对 `repoRoot`）；省略则自动发现 |
| `subject` | string | 被审对象标识（组件名 / 模块 / 制品 / sha）；给了才核 scope 一致性（SG-04） |
| `subjects` | string[] | 被审对象标识候选（多个任一命中即视为 scope 覆盖） |
| `maxAgeHours` | number | 签字有效期（小时）；给了才查 SG-05（签字过期） |
| `strict` | boolean（默认 false） | true = 候选级发现也判红 |

---

## 二、规则账（四道门各管哪几条）

### ① 需求覆盖账门（RC-01 ~ RC-07）

| 规则 | 判据 | 档位 |
|---|---|---|
| RC-01 | 需求**没有**任何 `file:line` 引用 | **error ⇒ 红** |
| RC-02 | 需求**没有**任何 testId | **error ⇒ 红** |
| RC-03 | 引用指向的**文件读不到**（真的去读） | **error ⇒ 红** |
| RC-04 | 引用的**行号越界**（文件行数 < 引用行号） | **error ⇒ 红** |
| RC-05 | 需求 id 缺失 / 重复 | **error ⇒ 红** |
| RC-06 | 需求覆盖率 < 100% | **error ⇒ 红** |
| RC-07 | testId 在测试文件里**找不到** | warn（候选） |

**覆盖账口径**：「需求 N / 已核 M / 跳过 K」+ 逐条跳过理由（哪条需求没通过全部校验）。
覆盖率 <100% ⇒ 红。

### ② 边界条件门（EC-01 ~ EC-07）

| 规则 | 判据 | 档位 |
|---|---|---|
| EC-01 | 除法/取模的分母不是字面量常量，且**同一文件内**找不到零值守卫 | **error ⇒ 红** |
| EC-02 | 集合被动态下标访问，且同一文件内找不到边界检查 | warn（候选） |
| EC-03 | 有外部调用（fetch/axios/requests/…），且**整个文件里**没有任何 timeout/retry/backoff/deadline 线索 | **error ⇒ 红** |
| EC-04 | 有写操作，且**整个文件里**没有任何幂等键线索（idempotency / request id / nonce / dedup） | warn（候选） |
| EC-05 | catch 块里既没记录也没重抛 —— 异常凭空消失 | **error ⇒ 红** |
| EC-06 | 模块级可变变量被写，且同一文件内没有任何并发保护原语（锁/原子/队列/事务） | **error ⇒ 红** |
| EC-07 | 测试文件里看不到任何边界输入线索 | warn（候选） |

### ⑦ 监控回滚存在性门（OR-01 ~ OR-08）

| 规则 | 判据 | 档位 |
|---|---|---|
| OR-01 | runbook 不存在 | **error ⇒ 红** |
| OR-02 | 回滚脚本不存在 | **error ⇒ 红** |
| OR-03 | 告警规则文件不存在 | **error ⇒ 红** |
| OR-04 | runbook 不可解析（空文件 / 没有可执行步骤条目） | **error ⇒ 红** |
| OR-05 | 告警规则文件不可解析（JSON 真解析；YAML 只做轻量结构校验） | **error ⇒ 红** |
| OR-06 | 回滚脚本**不声明支持 `--help`** ⇒ **拒绝 spawn** | **error ⇒ 红** |
| OR-07 | 回滚脚本 `--help` 跑不起来（退出码非 0 / 超时） | **error ⇒ 红** |
| OR-08 | 回滚脚本是**空壳**（只有 shebang + 注释） | **error ⇒ 红** |

**★ 绝不执行回滚**：只做两件事 —— ① 读脚本内容；② 用 `--help` 参数 spawn 它。
且**静态不认 `--help` 就不 spawn**（OR-06），避免把回滚跑起来。spawn 带超时 + 强杀。

### ⑧ 签字门（SG-01 ~ SG-08）

| 规则 | 判据 | 档位 |
|---|---|---|
| SG-01 | 签字记录不存在 | **error ⇒ 红** |
| SG-02 | 签字记录不可解析 | **error ⇒ 红** |
| SG-03 | 某条签字缺 timestamp（或格式非法） | **error ⇒ 红** |
| SG-04 | 某条签字的 scope 与被审对象不一致 | **error ⇒ 红** |
| SG-05 | 某条签字已过期 | **error ⇒ 红** |
| SG-06 | **bypass 权限存在** —— 显式披露，不隐藏 | **error ⇒ 红** |
| SG-07 | 没有任何有效签字 | **error ⇒ 红** |
| SG-08 | 缺签字人 | **error ⇒ 红** |

**★ SG-06 的口径**：bypass **不是"发现"，是"披露"**。
有 bypass ⇒ 报出来（error 级，进红绿）；**没有 bypass 也必须写一行"未发现"** ——
隐藏它比误报它危险得多。

---

## 三、★ 确定性 / 模型 advisory / 明确不覆盖（三段，逐条写清）

每道门的报告「未评估项」段都按这三段写，**不许含糊**：

| 门 | 确定性（事实，同一份代码每次跑结果一致） | 模型 advisory（模型/人判断） | 明确不覆盖 |
|---|---|---|---|
| **① 需求覆盖账门** | 映射表完整性：每条需求有没有 `file:line` 引用、有没有 testId、被引用文件**真的存在吗**、行号**在范围内吗**、id 有没有重复、覆盖率是不是 100% | 需求条目 ↔ 实现**是不是真的对得上**（接口/方法/参数/返回值与业务语义逐条对齐）；testId 对应的测试**有没有真的测到它**；引用那一行**是不是这条需求的实现** | 需求的**完整性**（有没有需求根本没进映射表）—— 只覆盖表里已有的条目 |
| **② 边界条件门** | EC-01 / EC-03 / EC-05 / EC-06 判的是**事实形状**（文件里出现这个写法，且同一文件内找不到对应保护） | EC-02 / EC-04 / EC-07 是**候选级**（默认只警告，`--strict` 才升级为红）；「这个 timeout 在真实网络下够不够」 | **PBT 与变异测试未做**（插拔位已留）；**跨文件的保护**没判（只看同一文件内）；**无数据流分析**（变量间接导致的形态会漏） |
| **⑦ 监控回滚存在性门** | 三类产物**在不在**、能不能解析、回滚脚本**是不是空壳**、**是不是声明支持 `--help`**、`--help` **真的跑起来了吗**（退出码） | 告警**阈值合不合理**；回滚脚本**是不是真的能回滚**（本门只验了 `--help` 跑得起来，**没真的回滚过**） | **回滚后数据能不能恢复**（要真跑一次演练）；YAML 只做**轻量结构校验**，**不是完整 YAML 解析**；监控面板/指标是否真在采集 |
| **⑧ 签字门** | 签字记录**在不在**、能不能解析、每条**有没有 timestamp**、**有没有签字人**、scope **覆不覆盖被审对象**、**过没过期**、**bypass 在不在** | 人**是否真的承担 / 是否知情 / 是否被绕过**；签字人的**身份真实性与权限**（要查平台 API） | **平台级硬门**：CODEOWNERS 覆盖 / branch protection / required status checks 全绿 / require code owner review / 最后一审 ≠ 推送人 / "Do not allow bypassing" —— 那是仓库设置，脚本判不了 |

---

## 四、门能红：阴性对照（**真跑过，不是"设计上能红"**）

四道门各自 `--self-test`：往临时目录注入一份**坏样本**，跑完必须 `exit 2`。
范式照抄 `perf-budget.mjs --self-test`（逐行 `✗ fail` 状态词 + exit 2）。

```bash
node cli/requirement-coverage.mjs --self-test    # exit 2
node cli/edge-conditions.mjs --self-test          # exit 2
node cli/observability-rollback.mjs --self-test   # exit 2
node cli/signoff.mjs --self-test                  # exit 2
```

`node --test` 里也有端到端用例（`test/batch2-self-test.test.js`）真的把 CLI 拉起来验 exit 2。

---

## 五、命令行

```bash
# ① 需求覆盖账门
node cli/requirement-coverage.mjs <root> --map requirements.json [--no-verify-test-ids] [--json]

# ② 边界条件门
node cli/edge-conditions.mjs <root> [--strict] [--external cmds.json] [--json]

# ⑦ 监控回滚存在性门
node cli/observability-rollback.mjs <root> [--runbook p] [--rollback p] [--alert p] [--no-help-run] [--strict] [--json]

# ⑧ 签字门
node cli/signoff.mjs <root> [--signoff p] [--subject name] [--max-age-hours N] [--strict] [--json]
```

退出码语义与第一批完全一致（`lib/contract.js`）：

| 码 | 意思 |
|---|---|
| **0** | GREEN —— 通过 |
| **2** | RED —— 有发现 |
| **3** | MANUAL —— 转人工（门判不了；**这不是"通过"**） |
| **4** | ERROR —— 门自身故障（按红处理） |

### 建议补进 `package.json` 的 scripts（**由 Lead 合并**，本批没动共享的 package.json）

```json
"gate:requirements": "node cli/requirement-coverage.mjs",
"gate:edges": "node cli/edge-conditions.mjs",
"gate:rollback": "node cli/observability-rollback.mjs",
"gate:signoff": "node cli/signoff.mjs",
"selftest:requirements": "node cli/requirement-coverage.mjs --self-test",
"selftest:edges": "node cli/edge-conditions.mjs --self-test",
"selftest:rollback": "node cli/observability-rollback.mjs --self-test",
"selftest:signoff": "node cli/signoff.mjs --self-test"
```

---

## 六、只读

四道门**只读**被审目标项目：不写任何文件、不格式化、不改配置、不留缓存。
唯一落盘的是 `--self-test` 自己建的临时目录，跑完即删。

⑦ 的门会 **spawn 回滚脚本**，但**只传 `--help`**，且静态不认 `--help` 就不 spawn ——
**绝不执行回滚**。`test/batch2.test.js` 里有一条跨门测试，逐字节比对被审目录前后内容。

---

## 七、只读之外的两条额外纪律

1. **fail-closed 但不误伤**：映射表缺失/不可解析 ⇒ **exit 3 转人工**，不是 exit 0 通过。
   映射表里 0 条需求 ⇒ 同样转人工（无对象可判）。
2. **零规则评估必须被识别**：规则表为空 ⇒ 转人工，不判绿（§④F4）。

---

## 八、本批**不**解决什么（**明确边界，不许夸大**）

- **① 的语义对齐** —— 需求方向对不对、接口参数与业务是否逐条对齐，**必须模型/人判**。
  本门只保证"每条需求都挂着**可核的落点**"。
- **② 的 PBT / 变异测试** —— 明确不覆盖。插拔位 `externalCommands` 已留好，
  将来有 fast-check / hypothesis / 任何变异测试器，填进去就能接上
  （外部命令退出码非 0 ⇒ 红；启动失败 ⇒ 转人工，不判通过）。
- **⑦ 的回滚演练与数据恢复** —— 明确不覆盖。本门**绝不执行回滚**。
- **⑧ 的平台级硬门** —— 明确不覆盖。那是仓库设置（branch protection / CODEOWNERS / ruleset），
  脚本判不了，得靠平台 API 或仓库设置核对。
- **跨门的共同边界** —— 四道门都是**词法/结构层**扫描，**没有数据流分析**；会漏也会误报。
  覆盖面之外的语义判断，一律靠模型 + 人工。

---

## 九、许可

MIT
