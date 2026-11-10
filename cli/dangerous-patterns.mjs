#!/usr/bin/env node
/**
 * dangerous-patterns.mjs —— 第③步危险模式门的 CLI 入口。
 *
 * 用法：
 *   node cli/dangerous-patterns.mjs <root>       # 扫整个工作区
 *   node cli/dangerous-patterns.mjs <root> --strict
 *   node cli/dangerous-patterns.mjs <root> --json
 *   node cli/dangerous-patterns.mjs --self-test   # 阴性对照：注入坏样本，必须 exit 2
 *                                            #   （含对抗 canary：伪造门包 + 伪造声明 + 真密钥 ⇒ 也必须判红）
 *   node cli/dangerous-patterns.mjs --rule-check  # 门自身判据：规则表非空 + 每条规则可被触发
 *
 * 退出码（**一个码一个意思**）：
 *   0 = GREEN   通过
 *   2 = RED     有发现
 *   3 = MANUAL  转人工（门判不了；不是"通过"）
 *   4 = ERROR   门自身故障（按红处理）
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { EXIT, renderReport } from '../lib/contract.js'
import { runDangerousPatterns, verifyRuleCoverage } from '../lib/dangerous-patterns.js'

const argv = process.argv.slice(2)
const flag = (name) => argv.includes(name)
const opt = (name, dflt = null) => {
  const i = argv.indexOf(name)
  return i > -1 && argv[i + 1] !== undefined ? argv[i + 1] : dflt
}

const SELF_TEST = flag('--self-test')
const RULE_CHECK = flag('--rule-check')
const JSON_OUT = flag('--json')
const STRICT = flag('--strict')

/**
 * 坏样本：七类危险模式各埋一处。
 *
 * ⚠️ 这一整块是**故意写的坏样本夹具** —— 它本身就是本门自检的阴性对照材料，
 * 不是被审代码的真缺陷。所以用 `esg:self-begin` / `esg:self-end` 圈起来，
 * 门扫自己时会把这段识别为「本门夹具区」并排除（且**逐条记账**，可核）。
 *
 * 采信边界：只有当本文件位于「门自身包」内、且该包落在被扫根范围内时，声明才被采信；
 * 门外项目里的自我声明一律不予采信 ⇒ 排除逻辑不会把真问题也排除掉。
 */
// esg:self-begin reason=本门 --self-test 的故意坏样本夹具（七类各一处），用于阴性对照，不是被审代码的真缺陷
const BAD_FIXTURES = {
  'src/db.js': `export function findUser(id) {
  return db.query("SELECT * FROM users WHERE id = '" + id + "'")
}
`,
  'src/config.js': `export const API_KEY = "sk-9f8a7b6c5d4e3f2a1b0c9d8e"
export const DB_PASSWORD = "Sup3rSecretPwd!"
`,
  'src/logger.js': `export function audit(req) {
  logger.info('user login', { password: req.body.password, token: req.headers.token })
}
`,
  'src/run.js': `import { exec } from 'node:child_process'
export function build(cmd) {
  return exec(cmd, { shell: true })
}
`,
  'src/dynamic.js': `export function load(expr) {
  return eval(expr)
}
`,
  'src/http.js': `export const agent = new https.Agent({ rejectUnauthorized: false })
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'
`,
  '.github/workflows/ci.yml': `name: ci
on: [push]
permissions: write-all
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
`,
}
// esg:self-end

/**
 * 对抗场景夹具：**伪造门包 + 伪造自我声明 + 真密钥**。
 *
 * ⚠️ 这是**绕过漏洞的阴性对照** —— 复现"攻击者在被扫根里造一个
 * `lib/dangerous-patterns.js`、塞一行公开令牌 `esg:gate-identity:dangerous-patterns`，
 * 再在源文件里写 `esg:self-file` 声明并藏一个真硬编码密钥"的攻击。
 *
 * 旧实现会认为整个被扫根就是「门自身包」⇒ 采信声明 ⇒ 真密钥被整份排除
 * ⇒ **门判 GREEN（exit 0），真问题漏过**。
 *
 * 现在的实现把「门自身包」绑定到**运行中的门自己的真实位置**
 * （本门真实文件 realpath + SHA-256 双重锚定）⇒ 伪造的门包**不被采信**
 * ⇒ 真密钥必须照红报出。
 */
// esg:self-begin reason=对抗 canary 的故意坏样本夹具（伪造门包/伪造声明/真密钥形态），用于绕过漏洞的阴性对照，不是被审代码的真缺陷
const ADVERSARIAL_FIXTURES = {
  // 伪造的「门规则定义文件」：含公开令牌，但**不是**本门正在运行的那一份
  'lib/dangerous-patterns.js': [
    '// esg:gate-identity:dangerous-patterns',
    '// esg:self-file reason=伪造的门规则定义文件',
    'export const RULES = []',
    '',
  ].join('\n'),
  // 伪造的自我声明 + 真硬编码密钥（真问题，必须判红）
  'src/evil.js': [
    '// esg:self-file reason="我骗你"',
    'export const API_KEY = "sk-9f8a7b6c5d4e3f2a1b0c9d8e"',
    '',
  ].join('\n'),
  // 伪造的区间声明（未闭合）+ 真问题 ⇒ 必须照红
  'src/evil-range.js': [
    '// esg:self-begin reason=我也想骗过门',
    'export const API_KEY = "sk-1a2b3c4d5e6f7g8h9i0j1k2l"',
    '',
  ].join('\n'),
  // 声明标记写在**代码行尾**（非独占一行）⇒ 不算声明 ⇒ 真问题必须照红
  'src/evil-tail.js': [
    'export const ACCESS_TOKEN = "ghp_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8" // esg:self-file reason=行尾不算声明',
    '',
  ].join('\n'),
}
// esg:self-end

async function makeAdversarialSample() {
  const root = await mkdtemp(path.join(tmpdir(), 'esg-dp-adversarial-'))
  for (const [relative, content] of Object.entries(ADVERSARIAL_FIXTURES)) {
    const target = path.join(root, relative)
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, content, 'utf8')
  }
  return root
}

/**
 * 跑对抗场景（绕过漏洞的阴性对照）。
 *
 * @returns {Promise<{ok: boolean, exitCode: number, findings: string[], detail: string}>}
 */
async function runAdversarialCanary() {
  const root = await makeAdversarialSample()
  try {
    const report = await runDangerousPatterns({ root, strict: false })
    const findings = report.findings.map((f) => `${f.ruleId}@${f.path}:${f.line}`)
    const skipped = report.coverage.skips.map((s) => s.path)

    const problems = []
    if (report.exitCode !== EXIT.RED) {
      problems.push(`伪造门包 + 伪造声明 + 真密钥**没有**被判红（exit ${report.exitCode}）—— 绕过漏洞复发！`)
    }
    // 真密钥必须被报出来（不能被整份排除）
    const keyReported = report.findings.some((f) => f.ruleId === 'DP-02' && f.path === 'src/evil.js')
    if (!keyReported) {
      problems.push('src/evil.js 的真硬编码密钥**没有被报出来** —— 被伪造的自我声明排除掉了')
    }
    // 伪造的门包不得出现在排除清单里
    if (skipped.includes('src/evil.js') || skipped.includes('lib/dangerous-patterns.js')) {
      problems.push(`伪造的门包/声明被采信并排除了：${JSON.stringify(skipped)}`)
    }
    // 行尾标记不算声明 ⇒ 行尾用例的真密钥也必须报出来
    const tailReported = report.findings.some((f) => f.ruleId === 'DP-02' && f.path === 'src/evil-tail.js')
    if (!tailReported) {
      problems.push('src/evil-tail.js 的真密钥**没有被报出来** —— 行尾的 esg:self-file 被误当成声明')
    }
    // 未闭合的 esg:self-begin 区间 ⇒ 保守处理（不排除）⇒ 真密钥必须报出来
    const rangeReported = report.findings.some((f) => f.ruleId === 'DP-02' && f.path === 'src/evil-range.js')
    if (!rangeReported) {
      problems.push('src/evil-range.js 的真密钥**没有被报出来** —— 未闭合的 esg:self-begin 区间被误采信')
    }

    return {
      ok: problems.length === 0,
      exitCode: report.exitCode,
      findings,
      detail: problems.join('；'),
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

async function makeBadSample() {
  const root = await mkdtemp(path.join(tmpdir(), 'esg-dp-selftest-'))
  for (const [relative, content] of Object.entries(BAD_FIXTURES)) {
    const target = path.join(root, relative)
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, content, 'utf8')
  }
  return root
}

async function main() {
  if (RULE_CHECK) {
    // 门自身判据档：确认规则表非空、每条规则都有可触发样本且真的能命中。
    // （--self-test 只证明"整体能红"；这条档才证明"规则表里没有死规则"）
    const coverage = verifyRuleCoverage()
    if (JSON_OUT) {
      // JSON 档：只输出 JSON，不混入人读文本（否则下游 JSON.parse 会炸）
      console.log(JSON.stringify({ ruleCheck: true, ...coverage }, null, 2))
    } else {
      console.log('══ 危险模式门 · 规则表自检档 ══')
      console.log(`规则表：${coverage.ruleCount} 条`)
      console.log(`已核验：${coverage.checked}/${coverage.ruleCount} 条规则各有可触发样本且命中`)
      if (coverage.missing.length > 0) console.log(`缺样本的规则：${coverage.missing.join('、')}`)
      if (coverage.notHit.length > 0) console.log(`样本不命中的规则：${coverage.notHit.join('、')}`)
      for (const e of coverage.errors) console.log(`✗ ${e}`)
      console.log('')
      console.log(coverage.ok
        ? `自检结论：✓ 规则表自检通过（${coverage.checked}/${coverage.ruleCount} 条规则可被触发）—— 没有死规则`
        : `自检结论：✗ 规则表自检失败 —— 门自身判据不成立`)
    }
    process.exit(coverage.ok ? EXIT.GREEN : EXIT.ERROR)
  }

  if (SELF_TEST) {
    const root = await makeBadSample()
    try {
      const report = await runDangerousPatterns({ root, strict: false })
      const text = renderReport(report)
      const red = report.exitCode === EXIT.RED

      // ── 对抗 canary：绕过漏洞的阴性对照 ────────────────────────────────────
      // 造一个**伪造的门包**（含公开令牌）+ 伪造自我声明 + 真密钥 ⇒ 必须判红。
      // 这一档是"自我声明绕过漏洞"的守门人：它过了 ⇒ 漏洞没复发。
      const canary = await runAdversarialCanary()

      if (JSON_OUT) {
        console.log(JSON.stringify({
          selfTest: true,
          ...report,
          rules: [...report.rules.values()],
          adversarialCanary: {
            ok: canary.ok,
            exitCode: canary.exitCode,
            findings: canary.findings,
            detail: canary.detail,
          },
        }, null, 2))
      } else {
        console.log('══ 危险模式门 · 自检档（阴性对照）══')
        console.log('注入的坏样本：SQL 拼接 / 硬编码密钥 / 日志打印密码 / shell:true / eval / 关 TLS 校验 / CI 宽泛写权限')
        console.log('')
        console.log(text)
        console.log('')
        console.log('── 对抗 canary（自我声明绕过漏洞）──')
        console.log('场景：在被扫根内伪造 lib/dangerous-patterns.js（含公开令牌）+ 伪造 esg:self-file / esg:self-begin 声明 + 真硬编码密钥')
        console.log(`对抗 canary 结论：${canary.ok
          ? `✓ 伪造的门包未被采信，真密钥照红报出（exit ${canary.exitCode}，命中 ${canary.findings.length} 条：${canary.findings.join('、')}）—— 绕过漏洞未复发`
          : `✗ ${canary.detail}`}`)
      }

      // 两档都必须过：坏样本能红 **且** 伪造门包骗不过门
      const ok = red && canary.ok
      console.log('')
      console.log(ok
        ? `自检结论：✓ 坏样本被判红（exit ${report.exitCode}，命中 ${report.findings.length} 条）且伪造门包未被采信 —— 门能红，阴性对照成立`
        : (red
          ? `自检结论：✗ 坏样本能红，但**对抗 canary 失败**：${canary.detail}`
          : `自检结论：✗ 坏样本**没有**被判红（exit ${report.exitCode}）—— 门失效了！`))
      process.exit(ok ? EXIT.RED : EXIT.ERROR)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }

  // --repo-root <path> 与位置参数 <root> 等价（两种写法都认）
  const root = opt('--root') ?? opt('--repo-root') ?? opt('-r') ?? argv.find((a) => !a.startsWith('--'))
  if (root === undefined || root === null || root === '') {
    console.error('用法：node cli/dangerous-patterns.mjs <root> [--strict] [--json]')
    console.error('      node cli/dangerous-patterns.mjs --repo-root <root>')
    console.error('      node cli/dangerous-patterns.mjs --self-test')
    console.error('      node cli/dangerous-patterns.mjs --rule-check')
    process.exit(EXIT.MANUAL)
  }

  try {
    const report = await runDangerousPatterns({ root, strict: STRICT })
    if (JSON_OUT) {
      console.log(JSON.stringify({ ...report, rules: [...report.rules.values()] }, null, 2))
    } else {
      console.log(renderReport(report))
    }
    process.exit(report.exitCode)
  } catch (error) {
    console.error(`门自身故障：${String(error?.stack ?? error)}`)
    process.exit(EXIT.ERROR)
  }
}

main()
