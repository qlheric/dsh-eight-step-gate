/**
 * dsh-eight-step-gate —— 把「AI 写的代码能不能上线」拆成八步的可执行门链。
 *
 * 设计约束（刻意的）：
 *   1. **零运行时依赖、零构建**：纯 ESM，只用 Node 内置模块；不引 semgrep/gitleaks 等外部 CLI。
 *   2. **只读**：所有门只读被审目标项目，**绝不修改它**（不写缓存、不格式化、不改配置）。
 *   3. **退出码语义唯一**：0=绿 / 2=红 / 3=转人工 / 4=门自身故障。一个码一个意思。
 *   4. **必须报"查了什么"**：逐行清单（禁只报 PASS 汇总句）+ 覆盖账 + 结论带 file:line。
 *   5. **0 findings 必须显式写「未覆盖 — 复查」**；工具/输入缺失 ⇒ 判「转人工」不判「通过」。
 *   6. **门必须能红**：每道门自带 `--self-test` 阴性对照（注入坏样本 ⇒ exit 2）。
 *   7. **不夸大**：模型判断的部分明写「模型 advisory，非确定性门」。
 *   8. **注册即 effect**：任一注册失败 → 逆序回滚，绝不留"注册了一半"的状态。
 *   9. **参数 schema 只用允许的词汇**：type/required(仅 true)/description/default/enum/items。
 *
 * 交付六道门（①需求覆盖账 ②边界条件 ③危险模式 ⑥假测试断言探针 ⑦监控回滚 ⑧签字）
 * + 两条入口：`npm run gate:all`（全量）与 `npm run gate:auto`（**只审改动面**）。
 *
 * ★ 2026-11-20 新增：**自动审查** —— 每轮结束（`turn/end`）按 diff 范围跑相关门，
 *   **GREEN 静默，只报 RED/MANUAL**。存在的理由：门造好了没人每次都跑，等于没有门。
 *   设计对照：opencode-review 的 `session.idle` + 冷却（`src/index.ts`）。
 */

import { defineTool } from '@deepseek-ai/dsh-tools'

import { registerTools } from './lib/registry.js'
import { TOOLS } from './lib/tools.js'
import { runAutoReview, summarizeForChat } from './lib/auto-review.js'

export const name = '@qlheric/dsh-eight-step-gate'

/**
 * 只有 `tools` 是硬依赖（注册工具用）。
 * 自动审查需要的 `agents` / `session` 走 `ctx.get(...)` 可选读取 ——
 * 没有它们的 profile 里，插件仍应能正常注册工具，而不是整体失活。
 */
export const inject = ['tools']

/** 自动审查的默认配置（可在 profile 的 cordis.patch.yml 里覆盖）。 */
export const DEFAULT_AUTO_CONFIG = Object.freeze({
  enabled: true,
  scope: 'uncommitted',
  cooldownSeconds: 120,
  maxChangedFiles: 200,
})

/**
 * 把一次自动审查的结果推回会话（**尽力而为**，失败不影响门本身）。
 *
 * 为什么是"尽力而为"：`agent.inject` 是宿主能力，本插件不硬依赖它；
 * 拿不到就退化成 host 日志，绝不因为通知失败而让插件报错。
 *
 * @param {object} ctx
 * @param {{sessionId: string, agent?: object}} target
 * @param {string} text
 * @returns {boolean} 是否真的推给了模型
 */
function notifyAgent(ctx, target, text) {
  try {
    const agent = target.agent ?? ctx.get?.('agents')?.get?.(target.sessionId)
    if (agent && typeof agent.inject === 'function') {
      agent.inject([{ type: 'text', text }])
      return true
    }
  } catch { /* fall through to log */ }
  try {
    console.log(`[dsh-eight-step-gate] ${text}`)
  } catch { /* ignore */ }
  return false
}

/**
 * 注册自动审查：监听 `session/event` 里的 `turn/end`。
 *
 * 为什么挂 `session/event` 而不是 Event 目录：宿主**没有** `turn/end` 这个**监听事件**
 * （Event 目录里最接近的是 `agent/turn-stopping`，那是"即将关闭"且是 serial、会阻塞关轮）。
 * `turn/end` 是 **Session 事件**（`SessionEventMap['turn/end']`），要经 `session/event`（post-commit）观察。
 *
 * 纪律：
 *   · 只处理 `reason.kind === 'completed'`（中断/出错/被拦的轮次不审，避免噪音）
 *   · **异步跑、不阻塞关轮**（`setImmediate`），失败只记日志
 *   · 同一会话并发保护（跑着就不再起）
 *
 * @param {object} ctx
 * @param {object} config
 * @returns {() => void} disposer
 */
function registerAutoReview(ctx, config) {
  if (config.enabled !== true) return () => {}

  /** 正在跑的会话（防同会话叠加） */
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
      // 异步：不阻塞关轮
      setImmediate(async () => {
        try {
          const result = await runAutoReview({
            root,
            scope: config.scope,
            cooldownSeconds: config.cooldownSeconds,
            maxChangedFiles: config.maxChangedFiles,
            persistState: true,
          })
          const summary = summarizeForChat(result)
          // GREEN / 冷却 / 没改动 ⇒ 静默（summarizeForChat 返回 null）
          if (summary !== null) notifyAgent(ctx, { sessionId }, summary)
        } catch (error) {
          try { console.warn(`[dsh-eight-step-gate] 自动审查失败：${String(error?.message ?? error)}`) } catch { /* ignore */ }
        } finally {
          inFlight.delete(sessionId)
        }
      })
    } catch { /* 监听器绝不抛 */ }
  }

  return ctx.on('session/event', handler)
}

export function apply(ctx, config) {
  const resolved = { ...DEFAULT_AUTO_CONFIG, ...(config ?? {}) }
  const disposeTools = registerTools(ctx, TOOLS, defineTool, 'dsh-eight-step-gate')
  const disposeAuto = registerAutoReview(ctx, resolved.auto ?? resolved)
  return () => {
    try { disposeAuto?.() } catch { /* ignore */ }
    try { disposeTools?.() } catch { /* ignore */ }
  }
}
