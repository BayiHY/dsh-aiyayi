/**
 * engine_whoami（查门牌号）回归测试（1.27.0）。
 *
 * 覆盖：
 *   1) runtime-url.json 三态：正常（只取 port、token/url 一个字节不外带）/
 *      文件缺 / JSON 坏 / port 字段缺
 *   2) dsh 版本：env-version.json 正常 / 文件缺（"不可得"）
 *   3) Android 机型链：marketname 优先 / model 兜底 / getprop 不可得（脚本缺失
 *      或全部返回空）→"不可得" + 别名兜底链
 *   4) 别名抽取：端口锚 / 机型锚 / 基础款锚（Pro 类衍生款） / 查不到返回空（不猜）
 *   5) PC 形态：hostname 不可得时以别名兜底、再不行"不可得"
 *   6) ts 形状
 *   7) 真实 apply() 注册：工具注册上、名字进 own-tools 静态表、schema 形状合规
 *
 * 全部在临时目录造沙盘 + 注入点定向，绝不碰真实环境文件。
 */
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)))
const libUrl = (file) => pathToFileURL(join(HERE, '..', 'lib', file)).href

// 1.27.1 口径更新：buildWhoami 新增 DSH_WEB_URL/DSH_INSTALL_DIR 优先链与
// /proc/self/cmdline 解析。真机跑测试的 shell 若带这些 env，沙盘断言会被真值
// 顶掉（engine 断言 3090 实得 3092 等）——统一清掉受控变量再导入，与
// whoami-local.test.mjs 的子进程口径同源。
const CONTROLLED = ['DSH_WEB_URL', 'DSH_INSTALL_DIR']
for (const key of CONTROLLED) delete process.env[key]
// 1.36.1 补 Windows 实测探测（host cmdline + netstat/curl 401，优先级高于名牌）。
// 本文件是沙盘测试：显式阻断真机探测，让沙盘名牌/不可得断言不被本机实际端口顶掉。
const NO_WIN_PROBE = {
  windowsHost: { text: '', pid: null },
  portProbeRunner: () => { throw new Error('sandbox: Windows 实测探测已阻断') },
}
const sandboxWhoami = (opts = {}) => whoami.buildWhoami({ ...NO_WIN_PROBE, ...opts })

const whoami = await import(libUrl('whoami.js'))
const { apply: applyMemory, name: memoryName } = await import(libUrl('index.js'))
const ownTools = await import(libUrl('own-tools.js'))

let ok = true
let skipped = 0
const check = (label, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : `\n        ${String(extra)}`}`)
  if (!cond) ok = false
}
/** 依赖真 Android 环境的断言（proot 容器里才有 /system/bin/getprop）。 */
const checkAndroid = (label, cond, extra = '') => {
  if (!whoami.isAndroidDevice()) {
    skipped++
    console.log(`SKIP  ${label}（非 Android 环境不适用）`)
    return
  }
  check(label, cond, extra)
}

const sandboxBase = join(tmpdir(), `aiyayi-whoami-${Date.now()}`)
mkdirSync(sandboxBase, { recursive: true })
const NOW = new Date(2026, 11, 3, 20, 30, 0)

/* ---------- 1) runtime-url.json：只取 port，token 不外带 ---------- */
{
  const dir = join(sandboxBase, 'r1')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'runtime-url.json')
  writeFileSync(
    file,
    JSON.stringify({ port: 3090, url: 'http://127.0.0.1:3090/?token=SECRET_TOKEN', token: 'SECRET_TOKEN', running: true, ts: 1 }),
    'utf8',
  )
  const r = whoami.readEnginePort(file)
  check('runtime-url 正常：port 取到', r.port === 3090 && r.reason === '', JSON.stringify(r))
  const b = sandboxWhoami({ runtimeUrlPath: file, now: NOW })
  check('buildWhoami.engine=端口号字符串', b.engine === '3090', b.engine)
  const whole = JSON.stringify(b)
  check('token/url 绝不外带（SECRET 不出现在任何字段）', !whole.includes('SECRET_TOKEN') && !whole.includes('127.0.0.1:3090/?'), 'token 泄漏检查')
}
{
  const dir = join(sandboxBase, 'r2')
  mkdirSync(dir, { recursive: true })
  const r = whoami.readEnginePort(join(dir, 'runtime-url.json'))
  check('runtime-url 文件缺：port=null 且带缘由', r.port === null && r.reason.includes('文件不存在'), JSON.stringify(r))
  const b = sandboxWhoami({ runtimeUrlPath: join(dir, 'runtime-url.json'), envVersionPath: '', archivePath: '/nonexistent/x.md', getpropPath: '/nonexistent/getprop', now: NOW })
  check('文件缺时 engine="不可得"', b.engine === whoami.UNKNOWN, b.engine)
  check('engine 不可得时 detail 带缘由', b.detail.includes('文件不存在'), b.detail)
}
{
  const dir = join(sandboxBase, 'r3')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'runtime-url.json')
  writeFileSync(file, '{oops', 'utf8')
  const r = whoami.readEnginePort(file)
  check('runtime-url JSON 坏：port=null', r.port === null && r.reason.includes('JSON'), JSON.stringify(r))
  writeFileSync(file, JSON.stringify({ url: 'http://x' }), 'utf8')
  const r2 = whoami.readEnginePort(file)
  check('runtime-url port 字段缺：port=null', r2.port === null, JSON.stringify(r2))
}

/* ---------- 2) dsh 版本 ---------- */
{
  const dir = join(sandboxBase, 'v1')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'env-version.json')
  writeFileSync(file, JSON.stringify({ version: 'r15-dsh0.2.2-rc.1-node24.22.1', apk_version: '0.6.23-alpha' }), 'utf8')
  const r = whoami.readDshVersion(file)
  check('env-version 正常：version 取到', r.version === 'r15-dsh0.2.2-rc.1-node24.22.1', JSON.stringify(r))
  const r2 = whoami.readDshVersion('')
  check('env-version 路径空：不可得', r2.version === null, JSON.stringify(r2))
  const r3 = whoami.readDshVersion(join(dir, 'nope.json'))
  check('env-version 文件缺：不可得', r3.version === null && r3.reason.length > 0, JSON.stringify(r3))
  const b = sandboxWhoami({ runtimeUrlPath: join(sandboxBase, 'r1', 'runtime-url.json'), envVersionPath: file, getpropPath: '/nonexistent/getprop', archivePath: '/nonexistent/x.md', now: NOW })
  check('buildWhoami.dsh=版本串', b.dsh === 'r15-dsh0.2.2-rc.1-node24.22.1', b.dsh)
}

/* ---------- 3) 别名抽取（纯文件层，不依赖平台） ---------- */
{
  const dir = join(sandboxBase, 'a1')
  mkdirSync(dir, { recursive: true })
  const file = join(dir, '设备.md')
  // 仿真实档案：一行并列三台设备 + 端口条目
  writeFileSync(
    file,
    [
      '- [2026-11-15 11:16] 设备是三台：**单位机**（工作电脑）、**家里机**（家用电脑）、**手机**（Redmi K60 / DSH-Go）——三个不同设备。',
      '- [2026-12-03 07:38] 端口实况：当前 GUI 会话=3082；3090=新引擎。',
      '',
    ].join('\n'),
    'utf8',
  )
  const byPort = whoami.readAlias(file, { port: 3090 })
  check('别名：端口锚命中', byPort.alias === '', JSON.stringify(byPort)) // 端口行窗口内无别名词 → 空（不猜）
  const byModel = whoami.readAlias(file, { model: 'Redmi K60' })
  check('别名：机型锚命中"手机"', byModel.alias === '手机' && byModel.source.includes('第1行'), JSON.stringify(byModel))
  const byBase = whoami.readAlias(file, { model: 'Redmi K60 Pro' })
  check('别名：Pro 衍生款落基础款锚', byBase.alias === '手机', JSON.stringify(byBase))
  const empty = whoami.readAlias(file, { port: 1234, model: 'Pixel 9' })
  check('别名：全锚未命中返回空（不猜）', empty.alias === '' && empty.source.length > 0, JSON.stringify(empty))
  const missing = whoami.readAlias(join(dir, '没有.md'), { port: 3090 })
  check('别名：档案不存在返回空', missing.alias === '', JSON.stringify(missing))
}

/* ---------- 4) device 链路 ---------- */
{
  // getprop 不可得（脚本路径不存在）→ PC 分支也没 hostname 注入不了，
  // 但 alias 也没档案 → device 走"不可得"。
  const b = sandboxWhoami({
    runtimeUrlPath: join(sandboxBase, 'r1', 'runtime-url.json'),
    envVersionPath: '',
    archivePath: '/nonexistent/x.md',
    getpropPath: '/nonexistent/getprop',
    now: NOW,
  })
  // 非 Android 环境：device=hostname 描述或别名兜底；Android 环境不可能走到这组注入
  // （getpropPath 注入只影响探测标志，真 Android 上 /system/bin/getprop 判定用注入路径）。
  const noPropAndroid = whoami.isAndroidDevice('/nonexistent/getprop')
  check('getprop 探测标志可注入（不存在=false）', noPropAndroid === false, String(noPropAndroid))
  if (noPropAndroid) {
    // 在真 Android 上注入坏路径 → 走 PC 分支；PC 分支 hostname 在 proot 里可得，
    // 所以 device 非空是合法结果。这里验"不抛错 + 字段齐全"。
    check('getprop 不可得：buildWhoami 不抛错、字段齐', typeof b.device === 'string' && b.device.length > 0, b.device)
  }
}
checkAndroid('真机链路：device 含 Redmi', sandboxWhoami().device.includes('Redmi'), sandboxWhoami().device)
checkAndroid('真机链路：device 含 Android 版本', /Android \d/.test(sandboxWhoami().device), sandboxWhoami().device)
// marketname 断言改为"marketname 或 model 兜底链坐实"：本机（Redmi K20 Pro，MIUI 无
// ro.product.marketname prop）实测 marketname 为空、model 兜底生效——原断言写死
// "K60 Pro" 依赖另一台机的 prop 环境属环境漂移（2026-12-30 改为机型动态断言）。
checkAndroid('真机链路：marketname/model 兜底链坐实（机型串非空即通）', /^Redmi K/.test(sandboxWhoami().device), sandboxWhoami().device)

/* ---------- 5) ts 形状 ---------- */
{
  const b = sandboxWhoami({ now: NOW, getpropPath: '/nonexistent/getprop', archivePath: '/nonexistent/x.md', runtimeUrlPath: join(sandboxBase, 'r1', 'runtime-url.json') })
  check('ts=YYYY-MM-DD HH:mm:ss', b.ts === '2026-12-03 20:30:00', b.ts)
}

/* ---------- 6) 真实 apply() 注册与白名单 ---------- */
{
  const toolDefs = []
  const makeCtx = () => ({
    effect(fn) {
      fn()
      return () => {}
    },
    on() {
      return () => {}
    },
    tools: {
      register(def) {
        toolDefs.push(def)
        return () => {}
      },
    },
    systemPrompt: {
      section() {
        return () => {}
      },
    },
  })
  check('模块名不变（Loader id 靠它）', memoryName === 'aiyayi-memory', memoryName)
  applyMemory(makeCtx())
  const def = toolDefs.find((d) => d.name === 'engine_whoami')
  check('engine_whoami 注册上了', !!def, toolDefs.map((d) => d.name).join(','))
  check('engine_whoami 无参数（parameters.properties 空）', def && Object.keys(def.parameters?.properties ?? {}).length === 0, JSON.stringify(def?.parameters))
  check('engine_whoami 进 own-tools 静态兜底表', ownTools.OWN_TOOLS.includes('engine_whoami'), ownTools.OWN_TOOLS.join(','))
  check('engine_whoami 静态表 isOwnTool 放行', ownTools.isOwnTool('engine_whoami') === true, '')
  check('engine_whoami output.schema 字段齐', def && ['engine', 'dsh', 'device', 'alias', 'ts', 'detail'].every((k) => def.output?.schema?.properties?.[k]), JSON.stringify(def?.output?.schema?.properties && Object.keys(def.output.schema.properties)))
  // 真跑一次注册体的 execute（真实环境文件，只读）——验证注册链路通。
  checkAndroid('注册体 execute 真跑：engine=3090', (await def.execute()).engine === '3090', JSON.stringify(await def.execute()))

  // 2026-12-26 治本：宿主 ctx.webApp.getAdvertisedUrl() 真源注入（webUrl 快路），
  // 绕开本体 curl 超时；且每次调用现算，端口随重启变不缓存死值。
  const injectCalls = []
  const makeWebCtx = (url) => ({
    ...makeCtx(),
    inject(names, fn) {
      injectCalls.push(names)
      const scope = {
        get: (name) => (name === 'webApp' ? { getAdvertisedUrl: () => url() } : undefined),
        webServer: { getOrigin: () => 'http://127.0.0.1:1' },
      }
      fn(scope)
      return () => {}
    },
  })
  let advertised = 'http://127.0.0.1:58364'
  const webDefs = []
  applyMemory(makeWebCtx(() => advertised))
  const webDef = webDefs.find((d) => d.name === 'engine_whoami')
  // 上面 makeCtx 闭包共享 toolDefs（同一数组），取最后注册的 engine_whoami
  const liveDef = toolDefs.filter((d) => d.name === 'engine_whoami').pop()
  check('webUrl 治本：apply(ctx) 调 ctx.inject 取 connection/webServer',
    injectCalls.some((names) => names.includes('connection') && names.includes('webServer')), JSON.stringify(injectCalls))
  const fast1 = await liveDef.execute()
  check('webUrl 快路：注入 advertised URL 时 engine=58364、from=dsh_web_url（不触发 Windows 探测）',
    fast1.engine === '58364' && fast1.engineFrom === 'dsh_web_url', JSON.stringify({ engine: fast1.engine, from: fast1.engineFrom, detail: fast1.detail.split('\n')[1] }))
  advertised = 'http://127.0.0.1:62460' // 模拟重启换端口
  const fast2 = await liveDef.execute()
  check('webUrl 快路 lazy：端口随 advertised URL 现算变化（不缓存死值）',
    fast2.engine === '62460' && fast2.engineFrom === 'dsh_web_url', JSON.stringify({ engine: fast2.engine, from: fast2.engineFrom }))
}

/* ---------- 收尾 ---------- */
const total = ok ? 'PASS' : 'FAIL'
console.log(`\nwhoami.test：${total}${skipped > 0 ? `（SKIP ${skipped}）` : ''}`)
if (!ok) process.exit(1)

