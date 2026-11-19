/**
 * assertion-probe —— 第⑥步「假测试断言探针」（全池无现成件，投入产出比最高的一块自建）。
 *
 * 目标（引《AI 代码八步质量门》§②第⑥步 + §④F3）：
 *   覆盖率回答"行跑到了吗"，**断言存在性 + 断言强度**回答"测试会不会注意到回归"。
 *   本门专打一件事：**看似在测，实际没测到**。
 *
 * 本门判的（确定性，可复现）：
 *   AT-01  测试文件里**一条断言都没有**（有 test/it 但零断言）
 *   AT-02  全部断言都是**弱断言**（toBeDefined/toBeTruthy/assert.ok/assertTrue/assert.isNotNone …）
 *   AT-03  断言被**注释掉**（行注释掉的 assert.equal / 块注释掉的断言）
 *   AT-04  **吞掉的失败**：空 catch / `except AssertionError: pass` / catch 里只有注释
 *   AT-05  测试被 **skip**（`it.skip` / `@pytest.mark.skip` / `test.skip` / `@Disabled`）
 *   AT-06  **断言数减少**（同一测试文件对基线快照而言断言变少）
 *
 * 本门**不判**的（要人看 / 要别的工具）：
 *   · 断言的**值对不对**（断言了错的值也通过）—— 这是变异测试的地盘，本门只做"存在性 + 强度"体检
 *   · 覆盖率 —— 交给 `node --test --experimental-test-coverage`
 *   · 改动文件 ↔ 测试文件的**映射正确性** —— 本门只报"改了 X 但没找到对应测试文件"这个候选，
 *     到底该不该有测试是人判
 *
 * 纪律：
 *   · 弱断言 / skip / 无断言 这些是**候选**（warn），默认不改变红绿；
 *     `--strict` 档把 warn 升级成 error。理由：断言强度是模型/人都可能判错的口径，
 *     冒充确定性结论会误伤。**只有确定性事实**（无断言、断言被注释掉、失败被吞掉、断言数减少）才直接判红。
 *   · 0 findings ⇒ 报告必须显式写「未覆盖 — 复查」（§⑤B 第 5 条）。
 *   · 工具/输入缺失 ⇒ 判「转人工」（exit 3），**不判通过**（§⑤B 第 6 条）。
 */

import {
  bumpRule, createReport, fail, finalize, gap, line, markManual, note,
  skip as skipCoverage, warn,
} from './contract.js'
import { applySelfDeclarations, scanWorkspace, toLines } from './scan.js'

// ── 弱断言词表 ──────────────────────────────────────────────────────────────
// 口径：这些断言**只检查"存在/非空/类型"，不检查值**。
// 命中它们不是说代码有 bug，而是说"这个断言杀不掉变异体"。
export const WEAK_ASSERTIONS = Object.freeze([
  // JS / TS
  { id: 'toBeDefined', pattern: /\.\s*toBeDefined\s*\(/ },
  { id: 'toBeUndefined', pattern: /\.\s*toBeUndefined\s*\(/ },
  { id: 'toBeTruthy', pattern: /\.\s*toBeTruthy\s*\(/ },
  { id: 'toBeFalsy', pattern: /\.\s*toBeFalsy\s*\(/ },
  { id: 'toBeInstanceOf', pattern: /\.\s*toBeInstanceOf\s*\(/ },
  { id: 'toBeTypeOf', pattern: /\.\s*toBeTypeOf\s*\(/ },
  { id: 'toHaveProperty', pattern: /\.\s*toHaveProperty\s*\(/ },
  { id: 'toExist', pattern: /\.\s*toExist\s*\(/ },
  // node:assert / chai / jest 家族
  { id: 'assert.ok', pattern: /\bassert\s*\.\s*ok\s*\(/ },
  { id: 'assert.notOk', pattern: /\bassert\s*\.\s*notOk\s*\(/ },
  { id: 'assert.exists', pattern: /\bassert\s*\.\s*exists\s*\(/ },
  { id: 'assert.isOk', pattern: /\bassert\s*\.\s*isOk\s*\(/ },
  { id: 'assert.isNotNull', pattern: /\bassert\s*\.\s*isNotNull\s*\(/ },
  { id: 'assert.isDefined', pattern: /\bassert\s*\.\s*isDefined\s*\(/ },
  { id: 'assert.okAsync', pattern: /\bassert\s*\.\s*okAsync\s*\(/ },
  // Python
  { id: 'assertTrue', pattern: /(?<![.\w])assertTrue\s*\(/ },
  { id: 'assertIsNotNone', pattern: /(?<![.\w])assertIsNotNone\s*\(/ },
  { id: 'assertIsNone', pattern: /(?<![.\w])assertIsNone\s*\(/ },
  { id: 'self.assertTrue', pattern: /\bself\s*\.\s*assertTrue\s*\(/ },
  // Go
  { id: 'assert.NotNil', pattern: /\bassert\s*\.\s*NotNil\s*\(/ },
  // Java / JUnit
  { id: 'assertNotNull', pattern: /\bassertNotNull\s*\(/ },
  { id: 'assertThat(isNotNullValue())', pattern: /\bisNotNullValue\s*\(\s*\)/ },
  // Rust
  { id: 'assert!(is_some())', pattern: /\bassert!\s*\(\s*[\w.]*\s*\.\s*is_some\s*\(\s*\)\s*\)/ },
  // C#
  { id: 'Assert.NotNull', pattern: /\bAssert\s*\.\s*NotNull\s*\(/ },
  // Ruby
  { id: 'assert_not_nil', pattern: /\bassert_not_nil\s*\(/ },
  { id: 'refute_nil', pattern: /\brefute_nil\s*\(/ },
])

// ── 强断言词表（用来判定"这个文件至少有一条真断言"）────────────────────────
export const STRONG_ASSERTION_PATTERNS = Object.freeze([
  /\bassert\s+[^\s(=]/,                             // Python: assert cond / assert x == y
  /\bassert\s*\(/,                                  // Python: assert(x) 与 JS assert(...) 都算断言
  /\bpytest\s*\.\s*raises\s*\(/,                  // Python: pytest.raises(...)
  /self\s*\.\s*assertRaises(?:Regex)?\s*\(/,        // Python unittest: self.assertRaises(...)（异常断言算强）

  /\.\s*toBe\s*\(/,
  /\.\s*toEqual\s*\(/,
  /\.\s*toStrictEqual\s*\(/,
  /\.\s*toContain\s*\(/,
  /\.\s*toContainEqual\s*\(/,
  /\.\s*toMatch\s*\(/,
  /\.\s*toMatchObject\s*\(/,
  /\.\s*toHaveLength\s*\(/,
  /\.\s*toHaveLength\s*\(/,
  /\.\s*toHaveProperty\s*\([^)]*[,)]/,
  /\.\s*toThrow\s*\(/,
  /\.\s*toBeGreaterThan\s*\(/,
  /\.\s*toBeLessThan\s*\(/,
  /\.\s*toBeCloseTo\s*\(/,
  /\.\s*resolves\s*\.\s*toBe\s*\(/,
  /\.\s*rejects\s*\.\s*toThrow\s*\(/,
  /\bassert\s*\.\s*(?:strictEqual|strictEqual|equal|deepEqual|deepStrictEqual|notEqual|strictNotEqual|match|throws|doesNotThrow|rejects|doesNotReject)\s*\(/,
  /\bassertEqual\s*\(/,
  /\bassertNotEqual\s*\(/,
  /\bassertAlmostEqual\s*\(/,
  /\bassertIn\s*\(/,
  /\bassertRegex\s*\(/,
  /\bassertRaises\s*\(/,
  /\bassert_equals\s*\(/,
  /\bexpect\s*\(\s*[\w.]+\s*\)\s*\.\s*(?:not\s*\.)?to\s*(?:be|equal|have|match)\b/,
  /\brequire\s*\.\s*equal\s*\(/,
  /\brequire\s*\.\s*deepEqual\s*\(/,
  /\brequire\s*\.\s*notEqual\s*\(/,
  /\bExpect\s*\(\s*[\w.]+\s*\)\s*\.\s*To\s*Equal\s*\(/,
  /\brequire\s*\.\s*equal\s*\(/,
  /\bassert\s*\.\s*strictEqual\s*\(/,
  /\bExpect\s*\(.*\)\s*\.To\s*Be\s*\(/,
])

// ── 强断言（用于判定"这条是有效断言"）────────────────────────────────────
// 上面那份词表偏杂；判定"强"用下面这一份**收窄**后的清单。
export const STRONG_ASSERTION = Object.freeze([
  /\bassert\s+[^\s(=]/,                             // Python: assert cond / assert x == y
  /\bassert\s*\(/,                                  // Python: assert(x) 与 JS assert(...) 都算断言
  /\bpytest\s*\.\s*raises\s*\(/,                  // Python: pytest.raises(...)
  /self\s*\.\s*assertRaises(?:Regex)?\s*\(/,        // Python unittest: self.assertRaises(...)（异常断言算强）

  /\.\s*toBe\s*\(/,
  /\.\s*toEqual\s*\(/,
  /\.\s*toStrictEqual\s*\(/,
  /\.\s*toContain\s*\(/,
  /\.\s*toContainEqual\s*\(/,
  /\.\s*toMatch\s*\(/,
  /\.\s*toMatchObject\s*\(/,
  /\.\s*toHaveLength\s*\(/,
  /\.\s*toThrow\s*\(/,
  /\.\s*toBeGreaterThan(?:OrEqual)?\s*\(/,
  /\.\s*toBeLessThan(?:OrEqual)?\s*\(/,
  /\.\s*toBeCloseTo\s*\(/,
  /\.\s*resolves\s*\.\s*toBe\s*\(/,
  /\.\s*rejects\s*\.\s*toThrow\s*\(/,
  /\bassert\s*\.\s*(?:strictEqual|equal|deepEqual|deepStrictEqual|notEqual|strictNotEqual|match|throws|doesNotThrow|rejects|doesNotReject)\s*\(/,
  /\bassertEqual\s*\(/,
  /\bassertNotEqual\s*\(/,
  /\bassertAlmostEqual\s*\(/,
  /\bassertIn\s*\(/,
  /\bassertRegex\s*\(/,
  /\bassertRaises\s*\(/,
  /\bassert_equals\s*\(/,
  /\bexpect\s*\(\s*[\w.$]+\s*\)\s*\.\s*(?:not\s*\.)?to\s*(?:be|equal|have|match)\b/,
  /\bExpect\s*\(\s*[\w.]+\s*\)\s*\.\s*To\s*(?:Be|Equal|Contain|Match)\s*\(/,
])

// ── 测试用例声明（"这里有一个测试"）────────────────────────────────────────
export const TEST_CASE_PATTERNS = Object.freeze([
  /\b(?:it|test|describe)\s*\(\s*['"`]/,            // it('...') / test("...") / describe('...')
  /\b(?:it|test)\s*\.\s*(?:skip|todo|only)\s*\(/,     // it.skip(...)
  /\b(?:it|test)\s*\.\s*each\s*\(/,                    // test.each
  /\bdef\s+test_\w+\s*\(/,                            // python
  /\bclass\s+\w*Test\w*\s*[({]/,                      // python unittest class
  /\bfunc\s+Test\w*\s*\(/,                            // go
  /\b(?:public\s+)?void\s+\w+\s*\(\s*\)\s*\{/,         // java-ish (弱，靠 @Test 补)
  /@(?:Test|ParameterizedTest|RepeatedTest)\b/,        // junit
  /#\[(?:test|tokio::test)\]/,                        // rust
  /\b(?:it|test|specify)\s*\(/,                        // rspec
  /\b(?:describe|context|it)\s*['"`]?/,                // jasmine/mocha 变体
  /\bRSpec\.describe\s*\(/,
  /\b(?:it|test)\s*\(/,                                // 兜底：it( / test(
])

// ── skip / 禁用标记 ────────────────────────────────────────────────────────
export const SKIP_PATTERNS = Object.freeze([
  { id: 'it.skip', pattern: /(?<![.\w])it\s*\.\s*skip\s*\(/ },
  { id: 'test.skip', pattern: /(?<![.\w])test\s*\.\s*skip\s*\(/ },
  { id: 'describe.skip', pattern: /(?<![.\w])describe\s*\.\s*skip\s*\(/ },
  { id: 'it.todo', pattern: /(?<![.\w])it\s*\.\s*todo\s*\(/ },
  { id: 'test.todo', pattern: /(?<![.\w])test\s*\.\s*todo\s*\(/ },
  { id: 'pytest.mark.skip', pattern: /@pytest\.mark\.(?:skip|skipif)\b/ },
  { id: 'pytest.mark.xfail', pattern: /@pytest\.mark\.xfail\b/ },
  { id: 'unittest.skip', pattern: /@unittest\.skip\b/ },
  { id: 'junit.disabled', pattern: /@Disabled\b/ },
  { id: 'junit.ignore', pattern: /@Ignore\b/ },
  { id: 'go.skip', pattern: /\bt\s*\.\s*Skip\s*\(/ },
  { id: 'rust.ignore', pattern: /#\[ignore\]/ },
  { id: 'rspec.skip', pattern: /\b(?:it|describe)\s+\.\s*skip\b/ },
  { id: 'mocha.pending', pattern: /\b(?:it|describe)\s*\.\s*pending\s*\(/ },
  { id: 'jest.skip', pattern: /\b(?:it|test|describe)\s*\.\s*skip(?:If)?\s*\(/ },
  { id: 'pytest.skip-call', pattern: /\bpytest\.skip\s*\(/ },
  { id: 'node-test-skip', pattern: /\b(?:it|test)\s*\.\s*skip\s*\(/ },
])

// ── 吞掉失败的形态 ─────────────────────────────────────────────────────────
export const SWALLOWED_FAILURE_PATTERNS = Object.freeze([
  { id: 'empty-catch', pattern: /catch\s*(?:\([^)]*\))?\s*\{\s*\}/, reason: '空 catch：异常被吞掉，断言失败也不报' },
  { id: 'pass-only-catch', pattern: /catch\s*(?:\([^)]*\))?\s*\{\s*pass\s*\}/, reason: 'catch 里只有 pass：失败被吞掉' },
  { id: 'comment-only-catch', pattern: /catch\s*(?:\([^)]*\))?\s*\{\s*(?:\/\/[^\n]*|\/\*[\s\S]*?\*\/)\s*\}/, reason: 'catch 里只有注释：失败被吞掉' },
  { id: 'except-pass', pattern: /^\s*except\s+[A-Za-z_.]*(?:\s*,\s*[A-Za-z_.\s]*)?\s*:\s*pass\b/m, reason: 'except 分支只有 pass：失败被吞掉' },
  { id: 'except-assertionerror-pass', pattern: /^\s*except\s+AssertionError[^\n:]*:\s*pass\b/m, reason: 'except AssertionError: pass —— 断言失败被显式吞掉' },
  { id: 'except-bare-pass', pattern: /^\s*except\s*:\s*pass\b/m, reason: '裸 except: pass：任何异常都被吞掉' },
  { id: 'except-assertionerror-continue', pattern: /^\s*except\s+AssertionError[^\n:]*:\s*(?:continue\b)/m, reason: 'except AssertionError: continue —— 断言失败被跳过' },
  { id: 'ruby-rescue-pass', pattern: /rescue\s*(?:=>\s*\w+)?\s*(?:;|\n)\s*end\b/, reason: 'rescue 分支为空：失败被吞掉（需人工确认）' },
  { id: 'go-recover-silent', pattern: /recover\s*\(\s*\)\s*;?\s*$/, reason: 'recover() 未处理：panic 被吞掉' },
  { id: 'catch-ignore-comment', pattern: /catch\s*(?:\([^)]*\))?\s*\{\s*\/\/\s*ignore/, reason: 'catch 里写 ignore：失败被吞掉' },
])

// ── 注释掉的断言 ───────────────────────────────────────────────────────────
// 口径：行内出现 `//` 之后跟着断言调用（行注释），或整行被 `/* */` 包住。
export const COMMENTED_ASSERTION_PATTERNS = Object.freeze([
  { id: 'line-comment', pattern: /^\s*\/\/.*\b(?:assert|expect|should)\b.*\(/ },
  { id: 'block-comment-single', pattern: /^\s*\/\*.*\b(?:assert|expect|should)\b.*\*\/\s*$/ },
  { id: 'trailing-line-comment', pattern: /^\s*(?!.*\/\/).*\/\/.*\b(?:assert|expect|should)\b.*\(/ },
])

/** 判断这行是不是纯注释行。 */
function isCommentLine(lineText) {
  const trimmed = lineText.trim()
  if (trimmed === '') return true
  if (trimmed.startsWith('//')) return true
  if (trimmed.startsWith('#')) return true
  if (trimmed.startsWith('*')) return true
  if (trimmed.startsWith('/*')) return true
  return false
}

/** 把行里的字符串字面量挖掉，避免注释掉的字符串里的 "assert(" 被误判。 */
function stripStringLiterals(lineText) {
  return lineText
    .replace(/'(?:\\.|[^'\\])*'/g, "''")
    .replace(/"(?:\\.|[^"\\])*"/g, '""')
    .replace(/`(?:\\.|[^`\\])*`/g, '``')
}

/**
 * 判断一行里有没有断言调用（不限强弱）。
 *
 * @param {string} raw 原始行文本
 * @returns {Array<{kind:'strong'|'weak', id:string}>}
 */
export function detectAssertions(raw) {
  const text = stripStringLiterals(raw)
  const hits = []
  for (const rule of WEAK_ASSERTIONS) {
    if (rule.pattern.test(text)) hits.push({ kind: 'weak', id: rule.id })
  }
  for (const pattern of STRONG_ASSERTION) {
    if (pattern.test(text)) {
      hits.push({ kind: 'strong', id: 'strong' })
      break
    }
  }
  // 同一行既是弱又是强（罕见）：以强为准
  const strong = hits.filter((h) => h.kind === 'strong')
  if (strong.length > 0) return [strong[0]]
  return hits
}

/**
 * 判断这行是不是一个"测试用例声明"。
 */
export function detectTestCase(raw) {
  const text = stripStringLiterals(raw)
  return TEST_CASE_PATTERNS.some((p) => p.test(text))
}

/**
 * 判断这行是不是被注释掉的断言。
 */
export function detectCommentedAssertion(raw) {
  const trimmed = raw.trim()
  if (trimmed === '') return null
  if (trimmed.startsWith('//')) {
    const body = trimmed.replace(/^\/\/\s*/, '')
    return /\b(?:assert|expect|should)\b.*\(/.test(body) ? { id: 'line-comment' } : null
  }
  if (trimmed.startsWith('#')) {
    const body = trimmed.replace(/^#\s*/, '')
    return /\b(?:assert|expect|should)\b.*\(/.test(body) ? { id: 'line-comment' } : null
  }
  if (trimmed.startsWith('/*') && trimmed.endsWith('*/')) {
    const body = trimmed.slice(2, -2)
    return /\b(?:assert|expect|should)\b.*\(/.test(body) ? { id: 'block-comment-single' } : null
  }
  return null
}

/**
 * 判断这行是不是"吞掉的失败"。
 *
 * 注意：**跨行的空 catch 判不出来**（`catch {` 与 `}` 落在两行），
 * 所以真正的判定在 `detectSwallowedFailuresInFile`（按整份文件文本扫，位置换算成行号）。
 */
export function detectSwallowedFailure(raw) {
  for (const rule of SWALLOWED_FAILURE_PATTERNS) {
    if (rule.pattern.test(raw)) return rule
  }
  return null
}

/**
 * 在**整份文件文本**上找"吞掉的失败"，并把匹配位置换算成行号。
 *
 * 为什么不在逐行层做：空 catch 的 `catch {` 与 `}` 常常不在同一行
 * （格式化过的代码几乎都这样），逐行正则必然漏。
 */
export function detectSwallowedFailuresInFile(text) {
  const hits = []
  for (const rule of SWALLOWED_FAILURE_PATTERNS) {
    const re = new RegExp(rule.pattern.source, rule.pattern.flags.includes('g') ? rule.pattern.flags : `${rule.pattern.flags}g`)
    let match
    while ((match = re.exec(text)) !== null) {
      if (match[0] === '') {
        re.lastIndex += 1
        continue
      }
      const line = text.slice(0, match.index).split('\n').length
      hits.push({ line, id: rule.id, reason: rule.reason, column: match.index })
      if (hits.length > 200) break
    }
  }
  // 同一位置只留一条（不同规则可能同时匹配同一段）
  const seen = new Set()
  const unique = []
  for (const h of hits.sort((a, b) => a.line - b.line)) {
    const key = `${h.line}:${h.id}`
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(h)
  }
  return unique
}

/**
 * 判断这行是不是 skip/禁用标记。
 */
export function detectSkip(raw) {
  for (const rule of SKIP_PATTERNS) {
    if (rule.pattern.test(raw)) return rule
  }
  return null
}

/**
 * 是不是测试文件（路径判据）。
 */
export function isTestFile(filePath) {
  const p = filePath.toLowerCase()
  if (/(^|\/)(tests?|__tests__|spec|specs|testing)\//.test(p)) return true
  if (/\.(test|spec)\.[a-z0-9]+$/.test(p)) return true
  if (/^test_.*\.py$/.test(p)) return true
  if (/_test\.(py|go|rb|ts|js)$/.test(p)) return true
  if (/\btests?\.(py|go|rb)$/.test(p)) return true
  if (/(^|\/)conftest\.py$/.test(p)) return true
  return false
}

/**
 * 是不是"被测的源码文件"（非测试文件、非配置/文档/生成物）。
 */
export function isSourceFile(filePath) {
  if (isTestFile(filePath)) return false
  const p = filePath.toLowerCase()
  if (/\.(json|ya?ml|toml|ini|cfg|conf|md|txt|lock)$/.test(p)) return false
  if (/(^|\/)(docs?|examples?|scripts?|tools?)\//.test(p)) return false
  if (/\.(min|bundle)\.[a-z0-9]+$/.test(p)) return false
  return true
}

/**
 * 源码文件 → 可能的测试文件候选（按命名约定猜，**不是真相**）。
 *
 * 覆盖两种常见布局：
 *   · 同级目录：`src/foo.ts` → `src/foo.test.ts`
 *   · 顶层测试目录：`src/foo.ts` → `test/foo.test.ts` / `tests/foo.test.ts` / `__tests__/foo.test.ts`
 */
export function guessTestCandidates(sourcePath) {
  const out = []
  const base = sourcePath.split('/').pop() ?? ''
  const dir = sourcePath.includes('/') ? sourcePath.slice(0, sourcePath.lastIndexOf('/')) : ''
  const stem = base.replace(/\.[^.]+$/, '')
  const ext = base.slice(stem.length)

  // 同级目录
  out.push(`${dir}/${stem}.test${ext}`)
  out.push(`${dir}/${stem}_test${ext}`)
  out.push(`${dir}/${stem}${ext}.test`)

  // 顶层测试目录（源码在 src/ 下时最常见）
  for (const testDir of ['test', 'tests', '__tests__', 'spec']) {
    out.push(`${testDir}/${stem}.test${ext}`)
    out.push(`${testDir}/${stem}_test${ext}`)
    out.push(`${testDir}/${stem}${ext}.test`)
    out.push(`${testDir}/${stem}.spec${ext}`)
  }
  return out
}

/**
 * 找源码文件对应的测试文件。
 *
 * 先按完整候选路径精确匹配；找不到时，**放宽到"同名 basename"** ——
 * 因为很多仓的测试文件放在 `test/` 下但不带目录前缀（例如 `src/user.ts` ↔ `test/user.test.ts`，
 * 候选路径拼对了但仓库里其实是 `tests/user.spec.ts`）。放宽匹配只用于"找到了哪个测试文件"的提示，
 * 结论仍带真实路径，不臆造。
 *
 * @param {string} sourcePath 相对 POSIX 路径
 * @param {Set<string>} testPathSet 仓库里所有测试文件的路径集合
 * @returns {string|null} 命中的测试文件路径
 */
export function findTestFor(sourcePath, testPathSet) {
  const candidates = guessTestCandidates(sourcePath)
  for (const c of candidates) {
    if (testPathSet.has(c)) return c
  }
  // 放宽：basename 匹配（忽略目录）
  const base = sourcePath.split('/').pop() ?? ''
  const stem = base.replace(/\.[^.]+$/, '')
  const ext = base.slice(stem.length)
  const wanted = new Set([`${stem}.test${ext}`, `${stem}_test${ext}`, `${stem}.spec${ext}`, `${stem}${ext}.test`])
  for (const testPath of testPathSet) {
    const testBase = testPath.split('/').pop() ?? ''
    if (wanted.has(testBase)) return testPath
  }
  return null
}

/**
 * 审一个测试文件，返回该文件的断言体检结果。
 *
 * @param {{path:string, text:string}} file
 * @returns {object} 单文件体检
 */
export function auditTestFile(file) {
  const rows = toLines(file.text)
  const assertions = []      // {line, kind, id}
  const commented = []       // {line, id}
  const swallowed = []      // {line, id, reason}
  const skips = []          // {line, id}
  const testCases = []      // {line}

  // 吞掉的失败按**整份文件文本**扫（跨行的空 catch 只有这样才抓得到）。
  swallowed.push(...detectSwallowedFailuresInFile(file.text))

  for (let i = 0; i < rows.length; i += 1) {
    const raw = rows[i]
    const number = i + 1

    const commentedHit = detectCommentedAssertion(raw)
    if (commentedHit !== null) {
      commented.push({ line: number, id: commentedHit.id })
      continue // 注释掉的断言**不算**有效断言
    }

    const skipHit = detectSkip(raw)
    if (skipHit !== null) {
      skips.push({ line: number, id: skipHit.id })
    }

    if (detectTestCase(raw)) testCases.push({ line: number })

    for (const assertion of detectAssertions(raw)) {
      assertions.push({ line: number, kind: assertion.kind, id: assertion.id })
    }
  }

  const strong = assertions.filter((a) => a.kind === 'strong')
  const weak = assertions.filter((a) => a.kind === 'weak')

  return {
    path: file.path,
    lines: rows.length,
    testCases: testCases.length,
    assertionCount: assertions.length,
    strongCount: strong.length,
    weakCount: weak.length,
    assertions,
    commented,
    swallowed,
    skips,
    weakOnly: assertions.length > 0 && strong.length === 0,
    noAssertion: testCases.length > 0 && assertions.length === 0,
  }
}

// ── 断言探针的规则号清单 ───────────────────────────────────────────────────
/** 本门管哪几条规则（规则账按这个清单出，空清单 = 零规则评估 = 不能判绿）。 */
export const ASSERTION_RULE_IDS = Object.freeze([
  'AT-01', // 零断言
  'AT-02', // 全弱断言
  'AT-03', // 断言被注释掉
  'AT-04', // 失败被吞掉
  'AT-05', // 测试被 skip
  'AT-06', // 断言数减少
  'AT-MAP-01', // 改动文件找不到对应测试
])

/**
 * 跑第⑥步断言探针。
 *
 * @param {object} options
 * @param {string} options.root 被审项目根目录
 * @param {string[]} [options.changedFiles] 改动文件（相对路径）；给出时只审"改动的文件 + 它们的测试候选"
 * @param {string} [options.baselineFile] 断言数基线 JSON（{ "<path>": <assertionCount> }）
 * @param {boolean} [options.strict] warn 升级成 error
 * @param {boolean} [options.selfTest] 自检档：注入坏样本，必须红
 * @returns {Promise<object>} 门报告
 */
export async function runAssertionProbe(options = {}) {
  const root = options.root
  const report = createReport({
    gateId: 'assertion-probe',
    step: 6,
    title: '假测试断言探针（测试文件 ↔ 断言存在性与强度）',
    root,
    command: 'node cli/assertion-probe.mjs <root> [--changed f1,f2] [--baseline base.json] [--strict]',
  })

  const scanned = await scanWorkspace(root, { onlyPaths: options.onlyPaths })
  const testFiles = scanned.files.filter((f) => isTestFile(f.path))
  const sourceFiles = scanned.files.filter((f) => isSourceFile(f.path))

  // F4 对策：零规则评估必须被识别，而不是绿得莫名其妙。
  if (ASSERTION_RULE_IDS.length === 0) {
    gap(report, '规则表为空 —— 零规则评估，不判通过')
    return markManual(report, '规则表为空，零规则评估')
  }

  report.coverage.scannable = testFiles.length
  note(report, `扫描到 ${scanned.files.length} 个可审文件：测试文件 ${testFiles.length} 个、源码文件 ${sourceFiles.length} 个`)
  note(report, `扫描统计：${JSON.stringify(scanned.stats)}`)

  if (scanned.stats.truncated) {
    gap(report, `文件数超过上限被截断（maxFiles=20000）—— 未审到的部分不在本门覆盖范围内`)
  }

  // ── 1. 改动文件 ↔ 测试文件映射 ─────────────────────────────────────────
  const changed = (options.changedFiles ?? []).map((p) => p.replace(/\\/g, '/'))
  const changedSet = new Set(changed)
  const testPathSet = new Set(testFiles.map((f) => f.path))
  const baseline = options.baseline ?? null

  if (changed.length > 0) {
    for (const changedPath of changed) {
      if (!changedSet.has(changedPath)) continue
      const isTest = isTestFile(changedPath)
      if (isTest) {
        line(report, 'ok', `改动文件本身是测试文件，直接进断言体检`, { path: changedPath })
        continue
      }
      const candidates = guessTestCandidates(changedPath)
      const hit = findTestFor(changedPath, testPathSet)
      if (hit !== null) {
        line(report, 'ok', `改动文件找到对应测试文件`, { path: changedPath, related: hit })
      } else {
        warn(report, {
          ruleId: 'AT-MAP-01',
          path: changedPath,
          line: 0,
          message: `改动了源码但没找到对应的测试文件（按命名约定猜的候选：${candidates.slice(0, 4).join(' / ') || '无'}）—— 是否该补测试需人判`,
        })
        line(report, 'warn', `改动了源码但没找到对应测试文件（候选命名约定下也找不到）`, { path: changedPath, ruleId: 'AT-MAP-01' })
      }
      bumpRule(report, 'AT-MAP-01')
    }
  } else {
    gap(report, '未提供 --changed 改动文件清单 ⇒ 「改动 ↔ 测试」映射未评估（本门只审全量测试文件的断言体检）')
  }

  // ── 2. 逐个测试文件做断言体检 ──────────────────────────────────────────
  const perFile = []
  for (const file of testFiles) {
    // ★ 2026-11-20 修 F8：先处理**自我声明**（夹具排除），再看断言。
    //
    //   为什么：本门自己的测试里会把"坏样本"写成字符串喂给检测器
    //   （例如 `try { } catch { }` 的模板串、注释掉的 `// assert…`），
    //   扫文件文本时会把这些**夹具**当成被审代码 ⇒ 误报 AT-03/AT-04。
    //
    //   修法不是"测试文件一律降级"（那会把真漏测的测试也放过），而是沿用
    //   危险模式门已有的 `esg:self-file` / `esg:self-begin…end` 机制：
    //   **显式声明 + realpath/SHA-256 硬锚定**，门外的声明一律不予采信。
    const declared = await applySelfDeclarations({
      root,
      filePath: file.path,
      absolutePath: file.absolute,
      text: file.text,
    })
    if (declared.rejected !== null) {
      line(report, 'info', `自我声明不予采信（${declared.rejected.reason}）—— 该文件照常审查`, { path: file.path })
    }
    for (const b of declared.blocks) {
      skipCoverage(report, `${file.path}:${b.start}-${b.end}`, `esg:self-begin/end 区间排除：${b.evidence}`)
      line(report, 'skip', `排除区间 ${b.start}-${b.end}：${b.reason ?? '(未写理由)'}`, { path: file.path })
    }
    if (declared.excludeWholeFile) {
      skipCoverage(report, file.path, `esg:self-file 整份排除：${declared.wholeFileReason}`)
      line(report, 'skip', `排除整份文件：${declared.wholeFileReason}`, { path: file.path })
      continue
    }

    const audit = auditTestFile({ ...file, text: declared.text })
    perFile.push(audit)

    if (audit.testCases === 0) {
      // 路径像测试文件，但里面没有识别到测试用例声明 —— 只记账，不判红
      skipCoverage(report, file.path, '路径像测试文件，但里面没有识别到测试用例声明（跳过断言体检）')
      continue
    }

    // 这一行进了断言体检 ⇒ 计入"已审"（不管有没有命中）
    report.coverage.audited += 1

    // 规则账：每条规则都记一次"已审 1 个文件"，这样**没命中也能看出审了什么**
    for (const ruleId of ASSERTION_RULE_IDS) {
      bumpRule(report, ruleId)
    }

    // AT-01：一条断言都没有（确定性事实 ⇒ 红）
    // 注意：**不 continue** —— 同一个文件可能同时命中 AT-03/AT-04/AT-05，
    // 早退会让后面的规则漏报（第一版就踩了这个坑）。
    if (audit.noAssertion) {
      fail(report, {
        ruleId: 'AT-01',
        path: file.path,
        line: audit.testCases[0]?.line ?? 1,
        message: `测试文件有 ${audit.testCases} 个用例声明但零断言 —— 看着在测，实际什么都没测`,
        evidence: `用例声明 ${audit.testCases} 个 / 断言 0 条`,
        remediation: '补真断言（比较具体值，不是只判存在/非空）',
      })
      line(report, 'fail', `用例 ${audit.testCases} 个、断言 0 条 —— 看着在测，实际没测到`, { path: file.path, ruleId: 'AT-01' })
      bumpRule(report, 'AT-01')
    } else if (audit.weakOnly) {
      // AT-02：全是弱断言（候选 ⇒ warn，strict 升级）
      warn(report, {
        ruleId: 'AT-02',
        path: file.path,
        line: audit.assertions[0]?.line ?? 1,
        message: `${audit.assertions.length} 条断言全是弱断言（只判存在/非空/类型，杀不掉变异体）`,
        evidence: `弱断言：${[...new Set(audit.assertions.map((a) => a.id))].join('、')}`,
        remediation: '改成比较具体值的断言（toBe/toEqual/assertEqual…）',
      })
      line(report, 'warn', `${audit.assertions.length} 条断言全为弱断言（${[...new Set(audit.assertions.map((a) => a.id))].slice(0, 3).join('、')}…）`, { path: file.path, ruleId: 'AT-02' })
      bumpRule(report, 'AT-02')
    }

    // AT-03：断言被注释掉（确定性事实 ⇒ 红）
    for (const c of audit.commented) {
      fail(report, {
        ruleId: 'AT-03',
        path: file.path,
        line: c.line,
        message: `断言被注释掉了 —— 这一行现在不产生任何校验`,
        evidence: `注释形态 ${c.id}`,
        remediation: '取消注释，或删掉这条断言（留着注释掉的断言 = 假测试的温床）',
      })
      line(report, 'fail', `断言被注释掉（${c.id}）`, { path: file.path, line: c.line, ruleId: 'AT-03' })
      bumpRule(report, 'AT-03')
    }

    // AT-04：吞掉的失败（确定性事实 ⇒ 红）
    for (const s of audit.swallowed) {
      fail(report, {
        ruleId: 'AT-04',
        path: file.path,
        line: s.line,
        message: `失败被吞掉：${s.reason}`,
        evidence: `形态 ${s.id}`,
        remediation: '让失败冒出来（重新抛出 / 断言失败即 fail）',
      })
      line(report, 'fail', `失败被吞掉：${s.reason}`, { path: file.path, line: s.line, ruleId: 'AT-04' })
      bumpRule(report, 'AT-04')
    }

    // AT-05：测试被 skip（候选 ⇒ warn）
    for (const s of audit.skips) {
      warn(report, {
        ruleId: 'AT-05',
        path: file.path,
        line: s.line,
        message: `测试被跳过/禁用（${s.id}）—— 这一段现在不产生任何校验`,
        evidence: `形态 ${s.id}`,
        remediation: '确认是有意跳过（写明理由）还是漏网',
      })
      line(report, 'warn', `测试被跳过/禁用（${s.id}）`, { path: file.path, line: s.line, ruleId: 'AT-05' })
      bumpRule(report, 'AT-05')
    }

    // AT-06：断言数减少（相对基线 ⇒ 红）
    if (baseline !== null) {
      const key = file.path
      const before = baseline[key]
      if (typeof before === 'number') {
        if (audit.assertionCount < before) {
          fail(report, {
            ruleId: 'AT-06',
            path: file.path,
            line: 1,
            message: `断言数减少：${before} → ${audit.assertionCount}（少了 ${before - audit.assertionCount} 条）`,
            evidence: `基线 ${before} 条 / 当前 ${audit.assertionCount} 条`,
            remediation: '恢复被删的断言，或在需求映射表里说明为什么可以少',
          })
          line(report, 'fail', `断言数减少 ${before} → ${audit.assertionCount}`, { path: file.path, line: 1, ruleId: 'AT-06' })
          bumpRule(report, 'AT-06')
        } else {
          line(report, 'ok', `断言数未减少（基线 ${before} → 当前 ${audit.assertionCount}）`, { path: file.path, ruleId: 'AT-06' })
          bumpRule(report, 'AT-06')
        }
      }
    }

    if (audit.strongCount > 0) {
      line(report, 'ok', `断言 ${audit.assertionCount} 条（强 ${audit.strongCount} / 弱 ${audit.weakCount}）`, { path: file.path })
    }
  }

  if (baseline === null) {
    gap(report, '未提供断言数基线 ⇒ AT-06（断言数减少）未评估')
  }

  // ── 3. 覆盖账收口 ──────────────────────────────────────────────────────
  // 非测试文件**不在 scannable 里**（scannable = 可审的测试文件数），
  // 所以它们不是"跳过"，是"本门不管这个对象"。记在未评估项里，不污染覆盖账。
  const nonTestCount = scanned.files.length - testFiles.length
  if (nonTestCount > 0) {
    gap(report, `${nonTestCount} 个非测试文件不在本门审阅范围（本门只审测试文件里的断言）`)
  }

  if (testFiles.length === 0) {
    gap(report, '本次扫描到 0 个测试文件 ⇒ AT-01~AT-06 全部无对象可判（不是"通过"）')
    line(report, 'info', '本次扫描到 0 个测试文件 —— 无对象可判')
  }

  // ── 4. 未评估项（模型/人才能判的部分，明写）──────────────────────────
  gap(report, '断言的**值**对不对没判（断言了错的值也通过）—— 那是变异测试的地盘，本门只做存在性与强度体检')
  gap(report, '覆盖率没算 —— 用 `node --test --experimental-test-coverage` 单独跑；覆盖率高 ≠ 测得住回归')
  gap(report, '「这个断言该不该存在」属模型/人判断，本门只报候选 —— **模型 advisory，非确定性门**')

  finalize(report, { strict: options.strict === true })
  return report
}

/**
 * 自检档：注入一份**坏样本**（零断言 + 注释掉的断言 + 空 catch + skip），
 * 必须能红（exit 2）。这是阴性对照，不是"设计上能红"。
 *
 * @param {string} tmpRoot 坏样本所在的临时目录
 * @returns {Promise<object>} 门报告
 */
export async function runSelfTest(tmpRoot) {
  const report = await runAssertionProbe({
    root: tmpRoot,
    changedFiles: ['src/payment.js'],
    strict: false,
  })
  report.notes.push('自检档（阴性对照）：向门注入坏样本，必须判红（exit 2）')
  report.command = 'node cli/assertion-probe.mjs --self-test'
  return report
}

