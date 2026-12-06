# dsh-eight-step-gate

[![CI](https://github.com/qlheric/dsh-eight-step-gate/actions/workflows/ci.yml/badge.svg)](https://github.com/qlheric/dsh-eight-step-gate/actions/workflows/ci.yml)

把「AI 写的代码能不能上线」拆成**八步 + 三层门**的可执行门链。

设计方法论：确定性门定红绿 + 跨家族模型 advisory + 人工签字（每门自带阴性对照自检）。

**已交付六道门**：第①需求覆盖账 · 第②边界条件 · 第③危险模式 · 第⑥假测试断言探针 · 第⑦监控回滚存在性 · 第⑧签字。
**剩下两步（④性能 · ⑤可维护性）明确不解决** —— 见「不解决什么」。

## 为什么要有它

八步里没有任何一步能靠「模型自己再看一遍」解决。
必须**确定性门定红绿 + 跨家族模型只作 advisory + 人签字**。

硬证据（详见方法论包 §④）：

- 模型**能改外部给它的同样错误，却改不了自己输出里的同样错误** —— 平均盲区率 64.5%（Self-Correction Bench）
- LLM-as-a-Judge 有位置偏置 / verbosity 偏置 / **self-enhancement bias**；CoT 反而让 judge 犯和被评对象一样的错（70% → 15%）
- Anthropic 自己的 Claude Code Security Review 被 PR 里的 HTML 注释劫持泄了密钥
- 现有件**没有一件覆盖 8/8**（纸面最高 6.5 步但是空骨架）⇒ **第①⑦⑧步只能自建**

## 目录结构

```
dsh-eight-step-gate/
├── package.json          # 插件元信息（meta.title / meta.description / icon / files / dsh.compatibility）
├── cordis.patch.yml      # bundle patch：把本包插进 profile 层栈（id: eight-step-gate）
├── icon.svg              # 插件图标
├── index.js              # 入口：export apply(ctx)，注册失败逆序回滚
├── lib/
│   ├── contract.js       # ★ 六道门共用的契约：退出码表 / 逐行清单 / 规则账 / 覆盖账 / 未评估项
│   ├── scan.js           # 只读工作区扫描（零依赖，不跟符号链接，路径 POSIX 化，NUL 判二进制）
│   ├── tools.js          # 模型面工具 spec（第③⑥两道）
│   ├── tools-batch2.js   # 模型面工具 spec（第①②⑦⑧四道）
│   ├── registry.js       # 注册/回滚层（可零依赖测）
│   ├── requirement-coverage.js  # 第①步：需求覆盖账（RC-01 ~ RC-07）
│   ├── edge-conditions.js       # 第②步：边界条件（EC-01 ~ EC-07）
│   ├── dangerous-patterns.js    # 第③步：危险模式（DP-01 ~ DP-08，含高熵密钥检测）
│   ├── assertion-probe.js       # 第⑥步：假测试断言探针（AT-01 ~ AT-06 + AT-MAP-01）
│   ├── observability-rollback.js# 第⑦步：监控回滚存在性（OR-01 ~ OR-08）
│   └── signoff.js               # 第⑧步：签字（SG-01 ~ SG-08）
├── cli/                  # 六道门各一个 CLI 入口，都带 --self-test
├── locale/{zh,en}.json   # 插件标题/描述
├── test/                 # node --test 单元测试
├── README.md / README.en.md
├── CHANGELOG.md
├── CONTRIBUTING.md
└── LICENSE (MIT)
```

## 装

**必须用 tarball 装**（本地目录安装会建符号链接 ⇒ peer 包解析不到宿主内置包）：

```powershell
npm pack                       # 在本目录生成 .tgz
dsh plugin --profile <你的 profile> add file:<绝对路径>/qlheric-dsh-eight-step-gate-0.1.0.tgz
```

零运行时依赖、零构建。装完重启 dsh，应看到 `[dsh-eight-step-gate] 已注册 6 个工具：…`。

宿主兼容声明：`>=0.2.2-rc.1 <0.3.0`（实测验证版本 0.2.2-rc.1）。

## 工具面（六道门）

| 工具 | 步 | 参数 |
|---|---|---|
| `gate_requirement_coverage` | ① | `repoRoot` · `map`(json) · `mapPath` · `verifyTestIds` · `strict` |
| `gate_edge_conditions` | ② | `repoRoot` · `strict` · `externalCommands`(json[] 插拔位) |
| `gate_dangerous_patterns` | ③ | `repoRoot` · `strict` |
| `gate_assertion_probe` | ⑥ | `repoRoot` · `changedFiles`(string[]) · `baseline`(json) · `strict` |
| `gate_observability_rollback` | ⑦ | `repoRoot` · `runbookPath` · `rollbackPath` · `alertPath` · `skipHelpRun` · `strict` |
| `gate_signoff` | ⑧ | `repoRoot` · `signoffPath` · `subject` · `subjects` · `maxAgeHours` · `strict` |

### 各门判什么（一句话版）

| 门 | 判什么 | 红绿口径 |
|---|---|---|
| **①需求覆盖账** | 需求条目 → `file:line` 引用 + `testId` 的映射表完整性；**真的去读被引用的文件**核存在与行号范围 | 缺引用/缺 testId/文件读不到/行号越界/需求 id 重复/覆盖率 <100% ⇒ **红** |
| **②边界条件** | 除零守卫、越界索引、缺 timeout·retry、缺幂等键、catch 吞异常、无保护写共享状态 | 确定性的 ⇒ **红**；「够不够」「要不要」⇒ **候选** |
| **③危险模式** | SQL 拼接、硬编码密钥（**按值形态判**：AWS/GitHub/Slack/OpenAI/Anthropic/Stripe/Google/JWT/私钥/连接串）、高熵字面量（DP-08 候选）、日志泄密、`shell:true`、`eval`、关 TLS、宽泛 CI 写权限 | 代码文件 ⇒ **红**；文档文件 ⇒ 降为候选；**高熵字面量只作候选**（哈希/base64/UUID 会命中，需人判） |
| **⑥假测试探针** | 零断言、断言被注释、失败被吞、断言数减少 | 确定性的 ⇒ **红**；弱断言/skip/改动无对应测试 ⇒ **候选** |
| **⑦监控回滚** | runbook / 回滚脚本 / 告警规则的**存在 + 可解析 + 回滚脚本 `--help` 跑得起来** | 缺一 ⇒ **红**（回滚脚本 `--help` 退非 0 ⇒ 红） |
| **⑧签字** | 签字记录存在 / 每条有 timestamp 与签字人 / scope 覆盖被审对象 / 未过期 / **bypass 权限显式披露** | 缺一 ⇒ **红**；**bypass 存在 ⇒ 红且必须报出来** |

## ★ 一条命令跑完（收口汇总）

门造好了没人每次都跑，等于没有门。所以有一个收口命令：

```bash
npm run gate:all -- <项目根>                    # 跑全部六门，任一红即整体红
npm run gate:all -- <项目根> --only dangerous,assertions   # 只跑这道两门
npm run gate:all -- <项目根> --skip requirements,signoff   # 跳过这两门
npm run gate:all -- <项目根> --strict           # 候选级发现也算红
npm run gate:all -- <项目根> --json             # 机器可读
```

**整体优先级**：`ERROR(4) > RED(2) > MANUAL(3) > GREEN(0)`

- `ERROR` 最高，因为"这一门根本没跑起来"比"验出了问题"更该被看见（否则一条 RED 会掩盖另外几门没跑）
- `RED` 高于 `MANUAL`：有**确定**问题就先处理确定问题，同时把转人工的门原样列出来
- 汇总报告里**每道门一行**（状态 + 可审/已审 + error/warn 计数），子门的发现**逐条带进汇总**，子门的"未评估项"也原样留痕 —— 不许只给一个总分

**`--self-test` 的退出码是个反直觉但刻意的约定**：
它验证的是"**坏样本能被判红**"，所以**成功时返回 2**（坏样本确实红了），自检失败才返回 4。
⇒ **CI 门禁请用 `gate:all`，不要用 `selftest:all`**（后者是给人和开发时自证用的）。

> 什么时候该用 `--only`：`requirements` 要有需求映射表、`observability` 要有 runbook/回滚脚本、`signoff` 要有签字记录；
> 仓库还没有这些产物时，那几门会如实判 **MANUAL**（不是绿）。这时用 `--only` 精确圈范围，
> **别为了凑绿把门删掉** —— MANUAL 就是在说"这部分还没验"。
## ★ 自动审查：每轮结束自己跑（GREEN 静默）

门造好了没人每次都跑，等于没有门。所以除了手动收口，还有**自动审查**：

```bash
npm run gate:auto -- <项目根>                    # 默认看"未提交改动"
npm run gate:auto -- <项目根> --scope staged     # 只看暂存
npm run gate:auto -- <项目根> --scope last-commit
npm run gate:auto -- <项目根> --scope branch
npm run gate:auto -- <项目根> --ignore-cooldown  # 强制跑（跳过冷却）
```

**它和 `gate:all` 的分工**：

| | `gate:all` | `gate:auto` |
|---|---|---|
| 范围 | **全仓** | **只看这次改动涉及的文件** |
| 跑几门 | 六门全跑 | **按改动内容挑**：任何改动都过③危险模式；改了源码才加②边界；改了测试才加⑥断言 |
| 何时跑 | 手动 / CI | **每轮结束自动 + 手动** |
| 输出 | 完整报告 | **GREEN 静默**；只报 RED / MANUAL |
| 冷却 | 无 | 默认 **120 秒**（同仓库） |

**为什么自动模式不跑 ①⑦⑧**：它们判的是**仓库级产物在不在**（需求映射表 / runbook / 签字记录）。
没有这些产物的仓库一抓一大把 ⇒ 自动模式下会**永远红** ⇒ 变成永久噪音，人第一件事就是把它关掉。
**这三门留在 `gate:all` 里，由人在该跑的时候跑。**

**三条硬约束**（都是防"噪音把人赶走"）：

1. **GREEN 静默** —— 通过就一句话都不说
2. **改动超过 200 个文件 ⇒ 不自动跑**，明确说"请手动跑 gate:all"（不拖慢每轮对话）
3. **取不到改动清单（非 git / git 出错）⇒ 不跑并说明**，**绝不当成"没有改动"**
4. **删除的文件单独披露** —— 删测试、删鉴权是很危险的信号，不能当没发生
5. **冷却状态写系统临时目录**，被审仓库一个字节都不写（门必须只读）

**在宿主里（DSH 插件）**：监听 `session/event` 的 **`turn/end`**（`reason.kind === 'completed'` 才跑），
异步执行、**不阻塞关轮**；结果是 RED/MANUAL 才推一句给会话，GREEN 什么都不做。
配置在 profile 的 `cordis.patch.yml` 里覆盖（`enabled` / `scope` / `cooldownSeconds` / `maxChangedFiles`）。
## 退出码语义（一个码一个意思）

| 码 | 含义 |
|---|---|
| **0** | 绿 —— 本门管的范围里没有命中任何规则 |
| **2** | 红 —— 有发现（命中 error 级规则，按清单修） |
| **3** | 转人工 —— **不许当成通过**（输入缺失 / 规则表为空 / 锚点不可用 / **可审对象为 0**） |
| **4** | 门自身故障 —— 门自己坏了，不是被审代码的问题 |

## 门能红：阴性对照（**真跑过，不是"设计上能红"**）

每道门自带 `--self-test`：往临时目录注入一份**坏样本**，跑完必须 `exit 2`（逐行 `✗ …` 状态词 + exit 2）。

```bash
node cli/requirement-coverage.mjs --self-test   # ①  exit 2
node cli/edge-conditions.mjs --self-test        # ②  exit 2
node cli/dangerous-patterns.mjs --self-test     # ③  exit 2
node cli/assertion-probe.mjs --self-test        # ⑥  exit 2
node cli/observability-rollback.mjs --self-test # ⑦  exit 2
node cli/signoff.mjs --self-test                # ⑧  exit 2
node cli/dangerous-patterns.mjs --rule-check    # 门自身判据：7/7 规则都可被触发
```

> `--rule-check` 是**门自身判据档**（按库规 `eng.gates`「从未见过它报错 ⇒ 出局」）：
> `--self-test` 只证明"整体能红"，`--rule-check` 才证明「规则表里**每一条规则**都有可触发样本且真的命中」
> —— 防止某条规则被改坏后**静默失效**。

### ★ 排除机制必须可核，且**骗不过真问题**（第③步与第⑥步共用）

**什么时候需要它**：你那仓库的测试里**故意写了坏样本**（比如测"检测器能不能抓到硬编码密钥"的夹具、
测"空 catch 能不能被抓到"的模板串）。不加标记的话，门会把这些**夹具**当成被审代码的真缺陷 ⇒ 假红。

**加标记（一行注释，两个闸）**：

```js
// esg:self-file reason=本文件是检测器的夹具集合：里面的坏样本是故意写的，不是被审代码的真缺陷
```
或只圈一段（保留文件其余部分的真实审查）：
```js
// esg:self-begin reason=夹具：给检测器喂的坏样本，不是被审代码
const sample = `try { doThing() } catch {}`
// esg:self-end
```

- **区间的行号保留**（区间内清空成空行，不错位），所以同一个文件里**真测试照样被审**
- 标记必须**独占一行**（写在代码行尾不算）
- **只在「门自身包」内才被采信**：按运行中的门真实文件的 **realpath + SHA-256** 双重锚定
- 每处排除都进「逐行清单」(mark=skip) + 「覆盖账›跳过明细」，写明**路径 + 行号区间 + 声明理由 + 采信依据**
- ⇒ **在别的项目里写 `esg:self-file` 想骗过门：不采信，照常审查并报出来**

> ⚠️ 这条是**踩过坑才定下的**：早期版本只靠「同名文件 + 公开令牌」判定 ⇒ 攻击者在扫描根造个同名文件就能让真密钥被整份排除、门判 GREEN。现已用 realpath + SHA-256 锚死，对抗场景全部进了 `test/bypass-hardening.test.js`。
> ⚠️ **机制已统一到 `lib/scan.js`（2026-11-20）**：第③步与第⑥步共用同一份采信判据 —— 各门自己实现一份迟早口径分裂（更糟的是某份实现退回"含令牌就信"的老漏洞）。


第③步门允许**规则定义文件**与**本门自己的坏样本夹具**排除在审查之外（否则门扫自己永远红）。
机制是文件内自我声明（`esg:self-file` / `esg:self-begin…end`），但**采信有硬边界**：

- 声明必须**独占一行**（写在代码行尾不算）
- 必须落在**运行中的门自身包**内 —— 按本门真实文件的 **realpath + SHA-256** 双重锚定
- ⇒ **扫描范围内自称含门身份令牌的文件一律不认**；门外声明一律「不予采信」并照常审查
- 每处排除都进「逐行清单」(mark=skip) + 「覆盖账›跳过明细」，写明**路径 + 行号区间 + 声明理由 + 采信依据**

> ⚠️ 这条是**踩过坑才定下的**：早期版本只靠「同名文件 + 公开令牌」判定 ⇒ 攻击者在扫描根造个同名文件就能让真密钥被整份排除、门判 GREEN。现已用 realpath + SHA-256 锚死，对抗场景全部进了 `test/bypass-hardening.test.js`。

## 只读

六道门**只读**被审目标项目：不写任何文件、不格式化、不改配置、不留缓存。
唯一落盘的是 `--self-test` 自己建的临时目录，跑完即删。

> **第⑦步特别说明**：门**绝不执行回滚** —— 只做两件事：① 读脚本内容 ② 用 `--help` spawn 它。
> 且**静态不认 `--help` 就不 spawn**（避免把回滚真跑起来），spawn 带超时 + 强杀。

## 不解决什么（**明确边界，不许夸大**）

### 本插件**不**解决八步里的这两步

| 步 | 为什么不解决 |
|---|---|
| ④ 性能 | 阈值门需对接专用性能预算脚本与压测工具（如 k6），不在本插件范围内。 |
| ⑤ 可维护性 | 复杂度/重复检测 + ArchUnit（且必须 `failOnEmptyShould=true`）。 |

### 各门**也**不解决这些

| 门 | 不覆盖 |
|---|---|
| ① | 需求的**完整性**（有没有需求根本没进映射表）；需求↔实现的语义对齐 |
| ② | **PBT 与变异测试**（插拔位 `externalCommands` 已留，接 fast-check/hypothesis 即可）；**跨文件**的保护；无数据流分析 |
| ③ | **越权 / 租户隔离**（§②标注的"工具最弱区"）；**数据流分析**（词法/正则层，跟不了 Semgrep taint ⇒ 会漏也会误报）；密钥的**历史**泄漏；路径遍历 / 危险反序列化 / SSRF / XSS |
| ⑥ | 断言的**值**对不对（变异测试的地盘）；**覆盖率**（覆盖率不回答"会不会注意到回归"） |
| ⑦ | **回滚后数据能不能恢复**（要真演练）；YAML 只做轻量结构校验，非完整解析；监控面板/指标是否真在采集 |
| ⑧ | **平台级硬门**：CODEOWNERS 覆盖 / branch protection / required status checks 全绿 / 最后一审 ≠ 推送人 / "Do not allow bypassing" —— 仓库设置，脚本判不了 |

### 跨门共同不覆盖

- **依赖 CVE** —— 用 DSH 内置 `dep_vuln_scan`（= osv-scanner），不归本插件。
- **需要语义判断的一切** —— 「这个弱断言该不该改强」「这个 skip 是不是有意」「这个 catch 吞得对不对」「这个需求对不对得上实现」⇒ 人/模型判。

### 哪些是模型 advisory（非确定性门）

**模型判断的部分在报告的「未评估项」里明写「模型 advisory，非确定性门」，不许模型把它当结论。**
每道门的报告固定三段式：

```
【确定性】…            同一份代码每次跑结果一致
【模型 advisory，非确定性门】…   判"对不对"要人/模型看
【明确不覆盖】…        本门不管的
```

## 开发

```bash
npm test        # node --test，零依赖零构建
```

## 许可

MIT
