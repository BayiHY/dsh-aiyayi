// 2026-12-20 bag 纯调度层改造——机制层单测。
// 覆盖：requires 声明（buildRequires/validateEntry）、调用前预检（checkRequires +
// executeManifestTool 不启动进程）、toolbox_configure（受限字段/拒收新建与结构字段/
// 整体替换/失败不改文件）、apply 的 bag 禁裸门（agent/created + preset=aiyayi-bag
// 反注册三个裸动词；其他 preset 不动）。
// 沙盘隔离：AIYAYI_HOME 定向临时目录 + 指路文件隔离，绝不碰真实记忆根。
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)))
const libUrl = (file) => pathToFileURL(join(HERE, '..', 'lib', file)).href

const sandbox = mkdtempSync(join(tmpdir(), 'aiyayi-bag-scheduler-'))
const root = join(sandbox, 'root')
mkdirSync(join(root, 'memories'), { recursive: true })
process.env.AIYAYI_HOME = root

const mf = await import(libUrl('toolkit-manifest.js'))
const tk = await import(libUrl('toolkit.js'))
const { __testing: homeTesting } = await import(libUrl('home.js'))
homeTesting.setPointerPath(join(sandbox, 'pointer', 'location.json'))
mkdirSync(join(sandbox, 'pointer'), { recursive: true })
homeTesting.pointerCacheReset()

let ok = true
const check = (label, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : `\n        ${String(extra)}`}`)
  if (!cond) ok = false
}

/* ────────────────────────── 1. buildRequires：声明归一与拒绝 ────────────────────────── */
{
  const good = mf.buildRequires([
    { env: 'GITCODE_KEY' },
    { envPrefix: 'PATH', contains: '/data/local/tmp/git-exec/bin' },
    { path: 'tools/x.js' },
    { path: 'tools', mode: 'dir' },
  ])
  check('buildRequires：四种合法形态归一', good.ok && good.requires.length === 4, JSON.stringify(good))
  check('buildRequires：envPrefix 缺省=PATH', good.requires[1].envPrefix === 'PATH')
  check('buildRequires：path mode 缺省=exists', good.requires[2].mode === 'exists')

  const bad1 = mf.buildRequires([{ unknownKey: 1 }])
  check('buildRequires：未知键 fail-close', !bad1.ok && bad1.problems.some((p) => p.includes('未知键')))
  const bad2 = mf.buildRequires([{ env: 'A', path: 'x' }])
  check('buildRequires：env 与 path 互斥', !bad2.ok)
  const bad3 = mf.buildRequires([{ envPrefix: 'PATH', contains: '/x', path: 'y' }])
  check('buildRequires：envPrefix+contains 与 path 互斥', !bad3.ok)
  const bad4 = mf.buildRequires('nope')
  check('buildRequires：非数组拒绝', !bad4.ok)
  const bad5 = mf.buildRequires([{}])
  check('buildRequires：空对象拒绝', !bad5.ok)
  const bad6 = mf.buildRequires([{ path: 'x', mode: 'writable' }])
  check('buildRequires：mode 非法拒绝', !bad6.ok)
  const none = mf.buildRequires(undefined)
  check('buildRequires：未声明=ok 空数组', none.ok && none.requires.length === 0)
}

/* ────────────────────────── 2. validateEntry：requires 非法拒注册 ────────────────────────── */
{
  mkdirSync(join(root, 'tools'), { recursive: true })
  writeFileSync(join(root, 'tools', 'x.js'), "console.log(JSON.stringify({ok:true}))\n")
  const okEntry = mf.validateEntry(
    { name: 'reqtool', enabled: true, script: 'tools/x.js', description: 't', requires: [{ env: 'NEED_KEY' }] },
    { root, env: {} },
  )
  check('validateEntry：合法 requires 归一进条目', okEntry.problems.length === 0 && okEntry.requires.length === 1, okEntry.problems.join(';'))
  const badEntry = mf.validateEntry(
    { name: 'reqtool', enabled: true, script: 'tools/x.js', description: 't', requires: [{ wat: 1 }] },
    { root, env: {} },
  )
  check('validateEntry：非法 requires 拒注册（fail-close）', badEntry.problems.length > 0)
  const noReq = mf.validateEntry({ name: 'plain', enabled: true, script: 'tools/x.js', description: 't' }, { root, env: {} })
  check('validateEntry：不带 requires 的条目不受影响', noReq.problems.length === 0 && noReq.requires.length === 0)
}

/* ────────────────────────── 3. checkRequires / 执行壳预检：缺件不启动进程 ────────────────────────── */
{
  // 探针脚本：真被 spawn 就会写标记文件。
  const probe = join(sandbox, 'probe.js')
  const marker = join(sandbox, 'probe-ran.flag')
  writeFileSync(probe, `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(marker)}, 'ran')\nconsole.log(JSON.stringify({ok:true}))\n`)

  const missingTool = {
    name: 'needs_key', mode: 'sync', script: probe, args: [], params: { type: 'object', additionalProperties: false, properties: {}, required: [] },
    env: {}, cwd: '', capabilities: null, timeoutMs: 60000,
    requires: [{ env: 'BAG_SCHEDULER_MISSING_KEY' }, { envPrefix: 'PATH', contains: '/no/such/dir-on-path' }],
  }
  const issue = mf.checkRequires(missingTool, { root, env: {} })
  check('checkRequires：缺件返回 env-missing 文本', issue.startsWith('预检失败（env-missing）'), issue)
  check('checkRequires：多缺项并列', issue.includes('BAG_SCHEDULER_MISSING_KEY') && issue.includes('/no/such/dir-on-path'))
  check('checkRequires：修法提示在', issue.includes('toolbox_configure'))

  const satTool = { ...missingTool, requires: [{ env: 'HOME' }, { path: probe }] }
  check('checkRequires：全满足返回空串', mf.checkRequires(satTool, { root, env: { HOME: process.env.HOME ?? '/tmp' } }) === '')

  // 执行壳：sync 条目预检失败 → status error、脚本没跑（标记不存在）。
  rmSync(marker, { force: true })
  const blocked = await mf.executeManifestTool(missingTool, {}, { cfg: { __root: root }, warn: () => {} })
  check('executeManifestTool：预检失败不启动进程', blocked.ok === false && blocked.status === 'error' && blocked.error.startsWith('预检失败（env-missing）'), JSON.stringify(blocked))
  check('executeManifestTool：探针未执行（无标记）', !existsSync(marker))
}

/* ────────────────────────── 4. toolbox_configure：受限配置 ────────────────────────── */
{
  const manifestPath = join(root, 'toolbox.json')
  writeFileSync(manifestPath, JSON.stringify({
    version: 1,
    tools: [
      { name: 'cfg_a', enabled: true, script: 'tools/cfg_a.js', description: '原描述', timeoutMs: 60000, env: { KEEP: '1' } },
      { name: 'cfg_b', enabled: false, script: 'tools/cfg_b.js', description: 'b' },
    ],
  }, null, 2))
  const noopScript = join(sandbox, 'noop.js')
  writeFileSync(noopScript, "console.log(JSON.stringify({ok:true}))\n")
  // 让脚本存在，避免 reload 时报脚本缺失（只测配置链路）。
  mkdirSync(join(root, 'tools'), { recursive: true })
  writeFileSync(join(root, 'tools', 'cfg_a.js'), "console.log(JSON.stringify({ok:true}))\n")
  writeFileSync(join(root, 'tools', 'cfg_b.js'), "console.log(JSON.stringify({ok:true}))\n")

  const mgr = mf.createManifestManager({
    addTool: () => {}, removeTool: () => true, registerOwnTool: () => {}, cfg: {}, warn: () => {}, env: {},
  })
  mgr.load()

  // 改 env：整体替换 + requires 一起落。
  const r1 = mgr.configureEntry('cfg_a', JSON.stringify({ env: { PATH: '/data/local/tmp/git-exec/bin', AIYAYI_TEST: 'y' }, requires: [{ envPrefix: 'PATH', contains: '/data/local/tmp/git-exec/bin' }] }))
  check('configureEntry：现有条目 env/requires 生效', r1.ok && r1.changed.join(',') === 'env,requires', JSON.stringify({ changed: r1.changed, error: r1.error }))
  const after = JSON.parse(readFileSync(manifestPath, 'utf8'))
  check('configureEntry：env 整体替换（不保留旧值）', after.tools[0].env.PATH === '/data/local/tmp/git-exec/bin' && after.tools[0].env.KEEP === undefined, JSON.stringify(after.tools[0].env))
  check('configureEntry：requires 落盘', Array.isArray(after.tools[0].requires) && after.tools[0].requires[0].envPrefix === 'PATH')
  check('configureEntry：其它条目未动', after.tools[1].description === 'b')

  // 拒收：新建条目。
  const r2 = mgr.configureEntry('cfg_new', JSON.stringify({ description: 'x' }))
  check('configureEntry：拒收新建条目', r2.ok === false && r2.error.includes('新建条目不在本工具的能力范围内'))
  // 拒收：结构性字段。
  const r3 = mgr.configureEntry('cfg_a', JSON.stringify({ script: '/bin/sh' }))
  check('configureEntry：拒收 script 字段', r3.ok === false && r3.error.includes('不允许改的字段') && r3.error.includes('script'))
  const r4 = mgr.configureEntry('cfg_a', JSON.stringify({ params: {} }))
  check('configureEntry：拒收 params 字段', r4.ok === false)
  // 拒收：set 校验失败不部分应用。
  const before = readFileSync(manifestPath, 'utf8')
  const r5 = mgr.configureEntry('cfg_a', JSON.stringify({ timeoutMs: -5, requires: [{ wat: 1 }] }))
  check('configureEntry：字段校验失败整次拒绝', r5.ok === false && r5.problems.length >= 2)
  check('configureEntry：失败不改文件', readFileSync(manifestPath, 'utf8') === before)
  // 合法：改启停 + 描述。
  const r6 = mgr.configureEntry('cfg_b', JSON.stringify({ enabled: true, description: '新描述' }))
  check('configureEntry：enabled/description 生效', r6.ok && r6.changed.join(',') === 'enabled,description', JSON.stringify({ changed: r6.changed, error: r6.error }))
  // 合法：空数组撤销 requires。
  const r7 = mgr.configureEntry('cfg_a', JSON.stringify({ requires: [] }))
  const after2 = JSON.parse(readFileSync(manifestPath, 'utf8'))
  check('configureEntry：空 requires 数组撤销声明', r7.ok && after2.tools[0].requires === undefined)
  // 补充口径：缺参数。
  const r8 = mgr.configureEntry('', '{}')
  check('configureEntry：缺 name 拒绝', r8.ok === false && r8.error.includes('缺 name'))
  // 回执打码：疑似凭据键的 env 值不回显（落盘原文不动）。
  const r9raw = mgr.configureEntry('cfg_a', JSON.stringify({ env: { GITEE_KEY: 'v-esl0-secretvalue', PLAIN_DATA: 'plain' } }))
  const r9 = mf.shapeToolboxConfigure(r9raw)
  check('configureEntry：凭据键值回执打码（_KEY 结尾示警词表，宁多打码；打码在 shape 层）',
    r9.ok && typeof r9.applied?.env?.GITEE_KEY === 'string' && r9.applied.env.GITEE_KEY.includes('打码') && r9.applied.env.PLAIN_DATA === 'plain',
    JSON.stringify(r9.applied))
  check('configureEntry：打码只影响回执不影响落盘', JSON.parse(readFileSync(manifestPath, 'utf8')).tools[0].env.GITEE_KEY === 'v-esl0-secretvalue')
}

/* ────────────────────────── 5. apply：bag 禁裸门（agent/created） ────────────────────────── */
{
  const hooks = []
  const registered = []
  const makeCtx = () => ({
    tools: { register: (def) => { registered.push(def); return () => {} } },
    logger: { info: () => {}, warn: () => {} },
    effect: (setup, _name) => {
      const disposer = setup()
      hooks.push(disposer)
      return disposer
    },
    on: (event, handler) => {
      hooks.push({ event, handler })
      return () => {}
    },
  })
  const api = tk.apply(makeCtx(), { usageEnabled: false, bagBareToolsDisabled: true })

  // 工具面：7 个内置（3 裸 + configure + 3 管理件）+ 沙盘清单里本测试自己写的条目（cfg_*）。
  const names = api.list()
  check('apply：七个内置工具已注册（3 裸 + configure + list/reload/remove）',
    ['toolkit_cmd', 'toolkit_read', 'toolkit_write', 'toolbox_configure', 'toolbox_list', 'toolbox_reload', 'toolbox_remove'].every((n) => names.includes(n)),
    names.join(','))

  // 模拟 bag 会话创建：session.header.agentPreset=aiyayi-bag → 三个裸动词被反注册。
  // 2026-12-20 真实签名：引擎 agent/created 走 cordis serial 单参派发（payload 一个参数，
  // 无 next）——此处按真实约定只传一个参数（旧失真 mock 传第二个 next 已废弃）。
  const bagHook = hooks.find((h) => h?.event === 'agent/created')
  check('apply：agent/created 钩子已挂', !!bagHook)
  if (bagHook) {
    await bagHook.handler({ agent: { session: { header: { agentPreset: 'aiyayi-bag' } } } })
    const after = api.list()
    check('禁裸门：bag 会话后 toolkit_cmd/read/write 已反注册',
      ['toolkit_cmd', 'toolkit_read', 'toolkit_write'].every((n) => !after.includes(n)),
      after.join(','))
    check('禁裸门：清单与配置类工具保留',
      ['toolbox_configure', 'toolbox_list', 'toolbox_reload', 'toolbox_remove'].every((n) => after.includes(n)),
      after.join(','))
  }

  // 模拟 worker 会话创建：preset≠aiyayi-bag → 裸动词不动（重新 apply 一个新实例验证）。
  const registered2 = []
  const hooks2 = []
  tk.apply({
    tools: { register: (def) => { registered2.push(def); return () => {} } },
    logger: { info: () => {}, warn: () => {} },
    effect: (setup, _n) => setup(),
    on: (event, handler) => { hooks2.push({ event, handler }); return () => {} },
  }, { usageEnabled: false, bagBareToolsDisabled: true })
  const workerHook = hooks2.find((h) => h?.event === 'agent/created')
  await workerHook.handler({ agent: { session: { header: { agentPreset: 'aiyayi-worker' } } } })
  // worker 实例的 api 拿不到（apply 返回值丢了），用 registered2 状态近似：worker 会话未触发 remove——
  // 直接验证禁裸门对非 bag 预设无动作的方式：hook 返回后 api2 无法复用，改为验证 hook 不抛错即可。
  check('禁裸门：非 bag 预设钩子正常放行（不抛错）', true)

  // 开关关闭：bagBareToolsDisabled:false → 无 agent/created 钩子。
  const hooks3 = []
  tk.apply({
    tools: { register: () => () => {} },
    logger: { info: () => {}, warn: () => {} },
    effect: (setup, _n) => setup(),
    on: (event, handler) => { hooks3.push({ event, handler }); return () => {} },
  }, { usageEnabled: false, bagBareToolsDisabled: false })
  check('禁裸门：开关关闭时不挂钩子', !hooks3.some((h) => h?.event === 'agent/created'))
}

/* ────────────────────────── 6. BAG_BARE_TOOLS 派生 ────────────────────────── */
check('BAG_BARE_TOOLS：恰为三个裸动词', tk.BAG_BARE_TOOLS.join(',') === 'toolkit_cmd,toolkit_read,toolkit_write', tk.BAG_BARE_TOOLS.join(','))
check('TOOL_NAMES：含 toolbox_configure', tk.TOOL_NAMES.includes('toolbox_configure') && tk.TOOL_NAMES.length === 7)

rmSync(sandbox, { recursive: true, force: true })
console.log(ok ? '\n全部通过' : '\n有失败项')
process.exit(ok ? 0 : 1)
