/**
 * [思考档自动调节] 单测（1.29.0 未发布）。
 *
 * 钉死任务书的每一条硬约束：
 *   - 开关关 = 零行为：apply 不挂任何监听、不调 select、不 console 一行（最关键）
 *   - 挂载点 = agent/inbox/inserted（claim 之前 select，本轮 prep 生效）
 *   - 分类保守：闲聊降 low / 工具派活回 high / 拿不准不动
 *   - Auto/浮动别名：resolveModelInfo 查不到 efforts → 跳过，不报错不重试
 *   - 手选让位：非插件写入的 model/selection → 会话进让位名单，调档停；
 *     插件自己写入的事件被本地形账认领，不误伤（端到端：select 桩内同步广播
 *     model/selection，复刻引擎"select 内同步发射事件"的真实顺序）
 *   - 频控：同一会话连续同档不重复 select
 *   - 只动 effort：select 永远带会话现有 provider/model（基线来自 requestHeader）
 *   - 真实用户消息口径：source.kind !== 'user'（插件快照/定时唤醒）不触发
 *
 * 全程零真引擎：agent/session/ctx 全是假对象，模型能力走注入桩。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

const mod = await import('../lib/effort-auto.js')
const {
  mergeConfig,
  classify,
  LOW_MAX_CHARS,
  handleInboxMessage,
  onModelSelectionEvent,
  apply,
  __resetForTest,
  __setModelInfoProbe,
  shortSessionId,
} = mod

const SESSION_ID = 'session-abc12345-6789'

/* ---------- 假件工厂 ---------- */

/** 假 agent：requestHeader 给基线，select 记账（可注入抛错）。 */
function fakeAgent({ header = true, effort = 'high', throwOnSelect = false } = {}) {
  const calls = []
  const agent = {
    id: SESSION_ID,
    session: {
      id: SESSION_ID,
      requestHeader: header
        ? () => ({ config: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: effort } })
        : () => undefined,
    },
    model: {
      select(selection) {
        if (throwOnSelect) throw new Error('select 炸了')
        calls.push(selection)
      },
    },
  }
  return { agent, calls }
}

/** 假 ctx：监听收集进 handlers，测试手动开闸模拟引擎总线。 */
function fakeCtx({ resolveModelInfo } = {}) {
  const handlers = new Map()
  const effects = []
  const ctx = {
    effect(fn, tag) {
      effects.push(tag)
      try {
        fn()
      } catch {
        /* 通道不可用静默 */
      }
    },
    on(type, handler) {
      if (!handlers.has(type)) handlers.set(type, [])
      handlers.get(type).push(handler)
      return () => {}
    },
    llm: resolveModelInfo ? { resolveModelInfo } : undefined,
    /** 某类型有没有已注册监听（验证"开关关=零行为"）。 */
    has(type) {
      return (handlers.get(type) ?? []).length > 0
    },
    /** 广播 session/event 总线事件（event 形状照引擎：{type, data}）。 */
    emitEvent(session, event) {
      for (const h of handlers.get('session/event') ?? []) h(session, event)
    },
    /** 广播 agent/inbox/inserted（apply 监听的载荷形状：{agent, message}）。 */
    async emitInbox(agent, message) {
      for (const h of handlers.get('agent/inbox/inserted') ?? []) await h({ agent, message })
    },
  }
  return ctx
}

/** 支持全档位的模型桩（deepseek 适配器口径 off/low/high/max）。 */
const FULL_EFFORTS = { reasoning: { efforts: [{ id: 'off' }, { id: 'low' }, { id: 'high' }, { id: 'max' }] } }
/** Auto/浮动别名桩：resolveModelInfo 拿不到 efforts（含糊）。 */
const NO_EFFORTS = {}

function userMsg(text) {
  return { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }
}
function snapshotMsg(text) {
  return { role: 'user', source: { kind: 'snapshot' }, content: [{ type: 'text', text }] }
}

/* ---------- 配置 ---------- */

test('开关默认关：mergeConfig 未给 enabled 时 false，显式 true 才开', () => {
  assert.equal(mergeConfig(undefined).enabled, false)
  assert.equal(mergeConfig({}).enabled, false)
  assert.equal(mergeConfig({ enabled: true }).enabled, true)
  assert.equal(mergeConfig('垃圾输入').enabled, false)
})

/* ---------- 开关关=零行为（最关键） ---------- */

test('开关关=零行为：不挂任何监听、select 零调用、零日志', async () => {
  __resetForTest()
  __setModelInfoProbe(async () => FULL_EFFORTS)
  const logs = []
  const origLog = console.log
  const origDebug = console.debug
  console.log = (...a) => logs.push(a.join(' '))
  console.debug = (...a) => logs.push(a.join(' '))
  try {
    const ctx = fakeCtx({ resolveModelInfo: async () => FULL_EFFORTS })
    const { agent, calls } = fakeAgent()
    apply(ctx, { enabled: false })
    // 就算引擎总线开闸广播，也没挂监听可触发。
    ctx.emitEvent(agent.session, { type: 'model/selection', data: { provider: 'p', model: 'm', reasoningEffort: 'low' } })
    await ctx.emitInbox(agent, userMsg('早上好'))
    assert.equal(calls.length, 0, '没挂监听 → 没 select')
    assert.equal(ctx.has('session/event'), false, '没挂 session/event')
    assert.equal(ctx.has('agent/inbox/inserted'), false, '没挂 agent/inbox/inserted')
  } finally {
    console.log = origLog
    console.debug = origDebug
  }
  assert.equal(logs.length, 0, '零日志')
})

test('开关开=挂两个监听（session/event + agent/inbox/inserted）', () => {
  __resetForTest()
  const ctx = fakeCtx({ resolveModelInfo: async () => FULL_EFFORTS })
  apply(ctx, { enabled: true })
  assert.equal(ctx.has('session/event'), true)
  assert.equal(ctx.has('agent/inbox/inserted'), true)
})

/* ---------- 分类纯函数 ---------- */

test('分类：闲聊 low / 工具派活 high / 硬约束超长无匹配 null', () => {
  assert.equal(classify('你好'), 'low')
  assert.equal(classify('在吗'), 'low')
  assert.equal(classify('hi'), 'low')
  assert.equal(classify('哈哈'), 'low')
  assert.equal(classify('早呀'), 'low')
  assert.equal(classify('npm run build 帮我跑一下'), 'high')
  assert.equal(classify('把 @lib/foo.js 看一眼'), 'high')
  assert.equal(classify('派个小伙伴去整理文档'), 'high')
  assert.equal(classify('写个脚本'), 'high')
  assert.equal(classify('为什么挂了'), null)
  assert.equal(classify('帮我分析下这个报错'), null)
  assert.equal(classify('x'.repeat(LOW_MAX_CHARS + 1)), null)
  assert.equal(classify('今天天气怎么样呢朋友'), null)
  assert.equal(classify(''), null)
  assert.equal(classify(undefined), null)
})

/* ---------- 直调主流程 ---------- */

test('闲聊降档：select low 且 provider/model 原样带上（只动 effort）', async () => {
  __resetForTest()
  __setModelInfoProbe(async () => FULL_EFFORTS)
  const { agent, calls } = fakeAgent({ effort: 'high' })
  const r = await handleInboxMessage(agent, userMsg('早上好'), undefined)
  assert.equal(r, 'low')
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'low' })
})

test('工具/派活特征回 high；日志一行（会话短id+from→to）', async () => {
  __resetForTest()
  __setModelInfoProbe(async () => FULL_EFFORTS)
  const { agent, calls } = fakeAgent({ effort: 'low' })
  const logs = []
  const origLog = console.log
  console.log = (...a) => logs.push(a.join(' '))
  try {
    const r = await handleInboxMessage(agent, userMsg('帮我查一下昨天的日志'), undefined)
    assert.equal(r, 'high')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].reasoningEffort, 'high')
  } finally {
    console.log = origLog
  }
  assert.equal(logs.length, 1, '调档日志恰好一行')
  assert.match(logs[0], /session-abc12345/)
  assert.match(logs[0], /low → high/)
})

test('频控：同一会话连续同档不重复 select；换档才再动', async () => {
  __resetForTest()
  __setModelInfoProbe(async () => FULL_EFFORTS)
  const { agent, calls } = fakeAgent({ effort: 'high' })
  assert.equal(await handleInboxMessage(agent, userMsg('早上好'), undefined), 'low')
  assert.equal(await handleInboxMessage(agent, userMsg('嗨'), undefined), null, '连续 low → 不再 select')
  assert.equal(calls.length, 1)
  assert.equal(await handleInboxMessage(agent, userMsg('帮我写个脚本'), undefined), 'high')
  assert.equal(calls.length, 2)
})

test('Auto/浮动别名跳过：efforts 查不到 → 不 select，console.debug 恰一行', async () => {
  __resetForTest()
  __setModelInfoProbe(async () => NO_EFFORTS)
  const { agent, calls } = fakeAgent()
  const logs = []
  const origDebug = console.debug
  console.debug = (...a) => logs.push(a.join(' '))
  try {
    assert.equal(await handleInboxMessage(agent, userMsg('你好'), undefined), null)
  } finally {
    console.debug = origDebug
  }
  assert.equal(calls.length, 0)
  assert.equal(logs.length, 1)
  assert.match(logs[0], /不支持档位/)
})

test('Auto 跳过不重试：同会话第二条闲聊照样跳过（不刷屏不报错）', async () => {
  __resetForTest()
  __setModelInfoProbe(async () => NO_EFFORTS)
  const { agent, calls } = fakeAgent()
  await handleInboxMessage(agent, userMsg('你好'), undefined)
  await handleInboxMessage(agent, userMsg('晚安'), undefined)
  assert.equal(calls.length, 0)
})

test('无基线路由（requestHeader 为 undefined）→ 跳过不 select', async () => {
  __resetForTest()
  __setModelInfoProbe(async () => FULL_EFFORTS)
  const { agent, calls } = fakeAgent({ header: false })
  assert.equal(await handleInboxMessage(agent, userMsg('你好'), undefined), null)
  assert.equal(calls.length, 0)
})

test('插件快照/定时唤醒不触发（source.kind !== user、[SCHEDULE REMINDER 前缀）', async () => {
  __resetForTest()
  __setModelInfoProbe(async () => FULL_EFFORTS)
  const { agent, calls } = fakeAgent()
  assert.equal(await handleInboxMessage(agent, snapshotMsg('你好'), undefined), null)
  assert.equal(await handleInboxMessage(agent, userMsg('[SCHEDULE REMINDER 闹钟到了'), undefined), null)
  assert.equal(calls.length, 0)
})

test('select 抛错：不外抛、告警一行、形账撤销', async () => {
  __resetForTest()
  __setModelInfoProbe(async () => FULL_EFFORTS)
  const { agent } = fakeAgent({ throwOnSelect: true })
  const warns = []
  const origWarn = console.warn
  console.warn = (...a) => warns.push(a.join(' '))
  try {
    assert.equal(await handleInboxMessage(agent, userMsg('早上好'), undefined), null)
  } finally {
    console.warn = origWarn
  }
  assert.equal(warns.length, 1)
})

/* ---------- 手选让位 ---------- */

test('手选让位：非插件写入的 model/selection → 该会话此后不再调档', async () => {
  __resetForTest()
  __setModelInfoProbe(async () => FULL_EFFORTS)
  const { agent, calls } = fakeAgent()
  // 用户在 GUI 手选了模型（引擎日志落 model/selection，data 无插件标记概念）。
  onModelSelectionEvent(SESSION_ID)
  assert.equal(await handleInboxMessage(agent, userMsg('早上好'), undefined), null, '让位会话不调档')
  assert.equal(calls.length, 0)
})

test('端到端（开关开）：select 桩内同步广播事件 → 形账认领 → 不误让位', async () => {
  __resetForTest()
  __setModelInfoProbe(async () => FULL_EFFORTS)
  const ctx = fakeCtx({ resolveModelInfo: async () => FULL_EFFORTS })
  const { agent, calls } = fakeAgent({ effort: 'high' })
  // 复刻引擎真实顺序：select() 内部同步对 session/event 广播 model/selection。
  agent.model.select = (sel) => {
    calls.push(sel)
    ctx.emitEvent(agent.session, { type: 'model/selection', data: sel })
  }
  apply(ctx, { enabled: true })
  await ctx.emitInbox(agent, userMsg('早上好'))
  assert.equal(calls.length, 1, '经监听链完成 select')
  assert.equal(calls[0].reasoningEffort, 'low')
  // 形账认领了这条事件 → 会话没进让位名单 → 下轮照样能调档。
  await ctx.emitInbox(agent, userMsg('帮我写个脚本'))
  assert.equal(calls.length, 2)
  assert.equal(calls[1].reasoningEffort, 'high')
  // 第三条同档：频控。
  await ctx.emitInbox(agent, userMsg('派活干起来'))
  assert.equal(calls.length, 2)
})

test('端到端：用户手选事件（无形账在先）→ 让位 → 之后入箱不再调档', async () => {
  __resetForTest()
  __setModelInfoProbe(async () => FULL_EFFORTS)
  const ctx = fakeCtx({ resolveModelInfo: async () => FULL_EFFORTS })
  const { agent, calls } = fakeAgent()
  apply(ctx, { enabled: true })
  // 引擎广播用户手选的 selection（插件形账里没有这条 → 判用户手选）。
  ctx.emitEvent(agent.session, { type: 'model/selection', data: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'max' } })
  await ctx.emitInbox(agent, userMsg('早上好'))
  assert.equal(calls.length, 0, '让位生效')
})

/* ---------- 口径 ---------- */

test('shortSessionId 口径与 closure-patrol 一致', () => {
  assert.equal(shortSessionId('session-abcdef12-3456'), 'session-abcdef12')
  assert.equal(shortSessionId(''), '无目标')
})

test('零外泄自查：模块源码不含 token/密钥/探针路径/本机私货', async () => {
  const { readFileSync } = await import('node:fs')
  const src = readFileSync(new URL('../lib/effort-auto.js', import.meta.url), 'utf8')
  for (const banned of ['token', 'TOKEN', 'runtime-url', 'effort_probe', 'apiKey', 'password', 'secret', '/sdcard/', '/root/']) {
    assert.ok(!src.includes(banned), `源码不得含敏感串: ${banned}`)
  }
})
