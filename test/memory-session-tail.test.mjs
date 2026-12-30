/**
 * session-tail（2026-12-30 提速版）：默认 5 条、只查主会话、提速后排序与 query 正确性、只读零写入。
 * 全程 %TEMP% 沙盘双定向（AIYAYI_HOME + homeTesting.setPointerPath），不碰真实记忆库/会话库。
 */
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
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
mkdirSync(join(sandbox, 'pointer'), { recursive: true })
homeTesting.setPointerPath(join(sandbox, 'pointer', 'location.json'))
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
check('1b session-tail 在 action enum 里', def.parameters.properties.action.enum.includes('session-tail'))
check('1c topN 描述写明默认 5', def.parameters.properties.topN.description.includes('默认 5'), def.parameters.properties.topN.description)
check('1d limit 描述写明默认 5', def.parameters.properties.limit.description.includes('默认 5'), def.parameters.properties.limit.description)
check('1e sessions 描述写明只查主会话', def.output.schema.properties.sessions.description.includes('只查主会话'), def.output.schema.properties.sessions.description)

// 建 %TEMP% 沙盘会话库：2 个工作区，米主会话 + 米子代理会话
const sessionsRoot = join(sandbox, 'sessions')
const pcDir = join(sandbox, 'projcache')
mkdirSync(pcDir, { recursive: true })
const BASE = 1798580000000
const mk = (ws, id, { title, lpa, pcMtime, dirMtime, children = [], isSubagent = false }) => {
  const dir = join(sessionsRoot, ws, id)
  mkdirSync(dir, { recursive: true })
  const f = join(pcDir, id.replace(/^session-/, '') + '.json')
  const rows = {}
  if (title) rows.title = { ver: 1, seq: 1, val: title }
  rows.sessionListMetadata = { ver: 1, seq: 1, val: { blank: false, lastPromptAt: lpa } }
  rows.subagent = { ver: 2, seq: 1, val: isSubagent ? { identity: { mode: 'continuable', label: '子代理', seq: 1 } } : {} }
  if (children.length) rows.subagentCatalog = { ver: 6, seq: 2, val: { inheritedEventCount: 0, head: { values: children.map((childId, i) => ({ version: 3, childId, childCreatedAt: BASE + i, mode: 'continuable', label: 'c' + i, name: 'agent-' + i })) } } }
  writeFileSync(f, JSON.stringify({ version: 7, record: { identity: { formatVersion: 4, createdAt: BASE, cwd: 'X:\\test', isSeeded: false, inheritedEventCount: 0 }, rows } }), 'utf8')
  const ts = new Date(pcMtime)
  utimesSync(f, ts, ts)
  const dts = new Date(dirMtime)
  utimesSync(dir, dts, dts)
}
const M = (n) => BASE + n * 1000
// 主会话 session-1..10（时间错开：lpa 与 mtime 交替，验证精确排序不是单纯 mtime）
for (let i = 1; i <= 10; i++) {
  const sub = i === 1 ? '33333333-3333-4333-8333-333333333333' : i === 2 ? '44444444-4444-4444-8444-444444444444' : undefined
  mk('wsA', `session-${String(i).padStart(8, '0')}-0000-4000-8000-${String(i).padStart(12, '0')}`, {
    title: `主会话 ${i}${i === 7 ? ' 特殊关键词Alpha' : ''}`,
    lpa: M(i * 10),
    pcMtime: M(1000 - i * 3),
    dirMtime: M(500 - i),
    children: sub ? [sub] : [],
  })
}
// 两个已知子代理（裸 UUID，被主会话 1/2 的 subagentCatalog 点名，且时间比所有主会话新）
mk('wsA', '33333333-3333-4333-8333-333333333333', { title: '子代理任务一', lpa: M(900), pcMtime: M(900), dirMtime: M(900), isSubagent: true })
mk('wsB', '44444444-4444-4444-8444-444444444444', { title: '子代理任务二', lpa: M(890), pcMtime: M(890), dirMtime: M(890), isSubagent: true })
// 仅靠 subagent.identity 识别、未被父会话 childId 收录的新近子代理（本轮三种判据里最关键的一条）
mk('wsB', '66666666-6666-4666-8666-666666666666', { title: '新派子代理', lpa: M(950), pcMtime: M(950), dirMtime: M(950), isSubagent: true })
// 一个判别不定的裸 UUID 历史主会话（保守保留），时间很旧
mk('wsB', '55555555-5555-4555-8555-555555555555', { title: '裸UUID历史主会话', lpa: M(1), pcMtime: M(1), dirMtime: M(1) })

const exec = (args) => def.execute(args)
const snapTree = (p) => {
  const out = []
  const walk = (d, rel = '') => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const full = join(d, e.name)
      const st = statSync(full)
      out.push(`${rel}/${e.name}|${st.size}|${st.mtimeMs}`)
      if (e.isDirectory()) walk(full, rel + '/' + e.name)
    }
  }
  walk(p)
  return out.join('\n')
}
const beforeState = snapTree(sessionsRoot) + '||' + snapTree(pcDir) + '||' + snapTree(root)

// 默认 5 条 + 主会话过滤 + 精确排序
const r = await exec({ action: 'session-tail', root: sessionsRoot, projcache: pcDir })
check('2a 默认返回 5 条', r.sessions.length === 5, JSON.stringify(r.sessions))
check('2b 按 lastPromptAt 精确降序（非单纯 mtime）', r.sessions.map((s) => s.title.split(' ')[1]).join('') === '109876', JSON.stringify(r.sessions.map((s) => s.title)))
check('2c 全为主会话 session- 前缀', r.sessions.every((s) => s.id.startsWith('session-')), JSON.stringify(r.sessions.map((s) => s.id)))
check('2d 字段齐全', r.sessions.every((s) => ['id', 'workspace', 'title', 'lastActive'].every((k) => k in s)), JSON.stringify(r.sessions[0]))
check('2e note 说明粗筛/解析量', typeof r.note === 'string' && r.note.includes('只查主会话'), r.note)
check('2f detail 含最近 5 个主会话', r.detail.includes('最近 5 个主会话'), r.detail.slice(0, 120))

// topN 上限与别名
const rLimit = await exec({ action: 'session-tail', root: sessionsRoot, projcache: pcDir, limit: 3 })
check('3a limit 别名生效', rLimit.sessions.length === 3, rLimit.sessions.length)
const rBig = await exec({ action: 'session-tail', root: sessionsRoot, projcache: pcDir, topN: 999 })
check('3b topN 上限 200（10 主会话 + 1 判别不定的裸 UUID 保守保留）', rBig.sessions.length === 11, rBig.sessions.length)
check('3c 仅保留判别不定的裸 UUID 主会话，三类子代理均被排除', rBig.sessions.some((s) => s.id === '55555555-5555-4555-8555-555555555555') && !rBig.sessions.some((s) => /^(33333333|44444444|66666666)/.test(s.id)), JSON.stringify(rBig.sessions.map((s) => s.id)))

// query 按标题与 id
const qTitle = await exec({ action: 'session-tail', root: sessionsRoot, projcache: pcDir, query: '特殊关键词alpha' })
check('4a query 标题大小写不敏感命中', qTitle.sessions.length === 1 && qTitle.sessions[0].id === 'session-00000007-0000-4000-8000-000000000007', JSON.stringify(qTitle.sessions))
const qId = await exec({ action: 'session-tail', root: sessionsRoot, projcache: pcDir, query: '00000002-0000-4000-8000' })
check('4b query 按 id 命中主会话', qId.sessions.length === 1 && qId.sessions[0].id === 'session-00000002-0000-4000-8000-000000000002', JSON.stringify(qId.sessions))

// 零写入
const afterState = snapTree(sessionsRoot) + '||' + snapTree(pcDir) + '||' + snapTree(root)
check('5a 会话库/缓存/记忆根零写入', beforeState === afterState)

// 既有动作回归
try {
  const tree = await exec({ action: 'tree' })
  check('5b tree 回归不挂', tree && typeof tree.detail === 'string', JSON.stringify(tree).slice(0, 120))
} catch (e) {
  check('5b tree 回归不挂', false, e.message)
}
rmSync(sandbox, { recursive: true, force: true })
console.log('')
console.log(ok ? 'ALL PASS  session-tail 12-30 全绿' : 'SOME FAIL')
process.exit(ok ? 0 : 1)
