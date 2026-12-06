/**
 * [收口巡查] 真实引擎档案回归（1.29.1 多帧解码修复，2026-12-06 建）。
 *
 * 背景：引擎写的是"拼接多帧 zstd"容器（@deepseek-ai/dsh-session-persistence-jsonl
 * 的 concatenated-frame container），1.29.0 及之前插件用一次性 zstdDecompressSync
 * 解整个 buffer——Windows/老 Node 只解出第 1 帧（头部帧，仅 1 行 session 头），
 * time/tool/call 行全在后续帧 → 判 idleHours=null → 候选全被"证据不足"拦掉，
 * 巡查三腿（A 腿清单/B 腿复活/proactive 代投）全空。1.29.1 起走引擎同口径
 * 逐帧解码（scanZstdFrames + 逐帧 zstdDecompressSync，撕裂尾帧前缀恢复）。
 *
 * 本文件的回归数据是真实引擎档案（test/fixtures/closure-patrol/ 下三份，
 * 2026-12-06 取自家里机 /root/.dsh-launch/sessions/--sdcard-1-dsh--/），
 * 不再允许只用构造单帧样本（李浩 2026-12-06 修复要求 P0-2）：
 *   - session-effortskip-20261206-ce71d0ca：23 帧/58 行/turns=1/尾部落过 remember（已收口）
 *   - session-effortprobe-20261206-1f41e625：3 帧/8 行/turns=1/无工具行（疑似未收口）
 *   - session-817990af-6eca-4e20-a415-6a741bc4dafd：382 帧/922 行/turns=47/尾部落过 remember（已收口）
 * 档案为会话记录（prompt/回复文本），无 token/凭据字段；敏感扫描 2026-12-06
 * 执行过（sk-/ghp_/npm_/kv-secret/私钥全零命中，gitee/gitcode 仅词语提及）。
 *
 * 覆盖：① 解码器单元（多帧行数>首帧行数、time/tool 行可读、单帧兼容、撕裂
 * 尾帧、坏输入报错）② 真实档案扫描（closureTurns 取到真实落盘轮）③ 端到端
 * （mock sessionsDir 指向 fixtures → collectSuspects 产出注入候选 + 扫描运行账
 * lastScanRun 计数正确）④ 判据正典 v4（解码修复 bump 版本作废旧缓存）。
 */
import { mkdirSync, rmSync, existsSync, readFileSync, writeFileSync, readdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'

const tmp = join(tmpdir(), 'aiyayi-closure-patrol-real')
rmSync(tmp, { recursive: true, force: true })
mkdirSync(tmp, { recursive: true })
process.env.AIYAYI_HOME = tmp

const mod = await import('../lib/closure-patrol.js')
const { setRoot } = await import('../lib/home.js')
setRoot(tmp)
const {
  CLOSURE_CRITERIA,
  scanZstdFrames,
  decodeZstdArchive,
  scanArchiveFile,
  judgeClosure,
  collectSuspects,
  buildFirstTurnNotice,
  __resetForTest,
} = mod

let ok = true
let pass = 0
let fail = 0
const check = (label, cond, extra = '') => {
  if (cond) pass++
  else fail++
  console.log((cond ? 'PASS' : 'FAIL') + '  ' + label + (cond ? '' : '   ' + extra))
}

/* ---------- fixtures 事实锚（引擎实写档案，数值 2026-12-06 逐帧核实） ---------- */

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'closure-patrol')
const ANCHORS = {
  'session-effortskip-20261206-ce71d0ca': { bytes: 161861, frames: 23, firstFrameLines: 1, totalLines: 58, turns: 1, toolRows: 8, closureTurns: [1], suspect: false },
  'session-effortprobe-20261206-1f41e625': { bytes: 1345, frames: 3, firstFrameLines: 1, totalLines: 8, turns: 1, toolRows: 0, closureTurns: [], suspect: true },
  'session-817990af-6eca-4e20-a415-6a741bc4dafd': { bytes: 1138202, frames: 382, firstFrameLines: 1, totalLines: 922, turns: 47, toolRows: 84, closureTurns: [1, 12, 13, 14, 15, 17, 18, 19, 20, 21, 28, 32, 44, 45, 46, 47], suspect: false },
}

check('fixtures 三份真实档案在盘上', Object.keys(ANCHORS).every((dir) => existsSync(join(FIXTURES, dir, 'session.v4.jsonl.zstd'))),
  JSON.stringify(Object.keys(ANCHORS).filter((dir) => !existsSync(join(FIXTURES, dir, 'session.v4.jsonl.zstd')))))

/* ---------- 1. 解码器单元（引擎同口径） ---------- */

const ONE_SHOT_QUIRK = (() => {
  // 环境事实记录：one-shot zstdDecompressSync 在本机 Node 24.22.1 恰好能吞拼接流
  // （引擎兼容的 Windows/老 Node 只出首帧）。逐帧解码不赌这个跨版本行为。
  try {
    const buf = readFileSync(join(FIXTURES, 'session-effortskip-20261206-ce71d0ca', 'session.v4.jsonl.zstd'))
    return zstdDecompressSync(buf).toString('utf8').split('\n').filter((l) => l.trim()).length
  } catch {
    return -1
  }
})()

for (const [dir, anchor] of Object.entries(ANCHORS)) {
  const buf = readFileSync(join(FIXTURES, dir, 'session.v4.jsonl.zstd'))
  check(`[${dir.slice(0, 22)}] 帧扫描=引擎实写帧数 ${anchor.frames}`, scanZstdFrames(buf).frames.length === anchor.frames, String(scanZstdFrames(buf).frames.length))
  const text = decodeZstdArchive(buf)
  const lines = text.split('\n').filter((l) => l.trim())
  check(`[${dir.slice(0, 22)}] 多帧解码行数 ${anchor.totalLines}（首帧仅 ${anchor.firstFrameLines} 行）`, lines.length === anchor.totalLines && lines.length > anchor.firstFrameLines, String(lines.length))
  // time 行与 tool/call 行可读（多帧修复的直接证据——首帧只有 session 头，两者都在后续帧）。
  const parseable = lines.map((l) => { try { return JSON.parse(l) } catch { return null } })
  check(`[${dir.slice(0, 22)}] 全部行 JSON 可解析`, parseable.every((e) => e && typeof e === 'object'))
  const timeRows = parseable.filter((e) => Number.isFinite(e.time)).length
  const toolRows = parseable.filter((e) => e.type === 'tool/call' && typeof e.data?.name === 'string').length
  check(`[${dir.slice(0, 22)}] time 行 ${anchor.toolRows > 0 ? '与' : '和'} tool/call 行在后续帧可读`, timeRows > anchor.firstFrameLines && toolRows === anchor.toolRows, `time=${timeRows} tool=${toolRows}`)
}

// 单帧输入天然走同一路径（旧式单帧压缩档案兼容——手机侧反例的兼容口径）。
{
  const single = zstdCompressSync(Buffer.from('{"type":"session","version":4,"agentPreset":"aiyayi"}\n{"type":"turn/end","seq":1,"time":1,"data":{"turn":1}}\n'))
  const text = decodeZstdArchive(single)
  check('单帧档案同路径解码（2 行全出）', text.split('\n').filter((l) => l.trim()).length === 2)
}

// 撕裂尾帧：完整帧 + 断尾（引擎 append 中断形态=流在帧内被 EOF 截断）→
// 完整行保留、半行丢弃。注意：撕裂帧的"半行"在压缩层内部，不能往字节流后拼
// 明文杂料（那不是合法 zstd 流，magic 校验会正确报错——这本身也是坏输入用例）。
// flush 语义（引擎 decompressZstdPrefix 口径）：ZSTD_e_flush 只吐"上一个块边界"
// 之前的数据——单块帧截断时末块整块扣住，恢复输出可能只有前序帧内容；多块帧
// 才能恢复出部分行。两种形态都验（多块用 ~200KB 输入逼 zstd 分块）。
{
  const frameA = zstdCompressSync(Buffer.from('{"type":"session","version":4,"agentPreset":"aiyayi"}\n'))
  const frameB = zstdCompressSync(Buffer.from('{"type":"turn/end","seq":1,"time":5,"data":{"turn":1}}\n{"type":"turn/end","seq":2,"time":6,"data":{"turn":2}}\n'))
  const full = Buffer.concat([frameA, frameB])
  const torn = Buffer.concat([frameA, frameB.subarray(0, frameB.length - 10)])
  // 断尾落在末块内任意位置——帧扫描确认 tornStart 被识别，再验解码不炸且只出完整行。
  const scan = scanZstdFrames(torn)
  check('撕裂尾帧被识别（tornStart 存在）', scan.tornStart !== undefined && scan.frames.length === 1)
  const text = decodeZstdArchive(torn)
  const lines = text.split('\n').filter((l) => l.trim())
  const fullLines = decodeZstdArchive(full).split('\n').filter((l) => l.trim())
  check('撕裂尾帧（单块帧）：不炸、只含首帧完整行（末块扣住=引擎 flush 口径）', lines.length === 1 && lines[0].includes('"session"'), JSON.stringify(lines.map((l) => l.slice(0, 40))))
  check('撕裂尾帧：恢复行是完整解码的前缀', fullLines.slice(0, lines.length).join('\n') === lines.join('\n'))
  check('撕裂尾帧：完整拼接仍可解（对照组 3 行）', fullLines.length === 3)
  // 多块帧撕裂：~200KB 输入 → zstd 分多块，截断中段 → flush 恢复出 >0 条完整行。
  const bigRows = []
  for (let i = 0; i < 3000; i++) bigRows.push(JSON.stringify({ type: 'assistant/message', seq: i, time: 1000 + i, data: { turn: 2, step: 1, note: 'x'.repeat(40) } }))
  const frameC = zstdCompressSync(Buffer.from(bigRows.join('\n') + '\n'))
  const cut = Math.floor(frameC.length * 0.5)
  const tornBig = Buffer.concat([frameA, frameC.subarray(0, cut)])
  const scanBig = scanZstdFrames(tornBig)
  check('撕裂尾帧（多块帧）被识别', scanBig.tornStart !== undefined)
  const bigText = decodeZstdArchive(tornBig)
  const bigLines = bigText.split('\n').filter((l) => l.trim())
  check('撕裂尾帧（多块帧）：恢复出部分完整行（>0 且 <全量）', bigLines.length > 0 && bigLines.length < bigRows.length, `恢复 ${bigLines.length} 行`)
  check('撕裂尾帧（多块帧）：恢复行全部 JSON 可解析', bigLines.every((l) => { try { JSON.parse(l); return true } catch { return false } }))
  // 附带：帧后再拼非 zstd 杂料=坏输入，magic 校验抛错（不给坏字节静默过路）。
  let threw = ''
  try { decodeZstdArchive(Buffer.concat([frameA, Buffer.from('garbage-not-zstd')])) } catch (e) { threw = e?.message ?? String(e) }
  check('帧后杂料=坏输入抛错（magic 校验）', threw.includes('magic'), threw)
}

// 坏输入报错（调用方按"档案不可读"计数跳过，不再静默吞）。
{
  let threw = ''
  try { decodeZstdArchive(Buffer.from('not zstd at all')) } catch (e) { threw = e?.message ?? String(e) }
  check('坏输入抛错（magic 校验）', threw.includes('magic'), threw)
  threw = ''
  try { decodeZstdArchive(Buffer.alloc(0)) } catch (e) { threw = e?.message ?? String(e) }
  check('空输入抛错（header-less）', threw.includes('header-less'), threw)
}

/* ---------- 2. 真实档案扫描（closureTurns 取到真实落盘轮） ---------- */

const cfg = (dir) => ({ sessionsDir: dir, closureTools: CLOSURE_CRITERIA.closureTools })
const scans = {}
for (const dir of Object.keys(ANCHORS)) {
  const path = join(FIXTURES, dir, 'session.v4.jsonl.zstd')
  const scan = scanArchiveFile(path, cfg(FIXTURES))
  scans[dir] = scan
  const anchor = ANCHORS[dir]
  check(`[${dir.slice(0, 22)}] scanArchiveFile 成功无 error`, !scan?.error, JSON.stringify(scan?.error ?? ''))
  check(`[${dir.slice(0, 22)}] preset=aiyayi、turns=${anchor.turns}、帧数=${anchor.frames}`, scan?.preset === 'aiyayi' && scan?.turns === anchor.turns && scan?.frames === anchor.frames, JSON.stringify({ preset: scan?.preset, turns: scan?.turns, frames: scan?.frames }))
  check(`[${dir.slice(0, 22)}] closureTurns=真实落盘轮（全集 ${anchor.closureTurns.length} 轮）`, JSON.stringify([...(scan?.closureTurns ?? [])].sort((a, b) => a - b)) === JSON.stringify(anchor.closureTurns), JSON.stringify([...(scan?.closureTurns ?? [])]))
  check(`[${dir.slice(0, 22)}] lastTime 读到（修复前恒 null）`, Number.isFinite(scan?.lastTime), String(scan?.lastTime))
}

/* ---------- 3. 判定分叉：effortprobe=疑似未收口，另两份=尾部已收口 ---------- */

const NOW = Date.now()
{
  const probe = scans['session-effortprobe-20261206-1f41e625']
  const judgeProbe = judgeClosure(probe, { ...cfg(FIXTURES), minTurns: 0, idleHours: 0, tailTurns: 2, closureTools: CLOSURE_CRITERIA.closureTools }, NOW)
  check('effortprobe 判未收口（无落盘轮，修复前 idle=null 不报）', judgeProbe.closed === false && judgeProbe.idleHours !== null, JSON.stringify(judgeProbe))
  const skip = scans['session-effortskip-20261206-ce71d0ca']
  const judgeSkip = judgeClosure(skip, { ...cfg(FIXTURES), minTurns: 0, idleHours: 0, tailTurns: 2, closureTools: CLOSURE_CRITERIA.closureTools }, NOW)
  check('effortskip 判已收口（尾部第 1 轮落过 remember）', judgeSkip.closed === true, JSON.stringify(judgeSkip))
  const big = scans['session-817990af-6eca-4e20-a415-6a741bc4dafd']
  const judgeBig = judgeClosure(big, { ...cfg(FIXTURES), minTurns: 0, idleHours: 0, tailTurns: 2, closureTools: CLOSURE_CRITERIA.closureTools }, NOW)
  check('817990af 判已收口（尾部 44-47 轮落过 remember）', judgeBig.closed === true, JSON.stringify(judgeBig))
}

/* ---------- 4. 端到端：mock sessionsDir → collectSuspects 产出注入候选 ---------- */
// 不支持独立端到端进程（插件扫描链与档案目录耦合在同模块内）——以"mock 引擎
 // 存档目录指向真实 fixtures"跑 collectSuspects 全链（目录枚举→解码→判定→候选）
 // 为端到端口径；A 腿 buildFirstTurnNotice 再验注入行产出。

{
  __resetForTest()
  // fixtures 目录即引擎布局：<会话目录名>/session.v4.jsonl.zstd。
  const merged = {
    enabled: true,
    presetNames: CLOSURE_CRITERIA.presetNames,
    closureTools: CLOSURE_CRITERIA.closureTools,
    tailTurns: CLOSURE_CRITERIA.tailTurns,
    minTurns: CLOSURE_CRITERIA.minTurns,
    idleHours: CLOSURE_CRITERIA.idleHours,
    maxListed: 50,
    maxArchiveScan: 60,
    excludeSessionIds: [],
    sessionsDir: FIXTURES,
  }
  const self = 'session-not-in-fixtures'
  const suspects = collectSuspects(self, merged, NOW)
  check('端到端：effortprobe 进候选名单（修复前全空）', suspects.some((s) => s.sessionId === 'session-effortprobe-20261206-1f41e625'), JSON.stringify(suspects.map((s) => s.sessionId)))
  check('端到端：已收口两份不进名单', suspects.every((s) => s.sessionId !== 'session-effortskip-20261206-ce71d0ca' && s.sessionId !== 'session-817990af-6eca-4e20-a415-6a741bc4dafd'))
  const probe = suspects.find((s) => s.sessionId === 'session-effortprobe-20261206-1f41e625')
  check('端到端：候选带判定依据与时间（注入行原料齐全）', probe && probe.judge && probe.judge.idleHours !== null && Number.isFinite(probe.lastTime), JSON.stringify(probe?.judge ?? null))
  const line = await buildFirstTurnNotice(self, merged, NOW)
  check('端到端：A 腿产出注入行（含 [收口巡查] 头与候选短ID）', typeof line === 'string' && line.includes('[收口巡查]') && line.includes('session-effortp'), line ? line.slice(0, 80) : '(空串)')
  // 运行账断两轮：collectSuspects 首轮（全量重扫）+ buildFirstTurnNotice 内第二轮
  // （缓存命中）会覆写 lastScanRun——lastScanRun 只记最近一轮，这是设计口径。
  const ledger = JSON.parse(readFileSync(join(tmp, 'closure-patrol.json'), 'utf8'))
  const run = ledger.lastScanRun
  check('端到端：扫描运行账落盘（lastScanRun，最近一轮=缓存命中轮）', run && run.total === 3 && run.cacheHits === 3 && run.decodeFailed === 0, JSON.stringify(run ?? null))
  check('端到端：运行账 matched=1/dropped.closed=2', run.matched === 1 && run.dropped.closed === 2, JSON.stringify({ matched: run.matched, dropped: run.dropped }))
  check('端到端：运行账 injected=1（A 腿注入计数回填，随落盘带上）', run.injected === 1, JSON.stringify(run.injected ?? null))
  check('端到端：运行账 criteriaVersion=4（判据版本闸随码走）', run.criteriaVersion === 4)
  // 首轮（全量重扫）账：criteriaBumped 标记 + decodeOk=3——用 fresh 沙盘重放一次拿它。
  __resetForTest()
  const freshTmp = join(tmp, 'second-root')
  mkdirSync(freshTmp, { recursive: true })
  process.env.AIYAYI_HOME = freshTmp
  setRoot(freshTmp)
  const firstSuspects = collectSuspects('session-not-in-fixtures', merged, NOW)
  const ledger2 = JSON.parse(readFileSync(join(freshTmp, 'closure-patrol.json'), 'utf8'))
  check('端到端：首轮全量重扫账 criteriaBumped=true、decodeOk=3、候选同', ledger2.lastScanRun?.criteriaBumped === true && ledger2.lastScanRun?.decodeOk === 3 && firstSuspects.length === 1, JSON.stringify(ledger2.lastScanRun ?? null))
  process.env.AIYAYI_HOME = tmp
  setRoot(tmp)
}

/* ---------- 5. 判据正典 v4（解码修复 bump，作废旧缓存） ---------- */

check('criteriaVersion=4（v3 缓存为一次性解压时代产物，必须作废重扫）', CLOSURE_CRITERIA.criteriaVersion === 4)

console.log(fail === 0 ? `\nALL PASS（${pass} 断言）` : `\nSOME FAILED（pass ${pass} / fail ${fail}）`)
process.exit(fail === 0 ? 0 : 1)
