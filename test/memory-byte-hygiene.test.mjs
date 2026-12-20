/**
 * 记忆库字节卫生三件套回归（2026-12-08 第四轮 PE/PF/PG）。
 *
 * 背景实锤：memories/事情/汉化项目/暗影回忆录.md 曾含 646 个 NUL（第 25 行行首
 * 定长零填充），grep 报 binary，但 tree/check/read 健康度全失明；NUL 引入史坐实
 * 随 2026-12-02 10:18 提交 0f87f4c 进档案。三层防护同一张字节白名单：
 *  · PE 检测层：fileHealth（tree/read/check 共用）报 ctrlBytes + binary 污染 ⚠；
 *  · PF 修复层：sanitize 动作（预览闸门 + confirm + 自动 .bak + 写后自验）；
 *  · PG 预防层：写入闸 assertNoControlBytes（edit/remember/move/rules-edit 等
 *    全部写路径，命中即拒绝，绝不静默清洗照写）。
 *
 * fixture 全在 %TEMP% 沙盘（AIYAYI_HOME + 指路文件双定向），绝不碰真实记忆库。
 */
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)))
const libUrl = (file) => pathToFileURL(join(HERE, '..', 'lib', file)).href

const sandbox = mkdtempSync(join(tmpdir(), 'aiyayi-bytehyg-'))
const root = join(sandbox, 'root')
mkdirSync(join(root, 'memories', '事情'), { recursive: true })
process.env.AIYAYI_HOME = root

const { apply, __testing: byteHygTesting } = await import(libUrl('index.js'))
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

const organize = tools.get('memory_organize')
const remember = tools.get('remember')
const call = (args) => organize.execute(args)

let ok = true
const check = (label, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : `\n        ${String(extra)}`}`)
  if (!cond) ok = false
}

const target = () => join(root, 'memories', '事情', '经验.md')

function seed(withNul = false) {
  rmSync(root, { recursive: true, force: true })
  mkdirSync(join(root, 'memories', '事情'), { recursive: true })
  const clean = '- [2026-12-08 10:00] 正常中文条目：带数据。\n- [2026-12-08 10:05] 第二条。\n'
  if (!withNul) {
    writeFileSync(target(), clean, 'utf8')
    return clean
  }
  // 行首 3 个 NUL 前缀（暗影回忆录案同形状缩小版）+ 一个 \x01
  const dirty = Buffer.concat([
    Buffer.from('- [2026-12-08 10:00] 正常中文条目：带数据。\n'),
    Buffer.alloc(3, 0),
    Buffer.from([0x01]),
    Buffer.from('- [2026-12-08 10:05] 第二条。\n'),
  ])
  writeFileSync(target(), dirty)
  return dirty
  // 1.34.5 并发契约：fixture 重写=模拟外部换血，重写后丢跨调用基线（有基线才拦写）。
  __testing?.clearSharedBaseline?.()
}
/* ================================================================== *
 * 1. PE 检测层：tree/read/check 的健康度报 binary 污染
 * ================================================================== */
console.log('\n=== 1. PE 检测层 ===')
seed(true)
{
  const tree = await call({ action: 'tree' })
  const hit = tree.files.find((f) => f.path === '事情/经验')
  check('PE tree 健康度带 ctrlBytes 计数（NUL 3 + \\x01 1 = 4）', hit?.health?.ctrlBytes === 4, JSON.stringify(hit?.health))
  check('PE tree warnings 带 binary 污染 ⚠ 与行号', hit?.health?.warnings.some((w) => w.includes('binary 污染') && w.includes('NUL 3 个')) === true, JSON.stringify(hit?.health?.warnings))
  const read1 = await call({ action: 'read', path: '事情/经验' })
  check('PE read 同源报 ctrlBytes', read1?.health?.ctrlBytes === 4, String(read1?.health?.ctrlBytes))
  const checkResult = await call({ action: 'check', path: '事情/经验' })
  check('PE check 不炸（NUL 行当可疑/正常条目都不影响体检跑通）', checkResult?.done === true, checkResult?.detail?.slice(0, 80))
  // 干净档案零误报
  seed(false)
  const treeClean = await call({ action: 'tree' })
  const cleanHit = treeClean.files.find((f) => f.path === '事情/经验')
  check('PE 干净档案 ctrlBytes=0 无 binary 警告', cleanHit?.health?.ctrlBytes === 0 && cleanHit.health.warnings.every((w) => !w.includes('binary 污染')), JSON.stringify(cleanHit?.health))
  // rules/index 的非条目豁免不豁免 binary 检测
  const rulesRaw = readFileSync(join(root, 'rules.md'), 'utf8')
  writeFileSync(join(root, 'rules.md'), `${rulesRaw}【坏段】\n带 NUL 的规则段：\u0000\u0000x\n`)
  const readRules = await call({ action: 'read', path: 'rules' })
  check('PE rules.md（非条目档案）也报 binary 污染', readRules?.health?.ctrlBytes === 2 && readRules.health.warnings.some((w) => w.includes('binary 污染')), JSON.stringify(readRules?.health))
  writeFileSync(join(root, 'rules.md'), rulesRaw, 'utf8')
}

/* ================================================================== *
 * 2. PF sanitize：预览 → confirm → 自验 全流程
 * ================================================================== */
console.log('\n=== 2. PF sanitize ===')
seed(true)
{
  // 预览闸门：不传 confirm 只出预览，一个字节不动
  const before = readFileSync(target())
  const preview = await call({ action: 'sanitize', path: '事情/经验' })
  check('PF 预览 done:false 且报预览闸门', preview.done === false && preview.detail.includes('预览闸门') && preview.detail.includes('confirm'), preview.detail.slice(0, 120))
  check('PF 预览报行号/摘除计数/od 形状', /第 2 行｜摘 4（NUL 3）/.test(preview.detail) && preview.detail.includes('\\0') && preview.detail.includes('\\001'), preview.detail)
  check('PF 预览报摘后前 60 字节', preview.detail.includes('摘后：- [2026-12-08 10:05] 第二条。'), preview.detail)
  check('PF 预览阶段文件逐字节没动', readFileSync(target()).equals(before), 'file changed during preview')
  check('PF 无病灶才 done:true；预览无 backupPath', preview.backupPath === '' && Array.isArray(preview.sanitized) && preview.sanitized.length === 0)
  // confirm：真清 + 自动 .bak + 写后自验
  const real = await call({ action: 'sanitize', path: '事情/经验', confirm: true })
  const after = readFileSync(target(), 'utf8')
  check('PF confirm done:true 且 removedBytes=4', real.done === true && real.removedBytes === 4, JSON.stringify({ removed: real.removedBytes }))
  check('PF 自验通过（控制字节=0、行数不变、字节差=摘除数）', real.sanitized?.[0]?.verify?.includes('通过') === true, JSON.stringify(real.sanitized))
  check('PF 摘后中文完好（UTF-8 安全）', after.includes('正常中文条目：带数据。') && after.includes('第二条。'), JSON.stringify(after))
  check('PF 行数不变（3 行：两行内容+末尾换行）', after.split('\n').length === 3, String(after.split('\n').length))
  check('PF 写前自动 .bak', typeof real.backupPath === 'string' && /\.bak-\d{8}-\d{6}/.test(real.backupPath) && existsSync(real.backupPath), String(real.backupPath))
  // 无病灶：一字不动、不留备份
  const cleanCall = await call({ action: 'sanitize', path: '事情/经验' })
  check('PF 无病灶 → 明说无需清洗、不落刀', cleanCall.done === true && cleanCall.detail.includes('无需清洗') && cleanCall.removedBytes === 0 && cleanCall.backupPath === '', cleanCall.detail?.slice(0, 80))
  // 空 path 报错不猜
  const emptyErr = await call({ action: 'sanitize', path: '' }).then(() => null, (e) => e)
  check('PF 空 path 报错不猜', emptyErr !== null && /sanitize 需要 path/.test(emptyErr.message), String(emptyErr?.message))
  // all 全库：无 confirm 只预览；显式 confirm 才清
  seed(true)
  writeFileSync(join(root, 'memory.md'), '- [2026-12-08 11:00] 核心条目\u0000带毒。\n', 'utf8')
  const allPreview = await call({ action: 'sanitize', path: 'all' })
  check('PF all 无 confirm → 全库预览（列出 2 个文件）', allPreview.done === false && allPreview.detail.includes('全库清洗必须显式 confirm') && allPreview.detail.includes('core(memory.md)'), allPreview.detail.slice(0, 150))
  const allReal = await call({ action: 'sanitize', path: 'all', confirm: true })
  check('PF all+confirm 清洗多文件并各自留 .bak', allReal.done === true && allReal.sanitized.length === 2 && allReal.removedBytes === 5, JSON.stringify({ files: allReal.sanitized?.map((s) => s.file), removed: allReal.removedBytes }))
  check('PF all 清洗后核心条目中文完好', readFileSync(coreFile(), 'utf8').includes('核心条目带毒。'), readFileSync(coreFile(), 'utf8'))
}

/* ================================================================== *
 * 3. PG 写入闸：拒收含控制字节的记忆内容
 * ================================================================== */
console.log('\n=== 3. PG 写入闸 ===')
seed(false)
{
  // edit 单条
  const editErr = await call({ action: 'edit', path: '事情/经验', match: '第二条', content: '脏内容\u0000结尾', confirm: true }).then(() => null, (e) => e)
  check('PG edit 带NUL → 拒收报错（写明计数与来源提示）', editErr !== null && /写入被拒：内容含 NUL\/控制字节/.test(editErr.message) && editErr.message.includes('二进制粘贴'), String(editErr?.message))
  check('PG edit 拒收后文件没动', !readFileSync(target(), 'utf8').includes('脏内容'), 'file mutated')
  byteHygTesting.clearSharedBaseline() // 1.34.5：脏写被 PG 闸拦下后基线态已不可靠，清后再写
  const editOk = await call({ action: 'edit', path: '事情/经验', match: '第二条', content: '干净中文改写内容', confirm: true })
  check('PG edit 正常中文不受影响', editOk.done === true && readFileSync(target(), 'utf8').includes('干净中文改写内容'), editOk.detail?.slice(0, 60))
  // remember
  const rememberErr = await remember.execute({ content: '含 NUL 的记忆\u0000', path: '事情/经验' }).then(() => null, (e) => e)
  check('PG remember 带NUL → 拒收', rememberErr !== null && /写入被拒/.test(rememberErr.message), String(rememberErr?.message))
  const rememberOk = remember.execute({ content: '干净的中文记忆补充', path: '事情/经验' })
  check('PG remember 正常中文照常写入', (await rememberOk) !== undefined && readFileSync(target(), 'utf8').includes('干净的中文记忆补充'))
  // move to:"rules"（appendRulesParagraph 直写路径）
  writeFileSync(join(root, 'memories', '事情', '经验.md'), '- [2026-12-08 10:30] 要升格的规则条目\u0001带ctrl。\n', 'utf8')
  const moveErr = await call({ action: 'move', path: '事情/经验', match: '要升格的规则条目', to: 'rules' }).then(() => null, (e) => e)
  check('PG move 升格带ctrl → 拒收、rules.md 未被污染', moveErr !== null && /写入被拒/.test(moveErr.message) && !readFileSync(join(root, 'rules.md'), 'utf8').includes('\u0001'), String(moveErr?.message))
  // rules-edit：先造一个真实段落再验闸（模板 rules.md 没有段落；用干净 move 升格造段）
  const rulesSeed = readFileSync(join(root, 'rules.md'), 'utf8')
  writeFileSync(join(root, 'memories', '事情', '经验.md'), '- [2026-12-08 10:30] 验证过的过期结论当场订正源头，这是干净升格段。\n', 'utf8')
  const seededMove = await call({ action: 'move', path: '事情/经验', match: '干净升格段', to: 'rules' })
  check('PG 前置：干净升格段成功落 rules.md', seededMove.done === true && readFileSync(join(root, 'rules.md'), 'utf8').includes('干净升格段'), JSON.stringify({ done: seededMove.done, detail: seededMove.detail?.slice(0, 80) }))
  const rulesErr = await call({ action: 'rules-edit', match: '干净升格段', content: '规则段\u0002脏', confirm: true }).then(() => null, (e) => e)
  check('PG rules-edit 带ctrl → 拒收（原子写路径）', rulesErr !== null && /写入被拒/.test(rulesErr.message), String(rulesErr?.message?.slice(0, 80)))
  // \n \t 放行：多行规则段带换行正常落
  const rulesOk = await call({ action: 'rules-edit', match: '干净升格段', content: '【证据准则】\n验证过的过期结论当场订正源头；\t制表符放行。', confirm: true })
  check('PG \\n 与 \\t 放行（正常写入不受影响）', rulesOk.done === true, JSON.stringify({ done: rulesOk.done, detail: rulesOk.detail?.slice(0, 80) }))
  writeFileSync(join(root, 'rules.md'), rulesSeed, 'utf8')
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
