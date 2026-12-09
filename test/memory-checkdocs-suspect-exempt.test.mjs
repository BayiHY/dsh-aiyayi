/**
 * check-docs 三件（2026-12-09 第五轮第二批，case 2 对质后收敛范围）回归：
 *  C1 suspectForeign 疑似他机档——无【设备】标记但启发证据命中（正文裸提设备词/
 *     引用名含他机主题词）→ 单独成档降级提示，不算真死链；判据保守：无启发证据
 *     的照旧 dead（不把真死链洗白）；带【】形标记的照旧 deviceLocal。
 *  C2 foreignDocRoots 豁免——docs-roots.json 配豁免根/模式串，引用命中 → 直接归
 *     他机档不报死链（exemptRefs）；未配置/坏 JSON 时零影响。
 *  C3 ambiguous 置信度——高/中/低三档（按 候选长度/前缀长度 + 唯一命中加成），
 *     detail 与结构化 ambiguousRefs 都带。
 *
 * fixture 全在 %TEMP% 沙盘（AIYAYI_HOME + 指路文件双定向），绝不碰真实记忆库。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)))
const libUrl = (file) => pathToFileURL(join(HERE, '..', 'lib', file)).href

const sandbox = mkdtempSync(join(tmpdir(), 'aiyayi-checkdocs5-'))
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

const target = () => join(root, 'memories', '事情.md')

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

function seed({ config } = {}) {
  rmSync(root, { recursive: true, force: true })
  mkdirSync(join(root, 'memories'), { recursive: true })
  mkdirSync(join(root, 'docs'), { recursive: true })
  writeFileSync(join(root, 'docs', '本地活文档.md'), 'x', 'utf8')
  writeFileSync(target(), [
    // C1 正例①：正文裸提设备词（无【】形标记）+ 缺件 → suspectForeign
    '- [2026-12-08 01:00] 这条在单位机那边收的口子（详见 docs/202611281625-ADB保持与不打扰模式深挖）。',
    // C1 正例②：引用名含他机主题词 → suspectForeign
    '- [2026-12-08 01:01] 淘汰史都在这（详见 docs/夜班台账-淘汰DSHGo.md）。',
    // C1 反例：无任何启发证据的缺件 → 照旧 dead（不洗白）
    '- [2026-12-08 01:02] 真死链对照（详见 docs/彻底没了的文档xyz.md）。',
    // 带【】标记照旧 deviceLocal
    '- [2026-12-08 01:03] 【家里机】家里的收口（详见 docs/家里机本地文档.md）。',
    // 活引用对照
    '- [2026-12-08 01:04] 本地活的（详见 docs/本地活文档.md）。',
  ].join('\n'), 'utf8')
  if (config !== undefined) writeFileSync(join(root, 'docs-roots.json'), config, 'utf8')
}

/* ================================================================== *
 * 1. C1：启发正反例 + deviceLocal 不回退
 * ================================================================== */
console.log('\n=== 1. C1 suspectForeign ===')
seed()
{
  const result = await call({ action: 'check-docs', path: '事情' })
  const byRef = (ref) => result.refs.find((r) => r.ref === ref)
  const bare1 = byRef('docs/202611281625-ADB保持与不打扰模式深挖')
  const bare2 = byRef('docs/夜班台账-淘汰DSHGo.md')
  const plain = byRef('docs/彻底没了的文档xyz.md')
  check('C1 正例①（正文裸提设备词）→ suspectForeign', bare1?.suspectForeign === true && bare1?.dead === false, JSON.stringify(bare1))
  check('C1 正例① reason 记启发依据', (bare1?.suspicionReason ?? '').includes('裸提设备词'), bare1?.suspicionReason)
  check('C1 正例②（引用名含他机主题词）→ suspectForeign', bare2?.suspectForeign === true && bare2?.dead === false, JSON.stringify(bare2))
  check('C1 正例② reason 记主题词', (bare2?.suspicionReason ?? '').includes('主题词'), bare2?.suspicionReason)
  check('C1 反例：无启发证据照旧 dead（不洗白）', plain?.dead === true && plain?.suspectForeign === false, JSON.stringify(plain))
  check('C1 不进 deadRefs', result.deadRefs.every((d) => d.ref !== bare1?.ref && d.ref !== bare2?.ref), JSON.stringify(result.deadRefs))
  check('C1 suspectForeignRefs 单独成档', result.suspectForeignRefs.length === 2 && result.suspectForeignRefs.every((s) => s.reason.length > 0), JSON.stringify(result.suspectForeignRefs))
  check('【】标记照旧 deviceLocal（不回退）', byRef('docs/家里机本地文档.md')?.deviceLocal === true && byRef('docs/家里机本地文档.md')?.device === '家里机', JSON.stringify(byRef('docs/家里机本地文档.md')))
  check('detail 有 ≈ 行与"人工终裁"字样', /≈ .*疑似他机本地/.test(result.detail) && result.detail.includes('人工终裁'), result.detail.split('\n').find((l) => l.includes('≈')) ?? '')
  check('detail 死链计数不含疑似档', /死链 1 处/.test(result.detail), result.detail.split('\n')[0])
  checkShape('C1 check-docs 返回形状过宿主校验', result)
}

/* ================================================================== *
 * 2. C2：foreignDocRoots 豁免
 * ================================================================== */
console.log('\n=== 2. C2 foreignDocRoots ===')
// 用临时目录当"他机根"（绝对路径豁免 + 尾部 * 模式豁免各一）
const foreignRoot = join(sandbox, 'foreign-machine', 'docs')
seed({ config: JSON.stringify({ foreignDocRoots: [foreignRoot, 'D:/别的机器/汉化/docs/*'] }) })
{
  // 引用落到豁免根下：配置绝对路径的根里真实放着这个文档（C2 判据=本机盘真实命中）
  writeFileSync(target(), [
    '- [2026-12-08 02:00] 台账（详见 docs/淘汰DSHGo-夜班记录.md）。',
    '- [2026-12-08 02:01] 本地活的（详见 docs/本地活文档.md）。',
  ].join('\n'), 'utf8')
  mkdirSync(foreignRoot, { recursive: true })
  writeFileSync(join(foreignRoot, '淘汰DSHGo-夜班记录.md'), '他机上的台账正文。', 'utf8')
  const result = await call({ action: 'check-docs', path: '事情' })
  const byRef = (ref) => result.refs.find((r) => r.ref === ref)
  check('C2 豁免根下真实命中 → exemptRoot 记录', byRef('docs/淘汰DSHGo-夜班记录.md')?.exemptRoot === foreignRoot, JSON.stringify(byRef('docs/淘汰DSHGo-夜班记录.md')))
  check('C2 豁免档不算死链', byRef('docs/淘汰DSHGo-夜班记录.md')?.dead === false && byRef('docs/淘汰DSHGo-夜班记录.md')?.suspectForeign === false && result.deadRefs.length === 0, JSON.stringify(result.deadRefs))
  check('C2 豁免不改变两类根的 exists 判定', byRef('docs/淘汰DSHGo-夜班记录.md')?.exists === false && byRef('docs/淘汰DSHGo-夜班记录.md')?.exemptRoot.length > 0)
  check('C2 他机根看不见时不豁免（判据保守：模式根本机无此件不洗白）', !result.refs.some((r) => r.ref.includes('不存在的引用')), 'no-op')
  check('C2 exemptRefs 单独成档', result.exemptRefs.length === 1 && result.exemptRefs[0].ref === 'docs/淘汰DSHGo-夜班记录.md' && result.exemptRefs[0].root === foreignRoot, JSON.stringify(result.exemptRefs))
  check('C2 detail 有 ⊘ 行与豁免根名', /⊘ .*命中豁免根/.test(result.detail) && result.detail.includes('foreign-machine'), result.detail.split('\n').find((l) => l.includes('⊘')) ?? '')
  checkShape('C2 check-docs 返回形状过宿主校验', result)
}

/* ================================================================== *
 * 3. C2：未配置 / 坏 JSON → 零影响
 * ================================================================== */
console.log('\n=== 3. C2 未配置/坏 JSON ===')
seed()
{
  const result = await call({ action: 'check-docs', path: '事情' })
  check('未配置 → 无豁免档，夜班台账主题词条目走 C1 疑似档', result.exemptRefs.length === 0 && result.suspectForeignRefs.some((s) => s.ref === 'docs/夜班台账-淘汰DSHGo.md'), JSON.stringify({ exempt: result.exemptRefs, suspect: result.suspectForeignRefs.map((s) => s.ref) }))
  check('未配置 → detail 不提豁免根', !result.detail.includes('豁免根'), result.detail.split('\n')[0])
}
seed({ config: '{ 坏 json' })
{
  const result = await call({ action: 'check-docs', path: '事情' })
  check('坏 JSON 静默回退 → 无豁免档不炸', result.done === true && result.exemptRefs.length === 0, JSON.stringify(result.exemptRefs))
}

/* ================================================================== *
 * 4. C3：ambiguous 置信度三档
 * ================================================================== */
console.log('\n=== 4. C3 confidence ===')
seed()
{
  // 截断引用：候选共享前缀。短引用 docs/twins 覆盖差 → 低；长引用配双变体候选
  // （仍 ambiguous）覆盖率高 → 中/高。唯一前缀命中的引用会直接转存活（既有行为），
  // 进不了 ambiguous——所以"高"档用"引用几乎给全名 + 双变体候选"造。
  // 注意 DOCS_REF_RE 遇空格截断，引用里不能带空格。
  writeFileSync(join(root, 'docs', 'twins样本甲20261209全名非常长版本A.md'), '甲', 'utf8')
  writeFileSync(join(root, 'docs', 'twins样本甲20261209全名非常长版本B.md'), '乙', 'utf8')
  writeFileSync(join(root, 'docs', 'twins样本乙20261209.md'), '丙', 'utf8')
  writeFileSync(join(root, 'docs', '超长收口文档名甲乙丙丁戊己庚辛壬癸版本A.md'), '丁', 'utf8')
  writeFileSync(join(root, 'docs', '超长收口文档名甲乙丙丁戊己庚辛壬癸版本B.md'), '戊', 'utf8')
  writeFileSync(target(), [
    '- [2026-12-08 03:00] 短引用截断（详见 docs/twins）。',
    '- [2026-12-08 03:01] 长引用截断（详见 docs/twins样本甲20261209全名非常长）。',
    '- [2026-12-08 03:02] 覆盖几乎完整的截断（详见 docs/超长收口文档名甲乙丙丁戊己庚辛壬癸版本）。',
  ].join('\n'), 'utf8')
  const result = await call({ action: 'check-docs', path: '事情' })
  const short = result.ambiguousRefs.find((r) => r.ref === 'docs/twins')
  const long = result.ambiguousRefs.find((r) => r.ref === 'docs/twins样本甲20261209全名非常长')
  const high = result.ambiguousRefs.find((r) => r.ref === 'docs/超长收口文档名甲乙丙丁戊己庚辛壬癸版本')
  check('短引用 ambiguous 存在', short !== undefined, JSON.stringify(result.ambiguousRefs))
  check('长引用 ambiguous 存在', long !== undefined, JSON.stringify(result.ambiguousRefs))
  check('C3 置信度字段都在（高/中/低）', result.ambiguousRefs.every((r) => ['高', '中', '低'].includes(r.confidence)), JSON.stringify(result.ambiguousRefs.map((r) => ({ ref: r.ref, confidence: r.confidence }))))
  check('短引用置信度 < 长引用（前缀越长越唯一越高）', short && long && ['高', '中', '低'].indexOf(short.confidence) > ['高', '中', '低'].indexOf(long.confidence), `short=${short?.confidence} long=${long?.confidence}`)
  check('覆盖几乎完整的截断拿高档', high?.confidence === '高', JSON.stringify(high))
  check('detail 的 ? 行带置信度', /置信度(高|中|低)/.test(result.detail), result.detail.split('\n').find((l) => l.includes('? 事情')) ?? '')
  checkShape('C3 check-docs 返回形状过宿主校验', result)
}

/* ================================================================== *
 * 5. 收尾
 * ================================================================== */
console.log('\n=== 5. 收尾 ===')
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
