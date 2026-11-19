/**
 * auto-review —— **自动跑门**：会话一轮结束时，只审这次改动涉及的文件。
 *
 * 为什么要有它（本文件最重要的一句）：
 *   **门造好了没人每次都跑，等于没有门。**
 *   `gate:all` 只解决了"能一条命令跑"，没解决"什么时候跑"。本模块解决后者。
 *
 * 设计取舍（全部是刻意的）：
 *   1. **只审改动面**：只对 `git` 报的这次改动文件跑门，不重扫全仓（大仓也会很快）。
 *   2. **只跑"能对单文件下判断"的三门**：②边界 / ③危险模式 / ⑥假测试断言。
 *      **①需求覆盖账 / ⑦监控回滚 / ⑧签字 不跑** —— 它们判的是**仓库级产物在不在**，
 *      在自动模式下会**永远红**（没有 runbook / 签字记录的仓库一抓一大把）⇒ 那就成了永久噪音，
 *      人第一件事就是把它关掉。
 *   3. **GREEN 静默**：通过就不说话。**只报 RED / MANUAL**。
 *   4. **冷却**：同一仓库 N 秒内不重复跑（默认 120 秒）。
 *   5. **不写被审仓库**：冷却状态写系统临时目录，**项目目录一个字节都不写**。
 *   6. **取不到改动清单 ⇒ 不跑**（`skipped` + 原因），**绝不当成"没有改动"**。
 */

import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { collectChangedFiles } from './diff-scope.js'
import { runAllGates } from './gate-all.js'
import { EXIT } from './contract.js'
import { isSourceFile, isTestFile } from './assertion-probe.js'

/** 自动模式下跑的候选门（只放"能对单文件下判断"的）。 */
export const AUTO_GATE_IDS = Object.freeze(['edges', 'dangerous', 'assertions'])

/**
 * 按**改动内容**挑该跑哪几门。
 *
 * 为什么必须挑：
 *   改了 1 个非测试文件就去跑"假测试断言探针" ⇒ 它可审 0 个测试文件 ⇒ 判 **MANUAL** ⇒
 *   每次改动都会多一条"转人工"，人第一件事就是把自动审查关掉。
 *   **只跑跟这次改动相关的门**，是自动模式能不能长期活下来的关键。
 *
 * @param {string[]} changedFiles POSIX 相对路径
 * @returns {string[]}
 */
export function selectAutoGates(changedFiles) {
  const files = Array.isArray(changedFiles) ? changedFiles : []
  const gates = ['dangerous'] // 任何改动都值得过一遍危险模式
  if (files.some((f) => isTestFile(f))) gates.push('assertions')
  if (files.some((f) => isSourceFile(f))) gates.push('edges')
  return gates
}

/** 自动模式最多看多少个改动文件（超了就不自动跑，防止大仓拖慢每轮对话）。 */
export const DEFAULT_MAX_CHANGED_FILES = 200

/** 默认冷却秒数。 */
export const DEFAULT_COOLDOWN_SECONDS = 120

/**
 * 冷却状态文件路径（系统临时目录，**不写被审仓库**）。
 *
 * 用仓库绝对路径的 sha256 前 16 位做文件名 ⇒ 不同仓库互不干扰。
 *
 * @param {string} root
 * @returns {string}
 */
export function stateFilePath(root) {
  const key = createHash('sha256').update(path.resolve(String(root))).digest('hex').slice(0, 16)
  return path.join(tmpdir(), 'dsh-eight-step-gate', `auto-${key}.json`)
}

async function readState(file) {
  try {
    return JSON.parse(await readFile(file, 'utf8'))
  } catch {
    return { lastRunAt: 0 }
  }
}

async function writeState(file, state) {
  try {
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
  } catch {
    // 状态写不进去 ⇒ 降级为"每次都跑"，不影响判据
  }
}

/**
 * 跑一次自动审查。
 *
 * @param {object} options
 * @param {string} options.root 被审仓库根
 * @param {string} [options.scope='uncommitted'] diff 范围
 * @param {number} [options.cooldownSeconds=DEFAULT_COOLDOWN_SECONDS]
 * @param {number} [options.now=Date.now()] 注入时间（便于测试）
 * @param {boolean} [options.ignoreCooldown=false]
 * @param {boolean} [options.persistState=true] 测试时可关
 * @param {string[]} [options.only] 覆盖默认的三门
 * @returns {Promise<{
 *   ran: boolean,
 *   skippedReason: string|null,
 *   report: object|null,
 *   changed: object|null,
 *   silent: boolean,
 * }>}
 */
export async function runAutoReview(options = {}) {
  const root = options.root
  const scope = options.scope ?? 'uncommitted'
  const cooldownSeconds = options.cooldownSeconds ?? DEFAULT_COOLDOWN_SECONDS
  const now = options.now ?? Date.now()
  const persist = options.persistState !== false
  const file = stateFilePath(root)

  // ── 1. 冷却 ───────────────────────────────────────────────────────────
  if (options.ignoreCooldown !== true) {
    const state = await readState(file)
    const last = Number(state.lastRunAt ?? 0)
    if (Number.isFinite(last) && now - last < cooldownSeconds * 1000) {
      return {
        ran: false,
        skippedReason: `冷却中（距上次 ${Math.round((now - last) / 1000)}s < ${cooldownSeconds}s）`,
        report: null,
        changed: null,
        silent: true,
      }
    }
  }

  // ── 2. 取改动清单（取不到 ⇒ 不跑，不许当成"没改动"）──────────────────
  const changed = await collectChangedFiles({ root, scope, maxFiles: options.maxChangedFiles ?? DEFAULT_MAX_CHANGED_FILES })
  if (!changed.ok) {
    return { ran: false, skippedReason: changed.reason ?? '取不到改动清单', report: null, changed, silent: false }
  }
  if (changed.truncated) {
    return {
      ran: false,
      skippedReason: `改动文件数超过上限（${options.maxChangedFiles ?? DEFAULT_MAX_CHANGED_FILES} 个）—— 自动审查跳过，请手动跑 npm run gate:all` ,
      report: null,
      changed,
      silent: false,
    }
  }

  if (changed.files.length === 0) {
    return {
      ran: false,
      skippedReason: changed.deleted.length > 0
        ? `本次只有删除（${changed.deleted.length} 个），没有可审的新内容`
        : '本次没有改动文件',
      report: null,
      changed,
      silent: true,
    }
  }

  // ── 3. 只审改动面 ─────────────────────────────────────────────────────
  const report = await runAllGates({
    root,
    only: (options.only ?? selectAutoGates(changed.files)).join(','),
    onlyPaths: changed.files,
  })

  // 标题如实反映"自动 + 只审改动面"（别照抄 gate:all 的"六门全跑"）
  report.title = `自动审查 · 只审改动面（${changed.files.length} 个改动文件，范围 ${scope}）`
  report.command = `node cli/gate-auto.mjs ${root} --scope ${scope}`

  // 删除的文件单独披露（删测试 / 删鉴权是很危险的信号，不能当没发生）
  if (changed.deleted.length > 0) {
    report.gaps.push(`本次删除了 ${changed.deleted.length} 个文件：${changed.deleted.slice(0, 10).join('、')}${changed.deleted.length > 10 ? '…' : ''} —— 删除本身不在本门判据内，请人看一眼`)
  }
  // 截断已在上面提前 return（自动模式不扫超大改动集）

  // ── 4. 记录状态 ───────────────────────────────────────────────────────
  if (persist) await writeState(file, { lastRunAt: now, scope, status: report.status, exitCode: report.exitCode })

  // ── 5. GREEN 静默 ─────────────────────────────────────────────────────
  const silent = report.exitCode === EXIT.GREEN
  return { ran: true, skippedReason: null, report, changed, silent }
}

/**
 * 把自动审查结果压成**一行**（给会话通知用；不刷屏）。
 *
 * GREEN ⇒ 返回 null（静默）。RED/MANUAL 才给一句话。
 *
 * @param {{ran: boolean, report: object|null, skippedReason: string|null, changed: object|null}} result
 * @returns {string|null}
 */
export function summarizeForChat(result) {
  if (result?.ran !== true || result?.report == null) return null
  const report = result.report
  if (report.exitCode === EXIT.GREEN) return null

  const bad = (report.gateResults ?? []).filter((g) => g.status !== 'GREEN')
  const parts = bad.map((g) => `${g.title}=${g.status}(${g.findingCount})`)
  const head = report.status === 'RED'
    ? `八步质量门：本次改动 **RED**`
    : `八步质量门：**${report.status}**（判不了）`
  return `${head} —— ${parts.join('；')}；改动 ${result.changed?.files?.length ?? 0} 个文件。明细跑 \`npm run gate:auto\`。`
}
