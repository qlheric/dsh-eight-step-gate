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
import { ALWAYS_SKIP_PATH_PARTS, TEXT_EXTENSIONS } from './scan.js'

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


/**
 * 这个改动路径**值不值得审**（必须在判"改动是否超上限"**之前**先过滤）。
 *
 * 为什么顺序重要：大工作区里 `git status -uall` 动辄几千条（工具缓存、调研克隆、临时目录）。
 * 若先按总数判上限 ⇒ 自动审查**永远跳过** ⇒ 在主战场上等于不存在。
 * （2026-11-20 实测：主仓 8319 条改动，其中 `.orca-update` 一个目录就占 6346 条。）
 *
 * 排除三类：
 *   ① 通用 VCS/依赖/构建片段（`ALWAYS_SKIP_PATH_PARTS`，与各门同源）
 *   ② **顶层 `_` / `.` 开头的目录**（本机惯例：`_research` `_tmp` `_diag` `.orca-update` `.dsh_probe`）
 *      —— 可用 `excludeTopDirs: false` 关掉，或用 `excludePathParts` 追加
 *   ③ **备份/临时文件**（`backup-*.js` / `*-dump.js` / `*.bak` / `*.orig` / `*.tmp` / `*~`）
 *      —— 可用 `excludeTempFiles: false` 关掉
 *   ④ 非文本扩展名
 *
 * 为什么要有 ③（2026-11-22 实测）：`G:\workagent1` 里两个 **09-05 留下的未跟踪临时脚本**
 * （`backup-dsh-session-persistence-jsonl-index.js`、`zstd-dump.js`）让自动审查**连红 5 次**。
 * 问题是真的（确有裸 catch / 共享状态），但那是**一次性工具**、不值得修 ⇒
 * **长期红 = 噪音**，而噪音会让人学会忽略这条门（比没有门更糟）。
 * 口径刻意**保守**：只按**文件名形态**排除，不按目录名（避免把 `backup/` 里真代码整片放过）。
 *
 * @param {string} rel POSIX 相对路径
 * @param {{excludePathParts?: string[], excludeTopDirs?: boolean, excludeTempFiles?: boolean}} [options]
 * @returns {boolean}
 */
export function isAuditablePath(rel, options = {}) {
  const text = String(rel ?? "")
  if (text === "") return false
  const parts = text.split("/")
  const extra = Array.isArray(options.excludePathParts) ? options.excludePathParts : []
  for (const frag of [...ALWAYS_SKIP_PATH_PARTS, ...extra]) {
    if (frag !== "" && text.includes(frag)) return false
  }
  if (options.excludeTopDirs !== false && parts.length > 1) {
    if (/^[._]/.test(parts[0])) return false
  }
  if (options.excludeTempFiles !== false) {
    if (isBackupOrTempName(parts[parts.length - 1])) return false
  }
  const dot = text.lastIndexOf(".")
  const ext = dot >= 0 ? text.slice(dot).toLowerCase() : ""
  if (!TEXT_EXTENSIONS.has(ext)) return false
  return true
}

/**
 * 这个**文件名**是不是"备份 / 临时 / 一次性工具"。
 *
 * 判据刻意保守，只认明确形态：
 *   · `backup-xxx` / `bak-xxx` / `tmp-xxx` / `old-xxx` 开头
 *   · `xxx.bak` / `xxx.orig` / `xxx.old` / `xxx.tmp` 结尾
 *   · `xxx-dump.js` / `xxx_dump.py` / `xxx.dump.js`（一次性转储工具）
 *   · `xxx~`（编辑器备份）
 *   · **`_` 开头的散落脚本**（`_tmp_cdp_smoke.mjs` / `_audit2_*.py`）——
 *     但**保护 dunder**（`__init__.py` / `__main__.py`）：`^_(?!_)`
 *
 * **不排除**：目录名含 backup（`backup/` 里可能有真代码）、文件名含 backup 但不在开头
 * （例如 `db-backup-logic.js` 是业务代码）。
 *
 * ⚠️ **这条规则的边界必须写死**：它只在**自动模式**（只审改动面）生效；
 *    `dsh-gate all`（全仓六门）**不套用**此排除 ⇒ 临时文件改名成真代码也逃不过手动全量。
 *
 * @param {string} name 文件名（不含目录）
 * @returns {boolean}
 */
export function isBackupOrTempName(name) {
  const base = String(name ?? "").toLowerCase()
  if (base === "") return false
  if (/^(?:backup|bak|tmp|temp|old)[-_.]/.test(base)) return true
  if (/\.(?:bak|orig|old|tmp|temp|swp)$/.test(base)) return true
  if (base.endsWith("~")) return true
  if (/[-_.]dump(?:\.|$)/.test(base)) return true
  // `_` 开头的散落脚本（本机惯例：临时探针/审计脚本）；`__` 开头的 dunder 保留
  if (/^_(?!_)/.test(base)) return true
  return false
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
 * 记一次**尝试**（含"跳过"）。
 *
 * 为什么必须记：跳过分支原先直接 `return`，一个字节都不落 ⇒ 外部完全看不出
 * "它活着但一直在跳过"和"它根本没跑"有什么区别（2026-11-20 实测：重启后主仓 0 次真跑，
 * 状态目录却在 79 分钟里毫无动静，无法判断活性）。
 *
 * 口径：
 *   · `lastRunAt` 只在**真跑**时更新（冷却只认它，跳过不重置冷却）
 *   · `lastAttemptAt` 每次尝试都更新（含跳过）
 *   · `lastOutcome` ∈ GREEN / RED / MANUAL / ERROR / SKIP
 *   · `skipReason` 只在 SKIP 时有值
 *   · `recent` 保留最近 5 次尝试（供 `--status` 观测"是不是一直跳"）
 *
 * @param {string} file
 * @param {object} patch
 * @param {number} now
 * @param {boolean} persist
 */
async function recordAttempt(file, patch, now, persist) {
  if (persist !== true) return
  const prev = await readState(file)
  const recent = Array.isArray(prev.recent) ? prev.recent.slice(-4) : []
  recent.push({
    at: now,
    outcome: patch.lastOutcome ?? "SKIP",
    reason: patch.skipReason ?? null,
  })
  await writeState(file, {
    ...prev,
    ...patch,
    lastAttemptAt: now,
    recent,
  })
}

/**
 * 读某个根目录的自动审查状态（供 `--status` / 排障用）。
 *
 * @param {string} root
 * @returns {Promise<object>}
 */
export async function readAutoStatus(root) {
  const state = await readState(stateFilePath(root))
  return { root, stateFile: stateFilePath(root), ...state }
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
      const reason = `冷却中（距上次 ${Math.round((now - last) / 1000)}s < ${cooldownSeconds}s）`
      await recordAttempt(file, { lastOutcome: 'SKIP', skipReason: reason }, now, persist)
      return {
        ran: false,
        skippedReason: reason,
        report: null,
        changed: null,
        silent: true,
      }
    }
  }

  // ── 2. 取改动清单（取不到 ⇒ 不跑，不许当成"没改动"）──────────────────
  // 先拿全量清单（硬上限 20000，防极端仓库把进程拖死）；过滤之后再判"可审上限"
  const changed = await collectChangedFiles({ root, scope, maxFiles: options.maxScanChangedFiles ?? 20_000 })
  if (!changed.ok) {
        await recordAttempt(file, { lastOutcome: "SKIP", skipReason: changed.reason ?? "取不到改动清单" }, now, persist)
    return { ran: false, skippedReason: changed.reason ?? '取不到改动清单', report: null, changed, silent: false }
  }
  if (changed.truncated) {
    const reason = `改动清单超过硬上限（${options.maxScanChangedFiles ?? 20_000}）—— 仓库状态异常，自动审查跳过，请手动跑 npm run gate:all`
    await recordAttempt(file, { lastOutcome: 'SKIP', skipReason: reason }, now, persist)
    return {
      ran: false,
      skippedReason: reason,
      report: null,
      changed,
      silent: false,
    }
  }

  // ★ 先按"可审口径"过滤，再判上限 —— 顺序错了会让自动审查在大工作区里永远跳过。
  //
  // ★ 2026-11-26 再加一层：**只审 git 已跟踪/已暂存的文件**（`excludeUntracked !== false`）。
  //   理由：同类噪音已经发生 3 次（`backup-*.js` → `zstd-dump.js` → `_tmp_cdp_smoke.mjs`），
  //   每次都是"给新文件名补一条排除" —— **按文件名枚举追不完**。
  //   纯未跟踪（`??`）的文件本来就不会入库；要入库时自然会 `git add` 变成 tracked/staged。
  //   ⇒ 从根上断掉，而不是继续枚举。
  //   **副作用（已披露）**：新写但还没 `git add` 的文件不会被自动审；`dsh-gate all` 全仓模式不受影响。
  const maxChanged = options.maxChangedFiles ?? DEFAULT_MAX_CHANGED_FILES
  const untrackedSet = new Set(changed.untracked ?? [])
  const skipUntracked = options.excludeUntracked !== false
  // 注意：未跟踪文件在 `collectChangedFiles` 里被分到 `changed.untracked`，**不在 `changed.files`**。
  // 所以关掉开关时必须把它们**加回来**，否则开关等于没效果。
  const considered = skipUntracked
    ? changed.files.filter((f) => !untrackedSet.has(f))
    : [...changed.files, ...(changed.untracked ?? [])]
  const auditable = considered.filter((f) => isAuditablePath(f, options))
  const filtered = {
    ...changed,
    totalFiles: changed.files.length,
    untrackedSkipped: skipUntracked ? (changed.untracked ?? []).length : 0,
    files: auditable,
  }

  if (auditable.length > maxChanged) {
    const reason = `可审的改动文件 ${auditable.length} 个 > 上限 ${maxChanged} —— 自动审查跳过，请手动跑 npm run gate:all`
    await recordAttempt(file, { lastOutcome: 'SKIP', skipReason: reason }, now, persist)
    return {
      ran: false,
      skippedReason: reason,
      report: null,
      changed: filtered,
      silent: false,
    }
  }

  if (auditable.length === 0) {
    const untrackedNote = filtered.untrackedSkipped > 0 ? `；另有 ${filtered.untrackedSkipped} 个未跟踪文件不审（未入库）` : ''
    return {
      ran: false,
      skippedReason: changed.deleted.length > 0
        ? `本次只有删除（${changed.deleted.length} 个），没有可审的新内容${untrackedNote}`
        : `本次没有可审的已跟踪改动${untrackedNote}`,
      report: null,
      changed: filtered,
      silent: true,
    }
  }

  // ── 3. 只审改动面 ─────────────────────────────────────────────────────
  const report = await runAllGates({
    root,
    only: (options.only ?? selectAutoGates(changed.files)).join(','),
    onlyPaths: filtered.files,
  })

  // 标题如实反映"自动 + 只审改动面"（别照抄 gate:all 的"六门全跑"）
  report.title = `自动审查 · 只审改动面（改动 ${filtered.totalFiles} 个 / 可审 ${filtered.files.length} 个，范围 ${scope}）`
  report.command = `node cli/gate-auto.mjs ${root} --scope ${scope}`

  // 删除的文件单独披露（删测试 / 删鉴权是很危险的信号，不能当没发生）
  if (changed.deleted.length > 0) {
    report.gaps.push(`本次删除了 ${changed.deleted.length} 个文件：${changed.deleted.slice(0, 10).join('、')}${changed.deleted.length > 10 ? '…' : ''} —— 删除本身不在本门判据内，请人看一眼`)
  }
  // 截断已在上面提前 return（自动模式不扫超大改动集）

  // ── 4. 记录状态 ───────────────────────────────────────────────────────
  await recordAttempt(file, { lastRunAt: now, scope, lastOutcome: report.status, status: report.status, exitCode: report.exitCode, skipReason: null }, now, persist)

  // ── 5. GREEN 静默 ─────────────────────────────────────────────────────
  const silent = report.exitCode === EXIT.GREEN
  return { ran: true, skippedReason: null, report, changed: filtered, silent }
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
