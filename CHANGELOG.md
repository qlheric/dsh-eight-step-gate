## 0.5.3 — 2026-12-15

**工具描述与真实规则对齐：`gate_edge_conditions` 从「六类」→「九类」。**

`lib/tools.js` / `lib/edge-conditions.js` 里早已是 9 条规则（EC-08 `Optional.get()` 未判空、
EC-09 `parseInt/parseLong/BigDecimal` 未包 try、EC-10 流/连接未关闭），
但**工具描述仍写"六类"且只列到 EC-07** —— 三处口径不一致（这是加规则时漏改的第 4 处）。

修法：
- `lib/tools-batch2.js` 的 `gate_edge_conditions` description：六类 → **九类**，补 EC-08/09/10 三条说明
- `README.md` / `README.en.md` 的目录注释：`EC-01 ~ EC-07` → `EC-01 ~ EC-10`

**防再犯**：改规则/规则数时检查 4 处 —— 规则表 / 严重度 / 处置口径 / **工具描述**（本轮就是补第 4 处）。

全套 **250 pass / 0 fail**。
## 0.5.2 — 2026-12-15

**修排除规则误伤：`build` / `dist` / `coverage` 子串匹配把真源码跳过**（维护者提交的修正）。

旧实现用 `text.includes(frag)` 做**子串**匹配，于是 `src/builder.js`（含 `build`）、
`src/redistribute.js`（含 `dist`）、`src/coverage.js`（含 `coverage`）都被当成"构建产物/覆盖报告"跳过。
**这类文件不会被审**，而且完全静默。

修法：新增 `matchesExcludedPathPart(posixRel, excludeParts)`，**按路径段精确匹配**：
- 单段规则（如 `build`）：仅当某个路径段**完全等于**它时命中
- 多段规则（如 `gen/out`）：按 `/` 段边界连续匹配，不误伤 `gen/output`

调用点三处：`isAuditablePath`（auto-review）、`scanWorkspace`、`scanSpecificFiles`。
`ALWAYS_SKIP_PATH_PARTS` 现有 5 项均为单段（`node_modules` / `dist` / `build` / `coverage` / `__snapshots__`）。

新增 1 条回归测试（6 个"合法源码名"必须可审 + 4 个真产物目录必须跳过 + 多段规则边界）；全套 **250 pass / 0 fail**。
## 0.5.1 — 2026-12-08

**修自检回归：`gate-auto --self-test` 第①项永远"未跑"（exit 4）。**

0.4.0 把自动审查改成「只审 git 已跟踪/已暂存」之后，自检里造的 `src/leak.js` 是**未跟踪**文件
⇒ 被跳过 ⇒ `ran: false` ⇒ ① 项（期望 RED）失败 ⇒ 整份自检 exit 4。

修法：自检造完夹具后 `git add`，等价于"用户把新文件暂存了"这个真实场景。

**为什么 249 个测试全绿却没发现**：`npm test` **不跑**三套 `--self-test`。
它们只在 `dsh-gate selftest` 里跑。⇒ **发布前必须单独跑一次自检**（已写进 CONTRIBUTING 口径）。
## 0.5.0 — 2026-11-26

**新增合并前审查 `gate:merge`（pre-merge gate）：分支 vs 主线的基线对比。**

### 为什么必须做基线对比

实测 一个真实微服务项目（分支领先主线 42 提交）：

| | edges | dangerous |
|---|---|---|
| 主线基线 | 4 error | 3 error |
| day02 分支 | 1 error | 1 error |

不做对比直接报"你分支有 1 个 error"，会让人以为是自己引入的 —— **那种报告会让人去修不属于他的代码**。

### 怎么做的（零写入被审项目）

1. `git diff <base>...HEAD` 取改动清单（`--scope branch`，0.4.4 刚修好）
2. **`git archive` 把主线导出到系统临时目录**（只读；`tar` 不可用则退回逐文件 `git show`）
3. 两侧各跑一遍门（只跑改动文件）⇒ 基线问题集 / 当前问题集
4. 按 **规则号 + 文件** 比计数（**不按行号** —— 行号一挪会全判成新增）
5. 结论：新增 error = 0 ⇒ 可合并；否则不可合并 + 修复方案

### 关键发现：**"代码被删"不算"修好"**

首版把 `DispatchJob.java`（主线完整实现 371 行 → day02 削成 `//TODO 待实现` 29 行）判成**"修好 3 个 EC-01"**。
**这是假的**：问题消失是因为代码被删了，不是修好了。而这项目的形态正是"摘模块准备自己重写" ⇒ 会一直给假的"正向信号"。

修法：新增 `detectTruncation(baselineText, currentText)` —— 有效行掉到基线一半以下 ⇒ 归入
**「问题消失但不算修好」**，与"真修好"分开报，并写明"等实现写回来，问题会重新出现"。

实测（修后）：
```
**真修好**（代码还在，问题没了）：2 条   ← TokenGatewayFilter / CustomerTokenGatewayFilterFactory 的 DP-03
⚠ **问题消失但不算修好**：3 条          ← DispatchJob.java 371 → 29 行（减少 92%）
```

### 自检（4 项阴性对照）

① 分支新增违规 ⇒ 不可合并 ② 只碰主线已有问题的行 ⇒ 可合并（不冤枉旧债）
③ 分支修好主线问题 ⇒ 可合并且报"修好 N" ④ 非 git 目录 ⇒ 判不了（MANUAL，不许当成可合并）

### 入口

`npm run gate:merge -- <项目根>` / `--base origin/master` / `--json` / `--selftest`

全套 **249 pass / 0 fail**。
## 0.4.4 — 2026-11-26

**修阻断性 bug：`--scope branch`（合并前审查的基础）在实际仓库上完全不可用。**

**现象**：在 一个微服务项目 / 一个 Python AI 服务项目 上跑 `--scope branch` 全部失败：
```
git diff master...HEAD --name-status -z 退出码 128:
fatal: ambiguous argument 'master...HEAD': unknown revision
```

**根因**：`defaultBranch()` 把 `origin/HEAD` 解析出的 **`origin/master` 削成了 `master`**
（`.replace(/^origin\//, '')`），而**克隆出来的仓库通常没有本地 `master`**（只有 `origin/master`）⇒ ref 不存在。

**修法**：保留 `origin/` 前缀；并按候选顺序（`origin/HEAD` → `origin/main` → `origin/master` →
`origin/dev` → `main` → `master` → `dev`）**逐个 `rev-parse --verify` 验证存在**再返回；
全都找不到退回 `HEAD`（diff 为空而不是报错）。

**实测（修前/修后）**：
| 仓库 | 修前 | 修后 |
|---|---|---|
| 微服务项目（分支领先主线 42 提交） | 失败 / 0 文件 | **改动 63 / 删除 41** |
| 一个 Python AI 服务项目（`day02-work`） | 失败 / 0 文件 | **改动 19 / 删除 70** |

全套 **241 pass / 0 fail**。
## 0.4.3 — 2026-11-26

**T-3 第二轮：修"兜底函数认不全"的三个假红（一个 902 个 Java 文件的微服务项目 上实测）。**

修前 `edges` 在 一个微服务项目 报 **4 条 error**，逐条核上下文后发现 **3 条是假红**：

| # | 位置 | 真相 |
|---|---|---|
| 1 | `TradeJob.java:62` `orderNo % shardTotal` | **假红** —— L51 已 `NumberUtil.max(XxlJobHelper.getShardTotal(), 1)` 兜底，永远 ≥1 |
| 2 | `TradeJob.java:110` `refundNo % shardTotal` | **假红** —— 同上 |
| 3 | `WorkSchedulingUtils.java:68` `/(24 * 3600)` | 已在 0.4.2 修（常量表达式） |
| 4 | `UserServiceImpl.java:102` `pageCounts * 1.0 / pageSize` | **真问题** —— `pageSize` 是方法入参且无校验 |

**修法（三处）**：
1. **`Math.max/Math.min` 回归修复** —— 上一轮改成"要求第二参是正数常量"，把 `Math.max(1, n)` 这种正常写法漏掉了。恢复为"Math.max 无条件算兜底"。
2. **认 hutool 等工具类兜底** —— `NumberUtil.max(x, 1)` / `Objects.requireNonNullElse(n, 1)` 也算兜底。
3. **新增 `hasClampAssignment(code, name)`** —— 变量在**赋值处**被 max/min/requireNonNullElse 兜底 ⇒ 放过。
   本门是词法层、不做数据流分析，所以只做这一件窄事：**同文件内存在 `name = <兜底调用>`**。
   不追踪重赋值、不追踪跨函数 —— 宁可漏，也不猜。

**结果**：一个微服务项目 `edges` error **4 → 1**，唯一剩下的是真问题。

**这条教训写死**：🔴 **假红最危险的形式是"让人去改一段本来就对的代码"**。
`shardTotal` 那条如果直接写进修复方案，就是在害人。**所以每条 error 必须回读上下文再给建议。**

全套 **241 pass / 0 fail**。
## 0.4.2 — 2026-11-26

**T-3（Java 适配）第一轮：语言分叉 + 3 条 Java 规则 + 两个大假红修复。**

### 新增

1. **`consequenceFor(op, filePath)` —— 除零后果按语言分叉**。
   同一段 `a / b` 后果完全不同：JS→`Infinity`；**Java int→`ArithmeticException`**；
   Python int→`ZeroDivisionError`；Go→`panic`；C/C++→UB；C#→`DivideByZeroException`。
   写死 JS 文案去解释 Java 的 `int/0` **比不报更坏**（看起来专业但结论错）。
2. **EC-08 Java `Optional.get()` 未判空**（候选）、**EC-09 `parseInt/parseLong/BigDecimal` 未包 try**（候选）、
   **EC-10 流/连接未关闭（try-with-resources 缺失）**（error）。
   每条都带 `EDGE_REMEDIATION`（可直接照抄的修复写法）。

### 修的两个大假红（在 一个 902 个 Java 文件 / 51,091 行的微服务项目上实测出来）

| 规则 | 修前 | 修后 | 根因 |
|---|---|---|---|
| **EC-08** | 38 条 | **0 条** | 首版"任何无参 `.get()` 都报"，但真实 Java 里最常见的是 `ThreadLocal.get()`、hutool `JSON.get()` —— **接近 100% 假红**。收窄到"文件里能看出该变量是 Optional（`Optional<T> x` 声明 或 `Optional.of/empty/ofNullable` 赋值）"才报。 |
| **DP-03** | 9 条 | **1 条**（真） | 8 条已用 `maskToken()` 脱敏却被判红。新增规则级 `notIf` 放过条件：行内出现 `mask/desensit*/redact*/sanitiz*/hide/star/***` ⇒ 不报。剩下的 1 条是真问题（`JwtUtils.java:79` 直接打原始 token）。 |
| **EC-01** | 4 error | **3 error** | `(int)(a-b) / (24 * 3600)` 的常量表达式分母被误判。新增"纯常量算术表达式（不含任何标识符）⇒ 安全"。 |

### 实测结论（一个微服务项目）

- EC-01 剩 **3 条 error，抽样全为真**：`shardTotal`（分片总数）、`pageSize`（分页大小）—— Java 里为 0 会抛 `ArithmeticException`
- EC-09 **60 条候选**（warn）—— 噪音偏大但都是真形态（`Integer.parseInt(...)` 无 try）
- EC-08 归零
- 首跑耗时 **1,797 ms / 902 文件**，零写入（git 状态与 902 文件 mtime 全部未变）

全套 **241 pass / 0 fail**。

**T-3 未完成部分**：`@Transactional` 缺 rollbackFor、`==` 比较字符串、`ConcurrentHashMap` 复合操作非原子 —— 下一轮。
## 0.4.1 — 2026-11-26

**生产库首跑抓到的 EC-01 误报：Python 的 `/` 不一定是除法。**

**实测场景**：`一个 Python AI 服务项目`（智链云途 AI 服务，34 个 py / 2097 行）首跑
`gate:all` 报 `EC-01@config/ConfigManager.py:42` 判红，源码是
```python
file_path=get_project_root() / file_path,     # ← pathlib 路径拼接，不是除法
```
**根因**：原放过规则靠「文件里有 `import pathlib`」判定，但真实项目里 `Path` 常经
**自定义函数/间接导入**获得（这里是 `from util import get_project_root`），
文件里根本看不到 `import pathlib` ⇒ 规则没生效。

**修法（纪律层面，不是打补丁）**：Python 里 `/` 有**三种**语义（除法 / pathlib 拼接 / 运算符重载），
静态无法确定 ⇒ **只对"分母是字面量 0"判红**（路径拼接不会写 `/ 0`）；
裸变量分母在 Python 里降为**候选 warn**，并在 message 里写明原因。
JS 侧行为不变（JS 的 `/` 没有 pathlib 歧义）。

代价已披露：Python 的裸变量除零风险变成候选（不改变红绿），需人/模型判。

**顺带的实测结论**：首跑 228ms 扫完 34 个 Python 文件 + 42 个可审文件；
除这条误报外只报出 **1 条真问题**（见台账：`application.yml:72` 明文 Mongo 凭据）。

全套 **241 pass / 0 fail**。
## 0.4.0 — 2026-11-26

**自动审查改为「只审 git 已跟踪 / 已暂存的文件」—— 从根上断掉"按文件名枚举追不完"。**

**为什么要换判据**：同类噪音已经发生 **3 次** ——
0.3.8 前是 `backup-*.js` / `zstd-dump.js`，0.3.9 前是 `_tmp_cdp_smoke.mjs`，每次都是"给新文件名补一条排除"。
这是在**用枚举对抗熵**：下次换成 `probe_xxx.mjs` 还会红。
而这些都是**根目录散落的未跟踪临时脚本**（`git status` 里是 `??`），本来就**不会入库**。

**新判据**：`collectChangedFiles` 把 `??`（纯未跟踪）单独归类为 `untracked`；
`runAutoReview` 默认**只审 `files`（已跟踪修改 + 已暂存新文件）**，跳过 `untracked`。

- 已跟踪修改（` M`）⇒ 审
- 已暂存新文件（`A `）⇒ 审
- 纯未跟踪（`??`）⇒ **不审**，并在跳过原因里披露"N 个未跟踪文件不审（未入库）"
- 开关：`excludeUntracked: false` 回到旧行为（含把 `untracked` 加回候选集 —— 首版漏了这步，测试抓到）

**边界（写死）**：此判据**只在自动模式生效**；`dsh-gate all`（全仓六门）**不套用** ⇒
临时脚本改名成真代码也逃不过手动全量。

**副作用（已披露）**：新写但还没 `git add` 的文件不会被自动审 —— 要入库时自然变成 tracked/staged。

新增 2 条测试（未跟踪不审 / 已暂存要审 / 开关可回旧行为）；全套 **241 pass / 0 fail**。
## 0.3.9 — 2026-11-26

**补排除规则漏洞：根目录 `_` 开头的散落临时脚本。**（这是同一类噪音的第 3 次）

**实测**：`本机一个仓库` 在 11-25 又连红 3 次，每次 2 条，全在 `_tmp_cdp_smoke.mjs`
（EC-03 缺 timeout / EC-05 裸 catch）。查根目录 `git status` ⇒ **11 个未跟踪文件全是临时脚本**：
`_tmp_cdp_smoke.mjs`、`_audit2_…_20h.py` ×5、`tmp_v6_template.html`、`backup-…jsonl-index.js`、`zstd-dump.js` 等。

**为什么 0.3.8 没挡住**：那条规则只覆盖了**顶层 `_`/`.` 开头的目录**（`_tmp/`），
但 `_tmp_cdp_smoke.mjs` 是**根目录下的文件**（`parts.length === 1`）⇒ 未命中。

**修法**：`isBackupOrTempName` 增加 `^_(?!_)` —— `_` 开头的**文件**视为临时，
但 **dunder 保护**（`__init__.py` / `__main__.py` 不排除，它们是 Python 包必需文件，排除会漏真逻辑）。

**边界写死**：此排除**只在自动模式生效**；`dsh-gate all`（全仓六门）**不套用** ⇒ 临时文件改名成真代码也逃不过手动全量。

新增 1 条回归测试（含 dunder 保护与 `src/_helper.js` 边界）；全套 **239 pass / 0 fail**。
## 0.3.8 — 2026-11-22

**排除备份/临时脚本**（`backup-*` / `*-dump.*` / `*.bak` / `*.orig` / `*.tmp` / `*~`），修"长期红 = 噪音"。

**实测根因**：`本机一个仓库` 里两个 **09-05 留下的未跟踪临时脚本**
（`backup-dsh-session-persistence-jsonl-index.js`、`zstd-dump.js`）让自动审查**连红 5 次**
（11-22 14:17 / 16:18 / 18:16 / 20:16 / 22:18，全 RED）。问题是真的（确有裸 catch / 共享状态），
但那是**一次性工具**、不值得修 ⇒ 长期红会让人学会忽略这条门（比没有门更糟）。

**判据刻意保守**（新增 `isBackupOrTempName()`，只按**文件名形态**）：
- 排除：`backup-` / `bak-` / `tmp-` / `temp-` / `old-` 开头；`.bak/.orig/.old/.tmp/.temp/.swp` 结尾；`~` 结尾；`[-_.]dump(.)`
- **不排除**：`db-backup-logic.js`（含 backup 但不在开头 ⇒ 业务代码）、`dump.js`（单纯叫 dump 不算转储工具）、**任何目录名**（`backup/x.js` 仍要审）
- 开关：`excludeTempFiles: false` 可关

新增 2 条回归测试（含保守边界：业务代码不许被连坐、目录名不算）；全套 **238 pass / 0 fail**。
## 0.3.7 — 2026-11-20

**发布缺陷修复：已装副本的契约门自检 ENOENT。**（源码仓绿、装完坏 —— 最该防的那类）

自检夹具原先放 `test/fixtures/host-contract-samples.json`，但 `package.json` 的 `files` 只含
`lib/**` / `cli/**`，**不含 `test/`** ⇒ tarball 里没有夹具 ⇒ 已装副本 `--self-test` 抛
`ENOENT ... test\fixtures\host-contract-samples.json` 并 **退出 1**（应为 2）。

修法：夹具移到 `lib/fixtures/host-contract-samples.json`（`lib/**` 会被发布），路径与注释同步。

**为什么会漏**：我只在**源码仓**里跑自检，没在**已装副本**里跑。这条已写进防再犯：
**凡发布物，自检必须在「安装副本」上再跑一次**（`dsh-gate selftest` 现在跑的就是已装副本）。

验收：已装副本三套自检 **2 / 2 / 2**；全套测试 **236 pass / 0 fail**。
## 0.3.6 — 2026-11-20

**跳过也留痕**（`--status` 可查）+ 全局入口 `dsh-gate`。

### 修的观测盲区

跳过分支原先直接 `return`、**一个字节都不落** ⇒ "它活着但一直跳过"和"它根本没跑"在外部长得一模一样。
实测暴露：重启后主仓 0 次真跑，状态目录 79 分钟毫无动静，无法判断活性。

修法：新增 `recordAttempt()`，**每次尝试都记账**：
- `lastAttemptAt` 每次尝试都更新（含跳过）
- `lastRunAt` **只在真跑时**更新 ⇒ 冷却不会被跳过重置
- `lastOutcome` ∈ GREEN / RED / MANUAL / ERROR / SKIP；`skipReason` 仅 SKIP 时有值
- `recent` 保留最近 5 次尝试（看"是不是一直跳"）
- 新增 `readAutoStatus(root)` + CLI `--status`

`--status` 实测输出：
```
最近一次尝试：2026/11/20 06:43:24  结果：SKIP
最近一次真跑：2026/11/20 05:11:13  状态：RED
跳过原因：可审的改动文件 722 个 > 上限 200 —— 自动审查跳过，请手动跑 npm run gate:all
```

### 全局入口

`npm run gate:all` 只在插件源码目录有效（维护者平时在 `本机主仓`，那里没有这个 script）。
已在 `~\.dsh\bin\dsh-gate.cmd`（该目录在 PATH）放全局入口：

```
dsh-gate              审当前目录改动（GREEN 静默）
dsh-gate status       它最近真的在跑吗（含跳过原因）
dsh-gate all          全仓六门
dsh-gate contract     宿主演进契约门
dsh-gate selftest     三套自检
```

⚠️ **`.cmd` 必须纯 ASCII**：中文注释会被 cmd 的 OEM 码页读成乱码并当命令执行（本轮踩过一次）。

新增 4 条留痕测试（真跑记账 / 跳过记账且不重置冷却 / recent 连续尝试 / 冷却跳过也记）；全套 **236 pass / 0 fail**。
## 0.3.5 — 2026-11-20

**第二层坑 + 防再犯门。** 0.3.4 修了"inject 传块数组"，但 `source.kind` 仍写着裸 `'plugin'` —— 那是**退役形制**。

### 第二层坑（宿主 asar 原文取证）

```
lib/types/message-sources.js:
  if (kind === 'plugin') return rewritePluginSource(source, seq, role)
rewritePluginSource 注释："source record whose `kind` is `'plugin'`" → producerKind()，并丢弃 plugin 字段
另一条准入路径注释："refuses retired plugin wrappers"
```

⇒ `{ kind: 'plugin', plugin: X }` 只在**读旧会话的迁移路径**上被接住；
**新写入必须直写 `plugin:<名字>` 且不再带 `plugin` 字段**（佐证：`dsh-better-sidebar` 用 `plugin:dsh-better-sidebar`）。

修法：`source: { kind: 'plugin:dsh-eight-step-gate' }`；新增 `buildUserMessage()` **写前形状自检**
（role / content 非空数组且每块 `{type:'text',text}` / source.kind 非空且非裸 plugin / 无 plugin 字段 / id 非空），
不合格**宁可不推**、退化成日志。

### 防再犯：新增契约门 `check:host-contract`

- HC-01 `agent/child/session.inject([…])` 首参是数组 ⇒ **红**（正是本次事故形态）
- HC-02 消息 `source` 里的裸 `'plugin'` ⇒ **红**；单独一行 `kind:'plugin'` ⇒ 候选（无法确认是否 source）
- HC-03 `source` 仍带 `plugin` 字段 ⇒ 红
- HC-04 `agent.inject({…})` 同行缺 role/id ⇒ 红
- HC-05 有写会话调用但无形状自检 ⇒ 候选
- **两条 fail-closed 守卫**：可审 0 ⇒ **MANUAL(3)**（不许绿，F2 的同一个教训）；读取/解析失败单列披露
- 共用 `esg:self-file` / `esg:self-begin…end` 排除机制（否则门自己的夹具会被自己判红）
- 自检样本放 JSON 夹具（不放源码，避免自扫假红）

### 实测（2026-11-20）

- 自扫本仓：**可审 36 / GREEN**
- 扫全部已装插件（4664 个文件）：**error 2**
  - `dsh-plugin-marketplace/index.js:121` `source: { kind:"plugin", ... }` —— 但那是**发给 LLM 的请求消息**（`ctx.llm.stream`），不写 `inserted` ⇒ 过时形制、非致命
  - `@qlheric/dsh-eight-step-gate/lib/host-wiring.js:65` —— 本仓已修，待重装
- 空目录 ⇒ **MANUAL(3)**（不假绿）

测试断言从「我传出去的块数组」改成「宿主期望的消息契约」（`role/content/source.kind/id` + 不是数组）。
新增 9 条契约门测试 + 接线断言加固；全套 **232 pass / 0 fail**。
## 0.3.4 — 2026-11-20

**修一个"会把宿主的会话写成永久打不开"的致命缺陷（当天两次真实事故）。**

- **`notifyAgent` 传给 `agent.inject` 的是内容块数组，不是消息对象。**
  宿主契约是 `agent.inject(message: UserMessage)`，内部 `inject → send → inbox.splice(…, [message])`
  会把入参原样落成 `agent/inbox/spliced.inserted`。传 `[{type:'text',text}]` 就写出
  `inserted: [[{…}]]`；会话格式校验要求每个成员都是**消息对象** ⇒ 下次打开该会话直接
  `SessionFormatError: agent/inbox/spliced requires message objects`，**整个会话再也打不开**。
  实证：`session-22c1ab40`（seq 59506）与 `session-9d1bebae`（seq 1152）两个会话因此损坏，
  都发生在一次 RED 自动审查之后。修法：构造 `{ id, role:'user', content:[{type:'text',text}], source:{ kind:'plugin', plugin:'dsh-eight-step-gate' } }`。
- **原测试把错误契约写死了**：`assert.equal(injected[0].type, 'text')` —— 断言的是"传了个块数组"。
  已改成断言**消息对象**（非数组 / 有 id / role=user / content 块 / source.kind=plugin）。
  **教训：接线测试要断言"宿主真正期望的形状"，不是断言"我传出去的东西"。**
  全套 **223 pass / 0 fail**。

## 0.3.3 — 2026-11-20

**修三个"会让自动审查偷偷失效"的缺陷（都是 2026-11-20 在主工作区实测发现的）。**

1. **过滤顺序错了 ⇒ 大工作区永远跳过**：原实现**先判改动总数上限、后过滤**。
   主仓 `git status -uall` 有 8321 条（`.orca-update` 一个目录就 6346 条、`_tmp`/`_research` 等临时目录占大头）
   ⇒ 永远超 200 ⇒ **自动审查在主战场上等于不存在**。
   修法：新增 `isAuditablePath()`（通用排除片段 + **顶层 `_`/`.` 目录** + 非文本扩展名），**先过滤、再判可审上限**。
   实测：8321 → **可审 714**。
2. **更隐蔽的一版：collect 用上限先截断 ⇒ 静默只审前 200 个**。
   `collectChangedFiles` 不再用 `maxChangedFiles`（改用硬上限 20000），否则"先过滤后判上限"退化成"先截断后过滤"——
   **少审还报绿**。恢复 `truncated` 守卫：连硬上限都截断 ⇒ 跳过并说明。
3. **返回字段用未过滤清单 ⇒ 报告里"可审"显示成总数**（数字骗人，正是我们最骂的"账不对"）。成功路径改为返回过滤后清单，并**同时保留 `totalFiles`** 供披露。

排除规则可配置：`excludePathParts: []`（追加片段）、`excludeTopDirs: false`（关掉"顶层点/下划线目录"规则）。
新增 4 条回归测试（脏目录不许把可审文件挤出上限 / 真超限必须明确跳过 / 返回过滤后清单 + 保留总数）；全套 **223 pass / 0 fail**。
## 0.3.2 — 2026-11-20

- **自动审查报告标题改为如实**：原先照抄 `gate:all` 的"收口汇总（一条命令跑完六门）"，但自动模式只跑**改动面 + 相关门** ⇒ 改成「自动审查 · 只审改动面（N 个改动文件，范围 X）」，并把 `command` 一起改写。
- 验收（实跑）：真密钥改动 ⇒ **exit 2** + 一句话摘要；干净改动 ⇒ **exit 0 且零输出**（真静默）；冷却中 ⇒ exit 3 + 明说"冷却中"。
- 全套 **219 pass / 0 fail**。
## 0.3.1 — 2026-11-20

- **接线抽成 `lib/host-wiring.js`**（`DEFAULT_AUTO_CONFIG` / `notifyAgent` / `registerAutoReview`），`index.js` 只做装配。
  理由：`index.js` 要 `import { defineTool } from '@deepseek-ai/dsh-tools'`（宿主包），纯 Node 环境解析不了 ⇒
  **接线逻辑放在那里就测不了**。抽出来后用假 ctx 完整验证"什么时候跑、跑完推什么"。
- 新增 **10 条接线测试**：只认 `turn/end` + `completed`（出错/中断不审）、没 cwd 不跑、
  **GREEN 静默 / RED 才推**、跑挂只记日志不抛、同会话并发保护、`notifyAgent` 退化路径、
  默认配置断言（开着 / 120s / 200 文件上限）。
- 全套 **219 pass / 0 fail**。
## 0.3.0 — 2026-11-20

**新增自动审查（`gate:auto` + 宿主钩子）：只审改动面，GREEN 静默，只报 RED/MANUAL。**

存在的理由：门造好了没人每次都跑，等于没有门。`gate:all` 只解决了"能一条命令跑"，没解决"什么时候跑"。
设计对照：opencode-review 的 `session.idle` + 冷却（`src/index.ts`）；取范围照它的三档（`src/tools/review-changes.ts`）。

- **diff 范围**（`lib/diff-scope.js`，零依赖）：`uncommitted` / `staged` / `last-commit` / `branch` 四档；不经 shell（参数数组）；**删除的文件单独记出**（删测试/删鉴权是危险信号，不能当没发生）；非 git 或 git 出错 ⇒ **返回"取不到"而非"没改动"**。
- **只审改动面**：`scanWorkspace` 新增 `onlyPaths`（转 `scanSpecificFiles`），三门透传 ⇒ 大仓也只扫改动的那几个文件。
- **按改动内容筛门**（`selectAutoGates`）：任何改动都过③；改了源码才加②；改了测试才加⑥ —— 避免"改个 README 也弹断言探针 MANUAL"的永久噪音。
- **GREEN 静默 + 冷却**（默认 120s）+ **改动 > 200 文件就不自动跑**（防拖慢每轮对话）。冷却状态写系统临时目录，**被审仓库一个字节都不写**。
- **宿主接线**：监听 `session/event` 的 **`turn/end`**（只跑 `reason.kind === 'completed'`），`setImmediate` 异步执行不阻塞关轮；RED/MANUAL 才推一句话进会话，GREEN 静默。配置可在 profile `cordis.patch.yml` 覆盖（`enabled` / `scope` / `cooldownSeconds` / `maxChangedFiles`）。
- ⚠️ 宿主**没有** `turn/end` 这个**监听事件**（Event 目录里最接近的 `agent/turn-stopping` 是 serial、会阻塞关轮）—— `turn/end` 是 **Session 事件**，必须经 `session/event` 观察。这条记在 `index.js` 注释里，防以后有人"顺手换成 turn-stopping"。
- 新增 11 条测试（解析、筛门、冷却、静默、删除披露、非 git 不算没改动）；全套 **209 pass / 0 fail**。
## 0.2.2 — 2026-11-20

- **F8 · 断言探针把测试夹具当真代码（误报）**：本仓 `test/assertion-probe.test.js` 里给检测器喂的坏样本（跨行空 catch 的模板串、注释掉的 `// assert…`）被判 AT-04 / AT-03。修法：把**自我声明机制从危险模式门抽到 `lib/scan.js`**（`GATE_PACKAGE_ROOT` / `evaluateSelfDeclaration` / 新增 `applySelfDeclarations`），断言探针接入同一套 **`esg:self-file` / `esg:self-begin…end` + realpath/SHA-256 锚定**；区间排除**清空行内内容但保留行号**，同一文件里的真测试照样被审。修后本仓 AT 误报 **4 → 0（GREEN）**。
- **F9 · `except … pass` 模式没锚定行首（误报）**：**测试名字里含这句话**也会被当成真吞异常（`test('except AssertionError: pass 算吞掉的失败', …)`）。修法：四处 Python `except` 模式加 `^\s*` + `m`（Python 的 `except` 永远是行首语句）；JS 侧 `catch` 不锚（`} catch {` 可以出现在行中）。
- **六道门的「夹具排除」判据现在只有一份**（`scan.js`），dangerous-patterns 改为 re-export 保持向后兼容。
- 新增 7 条回归测试（门外声明必须拒绝采信、门内区间必须可核、AT/F9 真阳性不许被连坐改坏）；全套 **198 pass / 0 fail**。
- **F5 的处置**：别人仓库里"测试夹具有假密钥"现在有官方出口 —— 加一行 `esg:self-file reason=…` 即可（不必删测试、不必降级整类文件），见 README「排除机制」章节。
## 0.2.1 — 2026-11-20

- **F7 · shebang 被当成除法（误报）**：`#!/usr/bin/env node` 里的 `/usr/bin/env` 被 EC-01 解析成分母 `env` —— 实测给本仓自己的 **7 个 CLI 各报一条误报**（`gate:all` 一跑就暴露）。修法：新增 `blankShebang()`，shebang 行整行清空（**保留行号，不错位**），不参与任何边界判定。修后本仓 EC-01 误报 **18 → 11 条**，且"裸变量当分母"的真阳性仍能抓到。
- 这个缺陷是**收口命令自己抓出来的** —— 印证了"分散跑一定会漏"。
## 0.2.0 — 2026-11-20

**新增收口汇总门 `gate:all` —— 一条命令跑完六门，任一红即整体红。**

- 存在的理由：门造好了没人每次都跑，等于没有门。六门分开跑，人一定会漏跑。
- **优先级 `ERROR(4) > RED(2) > MANUAL(3) > GREEN(0)`**：ERROR 最高，因为"这一门根本没跑起来"比"验出问题"更该被看见（否则一条 RED 会掩盖另外几门没跑）；RED 高于 MANUAL，有确定问题就先处理确定问题，同时把转人工的门原样列出。
- 报告**每道门一行**（状态 + 可审/已审 + error/warn），子门的发现**逐条带进汇总**，子门的未评估项原样留痕 —— 不许只给总分。
- `--only` / `--skip` 圈范围；`--self-test` 做三项阴性对照（坏样本必须红 / 干净必须绿 / RED 必须压过 MANUAL）。
- **`--self-test` 成功时返回 2**（这是"坏样本确实被判红"的证明）⇒ CI 门禁请用 `gate:all`，别用 `selftest:all`。
- 新增 11 条测试（含优先级纯函数、垃圾输入必须降级成 MANUAL 不许崩、六门必须六行不漏行）；全套 **189 pass / 0 fail**。
## 0.1.3 — 2026-11-20

审查后修三个缺陷（都是「该红的没红 / 该绿的没绿」，与判据本身有关）：

- **F1 · DP-02 漏「值形态」密钥（安全门对现役密钥是瞎的）**：原值形态模式要求「引号紧跟密钥」且字符类不含 `-` ⇒ 现役的 `sk-proj-*`（OpenAI）、`sk-ant-*`（Anthropic）、`"Bearer <key>"` 全部漏报；密钥落在数组 / config 对象 / 函数 `return` 里也漏。现在改为**按密钥自身形态判**（不要求变量名、不要求引号相邻），补 `sk-proj/svcacct/admin/or/ant`、`github_pat_`、Stripe、Google `AIza`、JWT。**新增 DP-08「高熵字面量」**：未知厂商的 token 靠香农熵 + 大小写数字混合判 ⇒ **只作候选(warn)，不判红**（哈希/base64/UUID 会命中，必须人判）。
- **F2 · 假绿：可审对象为 0 却判 GREEN**：扫描根不存在 / 是文件 / 空目录时，`可审 0 / 已审 0` 却 `exit 0 GREEN` —— CI 里路径写错就静默放行，违反契约自己写的「3 = 目标不可读 ⇒ 不是通过」。修法落在契约层 `finalize()`：**可审 0 个 ⇒ MANUAL(3)**，六道门自动生效；且**只在「本来会绿」时降级，绝不覆盖 RED/MANUAL/ERROR**。
- **F6 · DP-01 把非 SQL 当成 SQL（误报）**：`.update(\`${x}\`)`、`"update-install-" + ts`、`"please select-" + x` 都被判红（实测 4/6 误报）。修法：SQL 关键字必须构成**真正的语句片段**（带 `FROM` / `SET` / `INTO`）才继续判拼接。

回归测试：新增 `test/audit-2026-11-20.test.js`（14 条负向对照：该红的红、该绿必须绿），全套 **178 pass / 0 fail**。
真实仓库压测：`dsh-toolbox` 0 fail、`dsh-upkeep` 3 fail → **0 fail**、本插件 0 fail。

**已知未修**：宿主工具面（`lib/tools*.js`）没有 try/catch 收口 —— 门内部抛异常时返回宿主工具错误而非 exit 4 结构化报告；影响低（宿主会把抛错显式回给模型，不是静默），为避免 6 处改写风险暂不改，记为已知限制。
## 0.1.2 — 2026-11-13

- **EC-01 降噪**：`# 注释`语言的剥法支持 PowerShell `<# #>` 块注释与 `@"..."@`/`@'...'@` here-string；Python path-join 白名单扩展到 `tmp_path`/`folder`/`base`/`OUTBOX` 等；`cmd /c`、`2>&1` 不再被当除法。全仓 tracked 门债从 46 条错误降到 0。
- 回归测试覆盖 PS 块注释/here-string、`tmp_path / name`、`cmd /c`。

## 0.1.1 — 2026-11-12

- **EC-01**：新增 `stripHashCommentsAndStringsDetailed`，按扩展名剥离 Python/PowerShell/shell/Ruby 的 `#` 注释与字符串（含 Python 三引号），修复「路径里的 `/` 被当除法」误报（实测 `scripts/dev_gate.py`、`scripts/rollback.ps1`）。
- **AT-01**：强断言清单补 Python 家族 —— `assert cond`、`assert(...)`、`pytest.raises(...)`、`self.assertXxx(...)`，修复「Python 测试文件有断言却判零断言」误报（实测 50 条 AT-01 全为 Python 假阳性）。
- 新增回归测试：EC-01 不误报路径/字符串、AT-01 识别 Python assert。

# 更新记录

只记对外能看到的变化：工具面、判据、兼容声明。

## 0.1.0 — 2026-11-10

第一批发出来。插件骨架全套（package.json / cordis.patch.yml / locale / icon.svg / index.js / lib/ / cli/），
两个门工具：`gate_assertion_probe`、`gate_dangerous_patterns`。

方法论出处：`内部方法论文档`（维护者 2026-11-10 拍板开工）。

底座四层：

- **契约层**（`lib/contract.js`）：退出码语义表（0 绿 / 2 红 / 3 转人工 / 4 门自身故障，一个码一个意思）、
  逐行清单、规则账、覆盖账、收口（`finalize`）。
- **扫描层**（`lib/scan.js`）：只读扫描，目录级忽略 + 文件级忽略（NUL 判二进制 / 超限），
  路径 POSIX 化，不跟符号链接。
- **判据层**（`lib/assertion-probe.js` / `lib/dangerous-patterns.js`）：两道门各自的规则表。
- **装配层**（`lib/tools.js` + `index.js`）：模型面 spec + 注册失败逆序回滚。

**第⑥步假测试断言探针**（AT-01 ~ AT-06 + AT-MAP-01）：零断言判红；弱断言、skip、
改动无对应测试只作候选（warn）；断言被注释掉、失败被吞掉、断言数减少判红。

**第③步危险模式门**（DP-01 ~ DP-07，40 条模式）：SQL 拼接 / 硬编码密钥 / 日志泄密 /
shell:true / eval / 关 TLS / 宽泛 CI 写权限。

设计过程中真踩到并修掉的坑，留这儿备查：

- **块注释里写 `*/`** 会提前终止文件头注释 —— 整个模块直接 SyntaxError；
- **跨行的空 catch 逐行正则抓不到**（`catch {` 与 `}` 常常不在同一行，格式化过的代码几乎都这样）
  ⇒ 改成在整份文件文本上扫，再把匹配位置换算成行号；
- **危险模式规则如果统一剥掉字符串字面量就全瞎了** —— DP-02（硬编码密钥）的定义就是"值写死在字符串里"，
  DP-01（SQL 拼接）也要同时看见 SQL 字面量和后面的 `+` ⇒ 规则表加了 `raw` 标志区分两类；
- **同一文件命中 AT-01 时早退会漏报 AT-03/AT-04/AT-05** —— 同一个测试文件可能同时中好几条；
- **弱断言词表里 `\bassertTrue` 会把 `self.assertTrue` 也匹配上**，报两条 ⇒ 加了 `(?<![.\w])` 负向断言；
- **skip 规则表里通用规则排在专用规则前面**，`test.skip` 会被报成 `it.skip`；
- **覆盖账把"非测试文件"算成"跳过"会污染口径** —— 它们根本不在 scannable 里，
  应该记在「未评估项」；
- **规则账在不命中时是空的** —— "没命中"和"没审"看起来一样 ⇒ 每个审过的文件给每条规则记一次"已审"。

阴性对照：**两道门的 `--self-test` 都真跑过红**（exit 2），`node --test` 里也有端到端用例
（`test/self-test.test.js`）真的把 CLI 拉起来验退出码。

## 未发布

- 第①步需求覆盖账门（需求映射表 → `file:line` + 测试 id 的账）；
- 第②步 PBT + 变异门；
- 第⑦步监控回滚存在性门（runbook / 回滚脚本 / 告警规则）；
- 第⑧步签字门（存在性 + 时间戳 + 覆盖范围 + bypass 披露）。

## 未发布（安全修复：自我声明绕过漏洞）

**第③步危险模式门**修掉一个**真绕过漏洞**（装后对抗验证时实跑复现，非推测）。

- **漏洞**：判「门自身包」只有两条 —— ① 文件系统上有 `D/lib/dangerous-patterns.js`
  且内容含**公开令牌** `esg:gate-identity:dangerous-patterns`；② D 落在被扫根内。
  **缺硬锚点** ⇒ 攻击者在扫描根里造同名文件塞一行令牌，整个根被当成「门自身包」
  ⇒ 所有 `esg:self-file` 声明全被采信 ⇒ **真硬编码密钥被整份排除**
  ⇒ **门判 GREEN（exit 0），真问题漏过**。
- **修法**：门自身包绑定到**运行中的门自己的真实位置** ——
  本门 `lib/scan.js` / `lib/dangerous-patterns.js` 的 **realpath**（文件身份）
  + 本门规则定义文件的 **SHA-256**（内容身份）+ **有界**包根（不向上爬到工作区根）。
  锚点不可用 ⇒ 一律不予采信（fail-closed）。
- **对抗场景进单元测试**（`test/bypass-hardening.test.js`，负向对照）：
  伪造门包 + 伪造 `esg:self-file` + 真密钥 ⇒ 必须 exit 2 且真密钥被报出；
  伪造未闭合 `esg:self-begin` ⇒ 照红；声明写在代码行尾 ⇒ 不算声明。
- **`--self-test` 加对抗 canary**：伪造门包场景必须判红，否则整档 exit 4（不许静默变绿）。
- 顺带清理：`tmp-debug.mjs` 临时残留删除（并加 `.gitignore` 防复发）。






















