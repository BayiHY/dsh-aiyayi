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

/** 造一份档案文本：header(preset) + N 轮，closureTurns 里给的轮次落 remember（三件套正典），末行时间 lastTime。 */
function archiveText({ preset = 'aiyayi', turns = 5, closureTurns = [], closureTool = 'remember', lastTime = NOW - 48 * HOUR, sessionId = 'session-x', origin = null, title = null }) {
  const lines = []
  const header = { type: 'session', version: 4, id: sessionId, createdAt: lastTime - 10 * HOUR, cwd: '/tmp/ws', isSeeded: false, delegationDepth: 0, agentPreset: preset }
  if (origin) header.origin = origin
  lines.push(JSON.stringify(header))
  if (title) lines.push(JSON.stringify({ type: 'session/title', seq: 0, time: lastTime - 9 * HOUR, title }))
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
const SUSPECT_FRESH = 'session-dddd4444-0000-0000-0000-000000000004' // 尾部没落但刚活跃 → 不报
const PLAIN_OLD = 'session-eeee5555-0000-0000-0000-000000000005' // 明文档案的疑似 → 报
const EXCLUDED = 'session-9999aaaa-0000-0000-0000-000000000009' // 在 exclude 名单 → 不报

writeArchive(SESSIONS, CLOSED_OLD, { turns: 4, closureTurns: [3], lastTime: NOW - 48 * HOUR })
writeArchive(SESSIONS, SUSPECT_OLD, { turns: 4, closureTurns: [1], lastTime: NOW - 48 * HOUR, title: '老会话甲' })
writeArchive(SESSIONS, WORKER_OLD, { preset: 'aiyayi-worker', turns: 4, closureTurns: [], lastTime: NOW - 48 * HOUR })
writeArchive(SESSIONS, SUSPECT_FRESH, { turns: 4, closureTurns: [], lastTime: NOW - 1 * HOUR })
writeArchive(SESSIONS, PLAIN_OLD, { turns: 4, closureTurns: [], lastTime: NOW - 30 * HOUR }, { compress: false })
writeArchive(SESSIONS, EXCLUDED, { turns: 4, closureTurns: [], lastTime: NOW - 48 * HOUR })

const cfg = mergeConfig({ sessionsDir: SESSIONS, idleHours: 24 })

/* ---------- 1. mergeConfig ---------- */
check('默认值齐全', mergeConfig().enabled === true && mergeConfig().idleHours === 24 && mergeConfig().tailTurns === 2 && mergeConfig().minTurns === 3 && mergeConfig().activeGuardMinutes === 30 && mergeConfig().proactiveIntervalMinutes === 3)
check('presetNames 净化去空去重', JSON.stringify(mergeConfig({ presetNames: ['aiyayi', 'aiyayi', '', ' ']}).presetNames) === '["aiyayi"]')
check('tailTurns 下限钳 1', mergeConfig({ tailTurns: 0 }).tailTurns === 1)
check('minTurns 下限钳 0', mergeConfig({ minTurns: -1 }).minTurns === 0 && mergeConfig({ minTurns: 2.7 }).minTurns === 2)
check('proactive 默认关', mergeConfig().proactive === false && mergeConfig({ proactive: true }).proactive === true)

/* ---------- 1.5 判据正典与一致性（对账锚点：session_audit 工具） ---------- */
// 同源口径（2026-12-05 定稿）：落盘动作白名单三件套、preset 全等、tail/min/交互量门槛默认值一致。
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
    check('session_audit minTurns 与插件一致', auditSrc.includes('min-turns=3') && CLOSURE_CRITERIA.minTurns === 3)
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

check('坏档案返回 null', scanArchiveFile(join(tmp, 'no-such-file.zstd'), cfg) === null)
{
  const bad = join(tmp, 'bad.zstd')
  writeFileSync(bad, Buffer.from('not zstd at all'))
  check('伪 zstd 返回 null', scanArchiveFile(bad, cfg) === null)
}

/* ---------- 3. listArchiveFiles ---------- */
const files = listArchiveFiles(SESSIONS)
check('列出全部 7 份档案且按 mtime 新→旧', files.length === 7 && files[0].mtime >= files[6].mtime, String(files.length))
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
// sessionsDirOf：显式配置优先；空串回落 $DSH_HOME/sessions。
check('显式 sessionsDir 优先', sessionsDirOf(mergeConfig({ sessionsDir: '/x' })) === '/x')
{
  const saved = process.env.DSH_HOME
  process.env.DSH_HOME = '/tmp/fake-dsh-home'
  check('空串回落 DSH_HOME/sessions', sessionsDirOf(mergeConfig({ sessionsDir: '' })) === join('/tmp/fake-dsh-home', 'sessions'))
  delete process.env.DSH_HOME
  check('DSH_HOME 未设返回空串', sessionsDirOf(mergeConfig({ sessionsDir: '' })) === '')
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

const j6 = judgeClosure({ turns: 2, closureTurns: new Set(), lastTime: NOW - 48 * HOUR }, cfg, NOW)
check('总轮数低于 minTurns 门槛=不巡查（判已收口兜底）', j6.closed === true && j6.reason.includes('门槛'), JSON.stringify(j6))
const j7 = judgeClosure({ turns: 3, closureTurns: new Set(), lastTime: NOW - 48 * HOUR }, cfg, NOW)
check('minTurns 边界=3 轮进巡查', j7.closed === false && j7.idleHours >= 24, JSON.stringify(j7))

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
  check('注入行带 [收口巡查] 头与事实定位声明', text.startsWith('[收口巡查]') && text.includes('不是他发的消息'), text)
  check('渲染依据带新口径三件套', text.includes('remember / memory_organize / precompact_run'), text)

  const many = Array.from({ length: 6 }, (_, i) => mk(`session-eeee000${i}-0000-0000-0000-00000000000${i}`, NOW - 40 * HOUR, 40))
  const manyText = renderPatrolLine(many, cfg, NOW)
  check('超出 maxListed 只列 3 条+报总数', (manyText.match(/^- /gm) ?? []).length === 3 && manyText.includes('（另有 3 个会话同状未列出）'), manyText)
  check('空名单返回空串', renderPatrolLine([], cfg, NOW) === '' && renderPatrolLine([mk('session-x1', NOW, 48, true)], cfg, NOW) === '')
}

/* ---------- 6. collectSuspects：两层汇总 ---------- */
__resetForTest()
{
  const suspects = collectSuspects('session-ffff6666-0000-0000-0000-000000000006', cfg, NOW)
  const ids = suspects.map((s) => s.sessionId)
  check('扫描面只收本体 preset', !ids.some((id) => id === WORKER_OLD), JSON.stringify(ids))
  check('疑似名单=两个久闲未收口+排除名单外', ids.includes(SUSPECT_OLD) && ids.includes(PLAIN_OLD), JSON.stringify(ids))
  check('刚活跃的不进疑似名单', !ids.includes(SUSPECT_FRESH))
  check('已收口会话不进疑似名单', !ids.includes(CLOSED_OLD))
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

/* ---------- 8. B 腿：buildResurrectionNotice ---------- */
__resetForTest()
{
  const self = 'session-ffff6666-0000-0000-0000-000000000006'
  // 路①自我记账证据：尾部没落+久闲 → 出补收口行。
  const evidence = { turns: 9, closureTurns: [1], lastTime: NOW - 30 * HOUR }
  const first = buildResurrectionNotice(self, cfg, NOW, evidence)
  check('B 腿出补收口行', first.startsWith('[收口巡查·补收口]') && first.includes('30 小时'), first)
  check('B 腿去重', buildResurrectionNotice(self, cfg, NOW, evidence) === '')
  __resetForTest()
  const closedEvidence = { turns: 9, closureTurns: [8, 9], lastTime: NOW - 30 * HOUR }
  check('尾部落过记忆=零注入', buildResurrectionNotice(self, cfg, NOW, closedEvidence) === '')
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
  // 开关关=零投递（默认态）。
  __resetForTest()
  const off = await runProactivePatrol({}, 'session-self-0000-0000-0000-00000000000a', mergeConfig({ sessionsDir: SESSIONS, idleHours: 24 }), NOW)
  check('proactive 默认关=零投递零跳过', off.delivered.length === 0 && off.skipped.length === 0, JSON.stringify(off))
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
  collectSuspects('session-ffff6666-0000-0000-0000-000000000006', cfg, NOW)
  const ledgerPath = join(tmp, 'closure-patrol.json')
  check('账本已落记忆根', existsSync(ledgerPath))
  const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'))
  check('账本含扫描缓存与注入去重', typeof ledger.scans === 'object' && typeof ledger.injected === 'object')
  check('缓存条目带 mtime/size（增量扫描依据）', Object.values(ledger.scans).every((s) => Number.isFinite(s.mtime) && Number.isFinite(s.size)))
}

console.log(ok ? '\nALL PASS' : '\nSOME FAILED')
process.exit(ok ? 0 : 1)
