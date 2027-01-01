/**
 * aiyayi-tts-check — 新会话首轮静默探活晓晓 edge-tts 桥，挂了自动拉起（自愈）。
 *
 * 背景（2026-11-27）：手机 DSH-Go（proot）里晓晓桥每次 DSH 重启必挂，
 * setsid 也扛不住——三次断档全与重启同期。现成保底工具 tts_keepalive.js
 * 能探活+拉起+验证，但要人手动调。这层把它接到"新会话首轮"，静默自愈。
 *
 * 设计约束（逐条对齐需求）：
 * 1. **每次新会话都探、不缓存 TTL**：桥重启必挂，缓存只会误事；探活是只读
 *    /health 请求，无害。按 sessionId 在内存里 gate（同一会话只探一次），
 *    新会话=新 id=必探。进程重启内存 Set 清空，正好对上"重启后要重探"。
 * 2. **只提一次/会话**：notifiedSessions（内存）+ tts.json 的 notifiedAt 落盘双记。
 *    磁盘记录是审计与跨进程"这次自愈已报过"的判据（healReportedAt）；
 *    真正的每会话闸门是内存 Set——不能拿磁盘 notifiedSession 跨重启压住探活，
 *    那恰好会在最该重探的重启后把自愈憋回去。
 * 3. **绝不拖住对话**：apply 期 warmTtsProbe 不 await 地预热/自愈；首轮
 *    await 有限预算（AWAIT_BUDGET_MS），预算内没结果这轮静默，结果由预热落盘。
 *    全程 try/catch + 失败只返回空串，绝不影响对话。
 * 4. **幂等**：/health=ok 只报状态、零输出，绝不拉起/杀进程；只有探不到才走
 *    拉起分支。linux 拉起复用 tts_keepalive.js 默认幂等自愈（它内部再探活→
 *    setsid 拉起→/health + /tts mp3 头验证）；win32 走 WMI 无窗拉起，同样幂等。
 * 5. **平台分岔**（1.25.3 补全 win32）：手机 proot（linux + keepalive 脚本可达）
 *    走 tts_keepalive.js；桌面 Windows 读 HKCU Run 键 EdgeTTSBridge 里设好的
 *    pythonw + 桥脚本路径，用 WMI Win32_Process.Create 脱 DSH 作业树拉起，
 *    再复探 /health 验活。两条路都是"桥活着零动作"。其他平台跳过。
 *    路径一律运行时从注册表读，不在包里写死任何本机绝对路径。
 *
 * 范式来源：lib/pwsh-check.js（spawn/超时/单飞/状态落盘/系统提示注入、
 * detectPwshVersion 的 pwsh→绝对路径→powershell.exe 5.1 降级链）、
 * lib/presence.js 的 [闹钟·异常]（新会话首轮注入）。
 *
 * 1.25.5（2026-12-01）：探活从 spawn 'curl' 改为 node 原生 http.get。
 *   proot（手机 3090 侧）没装 curl，spawn 'curl' 必 ENOENT → 永远判挂 →
 *   每次都白拉一轮 tts_keepalive（假警报根因，3090 侧实测坐实）。
 *   node 原生 http 不依赖任何外部命令，判活口径不变：HTTP 200 且响应体
 *   表示活着。与记忆根 toolbox/tts_keepalive.js 同款修复（坑4）。
 *
 * 1.31.0（2026-12-13）TTS 全链自足：npm 装插件 = 完整能力交付，不假设宿主壳。
 *   - 缺 edge_tts 包：自动 `pip install edge-tts==7.4.2`（版本钉死）；pypi 网络
 *     不可达必须报清原因，绝不静默。装完重探 import 才算过。
 *   - 缺桥脚本：从插件包 assets/edge_tts_server_stream.py（随包正本）释放到
 *     运行时探测到的桥目录（拷完字节对账，防半截文件）。
 *   - 路径全部运行时探测、不写死本机路径：DSH_HOME=env 优先，缺了 ~/.dsh /
 *     ~/.dsh-launch 都试；桥目录三级探测（现有脚本位置优先 > $DSH_HOME 同级
 *     workspace/ > ~/.dsh-launch/workspace/）；python3 绝对路径候选 + PATH 兜底。
 *   - 拉起幂等语义不变（桥活着零动作）；keepalive 工具在位仍走它（现状口径），
 *     不在位（官方壳裸装机）直接 setsid nohup 拉起——不再依赖记忆根 toolbox。
 *   - linux 侧从"keepalive 在位才管"改为恒为目标平台：自足之后没有"管不了"。
 */
import { spawn } from 'node:child_process'
import http from 'node:http'
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveRoot, ttsFile } from './home.js'
import { decodeOutput, detectPwshVersion } from './pwsh-check.js'

/** 桥地址（与 tts_keepalive.js 同一口径：唯一权威 = /health 返回 200 且体表示活着）。 */
export const TTS_HEALTH_URL = 'http://127.0.0.1:52123/health'

/** 探活超时：node 原生 http.get 的预算（1.25.5 起，对齐 tts_keepalive.js 的 1500ms）。 */
export const PROBE_TIMEOUT_MS = 1500
/** 拉起子进程（tts_keepalive.js 内含 1.5s sleep + /tts 5s 验证）超时。 */
export const HEAL_TIMEOUT_MS = 15000
/** 首轮为探活/自愈最多等多久（比拉起超时短得多；预热期已先行自愈）。 */
export const AWAIT_BUDGET_MS = 1800

/** 状态文件版本。 */
const STATE_VERSION = 1

/** 提示文案：让 agent 用自己口吻转述，不写成报错。 */
export const TTS_HEALED_TIP =
  '💡 顺口一提：晓晓的桥刚才在启动时掉了，我已经自己拉起来、验过能出声了。不用做什么，知道就行。'
export const TTS_FAILED_TIP =
  '⚠️ 晓晓的桥没起来：/health 探不到，自动拉起也失败了。他要听声音的话，可以手动跑一下 tts_keepalive，或者让我再试一次。'

/**
 * 1.31.0 四型文案：自愈成功时把"这次自动补了什么"（缺包 pip 装 / 缺脚本释放）
 * 拼进提示——agent 知道桥为什么曾经不在，就知道下次是自足的不用喊人。
 * detail 里没有对应痕迹（普通桥掉了）就原样返回基础文案。
 */
export function ttsHealedTip(detail) {
  const d = typeof detail === 'string' ? detail : ''
  const extras = []
  if (/pip 补包成功|装好/.test(d)) extras.push('缺的 edge_tts 包已自动 pip 装好')
  if (/桥脚本已释放/.test(d)) extras.push('缺的桥脚本已从插件包释放到位')
  return extras.length > 0 ? `${TTS_HEALED_TIP}（这次${extras.join('，')}）` : TTS_HEALED_TIP
}

/** 1.31.0：拉起失败文案带原因（诊断 detail 截断 200 字），拿不到原因就原样。 */
export function ttsFailedTip(detail) {
  const d = typeof detail === 'string' ? detail.trim() : ''
  if (!d) return TTS_FAILED_TIP
  const base = TTS_FAILED_TIP.replace(/。$/, '')
  return `${base}。原因：${d.slice(0, 200)}`
}

/* ------------------------------------------------------------------ *
 * 1.31.0 全链自足：常量与路径探测（全部运行时探测，不写死本机路径）
 * ------------------------------------------------------------------ */

/** pip 装包钉死的版本（K60 现役版本；升版本=改这里+跑缺包分支回归）。 */
export const PIP_PIN_VERSION = '7.4.2'
/** 插件包内桥脚本正本（随包分发，官方壳裸装机也有完整能力）。 */
export const ASSET_SCRIPT_NAME = 'edge_tts_server_stream.py'
/** 运行时桥脚本名（与现役部署位同名，launcher bootstrap / keepalive 都认它）。 */
export const BRIDGE_SCRIPT_NAME = ASSET_SCRIPT_NAME
/** python3 绝对路径候选（按序探测，PATH 兜底最后）。 */
export const PYTHON_CANDIDATES = ['/usr/local/bin/python3', '/usr/bin/python3']

/** 本插件包的根目录（lib/tts-check.js → 包根）。 */
export function pluginRoot() {
  try {
    return resolve(dirname(fileURLToPath(import.meta.url)), '..')
  } catch {
    return null
  }
}

/** 包内桥脚本正本绝对路径；包不完整（null/注入路径不存在）时返回 null。 */
export function assetScriptPath(opts = {}) {
  if (typeof opts.assetScriptPath === 'string') {
    return existsSync(opts.assetScriptPath) ? opts.assetScriptPath : null
  }
  const root = pluginRoot()
  if (!root) return null
  const p = join(root, 'assets', ASSET_SCRIPT_NAME)
  return existsSync(p) ? p : null
}

/**
 * DSH_HOME 运行时探测：env 优先，缺了把 ~/.dsh / ~/.dsh-launch 都试，
 * 存在性作为判据（目录在就认）。都摸不到时返回 env/null 口径让上层报清原因。
 */
export function detectDshHome(opts = {}) {
  if (typeof opts.dshHome === 'string' && opts.dshHome.length > 0) return opts.dshHome
  const env = process.env.DSH_HOME
  if (typeof env === 'string' && env.length > 0 && existsSync(env)) return env
  const home = opts.osHome ?? process.env.HOME
  if (typeof home !== 'string' || home.length === 0) {
    return typeof env === 'string' && env.length > 0 ? env : null
  }
  for (const cand of [join(home, '.dsh'), join(home, '.dsh-launch')]) {
    if (existsSync(cand)) return cand
  }
  return typeof env === 'string' && env.length > 0 ? env : null
}

/**
 * 桥目录三级探测（1.31.0）：
 * ① 现有脚本位置优先——现役脚本在哪，就认哪（不搬家，零扰动）；
 * ② $DSH_HOME 同级 workspace/（K60 现役形：/root/workspace/）；
 * ③ ~/.dsh-launch/workspace/（本机名对齐的 workspace）。
 * 返回 {dir, scriptPath, source}；scriptPath=null 表示三级全空（缺脚本待释放）。
 */
export function detectBridgeDir(opts = {}) {
  const home = opts.osHome ?? process.env.HOME
  const dshHome = detectDshHome(opts)
  // ① 现有脚本位置优先：把各候选目录都查一遍，谁有脚本谁赢。
  const probeDirs = []
  if (typeof opts.bridgeDir === 'string' && opts.bridgeDir.length > 0) probeDirs.push(opts.bridgeDir)
  if (dshHome) probeDirs.push(join(dirname(dshHome), 'workspace'))
  if (dshHome) probeDirs.push(join(dshHome, 'workspace'))
  if (typeof home === 'string' && home.length > 0) {
    probeDirs.push(join(home, 'workspace'))
    probeDirs.push(join(home, '.dsh-launch', 'workspace'))
  }
  for (const dir of probeDirs) {
    const scriptPath = join(dir, BRIDGE_SCRIPT_NAME)
    if (existsSync(scriptPath)) return { dir, scriptPath, source: 'existing' }
  }
  // ②③ 全空 → 落点按优先级挑一个目标目录（probeDirs[0] = 显式 bridgeDir 优先，
  // 其次 dshHome 同级 workspace）。目录本身不存在没关系：释放时 mkdirSync recursive 补建。
  if (probeDirs.length > 0) return { dir: probeDirs[0], scriptPath: null, source: 'release-target' }
  return { dir: null, scriptPath: null, source: 'no-target' }
}

/** python3 可执行解析：绝对路径候选按序探测存在性，最后 PATH 兜底（spawn 自己找）。 */
export function resolvePython3(opts = {}) {
  if (typeof opts.python3 === 'string' && opts.python3.length > 0) return opts.python3
  const candidates = Array.isArray(opts.pythonCandidates) && opts.pythonCandidates.length > 0
    ? opts.pythonCandidates
    : PYTHON_CANDIDATES
  for (const cand of candidates) {
    if (existsSync(cand)) return cand
  }
  return 'python3'
}

/* ------------------------------------------------------------------ *
 * 状态落盘（tts.json，与 updates.json / pwsh.json 同目录同风格）
 * ------------------------------------------------------------------ */

function emptyState() {
  return {
    version: STATE_VERSION,
    checkedAt: null,
    lastResult: null, // alive | down | healed | failed | skip
    lastAction: null, // none | heal-launched | heal-failed
    detail: null,
    healReportedAt: null, // 这次自愈事件已报过一次（新一次自愈会清空）
    notifiedAt: null,
    notifiedSession: null,
  }
}

function toIso(now) {
  return new Date(now).toISOString()
}

/** 读状态。文件不在/坏了/旧格式 → 空状态。 */
export function readTtsState(opts = {}) {
  try {
    const file = typeof opts.stateFile === 'string' ? opts.stateFile : ttsFile()
    if (!file || !existsSync(file)) return emptyState()
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (!Number.isFinite(parsed?.version) || Number(parsed.version) < STATE_VERSION) return emptyState()
    const s = (k) => (typeof parsed?.[k] === 'string' ? parsed[k] : null)
    return {
      version: STATE_VERSION,
      checkedAt: s('checkedAt'),
      lastResult: s('lastResult'),
      lastAction: s('lastAction'),
      detail: s('detail'),
      healReportedAt: s('healReportedAt'),
      notifiedAt: s('notifiedAt'),
      notifiedSession: s('notifiedSession'),
    }
  } catch {
    return emptyState()
  }
}

/** 写状态。目录缺就补建；写不进去只当没记，不影响对话。@returns {boolean} */
export function writeTtsState(state, opts = {}) {
  try {
    const file = typeof opts.stateFile === 'string' ? opts.stateFile : ttsFile()
    if (!file) return false
    const resolved = resolveRoot()
    if (!resolved.reachable && typeof opts.stateFile !== 'string') return false
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, `${JSON.stringify({ ...state, version: STATE_VERSION }, null, 2)}\n`, 'utf8')
    return true
  } catch {
    return false
  }
}

/* ------------------------------------------------------------------ *
 * 子进程执行：一律走 spawnImpl（单测注入假 spawn），照 pwsh-check 的形态。
 * ------------------------------------------------------------------ */

function runCommand(spawnImpl, command, args, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false
    let timer = null
    let child = null
    const finish = (r) => {
      if (settled) return
      settled = true
      if (timer !== null) clearTimeout(timer)
      resolve(r)
    }
    try {
      // 与 pwsh-check 一致：不设 shell/cwd/env，stdio 三管，走 PATH。
      child = spawnImpl(command, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (e) {
      finish({ status: 'spawn-threw', exitCode: null, stdout: '', stdoutBuf: Buffer.alloc(0), stderr: '', detail: String(e?.code ?? e?.message ?? e) })
      return
    }
    const out = []
    const err = []
    timer = setTimeout(() => {
      try { child?.kill?.() } catch { /* 掐不掉就算了 */ }
      finish({
        status: 'timeout',
        exitCode: null,
        stdout: Buffer.concat(out).toString(),
        stdoutBuf: Buffer.concat(out),
        stderr: Buffer.concat(err).toString(),
        detail: `${timeoutMs}ms`,
      })
    }, timeoutMs)
    child?.on?.('error', (e) =>
      finish({
        status: 'error',
        exitCode: null,
        stdout: '',
        stdoutBuf: Buffer.alloc(0),
        stderr: '',
        detail: String(e?.code ?? e?.message ?? e),
      }),
    )
    child?.stdout?.on?.('data', (c) => out.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c))))
    child?.stderr?.on?.('data', (c) => err.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c))))
    child?.on?.('close', (code) =>
      finish({
        status: 'closed',
        exitCode: code,
        stdout: Buffer.concat(out).toString(),
        stdoutBuf: Buffer.concat(out),
        stderr: Buffer.concat(err).toString(),
      }),
    )
  })
}

/**
 * /health 响应体是否表示"桥活着"。两种在役口径都要认（1.25.3）：
 * - 手机 proot 脚本（随包 skills/tts-setup/scripts）回纯文本 `ok`；
 * - 桌面自有工具区的桥脚本回 JSON `{"ok":true,"engine":...,"port":...}`。
 * 只认纯文本 `ok` 会把健康的桌面桥误判成挂了、白白走一次 WMI 拉起。
 */
export function healthBodyIsAlive(body) {
  const text = String(body ?? '').trim()
  if (text === 'ok') return true
  try {
    const parsed = JSON.parse(text)
    return parsed?.ok === true
  } catch {
    return false
  }
}

/**
 * 探活（1.25.5）：node 原生 http.get 打 /health，不依赖任何外部命令——
 * proot 里没有 curl，旧 spawn 'curl' 必 ENOENT，把活桥误判成挂了。
 * 唯一权威 = HTTP 200 且响应体表示活着（纯文本 ok 或 JSON ok:true）。
 * 只读，绝不杀/拉。
 *
 * @param {object} [opts]
 * @param {Function} [opts.healthProbe] 单测注入假探针（async () => {alive, body}）；
 *   不传走真探针。probeTimeoutMs 等其余 opts 原样传给 httpProbe。
 */
export async function probeBridge(opts = {}) {
  if (typeof opts.healthProbe === 'function') return opts.healthProbe()
  return httpProbe(opts)
}

/** node 原生 http 探活。返回 {alive, body, statusCode, err}。healthUrl 可覆盖（单测用）。 */
export function httpProbe(opts = {}) {
  const timeoutMs = Number.isFinite(opts.probeTimeoutMs) ? opts.probeTimeoutMs : PROBE_TIMEOUT_MS
  const url = typeof opts.healthUrl === 'string' && opts.healthUrl.length > 0 ? opts.healthUrl : TTS_HEALTH_URL
  return new Promise((resolve) => {
    let settled = false
    const done = (r) => { if (settled) return; settled = true; resolve(r) }
    let req = null
    try {
      req = http.get(url, { timeout: timeoutMs }, (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c))))
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8').trim()
          const alive = res.statusCode === 200 && healthBodyIsAlive(body)
          done({
            alive,
            body,
            statusCode: res.statusCode,
            err: alive ? '' : (res.statusCode === 200 ? `body=${JSON.stringify(body)}` : `HTTP ${res.statusCode}`),
          })
        })
        res.on('error', (e) => done({ alive: false, body: '', statusCode: null, err: String(e?.message ?? e) }))
      })
    } catch (e) {
      done({ alive: false, body: '', statusCode: null, err: String(e?.code ?? e?.message ?? e) })
      return
    }
    req.on('error', (e) => done({ alive: false, body: '', statusCode: null, err: String(e?.code ?? e?.message ?? e) }))
    req.on('timeout', () => {
      try { req.destroy() } catch { /* 掐不掉就算了 */ }
      done({ alive: false, body: '', statusCode: null, err: `health 请求超时(${timeoutMs}ms)` })
    })
  })
}

/**
 * 判断当前平台是否本插件负责自愈的桥。
 * - linux（1.31.0 起）：**恒为目标平台**——npm 装插件 = 完整能力交付（缺包自己
 *   pip 装、缺脚本自己释放、keepalive 工具不在位就直拉），不再依赖记忆根
 *   toolbox 才能管。keepalive 在位仍优先走它（现状口径，行为零变化）。
 * - win32：桌面端，始终目标——实际拉起靠 HKCU Run 键登记的桥命令；
 *   没配过自启键（用户没架过晓晓桥）时后面会干净地 failed/skip，
 *   但绝不能因为"没键"就把已活的桥也跳过：/health 探活先走，活着零动作。
 * - 其他平台跳过。
 */
export function ttsTargetPlatform(opts = {}) {
  const platform = opts.platform ?? process.platform
  // stateFile 形如 <root>/tts.json，其 dirname 就是 root；生产走 resolveRoot().root。
  const root = typeof opts.stateFile === 'string' ? dirname(opts.stateFile) : resolveRoot().root
  if (platform === 'win32') return { target: true, platform }
  if (platform !== 'linux') return { target: false, platform, reason: 'unsupported-platform' }
  const keepalive = opts.keepalivePath ?? join(root, 'toolbox', 'tts_keepalive.js')
  const haveKeepalive = existsSync(keepalive)
  return { target: true, platform, keepalive: haveKeepalive ? keepalive : null }
}

/* ------------------------------------------------------------------ *
 * 1.31.0 全链自足：缺包 pip 装 / 缺脚本释放 / linux 直拉（setsid nohup）
 * ------------------------------------------------------------------ */

/**
 * 探测 python 环境里 edge_tts 包在不在、版本对不对。不抛错。
 * @returns {Promise<{present:boolean, version?:string, detail?:string}>}
 *   present=true 表示包在且 import 得动（版本不钉，桥脚本自己适配 7.x API）。
 */
export async function checkPythonPackage(opts = {}) {
  const py = resolvePython3(opts)
  const spawnImpl = typeof opts.spawnImpl === 'function' ? opts.spawnImpl : spawn
  const r = await runCommand(spawnImpl, py, ['-c', 'import edge_tts; print(getattr(edge_tts, "__version__", "unknown"))'], opts.checkTimeoutMs ?? 8000)
  if (r.status === 'closed' && r.exitCode === 0) {
    const version = (r.stdout || '').trim()
    return { present: true, version: version || 'unknown' }
  }
  const detail = r.status === 'timeout'
    ? `import 超时(${r.detail})`
    : `import 失败 exit=${r.exitCode} ${String(r.stderr || '').trim().slice(0, 200)}`
  return { present: false, detail }
}

/**
 * 缺包自愈：pip install edge-tts==<钉版>（pypi 网络不可达要报清，绝不静默）。
 * 装完重探 import 才算过。不动系统已有包——只有确认缺包才走到这。
 * @returns {Promise<{ok:boolean, phase:'install'|'recheck', detail:string}>}
 */
export async function healPythonPackage(opts = {}) {
  const py = resolvePython3(opts)
  const spawnImpl = typeof opts.spawnImpl === 'function' ? opts.spawnImpl : spawn
  const moduleArgs = ['-m', 'pip', 'install', `edge-tts==${opts.pipVersion ?? PIP_PIN_VERSION}`]
  // 优先 `python3 -m pip`（装进同一解释器的环境）；pip3 可执行不存在也走得通。
  const r = await runCommand(spawnImpl, py, moduleArgs, opts.pipTimeoutMs ?? 120000)
  if (!(r.status === 'closed' && r.exitCode === 0)) {
    const netHint = /network|connection|timed out|unreachable|resolve|proxy|SSL|ReadTimeout/i.test(`${r.stdout}\n${r.stderr}`)
      ? '（pypi 网络不可达：本机到 pypi.org 的连接失败，别静默——需要网络或镜像源后重试）'
      : ''
    return {
      ok: false,
      phase: 'install',
      detail: `pip install 失败 exit=${r.exitCode} ${String(r.stderr || r.stdout || '').trim().slice(0, 300)} ${netHint}`.trim(),
    }
  }
  const recheck = await checkPythonPackage(opts)
  if (!recheck.present) {
    return { ok: false, phase: 'recheck', detail: `pip install 退出 0 但重探 import 仍失败：${recheck.detail ?? ''}` }
  }
  return { ok: true, phase: 'recheck', detail: `edge_tts ${recheck.version} 装好（pip install edge-tts==${opts.pipVersion ?? PIP_PIN_VERSION}）` }
}

/**
 * 缺脚本自愈：从插件包 assets/ 释放桥脚本到运行时探测到的桥目录。
 * 拷完字节对账（sha256），防半截文件/半截盘（sdcard fuse）。
 * @returns {Promise<{ok:boolean, scriptPath?:string, detail:string}>}
 */
export async function releaseBridgeScript(opts = {}) {
  const src = assetScriptPath(opts)
  if (!src) return { ok: false, detail: `包内正本缺失：assets/${ASSET_SCRIPT_NAME} 不在（npm 包不完整？）` }
  const target = detectBridgeDir(opts)
  // 脚本已在位（哪怕在别的候选目录）→ 绝不覆盖，幂等返回。释放只发生在"真缺"时，
  // 且只写探测到的释放落点——这个不覆盖是 2026-12-13 差点拿夹具盖掉 K60 现役脚本
  // 的教训换来的（详见 test/tts-check-linux.test.mjs 头注）。
  if (target.scriptPath) return { ok: true, scriptPath: target.scriptPath, detail: `脚本已在位 ${target.scriptPath}（无需释放）` }
  if (!target.dir) return { ok: false, detail: '桥目录三级探测全空（DSH_HOME/HOME 都拿不到），释放无落点' }
  try {
    mkdirSync(target.dir, { recursive: true })
    const dst = join(target.dir, BRIDGE_SCRIPT_NAME)
    copyFileSync(src, dst)
    try { chmodSync(dst, 0o755) } catch { /* best-effort：读得动就能被 python3 直接跑 */ }
    const want = createHash('sha256').update(readFileSync(src)).digest('hex')
    const got = createHash('sha256').update(readFileSync(dst)).digest('hex')
    if (want !== got) {
      return { ok: false, detail: `释放后字节对账不一致 src=${want.slice(0, 12)} dst=${got.slice(0, 12)}（半截文件？）` }
    }
    return { ok: true, scriptPath: dst, detail: `桥脚本已从插件包释放到 ${dst}` }
  } catch (e) {
    return { ok: false, detail: `释放桥脚本失败：${String(e?.code ?? e?.message ?? e)}` }
  }
}

/** 缺脚本→释放，释放好了重探位置。释放不动=false。 */
async function ensureBridgeScript(opts = {}) {
  const spot = detectBridgeDir(opts)
  if (spot.scriptPath) return { ok: true, scriptPath: spot.scriptPath, detail: `现役脚本在位 ${spot.scriptPath}` }
  const released = await releaseBridgeScript(opts)
  if (!released.ok) return released
  const recheck = detectBridgeDir(opts)
  if (!recheck.scriptPath) return { ok: false, detail: `释放后重探仍找不到脚本：${released.detail}` }
  return { ok: true, scriptPath: recheck.scriptPath, detail: released.detail }
}

/**
 * linux 直拉（1.31.0 新路）：keepalive 工具不在位（官方壳裸装机）时的自拉，
 * setsid nohup 脱 DSH 进程树；之后每秒复探 /health，最多等 winHealWaitMs 同款预算。
 * 单实例守卫在桥脚本自身，重复拉起无害。
 * @returns {Promise<{ok:boolean, detail:string}>}
 */
export async function healLinuxBridgeDirect(opts = {}) {
  const spawnImpl = typeof opts.spawnImpl === 'function' ? opts.spawnImpl : spawn
  const script = await ensureBridgeScript(opts)
  if (!script.ok) return { ok: false, detail: `缺脚本未解决：${script.detail}` }
  const scriptPath = script.scriptPath
  const outLog = `${scriptPath.replace(/\.py$/, '')}.out`
  const py = resolvePython3(opts)
  try {
    const child = spawnImpl('setsid', ['nohup', py, scriptPath, `>${outLog}`, '2>&1', '<', '/dev/null'], {
      windowsHide: true,
      stdio: 'ignore',
      detached: false, // setsid 已脱树；这里不 detach，免得 node 守着僵尸
      shell: true, // 重定向是 shell 语义（保持与 keepalive 现役命令同形）
    })
    // unhandled 'error' 会让引擎整个炸掉——吞掉，成败交给下面的 /health 轮询判。
    child?.on?.('error', () => {})
    child?.unref?.()
  } catch (e) {
    return { ok: false, detail: `setsid 拉起抛错：${String(e?.code ?? e?.message ?? e)}` }
  }
  const deadline = Date.now() + (Number.isFinite(opts.healWaitMs) ? opts.healWaitMs : WIN_HEAL_WAIT_MS)
  const gapMs = Number.isFinite(opts.probeGapMs) ? Math.max(10, opts.probeGapMs) : 1000
  do {
    const p = await probeBridge({ ...opts, spawnImpl })
    if (p.alive) return { ok: true, detail: `setsid 直拉成功 ${scriptPath}；/health=ok` }
    await new Promise((r2) => setTimeout(r2, gapMs))
  } while (Date.now() < deadline)
  const p3 = await probeBridge({ ...opts, spawnImpl })
  return { ok: false, detail: `setsid 拉起后 /health 仍不通（${p3.err || p3.body || '无响应'}）` }
}



/** PowerShell 探测/单命令执行的子进程预算；WMI 那条要给足时间。 */
export const WIN_PS_TIMEOUT_MS = 12000
/** WMI Create 之后再探活最多等这么久（桥脚本自身有单实例守卫+启动耗时）。 */
export const WIN_HEAL_WAIT_MS = 15000

/**
 * PowerShell 单命令执行（不抛错）。用 detectPwshVersion 探测到的可执行命令，
 * 输出按 pwsh-check 的 BOM/UTF-16/GBK 口径解码——powershell.exe 5.1 在中文
 * Windows 下按控制台代码页写管道，直接 String(chunk) 会乱码。
 */
function runPowerShell(spawnImpl, pwshCommand, command, timeoutMs) {
  const args = ['-NoProfile', '-Command', command]
  return runCommand(spawnImpl, pwshCommand, args, timeoutMs).then((r) => ({
    ...r,
    stdoutText: decodeOutput(r.stdoutBuf ?? Buffer.from(r.stdout ?? '', 'utf8')).trim(),
  }))
}

/**
 * detectPwshVersion 的 `via` 在 PATH 命中时是标签 'path'、不是命令名——
 * 直接拿去 spawn 会 ENOENT。这里按 source 还原真正可执行的命令：
 * pwsh(PATH)→'pwsh'；pwsh-path→绝对路径；windows-powershell→'powershell.exe'。
 */
function pwshCommandOf(detected) {
  if (detected.source === 'pwsh') return 'pwsh'
  return detected.via
}

/**
 * 读 HKCU Run 键 EdgeTTSBridge 的 command 字符串。它就是架桥时装上的
 * '"<pythonw.exe>" "<工具区>\edge_tts_server.py"'——运行时读注册表，
 * 不在包里写死任何本机路径（1.24.0 的旧 TODO 里那个写死的本机路径绝不能抄进代码）。
 * 名字可通过 opts.winRunName 覆盖（单测/其他安装口径）。
 */
export async function readWinBridgeCommand(opts = {}) {
  const spawnImpl = typeof opts.spawnImpl === 'function' ? opts.spawnImpl : spawn
  const detected = opts.pwshDetection ?? await detectPwshVersion({
    ...opts,
    spawnImpl,
    platform: 'win32',
    timeoutMs: opts.winPsTimeoutMs ?? WIN_PS_TIMEOUT_MS,
  })
  if (detected.status !== 'ok') {
    return { command: null, detail: `powershell unavailable: ${detected.status} ${detected.detail ?? ''}`.trim(), source: detected.source }
  }
  const name = typeof opts.winRunName === 'string' && opts.winRunName.length > 0 ? opts.winRunName : 'EdgeTTSBridge'
  const escaped = name.replace(/'/g, "''")
  const ps = `$v=(Get-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -Name '${escaped}' -ErrorAction SilentlyContinue).'${escaped}'; if ($v) { Write-Output $v }`
  const r = await runPowerShell(spawnImpl, pwshCommandOf(detected), ps, opts.winPsTimeoutMs ?? WIN_PS_TIMEOUT_MS)
  const command = r.status === 'closed' && r.exitCode === 0 ? r.stdoutText : ''
  return {
    command: command || null,
    // 复用这次探测到的可执行命令，下面的 WMI 不必再探一遍版本（省一次 pwsh 启动）。
    pwshCommand: pwshCommandOf(detected),
    detail: command ? null : (r.status === 'closed' ? 'EdgeTTSBridge Run value missing' : `${r.status} ${r.detail ?? ''}`.trim()),
    source: detected.source,
  }
}

/**
 * win32 自愈：HKCU Run 键里取桥命令 → WMI Win32_Process.Create 无窗拉起
 * （父链挂 WmiPrvSE，脱 DSH 作业树，DSH 重启杀不到）→ 每 1s 复探 /health，
 * 最多 WIN_HEAL_WAIT_MS。桥脚本自带单实例守卫，重复拉起无害（幂等）。
 */
export async function healWinBridge(opts = {}) {
  const spawnImpl = typeof opts.spawnImpl === 'function' ? opts.spawnImpl : spawn
  // 一次探测复用于读键 + WMI 两条命令，省掉第二次 pwsh 启动开销。
  const detected = opts.pwshDetection ?? await detectPwshVersion({
    ...opts,
    spawnImpl,
    platform: 'win32',
    timeoutMs: opts.winPsTimeoutMs ?? WIN_PS_TIMEOUT_MS,
  })
  const cmdInfo = await readWinBridgeCommand({ ...opts, spawnImpl, pwshDetection: detected })
  if (!cmdInfo.command) return { ok: false, detail: `no bridge command: ${cmdInfo.detail ?? 'unknown'}` }

  // WMI 的 CommandLine 用单引号 PowerShell 字符串包住，内部的单引号翻倍。
  const escaped = cmdInfo.command.replace(/'/g, "''")
  const ps = "$r=Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine='" + escaped + "'}; \"$($r.ReturnValue),$($r.ProcessId)\""
  const r = await runPowerShell(spawnImpl, cmdInfo.pwshCommand, ps, opts.winPsTimeoutMs ?? WIN_PS_TIMEOUT_MS)
  const parts = r.stdoutText.split(',')
  const created = r.status === 'closed' && r.exitCode === 0 && parts.length === 2 && parts[0] === '0' && /^\d+$/.test(parts[1])
  if (!created) {
    return { ok: false, detail: `WMI Create failed: ${r.status} ${r.detail ?? ''} ${r.stdoutText}`.trim() }
  }
  const pid = Number(parts[1])

  const deadline = Date.now() + (Number.isFinite(opts.winHealWaitMs) ? opts.winHealWaitMs : WIN_HEAL_WAIT_MS)
  let last = ''
  do {
    const p = await probeBridge({ ...opts, spawnImpl })
    if (p.alive) return { ok: true, pid, detail: `WMI started pid ${pid}; /health=ok` }
    last = p.body || '(empty)'
    await new Promise((resolve) => setTimeout(resolve, 1000))
  } while (Date.now() < deadline)
  return { ok: false, pid, detail: `WMI started pid ${pid} but /health never ok (${last})` }
}

/**
 * 探活 + 挂了就自愈的引擎。桥活 → 零动作；桥挂 → 按平台拉起，再复探 /health 确认。
 * 不抛错。linux 走 tts_keepalive.js（setsid，在位时）；keepalive 不在位 → 直拉
 * （setsid nohup，1.31.0 自足口径）。win32 走 WMI 无窗拉起。直拉前先补齐两块地基：
 * 缺包 pip 装（钉版）、缺脚本从包 assets/ 释放——诊断出什么缺什么，报清原因。
 *
 * @returns {Promise<{status:'skip'|'alive'|'healed'|'failed', detail?:string, keepalive?:string}>}
 */
/**
 * 2027-01-01 僵尸清扫：杀掉 cmdline 含 edge_tts_server.py 且不持有 52123 端口的
 * 僵尸进程（此前实例叠到 21 只 ~340MB 的雪球根因）。仅在探活失败、即将拉起前调用。
 * 不抛错——清扫失败只报信，不阻断自愈链。
 */
async function reapTtsZombies(spawnImpl, pwshDetection) {
  const detected = pwshDetection ?? await detectPwshVersion({
    spawnImpl,
    platform: 'win32',
    timeoutMs: WIN_PS_TIMEOUT_MS,
  })
  const ps = [
    "$procs = Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'edge_tts_server' }",
    'if (-not $procs) { Write-Output 0; exit }',
    '$holders = @()',
    "try { $holders = @(Get-NetTCPConnection -LocalPort 52123 -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique) } catch {}",
    '$n = 0',
    'foreach ($p in $procs) {',
    '  if ($holders -notcontains $p.ProcessId) {',
    "    try { Stop-Process -Id $p.ProcessId -Force -ErrorAction Stop; $n++ } catch {}",
    '  }',
    '}',
    'Write-Output $n',
  ].join('; ')
  const r = await runPowerShell(spawnImpl, pwshCommandOf(detected), ps, WIN_PS_TIMEOUT_MS)
  const n = parseInt(r.stdoutText.trim(), 10) || 0
  if (n > 0) console.log(`[tts-check] 已清扫 edge_tts 僵尸 ${n} 只（不持口）`)
  return n
}

export async function probeAndMaybeHeal(opts = {}) {  const platform = opts.platform ?? process.platform
  const target = ttsTargetPlatform({ ...opts, platform })
  if (!target.target) {
    return { status: 'skip', detail: target.reason, platform }
  }
  const spawnImpl = typeof opts.spawnImpl === 'function' ? opts.spawnImpl : spawn

  const p = await probeBridge({ ...opts, spawnImpl })
  if (p.alive) return { status: 'alive', detail: '/health=ok' }

  // 只有这里——探活明确失败——才走拉起分支。绝不碰活着的桥。
  if (platform === 'win32') {
    // 2027-01-01 僵尸清扫：桥挂了先清掉不持口的 edge_tts_server 僵尸（此前叠到
    // 21 只的雪球根因），再 WMI 拉起，杜绝叠加。清扫失败不阻断自愈。
    try { await reapTtsZombies(spawnImpl, opts.pwshDetection) } catch {}
    const healed = await healWinBridge({ ...opts, spawnImpl })
    // 复探是 healWinBridge 内部的等待循环做的；这里再确认一次，双保险。
    const p2 = await probeBridge({ ...opts, spawnImpl })
    if (p2.alive) return { status: 'healed', detail: healed.detail ?? 'up after WMI heal', platform }
    return {
      status: 'failed',
      detail: `health before=${p.body || '(empty)'}; ${healed.detail ?? 'win heal failed'}; health after=${p2.body || '(empty)'}`,
      platform,
    }
  }

  // linux：keepalive 工具在位 → 现状口径照走（它内部自己探活→拉起→验证）。
  if (target.keepalive) {
    const heal = await runCommand(spawnImpl, 'node', [target.keepalive], opts.healTimeoutMs ?? HEAL_TIMEOUT_MS)
    const healOk = heal.status === 'closed' && heal.exitCode === 0
    const p2 = await probeBridge({ ...opts, spawnImpl })
    if (p2.alive && healOk) return { status: 'healed', detail: 'self-healed via tts_keepalive.js', keepalive: target.keepalive }
    if (p2.alive) return { status: 'healed', detail: 'up after heal attempt (heal exit non-zero)', keepalive: target.keepalive }
    // keepalive 拉完还是不通：再试自足直拉（脚本/包不齐的场景它能自己补齐地基）。
    const direct = await healLinuxBridgeDirect({ ...opts, spawnImpl })
    const p3 = await probeBridge({ ...opts, spawnImpl })
    if (p3.alive && direct.ok) return { status: 'healed', detail: `self-healed via direct setsid after keepalive miss; ${direct.detail}`, keepalive: target.keepalive }
    return {
      status: 'failed',
      detail: `health before=${p.body || '(empty)'}; keepalive=${heal.status}/exit ${heal.exitCode}; direct=${direct.ok ? 'ok' : direct.detail}; health after=${p3.body || '(empty)'}`,
      keepalive: target.keepalive,
    }
  }

  // keepalive 不在位（官方壳裸装机/记忆根没工具）：自足直拉。先补齐两块地基
  // （缺包 pip 装、缺脚本释放），任一步失败把原因报进 detail，绝不静默。
  const pkg = await checkPythonPackage({ ...opts, spawnImpl })
  let healNote = ''
  if (!pkg.present) {
    const fixed = await healPythonPackage({ ...opts, spawnImpl })
    if (!fixed.ok) {
      return {
        status: 'failed',
        detail: `缺 edge_tts 包且自动 pip 装失败：${fixed.detail}；health before=${p.body || '(empty)'}`,
        platform,
      }
    }
    healNote = `pip 补包成功（${fixed.detail}）；`
  }
  const spot = detectBridgeDir({ ...opts })
  if (!spot.scriptPath) {
    const released = await releaseBridgeScript({ ...opts })
    if (!released.ok) {
      return {
        status: 'failed',
        detail: `缺桥脚本且释放失败：${released.detail}；${healNote}health before=${p.body || '(empty)'}`,
        platform,
      }
    }
    healNote += `桥脚本已释放（${released.detail}）；`
  }
  const direct = await healLinuxBridgeDirect({ ...opts, spawnImpl })
  const p2 = await probeBridge({ ...opts, spawnImpl })
  if (p2.alive && direct.ok) {
    return { status: 'healed', detail: `self-healed via direct setsid; ${healNote}${direct.detail}`, platform }
  }
  return {
    status: 'failed',
    detail: `health before=${p.body || '(empty)'}; ${healNote}direct=${direct.ok ? 'ok' : direct.detail}; health after=${p2.body || '(empty)'}`,
    platform,
  }
}

/* ------------------------------------------------------------------ *
 * 编排：单飞 + 有限预算 + 每会话一次闸门
 * ------------------------------------------------------------------ */

let inflightWarm = null
/** 本进程里已探过/已提过的 sessionId（上限截断，防长跑无限增长）。 */
const MAX_TRACKED = 512
const checkedSessions = new Set()
const notifiedSessions = new Set()

function track(set, sessionId) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) return
  set.add(sessionId)
  if (set.size > MAX_TRACKED) {
    const oldest = set.values().next().value
    if (oldest !== undefined) set.delete(oldest)
  }
}

function sessionKey(sessionId) {
  return typeof sessionId === 'string' && sessionId.length > 0 ? sessionId : '__anon__'
}

/** 单飞：同一进程里并发调用共用一次探活/自愈。 */
function probeOnce(opts) {
  if (inflightWarm) return inflightWarm
  inflightWarm = probeAndMaybeHeal(opts).then(
    (r) => { inflightWarm = null; return r },
    () => { inflightWarm = null; return { status: 'failed', detail: 'probe-threw' } },
  )
  return inflightWarm
}

/**
 * apply 期预热：不 await、不抛错，先把探活/自愈放出去，结果落盘。
 * 桥在启动时掉的概率最高，预热期就自愈好，首轮来问时多半已修好。
 * @returns {Promise<void>}
 */
export function warmTtsProbe(opts = {}) {
  try {
    void probeOnce(opts)
      .then((result) => {
        if (result.status === 'skip') return
        const now = Date.now()
        const next = readTtsState(opts)
        next.checkedAt = toIso(now)
        next.lastResult = result.status
        next.lastAction = result.status === 'healed' ? 'heal-launched'
          : result.status === 'failed' ? 'heal-failed' : 'none'
        next.detail = result.detail ?? null
        // 新一次自愈事件：清掉"已报过"，让接下来第一个会话报一次。
        if (result.status === 'healed') next.healReportedAt = null
        writeTtsState(next, opts)
      })
      .catch(() => { /* 预热失败什么都不留 */ })
  } catch { /* 同上 */ }
  return Promise.resolve()
}

/** 在预算内等一个 promise；超时给 null（只表示"这轮先不说"）。 */
function withBudget(promise, budgetMs) {
  return new Promise((resolve) => {
    let done = false
    const timer = setTimeout(() => { if (!done) { done = true; resolve(null) } }, budgetMs)
    promise.then(
      (v) => { if (!done) { done = true; clearTimeout(timer); resolve(v) } },
      () => { if (!done) { done = true; clearTimeout(timer); resolve(null) } },
    )
  })
}

/**
 * 新会话首轮检测入口。返回提示文案（空串 = 这轮什么都不说）。
 * 每次新会话都探；同一会话只探一次、只提一次。失败不影响对话。
 *
 * @param {object} [opts]
 * @param {string} [opts.sessionId] 当前会话 id（用内存 Set 做每会话闸门）
 * @param {string} [opts.platform] 默认 process.platform
 * @param {number} [opts.budgetMs] 这轮最多等多久
 * @returns {Promise<string>}
 */
export async function maybeTtsNotice(opts = {}) {
  try {
    const key = sessionKey(opts.sessionId)
    if (checkedSessions.has(key)) return ''
    track(checkedSessions, key)

    const budgetMs = Number.isFinite(opts.budgetMs) ? opts.budgetMs : AWAIT_BUDGET_MS
    const detected = await withBudget(probeOnce(opts), budgetMs)
    if (detected === null) {
      // 预算内没探完：这轮闭嘴；让探针自己跑完并落盘（warm 已接好落盘）。
      void probeOnce(opts).catch(() => {})
      return ''
    }
    if (detected.status === 'skip' || detected.status === 'alive') {
      // 桥活着但预热期刚自愈过 → 报一次"已拉起"（每轮新自愈只报一次）。
      if (detected.status === 'alive' && opts.reportWarmHeal !== false) {
        const state = readTtsState(opts)
        if (state.lastResult === 'healed' && !state.healReportedAt) {
          const now = Date.now()
          writeTtsState({ ...state, healReportedAt: toIso(now), notifiedAt: toIso(now), notifiedSession: key }, opts)
          track(notifiedSessions, key)
          return ttsHealedTip(state.detail)
        }
      }
      return ''
    }

    const now = Date.now()
    const state = readTtsState(opts)
    const next = {
      ...state,
      checkedAt: toIso(now),
      lastResult: detected.status,
      lastAction: detected.status === 'healed' ? 'heal-launched' : 'heal-failed',
      detail: detected.detail ?? null,
    }
    let tip = ''
    if (detected.status === 'healed') {
      // 本次就是新会话里自愈成功的：报一次，并与预热自愈共用 healReportedAt 去重。
      if (!state.healReportedAt) {
        next.healReportedAt = toIso(now)
        tip = ttsHealedTip(detected.detail)
      }
    } else {
      // 拉起失败：每会话提一次（notifiedSessions 闸门），别跨会话憋着；带原因。
      if (!notifiedSessions.has(key)) tip = ttsFailedTip(detected.detail)
    }
    if (tip) {
      next.notifiedAt = toIso(now)
      next.notifiedSession = key
      track(notifiedSessions, key)
    }
    writeTtsState(next, opts)
    return tip
  } catch {
    return ''
  }
}

/* 测试出口：只给单测用。 */
export const __testing = {
  emptyState,
  toIso,
  resetProbe: () => { inflightWarm = null; checkedSessions.clear(); notifiedSessions.clear() },
  resetSessions: () => { checkedSessions.clear(); notifiedSessions.clear() },
}
