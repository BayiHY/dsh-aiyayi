/**
 * 记忆结构优化一期（2026-12-19）验收：分类树不限深度 + 每级 index.md 不污染检索。
 *
 * 覆盖：
 *  V1 四级/五级路径 remember 成功、recall 搜得到、单档案 read 成功；
 *  V2 三级/四级目录内 index.md：tree 不报污染、index-check 不报孤儿、clean 拒绝删、recall 不当条目命中；
 *  V3 junction/symlink 环：递归在大数护栏/去重处停，不无限递归；
 *  V4 原有三级档案 recall/check/index-check 行为不变（回归钉）；
 *  V5 docs/ 侧深度放宽：cleanDocsRel 多级路径可读写、collectDocsTree 下钻更深。
 *
 * fixture 全在 %TEMP% 沙盘（AIYAYI_HOME + 指路文件双定向），绝不碰真实记忆库。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, existsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)))
const libUrl = (file) => pathToFileURL(join(HERE, '..', 'lib', file)).href

const sandbox = mkdtempSync(join(tmpdir(), 'aiyayi-unlimited-depth-'))
const root = join(sandbox, 'root')
mkdirSync(join(root, 'memories'), { recursive: true })
mkdirSync(join(root, 'docs'), { recursive: true })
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

const organize = tools.get('memory_organize')
const remember = tools.get('remember')
const recall = (args) => tools.get('recall').execute(args)
const call = (args) => organize.execute(args)
const read = (p) => readFileSync(p, 'utf8')
const memFile = (rel) => join(root, 'memories', ...rel.split('/')) + '.md'

let ok = true
const check = (label, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : `\n        ${String(extra)}`}`)
  if (!cond) ok = false
}

try {
  /* ================= V1 四级/五级路径 ================= */
  console.log('\n=== V1 四级/五级路径写入·检索·读取 ===')
  const p4 = '事情/汉化项目/暗影回忆录/字库字形'
  const p5 = '事情/汉化项目/暗影回忆录/字库字形/slot19寻址'
  const r4 = await remember.execute({ kind: '事情', content: '四级路径写入探针：格子重验方法', path: p4 })
  check('V1 四级 remember 成功', r4.saved === true, JSON.stringify(r4))
  check('V1 四级文件真实落盘', existsSync(memFile(p4)), memFile(p4))
  const r5 = await remember.execute({ kind: '事情', content: '五级路径写入探针：slot19 半字页寻址', path: p5 })
  check('V1 五级 remember 成功', r5.saved === true, JSON.stringify(r5))
  check('V1 五级文件真实落盘', existsSync(memFile(p5)), memFile(p5))
  const hit4 = await recall({ query: '格子重验方法' })
  check('V1 四级 recall 搜得到', hit4.total >= 1 && hit4.entries.some((e) => String(e.where).includes('字库字形')), JSON.stringify(hit4))
  const hit5 = await recall({ query: 'slot19 半字页寻址' })
  check('V1 五级 recall 搜得到', hit5.total >= 1 && hit5.entries.some((e) => String(e.where).includes('slot19寻址')), JSON.stringify(hit5))
  const rd4 = await call({ action: 'read', path: p4 })
  check('V1 单档案 read 四级成功', rd4.done === true && rd4.detail.includes('格子重验方法'), JSON.stringify(rd4).slice(0, 300))
  const rd5 = await call({ action: 'read', path: p5 })
  check('V1 单档案 read 五级成功', rd5.done === true && rd5.detail.includes('slot19 半字页寻址'), JSON.stringify(rd5).slice(0, 300))

  /* listTreeFiles 直接验：多级都在 */
  const { __testing: memTesting } = await import(libUrl('index.js'))
  const listed = memTesting.listTreeFiles()
  check('V1 listTreeFiles 含四级/五级', listed.includes(p4) && listed.includes(p5), JSON.stringify(listed))

  /* ================= V2 各级 index.md 不污染 ================= */
  console.log('\n=== V2 目录内 index.md 豁免 ===')
  // 在三级/四级目录放 index.md
  const idx3path = join(root, 'memories', '事情', '汉化项目', 'index.md')
  const idx4path = join(root, 'memories', '事情', '汉化项目', '暗影回忆录', 'index.md')
  writeFileSync(idx3path, '# 三级索引\n- 暗影回忆录：四级主题入口\n', 'utf8')
  writeFileSync(idx4path, '# 四级索引\n- 字库字形：五级主题入口\n', 'utf8')

  // recall 不把 index.md 当条目命中（索引里写个诱饵词）
  writeFileSync(idx4path, '# 四级索引\n- 字库字形：诱饵词独角兽索引行\n', 'utf8')
  const idxHit = await recall({ query: '诱饵词独角兽索引行' })
  check('V2 recall 不把目录内 index.md 当条目命中', idxHit.total === 0, JSON.stringify(idxHit))

  // listTreeFiles 排除 index.md
  const listed2 = memTesting.listTreeFiles()
  check('V2 listTreeFiles 不含任何 index 档案', !listed2.some((x) => x === '事情/汉化项目/index' || x === '事情/汉化项目/暗影回忆录/index'), JSON.stringify(listed2))

  // tree 不报污染（索引文件不在分类档案体检面里）
  const tree = await call({ action: 'tree' })
  check('V2 tree 输出不含 index 档案的污染告警', !tree.detail.includes('事情/汉化项目/index') && !tree.detail.includes('暗影回忆录/index'), tree.detail.slice(0, 600))

  // index-check 不报孤儿（索引文件被排除在 files，不进 orphans）
  const ic = await call({ action: 'index-check' })
  check('V2 index-check 不把目录内 index.md 报孤儿', !ic.orphans.some((x) => x.includes('/index') || x.endsWith('index')), JSON.stringify(ic.orphans))

  // clean 拒绝删目录内 index.md
  let cleanRejected = false
  try {
    await call({ action: 'clean', path: '事情/汉化项目/index', confirm: true })
  } catch (e) {
    cleanRejected = /index\.md|索引|不是条目档案|拒绝清理/.test(String(e?.message ?? e))
  }
  check('V2 clean 拒绝删目录内 index.md', cleanRejected, 'clean 未抛拒绝错误')
  check('V2 索引文件内容未被 clean 改动', read(idx3path).includes('三级索引') && read(idx4path).includes('诱饵词独角兽索引行'))

  /* ================= V3 junction 环防护 ================= */
  console.log('\n=== V3 junction/symlink 环防护 ===')
  // 在 memories 下建环：事情/环测试/loop -> 事情/环测试（指回自身父目录）
  const loopDir = join(root, 'memories', '事情', '环测试')
  mkdirSync(loopDir, { recursive: true })
  writeFileSync(join(loopDir, '普通.md'), '- [2026-12-19 20:00] 事情｜环测试里的普通条目\n', 'utf8')
  let loopMade = false
  try {
    symlinkSync(loopDir, join(loopDir, 'loop'), 'junction')
    loopMade = true
  } catch (e) {
    // Windows 无管理员权限时 junction 可能失败，降级 directory symlink
    try { symlinkSync(loopDir, join(loopDir, 'loop'), 'dir'); loopMade = true } catch {}
  }
  // Android /sdcard（FUSE）拒 symlink/junction（EACCES）——环境不支持时 SKIP
  // 环测试（环防护逻辑在支持 symlink 的平台上已验），不置 FAIL。
  if (loopMade) {
    console.log('PASS  V3 环链接创建')
  } else {
    console.log('SKIP  V3 环链接创建——环境不支持 junction/symlink（Android FUSE 拒 symlink），环防护逻辑在 Windows 机已验')
  }
  if (loopMade) {
    let listedOk = true
    let listedLoop = null
    try {
      listedLoop = memTesting.listTreeFiles()
    } catch (e) {
      listedOk = false
    }
    check('V3 listTreeFiles 遇环不无限递归/不抛错', listedOk && Array.isArray(listedLoop))
    check('V3 环下普通档案仍可搜到（去重没漏扫正常文件）', Array.isArray(listedLoop) && listedLoop.includes('事情/环测试/普通'), JSON.stringify(listedLoop))
    const hitLoop = await recall({ query: '环测试里的普通条目' })
    check('V3 recall 遇环正常返回', hitLoop.total >= 1, JSON.stringify(hitLoop).slice(0, 200))
  }

  /* ================= V4 原有三级回归 ================= */
  console.log('\n=== V4 三级档案回归 ===')
  const p3 = '用户/口味/饮食'
  await remember.execute({ kind: '用户', content: '他偏爱清淡口味三级回归', path: p3 })
  const hit3 = await recall({ query: '偏爱清淡口味三级回归' })
  check('V4 三级 recall 照常命中', hit3.total >= 1, JSON.stringify(hit3))
  const chk = await call({ action: 'check' })
  check('V4 check 照常返回（无崩溃）', Array.isArray(chk.overlong) || typeof chk === 'object', JSON.stringify(chk).slice(0, 200))
  const ic2 = await call({ action: 'index-check' })
  check('V4 index-check 照常返回（无崩溃）', Array.isArray(ic2.orphans) && Array.isArray(ic2.dead), JSON.stringify(ic2).slice(0, 200))

  /* ================= V5 docs 侧深度放宽 ================= */
  console.log('\n=== V5 docs/ 侧深度放宽 ===')
  const docsRel = 'shared/projects/深层/更深层/末级文档'
  // write-docs 有防手滑造目录守卫：父目录须先存在（与深度无关），这里预建以专注验深度放宽
  mkdirSync(join(root, 'docs', 'shared', 'projects', '深层', '更深层'), { recursive: true })
  const wd = await call({ action: 'write-docs', path: docsRel, content: '# 深层文档\n五级 docs 路径测试\n', confirm: true })
  check('V5 write-docs 多级路径成功', wd.done === true, JSON.stringify(wd).slice(0, 300))
  const rd = await call({ action: 'read-docs', path: docsRel })
  check('V5 read-docs 多级路径成功', rd.done === true && rd.detail.includes('五级 docs 路径测试'), JSON.stringify(rd).slice(0, 300))
  const treeDocs = await call({ action: 'read-docs' })
  check('V5 collectDocsTree 下钻到深层目录', treeDocs.detail.includes('更深层'), treeDocs.detail.slice(0, 600))

  console.log(`\n===== 总结：${ok ? '全部 PASS' : '有 FAIL'} =====`)
} finally {
  rmSync(sandbox, { recursive: true, force: true })
}

process.exit(ok ? 0 : 1)
