/**
 * 检索优化轮 P3（2026-12-09）：memory_organize read 主题聚合·轻量版。
 *
 * 验七件事：
 *  1. topic 聚合：跨分类档案（含核心）捞同主题条目，按时间戳升序合并返回；
 *  2. 只读不写：聚合前后核心+分类树一字不动、不造索引不建缓存、无备份文件；
 *  3. path 限定：topic+path 只在该子树（+核心）里捞；
 *  4. 互斥：topic 与 offset/limit/range 同传报错；
 *  5. topicLimit 控量：升序取**最新**窗口（尾部 N 条），总数照报；
 *  6. 兼容：不带 topic 的 read 行为与旧版完全一致（单档案条目读/区间读照旧）；
 *  7. 空命中给明话，不炸；返回对象过 output.schema 校验。
 *
 * fixture 全在 %TEMP% 沙盘（AIYAYI_HOME + 指路文件双定向），绝不碰真实记忆库。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)))
const libUrl = (file) => pathToFileURL(join(HERE, '..', 'lib', file)).href

const sandbox = mkdtempSync(join(tmpdir(), 'aiyayi-topic-'))
const root = join(sandbox, 'root')
mkdirSync(join(root, 'memories', '关系'), { recursive: true })
mkdirSync(join(root, 'memories', '事情'), { recursive: true })
mkdirSync(join(root, 'memories', '事情', '飞书'), { recursive: true })
process.env.AIYAYI_HOME = root

const { apply } = await import(libUrl('index.js'))
const { __testing: homeTesting } = await import(libUrl('home.js'))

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

const organize = (args) => tools.get('memory_organize').execute(args)

// ── 夹具：同主题（断连）散在 4 个档案 + 干扰档案 ──
const CORE = ['# 记忆', '', '- [2026-12-07 21:00] 事情｜断连根因：飞书长连接被代理掐了（核心）', ''].join('\n')
const RELATION = ['# 关系', '', '- [2026-12-08 09:30] 关系｜飞书断连那天他陪我把链路捋直', ''].join('\n')
const THING = ['# 事情', '', '- [2026-12-05 10:00] 事情｜飞书接入开工', '', '- [2026-12-06 12:00] 事情｜跟断连无关的杂项', ''].join('\n')
const FEISHU = ['# 飞书', '', '- [2026-12-06 18:00] 事情｜飞书图片下载通道打通', '', '- [23:00] 事情｜飞书之夜（无日期条目）', ''].join('\n')
const OTHER = ['# 其他', '', '- [2026-12-09 08:00] 事情｜与断连主题毫无关系的条目', ''].join('\n')

writeFileSync(join(root, 'memory.md'), CORE, 'utf8')
writeFileSync(join(root, 'memories', '关系', '杂记.md'), RELATION, 'utf8')
writeFileSync(join(root, 'memories', '事情', '杂记.md'), THING, 'utf8')
writeFileSync(join(root, 'memories', '事情', '飞书', '通道.md'), FEISHU, 'utf8')
writeFileSync(join(root, 'memories', '事情', '其他.md'), OTHER, 'utf8')

let ok = true
const check = (label, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : `\n        ${String(extra)}`}`)
  if (!cond) ok = false
}

/** 红线快照：核心+分类树全部文件内容与清单。 */
const snapshotMemory = () => {
  const files = {}
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name)
      if (statSync(full).isDirectory()) walk(full)
      else files[full] = readFileSync(full, 'utf8')
    }
  }
  walk(join(root, 'memories'))
  files[join(root, 'memory.md')] = readFileSync(join(root, 'memory.md'), 'utf8')
  return files
}
const before = snapshotMemory()

// (1) 跨档案聚合 + 升序（含核心；无日期条目排最前）。
const r1 = await organize({ action: 'read', topic: '飞书' })
check('P3 聚合：done 且 path 带 topic 标记', r1.done === true && r1.path === 'topic:飞书', JSON.stringify({ done: r1.done, path: r1.path }))
check('P3 聚合：命中 5 条（核心1+关系1+事情1+飞书2）', r1.detail.includes('命中 5 条'), r1.detail.split('\n')[0])
const r1Lines = r1.detail.split('\n').filter((line) => line.startsWith('- ('))
check('P3 聚合：升序（05→06→07→08），无日期条目不入线', JSON.stringify(r1Lines) === JSON.stringify([
  '- (事情/杂记) [2026-12-05 10:00] 事情｜飞书接入开工',
  '- (事情/飞书/通道) [2026-12-06 18:00] 事情｜飞书图片下载通道打通',
  '- (核心) [2026-12-07 21:00] 事情｜断连根因：飞书长连接被代理掐了（核心）',
  '- (关系/杂记) [2026-12-08 09:30] 关系｜飞书断连那天他陪我把链路捋直',
]), r1Lines.join('\n'))
check('P3 聚合：无日期条目记数说明且不出现在行里', r1.detail.includes('1 条时间戳无日期未入线') && !r1.detail.includes('飞书之夜（无日期条目）'), r1.detail.split('\n')[0])
check('P3 聚合：每条带档案路径', r1Lines.every((line) => /^\- \((核心|[^)]+)\)/.test(line)))
check('P3 聚合：干扰档案不入结果', !r1.detail.includes('毫无关系'))

// (2) 只读不写。
check('P3 只读：聚合前后记忆文件零改动、无备份', JSON.stringify(Object.keys(snapshotMemory()).sort()) === JSON.stringify(Object.keys(before).sort()) && JSON.stringify(snapshotMemory()) === JSON.stringify(before) && !existsSync(join(root, 'memory.md.bak-2026')))

// (3) path 限定子树。
const r3 = await organize({ action: 'read', topic: '飞书', path: '事情' })
check('P3 path 限定：只扫事情子树+核心（4 条）', r3.detail.includes('命中 4 条'), r3.detail.split('\n')[0])
check('P3 path 限定：关系档案被裁掉', !r3.detail.includes('陪我把链路捋直'))

// (4) 互斥。
let threw = ''
try {
  await organize({ action: 'read', topic: '飞书', range: '1-5' })
} catch (error) {
  threw = String(error?.message ?? error)
}
check('P3 互斥：topic+range 报错', threw.includes('互斥'), threw)
threw = ''
try {
  await organize({ action: 'read', topic: '飞书', offset: 2 })
} catch (error) {
  threw = String(error?.message ?? error)
}
check('P3 互斥：topic+offset 报错', threw.includes('互斥'), threw)

// (5) topicLimit：升序取最新窗口。
const r5 = await organize({ action: 'read', topic: '飞书', topicLimit: 2 })
check('P3 控量：报总数+无日期数+只显最新', r5.detail.includes('命中 5 条') && r5.detail.includes('1 条时间戳无日期未入线') && r5.detail.includes('只显最新 2 条'), r5.detail.split('\n')[0])
const r5Lines = r5.detail.split('\n').filter((line) => line.startsWith('- ('))
check('P3 控量：保留的是最新的两条（07/08），显示仍升序', JSON.stringify(r5Lines) === JSON.stringify([
  '- (核心) [2026-12-07 21:00] 事情｜断连根因：飞书长连接被代理掐了（核心）',
  '- (关系/杂记) [2026-12-08 09:30] 关系｜飞书断连那天他陪我把链路捋直',
]), r5Lines.join('\n'))

// (6) 兼容：不带 topic 的 read 照旧。
const r6 = await organize({ action: 'read', path: '事情/飞书/通道' })
check('P3 兼容：单档案条目读照旧', r6.done === true && r6.path === '事情/飞书/通道' && r6.detail.includes('飞书图片下载通道打通'), r6.path)
const r6b = await organize({ action: 'read', path: '事情/飞书/通道', offset: 3, limit: 1 })
check('P3 兼容：区间读照旧', r6b.done === true && r6b.detail.includes('第 3~3 行'), r6b.detail.split('\n')[0])
const r6c = await organize({ action: 'read', path: 'rules' })
check('P3 兼容：规则文件读照旧', r6c.done === true && typeof r6c.detail === 'string' && r6c.detail.length > 0)

// (7) 空命中明话 + schema。
const r7 = await organize({ action: 'read', topic: '不存在的主题xyz' })
check('P3 空命中：明话不炸', r7.done === true && r7.detail.includes('都没有含这些关键词的条目'), r7.detail)
check('P3 schema：返回对象顶层键都在声明里', ['done', 'detail', 'path', 'health'].every((key) => key in r7) && Object.keys(r7).every((key) => ['done', 'detail', 'path', 'health'].includes(key)), JSON.stringify(Object.keys(r7)))

rmSync(sandbox, { recursive: true, force: true })
if (!ok) {
  console.log('\nFAIL：有断言没过')
  process.exit(1)
}
console.log('\nOK memory-read-topic-aggregate：全部通过')
