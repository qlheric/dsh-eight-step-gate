#!/usr/bin/env node
/**
 * edge-conditions.mjs —— 第②步边界条件门的 CLI 入口。
 *
 * 用法：
 *   node cli/edge-conditions.mjs <root>                    # 扫整个工作区
 *   node cli/edge-conditions.mjs <root> --strict           # warn 升级成 error
 *   node cli/edge-conditions.mjs <root> --external cmds.json  # 接外部命令（PBT / 变异测试插拔位）
 *   node cli/edge-conditions.mjs <root> --json
 *   node cli/edge-conditions.mjs --self-test                # 阴性对照：注入坏样本，必须 exit 2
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
import { runEdgeConditions, runSelfTest } from '../lib/edge-conditions.js'

const argv = process.argv.slice(2)
const flag = (name) => argv.includes(name)
const opt = (name, dflt = null) => {
  const i = argv.indexOf(name)
  return i > -1 && argv[i + 1] !== undefined ? argv[i + 1] : dflt
}

const SELF_TEST = flag('--self-test')
const JSON_OUT = flag('--json')
const STRICT = flag('--strict')

/** 坏样本：除零无守卫 / catch 吞异常 / 外部调用无 timeout / 共享状态无并发保护 / 未校验索引。 */
const BAD_FIXTURES = {
  'src/calc.js': `export function average(values, total) {
  return total / values.length
}

export function ratio(a, b) {
  return a / b
}
`,
  'src/api.js': `export async function loadProfile(id) {
  const res = await fetch('https://api.example.com/profile/' + id)
  return res.json()
}
`,
  'src/sync.js': `let cachedTotal = 0

export function addToCache(value) {
  cachedTotal = cachedTotal + value
  return cachedTotal
}
`,
  'src/parse.js': `export function firstTag(tags, index) {
  try {
    return tags[index].name
  } catch (e) {
  }
}
`,
}

async function makeBadSample() {
  const root = await mkdtemp(path.join(tmpdir(), 'esg-ec-selftest-'))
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
        console.log('══ 边界条件门 · 自检档（阴性对照）══')
        console.log('注入的坏样本：除零无守卫 / catch 吞异常不记录 / 外部调用无 timeout·retry / 共享状态无并发保护 / 未校验索引访问')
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

  const externalPath = opt('--external')
  const root = opt('--root') ?? argv.find((a) => !a.startsWith('--') && a !== externalPath)
  if (root === undefined || root === null || root === '') {
    console.error('用法：node cli/edge-conditions.mjs <root> [--strict] [--external cmds.json] [--json]')
    console.error('      node cli/edge-conditions.mjs --self-test')
    process.exit(EXIT.MANUAL)
  }

  let externalCommands = []
  if (externalPath !== null) {
    try {
      const raw = JSON.parse(await readFile(externalPath, 'utf8'))
      externalCommands = Array.isArray(raw) ? raw : (Array.isArray(raw?.commands) ? raw.commands : [])
    } catch (error) {
      console.error(`读不到外部命令清单：${externalPath}（${String(error?.message ?? error)}）`)
      process.exit(EXIT.MANUAL)
    }
  }

  try {
    const report = await runEdgeConditions({ root, strict: STRICT, externalCommands })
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
