#!/usr/bin/env node
/**
 * sync-plugin.mjs —— dsh-aiyayi 源码仓 → profile 装位 文件级同步（1.27.1-alpha.0 配套工具）。
 *
 * 背景：装位 /root/.dsh-launch/profiles/web/node_modules/dsh-aiyayi 是 pnpm symlink 布局的
 * 一部分，绝不能整目录替换/删除，只能文件级覆盖；且覆盖前必须逐文件备份（.bak-时间戳）。
 * 已知机制坑 #37：node_modules 内文件变动引擎不热拾取——本工具只落盘，生效由 DSH 重启。
 *
 * 用法：
 *   node sync-plugin.mjs            # dry-run：只打印差异清单（仓↔装位 逐文件 SHA256 比对）
 *   node sync-plugin.mjs --apply    # 真同步：备份→覆盖→复diff（应为零）→import 冒烟
 *   node sync-plugin.mjs --status   # 只看差异不写（同 dry-run，显式名）
 *
 * 同步集合口径（防污染装位）：package.json 的 files 白名单展开 ∩ 仓内实际文件。
 *   —— test/、.gitignore、dev-ledger 等不在白名单的东西永远不进装位
 *      （2026-11-27 教训：测试桩进装位会毒死插件）。
 * 装位有而仓无的文件：只报告、绝不动（来历不明的东西不删）。
 * 冒烟口径：node -e import('<装位>/lib/whoami.js') + import index.js LOAD OK，
 *   绝不在装位目录里跑 node --test（同 11-27 教训）。
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync, mkdirSync, copyFileSync, readdirSync, statSync } from 'node:fs'
import { join, dirname, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const REPO_ROOT = dirname(fileURLToPath(import.meta.url))
const APPLY = process.argv.includes('--apply')
const STATUS = process.argv.includes('--status')

const INSTALL_DIR_DEFAULT = '/root/.dsh-launch/profiles/web/node_modules/dsh-aiyayi'
const INSTALL_DIR = process.env.AIYAYI_PLUGIN_INSTALL_DIR || INSTALL_DIR_DEFAULT

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')
const stamp = () => {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

/** 展开 package.json 的 files 白名单（目录递归、支持 ! 排除），返回仓内存在的相对路径集合。 */
function expandFilesWhitelist() {
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'))
  const patterns = [...(pkg.files || []), 'package.json'] // package.json 是 npm 自动附带文件，白名单不列——显式纳入同步集合（版本号要跟仓走）。
  const included = []
  const excluded = []
  for (const raw of patterns) {
    if (raw.startsWith('!')) excluded.push(raw.slice(1))
    else included.push(raw)
  }
  const out = new Set()
  const addPath = (relPath) => {
    if (excluded.some((ex) => relPath === ex || relPath.startsWith(ex.replace(/\/?$/, '/')))) return
    // Windows 归一：relative() 在 win32 返回反斜杠，listInstalled 拼的是正斜杠——
    // 不归一会全量子目录文件误判 [new]（2026-12-19 hh-preset-fix 实测）。
    out.add(relPath.replace(/\\/g, '/'))
  }
  for (const entry of included) {
    const abs = join(REPO_ROOT, entry)
    if (!existsSync(abs)) continue
    const st = statSync(abs)
    if (st.isFile()) {
      addPath(entry)
    } else if (st.isDirectory()) {
      const walk = (dir) => {
        for (const name of readdirSync(dir)) {
          const absChild = join(dir, name)
          const relChild = relative(REPO_ROOT, absChild)
          if (statSync(absChild).isDirectory()) walk(absChild)
          else addPath(relChild)
        }
      }
      walk(abs)
    }
  }
  return out
}

/** 递归列装位下的全部文件（相对路径）。 */
function listInstalled(rel = '') {
  const abs = join(INSTALL_DIR, rel)
  if (!existsSync(abs)) return []
  const out = []
  for (const name of readdirSync(abs)) {
    const relChild = rel ? `${rel}/${name}` : name
    const absChild = join(abs, name)
    if (statSync(absChild).isDirectory()) out.push(...listInstalled(relChild))
    else out.push(relChild)
  }
  return out
}

function compare() {
  const whitelist = expandFilesWhitelist()
  const installedSet = new Set(listInstalled())
  const rows = []
  for (const rel of [...whitelist].sort()) {
    const repoAbs = join(REPO_ROOT, rel)
    const instAbs = join(INSTALL_DIR, rel)
    const repoExists = existsSync(repoAbs)
    const instExists = installedSet.has(rel)
    const repoHash = repoExists ? sha256(readFileSync(repoAbs)) : null
    const instHash = instExists ? sha256(readFileSync(instAbs)) : null
    const state =
      repoExists && instExists ? (repoHash === instHash ? 'same' : 'diff') : repoExists ? 'new' : 'missing-in-repo'
    rows.push({ rel, state, repoHash, instHash })
  }
  // 装位有、白名单没有的：只报告。
  const extra = [...installedSet].filter((rel) => !whitelist.has(rel)).sort()
  return { rows, extra }
}

function main() {
  const { rows, extra } = compare()
  const toSync = rows.filter((r) => r.state === 'diff' || r.state === 'new')
  const same = rows.filter((r) => r.state === 'same').length
  const missingInRepo = rows.filter((r) => r.state === 'missing-in-repo')

  console.log(`装位: ${INSTALL_DIR}`)
  console.log(`同步集合（files 白名单展开）: ${rows.length} 文件 | 一致 ${same} | 待同步 ${toSync.length} | 仓内缺失 ${missingInRepo.length}`)
  if (extra.length) console.log(`⚠ 装位有而白名单无（不动，仅报告）: ${extra.length} 个 → ${extra.slice(0, 5).join(', ')}${extra.length > 5 ? ' …' : ''}`)
  if (missingInRepo.length) console.log(`⚠ 装位在白名单内但仓内缺失（不动，需人工裁决）: ${missingInRepo.map((r) => r.rel).join(', ')}`)
  if (toSync.length) {
    console.log('待同步清单:')
    for (const r of toSync) console.log(`  [${r.state}] ${r.rel}`)
  }

  if (STATUS || !APPLY) {
    console.log(toSync.length ? `dry-run 完毕（加 --apply 执行真同步）` : '无需同步：装位与源码仓已一致')
    process.exit(0)
  }

  if (!toSync.length) {
    console.log('没有要同步的文件，跳过覆盖，直接冒烟。')
  } else {
    const ts = stamp()
    const backups = []
    for (const r of toSync) {
      const instAbs = join(INSTALL_DIR, r.rel)
      const repoAbs = join(REPO_ROOT, r.rel)
      if (existsSync(instAbs)) {
        const bakAbs = `${instAbs}.bak-${ts}`
        copyFileSync(instAbs, bakAbs)
        backups.push(`${r.rel}.bak-${ts}`)
      }
      mkdirSync(dirname(instAbs), { recursive: true })
      copyFileSync(repoAbs, instAbs)
    }
    console.log(`已覆盖 ${toSync.length} 文件，备份后缀 .bak-${ts}（同目录存放，${backups.length} 份）`)

    // 复 diff：应当为零。
    const after = compare()
    const leftover = after.rows.filter((r) => r.state === 'diff' || r.state === 'new')
    if (leftover.length) {
      console.error(`✗ 复 diff 仍有 ${leftover.length} 个差异，同步未收口：${leftover.map((r) => r.rel).join(', ')}`)
      process.exit(2)
    }
    console.log('✓ 复 diff 为零：装位与源码仓逐文件一致')
  }

  // 冒烟：import 装位 whoami.js + index.js（在仓目录跑 node -e，绝不 cd 进装位跑 --test）。
  const smoke = spawnSmoke()
  if (!smoke.ok) {
    console.error(`✗ 装位冒烟失败: ${smoke.stderr || smoke.stdout}`)
    process.exit(3)
  }
  console.log(`✓ 装位冒烟通过: ${smoke.stdout.trim()}`)
  console.log(`装位版本: ${JSON.parse(readFileSync(join(INSTALL_DIR, 'package.json'), 'utf8')).version}`)
}

function spawnSmoke() {
  const script = `
    Promise.all([
      import('${join(INSTALL_DIR, 'lib', 'whoami.js').replace(/'/g, "\\'")}'),
      import('${join(INSTALL_DIR, 'lib', 'index.js').replace(/'/g, "\\'")}'),
    ]).then(([whoami]) => {
      const r = whoami.buildWhoami()
      process.stdout.write('LOAD OK whoami=' + typeof whoami.buildWhoami + ' engine=' + r.engine + '/' + r.engineFrom + ' dsh=' + r.dsh + '/' + r.dshFrom)
    }).catch((e) => { process.stderr.write(String(e && e.stack || e)); process.exit(3) })
  `
  const result = spawnSync(process.execPath, ['-e', script], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 30000 })
  return { ok: result.status === 0, stdout: result.stdout || '', stderr: result.stderr || '' }
}

main()
