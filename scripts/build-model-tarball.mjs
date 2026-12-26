#!/usr/bin/env node
/**
 * [发布流水线] prepack：现打 dsh-aiyayi-model tarball 进包（1.30.13）。
 *
 * 背景：dsh-aiyayi-model 是唯一无 npm 源的真私有件（npm 404，file: 依赖），
 * 干净机自举靠包内自带 tarball（lib/self-boot.js 消费 tools/*.tgz）。
 * 本脚本在每次 npm pack / npm publish 前自动跑：从 git 归档快照（不是工作树！）
 * 产出 tools/dsh-aiyayi-model-<ver>.tgz，旧同名版本轮换删除。
 *
 * 为什么走 git archive 而不是直接 npm pack 源目录：
 *   - model 仓工作树可能有未跟踪运行残渣（dashboard/server.log、telemetry/），
 *     该仓无 files 白名单也无 .npmignore，直接 pack 会把残渣打进 tgz；
 *   - git 树是干净集合（实勘：48 个文件，log/state 全部未跟踪）。
 * 脱敏自查：model 仓 grep 无真实凭据（scripts 内长串均为 0123456789… 占位），
 * config.json 只含本机路径与渠道名，无密钥值。
 *
 * 源定位：AIYAYI_MODEL_SRC 环境变量 > 默认 /sdcard/1/dsh/src/dsh-aiyayi-model
 * （手机 proot 正位）。源不存在但 tools/ 已有历史 tgz → 保留沿用并告警
 * （换机打包不至于被一条缺源卡死）；两无 → 报错停（绝不发没 model 的包）。
 *
 * 只用 Node 内建模块；只写本包 tools/ 目录，绝不碰 model 源仓（红线）。
 * 流程正本见仓库根 RELEASE.md；改流程先改 RELEASE.md 再动脚本。
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const TOOLS_DIR = join(PKG_ROOT, 'tools')
const MODEL_SRC = process.env.AIYAYI_MODEL_SRC || '/sdcard/1/dsh/src/dsh-aiyayi-model'

function fail(msg) {
  console.error(`[build-model-tarball] FATAL: ${msg}`)
  process.exit(1)
}

// model 仓 package.json 版本（进 tgz 文件名与自举版本比对基准）
let modelVersion = null
try {
  modelVersion = JSON.parse(readFileSync(join(MODEL_SRC, 'package.json'), 'utf8')).version
} catch { /* 下面统一处理 */ }

const outName = `dsh-aiyayi-model-${modelVersion || 'UNKNOWN'}.tgz`

if (!modelVersion || !existsSync(join(MODEL_SRC, 'package.json'))) {
  const existing = existsSync(TOOLS_DIR)
    ? readdirSync(TOOLS_DIR).filter((n) => /^dsh-aiyayi-model-.+\.tgz$/.test(n))
    : []
  if (existing.length) {
    // 2026-12-26 病根修（李浩拍板）：沿用历史 tgz 曾只有一行 WARN 易被淹没——
    // 1.36.0 打包时 0.2.9→0.1.2 静默倒退靠人眼抓回。这里 stderr 多行大警示。
    console.error(`[build-model-tarball] ⚠⚠⚠ 发布警示（model 源不可读，prepack 将沿用包内已有 tgz，不重打）：`)
    console.error(`[build-model-tarball] ⚠ 沿用清单：${existing.join(', ')}`)
    console.error(`[build-model-tarball] ⚠ 包内 model 版本 = 文件名所示。发布前务必与上版发布对照：`)
    console.error(`[build-model-tarball] ⚠   npm view dsh-aiyayi@<上版> dist.tarball 下载解包看 tools/ ——`)
    console.error(`[build-model-tarball] ⚠   版本低于上版 = 升级用户侧静默降级（本次事故：1.36.0差点 0.2.9→0.1.2）。`)
    if (existing.length > 1) {
      console.error(`[build-model-tarball] ⚠ 多版本并存将【全部】进包——只该留发布态那份，删除其余。`)
    }
    process.exit(0)
  }
  fail(`model 源不可读（${MODEL_SRC}）且包内无历史 tgz——拒绝打没 model 的包（设 AIYAYI_MODEL_SRC 指到 model 仓）`)
}

// 旧版本轮换：同正名（dsh-aiyayi-model-*）只留本次要打的这份
try { mkdirSync(TOOLS_DIR, { recursive: true }) } catch (e) { fail(`tools/ 建不了: ${e.message}`) }
for (const n of readdirSync(TOOLS_DIR)) {
  if (/^dsh-aiyayi-model-.+\.tgz$/.test(n) && n !== outName) {
    rmSync(join(TOOLS_DIR, n), { force: true })
    console.log(`[build-model-tarball] 轮换删除旧 tgz: ${n}`)
  }
}

// git 归档快照 → tar.gz（git 拒绝未跟踪/忽略文件，天然干净）。
// --prefix=package/：对齐 npm tarball 形态（根目录 package/）——自举安装器
// installModelTarball 按 npm 形态解包（--strip-components=1），无前缀会把
// 根级 package.json 剥丢（2026-12-13 e2e 实测）。
const outPath = join(TOOLS_DIR, outName)
try {
  execFileSync('git', ['archive', '--format=tar.gz', '--prefix=package/', '--output=' + outPath, 'HEAD'], {
    cwd: MODEL_SRC,
    stdio: ['ignore', 'ignore', 'pipe'],
  })
} catch (e) {
  // 不是 git 仓（或 git 不可用）才降级 npm pack——npm pack 天然 package/ 前缀
  console.warn('[build-model-tarball] WARN: git archive 失败，降级 npm pack 工作树（请核对无运行残渣）:', String(e.stderr || e.message).slice(0, 200))
  try {
    execFileSync('npm', ['pack', resolve(MODEL_SRC), '--pack-destination', TOOLS_DIR], {
      cwd: PKG_ROOT, stdio: ['ignore', 'ignore', 'pipe'],
    })
    const packed = join(TOOLS_DIR, `dsh-aiyayi-model-${modelVersion}.tgz`)
    if (statSync(packed).size <= 0) throw new Error('npm pack 产物为空')
  } catch (e2) {
    fail(`git archive 与 npm pack 都失败: ${e2.message}`)
  }
}

const bytes = statSync(outPath).size
if (bytes < 1024) fail(`tgz 异常小（${bytes}B），疑似坏产物`)
console.log(`[build-model-tarball] OK: ${outName} (${bytes}B) ← git HEAD@${MODEL_SRC}`)
