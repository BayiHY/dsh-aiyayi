/**
 * edit fragment 片段替换沙盘回归（1.34.5）：
 * 长条目改一句不再整条重打（今晚真机实测：整条替换重打 2KB 条目时掉内容）。
 *
 * 钉四场景：
 *  ① 正常替换：预览→confirm 落笔，只有片段那一截变了；
 *  ② 片段条目内命中多次 → 拒绝列候选；
 *  ③ 其余字节不动：逐字节断言（条目其余部分+文件其余字节全部一致）；
 *  ④ 预览不落笔（confirm 缺省零变化）。
 * 附加钉：match 须同时在条目正文命中（两头约束）、替换后条目骨架校验、
 * new-time/matches/line 与 fragment 互斥拒绝、超长条目 fragment 预览不再弹
 * forget+remember 警告。
 *
 * fixture 全在 %TEMP% 沙盘（AIYAYI_HOME 双定向），真实记忆库零改动。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)))
const libUrl = (file) => pathToFileURL(join(HERE, '..', 'lib', file)).href

const sandbox = mkdtempSync(join(tmpdir(), 'aiyayi-fragment-'))
const root = join(sandbox, 'root')
mkdirSync(join(root, 'memories', '事情'), { recursive: true })
process.env.AIYAYI_HOME = root

const { apply } = await import(libUrl('index.js'))
const { __testing: homeTesting } = await import(libUrl('home.js'))
homeTesting.setPointerPath(join(sandbox, 'pointer', 'location.json'))
mkdirSync(join(sandbox, 'pointer'), { recursive: true })
homeTesting.pointerCacheReset()
homeTesting.setOverride(undefined)

let ok = true
let passed = 0
const check = (label, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : `\n        ${String(extra)}`}`)
  if (cond) passed += 1
  if (!cond) ok = false
}

const tools = new Map()
apply({
  effect(fn) { fn(); return () => {} },
  tools: { register(def) { tools.set(def.name, def); return () => {} } },
  systemPrompt: { section() { return () => {} } },
})
const organize = tools.get('memory_organize')
const run = (args) => organize.execute(args)

/* ---------------- fixture：普通条目 + 超长条目（>1200B） ---------------- */
const CAT = join(root, 'memories', '事情', '杂记.md')
const SHORT_BODY = '汉化映射公式：addr∈[0x88,0xff] 时跳转表基址=基址★字库指针，映射完成。'
const writeCat = (longBody) => writeFileSync(CAT, [
  '# 杂记',
  '',
  '- [2026-12-01 08:00] 事情｜前面的一条普通条目。',
  `- [2026-12-02 09:00] 事情｜${longBody}`,
  '- [2026-12-03 10:00] 事情｜后面的一条普通条目。',
  '',
].join('\n'), 'utf8')
const LONG_BODY = '汉化项目的映射公式：addr∈[0x88,0xff] 时跳转表基址=基址★字库指针（重复段落）。'.repeat(28) + '待替换尾巴ABC，映射收尾。'
writeCat(LONG_BODY)

/* ---------------- 场景④：预览不落笔 ---------------- */
{
  writeCat(LONG_BODY)
  const before = readFileSync(CAT, 'utf8')
  const r = await run({ action: 'edit', fragment: true, match: '待替换尾巴ABC', content: '已替换尾巴XYZ' })
  check('④预览：preview=true 不落笔', r.preview === true && r.done === false, JSON.stringify({ preview: r.preview, done: r.done }))
  check('④预览：文件逐字节未动', readFileSync(CAT, 'utf8') === before)
  check('④预览：带旧片段/新片段/上下文', r.detail.includes('旧片段：待替换尾巴ABC') && r.detail.includes('新片段：已替换尾巴XYZ') && r.detail.includes('上下文'), r.detail)
}

/* ---------------- 场景①+③：正常替换 + 其余字节逐字节不动 ---------------- */
{
  writeCat(LONG_BODY)
  const before = readFileSync(CAT, 'utf8')
  const r = await run({ action: 'edit', fragment: true, confirm: true, match: '待替换尾巴ABC', content: '已替换尾巴XYZ' })
  check('①正常替换：done=true', r.done === true, r.detail)
  const after = readFileSync(CAT, 'utf8')
  check('③字节不动：整文件只差那一截（旧串消失、新串出现）', !after.includes('待替换尾巴ABC') && after.includes('已替换尾巴XYZ'), '')
  // 逐字节：去掉片段差后应与原文完全一致
  const idxOld = before.indexOf('待替换尾巴ABC')
  const idxNew = after.indexOf('已替换尾巴XYZ')
  check('③字节不动：片段前逐字节一致', idxOld === idxNew && before.slice(0, idxOld) === after.slice(0, idxNew))
  check('③字节不动：片段后逐字节一致', before.slice(idxOld + '待替换尾巴ABC'.length) === after.slice(idxNew + '已替换尾巴XYZ'.length))
  check('①正常替换：返回 SHA 前后对账', typeof r.beforeSha256 === 'string' && typeof r.afterSha256 === 'string' && r.beforeSha256 !== r.afterSha256, JSON.stringify({ b: r.beforeSha256, a: r.afterSha256 }))
  check('①正常替换：SHA 与盘上实况一致', r.afterSha256 === (await import('node:crypto')).createHash('sha256').update(after).digest('hex'))
  // 时间戳保留原值
  check('①正常替换：时间戳保留原值', after.includes('- [2026-12-02 09:00] 事情｜'), after.split('\n')[3]?.slice(0, 40))
}

/* ---------------- 场景②：片段在条目内命中多次 → 拒绝 ---------------- */
{
  writeCat('重复片段出现，重复片段再出现。')
  const before = readFileSync(CAT, 'utf8')
  const r = await run({ action: 'edit', fragment: true, confirm: true, match: '重复片段', content: 'X' })
  check('②条目内多次命中：拒绝', r.done === false && r.detail.includes('命中 2 次'), r.detail)
  check('②条目内多次命中：零写入', readFileSync(CAT, 'utf8') === before)
}

/* ---------------- 附加钉 ---------------- */
{
  // match 能定位条目但不是条目内片段（两头约束）
  writeCat(LONG_BODY)
  const before = readFileSync(CAT, 'utf8')
  const r1 = await run({ action: 'edit', fragment: true, match: '2026-12-01', content: 'X' })
  // match「2026-12-01」会先撞时间戳模糊匹配定位到第一条，但那条正文里没有该子串 → 0 命中拒绝
  check('附加：match 非条目内片段被拒（0 命中）', r1.done === false && readFileSync(CAT, 'utf8') === before, r1.detail)
  // 互斥：new-time / matches / line
  let mutexRejected = 0
  try { await run({ action: 'edit', fragment: true, match: '映射公式', content: 'X', 'new-time': '2026-12-20 08:00' }) } catch { mutexRejected += 1 }
  try { await run({ action: 'edit', fragment: true, match: '映射公式', content: 'X', matches: ['映射公式'] }) } catch { mutexRejected += 1 }
  try { await run({ action: 'edit', fragment: true, match: '映射公式', content: 'X', line: 4 }) } catch { mutexRejected += 1 }
  check('附加：fragment 与 new-time/matches/line 互斥拒绝（3 发）', mutexRejected === 3, String(mutexRejected))
  // 超长条目 fragment 预览不再弹 forget+remember 警告
  writeCat(LONG_BODY)
  const r2 = await run({ action: 'edit', fragment: true, match: '待替换尾巴ABC', content: 'X' })
  check('附加：超长条目 fragment 不弹整条重写警告', !r2.detail.includes('forget+remember'), r2.detail)
  // 对照：普通整条替换预览仍弹警告
  const r3 = await run({ action: 'edit', match: '待替换尾巴ABC', content: '普通整条替换的新正文' })
  check('对照：普通整条替换仍弹整条重写警告', r3.detail.includes('forget+remember'), r3.detail?.slice(0, 200))
}

console.log(`\nfragment 沙盘：${passed} PASS / ${ok ? '全绿' : '有 FAIL'}`)
rmSync(sandbox, { recursive: true, force: true })
process.exit(ok ? 0 : 1)
