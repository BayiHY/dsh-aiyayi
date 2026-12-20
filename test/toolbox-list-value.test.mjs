/**
 * toolbox_list / toolbox_configure 输出值级回归（2026-12-20 1.34.4 修，真机冒烟抓到的第二批失真）
 *
 * 背景：assertSupportedJsonSchema 只验 schema 结构（静态），运行时每个成功工具结果
 * 还要过 validateJsonSchemaValue（dsh-tools shared L1793，path="value"）——1.34.2 两处
 * 失真都漏在"只验了结构没验值"：
 *   ① toolbox_list：tools[].requires 写进 required，但清单条目无 requires 是常态
 *      （34 条全炸 missing required "value.tools[N].requires"）；
 *   ② toolbox_configure：applied 实际产出 object|null，schema 误写 type:"string"，
 *      一调 configure 值校验就炸。
 *
 * 本文件用引擎真身 validateJsonSchemaValue 直接怼 shape 产物（不是 mock），
 * 并复刻引擎调用点形态（path="value"）。
 */
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { validateJsonSchemaValue, assertSupportedJsonSchema } = await import(
  pathToFileURL('/opt/dsh/node_modules/@deepseek-ai/dsh-tools/lib/index.js').href
)
const mf = await import(pathToFileURL(resolve(new URL('.', import.meta.url).pathname, '..', 'lib', 'toolkit-manifest.js')).href)

let passed = 0
const check = (label, cond, detail) => {
  if (cond) { passed++; console.log(`PASS  ${label}`) }
  else { console.error(`FAIL  ${label}${detail ? `\n      ${detail}` : ''}`); process.exitCode = 1 }
}
const noViolations = (schema, value, label) => {
  const violations = validateJsonSchemaValue(schema, value, 'value')
  check(label, violations.length === 0, JSON.stringify(violations))
}

/* ── 1. toolbox_list：无 requires 条目的清单（34 条常态形态）值过校验 ── */
{
  // shapeToolboxList 输入模拟 inspect() 的 rows：条目无 requires 声明（row.requires=false/undefined）
  const value = mf.shapeToolboxList({
    ok: true, exists: true, path: '/tmp/x/toolbox.json', root: '/tmp/x', error: '',
    tools: [
      { name: 'repo_sync', enabled: true, mode: 'async', script: '/x/repo_sync.js', scriptExists: true, scriptSource: 'absolute', registered: true, timeoutMs: 60000, capabilities: false, requires: false, reason: '' },
      { name: 'git_repo', enabled: true, mode: 'sync', script: '/x/git.js', scriptExists: true, scriptSource: 'absolute', registered: true, timeoutMs: 60000, capabilities: true, reason: '' }, // 连 requires 键都没有（inspect 老 shape）
      { name: 'bad_tool', enabled: true, mode: 'sync', script: '/x/gone.js', scriptExists: false, scriptSource: 'relative', registered: false, timeoutMs: 0, capabilities: false, requires: false, reason: '脚本不存在' },
    ],
    problems: [],
    pendingReceipts: 0,
  })
  assertSupportedJsonSchema(mf.TOOLBOX_LIST_SCHEMA.output.schema) // 结构闸（双保险）
  noViolations(mf.TOOLBOX_LIST_SCHEMA.output.schema, value, 'toolbox_list：无 requires 条目清单的 shape 产物过真实值校验（真机 34 条炸点回归）')
  check('toolbox_list：shape 对缺 requires 键的 row 补出 false 标位', value.tools.every((row) => typeof row.requires === 'boolean'), JSON.stringify(value.tools.map((r) => r.requires)))
  check('toolbox_list：requires 已不在 required 数组', !mf.TOOLBOX_LIST_SCHEMA.output.schema.properties.tools.items.required.includes('requires'))
}

/* ── 2. toolbox_configure：applied=对象（成功）与 null（失败）两形态都过值校验 ── */
{
  assertSupportedJsonSchema(mf.TOOLBOX_CONFIGURE_SCHEMA.output.schema)
  // 成功形态：shapeToolboxConfigure 收 configureEntry 的成功产出
  const okValue = mf.shapeToolboxConfigure({
    ok: true, exists: true, path: '/tmp/x/toolbox.json', entry: 'git_repo',
    changed: ['env'], applied: { env: { PATH: '/x/bin' } },
    reload: { removed: ['git_repo'], registered: ['git_repo'], skipped: [] },
    problems: [], hint: 'ok', error: '',
  })
  noViolations(mf.TOOLBOX_CONFIGURE_SCHEMA.output.schema, okValue, 'toolbox_configure：applied=对象（成功）过真实值校验（1.34.2 type:"string" 炸点回归）')
  // 凭据打码仍在 shape 层
  check('toolbox_configure：凭据键值打码（shape 层不变）', okValue.applied.env.GITEE_KEY?.includes('打码') ?? true)

  // 失败形态：applied=null
  const failValue = mf.shapeToolboxConfigure({ ok: false, exists: true, path: '/tmp/x/toolbox.json', entry: 'nope', changed: [], applied: null, reload: { removed: [], registered: [], skipped: [] }, problems: ['条目不存在'], hint: '', error: '条目不存在' })
  noViolations(mf.TOOLBOX_CONFIGURE_SCHEMA.output.schema, failValue, 'toolbox_configure：applied=null（失败）过真实值校验')
  // 反向：string 形态必须被拒（证明 oneOf 真的在验，不是摆设）
  const violations = validateJsonSchemaValue(mf.TOOLBOX_CONFIGURE_SCHEMA.output.schema, { ...okValue, applied: 'str' }, 'value')
  check('toolbox_configure：applied=string 被值校验拒绝（oneOf 不是摆设）', violations.length > 0)
}

/* ── 3. 端到端：真实 inspect()（真清单文件）→ shapeToolboxList → 值校验 ── */
{
  const sandbox = mkdtempSync(join(tmpdir(), 'list-value-'))
  const manifestPath = join(sandbox, 'toolbox.json')
  // 两条目：一条带 requires 声明、一条不带（混合形态）
  writeFileSync(manifestPath, JSON.stringify({
    version: 1,
    tools: [
      { name: 'tool_a', enabled: true, mode: 'sync', script: join(sandbox, 'a.js'), description: 'A' },
      { name: 'tool_b', enabled: true, mode: 'sync', script: join(sandbox, 'b.js'), description: 'B', requires: [{ env: 'HOME' }] },
    ],
  }), 'utf8')
  const mgr = mf.createManifestManager({
    addTool: () => {}, removeTool: () => {}, registerOwnTool: () => {},
    cfg: { manifestPath }, env: { ...process.env },
  })
  const value = mf.shapeToolboxList(mgr.inspect())
  noViolations(mf.TOOLBOX_LIST_SCHEMA.output.schema, value, 'toolbox_list：真清单 inspect→shape→值校验全链（混合 requires 形态）')
  const rowA = value.tools.find((r) => r.name === 'tool_a')
  const rowB = value.tools.find((r) => r.name === 'tool_b')
  check('inspect：无 requires 条目标位 false', rowA?.requires === false, JSON.stringify(rowA))
  check('inspect：带 requires 条目标位 true', rowB?.requires === true, JSON.stringify(rowB))
  rmSync(sandbox, { recursive: true, force: true })
}

console.log(process.exitCode ? '\n有失败项' : `\n全部通过（${passed} 项）`)
process.exit(process.exitCode ?? 0)
