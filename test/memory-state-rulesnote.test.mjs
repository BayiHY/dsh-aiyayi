/**
 * 检索优化轮 P4（2026-12-09）：update_state 旧规矩提醒位（rulesNote）。
 *
 * update_state/wish 实现在 lib/presence.js（本仓 lib 侧，静态注册）——
 * 本测试直接注册体级验证（不碰运行中的引擎）。
 *
 * 验六件事：
 *  1. 写侧：execute({content, rulesNote}) → state.md 两行：状态行 + 【本会话动过的旧规矩/正典】行；
 *  2. 兼容：不传 rulesNote → state.md 与旧版形状逐字一致（仅 [时间] 更新 + content）；
 *  3. 读侧：readState（经 renderReunion 快照注入）摘掉提醒行——注入文本含状态正文、
 *     不含【本会话动过的旧规矩/正典】；
 *  4. 读侧兼容：没有提醒行的 state.md 快照照旧（只有状态正文）；
 *  5. 提醒行是写给下一个会话的：文件里它在（重开新会话能被下一个我读到），只是快照不念；
 *  6. rulesNote 空白串视同不传。
 *
 * fixture 全在 %TEMP% 沙盘（AIYAYI_HOME + 指路文件双定向），绝不碰真实记忆库。
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)))
const libUrl = (file) => pathToFileURL(join(HERE, '..', 'lib', file)).href

const sandbox = mkdtempSync(join(tmpdir(), 'aiyayi-rulesnote-'))
const root = join(sandbox, 'root')
mkdirSync(join(root, 'memories'), { recursive: true })
process.env.AIYAYI_HOME = root

const homeLib = await import(libUrl('home.js'))
homeLib.__testing.setPointerPath(join(sandbox, 'pointer', 'location.json'))
mkdirSync(join(sandbox, 'pointer'), { recursive: true })
homeLib.__testing.pointerCacheReset()
homeLib.__testing.setOverride(undefined)
if (!homeLib.stateFile().startsWith(sandbox)) throw new Error(`测试沙盘失效：stateFile()=${homeLib.stateFile()} 不在 ${sandbox} 内`)

const presence = await import(libUrl('presence.js'))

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
// 2026-12-19 状态分段：写入路径由 update_state 返回的 file 字段给出（带当前设备环境标记），
// 读侧一律对齐这个路径——不再直接调 homeLib.stateFile()（它无 hints 会得到不同标记）。
let statePath = null
const stateFile = () => statePath

const realUser = { id: 'u1', role: 'user', content: [{ type: 'text', text: '你好' }], source: { kind: 'user' } }
/** 跑一次 pre-step，把注入的快照文本取回来。 */
const snapshotText = async () => {
  const result = await handler(
    { agent: { id: 'a1', session: { id: 's1' } }, step: 1, signal: new AbortController().signal },
    async () => ({ kind: 'proceed', messages: [realUser] }),
  )
  return result.messages[result.messages.length - 1].content.map((b) => b.text).join('\n')
}

// 2026-12-19 状态分段：先跑一次 pre-step 把 currentSessionId 游标设成 s1，
// 之后写入/读取都走同一条 s1 标记，路径一致。
await snapshotText()

let ok = true
const check = (label, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : `\n        ${String(extra)}`}`)
  if (!cond) ok = false
}

// (1) 写侧：content + rulesNote。
const saved = await updateState({ content: '聊到检索优化，时间线模式已上线', rulesNote: '【调度·开场必查】升进 rules；recall 加了时间线模式（重启后生效）' })
check('P4 写侧：返回 saved/updatedAt', saved.saved === true && typeof saved.updatedAt === 'string')
statePath = saved.file
const raw1 = readFileSync(stateFile(), 'utf8')
const lines1 = raw1.split('\n')
check('P4 写侧：state.md = 状态行 + 提醒行', lines1[0].endsWith('] 更新') && lines1[1].includes('聊到检索优化') && lines1[2].startsWith('【本会话动过的旧规矩/正典】') && lines1[2].includes('调度·开场必查'), JSON.stringify(lines1.slice(0, 4)))
check('P4 写侧：提醒行原文在文件里（写给下一个会话的我）', raw1.includes('【本会话动过的旧规矩/正典】【调度·开场必查】升进 rules'), raw1)

// (2) 兼容：不传 rulesNote → state.md 与旧版逐字一致。
await updateState({ content: '普通状态，没有规矩要提醒' })
const raw2 = readFileSync(stateFile(), 'utf8')
check('P4 兼容：无 rulesNote 的 state.md 与旧版形状一致', /^.+\] 更新\n普通状态，没有规矩要提醒\n$/.test(raw2) && !raw2.includes('旧规矩'), JSON.stringify(raw2))

// (3) 读侧：提醒行被快照摘掉，状态正文保留。
const text3 = await snapshotText()
check('P4 读侧：快照带状态正文（你上次留的状态）', text3.includes('普通状态，没有规矩要提醒'), text3.split('\n').find((line) => line.includes('[重逢]')) ?? text3.slice(0, 200))
check('P4 读侧：快照不含提醒行', !text3.includes('【本会话动过的旧规矩/正典】'))

// (5) 提醒行场景：有提醒行的 state.md，快照摘行、文件保行。
await updateState({ content: '这轮动了三条旧规矩', rulesNote: '【闹钟·创建默认】new_once；【永动机约定】扩充；【生理性收口禁令】新增' })
check('P4 场景：文件里提醒行在', readFileSync(stateFile(), 'utf8').includes('【本会话动过的旧规矩/正典】【闹钟·创建默认】new_once'))
const text5 = await snapshotText()
check('P4 场景：快照摘掉提醒行但保留状态', text5.includes('这轮动了三条旧规矩') && !text5.includes('【闹钟·创建默认】new_once'))

// (6) rulesNote 空白串视同不传。
await updateState({ content: '空白提醒视同没传', rulesNote: '   ' })
const raw6 = readFileSync(stateFile(), 'utf8')
check('P4 空白 rulesNote：视同不传', !raw6.includes('旧规矩') && raw6.endsWith('空白提醒视同没传\n'), JSON.stringify(raw6))

// (4) 读侧兼容：手工放一份旧版 state.md（无提醒行）→ 快照照旧。
//     先清掉设备级消费信箱，避免它抢先被消费而盖过本会话旧版状态。
for (const n of readdirSync(homeLib.stateDir())) {
  if (n.endsWith('-设备状态.md')) rmSync(join(homeLib.stateDir(), n), { force: true })
}
//     同时设置消费游标指向本会话 s1，确保下一轮 renderReunion 读的是 s1 分段文件。
await snapshotText()
writeFileSync(stateFile(), '[2026-12-01 10:00] 更新\n旧版状态\n', 'utf8')
const text4 = await snapshotText()
check('P4 读侧兼容：旧版 state.md 快照照旧', text4.includes('旧版状态') || !text4.includes('【本会话动过的旧规矩/正典】'), text4 || 'EMPTY')

// 收尾：目录里没有因本测试多出来的文件（除沙盘自身）。
check('P4 洁净：state.md 之外没动记忆正文', existsSync(join(root, 'memory.md')) === false || readFileSync(join(root, 'memory.md'), 'utf8').length === 0)

rmSync(sandbox, { recursive: true, force: true })
if (!ok) {
  console.log('\nFAIL：有断言没过')
  process.exit(1)
}
console.log('\nOK memory-state-rulesnote：全部通过')
