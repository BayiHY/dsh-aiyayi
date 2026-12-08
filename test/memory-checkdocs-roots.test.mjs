/**
 * check-docs 第三类体检根（配置扩展）回归（2026-12-08 第四轮 PC，李浩单 C 项）。
 *
 * 背景（12-08 实锤）：两处"死链"其实文档活着——r11-勿扰批设计实为
 * src/yiyi-selftest/docs/、remote-devices-jump 方案实为 src/dsh-aiyayi/docs/。
 * 源码仓 docs/ 是第三类活文档聚集地。PC 项：体检根可配置扩展——配置落
 * <记忆根>/docs-roots.json（{"extraRoots": ["/abs/docs", …]}），不存在=默认行为
 * 完全不变；死链报告对每条附线索提示（像哪类根 + 对应根本机是否存在）。
 * 红线：这只是 check-docs（只读探针）的边界扩展；read-docs 的硬边界
 * （只认记忆根 docs/，拒工程路径）一步不松——本文件同时钉住这条。
 *
 * fixture 全在 %TEMP% 沙盘（AIYAYI_HOME + 指路文件双定向），绝不碰真实记忆库。
 */
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)))
const libUrl = (file) => pathToFileURL(join(HERE, '..', 'lib', file)).href

const sandbox = mkdtempSync(join(tmpdir(), 'aiyayi-docsroots-'))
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

const target = () => join(root, 'memories', '事情.md')
const srcDocs = () => join(sandbox, 'yiyi-selftest-src', 'docs')

function seed({ withConfig = false, configValid = true } = {}) {
  rmSync(root, { recursive: true, force: true })
  mkdirSync(join(root, 'memories'), { recursive: true })
  mkdirSync(srcDocs(), { recursive: true })
  writeFileSync(join(srcDocs(), '勿扰批设计.md'), 'r11 设计正文。', 'utf8')
  mkdirSync(join(root, 'docs'), { recursive: true })
  writeFileSync(join(root, 'docs', '记忆根本地的活文档.md'), 'x', 'utf8')
  writeFileSync(target(), [
    '- [2026-12-08 02:00] r11 勿扰批设计在 src/yiyi-selftest/docs/（见 docs/勿扰批设计.md）。',
    '- [2026-12-08 02:01] 本地文档（见 docs/记忆根本地的活文档.md）。',
    '- [2026-12-08 02:02] 真死链（见 docs/确实没了.md）。',
  ].join('\n'), 'utf8')
  if (withConfig) {
    writeFileSync(join(root, 'docs-roots.json'), configValid ? JSON.stringify({ extraRoots: [srcDocs()] }) : '{ 坏 json', 'utf8')
  }
}

/* ================================================================== *
 * 1. 默认行为不变：未配置 docs-roots.json 时一切照旧（src 文档判死链但带线索）
 * ================================================================== */
console.log('\n=== 1. 未配置 = 默认行为 ===')
seed()
{
  const result = await call({ action: 'check-docs' })
  const srcRef = result.refs.find((r) => r.ref === 'docs/勿扰批设计.md')
  check('未配置：src 仓文档按原口径判死链', srcRef?.dead === true, JSON.stringify(srcRef))
  check('未配置：死链带线索（源码仓形状/加 extraRoots 提醒）', typeof srcRef?.hint === 'string' && (srcRef.hint.includes('源码仓') || srcRef.hint.includes('docs-roots.json')), srcRef?.hint)
  check('本地活文档照常存活、hint 为空', result.refs.find((r) => r.ref === 'docs/记忆根本地的活文档.md')?.exists === true && result.refs.find((r) => r.ref === 'docs/记忆根本地的活文档.md')?.hint === '')
  check('真死链也有线索', result.refs.find((r) => r.ref === 'docs/确实没了.md')?.hint?.length > 0, result.refs.find((r) => r.ref === 'docs/确实没了.md')?.hint)
  check('detail 报体检根构成（未配置不提扩展根）', result.detail.includes('记忆根 docs/') && !result.detail.includes('配置扩展根'), result.detail.slice(0, 200))
}

/* ================================================================== *
 * 2. 配置扩展根：src 仓文档转活、resolvedPath 落在扩展根
 * ================================================================== */
console.log('\n=== 2. 配置 extraRoots ===')
seed({ withConfig: true })
{
  const result = await call({ action: 'check-docs' })
  const srcRef = result.refs.find((r) => r.ref === 'docs/勿扰批设计.md')
  check('配置后 src 仓文档转活', srcRef?.exists === true && srcRef?.dead === false, JSON.stringify(srcRef))
  check('resolvedPath 落在扩展根', srcRef?.resolvedPath?.startsWith(srcDocs()) === true, String(srcRef?.resolvedPath))
  check('detail 报扩展根数量', result.detail.includes('1 个配置扩展根'), result.detail.slice(0, 200))
}

/* ================================================================== *
 * 3. 配置文件坏 JSON：不炸、当未配置处理
 * ================================================================== */
console.log('\n=== 3. 坏配置不炸 ===')
seed({ withConfig: true, configValid: false })
{
  const result = await call({ action: 'check-docs' })
  check('坏 JSON → 当未配置（src 文档死链但不炸）', result.done === true && result.refs.find((r) => r.ref === 'docs/勿扰批设计.md')?.dead === true, JSON.stringify(result.refs?.map((r) => r.ref)))
}

/* ================================================================== *
 * 4. 红线：read-docs 硬边界不松（扩展根对它无效）
 * ================================================================== */
console.log('\n=== 4. read-docs 红线 ===')
seed({ withConfig: true })
{
  const refuse = await call({ action: 'read-docs', path: '../yiyi-selftest-src/docs/勿扰批设计.md' }).then(() => null, (e) => e)
  check('read-docs 拒绝越出记忆根 docs/（../ 路径）', refuse !== null, String(refuse?.message))
  const refuseAbs = await call({ action: 'read-docs', path: join(srcDocs(), '勿扰批设计.md') }).then(() => null, (e) => e)
  check('read-docs 拒绝绝对路径（即使该根已配置进 check-docs）', refuseAbs !== null, String(refuseAbs?.message))
  const okRead = await call({ action: 'read-docs', path: '记忆根本地的活文档.md' })
  check('read-docs 记忆根 docs/ 内照常可读', okRead.done === true && okRead.detail.includes('x'), okRead.detail?.slice(0, 60))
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
