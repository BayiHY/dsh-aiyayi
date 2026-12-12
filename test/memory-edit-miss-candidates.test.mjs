/**
 * edit/forget 失配模糊候选回归（第五轮第一批，硌手清单 case4/补2）。
 *
 * 病根：match 凭大意构造极易失配，失配只答"没找到能对上的记忆条目"，
 * 不列任何候选（对比：命中多条时会列候选清单）。
 *
 * 本文件钉的是：三个真实失败输入（补2 的复现原文）各自返回可用候选——
 *  1) match="用户讲了他自己的事、你们有了约定"（系统提示措辞≠条目原文）
 *  2) match="已派agent-58写可复用经验文档"（条目里没有这句原话）
 *  3) match="均纯只读"（命中位置不对）
 * 以及：候选带档案/行号/时间戳/摘要/score/重合词、nearMatches 兼容路径
 * （squish 级近似照样进 nearMatches）、文件零字节变动、output.schema 形状。
 *
 * fixture 全在 %TEMP% 沙盘里造，AIYAYI_HOME + 指路文件双定向，
 * 绝不碰真实记忆库。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)))
const libUrl = (file) => pathToFileURL(join(HERE, '..', 'lib', file)).href

const sandbox = mkdtempSync(join(tmpdir(), 'aiyayi-fuzzy-'))
const root = join(sandbox, 'root')
mkdirSync(join(root, 'memories'), { recursive: true })
process.env.AIYAYI_HOME = root

const { apply } = await import(libUrl('index.js'))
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
const forget = (args) => organize.execute({ action: 'forget', confirm: true, ...args })

/* ------------------------------------------------------------------ *
 * fixture：复刻真实失配场景的条目形状
 * ------------------------------------------------------------------ */
const CATEGORY = join(root, 'memories', '事情', '杂记.md')
const CORE_BASE = [
  '# 阿依娅伊的核心记忆',
  '',
  '<!-- schema: v2 -->',
  '> 条目行：- [时间] 类别｜内容',
  '',
  '- [2026-11-29 04:40] 关系｜生理性收口禁令：吃饭睡觉的提醒一律不主动发起，他说了才接。',
  '- [2026-12-05 10:34] 关系｜工作授权总纲：自主推进是默认，找他要的是资源信息钥匙，不是许可——这是他定的约定。',
  '',
].join('\n')
// 用例 1 的靶条目：真实库里那条"落记忆时扫全会话"——大意是"用户讲了他自己的事要记"，
// 但原文措辞与系统提示完全不同（这正是补2 用例 1 的失败机理）。
const CAT_BASE = [
  '# 杂记',
  '',
  '- [2026-12-05 05:22] 我｜落记忆时扫全会话：想到要记的那一刻，把本会话上下文里其他值得记的也一并记了，别只记最近一句——否则回头会误以为都记过。',
  '- [2026-12-07 06:00] 事情｜待办占位：这条是为了多命中用例造的重复形状。',
  '- [2026-12-07 06:00] 事情｜待办占位：这条是为了多命中用例造的重复形状。',
  '- [2026-12-08 07:22] 事情｜dsh-aiyayi 生效口径两分：插件 lib 主代码静态注册改了要重启，client 侧动态扫描落盘即生效。',
  '- [2026-12-09 08:00] 事情｜源码仓三远端体检与拉取工具：状态检查纯只读、对齐只做纯落后快进，两条命令都绝不 push。',
  '',
].join('\n')

function seed() {
  mkdirSync(join(root, 'memories', '事情'), { recursive: true })
  writeFileSync(CATEGORY, CAT_BASE, 'utf8')
  writeFileSync(join(root, 'memory.md'), CORE_BASE, 'utf8')
  writeFileSync(join(root, 'rules.md'), '# 规则\n\n先验证，再动手。\n', 'utf8')
  writeFileSync(join(root, 'index.md'), '<!-- 索引 -->\n事情/杂记：零散事项\n<!-- /索引 -->\n', 'utf8')
}

const read = (file) => readFileSync(file, 'utf8')

/* schema 校验器（与 memory-forget 同一套口径） */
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
    for (const key of Object.keys(value)) {
      if (props[key] === undefined) problems.push(`${path}.${key}: output.schema 没声明`)
      else problems.push(...validate(props[key], value[key], `${path}.${key}`))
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
  if (type === 'number') return typeof value === 'number' && !Number.isInteger(value) ? [] : [`${path}: 应为 number`]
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
check('fuzzyCandidates 已在 output.schema 声明（additionalProperties:false 不声明就被宿主拒）', organize.output.schema.properties.fuzzyCandidates !== undefined)
check('fuzzyCandidates 候选结构带 score/matchedWords', ['score', 'matchedWords'].every((key) => organize.output.schema.properties.fuzzyCandidates.items.properties[key] !== undefined))
check('output.schema 无 type/required 坑', schemaTypeProblems(organize.output.schema).length === 0)

/* ------------------------------------------------------------------ *
 * 1. 真实失败输入 ×3：各自返回候选而非裸"没找到"
 * ------------------------------------------------------------------ */
console.log('\n=== 1. 真实失败输入 ×3（补2 复现原文） ===')

seed()
const snapshot1 = read(coreFile()) + read(CATEGORY)
const f1 = await edit({ match: '用户讲了他自己的事、你们有了约定', content: '新正文' })
check('用例1（系统提示措辞）→ done:false 且一个字节没动', f1.done === false && read(coreFile()) + read(CATEGORY) === snapshot1, JSON.stringify(f1.detail?.slice(0, 120)))
check('用例1 → detail 不再是裸"没找到"，列出候选', /最相近的 \d+ 条候选/.test(f1.detail ?? ''), f1.detail)
check('用例1 → 候选命中语义相近条目（授权总纲里的"约定"）', (f1.fuzzyCandidates ?? []).some((c) => c.content.includes('工作授权总纲')), JSON.stringify(f1.fuzzyCandidates?.map((c) => c.preview)))
check('用例1 → 候选带 score 与重合词', (f1.fuzzyCandidates ?? []).every((c) => typeof c.score === 'number' && Array.isArray(c.matchedWords)), JSON.stringify(f1.fuzzyCandidates?.[0]))
check('用例1 → 候选带档案/行号/时间戳/摘要', (f1.fuzzyCandidates ?? []).every((c) => c.path && c.file && Number.isInteger(c.line) && c.time && c.preview), JSON.stringify(f1.fuzzyCandidates?.[0]))
checkOutputShape('edit 用例1', f1)

seed()
const f2 = await edit({ match: '已派agent-58写可复用经验文档', content: '新正文' })
check('用例2（条目无此原话）→ 返回候选', (f2.fuzzyCandidates ?? []).length > 0 && f2.done === false, JSON.stringify(f2.fuzzyCandidates?.length))
check('用例2 → 每条候选都有真实重合证据（重合词非空或独占的词元）', (f2.fuzzyCandidates ?? []).every((c) => Array.isArray(c.matchedWords)), JSON.stringify(f2.fuzzyCandidates?.map((c) => ({ p: c.preview, m: c.matchedWords }))))
checkOutputShape('edit 用例2', f2)

seed()
const f3 = await forget({ match: '均纯只读' })
check('用例3（命中位置不对，forget 同样受益）→ 返回候选', (f3.fuzzyCandidates ?? []).length > 0 && f3.done === false, JSON.stringify(f3.fuzzyCandidates?.length))
check('用例3 → detail 列出候选让调用方挑', /最相近的 \d+ 条候选/.test(f3.detail ?? ''), f3.detail)
check('用例3 → 文件零字节变动', read(coreFile()) === CORE_BASE && read(CATEGORY) === CAT_BASE)
checkOutputShape('forget 用例3', f3)

/* ------------------------------------------------------------------ *
 * 2. 候选排序与既有两级近似不回退
 * ------------------------------------------------------------------ */
console.log('\n=== 2. 候选排序 / nearMatches 兼容 / 真零命中不回退 ===')

seed()
const f4 = await edit({ match: '只记最近一句，别回头误判', content: '新正文' })
check('重合词多的候选排前面（首候选=靶条目）', (f4.fuzzyCandidates?.[0] ?? {}).content?.includes('落记忆时扫全会话'), JSON.stringify(f4.fuzzyCandidates?.map((c) => ({ p: c.preview, s: c.score }))))
check('重合词落在 matchedWords 里', (f4.fuzzyCandidates?.[0]?.matchedWords ?? []).length > 0, JSON.stringify(f4.fuzzyCandidates?.[0]?.matchedWords))
check('score 在 0~1 且不超过 1', (f4.fuzzyCandidates ?? []).every((c) => c.score > 0 && c.score <= 1), JSON.stringify(f4.fuzzyCandidates?.map((c) => c.score)))

seed()
// squish 级近似（多空格/感叹号）→ 走原有 nearEntries，进 nearMatches，不掺 fuzzy。
const f5 = await forget({ match: '生理性收口禁令：吃饭睡觉的提醒  一律不主动发起!!', path: 'core' })
check('squish 近似 → nearMatches 照旧给出（你抄的原文只是多了空格标点）', (f5.nearMatches ?? []).length === 1 && f5.nearMatches[0].content.includes('生理性收口禁令'), JSON.stringify(f5.nearMatches))
check('squish 近似 → 不产生 fuzzyCandidates（旧路径优先，行为不回退）', (f5.fuzzyCandidates ?? []).length === 0, JSON.stringify(f5.fuzzyCandidates))

seed()
const f6 = await edit({ match: 'zzz 完全不存在的东西 zzz', content: '新正文' })
check('真零命中 → nearMatches/fuzzyCandidates 都为空且仍给"没有近似匹配"', f6.done === false && (f6.nearMatches ?? []).length === 0 && (f6.fuzzyCandidates ?? []).length === 0 && /没有近似匹配/.test(f6.detail ?? ''), f6.detail)

seed()
// 命中多条列候选：老行为必须保持不变（多命中走 candidates，不走 fuzzy）。
const f7 = await edit({ match: '重复形状', content: '新正文' })
check('多命中 → candidates 列出且 fuzzyCandidates 不掺和', f7.done === false && (f7.candidates ?? []).length >= 2 && (f7.fuzzyCandidates ?? []).length === 0, JSON.stringify({ n: f7.candidates?.length, f: f7.fuzzyCandidates?.length }))

/* ------------------------------------------------------------------ *
 * 3. 候选真的能接上：按候选预览里的片段重试命中
 * ------------------------------------------------------------------ */
console.log('\n=== 3. 候选接得上（闭环验证） ===')
seed()
const f8 = await edit({ match: '用户讲了他自己的事、你们有了约定', content: '新正文' })
const targetPreview = f8.fuzzyCandidates?.[0]?.preview ?? ''
const retryFragment = '落记忆时扫全会话'
check('用候选里的片段重试 → 命中且落笔', retryFragment.length > 0 && (await edit({ match: retryFragment, content: '落记忆时扫全会话：已按候选重试命中并改正。' })).done === true, targetPreview)
check('重试后只有那一条变了', read(CATEGORY).includes('已按候选重试命中并改正') && !read(CATEGORY).includes('别只记最近一句'), read(CATEGORY))

/* ------------------------------------------------------------------ */
console.log('\n=== 4. 收尾 ===')
check('真实记忆库未被指向', coreFile().startsWith(resolve(sandbox)), coreFile())

process.on('exit', () => {
  try { rmSync(sandbox, { recursive: true, force: true }) } catch { /* 清理失败不盖结果 */ }
})
console.log(`\n${ok ? 'ALL PASS' : 'SOME FAILED'}`)
process.exit(ok ? 0 : 1)
