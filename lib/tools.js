/**
 * tools —— 八步质量门的模型面工具（gate_*）。
 *
 * 统一口径：
 *   · `repoRoot` 省略时按 `DSH_WORKSPACE` → `process.cwd()` 兜底；**建议调用方显式传**（会话工作区）。
 *   · **只读**：两个门都不写任何文件、不修改被审目标项目。
 *   · 输出既是结构化 JSON，也是逐行文本（`text` 字段）—— 模型读文本，人读清单。
 *   · 退出码语义在 `lib/contract.js` 的 EXIT 表里；工具返回的 `exitCode` 与 CLI 退出码一致。
 *   · 模型判断的部分在报告的「未评估项」里明写「模型 advisory，非确定性门」，不许模型把它当结论。
 */

import { runAssertionProbe } from './assertion-probe.js'
import { runDangerousPatterns } from './dangerous-patterns.js'
import { toResult } from './contract.js'
import { TOOLS_BATCH2 } from './tools-batch2.js'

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
 * 第⑥步：假测试断言探针。
 *
 * 查什么：改动文件 ↔ 测试文件映射；测试里有没有**真断言**；弱断言 / 注释掉的断言 /
 * 被吞掉的失败 / 被 skip 的测试 / 断言数减少。
 *
 * 红绿口径：**确定性事实**（无断言、断言被注释、失败被吞、断言数减少）⇒ 红；
 * **候选**（弱断言、skip、改动无对应测试）⇒ 默认只警告，`strict` 档升级为红。
 */
export const assertionProbeTool = {
  name: 'gate_assertion_probe',
  description:
    '第⑥步假测试断言探针：查"看似在测、实际没测到"。对每个测试文件做断言体检 —— ' +
    '零断言（有 test/it 却一条断言都没有）、弱断言（toBeDefined/toBeTruthy/assert.ok/assertTrue 一类，' +
    '只判存在不判值）、断言被注释掉、失败被吞掉（空 catch / except AssertionError: pass）、' +
    '测试被 skip、断言数相对基线减少；并按 --changed 清单核"改动文件 ↔ 测试文件"映射。' +
    '输出逐行清单 + 覆盖账 + 结论带 file:line + 明确的未评估项。' +
    '**确定性事实判红，弱断言/skip 只作候选（strict=true 才升级为红）** —— ' +
    '"这个断言该不该存在"属模型/人判断，报告里明写「模型 advisory，非确定性门」。**全程只读，不改被审项目**。',
  parameters: {
    repoRoot: { type: 'string', description: '被审项目根目录（省略则用 DSH_WORKSPACE / 当前目录）' },
    changedFiles: {
      type: 'array',
      items: { type: 'string' },
      description: '本次改动的文件（相对路径，POSIX 分隔）；给了才做"改动 ↔ 测试"映射检查',
    },
    baseline: { type: 'json', description: '断言数基线：{ "<测试文件相对路径>": <断言条数> }；给了才查 AT-06（断言数减少）' },
    strict: { type: 'boolean', default: false, description: 'true = 候选级发现（弱断言/skip/无对应测试）也判红' },
  },
  output: textOutput(),
  execute: async (args) => {
    const repoRoot = resolveRepoRoot(args)
    const changedFiles = Array.isArray(args?.changedFiles) ? args.changedFiles.map((s) => String(s)) : []
    const baseline = args?.baseline && typeof args.baseline === 'object' && !Array.isArray(args.baseline) ? args.baseline : null
    const report = await runAssertionProbe({
      root: repoRoot,
      changedFiles,
      baseline,
      strict: args?.strict === true,
    })
    return toResult(report)
  },
  timeoutMs: 120_000,
}

/**
 * 第③步：危险模式门。
 *
 * 查什么：SQL 字符串拼接、硬编码密钥（按值形态判）、高熵字面量（候选级）、
 * logger 打印密码/token、shell:true、eval、TLS 校验关闭、宽泛 CI 写权限。
 *
 * 红绿口径：七类确定形态全是 error ⇒ 命中即红；DP-08（高熵字面量）只作候选 warn；文档文件里的命中降级为候选。
 *
 * **必须讲清的差距**：这是词法/正则层扫描器，**没有数据流分析**，跟不了 Semgrep taint 的
 * "用户输入 → 危险汇聚点"；越权/租户隔离明确不覆盖。报告会自己写出来。
 */
export const dangerousPatternsTool = {
  name: 'gate_dangerous_patterns',
  description:
    '第③步危险模式门（零依赖纯 Node，不引 semgrep/gitleaks）：查八类危险写法 —— ' +
    'DP-01 SQL 字符串拼接、DP-02 硬编码密钥（**按值形态判**：AWS / GitHub / Slack / OpenAI·Anthropic 的 ' +
    'sk-* / Stripe / Google AIza / JWT / 内联私钥 / 带密码的连接串，不要求变量名叫 api_key）、' +
    'DP-03 logger 打印密码/token、DP-04 shell:true、DP-05 eval、DP-06 TLS 校验关闭、' +
    'DP-07 宽泛 CI 写权限、**DP-08 高熵字面量（未知厂商的疑似密钥，只作候选 warn，需人判）**。' +
    '输出逐行清单（每条带 file:line + 规则号 + 命中的原文）+ 覆盖账 + 结论。' +
    '**边界**：本门是词法/正则层，**无数据流分析**（跟不了 Semgrep taint），会漏也会误报；' +
    '越权/租户隔离明确不覆盖；依赖 CVE 用 dep_vuln_scan；**可审文件为 0 ⇒ 转人工(exit 3)，不判通过**。' +
    '**全程只读，不改被审项目**。',
  parameters: {
    repoRoot: { type: 'string', description: '被审项目根目录（省略则用 DSH_WORKSPACE / 当前目录）' },
    strict: { type: 'boolean', default: false, description: 'true = 候选级发现（文档文件里的命中）也判红' },
  },
  output: textOutput(),
  execute: async (args) => {
    const repoRoot = resolveRepoRoot(args)
    const report = await runDangerousPatterns({ root: repoRoot, strict: args?.strict === true })
    return toResult(report)
  },
  timeoutMs: 120_000,
}

export const TOOLS = [assertionProbeTool, dangerousPatternsTool, ...TOOLS_BATCH2]
