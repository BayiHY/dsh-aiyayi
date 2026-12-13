/**
 * 1.31.1 记忆搬家三态 + legacy 读分轨回归测试。
 *
 * 背景见需求单（2026-12-13 李浩定）：memory_relocate 遇"目标已存在"只会报错然后
 * 各种纠结——护栏该在，但护栏触发后没有确定性出路。三态定案：
 *   态① 目标=有效记忆根 → 先切路径 + 源留底 + legacy 注册 + 裁决清单（不复制不合并）
 *   态② 目标存在但不是有效记忆根 → 报错带判定依据，停
 *   态③ 目标不存在/空目录 → 现行正常搬家流程不变
 * 配套（追加需求）：指路文件 v2 制式 { primary, legacy: [] }，legacy 版本化追加不覆盖；
 * 读动词（recall / organize read·topic / read-docs / check-docs）primary 优先 + legacy
 * 兜底/合并，写动词只落 primary。
 *
 * fixture 全在 /tmp 沙盘，AIYAYI_HOME + 沙盘指路文件双定向，
 * **绝不碰真实记忆库**（/sdcard/1/dsh/aiyayi-memory 是活体）。
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)))
const libUrl = (file) => pathToFileURL(join(HERE, '..', 'lib', file)).href

const sandbox = mkdtempSync(join(tmpdir(), 'aiyayi-3state-'))
const root = join(sandbox, 'root')
mkdirSync(join(root, 'memories'), { recursive: true })
process.env.AIYAYI_HOME = root

const home = await import(libUrl('home.js'))
const memory = await import(libUrl('index.js'))

home.__testing.setPointerPath(join(sandbox, 'pointer', 'location.json'))
mkdirSync(join(sandbox, 'pointer'), { recursive: true })
home.__testing.pointerCacheReset()
home.__testing.setOverride(undefined)

let ok = true
const check = (label, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : `\n        ${String(extra)}`}`)
  if (!cond) ok = false
}

/* 假 ctx：只实现 apply() 真正用到的部分（同 memory-clean.test.mjs 范式）。 */
const tools = new Map()
memory.apply({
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

const relocateTool = tools.get('memory_relocate')
const organizeTool = tools.get('memory_organize')

/** 造一份同形状记忆根（核心三文件 + 分类树 + 伴生件）。 */
function seedRoot(rootDir, marker) {
  mkdirSync(join(rootDir, 'memories', '用户'), { recursive: true })
  mkdirSync(join(rootDir, 'docs'), { recursive: true })
  writeFileSync(
    join(rootDir, 'memory.md'),
    [
      '# 示例记忆',
      '',
      `- [2026-12-01 09:00] 用户｜${marker} 核心条目：他喜欢安静地聊`,
      '',
    ].join('\n'),
    'utf8',
  )
  writeFileSync(join(rootDir, 'rules.md'), '# 示例规则\n先验证，再动手。\n', 'utf8')
  writeFileSync(join(rootDir, 'index.md'), '<!-- 记忆索引 -->\n- 用户/口味：口味偏好｜何时翻：聊吃的\n<!-- /索引 -->\n', 'utf8')
  writeFileSync(join(rootDir, 'memories', '用户', '口味.md'), `- [2026-12-02 10:00] 用户｜${marker} 分类条目：爱吃辣\n`, 'utf8')
  writeFileSync(join(rootDir, 'docs', 'shared-hearts.md'), `# ${marker} 老文档\n搬家前的心里话。\n`, 'utf8')
  writeFileSync(join(rootDir, 'state.md'), '[2026-12-03 11:00] 更新\n在收拾记忆\n', 'utf8')
}

const listRel = (rootDir) => {
  const out = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name)
      if (entry.isDirectory()) walk(abs)
      else out.push(abs.slice(rootDir.length + 1).split('\\').join('/'))
    }
  }
  walk(rootDir)
  return out.sort()
}

/* ================================================================= *
 * 场景 A（态③回归）：目标不存在 → 正常搬家流程，legacy 空数组起步
 * ================================================================= */
console.log('\n=== A. 态③ 正常搬家（目标不存在） ===')
const srcA = join(sandbox, 'src-a')
seedRoot(srcA, 'A标')
process.env.AIYAYI_HOME = srcA
home.__testing.pointerCacheReset()

const dstA = join(sandbox, 'dst-a')
const preA = home.preflight(dstA)
check('态③ 预检放行且不带 switchPlan', preA.ok === true && preA.switchPlan !== true, preA)

const resA = await home.relocateTo(dstA, {})
check('态③ 搬家成功、mode=copy', resA.ok === true && resA.mode === undefined && resA.copies > 0, { copies: resA.copies, mode: resA.mode })
check('态③ 指针写 v2（primary+root 双写，legacy=[]）', (() => {
  const data = JSON.parse(readFileSync(home.pointerFile(), 'utf8'))
  return data.version === 2 && data.primary === dstA && data.root === dstA && Array.isArray(data.legacy) && data.legacy.length === 0
})(), JSON.parse(readFileSync(home.pointerFile(), 'utf8')))
check('态③ 源留底 + 老目录清空（沙盘指针在源外，源应全空）', (() => {
  const left = readdirSync(srcA).filter((name) => name !== '.DS_Store')
  return resA.sourceBackup.startsWith(`${srcA}.old-`) && left.length === 0
})(), readdirSync(srcA))
check('态③ legacy 备份内容齐全（零删除）', listRel(resA.sourceBackup).length === listRel(dstA).length, {
  backup: listRel(resA.sourceBackup),
  dst: listRel(dstA),
})

/* ================================================================= *
 * 场景 B（态①）：目标是有效记忆根 → 先切路径 + 留底 + legacy + 裁决清单
 * ================================================================= */
console.log('\n=== B. 态① 目标=有效记忆根 → 先切路径 ===')
// 现役根 = dstA（A 场景搬过去的）；目标 = 一份已有的独立记忆根。
const dstB = join(sandbox, 'dst-b')
seedRoot(dstB, 'B标')
writeFileSync(join(dstB, 'memories', '用户', '口味.md'), `- [2026-12-05 10:00] 用户｜B标 分类条目：爱吃辣（B 侧后来改过）\n`, 'utf8')

process.env.AIYAYI_HOME = dstA
home.__testing.pointerCacheReset()
check('B 前置：现役根是 dstA', home.resolveRoot().root === dstA, home.resolveRoot())

const preB = home.preflight(dstB)
check('态① 预检放行并带 switchPlan 标记', preB.ok === true && preB.switchPlan === true, { ok: preB.ok, switchPlan: preB.switchPlan })
check('态① 预检不复制：plan 为空', Array.isArray(preB.plan) && preB.plan.length === 0, preB.plan)

// 态① 预演：零磁盘动作
const beforeB = listRel(dstB)
const dryB = await home.relocateTo(dstB, { dryRun: true })
check('态① 预演返回 switchPlan 计划', dryB.ok === true && dryB.dryRun === true && dryB.switchPlan === true, dryB)
check('态① 预演零磁盘动作（目标与现役原样）', listRel(dstB).join('|') === beforeB.join('|') && home.resolveRoot().root === dstA, home.resolveRoot().root)

// 态① 真执行（一次调用确定性收口）
const resB = await home.relocateTo(dstB, {})
check('态① 执行成功、mode=switch-and-keep、零复制', resB.ok === true && resB.mode === 'switch-and-keep' && resB.copies === 0 && resB.bytes === 0, resB)
check('态① 指针改指目标（primary=dstB）', home.resolveRoot().root === dstB, home.resolveRoot().root)
check('态① 源留底在同级 <源>.old-<ts>', resB.sourceBackup.startsWith(`${dstA}.old-`) && existsSync(resB.sourceBackup), resB.sourceBackup)
check('态① 目标记忆原样保留（B 标条目还在，没被覆盖）', readFileSync(join(dstB, 'memory.md'), 'utf8').includes('B标'), readFileSync(join(dstB, 'memory.md'), 'utf8'))

const pointerB = JSON.parse(readFileSync(home.pointerFile(), 'utf8'))
check('态① legacy 注册源备份路径', Array.isArray(pointerB.legacy) && pointerB.legacy.includes(resB.sourceBackup), pointerB.legacy)
check('态① 指针带 switchMode=adjudicate-pending', pointerB.switchMode === 'adjudicate-pending', pointerB)
check('态① resolveRoot 暴露 legacyPaths', (home.resolveRoot().legacyPaths ?? []).includes(resB.sourceBackup), home.resolveRoot().legacyPaths)

check(
  '态① 裁决清单落目标 docs/ 且带三段统计',
  resB.adjudication !== null &&
    existsSync(resB.adjudication.docPath) &&
    resB.adjudication.docPath.startsWith(join(dstB, 'docs', 'relocate-adjudication-')) &&
    typeof resB.adjudication.sourceOnly === 'number' &&
    typeof resB.adjudication.diverged === 'number',
  resB.adjudication,
)
const adjudDoc = readFileSync(resB.adjudication.docPath, 'utf8')
check('态① 裁决清单含 legacy 全路径与差异明细', adjudDoc.includes(resB.sourceBackup) && adjudDoc.includes('源独有') && adjudDoc.includes('两边都有但内容不同'), adjudDoc.slice(0, 600))
check('态① A 标老条目被识别为源独有或冲突（差集不撒谎）', resB.adjudication.sourceOnly > 0 || resB.adjudication.diverged > 0, resB.adjudication)

// 态① 之后再搬一次：legacy 累积不覆盖（版本化追加）
const dstB2 = join(sandbox, 'dst-b2')
seedRoot(dstB2, 'B2标')
const resB2 = await home.relocateTo(dstB2, {})
const pointerB2 = JSON.parse(readFileSync(home.pointerFile(), 'utf8'))
check('态① 二次切路径 legacy 累积（旧项保留 + 新项追加）', pointerB2.legacy.includes(resB.sourceBackup) && pointerB2.legacy.includes(resB2.sourceBackup), pointerB2.legacy)

/* ================================================================= *
 * 场景 C（态②）：目标存在但不是有效记忆根 → 报错带判定依据
 * ================================================================= */
console.log('\n=== C. 态② 目标=别人的目录 → 报错带依据 ===')
const dstC = join(sandbox, 'dst-c')
mkdirSync(join(dstC, '随手放的'), { recursive: true })
writeFileSync(join(dstC, '笔记.txt'), '别的目录', 'utf8')

const preC = home.preflight(dstC)
check('态② 预检拒绝', preC.ok === false, preC)
check('态② 报错带判定依据（查了什么缺什么）', /不是有效记忆根/.test(preC.reason) && /memory.md/.test(preC.reason) && /memories/.test(preC.reason), preC.reason)
let threwC = null
try {
  await home.relocateTo(dstC, {})
} catch (error) {
  threwC = error
}
check('态② relocateTo 抛错且源与目标都未动', threwC !== null && /不是有效记忆根/.test(threwC.message), threwC?.message)
check('态② 目标目录零触碰（原文件原目录都在）', existsSync(join(dstC, '随手放的')) && existsSync(join(dstC, '笔记.txt')), listRel(dstC))
check('态② 现役根不变', home.resolveRoot().root === dstB2, home.resolveRoot().root)

// 态② 变体：只有 memory.md 没有 memories/（半像）也要拒
const dstC2 = join(sandbox, 'dst-c2')
mkdirSync(dstC2, { recursive: true })
writeFileSync(join(dstC2, 'memory.md'), '半像目录', 'utf8')
const preC2 = home.preflight(dstC2)
check('态② 只有 memory.md 缺 memories/ 也拒（宽松判据=两者齐全）', preC2.ok === false && /memories/.test(preC2.reason), preC2.reason)

/* ================================================================= *
 * 场景 D：legacy 读分轨（写落 primary，读 primary 优先 + legacy 兜底/合并）
 * ================================================================= */
console.log('\n=== D. legacy 读分轨 ===')
// 现役根 = dstB2（B2 标）；legacy = dstB 的备份（B 标）。dstB2 里造一份新条目。
writeFileSync(join(dstB2, 'memories', '用户', '口味.md'), `${readFileSync(join(dstB2, 'memories', '用户', '口味.md'), 'utf8')}- [2026-12-06 10:00] 用户｜B2标 新正本独有条目\n`, 'utf8')
// B2 标的根没有 shared-hearts 文档差异：给 dstB2 的 docs 造一份同名不同内容
writeFileSync(join(dstB2, 'docs', 'new-doc.md'), '# 新正本文档\n只有新家有。\n', 'utf8')
process.env.AIYAYI_HOME = dstB2
home.__testing.pointerCacheReset()
const resolvedD = home.resolveRoot()
check('D 前置：legacyPaths 非空', (resolvedD.legacyPaths ?? []).length >= 2, resolvedD.legacyPaths)

// D1 recall：legacy 命中带（legacy）标注，primary 命中不标
const recall = tools.get('recall')
const d1 = await recall.execute({ query: '爱吃辣' })
const legacyHit = d1.entries.find((item) => item.content.includes('B标'))
const primaryHit = d1.entries.find((item) => item.content.includes('B2标'))
check('D1 recall 捞到 legacy 老条目且标注（legacy）', legacyHit !== undefined && legacyHit.where.includes('（legacy）'), d1.entries)
check('D1 recall 的 primary 命中不带 legacy 标注', primaryHit !== undefined && !primaryHit.where.includes('（legacy）'), d1.entries)

// D2 同条两边都有 → 去重只出 primary 一份（用两边同文的 state 场景：核心条目）
// B 标核心条目"他喜欢安静地聊"在 legacy（dstB 备份）里有同文副本吗——备份=dstA 的内容，
// dstA 核心是 A 标。改用可控场景：给 dstB2 核心加一条，同文写进 legacy 备份目录的核心。
const dupeLine = '- [2026-12-07 08:00] 用户｜两边同文条目（去重验证）'
writeFileSync(join(dstB2, 'memory.md'), `${readFileSync(join(dstB2, 'memory.md'), 'utf8')}${dupeLine}\n`, 'utf8')
const legacyBackupDir = (home.resolveRoot().legacyPaths ?? [])[0]
writeFileSync(join(legacyBackupDir, 'memory.md'), `${readFileSync(join(legacyBackupDir, 'memory.md'), 'utf8')}${dupeLine}\n`, 'utf8')
const d2 = await recall.execute({ query: '去重验证' })
check('D2 两边同文条目只出 primary 一份（去重）', d2.entries.filter((item) => item.content.includes('去重验证')).length === 1, d2.entries)
check('D2 去重保留的是 primary（不带 legacy 标注）', d2.entries.every((item) => !item.content.includes('去重验证') || !item.where.includes('（legacy）')), d2.entries)

// D3 organize read：primary 空档案 → legacy 同名档案兜底（带来源标注）；primary 有内容 → 不看 legacy
// 夹具：primary（dstB2）没有 用户/沟通偏好.md；第一个 legacy 备份（dstA 的留底）也没有；
// 第二个 legacy（dstB 的留底，即 B 场景里带 A 标种子内容的源）——不对，B 场景源是 dstA。
// 可控做法：直接往 legacyBackupDir（首个 legacy）里放一份 用户/沟通偏好.md。
const legacyDirD3 = (home.resolveRoot().legacyPaths ?? [])[0]
mkdirSync(join(legacyDirD3, 'memories', '用户'), { recursive: true })
writeFileSync(join(legacyDirD3, 'memories', '用户', '沟通偏好.md'), '- [2026-12-04 09:00] 用户｜D3 兜底：说话简短\n', 'utf8')
const d3a = await organizeTool.execute({ action: 'read', path: '用户/沟通偏好' })
check('D3 read primary 空档案 → legacy 兜底带来源标注', d3a.detail.includes('legacy 老记忆') && d3a.detail.includes('用户/沟通偏好.md'), d3a.detail.slice(0, 400))
check('D3 read 兜底内容确实是老记忆（D3 兜底条目）', d3a.detail.includes('D3 兜底'), d3a.detail.slice(0, 400))
const d3b = await organizeTool.execute({ action: 'read', path: '用户/口味' })
check('D3 read primary 有内容 → 不拼 legacy 段', !d3b.detail.includes('legacy 老记忆'), d3b.detail.slice(0, 200))

// D4 topic 同样带 legacy 合并
const d4 = await organizeTool.execute({ action: 'read', topic: '爱吃辣' })
check('D4 topic 合并 legacy 命中并标注', d4.detail.includes('（legacy）'), d4.detail.slice(0, 400))

// D5 read-docs：primary docs/ 没有这份 → legacy docs/ 兜底
// 夹具：primary（dstB2）docs/ 没有 old-doc-only.md；往 legacyDirD3 的 docs/ 放一份。
writeFileSync(join(legacyDirD3, 'docs', 'old-doc-only.md'), '# 只有老家有\n搬家前的独有文档。\n', 'utf8')
const d5 = await organizeTool.execute({ action: 'read-docs', path: 'old-doc-only.md' })
check('D5 read-docs legacy 兜底（老文档读得到，带 legacy 路径）', d5.detail.includes('legacy 老记忆文档') && d5.detail.includes('只有老家有'), d5.detail.slice(0, 300))
const d5b = await organizeTool.execute({ action: 'read-docs', path: 'new-doc.md' })
check('D5b read-docs primary 优先（新文档不误走 legacy）', d5b.detail.includes('新正本文档') && !d5b.detail.includes('legacy 老记忆文档'), d5b.detail.slice(0, 200))

// D6 check-docs：正本死链在 legacy docs/ 里真实存在 → 不报死链（roots 扩展）
const d6 = await organizeTool.execute({ action: 'check-docs', path: '用户/口味' })
const deadList = JSON.stringify(d6)
check('D6 check-docs 引用在 legacy docs/ 真实存在 → 不算死链', !deadList.includes('shared-hearts'), deadList.slice(0, 300))

// D7 写分轨：annotate（写动词）只落 primary，绝不碰 legacy
const d7 = await organizeTool.execute({ action: 'annotate', path: '用户/口味', items: [{ match: 'B2标 新正本独有条目', append_text: '（D7 订正）' }], confirm: true })
check('D7 annotate（写动词）成功', d7.done === true, d7.detail?.slice(0, 200))
check('D7 写只落 primary', readFileSync(join(dstB2, 'memories', '用户', '口味.md'), 'utf8').includes('D7 订正'), 'primary 缺订正')
check('D7 legacy 一个字节未动', !readFileSync(join(legacyBackupDir, 'memories', '用户', '口味.md'), 'utf8').includes('D7 订正'), 'legacy 被写脏')

// D8 兼容老制式：location.json 只有 root（无 primary/legacy）照常读
const oldFormatPointer = { version: 1, root: dstB2, relocatedAt: '2026-12-13T22:00:00+08:00' }
writeFileSync(home.pointerFile(), `${JSON.stringify(oldFormatPointer, null, 2)}\n`, 'utf8')
home.__testing.pointerCacheReset()
const d8 = home.resolveRoot()
check('D8 老制式指针照常读（root 为主，legacy 缺省空数组）', d8.source === 'pointer' && d8.root === dstB2 && (d8.legacyPaths ?? []).length === 0, d8)

// D9 registerLegacyPath：版本化追加 + 去重
home.__testing.registerLegacyPath(join(sandbox, 'manually-old'))
home.__testing.registerLegacyPath(join(sandbox, 'manually-old'))
const d9 = JSON.parse(readFileSync(home.pointerFile(), 'utf8'))
check('D9 registerLegacyPath 版本化追加且去重', d9.legacy.filter((item) => item === join(sandbox, 'manually-old')).length === 1 && d9.version === 2, d9.legacy)

/* ================================================================= *
 * 收尾
 * ================================================================= */
rmSync(sandbox, { recursive: true, force: true })
console.log(ok ? '\nALL PASS' : '\nSOME FAILED')
process.exit(ok ? 0 : 1)
