// esg:gate-identity:dangerous-patterns
// esg:self-file reason=本门的测试夹具文件：里面的坏样本是故意写的（用来验证汇总门能正确红/绿/转人工），不是被审代码的真缺陷

/**
 * 收口汇总门（gate-all）的测试。
 *
 * 重点验**它的判据**，不是"跑通"：
 *   · 全绿 ⇒ 0；一门红 ⇒ 2；只有转人工 ⇒ 3；门自己炸 ⇒ 4
 *   · 优先级 ERROR > RED > MANUAL > GREEN
 *   · 输出里有逐行清单 + 覆盖账 + 「未覆盖 — 复查」（禁只报汇总句）
 *   · --only / --skip 的筛选与非法 id 的报错
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { ALL_GATE_IDS, selectGates, runAllGates, pickOverall } from '../lib/gate-all.js'
import { EXIT, renderReport } from '../lib/contract.js'

async function fixture(files) {
  const root = await mkdtemp(path.join(tmpdir(), 'esg-all-'))
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(root, rel)
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, content, 'utf8')
  }
  return root
}

const CLEAN = {
  'src/ok.js': 'export const add = (a, b) => a + b\n',
  'test/ok.test.js': "import assert from 'node:assert/strict'\ntest('add', () => { assert.equal(add(1, 2), 3) })\n",
}

test('gate-all · 干净仓库只跑确定性两门 ⇒ GREEN(0)', async () => {
  const root = await fixture(CLEAN)
  try {
    const report = await runAllGates({ root, only: 'dangerous,assertions' })
    assert.equal(report.exitCode, EXIT.GREEN)
    assert.equal(report.status, 'GREEN')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('gate-all · 有一门红 ⇒ RED(2)，且逐行清单里能看出是哪一门', async () => {
  const root = await fixture({
    'src/leak.js': 'export const zzz = "sk-proj-abcdefghijklmnopqrstuvwxyz0123"\n',
    ...CLEAN,
  })
  try {
    const report = await runAllGates({ root, only: 'dangerous,assertions' })
    assert.equal(report.exitCode, EXIT.RED)
    const text = renderReport(report)
    assert.match(text, /gate:dangerous/)
    // 不许只报汇总句：必须能追到子门的具体发现
    assert.equal(report.findings.some((f) => String(f.ruleId).startsWith('dangerous:')), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('gate-all · 门判不了（可审 0）⇒ MANUAL(3)，不许 GREEN', async () => {
  const missing = path.join(tmpdir(), 'esg-gate-all-missing-20261120')
  const report = await runAllGates({ root: missing, only: 'dangerous,assertions' })
  assert.equal(report.exitCode, EXIT.MANUAL)
  assert.equal(report.status, 'MANUAL')
  assert.match(renderReport(report), /转人工/)
})

test('gate-all · 优先级：RED 压过 MANUAL（有确定问题就先红）', async () => {
  const root = await fixture({ 'src/leak.js': 'export const zzz = "sk-proj-abcdefghijklmnopqrstuvwxyz0123"\n' })
  try {
    // requirements 没给 --map ⇒ MANUAL；dangerous 有真密钥 ⇒ RED
    const report = await runAllGates({ root, only: 'dangerous,requirements' })
    assert.equal(report.exitCode, EXIT.RED)
    assert.equal(report.overall.byStatus.MANUAL.includes('requirements'), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('gate-all · 优先级表（纯函数）：ERROR > RED > MANUAL > GREEN', () => {
  const at = (status) => ({ status })
  assert.equal(pickOverall([at('GREEN'), at('RED')]).status, 'RED')
  assert.equal(pickOverall([at('RED'), at('MANUAL')]).status, 'RED', 'RED 必须压过 MANUAL')
  assert.equal(pickOverall([at('RED'), at('ERROR')]).status, 'ERROR', 'ERROR 必须压过 RED（门没跑 ≠ 验出问题）')
  assert.equal(pickOverall([at('MANUAL'), at('GREEN')]).status, 'MANUAL')
  assert.equal(pickOverall([at('GREEN')]).status, 'GREEN')
  // 未知状态按最严重处理（fail-closed，不许当成绿）
  assert.equal(pickOverall([at('GREEN'), at('WEIRD')]).status, 'WEIRD')
})

test('gate-all · 垃圾输入不许让门崩：全部降级成 MANUAL(3)', async () => {
  // 门本身很稳（任何畸形 root 都优雅降级），这本身是资产 —— 钉住它
  for (const root of [null, undefined, 12345, {}, 'a\u0000b']) {
    const report = await runAllGates({ root, only: 'dangerous' })
    assert.equal(report.exitCode, EXIT.MANUAL, `root=${String(root)} 应转人工而不是崩/错判`)
  }
})

test('gate-all · 优先级：门自身故障 ⇒ ERROR(4)，不许被 RED 掩盖', async () => {
  // ERROR 分支在集成层几乎构造不出来（门不抛异常），所以直接验纯函数的优先级 + 报错口径
  assert.equal(pickOverall([{ status: 'RED' }, { status: 'ERROR' }]).status, 'ERROR')
})

test('gate-all · 覆盖账按"门"记：纳入几门/跳过几门写清楚', async () => {
  const root = await fixture(CLEAN)
  try {
    const report = await runAllGates({ root, only: 'dangerous,assertions' })
    assert.equal(report.coverage.audited, 2)
    assert.equal(report.coverage.scannable, ALL_GATE_IDS.length)
    assert.equal(report.coverage.skipped, ALL_GATE_IDS.length - 2)
    assert.equal(Array.isArray(report.skippedGates), true)
    assert.equal(report.skippedGates.length, ALL_GATE_IDS.length - 2)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('gate-all · 报告必须带「未覆盖 — 复查」，且写明未纳入的门', async () => {
  const root = await fixture(CLEAN)
  try {
    const report = await runAllGates({ root, only: 'dangerous' })
    const text = renderReport(report)
    assert.match(text, /未覆盖 — 复查/)
    assert.match(text, /未纳入/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('gate-all · selectGates：only / skip / 非法 id / 全排除', () => {
  assert.deepEqual(selectGates({}), [...ALL_GATE_IDS])
  assert.deepEqual(selectGates({ only: 'dangerous,assertions' }), ['dangerous', 'assertions'])
  assert.deepEqual(selectGates({ skip: 'dangerous' }).includes('dangerous'), false)
  // 非法 id 必须报错，不能静默忽略（否则"少跑了一门却以为跑了"）
  assert.throws(() => selectGates({ only: 'nope' }), /未知的门 id/)
  // 全被排除 ⇒ 报错（什么都没审不算通过）
  assert.throws(() => selectGates({ only: 'dangerous', skip: 'dangerous' }), /没有任何门要跑/)
})

test('gate-all · 六门都被纳入时报告里有六行结果（不许漏行）', async () => {
  const root = await fixture(CLEAN)
  try {
    const report = await runAllGates({ root })
    const gateLines = report.lines.filter((l) => String(l.path ?? '').startsWith('gate:'))
    assert.equal(gateLines.length, ALL_GATE_IDS.length, `应有 ${ALL_GATE_IDS.length} 行门结果，实际 ${gateLines.length}`)
    assert.equal(report.gateResults.length, ALL_GATE_IDS.length)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
