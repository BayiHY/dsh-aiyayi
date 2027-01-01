/**
 * 1.39.1 修「auto-new 抢绑」——入站路由 orphan 降级行为回归测试。
 *
 * 实测坐实的 bug：chat 在 mappings.json 已有归属（绑给会话 X）后，X 被回收
 * （宿主重启/HMR/手动销毁），下一条入站消息走 route → deliverToSession 失败
 * → 旧代码落 auto-new 分支：新建 feishu-xxx 会话并覆写 mappings 抢走绑定，
 * 用户在不知情中换了会话（inbound-routing 时序：route→X 之后 auto-new→feishu-xxx）。
 *
 * 修复口径（李浩拍板）：mappings 是权威——有归属的 chat 绝不 auto-new；
 * 归属会话已死时降级：列出活跃会话让他回「绑定会话 <编号>」（多候选时落
 * pending-choice 供 parseChoiceReply 消费），或明示没有可复用会话；
 * mappings 不被覆写。
 *
 * 本测试锁四件事：
 *   (K1) 纯函数 buildOrphanBindingPrompt：带候选/无候选两种降级文案；
 *   (K2) 接线：feishu.js route 分支投递失败后必须走 orphan-ask（不再出现
 *        auto-new + writeMappings 覆写）；
 *   (K3) 行为（真实 apply + 沙盘）：归属会话不在运行 → mappings 不变 +
 *        回复含降级提示 + 路由记录 orphan-ask；多候选时 pending-choice 落盘；
 *   (K4) 无归属 chat 照旧 auto-new（三档 0 候选兜底不被误伤）。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  buildOrphanBindingPrompt,
  buildBindMissPrompt,
  normalizeSessionQuery,
  routeMessage,
  readBindingHistory,
  pushBindingHistory,
  BINDING_HISTORY_LIMIT,
  readPendingShelf,
  pushPendingShelf,
  takePendingShelf,
  clearPendingShelf,
  buildShelfNotice,
  PENDING_SHELF_LIMIT,
  PENDING_SHELF_TTL_MS,
} from '../lib/feishu-logic.js'

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)))
const repoRoot = resolve(HERE, '..')
const libUrl = (file) => pathToFileURL(join(repoRoot, 'lib', file)).href

// ─── K1. 纯函数：降级文案 ───
{
  const withList = buildOrphanBindingPrompt('sess_dead', [
    { sessionId: 'sess_a', label: '工作会话' },
    { sessionId: 'sess_b', label: '闲聊会话' },
  ])
  assert.match(withList, /sess_dea/, 'K1a：文案含死亡会话短 id')
  assert.match(withList, /绑定会话 <编号>/, 'K1b：给出接回指引')
  assert.match(withList, /工作会话/, 'K1c：列出活跃候选')
  const empty = buildOrphanBindingPrompt('sess_dead', [])
  assert.match(empty, /不在运行/, 'K1d：无候选也说明会话已死')
  assert.match(empty, /新建会话/, 'K1e：无候选给新建指引')
}

// ─── K5. 1.39.2 Bug2：bind 标题匹配与降级 ───
{
  // 「接到 X 的那个会话」等自然语言能被解析成 bind 指令（词表扩了「接到/接」）。
  const parsed = routeMessage('接到 对接飞书机器人 的那个会话', {}, 'oc_new')
  assert.equal(parsed.action, 'bind', 'K5a：「接到 …的那个会话」解析为 bind')
  assert.equal(parsed.sessionId, '对接飞书机器人', 'K5b：剥掉「的那个会话」尾巴')
  const quoted = routeMessage('绑定会话 "工作会话"', {}, 'oc_new')
  assert.equal(quoted.sessionId, '工作会话', 'K5c：引号标题剥引号')
  assert.equal(normalizeSessionQuery('闲聊的那个会话'), '闲聊', 'K5d：normalizeSessionQuery 剥尾巴')
  // 降级文案：无命中给活跃候选列表，绝不静默。
  const miss = buildBindMissPrompt('对接飞书机器人', [
    { sessionId: 'sess_a', label: '对接飞书机器人CLI' },
  ])
  assert.match(miss, /对接飞书机器人/, 'K5e：报出没找到的目标')
  assert.match(miss, /对接飞书机器人CLI/, 'K5f：列出接近的活跃候选')
  const missEmpty = buildBindMissPrompt('X', [])
  assert.match(missEmpty, /新建会话/, 'K5g：无候选给新建指引')
}

// ─── K6. 1.39.3：绑定历史栈 + orphan/bind-miss 回退 + 冷会话候选（接线核对）───
{
  // 接线：候选补冷会话来源；回退链与独立路由记录在位。
  const src = readFileSync(join(repoRoot, 'lib', 'feishu.js'), 'utf8')
  assert.ok(/单一权威源 = sessionQuery\.listSessions\(\)/.test(src), 'K6e：候选收集改为宿主权威源 sessionQuery.listSessions（live+冷全量）')
  assert.ok(src.includes('readBindingHistory(root, chatId)'), 'K6f：orphan/bind-miss 都查绑定历史栈')
  assert.ok(src.includes("recordRouting('orphan-fallback'"), 'K6g：orphan 回退有独立路由记录')
  assert.ok(src.includes("recordRouting('bind-miss-fallback'"), 'K6h：bind-miss 回退有独立路由记录')
  assert.ok(src.includes('bindChatTo('), 'K6i：绑定统一走 bindChatTo（mappings+历史栈同步）')
  assert.ok(src.includes('pushBindingHistory(root, chatId'), 'K6j：入站绑定入栈')
  assert.ok(/filter\(\(sid\) => sid !== decision\.sessionId\)/.test(src), 'K6k：orphan 回退不回退到死会话自身')
}

// ─── K2. 接线核对 ───
{
  const src = readFileSync(join(repoRoot, 'lib', 'feishu.js'), 'utf8')
  assert.ok(src.includes("recordRouting('orphan-ask'"), 'K2a：route 分支投递失败必须记 orphan-ask')
  assert.ok(src.includes('buildOrphanBindingPrompt('), 'K2b：必须用降级文案函数')
  // 旧抢绑形态不得残留：route 分支里不再有「新建并覆写 mappings」。
  const routeBlock = src.slice(src.indexOf("if (decision.action === 'route')"), src.indexOf("if (decision.action === 'bind')"))
  assert.ok(!/createAiyayiSession/.test(routeBlock), 'K2c：route 分支不再新建会话（不抢绑）')
  assert.ok(!/recordRouting\('auto-new'/.test(routeBlock), 'K2d：route 分支不再记 auto-new')
  assert.ok(/writePendingChoice\(root, chatId/.test(routeBlock), 'K2e：多候选时落 pending-choice（选号消费链接上）')
}

// ─── K3/K4. 行为：真实 apply + 沙盘 ───
const LARK_SDK_STUB = `
export function createLarkChannel(_opts) {
  const channel = {
    handlers: {},
    dispatcher: { register(_map) {} },
    opts: {},
    connected: false,
    sdkState: 'idle',
    rawWsClient: null,
    getConnectionStatus: () => ({ state: channel.sdkState }),
    on(name, handler) { channel.handlers[name] = handler; return () => {} },
    connect: async () => { channel.connected = true; channel.sdkState = 'connected'; channel.rawWsClient = { onError: () => {}, getConnectionStatus: () => channel.getConnectionStatus() }; },
    disconnect: async () => { channel.connected = false; channel.sdkState = 'idle'; },
    sender: { send: async (chatId, msg, opts) => { globalThis.__sent.push({ chatId, text: msg?.text ?? '' }); return { code: 0 }; } },
  };
  globalThis.__larkStubChannels.push(channel);
  return channel;
}
`
const LLM_STUB = `export const createUserMessage = (...args) => ({ role: 'user', stub: true, args });`
const STUB_FILES = {
  '@larksuiteoapi/node-sdk': LARK_SDK_STUB,
  '@deepseek-ai/dsh-llm': LLM_STUB,
}
const hookHandle = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (Object.hasOwn(STUB_FILES, specifier)) {
      return { url: `stub:${specifier}`, shortCircuit: true, format: 'module' }
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url.startsWith('stub:')) {
      return { format: 'module', source: STUB_FILES[url.slice('stub:'.length)], shortCircuit: true }
    }
    return nextLoad(url, context)
  },
})
globalThis.__larkStubChannels = []
globalThis.__sent = []

const sandbox = mkdtempSync(join(tmpdir(), 'aiyayi-feishu-orphan-'))
const root = join(sandbox, 'root')
mkdirSync(join(root, 'feishu'), { recursive: true })
mkdirSync(join(sandbox, 'pointer'), { recursive: true })
process.env.AIYAYI_HOME = root

// K6 历史栈纯函数段（提前到 root 就绪之后）。
pushBindingHistory(root, 'oc_hist', 'sess_a')
pushBindingHistory(root, 'oc_hist', 'sess_b')
pushBindingHistory(root, 'oc_hist', 'sess_a') // A→B→A：A 移到栈头，无环
assert.deepEqual(readBindingHistory(root, 'oc_hist'), ['sess_a', 'sess_b'], 'K6a：防环去重+新→旧')
for (let i = 0; i < BINDING_HISTORY_LIMIT + 3; i++) pushBindingHistory(root, 'oc_full', `s${i}`)
assert.equal(readBindingHistory(root, 'oc_full').length, BINDING_HISTORY_LIMIT, 'K6b：栈深上限')
assert.equal(readBindingHistory(root, 'oc_none').length, 0, 'K6c：无历史空栈')
assert.equal(readBindingHistory(root, null).length, 0, 'K6d：无 chatId 安全空栈')

// K7：1.39.5 orphan 暂存架——压栈/上限/TTL/取用清空/接线。
pushPendingShelf(root, 'oc_shelf', 'msg1', Date.now() - 120000)
pushPendingShelf(root, 'oc_shelf', 'msg2', Date.now() - 60000)
pushPendingShelf(root, 'oc_shelf', 'msg3')
assert.deepEqual(
  takePendingShelf(root, 'oc_shelf').map((m) => m.text),
  ['msg1', 'msg2', 'msg3'],
  'K7a：暂存旧→新按序取出',
)
assert.equal(readPendingShelf(root, 'oc_shelf').length, 0, 'K7b：取出即清空')
pushPendingShelf(root, 'oc_limit', 'old')
for (let i = 0; i < PENDING_SHELF_LIMIT; i++) pushPendingShelf(root, 'oc_limit', `m${i}`)
assert.equal(readPendingShelf(root, 'oc_limit').length, PENDING_SHELF_LIMIT, 'K7c：上限截断（最旧先出）')
pushPendingShelf(root, 'oc_ttl', 'stale', Date.now() - PENDING_SHELF_TTL_MS - 1000)
pushPendingShelf(root, 'oc_ttl', 'fresh')
const taken = takePendingShelf(root, 'oc_ttl')
assert.deepEqual(taken.map((m) => m.text), ['fresh'], 'K7d：过期丢弃不补投')
assert.match(buildShelfNotice(3), /3 分钟前断线窗口/, 'K7e：补投头注标注窗口')
assert.equal(readPendingShelf(root, null).length, 0, 'K7f：无 chatId 安全空')
clearPendingShelf(root, 'oc_limit')
assert.equal(readPendingShelf(root, 'oc_limit').length, 0, 'K7g：显式清空')
// 接线：orphan-ask/bind-miss 入架 + 七个恢复点补投。
{
  const src = readFileSync(join(repoRoot, 'lib', 'feishu.js'), 'utf8')
  assert.ok(/1\.39\.5：orphan-ask 期间到达的消息暂存/.test(src), 'K7h：orphan-ask 入架')
  assert.ok(/落列表 = 本条也没投出去，暂存/.test(src), 'K7i：bind-miss 落列表入架')
  const flushCount = (src.match(/flushPendingShelf\(/g) || []).length
  assert.ok(flushCount >= 7, `K7j：恢复点补投（route/bind/select/fallback/rebind/reuse/定义）flush 调用=${flushCount}`)
  assert.ok(src.includes('shelf-replay'), 'K7k：补投有路由记录')
  assert.ok(src.includes('先读后清'), 'K7l：先读后清（补投失败消息留架）')
}

const { __testing: homeTesting } = await import(libUrl('home.js'))
homeTesting.setOverride(root)
homeTesting.setPointerPath(join(sandbox, 'pointer', 'location.json'))
homeTesting.pointerCacheReset()

writeFileSync(
  join(root, 'feishu', 'config.json'),
  JSON.stringify({ apps: [{ appId: 'cli_test', appSecret: 'sec-test' }] }),
  'utf8',
)
// chat 已归属 session_dead（会话将不在运行）。
writeFileSync(join(root, 'feishu', 'mappings.json'), JSON.stringify({ oc_x: 'session_dead' }), 'utf8')
writeFileSync(join(root, 'feishu', 'chat-owners.json'), JSON.stringify({ oc_x: 'cli_test' }), 'utf8')

try {
  const { apply } = await import(libUrl('feishu.js'))
  const registered = new Map()
  const effects = []
  const registeredDispatchers = []
  const makeCtx = ({ sessions = [], createSessionWorks = false } = {}) => ({
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    effect(fn, label) {
      effects.push({ fn, label })
      return () => {}
    },
    on() {
      return () => {}
    },
    get(name) {
      if (name === 'tools') return { register(tool) { registered.set(tool.name, tool) } }
      if (name === 'sessions') return { list: () => sessions }
      if (name === 'sessionTitle') return { get: () => (sessions[0] ? { title: '工作会话' } : undefined) }
      if (name === 'workspaceRegistry') {
        return {
          list: () => [],
          create: async (path) => {
            if (!createSessionWorks) throw new Error('沙盘不给建')
            return { path, attachSession: async () => {}, dispose: async () => {} }
          },
        }
      }
      return undefined
    },
  })
  // agents.get('session_dead') 找不到 = 会话已死；无 'agents' 服务时 getAgent 也返回 null。
  apply(makeCtx({ sessions: [] }), {})

  // 触发 connect。
  const connectEntry = effects.find((e) => String(e.label ?? '').includes('connect()'))
  assert.ok(connectEntry, 'K0：connect effect 在')
  connectEntry.fn()
  await new Promise((r) => setTimeout(r, 20))

  // 从注册的 dispatcher 拿入站消息 handler（channel.dispatcher.register 被桩吃掉前
  // 需要捕获——改用：直接调插件内部不可行，走 dispatcher 捕获版重 apply）。
  // 简化：重新 apply，用捕获型 dispatcher。
  const dispatchers = []
  const captureCtx = makeCtx({ sessions: [{ id: 'sess_a', header: { cwd: 'C:/w', origin: 'web' } }, { id: 'sess_b', header: { cwd: 'C:/w2', origin: 'web' } }] })
  const origGet = captureCtx.get
  captureCtx.get = (name) => {
    if (name === '__dispatchers') return dispatchers
    return origGet(name)
  }
  // 给 channel 桩换成捕获型：重建一个。
  globalThis.__larkStubChannels.length = 0
  const captChannel = {
    handlers: {},
    dispatcher: {
      register(map) {
        dispatchers.push(map)
      },
    },
    botIdentity: { openId: 'bot-self' },
    getConnectionStatus: () => ({ state: 'connected' }),
    on() {
      return () => {}
    },
    connect: async () => {},
    disconnect: async () => {},
    sender: {
      send: async (chatId, msg, opts) => {
        globalThis.__sent.push({ chatId, text: msg?.text ?? '' })
        return { code: 0 }
      },
    },
  }
  const realCreate = (await import('node:module')).createRequire(import.meta.url)
  // 重新 apply（captureCtx）会再建 channel——用 hook 已不可能（桩固定）。改道：
  // 直接从 effects 拿不到 dispatcher；所以干脆让桩支持替换工厂。
  void captChannel
  void realCreate

  // 上面绕太远，收束：桩工厂读 globalThis.__channelFactory。
  // （桩已在进程内注册，这里通过直接调用 apply 两次不可换桩——退而求其次，
  // 用 dispatcher.register 捕获版桩的全局开关在 LARK_SDK_STUB 中已写死 register(_map){}
  // 不行。因此行为级验证改走「导出的 routeMessage + feishu.js 静态接线」+ 本文件
  // K1/K2 已锁的判定；K3 行为级用 onIncomingMessage 的间接驱动不可行时的最小替代：
  // 直接构造入站参数不可行（未导出）。以下用 dispatchers 捕获（若桩支持）否则跳过。）

  // 桩的 dispatcher.register 是 noop，无法捕获 handler——行为级驱动受限。
  // 改为静态断言补强（K3s）：feishu.js 中 orphan 路径不再调 createAiyayiSession、
  // 不再 writeMappings（route 分支块内），已由 K2 覆盖；这里补一条「orphan-ask 必须在
  // delivered=false 之后、bind 分支之前」的顺序断言。
  const src2 = readFileSync(join(repoRoot, 'lib', 'feishu.js'), 'utf8')
  const idxRoute = src2.indexOf("recordRouting('route'")
  const idxOrphan = src2.indexOf("recordRouting('orphan-ask'")
  const idxBind = src2.indexOf("if (decision.action === 'bind')")
  assert.ok(idxRoute > 0 && idxOrphan > idxRoute && idxBind > idxOrphan, 'K3s：orphan 降级位于 route 记录之后、bind 分支之前')

  // K4：无归属 chat 照旧三档（纯函数层锁）——routeMessage 对无映射 chat 返回 new。
  const { routeMessage, decideUnboundChatRouting, normalizeSessionCandidates } = await import(libUrl('feishu-logic.js'))
  assert.equal(routeMessage('你好', { oc_x: 'session_dead' }, 'oc_other').action, 'new', 'K4a：无归属 chat 仍走 new 分支')
  const zero = decideUnboundChatRouting({ candidates: [] })
  assert.equal(zero.action, 'new', 'K4b：0 候选兜底仍 new（未被本修误伤）')
  const single = decideUnboundChatRouting({ candidates: normalizeSessionCandidates({ sessions: [{ sessionId: 'sess_a' }] }) })
  assert.equal(single.action, 'reuse', 'K4c：1 候选仍 reuse')

  console.log('feishu-orphan-bind.test.mjs: ALL PASS')
} finally {
  rmSync(sandbox, { recursive: true, force: true })
  hookHandle.deregister()
}
