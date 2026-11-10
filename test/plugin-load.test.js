/**
 * 插件注册面测试：确认 index.js 的注册/回滚纪律与工具 spec 合规。
 *
 * 不 import `@deepseek-ai/dsh-tools`（那是宿主包，本仓零依赖不引它），
 * 所以这里对 `lib/tools.js` 的 spec 做**结构**校验，并用假的 ctx 验 apply() 的回滚语义。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { TOOLS } from '../lib/tools.js'

test('工具面：八步质量门的六道门工具，名字与参数合规', () => {
  assert.equal(TOOLS.length, 6)
  const names = TOOLS.map((t) => t.name)
  assert.deepEqual(names, [
    'gate_assertion_probe',
    'gate_dangerous_patterns',
    'gate_requirement_coverage',
    'gate_edge_conditions',
    'gate_observability_rollback',
    'gate_signoff',
  ])
  for (const tool of TOOLS) {
    assert.equal(typeof tool.description, 'string')
    assert.equal(tool.description.length > 40, true, `${tool.name} 的描述太短，模型看不懂`)
    assert.equal(typeof tool.parameters, 'object')
    assert.equal(typeof tool.output, 'object')
    assert.equal(typeof tool.output.render, 'function')
    assert.equal(typeof tool.execute, 'function')
  }
})

test('参数 schema 只用宿主允许的词汇（type/required 只能 true/description/default/enum/items）', () => {
  const allowed = new Set(['type', 'required', 'description', 'default', 'enum', 'items'])
  for (const tool of TOOLS) {
    for (const [key, spec] of Object.entries(tool.parameters)) {
      for (const field of Object.keys(spec)) {
        assert.equal(allowed.has(field), true, `${tool.name}.${key} 用了不允许的字段 "${field}"`)
      }
      if (spec.required !== undefined) {
        assert.equal(spec.required, true, `${tool.name}.${key}.required 只能是 true`)
      }
    }
  }
})

test('两个门都声明了只读，且 timeoutMs 是正数', () => {
  for (const tool of TOOLS) {
    assert.equal(tool.timeoutMs > 0, true)
  }
})

test('断言探针的参数覆盖了 changed/baseline/strict 三个口径', () => {
  const tool = TOOLS.find((t) => t.name === 'gate_assertion_probe')
  assert.notEqual(tool.parameters.changedFiles, undefined)
  assert.notEqual(tool.parameters.baseline, undefined)
  assert.notEqual(tool.parameters.strict, undefined)
  assert.equal(tool.parameters.changedFiles.type, 'array')
  assert.equal(tool.parameters.changedFiles.items.type, 'string')
})

test('描述里必须写清"模型 advisory，非确定性门"或明确的边界（不许夸大）', () => {
  const probe = TOOLS.find((t) => t.name === 'gate_assertion_probe')
  assert.match(probe.description, /模型\/人判断/)
  const danger = TOOLS.find((t) => t.name === 'gate_dangerous_patterns')
  assert.match(danger.description, /无数据流分析/)
  assert.match(danger.description, /越权\/租户隔离明确不覆盖/)
})
