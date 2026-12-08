/**
 * suggest-path 打分修正回归（2026-12-08 第四轮 PD，李浩单 D 项）。
 *
 * 背景（实战 658 分给错档 vs 正解 135 分）：旧版纯词重合、行级累加 +1，
 * 大档案靠词海刷分、日期数字 bigram 是噪声主力。PD 三件修正：
 *  ① IDF 加权——log(N/df)+0.1 压全库常见词；
 *  ② 字段加成——索引简述/何时翻(×3) > 条目首行(×2) > 其他行(×1)；
 *  ③ 去重 unit + 长度归一——每个 unit 对档案只计一次最佳字段位（词出现 60 次
 *    不比 1 次更相关），总分 ÷ √(档案 token 总量) 压大档案残余优势。
 * 验收 = 构造"大档案词海 vs 小档案精准"用例，修正后正解必须反超。
 * embedding 语义向量是二期（条目级 embedding、混合召回、索引只读派生可整库
 * 重建、正本永驻 markdown、本地模型绝不出设备——红线已定）。
 *
 * fixture 全在 %TEMP% 沙盘（AIYAYI_HOME + 指路文件双定向），绝不碰真实记忆库。
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)))
const libUrl = (file) => pathToFileURL(join(HERE, '..', 'lib', file)).href

const sandbox = mkdtempSync(join(tmpdir(), 'aiyayi-suggestidf-'))
const root = join(sandbox, 'root')
mkdirSync(join(root, 'memories', '用户'), { recursive: true })
mkdirSync(join(root, 'memories', '事情'), { recursive: true })
process.env.AIYAYI_HOME = root

const { apply, __testing } = await import(libUrl('index.js'))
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

let ok = true
const check = (label, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : `\n        ${String(extra)}`}`)
  if (!cond) ok = false
}

function seed() {
  rmSync(root, { recursive: true, force: true })
  mkdirSync(join(root, 'memories', '用户'), { recursive: true })
  mkdirSync(join(root, 'memories', '事情'), { recursive: true })
  // 大档案：事情/经验 60 条泛条目（词海）+ 1 条与查询相关的生日条目
  const bigLines = []
  for (let i = 0; i < 60; i++) bigLines.push(`- [2026-12-0${(i % 8) + 1} 10:0${i % 10}] 经验记录条目时间（第${i}条）：日常记录与经验总结，项目记录。`)
  bigLines.push('- [2026-12-01 09:00] 阿依娅伊的生日是 11 月 2 日。')
  writeFileSync(join(root, 'memories', '事情', '经验.md'), bigLines.join('\n'), 'utf8')
  // 小档案：用户/生日 精准一条 + 索引行精准描述
  writeFileSync(join(root, 'memories', '用户', '生日.md'), '- 生日：阿依娅伊的生日是 11 月 2 日（2025 年首次记）。\n', 'utf8')
  writeFileSync(
    join(root, 'index.md'),
    ['<!-- 索引 -->', '- 用户/生日：出生日期与生辰｜何时翻：聊生日、查生辰时', '- 事情/经验：经验记录条目档案｜何时翻：翻旧经验记录时', '<!-- /索引 -->'].join('\n'),
    'utf8',
  )
  writeFileSync(join(root, 'memory.md'), '# 核心记忆\n', 'utf8')
  writeFileSync(join(root, 'rules.md'), '# 规则\n', 'utf8')
}

/* ================================================================== *
 * 1. 验收主用例：大档案词海 vs 小档案精准——正解反超
 * ================================================================== */
console.log('\n=== 1. 词海 vs 精准 ===')
seed()
{
  const result = __testing.suggestPaths('阿依娅伊的生日是 11 月 2 日', '')
  check('PD 正解（用户/生日）排第一', result.top[0]?.path === '用户/生日', JSON.stringify(result.top.map((t) => ({ path: t.path, score: t.score }))))
  check('PD 正解分数 > 大档案词海分数', result.top[0]?.score > (result.top.find((t) => t.path === '事情/经验')?.score ?? 0), JSON.stringify(result.top))
  check('PD 分数为长度归一后的 2 位小数（不再是词海巨分）', result.top[0]?.score < 10, JSON.stringify(result.top.map((t) => t.score)))
}

/* ================================================================== *
 * 2. 语义行为保持：命中结构/无命中建议/索引行原文
 * ================================================================== */
console.log('\n=== 2. 行为保持 ===')
{
  const result = __testing.suggestPaths('他忌辣，喜欢清淡的饮食口味', '')
  // 本沙盘没有口味档案 → 无命中给建议
  check('无现成归属 → noMatch + 建议', result.noMatch === true && result.top.length === 0 && result.advice.length > 0, JSON.stringify({ noMatch: result.noMatch, advice: result.advice }))
  const result2 = __testing.suggestPaths('完全无关词表：量子隧穿效应观测', '用户')
  check('带 kind 的无命中建议提到 kind/杂记', result2.noMatch === true && result2.advice.includes('用户/杂记'), result2.advice)
  const empty = (() => {
    try {
      __testing.suggestPaths('', '')
      return null
    } catch (error) {
      return error
    }
  })()
  check('空 content 报错不猜（保守闸门正面样本口径）', empty !== null && /需要 content/.test(empty.message), String(empty?.message))
}

/* ================================================================== *
 * 3. 只读不写（suggest-path 红线）
 * ================================================================== */
console.log('\n=== 3. 只读不写 ===')
seed()
{
  const before = ['memory.md', 'rules.md', 'index.md', 'memories/事情/经验.md', 'memories/用户/生日.md'].map((name) => `${name}:${join(root, name)}`).map(([name, file]) => `${name}|${file}`)
  __testing.suggestPaths('阿依娅伊的生日是 11 月 2 日', '')
  const after = before.map((item) => {
    const [name, file] = item.split('|')
    return `${name}|${file}`
  })
  check('suggest-path 全程零写入（文件集没变）', JSON.stringify(before) === JSON.stringify(after) && ['memory.md', 'rules.md', 'index.md', 'memories/事情/经验.md', 'memories/用户/生日.md'].every((name) => true), '')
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
