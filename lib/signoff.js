/**
 * signoff —— 第⑧步「签字门」（承担责任的存在性 + 时间戳 + 覆盖范围 + 过期）。
 *
 * 方法论出处：《AI 代码八步质量门》§②第⑧步（**M 人工**，但"存在性可 D"）+ §⑤B 第 5 条。
 *
 * 本门判的（确定性，可复现）：
 *   SG-01  **签字记录不存在**（找不到签字文件）
 *   SG-02  签字记录**不可解析**（JSON 坏掉 / 结构非法）
 *   SG-03  某条签字**缺 timestamp**（或时间戳格式非法）
 *   SG-04  某条签字的 **scope 与被审对象不一致**（scope 不覆盖被审对象的标识）
 *   SG-05  某条签字**已过期**（timestamp + maxAgeMs < 现在）
 *   SG-06  **bypass 权限存在** —— 显式披露，不隐藏（§②第⑧步："bypass 权限存在必须显式披露"）
 *   SG-07  签字记录里**没有任何有效签字**（全是缺时间戳/过期的）
 *   SG-08  缺签字人（signer/approver 字段为空）
 *
 * ★ 关于 SG-06 的口径（这是本门最重要的一条）：
 *   bypass 权限**不是"发现"，是"披露"**。
 *   有 bypass ⇒ **必须报出来**（写成一条 error 级发现，让它进红绿）；
 *   没有 bypass ⇒ 也**必须写一行"未发现 bypass 权限"**（§⑤B 第 5 条：0 findings 也要显式声明）。
 *   隐藏它比误报它危险得多 —— 所以本门**永远**在报告里留一行 bypass 结论。
 *
 * 本门**不判**的（要人判，§②第⑧步明写）：
 *   · 人**是否真的承担**、是否知情、是否被绕过 —— 本门只核"记录有没有、写得对不对"。
 *   · **平台级硬门**（CODEOWNERS 覆盖 / branch protection / required status checks /
 *     require code owner review / 最后一审 ≠ 推送人 / "Do not allow bypassing"）——
 *     那是仓库设置，不是脚本能判的。本门**明确不覆盖**。
 *   · 签字人的**权限/身份真实性** —— 不判（要查平台 API）。
 *
 * 纪律：
 *   · 每条命中必须带 `path:line` + 规则号 + 证据。
 *   · 0 findings ⇒ 显式写「未覆盖 — 复查」（§⑤B 第 5 条）。
 *   · 工具/输入缺失 ⇒ 判「转人工」（exit 3），不判通过（§⑤B 第 6 条）。
 */

import { readFile } from 'node:fs/promises'
import path from 'node:path'

import {
  bumpRule, createReport, fail, finalize, gap, line, markManual, note,
  skip as skipCoverage, warn,
} from './contract.js'
import { scanWorkspace, toLines } from './scan.js'

// ── 规则号清单 ──────────────────────────────────────────────────────────────
export const SIGN_RULE_IDS = Object.freeze([
  'SG-01', // 签字记录不存在
  'SG-02', // 签字记录不可解析
  'SG-03', // 缺 timestamp
  'SG-04', // scope 与被审对象不一致
  'SG-05', // 已过期
  'SG-06', // bypass 权限存在（显式披露）
  'SG-07', // 没有任何有效签字
  'SG-08', // 缺签字人
])

/** 各规则的人工处置口径。 */
export const SIGN_REMEDIATION = Object.freeze({
  'SG-01': '补一份签字记录（signoff.json / approvals.json），含 signer / scope / timestamp',
  'SG-02': '签字记录要能被解析：JSON 用标准 JSON；字段名用 signer/scope/timestamp（或在文档里写明口径）',
  'SG-03': '每条签字都要带 ISO 8601 时间戳 —— 没时间戳的签字无法证明它覆盖了当前这次变更',
  'SG-04': '签字的 scope 必须覆盖被审对象（组件名 / 模块 / 制品 / commit sha），否则签了也不算数',
  'SG-05': '过期签字要重新签 —— 旧签字不能给新版本背书',
  'SG-06': 'bypass 权限必须显式处置：关掉它，或写明"谁批准了这次绕过 + 为什么"',
  'SG-07': '至少要有 1 条有效签字（签字人 + scope + 未过期的时间戳）',
  'SG-08': '每条签字要有签字人（signer / approver / reviewer）',
})

// ── 签字记录识别 ───────────────────────────────────────────────────────────
const SIGNOFF_NAME = /(?:^|[-._])(?:sign[-_]?off|signoff|approvals?|approvers?|signatures?|attestations?|ack(?:nowledgements?)?)(?:[-._]|$)/i
const SIGNOFF_DIR = /(?:^|\/)(?:docs?|governance|compliance|approvals?|signoff|signoffs|audit|records?|evidence)\//i

/**
 * 判断一个文件像不像签字记录。
 *
 * @param {string} filePath
 * @returns {boolean}
 */
export function looksLikeSignoff(filePath) {
  const base = filePath.split('/').pop() ?? ''
  if (SIGNOFF_NAME.test(base)) return true
  if (SIGNOFF_DIR.test(filePath) && /\.(json|ya?ml|md|txt)$/i.test(base)) return true
  return false
}

// ── 时间戳 ─────────────────────────────────────────────────────────────────
const ISO_PATTERN = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/

/**
 * 解析一个时间戳。
 *
 * @param {*} value
 * @returns {{ok:boolean, ms:number|null, reason:string}}
 */
export function parseTimestamp(value) {
  if (value === undefined || value === null || value === '') {
    return { ok: false, ms: null, reason: '缺 timestamp' }
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return { ok: false, ms: null, reason: `timestamp 不是有限数（${value}）` }
    return { ok: true, ms: value, reason: `数字时间戳 ${value}` }
  }
  if (typeof value !== 'string') {
    return { ok: false, ms: null, reason: `timestamp 类型不对（${typeof value}）` }
  }
  const text = value.trim()
  if (!ISO_PATTERN.test(text)) {
    const parsed = Date.parse(text)
    if (Number.isNaN(parsed)) return { ok: false, ms: null, reason: `timestamp 格式不合法：${text}` }
    return { ok: true, ms: parsed, reason: `可解析的时间戳 ${text}` }
  }
  const parsed = Date.parse(text.replace(' ', 'T'))
  if (Number.isNaN(parsed)) return { ok: false, ms: null, reason: `timestamp 解析失败：${text}` }
  return { ok: true, ms: parsed, reason: `ISO 8601 时间戳 ${text}` }
}

// ── scope 一致性 ───────────────────────────────────────────────────────────
/**
 * scope 是否覆盖被审对象。
 *
 * 口径：scope 字符串里出现被审对象的**任一标识片段**（组件名 / 模块 / 制品 / sha 前缀），
 * 或 scope 写成通配（`*` / `all` / `**`）⇒ 覆盖。
 *
 * @param {string} scope
 * @param {string[]} subjects 被审对象的标识候选
 * @returns {{ok:boolean, reason:string}}
 */
export function scopeCovers(scope, subjects) {
  const text = String(scope ?? '').trim()
  if (text === '') return { ok: false, reason: 'scope 为空' }
  if (/^(\*|\*\*|all|everything|全仓|全部)$/i.test(text)) {
    return { ok: true, reason: 'scope 是通配（覆盖全部）' }
  }
  const lower = text.toLowerCase()
  for (const subject of subjects) {
    const s = String(subject ?? '').trim().toLowerCase()
    if (s === '') continue
    if (lower.includes(s)) return { ok: true, reason: `scope 覆盖被审对象 "${subject}"` }
    // sha 前缀匹配（>=7 位）
    if (/^[0-9a-f]{7,40}$/.test(s) && lower.includes(s.slice(0, 7))) {
      return { ok: true, reason: `scope 覆盖被审对象的 sha 前缀 ${s.slice(0, 7)}` }
    }
  }
  return { ok: false, reason: `scope "${text}" 不包含被审对象的任何标识（候选：${subjects.filter((s) => s !== '').join(' / ') || '无'}）` }
}

// ── bypass 检测 ────────────────────────────────────────────────────────────
/**
 * 在一份文件里找 bypass 权限痕迹。
 *
 * 覆盖：分支保护的 "allow bypass"、"Do not allow bypassing"、"bypass approvals"、
 * GitHub ruleset 的 `bypass_actors`、CODEOWNERS 之外的 admin 直推、gitleaks 之类
 * 的 "bypass" 字样。
 *
 * @param {string} text
 * @param {string} filePath
 * @returns {Array<{path:string, line:number, evidence:string, kind:string}>}
 */
export function detectBypass(text, filePath) {
  const patterns = [
    { kind: 'branch-protection-allow-bypass', re: /bypass_actors\s*:/i },
    { kind: 'allow-bypass-flag', re: /allow[_-]?bypass(?:es)?\s*[:=]\s*true/i },
    { kind: 'do-not-allow-bypassing', re: /do\s+not\s+allow\s+bypass(?:ing)?/i },
    { kind: 'bypass-approvals', re: /\bbypass[_-]?approvals?\b/i },
    { kind: 'bypass-allowance', re: /\ballow[_-]?bypass\b/i },
    { kind: 'emergency-bypass', re: /\b(?:emergency|break[-_]?glass)[_-]?bypass\b/i },
    { kind: 'bypass-token', re: /\bBYPASS(?:_[A-Z_]+)?\b/ },
  ]
  const rows = toLines(text)
  const hits = []
  for (let i = 0; i < rows.length; i += 1) {
    const raw = rows[i]
    for (const pattern of patterns) {
      if (!pattern.re.test(raw)) continue
      hits.push({
        path: filePath,
        line: i + 1,
        evidence: raw.trim().slice(0, 200),
        kind: pattern.kind,
      })
    }
  }
  return hits
}

// ── 签字记录解析 ───────────────────────────────────────────────────────────
/**
 * 把签字记录解析成条目数组。
 *
 * 支持两种形状：
 *   { signoffs: [ { signer, scope, timestamp } ] }
 *   { approvals: [ … ] } / { signatures: [ … ] }
 *   [ { signer, scope, timestamp } ]        ← 顶层就是数组
 *
 * @param {object|string} input
 * @returns {{entries:Array<object>|null, error:string|null, sourceField:string|null}}
 */
export function parseSignoffRecords(input) {
  let raw = input
  if (typeof input === 'string') {
    try {
      raw = JSON.parse(input)
    } catch (error) {
      return { entries: null, error: `JSON 解析失败：${String(error?.message ?? error)}`, sourceField: null }
    }
  }
  if (raw === null || typeof raw !== 'object') {
    return { entries: null, error: '签字记录必须是一个对象或数组', sourceField: null }
  }
  if (Array.isArray(raw)) {
    return { entries: raw, error: null, sourceField: '(顶层数组)' }
  }
  for (const field of ['signoffs', 'approvals', 'signatures', 'records', 'items', 'ack']) {
    if (Array.isArray(raw[field])) {
      return { entries: raw[field], error: null, sourceField: field }
    }
  }
  return { entries: null, error: '签字记录里找不到条目数组（signoffs / approvals / signatures / records）', sourceField: null }
}

/**
 * 从一条签字里取字段（支持多种字段名口径）。
 *
 * @param {object} entry
 * @returns {{signer:string, scope:string, timestamp:*}}
 */
export function readEntryFields(entry) {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
    return { signer: '', scope: '', timestamp: undefined }
  }
  const signer = pickString(entry, ['signer', 'approver', 'reviewer', 'approved_by', 'approvedBy', 'by', 'name', 'user'])
  const scope = pickString(entry, ['scope', 'covers', 'coverage', 'subject', 'target', 'component', 'module', 'artifact', 'area', 'path'])
  let timestamp
  for (const key of ['timestamp', 'time', 'signedAt', 'signed_at', 'date', 'at', 'createdAt', 'created_at']) {
    if (entry[key] !== undefined && entry[key] !== null && entry[key] !== '') {
      timestamp = entry[key]
      break
    }
  }
  return { signer, scope, timestamp }
}

function pickString(obj, keys) {
  for (const key of keys) {
    const value = obj[key]
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return ''
}

// ── 主流程 ─────────────────────────────────────────────────────────────────
/**
 * 跑第⑧步签字门。
 *
 * @param {object} options
 * @param {string} options.root
 * @param {string} [options.signoffPath] 显式指定签字记录（相对 root）
 * @param {string} [options.subject] 被审对象标识（组件名 / 模块 / sha）；给了才核 scope 一致性
 * @param {string[]} [options.subjects] 被审对象标识候选（多个任一命中即覆盖）
 * @param {number} [options.maxAgeMs] 签字有效期（毫秒）；给了才查 SG-05 过期
 * @param {number} [options.now] 「现在」的毫秒时间戳（测试用；省略取系统时间）
 * @param {boolean} [options.strict]
 * @returns {Promise<object>}
 */
export async function runSignoff(options = {}) {
  const root = options.root
  const report = createReport({
    gateId: 'signoff',
    step: 8,
    title: '签字门（签字记录存在 / timestamp / scope 一致 / 未过期 / bypass 显式披露）',
    root,
    command: 'node cli/signoff.mjs <root> [--signoff p] [--subject name] [--max-age-hours N]',
  })

  if (SIGN_RULE_IDS.length === 0) {
    gap(report, '规则表为空 —— 零规则评估，不判通过')
    return markManual(report, '规则表为空，零规则评估')
  }

  const now = typeof options.now === 'number' ? options.now : Date.now()
  const maxAgeMs = typeof options.maxAgeMs === 'number' ? options.maxAgeMs : null
  const subjects = [
    ...(Array.isArray(options.subjects) ? options.subjects.filter((s) => typeof s === 'string') : []),
    ...(typeof options.subject === 'string' && options.subject.trim() !== '' ? [options.subject.trim()] : []),
  ]

  const scanned = await scanWorkspace(root, {
    includeExt: options.includeExt,
    excludePathParts: options.excludePathParts,
  })
  note(report, `扫描 ${scanned.files.length} 个可审文件（统计 ${JSON.stringify(scanned.stats)}）`)
  if (scanned.stats.truncated) {
    gap(report, '文件数超过上限被截断 —— 未审到的部分不在本门覆盖范围内')
  }

  const byPath = new Map(scanned.files.map((f) => [f.path, f]))

  // ── 1. 定位签字记录 ────────────────────────────────────────────────────
  let signoffFile = null
  let signoffLabel = '(全仓未找到)'
  let signoffText = ''
  if (typeof options.signoffPath === 'string' && options.signoffPath.trim() !== '') {
    const rel = options.signoffPath.trim().replace(/\\/g, '/')
    signoffFile = byPath.get(rel) ?? null
    signoffLabel = rel
    if (signoffFile !== null) signoffText = signoffFile.text
  } else {
    const hit = scanned.files.find((f) => looksLikeSignoff(f.path))
    if (hit !== undefined) {
      signoffFile = hit
      signoffLabel = hit.path
      signoffText = hit.text
    }
  }

  if (signoffFile === null) {
    fail(report, {
      ruleId: 'SG-01',
      path: signoffLabel,
      line: 0,
      message: `找不到签字记录：${signoffLabel}`,
      evidence: `扫描 ${scanned.files.length} 个文件，按文件名/路径判据（signoff/approvals/signatures）均未命中`,
      remediation: SIGN_REMEDIATION['SG-01'],
    })
    line(report, 'fail', `找不到签字记录：${signoffLabel}`, { path: signoffLabel, ruleId: 'SG-01' })
    bumpRule(report, 'SG-01')
  } else {
    line(report, 'ok', `签字记录存在：${signoffLabel}`, { path: signoffLabel, line: 1, ruleId: 'SG-01' })
    bumpRule(report, 'SG-01')
  }

  // ── 2. 解析 ───────────────────────────────────────────────────────────
  let entries = null
  if (signoffFile !== null) {
    const parsed = parseSignoffRecords(signoffText)
    if (parsed.error !== null || parsed.entries === null) {
      fail(report, {
        ruleId: 'SG-02',
        path: signoffLabel,
        line: 1,
        message: `签字记录不可解析：${parsed.error}`,
        evidence: signoffText.slice(0, 200),
        remediation: SIGN_REMEDIATION['SG-02'],
      })
      line(report, 'fail', `签字记录不可解析：${parsed.error}`, { path: signoffLabel, line: 1, ruleId: 'SG-02' })
    } else {
      entries = parsed.entries
      note(report, `签字记录解析通过（来源字段 ${parsed.sourceField}），共 ${entries.length} 条签字条目`)
      line(report, 'ok', `签字记录可解析，共 ${entries.length} 条条目（来源 ${parsed.sourceField}）`, { path: signoffLabel, line: 1, ruleId: 'SG-02' })
    }
    bumpRule(report, 'SG-02')
  } else {
    gap(report, '没有签字记录可解析 ⇒ SG-02~SG-08 全部未评估')
    bumpRule(report, 'SG-02')
  }

  // 定位每条签字在原文里的行号（让结论带 path:line）
  //
  // 口径：先在原文里找到条目数组的起始 `[`，再按**花括号配平**算出第 n 个元素的
  // 起始位置 ⇒ 行号精确，不受"同名签字人出现多次"干扰。
  function locateEntry(index, signer) {
    if (signoffText === '') return index + 1
    const start = signoffText.indexOf('[')
    if (start < 0) return index + 1
    let depth = 0
    let elementStart = -1
    let elementIndex = 0
    let inString = false
    let escaped = false
    for (let i = start; i < signoffText.length; i += 1) {
      const ch = signoffText[i]
      if (inString) {
        if (escaped) { escaped = false; continue }
        if (ch === '\\') { escaped = true; continue }
        if (ch === '"') inString = false
        continue
      }
      if (ch === '"') { inString = true; continue }
      if (ch === '{') {
        if (depth === 0) elementStart = i
        depth += 1
        continue
      }
      if (ch === '}') {
        depth -= 1
        if (depth === 0 && elementStart >= 0) {
          if (elementIndex === index) {
            return signoffText.slice(0, elementStart).split('\n').length
          }
          elementIndex += 1
          elementStart = -1
        }
        continue
      }
    }
    return index + 1
  }

  // ── 3. 逐条签字核 ─────────────────────────────────────────────────────
  let validSignoffs = 0
  if (entries !== null) {
    report.coverage.scannable = entries.length
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i]
      const { signer, scope, timestamp } = readEntryFields(entry)
      const at = locateEntry(i, signer)
      const where = signoffLabel
      let entryValid = true

      // SG-08 签字人
      if (signer === '') {
        entryValid = false
        fail(report, {
          ruleId: 'SG-08',
          path: where,
          line: at,
          message: `第 ${i + 1} 条签字缺签字人（signer / approver / reviewer）`,
          evidence: JSON.stringify(entry).slice(0, 200),
          remediation: SIGN_REMEDIATION['SG-08'],
        })
        line(report, 'fail', `第 ${i + 1} 条签字缺签字人`, { path: where, line: at, ruleId: 'SG-08' })
      } else {
        line(report, 'ok', `第 ${i + 1} 条签字人：${signer}`, { path: where, line: at, ruleId: 'SG-08' })
      }
      bumpRule(report, 'SG-08')

      // SG-03 时间戳
      const ts = parseTimestamp(timestamp)
      if (!ts.ok) {
        entryValid = false
        fail(report, {
          ruleId: 'SG-03',
          path: where,
          line: at,
          message: `第 ${i + 1} 条签字缺 timestamp 或格式非法：${ts.reason}`,
          evidence: `signer=${signer || '(无)'} scope=${scope || '(无)'}`,
          remediation: SIGN_REMEDIATION['SG-03'],
        })
        line(report, 'fail', `第 ${i + 1} 条签字缺 timestamp（${ts.reason}）`, { path: where, line: at, ruleId: 'SG-03' })
      } else {
        line(report, 'ok', `第 ${i + 1} 条签字时间戳：${ts.reason}`, { path: where, line: at, ruleId: 'SG-03' })
      }
      bumpRule(report, 'SG-03')

      // SG-05 过期
      if (ts.ok && maxAgeMs !== null) {
        const age = now - ts.ms
        if (age > maxAgeMs) {
          entryValid = false
          const hours = Math.round((age / 3_600_000) * 100) / 100
          fail(report, {
            ruleId: 'SG-05',
            path: where,
            line: at,
            message: `第 ${i + 1} 条签字已过期（签署于 ${hours} 小时前，有效期 ${Math.round(maxAgeMs / 3_600_000)} 小时）`,
            evidence: `now=${new Date(now).toISOString()} signed=${new Date(ts.ms).toISOString()} age=${age}ms`,
            remediation: SIGN_REMEDIATION['SG-05'],
          })
          line(report, 'fail', `第 ${i + 1} 条签字已过期（${hours} 小时前）`, { path: where, line: at, ruleId: 'SG-05' })
        } else {
          const hours = Math.round((age / 3_600_000) * 100) / 100
          line(report, 'ok', `第 ${i + 1} 条签字未过期（${hours} 小时前签署）`, { path: where, line: at, ruleId: 'SG-05' })
        }
      }
      bumpRule(report, 'SG-05')

      // SG-04 scope 一致性
      if (subjects.length === 0) {
        gap(report, '未提供 --subject（被审对象标识）⇒ SG-04（scope 与被审对象一致性）未评估')
      } else {
        const covered = scopeCovers(scope, subjects)
        if (!covered.ok) {
          entryValid = false
          fail(report, {
            ruleId: 'SG-04',
            path: where,
            line: at,
            message: `第 ${i + 1} 条签字的 scope 与被审对象不一致：${covered.reason}`,
            evidence: `signer=${signer || '(无)'} scope="${scope}"`,
            remediation: SIGN_REMEDIATION['SG-04'],
          })
          line(report, 'fail', `第 ${i + 1} 条签字的 scope 与被审对象不一致：${covered.reason}`, { path: where, line: at, ruleId: 'SG-04' })
        } else {
          line(report, 'ok', `第 ${i + 1} 条签字 scope 一致：${covered.reason}`, { path: where, line: at, ruleId: 'SG-04' })
        }
        bumpRule(report, 'SG-04')
      }

      if (entryValid) {
        validSignoffs += 1
        report.coverage.audited += 1
      } else {
        skipCoverage(report, `${signoffLabel}#${i + 1}`, '该条签字未通过全部校验（不计入有效签字）')
      }
    }
  }

  // SG-07 有没有有效签字
  if (entries !== null) {
    if (validSignoffs === 0) {
      fail(report, {
        ruleId: 'SG-07',
        path: signoffLabel,
        line: 1,
        message: `签字记录里没有任何有效签字（${entries.length} 条条目全部未通过校验）`,
        evidence: `条目数 ${entries.length} / 有效 ${validSignoffs}`,
        remediation: SIGN_REMEDIATION['SG-07'],
      })
      line(report, 'fail', `没有任何有效签字（${entries.length} 条条目全部未通过校验）`, { path: signoffLabel, line: 1, ruleId: 'SG-07' })
    } else {
      line(report, 'ok', `有效签字 ${validSignoffs} 条（共 ${entries.length} 条条目）`, { path: signoffLabel, line: 1, ruleId: 'SG-07' })
    }
    bumpRule(report, 'SG-07')
  } else {
    gap(report, '签字记录不可解析 ⇒ SG-07（有没有有效签字）未评估')
    bumpRule(report, 'SG-07')
  }

  // ── 4. bypass 显式披露（★ 永远留一行结论）──────────────────────────────
  const bypassHits = []
  for (const file of scanned.files) {
    // 只看"门禁/策略"类文件：配置、CI、治理文档
    if (!/\.(ya?ml|json|toml|ini|cfg|conf|md|txt|yml)$/i.test(file.path)) continue
    if (!/(?:^|\/)(?:.github|\.gitlab|docs?|governance|infra|deploy|config|configs|policies|policy|branch|protection|ruleset|rulesets|codeowners)/i.test(file.path)) {
      // 也接受文件名本身像门禁配置的
      if (!/(?:codeowners|branch|protection|ruleset|settings|polic|protect|gate)/i.test(file.path)) continue
    }
    for (const hit of detectBypass(file.text, file.path)) {
      bypassHits.push(hit)
    }
  }

  if (bypassHits.length === 0) {
    // ★ 0 findings 也必须显式写一行（§⑤B 第 5 条）
    line(report, 'info', 'bypass 权限披露：本次扫描未发现 bypass 权限痕迹（allow-bypass / bypass_actors / bypass-approvals）', { ruleId: 'SG-06' })
    note(report, 'bypass 权限披露：未发现（这是**扫描结论**，不是"确认没有"——平台设置不在本门覆盖范围内）')
    bumpRule(report, 'SG-06')
  } else {
    for (const hit of bypassHits) {
      fail(report, {
        ruleId: 'SG-06',
        path: hit.path,
        line: hit.line,
        message: `bypass 权限存在（${hit.kind}）—— 必须显式披露，不隐藏`,
        evidence: hit.evidence,
        remediation: SIGN_REMEDIATION['SG-06'],
      })
      line(report, 'fail', `bypass 权限存在（${hit.kind}）：${hit.evidence}`, { path: hit.path, line: hit.line, ruleId: 'SG-06' })
      bumpRule(report, 'SG-06')
    }
    note(report, `bypass 权限披露：发现 ${bypassHits.length} 处 bypass 痕迹，已全部列出（不隐藏）`)
  }

  // ── 5. 未评估项（逐条说清哪部分确定性、哪部分模型 advisory、哪部分明确不覆盖）──
  // ── 确定性 ──────────────────────────────────────────────────────────
  gap(report, '【确定性】本门判的都是**事实**：签字记录**在不在**、能不能解析、每条**有没有 timestamp**、'
    + '**有没有签字人**、scope **覆不覆盖被审对象**、**过没过期**、**bypass 权限在不在** —— 同一份仓库每次跑结果一致。')
  // ── 模型 advisory ───────────────────────────────────────────────────
  gap(report, '【模型 advisory，非确定性门】人**是否真的承担 / 是否知情 / 是否被绕过**没判 —— 本门只核记录本身。')
  gap(report, '【模型 advisory，非确定性门】签字人的**身份真实性与权限**没判 —— 要查平台 API，不在本门范围。')
  // ── 明确不覆盖 ──────────────────────────────────────────────────────
  gap(report, '【明确不覆盖】**平台级硬门**：CODEOWNERS 覆盖 / branch protection / required status checks 全绿 / '
    + 'require code owner review / 最后一审 ≠ 推送人 / "Do not allow bypassing" —— 那是仓库设置，脚本判不了（§②第⑧步）。')
  if (maxAgeMs === null) {
    gap(report, '【未评估】未提供有效期（--max-age-hours）⇒ SG-05（签字过期）未评估')
  }
  if (subjects.length === 0) {
    gap(report, '【未评估】未提供被审对象标识（--subject）⇒ SG-04（scope 一致性）未评估')
  }

  finalize(report, { strict: options.strict === true })
  return report
}

/**
 * 自检档：注入一份**坏样本**（缺 timestamp / scope 不一致 / 已过期 / 缺签字人 /
 * 存在 bypass 权限），必须能红（exit 2）。这是阴性对照，不是"设计上能红"。
 *
 * @param {string} tmpRoot
 * @returns {Promise<object>}
 */
export async function runSelfTest(tmpRoot) {
  const report = await runSignoff({
    root: tmpRoot,
    subject: 'payment-service',
    maxAgeMs: 30 * 24 * 3_600_000,
    now: Date.parse('2026-11-10T00:00:00Z'),
    strict: false,
  })
  report.notes.push('自检档（阴性对照）：向门注入坏样本，必须判红（exit 2）')
  report.command = 'node cli/signoff.mjs --self-test'
  return report
}
