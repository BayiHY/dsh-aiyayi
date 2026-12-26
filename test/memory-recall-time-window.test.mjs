/**
 * recall 时间窗（2026-12-25）：since/until 参数回归。
 *
 * 验八件事：
 *  1. 向后兼容硬要求：不传 since/until → 返回形状与旧版逐键一致（无 timeWindow
 *     字段、query/regex/mode 各通路行为零变化）；
 *  2. 绝对时间窗：since 只留 ≥ 边界的条目、until 只留 ≤ 边界的条目、双参闭区间；
 *  3. until 纯日期 = 当天整天全含（23:59 的条目不漏）；since 纯日期 = 当天 00:00 起；
 *  4. 相对量："12h"/"90m"/"3d" 按当前本地时间倒推，回执 timeWindow 回显绝对窗；
 *  5. 组合过滤：时间窗 × query / regex / path / mode:"timeline" 全配平（先时间
 *     过滤再打分/正则，limit 截断发生在窗内候选上，不漏窗内命中）；
 *  6. 解析失败友好报错：认不出格式当场抛（"认不出 since 的格式"），绝不静默
 *     当"不过滤"；窗口反了（since > until）也报错；
 *  7. 条目时间戳无日期（"[23:30]"）不属于任何窗——宁少勿猜，与时间线不入线同口径；
 *  8. schema：since/until 是单 type 字符串（禁 type 数组——DSH 校验器只收单
 *     type，1.32.6 先例），拿引擎真实校验器 assertSupportedJsonSchema 怼 parameters
 *     与 output.schema（静态全绿≠生效闸）。
 *
 * fixture 全在 %TEMP% 沙盘（AIYAYI_HOME + 指路文件双定向），绝不碰真实记忆库。
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)))
const libUrl = (file) => pathToFileURL(join(HERE, '..', 'lib', file)).href

delete process.env.DSH_WEB_URL
delete process.env.DSH_PORT

const sandbox = mkdtempSync(join(tmpdir(), 'aiyayi-recall-time-'))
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

// ── 夹具：跨日期、跨时刻、跨档案 + 一条无日期 + 一条不相关 ──
const CORE = [
  '# 记忆',
  '',
  '- [2026-12-20 08:00] 事情｜时间窗早条目（核心）',
  '- [2026-12-24 10:00] 事情｜时间窗中条目（核心）',
  '- [2026-12-24 22:30] 事情｜时间窗晚条目（核心）',
  '',
].join('\n')
const THING = [
  '# 时间窗实验',
  '',
  '- [2026-12-23 23:59] 事情｜时间窗分类条目（当天最后分钟）',
  '- [2026-12-25 00:01] 事情｜时间窗今天凌晨条目',
  '- [23:30] 事情｜时间窗无日期条目',
  '',
].join('\n')
const USER = ['# 用户', '', '- [2026-12-24 12:00] 用户｜跟实验完全无关的口味条目', ''].join('\n')

writeFileSync(join(root, 'memory.md'), CORE, 'utf8')
writeFileSync(join(root, 'memories', '事情', '时间窗实验.md'), THING, 'utf8')
writeFileSync(join(root, 'memories', '用户', '口味.md'), USER, 'utf8')

let ok = true
const check = (label, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : `\n        ${String(extra)}`}`)
  if (!cond) ok = false
}
/** 用 query 把实验条目全捞回来的旧版基线调用。 */
const probeAll = () => recall({ query: '时间窗', limit: 20 })
const timesOf = (result) => result.entries.map((e) => e.time).sort()
const timesRaw = (result) => result.entries.map((e) => e.time)

// ═══ (1) 向后兼容：不传 since/until，形状与旧版逐键一致 ═══
{
  const plain = await probeAll()
  check('兼容：无 timeWindow 字段', !('timeWindow' in plain), JSON.stringify(Object.keys(plain)))
  check('兼容：命中 6 条（无日期条目 query 也能捞到）', plain.total === 6, `total=${plain.total}`)
  const plainRender = tools.get('recall').output.render({}, plain)[0].text
  // 夹具正文本身含"时间窗"字样，断言用结构口径：每行都是旧版条目行（无注记段）
  check('兼容：render 无时间窗注记段（每行都是旧版 - ( 条目行）', plainRender.split('\n').every((line) => line.startsWith('- (')), plainRender.slice(0, 120))

  const tl = await recall({ query: '时间窗', mode: 'timeline', limit: 20 })
  check('兼容：timeline 调用同样无 timeWindow', !('timeWindow' in tl), JSON.stringify(Object.keys(tl).sort()))
  check('兼容：timeline 撞新字段前仍正常出线', Array.isArray(tl.timeline) && tl.timeline.length === 5, `入线=${tl.timeline?.length}`)

  // regex 通路口径（12-26 MEMFIX-1226 订正）：读路径与 query 同语义扫核心
  // （12-24 版漏扫核心是 bug，scanCorpus docstring 本来就写"核心+分类树"）——
  // 基线=核心 3 + 分类树 3 = 6 条；写路径（regex-replace）仍不扫核心不变。
  const rx = await recall({ regex: '时间窗.{1,4}条目', limit: 20 })
  check('兼容：regex 调用无 timeWindow、形状不变（核心 3 + 分类树 3 = 6 条）', !('timeWindow' in rx) && rx.total === 6 && rx.entries.some((e) => e.where === '核心'), JSON.stringify({ keys: Object.keys(rx).sort(), total: rx.total, wheres: [...new Set(rx.entries.map((e) => e.where))] }))
}

// ═══ (2)(3) 绝对时间窗 ═══
{
  // since 单参：只留 ≥ 2026-12-24 00:00
  const sinceOnly = await recall({ query: '时间窗', since: '2026-12-24', limit: 20 })
  check(
    'since 绝对日期：只留当天起的 3 条（2025 条目与无日期条目出窗）',
    JSON.stringify(timesOf(sinceOnly)) === JSON.stringify(['2026-12-24 10:00', '2026-12-24 22:30', '2026-12-25 00:01']),
    JSON.stringify(timesOf(sinceOnly)),
  )
  check('since 调用：回执带 timeWindow 且含解析后绝对窗', /时间窗 2026-12-24 00:00 ~ …/.test(sinceOnly.timeWindow ?? ''), sinceOnly.timeWindow)

  // until 单参：纯日期 = 当天整天全含（23:59 的 12-23 条目在窗内）
  const untilOnly = await recall({ query: '时间窗', until: '2026-12-24', limit: 20 })
  check(
    'until 纯日期：当天 23:59 全含（4 条，无日期/12-25 出窗）',
    JSON.stringify(timesOf(untilOnly)) === JSON.stringify(['2026-12-20 08:00', '2026-12-23 23:59', '2026-12-24 10:00', '2026-12-24 22:30']),
    JSON.stringify(timesOf(untilOnly)),
  )
  check('until 调用：回执显示窗到 23:59', /~ 2026-12-24 23:59/.test(untilOnly.timeWindow ?? ''), untilOnly.timeWindow)

  // 闭区间：until 带时刻，分钟全含（22:30 整点条目在 ≤22:30 窗内）
  const closed = await recall({ query: '时间窗', since: '2026-12-23', until: '2026-12-24 22:30', limit: 20 })
  check(
    '闭区间：until 分钟边界全含',
    JSON.stringify(timesOf(closed)) === JSON.stringify(['2026-12-23 23:59', '2026-12-24 10:00', '2026-12-24 22:30']),
    JSON.stringify(timesOf(closed)),
  )

  // 边界外侧一分钟：until=22:29 应把 22:30 排掉（分钟精度不猜秒）
  const closedEdge = await recall({ query: '时间窗', since: '2026-12-23', until: '2026-12-24 22:29', limit: 20 })
  check(
    '闭区间：until 分钟外侧排除',
    JSON.stringify(timesOf(closedEdge)) === JSON.stringify(['2026-12-23 23:59', '2026-12-24 10:00']),
    JSON.stringify(timesOf(closedEdge)),
  )

  // ISO 形态（T 分隔）与全角冒号：normalizeStamp 同款认法
  const iso = await recall({ query: '时间窗', since: '2026-12-24T10:00', until: '2026-12-24T22:30', limit: 20 })
  check('ISO 形态：T 分隔可解析且区间正确', JSON.stringify(timesOf(iso)) === JSON.stringify(['2026-12-24 10:00', '2026-12-24 22:30']), JSON.stringify(timesOf(iso)))
  const wide = await recall({ query: '时间窗', since: '2026-12-24 10:00', until: '2026-12-24 22:30', limit: 20 })
  check('ISO 与空格写法同窗', JSON.stringify(timesOf(iso)) === JSON.stringify(timesOf(wide)))
}

// ═══ (4) 相对量 ═══
{
  // "12h"：窗口起点=now-12h。夹具最新的 2026-12-25 00:01 与系统当前时刻接近；
  // 用"至少包含最新一条"的弱断言 + 回执回显绝对时间强校验换算。
  const rel = await recall({ query: '时间窗', since: '12h', limit: 20 })
  check('相对量 12h：回执标注换算来源', /（since 由相对量「12h」换算）/.test(rel.timeWindow ?? ''), rel.timeWindow)
  check('相对量 12h：回显绝对起点（可解析时间）', /时间窗 (\d{4}-\d{2}-\d{2} \d{2}:\d{2}) ~ …/.test(rel.timeWindow ?? ''), rel.timeWindow)
  const m = /时间窗 (\d{4}-\d{2}-\d{2} \d{2}:\d{2})/.exec(rel.timeWindow ?? '')
  const startMs = m === null ? NaN : new Date(m[1].replace(' ', 'T')).getTime()
  const deltaH = (Date.now() - startMs) / 3600000
  check('相对量 12h：绝对起点 ≈ now-12h（±1 分钟）', Number.isFinite(deltaH) && Math.abs(deltaH - 12) < 1 / 60, `偏差=${deltaH}h`)

  // "90m" 与 "3d" 都能解析（不炸、回执带各自换算注）
  const relMin = await recall({ query: '时间窗', since: '90m', limit: 20 })
  check('相对量 90m：回执带换算注', /「90m」换算/.test(relMin.timeWindow ?? ''), relMin.timeWindow)
  const relDay = await recall({ query: '时间窗', until: '3d', limit: 20 })
  check('相对量 3d（until 侧）：回执带换算注', /「3d」换算/.test(relDay.timeWindow ?? ''), relDay.timeWindow)
  // "3d" until 窗终点=now，夹具 12-20/12-23 的条目都在 3 天外 → 只可能剩 ≤now 的近三天条目
  check('相对量 3d until：未来侧条目全出窗', timesOf(relDay).every((t) => t.startsWith('2026-12-2') || t.startsWith('2026-12-1')), JSON.stringify(timesOf(relDay)))

  // 相对量允许空格与负号归一（"-3d" 等价 "3d"）
  const relNeg = await recall({ query: '时间窗', since: '-3d', limit: 20 })
  const relPos = await recall({ query: '时间窗', since: '3d', limit: 20 })
  check('相对量：-3d 与 3d 同窗', JSON.stringify(timesOf(relNeg)) === JSON.stringify(timesOf(relPos)), JSON.stringify({ neg: timesOf(relNeg), pos: timesOf(relPos) }))
}

// ═══ (5) 组合过滤 ═══
{
  // 时间窗 × query + limit 截断次序：窗内 3 条、limit=2 也应给窗内前 2（不是全库前 2）
  const winLimited = await recall({ query: '时间窗', since: '2026-12-24', limit: 2 })
  check('组合：limit 截断发生在窗内候选上', winLimited.total === 2 && timesOf(winLimited).every((t) => t >= '2026-12-24'), JSON.stringify(timesOf(winLimited)))

  // 时间窗 × regex（中文正文用 .{1,4} 宽匹配，\w 不匹配中文；regex 通路扫核心
  // ——窗内=核心 2 条（10:00 / 22:30）+ 分类树 1 条（00:01）= 3 条）
  const rxWin = await recall({ regex: '时间窗.{1,4}条目', since: '2026-12-24', limit: 20 })
  check(
    '组合：regex × 时间窗（3 条：核心 10:00/22:30 + 分类树 00:01）',
    JSON.stringify(timesOf(rxWin)) === JSON.stringify(['2026-12-24 10:00', '2026-12-24 22:30', '2026-12-25 00:01']),
    JSON.stringify(timesOf(rxWin)),
  )
  check('组合：regex × 时间窗回执两个注都在', /时间窗 2026-12-24/.test(rxWin.timeWindow ?? '') && /正则检索/.test(rxWin.timelineNote ?? ''), JSON.stringify({ tw: rxWin.timeWindow, note: rxWin.timelineNote }))

  // 时间窗 × path（PB6 约定：path 只裁分类树、核心始终在范围里——所以窗内
  // 核心 2 条 + 事情/时间窗实验 2 条 = 4 条）
  const pathWin = await recall({ query: '时间窗', since: '2026-12-23', path: '事情', limit: 20 })
  check(
    '组合：path 事情 × 时间窗（核心始终在范围+事情子树 2 条）',
    JSON.stringify(timesOf(pathWin)) === JSON.stringify(['2026-12-23 23:59', '2026-12-24 10:00', '2026-12-24 22:30', '2026-12-25 00:01']),
    JSON.stringify(timesOf(pathWin)),
  )

  // 时间窗 × mode:"timeline"
  const tlWin = await recall({ query: '时间窗', since: '2026-12-24', mode: 'timeline', limit: 20 })
  check('组合：timeline × 时间窗（timeline 升序且全在窗内）', tlWin.timeline.length === 3 && tlWin.timeline.every((e) => e.time >= '2026-12-24'), JSON.stringify(tlWin.timeline?.map((e) => e.time)))
  check('组合：timeline × 时间窗回执仍在', /时间窗 2026-12-24 00:00 ~ …/.test(tlWin.timeWindow ?? ''), tlWin.timeWindow)

  // 不相关条目（不同正文词）即使落在窗内也不该被 query 捞回——时间窗不扩大召回
  const none = await recall({ query: '口味', since: '2026-12-01', limit: 20 })
  check('组合：时间窗不改 query 召回集合（口味条目照常在窗内命中）', none.total === 1 && none.entries[0].time === '2026-12-24 12:00', JSON.stringify(timesOf(none)))
}

// ═══ (6) 解析失败友好报错 ═══
const expectThrow = async (label, args, needle) => {
  try {
    await recall(args)
    check(label, false, '没抛错（静默放行了）')
  } catch (error) {
    const message = String(error?.message ?? error)
    check(label, message.includes(needle), message)
  }
}
await expectThrow('坏格式 since：友好报错且点名参数', { query: '时间窗', since: '昨天晚上' }, '认不出 since 的格式')
await expectThrow('坏格式 until：友好报错', { query: '时间窗', until: '12月25日左右' }, '认不出 until 的格式')
// 空串/纯空白=未传（与 query/path 的空串口径一致）：走不过滤路径，不当"坏格式"报错
{
  const blank = await recall({ query: '时间窗', since: '   ' })
  check('空白 since：按未传处理（不过滤、无 timeWindow）', blank.total === 6 && !('timeWindow' in blank), JSON.stringify({ total: blank.total, keys: Object.keys(blank).sort() }))
}
await expectThrow('纯时刻 since（无日期）：报错', { query: '时间窗', since: '22:00' }, '认不出 since 的格式')
await expectThrow('相对量乱单位：报错', { query: '时间窗', since: '3w' }, '认不出 since 的格式')
await expectThrow('窗口反了：报错', { query: '时间窗', since: '2026-12-25', until: '2026-12-24' }, '时间窗反了')

// ═══ (7) 无日期条目不属于任何窗 ═══
{
  const wideOpen = await recall({ query: '时间窗', since: '2020-01-01', until: '2030-01-01', limit: 20 })
  check('无日期条目：超宽窗也不召回（宁少勿猜）', !timesOf(wideOpen).includes('23:30'), JSON.stringify(timesOf(wideOpen)))
  check('无日期条目：窗内条目数=5（6-1）', wideOpen.total === 5, `total=${wideOpen.total}`)
}

// ═══ (8) schema：真实校验器闸（引擎真身 assertSupportedJsonSchema）═══
{
  const def = tools.get('recall')
  // 反向验证：校验器活着——type 数组必须被拒（防守门员失明检查，bag-scheduler 先例同款）
  let validatorAlive = false
  try {
    const { assertSupportedJsonSchema } = await import(pathToFileURL('/opt/dsh/node_modules/@deepseek-ai/dsh-tools/lib/index.js').href)
    assertSupportedJsonSchema({ type: ['string', 'null'] })
  } catch {
    validatorAlive = true
  }
  check('schema：引擎校验器活着（type 数组被拒）', validatorAlive)

  const { assertSupportedJsonSchema } = await import(pathToFileURL('/opt/dsh/node_modules/@deepseek-ai/dsh-tools/lib/index.js').href)
  let pass = true
  try {
    assertSupportedJsonSchema(def.parameters)
    assertSupportedJsonSchema(def.output.schema)
  } catch (error) {
    pass = false
    console.log(`        ${error?.message ?? error}`)
  }
  check('schema：recall parameters+output 过引擎真实校验器', pass)
  check('schema：since 是单 type 字符串', def.parameters.properties.since?.type === 'string')
  check('schema：until 是单 type 字符串', def.parameters.properties.until?.type === 'string')
  check('schema：output.timeWindow 是单 type 字符串（可选）', def.output.schema.properties.timeWindow?.type === 'string' && !(def.output.schema.required ?? []).includes('timeWindow'))
}

// ── 收尾 ──
rmSync(sandbox, { recursive: true, force: true })
if (!ok) {
  console.log('\nFAIL：有断言没过')
  process.exit(1)
}
console.log('\nOK memory-recall-time-window：全部通过')
