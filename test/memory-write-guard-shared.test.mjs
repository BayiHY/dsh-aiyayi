/**
 * 写动词跨调用并发保护沙盘回归（1.34.5）：
 * 进程内基线 Map——read/预览记"最近一次读到的 SHA256"，写前校验：
 * 有基线且盘上 SHA≠基线 → 拒绝（报当前 SHA+重读指引）；
 * 无基线（本进程没读过）→ 放行（兼容 mem_sync 外部批量变更）。
 *
 * 钉三场景：
 *  ① read 后外部改 → confirm 写被拒、文件保持外部内容；
 *  ② 无基线（没读过）→ 写放行（外部变更场景不受影响）；
 *  ③ 预览更新基线 → 预览后外部改 → confirm 被拒；重 read 刷新基线 → 写放行。
 * 附加钉：本进程自己写后基线自动刷新（连续编辑不受自己拦）、
 * forget/move 同守卫、守卫放行路径不冤枉（read→写期间无人动 → 照常落笔）。
 *
 * fixture 全在 %TEMP% 沙盘（AIYAYI_HOME 双定向），真实记忆库零改动。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)))
const libUrl = (file) => pathToFileURL(join(HERE, '..', 'lib', file)).href

const sandbox = mkdtempSync(join(tmpdir(), 'aiyayi-guard-'))
const root = join(sandbox, 'root')
mkdirSync(join(root, 'memories', '事情'), { recursive: true })
process.env.AIYAYI_HOME = root

const { apply, __testing } = await import(libUrl('index.js'))
const { __testing: homeTesting } = await import(libUrl('home.js'))
homeTesting.setPointerPath(join(sandbox, 'pointer', 'location.json'))
mkdirSync(join(sandbox, 'pointer'), { recursive: true })
homeTesting.pointerCacheReset()
homeTesting.setOverride(undefined)

let ok = true
let passed = 0
const check = (label, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : `\n        ${String(extra)}`}`)
  if (cond) passed += 1
  if (!cond) ok = false
}

const tools = new Map()
apply({
  effect(fn) { fn(); return () => {} },
  tools: { register(def) { tools.set(def.name, def); return () => {} } },
  systemPrompt: { section() { return () => {} } },
})
const organize = tools.get('memory_organize')
const run = (args) => organize.execute(args)

const CAT = join(root, 'memories', '事情', '杂记.md')
const CAT2 = join(root, 'memories', '事情', '杂记二.md')
const writeCat = (file = CAT) => writeFileSync(file, [
  '# 杂记',
  '',
  '- [2026-12-01 08:00] 事情｜要被编辑的条目甲。',
  '- [2026-12-02 08:00] 事情｜要被编辑的条目乙。',
  '',
].join('\n'), 'utf8')

/* ---------------- 场景①：read 后外部改 → 写被拒 ---------------- */
{
  writeCat()
  __testing.clearSharedBaseline()
  await run({ action: 'read', path: '事情/杂记' })
  check('①前置：read 已记基线', __testing.hasSharedBaseline(CAT))
  // 外部（另一会话/设备）改文件
  writeFileSync(CAT, readFileSync(CAT, 'utf8').replace('条目甲。', '条目甲（外部改的）。'), 'utf8')
  const external = readFileSync(CAT, 'utf8')
  let threw = null
  try { await run({ action: 'edit', confirm: true, match: '条目乙', content: '新正文乙。' }) } catch (e) { threw = e }
  check('①读后外部改：confirm 写被拒（抛错）', threw !== null, threw?.message)
  check('①报错带当前盘上 SHA 与重读指引', threw?.message?.includes('当前盘上 SHA=') && threw?.message?.includes('重新 read'), threw?.message)
  check('①外部内容原样保留（零覆盖）', readFileSync(CAT, 'utf8') === external)
}

/* ---------------- 场景②：无基线 → 写放行 ---------------- */
{
  writeCat(CAT2)
  __testing.clearSharedBaseline()
  check('②前置：无基线', !__testing.hasSharedBaseline(CAT2))
  const r = await run({ action: 'edit', confirm: true, path: '事情/杂记二', match: '条目甲', content: '没读过也照常改（外部批量变更场景）。' })
  check('②无基线放行：写成功', r.done === true, r.detail)
  check('②无基线放行：盘上生效', readFileSync(CAT2, 'utf8').includes('没读过也照常改'))
}

/* ---------------- 场景③：预览记基线 → 外部改 → confirm 拒；重 read 后放行 ---------------- */
{
  // 场景隔离：CAT2 换成独有内容，防止"条目乙"跨档案撞多条走候选路径
  writeFileSync(CAT2, '# 杂记二\n\n- [2026-12-05 08:00] 事情｜杂记二独有条目。\n\n', 'utf8')
  writeCat()
  __testing.clearSharedBaseline()
  // 预览（confirm 缺省）也应记基线
  const preview = await run({ action: 'edit', match: '条目乙', content: '新正文乙。' })
  check('③前置：预览完成', preview.preview === true, preview.detail)
  check('③预览记基线', __testing.hasSharedBaseline(CAT))
  // 外部改
  writeFileSync(CAT, readFileSync(CAT, 'utf8').replace('条目甲。', '条目甲（外部又改了）。'), 'utf8')
  const external = readFileSync(CAT, 'utf8')
  let threw = null
  try { await run({ action: 'edit', confirm: true, match: '条目乙', content: '新正文乙。' }) } catch (e) { threw = e }
  check('③预览后外部改：confirm 被拒', threw !== null, threw?.message)
  check('③外部内容零覆盖', readFileSync(CAT, 'utf8') === external)
  // 重 read 刷新基线 → 写放行
  await run({ action: 'read', path: '事情/杂记' })
  const r = await run({ action: 'edit', confirm: true, match: '条目乙', content: '重读后的新正文乙。' })
  check('③重 read 刷新基线后：写放行', r.done === true, r.detail)
  check('③重读后写：盘上生效', readFileSync(CAT, 'utf8').includes('重读后的新正文乙'))
}

/* ---------------- 附加钉 ---------------- */
{
  // 场景隔离：CAT2 换成独有内容（同场景③）
  writeFileSync(CAT2, '# 杂记二\n\n- [2026-12-05 08:00] 事情｜杂记二独有条目。\n\n', 'utf8')
  // a) 本进程自己写后基线自动刷新：连续两次编辑不被自己拦
  writeCat()
  __testing.clearSharedBaseline()
  await run({ action: 'read', path: '事情/杂记' })
  const r1 = await run({ action: 'edit', confirm: true, match: '条目甲', content: '第一次改。' })
  check('附加a：第一次编辑成功', r1.done === true, r1.detail)
  const r2 = await run({ action: 'edit', confirm: true, match: '条目乙', content: '第二次改。' })
  check('附加a：自己写后基线已刷新、第二次编辑不被拦', r2.done === true, r2.detail)
  // b) forget 同守卫：read 后外部改 → forget 被拒
  writeCat()
  __testing.clearSharedBaseline()
  await run({ action: 'read', path: '事情/杂记' })
  writeFileSync(CAT, readFileSync(CAT, 'utf8').replace('条目甲。', '条目甲（外部改）。'), 'utf8')
  const external = readFileSync(CAT, 'utf8')
  let threwF = null
  try { await run({ action: 'forget', confirm: true, match: '条目乙' }) } catch (e) { threwF = e }
  check('附加b：forget 同样被并发守卫拦', threwF !== null, threwF?.message)
  check('附加b：外部内容零覆盖', readFileSync(CAT, 'utf8') === external)
  // c) 守卫不冤枉：read→写期间无人动 → 照常落笔
  writeCat()
  __testing.clearSharedBaseline()
  await run({ action: 'read', path: '事情/杂记' })
  const r3 = await run({ action: 'edit', confirm: true, match: '条目甲', content: '没被冤枉。' })
  check('附加c：无人改动时写不冤枉照常落笔', r3.done === true && readFileSync(CAT, 'utf8').includes('没被冤枉'), r3.detail)
  // d) 无基线时 remember（盲写路径 appendEntry）不受影响
  __testing.clearSharedBaseline()
  const r4 = await run({ action: 'read', path: '用户/口味' })
  check('附加d：不存在的档案 read 不炸', r4.done === true, r4.detail)
}

console.log(`\n并发保护沙盘：${passed} PASS / ${ok ? '全绿' : '有 FAIL'}`)
rmSync(sandbox, { recursive: true, force: true })
process.exit(ok ? 0 : 1)
