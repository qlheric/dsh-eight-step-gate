import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  auditTestFile, detectAssertions, detectCommentedAssertion, detectSkip,
  detectSwallowedFailuresInFile, findTestFor, isTestFile, runAssertionProbe,
} from '../lib/assertion-probe.js'
import { EXIT } from '../lib/contract.js'

async function fixture(files) {
  const root = await mkdtemp(path.join(tmpdir(), 'esg-test-'))
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(root, relative)
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, content, 'utf8')
  }
  return root
}

test('强断言 vs 弱断言能分开', () => {
  assert.deepEqual(detectAssertions('assert.equal(a, 1)'), [{ kind: 'strong', id: 'strong' }])
  assert.deepEqual(detectAssertions('expect(x).toBe(1)'), [{ kind: 'strong', id: 'strong' }])
  const weak = detectAssertions('expect(x).toBeDefined()')
  assert.equal(weak.length, 1)
  assert.equal(weak[0].kind, 'weak')
  assert.deepEqual(detectAssertions('assert.ok(x)'), [{ kind: 'weak', id: 'assert.ok' }])
  assert.deepEqual(detectAssertions('self.assertTrue(x)'), [{ kind: 'weak', id: 'self.assertTrue' }])
})

test('字符串字面量里的 assert( 不算断言', () => {
  assert.deepEqual(detectAssertions('const s = "assert.equal(x, 1)"'), [])
})

test('注释掉的断言能认出来', () => {
  assert.notEqual(detectCommentedAssertion('  // assert.equal(a, 1)'), null)
  assert.notEqual(detectCommentedAssertion('  /* assert.equal(a, 1) */'), null)
  assert.equal(detectCommentedAssertion('  assert.equal(a, 1)'), null)
})

test('跨行的空 catch 也能抓到（逐行正则抓不到的那种）', () => {
  // esg:self-begin reason=夹具：跨行空 catch 的坏样本（喂给 detectSwallowedFailuresInFile），不是被审代码
  const text = `try {
  doThing()
} catch {
}
`
  // esg:self-end
  const hits = detectSwallowedFailuresInFile(text)
  assert.equal(hits.length >= 1, true)
  assert.equal(hits[0].id, 'empty-catch')
})

test('except AssertionError: pass 算吞掉的失败', () => {
  // esg:self-begin reason=夹具：except AssertionError: pass 的坏样本字符串，不是被审代码
  const hits = detectSwallowedFailuresInFile('try:\n    assert x\nexcept AssertionError:\n    pass\n')
  // esg:self-end
  assert.equal(hits.some((h) => h.id === 'except-assertionerror-pass'), true)
})

test('skip 标记能认出来', () => {
  assert.equal(detectSkip("test.skip('x', () => {})").id, 'test.skip')
  assert.equal(detectSkip('it.skip("x", () => {})').id, 'it.skip')
  assert.equal(detectSkip('@pytest.mark.skip').id, 'pytest.mark.skip')
  assert.equal(detectSkip('const x = 1'), null)
})

test('测试文件路径判据', () => {
  assert.equal(isTestFile('test/a.test.js'), true)
  assert.equal(isTestFile('src/a.test.ts'), true)
  assert.equal(isTestFile('tests/foo.py'), true)
  assert.equal(isTestFile('src/a.js'), false)
})

test('改动 ↔ 测试映射：找得到 / 找不到', () => {
  const set = new Set(['test/payment.test.js'])
  assert.equal(findTestFor('src/payment.js', set), 'test/payment.test.js')
  assert.equal(findTestFor('src/unrelated.js', set), null)
})

test('体检一个"看着在测实际没测到"的测试文件', () => {
  const audit = auditTestFile({
    path: 'test/x.test.js',
  // esg:self-begin reason=夹具：喂给 auditTestFile 的假测试文件内容（含注释掉的断言 / 弱断言），不是被审代码
    text: `test('a', () => {
  expect(x).toBeDefined()
})
test('b', () => {
  // assert.equal(x, 1)
})
`,
  // esg:self-end
  })
  assert.equal(audit.testCases, 2)
  assert.equal(audit.weakCount, 1)
  assert.equal(audit.commented.length, 1)
  assert.equal(audit.weakOnly, true)
})

test('门能红：零断言的测试文件 ⇒ RED（exit 2）', async () => {
  const root = await fixture({
    'test/x.test.js': "test('a', () => {\n  const r = f()\n  console.log(r)\n})\n",
  })
  try {
    const report = await runAssertionProbe({ root })
    assert.equal(report.exitCode, EXIT.RED)
    assert.equal(report.findings.some((f) => f.ruleId === 'AT-01'), true)
    const hit = report.findings.find((f) => f.ruleId === 'AT-01')
    assert.equal(hit.path, 'test/x.test.js')
    assert.equal(typeof hit.line, 'number')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('门能红：断言被注释掉 ⇒ RED', async () => {
  const root = await fixture({
    'test/x.test.js': "test('a', () => {\n  // assert.equal(x, 1)\n})\n",
  })
  try {
    const report = await runAssertionProbe({ root })
    assert.equal(report.exitCode, EXIT.RED)
    assert.equal(report.findings.some((f) => f.ruleId === 'AT-03'), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('门能红：失败被吞掉 ⇒ RED', async () => {
  const root = await fixture({
    'test/x.test.js': "test('a', () => {\n  try {\n    f()\n  } catch {\n  }\n})\n",
  })
  try {
    const report = await runAssertionProbe({ root })
    assert.equal(report.exitCode, EXIT.RED)
    assert.equal(report.findings.some((f) => f.ruleId === 'AT-04'), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('门能红：断言数相对基线减少 ⇒ RED', async () => {
  const root = await fixture({
    'test/x.test.js': "test('a', () => {\n  assert.equal(x, 1)\n})\n",
  })
  try {
    const report = await runAssertionProbe({ root, baseline: { 'test/x.test.js': 5 } })
    assert.equal(report.exitCode, EXIT.RED)
    assert.equal(report.findings.some((f) => f.ruleId === 'AT-06'), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('弱断言默认只是候选（不改变红绿），strict 才升级', async () => {
  const root = await fixture({
    'test/x.test.js': "test('a', () => {\n  expect(x).toBeDefined()\n})\n",
  })
  try {
    const loose = await runAssertionProbe({ root })
    assert.equal(loose.exitCode, EXIT.GREEN)
    assert.equal(loose.findings.some((f) => f.ruleId === 'AT-02'), true)

    const strict = await runAssertionProbe({ root, strict: true })
    assert.equal(strict.exitCode, EXIT.RED)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('零 findings ⇒ 报告显式写「未覆盖 — 复查」', async () => {
  const root = await fixture({
    'test/x.test.js': "test('a', () => {\n  assert.equal(x, 1)\n})\n",
  })
  try {
    const report = await runAssertionProbe({ root })
    assert.equal(report.exitCode, EXIT.GREEN)
    assert.equal(report.gaps.some((g) => g.includes('未覆盖 — 复查')), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('0 个测试文件 ⇒ 不判通过（转人工的语义：显式披露无对象可判）', async () => {
  const root = await fixture({ 'src/a.js': 'export const a = 1\n' })
  try {
    const report = await runAssertionProbe({ root })
    assert.equal(report.gaps.some((g) => g.includes('0 个测试文件')), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('报告里必须明写「模型 advisory，非确定性门」', async () => {
  const root = await fixture({ 'test/x.test.js': "test('a', () => {\n  assert.equal(x, 1)\n})\n" })
  try {
    const report = await runAssertionProbe({ root })
    assert.equal(report.gaps.some((g) => g.includes('模型 advisory，非确定性门')), true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('Python assert 语句 / pytest.raises 算强断言（AT-01 不再误报）', () => {
  assert.deepEqual(detectAssertions('    assert x == 1'), [{ kind: 'strong', id: 'strong' }])
  assert.deepEqual(detectAssertions('    assert(x)'), [{ kind: 'strong', id: 'strong' }])
  assert.deepEqual(detectAssertions('    with pytest.raises(ValueError):'), [{ kind: 'strong', id: 'strong' }])
})
