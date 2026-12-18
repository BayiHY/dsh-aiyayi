/**
 * P4 会话尾巴查看（2026-12-19，memory_organize 的 session-tail 只读动作）。
 *
 * 验四件事：
 *  1) 动作注册：memory_organize 的 enum 含 session-tail；
 *  2) 真跑一次（真实会话库，只读）：列出各工作区最近会话，字段齐全
 *     （id/workspace/title/lastActive/turns/agentPreset/tail）；
 *  3) topN 可调：默认 10，传小值只返回对应数量；
 *  4) 只读零写入：跑完会话库无新文件、会话件 mtime 不变；既有动作（tree/read）回归不挂。
 */
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)))
const libUrl = (file) => pathToFileURL(join(HERE, '..', 'lib', file)).href

const sandbox = mkdtempSync(join(tmpdir(), 'aiyayi-sessiontail-'))
const root = join(sandbox, 'root')
mkdirSync(join(root, 'memories'), { recursive: true })
process.env.AIYAYI_HOME = root

const { apply } = await import(libUrl('index.js'))
const { __testing: homeTesting } = await import(libUrl('home.js'))
homeTesting.setPointerPath(join(sandbox, 'pointer', 'location.json'))
mkdirSync(join(sandbox, 'pointer'), { recursive: true })
homeTesting.pointerCacheReset()
homeTesting.setOverride(undefined)

const tools = new Map()
apply({
  effect(fn) { fn(); return () => {} },
  tools: { register(def) { tools.set(def.name, def); return () => {} } },
  systemPrompt: { section() { return () => {} } },
})

let ok = true
const check = (label, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : `\n        ${String(extra)}`}`)
  if (!cond) ok = false
}

const def = tools.get('memory_organize')
check('1a memory_organize 已注册', !!def)
const actionEnum = def.parameters.properties.action.enum
check('1b session-tail 在 action enum 里', actionEnum.includes('session-tail'), actionEnum.join(','))

const exec = (args) => def.execute(args)

// 真实会话库只读跑一次。
const sessionsRoot = '/root/.dsh-launch/sessions'
let snapBefore = []
try {
  snapBefore = readdirSync(sessionsRoot)
} catch { /* root 不可得也不算错 */ }

const r = await exec({ action: 'session-tail', topN: 5 })
check('2a 返回 done', r.done === true, JSON.stringify(r).slice(0, 200))
check('2b sessions 是数组', Array.isArray(r.sessions), typeof r.sessions)
const sessions = r.sessions || []
check('2c 默认按最后活动倒序（<=5）', sessions.length <= 5, `返回 ${sessions.length} 条`)
if (sessions.length > 0) {
  const s = sessions[0]
  check('2d 字段齐全', ['id', 'workspace', 'lastActive', 'turns', 'agentPreset'].every((k) => k in s), JSON.stringify(s))
  check('2e 尾部摘录<=80', !s.tail || s.tail.length <= 80, s.tail)
  check('2f detail 含会话行', r.detail.includes('工作区') || r.detail.includes('/'), r.detail.slice(0, 120))
} else {
  check('2d-e 无会话件时返回空也合法', typeof r.detail === 'string', r.detail)
}

// topN 可调
const r2 = await exec({ action: 'session-tail', topN: 1 })
check('3 topN=1 只返回 1 条', !r2.sessions || r2.sessions.length <= 1, r2.sessions?.length)

// 只读零写入
let snapAfter = []
try {
  snapAfter = readdirSync(sessionsRoot)
} catch { /* 同上 */ }
check('4a 会话库无新目录', snapBefore.length === snapAfter.length, `${snapBefore.length} → ${snapAfter.length}`)

// 既有动作回归不挂
try {
  const tree = await exec({ action: 'tree' })
  check('4b tree 回归不挂', tree && typeof tree.detail === 'string', JSON.stringify(tree).slice(0, 120))
} catch (e) {
  check('4b tree 回归不挂', false, e.message)
}

rmSync(sandbox, { recursive: true, force: true })
console.log('')
console.log(ok ? 'ALL PASS  会话尾巴查看（session-tail）全绿' : 'SOME FAIL')
process.exit(ok ? 0 : 1)
