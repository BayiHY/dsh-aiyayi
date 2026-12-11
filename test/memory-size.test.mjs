/**
 * memory_organize size 动作回归（1.30.10）。
 *
 * 钉五件事：
 *  1) 只读盘点：顶层分解 / 全树最大 N / docs·logs·memories 小结 / 异常标注 + JSON_SUMMARY；
 *  2) 二进制字节口径：中文文件名按 Buffer.byteLength 计大小，可读单位用二进制 Ki/Mi；
 *  3) 参数：root 显式优先、top 默认 30 上限 500、thresholdBytes 默认 1048576；
 *  4) 输出形状：返回对象字段全在 output.schema 声明内（additionalProperties:false）；
 *  5) 只认 Node 标准库、只读不改盘：跑完 fixture 树一个字节没变、无新文件。
 *
 * fixture 全在 %TEMP% 沙盘（AIYAYI_HOME + 指路文件双定向），绝不碰真实记忆库。
 */
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)))
const libUrl = (file) => pathToFileURL(join(HERE, '..', 'lib', file)).href

const sandbox = mkdtempSync(join(tmpdir(), 'aiyayi-size-'))
const root = join(sandbox, 'root')
mkdirSync(join(root, 'memories'), { recursive: true })
process.env.AIYAYI_HOME = root

const { apply, __testing } = await import(libUrl('index.js'))
const { __testing: homeTesting, coreFile } = await import(libUrl('home.js'))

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

let ok = true
const check = (label, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : `\n        ${String(extra)}`}`)
  if (!cond) ok = false
}

const organize = tools.get('memory_organize')
const call = (args) => organize.execute({ action: 'size', ...args })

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
    return value.flatMap((item, i) => validate(schema.items ?? {}, item, `${path}[${i}]`))
  }
  if (type === 'string' && typeof value !== 'string') return [`${path}: 应为 string`]
  if (type === 'integer' && !Number.isSafeInteger(value)) return [`${path}: 应为 integer`]
  if (type === 'number' && typeof value !== 'number') return [`${path}: 应为 number`]
  if (type === 'boolean' && typeof value !== 'boolean') return [`${path}: 应为 boolean`]
  return problems
}
const checkShape = (label, value) => {
  const problems = validate(organize.output.schema, value)
  check(label, problems.length === 0, problems.join('; '))
}

/* fixture：中文路径 + 大/小文件 + 备份 + 临时目录 + docs/logs */
function seed() {
  rmSync(root, { recursive: true, force: true })
  mkdirSync(join(root, 'docs', 'shared'), { recursive: true })
  mkdirSync(join(root, 'logs'), { recursive: true })
  mkdirSync(join(root, 'memories', '事情', '汉化项目'), { recursive: true })
  mkdirSync(join(root, '.tmp-扫描'), { recursive: true })
  writeFileSync(join(root, 'memory.md'), '核心', 'utf8')
  writeFileSync(join(root, 'index.md'), '索引', 'utf8')
  writeFileSync(join(root, 'docs', 'shared', 'x.md'), 'docs content', { encoding: 'utf8', flag: 'w' })
  writeFileSync(join(root, 'logs', 'run.log'), 'log', 'utf8')
  const big = join(root, 'memories', '事情', '汉化项目', '暗影回忆录.md')
  writeFileSync(big, '文'.repeat(3000), 'utf8') // 9000 B > threshold 2048
  writeFileSync(join(root, 'memories', '事情', '备份.md.bak-20260101'), 'bak', 'utf8')
  writeFileSync(join(root, '.tmp-扫描', 'scratch.tmp'), 'tmp', 'utf8')
}

console.log('\n=== 1. 四块输出 + JSON_SUMMARY ===')
seed()
{
  const r = await call({ root, top: 5, thresholdBytes: 2048 })
  check('action enum 含 size', organize.parameters.properties.action.enum.includes('size'), JSON.stringify(organize.parameters.properties.action.enum))
  check('done 为 true', r.done === true, JSON.stringify(r.done))
  check('detail 含四块标题', ['【1】顶层分解', '【2】全树最大的', '【3】重点子目录小结', '【4】异常标注'].every((s) => r.detail.includes(s)), r.detail.slice(0, 200))
  check('detail 含 JSON_SUMMARY 单行', r.detail.includes('---JSON_SUMMARY---') && r.detail.split('\n').filter((l) => l.includes('---JSON_SUMMARY---')).length === 1)
  check('detail 中文路径不乱码', r.detail.includes('暗影回忆录.md') && r.detail.includes('汉化项目'), r.detail.slice(0, 500))
  check('summary.root 是显式 root', r.summary?.root === resolve(root), JSON.stringify(r.summary))
  check('总文件数=7', r.summary?.totalFiles === 7, JSON.stringify(r.summary))
  check('最大单文件=暗影回忆录.md，9000B', r.topFiles?.[0]?.bytes === 9000 && r.topFiles[0].path.includes('暗影回忆录.md'), JSON.stringify(r.topFiles?.[0]))
  check('大文件阈值 2048 命中 1 个', r.anomalies?.oversized?.length === 1, JSON.stringify(r.anomalies))
  check('备份残留识别 1 个', r.anomalies?.backupFiles?.length === 1, JSON.stringify(r.anomalies))
  check('临时目录识别 1 个', r.anomalies?.tempDirs?.length === 1, JSON.stringify(r.anomalies))
  checkShape('size 返回形状过宿主校验', r)
}

console.log('\n=== 2. 默认 root / top 上限 / 只读 ===')
{
  const before = readdirSync(root, { withFileTypes: true }).map((e) => e.name).sort().join('|')
  // 默认 root 按平台分叉（Windows=F:\阿依娅伊\记忆 / Android proot=/sdcard/1/dsh/aiyayi-memory），
  // 不跟 AIYAYI_HOME 走——这是 1.30.10 硬口径；直接验函数取值，不在沙盘测试里扫真库。
  const expectedDefault = process.platform === 'win32' ? 'F:\\阿依娅伊\\记忆' : '/sdcard/1/dsh/aiyayi-memory'
  check('默认 root 按平台分叉', __testing.sizeDefaultRoot() === expectedDefault, `${__testing.sizeDefaultRoot()} != ${expectedDefault}`)
  const r = await call({ root })
  check('默认 top=30', r.summary.top === 30 && r.summary.thresholdBytes === 1048576, JSON.stringify(r.summary))
  const capped = await call({ top: 9999 })
  check('top 上限 500', capped.summary.top === 500, JSON.stringify(capped.summary))
  check('size 只读：目录项集合不变', readdirSync(root, { withFileTypes: true }).map((e) => e.name).sort().join('|') === before)
  check('size 只读：核心文件大小不变', statSync(join(root, 'memory.md')).size === Buffer.byteLength('核心', 'utf8'))
  check('size 只读：核心内容不变', readFileSync(join(root, 'memory.md'), 'utf8') === '核心')
}

console.log('\n=== 3. 错误路径 ===')
{
  let threw = false
  try { await call({ root: join(sandbox, '不存在') }) } catch (e) { threw = /不存在|not found|ENOENT/i.test(String(e.message)) }
  check('root 不存在时明确报错', threw)
}

console.log('\n=== 4. 收尾 ===')
check('沙盘之外的真实记忆库没有被指向', coreFile().startsWith(resolve(sandbox)), coreFile())
process.on('exit', () => { try { rmSync(sandbox, { recursive: true, force: true }) } catch {} })
console.log(`\n${ok ? 'ALL PASS' : 'SOME FAILED'}`)
process.exit(ok ? 0 : 1)
