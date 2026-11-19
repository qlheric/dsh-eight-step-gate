// esg:gate-identity:dangerous-patterns
// esg:self-file reason=本门的测试夹具文件：里面的坏样本是故意写的（用来验证故障排除机制/检测器精度），不是被审代码的真缺陷

/**
 * F8/F9 回归：自我声明机制统一 + except 模式锚定。
 *
 *   F8  断言探针把**测试夹具里的字符串**当真代码（夹具模板串被判 AT-04 / 注释掉的断言被判 AT-03）
 *       ⇒ 接入与危险模式门同一套 `esg:self-file` / `esg:self-begin…end`（realpath + SHA-256 锚定）
 *   F9  `except … pass` 模式没锚定行首 ⇒ **测试名字里含这句话**也会被当成真吞异常
 *       ⇒ 四处 except 模式加 `^\s*` + `m`（Python 的 except 永远是行首语句）
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { applySelfDeclarations, GATE_PACKAGE_ROOT } from '../lib/scan.js'
import {
  detectSwallowedFailuresInFile, runAssertionProbe,
} from '../lib/assertion-probe.js'
import { EXIT } from '../lib/contract.js'

const PLUGIN_ROOT = GATE_PACKAGE_ROOT
const SELF_TEST_FILE = path.join(PLUGIN_ROOT, 'test', 'assertion-probe.test.js')

async function fixture(files) {
  const root = await mkdtemp(path.join(tmpdir(), 'esg-f8-'))
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(root, rel)
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, content, 'utf8')
  }
  return root
}

// ── F8：自我声明 ------------------------------------------------------------

test('F8 · 门外声明一律不予采信（tmp 目录里写 esg:self-file 也照常审）', async () => {
  const root = await fixture({
    'test/a.test.js': [
      '// esg:self-file reason=我想骗过门',
      "test('t', () => { try { expect(a).toBe(1) } catch {} })",
    ].join('\n'),
  })
  try {
    const result = await applySelfDeclarations({
      root,
      filePath: 'test/a.test.js',
      absolutePath: path.join(root, 'test', 'a.test.js'),
      text: '// esg:self-file reason=x\n',
    })
    assert.notEqual(result.rejected, null, '门外的声明必须被拒绝采信')
    assert.equal(result.excludeWholeFile, false)

    // 集成：拒绝采信 ⇒ 真吞异常照样判红
    const report = await runAssertionProbe({ root })
    assert.equal(report.exitCode, EXIT.RED)
    assert.equal(report.findings.some((f) => f.ruleId === 'AT-04'), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('F8 · 门自身包内的区间声明 ⇒ 区间内行被清空（行号不错位）', async () => {
  const text = await (await import('node:fs/promises')).readFile(SELF_TEST_FILE, 'utf8')
  const result = await applySelfDeclarations({
    root: PLUGIN_ROOT,
    filePath: 'test/assertion-probe.test.js',
    absolutePath: SELF_TEST_FILE,
    text,
  })
  assert.equal(result.rejected, null, '本门包内的声明必须被采信')
  assert.equal(result.excludeWholeFile, false, '这里用的是区间声明，不是整份排除')
  assert.equal(result.blocks.length >= 1, true, '应解析出至少一个区间')
  // 行号不错位：清空后行数必须与原文件一致
  assert.equal(result.text.split('\n').length, text.split('\n').length)
  assert.notEqual(result.text, text, '区间内内容应被清空')
})

test('F8 · 集成：扫本插件自己 ⇒ 断言探针 GREEN（夹具不再误报）', async () => {
  const report = await runAssertionProbe({ root: PLUGIN_ROOT })
  assert.equal(report.exitCode, EXIT.GREEN, `期望 GREEN，实际 ${report.status}：${report.verdict}`)
})

test('F8 · 集成：排除必须进覆盖账与逐行清单（可核，不许静默跳过）', async () => {
  const report = await runAssertionProbe({ root: PLUGIN_ROOT })
  assert.equal(report.coverage.skips.some((s) => /esg:self-begin/.test(s.reason ?? '')), true,
    '区间排除必须写进覆盖账跳过明细')
  assert.equal(report.lines.some((l) => l.mark === 'skip' && /esg:self-begin|排除区间/.test(l.text)), true,
    '区间排除必须进逐行清单')
})

// ── F9：except 模式锚定 -----------------------------------------------------

test('F9 · 测试名字里含 "except AssertionError: pass" 不许误报', () => {
  const text = [
    "test('except AssertionError: pass 算吞掉的失败', () => {",
    '  assert.equal(1, 1)',
    '})',
  ].join('\n')
  assert.deepEqual(detectSwallowedFailuresInFile(text), [])
})

test('F9 · 真·行首 except pass 仍必须抓到（含缩进）', () => {
  const py = ['def test_x():', '    try:', '        assert 1 == 1', '    except AssertionError:', '        pass'].join('\n')
  const hits = detectSwallowedFailuresInFile(py)
  assert.equal(hits.some((h) => h.id === 'except-assertionerror-pass'), true)
  assert.equal(hits.some((h) => h.id === 'except-pass'), true)
})

test('F9 · 真·空 catch 仍必须抓到（JS 侧本来就不锚行首，别被连坐改坏）', () => {
  const js = "test('t', () => { try { expect(a).toBe(1) } catch {} })"
  assert.equal(detectSwallowedFailuresInFile(js).some((h) => h.id === 'empty-catch'), true)
})
