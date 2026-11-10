/**
 * 第二批工具面（`lib/tools-batch2.js`）的结构校验。
 *
 * 口径与第一批 `test/plugin-load.test.js` 完全一致：
 *   · 参数 schema 只用宿主允许的词汇；
 *   · `required` 只能是 true；
 *   · 每个工具都有 description / parameters / output.render / execute / timeoutMs；
 *   · 描述里必须写清边界，不许夸大。
 *
 * 本文件**不**碰 `lib/tools.js`（第一批由别的 teammate 并行改）——
 * 合并由 Lead 统一做（见 `lib/tools-batch2.js` 顶部的合并说明）。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { TOOLS_BATCH2 } from '../lib/tools-batch2.js'

test('第二批四个门工具，名字与参数合规', () => {
  assert.equal(TOOLS_BATCH2.length, 4)
  const names = TOOLS_BATCH2.map((t) => t.name)
  assert.deepEqual(names, [
    'gate_requirement_coverage',
    'gate_edge_conditions',
    'gate_observability_rollback',
    'gate_signoff',
  ])
  for (const tool of TOOLS_BATCH2) {
    assert.equal(typeof tool.description, 'string')
    assert.equal(tool.description.length > 40, true, `${tool.name} 的描述太短，模型看不懂`)
    assert.equal(typeof tool.parameters, 'object')
    assert.equal(typeof tool.output, 'object')
    assert.equal(typeof tool.output.render, 'function')
    assert.equal(typeof tool.execute, 'function')
    assert.equal(tool.timeoutMs > 0, true)
  }
})

test('参数 schema 只用宿主允许的词汇（type/required 只能 true/description/default/enum/items）', () => {
  const allowed = new Set(['type', 'required', 'description', 'default', 'enum', 'items'])
  for (const tool of TOOLS_BATCH2) {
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

test('① 需求覆盖账门的参数覆盖了 map / mapPath / verifyTestIds', () => {
  const tool = TOOLS_BATCH2.find((t) => t.name === 'gate_requirement_coverage')
  assert.notEqual(tool.parameters.map, undefined)
  assert.notEqual(tool.parameters.mapPath, undefined)
  assert.notEqual(tool.parameters.verifyTestIds, undefined)
  assert.equal(tool.parameters.map.type, 'json')
  assert.equal(tool.parameters.mapPath.type, 'string')
})

test('② 边界条件门的参数覆盖了 externalCommands 插拔位', () => {
  const tool = TOOLS_BATCH2.find((t) => t.name === 'gate_edge_conditions')
  assert.notEqual(tool.parameters.externalCommands, undefined)
  assert.equal(tool.parameters.externalCommands.type, 'array')
  assert.equal(tool.parameters.externalCommands.items.type, 'json')
})

test('⑦ 监控回滚门与⑧ 签字门的参数覆盖了各自的输入', () => {
  const obs = TOOLS_BATCH2.find((t) => t.name === 'gate_observability_rollback')
  for (const key of ['runbookPath', 'rollbackPath', 'alertPath', 'skipHelpRun']) {
    assert.notEqual(obs.parameters[key], undefined, `缺参数 ${key}`)
  }
  const sign = TOOLS_BATCH2.find((t) => t.name === 'gate_signoff')
  for (const key of ['signoffPath', 'subject', 'subjects', 'maxAgeHours']) {
    assert.notEqual(sign.parameters[key], undefined, `缺参数 ${key}`)
  }
  assert.equal(sign.parameters.subjects.type, 'array')
  assert.equal(sign.parameters.subjects.items.type, 'string')
})

test('描述里必须写清边界（不许夸大）', () => {
  const req = TOOLS_BATCH2.find((t) => t.name === 'gate_requirement_coverage')
  assert.match(req.description, /模型 advisory，非确定性门/)

  const edge = TOOLS_BATCH2.find((t) => t.name === 'gate_edge_conditions')
  assert.match(edge.description, /不做 PBT \/ 变异测试/)
  assert.match(edge.description, /模型 advisory，非确定性门/)

  const obs = TOOLS_BATCH2.find((t) => t.name === 'gate_observability_rollback')
  assert.match(obs.description, /绝不执行回滚/)
  assert.match(obs.description, /模型 advisory，非确定性门/)

  const sign = TOOLS_BATCH2.find((t) => t.name === 'gate_signoff')
  assert.match(sign.description, /CODEOWNERS/)
  assert.match(sign.description, /模型 advisory，非确定性门/)
})

test('execute 能真跑（拿临时目录当被审项目），返回结构与退出码一致', async () => {
  const { mkdtemp, rm, mkdir, writeFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const path = await import('node:path')

  const root = await mkdtemp(path.join(tmpdir(), 'esg-tools-b2-'))
  try {
    await mkdir(path.join(root, 'src'), { recursive: true })
    await writeFile(path.join(root, 'src', 'a.js'), 'export const a = 1\n', 'utf8')

    const edge = TOOLS_BATCH2.find((t) => t.name === 'gate_edge_conditions')
    const result = await edge.execute({ repoRoot: root })
    assert.equal(result.gateId, 'edge-conditions')
    assert.equal(typeof result.exitCode, 'number')
    assert.equal(result.ok, result.exitCode === 0)
    assert.equal(typeof result.text, 'string')
    assert.match(result.text, /逐行清单/)

    const req = TOOLS_BATCH2.find((t) => t.name === 'gate_requirement_coverage')
    const reqResult = await req.execute({ repoRoot: root, map: { requirements: [] } })
    assert.equal(reqResult.gateId, 'requirement-coverage')
    assert.equal(reqResult.exitCode, 3) // 没有映射表文件 ⇒ 转人工，不是通过
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
