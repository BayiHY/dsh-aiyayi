/**
 * edit/forget 写前预览闸门回归（2026-12-12）。
 *
 * 真坑复盘：① edit line=106 实为另一条旧记忆，整条被覆盖；
 * ② edit match 命中条目开头，整条长记忆被覆盖成那一句。
 * 根因=写前看不到"即将被整条替换/删除的到底是哪条、原文全文"。
 *
 * 本文件钉住：
 *  1. 单条 edit / forget / 批量 edit 默认只预览、磁盘字节不变；
 *  2. 预览含整条原文全文 + 文件 + 行号 + 时间戳 + SHA256 前缀 + bytesDelta；
 *  3. confirm:true 才落盘，且落笔回执同样带全文回显；
 *  4. 撞多条 / 失配的既有行为不变（一条不动，仍列候选）。
 *
 * fixture 全在 %TEMP% 沙盘（AIYAYI_HOME + 指路文件双定向），绝不碰真实记忆库。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)))
const libUrl = (file) => pathToFileURL(join(HERE, '..', 'lib', file)).href

const sandbox = mkdtempSync(join(tmpdir(), 'aiyayi-write-preview-'))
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

const CATEGORY = join(root, 'memories', '事情', '杂记.md')
const OLD_LINE = '- [2026-12-07 09:24] 关系｜这天我们聊到了重要的事：当场做，不挑时机，抱一下不过脑子。'
const OTHER_LINE = '- [2026-12-03 14:18] 关系｜另一条旧记忆，用来证明 line 定位最容易看走眼。'
const base = () => ['# 杂记', '', OTHER_LINE, OLD_LINE, ''].join('\n')
const seed = () => writeFileSync(CATEGORY, base(), 'utf8')
const readTarget = () => readFileSync(CATEGORY, 'utf8')

let ok = true
const check = (label, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : `\n        ${String(extra)}`}`)
  if (!cond) ok = false
}

// 宿主 additionalProperties:false——preview 字段必须在 output.schema 声明，否则预览回执会被拒。
const toolDef = tools.get('memory_organize')
const outputSchema = toolDef.schema?.output?.schema ?? toolDef.output?.schema
check('output.schema 声明 preview 布尔字段', outputSchema?.properties?.preview?.type === 'boolean' && outputSchema?.additionalProperties === false, JSON.stringify(outputSchema?.properties?.preview))

// ── 1. edit 单条：line 定位不带 confirm → 只预览 ──
seed()
const previewEdit = await organize({ action: 'edit', path: '事情/杂记', line: 4, content: '改成新正文' })
check('edit line 不带 confirm：done:false + preview:true', previewEdit.done === false && previewEdit.preview === true, JSON.stringify(previewEdit).slice(0, 160))
check('edit line 不带 confirm：磁盘一字未动', readTarget() === base(), readTarget())
check('预览含整条原文全文 + 行号 + 时间戳 + SHA + bytesDelta',
  previewEdit.detail.includes(OLD_LINE) &&
  previewEdit.detail.includes('第 4 行') &&
  previewEdit.detail.includes('2026-12-07 09:24') &&
  /SHA256 前缀：[0-9a-f]{12}/.test(previewEdit.detail) &&
  previewEdit.detail.includes('bytesDelta：'),
  previewEdit.detail)
check('预览明确"本次一个字节都没动 / confirm:true"', previewEdit.detail.includes('本次一个字节都没动') && previewEdit.detail.includes('confirm:true'), previewEdit.detail.split('\n')[0])

// ── 2. 带 confirm:true 才落盘 ──
const confirmedEdit = await organize({ action: 'edit', path: '事情/杂记', line: 4, content: '改成新正文', confirm: true })
check('edit 带 confirm:true：done:true 且落盘', confirmedEdit.done === true && readTarget().includes('改成新正文') && !readTarget().includes(OLD_LINE), confirmedEdit.detail.slice(0, 120))
check('落笔回执同样回显整条原文全文 + SHA', confirmedEdit.detail.includes(OLD_LINE) && /SHA256 前缀：[0-9a-f]{12}/.test(confirmedEdit.detail), confirmedEdit.detail.slice(0, 200))

// ── 3. forget 不带 confirm → 只预览；带 confirm → 真删 ──
seed()
const previewForget = await organize({ action: 'forget', path: '事情/杂记', line: 4 })
check('forget 不带 confirm：只预览、磁盘未动', previewForget.done === false && previewForget.preview === true && readTarget() === base(), previewForget.detail.slice(0, 120))
check('forget 预览含整条原文全文 + 行号 + 时间戳 + SHA', previewForget.detail.includes(OLD_LINE) && previewForget.detail.includes('第 4 行') && previewForget.detail.includes('2026-12-07 09:24') && /SHA256 前缀：[0-9a-f]{12}/.test(previewForget.detail), previewForget.detail)
const confirmedForget = await organize({ action: 'forget', path: '事情/杂记', line: 4, confirm: true })
check('forget 带 confirm:true：删掉且只删那一条', confirmedForget.done === true && !readTarget().includes(OLD_LINE) && readTarget().includes(OTHER_LINE), confirmedForget.detail.slice(0, 120))

// ── 4. 批量 edit 也过闸 ──
seed()
writeFileSync(CATEGORY, ['# 杂记', '', OLD_LINE, OTHER_LINE, ''].join('\n'), 'utf8')
const batchBefore = readTarget()
const previewBatch = await organize({ action: 'edit', path: '事情/杂记', matches: ['09:24]', '14:18]'], content: '批量新正文' })
check('批量 edit 不带 confirm：只预览、磁盘未动', previewBatch.done === false && previewBatch.preview === true && readTarget() === batchBefore, previewBatch.detail.slice(0, 160))
check('批量预览逐条带原文全文 + SHA', previewBatch.detail.includes(OLD_LINE) && previewBatch.detail.includes(OTHER_LINE) && (previewBatch.detail.match(/SHA256 前缀：/g) ?? []).length === 2, previewBatch.detail)
const confirmedBatch = await organize({ action: 'edit', path: '事情/杂记', matches: ['09:24]', '14:18]'], content: '批量新正文', confirm: true })
check('批量 edit 带 confirm:true：两条都落笔', confirmedBatch.done === true && confirmedBatch.detail.includes('2/2') && readTarget().split('批量新正文').length - 1 === 2, confirmedBatch.detail.slice(0, 160))

// ── 5. 撞多条 / 失配既有行为不被破坏 ──
writeFileSync(CATEGORY, ['- [2026-12-08 00:50] 继续', '- [2026-12-08 00:52] 继续', ''].join('\n'), 'utf8')
const ambiguous = await organize({ action: 'edit', path: '事情/杂记', match: '继续', content: '改掉', confirm: true })
check('撞多条：仍中止列候选，不进预览闸', ambiguous.done === false && /命中 2 条/.test(ambiguous.detail) && !ambiguous.preview, ambiguous.detail.slice(0, 120))
const missed = await organize({ action: 'forget', path: '事情/杂记', match: '不存在的片段xyz', confirm: true })
check('失配：仍返回没找到，不误报预览', missed.done === false && /没找到/.test(missed.detail) && !missed.preview, missed.detail.slice(0, 120))

rmSync(sandbox, { recursive: true, force: true })
if (!ok) {
  console.log('\nFAIL：有断言没过')
  process.exit(1)
}
console.log('\nOK memory-write-preview-gate：全部通过')
