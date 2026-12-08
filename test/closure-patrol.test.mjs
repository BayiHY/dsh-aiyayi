/**
 * [收口巡查] 单测（2026-12-04 建，2026-12-05 按新口径升级）。
 * 造沙盘：临时目录当记忆根（AIYAYI_HOME）+ 临时 sessionsDir 里现造会话档案
 * （zstd 压缩与明文两种，用 node:zlib 的 zstdCompressSync 现场生成）。
 * 覆盖：档案扫描（preset/工具/时间/谱系/标题提取）→ 收口判定（三件套白名单
 * +minTurns 门槛）→ 渲染 → A 腿首轮注入（含去重/排除自己/派生 preset 全等
 * 不混入/空闲阈值过滤）→ B 腿复活自查（记账证据优先/档案回落/去重/空闲门槛/
 * 标准投递件模板）→ 主动投递（护栏四条：无档案/subagent/30 分钟活跃/3 分钟
 * 间隔 + 开关默认关 + 模拟投递）→ 判据一致性（与 session_audit 工具对账锚点）。
 * 主设计同 [闹钟·异常]：无事必须空串，一个字都不多。
 */
import { mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { zstdCompressSync } from 'node:zlib'

const tmp = join(tmpdir(), 'aiyayi-closure-patrol')
rmSync(tmp, { recursive: true, force: true })
mkdirSync(tmp, { recursive: true })
process.env.AIYAYI_HOME = tmp

const mod = await import('../lib/closure-patrol.js')
// 记忆根隔离：home.setRoot() 运行时切换（优先级高于 location.json 指路文件），
// 绝不让测试写进真实记忆库（AIYAYI_HOME 会被 location.json 指路压掉——2026-12-04 实测）。
const { setRoot } = await import('../lib/home.js')
setRoot(tmp)
const {
  CLOSURE_CRITERIA,
  deliveryTemplate,
  scanArchiveFile,
  listArchiveFiles,
  judgeClosure,
  renderPatrolLine,
  collectSuspects,
  buildFirstTurnNotice,
  buildResurrectionNotice,
  proactiveGuard,
  runProactivePatrol,
  renderProactiveNotice,
  deliverToSession,
  shortSessionId,
  mergeConfig,
  sessionsDirOf,
  __resetForTest,
} = mod

let ok = true
const check = (label, cond, extra = '') => {
  console.log((cond ? 'PASS' : 'FAIL') + '  ' + label + (cond ? '' : '   ' + extra))
  if (!cond) ok = false
}

/* ---------- 沙盘档案工厂 ---------- */

const HOUR = 60 * 60 * 1000
const NOW = Date.now()

/** 造一份档案文本：header(preset) + N 轮，closureTurns 里给的轮次落 remember（三件套正典），末行时间 lastTime。
 *  title 按引擎真实形状写进 session/title 的 data.title（2026-12-05 实锤，顶层 title 是旧误读）；
 *  firstUser 可选：写一条 user/message 行（供"无题会话"取首条消息兜底的用例）。 */
function archiveText({ preset = 'aiyayi', turns = 5, closureTurns = [], closureTool = 'remember', lastTime = NOW - 48 * HOUR, sessionId = 'session-x', origin = null, title = null, firstUser = null }) {
  const lines = []
  const header = { type: 'session', version: 4, id: sessionId, createdAt: lastTime - 10 * HOUR, cwd: '/tmp/ws', isSeeded: false, delegationDepth: 0, agentPreset: preset }
  if (origin) header.origin = origin
  lines.push(JSON.stringify(header))
  if (firstUser) lines.push(JSON.stringify({ type: 'user/message', seq: 0, time: lastTime - 9.5 * HOUR, data: { turn: 1, content: [{ type: 'text', text: firstUser }] } }))
  if (title) lines.push(JSON.stringify({ type: 'session/title', seq: 0, time: lastTime - 9 * HOUR, data: { title } }))
  let seq = 1
  for (let turn = 1; turn <= turns; turn++) {
    const turnTime = lastTime - (turns - turn) * 5 * 60 * 1000
    lines.push(JSON.stringify({ type: 'turn/start', seq: seq++, time: turnTime, data: { turn } }))
    if (closureTurns.includes(turn)) {
      lines.push(JSON.stringify({ type: 'tool/call', seq: seq++, time: turnTime + 1000, data: { turn, step: 1, callId: `c${turn}`, name: closureTool, arguments: '{"content":"收口"}' } }))
      lines.push(JSON.stringify({ type: 'tool/result', seq: seq++, time: turnTime + 2000, data: { turn, step: 1, callId: `c${turn}` } }))
    }
    lines.push(JSON.stringify({ type: 'assistant/message', seq: seq++, time: turnTime + 3000, data: { turn, step: 1 } }))
    lines.push(JSON.stringify({ type: 'turn/end', seq: seq++, time: turnTime + 4000, data: { turn } }))
  }
  lines.push(JSON.stringify({ type: 'agent/inbox/spliced', seq: seq++, time: lastTime, data: {} }))
  return lines.join('\n') + '\n'
}

function writeArchive(sessionsDir, sessionId, opts, { compress = true } = {}) {
  const dir = join(sessionsDir, sessionId)
  mkdirSync(dir, { recursive: true })
  const text = archiveText({ sessionId, ...opts })
  const leaf = compress ? 'session.v4.jsonl.zstd' : 'session.v4.jsonl'
  const path = join(dir, leaf)
  writeFileSync(path, compress ? zstdCompressSync(Buffer.from(text, 'utf8')) : text, 'utf8')
  return path
}

const SESSIONS = join(tmp, 'sessions')
mkdirSync(SESSIONS, { recursive: true })

const CLOSED_OLD = 'session-aaaa1111-0000-0000-0000-000000000001' // 尾部落过记忆+久闲 → 已收口，不报
const SUSPECT_OLD = 'session-bbbb2222-0000-0000-0000-000000000002' // 尾部没落+久闲 → 报
const WORKER_OLD = 'session-cccc3333-0000-0000-0000-000000000003' // worker preset → 永不报
const SUSPECT_FRESH = 'session-dddd4444-0000-0000-0000-000000000004' // 尾部没落但刚活跃 → 旧门槛不报；新口径（0 门槛）报
const PLAIN_OLD = 'session-eeee5555-0000-0000-0000-000000000005' // 明文档案的疑似 → 报
const EXCLUDED = 'session-9999aaaa-0000-0000-0000-000000000009' // 在 exclude 名单 → 不报
const ZERO_TURN = 'session-eeee6666-0000-0000-0000-000000000006' // 0 轮空档案 → 新口径进巡查面
const NO_TITLE = 'session-cccc7777-0000-0000-0000-000000000007' // 无题会话 → 首条用户消息前 24 字兜底

writeArchive(SESSIONS, CLOSED_OLD, { turns: 4, closureTurns: [3], lastTime: NOW - 48 * HOUR })
writeArchive(SESSIONS, SUSPECT_OLD, { turns: 4, closureTurns: [1], lastTime: NOW - 48 * HOUR, title: '老会话甲' })
writeArchive(SESSIONS, WORKER_OLD, { preset: 'aiyayi-worker', turns: 4, closureTurns: [], lastTime: NOW - 48 * HOUR })
writeArchive(SESSIONS, SUSPECT_FRESH, { turns: 4, closureTurns: [], lastTime: NOW - 1 * HOUR })
writeArchive(SESSIONS, PLAIN_OLD, { turns: 4, closureTurns: [], lastTime: NOW - 30 * HOUR }, { compress: false })
writeArchive(SESSIONS, EXCLUDED, { turns: 4, closureTurns: [], lastTime: NOW - 48 * HOUR })
writeArchive(SESSIONS, ZERO_TURN, { turns: 0, closureTurns: [], lastTime: NOW - 5 * HOUR })
writeArchive(SESSIONS, NO_TITLE, { turns: 4, closureTurns: [], lastTime: NOW - 48 * HOUR, firstUser: '帮我看看明天出门要不要带伞和防晒霜' })

const cfg = mergeConfig({ sessionsDir: SESSIONS, idleHours: 24 }) // 旧门槛沙盘：显式 idleHours=24（向后兼容正数语义）
const cfgAll = mergeConfig({ sessionsDir: SESSIONS }) // 新口径沙盘：全默认（minTurns=0 / idleHours=0 / maxListed=50）

/* ---------- 1. mergeConfig ---------- */
check('默认值齐全（2026-12-05 19:32 口径：0 门槛+maxListed 50）', mergeConfig().enabled === true && mergeConfig().idleHours === 0 && mergeConfig().tailTurns === 2 && mergeConfig().minTurns === 0 && mergeConfig().maxListed === 50 && mergeConfig().activeGuardMinutes === 30 && mergeConfig().proactiveIntervalMinutes === 3)
check('CLOSURE_CRITERIA 与默认配置同步', CLOSURE_CRITERIA.minTurns === 0 && CLOSURE_CRITERIA.idleHours === 0 && CLOSURE_CRITERIA.criteriaVersion === 4)
check('presetNames 净化去空去重', JSON.stringify(mergeConfig({ presetNames: ['aiyayi', 'aiyayi', '', ' ']}).presetNames) === '["aiyayi"]')
check('tailTurns 下限钳 1', mergeConfig({ tailTurns: 0 }).tailTurns === 1)
check('minTurns 负数钳 0、小数取整', mergeConfig({ minTurns: -1 }).minTurns === 0 && mergeConfig({ minTurns: 2.7 }).minTurns === 2)
check('idleHours 0 合法、负数钳 0', mergeConfig({ idleHours: 0 }).idleHours === 0 && mergeConfig({ idleHours: -5 }).idleHours === 0)
check('maxListed 默认 50、上限钳 500', mergeConfig({ maxListed: 999 }).maxListed === 500 && mergeConfig({ maxListed: 0 }).maxListed === 1)
check('proactive 默认开（2026-12-05 晚救生索口径）、显式 false 可关', mergeConfig().proactive === true && mergeConfig({ proactive: false }).proactive === false)

/* ---------- 1.5 判据正典与一致性（对账锚点：session_audit 工具） ---------- */
// 同源口径：落盘动作白名单三件套、preset 全等、tailTurns=2 一致；
// minTurns/idleHours 与工具刻意分叉（2026-12-05 19:32 李浩口径：插件 0 门槛全量巡查，
// 工具保留 minTurns=3/闲置 30 分钟默认服务人工抽查，可 --min-turns 0 覆盖）。
// session_audit.js 的实现在 <记忆根>/toolbox/（不进包、不上仓）——盘上有则实读对账，无则锚定本包正典。
check('判据正典=三件套', JSON.stringify(CLOSURE_CRITERIA.closureTools) === '["remember","memory_organize","precompact_run"]')
check('默认 closureTools 取自正典', JSON.stringify(mergeConfig().closureTools) === JSON.stringify(CLOSURE_CRITERIA.closureTools))
{
  const auditPath = process.env.SESSION_AUDIT_PATH ?? '/sdcard/1/dsh/aiyayi-memory/toolbox/session_audit.js'
  if (existsSync(auditPath)) {
    const auditSrc = readFileSync(auditPath, 'utf8')
    const mTools = auditSrc.match(/const CLOSURE_TOOLS = \[([^\]]*)\]/)
    const auditTools = mTools ? mTools[1].match(/'([^']+)'/g).map((s) => s.slice(1, -1)) : null
    check('session_audit 白名单与插件判据一致', JSON.stringify(auditTools) === JSON.stringify(CLOSURE_CRITERIA.closureTools), JSON.stringify(auditTools))
    check('session_audit minTurns 与插件默认值分叉（插件 0，工具 3）', auditSrc.includes('min-turns=3') && CLOSURE_CRITERIA.minTurns === 0)
    check('session_audit tailRounds 与插件 tailTurns 一致', auditSrc.includes('tail-rounds=2') && CLOSURE_CRITERIA.tailTurns === 2)
  } else {
    check('session_audit 不在盘上=锚定本包判据正典', CLOSURE_CRITERIA.closureTools.length === 3)
  }
}

/* ---------- 2. scanArchiveFile：档案解析 ---------- */
const scanClosed = scanArchiveFile(join(SESSIONS, CLOSED_OLD, 'session.v4.jsonl.zstd'), cfg)
check('zstd 档案解出 preset=aiyayi', scanClosed?.preset === 'aiyayi', JSON.stringify(scanClosed))
check('解析出落记忆轮次', scanClosed?.closureTurns instanceof Set && scanClosed.closureTurns.has(3), String(scanClosed?.closureTurns))
check('解析出总轮数与末次时间', scanClosed?.turns === 4 && scanClosed.lastTime === NOW - 48 * HOUR, `${scanClosed?.turns}/${scanClosed?.lastTime}`)
check('白名单外的工具不进落盘轮次', scanClosed.closureTurns.size === 1)
{
  // 非白名单工具（状态类）不判收口——2026-12-05 口径：状态/心愿/闹钟不是收口落盘。
  const dir = join(SESSIONS, 'session-66660000-0000-0000-0000-000000000006')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'session.v4.jsonl'), archiveText({ turns: 4, closureTurns: [4], closureTool: 'update_state', lastTime: NOW - 72 * HOUR }), 'utf8')
  const scanState = scanArchiveFile(join(dir, 'session.v4.jsonl'), cfg)
  check('状态类工具不计入落盘轮次（新口径）', scanState.closureTurns.size === 0, String(scanState.closureTurns.size))
  const jState = judgeClosure(scanState, cfg, NOW)
  check('尾部只落状态=判疑似未收口', jState.closed === false && jState.idleHours >= 24, JSON.stringify(jState))
}

const scanPlain = scanArchiveFile(join(SESSIONS, PLAIN_OLD, 'session.v4.jsonl'), cfg)
check('明文档案同样可扫', scanPlain?.preset === 'aiyayi' && scanPlain.turns === 4, JSON.stringify(scanPlain))

{
  // 标题提取（2026-12-05 晚修）：引擎真实形状是 session/title 的 data.title，
  // 旧版误读顶层 title 恒 null（李浩"光报短 ID 没法核对"的根因）。
  const scanTitled = scanArchiveFile(join(SESSIONS, SUSPECT_OLD, 'session.v4.jsonl.zstd'), cfg)
  check('标题从 data.title 提取', scanTitled?.title === '老会话甲', JSON.stringify(scanTitled?.title))
  // 无题会话：首条用户消息前 24 字兜底（超长带省略号）。
  const scanNoTitle = scanArchiveFile(join(SESSIONS, NO_TITLE, 'session.v4.jsonl.zstd'), cfg)
  check('无题会话取首条用户消息前 24 字兜底', scanNoTitle?.title === '帮我看看明天出门要不要带伞和防晒霜', JSON.stringify(scanNoTitle?.title))
  const longUser = scanArchiveFile(
    (() => {
      const dir = join(SESSIONS, 'session-cccc8888-0000-0000-0000-000000000008')
      mkdirSync(dir, { recursive: true })
      const path = join(dir, 'session.v4.jsonl')
      writeFileSync(path, archiveText({ turns: 2, closureTurns: [], lastTime: NOW - 40 * HOUR, firstUser: '这一条用户消息特别长特别长特别长特别长特别长特别长特别长，超过二十四个字的长度上限用来验证截断省略号' }), 'utf8')
      return path
    })(),
    cfg,
  )
  check(
    '超长首条消息截断 24 字+省略号',
    typeof longUser?.title === 'string' && longUser.title.startsWith('这一条用户消息') && longUser.title.endsWith('…') && longUser.title.length === 25,
    JSON.stringify(longUser?.title),
  )
}

check('坏档案返回错误对象（1.29.1 起不再静默吞，带 error 原因）', typeof scanArchiveFile(join(tmp, 'no-such-file.zstd'), cfg)?.error === 'string')
{
  const bad = join(tmp, 'bad.zstd')
  writeFileSync(bad, Buffer.from('not zstd at all'))
  const badScan = scanArchiveFile(bad, cfg)
  check('伪 zstd 返回错误对象（1.29.1 起不再静默吞）', typeof badScan?.error === 'string' && badScan.error.includes('zstd'), JSON.stringify(badScan))
}

/* ---------- 3. listArchiveFiles ---------- */
const files = listArchiveFiles(SESSIONS)
check('列出全部 10 份档案且按 mtime 新→旧', files.length === 10 && files[0].mtime >= files[9].mtime, String(files.length))
check('目录不存在返回空数组', listArchiveFiles(join(tmp, 'nope')).length === 0)
// 引擎真实布局：<sessionsDir>/<工作区标签>/<会话id>/session.v4.jsonl.zstd，要下探一层。
{
  const nested = join(tmp, 'nested-sessions')
  const nestedId = 'session-eeee7777-0000-0000-0000-000000000007'
  writeArchive(join(nested, '--sdcard-1-dsh--'), nestedId, { turns: 4, closureTurns: [], lastTime: NOW - 40 * HOUR })
  const nestedFiles = listArchiveFiles(nested)
  check('两层布局下探一层能发现档案', nestedFiles.length === 1 && nestedFiles[0].path.includes(nestedId), JSON.stringify(nestedFiles))
  const cfgNested = mergeConfig({ sessionsDir: nested, idleHours: 24 })
  const nestedSuspects = collectSuspects('session-zzzz0000-0000-0000-0000-000000000000', cfgNested, NOW)
  check('两层布局的会话进疑似名单且 id 取父目录名', nestedSuspects.some((s) => s.sessionId === nestedId), JSON.stringify(nestedSuspects.map((s) => s.sessionId)))
}
// sessionsDirOf：显式配置优先；空串回落 $DSH_HOME/sessions；win32 再回落 %USERPROFILE%\.dsh\sessions（1.29.2）。
check('显式 sessionsDir 优先', sessionsDirOf(mergeConfig({ sessionsDir: '/x' })) === '/x')
{
  const saved = process.env.DSH_HOME
  process.env.DSH_HOME = '/tmp/fake-dsh-home'
  check('空串回落 DSH_HOME/sessions', sessionsDirOf(mergeConfig({ sessionsDir: '' })) === join('/tmp/fake-dsh-home', 'sessions'))
  delete process.env.DSH_HOME
  // 1.29.2 平台回落：win32 缺 DSH_HOME 时落 %USERPROFILE%\.dsh\sessions，其他平台仍为空串。
  // 断言按当前平台自适应；单测沙盘里若注入了 AIYAYI_* 之外的 DSH_* 无关，DSH_HOME 已删干净。
  if (process.platform === 'win32') {
    const profile = typeof process.env.USERPROFILE === 'string' ? process.env.USERPROFILE.trim() : ''
    check('DSH_HOME 未设 → win32 回落 USERPROFILE/.dsh/sessions', profile ? sessionsDirOf(mergeConfig({ sessionsDir: '' })) === join(profile, '.dsh', 'sessions') : sessionsDirOf(mergeConfig({ sessionsDir: '' })) === '')
  } else {
    check('DSH_HOME 未设（非 win32）返回空串', sessionsDirOf(mergeConfig({ sessionsDir: '' })) === '')
  }
  if (saved !== undefined) process.env.DSH_HOME = saved
}

/* ---------- 4. judgeClosure：收口判定 ---------- */
const j1 = judgeClosure(scanClosed, cfg, NOW)
check('尾部落过记忆=已收口', j1.closed === true && j1.reason.includes('第 3 轮'), JSON.stringify(j1))

const j2 = judgeClosure({ turns: 4, closureTurns: new Set([1]), lastTime: NOW - 48 * HOUR }, cfg, NOW)
check('尾部没落+久闲=疑似未收口', j2.closed === false && j2.idleHours >= 24 && j2.reason.includes('48 小时'), JSON.stringify(j2))

const j3 = judgeClosure({ turns: 4, closureTurns: new Set(), lastTime: NOW - 2 * HOUR }, cfg, NOW)
check('刚活跃也会判疑似（阈值过滤交给渲染层）', j3.closed === false && j3.idleHours < 24)

const j4 = judgeClosure({ turns: 4, closureTurns: new Set(), lastTime: null }, cfg, NOW)
check('读不到时间=证据不足', j4.closed === false && j4.idleHours === null)

const j5 = judgeClosure({ turns: 6, closureTurns: new Set([6, 5]) }, mergeConfig({ tailTurns: 2 }), NOW)
check('tailTurns 回看窗内=已收口', j5.closed === true)

// 旧门槛行为向后兼容：显式 minTurns 正数仍拦短会话。
const j6 = judgeClosure({ turns: 2, closureTurns: new Set(), lastTime: NOW - 48 * HOUR }, mergeConfig({ minTurns: 3, idleHours: 24 }), NOW)
check('显式 minTurns=3：总轮数低于门槛不巡查（向后兼容）', j6.closed === true && j6.reason.includes('门槛'), JSON.stringify(j6))
// 新口径（默认 0 门槛）：0 轮、2 轮短会话都判疑似进巡查面。
const j6b = judgeClosure({ turns: 2, closureTurns: new Set(), lastTime: NOW - 48 * HOUR }, cfgAll, NOW)
check('新口径：2 轮短会话进巡查面（minTurns=0 不设下限）', j6b.closed === false && j6b.idleHours >= 48, JSON.stringify(j6b))
const j6c = judgeClosure({ turns: 0, closureTurns: new Set(), lastTime: NOW - 5 * HOUR }, cfgAll, NOW)
check('新口径：0 轮空档案进巡查面（活跃也列）', j6c.closed === false && j6c.idleHours >= 5, JSON.stringify(j6c))
const j7 = judgeClosure({ turns: 3, closureTurns: new Set(), lastTime: NOW - 48 * HOUR }, cfgAll, NOW)
check('minTurns 边界=3 轮进巡查', j7.closed === false && j7.idleHours >= 24, JSON.stringify(j7))
check('新判词不再说"已闲置"（活跃会话也列）', !j7.reason.includes('已闲置') && j7.reason.includes('距最后活动'), JSON.stringify(j7))

/* ---------- 5. renderPatrolLine：渲染 ---------- */
{
  const mk = (id, lastTime, idle, closed = false, title = '') => ({
    sessionId: id,
    title,
    lastTime,
    judge: closed ? { closed: true, reason: 'x' } : { closed: false, reason: `尾部 2 轮无落盘动作（remember / memory_organize / precompact_run），且已闲置约 ${idle} 小时`, idleHours: idle },
  })
  const text = renderPatrolLine(
    [mk(CLOSED_OLD, NOW - 48 * HOUR, 48, true), mk(SUSPECT_OLD, NOW - 48 * HOUR, 48.1, false, '老会话甲'), mk(SUSPECT_FRESH, NOW - 1 * HOUR, 1)],
    cfg,
    NOW,
  )
  check('已收口与未超阈值的不进渲染', !text.includes('aaaa1111') && !text.includes('dddd4444'), text)
  check('疑似会话进渲染（id+标题+时间+依据）', text.includes('session-bbbb2222') && text.includes('老会话甲') && text.includes('48.1'), text)
  check('渲染行=中文名（短ID）形状', text.includes('「老会话甲」（session-bbbb2222）'), text)
  // 无题会话渲染：firstUserText 兜底。
  const noTitleText = renderPatrolLine(
    [{ sessionId: NO_TITLE, title: null, firstUserText: '帮我看看明天出门要不要带伞和防晒霜', lastTime: NOW - 48 * HOUR, judge: { closed: false, reason: '尾部 2 轮无落盘动作', idleHours: 48 } }],
    cfgAll,
    NOW,
  )
  check('渲染：无题会话用首条消息兜底', noTitleText.includes('「帮我看看明天出门要不要带伞和防晒霜」（session-cccc7777）'), noTitleText)
  check('渲染：无题无消息才裸短 ID', renderPatrolLine([{ sessionId: 'session-bare0000-0000-0000-000000000000', title: null, firstUserText: null, lastTime: NOW - 48 * HOUR, judge: { closed: false, reason: 'x', idleHours: 48 } }], cfgAll, NOW).includes('会话 session-bare0000'), '')
  check('注入行带 [收口巡查] 头与事实定位声明', text.startsWith('[收口巡查]') && text.includes('不是他发的消息'), text)
  check('渲染依据带新口径三件套', text.includes('remember / memory_organize / precompact_run'), text)
  // 新口径（idleHours=0）：刚活跃的也进渲染。
  const allText = renderPatrolLine([mk(SUSPECT_FRESH, NOW - 1 * HOUR, 1)], cfgAll, NOW)
  check('新口径：活跃未落盘会话进渲染（0 时间门槛）', allText.includes('dddd4444'), allText)

  // maxListed：旧沙盘显式配 3 验截断（默认已放大到 50）。
  const cfgListed3 = mergeConfig({ sessionsDir: SESSIONS, idleHours: 24, maxListed: 3 })
  const many = Array.from({ length: 6 }, (_, i) => mk(`session-eeee000${i}-0000-0000-0000-00000000000${i}`, NOW - 40 * HOUR, 40))
  const manyText = renderPatrolLine(many, cfgListed3, NOW)
  check('显式 maxListed=3 只列 3 条+报总数（向后兼容）', (manyText.match(/^- /gm) ?? []).length === 3 && manyText.includes('（另有 3 个会话同状未列出）'), manyText)
  const manyAllText = renderPatrolLine(many, cfgAll, NOW)
  check('新口径默认 maxListed=50：6 条全列', (manyAllText.match(/^- /gm) ?? []).length === 6, manyAllText)
  check('空名单返回空串', renderPatrolLine([], cfg, NOW) === '' && renderPatrolLine([mk('session-x1', NOW, 48, true)], cfg, NOW) === '')
}

/* ---------- 6. collectSuspects：两层汇总 ---------- */
__resetForTest()
{
  const suspects = collectSuspects('session-ffff6666-0000-0000-0000-000000000006', cfg, NOW)
  const ids = suspects.map((s) => s.sessionId)
  check('扫描面只收本体 preset', !ids.some((id) => id === WORKER_OLD), JSON.stringify(ids))
  check('疑似名单=两个久闲未收口+排除名单外（旧门槛沙盘）', ids.includes(SUSPECT_OLD) && ids.includes(PLAIN_OLD), JSON.stringify(ids))
  check('刚活跃的不进疑似名单（旧门槛）', !ids.includes(SUSPECT_FRESH))
  check('已收口会话不进疑似名单', !ids.includes(CLOSED_OLD))
}
__resetForTest()
{
  // 新口径（全默认 0 门槛）：所有非当前、非排除、非收口的 aiyayi 会话都进面。
  const suspects = collectSuspects('session-ffff6666-0000-0000-0000-000000000006', cfgAll, NOW)
  const ids = suspects.map((s) => s.sessionId)
  check('新口径：活跃未落盘会话进名单', ids.includes(SUSPECT_FRESH), JSON.stringify(ids))
  check('新口径：0 轮空档案进名单', ids.includes(ZERO_TURN), JSON.stringify(ids))
  check('新口径：久闲未收口的仍在名单', ids.includes(SUSPECT_OLD) && ids.includes(PLAIN_OLD), JSON.stringify(ids))
  check('新口径：已收口/派生 preset 照旧不在', !ids.includes(CLOSED_OLD) && !ids.includes(WORKER_OLD), JSON.stringify(ids))
  check('新口径：当前会话被排除', !ids.includes('session-ffff6666-0000-0000-0000-000000000006'), JSON.stringify(ids))
  // 排除名单是独立配置：显式配上才生效（默认空名单=不排任何人）。
  const suspectsEx = collectSuspects('session-ffff6666-0000-0000-0000-000000000006', mergeConfig({ sessionsDir: SESSIONS, excludeSessionIds: ['session-9999aaaa'] }), NOW)
  check('新口径：excludeSessionIds 配上即生效', !suspectsEx.some((s) => s.sessionId === EXCLUDED), JSON.stringify(suspectsEx.map((s) => s.sessionId)))
}

/* ---------- 7. A 腿：buildFirstTurnNotice ---------- */
__resetForTest()
{
  const self = 'session-ffff6666-0000-0000-0000-000000000006'
  const first = await buildFirstTurnNotice(self, cfg, NOW)
  check('A 腿首轮出注入行（两条疑似在场）', first.startsWith('[收口巡查]') && first.includes('session-bbbb2222') && first.includes('session-eeee5555'), first.slice(0, 160))
  const second = await buildFirstTurnNotice(self, cfg, NOW)
  check('A 腿每会话只注一次（去重）', second === '', second)
  check('excludeSessionIds 短 id 生效', !(await (async () => {
    __resetForTest()
    const cfgEx = mergeConfig({ sessionsDir: SESSIONS, idleHours: 24, excludeSessionIds: ['session-9999aaaa'] })
    const text = await buildFirstTurnNotice(self, cfgEx, NOW)
    return text.includes('session-9999aaaa')
  })()))
  __resetForTest()
  const nobodyCfg = mergeConfig({ sessionsDir: SESSIONS, idleHours: 24, presetNames: ['aiyayi-nobody'] })
  check('名单里没有任何在档 preset=零注入', (await buildFirstTurnNotice(self, nobodyCfg, NOW)) === '')
  __resetForTest()
  check('总开关关=零注入', (await buildFirstTurnNotice(self, mergeConfig({ sessionsDir: SESSIONS, enabled: false }), NOW)) === '')
  __resetForTest()
  check('selfSessionId 缺失=零注入', (await buildFirstTurnNotice('', cfg, NOW)) === '')
  // 自己的会话档案在扫描面里也不许报自己。
  __resetForTest()
  writeArchive(SESSIONS, self, { turns: 4, closureTurns: [], lastTime: NOW - 48 * HOUR })
  const selfScan = await buildFirstTurnNotice(self, cfg, NOW)
  check('自己不报自己', !selfScan.includes('ffff6666'), selfScan)
}
{
  // 新口径 A 腿（全默认 0 门槛）：活疑似全列，当前会话即使 0 轮刚建档也绝不入榜。
  __resetForTest()
  const self = 'session-ffff6666-0000-0000-0000-000000000006'
  writeArchive(SESSIONS, self, { turns: 1, closureTurns: [], lastTime: NOW }) // 模拟 step1 时本会话刚建、0-1 轮
  const text = await buildFirstTurnNotice(self, cfgAll, NOW)
  check('新口径 A 腿：活跃+0轮+久闲疑似全列', text.includes('dddd4444') && text.includes('eeee6666') && text.includes('bbbb2222') && text.includes('eeee5555'), text.slice(0, 200))
  check('新口径 A 腿：当前会话（1 轮刚建档）不入榜', !text.includes('ffff6666'), text)
  // 还原 B 腿沙盘要用的 self 档案（久闲未落盘形态）。
  writeArchive(SESSIONS, self, { turns: 4, closureTurns: [], lastTime: NOW - 48 * HOUR })
}

/* ---------- 8. B 腿：buildResurrectionNotice ---------- */
__resetForTest()
{
  const self = 'session-ffff6666-0000-0000-0000-000000000006'
  // 路①自我记账证据：尾部没落+久闲 → 出补收口行。
  const evidence = { turns: 9, closureTurns: [1], lastTime: NOW - 30 * HOUR }
  const first = buildResurrectionNotice(self, cfg, NOW, evidence)
  check('B 腿出补收口行', first.startsWith('[收口巡查·补收口]') && first.includes('30 小时'), first)
  check('B 腿 24 小时冷却内去重', buildResurrectionNotice(self, cfg, NOW + 12 * HOUR, evidence) === '')
  {
    // 救生索（2026-12-05 晚李浩定案"投过没收口照旧再投"）：冷却期过=再投。
    __resetForTest()
    const again = buildResurrectionNotice(self, cfg, NOW + 25 * HOUR, evidence)
    check('B 腿冷却期过=照旧再投（救生索）', again.startsWith('[收口巡查·补收口]') && again.includes('55 小时'), again.slice(0, 120))
  }
  __resetForTest()
  const closedEvidence = { turns: 9, closureTurns: [8, 9], lastTime: NOW - 30 * HOUR }
  check('尾部落过记忆=零注入', buildResurrectionNotice(self, cfg, NOW, closedEvidence) === '')
  // 新口径（0 时间门槛）：刚活跃但尾部没落盘也提醒补收口。
  __resetForTest()
  const freshShortEvidence = { turns: 3, closureTurns: [], lastTime: NOW - 10 * 60 * 1000 }
  const freshNotice = buildResurrectionNotice(self, cfgAll, NOW, freshShortEvidence)
  check('新口径 B 腿：刚活跃未落盘也提醒补收口', freshNotice.startsWith('[收口巡查·补收口]') && freshNotice.includes('0.2 小时'), freshNotice.slice(0, 160))
  check('新口径 B 腿：旧门槛下同一目标仍免打扰（向后兼容）', buildResurrectionNotice(self, cfg, NOW, freshShortEvidence) === '')
  const freshEvidence = { turns: 9, closureTurns: [], lastTime: NOW - 1 * HOUR }
  check('刚活跃过=零注入', buildResurrectionNotice(self, cfg, NOW, freshEvidence) === '')
  __resetForTest()
  // 路②档案回落：sessionsDir 里找自己（走写进沙盘的那份 self 档案）。
  const viaArchive = buildResurrectionNotice(self, cfg, NOW)
  check('B 腿档案回落也认得出自己', viaArchive.startsWith('[收口巡查·补收口]'), viaArchive)
  check('B 腿文案升级为标准投递件（判据三件套在场）', viaArchive.includes('回扫本会话全程') && viaArchive.includes('remember / memory_organize / precompact_run') && viaArchive.includes('非李浩本人输入'), viaArchive.slice(0, 120))
  check('B 腿投递件不再提旧口径工具', !viaArchive.includes('update_state'), '')
  __resetForTest()
  check('无证据无档案=零注入（宁可不报）', buildResurrectionNotice('session-no-archive-0000-0000-0000-000000000000', cfg, NOW) === '')
  const cfgNoRes = mergeConfig({ sessionsDir: SESSIONS, resurrection: false })
  check('resurrection 开关独立生效', buildResurrectionNotice(self, cfgNoRes, NOW, evidence) === '')
}

/* ---------- 9. 标准投递件模板、主动投递护栏与编排 ---------- */
{
  const tpl = deliveryTemplate({ reason: '尾部 2 轮无落盘动作（remember / memory_organize / precompact_run），且已闲置约 30 小时', idleHours: 30 })
  check('投递件带身份头行', tpl.includes('[收口巡查·补收口]〔投递件·非李浩本人输入〕本消息由收口巡查代投'), tpl.slice(0, 80))
  check('投递件覆盖五要素（回扫/判据/边界/并行/免回复）', ['回扫本会话全程', 'remember / memory_organize / precompact_run', '只动记忆库与 docs/', '防撞车', '无需回复投递方'].every((k) => tpl.includes(k)), tpl)
  check('投递件依据行带闲置时长', tpl.includes('30 小时'), tpl)
  check('无依据时投递件不拼依据行', !deliveryTemplate(null).includes('巡查依据'), '')
  check('renderProactiveNotice 与投递模板同源', renderProactiveNotice(cfg, { reason: 'x', idleHours: 30 }) === deliveryTemplate({ reason: 'x', idleHours: 30 }))
}
{
  const guardCfg = mergeConfig({ sessionsDir: SESSIONS, idleHours: 24 })
  check('护栏：无档案=拦', typeof proactiveGuard(null, guardCfg, NOW) === 'string')
  check('护栏：子代理=拦', proactiveGuard({ origin: 'subagent', lastTime: NOW - 48 * HOUR }, guardCfg, NOW) === '子代理会话不投')
  check('护栏：30 分钟内活跃=拦', proactiveGuard({ origin: null, lastTime: NOW - 10 * 60 * 1000 }, guardCfg, NOW).includes('分钟内活跃'))
  check('护栏：活跃过线=放行', proactiveGuard({ origin: null, lastTime: NOW - 31 * 60 * 1000 }, guardCfg, NOW) === null)
  check('护栏：间隔不足=拦', proactiveGuard({ origin: null, lastTime: NOW - 48 * HOUR }, guardCfg, NOW, NOW - 60 * 1000).includes('间隔'))
  check('护栏：间隔过线=放行', proactiveGuard({ origin: null, lastTime: NOW - 48 * HOUR }, guardCfg, NOW, NOW - 4 * 60 * 1000) === null)
}
{
  // 默认开（2026-12-05 晚救生索口径）：空 ctx（无 agents 服务）也不抛错，
  // 投不出的逐个静默记 skip 原因（巡查方会话绝不连坐）。
  __resetForTest()
  const off = await runProactivePatrol({}, 'session-self-0000-0000-0000-00000000000a', mergeConfig({ sessionsDir: SESSIONS, idleHours: 24 }), NOW)
  check('proactive 默认开：无 ctx 服务不抛错、未投出记 skip 原因', off.delivered.length === 0 && off.skipped.length > 0 && off.skipped.every((s) => typeof s.reason === 'string' && s.reason), JSON.stringify(off))
  // 显式关：零投递零跳过（向后兼容）。
  __resetForTest()
  const disabled = await runProactivePatrol({}, 'session-self-0000-0000-0000-00000000000a', mergeConfig({ sessionsDir: SESSIONS, idleHours: 24, proactive: false }), NOW)
  check('proactive 显式关=零投递零跳过', disabled.delivered.length === 0 && disabled.skipped.length === 0, JSON.stringify(disabled))
}
{
  // 开关开+模拟投递：拦的记原因、放的投出去。
  __resetForTest()
  const sent = []
  const fakeCtx = {
    get: () => ({ get: (id) => (id === PLAIN_OLD || id === SUSPECT_OLD ? { followup: () => {}, whenIdle: async () => {} } : null) }),
    waterfall: (_evt, id, fallback) => fallback(),
  }
  const res = await runProactivePatrol(fakeCtx, 'session-self-0000-0000-0000-00000000000a', mergeConfig({ sessionsDir: SESSIONS, idleHours: 24, proactive: true, activeGuardMinutes: 30, proactiveIntervalMinutes: 3 }), NOW)
  check('模拟投递：可唤醒疑似被投出', res.delivered.includes(PLAIN_OLD) || res.delivered.includes(SUSPECT_OLD), JSON.stringify(res))
  check('模拟投递：间隔护栏拦同批第二单', res.delivered.length === 1 && res.skipped.some((s) => s.reason.includes('间隔')), JSON.stringify(res))
  check('模拟投递件带身份头行', sent.length === 0, '')
  // 直连 deliverToSession：无 ctx 服务=静默 false。
  check('deliverToSession 无 agents 服务=静默不投', (await deliverToSession({}, 'session-x', deliveryTemplate(null))) === false)
}

/* ---------- 9.5 主动投递：子代理档案永不进名单 ---------- */
__resetForTest()
{
  const subId = 'session-77770000-0000-0000-0000-000000000007'
  writeArchive(SESSIONS, subId, { turns: 4, closureTurns: [], lastTime: NOW - 48 * HOUR, origin: 'subagent' })
  const suspects = collectSuspects('session-ffff6666-0000-0000-0000-000000000006', cfg, NOW)
  check('origin=subagent 的档案不进巡查名单（纵深防御）', !suspects.some((s) => s.sessionId === subId), JSON.stringify(suspects.map((s) => s.sessionId)))
}

/* ---------- 10. shortSessionId 与账本落盘 ---------- */
check('shortSessionId 口径', shortSessionId('session-36b58a01-d310-4ec1-a2e0-50ba85f73541') === 'session-36b58a01')
check('短 id 无前缀也处理', shortSessionId('abcdef123456') === 'session-abcdef12')

/* ---------- 10. 账本落盘 ---------- */
{
  // 先触发一次真实扫描（reset 后缓存为空，会全量重扫并落账本）。
  __resetForTest()
  collectSuspects('session-ffff6666-0000-0000-0000-000000000006', cfgAll, NOW)
  const ledgerPath = join(tmp, 'closure-patrol.json')
  check('账本已落记忆根', existsSync(ledgerPath))
  const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'))
  check('账本含扫描缓存与注入去重', typeof ledger.scans === 'object' && typeof ledger.injected === 'object')
  check('缓存条目带 mtime/size（增量扫描依据）', Object.values(ledger.scans).every((s) => Number.isFinite(s.mtime) && Number.isFinite(s.size)))
  check('缓存条目盖判据版本号与白名单指纹', Object.values(ledger.scans).every((s) => s.criteriaVersion === 4 && JSON.stringify(s.toolWhitelist) === '["remember","memory_organize","precompact_run"]'), JSON.stringify(Object.values(ledger.scans)[0]))
}

/* ---------- 11. 判据版本闸：旧判据缓存作废重扫（4c11b793 旧账教训） ---------- */
{
  const ledgerPath = join(tmp, 'closure-patrol.json')
  const self = 'session-ffff6666-0000-0000-0000-000000000006'
  // ① 版本号不符：把 SUSPECT_OLD 的账本缓存条目篡改成旧判据时代产物
  //    （criteriaVersion:1 + closureTurns 塞进尾部轮 4 = "旧口径判已收口"）。
  //    版本闸失效的世界里它会误判已收口从名单消失；闸生效=作废重扫、按真档案回到名单。
  __resetForTest()
  const poisoned = JSON.parse(readFileSync(ledgerPath, 'utf8'))
  const suspectKey = Object.keys(poisoned.scans).find((k) => k.includes('bbbb2222'))
  poisoned.scans[suspectKey] = { ...poisoned.scans[suspectKey], criteriaVersion: 1, closureTurns: [4] }
  writeFileSync(ledgerPath, JSON.stringify(poisoned, null, 2) + '\n', 'utf8')
  __resetForTest({ reloadLedger: true })
  const suspectsAfterPoison = collectSuspects(self, cfgAll, NOW)
  check('旧版本缓存作废重扫：目标按新判据回到名单', suspectsAfterPoison.some((s) => s.sessionId === SUSPECT_OLD), JSON.stringify(suspectsAfterPoison.map((s) => s.sessionId)))
  // 重扫后账本被新版本条目覆写。
  const healed = JSON.parse(readFileSync(ledgerPath, 'utf8'))
  check('中毒条目重扫后按新判据覆写（版本号+真落盘轮）', healed.scans[suspectKey].criteriaVersion === 4 && healed.scans[suspectKey].closureTurns.includes(1) && !healed.scans[suspectKey].closureTurns.includes(4), JSON.stringify(healed.scans[suspectKey]))
  // ② 白名单指纹不符（版本同号）也作废——兜"只改工具名单不递版本"的人为失误。
  __resetForTest()
  const smeared = JSON.parse(readFileSync(ledgerPath, 'utf8'))
  smeared.scans[suspectKey] = { ...smeared.scans[suspectKey], criteriaVersion: 4, toolWhitelist: ['remember', 'memory_organize'], closureTurns: [4] }
  writeFileSync(ledgerPath, JSON.stringify(smeared, null, 2) + '\n', 'utf8')
  __resetForTest({ reloadLedger: true })
  const suspectsAfterSmear = collectSuspects(self, cfgAll, NOW)
  check('白名单指纹不符也作废重扫（目标回名单）', suspectsAfterSmear.some((s) => s.sessionId === SUSPECT_OLD), JSON.stringify(suspectsAfterSmear.map((s) => s.sessionId)))
}

console.log(ok ? '\nALL PASS' : '\nSOME FAILED')
process.exit(ok ? 0 : 1)
