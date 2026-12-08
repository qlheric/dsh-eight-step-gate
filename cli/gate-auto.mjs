#!/usr/bin/env node
/**
 * gate-auto.mjs —— **自动审查**：只审这次改动涉及的文件，GREEN 静默，只报 RED/MANUAL。
 *
 * 用法：
 *   node cli/gate-auto.mjs <root>                       # 未提交改动（暂存+工作区+未跟踪）
 *   node cli/gate-auto.mjs <root> --scope staged        # 只看暂存
 *   node cli/gate-auto.mjs <root> --scope last-commit
 *   node cli/gate-auto.mjs <root> --scope branch
 *   node cli/gate-auto.mjs <root> --ignore-cooldown     # 强制跑（不看冷却）
 *   node cli/gate-auto.mjs <root> --json
 *   node cli/gate-auto.mjs --self-test                  # 阴性对照
 *
 * 退出码（与其它门一致）：
 *   0 = GREEN（**静默时不打印报告**，但仍退出 0）
 *   2 = RED
 *   3 = MANUAL / 跳过（没改动、冷却中 —— 这一档**不是通过**）
 *   4 = 取不到改动清单 / 门自身故障
 */
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { EXIT, renderReport } from '../lib/contract.js'
import { readAutoStatus, runAutoReview, summarizeForChat } from '../lib/auto-review.js'
import { DIFF_SCOPES } from '../lib/diff-scope.js'

const argv = process.argv.slice(2)
const flag = (name) => argv.includes(name)
const opt = (name, dflt = null) => {
  const i = argv.indexOf(name)
  return i > -1 && argv[i + 1] !== undefined ? argv[i + 1] : dflt
}

const SELF_TEST = flag('--self-test')
const JSON_OUT = flag('--json')

function runCmd(cmd, args, cwd) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    child.stdout.on('data', (d) => { out += d })
    child.stderr.on('data', () => {})
    child.on('close', (code) => resolve({ code, out }))
    child.on('error', () => resolve({ code: -1, out: '' }))
  })
}

/**
 * 自检（阴性对照）：
 *   ① git 仓里有真密钥改动 ⇒ 必须 RED（自动审查真的看改动面）
 *   ② 同样仓库，把密钥删掉 ⇒ 必须静默（GREEN 不输出）
 *   ③ 非 git 目录 ⇒ 必须 exit 4（取不到改动清单 ≠ 没改动）
 */
async function selfTest() {
  const base = await mkdtemp(path.join(tmpdir(), 'esg-auto-'))
  const repo = path.join(base, 'repo')
  try {
    await mkdir(repo, { recursive: true })
    const init = await runCmd('git', ['init', '-q'], repo)
    if (init.code !== 0) {
      console.log('自检跳过：本机 git 不可用')
      process.exit(EXIT.ERROR)
    }
    await runCmd('git', ['config', 'user.email', 't@example.com'], repo)
    await runCmd('git', ['config', 'user.name', 't'], repo)

    // 基线提交：一个干净文件
    await mkdir(path.join(repo, 'src'), { recursive: true })
    await writeFile(path.join(repo, 'src', 'ok.js'), 'export const add = (a, b) => a + b\n', 'utf8')
    await runCmd('git', ['add', '-A'], repo)
    await runCmd('git', ['commit', '-q', '-m', 'base'], repo)

    // ① 加一个真密钥改动 ⇒ RED
    // esg:self-begin reason=夹具：自检用的故意坏样本（真密钥形态），不是被审代码
    await writeFile(path.join(repo, 'src', 'leak.js'), 'export const zzz = "sk-proj-abcdefghijklmnopqrstuvwxyz0123"\n', 'utf8')
    // esg:self-end
    // ★ 2026-12-08 修回归：0.4.0 起自动审查**只审 git 已跟踪/已暂存**的文件，
    //   夹具若不 `git add` 就是未跟踪 ⇒ 被跳过 ⇒ 本项永远"未跑" ⇒ 自检失败（exit 4）。
    //   这里 add 一下，等价于"用户把新文件暂存了"这个真实场景。
    await runCmd('git', ['add', 'src/leak.js'], repo)
    const red = await runAutoReview({ root: repo, persistState: false })
    const redOk = red.ran === true && red.report?.exitCode === EXIT.RED

    // ② 删掉它 ⇒ 没有改动 ⇒ 静默
    await rm(path.join(repo, 'src', 'leak.js'), { force: true })
    const clean = await runAutoReview({ root: repo, persistState: false })
    const cleanOk = clean.ran === false || clean.report?.exitCode === EXIT.GREEN

    // ③ 非 git 目录 ⇒ 取不到改动清单 ⇒ 不许当成"没改动"
    const nogit = path.join(base, 'nogit')
    await mkdir(nogit, { recursive: true })
    await writeFile(path.join(nogit, 'a.js'), 'export const x = 1\n', 'utf8')
    const broken = await runAutoReview({ root: nogit, persistState: false })
    const brokenOk = broken.ran === false && broken.skippedReason !== null && /取不到/.test(broken.skippedReason)

    console.log('══ 自动审查 · 自检档（阴性对照）══')
    console.log('')
    console.log(`① 改动里含真密钥 ⇒ 期望 RED(2)，实际 ${red.report?.status ?? '未跑'}(${red.report?.exitCode ?? '-'})`)
    console.log(`② 改动清空 ⇒ 期望静默（不报），实际 ran=${clean.ran} 静默=${clean.silent}`)
    console.log(`③ 非 git 目录 ⇒ 期望"取不到改动清单"而不是"没改动"，实际 ${broken.skippedReason ?? '(无)'}`)
    const chat = summarizeForChat(red)
    console.log(`④ RED 的会话摘要：${chat ?? '(空)'}`)
    console.log('')

    const ok = redOk && cleanOk && brokenOk && chat !== null
    console.log(ok ? '自检结论：✓ 自动审查有效（红会报、绿静默、取不到清单不算没改动）' : '自检结论：✗ 自检失败')
    process.exit(ok ? EXIT.RED : EXIT.ERROR)
  } finally {
    await rm(base, { recursive: true, force: true })
  }
}

async function main() {
  if (SELF_TEST) {
    await selfTest()
    return
  }

  const root = opt('--root') ?? opt('--repo-root') ?? opt('-r') ?? argv.find((a) => !a.startsWith('--'))
  if (root === undefined || root === null || root === '') {
    console.error('用法：node cli/gate-auto.mjs <root> [--scope uncommitted|staged|last-commit|branch] [--ignore-cooldown] [--json] [--status]')
    console.error(`      可选范围：${DIFF_SCOPES.join(' / ')}`)
    console.error('      node cli/gate-auto.mjs --self-test')
    process.exit(EXIT.MANUAL)
  }

  // ── --status：看"它最近到底有没有在跑"（含跳过）──────────────────────
  //   为什么需要：跳过分支原先不留痕 ⇒ "活着但一直跳过"和"根本没跑"长得一样。
  if (flag("--status")) {
    const status = await readAutoStatus(root)
    const fmt = (ms) => (ms ? new Date(Number(ms)).toLocaleString("zh-CN", { hour12: false }) : "(从未)")
    console.log(`根目录：${status.root}`)
    console.log(`状态文件：${status.stateFile}`)
    console.log(`最近一次尝试：${fmt(status.lastAttemptAt)}  结果：${status.lastOutcome ?? "(无记录)"}`)
    console.log(`最近一次真跑：${fmt(status.lastRunAt)}  状态：${status.status ?? "-"}`)
    if (status.skipReason) console.log(`跳过原因：${status.skipReason}`)
    const recent = Array.isArray(status.recent) ? status.recent : []
    if (recent.length > 0) {
      console.log("")
      console.log("最近 " + recent.length + " 次尝试：")
      for (const r of recent) {
        console.log(`  ${new Date(Number(r.at)).toLocaleString("zh-CN", { hour12: false })}  ${r.outcome}${r.reason ? "  " + r.reason : ""}`)
      }
    } else if (status.lastRunAt) {
      console.log("")
      console.log("（状态文件是本次升级前的旧格式：有真跑记录、但没有\"每次尝试\"的明细）")
      console.log("  ⇒ 下一次尝试（真跑或跳过）开始就会有明细")
    } else {
      console.log("")
      console.log("（还没有任何记录 —— 说明 turn/end 钩子一次都没触发过，或插件未生效）")
    }
    process.exit(0)
  }

  try {
    const result = await runAutoReview({
      root,
      scope: opt('--scope') ?? 'uncommitted',
      cooldownSeconds: opt('--cooldown') ? Number(opt('--cooldown')) : undefined,
      ignoreCooldown: flag('--ignore-cooldown'),
    })

    if (JSON_OUT) {
      console.log(JSON.stringify({
        ran: result.ran,
        silent: result.silent,
        skippedReason: result.skippedReason,
        changed: result.changed,
        summary: summarizeForChat(result),
        report: result.report === null ? null : { ...result.report, rules: [...result.report.rules.values()] },
      }, null, 2))
      process.exit(result.report?.exitCode ?? EXIT.MANUAL)
    }

    if (result.ran === false) {
      // 没跑 ⇒ 明确说原因（不是"通过"）
      console.log(`自动审查未运行：${result.skippedReason}`)
      process.exit(EXIT.MANUAL)
    }

    if (result.silent) {
      // GREEN ⇒ 静默（不打印报告，避免噪音）；但退出码仍是 0，脚本可用
      process.exit(EXIT.GREEN)
    }

    console.log(renderReport(result.report))
    const chat = summarizeForChat(result)
    if (chat !== null) {
      console.log('')
      console.log('── 一句话（可贴进会话）──')
      console.log(chat)
    }
    process.exit(result.report.exitCode)
  } catch (error) {
    console.error(`自动审查自身故障：${String(error?.message ?? error)}`)
    process.exit(EXIT.ERROR)
  }
}

main()
