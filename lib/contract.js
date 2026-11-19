/**
 * contract —— 八步质量门的**共同契约**。
 *
 * 抄自《AI 代码八步质量门》§⑤B「六条通用可红判据」+ §⑤A「退出码语义表」：
 *   1. 退出码语义唯一 —— 非 0 就是红，但**工具级错误与"转人工"要和"有发现"分开**，
 *      否则收件人分不清"门判了说没问题"和"门根本没判成"。
 *   2. 必须报"查了什么" —— 逐行清单，禁只报 PASS 汇总句。
 *   3. 覆盖账 —— 可审 N / 已审 M / 跳过 K / 覆盖率 M/N + 逐条跳过理由。
 *   4. 结论必须带证据 —— 每条 = path:line + rule id。
 *   5. 0 findings 必须显式声明覆盖缺口 —— 写一行「未覆盖 — 复查」。
 *   6. fail-closed 但不误伤 —— 工具/输入缺失 ⇒ 判「转人工」而不是「通过」。
 *
 * 退出码表（**一个码一个意思**，不许复用）：
 *   0 = GREEN  门判过了，没有命中本门管的规则。
 *   2 = RED    门判过了，命中了 error 级规则。
 *   3 = MANUAL 门判不了（工具缺失 / 目标不可读 / 输入不成立）—— **不是通过**。
 *   4 = ERROR  门自身故障（未预期异常）—— 按红处理。
 *
 * 退出码语义唯一这条纪律的落点就在这张表：0/2/3/4 四个码，四种意思，
 * 任何一层都不许把 MANUAL 当 GREEN，也不许把 RED 当 MANUAL。
 */

/** 退出码 —— 与《八步质量门》§⑤A 的语义表对齐（本门自定的一套，语义唯一）。 */
export const EXIT = Object.freeze({
  GREEN: 0,
  RED: 2,
  MANUAL: 3,
  ERROR: 4,
})

/** 每个退出码的唯一意思（写进报告与 CLI 帮助，禁漂移）。 */
export const EXIT_MEANING = Object.freeze({
  0: 'GREEN —— 通过（本门管的范围里没有命中任何规则）',
  2: 'RED —— 有发现（命中 error 级规则，按清单修）',
  3: 'MANUAL —— 转人工（门判不了：工具/输入缺失；这不是"通过"）',
  4: 'ERROR —— 门自身故障（未预期异常；按红处理）',
})

/** 报告里固定的四段小标题。 */
export const SECTION = Object.freeze({
  LINES: '逐行清单',
  RULES: '规则账',
  COVERAGE: '覆盖账',
  GAPS: '未评估项',
  VERDICT: '结论',
})

/** 0 findings 时必须写的那一行（§⑤B 第 5 条，措辞固定）。 */
export const NOT_COVERED_LINE = '未覆盖 — 复查'

/**
 * 建一个门报告骨架。
 *
 * @param {{ gateId: string, step: number, title: string, root: string, command: string, readOnly?: boolean }} meta
 */
export function createReport(meta) {
  return {
    gateId: meta.gateId,
    step: meta.step,
    title: meta.title,
    root: meta.root,
    command: meta.command,
    readOnly: meta.readOnly !== false,
    lines: [],
    findings: [],
    rules: new Map(),
    coverage: { scannable: 0, audited: 0, skipped: 0, skips: [], coverage: '0/0' },
    gaps: [],
    notes: [],
    status: 'GREEN',
    exitCode: EXIT.GREEN,
    verdict: '（未收口 —— 请调用 finalize()）',
    exitMeaning: EXIT_MEANING[EXIT.GREEN],
  }
}

/** 记一条普通说明（不进清单判定，只是把"查了什么"说清楚）。 */
export function note(report, text) {
  report.notes.push(text)
}

/**
 * 记一条**逐行清单**条目。
 *
 * @param {object} report
 * @param {'ok'|'fail'|'warn'|'skip'|'info'} mark
 * @param {string} text
 * @param {object} [extra] 额外字段（path/line/ruleId 会带进结构化结果）
 */
export function line(report, mark, text, extra = {}) {
  report.lines.push({ mark, text, ...extra })
  return report.lines[report.lines.length - 1]
}

/**
 * 记一条 **error 级发现**（命中 ⇒ RED）。
 *
 * @param {object} report
 * @param {{ ruleId: string, path: string, line: number, message: string, evidence?: string, remediation?: string }} finding
 */
export function fail(report, finding) {
  const item = { severity: 'error', ...finding }
  report.findings.push(item)
  bumpHit(report, item.ruleId, item)
  return item
}

/**
 * 记一条 **warn 级候选**（列出但默认不改变红绿；`strict` 档会把它升级成 error）。
 *
 * 弱断言、测试被 skip 这类属"看起来在测、实际没测到"的**候选**，
 * 判它是不是真问题要人看 —— 所以默认只警告，不冒充确定性结论。
 */
export function warn(report, finding) {
  const item = { severity: 'warn', ...finding }
  report.findings.push(item)
  bumpHit(report, item.ruleId, item)
  return item
}

/** 规则账：记录某条规则命中了一条。 */
function bumpHit(report, ruleId, finding) {
  const entry = report.rules.get(ruleId) ?? { ruleId, audited: 0, hits: 0 }
  entry.hits += 1
  if (finding?.path !== undefined) entry.lastPath = finding.path
  if (finding?.line !== undefined) entry.lastLine = finding.line
  report.rules.set(ruleId, entry)
}

/** 规则账：记录某条规则审了多少文件（命中数由 fail/warn 自己记）。 */
export function bumpRule(report, ruleId, delta = 1) {
  const entry = report.rules.get(ruleId) ?? { ruleId, audited: 0, hits: 0 }
  entry.audited += delta
  report.rules.set(ruleId, entry)
}

/** 覆盖账：记一个被跳过的对象 + 逐条理由。 */
export function skip(report, path, reason) {
  report.coverage.skips.push({ path, reason })
  report.coverage.skipped += 1
}

/** 未评估项：某条规则这次**根本没判**（缺基线、缺工具……），必须显式披露。 */
export function gap(report, text) {
  report.gaps.push(text)
}

/**
 * 收口：算红绿、算退出码、算覆盖账、写结论。
 *
 * @param {object} report
 * @param {{ strict?: boolean }} [options] strict=true 时 warn 级也判红。
 */
export function finalize(report, options = {}) {
  const strict = options.strict === true
  const errors = report.findings.filter((f) => f.severity === 'error')
  const warns = report.findings.filter((f) => f.severity === 'warn')

  // 覆盖账补齐：已审 + 跳过 必须等于可审，否则说明账本身有问题。
  report.coverage.coverage = report.coverage.scannable === 0
    ? '0/0'
    : `${report.coverage.audited}/${report.coverage.scannable}`

  if (errors.length > 0 || (strict && warns.length > 0)) {
    report.status = 'RED'
    report.exitCode = EXIT.RED
  } else if (report.coverage.scannable === 0) {
    // ★ 2026-11-20 修 F2（假绿）：
    //   可审对象为 0 ⇒ 本门**什么都没审**（扫描根不可读 / 空目录 / 根是文件 / 无匹配文件）
    //   ⇒ 按本契约自己的定义（§16：3 = 目标不可读 ⇒ 不是通过）判 MANUAL，**不许判 GREEN**。
    //
    //   为什么放在 finalize：一处在契约层收口，六道门自动生效，谁也漏不掉；
    //   且只在「本来会绿」时降级 —— **绝不覆盖 RED / MANUAL / ERROR**（那三种优先级更高）。
    report.status = 'MANUAL'
    report.exitCode = EXIT.MANUAL
    report.notes.push('可审对象为 0（扫描根不可读 / 空目录 / 根是文件 / 无匹配文件）—— 什么都没审到，判不了，不判通过')
  } else {
    report.status = 'GREEN'
    report.exitCode = EXIT.GREEN
  }

  const where = errors.length > 0 ? errors : warns
  const listed = where.map((f) => `${f.ruleId}@${f.path}:${f.line}`).join('、')
  if (report.status === 'MANUAL') {
    report.verdict = '⚠ MANUAL —— 转人工：可审对象为 0，门什么都没审到（不是通过）'
  } else if (report.status === 'RED') {
    report.verdict = `✗ RED —— 命中 ${where.length} 条（${listed}）`
  } else if (warns.length > 0) {
    report.verdict = `✓ GREEN —— 无 error 级命中；另有 warn 级候选 ${warns.length} 条（不改变红绿，需人判）`
  } else {
    report.verdict = '✓ GREEN —— 未命中任何规则'
  }

  // §⑤B 第 5 条：0 findings 必须显式声明覆盖缺口。
  if (report.findings.length === 0) {
    report.gaps.push(`${NOT_COVERED_LINE}（本次 0 findings：没有命中任何规则 ≠ 已覆盖该风险，请复查）`)
  } else {
    report.gaps.push(`${NOT_COVERED_LINE}（本次仅覆盖本门列出的规则；规则表之外的风险未评估）`)
  }

  // 可审 0 个时，把"为什么是 0"写进未评估项，方便定位是路径错还是仓库空。
  if (report.coverage.scannable === 0) {
    report.gaps.push(`可审对象 0 个 —— 目标路径存在吗？是目录吗？有没有被忽略规则全部滤掉？（本门不会把这种情况当通过）`)
  }

  report.exitMeaning = EXIT_MEANING[report.exitCode]
  return report
}

/** 把报告强制判成 MANUAL（工具缺失 / 输入不成立 ⇒ 转人工，不是通过）。 */
export function markManual(report, reason) {
  report.status = 'MANUAL'
  report.exitCode = EXIT.MANUAL
  report.verdict = `⚠ MANUAL —— 转人工：${reason}`
  report.notes.push(reason)
  report.exitMeaning = EXIT_MEANING[EXIT.MANUAL]
  return report
}

/** 把报告强制判成 ERROR（门自身炸了 ⇒ 按红处理）。 */
export function markError(report, reason) {
  report.status = 'ERROR'
  report.exitCode = EXIT.ERROR
  report.verdict = `✗ ERROR —— 门自身故障：${reason}`
  report.notes.push(reason)
  report.exitMeaning = EXIT_MEANING[EXIT.ERROR]
  return report
}

/** 标记词的渲染（与 perf-budget.mjs 的 `✓ / ✗` 同一族）。 */
const MARK = { ok: '✓', fail: '✗', warn: '!', skip: '·', info: '·' }

/**
 * 渲染成给人/模型读的逐行文本。
 *
 * 禁汇总句：清单里每一行都是"查了什么"的证据，不是"总体通过"。
 *
 * @param {object} report
 * @returns {string}
 */
export function renderReport(report) {
  const out = []
  out.push(`══ 八步质量门 · 第${report.step}步 ${report.title} ══`)
  out.push(`目标根目录：${report.root}`)
  out.push(`运行模式：${report.readOnly ? '只读（不写入、不修改被审目标项目）' : '非只读'}`)
  out.push(`采集命令：${report.command}`)
  if (report.notes.length > 0) {
    for (const n of report.notes) out.push(`说明：${n}`)
  }
  out.push('')
  out.push(`── ${SECTION.LINES} ──`)
  if (report.lines.length === 0) {
    out.push('  （本次没有任何可列的条目 —— 说明口径本身有问题，见结论）')
  } else {
    for (const l of report.lines) {
      const mark = MARK[l.mark] ?? '·'
      const rule = l.ruleId ? ` [${l.ruleId}]` : ''
      const loc = l.path ? ` ${l.path}${l.line ? `:${l.line}` : ''}` : ''
      out.push(`  ${mark} ${l.severity ?? l.mark}${rule}${loc} ${l.text}`)
    }
  }
  out.push('')
  out.push(`── ${SECTION.RULES} ──`)
  if (report.rules.size === 0) {
    out.push('  （本门本次没有可列的规则）')
  } else {
    out.push('  RULE                            已审  命中')
    for (const entry of [...report.rules.values()].sort((a, b) => a.ruleId.localeCompare(b.ruleId))) {
      out.push(`  ${entry.ruleId.padEnd(32)} ${String(entry.audited).padStart(4)}  ${String(entry.hits).padStart(4)}`)
    }
  }
  out.push('')
  out.push(`── ${SECTION.COVERAGE} ──`)
  const c = report.coverage
  out.push(`  可审 ${c.scannable} / 已审 ${c.audited} / 跳过 ${c.skipped} / 覆盖率 ${c.coverage}`)
  if (c.skips.length > 0) {
    out.push('  跳过明细（逐条理由）：')
    for (const s of c.skips) out.push(`    - ${s.path}：${s.reason}`)
  }
  out.push('')
  out.push(`── ${SECTION.GAPS} ──`)
  if (report.gaps.length === 0) {
    out.push(`  ${NOT_COVERED_LINE}（本次没有可披露的未评估项）`)
  } else {
    for (const g of report.gaps) out.push(`  - ${g}`)
  }
  out.push('')
  out.push(`── ${SECTION.VERDICT} ──`)
  out.push(`  ${report.verdict}`)
  out.push(`  退出码 ${report.exitCode} —— ${report.exitMeaning}`)
  return out.join('\n')
}

/** 把报告压成给模型看的结构化结果（值必须是 lossless JSON）。 */
export function toResult(report) {
  return {
    ok: report.exitCode === EXIT.GREEN,
    gateId: report.gateId,
    step: report.step,
    title: report.title,
    root: report.root,
    status: report.status,
    exitCode: report.exitCode,
    exitMeaning: report.exitMeaning,
    verdict: report.verdict,
    readOnly: report.readOnly,
    findings: report.findings,
    findingCount: report.findings.length,
    errorCount: report.findings.filter((f) => f.severity === 'error').length,
    warnCount: report.findings.filter((f) => f.severity === 'warn').length,
    coverage: report.coverage,
    rules: [...report.rules.values()],
    gaps: report.gaps,
    notes: report.notes,
    lines: report.lines,
    text: renderReport(report),
  }
}
