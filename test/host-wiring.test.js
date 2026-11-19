// esg:gate-identity:dangerous-patterns
// esg:self-file reason=本门的测试夹具文件：里面的坏样本是故意写的（验证宿主接线），不是被审代码的真缺陷

/**
 * 宿主接线（host-wiring）的测试 —— 用**假 ctx** 验"什么时候跑、跑完推什么"。
 *
 * 为什么能单测：接线逻辑抽在 `lib/host-wiring.js`，**不 import 任何宿主包**
 * （index.js 要 import `@deepseek-ai/dsh-tools`，纯 Node 环境解析不了 ⇒ 放在 index.js 里就测不了）。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_AUTO_CONFIG, notifyAgent, registerAutoReview } from '../lib/host-wiring.js'
import { EXIT } from '../lib/contract.js'

function fakeCtx() {
  const listeners = []
  return {
    listeners,
    on(name, fn) {
      listeners.push({ name, fn })
      return () => { listeners.length = 0 }
    },
    get() { return undefined },
  }
}

const flush = () => new Promise((r) => setTimeout(r, 30))

function fakeReport(exitCode) {
  return {
    status: exitCode === EXIT.GREEN ? 'GREEN' : 'RED',
    exitCode,
    gateResults: [{ id: 'dangerous', title: '危险模式', status: exitCode === EXIT.GREEN ? 'GREEN' : 'RED', findingCount: 1 }],
  }
}

test('host-wiring · 注册在 session/event 上（不是 turn-stopping，那个会阻塞关轮）', () => {
  const ctx = fakeCtx()
  registerAutoReview(ctx, { enabled: true }, { run: async () => ({ ran: false }) })
  assert.equal(ctx.listeners.length, 1)
  assert.equal(ctx.listeners[0].name, 'session/event')
})

test('host-wiring · enabled=false ⇒ 一个监听都不挂', () => {
  const ctx = fakeCtx()
  registerAutoReview(ctx, { enabled: false })
  assert.equal(ctx.listeners.length, 0)
})

test('host-wiring · 只认 turn/end + completed；其它事件不触发', async () => {
  const ctx = fakeCtx()
  let calls = 0
  registerAutoReview(ctx, { enabled: true }, { run: async () => { calls += 1; return { ran: false } } })
  const { fn } = ctx.listeners[0]
  const session = { id: 's1', header: { cwd: process.cwd() } }

  fn(session, { type: 'turn/start', data: {} })
  fn(session, { type: 'turn/end', data: { reason: { kind: 'error' } } }) // 出错轮次不审
  fn(session, { type: 'turn/end', data: { reason: { kind: 'aborted' } } }) // 中断轮次不审
  await flush()
  assert.equal(calls, 0, '非 completed 不许触发')

  fn(session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await flush()
  assert.equal(calls, 1, 'completed 必须触发')
})

test('host-wiring · 没有 cwd 的会话不跑（不猜路径）', async () => {
  const ctx = fakeCtx()
  let calls = 0
  registerAutoReview(ctx, { enabled: true }, { run: async () => { calls += 1; return { ran: false } } })
  ctx.listeners[0].fn({ id: 's2', header: {} }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await flush()
  assert.equal(calls, 0)
})

test('host-wiring · GREEN ⇒ 静默（一句话都不推）', async () => {
  const ctx = fakeCtx()
  const logged = []
  registerAutoReview(ctx, { enabled: true }, {
    run: async () => ({ ran: true, silent: true, skippedReason: null, changed: { files: ['a.js'] }, report: fakeReport(EXIT.GREEN) }),
    log: (l) => logged.push(l),
  })
  ctx.listeners[0].fn({ id: 's3', header: { cwd: '/r' } }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await flush()
  assert.deepEqual(logged, [])
})

test('host-wiring · RED ⇒ 推一句话（含门名与状态）', async () => {
  const ctx = fakeCtx()
  const logged = []
  registerAutoReview(ctx, { enabled: true }, {
    run: async () => ({ ran: true, silent: false, skippedReason: null, changed: { files: ['a.js'] }, report: fakeReport(EXIT.RED) }),
    log: (l) => logged.push(l),
  })
  ctx.listeners[0].fn({ id: 's4', header: { cwd: '/r' } }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await flush()
  assert.equal(logged.length, 1)
  assert.match(logged[0], /RED/)
  assert.match(logged[0], /危险模式/)
})

test('host-wiring · 跑挂了只记日志，绝不让监听器抛', async () => {
  const ctx = fakeCtx()
  const warned = []
  registerAutoReview(ctx, { enabled: true }, {
    run: async () => { throw new Error('boom') },
    warn: (l) => warned.push(l),
  })
  ctx.listeners[0].fn({ id: 's5', header: { cwd: '/r' } }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await flush()
  assert.equal(warned.length, 1)
  assert.match(warned[0], /自动审查失败/)
})

test('host-wiring · 同会话并发保护（跑着就不再起）', async () => {
  const ctx = fakeCtx()
  let concurrent = 0
  let peak = 0
  registerAutoReview(ctx, { enabled: true }, {
    run: async () => {
      concurrent += 1
      peak = Math.max(peak, concurrent)
      await new Promise((r) => setTimeout(r, 60))
      concurrent -= 1
      return { ran: false }
    },
  })
  const { fn } = ctx.listeners[0]
  const session = { id: 's6', header: { cwd: '/r' } }
  fn(session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  fn(session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  fn(session, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
  await new Promise((r) => setTimeout(r, 120))
  assert.equal(peak, 1, '同一会话不许并发跑')
})

test('host-wiring · notifyAgent：拿不到 agent.inject 就退化成日志（不许抛）', () => {
  const logged = []
  const ok = notifyAgent({ get: () => undefined }, { sessionId: 's' }, 'hello', (l) => logged.push(l))
  assert.equal(ok, false)
  assert.equal(logged.length, 1)

  // agent.inject 存在 ⇒ 优先用它，且必须是一条**消息对象**（不是内容块数组）
  let injected = null
  const ctxWith = { get: () => ({ get: () => ({ inject: (message) => { injected = message } }) }) }
  assert.equal(notifyAgent(ctxWith, { sessionId: 's' }, 'hi'), true)

  // 宿主契约：inject(message: UserMessage) ⇒ { id, role, content, source }
  // 传数组会写出 inserted:[[block]]，让整个会话打不开（2026-11-20 真事故）。
  assert.equal(Array.isArray(injected), false, 'inject 收的是单条消息对象，不是数组')
  assert.equal(typeof injected.id, 'string')
  assert.ok(injected.id.length > 0, '消息 id 不能为空')
  assert.equal(injected.role, 'user')
  assert.ok(Array.isArray(injected.content), 'content 是内容块数组')
  assert.equal(injected.content[0].type, 'text')
  assert.equal(injected.content[0].text, 'hi')
  // ★ 2026-11-20 第二层坑：`source.kind` 写裸 `'plugin'` 是**退役形制**。
  //   宿主 asar 原文：`if (kind === 'plugin') return rewritePluginSource(...)`
  //   （只在"读旧会话"时迁移，另一条准入路径明写 refuses retired plugin wrappers）。
  //   新写入必须直写 `plugin:<名字>`，且**不再带 plugin 字段**。
  assert.equal(injected.source.kind, 'plugin:dsh-eight-step-gate')
  assert.equal(Object.prototype.hasOwnProperty.call(injected.source, 'plugin'), false)
})

test('host-wiring · 默认配置：开着、冷却 120s、上限 200 个改动文件', () => {
  assert.equal(DEFAULT_AUTO_CONFIG.enabled, true)
  assert.equal(DEFAULT_AUTO_CONFIG.cooldownSeconds, 120)
  assert.equal(DEFAULT_AUTO_CONFIG.maxChangedFiles, 200)
  assert.equal(DEFAULT_AUTO_CONFIG.scope, 'uncommitted')
})
