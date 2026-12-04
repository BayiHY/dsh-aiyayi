/**
 * whoami-local.test.mjs —— engine_whoami 门牌修正的本地测试台（1.27.1-alpha.0）。
 *
 * 用途：脱离引擎直接 `node --test test/whoami-local.test.mjs` 可跑（"边改边验"环）。
 * 覆盖三场景（环境变量注入模拟，全部在子进程里跑、互不污染）：
 *   ① DSH_WEB_URL=3092 + DSH_INSTALL_DIR=0.2.2-rc.5（当前实况沙盘复刻）
 *      → engine=3092（from=dsh_web_url）、dsh=0.2.2-rc.5（from=install_pkg）
 *   ② 只给名牌文件（DSH_* 全缺、AIYAYI_RUNTIME_URL_PATH 指向 /tmp 临时名牌）
 *      → engine 落回名牌路径（from=nameplate），dsh 走 env-version 兜底链
 *   ③ 什么都没有 → 不炸、engine/dsh 标"不可得"、from=none
 * 附：新纯函数直测（readPortFromWebUrl / readDshVersionAuto / readPkgVersion）、
 *     旧 API 兼容（readEnginePort / readDshVersion 照旧可用）、token 隔离回归。
 *
 * 纪律：本文件只在源码仓跑；绝不在装位目录里跑 node --test（测试桩会毒死插件，
 * 2026-11-27 教训）。临时文件一律放 os.tmpdir()（/tmp），测完即清。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

/** 子进程探针：清掉被控环境变量后按场景重注，打印 buildWhoami 结果 JSON。 */
const PROBE = `
  import('./lib/whoami.js').then((m) => {
    const r = m.buildWhoami()
    process.stdout.write(JSON.stringify({
      engine: r.engine, dsh: r.dsh, engineFrom: r.engineFrom, dshFrom: r.dshFrom, detail: r.detail,
    }))
  }).catch((e) => { process.stderr.write(String(e && e.stack || e)); process.exit(3) })
`

/** 受控变量清单：子进程基线一律先删掉，场景里要谁再显式注入谁。 */
const CONTROLLED = ['DSH_WEB_URL', 'DSH_INSTALL_DIR', 'DSH_HOME', 'AIYAYI_RUNTIME_URL_PATH', 'AIYAYI_ARCHIVE_PATH']

function baseEnv() {
  const env = { ...process.env }
  for (const key of CONTROLLED) delete env[key]
  return env
}

/** 跑一次探针子进程（cwd=仓根），返回解析后的 JSON 或抛出带 stderr 的错误。 */
function probe(envExtra) {
  const result = spawnSync(process.execPath, ['-e', PROBE], {
    cwd: REPO_ROOT,
    env: { ...baseEnv(), ...envExtra },
    encoding: 'utf8',
    timeout: 30000,
  })
  if (result.status !== 0) {
    throw new Error(`探针子进程失败 status=${result.status} stderr=${result.stderr}`)
  }
  return JSON.parse(result.stdout)
}

/** 在 /tmp 造一个随用随弃的沙盘目录。 */
function makeSandbox() {
  return mkdtempSync(join(tmpdir(), 'whoami-local-'))
}

test('场景①：DSH_WEB_URL=3092 + DSH_INSTALL_DIR=rc.5（当前实况）→ 双双命中新链路', () => {
  const sandbox = makeSandbox()
  try {
    // 沙盘复刻"引擎安装目录"：install_dir/package.json 版本 0.2.2-rc.5（与 /opt/dsh2-engine 布局同构）。
    mkdirSync(sandbox, { recursive: true })
    writeFileSync(join(sandbox, 'package.json'), JSON.stringify({ name: 'dsh2-engine', version: '0.2.2-rc.5' }))
    const r = probe({
      DSH_WEB_URL: 'http://127.0.0.1:3092',
      DSH_INSTALL_DIR: sandbox,
    })
    assert.equal(r.engine, '3092')
    assert.equal(r.engineFrom, 'dsh_web_url')
    assert.equal(r.dsh, '0.2.2-rc.5')
    assert.equal(r.dshFrom, 'install_pkg')
    assert.match(r.detail, /engine：3092（来源：DSH_WEB_URL）/)
    assert.match(r.detail, /dsh：0\.2\.2-rc\.5（来源：DSH_INSTALL_DIR/)
  } finally {
    rmSync(sandbox, { recursive: true, force: true })
  }
})

test('场景②：env 全缺只给名牌 → engine 落回 nameplate；dsh 走 env-version 兜底', () => {
  const sandbox = makeSandbox()
  try {
    // 临时名牌（含 token/url——顺带做隔离回归：这些一个字节都不许外带）。
    const nameplate = join(sandbox, 'runtime-url.json')
    const secret = 'SECRET_TOKEN_SHOULD_NOT_LEAK'
    writeFileSync(nameplate, JSON.stringify({ port: 3090, url: `http://127.0.0.1:3090/?token=${secret}`, token: secret, running: true }))
    // env-version 兜底件（DSH_HOME 沙盘）。
    writeFileSync(join(sandbox, 'env-version.json'), JSON.stringify({ version: 'r15-test-0.2.2-rc.1' }))
    const r = probe({
      AIYAYI_RUNTIME_URL_PATH: nameplate,
      DSH_HOME: sandbox,
    })
    assert.equal(r.engine, '3090', '名牌文件的 port 应被取到')
    assert.equal(r.engineFrom, 'nameplate')
    assert.equal(r.dsh, 'r15-test-0.2.2-rc.1', '无 DSH_INSTALL_DIR 时 dsh 落回 env-version.json')
    assert.equal(r.dshFrom, 'env_version')
    assert.ok(!JSON.stringify(r).includes(secret), '名牌里的 token 绝不外带')
    assert.match(r.detail, /engine：3090（来源：名牌 runtime-url\.json）/)
  } finally {
    rmSync(sandbox, { recursive: true, force: true })
  }
})

test('场景③：什么都没有 → 不炸、字段标"不可得"、from=none', () => {
  const sandbox = makeSandbox()
  try {
    const r = probe({
      AIYAYI_RUNTIME_URL_PATH: join(sandbox, '不存在.json'),
    })
    assert.equal(r.engine, '不可得')
    assert.equal(r.dsh, '不可得')
    assert.equal(r.engineFrom, 'none')
    assert.equal(r.dshFrom, 'none')
    assert.match(r.detail, /不可得/)
    assert.ok(r.detail.length > 10)
  } finally {
    rmSync(sandbox, { recursive: true, force: true })
  }
})

test('readPortFromWebUrl：合法/无端口/坏串/空串四态', async () => {
  const m = await import('../lib/whoami.js')
  assert.deepEqual(m.readPortFromWebUrl('http://127.0.0.1:3092'), { port: 3092, reason: '' })
  const noPort = m.readPortFromWebUrl('http://127.0.0.1/')
  assert.equal(noPort.port, null)
  assert.match(noPort.reason, /无端口/)
  const garbage = m.readPortFromWebUrl('not a url')
  assert.equal(garbage.port, null)
  assert.match(garbage.reason, /解析失败/)
  const empty = m.readPortFromWebUrl('')
  assert.equal(empty.port, null)
  assert.match(empty.reason, /未设/)
})

test('readDshVersionAuto：包根直读/向上逐级/none 三态（沙盘）', async () => {
  const m = await import('../lib/whoami.js')
  const sandbox = makeSandbox()
  try {
    // 包根直读：install_dir 自身就是包根。
    const pkgRoot = join(sandbox, 'pkg')
    mkdirSync(pkgRoot)
    writeFileSync(join(pkgRoot, 'package.json'), JSON.stringify({ version: '9.9.9-direct' }))
    const direct = m.readDshVersionAuto({ installDir: pkgRoot, envVersionPath: '' })
    assert.deepEqual(direct, { version: '9.9.9-direct', from: 'install_pkg', reason: '' })
    // 向上逐级：包内深处两层，宿主根（pkgRoot）有 package.json。
    const deep = join(pkgRoot, 'node_modules', 'deep')
    mkdirSync(deep, { recursive: true })
    const walked = m.readDshVersionAuto({ installDir: deep, envVersionPath: '' })
    assert.deepEqual(walked, { version: '9.9.9-direct', from: 'install_pkg', reason: '' })
    // 都没有：落 none，reason 带缘由。
    const none = m.readDshVersionAuto({ installDir: join(sandbox, 'empty'), envVersionPath: join(sandbox, 'no-env.json') })
    assert.equal(none.version, null)
    assert.equal(none.from, 'none')
    assert.ok(none.reason.length > 0)
  } finally {
    rmSync(sandbox, { recursive: true, force: true })
  }
})

test('readPkgVersion：缺文件/坏 JSON/缺 version 三态', async () => {
  const m = await import('../lib/whoami.js')
  const sandbox = makeSandbox()
  try {
    assert.equal(m.readPkgVersion(join(sandbox, '缺失.json')).version, null)
    writeFileSync(join(sandbox, 'bad.json'), '{oops')
    assert.equal(m.readPkgVersion(join(sandbox, 'bad.json')).version, null)
    writeFileSync(join(sandbox, 'nover.json'), JSON.stringify({ name: 'x' }))
    assert.equal(m.readPkgVersion(join(sandbox, 'nover.json')).version, null)
  } finally {
    rmSync(sandbox, { recursive: true, force: true })
  }
})

test('向后兼容：旧 API readEnginePort / readDshVersion 原样可用', async () => {
  const m = await import('../lib/whoami.js')
  const sandbox = makeSandbox()
  try {
    const plate = join(sandbox, 'runtime-url.json')
    writeFileSync(plate, JSON.stringify({ port: 3081 }))
    assert.deepEqual(m.readEnginePort(plate), { port: 3081, reason: '' })
    assert.equal(m.readEnginePort(join(sandbox, 'nope.json')).port, null)
    const envFile = join(sandbox, 'env-version.json')
    writeFileSync(envFile, JSON.stringify({ version: 'v-old-chain' }))
    assert.deepEqual(m.readDshVersion(envFile), { version: 'v-old-chain', reason: '' })
    assert.equal(m.readDshVersion(join(sandbox, 'nope.json')).version, null)
  } finally {
    rmSync(sandbox, { recursive: true, force: true })
  }
})
