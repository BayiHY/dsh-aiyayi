/**
 * 1.30.5 A1 单测：target 形态三分（new/new_once=global、session=mine/orphan）
 * + 读取失败显式分级告警（不再静默当没闹钟）。
 * 样本：结婚九周年提醒（真机实锤的 kind=new_once 挂预留会话形态）。
 */
import { mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'

const tmp = join(tmpdir(), 'aiyayi-alarm-a1-' + Date.now())
mkdirSync(tmp, { recursive: true })
const store = join(tmp, 'schedule.json')
const SESSION = 'session-aaaa1111'
const RESERVED = 'session-b208e01f-72ec-4115-b374-c4d2fe2ae9af'

// 九周年真实形态：kind=new_once，target.sessionId=预留会话（不是任何活跃会话）
writeFileSync(
  store,
  JSON.stringify({
    tables: {
      tasks: {
        anniversary: {
          record: {
            id: 'schedule-9890bc7a',
            kind: 'rrule',
            title: '结婚九周年提醒',
            prompt: '早上自然地跟他提一嘴这个日子',
            rrule: 'DTSTART;TZID=Asia/Shanghai:20270110T090000\nRRULE:FREQ=DAILY;COUNT=1',
            scheduledAt: '2027-01-10T01:00:00.000Z',
          },
          status: 'active',
          target: { kind: 'new_once', sessionId: RESERVED, create: { cwd: '/sdcard/1/dsh' } },
          involvedSessionIds: [RESERVED],
        },
        // kind=new（无 sessionId）：全局形态
        perDelivery: {
          record: { id: 'schedule-new01', kind: 'daily', title: '每次新开会话的日报', prompt: 'p', scheduledAt: '2026-12-11T01:00:00.000Z' },
          status: 'active',
          target: { kind: 'new', create: { cwd: '/sdcard/1/dsh' } },
        },
        // kind=session 目标=本会话：mine
        mine: {
          record: { id: 'schedule-mine1', kind: 'at', title: '我的会话闹钟', prompt: 'p', scheduledAt: '2026-12-11T02:00:00.000Z' },
          status: 'active',
          target: { kind: 'session', sessionId: SESSION },
        },
        // kind=session 目标=别会话：orphan（异常行报，名册不收）
        orphan: {
          record: { id: 'schedule-orp1', kind: 'at', title: '别人的闹钟', prompt: 'p', scheduledAt: '2026-12-11T03:00:00.000Z' },
          status: 'active',
          target: { kind: 'session', sessionId: 'session-zzzz' },
        },
      },
    },
  }),
  'utf8',
)

process.env.DSH_SCHEDULE_STORE = store
process.env.AIYAYI_HOME = tmp

const mod = await import(pathToFileURL(join(process.cwd(), 'lib/presence.js')))
const t = mod.__testing

let ok = true
const check = (label, cond, extra = '') => {
  console.log((cond ? 'PASS' : 'FAIL') + '  ' + label + (cond ? '' : '   ' + extra))
  if (!cond) ok = false
}

// 1. alarmTargetForm 三分
check('new_once → global', t.alarmTargetForm({ kind: 'new_once', sessionId: RESERVED }, SESSION) === 'global')
check('new → global', t.alarmTargetForm({ kind: 'new' }, SESSION) === 'global')
check('session=本会话 → mine', t.alarmTargetForm({ kind: 'session', sessionId: SESSION }, SESSION) === 'mine')
check('session=别会话 → orphan', t.alarmTargetForm({ kind: 'session', sessionId: 'session-zzzz' }, SESSION) === 'orphan')

// 2. readOwnAlarmsState 收 global + mine，不收 orphan
const { list, error } = t.readOwnAlarmsState(SESSION)
check('读取无异常', error === null, String(error))
const ids = list.map((a) => a.nativeId)
check('九周年（new_once）进名册', ids.includes('schedule-9890bc7a'), ids.join(','))
check('new 形态进名册', ids.includes('schedule-new01'), ids.join(','))
check('本会话 session 任务进名册', ids.includes('schedule-mine1'), ids.join(','))
check('orphan 不进名册', !ids.includes('schedule-orp1'), ids.join(','))

// 3. renderAlarms：九周年是未来件（2027），应出现"还挂着"正常行，不再误报孤儿
const NOW = Date.parse('2026-12-10T00:00:00.000Z')
const line = t.renderAlarms(SESSION, NOW)
check('renderAlarms 含九周年且非孤儿措辞', line.includes('结婚九周年提醒') && !line.includes('孤儿'), line)
check('renderAlarms 正常挂载措辞', line.includes('天后'), line)

// 4. 读取失败分级告警：store 指向坏 JSON → [闹钟·读取异常] 显式行。
// 注意 SCHEDULE_FILE 在 presence.js 模块加载时固化（既有闹钟测试同款约束），
// 所以换 store 必须起新进程（env 先设、再 import）。
const badStore = join(tmp, 'bad.json')
writeFileSync(badStore, '{ this is not json', 'utf8')
const { spawnSync } = await import('node:child_process')
const probe = spawnSync(
  process.execPath,
  [
    '--input-type=module',
    '-e',
    [
      `process.env.AIYAYI_ALARM_LEDGER=${JSON.stringify(join(tmp, 'alarms.json'))}`,
      `const mod = await import(${JSON.stringify(pathToFileURL(join(process.cwd(), 'lib/presence.js')))})`,
      `const t = mod.__testing`,
      `const broken = t.readNativeAlarms(${JSON.stringify(SESSION)})`,
      `const line = t.renderAlarms(${JSON.stringify(SESSION)}, ${NOW})`,
      `console.log(JSON.stringify({ hasError: broken.error !== null, empty: broken.list.length === 0, explicit: line.startsWith('[闹钟·读取异常]'), line: line.slice(0, 80) }))`,
    ].join('\n'),
  ],
  { env: { ...process.env, DSH_SCHEDULE_STORE: badStore, AIYAYI_HOME: tmp }, encoding: 'utf8' },
)
const probeOut = JSON.parse(probe.stdout.trim().split('\n').pop())
check('坏 JSON → error 非空且名册为空', probeOut.hasError && probeOut.empty, probe.stdout)
check('坏 JSON → [闹钟·读取异常] 显式注入', probeOut.explicit, probeOut.line)

// 5. 孤儿异常行仍然工作（session 形态目标≠本会话才报）
const anomaly = t.renderAlarmAnomalies(SESSION)
check('异常行报孤儿（只 session 形态）', anomaly.includes('别人的闹钟') && !anomaly.includes('九周年'), anomaly)

rmSync(tmp, { recursive: true, force: true })
console.log(ok ? 'A1 全部通过' : 'A1 有失败')
process.exit(ok ? 0 : 1)
