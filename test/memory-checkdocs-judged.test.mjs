/**
 * check-docs 单条"已裁决豁免"回归（2026-12-12 优化 P2）。
 *
 * docs-roots.json judgedDeadLinks 单条裁决：file+line+ref 三项全等命中 → 静音档，
 * 不进 deadRefs、总数下降；无配置/坏 JSON → 行为与现状完全一致（向后兼容）。
 * 与 foreignDocRoots（按根豁免）、deviceTag（设备标记）三档互不干扰。
 *
 * fixture 全在 %TEMP% 沙盘，不碰真实记忆库。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)))
const libUrl = (file) => pathToFileURL(join(HERE, '..', 'lib', file)).href

const sandbox = mkdtempSync(join(tmpdir(), 'aiyayi-judged-'))
const root = join(sandbox, 'root')
mkdirSync(join(root, 'memories'), { recursive: true })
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
const call = (args) => tools.get('memory_organize').execute(args)

let ok = true
const check = (label, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : `\n        ${String(extra)}`}`)
  if (!cond) ok = false
}

const target = () => join(root, 'memories', '用户', '设备.md')
function seed() {
  rmSync(join(root, 'memories'), { recursive: true, force: true })
  mkdirSync(join(root, 'memories', '用户'), { recursive: true })
  writeFileSync(target(), [
    '- [2026-12-01 10:00] 一条已裁决他机死链（见 docs/已裁决他机文档.md）。',
    '- [2026-12-01 10:01] 一条新增真死链（见 docs/新增真死链.md）。',
    '- [2026-12-01 10:02] 【家里机】设备标记引用（见 docs/设备标记文档.md）。',
  ].join('\n'), 'utf8')
  try { rmSync(join(root, 'docs-roots.json'), { force: true }) } catch {}
}

/* 1. 无配置 = 原行为（2 处死链 + 1 设备本地，无 judged） */
seed()
{
  const r = await call({ action: 'check-docs' })
  check('无配置：2 处死链照报', r.deadRefs.length === 2, JSON.stringify(r.deadRefs))
  check('无配置：无 judgedRefs', Array.isArray(r.judgedRefs) && r.judgedRefs.length === 0, JSON.stringify(r.judgedRefs))
  check('无配置：设备标记档照常', r.deviceLocalRefs.length === 1, JSON.stringify(r.deviceLocalRefs))
  check('无配置：refs 条目带 judged=false', r.refs.every((x) => x.judged === false && x.judgedReason === ''), JSON.stringify(r.refs.map((x) => [x.ref, x.judged])))
}

/* 2. 配置一条已知他机死链 → 从死链清单消失、总数下降（2→1） */
seed()
writeFileSync(join(root, 'docs-roots.json'), JSON.stringify({
  judgedDeadLinks: [{ file: '用户/设备', line: 1, ref: 'docs/已裁决他机文档.md', reason: '已裁决：他机本地，不动' }],
}), 'utf8')
{
  const r = await call({ action: 'check-docs' })
  check('配置后：死链 2→1', r.deadRefs.length === 1, JSON.stringify(r.deadRefs))
  check('配置后：judgedRefs 1 条且带理由', r.judgedRefs.length === 1 && r.judgedRefs[0].reason.includes('他机本地'), JSON.stringify(r.judgedRefs))
  check('配置后：被裁决 ref 不在 deadRefs', !r.deadRefs.some((x) => x.ref === 'docs/已裁决他机文档.md'), JSON.stringify(r.deadRefs))
  check('配置后：新增真死链仍报', r.deadRefs.some((x) => x.ref === 'docs/新增真死链.md'), JSON.stringify(r.deadRefs))
  check('配置后：refs 条目 judged=true 带理由', r.refs.find((x) => x.ref === 'docs/已裁决他机文档.md')?.judged === true, JSON.stringify(r.refs.find((x) => x.ref === 'docs/已裁决他机文档.md')))
  check('配置后：detail 报已裁决静音数', r.detail.includes('已裁决静音') && r.detail.includes('judgedDeadLinks'), r.detail.slice(0, 300))
}

/* 3. file/line 不匹配 → 不豁免（防同档案同 ref 别处真死链被误洗白） */
seed()
writeFileSync(join(root, 'docs-roots.json'), JSON.stringify({
  judgedDeadLinks: [{ file: '用户/设备', line: 99, ref: 'docs/已裁决他机文档.md', reason: '行号不对' }],
}), 'utf8')
{
  const r = await call({ action: 'check-docs' })
  check('行号不匹配：不豁免，仍 2 死链', r.deadRefs.length === 2 && r.judgedRefs.length === 0, JSON.stringify({ dead: r.deadRefs, judged: r.judgedRefs }))
}

/* 4. refOnly 字符串形式：仅按 ref 匹配 */
seed()
writeFileSync(join(root, 'docs-roots.json'), JSON.stringify({
  judgedDeadLinks: ['docs/已裁决他机文档.md'],
}), 'utf8')
{
  const r = await call({ action: 'check-docs' })
  check('refOnly 字符串：按 ref 豁免，死链 2→1', r.deadRefs.length === 1 && r.judgedRefs.length === 1, JSON.stringify({ dead: r.deadRefs, judged: r.judgedRefs }))
}

/* 5. 坏 JSON → 回退空、行为不变 */
seed()
writeFileSync(join(root, 'docs-roots.json'), '{ 坏 json', 'utf8')
{
  const r = await call({ action: 'check-docs' })
  check('坏 JSON：回退无配置行为，2 死链', r.deadRefs.length === 2 && r.judgedRefs.length === 0, JSON.stringify({ dead: r.deadRefs, judged: r.judgedRefs }))
}

/* 6. 清空配置（删 judgedDeadLinks 键、保留 foreignDocRoots）→ 行为不变 */
seed()
writeFileSync(join(root, 'docs-roots.json'), JSON.stringify({ foreignDocRoots: ['D:/不存在的他机docs'] }), 'utf8')
{
  const r = await call({ action: 'check-docs' })
  check('只留 foreignDocRoots：judged 空、2 死链', r.deadRefs.length === 2 && r.judgedRefs.length === 0, JSON.stringify({ dead: r.deadRefs, judged: r.judgedRefs }))
}

rmSync(sandbox, { recursive: true, force: true })
console.log(ok ? '\nALL PASS' : '\nSOME FAILED')
process.exit(ok ? 0 : 1)
