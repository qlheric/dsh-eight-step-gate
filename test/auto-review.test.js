// esg:gate-identity:dangerous-patterns
// esg:self-file reason=本门的测试夹具文件：里面的坏样本是故意写的（验证自动审查/改动范围），不是被审代码的真缺陷

/**
 * 自动审查（diff 范围 + 冷却 + 静默）的回归测试。
 *
 * 重点验**判据**，不是"跑通"：
 *   · 只审改动面（未改动文件不进范围）
 *   · 没改动 / 冷却中 / 非 git ⇒ **不算通过**（明确说原因）
 *   · GREEN 静默（summarizeForChat 返回 null），RED 才给一句话
 *   · 按改动内容筛门（改测试才跑断言探针；改普通文件不跑 ⇒ 不制造永久 MANUAL 噪音）
 *   · 冷却状态写在系统临时目录，**不写被审仓库**
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  collectChangedFiles, parseNameStatusZ, parsePorcelainZ, DIFF_SCOPES,
} from '../lib/diff-scope.js'
import {
  isAuditablePath, runAutoReview, selectAutoGates, stateFilePath, summarizeForChat,
} from '../lib/auto-review.js'
import { matchesExcludedPathPart, scanSpecificFiles } from '../lib/scan.js'
import { EXIT } from '../lib/contract.js'

function sh(cmd, args, cwd) {
  return new Promise((resolve) => {
    const c = spawn(cmd, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    c.stdout.on('data', (d) => { out += d })
    c.stderr.on('data', () => {})
    c.on('close', (code) => resolve({ code, out }))
    c.on('error', () => resolve({ code: -1, out: '' }))
  })
}

async function tempRepo() {
  const base = await mkdtemp(path.join(tmpdir(), 'esg-auto-t-'))
  await mkdir(path.join(base, 'src'), { recursive: true })
  const init = await sh('git', ['init', '-q'], base)
  if (init.code !== 0) return null
  await sh('git', ['config', 'user.email', 't@example.com'], base)
  await sh('git', ['config', 'user.name', 't'], base)
  await writeFile(path.join(base, 'src', 'ok.js'), 'export const add = (a, b) => a + b\n', 'utf8')
  await sh('git', ['add', '-A'], base)
  await sh('git', ['commit', '-q', '-m', 'base'], base)
  return base
}

// ── 纯解析函数 ─────────────────────────────────────────────────────────

test('diff-scope · parseNameStatusZ：增删改 + 重命名都要认得', () => {
  const buffer = Buffer.from(['M\0src/a.js\0', 'D\0src/gone.js\0', 'R100\0src/old.js\0src/new.js\0'].join(''), 'utf8')
  const parsed = parseNameStatusZ(buffer)
  assert.deepEqual(parsed.files.sort(), ['src/a.js', 'src/new.js'])
  assert.deepEqual(parsed.deleted.sort(), ['src/gone.js', 'src/old.js'])
})

test('diff-scope · parsePorcelainZ：删除进 deleted，未跟踪进 untracked，其余进 files', () => {
  const buffer = Buffer.from([' M src/a.js\0', 'D  src/gone.js\0', '?? src/b.js\0', 'A  src/staged-new.js\0'].join(''), 'utf8')
  const parsed = parsePorcelainZ(buffer)
  // 未跟踪（??）单独归类 —— 自动审查默认不审它们（2026-11-26 起）
  assert.deepEqual(parsed.untracked, ['src/b.js'])
  // 已跟踪修改 + 已暂存新文件都要审
  assert.deepEqual(parsed.files.sort(), ['src/a.js', 'src/staged-new.js'])
  assert.deepEqual(parsed.deleted, ['src/gone.js'])
})

test('diff-scope · 未知范围 ⇒ ok:false（不许静默当"没改动"）', async () => {
  const r = await collectChangedFiles({ root: tmpdir(), scope: 'nope' })
  assert.equal(r.ok, false)
  assert.match(r.reason, /未知范围/)
  assert.deepEqual(DIFF_SCOPES.includes('uncommitted'), true)
})

test('diff-scope · 非 git 目录 ⇒ ok:false + 说清原因', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'esg-nogit-'))
  try {
    await writeFile(path.join(dir, 'a.js'), 'export const x = 1\n', 'utf8')
    const r = await collectChangedFiles({ root: dir })
    assert.equal(r.ok, false)
    assert.match(r.reason, /取不到改动清单/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// ── 相关性筛门 ─────────────────────────────────────────────────────────

test('auto-review · 按改动内容筛门（改测试才跑断言探针）', () => {
  assert.deepEqual(selectAutoGates(['README.md']), ['dangerous'])
  assert.deepEqual(selectAutoGates(['src/a.js']), ['dangerous', 'edges'])
  assert.deepEqual(selectAutoGates(['test/a.test.js']), ['dangerous', 'assertions'])
  assert.deepEqual(selectAutoGates(['src/a.js', 'test/a.test.js']), ['dangerous', 'assertions', 'edges'])
})

test('auto-review · 冷却状态写在系统临时目录，不写被审仓库', () => {
  const root = 'G:/some/repo'
  const file = stateFilePath(root)
  assert.equal(file.startsWith(tmpdir()), true, `状态文件应在临时目录：${file}`)
  assert.equal(file.includes('dsh-eight-step-gate'), true)
  // 同一仓库两次调用必须同一路径（否则冷却失效）
  assert.equal(stateFilePath(root), file)
  // 不同仓库必须不同路径
  assert.notEqual(stateFilePath('G:/other/repo'), file)
})

// ── 端到端：只审改动面 ─────────────────────────────────────────────────

test('auto-review · 只审改动面 + 真密钥改动 ⇒ RED，摘要非空', async (t) => {
  const repo = await tempRepo()
  if (repo === null) { t.skip('本机 git 不可用'); return }
  try {
    await writeFile(path.join(repo, 'src', 'leak.js'), 'export const zzz = "sk-proj-abcdefghijklmnopqrstuvwxyz0123"\n', 'utf8')
    await sh('git', ['add', '-A'], repo) // 判据要求：已跟踪/已暂存才审
    const result = await runAutoReview({ root: repo, persistState: false })
    assert.equal(result.ran, true)
    assert.equal(result.report.exitCode, EXIT.RED)
    // 未改动的大文件不该进范围：本次只应有 1 个改动文件
    assert.equal(result.changed.files.length, 1)
    assert.equal(result.silent, false)
    assert.notEqual(summarizeForChat(result), null)
  } finally {
    await rm(repo, { recursive: true, force: true })
  }
})

test('auto-review · 没有改动 ⇒ 不跑（明确说原因，不是通过）', async (t) => {
  const repo = await tempRepo()
  if (repo === null) { t.skip('本机 git 不可用'); return }
  try {
    const result = await runAutoReview({ root: repo, persistState: false })
    assert.equal(result.ran, false)
    assert.match(result.skippedReason, /没有可审|没有改动|只有删除/)
    assert.equal(result.silent, true, '跳过必须静默（不许刷屏）')
    assert.equal(summarizeForChat(result), null)
  } finally {
    await rm(repo, { recursive: true, force: true })
  }
})

test('auto-review · 干净改动 ⇒ GREEN 且静默', async (t) => {
  const repo = await tempRepo()
  if (repo === null) { t.skip('本机 git 不可用'); return }
  try {
    await writeFile(path.join(repo, 'src', 'more.js'), 'export const twice = (n) => n * 2\n', 'utf8')
    await sh('git', ['add', '-A'], repo) // 判据要求：已跟踪/已暂存才审
    const result = await runAutoReview({ root: repo, persistState: false })
    assert.equal(result.ran, true)
    assert.equal(result.report.exitCode, EXIT.GREEN)
    assert.equal(result.silent, true)
    assert.equal(summarizeForChat(result), null, 'GREEN 必须一句话都不给')
  } finally {
    await rm(repo, { recursive: true, force: true })
  }
})

test('auto-review · 冷却：第二次调用必须跳过', async (t) => {
  const repo = await tempRepo()
  if (repo === null) { t.skip('本机 git 不可用'); return }
  try {
    await writeFile(path.join(repo, 'src', 'more.js'), 'export const x = 1\n', 'utf8')
    await sh('git', ['add', '-A'], repo) // 判据要求：已跟踪/已暂存才审
    const first = await runAutoReview({ root: repo, cooldownSeconds: 600, now: 1_000_000, persistState: true })
    assert.equal(first.ran, true)
    const second = await runAutoReview({ root: repo, cooldownSeconds: 600, now: 1_000_001, persistState: true })
    assert.equal(second.ran, false)
    assert.match(second.skippedReason, /冷却中/)
    // 强制跑（--ignore-cooldown）必须能越过冷却
    const forced = await runAutoReview({ root: repo, cooldownSeconds: 600, now: 1_000_002, ignoreCooldown: true, persistState: false })
    assert.equal(forced.ran, true)
  } finally {
    await rm(repo, { recursive: true, force: true })
  }
})

test('auto-review · 删除文件必须单独披露（不许当没发生）', async (t) => {
  const repo = await tempRepo()
  if (repo === null) { t.skip('本机 git 不可用'); return }
  try {
    await rm(path.join(repo, 'src', 'ok.js'), { force: true })
    await writeFile(path.join(repo, 'src', 'new.js'), 'export const x = 1\n', 'utf8')
    await sh('git', ['add', '-A'], repo) // 判据要求：已跟踪/已暂存才审
    const result = await runAutoReview({ root: repo, persistState: false })
    assert.equal(result.ran, true)
    assert.equal(result.changed.deleted.includes('src/ok.js'), true)
    assert.equal(result.report.gaps.some((g) => /删除了 1 个文件/.test(g)), true)
  } finally {
    await rm(repo, { recursive: true, force: true })
  }
})

// ── 2026-11-26 判据：只审 git 已跟踪/已暂存 ────────────────────────────────

test('过滤 · 未跟踪文件不审、已暂存新文件要审（这条钉死"按文件名枚举追不完"的死路）', async (t) => {
  const repo = await tempRepo()
  if (repo === null) { t.skip('git 不可用'); return }
  try {
    // 未跟踪（不 add）：临时探针脚本形态，带真密钥也不该被审
    await writeFile(path.join(repo, 'src', '_tmp_probe.js'), 'export const zzz = "sk-proj-abcdefghijklmnopqrstuvwxyz0123"\n', 'utf8')
    // 已暂存（add）：真实要入库的改动
    await writeFile(path.join(repo, 'src', 'real.js'), 'export const twice = (n) => n * 2\n', 'utf8')
    await sh('git', ['add', 'src/real.js'], repo)

    const r = await runAutoReview({ root: repo, persistState: false, ignoreCooldown: true })
    assert.equal(r.ran, true, `已暂存文件应被审，实际：${r.skippedReason}`)
    assert.equal(r.changed.files.includes('src/real.js'), true, '已暂存的新文件必须审')
    assert.equal(r.changed.files.includes('src/_tmp_probe.js'), false, '未跟踪文件不审')
    assert.equal(r.changed.untrackedSkipped, 1, '要披露"跳过了几个未跟踪文件"')
  } finally {
    await rm(repo, { recursive: true, force: true })
  }
})

test('过滤 · excludeUntracked:false 可回到旧行为（未跟踪也审）', async (t) => {
  const repo = await tempRepo()
  if (repo === null) { t.skip('git 不可用'); return }
  try {
    await writeFile(path.join(repo, 'src', 'loose.js'), 'export const x = 1\n', 'utf8')
    const r = await runAutoReview({ root: repo, persistState: false, ignoreCooldown: true, excludeUntracked: false })
    assert.equal(r.ran, true)
    assert.equal(r.changed.files.includes('src/loose.js'), true)
  } finally {
    await rm(repo, { recursive: true, force: true })
  }
})

test('过滤 · 按路径段精确匹配，防止 build/dist/coverage 子串误伤真实源码', async (t) => {
  // 合法源码名含 build/dist/coverage 子串：必须可审
  assert.equal(isAuditablePath('src/builder.js'), true)
  assert.equal(isAuditablePath('src/redistribute.js'), true)
  assert.equal(isAuditablePath('src/coverage.js'), true)
  assert.equal(isAuditablePath('src/rebuild.ts'), true)

  // 真正的产物/依赖目录段：必须跳过
  assert.equal(isAuditablePath('build/app.js'), false)
  assert.equal(isAuditablePath('packages/web/dist/index.js'), false)
  assert.equal(isAuditablePath('coverage/lcov.js'), false)
  assert.equal(isAuditablePath('node_modules/pkg/index.js'), false)
  assert.equal(isAuditablePath('src/__snapshots__/a.js'), false)

  // 多段自定义排除：按段边界匹配，不误伤相似前缀
  assert.equal(matchesExcludedPathPart('gen/out/a.js', ['gen/out']), true)
  assert.equal(matchesExcludedPathPart('src/gen/out/a.js', ['gen/out']), true)
  assert.equal(matchesExcludedPathPart('src/gen/output.js', ['gen/out']), false)

  const repo = await tempRepo()
  if (repo === null) { t.skip('git 不可用'); return }
  try {
    await writeFile(path.join(repo, 'src', 'builder.js'), 'export const run = (s) => eval(s)\n', 'utf8')
    await sh('git', ['add', 'src/builder.js'], repo)

    const scanned = await scanSpecificFiles(repo, ['src/builder.js'])
    assert.equal(scanned.files.length, 1, 'scanSpecificFiles 不得因 build 子串跳过 src/builder.js')

    const r = await runAutoReview({ root: repo, persistState: false, ignoreCooldown: true })
    assert.equal(r.ran, true)
    assert.equal(r.report.exitCode, EXIT.RED, 'src/builder.js 内的 eval 必须判 RED(2)')
  } finally {
    await rm(repo, { recursive: true, force: true })
  }
})
