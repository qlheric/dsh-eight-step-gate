/**
 * host-wiring —— 把自动审查接进宿主的那一层（**不 import 任何宿主包**，所以能单测）。
 *
 * 为什么单独一个文件：`index.js` 要 `import { defineTool } from '@deepseek-ai/dsh-tools'`，
 * 那是宿主包，在纯 Node 测试环境里不可解析 ⇒ 接线逻辑放在 index.js 里就**测不了**。
 * 抽出来之后，这里只用 `ctx.on` / `ctx.get`，可以用假 ctx 完整验证"什么时候跑、跑完推什么"。
 *
 * 挂点选择（重要，别顺手换）：
 *   宿主**没有** `turn/end` 这个**监听事件**。Event 目录里最接近的是 `agent/turn-stopping`，
 *   但它是 **serial**（会 await 监听器 ⇒ **阻塞关轮**）。`turn/end` 是 **Session 事件**
 *   （`SessionEventMap['turn/end']`），必须经 `session/event`（post-commit）观察 —— 不阻塞、且已落盘。
 */

import { runAutoReview, summarizeForChat } from './auto-review.js'

/** 自动审查的默认配置（可在 profile 的 cordis.patch.yml 里覆盖）。 */
export const DEFAULT_AUTO_CONFIG = Object.freeze({
  enabled: true,
  scope: 'uncommitted',
  cooldownSeconds: 120,
  maxChangedFiles: 200,
})

/** 本插件在消息来源里的标识（`source.kind = 'plugin'` 时必填）。 */
const PLUGIN_NAME = 'dsh-eight-step-gate'

/** 生成一条宿主认可的 user 消息 id。 */
function newMessageId() {
  try {
    return globalThis.crypto.randomUUID()
  } catch {
    return `gate-${Date.now()}-${Math.random().toString(16).slice(2)}`
  }
}

/**
 * 把一次自动审查的结果推回会话（**尽力而为**，失败不影响门本身）。
 *
 * ⚠️ 宿主契约（`@deepseek-ai/dsh-agent` / `dsh-agent-loop`，v0.2.2）：
 *   `agent.inject(message: UserMessage)` —— 收的是**一条消息对象**
 *   `{ id, role, content, source }`，不是内容块数组。
 *   宿主内部 `inject → send → inbox.splice(..., [message])`，会把入参原样写进
 *   `agent/inbox/spliced.inserted`；会话格式校验要求那里的**每个成员都是消息对象**。
 *   ⇒ 传 `[{ type: 'text', text }]` 会写出 `inserted: [[{…}]]`，
 *   下一次打开该会话时校验失败，整个会话**永久打不开**（2026-11-20 真事故）。
 *
 * `agent.inject` 是宿主能力，本插件不硬依赖它；拿不到就退化成 host 日志，
 * 绝不因为"通知失败"让插件报错。
 *
 * @param {object} ctx
 * @param {{sessionId: string}} target
 * @param {string} text
 * @param {(line: string) => void} [log]
 * @returns {boolean} 是否真的推给了模型
 */
export function notifyAgent(ctx, target, text, log = console.log) {
  if (typeof text !== 'string' || text === '') return false
  try {
    const agent = ctx.get?.('agents')?.get?.(target.sessionId)
    if (agent && typeof agent.inject === 'function') {
      agent.inject({
        id: newMessageId(),
        role: 'user',
        content: [{ type: 'text', text }],
        source: { kind: 'plugin', plugin: PLUGIN_NAME },
      })
      return true
    }
  } catch { /* fall through */ }
  try {
    log(`[dsh-eight-step-gate] ${text}`)
  } catch { /* ignore */ }
  return false
}

/**
 * 注册自动审查：监听 `session/event` 里的 `turn/end`。
 *
 * 纪律：
 *   · 只处理 `reason.kind === 'completed'`（中断/出错/被拦的轮次不审，避免噪音）
 *   · **异步跑、不阻塞关轮**（`setImmediate`），失败只记日志
 *   · 同一会话并发保护（跑着就不再起）
 *   · 监听器**绝不抛**
 *
 * @param {object} ctx 需要 `ctx.on`，可选 `ctx.get`
 * @param {object} config
 * @param {{log?: Function, warn?: Function, run?: Function}} [deps] 测试注入用
 * @returns {() => void} disposer
 */
export function registerAutoReview(ctx, config, deps = {}) {
  const resolved = { ...DEFAULT_AUTO_CONFIG, ...(config ?? {}) }
  if (resolved.enabled !== true) return () => {}

  const log = deps.log ?? console.log
  const warn = deps.warn ?? console.warn
  const run = deps.run ?? runAutoReview
  const inFlight = new Set()

  const handler = (session, event) => {
    try {
      if (event?.type !== 'turn/end') return
      if (event?.data?.reason?.kind !== 'completed') return
      const sessionId = String(session?.id ?? '')
      if (sessionId === '' || inFlight.has(sessionId)) return

      const root = session?.header?.cwd
      if (typeof root !== 'string' || root === '') return

      inFlight.add(sessionId)
      setImmediate(async () => {
        try {
          const result = await run({
            root,
            scope: resolved.scope,
            cooldownSeconds: resolved.cooldownSeconds,
            maxChangedFiles: resolved.maxChangedFiles,
            persistState: true,
          })
          const summary = summarizeForChat(result)
          // GREEN / 冷却 / 没改动 / 超上限 ⇒ summarizeForChat 返回 null ⇒ 静默
          if (summary !== null) notifyAgent(ctx, { sessionId }, summary, log)
        } catch (error) {
          try { warn(`[dsh-eight-step-gate] 自动审查失败：${String(error?.message ?? error)}`) } catch { /* ignore */ }
        } finally {
          inFlight.delete(sessionId)
        }
      })
    } catch { /* 监听器绝不抛 */ }
  }

  return ctx.on('session/event', handler)
}
