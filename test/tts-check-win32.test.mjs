/**
 * 晓晓 TTS 桥 win32 自愈分支单测（1.25.3）。
 *
 * 钉死本版修复的核心约束：
 *   - win32 被识别为目标平台；桥活着时零动作（幂等，只起 curl）
 *   - 桥挂了：读 HKCU Run 键拿桥命令 → WMI Win32_Process.Create 无窗拉起 → 复探 /health
 *   - ★PowerShell 5.1 兼容：pwsh 不存在时降级到 powershell.exe 也能完成整条自愈链
 *     （这正是旧 TODO 里"别照搬 spawn('pwsh')"要守住的点）
 *   - 其他平台 / keepalive 缺失仍按老口径跳过
 *
 * 全程假 spawn，不碰真机注册表、不碰真机桥、不写真机记忆根。
 */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const home = mkdtempSync(join(tmpdir(), 'aiyayi-tts-win32-'))
process.env.AIYAYI_HOME = home
const homeLib = await import('../lib/home.js')
homeLib.__testing.setPointerPath(join(home, 'location.json'))

const {
  ttsTargetPlatform,
  probeAndMaybeHeal,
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

const isHealth = (args) => Array.isArray(args) && args.some((a) => String(a).includes('/health'))
const isMajorProbe = (args) => Array.isArray(args) && args.some((a) => String(a).includes('PSVersionTable.PSVersion.Major'))
const isRunRead = (args) => Array.isArray(args) && args.some((a) => String(a).includes('Get-ItemProperty'))
const isWmi = (args) => Array.isArray(args) && args.some((a) => String(a).includes('Win32_Process'))

/** 简化夹具：pwsh 可用（7），桥初始 down，WMI 后 up。 */
function scenario({ pwsh = '7', bridgeUp = false, wmiAfterUp = true, runValue = BRIDGE_CMD } = {}) {
  const state = { up: bridgeUp }
  const spawnImpl = fakeSpawn((command, args) => {
    if (isHealth(args)) return { stdout: state.up ? 'ok' : '' }
    if (command === 'pwsh' && isMajorProbe(args)) return { stdout: pwsh }
    if (command === 'powershell.exe' && isMajorProbe(args)) return { stdout: pwsh }
    if (isRunRead(args)) return { stdout: runValue }
    if (isWmi(args)) {
      if (wmiAfterUp) state.up = true
      return { stdout: '0,4321' }
    }
    return { stdout: '' }
  })
  return { spawnImpl, state }
}

test('平台判据：win32 总是目标；其他平台跳过；linux 缺 keepalive 跳过', () => {
  assert.equal(ttsTargetPlatform({ platform: 'win32' }).target, true)
  assert.equal(ttsTargetPlatform({ platform: 'darwin' }).target, false)
  const missing = ttsTargetPlatform({ platform: 'linux', keepalivePath: join(home, 'no-such-keepalive.js') })
  assert.equal(missing.target, false)
  assert.equal(missing.reason, 'keepalive-missing')
})

test('健康体判据：纯文本 ok 与 JSON {"ok":true} 都认，别的都不认', () => {
  assert.equal(healthBodyIsAlive('ok'), true)
  assert.equal(healthBodyIsAlive('{"ok":true,"engine":"edge-tts 7.3.1","port":52123}'), true)
  assert.equal(healthBodyIsAlive('{"ok":false}'), false)
  assert.equal(healthBodyIsAlive('nonsense'), false)
  assert.equal(healthBodyIsAlive(''), false)
})

test('幂等：桥已活 → alive，只起 curl，不碰 PowerShell / WMI', async () => {
  __testing.resetProbe()
  const { spawnImpl } = scenario({ bridgeUp: true })
  const r = await probeAndMaybeHeal({ platform: 'win32', spawnImpl })
  assert.equal(r.status, 'alive')
  assert.equal(r.detail, '/health=ok')
  assert.ok(spawnImpl.calls.every((c) => c.command === 'curl'), '桥活着时不该起 PowerShell/WMI')
})

test('★桌面桥 JSON {"ok":true} 也算活，不触发无谓的 WMI 拉起', async () => {
  __testing.resetProbe()
  const state = { up: true }
  const spawnImpl = fakeSpawn((command, args) => {
    if (isHealth(args)) return { stdout: state.up ? '{"ok":true,"engine":"edge-tts 7.3.1","port":52123}' : '' }
    return { stdout: '' }
  })
  const r = await probeAndMaybeHeal({ platform: 'win32', spawnImpl })
  assert.equal(r.status, 'alive', JSON.stringify(r))
  assert.ok(spawnImpl.calls.every((c) => c.command === 'curl'))
})

test('桥挂 → 走 WMI 拉起并复探，报 healed', async () => {
  __testing.resetProbe()
  const { spawnImpl } = scenario()
  const r = await probeAndMaybeHeal({ platform: 'win32', spawnImpl, winHealWaitMs: 200 })
  assert.equal(r.status, 'healed', JSON.stringify(r))
  assert.ok(spawnImpl.calls.some((c) => isWmi(c.args)), '应当调用 WMI Create')
  assert.ok(spawnImpl.calls.some((c) => isRunRead(c.args)), '应当读 HKCU Run 键')
})

test('★PowerShell 5.1 兼容：pwsh 不存在 → 降级 powershell.exe 仍完成自愈', async () => {
  __testing.resetProbe()
  const state = { up: false }
  const spawnImpl = fakeSpawn((command, args) => {
    if (isHealth(args)) return { stdout: state.up ? 'ok' : '' }
    if (command === 'pwsh' && isMajorProbe(args)) return { errorCode: 'ENOENT' }
    if (command === 'powershell.exe' && isMajorProbe(args)) return { stdout: '5' }
    if (command === 'powershell.exe' && (isRunRead(args) || isWmi(args))) {
      if (isWmi(args)) state.up = true
      return { stdout: isWmi(args) ? '0,5678' : BRIDGE_CMD }
    }
    return { stdout: '' }
  })
  const r = await probeAndMaybeHeal({
    platform: 'win32', spawnImpl, noFallback: true, winHealWaitMs: 200,
  })
  assert.equal(r.status, 'healed', JSON.stringify(r))
  assert.ok(spawnImpl.calls.some((c) => c.command === 'powershell.exe'), '应当降级到 powershell.exe')
})

test('没有 HKCU Run 键 → 干净失败，不硬拉、不抛错', async () => {
  __testing.resetProbe()
  const { spawnImpl } = scenario({ runValue: '' })
  const r = await probeAndMaybeHeal({ platform: 'win32', spawnImpl, winHealWaitMs: 100 })
  assert.equal(r.status, 'failed')
  assert.match(r.detail, /no bridge command/)
  assert.ok(!spawnImpl.calls.some((c) => isWmi(c.args)), '没桥命令时不应起 WMI')
})

test('★pwsh 在 PATH 时按命令名 spawn（不把 detectPwshVersion 的 via="path" 标签当命令）', async () => {
  __testing.resetProbe()
  const state = { up: false }
  const spawnImpl = fakeSpawn((command, args) => {
    if (isHealth(args)) return { stdout: state.up ? 'ok' : '' }
    // 明确拒绝把 "path" 当可执行命令——旧实现会在这里踩坑。
    if (command === 'path') throw new Error('command must not be the label "path"')
    if (command === 'pwsh') {
      if (isMajorProbe(args)) return { stdout: '7' }
      if (isRunRead(args)) return { stdout: BRIDGE_CMD }
      if (isWmi(args)) { state.up = true; return { stdout: '0,9999' } }
    }
    return { stdout: '' }
  })
  const r = await probeAndMaybeHeal({ platform: 'win32', spawnImpl, winHealWaitMs: 200 })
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
  const spawnImpl = fakeSpawn((command, args) => {
    if (isHealth(args)) return { stdout: '' }
    if (command === 'pwsh' && isMajorProbe(args)) return { stdout: '7' }
    if (isRunRead(args)) return { stdout: BRIDGE_CMD }
    if (isWmi(args)) return { stdout: '5,0', code: 0 } // ReturnValue=5 = 权限拒绝
    return { stdout: '' }
  })
  const r = await healWinBridge({ spawnImpl, winHealWaitMs: 100 })
  assert.equal(r.ok, false)
  assert.match(r.detail, /WMI Create failed/)
})

test('TTS_HEALED_TIP 仍是给 agent 转述的口吻（文案守卫）', () => {
  assert.match(TTS_HEALED_TIP, /晓晓的桥/)
  assert.match(TTS_HEALED_TIP, /不用做什么/)
})
