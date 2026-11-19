// esg:gate-identity:dangerous-patterns
// esg:self-file reason=本门规则定义源码：整份文件是规则表的定义文本（NODE_TLS_REJECT_UNAUTHORIZED=0 等），不是被审代码的危险写法
/**
 * dangerous-patterns —— 第③步「危险模式门」（零依赖纯 Node 实现，不引 semgrep/gitleaks 等外部 CLI）。
 *
 * ── 自我声明机制（缺陷2 的解法）──────────────────────────────────────────
 * 门要能扫自己，就必须能分清「**门的定义与夹具**」和「**被审代码的真缺陷**」。
 * 口径：**文件自己声明**，门只负责**在合法范围内采信**并**逐条记账**：
 *
 *   · `esg:self-file`      —— 出现在文件里 ⇒ 整份文件是「门的规则定义文件」，整体排除。
 *                           本文件（lib/dangerous-patterns.js）就带这个声明。
 *   · `esg:self-begin` … `esg:self-end`
 *                         —— 圈出一段「**故意写的坏样本夹具**」，区间内的行不参与判定。
 *                           cli/dangerous-patterns.mjs 的自检坏样本、test/ 里的夹具都用这个。
 *
 * **采信范围（硬边界，防"排除逻辑把真问题也排除掉"）**：
 *   声明只在**运行中的门自己的包目录内**（按本门真实文件的 realpath + SHA-256 双重锚定）、
 *   且该包落在被扫根目录范围内时才生效；
 *   门外的自我声明**一律不予采信**（照常审查），并在报告里明写"不予采信"。
 *   ⇒ 真密钥 + 真 SQL 拼接的临时目录永远判红。
 *
 * **⚠️ 绕过漏洞（已堵，勿回退）**：原采信判据是「有 `lib/dangerous-patterns.js`
 *   且含公开令牌 `esg:gate-identity:dangerous-patterns`」+「在被扫根内」——
 *   攻击者在被扫根里造同名文件塞一行公开令牌，整个根就被当成「门自身包」
 *   ⇒ 所有 `esg:self-file` 声明全被采信 ⇒ **真密钥被整份排除 ⇒ 门判 GREEN，真问题漏过**。
 *   现在的判据绑定到**本门运行时锚点**：攻击者在扫描根里造任何文件都不能让门采信它的声明。
 *
 * **排除必须可核**：每一处排除都进报告的「逐行清单」（mark=skip）与「覆盖账 › 跳过明细」，
 *   写明**路径 + 行号区间 + 理由 + 依据**；绝不明写跳过。
 *
 * 覆盖八类（七类点名 + DP-08 高熵密钥检测）：
 *   DP-01  SQL 字符串拼接
 *   DP-02  硬编码密钥
 *   DP-03  logger 打印密码/token
 *   DP-04  shell: true
 *   DP-05  eval
 *   DP-06  TLS 校验关闭
 *   DP-07  宽泛 CI 写权限
 *
 * 与 Semgrep 的差距必须讲清楚（不许夸大）：
 *   · 这是**正则/词法层**的扫描器，**没有数据流分析**。Semgrep 的 taint 模式能跟"用户输入 → 危险汇聚点"；
 *     本门只能匹配"危险写法本身"。所以：
 *       - 本门**会漏**：变量间接导致的 SQL 拼接、封装的密钥读取、拆开拼的 shell:true。
 *       - 本门**会误报**：常量 SQL（无变量插值）、示例/文档里的写法、测试夹具里的假密钥。
 *   · 因此本门是**确定性门**（同一份代码每次跑结果一致），但**不等于 Semgrep**；
 *     越权/租户隔离这类"工具最弱区"本门**明确不覆盖**（§②第③步）。
 *
 * 纪律：
 *   · 每条命中必须带 `file:line` + `ruleId` + 命中的原文片段（证据）。
 *   · 注释里的命中单独标 severity=info，**不算发现**（否则示例文档会把门刷爆）。
 *   · 0 findings ⇒ 显式写「未覆盖 — 复查」。
 *   · 规则目录为空 / 扫描器自身出错 ⇒ 判「转人工」或「红」，不判「通过」（§④F4）。
 */

import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { createReport, bumpRule, fail, finalize, gap, line, note, skip as skipCoverage, warn } from './contract.js'
import { findGatePackageRoot, isInsideRoot, parseSelfDeclarations, scanWorkspace, toLines } from './scan.js'

/**
 * 八类危险模式规则表。
 *
 * 每条规则：
 *   id       规则号
 *   title    规则名
 *   severity 'error' | 'warn'
 *   raw      true ⇒ 匹配**原始行**（含字符串字面量）；false ⇒ 匹配剥掉字符串字面量的行
 *   patterns 正则列表
 *   why      为什么危险（一句话，进报告）
 *
 * **降级口径（缺陷1 的修法）**：
 *   降级**按文件类型统一判**，不按规则逐条判 —— 文档文件里的命中**一律**降为候选(warn)，
 *   代码文件**一律**维持 error。所以规则表里**没有** `docSeverity` 字段：
 *   同是文档文件，DP-01 与 DP-03/DP-04/DP-06/DP-07 的待遇必须一致。
 *
 * **为什么要区分 raw**：
 *   · DP-02（硬编码密钥）的定义就是"值写死在字符串里" ⇒ 必须看得见字面量。
 *   · DP-01（SQL 拼接）要同时看见 SQL 字面量**和**后面的 `+`/`${` ⇒ 也必须看得见。
 *   · 其余规则只看代码形状（shell:true / eval / rejectUnauthorized:false …），
 *     剥掉字面量反而能少误报（文档字符串里写 `eval(` 不该算命中）。
 */
/**
 * 香农熵（bits/char）。用于判断一个字符串「像不像随机密钥」。
 *
 * 经验阈值：普通英文单词 ≈ 2.5–3.2；base64/十六进制随机串 ≈ 4.0–6.0。
 */
export function shannonEntropy(text) {
  const s = String(text ?? '')
  if (s.length === 0) return 0
  const freq = new Map()
  for (const ch of s) freq.set(ch, (freq.get(ch) ?? 0) + 1)
  let h = 0
  for (const count of freq.values()) {
    const p = count / s.length
    h -= p * Math.log2(p)
  }
  return h
}

/**
 * 这些形态**不是**密钥（高熵但不是秘密）—— 用于压误报。
 * 只放「形态上可确定不是密钥」的，不要放"我觉得不像"的。
 */
const NON_SECRET_SHAPES = [
  /^[0-9]+$/,                                                        // 纯数字
  /^[0-9a-f]{32}$/i, /^[0-9a-f]{40}$/i, /^[0-9a-f]{64}$/i,           // 常见长度的十六进制摘要
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, // UUID
  /^(.)\1+$/,                                                        // 单一字符重复
]

/**
 * 高熵字面量检测（DP-08）。
 *
 * 判据（四条**同时**满足才报候选）：
 *   ① 是**字符串字面量**的完整内容（引号内 ≥20 字符，只含 base64/hex 字符集）
 *   ② 不是占位符、不是 UUID / 摘要 / 纯数字等非密钥形态
 *   ③ 香农熵 ≥ 3.5（普通英文词达不到）
 *   ④ 大小写与数字**混合**（纯小写长单词不算）
 *
 * 返回 null ⇒ 不命中；返回 { note, snippet } ⇒ 一条候选。
 *
 * ⚠️ 这是**候选级**判据，不改变红绿 —— 「这串到底是不是密钥」必须人判。
 *
 * @param {string} lineText
 * @returns {{note: string, snippet: string}|null}
 */
export function detectHighEntropySecret(lineText) {
  const text = String(lineText ?? '')
  // ① 只取「引号内是干净字符集」的字面量：避免跨字面量拼接误判
  const re = /["'`]([A-Za-z0-9_+/=-]{20,400})["'`]/g
  let m
  while ((m = re.exec(text)) !== null) {
    const value = m[1]
    // ② 排除占位符与非密钥形态
    if (isPlaceholderValue(value)) continue
    if (NON_SECRET_SHAPES.some((r) => r.test(value))) continue
    // ③ 熵门槛
    const entropy = shannonEntropy(value)
    if (entropy < 3.5) continue
    // ④ 必须大小写 + 数字混合（纯字母的长标识符多半是常量名/路径）
    if (!/[A-Z]/.test(value) || !/[a-z]/.test(value) || !/[0-9]/.test(value)) continue
    // ⑤ 明显的文件路径片段不算
    if (/^(?:[A-Za-z]:)?[/\\]/.test(value)) continue
    return {
      note: `高熵字面量（熵 ${entropy.toFixed(2)}，长度 ${value.length}）疑似密钥 —— 候选，需人判`,
      snippet: m[0],
    }
  }
  return null
}

export const RULES = Object.freeze([
  {
    id: 'DP-01',
    title: 'SQL 字符串拼接',
    severity: 'error',
    raw: true,
    why: '用户输入可被拼进 SQL ⇒ SQL 注入',
    patterns: [
      // ★ 2026-11-20 修 F6：原判据只要求出现 SQL 关键字（SELECT/UPDATE/…）+ 拼接，
      //   于是 `.update(\`${x}\`)`、`"update-install-" + ts`、`"please select-" + x`
      //   这类**完全不是 SQL** 的写法全被判红（实测 4/6 误报）。
      //   修法：关键字必须构成**真正的 SQL 语句片段**（带 FROM / SET / INTO），
      //   才继续判"有没有拼接"。
      { re: /\bSELECT\s+[\w*`,"'.\s()]+\s+FROM\s+\w+[^\n;]*?(?:['"`]\s*\+|\$\{|%\s*\(?\w)/i, note: 'SQL SELECT 语句 + 字符串拼接/插值' },
      { re: /\bUPDATE\s+\w+\s+SET\s+[^\n;]*?(?:['"`]\s*\+|\$\{|%\s*\(?\w)/i, note: 'SQL UPDATE 语句 + 字符串拼接/插值' },
      { re: /\bINSERT\s+INTO\s+\w+[^\n;]*?(?:['"`]\s*\+|\$\{|%\s*\(?\w)/i, note: 'SQL INSERT 语句 + 字符串拼接/插值' },
      { re: /\bDELETE\s+FROM\s+\w+[^\n;]*?(?:['"`]\s*\+|\$\{|%\s*\(?\w)/i, note: 'SQL DELETE 语句 + 字符串拼接/插值' },
      { re: /\b(?:execute|executemany|query|raw)\s*\(\s*f['"]/i, note: 'execute/query 接收 f-string' },
      { re: /\bcursor\s*\.\s*execute\s*\(\s*[^,)]+\s*\+\s*/i, note: 'cursor.execute 拼接' },
      { re: /\b(?:createStatement|prepareStatement)\s*\(\s*["'`][^"'`]*["'`]\s*\+/i, note: 'JDBC Statement 拼接' },
      { re: /\b(?:db|database|conn|connection|pool)\s*\.\s*(?:query|execute|exec)\s*\(\s*[`"'][^`"'\n]*(?:SELECT|UPDATE|INSERT|DELETE)\b[^`"'\n]*\$\{/i, note: 'db.query 收到含插值的 SQL 模板字符串' },
    ],
  },
  {
    id: 'DP-02',
    title: '硬编码密钥',
    severity: 'error',
    raw: true,
    why: '密钥进版本库 ⇒ 泄漏即失守',
    patterns: [
      // ── ① 名字型：变量名/键名像密钥（赋值形态）───────────────────────────
      { re: /\b(?:api[_-]?key|apikey|secret[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|access[_-]?token|auth[_-]?token|app[_-]?secret|signing[_-]?key)\s*[:=]\s*["'][^"'\s]{12,}["']/i, note: '形如 api_key = "…"' },
      { re: /\b(?:password|passwd|pwd)\s*[:=]\s*["'][^"'\s]{6,}["']/i, note: '形如 password = "…"' },

      // ── ② 值形态型：**按密钥本身的形态判，不要求变量名、不要求引号紧邻** ──
      //     ★ 2026-11-20 修 F1：原实现要求「引号紧跟密钥」+ 字符类不含 `-`
      //     ⇒ 现役的 sk-proj-* / sk-ant-* / "Bearer <key>" 全部漏报。
      { re: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/, note: 'AWS Access Key ID 形态' },
      { re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/, note: 'GitHub token 形态' },
      { re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/, note: 'GitHub fine-grained PAT 形态' },
      { re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/, note: 'Slack token 形态' },
      { re: /\bsk-(?:proj|svcacct|admin|or|ant|live|test)[-\w]{8,}\b/, note: 'OpenAI / Anthropic 项目级 key 形态（含连字符）' },
      { re: /\bsk-[A-Za-z0-9_-]{20,}\b/, note: 'OpenAI 风格 key 形态（允许连字符/下划线）' },
      { re: /\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/, note: 'Stripe key 形态' },
      { re: /\bAIza[A-Za-z0-9_-]{30,}\b/, note: 'Google API key 形态' },
      { re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/, note: 'JWT 形态' },
      { re: /-----BEGIN\s+(?:RSA\s+|EC\s+|OPENSSH\s+|PGP\s+)?PRIVATE\s+KEY-----/, note: '内联私钥' },
      { re: /\b(?:mongodb(?:\+srv)?|postgres(?:ql)?|mysql|redis|amqp):\/\/[^\s'"]*:[^\s'"@]+@/i, note: '连接串里带内联密码' },
    ],
  },
  {
    id: 'DP-03',
    title: 'logger 打印密码/token',
    severity: 'error',
    raw: false,
    why: '日志落盘后密码/token 随日志泄漏',
    patterns: [
      { re: /\b(?:console\s*\.\s*(?:log|info|warn|error|debug|trace)|logger\s*\.\s*(?:log|info|warn|error|debug|trace)|log\s*\.\s*(?:info|warn|error|debug)|print)\s*\([^)]*\b(?:password|passwd|pwd|secret|token|api[_-]?key|apikey|authorization|bearer|credential|private[_-]?key)\b/i, note: '日志调用里出现敏感字段名' },
      { re: /\b(?:console\s*\.\s*log|logger\s*\.(?:info|debug|warn|error))\s*\(\s*\{[^}]*\b(?:password|token|secret|apiKey|api_key)\b[^}]*\}/i, note: '日志打印整个对象（含敏感字段名）' },
      { re: /\b(?:log|logger|console\s*\.\s*log)\s*\([^)]*\b(?:req|request)\s*\.\s*(?:body|headers)\b[^)]*\)/i, note: '打印整个请求体/头（含 cookie/token 风险）' },
    ],
  },
  {
    id: 'DP-04',
    title: 'shell: true',
    severity: 'error',
    raw: false,
    why: 'shell:true 把参数交给 shell 解析 ⇒ 命令注入',
    patterns: [
      { re: /\bshell\s*:\s*true\b/, note: 'child_process exec/execSync 的 shell:true' },
      { re: /\bshell\s*=\s*True\b/, note: 'Python subprocess shell=True' },
      { re: /\bshell\s*=\s*true\b/, note: 'shell=true' },
    ],
  },
  {
    id: 'DP-05',
    title: 'eval',
    severity: 'error',
    raw: false,
    why: 'eval 动态执行 ⇒ 远程代码执行',
    patterns: [
      { re: /(?<![.\w])eval\s*\(/, note: 'eval(...) 调用' },
      { re: /\bnew\s+Function\s*\(/, note: 'new Function(...) 动态构造' },
      { re: /\bexec\s*\(\s*(?:f['"]|["'][^"']*["']\s*\+)/, note: 'exec 执行拼接字符串' },
      { re: /\bvm\s*\.\s*runIn\w*Context\s*\(/, note: 'vm.runIn*Context' },
    ],
  },
  {
    id: 'DP-06',
    title: 'TLS 校验关闭',
    severity: 'error',
    raw: false,
    why: '关校验 ⇒ 中间人可读写全部流量',
    patterns: [
      { re: /rejectUnauthorized\s*:\s*false/, note: 'Node https rejectUnauthorized:false' },
      { re: /NODE_TLS_REJECT_UNAUTHORIZED\s*=\s*["']?0/, note: 'NODE_TLS_REJECT_UNAUTHORIZED=0' },
      { re: /\bverify\s*=\s*False\b/, note: 'Python requests verify=False' },
      { re: /\bverify\s*=\s*false\b/, note: 'verify=false' },
      { re: /InsecureSkipVerify\s*:\s*true/, note: 'Go InsecureSkipVerify:true' },
      { re: /\bcurl\b[^\n]*\s(?:-k|--insecure)\b/, note: 'curl -k / --insecure' },
      { re: /ssl\s*\.\s*_create_unverified_context\s*\(/, note: 'Python unverified SSL context' },
      { re: /CURLOPT_SSL_VERIFYPEER\s*,\s*(?:0|false)/i, note: 'CURLOPT_SSL_VERIFYPEER 关闭' },
    ],
  },
  {
    id: 'DP-07',
    title: '宽泛 CI 写权限',
    severity: 'error',
    raw: false,
    why: 'CI 拿过宽的写权限 ⇒ 一次供应链投毒即改主干',
    patterns: [
      { re: /permissions\s*:\s*write-all\b/, note: 'GitHub Actions permissions: write-all' },
      { re: /permissions\s*:\s*\{\s*(?:write|admin)\s*:\s*all\b/, note: 'permissions.<scope>: all' },
      { re: /\bid-token\s*:\s*write\b/, note: 'id-token: write（可换取云凭证）' },
      { re: /\bcontents\s*:\s*write\b/, note: 'contents: write' },
      { re: /\bpull-requests\s*:\s*write\b/, note: 'pull-requests: write' },
      { re: /\bpackages\s*:\s*write\b/, note: 'packages: write' },
      { re: /--dangerously-skip-permissions\b/, note: 'claude --dangerously-skip-permissions' },
    ],
  },
  {
    // ★ 2026-11-20 新增（修 F1 的根）：按**值的熵**判未知厂商的密钥。
    //
    // 为什么要有它：正则只能枚举「已知前缀」（AKIA / ghp_ / sk-…）；
    //   遇到没见过厂商的 token（自研 API、内部服务密钥）就完全瞎。
    //
    // 为什么**只判候选（warn）不判红**：高熵字符串也可能是
    //   哈希（sha256 摘要）、base64 数据块、UUID、压缩串、公钥指纹
    //   ⇒ 判红会大量误伤（违反 §⑤B 第 6 条「fail-closed 但不误伤」）。
    //   所以：**确定形态（已知前缀）判红，形态不确定（高熵）只报候选由人判。**
    id: 'DP-08',
    title: '疑似密钥（高熵字面量）',
    severity: 'warn',
    raw: true,
    why: '长高熵字面量常常是密钥 / token（未知厂商时只能靠形态判）',
    patterns: [],
    detect: (lineText) => detectHighEntropySecret(lineText),
  },
])

/**
 * 文档类文件判定（缺陷1 的修法：降级**按文件类型统一判**，不按规则逐条判）。
 *
 * 两类都算文档：
 *   1. **扩展名**：.md/.mdx/.rst/.txt/.adoc
 *   2. **文档型路径**：docs/ 下的任意文件、README* / CHANGELOG* / CONTRIBUTING* /
 *      LICENSE* / HISTORY* / CHANGES* 等顶层文档文件（无扩展名或别的扩展名都算）
 *
 * 判定**只看路径**，不看内容 —— 同一个文件对所有规则的待遇必须一致。
 */
export const DOC_EXTENSIONS = new Set(['.md', '.mdx', '.rst', '.txt', '.adoc'])

/** 顶层文档文件的基名（大小写不敏感匹配）。 */
export const DOC_BASENAMES = [
  'readme', 'changelog', 'changes', 'history', 'contributing', 'license',
  'licence', 'notice', 'authors', 'security', 'code_of_conduct', 'todo',
]

/** 文档型目录（路径里出现即算文档）。 */
export const DOC_DIRS = ['docs', 'doc', 'documentation']

/**
 * 这个文件是不是文档类文件。
 *
 * @param {string} filePath POSIX 相对路径
 * @returns {boolean}
 */
export function isDocFile(filePath) {
  const p = String(filePath ?? '').replace(/\\/g, '/')
  const segments = p.split('/').filter((s) => s !== '')
  if (segments.length === 0) return false

  // 1. 文档型目录
  for (const seg of segments.slice(0, -1)) {
    if (DOC_DIRS.includes(seg.toLowerCase())) return true
  }

  // 2. 文档型扩展名
  const ext = path.extname(segments[segments.length - 1]).toLowerCase()
  if (DOC_EXTENSIONS.has(ext)) return true

  // 3. 顶层文档基名（README.md 已被 (1)/(2) 覆盖；这里补 README / CHANGELOG 等）
  const base = segments[segments.length - 1].toLowerCase()
  const stem = base.split('.')[0]
  if (segments.length === 1 && DOC_BASENAMES.includes(stem)) return true

  return false
}

// ── 自我声明的采信范围（缺陷2 的硬边界 + 绕过漏洞的修复）────────────────────

/**
 * 本门自身的包根目录（lib/ 的上一级）。
 *
 * 用 `import.meta.url` 定位 ⇒ 源码检出与 tarball 装法都认，不硬编码绝对路径。
 */
export const GATE_PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/**
 * 判断某个自我声明**是否可被采信**。
 *
 * 采信条件（**硬锚点**）：**声明所在文件**位于**运行中的门自己**的包内
 * （见 `findGatePackageRoot` —— 它比对的是本门真实文件的 realpath + SHA-256，
 * 不是"扫描范围内任何自称是门包的目录"），且该包落在被扫根目录范围内。
 *
 * ⚠️ **绕过漏洞已堵**：原判据只有「有 `lib/dangerous-patterns.js` 且含公开令牌
 * `esg:gate-identity:dangerous-patterns`」+「在被扫根内」⇒ 攻击者在被扫根里造一个
 * 同名文件塞一行公开令牌，整个根就被当成「门自身包」⇒ 所有 `esg:self-file` 声明
 * 全被采信 ⇒ **真硬编码密钥被整份排除 ⇒ 门判 GREEN，真问题漏过**。
 * 现在采信绑定到**本门运行时锚点**（真实路径 + 内容摘要）⇒ 攻击者造什么文件都不认。
 *
 * 门外的自我声明（别人项目里写 `esg:self-file` 想骗过门）**一律不予采信** ——
 * 照常审查，并在报告里明写"不予采信"。这条是"排除逻辑不许把真问题也排除掉"的落点：
 * 真密钥 + 真 SQL 拼接的临时目录里即使写了 `esg:self-file`，照样判红。
 *
 * @param {{root: string, gatePkgRoot: string|null, filePath: string}} ctx
 * @returns {{accepted: boolean, reason: string}}
 */
export function evaluateSelfDeclaration(ctx) {
  const { root, gatePkgRoot, filePath } = ctx
  if (gatePkgRoot !== null && gatePkgRoot !== undefined) {
    if (isInsideRoot(root, gatePkgRoot)) {
      return {
        accepted: true,
        reason: `声明位于**运行中的门自身**包 ${gatePkgRoot} 内（按本门真实文件 realpath + SHA-256 双重比对锚定，非仅凭公开令牌），且该包在被扫根 ${root} 范围内 ⇒ 采信`,
      }
    }
    return {
      accepted: false,
      reason: `不予采信：门自身包 ${gatePkgRoot} 不在被扫根 ${root} 范围内，声明视为普通内容照常审查`,
    }
  }
  return {
    accepted: false,
    reason: `不予采信：${filePath ?? '该文件'} 不属于**运行中的门自身包**（未通过本门真实文件 realpath + SHA-256 锚定；扫描范围内自称含门身份令牌的文件一律不认），声明视为普通内容照常审查`,
  }
}

/**
 * 占位符词表：明显是示例值的东西不算硬编码密钥。
 *
 * 口径要**保守**：宁可漏报也不要拿 `password = "your_password_here"` 去刷门。
 * 匹配两种形态：
 *   · 整词命中：your / example / changeme / placeholder / dummy …
 *   · **含**占位词：`your_password_here`、`REPLACE_ME`、`xxx`、`<token>`、`${ENV}` 等
 */
export const PLACEHOLDER_PATTERN = /(?:^|[_\-. ])(?:your|my|the|an?|example|sample|placeholder|dummy|fake|test|changeme|change[_\-]?me|replace[_\-]?me|insert|todo|tbd|xxx+|none|null|undefined|secret|password|token|key|value)(?:$|[_\-. ])/i
export const PLACEHOLDER_EXACT = /^(?:null|none|undefined|true|false|\*+|\.{3,}|<[^>]*>|\$\{[^}]*\}|\{\{[^}]*\}\}|%[sdvw])$/i

/** 规则表的自检：一条规则都没加载 ⇒ 零规则评估 ⇒ 不能判绿（§⑤A conftest 那条）。 */
export function ruleCount() {
  return RULES.length
}

export function totalPatternCount() {
  return RULES.reduce((sum, r) => sum + r.patterns.length, 0)
}

// ── 门自身判据（附加要求）：规则表里每条规则都必须能被命中 ──────────────────
//
// 库规 eng.gates：「从未见过它报错 ⇒ 出局」。
// 只靠 `--self-test` 走 CLI 路径**不够** —— 它只能证明"整体能红"，证明不了
//「规则表里每一条规则都有可触发样本」。所以这里给每条规则登记**一条能触发它的样本**，
// 并提供 `verifyRuleCoverage()` 做逐条核验：缺样本、样本不命中 ⇒ 门自身判据失败。
//
// 样本是**故意写的坏写法**，放在本文件里 —— 整个文件已被 `esg:self-file` 声明排除，
// 所以它们不会变成被审代码的发现。

/**
 * 规则 → 可触发样本的登记表。**每条规则必须有一项**。
 * 样本写成能独立触发的最小代码行。
 */
export const RULE_SAMPLES = Object.freeze({
  'DP-01': 'db.query("SELECT * FROM u WHERE id = \'" + id + "\'")',
  // ★ 2026-11-20：样本必须覆盖「值形态」而不只是「变量名形态」——
  //   原样本 'const API_KEY = "sk-…"' 命中的是**变量名**模式，
  //   绕过了**值形态**模式，导致 sk-proj / Bearer 的缺口被样本掩盖（F1）。
  'DP-02': 'headers["Authorization"] = "Bearer sk-proj-a1b2c3d4e5f6g7h8i9j0k1l2"',
  'DP-03': "logger.info('login', { password: pwd })",
  'DP-04': 'exec(cmd, { shell: true })',
  'DP-05': 'return eval(expr)',
  'DP-06': 'new https.Agent({ rejectUnauthorized: false })',
  'DP-07': 'permissions: write-all',
  'DP-08': 'const token = "Zx9Qw3Er7Ty1Ui5Op2As8Df4Gh6Jk0Lm3Nb7Vc1Xz5"',
})

/**
 * 核验规则表自身的判据（门自身判据）。
 *
 * 三件事：
 *   1. 规则表非空（零规则评估不能判绿）
 *   2. 每条规则都有登记的可触发样本
 *   3. 每条规则的样本**真的能命中该规则**（防止规则改了、样本没改 ⇒ 规则静默失效）
 *
 * @returns {{ok: boolean, ruleCount: number, checked: number, missing: string[], notHit: string[], errors: string[]}}
 */
export function verifyRuleCoverage() {
  const errors = []
  const missing = []
  const notHit = []

  if (RULES.length === 0) {
    errors.push('规则表为空 —— 零规则评估，不能判绿')
    return { ok: false, ruleCount: 0, checked: 0, missing, notHit, errors }
  }

  for (const rule of RULES) {
    const sample = RULE_SAMPLES[rule.id]
    if (sample === undefined || sample === null || String(sample).trim() === '') {
      missing.push(rule.id)
      continue
    }
    const hits = scanFileForRules({ path: 'sample/rule-sample.js', text: `${sample}\n` })
      .filter((h) => !h.commented)
    if (!hits.some((h) => h.ruleId === rule.id)) {
      notHit.push(rule.id)
    }
  }

  if (missing.length > 0) {
    errors.push(`规则缺可触发样本：${missing.join('、')} —— 这些规则永远不会被触发，等于死规则`)
  }
  if (notHit.length > 0) {
    errors.push(`规则样本不命中对应规则：${notHit.join('、')} —— 规则或样本已漂移，规则静默失效`)
  }
  const orphanSamples = Object.keys(RULE_SAMPLES).filter((id) => !RULES.some((r) => r.id === id))
  if (orphanSamples.length > 0) {
    errors.push(`样本登记里有规则表里不存在的规则：${orphanSamples.join('、')}`)
  }

  return {
    ok: errors.length === 0,
    ruleCount: RULES.length,
    checked: RULES.length - missing.length - notHit.length,
    missing,
    notHit,
    errors,
  }
}

/**
 * 判断一行是不是注释行（注释里的命中只记 info，不算发现）。
 */
export function isCommentLine(lineText) {
  const trimmed = lineText.trim()
  if (trimmed === '') return true
  if (trimmed.startsWith('//')) return true
  if (trimmed.startsWith('#')) return true
  if (trimmed.startsWith('*')) return true
  if (trimmed.startsWith('/*')) return true
  if (trimmed.startsWith('<!--')) return true
  return false
}

/** 把字符串字面量挖掉，避免文档字符串里的示例触发命中。 */
function stripStringLiterals(lineText) {
  return lineText
    .replace(/'(?:\\.|[^'\\])*'/g, "''")
    .replace(/"(?:\\.|[^"\\])*"/g, '""')
}

/**
 * 这个命中是不是"明显的占位符"（示例值，不是真密钥）。
 * 只对 DP-02 生效，且词表刻意**保守** —— 宁可漏报，不要拿示例刷门。
 */
export function isPlaceholderValue(value) {
  const text = String(value ?? '').trim()
  if (text === '') return true
  if (PLACEHOLDER_EXACT.test(text)) return true
  if (PLACEHOLDER_PATTERN.test(text)) return true
  // 全是同一个字符（xxxx / aaaa）
  if (/^(.)\1{3,}$/.test(text)) return true
  return false
}

/** 从一行里抠出 DP-02 命中的那个值（用于占位符判定）。 */
function extractAssignedValue(raw) {
  const m = /\b(?:api[_-]?key|apikey|secret[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|access[_-]?token|auth[_-]?token|password|passwd|pwd)\s*[:=]\s*["']([^"']+)["']/i.exec(raw)
  return m === null ? null : m[1]
}

/**
 * 扫一个文件，返回命中列表。
 *
 * @param {{path:string, text:string, selfExclusions?:Array<{start:number,end:number,reason:string|null}>, excludeWholeFile?:boolean, excludeReason?:string}} file
 * @returns {Array<object>}
 */
export function scanFileForRules(file) {
  const hits = []
  const rows = toLines(file.text)
  // 缺陷1：降级按**文件类型**统一判，不按规则逐条判。
  const isDoc = isDocFile(file.path)
  const seenOnLine = new Set()

  // 缺陷2：自身规则定义文件 / 本门夹具区 —— 整段排除（但排除本身要被记账，见 runDangerousPatterns）。
  if (file.excludeWholeFile === true) return hits
  const exclusions = Array.isArray(file.selfExclusions) ? file.selfExclusions : []

  for (let i = 0; i < rows.length; i += 1) {
    const raw = rows[i]
    const number = i + 1
    const commented = isCommentLine(raw)

    // 落在排除区里的行不参与判定（夹具区）
    if (exclusions.some((r) => number >= r.start && number <= r.end)) continue

    for (const rule of RULES) {
      // raw 规则看得见字符串字面量；非 raw 规则剥掉字面量（少误报）
      const subject = rule.raw === true ? raw : stripStringLiterals(raw)

      // ★ 2026-11-20 修 F1：自定义检测器（与正则并列）。
      //   为什么需要：正则只覆盖「已知前缀」，未知厂商的密钥只能靠**值的形态/熵**判。
      //   detect 返回 null/undefined ⇒ 本行该规则不命中；返回 { note, snippet } ⇒ 算一条命中。
      if (typeof rule.detect === 'function') {
        const detectKey = `${rule.id}:${number}`
        if (!seenOnLine.has(detectKey)) {
          const detected = rule.detect(subject, { raw, commented })
          if (detected !== null && detected !== undefined) {
            seenOnLine.add(detectKey)
            hits.push({
              ruleId: rule.id,
              ruleTitle: rule.title,
              severity: isDoc ? 'warn' : rule.severity,
              why: rule.why,
              note: detected.note,
              path: file.path,
              line: number,
              evidence: raw.trim().slice(0, 200),
              snippet: String(detected.snippet ?? '').trim().slice(0, 120),
              commented,
              inDoc: isDoc,
            })
          }
        }
      }

      for (const pattern of rule.patterns) {
        const match = pattern.re.exec(subject)
        if (match === null) continue

        // 占位符过滤（只对 DP-02）
        if (rule.id === 'DP-02') {
          const value = extractAssignedValue(raw)
          if (value !== null && isPlaceholderValue(value)) continue
        }

        // 同一行同一条规则只报一条（多模式同时命中同一处不刷屏）
        const lineKey = `${rule.id}:${number}`
        if (seenOnLine.has(lineKey)) continue
        seenOnLine.add(lineKey)

        // 缺陷1：文档文件里的命中**一律**降为候选(warn)；代码文件**一律**维持 error。
        // 不按规则逐条判 —— 同是文档文件，所有规则的待遇必须一致。
        const severity = isDoc ? 'warn' : rule.severity
        hits.push({
          ruleId: rule.id,
          ruleTitle: rule.title,
          severity,
          why: rule.why,
          note: pattern.note,
          path: file.path,
          line: number,
          evidence: raw.trim().slice(0, 200),
          snippet: match[0].trim().slice(0, 120),
          commented,
          inDoc: isDoc,
        })
      }
    }
  }
  return hits
}

/**
 * 跑第③步危险模式门。
 *
 * @param {object} options
 * @param {string} options.root
 * @param {string[]} [options.includeExt] 只审这些扩展名
 * @param {string[]} [options.excludePathParts]
 * @param {boolean} [options.strict]
 * @returns {Promise<object>} 门报告
 */
export async function runDangerousPatterns(options = {}) {
  const root = options.root
  const report = createReport({
    gateId: 'dangerous-patterns',
    step: 3,
    title: '危险模式门（SQL 拼接 / 硬编码密钥 / 高熵密钥候选 / 日志泄密 / shell:true / eval / 关 TLS / 宽泛 CI 写权限）',
    root,
    command: 'node cli/dangerous-patterns.mjs <root> [--strict]',
  })

  // F4 对策：零规则评估必须被识别，而不是绿得莫名其妙。
  const rules = ruleCount()
  const patterns = totalPatternCount()
  if (rules === 0 || patterns === 0) {
    gap(report, `规则表加载失败（规则 ${rules} 条 / 模式 ${patterns} 个）—— 零规则评估，不判通过`)
    report.verdict = '⚠ MANUAL —— 转人工：规则表为空，零规则评估'
    report.status = 'MANUAL'
    report.exitCode = 3
    return report
  }
  note(report, `规则表已加载：${rules} 条规则 / ${patterns} 条模式`)

  // 门自身判据：规则表非空 + 每条规则都有可触发样本且真的能命中。
  // 这一步失败 ⇒ 门自己判不了 ⇒ MANUAL（不是"通过"）。
  const coverage = verifyRuleCoverage()
  if (!coverage.ok) {
    for (const e of coverage.errors) gap(report, `门自身判据失败：${e}`)
    report.verdict = '⚠ MANUAL —— 转人工：规则表自检失败，规则可能已静默失效'
    report.status = 'MANUAL'
    report.exitCode = 3
    return report
  }
  note(report, `规则表自检通过：${coverage.checked}/${coverage.ruleCount} 条规则各有可触发样本且命中`)

  const scanned = await scanWorkspace(root, {
    includeExt: options.includeExt,
    excludePathParts: options.excludePathParts,
  })
  report.coverage.scannable = scanned.files.length
  note(report, `扫描 ${scanned.files.length} 个可审文件（统计 ${JSON.stringify(scanned.stats)}）`)

  if (scanned.stats.truncated) {
    gap(report, '文件数超过上限被截断 —— 未审到的部分不在本门覆盖范围内')
  }

  let commentedHits = 0
  for (const rule of RULES) {
    // 每条规则都记一次"已审"：规则表加载了、扫过了，就是审过了。
    bumpRule(report, rule.id, scanned.files.length)
  }

  // 缺陷2：自身定义文件 / 本门夹具区 —— 排除，且**逐条可核**（进清单 + 进覆盖账跳过明细）。
  const exclusionCount = { wholeFile: 0, blocks: 0, rejected: 0 }

  for (const file of scanned.files) {
    // 解析这个文件里的自我声明
    const decl = parseSelfDeclarations(file.text)
    const fileExclusions = []
    let excludeWholeFile = false

    // 这个文件是不是在某个「门自身包」内？（决定声明能不能被采信）
    const gatePkgRoot = await findGatePackageRoot(file.absolute)

    if (decl.selfFile !== null) {
      const verdict = evaluateSelfDeclaration({ root, gatePkgRoot, filePath: file.path })
      if (verdict.accepted) {
        excludeWholeFile = true
        exclusionCount.wholeFile += 1
        const reason = decl.selfFile.reason ?? '（文件未写 reason）'
        line(report, 'skip', `排除整份文件：门自身的规则定义文件 / 本门测试夹具 —— 命中的是规则正则的字面定义文本或故意写的坏样本，不是被审代码的真缺陷（依据：文件内 esg:self-file 声明，第 ${decl.selfFile.line} 行；${verdict.reason}；声明理由：${reason}）`, { path: file.path, line: decl.selfFile.line })
        skipCoverage(report, file.path, `门自身的规则定义文件 / 本门测试夹具（esg:self-file 声明 @${decl.selfFile.line}）—— 声明理由：${reason}；采信依据：${verdict.reason}`)      } else {
        exclusionCount.rejected += 1
        line(report, 'info', `自我声明不予采信（${verdict.reason}）—— 该文件照常审查`, { path: file.path, line: decl.selfFile.line })
      }
    }

    // 整份已排除 ⇒ 区间声明不再单独记（否则重复记账）
    if (!excludeWholeFile) {
      for (const block of decl.blocks) {
        const verdict = evaluateSelfDeclaration({ root, gatePkgRoot, filePath: file.path })
        if (verdict.accepted) {
          fileExclusions.push({ start: block.start, end: block.end, reason: block.reason })
          exclusionCount.blocks += 1
          const reason = block.reason ?? '（未写 reason）'
          line(report, 'skip', `排除夹具区 ${block.start}-${block.end} 行：本门测试/自检的故意坏样本 —— 不是被审代码的真缺陷（依据：文件内 esg:self-begin/esg:self-end 区间声明；${verdict.reason}；声明理由：${reason}）`, { path: file.path, line: block.start })
          skipCoverage(report, `${file.path}:${block.start}-${block.end}`, `本门测试/自检夹具区（esg:self-begin/end 区间声明）—— 声明理由：${reason}；采信依据：${verdict.reason}`)
        } else {
          exclusionCount.rejected += 1
          line(report, 'info', `夹具区声明不予采信（${verdict.reason}）—— ${file.path}:${block.start}-${block.end} 照常审查`, { path: file.path, line: block.start })
        }
      }
    }

    if (decl.unclosed) {
      line(report, 'info', '存在未闭合的 esg:self-begin 区间 —— 保守处理：不排除任何内容', { path: file.path })
    }

    const hits = scanFileForRules({
      ...file,
      excludeWholeFile,
      selfExclusions: fileExclusions,
    })
    const realHits = hits.filter((h) => !h.commented)
    report.coverage.audited += 1

    if (excludeWholeFile) {
      // 整份被排除 ⇒ 覆盖账上它不是"已审"，是"被排除"
      report.coverage.audited -= 1
      line(report, 'skip', `未审（整份排除）：${file.path}`, { path: file.path })
      continue
    }

    if (realHits.length === 0) {
      if (hits.length > 0) {
        commentedHits += hits.length
        line(report, 'info', `命中 ${hits.length} 处但全在注释里 —— 不算发现（示例/文档）`, { path: file.path })
      } else {
        line(report, 'ok', '未命中危险模式', { path: file.path })
      }
      continue
    }

    for (const hit of realHits) {
      const finding = {
        ruleId: hit.ruleId,
        path: hit.path,
        line: hit.line,
        message: `${hit.ruleTitle}：${hit.why}（${hit.note}）`,
        evidence: hit.evidence,
        remediation: REMEDIATION[hit.ruleId] ?? '按该规则的人工处置口径修',
      }
      if (hit.severity === 'warn') {
        warn(report, finding)
        line(report, 'warn', `${hit.ruleTitle}：${hit.note}${hit.inDoc ? '（文档文件，降级为候选）' : ''}`, { path: hit.path, line: hit.line, ruleId: hit.ruleId })
      } else {
        fail(report, finding)
        line(report, 'fail', `${hit.ruleTitle}：${hit.note}`, { path: hit.path, line: hit.line, ruleId: hit.ruleId })
      }
    }
  }

  if (commentedHits > 0) {
    note(report, `另有 ${commentedHits} 处命中位于注释中，已排除（不算发现，但值得扫一眼：注释里的危险写法常是历史遗留）`)
  }

  // 缺陷2：排除清单的**汇总**也要写进报告（不许静默跳过）。
  if (exclusionCount.wholeFile > 0 || exclusionCount.blocks > 0 || exclusionCount.rejected > 0) {
    note(report, `自我声明排除汇总：整份排除 ${exclusionCount.wholeFile} 个文件、夹具区排除 ${exclusionCount.blocks} 处、不予采信 ${exclusionCount.rejected} 处 —— 逐条见下方清单与覆盖账「跳过明细」`)
  }
  note(report, `自我声明采信范围：只有位于「运行中的门自身包」内（按本门真实文件 realpath + SHA-256 双重锚定，扫描范围内自称含门身份令牌的文件一律不认）、且落在被扫根 ${root} 范围内的声明才被采信；门外的声明一律不予采信并照常审查`)

  // 覆盖账补齐：被排除的文件**不在 scannable 里**（scannable = 实际扫过的文件数），
  // 所以它们不是"跳过"，是"本门没扫"。记在未评估项里，不污染覆盖账。
  const excluded = scanned.stats.visited - scanned.files.length
  if (excluded > 0) {
    gap(report, `${excluded} 个访问到的文件没扫（非文本扩展名 ${scanned.stats.skippedExtension}、超限 ${scanned.stats.skippedLarge}、二进制 ${scanned.stats.skippedBinary}、路径排除 ${scanned.stats.skippedPath}、符号链接 ${scanned.stats.skippedSymlink}）`)
  }
  gap(report, `另有 ${scanned.stats.ignoredDirs} 个目录被忽略（VCS / 依赖 / 构建产物 / 缓存）—— 里面的代码不在本门覆盖范围内`)

  // 未评估项 —— 明写本门**不**覆盖什么（不许夸大）。
  gap(report, '**无数据流分析**：本门是词法/正则层，Semgrep taint 能跟的"用户输入 → 危险汇聚点"本门跟不了 ⇒ 会漏')
  gap(report, '越权 / 租户隔离 —— §②第③步标注的"工具最弱区"，本门**明确不覆盖**')
  gap(report, '依赖漏洞（第三方 CVE）—— 用 DSH 内置 `dep_vuln_scan`（= osv-scanner），不归本门')
  gap(report, '密钥的历史泄漏（已提交的旧 key 是否还在 git 历史里）—— 本门只扫工作区当前内容')
  gap(report, '路径遍历 / 危险反序列化 / SSRF / XSS —— 不在本门八类规则内，未评估')

  finalize(report, { strict: options.strict === true })
  return report
}

/** 各规则的人工处置口径（进报告的 remediation 字段）。 */
export const REMEDIATION = Object.freeze({
  'DP-01': '用参数化查询 / 预编译语句；拼接一律改成占位符绑定',
  'DP-02': '移到环境变量或密钥管理服务；已提交过的 key 必须轮换（删掉不算数）',
  'DP-03': '打印前脱敏（token 只打印前后 4 位 / 打印哈希）；别把整个 req/body 打出来',
  'DP-04': '去掉 shell:true，直接传参数数组；确实需要 shell 时自己转义并说明理由',
  'DP-05': '去掉 eval；动态取值用显式映射表或 JSON.parse + 白名单校验',
  'DP-06': '恢复证书校验；自签证书走 CA 信任链，不要靠关校验绕过',
  'DP-07': '按最小权限收敛 permissions；去掉 id-token:write / contents:write 等不需要的',
  'DP-08': '先确认它是不是密钥（哈希 / base64 数据 / UUID 不是）；确认是 ⇒ 按 DP-02 处置：移到环境变量或密钥管理服务，已提交的必须轮换',
})
