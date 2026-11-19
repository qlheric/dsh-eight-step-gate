// esg:gate-identity:dangerous-patterns
// esg:self-file reason=本门的测试夹具文件：里面的坏样本是故意写的（验证契约门能红），不是被审代码的真缺陷

/**
 * 宿主演进契约门（host-contract-check）的测试。
 *
 * 这道门是 2026-11-20 会话被写坏后的**防再犯机制**。所以测的重点是：
 *   · 四种坏形态**必须判红**（HC-01..HC-04）
 *   · Cordis 的 `ctx.inject([...], cb)` **必须不报**（第一版就是在这里假红一片）
 *   · 模块列表里的 `kind: 'plugin'` **必须不报**（workbench 的 modules.push）
 *   · 干净样本 0 error
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'

import { checkFileText } from '../lib/host-contract-check.js'

const errors = (hits) => hits.filter((h) => h.severity === 'error')
const rules = (hits) => hits.map((h) => h.ruleId)

test('HC-01 · agent.inject([...]) 必须判红（会写出 inserted:[[…]]）', () => {
  const text = 'agent.inject([{ type: "text", text: "hi" }])\n'
  assert.deepEqual(rules(errors(checkFileText('a.mjs', text))), ['HC-01'])
})

test('HC-01 · Cordis 的 ctx.inject([...], cb) 不许误报（依赖注入 ≠ 写会话）', () => {
  const text = [
    "ctx.inject(['settings'], (sctx) => { sctx.on('x', () => {}) })",
    "root.inject(['webServer', 'credentials'], (c) => {})",
    "this.ctx.inject(['typert'], (t) => {})",
  ].join('\n')
  assert.deepEqual(errors(checkFileText('a.mjs', text)), [])
})

test('HC-02 · source 里的裸 plugin 判红；单独一行只作候选', () => {
  const bad = 'source: { kind: "plugin", plugin: "x" },\n'
  assert.deepEqual(rules(errors(checkFileText('a.mjs', bad))), ['HC-02'])

  const goodKind = 'source: { kind: "plugin:demo" },\n'
  assert.deepEqual(errors(checkFileText('a.mjs', goodKind)), [])

  // 单独一行 kind: "plugin" —— 无法确认是不是消息 source ⇒ 候选，不改变红绿
  const ambiguous = '  kind: "plugin",\n'
  const hits = checkFileText('a.mjs', ambiguous)
  assert.equal(hits.some((h) => h.ruleId === 'HC-02' && h.severity === 'warn'), true)
  assert.deepEqual(errors(hits), [])
})

test('HC-02 · 模块列表里的 kind:plugin 不算（workbench 的 modules.push 曾假红）', () => {
  const text = "modules.push({ kind: 'plugin', id: name, name: pkg.name ?? name, version: '1.0.0' })\n"
  assert.deepEqual(errors(checkFileText('a.mjs', text)), [])
})

test('HC-03 · source 里仍带 plugin 字段判红；"plugin:demo" 字符串不算', () => {
  const bad = 'const s = { source: { kind: "plugin:x", plugin: "x" } }\n'
  assert.deepEqual(rules(errors(checkFileText('a.mjs', bad))), ['HC-03'])

  const good = 'const s = { source: { kind: "plugin:demo" } }\n'
  assert.deepEqual(errors(checkFileText('a.mjs', good)), [])
})

test('HC-04 · agent.inject({…}) 同行缺 role/id 判红', () => {
  const text = 'agent.inject({ content: [{ type: "text", text: "hi" }] })\n'
  assert.deepEqual(rules(errors(checkFileText('a.mjs', text))), ['HC-04'])
})

test('HC-05 · 有写会话调用但无形状自检 ⇒ 候选（不判红）', () => {
  const text = 'agent.inject(msg)\n'
  const hits = checkFileText('a.mjs', text)
  assert.equal(hits.some((h) => h.ruleId === 'HC-05' && h.severity === 'warn'), true)
  assert.deepEqual(errors(hits), [])
})

test('干净样本 0 error（含 createUserMessage 自检）', () => {
  const text = [
    'const message = buildUserMessage("hi")',
    'agent.inject(message)',
  ].join('\n')
  assert.deepEqual(errors(checkFileText('a.mjs', text)), [])
})

test('注释里的坏样本不许被当代码（我们踩过这个坑）', () => {
  const text = [
    '// agent.inject([{ type: "text", text: "示例" }])',
    ' * source: { kind: "plugin", plugin: "示例" }',
  ].join('\n')
  assert.deepEqual(errors(checkFileText('a.mjs', text)), [])
})
