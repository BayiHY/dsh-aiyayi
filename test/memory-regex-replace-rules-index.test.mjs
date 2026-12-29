/**
 * REGREPLACE-1229 修复测试：regex-replace 支持 rules.md / index.md（bug 1）
 * + rules-edit mode:"meta" 双关闭符（bug 2）。
 *
 * 钉住的契约：
 *  1) regex-replace path="rules"/"规则"/"rules.md" → 只扫 rules.md；"index"/"索引"/"index.md" → 只扫 index.md；
 *     预演/落盘均生效，summary 标注（rules.md/index.md）；
 *  2) memories/ 分类路径行为零变化（不存在的分类=0 文件、现有分类照常命中）；
 *  3) rules/index 整行都是匹配对象（无条目头保护语义），schema 头注释行可被命中（无额外保护，
 *     依赖调用方把模式写窄）；
 *  4) meta：content 带 "-->" 与不带 "-->" 落盘均恰好一个关闭符，且并入末行（无孤立 --> 行）。
 * fixture 全在 %TEMP% 沙盘（AIYAYI_HOME + 指路文件双定向），零真库写入。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)))
const libUrl = (file) => pathToFileURL(join(HERE, '..', 'lib', file)).href

const sandbox = mkdtempSync(join(tmpdir(), 'aiyayi-rrfix-'))
const root = join(sandbox, 'root')
mkdirSync(join(root, 'memories'), { recursive: true })
process.env.AIYAYI_HOME = root

const { apply } = await import(libUrl('index.js'))
const { __testing: homeTesting, coreFile, rulesFile, indexFile } = await import(libUrl('home.js'))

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
const call = (args, exec) => organize.execute(args, exec)
const read = (file) => readFileSync(file, 'utf8')

const RULES_SEED = [
  '# 阿依娅伊的行为规则',
  '',
  '<!-- schema: v2 -->',
  '<!-- 规则文件：成段说明文字非条目，随每轮注入。 -->',
  '',
  '【测试守则】',
  '沙盘样本词ZZOLD：这段是给 regex-replace 练手的正文。',
  '',
].join('\n')
const INDEX_SEED = [
  '<!-- schema: v2 -->',
  '<!-- 记忆索引：一行一个分类，不塞原文内容。 -->',
  '',
  '- 用户/口味：饮食偏好ZZOLD与忌口',
].join('\n')

let ok = true
const check = (label, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : `\n        ${String(extra)}`}`)
  if (!cond) ok = false
}

const seed = () => {
  rmSync(root, { recursive: true, force: true })
  mkdirSync(join(root, 'memories'), { recursive: true })
  writeFileSync(coreFile(), '# 核心记忆\n\n<!-- schema: v2 -->\n- [2026-12-01 10:00] 事情｜种子条目。\n', 'utf8')
  writeFileSync(rulesFile(), RULES_SEED, 'utf8')
  writeFileSync(indexFile(), INDEX_SEED, 'utf8')
  mkdirSync(join(root, 'memories', '用户', '口味'), { recursive: true })
  writeFileSync(join(root, 'memories', '用户', '口味.md'), '- [2026-12-02 11:00] 用户｜口味条目带ZZOLD词。\n', 'utf8')
}

console.log('=== R1: path="rules" 预演与落盘 ===')
seed()
{
  const before = read(rulesFile())
  const dry = await call({ action: 'regex-replace', path: 'rules', regex: 'ZZOLD', replacement: 'ZZNEW' })
  check('rules 预演 done=false 未落盘', dry.done === false && read(rulesFile()) === before, JSON.stringify(dry).slice(0, 200))
  check('rules 预演命中 1 处', dry.totalHits === 1 && dry.filesChanged === 1, JSON.stringify({ t: dry.totalHits, f: dry.filesChanged }))
  check('rules 预演 summary 标注特殊文件', dry.detail.includes('rules.md/index.md'), dry.detail?.slice(0, 200))
  const real = await call({ action: 'regex-replace', path: 'rules', regex: 'ZZOLD', replacement: 'ZZNEW', confirm: true })
  check('rules 落盘 done=true', real.done === true && String(real.summary || '').includes('已落盘'), JSON.stringify(real).slice(0, 200))
  const after = read(rulesFile())
  check('rules.md 内容已替换', after.includes('沙盘样本词ZZNEW') && !after.includes('ZZOLD'), after)
  check('schema 头与段落未误伤', after.includes('<!-- schema: v2 -->') && after.includes('【测试守则】'), after)
  // memories 里的同名词不动
  check('memories 树不受影响', read(join(root, 'memories', '用户', '口味.md')).includes('ZZOLD'), '')
}

console.log('=== R2: 别名与 index ===')
seed()
{
  for (const alias of ['规则', 'rules.md', 'rules.MD']) {
    const dry = await call({ action: 'regex-replace', path: alias, regex: 'ZZOLD', replacement: 'ZZNEW' })
    check(`别名 ${alias} 命中 rules`, dry.totalHits === 1 && dry.filesChanged === 1, JSON.stringify({ a: alias, t: dry.totalHits, f: dry.filesChanged }))
  }
  const dryIdx = await call({ action: 'regex-replace', path: 'index', regex: 'ZZOLD', replacement: 'ZZNEW' })
  check('path="index" 命中 index.md', dryIdx.totalHits === 1 && dryIdx.filesChanged === 1, JSON.stringify(dryIdx).slice(0, 200))
  for (const alias of ['索引', 'index.md']) {
    const d = await call({ action: 'regex-replace', path: alias, regex: 'ZZOLD', replacement: 'ZZNEW' })
    check(`index 别名 ${alias} 命中`, d.totalHits === 1 && d.filesChanged === 1, JSON.stringify({ a: alias, t: d.totalHits }))
  }
  // index 真写一例
  const real = await call({ action: 'regex-replace', path: 'index.md', regex: 'ZZOLD', replacement: 'ZZNEW', confirm: true })
  check('index 落盘成功', real.done === true && read(indexFile()).includes('饮食偏好ZZNEW与忌口'), read(indexFile()))
}

console.log('=== R3: memories/ 行为零变化 + 段落全文匹配语义 ===')
seed()
{
  const dry = await call({ action: 'regex-replace', path: '用户/口味', regex: 'ZZOLD', replacement: 'ZZNEW' })
  check('分类路径照常命中（行为零变化）', dry.totalHits === 1 && dry.filesChanged === 1, JSON.stringify(dry).slice(0, 200))
  const dryNone = await call({ action: 'regex-replace', path: '不存在的分类', regex: 'ZZOLD', replacement: 'ZZNEW' })
  check('不存在的分类=0 文件（原语义）', dryNone.totalHits === 0 && dryNone.filesChanged === 0, JSON.stringify(dryNone).slice(0, 160))
  const dryNoPath = await call({ action: 'regex-replace', regex: 'ZZOLD', replacement: 'ZZNEW' })
  check('省略 path=全 memories 树（核心除外）', dryNoPath.totalHits === 1 && dryNoPath.filesChanged === 1 && String(dryNoPath.detail || '').includes('memories/ 分类树'), JSON.stringify(dryNoPath).slice(0, 200))
  // rules 整行都是匹配对象：命中 schema 头注释行也算（无条目头保护）
  const drySchema = await call({ action: 'regex-replace', path: 'rules', regex: '成段说明文字', replacement: '整行匹配样本' })
  check('rules 整行匹配语义（schema 行在扫描范围）', drySchema.totalHits === 1, JSON.stringify(drySchema).slice(0, 200))
  // 核心零接触回归：核心条目里有 ZZOLD 也不会被省略 path 的替换碰
  const real = await call({ action: 'regex-replace', regex: 'ZZOLD', replacement: 'ZZNEW', confirm: true })
  check('核心零接触（写路径不扫 memory.md）', !read(coreFile()).includes('ZZNEW'), read(coreFile()))
}

console.log('=== M1: meta 双关闭符修复 ===')
seed()
{
  // 负例：content 自带 --> → 落盘恰好一个关闭符
  const r1 = await call({ action: 'rules-edit', mode: 'meta', content: '规则文件：成段说明文字非条目。 -->', confirm: true })
  const after1 = read(rulesFile())
  const schemaEnd = after1.indexOf('-->', after1.indexOf('schema: v2')) // 标记行自身的 -->，跳过
  const contractEnd = after1.indexOf('-->', after1.indexOf('规则文件：成段说明文字非条目。'))
  check('content 带 -->：contract 区收尾只有一个 -->，无重复', contractEnd !== -1 && !after1.slice(0, after1.indexOf('\n【测试守则】')).includes('--> -->'), JSON.stringify(after1.slice(0, 300)))
  check('content 带 -->：末行收尾自然（无孤立 --> 行）', !/\n\s*-->\s*\n/.test(after1.slice(0, after1.indexOf('【测试守则】'))), JSON.stringify(after1.slice(0, 300)))
  check('meta 落盘 done=true', r1.done === true, JSON.stringify(r1.detail || r1).slice(0, 160))

  // 正例：content 不带 --> → 同样恰好一个
  seed()
  const r2 = await call({ action: 'rules-edit', mode: 'meta', content: '规则文件：成段说明文字非条目，第二版。', confirm: true })
  const after2 = read(rulesFile())
  check('content 不带 -->：也恰好一个关闭符', !after2.slice(0, after2.indexOf('\n【测试守则】')).includes('--> -->'), JSON.stringify(after2.slice(0, 300)))
  check('第二版契约文字在块内', after2.includes('第二版。 -->'), JSON.stringify(after2.slice(0, 300)))
  check('第二版 done=true', r2.done === true, JSON.stringify(r2.detail || r2).slice(0, 120))

  // 边界：content 只有一个 "-->"（剥净后=空 → 块只剩 schema 标记行 + 空收尾）
  seed()
  const r3 = await call({ action: 'rules-edit', mode: 'meta', content: '-->', confirm: true })
  const after3 = read(rulesFile())
  check('content 只有 -->：不炸、无重复关闭符', r3.done === true && !after3.includes('--> -->'), JSON.stringify(after3.slice(0, 200)))
  check('content 只有 -->：schema 标记行仍在', after3.includes('<!-- schema: v2 -->'), after3.slice(0, 120))

  // 边界：content 带多个尾随 --> 全剥净
  seed()
  const r4 = await call({ action: 'rules-edit', mode: 'meta', content: '规则文件：多关闭符版。 -->\n-->', confirm: true })
  const after4 = read(rulesFile())
  check('多尾随 --> 全剥净、恰好一个', r4.done === true && !after4.slice(0, after4.indexOf('\n【测试守则】')).includes('--> -->'), JSON.stringify(after4.slice(0, 300)))
}

rmSync(sandbox, { recursive: true, force: true })
console.log(ok ? 'REGREPLACE-1229 全部通过' : 'REGREPLACE-1229 有失败')
process.exit(ok ? 0 : 1)
