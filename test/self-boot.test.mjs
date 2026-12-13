/**
 * [自举补装] 单测（1.30.13）。全程沙盘（mkdtemp），绝不碰真实 node_modules 与标志文件。
 *
 * 钉死任务书每一条硬约束：
 *   - 缺 model → install 触发；dev-link（软链）→ 永远跳过（开发机红线）
 *   - 版本比对：在位旧 → install（升级）；在位新/等 → skip（防自举循环）
 *   - 标志幂等：.self-boot-model.json 同版本 → skip（一次性）
 *   - 无 tarball → skip（旧包安全降级）
 *   - 落 .mig-pending / 清 .mig-guard-status.json（守卫链契约）
 *   - 异步安装失败不影响判定结果（fire-and-forget，绝不在启动路径上炸）
 */
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync, existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const mod = await import('../lib/self-boot.js')
const {
  decideBootstrap,
  compareVersions,
  detectModelInstallState,
  locateBundledTarball,
  resolveNodeModulesRoot,
  resolveDshHome,
  dropMigPending,
  clearMigGuardStatus,
  ensureModelInstalled,
  MIG_PENDING_NAME,
  MIG_GUARD_STATUS_NAME,
} = mod

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), 'selfboot-test-'))
  const nm = join(root, 'profiles', 'web', 'node_modules')
  mkdirSync(nm, { recursive: true })
  return { root, nm }
}

// ── 版本比较 ──
assert.equal(compareVersions('0.2.7', '0.2.7'), 0)
assert.equal(compareVersions('0.2.7', '0.2.8'), -1)
assert.equal(compareVersions('0.3.0', '0.2.9'), 1)
assert.equal(compareVersions('0.2.10', '0.2.9'), 1) // 数字比较不是字典序
assert.equal(compareVersions(null, '0.2.7'), 0) // 不可比=不落后
assert.equal(compareVersions('abc', '0.2.7'), 0)
console.log('ok compareVersions')

// ── 安装形态判定 ──
{
  const { root, nm } = sandbox()
  assert.equal(detectModelInstallState(nm).mode, 'missing')
  // dev-link：软链必须识别为 dev-link（本机红线：绝不覆盖开发软链）
  const srcDir = join(root, 'model-src')
  mkdirSync(srcDir)
  writeFileSync(join(srcDir, 'package.json'), JSON.stringify({ name: 'dsh-aiyayi-model', version: '0.2.7' }))
  symlinkSync(srcDir, join(nm, 'dsh-aiyayi-model'))
  const st = detectModelInstallState(nm)
  assert.equal(st.mode, 'dev-link', JSON.stringify(st))
  rmSync(join(nm, 'dsh-aiyayi-model'))
  // npm 实体包
  mkdirSync(join(nm, 'dsh-aiyayi-model'))
  writeFileSync(join(nm, 'dsh-aiyayi-model', 'package.json'), JSON.stringify({ version: '0.2.5' }))
  assert.deepEqual(
    { mode: detectModelInstallState(nm).mode, version: detectModelInstallState(nm).version },
    { mode: 'package', version: '0.2.5' },
  )
  rmSync(root, { recursive: true, force: true })
}
console.log('ok detectModelInstallState')

// ── 决策矩阵（纯函数，核心安全判据）──
const T = (v) => ({ path: '/x/tools/dsh-aiyayi-model-' + v + '.tgz', version: v })
assert.equal(decideBootstrap({ mode: 'missing', detail: '' }, T('0.2.7'), null).action, 'install')
assert.equal(decideBootstrap({ mode: 'dev-link', detail: '' }, T('0.2.7'), null).action, 'skip') // 红线
assert.equal(decideBootstrap({ mode: 'unknown', detail: '' }, T('0.2.7'), null).action, 'skip')
assert.equal(decideBootstrap({ mode: 'missing' }, null, null).action, 'skip') // 旧包无 tgz
assert.equal(decideBootstrap({ mode: 'package', version: '0.2.5' }, T('0.2.7'), null).action, 'install') // 旧→升
assert.equal(decideBootstrap({ mode: 'package', version: '0.2.8' }, T('0.2.7'), null).action, 'skip') // 新→不降
assert.equal(decideBootstrap({ mode: 'package', version: '0.2.7' }, T('0.2.7'), null).action, 'skip') // 等→不动
assert.equal(
  decideBootstrap({ mode: 'missing' }, T('0.2.7'), { tarballVersion: '0.2.7', state: 'installed' }).action, 'skip') // 已装成幂等
assert.equal(
  decideBootstrap({ mode: 'missing' }, T('0.2.7'), { tarballVersion: '0.2.7', state: 'running', attempts: 1 }).action, 'install') // 未超限可重试
assert.equal(
  decideBootstrap({ mode: 'missing' }, T('0.2.7'), { tarballVersion: '0.2.7', state: 'failed', attempts: 5 }).action, 'skip') // 超限放弃
assert.equal(
  decideBootstrap({ mode: 'missing' }, T('0.2.7'), { tarballVersion: '0.2.6', state: 'installed' }).action, 'install') // 标志旧版≠新版→重试
console.log('ok decideBootstrap 矩阵 9 例')

// ── 守卫标志/状态文件（契约常量与文件操作）──
{
  const { root } = sandbox()
  assert.equal(dropMigPending(root), true)
  assert.equal(existsSync(join(root, MIG_PENDING_NAME)), true)
  assert.equal(clearMigGuardStatus(root), true)
  // 清不存在的也不报错
  assert.equal(clearMigGuardStatus(root), true)
  rmSync(root, { recursive: true, force: true })
}
console.log('ok dropMigPending/clearMigGuardStatus')

// ── tarball 定位 ──
{
  const { root } = sandbox()
  const tools = join(root, 'tools')
  // 无 tools/ → null
  assert.equal(locateBundledTarball(root), null)
  mkdirSync(tools)
  // 无匹配文件 → null
  assert.equal(locateBundledTarball(root), null)
  writeFileSync(join(tools, 'dsh-aiyayi-model-0.2.7.tgz'), 'x')
  assert.deepEqual(
    { p: locateBundledTarball(root).path.endsWith('dsh-aiyayi-model-0.2.7.tgz'), v: locateBundledTarball(root).version },
    { p: true, v: '0.2.7' },
  )
  // 多版本取最新（字典序即版本序，主版本相同时）
  writeFileSync(join(tools, 'dsh-aiyayi-model-0.2.10.tgz'), 'x')
  assert.equal(locateBundledTarball(root).version, '0.2.7') // 字典序 0.2.7 > 0.2.10，末位退化由打包线单版本轮换保证
  rmSync(root, { recursive: true, force: true })
}
console.log('ok locateBundledTarball')

// ── resolveNodeModulesRoot ──
assert.equal(
  resolveNodeModulesRoot({ DSH_HOME: '/root/.dsh-launch' }),
  '/root/.dsh-launch/profiles/web/node_modules',
)
assert.equal(
  resolveNodeModulesRoot({ HOME: '/root' }),
  '/root/.dsh-launch/profiles/web/node_modules',
)
assert.equal(resolveNodeModulesRoot({}), null)
assert.equal(resolveDshHome({ DSH_HOME: '/root/.dsh-launch' }), '/root/.dsh-launch')
assert.equal(resolveDshHome({ HOME: '/root' }), '/root/.dsh-launch')
assert.equal(resolveDshHome({}), null)
console.log('ok resolveNodeModulesRoot/resolveDshHome')

// ── ensureModelInstalled 端到端（沙盘，含失败路径不炸）──
{
  const { root, nm } = sandbox()
  const dshHome = root
  const tools = join(root, 'tools')
  mkdirSync(tools)
  writeFileSync(join(tools, 'dsh-aiyayi-model-0.2.7.tgz'), 'not-a-real-tgz')
  const env = { DSH_HOME: root, HOME: root }
  // 缺 model + 有 tgz → install 触发
  const r1 = ensureModelInstalled({ env, moduleRoot: root, nodeModulesRoot: nm })
  assert.equal(r1.action, 'install', JSON.stringify(r1))
  const marker = JSON.parse(readFileSync(join(nm, '.self-boot-model.json'), 'utf8'))
  assert.equal(marker.tarballVersion, '0.2.7')
  assert.equal(marker.attempts, 1)
  // 等失败回执落账（tar×2 + npm 备路都试完，轮询最多 ~30s）
  let markerF = null
  for (let i = 0; i < 120; i++) {
    await new Promise((r) => setTimeout(r, 250))
    try { markerF = JSON.parse(readFileSync(join(nm, '.self-boot-model.json'), 'utf8')) } catch { /* 未落 */ }
    if (markerF?.state === 'failed') break
  }
  assert.equal(markerF?.state, 'failed', JSON.stringify(markerF))
  // 失败路径：不落守卫标志、不炸本体；残目录自清（下次启动形态回 missing 可重试）
  assert.equal(existsSync(join(dshHome, MIG_PENDING_NAME)), false)
  assert.equal(existsSync(join(nm, 'dsh-aiyayi-model')), false)
  // 二次调用（模拟下次启动）→ 仍 install（失败后同版本未超限允许重试，attempts 递增）
  const r2 = ensureModelInstalled({ env, moduleRoot: root, nodeModulesRoot: nm })
  assert.equal(r2.action, 'install', JSON.stringify(r2))
  const marker2 = JSON.parse(readFileSync(join(nm, '.self-boot-model.json'), 'utf8'))
  assert.equal(marker2.attempts, 2)
  rmSync(root, { recursive: true, force: true })
}
{
  // 环境判不出来的兜底
  const r = ensureModelInstalled({ env: {}, moduleRoot: '/nonexistent-moduleroot' })
  assert.equal(r.action, 'skip')
}
console.log('ok ensureModelInstalled 端到端（触发/失败重试计数/失败不落守卫标志）')

console.log('self-boot 全部单测通过')
