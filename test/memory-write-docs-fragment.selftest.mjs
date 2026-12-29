import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'
const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)))
const libUrl = (file) => pathToFileURL(join(HERE, '..', 'lib', file)).href
const sandbox = mkdtempSync(join(tmpdir(), 'aiyayi-writedocs-frag-'))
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
apply({ effect(fn){ fn(); return () => {} }, tools: { register(def){ tools.set(def.name, def); return () => {} } }, systemPrompt: { section(){ return () => {} } } })
const organize = tools.get('memory_organize')
const call = (args) => organize.execute(args)
const sha = (t) => createHash('sha256').update(Buffer.from(String(t??''), 'utf8')).digest('hex')
function validate(schema, value, path='$') {
  const problems=[]
  if (schema.type==='object') {
    if (value===null||typeof value!=='object'||Array.isArray(value)) return [`${path}: 应为 object`]
    for (const k of schema.required ?? []) if (value[k]===undefined) problems.push(`${path}.${k}: required 缺失`)
    const props = schema.properties ?? {}
    for (const [k,v] of Object.entries(value)) { if (props[k]===undefined) problems.push(`${path}.${k}: output.schema 未声明`); else problems.push(...validate(props[k], v, `${path}.${k}`)) }
    return problems
  }
  if (schema.type==='array') { if(!Array.isArray(value)) return [`${path}: 应为 array`]; const p=[]; value.forEach((v,i)=>p.push(...validate(schema.items??{}, v, `${path}[${i}]`))); return p }
  if (schema.type==='string' && typeof value!=='string') return [`${path}: 应为 string`]
  if (schema.type==='integer' && !Number.isSafeInteger(value)) return [`${path}: 应为 integer`]
  if (schema.type==='boolean' && typeof value!=='boolean') return [`${path}: 应为 boolean`]
  return problems
}
let ok=true
const check=(label,cond,extra='')=>{ console.log(`${cond?'PASS':'FAIL'}  ${label}${cond?'':'\n        '+String(extra)}`); if(!cond) ok=false }
const docsDir = () => join(root, 'docs')
mkdirSync(join(docsDir(), 'manuals'), { recursive: true })

console.log('\n=== 1. 新建（无需先 read-docs） ===')
{
  const content='# 新建文档\n第一行。\n'
  const r=await call({ action:'write-docs', path:'manuals/new.md', content, confirm:true })
  check('新建无需先读、直接 confirm 落盘', r.done===true && readFileSync(join(docsDir(),'manuals','new.md'),'utf8')===content, JSON.stringify(r))
  check('新建没留 .bak', readdirSync(join(docsDir(),'manuals')).every(n=>!n.includes('.bak-')))
  check('新建 SHA 对账', r.sha256===sha(content))
  check('新建回执过 output schema', validate(organize.output.schema, r).length===0, validate(organize.output.schema, r).join('; '))
}

console.log('\n=== 2. 覆盖整文 ===')
{
  const before=readFileSync(join(docsDir(),'manuals','new.md'),'utf8')
  const content='# 覆盖后\n新正文。\n'
  const r=await call({ action:'write-docs', path:'manuals/new.md', content, confirm:true })
  check('覆盖后内容一致', readFileSync(join(docsDir(),'manuals','new.md'),'utf8')===content)
  const baks=readdirSync(join(docsDir(),'manuals')).filter(n=>n.includes('.bak-'))
  check('覆盖自动留 .bak 且备份旧内容', baks.length===1 && readFileSync(join(docsDir(),'manuals',baks[0]),'utf8')===before, JSON.stringify(baks))
  check('覆盖回执过 output schema', validate(organize.output.schema, r).length===0, validate(organize.output.schema, r).join('; '))
}

console.log('\n=== 3. fragment 预览不落盘 + confirm 落盘 ===')
{
  const before='# 标题\nalpha beta alpha\n尾行\n'
  const file=join(docsDir(),'manuals','frag.md')
  writeFileSync(file, before, 'utf8')
  const p=await call({ action:'write-docs', path:'manuals/frag.md', fragment:true, match:'beta', content:'BETA' })
  check('预览 done:false', p.done===false, JSON.stringify(p.detail))
  check('预览不落盘', readFileSync(file,'utf8')===before)
  check('预览含旧/新片段+上下文', p.detail.includes('旧片段：beta') && p.detail.includes('新片段：BETA') && p.detail.includes('上下文：'))
  check('预览回执过 output schema', validate(organize.output.schema, p).length===0, validate(organize.output.schema, p).join('; '))
  const r=await call({ action:'write-docs', path:'manuals/frag.md', fragment:true, match:'beta', content:'BETA', confirm:true })
  const after='# 标题\nalpha BETA alpha\n尾行\n'
  check('confirm 落盘只换片段', readFileSync(file,'utf8')===after, readFileSync(file,'utf8'))
  check('SHA 前后对账', r.beforeSha256===sha(before) && r.sha256===sha(after), JSON.stringify({before:r.beforeSha256,after:r.sha256}))
  const baks=readdirSync(join(docsDir(),'manuals')).filter(n=>n.startsWith('frag.md.bak-'))
  check('fragment 自动 .bak 备份旧内容', baks.length===1 && readFileSync(join(docsDir(),'manuals',baks[0]),'utf8')===before, JSON.stringify(baks))
  check('fragment 真写回执过 output schema', validate(organize.output.schema, r).length===0, validate(organize.output.schema, r).join('; '))
}

console.log('\n=== 4. 多次命中拒绝 ===')
{
  const before='# 标题\nalpha beta alpha\n尾行\n'
  const file=join(docsDir(),'manuals','multi.md')
  writeFileSync(file, before, 'utf8')
  const r=await call({ action:'write-docs', path:'manuals/multi.md', fragment:true, match:'alpha', content:'X', confirm:true })
  check('多次命中拒绝且一个字节没动', r.done===false && readFileSync(file,'utf8')===before && r.detail.includes('命中 2 次'), JSON.stringify(r.detail))
  check('拒绝回执过 output schema', validate(organize.output.schema, r).length===0, validate(organize.output.schema, r).join('; '))
}

console.log('\n=== 5. 替换后整文档为空拒绝 ===')
{
  const file=join(docsDir(),'manuals','empty.md')
  writeFileSync(file, 'ONLY', 'utf8')
  const r=await call({ action:'write-docs', path:'manuals/empty.md', fragment:true, match:'ONLY', content:'', confirm:true })
  check('整文档为空拒绝、未落盘', r.done===false && readFileSync(file,'utf8')==='ONLY' && r.detail.includes('整份文档为空'), JSON.stringify(r.detail))
}

console.log('\n=== 6. 0 命中 / 不存在文档拒绝 ===')
{
  const file=join(docsDir(),'manuals','zero.md')
  writeFileSync(file, 'hello', 'utf8')
  const r=await call({ action:'write-docs', path:'manuals/zero.md', fragment:true, match:'MISS', content:'X', confirm:true })
  check('0 命中拒绝', r.done===false && readFileSync(file,'utf8')==='hello' && r.detail.includes('0 命中'), JSON.stringify(r.detail))
  let threw=false
  try { await call({ action:'write-docs', path:'manuals/not-exist.md', fragment:true, match:'a', content:'b' }) } catch(e) { threw=String(e.message).includes('不存在') }
  check('新建文档不能用 fragment', threw)
}
console.log('\n'+(ok?'ALL PASS':'SOME FAILED'))
rmSync(sandbox,{recursive:true,force:true})
if(!ok) process.exitCode=1

