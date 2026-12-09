/**
 * aiyayi-alarm-ledger — 闹钟持久化正本库（1.30.5 A2 轻方案）。
 *
 * 【为什么要有它】引擎原生的 schedule 存储只在本机 storages/schedule.json，
 * 重启会洗掉会话内编辑（回灌案），且换设备/换引擎时任务不在。把闹钟定义的
 * 正本落成记忆仓里的一个 JSON 文件（随记忆仓走），注入层"引擎原生任务 +
 * 记忆仓正本"合并展示，任一会话开场都能看到全局名册。
 *
 * 【文件形状】alarms.json 顶层 { version, updatedAt, alarms: { [id]: entry } }。
 * entry 形状：
 *   {
 *     id, title, prompt,          // id 必填（引擎侧任务原样用 schedule-xxx；
 *                                 // 纯本地件用 alarm-<uuid>）
 *     timing,                     // 二选一或都给：rrule 字符串 / at ISO 时刻
 *     rrule | at,                 //   （rrule 按 RFC 5545 两行文本；
 *                                 //    at = 一次性绝对时刻）
 *     createdBy,                  // 哪个会话/谁建的原件
 *     createdAt, updatedAt,       // ISO 时刻，冲突合并按 updatedAt 较新
 *     device,                     // 声明：哪台设备/引擎建的原件
 *     deleted,                    // 墓碑：true = 已删，防他端复活
 *   }
 *
 * 【纪律】
 * - 只管自己的正本文件；引擎 storages/schedule.json 永远只读（对账展示用，
 *   绝不自作主张删/改引擎侧）。
 * - 写盘：单写者 serialize 写链 + 同目录临时文件 rename 原子替换；
 *   覆盖前在内存校验形状，写失败不抛进注入链（注入永不为难对话）。
 * - 冲突合并：同 id 以 updatedAt 较新为准；旧条目不同时才落盘并给 warning。
 * - 墓碑也进正本（deleted:true），对账时引擎侧"复活"任务会被点名。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { resolveRoot } from './home.js'

export const ALARMS_FILE_NAME = 'alarms.json'
/** 正本文件的显式覆盖（测试与排障用），与 SCHEDULE_FILE 同款惯例。 */
const envOverride = process.env.AIYAYI_ALARM_LEDGER

/**
 * 正本文件绝对路径：显式覆盖 > 记忆仓根（随记忆仓走，git 同步属部署架构细节）。
 * 记忆根不可达时退引擎 DSH_HOME（与宿主 schedule 存储同区），仍给一个能落盘的地方。
 */
export function alarmsLedgerFile() {
  if (envOverride) return envOverride
  try {
    const { root, reachable } = resolveRoot()
    if (reachable) return join(root, ALARMS_FILE_NAME)
  } catch {
    /* resolveRoot 硬失败设计：这里接住后退 DSH_HOME，别把注入链炸了 */
  }
  return join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'storages', ALARMS_FILE_NAME)
}

/** 读正本全文；不存在/损坏都返回空骨架（读取失败分级交给注入层呈现）。 */
export function readLedger(file = alarmsLedgerFile()) {
  try {
    if (!existsSync(file)) return { version: 1, updatedAt: null, alarms: {} }
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    const alarms = parsed?.alarms
    if (!alarms || typeof alarms !== 'object' || Array.isArray(alarms)) {
      return { version: 1, updatedAt: null, alarms: {}, corrupt: true }
    }
    return { version: 1, updatedAt: parsed.updatedAt ?? null, alarms, corrupt: false }
  } catch {
    return { version: 1, updatedAt: null, alarms: {}, corrupt: true }
  }
}

/**
 * 单写者串行链：多条编辑排队落盘，避免并发 read-modify-write 互相覆盖。
 * （同一进程内的写者纪律；跨进程靠 git 字段级合并与 updatedAt 仲裁。）
 */
let writeChain = Promise.resolve()

/** 校验一个 alarm entry 的最小形状；坏条目返回 null（不静默入库）。 */
function validateEntry(entry) {
  if (!entry || typeof entry !== 'object') return null
  const id = typeof entry.id === 'string' && entry.id.trim() !== '' ? entry.id : null
  if (!id) return null
  const title = typeof entry.title === 'string' && entry.title.trim() !== '' ? entry.title : '未命名闹钟'
  const prompt = typeof entry.prompt === 'string' ? entry.prompt : ''
  const rrule = typeof entry.rrule === 'string' && entry.rrule.trim() !== '' ? entry.rrule : undefined
  const at = typeof entry.at === 'string' && Number.isFinite(Date.parse(entry.at)) ? entry.at : undefined
  if (!rrule && !at && entry.deleted !== true) return null // 活条目至少要有一种时间声明
  return {
    id,
    title,
    ...(prompt !== '' ? { prompt } : {}),
    ...(rrule ? { rrule } : {}),
    ...(at ? { at } : {}),
    createdBy: typeof entry.createdBy === 'string' ? entry.createdBy : 'unknown',
    createdAt: typeof entry.createdAt === 'string' ? entry.createdAt : new Date().toISOString(),
    updatedAt: typeof entry.updatedAt === 'string' ? entry.updatedAt : new Date().toISOString(),
    device: typeof entry.device === 'string' ? entry.device : 'unknown',
    ...(entry.deleted === true ? { deleted: true } : {}),
  }
}

/**
 * 写入/更新若干条目（合并语义）：
 * - 同 id 已存在：updatedAt 较新者胜；新旧不同才写盘，并返回 warning。
 * - 新 id：追加。
 * 返回 { ok, warnings: [...], file }；写失败 ok:false（warning 里带原因）。
 */
export function putAlarms(entries, file = alarmsLedgerFile()) {
  const warnings = []
  const prepared = (Array.isArray(entries) ? entries : [entries])
    .map((e) => validateEntry(e))
    .filter(Boolean)
  if (prepared.length === 0) return { ok: false, warnings: ['没有可写入的有效条目'], file }

  const run = () => {
    try {
      const ledger = readLedger(file)
      const alarms = { ...ledger.alarms }
      let changed = false
      for (const entry of prepared) {
        const prev = alarms[entry.id]
        if (!prev) {
          alarms[entry.id] = entry
          changed = true
          continue
        }
        const prevAt = Date.parse(prev.updatedAt ?? '') || 0
        const nextAt = Date.parse(entry.updatedAt ?? '') || 0
        // 墓碑优先：deleted:true 的写入越过 updatedAt 仲裁（防复活是正本的
        // 存在意义——删除是明确意图，不是"旧一点的编辑"）。
        const tombstoneWins = entry.deleted === true && prev.deleted !== true
        if (tombstoneWins || nextAt > prevAt) {
          alarms[entry.id] = entry
          changed = true
        } else if (nextAt === prevAt && JSON.stringify(prev) !== JSON.stringify(entry)) {
          // 同刻不同内容：保守取内存里的现有正本（不静默翻转），打 warning 交人对账。
          warnings.push(`同 id(${entry.id}) updatedAt 相同但内容不同，保留正本现有值`)
        } else if (nextAt < prevAt && entry.deleted !== true) {
          warnings.push(`同 id(${entry.id}) 的写入比正本旧（${entry.updatedAt} < ${prev.updatedAt}），已按较新保留`)
        }
      }
      if (!changed && warnings.length === 0) return { ok: true, warnings, file, changed: false }
      if (changed) {
        const payload = JSON.stringify(
          { version: 1, updatedAt: new Date().toISOString(), alarms },
          null,
          2,
        ) + '\n'
        mkdirSync(dirname(file), { recursive: true })
        // 临时文件 + rename 原子替换（与引擎 storage-json 同款协议，proot 无 fcntl 也稳）。
        const tmp = `${file}.tmp-${randomUUID()}`
        writeFileSync(tmp, payload, 'utf8')
        renameSync(tmp, file)
      }
      return { ok: true, warnings, file, changed }
    } catch (error) {
      return { ok: false, warnings, file, error: String(error?.message ?? error) }
    }
  }

  const result = writeChain.then(run, run)
  writeChain = result.then(() => undefined, () => undefined)
  return result
}

/** 生成一个纯本地闹钟 id（与引擎 schedule- 前缀区分开）。 */
export function newLocalAlarmId() {
  return `alarm-${randomUUID()}`
}

/**
 * 解析一个 entry 的下一次触发时刻（毫秒）；永不触发返回 null。
 * - at：直接解析；
 * - rrule：只做「DTSTART 起点向后 FREQ 步进」的近似枚举（MINUTELY/HOURLY/DAILY/
 *   WEEKLY/MONTHLY/YEARLY + INTERVAL + COUNT），够"该不该亮/过期多久"的判定；
 *   引擎原生 rrule 全量语义仍以引擎自己为准，这里不复制它的复杂度。
 */
export function nextOccurrence(entry, now = Date.now()) {
  if (!entry || typeof entry !== 'object') return null
  if (typeof entry.at === 'string') {
    const at = Date.parse(entry.at)
    return Number.isFinite(at) ? at : null
  }
  const rule = typeof entry.rrule === 'string' ? entry.rrule : ''
  if (!rule) return null
  const dt = rule.match(/DTSTART[^:]*:(\d{8}T\d{6})/)
  const rr = rule.match(/RRULE:([^\r\n]+)/i)
  if (!rr) return null
  const freqM = rr[1].match(/FREQ=([A-Z]+)/i)
  const intM = rr[1].match(/INTERVAL=(\d+)/i)
  const cntM = rr[1].match(/COUNT=(\d+)/i)
  const untilM = rr[1].match(/UNTIL=(\d{8}T\d{6}Z?)/i)
  const freq = freqM ? freqM[1].toUpperCase() : null
  if (!freq) return null
  const interval = intM ? Math.max(1, parseInt(intM[1], 10)) : 1
  const count = cntM ? parseInt(cntM[1], 10) : null
  let t
  if (dt) {
    const s = dt[1]
    t = Date.parse(
      `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(9, 11)}:${s.slice(11, 13)}:${s.slice(13, 15)}+08:00`,
    )
    // TZID=Asia/Shanghai 是咱家惯例；显式 Z 结尾则按 UTC。
    if (/DTSTART[^:\n]*Z:/i.test(rule) === false && /Z$/i.test(s)) {
      t = Date.parse(
        `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(9, 11)}:${s.slice(11, 13)}:${s.slice(13, 15)}Z`,
      )
    }
  } else {
    t = now // 无 DTSTART：从现在起算（正本惯例都带 DTSTART）
  }
  if (!Number.isFinite(t)) return null
  const stepMs = {
    MINUTELY: 60_000,
    HOURLY: 3_600_000,
    DAILY: 86_400_000,
    WEEKLY: 7 * 86_400_000,
    MONTHLY: 30 * 86_400_000,
    YEARLY: 365 * 86_400_000,
  }[freq]
  if (!stepMs) return null
  const until = untilM ? Date.parse(`${untilM[1].slice(0, 4)}-${untilM[1].slice(4, 6)}-${untilM[1].slice(6, 8)}T${untilM[1].slice(9, 11)}:${untilM[1].slice(11, 13)}:${untilM[1].slice(13, 15)}Z`) : null
  const emitted = (k) => (count !== null && k + 1 > count ? null : t + k * interval * stepMs)
  // 首个未过期/或刚过的候选：起点通常在过去（九周年型），快进到 now 邻域。
  let k = 0
  let val = emitted(0)
  if (val === null) return null
  if (interval * stepMs > 0 && val < now - interval * stepMs) {
    k = Math.max(0, Math.floor((now - val) / (interval * stepMs)))
    // 候选向前探两步，防止 floor 卡在过期侧。
    val = emitted(k) ?? val
  }
  for (let guard = 0; guard < 4096; guard++) {
    const candidate = emitted(k)
    if (candidate === null) return null
    if (until !== null && candidate > until) return null
    if (candidate >= now || (count !== null && k + 1 >= count)) return candidate
    k++
  }
  return null
}

/**
 * 两本账对账：引擎原生 tasks（readScheduleEntries 的形状：{record,status,target}）
 * × 正本 alarms。返回给注入层的摘要行。
 * 口径（纪律：正本是名册正本，引擎是运行态）：
 * - 引擎有、正本无：名册外任务（历史上没入册的旧件），事实带过，不催入册；
 * - 引擎有、正本有且未删：一致（若引擎侧 updatedAt 晚于正本 → 提示"正本待同步"）；
 * - 引擎有、正本有但 deleted:true：墓碑复活异常 → 明确点名"要删她自己在引擎侧删"；
 * - 正本有、引擎无且未删：待登记（换机/回灌丢失的入口），提示可重新入册。
 */
export function reconcileLine(nativeEntries, ledgerAlarms, sessionIdShort) {
  const byId = new Map(Object.entries(ledgerAlarms ?? {}))
  const nativeIds = new Set(
    (nativeEntries ?? [])
      .map((e) => e?.record?.id)
      .filter((id) => typeof id === 'string'),
  )
  const outside = []
  const resync = []
  const revived = []
  for (const e of nativeEntries ?? []) {
    const id = e?.record?.id
    if (typeof id !== 'string') continue
    const mine = byId.get(id)
    if (!mine) {
      outside.push(e?.record?.title ?? id)
      continue
    }
    if (mine.deleted === true) {
      revived.push(e?.record?.title ?? id)
      continue
    }
    const engineAt = Date.parse(e?.updatedAt ?? '') || 0
    const ledgerAt = Date.parse(mine.updatedAt ?? '') || 0
    if (engineAt > ledgerAt) resync.push(`${e?.record?.title ?? id}（引擎侧较新）`)
  }
  const missing = []
  for (const [id, mine] of byId) {
    if (mine.deleted === true) continue
    if (!nativeIds.has(id)) missing.push(mine.title ?? id)
  }
  const parts = []
  if (revived.length > 0) parts.push(`墓碑复活 ${revived.length} 条：${revived.join('、')}（正本已删，引擎侧还在——要删她自己在引擎侧删，正本不自作主张改）`)
  if (resync.length > 0) parts.push(`正本待同步 ${resync.length} 条：${resync.join('、')}`)
  if (missing.length > 0) parts.push(`名册有而引擎无 ${missing.length} 条：${missing.join('、')}（可能换机/回灌丢失，要用就重新 schedule_create 入册）`)
  if (outside.length > 0) parts.push(`引擎侧另有名册外任务 ${outside.length} 条：${outside.slice(0, 3).join('、')}${outside.length > 3 ? ' 等' : ''}`)
  if (parts.length === 0) return ''
  return `[闹钟·对账] ${parts.join('；')}（本机${sessionIdShort ? ` ${sessionIdShort}` : ''}）`
}
