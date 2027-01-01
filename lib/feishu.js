/**
 * aiyayi-feishu — 阿依娅伊的飞书桥接（宿主级服务插件）。
 *
 * 把飞书对话双向接进 aiyayi 会话：
 *  收：飞书长连接（WebSocket）收到 `im.message.receive_v1`，按自然语言指令
 *      决定绑到哪个 aiyayi 会话（指定/新建），映射持久化（chat_id → sessionId），
 *      消息经 `agent.followup(createUserMessage(...))` 投进会话。
 *  发：监听 `session/event` 总线上属于已绑定会话的 `assistant/message`，
 *      取最终文本，用飞书 `im/v1/messages` 发回对应 chat。
 *
 * 1.5.19：发件按扩展名分流——图片（jpg/jpeg/png/gif/bmp/webp/heic/ico/tif/tiff，
 * 大小写不敏感）走 SDK `{ image }`（先 POST /im/v1/images 拿 image_key，再发
 * msg_type=image，客户端直接显示成图）；其余一律 `{ file }`；图片上传/发送失败
 * 自动降级成文件发，不丢附件。混合附件按正文标记的原始顺序逐条发。
 * 1.5.18：飞书消息附件收发——收件按 SDK mergedEvent.resources 分支下载落盘
 * （详情接口兜底），投递文本并入保存/失败提示；发件支持 `[附件: 路径]`/
 * `[图片: 路径]` 标记（SDK OutboundSender 原生 {file}/{image}）。纯逻辑
 * （resources 归一化/下载编排/标记解析/回发编排）都在 feishu-logic.js。
 *
 * 这是跨会话的宿主级服务，不塞进任何 agent preset。配置文件与映射都落在
 * aiyayi 记忆根下 feishu/ 子目录（配置含 appId/appSecret，不入 git）。
 *
 * 依赖：@larksuiteoapi/node-sdk（长连接）+ @deepseek-ai/dsh-llm（createUserMessage），
 * 与 dsh-mnemon 同类，允许运行时解析 @deepseek-ai（宿主已提供该包）。
 * 纯逻辑（路由/映射/文本抽取/附件收发编排）在 feishu-logic.js，本文件只做连接与建会话。
 */
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { createLarkChannel } from '@larksuiteoapi/node-sdk'
import { resolveRoot } from './home.js'
import { registerOwnTool } from './own-tools.js'
import {
  appendInboundRouting,
  applyCardAction,
  buildNewSessionGuideText,
  buildNewSessionNotice,
  buildOrphanBindingPrompt,
  buildBindMissPrompt,
  buildQuestionCard,
  buildQuestionText,
  buildChooseSessionPrompt,
  buildPendingRebindNotice,
  buildReusedSessionNotice,
  buildSwitchPendingBindPrompt,
  buildWeixinOnboardText,
  clearPendingBind,
  collectIncomingAttachments,
  composeAnswerBatch,
  composeDeliveryText,
  createTokenManager,
  clearPendingChoice,
  decideNewSessionGuide,
  decidePendingBindUsable,
  decideSkipIntent,
  decideSwitchAsk,
  decideUnboundChatRouting,
  ensureFeishuDir,
  extractFeishuErrorCode,
  extractText,
  formatAnswerSummary,
  GUIDE_IDENTITY_TAG,
  isInjectedGuideText,
  isOutOfChatError,
  markGuided,
  matchOnboardIntent,
  matchSkipIntent,
  matchWeixinIntent,
  normalizeSessionCandidates,
  parseChoiceReply,
  PENDING_BIND_TTL_MS,
  pickAutoBindChat,
  readPendingChoice,
  writePendingChoice,
  mergeConfig,
  normalizeSessionQuery,
  readBindingHistory,
  pushBindingHistory,
  readPendingShelf,
  pushPendingShelf,
  clearPendingShelf,
  buildShelfNotice,
  migrateConfigFile,
  normalizeApps,
  parseQuestionReply,
  probeChatMembership,
  prunePendingQuestions,
  readChatOwners,
  readConfigFile,
  readGuided,
  readInboundRouting,
  readMappings,
  readPendingBind,
  readPendingQuestions,
  reverseLookup,
  createConnectState,
  describeConnectState,
  evaluateConnectHealth,
  noteConnectError,
  noteConnectEstablished,
  noteDisconnect,
  reconcileConnectState,
  routeMessage,
  sendReplyWithAttachments,
  shortSessionId,
  writeChatOwners,
  writeMappings,
  writePendingBind,
  writePendingQuestions,
} from './feishu-logic.js'
import {
  readRelaySessionSet,
  relayFlush,
  RELAY_CACHE_LIMIT,
} from './bridge-relay.js'

/** Loader 身份。 */
export const name = 'aiyayi-feishu'

/** 需要的宿主服务（与 dsh-webhook 的 WebhookRuntime 同一批）。 */
export const inject = [
  'agents',
  'agentPresets',
  'permissionPresets',
  'sessionTitle',
  'workspaceRegistry',
  'tools',
  // 1.5.33：枚举活跃会话（ctx.get('sessions').list()）——未绑定 chat 的三档复用决策要用。
  'sessions',
  // 1.39.3：候选收集的单一权威源——sessionQuery.listSessions()（live-preferred +
  // 持久化冷会话全量，宿主权威），替代「只看 attached live」的漏报口径。
  'sessionQuery',
  // 坑 #67：建会话要照 webhook 模板取默认模型选择，缺了建出的会话可能没有模型。
  'agentDefaultModel',
]

/** 本包根目录（feishu.js 在 lib/ 下，上一级就是包根）。 */
const PKG_DIR = join(dirname(fileURLToPath(import.meta.url)), '..')

/**
 * 坑 #68（2026-11-10 致命崩溃）：宿主 dsh-session 的 append 有重入保护——
 * 一次 publish 尚未结束时，任何新的 Session.append 都会抛
 * `session append cannot reenter while another append is being published`，
 * 宿主把这个错误升级为 fatal load failure、进程直接退出码 1。
 *
 * 触发链：turn/end 事件就发在宿主「本回合 append 发布完成」的收尾处；插件 effect 回调里
 * 同步/重入式地 `await agent.followup(...)`（= ReactLoopInbox.splice → mutate → 又一次
 * Session.append）→ 宿主 publish 尚未收尾时重入 append → 抛错。同理 agent/inbox/spliced
 * 也走 append，onboard 意图注入（maybeOnboardIntent）有相同风险。
 *
 * 两个修法结合（缺一不可）：
 *  1) `await yieldHostPublication()`——投递前让出宏任务，跳出宿主当前 publish 窗口；
 *  2) `safeDeliverToSession()` 包一层 catch——即使 append 再次失败（比如宿主又进了
 *     新一轮 publish），rejection 也不能逃逸成宿主 fatal（原代码 fire-and-forget 没 catch，
 *     unhandled rejection 沿 effect 回调链传播 → 宿主 fatal load failure）。
 * 注入是纯提示类文本，失败只记日志，不影响主流程。
 */
async function yieldHostPublication() {
  // 微任务 + 一个短宏任务，确保宿主的 publish 宏任务链已经收尾。
  await Promise.resolve()
  await new Promise((resolve) => setTimeout(resolve, 0))
}

/** deliverToSession 的「失败不逃逸」包装：任何 append 错误就地 catch，只记日志。 */
async function safeDeliverToSession(ctx, root, sessionId, messageId, text) {
  try {
    await yieldHostPublication()
    await deliverToSession(ctx, sessionId, messageId, text)
  } catch (error) {
    ctx.logger.warn(
      `aiyayi-feishu: 消息投递失败（宿主 append 可能仍在发布，已跳过）: ${String(error)}`,
    )
  }
}

/**
 * 主入口：宿主级服务插件。
 * @param {object} ctx - Cordis 上下文。
 * @param {object} config - patch 里的 config（appId/appSecret 等）。
 */
export function apply(ctx, config) {
  const { root } = resolveRoot()
  ensureFeishuDir(root)
  // 1.5.22：旧单 app 配置自动迁移为 apps 数组格式（先备份再原地改写；幂等，
  // 已是新格式/文件缺失/解析失败都不动文件）。
  const migration = migrateConfigFile(root)
  if (migration.migrated) {
    ctx.logger.info(
      `aiyayi-feishu: 旧单 app 配置已迁移为 apps 数组格式（appId=${migration.appId}，备份 ${migration.backup}）`,
    )
  } else if (migration.reason && migration.reason !== 'already-multi' && migration.reason !== 'missing') {
    ctx.logger.warn(`aiyayi-feishu: 配置迁移跳过（${migration.reason}）`)
  }
  const merged = mergeConfig(config, readConfigFile(root))
  // 1.5.22 多应用：apps 数组优先，旧顶层 appId/appSecret 自动当单应用包一层。
  const apps = normalizeApps(merged)
  // 工具 execute 时才用得到的基础设施句柄（先注册后建连——无凭证也要能 status 自查，
  // 所以用可变 holder 中转，连接层建好后回填）。
  const sendInfra = { connectStates: null, channels: null, resolveChannelForChat: null, sendViaOwner: null }

  // 先注册工具（即使没有凭证，aiyayi 也能用 feishu_status 自查绑定情况）。
  registerFeishuTools(ctx, root, merged, apps, sendInfra)

  // 改造 2+3：会话侧接入引导（与长连接无关——无凭证也注册：用户仍可表达「要接入」，
  // pending 落盘，等凭证配好后由 bot_p2p_chat_entered_v1 完成绑定）。
  ctx.effect(
    () =>
      ctx.on('session/event', (session, event) => {
        try {
          rememberSubagentSession(session) // 1.5.18-fix：子会话登记，供 pending 读侧校验。
          if (event.type === 'agent/inbox/spliced') {
            // 坑 #68：async 函数结果必须 .catch 掉（原 fire-and-forget 无 catch，
            // 内部 await 抛错 → unhandled rejection 沿 effect 回调传播 → 宿主 fatal）。
            maybeOnboardIntent(ctx, root, session, event).catch((error) => {
              ctx.logger.warn(`aiyayi-feishu: 接入意图处理失败: ${String(error)}`)
            })
            return
          }
          if (event.type === 'turn/end') {
            // 坑 #68：同上，且内部已包 yieldHostPublication + safeDeliverToSession。
            maybeGuideNewSession(ctx, root, session).catch((error) => {
              ctx.logger.warn(`aiyayi-feishu: 接入引导处理失败: ${String(error)}`)
            })
          }
        } catch (error) {
          ctx.logger.warn(`aiyayi-feishu: 接入引导处理失败: ${String(error)}`)
        }
      }),
    'aiyayi-feishu.onboard-guide()',
  )

  // 没有凭证就不启动长连接（日志提示，不报错）。
  if (apps.length === 0) {
    ctx.logger.warn(
      `aiyayi-feishu: 缺少应用凭证（feishu/config.json 的 apps 数组，或旧版顶层 appId/appSecret），长连接未启动。`,
    )
    return
  }

  const mappings = readMappings(root) // 进程内缓存 + 落盘（仅日志计数用）

  // ═══ 1.5.22 多应用多长连接 ═══
  // 每个应用一条独立 WS client（独立 tokenManager、独立自动重连——SDK WSClient
  // 默认 autoReconnect:true、重连循环按实例隔离），任一条断连不影响其他条。
  // 发送侧根因修复：飞书 p2p chat 归属是「应用」维度（非成员 app 对该 chat 一切
  // 收发都报 230002「Bot/User can NOT be out of the chat」），所以一切主动推送
  // 前必须先解析 chat→app 归属，用目标 chat 所属应用（= chat 成员）的凭证发送。
  const channels = new Map() // appId → LarkChannel
  // 1.5.35：连接状态由事件驱动回写（见 feishu-logic.js 的 createConnectState）。
  const connectStates = new Map() // appId → createConnectState() 结构
  for (const app of apps) {
    connectStates.set(app.appId, createConnectState())
  }

  // messageId 去重：同一 chat 若同时是多个 bot 的成员（群聊场景），同一条消息会
  // 从多条 WS 各推一次；只处理先到的一条，避免重复投递/重复回复。
  // 容量封顶防无界增长（Map 保持插入序，超限丢最旧）。
  const SEEN_MESSAGE_LIMIT = 2000
  const seenMessageIds = new Map() // messageId → 首见时间戳
  function markSeenOrDuplicate(messageId) {
    if (!messageId) return false
    if (seenMessageIds.has(messageId)) return true
    seenMessageIds.set(messageId, Date.now())
    if (seenMessageIds.size > SEEN_MESSAGE_LIMIT) {
      const oldest = seenMessageIds.keys().next().value
      if (oldest !== undefined) seenMessageIds.delete(oldest)
    }
    return false
  }

  // 入站事件到达即记录归属（权威自愈：事件从哪条 WS 来，该 chat 就属于哪个 app）。
  function recordChatOwner(chatId, appId) {
    const owners = readChatOwners(root)
    if (owners[chatId] === appId) return
    writeChatOwners(root, { ...owners, [chatId]: appId })
    ctx.logger.info(`aiyayi-feishu: 归属记录 chat=${chatId} → appId=${appId}`)
  }

  /**
   * chat → 应用归属解析（确定性机制，不靠盲试）：
   *  1) chat-owners.json 缓存命中且该 app 仍在本机配置里 → 直接用；
   *  2) 缓存未命中/指向已下线 app → 逐 app 成员探测
   *     （GET /open-apis/im/v1/messages 列表接口：code=0=成员，230002=非成员，
   *     2026-11-11 双 app 实锤判据；GET /im/v1/chats/{id} 两类 app 都 code=0，
   *     不是判据），命中即写缓存并返回该 channel；
   *  3) 全部探测成功但都不是成员 → { ok:'not-member' }（确定性否决）；
   *     有探测因网络/其他错误失败 → { ok:'probe-error' }（归属未知，不硬猜）。
   *  1.5.23：230002（非成员，probe 返回 member:false）与 230001（invalid
   *     container_id，chat 不存在/伪造，probe 抛错）都是飞书的确定性答案，
   *     同判 not-member——绑一个不存在的 chat 与绑非成员 chat 同样无意义。
   */
  async function resolveChannelForChat(chatId) {
    const owners = readChatOwners(root)
    const recorded = owners[chatId]
    if (recorded && channels.has(recorded)) {
      return { ok: 'resolved', appId: recorded, channel: channels.get(recorded) }
    }
    const errors = []
    let anyProbed = false
    for (const app of apps) {
      anyProbed = true
      try {
        const result = await probeChatMembership({
          domain: app.domain || merged.domain,
          appId: app.appId,
          appSecret: app.appSecret,
          chatId,
        })
        if (result.member) {
          writeChatOwners(root, { ...readChatOwners(root), [chatId]: app.appId })
          return { ok: 'resolved', appId: app.appId, channel: channels.get(app.appId) }
        }
      } catch (error) {
        // 1.5.23：230001 invalid container_id（chat 不存在/伪造）是确定性"不可绑"
        // 证据，与 230002 同判——不计入探测故障，直接视为该 app 非成员。
        if (extractFeishuErrorCode(error) === 230001) continue
        errors.push(`appId=${app.appId}: ${String(error)}`)
      }
    }
    if (errors.length > 0) return { ok: 'probe-error', errors }
    return anyProbed ? { ok: 'not-member' } : { ok: 'probe-error', errors: ['无可探测的应用'] }
  }

  function describeOwnership(resolved) {
    if (resolved.ok === 'not-member') return '没有任何已配置飞书应用是该 chat 的成员'
    if (resolved.ok === 'probe-error') return `归属探测失败（${resolved.errors.join('；')}）`
    return '未知归属状态'
  }

  /**
   * 经归属解析发送简单 payload（纯文本/卡片——失败重试无重复副作用）。
   * 发送报 230002 → 归属缓存失效自愈：清缓存重探，换正确 app 重试一次。
   * （附件编排 sendReplyWithAttachments 不走这里：逐项内部消化失败，
   *   230002 时无法确认已发出多少，盲试可能重发——归属解析已前置保证正确性。）
   */
  async function sendViaOwner(chatId, payload, opts, label) {
    let resolved = await resolveChannelForChat(chatId)
    if (resolved.ok !== 'resolved') {
      throw new Error(`${label} 无法发送 chat=${chatId}：${describeOwnership(resolved)}`)
    }
    try {
      return await resolved.channel.sender.send(chatId, payload, opts)
    } catch (error) {
      if (!isOutOfChatError(error)) throw error
      ctx.logger.warn(
        `aiyayi-feishu: ${label} 报 230002（归属缓存失效），失效重探后重试 chat=${chatId}`,
      )
      const owners = readChatOwners(root)
      delete owners[chatId]
      writeChatOwners(root, owners)
      resolved = await resolveChannelForChat(chatId)
      if (resolved.ok !== 'resolved') throw error
      return await resolved.channel.sender.send(chatId, payload, opts)
    }
  }

  // appId → channel 直查（卡片就地刷新用：卡片是谁发的就必须用谁的凭证 patch）。
  const channelForApp = (appId) => (appId && channels.get(appId)) || null
  // 回填工具层句柄（feishu_status 报每条长连接状态；feishu_bind 发送前探测归属）。
  sendInfra.connectStates = connectStates
  // 1.5.35：status 读时用 channel.getConnectionStatus() 对账（事件可能漏记）。
  sendInfra.channels = channels
  sendInfra.resolveChannelForChat = resolveChannelForChat
  // 1.5.39：feishu_bind 绑定成功后要主动往该 chat 发对接成功消息——复用
  // sendViaOwner（自带 230002 归属缓存失效自愈重试），不在工具里重造发送轮子。
  sendInfra.sendViaOwner = sendViaOwner

  for (const app of apps) {
    // per-app domain 优先于全局域；tokenManager 每 app 独立（token 缓存互不串号）。
    const appDomain = app.domain || merged.domain
    const getTenantAccessToken = createTokenManager({
      domain: appDomain,
      appId: app.appId,
      appSecret: app.appSecret,
    })
    let channelRef = null
    const onMessage = async (mergedEvent) => {
      try {
        await onIncomingMessage(ctx, channelRef, mergedEvent, merged, root, getTenantAccessToken, {
          app,
          domain: appDomain,
          markSeenOrDuplicate,
          recordChatOwner,
          channelForApp,
        })
      } catch (error) {
        ctx.logger.warn(`aiyayi-feishu: 处理入站消息失败 appId=${app.appId}: ${String(error)}`)
      }
    }
    const channel = createLarkChannel({
      appId: app.appId,
      appSecret: app.appSecret,
      domain: appDomain,
      transport: 'websocket',
      handlers: { message: onMessage },
    })
    channelRef = channel
    // 坑 #58：@larksuiteoapi/node-sdk 1.76.0 的 createLarkChannel/LarkChannel 构造函数
    // 不读 opts.handlers（SDK lib/index.js:106879 只设 this.handlers={}，107359 原样 new
    // 后返回），传进去的 handlers 被整个丢弃——每条消息 ACK 后在 onMessage 处静默 no-op、
    // 零日志（飞书后台事件日志却显示 SUCCESS）。handlers.message 在派发时才读取，
    // 所以必须在返回的 channel 上显式补接线。
    channel.handlers.message = onMessage
    // 卡片按钮点击：SDK 的长连接默认已注册 `card.action.trigger`（SDK lib/index.js:107291），
    // 但派发只在 `handlers.cardAction` 存在时才真正调业务（107297-107299），
    // 且构造参数里的 handlers 会被丢弃（见上一条坑 #58 同源，106879）。所以显式挂。
    channel.handlers.cardAction = async (event) => {
      try {
        await onCardAction(ctx, channel, event, root, channelForApp)
      } catch (error) {
        ctx.logger.warn(`aiyayi-feishu: 卡片点击处理失败 appId=${app.appId}: ${String(error)}`)
      }
    }

    // 改造 1（1.5.19）：用户进入与 bot 的 P2P 单聊事件（im.chat.access_event.
    // bot_p2p_chat_entered_v1，权限要求=无，事件体含 chat_id + operator_id open_id）。
    // SDK 长连接默认只订阅 im.message.receive_v1 / card.action.trigger / reaction /
    // bot.added / drive.notice，不在默认列表里——直接向 channel.dispatcher 补注册
    // （SDK EventDispatcher.register 幂等；connect() 时 registerDispatcherHandlers
    // 只注册固定类型，不会覆盖我们的 key）。
    // 有待接入目标会话（pending-bind.json）→ 自动写 mappings[chat_id]=目标 sessionId
    // 并清除待接入标记、回复确认；无待接入目标 → 仅记录归属不绑定。
    // 1.5.22：每条长连接各自注册；事件从哪条 WS 来就用哪条回（该 app 必是 chat 成员）。
    channel.dispatcher.register({
      'im.chat.access_event.bot_p2p_chat_entered_v1': async (raw) => {
        try {
          const chatId = raw?.event?.chat_id
          if (!chatId) return
          recordChatOwner(chatId, app.appId)
          const pending = readPendingBind(root)
          if (!pending?.sessionId) {
            ctx.logger.info(
              `aiyayi-feishu: 用户进入单聊 chat=${chatId} appId=${app.appId}（无待接入目标，仅记录）`,
            )
            return
          }
          // 1.5.18-fix：待接入目标若指向子智能体，丢弃并清标记。
          // 否则真人 chat 会被绑到一个跑完即休眠的 worker，之后每条飞书消息都投进死会话。
          if (subagentSessions.has(pending.sessionId)) {
            clearPendingBind(root)
            ctx.logger.warn(
              `aiyayi-feishu: 待接入目标 ${pending.sessionId} 是子智能体，已丢弃，不绑定 chat=${chatId}`,
            )
            return
          }
          // 时效：待接入目标超过 PENDING_BIND_TTL_MS 视为过期，清除后不自动绑定。
          if (Date.now() - (pending.createdAt || 0) > PENDING_BIND_TTL_MS) {
            clearPendingBind(root)
            ctx.logger.info(
              `aiyayi-feishu: 待接入目标已过期（会话 ${pending.sessionId}），清除，不自动绑定 chat=${chatId}`,
            )
            return
          }
          const refreshed = readMappings(root)
          refreshed[chatId] = pending.sessionId
          writeMappings(root, refreshed)
          pushBindingHistory(root, chatId, pending.sessionId)
          clearPendingBind(root)
          ctx.logger.info(
            `aiyayi-feishu: 用户进入单聊 chat=${chatId}（appId=${app.appId}），已自动接入会话 ${pending.sessionId}`,
          )
          await replyToChat(
            channel,
            chatId,
            null,
            `已自动接入 aiyayi 会话 ${pending.sessionId}，现在可以直接在手机飞书上找我啦。`,
          )
        } catch (error) {
          ctx.logger.warn(`aiyayi-feishu: bot_p2p_chat_entered_v1 处理失败: ${String(error)}`)
        }
      },
    })

    channels.set(app.appId, channel)
  }

  /**
   * 1.5.35：把 SDK 的连接事件接到状态机上（事件驱动回写，替换 1.5.34 的「只置一次
   * true、从不回写」）。
   *
   * SDK 证据（@larksuiteoapi/node-sdk 1.76.0，lib/index.js）：
   *  - `WSClient` 构造参数收 `onReady/onError/onReconnecting/onReconnected`
   *    （102422），存到实例字段（102446-102449）。
   *  - `reConnect()` 里：`this.logger.info('[ws]','reconnect')` 之后
   *    `if (this.hasEverConnected) safeInvoke('onReconnecting', ...)`（102759-102762）；
   *    重连循环成功时 `safeInvoke('onReconnected', ...)`（102787-102792）；
   *    重试耗尽 / 不可恢复错误时 `safeInvoke('onError', ...)`（102735-102741、102800-102815）。
   *  - `createLarkChannel` 建 WSClient 时把 `onReconnecting/onReconnected` 转成
   *    `handlers.reconnecting/reconnected`（106988-106989），即公开 API
   *    `channel.on('reconnecting'|'reconnected', fn)`（107021-107032）。
   *  - **`onError` 没有被转发**（106981-106986 只在首次握手前 reject connect()，
   *    之后重试耗尽的 onError 无处可去）。所以错误改从
   *    `channel.rawWsClient.onError` 上**再包一层**拿（rawWsClient 在 106961 建、
   *    公开字段），插件侧包装不改 SDK 行为。
   *  - 兜底：`channel.getConnectionStatus()`（107017-107020 → WSClient 102982）
   *    给出 {state:'connected'|'reconnecting'|'connecting'|'idle'|'failed',
   *    lastConnectTime, nextConnectTime, reconnectAttempts}，读 status 时对账。
   *  - 注意：SDK 的 `safeInvoke` 会吞掉回调异常（102543-102552），所以回调里
   *    必须自己 try/catch + 日志，否则出错无声。
   */
  function wireConnectEvents(appId, channel, state) {
    // ① 重连开始（= 已经断开）。SDK 只在「曾经连上过」时才发这个事件。
    channel.handlers.reconnecting = () => {
      try {
        noteDisconnect(state, { reason: 'ws-reconnecting' })
        ctx.logger.warn(`aiyayi-feishu: 长连接断开、SDK 自动重连中 appId=${appId}`)
      } catch (error) {
        ctx.logger.warn(`aiyayi-feishu: reconnecting 事件处理失败: ${String(error)}`)
      }
    }
    // ② 重连成功。
    channel.handlers.reconnected = () => {
      try {
        noteConnectEstablished(state, { reconnected: true })
        const health = evaluateConnectHealth(state)
        ctx.logger.info(
          `aiyayi-feishu: 长连接已重连 appId=${appId}（累计 ${state.reconnectCount} 次，5 分钟内 ${health.reconnectsInWindow} 次）`,
        )
        if (health.hint) ctx.logger.warn(`aiyayi-feishu: ${health.hint} appId=${appId}`)
      } catch (error) {
        ctx.logger.warn(`aiyayi-feishu: reconnected 事件处理失败: ${String(error)}`)
      }
    }
    // ③ 错误：SDK 没把 WSClient.onError 转成 channel handler，这里直接包最底层
    //    实例字段（connect() 之后才存在；它自己的 onError 由 SDK 在 106981 设置，
    //    仅用于首次握手 reject，重连期的 onError 那时已 settled → 落空）。
    const raw = channel.rawWsClient
    if (raw && typeof raw === 'object') {
      const sdkOnError = raw.onError
      raw.onError = (error) => {
        try {
          noteConnectError(state, { error })
          ctx.logger.warn(`aiyayi-feishu: 长连接错误 appId=${appId}: ${String(error?.message ?? error)}`)
        } catch (inner) {
          ctx.logger.warn(`aiyayi-feishu: onError 事件处理失败: ${String(inner)}`)
        }
        try {
          if (typeof sdkOnError === 'function') sdkOnError(error)
        } catch (inner) {
          ctx.logger.warn(`aiyayi-feishu: SDK 原 onError 抛错: ${String(inner)}`)
        }
      }
    }
  }

  // 建立长连接：所有应用并发 connect，互不等待；任一条失败只记该 app 的状态，
  // 不影响其他条（SDK 每 channel 独立自动重连循环，断连自愈）。
  ctx.effect(
    () => {
      for (const [appId, channel] of channels) {
        const state = connectStates.get(appId)
        channel
          .connect()
          .then(() => {
            noteConnectEstablished(state)
            ctx.logger.info(`aiyayi-feishu: 长连接已建立 appId=${appId}`)
            // 事件接线放在 connect() 成功之后：rawWsClient 此时才建好（106961），
            // 而 handlers.reconnecting/reconnected 是幂等赋值，晚接也不会漏掉
            // 之后的重连（首次握手前的 onReady 已由 connect() 的 resolve 覆盖）。
            wireConnectEvents(appId, channel, state)
          })
          .catch((error) => {
            noteConnectError(state, { error })
            ctx.logger.warn(`aiyayi-feishu: 飞书长连接失败 appId=${appId}: ${String(error)}`)
          })
      }
      return () => {
        // 插件卸载：状态先落成断开（免得热重启窗口里 status 还报在线）。
        for (const state of connectStates.values()) {
          noteDisconnect(state, { reason: 'plugin-dispose' })
        }
        // 防御：SDK disconnect() 在 WS 未初始化时返回 undefined（SDK 107014 行注释），
        // 直接 .catch 会 TypeError。包一层 Promise.resolve。
        for (const channel of channels.values()) {
          Promise.resolve(channel.disconnect()).catch(() => {})
        }
      }
    },
    'aiyayi-feishu.connect()',
  )

  // 1.5.19 卡片问答：把自己挂到宿主的 user-questions waterfall 上。
  // 宿主的契约（asar dsh-user-questions/lib/index.js:709-712）：
  //   ctx.waterfall(scopeTarget(agent, agent), 'user-questions/request', request, noAnswerer)
  // 监听者拿到 (request, next)，返回答案即「认领」，调 next() 表示交给下游
  // （桌面 GUI 的 answerer 在 dsh-client-ui-user-questions ：asar .../lib/client.js:2277）。
  // 所以这里必须排在 GUI 前面才能抢到——用 prepend。
  registerQuestionAnswerer(ctx, { sendViaOwner, resolveChannelForChat, channelForApp }, root)

  // 回发：监听 host 级 session/event 总线，只处理属于已绑定会话的 assistant 消息。
  // 同一轮 turn 里 assistant/message 是按 step 渐进追加的（每个 step 一条），多文本段
  // 累积合并（坑 #73，1.5.26 修复：不能覆盖式存，否则 turn/end 只发出最后一段）；
  // 防刷屏设计仍保留 turn/end 单条回发（坑 #63）；turn/start 时冲掉上一轮残留。
  const pendingReplies = new Map() // sessionId → 累积 assistant 文本（多段以 \n\n 合并）
  // 中继邮差（aiyayi-bridge DESIGN.md §14.5）：清单内会话的回复 turn/end 时
  // POST 给桥中继端点，失败进缓存下轮合并。清单/端口文件/密钥都由外部配置。
  const bridgeRelayCfg = merged.bridgeRelay || {}
  const relaySessionSet = () =>
    bridgeRelayCfg.enabled === false ? new Set() : readRelaySessionSet(root)
  const relayCache = new Map() // sessionId → 失败缓存 texts（上限 RELAY_CACHE_LIMIT 丢最旧）
  const relayFlushSession = (sessionId, texts) => {
    // 坑 #68 口径：fire-and-forget 的 POST 绝不让 rejection 逃逸成宿主 fatal。
    // 原文不落日志：log 只带 sessionId 截断与条数（bridge-relay 内保证）。
    void relayFlush({
      sessionSet: relaySessionSet(),
      cache: relayCache,
      bridgeDir: bridgeRelayCfg.bridgeDir || '',
      secret: bridgeRelayCfg.secret || '',
      sessionId,
      texts,
      log: (m) => ctx.logger.info(`aiyayi-feishu: ${m}`),
    }).catch(() => {})
  }
  const flushReply = (sessionId) => {
    const text = pendingReplies.get(sessionId)
    pendingReplies.delete(sessionId)
    // 中继腿：清单内会话即使未绑飞书 chat 也照发（桥绑定表是唯一权威）。
    if (text) relayFlushSession(sessionId, [text])
    if (!text) return
    // 每次发送前重读映射，避免 feishu_bind / 入站绑定新增后 relay 漏发。
    const chatId = reverseLookup(readMappings(root), sessionId)
    if (!chatId) return
    // 1.5.22 根因修复：回发前先解析 chat→app 归属，用目标 chat 所属应用的凭证发——
    // 非成员 app 发送必 230002（2026-11-11 实锤的根因类别）。
    // 1.5.18/1.5.19：回发支持 [附件: <路径>] / [图片: <路径>] 标记——逐条按扩展名
    // 分流（图片→msg_type=image，其他→file，失败降级），再发剥离标记后的正文
    // （编排见 feishu-logic.sendReplyWithAttachments）。附件编排不盲试重发
    // （230002 时无法确认已发出多少），归属解析已前置保证正确性。
    void (async () => {
      const resolved = await resolveChannelForChat(chatId)
      if (resolved.ok !== 'resolved') {
        ctx.logger.warn(`aiyayi-feishu: 回发 ${chatId} 失败：${describeOwnership(resolved)}`)
        return
      }
      try {
        await sendReplyWithAttachments(resolved.channel, chatId, text, ctx.logger)
      } catch (error) {
        if (!isOutOfChatError(error)) {
          ctx.logger.warn(`aiyayi-feishu: 回发 ${chatId} 失败: ${String(error)}`)
          return
        }
        // 归属缓存失效自愈：清缓存重探换 app 重试一次。
        ctx.logger.warn(`aiyayi-feishu: 回发 ${chatId} 报 230002，失效重探后重试`)
        const owners = readChatOwners(root)
        delete owners[chatId]
        writeChatOwners(root, owners)
        const retry = await resolveChannelForChat(chatId)
        if (retry.ok !== 'resolved') {
          ctx.logger.warn(`aiyayi-feishu: 回发重试放弃：${describeOwnership(retry)}`)
          return
        }
        try {
          await sendReplyWithAttachments(retry.channel, chatId, text, ctx.logger)
        } catch (retryError) {
          ctx.logger.warn(`aiyayi-feishu: 回发重试仍失败: ${String(retryError)}`)
        }
      }
    })().catch((error) => {
      ctx.logger.warn(`aiyayi-feishu: 回发编排异常: ${String(error)}`)
    })
  }
  ctx.effect(
    () =>
      ctx.on('session/event', (session, event) => {
        try {
          const sessionId = session.id
          if (event.type === 'assistant/message') {
            // 坑 #62：宿主 assistant/message 事件的载荷在 event.data.message（宿主消费者
            // asar 59377/301690 行均读 event.data.message.content），event.message 不存在——
            // 之前的 role 检查恒为 false，回复永远发不出去。
            const message = event.data?.message
            if (!message) return
            // 坑 #72：模型分段输出时首尾片段常带 \n，extractText 原样拼出首行/尾行空行，
            // 飞书卡片里就看到正文上下多出空行（无附件标记的路径最明显）。
            // 这里 trim 掉首尾空白（只动首尾，中间空行原样保留）。
            const text = extractText(message).trim()
            if (!text) return
            const chatId = reverseLookup(readMappings(root), sessionId)
            if (!chatId) return // 没绑定的会话不攒（避免内存堆积）
            // 1.5.26 修复：按 step 渐进追加（同 sessionId 多条 assistant/message 顺序累积），
            // 不能覆盖式 set——否则 turn/end 只发出最后一段，前面文本段全丢。
            const prev = pendingReplies.get(sessionId)
            pendingReplies.set(sessionId, prev ? prev + '\n\n' + text : text)
            return
          }
          if (event.type === 'turn/end') {
            flushReply(sessionId)
            return
          }
          if (event.type === 'turn/start') {
            // 上一轮若因异常没等到 turn/end，这里兜底冲掉残留。
            flushReply(sessionId)
          }
        } catch (error) {
          ctx.logger.warn(`aiyayi-feishu: session/event 处理失败: ${String(error)}`)
        }
      }),
    'aiyayi-feishu.reply-relay()',
  )

  ctx.logger.info(
    `aiyayi-feishu: 已就绪，记忆根 ${root}（${apps.length} 个应用长连接，已绑定 ${Object.keys(mappings).length} 个 chat）`,
  )
}

/**
 * 1.5.18-fix：已知的子会话 id（检索员 / 执行体）。session/event 里被动收集——
 * 会话一旦发过任何事件就登记进来，供 pending-bind 读侧校验使用。
 * 上限 256 条，超出丢最旧（Map 保持插入序），防长期运行无界增长。
 */
const MAX_SUBAGENT_IDS = 256
const subagentSessions = new Map()
function rememberSubagentSession(session) {
  const header = session?.header ?? {}
  const isChild = header.origin === 'subagent' || typeof header.parentSession === 'string'
  const id = session?.id ?? header.id
  if (!isChild || !id) return
  if (subagentSessions.has(id)) subagentSessions.delete(id) // 重新插入 → 变最新
  subagentSessions.set(id, true)
  if (subagentSessions.size > MAX_SUBAGENT_IDS) {
    const oldest = subagentSessions.keys().next().value
    if (oldest !== undefined) subagentSessions.delete(oldest)
  }
}

/**
 * 子智能体不是「对话对象」：它没有真人体感，给它注入接入引导只会污染它的上下文，
 * 把它的 pending-bind 绑到真人 chat 更会把整个聊天投进一个跑完即休眠的 worker。
 * 判据与 lib/presence.js:133 / :292 保持一致。
 * @param {object} session - session/event 广播的会话对象（带 header）。
 * @returns {boolean}
 */
function isSubagentSession(session) {
  const header = session?.header ?? {}
  return header.origin === 'subagent' || typeof header.parentSession === 'string'
}

/**
 * 收一条入站消息：按自然语言指令决定绑定/新建/投递。
 * 1.5.18：非 bind 分支先做附件收集下载（bind 只写映射不投递，无需下载），
 * 保存/失败提示并进投递文本；下载失败不阻断消息投递。
 * 1.5.22：route = { app, domain, markSeenOrDuplicate, recordChatOwner }——
 * 事件从哪条长连接来就带哪个 app 的身份（该 app 必是此 chat 成员）；
 * 到达即记录归属 + messageId 去重（同群双 bot 场景同一条消息会推到多条 WS）。
 */
async function onIncomingMessage(
  ctx,
  channel,
  mergedEvent,
  merged,
  root,
  getTenantAccessToken,
  route,
) {
  const chatId = mergedEvent.chatId
  const messageId = mergedEvent.messageId
  const rawText = mergedEvent.content || ''
  if (!chatId) return
  const appId = route?.app?.appId ?? null
  // 1.39.3：绑定落盘的统一入口——mappings 权威 + per-chat 绑定历史栈同步入栈
  // （防环/上限在 pushBindingHistory 内部；正常连接过的会话是切会话失败时的回家路）。
  const bindChatTo = (sessionId) => {
    const refreshed = readMappings(root)
    refreshed[chatId] = sessionId
    writeMappings(root, refreshed)
    pushBindingHistory(root, chatId, sessionId)
    return refreshed
  }
  // 1.39.5：orphan/断线窗口的消息暂存架——绑定恢复（任何 bindChatTo 生效点、
  // 或原会话 route 重新投通）时按序补投并标注断线窗口；TTL 30 分钟、上限 5 条。
  const flushPendingShelf = async (sessionId) => {
    try {
      const now = Date.now()
      // 先读后清：全部补投成功才清架（中途失败消息留架等下次触发）。
      const shelfAll = readPendingShelf(root, chatId)
        .filter((m) => m && typeof m.text === 'string' && typeof m.at === 'number' && now - m.at <= PENDING_SHELF_TTL_MS)
      if (shelfAll.length === 0) return
      const shelf = [...shelfAll].reverse() // 存储新→旧，补投旧→新
      const oldestAt = shelf[0]?.at ?? now
      const minutesAgo = Math.max(1, Math.round((now - oldestAt) / 60000))
      await replyToChat(channel, chatId, null,
        `${buildShelfNotice(minutesAgo)}共 ${shelf.length} 条，已按序补投到 ${shortSessionId(sessionId)}。`)
      for (const msg of shelf) {
        await deliverToSession(ctx, sessionId, null, `〔飞书·暂存补投〕\n${msg.text}`)
      }
      clearPendingShelf(root, chatId)
      recordRouting('shelf-replay', sessionId)
    } catch (error) {
      // 补投失败不阻断主流程：消息留架上等下次触发。
      ctx.logger.warn(`aiyayi-feishu: 暂存补投失败（忽略）: ${String(error)}`)
    }
  }

  // 1.5.35：入站路由回看记录——每条消息路由落点（绑定/复用/新建/待选）都记一条，
  // 供 feishu_status 的 inboundRouting 字段查证「消息到底进了哪个会话」。不阻塞主流程。
  const recordRouting = (action, sessionId = null) => {
    try {
      appendInboundRouting(root, { at: Date.now(), chatId, appId, action, sessionId })
    } catch (error) {
      ctx.logger.warn(`aiyayi-feishu: 记录入站路由失败: ${String(error)}`)
    }
  }

  // 1.5.22：归属记录（权威自愈）+ 跨 WS 去重。去重必须先于归属记录之外的一切处理。
  route?.recordChatOwner?.(chatId, appId)
  if (route?.markSeenOrDuplicate?.(messageId)) {
    ctx.logger.info(`aiyayi-feishu: 跳过重复消息 ${messageId}（其他应用长连接已处理）`)
    return
  }

  // 坑 #66：机器人自己发出的消息也会以 im.message.receive_v1 推回来（同样进 handler），
  // 若不跳过就会把「已新建并接入…」「正式回答」当成用户输入再喂给会话 → 自问自答死循环。
  // 判据：normalize 出的 senderId 与机器人自身 open_id 相同（LarkChannel.botIdentity 在
  // connect() 时由 fetchBotIdentity 填充；SDK 未公开 getter，直接读实例字段）。
  const botOpenId = channel.botIdentity?.openId ?? null
  if (botOpenId && mergedEvent.senderId === botOpenId) {
    ctx.logger.info(`aiyayi-feishu: 跳过机器人自身消息 ${messageId}`)
    return
  }
  // 入站痕迹：排障时能直接确认「帧到达 + 路由决策」。
  ctx.logger.info(
    `aiyayi-feishu: 收到消息 chat=${chatId} msg=${messageId} type=${mergedEvent.rawContentType ?? '?'} text=${JSON.stringify((rawText || '').slice(0, 40))}`,
  )

  // 1.5.19 卡片问答：有待答提问时，先尝试把这条消息当成「文字答案」消费。
  // 必须排在路由之前——否则用户回的「2」会被当普通消息投给会话，提问永远等不到答案。
  // 解析不出答案（普通聊天正文）时返回 false，照常走路由，行为与 1.5.18 一致。
  try {
    const consumed = await tryAnswerByText(ctx, channel, root, chatId, messageId, rawText, route?.channelForApp)
    if (consumed) return
  } catch (error) {
    ctx.logger.warn(`aiyayi-feishu: 文字回答处理失败（继续按普通消息投递）: ${String(error)}`)
  }

  const mappings = readMappings(root) // 每次重读，避免多 chat 并发写丢

  // 1.5.33：先消费「多活跃会话 → 等用户选一个」的待选回复。
  // 必须排在 routeMessage 之前：否则用户回的「2」会被当普通正文走 new 分支。
  // 只认纯序号（`2` / `选2` / `绑定会话 2`）；`绑定会话 sess-abc` 这种真 id 不抢。
  try {
    const choice = parseChoiceReply(rawText, readPendingChoice(root, chatId))
    if (choice?.kind === 'select') {
      clearPendingChoice(root, chatId)
      const agent = getAgent(ctx, choice.sessionId)
      if (!agent) {
        await replyToChat(
          channel,
          chatId,
          messageId,
          `会话 ${choice.label} 已经不在运行了。再说一句我把最新列表发给你。`,
        )
        return
      }
      const refreshed = readMappings(root)
      refreshed[chatId] = choice.sessionId
      bindChatTo(choice.sessionId)
      recordRouting('select', choice.sessionId)
      await replyToChat(channel, chatId, messageId, `已把本对话接入：${choice.label}。`)
      await flushPendingShelf(choice.sessionId)
      return
    }
    if (choice?.kind === 'expired') {
      clearPendingChoice(root, chatId)
      await replyToChat(channel, chatId, messageId, '那份会话列表已经过期了。再说一句我重新给你列一遍。')
      return
    }
    if (choice?.kind === 'out-of-range') {
      await replyToChat(channel, chatId, messageId, `没有第 ${String(rawText).trim()} 个，列表里一共 ${choice.count} 个。`)
      return
    }
  } catch (error) {
    ctx.logger.warn(`aiyayi-feishu: 处理会话选择失败（继续按普通消息路由）: ${String(error)}`)
  }

  const decision = routeMessage(rawText, mappings, chatId)

  // 1.5.18 附件收件：非 bind 分支收集下载附件，把结果并进投递文本。
  // 单文件失败只追加失败括注不阻断（collectIncomingAttachments 内部消化）；
  // 这里再兜一层整体异常，保证附件链路的任何意外都不影响纯文本投递。
  let attach = null
  if (decision.action !== 'bind') {
    try {
      attach = await collectIncomingAttachments({
        logger: ctx.logger,
        mergedEvent,
        root,
        // 1.5.22：per-app 域优先（app.domain || 全局 merged.domain），token 也是该 app 的。
        domain: route?.domain || merged.domain,
        getTenantAccessToken,
      })
    } catch (error) {
      ctx.logger.warn(`aiyayi-feishu: 附件处理异常（已降级为纯文本投递）: ${String(error)}`)
    }
  }
  // 空文本消息不再投空块：composeDeliveryText 在全空时给有意义的占位提示。
  const deliveryText = composeDeliveryText(rawText, attach, messageId)

  if (decision.action === 'route') {
    const delivered = await deliverToSession(ctx, decision.sessionId, messageId, deliveryText)
    // 1.6.1 批B：已绑定 chat 的切换提示。缺口——用户在会话 X 说「接飞书」后
    // （pending-bind={sessionId:X}），在已绑定到会话 Y 的 chat 里直接发消息，
    // 旧代码静默投给 Y，X 不知情。这里投递成功后拦截一次：pending 有效且
    // ≠当前目标时，把 [Y, X] 写进待选（复用 parseChoiceReply 消费链，零新路由
    // 状态）、回提示让用户回「2」切换，然后立即 clearPendingBind（防每条消息
    // 重复刷屏）。判据与 bot_p2p_chat_entered_v1 的 L416-432 先例对齐。
    // 时序：先投递后提示——提示文案说"本条消息已照常投给 Y"，必须是真的；
    // 投递失败（Y 已死）就不提示，让 auto-new 自愈分支接管，不制造"回1留Y"
    // 却 Y 已死的悬空选项。
    if (delivered) {
      try {
        if (!readPendingChoice(root, chatId)) {
          // 已有活跃待选列表（多活跃 choose 分支写的）时不覆盖，别把用户的编号弄乱。
          const switchCall = decideSwitchAsk(readPendingBind(root), decision.sessionId, {
            isSubagent: (id) => subagentSessions.has(id),
            alive: (id) => getAgent(ctx, id) !== null,
          })
          if (switchCall.ask) {
            writePendingChoice(root, chatId, {
              candidates: [
                { sessionId: decision.sessionId, label: `当前会话 ${shortSessionId(decision.sessionId)}` },
                { sessionId: switchCall.pendingSessionId, label: `待接入会话 ${shortSessionId(switchCall.pendingSessionId)}` },
              ],
              createdAt: Date.now(),
            })
            await replyToChat(
              channel,
              chatId,
              messageId,
              buildSwitchPendingBindPrompt(decision.sessionId, switchCall.pendingSessionId),
            )
            recordRouting('switch-ask', decision.sessionId)
            // 提示已发出 → 立即清待接入目标（防下一条消息再刷一遍提示）。
            clearPendingBind(root)
          }
        }
      } catch (error) {
        ctx.logger.warn(`aiyayi-feishu: 切换提示处理失败（不影响本次投递）: ${String(error)}`)
      }
    }
    recordRouting('route', decision.sessionId)
    if (delivered) {
      // 1.39.5：原会话重新可用（attach 回来/恢复）——补投断线窗口暂存的消息。
      await flushPendingShelf(decision.sessionId)
      return
    }
    // 坑 #64：映射指向的会话可能已不在运行（插件 HMR/宿主重启回收、手动销毁）。
    // 1.39.1 修「auto-new 抢绑」：mappings 是权威——有归属的 chat 一律不再
    // auto-new 覆写绑定。
    // 1.39.3 兜底三级（李浩定版语义："找不到会话不该是死胡同，正常连接过的
    // 会话是天然的回家路"）：①绑定历史栈里上一个还活着的会话 → 直接接过去，
    // 本条消息照投（回退绑定）；②活跃真人会话列表（1.39.3 已补冷会话来源）；
    // ③都没有才明示新建。绝不静默吞/抢。
    const fallbackStack = readBindingHistory(root, chatId)
      .filter((sid) => sid !== decision.sessionId) // 死会话自己不回退到自己
      .find((sid) => getAgent(ctx, sid) !== null)
    if (fallbackStack) {
      // 回退绑定： mappings 指回历史栈里活着的会话（dead 会话留在栈里由防环
      // 去重自然沉底；这里显式把死会话从栈头去掉——pushBindingHistory 的
      // 前插去重会把它往后推）。死会话不入栈：只绑活的。
      const refreshed = readMappings(root)
      refreshed[chatId] = fallbackStack
      writeMappings(root, refreshed)
      pushBindingHistory(root, chatId, fallbackStack)
      recordRouting('orphan-fallback', decision.sessionId)
      ctx.logger.info(`aiyayi-feishu: chat=${chatId} 归属 ${decision.sessionId} 已死，回退绑定历史栈上的 ${fallbackStack}`)
      await replyToChat(channel, chatId, messageId,
        `这个对话原本接的会话 ${shortSessionId(decision.sessionId)} 已经不在运行了，已接回上一个用过的会话 ${shortSessionId(fallbackStack)}；这条消息也投进去了。`)
      await deliverToSession(ctx, fallbackStack, messageId, deliveryText)
      await flushPendingShelf(fallbackStack)
      return
    }
    const orphanCandidates = await collectActiveSessionCandidates(ctx, root, chatId)
    const orphanRouting = decideUnboundChatRouting({
      reuseActiveSession: merged.reuseActiveSession,
      candidates: orphanCandidates,
    })
    const orphanPrompt = buildOrphanBindingPrompt(decision.sessionId, orphanRouting.candidates ?? [], orphanRouting.total ?? null)
    // 多个候选时把列表落盘（复用「等用户选一个」消费链），让「绑定会话 2」能接上。
    if (orphanRouting.action === 'choose') {
      writePendingChoice(root, chatId, {
        candidates: orphanRouting.candidates,
        createdAt: Date.now(),
      })
    }
    recordRouting('orphan-ask', decision.sessionId)
    // 1.39.5：orphan-ask 期间到达的消息暂存（断线窗口第三种丢失形态），
    // 绑定恢复时按序补投。
    pushPendingShelf(root, chatId, deliveryText)
    await replyToChat(channel, chatId, messageId, orphanPrompt)
    return
  }

  if (decision.action === 'bind') {
    const sessionId = decision.sessionId
    // 校验会话存在（agents 注册表里查得到才算数）。
    let agent = getAgent(ctx, sessionId)
    // 1.39.2：bind 目标也认会话标题（含包含式模糊）——「绑定会话 对接飞书机器人」
    // 应命中「对接飞书机器人CLI」；id 精确 → 短 id 前缀 → 标题精确 → 标题包含。
    if (!agent) {
      const resolved = await resolveSessionRef(ctx, sessionId)
      if (resolved) {
        agent = getAgent(ctx, resolved)
        if (agent) {
          decision.sessionId = resolved
        }
      }
    }
    if (!agent) {
      // 1.39.3（李浩定版语义）：切会话目标解析失败/目标已死时，不让消息悬空——
      // ① chat 回退到绑定历史栈里上一个还活着的会话；② 本条消息投给回退后的
      // 会话，让那边的会话理解意图并完成迁移（回到产权分工：会话理解+调工具，
      // 插件只兜底）。无历史栈可回退才落候选列表。
      const missCandidates = await collectActiveSessionCandidates(ctx, root, chatId)
      const missFallback = readBindingHistory(root, chatId)
        .filter((sid) => !/^(?:feishu-|weixin-)/.test(sid))
        .find((sid) => getAgent(ctx, sid) !== null)
      if (missFallback) {
        const refreshed = readMappings(root)
        refreshed[chatId] = missFallback
        writeMappings(root, refreshed)
        pushBindingHistory(root, chatId, missFallback)
        recordRouting('bind-miss-fallback', sessionId)
        await replyToChat(channel, chatId, messageId,
          `没找到会话「${sessionId}」。已接回上一个用过的会话 ${shortSessionId(missFallback)}，你的话也投进去了——让那边的我把对话切过去。`)
        await deliverToSession(ctx, missFallback, messageId, deliveryText)
        await flushPendingShelf(missFallback)
        return
      }
      // ②活跃真人会话列表兜底（含 1.39.3 补的冷会话来源）。
      const missPrompt = buildBindMissPrompt(sessionId, missCandidates, missCandidates.length)
      recordRouting('bind-miss', null)
      // 1.39.5：落列表 = 本条也没投出去，暂存等恢复补投。
      pushPendingShelf(root, chatId, deliveryText)
      await replyToChat(channel, chatId, messageId, missPrompt)
      return
    }
    bindChatTo(decision.sessionId)
    recordRouting('bind', decision.sessionId)
    await replyToChat(channel, chatId, messageId, `已把本对话接入会话 ${decision.sessionId}。`)
    await flushPendingShelf(decision.sessionId)
    return
  }

  // action === 'new'：1.5.33 起先走三档复用决策，只有确实没有可复用会话才新建。
  // decision.name 非空 = 用户明确说「新建会话 X」，那是显式要求，直接新建（跳过复用）。
  if (decision.name) {
    const sessionId = await createAiyayiSession(ctx, merged, decision.name, root, null)
    bindChatTo(sessionId)
    recordRouting('new', sessionId)
    await replyToChat(channel, chatId, messageId, `已新建并接入 aiyayi 会话 ${sessionId}。`)
    await deliverToSession(ctx, sessionId, messageId, deliveryText)
    return
  }

  // 1.6.1 批B（追加）：未绑定 chat 的 pending 优先档——用户在会话 X 说「接飞书」
  // 后从还没绑定的 chat 直接发消息，只要 pending-bind 仍有效（未过 TTL、目标
  // 存活、非子智能体），直接接过去投递（recordRouting('pending-rebind')），
  // 不再走 1.5.33 三档列表（用户已经明确表达过要接哪个会话，别再让他选一遍）。
  // 三档保留为 pending 无效时的兜底。判据与 bot_p2p_chat_entered_v1 的
  // L416-432 先例同源（过期/子智能体目标同样清掉，防它留到之后误绑）。
  const pendingCall = decidePendingBindUsable(readPendingBind(root), {
    isSubagent: (id) => subagentSessions.has(id),
    alive: (id) => getAgent(ctx, id) !== null,
  })
  if (pendingCall.usable) {
    bindChatTo(pendingCall.sessionId)
    clearPendingBind(root)
    recordRouting('pending-rebind', pendingCall.sessionId)
    await replyToChat(channel, chatId, messageId, buildPendingRebindNotice(pendingCall.sessionId))
    await deliverToSession(ctx, pendingCall.sessionId, messageId, deliveryText)
    await flushPendingShelf(pendingCall.sessionId)
    return
  }
  if (pendingCall.reason === 'expired' || pendingCall.reason === 'subagent') {
    // 对齐先例：过期的、指向子智能体的待接入目标就地清除（清除失败不影响路由）。
    try {
      clearPendingBind(root)
    } catch (error) {
      ctx.logger.warn(`aiyayi-feishu: 清除无效待接入目标失败（忽略）: ${String(error)}`)
    }
  }

  const candidates = await collectActiveSessionCandidates(ctx, root, chatId)
  const routing = decideUnboundChatRouting({
    reuseActiveSession: merged.reuseActiveSession,
    candidates,
  })
  ctx.logger.info(
    `aiyayi-feishu: 未绑定 chat=${chatId} 走三档复用决策 action=${routing.action} reason=${routing.reason} 候选=${candidates.length}`,
  )

  if (routing.action === 'reuse') {
    const chosen = routing.candidates[0]
    bindChatTo(routing.sessionId)
    recordRouting('reuse', routing.sessionId)
    await replyToChat(channel, chatId, messageId, buildReusedSessionNotice(chosen))
    await deliverToSession(ctx, routing.sessionId, messageId, deliveryText)
    await flushPendingShelf(routing.sessionId)
    return
  }

  if (routing.action === 'choose') {
    // 多活跃：不绑不建，回编号列表让他选。待选状态**按 chatId 分键**落盘，等他回「2」。
    writePendingChoice(root, chatId, {
      candidates: routing.candidates,
      createdAt: Date.now(),
    })
    recordRouting('choose')
    await replyToChat(
      channel,
      chatId,
      messageId,
      buildChooseSessionPrompt(routing.candidates, routing.total),
    )
    return
  }

  // 0 个候选 / 开关关闭：唯一可行兜底——新建，并照实说"给你新建了"。
  const sessionId = await createAiyayiSession(ctx, merged, null, root, chatId)
  bindChatTo(sessionId)
  recordRouting('new-fallback', sessionId)
  await replyToChat(channel, chatId, messageId, buildNewSessionNotice(sessionId))
  await deliverToSession(ctx, sessionId, messageId, deliveryText)
}

/** 从 agents 注册表取 agent（null 表示不在运行）。 */
function getAgent(ctx, sessionId) {
  try {
    // 坑 #61：ctx.agents.get(id) 返回**裸 Agent**（宿主 asar 文档 375429 行：句柄 {agent}
    // 只暴露给创建它的消费方），之前 `?.agent` 恒 undefined → deliverToSession 静默丢消息。
    return ctx.get('agents').get(sessionId) ?? null
  } catch {
    return null
  }
}

/**
 * 采集「活跃真人会话」候选（1.5.33；1.39.3 修订为单一权威源）。
 *
 * 来源（1.39.3 定版）：
 *   · `ctx.get('sessionQuery').listSessions()` —— **宿主权威全量会话列表**
 *     （live-preferred + 持久化冷会话，确定性 newest-first）。此前两层都有偏差：
 *     sessions.list() 只回 attached/live（冷会话缺席 → orphan 零候选）；
 *     agents.get() 只回 live Agent（GUI 原生主会话闲置时 migrate 找不到）。
 *     两次真机复现定性：数据源缺一类会话，不是过滤误伤。
 *   · `ctx.sessionTitle.get(session)` —— live 会话的标题快照（冷会话退占位）；
 *   · `ctx.workspaceRegistry.list()` —— 补工作区名。
 *
 * 排除规则统一由纯函数 normalizeSessionCandidates() 负责（子智能体 / weixin- / feishu- /
 * 已被别的 chat 占住），这里只做「取原始数据 + 尽力补标题和工作区」。
 *
 * @returns {Array} normalizeSessionCandidates() 的输出。
 */
async function collectActiveSessionCandidates(ctx, root, chatId) {
  const collect = async () => {
    // 1.39.3 修订（两次真机复现定性）：候选的**单一权威源 = sessionQuery.listSessions()**
    // ——live-preferred + 持久化冷会话全量（宿主 SessionCorpus：persistence 列表 ∪
    // sessions.list()，corpus.ts listSessions）。此前两层都偏：
    // ① sessions.list() 只回 attached/live（内存表）——冷会话缺席（orphan 零候选）；
    // ② agents.get/list 只回 live Agent（AgentRegistry enter/detach 生命周期）——
    //    GUI 原生主会话没在跑轮次时 get() undefined（migrate「找不到在跑的会话」）。
    //   两者都看不见 GUI 原生冷/闲置会话。listSessions() 的 header 含 id/cwd/origin/
    //   parentSession/createdAt，确定性 newest-first。
    // title 尽力补：live 会话走 sessionTitle 快照；冷会话退「未命名+短id」。
    // workspaceTitle 照旧从 workspaceRegistry.sessionIds 补。
    const query = ctx.get('sessionQuery')
    let records = []
    if (query && typeof query.listSessions === 'function') {
      records = await query.listSessions()
    } else {
      // sessionQuery 缺席时退 live-only（旧行为，至少不崩）；标题照旧走
      // sessionTitle.get(session)（fake/降级宿主可能没有 sessions.get(id)）。
      const store = ctx.get('sessions')
      const list = typeof store?.list === 'function' ? store.list() : []
      for (const session of Array.isArray(list) ? list : []) {
        const header = session?.header ?? {}
        const sessionId = String(session?.id ?? header.id ?? '')
        if (!sessionId) continue
        let title = null
        let lastActivity = null
        try {
          const snapshot = ctx.get('sessionTitle')?.get?.(session)
          if (snapshot && typeof snapshot.title === 'string') title = snapshot.title
          if (typeof snapshot?.updatedAt === 'number') lastActivity = snapshot.updatedAt
        } catch {}
        sessions.push({
          sessionId,
          title,
          cwd: typeof header.cwd === 'string' ? header.cwd : null,
          origin: header.origin ?? null,
          parentSession: header.parentSession ?? null,
          lastActivity: lastActivity ?? (typeof header.createdAt === 'number' ? header.createdAt : null),
        })
      }
      return sessions
    }
    const liveInfoOf = (sessionId) => {
      try {
        const session = ctx.get('sessions')?.get?.(sessionId)
        if (!session) return { title: null, lastActivity: null }
        const snapshot = ctx.get('sessionTitle')?.get?.(session)
        return {
          title: snapshot && typeof snapshot.title === 'string' ? snapshot.title : null,
          // live 会话最后活动=标题快照 updatedAt（折叠器更新即活动）；没有退 null。
          lastActivity: typeof snapshot?.updatedAt === 'number' ? snapshot.updatedAt : null,
        }
      } catch {
        return { title: null, lastActivity: null }
      }
    }
    for (const record of Array.isArray(records) ? records : []) {
      const header = record?.header ?? {}
      const sessionId = String(header.id ?? '')
      if (!sessionId) continue
      const live = liveInfoOf(sessionId)
      sessions.push({
        sessionId,
        title: live.title,
        cwd: typeof header.cwd === 'string' ? header.cwd : null,
        origin: header.origin ?? null,
        parentSession: header.parentSession ?? null,
        // 1.39.3：最后活动时间——live 用标题快照 updatedAt；冷会话只有创建时间
        // （header.createdAt 近似，确定性 newest-first 排序来源），列表标注够用。
        lastActivity: live.lastActivity ?? (typeof header.createdAt === 'number' ? header.createdAt : null),
      })
    }
    return sessions
  }
  let sessions = []
  try {
    sessions = await collect()
  } catch (error) {
    ctx.logger.warn(`aiyayi-feishu: 枚举活跃会话失败（按 0 个处理，将走新建兜底）: ${String(error)}`)
    return []
  }
  // 工作区名：sessionId → 工作区标题（workspaceRegistry.list() 每条带 sessionIds）。
  const workspaceBySession = new Map()
  try {
    const registry = ctx.get('workspaceRegistry')
    const workspaces = typeof registry?.list === 'function' ? registry.list() : []
    for (const workspace of Array.isArray(workspaces) ? workspaces : []) {
      const label =
        (typeof workspace?.title === 'string' && workspace.title.trim()) ||
        (typeof workspace?.path === 'string' && workspace.path.trim()) ||
        null
      if (!label) continue
      for (const sid of Array.isArray(workspace?.sessionIds) ? workspace.sessionIds : []) {
        workspaceBySession.set(String(sid), label)
      }
    }
  } catch (error) {
    ctx.logger.warn(`aiyayi-feishu: 读工作区列表失败（列表里将只显示会话名）: ${String(error)}`)
  }
  for (const item of sessions) {
    const label = workspaceBySession.get(item.sessionId)
    if (label) item.workspaceTitle = label
  }
  return normalizeSessionCandidates({ sessions, mappings: readMappings(root), chatId })
}

/**
 * 把文本投进目标会话（跟 dsh-webhook 同一通道）。
 * @returns {Promise<boolean>} true=已投进在运行的会话。
 */
async function deliverToSession(ctx, sessionId, messageId, text) {
  const agent = getAgent(ctx, sessionId)
  if (!agent) {
    // 会话不在运行（坑 #64：可能被旧版插件 HMR abort、宿主重启回收等）。返回 false，
    // 由 route 分支自愈（自动新建并重新接入），绝不静默吞消息。
    return false
  }
  await agent.followup(
    createUserMessage({
      content: [{ type: 'text', text }],
      // 坑 #65：宿主 Session.append 用 snapshotJsonValue 深拷贝事件数据，遇到
      // undefined 直接判「non-JSON-serializable」抛错（asar 1976372-1976373：
      // walkJsonValue 对非 null/boolean/string/number/object 一律 return undefined）。
      // 旧代码写了 `senderId: undefined` → 每条消息投递都失败于
      // `session event "agent/inbox/spliced" carries non-JSON-serializable data`，
      // 这正是 13:08:54 / 13:09:03 两条测试消息的具体报错。
      // 修法：source 里不得出现 undefined 字段；并采用 MessageSourceMap 里最简单、
      // 类型完全合法的取值 `{ kind: 'user' }`（宿主自建用户消息同款，asar 18310265）。
      // 不用 webhook 形状：它要求 source 是 branded WebhookSourceId，普通字符串可能不合规。
      source: { kind: 'user' },
    }),
  )
  return true
}

/**
 * 新建一个 aiyayi 会话（复用 dsh-webhook createWebhookSession 的建会话模板）：
 *   workspace 解析（1.39.2：默认锚定现役工作区，回落隔离目录）→ agents.create
 *   （setup 里 mount aiyayi preset）→ permissionPresets.set → sessionTitle.rename。
 * @param anchorSessionId 触发建会话的会话 id（用于锚定其所在工作区；可空）。
 * @returns {Promise<string>} sessionId。
 */
async function createAiyayiSession(ctx, merged, name, root, anchorSessionId = null) {
  const presetName = 'aiyayi'
  const preset = await ctx.agentPresets.resolve(presetName)
  // 坑 #60：permissionPresets.resolve(名字) 返回的是已解析对象，而 set() 要的是名字
  // 字符串（dsh-webhook 模板 set 传的就是请求里的原始名字，resolve 只作校验，返回值丢弃）。
  // 之前把 resolve 的返回对象直接传给 set → `permission: unknown preset "[object Object]"`。
  const permissionPresetName = merged.defaultPermissionPreset
  await ctx.permissionPresets.resolve(permissionPresetName)

  // workspace（1.39.2 改）：默认锚定**当前引擎的现役工作区**（与 GUI 手动新建等价），
  // 不再每次新建隔离工作区（1.39.1 前的旧做法——真机实锤：GUI 里看不到会话内容，
  // 因为它落在记忆根下的隔离目录、不在用户现役工作区里）。
  // 锚定链：① 调用方会话（anchorSessionId）所在的 workspace（workspaceRegistry
  // .resolveBySession）；② registry 首个 workspace；③ 都没有时才回落旧隔离目录
  // （坑 #59：create 契约要求路径已存在，先 mkdir）。
  const { mkdirSync } = await import('node:fs')
  let workspace = null
  try {
    const registry = ctx.workspaceRegistry
    if (anchorSessionId) workspace = registry.resolveBySession?.(anchorSessionId) ?? null
    if (!workspace) {
      const listed = typeof registry.list === 'function' ? registry.list() : []
      workspace = Array.isArray(listed) && listed.length > 0 ? listed[0] : null
    }
  } catch (error) {
    ctx.logger.warn(`aiyayi-feishu: 解析现役工作区失败（回落隔离目录）: ${String(error)}`)
    workspace = null
  }
  if (!workspace) {
    const workspacesDir = join(root, 'feishu', 'workspaces')
    const workspacePath = join(workspacesDir, `feishu-${randomUUID()}`)
    mkdirSync(workspacePath, { recursive: true })
    workspace = await ctx.workspaceRegistry.create(workspacePath)
  }

  const sessionId = `feishu-${randomUUID()}`
  // 坑 #67：宿主 webhook 模板在未显式指定 model 时会取 ctx.agentDefaultModel
  // .currentSelection() 作为 agentOptions（asar 2187436-2187439）；插件原来传空
  // agentOptions:{}，agent 可能没有可用模型 → 会话能建、模板回复能发，但永远产不出
  // 正式回答（正是"只收到已接入提示、没有正文"的症状）。这里照模板取默认选择。
  let agentOptions = {}
  try {
    const selection = ctx.agentDefaultModel?.currentSelection?.()
    if (selection && typeof selection === 'object') agentOptions = { ...selection }
  } catch (error) {
    ctx.logger.warn(`aiyayi-feishu: 取默认模型失败（用宿主默认）: ${String(error)}`)
  }
  // 坑 #64：不再把插件生命周期 AbortController 传给 agents.create——旧做法在插件 HMR
  // 重载 dispose 时 controller.abort() 会把插件建的会话连带杀死（12:58:42 日志
  // `agent "feishu-bfb53970": agent/disposed listener threw` 即死亡现场）。
  // 会话是宿主资产不是插件资产：给每会话一个从不 abort 的独立 signal。
  const sessionSignal = new AbortController().signal
  const handle = await ctx.agents.create({
    sessionId,
    signal: sessionSignal,
    meta: {
      cwd: workspace.path,
      agentPreset: preset.id,
    },
    agentOptions,
    setup: async (agentCtx) => {
      await ctx.agentPresets.mount(agentCtx, preset.id)
    },
  })

  try {
    await workspace.attachSession(sessionId)
    ctx.permissionPresets.set(handle.agent.session, permissionPresetName)
    if (name) ctx.sessionTitle.rename(handle.agent.session, name)
  } catch (error) {
    // 回滚：尽力 detach + dispose。
    try {
      await workspace.detachSession?.(sessionId)
      await workspace.dispose?.()
    } catch {}
    throw error
  }

  return sessionId
}

/** 回一条普通文本到 chat。 */
async function replyToChat(channel, chatId, messageId, text) {
  const opts = {}
  if (messageId) opts.replyTo = messageId
  await channel.sender.send(chatId, { text }, opts)
}

// ═══════════════════════════════════════════════════════════════════
// 1.5.19 ask_user_question → 飞书交互卡片
//
// 宿主契约（全部实证，见 asar）：
//  · 工具定义：@deepseek-ai/dsh-tool-ask-user/lib/index.js:66-201（timed 模式）
//    与 223-321（legacy 阻塞模式）；两条路径最终都进 ctx.userQuestions.ask(...)。
//  · 服务：@deepseek-ai/dsh-user-questions/lib/index.js
//      ask()        :676-719   → ctx.waterfall(scopeTarget(agent, agent), 'user-questions/request', …)
//      askTimed()   :621-659   → 同上，多一个 wait {callId, timed:true} 与前台倒计时
//      answer()     :560-596   → 迟到回答的官方入口，只接受 continued 状态的 callId
//      continued()  :544-546
//  · 请求形状：{questions:[{id,question,detail?,header?,options?:[{label,description?}],multiSelect?}],
//               agent?, signal, wait?:{callId, timed?} }
//  · 答案形状：{answers:[{id, selected:string[], custom?:string}]}，必须每题恰好一次（:567-568）。
//  · 转发到桌面端：@deepseek-ai/dsh-api-remotes/lib/index.js:144-146 把
//    'user-questions/request' 以 waterfall 模式转发给 Client；桌面端在那条链上
//    用 dsh-client-ui-user-questions/lib/client.js:2277 挂 GUI 卡片。
//    因此本插件必须在同一条 waterfall 上抢在前面认领（ctx.on + prepend）。
// ═══════════════════════════════════════════════════════════════════

/** 卡片问答总开关的环境变量名（默认开；置 '0' 关）。 */
const CARD_SWITCH_ENV = 'AIYAYI_FEISHU_CARDS'
/** 阻塞式提问的本地等待上限（秒）；环境变量 AIYAYI_FEISHU_CARD_TIMEOUT 覆盖，默认 600。 */
const CARD_TIMEOUT_ENV = 'AIYAYI_FEISHU_CARD_TIMEOUT'

/** 读阻塞式提问的本地等待上限（毫秒）；0 = 不限。 */
function blockingTimeoutMs() {
  const raw = process.env[CARD_TIMEOUT_ENV]
  const seconds = raw === undefined || raw === '' ? 600 : Number(raw)
  if (!Number.isFinite(seconds) || seconds < 0) return 600 * 1000
  return Math.round(seconds * 1000)
}

/**
 * 把本插件挂进 user-questions waterfall。
 * 1.5.22：fns = { sendViaOwner, resolveChannelForChat, channelForApp }——
 * 发卡片/文字前先解析 chat→app 归属，用目标 chat 所属应用的凭证发送。
 * @param {object} ctx - Cordis 上下文（插件 fiber）。
 * @param {object} fns - apply() 里的发送/归属基础设施。
 * @param {string} root - 记忆根。
 */
function registerQuestionAnswerer(ctx, fns, root) {
  if (process.env[CARD_SWITCH_ENV] === '0') {
    ctx.logger.info(`aiyayi-feishu: ${CARD_SWITCH_ENV}=0，卡片问答已关闭（走桌面 GUI 原生卡片）`)
    return
  }
  // 宿主的 userQuestions 服务必须可用，否则这个 waterfall 不会有人触发。
  const userQuestions = ctx.get('userQuestions')
  if (!userQuestions) {
    ctx.logger.warn('aiyayi-feishu: userQuestions 服务不可用，卡片问答未挂载')
    return
  }
  ctx.effect(
    () =>
      ctx.on(
        'user-questions/request',
        async (request, next) => {
          try {
            const claimed = await answerViaFeishu(ctx, fns, root, request)
            if (claimed !== undefined) return claimed
          } catch (error) {
            // 认领失败必须回落 next()，否则提问会以插件异常的形式炸掉整轮对话。
            ctx.logger.warn(`aiyayi-feishu: 飞书卡片问答失败，交回下游 answerer: ${String(error)}`)
          }
          return next()
        },
        // prepend：抢在桌面端 GUI answerer 之前认领；不抢的话 GUI 会先接走。
        { prepend: true },
      ),
    'aiyayi-feishu.question-answerer()',
  )
  ctx.logger.info('aiyayi-feishu: 卡片问答已挂载（user-questions/request，prepend）')
}

/**
 * 一次提问的飞书侧处理：发卡片（或文字兜底）→ 等用户点/回 → 返回答案。
 * 1.5.22：发送前解析 chat→app 归属（fns.resolveChannelForChat）；非成员 app 发送
 * 必 230002（本次改造要消灭的根因类别），归属解析不出来就交回 GUI answerer。
 * @returns {Promise<{answers:Array}|undefined>} undefined = 不认领，交回 next()。
 */
async function answerViaFeishu(ctx, fns, root, request) {
  const agent = request?.agent
  const sessionId = agent?.session?.id
  if (!sessionId) return undefined
  // 只接管「已绑定飞书 chat 的会话」：没绑定就让 GUI 原生卡片照常工作。
  const chatId = reverseLookup(readMappings(root), sessionId)
  if (!chatId) return undefined
  // 1.5.22：先定归属。解析不出（非成员/探测失败）→ 不认领，GUI 兜底。
  const resolved = await fns.resolveChannelForChat(chatId)
  if (resolved.ok !== 'resolved') {
    ctx.logger.warn(`aiyayi-feishu: 问答卡片放弃接管 ${chatId}：归属解析失败（${resolved.ok}）`)
    return undefined
  }
  const questions = Array.isArray(request.questions) ? request.questions : []
  if (questions.length === 0) return undefined

  const record = {
    qid: `q-${randomUUID()}`,
    chatId,
    sessionId,
    // 1.5.22：记录归属 appId——卡片是谁发的就必须用谁的凭证就地刷新（updateCard）。
    appId: resolved.appId,
    callId: request.wait?.callId ?? null,
    timed: request.wait?.timed === true,
    createdAt: Date.now(),
    status: 'open',
    // rev 每次改动自增：SDK 卡片点击去重键含按钮 value（lib/index.js:107296/107406），
    // 同一个按钮点第二次（取消选中）若 value 不变会被当重复事件丢掉。
    rev: 0,
    questions: questions.map((question) => ({
      id: String(question.id),
      question: String(question.question),
      ...(question.header === undefined ? {} : { header: question.header }),
      ...(question.options === undefined
        ? {}
        : {
            options: question.options.map((option) => ({
              label: String(option.label),
              ...(option.description === undefined ? {} : { description: option.description }),
            })),
          }),
      ...(question.multiSelect === undefined ? {} : { multiSelect: question.multiSelect }),
    })),
    selections: questions.map(() => []),
    customs: questions.map(() => ''),
  }

  const table = prunePendingQuestions(readPendingQuestions(root))
  table[record.qid] = record
  writePendingQuestions(root, table)

  // 1) 先试卡片；失败就退文字编号列表（权限/事件订阅没配好时卡片点不动）。
  let cardSent = false
  try {
    const sent = await fns.sendViaOwner(chatId, { card: buildQuestionCard(record) }, {}, '问答卡片')
    record.messageId = sent?.messageId ?? null
    cardSent = true
    ctx.logger.info(`aiyayi-feishu: 已发问答卡片 ${record.qid} → ${chatId} msg=${record.messageId}`)
  } catch (error) {
    ctx.logger.warn(
      `aiyayi-feishu: 问答卡片发送失败（降级为文字编号列表）: ${String(error)}`,
    )
  }
  if (!cardSent) {
    try {
      await fns.sendViaOwner(chatId, { text: buildQuestionText(record) }, {}, '问答文字兜底')
    } catch (error) {
      // 连文字都发不出去：不认领，交回 GUI。提问不能因为飞书侧故障而丢掉。
      ctx.logger.warn(`aiyayi-feishu: 问答文字兜底也失败，交回下游: ${String(error)}`)
      delete table[record.qid]
      writePendingQuestions(root, table)
      return undefined
    }
  }
  const persisted = readPendingQuestions(root)
  persisted[record.qid] = record
  writePendingQuestions(root, persisted)

  // 2) 等用户点/回（或宿主取消）。
  const answer = await waitForQuestionAnswer(ctx, root, record, request.signal, {
    timeoutMs: blockingTimeoutMs(),
    sendViaOwner: fns.sendViaOwner,
    channelForApp: fns.channelForApp,
  })
  if (answer === undefined) {
    // 取消/超时后才轮到下游：此时宿主自己会按 ASK_ABORTED/ASK_TIMED_OUT 处理。
    return undefined
  }
  return answer
}

/** 挂起等待：卡片点击处理器与文字处理器都通过 finishQuestion 兑现。 */
const questionWaiters = new Map() // qid → {resolve, cleanup}

/**
 * 等一条提问被回答。
 * 1.5.22：卡片就地刷新按 record.appId 取发卡片的那条 channel（卡片是谁发的
 * 就必须用谁的凭证 patch）；超时通知经 sendViaOwner 走归属解析发送。
 * @returns {Promise<{answers:Array}|undefined>} undefined = 宿主取消/超时，交回下游。
 */
function waitForQuestionAnswer(ctx, root, record, signal, opts = {}) {
  return new Promise((resolve) => {
    let done = false
    let timer = null
    const finish = (answer) => {
      if (done) return
      done = true
      if (timer !== null) clearTimeout(timer)
      const waiter = questionWaiters.get(record.qid)
      questionWaiters.delete(record.qid)
      waiter?.cleanup?.()
      resolve(answer)
    }
    const onAbort = () => {
      ctx.logger.info(`aiyayi-feishu: 提问 ${record.qid} 被宿主取消（超时/中断）`)
      const table = readPendingQuestions(root)
      if (table[record.qid]) {
        table[record.qid].status = 'expired'
        // timed 模式（tool-ask-user mode: timed）：宿主返回 pending，提问仍 answerable，
        // 迟到回答能走 userQuestions.answer（aser dsh-user-questions/lib/index.js:560-596）。
        // legacy 阻塞模式：request.wait 为空，answer() 只认 continued 的 callId，答不进去，
        // 不能对用户许诺「还能答」。
        table[record.qid].statusText = record.timed === true
          ? '已超时（仍可在飞书点选或回数字，迟到回答会作为新消息送入）'
          : '已结束（本轮已中断，本次提问不能补答；需要的话让助手重新提问）'
        writePendingQuestions(root, table)
        // 卡片就地改成结束态，避免用户对着还能点但没人收的卡片发呆。
        const channel = opts.channelForApp?.(record.appId) ?? null
        if (record.messageId && channel) {
          channel.updateCard(record.messageId, buildQuestionCard(table[record.qid])).catch(() => {})
        }
      }
      finish(undefined)
    }
    if (signal?.aborted === true) {
      onAbort()
      return
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    // 阻塞式提问（@deepseek-ai/dsh-tool-ask-user 的 legacy 模式，默认值，
    // 见 asar .../dsh-tool-ask-user/lib/index.js:212-223）没有宿主侧超时：
    // 用户在飞书一直不答，这轮 turn 会永久挂着。这里补一个插件侧兜底，
    // 到点按「全部跳过」放行（宿主语义 = 用户主动跳过），并把卡片标成已结束。
    // 注意不要谎称「还能迟到回答」：legacy 模式 request.wait 为空，
    // userQuestions.answer() 只认 continued 的 callId，答不进去。
    if (opts.timeoutMs > 0 && record.timed !== true) {
      timer = setTimeout(() => {
        timer = null
        if (done) return
        const table = readPendingQuestions(root)
        if (table[record.qid]) {
          table[record.qid].status = 'expired'
          table[record.qid].statusText = '已超时，本次按「跳过」继续；需要的话让助手重新提问'
          writePendingQuestions(root, table)
          const channel = opts.channelForApp?.(record.appId) ?? null
          if (record.messageId && channel) {
            channel.updateCard(record.messageId, buildQuestionCard(table[record.qid])).catch(() => {})
          }
        }
        ctx.logger.warn(
          `aiyayi-feishu: 提问 ${record.qid} 本地超时（${opts.timeoutMs}ms），按全部跳过放行`,
        )
        void opts
          .sendViaOwner?.(
            record.chatId,
            { text: `提问 ${record.qid} 等待超时（${Math.round(opts.timeoutMs / 1000)} 秒），本次按「跳过」继续。` },
            {},
            '提问超时通知',
          )
          .catch(() => {})
        finish({ answers: record.questions.map((q) => ({ id: String(q.id), selected: [] })) })
      }, opts.timeoutMs)
    }

    questionWaiters.set(record.qid, {
      resolve: finish,
      cleanup: () => signal?.removeEventListener('abort', onAbort),
    })
  })
}

/** 从落盘表里按 qid 取一条仍可回答的记录。 */
function liveQuestion(root, qid) {
  if (!qid) return null
  const table = readPendingQuestions(root)
  const record = table[qid]
  if (!record) return null
  if (record.status !== 'open' && record.status !== 'expired') return null
  return record
}

/**
 * 处理一次卡片点击（SDK 已 normalize，见 lib/index.js:106709-106732）。
 * 事件形状：{messageId, chatId, operator:{openId}, action:{value, tag, name, option}}。
 * 1.5.22：channelForApp —— patch 卡片优先用 record.appId 对应的 channel（发卡片的
 * app 才有 patch 权限），事件所在 channel 只作兜底。
 */
async function onCardAction(ctx, channel, event, root, channelForApp) {
  const value = event?.action?.value
  if (!value || typeof value !== 'object') return
  const record = liveQuestion(root, value.q)
  if (!record) {
    ctx.logger.info(`aiyayi-feishu: 卡片点击对应提问已结算/过期 qid=${value.q}`)
    return
  }
  const applied = applyCardAction(record, value)
  const table = readPendingQuestions(root)
  table[record.qid] = record

  if (applied.submit || applied.skip) {
    if (applied.skip) {
      // 「全部跳过」：整批空答案（宿主语义 = 用户主动跳过，不算未答）。
      record.selections = record.questions.map(() => [])
      record.customs = record.questions.map(() => '')
    }
    record.status = 'answered'
    record.statusText = `已提交：\n${formatAnswerSummary(record)}`
    writePendingQuestions(root, table)
    await patchQuestionCard(ctx, channel, record, channelForApp)
    const waiter = questionWaiters.get(record.qid)
    if (waiter) {
      waiter.resolve(composeAnswerBatch(record))
    } else {
      // 迟到回答：走宿主官方入口 userQuestions.answer（只对 continued 的 callId 有效）。
      await deliverLateAnswer(ctx, record)
    }
    return
  }

  if (applied.changed) {
    writePendingQuestions(root, table)
    await patchQuestionCard(ctx, channel, record, channelForApp)
    // 中途状态也要回 ACK：卡片回调 3 秒内必须响应（SDK README.zh.md:629），
    // patch 是异步的，这里不 await 具体结果，失败只记日志。
  }
}

/**
 * 就地刷新卡片。1.5.22：优先用 record.appId 的 channel（谁发的卡片谁才有 patch
 * 权限），appId 查不到（app 已下线）再退事件所在 channel。
 * patch 失败（消息太老/无权限）只记日志：卡片状态落后不影响文字兜底。
 */
async function patchQuestionCard(ctx, channel, record, channelForApp) {
  if (!record.messageId) return
  const target = (channelForApp && channelForApp(record.appId)) || channel
  if (!target) return
  try {
    await target.updateCard(record.messageId, buildQuestionCard(record))
  } catch (error) {
    ctx.logger.warn(`aiyayi-feishu: 卡片刷新失败 ${record.qid}: ${String(error)}`)
  }
}

/**
 * 迟到回答：提问已经不在前台等待（宿主超时返回 pending），但用户仍点了卡片。
 * 走 ctx.userQuestions.answer(agent, callId, batch)（asar dsh-user-questions/lib/index.js:560）。
 */
async function deliverLateAnswer(ctx, record) {
  if (!record.callId) {
    ctx.logger.info(`aiyayi-feishu: 提问 ${record.qid} 无 callId（阻塞式），迟到回答无法回送`)
    return
  }
  try {
    const agents = ctx.get('agents')
    const agent = agents?.get?.(record.sessionId) ?? null
    if (!agent) throw new Error(`会话 ${record.sessionId} 不在运行`)
    const userQuestions = ctx.get('userQuestions')
    const accepted = userQuestions.answer(agent, record.callId, composeAnswerBatch(record))
    ctx.logger.info(`aiyayi-feishu: 迟到回答已送入 ${record.qid}（accepted=${String(accepted)}）`)
  } catch (error) {
    ctx.logger.warn(`aiyayi-feishu: 迟到回答回送失败 ${record.qid}: ${String(error)}`)
  }
}

/**
 * 文字回答：入站消息里最近一条仍可回答的提问，尝试把这条文本解析成答案。
 * 1.5.22：channelForApp —— patch 卡片按 record.appId 取发卡片的 channel。
 * @returns {Promise<boolean>} true = 已消费（不要再投给会话）。
 */
async function tryAnswerByText(ctx, channel, root, chatId, messageId, rawText, channelForApp) {
  const text = String(rawText || '').trim()
  if (!text) return false
  const table = prunePendingQuestions(readPendingQuestions(root))
  const candidates = Object.values(table)
    .filter((r) => r.chatId === chatId && (r.status === 'open' || r.status === 'expired'))
    .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
  for (const record of candidates) {
    const parsed = parseQuestionReply(text, record)
    if (!parsed) continue
    record.selections = parsed.selections
    record.customs = parsed.customs
    record.status = parsed.kind === 'skip' ? 'skipped' : 'answered'
    record.statusText = parsed.kind === 'skip'
      ? '已按「跳过」处理'
      : `已提交：\n${formatAnswerSummary(record)}`
    table[record.qid] = record
    writePendingQuestions(root, table)
    await patchQuestionCard(ctx, channel, record, channelForApp)
    const waiter = questionWaiters.get(record.qid)
    if (waiter) {
      waiter.resolve(parsed.kind === 'skip'
        ? { answers: record.questions.map((q) => ({ id: String(q.id), selected: [] })) }
        : composeAnswerBatch(record))
    } else {
      await deliverLateAnswer(ctx, record)
    }
    await replyToChat(
      channel,
      chatId,
      messageId,
      parsed.kind === 'skip'
        ? `已按跳过处理（提问 ${record.qid}）。`
        : `已收到你的选择：\n${formatAnswerSummary(record)}`,
    )
    return true
  }
  return false
}

/** 版本号：package.json 现读。 */
export function feishuVersion() {
  const pkg = JSON.parse(readFileSync(join(PKG_DIR, 'package.json'), 'utf8'))
  return pkg.version
}

/**
 * 注册 aiyayi 可主动调用的飞书工具。
 * 1.38.3：两个工具合并为一个 feishu 工具（action 参数路由：status / bind /
 * new / migrate），参考 memory_organize 的单工具多动作先例：
 *   action=status  —— 查当前会话/其它会话的飞书绑定情况 + 所有应用长连接状态；
 *   action=bind    —— 把当前会话绑定到指定飞书 chat（1.5.22 起先确认归属）；
 *   action=new     —— 程序化新建一个 aiyayi 主会话（当前工作区）并把飞书绑定
 *                     迁过去（复用 createAiyayiSession 既有链路 + 改写 mappings）；
 *   action=migrate —— 把当前 chat 的绑定迁到另一个已有会话（按会话名或短 id 定位）。
 * 旧工具名 feishu_status / feishu_bind 保留为薄兼容别名（同一个 execute，
 * 强制 action），旧测试/手册/注入文案不受影响，后续再收编。
 * 1.5.22：apps 为归一化多应用列表；send 是 apply() 传来的基础设施
 * （{ connectStates, resolveChannelForChat }），无凭证时为 null。
 * 都读记忆根下 feishu/mappings.json，execute(args, exec) 里用
 * exec.agent.session.id 得知调用方会话。注册时登记进 own-tools 放行名单，
 * restrict.js 才会放行给 aiyayi。
 */
function registerFeishuTools(ctx, root, merged, apps, send = null) {
  const tools = ctx.get('tools')
  if (!tools?.register) {
    ctx.logger.warn('aiyayi-feishu: tools 服务不可用，无法注册 feishu_status/feishu_bind。')
    return
  }

  registerOwnTool('feishu')
  // 兼容别名：旧名也登记放行（薄别名仍注册为独立工具名，见下方 registerAlias）。
  registerOwnTool('feishu_status')
  registerOwnTool('feishu_bind')

  const configured = apps.length > 0

  /** action=status 的实现（原 feishu_status.execute 原样搬入）。 */
  async function statusExecute(_args, exec) {
      const sessionId = exec?.agent?.session?.id ?? null
      const mappings = readMappings(root)
      // 反向：本会话绑到哪个 chat。
      let boundChat = null
      for (const [chatId, sid] of Object.entries(mappings)) {
        if (sid === sessionId) {
          boundChat = chatId
          break
        }
      }
      const otherBound = []
      for (const [chatId, sid] of Object.entries(mappings)) {
        if (sid !== sessionId) otherBound.push({ chatId, sessionId: sid })
      }
      // 1.5.22：逐应用长连接状态 + chat→app 归属表（不含任何 secret）。
      // 1.5.35：connected 改为**事件驱动的实时值**（SDK onReconnecting/onReconnected
      // /onError 回写），并用 SDK 的 getConnectionStatus() 快照在读时对账，补齐
      // connectedAt / lastDisconnectAt / reconnectCount / lastError / healthy。
      const chatOwners = readChatOwners(root)
      const now = Date.now()
      const appChannels = send?.channels ?? null
      const appsView = apps.map((app) => {
        const state = send?.connectStates?.get(app.appId) ?? null
        // 快照对账：事件可能因热重启/极短断连漏记，以 SDK 真实状态纠偏
        // （只纠布尔字段，不动 reconnectCount，避免与事件重复计数）。
        const channel = appChannels?.get?.(app.appId) ?? null
        if (state && channel && typeof channel.getConnectionStatus === 'function') {
          try {
            reconcileConnectState(state, channel.getConnectionStatus(), { now })
          } catch {
            // 快照拿不到就按现有状态报，不因为探测失败而误报断连。
          }
        }
        const chatsOwned = Object.entries(chatOwners)
          .filter(([, ownerAppId]) => ownerAppId === app.appId)
          .map(([chatId]) => chatId)
        const view = {
          appId: app.appId,
          ...describeConnectState(state, { now }),
          chatsOwned,
        }
        // 兼容旧字段：error 仍是「当前错误」（成功建连后清空）。
        if (state?.error) view.error = state.error
        return view
      })
      const boundChatAppId = boundChat ? (chatOwners[boundChat] ?? null) : null
      // 1.5.35：最近入站路由回看（新→旧）。字段：at(时间戳)/chatId/appId/action/sessionId。
      const inboundRouting = readInboundRouting(root)
      // 顶层 healthy：所有已配置应用都健康；任一应用不健康即整体不健康。
      // 未配置任何应用时 configured=false、apps=[]，healthy 给 false（没接上谈不上健康）。
      const unhealthy = appsView.filter((a) => a.healthy !== true)
      const healthHints = appsView.map((a) => a.healthHint).filter(Boolean)
      const reconnectsRecent = appsView.reduce((sum, a) => sum + (a.reconnectsInLastWindow || 0), 0)
      const result = {
        configured,
        // 语义不变：任一应用长连接在线即 true；具体每条看 apps[].connected。
        connected: appsView.some((a) => a.connected),
        // 1.5.35 新增：综合健康度（在线 且 5 分钟内重连次数未超阈值）。
        healthy: appsView.length > 0 && unhealthy.length === 0,
        connectedAt: appsView.length > 0 ? (appsView.find((a) => a.connectedAt)?.connectedAt ?? null) : null,
        lastDisconnectAt: appsView.reduce(
          (latest, a) => (a.lastDisconnectAt && (!latest || a.lastDisconnectAt > latest) ? a.lastDisconnectAt : latest),
          null,
        ),
        reconnectCount: appsView.reduce((sum, a) => sum + (a.reconnectCount || 0), 0),
        lastError: appsView.reduce(
          (latest, a) => (a.lastErrorAt && (!latest?.at || a.lastErrorAt > latest.at) ? { at: a.lastErrorAt, error: a.lastError } : latest),
          null,
        )?.error ?? null,
        reconnectsInLast5m: reconnectsRecent,
        unhealthyApps: unhealthy.map((a) => a.appId),
        sessionId,
        boundChat,
        boundChatAppId,
        otherBound,
        totalBound: Object.keys(mappings).length,
        apps: appsView,
        chatOwners,
        singleApp: apps.length === 1,
        inboundRouting,
      }
      // 1.5.35：重连频率告警——长连接不稳定时给一条可读提示（不藏在小字段里）。
      // healthHint 本身已是完整句子（"长连接不稳定，最近 5 分钟内重连 X 次"），
      // 多应用时把各自的应用号并进去，最后补一句后果，避免同一句话重复两遍。
      if (healthHints.length > 0) {
        const scope = healthHints.length === 1 ? '' : `（${unhealthy.map((a) => `appId=${a.appId}`).join('、')}）`
        result.warning = `${healthHints.join('；')}${scope}——飞书消息可能延迟或漏收。`
      }
      if (!configured) {
        result.warning = '未配置任何飞书应用凭证（feishu/config.json 的 apps 数组），长连接未启动。'
      }
      return result
  }

  /**
   * 定位一个已存在的活跃会话（action=migrate 用）：先按 sessionId / 短 id 精确匹配，
   * 再按会话标题精确→子串匹配。返回 sessionId 或 null。
   */
  async function resolveSessionRef(ctx, ref) {
    if (!ref || typeof ref !== 'string') return null
    const query = ref.trim()
    if (!query) return null
    const candidates = await collectActiveSessionCandidates(ctx, root, null)
    // 精确 sessionId 优先（含短 id 前缀匹配）。
    const byId = candidates.filter((c) => c.sessionId === query || c.sessionId.startsWith(query))
    if (byId.length === 1) return byId[0].sessionId
    // 标题精确 → 标题子串。
    const byTitleExact = candidates.filter((c) => c.title === query)
    if (byTitleExact.length === 1) return byTitleExact[0].sessionId
    const byTitleSub = candidates.filter((c) => c.title && c.title.includes(query))
    if (byTitleSub.length === 1) return byTitleSub[0].sessionId
    return null
  }

  /** action=bind 的实现（原 feishu_bind.execute 原样搬入）。 */
  async function bindExecute(args, exec) {
      const sessionId = exec?.agent?.session?.id ?? null
      let chatId = typeof args?.chatId === 'string' ? args.chatId.trim() : ''
      const autoPicked = !chatId
      if (autoPicked) {
        // 1.5.39 自动绑定：说「接飞书」就该一步到位。从已有信息挑最近活跃的
        // chat 直接绑（覆盖旧绑定不追问）；一个都找不到才是降级。
        const picked = pickAutoBindChat({
          mappings: readMappings(root),
          inboundRouting: readInboundRouting(root),
          chatOwners: readChatOwners(root),
        })
        if (!picked) {
          return {
            ok: false,
            chatId: null,
            error:
              '本机找不到任何可绑定的飞书 chat（没有已绑定的 chat、没有入站路由记录、应用也没有成员 chat）。降级接入：请先在手机上安装飞书 app（各大应用商店可下载），在 open.feishu.cn 扫码或直接在飞书里搜索机器人名称发起单聊，给机器人发一条消息——插件记录到该 chat 后，再说「接飞书」即可自动绑定。',
          }
        }
        chatId = picked.chatId
      }
      // 1.5.22 归属确认：绑定一个「没有任何本机应用是其成员」的 chat 毫无意义
      // （收不到事件、发不出消息，必 230002）。确定性探测，不盲绑。
      // 探测基建故障（网络等）时不否决绑定，回 ok:true + warning（保持旧版可用性）。
      let ownerAppId = null
      let warning = null
      if (send?.resolveChannelForChat) {
        const resolved = await send.resolveChannelForChat(chatId)
        if (resolved.ok === 'resolved') {
          ownerAppId = resolved.appId
        } else if (resolved.ok === 'not-member') {
          // 1.5.39：绑定尝试失败（chatId 无效/非成员）= 唯二降级条件之二，
          // 这里给出「去飞书发消息」的兜底路径，不再让模型自己现编。
          return {
            ok: false,
            chatId,
            error:
              '没有任何已配置的飞书应用是该 chat 的成员（成员探测 230002 全否），或该 chatId 无效/不存在（230001 invalid container_id）——绑定不会生效。降级接入：请在飞书里直接给机器人发一条消息（进入与机器人的单聊即自动接入本会话），或在 open.feishu.cn 扫码后进入机器人单聊。',
          }
        } else {
          warning = `归属探测失败（${(resolved.errors || []).join('；')}），已按原样绑定，发送时会再自动探测`
        }
      }
      const mappings = readMappings(root)
      mappings[chatId] = sessionId
      writeMappings(root, mappings)
      // 1.5.39：绑定成功即清掉待接入目标（扫码接入的兜底网完成使命；留着的话
      // TTL 内用户再进一次单聊，bot_p2p_chat_entered_v1 会把同一 chat 又绑回旧目标）。
      clearPendingBind(root)
      const result = { ok: true, chatId, sessionId, bound: true }
      if (autoPicked) result.autoPicked = true
      if (ownerAppId) result.appId = ownerAppId
      if (warning) result.warning = warning
      // 1.5.39：绑定成功后 bot 主动在该 chat 里说一声——对接成功的唯一外部可见
      // 凭证。发送失败不影响绑定本身（绑定已落盘生效），附 warning 说明即可。
      if (sessionId && send?.sendViaOwner) {
        try {
          await send.sendViaOwner(
            chatId,
            { text: `已接入 aiyayi 会话 ${sessionId}，以后在这里发消息就能找到我。` },
            {},
            '对接成功通知',
          )
          result.noticeSent = true
        } catch (error) {
          result.noticeSent = false
          const noticeError = String(error?.message ?? error)
          result.warning = warning
            ? `${warning}；对接成功通知发送失败（${noticeError}），绑定本身已生效`
            : `对接成功通知发送失败（${noticeError}），绑定本身已生效`
        }
      }
      return result
  }

  /**
   * action=new 的实现：程序化新建一个 aiyayi 主会话，把当前会话名下的飞书绑定
   * （或 action 指定/自动挑选的 chat）迁过去。绑定迁移 = 改写 mappings.json 的
   * chat→sessionId 键值，与入站 bind 同一存储，无其它状态需要动。
   * 新会话用 createAiyayiSession 既有链路（workspaceRegistry.create → agents.create
   * → permissionPresets.set → sessionTitle.rename），不需要重启引擎。
   */
  async function newExecute(args, exec) {
    const fromSessionId = exec?.agent?.session?.id ?? null
    let chatId = typeof args?.chatId === 'string' && args.chatId.trim() ? args.chatId.trim() : null
    // 没给 chatId：自动挑（本会话已绑定的 chat 优先，其次最近活跃 chat）。
    if (!chatId && fromSessionId) {
      chatId = reverseLookup(readMappings(root), fromSessionId)
    }
    if (!chatId) {
      const picked = pickAutoBindChat({
        mappings: readMappings(root),
        inboundRouting: readInboundRouting(root),
        chatOwners: readChatOwners(root),
      })
      chatId = picked?.chatId ?? null
    }
    if (!chatId) {
      return {
        ok: false,
        error:
          '找不到要迁移的飞书 chat（当前会话未绑定、也没有最近活跃的 chat）。先调 feishu action=bind 绑定，或带 chatId 参数指定要迁移的 chat。',
      }
    }
    const name = typeof args?.name === 'string' && args.name.trim() ? args.name.trim() : null
    try {
      // 1.39.2：锚定调用方会话所在工作区（默认与 GUI 手动新建等价）。
      const newSessionId = await createAiyayiSession(ctx, merged, name, root, fromSessionId)
      const mappings = readMappings(root)
      mappings[chatId] = newSessionId
      writeMappings(root, mappings)
      // 对接成功通知照 bind 的先例发到该 chat。
      let noticeSent = false
      let warning = null
      if (send?.sendViaOwner) {
        try {
          await send.sendViaOwner(
            chatId,
            { text: `已新建 aiyayi 会话 ${newSessionId} 并把这里的绑定迁过去，以后在这里发消息就进新会话。` },
            {},
            '对接成功通知',
          )
          noticeSent = true
        } catch (error) {
          noticeSent = false
          warning = `通知发送失败（${String(error?.message ?? error)}），迁移本身已生效`
        }
      }
      const result = {
        ok: true,
        action: 'new',
        chatId,
        previousSessionId: fromSessionId,
        sessionId: newSessionId,
        noticeSent,
      }
      if (name) result.name = name
      if (warning) result.warning = warning
      return result
    } catch (error) {
      return { ok: false, error: `新建会话失败：${String(error?.message ?? error)}` }
    }
  }

  /**
   * action=migrate 的实现：把当前 chat（或指定 chat）的绑定迁到另一个**已有**会话。
   * 目标用 target 参数（会话全 id / 短 id / 会话标题），同一套 mappings 改写。
   */
  async function migrateExecute(args, exec) {
    const fromSessionId = exec?.agent?.session?.id ?? null
    const target = typeof args?.target === 'string' ? args.target.trim() : ''
    if (!target) {
      return { ok: false, error: '缺少 target 参数（目标会话：全 id / 短 id / 会话标题均可）。' }
    }
    // 目标必须真实在运行（agents 注册表里查得到才算数）。
    const targetSessionId = await resolveSessionRef(ctx, target)
    if (!targetSessionId) {
      return {
        ok: false,
        target,
        error: `没找到会话「${target}」——按 id/短 id/标题都没能唯一定位一个在运行的会话。可先调 feishu action=status 看活跃会话列表（sessionId / otherBound）。`,
      }
    }
    if (targetSessionId === fromSessionId) {
      return { ok: false, target: targetSessionId, error: '目标会话就是当前会话，无需迁移。' }
    }
    let chatId = typeof args?.chatId === 'string' && args.chatId.trim() ? args.chatId.trim() : null
    if (!chatId && fromSessionId) {
      chatId = reverseLookup(readMappings(root), fromSessionId)
    }
    if (!chatId) {
      const picked = pickAutoBindChat({
        mappings: readMappings(root),
        inboundRouting: readInboundRouting(root),
        chatOwners: readChatOwners(root),
      })
      chatId = picked?.chatId ?? null
    }
    if (!chatId) {
      return { ok: false, error: '找不到要迁移的飞书 chat（当前会话未绑定、也没有最近活跃的 chat）。可带 chatId 参数指定。' }
    }
    const mappings = readMappings(root)
    const previousSessionId = mappings[chatId] ?? fromSessionId
    mappings[chatId] = targetSessionId
    writeMappings(root, mappings)
    const result = { ok: true, action: 'migrate', chatId, previousSessionId, sessionId: targetSessionId }
    return result
  }

  tools.register({
    name: 'feishu',
    description:
      '飞书对接工具（单工具多 action）。何时用：action=status=排查「消息失踪/没接到回复」时先看它——本会话与其它会话的绑定情况、所有应用长连接实时状态、最近入站路由回看（inboundRouting）；action=bind=用户想把本对话接到某个飞书 chat（chatId 可省略=自动绑最近活跃 chat，绑定成功后 bot 在该 chat 发对接成功消息）；action=new=用户想开一个新会话来接管这个对话（可选 name 定会话名、可选 chatId 指定迁移哪个 chat，缺省=当前会话已绑定的 chat；新建在当前现役工作区）；action=migrate=用户说把会话迁到/接到另一个**已有**会话（target 必填：会话全 id/短 id/标题，可选 chatId 指定迁移哪个 chat）。分工口径：绑定状态内的绑定/迁移意图由会话自己理解并调本工具完成，入站词表（「绑定会话 X」等）只兜底**无绑定** chat 的消息——已绑定的 chat 里这类话术当普通正文投给会话，由会话自行调工具。status 语义：没绑定时不要向用户索要 chat_id——接入主要从飞书侧自动发起；connected/healthy 是实时状态，报「长连接在跑」前先看这两个字段。bind 降级（ok:false）仅两种：找不到可绑 chat、或 chatId 无效/非本机应用成员。new/migrate 的绑定迁移=改写 chat→会话映射，立即生效，无需重启。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'bind', 'new', 'migrate'],
          description: '要执行的飞书操作：status=查状态；bind=绑当前会话到 chat；new=新建主会话并迁绑定；migrate=迁绑定到已有会话。',
        },
        chatId: {
          type: 'string',
          description: 'bind：要绑定的飞书 chat_id（oc_ 开头，省略=自动挑最近活跃 chat）；new/migrate：要迁移的 chat（省略=当前会话已绑定的 chat，再退最近活跃 chat）。',
        },
        name: {
          type: 'string',
          description: 'new 专用：新会话的名字（省略=自动命名）。',
        },
        target: {
          type: 'string',
          description: 'migrate 专用：目标会话（会话全 id / 短 id / 会话标题，需能唯一定位一个在运行的会话）。',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object' },
      render: (_args, value) => [
        { type: 'text', text: JSON.stringify(value, null, 2) },
      ],
    },
    async execute(args, exec) {
      const action = args?.action
      if (action === 'status') return statusExecute(args, exec)
      if (action === 'bind') return bindExecute(args, exec)
      if (action === 'new') return newExecute(args, exec)
      if (action === 'migrate') return migrateExecute(args, exec)
      return {
        ok: false,
        error: `未知 action=${String(action)}——支持 status / bind / new / migrate。`,
      }
    },
  })

  // 兼容别名：旧工具名薄壳，强制 action 后委托同一套实现。行为与旧版完全等价。
  tools.register({
    name: 'feishu_status',
    description: '（兼容别名，等价 feishu action=status）查看当前会话以及其它 aiyayi 会话对接飞书的情况与长连接状态。建议改用 feishu 工具。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: { type: 'object' },
      render: (_args, value) => [
        { type: 'text', text: JSON.stringify(value, null, 2) },
      ],
    },
    async execute(args, exec) {
      return statusExecute(args, exec)
    },
  })
  tools.register({
    name: 'feishu_bind',
    description: '（兼容别名，等价 feishu action=bind）把当前 aiyayi 会话绑定到某个飞书 chat；chatId 可省略=自动绑最近活跃 chat。建议改用 feishu 工具。',
    parameters: {
      type: 'object',
      properties: {
        chatId: {
          type: 'string',
          description:
            '要绑定的飞书 chat_id（oc_ 开头）。省略时自动绑定最近活跃的 chat（用户说「接飞书」时直接调本工具即可，无需向用户要 chat_id）。',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: { type: 'object' },
      render: (_args, value) => [
        { type: 'text', text: JSON.stringify(value, null, 2) },
      ],
    },
    async execute(args, exec) {
      return bindExecute(args, exec)
    },
  })
}

/**
 * 注入引导文本的隐藏前缀（零宽字符，GUI 里几乎不可见）。用来区分「插件注入的
 * 消息」与真实用户消息：注入文本走 agent.followup 追加，同样会触发
 * agent/inbox/spliced 事件，检测函数据此跳过，避免「注入→再检测→再注入」自触发。
 */
const GUIDE_PREFIX = '\u2060'
// 待接入目标有效时长改从 feishu-logic.js 导入（PENDING_BIND_TTL_MS，1.6.1 批B 收编；
// route 拦截与未绑定 pending 优先档共用同一常量）。

/** 已引导会话的进程内缓存（避免每次 turn/end 读盘；HMR 重建后惰性重载）。 */
let guidedLoaded = false
const guidedSet = new Set()
function loadGuided(root) {
  if (guidedLoaded) return
  for (const id of readGuided(root)) guidedSet.add(id)
  guidedLoaded = true
}

/**
 * 改造 3：检测 GUI 会话内「要接入/接飞书」「不用/跳过」话术。
 * 挂点：agent/inbox/spliced 事件（用户消息追加进 inbox 时同步发出，claim 之前）。
 *  - 匹配接入意图 → 写 pending-bind.json（sessionId+createdAt）→ 注入确认与扫码步骤
 *    （markGuided，之后不再自动引导）。
 *  - 匹配「不用/跳过」→ 清除待接入目标 + markGuided → 注入一句确认。
 * 插件自己注入的引导文本（GUIDE_PREFIX 开头）跳过，防自触发循环。
 */
async function maybeOnboardIntent(ctx, root, session, event) {
  // 1.5.18-fix：子智能体（检索员 / 执行体）不是对话对象，跳过接入意图检测。
  if (isSubagentSession(session)) return
  const inserted = event.data?.inserted
  if (!Array.isArray(inserted) || inserted.length === 0) return
  const sessionId = session.id
  // 1.5.45：HMR 重建后 guidedSet 是空的，惰性重载——skip 上下文门要靠它。
  loadGuided(root)
  // 1.5.45：接入流程上下文 = 有待接入目标（正在绑定流程中）或本会话收到过引导。
  // 从没被引导过的会话谈不上"放弃接入"；这是 skip 误触发（00:13:46 实锤）的第二道门。
  const hasOnboardContext = Boolean(readPendingBind(root)) || guidedSet.has(sessionId)
  for (const message of inserted) {
    if (!message || message.source?.kind !== 'user') continue
    const text = extractText(message)
    if (!text || text.startsWith(GUIDE_PREFIX)) continue
    // 1.5.45：插件发过的引导文案（用户粘贴引用、或上下文压缩剥掉零宽前缀后
    // 重新进检测）不再当用户意图——按特征串识别，比零宽前缀可靠（防线 B）。
    if (isInjectedGuideText(text)) continue
    if (matchSkipIntent(text)) {
      // 1.5.45：skip 上下文门——「不用你看着点，我们先回测…」这类以"不用"开头
      // 的普通对话（00:13:46 实锤样本）不再误判成放弃接入。整句化判定在
      // matchSkipIntent 内部，这里只补上下文门。
      const decision = decideSkipIntent(text, { hasOnboardContext })
      if (!decision.skip) continue
      if (readPendingBind(root)) {
        clearPendingBind(root)
        ctx.logger.info(`aiyayi-feishu: 会话 ${sessionId} 放弃接入，已清除待接入目标`)
      }
      markGuided(root, sessionId)
      // 1.5.18-fix：markGuided 只写盘不碰进程内缓存，不同步的话本会话下一次
      // turn/end 会被 maybeGuideNewSession 再注入一条引导（实测 b1e8d25b 中招）。
      guidedSet.add(sessionId)
      await safeDeliverToSession(
        ctx,
        root,
        sessionId,
        null,
        // 1.5.45：身份自标注——宿主 followup 只收 UserMessage（role 恒为 'user'），
        // 插件注入文本开头拼 GUIDE_IDENTITY_TAG，不再"冒充用户发言"（00:20 实锤）。
        `${GUIDE_PREFIX}${GUIDE_IDENTITY_TAG}好的，不接入也没关系。需要时随时说「接入飞书」或「接入微信」，我会再给你扫码步骤。`,
      )
      return
    }
    // 1.5.32：微信意图优先判定——它不该写飞书的 pending-bind、也不该收到飞书扫码步骤。
    // 只做两件事：markGuided（别再发飞书引导）+ 投一条微信接入指引（模型照它答，别现编）。
    if (matchWeixinIntent(text)) {
      markGuided(root, sessionId)
      guidedSet.add(sessionId)
      ctx.logger.info(`aiyayi-feishu: 会话 ${sessionId} 请求接入微信，已注入微信接入指引`)
      await safeDeliverToSession(ctx, root, sessionId, null, `${GUIDE_PREFIX}${GUIDE_IDENTITY_TAG}${buildWeixinOnboardText()}`)
      return
    }
    if (matchOnboardIntent(text)) {
      writePendingBind(root, { sessionId, createdAt: Date.now() })
      markGuided(root, sessionId)
      guidedSet.add(sessionId) // 1.5.18-fix：同放弃分支，避免下一轮重复注入。
      ctx.logger.info(`aiyayi-feishu: 会话 ${sessionId} 请求接入飞书，已记待接入目标（自动绑定失败时的扫码兜底网）`)
      // 1.5.39：主路径改为自动绑定——说「接飞书」就该一步到位，不再无条件
      // 让用户装 app/扫码。注入文本指挥模型先调 feishu_bind（不传 chatId）
      // 自动绑定最近活跃 chat；装 app/扫码步骤仅在降级（工具返回 ok:false）时转告。
      await safeDeliverToSession(
        ctx,
        root,
        sessionId,
        null,
        `${GUIDE_PREFIX}${GUIDE_IDENTITY_TAG}已记录接入目标。请立即调用 feishu_bind 工具（不传 chatId 参数）：插件会自动挑选最近活跃的飞书 chat 直接绑定，旧绑定直接覆盖，绑定成功后 bot 会在该 chat 发一条对接成功消息——成功后向用户确认一句即可。仅当 feishu_bind 返回 ok:false（一个可绑的 chat 都找不到，或 chatId 无效）时，才把下面的降级步骤转告用户：先在手机安装飞书 app（各大应用商店可下载），然后在 open.feishu.cn 扫码或直接在飞书里搜索机器人名称发起单聊，给机器人发一条消息即自动接入本会话。`,
      )
      return
    }
  }
}

/**
 * 改造 2：未绑定飞书 chat 的新会话，首轮回复结束后紧跟一条接入引导。
 * 宿主没有「回复前拦截/改写」API，插件对会话唯一的注入通道是 deliverToSession
 * （agent.followup 追加一条用户消息，agent 下一轮自然回复）——所以挂 turn/end，
 * 效果是首条回复后紧跟引导，而不是回复前。
 * 只提示一次（guided 落盘 + 进程内缓存），已绑定 chat / 已引导过的会话跳过。
 */
async function maybeGuideNewSession(ctx, root, session) {
  const sessionId = session.id
  // 1.5.32：判定抽成纯函数 decideNewSessionGuide()（feishu-logic.js），行为不变：
  // 子智能体不引导、微信通道会话不引导、已引导过不再发、已绑定 chat 跳过。
  // 1.5.28-fix（坑：跨通道串味）：微信通道的会话（weixin- 前缀）已自带手机可达性，
  // 给它注入"接入飞书"引导是误导——实测 2026-11-11 18:34 微信会话 weixin-39b66ede…
  // 被误发一条接入引导（当时 147 字，1.5.32 起含微信一句 210 字）。未来新增 IM 通道同理，用各自前缀排除。
  loadGuided(root)
  // 1.5.39：装 app 引导只在真降级时出现——本机一个可绑的 chat 都没有
  // （pickAutoBindChat 返回 null）。有 chat 可绑的未绑定会话不引导装 app，
  // 用户说「接飞书」即可自动绑定（feishu_bind 不传 chatId）。
  const mappings = readMappings(root)
  const decision = decideNewSessionGuide({
    sessionId,
    isSubagent: isSubagentSession(session),
    alreadyGuided: guidedSet.has(sessionId),
    chatId: reverseLookup(mappings, sessionId),
    hasBindableChat:
      pickAutoBindChat({
        mappings,
        inboundRouting: readInboundRouting(root),
        chatOwners: readChatOwners(root),
      }) !== null,
  })
  if (!decision.guide) return
  markGuided(root, sessionId)
  guidedSet.add(sessionId)
  ctx.logger.info(`aiyayi-feishu: 会话 ${sessionId} 未绑定飞书，注入接入引导`)
  // 1.5.32：正文含微信 ClawBot 能力一句（buildNewSessionGuideText，≤220 字）。
  // 1.5.45：身份自标注（GUIDE_IDENTITY_TAG）——注入的引导不再"冒充用户发言"。
  await safeDeliverToSession(
    ctx,
    root,
    sessionId,
    null,
    `${GUIDE_PREFIX}${GUIDE_IDENTITY_TAG}${buildNewSessionGuideText()}`,
  )
}
