/**
 * find-docs 沙盘回归（1.34.5）：docs/ 树文档检索——lead 找文档不再靠猜名。
 *
 * 202611161506 实录：lead 找"台账写法"文档，猜名三次失败，最后靠翻目录树。
 * find-docs 三层匹配（文件名 > 标题 > 全文），多词 AND、子串命中、日期锚点。
 *
 * 钉五场景：
 *  ① 文件名命中（权重最高，排最前）；
 *  ② 标题命中（首行 # 标题）；
 *  ③ 内容命中（带前后各 1 行摘录，单文件 ≤3 处）；
 *  ④ 日期锚点（YYYYMMDD 数字串当子串）；
 *  ⑤ 无命中（零候选+口径提示句）。
 * 附加钉：limit 夹取、path 子目录限定与穿越拒绝、.md 容错（read-docs 补扩展名）、
 * .bak-* 跳过但文本类文档（无后缀/.txt/.json/.csv 等）纳入、输出末尾固定带"精读用 read-docs"口径句。
 *
 * fixture 全在 %TEMP% 沙盘（AIYAYI_HOME 双定向），真实记忆库零改动。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)))
const libUrl = (file) => pathToFileURL(join(HERE, '..', 'lib', file)).href

const sandbox = mkdtempSync(join(tmpdir(), 'aiyayi-finddocs-'))
const root = join(sandbox, 'root')
mkdirSync(join(root, 'memories'), { recursive: true })
mkdirSync(join(root, 'docs', 'shared', 'methodology'), { recursive: true })
mkdirSync(join(root, 'docs', 'manuals'), { recursive: true })
mkdirSync(join(root, 'docs', 'projects'), { recursive: true })
process.env.AIYAYI_HOME = root

const { apply, __testing } = await import(libUrl('index.js'))
const { __testing: homeTesting } = await import(libUrl('home.js'))
homeTesting.setPointerPath(join(sandbox, 'pointer', 'location.json'))
mkdirSync(join(sandbox, 'pointer'), { recursive: true })
homeTesting.pointerCacheReset()
homeTesting.setOverride(undefined)

let ok = true
let passed = 0
const check = (label, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : `\n        ${String(extra)}`}`)
  if (cond) passed += 1
  if (!cond) ok = false
}

const tools = new Map()
apply({
  effect(fn) { fn(); return () => {} },
  tools: { register(def) { tools.set(def.name, def); return () => {} } },
  systemPrompt: { section() { return () => {} } },
})
const organize = tools.get('memory_organize')
const run = (args) => organize.execute(args)

/* ---------------- fixture：docs/ 树三份 .md + 一份 .txt + 一份无后缀 + 一份 .bak + 一份二进制 ---------------- */
writeFileSync(join(root, 'docs', 'manuals', '20261204-台账写法手册.md'), [
  '# 台账写法手册',
  '',
  '台账整理动笔前先读引用网纪律。',
  '锚点：20261204 台账整理与引用网纪律。',
  '',
].join('\n'), 'utf8')
writeFileSync(join(root, 'docs', 'shared', 'methodology', '方法纪律.md'), [
  '# 方法纪律',
  '',
  '依据引用网组织证据链。',
  '台账类文档都要过这一关。',
  '',
].join('\n'), 'utf8')
writeFileSync(join(root, 'docs', 'projects', '分期规划.md'), [
  '# 管家计划',
  '',
  '记忆自主治理循环三期规划：一期手眼齐装。',
  '二期长腿，三期长神经。',
  '',
].join('\n'), 'utf8')
writeFileSync(join(root, 'docs', 'manuals', '旧版台账写法手册.md.bak-20261201'), 'title 线索：台账写法旧版（应被跳过）', 'utf8')
writeFileSync(join(root, 'docs', 'notes.txt'), '台账写法线索在 txt 里（非 .md 文本类，应被纳入）', 'utf8')
writeFileSync(join(root, 'docs', '20261226-交接台账线索'), '台账写法线索在无后缀文档里（应被纳入）', 'utf8')
writeFileSync(join(root, 'docs', 'cover.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00, 0x74, 0x61, 0x69, 0x64, 0x61, 0x69, 0x20, 0x62, 0x69, 0x6e]))

/* ---------------- 场景①：文件名命中（权重最高） ---------------- */
{
  const r = await run({ action: 'find-docs', query: '台账写法' })
  check('①文件名命中：有候选', Array.isArray(r.candidates) && r.candidates.length > 0, r.detail)
  const first = r.candidates[0]
  check('①文件名命中：第一名是 manuals 台账手册', first?.path === 'docs/manuals/20261204-台账写法手册.md', first?.path)
  check('①文件名命中：命中方式=文件名（折进 content/preview）', first?.content?.includes('命中方式：文件名') && first?.preview?.includes('[文件名]'), JSON.stringify({ content: first?.content, preview: first?.preview }))
  check('①文件名命中：绝对路径=file', typeof first?.file === 'string' && first.file.endsWith('20261204-台账写法手册.md'), first?.file)
  check('①文件名命中：字节数/行数/标题齐（折进 content）', first?.content?.includes('5 行') && first?.content?.includes('标题：台账写法手册') && /\d+B/.test(first?.content || ''), JSON.stringify(first?.content))
  check('①文件名命中：末尾带精读口径句', r.detail.includes('精读用 read-docs'), r.detail)
  // 1.34.5 值校验回归闸：每个候选必须恰好是声明的 7 字段（无 relPath/absPath/bytes 等内部字段），
  // 且顶层不再吐未声明的 total——这正是结构测试绿、真机值校验炸的那一层。
  const DECLARED = ['path', 'file', 'line', 'time', 'kind', 'content', 'preview']
  check('①值校验闸：候选字段恰好=声明的 7 个', r.candidates.every((c) => {
    const keys = Object.keys(c).sort()
    return keys.length === DECLARED.length && DECLARED.every((k) => keys.includes(k))
  }), JSON.stringify(r.candidates.map((c) => Object.keys(c))))
  check('①值校验闸：顶层无未声明的 total', !Object.hasOwn(r, 'total'), JSON.stringify(Object.keys(r)))
}

/* ---------------- 场景②：标题命中 ---------------- */
{
  const r = await run({ action: 'find-docs', query: '管家计划' })
  const hit = r.candidates.find((item) => item.path === 'docs/projects/分期规划.md')
  check('②标题命中：找到管家计划文档', !!hit, r.detail)
  check('②标题命中：命中方式=标题（折进 content/preview）', hit?.content?.includes('命中方式：标题') && hit?.preview?.includes('[标题]'), JSON.stringify({ content: hit?.content, preview: hit?.preview }))
  check('②标题命中：标题=# 后内容（折进 content）', hit?.content?.includes('标题：管家计划'), hit?.content)
}

/* ---------------- 场景③：内容命中（多词 AND + 摘录） ---------------- */
{
  const r = await run({ action: 'find-docs', query: '引用网 证据链' })
  const hit = r.candidates.find((item) => item.path === 'docs/shared/methodology/方法纪律.md')
  check('③内容命中：多词 AND 找到引用网纪律', !!hit, r.detail)
  check('③内容命中：命中方式=全文（折进 content/preview）', hit?.content?.includes('命中方式：全文') && hit?.preview?.includes('[全文]'), JSON.stringify({ content: hit?.content, preview: hit?.preview }))
  check('③内容命中：摘录带前后行（折进 content）', hit?.content?.includes('【') && hit?.content?.includes('】'), JSON.stringify(hit?.content))
  check('③内容命中：line=首个摘录行号>0', Number.isInteger(hit?.line) && hit.line >= 1, hit?.line)
}

/* ---------------- 场景④：日期锚点（YYYYMMDD 子串） ---------------- */
{
  const r = await run({ action: 'find-docs', query: '20261204' })
  check('④日期锚点：文件名里的日期串命中', r.candidates.some((item) => item.path === 'docs/manuals/20261204-台账写法手册.md'), r.detail)
}

/* ---------------- 场景⑤：无命中 ---------------- */
{
  const r = await run({ action: 'find-docs', query: '不存在的词根xyzq' })
  check('⑤无命中：候选为空且无 total', r.candidates?.length === 0 && !Object.hasOwn(r, 'total'), JSON.stringify({ c: r.candidates?.length, keys: Object.keys(r) }))
  check('⑤无命中：详情带口径提示句', r.detail.includes('精读用 read-docs'), r.detail)
}

/* ---------------- 附加钉 ---------------- */
{
  // limit 夹取：>50 取 50、非法取默认
  const r1 = await run({ action: 'find-docs', query: '台账写法', limit: 99 })
  check('附加：limit 夹取不炸（99→内部上限）', r1.done === true, r1.detail)
  // path 限定子目录
  const r2 = await run({ action: 'find-docs', query: '台账写法', path: 'manuals' })
  check('附加：path 限定子目录后命中', r2.candidates.every((item) => item.path.startsWith('docs/manuals/')), JSON.stringify(r2.candidates?.map((c) => c.path)))
  // path 穿越
  let crossingRejected = false
  try { await run({ action: 'find-docs', query: '台账', path: '../memories' }) } catch { crossingRejected = true }
  check('附加：path 穿越被拒', crossingRejected)
  // 空 query
  let emptyQueryRejected = false
  try { await run({ action: 'find-docs', query: '   ' }) } catch { emptyQueryRejected = true }
  check('附加：空 query 被拒（带修法提示）', emptyQueryRejected)
  // .bak-* 与二进制跳过；非 .md 文本类（.txt / 无后缀）纳入候选
  const r3 = await run({ action: 'find-docs', query: '台账' })
  check('附加：.bak-* 与二进制不进候选', !r3.candidates.some((item) => item.path.includes('.bak-') || item.path.endsWith('.png')), JSON.stringify(r3.candidates?.map((c) => c.path)))
  check('附加：.txt 文本类纳入候选', r3.candidates.some((item) => item.path === 'docs/notes.txt'), JSON.stringify(r3.candidates?.map((c) => c.path)))
  check('附加：无后缀文本类纳入候选', r3.candidates.some((item) => item.path === 'docs/20261226-交接台账线索'), JSON.stringify(r3.candidates?.map((c) => c.path)))
}

/* ---------------- read-docs .md 容错（同批修法） ---------------- */
{
  const r = await run({ action: 'read-docs', path: 'manuals/20261204-台账写法手册' })
  check('附加：read-docs 不带 .md 自动补全读取', r.done === true && r.detail.includes('# 台账写法手册'), r.detail?.slice(0, 120))
}

/* ---------------- find-docs 只读零写入：docs/ 树字节零变化 ---------------- */
{
  const { readFileSync } = await import('node:fs')
  const snap = ['manuals/20261204-台账写法手册.md', 'shared/methodology/方法纪律.md', 'projects/分期规划.md']
    .map((rel) => readFileSync(join(root, 'docs', rel), 'utf8'))
  await run({ action: 'find-docs', query: '台账 管家 引用网' })
  const after = ['manuals/20261204-台账写法手册.md', 'shared/methodology/方法纪律.md', 'projects/分期规划.md']
    .map((rel) => readFileSync(join(root, 'docs', rel), 'utf8'))
  check('只读零写入：find-docs 前后文件内容逐字节一致', snap.every((text, i) => text === after[i]))
}

console.log(`\nfind-docs 沙盘：${passed} PASS / ${ok ? '全绿' : '有 FAIL'}`)
rmSync(sandbox, { recursive: true, force: true })
process.exit(ok ? 0 : 1)
