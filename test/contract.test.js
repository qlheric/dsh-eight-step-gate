import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  createReport, fail, finalize, gap, line, markManual, renderReport, warn, EXIT, EXIT_MEANING,
} from '../lib/contract.js'

test('退出码语义唯一：四个码四个意思', () => {
  assert.equal(EXIT.GREEN, 0)
  assert.equal(EXIT.RED, 2)
  assert.equal(EXIT.MANUAL, 3)
  assert.equal(EXIT.ERROR, 4)
  const meanings = new Set(Object.values(EXIT_MEANING))
  assert.equal(meanings.size, 4, '四个退出码必须四个不同的意思')
})

test('零发现 ⇒ 报告里必须显式出现「未覆盖 — 复查」', () => {
  const report = createReport({ gateId: 'g', step: 1, title: 't', root: '/r', command: 'c' })
  // ★ 2026-11-20：可审数必须 > 0 —— 可审 0 个时新契约判 MANUAL（见下一条），不是 GREEN。
  report.coverage.scannable = 1
  report.coverage.audited = 1
  finalize(report)
  const text = renderReport(report)
  assert.match(text, /未覆盖 — 复查/)
  assert.equal(report.exitCode, EXIT.GREEN)
})

test('可审对象为 0 ⇒ MANUAL(3)，不许 GREEN（假绿拦截）', () => {
  const report = createReport({ gateId: 'g', step: 1, title: 't', root: '/r', command: 'c' })
  finalize(report) // scannable 默认 0
  assert.equal(report.exitCode, EXIT.MANUAL)
  assert.equal(report.status, 'MANUAL')
  assert.match(renderReport(report), /转人工/)
})

test('有 error 级发现 ⇒ 红（exit 2），结论带 file:line', () => {
  const report = createReport({ gateId: 'g', step: 1, title: 't', root: '/r', command: 'c' })
  fail(report, { ruleId: 'R-01', path: 'src/a.js', line: 42, message: '坏了' })
  finalize(report)
  assert.equal(report.exitCode, EXIT.RED)
  assert.equal(report.status, 'RED')
  assert.match(report.verdict, /R-01@src\/a\.js:42/)
})

test('只有 warn ⇒ 默认绿，但结论必须写明是候选', () => {
  const report = createReport({ gateId: 'g', step: 1, title: 't', root: '/r', command: 'c' })
  // ★ 2026-11-20：可审数必须 > 0（可审 0 个 ⇒ MANUAL，见上一条）
  report.coverage.scannable = 1
  report.coverage.audited = 1
  warn(report, { ruleId: 'R-02', path: 'src/b.js', line: 7, message: '候选' })
  finalize(report)
  assert.equal(report.exitCode, EXIT.GREEN)
  assert.match(report.verdict, /候选/)
  assert.match(report.verdict, /不改变红绿/)
})

test('strict 档 ⇒ warn 升级成红', () => {
  const report = createReport({ gateId: 'g', step: 1, title: 't', root: '/r', command: 'c' })
  warn(report, { ruleId: 'R-02', path: 'src/b.js', line: 7, message: '候选' })
  finalize(report, { strict: true })
  assert.equal(report.exitCode, EXIT.RED)
})

test('MANUAL 不许被当成通过', () => {
  const report = createReport({ gateId: 'g', step: 1, title: 't', root: '/r', command: 'c' })
  markManual(report, '工具缺失')
  assert.equal(report.exitCode, EXIT.MANUAL)
  assert.equal(report.exitCode !== EXIT.GREEN, true)
  assert.match(renderReport(report), /转人工/)
})

test('逐行清单必须真的逐行（禁汇总句）', () => {
  const report = createReport({ gateId: 'g', step: 1, title: 't', root: '/r', command: 'c' })
  line(report, 'ok', '看了一个文件', { path: 'a.js', line: 1 })
  line(report, 'fail', '发现一个问题', { path: 'b.js', line: 2, ruleId: 'R' })
  const text = renderReport(report)
  assert.match(text, /a\.js:1 看了一个文件/)
  assert.match(text, /\[R\] b\.js:2 发现一个问题/)
})

test('覆盖账：可审/已审/跳过/覆盖率都在', () => {
  const report = createReport({ gateId: 'g', step: 1, title: 't', root: '/r', command: 'c' })
  report.coverage.scannable = 10
  report.coverage.audited = 8
  report.coverage.skipped = 2
  report.coverage.skips.push({ path: 'x.js', reason: '二进制' })
  finalize(report)
  assert.equal(report.coverage.coverage, '8/10')
  const text = renderReport(report)
  assert.match(text, /可审 10 \/ 已审 8 \/ 跳过 2 \/ 覆盖率 8\/10/)
  assert.match(text, /x\.js：二进制/)
})

test('未评估项逐条列出来，不吞掉', () => {
  const report = createReport({ gateId: 'g', step: 1, title: 't', root: '/r', command: 'c' })
  gap(report, '越权没覆盖')
  finalize(report)
  assert.match(renderReport(report), /越权没覆盖/)
})
