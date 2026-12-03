/**
 * 指路文件双路径回退回归测试（1.27.0）。
 *
 * 背景（seed-tracer 取证定性）：mig-pack 迁移把 location.json 落在
 * $DSH_HOME/aiyayi/，而读指针原来只认主路径 ~/.dsh/aiyayi/location.json——
 * 迁移后指路永不生效。1.27.0 修法：读指针时主路径**不存在**才尝试副路径
 * （DSH_HOME 取环境变量，未设则无副候选）；只加读路径，写入仍按现役口径。
 *
 * 全程用 homeTesting 注入口把主/副路径都搬进沙盘，绝不写真机指路文件
 * （2026-11-08 教训：临时指针会劫持运行中的记忆根）。
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)))
const home = await import(pathToFileURL(join(HERE, '..', 'lib', 'home.js')).href)
const { __testing: homeTesting, resolveRoot } = home

let ok = true
const check = (label, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : `\n        ${String(extra)}`}`)
  if (!cond) ok = false
}
const cleanup = []

/** 在沙盘里放一个合法指路文件（root 指向同目录下的 mem-root）。 */
function plantPointer(dir) {
  mkdirSync(dir, { recursive: true })
  const root = join(dir, 'mem-root')
  mkdirSync(root, { recursive: true })
  writeFileSync(join(dir, 'location.json'), `${JSON.stringify({ version: 1, root }, null, 2)}\n`, 'utf8')
  return { file: join(dir, 'location.json'), root }
}

/** 主/副路径都指向空沙盘目录（文件都不存在）。 */
function sandboxPaths() {
  const dir = mkdtempSync(join(tmpdir(), 'aiyayi-ptr-'))
  cleanup.push(dir)
  return { dir, primary: join(dir, 'primary', 'location.json'), fallback: join(dir, 'fallback', 'location.json') }
}

try {
  /* ---------- 状态一：仅主路径存在 → 生效主路径 ---------- */
  {
    const { dir, primary, fallback } = sandboxPaths()
    const planted = plantPointer(join(dir, 'primary'))
    homeTesting.setPointerPath(primary)
    homeTesting.setPointerFallbackPath(fallback)
    const r = resolveRoot()
    check('仅主路径：source=pointer 生效', r.source === 'pointer' && r.reachable, JSON.stringify({ source: r.source, root: r.root }))
    check('仅主路径：root 取主路径文件', r.root === planted.root, `${r.root} != ${planted.root}`)
    check('仅主路径：pointerPath 报主路径', r.pointerPath === primary, r.pointerPath)
  }

  /* ---------- 状态二：仅副路径存在（主缺）→ 回退读副路径 ---------- */
  {
    const { dir, primary, fallback } = sandboxPaths()
    const planted = plantPointer(join(dir, 'fallback'))
    homeTesting.setPointerPath(primary) // 主路径文件不创建
    homeTesting.setPointerFallbackPath(fallback)
    const r = resolveRoot()
    check('仅副路径：主缺时回退生效', r.source === 'pointer' && r.reachable, JSON.stringify({ source: r.source, root: r.root }))
    check('仅副路径：root 取副路径文件', r.root === planted.root, `${r.root} != ${planted.root}`)
    check('仅副路径：pointerPath 报实际副路径', r.pointerPath === fallback, r.pointerPath)
  }

  /* ---------- 状态三：两处都没有 → 走 AIYAYI_HOME/默认 ---------- */
  {
    const { primary, fallback } = sandboxPaths()
    homeTesting.setPointerPath(primary)
    homeTesting.setPointerFallbackPath(fallback)
    const r = resolveRoot()
    check('都无：不误报 pointer 来源', r.source !== 'pointer', r.source)
    check('都无：pointerPath 报主路径（实际没读到）', r.pointerPath === primary, r.pointerPath)
    check(
      '都无：落 AIYAYI_HOME 或默认',
      process.env.AIYAYI_HOME
        ? r.source === 'env' && r.root === process.env.AIYAYI_HOME
        : r.source === 'default' && r.root === join(process.env.HOME ?? '', '.dsh', 'aiyayi'),
      JSON.stringify({ source: r.source, root: r.root }),
    )
  }

  /* ---------- 补充：主路径坏指针不静默跳副路径（防分叉纪律） ---------- */
  {
    const { dir, primary, fallback } = sandboxPaths()
    mkdirSync(join(dir, 'primary'), { recursive: true })
    writeFileSync(primary, '{ this is not json', 'utf8')
    const planted = plantPointer(join(dir, 'fallback'))
    homeTesting.setPointerPath(primary)
    homeTesting.setPointerFallbackPath(fallback)
    const r = resolveRoot()
    check(
      '主坏+副好：坏指针硬失败不静默回退',
      r.source === 'pointer' && r.reachable === false && r.pointerError !== null && r.pointer === null,
      JSON.stringify({ source: r.source, reachable: r.reachable, err: r.pointerError }),
    )
    check('主坏+副好：root 不变成副路径的', r.root !== planted.root, `${r.root} == ${planted.root}?`)
  }

  /* ---------- 补充：写路径仍只写主路径（只加读不加写） ---------- */
  {
    const { dir, primary, fallback } = sandboxPaths()
    homeTesting.setPointerPath(primary)
    homeTesting.setPointerFallbackPath(fallback)
    let stayErr = null
    try {
      await home.relocateTo(join(dir, 'unused-target'), { stay: true })
    } catch (error) {
      stayErr = error
    }
    const primaryNow = existsSync(primary)
    const fallbackNow = existsSync(fallback)
    check(
      '写路径回归：stay 写指针落主路径、副路径不被写',
      stayErr === null && primaryNow === true && fallbackNow === false,
      `err:${stayErr?.message ?? '无'} 主:${primaryNow} 副:${fallbackNow}`,
    )
  }
} finally {
  homeTesting.setPointerPath(null)
  homeTesting.setPointerFallbackPath(null)
  for (const dir of cleanup) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {}
  }
}

console.log(`\nhome-pointer-fallback.test：${ok ? 'PASS' : 'FAIL'}`)
if (!ok) process.exit(1)
