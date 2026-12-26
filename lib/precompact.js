/**
 * aiyayi-precompact — 压缩前沉淀检查层（"先保知识，再清流水"）。
 *
 * 设计目标（见 docs/设计方案-压缩前沉淀机制.md）：
 *   在 dsh-compaction-basic 真正动手压缩**之前**，检查当前会话有没有
 *   "值得沉淀但还没落盘"的内容（任务闭环 / 关键结论 / 可量化数据 / 新经验），
 *   先写成 经验文档（docs/）+ 记忆（memories/ 分类档案）+ 更新索引，
 *   让后面的压缩只负责清理流水。摘要变成"指向落盘位置的索引"，而非裸内容。
 *
 * 本模块**不重写 dsh-compaction-basic**：只补"压缩前"一环，不碰 DSH 压缩器核心。
 * 沉淀失败**绝不阻塞主流程**——与 feishu/weixin"加载失败只禁用不炸"同一思路：
 * 一切动作包 try/catch，出问题只记 warn 并跳过，压缩照常跑。
 *
 * 触发时机：
 *   时机 A（接近阈值）：agent/pre-step 钩子里量一次 token，当上下文估算量到达
 *     `ratio × thresholdTokens`（默认 0.7）时，对当前会话做一次沉淀检查（每会话
 *      一次）。thresholdTokens 复刻 dsh-compaction-basic 的公式：
 *       floor(min(contextWindow×thresholdRatio, (contextWindow−reservedCompletionTokens)−headroomTokens))
 *   时机 B（会话收尾）：显式工具入口 `precompact_run`，收尾流程 / 本体随时可调。
 *
 * 判断"值得沉淀"：落到阿依娅伊已有行为铁律的启发式（任务闭环 / 关键结论 /
 *   可量化数据 / 新经验），可配置 keyword 与开关。
 *
 * 沉淀动作（可注入路径，不硬编码）：
 *   1 写经验文档 → docsDir（默认 = 记忆根下 docs/，可配置）
 *   2 写记忆   → memories/<分类>/…（默认 事情/经验，可配置）
 *   3 索引 → 默认**不动** index.md（1.10.0 索引口径定稿：索引只收
 *               "- 分类路径"的分类行，"分类: 标题 → 文档路径"这类指向属内容，
 *               留在条目正文里；显式 updateIndex: true 才登记分类行，带去重）
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { ensureRootDir, treeDir } from './home.js'
import { registerCategoryInIndex } from './index.js'
import { registerOwnTool } from './own-tools.js'

/** Loader 身份。 */
export const name = 'aiyayi-precompact'

/** 需要的服务：注册工具要 tools；量测/取模型走 ctx.get 防御式拿，不放进 inject（缺了也不炸）。 */
export const inject = ['tools']

/** 记忆索引标记（与 lib/index.js 同口径）。 */
const INDEX_BEGIN = '<!-- 索引 -->'
const INDEX_END = '<!-- /索引 -->'

/** index.md 顶部的说明注释（与 lib/index.js 的 INDEX_HEADER 同口径；建文件时写一次）。 */
const INDEX_FILE_NOTE =
  '<!-- 记忆索引：整个文件就是索引，一句话一条，只列二级分类；由 memory_organize 的 index 动作维护，precompact 沉淀往这里追加。 -->'

/**
 * PA1（2026-12-07 第二轮）：assistant 独白/思考链腔开头词表。
 * 首行 trim 后以其中任一开头即判独白（见 isMonologueText）。
 * 判据出处：12-06 四条污染条目的正文全是"让我理一下…/等等——…/I should…"
 * 形态的模型自言自语——collectRecentContent 当时对 assistant 全收不过滤，
 * 思考链天然全是"结论/判断/验证/数据"高分词，judgeSettle 拦不住，必须进源头拦。
 * 各设备可按自己模型的腔调在 cordis.patch.yml 覆盖 monologueOpeners（大小写敏感）。
 */
const MONOLOGUE_OPENERS_DEFAULT = [
  '让我', '等下', '等等', '我先', '我再想想', '我该怎么', '我想想',
  'Let me', 'I should', 'I need to', 'Now —', 'Now,', 'Okay,', 'Okay ', 'Hmm', 'Wait,', 'Alright,', 'So —',
]

/** PA1：独白标记（思考链里的推断标签），出现 ≥2 处即判独白（标记密度判据）。 */
const MONOLOGUE_MARKERS = ['【推断】', '【强推断】']

/** 默认配置。全部可被 cordis.patch.yml 的 config 覆盖。 */
const DEFAULT_CONFIG = {
  // 时机A提前量：上下文估算量 ≥ ratio×thresholdTokens 时触发沉淀检查（设计文档 0.7×阈值）。
  ratio: 0.7,
  // 复刻 preset-aiyayi 里 compaction 的阈值参数（见 cordis.patch.yml L335-356）。
  thresholdRatio: 0.8,
  headroomTokens: 32768,
  // 触发A每会话最多跑一次（防每步都做）。
  maxPerSession: 1,
  // 太小（估算 token 低于这个绝对下限）时直接跳过模型信息解析（省一次网络调用）。
  minTokensBeforeCheck: 20000,
  // 模型 contextWindow 信息的进程内缓存时长（resolveModelInfo 是网络调用，别每步都打）。
  modelInfoTTL: 5 * 60 * 1000,
  // 时机A自动抓取的"最近几条会话消息"作为候选材料。
  scanTailMessages: 12,
  // 沉淀动作路径：docsDir=null → 记忆根/docs（可注入）；memoryPath 默认归档分类。
  docsDir: null,
  memoryPath: '事情/经验',
  rememberKind: '事情',
  // 索引开关（1.10.0 起**默认 false**）：索引口径定稿后，index.md 只收
  // "- 分类路径"的分类行，"分类: 标题 → docs/…" 这类文档指向属内容、禁止进索引
  // （它们本来就在条目正文里）。显式传 true 才往索引登记分类行（带去重）。
  updateIndex: false,
  // 判断规则的开关与关键字（行为铁律的启发式落地）。
  rules: {
    minLength: 40,
    taskClosure: ['闭环', '完成', '搞定', '已实现', '达成', '结论', '验收', '解决', '实现了', '完成了', '落地', '收尾'],
    keyConclusion: ['结论', '决定', '判断', '取舍', '关键', '所以', '据此', '原因', '由此'],
    quantifiable: /\d+(\.\d+)?\s*(%|％|GB|MB|KB|TB|token|条|个|项|位|版|v\d+|ms|秒|分钟|小时|天|版本)/i,
    newExperience: ['踩坑', '踩过', '坑', '经验', '教训', '实测', '验证', '新方法', '注意', '记住', '备忘', '值得', '启发'],
  },
  // PA1（2026-12-07 第二轮）：独白开头词表，null=用内置正典 MONOLOGUE_OPENERS_DEFAULT；
  // 数组=整体覆盖（各设备按模型腔调补特征）；空数组=关闭开头腔检测。
  monologueOpeners: null,
  // PA4（2026-12-07 第二轮）：auto 触发（trigger==='A'）落草稿区：docs/ 草稿 +
  // memories/<draftPath> pending 登记条（标"待本体复核"），本体下轮确认后转正；
  // false=沿用旧行为直落正式档案。显式（force / 工具调用）不受影响。
  autoDraft: true,
  // PA4：草稿登记条落哪个分类档案（pending 区）。
  draftMemoryPath: '事情/precompact待复核',
  // PA4：auto 沉淀的 memoryPath 不再默认公共档案（事情/经验）；显式调用不带
  // memoryPath 时才用它。转正（confirm）走显式调用、自带 memoryPath，不受此影响。
  autoMemoryPath: '事情/precompact-auto',
}

/**
 * 扁平化消息 content 块为文本（兼容 [{type:'text',text}] 数组）。
 */
function extractText(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((block) => (typeof block?.text === 'string' ? block.text : ''))
      .join('\n')
  }
  return ''
}

/** 时间戳：`YYYY-MM-DD HH:MM`。 */
function stamp() {
  const now = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`
}

/** 文件名时间戳：`YYYYMMDD-HHMM`。 */
function stampCompact() {
  return stamp().replace(/[-: ]/g, '').slice(0, 12)
}

/** 从标题/内容里派生一个文件名安全的 slug（保留中文/字母数字，去掉非法字符）。 */
export function slugify(text) {
  const s = String(text ?? '').trim()
  const safe = s
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
  return safe || 'sediment'
}

/**
 * 在 40 字上限内优先在句末/语义边界收口，避免半句标题文件名（2026-12-26）。
 * 先找靠近上限（≥ 60%）的句末标点（。！？!?），再找逗号/分号/空格等次级边界，
 * 都找不到才硬截 40 字；截完清掉尾部悬空标点与连接词/助词残片。
 * 超长输入若截断后本身已到 40 字上限、却停在半句（末尾是无标点残片），
 * 再退到上限内最靠后的句末标点，避免「……已经把」这种半句文件名。
 */
const TITLE_DANGLING = '[的地得和与并及或把被让向从在为是了着过而并但就才还也又很太更最之其这那]'
function clipTitle(text, limit = 40) {
  const s = String(text ?? '').trim()
  if (s.length <= limit) return s.replace(/[。！？；，：、.!?;,]+$/, '').trim() || s
  const window = s.slice(0, limit)
  const minPos = Math.ceil(limit * 0.6)
  let cut = -1
  for (let i = window.length - 1; i >= minPos - 1; i -= 1) {
    if ('。！？!?'.includes(window[i])) { cut = i + 1; break }
  }
  if (cut < 0) {
    for (let i = window.length - 1; i >= minPos - 1; i -= 1) {
      const ch = window[i]
      if ('；，：、;,'.includes(ch) || /\s/.test(ch)) {
        if (!new RegExp(`${TITLE_DANGLING}$`).test(window.slice(0, i).trim())) {
          cut = i + 1
          break
        }
      }
    }
  }
  if (cut < 0) cut = limit
  let result = window.slice(0, cut)
    .replace(/[\s。！？；，：、.!?;,]+$/, '')
    .replace(new RegExp(`(?:${TITLE_DANGLING})+$`), '')
    .trim()
  if (cut === window.length && s.length > limit && !/[。！？；，：、.!?;,]$/.test(window)) {
    // 硬截后恰好满 40 字、却停在半句：退到上限内最靠后的句末标点
    for (let i = limit - 1; i >= minPos - 1; i -= 1) {
      if ('。！？!?'.includes(window[i])) {
        result = window.slice(0, i).replace(/[\s。！？；，：、.!?;,]+$/, '').trim()
        break
      }
    }
  }
  return result || window.trim()
}

/** 取文档标题：显式 title > 内容首行 > 内容前 N 字。 */
export function deriveTitle(content, explicit) {
  if (typeof explicit === 'string' && explicit.trim()) return explicit.trim()
  const text = String(content ?? '').trim()
  const firstLine = text.split(/\r?\n/)[0]?.trim() ?? ''
  if (firstLine) return clipTitle(firstLine, 40)
  return clipTitle(text, 40) || '沉淀记录'
}

/** 分类路径 → 安全文件路径（护栏 32 级，禁路径穿越，与 lib/index.js MAX_DEPTH 同口径；2026-12-19 记忆结构优化一期放宽）。 */
function normalizePath(input) {
  const raw = String(input ?? '').trim()
  if (raw.length === 0) throw new Error('记忆分类 path 不能为空')
  const segments = raw.split(/[\\/]+/).filter((segment) => segment.length > 0)
  if (segments.length === 0 || segments.length > 32) {
    throw new Error(`分类深度超过护栏 32 级，收到 "${raw}"`)
  }
  for (const segment of segments) {
    if (segment === '.' || segment === '..' || /[<>:"|?*\x00-\x1f]/.test(segment)) {
      throw new Error(`分类名不合法："${segment}"`)
    }
  }
  return `${segments.join('/')}.md`
}

/* ------------------------------------------------------------------ *
 * 判断"哪些值得沉淀"（行为铁律的启发式，可配置）
 * ------------------------------------------------------------------ */

/**
 * 对一段内容做"是否值得沉淀"的启发式判断。
 * @param {string} content 候选材料
 * @param {object} cfg 合并后的配置
 * @returns {{worth:boolean, score:number, reasons:string[]}}
 */
export function judgeSettle(content, cfg) {
  const rules = cfg?.rules ?? DEFAULT_CONFIG.rules
  const text = String(content ?? '').trim()
  const reasons = []
  let score = 0
  if (text.length >= (rules.minLength ?? 40)) {
    score += 1
    reasons.push('有实质内容')
  }
  const hasAny = (words) => (words ?? []).some((w) => text.includes(w))
  if (hasAny(rules.taskClosure)) {
    score += 1
    reasons.push('像有任务闭环')
  }
  if (hasAny(rules.keyConclusion)) {
    score += 1
    reasons.push('含关键结论/决定')
  }
  if (rules.quantifiable instanceof RegExp && rules.quantifiable.test(text)) {
    score += 1
    reasons.push('含可量化数据')
  }
  if (hasAny(rules.newExperience)) {
    score += 1
    reasons.push('含新经验/踩坑')
  }
  const worth = score >= 2
  return { worth, score, reasons }
}

/* ------------------------------------------------------------------ *
 * 真实对话 vs 系统注入的甄别（1.6.1 批B 修复）
 *
 * 背景（实测确诊的三层 bug 之一）：时机A抓"尾部 12 条 surface 节点"当候选材料，
 * 但系统注入节点（persona/核心记忆/MNEMON/presence 的 [时间]/[重逢]/[闹钟]/[状态]/
 * [记忆]、updates、time-context、skill-catalog…）每步都追加在 surface 尾部——
 * 抓到的永远是注入文本，judgeSettle 误判 worth 后就把系统提示沉淀成"经验文档"
 * （记忆库里 You-are-an-AI-agent-* 假文档的由来）。
 *
 * 两道防线（都过才算真实对话）：
 *   A. 消息元数据（主防线）：只收 assistant 输出与 source.kind==='user' 的直发
 *      用户文本。宿主判据（asar 59643-59645）：user-role 上下文注入的
 *      source.kind 是 'time-context'/'aiyayi-presence'/'compact-checkpoint' 等，
 *      绝不冒充 'user'——"User-role context injections do not establish a
 *      user-created conversation"。
 *   B. 注入特征表（兜底防线，范式参照 lib/feishu-logic.js KNOWN_GUIDE_MARKERS，
 *      专一性优先，宁短勿泛）：拦 A 拦不住的——飞书/微信引导注入走 followup
 *      （source.kind 也是 'user'）、压缩后零宽前缀丢失的引导件、以用户身份
 *      重现的 persona 文本。
 * ------------------------------------------------------------------ */

/** 首行以这些串开头 = 注入节点（presence 快照首行是 [时间]，toolkit/updates 快照同理）。 */
const INJECTED_NODE_LINE_PREFIXES = [
  'You are an AI agent', // persona/系统提示开头（垃圾假"经验文档"的直接元凶）
  '[时间]', // presence 每轮时钟行（快照首行，_sections.join 后居首）
  '[重逢]', // presence 重逢快照
  '[闹钟]', // presence 闹钟巡检
  '[闹钟·异常]', // presence 闹钟异常行（与 [闹钟] 分列，前缀比对不吞中间插字）
  '[状态]', // presence 体检单
  '[记忆]', // presence 记忆位置行
  '[手册·飞书]', // manuals 飞书手册注入（1.8.0，防沉淀假经验文档）
  '[手册·微信]', // manuals 微信手册注入（1.8.0）
]

/** 正文包含这些串 = 注入节点。MNEMON 是宿主级运行时记忆快照的特征词；身份标签防引导件。 */
const INJECTED_NODE_KEYWORDS = ['MNEMON', '〔系统提示·非用户发言〕']

/** 文本首行（trim 后）。 */
function firstLineOf(text) {
  return String(text ?? '').split(/\r?\n/)[0]?.trim() ?? ''
}

/**
 * 兜底判定：这段文本是（或像）系统注入文本吗？
 * 首行命中特征前缀，或正文包含特征词，都算。空文本不算。
 */
export function isInjectedNodeText(text) {
  const t = String(text ?? '')
  if (!t.trim()) return false
  if (INJECTED_NODE_LINE_PREFIXES.some((prefix) => firstLineOf(t).startsWith(prefix))) return true
  return INJECTED_NODE_KEYWORDS.some((keyword) => t.includes(keyword))
}

/* ------------------------------------------------------------------ *
 * PA1（2026-12-07 第二轮）：assistant 思考链/独白检测
 *
 * 病根：12-06 四条污染条目全是 assistant 思考链原文——collectRecentContent
 * 对 role==='assistant' 全收不过滤（isRealConversationMessage 的注释"全收"），
 * 而思考链天然全是"结论/判断/验证/数据"高分词，judgeSettle 对它完全无效。
 * 拦截必须在入库候选之前（第一道真闸门），判据三件（命名对齐需求 PA1-①）：
 *   ① 独白腔开头：首行命中 monologueOpeners（"让我/等等/我先/Let me/I should…"）；
 *   ② 推断标记密度：【推断】【强推断】出现 ≥2 处；
 *   ③ "无对应 user 消息的长段"由调用方（collectRecentContent）判：会话里
 *      连一条真实用户消息都没有时，assistant 长段整体不入候选（hasRealUserMessage
 *      已是触发A的前置门，这里再兜一层）。
 * 检测只跳过、绝不删数据：被跳过的 assistant 文本不进候选，user 文本照收。
 * ------------------------------------------------------------------ */

/**
 * PA1：这段 assistant 文本是思考链/独白吗？
 * @param {string} text 候选文本
 * @param {string[]|null} [openers] 独白开头词表（cfg.monologueOpeners；null=内置正典）
 * @returns {boolean}
 */
export function isMonologueText(text, openers) {
  const t = String(text ?? '')
  const trimmed = t.trim()
  if (trimmed.length === 0) return false
  const first = firstLineOf(t)
  const table = Array.isArray(openers) ? openers : MONOLOGUE_OPENERS_DEFAULT
  if (table.some((opener) => opener.length > 0 && first.startsWith(opener))) return true
  let markerCount = 0
  for (const marker of MONOLOGUE_MARKERS) {
    let idx = t.indexOf(marker)
    while (idx !== -1) {
      markerCount += 1
      idx = t.indexOf(marker, idx + marker.length)
    }
  }
  return markerCount >= 2
}

/**
 * 判一条派生消息是不是"真实对话"（1.6.1 批B 主防线）：
 *   · role==='assistant'：真实模型输出，全收；
 *   · role==='user' 且 source.kind==='user'：真人/通道转发的直发文本——
 *     再过一遍特征表（引导注入的 source.kind 也是 'user'，靠 B 防线拦）；
 *   · 其余（system/developer/tool 消息、注入快照、压缩检查点）一律不是。
 * 消息缺 source 元数据时按"不是"处理：宁可漏收，不收垃圾。
 */
export function isRealConversationMessage(msg, options = {}) {
  if (!msg || typeof msg !== 'object') return false
  if (msg.role === 'assistant') {
    // PA1（2026-12-07 第二轮）：assistant 不再全收——先过独白特征检测。
    // 12-06 四条污染全部由此进入：思考链天然全是"结论/验证/数据"高分词，
    // judgeSettle 拦不住，必须在入库候选前拦（options.monologueOpeners 缺省=内置正典）。
    if (isMonologueText(extractText(msg.content), options.monologueOpeners)) return false
    return true
  }
  if (msg.role === 'user' && msg.source?.kind === 'user') {
    return !isInjectedNodeText(extractText(msg.content))
  }
  return false
}

/* ------------------------------------------------------------------ *
 * 收集候选材料（时机A：从会话尾部抓最近几条真实对话消息）
 * ------------------------------------------------------------------ */

/**
 * 从 session 对象抓最近 count 条真实对话消息（1.6.1 批B：注入节点一律过滤），
 * 拼成候选材料。过滤后没有候选 → 返回空串（调用方走 skipped 路径，
 * 宁可跳过不沉淀垃圾）。只读、全程兜底（读不了就返回空串），绝不抛。
 *
 * PA1（2026-12-07 第二轮）：新增第三道闸门——"无对应 user 消息的长段"：
 * 会话里连一条真实用户消息都没有时，assistant 长段整体不入候选（需求 PA1-③
 * 判据；hasRealUserMessage 已是触发A前置门，这里对 collect 层再兜底）。
 * @param {object} session 会话对象
 * @param {number} [count] 抓尾部几条（缺省 DEFAULT_CONFIG.scanTailMessages）
 * @param {{monologueOpeners?: string[]|null}} [options] PA1 独白词表（透传 cfg.monologueOpeners）
 */
export function collectRecentContent(session, count, options = {}) {
  try {
    const nodes = session?.surface?.nodes ?? []
    if (nodes.length === 0) return ''
    const window = nodes.slice(-Math.max(1, count ?? DEFAULT_CONFIG.scanTailMessages))
    const parts = []
    for (const seq of window) {
      try {
        const event = session.eventAt?.(seq)
        const msg = session.deriveEventMessage?.(event)
        if (!isRealConversationMessage(msg, options)) continue
        const text = extractText(msg?.content)
        if (text && text.trim()) parts.push(text.trim())
      } catch {
        /* 单条读不了跳过 */
      }
    }
    if (parts.length > 0 && !hasRealUserMessage(session)) {
      // PA1：整窗没有真实用户消息——候选全是 assistant 自言自语，不入库。
      return ''
    }
    return parts.join('\n').trim()
  } catch {
    return ''
  }
}

/**
 * 会话里是否存在至少一条真实用户消息（1.6.1 批B 时机A前置门）：
 * 全量扫 surface（不只尾部），任何一条真实 user 直发文本即算。
 * 全程兜底：读不了就返回 false——宁可跳过，不做沉淀检查。
 */
export function hasRealUserMessage(session) {
  try {
    const nodes = session?.surface?.nodes ?? []
    for (const seq of nodes) {
      try {
        const event = session.eventAt?.(seq)
        const msg = session.deriveEventMessage?.(event)
        if (msg?.role === 'user' && msg.source?.kind === 'user' && !isInjectedNodeText(extractText(msg.content))) {
          return true
        }
      } catch {
        /* 单条读不了跳过 */
      }
    }
    return false
  } catch {
    return false
  }
}

/* ------------------------------------------------------------------ *
 * 阈值 / 触发A
 * ------------------------------------------------------------------ */

/** 路由目标（provider/model），读 session 请求头；无则返回 null。 */
function routedTarget(session) {
  const config = session?.requestHeader?.()?.config
  if (config && typeof config.provider === 'string' && config.provider.length > 0 &&
      typeof config.model === 'string' && config.model.length > 0) {
    return { provider: config.provider, model: config.model }
  }
  return null
}

/** 进程内 model-info 缓存：provider/model → {info, at}。 */
const modelInfoCache = new Map()

/**
 * 拿模型 contextWindow（带 TTL 缓存，避免每步都打 resolveModelInfo 网络调用）。
 * 失败返回 null（触发A退化为"跳过"，不影响主流程）。
 */
async function getModelInfo(llm, target, cfg) {
  const key = `${target.provider}\u0000${target.model}`
  const hit = modelInfoCache.get(key)
  if (hit && Date.now() - hit.at < (cfg.modelInfoTTL ?? DEFAULT_CONFIG.modelInfoTTL)) return hit.info
  try {
    const info = await llm.resolveModelInfo(target.provider, target.model)
    if (info) modelInfoCache.set(key, { info, at: Date.now() })
    return info ?? null
  } catch {
    return null
  }
}

/**
 * 复刻 dsh-compaction-basic 的阈值公式：
 *   thresholdTokens = floor(min(contextWindow×thresholdRatio,
 *                              (contextWindow−reservedCompletionTokens)−headroomTokens))
 * @returns {number} 阈值 token；算不出时返回 0。
 */
export function computeThresholdTokens(cfg, info, session) {
  const contextWindow = info?.context?.contextWindow
  if (!Number.isInteger(contextWindow) || contextWindow <= 0) return 0
  const thresholdRatio = cfg.thresholdRatio ?? DEFAULT_CONFIG.thresholdRatio
  const headroom = cfg.headroomTokens ?? DEFAULT_CONFIG.headroomTokens
  const reserved = session?.requestHeader?.()?.config?.maxTokens ?? info?.defaultMaxTokens ?? 0
  const messageBudget = contextWindow - reserved
  const pressureBudget = messageBudget - headroom
  if (pressureBudget <= 0) return 0
  return Math.floor(Math.min(contextWindow * thresholdRatio, pressureBudget))
}

/* ------------------------------------------------------------------ *
 * 沉淀动作：写经验文档 + 写记忆 + 更新索引
 * ------------------------------------------------------------------ */

/**
 * 在 index.md 里追加一行（插在收尾标记前；文件缺标记块则建块；全新文件先写说明注释）。幂等。
 *
 * **新语义（1.10.0 索引口径定稿）**：index.md 一个分类一行（"- 路径：一句简述"
 * 列表项），**不塞条目/文件级指向**——"事情/经验: xxx → docs/xxx.md" 属内容，
 * 禁止进索引。沉淀默认不再调用本函数（updateIndex 默认 false）；显式
 * updateIndex: true 时走 lib/index.js 的 registerCategoryInIndex（带去重，
 * 只登记"- 分类路径"裸行）。本函数保留给"无脑追加一行"的场合，调用方
 * 自己保证行内容符合索引口径。
 */
function appendIndexLine(file, line) {
  let raw = ''
  try {
    raw = readFileSync(file, 'utf8')
  } catch {
    raw = ''
  }
  let lines = raw.trim().length === 0 ? [] : raw.split(/\r?\n/)
  const endIdx = lines.findIndex((l) => l.trim() === INDEX_END)
  if (endIdx !== -1) {
    lines.splice(endIdx, 0, line)
  } else if (lines.length > 0) {
    // 文件在但没有索引块：段尾追一个完整块。
    lines.push('', INDEX_BEGIN, line, INDEX_END, '')
  } else {
    // 全新 index.md：顶部说明注释 + 一对标记行包住索引。
    lines = [INDEX_FILE_NOTE, '', INDEX_BEGIN, line, INDEX_END, '']
  }
  writeFileSync(file, `${lines.join('\n').replace(/\n+$/, '')}\n`, 'utf8')
}

/**
 * 执行沉淀：写 docs 文档 + 记忆条目 + 更新索引。
 * 所有写操作都可能抛（由调用方 runPrecompact 兜住，保证不阻塞主流程）。
 *
 * PA2（2026-12-07 第二轮）：memories/ 条目永远单行——落盘前 content 强制
 * 单行化（换行折叠为"；"），多行 content 的多行原貌只进 docs/。这是与
 * 11-27 铁律「一条记忆=一句结论+指路」的代码级联动：12-01/12-03/12-07
 * 三次人工清理清的都是多行直写带出的裸续行。超长（单行化后 >600 字）的
 * content 拒写 memories/ 长文——docs/ 落全文，条目位只登记一句提炼+指路
 * （payload.entryOverride 可由调用方给定提炼；缺省自动 distillCandidate）。
 * @returns {{docPath:string, memoryFile:string, memoryLocation:string, indexUpdated:boolean, title:string, entryCollapsed?:boolean, entryOverride?:boolean}}
 */
export function settle(ctx, cfg, payload) {
  const resolved = ensureRootDir()
  const root = resolved.root
  // docs 目录：可配置；默认 = 记忆根/docs。
  const docsDir = cfg.docsDir ? resolve(cfg.docsDir) : join(root, 'docs')
  mkdirSync(docsDir, { recursive: true })

  const content = String(payload.content ?? '').trim()
  if (!content) throw new Error('沉淀内容为空，跳过')
  const title = deriveTitle(content, payload.title)
  const slug = slugify(title)
  const now = stamp()
  const filename = `${stampCompact()}-${slug}.md`
  const docPath = join(docsDir, filename)

  const kind = payload.kind || cfg.rememberKind || '事情'
  const trigger = payload.trigger || 'manual'
  const reason = payload.reason || ''

  // 1) 写经验文档（多行原貌只在这里，docs/ 不受单行化约束）。
  const docBody = [
    `# ${title}`,
    '',
    `- 时间：${now}`,
    `- 触发：${trigger}`,
    `- 类型：${kind}`,
    reason ? `- 原因：${reason}` : '',
    '',
    '---',
    '',
    content,
    '',
  ]
    .filter((line) => line !== '')
    .join('\n')
  writeFileSync(docPath, `${docBody}\n`, 'utf8')

  // 2) 写记忆（memories/<分类>/…，一条"结论 + 指向文档"）。
  //    PA2：条目正文强制单行化（换行折叠为"；"）；超长（>600 字）时条目位
  //    只落一句提炼+指路，全文留在 docs/（11-27 铁律的代码级联动）。
  const memoryPath = payload.memoryPath || cfg.memoryPath || DEFAULT_CONFIG.memoryPath
  const memoryFile = join(treeDir(), normalizePath(memoryPath))
  mkdirSync(dirname(memoryFile), { recursive: true })
  const relDoc = `docs/${filename}`
  const single = singleLineContent(content)
  let entryText = single
  let entryOverride = false
  if (typeof payload.entryOverride === 'string' && payload.entryOverride.trim().length > 0) {
    entryText = singleLineContent(payload.entryOverride)
    entryOverride = true
  } else if (single.length > MEMORY_ENTRY_MAX_CHARS) {
    entryText = singleLineContent(distillCandidate(content))
    entryOverride = true
  }
  appendFileSync(memoryFile, `- [${now}] ${entryText}（详见 ${relDoc}）\n`, 'utf8')

  // 3) 索引：默认**不动** index.md（1.10.0 口径：文档指向留在条目正文，索引只收分类行）。
  //    显式 updateIndex: true 时登记一条"- <分类路径>"裸行（带去重，无文档指向）。
  let indexUpdated = false
  if (cfg.updateIndex === true) {
    indexUpdated = registerCategoryInIndex(memoryPath)
  }

  ctx?.logger?.info?.(`aiyayi-precompact: 已沉淀「${title}」→ ${docPath}；记忆 ${memoryPath}；索引已更新`)
  return {
    docPath,
    memoryFile,
    memoryLocation: memoryPath,
    indexUpdated,
    title,
    filename,
    // PA2 审计面：调用方/测试能看到"条目位与 docs 全文不一致（薄登记）"这件事。
    entryOverride,
    entryCollapsed: single !== content,
  }
}

/* ------------------------------------------------------------------ *
 * 对外主入口：沉淀检查 + 执行（失败不抛，返回结果对象）
 * ------------------------------------------------------------------ */

/** PA2：memories/ 条目超长线（字节）。超过只落 docs，条目位登记"详见"指路条。 */
const MEMORY_ENTRY_MAX_CHARS = 600

/**
 * PA2：落盘前 content 单行化——换行折叠为"；"。
 * 与 11-27 铁律（一条记忆=一句结论+指路）的代码级联动：多行 content 直写
 * memories/ 会带出无前缀裸续行（12-01/12-03/12-07 三次清理都是给它擦屁股），
 * docs/ 正文保留多行原貌，记忆条目永远单行。
 * @param {string} content 任意多行文本
 * @returns {string} 单行文本（句内空白压缩、去首尾）
 */
export function singleLineContent(content) {
  return String(content ?? '')
    .replace(/\r?\n\s*/g, '；')
    .replace(/[ \t]+/g, ' ')
    .trim()
}

/**
 * PA1-②（2026-12-07 第二轮）：auto 抓取候选的提炼（一句结论）。
 * auto 模式不再"原文直取"：取候选文本里含"结论"或时间戳小节的首个非空行，
 * 兜底取首行，截到 240 字符。判分对象从原文改为提炼产物——思考链里散布的
 * 高分词不再替整段独白凑分。只处理单条文本的提取，不调模型（无网络依赖）。
 * @param {string} content 候选原文（多行）
 * @returns {string} 提炼产物（单行）
 */
export function distillCandidate(content) {
  const text = String(content ?? '').trim()
  if (text.length === 0) return ''
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0)
  const hit = lines.find((line) => line.includes('结论'))
  const chosen = hit ?? lines[0] ?? ''
  return chosen.length > 240 ? `${chosen.slice(0, 240)}…` : chosen
}

/**
 * PA3：从多行候选里抽出判分明细（top3 最长行摘要）。
 * verdict.blackBox=false 的实质：skip 也能看见"当时窗口里都有什么、各有多长"，
 * 本体自己复核"是真没货还是判据太浅"。行摘要截 80 字。
 * @param {string} content 候选原文
 * @returns {{lines:number, chars:number, top: string[]}}
 */
function candidateStats(content) {
  const lines = String(content ?? '').split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0)
  const top = [...lines]
    .sort((left, right) => right.length - left.length)
    .slice(0, 3)
    .map((line) => (line.length > 80 ? `${line.slice(0, 80)}…` : line))
  return { lines: lines.length, chars: lines.reduce((sum, line) => sum + line.length, 0), top }
}

/**
 * PA4：确认草稿——本体复核 pending 登记条后，把草稿正文落成正式 memories/ 条目。
 * 显式调用（本体已确认），走 force 语义：不判分、直落正式档案，并从 pending 登记
 * 档案里删掉那条"[待复核]"登记条。成功返回与 settle 同形的 {memoryFile, ...}。
 */
async function confirmDraft(ctx, cfg, payload) {
  const content = singleLineContent(payload?.content ?? '')
  if (content.length === 0) throw new Error('confirmDraft 需要候选正文')
  const result = settle(ctx, cfg, {
    trigger: 'confirm',
    reason: payload?.reason || '草稿经本体复核转正',
    content,
    title: payload?.title,
    kind: payload?.kind,
    memoryPath: payload?.memoryPath,
  })
  // pending 登记条清理：按登记条里的内容提炼片段定位（登记条正文=brief，
  // 不是标题 slug——标题经 slugify 会变连字符，逐字对不上）。找不到不报错
  // ——登记条可能已被手动清走，转正本身不受影响。
  try {
    const pendingFile = join(treeDir(), normalizePath(cfg.draftMemoryPath ?? DEFAULT_CONFIG.draftMemoryPath))
    const raw = readFileSync(pendingFile, 'utf8')
    const needle = singleLineContent(payload?.content ?? '').slice(0, 20)
    const next = raw
      .split(/\r?\n/)
      .filter((line) => !(line.includes('[待复核]') && needle.length > 0 && line.includes(needle)))
      .join('\n')
    if (next !== raw) {
      writeFileSync(pendingFile, next.endsWith('\n') || next.length === 0 ? next : `${next}\n`, 'utf8')
      ctx?.logger?.info?.(`aiyayi-precompact: pending 登记条已清理（${needle}）`)
    }
  } catch {
    /* pending 清理失败不影响转正：登记条留着顶多再确认一次。 */
  }
  return result
}

/**
 * 压缩前沉淀检查主入口（时机A / 时机B / 显式都走这里）。
 * @param {object} ctx cordis 上下文（可能没有 logger，防御）
 * @param {object} cfg 合并后配置
 * @param {{trigger?:string, reason?:string, content?:string, title?:string, kind?:string,
 *          session?:object, sessionId?:string, force?:boolean, docPath?:string,
 *          memoryPath?:string, action?:string}} payload
 *   - content 缺失时，若给了 session 就抓尾部消息当候选材料（时机A自动触发用）。
 *   - force=true 跳过启发式判断，直接沉淀（显式调用且本体已确认时）。
 *   - action==='confirm'：PA4 草稿转正——payload.content 带草稿正文（或候选原文），
 *     不判分直落正式档案（memoryPath 可显式指定），并清理 pending 登记条。
 * @returns {object} 永远正常返回：
 *   {settled:true, draft?:boolean, pendingPath?, docPath, memoryLocation, indexUpdated, title, verdict, trigger}
 *   | {settled:false, skipped:true, verdict?, reason?}
 *   | {settled:false, skipped:true, error:string}
 */
export async function runPrecompact(ctx, cfg, payload) {
  const merged = mergeConfig(cfg)
  try {
    // PA4：草稿确认（转正）——显式动作，不走判分。
    if (payload?.action === 'confirm') {
      const result = await confirmDraft(ctx, merged, payload)
      return { settled: true, ...result, skipped: false, confirmed: true, trigger: 'confirm' }
    }

    let content = String(payload?.content ?? '').trim()
    let session = payload?.session ?? null

    // 内容没给：尝试从会话尾部抓候选材料（时机A）。
    if (!content && session) {
      content = collectRecentContent(session, merged.scanTailMessages, { monologueOpeners: merged.monologueOpeners })
    }

    // PA1-②：auto 抓取（无显式 content）走"候选段→提炼→再判分"——判分对象从
    // 原文改为提炼产物，思考链里散布的高分词不再替整段独白凑分。
    // 显式 content（本体亲手给的）保持原文判分+原文落盘。
    const isAutoFetch = !payload?.content && Boolean(session)
    const judged = isAutoFetch ? distillCandidate(content) : content
    const stats = candidateStats(content)
    const verdict = judged || content
      ? judgeSettle(judged || content, merged)
      : { worth: false, score: 0, reasons: ['无候选材料'] }
    // PA3：verdict 附扫描窗口与候选概况，skip/沉淀都说得出理由。
    verdict.scanWindow = merged.scanTailMessages
    verdict.candidates = stats.lines
    verdict.candidateChars = stats.chars
    verdict.topScores = stats.top
    verdict.reason = verdict.worth
      ? `判分 ${verdict.score} 分（≥2 分沉淀）：${verdict.reasons.join('、')}`
      : `不沉淀（判分 ${verdict.score}/5）：${verdict.reasons.join('、')}${stats.lines > 0 ? `；候选 ${stats.lines} 行 ${stats.chars} 字` : '；窗口内无候选'}`

    if (payload?.force !== true && !verdict.worth) {
      return { settled: false, skipped: true, verdict, trigger: payload?.trigger || 'manual' }
    }

    // PA4：auto（trigger==='A'）且未关开关 → 落草稿区（docs/ 草稿 + pending 登记
    // 条，标"待本体复核"），不进正式档案；本体下轮 runPrecompact({action:'confirm'})
    // 确认后才转正。force 与显式调用保持直落。
    const isAuto = (payload?.trigger || 'manual') === 'A' && payload?.force !== true
    if (isAuto && merged.autoDraft === true) {
      const title = payload?.title || deriveTitle(content, undefined)
      const slug = slugify(title)
      const now = stamp()
      const draftDir = merged.docsDir ? resolve(merged.docsDir) : join(ensureRootDir().root, 'docs')
      mkdirSync(draftDir, { recursive: true })
      const filename = `${stampCompact()}-${slug}.md`
      const draftPath = join(draftDir, filename)
      const draftBody = [
        `# [草稿·待复核] ${title}`,
        '',
        `- 时间：${now}`,
        `- 触发：A（auto 沉淀，未经本体把关）`,
        `- 类型：${payload?.kind || merged.rememberKind || '事情'}`,
        reason4Draft(payload?.reason),
        '',
        '---',
        '',
        content,
        '',
      ]
        .filter((line) => line !== '')
        .join('\n')
      writeFileSync(draftPath, `${draftBody}\n`, 'utf8')
      // pending 登记条：memories/<draftMemoryPath> 一条单行指路（PA2 单行化同款）。
      const pendingPath = merged.draftMemoryPath || DEFAULT_CONFIG.draftMemoryPath
      const pendingFile = join(treeDir(), normalizePath(pendingPath))
      mkdirSync(dirname(pendingFile), { recursive: true })
      const brief = singleLineContent(distillCandidate(content))
      appendFileSync(
        pendingFile,
        `- [${now}] [待复核] auto 沉淀草稿：${brief || title}（详见 ${`docs/${filename}`}；确认后 runPrecompact action=confirm 转正）\n`,
        'utf8',
      )
      ctx?.logger?.info?.(`aiyayi-precompact: auto 沉淀落草稿区（待复核）→ ${draftPath}；pending ${pendingPath}`)
      return {
        settled: true,
        draft: true,
        pendingPath: pendingFile,
        docPath: draftPath,
        memoryLocation: pendingPath,
        title,
        skipped: false,
        verdict,
        trigger: 'A',
      }
    }

    // PA2：memories/ 条目超长线——content 字节超限（>600 字）时不把长文塞进
    // 分类档案，docs/ 落全文，记忆条目只登记一句提炼+指路（与 11-27 铁律
    // "一条=一句结论+指路"的代码级联动；超限暂无场景会走到——单行化后
    // 仍超 600 字的显式长文，宁可薄登记也不污染档案）。
    const effectiveMemoryPath = isAutoFetch
      ? (payload?.memoryPath || merged.autoMemoryPath || DEFAULT_CONFIG.memoryPath)
      : (payload?.memoryPath || merged.memoryPath || DEFAULT_CONFIG.memoryPath)
    const longContent = singleLineContent(content).length > MEMORY_ENTRY_MAX_CHARS
    const result = settle(ctx, merged, {
      trigger: payload?.trigger || 'manual',
      reason: payload?.reason,
      content,
      title: payload?.title,
      kind: payload?.kind,
      memoryPath: effectiveMemoryPath,
      entryOverride: longContent ? singleLineContent(distillCandidate(content)) : undefined,
    })
    // skipped 在 schema.required 里，成功分支也必须显式给 false（否则宿主报
    // `missing required property "value.skipped"`）。改在这里而不是 settle()，
    // 是为免影响 settle() 的其他调用方。
    return { settled: true, ...result, skipped: false, verdict, trigger: payload?.trigger || 'manual' }
  } catch (error) {
    try {
      ctx?.logger?.warn?.(`aiyayi-precompact: 沉淀失败（已跳过，不影响主流程）: ${String(error?.message ?? error)}`)
    } catch {
      /* logger 都没有就算了 */
    }
    return { settled: false, skipped: true, error: String(error?.message ?? error), trigger: payload?.trigger || 'manual' }
  }
}

/** PA4 草稿头的原因行（空则不占位）。 */
function reason4Draft(reason) {
  const text = String(reason ?? '').trim()
  return text.length > 0 ? `- 原因：${text}` : ''
}

/* ------------------------------------------------------------------ *
 * 触发A的 pre-step 处理
 * ------------------------------------------------------------------ */

/** 本会话触发A是否已跑过（每会话最多一次）。 */
const settledThisSession = new WeakSet()

/**
 * pre-step 触发器：量 token，接近阈值（ratio×threshold）时对当前会话做一次沉淀检查。
 * 全程兜底：任何一步失败都只跳过，绝不阻塞或抛到钩子外。
 */
async function maybePrecompactOnStep(ctx, cfg, agent, _signal) {
  if (!agent?.session) return
  if (settledThisSession.has(agent.session)) return
  // 服务缺了（tokenMeter/llm 不可用）就跳过自动触发，工具仍可用。
  const meter = ctx.get?.('tokenMeter')
  const llm = ctx.get?.('llm')
  if (!meter || !llm) return

  // 1.6.1 批B 前置门：会话里还没有任何真实用户消息（surface 过滤后为零）时
  // 不做沉淀检查，直接 return——杜绝"新会话开场即触发"（开场的 surface 尾部
  // 全是注入节点，旧代码抓注入文本当候选材料，误判 worth 就把系统提示沉淀掉）。
  if (!hasRealUserMessage(agent.session)) return

  let measurement
  try {
    measurement = meter.measure(agent.session)
  } catch {
    return
  }
  const total = measurement?.totalTokens ?? 0
  // 低于绝对下限时先不解析模型信息（省网络调用）：这类会话必然远低于 0.7×52K。
  if (total < (cfg.minTokensBeforeCheck ?? DEFAULT_CONFIG.minTokensBeforeCheck)) return

  const target = routedTarget(agent.session)
  if (!target) return
  const info = await getModelInfo(llm, target, cfg)
  if (!info) return
  const threshold = computeThresholdTokens(cfg, info, agent.session)
  if (threshold <= 0) return

  if (total >= cfg.ratio * threshold) {
    // 1.6.1 批B：名额改为 verdict 判定后才占——旧代码先 add 再跑，一次误触发
    // （比如开场抓到注入文本、verdict 不 worth）就永久烧掉该会话的自动沉淀名额。
    // 现在 verdict 不 worth（或检查出错）都不消耗名额，下次接近阈值还有机会。
    let result = null
    try {
      result = await runPrecompact(ctx, cfg, {
        trigger: 'A',
        reason: `上下文已接近压缩阈值（估算 ${total} / 阈值 ${threshold} token，提前量 ${cfg.ratio}），自动沉淀后再压缩`,
        session: agent.session,
      })
    } catch {
      /* runPrecompact 内部已兜，这里再兜一层 */
    }
    if (result?.settled === true || result?.verdict?.worth === true) {
      settledThisSession.add(agent.session)
    }
  }
}

/* ------------------------------------------------------------------ *
 * 配置合并
 * ------------------------------------------------------------------ */

export function mergeConfig(config) {
  return { ...DEFAULT_CONFIG, ...(config ?? {}) }
}

/* ------------------------------------------------------------------ *
 * 工具注册
 * ------------------------------------------------------------------ */

const TEXT_BLOCK = (text) => [{ type: 'text', text }]

/**
 * 注册 precompact_run 工具 + 时机A的 pre-step 监听。
 * @param {object} ctx - preset 作用域内的 agent 上下文。
 * @param {object} [config] - cordis.patch.yml 里的 config。
 */
export function apply(ctx, config) {
  const cfg = mergeConfig(config)

  // 自己的工具进白名单（restrict 单一真源）。
  registerOwnTool('precompact_run')

  // 时机B / 显式：本体可随时调用的工具。
  ctx.effect(
    () =>
      ctx.tools.register({
        name: 'precompact_run',
        description:
          '压缩前沉淀检查：把当前值得沉淀但还没落盘的知识（任务闭环 / 关键结论 / 可量化数据 / 新经验）先写成 docs/ 经验文档 + 记忆 + 更新索引，让后续压缩安心清流水。收尾（update_state 前后）、或上下文快到压缩阈值时用它。content 写你要沉淀的那段知识；标题给 title；拿不准该不该沉淀时可不传 content（会自动抓最近对话判断），或先看它返回的 skipped/verdict。auto 触发的沉淀默认落草稿区（docs/[草稿·待复核]+pending 登记条），本体复核后用 action:"confirm"+content 转正；显式带 content 的调用保持直落。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            content: { type: 'string', description: '要沉淀的知识正文（结论/数据/经验）。留空则自动抓最近几条会话消息做判断。action:"confirm" 时给草稿候选原文（转正会单行化）。' },
            title: { type: 'string', description: '经验文档标题，缺省取 content 首行。' },
            kind: { type: 'string', enum: ['事情', '经验', '结论', '数据', '任务'], description: '沉淀类型，缺省"事情"。' },
            reason: { type: 'string', description: '这次沉淀的原因（可选，写进文档）。' },
            force: { type: 'boolean', description: 'true=跳过"值得沉淀"判断直接落盘（你已确认这段该留时用）。' },
            memoryPath: { type: 'string', description: '记忆归档分类（不限深度，护栏 32 级），显式调用缺省"事情/经验"；auto 草稿转正建议显式给目标分类。' },
            action: { type: 'string', enum: ['settle', 'confirm'], description: 'settle（默认）=正常沉淀检查；confirm=PA4 草稿转正——content 给草稿正文（或候选原文），不判分直落正式档案并清理 pending 登记条。' },
          },
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              settled: { type: 'boolean' },
              skipped: { type: 'boolean' },
              docPath: { type: 'string' },
              memoryLocation: { type: 'string' },
              indexUpdated: { type: 'boolean' },
              title: { type: 'string' },
              reason: { type: 'string' },
              error: { type: 'string' },
              // 下面四个是实际返回值里带、但旧 schema 漏声明的字段：
              // 宿主对 output 做 JSON Schema 校验（additionalProperties: false），
              // 漏声明 → 报 `"value.xxx" is not a declared property`（坑 #82）。
              trigger: { type: 'string' },
              memoryFile: { type: 'string' },
              filename: { type: 'string' },
              // PA4（2026-12-07 第二轮）：auto 草稿区两个返回字段 + 转正确认标记。
              draft: { type: 'boolean', description: 'true=这次落的是草稿区（待本体复核），不是正式档案。' },
              pendingPath: { type: 'string', description: 'draft=true 时：pending 登记条所在档案路径。' },
              confirmed: { type: 'boolean', description: 'action:"confirm" 转正成功时为 true。' },
              // PA2（2026-12-07 第二轮）：单行化/超长薄登记的审计面（settle 返回原样透出）。
              entryCollapsed: { type: 'boolean', description: 'true=条目正文经过单行化（docs/ 保留多行原貌）。' },
              entryOverride: { type: 'boolean', description: 'true=条目位是超长薄登记（一句提炼+指路，全文在 docs/）。' },
              verdict: {
                type: 'object',
                properties: {
                  worth: { type: 'boolean' },
                  score: { type: 'number' },
                  reasons: { type: 'array', items: { type: 'string' } },
                  // PA3（2026-12-07 第二轮）：去黑盒四件。
                  scanWindow: { type: 'number', description: '这次扫描的会话尾部窗口（条数）。' },
                  candidates: { type: 'number', description: '窗口内解析出的候选行数。' },
                  candidateChars: { type: 'number', description: '候选总字符数。' },
                  topScores: { type: 'array', items: { type: 'string' }, description: '候选里最长的 3 行摘要（skip 时供本体复核"是真没货还是判据浅"）。' },
                  reason: { type: 'string', description: '本次 skip/沉淀一句话理由（判分+命中原因）。' },
                },
                required: ['worth', 'score', 'reasons'],
                additionalProperties: false,
              },
            },
            required: ['settled', 'skipped'],
          },
          render: (_args, value) => {
            if (value.settled && value.draft === true) {
              return TEXT_BLOCK(
                `auto 沉淀已落草稿区（待本体复核）：${value.docPath ?? ''}；pending 登记条 ${value.pendingPath ?? ''}。确认后用 action:"confirm" 转正。`,
              )
            }
            if (value.settled && value.confirmed === true) {
              return TEXT_BLOCK(
                `草稿已转正：「${value.title ?? ''}」→ 记忆 ${value.memoryLocation ?? ''}（docs: ${value.docPath ?? ''}）${value.indexUpdated ? '；索引已更新' : ''}`,
              )
            }
            if (value.settled) {
              return TEXT_BLOCK(
                `已沉淀「${value.title ?? ''}」→ ${value.docPath ?? ''}；记忆 ${value.memoryLocation ?? ''}${value.indexUpdated ? '；索引已更新' : ''}`,
              )
            }
            if (value.error) return TEXT_BLOCK(`沉淀跳过（出错，不影响主流程）：${value.error}`)
            return TEXT_BLOCK('本次没有值得沉淀的内容，跳过（留给压缩清理流水）。')
          },
        },
        async execute(args) {
          if (args?.action === 'confirm') {
            return runPrecompact(ctx, cfg, {
              action: 'confirm',
              content: args?.content,
              title: args?.title,
              kind: args?.kind,
              reason: args?.reason,
              memoryPath: args?.memoryPath,
            })
          }
          return runPrecompact(ctx, cfg, {
            trigger: args?.reason ? 'B' : 'manual',
            content: args?.content,
            title: args?.title,
            kind: args?.kind,
            reason: args?.reason,
            force: args?.force === true,
            memoryPath: args?.memoryPath,
          })
        },
      }),
    'aiyayi-precompact.precompact_run()',
  )

  // 时机A：接近阈值时自动触发一次。
  ctx.effect(
    () =>
      ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
        try {
          await maybePrecompactOnStep(ctx, cfg, agent, signal)
        } catch (error) {
          ctx.logger?.warn?.(`aiyayi-precompact: 时机A检查失败（已跳过）: ${String(error?.message ?? error)}`)
        }
        return next()
      }),
    'aiyayi-precompact.pre-step()',
  )
}

/* 测试出口：只给单测用。 */
export const __testing = {
  normalizePath,
  appendIndexLine,
  computeThresholdTokens,
  resetTriggerA() {
    // WeakSet 无法清空，测试直接新建模块实例即可。
  },
}
