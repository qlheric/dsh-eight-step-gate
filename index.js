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
 *   8. **注册即 effect**：任一工具注册失败 → 逆序回滚，绝不留"注册了一半"的状态。
 *   9. **参数 schema 只用 rc.2 允许的词汇**：type/required(仅 true)/description/default/enum/items/properties。
 *
 * 本批交付：第⑥步假测试断言探针 + 第③步危险模式门。
 * 第①②⑦⑧步的门留到第二批 —— 本包**明确不解决**那几步，见 README。
 */

import { defineTool } from '@deepseek-ai/dsh-tools'

import { registerTools } from './lib/registry.js'
import { TOOLS } from './lib/tools.js'

export const name = '@qlheric/dsh-eight-step-gate'
export const inject = ['tools']

export function apply(ctx) {
  return registerTools(ctx, TOOLS, defineTool, 'dsh-eight-step-gate')
}
