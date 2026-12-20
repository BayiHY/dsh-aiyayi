/**
 * agent/created 真实签名回归（2026-12-20 派发链断裂修复的守门用例）
 *
 * 背景：1.34.2 的 bag 禁裸门钩子写成 (session, next) => await next()，而引擎侧
 * agent/created 的真实派发是 cordis serial——只传 payload 一个参数、没有 next
 * （/opt/dsh/node_modules/@deepseek-ai/dsh-agent/lib/index.js L758）。
 * TypeError "next is not a function" 从 announce 直接炸出 → 一切新建/恢复会话失败。
 *
 * 本文件不复刻旧失真 mock，而是按 cordis serial 的真实实现派发：
 *   1. serialize(payload)：与 cordis serial() 等价的单参派发
 *      （Reflect.apply(callback, thisArg, [payload])，参数数组只有一个元素）；
 *   2. isBailed(value)：与 cordis isBailed 等价（undefined/null/false 放行，真值=拦截）；
 *   3. 额外断言监听器 function.length === 1（签名漂移防线：再加第二参先在这里红）。
 *
 * 链路覆盖：注册插件钩子 → 模拟「新建 bag 会话触发 agent/created（串行多监听器，
 * 前面插一个官方形态监听器模拟宿主侧）」→ 钩子内反注册三裸动词 → serial 链走完
 * 不抛错、无 bail → 工具面变化符合预期；再验 worker 预设零变化、payload 变体
 * （缺 session/header/agent）不炸。
 */
import { strict as assert } from 'node:assert'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as tk from '../lib/toolkit.js'

/* ── cordis serial 真实形态复刻（依据 /opt/dsh/.../cordis/lib/index.js serial L940-948） ── */
const isBailed = (value) => value !== null && value !== false && value !== void 0
function makeSerial(hooks) {
  return async (payload) => {
    for (const hook of hooks) {
      if (hook.removed) continue
      const result = await Reflect.apply(hook.callback, null, [payload]) // ← 单参：与引擎一致
      if (isBailed(result)) return { bailed: result }
    }
    return { bailed: undefined }
  }
}

const sandbox = mkdtempSync(join(tmpdir(), 'bag-hook-regression-'))
process.env.DSH_TOOLBOX = join(sandbox, 'toolbox.json')
process.env.HOME = sandbox

let passed = 0
const check = (name, cond, detail) => {
  if (cond) { passed++; console.log(`  ✓ ${name}`) }
  else { console.error(`  ✗ ${name}${detail ? ` → ${detail}` : ''}`); process.exitCode = 1 }
}

/* ── 1. 签名漂移防线：钩子必须是单参 ── */
{
  const hooks = []
  const ctx = makeCtx(hooks)
  tk.apply(ctx, { usageEnabled: false, bagBareToolsDisabled: true })
  const hook = hooks.find((h) => h?.event === 'agent/created')
  check('agent/created 钩子已注册', !!hook)
  if (hook) check('监听器形参数量=1（真实 serial 单参约定；>1 说明签名漂移）', hook.handler.length === 1, `length=${hook.handler.length}`)
}

/* ── 2. 真实 serial 链：官方形态监听器 + 我们钩子，新建 bag 会话 ── */
{
  const hooks = []
  const ctx = makeCtx(hooks)
  const api = tk.apply(ctx, { usageEnabled: false, bagBareToolsDisabled: true })
  const ours = hooks.find((h) => h?.event === 'agent/created')
  // 宿主侧典型官方监听器形态（dsh-agent-team L764）：单参解构 + 不返回值。
  const official = async ({ agent, source }) => {
    if (source !== 'startup' || agent?.session?.header?.origin === 'subagent') return
  }
  const dispatch = makeSerial([
    { callback: official, removed: false },
    { callback: ours.handler, removed: false },
  ])

  check('钩子前工具面含三裸动词', ['toolkit_cmd', 'toolkit_read', 'toolkit_write'].every((n) => api.list().includes(n)))

  // bag 会话：payload 与 dsh-agent announce（L758-761）一致：{ agent, source, signal? }
  const bagAgent = { id: 'session-bag1', session: { header: { agentPreset: 'aiyayi-bag', origin: 'subagent' } } }
  const r1 = await dispatch({ agent: bagAgent, source: 'startup' })
  check('serial 链走完无 bail（next is not a function 根治）', r1.bailed === undefined, JSON.stringify(r1))
  check('bag 会话后三裸动词已反注册', ['toolkit_cmd', 'toolkit_read', 'toolkit_write'].every((n) => !api.list().includes(n)), api.list().join(','))
  check('配置类四件保留', ['toolbox_configure', 'toolbox_list', 'toolbox_reload', 'toolbox_remove'].every((n) => api.list().includes(n)))

  // 同一 agent 二次 announce（resume 场景）：幂等不炸。
  const r2 = await dispatch({ agent: bagAgent, source: 'resume' })
  check('同 agent 重复创建（resume）幂等不炸不 bail', r2.bailed === undefined)
}

/* ── 3. worker/本体预设：零变化 ── */
{
  const hooks = []
  const ctx = makeCtx(hooks)
  const api = tk.apply(ctx, { usageEnabled: false, bagBareToolsDisabled: true })
  const ours = hooks.find((h) => h?.event === 'agent/created')
  const dispatch = makeSerial([{ callback: ours.handler, removed: false }])
  const r = await dispatch({ agent: { id: 'session-worker1', session: { header: { agentPreset: 'aiyayi-worker' } } }, source: 'startup' })
  check('worker 会话：无 bail', r.bailed === undefined)
  check('worker 会话：三裸动词原样保留', ['toolkit_cmd', 'toolkit_read', 'toolkit_write'].every((n) => api.list().includes(n)))
  const r2 = await dispatch({ agent: { id: 'session-main1', session: { header: {} } }, source: 'startup' })
  check('本体（无 preset 记录）：无 bail 且裸动词保留', r2.bailed === undefined && api.list().includes('toolkit_cmd'))
}

/* ── 4. payload 变体不炸（兼容字段兜底）── */
{
  const hooks = []
  const ctx = makeCtx(hooks)
  const api = tk.apply(ctx, { usageEnabled: false, bagBareToolsDisabled: true })
  const ours = hooks.find((h) => h?.event === 'agent/created')
  const dispatch = makeSerial([{ callback: ours.handler, removed: false }])
  const cases = [
    ['缺 agent', { source: 'startup' }],
    ['agent 无 session', { agent: { id: 'x' }, source: 'startup' }],
    ['header 缺 preset', { agent: { id: 'y', session: { header: { origin: 'subagent' } } }, source: 'startup' }],
    ['空 payload', {}],
  ]
  for (const [name, payload] of cases) {
    const r = await dispatch(payload)
    check(`变体不炸：${name}`, r.bailed === undefined)
  }
  check('变体后裸动词均保留（不误伤）', ['toolkit_cmd', 'toolkit_read', 'toolkit_write'].every((n) => api.list().includes(n)))
}

/* ── 5. 开关关闭：不挂钩子 ── */
{
  const hooks = []
  tk.apply(makeCtx(hooks), { usageEnabled: false, bagBareToolsDisabled: false })
  check('bagBareToolsDisabled:false 不注册 agent/created 钩子', !hooks.some((h) => h?.event === 'agent/created'))
}

function makeCtx(hooks) {
  return {
    tools: { register: (def) => { void def; return () => {} } },
    logger: { info: () => {}, warn: () => {} },
    effect: (setup, _name) => setup(),
    on: (event, handler) => { hooks.push({ event, handler }); return () => {} },
  }
}

rmSync(sandbox, { recursive: true, force: true })
console.log(process.exitCode ? '\n有失败项' : `\n全部通过（${passed} 项）`)
process.exit(process.exitCode ?? 0)
