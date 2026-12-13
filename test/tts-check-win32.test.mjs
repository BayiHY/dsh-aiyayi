/**
 * 晓晓 TTS 桥自愈分支单测（1.25.3 立，1.25.5 扩）。
 *
 * 钉死本版修复的核心约束：
 *   - win32 被识别为目标平台；桥活着时零动作（幂等，探活不 spawn 任何进程）
 *   - 桥挂了：读 HKCU Run 键拿桥命令 → WMI Win32_Process.Create 无窗拉起 → 复探 /health
 *   - ★PowerShell 5.1 兼容：pwsh 不存在时降级到 powershell.exe 也能完成整条自愈链
 *     （这正是旧 TODO 里"别照搬 spawn('pwsh')"要守住的点）
 *   - 其他平台 / keepalive 缺失仍按老口径跳过
 *   - 1.25.5：探活改 node 原生 http.get（治 proot 无 curl 的 ENOENT 假警报），
 *     单测经 opts.healthProbe 注入假探针（原 spawnImpl 的 curl 分支随之退役）；
 *     httpProbe 真探针另用本机 loopback echo server 回归五种口径。
 *
 * 全程假 spawn / 假探针 / loopback 端口，不碰真机注册表、不碰真机桥、不写真机记忆根。
 */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import net from 'node:net'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const home = mkdtempSync(join(tmpdir(), 'aiyayi-tts-win32-'))
process.env.AIYAYI_HOME = home
const homeLib = await import('../lib/home.js')
homeLib.__testing.setPointerPath(join(home, 'location.json'))

const {
  ttsTargetPlatform,
  probeBridge,
  probeAndMaybeHeal,
  httpProbe,
  healthBodyIsAlive,
  readWinBridgeCommand,
  healWinBridge,
  TTS_HEALED_TIP,
  __testing,
} = await import('../lib/tts-check.js')

const BRIDGE_CMD = '"C:\\Python\\pythonw.exe" "D:\\tools\\edge_tts_server.py"'

/**
 * 假子进程工厂。build(command, args) 返回 {stdout, code, errorCode}。
 * 返回对象带 .calls，记录每次 spawn 的 (command, args)。
 */
function fakeSpawn(build) {
  const calls = []
  const impl = (command, args, options) => {
    calls.push({ command, args, options })
    const child = new EventEmitter()
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.kill = () => { child.killed = true }
    child.killed = false
    const plan = build(command, args) ?? {}
    setImmediate(() => {
      if (plan.errorCode) {
        const error = new Error(`spawn ${plan.errorCode}`)
        error.code = plan.errorCode
        child.emit('error', error)
        return
      }
      if (plan.stdout !== undefined) child.stdout.emit('data', plan.stdout)
      child.emit('close', plan.code ?? 0)
    })
    return child
  }
  impl.calls = calls
  return impl
}

const isMajorProbe = (args) => Array.isArray(args) && args.some((a) => String(a).includes('PSVersionTable.PSVersion.Major'))
const isRunRead = (args) => Array.isArray(args) && args.some((a) => String(a).includes('Get-ItemProperty'))
const isWmi = (args) => Array.isArray(args) && args.some((a) => String(a).includes('Win32_Process'))

/**
 * 假探针控制器（1.25.5）：探活改 http 后，probeBridge 经 opts.healthProbe 注入。
 * 与 WMI 场景共用同一个 state 对象——WMI 拉起成功后 state.up=true，假探针随之报活，
 * 复探链路和真实现一致。
 */
function healthController({ state, upBody = 'ok', upBodyOverride = null } = {}) {
  const calls = []
  const healthProbe = async () => {
    calls.push(1)
    const up = Boolean(state?.up)
    const body = up ? (upBodyOverride ?? upBody) : ''
    return { alive: up && healthBodyIsAlive(body), body }
  }
  healthProbe.calls = calls
  return healthProbe
}

/** 简化夹具：pwsh 可用（7），桥初始 down，WMI 后 up。探活走 healthProbe 注入。 */
function scenario({ pwsh = '7', bridgeUp = false, wmiAfterUp = true, runValue = BRIDGE_CMD } = {}) {
  const state = { up: bridgeUp }
  const healthProbe = healthController({ state })
  const spawnImpl = fakeSpawn((command, args) => {
    if (command === 'pwsh' && isMajorProbe(args)) return { stdout: pwsh }
    if (command === 'powershell.exe' && isMajorProbe(args)) return { stdout: pwsh }
    if (isRunRead(args)) return { stdout: runValue }
    if (isWmi(args)) {
      if (wmiAfterUp) state.up = true
      return { stdout: '0,4321' }
    }
    return { stdout: '' }
  })
  return { spawnImpl, healthProbe, state }
}

test('平台判据：win32/linux 总是目标（1.31.0 自足口径）；其他平台跳过', () => {
  assert.equal(ttsTargetPlatform({ platform: 'win32' }).target, true)
  assert.equal(ttsTargetPlatform({ platform: 'darwin' }).target, false)
  // 1.31.0：linux 恒为目标；keepalive 缺失不再跳过（keepalive=null → 直拉分支）。
  const missing = ttsTargetPlatform({ platform: 'linux', keepalivePath: join(home, 'no-such-keepalive.js') })
  assert.equal(missing.target, true)
  assert.equal(missing.keepalive, null)
  const havePath = join(home, 'keepalive.js')
  writeFileSync(havePath, '// fake keepalive for platform test\n')
  const have = ttsTargetPlatform({ platform: 'linux', keepalivePath: havePath })
  assert.equal(have.target, true)
  assert.equal(have.keepalive, havePath)
})

test('健康体判据：纯文本 ok 与 JSON {"ok":true} 都认，别的都不认', () => {
  assert.equal(healthBodyIsAlive('ok'), true)
  assert.equal(healthBodyIsAlive('{"ok":true,"engine":"edge-tts 7.3.1","port":52123}'), true)
  assert.equal(healthBodyIsAlive('{"ok":false}'), false)
  assert.equal(healthBodyIsAlive('nonsense'), false)
  assert.equal(healthBodyIsAlive(''), false)
})

test('幂等：桥已活 → alive，探活零 spawn，不碰 PowerShell / WMI', async () => {
  __testing.resetProbe()
  const { spawnImpl, healthProbe } = scenario({ bridgeUp: true })
  const r = await probeAndMaybeHeal({ platform: 'win32', healthProbe, spawnImpl })
  assert.equal(r.status, 'alive')
  assert.equal(r.detail, '/health=ok')
  assert.equal(spawnImpl.calls.length, 0, '1.25.5 探活是 node 原生 http，不该 spawn 任何进程')
})

test('★桌面桥 JSON {"ok":true} 也算活，不触发无谓的 WMI 拉起', async () => {
  __testing.resetProbe()
  const state = { up: true }
  const healthProbe = healthController({ state, upBodyOverride: '{"ok":true,"engine":"edge-tts 7.3.1","port":52123}' })
  const spawnImpl = fakeSpawn(() => ({ stdout: '' }))
  const r = await probeAndMaybeHeal({ platform: 'win32', healthProbe, spawnImpl })
  assert.equal(r.status, 'alive', JSON.stringify(r))
  assert.equal(spawnImpl.calls.length, 0)
})

test('★httpProbe 真探针回归：200+ok / JSON / 非200 / 拒连 / 超时 五种口径', async () => {
  const okServer = net.createServer((socket) => {
    socket.on('data', () => socket.end('HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\n\r\nok'))
  })
  const jsonServer = net.createServer((socket) => {
    socket.on('data', () => socket.end('HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{"ok":true,"port":52123}'))
  })
  const deadServer = net.createServer((socket) => {
    socket.on('data', () => socket.end('HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\n\r\n'))
  })
  await new Promise((resolve) => { okServer.listen(0, '127.0.0.1', resolve) })
  await new Promise((resolve) => { jsonServer.listen(0, '127.0.0.1', resolve) })
  await new Promise((resolve) => { deadServer.listen(0, '127.0.0.1', resolve) })
  const urlOf = (srv) => `http://127.0.0.1:${srv.address().port}/health`
  try {
    const okR = await httpProbe({ healthUrl: urlOf(okServer), probeTimeoutMs: 1000 })
    assert.equal(okR.alive, true, JSON.stringify(okR))
    assert.equal(okR.statusCode, 200)

    const jsonR = await httpProbe({ healthUrl: urlOf(jsonServer), probeTimeoutMs: 1000 })
    assert.equal(jsonR.alive, true, JSON.stringify(jsonR))

    const deadR = await httpProbe({ healthUrl: urlOf(deadServer), probeTimeoutMs: 1000 })
    assert.equal(deadR.alive, false)
    assert.equal(deadR.statusCode, 503)

    const refused = await httpProbe({ healthUrl: 'http://127.0.0.1:1/health', probeTimeoutMs: 1000 })
    assert.equal(refused.alive, false)
    assert.ok(refused.err, '拒连要带 err 说明')

    const slowServer = net.createServer(() => { /* 故意不回 */ })
    await new Promise((resolve) => { slowServer.listen(0, '127.0.0.1', resolve) })
    const t0 = Date.now()
    const timeoutR = await httpProbe({ healthUrl: urlOf(slowServer), probeTimeoutMs: 300 })
    assert.equal(timeoutR.alive, false)
    assert.ok(timeoutR.err.includes('超时'), `应报超时：${timeoutR.err}`)
    assert.ok(Date.now() - t0 < 2000, '超时应被 timeout 参数掐住，不拖满')
    slowServer.close()
  } finally {
    okServer.close(); jsonServer.close(); deadServer.close()
  }
})

test('桥挂 → 走 WMI 拉起并复探，报 healed', async () => {
  __testing.resetProbe()
  const { spawnImpl, healthProbe } = scenario()
  const r = await probeAndMaybeHeal({ platform: 'win32', healthProbe, spawnImpl, winHealWaitMs: 200 })
  assert.equal(r.status, 'healed', JSON.stringify(r))
  assert.ok(spawnImpl.calls.some((c) => isWmi(c.args)), '应当调用 WMI Create')
  assert.ok(spawnImpl.calls.some((c) => isRunRead(c.args)), '应当读 HKCU Run 键')
})

test('★PowerShell 5.1 兼容：pwsh 不存在 → 降级 powershell.exe 仍完成自愈', async () => {
  __testing.resetProbe()
  const state = { up: false }
  const healthProbe = healthController({ state })
  const spawnImpl = fakeSpawn((command, args) => {
    if (command === 'pwsh' && isMajorProbe(args)) return { errorCode: 'ENOENT' }
    if (command === 'powershell.exe' && isMajorProbe(args)) return { stdout: '5' }
    if (command === 'powershell.exe' && (isRunRead(args) || isWmi(args))) {
      if (isWmi(args)) state.up = true
      return { stdout: isWmi(args) ? '0,5678' : BRIDGE_CMD }
    }
    return { stdout: '' }
  })
  const r = await probeAndMaybeHeal({
    platform: 'win32', healthProbe, spawnImpl, noFallback: true, winHealWaitMs: 200,
  })
  assert.equal(r.status, 'healed', JSON.stringify(r))
  assert.ok(spawnImpl.calls.some((c) => c.command === 'powershell.exe'), '应当降级到 powershell.exe')
})

test('没有 HKCU Run 键 → 干净失败，不硬拉、不抛错', async () => {
  __testing.resetProbe()
  const { spawnImpl, healthProbe } = scenario({ runValue: '' })
  const r = await probeAndMaybeHeal({ platform: 'win32', healthProbe, spawnImpl, winHealWaitMs: 100 })
  assert.equal(r.status, 'failed')
  assert.match(r.detail, /no bridge command/)
  assert.ok(!spawnImpl.calls.some((c) => isWmi(c.args)), '没桥命令时不应起 WMI')
})

test('★pwsh 在 PATH 时按命令名 spawn（不把 detectPwshVersion 的 via="path" 标签当命令）', async () => {
  __testing.resetProbe()
  const state = { up: false }
  const healthProbe = healthController({ state })
  const spawnImpl = fakeSpawn((command, args) => {
    // 明确拒绝把 "path" 当可执行命令——旧实现会在这里踩坑。
    if (command === 'path') throw new Error('command must not be the label "path"')
    if (command === 'pwsh') {
      if (isMajorProbe(args)) return { stdout: '7' }
      if (isRunRead(args)) return { stdout: BRIDGE_CMD }
      if (isWmi(args)) { state.up = true; return { stdout: '0,9999' } }
    }
    return { stdout: '' }
  })
  const r = await probeAndMaybeHeal({ platform: 'win32', healthProbe, spawnImpl, winHealWaitMs: 200 })
  assert.equal(r.status, 'healed', JSON.stringify(r))
  assert.ok(spawnImpl.calls.every((c) => c.command !== 'path'), '不得 spawn 标签 "path"')
})

test('readWinBridgeCommand 从 5.1 也能读回命令（UTF-16/GBK 解码口径不坏）', async () => {
  __testing.resetProbe()
  const spawnImpl = fakeSpawn((command, args) => {
    if (command === 'pwsh' && isMajorProbe(args)) return { errorCode: 'ENOENT' }
    if (command === 'powershell.exe' && isMajorProbe(args)) return { stdout: '5' }
    if (command === 'powershell.exe' && isRunRead(args)) return { stdout: BRIDGE_CMD }
    return { stdout: '' }
  })
  const r = await readWinBridgeCommand({ spawnImpl, noFallback: true })
  assert.equal(r.command, BRIDGE_CMD)
  assert.equal(r.source, 'windows-powershell')
})

test('healWinBridge WMI 失败 → 返回 ok:false 不抛错', async () => {
  __testing.resetProbe()
  const state = { up: false }
  const healthProbe = healthController({ state })
  const spawnImpl = fakeSpawn((command, args) => {
    if (command === 'pwsh' && isMajorProbe(args)) return { stdout: '7' }
    if (isRunRead(args)) return { stdout: BRIDGE_CMD }
    if (isWmi(args)) return { stdout: '5,0', code: 0 } // ReturnValue=5 = 权限拒绝
    return { stdout: '' }
  })
  const r = await healWinBridge({ healthProbe, spawnImpl, winHealWaitMs: 100 })
  assert.equal(r.ok, false)
  assert.match(r.detail, /WMI Create failed/)
})

test('probeBridge：healthProbe 注入直接放行，不再 spawn curl（1.25.5 回归）', async () => {
  const healthProbe = async () => ({ alive: true, body: 'ok' })
  const r = await probeBridge({ healthProbe })
  assert.equal(r.alive, true)
  assert.equal(r.body, 'ok')
  const r2 = await probeBridge({ healthProbe: async () => ({ alive: false, body: '' }) })
  assert.equal(r2.alive, false)
})

test('TTS_HEALED_TIP 仍是给 agent 转述的口吻（文案守卫）', () => {
  assert.match(TTS_HEALED_TIP, /晓晓的桥/)
  assert.match(TTS_HEALED_TIP, /不用做什么/)
})
