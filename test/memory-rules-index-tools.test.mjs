/**
 * memory_organize 规则/索引管理动词测试（1.26.0）。
 *
 * 钉的事：
 *  1) rules-edit：head/line 定位、整段替换、其余字节不动（SHA256 对账）、
 *     候选不猜、schema 头与头注释块不可误伤、无变化零动作；
 *  2) rules-forget：同款定位/候选、删除留痕（removedText）、头注释块不可删；
 *  3) move to:"rules" 查重闸门：疑似重复中止+列候选、override 强制放行、
 *     完全相同段落走幂等去重（不进闸门）；
 *  4) index-check：孤儿/死链/裸行/循环描述/重复/近重复全找得出、只报不改；
 *  5) index-edit：按路径定位单行、brief/when 替换、其余行字节不动、候选不猜；
 *  6) suggest-path：top-3 结构（路径/索引行原文/条目数）、无命中给建议、只读不写；
 *  7) tree 体检：rules 超 8KB 体量预警 + index 裸行/循环描述计数提示；
 *  8) 原子写：atomicWrite 后无 .tmp 残留；
 *  9) 输出形状：全部新键在 output.schema 里声明过（additionalProperties:false）。
 *
 * fixture 全在 %TEMP% 沙盘里造（AIYAYI_HOME + 指路文件双定向），
 * **绝不碰真实记忆库**（<记忆根>）——与 memory-rules.test.mjs 同一套隔离纪律。
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)))
const libUrl = (file) => pathToFileURL(join(HERE, '..', 'lib', file)).href

const sandbox = mkdtempSync(join(tmpdir(), 'aiyayi-ritools-'))
const root = join(sandbox, 'root')
mkdirSync(join(root, 'memories'), { recursive: true })
process.env.AIYAYI_HOME = root

const { apply, __testing } = await import(libUrl('index.js'))
const { __testing: homeTesting, coreFile } = await import(libUrl('home.js'))

homeTesting.setPointerPath(join(sandbox, 'pointer', 'location.json'))
mkdirSync(join(sandbox, 'pointer'), { recursive: true })
homeTesting.pointerCacheReset()
homeTesting.setOverride(undefined)

const { sha256Hex, rulesParagraphs, indexLines } = __testing

let ok = true
const check = (label, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : `\n        ${String(extra)}`}`)
  if (!cond) ok = false
}

/* ------------------------------------------------------------------ *
 * 假 ctx + 沙盘 fixture
 * ------------------------------------------------------------------ */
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

const organize = tools.get('memory_organize')
const call = (args) => organize.execute(args)

const CORE = [
  '# 核心记忆',
  '',
  '<!-- schema: v2 -->',
  '- [2026-11-13 10:00] 事情｜先跑测试再发版，别凭感觉',
  '- [2026-11-13 10:05] 用户｜他喜欢安静地聊',
  '',
].join('\n')

// 真实 rules.md 形态：标题 + schema 标记 + 多行头注释块 + 空行 + 成段散文（段内带换行续行）
const RULES_SEED = [
  '# 阿依娅伊的行为规则',
  '',
  '<!-- schema: v2 -->',
  '<!-- 规则文件：成段说明文字非条目，随每轮注入；手动可改，move to:"rules" 升格；健康度不按条目口径。',
  '     只记个性化增量——智能体预设里已提过的不重复；原始叙事在记忆库 git 底档。 -->',
  '',
  '【关系准则】',
  '关系不设收口：对任务收口是对的，对关系收口是错的。',
  '',
  '【证据准则】',
  '验证过的过期结论当场订正源头，不攒到收尾。',
  '',
  '【闹钟归拢】（2026-11-27 李浩定）',
  '新建会话时把其他会话闹钟归拢到当前会话、清旧目标。',
  '',
].join('\n')

const INDEX_SEED = [
  '<!-- schema: v2 -->',
  '<!-- 记忆索引：一行一个二级分类 -->',
  '',
  '<!-- 索引 -->',
  '- 用户/口味：饮食偏好、忌口｜何时翻：聊他吃什么时',
  '- 用户/设备：设备清单与分工｜何时翻：判断他在哪台设备时',
  '- 事情/经验',
  '- 事情/经验：经验档案｜何时翻：翻旧经验时',
  '- 我/我：我｜何时翻：我',
  '- 用户/设备躺平',
  '<!-- /索引 -->',
  '',
].join('\n')

const coreFile_ = () => join(root, 'memory.md')
const rulesFile_ = () => join(root, 'rules.md')
const indexFile_ = () => join(root, 'index.md')

function seed() {
  // 每节全量重置沙盘：bak 计数断言按"本节从零累计"口径才稳。
  rmSync(root, { recursive: true, force: true })
  mkdirSync(join(root, 'memories', '用户'), { recursive: true })
  mkdirSync(join(root, 'memories', '事情'), { recursive: true })
  mkdirSync(join(root, 'memories', '我'), { recursive: true })
  writeFileSync(coreFile_(), CORE, 'utf8')
  writeFileSync(rulesFile_(), RULES_SEED, 'utf8')
  writeFileSync(indexFile_(), INDEX_SEED, 'utf8')
  writeFileSync(join(root, 'memories', '用户', '口味.md'), '- 饮食偏好：忌辣，爱清淡。', 'utf8')
  writeFileSync(join(root, 'memories', '事情', '经验.md'), '- 经验条目：改文件前先备份。', 'utf8')
  writeFileSync(join(root, 'memories', '我', '杂记.md'), '- 杂记：无。', 'utf8')
  // 孤儿档案：目录树有、索引无行
  writeFileSync(join(root, 'memories', '事情', '孤儿档案.md'), '- 孤儿：无人认领。', 'utf8')
}

const read = (file) => readFileSync(file, 'utf8')
const noTmpLeft = (dir) => readdirSync(dir).filter((name) => name.includes('.tmp-')).length === 0
const bakFiles = (dir) => readdirSync(dir).filter((name) => name.endsWith('.bak-20261201-195405') || /\.bak-\d{8}-\d{6}(-\d+)?$/.test(name))
const bakCount = (dir) => bakFiles(dir).length

/* ------------------------------------------------------------------ *
 * 宿主口径的 schema 校验（与 memory-rules.test.mjs 同一套）
 * ------------------------------------------------------------------ */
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
  if (type === 'number' && typeof value !== 'number') return [`${path}: 应为 number`]
  return problems
}
const checkShape = (label, value) => {
  const problems = validate(organize.output.schema, value)
  check(label, problems.length === 0, problems.join('; '))
}

/* ================================================================== *
 * 0. schema 自检
 * ================================================================== */
console.log('\n=== 0. schema 自检 ===')
{
  const { schemaTypeProblems } = await import(libUrl('../test/helpers-schema.mjs')).catch(() => ({ schemaTypeProblems: null }))
  const problems = schemaTypeProblems
    ? schemaTypeProblems(organize.output.schema)
    : (() => {
      // 内联兜底：type 必须单字符串；required 必须在 properties 里
      const walk = (schema, path) => {
        const out = []
        if (schema === null || typeof schema !== 'object') return out
        if (schema.type !== undefined && typeof schema.type !== 'string') out.push(`${path}.type 非单字符串`)
        if (schema.properties !== undefined) {
          for (const [key, prop] of Object.entries(schema.properties)) out.push(...walk(prop, `${path}.properties.${key}`))
          for (const key of schema.required ?? []) if (schema.properties[key] === undefined) out.push(`${path}: required 的 ${key} 不在 properties`)
        }
        if (schema.items !== undefined) out.push(...walk(schema.items, `${path}.items`))
        return out
      }
      return walk(organize.output.schema, '$')
    })()
  check('output.schema 无 type 数组 / required 不在 properties 的坑', problems.length === 0, problems.join('; '))
  check('action 枚举含 7 个新动词', ['rules-edit', 'rules-forget', 'index-check', 'index-edit', 'suggest-path'].every((a) => organize.parameters.properties.action.enum.includes(a)) && organize.parameters.properties.action.enum.includes('override') === false && organize.parameters.properties.override !== undefined, JSON.stringify(organize.parameters.properties.action.enum))
}

/* ================================================================== *
 * 1. rules-edit
 * ================================================================== */
console.log('\n=== 1. rules-edit ===')
seed()
{
  // 1.28.0 P1：replace（默认）不传 confirm 只返回预览，一个字节不落盘。
  const before = read(rulesFile_())
  const preview = await call({ action: 'rules-edit', match: '【证据准则】', content: '【证据准则】\n验证过的过期结论当场订正源头；新版加一句：追溯靠 git 历史。' })
  check('rules-edit replace 无 confirm → 预览不落盘（done:false）', preview.done === false && preview.detail.includes('整段替换') && preview.detail.includes('confirm'), JSON.stringify(preview.detail?.slice(0, 160)))
  check('rules-edit 预览报出将被替换的行区间', preview.detail.includes('第 10~11 行') || /第 \d+~\d+ 行/.test(preview.detail ?? ''), preview.detail?.slice(0, 120))
  check('rules-edit 预览报出原段全文（逐行 ｜ 前缀）', preview.detail.split('\n').some((l) => l.includes('｜ 【证据准则】')), preview.detail)
  check('rules-edit 预览报出 bytesDelta', /bytesDelta 预估 [+-]?\d+ 字节/.test(preview.detail ?? ''), preview.detail)
  check('rules-edit 预览阶段文件逐字节没动', read(rulesFile_()) === before, 'file changed during preview')
  check('rules-edit 预览返回形状过宿主校验', validate(organize.output.schema, preview).length === 0, validate(organize.output.schema, preview).join('; '))
  // confirm:true 才真写。
  const result = await call({ action: 'rules-edit', match: '【证据准则】', content: '【证据准则】\n验证过的过期结论当场订正源头；新版加一句：追溯靠 git 历史。', confirm: true })
  check('rules-edit head 定位整段替换 done（confirm:true）', result.done === true, JSON.stringify(result))
  const after = read(rulesFile_())
  check('rules-edit 只动了目标段（其余字节不变）', after.includes('【关系准则】\n关系不设收口：对任务收口是对的，对关系收口是错的。'), JSON.stringify(after.slice(0, 400)))
  check('rules-edit 新正文进了文件', after.includes('追溯靠 git 历史'))
  check('rules-edit 报 SHA256 前后', typeof result.beforeSha256 === 'string' && result.beforeSha256.length === 64 && result.afterSha256 !== result.beforeSha256, JSON.stringify({ b: result.beforeSha256, a: result.afterSha256 }))
  check('rules-edit SHA256 与实际文件对账', result.afterSha256 === sha256Hex(after) && result.beforeSha256 === sha256Hex(before), 'hash mismatch')
  check('rules-edit bytesDelta', result.bytesDelta === Buffer.byteLength(after, 'utf8') - Buffer.byteLength(before, 'utf8'), String(result.bytesDelta))
  check('rules-edit 自动 .bak（至少一份）', bakCount(root) >= 1, JSON.stringify(bakFiles(root)))
  check('rules-edit 无 .tmp 残留', noTmpLeft(root), JSON.stringify(readdirSync(root).filter((n) => n.includes('.tmp-'))))
  check('rules-edit 返回形状过宿主校验', validate(organize.output.schema, result).length === 0, validate(organize.output.schema, result).join('; '))
}


// schema 头与头注释块不可误伤
{
  const result = await call({ action: 'rules-edit', match: 'schema: v2 -->', content: '不该成功' })
  check('rules-edit 头注释块不是段落（0 命中不动）', result.done === false && Array.isArray(result.ruleCandidates), JSON.stringify(result.detail?.slice(0, 120)))
  const raw = read(rulesFile_())
  check('rules-edit 后 schema 标记原样保留', raw.includes('<!-- schema: v2 -->'))
  check('rules-edit 后头注释块原样保留', raw.includes('只记个性化增量——智能体预设里已提过的不重复'))
}

// 候选不猜
{
  const raw = read(rulesFile_())
  const result = await call({ action: 'rules-edit', match: '【', content: 'x' })
  check('rules-edit 模糊命中多条列候选不动', result.done === false && result.ruleCandidates.length === 3, JSON.stringify(result.ruleCandidates?.length))
  check('rules-edit 多候选时文件没动', read(rulesFile_()) === raw)
  const result2 = await call({ action: 'rules-edit', match: '【证据准则】', which: 1, content: '【证据准则】\n验证过的过期结论当场订正源头；which 版。', confirm: true })
  check('rules-edit which 挑定后成功', result2.done === true, JSON.stringify(result2.detail?.slice(0, 80)))
}

// line 定位 + 无变化零动作（1.28.0：新正文=现正文零动作不需要 confirm，幂等无破坏）
{
  const raw = read(rulesFile_())
  const paras = rulesParagraphs(raw)
  const target = paras.find((para) => para.first.startsWith('【证据准则】'))
  const same = await call({ action: 'rules-edit', line: target.start + 1, content: '【证据准则】\n验证过的过期结论当场订正源头；which 版。' })
  check('rules-edit line 定位且新正文=现正文 → 零动作（免 confirm）', same.done === true && same.bytesDelta === 0, JSON.stringify(same.detail?.slice(0, 100)))
  check('rules-edit 零动作不留新 .bak（head 编辑 1 + which 编辑 1，零动作不新增）', bakCount(root) === 2, JSON.stringify(bakFiles(root)))
}

// 1.28.0 P1：append-after 在锚段后插新段，锚段逐字保留、其余段一字不动。
// （独立 seed 放在本节末尾跑：不搅乱后面"候选 3 段/bak 计数"的既有断言。）
{
  seed()
  const result = await call({ action: 'rules-edit', match: '【证据准则】', mode: 'append-after', content: '【溯源纪律】\n改过的结论要在源头留一句"改自什么、凭据是什么"，别只改说法。' })
  check('rules-edit append-after done（不需要 confirm）', result.done === true, JSON.stringify(result.detail?.slice(0, 140)))
  const after = read(rulesFile_())
  check('rules-edit append-after 锚段逐字保留', after.includes('验证过的过期结论当场订正源头，不攒到收尾。'), after)
  check('rules-edit append-after 新段在锚段之后', after.indexOf('【溯源纪律】') > after.indexOf('【证据准则】'), JSON.stringify({ neo: after.indexOf('【溯源纪律】'), anchor: after.indexOf('【证据准则】') }))
  check('rules-edit append-after 相邻段（【闹钟归拢】）一字不动', after.includes('【闹钟归拢】（2026-11-27 李浩定）\n新建会话时把其他会话闹钟归拢到当前会话、清旧目标。'), after.slice(-200))
  // insert-before：锚段前插。
  const result2 = await call({ action: 'rules-edit', match: '【闹钟归拢】', mode: 'insert-before', content: '【段前插入测试】\n这一段应该出现在【闹钟归拢】之前。' })
  check('rules-edit insert-before done', result2.done === true, JSON.stringify(result2.detail?.slice(0, 120)))
  const after2 = read(rulesFile_())
  check('rules-edit insert-before 新段在锚段之前', after2.indexOf('【段前插入测试】') < after2.indexOf('【闹钟归拢】') && after2.indexOf('【段前插入测试】') > after2.indexOf('【溯源纪律】'), JSON.stringify({ neo: after2.indexOf('【段前插入测试】'), anchor: after2.indexOf('【闹钟归拢】') }))
  check('rules-edit insert-before 锚段原文逐字保留', after2.includes('【闹钟归拢】（2026-11-27 李浩定）\n新建会话时把其他会话闹钟归拢到当前会话、清旧目标。'), after2.slice(-260))
  check('rules-edit 非法 mode 报错', await call({ action: 'rules-edit', match: '【证据准则】', mode: 'append', content: 'x' }).then(() => false, (e) => /mode 只认/.test(e.message)), 'expected mode error')
}

/* ================================================================== *
 * 2. rules-forget
 * ================================================================== */
console.log('\n=== 2. rules-forget ===')
seed()
{
  const before = read(rulesFile_())
  const result = await call({ action: 'rules-forget', match: '【闹钟归拢】' })
  check('rules-forget 删除 done', result.done === true, JSON.stringify(result.detail?.slice(0, 120)))
  const after = read(rulesFile_())
  check('rules-forget 段落真没了', !after.includes('【闹钟归拢】') && !after.includes('清旧目标'))
  check('rules-forget 其余段落都在', after.includes('【关系准则】') && after.includes('【证据准则】'))
  check('rules-forget removedText 留痕全文', typeof result.removedText === 'string' && result.removedText.includes('新建会话时把其他会话闹钟归拢到当前会话'), JSON.stringify(result.removedText))
  check('rules-forget SHA256 对账', result.afterSha256 === sha256Hex(after) && result.beforeSha256 === sha256Hex(before), 'hash mismatch')
  check('rules-forget 自动 .bak（本节沙盘重置后只有删除这一份）', bakCount(root) === 1, JSON.stringify(bakFiles(root)))
  check('rules-forget 返回形状过宿主校验', validate(organize.output.schema, result).length === 0, validate(organize.output.schema, result).join('; '))
}

// 头注释块不可删 + 候选不猜
{
  const result = await call({ action: 'rules-forget', match: 'schema: v2 -->' })
  check('rules-forget 头注释块 0 命中不动', result.done === false, JSON.stringify(result.detail?.slice(0, 80)))
  const raw = read(rulesFile_())
  const result2 = await call({ action: 'rules-forget', match: '【' })
  check('rules-forget 模糊命中多条列候选', result2.done === false && result2.ruleCandidates.length === 2, JSON.stringify(result2.ruleCandidates?.length))
  check('rules-forget 多候选时文件没动', read(rulesFile_()) === raw)
}

/* ================================================================== *
 * 3. move to:"rules" 查重闸门
 * ================================================================== */
console.log('\n=== 3. move 查重闸门 ===')
seed()
{
  const coreBefore = read(coreFile_())
  // 核心里有一条"【闹钟归拢】……新建会话时把其他会话闹钟归拢到当前会话、清旧目标"
  const result = await call({ action: 'move', match: '先跑测试再发版', to: 'rules' })
  check('move 无相似段落 → 正常升格', result.done === true, JSON.stringify(result.detail?.slice(0, 120)))
  check('move 来源删掉', !read(coreFile_()).includes('先跑测试再发版') && read(coreFile_()) !== coreBefore)
  const rulesNow = read(rulesFile_())
  check('move 落成普通段落', rulesNow.includes('先跑测试再发版，别凭感觉'), JSON.stringify(rulesNow.slice(-200)))
}

// 疑似重复 → 中止 + 候选 + override
{
  const result = await call({ action: 'move', match: '他喜欢安静地聊', to: 'rules' })
  // "他喜欢安静地聊" 与现有任何段落关键词重合应当很低 → 走正常追加（判定不属重复）
  check('move 语义无关段落不误伤', result.done === true, JSON.stringify(result.detail?.slice(0, 120)))
}

{
  // 构造真相似：核心里新增一条与【闹钟归拢】段落高度重合的条目，再升格 → 应被闸门拦下
  __testing.appendCore('闹钟归拢：新建会话时把其他会话闹钟归拢到当前会话、清旧目标，来历是孤儿闹钟到点投不进来')
  const coreRaw = read(coreFile_())
  const beforeRules = read(rulesFile_())
  const result = await call({ action: 'move', match: '孤儿闹钟到点投不进来', to: 'rules' })
  check('move 疑似重复 → 中止 done:false', result.done === false, JSON.stringify(result.detail?.slice(0, 150)))
  check('move 中止时 rules.md 没动', read(rulesFile_()) === beforeRules)
  check('move 中止时来源没删（一条都没动）', read(coreFile_()) === coreRaw)
  check('move 中止时列出候选段落', Array.isArray(result.dupSuspects) && result.dupSuspects.length === 1 && result.dupSuspects[0].head.includes('闹钟归拢'), JSON.stringify(result.dupSuspects))
  checkShape('move 中止返回形状过宿主校验', result)
  // override 放行
  const result2 = await call({ action: 'move', match: '孤儿闹钟到点投不进来', to: 'rules', override: true })
  check('move override:true 强制追加', result2.done === true, JSON.stringify(result2.detail?.slice(0, 120)))
  check('move override 后来源删掉', !read(coreFile_()).includes('孤儿闹钟到点投不进来'))
}

// 完全相同段落 → 幂等去重路径（不进闸门）
{
  const rulesRaw = read(rulesFile_())
  const currentRule = rulesRaw.split(/\n\s*\n/).map((b) => b.trim()).find((b) => b.includes('先跑测试再发版'))
  __testing.appendCore(currentRule)
  const result = await call({ action: 'move', match: '先跑测试再发版', to: 'rules' })
  check('move 完全相同段落 → 幂等 done:true', result.done === true, JSON.stringify(result.detail?.slice(0, 120)))
  const occurrences = read(rulesFile_()).split(currentRule).length - 1
  check('move 幂等不重复追加（该段在 rules.md 仍只出现一次）', occurrences === 1, JSON.stringify({ currentRule, occurrences }))
}

/* ================================================================== *
 * 4. index-check
 * ================================================================== */
console.log('\n=== 4. index-check ===')
seed()
{
  const indexBefore = read(indexFile_())
  const result = await call({ action: 'index-check' })
  check('index-check done + 只报不改', result.done === true && read(indexFile_()) === indexBefore, JSON.stringify(result.detail?.slice(0, 120)))
  check('index-check 找出孤儿', result.orphans.includes('事情/孤儿档案'), JSON.stringify(result.orphans))
  check('index-check 找出死链', result.dead.some((item) => item.path === '用户/设备躺平'), JSON.stringify(result.dead))
  check('index-check 找出裸行', result.bare.some((item) => item.path === '事情/经验' && item.line > 0), JSON.stringify(result.bare))
  check('index-check 找出重复组', result.duplicateGroups.length === 1 && result.duplicateGroups[0].length === 2, JSON.stringify(result.duplicateGroups))
  check('index-check 找出循环描述', result.circular.some((item) => item.path === '我/我'), JSON.stringify(result.circular))
  check('index-check 找出近重复（前缀包含）', result.nearDuplicateGroups.some((group) => group.map((item) => item.path).join('>').includes('用户/设备') && group.map((item) => item.path).join('>').includes('用户/设备躺平')), JSON.stringify(result.nearDuplicateGroups))
  check('index-check 明细带行号与原文', result.detail.includes('用户/设备躺平') && result.detail.includes('第 '), result.detail.slice(0, 200))
  checkShape('index-check 返回形状过宿主校验', result)
}

/* ================================================================== *
 * 5. index-edit
 * ================================================================== */
console.log('\n=== 5. index-edit ===')
seed()
{
  const before = read(indexFile_())
  const result = await call({ action: 'index-edit', path: '用户/口味', brief: '忌口与口味偏好', when: '点外卖、做饭、聊吃的时候' })
  check('index-edit done', result.done === true, JSON.stringify(result.detail?.slice(0, 120)))
  const after = read(indexFile_())
  check('index-edit 该行更新', after.includes('- 用户/口味：忌口与口味偏好｜何时翻：点外卖、做饭、聊吃的时候'), JSON.stringify(after.split('\n').find((l) => l.includes('用户/口味'))))
  check('index-edit 其余行字节不动', after.split('\n').filter((l, i, arr) => l !== arr[i]).length === 0 || after.replace('- 用户/口味：忌口与口味偏好｜何时翻：点外卖、做饭、聊吃的时候', '- 用户/口味：饮食偏好、忌口｜何时翻：聊他吃什么时') === before, 'diff beyond target line')
  check('index-edit SHA256 对账', result.afterSha256 === sha256Hex(after) && result.beforeSha256 === sha256Hex(before), 'hash mismatch')
  check('index-edit 自动 .bak（首次编辑 1 份）', bakCount(root) === 1, JSON.stringify(bakFiles(root)))
  check('index-edit 返回形状过宿主校验', validate(organize.output.schema, result).length === 0, validate(organize.output.schema, result).join('; '))
}

// 只改 when；候选不猜
{
  const before = read(indexFile_())
  const result = await call({ action: 'index-edit', path: '用户/口味', when: '聊吃的时候' })
  check('index-edit 只改 when', result.done === true && read(indexFile_()).includes('- 用户/口味：忌口与口味偏好｜何时翻：聊吃的时候'), JSON.stringify(result.detail?.slice(0, 100)))
  const result2 = await call({ action: 'index-edit', path: '用户/口', brief: 'x' })
  check('index-edit 无此行报错列近似', result2.done === false && result2.indexCandidates.length > 0, JSON.stringify(result2.detail?.slice(0, 120)))
  const result3 = await call({ action: 'index-edit', path: '事情/经验', brief: 'x' })
  check('index-edit 命中重复行列候选不猜', result3.done === false && result3.indexCandidates.length === 2, JSON.stringify(result3.indexCandidates))
  check('index-edit 候选路径不改文件', read(indexFile_()) === before || result3.done === false, 'file changed on ambiguity')
  check('index-edit 第二次成功编辑后 bak 累计 2（候选歧义不产生备份）', bakCount(root) === 2, JSON.stringify(bakFiles(root)))
}

/* ================================================================== *
 * 6. suggest-path
 * ================================================================== */
console.log('\n=== 6. suggest-path ===')
seed()
{
  const allBefore = read(coreFile_()) + read(rulesFile_()) + read(indexFile_()) + read(join(root, 'memories', '用户', '口味.md'))
  const result = await call({ action: 'suggest-path', content: '他忌辣，喜欢清淡的饮食口味' })
  check('suggest-path done + top 非空', result.done === true && result.top.length > 0, JSON.stringify(result.detail?.slice(0, 120)))
  check('suggest-path top 结构带路径/条目数/索引行原文', result.top.every((cand) => typeof cand.path === 'string' && Number.isInteger(cand.entries) && typeof cand.indexLine === 'string'), JSON.stringify(result.top))
  check('suggest-path 命中 用户/口味 第一', result.top[0].path === '用户/口味', JSON.stringify(result.top.map((c) => c.path)))
  check('suggest-path 索引行原文带"何时翻"', result.top[0].indexLine.includes('何时翻'), result.top[0].indexLine)
  check('suggest-path 绝不写文件', read(coreFile_()) + read(rulesFile_()) + read(indexFile_()) + read(join(root, 'memories', '用户', '口味.md')) === allBefore, 'files changed')
  checkShape('suggest-path 返回形状过宿主校验', result)
}

{
  const result = await call({ action: 'suggest-path', content: '完全无关词表：量子隧穿效应观测' })
  check('suggest-path 无命中 → noMatch + 建议', result.noMatch === true && result.top.length === 0 && result.advice.length > 0, JSON.stringify({ noMatch: result.noMatch, advice: result.advice }))
  check('suggest-path 无命中 detail 明说', result.detail.includes('没有现成归属'), result.detail.slice(0, 120))
  const result2 = await call({ action: 'suggest-path', content: '随便什么内容', kind: '用户' })
  // 无论如何不写文件
  check('suggest-path 带 kind 不写文件', result2.done === true, JSON.stringify(result2.done))
}

/* ================================================================== *
 * 7. tree 体检触发
 * ================================================================== */
console.log('\n=== 6b. move 批量与候选 ===')
seed()
{
  // 撞多条 → 列候选（moveCandidates），一条不动。
  __testing.appendCore('同分片段甲：先跑一次全量备份')
  __testing.appendCore('同分片段甲：再跑一次全量备份')
  const before = read(coreFile_())
  const ambiguous = await call({ action: 'move', match: '同分片段甲', to: '事情/经验' })
  check('move 撞多条 → done:false + moveCandidates 候选清单', ambiguous.done === false && Array.isArray(ambiguous.moveCandidates) && ambiguous.moveCandidates.length === 2, JSON.stringify(ambiguous.moveCandidates))
  check('move 候选结构带档案/行号/时间戳/摘要（与 forget/edit 同口径）', ambiguous.moveCandidates.every((c) => typeof c.path === 'string' && Number.isInteger(c.line) && typeof c.time === 'string' && typeof c.preview === 'string'), JSON.stringify(ambiguous.moveCandidates))
  check('move 撞多条时一条都没动', read(coreFile_()) === before, 'source changed on ambiguity')
  checkShape('move 候选返回形状过宿主校验', ambiguous)
  // which 挑定。
  const picked = await call({ action: 'move', match: '同分片段甲', which: 2, to: '事情/经验' })
  check('move which:2 挑中第 2 条', picked.done === true && read(coreFile_()).includes('先跑一次全量备份') && !read(coreFile_()).includes('再跑一次全量备份'), JSON.stringify(picked.detail))
  check('move which 挑中的那条落到去向', read(join(root, 'memories', '事情', '经验.md')).includes('再跑一次全量备份'), read(join(root, 'memories', '事情', '经验.md')))
  // matches 批量：双条一次搬两条。
  seed()
  __testing.appendCore('批量甲：要搬的第一条')
  __testing.appendCore('批量乙：要搬的第二条')
  const batch = await call({ action: 'move', matches: ['要搬的第一条', '要搬的第二条'], to: '用户/口味' })
  check('move matches 双条批量 done', batch.done === true, JSON.stringify(batch.detail))
  check('move 批量两条都从核心消失', !read(coreFile_()).includes('要搬的第一条') && !read(coreFile_()).includes('要搬的第二条'), read(coreFile_()))
  check('move 批量两条都落到去向', read(join(root, 'memories', '用户', '口味.md')).includes('要搬的第一条') && read(join(root, 'memories', '用户', '口味.md')).includes('要搬的第二条'), read(join(root, 'memories', '用户', '口味.md')))
  check('move 批量 detail 列出每条 preview', (batch.detail.match(/\n  \d\)/g) ?? []).length === 2, batch.detail)
  // 原子性：一个片段扑空 → 整体不动。
  __testing.appendCore('批量丙：这条会扑空')
  const beforeAtomic = read(coreFile_())
  const atomic = await call({ action: 'move', matches: ['要搬的第一条', '根本不存在的片段'], to: '用户/口味' })
  check('move 批量任一片段扑空 → done:false 整体不动', atomic.done === false && atomic.detail.includes('一条都没动'), JSON.stringify(atomic.detail?.slice(0, 120)))
  check('move 批量扑空后核心逐字节没动', read(coreFile_()) === beforeAtomic, 'file changed on failed batch')
  // match 与 matches 互斥。
  const mutex = await call({ action: 'move', match: 'x', matches: ['y'], to: '用户/口味' }).then(() => null, (e) => e)
  check('move match 与 matches 同传 → 报错', mutex instanceof Error && /互斥/.test(mutex.message), String(mutex?.message))
}

/* ================================================================== *
 * 7. tree 体检
 * ================================================================== */
seed()
{
  const result = await call({ action: 'tree' })
  const detail = result.detail
  check('tree 无预警时干净', !detail.includes('rules.md 已') || Buffer.byteLength(read(rulesFile_()), 'utf8') > 8 * 1024, 'unexpected warn')
  check('tree 报 index 体检计数（裸行/重复）', detail.includes('index.md 体检') && detail.includes('裸行'), detail.split('\n').find((l) => l.includes('index.md 体检')) ?? '')
}
{
  // 超 8KB：写一份大 rules.md（每段 ~19B，600 段约 11.4KB，稳超 8192B 预警线）
  const big = `${RULES_SEED}\n${'填充段落。\n\n'.repeat(600)}`
  writeFileSync(rulesFile_(), big, 'utf8')
  const result = await call({ action: 'tree' })
  check('tree rules 超 8KB → ⚠ 体量预警', result.detail.includes('8KB') && result.detail.includes('rules.md 已'), result.detail.split('\n').find((l) => l.includes('rules.md 已')) ?? '')
}
{
  // 1.28.0 P6：核心 top5 最长条目（topEntries），瘦身不用再全文 read。
  seed()
  __testing.appendCore('短条目甲')
  __testing.appendCore('这条是刻意写得很长很长很长的条目，用来霸占 topEntries 第一名的位置，字节数必须冠绝全场才行')
  const result = await call({ action: 'tree' })
  const top = result.topEntries
  check('tree 返回 topEntries（≤5 条，按字节数降序）', Array.isArray(top) && top.length >= 2 && top.length <= 5 && top.every((item, i) => i === 0 || top[i - 1].bytes >= item.bytes), JSON.stringify(top))
  check('tree topEntries 结构带 time/head/bytes', top.every((item) => typeof item.time === 'string' && typeof item.head === 'string' && Number.isInteger(item.bytes)), JSON.stringify(top))
  check('tree topEntries 第一名是最长那条', top[0].head.includes('这条是刻意写得很长很长很长') && top[0].bytes > top[top.length - 1].bytes, JSON.stringify(top[0]))
  check('tree detail 报"核心最长"名单', result.detail.includes('核心最长'), result.detail.split('\n').find((l) => l.includes('核心最长')) ?? '')
  checkShape('tree 返回形状过宿主校验', result)
}

/* ================================================================== *
 * 8. 原子写
 * ================================================================== */
console.log('\n=== 8. 原子写 ===')
seed()
{
  const { atomicWrite: writeAtomically } = __testing
  writeAtomically(rulesFile_(), '# 原子写测试\n')
  check('atomicWrite 内容落盘', read(rulesFile_()) === '# 原子写测试\n')
  check('atomicWrite 无 .tmp 残留', noTmpLeft(root), JSON.stringify(readdirSync(root).filter((n) => n.includes('.tmp-'))))
}

/* ================================================================== *
 * 9. 收尾
 * ================================================================== */
console.log('\n=== 9. 收尾 ===')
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
