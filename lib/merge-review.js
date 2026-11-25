/**
 * merge-review —— **合并前审查**（pre-merge gate）：分支 vs 主线的**基线对比**。
 *
 * 为什么必须做基线对比（2026-11-26 实测 chain-cloud）：
 *   master 基线：edges 4 error / dangerous 3 error
 *   day02 分支：edges 1 error / dangerous 1 error
 *   ⇒ 分支**比主线干净**（修好了 5 个旧债）。
 *   若不做对比、直接报"你分支有 1 个 error"，会让人以为是自己引入的 ——
 *   **那种报告会让人去修不属于他的代码**（本会话已踩过一次：差点让人去改已兜底的 shardTotal）。
 *
 * 设计（**零写入被审项目**）：
 *   1. 取 `git diff <base>...HEAD` 改动清单（`collectChangedFiles({scope:'branch'})`）
 *   2. 把**主线的同一批文件**导出到系统临时目录（`git archive`，只读操作）
 *   3. 两侧各跑一遍门（只跑改动文件）⇒ 得到「基线问题集」与「当前问题集」
 *   4. 按 **规则号 + 文件** 比计数（**不按行号** —— 代码一挪行号就全变，会全判成"新增"）
 *   5. 结论：新增 error = 0 ⇒ 可合并；否则不可合并 + 逐条修复方案
 *
 * 明确不覆盖：
 *   · 分支上的**新文件**在基线里不存在 ⇒ 它的问题全部算"新增"（这是对的，新代码新责任）
 *   · 跨文件数据流 / 运行时行为 / 需求覆盖（第①步要需求映射表）/ 签字（第⑧步）
 */

import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { collectChangedFiles } from './diff-scope.js'
import { runAllGates } from './gate-all.js'
import { EXIT } from './contract.js'

/** 合并前默认跑的门：只跑"能对单文件下判断"的代码层三门。 */
export const MERGE_GATE_IDS = Object.freeze(['edges', 'dangerous', 'assertions'])

function run(cmd, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { windowsHide: true, ...options })
    const out = []
    const err = []
    child.stdout?.on('data', (d) => out.push(d))
    child.stderr?.on('data', (d) => err.push(d))
    child.on('error', reject)
    child.on('close', (code) => {
      if (code === 0) return resolve(Buffer.concat(out))
      reject(new Error(`${cmd} ${args.join(' ')} 退出码 ${code}: ${Buffer.concat(err).toString('utf8').trim().slice(0, 200)}`))
    })
  })
}

/**
 * 把指定 ref 的整棵树导出到临时目录（只读操作，不碰被审项目）。
 *
 * 优先 `git archive` + `tar`（一次调用、快）；`tar` 不可用就退回**逐文件 `git show`**。
 *
 * @param {{root: string, base: string, destDir: string}} options
 * @returns {Promise<{ok: boolean, method: string, reason?: string}>}
 */
export async function exportBaseline(options) {
  const { root, base, destDir } = options
  await mkdir(destDir, { recursive: true })

  // ── 方案 A：git archive | tar -x ──────────────────────────────────────
  try {
    const tarPath = path.join(destDir, '..', `baseline-${Date.now()}.tar`)
    await run('git', ['archive', '--format=tar', `--output=${tarPath}`, base], { cwd: root })
    await run('tar', ['-xf', tarPath, '-C', destDir])
    await rm(tarPath, { force: true }).catch(() => {})
    return { ok: true, method: 'git-archive' }
  } catch (errorA) {
    // ── 方案 B：逐文件 git show ────────────────────────────────────────
    try {
      const list = await run('git', ['ls-tree', '-r', '--name-only', base], { cwd: root })
      const paths = list.toString('utf8').split('\n').map((s) => s.trim()).filter(Boolean)
      for (const rel of paths) {
        try {
          const buf = await run('git', ['show', `${base}:${rel}`], { cwd: root })
          const target = path.join(destDir, ...rel.split('/'))
          await mkdir(path.dirname(target), { recursive: true })
          await writeFile(target, buf)
        } catch { /* 单文件取不到就跳过 */ }
      }
      return { ok: true, method: 'git-show', files: paths.length }
    } catch (errorB) {
      return {
        ok: false,
        method: 'none',
        reason: `导不出基线（archive: ${String(errorA?.message ?? errorA).slice(0, 80)}；show: ${String(errorB?.message ?? errorB).slice(0, 80)}）`,
      }
    }
  }
}

/**
 * 把一份门报告的 findings 压成「规则号|文件 → 条数」的计数表。
 *
 * 为什么用 `规则号+文件` 而不是 `规则号+行号`：
 *   代码一行挪动，行号全变 ⇒ 按行号比会把**所有旧问题**都判成"新增"，
 *   等于这份报告彻底失效。按文件级计数虽然粗，但**方向不会错**。
 *
 * @param {Array<object>} findings
 * @param {'error'|'warn'|'all'} [severity='all']
 * @returns {Map<string, number>}
 */
/**
 * 这个文件在分支上是否**被大幅删减**（削成 TODO / 清空实现）。
 *
 * 为什么必须判（2026-11-26 实测 chain-cloud/day02）：
 *   `DispatchJob.java` 在主线有完整实现（含 4 处除法），day02 把它整份削成 `//TODO 待实现`
 *   ⇒ 基线对比看到"问题数变少" ⇒ 误判成**"修好 3 个问题"**。
 *   而这项目的形态正是"摘出模块准备自己重写" ⇒ 大量文件会被削成 TODO
 *   ⇒ 报告会一直在给你假的"正向信号"。
 *
 * **"问题消失"不等于"问题修好"** —— 代码被删掉时，问题只是不存在了，没有修。
 *
 * @param {string} baselineText 主线版本内容（取不到传 null）
 * @param {string} currentText 分支版本内容（取不到传 null）
 * @returns {{truncated: boolean, baselineLines: number, currentLines: number, reason: string|null}}
 */
export function detectTruncation(baselineText, currentText) {
  const countLines = (s) => (typeof s === "string" ? s.split("\n").filter((l) => l.trim() !== "").length : 0)
  const baseLines = countLines(baselineText)
  const curLines = countLines(currentText)
  if (baseLines < 20) return { truncated: false, baselineLines: baseLines, currentLines: curLines, reason: null }
  // 有效行掉到基线的一半以下 ⇒ 判"大幅删减"
  if (curLines < baseLines / 2) {
    return {
      truncated: true,
      baselineLines: baseLines,
      currentLines: curLines,
      reason: `有效行 ${baseLines} → ${curLines}（减少 ${Math.round((1 - curLines / baseLines) * 100)}%）—— **问题消失是因为代码被删了，不等于修好**`,
    }
  }
  return { truncated: false, baselineLines: baseLines, currentLines: curLines, reason: null }
}
export function countFindings(findings, severity = 'all') {
  const map = new Map()
  for (const f of findings ?? []) {
    if (severity !== 'all' && f.severity !== severity) continue
    const key = `${f.ruleId}|${f.path}`
    map.set(key, (map.get(key) ?? 0) + 1)
  }
  return map
}

/**
 * 对比基线问题集与当前问题集。
 *
 * @param {Map<string, number>} baselineCounts
 * @param {Map<string, number>} currentCounts
 * @returns {{added: Array<{ruleId:string, path:string, count:number}>, fixed: Array<{ruleId:string, path:string, count:number}>, unchanged: number}}
 */
export function compareFindings(baselineCounts, currentCounts) {
  const added = []
  const fixed = []
  let unchanged = 0
  for (const [key, count] of currentCounts) {
    const baseCount = baselineCounts.get(key) ?? 0
    const [ruleId, filePath] = key.split('|')
    if (count > baseCount) added.push({ ruleId, path: filePath, count: count - baseCount })
    else if (count === baseCount) unchanged += 1
  }
  for (const [key, count] of baselineCounts) {
    const currentCount = currentCounts.get(key) ?? 0
    if (count > currentCount) {
      const [ruleId, filePath] = key.split('|')
      fixed.push({ ruleId, path: filePath, count: count - currentCount })
    }
  }
  return { added, fixed, unchanged }
}

/**
 * 跑一次**合并前审查**。
 *
 * @param {object} options
 * @param {string} options.root 项目根
 * @param {string} [options.base] 合并目标（省略则自动解析 origin/master 等）
 * @param {string[]} [options.only] 覆盖默认三门
 * @param {boolean} [options.keepTemp] 保留临时基线目录（排障用）
 * @returns {Promise<object>}
 */
export async function runMergeReview(options = {}) {
  const root = options.root
  const startedAt = Date.now()

  // ── 1. 取改动清单（base 由 diff-scope 的 defaultBranch 解析）──────────
  const changed = await collectChangedFiles({ root, scope: 'branch', maxFiles: options.maxScanChangedFiles ?? 20_000 })
  if (!changed.ok) {
    // 早退必须带 status/exitCode —— 否则调用方拿到 undefined，会被误读成"可合并"
    return {
      ok: false,
      ran: false,
      status: 'MANUAL',
      exitCode: EXIT.MANUAL,
      reason: changed.reason ?? '取不到分支改动清单',
      changed,
    }
  }

  const files = changed.files.filter((f) => f !== '')
  if (files.length === 0) {
    return {
      ok: true,
      ran: false,
      status: 'MANUAL',
      exitCode: EXIT.MANUAL,
      reason: changed.deleted.length > 0
        ? `分支相对主线只有删除（${changed.deleted.length} 个），没有新增/修改的可审内容`
        : '分支相对主线没有改动',
      changed,
    }
  }

  // 兼容 `only` 传数组或 'edges,dangerous' 字符串
  const onlyList = Array.isArray(options.only)
    ? options.only
    : String(options.only ?? '').split(',').map((s) => s.trim()).filter(Boolean)
  const only = (onlyList.length > 0 ? onlyList : MERGE_GATE_IDS).join(',')

  // ── 2. 当前分支侧 ─────────────────────────────────────────────────────
  const currentReport = await runAllGates({ root, only, onlyPaths: files })

  // ── 3. 基线侧（导出主线到临时目录）───────────────────────────────────
  const tempRoot = await mkdtemp(path.join(tmpdir(), 'esg-merge-base-'))
  let baselineReport = null
  let baselineError = null
  try {
    const exported = await exportBaseline({ root, base: options.base ?? 'origin/HEAD', destDir: tempRoot })
    if (!exported.ok) {
      baselineError = exported.reason
    } else {
      // 只跑"基线里确实存在"的文件（分支新增的文件在基线里没有 ⇒ 全部算新增）
      const { stat } = await import('node:fs/promises')
      const exist = []
      for (const rel of files) {
        try {
          const info = await stat(path.join(tempRoot, ...rel.split('/')))
          if (info.isFile()) exist.push(rel)
        } catch { /* 基线没有这个文件 */ }
      }
      baselineReport = exist.length === 0
        ? null
        : await runAllGates({ root: tempRoot, only, onlyPaths: exist })
      baselineReport = baselineReport ?? null
    }
  } catch (error) {
    baselineError = String(error?.message ?? error).slice(0, 200)
  } finally {
    if (options.keepTemp !== true) await rm(tempRoot, { recursive: true, force: true }).catch(() => {})
  }

  // ── 4. 对比（按规则号+文件计数）───────────────────────────────────────
  const currentFindings = Array.isArray(currentReport.findings) ? currentReport.findings : []
  const baselineFindings = Array.isArray(baselineReport?.findings) ? baselineReport.findings : []

  const curErr = countFindings(currentFindings, 'error')
  const baseErr = countFindings(baselineFindings, 'error')
  const comparison = compareFindings(baseErr, curErr)

  // ★ 2026-11-26：把"因为代码被删所以问题消失"从"修好"里剔出来
  const truncatedFixed = []
  const realFixed = []
  if (comparison.fixed.length > 0) {
    const { readFile } = await import('node:fs/promises')
    const cache = new Map()
    for (const item of comparison.fixed) {
      let baseText = cache.get(item.path)
      if (baseText === undefined) {
        try {
          baseText = (await run('git', ['show', `${options.base ?? 'origin/HEAD'}:${item.path}`], { cwd: root })).toString('utf8')
        } catch { baseText = null }
        cache.set(item.path, baseText)
      }
      let curText = null
      try { curText = await readFile(path.join(root, ...item.path.split('/')), 'utf8') } catch { curText = null }
      const trunc = detectTruncation(baseText, curText)
      if (trunc.truncated) truncatedFixed.push({ ...item, ...trunc })
      else realFixed.push(item)
    }
  }
  const addedErrors = comparison.added.reduce((s, x) => s + x.count, 0)
  const fixedErrors = realFixed.reduce((s, x) => s + x.count, 0)
  const truncatedFixedCount = truncatedFixed.reduce((s, x) => s + x.count, 0)

  // ── 5. 结论 ───────────────────────────────────────────────────────────
  const status = baselineError !== null
    ? 'MANUAL'
    : (addedErrors > 0 ? 'RED' : 'GREEN')
  const exitCode = status === 'RED' ? EXIT.RED : (status === 'GREEN' ? EXIT.GREEN : EXIT.MANUAL)

  return {
    ok: baselineError === null,
    ran: true,
    status,
    exitCode,
    base: options.base ?? '(自动解析)',
    changed,
    fileCount: files.length,
    addedErrors,
    fixedErrors,
    truncatedFixed,
    truncatedFixedCount,
    realFixed,
    comparison,
    currentReport,
    baselineReport,
    baselineError,
    elapsedMs: Date.now() - startedAt,
  }
}
