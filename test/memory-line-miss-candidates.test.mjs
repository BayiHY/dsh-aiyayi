/**
 * Bug C 补强回归（2026-12-10 1.30.9）：edit/forget 的 line 定位失配时列邻行候选。
 *
 * 背景（硌手清单 case4/补2 的延伸）：match 失配的模糊候选 8f66731 已修
 * （fuzzyEntries），但 line 失配仍只报"不是条目行"零线索——行号漂移（上一轮
 * 刚 forget/edit 过、或凭旧 read 报的行号）是 line 失配最常见病因。
 * 补强：失配行号 ±5 内最近的 ≤3 条条目行候选（带真实行号），直接挑行号重试。
 *
 * 同时钉住 8f66731 的 match 失配候选不回退（fuzzyCandidates 仍出）。
 * fixture 全在 %TEMP% 沙盘，真实记忆库零改动。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)))
const libUrl = (file) => pathToFileURL(join(HERE, '..', 'lib', file)).href

const sandbox = mkdtempSync(join(tmpdir(), 'aiyayi-linemiss-'))
const root = join(sandbox, 'root')
mkdirSync(join(root, 'memories'), { recursive: true })
process.env.AIYAYI_HOME = root

const { apply } = await import(libUrl('index.js'))
const { __testing: homeTesting, coreFile } = await import(libUrl('home.js'))
homeTesting.setPointerPath(join(sandbox, 'pointer', 'location.json'))
mkdirSync(join(sandbox, 'pointer'), { recursive: true })
homeTesting.pointerCacheReset()
homeTesting.setOverride(undefined)

let ok = true
const check = (label, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : `\n        ${String(extra)}`}`)
  if (!cond) ok = false
}

const tools = new Map()
apply({
  effect(fn) { fn(); return () => {} },
  tools: { register(def) { tools.set(def.name, def); return () => {} } },
  systemPrompt: { section() { return () => {} } },
})
const organize = tools.get('memory_organize')
const edit = (args) => organize.execute({ action: 'edit', confirm: true, ...args })
const forget = (args) => organize.execute({ action: 'forget', confirm: true, ...args })

const CATEGORY = join(root, 'memories', '事情', '杂记.md')
const CAT_BASE = [
  '# 杂记',
  '',
  '- [2026-12-01 08:00] 事情｜甲条目：第一行内容。',
  '- [2026-12-02 08:00] 事情｜乙条目：第二行内容。',
  '这是一行结构说明（非条目行）。',
  '',
  '- [2026-12-05 08:00] 事情｜丙条目：隔了空行的第三条。',
  '- [2026-12-06 08:00] 事情｜丁条目：第四条内容。',
  '',
].join('\n')
function seed() {
  mkdirSync(join(root, 'memories', '事情'), { recursive: true })
  writeFileSync(CATEGORY, CAT_BASE, 'utf8')
  writeFileSync(join(root, 'memory.md'), '# 阿依娅伊的核心记忆\n\n<!-- schema: v2 -->\n> 条目行\n\n', 'utf8')
  writeFileSync(join(root, 'rules.md'), '# 规则\n\n', 'utf8')
  writeFileSync(join(root, 'index.md'), '<!-- 索引 -->\n事情/杂记：x\n<!-- /索引 -->\n', 'utf8')
}
const read = (file) => readFileSync(file, 'utf8')

console.log('\n=== 1. edit：line 失配列邻行候选 ===')
seed()
const snapshot = read(CATEGORY)
{
  // 行 5 是结构行——line 定位失配
  const r = await edit({ path: '事情/杂记', line: 5, content: '不该落笔' })
  check('line 失配 → done:false 且零字节不动', r.done === false && read(CATEGORY) === snapshot)
  check('报错含失配说明', /line=5 .*不是条目行/.test(r.detail ?? ''), String(r.detail ?? '').slice(0, 120))
  check('列出邻行候选（附近的条目行）', /附近的条目行/.test(r.detail ?? ''), String(r.detail ?? '').slice(0, 300))
  check('候选带真实行号+最近条目排第一（第 4 行乙条目）', /1\) 第 4 行｜.*乙条目/.test(r.detail ?? ''), String(r.detail ?? '').slice(0, 300))
  check('候选跨过空行/结构行找到条目（第 7 行丙条目）', /丙条目/.test(r.detail ?? ''), String(r.detail ?? '').slice(0, 300))
}
{
  // 按候选行号重试 → 命中落笔（闭环）
  const r = await edit({ path: '事情/杂记', line: 4, content: '乙条目：已按候选行号重试改正。' })
  check('按候选行号重试 → 命中', r.done === true, JSON.stringify(r.detail ?? '').slice(0, 120))
  check('改的是乙条目那行', read(CATEGORY).includes('已按候选行号重试改正'))
}

console.log('\n=== 2. forget：line 失配同样列候选 ===')
seed()
{
  const r = await forget({ path: '事情/杂记', line: 6 })
  check('forget line 失配 → done:false', r.done === false)
  check('forget 也列邻行候选', /附近的条目行/.test(r.detail ?? ''), String(r.detail ?? '').slice(0, 300))
  check('文件零字节不动', read(CATEGORY) === CAT_BASE)
}

console.log('\n=== 3. 候选上限与排序（最近优先，≤3 条） ===')
seed()
{
  const r = await edit({ path: '事情/杂记', line: 1, content: 'x' }) // 行 1 是标题
  const matches = [...String(r.detail ?? '').matchAll(/\d+\) 第 (\d+) 行/g)].map((m) => Number(m[1]))
  check('候选 ≤3 条', matches.length > 0 && matches.length <= 3, JSON.stringify(matches))
  check('最近的条目行排第一（第 3 行甲条目）', matches[0] === 3, JSON.stringify(matches))
}

console.log('\n=== 4. 8f66731 的 match 失配候选不回退 ===')
seed()
{
  const r = await edit({ path: '事情/杂记', match: '完全不存在的一段话 zzz', content: 'x' })
  check('match 真零命中 → 仍报"没有近似匹配"（行为不回退）', r.done === false && /没有近似匹配/.test(r.detail ?? ''), String(r.detail ?? '').slice(0, 120))
}
{
  // match 措辞失配的 fuzzyCandidates 走全库扫描（不带 path）；沙盘里只有这一份
  // 档案，8f66731 的同款输入在这里应给出候选或真零命中——两者都合法，
  // 关键是"零线索裸失败"不回退：detail 必须给指引（候选或"没有近似匹配"二选一）。
  const r = await edit({ match: '用户讲了他自己的事、你们有了约定', content: 'x' })
  const hasFuzzy = (r.fuzzyCandidates ?? []).length > 0
  const hasExplicitNone = /没有近似匹配/.test(r.detail ?? '')
  check('match 措辞失配 → 有候选或明说没有（零线索裸失败不回退）', r.done === false && (hasFuzzy || hasExplicitNone), `fuzzy=${(r.fuzzyCandidates ?? []).length}`)
}

process.on('exit', () => {
  try { rmSync(sandbox, { recursive: true, force: true }) } catch { /* 清理失败不盖结果 */ }
})
console.log(`\n${ok ? 'ALL PASS' : 'SOME FAILED'}`)
process.exit(ok ? 0 : 1)
