#!/usr/bin/env node
/**
 * signoff.mjs —— 第⑧步签字门的 CLI 入口。
 *
 * 用法：
 *   node cli/signoff.mjs <root>
 *   node cli/signoff.mjs <root> --signoff docs/signoff.json --subject payment-service
 *   node cli/signoff.mjs <root> --max-age-hours 720
 *   node cli/signoff.mjs <root> --json
 *   node cli/signoff.mjs --self-test                 # 阴性对照：注入坏样本，必须 exit 2
 *
 * 退出码（**一个码一个意思**）：
 *   0 = GREEN   通过
 *   2 = RED     有发现
 *   3 = MANUAL  转人工（门判不了；不是"通过"）
 *   4 = ERROR   门自身故障（按红处理）
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { EXIT, renderReport } from '../lib/contract.js'
import { runSelfTest, runSignoff } from '../lib/signoff.js'

const argv = process.argv.slice(2)
const flag = (name) => argv.includes(name)
const opt = (name, dflt = null) => {
  const i = argv.indexOf(name)
  return i > -1 && argv[i + 1] !== undefined ? argv[i + 1] : dflt
}

const SELF_TEST = flag('--self-test')
const JSON_OUT = flag('--json')
const STRICT = flag('--strict')

/**
 * 坏样本：
 *   · 一条缺 timestamp
 *   · 一条 scope 与被审对象不一致（签的是别的模块）
 *   · 一条已过期（签署于 2020 年）
 *   · 一条缺签字人
 *   · 一条完全有效（证明门不是"见谁都红"）
 *   · 一个分支保护配置里带 bypass 权限 ⇒ 必须显式披露
 */
const BAD_FIXTURES = {
  'docs/signoff.json': `{
  "signoffs": [
    { "signer": "alice", "scope": "payment-service", "timestamp": "2026-11-09T10:00:00Z" },
    { "signer": "bob", "scope": "payment-service" },
    { "signer": "carol", "scope": "billing-dashboard", "timestamp": "2026-11-08T10:00:00Z" },
    { "scope": "payment-service", "timestamp": "2026-11-08T10:00:00Z" },
    { "signer": "dave", "scope": "payment-service", "timestamp": "2020-01-01T00:00:00Z" }
  ]
}
`,
  '.github/branch-protection.yml': `branch_protection:
  enforce_admins: false
  bypass_actors:
    - actor_id: 1
      actor_type: Team
      bypass_mode: always
`,
}

async function makeBadSample() {
  const root = await mkdtemp(path.join(tmpdir(), 'esg-sg-selftest-'))
  for (const [relative, content] of Object.entries(BAD_FIXTURES)) {
    const target = path.join(root, relative)
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, content, 'utf8')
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
        console.log('══ 签字门 · 自检档（阴性对照）══')
        console.log('注入的坏样本：缺 timestamp / scope 不一致 / 已过期 / 缺签字人 / 分支保护里存在 bypass 权限')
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

  const signoffPath = opt('--signoff')
  const subject = opt('--subject')
  const maxAgeHours = opt('--max-age-hours')
  const root = opt('--root') ?? argv.find((a) => !a.startsWith('--')
    && a !== signoffPath && a !== subject && a !== maxAgeHours)
  if (root === undefined || root === null || root === '') {
    console.error('用法：node cli/signoff.mjs <root> [--signoff p] [--subject name] [--max-age-hours N] [--strict] [--json]')
    console.error('      node cli/signoff.mjs --self-test')
    process.exit(EXIT.MANUAL)
  }

  let maxAgeMs = null
  if (maxAgeHours !== null) {
    const hours = Number(maxAgeHours)
    if (!Number.isFinite(hours) || hours <= 0) {
      console.error(`--max-age-hours 非法：${maxAgeHours}`)
      process.exit(EXIT.MANUAL)
    }
    maxAgeMs = hours * 3_600_000
  }

  try {
    const report = await runSignoff({
      root,
      signoffPath,
      subject,
      maxAgeMs,
      strict: STRICT,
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
