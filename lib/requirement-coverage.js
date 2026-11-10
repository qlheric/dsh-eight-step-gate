/**
 * requirement-coverage —— 第①步「需求覆盖账门」。
 *
 * 目标（引《AI 代码八步质量门》§②第①步 + §⑤C「覆盖账门」那条阴性对照）：
 *   需求条目 → `file:line` + 测试 id 的**映射表完整性**（缺一即红）。
 *   覆盖率 <100% ⇒ 红。
 *
 * 本门判的（确定性，可复现）：
 *   RC-01  需求**没有**任何 `file:line` 引用
 *   RC-02  需求**没有**任何 testId
 *   RC-03  引用指向的**文件不存在**（真的去读，读不到就是读不到）
 *   RC-04  引用的**行号越界**（文件行数 < 引用行号）
 *   RC-05  需求 id 缺失 / 重复
 *   RC-06  需求覆盖率 < 100%
 *   RC-07  testId 在测试文件里**找不到**（候选 —— testId 命名千奇百怪，判它对不对是人判）
 *
 * 关键纪律：**真的去读被引用的文件**，核"文件存在 + 行号在范围内"。
 *   只查格式（`refs` 数组非空）会漏掉"引用指向已删除的函数"这种最常见的假覆盖 ——
 *   需求表看着齐全，代码里那行早没了。
 *
 * 本门**不判**的（要人看 / 要别的工具）：
 *   · 需求**方向对不对**（接口/方法/参数/返回值与业务是否逐条对齐）—— 模型/人判，
 *     本门只保证"每条需求都挂着可核的落点"，不保证落点是对的。
 *   · testId 对应的测试**有没有真的测到这条需求** —— 那是第⑥步断言探针 + 变异测试的地盘。
 *   · 需求的**完整性**（有没有把需求漏进映射表）—— 本门只覆盖表里已有的条目。
 *
 * 纪律：
 *   · 每条发现必须带 `path:line`（定位到映射表里的那一条）+ 规则号 + 证据。
 *   · 0 findings ⇒ 报告必须显式写「未覆盖 — 复查」（§⑤B 第 5 条）。
 *   · 映射表缺失 / 不可解析 ⇒ 判「转人工」（exit 3），**不判通过**（§⑤B 第 6 条）。
 */

import { readFile } from 'node:fs/promises'
import path from 'node:path'

import {
  bumpRule, createReport, fail, finalize, gap, line, markManual, note,
  skip as skipCoverage, warn,
} from './contract.js'
import { scanWorkspace } from './scan.js'

// ── 规则号清单 ──────────────────────────────────────────────────────────────
/** 本门管哪几条规则（规则账按这个清单出，空清单 = 零规则评估 = 不能判绿）。 */
export const REQUIREMENT_RULE_IDS = Object.freeze([
  'RC-01', // 需求缺 file:line 引用
  'RC-02', // 需求缺 testId
  'RC-03', // 引用的文件不存在
  'RC-04', // 引用的行号越界
  'RC-05', // 需求 id 缺失 / 重复
  'RC-06', // 覆盖率 < 100%
  'RC-07', // testId 在测试文件里找不到（候选）
])

/**
 * 解析需求映射表。
 *
 * 支持两种输入：
 *   · 对象（工具面直接传 JSON）
 *   · 文件路径（CLI 传，JSON 文本）
 *
 * @param {string|object} input
 * @returns {{map: object|null, error: string|null}}
 */
export function parseRequirementMap(input) {
  let raw = input
  if (typeof input === 'string') {
    try {
      raw = JSON.parse(input)
    } catch (error) {
      return { map: null, error: `JSON 解析失败：${String(error?.message ?? error)}` }
    }
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { map: null, error: '映射表必须是一个 JSON 对象（形如 { requirements: [...] }）' }
  }
  if (!Array.isArray(raw.requirements)) {
    return { map: null, error: '映射表缺 requirements 数组' }
  }
  return { map: raw, error: null }
}

/** 数一个文本有多少行（末尾换行不算多一行）。 */
export function countLines(text) {
  if (text === '') return 0
  const normalized = text.endsWith('\n') ? text.slice(0, -1) : text
  return normalized.split('\n').length
}

/** 把一个 ref 规整成 `{ file, line }`。支持 `{file, line}` 与 `"path:line"` 两种写法。 */
export function normalizeRef(ref) {
  if (typeof ref === 'string') {
    const match = /^(.*?):(\d+)$/.exec(ref.trim())
    if (match === null) return { file: ref.trim(), line: null }
    return { file: match[1], line: Number(match[2]) }
  }
  if (ref === null || typeof ref !== 'object') return { file: null, line: null }
  const file = typeof ref.file === 'string' ? ref.file.trim() : (typeof ref.path === 'string' ? ref.path.trim() : null)
  const rawLine = ref.line ?? ref.ln ?? ref.lineNumber
  const line = typeof rawLine === 'number' && Number.isInteger(rawLine) ? rawLine : null
  return { file, line }
}

/** POSIX 化。 */
function toPosix(p) {
  return String(p).split('\\').join('/')
}

// ── testId 抽取（RC-07 用；抽取不到也不算错，只作候选）────────────────────────
const TEST_ID_PATTERNS = Object.freeze([
  /\b(?:it|test|specify)\s*\(\s*['"`]([^'"`\n]{1,200})['"`]/g,
  /\b(?:it|test|describe)\s*\.\s*(?:skip|only|todo)\s*\(\s*['"`]([^'"`\n]{1,200})['"`]/g,
  /\bdef\s+(test_[A-Za-z0-9_]{1,120})\s*\(/g,
  /\bfunc\s+(Test[A-Za-z0-9_]{1,120})\s*\(/g,
  /\b(?:public\s+)?void\s+(test[A-Za-z0-9_]{1,120})\s*\(/g,
  /\bfn\s+(test_[A-Za-z0-9_]{1,120})\s*\(/g,
  /\bdescribe\s*\(\s*['"`]([^'"`\n]{1,200})['"`]/g,
])

/**
 * 从一份测试文件文本里抽出全部 test id。
 *
 * @param {string} text
 * @returns {Set<string>}
 */
export function extractTestIds(text) {
  const ids = new Set()
  for (const pattern of TEST_ID_PATTERNS) {
    const re = new RegExp(pattern.source, pattern.flags)
    let match
    while ((match = re.exec(text)) !== null) {
      if (match[1]) ids.add(match[1].trim())
      if (match[0].length === 0) re.lastIndex += 1
    }
  }
  return ids
}

/** 是不是测试文件（路径判据，与第一批 assertion-probe 同口径）。 */
function isTestFilePath(filePath) {
  const p = filePath.toLowerCase()
  if (/(^|\/)(tests?|__tests__|spec|specs|testing)\//.test(p)) return true
  if (/\.(test|spec)\.[a-z0-9]+$/.test(p)) return true
  if (/^test_.*\.py$/.test(p)) return true
  if (/_test\.(py|go|rb|ts|js)$/.test(p)) return true
  return false
}

/**
 * 本门的「未评估项」—— **逐条说清哪部分确定性、哪部分模型 advisory、哪部分明确不覆盖**。
 *
 * 抽成函数是为了让"提前 return（转人工）"的路径也带上这几行 ——
 * 收件人不该因为路径不同就看不到本门的边界。
 *
 * @param {object} report
 */
function addAdvisoryGaps(report) {
  // ── 确定性（这条门真的判了，且判的是事实）──────────────────────────
  gap(report, '【确定性】本门判的都是**事实**：映射表里每条需求有没有 file:line 引用 / 有没有 testId、'
    + '被引用的文件**真的存在吗**、引用的行号**在文件行数范围内吗**、需求 id 有没有重复、覆盖率是不是 100% —— '
    + '同一份代码每次跑结果一致。')
  // ── 模型 advisory（判"对不对"要人/模型看）──────────────────────────
  gap(report, '【模型 advisory，非确定性门】需求条目 ↔ 实现**是不是真的对得上**没判 —— '
    + '接口/方法/参数/返回值与业务语义是否逐条对齐、方向对不对，**必须模型/人判**，本门只保证"每条需求都挂着可核的落点"。')
  gap(report, '【模型 advisory，非确定性门】testId 对应的测试**有没有真的测到这条需求**没判 —— '
    + '那是第⑥步断言探针 + 变异测试的地盘；本门只核 testId 在测试文件里"找不找得到"（找不到只作候选）。')
  gap(report, '【模型 advisory，非确定性门】引用那一行**是不是这条需求的实现**没判 —— '
    + '本门只核「文件存在 + 行号在范围内」，不核那行的语义。')
  // ── 明确不覆盖 ──────────────────────────────────────────────────────
  gap(report, '【明确不覆盖】需求的**完整性**（有没有需求根本没进映射表）—— 本门只覆盖表里已有的条目。')
}

/**
 * 跑第①步需求覆盖账门。
 *
 * @param {object} options
 * @param {string} options.root 被审项目根目录
 * @param {object} [options.map] 需求映射表对象（工具面直接传）
 * @param {string} [options.mapPath] 需求映射表文件路径（CLI 传；相对 root 解析）
 * @param {boolean} [options.verifyTestIds=true] 是否核 testId 在测试文件里能找到
 * @param {number} [options.now] 「现在」的毫秒时间戳（测试用；省略取系统时间）
 * @returns {Promise<object>} 门报告
 */
export async function runRequirementCoverage(options = {}) {
  const root = options.root
  const report = createReport({
    gateId: 'requirement-coverage',
    step: 1,
    title: '需求覆盖账门（需求 → file:line + testId 映射表完整性）',
    root,
    command: 'node cli/requirement-coverage.mjs <root> --map requirements.json [--no-verify-test-ids]',
  })

  // F4 对策：零规则评估必须被识别，而不是绿得莫名其妙。
  if (REQUIREMENT_RULE_IDS.length === 0) {
    gap(report, '规则表为空 —— 零规则评估，不判通过')
    return markManual(report, '规则表为空，零规则评估')
  }

  // ── 1. 取映射表 ────────────────────────────────────────────────────────
  let mapInput = options.map ?? null
  let mapPathLabel = '(内联)'
  if (mapInput === null && typeof options.mapPath === 'string' && options.mapPath.trim() !== '') {
    const absolute = path.isAbsolute(options.mapPath)
      ? options.mapPath
      : path.join(root, options.mapPath)
    try {
      mapInput = await readFile(absolute, 'utf8')
      mapPathLabel = toPosix(path.relative(root, absolute).split(path.sep).join('/')) || path.basename(absolute)
    } catch (error) {
      gap(report, `读不到需求映射表：${options.mapPath}（${String(error?.message ?? error)}）`)
      return markManual(report, `需求映射表读不到：${options.mapPath}（输入不成立，不判通过）`)
    }
  }
  if (mapInput === null) {
    gap(report, '未提供需求映射表（--map / map 参数）⇒ 本门无对象可判')
    return markManual(report, '未提供需求映射表 —— 门判不了，不判通过')
  }

  const { map, error } = parseRequirementMap(mapInput)
  if (error !== null) {
    gap(report, `需求映射表不成立：${error}`)
    return markManual(report, `需求映射表不成立：${error}`)
  }
  note(report, `需求映射表已加载（${mapPathLabel}），共 ${map.requirements.length} 条需求条目`)

  // 映射表原文（用来给"需求条目"定位行号，让结论带 path:line）
  let mapText = ''
  if (typeof mapInput === 'string') {
    mapText = mapInput
  } else if (typeof options.mapPath === 'string' && options.mapPath.trim() !== '') {
    try {
      const absolute = path.isAbsolute(options.mapPath) ? options.mapPath : path.join(root, options.mapPath)
      mapText = await readFile(absolute, 'utf8')
    } catch {
      mapText = ''
    }
  }

  /** 在映射表原文里找某个需求 id 出现的行号（找不到就退回 1）。 */
  function locateRequirement(id) {
    if (mapText === '' || typeof id !== 'string' || id === '') return 1
    const needle = `"${id}"`
    const index = mapText.indexOf(needle)
    if (index < 0) return 1
    return mapText.slice(0, index).split('\n').length
  }

  // ── 2. 扫测试文件（RC-07 用；可选）──────────────────────────────────────
  const verifyTestIds = options.verifyTestIds !== false
  let testIdIndex = null
  let testFileCount = 0
  if (verifyTestIds) {
    const scanned = await scanWorkspace(root, { includeExt: options.includeExt })
    const testFiles = scanned.files.filter((f) => isTestFilePath(f.path))
    testFileCount = testFiles.length
    testIdIndex = new Map()
    for (const file of testFiles) {
      for (const id of extractTestIds(file.text)) {
        if (!testIdIndex.has(id)) testIdIndex.set(id, file.path)
      }
    }
    note(report, `测试文件 ${testFileCount} 个，抽到 ${testIdIndex.size} 个 test id（用于 RC-07 候选核对）`)
    if (testFileCount === 0) {
      gap(report, '扫描到 0 个测试文件 ⇒ RC-07（testId 找不到）无法评估 —— 不是"通过"')
    }
  } else {
    gap(report, '已关闭 --no-verify-test-ids ⇒ RC-07（testId 找不到）未评估')
  }

  // ── 3. 逐条需求核 ──────────────────────────────────────────────────────
  const requirements = map.requirements
  report.coverage.scannable = requirements.length

  const seenIds = new Map()
  let passed = 0
  let skipped = 0

  for (let i = 0; i < requirements.length; i += 1) {
    const req = requirements[i]
    const position = `requirements[${i}]`

    // 条目结构非法 ⇒ 跳过（门判不了 ⇒ 不能算覆盖）
    if (req === null || typeof req !== 'object' || Array.isArray(req)) {
      skipped += 1
      skipCoverage(report, position, '条目不是对象 —— 无法判定')
      fail(report, {
        ruleId: 'RC-05',
        path: mapPathLabel,
        line: 1,
        message: `${position} 不是对象（期望 { id, text, refs, testIds }）`,
        evidence: JSON.stringify(req).slice(0, 120),
        remediation: '把这条改成合法的需求条目，或从映射表里删掉',
      })
      line(report, 'fail', `${position} 不是对象 —— 无法判定`, { path: mapPathLabel, ruleId: 'RC-05' })
      bumpRule(report, 'RC-05')
      continue
    }

    const id = typeof req.id === 'string' ? req.id.trim() : ''
    const where = mapPathLabel
    const at = locateRequirement(id)

    if (id === '') {
      skipped += 1
      skipCoverage(report, position, '缺 id —— 无法判定')
      fail(report, {
        ruleId: 'RC-05',
        path: where,
        line: at,
        message: `${position} 缺需求 id —— 无法判定`,
        evidence: JSON.stringify(req).slice(0, 120),
        remediation: '给每条需求一个稳定 id（映射表的主键，缺了就没法追踪覆盖率）',
      })
      line(report, 'fail', `${position} 缺需求 id —— 无法判定`, { path: where, line: at, ruleId: 'RC-05' })
      bumpRule(report, 'RC-05')
      continue
    }

    if (seenIds.has(id)) {
      fail(report, {
        ruleId: 'RC-05',
        path: where,
        line: at,
        message: `需求 id 重复：${id}（已在 ${seenIds.get(id)} 出现过）`,
        evidence: `重复 id ${id}`,
        remediation: '需求 id 必须唯一，否则覆盖率统计会串',
      })
      line(report, 'fail', `需求 id 重复：${id}`, { path: where, line: at, ruleId: 'RC-05' })
      bumpRule(report, 'RC-05')
    } else {
      seenIds.set(id, position)
    }

    // ── refs ───────────────────────────────────────────────────────────
    const rawRefs = Array.isArray(req.refs) ? req.refs : (Array.isArray(req.references) ? req.references : [])
    let validRefs = 0
    let refsBroken = false

    if (rawRefs.length === 0) {
      refsBroken = true
      fail(report, {
        ruleId: 'RC-01',
        path: where,
        line: at,
        message: `需求 ${id} 没有任何 file:line 引用`,
        evidence: `refs 条目数 ${rawRefs.length}`,
        remediation: '给这条需求挂上实现它的代码位置（file:line），一条都没有等于没法核',
      })
      line(report, 'fail', `需求 ${id} 没有 file:line 引用`, { path: where, line: at, ruleId: 'RC-01' })
      bumpRule(report, 'RC-01')
    } else {
      for (const rawRef of rawRefs) {
        const ref = normalizeRef(rawRef)
        if (ref.file === null || ref.file === '') {
          refsBroken = true
          fail(report, {
            ruleId: 'RC-01',
            path: where,
            line: at,
            message: `需求 ${id} 的引用条目没有 file 字段`,
            evidence: JSON.stringify(rawRef).slice(0, 120),
            remediation: '引用写成 { file, line } 或 "path:line"',
          })
          line(report, 'fail', `需求 ${id} 的引用条目没有 file 字段`, { path: where, line: at, ruleId: 'RC-01' })
          bumpRule(report, 'RC-01')
          continue
        }
        if (ref.line === null) {
          refsBroken = true
          fail(report, {
            ruleId: 'RC-01',
            path: where,
            line: at,
            message: `需求 ${id} 的引用 ${ref.file} 缺行号`,
            evidence: JSON.stringify(rawRef).slice(0, 120),
            remediation: '引用必须精确到行（file:line），只给文件等于没法核',
          })
          line(report, 'fail', `需求 ${id} 的引用 ${ref.file} 缺行号`, { path: where, line: at, ruleId: 'RC-01' })
          bumpRule(report, 'RC-01')
          continue
        }

        // ★ 真的去读被引用的文件
        const absolute = path.isAbsolute(ref.file) ? ref.file : path.join(root, ref.file)
        let content = null
        let readError = null
        try {
          content = await readFile(absolute, 'utf8')
        } catch (error) {
          readError = error
        }
        if (content === null) {
          refsBroken = true
          const code = readError?.code ?? 'UNKNOWN'
          fail(report, {
            ruleId: 'RC-03',
            path: where,
            line: at,
            message: `需求 ${id} 引用的文件读不到：${ref.file}（${code}）`,
            evidence: `引用 ${ref.file}:${ref.line}；读取失败 ${code}`,
            remediation: '引用必须指向真实存在的文件 —— 已删除/已改名的函数不该还被引用',
          })
          line(report, 'fail', `需求 ${id} 引用的文件读不到：${ref.file}（${code}）`, { path: where, line: at, ruleId: 'RC-03' })
          bumpRule(report, 'RC-03')
          continue
        }

        const total = countLines(content)
        if (ref.line < 1 || ref.line > total) {
          refsBroken = true
          fail(report, {
            ruleId: 'RC-04',
            path: where,
            line: at,
            message: `需求 ${id} 的引用 ${ref.file}:${ref.line} 越界（该文件共 ${total} 行）`,
            evidence: `引用行 ${ref.line} / 文件行数 ${total}`,
            remediation: '行号超出范围 ⇒ 引用的代码已经不在那儿了，重新定位',
          })
          line(report, 'fail', `需求 ${id} 的引用 ${ref.file}:${ref.line} 越界（共 ${total} 行）`, { path: where, line: at, ruleId: 'RC-04' })
          bumpRule(report, 'RC-04')
          continue
        }

        validRefs += 1
        line(report, 'ok', `需求 ${id} 引用 ${ref.file}:${ref.line} —— 文件存在、行号在范围内（共 ${total} 行）`, {
          path: where,
          line: at,
          ruleId: 'RC-03',
        })
        bumpRule(report, 'RC-03')
        bumpRule(report, 'RC-04')
      }
    }

    // ── testIds ────────────────────────────────────────────────────────
    const rawTestIds = Array.isArray(req.testIds) ? req.testIds : []
    const testIds = rawTestIds.filter((t) => typeof t === 'string' && t.trim() !== '').map((t) => t.trim())
    if (testIds.length === 0) {
      fail(report, {
        ruleId: 'RC-02',
        path: where,
        line: at,
        message: `需求 ${id} 没有任何 testId`,
        evidence: `testIds 条目数 ${rawTestIds.length}`,
        remediation: '每条需求至少挂一个能验它的测试 id —— 没有测试 id 的需求没人能证明它实现了',
      })
      line(report, 'fail', `需求 ${id} 没有 testId`, { path: where, line: at, ruleId: 'RC-02' })
      bumpRule(report, 'RC-02')
    } else {
      line(report, 'ok', `需求 ${id} 挂了 ${testIds.length} 个 testId：${testIds.join('、')}`, { path: where, line: at, ruleId: 'RC-02' })
      bumpRule(report, 'RC-02')

      // RC-07 候选：testId 在测试文件里能不能找到
      if (verifyTestIds && testIdIndex !== null) {
        for (const testId of testIds) {
          if (testIdIndex.has(testId)) {
            line(report, 'ok', `需求 ${id} 的 testId "${testId}" 在测试文件里找到了`, { path: where, line: at, ruleId: 'RC-07' })
          } else {
            warn(report, {
              ruleId: 'RC-07',
              path: where,
              line: at,
              message: `需求 ${id} 的 testId "${testId}" 在测试文件里没找到 —— 候选，需人确认（命名可能是别名/参数化写法）`,
              evidence: `testId "${testId}" 未出现在 ${testFileCount} 个测试文件的用例声明里`,
              remediation: '核对测试 id 的实际写法；确认它真的测了这条需求（这条属模型/人判断，非确定性门）',
            })
            line(report, 'warn', `需求 ${id} 的 testId "${testId}" 在测试文件里没找到（候选）`, { path: where, line: at, ruleId: 'RC-07' })
          }
          bumpRule(report, 'RC-07')
        }
      }
    }

    // ── 计入覆盖账 ─────────────────────────────────────────────────────
    // 「已核」= 这条需求**核过了且合规**（≥1 个真实存在的 file:line 引用 + ≥1 个 testId）。
    const requirementOk = validRefs >= 1 && testIds.length >= 1 && !refsBroken
    if (requirementOk) {
      passed += 1
      report.coverage.audited += 1
    }
  }

  // ── 4. 覆盖率收口 ───────────────────────────────────────────────────────
  const total = requirements.length
  const coveragePercent = total === 0 ? 0 : Math.round((passed / total) * 10000) / 100
  note(report, `需求 ${total} 条 / 已核 ${passed} 条 / 跳过 ${skipped} 条 / 需求覆盖率 ${coveragePercent}%`)

  if (total === 0) {
    // fail-closed（§⑤B 第 6 条）：映射表里一条需求都没有 ⇒ 无对象可判，
    // 不能"绿得莫名其妙"。判「转人工」而不是「通过」。
    gap(report, '映射表里 0 条需求 ⇒ 无对象可判（不是"通过"）')
    line(report, 'info', '映射表里 0 条需求 —— 无对象可判')
    bumpRule(report, 'RC-06')
    addAdvisoryGaps(report)
    finalize(report, { strict: options.strict === true })
    return markManual(report, '需求映射表里 0 条需求 —— 无对象可判，不判通过')
  }

  if (passed < total) {
    fail(report, {
      ruleId: 'RC-06',
      path: mapPathLabel,
      line: 1,
      message: `需求覆盖率 ${passed}/${total} = ${coveragePercent}%（<100%）`,
      evidence: `已核 ${passed} / 总数 ${total} / 跳过 ${skipped}`,
      remediation: '把缺引用/缺 testId 的需求补齐到 100%，或在映射表里写明为什么这条可以豁免',
    })
    line(report, 'fail', `需求覆盖率 ${passed}/${total} = ${coveragePercent}%（<100%）`, { path: mapPathLabel, line: 1, ruleId: 'RC-06' })
    bumpRule(report, 'RC-06')
  } else {
    line(report, 'ok', `需求覆盖率 ${passed}/${total} = 100%`, { path: mapPathLabel, line: 1, ruleId: 'RC-06' })
    bumpRule(report, 'RC-06')
  }

  // 规则账：每条规则都记一次"已审"（表加载了、扫过了，就是审过了）
  for (const ruleId of REQUIREMENT_RULE_IDS) {
    if (report.rules.get(ruleId)?.audited === undefined) bumpRule(report, ruleId)
  }

  // ── 5. 未评估项（明写本门**不**覆盖什么）──────────────────────────────
  addAdvisoryGaps(report)

  finalize(report, { strict: options.strict === true })
  return report
}

/**
 * 自检档：注入一份**坏样本**（缺引用 / 缺 testId / 引用文件不存在 / 行号越界 / id 重复），
 * 必须能红（exit 2）。这是阴性对照，不是"设计上能红"。
 *
 * @param {string} tmpRoot 坏样本所在的临时目录
 * @returns {Promise<object>} 门报告
 */
export async function runSelfTest(tmpRoot) {
  const map = {
    requirements: [
      { id: 'REQ-001', text: '用户可以登录', refs: [{ file: 'src/auth.js', line: 3 }], testIds: ['登录成功'] },
      { id: 'REQ-002', text: '订单要算总价', refs: [], testIds: [] },
      { id: 'REQ-003', text: '退款要落库', refs: [{ file: 'src/gone.js', line: 10 }], testIds: ['退款落库'] },
      { id: 'REQ-004', text: '库存要扣减', refs: [{ file: 'src/auth.js', line: 9999 }], testIds: ['库存扣减'] },
      { id: 'REQ-001', text: '重复 id', refs: [{ file: 'src/auth.js', line: 1 }], testIds: ['登录成功'] },
    ],
  }
  const report = await runRequirementCoverage({ root: tmpRoot, map, verifyTestIds: false })
  report.notes.push('自检档（阴性对照）：向门注入坏样本，必须判红（exit 2）')
  report.command = 'node cli/requirement-coverage.mjs --self-test'
  return report
}
