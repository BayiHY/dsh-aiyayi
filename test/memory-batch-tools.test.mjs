/**
 * memory_organize batch 三件套回归测试（batch-delete / annotate / triage）。
 *
 * 需求单正本：aiyayi-memory/docs/shared/methodology/20261211-记忆治理工具需求单-首战复盘
 * （2026-12-11 首战复盘，agent-20 执行者实录 + lead 合成）。核心防呆：
 * 预演-对账-执行三段式——逐条「行号 + 行内容 SHA256 前缀」双因子对账，
 * 任一失配出全量失配清单整体拒执行（line=331 误删 4 条 B 档的直接根因
 * 就是"删前没验证这行是不是我以为的那条"）；全对账通过才落刀，行号倒序
 * 执行保证前面的行号不失效。
 *
 * 这个文件验：
 *  1) batch-delete：哈希失配拒执行（一条都没删）/ 全对账通过执行 / 倒序删除
 *     正确性（删前面行不打乱后面计划的行号）/ 0 命中与多条命中算失配 /
 *     缺 path 拒绝 / 结构化回执与备份落位；
 *  2) annotate：默认预览零写入（confirm 闸与 edit/forget/batch-delete 同款）/
 *     confirm 落笔后追加位置正确（正文末尾、时间戳类别不动、不是新条目）/
 *     预演失配拒执行 / 带 expect 对账通过执行 / 缺 append_text 拒绝；
 *  3) triage：特征词命中率（教训词→B、待办+条目龄→C、版本交付→A、
 *     模糊带→—）/ 只读零写入 / 新条目不误判 C / 置信度分级。
 *
 * 全部 fixture 在 %TEMP% 沙盘下造（AIYAYI_HOME + 指路文件双定向），
 * **绝不碰真实记忆库**。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)))
const libUrl = (file) => pathToFileURL(join(HERE, '..', 'lib', file)).href

const sandbox = mkdtempSync(join(tmpdir(), 'aiyayi-batch-'))
const root = join(sandbox, 'root')
mkdirSync(join(root, 'memories'), { recursive: true })
process.env.AIYAYI_HOME = root

const { apply, __testing: batchTesting } = await import(libUrl('index.js'))
const { __testing: homeTesting, coreFile } = await import(libUrl('home.js'))

// 指路文件搬进沙盘：真机上的 location.json 指向真实记忆根，不隔离就会被它接管。
homeTesting.setPointerPath(join(sandbox, 'pointer', 'location.json'))
mkdirSync(join(sandbox, 'pointer'), { recursive: true })
homeTesting.pointerCacheReset()
homeTesting.setOverride(undefined)

let ok = true
const check = (label, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : `\n        ${String(extra)}`}`)
  if (!cond) ok = false
}

const sha256 = (text) => createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex')

/* 假 ctx：只实现 apply() 真正用到的 effect / tools.register / systemPrompt */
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

const organize = tools.get('memory_organize')
// 1.34.1 预演闸后既有用例要真落刀，统一带 confirm:true（与 edit/forget 包装同款）。
const batchDelete = (args) => organize.execute({ action: 'batch-delete', confirm: true, ...args })
const annotate = (args) => organize.execute({ action: 'annotate', ...args })
// 2026-12-25 annotate 补齐 confirm 闸后，真落刀统一走 annotateConfirm（与 batchDelete 包装同款）。
const annotateConfirm = (args) => organize.execute({ action: 'annotate', confirm: true, ...args })
const triage = (args) => organize.execute({ action: 'triage', ...args })

/* schema 可发现性：三个新动作必须在 enum 与描述里可发现 */
{
  const params = organize.parameters.properties
  check('schema: action enum 含 batch-delete/annotate/triage', ['batch-delete', 'annotate', 'triage'].every((n) => params.action.enum.includes(n)), JSON.stringify(params.action?.enum))
  check('schema: items 参数已声明（batch/annotate 输入形状）', params.items?.type === 'array' && params.items.items?.properties?.expect_sha256_prefix !== undefined, JSON.stringify(Object.keys(params)))
  check('工具描述提到三件套', ['batch-delete', 'annotate', 'triage'].every((word) => organize.description.includes(word)), organize.description.slice(-200))
  const out = organize.output.schema.properties
  check('输出 schema: failures/written/reports/triage/triageSummary 已声明', ['failures', 'written', 'reports', 'triage', 'triageSummary'].every((n) => out[n] !== undefined), JSON.stringify(Object.keys(out)))
}

/* ------------------------------------------------------------------ *
 * 档案夹具
 * ------------------------------------------------------------------ */
const FIX = {
  core: [
    '# 阿依娅伊的核心记忆',
    '',
    '- [2026-11-01 09:00] 用户｜他喜欢安静地聊，不喜欢被追问',
    '- [2026-11-02 10:00] 事情｜dsh-aiyayi 1.6.1 已发布，profile 已装版',
    '- [2026-11-03 11:00] 关系｜说好每天给他留一句状态',
    '- [2026-11-04 12:00] 我｜教训：清理记忆前必须先对账，line=331 误删 4 条 B 档的根因是没验形',
    '- [2026-11-05 13:00] 事情｜待装机：新版面板还没装到手机',
    '',
  ].join('\n'),
  experience: [
    '- [2026-10-01 08:00] vc39 已发布，装机成功',
    '- [2026-10-02 09:00] 坑：fuse 上下文读不了，pm install 要中转——已沉淀成工具',
    '- [2026-10-03 10:00] 待办：回头核对这台设备的桥配置',
    '- [2026-10-04 11:00] 常规观察：今天天气不错，记录一下',
    '',
  ].join('\n'),
}

const writeFixtures = () => {
  writeFileSync(coreFile(), FIX.core, 'utf8')
  const expDir = join(root, 'memories', '事情')
  mkdirSync(expDir, { recursive: true })
  writeFileSync(join(expDir, '经验.md'), FIX.experience, 'utf8')
  // 1.34.5 并发契约：fixture 重写=模拟外部换血，重写后丢跨调用基线（有基线才拦写）。
  batchTesting?.clearSharedBaseline?.()
}

const readCore = () => readFileSync(coreFile(), 'utf8')
const coreLines = () => readCore().split('\n')
/** 条目行号（1 起，按 parseLine 口径 = "- [时间] …" 行） */
const entryLines = (text) => text.split('\n').map((line, i) => ({ line, no: i + 1 })).filter(({ line }) => /^-\s*\[/.test(line))

/* ------------------------------------------------------------------ *
 * batch-delete
 * ------------------------------------------------------------------ */
{
  writeFixtures()
  const lines = coreLines()
  const entry2 = entryLines(readCore())[1] // 第 2 条条目 = 文件第 4 行
  const entry4 = entryLines(readCore())[3]

  // ① 哈希失配 → 全量失配清单，一条都没删
  const bad = await batchDelete({
    path: 'core',
    items: [
      { line: entry2.no, expect_sha256_prefix: sha256(entry2.line).slice(0, 12) }, // 对的
      { line: entry4.no, expect_sha256_prefix: 'deadbeef0000' }, // 错的
    ],
  })
  check('batch-delete: 哈希失配 → done=false', bad.done === false, JSON.stringify(bad.detail ?? bad))
  check('batch-delete: 失配清单给出期望/实际', Array.isArray(bad.failures) && bad.failures.length === 1 && bad.failures[0].expect === 'deadbeef0000' && typeof bad.failures[0].actual === 'string' && bad.failures[0].actual.length >= 12, JSON.stringify(bad.failures))
  check('batch-delete: 失配 → 文件一个字节没动', readCore() === FIX.core)

  // ② 行号对了但内容变了（模拟行号漂移）→ 也拒
  writeFixtures()
  const drifted = await batchDelete({
    path: 'core',
    items: [{ line: 3, expect_sha256_prefix: sha256('- [2020-01-01 00:00] 旧内容早已不在').slice(0, 10) }],
  })
  check('batch-delete: 行号在但内容不是那条 → 拒执行', drifted.done === false && readCore() === FIX.core, JSON.stringify(drifted.detail))

  // ③ 全对账通过 → 执行；先删后面的行再删前面的（行号都按删除前口径给）
  writeFixtures()
  const fresh = entryLines(readCore())
  const plan = [fresh[1], fresh[3]].map(({ line, no }) => ({ line: no, expect_sha256_prefix: sha256(line).slice(0, 12) }))
  const good = await batchDelete({ path: 'core', items: plan })
  check('batch-delete: 全对账通过 → done=true', good.done === true, JSON.stringify(good.detail ?? good))
  check('batch-delete: 回执逐条带 SHA 对账', Array.isArray(good.reports) && good.reports.length === 2 && good.reports.every((r) => r.sha12.length === 12 && r.expect.length === 12), JSON.stringify(good.reports))
  const after = readCore()
  check('batch-delete: 两条目标行已删', !after.includes('1.6.1 已发布') && !after.includes('教训：清理记忆前'), after)
  check('batch-delete: 其余条目原样保留', after.includes('他喜欢安静地聊') && after.includes('说好每天给他留一句状态') && after.includes('待装机：新版面板'), after)
  check('batch-delete: 落盘回执带备份路径', Array.isArray(good.written) && good.written.length === 1 && typeof good.written[0].backupPath === 'string' && good.written[0].backupPath.includes('.bak-'), JSON.stringify(good.written))
  check('batch-delete: 备份文件真实存在', existsSync(good.written[0].backupPath), good.written[0].backupPath)

  // ④ 同文件三行（含相邻行）倒序删除正确性：行号全按删除前口径
  writeFixtures()
  const all = entryLines(readCore())
  const plan3 = [all[0], all[1], all[2]].map(({ line, no }) => ({ line: no, expect_sha256_prefix: sha256(line).slice(0, 8) }))
  const good3 = await batchDelete({ path: 'core', items: plan3 })
  check('batch-delete: 三行（含相邻）全删成功', good3.done === true && good3.reports.length === 3, JSON.stringify(good3.detail))
  const remain = entryLines(readCore())
  check('batch-delete: 倒序删除后只剩后 2 条（行号不漂）', remain.length === 2 && remain[0].line.includes('教训：清理记忆前') && remain[1].line.includes('待装机'), JSON.stringify(remain))

  // ⑤ 0 命中 / 多条命中 / 同行重复 → 都算失配
  writeFixtures()
  const miss = await batchDelete({ path: 'core', items: [{ match: '根本不存在的片段' }] })
  check('batch-delete: 0 命中 → 拒执行', miss.done === false && miss.failures[0].reason.includes('未定位'), JSON.stringify(miss.failures))
  const dup = await batchDelete({ path: 'core', items: [{ match: '已发布' }, { match: '1.6.1' }] })
  check('batch-delete: 两计划指向同一行 → 拒执行', dup.done === false && dup.failures.some((f) => f.reason.includes('同一行')), JSON.stringify(dup.failures))

  // ⑥ 缺 path / 空 items → 参数错误（抛错）
  let threw = ''
  try {
    await batchDelete({ items: [{ line: 3 }] })
  } catch (error) {
    threw = String(error.message)
  }
  check('batch-delete: 缺 path → 抛错', threw.includes('path'), threw)
  threw = ''
  try {
    await batchDelete({ path: 'core', items: [] })
  } catch (error) {
    threw = String(error.message)
  }
  check('batch-delete: 空 items → 抛错', threw.includes('items'), threw)
}

/* ------------------------------------------------------------------ *
 * annotate
 * ------------------------------------------------------------------ */
{
  writeFixtures()
  const entries = entryLines(readCore())
  const target = entries[2] // 关系｜说好每天给他留一句状态

  // ① 预演失配 → 拒执行
  const bad = await annotate({
    path: 'core',
    items: [{ line: target.no, expect_sha256_prefix: 'deadbeef0000', append_text: '【订正】这条作废' }],
  })
  check('annotate: 哈希失配 → 拒执行一个字节不动', bad.done === false && readCore() === FIX.core, JSON.stringify(bad.detail ?? bad))

  // ② 全对账通过 → 默认只出预览（一个字节不写），confirm:true 才落笔
  const plan = [
    { line: target.no, expect_sha256_prefix: sha256(target.line).slice(0, 12), append_text: '（12-11 订正：以关系/杂记合并版为准）' },
    { match: '待装机：新版面板还没装到手机', append_text: '【已解决 12-11】' }, // match 定位、不带 expect
  ]
  const pre = await annotate({ path: 'core', items: plan })
  check('annotate: 默认无 confirm → 纯预览不落笔', pre.done === false && pre.stage === 'preview' && pre.preview === true, JSON.stringify(pre.detail ?? pre))
  check('annotate: 预览零写入（文件字节不变）', readCore() === FIX.core)
  check('annotate: 预览带全量对账（逐条定位/原文/追加后/bytesDelta）', Array.isArray(pre.previews) && pre.previews.length === 2 && pre.previews.every((p) => typeof p.line === 'number' && typeof p.fullText === 'string' && typeof p.afterText === 'string' && typeof p.bytesDelta === 'number'), JSON.stringify(pre.previews))
  check('annotate: 预览 bytesDelta=逐条之和且为正', pre.bytesDelta === pre.previews.reduce((sum, p) => sum + p.bytesDelta, 0) && pre.bytesDelta > 0, JSON.stringify({ bytesDelta: pre.bytesDelta }))
  const good = await annotateConfirm({ path: 'core', items: plan })
  check('annotate: confirm:true 全对账通过 → done=true', good.done === true, JSON.stringify(good.detail ?? good))
  const after = readCore()
  const afterEntries = entryLines(after)
  const annotated = afterEntries.find(({ line }) => line.includes('说好每天给他留一句状态'))
  const annotated2 = afterEntries.find(({ line }) => line.includes('待装机'))
  check('annotate: 追加在条目行内（不是新条目）', afterEntries.length === entries.length, JSON.stringify({ before: entries.length, after: afterEntries.length }))
  check('annotate: 正文末尾追加正确', annotated.line.endsWith('（12-11 订正：以关系/杂记合并版为准）'), annotated.line)
  check('annotate: 时间戳/类别原样保留', annotated.line.startsWith('- [2026-11-03 11:00] 关系｜'), annotated.line)
  check('annotate: match 定位的那条也追加了', annotated2 !== undefined && annotated2.line.includes('【已解决 12-11】'), annotated2?.line ?? 'miss')
  check('annotate: 无关条目一字不动', afterEntries.find(({ line }) => line.includes('他喜欢安静地聊')).line === entries.find(({ line }) => line.includes('他喜欢安静地聊')).line)
  check('annotate: 回执带追加前后摘要', good.reports.every((r) => r.newHead.length > 0 && r.sha12.length === 12), JSON.stringify(good.reports))
  check('annotate: 备份落位', typeof good.written[0].backupPath === 'string' && existsSync(good.written[0].backupPath), JSON.stringify(good.written))

  // ③ 缺 append_text → 抛错
  let threw = ''
  try {
    await annotate({ path: 'core', items: [{ line: target.no }] })
  } catch (error) {
    threw = String(error.message)
  }
  check('annotate: 缺 append_text → 抛错', threw.includes('append_text'), threw)

  // ④ 哈希对账确实防住了"内容已变"的场景：行号同一行但内容被改过 → expect 不匹配
  writeFixtures()
  const stale = await annotate({
    path: 'core',
    items: [{ line: target.no, expect_sha256_prefix: sha256('- [2020-01-01 00:00] 这条早被改掉了').slice(0, 10), append_text: '（订正）' }],
  })
  check('annotate: 行号在内容非那条 → 拒执行', stale.done === false && readCore() === FIX.core, JSON.stringify(stale.detail))
}

/* ------------------------------------------------------------------ *
 * triage
 * ------------------------------------------------------------------ */
{
  writeFixtures()
  const before = readCore()
  const result = await triage({ path: 'core' })
  check('triage: 只读零写入', readCore() === before)
  check('triage: 每条条目都进候选表', Array.isArray(result.triage) && result.triage.length === 5, JSON.stringify(result.triage?.length))
  const byLine = new Map(result.triage.map((row) => [row.line, row]))
  check('triage: 教训特征词 → B 档候选（高置信，两词命中）', byLine.get(6)?.tag === 'B' && byLine.get(6).confidence === '高' && byLine.get(6).reason.includes('教训') && byLine.get(6).reason.includes('根因'), JSON.stringify(byLine.get(6)))
  check('triage: 版本交付特征 → A 档候选', byLine.get(4)?.tag === 'A' && byLine.get(4).confidence === '高', JSON.stringify(byLine.get(4)))
  check('triage: 待办特征 → C 档候选（带条目龄理由）', byLine.get(7)?.tag === 'C' && byLine.get(7).reason.includes('天'), JSON.stringify(byLine.get(7)))
  check('triage: 无特征 → 模糊带留人工', byLine.get(3)?.tag === '—' && byLine.get(5)?.tag === '—', JSON.stringify([byLine.get(3), byLine.get(5)]))
  check('triage: 摘要/行号/时间戳齐', result.triage.every((row) => row.head.length > 0 && row.line >= 1 && row.time.length > 0 && row.bytes > 0), JSON.stringify(result.triage.slice(0, 2)))
  check('triage: triageSummary 计数正确（1B/1C/1A/2—）', result.triageSummary.total === 5 && result.triageSummary.B === 1 && result.triageSummary.C === 1 && result.triageSummary.A === 1 && result.triageSummary.untagged === 2, JSON.stringify(result.triageSummary))

  // 分类档案路径 + 单词命中的置信度分级
  const exp = await triage({ path: '事情/经验' })
  const expByLine = new Map(exp.triage.map((row) => [row.line, row]))
  check('triage: 分类档案路径可用', exp.triage.length === 4, JSON.stringify(exp.triage?.length))
  check('triage: 教训单词命中 → B 中置信', expByLine.get(2)?.tag === 'B' && expByLine.get(2).confidence === '中', JSON.stringify(expByLine.get(2)))
  check('triage: 版本交付强特征 → A 高置信', expByLine.get(1)?.tag === 'A' && expByLine.get(1).confidence === '高', JSON.stringify(expByLine.get(1)))
  check('triage: 待办条目龄 ≥30 天 → C 高置信（状态大概率已过时）', expByLine.get(3)?.tag === 'C' && expByLine.get(3).confidence === '高', JSON.stringify(expByLine.get(3)))
  check('triage: detail 人话清单含分档行', /B｜/.test(exp.detail) && /A｜/.test(exp.detail), exp.detail.slice(0, 120))
}

/* ------------------------------------------------------------------ *
 * triage P1（2026-12-12）：特征词强/弱分档
 * - 弱词（坐实/订正）单独出现不判 B，降级到 C/A/模糊带
 * - 强弱混出按强算，置信度更高
 * ------------------------------------------------------------------ */
{
  const sandboxRoot = join(root, 'memories')
  const p1File = join(sandboxRoot, '事情', 'P1强弱档.md')
  writeFileSync(p1File, [
    '- [2026-12-12 10:00] 坐实：今天把字库页锁定了，是一个版本里程碑（只有弱词）。',
    '- [2026-12-12 10:01] 订正：更新了说明文档的排版细节（只有弱词，带 docs/交付特征）。',
    '- [2026-12-12 10:02] 坐实后再翻案：之前的地址判据错了（强弱混出）。',
    '- [2026-12-12 10:03] 根因：静态块平移导致按地址比对误报（只有强词）。',
    '',
  ].join('\n'), 'utf8')
  const r = await triage({ path: '事情/P1强弱档' })
  const byLine = new Map(r.triage.map((row) => [row.line, row]))
  check('P1: 弱词「坐实」单独 → 不判 B（落模糊带）', byLine.get(1)?.tag !== 'B' && byLine.get(1)?.reason.includes('弱'), JSON.stringify(byLine.get(1)))
  check('P1: 弱词「订正」+交付特征 → 不判 B（落 A）', byLine.get(2)?.tag === 'A' && byLine.get(2)?.reason.includes('弱'), JSON.stringify(byLine.get(2)))
  check('P1: 强弱混出（坐实+翻案）→ B 且高置信', byLine.get(3)?.tag === 'B' && byLine.get(3)?.confidence === '高' && byLine.get(3).reason.includes('翻案'), JSON.stringify(byLine.get(3)))
  check('P1: 强词「根因」单独 → B（中置信，真教训仍被抓）', byLine.get(4)?.tag === 'B' && byLine.get(4)?.confidence === '中', JSON.stringify(byLine.get(4)))
  rmSync(p1File)
}

/* ------------------------------------------------------------------ *
 * 与既有动作的共存：batch 三件套没碰坏 forget/edit 老路径
 * ------------------------------------------------------------------ */
{
  writeFixtures()
  const del = await organize.execute({ action: 'forget', match: '说好每天给他留一句状态', confirm: true })
  check('共存: forget 老路径照常', del.done === true && !readCore().includes('说好每天给他留一句状态'), JSON.stringify(del.detail))
  const unknown = await organize.execute({ action: 'batch-del' }).catch((error) => String(error.message))
  check('共存: 未知 action 报错列出新动作', String(unknown).includes('batch-delete') && String(unknown).includes('triage'), String(unknown))
}

try {
  rmSync(sandbox, { recursive: true, force: true })
} catch {
  /* 沙盘清理失败不影响判定 */
}

console.log(ok ? '\nALL PASS' : '\nFAILED')
if (!ok) process.exit(1)
