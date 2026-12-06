/**
 * aiyayi-effort-auto — 思考档自动调节（1.29.0 未发布）。
 *
 * 一句话：本体会话收到真实用户消息时做轻分类——纯闲聊/寒暄轮自动把思考档
 * 降到 low（省额度、回复快）；出现工具调用、派活、排障、长任务特征回 high。
 * 只动 reasoningEffort 一个参数：select 永远带上会话现有的 provider/model，
 * 绝不换路由；开关默认关，关=零行为（不监听、不调档、不写任何东西）。
 *
 * 依据（引擎源码坐实，@deepseek-ai/dsh 0.2.2-rc.5）：
 * - dsh-agent/src/model-selection.ts：AgentModel.select() 对会话 append 一条
 *   model/selection 事件（toSelection 只保留 provider/model/reasoningEffort
 *   三字段）；投影模型里 pending 选择在下一步 prep 生效——所以在
 *   agent/inbox/inserted（消息入箱、claim 之前，dsh-agent-loop/src/inbox.ts
 *   的 mutate 内同步发射）调 select，本轮请求的 model.current() 就能读到。
 *   agent/pre-step 的 waterfall 已过 model.current() 读取点，那里 select 只能
 *   等下一轮；deprecated 的 request waterfall 改 effort 会被引擎抛错，不走。
 * - dsh-session/src/index.ts Session.requestHeader()：最近一次请求头
 *   （config.provider/model/reasoningEffort）——select 的 provider/model 基线
 *   从这拿；会话还没发过请求时为 undefined，首轮我们不抢（引擎对未记录选型
 *   有自己的默认解析）。
 *
 * 手选让位的实现（重要）：model/selection 事件不带写入者标记（select 的
 *   selection 参数只留三字段，额外标记活不进事件流），所以"插件自己写的"与
 *   "用户手选的"区分靠本地形账：插件每次 select 前先把会话 id 记进
 *   ownSelects，session/event 上看到无标记的 model/selection 时，会话在
 *   ownSelects 里 = 自己刚写的（吞掉并销账），不在 = 用户手选 → 该会话进
 *   让位名单，自动调档停（直到用户改 effortAuto.enabled 配置重置——重启或
 *   patchReload 重载本插件时内存形账清零，即"开关重置"）。不往事件流写任何
 *   额外字段，不污染引擎事件流。
 *
 * 保守启发式（宁可漏调不可误调）：
 * - 降 low 只认"无工具意图 + 无硬约束词 + 长度短 + 命中寒暄词"全过；
 * - 有工具/派活/排障/长任务特征 → 回 high；以上都不匹配 → 不动。
 * - 当前档就是目标档 → 不 select（频控，同一会话连续同档不重复写事件）。
 * - Auto/浮动别名模型：resolveModelInfo 拿不到 efforts 或枚举里没有目标档
 *   → 跳过，console.debug 一行，不报错不重试。
 */

/* ------------------------------------------------------------------ *
 * [配置与常量]
 * ------------------------------------------------------------------ */

/** 导出名：日志前缀同源。 */
export const name = 'aiyayi-effort-auto'

/** 默认配置（cordis.patch.yml 未显式给时生效；enabled 默认关）。 */
export function mergeConfig(config) {
  return { enabled: false, ...(config && typeof config === 'object' ? config : {}) }
}

/* ------------------------------------------------------------------ *
 * [启发式] 保守分类：LOW 四条全过；HIGH 任一特征就中；其余不动。
 * ------------------------------------------------------------------ */

/** 寒暄词（降档候选，命中才可能降）。 */
const CHAT_WORDS = ['你好', '您好', '早上好', '早安', '早呀', '晚上好', '晚安', '在吗', '在么',
  '吃了吗', '辛苦', '谢谢', '感谢', '爱你', '想你', '抱抱', '亲亲', '哈喽', '嗨', '嗨嗨',
  'hi', 'hello', 'hey', '嗯嗯', '好的', '好嘞', '哦哦', '666', '哈哈', '哈哈哈哈']

/** 工具调用意图（升档）：路径/命令行形状、@文件引用、反引号代码、跑/执行句式。 */
const TOOLISH = /(^|\s)[/~@][\w./~-]+|`[^`]+`|\b(npm|pnpm|node|git|bash|python|pip|curl|apt)\b|工具|命令|终端|执行|跑一?(下|遍|个)|subagent|检索员|百宝袋|小伙伴/

/** 派活/长任务特征（升档回 high）。 */
const WORK_WORDS = ['派', '写个', '写一', '做个', '做一', '生成', '实现', '开发', '查一下', '搜索',
  '翻译', '总结', '整理', '测试', '部署', '发布', '提交', '修', '改', '建', '删',
  '任务', '计划', '清单', '报告', '文档', '代码', '脚本', '工具', '排障', '长任务']

/** 硬约束/负面信号（命中即放弃调档，宁可漏调）：代价、风险、排障、问询类。 */
const GUARD_WORDS = ['报错', '异常', '失败', '错误', 'bug', '崩溃', '挂了', '问题', '排查',
  '修复', '怎么回', '为什么', '咋', '分析', '方案', '对比', '评估', '优化', '重构',
  '买', '花', '付', '密码', '账号', '登录', '危险', '风险', '？', '?']

/** 降档长度上限：更长的输入按"没说清楚"处理，不动档。 */
export const LOW_MAX_CHARS = 24

/**
 * 分出 'high' / 'low' / null（null=不动）。顺序：工具意图 > 派活特征 >
 * 硬约束放弃 > 长度放弃 > 寒暄降档。
 * @param {string} text 真实用户消息全文
 */
export function classify(text) {
  const t = typeof text === 'string' ? text.trim() : ''
  if (!t) return null
  const lower = t.toLowerCase()
  if (TOOLISH.test(t) || WORK_WORDS.some((w) => lower.includes(w))) return 'high'
  if (GUARD_WORDS.some((w) => lower.includes(w))) return null
  if (t.length > LOW_MAX_CHARS) return null
  if (CHAT_WORDS.some((w) => lower.includes(w))) return 'low'
  return null
}

/* ------------------------------------------------------------------ *
 * [形账] 内存账：会话状态 / 自己刚写的 selection / 让位名单
 * ------------------------------------------------------------------ */

/** 会话状态账上限（防无界增长），超出丢最旧。 */
const MAX_SESSIONS = 256

/** sessionId -> { lastEffort, debugged }。 */
const sessions = new Map()
/** 插件自己刚 select 过的会话 id（select 前记、事件到时销账）。 */
const ownSelects = new Set()
/** 用户手选过的会话（让位名单）。 */
const cededSessions = new Set()

function sessionState(sessionId) {
  let st = sessions.get(sessionId)
  if (!st) {
    st = { lastEffort: null, debugged: false }
    sessions.set(sessionId, st)
    if (sessions.size > MAX_SESSIONS) {
      const oldest = sessions.keys().next().value
      sessions.delete(oldest)
    }
  }
  return st
}

/** 测试口径：全部内存账清空。 */
export function __resetForTest() {
  sessions.clear()
  ownSelects.clear()
  cededSessions.clear()
}

/* ------------------------------------------------------------------ *
 * [模型能力] Auto/浮动别名跳过
 * ------------------------------------------------------------------ */

/** 引擎 resolveModelInfo 的注入点（测试换桩；运行态走 ctx.llm.resolveModelInfo）。 */
let modelInfoProbe = null

export function __setModelInfoProbe(fn) {
  modelInfoProbe = fn
}

/**
 * 目标档位该模型是否支持：resolveModelInfo 里 reasoning.efforts 枚举含它。
 * 任何拿不到/含糊/抛错都返回 false（调用方跳过，不报错不重试）。
 */
async function supportsEffort(provider, model, effort, ctx) {
  try {
    const probe = modelInfoProbe ?? ctx?.llm?.resolveModelInfo?.bind(ctx.llm)
    if (typeof probe !== 'function') return false
    const info = await probe(provider, model)
    const efforts = info?.reasoning?.efforts
    if (!Array.isArray(efforts)) return false
    return efforts.some((e) => e && e.id === effort)
  } catch {
    return false
  }
}

/* ------------------------------------------------------------------ *
 * [主流程] agent/inbox/inserted：真实用户消息入箱时调档（本轮生效）
 * ------------------------------------------------------------------ */

/** 真实用户消息口径与 presence.js isRealUserVisit 一致：source.kind === 'user'，
 *  定时唤醒（[SCHEDULE REMINDER 前缀）与插件快照不算。 */
function isRealUserVisit(message) {
  if (!message || typeof message !== 'object' || message.role !== 'user') return false
  if (message.source?.kind !== 'user') return false
  return !messageText(message).startsWith('[SCHEDULE REMINDER')
}

function messageText(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .filter((block) => block?.type === 'text')
      .map((block) => block?.text ?? '')
      .join(' ')
  }
  return ''
}

/** 会话短 id（口径与 closure-patrol.js shortSessionId 一致）。 */
export function shortSessionId(sessionId) {
  const raw = String(sessionId ?? '')
  if (!raw) return '无目标'
  const bare = raw.startsWith('session-') ? raw.slice('session-'.length) : raw
  return `session-${bare.slice(0, 8)}`
}

/**
 * 处理一条入箱消息：只对真实用户消息动作，全路径不抛错。
 * @returns {Promise<'low'|'high'|null>} 实际动作（low/high=已 select；null=没动）
 */
export async function handleInboxMessage(agent, message, ctx) {
  try {
    const sessionId = agent?.session?.id ?? agent?.id
    if (!sessionId || !isRealUserVisit(message)) return null
    if (cededSessions.has(sessionId)) return null

    const target = classify(messageText(message))
    if (!target) return null
    const st = sessionState(sessionId)
    if (st.lastEffort === target) return null // 频控：连续同档不重复 select

    // provider/model 基线：只动 effort，不碰路由。
    let header = null
    try {
      header = agent?.session?.requestHeader?.()
    } catch {
      header = null
    }
    const provider = header?.config?.provider
    const model = header?.config?.model
    if (!provider || !model) {
      debugSkip(sessionId, '无基线路由（首轮请求前），跳过')
      return null
    }

    // Auto/浮动别名：模型能力查不到或不含目标档 → 跳过。
    if (!(await supportsEffort(provider, model, target, ctx))) {
      debugSkip(sessionId, `模型 ${provider}/${model} 不支持档位 ${target}（Auto/浮动别名），跳过`)
      return null
    }

    const select = agent?.model?.select
    if (typeof select !== 'function') {
      debugSkip(sessionId, 'agent.model.select 不可用，跳过')
      return null
    }

    const from = st.lastEffort ?? header?.config?.reasoningEffort ?? '(默认)'
    // 先记形账再 select：session/event 上 model/selection 同步发射时，
    // 监听器凭 ownSelects 认领"这是插件自己写的"，不会误判成用户手选。
    ownSelects.add(sessionId)
    let selected = false
    try {
      select.call(agent.model, { provider, model, reasoningEffort: target })
      selected = true
    } finally {
      // select 抛错（事件没发出去）必须撤形账，否则下一条真人 selection
      // 会被误吞成"插件自己写的"、让位失效。
      if (!selected) ownSelects.delete(sessionId)
    }
    st.lastEffort = target
    console.log(`[${name}] 调档 ${shortSessionId(sessionId)}: ${from} → ${target}`)
    return target
  } catch (error) {
    console.warn(`[${name}] 调档失败（不影响对话）`, String(error && error.message ? error.message : error))
    return null
  }
}

/**
 * session/event 回放：model/selection 事件的手选让位记账。
 * - 事件到达时 ownSelects 里还有本会话 = 插件自己刚写的，销账吞掉；
 * - 否则 = 用户手选（GUI 菜单/引擎路由），进让位名单，自动调档停。
 * 引擎 model/selection 的 data 形状：{ provider, model, reasoningEffort? }。
 */
export function onModelSelectionEvent(sessionId) {
  if (!sessionId) return
  if (ownSelects.has(sessionId)) {
    ownSelects.delete(sessionId)
    return
  }
  cededSessions.add(sessionId)
  sessions.delete(sessionId)
}

/** 一行 console.debug（同一会话只念第一次，防刷屏）。 */
function debugSkip(sessionId, reason) {
  const st = sessions.get(sessionId)
  if (st?.debugged) return
  if (st) st.debugged = true
  console.debug(`[${name}] 跳过 ${shortSessionId(sessionId)}: ${reason}`)
}

/* ------------------------------------------------------------------ *
 * [挂载] apply：开关关 = 不挂任何监听，零行为。
 * ------------------------------------------------------------------ */

/**
 * @param {object} ctx cordis 作用域上下文
 * @param {object} config cordis.patch.yml 里的 effortAuto 配置
 */
export function apply(ctx, config) {
  const cfg = mergeConfig(config)
  if (cfg.enabled === false) return

  // 手选让位记账：model/selection 事件流（只读，不往事件流写任何东西）。
  ctx.effect(
    () =>
      ctx.on('session/event', (session, event) => {
        try {
          if (event?.type !== 'model/selection') return
          const sessionId = session?.id ?? session?.header?.id
          if (sessionId) onModelSelectionEvent(sessionId)
        } catch {
          /* 让位记账失败不影响别的 */
        }
      }),
    'aiyayi-effort-auto.session-events()',
  )

  // 调档时机：agent/inbox/inserted（消息入箱、claim 之前同步发射）——此处
  // select 的 pending 投影赶得上本轮 pre-step 的 model.current() 读取。
  // 异步处理不 await：不阻塞入箱；pre-step 在后续微任务才 claim。
  ctx.effect(
    () =>
      ctx.on('agent/inbox/inserted', ({ agent, message }) => {
        void handleInboxMessage(agent, message, ctx).catch(() => {})
      }),
    'aiyayi-effort-auto.inbox-watcher()',
  )
}
