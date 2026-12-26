/**
 * MEMFIX-1226 复现+回归脚本：recall mode:"timeline" + regex 崩溃
 *
 * 根因（已定位 lib/index.js execute L5118-5123）：
 *   timeline 分支假设 searchResult 恒为 [{score,item}]（searchAll wantScores=true 的形状），
 *   对它 .map((hit) => hit.item)；但 regex 路径走 recallRegex 返回裸条目数组
 *   → hit.item === undefined → 聚合 L5151 stampKey(undefined.time) 抛
 *   "Cannot read properties of undefined (reading 'time')"。
 *   连带雷：regex 条目自带 line/abs，output schema 的 entries/timeline item
 *   additionalProperties:false + required 四字段 → 原样进结果也会被 schema 拒。
 *
 * 修法（最小刀法）：
 *   ① entries 提取不再对 regex 路径套 hit.item；
 *   ② wantScores && regexHit 分支把 timeline/entries item 裁剪成四标准字段。
 *
 * 用法：node test-memfix1226.mjs  （fixture 全在 %TEMP% 沙盘，不碰真实记忆库）
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)))
const libUrl = (file) => pathToFileURL(join(HERE, "..", "lib", file)).href

delete process.env.DSH_WEB_URL
delete process.env.DSH_PORT

const sandbox = mkdtempSync(join(tmpdir(), 'aiyayi-memfix1226-'))
const root = join(sandbox, 'root')
mkdirSync(join(root, 'memories', '事情'), { recursive: true })
mkdirSync(join(root, 'memories', '用户'), { recursive: true })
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

const recall = (args) => tools.get('recall').execute(args)

// ── 夹具：带日期条目 + 无日期条目（time=''，regex 与 query 双通路都命中）──
const CORE = ['# 记忆', '', '- [2026-12-09 22:32] 事情｜今晚的实验有你陪', ''].join('\n')
const THING = [
  '# 检索优化',
  '',
  '- [2026-12-08 10:00] 事情｜时间线测试第一条（有你）',
  '- [23:30] 事情｜无日期条目（有你）',
  '',
].join('\n')
const USER = ['# 用户', '', '- [2026-12-01 09:00] 用户｜无关条目', ''].join('\n')

writeFileSync(join(root, 'memory.md'), CORE, 'utf8')
writeFileSync(join(root, 'memories', '事情', '检索优化.md'), THING, 'utf8')
writeFileSync(join(root, 'memories', '用户', '口味.md'), USER, 'utf8')

let ok = true
const check = (label, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : `\n        ${String(extra)}`}`)
  if (!cond) ok = false
}
const four = (o) => Object.keys(o).sort().join(',')

console.log('=== A. 复现：regex + mode:"timeline" ===')
let crashMsg = ''
let aResult = null
try {
  aResult = await recall({ mode: 'timeline', regex: '有你', limit: 30 })
  console.log('未崩，返回 total =', aResult.total)
} catch (err) {
  crashMsg = err.message
  console.log('CRASH:', crashMsg)
}
check('A2 修复后应不崩且返回 timeline 数组', aResult !== null && Array.isArray(aResult.timeline), crashMsg)

console.log('\n=== B. 回归：不崩后的形状与内容 ===')
if (aResult) {

  check('B1 total=3（两带日期+一无日期）', aResult.total === 3, `got ${aResult.total}`)
  check('B2 entries item 全部四标准字段', aResult.entries.every((e) => four(e) === 'content,kind,time,where'), JSON.stringify(aResult.entries[0]))
  check('B3 timeline 只收带日期条目（2 条，无日期的降级不入线）', aResult.timeline.length === 2, `got ${aResult.timeline?.length}`)
  check('B4 timeline 升序（12-08 10:00 → 12-09 22:32）',
    aResult.timeline?.[0]?.time === '2026-12-08 10:00' && aResult.timeline?.[1]?.time === '2026-12-09 22:32',
    JSON.stringify(aResult.timeline?.map((t) => t.time)))
  check('B5 timelineNote 带降级计数说明', typeof aResult.timelineNote === 'string' && aResult.timelineNote.includes('未入线'), aResult.timelineNote)
  const undated = aResult.entries.find((e) => e.time === '23:30')
  check('B6 无日期条目保留在 entries（纯时刻头 time 原样保留）', undated !== undefined && undated.content.includes('无日期'), JSON.stringify(undated))
}

console.log('\n=== C. 回归：query + mode:"timeline"（原正常路径不回归）===')
const cResult = await recall({ mode: 'timeline', query: '有你', limit: 30 })
check('C1 不崩且 timeline=2', Array.isArray(cResult.timeline) && cResult.timeline.length === 2, JSON.stringify(cResult.timeline?.map((t) => t.time)))
check('C2 query 路径 item 四标准字段', cResult.entries.every((e) => four(e) === 'content,kind,time,where'))

console.log('\n=== D. 回归：regex 不带 mode（原正常路径不回归）===')
const dResult = await recall({ regex: '有你', limit: 30 })
check('D1 不崩、无 timeline 字段、total=3', dResult.timeline === undefined && dResult.total === 3, JSON.stringify({ total: dResult.total, hasTl: dResult.timeline !== undefined }))
check('D2 regex 默认路径 item 四标准字段', dResult.entries.every((e) => four(e) === 'content,kind,time,where'))

console.log('\n=== E. 回归：query 不带 mode ===')
const eResult = await recall({ query: '有你', limit: 30 })
check('E1 不崩、total=3', eResult.total === 3, `got ${eResult.total}`)

console.log('\n=== F. 边界：regex+timeline 全是无日期条目 ===')
writeFileSync(join(root, 'memory.md'), '# 记忆\n\n- [09:12] 事情｜只有时刻（有你）\n', 'utf8')
writeFileSync(join(root, 'memories', '事情', '检索优化.md'), '# 检索优化\n\n- [23:30] 事情｜分类里的纯时刻（有你）\n', 'utf8')
writeFileSync(join(root, 'memories', '用户', '口味.md'), '# 用户\n\n- [2026-12-01 09:00] 用户｜无关条目\n', 'utf8')
const fResult = await recall({ mode: 'timeline', regex: '有你', limit: 30 })
check('F1 不崩', true)
check('F2 timeline 空、note 带未入线计数', Array.isArray(fResult.timeline) && fResult.timeline.length === 0 && fResult.timelineNote.includes('未入线'), fResult.timelineNote)

console.log('\n' + (ok ? '=== 全部通过 ===' : '=== 有 FAIL ==='))
process.exit(ok ? 0 : 1)
