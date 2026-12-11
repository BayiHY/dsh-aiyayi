/**
 * index-check 大小写不敏感匹配回归（1.30.10）。
 *
 * 实战 bug：索引行 `事情/DSH插件：…子档案（our-free-model…）`（大写 DSH），
 * 档案实际在 `memories/事情/dsh插件/our-free-model.md`（小写 dsh），
 * 大小写精确匹配导致父级行找不到、our-free-model 被误报孤儿。
 *
 * 钉四件事：
 *  1) 大小写变体的父级行被认出 → designMention，不算孤儿；
 *  2) 输出保留原始大小写（parentPath 用索引行原文，path 用档案真实路径）；
 *  3) 完全未提及的档案仍是孤儿（回归钉：大小写不敏感不放过真空档案）；
 *  4) 既有 designMention 精确匹配行为不回退。
 *
 * fixture 全在 %TEMP% 沙盘（AIYAYI_HOME + 指路文件双定向），绝不碰真实记忆库。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)))
const libUrl = (file) => pathToFileURL(join(HERE, '..', 'lib', file)).href

const sandbox = mkdtempSync(join(tmpdir(), 'aiyayi-indexcase-'))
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
  effect(fn) { fn(); return () => {} },
  tools: { register(def) { tools.set(def.name, def); return () => {} } },
  systemPrompt: { section() { return () => {} } },
})

const call = (args) => tools.get('memory_organize').execute(args)
let ok = true
const check = (label, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : `\n        ${String(extra)}`}`)
  if (!cond) ok = false
}
const indexFile_ = () => join(root, 'index.md')
const memFile = (rel) => join(root, 'memories', ...rel.split('/')) + '.md'

function seed() {
  rmSync(root, { recursive: true, force: true })
  mkdirSync(join(root, 'memories', '事情', 'dsh插件'), { recursive: true })
  mkdirSync(join(root, 'memories', '事情', '其他'), { recursive: true })
  writeFileSync(memFile('事情/dsh插件/our-free-model'), '- OFM 升级实录。', 'utf8')
  writeFileSync(memFile('事情/其他/真空档案'), '- 无人认领。', 'utf8')
  writeFileSync(indexFile_(), [
    '<!-- schema: v2 -->',
    '',
    '<!-- 索引 -->',
    '- 事情/DSH插件：memory_location 类问题 + 子档案（our-free-model=OFM 插件升级与机制实录）｜何时翻：OFM 时',
    '<!-- /索引 -->',
    '',
  ].join('\n'), 'utf8')
}

console.log('\n=== 1. 大小写变体的父档提及 ===')
seed()
{
  const r = await call({ action: 'index-check' })
  check('大小写变体的档案进 designMention（不算孤儿）', r.designMention.some((m) => m.path === '事情/dsh插件/our-free-model'), JSON.stringify(r.designMention))
  check('our-free-model 不在孤儿档', !r.orphans.includes('事情/dsh插件/our-free-model'), JSON.stringify(r.orphans))
  check('parentPath 保留索引原文大小写', r.designMention.find((m) => m.path === '事情/dsh插件/our-free-model')?.parentPath === '事情/DSH插件', JSON.stringify(r.designMention))
  check('path 保留档案真实大小写', r.designMention.find((m) => m.path === '事情/dsh插件/our-free-model')?.path === '事情/dsh插件/our-free-model')
  check('真空档案仍报孤儿', r.orphans.includes('事情/其他/真空档案'), JSON.stringify(r.orphans))
  check('detail 有设计性省略说明', r.detail.includes('设计性省略') && r.detail.includes('不算孤儿'))
}

console.log('\n=== 2. 精确匹配回归钉 ===')
{
  // 索引路径大小写与档案一致时，旧口径照旧（designMention 或精确命中）
  writeFileSync(indexFile_(), readFileSync(indexFile_(), 'utf8').replace('- 事情/DSH插件：', '- 事情/dsh插件：'))
  const r = await call({ action: 'index-check' })
  check('精确父档行仍识别 designMention', r.designMention.some((m) => m.path === '事情/dsh插件/our-free-model'), JSON.stringify(r.designMention))
  check('真空档案仍是孤儿', r.orphans.includes('事情/其他/真空档案'), JSON.stringify(r.orphans))
}

console.log('\n=== 3. 收尾 ===')
check('沙盘之外的真实记忆库没有被指向', coreFile().startsWith(resolve(sandbox)), coreFile())
process.on('exit', () => { try { rmSync(sandbox, { recursive: true, force: true }) } catch {} })
console.log(`\n${ok ? 'ALL PASS' : 'SOME FAILED'}`)
process.exit(ok ? 0 : 1)
