/**
 * graft 疑似已抢救反查降级回归（2026-12-08 第四轮 PB，李浩单 B 项）。
 *
 * 背景（12-08 实战教训）：一轮 11 对 graft 提议 11 对全假阳性——身段早已被改写
 * 抢救进正档，graft 只按时间戳/同档案配对不查正档，导致重复接骨提议。
 * PB 反查：出配对提议前，用身段特征词（词级 token ≥2 字、剔时间戳形状、含子串
 * 包容）对正档（核心 + memories 树）做模糊反查；命中（≥3 词且覆盖率 ≥0.6）→
 * 该对降级标"疑似已抢救"单列一节（报正档命中位置/时间戳/摘要/覆盖度），
 * 不再进正常提议。graft 保持零写入。
 *
 * fixture 全在 %TEMP% 沙盘（AIYAYI_HOME + 指路文件双定向），绝不碰真实记忆库。
 */
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)))
const libUrl = (file) => pathToFileURL(join(HERE, '..', 'lib', file)).href

const sandbox = mkdtempSync(join(tmpdir(), 'aiyayi-graftrescue-'))
const root = join(sandbox, 'root')
mkdirSync(join(root, 'memories', '事情'), { recursive: true })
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

const target = () => join(root, 'memories', '事情', '经验.md')

function seed(rescued) {
  rmSync(root, { recursive: true, force: true })
  mkdirSync(join(root, 'memories', '事情'), { recursive: true })
  // 三文件先落模板（graft 全文件对账要用）
  for (const name of ['memory.md', 'rules.md', 'index.md']) writeFileSync(join(root, name), `# ${name}\n`, 'utf8')
  const entryLine = rescued
    ? '- [2026-12-08 01:00] 抢救后的完整条目：接骨样本的完整正文段，这里有断掉的身体内容，关键数据 12 个文件全过校验，已回填并改写。'
    : '- [2026-12-08 01:00] 另一条完整条目，跟接骨样本毫无关系。'
  writeFileSync(target(), ['- [2026-12-08 00:50] 接骨样本收口，给你交总账（详见 docs/接骨样本.md）：', entryLine].join('\n'), 'utf8')
  // .bak：bare 头 + 同日同档案带同 docs 引用的完整身段（三重打分必中）
  writeFileSync(`${target()}.bak-20261208-003000`, [
    '- [2026-12-08 00:45] 接骨样本收口，给你交总账（详见 docs/接骨样本.md）：',
    '- [2026-12-08 00:47] 接骨样本的完整正文段：这里有断掉的身体内容，包含关键数据 12 个文件全过校验（详见 docs/接骨样本.md）。',
  ].join('\n'), 'utf8')
  mkdirSync(join(root, 'docs'), { recursive: true })
  writeFileSync(join(root, 'docs', '接骨样本.md'), 'x', 'utf8')
}

/* ================================================================== *
 * 1. 已抢救（正档有改写近亲）→ 降级不进提议
 * ================================================================== */
console.log('\n=== 1. 已抢救 → 降级 ===')
seed(true)
{
  const allBefore = readFileSync(target(), 'utf8') + readFileSync(join(root, 'memory.md'), 'utf8') + readFileSync(join(root, 'rules.md'), 'utf8') + readFileSync(join(root, 'index.md'), 'utf8')
  const result = await call({ action: 'graft', path: '事情/经验' })
  check('PB 已抢救 → proposals=0、suspectedRescued=1', result.proposals.length === 0 && result.suspectedRescued.length === 1, JSON.stringify({ p: result.proposals.length, s: result.suspectedRescued.length }))
  const hit = result.suspectedRescued[0]?.rescuedHit
  check('PB 降级对报正档命中（where/line/time/head/coverage）', hit?.where === '事情/经验' && hit?.line === 2 && hit?.time === '2026-12-08 01:00' && typeof hit?.coverage === 'number' && hit.coverage >= 0.6, JSON.stringify(hit))
  check('PB detail 有降级节并报正档命中行', result.detail.includes('疑似已抢救降级') && result.detail.includes('事情/经验 第 2 行') && result.detail.includes('抢救后的完整条目'), result.detail.slice(0, 500))
  check('PB graft 仍零写入', readFileSync(target(), 'utf8') + readFileSync(join(root, 'memory.md'), 'utf8') + readFileSync(join(root, 'rules.md'), 'utf8') + readFileSync(join(root, 'index.md'), 'utf8') === allBefore)
}

/* ================================================================== *
 * 2. 未抢救（正档无近亲）→ 正常提议不误降
 * ================================================================== */
console.log('\n=== 2. 未抢救 → 正常提议 ===')
seed(false)
{
  const result = await call({ action: 'graft', path: '事情/经验' })
  check('PB 未抢救 → proposals=1、suspectedRescued=0（不误降）', result.proposals.length === 1 && result.suspectedRescued.length === 0, JSON.stringify({ p: result.proposals.length, s: result.suspectedRescued.length }))
  check('PB 正常提议仍带三重打分与置信度', result.proposals[0]?.score >= 4 && ['高', '中', '低'].includes(result.proposals[0]?.confidence), JSON.stringify(result.proposals[0]?.reasons))
  check('PB detail 无降级节', !result.detail.includes('疑似已抢救降级'), result.detail.slice(0, 200))
}

/* ================================================================== *
 * 3. 核心（memory.md）也在反查面
 * ================================================================== */
console.log('\n=== 3. 核心档案反查 ===')
seed(true)
{
  // 把抢救近亲挪进核心，分类档案里那条换掉——反查面应覆盖核心
  const coreRaw = readFileSync(join(root, 'memory.md'), 'utf8')
  writeFileSync(join(root, 'memory.md'), `${coreRaw}- [2026-12-08 01:00] 抢救后的完整条目：接骨样本的完整正文段，这里有断掉的身体内容，关键数据 12 个文件全过校验，已回填并改写。\n`, 'utf8')
  writeFileSync(target(), [
    '- [2026-12-08 00:50] 接骨样本收口，给你交总账（详见 docs/接骨样本.md）：',
    '- [2026-12-08 01:10] 无关条目占位。',
  ].join('\n'), 'utf8')
  const result = await call({ action: 'graft', path: '事情/经验' })
  const hit = result.suspectedRescued[0]?.rescuedHit
  check('PB 核心命中也降级', result.proposals.length === 0 && hit?.where === '核心' && hit?.line === 2, JSON.stringify(hit))
}

/* ================================================================== *
 * 4. 收尾
 * ================================================================== */
console.log('\n=== 4. 收尾 ===')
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
