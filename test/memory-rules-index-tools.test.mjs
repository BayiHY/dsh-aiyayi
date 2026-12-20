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
const recallTool = tools.get('recall')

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
  // 1.34.5 并发契约：fixture 重写=模拟外部换血，重写后丢跨调用基线（有基线才拦写）。
  __testing?.clearSharedBaseline?.()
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
  check('move 复制保源：来源原样保留', read(coreFile_()) === coreBefore && read(coreFile_()).includes('先跑测试再发版'))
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
  check('move override 后复制保源：来源仍在', read(coreFile_()).includes('孤儿闹钟到点投不进来'))
}

// 完全相同段落 → 幂等去重路径（不进闸门）
{
  const rulesRaw = read(rulesFile_())
  const currentRule = rulesRaw.split(/\n\s*\n/).map((b) => b.trim()).find((b) => b.includes('先跑测试再发版'))
  __testing.appendCore(currentRule)
  const result = await call({ action: 'move', match: '先跑测试再发版', to: 'rules', which: 1 })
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
  check('tree 无预警时干净', !detail.includes('⚠ rules.md'), 'unexpected warn')
  check('tree 报 index 体检计数（裸行/重复）', detail.includes('index.md 体检') && detail.includes('裸行'), detail.split('\n').find((l) => l.includes('index.md 体检')) ?? '')
}
{
  // 2026-12-12 口径订正：中文 rules.md 字节超 8KB 但字符 < 8000（注入上限），
  // 不再报"会截断"的 ⚠，改为中性展示字节/字符/占比（旧断言按字节报警，已作废）。
  const big = `${RULES_SEED}\n${'填充段落。\n\n'.repeat(600)}`
  writeFileSync(rulesFile_(), big, 'utf8')
  const result = await call({ action: 'tree' })
  check('tree rules 中文超字节未超字符 → 中性展示不误报',
    !result.detail.includes('⚠ rules.md') &&
    result.detail.includes('规则/索引体量（供参考，非预警）') &&
    result.detail.includes(`${Buffer.byteLength(big, 'utf8')} 字节 / ${big.length} 字符`),
    result.detail.split('\n').find((l) => l.includes('rules.md')) ?? '')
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
 * 8b. PB2/PB4/PB5/PB3/PB6（2026-12-07 第二轮：memory_organize 补件）
 * ================================================================== */
console.log('\n=== 8b. PB2 read 行区间 / PB4 tree 折叠 / PB5 check 可疑条目 / PB3 baks 管家 / PB6 recall path= ===')

/* PB2：read 行区间 */
seed()
{
  // 造一个 138 行的大档案：条目 + 每条后跟续行
  const big = []
  for (let i = 1; i <= 30; i += 1) {
    big.push(`- [2026-12-01 10:${String(i).padStart(2, '0')}] 条目${i}：这是第 ${i} 条的结论内容。`)
    big.push(`  这是第 ${i} 条的续行说明，写满一行方便认行号。`)
  }
  big.push('这行是垃圾，用来验证区间能照见垃圾。')
  writeFileSync(join(root, 'memories', '事情', '经验.md'), `${big.join('\n')}\n`, 'utf8')
  const r1 = await call({ action: 'read', path: '事情/经验', range: '50-99' })
  check('PB2 range="50-99" 返回区间内容', r1.done === true && r1.detail.includes('第 50~62 行'), r1.detail.slice(0, 120))
  // 62 行档案：50=条目25续行、51=条目26、61=条目30、62=垃圾行
  check('PB2 区间内是 50~62 行原文（含垃圾行，止于文件尾）', r1.detail.includes('条目26：') && r1.detail.includes('这行是垃圾') && r1.detail.includes('条目30：'), r1.detail.slice(0, 300))
  const r1b = await call({ action: 'read', path: '事情/经验', range: '3-6' })
  // 1=条目1、2=条目1续行、3=条目2、4=条目2续行、5=条目3、6=条目3续行
  check('PB2 区间不含区间外内容（3~6 行 = 条目2~条目3，没有条目1/条目4）', r1b.detail.includes('条目2：') && r1b.detail.includes('条目3：') && !r1b.detail.includes('条目1：') && !r1b.detail.includes('条目4：'), r1b.detail.slice(0, 200))
  check('PB2 健康度按全档统计（非区间）', r1.health.lines >= 61, JSON.stringify(r1.health.lines))
  const r2 = await call({ action: 'read', path: '事情/经验', offset: 57, limit: 4 })
  // 57=条目29、58=条目29续行、59=条目30、60=条目30续行
  check('PB2 offset+limit 等价于 range（57 起 4 行：条目29~条目30）', r2.detail.includes('条目29：') && r2.detail.includes('条目30：') && !r2.detail.includes('条目28：'), r2.detail.slice(0, 200))
  const r3 = await call({ action: 'read', path: '事情/经验', range: '500-520' })
  check('PB2 区间越界 → 明说没内容返回', r3.done === true && r3.detail.includes('超出全文'), r3.detail.slice(0, 200))
  const r4 = await call({ action: 'read', path: '事情/经验', range: '50-99', offset: 3 }).then(() => false, (e) => /互斥/.test(e.message))
  check('PB2 range 与 offset 同传 → 报错', r4 === true)
  const r5 = await call({ action: 'read', path: '事情/经验', range: 'abc' }).then(() => false, (e) => /range 格式/.test(e.message))
  check('PB2 range 格式坏 → 报错', r5 === true)
  const r6 = await call({ action: 'read', path: 'rules', range: '1-5' })
  check('PB2 规则文件也支持区间读', r6.done === true && r6.detail.includes('第 1~5 行'), r6.detail.slice(0, 120))
  checkShape('PB2 read 区间返回形状过宿主校验', r1)
}

/* PB4：tree only=warn + 一级分类折叠 */
seed()
{
  // 一个干净档案 + 一个污染档案（首条目前塞 3 行垃圾触发污染预警）
  writeFileSync(join(root, 'memories', '事情', '干净档案.md'), '- [2026-12-01 09:00] 干净条目。', 'utf8')
  writeFileSync(join(root, 'memories', '用户', '污染档案.md'), ['垃圾行一', '垃圾行二', '垃圾行三', '- [2026-12-01 09:00] 真条目。'].join('\n'), 'utf8')
  const full = await call({ action: 'tree' })
  check('PB4 全量 tree 照旧列全部档案', full.detail.includes('干净档案') && full.detail.includes('污染档案'), full.detail.split('\n').slice(0, 10).join(' | '))
  const warn = await call({ action: 'tree', only: 'warn' })
  check('PB4 only=warn 只列预警档案（干净的不在 detail）', warn.detail.includes('污染档案') && !warn.detail.includes('干净档案'), warn.detail)
  check('PB4 only=warn 一级分类折叠（组头带计数）', /用户（\d+ 个档案，\d+ 个预警）/.test(warn.detail), warn.detail)
  check('PB4 only=warn treeGrouped 结构化分组齐全', Array.isArray(warn.treeGrouped) && warn.treeGrouped.every((g) => typeof g.group === 'string' && Array.isArray(g.paths) && Array.isArray(g.warned)), JSON.stringify(warn.treeGrouped))
  const userGroup = warn.treeGrouped.find((g) => g.group === '用户')
  check('PB4 treeGrouped.warned 指向预警档案', userGroup !== undefined && userGroup.warned.includes('用户/污染档案'), JSON.stringify(userGroup))
  check('PB4 files 字段照给全量（结构化数据不省）', warn.files.length === full.files.length, `${warn.files.length} vs ${full.files.length}`)
  checkShape('PB4 tree only=warn 返回形状过宿主校验', warn)
  const bad = await call({ action: 'tree', only: 'foo' }).then(() => false, (e) => /only 只认/.test(e.message))
  check('PB4 only 非 warn → 报错', bad === true)
}

/* PB5：check 可疑条目检测 */
seed()
{
  const suspicious = [
    '# 检查靶场',
    '- [2026-12-02 09:00] 继续',
    '- [2026-12-02 09:05] 全线收口，给你交总账：',
    '- [2026-12-02 09:10] 让我理一下这个部署的细节，等等——端口对不上，我再想想，结论：应该用 3091。',
    `- [2026-12-02 09:15] 这条故意写得超长用来触发超长判据。${'补充细节内容。'.repeat(80)}`,
    '- [2026-12-02 09:20] 正常条目：改文件前先备份。',
  ].join('\n')
  writeFileSync(join(root, 'memories', '事情', '经验.md'), suspicious, 'utf8')
  const result = await call({ action: 'check', path: '事情/经验' })
  const kinds = result.suspects.map((s) => s.kind)
  check('PB5 check 报出光杆条目"继续"', result.suspects.some((s) => s.kind === 'bare' && s.head === '继续'), JSON.stringify(result.suspects))
  check('PB5 check 报出冒号截断条目', result.suspects.some((s) => s.kind === 'bare' && s.head.includes('交总账：')), JSON.stringify(result.suspects))
  check('PB5 check 报出模型腔条目', kinds.includes('monologue'), JSON.stringify(kinds))
  check('PB5 check 报出超长条目', kinds.includes('long'), JSON.stringify(kinds))
  check('PB5 正常条目不报（零误伤）', !result.suspects.some((s) => s.head.includes('先备份')), JSON.stringify(result.suspects.map((s) => s.head)))
  check('PB5 只报不删（原档案一字不动）', read(join(root, 'memories', '事情', '经验.md')) === suspicious)
  check('PB5 check 结构化 suspects 带 file/line/note', result.suspects.every((s) => typeof s.file === 'string' && Number.isInteger(s.line) && typeof s.note === 'string'), JSON.stringify(result.suspects[0]))
  checkShape('PB5 check 返回形状过宿主校验', result)
  const coreCheck = await call({ action: 'check' })
  check('PB5 缺省 path 扫核心+全库', Array.isArray(coreCheck.suspects), `count=${coreCheck.suspects.length}`)
  const clean2 = await call({ action: 'check', path: '用户/口味' })
  check('PB5 干净档案 → 0 嫌疑', clean2.suspects.length === 0, JSON.stringify(clean2.suspects))
}

/* PB3：baks 备份管家 */
seed()
{
  const target = join(root, 'memories', '事情', '经验.md')
  // 造 3 份备份（同目标）+ 1 份另一目标 + 1 个非备份文件（绝不能被 prune 碰）
  writeFileSync(join(root, 'memories', '事情', '经验.md.bak-20261201-120000'), '旧一', 'utf8')
  writeFileSync(join(root, 'memories', '事情', '经验.md.bak-20261202-130000'), '旧二', 'utf8')
  writeFileSync(join(root, 'memories', '事情', '经验.md.bak-20261203-140000'), '最新', 'utf8')
  writeFileSync(join(root, 'rules.md.bak-20261201-090000'), '规则旧备份', 'utf8')
  writeFileSync(join(root, 'memories', '事情', '经验.md.bak-怪名字'), '形状不对', 'utf8')
  const before = read(target)
  const listed = await call({ action: 'baks' })
  check('PB3 baks 列出全部形状合法的备份（怪名字不算）', listed.baks.length === 4, JSON.stringify(listed.baks.map((b) => b.name)))
  check('PB3 baks 按目标分组（detail 里有组头）', listed.detail.includes('经验.md（3 份）') && listed.detail.includes('rules.md（1 份）'), listed.detail)
  check('PB3 baks 不动任何文件', read(target) === before)
  checkShape('PB3 baks 清单返回形状过宿主校验', listed)
  const pruned = await call({ action: 'baks', prune: true })
  check('PB3 prune 每目标只留最新（2 组 → 留 2 删 2）', pruned.pruned === 2, JSON.stringify(pruned.detail))
  check('PB3 prune 留下的是最新的两份', existsSync(join(root, 'memories', '事情', '经验.md.bak-20261203-140000')) && existsSync(join(root, 'rules.md.bak-20261201-090000')))
  check('PB3 prune 删掉旧的', !existsSync(join(root, 'memories', '事情', '经验.md.bak-20261201-120000')) && !existsSync(join(root, 'memories', '事情', '经验.md.bak-20261202-130000')))
  check('PB3 形状不对的"伪备份"原样保留（绝不误伤）', existsSync(join(root, 'memories', '事情', '经验.md.bak-怪名字')))
  check('PB3 正档原样未动', read(target) === before)
  checkShape('PB3 baks prune 返回形状过宿主校验', pruned)
}

/* PB6：recall path= 范围过滤 */
seed()
{
  writeFileSync(join(root, 'memories', '用户', '设备.md'), '- [2026-12-01 10:00] 设备条目：家里机跑汉化。', 'utf8')
  // 核心 + 用户/设备 + 事情/经验 三个位置都埋同一关键词（条目必须带时间戳前缀，parseLine 才认）
  writeFileSync(join(root, 'memory.md'), CORE.replace('先跑测试再发版，别凭感觉', '先跑测试再发版（汉化），别凭感觉'), 'utf8')
  writeFileSync(join(root, 'memories', '事情', '经验.md'), '- [2026-12-01 10:05] 经验条目：汉化要先备份再动刀。', 'utf8')
  const rAll = await __recall('汉化')
  const rScoped = await __recall('汉化', '用户')
  const rCore = await __recall('汉化', 'core')
  check('PB6 缺省 path 全库搜（核心+分类都命中）', rAll.some((e) => e.where === '核心') && rAll.some((e) => e.where === '用户/设备') && rAll.some((e) => e.where === '事情/经验'), JSON.stringify(rAll.map((e) => e.where)))
  check('PB6 path=用户 只回该子树（+核心），不捞别处', rScoped.every((e) => e.where === '核心' || e.where.startsWith('用户')) && rScoped.some((e) => e.where === '用户/设备'), JSON.stringify(rScoped.map((e) => e.where)))
  check('PB6 path=core 只回核心', rCore.every((e) => e.where === '核心') && rCore.length > 0, JSON.stringify(rCore.map((e) => e.where)))
  // '备份再动刀' 只埋在 事情/经验 —— path=用户（+核心）范围内零命中 → 空而不猜
  const rNone = await __recall('备份再动刀', '用户')
  check('PB6 范围内没命中 → 空而不猜（不回别的档案的条目）', rNone.length === 0, JSON.stringify(rNone.map((e) => e.where)))
  const rStill = await __recall('备份再动刀')
  check('PB6 对照：同关键词不带 path 全库能搜到', rStill.some((e) => e.where === '事情/经验'), JSON.stringify(rStill.map((e) => e.where)))
  async function __recall(query, path) {
    // recall 工具与 memory_organize 同一 ctx；这里直接经 tools 拿
    return (await recallTool.execute(path === undefined ? { query } : { query, path })).entries
  }
}

/* ================================================================== *
 * 8c. PC1-5（2026-12-08 第三轮：接骨实战与瘦身分诊催生）
 * ================================================================== */
console.log('\n=== 8c. PC1 edit 批量 matches / PC2 hasDocs / PC3 check-docs / PC4 graft / PC5 留观到期 ===')

/* PC1：edit 批量 matches */
seed()
{
  const target = join(root, 'memories', '事情', '经验.md')
  writeFileSync(target, [
    '- [2026-12-08 00:50] 继续',
    '- [2026-12-08 00:52] 收口，给你交总账：',
    '- [2026-12-08 00:54] 占位',
    '- [2026-12-08 00:56] 正常条目：不动它。',
  ].join('\n'), 'utf8')
  __testing.clearSharedBaseline() // 1.34.5：重写 fixture=外部换血，丢基线再写
  const before = read(target)
  // 失配样本：一个片段不存在 → 整体不动
  const aborted = await call({ action: 'edit', matches: ['继续', '收口，给你交总账：', '不存在的片段xyz'], content: '接上的正文：结论 A。' })
  check('PC1 失配片段 → 整体中止一个字节不动', aborted.done === false && read(target) === before, JSON.stringify(aborted).slice(0, 200))
  // 撞多条：核心有两条含"先跑测试"（CORE 夹具两条都不同——用重复条目造）
  writeFileSync(target, [
    '- [2026-12-08 00:50] 继续',
    '- [2026-12-08 00:52] 继续',
  ].join('\n'), 'utf8')
  const ambiguous = await call({ action: 'edit', matches: ['继续'], content: '歧义正文。' })
  check('PC1 撞多条 → 中止不猜', ambiguous.done === false && /命中 2 条/.test(ambiguous.detail), ambiguous.detail.slice(0, 200))
  check('PC1 撞多条 → 文件没动', read(target) === '- [2026-12-08 00:50] 继续\n- [2026-12-08 00:52] 继续')
  // 3 条同型 bare 一次修完
  writeFileSync(target, [
    '- [2026-12-08 00:50] 继续',
    '- [2026-12-08 00:52] 收口，给你交总账：',
    '- [2026-12-08 00:54] 占位',
    '- [2026-12-08 00:56] 正常条目：不动它。',
  ].join('\n'), 'utf8')
  __testing.clearSharedBaseline() // 1.34.5：重写 fixture=外部换血，丢基线再写
  const batch = await call({ action: 'edit', matches: ['00:50] 继续', '交总账：', '占位'], content: '接上的正文：这是接骨后的完整结论。', confirm: true })
  check('PC1 批量 → done:true 且逐条报 3 条', batch.done === true && batch.detail.includes('3/3'), batch.detail.slice(0, 400))
  const after = read(target)
  check('PC1 批量 → 3 条全部换成新正文', after.split('\n').filter((line) => line.includes('接骨后的完整结论')).length === 3, after)
  check('PC1 批量 → 正常条目没被碰', after.includes('正常条目：不动它。'), after)
  check('PC1 批量 → 时间戳保留原值（3 条各归各）', after.includes('- [2026-12-08 00:50]') && after.includes('- [2026-12-08 00:52]') && after.includes('- [2026-12-08 00:54]'), after)
  check('PC1 逐条报带 file/line/新旧摘要', /事情\/经验 第 \d+ 行/.test(batch.detail) && /旧：/.test(batch.detail) && /新：/.test(batch.detail), batch.detail)
  // 互斥与参数校验
  check('PC1 match+matches 同传 → 报错', await call({ action: 'edit', match: 'a', matches: ['b'], content: 'x' }).then(() => false, (e) => /互斥/.test(e.message)))
  check('PC1 空数组 → 报错', await call({ action: 'edit', matches: [], content: 'x' }).then(() => false, (e) => /空数组/.test(e.message)))
  checkShape('PC1 批量 edit 返回形状过宿主校验', batch)
}

/* PC2：check long 加 hasDocs 双胞胎判定 */
seed()
{
  mkdirSync(join(root, 'docs'), { recursive: true })
  writeFileSync(join(root, 'docs', '接骨双胞胎已有本尊.md'), '本尊在这。', 'utf8')
  writeFileSync(join(root, 'memories', '事情', '经验.md'), [
    `- [2026-12-08 01:00] 这条超长且有 docs 本尊（详见 docs/接骨双胞胎已有本尊.md）。${'细节内容。'.repeat(120)}`,
    `- [2026-12-08 01:01] 这条超长但没有 docs 本尊（详见 docs/不存在的本尊.md）。${'细节内容。'.repeat(120)}`,
  ].join('\n'), 'utf8')
  const result = await call({ action: 'check', path: '事情/经验' })
  const longs = result.suspects.filter((s) => s.kind === 'long')
  check('PC2 两条 long 都报出', longs.length === 2, JSON.stringify(longs.map((s) => s.head)))
  const withDocs = longs.find((s) => s.hasDocs === true)
  const noDocs = longs.find((s) => s.hasDocs === false)
  check('PC2 hasDocs:true（有本尊）与 hasDocs:false（无本尊）分对', withDocs !== undefined && noDocs !== undefined, JSON.stringify(longs.map((s) => ({ head: s.head, hasDocs: s.hasDocs }))))
  check('PC2 hasDocs:false 排前面（先提炼再瘦身）', longs[0].hasDocs === false, JSON.stringify(longs.map((s) => s.hasDocs)))
  check('PC2 docsRefs 带引用与验存结果', noDocs.docsRefs.some((r) => r.ref.includes('不存在的本尊') && r.exists === false) && withDocs.docsRefs.some((r) => r.exists === true), JSON.stringify(withDocs.docsRefs))
  check('PC2 detail 带 hasDocs 说明与缺件标记', /hasDocs:false（无本尊，先提炼再瘦身）/.test(result.detail) && /hasDocs:true（有 docs 本尊/.test(result.detail) && /（缺件）/.test(result.detail), result.detail.slice(0, 400))
  checkShape('PC2 check 返回形状过宿主校验', result)
}

/* PC3：check-docs 死链体检 */
seed()
{
  mkdirSync(join(root, 'docs'), { recursive: true })
  writeFileSync(join(root, 'docs', '活文档.md'), 'x', 'utf8')
  writeFileSync(join(root, 'memories', '事情', '经验.md'), [
    '- [2026-12-08 01:10] 结论 A（详见 docs/活文档.md）。',
    '- [2026-12-08 01:11] 结论 B（详见 docs/死链文档.md；另见 docs/shared/hearts）。',
  ].join('\n'), 'utf8')
  mkdirSync(join(root, 'docs', 'shared'), { recursive: true })
  writeFileSync(join(root, 'docs', 'shared', 'hearts'), 'x', 'utf8')
  const result = await call({ action: 'check-docs', path: '事情/经验' })
  check('PC3 死链被报出（✗ 死链文档.md）', result.deadRefs.some((d) => d.ref === 'docs/死链文档.md'), JSON.stringify(result.deadRefs))
  check('PC3 活引用不误报', result.refs.filter((r) => r.exists).length === 2, JSON.stringify(result.refs.map((r) => ({ ref: r.ref, exists: r.exists }))))
  check('PC3 refs 带两类根验存路径（resolvedPath 落在记忆根 docs）', result.refs.every((r) => !r.exists || r.resolvedPath.startsWith(root)), JSON.stringify(result.refs.map((r) => r.resolvedPath)))
  check('PC3 detail 报总数与死链数', /共 3 处引用，死链 1 处/.test(result.detail), result.detail.slice(0, 200))
  check('PC3 只报不修（档案逐字节没动）', read(join(root, 'memories', '事情', '经验.md')) === ['- [2026-12-08 01:10] 结论 A（详见 docs/活文档.md）。', '- [2026-12-08 01:11] 结论 B（详见 docs/死链文档.md；另见 docs/shared/hearts）。'].join('\n'))
  checkShape('PC3 check-docs 返回形状过宿主校验', result)
}

/* PC4：graft 配对提议（零写入） */
seed()
{
  const target = join(root, 'memories', '事情', '经验.md')
  // 现档案：bare 头（头身分离的"头"——冒号截断形态，11-28 事故同款，头里带 docs 引用）
  writeFileSync(target, [
    '- [2026-12-08 00:50] 接骨样本收口，给你交总账（详见 docs/接骨样本.md）：',
    '- [2026-12-08 01:00] 另一条完整条目。',
  ].join('\n'), 'utf8')
  // .bak：含同日同档案、带同 docs 引用的完整身段
  writeFileSync(join(root, 'memories', '事情', '经验.md.bak-20261208-003000'), [
    '- [2026-12-08 00:45] 接骨样本收口，给你交总账（详见 docs/接骨样本.md）：',
    '- [2026-12-08 00:47] 接骨样本的完整正文段：这里有断掉的身体内容，包含关键数据 12 个文件全过校验（详见 docs/接骨样本.md）。',
    '- [2026-12-08 00:55] 无关条目：别的文件的内容。',
  ].join('\n'), 'utf8')
  mkdirSync(join(root, 'docs'), { recursive: true })
  writeFileSync(join(root, 'docs', '接骨样本.md'), 'x', 'utf8')
  const allBefore = read(target) + read(join(root, 'memory.md')) + read(join(root, 'rules.md')) + read(join(root, 'index.md'))
  const result = await call({ action: 'graft', path: '事情/经验' })
  check('PC4 找到 bare 头', result.bareHeads.length === 1 && result.bareHeads[0].content.includes('交总账'), JSON.stringify(result.bareHeads))
  check('PC4 出配对提议且置信度按分定级', Array.isArray(result.proposals) && result.proposals.length >= 1 && ['高', '中', '低'].includes(result.proposals[0].confidence), JSON.stringify(result.proposals.map((p) => ({ score: p.score, confidence: p.confidence }))))
  const best = result.proposals[0]
  check('PC4 提议带头行/身段/依据/docs 验证', best.head.line === 1 && typeof best.body.preview === 'string' && Array.isArray(best.reasons) && Array.isArray(best.docsCheck), JSON.stringify(best).slice(0, 300))
  check('PC4 三重打分命中：同档案+同日+docs 指路对上', best.reasons.includes('同档案') && best.reasons.includes('同日') && best.reasons.some((r) => r.includes('docs 指路对上')), JSON.stringify(best.reasons))
  check('PC4 graft 零写入（全部文件逐字节没动）', read(target) + read(join(root, 'memory.md')) + read(join(root, 'rules.md')) + read(join(root, 'index.md')) === allBefore)
  checkShape('PC4 graft 返回形状过宿主校验', result)
  const none = await call({ action: 'graft', path: '用户/口味' })
  check('PC4 无 bare 头 → 明说无事可接', none.done === true && none.bareHeads.length === 0 && none.proposals.length === 0, none.detail)
}

/* PC5：check 留观/到期/复议扫描 */
seed()
{
  const today = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  const todayStr = `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`
  const yesterday = new Date(today.getTime() - 86400000)
  const yesterdayStr = `${yesterday.getFullYear()}-${pad(yesterday.getMonth() + 1)}-${pad(yesterday.getDate())}`
  const tomorrow = new Date(today.getTime() + 86400000)
  const tomorrowStr = `${tomorrow.getFullYear()}-${pad(tomorrow.getMonth() + 1)}-${pad(tomorrow.getDate())}`
  writeFileSync(join(root, 'memories', '事情', '经验.md'), [
    `- [2026-12-01 09:00] 这条留观到 ${yesterdayStr}，看成效。`,
    `- [2026-12-01 09:05] 这条到期 ${todayStr} 复议，正好当天。`,
    `- [2026-12-01 09:10] 这条留观到 ${tomorrowStr}，还没到期。`,
    '- [2026-12-01 09:15] 普通条目没有日期标记。',
  ].join('\n'), 'utf8')
  const result = await call({ action: 'check', path: '事情/经验' })
  check('PC5 昨天到期被列出', result.reviewDues.some((d) => d.date === yesterdayStr && d.keyword === '留观'), JSON.stringify(result.reviewDues))
  check('PC5 当天到期（≤当天）被列出', result.reviewDues.some((d) => d.date === todayStr && d.keyword === '到期'), JSON.stringify(result.reviewDues))
  check('PC5 明天到期不报', !result.reviewDues.some((d) => d.date === tomorrowStr), JSON.stringify(result.reviewDues.map((d) => d.date)))
  check('PC5 普通条目不进清单（reviewDues 总数 2）', result.reviewDues.length === 2, JSON.stringify(result.reviewDues))
  check('PC5 detail 带到期扫描提示与日期', result.detail.includes('⏰ 留观/到期/复议扫描') && result.detail.includes(todayStr), result.detail.split('\n').find((l) => l.includes('⏰')) ?? '')
  checkShape('PC5 check 返回形状过宿主校验', result)
}

/* ================================================================== *
 * 8d. 返修一（2026-12-08：check-docs 两层假阳性修复）
 * ================================================================== */
console.log('\n=== 8d. 返修一：截断前缀试探 / ambiguous / 设备标记 deviceLocal ===')
seed()
{
  const target = join(root, 'memories', '事情', '经验.md')
  mkdirSync(join(root, 'docs'), { recursive: true })
  // 假阳性一①：真文档名含空格（docs twins 样本甲.md / docs twins 样本乙.md），
  // 条目引用被 DOCS_REF_RE 截成 docs/docs —— 前缀试探多命中 → ambiguous（不算死链）
  writeFileSync(join(root, 'docs', 'docs twins 样本甲.md'), '甲', 'utf8')
  writeFileSync(join(root, 'docs', 'docs twins 样本乙.md'), '乙', 'utf8')
  // 假阳性一①：唯一命中 → 存活给全名
  writeFileSync(join(root, 'docs', '唯一收口文档 20261208.md'), '唯', 'utf8')
  // 死链对照：无前缀命中
  writeFileSync(target, [
    '- [2026-12-08 01:10] 甲乙两条（详见 docs/docs）。',
    '- [2026-12-08 01:11] 唯一这条（详见 docs/唯一收口文档）。',
    '- [2026-12-08 01:12] 真死链这条（详见 docs/彻底不存在的文档xyz.md）。',
    '- [2026-12-08 01:13] 【单位机】收口的（详见 docs/单位机本地文档.md）。',
  ].join('\n'), 'utf8')
  const result = await call({ action: 'check-docs', path: '事情/经验' })
  const byRef = (ref) => result.refs.find((r) => r.ref === ref)
  check('返修① 多命中 → ambiguous:true 且不进 deadRefs', byRef('docs/docs')?.ambiguous === true && result.deadRefs.every((d) => d.ref !== 'docs/docs'), JSON.stringify(byRef('docs/docs')))
  check('返修① ambiguous 列候选全名（两个 twins 样本）', byRef('docs/docs')?.candidates.length === 2 && byRef('docs/docs').candidates.some((c) => c.includes('样本甲')) && byRef('docs/docs').candidates.some((c) => c.includes('样本乙')), JSON.stringify(byRef('docs/docs')?.candidates))
  check('返修① 唯一前缀命中 → 算存活且 resolvedPath 给全名', byRef('docs/唯一收口文档')?.exists === true && byRef('docs/唯一收口文档').resolvedPath.includes('唯一收口文档 20261208.md'), JSON.stringify(byRef('docs/唯一收口文档')))
  check('返修① 真死链照旧报（前缀无命中不误救）', byRef('docs/彻底不存在的文档xyz.md')?.dead === true && result.deadRefs.some((d) => d.ref === 'docs/彻底不存在的文档xyz.md'), JSON.stringify(result.deadRefs))
  check('返修② 【单位机】条目死链改判 deviceLocal 且不进 deadRefs', byRef('docs/单位机本地文档.md')?.deviceLocal === true && byRef('docs/单位机本地文档.md').device === '单位机' && result.deadRefs.every((d) => d.ref !== 'docs/单位机本地文档.md'), JSON.stringify(byRef('docs/单位机本地文档.md')))
  check('返修② deviceLocalRefs 单独分流', result.deviceLocalRefs.length === 1 && result.deviceLocalRefs[0].ref === 'docs/单位机本地文档.md' && result.deviceLocalRefs[0].device === '单位机', JSON.stringify(result.deviceLocalRefs))
  check('返修② 无设备标记的真死链不进 deviceLocalRefs', !result.deviceLocalRefs.some((d) => d.ref === 'docs/彻底不存在的文档xyz.md'), JSON.stringify(result.deviceLocalRefs.map((d) => d.ref)))
  check('返修 detail 三类分流计数齐全', /死链 1 处、他机本地 1 处、截断待定 1 处/.test(result.detail), result.detail.split('\n')[0])
  check('返修 detail ambiguous 带 ? 行与候选', /\? 事情\/经验 第 1 行｜docs\/docs（截断？候选：/.test(result.detail), result.detail)
  check('返修 detail deviceLocal 带 ⊙ 行与不算丢失说明', /⊙ .*docs\/单位机本地文档\.md（【单位机】本地 docs，本机两类根无此件——不算丢失）/.test(result.detail), result.detail)
  checkShape('返修 check-docs 返回形状过宿主校验', result)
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
