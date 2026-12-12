/**
 * memtool-opt 基线/验收取证脚本（只读）。
 * 用 homeTesting.setOverride 指向真实记忆根，加载 lib/index.js 注册的 memory_organize，
 * 跑 triage / check-docs / read(tail 前瞻) 并把结构化结果写到 dev-ledger/memtool-opt/。
 * 不写记忆库；只写本脚本输出文件。
 *
 * 用法：node dev-ledger/memtool-opt/baseline.mjs <标签>
 *   例：node dev-ledger/memtool-opt/baseline.mjs before
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)))
const REPO = resolve(HERE, '..', '..')
const label = process.argv[2] || 'run'

const { apply } = await import(pathToFileURL(join(REPO, 'lib', 'index.js')).href)
const { __testing: homeTesting } = await import(pathToFileURL(join(REPO, 'lib', 'home.js')).href)

// 指向真实记忆根（脚本全程只读；triage/check-docs/read 均不写盘）
const ROOT = 'F:\\阿依娅伊\\记忆'
homeTesting.setPointerPath(join(HERE, 'no-pointer.json')) // 屏蔽真机指路文件
homeTesting.pointerCacheReset()
homeTesting.setOverride(ROOT)

const tools = new Map()
apply({
  effect(fn) { fn(); return () => {} },
  tools: { register(def) { tools.set(def.name, def); return () => {} } },
  systemPrompt: { section() { return () => {} } },
})
const call = (args) => tools.get('memory_organize').execute(args)

const HANHUA = '事情/汉化项目/暗影回忆录'
const out = { label, at: new Date().toISOString() }

// ---- P1 triage ----
try {
  const r = await call({ action: 'triage', path: HANHUA })
  out.triage = {
    summary: r.triageSummary,
    rows: r.triage.map((x) => ({ line: x.line, tag: x.tag, confidence: x.confidence, reason: x.reason, head: x.head })),
  }
} catch (e) { out.triageError = String(e?.stack || e) }

// ---- P2 check-docs ----
try {
  const r = await call({ action: 'check-docs' })
  out.checkdocs = {
    counts: {
      refs: r.refs?.length ?? 0,
      dead: r.deadRefs?.length ?? 0,
      deviceLocal: r.deviceLocalRefs?.length ?? 0,
      suspectForeign: r.suspectForeignRefs?.length ?? 0,
      exemptRoot: r.exemptRefs?.length ?? 0,
      ambiguous: r.ambiguousRefs?.length ?? 0,
      judged: r.judgedRefs?.length ?? 0,
    },
    deadRefs: r.deadRefs,
    detailHead: String(r.detail || '').slice(0, 600),
  }
} catch (e) { out.checkdocsError = String(e?.stack || e) }

// ---- P3 read（基线：读全文取末尾，前瞻：tail 参数） ----
try {
  const r = await call({ action: 'read', path: HANHUA })
  const detail = String(r.detail || '')
  const lines = detail.split('\n')
  out.read = { entries: r.health?.entries, bytes: r.health?.bytes, detailLines: lines.length, tail20: lines.slice(-25, -5) }
} catch (e) { out.readError = String(e?.stack || e) }
// tail 前瞻（改前会报错 "未知参数" 或忽略，改后生效）
try {
  const r = await call({ action: 'read', path: HANHUA, tail: 12 })
  out.readTail = { detail: String(r.detail || '').slice(0, 4000), tailEntries: r.tailEntries?.length ?? null }
} catch (e) { out.readTailError = String(e?.message || e) }

const dest = join(HERE, `${label}.json`)
writeFileSync(dest, JSON.stringify(out, null, 2), 'utf8')
console.log(`WROTE ${dest}`)
console.log(JSON.stringify({
  triage: out.triage?.summary || out.triageError,
  checkdocs: out.checkdocs?.counts || out.checkdocsError,
  read: { entries: out.read?.entries, detailLines: out.read?.detailLines },
  readTailError: out.readTailError || null,
  readTailEntries: out.readTail?.tailEntries ?? null,
}, null, 2))
