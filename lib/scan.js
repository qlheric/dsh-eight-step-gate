/**
 * scan —— 只读工作区扫描（零依赖）。
 *
 * 抄 dsh-code-atlas 的口径：
 *   · 目录级忽略：VCS / 依赖 / 构建产物 / 缓存
 *   · 文件级忽略：超过 maxFileBytes、含 NUL 字节（判二进制）
 *   · 路径一律 **POSIX 相对路径**（跨平台一致，file:line 结论可复现）
 *   · **只读**：不写任何文件、不跟符号链接（junction/软链能把扫描带出工作区）
 *
 * 与 dsh-code-atlas 的差别：本门只要"能审的文本文件"，不做语法解析，
 * 所以不需要 tree-sitter；**解析器不是单点**这条纪律在这里体现为
 * "识别不出来的扩展名 → 跳过并记账，不瞎猜语法"。
 */

import { createHash } from 'node:crypto'
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** 目录级忽略表。 */
export const IGNORED_DIRS = new Set([
  '.git', '.hg', '.svn',
  'node_modules', 'bower_components', 'jspm_packages',
  'dist', 'build', 'out', 'output', 'coverage', '.nyc_output',
  '.next', '.nuxt', '.svelte-kit', '.output', '.turbo', '.parcel-cache',
  '.venv', 'venv', 'env', '__pycache__', '.mypy_cache', '.pytest_cache', '.ruff_cache', '.tox',
  'target', 'vendor', '.gradle', '.idea', '.vscode', '.cache', 'tmp', 'temp',
  '.dsh-eight-step-gate', '.DS_Store',
])

/** 点目录白名单：这些是"正经源码目录"，不是工具缓存。 */
export const DOT_DIR_ALLOWLIST = new Set(['.github', '.gitlab'])

/** 可审的扩展名（文本）。识别不出来的 ⇒ 跳过并记账，不瞎猜。 */
export const TEXT_EXTENSIONS = new Set([
  '.js', '.mjs', '.cjs', '.jsx', '.ts', '.mts', '.cts', '.tsx',
  '.py', '.pyi', '.go', '.rs', '.java', '.kt', '.kts', '.scala',
  '.c', '.h', '.cc', '.cpp', '.cxx', '.hpp', '.hh', '.cs', '.rb', '.php',
  '.sh', '.bash', '.zsh', '.ps1', '.sql',
  '.json', '.yml', '.yaml', '.toml', '.ini', '.cfg', '.conf',
  '.md', '.txt', '.env', '.properties', '.tf', '.tfvars',
])

/** 二进制判据：文本里出现 NUL 字节就不是文本。 */
const NUL_MARKER = String.fromCharCode(0)

/** 永远不审的路径片段（测试夹具 / 快照 / 契约生成物，审了只会出噪声）。 */
export const ALWAYS_SKIP_PATH_PARTS = new Set([
  'node_modules', 'dist', 'build', 'coverage', '__snapshots__',
])

/** POSIX 化相对路径。 */
export function toPosix(relativePath) {
  return relativePath.split('\\').join('/').split(path.sep).join('/')
}

/**
 * 按路径段精确匹配排除规则，避免 `build`/`dist`/`coverage` 子串误伤
 * `src/builder.js`、`src/redistribute.js`、`src/coverage.js` 等真实源码。
 *   - 单段规则（不含 `/`）：仅当某个路径段完全等于该段时命中；
 *   - 多段规则（含 `/`）：仅按 `/` 段边界连续匹配。
 */
export function matchesExcludedPathPart(posixRel, excludeParts) {
  const rel = toPosix(String(posixRel ?? '')).replace(/^\/+|\/+$/g, '')
  if (rel === '') return false
  const segments = rel.split('/')
  for (const rawPart of excludeParts ?? []) {
    const part = toPosix(String(rawPart ?? '')).replace(/^\/+|\/+$/g, '')
    if (part === '') continue
    if (part.includes('/')) {
      if (rel === part || rel.startsWith(`${part}/`) || rel.endsWith(`/${part}`) || rel.includes(`/${part}/`)) {
        return true
      }
    } else if (segments.includes(part)) {
      return true
    }
  }
  return false
}

/** 该不该跳过这个目录。 */
export function shouldSkipDirectory(name) {
  if (IGNORED_DIRS.has(name)) return true
  if (name.startsWith('.') && !DOT_DIR_ALLOWLIST.has(name)) return true
  return false
}

/**
 * 扫一个根目录，返回可审文件清单。
 *
 * @param {string} root 绝对路径
 * @param {object} [options]
 * @param {number} [options.maxFiles=20000]
 * @param {number} [options.maxFileBytes=512*1024]
 * @param {string[]} [options.includeExt] 只审这些扩展名（省略则用 TEXT_EXTENSIONS）
 * @param {string[]} [options.excludePathParts] 额外排除的路径片段
 * @returns {Promise<{root:string, files:Array<{path:string, absolute:string, bytes:number, lines:number, text:string}>, stats:object}>}
 */
export async function scanWorkspace(root, options = {}) {
  // ★ 2026-11-20：支持「只审这些文件」（diff 范围）。
  //   收口命令/自动触发只该审**这次改动**涉及的文件，不该把整个仓再扫一遍。
  //   显式递归入口只有一个 ⇒ 各门只要把 options.onlyPaths 透传下来就都支持了。
  if (Array.isArray(options.onlyPaths)) {
    return scanSpecificFiles(root, options.onlyPaths, options)
  }

  const maxFiles = options.maxFiles ?? 20_000
  const maxFileBytes = options.maxFileBytes ?? 512 * 1024
  const includeExt = options.includeExt ? new Set(options.includeExt.map((e) => e.toLowerCase())) : TEXT_EXTENSIONS
  const excludeParts = new Set([...ALWAYS_SKIP_PATH_PARTS, ...(options.excludePathParts ?? [])])

  const files = []
  const stats = {
    visited: 0,
    ignoredDirs: 0,
    skippedExtension: 0,
    skippedLarge: 0,
    skippedBinary: 0,
    skippedSymlink: 0,
    skippedPath: 0,
    truncated: false,
  }
  const queue = ['']

  while (queue.length > 0) {
    const relativeDir = queue.shift()
    const absoluteDir = relativeDir === '' ? root : path.join(root, relativeDir)
    let entries
    try {
      entries = await readdir(absoluteDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const relative = relativeDir === '' ? entry.name : `${relativeDir}/${entry.name}`
      if (entry.isSymbolicLink()) {
        stats.skippedSymlink += 1
        continue
      }
      if (entry.isDirectory()) {
        if (shouldSkipDirectory(entry.name)) {
          stats.ignoredDirs += 1
          continue
        }
        queue.push(relative)
        continue
      }
      if (!entry.isFile()) continue
      stats.visited += 1

      if (matchesExcludedPathPart(relative, excludeParts)) {
        stats.skippedPath += 1
        continue
      }
      const ext = path.extname(entry.name).toLowerCase()
      if (!includeExt.has(ext)) {
        stats.skippedExtension += 1
        continue
      }
      if (files.length >= maxFiles) {
        stats.truncated = true
        continue
      }
      const absolute = path.join(root, relative)
      let info
      try {
        info = await stat(absolute)
      } catch {
        continue
      }
      if (info.size > maxFileBytes) {
        stats.skippedLarge += 1
        continue
      }
      let text
      try {
        text = await readFile(absolute, 'utf8')
      } catch {
        continue
      }
      if (text.includes(NUL_MARKER)) {
        stats.skippedBinary += 1
        continue
      }
      files.push({
        path: toPosix(relative),
        absolute,
        bytes: info.size,
        lines: text === '' ? 0 : text.split('\n').length,
        text,
      })
    }
  }
  files.sort((a, b) => a.path.localeCompare(b.path))
  return { root, files, stats }
}

/**
 * 只扫**指定的那批文件**（diff 范围用）。
 *
 * 与 `scanWorkspace` 的区别：不递归、不遍历目录，直接按给定相对路径逐个读。
 * 忽略口径保持一致（扩展名 / 大小 / 二进制 / 排除片段），并同样**只读、不跟符号链接**。
 *
 * **fail-closed**：路径含 `..`（想逃出根）⇒ 跳过并记账，不读。
 *
 * @param {string} root 绝对路径
 * @param {string[]} relativePaths POSIX 相对路径清单
 * @param {object} [options] 与 scanWorkspace 同名选项（maxFileBytes / excludePathParts / includeExt）
 * @returns {Promise<{root:string, files:Array<object>, stats:object}>}
 */
export async function scanSpecificFiles(root, relativePaths, options = {}) {
  const maxFileBytes = options.maxFileBytes ?? 512 * 1024
  const includeExt = options.includeExt ? new Set(options.includeExt.map((e) => e.toLowerCase())) : TEXT_EXTENSIONS
  const excludeParts = new Set([...ALWAYS_SKIP_PATH_PARTS, ...(options.excludePathParts ?? [])])

  const files = []
  const stats = {
    visited: 0,
    ignoredDirs: 0,
    skippedExtension: 0,
    skippedLarge: 0,
    skippedBinary: 0,
    skippedSymlink: 0,
    skippedPath: 0,
    truncated: false,
  }

  const seen = new Set()
  for (const raw of relativePaths ?? []) {
    const rel = toPosix(String(raw ?? '')).replace(/^\.\//, '')
    if (rel === '') { stats.skippedPath += 1; continue }
    if (seen.has(rel)) continue
    seen.add(rel)
    // 路径逃逸守卫（`../x` 之类）—— 只读工具也不许读到根外
    if (rel.split('/').includes('..')) { stats.skippedPath += 1; continue }
    if (matchesExcludedPathPart(rel, excludeParts)) { stats.skippedPath += 1; continue }

    const ext = path.extname(rel).toLowerCase()
    if (!includeExt.has(ext)) { stats.skippedExtension += 1; continue }

    const absolute = path.join(root, ...rel.split('/'))
    stats.visited += 1
    try {
      const info = await lstat(absolute)
      if (info.isSymbolicLink()) { stats.skippedSymlink += 1; continue }
      if (!info.isFile()) { stats.skippedPath += 1; continue }
      if (info.size > maxFileBytes) { stats.skippedLarge += 1; continue }
      const buffer = await readFile(absolute)
      if (buffer.includes(0)) { stats.skippedBinary += 1; continue }
      const text = buffer.toString('utf8')
      files.push({
        path: rel,
        absolute,
        bytes: info.size,
        lines: text === '' ? 0 : text.split('\n').length,
        text,
      })
    } catch {
      // 文件不存在（被删）/ 无权限 ⇒ 记账跳过；删除文件的存在性由 diff 层单独报
      stats.skippedPath += 1
    }
  }

  files.sort((a, b) => a.path.localeCompare(b.path))
  return { root, files, stats }
}

/** 把一段文本切成带行号的行数组（1 基）。 */
export function toLines(text) {
  return text.split('\n')
}

// ── 自我声明标记（esg:self-*）───────────────────────────────────────────────
//
// 门要能扫自己，就得能分清「门的定义与夹具」和「被审代码的真缺陷」。
// 标记由**文件自己写**，门只负责在合法范围内采信并逐条记账。
//
// 标记必须**独占一行**（允许带注释前缀）—— 文档里提到标记名不算声明，
// 否则说明文字会被当成声明，把真问题也排除掉。
//
//   `esg:self-file`                   整份文件是门的定义文件（规则表源码）
//   `esg:self-begin reason=…` … `esg:self-end`
//                                     圈出一段故意写的坏样本夹具
//
// 采信边界见 lib/dangerous-patterns.js 的 evaluateSelfDeclaration 说明。

export const SELF_FILE_MARKER = 'esg:self-file'
export const SELF_BEGIN_MARKER = 'esg:self-begin'
export const SELF_END_MARKER = 'esg:self-end'

/**
 * 标记必须独占一行：可选注释前缀 + 空白 + 标记名 + （可选 reason=…）+ 行尾。
 *
 * 尾部**不允许**再跟别的散文 —— 否则「说明：…esg:self-file…」这类散文会被当成声明，
 * 把真问题也排除掉（这正是硬约束要防的事）。
 */
const SELF_FILE_RE = /^\s*(?:\/\/|#|\*|<!--|\/\*)?\s*esg:self-file\b\s*(?:reason\s*=\s*(\S.*?))?\s*$/
const SELF_BEGIN_RE = /^\s*(?:\/\/|#|\*|<!--|\/\*)?\s*esg:self-begin\b\s*(?:reason\s*=\s*(\S.*?))?\s*$/
const SELF_END_RE = /^\s*(?:\/\/|#|\*|<!--|\/\*)?\s*esg:self-end\s*$/

/** 从一行文本里抽出 `reason=…` 参数（没有就返回 null）。 */
export function extractReason(lineText) {
  const m = /\breason\s*=\s*(.+?)\s*$/.exec(String(lineText ?? ''))
  return m === null ? null : m[1].trim()
}

/**
 * 解析一个文件里的自我声明标记。
 *
 * @param {string} text 文件内容
 * @returns {{selfFile: {reason: string|null, line: number}|null, blocks: Array<{start:number,end:number,reason:string|null,startLine:number,endLine:number}>}}
 */
export function parseSelfDeclarations(text) {
  const rows = toLines(text)
  let selfFile = null
  const blocks = []
  let open = null

  for (let i = 0; i < rows.length; i += 1) {
    const raw = rows[i]
    const number = i + 1

    if (selfFile === null) {
      const m = SELF_FILE_RE.exec(raw)
      if (m !== null) {
        selfFile = { reason: m[1] ?? null, line: number }
        continue
      }
    }

    const beginMatch = SELF_BEGIN_RE.exec(raw)
    if (beginMatch !== null) {
      if (open === null) {
        open = { start: number, reason: beginMatch[1] ?? null }
      }
      continue
    }

    if (SELF_END_RE.test(raw)) {
      if (open !== null) {
        blocks.push({ start: open.start, end: number, reason: open.reason, startLine: open.start, endLine: number })
        open = null
      }
      continue
    }
  }

  // 未闭合的区间：保守处理 —— 视为"未生效"，不排除任何内容。
  return { selfFile, blocks, unclosed: open !== null }
}

/**
 * 本门规则定义文件的相对位置（用于识别"门自身的包"）。
 *
 * ⚠️ 这是**相对本门包根**的路径，不是"扫描范围内哪个文件像规则定义文件"的探针 ——
 * 探针式判定正是绕过漏洞的成因。
 */
export const GATE_RULE_FILE_REL = 'lib/dangerous-patterns.js'

/**
 * 门身份令牌：写在门自身的规则定义文件里。
 *
 * ⚠️ **它不再是「谁在扫描根里」的身份判据** —— 公开字符串任何人都能写，
 * 写它只能说明"这份文件自称是门规则定义"，**不能**说明"它就是本门"。
 * 真正的身份判据是下面的**运行时硬锚点**（`getGateAnchor()`）。
 *
 * 保留这个导出只是为了让文档/测试能引用它，**门自身包判定不再读它**。
 */
export const GATE_IDENTITY_TOKEN = 'esg:gate-identity:dangerous-patterns'

// ── 门自身包的**运行时硬锚点**（绕过漏洞的真正修复点）────────────────────────
//
// ## 漏洞（真绕过，非推测）
//
// 原 `findGatePackageRoot` 的判据只有两条：
//   ① 文件系统上存在 `D/lib/dangerous-patterns.js` 且**内容含公开令牌**
//      `esg:gate-identity:dangerous-patterns`；
//   ② D 落在被扫根内。
//
// 两条都缺一个**硬锚点**：「这个包必须真的是**运行中的门自己**所在的包」。
// 于是攻击者只要在被扫根里造一个同名文件、塞一行公开令牌，
// 整个被扫根就被认成「门自身包」⇒ 所有 `esg:self-file` / `esg:self-begin` 声明
// 全被采信 ⇒ **真硬编码密钥被整份排除 ⇒ 门判 GREEN（exit 0），真问题漏过**。
//
// ## 修法（硬锚点）
//
// 门自身包 = **运行中的门自己的包**，由三个运行时才拿得到的东西绑死：
//
//   A. **真实路径**：`import.meta.url` ⇒ 本门 `lib/dangerous-patterns.js` 的绝对路径。
//      再取 `realpath` ⇒ 软链/junction 也骗不过（realpath 后仍是同一个文件身份）。
//   B. **文件内容摘要**：对本门 `lib/dangerous-patterns.js` 的**真实内容**算 SHA-256。
//      攻击者可以复制令牌、可以复制整个文件，但**摘要对不上**（除非逐字节复制本门源码 ——
//      那时它就是本门，不算绕过）。
//   C. **模块图身份 + 有界包根**：本门 `lib/scan.js` 与 `lib/dangerous-patterns.js`
//      必须**同属一个 `lib/` 目录**（模块图身份），且包根 = 该目录的上一级（**有界**）。
//      ⚠️ 不能向上找 package.json —— 那会一路爬到工作区根（工作区根等），
//      把整个工作区都变成「门自身包」⇒ 又是一个绕过口子。
//
// 三者合起来 ⇒ **判据：攻击者在扫描根里造任何文件都不能让门采信它的声明。**
//
// 关键的实现手法：**锚点摘要不是文件内容里的一段公开字符串**，而是本门在**运行时**
// 从**自己的真实文件**算出来的值 —— 攻击者无法预先知道，也无法伪造。
//
// ## 兼容性与 fail-closed
//
//   · 源码检出 / tarball 装法 / node_modules 装法：**都认**（走 realpath，不看绝对路径长相）。
//   · 本门源码被改动后摘要会变 —— 但摘要只用于**比对同一个真实文件**，
//     门扫自己时比的就是自己 ⇒ 永远自洽（不会出现"改一行就扫不了自己"）。
//   · 若锚点文件缺失/不可读 ⇒ `findGatePackageRoot` 一律返回 null ⇒
//     **所有自我声明一律不予采信**（fail-closed：宁可漏排除，不可漏真问题）。

/**
 * 本门 `lib/scan.js` 自己的真实绝对路径（realpath）。
 * @returns {Promise<string|null>}
 */
let scanModuleRealPathPromise = null
async function scanModuleRealPath() {
  if (scanModuleRealPathPromise === null) {
    scanModuleRealPathPromise = (async () => {
      try {
        return await realpath(fileURLToPath(import.meta.url))
      } catch {
        return null
      }
    })()
  }
  return scanModuleRealPathPromise
}

/**
 * 本门 `lib/dangerous-patterns.js` 的真实绝对路径（realpath）。
 * @returns {Promise<string|null>}
 */
let ruleModuleRealPathPromise = null
async function ruleModuleRealPath() {
  if (ruleModuleRealPathPromise === null) {
    ruleModuleRealPathPromise = (async () => {
      try {
        return await realpath(path.join(path.dirname(fileURLToPath(import.meta.url)), 'dangerous-patterns.js'))
      } catch {
        return null
      }
    })()
  }
  return ruleModuleRealPathPromise
}

/**
 * 本门规则定义文件的**运行时内容摘要**（SHA-256）。
 *
 * 这是「运行时才产生的常量」：它不是写在源码里的公开字符串，攻击者**无法预先知道**。
 * @returns {Promise<string|null>}
 */
let ruleModuleDigestPromise = null
async function ruleModuleDigest() {
  if (ruleModuleDigestPromise === null) {
    ruleModuleDigestPromise = (async () => {
      try {
        const p = await ruleModuleRealPath()
        if (p === null) return null
        const text = await readFile(p, 'utf8')
        return createHash('sha256').update(text, 'utf8').digest('hex')
      } catch {
        return null
      }
    })()
  }
  return ruleModuleDigestPromise
}

/**
 * 本门**规则定义文件所在目录的上一级** = 本门包根（由 `GATE_RULE_FILE_REL` 决定）。
 *
 * ⚠️ **不向上找 package.json**：那会一路爬到工作区根（工作区根等），
 * 把整个工作区都变成「门自身包」⇒ 又是一个绕过口子。
 * 包根必须**有界**：规则定义文件在 `<pkg>/lib/dangerous-patterns.js` ⇒ 包根 = `<pkg>`，不多不少。
 *
 * @param {string} ruleReal 本门规则定义文件的 realpath
 * @returns {string} 包根绝对路径
 */
function boundedPackageRootOf(ruleReal) {
  // <pkg>/lib/dangerous-patterns.js → <pkg>/lib → <pkg>
  return path.resolve(path.dirname(path.dirname(ruleReal)))
}

/**
 * 门自身包的**身份锚点**（一次性算出并缓存）。
 *
 * @typedef {object} GateAnchor
 * @property {string|null} packageRoot 本门真实包根（绝对路径）
 * @property {string|null} ruleFileRealPath 本门 `lib/dangerous-patterns.js` 的 realpath
 * @property {string|null} ruleFileDigest 本门规则定义文件的 SHA-256
 * @property {string|null} scanFileRealPath 本门 `lib/scan.js` 的 realpath
 * @property {boolean} hasManifest 包根下是否有 package.json（仅记账，不作判据）
 * @property {boolean} valid 锚点是否齐备（齐备才允许采信自我声明）
 */

/** @type {Promise<GateAnchor>|null} */
let gateAnchorPromise = null

/**
 * 算出（并缓存）本门的身份锚点。
 *
 * @returns {Promise<GateAnchor>}
 */
export function getGateAnchor() {
  if (gateAnchorPromise === null) {
    gateAnchorPromise = (async () => {
      const scanReal = await scanModuleRealPath()
      const ruleReal = await ruleModuleRealPath()
      const digest = await ruleModuleDigest()

      if (scanReal === null || ruleReal === null || digest === null) {
        return {
          packageRoot: null,
          ruleFileRealPath: null,
          ruleFileDigest: null,
          scanFileRealPath: scanReal,
          hasManifest: false,
          valid: false,
        }
      }

      // 模块图身份：scan.js 与 dangerous-patterns.js 必须同属一个 lib/ 目录
      const samePackage = path.dirname(scanReal) === path.dirname(ruleReal)

      // 包根（有界，见 boundedPackageRootOf）
      const packageRoot = boundedPackageRootOf(ruleReal)

      // package.json 只记账，不作判据
      let hasManifest = false
      try {
        const info = await stat(path.join(packageRoot, 'package.json'))
        hasManifest = info.isFile()
      } catch {
        hasManifest = false
      }

      return {
        packageRoot,
        ruleFileRealPath: ruleReal,
        ruleFileDigest: digest,
        scanFileRealPath: scanReal,
        hasManifest,
        valid: samePackage,
      }
    })()
  }
  return gateAnchorPromise
}

/**
 * 某个候选的规则定义文件是不是**本门正在运行的那一份**。
 *
 * 双重比对，缺一不可：
 *   ① **文件身份**（realpath 相同）—— 攻击者造的新文件路径不同 ⇒ 失败；
 *   ② **内容摘要**（SHA-256 相同）—— 即便路径被算成同一个（软链/junction）也失败。
 *
 * @param {string} candidateRuleFile 候选规则定义文件的绝对路径
 * @param {GateAnchor} anchor 门自身锚点
 * @returns {Promise<boolean>}
 */
async function isRunningGateRuleFile(candidateRuleFile, anchor) {
  if (!anchor.valid) return false
  if (anchor.ruleFileRealPath === null) return false

  let candidateReal
  try {
    candidateReal = await realpath(candidateRuleFile)
  } catch {
    return false
  }
  // ① 文件身份
  if (path.resolve(candidateReal) !== path.resolve(anchor.ruleFileRealPath)) return false

  // ② 内容摘要
  if (anchor.ruleFileDigest === null) return false
  try {
    const text = await readFile(candidateReal, 'utf8')
    const digest = createHash('sha256').update(text, 'utf8').digest('hex')
    return digest === anchor.ruleFileDigest
  } catch {
    return false
  }
}

/** 文件级缓存：同一个文件不重复 realpath。 */
const gateRootCache = new Map()

/**
 * 找出一个文件**所在的最内层「门自身包根目录」**。
 *
 * 判据（**绑定到运行中的门自己的真实位置**，不认"扫描范围内任何自称是门包的目录"）：
 *   1. 先算出本门运行时锚点（`getGateAnchor()`）：
 *      本门 `lib/scan.js` 与 `lib/dangerous-patterns.js` 的 **realpath**、
 *      本门规则定义文件的 **SHA-256**、以及**有界**的包根 `<pkg>`。
 *   2. 目标文件的 realpath 必须落在 `<pkg>` 的 realpath 之内。
 *   3. 复核：`<pkg>/lib/dangerous-patterns.js` 必须**就是本门正在运行的那一份**
 *      （realpath 相同 **且** SHA-256 相同）—— 文件身份 + 内容身份双重比对。
 *
 * ⇒ 攻击者在被扫根里造 `lib/dangerous-patterns.js` + 塞公开令牌：
 *   那是**另一个文件**（realpath 不同、摘要不同）⇒ **不认** ⇒ 声明一律不予采信。
 * ⇒ 攻击者把 `lib` 做成指向真门的 junction：目标文件的 realpath 会解析到真门外头
 *   ⇒ 也不在 `<pkg>` 内 ⇒ **不认**。
 *
 * **fail-closed**：锚点不可用（本门文件缺失/不可读）⇒ 一律返回 null ⇒ 所有声明不予采信。
 *
 * @param {string} absoluteFilePath 文件绝对路径
 * @returns {Promise<string|null>} 包根目录；不在门自身包内则返回 null
 */
export async function findGatePackageRoot(absoluteFilePath) {
  const anchor = await getGateAnchor()
  if (!anchor.valid || anchor.packageRoot === null) {
    // 锚点不齐 ⇒ 不认任何门自身包（fail-closed）
    return null
  }

  const key = path.resolve(absoluteFilePath)
  if (gateRootCache.has(key)) return gateRootCache.get(key)

  let packageRoot = null
  try {
    const pkgReal = await realpath(anchor.packageRoot)
    const fileReal = await realpath(key)

    // ① 目标文件必须在门自身包内（realpath 口径）
    if (isInsideRoot(pkgReal, fileReal)) {
      // ② 复核：该包里的规则定义文件必须**就是本门正在运行的那一份**
      const ruleInPkg = path.join(pkgReal, ...GATE_RULE_FILE_REL.split('/'))
      if (await isRunningGateRuleFile(ruleInPkg, anchor)) {
        packageRoot = pkgReal
      }
    }
  } catch {
    packageRoot = null
  }
  gateRootCache.set(key, packageRoot)
  return packageRoot
}

/**
 * 判断 candidate 是否是 root 本身或 root 的后代（在 root 之内）。
 *
 * @param {string} root 被扫根目录
 * @param {string} candidate 候选路径
 * @returns {boolean}
 */
export function isInsideRoot(root, candidate) {
  if (typeof root !== 'string' || root === '' || typeof candidate !== 'string' || candidate === '') return false
  const rel = path.relative(path.resolve(root), path.resolve(candidate))
  if (rel === '') return true
  return !rel.startsWith('..') && !path.isAbsolute(rel)
}

// ── 自我声明的**采信范围**（六道门共用，2026-11-20 从 dangerous-patterns 抽出来）──

/**
 * 本门自身的包根目录（`lib/` 的上一级）。
 *
 * 用 `import.meta.url` 定位 ⇒ 源码检出与 tarball 装法都认，**不硬编码绝对路径**。
 *
 * 为什么放在 scan.js：自我声明（`esg:self-file` / `esg:self-begin…end`）是**六道门共用**的
 * 「夹具排除」机制，采信判据必须只有一份 —— 各门自己实现一份，迟早出现
 * "危险模式门不认、断言探针认"这种口径分裂（更糟的是某一份实现退回"含令牌就信"的老漏洞）。
 */
export const GATE_PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

/**
 * 判断某个自我声明**是否可被采信**。
 *
 * 采信条件（**硬锚点**）：**声明所在文件**位于**运行中的门自己**的包内
 * （见 `findGatePackageRoot` —— 比对的是本门真实文件的 realpath + SHA-256，
 * 不是"扫描范围内任何自称是门包的目录"），且该包落在被扫根目录范围内。
 *
 * ⚠️ **绕过漏洞已堵**：原判据只有「有 `lib/dangerous-patterns.js` 且含公开令牌」
 * +「在被扫根内」⇒ 攻击者在被扫根里造同名文件塞一行公开令牌，整个根就被当成
 * 「门自身包」⇒ 所有 `esg:self-file` 被采信 ⇒ **真密钥被整份排除 ⇒ 判 GREEN**。
 * 现在采信绑定到**本门运行时锚点**（真实路径 + 内容摘要）⇒ 攻击者造什么文件都不认。
 *
 * 门外的自我声明（别人项目里写 `esg:self-file` 想骗过门）**一律不予采信** ——
 * 照常审查，并在报告里明写"不予采信"。这条是"排除逻辑不许把真问题也排除掉"的落点。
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
 * 把一份文件按自我声明处理成"实际送审的文本 + 记账条目"（六门共用的统一入口）。
 *
 * 返回 `excludeWholeFile: true` ⇒ 整份排除（调用方应记账后跳过）；
 * 否则 `text` 是**已把区间内行清空**的文本（行号不错位）。
 *
 * **fail-closed**：锚点不可用 / 声明不被采信 ⇒ 原样送审，不改一个字。
 *
 * @param {{root: string, filePath: string, absolutePath: string, text: string}} input
 * @returns {Promise<{
 *   text: string,
 *   excludeWholeFile: boolean,
 *   wholeFileReason: string|null,
 *   blocks: Array<{start:number, end:number, reason:string|null, evidence:string}>,
 *   rejected: {reason: string}|null,
 * }>}
 */
export async function applySelfDeclarations(input) {
  const { root, filePath, absolutePath, text } = input
  const decl = parseSelfDeclarations(text)
  const untouched = { text, excludeWholeFile: false, wholeFileReason: null, blocks: [], rejected: null }

  if (decl.selfFile === null && decl.blocks.length === 0) return untouched

  let gatePkgRoot = null
  try {
    gatePkgRoot = await findGatePackageRoot(absolutePath)
  } catch {
    gatePkgRoot = null
  }
  const verdict = evaluateSelfDeclaration({ root, gatePkgRoot, filePath })
  if (!verdict.accepted) {
    return { ...untouched, rejected: { reason: verdict.reason } }
  }

  if (decl.selfFile !== null) {
    return {
      ...untouched,
      excludeWholeFile: true,
      wholeFileReason: `${decl.selfFile.reason ?? '(未写理由)'}（第 ${decl.selfFile.line} 行 esg:self-file；${verdict.reason}）`,
    }
  }

  // 区间排除：把区间内行清空，**行号保留**
  const rows = toLines(text)
  const blocks = []
  for (const b of decl.blocks) {
    const start = Math.max(1, Number(b.start))
    const end = Math.min(rows.length, Number(b.end))
    for (let n = start; n <= end; n += 1) rows[n - 1] = ''
    blocks.push({
      start,
      end,
      reason: b.reason ?? null,
      evidence: `${filePath}:${start}-${end}（${b.reason ?? '未写理由'}；${verdict.reason}）`,
    })
  }
  return { ...untouched, text: rows.join('\n'), blocks }
}
