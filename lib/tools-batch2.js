/**
 * tools-batch2 —— 第二批四道门（①需求覆盖账 / ②边界条件 / ⑦监控回滚 / ⑧签字）的**模型面工具 spec**。
 *
 * ★ 为什么单独一个文件（不并进 `lib/tools.js`）：
 *   本批与第一批由**不同 teammate 并行**开发（第一批还在修 `dangerous-patterns.js` 的缺陷）。
 *   把新 spec 放在独立文件里 ⇒ **零写冲突**，由 Lead 统一合并进 `lib/tools.js` 的 `TOOLS` 数组即可。
 *
 * 合并方式（Lead 侧一行）：
 *   import { TOOLS_BATCH2 } from './tools-batch2.js'
 *   export const TOOLS = [assertionProbeTool, dangerousPatternsTool, ...TOOLS_BATCH2]
 *
 * 统一口径（与第一批 `lib/tools.js` 完全一致）：
 *   · `repoRoot` 省略时按 `DSH_WORKSPACE` → `process.cwd()` 兜底。
 *   · **只读**：四道门都不写任何文件、不修改被审目标项目。
 *   · 输出既是结构化 JSON，也是逐行文本（`text` 字段）。
 *   · 参数 schema 只用宿主允许的词汇：type / required(仅 true) / description / default / enum / items。
 *   · 模型判断的部分在报告的「未评估项」里明写「模型 advisory，非确定性门」。
 */

import { toResult } from './contract.js'
import { runEdgeConditions } from './edge-conditions.js'
import { runObservabilityRollback } from './observability-rollback.js'
import { runRequirementCoverage } from './requirement-coverage.js'
import { runSignoff } from './signoff.js'

function resolveRepoRoot(args) {
  const explicit = args?.repoRoot
  if (typeof explicit === 'string' && explicit.trim() !== '') return explicit.trim()
  const fromEnv = process.env.DSH_WORKSPACE ?? process.env.DSH_PROJECT_DIR
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return fromEnv.trim()
  return process.cwd()
}

/** 文本输出：给人/模型读的逐行清单。 */
function textOutput() {
  return {
    schema: { type: 'json' },
    render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
  }
}

/**
 * 第①步：需求覆盖账门。
 *
 * 查什么：需求映射表（`{ requirements: [{ id, text, refs: [{file, line}], testIds: [] }] }`）里
 * 每条需求是否都有 ≥1 个 `file:line` 引用 + ≥1 个 testId；**真的去读**被引用的文件，
 * 核文件存在 + 行号在文件行数范围内；覆盖率 <100% 即红。
 *
 * 红绿口径：**确定性事实**（缺引用 / 缺 testId / 文件不存在 / 行号越界 / id 重复 / 覆盖率 <100%）⇒ 红；
 * **候选**（testId 在测试文件里找不到）⇒ 默认只警告，`strict` 档升级为红。
 */
export const requirementCoverageTool = {
  name: 'gate_requirement_coverage',
  description:
    '第①步需求覆盖账门：读需求映射表 JSON（{ requirements: [{ id, text, refs: [{file, line}], testIds: [...] }] }），' +
    '校验每条需求都有 ≥1 个 file:line 引用 + ≥1 个 testId，**真的去读被引用的文件**核"文件存在 + 行号在范围内"；' +
    '输出「需求 N / 已核 M / 跳过 K」覆盖账 + 逐条跳过理由；覆盖率 <100% 即红。' +
    '规则：RC-01 缺 file:line / RC-02 缺 testId / RC-03 文件不存在 / RC-04 行号越界 / RC-05 id 缺失或重复 / ' +
    'RC-06 覆盖率<100% / RC-07 testId 找不到（候选，strict 才升级为红）。' +
    '**不判**需求的"方向对不对"与"testId 有没有真的测到它"—— **模型 advisory，非确定性门**。' +
    '映射表缺失/不可解析 ⇒ 转人工（exit 3），不判通过。**全程只读，不改被审项目**。',
  parameters: {
    repoRoot: { type: 'string', description: '被审项目根目录（省略则用 DSH_WORKSPACE / 当前目录）' },
    map: {
      type: 'json',
      description: '需求映射表对象：{ requirements: [{ id, text, refs: [{ file, line }], testIds: [string] }] }；给了才做"引用落点真的存在"的核验',
    },
    mapPath: { type: 'string', description: '需求映射表文件路径（相对 repoRoot）；与 map 二选一' },
    verifyTestIds: { type: 'boolean', default: true, description: 'true = 核 testId 在测试文件里能不能找到（找不到只作候选）' },
    strict: { type: 'boolean', default: false, description: 'true = 候选级发现（testId 找不到）也判红' },
  },
  output: textOutput(),
  execute: async (args) => {
    const repoRoot = resolveRepoRoot(args)
    const map = args?.map && typeof args.map === 'object' && !Array.isArray(args.map) ? args.map : null
    const mapPath = typeof args?.mapPath === 'string' ? args.mapPath : null
    const report = await runRequirementCoverage({
      root: repoRoot,
      map,
      mapPath,
      verifyTestIds: args?.verifyTestIds !== false,
      strict: args?.strict === true,
    })
    return toResult(report)
  },
  timeoutMs: 120_000,
}

/**
 * 第②步：边界条件门。
 *
 * 查什么：除零保护缺失、未校验索引访问、缺 timeout·retry、缺幂等键、
 * catch 吞异常且未记录、无并发保护却写共享状态、边界用例缺失。
 *
 * 红绿口径：**确定性事实**（EC-01 / EC-03 / EC-05 / EC-06）⇒ 红；
 * **候选**（EC-02 / EC-04 / EC-07）⇒ 默认只警告，`strict` 档升级为红。
 *
 * **必须讲清的差距**：本门是词法层判据，**不做 PBT / 变异测试**（那是第二批之后的工程量）；
 * 但**留了外部命令插拔位** —— 将来有 fast-check / hypothesis / 任何变异测试器，
 * 填进 `externalCommands` 就能接上（外部命令非 0 ⇒ 红；启动失败 ⇒ 转人工）。
 */
export const edgeConditionsTool = {
  name: 'gate_edge_conditions',
  description:
    '第②步边界条件门（零依赖纯 Node，词法层确定性判据）：查九类边界风险 —— ' +
    'EC-01 除零保护缺失、EC-02 未校验索引访问（候选）、EC-03 缺 timeout/retry、EC-04 缺幂等键（候选）、' +
    'EC-05 catch 吞异常且未记录、EC-06 无并发保护却写共享状态、EC-07 边界用例缺失（候选）。' +
    'EC-08 Java Optional.get() 未判空（候选）、EC-09 Java parseInt/parseLong/BigDecimal 未包 try（候选）、' +
    'EC-10 Java 流/连接未关闭（try-with-resources 缺失，error）。' +
    '**确定性事实判红，候选只作警告（strict=true 才升级为红）**。' +
    '**不做 PBT / 变异测试**（留了 externalCommands 插拔位，将来有 fast-check/hypothesis 就接上）。' +
    '「这个 timeout 在真实网络下够不够」属模型/人判断，报告里明写「模型 advisory，非确定性门」。' +
    '**全程只读，不改被审项目**。',
  parameters: {
    repoRoot: { type: 'string', description: '被审项目根目录（省略则用 DSH_WORKSPACE / 当前目录）' },
    strict: { type: 'boolean', default: false, description: 'true = 候选级发现（索引访问/幂等键/边界用例）也判红' },
    externalCommands: {
      type: 'array',
      items: { type: 'json' },
      description: '外部命令插拔位（PBT / 变异测试接入口）：[{ label, command, args, cwd }]；退出码非 0 ⇒ 红，启动失败 ⇒ 转人工',
    },
  },
  output: textOutput(),
  execute: async (args) => {
    const repoRoot = resolveRepoRoot(args)
    const externalCommands = Array.isArray(args?.externalCommands) ? args.externalCommands : []
    const report = await runEdgeConditions({
      root: repoRoot,
      strict: args?.strict === true,
      externalCommands,
    })
    return toResult(report)
  },
  timeoutMs: 120_000,
}

/**
 * 第⑦步：监控回滚存在性门。
 *
 * 查什么：runbook / 回滚脚本 / 告警规则文件是否存在且可解析；回滚脚本能否 `--help` 跑起来。
 *
 * ★ 硬纪律：**绝不执行回滚**。只做两件事 —— 读脚本内容 + 用 `--help` 参数 spawn 它。
 * 传 `--help` 之前**先静态确认脚本声明支持 `--help`**，不确认 ⇒ 拒绝 spawn（避免把回滚跑起来）。
 */
export const observabilityRollbackTool = {
  name: 'gate_observability_rollback',
  description:
    '第⑦步监控回滚存在性门：查 runbook / 回滚脚本 / 告警规则文件**存在且可解析**；' +
    '回滚脚本用 `--help` **真的 spawn 一次**验证可执行性。' +
    '规则：OR-01 runbook 不存在 / OR-02 回滚脚本不存在 / OR-03 告警规则不存在 / OR-04 runbook 不可解析 / ' +
    'OR-05 告警规则不可解析 / OR-06 回滚脚本不声明支持 --help（拒绝执行）/ OR-07 --help 跑不起来 / OR-08 回滚脚本是空壳。' +
    '**绝不执行回滚**：只读脚本 + 只传 --help，且静态不认 --help 就不 spawn。' +
    '**不判**"回滚后数据能不能恢复"（那要真演练）与"告警阈值合不合理"（人判）—— **模型 advisory，非确定性门**。' +
    '**全程只读，不改被审项目**。',
  parameters: {
    repoRoot: { type: 'string', description: '被审项目根目录（省略则用 DSH_WORKSPACE / 当前目录）' },
    runbookPath: { type: 'string', description: '显式指定 runbook（相对 repoRoot）；省略则按文件名/路径判据自动发现' },
    rollbackPath: { type: 'string', description: '显式指定回滚脚本（相对 repoRoot）；省略则按文件名判据自动发现' },
    alertPath: { type: 'string', description: '显式指定告警规则文件（相对 repoRoot）；省略则按文件名/路径判据自动发现' },
    skipHelpRun: { type: 'boolean', default: false, description: 'true = 只静态检查，不 spawn 回滚脚本（OR-07 未评估）' },
    strict: { type: 'boolean', default: false, description: 'true = 候选级发现也判红' },
  },
  output: textOutput(),
  execute: async (args) => {
    const repoRoot = resolveRepoRoot(args)
    const report = await runObservabilityRollback({
      root: repoRoot,
      runbookPath: typeof args?.runbookPath === 'string' ? args.runbookPath : null,
      rollbackPath: typeof args?.rollbackPath === 'string' ? args.rollbackPath : null,
      alertPath: typeof args?.alertPath === 'string' ? args.alertPath : null,
      skipHelpRun: args?.skipHelpRun === true,
      strict: args?.strict === true,
    })
    return toResult(report)
  },
  timeoutMs: 120_000,
}

/**
 * 第⑧步：签字门。
 *
 * 查什么：签字记录存在 + 每条有 timestamp + scope 与被审对象一致 + 未过期；
 * **并显式披露 bypass 权限是否存在**（有就报出来，不隐藏；没有也写一行"未发现"）。
 */
export const signoffTool = {
  name: 'gate_signoff',
  description:
    '第⑧步签字门：核签字记录**存在 + 可解析 + 每条有 timestamp + scope 与被审对象一致 + 未过期**；' +
    '**并显式披露 bypass 权限是否存在** —— 有就报出来（error 级，进红绿），没有也写一行"未发现"，绝不隐藏。' +
    '规则：SG-01 签字记录不存在 / SG-02 不可解析 / SG-03 缺 timestamp / SG-04 scope 不一致 / ' +
    'SG-05 已过期 / SG-06 bypass 权限存在（显式披露）/ SG-07 没有有效签字 / SG-08 缺签字人。' +
    '**明确不覆盖平台级硬门**（CODEOWNERS 覆盖 / branch protection / required status checks / ' +
    '最后一审 ≠ 推送人 / Do not allow bypassing）—— 那是仓库设置，脚本判不了。' +
    '人"是否真的承担 / 是否被绕过"属模型/人判断，报告里明写「模型 advisory，非确定性门」。**全程只读**。',
  parameters: {
    repoRoot: { type: 'string', description: '被审项目根目录（省略则用 DSH_WORKSPACE / 当前目录）' },
    signoffPath: { type: 'string', description: '显式指定签字记录（相对 repoRoot）；省略则按文件名/路径判据自动发现' },
    subject: { type: 'string', description: '被审对象标识（组件名 / 模块 / 制品 / sha）；给了才核 scope 一致性（SG-04）' },
    subjects: {
      type: 'array',
      items: { type: 'string' },
      description: '被审对象标识候选（多个任一命中即视为 scope 覆盖）',
    },
    maxAgeHours: { type: 'number', description: '签字有效期（小时）；给了才查 SG-05（签字过期）' },
    strict: { type: 'boolean', default: false, description: 'true = 候选级发现也判红' },
  },
  output: textOutput(),
  execute: async (args) => {
    const repoRoot = resolveRepoRoot(args)
    const subjects = Array.isArray(args?.subjects) ? args.subjects.map((s) => String(s)) : []
    const subject = typeof args?.subject === 'string' ? args.subject : null
    const maxAgeMs = typeof args?.maxAgeHours === 'number' && args.maxAgeHours > 0
      ? args.maxAgeHours * 3_600_000
      : null
    const report = await runSignoff({
      root: repoRoot,
      signoffPath: typeof args?.signoffPath === 'string' ? args.signoffPath : null,
      subject,
      subjects,
      maxAgeMs,
      strict: args?.strict === true,
    })
    return toResult(report)
  },
  timeoutMs: 120_000,
}

/** 第二批四道门的工具 spec（合并进 `lib/tools.js` 的 `TOOLS` 数组即可）。 */
export const TOOLS_BATCH2 = Object.freeze([
  requirementCoverageTool,
  edgeConditionsTool,
  observabilityRollbackTool,
  signoffTool,
])
