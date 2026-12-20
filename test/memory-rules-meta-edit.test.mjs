/**
 * 1.30.5 A4/A5 测试：rules.md 元规则编辑通道（rules-edit mode:"meta"）
 * + 软闸门（未先 read 就写 rules.md → 返回带 warning，不阻断）。
 *
 * 钉住的契约：
 *  1) meta 可改注释块契约文字（整块替换语义、先预览后 confirm）；
 *  2) schema: v2 标记行焊死——正文里写标记行被拒、标记行始终原位保留；
 *  3) 段落区间照旧不受影响（meta 后 rules-edit 段落编辑照常工作）；
 *  4) 软闸门：会话内没 read 过 rules → rules-edit 成功返回带 warning；
 *     read 过 → 无 warning；拿不到会话上下文（exec.agent 缺失）→ 静默跳过。
 * fixture 全在 %TEMP% 沙盘（AIYAYI_HOME + 指路文件双定向），零真库写入。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)))
const libUrl = (file) => pathToFileURL(join(HERE, '..', 'lib', file)).href

const sandbox = mkdtempSync(join(tmpdir(), 'aiyayi-meta-'))
const root = join(sandbox, 'root')
mkdirSync(join(root, 'memories'), { recursive: true })
process.env.AIYAYI_HOME = root

const { apply } = await import(libUrl('index.js'))
const { __testing: homeTesting, coreFile, rulesFile } = await import(libUrl('home.js'))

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

const organize = tools.get('memory_organize')
const call = (args, exec) => organize.execute(args, exec)
const read = (file) => readFileSync(file, 'utf8')

const RULES_SEED = [
  '# 阿依娅伊的行为规则',
  '',
  '<!-- schema: v2 -->',
  '<!-- 规则文件：成段说明文字非条目，随每轮注入；手动可改，move to:"rules" 升格；健康度不按条目口径。',
  '     只记个性化增量——智能体预设里已提过的不重复；原始叙事在记忆库 git 底档。 -->',
  '',
  '【关系准则】',
  '关系不设收口：对任务收口是对的，对关系收口是错的。',
  '',
].join('\n')

let ok = true
const check = (label, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : `\n        ${String(extra)}`}`)
  if (!cond) ok = false
}

const seed = () => {
  rmSync(root, { recursive: true, force: true })
  mkdirSync(join(root, 'memories'), { recursive: true })
  writeFileSync(coreFile(), '# 核心记忆\n\n<!-- schema: v2 -->\n- [2026-12-01 10:00] 事情｜种子条目。\n', 'utf8')
  writeFileSync(rulesFile(), RULES_SEED, 'utf8')
}
const fakeExec = (sessionId) => (sessionId ? { agent: { session: { id: sessionId } } } : undefined)

console.log('=== A4-1: meta 预览与 confirm ===')
seed()
{
  const before = read(rulesFile())
  const preview = await call({ action: 'rules-edit', mode: 'meta', content: '规则文件：成段说明文字非条目，随每轮注入。\n     编辑前先读本注释块（使用契约）；健康度不按条目口径。' })
  check('meta 无 confirm → 预览不落盘', preview.done === false && preview.detail.includes('预览') && preview.detail.includes('confirm'), JSON.stringify(preview.detail?.slice(0, 120)))
  check('meta 预览阶段文件逐字节没动', read(rulesFile()) === before)
  const result = await call({ action: 'rules-edit', mode: 'meta', content: '规则文件：成段说明文字非条目，随每轮注入。\n     编辑前先读本注释块（使用契约）；健康度不按条目口径。', confirm: true })
  check('meta confirm → 整块替换成功', result.done === true, JSON.stringify(result.detail?.slice(0, 120)))
  const after = read(rulesFile())
  check('meta 后 schema 标记行原位保留', after.includes('<!-- schema: v2 -->'), after.slice(0, 200))
  check('meta 后新契约文字进了注释块', after.includes('编辑前先读本注释块（使用契约）'), after.slice(0, 300))
  check('meta 后段落原样（不伤段落区间）', after.includes('【关系准则】\n关系不设收口：对任务收口是对的，对关系收口是错的。'), after)
  check('meta 后注释块有收尾 --> 且标记行完整', after.includes('<!-- schema: v2 -->') && /-->\n/.test(after.slice(after.indexOf('<!-- schema: v2 -->'))) && !after.includes('\n -->\n'), JSON.stringify(after.slice(0, 240)))
  check('meta 返回带 SHA256 对账', typeof result.beforeSha256 === 'string' && result.beforeSha256.length === 64 && result.afterSha256 !== result.beforeSha256, JSON.stringify(result))
}

console.log('=== A4-2: schema 标记行焊死 ===')
seed()
{
  // 正文里写标记行 → 拒绝
  const r = await call({ action: 'rules-edit', mode: 'meta', content: '<!-- schema: v9 -->\n冒充标记', confirm: true })
  check('meta 正文带 schema 标记行 → 拒绝不动', r.done === false && read(rulesFile()) === RULES_SEED, JSON.stringify(r.detail?.slice(0, 120)))
  // 段落编辑仍然摸不到注释块（旧红线不回归）
  const r2 = await call({ action: 'rules-edit', match: 'schema: v2 -->', content: 'hack', confirm: true })
  check('meta 外的段落编辑仍摸不到注释块', r2.done === false && read(rulesFile()) === RULES_SEED, JSON.stringify(r2.detail?.slice(0, 100)))
  // 无注释块文件
  writeFileSync(rulesFile(), '# 只有标题\n\n【一段】\n内容。\n', 'utf8')
  const r3 = await call({ action: 'rules-edit', mode: 'meta', content: 'x' })
  check('无注释块 → meta 明确报无目标', r3.done === false && r3.detail.includes('没有头注释块'), JSON.stringify(r3.detail))
  seed()
}

console.log('=== A4-3: 软闸门（未先 read → warning）===')
seed()
{
  // 有会话上下文、没 read 过 → warning
  const r = await call({ action: 'rules-edit', match: '【关系准则】', content: '【关系准则】\n关系不设收口：对任务收口是对的，对关系收口是错的。\n软闸门版。', confirm: true }, fakeExec('session-meta-1'))
  check('未先 read → 返回带 warning（不阻断）', r.done === true && typeof r.warning === 'string' && r.warning.includes('先读'), JSON.stringify(r.warning))
  // 同会话 read rules 后再写 → 无 warning
  await call({ action: 'read', path: 'rules' }, fakeExec('session-meta-1'))
  const r2 = await call({ action: 'rules-edit', match: '【关系准则】', content: '【关系准则】\n关系不设收口：对任务收口是对的，对关系收口是错的。\n读后写版。', confirm: true }, fakeExec('session-meta-1'))
  check('read 过再写 → 无 warning', r2.done === true && r2.warning === undefined, JSON.stringify(r2.warning))
  // 另一个会话没读过 → 又有 warning（会话粒度）
  const r3 = await call({ action: 'rules-edit', match: '【关系准则】', content: '【关系准则】\n关系不设收口：对任务收口是对的，对关系收口是错的。\n另会话版。', confirm: true }, fakeExec('session-meta-2'))
  check('会话粒度：另一会话未读 → 又带 warning', r3.done === true && typeof r3.warning === 'string', JSON.stringify(r3.warning))
  // 无会话上下文（测试/旧宿主）→ 静默跳过，无 warning 无炸
  const r4 = await call({ action: 'rules-edit', match: '【关系准则】', content: '【关系准则】\n关系不设收口：对任务收口是对的，对关系收口是错的。\n无上下文版。', confirm: true }, undefined)
  check('无会话上下文 → 静默跳过软闸门', r4.done === true && r4.warning === undefined, JSON.stringify(r4.warning?.slice(0, 80)))
}

rmSync(sandbox, { recursive: true, force: true })
console.log(ok ? 'A4/A5 全部通过' : 'A4/A5 有失败')
process.exit(ok ? 0 : 1)
