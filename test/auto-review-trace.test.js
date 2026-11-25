// esg:gate-identity:dangerous-patterns
// esg:self-file reason=本门的测试夹具文件：里面的坏样本是故意写的（验证"跳过也留痕"），不是被审代码的真缺陷

/**
 * 「跳过也留痕」的回归测试（2026-11-20）。
 *
 * 修的是什么：跳过分支原先直接 `return`、一个字节都不落 ⇒
 * **"它活着但一直跳过"和"它根本没跑"在外部长得一模一样**
 * （实测：重启后主仓 0 次真跑，状态目录 79 分钟毫无动静，无法判断活性）。
 *
 * 钉住的判据：
 *   · 跳过必须写 lastAttemptAt + lastOutcome=SKIP + skipReason
 *   · 跳过**不许**重置 lastRunAt（冷却只认真跑）
 *   · recent 保留最近若干次尝试，供 --status 观测"是不是一直跳"
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { readAutoStatus, runAutoReview } from '../lib/auto-review.js'

function sh(cmd, args, cwd) {
  return new Promise((resolve) => {
    const c = spawn(cmd, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    c.stdout.on('data', () => {})
    c.stderr.on('data', () => {})
    c.on('close', (code) => resolve(code))
    c.on('error', () => resolve(-1))
  })
}

async function repoWithManyChanges(count) {
  const base = await mkdtemp(path.join(tmpdir(), 'esg-skip-'))
  if ((await sh('git', ['init', '-q'], base)) !== 0) return null
  await sh('git', ['config', 'user.email', 't@example.com'], base)
  await sh('git', ['config', 'user.name', 't'], base)
  await writeFile(path.join(base, 'base.js'), 'export const a = 1\n', 'utf8')
  await sh('git', ['add', '-A'], base)
  await sh('git', ['commit', '-q', '-m', 'base'], base)
  await mkdir(path.join(base, 'src'), { recursive: true })
  for (let i = 0; i < count; i += 1) {
    await writeFile(path.join(base, 'src', `f${i}.js`), 'export const x = 1\n', 'utf8')
    await sh('git', ['add', '-A'], base) // 判据要求：已跟踪/已暂存才审
  }
  return base
}

test('留痕 · 真跑时记 lastRunAt + lastOutcome', async (t) => {
  const repo = await repoWithManyChanges(1)
  if (repo === null) { t.skip('git 不可用'); return }
  try {
    const now = 1_700_000_000_000
    await runAutoReview({ root: repo, now, persistState: true, ignoreCooldown: true })
    const st = await readAutoStatus(repo)
    assert.equal(st.lastRunAt, now)
    assert.equal(st.lastAttemptAt, now)
    assert.equal(['GREEN', 'RED', 'MANUAL', 'ERROR'].includes(st.lastOutcome), true, `实际 ${st.lastOutcome}`)
  } finally {
    await rm(repo, { recursive: true, force: true })
  }
})

test('留痕 · 跳过必须记录（超上限 ⇒ SKIP + 原因），且**不重置 lastRunAt**', async (t) => {
  const repo = await repoWithManyChanges(8)
  if (repo === null) { t.skip('git 不可用'); return }
  try {
    const runAt = 1_700_000_000_000
    await runAutoReview({ root: repo, now: runAt, persistState: true, ignoreCooldown: true, maxChangedFiles: 100 })
    const afterRun = await readAutoStatus(repo)
    assert.equal(afterRun.lastOutcome === 'SKIP', false, '上限 100、可审 8 ⇒ 应该真跑')

    // 把上限压到 3 ⇒ 必然跳过
    const skipAt = runAt + 5000
    const r = await runAutoReview({ root: repo, now: skipAt, persistState: true, ignoreCooldown: true, maxChangedFiles: 3 })
    assert.equal(r.ran, false)

    const afterSkip = await readAutoStatus(repo)
    assert.equal(afterSkip.lastAttemptAt, skipAt, '跳过必须更新"最近一次尝试"')
    assert.equal(afterSkip.lastOutcome, 'SKIP')
    assert.match(String(afterSkip.skipReason), /可审的改动文件/)
    assert.equal(afterSkip.lastRunAt, afterRun.lastRunAt, '跳过**不许**重置 lastRunAt（冷却只认真跑）')
  } finally {
    await rm(repo, { recursive: true, force: true })
  }
})

test('留痕 · recent 保留连续尝试（供 --status 看"是不是一直跳"）', async (t) => {
  const repo = await repoWithManyChanges(8)
  if (repo === null) { t.skip('git 不可用'); return }
  try {
    const base = 1_700_000_000_000
    for (let i = 0; i < 3; i += 1) {
      await runAutoReview({
        root: repo,
        now: base + i * 1000,
        persistState: true,
        ignoreCooldown: true,
        maxChangedFiles: 3,
      })
    }
    const st = await readAutoStatus(repo)
    assert.equal(Array.isArray(st.recent), true)
    assert.equal(st.recent.length >= 3, true, `recent 应至少 3 条，实际 ${st.recent?.length}`)
    assert.equal(st.recent.every((r) => r.outcome === 'SKIP'), true)
  } finally {
    await rm(repo, { recursive: true, force: true })
  }
})

test('留痕 · 冷却跳过也要记（否则看不出"一直被冷却挡住"）', async (t) => {
  const repo = await repoWithManyChanges(1)
  if (repo === null) { t.skip('git 不可用'); return }
  try {
    const now = 1_700_000_000_000
    await runAutoReview({ root: repo, now, persistState: true, ignoreCooldown: true })
    const second = await runAutoReview({ root: repo, now: now + 1000, persistState: true, cooldownSeconds: 600 })
    assert.equal(second.ran, false)
    assert.match(String(second.skippedReason), /冷却中/)
    const st = await readAutoStatus(repo)
    assert.equal(st.lastOutcome, 'SKIP')
    assert.match(String(st.skipReason), /冷却中/)
  } finally {
    await rm(repo, { recursive: true, force: true })
  }
})

