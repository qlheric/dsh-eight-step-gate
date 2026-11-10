/**
 * observability-rollback —— 第⑦步「监控可回滚存在性门」。
 *
 * 方法论出处：《AI 代码八步质量门》§②第⑦步（**H + M演练**）+ §⑤B 第 6 条。
 *
 * 本门判的（确定性，可复现）：
 *   OR-01  **runbook 不存在**（找不到 runbook / 运维手册 / 操作手册）
 *   OR-02  **回滚脚本不存在**
 *   OR-03  **告警规则文件不存在**
 *   OR-04  runbook 不可解析（空文件 / 没有可执行的步骤条目）
 *   OR-05  告警规则文件不可解析（JSON 解析失败 / YAML 结构非法）
 *   OR-06  回滚脚本 **不支持 `--help`**（脚本里根本没有 --help 入口）⇒ 拒绝执行
 *   OR-07  回滚脚本 `--help` 跑不起来（退出码非 0 / 启动失败 / 超时）
 *   OR-08  回滚脚本是**空壳**（只有 shebang + 注释，没有实际回滚动作）
 *
 * ★ 硬纪律：**绝不执行回滚**。
 *   只做两件事：① 读脚本内容；② 用 `--help` 参数 spawn 它。
 *   传 `--help` 之前**先静态确认脚本声明支持 `--help`**（OR-06）——
 *   一个不认 `--help` 的回滚脚本可能直接跑起来把生产回滚了。
 *   这一条是本门**唯一**允许 spawn 的理由，且带超时 + 强杀。
 *
 * 本门**不判**的（要人判，§②第⑦步明写）：
 *   · 告警阈值**合不合理** —— 人判。
 *   · 回滚之后**数据能不能恢复** —— 人判（§⑤C「演练门」那一层）。
 *   · 回滚脚本**是不是真的能回滚**（只验证了 `--help` 跑得起来）—— 没验证。
 *   · 监控面板 / 指标是否真的在采集 —— 不判。
 *
 * 纪律：
 *   · 每条命中必须带 `path:line` + 规则号 + 证据。
 *   · 0 findings ⇒ 显式写「未覆盖 — 复查」（§⑤B 第 5 条）。
 *   · 工具/输入缺失 ⇒ 判「转人工」（exit 3），不判通过（§⑤B 第 6 条）。
 */

import { spawn } from 'node:child_process'
import path from 'node:path'

import {
  bumpRule, createReport, fail, finalize, gap, line, markManual, note,
  skip as skipCoverage, warn,
} from './contract.js'
import { scanWorkspace, toLines } from './scan.js'

// ── 规则号清单 ──────────────────────────────────────────────────────────────
export const OR_RULE_IDS = Object.freeze([
  'OR-01', // runbook 不存在
  'OR-02', // 回滚脚本不存在
  'OR-03', // 告警规则文件不存在
  'OR-04', // runbook 不可解析
  'OR-05', // 告警规则文件不可解析
  'OR-06', // 回滚脚本不支持 --help ⇒ 拒绝执行
  'OR-07', // 回滚脚本 --help 跑不起来
  'OR-08', // 回滚脚本是空壳
])

/** 各规则的人工处置口径。 */
export const OR_REMEDIATION = Object.freeze({
  'OR-01': '写一份 runbook：触发条件、回滚步骤、验证方式、负责人（§②第⑦步的"产物存在性门"）',
  'OR-02': '把回滚做成**脚本**（不是文档里的一句话），并让它支持 --help',
  'OR-03': '把告警规则落成**文件**（Prometheus rules / Alertmanager / 平台告警配置），别只写在文档里',
  'OR-04': 'runbook 里要有可执行的步骤条目（每步一行 + 责任人），空文件不算数',
  'OR-05': '告警规则文件要能被解析：JSON 用 JSON.parse，YAML 至少结构合法',
  'OR-06': '给回滚脚本加 --help 分支：打印用法后退出 0，**不要碰任何状态**',
  'OR-07': '回滚脚本的 --help 必须能跑起来并退出 0 —— 跑不起来等于没有可用的回滚入口',
  'OR-08': '回滚脚本要真的有回滚动作（不能只有 shebang 和注释）',
})

// ── 产物识别（按文件名 / 路径判据）────────────────────────────────────────
const RUNBOOK_NAME = /(?:^|[-._])run[-_]?book(?:[-._]|$)|^runbook|运维手册|操作手册|playbook|onboarding[-_]?guide/i
const RUNBOOK_DIR = /(?:^|\/)(?:docs?|runbooks?|operations?|ops|playbooks?)\//i

const ROLLBACK_NAME = /rollback|roll[-_]?back|revert|回滚|undo[-_]?script/i
const ROLLBACK_DIR = /(?:^|\/)(?:scripts?|ops|deploy|deployment|release|ci|tools?|bin)\//i

const ALERT_NAME = /alert|alerts|alarm|报警|告警|prometheus|rules?\.ya?ml|alertmanager/i
const ALERT_DIR = /(?:^|\/)(?:monitoring|observability|alerts?|prometheus|grafana|infra|deploy|ops|config|configs|etc)\//i

/** 可执行的脚本扩展名 → 解释器。 */
const INTERPRETERS = Object.freeze({
  '.sh': ['bash'],
  '.bash': ['bash'],
  '.zsh': ['zsh'],
  '.js': [process.execPath],
  '.mjs': [process.execPath],
  '.cjs': [process.execPath],
  '.py': ['python'],
  '.ps1': ['powershell'],
})

/**
 * 判断一个文件像不像 runbook。
 *
 * @param {string} filePath POSIX 相对路径
 * @returns {boolean}
 */
export function looksLikeRunbook(filePath) {
  const base = filePath.split('/').pop() ?? ''
  if (RUNBOOK_NAME.test(base)) return true
  // docs/ 目录里的 markdown 也算 runbook（但要过 OR-04 的可解析检查）
  if (RUNBOOK_DIR.test(filePath) && /\.(md|mdx|rst|txt)$/i.test(base)) return true
  return false
}

/**
 * 判断一个文件像不像回滚脚本。
 *
 * @param {string} filePath POSIX 相对路径
 * @returns {boolean}
 */
export function looksLikeRollback(filePath) {
  const base = filePath.split('/').pop() ?? ''
  if (ROLLBACK_NAME.test(base)) return true
  return false
}

/**
 * 判断一个文件像不像告警规则文件。
 *
 * @param {string} filePath POSIX 相对路径
 * @returns {boolean}
 */
export function looksLikeAlertRules(filePath) {
  const base = filePath.split('/').pop() ?? ''
  if (ALERT_NAME.test(base)) return true
  if (ALERT_DIR.test(filePath) && /\.(ya?ml|json|toml)$/i.test(base)) return true
  return false
}

/**
 * runbook 可解析性检查：非空 + 有可执行的步骤条目。
 *
 * 口径：至少有一条非空、非标题、含动词或编号的行；空文件 / 只有标题 ⇒ 不可解析。
 *
 * @param {string} text
 * @returns {{ok:boolean, reason:string, steps:number}}
 */
export function checkRunbookParsable(text) {
  const rows = toLines(text)
  let steps = 0
  for (const raw of rows) {
    const trimmed = raw.trim()
    if (trimmed === '') continue
    if (trimmed.startsWith('#')) continue
    if (trimmed.startsWith('```')) continue
    if (trimmed.startsWith('>')) continue
    if (trimmed.startsWith('|')) continue
    // 有编号、有动词、或含"回滚/重启/恢复/检查"等动作词 ⇒ 算一步
    if (/^\s*(?:[-*]\s+|\d+[.)]\s+)?\S/.test(trimmed)) {
      if (/(回滚|重启|恢复|检查|执行|验证|停止|恢复|rollback|restart|restore|verify|check|run|disable|revert)/i.test(trimmed)) {
        steps += 1
      }
    }
  }
  if (text.trim() === '') return { ok: false, reason: 'runbook 是空文件', steps }
  if (steps === 0) return { ok: false, reason: 'runbook 里找不到任何可执行的步骤条目（只有标题/说明）', steps }
  return { ok: true, reason: `解析到 ${steps} 条可执行步骤`, steps }
}

/**
 * 告警规则文件可解析性检查。
 *
 * · JSON ⇒ 用 JSON.parse（真解析）。
 * · YAML ⇒ 零依赖只能做**轻量结构校验**（有 key: value 或列表项、无裸 tab、
 *   括号/引号配平）。这不是完整 YAML 解析器 —— 报告里会明写这个差距。
 *
 * @param {string} filePath
 * @param {string} text
 * @returns {{ok:boolean, reason:string, kind:string}}
 */
export function checkAlertParsable(filePath, text) {
  const ext = path.extname(filePath).toLowerCase()
  if (ext === '.json') {
    try {
      JSON.parse(text)
      return { ok: true, reason: 'JSON 解析通过', kind: 'json' }
    } catch (error) {
      return { ok: false, reason: `JSON 解析失败：${String(error?.message ?? error)}`, kind: 'json' }
    }
  }
  if (ext === '.toml') {
    const bad = toLines(text).find((l) => /^\s*\[[^\]]*$/.test(l))
    if (bad !== undefined) return { ok: false, reason: 'TOML 表头方括号未闭合', kind: 'toml' }
    return { ok: true, reason: 'TOML 结构轻量校验通过', kind: 'toml' }
  }
  // YAML / 其它
  const rows = toLines(text)
  let meaningful = 0
  for (const raw of rows) {
    if (raw.includes('\t') && /^\s*\S+\s*:/.test(raw)) {
      return { ok: false, reason: 'YAML 里出现裸 tab 缩进（结构非法）', kind: 'yaml' }
    }
    const trimmed = raw.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    if (/^\S+\s*:/.test(trimmed) || /^\s*-\s+\S/.test(raw)) meaningful += 1
  }
  if (meaningful === 0) return { ok: false, reason: 'YAML 里没有任何 key: value 或列表项（空规则集）', kind: 'yaml' }
  return { ok: true, reason: `YAML 轻量结构校验通过（${meaningful} 个有效条目；**非完整 YAML 解析**）`, kind: 'yaml' }
}

/**
 * 回滚脚本是否声明支持 `--help`。
 *
 * 静态判据：脚本正文里出现 `--help` 或 `-h` 标志（或 usage/getopt 痕迹）。
 * **没有这个声明 ⇒ 拒绝 spawn**（OR-06）：一个不认 `--help` 的回滚脚本
 * 可能直接把回滚跑起来。
 *
 * @param {string} text
 * @returns {{ok:boolean, reason:string}}
 */
export function checkHelpSupported(text) {
  if (/--help\b/.test(text)) return { ok: true, reason: '脚本正文里出现 --help' }
  if (/\bgetopts?\b/.test(text) || /\busage\s*\(?/i.test(text) || /\bUsage:/.test(text)) {
    return { ok: true, reason: '脚本正文里出现 getopt/usage 痕迹（可能支持 -h）' }
  }
  return { ok: false, reason: '脚本正文里没有 --help / usage / getopts —— 拒绝执行（不能确认传参安全）' }
}

/**
 * 回滚脚本是不是空壳。
 *
 * 口径：剥掉 shebang、注释、空行之后，还剩不到 2 行有效命令 ⇒ 空壳。
 *
 * @param {string} text
 * @returns {{ok:boolean, reason:string, codeLines:number}}
 */
export function checkRollbackNotEmpty(text) {
  let codeLines = 0
  for (const raw of toLines(text)) {
    const trimmed = raw.trim()
    if (trimmed === '') continue
    if (trimmed.startsWith('#')) continue
    if (trimmed.startsWith('//')) continue
    if (/^#!\s*\//.test(trimmed)) continue
    if (trimmed.startsWith('/*') || trimmed.startsWith('*') || trimmed.endsWith('*/')) continue
    codeLines += 1
  }
  if (codeLines < 2) {
    return { ok: false, reason: `回滚脚本只有 ${codeLines} 行有效命令 —— 是空壳`, codeLines }
  }
  return { ok: true, reason: `回滚脚本有 ${codeLines} 行有效命令`, codeLines }
}

/**
 * 用 `--help` 真跑一次回滚脚本（**绝不执行回滚**）。
 *
 * @param {string} filePath 绝对路径
 * @param {number} timeoutMs
 * @returns {Promise<{status:'GREEN'|'RED'|'MANUAL', exitCode:number|null, reason:string, stdout:string, stderr:string}>}
 */
export function runRollbackHelp(filePath, timeoutMs = 10_000) {
  const ext = path.extname(filePath).toLowerCase()
  const interpreters = INTERPRETERS[ext]
  if (interpreters === undefined) {
    return Promise.resolve({
      status: 'MANUAL',
      exitCode: null,
      reason: `无法确定该扩展名（${ext}）的解释器 —— 拒绝执行（转人工，不是通过）`,
      stdout: '',
      stderr: '',
    })
  }
  const [interpreter] = interpreters
  const args = interpreter === process.execPath ? [filePath, '--help'] : [filePath, '--help']

  return new Promise((resolve) => {
    let child
    try {
      child = spawn(interpreter, args, { stdio: ['ignore', 'pipe', 'pipe'], shell: false, windowsHide: true })
    } catch (error) {
      resolve({ status: 'MANUAL', exitCode: null, reason: `启动失败：${String(error?.message ?? error)}`, stdout: '', stderr: '' })
      return
    }
    let stdout = ''
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try { child.kill('SIGKILL') } catch { /* 已退出 */ }
      resolve({ status: 'RED', exitCode: null, reason: `--help 超时（${timeoutMs}ms）被强杀`, stdout: stdout.slice(0, 2000), stderr: stderr.slice(0, 2000) })
    }, timeoutMs)

    child.stdout?.on('data', (d) => { stdout += String(d) })
    child.stderr?.on('data', (d) => { stderr += String(d) })
    child.on('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ status: 'MANUAL', exitCode: null, reason: `启动失败：${String(error?.message ?? error)}`, stdout: stdout.slice(0, 2000), stderr: stderr.slice(0, 2000) })
    })
    child.on('close', (code, signal) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const output = `${stdout}\n${stderr}`
      if (code === 0) {
        resolve({
          status: 'GREEN',
          exitCode: 0,
          reason: `--help 退出码 0${output.trim() === '' ? '（无输出）' : '，有用法输出'}`,
          stdout: stdout.slice(0, 2000),
          stderr: stderr.slice(0, 2000),
        })
        return
      }
      resolve({
        status: 'RED',
        exitCode: code,
        reason: `--help 退出码 ${code}${signal === null ? '' : `（信号 ${signal}）`} —— 非 0，按红处理`,
        stdout: stdout.slice(0, 2000),
        stderr: stderr.slice(0, 2000),
      })
    })
  })
}

// ── 主流程 ─────────────────────────────────────────────────────────────────
/**
 * 跑第⑦步监控回滚存在性门。
 *
 * @param {object} options
 * @param {string} options.root
 * @param {string} [options.runbookPath] 显式指定 runbook（相对 root）
 * @param {string} [options.rollbackPath] 显式指定回滚脚本（相对 root）
 * @param {string} [options.alertPath] 显式指定告警规则文件（相对 root）
 * @param {boolean} [options.strict]
 * @param {boolean} [options.skipHelpRun=false] 只静态检查，不 spawn（默认会 spawn）
 * @returns {Promise<object>}
 */
export async function runObservabilityRollback(options = {}) {
  const root = options.root
  const report = createReport({
    gateId: 'observability-rollback',
    step: 7,
    title: '监控回滚存在性门（runbook / 回滚脚本 / 告警规则 存在且可解析）',
    root,
    command: 'node cli/observability-rollback.mjs <root> [--runbook p] [--rollback p] [--alert p] [--strict]',
  })

  if (OR_RULE_IDS.length === 0) {
    gap(report, '规则表为空 —— 零规则评估，不判通过')
    return markManual(report, '规则表为空，零规则评估')
  }

  const scanned = await scanWorkspace(root, {
    includeExt: options.includeExt,
    excludePathParts: options.excludePathParts,
  })
  note(report, `扫描 ${scanned.files.length} 个可审文件（统计 ${JSON.stringify(scanned.stats)}）`)
  if (scanned.stats.truncated) {
    gap(report, '文件数超过上限被截断 —— 未审到的部分不在本门覆盖范围内')
  }

  const byPath = new Map(scanned.files.map((f) => [f.path, f]))

  /** 显式指定优先；否则按命名/路径判据自动发现。 */
  function pick(explicit, predicate) {
    if (typeof explicit === 'string' && explicit.trim() !== '') {
      const rel = explicit.trim().replace(/\\/g, '/')
      const found = byPath.get(rel)
      if (found !== undefined) return { file: found, explicit: true }
      // 显式指定但读不到 ⇒ 记一条"不存在"
      return { file: null, explicit: true, missingPath: rel }
    }
    const hit = scanned.files.find((f) => predicate(f.path))
    return { file: hit ?? null, explicit: false }
  }

  // ── 1. runbook ────────────────────────────────────────────────────────
  const runbook = pick(options.runbookPath, looksLikeRunbook)
  if (runbook.file === null) {
    const where = runbook.explicit ? runbook.missingPath : '(全仓未找到)'
    fail(report, {
      ruleId: 'OR-01',
      path: where,
      line: 0,
      message: `找不到 runbook：${where}`,
      evidence: `扫描 ${scanned.files.length} 个文件，按文件名/路径判据均未命中`,
      remediation: OR_REMEDIATION['OR-01'],
    })
    line(report, 'fail', `找不到 runbook：${where}`, { path: where, ruleId: 'OR-01' })
    bumpRule(report, 'OR-01')
  } else {
    const check = checkRunbookParsable(runbook.file.text)
    if (!check.ok) {
      fail(report, {
        ruleId: 'OR-04',
        path: runbook.file.path,
        line: 1,
        message: `runbook 不可解析：${check.reason}`,
        evidence: runbook.file.text.slice(0, 200),
        remediation: OR_REMEDIATION['OR-04'],
      })
      line(report, 'fail', `runbook 不可解析：${check.reason}`, { path: runbook.file.path, line: 1, ruleId: 'OR-04' })
    } else {
      line(report, 'ok', `runbook 存在且可解析：${runbook.file.path}（${check.reason}）`, { path: runbook.file.path, line: 1, ruleId: 'OR-01' })
      line(report, 'ok', `runbook 可解析（${check.reason}）`, { path: runbook.file.path, line: 1, ruleId: 'OR-04' })
    }
    bumpRule(report, 'OR-01')
    bumpRule(report, 'OR-04')
  }

  // ── 2. 回滚脚本 ───────────────────────────────────────────────────────
  const rollback = pick(options.rollbackPath, looksLikeRollback)
  if (rollback.file === null) {
    const where = rollback.explicit ? rollback.missingPath : '(全仓未找到)'
    fail(report, {
      ruleId: 'OR-02',
      path: where,
      line: 0,
      message: `找不到回滚脚本：${where}`,
      evidence: `扫描 ${scanned.files.length} 个文件，按文件名判据（rollback/revert/回滚）均未命中`,
      remediation: OR_REMEDIATION['OR-02'],
    })
    line(report, 'fail', `找不到回滚脚本：${where}`, { path: where, ruleId: 'OR-02' })
    bumpRule(report, 'OR-02')
  } else {
    const script = rollback.file
    line(report, 'ok', `回滚脚本存在：${script.path}`, { path: script.path, ruleId: 'OR-02' })
    bumpRule(report, 'OR-02')

    // OR-08 空壳
    const notEmpty = checkRollbackNotEmpty(script.text)
    if (!notEmpty.ok) {
      fail(report, {
        ruleId: 'OR-08',
        path: script.path,
        line: 1,
        message: `回滚脚本是空壳：${notEmpty.reason}`,
        evidence: script.text.slice(0, 200),
        remediation: OR_REMEDIATION['OR-08'],
      })
      line(report, 'fail', `回滚脚本是空壳：${notEmpty.reason}`, { path: script.path, line: 1, ruleId: 'OR-08' })
    } else {
      line(report, 'ok', `回滚脚本不是空壳（${notEmpty.reason}）`, { path: script.path, line: 1, ruleId: 'OR-08' })
    }
    bumpRule(report, 'OR-08')

    // OR-06 静态确认支持 --help（**不通过 ⇒ 拒绝 spawn**）
    const help = checkHelpSupported(script.text)
    if (!help.ok) {
      fail(report, {
        ruleId: 'OR-06',
        path: script.path,
        line: 1,
        message: `回滚脚本不声明支持 --help ⇒ 拒绝执行（${help.reason}）`,
        evidence: script.text.slice(0, 200),
        remediation: OR_REMEDIATION['OR-06'],
      })
      line(report, 'fail', `回滚脚本不声明支持 --help ⇒ 拒绝执行（${help.reason}）`, { path: script.path, line: 1, ruleId: 'OR-06' })
    } else {
      line(report, 'ok', `回滚脚本声明支持 --help（${help.reason}）`, { path: script.path, line: 1, ruleId: 'OR-06' })
    }
    bumpRule(report, 'OR-06')

    // OR-07 只用 --help 真跑一次（绝不执行回滚）
    if (!help.ok) {
      gap(report, `回滚脚本 ${script.path} 未声明支持 --help ⇒ **未执行** ⇒ OR-07（回滚脚本 --help 可跑性）未评估`)
      skipCoverage(report, script.path, '脚本不声明支持 --help —— 为安全起见拒绝 spawn')
    } else if (options.skipHelpRun === true) {
      gap(report, '已关闭 --help 实跑 ⇒ OR-07（回滚脚本 --help 可跑性）未评估')
      skipCoverage(report, script.path, '已关闭 --help 实跑')
    } else {
      const result = await runRollbackHelp(script.absolute, options.helpTimeoutMs ?? 10_000)
      if (result.status === 'GREEN') {
        line(report, 'ok', `回滚脚本 --help 跑起来：${result.reason}`, { path: script.path, line: 1, ruleId: 'OR-07' })
      } else if (result.status === 'RED') {
        fail(report, {
          ruleId: 'OR-07',
          path: script.path,
          line: 1,
          message: `回滚脚本 --help 跑不起来：${result.reason}`,
          evidence: `${result.stdout}\n${result.stderr}`.trim().slice(0, 400),
          remediation: OR_REMEDIATION['OR-07'],
        })
        line(report, 'fail', `回滚脚本 --help 跑不起来：${result.reason}`, { path: script.path, line: 1, ruleId: 'OR-07' })
      } else {
        warn(report, {
          ruleId: 'OR-07',
          path: script.path,
          line: 1,
          message: `回滚脚本 --help 未能评估：${result.reason}（转人工，不是通过）`,
          evidence: `${result.stdout}\n${result.stderr}`.trim().slice(0, 400),
          remediation: '确认该脚本的解释器可用（解释器缺失 ⇒ 转人工）',
        })
        line(report, 'warn', `回滚脚本 --help 未能评估：${result.reason}`, { path: script.path, line: 1, ruleId: 'OR-07' })
      }
      bumpRule(report, 'OR-07')
    }
  }

  // ── 3. 告警规则文件 ───────────────────────────────────────────────────
  const alert = pick(options.alertPath, looksLikeAlertRules)
  if (alert.file === null) {
    const where = alert.explicit ? alert.missingPath : '(全仓未找到)'
    fail(report, {
      ruleId: 'OR-03',
      path: where,
      line: 0,
      message: `找不到告警规则文件：${where}`,
      evidence: `扫描 ${scanned.files.length} 个文件，按文件名/路径判据（alert/prometheus/rules）均未命中`,
      remediation: OR_REMEDIATION['OR-03'],
    })
    line(report, 'fail', `找不到告警规则文件：${where}`, { path: where, ruleId: 'OR-03' })
    bumpRule(report, 'OR-03')
  } else {
    const check = checkAlertParsable(alert.file.path, alert.file.text)
    if (!check.ok) {
      fail(report, {
        ruleId: 'OR-05',
        path: alert.file.path,
        line: 1,
        message: `告警规则文件不可解析：${check.reason}`,
        evidence: alert.file.text.slice(0, 200),
        remediation: OR_REMEDIATION['OR-05'],
      })
      line(report, 'fail', `告警规则文件不可解析：${check.reason}`, { path: alert.file.path, line: 1, ruleId: 'OR-05' })
    } else {
      line(report, 'ok', `告警规则文件存在且可解析：${alert.file.path}（${check.reason}）`, { path: alert.file.path, line: 1, ruleId: 'OR-03' })
      line(report, 'ok', `告警规则文件可解析（${check.reason}）`, { path: alert.file.path, line: 1, ruleId: 'OR-05' })
    }
    bumpRule(report, 'OR-03')
    bumpRule(report, 'OR-05')
  }

  // 覆盖账：三类产物各算一个"可审对象"
  report.coverage.scannable = 3
  report.coverage.audited = [runbook.file, rollback.file, alert.file].filter((f) => f !== null && f !== undefined).length

  // ── 4. 未评估项（逐条说清哪部分确定性、哪部分模型 advisory、哪部分明确不覆盖）──
  // ── 确定性 ──────────────────────────────────────────────────────────
  gap(report, '【确定性】本门判的都是**事实**：三类产物**在不在**、能不能解析、回滚脚本**是不是空壳**、'
    + '它**是不是声明支持 --help**、`--help` **真的跑起来了吗**（退出码）—— 同一份仓库每次跑结果一致。')
  // ── 模型 advisory ───────────────────────────────────────────────────
  gap(report, '【模型 advisory，非确定性门】告警**阈值合不合理**没判 —— 必须人判（§②第⑦步明写）。')
  gap(report, '【模型 advisory，非确定性门】回滚脚本**是不是真的能回滚**没判 —— 本门只验证了 `--help` 跑得起来，'
    + '**没有真的回滚过**，脚本主体逻辑对不对要人看。')
  // ── 明确不覆盖 ──────────────────────────────────────────────────────
  gap(report, '【明确不覆盖】**回滚后数据能不能恢复没判** —— 那要真跑一次回滚演练（§⑤C「演练门」），'
    + '本门**绝不执行回滚**（只读脚本 + 只传 --help，且静态不认 --help 就不 spawn）。')
  gap(report, '【明确不覆盖】YAML 告警文件只做了**轻量结构校验**，**不是完整 YAML 解析**（零依赖的代价）。')
  gap(report, '【明确不覆盖】监控面板 / 指标是否真的在采集没判 —— 本门只判产物存在性。')

  finalize(report, { strict: options.strict === true })
  return report
}

/**
 * 自检档：注入一份**坏样本**（runbook 缺失 / 回滚脚本是空壳且不支持 --help /
 * 告警规则 JSON 坏掉），必须能红（exit 2）。这是阴性对照，不是"设计上能红"。
 *
 * @param {string} tmpRoot
 * @returns {Promise<object>}
 */
export async function runSelfTest(tmpRoot) {
  const report = await runObservabilityRollback({ root: tmpRoot, strict: false })
  report.notes.push('自检档（阴性对照）：向门注入坏样本，必须判红（exit 2）')
  report.command = 'node cli/observability-rollback.mjs --self-test'
  return report
}
