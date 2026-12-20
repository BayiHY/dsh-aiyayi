/**
 * Bug B 跨平台回归（2026-12-10 1.30.9）：read-docs/write-docs 边界判断的
 * 路径归一化统一分发点 normalizeAbsPath + isInsideNormalizedDir。
 *
 * 背景：normalizeWinPath（8f66731）只处理了 win32 分隔符/盘符；本轮把它升级为
 * 跨平台分发点——入口收敛一处，分支各走各的：
 *  · win32 形状（`X:/`）：反斜杠→正斜杠、盘符小写；
 *  · POSIX 形状（`/`）：resolve 展开（折叠 //、/./）后原样返回——安卓 proot
 *    的现有行为逐字节不变（安卓侧今天跑得好好的，绝不能被这次修复改坏）。
 * 判据 = 形状正则（与 process.platform 天然一致，不硬编码平台）。
 *
 * 硬边界语义不回退：穿越/隐藏/反斜杠/树外/软链逃逸照旧拒绝（8f66731 的回归
 * 用例 memory-readdocs-cjkpath.test.mjs 继续全绿兜底）。
 *
 * 验证矩阵（lead 转达李浩 16:53 要求）：
 *  · Windows 中文根真实读 docs/ 文件（D:\阿依娅伊\记忆 真库只读探测 + 沙盘全链路）；
 *  · POSIX 形状路径：mock（win32 进程不伪造 POSIX resolve 语义，只验纯函数
 *    比较逻辑 + 归一化分发口径），已标注 mock；
 *  · location.json 指路重定向：沙盘真实链路（setPointerPath 指到非默认位置）。
 *
 * fixture 全在 %TEMP% 沙盘，真实记忆库零改动（真库只做只读探测且单列）。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)))
const libUrl = (file) => pathToFileURL(join(HERE, '..', 'lib', file)).href

let ok = true
const check = (label, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : `\n        ${String(extra)}`}`)
  if (!cond) ok = false
}

/* ------------------------------------------------------------------ *
 * 0. 纯函数矩阵（不依赖文件系统；POSIX 形状为 mock——win32 进程的 resolve
 *    不会产出 POSIX 绝对路径，这里只验归一化/比较逻辑本身）
 * ------------------------------------------------------------------ */
console.log('\n=== 0. 归一化/树内判断纯函数矩阵（POSIX 形状为 mock） ===')
const { apply, __testing } = await import(libUrl('index.js'))
const { normalizeAbsPath, isInsideNormalizedDir } = __testing

// win32 形状（本机真实执行）：这些用例只在本机=Windows 时成立（resolve 语义
// 是平台相关的），非 win32 平台（如 Android proot）跳过，不算 FAIL。
const isWin32 = process.platform === 'win32'
const win32Check = (label, cond, extra = '') => {
  if (isWin32) return check(label, cond, extra)
  console.log(`SKIP  ${label}——非 win32 平台（${process.platform}），win32 形状用例跳过`)
}
win32Check('win32：反斜杠统一成正斜杠', normalizeAbsPath('D:\\阿依娅伊\\记忆\\docs') === 'd:/阿依娅伊/记忆/docs', normalizeAbsPath('D:\\阿依娅伊\\记忆\\docs'))
win32Check('win32：盘符大写→小写（仅盘符，路径其余部分不动）', normalizeAbsPath('D:/X') === 'd:/X' && normalizeAbsPath('F:/阿依娅伊') === 'f:/阿依娅伊')
win32Check('win32：混合分隔符归一', normalizeAbsPath('D:\\阿依娅伊/记忆\\docs/x') === 'd:/阿依娅伊/记忆/docs/x', normalizeAbsPath('D:\\阿依娅伊/记忆\\docs/x'))
win32Check('win32：中文原样保留（不 encode 不转义）', normalizeAbsPath('D:\\阿依娅伊\\记忆\\docs\\shared') === 'd:/阿依娅伊/记忆/docs/shared')
win32Check('win32：折叠 // 与 /./（resolve 语义）', normalizeAbsPath('D:\\阿依娅伊\\记忆\\docs\\.\\shared') === 'd:/阿依娅伊/记忆/docs/shared', normalizeAbsPath('D:\\阿依娅伊\\记忆\\docs\\.\\shared'))

// POSIX 形状（mock：win32 进程手工喂 POSIX 形状字符串，resolve 不会改它——
// win32 的 resolve 把 /foo 当当前盘根的相对路径展开，POSIX 形状仅在真实 POSIX
// 进程里产出；此处验证的是"POSIX 分支=原样返回、不改大小写"这条契约）
check('POSIX（mock）：绝对路径原样、不写盘符', isInsideNormalizedDir('/sdcard/1/dsh/aiyayi-memory/docs/shared/x.md', '/sdcard/1/dsh/aiyayi-memory/docs') === true)
check('POSIX（mock）：树内子路径=树内', isInsideNormalizedDir('/root/.dsh/aiyayi-memory/docs/a.md', '/root/.dsh/aiyayi-memory/docs') === true)
check('POSIX（mock）：兄弟目录不误吞（/docs2 ≠ /docs）', isInsideNormalizedDir('/sdcard/docs2/x', '/sdcard/docs') === false)
check('POSIX（mock）：前缀同串但更长路径不误吞', isInsideNormalizedDir('/sdcard/1/dsh/aiyayi-memory/docsx/y', '/sdcard/1/dsh/aiyayi-memory/docs') === false)
check('POSIX（mock）：等于目录本身=树内（列目录场景）', isInsideNormalizedDir('/sdcard/1/dsh/aiyayi-memory/docs', '/sdcard/1/dsh/aiyayi-memory/docs') === true)
win32Check('win32：兄弟目录不误吞（d:/docs2 ≠ d:/docs）', isInsideNormalizedDir('d:/docs2/x', 'd:/docs') === false)
win32Check('win32：树内判断（中文根）', isInsideNormalizedDir('d:/阿依娅伊/记忆/docs/shared/methodology/x.md', 'd:/阿依娅伊/记忆/docs') === true)
win32Check('win32：树外判断', isInsideNormalizedDir('e:/别处/docs/x.md', 'd:/阿依娅伊/记忆/docs') === false)

/* ------------------------------------------------------------------ *
 * 1. 沙盘全链路：Windows 中文根名（与真库同形状）
 * ------------------------------------------------------------------ */
console.log('\n=== 1. 沙盘全链路：中文记忆根（AIYAYI_HOME + 指路文件双定向） ===')
const sandbox = mkdtempSync(join(tmpdir(), 'aiyayi-cjk-'))
// 沙盘根名含中文 + 全角括号，复刻真库 D:\阿依娅伊\记忆 的形状
const root = join(sandbox, '阿依娅伊（测试）记忆')
mkdirSync(join(root, 'docs', 'shared', 'methodology'), { recursive: true })
mkdirSync(join(root, 'memories'), { recursive: true })
writeFileSync(join(root, 'docs', 'shared', 'methodology', '20261209-硌手清单.md'), '# 硌手清单\n\n正文一小段。\n', 'utf8')
writeFileSync(join(root, 'docs', 'hearts.md'), '# hearts\n', 'utf8')
process.env.AIYAYI_HOME = root

const { __testing: homeTesting, coreFile } = await import(libUrl('home.js'))
homeTesting.setPointerPath(join(sandbox, 'pointer', 'location.json'))
mkdirSync(join(sandbox, 'pointer'), { recursive: true })
homeTesting.pointerCacheReset()
homeTesting.setOverride(undefined)

const tools = new Map()
apply({
  effect(fn) { fn(); return () => {} },
  tools: { register(def) { tools.set(def.name, def); return () => {} } },
  systemPrompt: { section() { return () => {} } },
})
const organize = tools.get('memory_organize')

check('记忆根定向到中文沙盘', coreFile() === join(root, 'memory.md'), coreFile())

{
  const r = await organize.execute({ action: 'read-docs', path: 'shared/methodology/20261209-硌手清单.md' })
  check('中文根：read-docs 读树内文件成功（不再误判越界）', r.done === true && (r.detail ?? '').includes('正文一小段'), String(r.detail ?? '').slice(0, 160))
}
{
  const r = await organize.execute({ action: 'read-docs', path: 'shared' })
  check('中文根：read-docs 列目录成功', r.done === true && (r.detail ?? '').includes('methodology'), String(r.detail ?? '').slice(0, 160))
}
{
  const r = await organize.execute({ action: 'read-docs' })
  check('中文根：无 path 列 docs 树成功', r.done === true && (r.detail ?? '').includes('hearts.md'), String(r.detail ?? '').slice(0, 200))
}
{
  let msg = ''
  try { await organize.execute({ action: 'read-docs', path: '../../outside.md' }) } catch (e) { msg = String(e.message) }
  check('中文根：穿越照样拒绝（硬边界不回退）', msg.includes('不允许') || msg.includes('..'), msg.slice(0, 120))
}
{
  let msg = ''
  try { await organize.execute({ action: 'read-docs', path: '../not-in-docs.md' }) } catch (e) { msg = String(e.message) }
  // 防线一（cleanDocsRel）先把 `..` 拦下——这是期望的主拒绝路径；
  // "边界之外"（normalizeAbsPath 前缀判断）是 resolve 逃逸时的防御纵深。
  check('中文根：docs 外路径照样拒绝（防线一穿越闸或防线二边界闸）', msg.includes('路径穿越拒绝') || (msg.includes('边界之外') && msg.includes('实际解析到')), msg.slice(0, 160))
}
{
  // write-docs 同边界（共用硬边界）
  const r = await organize.execute({ action: 'write-docs', path: 'shared/methodology/new-doc.md', content: '# 新文档\n' })
  const preview = String(r.detail ?? '')
  check('中文根：write-docs 树内预览成功', preview.includes('预览'), preview.slice(0, 120))
  let msg = ''
  try { await organize.execute({ action: 'write-docs', path: '../escape.md', content: 'x' }) } catch (e) { msg = String(e.message) }
  check('中文根：write-docs 树外照样拒绝（穿越闸或边界闸）', msg.includes('路径穿越拒绝') || msg.includes('边界之外'), msg.slice(0, 120))
}

/* ------------------------------------------------------------------ *
 * 2. location.json 指路重定向：记忆根 != 默认路径（安卓的指路机制同形状）
 * ------------------------------------------------------------------ */
console.log('\n=== 2. 指路文件重定向（location.json → 非默认记忆根） ===')
const redirected = join(sandbox, 'redirected-记忆根')
mkdirSync(join(redirected, 'docs', 'manuals'), { recursive: true })
writeFileSync(join(redirected, 'docs', 'manuals', 'TTS.md'), '# TTS 手册\n', 'utf8')
mkdirSync(join(sandbox, 'pointer2'), { recursive: true })
writeFileSync(join(sandbox, 'pointer2', 'location.json'), JSON.stringify({ root: redirected }), 'utf8')
{
  // 重置模块状态指向第二套指路文件
  homeTesting.setPointerPath(join(sandbox, 'pointer2', 'location.json'))
  homeTesting.pointerCacheReset()
  homeTesting.setOverride(undefined)
  // organize 的 execute 内部走 resolveRoot 动态解析，重定向后读新根
  const r = await organize.execute({ action: 'read-docs', path: 'manuals/TTS.md' })
  check('重定向后：read-docs 读新根 docs 成功', r.done === true && (r.detail ?? '').includes('TTS 手册'), String(r.detail ?? '').slice(0, 160))
  let msg = ''
  try { await organize.execute({ action: 'read-docs', path: 'shared/methodology/20261209-硌手清单.md' }) } catch (e) { msg = String(e.message) }
  check('重定向后：旧根的文件不在新根边界内（不存在或越界拒绝）', msg.includes('没有这个路径') || msg.includes('边界之外'), msg.slice(0, 160))
}

/* ------------------------------------------------------------------ *
 * 3. 真库只读探测（D:\阿依娅伊\记忆 —— 本机真实中文记忆根；只读不写）
 *    注：本测试进程不指向真库（AIYAYI_HOME 仍指沙盘），此处单独起一个
 *    子进程用真库跑 read-docs，验证"真中文根+真文档"端到端。
 * ------------------------------------------------------------------ */
console.log('\n=== 3. 真库只读探测（子进程，真实中文根 D:\\阿依娅伊\\记忆） ===')
const REAL_ROOT = 'D:\\阿依娅伊\\记忆'
const REAL_DOC = join(REAL_ROOT, 'docs', 'shared', 'methodology', '20261209-记忆整理工具硌手清单与优化诉求.md')
if (existsSync(REAL_DOC)) {
  const { execFileSync } = await import('node:child_process')
  const probeScript = `
    process.env.AIYAYI_HOME = ${JSON.stringify(REAL_ROOT)}
    import(${JSON.stringify(pathToFileURL(join(HERE, '..', 'lib', 'index.js')).href)}).then(async ({ apply }) => {
      const tools = new Map()
      apply({ effect(fn) { fn(); return () => {} }, tools: { register(d) { tools.set(d.name, d); return () => {} } }, systemPrompt: { section() { return () => {} } } })
      const r = await tools.get('memory_organize').execute({ action: 'read-docs', path: 'shared/methodology/20261209-记忆整理工具硌手清单与优化诉求.md' })
      console.log(JSON.stringify({ done: r.done, head: String(r.detail ?? '').slice(0, 60) }))
    })
  `
  try {
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', probeScript], { encoding: 'utf8', timeout: 30000 })
    const parsed = JSON.parse(out.trim().split('\n').filter((l) => l.startsWith('{'))[0])
    check('真库（真实中文根）：read-docs 端到端成功', parsed.done === true && parsed.head.includes('硌手清单'), JSON.stringify(parsed).slice(0, 160))
  } catch (e) {
    check('真库（真实中文根）：read-docs 端到端成功', false, String(e.message).slice(0, 200))
  }
} else {
  console.log('SKIP  真库探测：本机不存在真库文档（家里机/单位机差异，不判失败）')
}

process.on('exit', () => {
  try { rmSync(sandbox, { recursive: true, force: true }) } catch { /* 清理失败不盖结果 */ }
})
console.log(`\n${ok ? 'ALL PASS' : 'SOME FAILED'}`)
process.exit(ok ? 0 : 1)
