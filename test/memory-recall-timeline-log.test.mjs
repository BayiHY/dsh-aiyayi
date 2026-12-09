/**
 * 检索优化轮 P1+P2（2026-12-09）：recall 时间线模式 + 误召回轻量日志。
 *
 * P1 验五件事：
 *  1. 默认行为完全兼容：不传 mode → 只有 {total, entries}，无 timeline/timelineNote，
 *     render 输出与旧版逐字一致（无时间线段）；
 *  2. mode:"timeline" → entries 原样保留 + timeline 按时间戳升序（跨档案、跨日期都排对），
 *     timelineNote 带命中/入线计数；
 *  3. 时间戳无日期（如 "[23:30]"）的条目不入线，计数进 note（宁少勿猜）；
 *  4. render：时间线段在前（带序号+档案路径），原摘要列表随后原样保留；
 *  5. mode 传其他值 → 走默认行为（不炸）。
 *
 * P2 验四件事：
 *  6. 每次 recall 追加一行 jsonl 到 <记忆根>/logs/recall-usage-<设备标识>.jsonl
 *     （R2-1 按设备分档：DSH_WEB_URL 端口 > /proc/self/cmdline 的 --port > hostname 弱标识）：
 *     ts/query/count/hits[{where,time}]/adopted 留空位；
 *  7. 红线：recall 前后 memory.md 与 memories/ 的内容与清单一字不动（日志绝不写正文）；
 *  8. 轮转：文件超 256KB → 转 .old（同目标只留最新一份），新文件从 1 行起；
 *  9. 日志写失败（logs/ 被文件占位）静默降级，recall 本身照常返回。
 *
 * fixture 全在 %TEMP% 沙盘（AIYAYI_HOME + 指路文件双定向），绝不碰真实记忆库。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)))
const libUrl = (file) => pathToFileURL(join(HERE, '..', 'lib', file)).href

// R2-1（2026-12-09 追加，2026-12-10 退回修正）：设备标签显式定档——deviceTag
// 三级：DSH_WEB_URL 端口 > 引擎主进程 /proc/self/cmdline 的 --port（复用
// whoami.js 实弹链路）> hostname 弱标识。测试进程没有 --port，清掉继承的
// DSH_WEB_URL 后落到 hostname；要测端口档就用 DSH_WEB_URL 或注入 cmdline
// （readSelfCmdlineRaw 参数注入不了 execute 内部——用 DSH_WEB_URL 驱动端口档，
// 弱标识档用真 hostname）。DSH_PORT 已从链路退役（引擎进程 env 里没有它，实证）。
delete process.env.DSH_WEB_URL
delete process.env.DSH_PORT
const HOST_TAG = (await import('node:os')).hostname().replace(/[^\w.-]/g, '-') || 'unknown'

const sandbox = mkdtempSync(join(tmpdir(), 'aiyayi-recall-tl-'))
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

// ── 夹具条目：跨档案、跨日期、乱序时间戳 + 一条无日期 ──
const CORE = [
  '# 记忆',
  '',
  '- [2026-12-09 22:32] 事情｜时间线测试第二条（核心，中段时刻）',
  '- [2026-12-09 23:51] 事情｜时间线测试第四条（核心，最晚）',
  '',
].join('\n')
const THING = [
  '# 检索优化',
  '',
  '- [2026-12-09 23:10] 事情｜时间线测试第三条（分类，中段时刻）',
  '- [2026-12-08 10:00] 事情｜时间线测试第一条（分类，隔天最早）',
  '- [23:30] 事情｜时间线测试无日期条目',
  '',
].join('\n')
const USER = ['# 用户', '', '- [2026-12-01 09:00] 用户｜跟这组实验完全无关的口味条目', ''].join('\n')

writeFileSync(join(root, 'memory.md'), CORE, 'utf8')
writeFileSync(join(root, 'memories', '事情', '检索优化.md'), THING, 'utf8')
writeFileSync(join(root, 'memories', '用户', '口味.md'), USER, 'utf8')

let ok = true
const check = (label, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : `\n        ${String(extra)}`}`)
  if (!cond) ok = false
}

/** 红线快照：核心+分类树的全部文件内容与清单。 */
const snapshotMemory = () => {
  const files = {}
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name)
      if (statSync(full).isDirectory()) walk(full)
      else files[full] = readFileSync(full, 'utf8')
    }
  }
  walk(join(root, 'memories'))
  files[join(root, 'memory.md')] = readFileSync(join(root, 'memory.md'), 'utf8')
  return files
}

// ═══ P1 ═══

// (1) 默认行为完全兼容：无 mode → 无 timeline/timelineNote，形状与旧版一致。
const plain = await recall({ query: '时间线测试', limit: 10 })
check('P1 默认：只有 total/entries 两个键', JSON.stringify(Object.keys(plain).sort()) === JSON.stringify(['entries', 'total']), JSON.stringify(Object.keys(plain)))
check('P1 默认：命中 5 条', plain.total === 5 && plain.entries.length === 5, `total=${plain.total}`)
const plainRender = tools.get('recall').output.render({}, plain)[0].text
check('P1 默认：render 无时间线段', !plainRender.includes('时间线视图') && !plainRender.includes('1. '), plainRender.slice(0, 120))
check('P1 默认：render 行格式与旧版一致', plainRender.split('\n').every((line) => line.startsWith('- (')), plainRender.slice(0, 120))

// (2) mode:"timeline"：entries 原样 + timeline 升序（跨档案跨日期）。
const tl = await recall({ query: '时间线测试', limit: 10, mode: 'timeline' })
check('P1 timeline：entries 与默认调用同形同量', tl.entries.length === 5 && tl.entries.every((e) => typeof e.where === 'string' && typeof e.time === 'string' && typeof e.kind === 'string' && typeof e.content === 'string'))
check('P1 timeline：timeline 有值且 4 条入线', Array.isArray(tl.timeline) && tl.timeline.length === 4, JSON.stringify(tl.timeline?.map((e) => e.time)))
const tlTimes = tl.timeline.map((e) => e.time)
check(
  'P1 timeline：升序跨档案跨日期排对',
  JSON.stringify(tlTimes) === JSON.stringify(['2026-12-08 10:00', '2026-12-09 22:32', '2026-12-09 23:10', '2026-12-09 23:51']),
  JSON.stringify(tlTimes),
)
check('P1 timeline：每条带所在档案路径', tl.timeline.every((e) => e.where === '核心' || e.where.startsWith('事情')), JSON.stringify(tl.timeline.map((e) => e.where)))
check('P1 timeline：timelineNote 带计数与未入线说明', /命中 5 条/.test(tl.timelineNote ?? '') && /4 条/.test(tl.timelineNote ?? '') && /1 条.*未入线|无日期/.test(tl.timelineNote ?? ''), tl.timelineNote)
check('P1 timeline：默认字段未被替换（total/entries 仍在）', tl.total === 5 && Array.isArray(tl.entries))

// (3) render：时间线在前带序号，原列表随后。
const tlRender = tools.get('recall').output.render({}, tl)[0].text
const renderLines = tlRender.split('\n')
check('P1 render：时间线段在最前且带序号', renderLines[0].includes('时间线视图') && /^1\. \(/.test(renderLines[1] ?? ''), renderLines.slice(0, 3).join(' ⏎ '))
check('P1 render：无日期条目不在时间线段但在原列表', !renderLines.slice(0, 5).some((line) => line.startsWith('4.') && line.includes('无日期')) && renderLines.some((line) => line.startsWith('- (') && line.includes('无日期')), tlRender.slice(0, 300))
check('P1 render：原摘要列表完整保留（5 行 - 开头）', renderLines.filter((line) => line.startsWith('- (')).length === 5)

// (5) mode 其他值 → 默认行为，不炸。
const weird = await recall({ query: '时间线测试', mode: 'whatever' })
check('P1 mode 未知值：走默认行为', JSON.stringify(Object.keys(weird).sort()) === JSON.stringify(['entries', 'total']))

// ═══ P2 ═══

// (6) 日志文件：三次调用三行，字段齐、adopted 留空位（无端口环境 → hostname 弱标识档）。
const logFile = join(root, 'logs', `recall-usage-${HOST_TAG}.jsonl`)
check('P2 日志：文件落在记忆根 logs/ 下', existsSync(logFile), logFile)
const logLines = readFileSync(logFile, 'utf8').trim().split('\n')
check('P2 日志：三次调用三行 jsonl', logLines.length === 3, `行数=${logLines.length}`)
const lastLog = JSON.parse(logLines[logLines.length - 1])
check(
  'P2 日志：字段齐（ts/query/count/hits/adopted）',
  ['ts', 'query', 'count', 'hits', 'adopted'].every((key) => key in lastLog),
  JSON.stringify(Object.keys(lastLog)),
)
check('P2 日志：query/count 与调用一致', lastLog.query === '时间线测试' && lastLog.count === 5, JSON.stringify({ query: lastLog.query, count: lastLog.count }))
check(
  'P2 日志：hits 记路径+时间戳（不含正文）',
  Array.isArray(lastLog.hits) && lastLog.hits.length === 5 && lastLog.hits.every((h) => typeof h.where === 'string' && typeof h.time === 'string' && h.content === undefined),
  JSON.stringify(lastLog.hits?.[0]),
)
check('P2 日志：adopted 留空位（暂不自动判）', lastLog.adopted === '', JSON.stringify(lastLog.adopted))
check('P2 日志：ts 是 ISO 时间', !Number.isNaN(Date.parse(lastLog.ts)), lastLog.ts)

// (7) 红线：memory.md 与 memories/ 一字不动（键序无关比较）。
const stable = (obj) => JSON.stringify(Object.keys(obj).sort().map((key) => [key, obj[key]]))
check(
  'P2 红线：记忆正文与档案在 recall 前后零改动',
  stable(snapshotMemory()) === stable({ [join(root, 'memory.md')]: CORE, [join(root, 'memories', '事情', '检索优化.md')]: THING, [join(root, 'memories', '用户', '口味.md')]: USER }),
)

// (8) 轮转：>256KB → 转 .old，同目标只留最新一份（轮转看主文件大小，.old 只被替换）。
writeFileSync(logFile, `${'x'.repeat(256 * 1024 + 100)}\n`, 'utf8')
await recall({ query: '轮转触发', limit: 1 })
check('P2 轮转：.old 生成且含旧内容', existsSync(`${logFile}.old`) && statSync(`${logFile}.old`).size > 256 * 1024)
const freshLines = readFileSync(logFile, 'utf8').trim().split('\n')
check('P2 轮转：新文件从 1 行起', freshLines.length === 1 && JSON.parse(freshLines[0]).query === '轮转触发', `行数=${freshLines.length}`)
writeFileSync(`${logFile}.old`, 'stale-old-marker\n', 'utf8')
writeFileSync(logFile, `${'y'.repeat(256 * 1024 + 50)}\n`, 'utf8')
await recall({ query: '二次轮转', limit: 1 })
check('P2 轮转：同目标只留最新一份 .old（旧 marker 被换掉）', existsSync(`${logFile}.old`) && !readFileSync(`${logFile}.old`, 'utf8').includes('stale-old-marker'))
check('P2 轮转：主文件再次从 1 行起', readFileSync(logFile, 'utf8').trim().split('\n').length === 1 && JSON.parse(readFileSync(logFile, 'utf8').trim()).query === '二次轮转')

// (9) 日志写失败静默降级：logs/ 被普通文件占位 → recall 照常（limit 3 → total 3）。
rmSync(join(root, 'logs'), { recursive: true, force: true })
writeFileSync(join(root, 'logs'), 'not-a-dir', 'utf8')
const degraded = await recall({ query: '时间线测试', limit: 3 })
check('P2 降级：logs/ 坏掉时 recall 照常返回', degraded.total === 3 && Array.isArray(degraded.entries), `total=${degraded.total}`)

// ═══ R2-1 追加（12-10 退回修正后口径）：同机双引擎不同名 ═══
// 场景：同一 hostname（本测试进程）下两个"引擎"——A 无 DSH_WEB_URL（落 hostname
// 弱标识），B 带另一端口的 DSH_WEB_URL——各写各档互不掺行。
rmSync(join(root, 'logs'), { recursive: true, force: true })
check('R2-1 前置：无 DSH_WEB_URL 时无端口档', existsSync(join(root, 'logs', `recall-usage-${HOST_TAG}.jsonl`)) === false)
await recall({ query: '分档探针A', limit: 1 })
check('R2-1 弱标识档：recall-usage-<hostname>.jsonl 生成', existsSync(join(root, 'logs', `recall-usage-${HOST_TAG}.jsonl`)))
const linesA = readFileSync(join(root, 'logs', `recall-usage-${HOST_TAG}.jsonl`), 'utf8').trim().split('\n')
check('R2-1 弱标识档：1 行且 query 对', linesA.length === 1 && JSON.parse(linesA[0]).query === '分档探针A', `行数=${linesA.length}`)
process.env.DSH_WEB_URL = 'http://127.0.0.1:3090'
await recall({ query: '分档探针B', limit: 1 })
check('R2-1 端口档：DSH_WEB_URL 端口（3090）接管', existsSync(join(root, 'logs', 'recall-usage-3090.jsonl')))
const linesB = readFileSync(join(root, 'logs', 'recall-usage-3090.jsonl'), 'utf8').trim().split('\n')
check('R2-1 隔离：3090 档 1 行（B 没写进 hostname 档）', linesB.length === 1 && JSON.parse(linesB[0]).query === '分档探针B', `行数=${linesB.length}`)
check('R2-1 隔离：hostname 档仍是 1 行（A 没被 B 污染）', readFileSync(join(root, 'logs', `recall-usage-${HOST_TAG}.jsonl`), 'utf8').trim().split('\n').length === 1)
const logsDir = readdirSync(join(root, 'logs')).sort()
check('R2-1 隔离：logs/ 里只有两个"引擎"各自的档', JSON.stringify(logsDir) === JSON.stringify([`recall-usage-${HOST_TAG}.jsonl`, 'recall-usage-3090.jsonl'].sort()), JSON.stringify(logsDir))
delete process.env.DSH_WEB_URL

// ═══ R2-1 退回修正专项：cmdline 链路 + 弱标识托底口径 ═══
// 引擎主进程 env 没有 DSH_WEB_URL/DSH_PORT（/proc/28250/environ 实证），旧实现
// 在真机上落 localhost——修正后 cmdline 的 --port 在 env 缺失时接管。这里直接
// 单测 deviceTag 的两级解析语义（parseCmdlineEngine 链路复用 whoami 实弹函数）。
{
  const { parseCmdlineEngine, readPortFromWebUrl } = await import(libUrl('whoami.js'))
  const argv3092 = ['/opt/node/bin/node', '--import=/opt/dsh-go/boot-cache.mjs', '/opt/dsh2-engine/node_modules/@deepseek-ai/dsh/lib/bin.js', 'web', '--host', '127.0.0.1', '--port', '3092', '--no-open'].join('\0')
  check('R2-1 cmdline：--port 3092 从 argv 解析出（真机 argv 形状）', parseCmdlineEngine(argv3092).port === 3092)
  const argvNoPort = ['/opt/node/bin/node', '/x/bin.js', 'web', '--no-open'].join('\0')
  check('R2-1 cmdline：无 --port 时不猜（port=null）', parseCmdlineEngine(argvNoPort).port === null)
  check('R2-1 弱标识口径：hostname 串清洗后可直接当文件名档', HOST_TAG.length > 0 && !/[\/\\:*?"<>|]/.test(HOST_TAG), HOST_TAG)
}

// ── 收尾 ──
rmSync(sandbox, { recursive: true, force: true })
if (!ok) {
  console.log('\nFAIL：有断言没过')
  process.exit(1)
}
console.log('\nOK memory-recall-timeline-log：全部通过')
