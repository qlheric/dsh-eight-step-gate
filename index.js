/**
 * dsh-eight-step-gate —— 把「AI 写的代码能不能上线」拆成八步的可执行门链。
 *
 * ★ 本文件只做**装配**：注册工具 + 挂自动审查。具体逻辑都在 lib/ 里（可单测）。
 *
 * 设计约束（刻意的）：
 *   1. **零运行时依赖、零构建**：纯 ESM，只用 Node 内置模块。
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
 * + 三条入口：`gate:all`（全仓六门）/ `gate:auto`（只审改动面）/ 宿主内 `turn/end` 自动跑。
 */

import { defineTool } from '@deepseek-ai/dsh-tools'

import { registerTools } from './lib/registry.js'
import { TOOLS } from './lib/tools.js'
import { DEFAULT_AUTO_CONFIG, registerAutoReview } from './lib/host-wiring.js'

export const name = '@qlheric/dsh-eight-step-gate'

export { DEFAULT_AUTO_CONFIG }

/**
 * 只有 `tools` 是硬依赖（注册工具用）。
 * 自动审查需要的 `agents` 走 `ctx.get(...)` 可选读取 ——
 * 没有它的 profile 里，插件仍应能正常注册工具，而不是整体失活。
 */
export const inject = ['tools']

export function apply(ctx, config) {
  const resolved = { ...DEFAULT_AUTO_CONFIG, ...(config ?? {}) }
  const disposeTools = registerTools(ctx, TOOLS, defineTool, 'dsh-eight-step-gate')
  // 自动审查的开关在 config.auto 里（也允许平铺，方便 profile 里一行写完）
  const disposeAuto = registerAutoReview(ctx, resolved.auto ?? resolved)
  return () => {
    try { disposeAuto?.() } catch { /* ignore */ }
    try { disposeTools?.() } catch { /* ignore */ }
  }
}
