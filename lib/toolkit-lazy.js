/**
 * aiyayi-toolkit / lazy（按需检索）模式（2026-12-25 新增）
 *
 * **要解决的问题**：清单工具一多（几十条），expanded 模式把每条注册成独立工具全部
 * 展开进工具面 + 系统提示词，每轮固定吃 token 且抬高误调率。lazy 模式反其道：
 * **清单工具一条都不展开注册**，工具面只挂两个固定元工具，模型随用随查、查到即用：
 *   · `toolbox_search(query?/regex?/name?/category?/topN?)` —— 只读，查清单索引；
 *   · `toolbox_call(name, args?)` —— 按 name 调度执行清单工具（sync 阻塞回结果 / async 立回 taskId）。
 *
 * **硬边界（任务书钦定，写死在这里）**：
 *   1. 检索是**纯内存操作，绝不 spawn 进程**——元工具本体是 lib 内静态工具；
 *   2. 清单缓存：每次调用 `statSync` 清单文件 mtime，**变了才重解析、没变用缓存索引**
 *      ——清单热插拔零 reload；清单炸了报"条目名 + 行号 + 原因"，不静默，且元工具
 *      自身不在清单里，search 永远可用；
 *   3. 正则护栏：长度上限 500、flags 白名单 i/m/s/u/g、编译 try-catch；**正则执行放
 *      worker_threads + 硬超时 terminate**——Promise.race 拦不住灾难性回溯（worker 线程
 *      不堵主线程事件循环，超时直接 terminate 连模式一起报回）；
 *   4. 四种检索模式互斥（优先级 name > regex > category > query）：精确名取详情 /
 *      正则搜 name+usage 原文 / 类目浏览+全量目录 / 关键词分词（AND）对
 *      name+aliases+brief+category 摘要匹配；命中标注来源；
 *   5. 返回摘要=名字+一句话+类目+mode+capabilities 概要+失效状态；完整 usage 可内联
 *      （name 模式）或二跳；查无结果给最近似候选 + 类目导航，**不许空手回**；
 *   6. 参数校验在调度器层按条目 usage（buildParamsSchema 产物）做，失败把用法原文
 *      报回；能力 enforce 沿用 1.6.1 capabilities 口径（executeManifestTool 原样复用，
 *      本模块不重复实现 enforce）；mode 照清单静态声明分流 sync/async
 *      （async 走 toolkit-async 既有 startDetachedTask 登记+投递）；
 *   7. **expanded 默认模式行为零变化**（回归红线）：lazyMode 配置不开时，本模块
 *      一个工具都不注册、一行逻辑都不走。
 *
 * 清单新字段（向后兼容，缺省自动推导）：
 *   · `category`（可选字符串）——类目，用于类目浏览与检索维度；缺省 ''；
 *   · `aliases`（可选字符串数组）——检索别名；缺省从 name 自动切词推导；
 *   · `brief`（可选一句话摘要）；缺省从 description 首行推导（≤120 字符截断）。
 *   这三个字段在 lib/toolkit-manifest.js 的 KNOWN_ENTRY_KEYS 透传（不校验失败、不告警），
 *   老清单没有任何新字段也照常工作。
 */

import { dirname, join } from 'node:path'
import { readFileSync, statSync } from 'node:fs'
import { Worker } from 'node:worker_threads'
import { resolveRoot } from './home.js'
import { MANIFEST_NAME, parseManifestText, resolveManifestPathCfg } from './toolkit-manifest.js'

/* ------------------------------------------------------------------ *
 * 一、常量与护栏参数
 * ------------------------------------------------------------------ */

/** toolkit 配置开关键名（toolkit.js DEFAULT_CONFIG.lazyMode，默认 false=expanded）。 */
export const LAZY_CONFIG_KEY = 'lazyMode'

/** regex 模式长度上限（护栏，超出直接拒绝不进线程）。 */
export const REGEX_MAX_LENGTH = 500

/** flags 白名单（其余一律拒绝）。 */
export const REGEX_ALLOWED_FLAGS = ['i', 'g', 'm', 's', 'u']

/** 正则求值硬超时（ms）。2000ms：求值本身微秒级，超时只杀灾难性回溯——
 * 500ms 档实测会被 worker 线程启动/调度抖动误杀正常求值（2026-12-26 负载机复现）。 */
export const REGEX_TIMEOUT_MS = 2000

/** 摘要默认条数与上限。 */
export const SEARCH_DEFAULT_TOP_N = 8
export const SEARCH_MAX_TOP_N = 50

/** brief 自动推导的长度上限（字符）。 */
const BRIEF_MAX_CHARS = 120

/* ------------------------------------------------------------------ *
 * 二、索引构建（纯函数 + 派生字段）
 * ------------------------------------------------------------------ */

/** 蛇形/驼峰/连字符切词（别名自动推导用）：demo_tool → [demo, tool]；parseHTTP → [parse, HTTP]。 */
export function splitNameTokens(name) {
  const text = String(name ?? '')
  const out = []
  // 驼峰边界：小写/数字→大写处切开（连续大写归前段尾，如 parseHTTP → parse/HTTP）。
  const camel = text.replace(/([a-z0-9])([A-Z])/g, '$1 $2')
  for (const token of camel.split(/[^A-Za-z0-9]+/u)) {
    if (token.length >= 2) out.push(token)
  }
  return [...new Set(out)]
}

/** description → 一句话摘要：首个非空行、超长截断。 */
export function deriveBrief(description) {
  const firstLine = String(description ?? '').split('\n').map((line) => line.trim()).find((line) => line.length > 0) ?? ''
  if (firstLine.length <= BRIEF_MAX_CHARS) return firstLine
  return `${firstLine.slice(0, BRIEF_MAX_CHARS)}…`
}

/** 分词检索用的统一小写化。 */
const lower = (text) => String(text ?? '').toLowerCase()

/**
 * 把一条 validateEntry 产物压成索引行（检索视图 + 执行视图共用）。
 * valid=false 的条目也进索引（标失效状态，检索能看见、调用会明确报错）。
 * `raw` 保留 validateEntry 原始产物——executeManifestTool 需要 script/env/cwd/requires
 * 等执行字段，索引行只存检索所需子集，执行时取 raw。
 */
export function buildIndexEntry(entry, { line = 0 } = {}) {
  const brief = String(entry.brief ?? '').trim() || deriveBrief(entry.description)
  const category = String(entry.category ?? '').trim()
  const aliases = Array.isArray(entry.aliases)
    ? entry.aliases.map((item) => String(item ?? '').trim()).filter(Boolean)
    : splitNameTokens(entry.name)
  return {
    name: entry.name || `tools[${entry.index}]`,
    enabled: entry.enabled === true,
    mode: entry.mode === 'sync' ? 'sync' : 'async',
    description: String(entry.description ?? ''),
    brief,
    category,
    aliases,
    params: entry.params ?? { type: 'object', additionalProperties: false, properties: {}, required: [] },
    timeoutMs: entry.timeoutMs,
    capabilitiesDeclared: entry.capabilitiesDeclared === true,
    capabilities: entry.capabilities ?? null,
    valid: (entry.problems?.length ?? 0) === 0,
    invalidReason: (entry.problems ?? []).join('；'),
    index: entry.index ?? -1,
    line,
    raw: entry,
  }
}

/**
 * 清单原文里定位一个条目 name 字段的物理行号（1 起；找不到 0）。
 * 用途：坏条目报"条目名+行号+原因"——problems 里的 tools[N] 只是数组序，行号得回原文找。
 */
export function findEntryLine(rawText, name) {
  const target = String(name ?? '')
  if (!target) return 0
  const escaped = target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(`"name"\\s*:\\s*"${escaped}"`).exec(String(rawText ?? ''))
  if (!match) return 0
  return String(rawText).slice(0, match.index).split('\n').length
}

/**
 * 解析清单文本 → lazy 索引（**纯内存，不 spawn**）。
 * @returns {{ok, fatal, problems: string[], entries: object[], categories: string[], path, root}}
 *   problems 每条=「条目名（第 N 行）：原因」（行号=清单原文物理行；定位不到只报条目名）。
 */
export function buildIndexFromText(text, { path = '', root = '', env } = {}) {
  const manifest = parseManifestText(text, { path, root, env })
  return indexFromManifest(manifest, text)
}

export function indexFromManifest(manifest, rawText = '') {
  const problems = (manifest.problems ?? []).map((item) => {
    const line = findEntryLine(rawText, item.name)
    const lineMark = line > 0 ? `（第 ${line} 行）` : ''
    return `${item.name}${lineMark}：${item.reason}`
  })
  const entries = (manifest.entries ?? []).map((entry) => buildIndexEntry(entry, { line: findEntryLine(rawText, entry.name) }))
  const categories = [...new Set(entries.map((entry) => entry.category).filter(Boolean))]
  return {
    ok: manifest.ok === true && !manifest.fatal,
    fatal: String(manifest.fatal ?? ''),
    problems,
    entries,
    categories,
    path: String(manifest.path ?? ''),
    root: String(manifest.root ?? ''),
  }
}

/* ------------------------------------------------------------------ *
 * 三、mtime 缓存（热插拔零 reload）
 * ------------------------------------------------------------------ */

const cache = new Map() // resolvedPath → { mtimeMs, index }

/** 只给单测的缓存重置口。 */
export function resetIndexCache() {
  cache.clear()
}

/** 缓存现状（单测/排查用；不暴露条目本体，防误用）。 */
export function cacheState() {
  return [...cache.entries()].map(([key, value]) => ({ key, mtimeMs: value.mtimeMs, entries: value.index.entries.length }))
}

/** 解析清单绝对路径（cfg.manifestPath 接管、cfg.manifestFilename 可移植档，或 <记忆根>/toolbox.json）。 */
export function resolveManifestPathFor(cfg = {}) {
  // 与 toolkit.js 的展开注册同一解析器（resolveManifestPathCfg）：
  // manifestFilename 档只给记忆根下文件名，随搬家自动跟随、零盘符。
  const resolved = resolveManifestPathCfg(cfg)
  if (resolved) return resolved
  let root = ''
  try {
    root = String(resolveRoot()?.root ?? '')
  } catch {
    root = ''
  }
  return root ? join(root, MANIFEST_NAME) : ''
}

/**
 * 拿索引：statSync 一次清单 mtime —— 变了才重解析、没变用缓存。
 * 文件不存在 → 空索引（exists:false，正常情况不是错）；stat/读失败 → 带错误的空索引（不抛）。
 * @returns {{index: object, exists: boolean, path: string, fromCache: boolean, error: string}}
 */
export function getLazyIndex(cfg = {}, env = process.env) {
  const path = resolveManifestPathFor(cfg)
  if (!path) {
    const empty = { ok: false, fatal: '', problems: [], entries: [], categories: [], path: '', root: '' }
    return { index: empty, exists: false, path: '', fromCache: false, error: '记忆根未解析（location.json / AIYAYI_HOME / 默认路径都拿不到）' }
  }
  let mtimeMs = 0
  try {
    mtimeMs = statSync(path).mtimeMs
  } catch (error) {
    const missing = error?.code === 'ENOENT'
    if (missing) cache.delete(path)
    const empty = { ok: true, fatal: '', problems: [], entries: [], categories: [], path, root: '' }
    return { index: empty, exists: !missing, path, fromCache: false, error: missing ? '' : `清单探测失败：${error?.message ?? error}` }
  }
  const hit = cache.get(path)
  if (hit && hit.mtimeMs === mtimeMs) {
    return { index: hit.index, exists: true, path, fromCache: true, error: '' }
  }
  let text = ''
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    cache.delete(path)
    const broken = { ok: false, fatal: `清单读取失败：${error?.message ?? error}`, problems: [], entries: [], categories: [], path, root: '' }
    return { index: broken, exists: true, path, fromCache: false, error: '' }
  }
  // 相对 script 按清单所在目录（=记忆根）解析，与 loadManifest 的口径一致。
  const index = buildIndexFromText(text, { path, root: dirname(path), env })
  cache.set(path, { mtimeMs, index })
  return { index, exists: true, path, fromCache: false, error: '' }
}

/* ------------------------------------------------------------------ *
 * 四、检索四模式（优先级：name > regex > category > query）
 * ------------------------------------------------------------------ */

/** 命中来源标注：名字/别名/说明/类目 的组合。 */
function matchSources(entry, tokens) {
  const sources = []
  const hayName = lower(entry.name)
  const hayAlias = lower(entry.aliases.join(' '))
  const hayBrief = lower(entry.brief)
  const hayCategory = lower(entry.category)
  const hit = (hay) => tokens.every((token) => hay.includes(token))
  if (hit(hayName)) sources.push('名字命中')
  if (hit(hayAlias)) sources.push('别名命中')
  if (hit(hayBrief)) sources.push('说明命中')
  if (entry.category && hit(hayCategory)) sources.push('类目命中')
  return sources
}

/** 关键词分词：非字母数字边界切开（Unicode 感知，汉字成串保留），小写，去重，滤空。 */
export function tokenizeQuery(query) {
  return [...new Set(
    String(query ?? '')
      .split(/[^\p{L}\p{N}]+/u)
      .map((token) => token.toLowerCase())
      .filter(Boolean),
  )]
}

/**
 * 关键词模式：query 分词后 AND 匹配 name/aliases/brief/category（摘要层，不搜 usage 原文——
 * 要搜原文走 regex 模式，两档分开是刻意的：摘要层快且准，原文层慢但全）。
 */
export function searchByKeyword(index, query) {
  const tokens = tokenizeQuery(query)
  if (tokens.length === 0) return { mode: 'keyword', tokens, hits: [], reason: 'query 分词后为空' }
  const hits = []
  for (const entry of index.entries) {
    const sources = matchSources(entry, tokens)
    if (sources.length > 0) hits.push({ entry, sources })
  }
  return { mode: 'keyword', tokens, hits, reason: '' }
}

/** 类目模式：按 category 过滤；category 为空 = 全量目录。 */
export function searchByCategory(index, category) {
  const want = String(category ?? '').trim().toLowerCase()
  if (!want) {
    return { mode: 'category', category: '', hits: index.entries.map((entry) => ({ entry, sources: ['目录'] })), reason: '' }
  }
  const hits = index.entries
    .filter((entry) => lower(entry.category) === want)
    .map((entry) => ({ entry, sources: ['类目命中'] }))
  return { mode: 'category', category: want, hits, reason: hits.length === 0 ? `没有类目 ${JSON.stringify(category)}` : '' }
}

/** 精确名模式：name 大小写不敏感全等。 */
export function searchByName(index, name) {
  const want = String(name ?? '').trim().toLowerCase()
  if (!want) return null
  const entry = index.entries.find((item) => lower(item.name) === want)
  return { mode: 'name', name: want, hits: entry ? [{ entry, sources: ['精确名'] }] : [], reason: entry ? '' : `没有名为 ${JSON.stringify(name)} 的条目` }
}

/** 摘要行（单行一条：名字+mode+类目+一句话+失效标+命中来源）。 */
export function briefLine(entry, sources = []) {
  const status = entry.valid ? (entry.enabled ? '' : '（enabled:false 已停用）') : '（失效：校验未过，详情二跳看原因）'
  const cat = entry.category ? ` [${entry.category}]` : ''
  const src = sources.length > 0 ? ` <${sources.join('/')}>` : ''
  return `${entry.name}[${entry.mode}]${cat} ${entry.brief}${status}${src}`
}

/** 详情块（name 模式 / 二跳用：完整 usage、参数 schema、能力概要、失效原因、调用示例）。 */
export function detailBlock(entry, { manifestPath = '' } = {}) {
  const lines = [
    `name: ${entry.name}`,
    `mode: ${entry.mode}${entry.enabled ? '' : '（enabled:false，当前停用——可用 toolbox_configure 打开）'}`,
    `类目: ${entry.category || '（未标类目）'}`,
    `别名: ${entry.aliases.join('、') || '（无）'}`,
    `说明（usage 原文）: ${entry.description || '（无）'}`,
    `参数 schema: ${JSON.stringify(entry.params)}`,
    `超时: ${entry.timeoutMs}ms`,
    `capabilities: ${entry.capabilitiesDeclared ? JSON.stringify(entry.capabilities) : '未声明（全量能力）'}`,
    `状态: ${entry.valid ? '校验通过' : `失效——${entry.invalidReason}`}`,
    manifestPath ? `清单: ${manifestPath}` : '',
  ]
  const argsHint = Object.keys(entry.params?.properties ?? {})
  lines.push(`调用示例: toolbox_call(name: ${JSON.stringify(entry.name)}${argsHint.length > 0 ? `, args: {"${argsHint[0]}": …}` : ''})`)
  return lines.filter((line) => line !== '').join('\n')
}

/** 最近似候选：token 重合打分（查无结果时给导航，不许空手回）。 */
export function nearestCandidates(index, tokens, limit = 5) {
  const scored = index.entries
    .map((entry) => {
      const hay = lower(`${entry.name} ${entry.aliases.join(' ')} ${entry.brief} ${entry.category}`)
      const score = tokens.reduce((acc, token) => acc + (hay.includes(token) ? 1 : 0), 0)
      return { entry, score }
    })
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || a.entry.name.localeCompare(b.entry.name))
  return scored.slice(0, limit).map((item) => item.entry)
}

/** 截断带总计数。 */
function withTopN(hits, topN) {
  const cap = Math.min(Math.max(Number.isInteger(topN) && topN > 0 ? topN : SEARCH_DEFAULT_TOP_N, 1), SEARCH_MAX_TOP_N)
  return { shown: hits.slice(0, cap), total: hits.length, truncated: hits.length > cap, cap }
}

/** 类目导航段（查无/目录模式用）。 */
function categoryNav(index) {
  if (index.categories.length === 0) return ''
  return `全部类目：${index.categories.join('、')}（用 category 参数按类目浏览）`
}

/**
 * 检索调度（同步部分）：按优先级分派到 name / category / keyword（regex 由 lazySearch 外层处理）。
 * @returns {{mode, ok, text}} text 是给模型的正文。
 */
export function dispatchSearch(args, index, { manifestPath = '' } = {}) {
  const topN = Number.isInteger(args?.topN) ? args.topN : undefined
  const name = String(args?.name ?? '').trim()
  const category = String(args?.category ?? '').trim()
  const query = String(args?.query ?? '').trim()

  // ── 精确名：详情 ──
  if (name) {
    const result = searchByName(index, name)
    if (result.hits.length > 0) {
      return { mode: 'name', ok: true, text: detailBlock(result.hits[0].entry, { manifestPath }) }
    }
    const candidates = nearestCandidates(index, tokenizeQuery(name))
    const lines = [`查无此名：${name}`]
    if (candidates.length > 0) lines.push('最近似候选：', ...candidates.map((entry) => `  ${briefLine(entry)}`))
    const nav = categoryNav(index)
    if (nav) lines.push(nav)
    return { mode: 'name', ok: false, text: lines.join('\n') }
  }

  // ── 类目 / 目录 ──
  if (category) {
    const result = searchByCategory(index, category)
    const { shown, total, truncated, cap } = withTopN(result.hits, topN)
    if (total === 0) {
      const lines = [`类目 ${JSON.stringify(category)} 下没有条目。`]
      const nav = categoryNav(index)
      if (nav) lines.push(nav)
      const candidates = nearestCandidates(index, tokenizeQuery(category))
      if (candidates.length > 0) lines.push('最近似条目：', ...candidates.map((entry) => `  ${briefLine(entry)}`))
      return { mode: 'category', ok: false, text: lines.join('\n') }
    }
    const lines = [`类目 ${result.category}（${total} 条${truncated ? `，显示前 ${cap} 条` : ''}）：`, ...shown.map((hit) => `  ${briefLine(hit.entry, hit.sources)}`)]
    return { mode: 'category', ok: true, text: lines.join('\n') }
  }

  // ── 关键词 ──
  if (query) {
    const result = searchByKeyword(index, query)
    const { shown, total, truncated, cap } = withTopN(result.hits, topN)
    if (total === 0) {
      const lines = [`关键词 ${JSON.stringify(query)} 无命中（分词：${result.tokens.join('、') || '空'}）。`]
      const candidates = nearestCandidates(index, result.tokens)
      if (candidates.length > 0) lines.push('最近似候选：', ...candidates.map((entry) => `  ${briefLine(entry)}`))
      const nav = categoryNav(index)
      if (nav) lines.push(nav)
      lines.push('要搜 usage 原文可用 regex 参数（走正则模式，慢但全）。')
      return { mode: 'keyword', ok: false, text: lines.join('\n') }
    }
    const lines = [
      `关键词 ${JSON.stringify(query)}：${total} 条命中${truncated ? `（显示前 ${cap} 条）` : ''}：`,
      ...shown.map((hit) => `  ${briefLine(hit.entry, hit.sources)}`),
      '详情二跳：把想看的条目名填进 name 参数。',
    ]
    return { mode: 'keyword', ok: true, text: lines.join('\n') }
  }

  // ── 全量目录（无有效参数）──
  const { shown, total, truncated, cap } = withTopN(index.entries.map((entry) => ({ entry, sources: ['目录'] })), topN)
  const lines = [`全量目录（${total} 条${truncated ? `，显示前 ${cap} 条` : ''}）：`, ...shown.map((hit) => `  ${briefLine(hit.entry, hit.sources)}`)]
  if (index.entries.length === 0) lines.push(`清单为空（${manifestPath || '记忆根未解析'}）。`)
  const nav = categoryNav(index)
  if (nav) lines.push(nav)
  return { mode: 'catalog', ok: true, text: lines.join('\n') }
}

/* ------------------------------------------------------------------ *
 * 五、正则求值：worker_threads + 硬超时 terminate
 * ------------------------------------------------------------------ */

/** worker 线程内跑的代码（eval 模式按 CJS 执行，require 可用；pattern/flags/target 经 postMessage 进来）。 */
const REGEX_WORKER_SOURCE = `
const { parentPort } = require('node:worker_threads');
parentPort.on('message', ({ pattern, flags, target }) => {
  try {
    const fn = new Function('pattern', 'flags', 'target',
      'const re = new RegExp(pattern, flags); re.lastIndex = 0; return re.test(target);');
    parentPort.postMessage({ ok: true, matched: fn(pattern, flags, target) });
  } catch (error) {
    parentPort.postMessage({ ok: false, error: String((error && error.message) || error) });
  }
});
`

/**
 * 在 worker 线程里求值一个正则（一次性 worker，用完 terminate）。
 * 灾难性回溯会吃满 worker 线程 CPU，但**不堵主线程事件循环**；宿主侧 setTimeout 到点
 * `worker.terminate()` 硬杀——Promise.race 拦不住的场景由 terminate 兜底。
 * @returns {Promise<{matched: boolean, timedOut: boolean, error: string, durationMs: number}>}
 */
export function evalRegexInWorker(pattern, flags, target, { timeoutMs = REGEX_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    const settled = { done: false }
    let worker = null
    const started = Date.now()
    const settle = (outcome) => {
      if (settled.done) return
      settled.done = true
      clearTimeout(timer)
      try {
        worker?.terminate?.()
      } catch {
        /* 已退出就算了 */
      }
      resolve({ matched: false, timedOut: false, error: '', durationMs: Date.now() - started, ...outcome })
    }
    const timer = setTimeout(() => {
      settle({ timedOut: true, error: `正则求值超过 ${timeoutMs}ms（疑似灾难性回溯），已在护栏线程内终止` })
    }, timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
    try {
      worker = new Worker(REGEX_WORKER_SOURCE, { eval: true })
    } catch (error) {
      settle({ error: `正则护栏线程不可用：${error?.message ?? error}` })
      return
    }
    worker.on('message', (value) => {
      if (value?.ok === false) settle({ error: String(value.error ?? '正则求值失败') })
      else settle({ matched: value?.matched === true })
    })
    worker.on('error', (error) => settle({ error: `护栏线程异常：${error?.message ?? error}` }))
    worker.on('exit', () => {
      // 正常路径先收到 message 才 settle；这里兜"没发消息就退出"的异常路径。
      settle({ error: '护栏线程提前退出（无结果）' })
    })
    try {
      worker.postMessage({ pattern, flags, target })
    } catch (error) {
      settle({ error: `护栏线程通信失败：${error?.message ?? error}` })
    }
  })
}

/** regex 参数静态护栏：长度 / flags / 编译（try-catch 编译报回，不进线程）。 */
export function validateRegexInput(raw, flagsRaw) {
  const pattern = String(raw ?? '')
  if (pattern.length > REGEX_MAX_LENGTH) {
    return { ok: false, error: `regex 长度 ${pattern.length} 超上限 ${REGEX_MAX_LENGTH}，拒绝执行` }
  }
  // flags 走独立参数（不与正则尾部歧义）；缺省 'u'；白名单外字符一律拒绝。
  let flags = String(flagsRaw ?? '').trim() || 'u'
  if (flags.length > 5) {
    return { ok: false, error: `flags ${JSON.stringify(flags)} 超长（最多 5 个）` }
  }
  for (const ch of flags) {
    if (!REGEX_ALLOWED_FLAGS.includes(ch)) {
      return { ok: false, error: `regex flags 含非法字符 ${JSON.stringify(ch)}（白名单：${REGEX_ALLOWED_FLAGS.join('')}）` }
    }
  }
  try {
    new RegExp(pattern, flags)
  } catch (error) {
    return { ok: false, error: `regex 编译失败：${error?.message ?? error}` }
  }
  return { ok: true, pattern, flags }
}

/**
 * regex 模式：静态护栏 → 对每条条目的 name+usage 原文在线程里求值。
 * @returns {Promise<{mode:'regex', ok:boolean, text:string}>}
 */
export async function searchByRegex(index, raw, { topN, timeoutMs, flags } = {}) {
  const guard = validateRegexInput(raw, flags)
  if (!guard.ok) {
    return { mode: 'regex', ok: false, text: `regex 被护栏拒绝：${guard.error}（护栏：≤${REGEX_MAX_LENGTH} 字符、flags 白名单 ${REGEX_ALLOWED_FLAGS.join('')}、线程内 ${timeoutMs ?? REGEX_TIMEOUT_MS}ms 硬超时）` }
  }
  const hits = []
  for (const entry of index.entries) {
    const target = `${entry.name}\n${entry.description}`
    const outcome = await evalRegexInWorker(guard.pattern, guard.flags, target, { timeoutMs })
    if (outcome.timedOut) {
      return { mode: 'regex', ok: false, text: `regex 模式被硬超时终止（${outcome.durationMs}ms）：${outcome.error}\n模式：${JSON.stringify(guard.pattern)}（flags ${guard.flags}）——简化模式或换关键词检索。` }
    }
    if (outcome.error) {
      return { mode: 'regex', ok: false, text: `regex 模式失败：${outcome.error}` }
    }
    if (outcome.matched) hits.push({ entry, sources: ['说明命中（正则）'] })
  }
  const { shown, total, truncated, cap } = withTopN(hits, topN)
  if (total === 0) {
    const lines = [`正则 ${JSON.stringify(guard.pattern)}（flags ${guard.flags}）无命中（搜的是 name+usage 原文）。`, categoryNav(index)].filter(Boolean)
    return { mode: 'regex', ok: false, text: lines.join('\n') }
  }
  const lines = [
    `正则 ${JSON.stringify(guard.pattern)}：${total} 条命中${truncated ? `（显示前 ${cap} 条）` : ''}：`,
    ...shown.map((hit) => `  ${briefLine(hit.entry, hit.sources)}`),
  ]
  return { mode: 'regex', ok: true, text: lines.join('\n') }
}

/**
 * 给检索结果正文追加"清单问题块"（坏条目任何模式下都可见——问题不静默的口径不变）。
 */
function withProblemsSection(text, index) {
  if (!index.problems || index.problems.length === 0) return text
  return `${text}\n\n⚠ 清单里有未注册上的坏条目：\n${index.problems.map((item) => `  · ${item}`).join('\n')}`
}

/**
 * search 的完整实现（async：regex 模式要等 worker；其余模式同步路径直出）。
 * 返回 {ok, text, meta}，meta 含 mode/fromCache/path 供归一与单测。
 */
export async function lazySearch(args, cfg = {}, env = process.env) {
  const { index, exists, path, fromCache, error } = getLazyIndex(cfg, env)
  const manifestPath = path
  if (error) return { ok: false, text: `toolbox_search 无法读清单：${error}`, meta: { mode: 'error', path } }
  if (index.fatal) {
    return {
      ok: false,
      text: `清单损坏（toolbox_search 仍可用——元工具不在清单里）：${index.fatal}\n坏条目：\n${index.problems.map((item) => `  · ${item}`).join('\n') || '  （无）'}`,
      meta: { mode: 'error', path },
    }
  }
  if (!exists && index.entries.length === 0) {
    return { ok: true, text: `清单不存在（${manifestPath}）：本机没有配置额外工具，这是正常情况。`, meta: { mode: 'catalog', path, fromCache } }
  }
  if (String(args?.regex ?? '').trim()) {
    const result = await searchByRegex(index, String(args.regex).trim(), { topN: args?.topN, flags: args?.flags })
    return { ok: result.ok, text: withProblemsSection(result.text, index), meta: { mode: 'regex', path, fromCache } }
  }
  const dispatched = dispatchSearch(args, index, { manifestPath })
  return { ok: dispatched.ok, text: withProblemsSection(dispatched.text, index), meta: { mode: dispatched.mode, path, fromCache } }
}

/* ------------------------------------------------------------------ *
 * 六、toolbox_call：参数校验（调度器层）+ 执行分流
 * ------------------------------------------------------------------ */

/** 判断一个已解析参数值是否符合简化 schema 的单类型。 */
function valueMatchesType(value, type) {
  if (type === 'string') return typeof value === 'string'
  if (type === 'number') return typeof value === 'number' && Number.isFinite(value)
  if (type === 'boolean') return typeof value === 'boolean'
  return false
}

/**
 * 调度器层参数校验（按条目 usage=buildParamsSchema 产物）：
 * required 缺失 / 未知参数 / 类型不符都拒绝；失败把**用法原文**报回（任务书要求）。
 * @returns {{ok: boolean, args?: object, error: string}}
 */
export function validateCallArgs(entry, rawArgs) {
  let args = rawArgs
  if (typeof args === 'string') {
    const text = args.trim()
    if (text === '') {
      args = {}
    } else {
      try {
        args = JSON.parse(text)
      } catch (error) {
        return { ok: false, error: `args 不是合法 JSON：${error?.message ?? error}` }
      }
    }
  }
  if (args === undefined || args === null) args = {}
  if (typeof args !== 'object' || Array.isArray(args)) {
    return { ok: false, error: `args 必须是 JSON 对象（收到 ${Array.isArray(args) ? '数组' : typeof args}）` }
  }
  const schema = entry.params ?? { properties: {}, required: [] }
  const known = new Set(Object.keys(schema.properties ?? {}))
  const problems = []
  for (const key of schema.required ?? []) {
    if (args[key] === undefined) problems.push(`缺必填参数 ${JSON.stringify(key)}`)
  }
  for (const key of Object.keys(args)) {
    if (!known.has(key)) {
      problems.push(`未知参数 ${JSON.stringify(key)}（该工具只认：${[...known].join('、') || '（无参数）'}）`)
      continue
    }
    const type = String(schema.properties[key]?.type ?? '')
    if (!valueMatchesType(args[key], type)) {
      problems.push(`参数 ${JSON.stringify(key)} 应为 ${type}，收到 ${Array.isArray(args[key]) ? '数组' : typeof args[key]}`)
    }
  }
  if (problems.length > 0) {
    return { ok: false, error: `参数校验失败：\n  · ${problems.join('\n  · ')}\n\n${usageBlock(entry)}` }
  }
  return { ok: true, args }
}

/** 用法原文（校验失败报回用）：说明 + 参数表 + 示例。 */
export function usageBlock(entry) {
  const props = entry.params?.properties ?? {}
  const required = entry.params?.required ?? []
  const lines = [
    `【${entry.name} 用法】`,
    entry.description || '（无说明）',
    `mode: ${entry.mode}（${entry.mode === 'sync' ? '同步阻塞返回结果' : '异步：立刻回 taskId，跑完 followup 推回会话'}）`,
    `参数：${Object.keys(props).length === 0 ? '（无）' : ''}`,
    ...Object.entries(props).map(([key, prop]) => `  · ${key}(${prop.type}${required.includes(key) ? '，必填' : '，可选'})：${prop.description ?? ''}`),
    `调用示例: toolbox_call(name: ${JSON.stringify(entry.name)}${Object.keys(props).length > 0 ? `, args: {${Object.keys(props).map((key) => `"${key}": …`).join(', ')}}` : ''})`,
  ]
  return lines.join('\n')
}

/**
 * call 的完整实现：取索引 → 精确名定位 → 失效/停用/参数三道闸 → 复用 executeManifestTool
 * （capabilities enforce / requires 预检 / sync-async 分流 / 超时杀进程树全在老壳里）。
 * @param {object} deps { executeManifestTool, cfg, warn, exec } —— executeManifestTool 由 toolkit.js 注入，
 *   保持本模块与 manifest 的执行壳解耦（单测可注入桩）。
 */
export async function lazyCall(args, deps = {}) {
  const { executeManifestTool, cfg = {}, warn, exec } = deps
  const name = String(args?.name ?? '').trim()
  const rawArgs = args?.args
  const { index, path, exists, error: indexError } = getLazyIndex(cfg)
  if (!name) {
    const lines = ['缺 name 参数：要调哪个清单工具？（先 toolbox_search 查）']
    if (index.entries.length > 0) lines.push('现有条目：', ...index.entries.map((entry) => `  ${briefLine(entry)}`))
    lines.push(`清单：${path || '（记忆根未解析）'}`)
    return { ok: false, status: 'error', name: '', mode: '', text: lines.join('\n'), taskId: '', hint: '', error: '缺 name 参数' }
  }
  if (indexError) {
    return { ok: false, status: 'error', name, mode: '', text: `toolbox_call 无法读清单：${indexError}`, taskId: '', hint: '', error: indexError }
  }
  if (index.fatal) {
    return {
      ok: false, status: 'error', name, mode: '',
      text: `清单损坏（${path}）：${index.fatal}\n坏条目：\n${index.problems.map((item) => `  · ${item}`).join('\n') || '  （无）'}`,
      taskId: '', hint: '', error: index.fatal,
    }
  }
  const row = index.entries.find((item) => String(item.name).toLowerCase() === name.toLowerCase())
  if (!row) {
    const lines = [`清单里没有名为 ${JSON.stringify(name)} 的条目${exists ? '' : `（清单不存在：${path}）`}。`]
    const candidates = nearestCandidates(index, tokenizeQuery(name))
    if (candidates.length > 0) lines.push('最近似候选：', ...candidates.map((item) => `  ${briefLine(item)}`))
    lines.push('先 toolbox_search 查准名字。')
    return { ok: false, status: 'error', name, mode: '', text: lines.join('\n'), taskId: '', hint: '', error: `没有名为 ${JSON.stringify(name)} 的条目` }
  }
  if (!row.valid) {
    return {
      ok: false, status: 'error', name: row.name, mode: row.mode,
      text: `${row.name} 是失效条目，不能调用：${row.invalidReason}\n修好清单/脚本后无需 reload（lazy 模式按 mtime 自动重读）。`,
      taskId: '', hint: '', error: row.invalidReason,
    }
  }
  if (!row.enabled) {
    return {
      ok: false, status: 'disabled', name: row.name, mode: row.mode,
      text: `${row.name} 在清单里 enabled:false（已停用），不能调用。要启用：toolbox_configure(name: ${JSON.stringify(row.name)}, set: {"enabled": true})。`,
      taskId: '', hint: '', error: 'enabled:false',
    }
  }
  const checked = validateCallArgs(row, rawArgs)
  if (!checked.ok) {
    return { ok: false, status: 'error', name: row.name, mode: row.mode, text: checked.error, taskId: '', hint: '', error: '参数校验失败（用法原文见 text）' }
  }
  // 复用老执行壳：传 validateEntry 的**原始产物**（raw 带 script/env/cwd/requires/args 等执行字段）。
  const outcome = await executeManifestTool(row.raw, checked.args, { exec, cfg, warn })
  if (row.mode === 'sync') {
    return {
      ok: outcome.ok === true,
      status: String(outcome.status ?? 'error'),
      name: row.name,
      mode: 'sync',
      text: String(outcome.text ?? ''),
      taskId: '',
      hint: '',
      error: outcome.ok ? '' : String(outcome.text ?? ''),
    }
  }
  return {
    ok: outcome.ok === true,
    status: String(outcome.status ?? 'error'),
    name: row.name,
    mode: 'async',
    text: outcome.ok ? String(outcome.hint ?? '') : String(outcome.error ?? ''),
    taskId: String(outcome.taskId ?? ''),
    hint: String(outcome.hint ?? ''),
    error: String(outcome.error ?? ''),
  }
}

/* ------------------------------------------------------------------ *
 * 七、元工具 schema（宿主注册形态；type 一律单字符串——本仓校验器禁 type 数组）
 * ------------------------------------------------------------------ */

const SEARCH_OUTPUT_PROPS = {
  ok: { type: 'boolean', description: '检索是否有可用结果（查无结果=false，但 text 里必有候选/导航）。' },
  mode: { type: 'string', description: '实际走的检索模式：name / regex / category / keyword / catalog / error。' },
  text: { type: 'string', description: '给模型的检索结果正文（摘要行或详情块；查无结果时含最近似候选与类目导航）。' },
  path: { type: 'string', description: '清单绝对路径；记忆根未解析时为空字符串。' },
  fromCache: { type: 'boolean', description: '本次是否命中 mtime 缓存（true=清单没变、索引直接复用；热插拔零 reload 的证据）。' },
  error: { type: 'string', description: '清单级错误（JSON 坏/读失败）原文；正常时为空字符串。' },
}

export const LAZY_SEARCH_SCHEMA = {
  name: 'toolbox_search',
  description:
    '查本机工具清单（<记忆根>/toolbox.json）的目录——lazy 工具箱的检索元工具，只读、纯内存不 spawn 进程。'
    + '四种模式互斥（优先级 name > regex > category > query）：name=精确名取完整详情（usage 原文/参数/示例）；'
    + 'regex=正则搜 name+usage 原文（护栏：≤500 字符、flags 白名单 i/g/m/s/u、worker 线程 2 秒硬超时杀灾难性回溯）；'
    + '摘要行=名字+一句话+类目+mode+失效状态+命中来源；查无结果必给最近似候选+类目导航。'
    + '清单热改零 reload（按 mtime 自动重读）；清单损坏时报条目名+行号+原因，search 永远可用。',
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      query: { type: 'string', description: '关键词（空格分词 AND 语义，对 name/别名/摘要/类目匹配；不搜 usage 原文——要搜原文用 regex）。' },
      regex: { type: 'string', description: '正则模式（给了它就忽略 query；对 name+usage 原文逐条匹配。护栏超限/坏 flags/超时会明确报回）。' },
      flags: { type: 'string', description: 'regex 模式的 flags（只配 regex 用；白名单 i/g/m/s/u，默认 u；非法字符直接拒绝）。' },
      name: { type: 'string', description: '精确工具名（二跳取详情用；大小写不敏感全等）。' },
      category: { type: 'string', description: '类目浏览（按清单条目的 category 字段过滤）。' },
      topN: { type: 'integer', description: '返回条数上限（默认 8，上限 50；超出截断并带总命中数）。' },
    },
    required: [],
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: SEARCH_OUTPUT_PROPS,
      required: ['ok', 'mode', 'text', 'path', 'fromCache', 'error'],
    },
    render: (_args, value) => [{ type: 'text', text: `[toolbox_search ${value.mode}${value.fromCache ? ' 缓存命中' : ''}]\n${value.text}` }],
  },
}

const CALL_OUTPUT_PROPS = {
  ok: { type: 'boolean', description: '是否成功受理/执行（async=受理即 true；sync=脚本成功才 true）。' },
  status: { type: 'string', description: 'started=async 已开跑；success/timeout/error=sync 结果；disabled=条目停用；error=预检/参数/清单问题。' },
  name: { type: 'string', description: '调用的工具名（原样带回；缺 name 时为空字符串）。' },
  mode: { type: 'string', description: '该条目声明的执行模式：sync / async；未定位到条目时为空字符串。' },
  text: { type: 'string', description: '结果正文：sync=执行结果；async=受理提示；失败=原因+用法原文。' },
  taskId: { type: 'string', description: 'async 后台任务 id（形如 tk-xxxxxxxx）；sync/失败时为空字符串。' },
  hint: { type: 'string', description: 'async 受理时的一句话提示；其余为空字符串。' },
  error: { type: 'string', description: '失败原因摘要；成功时为空字符串。' },
}

export const LAZY_CALL_SCHEMA = {
  name: 'toolbox_call',
  description:
    '调用本机工具清单（<记忆根>/toolbox.json）里的一条工具——lazy 工具箱的执行元工具。'
    + '先 toolbox_search 查到名字与参数，再来这里调：name=工具名，args=参数 JSON 文本。'
    + '参数在调度器层按该工具的用法校验，失败会把用法原文报回；capabilities/requires 沿用 expanded 同一套 enforce；'
    + 'sync 工具阻塞等结果直接返回，async 工具立刻回 taskId、跑完 followup 推回会话（与 expanded 同一套投递机制）。'
    + 'enabled:false 的条目明确拒绝并给出 toolbox_configure 启用路径；失效条目（脚本缺失/校验未过）报原因不猜。',
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      name: { type: 'string', description: '要调用的清单条目 name（先 toolbox_search 查准）。' },
      args: {
        type: 'string',
        description: '调用参数 JSON 对象文本（如 {"path":"F:/x.log"}）；无参工具省略。键必须与该工具 params 一致，未知键/类型错/缺必填都会被拒并把用法原文报回。',
      },
    },
    required: ['name'],
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: CALL_OUTPUT_PROPS,
      required: ['ok', 'status', 'name', 'mode', 'text', 'taskId', 'hint', 'error'],
    },
    render: (_args, value) => {
      if (value.status === 'started') return [{ type: 'text', text: `${value.text}（taskId ${value.taskId}）` }]
      return [{ type: 'text', text: value.text || `${value.name}：${value.error}` }]
    },
  },
}

/* ------------------------------------------------------------------ *
 * 八、输出归一（字段与 schema 一一对应，坑 #78 同款纪律）
 * ------------------------------------------------------------------ */

export function shapeLazySearch(result = {}) {
  const meta = result.meta && typeof result.meta === 'object' ? result.meta : {}
  return {
    ok: result.ok === true,
    mode: String(meta.mode ?? ''),
    text: String(result.text ?? ''),
    path: String(meta.path ?? ''),
    fromCache: meta.fromCache === true,
    error: String(result.error ?? ''),
  }
}

export function shapeLazyCall(result = {}) {
  return {
    ok: result.ok === true,
    status: String(result.status ?? 'error'),
    name: String(result.name ?? ''),
    mode: String(result.mode ?? ''),
    text: String(result.text ?? ''),
    taskId: String(result.taskId ?? ''),
    hint: String(result.hint ?? ''),
    error: String(result.error ?? ''),
  }
}
