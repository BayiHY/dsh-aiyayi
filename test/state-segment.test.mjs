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
const readStateSrc = (sid) => homeLib.stateFileFor(sid, { deviceHint: '手机', envHint: '3090' })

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
const s1 = 'session-aaaa1111bbbb'
await snapshotText(s1)
let r = await updateState({ content: '聊到合并发版，今晚做完四条需求' })
check('1a 写到了分文件（非旧 state.md）', r.file.includes('state/') && !r.file.endsWith('state.md'), r.file)
check('1b 文件名带三段标记', r.file.includes('手机-3090-aaaa1111'), r.file)
check('1c 旧 state.md 未被新写', !existsSync(homeLib.legacyStateFile()), '')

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
const closed = join(dir, '手机-3090-dddd2222.md')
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
const aFile = join(homeLib.stateDir(), '家里-3092-bbbbbbbb.md')
writeFileSync(aFile, '[2026-12-19 00:00] 更新\n【给：手机-3090】合并发版等你放行，四档已完成\n', 'utf8')
const snapForward = await snapshotText(s1)
check('6a 对端给本机的传话被读到', snapForward.includes('合并发版等你放行'), snapForward)
check('6b 传话标注收件方', snapForward.includes('给你（手机-3090）的话'), snapForward)
check('6c 自己的状态不重复念传话', (snapForward.match(/合并发版等你放行/g) || []).length === 1, snapForward)

console.log('')
console.log(ok ? 'ALL PASS  状态分段读写+龄分档+迁移+跨设备传话全绿' : 'SOME FAIL')
process.exit(ok ? 0 : 1)
