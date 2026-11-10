/**
 * 注册/回滚语义的单元测试。
 *
 * 用假的 ctx + 假的 defineTool，**零依赖**验证「注册即 effect」：
 * 任一工具注册失败 ⇒ 逆序回滚已注册的 ⇒ 绝不留"注册了一半"的状态。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { registerTools } from '../lib/registry.js'
import { TOOLS } from '../lib/tools.js'

/** 假的 defineTool：原样返回 spec（宿主版还会编译 schema，这里不关心）。 */
const fakeDefineTool = (spec) => spec

/** 假的 ctx.tools：记录注册与释放的顺序。 */
function fakeCtx(failOnName = null) {
  const events = []
  return {
    events,
    tools: {
      register(spec) {
        events.push(`register:${spec.name}`)
        if (spec.name === failOnName) throw new Error(`注册 ${spec.name} 失败`)
        return () => events.push(`dispose:${spec.name}`)
      },
    },
  }
}

test('全部注册成功 ⇒ 返回卸载函数，卸载按逆序释放', () => {
  const ctx = fakeCtx()
  const dispose = registerTools(ctx, [{ name: 'a' }, { name: 'b' }], fakeDefineTool, 'test-plugin')
  assert.deepEqual(ctx.events, ['register:a', 'register:b'])
  dispose()
  assert.deepEqual(ctx.events, ['register:a', 'register:b', 'dispose:b', 'dispose:a'])
})

test('中间那个注册失败 ⇒ 已注册的全部逆序回滚', () => {
  const ctx = fakeCtx('b')
  assert.throws(
    () => registerTools(ctx, [{ name: 'a' }, { name: 'b' }, { name: 'c' }], fakeDefineTool, 'test-plugin'),
    /注册失败/,
  )
  // a 注册了、b 失败了、c 没注册 ⇒ 回滚只释放 a
  assert.deepEqual(ctx.events, ['register:a', 'register:b', 'dispose:a'])
})

test('回滚失败不掩盖原始错误', () => {
  const events = []
  const ctx = {
    events,
    tools: {
      register(spec) {
        events.push(`register:${spec.name}`)
        if (spec.name === 'b') throw new Error('原始错误')
        return () => {
          events.push(`dispose:${spec.name}`)
          throw new Error('回滚也炸了')
        }
      },
    },
  }
  assert.throws(
    () => registerTools(ctx, [{ name: 'a' }, { name: 'b' }], fakeDefineTool, 'test-plugin'),
    /原始错误/,
  )
  assert.equal(events.includes('dispose:a'), true)
})

test('卸载期异常不外抛', () => {
  const ctx = {
    events: [],
    tools: {
      register(spec) {
        return () => {
          throw new Error('卸载炸了')
        }
      },
    },
  }
  const dispose = registerTools(ctx, [{ name: 'a' }], fakeDefineTool, 'test-plugin')
  assert.doesNotThrow(() => dispose())
})

test('spec 非法（缺 name）⇒ 抛错且已注册的被回滚', () => {
  const ctx = fakeCtx()
  assert.throws(
    () => registerTools(ctx, [{ name: 'a' }, {}], fakeDefineTool, 'test-plugin'),
    /工具 spec 非法/,
  )
  assert.deepEqual(ctx.events, ['register:a', 'dispose:a'])
})

test('插件真实工具表能被注册（用假 defineTool）', () => {
  const ctx = fakeCtx()
  const dispose = registerTools(ctx, TOOLS, fakeDefineTool, 'dsh-eight-step-gate')
  assert.deepEqual(ctx.events, [
    'register:gate_assertion_probe',
    'register:gate_dangerous_patterns',
    'register:gate_requirement_coverage',
    'register:gate_edge_conditions',
    'register:gate_observability_rollback',
    'register:gate_signoff',
  ])
  dispose()
  assert.equal(ctx.events.length, 12)
})
