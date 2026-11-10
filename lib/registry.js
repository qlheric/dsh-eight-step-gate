/**
 * registry —— 工具注册的**可测**装配层。
 *
 * 为什么要单独抽一层：`index.js` 直接 import `@deepseek-ai/dsh-tools`（宿主包），
 * 本仓零依赖、跑 `npm test` 时那个包不在 ⇒ `index.js` 没法在单元测试里 import。
 * 把「注册 + 逆序回滚 + 卸载」这段逻辑抽出来，`defineTool` 当参数传进来，
 * 就能在**零依赖**的单元测试里真验回滚语义。
 *
 * 纪律（照 dsh-toolbox / dsh-code-atlas 的做法）：
 *   **注册即 effect** —— 任一工具注册失败 ⇒ 逆序回滚已注册的，绝不留"注册了一半"的状态；
 *   卸载期异常不外抛；回滚失败不掩盖原始错误。
 */

/**
 * 把一组工具 spec 注册进 ctx.tools。
 *
 * @param {object} ctx 宿主的 Cordis context（只要 ctx.tools.register）
 * @param {Array<object>} specs 工具 spec 数组
 * @param {(spec: object) => object} defineTool 宿主的 defineTool
 * @param {string} pluginName 插件名（写进错误消息）
 * @returns {() => void} 卸载函数（逆序 dispose）
 */
export function registerTools(ctx, specs, defineTool, pluginName) {
  const disposers = []
  const registered = []
  try {
    for (const spec of specs) {
      if (spec === undefined || spec === null || typeof spec.name !== 'string') {
        throw new Error('工具 spec 非法（缺 name）')
      }
      disposers.push(ctx.tools.register(defineTool(spec)))
      registered.push(spec.name)
    }
  } catch (error) {
    for (const dispose of [...disposers].reverse()) {
      try {
        dispose()
      } catch {
        /* 回滚失败不掩盖原始错误 */
      }
    }
    throw new Error(
      `${pluginName}: 注册失败（已回滚 ${registered.length} 个：${registered.join(', ') || '无'}）：${String(error?.message ?? error)}`,
    )
  }
  console.log(`[${pluginName}] 已注册 ${registered.length} 个工具：${registered.join(', ')}`)
  return () => {
    for (const dispose of [...disposers].reverse()) {
      try {
        dispose()
      } catch {
        /* 卸载期异常不外抛 */
      }
    }
  }
}
