/**
 * engine_whoami（查门牌号）—— 她亲用的身份自报动词（1.27.0）。
 *
 * 为什么要有它：她同时活在多个壳子里（手机 proot / 单位机 / 家里机），写报告、
 * 排障、落台账都要先答"我现在跑在哪个引擎、哪台设备上"。这类信息靠记忆会撒谎
 * （端口会变、机型记错、旧快照过期——2026-12-03 实证：记忆记 Redmi K60，
 * getprop 现查是 Redmi K60 Pro），所以这个动词只做动态查询：每个字段现查现报，
 * 查不到就标"不可得"，绝不写死、绝不编造。
 *
 * 字段来源（全部只读）：
 * - engine: ① $DSH_WEB_URL（如 http://127.0.0.1:3092）的端口——1.27.1-alpha.0 起
 *   优先；它就是本会话引擎亲自注入的地址，比名牌文件更接近"现在真的在伺服谁"。
 *   ② 未设/解析不出端口时读本进程 /proc/self/cmdline：--port N（引擎主进程自己
 *   报自己的伺服端口——DSH_WEB_URL 只注入会话子进程，引擎主进程 env 里没有，
 *   doorplate-audit 2026-12-04 实弹坐实）。③ 名牌 runtime-url.json 的 port 字段
 *   （1.27.0 链路，保留）。名牌文件里另有 token/url——只取 port，一个字节都不外带；
 *   三路都拿不到才报"不可得"。返回值带 engineFrom（dsh_web_url / cmdline /
 *   nameplate）标记来源。
 * - dsh:    候选链（1.27.1-alpha.0 起）：① $DSH_INSTALL_DIR/package.json（含向上
 *           逐级 ≤4 级：安装目录指到包内深处也能兜到宿主引擎根）；② cmdline 提取
 *           的引擎目录下 node_modules/@deepseek-ai/dsh/package.json（引擎主进程
 *           场景，env 里没有 DSH_INSTALL_DIR）——这些是引擎本体文件，环境收腰最慢；
 *           ③ 落回 $DSH_HOME/env-version.json 的 version 字段（1.27.0 链路，保留）。
 *           全部不可得才报"不可得"。返回值带 dshFrom（install_pkg / cmdline /
 *           env_version）。
 * - device: Android（以 /system/bin/getprop 存在性探测，proot 里这是可靠标志）
 *           → ro.product.marketname 优先（市售名）、ro.product.model 兜底，
 *           拼 ro.build.version.release；
 *           PC → os.hostname() + os.type()/os.release()。
 *           机型/hostname 取不到时以 alias 兜底，再不行"不可得"。
 * - alias:  记忆库 用户/设备.md 里动态匹配（不造第二份配置）。锚优先级：
 *           引擎端口数字 > 机型串 > 机型基础款（Pro 类衍生款的档案常记基础名，
 *           如 "Redmi K60 Pro" 档案记 "Redmi K60"）。命中行取锚点邻近窗口找
 *           别名词（同一行可能并列三台设备，不能整行乱抓）。查不到返回空串，
 *           由本体 recall 补——不猜。
 * - ts:     生成时刻（本地时间）。
 *
 * 只用 Node 内建模块，不依赖任何 dsh 包，避免解析风险（与 index.js 同款纪律）。
 * 测试注入点：buildWhoami(opts) 可注入各路径与 now，单测在临时目录造沙盘，
 * 绝不碰真实环境文件。
 */
import { existsSync, readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { hostname as osHostname, homedir as osHomedir, release as osRelease, type as osType } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * 引擎端口真源（只读 port 字段，token/url 永不外带）与设备别名档案（记忆库只读）。
 * 路径**环境变量优先、现路径兜底**（1.27.0 补）：非手机 proot 环境不必硬造
 * /sdcard 布局，设 AIYAYI_RUNTIME_URL_PATH / AIYAYI_ARCHIVE_PATH 即可指到本机
 * 实际文件；未设时沿用手机现役路径（写死默认值，硬编码兜底保持可用）。
 * 注意：导出常量在模块加载时求值——测试要先设环境变量再动态 import 本模块。
 */
/** 写死默认值（兜底口径恒定导出，不随环境变量变）。 */
export const RUNTIME_URL_DEFAULT_PATH = '/sdcard/1/dsh/runtime-url.json'
export const DEVICE_ARCHIVE_DEFAULT_PATH = '/sdcard/1/dsh/aiyayi-memory/memories/用户/设备.md'
/** Windows 侧记忆档案写死兜底（李浩 2026-12-26 钦定本机默认；location.json 指路优先于它）。 */
export const WINDOWS_ARCHIVE_DEFAULT_PATH = 'F:\\阿依娅伊\\记忆\\memories\\用户\\设备.md'
/** Windows 引擎 host 进程的 cmdline 识别特征（2026-12-26 实测：--expose-internals + 本特征）。 */
export const WINDOWS_HOST_FEATURE = 'dsh-desktop-host'

/** 环境变量优先、默认值兜底；空白串按未设处理。 */
function defaultsFromEnv() {
  const pick = (value, fallback) => {
    const trimmed = typeof value === 'string' ? value.trim() : ''
    return trimmed === '' ? fallback : trimmed
  }
  return {
    runtimeUrlPath: pick(process.env.AIYAYI_RUNTIME_URL_PATH, RUNTIME_URL_DEFAULT_PATH),
    archivePath: pick(process.env.AIYAYI_ARCHIVE_PATH, DEVICE_ARCHIVE_DEFAULT_PATH),
  }
}
const { runtimeUrlPath: RUNTIME_URL_PATH, archivePath: DEVICE_ARCHIVE_PATH } = defaultsFromEnv()
export { RUNTIME_URL_PATH, DEVICE_ARCHIVE_PATH }
/** Android 探测标志路径（proot 里 /system 是 Android 根的分身）。 */
const GETPROP_PATH = '/system/bin/getprop'

/** 统一的"取不到"口径。 */
export const UNKNOWN = '不可得'

/**
 * 引擎端口：只取 runtime-url.json 的 port 字段。
 * 返回 { port, reason }：拿到时 reason 为空串；拿不到时 port 为 null、reason 说明缘由。
 */
export function readEnginePort(runtimeUrlPath = RUNTIME_URL_PATH) {
  try {
    if (!existsSync(runtimeUrlPath)) return { port: null, reason: `文件不存在：${runtimeUrlPath}` }
    let parsed
    try {
      parsed = JSON.parse(readFileSync(runtimeUrlPath, 'utf8'))
    } catch {
      return { port: null, reason: 'JSON 解析失败' }
    }
    const port = parsed?.port
    if (typeof port !== 'number' || !Number.isInteger(port) || port <= 0) {
      return { port: null, reason: 'port 字段缺失或不是正整数' }
    }
    return { port, reason: '' }
  } catch (error) {
    return { port: null, reason: `读取失败：${error?.message ?? error}` }
  }
}

/**
 * 从 DSH_WEB_URL 解析引擎端口（1.27.1-alpha.0 新增链路）。
 * 接受 http://127.0.0.1:3092 这类带端口的 URL；未设/无端口/解析失败返回 null，
 * 由调用方落回名牌文件链路。只取端口，URL 里可能带的 token 一概不外带。
 */
export function readPortFromWebUrl(rawWebUrl) {
  const raw = typeof rawWebUrl === 'string' ? rawWebUrl.trim() : ''
  if (raw === '') return { port: null, reason: 'DSH_WEB_URL 未设' }
  try {
    const parsed = new URL(raw)
    const portText = parsed.port
    if (!portText) return { port: null, reason: `DSH_WEB_URL 无端口：${raw}` }
    const port = Number(portText)
    if (!Number.isInteger(port) || port <= 0) {
      return { port: null, reason: `DSH_WEB_URL 端口不是正整数：${portText}` }
    }
    return { port, reason: '' }
  } catch {
    return { port: null, reason: `DSH_WEB_URL 解析失败：${raw}` }
  }
}

/**
 * 读本进程 cmdline（1.27.1-alpha.0 实弹修正新增）：null 分隔的 argv 原文。
 * 抽成独立函数是为了测试可注入（测试进程自己的 cmdline 没有 --port）；
 * /proc 不存在（如桌面端 Windows）返回空串，调用方静默落下一级。
 */
export const SELF_CMDLINE_PATH = '/proc/self/cmdline'
export function readSelfCmdlineRaw(cmdlinePath = SELF_CMDLINE_PATH) {
  try {
    if (!cmdlinePath || !existsSync(cmdlinePath)) return ''
    return readFileSync(cmdlinePath, 'utf8')
  } catch {
    return ''
  }
}

/**
 * 解析引擎 cmdline（1.27.1-alpha.0 实弹修正新增）：从 null 分隔的 argv 提取——
 * ① `--port N`（也认 `--port=N`）→ 引擎伺服端口；
 * ② 含 node_modules/@deepseek-ai/dsh 的 bin.js 路径 → 引擎根目录
 *    （如 /opt/dsh2-engine/node_modules/@deepseek-ai/dsh/lib/bin.js → /opt/dsh2-engine）。
 * 返回 { port, engineDir }：各自取不到就是 null，绝不猜、绝不上抛。
 * 实弹蓝本（3092 主进程 argv 实测）：node --import=… /opt/dsh2-engine/node_modules/
 * @deepseek-ai/dsh/lib/bin.js web --patch … --host 127.0.0.1 --port 3092 --no-open。
 */
export function parseCmdlineEngine(cmdlineRaw) {
  const raw = typeof cmdlineRaw === 'string' ? cmdlineRaw : ''
  if (raw === '') return { port: null, engineDir: null }
  const argv = raw.split('\0').map((s) => s.trim()).filter((s) => s !== '')
  let port = null
  for (let i = 0; i < argv.length; i++) {
    const item = argv[i]
    let candidate = null
    if (item === '--port' && i + 1 < argv.length) candidate = argv[i + 1]
    else if (item.startsWith('--port=')) candidate = item.slice('--port='.length)
    if (candidate === null) continue
    const value = Number(candidate)
    if (Number.isInteger(value) && value > 0) port = value // 取最后一个合法 --port
  }
  let engineDir = null
  for (const item of argv) {
    const match = item.match(/^(\/.*)\/node_modules\/@deepseek-ai\/dsh(?:\/|$)/)
    if (match) engineDir = match[1]
  }
  return { port, engineDir }
}

/**
 * Windows 引擎 host 进程 cmdline 原文（2026-12-26 补 PC 侧探测链）：/proc 不存在的
 * 平台用 PowerShell CIM 读进程命令行——找带 dsh-desktop-host 特征的引擎 host 进程
 * （实测 cmdline 结构：--expose-internals <host-entry> <引擎根> <profile目录> …）。
 * 只读，不写不杀进程。失败/非 win32/无 powershell 一律 { text:'', pid:null }。
 */
/**
 * 双形态执行器（2026-12-26 1.36.2 根因修）：宿主工具执行环境会给 execFileSync 注入
 * `shell: true`——此时 argv 数组被 cmd.exe 重新拼接，带引号/管道/换行的 PowerShell
 * 命令会被拆坏（'ForEach-Object' 不是内部命令），netstat/curl 的 argv 形式同样受影响。
 * 本执行器按 `shell` 形态二选一：shell:true 用整命令串（PowerShell 走 UTF-16LE
 * EncodedCommand，cmd.exe 无特殊字符），shell:false 保留 argv 数组（爷/单测注入形态）。
 * 只读，不写不杀进程；失败返回 { text:'', pid:null } 不抛。
 */
/** 有界诊断文本：execFileSync 失败对象的 stdout/stderr/code/message 拼成一行，截断防刷屏。 */
function describeExecError(error) {
  if (error === null || error === undefined) return '未知错误'
  const parts = []
  const status = error.status ?? error.code
  if (status !== undefined && status !== null) parts.push(`status/code=${String(status)}`)
  for (const key of ['stdout', 'stderr', 'message']) {
    const value = error[key]
    if (value === undefined || value === null) continue
    const text = String(value).replace(/\s+/g, ' ').trim()
    if (text !== '') parts.push(`${key}=${text}`)
  }
  const line = parts.length > 0 ? parts.join(' | ') : String(error)
  return line.length > 300 ? `${line.slice(0, 300)}…` : line
}

function execWinDual(runner, cmd, args, opts) {
  // 1.36.4：除显式 shell:true 外，兼容宿主通过 DSH_SHELL=1 声明的 cmd 形态。
  const shellMode = opts?.shell === true || process.env.DSH_SHELL === '1'
  return shellMode ? runner([cmd, ...args].join(' '), opts) : runner(cmd, args, opts)
}

export function readWindowsHostCmdlineRaw({ runner = execFileSync, shell = false } = {}) {
  if (process.platform !== 'win32') return { text: '', pid: null, reason: '非 Windows 平台' }
  const shellMode = shell === true || process.env.DSH_SHELL === '1'
  // PowerShell 命令经 UTF-16LE Base64 编码：无论 shell:true（cmd.exe）还是 shell:false
  // 都不含引号/管道/反引号，彻底免于.cmd 元字符拆解。
  const ps = `$ProgressPreference='SilentlyContinue'; Get-CimInstance Win32_Process -Filter "Name like 'DeepSeek Harness%'" | ForEach-Object { "$($_.ProcessId)\t$($_.CommandLine)" }`
  const enc = Buffer.from(ps, 'utf16le').toString('base64')
  const opts = { timeout: 8000, encoding: 'utf8', windowsHide: true, shell: shellMode }
  try {
    const out = shellMode
      ? runner(`powershell -NoProfile -NonInteractive -EncodedCommand ${enc}`, opts)
      : runner('powershell', ['-NoProfile', '-NonInteractive', '-EncodedCommand', enc], opts)
    for (const line of String(out ?? '').split(/\r?\n/)) {
      if (!line.includes(WINDOWS_HOST_FEATURE)) continue
      const tab = line.indexOf('\t')
      if (tab === -1) continue
      const pid = Number(line.slice(0, tab))
      return { text: line.slice(tab + 1), pid: Number.isInteger(pid) && pid > 0 ? pid : null, reason: '' }
    }
    return { text: '', pid: null, reason: 'PowerShell CIM 输出里未找到 dsh-desktop-host 特征进程' }
  } catch (error) {
    return { text: '', pid: null, reason: `PowerShell CIM 失败：${describeExecError(error)}` }
  }
}

/**
 * 解析 Windows 引擎 host 进程 cmdline（2026-12-26 实测结构）：
 * ① `--port N` / `--port=N` → 引擎伺服端口（当前桌面 host 不带 --port，留给未来版本）；
 * ② host-entry 路径（…\node_modules\@deepseek-ai\dsh-desktop-host\lib\index.js）剥尾巴
 *    → 引擎根（…\resources\app.asar\dsh，Electron fs 对 asar 透明、可读其中 package.json）。
 * 返回 { port, engineRoot }：各自取不到就是 null，绝不猜、绝不上抛。
 */
export function parseWindowsHostCmdline(text) {
  const raw = String(text ?? '')
  if (!raw) return { port: null, engineRoot: null }
  let port = null
  for (const match of raw.matchAll(/--port[= ](\d+)/g)) {
    const value = Number(match[1])
    if (Number.isInteger(value) && value > 0) port = value // 取最后一个合法 --port
  }
  let engineRoot = null
  const entry = raw.match(/[A-Za-z]:\\[^"\t]*?\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\index\.js/)
  if (entry) engineRoot = entry[0].slice(0, entry[0].lastIndexOf('\\node_modules\\@deepseek-ai\\dsh-desktop-host'))
  return { port, engineRoot }
}

/**
 * Windows 监听端口 + 401 甄别（2026-12-26 实测定案的消歧判据）：桌面 host 进程的
 * cmdline 不带 --port，监听多个端口（GUI/API/内部）；dsh web server 族对匿名 GET /
 * 一律 401——**GUI 与 API 可由 401 响应体区分**（实测：GUI 401 body=12.9KB HTML 含
 * 「Connect to this Host」特征串；API 401 body=107B JSON error 无特征）。
 * 消歧优先级：GUI 唯一 → 给值；GUI 多 → 不猜列集；无 GUI → 401 全集唯一给值；
 * 401 多且无 GUI → 不猜。空集兜底：host PID 过滤出的监听端口为空时（CIM 取到的
 * 进程未必是监听进程，2026-12-26 whoami-check 实锤断点），回退全机 LISTENING 再甄别。
 * @param {number|null} pid host 进程 pid（null/无效=直接走全机兜底）
 * @param {{runner?: Function}} [opts] execFileSync 注入点（单测模拟 netstat/curl 输出）
 * @returns {{ports: number[], hits: number[], guiHits: number[], apiHits: number[], reason: string}}
 */
export function readWindowsEnginePortProbe(pid, { runner = execFileSync, shell = false } = {}) {
  if (process.platform !== 'win32') return { ports: [], hits: [], guiHits: [], apiHits: [], reason: '非 Windows 平台' }
  const shellMode = shell === true || process.env.DSH_SHELL === '1'
  const baseOpts = { timeout: 8000, encoding: 'utf8', windowsHide: true, shell: shellMode }
  let netstatOut = ''
  try {
    netstatOut = execWinDual(runner, 'netstat', ['-ano', '-p', 'tcp'], baseOpts)
  } catch (error) {
    return { ports: [], hits: [], guiHits: [], apiHits: [], reason: `netstat 不可用：${describeExecError(error)}` }
  }
  // 容错解析：行含 LISTENING + 行尾数字即 PID，端口取首个 host:port 列——
  // 不硬依赖列序（中文系统表头行不含 LISTENING 自然跳过）。
  const listenPorts = new Set()
  const hostPorts = new Set()
  for (const line of String(netstatOut ?? '').split(/\r?\n/)) {
    if (!line.includes('LISTENING')) continue
    const pidMatch = line.match(/(\d+)\s*$/)
    if (!pidMatch) continue
    const local = line.match(/(\S+):(\d+)\s/)
    if (!local) continue
    const port = Number(local[2])
    if (!Number.isInteger(port) || port <= 0) continue
    listenPorts.add(port)
    if (Number(pidMatch[1]) === pid) hostPorts.add(port)
  }
  let ports = [...hostPorts]
  let fellBack = false
  if (ports.length === 0) {
    // 空集兜底：host PID 过滤不出监听端口 → 全机 LISTENING 端口再甄别。
    ports = [...listenPorts]
    fellBack = true
  }
  const hits = []
  const guiHits = []
  const apiHits = []
  const probeErrors = []
  for (const port of ports) {
    try {
      // Windows 10 1803+ 自带 curl.exe；一次调用拿 body+末行状态码。
      // -m 6（1.36.5：1.36.4 真机实测 -m 2 触发 code=28 CURLE_OPERATION_TIMEDOUT，
      // 负载机/Windows curl 冷启动需余量；单端口最坏 6s 仍可控）。
      const out = execWinDual(
        runner, 'curl.exe', ['-s', '-m', '6', '-w', '\\n%{http_code}', `http://127.0.0.1:${port}/`],
        { timeout: 9000, encoding: 'utf8', windowsHide: true, shell: shellMode },
      )
      const idx = String(out).lastIndexOf('\n')
      const code = idx >= 0 ? String(out).slice(idx + 1).trim() : ''
      const body = idx >= 0 ? String(out).slice(0, idx) : ''
      if (code !== '401') {
        probeErrors.push(`curl ${port}: 非 401（code=${code || '空'}）`)
        continue
      }
      hits.push(port)
      if (body.includes('Connect to this Host')) guiHits.push(port)
      else apiHits.push(port)
    } catch (error) {
      // 1.36.4 去静默吞错；1.36.5 全端口收集（hits=[] 时一并带进 reason），
      // 便于一眼看清是全体超时还是个别端口超时。
      probeErrors.push(`curl ${port}: ${describeExecError(error)}`)
    }
  }
  hits.sort((a, b) => a - b)
  guiHits.sort((a, b) => a - b)
  apiHits.sort((a, b) => a - b)
  const bits = []
  if (fellBack && ports.length > 0) bits.push(`host PID ${pid ?? ''} 无监听端口，已回退全机 LISTENING 甄别`)
  if (probeErrors.length > 0) {
    // 有命中时只留首条防刷屏；hits=[] 时全端口摘要一并带上（总长 ≤600 字符有界）。
    const summary = hits.length === 0 ? probeErrors.join('；') : probeErrors[0]
    const bounded = summary.length > 600 ? `${summary.slice(0, 600)}…（已截断）` : summary
    bits.push(`curl 探测失败（${hits.length === 0 ? '全端口' : '首条'}）：${bounded}`)
  }
  const reason = bits.join('；')
  return { ports, hits, guiHits, apiHits, reason }
}

/** location.json 指路候选（home.js 同款口径，主 ~/.dsh/aiyayi + 副 $DSH_HOME/aiyayi；不 import 避免耦合）。 */
export function pointerCandidates() {
  const candidates = [join(osHomedir(), '.dsh', 'aiyayi', 'location.json')]
  const dshHome = String(process.env.DSH_HOME ?? '').trim()
  if (dshHome !== '') candidates.push(join(dshHome, 'aiyayi', 'location.json'))
  return candidates
}

/**
 * 记忆设备档案默认路径（2026-12-26 补 Windows 链）：AIYAYI_ARCHIVE_PATH env 优先 →
 * location.json 指路（root 字段 → <root>/memories/用户/设备.md）→ 平台写死兜底
 * （win32=F:\阿依娅伊\记忆\…，其余=/sdcard/… Android 现役口径）。路径解析失败落兜底，
 * 绝不抛。
 */
export function resolveDefaultArchivePath() {
  const envPath = String(process.env.AIYAYI_ARCHIVE_PATH ?? '').trim()
  if (envPath !== '') return envPath
  for (const file of pointerCandidates()) {
    try {
      if (!existsSync(file)) continue
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      const root = parsed?.root
      if (typeof root === 'string' && root.trim() !== '') return join(root, 'memories', '用户', '设备.md')
    } catch {
      /* 指路文件坏/字段缺：落下一个候选 */
    }
  }
  return process.platform === 'win32' ? WINDOWS_ARCHIVE_DEFAULT_PATH : DEVICE_ARCHIVE_DEFAULT_PATH
}

/**
 * 引擎端口组合判定（1.27.1-alpha.0 实弹修正后三级）：① webUrl（宿主通过
 * ctx.webApp.getAdvertisedUrl() 现算的真源，或本会话 shell 工具受管子进程注入的
 * DSH_WEB_URL——注意 DSH_WEB_URL 只注入 shell 工具受管子进程，插件宿主进程
 * process.env 里没有它，见 lib/index.js 的 engine_whoami 注入链）→
 * ② 本进程 /proc/self/cmdline 的 --port（引擎主进程自己报自己的端口，
 * doorplate-audit 2026-12-04 坐实）→ ③ Windows host 进程链（2026-12-26：cmdline
 * --port 或 netstat 监听端口 401 甄别，唯一候选才给值、多候选不猜）→
 * ④ 名牌文件链路（1.27.0，保留）。
 * 返回 { port, from, reason }：from = dsh_web_url / cmdline / windows_cmdline /
 * windows_probe / nameplate / none。
 */
export function readEnginePortAuto({ webUrl = '', runtimeUrlPath = RUNTIME_URL_PATH, cmdlineRaw = readSelfCmdlineRaw(), windowsHost, portProbeRunner, shell = false } = {}) {
  const reasons = []
  const fromUrl = readPortFromWebUrl(webUrl)
  if (fromUrl.port) return { port: fromUrl.port, from: 'dsh_web_url', reason: '' }
  if (fromUrl.reason) reasons.push(fromUrl.reason)
  const parsed = parseCmdlineEngine(cmdlineRaw)
  if (parsed.port) return { port: parsed.port, from: 'cmdline', reason: '' }
  // Windows：/proc 不存在（cmdlineRaw 为空）→ host 进程 cmdline → 监听端口 401 甄别。
  // shell 透传：宿主工具执行环境注入 shell:true 时，子进程探测必须走整命令串形态。
  if (process.platform === 'win32' && String(cmdlineRaw ?? '') === '') {
    const host = windowsHost ?? readWindowsHostCmdlineRaw({ shell })
    const parsedWin = parseWindowsHostCmdline(host?.text)
    if (parsedWin.port) return { port: parsedWin.port, from: 'windows_cmdline', reason: '' }
    if (host?.reason) reasons.push(host.reason) // 1.36.4：CIM 失败不再静默
    const probe = readWindowsEnginePortProbe(host?.pid, portProbeRunner ? { runner: portProbeRunner, shell } : { shell })
    // 消歧优先级（2026-12-26 whoami-check 插单）：GUI 特征串（401 body 含「Connect to
    // this Host」）唯一 → 直接给值；GUI 多 → 不猜；无 GUI → 401 全集唯一给值、多不猜。
    if (probe.guiHits.length === 1) return { port: probe.guiHits[0], from: 'windows_probe', reason: probe.reason }
    if (probe.guiHits.length > 1) reasons.push(`Windows 探测到多个 GUI 端口候选（${probe.guiHits.join('、')}），无权威名牌不猜`)
    else if (probe.hits.length === 1) return { port: probe.hits[0], from: 'windows_probe', reason: probe.reason }
    else if (probe.hits.length > 1) reasons.push(`Windows 探测到多个 401 伺服端口候选（${probe.hits.join('、')}），无权威名牌不猜`)
    else reasons.push(`Windows 探测未发现 401 伺服端口${probe.reason ? `（${probe.reason}）` : ''}`)
  }
  const fromPlate = readEnginePort(runtimeUrlPath)
  if (fromPlate.port) return { port: fromPlate.port, from: 'nameplate', reason: '' }
  if (fromPlate.reason) reasons.push(fromPlate.reason)
  return { port: null, from: 'none', reason: reasons.join('；') }
}

/**
 * DSH 版本：$DSH_HOME/env-version.json 的 version 字段。
 * envVersionPath 为空（DSH_HOME 未设）或文件不可得时返回 null——桌面端没有这个
 * 文件是正常情况，如实报"不可得"，不编造。
 */
export function readDshVersion(envVersionPath) {
  try {
    if (!envVersionPath || !existsSync(envVersionPath)) {
      return { version: null, reason: 'env-version.json 不可得（DSH_HOME 未设或引擎没写这个文件）' }
    }
    const parsed = JSON.parse(readFileSync(envVersionPath, 'utf8'))
    const version = parsed?.version
    if (typeof version !== 'string' || version.trim() === '') {
      return { version: null, reason: 'version 字段缺失' }
    }
    return { version: version.trim(), reason: '' }
  } catch (error) {
    return { version: null, reason: `读取失败：${error?.message ?? error}` }
  }
}

/**
 * 从包的 package.json 读 version（1.27.1-alpha.0 新增候选链用）。
 * 文件缺/JSON 坏/version 缺都返回 null（reason 说明缘由），不编造。
 */
export function readPkgVersion(pkgPath) {
  try {
    if (!pkgPath || !existsSync(pkgPath)) return { version: null, reason: `文件不存在：${pkgPath}` }
    const parsed = JSON.parse(readFileSync(pkgPath, 'utf8'))
    const version = parsed?.version
    if (typeof version !== 'string' || version.trim() === '') {
      return { version: null, reason: 'version 字段缺失' }
    }
    return { version: version.trim(), reason: '' }
  } catch (error) {
    return { version: null, reason: `读取失败：${error?.message ?? error}` }
  }
}

/**
 * DSH 版本组合判定（1.27.1-alpha.0 实弹修正后）：候选链——
 * ① $DSH_INSTALL_DIR 自身的 package.json（安装目录指到包根时直接命中，会话子进程现役）
 * ② 从安装目录向上逐级找 package.json（最多 4 级）：安装目录指到包内深处时，
 *    宿主引擎根（如 /opt/dsh2-engine）的 package.json 也能兜到
 * ③ cmdline 提取的引擎目录下的 node_modules/@deepseek-ai/dsh/package.json
 *    （引擎主进程场景：DSH_INSTALL_DIR 不在 env，从 /proc/self/cmdline 的
 *    bin.js 路径提取引擎根，from=cmdline）
 * ④ 落回 $DSH_HOME/env-version.json 的 version（1.27.0 链路，保留）
 * ⑤ Windows host 进程链（2026-12-26）：host cmdline 剥出的引擎根（asar 内 dsh 包，
 *    Electron fs 可读）→ from=windows_engine_pkg；再兜插件装位自身的 package.json
 *    （dsh-aiyayi 版本，引擎版本不可得时的近似口径，from=plugin_pkg——detail 里
 *    如实标注"插件包版本"，绝不冒充引擎版本）。
 * 返回 { version, from, reason }：from = install_pkg / cmdline / env_version /
 * windows_engine_pkg / plugin_pkg / none。
 * 向上只找 package.json、不读别的文件；到根（'/'）即停。
 */
export function readDshVersionAuto({ installDir = '', envVersionPath = '', cmdlineRaw = readSelfCmdlineRaw(), windowsHost } = {}) {
  const reasons = []
  const dir = typeof installDir === 'string' ? installDir.trim() : ''
  if (dir !== '') {
    let current = dir
    for (let hop = 0; hop < 4; hop++) {
      const info = readPkgVersion(join(current, 'package.json'))
      if (info.version) return { version: info.version, from: 'install_pkg', reason: '' }
      const parent = join(current, '..')
      if (parent === current || parent === '/') break
      current = parent
    }
    reasons.push('DSH_INSTALL_DIR 处未读到可用版本')
  }
  // cmdline 引擎目录兜底（引擎主进程现役链路）。
  const parsed = parseCmdlineEngine(cmdlineRaw)
  if (parsed.engineDir) {
    const info = readPkgVersion(join(parsed.engineDir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'))
    if (info.version) return { version: info.version, from: 'cmdline', reason: '' }
    reasons.push('cmdline 引擎目录处未读到 @deepseek-ai/dsh 版本')
  }
  // env-version 名牌（1.27.0 链路）：引擎写的版本文件，可信度高于一切兜底层，先于 Windows 层。
  const envInfo = readDshVersion(envVersionPath)
  if (envInfo.version) return { version: envInfo.version, from: 'env_version', reason: '' }
  reasons.push(envInfo.reason)
  // Windows：/proc 不存在 → host cmdline 剥引擎根（asar 内 dsh 包，Electron fs 可读；
  // 纯 node 进程读不了 asar 时该层自然 miss）→ 再兜插件装位 package.json。
  // 位置在 env_version 之后：env-version.json 是引擎写的名牌（可信度更高），
  // 插件版本兜底只能排它后面——2026-12-26 既有沙盘测试（envVersionPath 注入）实锁此序。
  if (process.platform === 'win32' && String(cmdlineRaw ?? '') === '') {
    const host = windowsHost ?? readWindowsHostCmdlineRaw()
    const parsedWin = parseWindowsHostCmdline(host?.text)
    if (parsedWin.engineRoot) {
      const info = readPkgVersion(join(parsedWin.engineRoot, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'))
      if (info.version) return { version: info.version, from: 'windows_engine_pkg', reason: '' }
      reasons.push('Windows 引擎根处未读到 @deepseek-ai/dsh 版本（asar 内路径在非 Electron 进程读不了）')
    } else {
      reasons.push('Windows host 进程 cmdline 不可得（未发现引擎 host 进程或 powershell 不可用）')
    }
    const pluginInfo = readPkgVersion(join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json'))
    if (pluginInfo.version) return { version: pluginInfo.version, from: 'plugin_pkg', reason: '' }
  }
  return { version: null, from: 'none', reason: reasons.join('；') }
}

/** Android 判定：getprop 可执行文件在不在。 */
export function isAndroidDevice(getpropPath = GETPROP_PATH) {
  try {
    return existsSync(getpropPath)
  } catch {
    return false
  }
}

/** 单个 prop：只认 stdout 的非空值；退出码非 0 / 超时 / 空输出一律 null。 */
function getprop(getpropPath, key) {
  try {
    const out = execFileSync(getpropPath, [key], { timeout: 3000, encoding: 'utf8' })
    const value = String(out ?? '').trim()
    return value === '' ? null : value
  } catch {
    // proot 里 getprop 会往 stderr 打 linker 警告——那不是失败；只有进程失败/超时/空值才算不可得。
    return null
  }
}

/** Android 机型与系统版本（marketname 优先，model 兜底）。 */
export function androidParts(getpropPath = GETPROP_PATH) {
  const model = getprop(getpropPath, 'ro.product.marketname') ?? getprop(getpropPath, 'ro.product.model')
  const release = getprop(getpropPath, 'ro.build.version.release')
  return { model, release }
}

/** PC 机型描述：hostname + 系统类型/版本。 */
export function pcDevice() {
  try {
    const host = osHostname()
    if (host && host.trim() !== '') return `${host.trim()}（${osType()} ${osRelease()}）`
  } catch {
    /* hostname 拿不到时走别名兜底 */
  }
  return null
}

/** 别名词与归一（写法以记忆库既有口径为准：手机 / 单位（机） / 家里（机））。 */
const ALIAS_WORDS = ['单位机', '家里机', '手机', '单位', '家里']
const ALIAS_CANON = { 单位机: '单位', 单位: '单位', 家里机: '家里', 家里: '家里', 手机: '手机' }

/** 锚点邻近窗口里抽别名：离锚点最近的词获胜（平手取长词，"单位机"优先于"单位"）。
 *  取最近而不是最靠前：档案一行并列三台设备时，锚点前方也会出现别家的名字，
 *  只有离锚最近的那个才是描述这台设备的。 */
function aliasInWindow(windowText, anchorAt) {
  let best = null
  for (const word of ALIAS_WORDS) {
    let from = 0
    for (;;) {
      const at = windowText.indexOf(word, from)
      if (at === -1) break
      const distance = Math.abs(at - anchorAt)
      if (!best || distance < best.distance || (distance === best.distance && word.length > best.word.length)) {
        best = { distance, word }
      }
      from = at + 1
    }
  }
  return best ? ALIAS_CANON[best.word] : ''
}

/**
 * 从记忆库用户设备档案动态抽别名（只读，不造第二份配置）。
 * 锚优先级：引擎端口数字 > 机型串 > 机型基础款。命中行取锚点 ±48 字符窗口——
 * 档案一行可能并列三台设备（如"单位机…家里机…手机（Redmi K60 / DSH-Go）"），
 * 整行抓会抓错，锚点邻近的才是目标设备名。
 * 返回 { alias, source }：查不到 alias 为空串（由本体 recall 补），不猜。
 */
export function readAlias(archivePath, { port = null, model = '' } = {}) {
  try {
    if (!existsSync(archivePath)) return { alias: '', source: `档案不存在：${archivePath}` }
    const lines = readFileSync(archivePath, 'utf8').split(/\r?\n/)
    const anchors = []
    if (port) anchors.push({ text: String(port), label: `端口 ${port}` })
    if (model) {
      anchors.push({ text: model, label: `机型 ${model}` })
      // 基础款兜底：市售名去掉 Pro/Plus/Max 尾缀（"Redmi K60 Pro" → "Redmi K60"）。
      const base = model.replace(/\s*(Pro|Plus|Max)(\s*(Max|Plus))?$/i, '').trim()
      if (base && base !== model) anchors.push({ text: base, label: `机型基础款 ${base}` })
    }
    for (const anchor of anchors) {
      for (let i = 0; i < lines.length; i++) {
        const at = lines[i].indexOf(anchor.text)
        if (at === -1) continue
        const windowText = lines[i].slice(Math.max(0, at - 48), at + anchor.text.length + 48)
        // 窗口被截头时（锚点距行首不足 48），锚点在窗口里的相对位置要平移对齐。
        const anchorAt = Math.min(48, at)
        const alias = aliasInWindow(windowText, anchorAt)
        if (alias) return { alias, source: `${archivePath} 第${i + 1}行（锚：${anchor.label}）` }
      }
    }
    return { alias: '', source: '档案里没有与端口/机型同行同段的别名词' }
  } catch (error) {
    return { alias: '', source: `读取失败：${error?.message ?? error}` }
  }
}

/** 本地时间戳（与记忆条目同款口径：YYYY-MM-DD HH:mm:ss）。 */
function localStamp(date) {
  const p = (n) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())} ${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())}`
}

/**
 * 组装 engine_whoami 的返回值。所有字段字符串化（取不到填"不可得"/空串），
 * detail 是给人看的一段话。注入点：runtimeUrlPath / archivePath / getpropPath /
 * envVersionPath / webUrl / installDir / now——单测在沙盘里造场景，绝不碰真实环境。
 * 1.27.1-alpha.0：engine 走 readEnginePortAuto（DSH_WEB_URL 优先、名牌兜底）、
 * dsh 走 readDshVersionAuto（DSH_INSTALL_DIR 候选链优先、env-version 兜底），
 * 返回值新增 engineFrom / dshFrom 来源标记；旧 opts 注入点全部保留。
 */
export function buildWhoami(opts = {}) {
  const now = opts.now instanceof Date ? opts.now : new Date()
  // 1.36.4：宿主通过 DSH_SHELL=1 声明 cmd 整串形态时，缺省 shell 自动推断并透传。
  const shell = opts.shell === true || process.env.DSH_SHELL === '1'
  const runtimeUrlPath = opts.runtimeUrlPath ?? RUNTIME_URL_PATH
  // 2026-12-26：Windows 侧档案路径动态推导（env → location.json 指路 → 平台写死兜底），
  // 不再模块加载期定死 Android 路径（PC 上那份永远不存在）。
  const archivePath = opts.archivePath ?? resolveDefaultArchivePath()
  const getpropPath = opts.getpropPath ?? GETPROP_PATH
  const envVersionPath =
    opts.envVersionPath ?? (process.env.DSH_HOME ? join(process.env.DSH_HOME, 'env-version.json') : '')
  // 1.27.1-alpha.0 注入点：webUrl / installDir 默认取当前环境变量（沙盘测试可覆盖）。
  const webUrl = opts.webUrl ?? (process.env.DSH_WEB_URL ?? '')
  const installDir = opts.installDir ?? (process.env.DSH_INSTALL_DIR ?? '')
  // 1.27.1-alpha.0 实弹修正注入点：cmdlineRaw 默认读本进程 /proc/self/cmdline
  // （引擎主进程场景），测试传模拟值即可覆盖，不必真的有 --port。
  const cmdlineRaw = typeof opts.cmdlineRaw === 'string' ? opts.cmdlineRaw : readSelfCmdlineRaw()
  // 2026-12-26 注入点：Windows host 进程 cmdline（engine 链与 dsh 链共用一次探测，
  // 避免两轮 PowerShell spawn）；非 win32 或 /proc 可读时为 null、零开销。
  const windowsHost =
    opts.windowsHost !== undefined
      ? opts.windowsHost
      : (process.platform === 'win32' && cmdlineRaw === '' ? readWindowsHostCmdlineRaw({ shell }) : null)

  const portInfo = readEnginePortAuto({ webUrl, runtimeUrlPath, cmdlineRaw, windowsHost, portProbeRunner: opts.portProbeRunner, shell })
  const engine = portInfo.port ? String(portInfo.port) : UNKNOWN
  const engineFrom = portInfo.from

  const dshInfo = readDshVersionAuto({ installDir, envVersionPath, cmdlineRaw, windowsHost })
  const dsh = dshInfo.version ?? UNKNOWN
  const dshFrom = dshInfo.from

  const android = isAndroidDevice(getpropPath)
  let deviceRaw = null
  let aliasModel = ''
  let pcHost = ''
  if (android) {
    const parts = androidParts(getpropPath)
    aliasModel = parts.model ?? ''
    if (parts.model && parts.release) deviceRaw = `${parts.model} Android ${parts.release}`
    else if (parts.model) deviceRaw = parts.model
    else if (parts.release) deviceRaw = `Android ${parts.release}`
  } else {
    const desc = pcDevice()
    if (desc) {
      deviceRaw = desc
      pcHost = osHostname()?.trim() ?? ''
    }
  }

  const aliasInfo = readAlias(archivePath, {
    port: portInfo.port,
    model: aliasModel || pcHost,
  })
  const alias = aliasInfo.alias

  // 机型/hostname 取不到时以别名兜底（派活定义如此）；别名也空就"不可得"。
  const device = deviceRaw ?? (alias !== '' ? alias : UNKNOWN)

  const FROM_LABEL = {
    dsh_web_url: 'DSH_WEB_URL',
    cmdline: '本进程 cmdline（--port/引擎目录）',
    windows_cmdline: 'Windows host 进程 cmdline（--port）',
    windows_probe: 'Windows 监听端口 401 甄别（唯一候选）',
    nameplate: '名牌 runtime-url.json',
    install_pkg: 'DSH_INSTALL_DIR 的 package.json',
    windows_engine_pkg: 'Windows host cmdline 引擎根的 @deepseek-ai/dsh 包',
    // 近似口径：引擎版本不可得时用 dsh-aiyayi 插件自己的版本号顶位（李浩 2026-12-26 定），
    // detail 里如实标注"插件包版本"，不冒充引擎版本。
    plugin_pkg: '插件装位 package.json（dsh-aiyayi 版本；引擎版本不可得时的近似口径）',
    env_version: 'DSH_HOME/env-version.json',
    none: '无',
  }
  const lines = [`门牌号（${localStamp(now)}）：`]
  lines.push(
    `engine：${engine}（来源：${FROM_LABEL[engineFrom] ?? engineFrom}）${portInfo.port ? '' : `（${portInfo.reason}）`}`,
  )
  lines.push(
    `dsh：${dsh}（来源：${FROM_LABEL[dshFrom] ?? dshFrom}）${dshInfo.version ? '' : `（${dshInfo.reason}）`}`,
  )
  lines.push(
    `device：${device}${deviceRaw ? '' : alias !== '' ? '（机型/hostname 均不可得，以别名兜底）' : '（机型/hostname 均不可得）'}`,
  )
  lines.push(
    alias !== ''
      ? `alias：${alias}（来源：${aliasInfo.source}）`
      : `alias：（空——记忆库没查到，用 recall 查用户/设备档案补。${aliasInfo.source}）`,
  )
  // 1.38.2 档案防单点告警：alias 断供时显式给 aliasWarn，不再静默退化。
  const aliasWarn = alias !== '' ? '' : `档案锚断供（${aliasInfo.source}）——设备标记已退化为稳定 ID/全机名，请用 recall 查「用户/设备」档案补别名`

  return {
    engine,
    dsh,
    device,
    alias,
    ts: localStamp(now),
    engineFrom,
    dshFrom,
    aliasWarn,
    detail: lines.join('\n'),
  }
}
