/**
 * host-contract-check —— 宿主演进契约的**静态门**。
 *
 * 存在理由（2026-11-20 真事故）：
 *   我们的插件把 `agent.inject([{type:'text',text}])` 写进会话，
 *   宿主把它原样落成 `agent/inbox/spliced.inserted: [[{…}]]`，
 *   而会话格式要求 `inserted` 每个成员都是**消息对象**
 *   ⇒ **一条不合规，整个会话永久打不开**（`stored log is corrupt`）。
 *   而且当时 223 条测试全绿 —— 因为测试断言的是"我传出去的块数组"，不是"宿主期望的消息"。
 *
 * 所以这道门查两件事：
 *   A. **写会话的调用形态**（inject / followup 的实参）——不许是数组、不许是块形状
 *   B. **source.kind 形制** ——不许裸 `'plugin'`（退役形制）、不许再带 `plugin` 字段
 *
 * 口径纪律（与其它门一致）：
 *   · **确定性判据判红**；"这个 inject 调用有没有做形状自检"属候选（warn）
 *   · 每道门自带 `--self-test`：注入坏样本必须 exit 2
 *   · **只读**：不修改被扫目录
 */

import { readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { applySelfDeclarations } from './scan.js'

/** 本门规则表（id → 判据说明）。 */
export const HOST_CONTRACT_RULE_IDS = Object.freeze(['HC-01', 'HC-02', 'HC-03', 'HC-04', 'HC-05'])

export const RULE_TITLES = Object.freeze({
  'HC-01': 'agent.inject / followup 传数组字面量（会写出 inserted:[[…]]，会话永久打不开）',
  'HC-02': 'source.kind 是裸 plugin（退役形制，须为 plugin:<名字>）',
  'HC-03': 'source 仍带 plugin 字段（新形制已把它并进 kind）',
  'HC-04': '消息缺 role/id/content 之一（不满足 UserMessage 契约）',
  'HC-05': '写会话前没有形状自检（候选，不改变红绿）',
})

/**
 * 「会写会话」的调用接收者。
 *
 * ⚠️ 关键区分（第一版就在这里假红一片）：Cordis 的 `ctx.inject([...], cb)` 是**依赖注入**，
 * 与写会话毫无关系（`ctx` / `root` / `this.ctx` 都是 Cordis）。真正写会话的只有
 * **agent / child / session** 这类宿主对象。判据必须收紧到接收者，否则满屏假红。
 */
const SESSION_WRITER = /\b(?:agent|child|session)\s*\.\s*(?:inject|followup)\s*\(/

/** 只看这些扩展名。 */
const CODE_EXT = new Set(['.js', '.mjs', '.cjs'])

/** 默认跳过这些目录。 */
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', '.cache'])

/**
 * 单个文件的逐行检查。
 *
 * 逐行是刻意的：**不猜**跨行结构（猜错会假红）。跨行的坏形状由 HC-04 覆盖面兜。
 *
 * @param {string} filePath 相对路径（用于报位置）
 * @param {string} text
 * @returns {Array<{ruleId: string, line: number, evidence: string, severity: 'error'|'warn'}>}
 */
export function checkFileText(filePath, text) {
  const rows = String(text ?? '').split('\n')
  const hits = []
  const ext = path.extname(filePath).toLowerCase()

  for (let i = 0; i < rows.length; i += 1) {
    const raw = rows[i]
    const line = i + 1

    // 跳过明显的注释行（避免文档/注释里的示例被当代码 —— 我们自己踩过这个坑）
    const trimmed = raw.trim()
    if (trimmed.startsWith('*') || trimmed.startsWith('//') || trimmed.startsWith('/*')) continue

    // HC-01：**写会话**的 inject/followup，**第一个实参**就是数组字面量
    //   （必须是 `(` 紧跟 `[`；写成 `inject({ content: [{…}] })` 属 HC-04 的范畴，不能算 HC-01）
    if (SESSION_WRITER.test(raw) && /\b(?:agent|child|session)\s*\.\s*(?:inject|followup)\s*\(\s*\[/.test(raw)) {
      hits.push({ ruleId: 'HC-01', line, evidence: trimmed.slice(0, 160), severity: 'error' })
      continue
    }

    // HC-02：**消息 source** 里的裸 'plugin'
    //   只在同行能看到 `source` 键时才判红（确定性）。
    //   单独一行 `kind: "plugin"` 无法确认它是不是消息 source（也可能是模块列表）⇒ 降为候选。
    if (/source\s*:\s*\{[^}]*kind\s*:\s*['"]plugin['"]/.test(raw) || /source\s*\.\s*kind\s*=\s*['"]plugin['"]/.test(raw)) {
      hits.push({ ruleId: 'HC-02', line, evidence: trimmed.slice(0, 160), severity: 'error' })
      continue
    }
    if (/^\s*kind\s*:\s*['"]plugin['"]\s*,?\s*$/.test(raw)) {
      hits.push({ ruleId: 'HC-02', line, evidence: `${trimmed.slice(0, 140)}（单独一行，无法确认是否消息 source ⇒ 候选）`, severity: 'warn' })
      continue
    }

    // HC-03：source 里仍带 plugin **字段**（且同处有 kind）
    //   必须是 `{` / `,` 之后的键名，否则 `"plugin:demo"` 这类**字符串值**会被误判成字段。
    if (/source\s*:\s*\{[^}]*(?:[,{]\s*)plugin\s*:/.test(raw) && /kind\s*:/.test(raw)) {
      hits.push({ ruleId: 'HC-03', line, evidence: trimmed.slice(0, 160), severity: 'error' })
      continue
    }

    // HC-04：inject 实参是对象但缺关键字段（跨行无法逐行判，只报"同一行内"的明显残缺）
    if (SESSION_WRITER.test(raw)) {
      const hasId = /\bid\s*:/.test(raw)
      const hasRole = /\brole\s*:/.test(raw)
      const closesSameLine = /\}\s*\)/.test(raw)
      if (closesSameLine && (!hasId || !hasRole)) {
        hits.push({ ruleId: 'HC-04', line, evidence: trimmed.slice(0, 160), severity: 'error' })
        continue
      }
    }
  }

  // HC-05（候选）：文件里有写会话的调用，但没有任何形状自检函数
  const callsInject = SESSION_WRITER.test(text)
  if (callsInject) {
    const hasValidator = /buildUserMessage|validateUserMessage|assertUserMessage|createUserMessage/.test(text)
    if (!hasValidator) {
      const line = rows.findIndex((r) => /\.(?:inject|followup)\s*\(/.test(r)) + 1
      hits.push({ ruleId: 'HC-05', line: Math.max(1, line), evidence: '有写会话调用但未见形状构造/自检（buildUserMessage / createUserMessage 之类）', severity: 'warn' })
    }
  }

  return hits
}

/**
 * 递归扫一个目录。
 *
 * @param {string} root
 * @param {{maxFiles?: number}} [options]
 * @returns {Promise<{files: string[], hits: Array<object>, skipped: object}>}
 */
export async function scanRoot(root, options = {}) {
  const maxFiles = options.maxFiles ?? 5000
  const files = []
  const hits = []
  const skipped = { dirs: 0, ext: 0, large: 0, read: 0 }
  const queue = ['']

  while (queue.length > 0 && files.length < maxFiles) {
    const relDir = queue.shift()
    const absDir = relDir === '' ? root : path.join(root, ...relDir.split('/'))
    let entries
    try {
      entries = await readdir(absDir, { withFileTypes: true })
    } catch {
      skipped.read += 1
      continue
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const rel = relDir === '' ? entry.name : `${relDir}/${entry.name}`
      if (entry.isSymbolicLink()) { skipped.dirs += 1; continue }
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) { skipped.dirs += 1; continue }
        queue.push(rel)
        continue
      }
      if (!entry.isFile()) continue
      if (!CODE_EXT.has(path.extname(entry.name).toLowerCase())) { skipped.ext += 1; continue }

      const abs = path.join(root, ...rel.split('/'))
      try {
        const info = await stat(abs)
        if (info.size > 512 * 1024) { skipped.large += 1; continue }
        const raw = await readFile(abs, 'utf8')

        // ★ 与其它门共用同一套「自我声明」排除机制（`esg:self-file` / `esg:self-begin…end`）。
        //   否则本门自己的测试夹具里写了坏样本字面量，就会**被自己判红**（F5/F8 是同一个坑）。
        //   采信口径与危险模式门完全一致：realpath + SHA-256 锚定到「运行中的门自身包」，
        //   门外的声明一律不予采信（照常审查）。
        const declared = await applySelfDeclarations({
          root,
          filePath: rel,
          absolutePath: abs,
          text: raw,
        })
        if (declared.excludeWholeFile) { skipped.selfDeclared = (skipped.selfDeclared ?? 0) + 1; continue }

        files.push(rel)
        for (const hit of checkFileText(rel, declared.text)) hits.push({ path: rel, ...hit })
      } catch (error) {
        // ★ fail-closed：**读/解析失败必须记成错误，不许悄悄记跳过**。
        //   2026-11-20 真踩过：import 漏了 ⇒ applySelfDeclarations 抛错 ⇒ 全被吞成 skipped
        //   ⇒ 报告"可审 0 / 已审 0"却判 GREEN（正是 F2 那种假绿）。现在单列 readErrors。
        skipped.read += 1
        if (skipped.readErrors === undefined) skipped.readErrors = []
        skipped.readErrors.push(`${rel}: ${String(error?.message ?? error).slice(0, 120)}`)
      }
    }
  }

  return { files, hits, skipped }
}
