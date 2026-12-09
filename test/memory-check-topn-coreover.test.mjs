/**
 * 检索优化轮收尾 R3-c/R3-d（2026-12-09/10）：check topN 排序 + 核心超限醒目提示。
 *
 * R3-a/R3-b 核实结论在本仓历史：read-docs 中文路径归一化修复（normalizeWinPath）与
 * edit/forget 失配模糊候选（nearMatches/fuzzyCandidates）都已在提交 8f66731 落地、
 * 随 v1.30.3 发布——本文件不重复覆盖（CJK 回归见 memory-readdocs-cjkpath.test.mjs）。
 *
 * R3-c 验四件事：
 *  1. 默认（不传 topN）：顺序保持 PC2 原序（扫描序），行为与旧版一致；
 *  2. topN=3：suspects 只剩 3 条、按字节降序、detail 带 topN 说明；
 *  3. suspects 每条带 bytes（schema 新增字段）；
 *  4. 默认输出行带字节数（新增信息，排序口径可见）。
 *
 * R3-d 验四件事：
 *  5. 核心超 MAX_CORE_CHARS（12000 字符）时 tree 第一行出 ⚠⚠ 超限行（带当前字符数与上限）；
 *  6. check 的 detail 同样出 ⚠⚠ 超限行（tree/check 双入口）；
 *  7. 缩回限内后 tree/check 都不再出该行（不误报）；
 *  8. tree only:"warn" 也带超限行（预警态不漏）。
 *
 * fixture 全在 %TEMP% 沙盘（AIYAYI_HOME + 指路文件双定向），绝不碰真实记忆库。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)))
const libUrl = (file) => pathToFileURL(join(HERE, '..', 'lib', file)).href

const sandbox = mkdtempSync(join(tmpdir(), 'aiyayi-r3-'))
const root = join(sandbox, 'root')
mkdirSync(join(root, 'memories', '事情'), { recursive: true })
process.env.AIYAYI_HOME = root

const { apply } = await import(libUrl('index.js'))
const { __testing: homeTesting } = await import(libUrl('home.js'))

homeTesting.setPointerPath(join(sandbox, 'pointer', 'location.json'))
mkdirSync(join(sandbox, 'pointer'), { recursive: true })
homeTesting.pointerCacheReset()
homeTesting.setOverride(undefined)

const tools = new Map()
apply({
  effect(fn) {
    fn()
    return () => {}
  },
  tools: {
    register(def) {
      tools.set(def.name, def)
      return () => {}
    },
  },
  systemPrompt: {
    section() {
      return () => {}
    },
  },
})

const organize = (args) => tools.get('memory_organize').execute(args)

// ── 夹具：12 条超长条目（>1200 字节，尺寸各异带序号标记），总量超 MAX_CORE_CHARS ──
// 每条形如 "- [2026-12-0X 10:00] 事情｜R3超长条目NN<填充>"；注意 .length 按字符数
// （CJK 1 字符/字，UTF-8 3 字节/字），要超 12000 字符得上量。
const longEntries = []
for (let i = 1; i <= 12; i += 1) {
  const padLen = 1400 - i * 40 - 60
  const line = `- [2026-12-0${(i % 9) + 1} 10:00] 事情｜R3超长条目${String(i).padStart(2, '0')}：${'实'.repeat(padLen)}`
  longEntries.push(line)
}
const CORE_OVER = ['# 记忆', '', ...longEntries, ''].join('\n')
if (CORE_OVER.length <= 12000) throw new Error(`夹具没超限：${CORE_OVER.length} 字符（要 >12000）`)
writeFileSync(join(root, 'memory.md'), CORE_OVER, 'utf8')
writeFileSync(join(root, 'memories', '事情', '杂记.md'), '# 事情\n\n- [2026-12-08 09:00] 事情｜普通长度的小条目\n', 'utf8')

let ok = true
const check = (label, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : `\n        ${String(extra)}`}`)
  if (!cond) ok = false
}
const coreBytesOf = (line) => Buffer.byteLength(line.trim(), 'utf8')

// ═══ R3-c ═══

// (1) 默认：PC2 原序（全部 long 且 hasDocs:false → 稳定 = 扫描序），第一条是夹具第一条。
const def = await organize({ action: 'check', path: 'core' })
check('R3-c 默认：suspects 12 条', def.suspects.length === 12, `实际 ${def.suspects.length}`)
check('R3-c 默认：顺序=扫描序（PC2 稳定）', def.suspects[0].line === 3 && def.suspects[11].line === 14, `首条 line=${def.suspects[0]?.line}`)
check('R3-c 默认：detail 无 topN 字样', !def.detail.includes('topN='))

// (2) topN=3：字节降序取前 3。
const top3 = await organize({ action: 'check', path: 'core', topN: 3 })
check('R3-c topN：suspects 只剩 3 条', top3.suspects.length === 3, `实际 ${top3.suspects.length}`)
check('R3-c topN：字节降序（1400-40 起的递减）', top3.suspects[0].bytes === coreBytesOf(longEntries[0]) && top3.suspects[1].bytes > top3.suspects[2].bytes, JSON.stringify(top3.suspects.map((s) => s.bytes)))
check('R3-c topN：detail 带说明与总数', top3.detail.includes('topN=3') && top3.detail.includes('可疑条目 12 条'), top3.detail.split('\n')[2])
check('R3-c topN：detail 只显 3 条（第 4 条不在）', !top3.detail.includes('R3超长条目04'))

// (3) bytes 字段在。
check('R3-c bytes：每条带字节数且与行一致', def.suspects.every((s, i) => s.bytes === coreBytesOf(longEntries[i])), JSON.stringify(def.suspects.map((s) => s.bytes)))

// (4) 默认输出行带字节数（展示用全角括号）。
check('R3-c 展示：默认行带（N 字节）', /（\d{3,} 字节）/.test(def.detail), def.detail.split('\n').find((line) => line.includes('字节')) ?? '')

// ═══ R3-d ═══

// (5) tree：核心超限 → 第一行 ⚠⚠。
const treeOver = await organize({ action: 'tree' })
check('R3-d tree：超限行在第一行且带数字', treeOver.detail.split('\n')[0].includes('⚠⚠ 核心记忆超限') && treeOver.detail.includes(String(CORE_OVER.length)) && treeOver.detail.includes('12000'), treeOver.detail.split('\n')[0])

// (6) check：同样带超限行。
check('R3-d check：超限行在 detail 前部', def.detail.split('\n')[0].includes('⚠⚠ 核心记忆超限'), def.detail.split('\n')[0])

// (8) tree only:warn 也带。
const treeWarn = await organize({ action: 'tree', only: 'warn' })
check('R3-d only:warn：超限行不漏', treeWarn.detail.includes('⚠⚠ 核心记忆超限'))

// (7) 缩回限内 → 双入口都不再报。
writeFileSync(join(root, 'memory.md'), '# 记忆\n\n- [2026-12-09 10:00] 事情｜缩回限内的小核心\n', 'utf8')
const treeOk = await organize({ action: 'tree' })
check('R3-d tree：限内不误报', !treeOk.detail.includes('核心记忆超限'), treeOk.detail.split('\n')[0])
const checkOk = await organize({ action: 'check', path: 'core' })
check('R3-d check：限内不误报', !checkOk.detail.includes('核心记忆超限'))
check('R3-d check：限内且无可疑给明话', checkOk.suspects.length === 0 && checkOk.detail.includes('没有可疑条目'), checkOk.detail.split('\n')[0])

rmSync(sandbox, { recursive: true, force: true })
if (!ok) {
  console.log('\nFAIL：有断言没过')
  process.exit(1)
}
console.log('\nOK memory-check-topn-coreover：全部通过')
