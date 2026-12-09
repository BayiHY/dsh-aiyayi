/**
 * write-docs（2026-12-09 第五轮第二批，case 6）回归。
 *
 * 验七件事：
 *  1. 默认预览制：不落盘（done:false），报目标绝对路径/字节数/首末行/覆盖预案；
 *  2. confirm:true 真写：原子落盘 + 读回一致 + 回报 SHA256；
 *  3. 覆盖已存在文件：自动同目录 .bak-时间戳 备份，原内容在备份里；
 *  4. 内容一致：unchanged 一字未动、不留备份；
 *  5. 边界拒绝：../ 穿越 / 工程绝对路径 / docs 树外照拒（与 read-docs 同硬边界）；
 *  6. 父目录不存在 → 报错拒绝，绝不顺手造目录树；
 *  7. 目标是目录 → 拒绝。
 *
 * fixture 全在 %TEMP% 沙盘（AIYAYI_HOME + 指路文件双定向），绝不碰真实记忆库。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)))
const libUrl = (file) => pathToFileURL(join(HERE, '..', 'lib', file)).href

const sandbox = mkdtempSync(join(tmpdir(), 'aiyayi-writedocs-'))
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
const sha = (text) => createHash('sha256').update(Buffer.from(String(text ?? ''), 'utf8')).digest('hex')

/* 宿主口径的 schema 校验（与 memory-rules-index-tools.test.mjs 同一套） */
const organize = tools.get('memory_organize')
function validate(schema, value, path = '$') {
  const problems = []
  const type = schema.type
  if (type === 'object') {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return [`${path}: 应为 object`]
    for (const key of schema.required ?? []) if (value[key] === undefined) problems.push(`${path}.${key}: required 但缺失`)
    const props = schema.properties ?? {}
    for (const [key, item] of Object.entries(value)) {
      if (props[key] === undefined) problems.push(`${path}.${key}: output.schema 没声明（additionalProperties:false 会被宿主拒）`)
      else problems.push(...validate(props[key], item, `${path}.${key}`))
    }
    return problems
  }
  if (type === 'array') {
    if (!Array.isArray(value)) return [`${path}: 应为 array`]
    const problems2 = []
    value.forEach((item, i) => problems2.push(...validate(schema.items ?? {}, item, `${path}[${i}]`)))
    return problems2
  }
  if (type === 'string' && typeof value !== 'string') return [`${path}: 应为 string`]
  if (type === 'integer' && (!Number.isSafeInteger(value))) return [`${path}: 应为 integer`]
  if (type === 'boolean' && typeof value !== 'boolean') return [`${path}: 应为 boolean`]
  return problems
}
const checkShape = (label, value) => {
  const problems = validate(organize.output.schema, value)
  check(label, problems.length === 0, problems.join('; '))
}

const docsDir = () => join(root, 'docs')

function seed({ existing = '' } = {}) {
  rmSync(root, { recursive: true, force: true })
  mkdirSync(join(root, 'memories'), { recursive: true })
  mkdirSync(join(docsDir(), 'manuals'), { recursive: true })
  if (existing) writeFileSync(join(docsDir(), '旧文档.md'), existing, 'utf8')
}

/* ================================================================== *
 * 1. 预览制：默认不落盘
 * ================================================================== */
console.log('\n=== 1. 预览制 ===')
seed()
{
  const content = '—— 2026-12-09 ——\n第一行有字。\n\n末行也有字。\n'
  const preview = await call({ action: 'write-docs', path: 'manuals/新文档.md', content })
  check('预览 done:false 不落盘', preview.done === false, JSON.stringify(preview.detail?.slice(0, 120)))
  check('预览阶段文件不存在（一个字节没动）', !existsSync(join(docsDir(), 'manuals', '新文档.md')))
  check('预览报目标绝对路径（docs 树内）', typeof preview.targetPath === 'string' && preview.targetPath.startsWith(docsDir()), String(preview.targetPath))
  check('预览报字节数与 existed:false', preview.bytes === Buffer.byteLength(content, 'utf8') && preview.existed === false, JSON.stringify({ bytes: preview.bytes, existed: preview.existed }))
  check('预览带首行/末行', preview.detail.includes('—— 2026-12-09 ——') && preview.detail.includes('末行也有字'), preview.detail)
  check('预览提示 confirm:true 才真写', preview.detail.includes('confirm'), preview.detail)
  checkShape('write-docs 预览形状过宿主校验', preview)
}

/* ================================================================== *
 * 2. confirm 真写：原子落盘 + SHA256
 * ================================================================== */
console.log('\n=== 2. confirm 真写 ===')
seed()
{
  const content = '# 新记忆文档\n亲写亲存的正文。\n'
  const result = await call({ action: 'write-docs', path: 'manuals/新文档.md', content, confirm: true })
  const file = join(docsDir(), 'manuals', '新文档.md')
  check('confirm 后文件存在且内容一致', existsSync(file) && readFileSync(file, 'utf8') === content)
  check('回报 SHA256 与内容一致', result.sha256 === sha(content), `${result.sha256} vs ${sha(content)}`)
  check('detail 报写好与新文件无需备份', result.done === true && result.detail.includes('写好了') && result.detail.includes('新文件'), result.detail)
  check('真写后无 .bak（新文件不该有备份）', readdirSync(join(docsDir(), 'manuals')).every((n) => !n.includes('.bak-')), JSON.stringify(readdirSync(join(docsDir(), 'manuals'))))
  checkShape('write-docs 真写形状过宿主校验', result)
}

/* ================================================================== *
 * 3. 覆盖已存在：.bak 留存 + 内容一致短路
 * ================================================================== */
console.log('\n=== 3. 覆盖与短路 ===')
seed({ existing: '旧版本正文。\n' })
{
  const content = '新版本正文。\n'
  const result = await call({ action: 'write-docs', path: '旧文档.md', content, confirm: true })
  const baks = readdirSync(docsDir()).filter((n) => n.startsWith('旧文档.md.bak-'))
  check('覆盖时留了 .bak-时间戳', baks.length === 1, JSON.stringify(readdirSync(docsDir())))
  check('备份里是旧内容', baks.length === 1 && readFileSync(join(docsDir(), baks[0]), 'utf8') === '旧版本正文。\n')
  check('detail 报备份路径', result.detail.includes('.bak-') && result.backupPath?.includes('.bak-'), result.detail)
  // 同内容再写：unchanged 一字未动、不留新备份
  const before = readdirSync(docsDir()).length
  const again = await call({ action: 'write-docs', path: '旧文档.md', content, confirm: true })
  check('同内容再写 → unchanged 一字未动', again.done === true && again.detail.includes('完全一致') && again.detail.includes('一字未动'), again.detail)
  check('unchanged 不留新备份', readdirSync(docsDir()).length === before, JSON.stringify(readdirSync(docsDir())))
  checkShape('unchanged 形状过宿主校验', again)
}

/* ================================================================== *
 * 4. 边界拒绝：与 read-docs 同硬边界
 * ================================================================== */
console.log('\n=== 4. 边界拒绝 ===')
seed()
{
  const esc = await call({ action: 'write-docs', path: '../逃逸.md', content: 'x', confirm: true }).then(() => null, (e) => e)
  check('拒绝 ../ 穿越', esc !== null && (String(esc.message).includes('边界之外') || String(esc.message).includes('路径穿越')), String(esc?.message))
  const abs = await call({ action: 'write-docs', path: join(sandbox, '工程目录', 'build.log'), content: 'x', confirm: true }).then(() => null, (e) => e)
  check('拒绝工程绝对路径（cleanDocsRel 口径）', abs !== null, String(abs?.message))
  const backslash = await call({ action: 'write-docs', path: 'manuals\\反斜杠.md', content: 'x', confirm: true }).then(() => null, (e) => e)
  check('拒绝反斜杠路径', backslash !== null, String(backslash?.message))
  const hidden = await call({ action: 'write-docs', path: '.git/config', content: 'x', confirm: true }).then(() => null, (e) => e)
  check('拒绝隐藏文件段（. 开头）', hidden !== null, String(hidden?.message))
}

/* ================================================================== *
 * 5. 父目录不存在：报错不造目录树
 * ================================================================== */
console.log('\n=== 5. 父目录不存在 ===')
seed()
{
  const err = await call({ action: 'write-docs', path: '不存在的目录/新文档.md', content: 'x', confirm: true }).then(() => null, (e) => e)
  check('父目录不存在 → 报错', err !== null && String(err.message).includes('父目录不存在'), String(err?.message))
  check('拒绝时目录树没被顺手创建', !existsSync(join(docsDir(), '不存在的目录')), String(err?.message))
}

/* ================================================================== *
 * 6. 杂项守卫
 * ================================================================== */
console.log('\n=== 6. 杂项守卫 ===')
seed({ existing: '占位。\n' })
{
  mkdirSync(join(docsDir(), 'shared'), { recursive: true })
  const dirErr2 = await call({ action: 'write-docs', path: 'shared', content: 'x', confirm: true }).then(() => null, (e) => e)
  check('目标是目录 → 拒绝', dirErr2 !== null && String(dirErr2.message).includes('目录'), String(dirErr2?.message))
  const empty = await call({ action: 'write-docs', path: '旧文档.md', content: '', confirm: true }).then(() => null, (e) => e)
  check('空 content → 报错', empty !== null && String(empty.message).includes('content'), String(empty?.message))
  const deep = await call({ action: 'write-docs', path: 'a/b/c/d.md', content: 'x', confirm: true }).then(() => null, (e) => e)
  check('超 3 级路径 → 拒绝（与 read-docs 同口径）', deep !== null, String(deep?.message))
}

/* ================================================================== *
 * 7. 收尾
 * ================================================================== */
console.log('\n=== 7. 收尾 ===')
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
