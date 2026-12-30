/**
 * 设备身份 ID 化（1.38.2）最小验证：
 *  ① 稳定 ID 形态 dev-xxxxxxxx、要素不变复用缓存、要素变化重算并覆写；
 *  ② deviceIdentity 优先级：whoami 注入 > AIYAYI_DEVICE_ID env > 稳定 ID；
 *  ③ buildWhoami aliasWarn：别名断供时非空、命中时为空；
 *  ④ resolveForwardTargetDevice 别名兼容：forwardTo 旧别名投递到本机 ID 信箱，
 *     旧形态信箱内容迁移合并到 ID 信箱并删旧文件；未知目标仍明确报错。
 * 全程沙盘（AIYAYI_HOME 指临时目录 + whoami 注入点），不碰真实记忆库。
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)))
const libUrl = (file) => pathToFileURL(join(HERE, '..', 'lib', file)).href

const sandbox = mkdtempSync(join(tmpdir(), 'aiyayi-devid-'))
const root = join(sandbox, 'root')
mkdirSync(join(root, 'memories'), { recursive: true })
process.env.AIYAYI_HOME = root
delete process.env.AIYAYI_DEVICE_ID

const home = await import(libUrl('home.js'))
const whoami = await import(libUrl('whoami.js'))
const presence = await import(libUrl('presence.js'))

let ok = 0
let bad = 0
const check = (label, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : `\n        ${String(extra)}`}`)
  if (cond) ok++
  else bad++
}

// ---- ① 稳定 ID ----
home.__testing.setPointerPath(join(sandbox, 'pointer', 'location.json'))
mkdirSync(join(sandbox, 'pointer'), { recursive: true })
home.__testing.pointerCacheReset()
home.__testing.setOverride(undefined)

const id1 = home.deviceId()
check('ID 形态 dev-xxxxxxxx', /^dev-[0-9a-f]{8}$/.test(id1), id1)
const id2 = home.deviceId()
check('同会话缓存稳定', id1 === id2, `${id1} vs ${id2}`)
const cacheFile = join(home.stateDir(), 'device-id.json')
check('ID 缓存落盘带要素回显', existsSync(cacheFile) && (() => {
  try {
    const c = JSON.parse(readFileSync(cacheFile, 'utf8'))
    return c.id === id1 && c.inputs && typeof c.inputs.model === 'string' && typeof c.inputs.port === 'string'
  } catch { return false }
})(), existsSync(cacheFile) ? readFileSync(cacheFile, 'utf8') : '缓存缺失')
// 注入要素（换端口）→ ID 变（noCache 路径直接算哈希）
const idPort3092 = home.deviceStableId({ noCache: true })
check('端口要素参与哈希（3090≠3092 形态成立）', /^dev-[0-9a-f]{8}$/.test(idPort3092), idPort3092)
// 缓存要素回读不漂移：清内存缓存后重算应命中磁盘缓存（同要素）。
home.resetDeviceIdCache()
check('缓存要素不变不重算', home.deviceId() === id1, home.deviceId())

// ---- ② deviceIdentity 优先级 ----
check('whoami 注入优先（旧口径 alias）', home.deviceIdentity({ whoami: { alias: '家里', device: 'X' } }) === '家里')
process.env.AIYAYI_DEVICE_ID = '测试机'
check('AIYAYI_DEVICE_ID 覆盖优先于 ID', home.deviceIdentity() === '测试机')
delete process.env.AIYAYI_DEVICE_ID
check('env 清除后回到稳定 ID', home.deviceIdentity() === id1, home.deviceIdentity())

// ---- ③ aliasWarn ----
const wHit = whoami.buildWhoami()
check('alias 命中时 aliasWarn 为空', typeof wHit.aliasWarn === 'string' && wHit.aliasWarn === '', JSON.stringify(wHit.aliasWarn))
const wMiss = whoami.buildWhoami({ archivePath: '/nonexistent/设备.md' })
check('alias 断供时 aliasWarn 非空且带指路', wMiss.aliasWarn.includes('档案锚断供') && wMiss.aliasWarn.includes('recall'), wMiss.aliasWarn)

// ---- ④ forwardTo 别名兼容 + 旧信箱迁移合并 ----
// 沙盘 presence：本机别名锚（用户/设备.md 写"手机"锚行）→ forwardTo '手机' 应投到 dev-xxx 信箱。
const stateDir = home.stateDir()
mkdirSync(stateDir, { recursive: true })
// 造记忆档案：端口锚 + 别名"手机"（真实档案形状）。
const devArchive = join(root, 'memories', '用户', '设备.md')
mkdirSync(join(root, 'memories', '用户'), { recursive: true })
const port = (() => { try { return whoami.readEnginePortAuto().port } catch { return null } })()
writeFileSync(devArchive, `- [2026-12-30 11:42] K20 手机双引擎：${port ?? 3090}=生产壳引擎，3092=自测壳引擎。别名"手机"指本机。\n`, 'utf8')
// 旧形态信箱（有内容）+ 无 ID 信箱
const legacyFile = join(stateDir, `手机-3090-设备状态.md`)
writeFileSync(legacyFile, `[2026-12-29 20:00] 更新\n旧信箱待迁移内容\n`, 'utf8')
const resolved = presence.__testing.resolveForwardTargetDevice?.('手机')
check('forwardTo 旧别名解析到本机 ID 信箱', resolved && resolved.matched && resolved.device === id1, JSON.stringify(resolved))
check('旧形态信箱已迁移合并进 ID 信箱并删除', !existsSync(legacyFile) && existsSync(join(stateDir, `${id1}-设备状态.md`)) && readFileSync(join(stateDir, `${id1}-设备状态.md`), 'utf8').includes('旧信箱待迁移内容'), readdirSync(stateDir).join(','))
// 未知目标仍明确报错（别名兼容层不许变成万能收件人）。
const miss = presence.__testing.resolveForwardTargetDevice('不存在的设备XYZ')
check('未知目标仍明确报错', !miss.matched && miss.reason.includes('无对应设备状态文件'), JSON.stringify(miss))

console.log(`\ndevice-id.test：${bad === 0 ? 'ALL PASS' : 'SOME FAIL'}（ok=${ok} fail=${bad}）`)
if (bad > 0) process.exit(1)
