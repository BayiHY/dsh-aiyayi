/**
 * 免提语音 ASR 服务随引擎自启（1.35.1 新增，李浩令"服务随引擎自启集成今天就落"）。
 *
 * 背景：voice-freehands 的 asr_server.py（127.0.0.1:8737，免提语音三合一服务）是
 * 独立 python 进程，引擎重启不会带它回来，主人要用得手动拉（2026-12-23 实录咬人
 * 三次）。本模块照 dashboard-autostart.js（1.30.7 模型调度面板自启）同款结构，把
 * ASR 服务拉起挂进插件启动路径。
 *
 * 行为（严格按"不影响引擎启动"设计）：
 * - apply 路径里同步只做一件事：起一个异步自启，不 await、不阻塞启动；
 * - 先探测 127.0.0.1:8737 /health：连得上就什么都不做（幂等）；
 * - 探不到才 spawn python3 asr_server.py --port 8737：detached + stdio 忽略，
 *   stdout 追加到工程 server.stdout（与手动拉起同落点，便于排障）；
 * - 拉起/探测失败只记 console，绝不抛错——插件启动期的任何异常都不能影响引擎。
 *
 * 脚本路径：env 覆盖（AIYAYI_ASR_SERVER）> 从本模块位置向上搜工作区根下
 * src/voice-freehands/asr_server.py > cwd 向上搜兜底。/sdcard 工作区不随 rootfs
 * 重建，路径持久可靠。
 */
import { spawn } from 'node:child_process'
import { connect } from 'node:net'
import { closeSync, existsSync, openSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { locateVoiceServer } from './voice-ensure.js'

const ASR_HOST = '127.0.0.1'
const ASR_PORT = 8737
const PROBE_TIMEOUT_MS = 3000

/** asr_server.py 相对路径（工作区根下）。 */
const SERVER_REL = ['src', 'voicepipe', 'asr_server.py']

/** 从 startDir 向上找工作区根（含 src/voice-freehands/asr_server.py 的祖先，最多 6 级）。 */
function searchUpward(startDir) {
  let dir = startDir
  for (let i = 0; i < 6 && dir; i++) {
    const p = join(dir, ...SERVER_REL)
    if (existsSync(p)) return p
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

/** python 候选。env 覆盖恒居首；PC(win32) 用 python/py 及常见安装目录，手机 proot 保持原候选。 */
function pythonCandidates() {
  const list = []
  if (process.env.AIYAYI_PYTHON) list.push(process.env.AIYAYI_PYTHON)
  if (process.platform === 'win32') {
    // PC（Windows）：python3 通常不存在。先试 python / py 启动器（都是单 token 命令名，
    // spawn(cmd,[...]) 无需拼带空格的 'py -3'：py 不带 -3 默认即最新 Python 3），
    // 再补常见安装目录下探测到的 python.exe 绝对路径。
    list.push('python', 'py')
    for (const dir of winPythonDirs()) list.push(join(dir, 'python.exe'))
  } else {
    // 手机 proot：保留原候选，不破坏现有行为。
    list.push('python3', '/usr/local/bin/python3', '/opt/python/bin/python3')
  }
  return list
}

/** Windows 常见 Python 安装根下探测 python.exe 所在目录（读目录失败静默跳过，不抛错）。 */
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

/** 探测 8737：connect 3 秒内连上=true。异常全吞。 */
function probePort(host, port, timeoutMs) {
  return new Promise((resolveProbe) => {
    let settled = false
    const done = (ok) => {
      if (settled) return
      settled = true
      resolveProbe(ok)
    }
    const socket = connect({ host, port })
    const timer = setTimeout(() => {
      socket.destroy()
      done(false)
    }, timeoutMs)
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => {
      clearTimeout(timer)
      socket.destroy()
      done(true)
    })
    socket.once('timeout', () => {
      socket.destroy()
      done(false)
    })
    socket.once('error', () => {
      socket.destroy()
      done(false)
    })
  })
}

/** 追加模式打开日志 fd（失败返回 null 不抛）。 */
function openAppend(p) {
  try {
    return openSync(p, 'a')
  } catch {
    return null
  }
}

/**
 * 异步自启 ASR 服务：探测→有则跳过，无则 spawn。全程不抛错。
 * @returns {Promise<boolean>} true=已在监听或刚拉起成功
 */
export async function autostartAsr() {
  // ① 探测有人听就什么都不做（幂等：面板 bootstrap/手动先起都算）
  if (await probePort(ASR_HOST, ASR_PORT, PROBE_TIMEOUT_MS)) {
    console.log(`[aiyayi-asr] ${ASR_HOST}:${ASR_PORT} 已在监听，跳过自启`)
    return true
  }
  // ①b 2027-01-01 僵尸清扫：端口没人听时，先清掉同 cmdline 不持口的 asr_server
  //    僵尸（此前实例叠到 21 只的雪球根因），再 spawn，杜绝叠加。只报信不失败。
  await reapZombies(/asr_server\.py/, 'asr_server', ASR_PORT)

  // ② 找脚本：env 覆盖 > voice-ensure 统一定位（1.35.4 建、12-24 二修正本优先：
  //    有 profile 的 src 正本 > 包内副本——11:06 回归教训：dev-link 下包目录
  //    副本无声纹库，包内优先会把正本实例顶掉）> 模块位置向上搜工作区根 >
  //    cwd 向上搜兜底。
  const here = dirname(fileURLToPath(import.meta.url))
  const ABS_CANDIDATES = [
    '/sdcard/1/dsh/src/voicepipe/asr_server.py',
    join(process.cwd(), ...SERVER_REL),
  ]
  // PC(win32) 常见部署位兜底（2026-12-23）：仓库/工作区不在同一向上链时，按约定
  // 目录再探几处。cwd 下的相对路径前面已覆盖，这里补几个常见工作区根。
  if (process.platform === 'win32') {
    const winRoots = [
      process.env.USERPROFILE && join(process.env.USERPROFILE, 'dsh'),
      process.env.USERPROFILE && join(process.env.USERPROFILE, 'dsh', '1', 'dsh'),
      'D:/dsh',
      'C:/dsh',
    ].filter(Boolean)
    for (const root of winRoots) ABS_CANDIDATES.push(join(root, ...SERVER_REL))
  }
  const script =
    process.env.AIYAYI_ASR_SERVER ||
    locateVoiceServer() ||
    searchUpward(here) ||
    searchUpward(process.cwd()) ||
    ABS_CANDIDATES.find((c) => existsSync(c)) ||
    null
  if (!script) {
    console.log('[aiyayi-asr] 未找到 asr_server.py，跳过自启（新机需先部署工程）')
    return false
  }
  // ③ spawn：python3 候选逐个试，detached 脱引擎进程树，stdout 追加工程日志
  for (const py of pythonCandidates()) {
    try {
      const out = openAppend(join(dirname(script), 'server.stdout'))
      const child = spawn(
        py,
        [script, '--port', String(ASR_PORT)],
        {
          detached: true,
          stdio: out !== null ? ['ignore', out, out] : 'ignore',
          // 12-25：启动 cwd 用引擎当前会话工作区，而非服务脚本所在包目录——
          // 让 asr_server 的 cwd 兜底公式也指向当前工作区（更重要的是 GUI 会经
          // POST /models/session-cwd 上报真实会话工作区）
          cwd: process.cwd() || dirname(script),
        },
      )
      child.unref()
      if (out !== null) {
        try { closeSyncSafe(out) } catch {}
      }
      console.log(
        `[aiyayi-asr] 已拉起 ASR 服务（pid=${child.pid}，${py}，监听 ${ASR_HOST}:${ASR_PORT}）`,
      )
      return true
    } catch (e) {
      console.warn(`[aiyayi-asr] ${py} 拉起失败:`, e && e.message)
    }
  }
  console.warn('[aiyayi-asr] 全部 python 候选拉起失败（不影响引擎启动）')
  return false
}

function closeSyncSafe(fd) {
  closeSync(fd)
}

/**
 * 2027-01-01 僵尸清扫：按 cmdline 正则匹配、且不持有目标端口的所有进程全部杀掉。
 * 只在 spawn 前调用（端口已无活实例时），杀的是不持口的僵尸，活实例不受影响。
 * Windows 走 Get-CimInstance + Stop-Process；其他平台返回 0（Linux/安卓侧由
 * detached 单例 + python 端守卫兜底，不在此扫）。
 */
export async function reapZombies(cmdlineRe, label, port) {
  if (process.platform !== 'win32') return 0
  try {
    const { execFile } = await import('node:child_process')
    const { promisify } = await import('node:util')
    const run = promisify(execFile)
    const ps = `
      $procs = Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match '${cmdlineRe.source}' }
      if (-not $procs) { Write-Output 0; exit }
      $holders = @()
      try { $holders = @(Get-NetTCPConnection -LocalPort ${port ?? ASR_PORT} -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique) } catch {}
      $n = 0
      foreach ($p in $procs) {
        if ($holders -notcontains $p.ProcessId) {
          try { Stop-Process -Id $p.ProcessId -Force -ErrorAction Stop; $n++ } catch {}
        }
      }
      Write-Output $n`
    const { stdout } = await run('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { timeout: 15000 })
    const n = parseInt(stdout.trim(), 10) || 0
    if (n > 0) console.log(`[aiyayi-asr] 已清扫 ${label} 僵尸 ${n} 只（不持口）`)
    return n
  } catch (e) {
    console.warn(`[aiyayi-asr] 僵尸清扫失败（忽略，继续 spawn）:`, e && e.message)
    return 0
  }
}
