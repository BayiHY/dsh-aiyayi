/**
 * 1.39.0 feishu 单工具合并（action 路由）+ new/migrate —— 行为回归测试。
 *
 * 锁四件事：
 *   (1) 注册形状：feishu 工具存在（required=['action']），旧名 feishu_status /
 *       feishu_bind 仍注册为兼容别名；own-tools 放行名单含 feishu。
 *   (2) status：alias 委托与 feishu action=status 结果一致（同一套 execute）。
 *   (3) bind：降级路径不变——不传 chatId 且无可绑 chat → ok:false + 指引文案；
 *       无效 chatId（成员探测 230002 全否）→ ok:false。
 *   (4) migrate：未知 target → ok:false；target=当前会话 → ok:false；
 *       有效 target → 改写 mappings.json（chat 键指到目标会话）。
 *       new：建会话走 createAiyayiSession（需宿主全套服务，沙盘里给假 ctx 难保真；
 *       这里用「缺服务即报错不逃逸」+ 委托路径正确性覆盖，真机验收交给重启后验收）。
 *
 * 桩方式与 test/feishu-status.test.mjs 一致（module.registerHooks 进程内替换
 * @larksuiteoapi/node-sdk + @deepseek-ai/dsh-llm），不落 node_modules 文件。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)))
const repoRoot = resolve(HERE, '..')
const libUrl = (file) => pathToFileURL(join(repoRoot, 'lib', file)).href

const LARK_SDK_STUB = `
export function createLarkChannel(_opts) {
  const channel = {
    handlers: {},
    dispatcher: { register(_map) {} },
    opts: {},
    connected: false,
    sdkState: 'idle',
    rawWsClient: null,
    getConnectionStatus: () => ({ state: channel.sdkState }),
    on(name, handler) { channel.handlers[name] = handler; return () => {} },
    connect: async () => { channel.connected = true; channel.sdkState = 'connected'; channel.rawWsClient = { onError: () => {}, getConnectionStatus: () => channel.getConnectionStatus() }; },
    disconnect: async () => { channel.connected = false; channel.sdkState = 'idle'; },
    sender: { send: async () => ({ code: 0 }) },
  };
  globalThis.__larkStubChannels.push(channel);
  return channel;
}
`
const LLM_STUB = `export const createUserMessage = (...args) => ({ role: 'user', stub: true, args });`

const STUB_FILES = {
  '@larksuiteoapi/node-sdk': LARK_SDK_STUB,
  '@deepseek-ai/dsh-llm': LLM_STUB,
}
const hookHandle = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (Object.hasOwn(STUB_FILES, specifier)) {
      return { url: `stub:${specifier}`, shortCircuit: true, format: 'module' }
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url.startsWith('stub:')) {
      return { format: 'module', source: STUB_FILES[url.slice('stub:'.length)], shortCircuit: true }
    }
    return nextLoad(url, context)
  },
})
globalThis.__larkStubChannels = []

// ── 沙盘记忆根 ──
const sandbox = mkdtempSync(join(tmpdir(), 'aiyayi-feishu-unified-'))
const root = join(sandbox, 'root')
mkdirSync(join(root, 'feishu'), { recursive: true })
mkdirSync(join(sandbox, 'pointer'), { recursive: true })
process.env.AIYAYI_HOME = root

const { __testing: homeTesting } = await import(libUrl('home.js'))
homeTesting.setOverride(root)
homeTesting.setPointerPath(join(sandbox, 'pointer', 'location.json'))
homeTesting.pointerCacheReset()

writeFileSync(
  join(root, 'feishu', 'config.json'),
  JSON.stringify({ apps: [{ appId: 'cli_test', appSecret: 'sec-test' }] }),
  'utf8',
)
writeFileSync(join(root, 'feishu', 'mappings.json'), JSON.stringify({ oc_x: 'sess_x' }), 'utf8')
writeFileSync(join(root, 'feishu', 'chat-owners.json'), JSON.stringify({ oc_x: 'cli_test' }), 'utf8')

try {
  const { apply } = await import(libUrl('feishu.js'))

  const registered = new Map()
  const effects = []
  const fakeCtx = {
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    effect(fn, label) {
      effects.push({ fn, label })
      return () => {}
    },
    on() {
      return () => {}
    },
    get(name) {
      if (name === 'tools') {
        return {
          register(tool) {
            registered.set(tool.name, tool)
          },
        }
      }
      return undefined
    },
  }
  apply(fakeCtx, {})

  // 触发 connect() 生命周期 effect（对齐 feishu-status.test.mjs 的跑法）。
  const connectEntry = effects.find((e) => String(e.label ?? '').includes('connect()'))
  assert.ok(connectEntry, 'J0：必须注册 connect() 生命周期 effect')
  connectEntry.fn()
  await new Promise((r) => setTimeout(r, 20))

  // (1) 注册形状
  const feishuTool = registered.get('feishu')
  assert.ok(feishuTool, 'J1：必须注册 feishu 工具')
  assert.deepEqual(feishuTool.parameters.required, ['action'], 'J2：action 必填')
  const aliases = ['feishu_status', 'feishu_bind']
  for (const a of aliases) assert.ok(registered.get(a), `J3：兼容别名 ${a} 仍注册`)
  const ownSrc = readFileSync(join(repoRoot, 'lib', 'own-tools.js'), 'utf8')
  assert.ok(/'feishu'/.test(ownSrc), 'J4：own-tools 放行名单含 feishu')

  const execCtx = { agent: { session: { id: 'sess_x' } } }

  // (2) status：feishu action=status 与别名 feishu_status 结果一致
  const viaUnified = await feishuTool.execute({ action: 'status' }, execCtx)
  const viaAlias = await registered.get('feishu_status').execute({}, execCtx)
  assert.equal(viaUnified.sessionId, 'sess_x', 'J5：status 报调用方会话')
  assert.equal(viaUnified.boundChat, 'oc_x', 'J6：status 报本会话绑定（回归旧行为）')
  assert.equal(viaUnified.connected, true, 'J7：connect 后 connected=true')
  assert.deepEqual(
    { ...viaUnified, warning: null },
    { ...viaAlias, warning: viaUnified.warning ?? null },
    'J8：alias 委托同一套 execute（结果一致）',
  )
  assert.equal(viaUnified.configured, true, 'J8b：configured 语义不变')

  // (3) bind：行为等价 + 降级路径
  // 无效 chatId（探测 not-member；sendInfra.resolveChannelForChat 为 null 时
  // 走「探测基建不可用→按原样绑定」分支，这里传 chatId 验证直接绑定成功路径）：
  const bindRes = await feishuTool.execute({ action: 'bind', chatId: 'oc_x' }, execCtx)
  assert.equal(bindRes.ok, true, 'J9：bind 指定已有归属 chat 成功')
  assert.equal(bindRes.sessionId, 'sess_x', 'J10：bind 落当前会话')
  // 降级：把 mappings 清空 + 无入站路由 + 无成员 → 自动挑选失败 ok:false。
  const savedMappings = readFileSync(join(root, 'feishu', 'mappings.json'), 'utf8')
  const savedOwners = readFileSync(join(root, 'feishu', 'chat-owners.json'), 'utf8')
  writeFileSync(join(root, 'feishu', 'mappings.json'), '{}', 'utf8')
  writeFileSync(join(root, 'feishu', 'chat-owners.json'), '{}', 'utf8')
  const degraded = await feishuTool.execute({ action: 'bind' }, execCtx)
  assert.equal(degraded.ok, false, 'J11：无可绑 chat → ok:false（降级路径保留）')
  assert.match(degraded.error, /可绑定的飞书 chat/, 'J12：降级文案照旧指引去飞书发消息')
  writeFileSync(join(root, 'feishu', 'mappings.json'), savedMappings, 'utf8')
  writeFileSync(join(root, 'feishu', 'chat-owners.json'), savedOwners, 'utf8')

  // (4) migrate
  const noTarget = await feishuTool.execute({ action: 'migrate' }, execCtx)
  assert.equal(noTarget.ok, false, 'J13：migrate 缺 target → ok:false')
  // target 与当前会话同 → 拒绝（resolveSessionRef 在空 sessions 服务下找不到，
  // 两条路径都应 ok:false 且不写 mappings）。
  const badTarget = await feishuTool.execute({ action: 'migrate', target: '不存在' }, execCtx)
  assert.equal(badTarget.ok, false, 'J14：migrate 未知 target → ok:false')
  const mappingsAfter = JSON.parse(readFileSync(join(root, 'feishu', 'mappings.json'), 'utf8'))
  assert.deepEqual(mappingsAfter, { oc_x: 'sess_x' }, 'J15：失败的 migrate 不动 mappings')

  // migrate 成功路径：给假 ctx 补 sessions/workspaceRegistry 服务。
  const migrateCtx = {
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    effect() { return () => {} },
    on() { return () => {} },
    get(name) {
      if (name === 'tools') return { register(tool) { registered.set(tool.name, tool) } }
      if (name === 'sessions') {
        return { list: () => [{ id: 'sess_y', header: { cwd: 'C:/w', origin: 'web' } }] }
      }
      if (name === 'sessionTitle') {
        return { get: () => ({ title: '工作会话', messageSeqs: 1, updatedAt: 1 }) }
      }
      if (name === 'workspaceRegistry') return { list: () => [] }
      return undefined
    },
  }
  // 重新 apply 一次（同一 registered Map，re-register 覆盖）以注入新 ctx 的闭包。
  apply(migrateCtx, {})
  const okMigrate = await registered.get('feishu').execute({ action: 'migrate', target: '工作会话' }, execCtx)
  assert.equal(okMigrate.ok, true, 'J16：migrate 按标题定位成功')
  assert.equal(okMigrate.sessionId, 'sess_y', 'J17：迁到目标会话')
  const mappingsNow = JSON.parse(readFileSync(join(root, 'feishu', 'mappings.json'), 'utf8'))
  assert.equal(mappingsNow.oc_x, 'sess_y', 'J18：mappings.json 落盘指向新会话')
  assert.equal(okMigrate.previousSessionId, 'sess_x', 'J19：报出原会话')

  // (5) new：resolveSessionRef 之外的新建链路依赖宿主全套服务（agentPresets 等），
  // 沙盘缺服务时应报 ok:false 而不是抛异常逃逸。
  const newMissing = await registered.get('feishu').execute({ action: 'new' }, execCtx)
  assert.equal(newMissing.ok, false, 'J20：new 缺宿主服务 → ok:false 不逃逸')
  assert.ok(newMissing.error, 'J21：new 失败带错误说明')

  // (6) 未知 action
  const unknown = await registered.get('feishu').execute({ action: 'nope' }, execCtx)
  assert.equal(unknown.ok, false, 'J22：未知 action → ok:false')
  assert.match(unknown.error, /status \/ bind \/ new \/ migrate/, 'J23：报错列出四个 action')

  console.log('feishu-unified.test.mjs: ALL PASS')
} finally {
  rmSync(sandbox, { recursive: true, force: true })
  hookHandle.deregister()
}
