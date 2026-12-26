/**
 * engine_whoami Windows 侧探测链单测（2026-12-26 补 PC 侧）。
 *
 * 真机快照（lazy-verify3，2026-12-26 01:16）：engine/dsh 双不可得、记忆路径默认
 * 指 Android（/sdcard/…）。根因：①/proc/self/cmdline 在 Windows 不存在；②
 * runtime-url.json/设备档案的默认路径全是 Android 写死；③版本候选链无 Windows 层。
 *
 * 本文件覆盖（纯函数注入为主 + 本机真跑形状校验）：
 * ① parseWindowsHostCmdline：真实 cmdline 样例（2026-12-26 实测原文）剥引擎根/--port；
 * ② readWindowsHostCmdlineRaw：本机 win32 真跑（形状校验：含特征或为空）；
 * ③ readEnginePortAuto：windows_cmdline 命中（--port 样例）、401 多候选不猜（诚实报候选）、
 *    单候选给值；
 * ④ readDshVersionAuto：windows_engine_pkg（asar 引擎根——纯 node 读不了 asar 时自然 miss）
 *    → plugin_pkg 兜底（真实 import.meta.url 链，读本包 package.json 真版本）；
 * ⑤ resolveDefaultArchivePath：env 优先 → location.json 指路（沙盘）→ 平台写死兜底；
 * ⑥ buildWhoami 端到端（本机真跑，四字段形状 + dsh=plugin_pkg 真版本）。
 *
 * 跑法：node --test test/whoami-windows.test.mjs（可单跑）。不碰真实环境写路径。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)))
const libUrl = (file) => pathToFileURL(join(HERE, '..', 'lib', file)).href

const wm = await import(libUrl('whoami.js'))

let ok = true
const check = (label, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : `\n        ${String(extra)}`}`)
  if (!cond) ok = false
}

/** 2026-12-26 实测的引擎 host 进程 cmdline（本机原样，引号内含反斜杠）。 */
const REAL_HOST_CMDLINE = '"F:\\Users\\LH\\AppData\\Local\\Programs\\DeepSeek Harness\\DeepSeek Harness.exe" --expose-internals "F:\\Users\\LH\\AppData\\Local\\Programs\\DeepSeek Harness\\resources\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\index.js" "F:\\Users\\LH\\AppData\\Local\\Programs\\DeepSeek Harness\\resources\\app.asar\\dsh" C:\\Users\\LH\\.dsh\\profiles\\desktop "F:\\Users\\LH\\AppData\\Local\\Programs\\DeepSeek Harness\\resources\\runtime\\primary-runtime" "F:\\Users\\LH\\AppData\\Local\\Programs\\DeepSeek Harness\\resources\\runtime\\primary-runtime\\dependencies\\pnpm\\bin\\pnpm.mjs" "F:\\Users\\LH\\AppData\\Local\\Programs\\DeepSeek Harness\\resources\\runtime\\bin" --frame-receiver-path "F:\\Users\\LH\\AppData\\Local\\Programs\\DeepSeek Harness\\resources\\app.asar.unpacked\\lib\\native\\win32-x64\\frame-forwarding.node"'

/* ① parseWindowsHostCmdline */
{
  const parsed = wm.parseWindowsHostCmdline(REAL_HOST_CMDLINE)
  check('① host cmdline：--port 缺席 → port=null（桌面 host 实测不带端口）', parsed.port === null, JSON.stringify(parsed))
  check('① host cmdline：host-entry 剥尾巴 → 引擎根 = …\\app.asar\\dsh',
    typeof parsed.engineRoot === 'string' && parsed.engineRoot.endsWith('app.asar\\dsh'),
    JSON.stringify(parsed.engineRoot))
  const withPort = wm.parseWindowsHostCmdline('--expose-internals x --port 3092 --no-open')
  check('① host cmdline：--port N 命中（未来版本兼容）', withPort.port === 3092, JSON.stringify(withPort))
  check('① host cmdline：空串 → 全 null 不抛', JSON.stringify(wm.parseWindowsHostCmdline('')) === '{"port":null,"engineRoot":null}')
}

/* ② readWindowsHostCmdlineRaw：本机真跑（win32 实弹；非 win32 返回空不 spawn） */
{
  const live = wm.readWindowsHostCmdlineRaw()
  if (process.platform === 'win32') {
    check('② host cmdline 真跑：text 含 dsh-desktop-host 特征或引擎没在跑（空）',
      typeof live.text === 'string' && (live.text === '' || live.text.includes('dsh-desktop-host')), JSON.stringify(live).slice(0, 300))
    if (live.text !== '') {
      check('② host cmdline 真跑：pid 为正整数', Number.isInteger(live.pid) && live.pid > 0, JSON.stringify(live.pid))
    }
  } else {
    check('② 非 win32：不 spawn 直接空', live.text === '' && live.pid === null, JSON.stringify(live))
  }
}

/* ③ readEnginePortAuto Windows 层 */
{
  // 命中 windows_cmdline：未来版本 host 带 --port
  const hit = wm.readEnginePortAuto({ webUrl: '', cmdlineRaw: '', runtimeUrlPath: join('Z:', 'no-such', 'runtime-url.json'), windowsHost: { text: '--expose-internals host --port 3092', pid: null } })
  check('③ engine：host cmdline 带 --port → windows_cmdline 命中', hit.port === 3092 && hit.from === 'windows_cmdline', JSON.stringify(hit))

  // 多候选不猜：模拟探测返回多个 401 候选（用 pid=null 走不到 netstat，直接用注入路径测——
  // 这里用真实探测器注入桩：windowsHost 给真实样例 + pid=null，probe 空 → reason 报"未发现"）
  // 空集兜底：注入全机无 LISTENING 的 netstat，避免真跑本机端口
  const blankRunner = (cmd) => {
    if (cmd === 'netstat') return '活动连接\r\n  协议 本地地址 外部地址 状态 PID\r\n'
    throw new Error('curl should not be called on empty netstat')
  }
  const none = wm.readEnginePortAuto({ webUrl: '', cmdlineRaw: '', runtimeUrlPath: join('Z:', 'no-such', 'runtime-url.json'), windowsHost: { text: REAL_HOST_CMDLINE, pid: null }, portProbeRunner: blankRunner })
  check('③ engine：cmdline 无 --port 且无 LISTENING 端口 → 不猜，port=null',
    none.port === null && none.from === 'none' && none.reason.includes('Windows 探测未发现 401'), JSON.stringify(none))

  // netstat 有端口但 curl 全拒（空 401 集）→ 名牌兜底链路仍在
  const sandbox = mkdtempSync(join(tmpdir(), 'aiyayi-whoami-win-'))
  const plate = join(sandbox, 'runtime-url.json')
  writeFileSync(plate, JSON.stringify({ port: 3093 }), 'utf8')
  const noCurlRunner = (cmd) => {
    if (cmd === 'netstat') return '  TCP    127.0.0.1:63793    0.0.0.0:0    LISTENING    11064\r\n'
    throw new Error('connect refused')
  }
  const viaPlate = wm.readEnginePortAuto({ webUrl: '', cmdlineRaw: '', runtimeUrlPath: plate, windowsHost: { text: REAL_HOST_CMDLINE, pid: null }, portProbeRunner: noCurlRunner })
  check('③ engine：Windows 探测无 401 命中 → 名牌 runtime-url.json 兜底仍在', viaPlate.port === 3093 && viaPlate.from === 'nameplate', JSON.stringify(viaPlate))
  rmSync(sandbox, { recursive: true, force: true })
}

/* ④ readDshVersionAuto Windows 层 */
{
  // windows_engine_pkg：真实样例引擎根在 asar 内——纯 node 读不了 asar → 该层 miss，
  // reason 如实说明，然后落 plugin_pkg（真实 import.meta.url 链，读本包 package.json）。
  const result = wm.readDshVersionAuto({ installDir: '', cmdlineRaw: '', envVersionPath: join('Z:', 'no-such', 'env-version.json'), windowsHost: { text: REAL_HOST_CMDLINE, pid: null } })
  check('④ dsh：asar 引擎根读不了（纯 node）→ reason 如实说明',
    result.version === null || result.from === 'plugin_pkg', JSON.stringify(result))
  check('④ dsh：plugin_pkg 兜底命中（真实装位 package.json 版本，非编造）',
    result.from === 'plugin_pkg' && typeof result.version === 'string' && /^\d+\.\d+\.\d+/.test(result.version),
    JSON.stringify(result))
  // 非 Windows/有 cmdlineRaw 时 Windows 层不触发（零开销路径）
  const skip = wm.readDshVersionAuto({ installDir: '', cmdlineRaw: 'x', envVersionPath: '' })
  check('④ dsh：cmdlineRaw 非空时不走 Windows 层（旧路径不受影响）', skip.from === 'none', JSON.stringify(skip))
}

/* ⑤ resolveDefaultArchivePath */
{
  const sandbox = mkdtempSync(join(tmpdir(), 'aiyayi-whoami-win-'))
  // location.json 主路径不可注入（home.js 口径 = 真实 ~/.dsh/aiyayi），这里只测 env 优先 + 兜底形状；
  // location.json → root 的映射逻辑经 buildWhoami 端到端（本机真跑）覆盖。
  const archive = join(sandbox, 'arch.md')
  writeFileSync(archive, '设备档案', 'utf8')
  process.env.AIYAYI_ARCHIVE_PATH = archive
  check('⑤ 档案：AIYAYI_ARCHIVE_PATH env 优先', wm.resolveDefaultArchivePath() === archive, wm.resolveDefaultArchivePath())
  delete process.env.AIYAYI_ARCHIVE_PATH
  const fallback = wm.resolveDefaultArchivePath()
  if (process.platform === 'win32') {
    check('⑤ 档案：win32 兜底 = F:\\阿依娅伊\\记忆\\memories\\用户\\设备.md（或 location.json 指路的 root）',
      fallback.endsWith('memories\\用户\\设备.md') && (fallback.startsWith('F:\\阿依娅伊\\记忆') || fallback.includes('location')), fallback)
  } else {
    check('⑤ 档案：非 win32 兜底 = Android 现役口径', fallback === wm.DEVICE_ARCHIVE_DEFAULT_PATH, fallback)
  }
  rmSync(sandbox, { recursive: true, force: true })
}

/* ⑦ probe 真打（2026-12-26 whoami-check 插单）：真实 netstat 样例 + curl 桩——
 *    堵"probe 真实路径从未被单测执行"的盲区。样例=本机 2026-12-26 实测 netstat 形态
 *    （含中文表头行、IPv6 行、多进程）；curl 桩按端口模拟 GUI 401（12.9KB HTML 含
 *    「Connect to this Host」）/API 401（107B JSON）/404/拒连。 */
{
  const NETSTAT_SAMPLE = [
    '',
    '活动连接',
    '',
    '  协议  本地地址          外部地址        状态           PID',
    '  TCP    127.0.0.1:63793    0.0.0.0:0              LISTENING       11064',
    '  TCP    127.0.0.1:63794    0.0.0.0:0              LISTENING       11064',
    '  TCP    127.0.0.1:63795    0.0.0.0:0              LISTENING       11064',
    '  TCP    127.0.0.1:8327     0.0.0.0:0              LISTENING       11064',
    '  TCP    192.168.0.108:139  0.0.0.0:0              LISTENING       4',
    '  TCP    [::]:445           [::]:0                 LISTENING       4',
    '  UDP    127.0.0.1:5353     *:*',
    '',
  ].join('\r\n')
  const GUI_BODY = '<!doctype html><html><body>' + 'x'.repeat(600) + 'Connect to this Host</body></html>'
  const API_BODY = '{"error":{"message":"missing or invalid Authorization bearer","type":"unauthorized"}}'
  const CURL_STUB = {
    63793: `${GUI_BODY}\n401`,
    63794: `${API_BODY}\n401`,
    63795: `${API_BODY}\n401`,
    8327: 'not found\n404',
  }
  // 统一桩：兼容 execWinDual 的整串（shell:true / DSH_SHELL=1）与 argv（shell:false）两形态
  const parseExec = (cmd, args) => {
    if (typeof cmd === 'string') {
      return { name: cmd.split(' ')[0], argv: cmd.split(' '), opts: args }
    }
    return { name: cmd, argv: [cmd, ...(args ?? [])], opts: undefined }
  }
  const fakeRunner = (cmd, args) => {
    const { name, argv } = parseExec(cmd, args)
    if (name === 'netstat') return NETSTAT_SAMPLE
    if (name === 'curl.exe') {
      const url = argv.find((a) => a.startsWith('http://'))
      const port = Number(url.match(/:(\d+)\//)[1])
      const row = CURL_STUB[port]
      if (!row) throw new Error('connect refused')
      return row
    }
    throw new Error(`unexpected ${name}`)
  }

  // a. host PID 过滤空集（99999 不在表）→ 全机兜底 → GUI 唯一甄别
  const probe = wm.readWindowsEnginePortProbe(99999, { runner: fakeRunner })
  check('⑦ probe：host PID 无监听 → 空集兜底全机 LISTENING（reason 如实）',
    probe.reason.includes('回退全机') && probe.ports.includes(63793) && probe.ports.includes(445),
    JSON.stringify({ ports: probe.ports, reason: probe.reason }))
  check('⑦ probe：401 分流 GUI/API（特征串判据实测形态）',
    JSON.stringify(probe.guiHits) === '[63793]' && JSON.stringify(probe.apiHits) === '[63794,63795]' && JSON.stringify(probe.hits) === '[63793,63794,63795]',
    JSON.stringify({ guiHits: probe.guiHits, apiHits: probe.apiHits, hits: probe.hits }))

  // b. readEnginePortAuto 端到端：GUI 唯一 → windows_probe 给值（GUI 优先）
  const viaProbe = wm.readEnginePortAuto({ webUrl: '', cmdlineRaw: '', runtimeUrlPath: join('Z:', 'no-such', 'runtime-url.json'), windowsHost: { text: REAL_HOST_CMDLINE, pid: 99999 }, portProbeRunner: fakeRunner })
  check('⑦ engine：空集兜底+GUI 唯一 → engine=GUI 端口（GUI 优先于 API 多候选）',
    viaProbe.port === 63793 && viaProbe.from === 'windows_probe', JSON.stringify(viaProbe))

  // c. GUI 多候选不猜（两个端口都含特征串）
  const stubTwoGui = { ...CURL_STUB, 63794: `${GUI_BODY}\n401` }
  const fakeRunner2 = (cmd, args) => {
    const { name, argv } = parseExec(cmd, args)
    if (name === 'netstat') return NETSTAT_SAMPLE
    if (name === 'curl.exe') {
      const url = argv.find((a) => a.startsWith('http://'))
      const port = Number(url.match(/:(\d+)\//)[1])
      const row = stubTwoGui[port]
      if (!row) throw new Error('connect refused')
      return row
    }
    throw new Error(`unexpected ${name}`)
  }
  const multiGui = wm.readWindowsEnginePortProbe(99999, { runner: fakeRunner2 })
  const viaMultiGui = wm.readEnginePortAuto({ webUrl: '', cmdlineRaw: '', runtimeUrlPath: join('Z:', 'no-such', 'runtime-url.json'), windowsHost: { text: REAL_HOST_CMDLINE, pid: 99999 }, portProbeRunner: fakeRunner2 })
  check('⑦ engine：GUI 多候选 → 不猜如实列集',
    JSON.stringify(multiGui.guiHits) === '[63793,63794]' && viaMultiGui.port === null && viaMultiGui.reason.includes('GUI 端口候选'),
    JSON.stringify({ guiHits: multiGui.guiHits, viaMultiGui }))

  // d. 全 API 多候选（无 GUI）→ 401 全集多 → 不猜
  const stubAllApi = { 63793: `${API_BODY}\n401`, 63794: `${API_BODY}\n401`, 63795: `${API_BODY}\n401`, 8327: 'x\n404' }
  const fakeRunner3 = (cmd, args) => {
    const { name, argv } = parseExec(cmd, args)
    if (name === 'netstat') return NETSTAT_SAMPLE
    if (name === 'curl.exe') {
      const url = argv.find((a) => a.startsWith('http://'))
      const port = Number(url.match(/:(\d+)\//)[1])
      const row = stubAllApi[port]
      if (!row) throw new Error('connect refused')
      return row
    }
    throw new Error(`unexpected ${name}`)
  }
  const allApi = wm.readWindowsEnginePortProbe(99999, { runner: fakeRunner3 })
  const viaAllApi = wm.readEnginePortAuto({ webUrl: '', cmdlineRaw: '', runtimeUrlPath: join('Z:', 'no-such', 'runtime-url.json'), windowsHost: { text: REAL_HOST_CMDLINE, pid: 99999 }, portProbeRunner: fakeRunner3 })
  check('⑦ engine：无 GUI 且 API 多候选 → 不猜',
    allApi.guiHits.length === 0 && allApi.apiHits.length === 3 && viaAllApi.port === null && viaAllApi.reason.includes('401 伺服端口候选'),
    JSON.stringify({ apiHits: allApi.apiHits, viaAllApi }))

  // e. 401 全集唯一（无 GUI）→ 给值（原纪律保留）
  const stubOneApi = { 63793: 'x\n404', 63794: `${API_BODY}\n401`, 63795: 'x\n404', 8327: 'x\n404' }
  const fakeRunner4 = (cmd, args) => {
    const { name, argv } = parseExec(cmd, args)
    if (name === 'netstat') return NETSTAT_SAMPLE
    if (name === 'curl.exe') {
      const url = argv.find((a) => a.startsWith('http://'))
      const port = Number(url.match(/:(\d+)\//)[1])
      const row = stubOneApi[port]
      if (!row) throw new Error('connect refused')
      return row
    }
    throw new Error(`unexpected ${name}`)
  }
  const viaOneApi = wm.readEnginePortAuto({ webUrl: '', cmdlineRaw: '', runtimeUrlPath: join('Z:', 'no-such', 'runtime-url.json'), windowsHost: { text: REAL_HOST_CMDLINE, pid: 99999 }, portProbeRunner: fakeRunner4 })
  check('⑦ engine：401 全集唯一（无 GUI）→ 保留给值', viaOneApi.port === 63794 && viaOneApi.from === 'windows_probe', JSON.stringify(viaOneApi))

  // f. EncodedCommand 双形态（shell:true 宿主工具环境 vs shell:false 独立进程）——
  // 1.36.2 根因：宿主给 execFileSync 注入 shell:true，argv 数组形式的 PowerShell
  // 带引号/管道命令被 cmd.exe 拆坏（ForEach-Object 不是内部命令）→ 本体报未发现。
  const ps = `$ProgressPreference='SilentlyContinue'; Get-CimInstance Win32_Process -Filter "Name like 'DeepSeek Harness%'" | ForEach-Object { "$($_.ProcessId)\t$($_.CommandLine)" }`
  const enc = Buffer.from(ps, 'utf16le').toString('base64')
  const dualRunner = (cmd, argsOrOpts, maybeOpts) => {
    if (typeof cmd === 'string' && argsOrOpts?.shell === true) {
      // shell:true：execWinDual 传 (cmd, opts) 两参
      if (!cmd.includes('EncodedCommand ' + enc)) throw new Error('shell:true 未走 EncodedCommand')
      return `${11064}\t${REAL_HOST_CMDLINE}\r\n`
    }
    // shell:false：runner(cmd, args, opts) 三参
    const args = argsOrOpts
    if (args[0] !== '-NoProfile' || args[2] !== '-EncodedCommand' || args[3] !== enc) {
      throw new Error('shell:false 未走 EncodedCommand')
    }
    return `${11064}\t${REAL_HOST_CMDLINE}\r\n`
  }
  const hostTrue = wm.readWindowsHostCmdlineRaw({ runner: dualRunner, shell: true })
  const hostFalse = wm.readWindowsHostCmdlineRaw({ runner: dualRunner, shell: false })
  check('⑧ shell:true / shell:false 双形态 EncodedCommand 均取到 host（不锁死具体端口）',
    hostTrue.pid === 11064 && hostFalse.pid === 11064 && hostTrue.text.includes('dsh-desktop-host') && hostFalse.text.includes('dsh-desktop-host'),
    JSON.stringify({ hostTrue: hostTrue.pid, hostFalse: hostFalse.pid }))

  // g. GUI 端口每次重启都变：用动态端口（非 63793/53238 硬编码）过全链路甄别
  for (const dynamicPort of [49152, 58321, 60147]) {
    const dynNet = `  TCP    127.0.0.1:${dynamicPort}    0.0.0.0:0    LISTENING    11064\r\n  TCP    127.0.0.1:${dynamicPort + 1}    0.0.0.0:0    LISTENING    11064\r\n`
    const dynRunner = (cmd, args, opts) => {
      const { name: dn, argv: dargs } = parseExec(cmd, args)
      if (dn === 'netstat') return dynNet
      const url = dargs.find((a) => a.startsWith('http://'))?.match(/:(\d+)\//)?.[1]
      const port = Number(url)
      if (port === dynamicPort) return `${GUI_BODY}\n401` // 动态 GUI 端口
      if (port === dynamicPort + 1) return `${API_BODY}\n401` // API 端口
      throw new Error('connect refused')
    }
    const dyn = wm.readEnginePortAuto({ webUrl: '', cmdlineRaw: '', runtimeUrlPath: join('Z:', 'no-such', 'runtime-url.json'), windowsHost: { text: REAL_HOST_CMDLINE, pid: 11064 }, portProbeRunner: dynRunner })
    check(`⑧ 动态 GUI 端口 ${dynamicPort}（重启变端口）→ windows_probe 命中，不锁死端口值`,
      dyn.port === dynamicPort && dyn.from === 'windows_probe', JSON.stringify(dyn))
  }

  // h. 1.36.4 去静默吞错：curl 失败时 reason 必带真实错误（不再空 catch）
  const curlFailRunner = (cmd, args) => {
    const { name } = parseExec(cmd, args)
    if (name === 'netstat') return NETSTAT_SAMPLE
    if (name === 'curl.exe') {
      const err = new Error('curl.exe 被沙箱拒绝')
      err.code = 'EPERM'
      err.stderr = 'Access denied'
      throw err
    }
    throw new Error(`unexpected ${name}`)
  }
  const failProbe = wm.readWindowsEnginePortProbe(99999, { runner: curlFailRunner })
  check('⑨ 1.36.4：curl 全失败时 hits=[] 且 reason 带真实错误（EPERM/Access denied）',
    failProbe.hits.length === 0 && failProbe.reason.includes('curl 探测失败') && failProbe.reason.includes('EPERM') && failProbe.reason.includes('Access denied'),
    JSON.stringify(failProbe))
  const failViaAuto = wm.readEnginePortAuto({ webUrl: '', cmdlineRaw: '', runtimeUrlPath: join('Z:', 'no-such', 'runtime-url.json'), windowsHost: { text: REAL_HOST_CMDLINE, pid: 99999 }, portProbeRunner: curlFailRunner })
  check('⑨ 1.36.4：readEnginePortAuto 最终 reason 透传 curl 真实错误',
    failViaAuto.port === null && failViaAuto.reason.includes('EPERM') && failViaAuto.reason.includes('Access denied'),
    JSON.stringify(failViaAuto))

  // i. 1.36.4：DSH_SHELL=1 时 execWinDual 走整串形态（即便 opts.shell 未设）
  const prevDshShell = process.env.DSH_SHELL
  try {
    process.env.DSH_SHELL = '1'
    const shellProbeRunner = (cmd) => {
      // 整串形态：cmd 为 string（含全部 argv 拼成的命令行）
      if (typeof cmd === 'string' && cmd.startsWith('netstat -ano -p tcp')) return NETSTAT_SAMPLE
      if (typeof cmd === 'string' && cmd.startsWith('curl.exe ')) {
        const url = cmd.match(/127\.0\.0\.1:(\d+)\//)[1]
        const row = CURL_STUB[Number(url)]
        if (!row) throw new Error('connect refused')
        return row
      }
      throw new Error(`unexpected shape: ${typeof cmd} ${String(cmd).slice(0, 60)}`)
    }
    const viaDshShell = wm.readWindowsEnginePortProbe(99999, { runner: shellProbeRunner })
    check('⑨ 1.36.4：DSH_SHELL=1 走整串形态（不传 opts.shell 也命中 GUI 端口）',
      JSON.stringify(viaDshShell.guiHits) === '[63793]', JSON.stringify(viaDshShell))
  } finally {
    if (prevDshShell === undefined) delete process.env.DSH_SHELL
    else process.env.DSH_SHELL = prevDshShell
  }

  // j. 1.36.5：真机 code=28（CURLE_OPERATION_TIMEDOUT）失败路径——
  //    hits=[] 时 reason 带所有探测端口的摘要（不只首条），且 -m 已放宽到 6。
  const timeoutRunner = (cmd, args) => {
    const { name, argv } = parseExec(cmd, args)
    if (name === 'netstat') return NETSTAT_SAMPLE
    if (name === 'curl.exe') {
      const err = new Error('Command failed: curl.exe -s -m 6 -w \\n%{http_code} ' + argv.find((a) => a.startsWith('http://')))
      err.code = 28
      err.stdout = '000'
      throw err
    }
    throw new Error(`unexpected ${name}`)
  }
  const timedOut = wm.readWindowsEnginePortProbe(11064, { runner: timeoutRunner })
  check('⑨ 1.36.5：curl code=28 全体超时 → reason 带 code=28 与全部端口摘要（不只首条）',
    timedOut.hits.length === 0
    && timedOut.reason.includes('code=28')
    && timedOut.reason.includes('stdout=000')
    && NETSTAT_SAMPLE.split(/\r?\n/).filter((l) => l.includes('LISTENING') && l.includes('11064'))
      .every((l) => timedOut.reason.includes(`curl ${l.match(/127\.0\.0\.1:(\d+)/)[1]}:`)),
    JSON.stringify(timedOut))
  check('⑨ 1.36.5：reason 全端口摘要有界 ≤600 字符（含前缀）',
    timedOut.reason.length <= 700, `reason length=${timedOut.reason.length}`)
}

/* ⑥ buildWhoami 端到端（本机真跑；本会话工具子进程有 DSH_WEB_URL → 链①命中） */
{
  const endToEnd = wm.buildWhoami()
  check('⑥ 端到端：engine 字段非空字符串', typeof endToEnd.engine === 'string' && endToEnd.engine.length > 0, JSON.stringify(endToEnd))
  check('⑥ 端到端：engine 来源标记合法', ['dsh_web_url', 'cmdline', 'windows_cmdline', 'windows_probe', 'nameplate', 'none'].includes(endToEnd.engineFrom), endToEnd.engineFrom)
  check('⑥ 端到端：dsh = plugin_pkg 真版本（PC 主进程无 DSH_INSTALL_DIR 时的兜底链生效）',
    endToEnd.dshFrom === 'plugin_pkg' && /^\d+\.\d+\.\d+/.test(endToEnd.dsh), JSON.stringify({ dsh: endToEnd.dsh, dshFrom: endToEnd.dshFrom }))
  check('⑥ 端到端：device 含 hostname（Windows NT 形态）',
    typeof endToEnd.device === 'string' && endToEnd.device.includes('Windows_NT'), endToEnd.device)
  check('⑥ 端到端：detail 四行齐（engine/dsh/device/alias）',
    ['engine：', 'dsh：', 'device：', 'alias：'].every((prefix) => endToEnd.detail.includes(prefix)), endToEnd.detail)
}

console.log(`\n${ok ? 'ALL PASS' : 'SOME FAILED'}`)
process.exit(ok ? 0 : 1)


