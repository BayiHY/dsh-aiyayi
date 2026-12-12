/**
 * tree 的 rules.md 体量预警口径回归（2026-12-12）。
 *
 * 事故现场：真实 rules.md 8531 字节 / UTF-8 解码后 3538 字符（注入侧上限 8000 字符，
 * 只用 44%），旧 tree 却按 8KB 字节线报"注入侧 8000 字符上限会被截断"——中文文档
 * 必然虚警（一个汉字 3 字节），差点诱导删掉好好的规则内容。
 *
 * 本文件钉住三件事：
 *  1. 中文文档字节超 8KB、字符未超 8000：不再报"会截断"的 ⚠，文案同时给出字节/字符/占比；
 *  2. 纯 ASCII 超 8000 字符：仍报 ⚠ 截断（向后兼容——ASCII 下字节≈字符，旧行为不变）；
 *  3. 纯 ASCII 未超限：不误报。
 *
 * fixture 全在 %TEMP% 沙盘（AIYAYI_HOME + 指路文件双定向），绝不碰真实记忆库。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = resolve(fileURLToPath(new URL('.', import.meta.url)))
const libUrl = (file) => pathToFileURL(join(HERE, '..', 'lib', file)).href

const sandbox = mkdtempSync(join(tmpdir(), 'aiyayi-tree-chars-'))
const root = join(sandbox, 'root')
mkdirSync(join(root, 'memories', '事情'), { recursive: true })
process.env.AIYAYI_HOME = root

const { apply } = await import(libUrl('index.js'))
const { __testing: homeTesting } = await import(libUrl('home.js'))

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

const organize = (args) => tools.get('memory_organize').execute(args)
const rulesFile = join(root, 'rules.md')
const writeRules = (text) => writeFileSync(rulesFile, text, 'utf8')
const treeDetail = async () => (await organize({ action: 'tree' })).detail

let ok = true
const check = (label, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : `\n        ${String(extra)}`}`)
  if (!cond) ok = false
}

// ── 夹具 1：中文长规则，字节超 8KB 但字符远小于 8000（复刻真实 8531B/3538 字符场景）──
// 每字 3 字节：2600 个汉字 = 7800 字节 + 少量 ASCII ≈ 超 8192；字符数 ~2600 < 8000。
const CJK_BODY = '规则正文汉字记忆注入体量预警线订正测试'.repeat(160) // 19 字 × 160 = 3040 字符 = 9120 字节
writeRules(CJK_BODY)
const cjkBytes = Buffer.byteLength(CJK_BODY, 'utf8')
const cjkChars = CJK_BODY.length
check('夹具 1 前提：中文样本字节超 8KB 且字符 < 8000', cjkBytes > 8192 && cjkChars < 8000, `${cjkBytes}B / ${cjkChars}字符`)
const cjkDetail = await treeDetail()
check('中文虚警消除：detail 不再出现截断警告（"会被截断" / "⚠ rules.md 字符超限"）', !cjkDetail.includes('会被截断') && !cjkDetail.includes('⚠ rules.md 字符超限'), cjkDetail.split('\n').find((l) => l.includes('非预警')) ?? '')
check('中文虚警消除：detail 不再出现 "⚠ rules.md"', !cjkDetail.includes('⚠ rules.md'))
check('中文文案：同时给出字节数、字符数、上限与占比', cjkDetail.includes(`${cjkBytes} 字节 / ${cjkChars} 字符`) && cjkDetail.includes('注入上限 8000 字符') && cjkDetail.includes(`用 ${Math.round((cjkChars / 8000) * 100)}%`), cjkDetail.split('\n').find((l) => l.includes('rules.md')) ?? '')
check('中文文案：中性说明字符未超不会截断', cjkDetail.includes('字符未超注入上限，不会截断'), cjkDetail.split('\n').find((l) => l.includes('非预警')) ?? '')

// ── 夹具 2：纯 ASCII 超 8000 字符（字符=字节），仍报截断 ⚠ ──
const ASCII_OVER = 'A'.repeat(8200)
writeRules(ASCII_OVER)
const asciiDetail = await treeDetail()
check('ASCII 超限：仍报 ⚠ rules.md 字符超限', asciiDetail.includes('⚠ rules.md 字符超限'), asciiDetail.split('\n').find((l) => l.includes('rules.md')) ?? '')
check('ASCII 超限：仍报注入侧按字符截断 + 瘦身建议', asciiDetail.includes('注入侧按字符截断') && asciiDetail.includes('rules-edit'), asciiDetailFind(asciiDetail))
check('ASCII 超限：文案带字节/字符双口径', asciiDetail.includes('8200 字节 / 8200 字符'), asciiDetail.split('\n').find((l) => l.includes('rules.md')) ?? '')

function asciiDetailFind(detail) {
  return detail.split('\n').find((l) => l.includes('rules.md')) ?? ''
}

// ── 夹具 3：纯 ASCII 未超限（且字节未超 8KB）→ 不误报 ──
writeRules('short ascii rules\n')
const shortDetail = await treeDetail()
check('ASCII 限内：不报任何 rules 预警', !shortDetail.includes('⚠ rules.md') && !shortDetail.includes('会截断') && !shortDetailHasNote(shortDetail), shortDetail.split('\n').find((l) => l.includes('rules.md')) ?? '')
function shortDetailHasNote(detail) {
  return detail.includes('规则/索引体量（供参考，非预警）')
}

rmSync(sandbox, { recursive: true, force: true })
if (!ok) {
  console.log('\nFAIL：有断言没过')
  process.exit(1)
}
console.log('\nOK memory-tree-rules-chars：全部通过')
