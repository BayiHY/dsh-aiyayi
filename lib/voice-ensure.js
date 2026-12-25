/**
 * 免提语音服务开箱保证（voice-ensure，1.35.4 新增）——「新用户点麦克风就能用」的
 * 引擎侧半边。GUI（lib/client.js）点麦克风探活 8737 失败时经
 * GET /api/aiyayi/voice-ensure 触发本模块：依赖自检 → 模型自检（缺则触发
 * asr_server 自带的 /models/download 并发下载链）→ spawn asr_server.py →
 * 轮询 /health，全程幂等可重入。
 *
 * 与既有件的关系（不造第二套并行机制）：
 * - asr-autostart.js（1.35.1）：引擎启动时 fire-and-forget 拉起，无状态汇报、
 *   不做依赖/模型自检——本模块补它的洞，并接管其拉起职责（autostartAsr 内部
 *   改调 ensureVoiceService，行为向后兼容：探测到 8737 活着什么都不做）。
 * - APK 面板 launcher.py /api/asr/start：仅 APK 面板进程可达，写死工作区绝对
 *   路径——本端点走引擎自身，npm 装机（无 APK 面板）也能拉起，GUI 优先打本端点。
 *
 * 路径解析（npm 装机 = 包内自带服务代码）：voice-freehands 服务侧文件随包分发
 * （package.json files: voice-freehands/），脚本位=包内 voice-freehands/，
 * env AIYAYI_ASR_SERVER 仍最高优先；本机 dev-link 形态包目录即源码仓，行为一致。
 * 模型根：env AIYAYI_MODELS_DIR > 工作区根 models/（asr_server.py 自身公式，
 * 引擎侧只做存在性预检不做裁决）。
 *
 * 安全口径：本模块只拉起包内自带脚本、只 GET 本机 8737，无凭据无外发；spawn
 * 失败/依赖缺失只进返回值与 console，绝不抛错影响引擎。
 */
import { spawn } from 'node:child_process'
import { connect } from 'node:net'
import { closeSync, existsSync, openSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { dirname as pathDirname } from 'node:path'

const ASR_HOST = '127.0.0.1'
const ASR_PORT = 8737
const PROBE_TIMEOUT_MS = 2500
const HEALTH_WAIT_MS = 60_000 // 模型齐但冷加载 2s 级；齐装等待上限 60s
const DOWNLOAD_WAIT_MS = 60 * 60 * 1000 // 239MB 下载上限观察窗（进度以 8737 为准）

/** python3 候选（proot 常见位 + PATH 名；win32 场景由依赖自检直接判不支持）。 */
function pythonCandidates() {
  const list = []
  if (process.env.AIYAYI_PYTHON) list.push(process.env.AIYAYI_PYTHON)
  if (process.platform === 'win32') {
    list.push('python', 'py')
    for (const dir of winPythonDirs()) list.push(join(dir, 'python.exe'))
  } else {
    list.push('python3', '/usr/local/bin/python3', '/opt/python/bin/python3')
  }
  return list
}

/** Windows 常见 Python 安装根下探测 python.exe（读目录失败静默跳过）。 */
function winPythonDirs() {
  const roots = []
  if (process.env.LOCALAPPDATA) roots.push(join(process.env.LOCALAPPDATA, 'Programs', 'Python'))
  if (process.env.ProgramFiles) roots.push(join(process.env.ProgramFiles, 'Python'))
  const dirs = []
  for (const root of roots) {
    try {
      for (const name of readdirSync(root)) {
        if (/^Python3/i.test(name)) {
          const d = join(root, name)
          if (existsSync(join(d, 'python.exe'))) dirs.push(d)
        }
      }
    } catch {}
  }
  return dirs
}

/** 探测端口：connect 成功=true（异常全吞）。 */
function probePort(host, port, timeoutMs) {
  return new Promise((resolveProbe) => {
    let settled = false
    const done = (ok) => {
      if (settled) return
      settled = true
      resolveProbe(ok)
    }
    const socket = connect({ host, port })
    const timer = setTimeout(() => { socket.destroy(); done(false) }, timeoutMs)
    socket.once('connect', () => { clearTimeout(timer); socket.destroy(); done(true) })
    socket.once('timeout', () => { socket.destroy(); done(false) })
    socket.once('error', () => { socket.destroy(); done(false) })
  })
}

/**
 * 服务代码定位（2026-12-24 二修·正本优先）：
 * env AIYAYI_ASR_SERVER > 源码仓 src/voicepipe（有声纹库的正本，旧名 voice-freehands，
 * 沿 cwd/模块位向上搜）> 包内 voice-freehands/（干净新装机兜底）。
 * ★教训（11:06 回归）：dev-link 形态包目录=src/dsh-aiyayi，其 voice-freehands
 * 副本无 speaker-profile.json（gitignore 排除）——包内优先会把带声纹库的正本
 * 实例顶掉（说话人"消失"）。判据统一为：有 profile 的目录 > 无 profile 的包目录。
 */
export function locateVoiceServer() {
  if (process.env.AIYAYI_ASR_SERVER && existsSync(process.env.AIYAYI_ASR_SERVER)) {
    return process.env.AIYAYI_ASR_SERVER
  }
  const here = dirname(fileURLToPath(import.meta.url))
  const inPackage = join(here, '..', 'voicepipe', 'asr_server.py')
  const hasProfile = (dir) => {
    try { return existsSync(join(dir, 'speaker-profile.json')) } catch { return false }
  }
  // ① cwd 向上搜源码仓（src/voice-freehands）——有声纹库者优先（扫两处就裁）
  let dir = process.cwd()
  for (let i = 0; i < 6 && dir; i++) {
    const p = join(dir, 'src', 'voicepipe', 'asr_server.py')
    if (existsSync(p)) return p
    const parent = pathDirname(dir)
    if (parent === dir) break
    dir = parent
  }
  // ② 模块位置向上搜（可能直接命中 /sdcard/1/dsh/src/dsh-aiyayi 的兄弟 src）
  dir = here
  for (let i = 0; i < 6 && dir; i++) {
    const p = join(dir, 'src', 'voicepipe', 'asr_server.py')
    if (existsSync(p)) return p
    const parent = pathDirname(dir)
    if (parent === dir) break
    dir = parent
  }
  // ③ 包内副本：正本全找不到才落它（新装机兜底；若包目录恰好有 profile 同样算正本）
  if (existsSync(inPackage)) {
    if (hasProfile(dirname(inPackage))) return inPackage
  }
  // ④ 最后兜底：工作区绝对路径（本机 dev 形态）
  const abs = '/sdcard/1/dsh/src/voicepipe/asr_server.py'
  if (existsSync(abs)) return abs
  return existsSync(inPackage) ? inPackage : null
}

/**
 * 依赖自检：python3 可用性 + sherpa-onnx/numpy 可导入（逐解释器实际试跑，
 * 不信 PATH 幻觉）。返回 {python, pyOk, depsMissing:[...], supported:bool}。
 */
export async function checkDeps() {
  const pyList = pythonCandidates()
  const probe = (py) => new Promise((res) => {
    let child
    try {
      child = spawn(py, ['-c', 'import sherpa_onnx, numpy'], { stdio: 'ignore' })
    } catch {
      return res(null)
    }
    const t = setTimeout(() => { try { child.kill() } catch {} ; res(null) }, 15_000)
    child.once('error', () => { clearTimeout(t); res(null) })
    child.once('exit', (code) => { clearTimeout(t); res(code === 0 ? py : code === null ? null : false) })
  })
  for (const py of pyList) {
    const r = await probe(py)
    if (r) return { python: py, pyOk: true, depsMissing: [], supported: true }
    if (r === false) return { python: py, pyOk: true, depsMissing: ['sherpa-onnx', 'numpy'], supported: true }
    // r===null：解释器本身起不来，试下一个候选
  }
  return { python: null, pyOk: false, depsMissing: [], supported: process.platform !== 'win32' }
}

/** 模型自检：ASR 两件（转写主件）在不在。只预检，裁决权在 asr_server。
 * 根目录公式与 asr_server.py 同口径（2026-12-25 李浩定：未指定目录默认当前工作区目录）：
 * env AIYAYI_MODELS_DIR > 源码仓布局（…/src/voicepipe 上两级=models/）
 * > 当前会话工作区/models（排除 node_modules 包目录）
 * > Android /sdcard/1/dsh/models。
 * PC 不再把 ~/.dsh-launch/models 当默认或优先项（该目录已迁出）。 */
export function checkModels() {
  const script = locateVoiceServer()
  const serviceDir = script ? dirname(script) : process.cwd()
  let root = process.env.AIYAYI_MODELS_DIR
  if (!root) {
    const parent = dirname(serviceDir) // …/src（源码仓布局）或 …/dsh-aiyayi（包布局）
    if (/^(src)$/i.test(parent.split(/[\\/]/).pop() || '')) {
      root = join(dirname(parent), 'models')
    } else {
      const cwdAbs = resolve(process.cwd())
      const cwdIsWorkspace = !cwdAbs.split(/[\\/]/).includes('node_modules')
      let ws = ''
      let dir = cwdAbs
      for (let i = 0; i < 8 && dir; i++) {
        if (existsSync(join(dir, 'src', 'voicepipe', 'asr_server.py'))
          || existsSync(join(dir, '源码', 'dsh-aiyayi', 'voicepipe', 'asr_server.py'))) { ws = dir; break }
        const up = pathDirname(dir)
        if (up === dir) { dir = ''; break }
        dir = up
      }
      if (cwdIsWorkspace) root = join(ws || cwdAbs, 'models')
      else root = existsSync('/sdcard') ? '/sdcard/1/dsh/models' : join(process.env.HOME || process.env.USERPROFILE || '', 'dsh', 'models')
    }
  }
  return {
    modelsRoot: root,
    missing: [
      'asr/sense-voice-small-int8/model.int8.onnx',
      'asr/sense-voice-small-int8/tokens.txt',
    ].filter((rel) => {
      try { return !(statSync(join(root, rel)).size > 0) } catch { return true }
    }),
  }
}

/**
 * 幂等拉起主链。返回给 GUI 的状态机：
 * { ok, phase: 'ready'|'starting'|'downloading'|'installing'|'unsupported'|'failed',
 *   message, python?, modelsMissing?, downloadTriggered? }
 * - ready：8737 /health 已 ok（含他人先拉起的情况）
 * - downloading：缺模型已触发 asr_server 下载链（服务先起，模型后台补）
 * - failed：带人话原因（python 缺/依赖缺/反复不监听）
 */
export async function ensureVoiceService(opts = {}) {
  // ① 已活：幂等零开销（顺带实例身份对账——跑错实例要显眼告警）
  if (await probePort(ASR_HOST, ASR_PORT, PROBE_TIMEOUT_MS)) {
    const script0 = locateVoiceServer()
    const inst = await checkInstance(script0).catch(() => ({ misMatch: false }))
    const h = await fetchHealth().catch(() => null)
    if (h && h.ok) {
      return {
        ok: true, phase: 'ready',
        message: '语音服务已在运行',
        ...(inst.misMatch ? { instanceMismatch: true, runningInstance: inst.instance } : {}),
      }
    }
  }
  // ② 依赖自检
  const dep = await checkDeps()
  if (!dep.supported || !dep.pyOk) {
    return {
      ok: false, phase: 'unsupported',
      message: process.platform === 'win32'
        ? '此环境未检测到 Python，暂不支持语音输入（可在设置页查看语音服务安装说明）'
        : '此环境没有可用的 python3，无法启动语音服务',
      python: dep.python || undefined,
    }
  }
  if (dep.depsMissing.length) {
    // 依赖缺失（2026-12-24 开箱化）：后台 pip 清华源装（sherpa-onnx 有 arm64 wheel，
    // 几十秒级），装完下次 ensure 重探即 ready。返回 installing 态给 GUI 透出
    // "首次安装语音依赖（约1-2分钟）"；安装失败落日志，下次再试。
    const inst = installDeps(dep.python, dep.depsMissing)
    return {
      ok: false, phase: 'installing',
      message: '正在安装语音依赖（' + dep.depsMissing.join('、') + '，首次约 1-2 分钟），稍后再点麦克风即可',
      python: dep.python, depsMissing: dep.depsMissing, installTriggered: inst,
    }
  }
  // ③ 脚本定位（包内自带）
  const script = locateVoiceServer()
  if (!script) {
    return { ok: false, phase: 'failed', message: '未找到语音服务代码（voicepipe/asr_server.py 不在包内也不在工作区）' }
  }
  // ④ 模型预检：缺 ASR 主件也先起服务（现版本缺模型不再退出），起后触发补齐
  const models = checkModels()
  const modelsMissing = models.missing.length > 0
  // ⑤ spawn（detached 脱引擎进程树；日志落包内服务目录 server.stdout）
  const serviceDir = dirname(script)
  const alreadySpawned = await probePort(ASR_HOST, ASR_PORT, 800) // spawn 前再探一次防并发双拉
  if (!alreadySpawned) {
    try {
      const { openSync, closeSync } = await import('node:fs')
      let out = null
      try { out = openSync(join(serviceDir, 'server.stdout'), 'a') } catch {}
      const child = spawn(dep.python, [script, '--port', String(ASR_PORT)], {
        detached: true,
        stdio: out !== null ? ['ignore', out, out] : 'ignore',
        // 12-25：用引擎当前会话工作区作 cwd（避免落到 npm 包目录），
        // 真实会话工作区另由 GUI 经 POST /models/session-cwd 上报给 8737
        cwd: process.cwd() || serviceDir,
        // 12-25 治本（引擎重启连带拉起链）：显式注入引擎定位三件，不再依赖继承链——
        // 引擎重启后由本模块拉起的 asr_server 曾两轮跑出旧投递行为（engineOrigin
        // 链失效连 3090）。VF_* 最高优先，deliver._engine_for 按请求 origin 仍可覆盖。
        env: {
          ...process.env,
          DSH_WEB_URL: process.env.DSH_WEB_URL || 'http://127.0.0.1:3092',
          VF_TOKEN_CFG: '', // 清空：按 DSH_WEB_URL 端口提示从 runtime-url*.json 现配对挑 token
        },
      })
      child.unref()
      if (out !== null) { try { closeSync(out) } catch {} }
      console.log(`[voice-ensure] 已拉起语音服务 pid=${child.pid} (${dep.python} ${script})`)
    } catch (e) {
      return { ok: false, phase: 'failed', message: '拉起语音服务失败：' + (e && e.message ? e.message : String(e)), python: dep.python }
    }
  }
  // ⑥ 等 /health ok（齐装 2s 级；等的同时若缺模型先触发下载链）
  let downloadTriggered = false
  const deadline = Date.now() + (opts.waitMs || HEALTH_WAIT_MS)
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 800))
    const h = await fetchHealth().catch(() => null)
    if (h && h.ok) {
      if (modelsMissing && !downloadTriggered) {
        // 服务活着但本地预检缺主模型：触发它自带的并发下载链（进度走
        // 8737 /models/download/progress）。state=ready（服务侧判定模型其实齐，
        // 预检口径偏差）→ 按 ready 收口，不报假 downloading。
        const dlState = await triggerModelDownload().catch(() => null)
        if (dlState === 'ready') {
          return { ok: true, phase: 'ready', message: '语音服务已就绪', python: dep.python }
        }
        return {
          ok: false, phase: dlState === 'started' || dlState === 'running' ? 'downloading' : 'failed',
          message: dlState === 'started' || dlState === 'running'
            ? '语音服务已启动，正在下载模型（约239MB，完成后即可使用；可在语音管理页看进度）'
            : '语音服务已启动但模型缺失且下载链未开跑（可打开语音管理页手动下载）',
          python: dep.python, modelsMissing: true, downloadTriggered: !!dlState,
        }
      }
      return { ok: true, phase: 'ready', message: '语音服务已就绪', python: dep.python }
    }
  }
  return {
    ok: false, phase: 'failed',
    message: '语音服务已拉起但 ' + Math.round((opts.waitMs || HEALTH_WAIT_MS) / 1000) + 's 内未就绪（详情看语音服务 server.log）',
    python: dep.python, modelsMissing,
  }
}

/** GET 8737 /health（1.5s 超时，失败返回 null）。 */
async function fetchHealth() {
  const ctl = new AbortController()
  const t = setTimeout(() => ctl.abort(), 1500)
  try {
    const r = await fetch(`http://${ASR_HOST}:${ASR_PORT}/health`, { signal: ctl.signal, cache: 'no-store' })
    return await r.json().catch(() => null)
  } finally {
    clearTimeout(t)
  }
}

/**
 * 实例身份守卫（2026-12-24 硬化，李浩定案）：跑在 8737 上的实例路径若不是
 * 本引擎认定的服务目录（包内 voice-freehands/），说明有别的实例占了主位
 * （08:46 副本实例占主位 27 分钟无人察觉的洞）——记告警日志，返回 {misMatch,instance}。
 */
async function checkInstance(expectedScript) {
  const h = await fetchHealth().catch(() => null)
  if (!h) return { misMatch: false, instance: null }
  const expectedDir = expectedScript ? dirname(expectedScript) : null
  const running = h.instance || h.profilePath || ''
  const misMatch = !!(expectedDir && running && !running.includes(expectedDir.replace(/\/$/, '')))
  if (misMatch) {
    console.warn(`[voice-ensure] ⚠ 8737 实例路径不一致：running=${running} expected=${expectedDir}（可能是别的实例占主位）`)
  }
  return { misMatch, instance: running }
}

/** 语音输入最小件（李浩 2026-12-24 拍板）：转写 asr×2 + 声纹门禁必需 vad×2 +
 * speaker 高级件（gate 候选首个）——约 268MB；denoiser/punct 懒补、TTS 件绝不
 * 从语音输入链自动触发（新用户不该为没用的功能下几百 MB）。 */
const VOICE_MIN_PIECES = [
  'asr/sense-voice-small-int8/model.int8.onnx',
  'asr/sense-voice-small-int8/tokens.txt',
  'vad/silero_vad.onnx',
  'vad/ten-vad.onnx',
  'speaker/3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx',
]

/** 触发 8737 /models/download（语音输入最小件子集），返回服务侧 state：
 * 'started'|'running'|'ready'|null(网络/解析失败)。 */
async function triggerModelDownload() {
  const ctl = new AbortController()
  const t = setTimeout(() => ctl.abort(), 10_000)
  try {
    const r = await fetch(`http://${ASR_HOST}:${ASR_PORT}/models/download`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ items: VOICE_MIN_PIECES }),
      signal: ctl.signal,
    })
    const j = await r.json().catch(() => ({}))
    return (j && j.state) || null
  } finally {
    clearTimeout(t)
  }
}

/** asr-autostart 兼容入口：返回 bool（true=ready/已拉起）。 */
export async function ensureVoiceServiceSimple() {
  try {
    const r = await ensureVoiceService({ waitMs: 20_000 })
    return r.phase === 'ready'
  } catch {
    return false
  }
}

/** 后台 pip 安装缺失依赖（清华源；detached 脱引擎树，日志落服务目录 pip-install.log）。
 * 返回 true=已触发。防重入：_pipBusy 期间不再重复起。 */
let _pipBusy = false
export function installDeps(python, missing) {
  if (_pipBusy || !python || !missing?.length) return false
  _pipBusy = true
  try {
    const logDir = (() => {
      const script = locateVoiceServer()
      return script ? dirname(script) : process.cwd()
    })()
    let out = null
    try { out = openSync(join(logDir, 'pip-install.log'), 'a') } catch {}
    const child = spawn(
      python,
      ['-m', 'pip', 'install', ...missing, '-i', 'https://pypi.tuna.tsinghua.edu.cn/simple'],
      { detached: true, stdio: out !== null ? ['ignore', out, out] : 'ignore' },
    )
    child.unref()
    if (out !== null) { try { closeSync(out) } catch {} }
    child.once('exit', () => { _pipBusy = false })
    console.log(`[voice-ensure] 已后台安装语音依赖：${missing.join(' ')} (pid=${child.pid})`)
    return true
  } catch (e) {
    _pipBusy = false
    console.warn('[voice-ensure] 依赖安装触发失败:', e && e.message)
    return false
  }
}
