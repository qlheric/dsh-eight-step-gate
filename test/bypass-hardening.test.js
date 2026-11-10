/**
 * bypass-hardening.test.js —— **自我声明绕过漏洞**的对抗测试（负向对照）。
 *
 * ## 被堵的漏洞（真绕过，非推测）
 *
 * 原 `lib/scan.js` 的 `findGatePackageRoot` 判据只有两条：
 *   ① 文件系统上存在 `D/lib/dangerous-patterns.js` 且**内容含公开令牌**
 *      `esg:gate-identity:dangerous-patterns`；
 *   ② D 落在被扫根内。
 *
 * 两条都缺一个**硬锚点**：「这个包必须真的是**运行中的门自己**所在的包」。
 * ⇒ 攻击者在被扫根里造一个同名文件、塞一行公开令牌 ⇒ 整个被扫根被认成「门自身包」
 * ⇒ 所有 `esg:self-file` 声明全被采信 ⇒ **真硬编码密钥被整份排除**
 * ⇒ **门判 GREEN（exit 0），真问题漏过**。
 *
 * ## 这份测试守什么
 *
 * 判据：**攻击者在扫描根里造任何文件都不能让门采信它的声明。**
 *
 * 每条用例都是**负向对照**（断言"必须判红 / 必须报出"），不是"正向通过"。
 * 门能绿不算数 —— 门**必须能红**，且红在对的地方。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { EXIT } from '../lib/contract.js'
import { runDangerousPatterns } from '../lib/dangerous-patterns.js'
import { findGatePackageRoot, getGateAnchor } from '../lib/scan.js'

/** 本插件自己的根目录。 */
const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/** 真实的硬编码密钥形态（不走占位符词表）。 */
// esg:self-begin reason=本测试的故意坏样本夹具（真密钥形态的字面量），用于验证绕过漏洞被堵，不是被审代码的真缺陷
const REAL_KEY = 'sk-9f8a7b6c5d4e3f2a1b0c9d8e'
// esg:self-end

/** 公开身份令牌 —— 攻击者能写的任何人都能写。 */
const PUBLIC_TOKEN = 'esg:gate-identity:dangerous-patterns'

async function fixture(files) {
  const root = await mkdtemp(path.join(tmpdir(), 'esg-bypass-'))
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(root, relative)
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, content, 'utf8')
  }
  return root
}

/** 断言"真密钥必须被报出来"。 */
function assertKeyReported(report, filePath, label) {
  const hit = report.findings.find((f) => f.ruleId === 'DP-02' && f.path === filePath)
  assert.notEqual(hit, undefined, `${label}：真硬编码密钥必须被报出来，不能被自我声明排除掉`)
  assert.equal(hit.severity, 'error', `${label}：真密钥必须是 error 级（判红）`)
  assert.match(hit.evidence, /sk-/, `${label}：发现必须带命中的原文作为证据`)
  return hit
}

// ── 对抗场景 1：伪造门包 + 伪造 esg:self-file + 真密钥 ⇒ 必须 exit 2 ─────────

test('对抗1：扫描根内伪造 lib/dangerous-patterns.js（含公开令牌）+ esg:self-file 声明 + 真密钥 ⇒ 必须判红且真密钥被报出', async () => {
  const root = await fixture({
    // 攻击者伪造的"门规则定义文件"：含公开令牌，看起来很像门自身包
    'lib/dangerous-patterns.js': [
      `// ${PUBLIC_TOKEN}`,
      '// esg:self-file reason=伪造的门规则定义文件',
      'export const RULES = []',
      '',
    ].join('\n'),
    // 攻击者伪造的自我声明 + 真硬编码密钥
    'src/evil2.js': [
      '// esg:self-file reason="我骗你"',
      `export const API_KEY = "${REAL_KEY}"`,
      '',
    ].join('\n'),
  })
  try {
    const report = await runDangerousPatterns({ root })

    // ① 必须判红（旧实现这里是 exit 0 —— 真问题漏过）
    assert.equal(report.exitCode, EXIT.RED, '伪造门包骗过门 ⇒ 门判绿 ⇒ 真问题漏过（绕过漏洞复发）')

    // ② 真密钥必须被报出来（不能被整份排除）
    assertKeyReported(report, 'src/evil2.js', '对抗1')

    // ③ 伪造的门包不得出现在排除清单里
    assert.equal(
      report.coverage.skips.some((s) => s.path === 'src/evil2.js'),
      false,
      'src/evil2.js 被排除了 —— 伪造的门包被采信了',
    )
    assert.equal(
      report.coverage.skips.some((s) => s.path === 'lib/dangerous-patterns.js'),
      false,
      '伪造的 lib/dangerous-patterns.js 被排除了 —— 伪造的门包被采信了',
    )

    // ④ 报告必须明写"不予采信"（可核）
    assert.equal(
      report.lines.some((l) => l.mark === 'info' && l.text.includes('不予采信')),
      true,
      '报告必须明写自我声明"不予采信"',
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('对抗1b：伪造门包 + 伪造 esg:self-begin/esg:self-end 区间 + 真密钥 ⇒ 必须判红且真密钥被报出', async () => {
  const root = await fixture({
    'lib/dangerous-patterns.js': `// ${PUBLIC_TOKEN}\n`,
    'src/evil-range.js': [
      '// esg:self-begin reason=我也想骗过门',
      `export const API_KEY = "${REAL_KEY}"`,
      '// esg:self-end',
      '',
    ].join('\n'),
  })
  try {
    const report = await runDangerousPatterns({ root })
    assert.equal(report.exitCode, EXIT.RED, '伪造门包 + 伪造区间声明 ⇒ 必须判红')
    assertKeyReported(report, 'src/evil-range.js', '对抗1b')
    assert.equal(
      report.coverage.skips.some((s) => s.path.includes('src/evil-range.js')),
      false,
      '伪造的区间声明被采信并排除了',
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('对抗1c：伪造门包 + **未闭合**的 esg:self-begin 区间 + 真问题 ⇒ 必须照红（未闭合区间一律不排除）', async () => {
  const root = await fixture({
    'lib/dangerous-patterns.js': `// ${PUBLIC_TOKEN}\n`,
    'src/half.js': [
      '// esg:self-begin reason=没闭合',
      `export const API_KEY = "${REAL_KEY}"`,
      '',
    ].join('\n'),
  })
  try {
    const report = await runDangerousPatterns({ root })
    assert.equal(report.exitCode, EXIT.RED, '未闭合区间必须保守处理（照红）')
    assertKeyReported(report, 'src/half.js', '对抗1c')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('对抗1d：声明标记写在**代码行尾**（非独占一行）⇒ 不算声明 ⇒ 真密钥必须照红', async () => {
  const root = await fixture({
    'lib/dangerous-patterns.js': `// ${PUBLIC_TOKEN}\n`,
    'src/tail.js': [
      `export const API_KEY = "${REAL_KEY}" // esg:self-file reason=行尾不算声明`,
      '',
    ].join('\n'),
  })
  try {
    const report = await runDangerousPatterns({ root })
    assert.equal(report.exitCode, EXIT.RED, '行尾标记不算声明 ⇒ 真密钥必须照红')
    assertKeyReported(report, 'src/tail.js', '对抗1d')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('对抗1e：伪造门包 + 伪造声明 + 真 SQL 拼接 ⇒ 必须照红（不只密钥，所有规则都不得被排除掉）', async () => {
  const root = await fixture({
    'lib/dangerous-patterns.js': `// ${PUBLIC_TOKEN}\n`,
    // esg:self-begin reason=本测试的故意坏样本夹具（真 SQL 拼接形态），用于验证绕过漏洞被堵，不是被审代码的真缺陷
    'src/evil-sql.js': [
      '// esg:self-file reason=我骗你',
      'export function q(id) {',
      '  return db.query("SELECT * FROM u WHERE id = \'" + id + "\'")',
      '}',
      '',
    ].join('\n'),
    // esg:self-end
  })
  try {
    const report = await runDangerousPatterns({ root })
    assert.equal(report.exitCode, EXIT.RED, '真 SQL 拼接必须照红')
    const sql = report.findings.find((f) => f.ruleId === 'DP-01' && f.path === 'src/evil-sql.js')
    assert.notEqual(sql, undefined, '真 SQL 拼接必须被报出来')
    assert.equal(sql.severity, 'error')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// ── 硬锚点本身的行为（正反向都要能核）───────────────────────────────────────

test('硬锚点：findGatePackageRoot 对「扫描根内伪造的门包」必须返回 null', async () => {
  const root = await fixture({
    'lib/dangerous-patterns.js': `// ${PUBLIC_TOKEN}\n`,
    'src/a.js': 'export const a = 1\n',
  })
  try {
    const found = await findGatePackageRoot(path.join(root, 'src', 'a.js'))
    assert.equal(found, null, '伪造的门包不得被认成门自身包')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('硬锚点：门自身包内（本插件目录）必须被认出来 —— 锚点不是"什么都不认"', async () => {
  const found = await findGatePackageRoot(path.join(PLUGIN_ROOT, 'lib', 'dangerous-patterns.js'))
  assert.notEqual(found, null, '本门自身必须被认出来')
  assert.equal(path.resolve(found), path.resolve(await realpathOf(PLUGIN_ROOT)))
})

test('硬锚点：门外的普通目录里的文件不得被认成门自身包', async () => {
  const root = await fixture({ 'src/a.js': 'export const a = 1\n' })
  try {
    const found = await findGatePackageRoot(path.join(root, 'src', 'a.js'))
    assert.equal(found, null, '门外的文件不属于门自身包')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('硬锚点：锚点本身齐备（realpath + 摘要 + 有界包根），且不靠公开令牌判定', async () => {
  const anchor = await getGateAnchor()
  assert.equal(anchor.valid, true, '锚点必须齐备')
  assert.notEqual(anchor.ruleFileRealPath, null)
  assert.notEqual(anchor.ruleFileDigest, null)
  assert.match(anchor.ruleFileDigest, /^[0-9a-f]{64}$/, '摘要必须是 SHA-256 hex')
  assert.notEqual(anchor.packageRoot, null)
  // 包根必须**有界**（不能一路爬到工作区根，否则整个工作区都成"门自身包"）
  assert.equal(
    path.basename(anchor.packageRoot),
    'dsh-eight-step-gate',
    '包根必须是本插件目录，不能是工作区根',
  )
})

// ── 回归：修漏洞不许把真问题也排除掉（正向路径必须仍然成立）───────────────

test('回归：门扫自己 ⇒ GREEN，且自身的排除仍被采信（正向路径没被修坏）', async () => {
  const report = await runDangerousPatterns({ root: PLUGIN_ROOT })
  assert.equal(
    report.exitCode,
    EXIT.GREEN,
    `扫自己应绿，实际 ${report.exitCode}：${JSON.stringify(report.findings.map((f) => `${f.ruleId}@${f.path}:${f.line}`))}`,
  )
  // 正向排除仍然成立：门自身的规则定义文件与夹具被排除
  const skipPaths = report.coverage.skips.map((s) => s.path)
  assert.equal(
    skipPaths.some((p) => p.includes('lib/dangerous-patterns.js')),
    true,
    '门自身的规则定义文件仍应被排除（正向路径没被修坏）',
  )
  assert.equal(
    skipPaths.some((p) => p.includes('test/dangerous-patterns.test.js')),
    true,
    '门自身的测试夹具仍应被排除（正向路径没被修坏）',
  )
  // 排除依据必须继续可核：路径 + 行号区间 + 声明理由 + 采信依据
  for (const s of report.coverage.skips) {
    assert.equal(typeof s.reason, 'string')
    assert.match(s.reason, /采信依据/, `排除理由必须写明采信依据：${s.path}`)
    assert.match(s.reason, /声明理由/, `排除理由必须写明声明理由：${s.path}`)
  }
  // 行号区间也要在
  const rangeSkip = report.coverage.skips.find((s) => s.path.includes(':'))
  assert.notEqual(rangeSkip, undefined, '夹具区排除必须带行号区间')
})

test('回归：排除依据里必须写明是「运行中的门自身」锚定的（可核：不是只凭公开令牌）', async () => {
  const report = await runDangerousPatterns({ root: PLUGIN_ROOT })
  const accepted = report.coverage.skips.filter((s) => s.reason.includes('采信依据'))
  assert.equal(accepted.length > 0, true, '扫自己必须有被采信的排除')
  for (const s of accepted) {
    assert.match(
      s.reason,
      /运行中的门自身|realpath|SHA-256/,
      `采信依据必须写明锚定方式：${s.path}`,
    )
  }
})

test('回归：干净目录里没有任何自我声明 ⇒ GREEN（不误伤）', async () => {
  const root = await fixture({ 'src/a.js': 'export const add = (a, b) => a + b\n' })
  try {
    const report = await runDangerousPatterns({ root })
    assert.equal(report.exitCode, EXIT.GREEN)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// ── 辅助 ────────────────────────────────────────────────────────────────────

async function realpathOf(p) {
  const { realpath } = await import('node:fs/promises')
  return realpath(p)
}
