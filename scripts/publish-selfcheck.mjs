#!/usr/bin/env node
/**
 * [发布自检] prepublishOnly（1.30.13）。
 *
 * 防 1.30.12 两病复发：
 *   病①（alarm-ledger 缺件案）：files 白名单逐文件列举，新增 lib 文件漏配
 *        → npm 包内 presence.js import ./alarm-ledger.js 直接 ERR_MODULE_NOT_FOUND。
 *        → 修法：白名单已改 lib/ 全量收；本脚本再对账一遍——git 跟踪的 lib/** 每个文件
 *          必须出现在 npm pack 产物清单里，缺一个即拦发布。
 *   病②（同号不同容案）：npm 包 lib/index.js 与 src 差 142 行——带脏工作树打包。
 *        → 本脚本 git status 对账：tracked 文件有任何未提交改动即 FATAL（untracked 只告警）。
 * 顺带自检：包内 tools/dsh-aiyayi-model-*.tgz 必须在（自举件缺了干净机就瘸）。
 *
 * 用 npm pack --json --dry-run 拿官方文件清单（零 tar 解析、零三方依赖）。
 * 流程正本见仓库根 RELEASE.md；改流程先改 RELEASE.md 再动脚本。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function fail(msg) {
  console.error(`[publish-selfcheck] FATAL: ${msg}`)
  process.exit(1)
}

// ── 时序兜底：prepublishOnly 跑在 prepack 之前，tools/ 里可能还没有 tgz——
//    没有就先补跑打包步（幂等：有且同名版本时轮换逻辑自动跳过重建）。──
const toolsDir = join(PKG_ROOT, 'tools')
const hasTgz = existsSync(toolsDir) && readdirSync(toolsDir).some((n) => /^dsh-aiyayi-model-.+\.tgz$/.test(n))
if (!hasTgz) {
  console.log('[publish-selfcheck] tools/ 无 model tgz，先跑 prepack 打包步…')
  try {
    execFileSync('node', [join(PKG_ROOT, 'scripts', 'build-model-tarball.mjs')], {
      cwd: PKG_ROOT, stdio: 'inherit',
    })
  } catch (e) {
    fail(`model tarball 打包失败: ${e.message}`)
  }
}

// ── 病②：干净树对账（tracked 有改动 = 同号可能不同容，拦）──
let status = ''
try {
  status = execFileSync('git', ['status', '--porcelain'], { cwd: PKG_ROOT, encoding: 'utf8' })
} catch (e) {
  fail(`git status 失败（须在 git 仓内打包）: ${e.message}`)
}
const trackedDirty = status.split('\n').filter((l) => l.trim() && !l.startsWith('??'))
if (trackedDirty.length) {
  fail(`工作树不干净（${trackedDirty.length} 个 tracked 改动未提交，先 commit 再发布）:\n  ${trackedDirty.slice(0, 8).join('\n  ')}`)
}

// ── 打包（dry-run 拿清单）──
// --ignore-scripts：跳过 prepack——否则打包脚本输出混进 stdout，--json 解析必炸；
// tgz 由上面的前置步骤保证已在盘上，真 publish 时 prepack 照常执行（幂等重建）。
// Windows 坑（1.33.0 发版实测，Node v26）：execFileSync('npm'…) 无 shell 不解析
// npm.cmd（ENOENT 假报）；'npm.cmd' 裸 spawn 又撞 CVE-2024-27980 补丁的 EINVAL。
// 稳妥解：shell:true 一次性串调用（本脚本参数全是写死字面量，无注入面）。
const npmCmd = process.platform === 'win32'
  ? { cmd: 'npm', opts: { shell: true } }
  : { cmd: 'npm', opts: {} }
const tmp = mkdtempSync(join(tmpdir(), 'aiyayi-selfcheck-'))
let packInfo
try {
  const out = execFileSync(npmCmd.cmd, ['pack', '--json', '--dry-run', '--ignore-scripts', '--pack-destination', tmp], {
    cwd: PKG_ROOT, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, ...npmCmd.opts,
  })
  const arr = JSON.parse(out)
  if (!Array.isArray(arr) || !arr[0]?.files?.length) fail('npm pack --json 输出异常（无 files）')
  packInfo = arr[0]
} catch (e) {
  fail(`npm pack dry-run 失败: ${String(e.stderr || e.message).slice(0, 300)}`)
}
const pkgFiles = new Set(packInfo.files.map((f) => f.path))

// ── 病①：lib/ 对账（git 跟踪的 lib/** 全量必须进包）──
let trackedLib = []
try {
  trackedLib = execFileSync('git', ['ls-files', 'lib/'], { cwd: PKG_ROOT, encoding: 'utf8' })
    .split('\n').filter(Boolean)
} catch (e) {
  fail(`git ls-files lib/ 失败: ${e.message}`)
}
const missing = trackedLib.filter((f) => !pkgFiles.has(f))
if (missing.length) {
  fail(`npm 包缺 lib 文件（1.30.12 alarm-ledger 同款病，files 白名单漏配？）:\n  ${missing.join('\n  ')}`)
}

// ── 自举件在场检查 ──
const tgz = packInfo.files.filter((f) => /^tools\/dsh-aiyayi-model-.+\.tgz$/.test(f.path))
if (!tgz.length) fail('包内缺 tools/dsh-aiyayi-model-*.tgz（自举件）——prepack 没跑或 model 源缺失')
if (tgz.length > 1) fail(`包内 model tarball 不止一个（应单版本轮换）: ${tgz.map((f) => f.path).join(', ')}`)

rmSync(tmp, { recursive: true, force: true })
console.log(
  `[publish-selfcheck] OK: 包 ${packInfo.name}@${packInfo.version} 共 ${packInfo.entryCount} 文件，` +
  `lib/ 对账 ${trackedLib.length}/${trackedLib.length} 齐，自举件 ${tgz[0].path}（${tgz[0].size}B）在场，工作树干净`,
)
