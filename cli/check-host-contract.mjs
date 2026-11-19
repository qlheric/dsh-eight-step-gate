#!/usr/bin/env node
/**
 * check-host-contract.mjs —— 宿主演进契约的静态门（只读）。
 *
 * 用法：
 *   node cli/check-host-contract.mjs <目录> [--json] [--strict] [--self-test]
 *
 * 查什么（2026-11-20 真事故的直接产物）：
 *   HC-01 inject/followup 传数组字面量 ⇒ 会话被写成 inserted:[[…]] ⇒ **永久打不开**
 *   HC-02 source.kind 裸 'plugin'（退役形制）
 *   HC-03 source 仍带 plugin 字段（新形制已并进 kind）
 *   HC-04 inject 实参缺 role/id
 *   HC-05 有写会话调用但无形状自检（候选）
 *
 * 退出码：0=绿 / 2=红 / 3=转人工（无可审文件）/ 4=自身故障
 */
import { readFileSync } from 'node:fs'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { checkFileText, HOST_CONTRACT_RULE_IDS, RULE_TITLES, scanRoot } from '../lib/host-contract-check.js'

const EXIT = { GREEN: 0, RED: 2, MANUAL: 3, ERROR: 4 }
const argv = process.argv.slice(2)
const flag = (n) => argv.includes(n)
const opt = (n) => { const i = argv.indexOf(n); return i > -1 ? argv[i + 1] : null }

const SELF_TEST = flag('--self-test')
const JSON_OUT = flag('--json')
const STRICT = flag('--strict')

/**
 * 自检样本**不写在源码里**，放在 JSON 夹具里。
 *
 * 为什么：本门扫 `.js/.mjs/.cjs`，坏样本若以源码形式存在于本文件，
 * 门扫自己时就会把夹具判成违规（假红）—— 同一类坑在断言探针/危险模式门上已踩过两次（F5/F8）。
 * 所以样本放 `lib/fixtures/host-contract-samples.json`（非源码扩展名，不进扫描面；且 `lib/**` 会被发布）。
 */
function loadSamples() {
  const here = path.dirname(fileURLToPath(import.meta.url))
  // ★ 夹具必须放在**会被发布**的目录里（package.json 的 `files` 含 `lib/**`，不含 `test/`）。
  //   2026-11-20 踩过：放在 test/fixtures 时，源码仓自检通过、**已装副本自检直接 ENOENT 退出 1**
  //   —— "本地绿、装完坏"，正是最该防的那类发布缺陷。
  const file = path.join(here, "..", "lib", "fixtures", "host-contract-samples.json")
  const parsed = JSON.parse(readFileSync(file, "utf8"))
  return { bad: parsed.bad, good: parsed.good }
}
async function selfTest() {
  const base = await mkdtemp(path.join(tmpdir(), 'esg-hc-'))
  try {
    const bad = path.join(base, 'bad')
    await mkdir(bad, { recursive: true })
    const samples = loadSamples()
    for (const s of samples.bad) await writeFile(path.join(bad, s.name), s.text, 'utf8')

    const good = path.join(base, 'good')
    await mkdir(good, { recursive: true })
    await writeFile(path.join(good, 'ok.mjs'), samples.good, 'utf8')

    const badScan = await scanRoot(bad)
    const goodScan = await scanRoot(good)

    console.log('══ 宿主演进契约门 · 自检档（阴性对照）══')
    console.log('')
    let allOk = true
    for (const s of samples.bad) {
      const hit = badScan.hits.some((h) => h.path === s.name && h.ruleId === s.expect)
      console.log(`  ${hit ? '✓' : '✗'} ${s.name} ⇒ 期望命中 ${s.expect}，实际 ${hit ? '命中' : '未命中'}`)
      if (!hit) allOk = false
    }
    const goodHits = goodScan.hits.filter((h) => h.severity === 'error')
    const goodOk = goodHits.length === 0
    console.log(`  ${goodOk ? '✓' : '✗'} 干净样本 ⇒ 期望 0 条 error，实际 ${goodHits.length} 条`)
    if (!goodOk) allOk = false

    console.log('')
    console.log(allOk ? '自检结论：✓ 四种坏形态都能被抓、干净样本不误报 —— 契约门有效' : '自检结论：✗ 自检失败')
    process.exit(allOk ? EXIT.RED : EXIT.ERROR)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
}

async function main() {
  if (SELF_TEST) { await selfTest(); return }

  const root = opt('--root') ?? argv.find((a) => !a.startsWith('--'))
  if (!root) {
    console.error('用法：node cli/check-host-contract.mjs <目录> [--json] [--strict] [--self-test]')
    process.exit(EXIT.MANUAL)
  }

  try {
    const scan = await scanRoot(root)
    const errors = scan.hits.filter((h) => h.severity === 'error')
    const warns = scan.hits.filter((h) => h.severity === 'warn')

    // ★ fail-closed 两条守卫（2026-11-20 真踩过假绿）：
    //   ① 可审文件 0 个 ⇒ 判不了，绝不许 GREEN（F2 的同一个教训）
    //   ② 有读取/解析失败 ⇒ 必须披露，且当"未审"处理
    if (scan.files.length === 0) {
      const detail = (scan.skipped.readErrors ?? []).slice(0, 5).join("; ")
      console.log("✗ 可审对象为 0 —— 本门判不了，判「转人工」而不是通过")
      if (detail !== "") console.log(`  读取/解析失败：${detail}`)
      console.log("未覆盖 — 复查")
      process.exit(EXIT.MANUAL)
    }

    if (JSON_OUT) {
      console.log(JSON.stringify({
        root,
        scannable: scan.files.length,
        errorCount: errors.length,
        warnCount: warns.length,
        strict: STRICT,
        hits: scan.hits,
        skipped: scan.skipped,
        rules: HOST_CONTRACT_RULE_IDS.map((id) => ({ id, title: RULE_TITLES[id] })),
      }, null, 2))
      process.exit(errors.length > 0 ? EXIT.RED : EXIT.GREEN)
    }

    console.log('══ 宿主演进契约门（只读）══')
    console.log(`目标：${root}`)
    console.log(`可审文件：${scan.files.length} 个${scan.skipped.large ? `（另有 ${scan.skipped.large} 个过大跳过）` : ''}`)
    console.log('')

    for (const h of scan.hits) {
      const mark = h.severity === 'error' ? '✗' : '!'
      console.log(`${mark} ${h.ruleId} ${h.path}:${h.line}  ${h.evidence}`)
    }
    if (scan.hits.length === 0) console.log('（无命中）')

    console.log('')
    console.log('── 规则账 ──')
    for (const id of HOST_CONTRACT_RULE_IDS) {
      const n = scan.hits.filter((h) => h.ruleId === id).length
      console.log(`  ${id} ${n > 0 ? `命中 ${n}` : '未命中'}  ${RULE_TITLES[id]}`)
    }

    console.log('')
    console.log('── 覆盖账 ──')
    console.log(`  可审 ${scan.files.length} / 已审 ${scan.files.length} / 跳过 ${scan.skipped.ext + scan.skipped.large + scan.skipped.read}`)
    if ((scan.skipped.readErrors ?? []).length > 0) {
      console.log(`  ⚠ 读取/解析失败 ${scan.skipped.readErrors.length} 个（按未审计）`)
      for (const err of scan.skipped.readErrors.slice(0, 5)) console.log(`    · ${err}`)
    }

    console.log('')
    console.log('── 未评估项 ──')
    console.log('  【明确不覆盖】跨行消息对象的字段完整性（逐行判据不猜跨行结构）⇒ 靠运行时形状自检兜底')
    console.log('  【明确不覆盖】inject 实参来自变量（非字面量）时，无法静态确认形状 ⇒ 需运行时自检')
    console.log('  【模型 advisory，非确定性门】某个 inject 调用点"该不该存在"属人判')
    console.log('')

    if (errors.length > 0) {
      console.log(`✗ RED —— ${errors.length} 条契约违规（这些写法会让会话写坏或写不进去）`)
      console.log('未覆盖 — 复查')
      process.exit(EXIT.RED)
    }
    if (warns.length > 0 && STRICT) {
      console.log(`✗ RED（--strict）—— ${warns.length} 条候选`)
      process.exit(EXIT.RED)
    }
    console.log(`✓ GREEN —— 无契约违规${warns.length > 0 ? `；另有 ${warns.length} 条候选（不改变红绿）` : ''}`)
    console.log('未覆盖 — 复查')
    process.exit(EXIT.GREEN)
  } catch (error) {
    console.error(`契约门自身故障：${String(error?.message ?? error)}`)
    process.exit(EXIT.ERROR)
  }
}

main()
