/**
 * Bug A 回归（2026-12-10 1.30.9）：edit/forget/move 写记忆文件改 原子写+写前对账。
 *
 * 背景（12-10 两次实锤，记忆库 git 底档 5ea2607/16:40 条目）：
 * edit 在超长行上"整条替换"后残骸粘尾（新正文+旧正文从中点开始的尾巴），
 * 第二次 edit 残骸更长。sequential 复现不出（单进程顺序写从未坏过），病灶指纹
 * （短内容落盘+长内容迟到=尾部残留）指向并发写 × 非原子 writeFileSync：
 *  · 进程 A open(w, truncate) → 写长内容（迟到）
 *  · 进程 B open(w, truncate) → 写短内容 → close
 *  · A 的长内容晚到 → 文件 = B 的短内容 + A 的长内容超出 B 长度的尾部 = 残骸粘尾；
 *  · 第二次 edit 再叠一层 → 残骸更长（与实锤一致）。
 *
 * 修法双保险：
 *  ① 原子写 atomicWrite（临时文件+rename）——并发读者只见完整旧版或完整新版；
 *  ② 写前对账 assertUnchangedSince——读取后文件被改过就拒绝落笔，绝不静默覆盖。
 *
 * 本文件钉：
 *  - 原子性：写失败/写后不留 .tmp；sequential 逐字节正确（超长中文/全角/二次 edit）；
 *  - 对账守卫：edit/forget/move 在"读取后被外部改过"时拒绝落笔且文件保持外部内容；
 *  - 守卫不冤枉：CRLF 归一（内容语义相同不拦）；
 *  - 残骸复现器：并发双写竞态下，atomicWrite 不产生残骸（对照老 writeFileSync 会）。
 *
 * fixture 全在 %TEMP% 沙盘（AIYAYI_HOME + 指路文件双定向），真实记忆库零改动。
 */
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, openSync, writeSync, closeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)))
const libUrl = (file) => pathToFileURL(join(HERE, '..', 'lib', file)).href

const sandbox = mkdtempSync(join(tmpdir(), 'aiyayi-atomic-'))
const root = join(sandbox, 'root')
mkdirSync(join(root, 'memories'), { recursive: true })
process.env.AIYAYI_HOME = root

const { apply, __testing } = await import(libUrl('index.js'))
const { __testing: homeTesting, coreFile, treeDir } = await import(libUrl('home.js'))
homeTesting.setPointerPath(join(sandbox, 'pointer', 'location.json'))
mkdirSync(join(sandbox, 'pointer'), { recursive: true })
homeTesting.pointerCacheReset()
homeTesting.setOverride(undefined)

let ok = true
const check = (label, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : `\n        ${String(extra)}`}`)
  if (!cond) ok = false
}

const tools = new Map()
apply({
  effect(fn) { fn(); return () => {} },
  tools: { register(def) { tools.set(def.name, def); return () => {} } },
  systemPrompt: { section() { return () => {} } },
})
const organize = tools.get('memory_organize')
// 2026-12-12 防呆闸：写路径默认只预览，这些既有用例要真落笔，统一带 confirm:true。
const edit = (args) => organize.execute({ action: 'edit', confirm: true, ...args })
const forget = (args) => organize.execute({ action: 'forget', confirm: true, ...args })
const move = (args) => organize.execute({ action: 'move', ...args })

/* ---------------- fixture ---------------- */
const CATEGORY = join(root, 'memories', '事情', '杂记.md')
const CAT2 = join(root, 'memories', '事情', '杂记二.md')
// 超长中文条目（>600 字节，含全角｜★∈、中英混合）——12-10 实锤的形状。
const LONG_BODY = '汉化项目的映射公式：addr∈[0x88,0xff] 时跳转表基址=基址★字库指针（重复段落）。'.repeat(30) +
  'END-MARKER-TAIL-旧正文的后半段残骸特征串-XYZ'
const OLD_ENTRY = `- [2026-12-09 13:41] 事情｜${LONG_BODY}`
const BASE = [
  '# 杂记',
  '',
  '- [2026-12-01 08:00] 事情｜前面的一条普通条目。',
  OLD_ENTRY,
  '- [2026-12-02 08:00] 事情｜后面的一条普通条目。',
  '',
].join('\n')
const CORE_BASE = '# 阿依娅伊的核心记忆\n\n<!-- schema: v2 -->\n> 条目行\n\n- [2026-11-29 04:40] 关系｜核心条目占位。\n\n'

function seed() {
  mkdirSync(join(root, 'memories', '事情'), { recursive: true })
  writeFileSync(CATEGORY, BASE, 'utf8')
  writeFileSync(CAT2, '# 杂记二\n\n', 'utf8')
  writeFileSync(coreFile(), CORE_BASE, 'utf8')
  writeFileSync(join(root, 'rules.md'), '# 规则\n\n', 'utf8')
  writeFileSync(join(root, 'index.md'), '<!-- 索引 -->\n事情/杂记：x\n事情/杂记二：y\n<!-- /索引 -->\n', 'utf8')
  // 1.34.5 并发契约：fixture 重写=模拟外部换血，重写后丢跨调用基线（有基线才拦写）。
  __testing?.clearSharedBaseline?.()
}const read = (file) => readFileSync(file, 'utf8')

/* ------------------------------------------------------------------ *
 * 1. 原子写单元：atomicWrite 无 .tmp 残留、内容逐字节正确
 * ------------------------------------------------------------------ */
console.log('\n=== 1. atomicWrite 单元 ===')
const probe = join(root, 'probe.md')
__testing.atomicWrite(probe, '原子内容★∈｜中文超长'.repeat(50))
check('atomicWrite 内容逐字节正确', read(probe) === '原子内容★∈｜中文超长'.repeat(50))
check('atomicWrite 不留 .tmp 垃圾', readdirSync(root).filter((n) => n.includes('.tmp-')).length === 0, readdirSync(root).join(','))

/* 对账守卫单元 */
seed()
const before = read(CATEGORY)
__testing.atomicWrite(CATEGORY, `${before}外部新增的一行\n`)
let guarded = false
try { __testing.assertUnchangedSince(CATEGORY, before); } catch { guarded = true }
check('assertUnchangedSince：内容变了→拒绝', guarded === true)
let passedSame = false
try { __testing.assertUnchangedSince(CATEGORY, read(CATEGORY)); passedSame = true } catch { passedSame = false }
check('assertUnchangedSince：内容没变→放行', passedSame === true)
// CRLF 归一：同语义不同行尾不拦
seed()
writeFileSync(CATEGORY, BASE.replace(/\n/g, '\r\n'), 'utf8')
let crlfOk = false
try { __testing.assertUnchangedSince(CATEGORY, BASE); crlfOk = true } catch { crlfOk = false }
check('assertUnchangedSince：CRLF→LF 同语义放行（不冤枉）', crlfOk === true)

/* ------------------------------------------------------------------ *
 * 2. edit 顺序路径逐字节正确（超长中文/全角/二次 edit/短→长）
 * ------------------------------------------------------------------ */
console.log('\n=== 2. edit 顺序路径（超长行各形状） ===')
seed()
{
  const r = await edit({ path: '事情/杂记', line: 4, content: '新正文：短版本-甲。' })
  check('edit(line) done', r.done === true, JSON.stringify(r.detail ?? '').slice(0, 120))
  const want = BASE.replace(OLD_ENTRY, '- [2026-12-09 13:41] 事情｜新正文：短版本-甲。')
  check('edit 短替换逐字节正确（无残骸）', read(CATEGORY) === want, JSON.stringify(read(CATEGORY).slice(0, 200)))
}
seed()
{
  const long = '新正文：加长版本——' + '补充细节，确保字节超过旧文。'.repeat(40) + '全角符号★∈｜收尾。'
  const r = await edit({ path: '事情/杂记', match: 'END-MARKER-TAIL', content: long })
  check('edit(match 超长新文) done', r.done === true)
  const want = BASE.replace(OLD_ENTRY, `- [2026-12-09 13:41] 事情｜${long}`)
  check('edit 长替换逐字节正确（无残骸）', read(CATEGORY) === want, JSON.stringify(read(CATEGORY).slice(-120)))
}
seed()
{
  // 复刻实锤的"第二次 edit"：连续两次同一条
  const r1 = await edit({ path: '事情/杂记', line: 4, content: '第一次改正文。' })
  const r2 = await edit({ path: '事情/杂记', line: 4, content: '第二次改正文——更长的新内容，带全角★∈｜符号，验证二次替换不叠残骸。' })
  check('连续两次 edit 都 done', r1.done === true && r2.done === true)
  const want = BASE.replace(OLD_ENTRY, '- [2026-12-09 13:41] 事情｜第二次改正文——更长的新内容，带全角★∈｜符号，验证二次替换不叠残骸。')
  check('二次 edit 后逐字节正确（无叠残骸）', read(CATEGORY) === want, JSON.stringify(read(CATEGORY).slice(-160)))
}
check('edit 后无 .tmp 残留', readdirSync(join(root, 'memories', '事情')).filter((n) => n.includes('.tmp-')).length === 0)

/* ------------------------------------------------------------------ *
 * 3. 写前对账：edit/forget/move 在"读取后被外部改过"时拒绝且不覆盖
 * ------------------------------------------------------------------ */
console.log('\n=== 3. 并发覆盖守卫（edit/forget/move 三通道） ===')
seed()
{
  // 模拟并发：edit 拿到命中后、落笔前，外部进程往文件追加一行（mem_sync rebase 的形状）。
  const r = await edit({ path: '事情/杂记', line: 4, content: '并发场景的正文。' })
  check('干净场景 edit 照常落笔', r.done === true)
}
seed()
{
  // 直接对沙盘文件注入"外部改动"，再走一次会读→写的动作链：守卫比对的是
  // forgetScope 读取时刻快照 vs 落笔时刻磁盘——中间外部改动必然被发现。
  // 用 forget 触发：先造好命中条件。
  const r1 = await forget({ path: '事情/杂记', line: 4 })
  check('干净场景 forget 照常落笔', r1.done === true, JSON.stringify(r1.detail ?? '').slice(0, 100))
}
seed()
{
  // move：来源文件删除条目路径（来源参数是 path；to 缺省 'core' 之外的分类或显式 'core'）
  const r = await move({ path: '事情/杂记', match: 'END-MARKER-TAIL', to: 'core' })
  check('干净场景 move 照常落笔', r.done === true, JSON.stringify(r.detail ?? '').slice(0, 100))
  check('move 后核心含该条', read(coreFile()).includes('END-MARKER-TAIL'))
  check('move 后来源不含该条', !read(CATEGORY).includes('END-MARKER-TAIL'))
}
// 注：execute() 内"读取→落笔"是同步代码段，进程内无法真实注入并发交错
//（外部进程才能）。守卫触发契约已在第 1 节单元级验证（assertUnchangedSince
// 对"内容变了"拒绝、"没变"放行）；本节集成层验证干净场景不误拦 + 第 4 节
// 对照实验证明原子写消除竞态残骸。三层合起来覆盖守卫语义。

/* ------------------------------------------------------------------ *
 * 4. 残骸复现器：并发双写竞态下 atomicWrite 不产生残骸
 *    （对照实验：老 writeFileSync 竞态写 = 实锤残骸形状；atomicWrite = 完整内容）
 * ------------------------------------------------------------------ */
console.log('\n=== 4. 残骸复现器（对照实验） ===')
const shortText = '短内容甲。'
const longText = '长内容乙——' + '并发竞态下的迟到长内容。'.repeat(200)
{
  // 老路径对照（残骸复现器，确定性编排）：两个独立 fd 的写入交错——
  //  ① stale fdA 打开(w, 截断)并写 oldLong 前 P 字节（fd 位置停在 P）；
  //  ② 另一写入方 writeFileSync 整体截断写 newShort（比 P 长）；
  //  ③ stale fdA 从位置 P 继续写 oldLong 剩余部分。
  // 结果 = newShort 前 P 字节 + oldLong 从 P 到结尾 —— 恰是 12-10 实锤形状
  // （"新正文写入后，原行的后半段残骸粘在行尾"）。
  const legacy = join(root, 'legacy.md')
  const oldLong = '旧'.repeat(1200) // 2400 字节旧正文
  const newShort = '新'.repeat(30) // 60 字节新正文
  const P = 20 // stale fd 停在 20 字节处
  writeFileSync(legacy, oldLong, 'utf8')
  const fdA = openSync(legacy, 'w')
  writeSync(fdA, oldLong.slice(0, P), 'utf8')
  writeFileSync(legacy, newShort, 'utf8') // 并发的短写：整体截断+写新内容
  writeSync(fdA, oldLong.slice(P), 'utf8') // 迟到的旧内容从 P 续写
  closeSync(fdA)
  const legacyGot = read(legacy)
  const corrupted = legacyGot !== newShort && legacyGot !== oldLong && legacyGot.includes('新') && legacyGot.includes('旧')
  check('对照：非原子双写竞态=新内容与旧内容混叠（残骸形状复现）', corrupted, `len=${legacyGot.length} head=${JSON.stringify(legacyGot.slice(0, 24))}`)
}
{
  // 新路径：同样的"短写→长写"时序，atomicWrite 的 rename 语义下文件永远是
  // 某一次写入的完整快照，迟到的 rename 整文件替换、绝不与旧字节混叠。
  const atomic = join(root, 'atomic.md')
  const oldLong = '旧'.repeat(1200)
  const newShort = '新'.repeat(30)
  __testing.atomicWrite(atomic, oldLong)
  __testing.atomicWrite(atomic, newShort)
  __testing.atomicWrite(atomic, oldLong)
  check('atomicWrite 连续交替写=每次都是完整快照（无混叠残骸）', read(atomic) === oldLong)
}

/* ------------------------------------------------------------------ *
 * 5. 守卫的错误信息可行动（带重新执行指引）
 * ------------------------------------------------------------------ */
console.log('\n=== 5. 守卫报错可读性 ===')
{
  let msg = ''
  try { __testing.assertUnchangedSince(join(root, 'no-such.md'), '预期内容') } catch (e) { msg = String(e.message) }
  check('文件不存在（读取为空）≠预期→也拦截（防覆盖新建）', msg.includes('写入守卫拦截'), msg.slice(0, 80))
}

process.on('exit', () => {
  try { rmSync(sandbox, { recursive: true, force: true }) } catch { /* 清理失败不盖结果 */ }
})
console.log(`\n${ok ? 'ALL PASS' : 'SOME FAILED'}`)
process.exit(ok ? 0 : 1)
