/**
 * gate-all —— 六道门的**收口汇总门**（一条命令跑完，任一红即整体红）。
 *
 * 存在的理由（本文件最重要的一句）：
 *   门造好了没人每次都跑，等于没有门。六道门分开跑 ⇒ 人一定会漏跑。
 *
 * 判据纪律（与其它六门完全一致，不搞例外）：
 *   1. **逐行清单**：每道门一行结果（`✓ ok` / `✗ fail` / `⚠ manual` / `✗ error`），禁只报汇总句。
 *   2. **覆盖账**：六道门里跑了几道 / 跳了几道 / 为什么跳。
 *   3. **退出码语义唯一**：见 AGGREGATE_PRECEDENCE。
 *   4. **门自己炸了要看得见**：任一门抛异常 ⇒ 记 ERROR 并让整体按 ERROR 处理，不许被别的结果掩盖。
 *   5. **可审为 0 ⇒ 转人工**（六门各自的 finalize 已保证；本门再把"整体可审 0"也兜住）。
 *   6. **0 findings 必须显式写「未覆盖 — 复查」**。
 *   7. **只读**：本门只调其它门，自己不写任何文件。
 *
 * 优先级（谁赢）：
 *   ERROR(4) > RED(2) > MANUAL(3) > GREEN(0)
 *   为什么 ERROR 最高：门自身故障意味着"这一门根本没验"，它比"验出问题"更该被看见，
 *   否则一条 RED 会掩盖掉"另外几门其实根本没跑起来"。
 *   为什么 RED 高于 MANUAL：RED 是**确定的**问题（必须修），MANUAL 是**不确定**；
 *   有确定问题就先处理确定问题，同时把 MANUAL 的清单原样列出来。
 */

import {
  EXIT, EXIT_MEANING, NOT_COVERED_LINE, bumpRule, createReport, fail, finalize,
  gap, line, markError, note, skip, warn,
} from './contract.js'

import { runDangerousPatterns } from './dangerous-patterns.js'
import { runAssertionProbe } from './assertion-probe.js'
import { runRequirementCoverage } from './requirement-coverage.js'
import { runEdgeConditions } from './edge-conditions.js'
import { runObservabilityRollback } from './observability-rollback.js'
import { runSignoff } from './signoff.js'

/**
 * 六道门的注册表：id、第几步、给人看的名字、怎么跑。
 *
 * `needs` 记录"这道门需要哪些输入才**判得了**"——用于在汇总报告里解释
 * 为什么某门是 MANUAL（而不是让人去猜）。
 */
export const GATE_REGISTRY = Object.freeze([
  {
    id: 'requirements',
    step: 1,
    title: '需求覆盖账',
    needs: ['--map（需求映射表 JSON）'],
    run: (o) => runRequirementCoverage({
      root: o.root,
      mapPath: o.mapPath,
      map: o.map,
      verifyTestIds: o.verifyTestIds,
      strict: o.strict,
    }),
  },
  {
    id: 'edges',
    step: 2,
    title: '边界条件',
    needs: [],
    run: (o) => runEdgeConditions({ root: o.root, strict: o.strict, externalCommands: o.externalCommands, onlyPaths: o.onlyPaths }),
  },
  {
    id: 'dangerous',
    step: 3,
    title: '危险模式',
    needs: [],
    run: (o) => runDangerousPatterns({ root: o.root, strict: o.strict, onlyPaths: o.onlyPaths }),
  },
  {
    id: 'assertions',
    step: 6,
    title: '假测试断言探针',
    needs: [],
    run: (o) => runAssertionProbe({ root: o.root, changedFiles: o.changedFiles, baseline: o.baseline, strict: o.strict, onlyPaths: o.onlyPaths }),
  },
  {
    id: 'observability',
    step: 7,
    title: '监控回滚存在性',
    needs: ['runbook / 回滚脚本 / 告警规则文件'],
    run: (o) => runObservabilityRollback({
      root: o.root,
      runbookPath: o.runbookPath,
      rollbackPath: o.rollbackPath,
      alertPath: o.alertPath,
      skipHelpRun: o.skipHelpRun,
      strict: o.strict,
    }),
  },
  {
    id: 'signoff',
    step: 8,
    title: '签字',
    needs: ['签字记录文件'],
    run: (o) => runSignoff({
      root: o.root,
      signoffPath: o.signoffPath,
      subject: o.subject,
      subjects: o.subjects,
      maxAgeHours: o.maxAgeHours,
      strict: o.strict,
    }),
  },
])

export const ALL_GATE_IDS = Object.freeze(GATE_REGISTRY.map((g) => g.id))

/** 解析 `--only a,b` / `--skip c`。非法 id ⇒ 抛错（不静默忽略）。 */
export function selectGates({ only, skip: skipIds } = {}) {
  const parse = (value, label) => {
    if (value === undefined || value === null || String(value).trim() === '') return null
    const ids = String(value).split(',').map((s) => s.trim()).filter((s) => s !== '')
    for (const id of ids) {
      if (!ALL_GATE_IDS.includes(id)) {
        throw new Error(`${label} 里有未知的门 id "${id}" —— 可选：${ALL_GATE_IDS.join(' / ')}`)
      }
    }
    return ids
  }
  const onlyIds = parse(only, '--only')
  const skipList = parse(skipIds, '--skip') ?? []

  let selected = onlyIds === null ? [...ALL_GATE_IDS] : onlyIds
  selected = selected.filter((id) => !skipList.includes(id))
  if (selected.length === 0) {
    throw new Error('筛选后没有任何门要跑（--only / --skip 把所有门都排除了）—— 什么都没审不算通过')
  }
  return selected
}

/**
 * 整体结论的优先级（数字越大越"该被看见"）。
 * 用于从六门结果里算出整体 status/exitCode。
 */
const AGGREGATE_PRECEDENCE = Object.freeze({
  GREEN: 0,
  MANUAL: 1,
  RED: 2,
  ERROR: 3,
})

/**
 * 从各门结果里挑出"最该被看见"的那一个（优先级：ERROR > RED > MANUAL > GREEN）。
 *
 * 抽成纯函数是为了**能被直接测**：门本身很稳（垃圾输入一律降级成 MANUAL、不抛异常），
 * 所以 ERROR 分支在集成测试里几乎构造不出来；但优先级搞错会让 RED 掩盖"某门根本没跑"，
 * 这种缺陷必须能被单测钉住。
 *
 * @param {Array<{status: string}>} results 至少一条
 * @returns {{status: string}} 最严重的那条
 */
export function pickOverall(results) {
  if (!Array.isArray(results) || results.length === 0) {
    throw new Error('pickOverall 需要至少一条结果')
  }
  return results.reduce(
    (acc, r) => ((AGGREGATE_PRECEDENCE[r?.status] ?? AGGREGATE_PRECEDENCE.ERROR) > (AGGREGATE_PRECEDENCE[acc.status] ?? 0) ? r : acc),
    results[0],
  )
}

const GATE_MARK = Object.freeze({
  GREEN: 'ok',
  RED: 'fail',
  MANUAL: 'manual',
  ERROR: 'error',
})

/**
 * 跑完选中的门并汇总。
 *
 * @param {object} options
 * @param {string} options.root 被审项目根目录
 * @param {string} [options.only] 只跑这些门（逗号分隔 id）
 * @param {string} [options.skip] 跳过这些门（逗号分隔 id）
 * @param {boolean} [options.strict]
 * @returns {Promise<object>} 汇总报告（形状与其它门一致，可直接 renderReport / toResult）
 */
export async function runAllGates(options = {}) {
  const root = options.root
  const selectedIds = selectGates(options)

  const report = createReport({
    gateId: 'gate-all',
    step: 0,
    title: '八步质量门 · 收口汇总（一条命令跑完六门，任一红即整体红）',
    root,
    command: 'node cli/gate-all.mjs <root> [--only a,b] [--skip c] [--strict] [--json]',
  })

  note(report, `本次要跑 ${selectedIds.length} 道门：${selectedIds.join(' / ')}`)
  const skipped = ALL_GATE_IDS.filter((id) => !selectedIds.includes(id))
  if (skipped.length > 0) {
    note(report, `未纳入本次：${skipped.join(' / ')}（被 --only / --skip 排除）`)
  }

  const results = []
  for (const gate of GATE_REGISTRY) {
    if (!selectedIds.includes(gate.id)) {
      bumpRule(report, `GATE-${gate.id}`)
      skip(report, `gate:${gate.id}`, `被 --only / --skip 排除（未纳入本次汇总）`)
      line(report, 'skip', `${gate.title} —— 未纳入本次`, { path: `gate:${gate.id}` })
      continue
    }

    let result
    try {
      result = await gate.run(options)
    } catch (error) {
      // ★ 门自己炸了：必须记成 ERROR（不许当成 GREEN/RED 混过去）
      result = markError(createReport({
        gateId: gate.id,
        step: gate.step,
        title: gate.title,
        root,
        command: 'gate-all',
      }), `门内部异常：${String(error?.message ?? error)}`)
    }

    const status = result?.status ?? 'ERROR'
    const exitCode = result?.exitCode
    results.push({ gate, result, status, exitCode })

    bumpRule(report, `GATE-${gate.id}`)

    const counts = summarizeCounts(result)
    const mark = GATE_MARK[status] ?? 'error'
    line(report, mark,
      `${gate.title}（第${gate.step}步）⇒ ${status} exit=${exitCode}；` +
      `可审 ${result?.coverage?.scannable ?? 0} / 已审 ${result?.coverage?.audited ?? 0}；` +
      `error ${counts.errors} / warn ${counts.warns}`,
      { path: `gate:${gate.id}`, ruleId: `GATE-${gate.id}` })

    // 把子门的结论原样带上（不许只留一个状态码，人要能追到明细）
    if (result?.verdict) note(report, `${gate.id} 结论：${result.verdict}`)

    // 子门是红/转人工/故障 ⇒ 把它的发现逐条列进汇总（这是"底层可追"的关键）
    for (const f of result?.findings ?? []) {
      if (f.severity === 'error') {
        fail(report, {
          ruleId: `${gate.id}:${f.ruleId ?? 'FINDING'}`,
          path: f.path ?? '(unknown)',
          line: f.line,
          message: f.message ?? '',
        })
      } else {
        warn(report, {
          ruleId: `${gate.id}:${f.ruleId ?? 'FINDING'}`,
          path: f.path ?? '(unknown)',
          line: f.line,
          message: f.message ?? '',
        })
      }
    }

    // 子门声明"未评估"的项，汇总里也要留痕（否则汇总看起来比实际更全）
    for (const g of result?.gaps ?? []) gap(report, `[${gate.id}] ${g}`)
  }

  if (results.length === 0) {
    return markError(report, '一道门都没跑成 —— 汇总无意义（不是通过）')
  }

  // ── 算整体结论（优先级 ERROR > RED > MANUAL > GREEN）──────────────────────
  const worst = pickOverall(results)

  const byStatus = { GREEN: [], RED: [], MANUAL: [], ERROR: [] }
  for (const r of results) (byStatus[r.status] ?? byStatus.ERROR).push(r.gate.id)

  // 覆盖账：六道门的"清单"是门，不是文件
  report.coverage.scannable = results.length + skipped.length
  report.coverage.audited = results.length
  report.coverage.skipped = skipped.length

  note(report, `整体结论：${worst.status}（取最严重的那一门：${worst.gate.id}）`)
  if (byStatus.RED.length > 0) note(report, `红：${byStatus.RED.join(' / ')}`)
  if (byStatus.MANUAL.length > 0) {
    const why = byStatus.MANUAL
      .map((id) => {
        const g = GATE_REGISTRY.find((x) => x.id === id)
        return g.needs.length > 0 ? `${id}（需要 ${g.needs.join('、')}）` : id
      })
      .join('；')
    note(report, `转人工：${why}`)
  }
  if (byStatus.ERROR.length > 0) note(report, `门自身故障：${byStatus.ERROR.join(' / ')}`)
  if (byStatus.GREEN.length > 0) note(report, `绿：${byStatus.GREEN.join(' / ')}`)

  // 按 worst 定档；再用 finalize 补齐 verdict / gaps / exitMeaning。
  // 注意：finalize 会在 errors>0 时判 RED、warn 不会改红绿 —— 与本门优先级一致
  // （因为 RED 的发现已被逐条 fail() 进来，MANUAL/ERROR 则靠显式覆盖）。
  finalize(report, { strict: options.strict === true })

  if (worst.status === 'ERROR') {
    markError(report, `有 ${byStatus.ERROR.length} 道门自身故障（${byStatus.ERROR.join(' / ')}）—— 它们根本没验成`)
  } else if (worst.status === 'MANUAL') {
    report.status = 'MANUAL'
    report.exitCode = EXIT.MANUAL
    report.verdict = `⚠ MANUAL —— 转人工：${byStatus.MANUAL.length} 道门判不了（${byStatus.MANUAL.join(' / ')}），整链未验完，不是通过`
    report.exitMeaning = EXIT_MEANING[EXIT.MANUAL]
  } else if (worst.status === 'RED') {
    // finalize 已经因为 error 级发现判了 RED；这里只补一句整体口径
    report.verdict = `✗ RED —— 整体红：${byStatus.RED.length} 道门有发现（${byStatus.RED.join(' / ')}）` +
      (byStatus.MANUAL.length > 0 ? `；另有 ${byStatus.MANUAL.length} 道门判不了（${byStatus.MANUAL.join(' / ')}）` : '')
  }

  // 汇总账必须能一眼看出"哪几门没验"—— 这是本门存在的意义
  gap(report, `本次纳入 ${results.length} 道门；未纳入 ${skipped.length} 道${skipped.length ? `（${skipped.join(' / ')}）` : ''}`)
  if (byStatus.MANUAL.length > 0) {
    gap(report, `转人工的门：${byStatus.MANUAL.join(' / ')} —— 这些门**没有给出结论**，整链不能算验完`)
  }
  if (byStatus.ERROR.length > 0) {
    gap(report, `门自身故障：${byStatus.ERROR.join(' / ')} —— 这些门根本没跑起来，不是"通过"也不是"红"`)
  }
  if (report.findings.length === 0 && report.status === 'GREEN') {
    // finalize 已加一条，这里不重复；保留占位以便将来改口径
  }
  if (!report.gaps.some((g) => g.includes(NOT_COVERED_LINE))) {
    gap(report, `${NOT_COVERED_LINE}（本次仅覆盖被纳入的那几道门；未纳入的门与门之间的组合风险未评估）`)
  }

  report.gateResults = results.map((r) => ({
    id: r.gate.id,
    step: r.gate.step,
    title: r.gate.title,
    status: r.status,
    exitCode: r.exitCode,
    coverage: r.result?.coverage ?? null,
    verdict: r.result?.verdict ?? null,
    findingCount: r.result?.findings?.length ?? 0,
  }))
  report.skippedGates = skipped
  report.overall = { status: worst.status, byStatus }

  return report
}

function summarizeCounts(result) {
  const findings = result?.findings ?? []
  return {
    errors: findings.filter((f) => f.severity === 'error').length,
    warns: findings.filter((f) => f.severity === 'warn').length,
  }
}
