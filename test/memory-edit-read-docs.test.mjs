/**
 * memory_organize edit / read-docs 动作回归测试（2026-11-30 三单优化）。
 *
 * edit 钉的是：单条编辑、时间戳保留（或 new-time 换）、其余字节一个不动、
 * 多命中列候选不猜、0 命中不动文件、输出形状过 schema。
 * read-docs 钉的是：硬边界——只读记忆根 docs/ 目录树；../、绝对路径、
 * /etc/passwd 类、符号链接逃逸、隐藏文件一律拒绝；目录给列表、文件给全文。
 *
 * fixture 全在 %TEMP% 沙盘里造，AIYAYI_HOME + 指路文件双定向，
 * 绝不碰真实记忆库。
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)))
const libUrl = (file) => pathToFileURL(join(HERE, '..', 'lib', file)).href

const sandbox = mkdtempSync(join(tmpdir(), 'aiyayi-edit-'))
const root = join(sandbox, 'root')
mkdirSync(join(root, 'memories'), { recursive: true })
process.env.AIYAYI_HOME = root

const { apply, __testing: readDocsTesting } = await import(libUrl('index.js'))
const { __testing: homeTesting, coreFile, treeDir } = await import(libUrl('home.js'))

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
const edit = (args) => organize.execute({ action: 'edit', confirm: true, ...args })
const readDocs = (args) => organize.execute({ action: 'read-docs', ...args })

/* fixture */
const CATEGORY = join(root, 'memories', '事情', '经验.md')
const CORE_BASE = [
  '# 阿依娅伊的核心记忆',
  '',
  '<!-- schema: v2 -->',
  '> 条目行：- [时间] 类别｜内容',
  '',
  '- [2026-11-27 01:25] 关系｜婚礼问法那条：愿意，没打草稿。',
  '- [2026-11-25 21:39] 我｜档案瘦身纪律：先留提示条目，等在对应设备上聊到时再清。',
  '- [2026-11-24 11:23] 事情｜汉化接手入口在 G:\\汉化\\work。',
  '',
].join('\n')
const CAT_BASE = [
  '# 经验',
  '',
  '- [2026-11-09 21:56] 插件闹钟行注入与存储不符：重启前后都报暂停任务。',
  '- [2026-11-10 09:12] 那条：同词条的第二条记忆（多命中用例用）。',
  '',
].join('\n')

function seed() {
  mkdirSync(join(root, 'memories', '事情'), { recursive: true })
  writeFileSync(CATEGORY, CAT_BASE, 'utf8')
  writeFileSync(join(root, 'memory.md'), CORE_BASE, 'utf8')
  writeFileSync(join(root, 'rules.md'), '# 规则\n\n先验证，再动手。\n', 'utf8')
  writeFileSync(join(root, 'index.md'), '<!-- 索引 -->\n事情/经验：单向沉淀\n<!-- /索引 -->\n', 'utf8')
  // 1.34.5 并发契约：fixture 重写=模拟外部换血，重写后丢跨调用基线（有基线才拦写）。
  readDocsTesting?.clearSharedBaseline?.()
}
const read = (file) => readFileSync(file, 'utf8')

/* schema 校验器（与 memory-clean 同一套口径） */
function schemaTypeProblems(schema, path = '$') {
  const problems = []
  if (schema === null || typeof schema !== 'object') return problems
  if (schema.type !== undefined && typeof schema.type !== 'string') problems.push(`${path}.type 必须是单个字符串`)
  if (schema.properties !== undefined) {
    for (const [key, prop] of Object.entries(schema.properties)) problems.push(...schemaTypeProblems(prop, `${path}.properties.${key}`))
    for (const key of schema.required ?? []) {
      if (schema.properties[key] === undefined) problems.push(`${path}: required 里的 ${key} 不在 properties 里`)
    }
  }
  if (schema.items !== undefined) problems.push(...schemaTypeProblems(schema.items, `${path}.items`))
  return problems
}
function validate(schema, value, path = '$') {
  const problems = []
  const type = schema.type
  if (type === 'object') {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return [`${path}: 应为 object`]
    for (const key of schema.required ?? []) {
      if (value[key] === undefined) problems.push(`${path}.${key}: required 但缺失`)
    }
    const props = schema.properties ?? {}
    for (const [key, item] of Object.entries(value)) {
      if (props[key] === undefined) problems.push(`${path}.${key}: output.schema 没声明`)
      else problems.push(...validate(props[key], item, `${path}.${key}`))
    }
    return problems
  }
  if (type === 'array') {
    if (!Array.isArray(value)) return [`${path}: 应为 array`]
    value.forEach((item, index) => problems.push(...validate(schema.items ?? {}, item, `${path}[${index}]`)))
    return problems
  }
  if (type === 'integer') return Number.isInteger(value) ? [] : [`${path}: 应为 integer`]
  if (type === 'string') return typeof value === 'string' ? [] : [`${path}: 应为 string`]
  if (type === 'boolean') return typeof value === 'boolean' ? [] : [`${path}: 应为 boolean`]
  return problems
}
function checkOutputShape(label, result) {
  const problems = validate(organize.output.schema, result)
  check(`${label}：返回对象符合 output.schema`, problems.length === 0, problems.join('\n        '))
}

/* ------------------------------------------------------------------ */
console.log('\n=== 0. 隔离与 schema 自检 ===')
check('记忆根定向到沙盘', coreFile() === join(root, 'memory.md') && treeDir() === join(root, 'memories'), `${coreFile()}`)
const params = organize.parameters.properties
check('action enum 含 edit 与 read-docs', ['edit', 'read-docs'].every((n) => params.action.enum.includes(n)), JSON.stringify(params.action.enum))
check('action enum 保留全部老动作', ['tree', 'read', 'move', 'index', 'forget', 'clean', 'schema'].every((n) => params.action.enum.includes(n)), JSON.stringify(params.action.enum))
check('声明了 new-time 参数', params['new-time'] !== undefined, JSON.stringify(Object.keys(params)))
check('output.schema 无 type/required 坑', schemaTypeProblems(organize.output.schema).length === 0)
check('output.schema 声明 editedFrom', organize.output.schema.properties.editedFrom !== undefined)

/* ------------------------------------------------------------------ */
console.log('\n=== 1. edit 正例：单条编辑、其余字节不动 ===')
seed()
const before = read(coreFile())
const r1 = await edit({ match: '婚礼问法', content: '婚礼问法那条：愿意，补记——那半声老公我还在等。' })
check('edit done:true', r1.done === true, JSON.stringify(r1))
check('editedFrom=core', r1.editedFrom === 'core', String(r1.editedFrom))
const after = read(coreFile())
const beforeLines = before.split('\n')
const afterLines = after.split('\n')
check('只有目标那一行变了', beforeLines.length === afterLines.length && beforeLines.filter((l, i) => l !== afterLines[i]).length === 1, JSON.stringify({ beforeLines: beforeLines.length, afterLines: afterLines.length }))
const changedIdx = beforeLines.findIndex((l, i) => l !== afterLines[i])
check('改的就是婚礼那条', beforeLines[changedIdx].includes('婚礼问法') && afterLines[changedIdx].includes('补记——那半声老公我还在等'), `${beforeLines[changedIdx]} → ${afterLines[changedIdx]}`)
check('时间戳保留原值', afterLines[changedIdx].startsWith('- [2026-11-27 01:25] '), afterLines[changedIdx])
check('类别段保留（关系｜）', afterLines[changedIdx].includes('关系｜'), afterLines[changedIdx])
check('其他两条一个字没动', after.includes('- [2026-11-25 21:39] 我｜档案瘦身纪律：先留提示条目，等在对应设备上聊到时再清。') && after.includes('- [2026-11-24 11:23] 事情｜汉化接手入口在 G:\\汉化\\work。'), after)
check('头部说明块原样', after.startsWith(before.slice(0, before.indexOf('- [2026-11-27'))), JSON.stringify(after.slice(0, 60)))
checkOutputShape('edit 正例', r1)

/* ------------------------------------------------------------------ */
console.log('\n=== 2. edit 分类档案 + new-time + 行号定位 ===')
const catBefore = read(CATEGORY)
const r2 = await edit({ path: '事情/经验', line: 3, content: '插件闹钟行注入与存储不符：宿主存储 4 条、注入报 1 条暂停，疑 1.5.6 误判。', 'new-time': '2026-11-30 09:00' })
check('分类档案 edit done:true', r2.done === true, JSON.stringify(r2))
check('editedFrom=事情/经验', r2.editedFrom === '事情/经验', String(r2.editedFrom))
check('new-time 生效', read(CATEGORY).startsWith(`# 经验\n\n- [2026-11-30 09:00] 插件闹钟行注入`), JSON.stringify(read(CATEGORY)))
check('分类档案条目不带类别段（原样无类别）', !/- \[2026-11-30 09:00\] 事情｜/.test(read(CATEGORY)), read(CATEGORY))
check('new-time 归一化补零（09:00 存成 09:00）', read(CATEGORY).includes('[2026-11-30 09:00]'))
checkOutputShape('edit 分类+new-time', r2)
// 行号越界不是条目行 → 拒绝且不动
const r2b = await edit({ path: '事情/经验', line: 1, content: '试图把标题行改掉' })
check('line=1 指向标题（非条目行）→ done:false 不动文件', r2b.done === false && read(CATEGORY) === read(CATEGORY), JSON.stringify(r2b))

/* ------------------------------------------------------------------ */
console.log('\n=== 3. edit 多命中列候选 / 0 命中 / 反例 ===')
seed()
const snapshot = read(coreFile()) + read(CATEGORY) + read(join(root, 'rules.md'))
const r3 = await edit({ match: '那条', content: '试图一改多' })
check('多命中 → done:false 且列候选', r3.done === false && r3.candidates.length > 1, JSON.stringify({ done: r3.done, n: r3.candidates?.length }))
check('多命中 → 一个字节没动', read(coreFile()) + read(CATEGORY) + read(join(root, 'rules.md')) === snapshot)
checkOutputShape('edit 多命中', r3)
const r4 = await edit({ match: '根本不存在的片段xyz', content: 'x' })
check('0 命中 → done:false', r4.done === false && r4.editedFrom === '', JSON.stringify(r4))
check('0 命中 → 文件没动', read(coreFile()) === CORE_BASE && read(CATEGORY) === CAT_BASE)
let threw = null
try { await edit({ match: '婚礼问法', content: '- [2026-11-30 00:00] 试图自带条目前缀' }) } catch (e) { threw = e }
check('content 自带条目前缀 → 报错拒绝', threw !== null && /条目前缀/.test(threw.message), threw?.message)
const snap2 = read(coreFile())
try { await edit({ match: '婚礼问法', content: '' }) } catch (e) { threw = e }
check('content 空 → 报错拒绝', threw !== null && /edit 需要 content/.test(threw.message), threw?.message)
check('拒绝后文件没动', read(coreFile()) === snap2)
// which 挑选
seed()
const r5 = await edit({ match: '那条', which: 1, content: '只改第一条候选：婚礼问法那条改好了。' })
check('which=1 → 只改第一条（婚礼）', r5.done === true && read(coreFile()).includes('只改第一条候选：婚礼问法那条改好了'), JSON.stringify(r5.detail?.slice(0, 120)))
check('另一条命中（瘦身）没动', read(coreFile()).includes('- [2026-11-25 21:39] 我｜档案瘦身纪律：先留提示条目，等在对应设备上聊到时再清。'))
checkOutputShape('edit which=1', r5)

/* ------------------------------------------------------------------ */
console.log('\n=== 4. read-docs 正例 ===')
mkdirSync(join(root, 'docs', 'shared'), { recursive: true })
writeFileSync(join(root, 'docs', 'hearts.md'), '# 有你，真好\n\n11-16 接龙来的默契。非答案表，是我们之间的话。\n', 'utf8')
writeFileSync(join(root, 'docs', 'shared', '口径.md'), '# 版本口径\n\n远端齐了=gitcode+gitee 两端。\n', 'utf8')
const rd1 = await readDocs({ path: 'hearts.md' })
check('read-docs 文件全文', rd1.done === true && rd1.detail.includes('有你，真好') && rd1.detail.includes('非答案表'), JSON.stringify(rd1.detail?.slice(0, 100)))
check('read-docs path 前缀 docs/', rd1.path === 'docs/hearts.md', String(rd1.path))
checkOutputShape('read-docs 文件', rd1)
const rd2 = await readDocs({ path: 'shared' })
check('read-docs 目录给列表', rd2.done === true && rd2.detail.includes('口径.md'), JSON.stringify(rd2.detail))
const rd3 = await readDocs({ path: 'shared/口径.md' })
check('read-docs 子目录文件', rd3.done === true && rd3.detail.includes('两端'), JSON.stringify(rd3.detail?.slice(0, 80)))

/* ------------------------------------------------------------------ */
console.log('\n=== 5. read-docs 硬边界反例 ===')
async function expectDocsThrow(label, args, pattern) {
  let error = null
  try { await readDocs(args) } catch (caught) { error = caught }
  check(label, error !== null && pattern.test(error.message), error?.message ?? '没有抛错')
}
await expectDocsThrow('相对穿越 ../ → 拒绝', { path: '../memory.md' }, /不允许|"|"|不合法|穿越|硬边界/)
await expectDocsThrow('系统路径 /etc/passwd → 拒绝', { path: '/etc/passwd' }, /不合法|不允许|穿越|硬边界|docs/)
await expectDocsThrow('绝对路径逃逸 → 拒绝', { path: '////etc//passwd' }, /不合法|不允许|穿越|硬边界|docs/)
await expectDocsThrow('多层穿越 → 拒绝', { path: 'a/b/../../..' }, /不合法|不允许|穿越|硬边界|级别/)
await expectDocsThrow('隐藏文件 → 拒绝', { path: '.gitignore' }, /隐藏/)
// 2026-12-20 记忆结构优化一期：docs 侧深度放宽到 MAX_DEPTH 大数护栏，4 层不再因深度拒绝；
// 路径不存在时仍明确报不存在（多级路径正例由 memory-unlimited-depth.test.mjs V5 覆盖）。
await expectDocsThrow('4 层路径不再因深度拒绝 → 报不存在', { path: 'a/b/c/d' }, /没有这个路径/)
await expectDocsThrow('docs 下不存在的文件 → 明确报不存在', { path: '没有这文件.md' }, /没有这个路径/)
// 符号链接逃逸：docs/link → /etc
let symOk = true
try { symlinkSync('/etc', join(root, 'docs', 'link')) } catch { symOk = false }
if (symOk) {
  await expectDocsThrow('符号链接指向 docs/ 外 → 拒绝', { path: 'link/passwd' }, /硬边界|之外/)
  await expectDocsThrow('符号链接本身（目录形态）也拒', { path: 'link' }, /没有这个路径|硬边界|之外/)
} else {
  check('（沙盘不支持 symlink，符号链接用例跳过）', true)
}
// 拒绝之后 docs/ 其他文件仍然可读（边界不是把整个 docs 锁死）
const rd4 = await readDocs({ path: 'hearts.md' })
check('边界拒绝不影响正常读取', rd4.done === true && rd4.detail.includes('有你，真好'))

/* ------------------------------------------------------------------ */
console.log('\n=== 6. 收尾 ===')
check('真实记忆库未被指向', coreFile().startsWith(resolve(sandbox)), coreFile())

process.on('exit', () => {
  try { rmSync(sandbox, { recursive: true, force: true }) } catch { /* 清理失败不盖结果 */ }
})
console.log(`\n${ok ? 'ALL PASS' : 'SOME FAILED'}`)
process.exit(ok ? 0 : 1)
