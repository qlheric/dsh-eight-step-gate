#!/usr/bin/env node
/**
 * observability-rollback.mjs —— 第⑦步监控回滚存在性门的 CLI 入口。
 *
 * 用法：
 *   node cli/observability-rollback.mjs <root>
 *   node cli/observability-rollback.mjs <root> --runbook docs/runbook.md --rollback scripts/rollback.sh --alert deploy/alerts.yml
 *   node cli/observability-rollback.mjs <root> --no-help-run     # 只静态检查，不 spawn 回滚脚本
 *   node cli/observability-rollback.mjs <root> --json
 *   node cli/observability-rollback.mjs --self-test            # 阴性对照：注入坏样本，必须 exit 2
 *
 * ★ 绝不执行回滚：只读脚本内容 + 用 `--help` 参数 spawn 它。
 *
 * 退出码（**一个码一个意思**）：
 *   0 = GREEN   通过
 *   2 = RED     有发现
 *   3 = MANUAL  转人工（门判不了；不是"通过"）
 *   4 = ERROR   门自身故障（按红处理）
 */
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { EXIT, renderReport } from '../lib/contract.js'
import { runObservabilityRollback, runSelfTest } from '../lib/observability-rollback.js'

const argv = process.argv.slice(2)
const flag = (name) => argv.includes(name)
const opt = (name, dflt = null) => {
  const i = argv.indexOf(name)
  return i > -1 && argv[i + 1] !== undefined ? argv[i + 1] : dflt
}

const SELF_TEST = flag('--self-test')
const JSON_OUT = flag('--json')
const STRICT = flag('--strict')
const NO_HELP_RUN = flag('--no-help-run')

/**
 * 坏样本：
 *   · runbook 缺失（不建任何 runbook 文件）
 *   · 回滚脚本是空壳 + **不声明支持 --help** ⇒ 拒绝 spawn（OR-06 + OR-08）
 *   · 告警规则文件是坏 JSON ⇒ 不可解析（OR-05）
 */
const BAD_FIXTURES = {
  'scripts/rollback.sh': `#!/usr/bin/env bash
# 回滚脚本
echo "rolling back"
`,
  'deploy/alerts.json': `{ "alerts": [ { "name": "cpu-high", "expr": "cpu > 0.9" } `,
  'README.md': `# demo\n`,
}

async function makeBadSample() {
  const root = await mkdtemp(path.join(tmpdir(), 'esg-or-selftest-'))
  for (const [relative, content] of Object.entries(BAD_FIXTURES)) {
    const target = path.join(root, relative)
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, content, 'utf8')
  }
  try {
    await chmod(path.join(root, 'scripts/rollback.sh'), 0o755)
  } catch {
    /* Windows 上 chmod 语义有限，忽略 */
  }
  return root
}

async function main() {
  if (SELF_TEST) {
    const root = await makeBadSample()
    try {
      const report = await runSelfTest(root)
      const text = renderReport(report)
      if (JSON_OUT) {
        console.log(JSON.stringify({ selfTest: true, ...report, rules: [...report.rules.values()] }, null, 2))
      } else {
        console.log('══ 监控回滚存在性门 · 自检档（阴性对照）══')
        console.log('注入的坏样本：无 runbook / 回滚脚本是空壳且不支持 --help（拒绝执行）/ 告警规则 JSON 坏掉')
        console.log('')
        console.log(text)
      }
      const red = report.exitCode === EXIT.RED
      console.log('')
      console.log(red
        ? `自检结论：✓ 坏样本被判红（exit ${report.exitCode}，命中 ${report.findings.length} 条）—— 门能红，阴性对照成立`
        : `自检结论：✗ 坏样本**没有**被判红（exit ${report.exitCode}）—— 门失效了！`)
      process.exit(red ? EXIT.RED : EXIT.ERROR)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }

  const runbookPath = opt('--runbook')
  const rollbackPath = opt('--rollback')
  const alertPath = opt('--alert')
  const root = opt('--root') ?? argv.find((a) => !a.startsWith('--')
    && a !== runbookPath && a !== rollbackPath && a !== alertPath)
  if (root === undefined || root === null || root === '') {
    console.error('用法：node cli/observability-rollback.mjs <root> [--runbook p] [--rollback p] [--alert p] [--no-help-run] [--strict] [--json]')
    console.error('      node cli/observability-rollback.mjs --self-test')
    process.exit(EXIT.MANUAL)
  }

  try {
    const report = await runObservabilityRollback({
      root,
      runbookPath,
      rollbackPath,
      alertPath,
      strict: STRICT,
      skipHelpRun: NO_HELP_RUN,
    })
    if (JSON_OUT) {
      console.log(JSON.stringify({ ...report, rules: [...report.rules.values()] }, null, 2))
    } else {
      console.log(renderReport(report))
    }
    process.exit(report.exitCode)
  } catch (error) {
    console.error(`门自身故障：${String(error?.stack ?? error)}`)
    process.exit(EXIT.ERROR)
  }
}

main()
