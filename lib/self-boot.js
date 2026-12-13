/**
 * [自举补装] dsh-aiyayi-model 缺失自愈（1.30.13）。
 *
 * 背景（2026-12-13 新手机故障链定案）：清数据重导后还原链不铺插件实体，
 * dsh-aiyayi-model 是唯一无 npm 源的真私有件（file: 依赖，npm 404）——
 * 引擎活着但 aiyayi-model 预设 never started。本模块让 dsh-aiyayi 包自带
 * model tarball（tools/，发布流水线现打现入包），启动早期检测缺口后
 * 异步补装，装完落守卫标志交还原链收尾。
 *
 * 设计约束（agent-7 可行性报告 + 2026-12-13 实勘）：
 * - 必须异步 spawn：execFileSync 会阻塞整个 Node 事件循环（lib/home.js:580
 *   有先例警示，网络慢=引擎冻结）——npm install 走网络，绝不同步跑。
 * - 全程 try-catch 兜底：自举失败只写日志，绝不影响 dsh-aiyayi 本体激活
 *   （本体挂了记忆/工具全家跟着没）。
 * - 幂等：一次性标志 + dev-link/版本双判据，防每轮启动重复装、防自举循环。
 * - dev-link 识别：开发机上 dsh-aiyayi-model 常以软链（→ src 仓）在位，
 *   lstat 即 link = 有人在开发，跳过（绝不覆盖开发软链）。
 * - 时序：本模块跑在 apply()（引擎 boot 早期、单实例引擎启动的 sleep 窗口内），
 *   还原链守卫（ay-mig-pnpm.sh）在引擎 exec 前跑——两条链不赛跑；补装完成
 *   落 .mig-pending 后，引擎重启 → 守卫 pnpm install 收尾 → 软链指向真实包体。
 *
 * 只用 Node 内建模块，不依赖任何 dsh 包（与 index.js 同款纪律）。
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'

/** 模块根（包内 tools/ 的定位锚）。 */
const MODULE_ROOT = dirname(new URL(import.meta.url).pathname)

/** 一次性标志文件名（安装意图账本，随 node_modules 同生共死）。 */
const MARKER_FILE = '.self-boot-model.json'

/** 单次 npm install 超时（毫秒）：镜像源通常 <60s，放宽到 5 分钟防弱网。 */
const INSTALL_TIMEOUT_MS = 5 * 60 * 1000

/** 守卫标志/状态文件（与 apps/launcher 守卫链 ay-mig-pnpm.sh 的契约常量）。 */
export const MIG_PENDING_NAME = '.mig-pending'
export const MIG_GUARD_STATUS_NAME = '.mig-guard-status.json'

/**
 * 读 package.json（给定目录）。损坏/缺失返回 null，绝不抛。
 */
function readPkgJson(dir) {
  try {
    return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  } catch {
    return null
  }
}

/**
 * 解析 DSH_HOME（守卫标志/状态文件的根）：优先 DSH_HOME 环境变量，
 * 兜底 <HOME>/.dsh-launch（手机 proot 与宿主同构）。判不出返回 null。
 */
export function resolveDshHome(env = process.env) {
  const home = env.DSH_HOME || join(env.HOME || env.USERPROFILE || '', '.dsh-launch')
  if (!home || home === join('', '.dsh-launch')) return null
  return home
}

/**
 * 解析目标安装位：dsh-aiyayi 实际运行位 = <DSH_HOME>/profiles/web/node_modules。
 * @returns {string|null} node_modules 绝对路径；判不出来返回 null（调用方静默跳过）
 */
export function resolveNodeModulesRoot(env = process.env) {
  const home = resolveDshHome(env)
  if (!home) return null
  return join(home, 'profiles', 'web', 'node_modules')
}

/**
 * 本机安装形态判定。
 * @returns {{mode:'dev-link'|'package'|'missing'|'unknown', version?:string, detail:string}}
 */
export function detectModelInstallState(nodeModulesRoot) {
  const modelPath = join(nodeModulesRoot, 'dsh-aiyayi-model')
  let st = null
  try {
    st = lstatSync(modelPath)
  } catch {
    return { mode: 'missing', detail: 'dsh-aiyayi-model 不在 node_modules' }
  }
  if (st.isSymbolicLink()) {
    // dev-link（开发软链 → src 仓）：本机开发形态，绝不覆盖。
    return { mode: 'dev-link', detail: '软链（dev-link），跳过自举' }
  }
  if (st.isDirectory()) {
    const pkg = readPkgJson(modelPath)
    if (pkg?.version) return { mode: 'package', version: pkg.version, detail: `npm 实体包 ${pkg.version}` }
    return { mode: 'unknown', detail: '目录在但 package.json 读不出版本' }
  }
  return { mode: 'unknown', detail: `既非软链也非目录（${st.isFile() ? '文件' : st.nodeType()}）` }
}

/**
 * 版本比较（semver 三段数字， suf 忽略）：a>b → 1，a<b → -1，相等/不可比 → 0。
 * 不可比（含 null）一律按"不落后"处理——防版本字符串怪形态引发自举循环。
 */
export function compareVersions(a, b) {
  if (!a || !b) return 0
  const parse = (v) =>
    String(v).split('-')[0].split('.').slice(0, 3).map((n) => parseInt(n, 10))
  const pa = parse(a)
  const pb = parse(b)
  // 含非数字段（怪形态版本串）= 不可比 → 按"不落后"处理，防自举循环
  if (pa.some((n) => Number.isNaN(n)) || pb.some((n) => Number.isNaN(n))) return 0
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) > (pb[i] || 0)) return 1
    if ((pa[i] || 0) < (pb[i] || 0)) return -1
  }
  return 0
}

/**
 * 包内自带 tarball 定位与版本读取。
 * @returns {{path:string, version:string}|null} 没有或坏了返回 null（包旧/没打进——静默跳过）
 */
export function locateBundledTarball(moduleRoot = MODULE_ROOT) {
  const dir = join(moduleRoot, 'tools')
  try {
    if (!existsSync(dir)) return null
    const names = []
    for (const name of readdirSync(dir)) {
      if (/^dsh-aiyayi-model-(.+)\.tgz$/.test(name)) names.push(name)
    }
    if (!names.length) return null
    names.sort()
    const path = join(dir, names[names.length - 1])
    // tarball 里抽版本：命名约定 dsh-aiyayi-model-<ver>.tgz（发布自检保证）
    const m = names[names.length - 1].match(/^dsh-aiyayi-model-(.+)\.tgz$/)
    const version = m ? m[1] : null
    if (!version) return null
    return { path, version }
  } catch {
    return null
  }
}

/** 同版本自举最大尝试次数（超限放弃，防"坏 tgz 每次启动都空跑安装"循环；包内 tgz 换版本即重置）。 */
const MAX_ATTEMPTS = 5

/**
 * 组装自举判定（纯函数，测试友好）：给当前形态与包内 tarball，决定做不做。
 * @returns {{action:'install'|'skip', reason:string}}
 */
export function decideBootstrap(installed, tarball, marker, bundledPkgVersion) {
  if (!tarball) return { action: 'skip', reason: '包内无 model tarball（旧包或打包线缺步）' }
  // 判据①：安装意图账本（防循环的最硬闸）——
  //   同版本已装成（state=installed）→ skip；
  //   同版本尝试超限（attempts≥5，含失败/中断态）→ 放弃（等 tgz 版本变化重置）；
  //   running/failed 未超限 → 允许重试（失败必须能重试，否则一次网络抖动就永久瘸）。
  if (marker && marker.tarballVersion === tarball.version) {
    if (marker.state === 'installed') {
      return { action: 'skip', reason: `标志在（${marker.tarballVersion} 已装成）` }
    }
    if ((marker.attempts || 0) >= MAX_ATTEMPTS) {
      return { action: 'skip', reason: `同版本已试 ${marker.attempts} 次未成，放弃（等包内 tgz 换版）` }
    }
  }
  // 判据②：形态——dev-link / unknown 一律不碰（开发机红线：绝不覆盖软链）。
  if (installed.mode === 'dev-link') return { action: 'skip', reason: installed.detail }
  if (installed.mode === 'unknown') return { action: 'skip', reason: installed.detail }
  // 判据③：缺 → 装；在位但比包内旧 → 升级装。
  if (installed.mode === 'missing') return { action: 'install', reason: installed.detail }
  if (installed.mode === 'package' && compareVersions(installed.version, tarball.version) < 0) {
    return { action: 'install', reason: `在位 ${installed.version} < 包内 ${tarball.version}` }
  }
  return { action: 'skip', reason: `在位 ${installed.version} ≥ 包内 ${tarball.version}` }
}

/**
 * 原子写小文件（tmp + rename）。
 */
function atomicWrite(file, data) {
  const tmp = file + '.tmp'
  writeFileSync(tmp, data)
  renameSync(tmp, file)
}

/**
 * 落守卫标志（触发还原链守卫 ay-mig-pnpm.sh 下次拉起重装依赖链）——
 * 放进 node_modules 级别目录（DSH_HOME）。失败只返回 false 不抛。
 */
export function dropMigPending(dshHome) {
  try {
    mkdirSync(dshHome, { recursive: true })
    atomicWrite(join(dshHome, MIG_PENDING_NAME), String(Date.now()))
    return true
  } catch {
    return false
  }
}

/**
 * 清守卫状态文件（放行守卫：下次执行不再顶着上一轮的旧状态渲染）。
 */
export function clearMigGuardStatus(dshHome) {
  try {
    rmSync(join(dshHome, MIG_GUARD_STATUS_NAME), { force: true })
    return true
  } catch {
    return false
  }
}

/**
 * 异步装 model tarball 进 node_modules（1.30.13）。
 *
 * 主路=直接解包（model 零运行时依赖，tar 解包即完整安装；2026-12-13 实勘：
 * 本机 npm 11 在 proot 下 cacache 装 file: tgz 必 ENOENT——npm 缓存病，故 tar 为主）。
 * 备路=npm install tgz（装锁/平台钩子场景兜底，失败不影响主路已成的判定）。
 * 两者都试，任一成功即收；全程 Promise 不 reject。
 * @returns {Promise<{ok:boolean, way:string, detail:string}>}
 */
export function installModelTarball(tarballPath, nodeModulesRoot, timeoutMs = INSTALL_TIMEOUT_MS) {
  const modelDir = join(nodeModulesRoot, 'dsh-aiyayi-model')
  const runChild = (cmd, args, useShell) =>
    new Promise((done) => {
      let settled = false
      const finish = (ok, detail) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        done({ ok, detail })
      }
      const timer = setTimeout(() => finish(false, `超时（>${Math.round(timeoutMs / 1000)}s）`), timeoutMs)
      try {
        const child = spawn(cmd, args, {
          stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, shell: useShell,
        })
        let out = ''
        child.stdout.on('data', (d) => { out += d })
        child.stderr.on('data', (d) => { out += d })
        child.on('error', (e) => finish(false, `${cmd} spawn 失败: ${e?.message || e}`))
        child.on('close', (code) => {
          finish(code === 0, `exit=${code} ${String(out).slice(-200).replace(/\s+/g, ' ')}`)
        })
      } catch (e) {
        finish(false, `${cmd} spawn 异常: ${e?.message || e}`)
      }
    })

  return (async () => {
    // ── 主路：tar 直接解包（先清残目录，绝不碰软链——调用前 decideBootstrap 已挡）──
    try {
      rmSync(modelDir, { force: true, recursive: true })
    } catch { /* 清不掉就试覆盖解包 */ }
    mkdirSync(nodeModulesRoot, { recursive: true })
    mkdirSync(modelDir, { recursive: true })
    const tar = await runChild('tar', ['-xzf', resolve(tarballPath), '-C', modelDir, '--strip-components=1'], false)
    if (tar.ok) {
      const pkg = readPkgJson(modelDir)
      if (pkg?.version) return { ok: true, way: 'tar', detail: `解包 ${pkg.version} 完成` }
      // tgz 非 npm 形态（无 package/ 前缀，如手工 git archive）：--strip-components
      // 会把根级 package.json 剥丢——清场后按原样（不剥层）重解一次。
      try { rmSync(modelDir, { force: true, recursive: true }) } catch { /* 清不掉就试覆盖 */ }
      mkdirSync(modelDir, { recursive: true })
      const tar2 = await runChild('tar', ['-xzf', resolve(tarballPath), '-C', modelDir], false)
      const pkg2 = tar2.ok ? readPkgJson(modelDir) : null
      if (pkg2?.version) return { ok: true, way: 'tar', detail: `解包 ${pkg2.version} 完成（无前缀形态）` }
    }
    // ── 备路：npm install tgz（Windows 上 npm 是 .cmd 需 shell）──
    const npm = await runChild('npm', [
      'install', resolve(tarballPath), '--no-frozen-lockfile', '--no-audit', '--no-fund',
    ], process.platform === 'win32')
    return { ...npm, way: 'npm', ok: npm.ok && !!readPkgJson(modelDir)?.version }
  })()
}

/**
 * 自举主入口：判定 → 异步补装 → 落标志/清状态。全程不抛、不阻塞。
 * 由 lib/index.js apply() 挂钩（引擎启动早期）。测试可注入全参。
 * @returns {{action:'install'|'skip'|'error', reason:string}|null} 同步判定结果（null=环境判不出来）
 */
export function ensureModelInstalled(options = {}) {
  const env = options.env || process.env
  const moduleRoot = options.moduleRoot || MODULE_ROOT
  const result = { action: 'skip', reason: '' }
  try {
    const nodeModulesRoot = options.nodeModulesRoot || resolveNodeModulesRoot(env)
    if (!nodeModulesRoot) {
      result.reason = '安装位判不出来（无 DSH_HOME/HOME）'
      return result
    }
    const dshHome = options.dshHome || resolveDshHome(env) // 守卫标志根（与安装位同源解析，不倒推）
    const installed = detectModelInstallState(nodeModulesRoot)
    const tarball = locateBundledTarball(moduleRoot)
    let marker = null
    try {
      marker = JSON.parse(readFileSync(join(nodeModulesRoot, MARKER_FILE), 'utf8'))
    } catch { /* 无标志=没装过 */ }
    const decision = decideBootstrap(installed, tarball, marker, null)
    result.action = decision.action
    result.reason = decision.reason
    if (decision.action !== 'install') return result

    // 先落安装意图标志（进程中途死也不丢账；装失败由下次启动重试，attempts 计数）。
    try {
      atomicWrite(join(nodeModulesRoot, MARKER_FILE), JSON.stringify({
        startedAt: new Date().toISOString(), tarballVersion: tarball.version,
        attempts: (marker?.attempts || 0) + 1, state: 'running',
      }))
    } catch { /* 标志写失败不挡安装，靠版本判据兜 */ }

    // 异步补装（绝不等它）：装完落守卫标志，引擎重启后守卫/软链链路收尾。
    installModelTarball(tarball.path, nodeModulesRoot)
      .then((r) => {
        // 回执落账前现读盘上 marker（不用触发时的闭包值——防并发/延迟下把
        // 别处的 attempts 计数写回去，坏 tgz 场景永不达上限的隐患）。
        let latest = null
        try { latest = JSON.parse(readFileSync(join(nodeModulesRoot, MARKER_FILE), 'utf8')) } catch { /* 无账就用触发时的 */ }
        const attempts = Math.max(latest?.attempts || 0, marker?.attempts || 0)
        if (r.ok) {
          // 装成功 → 守卫标志 + 清守卫状态（还原链下次拉起收尾成真实包体）+ 账本置 installed。
          dropMigPending(dshHome)
          clearMigGuardStatus(dshHome)
          try {
            atomicWrite(join(nodeModulesRoot, MARKER_FILE), JSON.stringify({
              startedAt: latest?.startedAt ?? new Date().toISOString(), tarballVersion: tarball.version,
              attempts, state: 'installed', installedAt: new Date().toISOString(),
            }))
          } catch { /* 账本更新失败不影响已完成的安装 */ }
          console.log(`[self-boot] dsh-aiyayi-model ${tarball.version} 补装成功（way=${r.way}，${r.detail.slice(0, 120)}）；已落 ${MIG_PENDING_NAME}，重启引擎后守卫链收尾`)
        } else {
          // 失败也落账（state=failed）——attempts 递增超限由下次启动判定拦；
          // 清掉解包残目录（无 package.json 的残骸会让形态变 unknown 挡住重试路），
          // 下次启动形态回 missing，正常走重试。
          try {
            const modelDir = join(nodeModulesRoot, 'dsh-aiyayi-model')
            if (!readPkgJson(modelDir)) rmSync(modelDir, { force: true, recursive: true })
          } catch { /* 清理失败无害，形态判定会保守跳过 */ }
          try {
            atomicWrite(join(nodeModulesRoot, MARKER_FILE), JSON.stringify({
              startedAt: latest?.startedAt ?? new Date().toISOString(), tarballVersion: tarball.version,
              attempts, state: 'failed',
              lastError: r.detail.slice(0, 200), failedAt: new Date().toISOString(),
            }))
          } catch { /* 账本失败无害 */ }
          console.warn(`[self-boot] dsh-aiyayi-model 补装失败（不影响本体，下次启动重试）: ${r.detail}`)
        }
      })
      .catch((e) => console.warn('[self-boot] 补装链路异常（不影响本体）:', e))
    return result
  } catch (e) {
    // 硬性安全约束：任何失败只写日志，绝不影响 dsh-aiyayi 本体激活。
    result.action = 'error'
    result.reason = `${e?.message || e}`
    console.warn('[self-boot] 自举判定异常（不影响本体）:', e)
    return result
  }
}

/** 测试注入口（与 home.js __testing 同款惯例）。 */
export const __testing = {
  MODULE_ROOT,
  MARKER_FILE,
  INSTALL_TIMEOUT_MS,
  readPkgJson,
  atomicWrite,
}
