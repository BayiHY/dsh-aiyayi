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
 *      [收口巡查·补收口]——升级为"标准投递件"（2026-12-05 定稿，lead 代投
 *      实测版微调）：回扫全会话落记忆的完整要求（判据/去处/边界/并行礼让），
 *      不只一句提醒。在此之上另有 proactive 主动投递（2026-12-05 晚起默认开——
 *      李浩当晚实测"测试会话没接到投递"定的救生索口径：投过未收口照旧再投）：
 *      把标准投递件代投进疑似未收口的会话，护栏写死——不投归档会话、不投
 *      子代理会话、不投 30 分钟内活跃会话、多目标间隔 ≥3 分钟防抢写记忆库。
 *      B 腿复活提醒由"永久一次去重"改 24 小时冷却（投过未收口隔天还会再投）。
 *      （背景实锤 2026-12-04：未归档的闲置会话可被 schedule 激活链从存档
 *      唤醒，引擎只拦归档与 subagent——插件护栏与引擎关卡双重写死。）
 *
 *   巡查范围（2026-12-05 19:32 李浩原话口径）："不要设置时间门槛，只要不是
 *   当前会话都作为提醒收口目标"——minTurns/idleHours 默认归 0（0=不设限，
 *   显式配正数保留旧门槛行为），非当前会话的 0 轮空档案与活跃短会话都进面。
 *
 * 收口判据（2026-12-05 19:32 李浩原话口径："不要设置时间门槛，只要不是当前
 *   会话都作为提醒收口目标"，全局唯一标准，正典常量见 CLOSURE_CRITERIA）：
 *   会话尾部若干轮（tailTurns，默认 2）内出现过记忆类落盘工具调用
 *   （remember / memory_organize / precompact_run 三件套，名单可配
 *   closureTools）视为已收口；update_state / wish / schedule_* / recall
 *   一律不算——状态、心愿、闹钟不是收口落盘，recall 只读。
 *   minTurns 默认 0、idleHours 默认 0：0=不设门槛——除当前会话外全部进
 *   巡查面（含 0 轮空档案与几轮的短会话，活跃与否不再是过滤项）。两项保留
 *   向后兼容：显式配正数即恢复旧门槛行为（2026-12-05 晨定稿口径）。
 *   分工注：人工即席核查工具 session_audit（本机工具清单）仍保留自己默认
 *   （minTurns 3、闲置 30 分钟）服务人工抽查，与本正典刻意分叉、非漂移。
 *   扫描缓存条目盖 CRITERIA_VERSION + closureTools 指纹，与当前不符即作废
 *   重扫（防旧判据缓存被当真——4c11b793 旧账教训）。
 *   落盘白名单与 tailTurns 与 session_audit 同源对账：注释互指，一致性由
 *   test/closure-patrol.test.mjs 的判据一致性断言把关。
 *
 * 会话从哪来（两层，均为只读）：
 *   ① session/event 总线记账：本 preset 作用域内会话的 tool/call 与
 *      agent/turn-start 等事件实时喂 ledger（内存 + 落盘 JSON）；
 *   ② 引擎会话存档扫描：sessionsDir 下 *.jsonl.zstd 逐个解包
 *      （1.29.1 起走多帧安全解码 decodeZstdArchive：引擎写的是拼接多帧 zstd
 *      容器，按帧切分逐帧 zstdDecompressSync 再拼接——引擎逐帧解法是权威
 *      兼容口径，见下方 Zstandard 段注释），读 header 的 agentPreset、
 *      session/title 的 data.title（中文名；无题取首条用户消息前 24 字
 *      兜底）、逐行找 tool/call 的 name、取最后一行的时间戳。
 *      扫描结果缓存在 ledger（每个档案只在 mtime/size 变过时重扫），
 *      每轮扫描落一行运行账 lastScanRun（扫了几份/解码成败/候选/丢弃原因，
 *      1.29.1 可观测加固）；首轮注入在缓存未热时可能只报部分会话——
 *      这是刻意的取舍：注入绝不挡对话。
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
import {
  constants as ZSTD_CONSTANTS,
  zstdDecompressSync,
} from 'node:zlib'
import { resolveRoot } from './home.js'

/** Loader 身份。 */
export const name = 'aiyayi-closure-patrol'

/** 需要的服务：全用事件总线与 Node 内建，宿主服务零依赖（B 腿主动投递时才动态 import dsh-llm）。 */
export const inject = []

/* ------------------------------------------------------------------ *
 * 收口判据正典（2026-12-05 19:32 李浩原话定稿，全局唯一标准）
 * ------------------------------------------------------------------
 * 收口判据=尾部 tailTurns 轮内是否出现"落盘动作"白名单工具调用；
 * 白名单仅三件套：remember / memory_organize / precompact_run——
 * update_state / wish / schedule_* / recall 一律不算（状态、心愿、
 * 闹钟不是收口落盘，recall 只读）。
 * 范围（19:32 原话"不要设置时间门槛，只要不是当前会话都作为提醒收口目标"）：
 * minTurns=0、idleHours=0 为默认，0=不设门槛；当前会话永远排除。
 *
 * 与本机人工即席核查工具 session_audit（<记忆根>/toolbox/，本机工具清单
 * 在册）的关系（2026-12-05 晚分叉定案）：落盘白名单三件套与 tailTurns=2
 * 同源对账、注释互指；minTurns/idleHours 刻意分叉——插件按李浩 19:32 口径
 * 全量巡查，工具保留交互量/闲置默认服务人工抽查（可 --min-turns 0 覆盖）。
 * 一致性由 test/closure-patrol.test.mjs 的判据一致性断言把关。
 * 分工（写进 README 与工具说明，防双轨误用）：
 *   插件=自动巡查（A 腿新会话首轮注入 + B 腿复活补收口提醒 + 可选主动投递）；
 *   工具=人工即席核查（派活前对账、抽查、验收清单）。
 */
export const CLOSURE_CRITERIA = {
  /** 判据版本号：判据口径或档案解析口径变更时递增；扫描缓存条目版本不符即作废重扫。
   *  v3（2026-12-05 晚）：title 改读 data.title+firstUser 兜底——v2 缓存的 title 全是
   *  误读产物（恒 null），必须整体作废重扫。
   *  v4（2026-12-06）：档案解码改多帧安全解码（decodeZstdArchive）——v3 缓存是
   *  一次性解压时代的产物（引擎拼接多帧容器只解出头部帧，time/tool 行全缺，
   *  idleHours 恒 null、closureTurns 恒空），必须整体作废重扫。 */
  criteriaVersion: 4,
  /** 落盘动作白名单（唯一判据）。 */
  closureTools: ['remember', 'memory_organize', 'precompact_run'],
  /** preset 精准全等白名单（禁前缀匹配，防派生 preset 混入）。 */
  presetNames: ['aiyayi'],
  /** 尾部回看轮数。 */
  tailTurns: 2,
  /** 交互量门槛：0=不设下限（所有非当前会话进巡查面，含 0 轮空档案）。 */
  minTurns: 0,
  /** 空闲阈值（小时）：0=不设时间门槛。 */
  idleHours: 0,
  /** 主动投递护栏：30 分钟内活跃=正在进行，不投。 */
  activeGuardMinutes: 30,
  /** 主动投递护栏：多目标间隔 ≥3 分钟，防抢写记忆库。 */
  proactiveIntervalMinutes: 3,
}

/**
 * B 腿标准投递件（2026-12-05 定稿；lead 代投实测版微调）。
 * 升级前只提醒"补一笔"；升级版把回扫、判据、去处、边界、并行礼让一次讲全。
 * @param judge 判定结果（judgeClosure 的返回，用于拼依据半句；可空）
 */
export function deliveryTemplate(judge) {
  // 依据行直接用判定理由（新判词自带"距最后活动约 X 小时"，活跃目标不再误称"已闲置"）。
  const basis =
    judge && (judge.reason || judge.idleHours != null)
      ? `巡查依据：${judge.reason ?? '尾部未见落盘动作'}。`
      : ''
  return [
    '[收口巡查·补收口]〔投递件·非李浩本人输入〕本消息由收口巡查代投。要求：回扫本会话全程，根据全部上下文整理记忆和经验——不只收尾最后几句。',
    '① 结论/事实用 remember 落分类档案（一条一句结论+设备+目录指路，不写多行条目）；可复用判据/流程/经验写成经验文档（本机落 docs/ 目录、跨机通用落记忆仓 docs/shared/），条目只留一句+路径。',
    '② 收口判据：落盘动作仅认 remember / memory_organize / precompact_run，落完至少一笔记忆类落盘再收尾。',
    '③ 边界：只动记忆库与 docs/，不动本机工具清单、会话文件、引擎、git。',
    '④ 多会话并行整理时免做全局性写动作（批量挪档案、索引重写）防撞车。',
    '⑤ 完成后正常收尾，无需回复投递方。',
    basis,
  ]
    .filter(Boolean)
    .join('\n')
}

/** 默认配置（cordis.patch.yml 可覆盖，合并口径同 precompact 的 mergeConfig）。 */
export const DEFAULT_CONFIG = {
  /** 总开关。 */
  enabled: true,
  /** 本体 preset 名单：哪些 preset 算"阿依娅伊本体"（派生 preset 不在名单内=不扫不报）。 */
  presetNames: ['aiyayi'],
  /** 判"已收口"的回看轮数。 */
  tailTurns: 2,
  /** 空闲阈值（小时）：最后活动距今超过它才算"疑似未收口"；0=不设时间门槛（默认，2026-12-05 李浩口径）。 */
  idleHours: 0,
  /** 判"已收口"的记忆类落盘工具名单（正典见 CLOSURE_CRITERIA.closureTools）。 */
  closureTools: [...CLOSURE_CRITERIA.closureTools],
  /** 交互量门槛：总轮数低于它的会话不巡查；0=不设下限（默认，2026-12-05 李浩口径）。 */
  minTurns: 0,
  /** 主动投递护栏：最后活动距今不足该分钟数的会话不投（视为正在进行）。 */
  activeGuardMinutes: 30,
  /** 主动投递护栏：同批多目标投递的最小间隔（分钟），防并行会话抢写记忆库。 */
  proactiveIntervalMinutes: 3,
  /** 单次注入最多列几条（默认 50：李浩口径"只要不是当前会话都列"，超出的报总数防极端刷屏）。 */
  maxListed: 50,
  /** 一次性扫描最多解包几个档案（解压是 CPU 活，防首引延迟）。 */
  maxArchiveScan: 60,
  /** B 腿：老会话复活自查的总开关。 */
  resurrection: true,
  /** B 腿进阶：主动把标准投递件代投进未收口会话（2026-12-05 晚默认开——李浩当晚实测
   *  触达失效后定的救生索口径：投过未收口照旧再投；护栏见 proactiveGuard）。 */
  proactive: true,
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
  merged.minTurns = Number.isFinite(merged.minTurns) ? Math.max(0, Math.floor(merged.minTurns)) : DEFAULT_CONFIG.minTurns
  merged.activeGuardMinutes = Number.isFinite(merged.activeGuardMinutes)
    ? Math.max(0, Math.floor(merged.activeGuardMinutes))
    : DEFAULT_CONFIG.activeGuardMinutes
  merged.proactiveIntervalMinutes = Number.isFinite(merged.proactiveIntervalMinutes)
    ? Math.max(0, Math.floor(merged.proactiveIntervalMinutes))
    : DEFAULT_CONFIG.proactiveIntervalMinutes
  merged.maxListed = Number.isFinite(merged.maxListed) ? Math.max(1, Math.min(500, Math.floor(merged.maxListed))) : DEFAULT_CONFIG.maxListed
  merged.maxArchiveScan = Number.isFinite(merged.maxArchiveScan) ? Math.max(1, Math.min(100, Math.floor(merged.maxArchiveScan))) : DEFAULT_CONFIG.maxArchiveScan
  merged.sessionsDir = typeof merged.sessionsDir === 'string' ? merged.sessionsDir.trim() : ''
  merged.enabled = merged.enabled !== false
  merged.resurrection = merged.resurrection !== false
  merged.proactive = merged.proactive !== false
  return merged
}

/* ------------------------------------------------------------------ *
 * 会话档案扫描（只读，两层数据源之二）
 * ------------------------------------------------------------------ */

/* ---------------- Zstandard 逐帧解码（引擎同口径，1.29.1 修复） ----------------
 * 引擎写的是"拼接多帧 zstd"容器（每批事件独立压一帧追加），见引擎源码
 * @deepseek-ai/dsh-session-persistence-jsonl/src/zstd.ts（"concatenated-frame
 * container"）。旧实现直接 zstdDecompressSync(整个 buffer)——node:zlib 的一次性
 * API 只保证解出**第一个完整帧**（头部帧 1 行），后续 time/tool/call 行全在
 * 尾帧 → 判 idleHours=null → 候选全被"证据不足"拦掉 → 巡查三腿全空。
 * （本机 Node 24.22.1 的 one-shot 恰好能吞拼接流，但引擎兼容的 Windows/老
 * Node 只出首帧——不能赌 one-shot 的跨版本行为，引擎逐帧解法是权威口径。）
 * 下面复刻引擎公共路径：scanZstdFrames 结构扫描 + 逐帧 zstdDecompressSync；
 * 撕裂尾帧（引擎写批中断）沿用引擎 decompressZstdPrefix 口径：
 * finishFlush=ZSTD_e_flush 解已落盘前缀、只保留最后一个 \n 前的完整行。 */

/** Zstandard 帧魔数 0xFD2FB528（little-endian，即字节序 28 B5 2F FD）。 */
const ZSTD_MAGIC = 0xfd2fb528

/**
 * 结构扫描拼接 zstd 流，定位完整帧字节区间（不解压块）。
 * 引擎 scanZstdFrames 逐位对齐口径（2026-12-06 实读源码复刻）：
 * 帧头 magic → Frame_Header_Descriptor 逐位拆 → 块头循环找 last_block →
 * 校验和尾帧。结构残缺（EOF 截断）返回 tornStart 供前缀恢复；魔数/保留位/
 * 保留块型非法直接抛（当"档案不可读"处理，不让坏字节污染判定）。
 * @param {Buffer} buffer 档案原始字节
 * @param {number} [maxFrames] 完整帧数上限（Infinity=全扫）
 * @returns {{ frames: {start:number, end:number}[], tornStart?: number }}
 */
export function scanZstdFrames(buffer, maxFrames = Number.POSITIVE_INFINITY) {
  const frames = []
  let offset = 0
  while (offset < buffer.length) {
    const start = offset
    if (buffer.length - offset < 4) return { frames, tornStart: start }
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) {
      throw new Error(`corrupt Zstandard session log: invalid frame magic at byte ${offset}`)
    }
    offset += 4
    if (offset === buffer.length) return { frames, tornStart: start }
    const descriptor = buffer.readUInt8(offset)
    offset += 1
    if ((descriptor & 0x18) !== 0) {
      throw new Error(`corrupt Zstandard session log: reserved frame-header bit at byte ${offset - 1}`)
    }
    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 0x20) !== 0
    const checksum = (descriptor & 0x04) !== 0
    const dictionaryFlag = descriptor & 0x03
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
    if (buffer.length - offset < remainingHeaderBytes) return { frames, tornStart: start }
    offset += remainingHeaderBytes
    for (;;) {
      if (buffer.length - offset < 3) return { frames, tornStart: start }
      const blockHeader = buffer.readUIntLE(offset, 3)
      offset += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 0x03
      const blockSize = blockHeader >>> 3
      if (blockType === 0x03) {
        throw new Error(`corrupt Zstandard session log: reserved block type at byte ${offset - 3}`)
      }
      const payloadBytes = blockType === 0x01 ? 1 : blockSize
      if (buffer.length - offset < payloadBytes) return { frames, tornStart: start }
      offset += payloadBytes
      if (lastBlock) break
    }
    if (checksum) {
      if (buffer.length - offset < 4) return { frames, tornStart: start }
      offset += 4
    }
    frames.push({ start, end: offset })
    if (frames.length === maxFrames) return { frames }
  }
  return { frames }
}

/**
 * 多帧安全解码拼接 zstd 档案 → 明文 UTF-8（导出便于测试注入）。
 * 引擎 PublicZstdFrameDecoder 公共路径逐帧解，行为与引擎读档完全一致；
 * 单帧输入天然走同一路径（旧式单帧压缩档案也兼容）。
 * 撕裂尾帧（引擎 append 写批中断）按引擎 decompressZstdPrefix 口径恢复：
 * finishFlush=ZSTD_e_flush 解已落盘前缀，输出只保留最后一个 \n 前的完整行。
 * @param {Buffer} buffer 拼接 zstd 档案字节
 * @returns {string} 全部完整帧的明文拼接（撕裂尾帧只含完整行前缀）
 * @throws 魔数/结构非法（当"档案不可读"交调用方计数跳过）
 */
export function decodeZstdArchive(buffer) {
  const { frames, tornStart } = scanZstdFrames(buffer)
  if (frames.length === 0) {
    throw new Error('empty or header-less Zstandard session log')
  }
  const parts = frames.map(({ start, end }) => {
    try {
      return zstdDecompressSync(buffer.subarray(start, end))
    } catch (error) {
      throw new Error(`corrupt Zstandard session log: frame at byte ${start} failed validation`, { cause: error })
    }
  })
  if (tornStart !== undefined) {
    // 引擎口径：撕裂尾帧解已落盘前缀（ZSTD_e_flush 抑制末帧/校验和完整性检查），
    // 只认最后一个 \n 之前的完整行——半行 JSON 交给 JSON.parse 恒失败，提前截掉。
    try {
      const recovered = zstdDecompressSync(buffer.subarray(tornStart), {
        finishFlush: ZSTD_CONSTANTS.ZSTD_e_flush,
      })
      const newline = recovered.lastIndexOf(0x0a)
      if (newline !== -1) parts.push(recovered.subarray(0, newline + 1))
    } catch (error) {
      // 前缀也解不出（连块头都不完整）→ 只丢撕裂帧，完整帧结果照常返回。
      console.info(`[closure-patrol] 撕裂尾帧前缀恢复失败（只丢尾帧，完整帧结果照常）：${error?.message ?? error}`)
    }
  }
  return Buffer.concat(parts).toString('utf8')
}

/* ---------------- 档案行解析 ---------------- */

/**
 * 从一行档案 JSON 提取 { preset, tool, turn, time } 索引值；非事件行返回 null。
 * 档案行形状（引擎 dsh-session-format-v4 实测，2026-12-04）：
 *   首行 {"type":"session",...,"agentPreset":"aiyayi"}
 *   标题 {"type":"session/title","seq":n,"time":ms,"data":{"title":"抱抱",...}}
 *        （引擎实测 2026-12-05：title 在 data.title，不在事件顶层）
 *   用户消息 {"type":"user/message","seq":n,"time":ms,"data":{"content":[...]|"...",...}}
 *   工具行 {"type":"tool/call","seq":n,"time":ms,"data":{"turn":t,"step":s,"name":"remember",...}}
 *   结束行 {"type":"turn/end"|"step/end"|"agent/inbox/spliced",...,"time":ms}
 */
function archiveRowFacts(raw, firstUserText) {
  let event
  try {
    event = JSON.parse(raw)
  } catch {
    // 撕裂半行/坏行：按引擎 recovery 口径跳过该行，但回报哨兵供调用方计数
    // （P0-4 治理：坏行不静默消失，进扫描账 malformedRows）。
    return { malformed: true }
  }
  if (!event || typeof event !== 'object') return null
  const facts = {}
  if (event.type === 'session' && typeof event.agentPreset === 'string') {
    facts.preset = event.agentPreset
  }
  // 谱系与标题（subagent 护栏与渲染用）：头行 origin、独立的 title 事件。
  if (event.type === 'session' && event.origin === 'subagent') facts.origin = 'subagent'
  // 引擎真实形状：标题在 data.title（2026-12-05 实锤，旧版误读顶层 event.title 恒 null）。
  if (event.type === 'session/title' && typeof event.data?.title === 'string') facts.title = event.data.title
  // 首条用户消息（标题兜底料）：只留 user/message 行的 data.content 文本。
  if (event.type === 'user/message' && firstUserText === null) {
    facts.firstUserText = userMessageText(event.data?.content)
  }
  // 轮号：任何带 data.turn 的事件行都算（turn/start 与 tool/call 都带）。
  if (Number.isFinite(event.data?.turn)) facts.turn = event.data.turn
  if (event.type === 'tool/call' && typeof event.data?.name === 'string') {
    facts.tool = event.data.name
  }
  if (Number.isFinite(event.time)) facts.time = event.time
  return Object.keys(facts).length === 0 ? null : facts
}

/** 渲染兜底常量：会话无题时用首条用户消息前多少个字代替中文名。 */
const TITLE_FALLBACK_CHARS = 24

/** 从用户消息 content（数组或纯串）抽纯文本，超长截断（供"无题会话"兜底显示）。 */
function userMessageText(content) {
  let text = ''
  if (Array.isArray(content)) {
    text = content
      .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join(' ')
  } else if (typeof content === 'string') {
    text = content
  }
  text = text.replace(/\s+/g, ' ').trim()
  return text.length > TITLE_FALLBACK_CHARS ? `${text.slice(0, TITLE_FALLBACK_CHARS)}…` : text
}

/**
 * 扫描一份会话存档（.jsonl.zstd 或明文 .jsonl），返回：
 * { preset, origin, title, lastTime, lastToolTurn, closureTurns:Set<number>, turns, bytes, frames }
 * frames=多帧档案解出的完整帧数（明文档案为 1；账本诊断用）。
 * 失败返回 { error }（P0-4 治理：调用方 console.info 落账计数，不再静默吞）。
 */
export function scanArchiveFile(path, cfg) {
  let buf
  try {
    buf = readFileSync(path)
  } catch (error) {
    return { error: `read failed: ${error?.message ?? error}` }
  }
  let text
  let frames = 1
  if (path.endsWith('.zstd')) {
    try {
      text = decodeZstdArchive(buf)
    } catch (error) {
      return { error: `zstd decode failed: ${error?.message ?? error}` }
    }
  } else {
    text = buf.toString('utf8')
  }
  if (path.endsWith('.zstd')) {
    // 帧数只做诊断展示（解码已成功，这里失败不致命——尽力而为）。
    try {
      frames = scanZstdFrames(buf).frames.length
    } catch (error) {
      frames = 1
      console.info(`[closure-patrol] 帧数诊断失败（解码已成功，按 1 计）：${error?.message ?? error}`)
    }
  }
  const lines = text.split('\n')
  let preset = null
  let origin = null
  let title = null
  let firstUserText = null
  let lastTime = null
  let lastToolTurn = null
  const closureTurns = new Set()
  let turns = 0
  let malformedRows = 0
  for (const raw of lines) {
    if (!raw.trim()) continue
    const facts = archiveRowFacts(raw, firstUserText)
    if (!facts) continue
    if (facts.malformed) {
      malformedRows += 1
      continue
    }
    if (facts.preset !== undefined) preset = facts.preset
    if (facts.origin !== undefined) origin = facts.origin
    if (facts.title !== undefined) title = facts.title
    if (facts.firstUserText !== undefined) firstUserText = facts.firstUserText
    if (facts.time !== undefined) lastTime = facts.time
    if (facts.turn !== undefined && turns < facts.turn) turns = facts.turn
    if (facts.tool !== undefined) {
      lastToolTurn = facts.turn ?? null
      if (cfg.closureTools.includes(facts.tool) && facts.turn !== undefined) closureTurns.add(facts.turn)
    }
  }
  if (preset === null && lastTime === null) return { error: 'no session header and no timestamped rows' }
  // 展示名：优先引擎起的会话标题；无题（标题生成被关/失败）取首条用户消息前 24 字兜底。
  // title=合并后的展示名，firstUserText=原始首条消息文本（账本留存，渲染层两路兜底）。
  const displayName = title ?? (firstUserText || null)
  return {
    preset,
    origin,
    title: displayName,
    firstUserText: firstUserText || null,
    lastTime,
    lastToolTurn,
    closureTurns,
    turns,
    bytes: buf.length,
    frames,
    malformedRows,
  }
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
    } catch (error) {
      // 竞态删除/权限失败：跳过该文件（目录枚举容错口径），1.29.1 起留一行痕迹。
      console.info(`[closure-patrol] 档案 stat 失败，跳过 ${path}：${error?.message ?? error}`)
      return
    }
    if (stat.isFile()) out.push({ path, mtime: stat.mtimeMs, size: stat.size })
  }
  const walkDir = (dir, depth) => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch (error) {
      // 目录不可读（不存在/权限）：当空目录跳过，1.29.1 起留一行痕迹。
      console.info(`[closure-patrol] 会话目录枚举失败，跳过 ${dir}：${error?.message ?? error}`)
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

/**
 * 会话存档目录解析：显式配置优先；其次 $DSH_HOME/sessions；都没有时按平台回落——
 * win32 落 %USERPROFILE%\.dsh\sessions（桌面引擎主进程常不注入 DSH_HOME，2026-12-07
 * 单位机实测：显式目录存在、档案两千余份，仅因环境变量缺失导致扫描面 total=0），
 * 其他平台保持原逻辑（空串=无候选）。显式配置始终优先，环境自适应只是最后兜底。
 */
export function sessionsDirOf(cfg) {
  if (cfg.sessionsDir) return cfg.sessionsDir
  const home = typeof process.env.DSH_HOME === 'string' ? process.env.DSH_HOME.trim() : ''
  if (home) return join(home, 'sessions')
  if (process.platform === 'win32') {
    const profile = typeof process.env.USERPROFILE === 'string' ? process.env.USERPROFILE.trim() : ''
    if (profile) return join(profile, '.dsh', 'sessions')
  }
  return ''
}

/* ------------------------------------------------------------------ *
 * 状态账本（ledger）：扫描缓存 + 已注入去重，落 <记忆根>/closure-patrol.json
 * ------------------------------------------------------------------ */

/** 进程内缓存：path → { mtime, size, criteriaVersion, toolWhitelist, preset, lastTime, lastToolTurn, closureTurns:[], turns }。 */
const scanCache = new Map()
/** 进程内已注入标记：observerSessionId → Set<sessionKey>。 */
const injectedBySession = new Map()
let ledgerLoaded = false

/**
 * 缓存可用性（判据版本闸，2026-12-05 排雷）：
 * 缓存条目必须盖着与当前代码一致的判据版本号（criteriaVersion）和落盘工具
 * 白名单（toolWhitelist）——判据口径改了（如 12-05 晨把 update_state/wish 移出
 * 白名单、19:32 去时间门槛），旧判据时代写的缓存里的 closureTurns 已不能代表
 * 新口径下的判定，必须作废重扫。mtime/size 相同也照废（4c11b793 旧账教训：
 * 档案没变，缓存却还是"状态类工具也算落盘"时代的产物）。
 */
function cacheUsable(cached) {
  if (!cached || cached.mtime === undefined || cached.size === undefined) return false
  if (cached.criteriaVersion !== CLOSURE_CRITERIA.criteriaVersion) return false
  const want = CLOSURE_CRITERIA.closureTools
  const got = Array.isArray(cached.toolWhitelist) ? cached.toolWhitelist : []
  if (got.length !== want.length || want.some((t) => !got.includes(t))) return false
  return true
}

function stateFile() {
  try {
    const info = resolveRoot()
    if (info?.root) return join(info.root, 'closure-patrol.json')
  } catch (error) {
    // 记忆根不可达 → 状态退化为纯内存（1.29.1 起留一行日志，不再静默）。
    console.info(`[closure-patrol] 记忆根不可达，状态退化为纯内存：${error?.message ?? error}`)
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
        // 判据版本闸：旧判据时代的缓存条目不载入（mtime/size 没变也不复用，重扫）。
        if (entry && typeof entry === 'object' && cacheUsable(entry)) scanCache.set(path, entry)
      }
    }
    if (data?.injected && typeof data.injected === 'object') {
      for (const [sessionId, keys] of Object.entries(data.injected)) {
        if (Array.isArray(keys)) injectedBySession.set(sessionId, new Set(keys))
      }
    }
  } catch (error) {
    // 坏账本当没有，扫描会重做——1.29.1 起不再裸吞：落一行可观测日志（含原因）。
    console.info(`[closure-patrol] 账本读取失败（当无账本重扫，文件内容保留不覆盖失败原因）：${error?.message ?? error}`)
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
      `${JSON.stringify({ version: 1, savedAt: new Date().toISOString(), lastScanRun: lastScanRun, scans, injected }, null, 2)}\n`,
      'utf8',
    )
  } catch (error) {
    // 写不进去大不了重启后再注一次，无伤大雅（同 updates.writeReminded 口径）——
    // 1.29.1 起不再裸吞：落一行可观测日志（含原因），绝不弄坏对话。
    console.info(`[closure-patrol] ledger 落盘失败（状态退化为纯内存，下轮扫描会重做）：${error?.message ?? error}`)
  }
}

/* ---------------- 扫描运行账（1.29.1 可观测加固，P1-2） ----------------
 * 每轮 collectSuspects 落一行 lastScanRun 进 closure-patrol.json：扫了几份、
 * 解码成功/失败几份（失败原因计数）、匹配/注入几个、丢弃原因计数。没有它就
 * 分不清"没加载 hook"和"扫了但候选被丢"——1.29.0 家里机排障（解码缺陷把
 * 候选全饿死、账面却一片空白）的直接教训。 */
/** 进程内最近一次扫描运行摘要（随 saveLedger 落盘）。 */
let lastScanRun = null

/**
 * 记录一次扫描运行摘要（纯内存写，落盘由 saveLedger 统一）。
 * @param {{ total: number, decodeOk: number, decodeFailed: number, failedReasons: Object<string,number>,
 *           matched: number, injected: number, dropped: Object<string,number>, criteriaVersion: number,
 *           criteriaBumped?: boolean, startedAt?: number }} run 扫描运行计数
 */
export function recordScanRun(run) {
  if (!run || typeof run !== 'object') return
  lastScanRun = { ...run, at: new Date().toISOString() }
  // 扫描循环里的 saveLedger 都发生在本函数之前（逐档案缓存落盘）——运行账必须
  // 自己补一次落盘，否则账本文件里的 lastScanRun 恒 null（1.29.1 实测教训）。
  saveLedger()
}

/** 注入计数并入最近一次扫描运行账（A 腿首轮注入 / proactive 代投回填；无运行账时静默）。 */
function noteScanRunInjected(count) {
  if (lastScanRun && count > 0) {
    lastScanRun.injected = (lastScanRun.injected ?? 0) + count
  }
}

/** 测试钩子：清空全部内存态。opts.reloadLedger=true 时把 ledgerLoaded 拨回 false，
 * 强制下一次 loadLedger 从盘上重载账本（供判据版本闸的注入式测试用——
 * 测试沙盘里 stateFile 指向临时记忆根，重载安全；生产代码绝不调本钩子）。 */
export function __resetForTest(opts = {}) {
  scanCache.clear()
  injectedBySession.clear()
  resurrectionSentAt.clear()
  lastProactiveAt = 0
  lastScanRun = null
  ledgerLoaded = opts?.reloadLedger === true ? false : true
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
  // 交互量门槛：minTurns=0（默认，2026-12-05 李浩口径"只要不是当前会话都巡查"）时
  // lastTurn < 0 恒假、永不触发=不设下限；显式配正数即恢复旧门槛行为。
  if (lastTurn < Math.max(0, cfg.minTurns ?? 0)) {
    return { closed: true, reason: `总轮数 ${lastTurn} 低于巡查门槛 ${cfg.minTurns}，不巡查` }
  }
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
    reason: `尾部 ${cfg.tailTurns} 轮无落盘动作（remember / memory_organize / precompact_run），距最后活动约 ${idle >= 10 ? Math.round(idle) : idle.toFixed(1)} 小时`,
    idleHours: idle,
  }
}

/**
 * 待巡查行渲染（纯函数）。
 * 入选口径：未收口（judge.closed=false）即可入选。idleHours=0（默认，
 * 2026-12-05 李浩口径）=不设时间门槛，活跃中的会话也列——只要尾部没落盘。
 * 显式配正数恢复旧阈值行为；读不到活动时间（idleHours=null）的不报——
 * 证据不足宁可漏报不误报。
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
        (cfg.idleHours <= 0 || item.judge.idleHours >= cfg.idleHours),
    )
    .sort((a, b) => (b.lastTime ?? 0) - (a.lastTime ?? 0))
  if (suspects.length === 0) return ''
  const fmt = (ms) => {
    const d = new Date(ms)
    const pad = (n) => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
  }
  const lines = suspects.slice(0, cfg.maxListed).map((item) => {
    // 展示名口径（2026-12-05 李浩反馈"光报短 ID 没法核对找没找对"）：
    // 中文名优先——有会话标题用标题；无题取首条用户消息前 24 字；都没有才裸短 ID。
    // 形状：中文名（短ID）；无中文名退化为裸短 ID。
    const display = item.title?.trim() || item.firstUserText?.trim() || ''
    const shortId = shortSessionId(item.sessionId)
    const label = display ? `「${display}」（${shortId}）` : shortId
    const pieces = [`会话 ${label}`]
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
 * 入选口径（2026-12-05 李浩 19:32 定）：preset 在名单内 + 未收口（judge.closed=false）
 * 即入选。idleHours=0（默认）=不设时间门槛，活跃中的也列；读不到活动时间
 * （idleHours=null）的不报——证据不足宁可漏报不误报。
 * 当前会话绝不进名单（selfSessionId 严格排除，A/B 两腿共用本函数）。
 * @param selfSessionId 当前会话 id（排除自己）
 * @param cfg 合并后的配置
 * @param nowMs 当前时刻
 * @returns [{ sessionId, path, preset, lastTime, title, judge }]（按最后活动新→旧）
 */
export function collectSuspects(selfSessionId, cfg, nowMs) {
  loadLedger()
  if (cfg.enabled === false) return []
  const startedAt = Date.now()
  const run = {
    // criteriaBumped=true 标记"本次扫描全量重扫"（版本闸作废旧缓存的首次运行），
    // 供账本读者区分常态增量与修复后的强制重扫。
    criteriaVersion: CLOSURE_CRITERIA.criteriaVersion,
    criteriaBumped: false,
    total: 0,
    cacheHits: 0,
    decodeOk: 0,
    decodeFailed: 0,
    failedReasons: {},
    matched: 0,
    injected: 0,
    malformedRows: 0,
    dropped: {},
  }
  const drop = (reason) => {
    run.dropped[reason] = (run.dropped[reason] ?? 0) + 1
  }
  const results = []
  const seen = new Set()
  const pushScan = (key, scan) => {
    if (!scan || !scan.preset || !cfg.presetNames.includes(scan.preset)) {
      if (scan && scan.preset) drop(`preset:${scan.preset}`)
      else if (scan) drop('no-preset')
      return
    }
    // 子代理护栏（引擎不存 subagent 档案，此为纵深防御）：头行 origin==='subagent' 的档案永不巡查/投递。
    if (scan.origin === 'subagent') {
      drop('subagent')
      return
    }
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
    if (!sessionId) {
      drop('no-session-id')
      return
    }
    if (seen.has(sessionId) || sessionId === selfSessionId) {
      drop(sessionId === selfSessionId ? 'self' : 'duplicate')
      return
    }
    if (isExcluded(sessionId, cfg)) {
      drop('excluded')
      return
    }
    seen.add(sessionId)
    const judge = judgeClosure(scan, cfg, nowMs)
    if (judge.closed) {
      drop(judge.reason?.startsWith('档案里读不到') ? 'unreadable' : judge.reason?.startsWith('总轮数') ? 'min-turns' : 'closed')
      return
    }
    // idleHours=0 = 不设时间门槛，直接放行；null（读不到时间）仍拦（证据不足不报）。
    if (judge.idleHours === null || (cfg.idleHours > 0 && judge.idleHours < cfg.idleHours)) {
      drop('unreadable')
      return
    }
    run.matched += 1
    results.push({
      sessionId,
      path: key,
      preset: scan.preset,
      lastTime: scan.lastTime ?? null,
      title: scan.title ?? null,
      firstUserText: scan.firstUserText ?? null,
      judge,
    })
  }

  // ① 档案目录：每份档案 mtime/size 没变就用缓存，变过才重扫。
  const dir = sessionsDirOf(cfg)
  if (dir) {
    const files = listArchiveFiles(dir).slice(0, cfg.maxArchiveScan)
    for (const file of files) {
      run.total += 1
      const cached = scanCache.get(file.path)
      if (cacheUsable(cached) && cached.mtime === file.mtime && cached.size === file.size) {
        run.cacheHits += 1
        pushScan(file.path, { ...cached, closureTurns: new Set(cached.closureTurns ?? []) })
        continue
      }
      const scan = scanArchiveFile(file.path, cfg)
      if (scan?.error) {
        // P0-4 治理：解码/读档失败不再静默——一行日志（带原因）+ 账本计数，档案跳过不挡对话。
        run.decodeFailed += 1
        const reason = scan.error.split(':')[0] || 'unknown'
        run.failedReasons[reason] = (run.failedReasons[reason] ?? 0) + 1
        console.info(`[closure-patrol] 档案扫描失败，跳过 ${file.path}：${scan.error}`)
        continue
      }
      run.decodeOk += 1
      if (scan.malformedRows > 0) {
        run.malformedRows = (run.malformedRows ?? 0) + scan.malformedRows
      }
      if (scan) {
        scanCache.set(file.path, {
          mtime: file.mtime,
          size: file.size,
          criteriaVersion: CLOSURE_CRITERIA.criteriaVersion,
          toolWhitelist: [...cfg.closureTools],
          preset: scan.preset,
          origin: scan.origin,
          title: scan.title,
          firstUserText: scan.firstUserText ?? null,
          lastTime: scan.lastTime,
          lastToolTurn: scan.lastToolTurn,
          closureTurns: [...scan.closureTurns],
          turns: scan.turns,
          frames: scan.frames,
          malformedRows: scan.malformedRows,
        })
        saveLedger()
      }
      pushScan(file.path, scan)
    }
  }
  // ② 缓存版本闸首次运行标记：首个目录档案既无可用缓存（全量重扫）时置位。
  if (run.total > 0 && run.cacheHits === 0 && run.decodeOk + run.decodeFailed === run.total) {
    run.criteriaBumped = true
  }
  run.durationMs = Date.now() - startedAt
  recordScanRun(run)
  if (run.decodeFailed > 0 || run.matched > 0) {
    console.info(
      `[closure-patrol] 扫描完成：档案 ${run.total}（缓存 ${run.cacheHits}/解码 ${run.decodeOk}/失败 ${run.decodeFailed}），候选 ${run.matched}，丢弃 ${JSON.stringify(run.dropped)}${run.decodeFailed ? `，失败原因 ${JSON.stringify(run.failedReasons)}` : ''}`,
    )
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
  // 注入计数先入运行账、再盖注入去重章——账本落盘（markInjected→saveLedger）才能带上 injected。
  noteScanRunInjected(Math.min(suspects.length, cfg.maxListed))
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

/** B 腿救生索冷却：上次补收口提醒距今不足该时长不再重复投（默认 24 小时）。 */
const RESURRECTION_COOLDOWN_MS = 24 * HOUR_MS
/** 进程内 B 腿最近提醒时刻（救生索冷却用；重启后回落 0=冷却重新起算，漏一拍无伤）。 */
const resurrectionSentAt = new Map()

/**
 * B 腿判定：本会话自身是否"疑似未收口 + 空闲超阈值"。
 * 依据 = 自我记账（本 preset 作用域 session/event 里的 tool/call）优先，
 * 没有记账时回落档案扫描（sessionsDir 下按会话 id 找档案）。
 * 去重口径（2026-12-05 晚改）：24 小时冷却而非永久一次——李浩救生索定案
 * "投过没收口照旧再投"，隔天复活仍会再收到补收口提醒。
 * @returns 注入文本（无需补收口时为空串）。
 */
export function buildResurrectionNotice(selfSessionId, cfg, nowMs, evidence) {
  if (!selfSessionId || cfg.enabled === false || cfg.resurrection === false) return ''
  loadLedger()
  const already = injectedBySession.get(selfSessionId)
  if (already?.has('resurrection')) {
    // 救生索冷却：上次提醒在 24 小时内不重复投；过期即再投（投过未收口照旧再投）。
    const last = resurrectionSentAt.get(selfSessionId) ?? 0
    if (last > 0 && nowMs - last < RESURRECTION_COOLDOWN_MS) return ''
  }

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
  // 空闲读不到 → 证据不足不报；idleHours=0（默认）=不设时间门槛，活跃会话也提醒补收口。
  if (judge.idleHours === null || (cfg.idleHours > 0 && judge.idleHours < cfg.idleHours)) return ''
  const text = deliveryTemplate(judge)
  markInjected(selfSessionId, 'resurrection')
  resurrectionSentAt.set(selfSessionId, nowMs)
  return text
}

/* ------------------------------------------------------------------ *
 * B 腿进阶（proactive，默认开——2026-12-05 晚救生索口径，yml 显式 true）：主动投递标准投递件
 * ------------------------------------------------------------------ */

/** 进程内最近一次主动投递时刻（间隔护栏状态；重启即忘——间隔是软护栏，漏一拍无伤）。 */
let lastProactiveAt = 0

/**
 * 投递护栏判定（纯函数，可单测）：
 * @param scan 目标会话扫描结果（scanArchiveFile 的返回）
 * @param cfg 合并后的配置
 * @param nowMs 当前时刻
 * @param lastSentMs 上一次主动投递时刻（0=本批尚未投过）
 * @returns null=放行；字符串=拦截原因（不投）。
 */
export function proactiveGuard(scan, cfg, nowMs, lastSentMs = 0) {
  if (!scan) return '无扫描结果（档案缺失或不可读）'
  if (scan.origin === 'subagent') return '子代理会话不投'
  if (scan.lastTime != null && nowMs - scan.lastTime < Math.max(0, cfg.activeGuardMinutes ?? 0) * 60 * 1000) {
    return `目标 ${cfg.activeGuardMinutes} 分钟内活跃（正在进行），不投`
  }
  const interval = Math.max(0, cfg.proactiveIntervalMinutes ?? 0) * 60 * 1000
  if (lastSentMs && nowMs - lastSentMs < interval) {
    return `距上次投递不足 ${cfg.proactiveIntervalMinutes} 分钟间隔，防抢写记忆库，跳过`
  }
  return null
}

/**
 * 投递到目标会话（2026-12-05 按引擎源码核实版）。
 * 通道①agents 激活：ctx.agents 只挂运行时会话，直接 get 拿不到沉睡会话——
 *   按引擎 openSession(resume=true) 的落法走 ctx.waterfall('schedule/resolve-agent',
 *   sessionId, () => ctx.agents.get(sessionId))：运行中直接命中；沉睡未归档会话
 *   由引擎 schedule 服务经 openSession 从存档唤醒（不拦未归档闲置会话；
 *   归档与 subagent 在引擎侧另有关卡）。无宿主注入时回落 agents.get（不唤醒）。
 * 投递用 agent.followup(createUserMessage(...))（宿主只收 UserMessage，无系统身份
 * 注入 API——同 feishu/weixin 通道先例），身份靠投递件文本里的〔投递件·非李浩本人输入〕
 * 头行自标注。消息进 inbox 后 agent.whenIdle() 等收尾，唤醒的会话由宿主存档回收。
 * @returns true=已投递；false=未投（不抛——投递失败绝不弄坏巡查方会话）。
 */
export async function deliverToSession(ctx, sessionId, text) {
  try {
    let agent = null
    const resolve = ctx.get('agents')
    if (typeof ctx.waterfall === 'function' && resolve) {
      // 复刻 dsh-schedule.activate：激活链上没有别的监听者时走 fallback（不越权）。
      agent = await ctx.waterfall('schedule/resolve-agent', sessionId, () => resolve.get(sessionId))
    } else {
      agent = resolve?.get(sessionId) ?? null
    }
    if (!agent) return false
    let createUserMessage = null
    try {
      ;({ createUserMessage } = await import('@deepseek-ai/dsh-llm'))
    } catch (error) {
      // 宿主包不可解析（测试/瘦身环境）→ 就地构造同形状消息（role/user + text 块），
      // followup 的入参形状与宿主 createUserMessage 产物一致（role/content/id）。
      console.info(`[closure-patrol] @deepseek-ai/dsh-llm 加载失败，投递消息就地构造（测试/瘦身环境预期内）：${error?.message ?? error}`)
      createUserMessage = ({ content, source }) => ({ id: `msg-${Date.now().toString(36)}`, role: 'user', content, source })
    }
    agent.followup(
      createUserMessage({
        content: [{ type: 'text', text }],
        // 坑 #65：source 里不得出现 undefined；{kind:'user'} 与宿主自建用户消息同款。
        source: { kind: 'user' },
      }),
    )
    if (typeof agent.whenIdle === 'function') {
      // 等这条投递跑完一轮（存档落定），不悬空。失败不重试——下轮巡查兜底。
      await agent.whenIdle().catch((error) => {
        console.info(`[closure-patrol] 投递后 whenIdle 等待失败（下轮巡查兜底）：${error?.message ?? error}`)
      })
    }
    return true
  } catch (error) {
    // 投递失败绝不弄坏巡查方会话——1.29.1 起留痕：一行日志（含原因）。
    console.info(`[closure-patrol] 投递 ${sessionId} 失败（未运行且不可唤醒，或引擎侧拒绝）：${error?.message ?? error}`)
    return false
  }
}

/**
 * 主动投递编排（cfg.proactive 默认开，2026-12-05 晚救生索口径；开关关=本函数恒返回零投递）。
 * 对 collectSuspects 名单逐个过护栏（proactiveGuard）→ deliverToSession。
 * 归档会话引擎侧会拒绝（schedule/target-archived / openSession 失败），
 * deliverToSession 静默放弃——护栏与引擎关卡双重写死。
 * @param ctx 预设作用域上下文
 * @param selfSessionId 当前会话 id（排除自己）
 * @param cfg 合并后的配置
 * @param nowMs 当前时刻
 * @returns { delivered: string[], skipped: [{ sessionId, reason }] }
 */
export async function runProactivePatrol(ctx, selfSessionId, cfg, nowMs) {
  if (cfg.enabled === false || cfg.proactive !== true) return { delivered: [], skipped: [] }
  const suspects = collectSuspects(selfSessionId, cfg, nowMs)
  const delivered = []
  const skipped = []
  let lastSentMs = lastProactiveAt
  for (const suspect of suspects) {
    const veto = proactiveGuard(
      { origin: suspect.origin ?? null, lastTime: suspect.lastTime },
      cfg,
      nowMs,
      lastSentMs,
    )
    if (veto) {
      skipped.push({ sessionId: suspect.sessionId, reason: veto })
      continue
    }
    const text = deliveryTemplate(suspect.judge)
    const sent = await deliverToSession(ctx, suspect.sessionId, text)
    if (sent) {
      delivered.push(suspect.sessionId)
      lastSentMs = Date.now()
      lastProactiveAt = lastSentMs
    } else {
      skipped.push({ sessionId: suspect.sessionId, reason: '投递未成功（未运行且不可唤醒，或引擎侧拒绝）' })
    }
  }
  noteScanRunInjected(delivered.length)
  return { delivered, skipped }
}

/**
 * 主动投递文案（与 B 腿复活件同一标准投递件模板；保留导出兼容既有测试与调用方）。
 */
export function renderProactiveNotice(cfg, judge) {
  return deliveryTemplate(judge)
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

  // 主动投递（默认开，2026-12-05 晚救生索口径）：挂在 pre-step 之外的独立 effect 里，投递失败不连坐首轮注入。
  if (cfg.proactive === true) {
    ctx.effect(
      () =>
        ctx.on(
          'agent/pre-step',
          async ({ agent, step, signal }, next) => {
            const decision = await next()
            if (!decision || decision.kind === 'reject' || signal?.aborted) return decision
            try {
              const sessionId = agent?.session?.id ?? agent?.id
              if (!sessionId || step !== 1) return decision
              await runProactivePatrol(ctx, sessionId, cfg, Date.now())
            } catch (error) {
              // 投递失败绝不弄坏对话——1.29.1 起留痕（含原因）。
              console.info(`[closure-patrol] proactive 巡查编排异常（不影响本轮对话）：${error?.message ?? error}`)
            }
            return decision
          },
          { prepend: true },
        ),
      'aiyayi-closure-patrol.proactive()',
    )
  }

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
          } catch (error) {
            // 巡查失败绝不弄坏对话——1.29.1 起留痕（含原因），不再与"没加载"难区分。
            console.info(`[closure-patrol] 首轮巡查编排异常（不影响本轮对话）：${error?.message ?? error}`)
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
