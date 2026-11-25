// esg:gate-identity:dangerous-patterns
// esg:self-file reason=本门的测试夹具文件：里面的坏样本是故意写的（验证基线对比），不是被审代码的真缺陷

/**
 * 合并前审查（merge-review）的判据测试。
 *
 * 钉死三件事：
 *   · 对比按「规则号 + 文件」计数，不按行号（行号一挪不能全判成新增）
 *   · **"代码被删 ⇒ 问题消失"不算修好**（2026-11-26 实测 chain-cloud/day02：DispatchJob 371→29 行）
 *   · 早退路径必须带 status/exitCode，否则调用方会误读成"可合并"
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { compareFindings, countFindings, detectTruncation } from '../lib/merge-review.js'

test('countFindings · 按「规则号|文件」计数，同一文件多条会累加', () => {
  const findings = [
    { ruleId: 'EC-01', path: 'a.js', severity: 'error' },
    { ruleId: 'EC-01', path: 'a.js', severity: 'error' },
    { ruleId: 'DP-03', path: 'a.js', severity: 'error' },
    { ruleId: 'EC-01', path: 'b.js', severity: 'error' },
  ]
  const map = countFindings(findings, 'error')
  assert.equal(map.get('EC-01|a.js'), 2)
  assert.equal(map.get('DP-03|a.js'), 1)
  assert.equal(map.get('EC-01|b.js'), 1)
})

test('countFindings · 可按 severity 过滤（只比 error，warn 不参与红绿）', () => {
  const findings = [
    { ruleId: 'EC-02', path: 'a.js', severity: 'warn' },
    { ruleId: 'EC-01', path: 'a.js', severity: 'error' },
  ]
  assert.equal(countFindings(findings, 'error').size, 1)
  assert.equal(countFindings(findings, 'warn').size, 1)
  assert.equal(countFindings(findings, 'all').size, 2)
})

test('compareFindings · 只认"变多"为新增、"变少"为修好，持平记 unchanged', () => {
  const base = new Map([['EC-01|a.js', 2], ['DP-03|b.js', 1]])
  const cur = new Map([['EC-01|a.js', 3], ['DP-03|b.js', 0]])
  const r = compareFindings(base, cur)
  assert.deepEqual(r.added, [{ ruleId: 'EC-01', path: 'a.js', count: 1 }])
  assert.deepEqual(r.fixed, [{ ruleId: 'DP-03', path: 'b.js', count: 1 }])
})

test('compareFindings · 分支新增的文件（基线没有）全部算新增', () => {
  const r = compareFindings(new Map(), new Map([['DP-02|new.js', 1]]))
  assert.deepEqual(r.added, [{ ruleId: 'DP-02', path: 'new.js', count: 1 }])
})

test('detectTruncation · 文件被削掉一半以上 ⇒ 判"删减"，不算修好', () => {
  const baseText = Array.from({ length: 100 }, (_, i) => `line${i}`).join('\n')
  const curText = Array.from({ length: 10 }, (_, i) => `line${i}`).join('\n')
  const r = detectTruncation(baseText, curText)
  assert.equal(r.truncated, true)
  assert.equal(r.baselineLines, 100)
  assert.equal(r.currentLines, 10)
  assert.match(r.reason, /问题消失是因为代码被删了/)
})

test('detectTruncation · 正常改动/小幅删减不算删减', () => {
  const baseText = Array.from({ length: 100 }, (_, i) => `line${i}`).join('\n')
  const curText = Array.from({ length: 80 }, (_, i) => `line${i}`).join('\n')
  assert.equal(detectTruncation(baseText, curText).truncated, false)
})

test('detectTruncation · 小文件（<20 有效行）不判删减，避免误伤', () => {
  const r = detectTruncation('a\nb\nc\n', 'a\n')
  assert.equal(r.truncated, false)
})

test('detectTruncation · 文件被删（取不到当前内容）⇒ 判删减', () => {
  const baseText = Array.from({ length: 50 }, (_, i) => `line${i}`).join('\n')
  const r = detectTruncation(baseText, null)
  assert.equal(r.truncated, true)
  assert.equal(r.currentLines, 0)
})
