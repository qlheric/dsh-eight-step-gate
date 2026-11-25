#!/usr/bin/env node
/**
 * gate-merge.mjs —— **合并前审查**（pre-merge gate）：分支 vs 主线的基线对比。
 *
 * 用法：
 *   node cli/gate-merge.mjs <项目根>                      # 自动解析主线（origin/master 等）
 *   node cli/gate-merge.mjs <项目根> --base origin/master
 *   node cli/gate-merge.mjs <项目根> --json
 *   node cli/gate-merge.mjs --self-test                   # 阴性对照
 *
 * 退出码：
 *   0 = 可合并（本次分支**没有新增** error）
 *   2 = 不可合并（有新增 error）
 *   3 = 判不了（取不到分支改动 / 导不出基线）
 *   4 = 自身故障
 */
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { runMergeReview } from '../lib/merge-review.js'

const EXIT = { GREEN: 0, RED: 2, MANUAL: 3, ERROR: 4 }
const argv = process.argv.slice(2)
const flag = (n) => argv.includes(n)
const opt = (n) => { const i = argv.indexOf(n); return i > -1 ? argv[i + 1] : null }

const SELF_TEST = flag('--self-test')
const JSON_OUT = flag('--json')

function sh(cmd, args, cwd) {
  return new Promise((resolve) => {
    const c = spawn(cmd, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    c.stdout?.on('data', (d) => { out += d })
    c.stderr?.on('data', () => {})
    c.on('close', (code) => resolve({ code, out }))
    c.on('error', () => resolve({ code: -1, out: '' }))
  })
}

/**
 * 自检（阴性对照）：
 *   ① 分支**新增**违规 ⇒ 必须不可合并（RED）
 *   ② 分支**没新增**（主线本来就有同样问题）⇒ 必须可合并（GREEN）
 *   ③ 分支**修好了**主线的问题 ⇒ 也必须可合并（GREEN）
 *   ④ 非 git 目录 ⇒ 判不了（MANUAL），不许当成"可合并"
 */
async function selfTest() {
  const base = await mkdtemp(path.join(tmpdir(), 'esg-merge-st-'))
  const repo = path.join(base, 'repo')
  const log = []
  try {
    await mkdir(repo, { recursive: true })
    if ((await sh('git', ['init', '-q'], repo)).code !== 0) {
      console.log('自检跳过：本机 git 不可用')
      process.exit(EXIT.ERROR)
    }
    await sh('git', ['config', 'user.email', 't@example.com'], repo)
    await sh('git', ['config', 'user.name', 't'], repo)
    await sh('git', ['checkout', '-q', '-b', 'main'], repo)

    // 主线里就有一个旧问题（裸变量当除数）
    await mkdir(path.join(repo, 'src'), { recursive: true })
    await writeFile(path.join(repo, 'src', 'legacy.js'), 'export const f = (a, b) => a / b\n', 'utf8')
    await sh('git', ['add', '-A'], repo)
    await sh('git', ['commit', '-q', '-m', 'main'], repo)
    // 让 origin/master 指向 main（模拟远程跟踪分支）
    await sh('git', ['update-ref', 'refs/remotes/origin/master', 'HEAD'], repo)
    await sh('git', ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/master'], repo)

    // ① 分支新增违规 ⇒ RED
    await sh('git', ['checkout', '-q', '-b', 'feat-bad'], repo)
    await writeFile(path.join(repo, 'src', 'newbad.js'), 'export const g = (x, y) => x / y\n', 'utf8')
    await sh('git', ['add', '-A'], repo)
    await sh('git', ['commit', '-q', '-m', 'add bad'], repo)
    const bad = await runMergeReview({ root: repo, only: 'edges' })

    // ② 分支只改了主线也已存在问题的那一行 ⇒ 不算新增 ⇒ GREEN
    await sh('git', ['checkout', '-q', 'main'], repo)
    await sh('git', ['checkout', '-q', '-b', 'feat-touch-old'], repo)
    await writeFile(path.join(repo, 'src', 'legacy.js'), 'export const f = (a, b) => a / b // touched\n', 'utf8')
    await sh('git', ['add', '-A'], repo)
    await sh('git', ['commit', '-q', '-m', 'touch old'], repo)
    const touchOld = await runMergeReview({ root: repo, only: 'edges' })

    // ③ 分支修好了主线的问题 ⇒ GREEN
    await sh('git', ['checkout', '-q', 'main'], repo)
    await sh('git', ['checkout', '-q', '-b', 'feat-fix'], repo)
    await writeFile(path.join(repo, 'src', 'legacy.js'), 'export const f = (a, b) => (b === 0 ? 0 : a / b)\n', 'utf8')
    await sh('git', ['add', '-A'], repo)
    await sh('git', ['commit', '-q', '-m', 'fix div'], repo)
    const fixed = await runMergeReview({ root: repo, only: 'edges' })

    // ④ 非 git ⇒ MANUAL
    const nogit = path.join(base, 'nogit')
    await mkdir(nogit, { recursive: true })
    await writeFile(path.join(nogit, 'a.js'), 'export const x = 1\n', 'utf8')
    const broken = await runMergeReview({ root: nogit, only: 'edges' })

    console.log('══ 合并前审查 · 自检档（阴性对照）══')
    console.log('')
    const ok1 = bad.status === 'RED' && bad.addedErrors > 0
    console.log(`  ${ok1 ? '✓' : '✗'} ① 分支新增违规 ⇒ 期望不可合并(RED)，实际 ${bad.status}（新增 ${bad.addedErrors}）`)
    const ok2 = touchOld.status === 'GREEN' && touchOld.addedErrors === 0
    console.log(`  ${ok2 ? '✓' : '✗'} ② 只碰了主线已有问题的行 ⇒ 期望可合并(GREEN)，实际 ${touchOld.status}（新增 ${touchOld.addedErrors}）`)
    const ok3 = fixed.status === 'GREEN' && fixed.fixedErrors > 0
    console.log(`  ${ok3 ? '✓' : '✗'} ③ 分支修好主线问题 ⇒ 期望可合并(GREEN)且报"修好 N"，实际 ${fixed.status}（修好 ${fixed.fixedErrors}）`)
    const ok4 = broken.status === 'MANUAL'
    console.log(`  ${ok4 ? '✓' : '✗'} ④ 非 git 目录 ⇒ 期望判不了(MANUAL)，实际 ${broken.status}`)

    const ok = ok1 && ok2 && ok3 && ok4
    console.log('')
    console.log(ok ? '自检结论：✓ 基线对比有效（只认新增 / 不冤枉旧债 / 修好要报）' : '自检结论：✗ 自检失败')
    process.exit(ok ? EXIT.RED : EXIT.ERROR)
  } finally {
    await rm(base, { recursive: true, force: true }).catch(() => {})
    void log
  }
}

async function main() {
  if (SELF_TEST) { await selfTest(); return }

  const root = opt('--root') ?? argv.find((a) => !a.startsWith('--'))
  if (root === null || root === undefined || root === '') {
    console.error('用法：node cli/gate-merge.mjs <项目根> [--base origin/master] [--json] [--self-test]')
    process.exit(EXIT.MANUAL)
  }

  try {
    const r = await runMergeReview({ root, base: opt('--base') ?? undefined })

    if (JSON_OUT) {
      console.log(JSON.stringify({
        status: r.status,
        exitCode: r.exitCode,
        ran: r.ran,
        reason: r.reason ?? null,
        base: r.base,
        fileCount: r.fileCount ?? 0,
        addedErrors: r.addedErrors ?? 0,
        fixedErrors: r.fixedErrors ?? 0,
        truncatedFixedCount: r.truncatedFixedCount ?? 0,
        comparison: r.comparison ?? null,
        baselineError: r.baselineError ?? null,
        elapsedMs: r.elapsedMs ?? null,
      }, null, 2))
      process.exit(r.exitCode ?? EXIT.MANUAL)
    }

    if (r.ran !== true) {
      console.log(`合并前审查未运行：${r.reason}`)
      process.exit(EXIT.MANUAL)
    }

    console.log('══ 合并前审查（分支 vs 主线 · 基线对比）══')
    console.log(`目标：${root}`)
    console.log(`合并目标：${r.base}`)
    console.log(`分支改动文件：${r.fileCount} 个（其中删除 ${r.changed?.deleted?.length ?? 0} 个不计入审查）`)
    console.log('')

    if (r.baselineError !== null) {
      console.log(`✗ 导不出主线基线：${r.baselineError}`)
      console.log('⇒ 无法做基线对比，判「转人工」（不做对比的合并前审查会混入旧债，不可用）')
      console.log('未覆盖 — 复查')
      process.exit(EXIT.MANUAL)
    }

    console.log('── 对比账 ──')
    console.log(`  主线基线 error：${r.currentReport.findings.filter((f) => f.severity === 'error').length - r.addedErrors + r.fixedErrors} 条`)
    console.log(`  本次分支 error：${r.currentReport.findings.filter((f) => f.severity === 'error').length} 条`)
    console.log(`  **新增**（要你负责）：${r.addedErrors} 条`)
    console.log(`  **真修好**（代码还在，问题没了）：${r.fixedErrors} 条`)
    if ((r.truncatedFixedCount ?? 0) > 0) {
      console.log(`  ⚠ **问题消失但不算修好**：${r.truncatedFixedCount} 条 —— 那些文件在分支上被大幅删减（削成 TODO）`)
    }
    console.log('')

    if (r.addedErrors > 0) {
      console.log('── 本次新增的问题（逐条）──')
      for (const item of r.comparison.added) {
        console.log(`  ✗ ${item.ruleId}  ${item.path}  ×${item.count}`)
      }
      console.log('')
      console.log('── 修复方案 ──')
      const remediations = new Map()
      for (const f of r.currentReport.findings) {
        if (f.severity === 'error' && typeof f.remediation === 'string' && !remediations.has(f.ruleId)) {
          remediations.set(f.ruleId, f.remediation)
        }
      }
      for (const item of r.comparison.added) {
        const advice = remediations.get(item.ruleId) ?? '（该规则未提供处置口径，请人工判断）'
        console.log(`  ${item.ruleId}：${advice}`)
      }
      console.log('')
    }

    if (r.fixedErrors > 0) {
      console.log('── 本次**真修好**的旧问题（正向）──')
      for (const item of (r.realFixed ?? [])) {
        console.log(`  ✓ ${item.ruleId}  ${item.path}  ×${item.count}`)
      }
      console.log('')
    }

    if ((r.truncatedFixed ?? []).length > 0) {
      console.log('── ⚠ 问题消失，但**不是修好**（文件被大幅删减）──')
      for (const item of r.truncatedFixed) {
        console.log(`  ⚠ ${item.ruleId}  ${item.path}  ×${item.count}`)
        console.log(`     ${item.reason}`)
      }
      console.log('')
      console.log('  ⇒ 这些不是你的功劳，也不是缺陷：是"功能还没写"。等实现写回来，问题会重新出现。')
      console.log('')
    }

    console.log('── 未评估项 ──')
    console.log('  【明确不覆盖】分支新增的文件在主线不存在 ⇒ 其问题全部算「新增」（新代码新责任，符合预期）')
    console.log('  【明确不覆盖】跨文件数据流 / 运行时行为 / 需求覆盖（第①步要需求映射表）/ 签字（第⑧步）')
    console.log('  【口径】对比按「规则号 + 文件」计数，**不按行号** —— 行号一挪会全判成新增')
    console.log('')

    if (r.status === 'GREEN') {
      const parts = ['本次分支没有新增 error']
      if (r.fixedErrors > 0) parts.push(`真修好 ${r.fixedErrors} 个旧问题`)
      if ((r.truncatedFixedCount ?? 0) > 0) parts.push(`${r.truncatedFixedCount} 条因文件被删减而消失（不算修好）`)
      console.log(`✓ 可合并 —— ${parts.join('；')}`)
      console.log('未覆盖 — 复查')
      process.exit(EXIT.GREEN)
    }
    console.log(`✗ 不可合并 —— 新增 ${r.addedErrors} 条 error（先按上面的修复方案处理）`)
    console.log('未覆盖 — 复查')
    process.exit(EXIT.RED)
  } catch (error) {
    console.error(`合并前审查自身故障：${String(error?.message ?? error)}`)
    process.exit(EXIT.ERROR)
  }
}

main()
