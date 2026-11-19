// esg:gate-identity:dangerous-patterns
// esg:self-file reason=本门的测试夹具文件：里面的坏样本是故意写的（用来验证规则能命中 / 不该命中的形态确实不命中），不是被审代码的真缺陷

/**
 * 2026-11-20 审查后修的三个缺陷的回归测试（防再犯）。
 *
 *   F1  DP-02 漏「值形态」密钥（sk-proj-* / sk-ant-* / "Bearer <key>" / 数组 / config / return）
 *       + DP-08 新增：未知厂商高熵字面量 ⇒ **候选**（不判红）
 *   F2  可审对象为 0（根不可读 / 空目录 / 根是文件）⇒ 必须 MANUAL(3)，**不许 GREEN(0)**
 *   F6  DP-01 把 `.update()` / `"update-install-"` 当成 SQL ⇒ 误报；真 SQL 仍须命中
 *
 * 每条都必须是**负向对照**：断言"该红的红、该绿的绿"，不是只断言"跑了不报错"。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  detectHighEntropySecret, runDangerousPatterns, scanFileForRules, shannonEntropy,
} from '../lib/dangerous-patterns.js'
import { runEdgeConditions, blankShebang, detectDivisionRisks } from '../lib/edge-conditions.js'
import { runAssertionProbe } from '../lib/assertion-probe.js'
import { EXIT } from '../lib/contract.js'

async function fixture(files) {
  const root = await mkdtemp(path.join(tmpdir(), 'esg-fix-'))
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(root, relative)
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, content, 'utf8')
  }
  return root
}

function hitsOf(content) {
  return scanFileForRules({ path: 'src/x.js', text: content }).filter((h) => !h.commented)
}

// ─────────────────────────────────────────────────────────────────────────────
// F1：DP-02 值形态 / DP-08 高熵
// ─────────────────────────────────────────────────────────────────────────────

test('F1 · DP-02 命中 sk-proj-*（现役 OpenAI 形态，含连字符）', () => {
  const hits = hitsOf('const zzz = "sk-proj-abcdefghijklmnopqrstuvwxyz0123"')
  assert.equal(hits.some((h) => h.ruleId === 'DP-02' && h.severity === 'error'), true)
})

test('F1 · DP-02 命中 sk-ant-*（Anthropic 形态）', () => {
  const hits = hitsOf('const zzz = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123"')
  assert.equal(hits.some((h) => h.ruleId === 'DP-02'), true)
})

test('F1 · DP-02 命中 "Bearer <AWS key>"（密钥不在引号首位）', () => {
  const hits = hitsOf('headers["Authorization"] = "Bearer AKIAIOSFODNN7EXAMPLE"')
  assert.equal(hits.some((h) => h.ruleId === 'DP-02'), true)
})

test('F1 · DP-02 命中数组 / config 对象 / 函数 return 里的密钥', () => {
  for (const line of [
    'const keys = ["sk-proj-abcdefghijklmnopqrstuvwxyz0123"]',
    'const cfg = { authorization: "Bearer sk-proj-abcdefghijklmnopqrstuvwxyz0123" }',
    'function f() { return "sk-proj-abcdefghijklmnopqrstuvwxyz0123" }',
  ]) {
    assert.equal(hitsOf(line).some((h) => h.ruleId === 'DP-02'), true, `应命中：${line}`)
  }
})

test('F1 · DP-08 未知厂商高熵字面量 ⇒ 候选(warn)，不是 error', () => {
  const hits = hitsOf('const token = "Zx9Qw3Er7Ty1Ui5Op2As8Df4Gh6Jk0Lm3Nb7Vc1Xz5"')
  const dp08 = hits.filter((h) => h.ruleId === 'DP-08')
  assert.equal(dp08.length > 0, true, '高熵字面量应报候选')
  assert.equal(dp08.every((h) => h.severity === 'warn'), true, 'DP-08 只能作候选，不许判红')
})

test('F1 · DP-08 不许误报 UUID / 十六进制摘要 / 长英文词', () => {
  for (const line of [
    'const id = "550e8400-e29b-41d4-a716-446655440000"',
    'const h = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08"',
    'const msg = "thisisjustalongenglishwordhere"',
  ]) {
    assert.equal(detectHighEntropySecret(line), null, `不该命中：${line}`)
  }
})

test('F1 · 熵函数本身：随机串熵高、重复串熵低', () => {
  assert.equal(shannonEntropy('aaaaaaaaaaaaaaaa') < 1, true)
  assert.equal(shannonEntropy('Zx9Qw3Er7Ty1Ui5Op2As8Df4Gh6Jk0Lm') > 4, true)
})

// ─────────────────────────────────────────────────────────────────────────────
// F2：可审对象为 0 ⇒ MANUAL(3)，不许 GREEN
// ─────────────────────────────────────────────────────────────────────────────

test('F2 · 扫描根不存在 ⇒ 三道门都必须 MANUAL(3)，不许 GREEN', async () => {
  const missing = path.join(tmpdir(), 'esg-definitely-not-here-20261120')
  for (const run of [runDangerousPatterns, runEdgeConditions, runAssertionProbe]) {
    const report = await run({ root: missing })
    assert.equal(report.exitCode, EXIT.MANUAL, `${run.name} 对不存在的根必须转人工`)
    assert.notEqual(report.status, 'GREEN')
  }
})

test('F2 · 空目录 ⇒ MANUAL(3)', async () => {
  const root = await fixture({})
  try {
    for (const run of [runDangerousPatterns, runEdgeConditions, runAssertionProbe]) {
      const report = await run({ root })
      assert.equal(report.exitCode, EXIT.MANUAL, `${run.name} 对空目录必须转人工`)
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('F2 · 扫描根是文件（不是目录）⇒ MANUAL(3)', async () => {
  const root = await fixture({ 'notadir.js': 'export const a = 1\n' })
  try {
    const report = await runDangerousPatterns({ root: path.join(root, 'notadir.js') })
    assert.equal(report.exitCode, EXIT.MANUAL)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('F2 · 回归：有真发现时仍是 RED(2)，不许被 MANUAL 覆盖', async () => {
  const root = await fixture({ 'src/bad.js': 'const k = "sk-proj-abcdefghijklmnopqrstuvwxyz0123"\n' })
  try {
    const report = await runDangerousPatterns({ root })
    assert.equal(report.coverage.scannable > 0, true, '这个场景可审数必须 > 0')
    assert.equal(report.exitCode, EXIT.RED, 'RED 优先级高于 MANUAL，不许被覆盖')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('F2 · 零发现但可审数 > 0 ⇒ 仍 GREEN（不许把正常的绿误伤成 MANUAL）', async () => {
  const root = await fixture({ 'src/ok.js': 'export const add = (a, b) => a + b\n' })
  try {
    const report = await runDangerousPatterns({ root })
    assert.equal(report.exitCode, EXIT.GREEN)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// ─────────────────────────────────────────────────────────────────────────────
// F6：DP-01 精度（.update() 不是 SQL；真 SQL 仍须命中）
// ─────────────────────────────────────────────────────────────────────────────

test('F6 · 非 SQL 的 update/select 写法不许误报', () => {
  for (const line of [
    'const h = createHash("sha256").update(`${HOST}`).digest()',
    '$log = Join-Path $logDir ("update-install-" + $ts + ".log")',
    'map.update(`${k}`, v)',
    'const s = "please select-" + x + "-one"',
  ]) {
    assert.equal(hitsOf(line).some((h) => h.ruleId === 'DP-01'), false, `不该命中：${line}`)
  }
})

test('F6 · 真 SQL 拼接仍须命中（不许为了降误报把真问题放过）', () => {
  for (const line of [
    'db.query(`UPDATE users SET name = ${name} WHERE id = ${id}`)',
    'db.query("SELECT * FROM users WHERE id = " + id)',
    'db.query(`DELETE FROM users WHERE id = ${id}`)',
    'db.query(`INSERT INTO users (name) VALUES (${name})`)',
  ]) {
    assert.equal(hitsOf(line).some((h) => h.ruleId === 'DP-01'), true, `应命中：${line}`)
  }
})

// ─────────────────────────────────────────────────────────────────────────────
// F7：shebang 不是除法（`#!/usr/bin/env node` 曾被当成 `/usr/bin/env`）
// ─────────────────────────────────────────────────────────────────────────────

test('F7 · shebang 行不许被当成除法（实跑：7 个 CLI 各误报过一条）', async () => {
  const root = await fixture({
    'cli/x.mjs': '#!/usr/bin/env node\nimport { a } from "b"\nconsole.log(a)\n',
  })
  try {
    const report = await runEdgeConditions({ root })
    assert.equal(report.findings.some((f) => /分母 env/.test(f.message ?? '')), false,
      'shebang 里的 /usr/bin/env 不许被当除法')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('F7 · shebang 修完仍抓到真除零 + blankShebang 只清第一行', () => {
  assert.deepEqual(blankShebang(['#!/usr/bin/env node', 'a / b']), ['', 'a / b'])
  assert.deepEqual(blankShebang(['a / b', 'c']), ['a / b', 'c'])
  assert.deepEqual(blankShebang([]), [])
  assert.equal(detectDivisionRisks(['export const f = (a, b) => a / b'], '').length > 0, true)
})
