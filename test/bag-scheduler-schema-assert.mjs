// 2026-12-20 bag 纯调度层改造——schema 真实校验器 assert（1.32.6 先例：静态全绿≠生效）。
// 用引擎 /opt/dsh 的 @deepseek-ai/dsh-tools 真身 assertSupportedJsonSchema 直接怼
// 新 schema：TOOLBOX_CONFIGURE_SCHEMA（parameters + output.schema）、
// TOOLBOX_LIST_SCHEMA（加了 requires 字段的 tools 行）、manifest 工具 def（buildToolDef）。
// 任何一条不被引擎校验器接受 = 整行插件失效，直接 FAIL 退出。
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'
import { createRequire } from 'node:module'

const HERE = new URL('.', import.meta.url).pathname
const requireFrom = createRequire('/opt/dsh/package.json')
const { assertSupportedJsonSchema } = await import(pathToFileURL('/opt/dsh/node_modules/@deepseek-ai/dsh-tools/lib/index.js').href)

const mf = await import(pathToFileURL(resolve(HERE, '..', 'lib', 'toolkit-manifest.js')).href)

let ok = true
const check = (label, fn) => {
  try {
    fn()
    console.log(`PASS  ${label}`)
  } catch (error) {
    ok = false
    console.log(`FAIL  ${label}\n      ${error?.message ?? error}`)
  }
}

// 1) toolbox_configure：parameters 与 output.schema 都要过真实校验器
check('TOOLBOX_CONFIGURE_SCHEMA.parameters 过真实校验器', () => {
  assertSupportedJsonSchema(mf.TOOLBOX_CONFIGURE_SCHEMA.parameters)
})
check('TOOLBOX_CONFIGURE_SCHEMA.output.schema 过真实校验器', () => {
  assertSupportedJsonSchema(mf.TOOLBOX_CONFIGURE_SCHEMA.output.schema)
})

// 2) toolbox_list（tools 行新增 requires 字段后）
check('TOOLBOX_LIST_SCHEMA.output.schema 过真实校验器', () => {
  assertSupportedJsonSchema(mf.TOOLBOX_LIST_SCHEMA.output.schema)
})

// 3) 反向验证：校验器本身活着——type 数组必须被拒（防守门员失明检查，test/toolkit.test.mjs 6b 同款）
check('反向：type 数组被真实校验器拒绝（校验器活着）', () => {
  let threw = false
  try {
    assertSupportedJsonSchema({ type: 'object', properties: { x: { type: ['integer', 'null'] } }, required: [] })
  } catch {
    threw = true
  }
  if (!threw) throw new Error('type 数组未被拒绝——校验器没接对')
})

// 4) buildToolDef 产出的清单工具 def（现有 toolbox 条目全部过一遍真实校验器）
const manifestText = await import('node:fs').then((fs) => fs.readFileSync('/sdcard/1/dsh/aiyayi-memory/toolbox.json', 'utf8'))
const parsed = JSON.parse(manifestText.replace(/^\uFEFF/, ''))
let defCount = 0
for (const [i, raw] of (parsed.tools ?? []).entries()) {
  const entry = mf.validateEntry(raw, { index: i, root: '/sdcard/1/dsh/aiyayi-memory' })
  if (entry.problems.length > 0) continue // 坏条目（如 mc_* enabled:false 缺 description）不进注册，跳过
  const def = mf.buildToolDef(entry)
  check(`清单条目 ${entry.name} 的工具 def 过真实校验器`, () => {
    assertSupportedJsonSchema(def.parameters)
    assertSupportedJsonSchema(def.output.schema)
  })
  defCount++
}
console.log(`（现有清单条目校验 ${defCount} 条 def）`)

process.exit(ok ? 0 : 1)
