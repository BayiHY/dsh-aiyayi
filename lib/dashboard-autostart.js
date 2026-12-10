/**
 * 模型调度监控面板随引擎自启（1.30.7 新增）。
 *
 * 背景：free-model-pool 的调度实况监控面板是个单文件服务
 * （free-model-pool/gateway/dsh-aiyayi-model/dashboard/server.cjs，默认监听 8328）。
 * 引擎每次重启后面板不会自己回来，主人要用得手动拉——本模块把这一步挂进插件启动路径。
 *
 * 行为（严格按"不影响引擎启动"设计）：
 * - apply() 里同步只做一件事：起一个异步自启，**不 await**、不阻塞启动；
 * - 先探测 127.0.0.1:8328：3 秒内连得上（有人听）就什么都不做；
 * - 探不到才用 node 拉起适配版 server.cjs：detached + stdio 忽略 + windowsHide，
 *   cwd 设其所在目录（脚本按 __dirname 和 config.json 找数据源，不依赖 cwd，
 *   设 cwd 只是给脚本里万一的相对路径兜底）；
 * - 拉起/探测失败只记 console，**绝不抛错**——apply() 在内核启动期跑，
 *   这里的任何异常都不能冒泡拖慢或卡住 DSH 启动。
 *
 * 路径怎么定：env 覆盖 > 从本模块位置向上搜（lib→仓根→工作区根）找
 * free-model-pool 下的 server.cjs > 再从 cwd 向上搜兜底。逐级取第一个存在的。
 */
import { spawn } from 'node:child_process'
import { connect } from 'node:net'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 面板服务监听地址（探测与拉起都用它）。 */
const DASHBOARD_HOST = '127.0.0.1'
const DASHBOARD_PORT = 8328
/** 探测超时：3 秒无人听即判定"没起"，拉起。 */
const PROBE_TIMEOUT_MS = 3000

/** 面板脚本在 free-model-pool 布局 A/B 下的相对路径。 */
const SERVER_REL = [
  join('free-model-pool', 'gateway', 'dsh-aiyayi-model', 'dashboard', 'server.cjs'),
  join('free-model-pool', 'dashboard', 'server.cjs'),
]

/** 从 startDir 一路向上找含 free-model-pool/server.cjs 的祖先目录（含自身，最多 5 级）。 */
function searchUpward(startDir) {
  let dir = startDir
  for (let i = 0; i < 5 && dir; i++) {
    for (const rel of SERVER_REL) {
      const p = join(dir, rel)
      if (existsSync(p)) return p
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

/** 候选清单：env 覆盖 > 模块位置向上搜 > cwd 向上搜。 */
function candidates() {
  const list = []
  const envPath = process.env.AIYAYI_DASHBOARD_SERVER
  if (envPath) list.push(resolve(envPath))
  // 本文件位于 <repo>/lib/ → 仓根上一级即工作区根（free-model-pool 与仓并列）。
  try {
    const here = dirname(fileURLToPath(import.meta.url))
    list.push(resolve(here, '..', '..'))
  } catch {
    /* import.meta.url 解析失败就跳过这一档，走 cwd 兜底 */
  }
  list.push(process.cwd())
  return list
}

/** 找到存在的 server.cjs，找不到返回 null。 */
export function findDashboardServer() {
  for (const base of candidates()) {
    for (const rel of SERVER_REL) {
      const p = join(base, rel)
      if (existsSync(p)) return p
    }
    const up = searchUpward(base)
    if (up) return up
  }
  return null
}

/**
 * 探测面板端口：connect 3 秒内连上 = 有人听，resolve true；
 * 连不上（拒连/超时/出错）都 resolve false。任何异常都吞掉，不冒泡。
 */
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

/**
 * 异步自启面板：探测→有则跳过，无则拉起。全程不抛错。
 * @returns {Promise<boolean>} true=已有人在听（或本模块刚拉起成功），false=没拉起（找不到脚本/拉起失败）
 */
export async function autostartDashboard() {
  const serverPath = findDashboardServer()
  if (!serverPath) {
    console.log('[aiyayi-dashboard] 未找到面板 server.cjs，跳过自启')
    return false
  }
  // 探测有人听就什么都不做（含本进程刚拉起、或主人手动先起了的情况）。
  if (await probePort(DASHBOARD_HOST, DASHBOARD_PORT, PROBE_TIMEOUT_MS)) {
    console.log(`[aiyayi-dashboard] ${DASHBOARD_HOST}:${DASHBOARD_PORT} 已在监听，跳过自启`)
    return true
  }
  try {
    const child = spawn(
      process.execPath,
      [serverPath, String(DASHBOARD_PORT)],
      {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        cwd: dirname(serverPath),
      },
    )
    // detached + unref：父进程（引擎/测试进程）退出不带走面板，面板独立常驻。
    child.unref()
    console.log(
      `[aiyayi-dashboard] 已拉起面板 ${serverPath}（pid=${child.pid}，监听 ${DASHBOARD_HOST}:${DASHBOARD_PORT}）`,
    )
    return true
  } catch (e) {
    // 拉起失败只记账，绝不冒泡——启动路径上没有"面板起不来"的理由拖引擎。
    console.warn('[aiyayi-dashboard] 拉起面板失败（不影响引擎启动）:', e)
    return false
  }
}
