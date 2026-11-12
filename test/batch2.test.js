/**
 * 第二批四道门（①②⑦⑧）的单元测试。
 *
 * 纪律（同第一批）：每道门至少有一条"**门能红**"的测试 ——
 * 断言必须真的调门、真的看 exitCode，不许写"设计上能红"。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { EXIT } from '../lib/contract.js'
import {
  countLines, extractTestIds, normalizeRef, parseRequirementMap, runRequirementCoverage,
} from '../lib/requirement-coverage.js'
import {
  detectDivisionRisks, detectIndexRisks, detectSharedStateRisks, detectSwallowedCatch,
  detectTimeoutRisks, runEdgeConditions, stripCommentsAndStrings,
} from '../lib/edge-conditions.js'
import {
  checkHelpSupported, checkRollbackNotEmpty, checkRunbookParsable, looksLikeRollback,
  looksLikeRunbook, runObservabilityRollback,
} from '../lib/observability-rollback.js'
import {
  detectBypass, parseSignoffRecords, parseTimestamp, runSignoff, scopeCovers,
} from '../lib/signoff.js'

async function fixture(files) {
  const root = await mkdtemp(path.join(tmpdir(), 'esg-b2-'))
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(root, relative)
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, content, 'utf8')
  }
  return root
}

// ══════════════════════════════════════════════════════════════════════════
// ① 需求覆盖账门
// ══════════════════════════════════════════════════════════════════════════

test('① 映射表解析：坏输入不静默通过', () => {
  assert.equal(parseRequirementMap('{ not json').error !== null, true)
  assert.equal(parseRequirementMap('[]').error !== null, true)
  assert.equal(parseRequirementMap('{}').error !== null, true)
  const ok = parseRequirementMap('{"requirements":[{"id":"R1"}]}')
  assert.equal(ok.error, null)
  assert.equal(ok.map.requirements.length, 1)
})

test('① 行数统计与引用归一化', () => {
  assert.equal(countLines('a\nb\nc'), 3)
  assert.equal(countLines('a\nb\nc\n'), 3)
  assert.equal(countLines(''), 0)
  assert.deepEqual(normalizeRef({ file: 'a.js', line: 3 }), { file: 'a.js', line: 3 })
  assert.deepEqual(normalizeRef('src/a.js:12'), { file: 'src/a.js', line: 12 })
  assert.deepEqual(normalizeRef('src/a.js'), { file: 'src/a.js', line: null })
})

test('① testId 抽取', () => {
  const ids = extractTestIds("test('用户能登录', () => {})\ndescribe('订单', () => {})\n")
  assert.equal(ids.has('用户能登录'), true)
  assert.equal(ids.has('订单'), true)
})

test('① 门能红：需求缺 file:line 引用 ⇒ RED', async () => {
  const root = await fixture({ 'src/a.js': 'export const a = 1\n' })
  try {
    const report = await runRequirementCoverage({
      root,
      map: { requirements: [{ id: 'R1', text: 'x', refs: [], testIds: ['t'] }] },
      verifyTestIds: false,
    })
    assert.equal(report.exitCode, EXIT.RED)
    assert.equal(report.findings.some((f) => f.ruleId === 'RC-01'), true)
    assert.equal(report.findings.some((f) => f.ruleId === 'RC-06'), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('① 门能红：需求缺 testId ⇒ RED', async () => {
  const root = await fixture({ 'src/a.js': 'export const a = 1\n' })
  try {
    const report = await runRequirementCoverage({
      root,
      map: { requirements: [{ id: 'R1', text: 'x', refs: [{ file: 'src/a.js', line: 1 }], testIds: [] }] },
      verifyTestIds: false,
    })
    assert.equal(report.exitCode, EXIT.RED)
    assert.equal(report.findings.some((f) => f.ruleId === 'RC-02'), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('① 门能红：引用的文件不存在 ⇒ RED（真的去读，读不到就是读不到）', async () => {
  const root = await fixture({ 'src/a.js': 'export const a = 1\n' })
  try {
    const report = await runRequirementCoverage({
      root,
      map: { requirements: [{ id: 'R1', text: 'x', refs: [{ file: 'src/nope.js', line: 1 }], testIds: ['t'] }] },
      verifyTestIds: false,
    })
    assert.equal(report.exitCode, EXIT.RED)
    const hit = report.findings.find((f) => f.ruleId === 'RC-03')
    assert.notEqual(hit, undefined)
    assert.match(hit.message, /ENOENT|读不到/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('① 门能红：引用的行号越界 ⇒ RED', async () => {
  const root = await fixture({ 'src/a.js': 'export const a = 1\n' })
  try {
    const report = await runRequirementCoverage({
      root,
      map: { requirements: [{ id: 'R1', text: 'x', refs: [{ file: 'src/a.js', line: 9999 }], testIds: ['t'] }] },
      verifyTestIds: false,
    })
    assert.equal(report.exitCode, EXIT.RED)
    assert.equal(report.findings.some((f) => f.ruleId === 'RC-04'), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('① 门能红：需求 id 重复 ⇒ RED', async () => {
  const root = await fixture({ 'src/a.js': 'export const a = 1\n' })
  try {
    const report = await runRequirementCoverage({
      root,
      map: {
        requirements: [
          { id: 'R1', text: 'x', refs: [{ file: 'src/a.js', line: 1 }], testIds: ['t'] },
          { id: 'R1', text: 'y', refs: [{ file: 'src/a.js', line: 1 }], testIds: ['t'] },
        ],
      },
      verifyTestIds: false,
    })
    assert.equal(report.exitCode, EXIT.RED)
    assert.equal(report.findings.some((f) => f.ruleId === 'RC-05'), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('① 全覆盖 ⇒ GREEN（证明门不是"见谁都红"）', async () => {
  const root = await fixture({ 'src/a.js': 'export const a = 1\nexport const b = 2\n' })
  try {
    const report = await runRequirementCoverage({
      root,
      map: { requirements: [{ id: 'R1', text: 'x', refs: [{ file: 'src/a.js', line: 1 }], testIds: ['t'] }] },
      verifyTestIds: false,
    })
    assert.equal(report.exitCode, EXIT.GREEN)
    assert.equal(report.coverage.audited, 1)
    assert.equal(report.coverage.scannable, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('① 映射表缺失 ⇒ 转人工（exit 3），不是通过', async () => {
  const root = await fixture({ 'src/a.js': 'x\n' })
  try {
    const report = await runRequirementCoverage({ root })
    assert.equal(report.exitCode, EXIT.MANUAL)
    assert.equal(report.status, 'MANUAL')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('① 报告里必须明写「模型 advisory，非确定性门」', async () => {
  const root = await fixture({ 'src/a.js': 'x\n' })
  try {
    const report = await runRequirementCoverage({ root, map: { requirements: [] } })
    assert.equal(report.gaps.some((g) => g.includes('模型 advisory，非确定性门')), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// ── 跨门：四道门都必须写清「确定性 / 模型 advisory / 明确不覆盖」三段 ──────────

test('跨门：四道门都必须写清【确定性】/【模型 advisory】/【明确不覆盖】三段', async () => {
  const root = await fixture({
    'src/a.js': 'export const a = 1\n',
    'docs/runbook.md': '# 手册\n1. 检查\n',
    'docs/signoff.json': '{ "signoffs": [] }',
  })
  try {
    const reports = [
      await runRequirementCoverage({ root, map: { requirements: [] } }),
      await runEdgeConditions({ root }),
      await runObservabilityRollback({ root }),
      await runSignoff({ root }),
    ]
    for (const report of reports) {
      const joined = report.gaps.join('\n')
      assert.equal(joined.includes('【确定性】'), true, `${report.gateId} 缺【确定性】段`)
      assert.equal(joined.includes('【模型 advisory，非确定性门】'), true, `${report.gateId} 缺【模型 advisory】段`)
      assert.equal(joined.includes('【明确不覆盖】'), true, `${report.gateId} 缺【明确不覆盖】段`)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('跨门：②⑦⑧三道门同样必须明写「模型 advisory，非确定性门」（不只第①步）', async () => {
  const root = await fixture({
    'src/a.js': 'export const a = 1\n',
    'docs/runbook.md': '# 手册\n1. 检查\n',
    'docs/signoff.json': '{ "signoffs": [] }',
  })
  try {
    for (const report of [
      await runEdgeConditions({ root }),
      await runObservabilityRollback({ root }),
      await runSignoff({ root }),
    ]) {
      assert.equal(
        report.gaps.some((g) => g.includes('模型 advisory，非确定性门')),
        true,
        `${report.gateId} 的报告里没有「模型 advisory，非确定性门」`,
      )
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// ══════════════════════════════════════════════════════════════════════════
// ② 边界条件门
// ══════════════════════════════════════════════════════════════════════════

test('② 剥注释与字符串：保留行结构', () => {
  const code = stripCommentsAndStrings('const a = 1 // 行注释\nconst b = "字符串里的 // 不是注释"\n')
  assert.equal(code.length, 3)
  assert.equal(code[0], 'const a = 1 ')
  assert.equal(code[1].includes('字符串'), false)
})

test('② 除零：有守卫 ⇒ 不报；无守卫 ⇒ 报', () => {
  const guarded = stripCommentsAndStrings('if (b === 0) throw new Error()\nconst r = a / b\n')
  assert.equal(detectDivisionRisks(guarded, guarded.join('\n')).length, 0)

  const bare = stripCommentsAndStrings('const r = a / b\n')
  const hits = detectDivisionRisks(bare, bare.join('\n'))
  assert.equal(hits.length >= 1, true)
  assert.equal(hits[0].ruleId, 'EC-01')
})

test('② 除零：字面量分母不报', () => {
  const code = stripCommentsAndStrings('const r = a / 2\n')
  assert.equal(detectDivisionRisks(code, code.join('\n')).length, 0)
})

test('② 索引访问：有边界检查 ⇒ 不报', () => {
  const guarded = stripCommentsAndStrings('function f(items, i) {\n  if (i >= items.length) return null\n  return items[i]\n}\n')
  assert.equal(detectIndexRisks(guarded, guarded.join('\n')).length, 0)

  const bare = stripCommentsAndStrings('function f(items, i) {\n  return items[i]\n}\n')
  assert.equal(detectIndexRisks(bare, bare.join('\n')).length >= 1, true)
})

test('② timeout：文件里有 timeout 线索 ⇒ 不报', () => {
  const withTimeout = stripCommentsAndStrings('const res = await fetch(url, { timeout: 5000 })\n')
  assert.equal(detectTimeoutRisks(withTimeout, withTimeout.join('\n')).length, 0)

  const bare = stripCommentsAndStrings('const res = await fetch(url)\n')
  assert.equal(detectTimeoutRisks(bare, bare.join('\n')).length >= 1, true)
})

test('② catch 吞异常：记录了就不报', () => {
  const logged = stripCommentsAndStrings('try {\n  f()\n} catch (e) {\n  logger.error(e)\n}\n')
  assert.equal(detectSwallowedCatch(logged).length, 0)

  const bare = stripCommentsAndStrings('try {\n  f()\n} catch (e) {\n}\n')
  const hits = detectSwallowedCatch(bare)
  assert.equal(hits.length >= 1, true)
  assert.equal(hits[0].ruleId, 'EC-05')
})

test('② 共享状态：有锁 ⇒ 不报', () => {
  const locked = stripCommentsAndStrings('const lock = new Mutex()\nlet total = 0\ntotal = total + 1\n')
  assert.equal(detectSharedStateRisks(locked, locked.join('\n')).length, 0)

  const bare = stripCommentsAndStrings('let total = 0\ntotal = total + 1\n')
  assert.equal(detectSharedStateRisks(bare, bare.join('\n')).length >= 1, true)
})

test('② 门能红：坏样本 ⇒ RED', async () => {
  const root = await fixture({
    'src/bad.js': 'export function ratio(a, b) {\n  return a / b\n}\n',
  })
  try {
    const report = await runEdgeConditions({ root })
    assert.equal(report.exitCode, EXIT.RED)
    assert.equal(report.findings.some((f) => f.ruleId === 'EC-01'), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('② 门能红：catch 吞异常 ⇒ RED', async () => {
  const root = await fixture({
    'src/bad.js': 'export function f() {\n  try {\n    g()\n  } catch (e) {\n  }\n}\n',
  })
  try {
    const report = await runEdgeConditions({ root })
    assert.equal(report.exitCode, EXIT.RED)
    assert.equal(report.findings.some((f) => f.ruleId === 'EC-05'), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('② 候选级默认只警告，strict 才升级', async () => {
  const root = await fixture({
    'src/w.js': 'export function f(items, i) {\n  return items[i].name\n}\n',
  })
  try {
    const loose = await runEdgeConditions({ root })
    assert.equal(loose.exitCode, EXIT.GREEN)
    assert.equal(loose.findings.some((f) => f.ruleId === 'EC-02'), true)
    const strict = await runEdgeConditions({ root, strict: true })
    assert.equal(strict.exitCode, EXIT.RED)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('② 报告里必须明写 PBT / 变异测试未做', async () => {
  const root = await fixture({ 'src/a.js': 'export const a = 1\n' })
  try {
    const report = await runEdgeConditions({ root })
    assert.equal(report.gaps.some((g) => g.includes('PBT')), true)
    assert.equal(report.gaps.some((g) => g.includes('模型 advisory，非确定性门')), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('② 外部命令插拔位：退出码非 0 ⇒ 红', async () => {
  const root = await fixture({ 'src/a.js': 'export const a = 1\n' })
  try {
    const report = await runEdgeConditions({
      root,
      externalCommands: [{ label: 'fake-pbt', command: process.execPath, args: ['-e', 'process.exit(1)'] }],
    })
    assert.equal(report.exitCode, EXIT.RED)
    assert.equal(report.findings.some((f) => f.ruleId === 'EC-EXT'), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// ══════════════════════════════════════════════════════════════════════════
// ⑦ 监控回滚存在性门
// ══════════════════════════════════════════════════════════════════════════

test('⑦ 产物识别判据', () => {
  assert.equal(looksLikeRunbook('docs/runbook.md'), true)
  assert.equal(looksLikeRunbook('docs/operations.md'), true)
  assert.equal(looksLikeRunbook('src/a.js'), false)
  assert.equal(looksLikeRollback('scripts/rollback.sh'), true)
  assert.equal(looksLikeRollback('scripts/revert.py'), true)
  assert.equal(looksLikeRollback('src/a.js'), false)
})

test('⑦ runbook 可解析性：空文件 ⇒ 不可解析', () => {
  assert.equal(checkRunbookParsable('').ok, false)
  assert.equal(checkRunbookParsable('# 标题\n\n').ok, false)
  const good = checkRunbookParsable('# 回滚手册\n1. 检查服务状态\n2. 执行回滚脚本\n3. 验证恢复\n')
  assert.equal(good.ok, true)
  assert.equal(good.steps >= 3, true)
})

test('⑦ 回滚脚本 --help 静态确认：不认 --help ⇒ 拒绝执行', () => {
  assert.equal(checkHelpSupported('echo hi\n').ok, false)
  assert.equal(checkHelpSupported('if [ "$1" = "--help" ]; then echo usage; fi\n').ok, true)
})

test('⑦ 回滚脚本空壳判定', () => {
  assert.equal(checkRollbackNotEmpty('#!/usr/bin/env bash\n# 回滚\n').ok, false)
  assert.equal(checkRollbackNotEmpty('#!/usr/bin/env bash\necho a\necho b\n').ok, true)
})

test('⑦ 门能红：缺 runbook ⇒ RED', async () => {
  const root = await fixture({ 'src/a.js': 'export const a = 1\n' })
  try {
    const report = await runObservabilityRollback({ root })
    assert.equal(report.exitCode, EXIT.RED)
    assert.equal(report.findings.some((f) => f.ruleId === 'OR-01'), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('⑦ 门能红：缺回滚脚本 + 缺告警规则 ⇒ RED', async () => {
  const root = await fixture({ 'docs/runbook.md': '# 手册\n1. 检查状态\n2. 回滚\n' })
  try {
    const report = await runObservabilityRollback({ root })
    assert.equal(report.exitCode, EXIT.RED)
    assert.equal(report.findings.some((f) => f.ruleId === 'OR-02'), true)
    assert.equal(report.findings.some((f) => f.ruleId === 'OR-03'), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('⑦ 门能红：告警规则 JSON 坏掉 ⇒ RED', async () => {
  const root = await fixture({
    'docs/runbook.md': '# 手册\n1. 检查状态\n2. 回滚\n',
    'scripts/rollback.sh': '#!/usr/bin/env bash\nif [ "$1" = "--help" ]; then echo usage; exit 0; fi\necho rollback\n',
    'deploy/alerts.json': '{ "alerts": [ ',
  })
  try {
    const report = await runObservabilityRollback({ root })
    assert.equal(report.exitCode, EXIT.RED)
    assert.equal(report.findings.some((f) => f.ruleId === 'OR-05'), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('⑦ 门能红：回滚脚本不认 --help ⇒ 拒绝 spawn（OR-06）', async () => {
  const root = await fixture({
    'docs/runbook.md': '# 手册\n1. 检查状态\n2. 回滚\n',
    'scripts/rollback.sh': '#!/usr/bin/env bash\necho "rolling back"\necho "done"\n',
    'deploy/alerts.json': '{ "alerts": [] }',
  })
  try {
    const report = await runObservabilityRollback({ root })
    assert.equal(report.exitCode, EXIT.RED)
    assert.equal(report.findings.some((f) => f.ruleId === 'OR-06'), true)
    // 拒绝 spawn ⇒ OR-07 未评估，必须显式披露
    assert.equal(report.gaps.some((g) => g.includes('OR-07')), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('⑦ 门能红：回滚脚本 --help 退出码非 0 ⇒ RED（OR-07）', async () => {
  const root = await fixture({
    'docs/runbook.md': '# 手册\n1. 检查状态\n2. 回滚\n',
    'scripts/rollback.js': 'if (process.argv.includes("--help")) { process.exit(3) }\nconsole.log("rollback")\n',
    'deploy/alerts.json': '{ "alerts": [] }',
  })
  try {
    const report = await runObservabilityRollback({ root })
    assert.equal(report.exitCode, EXIT.RED)
    assert.equal(report.findings.some((f) => f.ruleId === 'OR-07'), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('⑦ 门能红：回滚脚本是空壳 ⇒ RED（OR-08）', async () => {
  const root = await fixture({
    'docs/runbook.md': '# 手册\n1. 检查状态\n2. 回滚\n',
    'scripts/rollback.sh': '#!/usr/bin/env bash\n# 回滚脚本\n',
    'deploy/alerts.json': '{ "alerts": [] }',
  })
  try {
    const report = await runObservabilityRollback({ root })
    assert.equal(report.exitCode, EXIT.RED)
    assert.equal(report.findings.some((f) => f.ruleId === 'OR-08'), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('⑦ 全套齐备且 --help 跑得起来 ⇒ GREEN', async () => {
  const root = await fixture({
    'docs/runbook.md': '# 手册\n1. 检查服务状态\n2. 执行回滚脚本\n3. 验证恢复\n',
    'scripts/rollback.js': 'if (process.argv.includes("--help")) { console.log("usage: rollback.js [--help]"); process.exit(0) }\nconsole.log("rollback")\n',
    'deploy/alerts.json': '{ "alerts": [ { "name": "cpu" } ] }',
  })
  try {
    const report = await runObservabilityRollback({ root })
    assert.equal(report.exitCode, EXIT.GREEN, JSON.stringify(report.findings, null, 2))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('⑦ 报告里必须明写「绝不执行回滚」', async () => {
  const root = await fixture({ 'src/a.js': 'x\n' })
  try {
    const report = await runObservabilityRollback({ root })
    assert.equal(report.gaps.some((g) => g.includes('绝不执行回滚')), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// ══════════════════════════════════════════════════════════════════════════
// ⑧ 签字门
// ══════════════════════════════════════════════════════════════════════════

test('⑧ 签字记录解析：坏输入不静默通过', () => {
  assert.equal(parseSignoffRecords('{ not json').error !== null, true)
  assert.equal(parseSignoffRecords('{}').error !== null, true)
  assert.equal(parseSignoffRecords('{"signoffs":[{"a":1}]}').entries.length, 1)
  assert.equal(parseSignoffRecords('[{"a":1}]').entries.length, 1)
})

test('⑧ 时间戳解析', () => {
  assert.equal(parseTimestamp(undefined).ok, false)
  assert.equal(parseTimestamp('').ok, false)
  assert.equal(parseTimestamp('不是时间').ok, false)
  const ok = parseTimestamp('2026-11-09T10:00:00Z')
  assert.equal(ok.ok, true)
  assert.equal(ok.ms, Date.parse('2026-11-09T10:00:00Z'))
})

test('⑧ scope 覆盖判定', () => {
  assert.equal(scopeCovers('payment-service', ['payment-service']).ok, true)
  assert.equal(scopeCovers('billing', ['payment-service']).ok, false)
  assert.equal(scopeCovers('*', ['payment-service']).ok, true)
  assert.equal(scopeCovers('', ['payment-service']).ok, false)
})

test('⑧ bypass 检测', () => {
  const hits = detectBypass('bypass_actors:\n  - actor_id: 1\n', '.github/protection.yml')
  assert.equal(hits.length >= 1, true)
  assert.equal(detectBypass('enforce_admins: true\n', 'a.yml').length, 0)
})

test('⑧ 门能红：签字记录不存在 ⇒ RED', async () => {
  const root = await fixture({ 'src/a.js': 'export const a = 1\n' })
  try {
    const report = await runSignoff({ root })
    assert.equal(report.exitCode, EXIT.RED)
    assert.equal(report.findings.some((f) => f.ruleId === 'SG-01'), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('⑧ 门能红：缺 timestamp ⇒ RED', async () => {
  const root = await fixture({
    'docs/signoff.json': '{ "signoffs": [ { "signer": "alice", "scope": "svc" } ] }',
  })
  try {
    const report = await runSignoff({ root, subject: 'svc' })
    assert.equal(report.exitCode, EXIT.RED)
    assert.equal(report.findings.some((f) => f.ruleId === 'SG-03'), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('⑧ 门能红：scope 与被审对象不一致 ⇒ RED', async () => {
  const root = await fixture({
    'docs/signoff.json': '{ "signoffs": [ { "signer": "alice", "scope": "other-svc", "timestamp": "2026-11-09T10:00:00Z" } ] }',
  })
  try {
    const report = await runSignoff({ root, subject: 'payment-service' })
    assert.equal(report.exitCode, EXIT.RED)
    assert.equal(report.findings.some((f) => f.ruleId === 'SG-04'), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('⑧ 门能红：签字已过期 ⇒ RED', async () => {
  const root = await fixture({
    'docs/signoff.json': '{ "signoffs": [ { "signer": "alice", "scope": "svc", "timestamp": "2020-01-01T00:00:00Z" } ] }',
  })
  try {
    const report = await runSignoff({
      root,
      subject: 'svc',
      maxAgeMs: 30 * 24 * 3_600_000,
      now: Date.parse('2026-11-10T00:00:00Z'),
    })
    assert.equal(report.exitCode, EXIT.RED)
    assert.equal(report.findings.some((f) => f.ruleId === 'SG-05'), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('⑧ 门能红：bypass 权限存在 ⇒ RED 且必须报出来（不隐藏）', async () => {
  const root = await fixture({
    'docs/signoff.json': '{ "signoffs": [ { "signer": "alice", "scope": "svc", "timestamp": "2026-11-09T10:00:00Z" } ] }',
    '.github/branch-protection.yml': 'bypass_actors:\n  - actor_id: 1\n    bypass_mode: always\n',
  })
  try {
    const report = await runSignoff({ root, subject: 'svc' })
    assert.equal(report.exitCode, EXIT.RED)
    const hit = report.findings.find((f) => f.ruleId === 'SG-06')
    assert.notEqual(hit, undefined)
    assert.equal(hit.path, '.github/branch-protection.yml')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('⑧ 没有 bypass 时也必须显式写一行「未发现」', async () => {
  const root = await fixture({
    'docs/signoff.json': '{ "signoffs": [ { "signer": "alice", "scope": "svc", "timestamp": "2026-11-09T10:00:00Z" } ] }',
  })
  try {
    const report = await runSignoff({ root, subject: 'svc' })
    assert.equal(report.exitCode, EXIT.GREEN, JSON.stringify(report.findings, null, 2))
    assert.equal(report.lines.some((l) => l.ruleId === 'SG-06' && l.text.includes('未发现')), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('⑧ 门能红：没有任何有效签字 ⇒ RED（SG-07）', async () => {
  const root = await fixture({
    'docs/signoff.json': '{ "signoffs": [ { "scope": "svc", "timestamp": "2026-11-09T10:00:00Z" } ] }',
  })
  try {
    const report = await runSignoff({ root, subject: 'svc' })
    assert.equal(report.exitCode, EXIT.RED)
    assert.equal(report.findings.some((f) => f.ruleId === 'SG-07'), true)
    assert.equal(report.findings.some((f) => f.ruleId === 'SG-08'), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('⑧ 报告里必须明写平台级硬门不覆盖', async () => {
  const root = await fixture({ 'src/a.js': 'x\n' })
  try {
    const report = await runSignoff({ root })
    assert.equal(report.gaps.some((g) => g.includes('CODEOWNERS')), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// ══════════════════════════════════════════════════════════════════════════
// 跨门：只读性
// ══════════════════════════════════════════════════════════════════════════

test('跨门：四道门都不修改被审目标项目', async () => {
  const files = {
    'src/a.js': 'export function ratio(a, b) {\n  return a / b\n}\n',
    'docs/runbook.md': '# 手册\n1. 检查\n',
    'docs/signoff.json': '{ "signoffs": [] }',
    'requirements.json': '{ "requirements": [] }',
  }
  const root = await fixture(files)
  try {
    const before = await Promise.all(
      Object.keys(files).map(async (rel) => {
        const { readFile } = await import('node:fs/promises')
        return readFile(path.join(root, rel), 'utf8')
      }),
    )
    await runRequirementCoverage({ root, mapPath: 'requirements.json' })
    await runEdgeConditions({ root })
    await runObservabilityRollback({ root })
    await runSignoff({ root })
    const after = await Promise.all(
      Object.keys(files).map(async (rel) => {
        const { readFile } = await import('node:fs/promises')
        return readFile(path.join(root, rel), 'utf8')
      }),
    )
    assert.deepEqual(after, before)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

import { stripHashCommentsAndStringsDetailed } from '../lib/edge-conditions.js'

test('EC-01：Python/PowerShell 的 # 注释与字符串里的路径不算除法', () => {
  const text = '# var/gates/last-green.json fallback HEAD~1\nx = "docs/runbook.md"\ny = total / n\n'
  const { code } = stripHashCommentsAndStringsDetailed(text)
  const hits = detectDivisionRisks(code, code.join('\n'))
  assert.equal(hits.length, 1, JSON.stringify(hits))
  assert.equal(hits[0].divisor, 'n')
})


test('EC-01：Python pathlib 的 Path / name 路径拼接不算除法', () => {
  const text = 'from pathlib import Path\nroot = Path(".")\nsrc = root / "x"\n'
  const { code } = stripHashCommentsAndStringsDetailed(text)
  const hits = detectDivisionRisks(code, code.join('\n'), 'demo.py')
  assert.equal(hits.length, 0, JSON.stringify(hits))
})

test('EC-01：PowerShell 块注释 / here-string 里的路径不误报', () => {
  const text = '<# 用法：powershell -File scripts/x.ps1 /tmp #>\n$log = @"\n  path C:/tmp/x\n"@\nWrite-Host $log\n'
  const { code } = stripHashCommentsAndStringsDetailed(text)
  const hits = detectDivisionRisks(code, code.join('\n'), 'demo.ps1')
  assert.equal(hits.length, 0, JSON.stringify(hits))
})

test('EC-01：tmp_path / name 与 cmd /c 不误报', () => {
  const py = 'from pathlib import Path\ntmp_path = Path(".")\np = tmp_path / "x.json"\n'
  const { code } = stripHashCommentsAndStringsDetailed(py)
  assert.equal(detectDivisionRisks(code, code.join('\n'), 'demo.py').length, 0)

  const ps = '& cmd /c "run.cmd" 2>&1\n'
  const psCode = stripHashCommentsAndStringsDetailed(ps).code
  assert.equal(detectDivisionRisks(psCode, psCode.join('\n'), 'demo.ps1').length, 0)
})
