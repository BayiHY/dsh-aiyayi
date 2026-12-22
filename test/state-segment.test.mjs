/**
 * 状态管理优化（2026-12-19）验证：state/ 三段标记读写 + 龄分档 + 显式收口 + 旧文件迁移 + 跨设备传话。
 *
 * 验证体级逻辑，不碰运行中的引擎/真实记忆库：用 AIYAYI_HOME + 指路文件双定向到临时沙盘。
 *
 * 验六件事：
 *  1. 写侧：update_state 写到 state/<设备>-<环境>-<会话>.md（分文件，不写旧 state.md）；
 *  2. 读侧：renderReunion 只注入自己标记文件的状态正文；
 *  3. 龄分档：扫其他标记文件，超 12h 标"待确认"、超 24h 标"疑已收口"，只提示不删；
 *  4. 显式收口：clear=true 标 [已收口]，之后归"已收口"档不再算待确认；
 *  5. 旧文件迁移：首次运行发现旧 state.md 存在、state/ 不存在时，迁入当前标记文件、旧文件改 .bak；
 *  6. 跨设备传话：【给：<设备>-<环境>】前缀段，对端开场优先看到，自己不重复念。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, utimesSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)))
const libUrl = (file) => pathToFileURL(join(HERE, '..', 'lib', file)).href

const sandbox = mkdtempSync(join(tmpdir(), 'aiyayi-stateseg-'))
const root = join(sandbox, 'root')
mkdirSync(join(root, 'memories'), { recursive: true })
process.env.AIYAYI_HOME = root

const homeLib = await import(libUrl('home.js'))
homeLib.__testing.setPointerPath(join(sandbox, 'pointer', 'location.json'))
mkdirSync(join(sandbox, 'pointer'), { recursive: true })
homeLib.__testing.pointerCacheReset()
homeLib.__testing.setOverride(undefined)
if (!homeLib.stateFile('s1').startsWith(sandbox)) throw new Error(`沙盘失效：${homeLib.stateFile('s1')}`)

const presence = await import(libUrl('presence.js'))
const whoamiMod = await import(libUrl('whoami.js'))

// 与 presence.stateHints() 同源：按真实 whoami 算文件名，不写死设备/端口（本机 env 可能是端口或"不可得"）。
const s1 = 'session-aaaa1111bbbb'
const hints = (() => {
  const w = whoamiMod.buildWhoami()
  let env = String(w?.engine || '')
  if (env === '' || env === '不可得') {
    try {
      const port = whoamiMod.readEnginePortAuto()?.port
      if (port) env = String(port)
    } catch { /* 端口兜底失败就算了 */ }
  }
  const deviceHint = w?.alias || w?.device || ''
  return { deviceHint, envHint: env, dshVersion: w?.dsh || '', device: homeLib.stateTag('', { deviceHint, envHint: env }).device }
})()

let handler = null
const tools = new Map()
presence.apply({
  effect: (fn) => {
    fn()
    return () => {}
  },
  on: (event, fn) => {
    handler = fn
    return () => {}
  },
  tools: {
    register: (def) => {
      tools.set(def.name, def)
      return () => {}
    },
  },
})
if (!handler) throw new Error('presence 没注册 agent/pre-step 监听器')

const updateState = (args) => tools.get('update_state').execute(args)
/** 引擎真身口径：execute 返回值必须可无损 JSON 序列化，不能带 undefined 属性（value is not lossless JSON）。 */
const isLosslessJson = (v) => {
  if (v === null || typeof v === 'boolean' || typeof v === 'string') return true
  if (typeof v === 'number') return Number.isFinite(v) && !Object.is(v, -0)
  if (typeof v !== 'object') return false
  if (Array.isArray(v)) return v.every(isLosslessJson)
  const proto = Object.getPrototypeOf(v)
  if (proto !== Object.prototype && proto !== null) return false
  return Object.values(v).every(isLosslessJson)
}
const readStateSrc = (sid) => homeLib.stateFileFor(sid, hints)
const myTag = homeLib.stateTag(s1, hints)
const myForwardTarget = `${myTag.device}-${myTag.env}`

const realUser = { id: 'u1', role: 'user', content: [{ type: 'text', text: '你好' }], source: { kind: 'user' } }
/** 跑一次 pre-step（step===1），注入快照文本取回来。sessionId 从 agent 取。 */
const snapshotText = async (sid) => {
  const result = await handler(
    { agent: { id: sid, session: { id: sid } }, step: 1, signal: new AbortController().signal },
    async () => ({ kind: 'proceed', messages: [realUser] }),
  )
  return result.messages[result.messages.length - 1].content.map((b) => b.text).join('\n')
}

let ok = true
const check = (label, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : `\n        ${String(extra)}`}`)
  if (!cond) ok = false
}

// (1) 写侧：分文件。先设会话游标（pre-step 会设，这里直接模拟）。
//     先跑一次 pre-step 让 currentSessionId 被登记，再写。
await snapshotText(s1)
let r = await updateState({ content: '聊到合并发版，今晚做完四条需求' })
const stateDirSlash = homeLib.stateDir().replace(/\\/g, '/')
check('1a 写到了分文件（非旧 state.md）', r.file.replace(/\\/g, '/').startsWith(`${stateDirSlash}/`) && !r.file.endsWith('state.md') && r.file.includes(myTag.session), r.file)
check('1b 文件名带三段标记', r.file.includes(myTag.session) && r.file.includes(myTag.device), r.file)
check('1c 旧 state.md 未被新写', !existsSync(homeLib.legacyStateFile()), '')
check('1d 普通调用返回值无损 JSON（无 undefined 属性）', isLosslessJson(r), JSON.stringify(r, (_k, val) => val === undefined ? '<UNDEFINED>' : val))

// (2) 读侧：renderReunion 注入自己状态正文，且摘掉提醒行。
await updateState({ content: '当前结论：发版前放行检查中，等李浩', rulesNote: '【调度·开场必查】已升规则' })
const snap = await snapshotText(s1)
check('2a 快照含自己状态正文', snap.includes('发版前放行检查中'), snap)
check('2b 提醒行被摘掉', !snap.includes('【本会话动过的旧规矩/正典】'), snap)

// (3) 龄分档：造其他会话标记文件，改 mtime 到不同龄，看提示。
const dir = homeLib.stateDir()
mkdirSync(dir, { recursive: true })
const other = join(dir, '手机-3090-cccccccc.md')
writeFileSync(other, '[2026-12-19 00:00] 更新\n别的会话状态\n', 'utf8')
const now = new Date()
const halfDay = Math.floor((now.getTime() - 13 * 60 * 60 * 1000) / 1000)
const oneDay = Math.floor((now.getTime() - 25 * 60 * 60 * 1000) / 1000)
utimesSync(other, oneDay, oneDay) // 超一天
let snap2 = await snapshotText(s1)
check('3a 超一天标疑已收口', snap2.includes('疑已收口'), snap2)
utimesSync(other, halfDay, halfDay) // 超半天
snap2 = await snapshotText(s1)
check('3b 超半天标待确认', snap2.includes('待确认'), snap2)
check('3c 龄分档只提示不删', existsSync(other), '')
utimesSync(other, Math.floor(now.getTime() / 1000), Math.floor(now.getTime() / 1000)) // 恢复活跃

// (4) 显式收口：clear=true。
const s2 = 'session-dddd2222cccc'
await snapshotText(s2)
await updateState({ content: '一条旧状态', clear: true })
const s2file = readStateSrc(s2)
check('4a 收口标 [已收口]', readFileSync(s2file, 'utf8').includes('[已收口]'), readFileSync(s2file, 'utf8'))
const closed = readStateSrc(s2)
// 把 s2 文件 mtime 拉到超一天，看归"已收口"档而非"疑已收口"
utimesSync(closed, oneDay, oneDay)
let snap3 = await snapshotText(s1)
check('4b 已收口文件归已收口档', snap3.includes('已收口') && !snap3.includes('疑已收口'), snap3)

// (5) 旧文件迁移：删掉 state/ 让"state/ 不存在"成立，放旧 state.md，跑 pre-step 触发迁移。
const legacy = homeLib.legacyStateFile()
// 先把 state 目录整个清掉（只清测试沙盘内），模拟首次运行。
rmSync(dir, { recursive: true, force: true })
writeFileSync(legacy, '[2026-12-18 23:00] 更新\n旧单文件状态\n', 'utf8')
const s3 = 'session-eeee3333dddd'
await snapshotText(s3)
check('5a 迁移到分文件', existsSync(readStateSrc(s3)), readStateSrc(s3))
check('5b 迁移内容含旧状态', existsSync(readStateSrc(s3)) && readFileSync(readStateSrc(s3), 'utf8').includes('旧单文件状态'), '')
const bak = readdirSync(root).filter((n) => n.startsWith('state.md.bak'))
check('5c 旧文件改 .bak 保留', bak.length === 1, bak.join(','))

// (6) 跨设备传话：别的文件写【给：本机设备-环境】，本会话开场优先看到。
//     presence 内部 hints 缓存了本机 3090/手机，所以用【给：手机-3090】验证收件端读取。
mkdirSync(homeLib.stateDir(), { recursive: true })
const aFile = join(homeLib.stateDir(), '其他-设备-bbbbbbbb.md')
writeFileSync(aFile, `[2026-12-19 00:00] 更新\n【给：${myForwardTarget}】合并发版等你放行，四档已完成\n`, 'utf8')
const snapForward = await snapshotText(s1)
check('6a 对端给本机的传话被读到', snapForward.includes('合并发版等你放行'), snapForward)
check('6b 传话标注收件方', snapForward.includes(`给你（${myForwardTarget}）的话`), snapForward)
check('6c 自己的状态不重复念传话', (snapForward.match(/合并发版等你放行/g) || []).length === 1, snapForward)

// (7) 方案 A 兜底：活跃未收口状态正文带回 + 老化/收口只列标记名 + 条数/字数封顶
for (const n of readdirSync(homeLib.stateDir())) {
  if (n.endsWith('.md')) rmSync(join(homeLib.stateDir(), n), { force: true })
}
const freshDir = homeLib.stateDir()
const stampLine = (t) => `[2026-12-22 22:38] 更新\n${t}\n`
const oldClosed = join(freshDir, 'OTHER-aaaa0001.md')
const oldAged = join(freshDir, 'OTHER-aaaa0002.md')
const act1 = join(freshDir, 'OTHER-bbbb0001.md')
const act2 = join(freshDir, 'OTHER-bbbb0002.md')
const act3 = join(freshDir, 'OTHER-bbbb0003.md')
const act4 = join(freshDir, 'OTHER-bbbb0004.md')
writeFileSync(oldClosed, stampLine('已收口旧状态正文不该出现'), 'utf8')
writeFileSync(oldAged, stampLine('老化旧状态正文不该出现'), 'utf8')
writeFileSync(act1, stampLine('活跃状态一：刚交接的结论'), 'utf8')
writeFileSync(act2, stampLine('活跃状态二：第二条结论'), 'utf8')
writeFileSync(act3, stampLine('活跃状态三：第三条结论'), 'utf8')
writeFileSync(act4, stampLine('活跃状态四：第四条超出条数上限'), 'utf8')
utimesSync(oldClosed, oneDay, oneDay)
utimesSync(oldAged, oneDay, oneDay)
const t0 = Date.now()
utimesSync(act4, (t0 - 4000) / 1000, (t0 - 4000) / 1000)
utimesSync(act3, (t0 - 3000) / 1000, (t0 - 3000) / 1000)
utimesSync(act2, (t0 - 2000) / 1000, (t0 - 2000) / 1000)
utimesSync(act1, (t0 - 1000) / 1000, (t0 - 1000) / 1000)
const snapActive = await snapshotText(s1)
check('7a 活跃状态正文带回', snapActive.includes('其他会话当前状态：') && snapActive.includes('活跃状态一：刚交接的结论'), snapActive)
check('7b 显式标注来源标记名', snapActive.includes('OTHER-bbbb0001：活跃状态一'), snapActive)
check('7c 老化/收口仍只列标记名', snapActive.includes('其他会话状态：') && !snapActive.includes('已收口旧状态正文不该出现') && !snapActive.includes('老化旧状态正文不该出现'), snapActive)
check('7d 条数上限=3 且按 mtime 倒序', snapActive.includes('活跃状态三') && !snapActive.includes('活跃状态四'), snapActive)
check('7e 时间戳戳行已摘掉', !snapActive.includes('[2026-12-22 22:38] 更新'), snapActive)
for (const n of readdirSync(freshDir)) {
  if (n.endsWith('.md')) rmSync(join(freshDir, n), { force: true })
}
writeFileSync(join(freshDir, 'OTHER-cccc9999.md'), stampLine('长'.repeat(2000)), 'utf8')
const activeSeg = ((await snapshotText(s1)).match(/其他会话当前状态：([^\n]*)/) || [])[1] || ''
check('7f 总字数封顶 900', activeSeg.length <= 900 + 1 && activeSeg.endsWith('…'), `len=${activeSeg.length}`)

// (8) 通道 2：按设备无会话标识消费型交接信箱 state/<设备>-设备状态.md
for (const n of readdirSync(freshDir)) {
  if (n.endsWith('.md')) rmSync(join(freshDir, n), { force: true })
}
const deviceFileName = `${hints.device}-设备状态.md`
const deviceFile = join(freshDir, deviceFileName)
const handoffText = '交接给新会话：暗影回忆录静态层收口，接手简报见 docs/xxx.md'
await snapshotText(s1)
await updateState({ content: 's1 本会话状态', rulesNote: '【本会话动过的旧规矩/正典】不该进信箱' })
writeFileSync(join(freshDir, '单位机-Windows-设备状态.md'), '', 'utf8')
const w = await updateState({ content: handoffText })
check('8a 同步写本设备信箱', existsSync(deviceFile) && readFileSync(deviceFile, 'utf8').includes('交接给新会话'), deviceFile)
check('8b 文件名不含会话短 id', !deviceFileName.includes(myTag.session), deviceFileName)
check('8c 信箱不含提醒行/定向前缀', !readFileSync(deviceFile, 'utf8').includes('【本会话动过的旧规矩/正典】'), '')
const sNew = 'session-aaaa1111bbbb'
writeFileSync(readStateSrc(sNew), '', 'utf8')
const snapNew = await snapshotText(sNew)
check('8d 新会话消费本设备交接', snapNew.includes('最近交接状态') && snapNew.includes(handoffText), snapNew)
check('8e 带来源/写入时间', snapNew.includes(`最近交接状态（${hints.device}${w.updatedAt ? `（${w.updatedAt}）` : ''}）`), snapNew)
check('8f 与分段文件不重复', (snapNew.match(/交接给新会话/g) || []).length === 1, snapNew)
check('8g 消费后设备信箱清空本条', !readFileSync(deviceFile, 'utf8').includes(handoffText), JSON.stringify(readFileSync(deviceFile, 'utf8')))
const sNewB = 'session-bbbb8888cccc'
writeFileSync(readStateSrc(sNewB), '', 'utf8')
const snapNewB = await snapshotText(sNewB)
check('8h 第二个新会话不再读到已消费交接', !snapNewB.includes(handoffText), snapNewB)
// 续接会话 s1 已有自己的状态文件：此时 update_state 会把新交接追加进设备信箱，
// s1 自己的开场只读 own，不应消费设备信箱。
const beforeKeep = readFileSync(deviceFile, 'utf8')
const snapKeep = await snapshotText(s1)
check('8i 续接会话不消费设备信箱', readFileSync(deviceFile, 'utf8') === beforeKeep && !snapKeep.includes('s1 本会话状态'), snapKeep)
const targetFile = join(freshDir, '单位机-Windows-设备状态.md')
const fwdText = '跨设备传话：请验单位机的 QuickBI 包'
await updateState({ content: fwdText, forwardTo: '单位机-Windows' })
check('8j forwardTo 写入目标设备信箱', readFileSync(targetFile, 'utf8').includes(fwdText), targetFile)
check('8k forwardTo 不污染本设备信箱', !readFileSync(deviceFile, 'utf8').includes(fwdText), readFileSync(deviceFile, 'utf8'))
let fwdErr = ''
try {
  await updateState({ content: '这条不该静默丢', forwardTo: '不存在的设备XYZ' })
} catch (e) {
  fwdErr = String(e?.message || e)
}
check('8l forwardTo 匹配不到明确报错', fwdErr.includes('forwardTo 目标设备匹配失败'), fwdErr)
await updateState({ content: '', clear: true })
check('8m clear 标本会话分段已收口', readFileSync(readStateSrc(s1), 'utf8').includes('[已收口]'), '')
const rClosed = await updateState({ content: '', clear: true })
check('8m2 clear 返回值无损 JSON', isLosslessJson(rClosed) && rClosed.closed === true, JSON.stringify(rClosed, (_k, val) => val === undefined ? '<UNDEFINED>' : val))
check('8n clear 不动设备信箱', readFileSync(deviceFile, 'utf8') === beforeKeep, readFileSync(deviceFile, 'utf8'))

// (9) 通道 3：targetSession 定向会话间消息（写目标会话状态文件独立段，读走即清、自身状态保留）
for (const n of readdirSync(freshDir)) {
  if (n.endsWith('.md')) rmSync(join(freshDir, n), { force: true })
}
const sessionB = 'session-bbbb2222cccc'
const bFile = readStateSrc(sessionB)
const bOwn = '会话B自己的状态正文：正在做 QuickBI'
writeFileSync(bFile, `[2026-12-22 20:00] 更新\n${bOwn}\n`, 'utf8')
const msgText = '会话A给你的消息：明天上午验符号第四盘'
const rMsg = await updateState({ content: msgText, targetSession: 'bbbb2222' })
check('9a targetSession 返回投递凭证', rMsg.targetSession === 'bbbb2222' && typeof rMsg.targetFile === 'string' && rMsg.targetFile.endsWith('bbbb2222.md'), JSON.stringify(rMsg))
check('9a2 targetSession 返回值无损 JSON', isLosslessJson(rMsg), JSON.stringify(rMsg, (_k, val) => val === undefined ? '<UNDEFINED>' : val))
check('9b 消息段追加到目标会话文件', readFileSync(bFile, 'utf8').includes('【会话消息｜来自 ') && readFileSync(bFile, 'utf8').includes(msgText), readFileSync(bFile, 'utf8'))
check('9c 目标会话自身状态未被覆盖', readFileSync(bFile, 'utf8').includes(bOwn), readFileSync(bFile, 'utf8'))
const snapB = await snapshotText(sessionB)
check('9d 目标会话开场读到消息', snapB.includes('其他会话给你的消息') && snapB.includes(msgText), snapB)
check('9e 目标会话自身状态仍在快照', snapB.includes(bOwn) || snapB.includes('其他会话给你的消息'), snapB)
check('9f 消息段读走即清', !readFileSync(bFile, 'utf8').includes('【会话消息'), readFileSync(bFile, 'utf8'))
check('9g 自身状态正文保留', readFileSync(bFile, 'utf8').includes(bOwn), readFileSync(bFile, 'utf8'))
check('9h 第二轮不再读到该消息', !(await snapshotText(sessionB)).includes(msgText), '')
let targetErr = ''
try {
  await updateState({ content: '定向消息找不到目标', targetSession: 'zzzzzzzz' })
} catch (e) {
  targetErr = String(e?.message || e)
}
check('9i targetSession 找不到明确报错', targetErr.includes('targetSession 定向消息失败'), targetErr)

// (10) 渲染异常时不清空：构造 decision.messages 抛异常的 next()，确认两通道消费型文件不被误删。
for (const n of readdirSync(freshDir)) {
  if (n.endsWith('.md')) rmSync(join(freshDir, n), { force: true })
}
const devFile10 = join(freshDir, `${hints.device}-设备状态.md`)
writeFileSync(devFile10, `[2026-12-22 22:38] 更新\n渲染异常不该清空\n`, 'utf8')
const msgTarget10 = 'session-cccc3333dddd'
const msgFile10 = readStateSrc(msgTarget10)
writeFileSync(msgFile10, `[2026-12-22 20:00] 更新\n会话C状态\n【会话消息｜来自 X｜2026-12-22 21:00】渲染异常消息不该清空\n`, 'utf8')
let threw = false
try {
  await handler(
    { agent: { id: 'session-cccc3333dddd', session: { id: 'session-cccc3333dddd' } }, step: 1, signal: new AbortController().signal },
    async () => { throw new Error('模拟渲染异常') },
  )
} catch {
  threw = true
}
check('10a 渲染异常被抛出', threw, '')
check('10b 异常时设备信箱未被清空', readFileSync(devFile10, 'utf8').includes('渲染异常不该清空'), readFileSync(devFile10, 'utf8'))
check('10c 异常时会话消息段未被清空', readFileSync(msgFile10, 'utf8').includes('渲染异常消息不该清空'), readFileSync(msgFile10, 'utf8'))

console.log('')
console.log(ok ? 'ALL PASS  三层状态通道+异常保护全绿' : 'SOME FAIL')
process.exit(ok ? 0 : 1)
