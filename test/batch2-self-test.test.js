/**
 * 第二批四道门的 **self-test 端到端**测试：真的把 CLI 跑起来，确认它 exit 2。
 *
 * 纪律（同第一批 `test/self-test.test.js`）：**"设计上能红"不算，必须真跑一次并留输出**。
 *
 * 单独一个文件（不并进 `test/self-test.test.js`）：第一批的门还在并行修，
 * 分开写 ⇒ 零写冲突。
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

test('① 需求覆盖账门 --self-test ⇒ exit 2 且六类坏样本都命中', () => {
  const result = runCli('requirement-coverage.mjs')
  assert.equal(result.status, 2, `期望 exit 2，实际 ${result.status}\n${result.stdout}\n${result.stderr}`)
  assert.match(result.stdout, /自检结论：✓ 坏样本被判红/)
  for (const rule of ['RC-01', 'RC-02', 'RC-03', 'RC-04', 'RC-05', 'RC-06']) {
    assert.match(result.stdout, new RegExp(rule), `缺规则 ${rule}`)
  }
  assert.match(result.stdout, /退出码 2 —— RED/)
})

test('② 边界条件门 --self-test ⇒ exit 2 且确定性规则都命中', () => {
  const result = runCli('edge-conditions.mjs')
  assert.equal(result.status, 2, `期望 exit 2，实际 ${result.status}\n${result.stdout}\n${result.stderr}`)
  assert.match(result.stdout, /自检结论：✓ 坏样本被判红/)
  for (const rule of ['EC-01', 'EC-03', 'EC-05', 'EC-06']) {
    assert.match(result.stdout, new RegExp(rule), `缺规则 ${rule}`)
  }
  assert.match(result.stdout, /退出码 2 —— RED/)
})

test('⑦ 监控回滚存在性门 --self-test ⇒ exit 2 且四类坏样本都命中', () => {
  const result = runCli('observability-rollback.mjs')
  assert.equal(result.status, 2, `期望 exit 2，实际 ${result.status}\n${result.stdout}\n${result.stderr}`)
  assert.match(result.stdout, /自检结论：✓ 坏样本被判红/)
  for (const rule of ['OR-01', 'OR-05', 'OR-06', 'OR-08']) {
    assert.match(result.stdout, new RegExp(rule), `缺规则 ${rule}`)
  }
  assert.match(result.stdout, /退出码 2 —— RED/)
})

test('⑧ 签字门 --self-test ⇒ exit 2 且五类坏样本都命中', () => {
  const result = runCli('signoff.mjs')
  assert.equal(result.status, 2, `期望 exit 2，实际 ${result.status}\n${result.stdout}\n${result.stderr}`)
  assert.match(result.stdout, /自检结论：✓ 坏样本被判红/)
  for (const rule of ['SG-03', 'SG-04', 'SG-05', 'SG-06', 'SG-08']) {
    assert.match(result.stdout, new RegExp(rule), `缺规则 ${rule}`)
  }
  assert.match(result.stdout, /退出码 2 —— RED/)
})

test('第二批四道门的自检输出必须逐行带 ✗ 状态词（不是汇总句）', () => {
  for (const cli of ['requirement-coverage.mjs', 'edge-conditions.mjs', 'observability-rollback.mjs', 'signoff.mjs']) {
    const result = runCli(cli)
    const failLines = result.stdout.split('\n').filter((l) => l.includes('✗ fail'))
    assert.equal(failLines.length >= 3, true, `${cli} 的逐行 ✗ 太少：${failLines.length}`)
  }
})

test('第二批四道门的自检输出必须显式写「未覆盖 — 复查」', () => {
  for (const cli of ['requirement-coverage.mjs', 'edge-conditions.mjs', 'observability-rollback.mjs', 'signoff.mjs']) {
    const result = runCli(cli)
    assert.match(result.stdout, /未覆盖 — 复查/, `${cli} 缺「未覆盖 — 复查」`)
  }
})

test('第二批四道门的自检输出必须写清各自「明确不覆盖」的部分', () => {
  const req = runCli('requirement-coverage.mjs')
  assert.match(req.stdout, /模型 advisory，非确定性门/)

  const edge = runCli('edge-conditions.mjs')
  assert.match(edge.stdout, /PBT/)

  const obs = runCli('observability-rollback.mjs')
  assert.match(obs.stdout, /绝不执行回滚/)

  const sign = runCli('signoff.mjs')
  assert.match(sign.stdout, /CODEOWNERS/)
})
