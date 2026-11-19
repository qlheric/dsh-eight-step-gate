/**
 * self-test 档的**端到端**测试：真的把 CLI 跑起来，确认它 exit 2。
 *
 * 这条测试是纪律的落点：**"设计上能红"不算，必须真跑一次并留输出**。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')

function runCli(relative) {
  return spawnSync(process.execPath, [path.join(ROOT, 'cli', relative), '--self-test'], {
    cwd: ROOT,
    encoding: 'utf8',
  })
}

function runCliWithArgs(relative, args) {
  return spawnSync(process.execPath, [path.join(ROOT, 'cli', relative), ...args], {
    cwd: ROOT,
    encoding: 'utf8',
  })
}

test('断言探针 --self-test ⇒ exit 2 且输出里出现坏样本命中', () => {
  const result = runCli('assertion-probe.mjs')
  assert.equal(result.status, 2, `期望 exit 2，实际 ${result.status}\n${result.stdout}\n${result.stderr}`)
  assert.match(result.stdout, /自检结论：✓ 坏样本被判红/)
  assert.match(result.stdout, /AT-01/)
  assert.match(result.stdout, /AT-03/)
  assert.match(result.stdout, /AT-04/)
  // 退出码语义表要出现在输出里
  assert.match(result.stdout, /退出码 2 —— RED/)
})

test('危险模式门 --self-test ⇒ exit 2 且七类规则都命中', () => {
  const result = runCli('dangerous-patterns.mjs')
  assert.equal(result.status, 2, `期望 exit 2，实际 ${result.status}\n${result.stdout}\n${result.stderr}`)
  assert.match(result.stdout, /自检结论：✓ 坏样本被判红/)
  for (const rule of ['DP-01', 'DP-02', 'DP-03', 'DP-04', 'DP-05', 'DP-06', 'DP-07']) {
    assert.match(result.stdout, new RegExp(rule), `缺规则 ${rule}`)
  }
})

test('自检输出必须逐行带 ✗ 状态词（不是汇总句）', () => {
  const result = runCli('dangerous-patterns.mjs')
  const failLines = result.stdout.split('\n').filter((l) => l.includes('✗ fail'))
  assert.equal(failLines.length >= 7, true, `逐行 ✗ 太少：${failLines.length}`)
})

test('自检输出必须显式写「未覆盖 — 复查」', () => {
  for (const cli of ['assertion-probe.mjs', 'dangerous-patterns.mjs']) {
    const result = runCli(cli)
    assert.match(result.stdout, /未覆盖 — 复查/)
  }
})

// ── 门自身判据档（--rule-check）：规则表非空 + 每条规则可被触发 ──────────────

test('危险模式门 --rule-check ⇒ exit 0 且每条规则都确认可被触发', () => {
  const result = runCliWithArgs('dangerous-patterns.mjs', ['--rule-check'])
  assert.equal(result.status, 0, `期望 exit 0，实际 ${result.status}\n${result.stdout}\n${result.stderr}`)
  assert.match(result.stdout, /规则表自检通过/)
  // ★ 2026-11-20：不再写死 7/7 —— 规则条数会随规则表增长（现为 8 条，含 DP-08 高熵检测）。
  //   这里验的是「N/N 且 N 与规则表条数一致」，不是某个具体数字。
  const m = result.stdout.match(/(\d+)\/(\d+) 条规则/)
  assert.notEqual(m, null, `输出里应有 N/N 条规则：\n${result.stdout}`)
  assert.equal(m[1], m[2], '已核验数必须等于规则总数（不许有死规则）')
  assert.equal(Number(m[2]) >= 7, true, '规则表至少 7 条')
})

test('--rule-check 的 JSON 输出必须给出每条规则的核验结论', () => {
  const result = runCliWithArgs('dangerous-patterns.mjs', ['--rule-check', '--json'])
  assert.equal(result.status, 0, `期望 exit 0，实际 ${result.status}\n${result.stdout}\n${result.stderr}`)
  const parsed = JSON.parse(result.stdout)
  assert.equal(parsed.ruleCheck, true)
  assert.equal(parsed.ok, true)
  assert.equal(parsed.ruleCount >= 7, true)
  assert.equal(parsed.checked, parsed.ruleCount)
  assert.deepEqual(parsed.missing, [])
  assert.deepEqual(parsed.notHit, [])
})

// ── 缺陷3：门扫自己 ⇒ GREEN（端到端，真实跑一次）────────────────────────────

test('危险模式门扫自己的插件目录 ⇒ exit 0（不再 RED），且报告写明排除了什么', () => {
  const result = runCliWithArgs('dangerous-patterns.mjs', ['--repo-root', ROOT])
  assert.equal(result.status, 0, `期望 exit 0，实际 ${result.status}\n${result.stdout}\n${result.stderr}`)
  assert.match(result.stdout, /✓ GREEN/)
  assert.match(result.stdout, /排除/)
  // 排除依据必须可核：写了声明名与理由
  assert.match(result.stdout, /esg:self-file/)
  assert.match(result.stdout, /依据/)
  assert.match(result.stdout, /自我声明排除汇总/)
})
