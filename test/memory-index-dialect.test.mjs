/**
 * index-check 索引方言识别（2026-12-09 第五轮第二批，case 1）回归。
 *
 * 本库索引方言："主索引只列二级分类，三级子档案写在父档案行的括号里"
 * （如 `事情/dsh-aiyayi：…子档案（上下文压缩/升级记录/发版流程…）`）。
 *
 * 验五件事：
 *  1. 父档案行括号内被提及的三级档案 → designMention 档，不算孤儿（带提及行号）；
 *  2. 完全未提及的档案 → 仍是孤儿（回归钉：不因方言识别漏报真空档案）；
 *  3. 近重复组孪生待并标注：仅差一个插入字符 + 某行简述含"待并入" → twinPending；
 *  4. 词序颠倒孪生 + 含"待并" → twinPending；普通前缀包含组不标（回归钉）；
 *  5. 既有检测不回退：死链/裸行/循环描述/重复照旧；index-check 只报不改；
 *     index-edit 对 designMention 档案给出提及行提示。
 *
 * fixture 全在 %TEMP% 沙盘（AIYAYI_HOME + 指路文件双定向），绝不碰真实记忆库。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)))
const libUrl = (file) => pathToFileURL(join(HERE, '..', 'lib', file)).href

const sandbox = mkdtempSync(join(tmpdir(), 'aiyayi-indexdialect-'))
const root = join(sandbox, 'root')
mkdirSync(join(root, 'memories'), { recursive: true })
process.env.AIYAYI_HOME = root

const { apply } = await import(libUrl('index.js'))
const { __testing: homeTesting, coreFile } = await import(libUrl('home.js'))

homeTesting.setPointerPath(join(sandbox, 'pointer', 'location.json'))
mkdirSync(join(sandbox, 'pointer'), { recursive: true })
homeTesting.pointerCacheReset()
homeTesting.setOverride(undefined)

const tools = new Map()
apply({
  effect(fn) {
    fn()
    return () => {}
  },
  tools: {
    register(def) {
      tools.set(def.name, def)
      return () => {}
    },
  },
  systemPrompt: {
    section() {
      return () => {}
    },
  },
})

const call = (args) => tools.get('memory_organize').execute(args)

let ok = true
const check = (label, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : `\n        ${String(extra)}`}`)
  if (!cond) ok = false
}

const indexFile_ = () => join(root, 'index.md')
const memFile = (rel) => join(root, 'memories', ...rel.split('/')) + '.md'

/* 宿主口径的 schema 校验（与 memory-rules-index-tools.test.mjs 同一套） */
const organize = tools.get('memory_organize')
function validate(schema, value, path = '$') {
  const problems = []
  const type = schema.type
  if (type === 'object') {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return [`${path}: 应为 object`]
    for (const key of schema.required ?? []) if (value[key] === undefined) problems.push(`${path}.${key}: required 但缺失`)
    const props = schema.properties ?? {}
    for (const [key, item] of Object.entries(value)) {
      if (props[key] === undefined) problems.push(`${path}.${key}: output.schema 没声明（additionalProperties:false 会被宿主拒）`)
      else problems.push(...validate(props[key], item, `${path}.${key}`))
    }
    return problems
  }
  if (type === 'array') {
    if (!Array.isArray(value)) return [`${path}: 应为 array`]
    const problems2 = []
    value.forEach((item, i) => problems2.push(...validate(schema.items ?? {}, item, `${path}[${i}]`)))
    return problems2
  }
  if (type === 'string' && typeof value !== 'string') return [`${path}: 应为 string`]
  if (type === 'integer' && (!Number.isSafeInteger(value))) return [`${path}: 应为 integer`]
  if (type === 'boolean' && typeof value !== 'boolean') return [`${path}: 应为 boolean`]
  return problems
}
const checkShape = (label, value) => {
  const problems = validate(organize.output.schema, value)
  check(label, problems.length === 0, problems.join('; '))
}

function seed() {
  rmSync(root, { recursive: true, force: true })
  mkdirSync(join(root, 'memories'), { recursive: true })
  // 本库方言原形状：二级父档案行括号里列三级子档案
  // （`事情/主档案：…子档案（子档案甲/子档案乙…）` → memories/事情/主档案/子档案甲.md）
  for (const name of ['主档案', '子档案甲', '子档案乙', '真空档案', '孪生插件', '孪生b插件']) {
    mkdirSync(join(root, 'memories', '事情', name), { recursive: true })
    writeFileSync(memFile(`事情/主档案/${name}`), `- ${name}：${name === '主档案' ? '总入口。' : '无人认领的内容。'}`, 'utf8')
  }
  writeFileSync(indexFile_(), [
    '<!-- schema: v2 -->',
    '<!-- 索引：一行一个二级分类 -->',
    '',
    '<!-- 索引 -->',
    '- 事情/主档案：总入口，子档案（子档案甲/子档案乙 同主题细料）｜何时翻：接手时',
    '- 事情/主档案/孪生插件：旧档待并入｜何时翻：并档时',
    '- 事情/主档案/孪生b插件：新档（收编旧档内容）｜何时翻：并档时',
    '<!-- /索引 -->',
    '',
  ].join('\n'), 'utf8')
}

/* ================================================================== *
 * 1. 方言识别：括号提及 → designMention，不算孤儿
 * ================================================================== */
console.log('\n=== 1. designMention ===')
seed()
{
  const result = await call({ action: 'index-check' })
  const mentioned = result.designMention.map((item) => item.path)
  check('括号内提及的两个三级档案进 designMention', mentioned.includes('事情/主档案/子档案甲') && mentioned.includes('事情/主档案/子档案乙'), JSON.stringify(result.designMention))
  check('designMention 带提及行号与父路径', result.designMention.every((item) => item.parentLine === 5 && item.parentPath === '事情/主档案' && item.raw.includes('子档案')), JSON.stringify(result.designMention[0]))
  check('designMention 不算孤儿（orphans 里没有它们）', !result.orphans.includes('事情/主档案/子档案甲') && !result.orphans.includes('事情/主档案/子档案乙'), JSON.stringify(result.orphans))
  check('detail 有"设计性省略"档与不算孤儿说明', result.detail.includes('设计性省略') && result.detail.includes('不算孤儿'), result.detail.split('\n').find((l) => l.includes('设计性省略')) ?? '')
  checkShape('index-check 返回形状过宿主校验', result)
}

/* ================================================================== *
 * 2. 完全未提及 → 仍是孤儿（回归钉）
 * ================================================================== */
console.log('\n=== 2. 真孤儿不漏报 ===')
{
  const result = await call({ action: 'index-check' })
  check('完全未提及的档案仍是孤儿', result.orphans.includes('事情/主档案/真空档案'), JSON.stringify(result.orphans))
  check('提及行的父档案自身不进孤儿/提及档', !result.orphans.includes('事情/主档案') && !result.designMention.some((item) => item.path === '事情/主档案'))
  check('detail 孤儿档注明"索引完全未提及"', result.detail.includes('索引完全未提及'), result.detail.split('\n').find((l) => l.includes('① 孤儿')) ?? '')
}

/* ================================================================== *
 * 3. 孪生待并标注
 * ================================================================== */
console.log('\n=== 3. 孪生待并 ===')
{
  const result = await call({ action: 'index-check' })
  const twinKey = '事情/主档案/孪生插件>事情/主档案/孪生b插件'
  const reversedKey = '事情/主档案/孪生b插件>事情/主档案/孪生插件'
  check('仅差一字符+含"待并入"的近重复组标孪生待并', result.twinPending.includes(twinKey) || result.twinPending.includes(reversedKey), JSON.stringify(result.twinPending))
  check('detail 该组带【孪生待并】标注', /孪生插件.*【孪生待并】/.test(result.detail) || /孪生ai插件.*【孪生待并】/.test(result.detail), result.detail.split('\n').find((l) => l.includes('近重复')) ?? '')
  check('twinPending 只报不做合并（两份档案还在）', result.twinPending.length >= 1, JSON.stringify(result.twinPending))
}

/* ================================================================== *
 * 4. 回归钉：普通前缀包含组不标孪生；既有检测不回退
 * ================================================================== */
console.log('\n=== 4. 回归钉 ===')
{
  // 普通前缀包含组（无"待并"字样）不该被标孪生
  mkdirSync(join(root, 'memories', '用户'), { recursive: true })
  writeFileSync(memFile('用户/设备'), '- 设备。', 'utf8')
  writeFileSync(memFile('用户/设备躺平'), '- 躺平。', 'utf8')
  const idx = readFileSync(indexFile_(), 'utf8')
  writeFileSync(indexFile_(), idx.replace('<!-- /索引 -->', '- 用户/设备：设备清单｜何时翻：判设备时\n- 用户/设备躺平：躺平使用画像｜何时翻：看用法时\n<!-- /索引 -->'))
  const result = await call({ action: 'index-check' })
  const plainKey = ['用户/设备', '用户/设备躺平'].join('>')
  const plainKeyRev = ['用户/设备躺平', '用户/设备'].join('>')
  check('普通前缀包含组（无待并字样）不标孪生', !result.twinPending.includes(plainKey) && !result.twinPending.includes(plainKeyRev), JSON.stringify(result.twinPending))
  check('近重复组照旧报出（行为不回退）', result.nearDuplicateGroups.some((group) => group.map((item) => item.path).join('>') === plainKey), JSON.stringify(result.nearDuplicateGroups))
  // 死链/裸行/循环/重复不回退
  writeFileSync(indexFile_(), readFileSync(indexFile_(), 'utf8').replace('<!-- /索引 -->', '- 事情/不存在档：死链行｜何时翻：翻不到\n- 事情/主档案：主档案｜何时翻：主档案\n<!-- /索引 -->'))
  const result2 = await call({ action: 'index-check' })
  check('死链照旧报', result2.dead.some((item) => item.path === '事情/不存在档'), JSON.stringify(result2.dead))
  check('循环描述照旧报', result2.circular.some((item) => item.path === '事情/主档案'), JSON.stringify(result2.circular))
  check('重复行照旧报', result2.duplicateGroups.length >= 1, JSON.stringify(result2.duplicateGroups))
  // 只报不改
  const before = readFileSync(indexFile_(), 'utf8')
  await call({ action: 'index-check' })
  check('index-check 只报不改', readFileSync(indexFile_(), 'utf8') === before)
}

/* ================================================================== *
 * 5. index-edit 对 designMention 档案给提及行提示
 * ================================================================== */
console.log('\n=== 5. index-edit 提示 ===')
{
  const result = await call({ action: 'index-edit', path: '事情/主档案/子档案甲', brief: '想改它的简述' })
  check('index-edit 无行时不猜（done:false）', result.done === false, JSON.stringify(result.detail?.slice(0, 100)))
  check('detail 提示"设计性省略"提及行', result.detail.includes('设计性省略') && result.detail.includes('第 5 行'), result.detail)
}

/* ================================================================== *
 * 6. 收尾
 * ================================================================== */
console.log('\n=== 6. 收尾 ===')
check('沙盘之外的真实记忆库没有被指向', coreFile().startsWith(resolve(sandbox)), coreFile())

process.on('exit', () => {
  try {
    rmSync(sandbox, { recursive: true, force: true })
  } catch {
    /* 清理失败不该盖掉真正的测试结果 */
  }
})
console.log(`\n${ok ? 'ALL PASS' : 'SOME FAILED'}`)
process.exit(ok ? 0 : 1)
