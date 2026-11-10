#!/usr/bin/env node
/**
 * assertion-probe.mjs —— 第⑥步假测试断言探针的 CLI 入口。
 *
 * 用法：
 *   node cli/assertion-probe.mjs <root>              # 审整个项目的测试文件
 *   node cli/assertion-probe.mjs <root> --changed a.js,b.js
 *   node cli/assertion-probe.mjs <root> --baseline baseline.json
 *   node cli/assertion-probe.mjs <root> --strict     # warn 升级成 error
 *   node cli/assertion-probe.mjs <root> --json
 *   node cli/assertion-probe.mjs --self-test          # 阴性对照：注入坏样本，必须 exit 2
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
import { runAssertionProbe, runSelfTest } from '../lib/assertion-probe.js'

const argv = process.argv.slice(2)
const flag = (name) => argv.includes(name)
const opt = (name, dflt = null) => {
  const i = argv.indexOf(name)
  return i > -1 && argv[i + 1] !== undefined ? argv[i + 1] : dflt
}

const SELF_TEST = flag('--self-test')
const JSON_OUT = flag('--json')
const STRICT = flag('--strict')

/** 坏样本：一个"看着在测、实际没测到"的测试文件集合。 */
const BAD_FIXTURES = {
  'src/payment.js': `export function charge(user, amount) {
  return { user, amount, ok: true }
}
`,
  'test/payment.test.js': `import { test } from 'node:test'
import assert from 'node:assert/strict'

test('charge 会给用户扣款', () => {
  const result = charge('u1', 100)
  assert.ok(result)
})

test('退款会退回原路', () => {
  const result = refund('u1', 100)
  // assert.equal(result.amount, 100)
  try {
    doRefund('u1')
  } catch {
  }
})

test.skip('额度上限', () => {
  assert.ok(true)
})
`,
  'test/report.test.js': `import { test } from 'node:test'

test('报表能导出', () => {
  const report = buildReport('u1')
  console.log(report)
})
`,
}

async function makeBadSample() {
  const root = await mkdtemp(path.join(tmpdir(), 'esg-selftest-'))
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
        console.log('══ 假测试断言探针 · 自检档（阴性对照）══')
        console.log('注入的坏样本：零断言的测试 / 注释掉的断言 / 空 catch 吞掉失败 / 被 skip 的测试')
        console.log('')
        console.log(text)
      }
      const red = report.exitCode === EXIT.RED
      console.log('')
      console.log(red
        ? `自检结论：✓ 坏样本被判红（exit ${report.exitCode}）—— 门能红，阴性对照成立`
        : `自检结论：✗ 坏样本**没有**被判红（exit ${report.exitCode}）—— 门失效了！`)
      process.exit(red ? EXIT.RED : EXIT.ERROR)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }

  const root = opt('--root') ?? argv.find((a) => !a.startsWith('--') && a !== opt('--changed') && a !== opt('--baseline'))
  if (root === undefined || root === null || root === '') {
    console.error('用法：node cli/assertion-probe.mjs <root> [--changed a,b] [--baseline base.json] [--strict] [--json]')
    console.error('      node cli/assertion-probe.mjs --self-test')
    process.exit(EXIT.MANUAL)
  }

  const changedRaw = opt('--changed')
  const changedFiles = changedRaw === null ? [] : changedRaw.split(',').map((s) => s.trim()).filter((s) => s !== '')

  let baseline = null
  const baselinePath = opt('--baseline')
  if (baselinePath !== null) {
    try {
      const { readFile } = await import('node:fs/promises')
      baseline = JSON.parse(await readFile(baselinePath, 'utf8'))
    } catch (error) {
      console.error(`读不到断言数基线：${baselinePath}（${String(error?.message ?? error)}）`)
      process.exit(EXIT.MANUAL)
    }
  }

  try {
    const report = await runAssertionProbe({ root, changedFiles, baseline, strict: STRICT })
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
