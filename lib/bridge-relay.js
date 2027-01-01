/**
 * bridge-relay.js — dsh-aiyayi 插件侧「中继邮差」（DESIGN.md §14.5，aiyayi-bridge 仓）。
 *
 * 插件在回复出口把清单内（bridge-sessions.json）会话的助手文本 POST 给
 * aiyayi-bridge 的中继端点（POST http://127.0.0.1:<port>/internal/relay）。
 * 桥侧是唯一权威绑定表：sessionId 未被桥绑定时桥回 sent=0，插件只记日志不重试。
 *
 * 协议（照桥仓 src/relay.mjs 实锤口径，2027-01-01）：
 *  - 鉴权：body 带 relaySecret（桥实现按 body 字段比对，非 header）；
 *    同时带 X-Relay-Secret 头（值同），兼容未来 header 校验。
 *  - 请求体：{ relaySecret, sessionId, channel, chatId, texts: string[] }
 *  - 端口发现：读桥仓 bridge/logs/relay-port（桥启动时原子落盘），
 *    读不到/解析失败 = 桥不在，本次失败进缓存。
 *  - 响应：200 {ok:true, sent:n}；403 密钥错；400 形状错；连接失败/超时。
 *  - 限制：单请求 body ≤512KB（超限断连），flush 前先裁剪。
 *
 * 失败缓存：POST 失败不重试轰炸，文本进缓存（带上限 256 条，超限丢最旧），
 * 下一轮 flush 时与新文本合并一次 POST（先读后清）。
 *
 * 隐私：原文不落日志——日志只记 sessionId 截断 + 条数 + 结果（与桥侧口径一致）。
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** 失败缓存上限（条，texts 段数计；超出丢最旧）。 */
export const RELAY_CACHE_LIMIT = 256
/** POST 超时（ms），照 §14.5 第 6 条。 */
export const RELAY_TIMEOUT_MS = 3000
/** 单请求 body 上限（桥 512KB 断连线，留余量裁到 480KB）。 */
export const RELAY_BODY_LIMIT = 480 * 1024

/**
 * 读桥的中继端口文件（bridge/logs/relay-port，纯数字文本）。
 * @param {string} bridgeDir - 桥仓根目录（bridge/ 的上一级）。
 * @returns {number|null} 端口号；文件缺失/内容不合法返回 null（=桥不在）。
 */
export function readRelayPort(bridgeDir) {
  try {
    const file = join(bridgeDir, 'bridge', 'logs', 'relay-port')
    if (!existsSync(file)) return null
    const raw = readFileSync(file, 'utf8').trim()
    const port = Number(raw)
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return null
    return port
  } catch {
    return null
  }
}

/**
 * 读插件侧静态清单（feishu 根目录 bridge-sessions.json，{sessionIds: []}）。
 * 清单由桥侧/手工维护，插件只读；文件缺失/损坏 = 空清单（零开销）。
 * @param {string} root - 记忆根。
 * @returns {Set<string>}
 */
export function readRelaySessionSet(root) {
  try {
    const file = join(root, 'feishu', 'bridge-sessions.json')
    if (!existsSync(file)) return new Set()
    const j = JSON.parse(readFileSync(file, 'utf8'))
    const ids = Array.isArray(j?.sessionIds) ? j.sessionIds : []
    return new Set(ids.filter((s) => typeof s === 'string' && s))
  } catch {
    return new Set()
  }
}

/**
 * 裁剪 texts 使 JSON body 不超限：整体超限时从最旧开始丢整段。
 * @param {string[]} texts
 * @param {string} sessionId
 * @param {string} secret
 * @param {string} [channel] @param {string} [chatId]
 * @returns {string[]} 裁剪后的 texts（可能为空数组）。
 */
export function trimTextsForBody(texts, sessionId, secret, channel, chatId) {
  const mk = (arr) =>
    JSON.stringify({ relaySecret: secret, sessionId, channel, chatId, texts: arr })
  let arr = [...texts]
  while (arr.length > 0 && Buffer.byteLength(mk(arr), 'utf8') > RELAY_BODY_LIMIT) {
    arr = arr.slice(1) // 丢最旧段，保最新的（下同缓存丢旧口径）
  }
  return arr
}

/**
 * 把失败缓存与新文本合并成待发 texts（先读后清；缓存带上限丢最旧）。
 * @param {Map<string, string[]>} cache - sessionId → 攒着的失败 texts（可变，就地更新）。
 * @param {string} sessionId
 * @param {string[]} newTexts
 * @returns {string[]} 合并后的 texts（并从缓存里摘除该会话）。
 */
export function mergeCached(cache, sessionId, newTexts) {
  const cached = cache.get(sessionId) || []
  cache.delete(sessionId)
  let merged = [...cached, ...newTexts]
  if (merged.length > RELAY_CACHE_LIMIT) merged = merged.slice(merged.length - RELAY_CACHE_LIMIT)
  return merged
}

/**
 * POST 一批文本给桥中继端点。不抛错（失败返回 {ok:false, reason}）——
 * 调用方（fire-and-forget，坑 #68 口径）不得让 rejection 逃逸成宿主 fatal。
 * @param {object} opts { port, secret, sessionId, channel, chatId, texts, fetchImpl? }
 * @returns {Promise<{ok: boolean, sent?: number, reason?: string}>}
 */
export async function relayPost({ port, secret, sessionId, channel, chatId, texts, fetchImpl }) {
  const f = fetchImpl || globalThis.fetch
  if (!port || !secret) return { ok: false, reason: 'no-port-or-secret' }
  if (!sessionId || !Array.isArray(texts) || texts.length === 0) return { ok: false, reason: 'bad-shape' }
  const trimmed = trimTextsForBody(texts, sessionId, secret, channel, chatId)
  if (trimmed.length === 0) return { ok: false, reason: 'oversize-all-dropped' }
  const body = JSON.stringify({ relaySecret: secret, sessionId, channel, chatId, texts: trimmed })
  try {
    const res = await f(`http://127.0.0.1:${port}/internal/relay`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-relay-secret': secret, // 桥按 body 校验；此头为兼容未来 header 口径
      },
      body,
      signal: AbortSignal.timeout(RELAY_TIMEOUT_MS),
    })
    if (res.status === 403) return { ok: false, reason: 'auth-failed' }
    if (res.status === 400) return { ok: false, reason: 'bad-request' }
    if (res.status !== 200) return { ok: false, reason: `http-${res.status}` }
    const j = await res.json().catch(() => null)
    if (!j?.ok) return { ok: false, reason: 'bad-response' }
    return { ok: true, sent: j.sent ?? 0 }
  } catch (e) {
    return { ok: false, reason: `network: ${String(e?.message || e).slice(0, 80)}` }
  }
}

/**
 * 中继邮差编排（feishu.js flush 点调用）：
 * 命中清单的会话，把累积文本+失败缓存合并后 POST；失败文本回填缓存。
 * 纯编排不直接知道 bridgeDir/config——由调用方传参，测试友好。
 * @param {object} opts
 *   - sessionSet: Set<string> 当前清单
 *   - cache: Map<string, string[]> 失败缓存（跨轮持有，本函数就地更新）
 *   - bridgeDir / secret：端口发现与鉴权
 *   - sessionId / texts：本轮累积
 *   - channel?/chatId?：参考回传目标（桥以自己绑定表为准）
 *   - log: (msg) => void 元数据日志（原文不进）
 *   - fetchImpl?: 注入 fetch 供测试
 * @returns {Promise<{flushed: boolean, sent?: number}>}
 */
export async function relayFlush({
  sessionSet, cache, bridgeDir, secret, sessionId, texts, channel, chatId, log = () => {}, fetchImpl,
}) {
  const short = String(sessionId).slice(0, 13)
  if (!sessionSet || !sessionSet.has(sessionId)) return { flushed: false }
  if (!Array.isArray(texts) || texts.length === 0) return { flushed: false }
  const port = readRelayPort(bridgeDir)
  if (!port) {
    // 桥不在：进缓存，不重试轰炸。
    const merged = mergeCached(cache, sessionId, texts)
    cache.set(sessionId, merged)
    log(`bridge-relay: 桥端口不可得，缓存 sessionId=${short}… texts=${merged.length} 条`)
    return { flushed: false }
  }
  const merged = mergeCached(cache, sessionId, texts)
  const r = await relayPost({ port, secret, sessionId, channel, chatId, texts: merged, fetchImpl })
  if (r.ok) {
    log(`bridge-relay: relay flush sessionId=${short}… texts=${merged.length} 条 ok sent=${r.sent}`)
    return { flushed: true, sent: r.sent }
  }
  // 失败：合并文本回填缓存（带上限丢最旧），下轮 turn/end 再合并发送。
  cache.set(sessionId, merged.slice(Math.max(0, merged.length - RELAY_CACHE_LIMIT)))
  log(`bridge-relay: relay flush sessionId=${short}… texts=${merged.length} 条 fail (${r.reason})，已缓存`)
  return { flushed: false }
}
