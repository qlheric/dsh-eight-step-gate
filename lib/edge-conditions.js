/**
 * edge-conditions —— 第②步「边界条件门」（确定性可判的部分）。
 *
 * 方法论出处：《AI 代码八步质量门》§②第②步（**D 为主**）+ §④F3/F4。
 *
 * 本门判的六条（**都是"事实型"判据**：不是"我觉得这里有风险"，而是
 * "文件里出现了这个形状，且在**同一文件内**找不到对应的保护"）：
 *   EC-01  除零保护缺失     —— 分母**真可能为 0**，且文件内找不到零值守卫
 *   EC-02  未校验索引访问   —— 集合变量被动态下标访问，文件内无边界检查   **候选级**
 *   EC-03  缺 timeout/retry —— 有外部调用，文件内无任何 timeout/retry/backoff 线索
 *   EC-04  缺幂等键         —— 有**真正的状态写入**，文件内无幂等键线索     **候选级**
 *   EC-05  catch 吞异常且未记录 —— catch 块既没记录、没重抛、也没把异常带出去
 *   EC-06  无并发保护却写共享状态 —— 模块级可变变量被写，文件内无并发原语
 *   EC-07  边界用例缺失     —— 测试文件里看不到任何边界输入               **候选级**
 *
 * 红绿口径（照第一批 assertion-probe 的纪律）：
 *   · **确定性事实**（EC-01 / EC-03 / EC-05 / EC-06）⇒ 直接判红。
 *   · **候选**（EC-02 / EC-04 / EC-07）⇒ 默认只警告，`--strict` 升级成红。
 *     理由：这三条的"够不够"是模型/人都可能判错的口径，冒充确定性结论会误伤。
 *   · 每条命中都写清**判据的确切范围**（"本文件内"），不许含糊成"整个项目有问题"。
 *
 * ★ 2026-11-10 收窄（真实仓库 dsh-toolbox 30 文件实测：37 条命中里绝大多数是误报）：
 *   门必须 **fail-closed 但不误伤**（§⑤B 第 6 条）。三条收窄口径，每条都有理由：
 *   ① **EC-01 只对"真可能为 0"的分母报**：
 *      字面量 0 / 无守卫的裸变量 / 无守卫的函数调用结果 ⇒ 判红；
 *      `arr.length - 1` / `i + 1` / `x.length` / `x.size` 这类**结构自带下界**的形态
 *      ⇒ 降为候选（warn），报告里写明"因分母形态自带下界而未判红"。
 *      **判据：一个正常工程师写 `arr[i] / (arr.length - 1)` 不该被门骂。**
 *   ② **EC-05 只对"异常真的凭空消失"判红**：
 *      catch 块里**完全空**（一句语句都没有）⇒ 判红；
 *      块里有注释说明为什么吞 ⇒ 降为候选（warn），报告里写明"因块内有注释说明而未判红"。
 *      块里**记录了 / 重抛了 / 把异常带出去了**（如 `return { message: e.message }`）⇒ 不报。
 *   ③ **EC-04 只对"真正的状态写入"报**（文件写 / 网络写 / 数据库写 / KV 写）：
 *      **纯内存对象字面量构造不算写操作**（`create(...)` 这类词法命中一律不认）。
 *
 * 本门**不判**的：
 *   · PBT（属性测试）与变异测试 —— 那是第二批之后的工程量；
 *     但本门**留了插拔位**：`externalCommands` —— 将来有 fast-check / hypothesis /
 *     任何外部命令，填进来就能接上（见 `runExternalCommands`）。
 *   · "这个超时在真实网络下够不够" —— 必须人判（§②第②步明写）。
 *   · 跨文件的保护（守卫写在另一个模块里）—— 本门只看**同一文件内**。
 *
 * 纪律：
 *   · 注释与字符串里的命中**不算发现**（否则示例文档会把门刷爆）。
 *   · 0 findings ⇒ 显式写「未覆盖 — 复查」（§⑤B 第 5 条）。
 *   · 工具/输入缺失 ⇒ 判「转人工」（exit 3），不判通过（§⑤B 第 6 条）。
 */

import { spawn } from 'node:child_process'
import path from 'node:path'

import {
  bumpRule, createReport, fail, finalize, gap, line, markManual, note,
  skip as skipCoverage, warn,
} from './contract.js'
import { scanWorkspace } from './scan.js'
// ── 规则号清单 ──────────────────────────────────────────────────────────────
export const EDGE_RULE_IDS = Object.freeze([
  'EC-01', // 除零保护缺失
  'EC-02', // 未校验索引访问（候选）
  'EC-03', // 缺 timeout / retry
  'EC-04', // 缺幂等键（候选）
  'EC-05', // catch 吞异常且未记录
  'EC-06', // 无并发保护却写共享状态
  'EC-07', // 边界用例缺失（候选）
  'EC-08', // Java：Optional.get() 未判空（候选）
  'EC-09', // Java：parseInt/parseLong 等未包 try（候选）
  'EC-10', // Java：流/连接未关闭（try-with-resources 缺失）
])

/** 每条规则的档位：'error' 直接判红；'warn' 是候选（strict 才升级）。 */
export const EDGE_SEVERITY = Object.freeze({
  'EC-01': 'error',
  'EC-02': 'warn',
  'EC-03': 'error',
  'EC-04': 'warn',
  'EC-05': 'error',
  'EC-06': 'error',
  'EC-07': 'warn',
  'EC-08': 'warn',
  'EC-09': 'warn',
  'EC-10': 'error',
})

/** 各规则的人工处置口径（进报告的 remediation 字段）。 */
export const EDGE_REMEDIATION = Object.freeze({
  'EC-01': '除法/取模前加零值守卫（if (d === 0) throw / return / 使用默认分母），或在类型层面禁止为 0',
  'EC-02': '下标访问前判边界（i < arr.length / arr.at(i) / ?? 兜底），或改用 for…of 遍历',
  'EC-03': '给外部调用配 timeout + 有限次 retry + 退避；重试必须幂等（配合 EC-04）',
  'EC-04': '写操作带幂等键（idempotency key / request id），重复提交返回同一结果',
  'EC-05': 'catch 里要么记录（logger.error 带原始异常）要么重抛 —— 两者都没有 = 异常凭空消失',
  'EC-06': '共享可变状态加并发原语（锁 / 原子操作 / 单线程队列 / 串行化），或改成不可变数据',
  'EC-07': '补边界用例：null / undefined / 空集合 / 0 / 负数 / 极值 / 并发 / 超长输入',
  'EC-08': '改用 orElse/orElseThrow/orElseGet（例：`user.orElseThrow(() -> new BizException("用户不存在"))`），或在 get() 前加 `if (opt.isPresent())`；**不要用 isPresent()+get() 两段式**（仍是共享可变风格）',
  'EC-09': '包 try-catch 转业务异常（例：`try { n = Integer.parseInt(s); } catch (NumberFormatException e) { throw new BizException("数量格式错误: " + s, e); }`），或改用 `NumberUtils.toInt(s, 0)` 这类无异常工具；**保留 cause 不要吞**',
  'EC-10': '改用 try-with-resources（例：`try (var in = new FileInputStream(f)) { ... }`）；Spring 里用 `JdbcTemplate` / 资源自动关闭的封装；**不要靠 finally 手写 close()**（异常路径容易漏）',
})

// ── 剥注释与字符串（保留行结构）────────────────────────────────────────────
/**
 * 判断 `/` 是**正则字面量的开头**还是**除法运算符**。
 *
 * ★ 这是 2026-11-10 收窄时挖出来的**真根因**：老实现完全不认正则字面量，
 * 于是 `text.replace(/\s+/g, '')` 里的 `/g` 被当成"除以 g"，
 * `x.replace(/\|/g, …)` 里的 `/g` 同理 —— 一行普通代码能凭空造出 1~3 条 EC-01 误报。
 * 更糟的是正则里的反引号（`` /[`*_~]/ ``）会把剥除器打进"模板字符串"状态，
 * 后面几十行代码全被当成字符串吃掉 ⇒ 那一段里的真代码一个都看不见。
 *
 * 判据（词法启发式）：除法的前一个有意义字符必须是**能跟在操作数前面**的东西
 * —— 运算符 / 括号 / 逗号 / 赋值号；而标识符、数字、右括号后面只可能是**除法**。
 * 关键字（return / typeof / case …）后面按正则处理。
 */
const REGEX_KEYWORDS = new Set([
  'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void',
  'throw', 'case', 'do', 'else', 'yield', 'await',
])

/** 正则字面量前面允许出现的"有意义字符"。 */
const REGEX_PRECEDING_CHARS = new Set([
  '(', ',', ':', ';', '[', '{', '=', '!', '?', '&', '|',
])

/**
 * `/` 后面是不是一个正则字面量？扫描到行尾还没闭合 ⇒ 不是（当除法处理）。
 *
 * @param {string} text
 * @param {number} start `/` 的下标
 * @returns {number} 跳过整个正则字面量后的下标；不是正则 ⇒ -1
 */
function skipRegexLiteral(text, start) {
  let i = start + 1
  let inClass = false
  const n = text.length
  while (i < n) {
    const ch = text[i]
    if (ch === '\\') { i += 2; continue }
    if (ch === '\n') return -1            // 正则字面量不能跨行 ⇒ 不是正则
    if (inClass) {
      if (ch === ']') inClass = false
      i += 1
      continue
    }
    if (ch === '[') { inClass = true; i += 1; continue }
    if (ch === '/') {
      i += 1
      while (i < n && /[A-Za-z]/.test(text[i])) i += 1   // 标志位 gimsuy
      return i
    }
    i += 1
  }
  return -1
}

/**
 * 把一段源码剥成"只剩代码"的逐行文本（注释、字符串字面量、**正则字面量**都清空，
 * **行结构保留**），**同时**把每行的注释内容单独抽出来。
 *
 * 为什么要抽注释：EC-05 要区分
 *   · catch 块**完全空**（连注释都没有）⇒ 判红；
 *   · catch 块**有注释说明为什么吞** ⇒ 降为候选。
 * 剥完注释就看不出这个区别了，所以必须单独留一份。
 *
 * @param {string} text
 * @returns {{ code: string[], comments: string[] }} 两个数组下标与原文行号一一对应
 */
export function stripCommentsAndStringsDetailed(text) {
  const code = []
  const comments = []
  let current = ''
  let currentComment = ''
  let i = 0
  const n = text.length
  // 模式栈：code | lineComment | blockComment | single | double | template | templateExpr
  const modes = ['code']
  const depths = [0]
  let lastChar = ''    // 上一个有意义的代码字符
  let wordBuf = ''     // 正在累积的标识符
  let lastWord = ''    // 上一个完整的标识符

  const flush = () => {
    code.push(current)
    comments.push(currentComment)
    current = ''
    currentComment = ''
  }

  while (i < n) {
    const ch = text[i]
    const next = text[i + 1]
    const mode = modes[modes.length - 1]

    if (mode === 'code' || mode === 'templateExpr') {
      if (ch === '/' && next === '/') { modes.push('lineComment'); depths.push(0); i += 2; continue }
      if (ch === '/' && next === '*') { modes.push('blockComment'); depths.push(0); i += 2; continue }
      if (ch === '/') {
        const word = wordBuf !== '' ? wordBuf : lastWord
        const allowed = (word !== '' && REGEX_KEYWORDS.has(word))
          || lastChar === ''
          || REGEX_PRECEDING_CHARS.has(lastChar)
        if (allowed) {
          const end = skipRegexLiteral(text, i)
          if (end > i) { i = end; continue }
        }
      }
      if (ch === "'") { modes.push('single'); depths.push(0); i += 1; continue }
      if (ch === '"') { modes.push('double'); depths.push(0); i += 1; continue }
      if (ch === '`') { modes.push('template'); depths.push(0); i += 1; continue }
      if (mode === 'templateExpr') {
        if (ch === '{') depths[depths.length - 1] += 1
        if (ch === '}') {
          depths[depths.length - 1] -= 1
          if (depths[depths.length - 1] <= 0) { modes.pop(); depths.pop(); i += 1; continue }
        }
      }
      if (ch === '\n') {
        flush()
        lastChar = ''; wordBuf = ''; lastWord = ''
        i += 1
        continue
      }
      current += ch
      if (!/\s/.test(ch)) {
        lastChar = ch
        if (/[A-Za-z_$]/.test(ch)) wordBuf += ch
        else { lastWord = wordBuf; wordBuf = '' }
      }
      i += 1
      continue
    }

    if (mode === 'lineComment') {
      if (ch === '\n') {
        flush()
        modes.pop(); depths.pop()
        lastChar = ''; wordBuf = ''; lastWord = ''
        i += 1
        continue
      }
      currentComment += ch
      i += 1
      continue
    }

    if (mode === 'blockComment') {
      if (ch === '*' && next === '/') { modes.pop(); depths.pop(); i += 2; continue }
      if (ch === '\n') { currentComment += ch; flush(); i += 1; continue }
      currentComment += ch
      i += 1
      continue
    }

    // 字符串 / 模板
    if (ch === '\\') { i += 2; continue }
    if (ch === '\n') { flush(); i += 1; continue }
    if (mode === 'single' && ch === "'") { modes.pop(); depths.pop(); i += 1; continue }
    if (mode === 'double' && ch === '"') { modes.pop(); depths.pop(); i += 1; continue }
    if (mode === 'template') {
      if (ch === '`') { modes.pop(); depths.pop(); i += 1; continue }
      if (ch === '$' && next === '{') { modes.push('templateExpr'); depths.push(1); i += 2; continue }
      i += 1
      continue
    }
    i += 1
  }
  flush()
  return { code, comments }
}

/**
 * 把一段源码剥成"只剩代码"的逐行文本（**行结构保留**）。
 *
 * @param {string} text
 * @returns {string[]} 逐行（每行与原文同行号对应）
 */
/**
 * 剥「# 注释」语言的注释与字符串（Python / PowerShell / shell / Ruby）。
 *
 * 为什么单独写：上面的 stripCommentsAndStringsDetailed 只认 JS 的 `//` 与块注释，
 * 于是 Python/PowerShell 里的 `# var/gates/x` 注释、`"a/b"` 字符串会被当成除法
 * （2026-11-12 实测：EC-01 在 dev_gate.py / rollback.ps1 上误报）。
 *
 * 口径：把注释与字符串内容替换成空格，保留换行与行号；支持 Python 三引号跨行。
 *
 * @param {string} text
 * @returns {{ code: string[], comments: string[] }}
 */
export function stripHashCommentsAndStringsDetailed(text) {
  // PowerShell 的 <# #> 块注释与 @" ... "@ / @' ... '@ here-string：
  // 先整体抹成空格（保留换行），避免把块里的 / 当除法。
  const masked = String(text)
    .replace(/<#[\s\S]*?#>/g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/@(["'])[\s\S]*?\1@/g, (m) => m.replace(/[^\n]/g, ' '))
  text = masked
  const code = []
  const comments = []
  let current = ''
  let comment = ''
  let i = 0
  const n = text.length
  const modes = ['code'] // code | lineComment | single | double | tripleSingle | tripleDouble
  while (i < n) {
    const ch = text[i]
    const next = text[i + 1]
    const mode = modes[modes.length - 1]
    if (mode === 'code') {
      if (ch === '#') { modes.push('lineComment'); i += 1; continue }
      if (ch === "'" && next === "'" && text[i + 2] === "'") { modes.push('tripleSingle'); i += 3; continue }
      if (ch === '"' && next === '"' && text[i + 2] === '"') { modes.push('tripleDouble'); i += 3; continue }
      if (ch === "'") { modes.push('single'); i += 1; continue }
      if (ch === '"') { modes.push('double'); i += 1; continue }
      if (ch === '\n') { code.push(current); comments.push(comment); current = ''; comment = ''; i += 1; continue }
      current += ch
      i += 1
      continue
    }
    if (mode === 'lineComment') {
      if (ch === '\n') { code.push(current); comments.push(comment); current = ''; comment = ''; modes.pop(); i += 1; continue }
      comment += ch
      i += 1
      continue
    }
    if (mode === 'single' || mode === 'double') {
      if (ch === '\\') { i += 2; continue }
      if (ch === '\n') { code.push(current); comments.push(comment); current = ''; comment = ''; modes.pop(); i += 1; continue }
      if ((mode === 'single' && ch === "'") || (mode === 'double' && ch === '"')) { modes.pop(); i += 1; continue }
      i += 1
      continue
    }
    if (mode === 'tripleSingle' || mode === 'tripleDouble') {
      const quote = mode === 'tripleSingle' ? "'" : '"'
      if (ch === '\\') { i += 2; continue }
      if (ch === quote && next === quote && text[i + 2] === quote) { modes.pop(); i += 3; continue }
      if (ch === '\n') { code.push(current); comments.push(comment); current = ''; comment = ''; i += 1; continue }
      i += 1
      continue
    }
  }
  code.push(current)
  comments.push(comment)
  return { code, comments }
}

/** 只要 code 行（剥 # 注释与字符串）。 */
export function stripHashCommentsAndStrings(text) {
  return stripHashCommentsAndStringsDetailed(text).code
}

export function stripCommentsAndStrings(text) {
  return stripCommentsAndStringsDetailed(text).code
}

// ── EC-01 除零 ─────────────────────────────────────────────────────────────
/**
 * 除法 / 取模：分母是标识符或括号表达式。
 *
 * 口径：要求 `/` 前面**必须**有一个非空白字符（排除行首除法与注释），
 * 后面跟标识符或括号。
 *
 * ★ `op` 字段区分**运算种类** —— 因为 JS 里 `/` 与 `%` 的后果不同：
 *   · `a / 0`  = **Infinity**（不抛异常，符合 IEEE 754）
 *   · `a % 0`  = **NaN**（不抛异常，但结果**静默变废** —— 更值得关注）
 *   · `BigInt / 0n` = **RangeError**（唯一真会抛的 ⇒ 唯一算"崩溃"的）
 *   ⇒ `/` 的分母为 0 降为候选（"边界语义提示"）；`%` 判红（"静默错结果"）；
 *     BigInt 除法判红（"真会抛"）。
 */
const DIVISION_PATTERNS = Object.freeze([
  { id: 'div-slash', op: 'div', re: /[^\s/*]\s*\/\s*([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*(?:\([^()]{0,120}\))?)/g },
  { id: 'div-paren', op: 'div', re: /[^\s/*]\s*\/\s*\(([^()]{1,120})\)/g },
  { id: 'div-paren-nested', op: 'div', re: /[^\s/*]\s*\/\s*\(([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*\([^()]{0,80}\))\)/g },
  { id: 'mod', op: 'mod', re: /[^\s%*]\s%\s*([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*(?:\([^()]{0,120}\))?)/g },
])

/**
 * 运算种类的**后果分级**（★ 如实表述，不夸大 —— §⑤B 第 4 条）。
 *
 * ⚠️ **JS 语义的事实**（别写成"崩溃风险"，那是不准确的）：
 *   `a / 0` → Infinity（**不抛**）；`a % 0` → NaN（**不抛**，但结果静默变废）；
 *   `BigInt / 0n` → **RangeError**（真会抛）。
 */
/**
 * 按**目标语言**给出除零/取模的真实后果。
 *
 * 为什么必须分叉（2026-11-26 首跑 Java 前就识别、Python 首跑后确认）：
 *   同一段 `a / b` 在不同语言里后果完全不同：
 *     · JS / TS       → `Infinity`（IEEE 754，**不抛异常**）
 *     · Python 浮点   → `ZeroDivisionError`（int 除零抛异常；float 才是 inf）
 *     · Java   int    → `ArithmeticException`（**抛异常**）；double → `Infinity`
 *     · Go          → 整数除零 **panic**；浮点 → `+Inf`
 *     · C/C++/Rust  → 整数除零 **未定义行为 / panic**
 *   写死 JS 文案去解释 Java 的 `int/0`，**比不报更坏**：它看起来很专业但结论是错的。
 *
 * @param {string} op `div` / `mod` / `bigint`
 * @param {string} filePath 被审文件路径（据扩展名判语言）
 * @returns {{outcome: string, note: string}}
 */
export function consequenceFor(op, filePath = "") {
  const ext = String(filePath).toLowerCase().match(/\.[a-z0-9]+$/)?.[0] ?? ""
  const lang = [".java", ".kt", ".kts", ".scala"].includes(ext) ? "jvm"
    : [".go"].includes(ext) ? "go"
    : [".c", ".h", ".cc", ".cpp", ".cxx", ".hpp", ".hh", ".rs"].includes(ext) ? "native"
    : [".py", ".pyi"].includes(ext) ? "python"
    : [".cs"].includes(ext) ? "dotnet"
    : "js"
  if (op === "mod") {
    if (lang === "jvm") return { outcome: "ArithmeticException（int 取模 0 抛异常）", note: "JVM 里 `%` 除数为 0 直接抛 —— 会在调用栈里冒出来，通常被上层 500 接住；**显式守卫比抛异常更可读**" }
    if (lang === "python") return { outcome: "ZeroDivisionError（整数取模）/ nan（浮点）", note: "Python 整数 `% 0` 抛 ZeroDivisionError，浮点产出 nan —— 两种都静默或崩溃，取决于类型" }
    if (lang === "go") return { outcome: "panic: integer divide by zero", note: "Go 整数取模 0 直接 panic；recover 到才算兜住" }
    if (lang === "native") return { outcome: "整数除零 = 未定义行为（Rust 是 panic）", note: "C/C++ 整数 `% 0` 是 UB（可能 SIGFPE），Rust 是 panic —— 都是崩溃级" }
    return { outcome: "NaN（**不抛异常**，但结果静默变成废值）", note: "取模分母为 0 会**静默产出 NaN** —— 比 `/` 更值得关注（错误会顺着流程流下去）" }
  }
  if (lang === "jvm") return { outcome: "int 抛 ArithmeticException / double 得 Infinity", note: "**整数除零直接抛异常**（不是 Infinity）；只有 double/float 才得 Infinity。两种都要守卫，但后果不同" }
  if (lang === "python") return { outcome: "ZeroDivisionError（int）/ inf（float）", note: "Python 整数除零抛 ZeroDivisionError；float 除零才得 inf。**不要按 JS 的 Infinity 理解**" }
  if (lang === "go") return { outcome: "panic: integer divide by zero（浮点得 +Inf）", note: "Go 整数除零 panic，需 recover；浮点运算才返回 +Inf" }
  if (lang === "native") return { outcome: "整数除零 = 未定义行为（Rust 是 panic）", note: "C/C++ 整数除零是 UB（常见 SIGFPE 崩溃），Rust debug 下 panic —— 比 JS 严重得多" }
  if (lang === "dotnet") return { outcome: "DivideByZeroException（整数）/ Infinity（double）", note: "C# 整数除零抛 DivideByZeroException；double 才是 Infinity" }
  return { outcome: "Infinity（IEEE 754 语义，**不抛异常**）", note: "除法分母为 0 时结果是 Infinity —— **不崩，但结果多半是业务 bug**；（若这是数学工具类代码且分母形态自带下界，本门会降为候选）" }
}
const OP_CONSEQUENCE = Object.freeze({
  div: {
    severity: 'error',
    outcome: 'Infinity（IEEE 754 语义，**不抛异常**）',
    note: '除法分母为 0 时结果是 Infinity —— **不崩，但结果多半是业务 bug**；'
      + '（若这是数学工具类代码且分母形态自带下界，本门会降为候选）',
  },
  mod: {
    severity: 'error',
    outcome: 'NaN（**不抛异常**，但结果静默变成废值）',
    note: '取模分母为 0 会**静默产出 NaN** —— 比 `/` 更值得关注（错误会顺着流程流下去）',
  },
  bigint: {
    severity: 'error',
    outcome: 'RangeError（**真会抛异常**）',
    note: 'BigInt 除以 0n 会抛 RangeError —— 这是 JS 里除法**唯一**真会崩的形态',
  },
})

/**
 * ★ 分母形态 ⇒ 严重级覆盖（2026-11-10 收窄后的最终口径）。
 *
 * 判据：**"忘加守卫"是真缺陷，"结构自带下界"不是**。
 *
 * | 形态 | 级 | 理由 |
 * |---|---|---|
 * | `literal-zero` 字面量 0 | **error** | 100% 必除零，没有任何辩解空间 |
 * | `bare-var` 裸变量无守卫 | **error** | 调用方传 0 就中招 —— **这正是"边界条件漏了"的典型形态** |
 * | `call` 函数调用结果 | **warn** | 多数调用结果自带下界（`Math.sqrt(x)`/`arr.at(i)`），不宜一律判红 |
 * | `bounded` 结构自带下界 | **warn** | 已在上下文里降级 |
 *
 * ⚠️ 注意 JS 语义：`a / 0` = Infinity（**不抛异常**），`a % 0` = NaN。
 * ⇒ 所以本规则的价值是**"边界语义提示"**而非"崩溃防护" ——
 * **措辞已如实写明后果**，不夸大成"会崩"（见 §⑤B 第 4 条：结论必须带证据、不夸大）。
 */
const SHAPE_SEVERITY = Object.freeze({
  'literal-zero': 'error',
  'bare-var': 'error',
  call: 'warn',
  bounded: 'warn',
})

/**
 * 常见的"除法但不是除法"的白名单分母。
 *
 * ★ 2026-11-10：去掉了 `n` / `i` / `j` / `k` —— 裸计数器**没有结构下界**
 * （`for (let i = 0; …)` 里 i 真的能取 0），把它们一律放过会漏真阳性。
 * 计数器的正确口径是走下面的 `bounded` 形态（`i + 1` / `arr.length - 1`）。
 */
const DIVISOR_ALLOWLIST = new Set([
  'length', 'size', 'count', 'total', 'sum', 'capacity', 'limit', 'max', 'min',
  'denominator', 'divisor', 'quotient', 'rate', 'ratio', 'scale', 'factor',
  'seconds', 'ms', 'timeout', 'interval', 'period',
])

/**
 * ★ 分母形态分类（2026-11-10 收窄的核心）。
 *
 * 只有**真可能为 0** 的形态才判红；**结构自带下界**的形态降为候选。
 *
 * 形态表：
 *   `literal-zero`  字面量 0            ⇒ 100% 必除零      ⇒ **判红**
 *   `bare-var`      裸标识符（无守卫）   ⇒ 可能为 0          ⇒ **判红**
 *   `call`          函数调用结果（无守卫）⇒ 可能为 0          ⇒ **判红**
 *   `bounded`       结构自带下界         ⇒ 极可能 > 0        ⇒ **候选（warn）**
 *   `guarded`       文件内有零值守卫     ⇒ 已保护            ⇒ **不报**
 *
 * `bounded` 的具体形态（"结构上就有下界"）：
 *   · `arr.length` / `x.size` / `x.total` / `x.count` —— 集合/聚合的规模
 *   · `arr.length - 1` / `x.length - 1` —— 减一（空数组时是 -1，不是 0，
 *     但仍不是"忘加守卫"的形态 ⇒ 候选）
 *   · `i + 1` / `n + 1` / `x - 1` —— 加一/减一
 *   · `Math.max(1, n)` / `Math.max(0, x)` —— 已被 clamp 到安全下界
 *   · `x || 1` / `x ?? 1` —— 兜底值
 */

/** `arr.length` / `x.size` 这类"规模型"成员。 */
const SCALE_MEMBERS = new Set([
  'length', 'size', 'count', 'total', 'sum', 'capacity', 'limit', 'max', 'min',
  'width', 'height', 'depth',
])

/** 分母里出现的算术运算符（`arr.length - 1` 这种）。 */
const ARITHMETIC = /[+\-*/%]/

/**
 * 判定一个分母表达式属于哪一类形态。
 *
 * @param {string} expr 分母表达式（已剥注释与字符串）
 * @returns {{kind: string, reason: string}}
 */
/**
 * 这个裸变量在**赋值处**是否已经被兜底（`x = NumberUtil.max(y, 1)` / `x = Math.max(1, y)`）。
 *
 * 为什么需要（2026-11-26 实测 chain-cloud/TradeJob.java）：
 *   `int shardTotal = NumberUtil.max(XxlJobHelper.getShardTotal(), 1);`   ← 已经兜底，永远 ≥ 1
 *   然后 `orderNo % shardTotal` 被 EC-01 判红 ⇒ **假红，而且是最危险的一种**：
 *   它会误导人去"修"一段本来就对的代码。
 *
 * 本门是**词法层**，不做数据流分析 —— 所以这里只做一件窄事：
 *   **同文件内**存在 `name = <兜底调用>` 的赋值行 ⇒ 认为该变量已兜底。
 *   不追踪重赋值、不追踪跨函数 —— 宁可漏（把已兜底的判成风险），也不猜。
 *
 * @param {string} code 整份代码
 * @param {string} name 变量名
 * @returns {boolean}
 */
export function hasClampAssignment(code, name) {
  if (typeof code !== "string" || typeof name !== "string" || name === "") return false
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\export function classifyDivisor(expr) {")
  const CLAMP_CALL = "(?:Math\\.)?(?:max|min)\\s*\\(|requireNonNullElse\\s*\\("
  // `name = ...max(...)` 或 `name = ...requireNonNullElse(...)`
  const re = new RegExp(`\\b${esc}\\s*=\\s*[^;]*?${CLAMP_CALL}`)
  return re.test(code)
}
export function classifyDivisor(expr) {
  const text = String(expr ?? '').trim()
  if (text === '') return { kind: 'unknown', reason: '分母为空' }

  // ① 字面量 0（100% 必除零）
  if (/^0(?:\.0+)?$/.test(text)) {
    return { kind: 'literal-zero', reason: '分母是字面量 0 —— 必然除零' }
  }
  // ② 纯字面量常量（非 0）⇒ 安全
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    return { kind: 'literal-constant', reason: '分母是字面量常量' }
  }

  // ②b 纯**常量算术表达式**（只含数字 / 运算符 / 括号）⇒ 安全。
  //    实测（chain-cloud/WorkSchedulingUtils.java:68）：
  //      `(int)(a - b) / (24 * 3600)`   ← 分母 `(24 * 3600)` 是常量，被误判成"表达式分母"判红。
  //    判据：整个分母不含任何标识符 ⇒ 永远不可能为 0（除非自己写成 0，已由 ① 兜住）。
  if (/^[\d\s()+\-*/.%]+$/.test(text) && /\d/.test(text)) {
    return { kind: 'literal-constant', reason: '分母是纯常量算术表达式（不含任何变量）—— 不可能为 0' }
  }

  // ③ 已被 clamp / 兜底的形态
  //    ★ 2026-11-26 三修：原先只认 `Math.max/Math.min`，实测 chain-cloud 的
  //      `int shardTotal = NumberUtil.max(XxlJobHelper.getShardTotal(), 1);`
  //      —— hutool 的 `NumberUtil.max(..., 1)` **已经是兜底**，却被判红（假红且危险：
  //      会误导人去"修"一段本来就对的代码）。
  //    ⇒ 兜底函数必须认**同类命名**：`*.max(x, 正数)` / `*.min(...)` / `requireNonNullElse` 等。
  // 内置 Math.max/min：参数顺序无关，**无条件**算兜底（注意不能要求第二参是数字，
  // 否则 `Math.max(1, n)` 这种正常写法会被漏掉 —— 2026-11-26 改坏过一次）
  if (/^Math\.(?:max|min)\s*\(/.test(text)) {
    return { kind: 'bounded', reason: '分母被 Math.max/Math.min 夹到安全区间' }
  }
  // 其它语言/工具库的 max/min：要求**有一个正数常量参数**才算兜底（防把 max(a,b) 当兜底）
  if (/(?:^|\.)\s*(?:max|min)\s*\([^)]*,\s*[1-9]\d*\s*\)/i.test(text)) {
    return { kind: 'bounded', reason: '分母被 max/min 类工具夹到安全下界（含 hutool NumberUtil.max 等）' }
  }
  if (/(?:^|\.)\s*requireNonNullElse\s*\(/.test(text)) {
    return { kind: 'bounded', reason: '分母带 requireNonNullElse 兜底值' }
  }
  if (/\|\|\s*\d|\?\?\s*\d/.test(text)) {
    return { kind: 'bounded', reason: '分母带 || / ?? 兜底值' }
  }

  // ④ 成员访问：`arr.length` / `x.size`
  if (/^[A-Za-z_$][\w$]*\.[A-Za-z_$][\w$]*$/.test(text)) {
    const member = text.split('.')[1]
    if (SCALE_MEMBERS.has(member)) {
      return { kind: 'bounded', reason: `分母是规模型成员（${text}）—— 结构自带下界` }
    }
    // ★ `Math.log` / `Math.sqrt` 这类**内置数学函数名**不是分母 ——
    //   `Math.log(x) / Math.log(base)` 里的 `Math.log` 是被调用者，不是分母。
    if (text.startsWith('Math.')) {
      return { kind: 'not-a-divisor', reason: `分母 ${text} 是内置数学函数名（不是分母）` }
    }
    return { kind: 'bare-var', reason: `分母是成员访问（${text}）—— 文件内无零值守卫` }
  }

  // ⑤ 函数调用结果：`getTotal()` / `Math.sqrt(varA * varB)` / `Number(x)`
  //    ★ 必须**先于**算术判定：`Math.sqrt(varA * varB)` 里带 `*`，
  //      若先走算术分支就永远到不了"实参级守卫"这一层 ⇒ 误报。
  if (/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*\s*\(.*\)$/.test(text)) {
    return { kind: 'call', reason: `分母是函数调用结果（${text}）—— 文件内无零值守卫` }
  }

  // ⑥ 带算术的表达式：`arr.length - 1` / `i + 1`
  if (ARITHMETIC.test(text)) {
    // 里面是不是"规模型成员 ± 常数"？
    if (/[A-Za-z_$][\w$]*\.(?:length|size|count|total)\s*[-+]\s*\d+/.test(text)) {
      return { kind: 'bounded', reason: `分母是规模型成员加减常数（${text}）—— 结构自带下界` }
    }
    if (/^[A-Za-z_$][\w$]*\s*\+\s*\d+$/.test(text)) {
      return { kind: 'bounded', reason: `分母是计数器 +1（${text}）—— 恒 ≥ 1` }
    }
    if (/^[A-Za-z_$][\w$]*\s*[-+]\s*\d+$/.test(text)) {
      return { kind: 'bounded', reason: `分母是计数器 ± 常数（${text}）—— 结构自带下界` }
    }
    return { kind: 'expression', reason: `分母是算术表达式（${text}）—— 文件内无零值守卫` }
  }

  // ⑦ 裸标识符
  if (/^[A-Za-z_$][\w$]*$/.test(text)) {
    return { kind: 'bare-var', reason: `分母是裸变量（${text}）—— 文件内无零值守卫` }
  }

  return { kind: 'expression', reason: `分母是表达式（${text}）—— 文件内无零值守卫` }
}

/** 某个标识符在文件里有没有"零值守卫"。 */
export function hasZeroGuard(code, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const patterns = [
    new RegExp(`\\bif\\s*\\(\\s*!?\\s*${escaped}\\s*\\)`, 'i'),          // if (!d) / if (d)
    new RegExp(`\\b${escaped}\\s*(?:===|!==|==|!=|>=|<=|>|<)\\s*0\\b`, 'i'),
    new RegExp(`\\b0\\s*(?:===|!==|==|!=)\\s*${escaped}\\b`, 'i'),
    new RegExp(`\\b${escaped}\\s*&&`, 'i'),                               // d && …
    new RegExp(`\\b${escaped}\\s*\\?\\?`, 'i'),                           // d ?? …
    new RegExp(`\\b${escaped}\\s*>\\s*0\\b`, 'i'),
    new RegExp(`\\b${escaped}\\s*<\\s*1\\b`, 'i'),
    new RegExp(`Number\\.is(?:Integer|Finite|SafeInteger)\\s*\\(\\s*${escaped}\\b`, 'i'),
    new RegExp(`Math\\.abs\\s*\\(\\s*${escaped}\\b`, 'i'),
    new RegExp(`\\b${escaped}\\s*!==\\s*null\\b`, 'i'),
    new RegExp(`\\b${escaped}\\s*!==\\s*undefined\\b`, 'i'),
    new RegExp(`\\b${escaped}\\s*!=?\\s*null\\b`, 'i'),
  ]
  return patterns.some((re) => re.test(code))
}

/**
 * 从一个调用表达式的实参里抽出**标识符**（`Math.sqrt(varA * varB)` ⇒ `['Math','sqrt','varA','varB']`）。
 *
 * @param {string} callExpr
 * @returns {string[]}
 */
export function divisorCallArguments(callExpr) {
  const open = callExpr.indexOf('(')
  if (open === -1) return []
  const inner = callExpr.slice(open + 1, callExpr.lastIndexOf(')'))
  const ids = inner.match(/[A-Za-z_$][\w$]*/g)
  return ids ?? []
}

/**
 * 调用型分母（`Math.sqrt(varA * varB)` / `getTotal()`）的**实参级**零值守卫检查。
 *
 * 为什么需要：分母是"函数调用结果"时，零风险其实落在**实参**上。
 * `cov / Math.sqrt(varA * varB)` 里，若同文件有 `if (varA === 0 || varB === 0) return`，
 * 分母就不可能为 0 ⇒ 不该报。老实现只看分母整体，漏掉了这一层 ⇒ 误报。
 *
 * @param {string} code 整份代码（已剥）
 * @param {string} callExpr 分母表达式
 * @returns {boolean} 实参里是否有已被守卫的标识符
 */
export function hasArgumentZeroGuard(code, callExpr) {
  const args = divisorCallArguments(callExpr)
  if (args.length === 0) return false
  // 被调用者本身（`Math.sqrt` 里的 `Math` / `sqrt`）不算实参
  const called = callExpr.slice(0, callExpr.indexOf('('))
  const calleeNames = new Set(called.split('.'))
  for (const arg of args) {
    if (calleeNames.has(arg)) continue
    if (hasZeroGuard(code, arg)) return true
  }
  return false
}

/**
 * 找一处文件的除零风险。
 *
 * ★ 2026-11-10 收窄：**只有"真可能为 0"的分母才报**，且**分级按运算种类**：
 *   · 分母形态**结构自带下界**（`arr.length - 1` / `i + 1` / `x.size` …）
 *     ⇒ 降为候选（warn），报告里写明"因分母形态自带下界而未判红"。
 *   · 分母**真可能为 0**（字面量 0 / 无守卫裸变量 / 无守卫调用结果）：
 *     · `%`（取模）⇒ **判红** —— 结果静默变成 NaN，错误会顺着流程流下去。
 *     · `/`（除法）⇒ **候选（warn）** —— 结果是 Infinity，**不抛异常**，
 *       对数学计算类工具往往是**期望行为**；这是**边界语义提示**，不是崩溃风险。
 *     · BigInt 除法 ⇒ **判红** —— `BigInt / 0n` 真抛 RangeError（唯一会崩的）。
 *
 * @param {string[]} codeLines 已剥注释与字符串的逐行代码
 * @param {string} code 整份代码（已剥）
 * @returns {Array<object>}
 */
export function detectDivisionRisks(codeLines, code, filePath = '') {
  const hits = []
  const seen = new Set()
  // Python 的 `Path / name` 是**路径拼接**，不是除法（2026-11-12 实测误报）：
  // 只有文件确实 import 了 pathlib，且该行形如 `x = a / b`（两侧都是裸标识符）时才放过。
  const isPython = /\.py$/i.test(filePath)
  const usesPathlib = isPython && /(?:from\s+pathlib\s+import|import\s+pathlib)/.test(code)
  const PATH_JOIN = /^\s*[A-Za-z_]\w*\s*=\s*[A-Za-z_]\w*\s*\/\s*[A-Za-z_]\w*\s*$/
  for (let i = 0; i < codeLines.length; i += 1) {
    const raw = codeLines[i]
    if (usesPathlib && PATH_JOIN.test(raw)) continue
    // pathlib 的复合路径拼接（`Path(x) / NAME`、`tmp_path / name`、`OUTBOX / f"..."`）：
    // 该行**没有数字字面量**且 `/` 右侧是标识符/字符串 ⇒ 判为路径拼接，不按除法报。
    const probe = raw.replace(/\d*>&\d*/g, '') // shell 重定向 2>&1 里的数字不算算术
    if (!/[0-9]/.test(probe) && /\/\s*[A-Za-z_$"'(]/.test(raw)) {
      const before = raw.split('/')[0]
      // `cmd /c`、`powershell /c` 是命令标志，不是除法（任何语言都可能出现）
      if (/(?:^|[&|;\s])(?:cmd|powershell|pwsh)\s*$/.test(before)) continue
      if (usesPathlib && /Path\s*\(|\b(?:tmp_path|path|dir|folder|base|root|outbox|scripts|recipes|data_dir|profile_dir|config_dir|vendor|child|parent|dest|src|dst|workdir|cwd)\b|_(?:path|dir)\b|\b[A-Z][A-Z0-9_]{1,}\b/i.test(before)) continue
    }
    for (const pattern of DIVISION_PATTERNS) {
      const re = new RegExp(pattern.re.source, pattern.re.flags)
      let match
      while ((match = re.exec(raw)) !== null) {
        // 零长匹配会让 lastIndex 不前进 ⇒ 死循环，必须显式推进
        if (match[0].length === 0) { re.lastIndex += 1; continue }
        const divisor = (match[1] ?? '').trim()
        if (divisor === '') continue
        const key = `${i}:${pattern.op}:${divisor}`
        if (seen.has(key)) continue
        seen.add(key)

        const shape = classifyDivisor(divisor)
        if (shape.kind === 'literal-constant') continue                // 字面量常量：安全
        if (shape.kind === 'not-a-divisor') continue                   // 不是分母（如 Math.log）
        if (DIVISOR_ALLOWLIST.has(divisor)) continue                 // 常见安全分母

        // ★ 2026-11-26：**Python 的 `/` 静态无法确定语义** ⇒ 裸变量降为候选，不判红。
        //
        //   实测误报（chain-cloud-agent-server/config/ConfigManager.py:42）：
        //     `file_path=get_project_root() / file_path`   ← pathlib 路径拼接，不是除法
        //   原放过规则靠"文件里有 import pathlib"判定，但真实项目里 `Path` 常经
        //   **自定义函数/间接导入**获得（这里是 `from util import get_project_root`），
        //   文件里根本看不到 `import pathlib` ⇒ 规则没生效 ⇒ 误报。
        //
        //   纪律落点：**确定性判红** —— Python 里只有"分母是字面量 0"能确定是除零
        //   （路径拼接不会写 `/ 0`）；裸变量可能是除法、pathlib、或运算符重载 ⇒ 判候选。
        //   代价：Python 裸变量除零风险降为 warn（不改变红绿），已在「未评估项」里披露。
        if (isPython && shape.kind === 'bare-var') {
          const keyPy = `${i}:py-bare:${divisor}`
          if (!seen.has(keyPy)) {
            seen.add(keyPy)
            hits.push({
              ruleId: 'EC-01',
              severity: 'warn',
              line: i + 1,
              divisor,
              op: pattern.op,
              evidence: raw.trim().slice(0, 200),
              message: `分母 ${divisor} 是裸变量 —— **Python 里 / 可能是 pathlib 路径拼接或运算符重载，静态判不了是不是除法** ⇒ 只作候选，需人判`,
            })
          }
          continue
        }

        // ★ 运算种类的后果分级（**按语言分叉**：Java 的 int/0 抛异常，不是 Infinity）
        const op = pattern.op === 'mod' ? 'mod' : (isBigIntContext(raw) ? 'bigint' : 'div')
        const consequence = op === 'bigint'
          ? OP_CONSEQUENCE.bigint
          : consequenceFor(op, filePath)

        if (shape.kind === 'bounded') {
          // 结构自带下界 ⇒ **降为候选**，报告里写清为何未判红
          hits.push({
            ruleId: 'EC-01',
            severity: 'warn',
            line: i + 1,
            divisor,
            op: pattern.op,
            evidence: raw.trim().slice(0, 200),
            message: `分母 ${divisor} —— ${shape.reason}，**未判红**（需人判该形态是否真能取 0）`,
          })
          continue
        }
        // 到这里：literal-zero / bare-var / call / expression ⇒ 真可能为 0
        if (shape.kind !== 'literal-zero' && hasZeroGuard(code, divisor)) {
          continue                                                     // 文件内有守卫 ⇒ 放过
        }
        // ★ 2026-11-26：变量在**赋值处**已被 max/min 兜底 ⇒ 放过（词法层窄判据，见 hasClampAssignment）
        if (shape.kind === 'bare-var' && hasClampAssignment(code, divisor)) {
          continue
        }
        // ★ 调用型分母：零风险落在**实参**上 —— `Math.sqrt(varA * varB)` 的实参被守卫 ⇒ 放过
        if (shape.kind === 'call' && hasArgumentZeroGuard(code, divisor)) {
          continue
        }
        hits.push({
          ruleId: 'EC-01',
          severity: SHAPE_SEVERITY[shape.kind] ?? consequence.severity,
          line: i + 1,
          divisor,
          op: pattern.op,
          evidence: raw.trim().slice(0, 200),
          message: `分母 ${divisor} ${shape.reason}，且本文件内找不到任何零值守卫`
            + `（运算种类：${pattern.op === 'mod' ? '取模 %' : '除法 /'}；分母为 0 时结果是 ${consequence.outcome}）`
            + `—— ${consequence.note}`,
        })
      }
    }
  }
  return hits
}

/**
 * 这一行是不是在**BigInt 语境**里（`BigInt(x) / 0n` / `a % 0n`）？
 *
 * BigInt 除以 0n 会**真抛 RangeError** —— JS 里除法唯一会崩的形态 ⇒ 判红。
 *
 * @param {string} line 已剥注释与字符串的单行代码
 * @returns {boolean}
 */
export function isBigIntContext(line) {
  return /\b0n\b/.test(String(line ?? '')) || /\bBigInt\s*\(/.test(String(line ?? ''))
}

// ── EC-02 索引访问 ─────────────────────────────────────────────────────────
/** 集合变量的命名线索。 */
const COLLECTION_NAME = /^(?:arr|arrs|array|arrays|list|lists|items|values|value|rows|row|cols|col|entries|entry|tags|buckets|bag|buffer|buf|stack|queue|heap|pool|data|dataset|results?|records?|record|elements?|element|collection|collections|seq|sequence|series|logs?|events?|objs?|objs|objects?|children|children|lines|words|names|nodes)$/i

/** 集合变量声明：`const xs = [` / `xs = [` / `xs = arr.split(`。 */
const COLLECTION_DECL = [
  /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*\[/g,
  /\b([A-Za-z_$][\w$]*)\s*=\s*\[[^\]]*\]/g,
  /\b([A-Za-z_$][\w$]*)\s*=\s*[A-Za-z_$][\w$]*\.split\s*\(/g,
  /\b([A-Za-z_$][\w$]*)\s*=\s*[A-Za-z_$][\w$]*\.matchAll\s*\(/g,
]

/** 文件里有没有对这个集合的边界检查。 */
export function hasBoundsGuard(code, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const patterns = [
    new RegExp(`\\b${escaped}\\s*(?:\\?\\.)?\\.length\\b`, 'i'),   // xs.length
    new RegExp(`\\.at\\s*\\(`, 'i'),                             // xs.at(i)
    new RegExp(`\\b${escaped}\\s*\\[\\s*[^\\]]*\\]\\s*\\?\\?`, 'i'), // xs[i] ??
    new RegExp(`\\bin\\s+${escaped}\\b`, 'i'),                    // 'x' in xs
    new RegExp(`\\b${escaped}\\s+in\\s+`, 'i'),
    new RegExp(`\\bfor\\s*\\([^)]*\\bof\\s+${escaped}\\b`, 'i'),    // for (… of xs)
    new RegExp(`\\b${escaped}\\s*(?:>=|<=|>|<)\\s*[^;\\n]*\\.length`, 'i'),
    new RegExp(`\\bif\\s*\\([^)]*${escaped}[^)]*\\)\\s*(?:\\{|return|throw)`, 'i'),
  ]
  return patterns.some((re) => re.test(code))
}

/**
 * 找未校验的索引访问。
 *
 * @param {string[]} codeLines
 * @param {string} code
 * @returns {Array<object>}
 */
export function detectIndexRisks(codeLines, code) {
  const collections = new Set()
  for (const pattern of COLLECTION_DECL) {
    const re = new RegExp(pattern.source, pattern.flags)
    let match
    while ((match = re.exec(code)) !== null) {
      if (match[0].length === 0) { re.lastIndex += 1; continue }
      if (COLLECTION_NAME.test(match[1])) collections.add(match[1])
    }
  }
  // 函数参数里的集合线索
  const paramRe = /\b(?:function\s+\w+|\w+)?\s*\(([^)]*)\)/g
  let pm
  while ((pm = paramRe.exec(code)) !== null) {
    if (pm[0].length === 0) { paramRe.lastIndex += 1; continue }
    for (const piece of pm[1].split(',')) {
      const name = piece.trim().replace(/[=].*$/, '').trim()
      if (COLLECTION_NAME.test(name)) collections.add(name)
    }
  }

  const hits = []
  if (collections.size === 0) return hits
  const seen = new Set()
  for (let i = 0; i < codeLines.length; i += 1) {
    const raw = codeLines[i]
    for (const name of collections) {
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const re = new RegExp(`\\b${escaped}\\s*(?:\\?\\.)?\\[\\s*([^\\]]{1,60})\\]`, 'g')
      let match
      while ((match = re.exec(raw)) !== null) {
        if (match[0].length === 0) { re.lastIndex += 1; continue }
        const indexExpr = (match[1] ?? '').trim()
        if (indexExpr === '') continue
        if (/^\d+$/.test(indexExpr)) continue                        // 常量下标：不判
        if (/^(?:\d+\s*[-+]\s*)?(?:${escaped}\s*(?:\?\\.)?\.length)\s*[-+]?\s*\d*$/.test(indexExpr)) continue // arr.length-1
        const key = `${i}:${name}:${indexExpr}`
        if (seen.has(key)) continue
        seen.add(key)
        if (hasBoundsGuard(code, name)) continue
        hits.push({
          ruleId: 'EC-02',
          line: i + 1,
          collection: name,
          evidence: raw.trim().slice(0, 200),
          message: `集合 ${name} 被动态下标 ${indexExpr} 访问，且本文件内找不到边界检查`,
        })
      }
    }
  }
  return hits
}

// ── EC-03 timeout / retry ──────────────────────────────────────────────────
const EXTERNAL_CALL_PATTERNS = Object.freeze([
  { id: 'fetch', re: /\bfetch\s*\(/g },
  { id: 'axios', re: /\baxios\s*(?:\.\w+)?\s*\(/g },
  { id: 'http-request', re: /\bhttps?\s*\.\s*request\s*\(/g },
  { id: 'node-fetch', re: /\bnode-fetch\b/g },
  { id: 'got', re: /\bgot\s*\(/g },
  { id: 'superagent', re: /\bsuperagent\b/g },
  { id: 'requests', re: /\brequests\s*\.\s*(?:get|post|put|delete|patch|head)\s*\(/g },
  { id: 'httpx', re: /\bhttpx\s*\.\s*(?:get|post|put|delete|patch|head)\s*\(/g },
  { id: 'urllib', re: /\burllib\s*\.\s*request\s*\.\s*urlopen\s*\(/g },
  { id: 'grpc', re: /\bgrpc\.\w+\s*\(/g },
  { id: 'socket', re: /\bnet\s*\.\s*(?:connect|createConnection)\s*\(/g },
  { id: 'redis', re: /\bredis\w*\s*\.\s*(?:get|set|del|hget|hset)\s*\(/g },
  { id: 'kafka-producer', re: /\bproducer\s*\.\s*send\s*\(/g },
])

const TIMEOUT_HINTS = Object.freeze([
  /\btimeout\b/i,
  /\bAbortController\b/,
  /\bAbortSignal\b/,
  /\bsignal\s*:/,
  /\bretry\b/i,
  /\bbackoff\b/i,
  /\bmaxRetries\b/,
  /\battempts\b/i,
  /\bdeadline\b/i,
  /\btime_limit\b/i,
  /\bconnectTimeout\b/i,
  /\breadTimeout\b/i,
  /\bkeepAlive\b/i,
])

/**
 * 找"有外部调用但本文件内没有 timeout/retry 线索"的位置。
 *
 * @param {string[]} codeLines
 * @param {string} code
 * @returns {Array<object>}
 */
export function detectTimeoutRisks(codeLines, code) {
  const hasHint = TIMEOUT_HINTS.some((re) => re.test(code))
  if (hasHint) return []
  const hits = []
  const seen = new Set()
  for (let i = 0; i < codeLines.length; i += 1) {
    const raw = codeLines[i]
    for (const pattern of EXTERNAL_CALL_PATTERNS) {
      const re = new RegExp(pattern.re.source, pattern.re.flags)
      const match = re.exec(raw)
      if (match === null) continue
      if (seen.has(pattern.id)) continue
      seen.add(pattern.id)
      hits.push({
        ruleId: 'EC-03',
        line: i + 1,
        call: pattern.id,
        evidence: raw.trim().slice(0, 200),
        message: `本文件有外部调用（${pattern.id}），但**整个文件里**没有任何 timeout / retry / backoff / deadline 线索`,
      })
      break
    }
  }
  return hits
}

// ── EC-04 幂等键 ───────────────────────────────────────────────────────────
/**
 * ★ 2026-11-10 收窄：**只对"真正的状态写入"报**。
 *
 * 老口径把 `create(...)` / `add(...)` 这类**纯内存对象构造**也算"写操作"
 * ⇒ 一个纯函数工具包满屏都是 EC-04 候选（dsh-toolbox 实测 10 条，全是误报）。
 *
 * 现在的口径 —— 只认这四类**真的落状态**的写：
 *   ① 文件写（fs.writeFile / fs.appendFile / createWriteStream …）
 *   ② 网络写（POST / PUT / PATCH 请求、fetch 的写方法体）
 *   ③ 数据库写（SQL 的 INSERT / UPDATE / DELETE、db.insert / db.upsert …）
 *   ④ KV 写（redis.set / cache.set / bucket.put …）
 *
 * **纯对象字面量构造不算写操作** —— 它不改变任何外部可见的状态，
 * 重复执行也不产生副作用 ⇒ 不需要幂等键。
 */
const WRITE_PATTERNS = Object.freeze([
  // ① 文件写
  { id: 'file-write', re: /\b(?:writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream|writeFileSync)\s*\(/g },
  { id: 'fs-write', re: /\bfs\.(?:promises\.)?(?:writeFile|appendFile|createWriteStream|rm|unlink|rename|mkdir|rmdir|copyFile)\s*\(/g },
  { id: 'node-fs', re: /\bnode:fs\b/g },
  // ② 网络写
  { id: 'http-post', re: /\b(?:method\s*:\s*['"]POST['"]|['"]POST['"])\s*[,)]/g },
  { id: 'http-put', re: /\b(?:method\s*:\s*['"](?:PUT|PATCH|DELETE)['"]|['"](?:PUT|PATCH|DELETE)['"])\s*[,)]/g },
  // ③ 数据库写
  { id: 'sql-write', re: /\b(?:INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM)\b/g },
  { id: 'db-write', re: /\b(?:db|database|conn|connection|sql|knex|prisma|sequelize)\s*\.\s*(?:insertInto|insert|update|upsert|delete|remove|save|persist|write|create)\s*\(/g },
  // ④ KV / 对象存储写
  { id: 'kv-write', re: /\b(?:redis|memcached|cache|bucket|store|s3|blob)\w*\s*\.\s*(?:set|put|write|save|store|upload|delete|del)\s*\(/g },
  { id: 'queue-send', re: /\b(?:queue|producer|publisher|channel)\w*\s*\.\s*(?:send|publish|put|add|enqueue)\s*\(/g },
])

const IDEMPOTENCY_HINTS = Object.freeze([
  /\bidempotenc/i,
  /\bIdempotency-Key\b/,
  /\brequest[_-]?id\b/i,
  /\bdedup\w*/i,
  /\bnonce\b/i,
  /\bcorrelation[_-]?id\b/i,
  /\btransaction[_-]?id\b/i,
  /\bclient[_-]?token\b/i,
])

/**
 * 找"有写操作但本文件内没有幂等键线索"的位置。
 *
 * @param {string[]} codeLines
 * @param {string} code
 * @returns {Array<object>}
 */
export function detectIdempotencyRisks(codeLines, code) {
  const hasHint = IDEMPOTENCY_HINTS.some((re) => re.test(code))
  if (hasHint) return []
  const hits = []
  const seen = new Set()
  for (let i = 0; i < codeLines.length; i += 1) {
    const raw = codeLines[i]
    for (const pattern of WRITE_PATTERNS) {
      const re = new RegExp(pattern.re.source, pattern.re.flags)
      const match = re.exec(raw)
      if (match === null) continue
      if (seen.has(pattern.id)) continue
      seen.add(pattern.id)
      hits.push({
        ruleId: 'EC-04',
        line: i + 1,
        op: pattern.id,
        evidence: raw.trim().slice(0, 200),
        message: `本文件有写操作（${pattern.id}），但**整个文件里**没有任何幂等键线索（idempotency / request id / nonce / dedup）`,
      })
      break
    }
  }
  return hits
}

// ── EC-05 catch 吞异常且未记录 ─────────────────────────────────────────────
/** catch 块里"处理了异常"的线索：记录、重抛、返回默认值。 */
const CATCH_HANDLED = Object.freeze([
  /\b(?:logger|log)\s*\.\s*(?:error|warn|info|debug)/i,
  /\bconsole\s*\.\s*(?:error|warn|info|log)/i,
  /\btraceback\b/i,
  /\breport(?:Error|Exception)\b/,
  /\brethrow\b/i,
  /\bthrow\b/,
  /\bmetrics\.\w*(?:increment|counter)/i,
  /\bsentry\b/i,
  /\brollback\b/i,
  /\brescue\s+\w+/i,
  /\bwarn\s*\(/i,
  /\bstderr\b/i,
  /\bprint\s*\(/i,
])

/**
 * ★ 2026-11-10 收窄：catch 块的**三种口径**。
 *
 *   ① **完全空**（块里一句语句都没有，连注释都没有）⇒ **判红**
 *      —— 异常真的凭空消失了，没有任何线索说明为什么。
 *   ② **有注释说明为什么吞** ⇒ **降为候选（warn）**
 *      —— 有意为之且写清楚了（`/* 回滚失败不掩盖原始错误 *\/`），
 *      门不该骂一个写明理由的工程师；但"这个理由站不站得住"是人判 ⇒ 候选。
 *   ③ **记录了 / 重抛了 / 把异常带出去了** ⇒ **不报**。
 *
 * ★ 花括号配平的老坑：`} catch (e) {` 这一行里，那个 `}` 属于**外层的 try**，
 *   不属于 catch 块。老实现从行首开始算深度 ⇒ 块体被**截短**（切在外层 `}` 处），
 *   于是内层 catch 的注释被算到外层 catch 头上 ⇒ 误判 + 误报"有注释"。
 *   现在从 **catch 自己的 `{`** 之后开始配平，块体范围才正确。
 *
 * @param {string[]} codeLines 已剥注释与字符串的逐行代码
 * @param {string[]} [commentLines] 与 codeLines 同索引的**注释内容**行数组
 * @returns {Array<object>}
 */
export function detectSwallowedCatch(codeLines, commentLines = null) {
  const hits = []
  for (let i = 0; i < codeLines.length; i += 1) {
    const raw = codeLines[i]
    const open = /catch\s*(?:\(\s*([A-Za-z_$][\w$]*)?\s*\))?\s*\{/.exec(raw)
    if (open === null) continue
    const caught = open[1] ?? ''
    const bracePos = open.index + open[0].length - 1   // catch 自己的 `{` 所在列

    // ── 收集 catch 块体：严格按花括号配平（从 catch 的 `{` 之后开始算）──
    let depth = 1
    const body = []
    const bodyComments = []
    let closed = false
    for (let j = i; j < codeLines.length && j < i + 80; j += 1) {
      const text = codeLines[j]
      const from = j === i ? bracePos + 1 : 0
      let seg = ''
      for (let k = from; k < text.length; k += 1) {
        const ch = text[k]
        if (ch === '{') depth += 1
        else if (ch === '}') {
          depth -= 1
          seg += ch
          if (depth === 0) { closed = true; break }
          continue
        }
        seg += ch
      }
      body.push(seg)
      if (commentLines !== null) bodyComments.push(commentLines[j] ?? '')
      if (closed) break
    }
    if (!closed) continue

    const bodyText = body.join('\n')

    // ── ③ 处理过的三种口径 ──
    //   (a) 记录 / 重抛 / 上报 / 回滚 …
    const handled = CATCH_HANDLED.some((re) => re.test(bodyText))
    //   (b) **把异常带出去了**：捕获到的异常变量在块体里被用过
    //       （`return { valid: false, message: error.message }` ⇒ 错误信息传给了调用方）
    const carriedOut = caught !== ''
      && new RegExp(`\\b${caught.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(bodyText)
    if (handled || carriedOut) continue

    // ── ① 块体是否**完全空**（剥完注释与字符串后没有任何可执行语句）──
    const executable = body
      .map((l) => l.replace(/[{}]/g, '').trim())
      .filter((l) => l !== '')
    const isEmpty = executable.length === 0

    // ── ② 块体里有没有注释说明为什么吞 ──
    const commentText = bodyComments.join('\n').trim()
    const hasComment = commentText !== ''

    if (hasComment) {
      // 有注释说明为什么吞 ⇒ 降为候选，报告里写清"因何而未判红"
      const excerpt = commentText.replace(/\s+/g, ' ').trim().slice(0, 160)
      hits.push({
        ruleId: 'EC-05',
        severity: 'warn',
        line: i + 1,
        evidence: raw.trim().slice(0, 200),
        message: `catch 块里**有注释说明为什么吞**（"${excerpt}"）—— **未判红**（有意为之，但"这个理由站不站得住"需人判）`,
      })
      continue
    }

    if (isEmpty) {
      hits.push({
        ruleId: 'EC-05',
        severity: 'error',
        line: i + 1,
        evidence: raw.trim().slice(0, 200),
        message: 'catch 块**完全空** —— 既没有记录、也没有重抛、连一句注释都没有：异常凭空消失',
      })
      continue
    }

    hits.push({
      ruleId: 'EC-05',
      severity: 'error',
      line: i + 1,
      evidence: raw.trim().slice(0, 200),
      message: 'catch 块里**既没有记录、也没有重抛、也没有把异常带出去**，连一句注释都没有 —— 异常凭空消失',
    })
  }
  return hits
}

// ── EC-06 无并发保护却写共享状态 ───────────────────────────────────────────
const CONCURRENCY_HINTS = Object.freeze([
  /\bmutex\b/i,
  /\block\s*\(/i,
  /\bsemaphore\b/i,
  /\bSemaphore\b/,
  /\batomic\b/i,
  /\bqueue\s*\.\s*(?:push|add|enqueue)\b/i,
  /\benqueue\b/i,
  /\bserialize\b/i,
  /\bcritical[_-]?section\b/i,
  /\bwithLock\b/i,
  /\bRLock\b/,
  /\bthreading\b/,
  /\basyncio\s*\.\s*Lock\b/,
  /\bworker_threads\b/i,
  /\bsequencer\b/i,
  /\btransaction\b/i,
])

/**
 * 找"模块级可变变量被写，且本文件内无并发保护原语"的位置。
 *
 * @param {string[]} codeLines
 * @param {string} code
 * @returns {Array<object>}
 */
/**
 * Java 特有形态检测（2026-11-26 新增，T-3 迭代目标）。
 *
 * 只做**确定性事实**：文件里出现了这个写法、且同一文件里找不到对应保护。
 * 语义细节（这个 Optional 是不是真 Optional）静态判不了 ⇒ 一律**候选（warn）**，
 * 只有"流/连接没关"这种纯事实才判 error。
 *
 * @param {string[]} codeLines
 * @param {string} code 整份代码（做"文件内有没有对应保护"判断）
 * @param {string} filePath
 * @returns {Array<object>}
 */
export function detectJavaRisks(codeLines, code, filePath = "") {
  if (!/\.(?:java|kt|kts|scala)$/i.test(filePath)) return []
  const hits = []
  const seen = new Set()

  // 文件级"有没有对应保护"
  const hasOptionalGuard = /\b(?:isPresent|ifPresent|orElse|orElseGet|orElseThrow|map|filter)\s*\(/.test(code)
  const hasTryBlock = /\btry\s*(?:\(|\{)/.test(code)
  const hasTryWithResources = /\btry\s*\(/.test(code)
  const hasManualClose = /\.close\s*\(\s*\)/.test(code)

  // 会抛 checked/unchecked 的解析调用
  const PARSE_CALL = /\b(?:Integer|Long|Short|Byte|Double|Float)\.(?:parseInt|parseLong|parseShort|parseByte|parseDouble|parseFloat)\s*\(|new\s+BigDecimal\s*\(/
  // 需要关闭的资源
  const RESOURCE_NEW = /new\s+(?:FileInputStream|FileOutputStream|FileReader|FileWriter|BufferedReader|BufferedWriter|PrintWriter|Scanner|RandomAccessFile)\s*\(/

  for (let i = 0; i < codeLines.length; i += 1) {
    const raw = codeLines[i]
    const line = i + 1

    // EC-08：Optional.get() 无守卫
    //
    //   ★ 2026-11-26 二修：首版"任何无参 .get() 都报"在真实 Java 库上**接近 100% 假红** ——
    //     chain-cloud 38 条全是 `ThreadLocal.get()`（返回 null，不抛）和 hutool `JSON.get()`。
    //     Java 里无参 `.get()` 最常见的根本不是 Optional ⇒ 必须收窄到**能看出类型是 Optional**。
    //
    //   新判据（两条任一）：
    //     a) 文件里有 `Optional<T> name` 声明 ⇒ 对 `name.get()` 报候选
    //     b) 文件里 `Optional.of/empty/ofNullable` 赋给 name ⇒ 对 `name.get()` 报候选
    //   判不出的（ThreadLocal/JSON/自定义容器）**一律不报** —— 宁可漏，不制造噪音。
    if (!hasOptionalGuard) {
      const getMatch = /\.\s*get\s*\(\s*\)/.exec(raw)
      if (getMatch !== null) {
        const receiver = /([A-Za-z_]\w*)\s*\.\s*get\s*\(\s*\)/.exec(raw)?.[1] ?? ""
        const declaredOptional = receiver !== "" && new RegExp(`Optional\\s*<[^>]*>\\s*${receiver}\\b`).test(code)
        const assignedOptional = receiver !== "" && new RegExp(`\\b${receiver}\\s*=\\s*Optional\\.`).test(code)
        if (declaredOptional || assignedOptional) {
          const key = `EC-08:${i}`
          if (!seen.has(key)) {
            seen.add(key)
            hits.push({
              ruleId: "EC-08",
              severity: "warn",
              line,
              evidence: raw.trim().slice(0, 200),
              message: `Optional 变量 ${receiver} 直接 .get() —— 容器为空时抛 NoSuchElementException；本文件内未发现 isPresent/orElse/orElseThrow 一类守卫`,
            })
          }
          continue
        }
      }
    }

    // EC-09：parseInt/parseLong/BigDecimal 未包 try
    if (!hasTryBlock && PARSE_CALL.test(raw)) {
      const key = `EC-09:${i}`
      if (!seen.has(key)) {
        seen.add(key)
        hits.push({
          ruleId: "EC-09",
          severity: "warn",
          line,
          evidence: raw.trim().slice(0, 200),
          message: "数字解析调用（NumberFormatException 风险）—— 本文件内没有 try 块；非法输入会抛异常冒到上层",
        })
      }
      continue
    }

    // EC-10：流/连接未关闭（try-with-resources 缺失且无手动 close）
    if (RESOURCE_NEW.test(raw) && !hasTryWithResources && !hasManualClose) {
      const key = `EC-10:${i}`
      if (!seen.has(key)) {
        seen.add(key)
        hits.push({
          ruleId: "EC-10",
          severity: "error",
          line,
          evidence: raw.trim().slice(0, 200),
          message: "打开了需关闭的资源，但本文件既没有 try-with-resources 也没有 .close() —— 异常路径下文件句柄/连接会泄漏",
        })
      }
      continue
    }
  }
  return hits
}
export function detectSharedStateRisks(codeLines, code) {
  if (CONCURRENCY_HINTS.some((re) => re.test(code))) return []
  const hits = []
  const moduleVars = new Map()
  for (let i = 0; i < codeLines.length; i += 1) {
    const raw = codeLines[i]
    // 模块级（行首无缩进）的 let / var 声明
    const decl = /^(?:export\s+)?(?:let|var)\s+([A-Za-z_$][\w$]*)\s*(?:=|;|,)/.exec(raw)
    if (decl === null) continue
    moduleVars.set(decl[1], i + 1)
  }
  if (moduleVars.size === 0) return hits

  const seen = new Set()
  for (let i = 0; i < codeLines.length; i += 1) {
    const raw = codeLines[i]
    for (const [name, declLine] of moduleVars) {
      if (i + 1 === declLine) continue
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const assign = new RegExp(`(?:^|[^.\\w$])${escaped}\\s*(?:=|\\+=|-=|\\*=|\\/=|\\+\\+|--|\\.push\\s*\\(|\\.pop\\s*\\(|\\.set\\s*\\()`).exec(raw)
      if (assign === null) continue
      const key = `${name}:${i}`
      if (seen.has(key)) continue
      seen.add(key)
      hits.push({
        ruleId: 'EC-06',
        line: i + 1,
        variable: name,
        evidence: raw.trim().slice(0, 200),
        message: `模块级可变变量 ${name}（声明于第 ${declLine} 行）在本文件内被写，且本文件内没有任何并发保护原语（锁 / 原子 / 队列 / 事务）`,
      })
    }
  }
  return hits
}

// ── EC-07 边界用例缺失 ─────────────────────────────────────────────────────
const BOUNDARY_TOKENS = Object.freeze([
  /\bnull\b/, /\bundefined\b/, /\bNaN\b/, /\bInfinity\b/,
  /\bempty\b/i, /\bblank\b/i, /\bzero\b/i, /\bnegative\b/i,
  /\boverflow\b/i, /\boverflow\b/i, /\bmax\b/i, /\bmin\b/i,
  /\bboundary\b/i, /\bedge\b/i, /\bnullish\b/i,
  /\bconcurren\w*/i, /\bparallel\b/i, /\brace\b/i,
  /\btruncat\w*/i, /\btoo long\b/i, /\bexceed\w*/i,
])

/** 是不是测试文件。 */
export function isTestFilePath(filePath) {
  const p = filePath.toLowerCase()
  if (/(^|\/)(tests?|__tests__|spec|specs|testing)\//.test(p)) return true
  if (/\.(test|spec)\.[a-z0-9]+$/.test(p)) return true
  if (/^test_.*\.py$/.test(p)) return true
  if (/_test\.(py|go|rb|ts|js)$/.test(p)) return true
  return false
}

// ── 外部命令插拔位（PBT / 变异测试接入口）───────────────────────────────────
/**
 * 跑一组外部命令，把它们的退出码并进门的红绿。
 *
 * 口径（照 §⑤A 退出码语义表）：
 *   0                ⇒ 通过
 *   非 0             ⇒ 红（外部工具报的问题就是问题）
 *   命令不存在 / 启动失败 ⇒ 判「转人工」（exit 3），**不判通过**（§⑤B 第 6 条）
 *
 * 将来有 fast-check / hypothesis / 任何变异测试器，填进 `externalCommands` 即可。
 *
 * @param {Array<{label:string, command:string, args?:string[], cwd?:string}>} commands
 * @param {object} report
 * @param {string} root
 * @returns {Promise<Array<object>>} 外部命令的执行结果
 */
export async function runExternalCommands(commands, report, root) {
  const results = []
  for (const spec of commands ?? []) {
    const label = spec?.label ?? spec?.command ?? 'external'
    const command = spec?.command
    if (typeof command !== 'string' || command.trim() === '') {
      gap(report, `外部命令 "${label}" 缺 command —— 未执行`)
      results.push({ label, status: 'MANUAL', exitCode: null, reason: '缺 command' })
      continue
    }
    const args = Array.isArray(spec.args) ? spec.args.map((a) => String(a)) : []
    const cwd = typeof spec.cwd === 'string' && spec.cwd !== '' ? spec.cwd : root
    const child = spawn(command, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], shell: false })
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (d) => { stdout += String(d) })
    child.stderr?.on('data', (d) => { stderr += String(d) })
    const outcome = await new Promise((resolve) => {
      child.on('error', (error) => resolve({ error }))
      child.on('close', (code, signal) => resolve({ code, signal }))
    })

    if (outcome.error) {
      const reason = `${command} 启动失败：${String(outcome.error.message ?? outcome.error)}`
      line(report, 'warn', `外部命令 "${label}" 启动失败 —— 转人工（不是通过）`, { ruleId: 'EC-EXT' })
      gap(report, `外部命令 "${label}" 启动失败（${String(outcome.error.message ?? outcome.error)}）⇒ 该项未评估，转人工`)
      results.push({ label, status: 'MANUAL', exitCode: null, reason })
      continue
    }
    const code = outcome.code
    const ok = code === 0
    line(report, ok ? 'ok' : 'fail', `外部命令 "${label}" 退出码 ${code}`, { ruleId: 'EC-EXT' })
    if (!ok) {
      fail(report, {
        ruleId: 'EC-EXT',
        path: label,
        line: 0,
        message: `外部命令 "${label}" 退出码 ${code}（非 0 ⇒ 按红处理）`,
        evidence: (stderr || stdout).trim().slice(0, 400),
        remediation: '按外部工具的输出修；退出码语义见《八步质量门》§⑤A',
      })
    }
    results.push({ label, status: ok ? 'GREEN' : 'RED', exitCode: code, stdout: stdout.slice(0, 2000), stderr: stderr.slice(0, 2000) })
  }
  return results
}

// ── 主流程 ─────────────────────────────────────────────────────────────────
/**
 * 把 shebang 行清空（保留行号，避免错位）。
 *
 * ★ 2026-11-20 修 F7：`#!/usr/bin/env node` 里的 `/usr/bin/env` 会被当成除法，
 *   分母解析成 `env` ⇒ 实测给本仓自己的 7 个 CLI 各报一条 EC-01 误报。
 *   shebang 不是可执行代码 ⇒ 整行清空，不参与任何边界判定。
 *
 * @param {string[]} codeLines
 * @returns {string[]}
 */
export function blankShebang(codeLines) {
  if (!Array.isArray(codeLines) || codeLines.length === 0) return codeLines
  if (/^#!/.test(String(codeLines[0]).trim())) {
    const copy = [...codeLines]
    copy[0] = ''
    return copy
  }
  return codeLines
}

/**
 * 跑第②步边界条件门。
 *
 * @param {object} options
 * @param {string} options.root
 * @param {boolean} [options.strict] 候选级发现升级成红
 * @param {Array<object>} [options.externalCommands] 外部命令插拔位（PBT / 变异测试接入口）
 * @returns {Promise<object>} 门报告
 */
export async function runEdgeConditions(options = {}) {
  const root = options.root
  const report = createReport({
    gateId: 'edge-conditions',
    step: 2,
    title: '边界条件门（除零 / 越界 / timeout·retry / 幂等键 / 吞异常 / 共享状态）',
    root,
    command: 'node cli/edge-conditions.mjs <root> [--strict] [--external cmds.json]',
  })

  if (EDGE_RULE_IDS.length === 0) {
    gap(report, '规则表为空 —— 零规则评估，不判通过')
    return markManual(report, '规则表为空，零规则评估')
  }

  const scanned = await scanWorkspace(root, {
    includeExt: options.includeExt,
    excludePathParts: options.excludePathParts,
    onlyPaths: options.onlyPaths,
  })
  note(report, `扫描 ${scanned.files.length} 个可审文件（统计 ${JSON.stringify(scanned.stats)}）`)
  if (scanned.stats.truncated) {
    gap(report, '文件数超过上限被截断 —— 未审到的部分不在本门覆盖范围内')
  }

  const codeFiles = scanned.files.filter((f) => !/\.(md|mdx|txt|rst|adoc|json|ya?ml|toml|ini|cfg|conf)$/i.test(f.path))
  const testFiles = scanned.files.filter((f) => isTestFilePath(f.path))
  report.coverage.scannable = codeFiles.length
  note(report, `其中代码文件 ${codeFiles.length} 个、测试文件 ${testFiles.length} 个`)

  // 规则账：每条规则先记一次"已审"（规则表加载了、扫过了，就是审过了）
  for (const ruleId of EDGE_RULE_IDS) bumpRule(report, ruleId)

  let totalHits = 0

  for (const file of codeFiles) {
    const hashLang = /\.(?:py|pyi|ps1|psm1|psd1|sh|bash|zsh|rb)$/i.test(file.path)
    const stripped = hashLang
      ? stripHashCommentsAndStringsDetailed(file.text)
      : stripCommentsAndStringsDetailed(file.text)
    const { comments: commentLines } = stripped
    const codeLines = blankShebang(stripped.code)
    const code = codeLines.join('\n')
    report.coverage.audited += 1

    const hits = [
      ...detectDivisionRisks(codeLines, code, file.path),
      ...detectIndexRisks(codeLines, code),
      ...detectTimeoutRisks(codeLines, code),
      ...detectIdempotencyRisks(codeLines, code),
      ...detectSwallowedCatch(codeLines, commentLines),
      ...detectSharedStateRisks(codeLines, code),
      ...detectJavaRisks(codeLines, code, file.path),
    ]

    if (hits.length === 0) {
      line(report, 'ok', '未命中边界规则', { path: file.path })
      continue
    }

    totalHits += hits.length
    for (const hit of hits) {
      // ★ 命中自带 severity（收窄后的降级）优先；没有才回落到规则表档位。
      const severity = hit.severity ?? EDGE_SEVERITY[hit.ruleId] ?? 'error'
      const finding = {
        ruleId: hit.ruleId,
        path: file.path,
        line: hit.line,
        message: hit.message,
        evidence: hit.evidence,
        remediation: EDGE_REMEDIATION[hit.ruleId] ?? '按该规则的人工处置口径修',
      }
      if (severity === 'warn') {
        warn(report, finding)
        line(report, 'warn', hit.message, { path: file.path, line: hit.line, ruleId: hit.ruleId })
      } else {
        fail(report, finding)
        line(report, 'fail', hit.message, { path: file.path, line: hit.line, ruleId: hit.ruleId })
      }
      bumpRule(report, hit.ruleId)
    }
  }

  // ── EC-07：边界用例缺失（候选级）──────────────────────────────────────
  for (const file of testFiles) {
    const code = stripCommentsAndStrings(file.text).join('\n')
    const hasBoundary = BOUNDARY_TOKENS.some((re) => re.test(code))
    bumpRule(report, 'EC-07')
    if (hasBoundary) {
      line(report, 'ok', '测试文件里看得到边界用例线索', { path: file.path, ruleId: 'EC-07' })
      continue
    }
    warn(report, {
      ruleId: 'EC-07',
      path: file.path,
      line: 1,
      message: '测试文件里看不到任何边界输入线索（null / 空 / 0 / 极值 / 并发 / 超长）—— 候选，需人判',
      evidence: '该文件（已剥注释）里没有匹配到任何边界 token',
      remediation: '补边界用例：null / undefined / 空集合 / 0 / 负数 / 极值 / 并发 / 超长输入',
    })
    line(report, 'warn', '测试文件里看不到边界输入线索（候选）', { path: file.path, line: 1, ruleId: 'EC-07' })
  }
  if (testFiles.length === 0) {
    gap(report, '扫描到 0 个测试文件 ⇒ EC-07（边界用例缺失）无对象可判 —— 不是"通过"')
  }

  // ── 外部命令插拔位 ─────────────────────────────────────────────────────
  const external = options.externalCommands ?? []
  if (external.length === 0) {
    gap(report, '**未接任何外部命令** ⇒ PBT（属性测试）与变异测试**未评估** —— 这是本门明确不覆盖的部分（插拔位已留好：--external cmds.json）')
  } else {
    const results = await runExternalCommands(external, report, root)
    const manual = results.filter((r) => r.status === 'MANUAL')
    if (manual.length > 0) {
      gap(report, `${manual.length} 个外部命令启动失败 ⇒ 对应项目转人工（工具缺失不判通过，§⑤B 第 6 条）`)
    }
  }

  // ── 未评估项（逐条说清哪部分确定性、哪部分模型 advisory、哪部分明确不覆盖）─────
  // ── 确定性 ──────────────────────────────────────────────────────────
  gap(report, '【确定性】EC-01（除零）/ EC-03（timeout·retry）/ EC-05（catch 吞异常未记录）/ EC-06（共享状态无并发保护）'
    + '判的都是**事实形状**：文件里出现了这个写法，且在**同一文件内**找不到对应的保护 —— 同一份代码每次跑结果一致。')
  // ── 收窄口径（★ 每条降级都有理由，必须在报告里看得见）─────────────────
  gap(report, '【收窄口径 · EC-01】只对**真可能为 0** 的分母判红：字面量 0（必然除零）/ 无守卫的裸变量 / '
    + '无守卫的函数调用结果。**结构自带下界**的分母（`arr.length - 1` / `i + 1` / `x.size` / `Math.max(1, n)` / `x || 1`）'
    + '降为候选（warn），报告里逐条写明"因分母形态自带下界而未判红" —— '
    + '**判据：一个正常工程师写 `arr[i] / (arr.length - 1)` 不该被门骂。**')
  gap(report, '【收窄口径 · EC-05】catch 块**完全空**（一句语句都没有、连注释都没有）⇒ 判红；'
    + '块里**有注释说明为什么吞** ⇒ 降为候选（warn），报告里写明"因块内有注释说明而未判红"；'
    + '块里**记录了 / 重抛了 / 把异常带出去了** ⇒ 不报。')
  gap(report, '【收窄口径 · EC-04】只对**真正的状态写入**报（文件写 / 网络写 / 数据库写 / KV·队列写）；'
    + '**纯内存对象字面量构造不算写操作**（`create(...)` 这类词法命中一律不认）—— '
    + '它不改变任何外部可见的状态，重复执行无副作用 ⇒ 不需要幂等键。')
  // ── 模型 advisory ───────────────────────────────────────────────────
  gap(report, '【模型 advisory，非确定性门】EC-02（未校验索引访问）/ EC-04（缺幂等键）/ EC-07（边界用例缺失）是**候选级** —— '
    + '「这个访问到底会不会越界」「这个写操作到底要不要幂等」「这个测试到底缺不缺边界用例」是模型/人判断，'
    + '本门只报候选，默认不改变红绿（`--strict` 才升级为红）。')
  gap(report, '【模型 advisory，非确定性门】「这个 timeout 在真实网络下够不够」没判 —— 必须人判（§②第②步明写）。')
  // ── 明确不覆盖 ──────────────────────────────────────────────────────
  gap(report, '【明确不覆盖】**PBT（属性测试）与变异测试未做** —— 那是第二批之后的工程量；'
    + '本门只做词法层的确定性判据。插拔位已留好（`externalCommands`），将来有 fast-check / hypothesis / 任何变异测试器，填进去就能接上。')
  gap(report, '【明确不覆盖】跨文件的保护没判：守卫写在别的模块里，本门只看**同一文件内**。')
  gap(report, '【明确不覆盖】本门是词法层扫描，**没有数据流分析**：变量间接导致的形态会被漏掉。')
  gap(report, '【明确不覆盖】本门是**词法层**扫描：正则字面量 / 模板字符串里的 `${}` 插值已剥除，'
    + '但跨行表达式、宏、代码生成等形态**判不了**。')

  finalize(report, { strict: options.strict === true })
  return report
}

/**
 * 自检档：注入一份**坏样本**（除零 / 吞异常 / 缺 timeout / 共享状态无保护），
 * 必须能红（exit 2）。这是阴性对照，不是"设计上能红"。
 *
 * @param {string} tmpRoot
 * @returns {Promise<object>}
 */
export async function runSelfTest(tmpRoot) {
  const report = await runEdgeConditions({ root: tmpRoot, strict: false })
  report.notes.push('自检档（阴性对照）：向门注入坏样本，必须判红（exit 2）')
  report.command = 'node cli/edge-conditions.mjs --self-test'
  return report
}

