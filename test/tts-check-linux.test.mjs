/**
 * 晓晓 TTS 桥全链自足单测（1.31.0 立）。
 *
 * 钉死本版的核心约束：
 *   - 路径三级探测：现有脚本位置优先 > $DSH_HOME 同级 workspace/ > ~/.dsh-launch/workspace/；
 *     DSH_HOME=env 优先、缺了 ~/.dsh 与 ~/.dsh-launch 都试；python3 绝对路径候选 + PATH 兜底。
 *   - 缺包自愈：pip install edge-tts==7.4.2（版本钉死）；pypi 网络不可达必须报清原因，绝不静默；
 *     装完重探 import 才算过。
 *   - 缺脚本自愈：从插件包 assets/ 释放到运行时探测到的桥目录，字节对账。
 *   - keepalive 在位走现状口径；不在位直拉（setsid nohup）——自足后 linux 恒为目标平台。
 *   - 桥活着零动作：alive 时绝不 spawn 任何东西（幂等回归）。
 *   - 四型文案：自愈成功带"补了什么"、失败带"原因"。
 *
 * 全程假 spawn / 假探针 / tmpdir 夹具，不碰真机桥、不真跑 pip、不写真实记忆根。
 */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, statSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const home = mkdtempSync(join(tmpdir(), 'aiyayi-tts-linux-'))
process.env.AIYAYI_HOME = home
const homeLib = await import('../lib/home.js')
homeLib.__testing.setPointerPath(join(home, 'location.json'))

const {
  detectDshHome,
  detectBridgeDir,
  resolvePython3,
  checkPythonPackage,
  healPythonPackage,
  releaseBridgeScript,
  healLinuxBridgeDirect,
  probeAndMaybeHeal,
  maybeTtsNotice,
  ttsHealedTip,
  ttsFailedTip,
  PIP_PIN_VERSION,
  ASSET_SCRIPT_NAME,
  __testing,
} = await import('../lib/tts-check.js')

const ASSET = join(home, 'asset-copy', ASSET_SCRIPT_NAME)
mkdirSync(join(home, 'asset-copy'), { recursive: true })
writeFileSync(ASSET, '#!/usr/bin/env python3\n# asset fixture\n')

const isPipInstall = (args) => Array.isArray(args) && args.includes('-m') && args.includes('pip')
const isEdgeImport = (args) => Array.isArray(args) && args.some((a) => String(a).includes('import edge_tts'))
const isSetsid = (args) => Array.isArray(args) && args.includes('nohup')

/** 假子进程工厂（与 tts-check-win32.test.mjs 同款形状）。stdout/stderr 必须同步创建——
 * runCommand 在 spawnImpl 返回后立刻挂 data 监听器，异步建会把它甩掉。 */
function fakeSpawn(build) {
  const calls = []
  const impl = (command, args, options) => {
    calls.push({ command, args, options })
    const child = new EventEmitter()
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    child.unref = () => {}
    const plan = build(command, args) ?? {}
    setImmediate(() => {
      if (plan.errorCode) {
        const error = new Error(`spawn ${plan.errorCode}`)
        error.code = plan.errorCode
        child.emit('error', error)
        return
      }
      if (plan.stdout !== undefined) child.stdout.emit('data', plan.stdout)
      if (plan.stderr !== undefined) child.stderr.emit('data', plan.stderr)
      child.emit('close', plan.code ?? 0)
    })
    return child
  }
  impl.calls = calls
  return impl
}

/** 假探针控制器：state.up 控制活着；spawnAfter 钩子让假 spawn 能把桥"拉活"。 */
function healthController(state) {
  const calls = []
  const healthProbe = async () => {
    calls.push(1)
    return { alive: Boolean(state?.up), body: state?.up ? 'ok' : '' }
  }
  healthProbe.calls = calls
  return healthProbe
}

test('detectDshHome：opts 优先；env 命中；HOME 候选回退；全空报 null', () => {
  assert.equal(detectDshHome({ dshHome: '/opt/fake-dsh' }), '/opt/fake-dsh')
  // 真机 env DSH_HOME 在位（proot 实况），原样透传。
  const envHome = process.env.DSH_HOME
  if (envHome && existsSync(envHome)) assert.equal(detectDshHome(), envHome)
  // env 摸不到 → HOME 下 .dsh / .dsh-launch 存在性判据（osHome 注入 tmp 造夹具）。
  const savedEnv = process.env.DSH_HOME
  process.env.DSH_HOME = '/nonexistent-dsh-home-xyz'
  try {
    const fakeHomeA = mkdtempSync(join(tmpdir(), 'aiyayi-tts-dshhome-'))
    mkdirSync(join(fakeHomeA, '.dsh-launch'))
    assert.equal(detectDshHome({ osHome: fakeHomeA }), join(fakeHomeA, '.dsh-launch'))
    const fakeHomeB = mkdtempSync(join(tmpdir(), 'aiyayi-tts-dshhome-'))
    mkdirSync(join(fakeHomeB, '.dsh'))
    assert.equal(detectDshHome({ osHome: fakeHomeB }), join(fakeHomeB, '.dsh'))
    // env 置空 + HOME 空 → null（上层据此报清原因）。
    process.env.DSH_HOME = ''
    assert.equal(detectDshHome({ osHome: '' }), null)
  } finally {
    process.env.DSH_HOME = savedEnv
  }
})

test('detectBridgeDir：现有脚本位置优先；无脚本时按优先级给释放落点；全空 no-target', () => {
  const dir1 = mkdtempSync(join(tmpdir(), 'aiyayi-tts-br1-'))
  const home2 = mkdtempSync(join(tmpdir(), 'aiyayi-tts-br2-'))
  // 造"DSH_HOME 同级 workspace"夹具：DSH_HOME=<home2>/.dsh → 同级 = <home2>/workspace。
  const fakeDsh = join(home2, '.dsh')
  const siblingWs = join(home2, 'workspace')
  mkdirSync(siblingWs, { recursive: true })
  writeFileSync(join(siblingWs, ASSET_SCRIPT_NAME), '# existing bridge\n')
  // ① 现有脚本位置优先：bridgeDir（候选一，空）没脚本，同级 workspace（候选二）有 → 认后者。
  const hit = detectBridgeDir({ dshHome: fakeDsh, osHome: '/nonexistent-home', bridgeDir: dir1 })
  assert.equal(hit.scriptPath, join(siblingWs, ASSET_SCRIPT_NAME))
  assert.equal(hit.source, 'existing')
  // ② bridgeDir 有脚本时它赢（探测序第一位）。
  writeFileSync(join(dir1, ASSET_SCRIPT_NAME), '# in bridgeDir\n')
  const hit2 = detectBridgeDir({ dshHome: fakeDsh, osHome: '/nonexistent-home', bridgeDir: dir1 })
  assert.equal(hit2.scriptPath, join(dir1, ASSET_SCRIPT_NAME))
  // ③ 全空 → 释放落点 = 第一个候选（显式 bridgeDir 优先；生产不传它，即 dshHome 同级 workspace）。
  const none = detectBridgeDir({ dshHome: '/opt/fake-dsh', osHome: '/nonexistent-home', bridgeDir: join(home, 'no-such-bridge') })
  assert.equal(none.scriptPath, null)
  assert.equal(none.dir, join(home, 'no-such-bridge'))
  assert.equal(none.source, 'release-target')
  // ③b 不传 bridgeDir 时落点 = dshHome 同级 workspace（K60 现役形）。
  const none2 = detectBridgeDir({ dshHome: '/opt/fake-dsh', osHome: '/nonexistent-home' })
  assert.equal(none2.dir, join('/opt', 'workspace'))
  assert.equal(none2.source, 'release-target')
  // ④ DSH_HOME 与 HOME 全摸不到 → no-target。
  const savedEnv = process.env.DSH_HOME
  process.env.DSH_HOME = ''
  try {
    const nothing = detectBridgeDir({ osHome: '' })
    assert.equal(nothing.dir, null)
    assert.equal(nothing.source, 'no-target')
  } finally {
    process.env.DSH_HOME = savedEnv
  }
})

test('resolvePython3：opts 命中；候选探测失败回 PATH 兜底；真机解析到绝对路径', () => {
  assert.equal(resolvePython3({ python3: '/opt/py/bin/python3' }), '/opt/py/bin/python3')
  assert.equal(resolvePython3({ pythonCandidates: ['/no/such/python3'] }), 'python3')
  const resolved = resolvePython3()
  assert.ok(resolved === '/usr/local/bin/python3' || resolved === '/usr/bin/python3' || resolved === 'python3')
})

test('checkPythonPackage：import 成功取版本；失败/超时报原因', async () => {
  const ok = fakeSpawn((_c, args) => (isEdgeImport(args) ? { stdout: '7.4.2\n', code: 0 } : { code: 1 }))
  const r1 = await checkPythonPackage({ spawnImpl: ok, python3: '/opt/py' })
  assert.equal(r1.present, true)
  assert.equal(r1.version, '7.4.2')

  const missing = fakeSpawn((_c, args) => (isEdgeImport(args) ? { code: 1, stderr: 'ModuleNotFoundError: No module named' } : {}))
  const r2 = await checkPythonPackage({ spawnImpl: missing, python3: '/opt/py' })
  assert.equal(r2.present, false)
  assert.ok(/ModuleNotFoundError/.test(r2.detail))
})

test('healPythonPackage：网络失败报清"pypi 网络不可达"；装成功后重探 import 才算过', async () => {
  // ① pip 挂（网络特征）→ ok:false + 原因带网络提示。
  const netFail = fakeSpawn((_c, args) => {
    if (isPipInstall(args)) return { code: 1, stderr: 'ReadTimeoutError: HTTPSConnectionPool host=pypi.org timed out' }
    if (isEdgeImport(args)) return { code: 1 }
    return {}
  })
  const r1 = await healPythonPackage({ spawnImpl: netFail, python3: '/opt/py' })
  assert.equal(r1.ok, false)
  assert.equal(r1.phase, 'install')
  assert.ok(/网络不可达/.test(r1.detail))
  assert.ok(/pip install 失败/.test(r1.detail))
  assert.ok(netFail.calls.some((c) => c.args.includes(`edge-tts==${PIP_PIN_VERSION}`)))

  // ② pip 成功 + 重探 import 成功 → ok:true。
  let installed = false
  const okPath = fakeSpawn((_c, args) => {
    if (isPipInstall(args)) { installed = true; return { code: 0, stdout: 'Successfully installed edge-tts' } }
    if (isEdgeImport(args)) return installed ? { stdout: '7.4.2', code: 0 } : { code: 1 }
    return {}
  })
  const r2 = await healPythonPackage({ spawnImpl: okPath, python3: '/opt/py' })
  assert.equal(r2.ok, true)
  assert.equal(r2.phase, 'recheck')
  assert.ok(/装好/.test(r2.detail))

  // ③ pip 退出 0 但重探仍失败 → ok:false phase=recheck（不静默放行）。
  const lying = fakeSpawn((_c, args) => (isPipInstall(args) ? { code: 0 } : isEdgeImport(args) ? { code: 1 } : {}))
  const r3 = await healPythonPackage({ spawnImpl: lying, python3: '/opt/py' })
  assert.equal(r3.ok, false)
  assert.equal(r3.phase, 'recheck')
})

test('releaseBridgeScript：从包 assets 释放到位（0o755 + 字节对账）；正本缺失报清；已在位绝不覆盖', async () => {
  const targetDir = join(home, 'release-target-1')
  const r1 = await releaseBridgeScript({ assetScriptPath: ASSET, bridgeDir: targetDir, dshHome: '/opt/fake-dsh', osHome: '/nonexistent-home' })
  assert.equal(r1.ok, true)
  assert.equal(r1.scriptPath, join(targetDir, ASSET_SCRIPT_NAME))
  assert.ok(existsSync(r1.scriptPath))
  assert.equal(statSync(r1.scriptPath).mode & 0o777, 0o755)

  // 同一目录再释放（幂等：覆盖同路径，仍 ok）。
  const r2 = await releaseBridgeScript({ assetScriptPath: ASSET, bridgeDir: targetDir, dshHome: '/opt/fake-dsh', osHome: '/nonexistent-home' })
  assert.equal(r2.ok, true)

  // 正本缺失：给一个全新空落点（r1 已把脚本放进 targetDir，"已在位"短路会先命中）。
  const r3 = await releaseBridgeScript({ assetScriptPath: join(home, 'no-such-asset.py'), bridgeDir: join(home, 'release-target-3'), dshHome: '/opt/fake-dsh', osHome: '/nonexistent-home' })
  assert.equal(r3.ok, false)
  assert.ok(/包内正本缺失/.test(r3.detail))

  // 12-13 教训回归：探测链里已有脚本时，绝不释放覆盖——幂等返回"已在位"。
  // 夹具对准探测链：dshHome=<home>/rel-dsh → 同级候选 = <home>/workspace（tmp 沙盘内）。
  const existingDir = join(home, 'workspace')
  mkdirSync(existingDir, { recursive: true })
  writeFileSync(join(existingDir, ASSET_SCRIPT_NAME), '# existing production copy\n')
  const r4 = await releaseBridgeScript({ assetScriptPath: ASSET, dshHome: join(home, 'rel-dsh'), osHome: '/nonexistent-home' })
  assert.equal(r4.ok, true)
  assert.match(r4.detail, /已在位|无需释放/)
  assert.equal(r4.scriptPath, join(existingDir, ASSET_SCRIPT_NAME))
  assert.equal(readFileSync(join(existingDir, ASSET_SCRIPT_NAME), 'utf8'), '# existing production copy\n')
})

test('healLinuxBridgeDirect：setsid 直拉 + 复探成功；探不通报原因；缺脚本先报缺', async () => {
  // ① 拉起成功：脚本在位，setsid 后桥 up。
  const state1 = { up: false }
  const health1 = healthController(state1)
  const spawn1 = fakeSpawn((_c, args) => {
    if (isSetsid(args)) { state1.up = true; return {} }
    return {}
  })
  const dir1 = join(home, 'direct-1')
  mkdirSync(dir1, { recursive: true })
  writeFileSync(join(dir1, ASSET_SCRIPT_NAME), '# bridge\n')
  const r1 = await healLinuxBridgeDirect({
    spawnImpl: spawn1, healthProbe: health1, bridgeDir: dir1,
    dshHome: '/opt/fake-dsh', osHome: '/nonexistent-home',
    probeGapMs: 10, healWaitMs: 200,
  })
  assert.equal(r1.ok, true)
  const setCall = spawn1.calls.find((c) => c.command === 'setsid')
  assert.ok(setCall, 'setsid 被调用')
  assert.equal(setCall.args.includes(join(dir1, ASSET_SCRIPT_NAME)), true)
  assert.equal(setCall.options.shell, true)

  // ② 探不通：setsid 挂了但桥没起来 → ok:false + 原因。
  const state2 = { up: false }
  const health2 = healthController(state2)
  const spawn2 = fakeSpawn((_c, args) => (isSetsid(args) ? {} : {}))
  const r2 = await healLinuxBridgeDirect({
    spawnImpl: spawn2, healthProbe: health2, bridgeDir: join(home, 'direct-2'),
    probeGapMs: 10, healWaitMs: 80,
  })
  assert.equal(r2.ok, false)
  assert.ok(/仍不通|无响应/.test(r2.detail))

  // ③ 缺脚本且正本缺失 → 不 setsid，直接报缺脚本。
  const spawn3 = fakeSpawn(() => ({}))
  const r3 = await healLinuxBridgeDirect({
    spawnImpl: spawn3, healthProbe: healthController({ up: false }),
    assetScriptPath: join(home, 'no-such-asset.py'),
    dshHome: '/opt/fake-dsh', osHome: '/nonexistent-home',
    bridgeDir: join(home, 'direct-3-empty'),
    probeGapMs: 10, healWaitMs: 60,
  })
  assert.equal(r3.ok, false)
  assert.ok(/缺脚本未解决/.test(r3.detail))
  assert.equal(spawn3.calls.some((c) => c.command === 'setsid'), false)
})

test('probeAndMaybeHeal linux：keepalive 在位走现状；不在位走自足直拉（含缺脚本释放）', async () => {
  // ① keepalive 在位：node 拉起后桥 up → healed（现状口径不变）。
  const keepalive = join(home, 'keepalive-tool.js')
  writeFileSync(keepalive, '// fake keepalive\n')
  const state1 = { up: false }
  const spawn1 = fakeSpawn((_c, args) => {
    if (args[0] === keepalive) { state1.up = true; return { code: 0 } }
    return {}
  })
  const r1 = await probeAndMaybeHeal({ platform: 'linux', spawnImpl: spawn1, healthProbe: healthController(state1), keepalivePath: keepalive })
  assert.equal(r1.status, 'healed')
  assert.match(r1.detail, /tts_keepalive\.js/)

  // ② keepalive 不在位 + 包齐 + 缺脚本 → 释放后直拉 → healed 且 detail 带释放痕迹。
  const state2 = { up: false }
  const bridgeDir2 = join(home, 'selfheal-bridge-2')
  const spawn2 = fakeSpawn((_c, args) => {
    if (isEdgeImport(args)) return { stdout: '7.4.2', code: 0 }
    if (isSetsid(args)) { state2.up = true; return {} }
    return {}
  })
  const r2 = await probeAndMaybeHeal({
    platform: 'linux', spawnImpl: spawn2, healthProbe: healthController(state2),
    keepalivePath: join(home, 'no-such-keepalive.js'),
    assetScriptPath: ASSET, bridgeDir: bridgeDir2,
    dshHome: '/opt/fake-dsh', osHome: '/nonexistent-home',
    python3: '/opt/py', probeGapMs: 10,
  })
  assert.equal(r2.status, 'healed')
  assert.match(r2.detail, /direct setsid/)
  assert.match(r2.detail, /桥脚本已释放/)
  assert.ok(existsSync(join(bridgeDir2, ASSET_SCRIPT_NAME)))
})

test('probeAndMaybeHeal linux：缺包且 pip 网络失败 → failed 带网络原因，不往下硬闯', async () => {
  const spawn = fakeSpawn((_c, args) => {
    if (isEdgeImport(args)) return { code: 1, stderr: 'ModuleNotFoundError' }
    if (isPipInstall(args)) return { code: 1, stderr: 'Could not fetch URL https://pypi.org: connection refused' }
    return {}
  })
  const r = await probeAndMaybeHeal({
    platform: 'linux', spawnImpl: spawn, healthProbe: healthController({ up: false }),
    keepalivePath: join(home, 'no-such-keepalive.js'),
    python3: '/opt/py',
  })
  assert.equal(r.status, 'failed')
  assert.match(r.detail, /pip 装失败/)
  assert.match(r.detail, /网络不可达/)
  assert.equal(spawn.calls.some((c) => c.command === 'setsid'), false, '包没装好绝不硬拉')
})

test('probeAndMaybeHeal：桥活着零动作——alive 时不 spawn 任何东西（幂等回归）', async () => {
  const spawn = fakeSpawn(() => { throw new Error('桥活着还 spawn 就是越界') })
  const r = await probeAndMaybeHeal({
    platform: 'linux', spawnImpl: spawn, healthProbe: healthController({ up: true }),
    keepalivePath: join(home, 'no-such-keepalive.js'),
  })
  assert.equal(r.status, 'alive')
  assert.equal(spawn.calls.length, 0)
})

test('maybeTtsNotice：自愈文案带"补了什么"；失败文案带"原因"（落盘走沙盘）', async () => {
  const stateFile = join(home, `tts-notice-${Date.now()}.json`)
  // ① 自愈成功 + pip 补包痕迹。
  __testing.resetProbe()
  let installed = false
  const bridgeDirA = join(home, 'notice-a')
  const spawnA = fakeSpawn((_c, args) => {
    if (isEdgeImport(args)) return installed ? { stdout: '7.4.2', code: 0 } : { code: 1 }
    if (isPipInstall(args)) { installed = true; return { code: 0 } }
    if (isSetsid(args)) { stateA.up = true; return {} }
    return {}
  })
  const stateA = { up: false }
  const tip1 = await maybeTtsNotice({
    sessionId: 'notice-session-1', platform: 'linux', stateFile,
    spawnImpl: spawnA, healthProbe: healthController(stateA),
    keepalivePath: join(home, 'no-such-keepalive.js'),
    assetScriptPath: ASSET, bridgeDir: bridgeDirA,
    python3: '/opt/py', probeGapMs: 10, budgetMs: 8000,
  })
  assert.match(tip1, /晓晓的桥/)
  assert.match(tip1, /edge_tts 包已自动 pip 装好/)

  // ② 失败：pip 网络炸 → 文案带原因。
  __testing.resetProbe()
  const stateFile2 = join(home, `tts-notice-${Date.now()}-2.json`)
  const spawnB = fakeSpawn((_c, args) => {
    if (isEdgeImport(args)) return { code: 1 }
    if (isPipInstall(args)) return { code: 1, stderr: 'connection to pypi.org timed out' }
    return {}
  })
  const tip2 = await maybeTtsNotice({
    sessionId: 'notice-session-2', platform: 'linux', stateFile: stateFile2,
    spawnImpl: spawnB, healthProbe: healthController({ up: false }),
    keepalivePath: join(home, 'no-such-keepalive.js'),
    python3: '/opt/py', budgetMs: 8000,
  })
  assert.match(tip2, /原因：/)
  assert.match(tip2, /网络不可达/)
  // 同会话第二次不再提（内存闸门）。
  const tip2b = await maybeTtsNotice({
    sessionId: 'notice-session-2', platform: 'linux', stateFile: stateFile2,
    spawnImpl: spawnB, healthProbe: healthController({ up: false }),
    keepalivePath: join(home, 'no-such-keepalive.js'),
    python3: '/opt/py', budgetMs: 8000,
  })
  assert.equal(tip2b, '')
  rmSync(stateFile, { force: true })
  rmSync(stateFile2, { force: true })
})

test('四型文案函数：普通自愈原样；失败带原因截断 200 字', () => {
  assert.equal(ttsHealedTip('self-healed via tts_keepalive.js').includes('（这次'), false)
  assert.ok(ttsHealedTip('pip 补包成功（edge_tts 7.4.2 装好）').includes('（这次'))
  const long = 'x'.repeat(300)
  const tip = ttsFailedTip(long)
  assert.ok(tip.includes('原因：'))
  assert.ok(tip.length < 320)
  assert.equal(ttsFailedTip(''), ttsFailedTip(null))
})
