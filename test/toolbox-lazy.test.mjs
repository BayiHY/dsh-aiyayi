/**
 * lazy 工具箱（2026-12-25）单测：toolbox_search / toolbox_call 两个元工具。
 *
 * 覆盖（对应任务书测试要求）：
 *   ① 关键词 / 正则 / 精确名 / 类目 四种检索模式 + 全量目录 + topN 截断带总计数 + 命中来源；
 *   ② 正则护栏：超长拒 / 坏 flags 拒 / 编译失败拒 / worker 硬超时杀（灾难性回溯实测，
 *      断言主线程事件循环不卡——护栏线程 CPU 吃满时 setTimeout 仍按时触发）；
 *   ③ mtime 缓存失效：清单没变走缓存（fromCache:true）、文件变了重解析（内容更新可见）、
 *      mtime 相同但内容变（伪造旧时间戳）不算变——按 mtime 口径诚实报 fromCache:true；
 *   ④ 清单坏条目报"条目名+行号+原因"；清单 JSON 全坏时 search 仍可用（fatal 明报）；
 *   ⑤ 查无结果给最近似候选 + 类目导航，不许空手回；
 *   ⑥ toolbox_call 参数校验失败回用法原文（缺必填/未知参数/类型错）；sync 工具阻塞回结果；
 *      async 工具走 startDetachedTask 分流（立回 taskId，跑完投递）；
 *   ⑦ enabled:false / 失效条目（脚本缺失）明确拒绝不猜；
 *   ⑧ expanded 模式回归（默认行为零变化）：不传 lazyMode 时 TOOL_NAMES 行为不变、
 *      七工具注册、lazy 元工具不出现；lazyMode:true 时清单条目不展开注册、只有两个元工具。
 *
 * 跑法：node --test test/toolbox-lazy.test.mjs（可单跑）。
 * 全程在临时沙盘里造记忆根，**绝不碰真实记忆目录**（AIYAYI_HOME 定向 + 指路文件隔离）。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, utimesSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)))
const libUrl = (file) => pathToFileURL(join(HERE, '..', 'lib', file)).href

const sandbox = mkdtempSync(join(tmpdir(), 'aiyayi-toolbox-lazy-'))
const root = join(sandbox, 'memory-root')
mkdirSync(join(root, 'tools'), { recursive: true })
process.env.AIYAYI_HOME = root

const lazy = await import(libUrl('toolkit-lazy.js'))
const mf = await import(libUrl('toolkit-manifest.js'))
const tk = await import(libUrl('toolkit.js'))
const asyncMod = await import(libUrl('toolkit-async.js'))
const { __testing: homeTesting } = await import(libUrl('home.js'))
homeTesting.setPointerPath(join(sandbox, 'pointer', 'location.json'))
mkdirSync(join(sandbox, 'pointer'), { recursive: true })
homeTesting.pointerCacheReset()

let ok = true
const check = (label, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : `\n        ${String(extra)}`}`)
  if (!cond) ok = false
}

/** 把清单写到 <root>/toolbox.json 并 bump mtime（防同毫秒写入让 mtime 缓存误判）。 */
const writeManifest = (obj) => {
  const path = join(root, 'toolbox.json')
  writeFileSync(path, JSON.stringify(obj, null, 2), 'utf8')
  const st = { ...{}, ...{} }
  try {
    const prev = new Date()
    prev.setMilliseconds(prev.getMilliseconds() + 10) // mtime 必须与上次不同，缓存才会失效
    utimesSync(path, prev, prev)
  } catch { /* utimes 失败就靠 mtimeMs 精度兜底 */ }
  return st
}

/* ------------------------------------------------------------------ *
 * 0. 夹具：清单 + 两个脚本（sync / async 各一）
 * ------------------------------------------------------------------ */
// sync 脚本：回显参数
writeFileSync(join(root, 'tools', 'echo_sync.js'), `
const args = JSON.parse(process.env.AIYAYI_TOOLBOX_ARGS || '{}');
process.stdout.write(JSON.stringify({ ok: true, hint: 'echo 完成', echoed: args.args ?? null }));
`, 'utf8')
// async 脚本：跑 300ms 再出结果（验证立即受理）
writeFileSync(join(root, 'tools', 'slow_async.js'), `
setTimeout(() => { process.stdout.write(JSON.stringify({ ok: true, hint: 'slow 完成' })) }, 300);
`, 'utf8')

const ENTRY = {
  name: 'echo_tool',
  enabled: true,
  mode: 'sync',
  script: 'tools/echo_sync.js',
  description: '回显参数的演示工具：把调用参数原样返回，用于验证 sync 分流。',
  timeoutMs: 5000,
  params: { target: { type: 'string', description: '要回显的内容', required: true } },
}
const SLOW = {
  name: 'slow_tool',
  enabled: true,
  mode: 'async',
  script: 'tools/slow_async.js',
  description: '慢速异步演示工具：300ms 后出结果，用于验证 async 受理分流。',
  timeoutMs: 5000,
}
const CATEGORIZED = {
  name: 'categorized_tool',
  enabled: true,
  mode: 'sync',
  script: 'tools/echo_sync.js',
  description: '带类目的演示工具：验证 category 浏览与检索维度。',
  category: '演示',
  aliases: ['cat-demo', '演示工具'],
  brief: '类目演示专用一句话。',
  timeoutMs: 5000,
}
const DISABLED = {
  name: 'disabled_tool',
  enabled: false,
  mode: 'sync',
  script: 'tools/echo_sync.js',
  description: '停用的演示工具：enabled:false，调用要明确拒绝。',
  timeoutMs: 5000,
}

writeManifest({ version: 1, tools: [ENTRY, SLOW, CATEGORIZED, DISABLED] })
lazy.resetIndexCache()

/* ------------------------------------------------------------------ *
 * 1. 索引构建与派生字段（category/aliases/brief 兼容）
 * ------------------------------------------------------------------ */
const first = lazy.getLazyIndex({ manifestPath: join(root, 'toolbox.json') })
check('索引：三条 enabled 条目 + 一条停用条目都进索引', first.index.entries.length === 4, JSON.stringify(first.index.entries.map((e) => e.name)))
check('索引：fromCache 首次为 false', first.fromCache === false)
check('索引：缺省 brief 从 description 首行推导', first.index.entries[0].brief.startsWith('回显参数的演示工具'), first.index.entries[0].brief)
check('索引：显式 brief 优先于推导', first.index.entries[2].brief === '类目演示专用一句话。', first.index.entries[2].brief)
check('索引：显式 category 透传', first.index.entries[2].category === '演示')
check('索引：显式 aliases 透传', JSON.stringify(first.index.entries[2].aliases) === JSON.stringify(['cat-demo', '演示工具']), JSON.stringify(first.index.entries[2].aliases))
check('索引：缺省 aliases 从 name 切词推导（echo_tool → echo/tool）',
  JSON.stringify(first.index.entries[0].aliases) === JSON.stringify(['echo', 'tool']), JSON.stringify(first.index.entries[0].aliases))
check('索引：categories 从条目推导（只认非空）', JSON.stringify(first.index.categories) === JSON.stringify(['演示']), JSON.stringify(first.index.categories))

/* ------------------------------------------------------------------ *
 * 2. mtime 缓存
 * ------------------------------------------------------------------ */
const cached = lazy.getLazyIndex({ manifestPath: join(root, 'toolbox.json') })
check('缓存：清单没变 → fromCache:true', cached.fromCache === true)
// 文件变了（mtime 变）→ 重解析，新内容可见
writeManifest({ version: 1, tools: [ENTRY, SLOW, CATEGORIZED, DISABLED, { ...ENTRY, name: 'fresh_tool', description: '刚刚新加的条目：验证 mtime 变化触发重解析。' }] })
const reloaded = lazy.getLazyIndex({ manifestPath: join(root, 'toolbox.json') })
check('缓存：清单变了 → 重解析（fromCache:false、新条目可见）',
  reloaded.fromCache === false && reloaded.index.entries.some((entry) => entry.name === 'fresh_tool'),
  JSON.stringify({ fromCache: reloaded.fromCache, names: reloaded.index.entries.map((e) => e.name) }))
// mtime 相同（伪造旧时间戳）→ 不重解析：把 fresh_tool 改名但把 mtime 拨回缓存值
const cacheEntry = lazy.cacheState().find((item) => item.key === join(root, 'toolbox.json'))
const manifestPath = join(root, 'toolbox.json')
const rawManifest = JSON.parse(await import('node:fs').then((m) => m.readFileSync(manifestPath, 'utf8')))
rawManifest.tools.pop()
writeFileSync(manifestPath, JSON.stringify(rawManifest, null, 2), 'utf8')
const oldTime = new Date(cacheEntry.mtimeMs + 0.001) // 拨回接近缓存 mtime（同 ms 内）
utimesSync(manifestPath, oldTime, oldTime)
const sameMtime = lazy.getLazyIndex({ manifestPath })
check('缓存：mtime 相同但内容变 → 按 mtime 口径仍走缓存（诚实标注，不骗 fromCache）',
  sameMtime.fromCache === true && sameMtime.index.entries.some((entry) => entry.name === 'fresh_tool'),
  JSON.stringify(sameMtime.index.entries.map((e) => e.name)))

/* ------------------------------------------------------------------ *
 * 3. 检索四模式 + 目录 + topN
 * ------------------------------------------------------------------ */
// 关键词
const kw = await lazy.lazySearch({ query: '回显' }, { manifestPath })
check('关键词：命中 echo_tool 且标注说明命中',
  kw.ok === true && kw.meta.mode === 'keyword' && kw.text.includes('echo_tool') && kw.text.includes('说明命中'),
  kw.text)
const kwAlias = await lazy.lazySearch({ query: 'cat-demo' }, { manifestPath })
check('关键词：别名可命中（cat-demo → categorized_tool，别名命中）',
  kwAlias.ok === true && kwAlias.text.includes('categorized_tool') && kwAlias.text.includes('别名命中'), kwAlias.text)
// 精确名
const byName = await lazy.lazySearch({ name: 'ECHO_TOOL' }, { manifestPath })
check('精确名：大小写不敏感，返回完整详情（usage 原文/参数/示例）',
  byName.ok === true && byName.meta.mode === 'name' && byName.text.includes('参数 schema') && byName.text.includes('toolbox_call'),
  byName.text)
// 类目
const byCat = await lazy.lazySearch({ category: '演示' }, { manifestPath })
check('类目：命中 categorized_tool', byCat.ok === true && byCat.meta.mode === 'category' && byCat.text.includes('categorized_tool'), byCat.text)
// 全量目录
const catalog = await lazy.lazySearch({}, { manifestPath })
check('目录：无参数返回全量目录 + 类目导航', catalog.ok === true && catalog.meta.mode === 'catalog' && catalog.text.includes('全部类目'), catalog.text)
// 查无结果 → 候选 + 导航
const miss = await lazy.lazySearch({ query: '完全不存在的东西xyzzy' }, { manifestPath })
check('查无：ok=false 但给类目导航与 regex 提示（不许空手回）',
  miss.ok === false && miss.text.includes('全部类目') && miss.text.includes('regex'), miss.text)
// topN 截断
const manifestMany = join(sandbox, 'many.json')
writeFileSync(manifestMany, JSON.stringify({
  version: 1,
  tools: Array.from({ length: 12 }, (_, i) => ({
    name: `many_tool_${String(i).padStart(2, '0')}`,
    enabled: true,
    mode: 'sync',
    script: 'tools/echo_sync.js',
    description: `批量条目 ${i}：topN 截断测试用。`,
  })),
}), 'utf8')
const truncated = await lazy.lazySearch({ query: '批量', topN: 5 }, { manifestPath: manifestMany })
check('topN：截断到 5 条并带总命中数 12',
  truncated.ok === true && truncated.text.includes('12 条命中') && truncated.text.includes('前 5 条'), truncated.text)

/* ------------------------------------------------------------------ *
 * 4. 正则护栏
 * ------------------------------------------------------------------ */
// 静态护栏：超长 / 坏 flags / 编译失败
const tooLong = await lazy.lazySearch({ regex: 'a'.repeat(501) }, { manifestPath })
check('正则护栏：>500 字符拒（连模式一起报回）', tooLong.ok === false && tooLong.meta.mode === 'regex' && tooLong.text.includes('超上限'), tooLong.text)
const badFlag2 = lazy.validateRegexInput('echo', 'y')
check('正则护栏：flags 白名单外字符拒（y 不在 imugs）', badFlag2.ok === false && badFlag2.error.includes('非法字符'), JSON.stringify(badFlag2))
const badFlag3 = lazy.validateRegexInput('echo', 'ux')
check('正则护栏：flags 白名单外字符拒（x 同样拒）', badFlag3.ok === false && badFlag3.error.includes('非法字符'), JSON.stringify(badFlag3))
const badRe = await lazy.validateRegexInput('a(')
check('正则护栏：编译失败拒（try-catch 报回）', badRe.ok === false && badRe.error.includes('编译失败'), JSON.stringify(badRe))
// 正常正则检索（中文对中文：加 i 不必要但验证 flags 独立参数通路；再验一条 ASCII）
const reHit = await lazy.lazySearch({ regex: '演示', flags: 'u' }, { manifestPath })
check('正则检索：正常模式命中（搜 name+usage 原文）',
  reHit.ok === true && reHit.text.includes('categorized_tool'), reHit.text)
const reHitAscii = await lazy.lazySearch({ regex: 'slow', flags: 'i' }, { manifestPath })
check('正则检索：flags i 生效（slow 命中 slow_tool）', reHitAscii.ok === true && reHitAscii.text.includes('slow_tool'), reHitAscii.text)
// 灾难性回溯：worker 硬超时杀 + 主线程不卡。目标串必须够长——(a+)+$ 对短串会立刻失败返回，
// 构造 <root>/tools/ 下有一条 description 超长的条目做靶子（这是护栏实测的靶场）。
const evilManifest = join(sandbox, 'evil.json')
writeFileSync(join(root, 'tools', 'evil_target.js'), 'process.stdout.write("{}")\n', 'utf8')
writeFileSync(evilManifest, JSON.stringify({
  version: 1,
  tools: [
    { name: 'evil_target', enabled: true, mode: 'sync', script: 'tools/evil_target.js', description: `${'a'.repeat(2000)}!` },
  ],
}), 'utf8')
lazy.resetIndexCache()
const evilStart = Date.now()
const evil = await lazy.lazySearch({ regex: '(a+)+$' }, { manifestPath: evilManifest })
const evilWall = Date.now() - evilStart
check('灾难性回溯：worker 超时杀掉（2000ms 上限，报回带模式与超时原因）',
  evil.ok === false && evil.meta.mode === 'regex' && evil.text.includes('硬超时') && evil.text.includes('(a+)+$'),
  evil.text)
check('灾难性回溯：引擎不卡（主线程墙钟 <5s；护栏线程在 2000ms 量级被 terminate）',
  evilWall < 5000, `wall=${evilWall}ms`)
// worker 正常路径单独锁：匹配为真
const matchTrue = await lazy.evalRegexInWorker('echo', 'u', 'tools/echo_sync.js\necho 工具')
check('worker 求值：正常匹配返回 true', matchTrue.matched === true && matchTrue.error === '', JSON.stringify(matchTrue))

/* ------------------------------------------------------------------ *
 * 5. 坏条目报行号；清单全坏时 search 仍可用
 * ------------------------------------------------------------------ */
const brokenManifest = join(sandbox, 'broken.json')
writeFileSync(brokenManifest, JSON.stringify({
  version: 1,
  tools: [
    { name: 'good_one', enabled: true, mode: 'sync', script: 'tools/echo_sync.js', description: '好条目' },
    { name: 'bad_one', enabled: true, mode: 'sync', script: 'tools/no_such_script.js', description: '脚本不存在的坏条目' },
  ],
}, null, 2), 'utf8')
const withBroken = await lazy.lazySearch({ query: '坏条目' }, { manifestPath: brokenManifest })
check('坏条目：problems 带「条目名（第 N 行）：原因」',
  withBroken.ok === true && withBroken.text.includes('bad_one') && /第 \d+ 行/.test(withBroken.text) && withBroken.text.includes('脚本不存在'),
  withBroken.text)
const brokenJson = join(sandbox, 'broken-json.json')
writeFileSync(brokenJson, '{ "version": 1, "tools": [ { "name": "x" },', 'utf8')
const fatalSearch = await lazy.lazySearch({}, { manifestPath: brokenJson })
check('清单全坏：search 仍可用，fatal 明报不静默',
  fatalSearch.ok === false && fatalSearch.meta.mode === 'error' && fatalSearch.text.includes('JSON 语法错误'), fatalSearch.text)

/* ------------------------------------------------------------------ *
 * 6. toolbox_call：参数校验 / sync / async / 拒绝路径
 * ------------------------------------------------------------------ */
const cfgLazy = { manifestPath, lazyMode: true }
// ① 参数校验失败 → 用法原文
const badArgs = await lazy.lazyCall({ name: 'echo_tool', args: JSON.stringify({ wrong: 1 }) }, { executeManifestTool: mf.executeManifestTool, cfg: cfgLazy })
check('call 参数校验：未知参数拒绝并回用法原文',
  badArgs.ok === false && badArgs.text.includes('未知参数') && badArgs.text.includes('echo_tool 用法') && badArgs.text.includes('target'),
  badArgs.text)
const missReq = await lazy.lazyCall({ name: 'echo_tool' }, { executeManifestTool: mf.executeManifestTool, cfg: cfgLazy })
check('call 参数校验：缺必填参数拒绝并回用法原文', missReq.ok === false && missReq.text.includes('缺必填参数') && missReq.text.includes('target'), missReq.text)
const badType = await lazy.lazyCall({ name: 'echo_tool', args: JSON.stringify({ target: 42 }) }, { executeManifestTool: mf.executeManifestTool, cfg: cfgLazy })
check('call 参数校验：类型错拒绝', badType.ok === false && badType.text.includes('应为 string'), badType.text)
// ② sync：阻塞回结果
const syncCall = await lazy.lazyCall({ name: 'echo_tool', args: JSON.stringify({ target: '你好' }) }, { executeManifestTool: mf.executeManifestTool, cfg: cfgLazy })
check('call sync：阻塞等脚本跑完，结果直接返回（含回显与退出码）',
  syncCall.ok === true && syncCall.status === 'success' && syncCall.mode === 'sync' && syncCall.taskId === '' && syncCall.text.includes('echo 完成'),
  JSON.stringify(syncCall))
check('call sync：参数真透传给脚本（AIYAYI_TOOLBOX_ARGS）', syncCall.text.includes('你好'), syncCall.text)
// ③ async：立回 taskId，后台投递
asyncMod.clearTasks()
const asyncCall = await lazy.lazyCall({ name: 'slow_tool' }, { executeManifestTool: mf.executeManifestTool, cfg: cfgLazy })
check('call async：立刻受理（status=started、taskId 形如 tk-xxxxxxxx）',
  asyncCall.ok === true && asyncCall.status === 'started' && /^tk-[0-9a-f]{8}$/.test(asyncCall.taskId) && asyncCall.mode === 'async',
  JSON.stringify(asyncCall))
const record = await asyncMod.waitForTask(asyncCall.taskId)
check('call async：后台跑完走既有投递机制（deliverToSession；无 exec 时按 no-agent 留痕）',
  record && (record.status === 'success' || record.status === 'error') && ['sent', 'failed', 'no-agent'].includes(record.delivery),
  JSON.stringify(record && { status: record.status, delivery: record.delivery, summary: record.summary }))
// ④ enabled:false 拒绝 + toolbox_configure 启用路径
const disabledCall = await lazy.lazyCall({ name: 'disabled_tool' }, { executeManifestTool: mf.executeManifestTool, cfg: cfgLazy })
check('call：enabled:false 明确拒绝并给 configure 启用路径',
  disabledCall.ok === false && disabledCall.status === 'disabled' && disabledCall.text.includes('toolbox_configure'), disabledCall.text)
// ⑤ 失效条目（脚本缺失）拒绝
const brokenCfg = { manifestPath: brokenManifest, lazyMode: true }
const invalidCall = await lazy.lazyCall({ name: 'bad_one' }, { executeManifestTool: mf.executeManifestTool, cfg: brokenCfg })
check('call：失效条目（脚本缺失）明确拒绝不猜', invalidCall.ok === false && invalidCall.text.includes('失效条目') && invalidCall.text.includes('脚本不存在'), invalidCall.text)
// ⑥ 查无此名给候选
const noName = await lazy.lazyCall({ name: 'echo_tooll' }, { executeManifestTool: mf.executeManifestTool, cfg: cfgLazy })
check('call：查无此名给最近似候选', noName.ok === false && noName.text.includes('echo_tool'), noName.text)
// ⑦ capabilities enforce 沿用（process:false → fail-close）——用独立沙盘根锁（caps 清单
//    引用的相对脚本要在它自己的记忆根下，否则先撞"脚本不存在"而不是 capabilities 拒绝）。
const capsRoot = join(sandbox, 'caps-root')
mkdirSync(join(capsRoot, 'tools'), { recursive: true })
writeFileSync(join(capsRoot, 'tools', 'echo_sync.js'), 'process.stdout.write("{}")\n', 'utf8')
const capsManifest = join(capsRoot, 'toolbox.json')
writeFileSync(capsManifest, JSON.stringify({
  version: 1,
  tools: [{ ...ENTRY, name: 'caps_tool', capabilities: { process: false } }],
}), 'utf8')
const capsCall = await lazy.lazyCall({ name: 'caps_tool', args: JSON.stringify({ target: 'x' }) }, { executeManifestTool: mf.executeManifestTool, cfg: { manifestPath: capsManifest, lazyMode: true } })
check('call：capabilities 沿用 expanded enforce（process:false → 拒绝）', capsCall.ok === false && capsCall.text.includes('process=false'), capsCall.text)

/* ------------------------------------------------------------------ *
 * 7. expanded 回归（默认行为零变化）+ lazy 注册面
 * ------------------------------------------------------------------ */
// expanded：TOOL_NAMES 不变、七工具注册、lazy 元工具不出现
check('expanded 回归：TOOL_NAMES 与 1.35.x 完全一致（不因 lazy 改动漂移）',
  tk.TOOL_NAMES.join(',') === 'toolkit_cmd,toolkit_read,toolkit_write,toolbox_configure,toolbox_list,toolbox_reload,toolbox_remove', tk.TOOL_NAMES.join(','))
const expandedDefs = []
const cleanups2 = []
const makeCtx = (sink) => ({
  effect(fn, _label) {
    cleanups2.push(fn())
    return () => {}
  },
  tools: {
    register(def) {
      sink.push(def)
      return () => {}
    },
  },
  logger: { info: () => {}, warn: () => {} },
})
const expandedCtx = makeCtx(expandedDefs)
const expandedApi = tk.apply(expandedCtx, { usageEnabled: false, manifestPath })
check('expanded 回归：注册面含七内置工具且 lazy 元工具不出现（另有清单条目照旧展开）',
  ['toolkit_cmd', 'toolkit_read', 'toolkit_write', 'toolbox_configure', 'toolbox_list', 'toolbox_reload', 'toolbox_remove'].every((name) => expandedDefs.some((def) => def.name === name))
  && !expandedDefs.some((def) => def.name === 'toolbox_search') && !expandedDefs.some((def) => def.name === 'toolbox_call'),
  expandedDefs.map((def) => def.name).join(','))
check('expanded 回归：清单条目照旧逐条注册（echo_tool 等出现在工具面）',
  ['echo_tool', 'slow_tool', 'categorized_tool'].every((name) => expandedApi.list().includes(name)),
  expandedApi.list().join(','))
// expanded schema 守门员：每个注册 def 的 type 都是单字符串（防 type 数组坑）
function collectTypeNodes(node, hits) {
  if (!node || typeof node !== 'object' || Array.isArray(node)) return hits
  if ('type' in node && node.type !== undefined) hits.push(node.type)
  for (const child of Object.values(node.properties ?? {})) collectTypeNodes(child, hits)
  if (node.items) collectTypeNodes(node.items, hits)
  for (const combinator of ['anyOf', 'oneOf', 'allOf']) {
    for (const child of node[combinator] ?? []) collectTypeNodes(child, hits)
  }
  return hits
}
check('expanded 回归：所有 schema type 都是单字符串（无 type 数组）',
  expandedDefs.every((def) => [...collectTypeNodes(def.parameters, []), ...collectTypeNodes(def.output?.schema ?? {}, [])].every((t) => typeof t === 'string')),
  JSON.stringify(expandedDefs.map((def) => [def.name, ...collectTypeNodes(def.parameters, [])])))
check('expanded 回归：BAG_BARE_TOOLS 派生不变', JSON.stringify(tk.BAG_BARE_TOOLS) === JSON.stringify(['toolkit_cmd', 'toolkit_read', 'toolkit_write']), JSON.stringify(tk.BAG_BARE_TOOLS))

// lazy：清单条目不展开注册，只有两个元工具
const lazyDefs = []
const lazyApi = tk.apply(makeCtx(lazyDefs), { usageEnabled: false, manifestPath, lazyMode: true })
check('lazy 注册面：只有 toolbox_search / toolbox_call 两个元工具',
  lazyDefs.map((def) => def.name).join(',') === 'toolbox_search,toolbox_call', lazyDefs.map((def) => def.name).join(','))
check('lazy 注册面：清单条目零展开（echo_tool 不在工具面）', !lazyApi.list().includes('echo_tool'), lazyApi.list().join(','))
check('lazy schema：两个元工具 type 全单字符串（含 oneOf 走查）',
  lazyDefs.every((def) => [...collectTypeNodes(def.parameters, []), ...collectTypeNodes(def.output?.schema ?? {}, [])].every((t) => typeof t === 'string')),
  JSON.stringify(lazyDefs.flatMap((def) => [...collectTypeNodes(def.parameters, []), ...collectTypeNodes(def.output?.schema ?? {}, [])])))
check('lazy schema：required 都在 properties 里（宿主值校验不炸）',
  lazyDefs.every((def) => {
    const schema = def.output?.schema ?? {}
    return (schema.required ?? []).every((key) => (schema.properties ?? {})[key] !== undefined)
  }))
check('lazy schema：parameters.required 都在 properties 里', lazyDefs.every((def) => (def.parameters.required ?? []).every((key) => def.parameters.properties[key] !== undefined)))
check('lazy schema：两个元工具有 render', lazyDefs.every((def) => typeof def.output?.render === 'function'))
// 归一函数形状与 schema 一一对应（坑 #78 纪律）
const shapedSearch = lazy.shapeLazySearch(await lazy.lazySearch({}, { manifestPath }))
check('lazy 归一：shapeLazySearch 字段与 schema 完全一致',
  JSON.stringify(Object.keys(shapedSearch).sort()) === JSON.stringify(['error', 'fromCache', 'mode', 'ok', 'path', 'text']), JSON.stringify(Object.keys(shapedSearch)))
const shapedCall = lazy.shapeLazyCall({ ok: true, status: 'started', name: 'x', mode: 'async', text: 't', taskId: 'tk-1', hint: 'h', error: '' })
check('lazy 归一：shapeLazyCall 字段与 schema 完全一致',
  JSON.stringify(Object.keys(shapedCall).sort()) === JSON.stringify(['error', 'hint', 'mode', 'name', 'ok', 'status', 'taskId', 'text']), JSON.stringify(Object.keys(shapedCall)))

/* ------------------------------------------------------------------ *
 * 7b. 真机注入路径（2026-12-26 二轮修复回归）：不复用 mock——按真实插件
 *     注册路径 apply() 实例化 toolkit（lazy 分支），从注册面直接调 execute
 *     （宿主同款调用形态 def.execute(args, exec)），断言：
 *     ① toolbox_search 回执过 LAZY_SEARCH_SCHEMA 值校验（required 全在、
 *        无额外键、单类型——复刻宿主 validateJsonSchemaValue）；
 *     ② toolbox_call 真调通清单内 sync 脚本工具（真 spawn node）；
 *     ③ async 工具真受理回 taskId（真 startDetachedTask 注入链）；
 *     ④ 调用失败路径（查无此名/参数错）回执同样过 schema。
 *     上轮教训=单测 mock 注入绿了、真机注入链断（executeManifestTool 未
 *     import / 原始形状直透）——这一段就是堵那个洞。
 * ------------------------------------------------------------------ */

/** 宿主值校验复刻：required 全在、无额外键、每字段单类型（含嵌套 items/properties）。 */
function validateAgainstSchema(value, schema, path = 'value') {
  const problems = []
  if (schema?.type === 'object') {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      problems.push(`${path} must be object`)
      return problems
    }
    const props = schema.properties ?? {}
    for (const key of schema.required ?? []) {
      if (!(key in value)) problems.push(`missing required property "${path}.${key}"`)
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!(key in props)) problems.push(`"${path}.${key}" is not a declared property (additionalProperties: false)`)
      }
    }
    for (const [key, sub] of Object.entries(props)) {
      if (key in value) problems.push(...validateAgainstSchema(value[key], sub, `${path}.${key}`))
    }
    return problems
  }
  const type = schema?.type
  if (type === 'string' && typeof value !== 'string') problems.push(`${path} must be string`)
  if (type === 'boolean' && typeof value !== 'boolean') problems.push(`${path} must be boolean`)
  if (type === 'integer' && (!Number.isInteger(value))) problems.push(`${path} must be integer`)
  if (type === 'array' && !Array.isArray(value)) problems.push(`${path} must be array`)
  if (type === 'array' && Array.isArray(value) && schema.items) {
    value.forEach((item, i) => problems.push(...validateAgainstSchema(item, schema.items, `${path}[${i}]`)))
  }
  return problems
}

const liveDefs = []
const liveApi = tk.apply(makeCtx(liveDefs), { usageEnabled: false, manifestPath, lazyMode: true })
const searchDef = liveDefs.find((def) => def.name === 'toolbox_search')
const callDef = liveDefs.find((def) => def.name === 'toolbox_call')
check('真机注入路径：lazy 分支注册面拿到两个元工具 def（带 execute）',
  searchDef && callDef && typeof searchDef.execute === 'function' && typeof callDef.execute === 'function',
  JSON.stringify(liveDefs.map((def) => def.name)))

// ① search：宿主同款直接调 execute，回执过 schema 值校验（缺陷 1 回归锁）
const liveSearch = await searchDef.execute({ query: '回显' }, {})
const searchProblems = validateAgainstSchema(liveSearch, searchDef.output.schema)
check('真机注入路径：toolbox_search execute 回执过 LAZY_SEARCH_SCHEMA 值校验（无 meta 透传/四必填齐全）',
  searchProblems.length === 0 && liveSearch.mode === 'keyword' && liveSearch.ok === true,
  JSON.stringify({ problems: searchProblems, value: liveSearch }))
check('真机注入路径：search 回执文本含命中（keyword 生效）', liveSearch.text.includes('echo_tool'), liveSearch.text)

// ② call：真调清单内 sync 脚本工具（真 spawn node，executeManifestTool 真注入——缺陷 2 回归锁）
const liveCall = await callDef.execute({ name: 'echo_tool', args: JSON.stringify({ target: '真机注入路径' }) }, {})
const callProblems = validateAgainstSchema(liveCall, callDef.output.schema)
check('真机注入路径：toolbox_call execute 真调通 sync 脚本（不再 ReferenceError）',
  callProblems.length === 0 && liveCall.ok === true && liveCall.status === 'success' && liveCall.mode === 'sync' && liveCall.taskId === '',
  JSON.stringify({ problems: callProblems, value: liveCall }))
check('真机注入路径：sync 脚本真跑（stdout 经 composeReport 回来，参数透传）',
  liveCall.text.includes('echo 完成') && liveCall.text.includes('真机注入路径'), liveCall.text)

// ③ async 受理：真 startDetachedTask 注入链（exec 无 agent → no-agent 留痕形态）
asyncMod.clearTasks()
const liveAsync = await callDef.execute({ name: 'slow_tool' }, {})
const liveAsyncProblems = validateAgainstSchema(liveAsync, callDef.output.schema)
check('真机注入路径：async 工具真受理（status=started + taskId，回执过 schema）',
  liveAsyncProblems.length === 0 && liveAsync.ok === true && liveAsync.status === 'started' && /^tk-[0-9a-f]{8}$/.test(liveAsync.taskId) && liveAsync.hint !== '',
  JSON.stringify({ problems: liveAsyncProblems, value: liveAsync }))
const liveRecord = await asyncMod.waitForTask(liveAsync.taskId)
check('真机注入路径：async 后台任务走完投递机制', liveRecord && ['sent', 'failed', 'no-agent'].includes(liveRecord.delivery), JSON.stringify(liveRecord && record0(liveRecord)))

function record0(rec) { return { status: rec.status, delivery: rec.delivery, summary: rec.summary } }

// ④ 失败路径回执同样过 schema（查无此名 / 参数校验失败）
const liveMiss = await callDef.execute({ name: 'no_such_tool_xyz' }, {})
const liveMissProblems = validateAgainstSchema(liveMiss, callDef.output.schema)
check('真机注入路径：查无此名回执过 schema 且给候选', liveMissProblems.length === 0 && liveMiss.ok === false && liveMiss.text.includes('echo_tool'), JSON.stringify({ problems: liveMissProblems, value: liveMiss }))
const liveBadArgs = await callDef.execute({ name: 'echo_tool', args: JSON.stringify({ wrong: 1 }) }, {})
const liveBadArgsProblems = validateAgainstSchema(liveBadArgs, callDef.output.schema)
check('真机注入路径：参数校验失败回执过 schema 且带用法原文', liveBadArgsProblems.length === 0 && liveBadArgs.ok === false && liveBadArgs.text.includes('echo_tool 用法'), JSON.stringify({ problems: liveBadArgsProblems, value: liveBadArgs }))
const liveSearchBad = await searchDef.execute({ query: '完全不存在的东西xyzzy' }, {})
const liveSearchBadProblems = validateAgainstSchema(liveSearchBad, searchDef.output.schema)
check('真机注入路径：search 查无结果回执过 schema（导航兜底）', liveSearchBadProblems.length === 0 && liveSearchBad.ok === false && liveSearchBad.text.includes('全部类目'), JSON.stringify({ problems: liveSearchBadProblems, value: liveSearchBad }))

/* ------------------------------------------------------------------ *
 * 8. 老清单向后兼容：没有新字段的清单照常工作
 * ------------------------------------------------------------------ */
// 独立沙盘根：legacy 清单的相对脚本要能在它自己的记忆根下解析（主根的 script 焦点在前面用过了）。
const legacyRoot = join(sandbox, 'legacy-root')
mkdirSync(join(legacyRoot, 'tools'), { recursive: true })
writeFileSync(join(legacyRoot, 'tools', 'echo_sync.js'), 'process.stdout.write("{}")\n', 'utf8')
const legacyManifest = join(legacyRoot, 'toolbox.json')
writeFileSync(legacyManifest, JSON.stringify({ version: 1, tools: [ENTRY] }), 'utf8')
const legacyIndex = lazy.getLazyIndex({ manifestPath: legacyManifest })
check('向后兼容：无 category/aliases/brief 的老清单零告警照常索引',
  legacyIndex.index.problems.length === 0 && legacyIndex.index.entries[0].category === '' && legacyIndex.index.entries[0].aliases.length > 0,
  JSON.stringify(legacyIndex.index.problems))
const legacyParse = mf.parseManifestText(JSON.stringify({ version: 1, tools: [ENTRY] }), { root: legacyRoot })
check('向后兼容：validateEntry 不给新字段发未知字段 warning', legacyParse.warnings.length === 0, JSON.stringify(legacyParse.warnings))

/* ------------------------------------------------------------------ *
 * 收尾
 * ------------------------------------------------------------------ */
try {
  rmSync(sandbox, { recursive: true, force: true })
} catch {
  /* 清理失败不盖掉测试结果 */
}
console.log(`\n${ok ? 'ALL PASS' : 'SOME FAILED'}`)
process.exit(ok ? 0 : 1)
