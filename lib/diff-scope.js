/**
 * diff-scope —— 只取**这次改动**涉及的文件（git 口径）。
 *
 * 为什么要它：全仓扫在大仓上又慢又吵。审查应该先看"这次改了什么"。
 * 出处对照：opencode-review 的 `review_changes` 工具给了 `staged / last-commit / branch` 三档
 * （`src/tools/review-changes.ts`），我们照这个口径做，但**额外把"删除的文件"单独记出来** ——
 * 删掉一个测试文件是很危险的信号，不能因为"文件不存在"就当没发生。
 *
 * 纪律：
 *   · **只读**：只跑 `git status/diff/show/rev-parse`，不写仓库（不经 `-C` 之外的东西）
 *   · **不经 shell**：`spawn('git', [...])` 直接传参数数组，不拼字符串（无命令注入面）
 *   · **截断必须显式**：超过 `maxFiles` 就置 `truncated` 并让调用方披露，不许静默少审
 */

import { spawn } from 'node:child_process'

/** 支持的审查范围。 */
export const DIFF_SCOPES = Object.freeze(['uncommitted', 'staged', 'last-commit', 'branch'])

/**
 * 跑一条 git 命令，返回 Buffer。失败抛错（调用方决定怎么降级）。
 *
 * @param {string} root
 * @param {string[]} args
 * @returns {Promise<Buffer>}
 */
function git(root, args) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      cwd: root,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
    })
    const out = []
    const err = []
    child.stdout.on('data', (d) => out.push(d))
    child.stderr.on('data', (d) => err.push(d))
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* ignore */ }
      reject(new Error(`git ${args.join(' ')} 超时（15s）`))
    }, 15_000)
    child.on('error', (e) => { clearTimeout(timer); reject(e) })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code === 0) return resolve(Buffer.concat(out))
      reject(new Error(`git ${args.join(' ')} 退出码 ${code}：${Buffer.concat(err).toString('utf8').trim().slice(0, 200)}`))
    })
  })
}

/**
 * 解析 `--name-status -z` 输出。
 *
 * 形态：`STATUS\0PATH\0`（重命名/复制是 `R100\0OLD\0NEW\0`）
 *
 * @param {Buffer} buffer
 * @returns {{files: string[], deleted: string[]}}
 */
export function parseNameStatusZ(buffer) {
  const parts = buffer.toString('utf8').split('\0')
  const files = []
  const deleted = []
  let i = 0
  while (i < parts.length) {
    const status = (parts[i] ?? '').trim()
    if (status === '') { i += 1; continue }
    i += 1
    if (/^[RC]\d*$/.test(status)) {
      // 重命名/复制：旧路径 + 新路径；只把新路径当"要审的文件"
      const oldPath = parts[i] ?? ''
      const newPath = parts[i + 1] ?? ''
      i += 2
      if (newPath !== '') files.push(newPath)
      if (oldPath !== '' && oldPath !== newPath) deleted.push(oldPath)
      continue
    }
    const target = parts[i] ?? ''
    i += 1
    if (target === '') continue
    if (status.startsWith('D')) deleted.push(target)
    else files.push(target)
  }
  return { files: [...new Set(files)], deleted: [...new Set(deleted)] }
}

/**
 * 解析 `git status --porcelain=v1 -z` 输出（未提交改动：暂存 + 工作区 + 未跟踪）。
 *
 * @param {Buffer} buffer
 * @returns {{files: string[], deleted: string[]}}
 */
export function parsePorcelainZ(buffer) {
  const parts = buffer.toString('utf8').split('\0')
  const files = []
  const deleted = []
  const untracked = []
  for (const entry of parts) {
    if (entry.length < 4) continue
    const xy = entry.slice(0, 2)
    const target = entry.slice(3)
    if (target === '') continue
    // ★ 2026-11-26：**纯未跟踪**（`??`）单独归类。
    //   理由：自动审查连着 3 次被"仓库根目录散落的临时脚本"打红
    //   （`backup-*.js` → `_tmp_cdp_smoke.mjs` → …），按文件名加排除**追不完**。
    //   这些文件本来就不会入库；要入库时自然会 `git add` 变成 tracked/staged。
    if (xy === '??') { untracked.push(target); continue }
    if (xy.includes('D')) deleted.push(target)
    else files.push(target)
  }
  return { files: [...new Set(files)], deleted: [...new Set(deleted)], untracked: [...new Set(untracked)] }
}

/** 取默认分支名（branch 范围用）；取不到就退化到 `main`。 */
async function defaultBranch(root) {
  try {
    const buffer = await git(root, ['rev-parse', '--abbrev-ref', 'origin/HEAD'])
    const name = buffer.toString('utf8').trim().replace(/^origin\//, '')
    if (name !== '') return name
  } catch { /* fall through */ }
  return 'main'
}

/**
 * 收集**这次改动**涉及的文件。
 *
 * @param {{root: string, scope?: string, maxFiles?: number}} options
 * @returns {Promise<{
 *   ok: boolean,
 *   scope: string,
 *   files: string[],
 *   deleted: string[],
 *   truncated: boolean,
 *   reason?: string,
 * }>}
 */
export async function collectChangedFiles(options = {}) {
  const root = options.root
  const scope = options.scope ?? 'uncommitted'
  const maxFiles = options.maxFiles ?? 500

  if (!DIFF_SCOPES.includes(scope)) {
    return { ok: false, scope, files: [], deleted: [], untracked: [], truncated: false, reason: `未知范围 "${scope}"（可选：${DIFF_SCOPES.join(' / ')}）` }
  }

  let parsed
  try {
    if (scope === 'uncommitted') {
      parsed = parsePorcelainZ(await git(root, ['status', '--porcelain=v1', '-z', '-uall']))
    } else if (scope === 'staged') {
      parsed = parseNameStatusZ(await git(root, ['diff', '--cached', '--name-status', '-z']))
    } else if (scope === 'last-commit') {
      parsed = parseNameStatusZ(await git(root, ['show', '--name-status', '-z', '--format=']))
    } else {
      const base = await defaultBranch(root)
      parsed = parseNameStatusZ(await git(root, ['diff', `${base}...HEAD`, '--name-status', '-z']))
    }
  } catch (error) {
    // 不是 git 仓 / git 不可用 ⇒ 明确说"取不到"，**不许当成"没有改动"**
    return {
      ok: false,
      scope,
      files: [],
      deleted: [],
      untracked: [],
      truncated: false,
      reason: `取不到改动清单：${String(error?.message ?? error).slice(0, 200)}`,
    }
  }

  const truncated = parsed.files.length > maxFiles
  return {
    ok: true,
    scope,
    files: truncated ? parsed.files.slice(0, maxFiles) : parsed.files,
    deleted: parsed.deleted,
    untracked: parsed.untracked ?? [],
    truncated,
  }
}
