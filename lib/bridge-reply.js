/**
 * bridge-reply.js — dsh-aiyayi 插件侧「中继邮差」的通用出口插件（DESIGN.md §14.5）。
 *
 * 历史：relay flush 原挂在 aiyayi-feishu 的 flushReply 里（commit 6a1b047），但飞书
 * 通道随双 bot 迁桥停用后钩子所在通道不再运行，邮差永不触发。修法=触发点搬家：
 * 挂到**不依赖任何通道存活**的宿主级 session/event 总线——assistant/message 攒
 * 文本（按 step 渐进追加，坑 #73 口径），turn/end 冲出（turn/start 兜底冲残留）。
 * 与通道的关系：通道（feishu/weixin）各自的回发是它们自己的事；本插件只负责
 * 桥中继这一条腿，清单（bridge-sessions.json）未命中的会话零开销。
 *
 * 配置：cordis.patch.yml 里 bridgeRelay（enabled 默认 true；bridgeDir/secret
 * 透传给 lib/bridge-relay.js；secret 缺省回落 feishu/config.json 的
 * bridgeRelay.secret——迁桥前那层配置曾是唯一配置处，向后兼容不搬用户文件）。
 * 协议不变：bridgeDir 端口发现 / relaySecret 鉴权 / 失败缓存合并全在
 * lib/bridge-relay.js，本文件只是触发点。
 *
 * 隐私：原文不落日志——只有 sessionId 截断 + 条数（bridge-relay 内保证）。
 * 坑 #68 口径：fire-and-forget 的 POST 绝不让 rejection 逃逸成宿主 fatal。
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { resolveRoot } from './home.js'
import { readRelaySessionSet, relayFlush, RELAY_CACHE_LIMIT } from './bridge-relay.js'

export const name = 'aiyayi-bridge-reply'

/** 从 feishu/config.json 读 bridgeRelay.secret（向后兼容，文件缺失/无字段返回 ''）。 */
export function readLegacySecret(root) {
  try {
    const file = join(root, 'feishu', 'config.json')
    if (!existsSync(file)) return ''
    const j = JSON.parse(readFileSync(file, 'utf8'))
    const s = j?.bridgeRelay?.secret
    return typeof s === 'string' ? s : ''
  } catch {
    return ''
  }
}

/** 把宿主 assistant 消息抽成文本（content 数组里 type=text 拼接）。 */
function extractText(message) {
  if (!message || !Array.isArray(message.content)) return ''
  return message.content
    .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('')
}

/**
 * @param {object} ctx cordis 上下文（logger / on / effect）
 * @param {object} config patch 里的 bridgeRelay 配置
 */
export function apply(ctx, config = {}) {
  if (config.enabled === false) {
    ctx.logger.info('aiyayi-bridge-reply: 中继邮差未启用（bridgeRelay.enabled=false），不挂任何监听。')
    return
  }
  let root = ''
  try {
    root = resolveRoot().root
  } catch (error) {
    ctx.logger.warn(`aiyayi-bridge-reply: 记忆根不可达，中继邮差停用: ${String(error)}`)
    return
  }
  const secret = config.secret || readLegacySecret(root)
  const bridgeDir = config.bridgeDir || ''
  const sessionSet = () => (config.enabled === false ? new Set() : readRelaySessionSet(root))
  const cache = new Map() // sessionId → 失败缓存 texts（上限 RELAY_CACHE_LIMIT 丢最旧）
  // sessionId → 累积 assistant 文本（多段以 \n\n 合并，坑 #73 口径）。
  // 只对清单内会话攒（未命中零开销，防内存堆积）。
  const pendingReplies = new Map()

  const relayFlushSession = (sessionId, texts) => {
    void relayFlush({
      sessionSet: sessionSet(),
      cache,
      bridgeDir,
      secret,
      sessionId,
      texts,
      log: (m) => ctx.logger.info(`aiyayi-bridge-reply: ${m}`),
    }).catch(() => {})
  }

  const flushReply = (sessionId) => {
    const text = pendingReplies.get(sessionId)
    pendingReplies.delete(sessionId)
    if (text) relayFlushSession(sessionId, [text])
  }

  ctx.effect(
    () =>
      ctx.on('session/event', (session, event) => {
        try {
          const sessionId = session?.id
          if (!sessionId) return
          const type = event?.type
          if (type === 'assistant/message') {
            // 宿主 assistant/message 事件的载荷在 event.data.message（坑 #62）。
            const message = event.data?.message
            if (!message) return
            const text = extractText(message).trim()
            if (!text) return
            if (!sessionSet().has(sessionId)) return // 清单外的会话不攒
            const prev = pendingReplies.get(sessionId)
            pendingReplies.set(sessionId, prev ? `${prev}\n\n${text}` : text)
            return
          }
          if (type === 'turn/end') {
            flushReply(sessionId)
            return
          }
          if (type === 'turn/start') {
            // 上一轮若因异常没等到 turn/end，这里兜底冲掉残留。
            flushReply(sessionId)
          }
        } catch (error) {
          ctx.logger.warn(`aiyayi-bridge-reply: session/event 处理失败: ${String(error)}`)
        }
      }),
    'aiyayi-bridge-reply.reply-relay()',
  )

  ctx.logger.info(
    `aiyayi-bridge-reply: 中继邮差已就绪（清单 ${readRelaySessionSet(root).size} 个会话，secret ${secret ? '已配置' : '未配置'}）`,
  )
}
