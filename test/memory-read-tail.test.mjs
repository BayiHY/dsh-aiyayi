/**
 * memory_organize read 接手视图 tail=N 回归（2026-12-12 优化 P3）。
 *
 * 验：
 *  1. tail=N 按文件尾部取最新 N 条，时间倒序，带行号+时间戳+40字摘要；
 *  2. tailEntries 结构化字段齐、过 output.schema；
 *  3. 与 topic/offset/limit/range 互斥，非正整数/超上限报错；
 *  4. 只读零写入、health 全档统计、规则/索引文件无条目仍走全文；
 *  5. 不传 tail 的 read 行为与旧版完全一致。
 *
 * fixture 全在 %TEMP% 沙盘，不碰真实记忆库。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)))
const libUrl = (file) => pathToFileURL(join(HERE, '..', 'lib', file)).href

const sandbox = mkdtempSync(join(tmpdir(), 'aiyayi-tail-'))
const root = join(sandbox, 'root')
mkdirSync(join(root, 'memories', '事情'), { recursive: true })
process.env.AIYAYI_HOME = root

const { apply } = await import(libUrl('index.js'))
const { __testing: homeTesting } = await import(libUrl('home.js'))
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
const organize = (args) => tools.get('memory_organize').execute(args)

let ok = true
const check = (label, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : `\n        ${String(extra)}`}`)
  if (!cond) ok = false
}

const ARCHIVE = [
  '# 暗影回忆录',
  '',
  '- [2026-12-09 10:00] 事情｜旧结论：早期里程碑（该被 tail 排除）',
  '- [2026-12-10 10:00] 事情｜描边v1重画完成（太白，待改v2）',
  '- [2026-12-11 22:45] 事情｜描边v2重画完成：五档口径，待肉眼验',
  '- [2026-12-11 22:57] 事情｜1183妥协译文v2生成：29条拟替换待过目',
  '- [2026-12-12 00:18] 事情｜档案治理决定：按新口径整理',
  '',
].join('\n')
const file = join(root, 'memories', '事情', '暗影回忆录.md')
writeFileSync(file, ARCHIVE, 'utf8')
writeFileSync(join(root, 'memory.md'), '# 记忆\n', 'utf8')
writeFileSync(join(root, 'rules.md'), '# 规则\n\n一条规则。\n', 'utf8')
writeFileSync(join(root, 'index.md'), '- 事情/暗影回忆录：测试\n', 'utf8')

const snapshot = () => ({ archive: readFileSync(file, 'utf8'), core: readFileSync(join(root, 'memory.md'), 'utf8') })
const before = snapshot()

/** 宿主口径 schema 校验（与 checkdocs 测试同款） */
function validate(schema, value, path = '$') {
  const problems = []
  if (schema.type === 'object' && value !== null && typeof value === 'object') {
    for (const key of schema.required ?? []) if (value[key] === undefined) problems.push(`${path}.${key}: required 缺失`)
    const props = schema.properties ?? {}
    for (const key of Object.keys(value)) {
      if (props[key] === undefined) problems.push(`${path}.${key}: schema 未声明`)
      else problems.push(...validate(props[key], value[key], `${path}.${key}`))
    }
  } else if (schema.type === 'array' && Array.isArray(value)) {
    value.forEach((item, i) => problems.push(...validate(schema.items ?? {}, item, `${path}[${i}]`)))
  }
  return problems
}

/* 1. tail=3 → 最新 3 条、时间倒序、带行号+摘要 */
const r1 = await organize({ action: 'read', path: '事情/暗影回忆录', tail: 3 })
check('tail: done 且 tailEntries 3 条', r1.done === true && r1.tailEntries?.length === 3, JSON.stringify(r1.tailEntries))
check('tail: 时间倒序（12-12 / 12-11 22:57 / 12-11 22:45）', JSON.stringify(r1.tailEntries.map((x) => x.time)) === JSON.stringify(['2026-12-12 00:18', '2026-12-11 22:57', '2026-12-11 22:45']), JSON.stringify(r1.tailEntries.map((x) => x.time)))
check('tail: 行号是全文行号（7/6/5）', JSON.stringify(r1.tailEntries.map((x) => x.line)) === JSON.stringify([7, 6, 5]), JSON.stringify(r1.tailEntries.map((x) => x.line)))
check('tail: 每条 head 带时间戳+摘要（40字内）', r1.tailEntries.every((x) => x.head.startsWith('[') && x.head.length <= 40 + 30), JSON.stringify(r1.tailEntries.map((x) => x.head)))
check('tail: detail 明说全档条数与取数', r1.detail.includes('全档 5 条') && r1.detail.includes('最新 3 条'), r1.detail.split('\n')[0])
check('tail: health 按全档统计（5 条）', r1.health.entries === 5, JSON.stringify(r1.health))
check('tail: detail 不含被排除的旧条目', !r1.detail.includes('早期里程碑'), r1.detail)

/* 2. schema 过宿主校验 */
const toolDef = [...tools.values()].find((t) => t.name === 'memory_organize')
const problems = validate(toolDef.output.schema, r1)
check('schema: tail 返回过宿主校验', problems.length === 0, problems.join('\n'))

/* 3. 只读零写入 */
check('只读：tail 前后档案/核心一字未动', JSON.stringify(snapshot()) === JSON.stringify(before) && !existsSync(join(root, 'memories', '事情', '暗影回忆录.md.bak-2026')), '')

/* 4. 互斥与参数校验 */
let threw = ''
for (const [label, args] of [
  ['topic', { action: 'read', path: '事情/暗影回忆录', topic: '描边', tail: 2 }],
  ['range', { action: 'read', path: '事情/暗影回忆录', range: '1-2', tail: 2 }],
  ['offset', { action: 'read', path: '事情/暗影回忆录', offset: 1, tail: 2 }],
]) {
  threw = ''
  try { await organize(args) } catch (e) { threw = String(e?.message ?? e) }
  check(`互斥: tail+${label} 报错`, threw.includes('互斥'), threw)
}
threw = ''
try { await organize({ action: 'read', path: '事情/暗影回忆录', tail: 0 }) } catch (e) { threw = String(e?.message ?? e) }
check('参数: tail=0 报错（正整数）', threw.includes('正整数'), threw)
threw = ''
try { await organize({ action: 'read', path: '事情/暗影回忆录', tail: 999 }) } catch (e) { threw = String(e?.message ?? e) }
check('参数: tail>200 报错（上限）', threw.includes('上限 200'), threw)

/* 5. 不传 tail 的 read 照旧 */
const rOld = await organize({ action: 'read', path: '事情/暗影回忆录' })
check('兼容: 不传 tail 的 read 照旧（全文 5 条、无 tailEntries 字段）', rOld.detail.includes('旧结论') && rOld.done === true && rOld.tailEntries === undefined, JSON.stringify(Object.keys(rOld)))
const rRules = await organize({ action: 'read', path: 'rules', tail: 2 })
check('兼容: 规则文件无条目，tail 不炸仍给全文', rRules.done === true && rRules.detail.includes('一条规则'), rRules.detail)

rmSync(sandbox, { recursive: true, force: true })
if (!ok) { console.log('\nFAIL：有断言没过'); process.exit(1) }
console.log('\nOK memory-read-tail：全部通过')
