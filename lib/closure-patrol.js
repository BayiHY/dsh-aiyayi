/**
 * aiyayi-closure-patrol — 会话收口巡查（2026-12-04 立项）。
 *
 * 解决什么：李浩习惯每次建新会话都回旧会话喊一嗓子"收口落记忆"，
 * 普通用户没这习惯，重要上下文经常死在忘了收口的老会话里。
 * 这个模块把"收口提醒"自动化：
 *
 *   A. 新会话首轮注入：本轮 preset 作用域内既有会话里，筛出预设同为本体
 *      （config.presetNames）但不是自己的，判"结尾是否收口落记忆"，
 *      疑似未收口的整理成事实行注入——[收口巡查] 行，风格照 [闹钟]/[重逢]。
 *      事实与决策分离：插件只报事实（会话标识+最后活动时间+判定依据），
 *      判断处置留给会话里的助手。
 *
 *   B. 老会话主动投递：未收口的老会话下次复活首轮，注入一条
 *      [收口巡查·补收口]——"你上次没收口，先补收口落记忆再干别的"。
 *      背景实锤（2026-12-04）：未归档的闲置会话可被引擎唤醒投递
 *      （dsh-schedule resolveTarget → schedule/resolve-agent → SDK openSession，
 *      只拦归档与 subagent），所以这个模块看到的"别人的未收口会话"
 *      大多本可触达；被动等复活更稳，主动扫投留作配置开关（默认关）。
 *
 * 收口判据（启发式，以引擎会话存档的真实字段为准）：
 *   会话尾部若干轮（tailTurns，默认 2）内出现过落记忆类工具调用
 *   （remember / update_state / memory_organize / precompact_run / wish，
 *   名单可配 closureTools）视为已收口；否则若最后活动时间距今超过
 *   idleHours（默认 24）判疑似未收口。
 *
 * 会话从哪来（两层，均为只读）：
 *   ① session/event 总线记账：本 preset 作用域内会话的 tool/call 与
 *      agent/turn-start 等事件实时喂 ledger（内存 + 落盘 JSON）；
 *   ② 引擎会话存档扫描：sessionsDir 下 *.jsonl.zstd 逐个解包
 *      （node:zlib 的 zstdDecompressSync，Node ≥23.7 内建），读 header 的
 *      agentPreset、逐行找 tool/call 的 name、取最后一行的时间戳。
 *      扫描结果缓存在 ledger（每个档案只在 mtime/size 变过时重扫），
 *      首轮注入在缓存未热时可能只报部分会话——这是刻意的取舍：
 *      注入绝不挡对话。
 *
 * 边界（防打扰三条）：
 *   - 每个观察者会话每份档案最多注入一次（进程内 + 落盘去重）；
 *   - 当前会话不报自己；派生会话（preset ≠ 本体）不进扫描面；
 *   - 会话过少（<minSessions，默认 1——除自己外一个都不设下限）、
 *     扫描失败、档案缺失一律静默跳过。
 *
 * 只用 Node 内建模块 + 可选 import 引擎依赖（dsh-llm 仅 B 腿主动投递时
 * 动态加载，加载失败自动降级"被动等复活"），不碰引擎代码。
 * 状态落 <记忆根>/closure-patrol.json，经 lib/home.js 解析记忆根
 * （location.json 指路 → AIYAYI_HOME → 默认），绝不写死用户专属路径。
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync, statSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join, dirname, basename } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import { resolveRoot } from './home.js'

/** Loader 身份。 */
export const name = 'aiyayi-closure-patrol'

/** 需要的服务：全用事件总线与 Node 内建，宿主服务零依赖（B 腿主动投递时才动态 import dsh-llm）。 */
export const inject = []

/** 默认配置（cordis.patch.yml 可覆盖，合并口径同 precompact 的 mergeConfig）。 */
export const DEFAULT_CONFIG = {
  /** 总开关。 */
  enabled: true,
  /** 本体 preset 名单：哪些 preset 算"阿依娅伊本体"（派生 preset 不在名单内=不扫不报）。 */
  presetNames: ['aiyayi'],
  /** 判"已收口"的回看轮数。 */
  tailTurns: 2,
  /** 空闲阈值（小时）：最后活动距今超过它才算"疑似未收口"。 */
  idleHours: 24,
  /** 判"已收口"的落记忆类工具名单（以引擎档案 tool/call 的实际 name 为准）。 */
  closureTools: ['remember', 'update_state', 'memory_organize', 'precompact_run', 'wish'],
  /** 单次注入最多列几条（防刷屏，超出的报总数）。 */
  maxListed: 3,
  /** 一次性扫描最多解包几个档案（解压是 CPU 活，防首引延迟）。 */
  maxArchiveScan: 60,
  /** B 腿：老会话复活自查的总开关。 */
  resurrection: true,
  /** B 腿进阶：主动向未收口会话投递提醒（默认关——被动等复活已够用）。 */
  proactive: false,
  /** 扫描引擎存档目录；空串=自动发现：$DSH_HOME/sessions（引擎标准环境变量，非用户专属路径）。 */
  sessionsDir: '',
  /** 这些会话永不巡查/永不补收口（会话 id 全量或前 8 位短 id 均可）。 */
  excludeSessionIds: [],
}

const HOUR_MS = 60 * 60 * 1000

/* ------------------------------------------------------------------ *
 * 配置合并（同 precompact.mergeConfig 范式）
 * ------------------------------------------------------------------ */

export function mergeConfig(config) {
  const merged = { ...DEFAULT_CONFIG, ...(config ?? {}) }
  // 名单类字段做一次净化：只留非空字符串。
  for (const key of ['presetNames', 'closureTools', 'excludeSessionIds']) {
    if (Array.isArray(merged[key])) {
      merged[key] = merged[key].map((v) => String(v ?? '').trim()).filter((v) => v !== '')
    } else {
      merged[key] = [...DEFAULT_CONFIG[key]]
    }
    merged[key] = [...new Set(merged[key])]
  }
  merged.tailTurns = Number.isFinite(merged.tailTurns) ? Math.max(1, Math.floor(merged.tailTurns)) : DEFAULT_CONFIG.tailTurns
  merged.idleHours = Number.isFinite(merged.idleHours) ? Math.max(0, merged.idleHours) : DEFAULT_CONFIG.idleHours
  merged.maxListed = Number.isFinite(merged.maxListed) ? Math.max(1, Math.min(10, Math.floor(merged.maxListed))) : DEFAULT_CONFIG.maxListed
  merged.maxArchiveScan = Number.isFinite(merged.maxArchiveScan) ? Math.max(1, Math.min(100, Math.floor(merged.maxArchiveScan))) : DEFAULT_CONFIG.maxArchiveScan
  merged.sessionsDir = typeof merged.sessionsDir === 'string' ? merged.sessionsDir.trim() : ''
  merged.enabled = merged.enabled !== false
  merged.resurrection = merged.resurrection !== false
  merged.proactive = merged.proactive === true
  return merged
}

/* ------------------------------------------------------------------ *
 * 会话档案扫描（只读，两层数据源之二）
 * ------------------------------------------------------------------ */

/**
 * 从一行档案 JSON 提取 { preset, tool, turn, time } 索引值；非事件行返回 null。
 * 档案行形状（引擎 dsh-session-format-v4 实测，2026-12-04）：
 *   首行 {"type":"session",...,"agentPreset":"aiyayi"}
 *   工具行 {"type":"tool/call","seq":n,"time":ms,"data":{"turn":t,"step":s,"name":"update_state",...}}
 *   结束行 {"type":"turn/end"|"step/end"|"agent/inbox/spliced",...,"time":ms}
 */
function archiveRowFacts(raw) {
  let event
  try {
    event = JSON.parse(raw)
  } catch {
    return null
  }
  if (!event || typeof event !== 'object') return null
  const facts = {}
  if (event.type === 'session' && typeof event.agentPreset === 'string') {
    facts.preset = event.agentPreset
  }
  // 轮号：任何带 data.turn 的事件行都算（turn/start 与 tool/call 都带）。
  if (Number.isFinite(event.data?.turn)) facts.turn = event.data.turn
  if (event.type === 'tool/call' && typeof event.data?.name === 'string') {
    facts.tool = event.data.name
  }
  if (Number.isFinite(event.time)) facts.time = event.time
  return Object.keys(facts).length === 0 ? null : facts
}

/**
 * 扫描一份会话存档（.jsonl.zstd 或明文 .jsonl），返回：
 * { preset, lastTime, lastToolTurn, closureTurns:Set<number>, turns, bytes }
 * 任何失败返回 null（调用方静默跳过）。
 */
export function scanArchiveFile(path, cfg) {
  let buf
  try {
    buf = readFileSync(path)
  } catch {
    return null
  }
  let text
  if (path.endsWith('.zstd')) {
    try {
      text = zstdDecompressSync(buf).toString('utf8')
    } catch {
      return null
    }
  } else {
    text = buf.toString('utf8')
  }
  const lines = text.split('\n')
  let preset = null
  let lastTime = null
  let lastToolTurn = null
  const closureTurns = new Set()
  let turns = 0
  for (const raw of lines) {
    if (!raw.trim()) continue
    const facts = archiveRowFacts(raw)
    if (!facts) continue
    if (facts.preset !== undefined) preset = facts.preset
    if (facts.time !== undefined) lastTime = facts.time
    if (facts.turn !== undefined && turns < facts.turn) turns = facts.turn
    if (facts.tool !== undefined) {
      lastToolTurn = facts.turn ?? null
      if (cfg.closureTools.includes(facts.tool) && facts.turn !== undefined) closureTurns.add(facts.turn)
    }
  }
  if (preset === null && lastTime === null) return null
  return { preset, lastTime, lastToolTurn, closureTurns, turns, bytes: buf.length }
}

/**
 * 列目录下的会话档案，按 mtime 新→旧排序。目录不存在/不可读返回空数组。
 * 引擎布局（2026-12-04 实测）：<sessionsDir>/<工作区标签>/<会话id>/session.v4.jsonl.zstd，
 * 工作区标签由工作目录路径派生，所以这里下探两层找档案；兼容扁平布局。
 */
export function listArchiveFiles(sessionsDir) {
  if (!sessionsDir) return []
  const leaves = ['session.v4.jsonl.zstd', 'session.v4.jsonl', 'session.jsonl.zstd', 'session.jsonl']
  const out = []
  const considerFile = (path) => {
    let stat
    try {
      stat = statSync(path)
    } catch {
      return
    }
    if (stat.isFile()) out.push({ path, mtime: stat.mtimeMs, size: stat.size })
  }
  const walkDir = (dir, depth) => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const sub = join(dir, entry.name)
      let found = false
      for (const leaf of leaves) {
        const before = out.length
        considerFile(join(sub, leaf))
        if (out.length > before) {
          found = true
          break
        }
      }
      if (!found && depth > 0) walkDir(sub, depth - 1)
    }
  }
  walkDir(sessionsDir, 1)
  return out.sort((a, b) => b.mtime - a.mtime)
}

/** 会话存档目录解析：显式配置优先；空串回落 $DSH_HOME/sessions 自动发现。 */
export function sessionsDirOf(cfg) {
  if (cfg.sessionsDir) return cfg.sessionsDir
  const home = typeof process.env.DSH_HOME === 'string' ? process.env.DSH_HOME.trim() : ''
  return home ? join(home, 'sessions') : ''
}

/* ------------------------------------------------------------------ *
 * 状态账本（ledger）：扫描缓存 + 已注入去重，落 <记忆根>/closure-patrol.json
 * ------------------------------------------------------------------ */

/** 进程内缓存：path → { mtime, size, preset, lastTime, lastToolTurn, closureTurns:[], turns }。 */
const scanCache = new Map()
/** 进程内已注入标记：observerSessionId → Set<sessionKey>。 */
const injectedBySession = new Map()
let ledgerLoaded = false

function stateFile() {
  try {
    const info = resolveRoot()
    if (info?.root) return join(info.root, 'closure-patrol.json')
  } catch {
    /* 记忆根不可达 → 状态退化为纯内存 */
  }
  return null
}

function loadLedger() {
  if (ledgerLoaded) return
  ledgerLoaded = true
  const file = stateFile()
  if (!file || !existsSync(file)) return
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'))
    if (data?.scans && typeof data.scans === 'object') {
      for (const [path, entry] of Object.entries(data.scans)) {
        if (entry && typeof entry === 'object') scanCache.set(path, entry)
      }
    }
    if (data?.injected && typeof data.injected === 'object') {
      for (const [sessionId, keys] of Object.entries(data.injected)) {
        if (Array.isArray(keys)) injectedBySession.set(sessionId, new Set(keys))
      }
    }
  } catch {
    /* 坏账本当没有，扫描会重做 */
  }
}

function saveLedger() {
  const file = stateFile()
  if (!file) return
  try {
    const root = resolveRoot()
    if (root?.reachable === false) return
    mkdirSync(dirname(file), { recursive: true })
    const scans = {}
    for (const [path, entry] of scanCache) scans[path] = entry
    const injected = {}
    for (const [sessionId, keys] of injectedBySession) injected[sessionId] = [...keys]
    writeFileSync(
      file,
      `${JSON.stringify({ version: 1, savedAt: new Date().toISOString(), scans, injected }, null, 2)}\n`,
      'utf8',
    )
  } catch {
    /* 写不进去大不了重启后再注一次，无伤大雅（同 updates.writeReminded 口径）。 */
  }
}

/** 测试钩子：清空全部内存态。 */
export function __resetForTest() {
  scanCache.clear()
  injectedBySession.clear()
  ledgerLoaded = true
}

/* ------------------------------------------------------------------ *
 * 会话标识与判定（纯函数，可单测）
 * ------------------------------------------------------------------ */

/** 会话 id 短口径：session- 前缀截前 8 位（同 presence.shortSessionId）。 */
export function shortSessionId(sessionId) {
  const raw = String(sessionId ?? '')
  if (!raw) return '无目标'
  const bare = raw.startsWith('session-') ? raw.slice('session-'.length) : raw
  return `session-${bare.slice(0, 8)}`
}

/**
 * 收口判定（核心启发式，纯函数）。
 * @param scan scanArchiveFile 的结果
 * @param cfg 合并后的配置
 * @param nowMs 当前时刻（epoch ms）
 * @returns { closed: boolean, reason: string, idleHours: number|null }
 */
export function judgeClosure(scan, cfg, nowMs) {
  const lastTurn = scan?.turns ?? 0
  const fromTurn = Math.max(1, lastTurn - Math.max(1, cfg.tailTurns) + 1)
  if (scan?.closureTurns?.size) {
    for (const turn of scan.closureTurns) {
      if (turn >= fromTurn) {
        return { closed: true, reason: `尾部第 ${turn} 轮落过记忆（${cfg.closureTools[0]} 等工具）` }
      }
    }
  }
  const idle = scan?.lastTime ? Math.max(0, (nowMs - scan.lastTime) / HOUR_MS) : null
  if (idle === null) {
    return { closed: false, reason: '档案里读不到活动时间', idleHours: null }
  }
  return {
    closed: false,
    reason: `尾部 ${cfg.tailTurns} 轮无落记忆工具调用，且已闲置约 ${idle >= 10 ? Math.round(idle) : idle.toFixed(1)} 小时`,
    idleHours: idle,
  }
}

/**
 * 待巡查行渲染（纯函数）。
 * 入选口径：未收口（judge.closed=false）且空闲超阈值（idleHours 达标；
 * 读不到活动时间的不报——证据不足宁可漏报不误报）。
 * @param items [{ sessionId, preset, title, lastTime, judge }]
 * @param cfg 合并后的配置
 * @param nowMs 当前时刻（保留参数，供测试与未来扩展）
 */
export function renderPatrolLine(items, cfg, nowMs) {
  const suspects = items
    .filter(
      (item) =>
        item &&
        item.sessionId &&
        item.judge &&
        !item.judge.closed &&
        item.judge.idleHours !== null &&
        item.judge.idleHours >= cfg.idleHours,
    )
    .sort((a, b) => (b.lastTime ?? 0) - (a.lastTime ?? 0))
  if (suspects.length === 0) return ''
  const fmt = (ms) => {
    const d = new Date(ms)
    const pad = (n) => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
  }
  const lines = suspects.slice(0, cfg.maxListed).map((item) => {
    const pieces = [`会话 ${shortSessionId(item.sessionId)}`]
    if (item.title) pieces.push(`「${item.title}」`)
    if (item.lastTime) pieces.push(`最后活动 ${fmt(item.lastTime)}`)
    pieces.push(item.judge.reason)
    return `- ${pieces.join('｜')}`
  })
  const head = `[收口巡查] （系统提示，不是他发的消息）这些阿依娅伊本体会话疑似没收口落记忆，交付前的收尾动作是往记忆里落一笔；事实如下，怎么处置你自己判断：`
  const tail =
    suspects.length > cfg.maxListed
      ? `\n（另有 ${suspects.length - cfg.maxListed} 个会话同状未列出）`
      : ''
  return `${head}\n${lines.join('\n')}${tail}`
}

/* ------------------------------------------------------------------ *
 * 扫描编排：账本 + 档案目录
 * ------------------------------------------------------------------ */

/**
 * 汇总"本体预设的疑似未收口会话"（A/B 两腿共用）。
 * 入选口径：preset 在名单内 + 未收口（judge.closed=false）+ 空闲超阈值
 * （idleHours 达标；读不到活动时间的不报——证据不足宁可漏报不误报）。
 * @param selfSessionId 当前会话 id（排除自己）
 * @param cfg 合并后的配置
 * @param nowMs 当前时刻
 * @returns [{ sessionId, path, preset, lastTime, title, judge }]（按最后活动新→旧）
 */
export function collectSuspects(selfSessionId, cfg, nowMs) {
  loadLedger()
  if (cfg.enabled === false) return []
  const results = []
  const seen = new Set()
  const pushScan = (key, scan) => {
    if (!scan || !scan.preset || !cfg.presetNames.includes(scan.preset)) return
    // 档案布局：<sessionsDir>/<会话id>/session.v4.jsonl.zstd → 会话 id = 父目录名；
    // 扁平文件（<sessionsDir>/<会话id>.jsonl[.zstd]）→ 去扩展名的文件名。
    let sessionId = null
    const parent = dirname(key)
    const parentName = parent ? basename(parent) : ''
    if (parentName && parentName !== basename(cfg.sessionsDir || '') && parentName !== basename(key)) {
      sessionId = parentName
    } else {
      sessionId = basename(key).replace(/\.(jsonl|zstd|v4)+$/g, (m) => '').replace(/\.session$/, '')
    }
    if (!sessionId) return
    if (seen.has(sessionId) || sessionId === selfSessionId) return
    if (isExcluded(sessionId, cfg)) return
    seen.add(sessionId)
    const judge = judgeClosure(scan, cfg, nowMs)
    if (judge.closed) return
    if (judge.idleHours === null || judge.idleHours < cfg.idleHours) return
    results.push({
      sessionId,
      path: key,
      preset: scan.preset,
      lastTime: scan.lastTime ?? null,
      title: scan.title ?? null,
      judge,
    })
  }

  // ① 档案目录：每份档案 mtime/size 没变就用缓存，变过才重扫。
  const dir = sessionsDirOf(cfg)
  if (dir) {
    const files = listArchiveFiles(dir).slice(0, cfg.maxArchiveScan)
    for (const file of files) {
      const cached = scanCache.get(file.path)
      if (cached && cached.mtime === file.mtime && cached.size === file.size) {
        pushScan(file.path, { ...cached, closureTurns: new Set(cached.closureTurns ?? []) })
        continue
      }
      const scan = scanArchiveFile(file.path, cfg)
      if (scan) {
        scanCache.set(file.path, {
          mtime: file.mtime,
          size: file.size,
          preset: scan.preset,
          lastTime: scan.lastTime,
          lastToolTurn: scan.lastToolTurn,
          closureTurns: [...scan.closureTurns],
          turns: scan.turns,
        })
        saveLedger()
      }
      pushScan(file.path, scan)
    }
  }
  return results.sort((a, b) => (b.lastTime ?? 0) - (a.lastTime ?? 0))
}

function isExcluded(sessionId, cfg) {
  if (!cfg.excludeSessionIds.length) return false
  return cfg.excludeSessionIds.some((raw) => raw === sessionId || raw === shortSessionId(sessionId))
}

/**
 * A 腿：新会话首轮注入行（含账本去重与"只扫最近 N 个档案"限制）。
 * @returns 注入文本（无需注入时为空串）。
 */
export async function buildFirstTurnNotice(selfSessionId, cfg, nowMs) {
  if (!selfSessionId || cfg.enabled === false) return ''
  loadLedger()
  const already = injectedBySession.get(selfSessionId)
  if (already?.has('first-turn')) return ''
  const suspects = collectSuspects(selfSessionId, cfg, nowMs)
  if (suspects.length === 0) return ''
  const text = renderPatrolLine(suspects, cfg, nowMs)
  if (!text) return ''
  markInjected(selfSessionId, 'first-turn')
  return text
}

function markInjected(sessionId, key) {
  let set = injectedBySession.get(sessionId)
  if (!set) {
    set = new Set()
    injectedBySession.set(sessionId, set)
  }
  set.add(key)
  saveLedger()
}

/* ------------------------------------------------------------------ *
 * B 腿：复活自查 + 主动投递
 * ------------------------------------------------------------------ */

/**
 * B 腿判定：本会话自身是否"疑似未收口 + 空闲超阈值"。
 * 依据 = 自我记账（本 preset 作用域 session/event 里的 tool/call）优先，
 * 没有记账时回落档案扫描（sessionsDir 下按会话 id 找档案）。
 * @returns 注入文本（无需补收口时为空串）。
 */
export function buildResurrectionNotice(selfSessionId, cfg, nowMs, evidence) {
  if (!selfSessionId || cfg.enabled === false || cfg.resurrection === false) return ''
  loadLedger()
  const already = injectedBySession.get(selfSessionId)
  if (already?.has('resurrection')) return ''

  let judge = null
  if (evidence && typeof evidence === 'object') {
    judge = judgeClosure(
      { turns: evidence.turns ?? 0, closureTurns: new Set(evidence.closureTurns ?? []), lastTime: evidence.lastTime ?? null },
      cfg,
      nowMs,
    )
  } else {
    // 从档案反查自己：目录名含会话 id（全量或裸 id）。sessionsDir 空串时走自动发现。
    const dir = sessionsDirOf(cfg)
    const files = dir ? listArchiveFiles(dir) : []
    const bare = String(selfSessionId).replace(/^session-/, '')
    const mine = files.find((file) => file.path.includes(selfSessionId) || file.path.includes(bare))
    if (mine) {
      const scan = scanArchiveFile(mine.path, cfg)
      if (scan) judge = judgeClosure(scan, cfg, nowMs)
    }
  }
  if (!judge || judge.closed) return ''
  // 空闲读不到 → 证据不足不报；空闲没超阈值 → 刚活跃过，不需要补收口提醒。
  if (judge.idleHours === null || judge.idleHours < cfg.idleHours) return ''
  // judge.reason 里通常已带闲置时长（judgeClosure 拼的），别重复说一遍。
  const last = judge.reason.includes('闲置') ? '' : `，已闲置约 ${judge.idleHours >= 10 ? Math.round(judge.idleHours) : judge.idleHours.toFixed(1)} 小时`
  const text = `[收口巡查·补收口] （系统提示，不是他发的消息）这个会话上次没收口落记忆（${judge.reason}${last}），先补一笔收口（remember / update_state / memory_organize 任选），再继续干别的。`
  markInjected(selfSessionId, 'resurrection')
  return text
}

/**
 * B 腿进阶（默认关）：向目标会话主动投递一条补收口提醒。
 * 复用 feishu.js deliverToSession 的通道（ctx.agents.get + agent.followup），
 * 会话不在运行时静默放弃（引擎侧未归档会话只有 schedule/resolve-agent 能唤醒，
 * 本插件不越权拉起）。@returns true=已投递。
 */
export async function deliverToSession(ctx, sessionId, text) {
  try {
    const agent = ctx.get('agents')?.get(sessionId)
    if (!agent) return false
    const { createUserMessage } = await import('@deepseek-ai/dsh-llm')
    await agent.followup(
      createUserMessage({
        content: [{ type: 'text', text }],
        // 坑 #65：source 里不得出现 undefined；{kind:'user'} 与宿主自建用户消息同款。
        source: { kind: 'user' },
      }),
    )
    return true
  } catch {
    return false
  }
}

/** 渲染主动投递文案（与 buildResurrectionNotice 同款头行）。 */
export function renderProactiveNotice(cfg, judge) {
  const last = judge?.reason?.includes('闲置') || judge?.idleHours == null ? '' : `，已闲置约 ${judge.idleHours >= 10 ? Math.round(judge.idleHours) : judge.idleHours.toFixed(1)} 小时`
  return `[收口巡查·补收口] （系统提示，不是他发的消息）这个会话上次没收口落记忆（${judge?.reason ?? '尾部未见落记忆工具调用'}${last}），先补一笔收口（remember / update_state / memory_organize 任选），再继续干别的。`
}

/* ------------------------------------------------------------------ *
 * 挂载
 * ------------------------------------------------------------------ */

/**
 * 注册收口巡查。只挂本体 preset（preset-aiyayi）。
 * @param ctx - preset 作用域内的 agent 上下文。
 * @param config - cordis.patch.yml 里的 config。
 */
export function apply(ctx, config) {
  const cfg = mergeConfig(config)
  if (cfg.enabled === false) return

  ctx.effect(
    () =>
      ctx.on(
        'agent/pre-step',
        async ({ agent, step, signal }, next) => {
          const decision = await next()
          if (!decision || decision.kind === 'reject' || signal?.aborted) return decision
          try {
            const sessionId = agent?.session?.id ?? agent?.id
            if (!sessionId) return decision

            // B 腿优先：复活自查只在首轮。
            if (step === 1) {
              const revive = buildResurrectionNotice(sessionId, cfg, Date.now())
              if (revive) {
                return { ...decision, messages: [...(decision.messages ?? []), snapshot(revive)] }
              }
              const notice = await buildFirstTurnNotice(sessionId, cfg, Date.now())
              if (notice) {
                return { ...decision, messages: [...(decision.messages ?? []), snapshot(notice)] }
              }
              return decision
            }
            return decision
          } catch {
            /* 巡查失败绝不弄坏对话 */
          }
          return decision
        },
        { prepend: true },
      ),
    'aiyayi-closure-patrol.pre-step()',
  )
}

/** 快照消息（形状照 lib/updates.js createSnapshotMessage，不 import shipped 包）。 */
const TEXT_BLOCK = (text) => [{ type: 'text', text }]

function snapshot(text) {
  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    content: Object.freeze(TEXT_BLOCK(text)),
    source: Object.freeze({
      kind: name,
      form: 'snapshot',
      sections: Object.freeze([Object.freeze({ name, text })]),
    }),
  })
}
