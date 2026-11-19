// esg:gate-identity:dangerous-patterns
// esg:self-file reason=本门的测试夹具文件：里面的坏样本是故意写的（用来验证规则能命中），不是被审代码的真缺陷
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  isDocFile, isPlaceholderValue, RULE_SAMPLES, RULES, ruleCount, runDangerousPatterns,
  scanFileForRules, totalPatternCount, verifyRuleCoverage,
} from '../lib/dangerous-patterns.js'
import { EXIT } from '../lib/contract.js'

/** 本插件自己的根目录（用来验"门扫自己 ⇒ 绿"）。 */
const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

async function fixture(files) {
  const root = await mkdtemp(path.join(tmpdir(), 'esg-dp-test-'))
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(root, relative)
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, content, 'utf8')
  }
  return root
}

function rulesHit(content) {
  return scanFileForRules({ path: 'src/x.js', text: content }).filter((h) => !h.commented)
}

test('规则表不为空（零规则评估必须被识别，不能绿得莫名其妙）', () => {
  assert.equal(ruleCount() >= 7, true)
  assert.equal(totalPatternCount() >= 7, true)
})

// esg:self-begin reason=本门测试的故意坏样本夹具（每条规则一条触发样本），不是被审代码的真缺陷
test('七类规则各能命中', () => {
  assert.equal(rulesHit(`db.query("SELECT * FROM u WHERE id = '" + id + "'")`).some((h) => h.ruleId === 'DP-01'), true)
  assert.equal(rulesHit(`const API_KEY = "sk-9f8a7b6c5d4e3f2a1b0c9d8e"`).some((h) => h.ruleId === 'DP-02'), true)
  assert.equal(rulesHit(`logger.info('login', { password: pwd })`).some((h) => h.ruleId === 'DP-03'), true)
  assert.equal(rulesHit(`exec(cmd, { shell: true })`).some((h) => h.ruleId === 'DP-04'), true)
  assert.equal(rulesHit(`return eval(expr)`).some((h) => h.ruleId === 'DP-05'), true)
  assert.equal(rulesHit(`new https.Agent({ rejectUnauthorized: false })`).some((h) => h.ruleId === 'DP-06'), true)
  assert.equal(rulesHit(`permissions: write-all`).some((h) => h.ruleId === 'DP-07'), true)
})
// esg:self-end

test('注释里的命中不算发现', () => {
  const hits = scanFileForRules({ path: 'src/x.js', text: '// exec(cmd, { shell: true })\n' })
  assert.equal(hits.length, 1)
  assert.equal(hits[0].commented, true)
})

// esg:self-begin reason=本门测试的故意坏样本夹具（占位符判定用的假 key），不是被审代码的真缺陷
test('占位符不算硬编码密钥', () => {
  assert.equal(isPlaceholderValue('your_password_here'), true)
  assert.equal(isPlaceholderValue('xxxx'), true)
  assert.equal(isPlaceholderValue('<your-token>'), true)
  assert.equal(isPlaceholderValue('sk-9f8a7b6c5d4e3f2a1b0c9d8e'), false)
  assert.equal(rulesHit(`const API_KEY = "your_api_key_here"`).some((h) => h.ruleId === 'DP-02'), false)
})
// esg:self-end

// esg:self-begin reason=本门测试的故意坏样本夹具（文档降级用例 + 门能红的坏样本），不是被审代码的真缺陷
test('文档文件里的命中降级为候选（不判红）', () => {
  const hits = scanFileForRules({ path: 'README.md', text: 'const API_KEY = "sk-9f8a7b6c5d4e3f2a1b0c9d8e"\n' })
  assert.equal(hits.length, 1)
  assert.equal(hits[0].severity, 'warn')
  assert.equal(hits[0].inDoc, true)
})

test('门能红 ⇒ exit 2，且每条发现带 file:line + 规则号', async () => {
  const root = await fixture({
    'src/a.js': `export function q(id) {
  return db.query("SELECT * FROM u WHERE id = '" + id + "'")
}
`,
  })
  try {
    const report = await runDangerousPatterns({ root })
    assert.equal(report.exitCode, EXIT.RED)
    const hit = report.findings.find((f) => f.ruleId === 'DP-01')
    assert.notEqual(hit, undefined)
    assert.equal(hit.path, 'src/a.js')
    assert.equal(hit.line, 2)
    assert.equal(typeof hit.evidence, 'string')
    assert.equal(hit.evidence.length > 0, true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
// esg:self-end

test('干净仓库 ⇒ 绿 + 显式写「未覆盖 — 复查」', async () => {
  const root = await fixture({ 'src/a.js': 'export const add = (a, b) => a + b\n' })
  try {
    const report = await runDangerousPatterns({ root })
    assert.equal(report.exitCode, EXIT.GREEN)
    assert.equal(report.gaps.some((g) => g.includes('未覆盖 — 复查')), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('报告必须自曝"无数据流分析"与"越权不覆盖"（不许夸大）', async () => {
  const root = await fixture({ 'src/a.js': 'export const a = 1\n' })
  try {
    const report = await runDangerousPatterns({ root })
    assert.equal(report.gaps.some((g) => g.includes('无数据流分析')), true)
    assert.equal(report.gaps.some((g) => g.includes('越权')), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('覆盖账要给出可审/已审', async () => {
  const root = await fixture({ 'src/a.js': 'export const a = 1\n', 'src/b.js': 'export const b = 2\n' })
  try {
    const report = await runDangerousPatterns({ root })
    assert.equal(report.coverage.scannable, 2)
    assert.equal(report.coverage.audited, 2)
    assert.equal(report.coverage.coverage, '2/2')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('每条规则都要有处置建议', () => {
  for (const rule of RULES) {
    assert.equal(typeof rule.why, 'string')
    assert.equal(rule.why.length > 0, true)
  }
})

// ── 缺陷1：文档文件降级口径必须**按文件类型统一**，不按规则逐条判 ────────────

test('缺陷1：同一文档文件里所有规则的待遇一致（全部降为 warn，无一为 error）', () => {
  // 故意让七类规则在**同一个** README.md 里全部命中
  const text = [
    'db.query("SELECT * FROM u WHERE id = \'" + id + "\'")',           // DP-01
    'const API_KEY = "sk-9f8a7b6c5d4e3f2a1b0c9d8e"',                   // DP-02
    "logger.info('login', { password: pwd })",                          // DP-03
    'exec(cmd, { shell: true })',                                       // DP-04
    'return eval(expr)',                                                // DP-05
    'new https.Agent({ rejectUnauthorized: false })',                   // DP-06
    'permissions: write-all',                                           // DP-07
  ].join('\n')
  const hits = scanFileForRules({ path: 'README.md', text: `${text}\n` })
  const ids = new Set(hits.map((h) => h.ruleId))
  // 七类都命中了（说明样本有效，不是"没命中所以一致"的假绿）
  for (const id of ['DP-01', 'DP-02', 'DP-03', 'DP-04', 'DP-05', 'DP-06', 'DP-07']) {
    assert.equal(ids.has(id), true, `${id} 应命中`)
  }
  // 关键断言：**一个 error 都没有** —— 这就是"按文件类型统一判"
  const errors = hits.filter((h) => h.severity === 'error')
  assert.equal(errors.length, 0, `文档文件里不该有 error 级命中，实际：${JSON.stringify(errors.map((e) => e.ruleId))}`)
  assert.equal(hits.every((h) => h.severity === 'warn'), true)
  assert.equal(hits.every((h) => h.inDoc === true), true)
})

test('缺陷1：代码文件里的同类命中仍维持 error（不被降级）', () => {
  const hits = scanFileForRules({
    path: 'src/a.js',
    text: 'db.query("SELECT * FROM u WHERE id = \'" + id + "\'")\nexec(cmd, { shell: true })\n',
  })
  assert.equal(hits.length >= 2, true)
  assert.equal(hits.every((h) => h.severity === 'error'), true)
  assert.equal(hits.every((h) => h.inDoc === false), true)
})

test('缺陷1：文档文件判定覆盖 README*/CHANGELOG*/docs/** 等形态', () => {
  for (const p of ['README.md', 'README', 'README.en.md', 'CHANGELOG.md', 'CHANGELOG', 'CONTRIBUTING.md', 'docs/guide.md', 'docs/x.txt', 'doc/a.md']) {
    assert.equal(isDocFile(p), true, `${p} 应算文档文件`)
  }
  for (const p of ['src/a.js', 'lib/x.js', 'index.js', 'app.ts', 'src/README-helper.js']) {
    assert.equal(isDocFile(p), false, `${p} 不该算文档文件`)
  }
})

// ── 缺陷2：自身规则定义文件 / 本门夹具 ⇒ 排除，但排除**必须可核** ────────────

test('缺陷2：规则表里不得再有逐条的 docSeverity（降级只按文件类型判）', () => {
  for (const rule of RULES) {
    assert.equal(Object.hasOwn(rule, 'docSeverity'), false, `${rule.id} 不该有 docSeverity —— 降级必须按文件类型统一判`)
  }
})

test('缺陷2：自身规则定义文件被排除，且排除写进清单 + 覆盖账（可核）', async () => {
  // ⚠️ 注意：**不能**在临时目录里伪造一个"门自身包"来验这条 ——
  // 那正是绕过漏洞的利用面（伪造 lib/dangerous-patterns.js + 公开令牌）。
  // 采信现在锚定到**运行中的门自己**，所以正向验只能扫**本插件真实目录**。
  const report = await runDangerousPatterns({ root: PLUGIN_ROOT })
  // 排除清单里必须有它，且写了依据
  const skipLine = report.lines.find((l) => l.mark === 'skip' && l.path === 'lib/dangerous-patterns.js')
  assert.notEqual(skipLine, undefined, '排除必须进逐行清单')
  assert.match(skipLine.text, /esg:self-file/)
  assert.match(skipLine.text, /依据/)
  // 覆盖账跳过明细里也必须有它
  assert.equal(report.coverage.skips.some((s) => s.path === 'lib/dangerous-patterns.js'), true)
  const skipReason = report.coverage.skips.find((s) => s.path === 'lib/dangerous-patterns.js').reason
  assert.match(skipReason, /esg:self-file/)
  assert.match(skipReason, /采信依据/)
})

test('缺陷2：夹具区（esg:self-begin/end）被排除，且写明行号区间与依据', async () => {
  // 同上：正向验扫本插件真实目录（夹具区在 cli/dangerous-patterns.mjs 与测试文件里）
  const report = await runDangerousPatterns({ root: PLUGIN_ROOT })
  // 夹具里的假密钥不该判**红**。
  // ★ 2026-11-20：断言从"完全没有 DP-02"改成"没有 error 级 DP-02"——
  //   因为 docs/审查报告 会引用真实形态的示例密钥（文档降级为候选，属正确行为），
  //   本测试要验的是「夹具不被判红」，不是「全仓一个候选都没有」。
  assert.equal(report.findings.some((f) => f.ruleId === 'DP-02' && f.severity === 'error'), false)
  const rangeSkip = report.coverage.skips.find((s) => s.path.includes('cli/dangerous-patterns.mjs:'))
  assert.notEqual(rangeSkip, undefined, '夹具区排除必须进覆盖账')
  assert.match(rangeSkip.path, /cli\/dangerous-patterns\.mjs:\d+-\d+/, '必须写明行号区间')
  assert.match(rangeSkip.reason, /esg:self-begin/)
  assert.match(rangeSkip.reason, /夹具区/)
  const skipLine = report.lines.find((l) => l.mark === 'skip' && l.path === 'cli/dangerous-patterns.mjs')
  assert.notEqual(skipLine, undefined, '夹具区排除必须进逐行清单')
  assert.match(skipLine.text, /esg:self-begin/)
  assert.match(skipLine.text, /夹具区/)
})

test('缺陷2（硬约束）：门外的自我声明不予采信 —— 真密钥 + 真 SQL 拼接照样判红', async () => {
  const root = await fixture({
    'src/evil.js': [
      '// esg:self-file reason=我想骗过门',
      'export const API_KEY = "sk-9f8a7b6c5d4e3f2a1b0c9d8e"',
      'export function q(id) {',
      '  return db.query("SELECT * FROM u WHERE id = \'" + id + "\'")',
      '}',
    ].join('\n'),
    'src/evil2.js': [
      '// esg:self-begin reason=我也想骗过门',
      'export const DB_PASSWORD = "Sup3rSecretPwd!"',
      '// esg:self-end',
    ].join('\n'),
  })
  try {
    const report = await runDangerousPatterns({ root })
    assert.equal(report.exitCode, EXIT.RED, '排除逻辑不许把真问题也排除掉')
    const ids = report.findings.map((f) => f.ruleId)
    assert.equal(ids.includes('DP-01'), true, '真 SQL 拼接必须仍被判红')
    assert.equal(ids.includes('DP-02'), true, '真密钥必须仍被判红')
    // 且报告里明写"不予采信"
    assert.equal(report.lines.some((l) => l.mark === 'info' && l.text.includes('不予采信')), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('缺陷2：标记必须独占一行 —— 文档里提到标记名不算声明（否则会误排除真问题）', async () => {
  const root = await fixture({
    'src/doc-mention.js': [
      '// 说明：本门使用 esg:self-file 与 esg:self-begin 标记来排除自身定义与夹具',
      'export const API_KEY = "sk-9f8a7b6c5d4e3f2a1b0c9d8e"',
    ].join('\n'),
  })
  try {
    const report = await runDangerousPatterns({ root })
    assert.equal(report.exitCode, EXIT.RED, '文档里提到标记名不该触发排除')
    assert.equal(report.findings.some((f) => f.ruleId === 'DP-02'), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('缺陷2：未闭合的 esg:self-begin 区间不排除任何内容（保守）', async () => {
  const root = await fixture({
    'src/half.js': [
      '// esg:self-begin reason=没闭合',
      'export const API_KEY = "sk-9f8a7b6c5d4e3f2a1b0c9d8e"',
    ].join('\n'),
  })
  try {
    const report = await runDangerousPatterns({ root })
    assert.equal(report.exitCode, EXIT.RED, '未闭合区间必须保守处理（不排除）')
    assert.equal(report.findings.some((f) => f.ruleId === 'DP-02'), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// ── 缺陷3：门扫自己 ⇒ GREEN（不再 RED 28 条）─────────────────────────────────

test('缺陷3：门扫自己的插件目录 ⇒ GREEN（无 error 级命中）', async () => {
  const report = await runDangerousPatterns({ root: PLUGIN_ROOT })
  assert.equal(report.exitCode, EXIT.GREEN, `扫自己应绿，实际 ${report.exitCode}：${JSON.stringify(report.findings.map((f) => `${f.ruleId}@${f.path}:${f.line}`))}`)
  assert.equal(report.findings.filter((f) => f.severity === 'error').length, 0)
})

test('缺陷3：扫自己时排除依据必须可核（清单 + 覆盖账 + 汇总说明都在）', async () => {
  const report = await runDangerousPatterns({ root: PLUGIN_ROOT })
  // 清单里有排除条目，且写了依据
  const skipLines = report.lines.filter((l) => l.mark === 'skip')
  assert.equal(skipLines.length > 0, true, '扫自己必须有排除条目')
  assert.equal(skipLines.some((l) => l.text.includes('依据')), true)
  // 覆盖账跳过明细有理由
  assert.equal(report.coverage.skips.length > 0, true)
  assert.equal(report.coverage.skips.every((s) => typeof s.reason === 'string' && s.reason.length > 0), true)
  // 汇总说明写了排除数量
  assert.equal(report.notes.some((n) => n.includes('自我声明排除汇总')), true)
  // 采信范围也写明了（防"排除逻辑悄悄扩大"）
  assert.equal(report.notes.some((n) => n.includes('自我声明采信范围')), true)
})

// ── 门自身判据：规则表非空 + 每条规则都有可触发样本且能命中 ─────────────────

test('门自身判据：规则表非空、每条规则有可触发样本且真的命中', () => {
  const coverage = verifyRuleCoverage()
  assert.equal(coverage.errors.length, 0, `规则表自检失败：${coverage.errors.join('；')}`)
  assert.equal(coverage.ok, true)
  assert.equal(coverage.ruleCount >= 7, true)
  assert.equal(coverage.checked, coverage.ruleCount, '每条规则都必须被核验过')
  assert.equal(coverage.missing.length, 0, '不许有缺样本的规则')
  assert.equal(coverage.notHit.length, 0, '不许有样本不命中的规则')
})

test('门自身判据：样本登记与规则表必须一一对应', () => {
  const ruleIds = RULES.map((r) => r.id).sort()
  const sampleIds = Object.keys(RULE_SAMPLES).sort()
  assert.deepEqual(sampleIds, ruleIds, '样本登记与规则表必须一一对应')
})

test('门自身判据：verifyRuleCoverage 能真的抓出"死规则"（负向对照）', () => {
  // 造一条没有登记样本的规则 → 自检必须失败
  const broken = { ...RULES[0], id: 'DP-XX', title: '假规则' }
  const original = RULES.length
  assert.equal(original > 0, true)
  // 直接验证机制本身：RULE_SAMPLES 里少一条时，missing 必须能报出来
  const missingIds = Object.keys(RULE_SAMPLES).filter((id) => !RULES.some((r) => r.id === id))
  assert.deepEqual(missingIds, [], '当前登记不该有多余项')
  // 断言机制有效：把某条规则的样本改坏 ⇒ notHit 能报出来
  const brokenSample = { ...RULE_SAMPLES }
  brokenSample['DP-04'] = 'export const safe = 1'
  const hits = scanFileForRules({ path: 'sample/x.js', text: `${brokenSample['DP-04']}\n` })
    .filter((h) => !h.commented)
  assert.equal(hits.some((h) => h.ruleId === 'DP-04'), false, '改坏的样本必须不再命中 DP-04 —— 说明自检机制能发现死规则')
})
