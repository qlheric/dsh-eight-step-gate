#!/usr/bin/env node
/**
 * gate-all.mjs —— 六道门的**收口汇总** CLI：一条命令跑完，任一红即整体红。
 *
 * 用法：
 *   node cli/gate-all.mjs <root>                       # 跑全部六门
 *   node cli/gate-all.mjs <root> --only dangerous,assertions   # 只跑这两门
 *   node cli/gate-all.mjs <root> --skip requirements,signoff   # 跳过这两门
 *   node cli/gate-all.mjs <root> --strict              # 候选级发现也算红
 *   node cli/gate-all.mjs <root> --json                # 机器可读
 *   node cli/gate-all.mjs --self-test                  # 阴性对照：坏样本必须 exit 2
 *
 * 退出码（**一个码一个意思**）：
 *   0 = GREEN   纳入的门全绿
 *   2 = RED     至少一道门有发现
 *   3 = MANUAL  至少一道门判不了（没有红时才算，整链未验完）
 *   4 = ERROR   至少一道门自身故障（最高优先级：它意味着"这一门根本没验"）
 *
 * 优先级：ERROR(4) > RED(2) > MANUAL(3) > GREEN(0)
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { EXIT, renderReport } from '../lib/contract.js'
import { ALL_GATE_IDS, runAllGates } from '../lib/gate-all.js'

const argv = process.argv.slice(2)
const flag = (name) => argv.includes(name)
const opt = (name, dflt = null) => {
  const i = argv.indexOf(name)
  return i > -1 && argv[i + 1] !== undefined ? argv[i + 1] : dflt
}

const SELF_TEST = flag('--self-test')
const JSON_OUT = flag('--json')
const STRICT = flag('--strict')

/** 收集会被透传给子门的参数（只收集"给了的"，不给子门传 undefined）。 */
function passThrough() {
  const out = { strict: STRICT }
  const takes = [
    ['--map', 'mapPath'],
    ['--changed', 'changedFiles'],
    ['--runbook', 'runbookPath'],
    ['--rollback', 'rollbackPath'],
    ['--alert', 'alertPath'],
    ['--signoff', 'signoffPath'],
    ['--subject', 'subject'],
    ['--max-age-hours', 'maxAgeHours'],
  ]
  for (const [cliName, key] of takes) {
    const value = opt(cliName)
    if (value !== null && value !== undefined) {
      out[key] = key === 'changedFiles' ? String(value).split(',').map((s) => s.trim()).filter(Boolean) : value
    }
  }
  if (out.maxAgeHours !== undefined) out.maxAgeHours = Number(out.maxAgeHours)
  if (flag('--skip-help-run')) out.skipHelpRun = true
  return out
}

/**
 * 自检（阴性对照）：造一个**必然红**的仓库 + 一个**必然绿**的仓库，两个都要对。
 *
 * 为什么两个都要：
 *   只验"坏样本能红" ⇒ 门可能"永远红"，那也等于没门；
 *   只验"干净能绿" ⇒ 门可能"永远绿"，那更糟。
 */
async function selfTest() {
  const root = await mkdtemp(path.join(tmpdir(), 'esg-gate-all-'))
  const dirty = path.join(root, 'dirty')
  const clean = path.join(root, 'clean')
  try {
    // esg:self-begin reason=本门 --self-test 的故意坏样本夹具（真密钥形态 + 零断言测试），用于阴性对照，不是被审代码的真缺陷
    // 必然红：一个真硬编码密钥 + 一个零断言测试
    await mkdir(path.join(dirty, 'src'), { recursive: true })
    await mkdir(path.join(dirty, 'test'), { recursive: true })
    await writeFile(
      path.join(dirty, 'src', 'leak.js'),
      'export const API_KEY = "sk-proj-abcdefghijklmnopqrstuvwxyz0123"\n',
      'utf8',
    )
    await writeFile(path.join(dirty, 'test', 'zero.test.js'), "test('no assert', () => { doThing() })\n", 'utf8')
    // esg:self-end

    // 必然绿：干净代码 + 一个真断言的测试
    await mkdir(path.join(clean, 'src'), { recursive: true })
    await mkdir(path.join(clean, 'test'), { recursive: true })
    await writeFile(path.join(clean, 'src', 'ok.js'), 'export const add = (a, b) => a + b\n', 'utf8')
    await writeFile(
      path.join(clean, 'test', 'ok.test.js'),
      "import assert from 'node:assert/strict'\ntest('add', () => { assert.equal(add(1, 2), 3) })\n",
      'utf8',
    )

    // 只跑"确定性最强、不需要额外输入"的两门，避免 runbook/签字缺失把自检搞成 MANUAL
    const only = 'dangerous,assertions'

    const dirtyReport = await runAllGates({ root: dirty, only })
    const cleanReport = await runAllGates({ root: clean, only })

    const dirtyRed = dirtyReport.exitCode === EXIT.RED
    const cleanGreen = cleanReport.exitCode === EXIT.GREEN

    console.log('══ 收口汇总门 · 自检档（阴性对照）══')
    console.log('')
    console.log(`① 坏样本仓库（真密钥 + 零断言测试）⇒ 期望 RED(2)，实际 ${dirtyReport.status}(${dirtyReport.exitCode})`)
    for (const l of dirtyReport.lines) console.log(`   ${l.mark === 'fail' ? '✗' : l.mark === 'ok' ? '✓' : '·'} ${l.text}`)
    console.log('')
    console.log(`② 干净仓库（真断言测试）⇒ 期望 GREEN(0)，实际 ${cleanReport.status}(${cleanReport.exitCode})`)
    for (const l of cleanReport.lines) console.log(`   ${l.mark === 'fail' ? '✗' : l.mark === 'ok' ? '✓' : '·'} ${l.text}`)
    console.log('')

    // ③ 优先级：一道红 + 一道转人工 ⇒ 整体必须是红（不许被 MANUAL 掩盖）
    const mixed = await runAllGates({ root: dirty, only: 'dangerous,requirements' })
    const mixedRed = mixed.exitCode === EXIT.RED
    console.log(`③ 红 + 转人工混跑 ⇒ 期望 RED(2)（RED 优先于 MANUAL），实际 ${mixed.status}(${mixed.exitCode})`)
    console.log('')

    const ok = dirtyRed && cleanGreen && mixedRed
    console.log(ok
      ? `自检结论：✓ 坏样本判红(${dirtyReport.exitCode}) / 干净判绿(${cleanReport.exitCode}) / 优先级正确(${mixed.exitCode}) —— 汇总门有效`
      : `自检结论：✗ 自检失败（坏样本红=${dirtyRed} 干净绿=${cleanGreen} 优先级=${mixedRed}）—— 汇总门失效`)
    process.exit(ok ? EXIT.RED : EXIT.ERROR)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

async function main() {
  if (SELF_TEST) {
    await selfTest()
    return
  }

  const root = opt('--root') ?? opt('--repo-root') ?? opt('-r') ?? argv.find((a) => !a.startsWith('--'))
  if (root === undefined || root === null || root === '') {
    console.error('用法：node cli/gate-all.mjs <root> [--only a,b] [--skip c] [--strict] [--json]')
    console.error(`      可选的门 id：${ALL_GATE_IDS.join(' / ')}`)
    console.error('      node cli/gate-all.mjs --self-test')
    process.exit(EXIT.MANUAL)
  }

  try {
    const report = await runAllGates({
      root,
      only: opt('--only'),
      skip: opt('--skip'),
      ...passThrough(),
    })

    if (JSON_OUT) {
      console.log(JSON.stringify({
        ...report,
        rules: [...report.rules.values()],
      }, null, 2))
    } else {
      console.log(renderReport(report))
    }
    process.exit(report.exitCode)
  } catch (error) {
    // 参数错误（--only 里有未知 id 等）⇒ 转人工，不是"通过"
    const message = String(error?.message ?? error)
    const isUsage = /未知的门 id|筛选后没有任何门/.test(message)
    console.error(`${isUsage ? '参数错误' : '门自身故障'}：${message}`)
    process.exit(isUsage ? EXIT.MANUAL : EXIT.ERROR)
  }
}

main()
