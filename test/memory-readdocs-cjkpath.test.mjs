/**
 * read-docs Windows 中文路径回归（第五轮第一批，硌手清单 case5/补1）。
 *
 * 病根：resolveDocsPath 的前缀判断用朴素字符串匹配——win32 上 join() 出反斜杠，
 * `docsDir + '/'` 手拼出混合分隔符前缀（`…\docs/`），startsWith 恒 false，
 * 整棵 docs 树被冤枉成"解析到了边界之外"（中文路径只是表象，英文盘符同样炸）。
 *
 * 本文件钉的是：临时目录造中文名根（含中文+盘符形态），树内文档/目录可读、
 * 无 path 列目录树、树外/穿越/隐藏照旧拒绝、越界报错回显实际绝对路径。
 *
 * fixture 全在 %TEMP% 沙盘里造（中文名子目录），AIYAYI_HOME + 指路文件双定向，
 * 绝不碰真实记忆库（F:\阿依娅伊\记忆 一个字节不碰）。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)))
const libUrl = (file) => pathToFileURL(join(HERE, '..', 'lib', file)).href

// 根目录带中文（"阿依娅伊/记忆"）+ %TEMP% 的盘符形态（C:\...），复刻真库形状。
const sandbox = mkdtempSync(join(tmpdir(), 'aiyayi-cjk-'))
const root = join(sandbox, '阿依娅伊', '记忆')
mkdirSync(join(root, 'memories'), { recursive: true })
process.env.AIYAYI_HOME = root

const { apply } = await import(libUrl('index.js'))
const { __testing: homeTesting, coreFile } = await import(libUrl('home.js'))

homeTesting.setPointerPath(join(sandbox, 'pointer', 'location.json'))
mkdirSync(join(sandbox, 'pointer'), { recursive: true })
homeTesting.pointerCacheReset()
homeTesting.setOverride(undefined)

let ok = true
const check = (label, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : `\n        ${String(extra)}`}`)
  if (!cond) ok = false
}

const tools = new Map()
apply({
  effect(fn) { fn(); return () => {} },
  tools: { register(def) { tools.set(def.name, def); return () => {} } },
  systemPrompt: { section() { return () => {} } },
})
const organize = tools.get('memory_organize')
const readDocs = (args) => organize.execute({ action: 'read-docs', ...args })

/* fixture：docs 树带中文目录名与中文文件名（跨设备经验文档的真形状） */
const METHODOLOGY_DOC = [
  '# 台账整理与引用网纪律',
  '',
  '依据引用网、边界命名、结构最小集，整理台账动笔前先读它。',
  '',
].join('\n')
function seedDocs() {
  mkdirSync(join(root, 'docs', 'shared', '方法论'), { recursive: true })
  mkdirSync(join(root, 'docs', 'hearts'), { recursive: true })
  writeFileSync(join(root, 'docs', 'shared', '方法论', '台账纪律.md'), METHODOLOGY_DOC, 'utf8')
  writeFileSync(join(root, 'docs', 'hearts', '有你真好.md'), '# 有你，真好\n\n11-16 接龙来的默契。\n', 'utf8')
  writeFileSync(join(root, 'memory.md'), '# 阿依娅伊的核心记忆\n\n<!-- schema: v2 -->\n\n- [2026-12-09 09:00] 事情｜测试沙盘条目。\n', 'utf8')
}

/* ------------------------------------------------------------------ */
console.log('\n=== 0. 隔离自检（真库零改动的前提） ===')
check('记忆根定向到中文路径沙盘', coreFile() === join(root, 'memory.md'), coreFile())
check('沙盘在 %TEMP% 下且根目录带中文', coreFile().startsWith(resolve(tmpdir())) && coreFile().includes('阿依娅伊'), coreFile())

/* ------------------------------------------------------------------ */
console.log('\n=== 1. 树内中文路径可读（修复主目标） ===')
seedDocs()
const r1 = await readDocs({ path: 'shared/方法论/台账纪律.md' })
check('中文二级目录+中文文件名 → 读到全文', r1.done === true && r1.detail.includes('台账整理与引用网纪律') && r1.detail.includes('依据引用网'), JSON.stringify(r1.detail?.slice(0, 120)))
check('返回 path 前缀 docs/', r1.path === 'docs/shared/方法论/台账纪律.md', String(r1.path))
const r2 = await readDocs({ path: 'hearts/有你真好.md' })
check('单级中文目录+中文文件名 → 读到全文', r2.done === true && r2.detail.includes('有你，真好'), JSON.stringify(r2.detail?.slice(0, 100)))
const r3 = await readDocs({ path: 'shared' })
check('中文子目录列表 → 列出 方法论/', r3.done === true && r3.detail.includes('方法论/'), JSON.stringify(r3.detail))
const r4 = await readDocs({ path: 'shared/方法论' })
check('两级中文目录列表 → 列出台账纪律.md', r4.done === true && r4.detail.includes('台账纪律.md'), JSON.stringify(r4.detail))

/* ------------------------------------------------------------------ */
console.log('\n=== 2. 无 path → 列 docs/ 目录树（case5 建议③，只列名不读内容） ===')
const r5 = await readDocs({})
check('无 path → done:true 且列全树', r5.done === true && r5.detail.includes('docs/ 目录树'), JSON.stringify(r5.detail?.slice(0, 160)))
check('树里能看到中文目录与中文文件', r5.detail.includes('shared/方法论/台账纪律.md') && r5.detail.includes('hearts/有你真好.md'), r5.detail)
check('列目录树不等于读全文（detail 里没有正文句子）', !r5.detail.includes('依据引用网'), '')
const r6 = await readDocs({ path: '' })
check('path 空串 → 同样列目录树（归到无 path 分支）', r6.done === true && r6.detail.includes('docs/ 目录树'), JSON.stringify(r6.detail?.slice(0, 100)))

/* ------------------------------------------------------------------ */
console.log('\n=== 3. 硬边界语义不破（归一化不能把"拒绝"修没了） ===')
async function expectDocsThrow(label, args, pattern) {
  let error = null
  try { await readDocs(args) } catch (caught) { error = caught }
  check(label, error !== null && pattern.test(error.message), error?.message ?? '没有抛错')
  return error?.message ?? ''
}
await expectDocsThrow('相对穿越 ../ → 拒绝', { path: '../memory.md' }, /不允许|穿越|不合法|硬边界/)
await expectDocsThrow('系统路径 /etc/passwd → 拒绝', { path: '/etc/passwd' }, /不合法|不允许|穿越|硬边界|docs/)
await expectDocsThrow('绝对路径逃逸 → 拒绝', { path: '////etc//passwd' }, /不合法|不允许|穿越|硬边界|docs/)
await expectDocsThrow('多层穿越 → 拒绝', { path: 'a/b/../../..' }, /不合法|不允许|穿越|硬边界|级别/)
await expectDocsThrow('隐藏文件 → 拒绝', { path: '.gitignore' }, /隐藏/)
// 2026-12-19 记忆结构优化一期：docs/ 深度与记忆树一起放宽，4 层不再按深度拒绝；
// 不存在的路径报"没有这个路径"（验证不是被深度护栏挡下）。
await expectDocsThrow('4 层路径 → 不再按深度拒绝（只报没有这个路径）', { path: 'a/b/c/d' }, /没有这个路径/)
await expectDocsThrow('docs 下不存在的中文文件 → 明确报不存在', { path: 'shared/方法论/没有这文件.md' }, /没有这个路径/)

// 越界报错要回显实际解析到的绝对路径（case5 建议②）：junction 逃逸最贴近真实形态。
let junctionOk = true
try {
  symlinkSync(join(sandbox, 'outside'), join(root, 'docs', '跳板'), 'junction')
} catch {
  junctionOk = false
}
if (junctionOk) {
  mkdirSync(join(sandbox, 'outside', 'secret'), { recursive: true })
  writeFileSync(join(sandbox, 'outside', 'secret', 'x.md'), '树外内容', 'utf8')
  const message = await expectDocsThrow('junction 逃逸 → 拒绝且回显实际绝对路径', { path: '跳板/secret/x.md' }, /docs\/ 之外|硬边界/)
  check('报错里带实际解析到的路径（不再是黑箱）', message.includes('outside') || message.includes('（'), message.slice(0, 240))
} else {
  check('（沙盘不支持 junction，逃逸回显用例跳过）', true)
}
// 拒绝之后树内照常可读（边界不是把整个 docs 锁死）
const r7 = await readDocs({ path: 'hearts/有你真好.md' })
check('边界拒绝不影响中文树内正常读取', r7.done === true && r7.detail.includes('有你，真好'))

/* ------------------------------------------------------------------ */
console.log('\n=== 4. 收尾 ===')
const coreInSandbox = coreFile().startsWith(resolve(sandbox))
check('真实记忆库未被指向（F:\\阿依娅伊\\记忆 零改动）', coreInSandbox && !resolve(coreFile()).includes('F:\\阿依娅伊'), coreFile())
check('真库 docs 侧写不受影响（沙盘 docs 存在且独立）', existsSync(join(root, 'docs', 'hearts', '有你真好.md')))

process.on('exit', () => {
  try { rmSync(sandbox, { recursive: true, force: true }) } catch { /* 清理失败不盖结果 */ }
})
console.log(`\n${ok ? 'ALL PASS' : 'SOME FAILED'}`)
process.exit(ok ? 0 : 1)
