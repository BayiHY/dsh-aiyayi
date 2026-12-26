/**
 * retriever-search — 检索员预设的四个检索工具（2026-12-26 PRESET-MIGRATE-1226）。
 *
 * 挂载先例照搬 aiyayi-net（lib/net.js）：本文件只声明服务（name/inject/apply），
 * 预设要这组工具就在 cordis.patch.yml 该预设 plugins 里挂
 *   - id: aiyayi-retriever-search
 *     name: 'dsh-aiyayi/retriever-search'
 * 四工具不在其他预设挂载行里 = 检索员专属，不进主会话/小伙伴/百宝袋工具面。
 *
 * 四工具实现脚本住在**本机清单脚本区** <记忆根>/toolbox/*.js（wiki_baike_fetch.js /
 * url_probe_batch.js / serp_extract.js / bili_search.js），脚本零改动：
 *   · 调用协议 = spawn(node, [脚本路径]) + 环境变量 AIYAYI_TOOLBOX_ARGS 传
 *     JSON { args: {...} }（与 aiyayi-toolkit 清单加载器同一传参通道）；
 *   · 输出协议 = stdout 一行 JSON 八字段 {ok,status,tool,exitCode,durationMs,stdout,stderr,error}
 *     ——execute 解析后按 output.schema 收口：text=人读正文（模型看 render），result=stdout
 *     内嵌 JSON 的对象形态（程序化消费），status/exitCode/durationMs 原样透传；
 *   · 脚本路径 = resolveRoot().root + 'toolbox/<脚本名>'，**零机器绝对路径**，随记忆根
 *     搬家（location.json）自动跟随；记忆根解析失败在调用时报错，不注册失败。
 *
 * 超时：wiki_baike_fetch 30s（内建 2s 频控间隔）、其余 25s（脚本各自内建超时更短，
 * 这里是进程级护栏）；spawn 失败/超时/非 JSON 输出都按结构化错误收口，不抛裸异常。
 */
import { spawn } from 'node:child_process'
import { resolveRoot } from './home.js'
import { registerOwnTool } from './own-tools.js'

export const name = 'aiyayi-retriever-search'

/** 需要的服务：注册工具要 tools。 */
export const inject = ['tools']

const TEXT_BLOCK = (text) => [{ type: 'text', text }]

/** 工具名 → 记忆根 toolbox/ 下的脚本文件名。 */
const TOOL_SCRIPTS = {
  wiki_baike_fetch: 'wiki_baike_fetch.js',
  url_probe_batch: 'url_probe_batch.js',
  serp_extract: 'serp_extract.js',
  bili_search: 'bili_search.js',
}

/** 进程级超时护栏（ms）：脚本有更短内建超时，这里只兜 spawn 卡死。 */
const TOOL_TIMEOUT = { wiki_baike_fetch: 30000, url_probe_batch: 25000, serp_extract: 25000, bili_search: 25000 }

/** 记忆根 toolbox 脚本绝对路径（每次调用现算：记忆根支持运行时热切换）。 */
function scriptPath(tool) {
  const root = String(resolveRoot()?.root ?? '')
  if (!root) throw new Error('记忆根未解析（location.json / AIYAYI_HOME / 默认路径都拿不到），无法定位检索脚本')
  return `${root.replace(/[/\\]+$/, '')}/toolbox/${TOOL_SCRIPTS[tool]}`
}

/**
 * 跑一个检索脚本：AIYAYI_TOOLBOX_ARGS 传 JSON args → 解析一行 JSON 八字段协议。
 * 所有失败路径都收口成 { ok:false, status, text }，不抛裸异常（调用方直接透传）。
 */
function runToolScript(tool, args, timeoutMs) {
  return new Promise((resolve) => {
    let path = ''
    try {
      path = scriptPath(tool)
    } catch (error) {
      resolve({ ok: false, status: 'root-error', text: `【${tool}】${error?.message ?? error}` })
      return
    }
    const t0 = Date.now()
    let child
    try {
      child = spawn(process.execPath, [path], {
        env: { ...process.env, AIYAYI_TOOLBOX_ARGS: JSON.stringify({ args: args ?? {} }) },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      resolve({ ok: false, status: 'spawn-error', text: `【${tool}】进程拉起失败：${error?.message ?? error}` })
      return
    }
    let out = ''
    let err = ''
    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        /* 已退出就算了 */
      }
      finish({ ok: false, status: 'timeout', text: `【${tool}】进程超 ${timeoutMs}ms 未返回（已终止）；脚本各有更短内建超时，连续超时请检查网络。` })
    }, timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
    child.stdout.on('data', (chunk) => {
      out += chunk
    })
    child.stderr.on('data', (chunk) => {
      err += chunk
    })
    child.on('error', (error) => {
      finish({ ok: false, status: 'spawn-error', text: `【${tool}】进程异常：${error?.message ?? error}` })
    })
    child.on('close', (code) => {
      const durationMs = Date.now() - t0
      const line = out.trim().split('\n').filter(Boolean).pop() ?? ''
      let parsed = null
      try {
        parsed = JSON.parse(line)
      } catch {
        parsed = null
      }
      if (!parsed || typeof parsed !== 'object') {
        const head = (err || out).trim().slice(0, 400)
        finish({ ok: false, status: 'bad-output', text: `【${tool}】输出不是 JSON 协议（exitCode ${code ?? 'null'}，${durationMs}ms）${head ? `：\n${head}` : ''}` })
        return
      }
      finish({ ok: parsed.ok === true, status: String(parsed.status ?? ''), result: parsed, durationMs, code })
    })
  })
}

/**
 * 通用注册壳：schema 各工具自己给，execute 统一走 runToolScript + 协议收口。
 * 返回给宿主的 value 只从这一个形状出（output.schema 对齐，坑 #78 同款纪律）：
 *   ok/status/tool/exitCode/durationMs/text —— text = 人读正文（render 直展），
 *   result 内嵌 JSON 的对象形态随 text 一起进 render，不另立字段。
 */
const defineSearchTool = (tool, description, parameters, { renderText }) => ({
  name: tool,
  description,
  parameters,
  output: {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ok: { type: 'boolean' },
        status: { type: 'string' },
        tool: { type: 'string' },
        exitCode: { type: 'integer' },
        durationMs: { type: 'integer' },
        text: { type: 'string' },
      },
      required: ['ok', 'status', 'tool', 'exitCode', 'durationMs', 'text'],
    },
    render: (_args, value) => TEXT_BLOCK(value.text),
  },
  async execute() {
    const timeoutMs = TOOL_TIMEOUT[tool] ?? 25000
    const out = await runToolScript(tool, arguments[0], timeoutMs)
    if (out.result) {
      const r = out.result
      const inner = typeof r.stdout === 'string' && r.stdout.trim() ? safeParse(r.stdout) : (r.stdout ?? {})
      return {
        ok: r.ok === true,
        status: String(r.status ?? ''),
        tool: String(r.tool ?? tool),
        exitCode: Number.isFinite(r.exitCode) ? r.exitCode : (out.code ?? -1),
        durationMs: Number.isFinite(r.durationMs) ? r.durationMs : (out.durationMs ?? 0),
        text: renderText(inner, r),
      }
    }
    return {
      ok: false,
      status: out.status ?? 'error',
      tool,
      exitCode: -1,
      durationMs: 0,
      text: out.text ?? `【${tool}】未知错误`,
    }
  },
})

function safeParse(text) {
  try {
    const parsed = JSON.parse(text)
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

/* ------------------------------------------------------------------ *
 * 四工具 schema（参数与 <记忆根>/toolbox/*.js 的 AIYAYI_TOOLBOX_ARGS 协议一一对应）
 * ------------------------------------------------------------------ */

const WIKI_PARAMS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    term: { type: 'string', description: '必填：词条名（如「小满」「暗影回忆录」）。' },
    format: { type: 'string', description: '可选：text（默认，stdout.text=组装好的人读全文）｜json（结构化 lines+refs）。' },
    textOnly: { type: 'boolean', description: '可选：true=只回摘要+正文（省 token）。' },
  },
  required: ['term'],
}

const PROBE_PARAMS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    urls: { type: 'string', description: 'URL 列表：逗号或换行分隔（与 urlsFile 至少传一）。' },
    urlsFile: { type: 'string', description: '可选：URL 清单文件绝对路径，一行一 URL，# 注释行跳过。' },
    timeoutMs: { type: 'number', description: '可选：单条请求超时毫秒（默认 10000，夹 2s-30s）。' },
    conc: { type: 'number', description: '可选：并发路数（默认 4，1-10）。' },
    format: { type: 'string', description: '可选：text（默认，附人读 textBlock）｜json。' },
  },
}

const SERP_PARAMS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    query: { type: 'string', description: '必填：查询词（引号精确查询直接写在 query 里）。' },
    engine: { type: 'string', description: '可选：so（默认，www.so.com，质量高但一发制）｜bing（cn.bing.com，稳定可批量+引号精确）。' },
    count: { type: 'number', description: '可选：最多取条目数（默认 10，上限 30）。' },
  },
  required: ['query'],
}

const BILI_PARAMS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    keyword: { type: 'string', description: '必填：搜索关键词（中文实测 OK；英文可能触发风控，报错原样带回）。' },
    type: { type: 'string', description: '可选：video（默认）｜article｜live｜user｜movie。' },
    count: { type: 'number', description: '可选：最多取条目数（默认 10，上限 30）。' },
    format: { type: 'string', description: '可选：text（默认，meta 摘要）｜json（关键字段全量）。' },
  },
  required: ['keyword'],
}

const apply = (ctx) => {
  registerOwnTool('wiki_baike_fetch')
  registerOwnTool('url_probe_batch')
  registerOwnTool('serp_extract')
  registerOwnTool('bili_search')
  const defs = [
    defineSearchTool(
      'wiki_baike_fetch',
      '百度百科移动端（wapbaike）词条抓取器：词条名 → 去噪正文+表格文本+参考资料清单。'
        + '空壳（正文<2000字节）如实标 hollow；403/验证码如实报不重试；内建 2s 请求间隔防频控'
        + '（连查多词条会自动等待，属正常）。'
        + '输出=人读全文（【词条】【摘要】【正文】【表格】【参考资料】节）。',
      WIKI_PARAMS,
      {
        renderText: (inner, r) => {
          const head = `【wiki_baike_fetch】${r.ok ? '退出码 0' : `status=${r.status}`}，用时 ${Math.round((r.durationMs ?? 0) / 100) / 10}s`
          const meta = inner?.title ? `词条：${inner.title}｜${inner?.finalUrl ?? ''}｜正文 ${inner?.contentLen ?? 0} 字、参考资料 ${inner?.refs ?? 0} 条` : ''
          const body = typeof inner?.text === 'string' && inner.text ? inner.text : `（无正文；status=${r.status}${inner?.summary ? `，摘要：${String(inner.summary).slice(0, 200)}` : ''}）`
          return [head, meta, '---', body].filter(Boolean).join('\n')
        },
      },
    ),
    defineSearchTool(
      'url_probe_batch',
      '批量可达性探测器：URL 列表 → 逐条分类报告。分类=available（200 且≥2KB）｜hollow（200 但空壳）｜'
        + 'anticrawl（200 但反爬确认页）｜http-403/404/429/5xx｜dns-poisoned（解析命中境外大厂段，标记不重试）｜'
        + 'timeout｜conn-reset｜resolve-failed｜bad-url/fetch-failed。默认并发 4 路、单条 10s。'
        + '200≠成功，分类才是结论；各条分类是数据不是错误。',
      PROBE_PARAMS,
      {
        renderText: (inner, r) => {
          const head = `【url_probe_batch】${r.ok ? '退出码 0' : `status=${r.status}`}，用时 ${Math.round((r.durationMs ?? 0) / 100) / 10}s｜${inner?.textBlock ? '' : '（无分类结果）'}`
          const body = inner?.textBlock ?? JSON.stringify(inner ?? {}).slice(0, 1200)
          return `${head}\n${body}`
        },
      },
    ),
    defineSearchTool(
      'serp_extract',
      'SERP 搜索结果提取器（so.com｜cn.bing 双引擎）：查询词 → 条目数组（标题/直链/摘要）。'
        + 'engine=so 质量高但一发制（单次调用只发 1 个搜索请求，绝不内部重试）；engine=bing 稳定可批量+引号精确。'
        + '限流/0 条是数据如实报（status=rate-limited/suspect-limited/empty），不是错误。',
      SERP_PARAMS,
      {
        renderText: (inner, r) => {
          const head = `【serp_extract】${r.ok ? '退出码 0' : `status=${r.status}`}，用时 ${Math.round((r.durationMs ?? 0) / 100) / 10}s｜engine=${inner?.engine ?? '?'}｜${inner?.items?.length ?? 0} 条`
          const body = (inner?.items ?? [])
            .map((item, i) => `${i + 1}. ${item?.title ?? ''}\n   ${item?.direct ?? item?.url ?? ''}${item?.summary ? `\n   ${item.summary}` : ''}`)
            .join('\n')
          return [head, body || (inner?.note ?? inner?.rawSnippet ? `（无条目）${inner?.note ? `\n${inner.note}` : ''}${inner?.rawSnippet ? `\nrawSnippet：${String(inner.rawSnippet).slice(0, 300)}` : ''}` : '')].filter(Boolean).join('\n')
        },
      },
    ),
    defineSearchTool(
      'bili_search',
      'bilibili 站内搜索封装：关键词+类型 → JSON 条目数组。type=video（默认，带 UP/播放/弹幕/日期）｜'
        + 'article（专栏，带 view/like）｜live|user|movie 透传。内建匿名 cookie 闸（video 型必撞 -412 风控的前置）；'
        + '风控/英文关键词异常原样带回 apiCode/message 不伪装不重试。',
      BILI_PARAMS,
      {
        renderText: (inner, r) => {
          const head = `【bili_search】${r.ok ? '退出码 0' : `status=${r.status}`}，用时 ${Math.round((r.durationMs ?? 0) / 100) / 10}s｜type=${inner?.type ?? '?'}｜${inner?.items?.length ?? 0} 条`
          const body = (inner?.items ?? [])
            .map((item, i) => `${i + 1}. ${item?.title ?? ''}\n   ${item?.url ?? ''}${item?.meta ? `\n   ${item.meta}` : ''}`)
            .join('\n')
          const extra = inner?.apiCode !== undefined ? `apiCode=${inner.apiCode}${inner?.message ? ` ${inner.message}` : ''}` : (inner?.note ?? '')
          return [head, body, extra].filter(Boolean).join('\n')
        },
      },
    ),
  ]
  for (const def of defs) {
    ctx.effect(
      () =>
        ctx.tools.register(def),
      `aiyayi-retriever-search.${def.name}()`,
    )
  }
}

export { apply }
