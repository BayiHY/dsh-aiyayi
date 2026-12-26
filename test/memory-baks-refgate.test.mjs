/**
 * baks prune 语义引用闸回归（2026-12-08 第四轮 PA，李浩单 A 项）。
 *
 * 背景（2026-12-07 实战教训）：rules.md 70 份精简底档差点被 prune 清掉，其中一份
 * 正被 rules.md 精简记录文本引用——当时靠 git 提交 64c03ff 留档后才敢清，闸不该
 * 靠人肉。PA 闸：prune 删每份备份前扫记忆根全部文本文档，找两种字面引用形态
 * （备份全名 / 目标名.bak- 去戳短形），命中即拦；override:true 强制放行并留痕；
 * 只引 git 提交号不算命中。短形引用无法定位具体哪份 → 同目标旧份一并拦（防丢优先）。
 *
 * fixture 全在 %TEMP% 沙盘（AIYAYI_HOME + 指路文件双定向），绝不碰真实记忆库。
 */
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)))
const libUrl = (file) => pathToFileURL(join(HERE, '..', 'lib', file)).href

const sandbox = mkdtempSync(join(tmpdir(), 'aiyayi-bakref-'))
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

const target = (name) => join(root, name)
const exists = (name) => existsSync(target(name))

function seed() {
  rmSync(root, { recursive: true, force: true })
  mkdirSync(join(root, 'memories'), { recursive: true })
  // 同目标三份备份：最新 kept、次新被全名引用、最老没被直接引用（但短形引用会拦它）
  writeFileSync(target('rules.md'), '# 规则\n\n【精简记录】次新底档 rules.md.bak-20261207-120000 保留在外部仓。\n\n【正常规则】内容。\n', 'utf8')
  writeFileSync(target('rules.md.bak-20261207-130000'), 'newest-kept', 'utf8')
  writeFileSync(target('rules.md.bak-20261207-120000'), 'referenced-old', 'utf8')
  writeFileSync(target('rules.md.bak-20261207-110000'), 'unreferenced-old', 'utf8')
  writeFileSync(join(root, 'memories', '日记.md'), '- 那次精简的 rules.md.bak- 短形引用要留。\n', 'utf8')
  // 三文件先落底（引用闸扫描面要读它们）
  writeFileSync(target('memory.md'), '# 核心记忆\n', 'utf8')
  writeFileSync(target('index.md'), '<!-- 索引 -->\n<!-- /索引 -->\n', 'utf8')
}

/* ================================================================== *
 * 1. 闸本体：全名引用拦 + 短形引用拦同目标旧份
 * ================================================================== */
console.log('\n=== 1. 语义引用拦截 ===')
seed()
{
  const result = await call({ action: 'baks', prune: true })
  check('闸拦下 2 份（120000 全名引用 + 110000 短形连坐），0 份被删', result.pruned === 0 && result.blockedBaks.length === 2, JSON.stringify({ pruned: result.pruned, blocked: result.blockedBaks?.map((b) => b.name) }))
  check('三份备份一个都没动', exists('rules.md.bak-20261207-130000') && exists('rules.md.bak-20261207-120000') && exists('rules.md.bak-20261207-110000'))
  check('拦截报告列出 文件:行号 + 原文行', result.detail.includes('rules.md:3') && result.detail.includes('日记.md:1') && result.detail.includes('精简记录'), result.detail.slice(0, 400))
  check('短形引用标注"同目标旧份一并拦下"', result.detail.includes('同目标旧份一并拦下'), '')
  check('blockedBaks 带 refs 结构（file/line/text/via）', result.blockedBaks.every((b) => Array.isArray(b.refs) && b.refs.every((r) => typeof r.file === 'string' && Number.isInteger(r.line) && typeof r.text === 'string' && ['full', 'short'].includes(r.via))), JSON.stringify(result.blockedBaks))
  const viaFull = result.blockedBaks.find((b) => b.name === 'rules.md.bak-20261207-120000')
  const viaShort = result.blockedBaks.find((b) => b.name === 'rules.md.bak-20261207-110000')
  check('120000 命中形态=full（全名）', viaFull?.refs.some((r) => r.via === 'full') === true, JSON.stringify(viaFull))
  // refs[].file 是相对记忆根的真实路径，Windows 上是 memories\日记.md；归一分隔符做跨平台断言
  const norm = (p) => String(p ?? '').replace(/\\/g, '/')
  check('110000 命中形态=short（短形连坐；全名行没误归它——只有日记.md:1 一处）', viaShort?.refs.every((r) => r.via === 'short') === true && viaShort.refs.length === 1 && norm(viaShort.refs[0].file) === 'memories/日记.md' && viaShort.refs[0].line === 1, JSON.stringify(viaShort))
}

/* ================================================================== *
 * 2. override 放行 + 留痕
 * ================================================================== */
console.log('\n=== 2. override 放行 ===')
{
  const result = await call({ action: 'baks', prune: true, override: true })
  check('override 后 2 份被引用底档强制清掉', result.pruned === 2 && result.overriddenBaks?.length === 2, JSON.stringify({ pruned: result.pruned, overridden: result.overriddenBaks }))
  check('被拦的两份确实从盘上删了', !exists('rules.md.bak-20261207-120000') && !exists('rules.md.bak-20261207-110000'))
  check('报告留痕 override（引用还在、指向已删文件的提醒）', result.detail.includes('override 放行留痕') && result.detail.includes('尽快 edit 改指路'), result.detail.slice(-400))
  check('最新一份（kept）不受 override 影响、仍在', exists('rules.md.bak-20261207-130000'))
}

/* ================================================================== *
 * 3. 只引 git 提交号不算命中（闸保护字面引用，不保护模糊历史）
 * ================================================================== */
console.log('\n=== 3. git 提交号不拦 ===')
{
  writeFileSync(target('index.md'), '<!-- 旧底档见 git 64c03ff，不在本机留文件 -->\n', 'utf8')
  writeFileSync(target('index.md.bak-20261205-111111'), 'newer', 'utf8')
  writeFileSync(target('index.md.bak-20261204-100000'), 'older', 'utf8')
  const result = await call({ action: 'baks', prune: true })
  check('只引 git 提交号 → 正常轮换（删次新 1 份），0 拦截', result.pruned === 1 && result.blockedBaks.length === 0, JSON.stringify({ pruned: result.pruned, blocked: result.blockedBaks }))
  check('删的是次新、留的是最新', !exists('index.md.bak-20261204-100000') && exists('index.md.bak-20261205-111111'))
}

/* ================================================================== *
 * 4. 无引用 + 无短形 → 纯轮换不拦（回归原有行为）
 * ================================================================== */
console.log('\n=== 4. 无引用纯轮换 ===')
{
  writeFileSync(join(root, 'memories', '杂记.md'), '- 与备份无关的普通条目。\n', 'utf8')
  writeFileSync(target('index.md.bak-20261206-150000'), 'n2', 'utf8')
  const result = await call({ action: 'baks', prune: true })
  check('无引用 → 照常删旧份、不拦', result.pruned >= 1 && result.blockedBaks.length === 0, JSON.stringify({ pruned: result.pruned, blocked: result.blockedBaks }))
  check('kept 永远是每组最新一份', exists('index.md.bak-20261206-150000'))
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
