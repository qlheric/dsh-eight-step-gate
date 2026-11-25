/**
 * 过滤顺序 + 上限行为 + 返回字段 的回归测试（2026-11-20 修的真实缺陷）。
 *
 * 修的是什么：
 *   · 原实现**先判改动总数上限、后过滤** ⇒ 大工作区（工具缓存/调研克隆占几千条）永远超上限
 *     ⇒ 自动审查在主战场上**永远跳过**。
 *   · 更糟的一版：collect 用 maxChangedFiles 先截断 ⇒ "先过滤后判上限"退化成"先截断后过滤"
 *     ⇒ **静默只审了前 200 个**（少审还报绿）。
 *   · 成功路径返回未过滤的 changed ⇒ 报告里"可审"显示成总数（数字骗人）。
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { isAuditablePath, isBackupOrTempName, runAutoReview, DEFAULT_MAX_CHANGED_FILES } from '../lib/auto-review.js'

function sh(cmd, args, cwd) {
  return new Promise((resolve) => {
    const c = spawn(cmd, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    c.stdout.on('data', () => {})
    c.stderr.on('data', () => {})
    c.on('close', (code) => resolve(code))
    c.on('error', () => resolve(-1))
  })
}

async function repoWith(files) {
  const base = await mkdtemp(path.join(tmpdir(), 'esg-cap-'))
  if ((await sh('git', ['init', '-q'], base)) !== 0) return null
  await sh('git', ['config', 'user.email', 't@example.com'], base)
  await sh('git', ['config', 'user.name', 't'], base)
  await writeFile(path.join(base, 'base.js'), 'export const a = 1\n', 'utf8')
  await sh('git', ['add', '-A'], base)
  await sh('git', ['commit', '-q', '-m', 'base'], base)
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(base, rel)
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, content, 'utf8')
  }
  // 判据要求"已跟踪/已暂存才审"⇒ 这些造出来的改动必须 add（模拟真实"要入库的改动"）
  await sh('git', ['add', '-A'], base)
  return base
}

test('过滤 · 顶层点/下划线目录排除；普通源码保留', () => {
  assert.equal(isAuditablePath('.orca-update/x.json'), false)
  assert.equal(isAuditablePath('_research/x.js'), false)
  assert.equal(isAuditablePath('_tmp/a.py'), false)
  assert.equal(isAuditablePath('tools/x.mjs'), true)
  assert.equal(isAuditablePath('src/a.ts'), true)
  // 非文本扩展名
  assert.equal(isAuditablePath('src/a.png'), false)
  // 可以关掉"顶层点/下划线"规则
  assert.equal(isAuditablePath('_research/x.js', { excludeTopDirs: false }), true)
  // 可以用 excludePathParts 追加
  assert.equal(isAuditablePath('tools/x.mjs', { excludePathParts: ['tools'] }), false)
})

test('上限 · 先过滤再判上限：脏目录不把可审文件挤出上限', async (t) => {
  // 造 30 个不该审的（.cache）+ 3 个该审的；上限设 10
  // 若"先判总数" ⇒ 33 > 10 ⇒ 错跳过；正确实现应放行（可审只有 3 个）
  const files = {}
  for (let i = 0; i < 30; i += 1) files[`.cache/junk${i}.json`] = '{"a":1}'
  for (let i = 0; i < 3; i += 1) files[`src/real${i}.js`] = 'export const x = 1\n'
  const repo = await repoWith(files)
  if (repo === null) { t.skip('git 不可用'); return }
  try {
    const r = await runAutoReview({ root: repo, maxChangedFiles: 10, persistState: false, ignoreCooldown: true })
    assert.equal(r.ran, true, `可审只有 3 个（上限 10）⇒ 必须跑，实际跳过：${r.skippedReason}`)
    assert.equal(r.changed.files.length, 3, '返回的必须是**过滤后**清单')
    assert.equal(r.changed.totalFiles, 33, '同时保留改动总数，便于披露')
  } finally {
    await rm(repo, { recursive: true, force: true })
  }
})

test('上限 · 可审数真超限 ⇒ 明确跳过（不许静默只审一部分）', async (t) => {
  const files = {}
  for (let i = 0; i < 12; i += 1) files[`src/f${i}.js`] = 'export const x = 1\n'
  const repo = await repoWith(files)
  if (repo === null) { t.skip('git 不可用'); return }
  try {
    const r = await runAutoReview({ root: repo, maxChangedFiles: 5, persistState: false, ignoreCooldown: true })
    assert.equal(r.ran, false)
    assert.match(r.skippedReason, /可审的改动文件 12 个 > 上限 5/)
    assert.equal(r.changed.files.length, 12, '跳过时也要报出真实可审数')
  } finally {
    await rm(repo, { recursive: true, force: true })
  }
})

test('上限 · 默认上限是 200', () => {
  assert.equal(DEFAULT_MAX_CHANGED_FILES, 200)
})

// ── 备份/临时脚本排除（2026-11-22：workagent1 连红 5 次的根因）────────────────

test('过滤 · 备份/临时脚本按**文件名**排除，但目录名不算', () => {
  // 实测里真把自动审查搞红的那两个
  assert.equal(isAuditablePath('backup-dsh-session-persistence-jsonl-index.js'), false)
  assert.equal(isAuditablePath('zstd-dump.js'), false)
  // 明确形态
  for (const n of ['a.bak', 'a.orig', 'a.tmp', 'a~', 'tmp-x.js', 'x_dump.py']) {
    assert.equal(isAuditablePath(n), false, n + ' 应被排除')
  }
  // ★ 保守边界：业务代码不许被连坐
  assert.equal(isAuditablePath('db-backup-logic.js'), true, '含 backup 但不在开头 ⇒ 业务代码')
  assert.equal(isAuditablePath('mybackup.js'), true)
  assert.equal(isAuditablePath('dump.js'), true, '单纯叫 dump.js 不算转储工具')
  // ★ 只按文件名、不按目录名
  assert.equal(isAuditablePath('backup/x.js'), true, 'backup/ 目录里的文件仍要审')
  assert.equal(isAuditablePath('backups/lib/a.js'), true)
  // 可关开关（用 .js 命名验证：a.bak 的扩展名本来就不在白名单，关掉开关也不会变可审）
  assert.equal(isAuditablePath('backup-x.js', { excludeTempFiles: false }), true)
})

test('过滤 · isBackupOrTempName 判据稳定（防以后改宽）', () => {
  assert.equal(isBackupOrTempName('backup-x.js'), true)
  assert.equal(isBackupOrTempName('BACKUP-x.js'), true, '大小写不敏感')
  assert.equal(isBackupOrTempName('zstd-dump.js'), true)
  assert.equal(isBackupOrTempName('x.v1.backup.js'), false, '结尾不是备份后缀 ⇒ 不排除')
  assert.equal(isBackupOrTempName(''), false)
})

test('过滤 · 根目录 `_` 开头的散落临时脚本排除，但 dunder 保护', () => {
  // 2026-11-25 实测：workagent1 根目录 11 个未跟踪文件里全是这类
  assert.equal(isAuditablePath('_tmp_cdp_smoke.mjs'), false)
  assert.equal(isAuditablePath('_audit2_20261119_20h.py'), false)
  assert.equal(isAuditablePath('_nav_chk.py'), false)
  // ★ dunder 必须保留（Python 包必需文件，排除它会漏真逻辑）
  assert.equal(isAuditablePath('__init__.py'), true)
  assert.equal(isAuditablePath('__main__.py'), true)
  // 目录里的 `_` 开头文件同样适用；但正常业务文件不受影响
  assert.equal(isAuditablePath('src/_helper.js'), false, '`_` 开头文件按惯例是内部/临时')
  assert.equal(isAuditablePath('src/helper.js'), true)
})
