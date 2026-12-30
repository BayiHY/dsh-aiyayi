/**
 * P0+P1 回归：alarms.json「设备区分 + 执行位置定义」。
 *
 * 全测试在 %TEMP% 沙盘运行，AIYAYI_ALARM_LEDGER / DSH_SCHEDULE_STORE /
 * AIYAYI_HOME 全部指向临时目录，绝不碰真实记忆库 alarms.json。
 *
 * 覆盖：
 *  ① selfDeviceTag 不再返回"本机"，且与状态管理设备标签同源一致；
 *  ② validateEntry 保留 scope/originDevice/executionDevice/executionTarget/deletedScope/legacyDevice；
 *  ③ delete 无 prev 不造「未命名闹钟」墓碑，有 prev 从 prev 取 title 并继承执行位置；
 *  ④ device scope 墓碑不盖他设备条目、global 墓碑全设备生效；
 *  ⑤ reconcileLine 按执行位置过滤：他设备 device 条目不进 missing，global 仍全设备可见；
 *  ⑥ 孤儿判据区分他设备任务与真孤儿，renderAlarmAnomalies 分类正确；
 *  ⑦ 旧条目（只有 device='本机:3092' 等）兼容不影响既有行为；
 *  ⑧ 写隔离：首次建单写执行位置，update 尊重 prev 声明不覆写。
 */
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'

const tmp = join(tmpdir(), `aiyayi-alarm-execloc-${process.pid}-${Date.now()}`)
mkdirSync(tmp, { recursive: true })
const ledgerFile = join(tmp, 'alarms.json')
const store = join(tmp, 'schedule.json')
const SESSION = 'session-execloc0001'
const OTHER_SESSION = 'session-other00002'
const SELF = 'DESKTOP-B2NEHVD'
const OTHER = 'PC00010172'

process.env.AIYAYI_ALARM_LEDGER = ledgerFile
process.env.DSH_SCHEDULE_STORE = store
process.env.AIYAYI_HOME = tmp
process.env.AIYAYI_DEVICE_ID = SELF
// 隔离 whoami 的别名档案读取，免得测试受真机记忆库档案影响
process.env.AIYAYI_ARCHIVE_PATH = join(tmp, 'no-device-archive.md')

writeFileSync(store, JSON.stringify({ tables: { tasks: {} } }), 'utf8')
writeFileSync(ledgerFile, JSON.stringify({ version: 1, updatedAt: null, alarms: {} }), 'utf8')

const lib = (name) => import(pathToFileURL(join(process.cwd(), 'lib', name)).href)
const ledger = await lib('alarm-ledger.js')
const home = await lib('home.js')
const whoami = await lib('whoami.js')
const presence = await lib('presence.js')
const t = presence.__testing

const ISO = '2026-12-24T00:00:00.000Z'
const LATER = '2026-12-24T01:00:00.000Z'
const EARLIER = '2026-12-23T23:00:00.000Z'
const FUTURE_AT = '2027-01-10T01:00:00.000Z'

const put = (entry, selfDevice = SELF) =>
  ledger.putAlarms(entry, ledgerFile, { selfDevice })
const read = () => JSON.parse(readFileSync(ledgerFile, 'utf8')).alarms

/** 每个用例前重置沙盘两本账（测试间不串味）。 */
function reset() {
  writeFileSync(ledgerFile, JSON.stringify({ version: 1, updatedAt: null, alarms: {} }), 'utf8')
  writeFileSync(store, JSON.stringify({ tables: { tasks: {} } }), 'utf8')
  t.renderAlarmReconcile(SESSION) // 清空告警桶
}

test('① selfDeviceTag 真实设备标识，且与状态管理设备标签同源一致', () => {
  const tag = t.selfDeviceTag()
  assert.ok(typeof tag === 'string' && tag.length > 0)
  assert.ok(!tag.includes('本机'), `不得含"本机"：${tag}`)
  assert.ok(!/^\d+$/.test(tag), `不得是裸引擎端口：${tag}`)
  assert.ok(tag === SELF || tag === home.deviceIdentity() || tag === 'unknown-device')
  // 统一口径（1.38.2 ID 化）：无 hints 路径 deviceIdentity=稳定短 ID，与闹钟
  // executionDevice（selfDeviceTag 写入）严格同源。
  const stateDevice = home.stateTag(SESSION, { deviceHint: home.deviceIdentity(), envHint: '', dshVersion: '' }).device
  assert.equal(tag, stateDevice, `闹钟设备标签 ${tag} 应等于状态管理设备标签 ${stateDevice}`)
  assert.equal(home.deviceIdentity(), stateDevice)
  assert.ok(!stateDevice.includes('本机') && !/^\d+$/.test(stateDevice))
  // 显式 whoami 注入（沙盘逃生口）仍走旧口径：alias 优先于 hostname。
  assert.equal(home.deviceIdentity({ whoami: { alias: '家里', device: 'DESKTOP-OTHER（Windows_NT 10.0）' } }), '家里')
  assert.equal(home.deviceIdentity({ whoami: { alias: '', device: 'DESKTOP-OTHER（Windows_NT 10.0）' } }), 'DESKTOP-OTHER')
  // AIYAYI_DEVICE_ID 显式覆盖优先于 ID。
  const saved = process.env.AIYAYI_DEVICE_ID
  process.env.AIYAYI_DEVICE_ID = '测试机'
  assert.equal(home.deviceIdentity(), '测试机')
  if (saved === undefined) delete process.env.AIYAYI_DEVICE_ID
  else process.env.AIYAYI_DEVICE_ID = saved
})

test('② validateEntry 保留全部执行位置扩展字段', async () => {
  reset()
  const entry = {
    id: 'alarm-ext',
    title: '扩展字段件',
    at: FUTURE_AT,
    createdBy: 'test',
    createdAt: ISO,
    updatedAt: ISO,
    device: SELF,
    scope: 'device',
    originDevice: OTHER,
    executionDevice: OTHER,
    executionTarget: { kind: 'session', sessionId: OTHER_SESSION },
    deletedScope: 'device',
    legacyDevice: '本机:3092',
  }
  const r = await put(entry)
  assert.equal(r.ok, true, JSON.stringify(r))
  const saved = read()['alarm-ext']
  for (const key of ['scope', 'originDevice', 'executionDevice', 'executionTarget', 'deletedScope', 'legacyDevice']) {
    assert.deepEqual(saved[key], entry[key], `字段 ${key} 被剥或改写`)
  }
  // 通过 readLedger 派生视图读回同样保留
  const view = ledger.readLedger(ledgerFile).alarms['alarm-ext']
  assert.equal(view.scope, 'device')
  assert.deepEqual(view.executionTarget, entry.executionTarget)
})

test('③ delete 无 prev 不造墓碑、有 prev 从 prev 取 title 并继承执行位置', async () => {
  reset()
  // 无 prev：绝不凭空造「未命名闹钟」墓碑
  t.ledgerSyncOnToolCall('schedule_edit', {
    callId: 'd1', name: 'schedule_edit',
    arguments: JSON.stringify({ action: 'delete', id: 'schedule-never-existed' }),
  }, null)
  await new Promise((r) => setTimeout(r, 80))
  assert.equal(read()['schedule-never-existed'], undefined, '无 prev 不应入册')
  const warn = t.renderAlarmReconcile(SESSION)
  assert.ok(warn.includes('拒绝凭空造墓碑'), warn)

  // 有 prev：从 prev 取 title（实参故意不带 title），继承 scope/executionDevice/executionTarget/originDevice
  const prev = {
    id: 'schedule-real', title: '真实标题·别设备任务', prompt: 'p', at: FUTURE_AT,
    createdBy: 'test', createdAt: ISO, updatedAt: ISO, device: OTHER,
    scope: 'device', originDevice: OTHER, executionDevice: OTHER,
    executionTarget: { kind: 'session', sessionId: OTHER_SESSION }, deletedScope: 'device',
  }
  await put(prev, OTHER)
  t.ledgerSyncOnToolCall('schedule_edit', {
    callId: 'd2', name: 'schedule_edit',
    arguments: JSON.stringify({ action: 'delete', id: 'schedule-real' }),
  }, null)
  await new Promise((r) => setTimeout(r, 80))
  const tomb = read()['schedule-real']
  assert.equal(tomb.deleted, true)
  assert.equal(tomb.title, '真实标题·别设备任务', '必须从 prev 取 title')
  assert.equal(tomb.scope, 'device')
  assert.equal(tomb.executionDevice, OTHER)
  assert.equal(tomb.originDevice, OTHER)
  assert.deepEqual(tomb.executionTarget, prev.executionTarget)
  assert.equal(tomb.deletedScope, 'device')
  assert.notEqual(tomb.title, '未命名闹钟')
  assert.equal(tomb.device, t.selfDeviceTag(), 'device 用真实写入者标签')

  // 跨设备 delete 墓碑越权 updatedAt：SELF 删除 OTHER 设备的 device 条目，
  // 即使墓碑 updatedAt 更早，也必须按 OTHER 作用域越过 updatedAt 生效。
  await put({
    id: 'schedule-cross-del', title: '跨设备被删件', at: FUTURE_AT,
    createdBy: 'test', createdAt: ISO, updatedAt: LATER, device: OTHER,
    scope: 'device', originDevice: OTHER, executionDevice: OTHER, deletedScope: 'device',
  }, OTHER)
  await put({
    id: 'schedule-cross-del', title: '跨设备被删件', deleted: true,
    createdBy: 'test', createdAt: ISO, updatedAt: EARLIER, device: SELF,
    scope: 'device', originDevice: OTHER, executionDevice: OTHER, deletedScope: 'device',
  }, SELF)
  assert.equal(read()['schedule-cross-del'].deleted, true, '跨设备 delete 墓碑应按目标作用域越过 updatedAt')
})

test('④ device scope 墓碑不盖他设备条目，global 墓碑全设备生效', async () => {
  reset()
  await put({
    id: 'schedule-dev', title: '设备绑定件', at: FUTURE_AT,
    createdBy: 'test', createdAt: ISO, updatedAt: ISO, device: OTHER,
    scope: 'device', originDevice: OTHER, executionDevice: OTHER,
  }, OTHER)
  // 他设备作用域墓碑（updatedAt 更晚）不得覆盖 OTHER 的条目
  const rForeign = await put({
    id: 'schedule-dev', title: '设备绑定件', deleted: true,
    createdBy: 'test', createdAt: ISO, updatedAt: LATER, device: SELF,
    scope: 'device', originDevice: SELF, executionDevice: SELF, deletedScope: 'device',
  }, SELF)
  assert.equal(rForeign.ok, true)
  assert.equal(read()['schedule-dev'].deleted, undefined, '他设备作用域墓碑不得覆盖他设备条目')
  // 本设备（SELF）条目上，OTHER 作用域墓碑不生效、SELF 作用域墓碑生效
  await put({
    id: 'schedule-self-dev', title: '本机设备件', at: FUTURE_AT,
    createdBy: 'test', createdAt: ISO, updatedAt: ISO, device: SELF,
    scope: 'device', originDevice: SELF, executionDevice: SELF,
  }, SELF)
  await put({
    id: 'schedule-self-dev', title: '本机设备件', deleted: true,
    createdBy: 'test', createdAt: ISO, updatedAt: LATER, device: OTHER,
    scope: 'device', originDevice: OTHER, executionDevice: OTHER, deletedScope: 'device',
  }, OTHER)
  assert.equal(read()['schedule-self-dev'].deleted, undefined, '他设备墓碑不得覆盖本机条目')
  const rOwn = await put({
    id: 'schedule-self-dev', title: '本机设备件', deleted: true,
    createdBy: 'test', createdAt: ISO, updatedAt: LATER, device: SELF,
    scope: 'device', originDevice: SELF, executionDevice: SELF, deletedScope: 'device',
  }, SELF)
  assert.equal(rOwn.ok, true)
  assert.equal(read()['schedule-self-dev'].deleted, true, '本设备墓碑应对本设备生效')

  // global 墓碑全设备生效（即使写入设备不同、updatedAt 更早也越过仲裁）
  await put({
    id: 'schedule-global', title: '全局提醒', at: FUTURE_AT,
    createdBy: 'test', createdAt: ISO, updatedAt: LATER, device: OTHER,
    scope: 'global', originDevice: OTHER, executionDevice: null,
  }, OTHER)
  const rGlobal = await put({
    id: 'schedule-global', title: '全局提醒', deleted: true,
    createdBy: 'test', createdAt: ISO, updatedAt: EARLIER, device: SELF,
    scope: 'global', originDevice: SELF, executionDevice: null, deletedScope: 'global',
  }, SELF)
  assert.equal(rGlobal.ok, true)
  assert.equal(read()['schedule-global'].deleted, true, 'global 墓碑应全设备生效')
})

test('⑤ reconcileLine 按执行位置过滤：他设备 device 条目不进 missing，global 全设备可见', () => {
  reset()
  const alarms = {
    'g-visible': { id: 'g-visible', title: '全局纪念日', scope: 'global', executionDevice: null, updatedAt: ISO },
    'd-other': { id: 'd-other', title: '他设备本机路径任务', scope: 'device', originDevice: OTHER, executionDevice: OTHER, updatedAt: ISO },
    'd-mine': { id: 'd-mine', title: '本设备任务', scope: 'device', originDevice: SELF, executionDevice: SELF, updatedAt: ISO },
    's-other': { id: 's-other', title: '别会话任务', scope: 'session', executionDevice: OTHER, executionTarget: { kind: 'session', sessionId: OTHER_SESSION }, updatedAt: ISO },
  }
  const line = ledger.reconcileLine([], alarms, 'session-a', { selfDevice: SELF, sessionId: SESSION })
  assert.ok(line.includes('全局纪念日'), `global 条目必须全设备可见：${line}`)
  assert.ok(line.includes('本设备任务'), `本设备 device 条目应进 missing：${line}`)
  assert.ok(!line.includes('他设备本机路径任务'), `他设备 device 条目不得进 missing：${line}`)
  assert.ok(!line.includes('别会话任务'), `别会话 session 条目不得进 missing：${line}`)
  assert.ok(line.includes('另有 2 条其他设备的设备绑定任务'), `末尾应附其他设备计数：${line}`)
})

test('⑥ 孤儿判据区分他设备任务与真孤儿', () => {
  reset()
  const foreignLedger = { scope: 'device', executionDevice: OTHER }
  const sessionLedger = { scope: 'session', executionDevice: SELF, executionTarget: { kind: 'session', sessionId: OTHER_SESSION } }
  assert.equal(t.alarmTargetForm({ kind: 'session', sessionId: OTHER_SESSION }, SESSION, foreignLedger, SELF), 'foreign-device')
  assert.equal(t.alarmTargetForm({ kind: 'session', sessionId: OTHER_SESSION }, SESSION, sessionLedger, SELF), 'orphan')
  assert.equal(t.alarmTargetForm({ kind: 'session', sessionId: SESSION }, SESSION, {}, SELF), 'mine')
  assert.equal(t.alarmTargetForm({ kind: 'new_once', sessionId: OTHER_SESSION }, SESSION, null, SELF), 'global')

  // renderAlarmAnomalies 分类措辞
  writeFileSync(store, JSON.stringify({ tables: { tasks: {
    foreign: { record: { id: 'other-dev', title: '他设备误投件' }, status: 'active', target: { kind: 'session', sessionId: OTHER_SESSION }, scheduledAt: FUTURE_AT },
    orphan: { record: { id: 'true-orphan', title: '真孤儿件' }, status: 'active', target: { kind: 'session', sessionId: OTHER_SESSION }, scheduledAt: FUTURE_AT },
  } } }), 'utf8')
  writeFileSync(ledgerFile, JSON.stringify({ version: 1, updatedAt: ISO, alarms: {
    'other-dev': { id: 'other-dev', title: '他设备误投件', at: FUTURE_AT, updatedAt: ISO, scope: 'device', originDevice: OTHER, executionDevice: OTHER, deletedScope: 'device' },
  } }), 'utf8')
  const line = t.renderAlarmAnomalies(SESSION)
  assert.ok(line.includes('他设备任务落本机引擎（误投/需核对）') && line.includes('他设备误投件'), line)
  assert.ok(!line.includes('孤儿目标 2') && line.includes('真孤儿件'), line)
})

test('⑦ 旧条目（只有 device=本机:3092 等）兼容不影响既有行为', async () => {
  reset()
  writeFileSync(ledgerFile, JSON.stringify({ version: 1, updatedAt: ISO, alarms: {
    'legacy-active': {
      id: 'legacy-active', title: '旧账全局提醒', prompt: 'p', at: FUTURE_AT,
      createdBy: 'mirror:schedule_tool', createdAt: ISO, updatedAt: ISO, device: '本机:3092',
    },
    'legacy-dead': {
      id: 'legacy-dead', title: '旧账墓碑', deleted: true, createdAt: ISO, updatedAt: ISO, device: '本机',
    },
  } }), 'utf8')
  const view = ledger.readLedger(ledgerFile)
  assert.equal(view.alarms['legacy-active'].scope, 'global')
  assert.equal(view.alarms['legacy-active'].executionDevice, null)
  assert.equal(view.alarms['legacy-active'].deletedScope, 'global')
  assert.equal(view.alarms['legacy-active'].legacyDevice, '本机:3092')
  // 盘上旧文件未被擅自改写
  assert.equal(JSON.parse(readFileSync(ledgerFile, 'utf8')).alarms['legacy-active'].scope, undefined)
  // 旧条目仍进名册、仍能展示
  const { list } = t.readOwnAlarmsState(SESSION)
  assert.ok(list.some((a) => a.title === '旧账全局提醒' && a.ledger === true), JSON.stringify(list))
  assert.ok(!list.some((a) => a.title === '旧账墓碑'))
  const rc = ledger.reconcileLine([], view.alarms, 'session-a', { selfDevice: OTHER, sessionId: SESSION })
  assert.ok(rc.includes('旧账全局提醒') && !rc.includes('其他设备的设备绑定任务'), rc)
})

test('⑧ 写隔离：首次建单写执行位置，update 尊重 prev 声明不覆写', async () => {
  reset()
  // 首次建单（schedule_create 回执镜像）
  const call = { callId: 'c1', name: 'schedule_create', arguments: JSON.stringify({ title: '新建件', at: FUTURE_AT }) }
  const receipt = { message: { isError: false, content: [{ type: 'text', text: JSON.stringify({
    id: 'schedule-new', title: '新建件', scheduledAt: FUTURE_AT, createdAt: ISO, updatedAt: ISO,
  }) }] } }
  t.ledgerSyncOnToolCall('schedule_create', call, receipt)
  await new Promise((r) => setTimeout(r, 80))
  const created = read()['schedule-new']
  assert.equal(created.scope, 'global')
  assert.equal(created.originDevice, t.selfDeviceTag())
  assert.equal(created.executionDevice, null)

  // 已有 prev 声明设备执行位置后，update 镜像不得覆写
  const planted = await put({
    ...created,
    scope: 'device', originDevice: OTHER, executionDevice: OTHER,
    executionTarget: { kind: 'session', sessionId: OTHER_SESSION },
    updatedAt: LATER,
  }, OTHER)
  assert.equal(planted.changed, true, 'device 字段更新应写入正本')
  const updReceipt = { message: { isError: false, content: [{ type: 'text', text: JSON.stringify({
    id: 'schedule-new', title: '改名后的件', scheduledAt: FUTURE_AT, createdAt: ISO, updatedAt: '2026-12-24T02:00:00.000Z',
  }) }] } }
  t.putAlarmsFromRecord(JSON.parse(updReceipt.message.content[0].text))
  await new Promise((r) => setTimeout(r, 80)) // putAlarms 单写者异步链落盘
  const after = read()['schedule-new']
  assert.equal(after.title, '改名后的件')
  assert.equal(after.scope, 'device')
  assert.equal(after.originDevice, OTHER)
  assert.equal(after.executionDevice, OTHER)
  assert.deepEqual(after.executionTarget, { kind: 'session', sessionId: OTHER_SESSION })

  // update 无回执兜底不得复活本设备墓碑
  const tombstone = {
    id: 'schedule-tomb', title: '本设备已删件', deleted: true,
    createdBy: 'tool:schedule_edit', createdAt: ISO, updatedAt: ISO, device: SELF,
    scope: 'device', originDevice: SELF, executionDevice: SELF, deletedScope: 'device',
  }
  await put(tombstone, SELF)
  t.ledgerSyncOnToolCall('schedule_edit', {
    callId: 'u-fallback', name: 'schedule_edit',
    arguments: JSON.stringify({ action: 'update', id: 'schedule-tomb', title: '复活尝试' }),
  }, { message: { isError: false, content: [{ type: 'text', text: 'updated' }] } })
  await new Promise((r) => setTimeout(r, 80))
  assert.equal(read()['schedule-tomb'].deleted, true, 'update 兜底不得复活本设备墓碑')
})

test('⑨ renderAlarms 按本设备相关过滤，但 global 条目绝不过滤掉', () => {
  reset()
  writeFileSync(ledgerFile, JSON.stringify({ version: 1, updatedAt: ISO, alarms: {
    'g-keep': { id: 'g-keep', title: '全局必见提醒', at: FUTURE_AT, updatedAt: ISO, scope: 'global', executionDevice: null },
    'd-hide': { id: 'd-hide', title: '他设备隐藏任务', at: FUTURE_AT, updatedAt: ISO, scope: 'device', originDevice: OTHER, executionDevice: OTHER },
  } }), 'utf8')
  const line = t.renderAlarms(SESSION, Date.parse('2026-12-24T00:00:00.000Z'))
  assert.ok(line.includes('全局必见提醒'), line)
  assert.ok(!line.includes('他设备隐藏任务'), line)
})

test.after(() => {
  rmSync(tmp, { recursive: true, force: true })
})
