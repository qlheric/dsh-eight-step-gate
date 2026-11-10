#!/usr/bin/env node
/**
 * requirement-coverage.mjs —— 第①步需求覆盖账门的 CLI 入口。
 *
 * 用法：
 *   node cli/requirement-coverage.mjs <root> --map requirements.json
 *   node cli/requirement-coverage.mjs <root> --map requirements.json --no-verify-test-ids
 *   node cli/requirement-coverage.mjs <root> --map requirements.json --json
 *   node cli/requirement-coverage.mjs --self-test          # 阴性对照：注入坏样本，必须 exit 2
 *
 * 退出码（**一个码一个意思**）：
 *   0 = GREEN   通过
 *   2 = RED     有发现
 *   3 = MANUAL  转人工（门判不了；不是"通过"）
 *   4 = ERROR   门自身故障（按红处理）
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { EXIT, renderReport } from '../lib/contract.js'
import { runRequirementCoverage, runSelfTest } from '../lib/requirement-coverage.js'

const argv = process.argv.slice(2)
const flag = (name) => argv.includes(name)
const opt = (name, dflt = null) => {
  const i = argv.indexOf(name)
  return i > -1 && argv[i + 1] !== undefined ? argv[i + 1] : dflt
}

const SELF_TEST = flag('--self-test')
const JSON_OUT = flag('--json')
const NO_VERIFY_TEST_IDS = flag('--no-verify-test-ids')

/** 坏样本：一条正常需求 + 四条坏需求（缺引用 / 缺 testId / 文件不存在 / 行号越界 / id 重复）。 */
const BAD_FIXTURES = {
  'src/auth.js': `export function login(user, password) {
  if (!user || !password) throw new Error('missing')
  return { user, ok: true }
}
`,
  'src/order.js': `export function total(items) {
  return items.reduce((sum, i) => sum + i.price, 0)
}
`,
}

async function makeBadSample() {
  const root = await mkdtemp(path.join(tmpdir(), 'esg-rc-selftest-'))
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
        console.log('══ 需求覆盖账门 · 自检档（阴性对照）══')
        console.log('注入的坏样本：缺 file:line 引用 / 缺 testId / 引用文件不存在 / 行号越界 / 需求 id 重复')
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

  const mapPath = opt('--map')
  const root = opt('--root') ?? argv.find((a) => !a.startsWith('--') && a !== mapPath)
  if (root === undefined || root === null || root === '') {
    console.error('用法：node cli/requirement-coverage.mjs <root> --map requirements.json [--no-verify-test-ids] [--json]')
    console.error('      node cli/requirement-coverage.mjs --self-test')
    process.exit(EXIT.MANUAL)
  }
  if (mapPath === null) {
    console.error('缺 --map <需求映射表.json> —— 没有映射表就没有可核的对象，不判通过')
    process.exit(EXIT.MANUAL)
  }

  try {
    const report = await runRequirementCoverage({
      root,
      mapPath,
      verifyTestIds: !NO_VERIFY_TEST_IDS,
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
