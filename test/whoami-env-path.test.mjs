/**
 * whoami 路径环境变量优先回归测试（1.27.0）。
 *
 * 背景：lib/whoami.js 的 RUNTIME_URL_PATH / DEVICE_ARCHIVE_PATH 原来写死
 * /sdcard/1/dsh/——非手机 proot 环境没法指到本机实际文件。修法：环境变量
 * AIYAYI_RUNTIME_URL_PATH / AIYAYI_ARCHIVE_PATH 优先（空白串按未设），
 * 现路径作默认值兜底。
 *
 * 模块常量在加载时求值，所以用 query 串绕 ESM 缓存，同进程内按不同 env
 * 各导入一次；沙盘文件只用临时目录，绝不碰真实环境。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)))
const whoamiUrl = (tag) => pathToFileURL(join(HERE, '..', 'lib', 'whoami.js')).href + `?case=${tag}`

let ok = true
const check = (label, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : `\n        ${String(extra)}`}`)
  if (!cond) ok = false
}

const DEFAULT_RUNTIME = '/sdcard/1/dsh/runtime-url.json'
const DEFAULT_ARCHIVE = '/sdcard/1/dsh/aiyayi-memory/memories/用户/设备.md'

const sandbox = mkdtempSync(join(tmpdir(), 'aiyayi-whoami-env-'))
try {
  /* ---------- 1) 环境变量注入生效（含空白串按未设） ---------- */
  {
    const runtimeFile = join(sandbox, 'runtime-url.json')
    writeFileSync(runtimeFile, JSON.stringify({ port: 4321, token: 'SECRET', running: true }), 'utf8')
    const archiveFile = join(sandbox, 'archive.md')
    writeFileSync(archiveFile, '手机（Redmi K60 / 引擎 4321）\n', 'utf8')

    process.env.AIYAYI_RUNTIME_URL_PATH = runtimeFile
    process.env.AIYAYI_ARCHIVE_PATH = `  ${archiveFile}  ` // 带空白：应 trim
    // 1.27.1 口径：buildWhoami 新增 DSH_WEB_URL/DSH_INSTALL_DIR 优先链与 cmdline
    // 解析——真机 shell 若带 DSH_WEB_URL，engine 会吃真值 3092 顶掉本用例的 4321。
    // 本用例专测"名牌路径注入"，显式传空 webUrl + 空 cmdline 走名牌链。
    delete process.env.DSH_WEB_URL
    delete process.env.DSH_INSTALL_DIR
    const m = await import(whoamiUrl('env'))
    check('env 注入：RUNTIME_URL_PATH 生效', m.RUNTIME_URL_PATH === runtimeFile, m.RUNTIME_URL_PATH)
    check('env 注入：DEVICE_ARCHIVE_PATH 生效且 trim', m.DEVICE_ARCHIVE_PATH === archiveFile, m.DEVICE_ARCHIVE_PATH)
    // 默认值常量不随 env 变（兜底口径保留）
    check('env 注入：默认路径常量仍在', m.RUNTIME_URL_DEFAULT_PATH === DEFAULT_RUNTIME && m.DEVICE_ARCHIVE_DEFAULT_PATH === DEFAULT_ARCHIVE, '')
    // 默认值流进 buildWhoami：engine 读的是注入路径的 port（webUrl/cmdline 显式空）
    // 1.36.1 补 Windows 实测探测：显式阻断真机探测，让名牌路径注入用例恢复原语义。
    const b = await m.buildWhoami({
      webUrl: '', cmdlineRaw: '',
      windowsHost: { text: '', pid: null },
      portProbeRunner: () => { throw new Error('sandbox: Windows 实测探测已阻断') },
    })
    check('env 注入：buildWhoami 默认路径吃到注入值（engine=4321）', b.engine === '4321', JSON.stringify({ engine: b.engine }))
    const a = m.readAlias(m.DEVICE_ARCHIVE_PATH, { port: 4321 })
    check('env 注入：readAlias 走注入档案', a.alias === '手机', JSON.stringify(a))
  }

  /* ---------- 2) 未注入走默认 ---------- */
  {
    delete process.env.AIYAYI_RUNTIME_URL_PATH
    delete process.env.AIYAYI_ARCHIVE_PATH
    const m = await import(whoamiUrl('plain'))
    check('未注入：RUNTIME_URL_PATH 走默认', m.RUNTIME_URL_PATH === DEFAULT_RUNTIME, m.RUNTIME_URL_PATH)
    check('未注入：DEVICE_ARCHIVE_PATH 走默认', m.DEVICE_ARCHIVE_PATH === DEFAULT_ARCHIVE, m.DEVICE_ARCHIVE_PATH)
  }

  /* ---------- 3) 空白串按未设处理 ---------- */
  {
    process.env.AIYAYI_RUNTIME_URL_PATH = '   '
    process.env.AIYAYI_ARCHIVE_PATH = ''
    const m = await import(whoamiUrl('blank'))
    check('空白串：按未设走默认', m.RUNTIME_URL_PATH === DEFAULT_RUNTIME && m.DEVICE_ARCHIVE_PATH === DEFAULT_ARCHIVE, `${m.RUNTIME_URL_PATH} | ${m.DEVICE_ARCHIVE_PATH}`)
    delete process.env.AIYAYI_RUNTIME_URL_PATH
    delete process.env.AIYAYI_ARCHIVE_PATH
  }
} finally {
  delete process.env.AIYAYI_RUNTIME_URL_PATH
  delete process.env.AIYAYI_ARCHIVE_PATH
  try {
    rmSync(sandbox, { recursive: true, force: true })
  } catch {}
}

console.log(`\nwhoami-env-path.test：${ok ? 'PASS' : 'FAIL'}`)
if (!ok) process.exit(1)
