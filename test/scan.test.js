import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { scanWorkspace, shouldSkipDirectory, toPosix } from '../lib/scan.js'
import {
  extractReason, findGatePackageRoot, isInsideRoot, parseSelfDeclarations,
} from '../lib/scan.js'

async function fixture(files) {
  const root = await mkdtemp(path.join(tmpdir(), 'esg-scan-'))
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(root, relative)
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, content, 'utf8')
  }
  return root
}

test('目录忽略表：VCS / 依赖 / 构建产物 / 缓存', () => {
  for (const name of ['.git', 'node_modules', 'dist', 'coverage', '.venv', '__pycache__']) {
    assert.equal(shouldSkipDirectory(name), true, `${name} 应被忽略`)
  }
  // 点目录默认不扫，但白名单里的放行
  assert.equal(shouldSkipDirectory('.github'), false)
  assert.equal(shouldSkipDirectory('.random-hidden'), true)
  assert.equal(shouldSkipDirectory('src'), false)
})

test('路径统一 POSIX 化', () => {
  assert.equal(toPosix('src\\lib\\a.js'), 'src/lib/a.js')
  assert.equal(toPosix('src/lib/a.js'), 'src/lib/a.js')
})

test('只扫文本扩展名；二进制与超限的跳过并记账', async () => {
  const root = await fixture({
    'src/a.js': 'export const a = 1\n',
    'README.md': '# hi\n',
    'data.bin': 'x',
    'node_modules/pkg/index.js': 'module.exports = 1\n',
  })
  try {
    const scanned = await scanWorkspace(root)
    const paths = scanned.files.map((f) => f.path)
    assert.equal(paths.includes('src/a.js'), true)
    assert.equal(paths.includes('README.md'), true)
    assert.equal(paths.some((p) => p.includes('node_modules')), false)
    assert.equal(scanned.stats.ignoredDirs >= 1, true)
    // 覆盖账必须能算得出：扫了几个、跳过几个
    assert.equal(typeof scanned.stats.visited, 'number')
    assert.equal(typeof scanned.stats.skippedExtension, 'number')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('扫描是只读的：不写任何文件', async () => {
  const root = await fixture({ 'src/a.js': 'export const a = 1\n' })
  try {
    const before = await scanWorkspace(root)
    const after = await scanWorkspace(root)
    assert.deepEqual(before.files.map((f) => f.path), after.files.map((f) => f.path))
    // 派生缓存目录不该出现
    const { readdir } = await import('node:fs/promises')
    const entries = await readdir(root)
    assert.equal(entries.some((e) => e.startsWith('.dsh-eight-step-gate')), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('路径含 NUL 的文件判为二进制并跳过', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'esg-bin-'))
  try {
    await writeFile(path.join(root, 'a.js'), Buffer.from([0x61, 0x00, 0x62]))
    const scanned = await scanWorkspace(root)
    assert.equal(scanned.files.length, 0)
    assert.equal(scanned.stats.skippedBinary, 1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

// ── 自我声明标记解析（缺陷2 的底层）─────────────────────────────────────────

test('标记解析：esg:self-file 被识别，并抽出 reason', () => {
  const decl = parseSelfDeclarations('// esg:self-file reason=规则定义文件\nconst a = 1\n')
  assert.notEqual(decl.selfFile, null)
  assert.equal(decl.selfFile.line, 1)
  assert.equal(decl.selfFile.reason, '规则定义文件')
})

test('标记解析：esg:self-begin/end 圈出夹具区（含行号）', () => {
  const decl = parseSelfDeclarations([
    'const a = 1',
    '// esg:self-begin reason=坏样本夹具',
    'const API_KEY = "x"',
    '// esg:self-end',
    'const b = 2',
  ].join('\n'))
  assert.equal(decl.blocks.length, 1)
  assert.equal(decl.blocks[0].start, 2)
  assert.equal(decl.blocks[0].end, 4)
  assert.equal(decl.blocks[0].reason, '坏样本夹具')
  assert.equal(decl.unclosed, false)
})

test('标记解析：标记必须独占一行 —— 文档里提到标记名不算声明', () => {
  const decl = parseSelfDeclarations([
    '// 说明：本门使用 esg:self-file 与 esg:self-begin 标记',
    '// esg:self-file 这里是散文里提到标记名',
    'const x = "esg:self-begin"',
  ].join('\n'))
  assert.equal(decl.selfFile, null, '散文里的标记名不算声明')
  assert.equal(decl.blocks.length, 0)
})

test('标记解析：未闭合的 esg:self-begin 会被标记为 unclosed（保守，不排除）', () => {
  const decl = parseSelfDeclarations('// esg:self-begin reason=x\nconst a = 1\n')
  assert.equal(decl.unclosed, true)
  assert.equal(decl.blocks.length, 0, '未闭合不产出区间')
})

test('extractReason：没有 reason 参数时返回 null', () => {
  assert.equal(extractReason('// esg:self-begin'), null)
  assert.equal(extractReason('// esg:self-begin reason=abc'), 'abc')
})

test('isInsideRoot：判定路径是否在根目录之内', () => {
  // 路径语法跟随平台；Linux runner 不能拿 Windows 盘符路径测 path.relative。
  const root = process.platform === 'win32' ? 'C:\\a' : '/a'
  const outside = process.platform === 'win32' ? 'C:\\b' : '/b'
  assert.equal(isInsideRoot(root, root), true)
  assert.equal(isInsideRoot(root, path.join(root, 'b', 'c')), true)
  assert.equal(isInsideRoot(root, outside), false)
  assert.equal(isInsideRoot(root, path.join(root, '..', 'b')), false)
})

test('findGatePackageRoot：**扫描根内自称是门包的目录不算「门自身包」**（绕过漏洞的修复点）', async () => {
  // 攻击者伪造：文件名对、公开令牌对，但**不是本门正在运行的那一份**
  // ⇒ 门身份必须锚定到运行中的门自己（realpath + SHA-256）⇒ 不认
  const root = await fixture({
    'lib/dangerous-patterns.js': '// esg:gate-identity:dangerous-patterns\n',
    'src/a.js': 'export const a = 1\n',
  })
  try {
    const found = await findGatePackageRoot(path.join(root, 'src', 'a.js'))
    assert.equal(found, null, '扫描根内自称是门包的目录不得被认成门自身包')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('findGatePackageRoot：没有身份令牌的目录不算「门自身包」', async () => {
  const root = await fixture({
    'lib/dangerous-patterns.js': 'export const RULES = []\n',
    'src/a.js': 'export const a = 1\n',
  })
  try {
    const found = await findGatePackageRoot(path.join(root, 'src', 'a.js'))
    assert.equal(found, null, '没有身份令牌不该被认成门自身包')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('findGatePackageRoot：门自身包内（本插件目录）必须被认出来 —— 锚点不是"什么都不认"', async () => {
  const { realpath } = await import('node:fs/promises')
  const pluginRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const found = await findGatePackageRoot(path.join(pluginRoot, 'lib', 'dangerous-patterns.js'))
  assert.notEqual(found, null, '本门自身必须被认出来')
  assert.equal(path.resolve(found), path.resolve(await realpath(pluginRoot)))
})
