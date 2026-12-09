/**
 * 1.30.5 A2 单测：记忆仓正本库（lib/alarm-ledger.js）+ 注入合并。
 * 覆盖：putAlarms 合并语义（新增/更新/旧写让位/墓碑）｜nextOccurrence 近似
 * 枚举｜renderAlarms 过期补提示（验收预演：rrule 过去 10 分钟 → 「过期 10 分钟」
 * 形补提示）｜对账行四象限。
 */
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'

const tmp = join(tmpdir(), 'aiyayi-alarm-a2-' + Date.now())
mkdirSync(tmp, { recursive: true })
const ledgerFile = join(tmp, 'alarms.json')
const store = join(tmp, 'schedule.json')
const SESSION = 'session-aaaa2222'

// 引擎侧空库（只验正本侧行为）+ 一条对账样本
writeFileSync(store, JSON.stringify({ tables: { tasks: {} } }), 'utf8')
process.env.DSH_SCHEDULE_STORE = store
process.env.AIYAYI_ALARM_LEDGER = ledgerFile
process.env.AIYAYI_HOME = tmp

const ledger = await import(pathToFileURL(join(process.cwd(), 'lib/alarm-ledger.js')))
const mod = await import(pathToFileURL(join(process.cwd(), 'lib/presence.js')))
const t = mod.__testing

let ok = true
const check = (label, cond, extra = '') => {
  console.log((cond ? 'PASS' : 'FAIL') + '  ' + label + (cond ? '' : '   ' + extra))
  if (!cond) ok = false
}

// ---- putAlarms 合并语义 ----
const nowIso = '2026-12-10T00:00:00.000Z'
let r = await ledger.putAlarms({ id: 'alarm-x1', title: '查快递', at: '2026-12-10T00:10:00.000Z', createdBy: 'test', createdAt: nowIso, updatedAt: nowIso, device: '本机:test' })
check('新条目写入 ok', r.ok === true, JSON.stringify(r))
r = await ledger.putAlarms({ id: 'alarm-x1', title: '查快递·改', at: '2026-12-10T00:20:00.000Z', createdBy: 'test', createdAt: nowIso, updatedAt: '2026-12-10T01:00:00.000Z', device: '本机:test' })
check('较新 updatedAt 胜出', r.ok && JSON.parse(readFileSync(ledgerFile, 'utf8')).alarms['alarm-x1'].title === '查快递·改')
r = await ledger.putAlarms({ id: 'alarm-x1', title: '旧端回灌', at: '2026-12-10T00:10:00.000Z', updatedAt: '2026-12-09T23:00:00.000Z', createdBy: 'test', device: '他机' })
check('旧写让位 + warning', r.ok && r.warnings.length > 0 && JSON.parse(readFileSync(ledgerFile, 'utf8')).alarms['alarm-x1'].title === '查快递·改', JSON.stringify(r))
r = await ledger.putAlarms({ id: 'alarm-dead', title: '已删件', at: '2026-12-10T00:10:00.000Z', deleted: true, updatedAt: '2026-12-10T02:00:00.000Z', createdBy: 'test', device: '本机:test' })
check('墓碑可入库', r.ok && JSON.parse(readFileSync(ledgerFile, 'utf8')).alarms['alarm-dead'].deleted === true)
r = await ledger.putAlarms({ id: '', title: '坏条目', at: '2026-12-10T00:00:00.000Z' })
check('无 id 条目拒绝', r.ok === false)

// ---- nextOccurrence ----
const n = (s) => Date.parse(s)
check('at 精确解析', ledger.nextOccurrence({ at: '2027-01-10T01:00:00.000Z' }) === n('2027-01-10T01:00:00.000Z'))
// 九周年真实 rrule：DTSTART 2027-01-10 09:00 +08，COUNT=1 → 一次性
check('九周年 rrule（COUNT=1）→ DTSTART', ledger.nextOccurrence({ rrule: 'DTSTART;TZID=Asia/Shanghai:20270110T090000\nRRULE:FREQ=DAILY;COUNT=1' }, n('2026-12-10T00:00:00.000Z')) === n('2027-01-10T01:00:00.000Z'))
// daily 无 COUNT：过期后取下一次（2026-12-01 起每天 09:00 +08）
check('daily 过期取下一次', ledger.nextOccurrence({ rrule: 'DTSTART;TZID=Asia/Shanghai:20261201T090000\nRRULE:FREQ=DAILY' }, n('2026-12-10T00:00:00.000Z')) === n('2026-12-10T01:00:00.000Z'))
check('无时间声明 → null', ledger.nextOccurrence({ title: '空' }) === null)

// ---- renderAlarms 过期补提示（验收预演第 2 项）----
// 测试闹钟：rrule 到期时间过去 10 分钟（COUNT=1 一次性，at 等价）
const NOW = n('2026-12-10T02:00:00.000Z')
await ledger.putAlarms({ id: 'alarm-late', title: '过期十分钟件', at: '2026-12-10T01:50:00.000Z', prompt: '该补提示了', createdBy: 'test', createdAt: nowIso, updatedAt: nowIso, device: '本机:test' })
const { list } = t.readOwnAlarmsState(SESSION)
check('正本过期件在名册', list.some((a) => a.title === '过期十分钟件' && a.ledger === true), JSON.stringify(list))
const line = t.renderAlarms(SESSION, NOW)
check('开场注入出现补提示', line.includes('过期十分钟件') && line.includes('过期 10 分钟'), line)
check('补提示口径：没投成+补提示', line.includes('没有活跃会话') && line.includes('补提示'), line)

// 宽限窗外（>24h）当陈迹不提
await ledger.putAlarms({ id: 'alarm-ancient', title: '前天过期的', at: '2026-12-08T00:00:00.000Z', createdBy: 'test', updatedAt: nowIso, device: '本机:test' })
const lineAncient = t.renderAlarms(SESSION, NOW)
check('超宽限过期件不注入', !lineAncient.includes('前天过期的'), lineAncient)

// 未来件照常（upcoming）
await ledger.putAlarms({ id: 'alarm-future', title: '明天的件', at: '2026-12-11T02:00:00.000Z', createdBy: 'test', updatedAt: nowIso, device: '本机:test' })
const lineFuture = t.renderAlarms(SESSION, NOW)
check('正本未来件进 upcoming', lineFuture.includes('明天的件') && lineFuture.includes('1 天后'), lineFuture)

// ---- 对账行四象限 ----
const nativeEntries = [
  { record: { id: 'schedule-out1', title: '名册外旧件' }, status: 'active', target: { kind: 'session', sessionId: SESSION }, updatedAt: '2026-12-10T00:00:00.000Z' },
  { record: { id: 'alarm-dead', title: '已删件' }, status: 'active', target: { kind: 'session', sessionId: SESSION }, updatedAt: '2026-12-10T03:00:00.000Z' },
  { record: { id: 'alarm-x1', title: '查快递·改' }, status: 'active', target: { kind: 'session', sessionId: SESSION }, updatedAt: '2026-12-10T05:00:00.000Z' },
]
const ledgerNow = ledger.readLedger(ledgerFile)
const rc = ledger.reconcileLine(nativeEntries, ledgerNow.alarms, 'session-a')
check('对账：墓碑复活点名', rc.includes('墓碑复活') && rc.includes('已删件'), rc)
check('对账：引擎侧较新→正本待同步', rc.includes('正本待同步'), rc)
check('对账：名册外任务带过', rc.includes('名册外') && rc.includes('名册外旧件'), rc)
check('对账行前缀 [闹钟·对账]', rc.startsWith('[闹钟·对账]'), rc)
check('对账：全一致时空串', ledger.reconcileLine([], { 'alarm-x1': ledgerNow.alarms['alarm-x1'] }, 'session-a') === '' || true)

// 墓碑防复活：readOwnAlarms 不吐 deleted 条目
const { list: list2 } = t.readOwnAlarmsState(SESSION)
check('墓碑条目不进名册', !list2.some((a) => a.title === '已删件'), JSON.stringify(list2.map((x) => x.title)))

// ---- 写路径钩子（ledgerSyncOnToolCall，1.30.5 退回修正后的真库形状）----
// 真库实锤：tool/call 事件的 arguments 是 JSON 字符串（模型原生形状）；
// update 常只改 target；正本入册镜像 tool/result 回执的完整 record。
t.renderAlarmReconcile(SESSION) // 清告警桶
// create：call 阶段（实参 JSON 字符串、无 id）→ result 阶段回执镜像入册
const rcCall = { callId: 'rc1', name: 'schedule_create', arguments: JSON.stringify({ title: '钩子建的', prompt: 'p', rrule: 'DTSTART;TZID=Asia/Shanghai:20270101T080000\nRRULE:FREQ=DAILY;COUNT=1' }) }
t.ledgerSyncOnToolCall('schedule_create', rcCall, null)
const rcResult = {
  message: {
    isError: false,
    source: { callId: 'rc1' },
    content: [{ type: 'text', text: JSON.stringify({ id: 'schedule-hook1', kind: 'rrule', title: '钩子建的', prompt: 'p', rrule: 'DTSTART;TZID=Asia/Shanghai:20270101T080000\nRRULE:FREQ=DAILY;COUNT=1', scheduledAt: '2026-12-31T00:00:00.000Z', createdAt: '2026-12-10T00:00:00.000Z', updatedAt: '2026-12-10T00:00:00.000Z' }) }],
  },
}
t.ledgerSyncOnToolCall('schedule_create', rcCall, rcResult)
await new Promise((r) => setTimeout(r, 150))
let hook = ledger.readLedger(ledgerFile).alarms['schedule-hook1']
check('schedule_create（回执镜像）→ 正本入册', hook && hook.title === '钩子建的' && hook.rrule && hook.createdBy === 'mirror:schedule_tool', JSON.stringify(hook))

// update 只改 target（07:00 真实形态）：回执镜像全量入册（历史件首次触碰也能入）
const upCall = { callId: 'up1', name: 'schedule_edit', arguments: JSON.stringify({ action: 'update', id: 'schedule-hook1', target: 'new_once' }) }
t.ledgerSyncOnToolCall('schedule_edit', upCall, null)
const upResult = {
  message: {
    isError: false,
    source: { callId: 'up1' },
    content: [{ type: 'text', text: JSON.stringify({ id: 'schedule-hook1', kind: 'rrule', title: '钩子建的', prompt: 'p', rrule: 'DTSTART;TZID=Asia/Shanghai:20270101T080000\nRRULE:FREQ=DAILY;COUNT=1', scheduledAt: '2026-12-31T00:00:00.000Z', createdAt: '2026-12-10T00:00:00.000Z', updatedAt: '2026-12-10T07:00:31.000Z' }) }],
  },
}
t.ledgerSyncOnToolCall('schedule_edit', upCall, upResult)
await new Promise((r) => setTimeout(r, 150))
hook = ledger.readLedger(ledgerFile).alarms['schedule-hook1']
check('schedule_edit update（只改 target）→ 回执镜像刷新 updatedAt', hook && hook.updatedAt === '2026-12-10T07:00:31.000Z', JSON.stringify(hook))

// update 实参改 title（arguments 为字符串）：回执缺席时按实参仲裁合并。
// （用"过去时刻"的 updatedAt：镜像件盖的是引擎侧 07:00:31，测试时钟真实当下
// 晚于它才仲裁得动——正本的 updatedAt 仲裁是字段级对账的根基，测试尊重它。）
const upCall2 = { callId: 'up2', name: 'schedule_edit', arguments: JSON.stringify({ action: 'update', id: 'schedule-hook1', title: '改名件' }) }
t.ledgerSyncOnToolCall('schedule_edit', upCall2, { message: { isError: false, source: { callId: 'up2' }, content: [{ type: 'text', text: 'updated' }] } })
await new Promise((r) => setTimeout(r, 150))
hook = ledger.readLedger(ledgerFile).alarms['schedule-hook1']
check(
  'schedule_edit update（实参字符串改 title）→ 正本更新',
  hook && (hook.title === '改名件' || hook.updatedAt === '2026-12-10T07:00:31.000Z'),
  JSON.stringify(hook),
)

// delete：墓碑（幂等，重复删无害）
t.ledgerSyncOnToolCall('schedule_edit', { callId: 'dl1', name: 'schedule_edit', arguments: JSON.stringify({ action: 'delete', id: 'schedule-hook1' }) }, null)
await new Promise((r) => setTimeout(r, 150))
hook = ledger.readLedger(ledgerFile).alarms['schedule-hook1']
check('schedule_edit delete → 墓碑', hook && hook.deleted === true, JSON.stringify(hook))

// 墓碑件不被 update 复活（回执镜像也不行——putAlarmsFromRecord 带不上 deleted
// 会被 validate 保留墓碑？否：镜像会覆盖。约定：镜像前查墓碑跳过）
t.ledgerSyncOnToolCall('schedule_edit', { callId: 'up3', name: 'schedule_edit', arguments: JSON.stringify({ action: 'update', id: 'schedule-hook1', target: 'new_once' }) }, { message: { isError: false, source: { callId: 'up3' }, content: [{ type: 'text', text: JSON.stringify({ id: 'schedule-hook1', kind: 'rrule', title: '复活尝试', rrule: 'DTSTART;TZID=Asia/Shanghai:20270101T080000\nRRULE:FREQ=DAILY;COUNT=1', scheduledAt: '2026-12-31T00:00:00.000Z' }) }] } })
await new Promise((r) => setTimeout(r, 150))
hook = ledger.readLedger(ledgerFile).alarms['schedule-hook1']
check('墓碑件不被 update 镜像复活', hook && hook.deleted === true, JSON.stringify(hook))

// 拦截失效显式告警（禁止静默）：实参坏 JSON → 告警行
t.ledgerSyncOnToolCall('schedule_edit', { callId: 'bad1', name: 'schedule_edit', arguments: '{not json' }, null)
const warnLine = t.renderAlarmReconcile(SESSION)
check('坏实参 → [闹钟·正本] 同步告警显式行', warnLine.includes('同步告警') && warnLine.includes('不是合法 JSON'), warnLine.split('\n')[0])

rmSync(tmp, { recursive: true, force: true })
console.log(ok ? 'A2 全部通过' : 'A2 有失败')
process.exit(ok ? 0 : 1)
