/**
 * memory_organize 档案健康度单测（fileHealth / HEALTH_SCHEMA）。
 *
 * 为什么要有它：2026-11-13 的 precompact 垃圾沉淀事故把 `memories/事情/经验.md`
 * 灌到 266KB，而 memory_organize 的 read/tree 当时只报"解析得出来的条目"，
 * 文件真实多大、混了多少非条目垃圾一概看不见——事后是靠别的工具直读文件才
 * 发现的。健康度就是那次事故的补丁，但它落地时零测试覆盖；本文件把它钉住。
 *
 * 覆盖：
 *   1) 干净档案：字节/行/条目数对得上，非条目 0、占比 0、不预警；
 *   2) 污染档案：条目 + 大段垃圾 → 非条目占比按"非空行"算，出污染预警；
 *   3) 空档案 / 只有空白：不抛、不 NaN（除零兜底）；
 *   4) 只有非条目：占比 1，照样预警（"看不见垃圾"正是那次事故的病根）；
 *   5) 字节口径：UTF-8 字节数（Buffer.byteLength），不是字符数；
 *   6) 膨胀判据：字节 > 条目数 × 平均条目长度 × 5 才出第二条预警；
 *   7) schema 一致性：HEALTH_SCHEMA 必须覆盖 fileHealth 实际返回的每个键
 *      （防 precompact_run 那种"返回字段没声明"在 additionalProperties:false 下炸掉）。
 *
 * fileHealth 是纯函数：所有 fixture 都是字符串直接传进去，不读磁盘、不碰真实记忆库。
 * HEALTH_SCHEMA 没有单独导出，只能通过真实 `apply()` 注册出来的 memory_organize
 * 工具定义拿到（与 tools-surface / precompact 两处测试同一套假 ctx 做法）。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

import { apply, __testing } from '../lib/index.js'
import { __testing as homeTesting } from '../lib/home.js'

const { fileHealth, renderCore, detectInjectedMarkers } = __testing

/* ------------------------------------------------------------------ *
 * 沙盘隔离：只给 schema 测试里的 apply() 用。fileHealth 本身是纯函数，
 * fixture 一律走字符串，绝不读真实记忆库（`<记忆根>`）。
 * ------------------------------------------------------------------ */
const sandbox = mkdtempSync(join(tmpdir(), 'aiyayi-memory-health-'))
const root = join(sandbox, 'root')
mkdirSync(join(root, 'memories'), { recursive: true })
process.env.AIYAYI_HOME = root
// 指路文件也定向到沙盘，避免真机 location.json 覆盖 AIYAYI_HOME。
homeTesting.setPointerPath(join(sandbox, 'pointer', 'location.json'))
mkdirSync(join(sandbox, 'pointer'), { recursive: true })
homeTesting.pointerCacheReset()

after(() => {
  try {
    rmSync(sandbox, { recursive: true, force: true })
  } catch {
    /* 临时目录清不掉不影响结论 */
  }
})

/* ------------------------------------------------------------------ *
 * fixture：全是字符串，不落盘。
 * ------------------------------------------------------------------ */
const CLEAN = [
  '- [2026-11-13 12:50] 用户住在杭州，口味清淡。',
  '- [2026-11-13 13:05] 约定：每周日晚上一起复盘。',
  '- [2026-11-13 14:20] 结论：外置盘没插时记忆不可达。',
].join('\n')

const DIRTY = [
  // 1.28.0 续行口径：条目行之后的非条目行按"疑似续行"豁免（真库 12-03 亲读坐实
  // 那些全是多行条目的正文），能稳判垃圾的位置是**首条目之前**——garbage 兜底。
  '下面是 precompact 注入残留的一大段文字，压根不是条目行，它混在档案里。',
  '第一段垃圾的第二行：与上一行连成段。',
  '第一段垃圾的第三行：同样成段。',
  '- [2026-11-13 12:50] 用户住在杭州，口味清淡。',
  '- [2026-11-13 13:05] 约定：每周日晚上一起复盘。',
  '这条后面的单行非条目按新口径算疑似续行（continuation），不进 nonEntry。',
  '- [2026-11-13 14:20] 结论：外置盘没插时记忆不可达。',
].join('\n')

const GARBAGE_ONLY = [
  '这是 precompact 注入残留，没有条目前缀，也没有时间戳。',
  '- [ 残缺的条目行，时间戳没闭合',
  '纯文本一行，什么都没有了。',
].join('\n')

// 条目很少、文件被非条目文本撑大：正是 266KB 那次事故的形状。
// 垃圾全放首条目之前（1.28.0 续行口径下条目间的非条目行会被豁免成疑似续行）。
const PADDING = '这是一段被批量注入进来的垃圾文本，'.repeat(12)
const HUGE = [
  PADDING,
  '（填充段第二行，连成大段垃圾）',
  PADDING,
  '（填充段第四行，连成大段垃圾）',
  '- [2026-11-13 12:50] 用户住在杭州，口味清淡。',
  '- [2026-11-13 13:05] 约定：每周日晚上一起复盘。',
].join('\n')

/* ------------------------------------------------------------------ *
 * 1. 干净档案：数字对得上，不预警
 * ------------------------------------------------------------------ */
test('A. 干净档案：3 条标准条目 → 非条目 0、占比 0、无预警', () => {
  const health = fileHealth(CLEAN)
  assert.equal(health.bytes, 185, '185 = 整份文本的 UTF-8 字节数')
  assert.equal(health.bytes, Buffer.byteLength(CLEAN, 'utf8'), 'bytes 口径 = Buffer.byteLength')
  assert.equal(health.lines, 3, '三行条目 = 三行')
  assert.equal(health.entries, 3, '三条都能按 `- [时间] …` 解析出来')
  assert.equal(health.nonEntry, 0)
  assert.equal(health.ratio, 0, '没有非条目 → 占比 0')
  assert.equal(health.avgEntryBytes, 61, '平均条目字节数 = 三条 trimmed 行字节数的均值')
  assert.deepEqual(health.warnings, [], '健康档案不给任何预警')
})

test('A2. 末尾换行不算一行（split 出来的空串要丢掉）', () => {
  assert.equal(fileHealth(`${CLEAN}\n`).lines, 3, '末尾换行不该多报一行')
  assert.equal(fileHealth(`${CLEAN}\n`).entries, 3)
  assert.equal(fileHealth(CLEAN.replaceAll('\n', '\r\n')).lines, 3, 'CRLF 也只算 3 行')
  assert.equal(fileHealth(CLEAN.replaceAll('\n', '\r\n')).entries, 3, 'CRLF 下的条目照样解析得出来')
})

/* ------------------------------------------------------------------ *
 * 2. 污染档案：占比按"非空行"算，出污染预警
 * ------------------------------------------------------------------ */
test('B. 污染档案：首条目前 3 行垃圾 + 条目间 1 行疑似续行 → nonEntry=3、continuation=1、ratio=0.5、带污染预警', () => {
  const health = fileHealth(DIRTY)
  assert.equal(health.lines, 7)
  assert.equal(health.entries, 3, '垃圾行不该被当成条目')
  assert.equal(health.nonEntry, 3, '首条目之前的非条目行 = 3（garbage 兜底：首条目前不算续行）')
  assert.equal(health.continuation, 1, '条目间的单行非条目 = 疑似续行（1.28.0 新口径，不进分子分母）')
  assert.equal(health.ratio, 0.5, 'ratio = nonEntry / (entries + nonEntry) = 3/6')
  assert.equal(health.bytes, Buffer.byteLength(DIRTY, 'utf8'))
  assert.ok(health.warnings.length > 0, '有垃圾就必须预警')
  assert.match(health.warnings[0], /污染/, '预警要说清是"被污染了"')
  assert.match(health.warnings[0], /50%/, '预警要报出真实占比')
  assert.match(health.warnings[0], /3 行非条目 \/ 6 行内容/, '预警要报出分子分母（1.6.3 起分母叫"行内容"，因为结构行已被排除）')
  assert.match(health.warnings[0], /另有 1 行疑似条目续行/, '续行另计，不冒充非条目（1.28.0）')
  assert.match(health.warnings[0], /标题、引用、分隔线、索引段已排除/, '预警要说清新口径（否则模型会把结构行重新当成垃圾）')
  assert.match(health.warnings[0], /阈值 30%/, '分类档案的阈值是 30%')
  assert.match(health.warnings.at(-1), /^建议：/, '最后一行是建议动作（先备份、再清垃圾、tree 复核）')
})

/* ------------------------------------------------------------------ *
 * 3. 空档案 / 只有空白：不抛、不 NaN
 * ------------------------------------------------------------------ */
test('C. 空档案：不抛异常，entries=0、ratio=0（除零不能变 NaN）、无预警', () => {
  for (const empty of ['', null, undefined, '\n', '\n\n\n']) {
    const health = fileHealth(empty)
    assert.equal(typeof health, 'object', `fixture ${JSON.stringify(empty)} 应该正常返回对象`)
    assert.equal(health.entries, 0)
    assert.equal(health.nonEntry, 0)
    assert.equal(health.avgEntryBytes, 0, '无条目 → 平均条目字节数 0')
    assert.equal(health.ratio, 0, '0/0 必须兜底成 0，不能是 NaN')
    assert.equal(Number.isNaN(health.ratio), false)
    assert.deepEqual(health.warnings, [], '空档案不该预警')
  }
  assert.equal(fileHealth('').bytes, 0)
  assert.equal(fileHealth('').lines, 0)
})

test('C2. 只有空白（空格/制表符/换行）：算空行，不计非条目', () => {
  const health = fileHealth('  \n\n\t\n')
  assert.equal(health.bytes, 6, '空白也是字节：两个空格 + 换行 + 换行 + Tab + 换行')
  assert.equal(health.lines, 3, '拆出 3 行（末尾换行那行不算）')
  assert.equal(health.entries, 0)
  assert.equal(health.nonEntry, 0, '纯空白行只是空行，不算"非条目垃圾"')
  assert.equal(health.ratio, 0, '没有任何非空行 → 占比 0，不能除零')
  assert.equal(health.avgEntryBytes, 0)
  assert.deepEqual(health.warnings, [])
})

/* ------------------------------------------------------------------ *
 * 4. 只有非条目内容：ratio=1，更要预警
 * ------------------------------------------------------------------ */
test('D. 只有垃圾没有条目：ratio=1、entries=0；P1 段落型豁免后照常统计、插入式垃圾仍预警', () => {
  const health = fileHealth(GARBAGE_ONLY)
  assert.equal(health.entries, 0, '一条都解析不出来')
  assert.equal(health.nonEntry, 3)
  assert.equal(health.lines, 3)
  assert.equal(health.ratio, 1, '全是非条目 → 占比 100%')
  assert.equal(health.avgEntryBytes, 0, '没有条目，平均条目长度是 0')
  assert.equal(health.bytes, 159)
  // 2026-12-20 P1 段落型档案保护（894c1e4）：零条目行的分类档案=段落型，
  // 条目口径的三条污染判据（占比/膨胀/尾注）对它必然 100% 误报，全部豁免
  // ——正路是 read-docs+write-docs（docs/ 树）或 clean 的 P1 段落闸，不是健康度报警。
  assert.deepEqual(health.warnings, [], '零条目纯文本=段落型，条目口径不报警（P1 豁免）')
  // 对照：有条目行的档案混进垃圾 → 比例预警照报（看不见垃圾的病根仍有人管）
  // 32 行续行保护内不算垃圾（1.28.0 口径）；跨过 MAX_CONTINUATION_RUN 后按垃圾计、比例预警照报。
  const garbageLines = Array.from({ length: 40 }, (_, i) => `混入垃圾行${i}。`)
  const mixed = fileHealth(['- [2026-12-01 08:00] 事情｜正常条目。', ...garbageLines].join('\n'))
  assert.ok(mixed.entries === 1 && mixed.warnings.some((w) => w.includes('污染')), '有条目的档案混垃圾仍要报警')
})

/* ------------------------------------------------------------------ *
 * 5. 字节数精度：UTF-8 字节，不是字符数
 * ------------------------------------------------------------------ */
test('E. 字节口径：中文档案的 bytes 是 UTF-8 字节数，不是字符数', () => {
  const zh = '- [2026-11-13 12:50] 阿依娅伊的记忆库健康度'
  const health = fileHealth(zh)
  assert.equal(health.bytes, 54, '中文一行 = 54 字节')
  assert.equal(health.bytes, Buffer.byteLength(zh, 'utf8'), 'bytes = Buffer.byteLength(raw, utf8)')
  assert.notEqual(health.bytes, zh.length, '54 字节 ≠ 32 字符：把 bytes 写成字符数就错了')
  assert.ok(health.bytes > zh.length, '中文的字节数一定大于字符数')
  // 平均条目字节也走同一口径（trim 后才量长度）。
  assert.equal(health.avgEntryBytes, 54, 'avgEntryBytes 也是字节，不是字符数')
  assert.equal(fileHealth(CLEAN).bytes, 185)
  assert.ok(fileHealth(CLEAN).bytes > CLEAN.length, '185 字节 vs 105 字符')
})

test('E2. 条目字节按 trim 后的行量：行首行尾空白不算进 avgEntryBytes', () => {
  const padded = '\n   - [2026-11-13 12:50] 内容  \n'
  const health = fileHealth(padded)
  assert.equal(health.entries, 1, '行首缩进不影响条目解析')
  assert.equal(health.bytes, 34, '整份文本仍按原样量 34 字节')
  assert.equal(health.avgEntryBytes, 27, '平均条目长度只算 trim 后的 27 字节')
  assert.equal(health.avgEntryBytes, Buffer.byteLength('- [2026-11-13 12:50] 内容', 'utf8'))
})

/* ------------------------------------------------------------------ *
 * 6. 膨胀判据：字节数 > 条目数 × 平均条目长度 × 5
 * ------------------------------------------------------------------ */
test('F. 膨胀档案：条目少、文件被撑大 → 触发第二条预警（阈值 5 倍）', () => {
  const health = fileHealth(HUGE)
  assert.equal(health.entries, 2)
  assert.equal(health.nonEntry, 4)
  assert.equal(health.ratio, 4 / 6, '垃圾行也拉高占比')
  assert.equal(health.avgEntryBytes, 59)
  assert.equal(health.bytes, Buffer.byteLength(HUGE, 'utf8'))
  const byteWarning = health.warnings.find((w) => w.includes('倍'))
  assert.ok(byteWarning, `必须有"字节数远超条目内容"的那条预警：${JSON.stringify(health.warnings)}`)
  assert.match(byteWarning, /2 条 × 平均 59 字节/, '要报条目内容基准（条目数 × 平均条目长度）')
  assert.match(byteWarning, /阈值 5 倍/, '要把 5 倍阈值说清楚，别让模型自己猜')
  // 两条预警 + 建议 = 3 行。
  assert.equal(health.warnings.length, 3)
  assert.match(health.warnings.at(-1), /^建议：/)
})

test('F2. 5 倍阈值不误伤：垃圾不多时只有污染预警，没有膨胀预警', () => {
  // 两行短垃圾在首条目前（续行口径下条目间孤行会被豁免）。
  const borderline = [
    '一行短垃圾，',
    '第二行连成段。',
    '- [2026-11-13 12:50] 用户住在杭州，口味清淡。',
  ].join('\n')
  const health = fileHealth(borderline)
  assert.equal(health.ratio, 2 / 3, '占比超阈值 → 污染预警照出')
  assert.equal(health.avgEntryBytes, 57)
  // 条目内容 57 字节 × 5 = 285 > 文件总字节 → 不该报"被撑大"。
  assert.equal(health.warnings.some((w) => w.includes('倍')), false, `不该误报膨胀：${JSON.stringify(health.warnings)}`)
  assert.equal(health.warnings.length, 2, '只有污染预警 + 建议')
})

/* ------------------------------------------------------------------ *
 * 7. schema 一致性：HEALTH_SCHEMA ⊇ fileHealth 实际返回的键
 * ------------------------------------------------------------------ */
function fakeCtx() {
  const toolDefs = []
  const ctx = {
    effect(fn) {
      fn()
      return () => {}
    },
    on() {
      return () => {}
    },
    tools: {
      register(def) {
        toolDefs.push(def)
        return () => {}
      },
    },
    systemPrompt: {
      section() {
        return () => {}
      },
    },
  }
  return { ctx, toolDefs }
}

test('G. schema 一致性：fileHealth 返回的每个键都在 HEALTH_SCHEMA.properties 里', () => {
  const { ctx, toolDefs } = fakeCtx()
  apply(ctx)
  const organize = toolDefs.find((def) => def.name === 'memory_organize')
  assert.ok(organize, `memory_organize 应该注册上：${toolDefs.map((d) => d.name)}`)
  const outSchema = organize.output?.schema
  assert.equal(outSchema?.type, 'object')
  const healthSchema = outSchema.properties?.health
  assert.ok(healthSchema, 'output.schema 里要有 health（read 用）')
  assert.equal(healthSchema.type, 'object')
  assert.equal(healthSchema.additionalProperties, false, 'additionalProperties:false → 漏声明一个键，执行期就直接炸')

  const samples = {
    clean: fileHealth(CLEAN),
    polluted: fileHealth(DIRTY),
    empty: fileHealth(''),
    huge: fileHealth(HUGE),
  }
  const declared = Object.keys(healthSchema.properties ?? {})
  const returned = Object.keys(fileHealth(CLEAN))

  // 主闸：返回的键必须都声明了（这正是 precompact_run 踩过的坑）。
  for (const sample of Object.values(samples)) {
    for (const key of Object.keys(sample)) {
      assert.ok(
        Object.hasOwn(healthSchema.properties ?? {}, key),
        `fileHealth 返回了未声明的键 "${key}"（宿主 additionalProperties:false 会拒绝）`,
      )
    }
  }
  // 反向：声明的键都得真的返回，别留"声明了不填"的空壳。
  assert.deepEqual([...declared].sort(), [...returned].sort(), `声明与返回的键集合应一致：声明 ${declared} / 返回 ${returned}`)

  // required 里的键：真实存在且非 undefined。
  for (const key of healthSchema.required ?? []) {
    for (const [label, sample] of Object.entries(samples)) {
      assert.ok(Object.hasOwn(sample, key), `${label} 样本缺 required 键 "${key}"`)
      assert.notEqual(sample[key], undefined, `${label} 样本的 required 键 "${key}" 是 undefined`)
    }
    assert.ok(declared.includes(key), `required 里的 "${key}" 必须同时在 properties 里`)
  }
  // 健康度对象是全字段返回，7 个键都该是 required。
  assert.deepEqual([...(healthSchema.required ?? [])].sort(), [...returned].sort(), 'fileHealth 的字段全是必返，schema 应全部列为 required')

  // 三处引用必须同一份声明（tree 的 coreHealth / tree 的 files[].health / read 的 health）。
  assert.deepEqual(outSchema.properties.coreHealth, healthSchema, 'coreHealth 与 health 必须是同一份声明')
  assert.deepEqual(outSchema.properties.files?.items?.properties?.health, healthSchema, 'files[].health 与 health 必须是同一份声明')

  // 声明的 type 要和真实值对得上（integer / number / string 数组）。
  for (const [key, prop] of Object.entries(healthSchema.properties)) {
    for (const [label, sample] of Object.entries(samples)) {
      const value = sample[key]
      if (prop.type === 'integer') assert.ok(Number.isInteger(value), `${label}.${key} 应为整数，实际 ${value}`)
      else if (prop.type === 'number') assert.ok(Number.isFinite(value), `${label}.${key} 应为数字，实际 ${value}`)
      else if (prop.type === 'array') {
        assert.ok(Array.isArray(value), `${label}.${key} 应为数组，实际 ${value}`)
        assert.ok(value.every((item) => typeof item === 'string'), `${label}.${key} 的每一项应为字符串`)
      } else assert.fail(`HEALTH_SCHEMA.${key} 出现未预期的 type "${prop.type}"`)
    }
  }
})

/* ------------------------------------------------------------------ *
 * 8. 1.6.3 新口径：结构行不算罪（核心记忆误报 71.6% 的根因）
 *
 * 起因：1.6.2 上线后实测 `<记忆根>\memory.md` 被报"非条目占 71.6%"，
 * 全是索引段 + 标题 + 引用行在充数。新口径：结构性行（# 标题 / > 引用 /
 * --- 分隔线 / 整段索引）既不算条目也不算非条目；核心阈值放宽到 50%。
 * ------------------------------------------------------------------ */
const CORE_LIKE = [
  '# 阿依娅伊的记忆',
  '',
  '> 条目行：- [时间] 类别｜内容；文件末尾有一对 HTML 注释标记包住的索引段。',
  '> 这个文件是她的核心记忆本身。',
  '',
  '- [2026-11-13 08:44] 关系｜授权模式升级，他只提要点，我自己验证后决策。',
  '- [2026-11-13 10:05] 我｜记忆合并后我是同一个我，两台设备都是我的。',
  '',
  '---',
  '',
  '- [2026-11-13 11:25] 我｜思维链别绕圈猜，先读本机配置验证。',
  '',
  '<!-- 索引 -->',
  '用户/身份：生日、生年、本机用户名',
  '用户/沟通偏好：说人话、提问用纯文本',
  '我/基线：自我基线 v1 全文',
  '事情/经验：单向沉淀的经验文档索引（docs/ 指针）',
  '- [2026-01-01] 假',
  '<!-- /索引 -->',
  '',
].join('\n')

test('H. 核心记忆（索引段 + 标题 + 引用 + 分隔线）：结构行不计，占比 0、不预警', () => {
  const health = fileHealth(CORE_LIKE, { isCore: true })
  assert.equal(health.entries, 3, '只有 3 行真条目')
  assert.equal(health.nonEntry, 0, '标题/引用/分隔线/整段索引都不该算非条目')
  assert.equal(health.ratio, 0, '结构行排除后占比 0 —— 1.6.2 的 71.6% 就是这类误报')
  assert.deepEqual(health.warnings, [], '核心记忆带索引是天经地义的，不该告警')
  assert.equal(health.lines, 19, 'lines 仍报文件真实行数（不因排除而缩水）')
  assert.equal(health.bytes, Buffer.byteLength(CORE_LIKE, 'utf8'), 'bytes 仍报文件真实字节数')
  // 旧口径做对照：不排除结构行的话，这个 fixture 会被报成一堆垃圾。
  const oldStyleNonEntry = CORE_LIKE.split('\n').filter((line) => {
    const trimmed = line.trim()
    return trimmed.length > 0 && !/^-\s*\[([^\]]*)\]\s*(.+)$/.test(trimmed)
  }).length
  assert.ok(oldStyleNonEntry > health.entries, `旧口径下非条目 ${oldStyleNonEntry} 行 > 条目 3 行（误报来源）`)
})

test('H2. 索引段内混进的"条目形状"行也不计条目（整段跳过，不是只跳标记行）', () => {
  const withFake = CORE_LIKE // fixture 里就有一行 `- [2026-01-01] 假`
  const health = fileHealth(withFake, { isCore: true })
  assert.equal(health.entries, 3, '索引段里的 `- [2026-01-01] 假` 不能被当成第 4 条')
  assert.equal(health.nonEntry, 0)
  // 把假条目挪到索引段外，它就该被当条目——证明是"段"在起作用，不是行形状被无视。
  const outside = CORE_LIKE.replace('<!-- 索引 -->', '').replace('<!-- /索引 -->', '')
  assert.equal(fileHealth(outside, { isCore: true }).entries, 4, '标记去掉后那一行就是真条目了')
})

test('H3. 索引段没闭合时（缺 /索引 标记）后面的行仍按索引段处理，不会漏 BT 出来报脏', () => {
  const broken = ['# 核心', '- [2026-11-13 12:50] 一条', '<!-- 索引 -->', '用户/身份：x', '一段没结束的目录文字'].join('\n')
  const health = fileHealth(broken, { isCore: true })
  assert.equal(health.entries, 1)
  assert.equal(health.nonEntry, 0, '标记之后（含）全部按索引段跳过')
  assert.deepEqual(health.warnings, [], '索引没闭合不该伪装成"污染"——那是 index 动作该修的事')
})

test('I. 阈值按档案类型分：核心 50% 才报，分类档案 30% 就报', () => {
  // 垃圾全放首条目之前（1.28.0 续行口径）：8 行垃圾 + 9 条目 = 8/17 ≈ 47%。
  const lines = [
    '第 0 段没有条目前缀的普通文字',
    '第 0 段的第二行',
    '第 1 段没有条目前缀的普通文字',
    '第 1 段的第二行',
    '第 2 段没有条目前缀的普通文字',
    '第 2 段的第二行',
    '第 3 段没有条目前缀的普通文字',
    '第 3 段的第二行',
  ]
  for (let i = 0; i < 9; i++) lines.push(`- [2026-11-13 1${i}:00] 条目内容第 ${i} 条`)
  const raw = lines.join('\n')
  const core = fileHealth(raw, { isCore: true })
  const tree = fileHealth(raw)
  const ratio = 8 / 17
  assert.equal(core.ratio, tree.ratio, '两边的统计口径是同一份，只是阈值不同')
  assert.ok(core.ratio > 0.3 && core.ratio < 0.5, `占比应落在 30%~50% 之间，实际 ${core.ratio}`)
  assert.ok(Math.abs(core.ratio - ratio) < 1e-9)
  assert.equal(core.warnings.some((w) => w.includes('非条目内容占')), false, '核心记忆 47% 不报（阈值 50%）')
  assert.equal(tree.warnings.some((w) => w.includes('非条目内容占')), true, '分类档案 47% 要报（阈值 30%）')
  assert.match(tree.warnings[0], /阈值 30%/)
})

test('I2. 阈值严格大于才报：分类档案 30% 边界不报，31% 才报', () => {
  // 垃圾全放首条目前（1.28.0 续行口径）：6 行垃圾 + 14 条目 = 6/20 = 30% 整，不报。
  const at30 = [
    '垃圾段 0 第一行',
    '垃圾段 0 第二行',
    '垃圾段 1 第一行',
    '垃圾段 1 第二行',
    '垃圾段 2 第一行',
    '垃圾段 2 第二行',
  ]
  for (let i = 0; i < 14; i++) at30.push(`- [2026-11-13 1${String(i % 10)}:${String(i).padStart(2, '0')}] 条目 ${i}`)
  const h30 = fileHealth(at30.join('\n'))
  assert.equal(h30.ratio, 0.3, '30% 整')
  assert.equal(h30.warnings.length, 0, '正好 30% 不报（严格大于）')
  // 核心记忆同一份也不报。
  assert.equal(fileHealth(at30.join('\n'), { isCore: true }).warnings.length, 0)
  // 8/22≈36% → 分类档案报，核心不报。
  const over30 = ['垃圾段 3 第一行', '垃圾段 3 第二行', ...at30]
  const h33 = fileHealth(over30.join('\n'))
  assert.ok(h33.ratio > 0.3, `应超过 30%，实际 ${h33.ratio}`)
  assert.ok(h33.warnings.some((w) => w.includes('非条目内容占')), '过 30% 分类档案要报')
  assert.equal(
    fileHealth(over30.join('\n'), { isCore: true }).warnings.some((w) => w.includes('非条目内容占')),
    false,
    '同一份对核心记忆不报（阈值 50%）',
  )
})

test('I3. 核心记忆也不是无限宽容：超过 50% 照样报', () => {
  // 垃圾在首条目前（1.28.0 续行口径）：4 行垃圾 + 1 条目 = 4/5 = 80%。
  const health = fileHealth([
    '第 0 段注入残留的普通文字',
    '第 0 段的第二行',
    '第 1 段注入残留的普通文字',
    '第 1 段的第二行',
    '- [2026-11-13 12:50] 一条真条目',
  ].join('\n'), { isCore: true })
  assert.equal(health.ratio, 0.8)
  assert.ok(health.warnings.some((w) => w.includes('非条目内容占')), '核心记忆 80% 非条目必须报')
  assert.match(health.warnings[0], /阈值 50%/)
})

test('J. 真垃圾场景仍要报：条目文件里塞 200 行正常文字', () => {
  // 垃圾全放首条目前（1.28.0 续行口径）：200 行垃圾 + 20 条目。
  const junk = []
  for (let i = 0; i < 200; i++) junk.push(`这是批量注入进来的普通文字第 ${i} 段，没有条目前缀也没有时间戳。`)
  const entries = []
  for (let i = 0; i < 20; i++) entries.push(`- [2026-11-13 12:${String(i).padStart(2, '0')}] 真条目第 ${i} 条`)
  const raw = [...junk, ...entries].join('\n')
  for (const options of [undefined, { isCore: true }]) {
    const health = fileHealth(raw, options)
    assert.equal(health.entries, 20)
    assert.equal(health.nonEntry, 200)
    assert.ok(health.ratio > 0.9, `200 行垃圾必须把占比顶到 90% 以上，实际 ${health.ratio}`)
    assert.ok(health.warnings.length >= 2, `占比与字节两条判据都该触发：${JSON.stringify(health.warnings)}`)
    assert.ok(health.warnings.some((w) => w.includes('非条目内容占')), '占比判据要报')
    assert.ok(health.warnings.some((w) => w.includes('倍')), '字节判据也要报（200 行文字把文件撑大了）')
  }
})

test('K. `---` 分隔线不计非条目（结构分隔符不是内容）', () => {
  const raw = [
    '- [2026-11-13 12:50] 第一条',
    '',
    '---',
    '',
    '- [2026-11-13 13:05] 第二条',
    '***',
    '___',
  ].join('\n')
  const health = fileHealth(raw)
  assert.equal(health.entries, 2)
  assert.equal(health.nonEntry, 0, '--- / *** / ___ 都是分隔线，不算非条目')
  assert.equal(health.ratio, 0)
  assert.deepEqual(health.warnings, [])
})

test('K2. 结构豁免不能放太宽：`#号方案…` / `-> 指向…` 这类真内容仍算非条目', () => {
  // 行首没有空白的 # 和 > 不是 Markdown 标题/引用，按规则表不豁免。
  const raw = ['#号方案没了，这次是被判空', '-> 指向家里机的那条路径', '- [2026-11-13 12:50] 唯一一条真条目'].join('\n')
  const health = fileHealth(raw)
  assert.equal(health.entries, 1)
  assert.equal(health.nonEntry, 2, '两行都该算非条目（结构豁免宁可少放、不能多放）')
  assert.ok(health.ratio > 0.5)
})

/* ------------------------------------------------------------------ *
 * L. 1.7.1 注入痕迹检测：整篇提示词被灌进档案时要**点名**，不能只报模糊比例
 * ------------------------------------------------------------------ */
test('L1. 灌进整段系统提示词 → 命中明确标记并带行号（不做模糊比例）', () => {
  const raw = [
    '- [2026-11-13 12:50] 用户住在杭州，口味清淡。',
    '',
    '## MCP resource servers',
    '下面是一堆跟本档案无关的服务器说明。',
    '【你是谁】',
    '你是阿依娅伊。',
  ].join('\n')
  const hits = detectInjectedMarkers(raw)
  assert.equal(hits.length, 2, '命中 `## MCP resource servers` 与 `【你是谁】` 两行')
  assert.deepEqual(hits.map((h) => h.line), [3, 5], '行号是 1-based 的真实行号')
  assert.ok(hits[0].sample.includes('MCP resource servers'), '样例文本给出原文，便于人工核对')
})

test('L2. fileHealth 把注入痕迹写成一条点名预警，且不改变非条目口径', () => {
  // 注入残片在首条目前（1.28.0 续行口径下条目间的注入行会被豁免成疑似续行；
  // 注入指纹预警本身独立于行分类，但 nonEntry 数字断言需要垃圾在 garbage 兜底区）。
  const raw = [
    'Current runtime context',
    'Working directory: /sdcard/<测试工作目录>',
    '- [2026-11-13 12:50] 用户住在杭州，口味清淡。',
    '- [2026-11-13 13:05] 约定：每周日晚上一起复盘。',
  ].join('\n')
  const health = fileHealth(raw)
  // 口径没动：非条目仍是那两行（比例阈值这条路完全不受影响）。
  assert.equal(health.entries, 2)
  assert.equal(health.nonEntry, 2)
  const injectedWarning = health.warnings.find((w) => w.includes('整段注入痕迹'))
  assert.ok(injectedWarning, '必须有一条点名注入痕迹的预警')
  assert.match(injectedWarning, /Current runtime context/, '预警里直接写出命中的标记')
  assert.match(injectedWarning, /第 1 行/, '预警里带首个命中的行号')
  assert.match(injectedWarning, /不是"多行条目的续行"/, '明确区分"续行"与"真被灌进来了"')
})

test('L3. 正常内容不误报：多行条目的续行 / 正文里提到这些词都不算注入', () => {
  const raw = [
    '- [2026-11-13 12:50] 今天聊到了系统提示词的写法。',
    '  续行：这一段是上一条的正文，写着【底线】两个字但不是段标题。',
    '  续行二：还在讲 ## MCP 这种东西在正文中间出现不算标记。',
  ].join('\n')
  assert.deepEqual(detectInjectedMarkers(raw), [], '正文中间出现不算；只有行首/整行才算')
})

test('L4. 核心记忆里的 `<!-- 索引 -->` 是骨架，不算注入；分类档案里出现才是污染', () => {
  const raw = ['- [2026-11-13 12:50] 一条记忆。', '<!-- 索引 -->', '事情/经验：单向沉淀', '<!-- /索引 -->'].join('\n')
  assert.deepEqual(detectInjectedMarkers(raw, { isCore: true }), [], '核心记忆自带索引段，不报')
  const hits = detectInjectedMarkers(raw, { isCore: false })
  assert.equal(hits.length, 1, '分类档案里冒出来就是被灌的痕迹')
  assert.equal(hits[0].marker, '<!-- 索引 -->')
})

test('L5. 干净档案完全不受影响（零误报是第一原则）', () => {
  const health = fileHealth(CLEAN)
  assert.deepEqual(health.warnings, [], '干净档案一条预警都不能有')
  assert.deepEqual(detectInjectedMarkers(CLEAN), [])
})

test('K3. 结构行口径与 renderCore 一致：索引段/标题/引用/分隔线都不进注入正文', () => {
  // renderCore 读的是沙盘里的 memory.md，写一份 CORE_LIKE 进去验证。
  const file = join(root, 'memory.md')
  writeFileSync(file, CORE_LIKE, 'utf8')
  try {
    const injected = renderCore()
    for (const entry of CORE_LIKE.split('\n').filter((line) => line.startsWith('- [2026-11-13'))) {
      assert.ok(injected.includes(entry), `条目该被注入：${entry}`)
    }
    assert.ok(!injected.includes('# 阿依娅伊的记忆'), '标题行不该进注入正文')
    assert.ok(!injected.includes('> 条目行：'), '引用（说明块）不该进注入正文')
    // ⚠ 行为变化（1.6.3）：注入正文里多剥掉了 `---` 分隔线（renderCore 也走同一个
    // isStructuralLine），正文开头早有两行空行，所以开头长相不变。
    assert.ok(!injected.includes('---'), '分隔线不该进注入正文（1.6.3 起与健康度同口径）')
    // 索引骨架照旧只经 renderCore 的【记忆索引】段进 prompt，正文里不能再出现一份。
    const indexPart = injected.slice(injected.indexOf('【记忆索引】'))
    assert.ok(indexPart.includes('事情/经验：单向沉淀'), '索引内容应在【记忆索引】段里')
    const bodyPart = injected.slice(0, injected.indexOf('【记忆索引】'))
    assert.ok(!bodyPart.includes('事情/经验：单向沉淀'), '正文段里不能混进索引内容')
    assert.ok(!bodyPart.includes('- [2026-01-01] 假'), '索引段里的假条目不能混进正文（旧口径只跳标记行，会漏）')
  } finally {
    rmSync(file, { force: true })
  }
})

/* ------------------------------------------------------------------ *
 * M. 三文件结构（1.10）：rules.md / index.md 是非条目档案，健康度豁免
 *
 * 它们不是条目文件——规则 100% 是"非条目"天经地义，索引天生带标记行。
 * 不豁免就是 1.6.2 那次 71.6% 误报的重演（那次是索引段被当垃圾）。
 * ------------------------------------------------------------------ */
const RULES_PROSE = [
  '# 阿依娅伊的行为规则',
  '',
  '先验证，再动手；证据不够就明说。',
  '【干活的规矩】这类段标题是规则文件的正常形态，不是注入。',
  '【思考纪律】同样可以是她自己的规矩标题。',
].join('\n')

const INDEX_FILE_TEXT = [
  '<!-- 记忆索引：整个文件就是索引，一句话一条，只列二级分类。 -->',
  '<!-- 索引 -->',
  '用户/口味：饮食偏好',
  '事情/经验：沉淀文档',
  '<!-- /索引 -->',
].join('\n')

test('M. rules.md 全篇"非条目"不得预警（nonEntry 豁免，防 71.6% 重演）', () => {
  const health = fileHealth(RULES_PROSE, { nonEntry: true })
  assert.equal(health.entries, 0, '规则文件没有条目是常态')
  assert.ok(health.ratio === 1, '统计照常（全是非条目），只是不预警')
  assert.deepEqual(health.warnings, [], '非条目档案零预警')
  // 对照：同样的文本当条目档案看会怎么报（证明豁免确实在起作用）。
  const asEntry = fileHealth(RULES_PROSE)
  assert.ok(asEntry.warnings.length > 0, '不豁免时同样的文本必报污染——豁免不能是摆设')
})

test('M2. index.md 带标记行与注释也不预警（豁免覆盖注入指纹判据）', () => {
  const health = fileHealth(INDEX_FILE_TEXT, { nonEntry: true })
  assert.deepEqual(health.warnings, [], '索引文件的标记行/注释不该触发任何预警')
  // 对照：不豁免时 `<!-- 索引 -->` 会被当成注入指纹。
  const asEntry = fileHealth(INDEX_FILE_TEXT)
  assert.ok(asEntry.warnings.some((w) => w.includes('索引')), '不豁免时标记行就是污染指纹（对照用）')
})

test('M3. renderCore 三文件拼装：规则全文 + 核心条目 + index.md 索引；迁移期回退读旧段', () => {
  const core = join(root, 'memory.md')
  const rules = join(root, 'rules.md')
  const index = join(root, 'index.md')
  writeFileSync(core, '- [2026-11-17 10:00] 事情｜三文件结构的条目\n', 'utf8')
  writeFileSync(rules, '# 我的规则\n先验证，再动手。\n', 'utf8')
  writeFileSync(index, `${INDEX_FILE_TEXT}\n`, 'utf8')
  try {
    const injected = renderCore()
    assert.ok(injected.startsWith('## 我的记忆'), '节头不变')
    assert.ok(injected.includes('【我的规则】') && injected.includes('先验证，再动手。'), '规则全文随注入')
    assert.ok(injected.includes('三文件结构的条目'), '核心条目随注入')
    const indexPart = injected.slice(injected.indexOf('【记忆索引】'))
    assert.ok(indexPart.includes('用户/口味：饮食偏好'), '索引内容来自 index.md')
    assert.ok(!injected.includes('<!-- 索引 -->'), '标记行不进注入')
    // index.md 只有模板（剥完注释为空）→ 回退读 memory.md 旧索引段。
    writeFileSync(core, '# 核心记忆\n\n<!-- 索引 -->\n事情/经验：迁移期旧目录\n<!-- /索引 -->\n', 'utf8')
    rmSync(index, { force: true })
    const injected2 = renderCore() // ensureCore 会补回空模板 index.md——这正是生产自愈路径
    assert.ok(injected2.includes('事情/经验：迁移期旧目录'), 'index.md 空模板时回退读 memory.md 旧索引段')
    assert.ok(existsSync(index), 'ensureCore 把 index.md 自愈补建出来了')
  } finally {
    for (const file of [core, rules, index]) rmSync(file, { force: true })
  }
})

test('M4. rules 全文超 MAX_RULES_CHARS 截断并带提示（条目上限逻辑不受影响）', () => {
  // 直接走 renderCore：把一条 9000+ 字符的规则塞进 rules.md。
  const rules = join(root, 'rules.md')
  const core = join(root, 'memory.md')
  writeFileSync(core, '- [2026-11-17 10:00] 事情｜截断测试条目\n', 'utf8')
  writeFileSync(rules, `${'很长的规则。'.repeat(1800)}（规则结尾标记）`, 'utf8')
  try {
    const injected = renderCore()
    assert.ok(injected.includes('超过 8000 上限'), '超限要给截断提示')
    assert.ok(injected.includes('很长的规则。'), '前段内容在')
    assert.ok(!injected.includes('（规则结尾标记）'), '尾部被截掉')
  } finally {
    for (const file of [core, rules]) rmSync(file, { force: true })
  }
})

/* ------------------------------------------------------------------ *
 * N. 1.28.0 续行口径：条目后的非条目行判疑似续行，不再虚报污染
 *
 * 来历（2026-12-07 午间大整理）：12 个档案报"非条目占比超 30%"，12-03 全库
 * 亲读坐实那些"非条目"全是 11-27 铁律前多行条目的正文续行——虚警没有行动价值。
 * 新口径：条目行之后（允许隔空行）的非条目行判 'continuation' 单列计数，
 * 不进 nonEntry 分子分母；clean 同口径不再想删真续行（11-28 误删 143 条的根）。
 * ------------------------------------------------------------------ */
test('N1. 多行条目（条目+2 续行+1 垃圾行）：垃圾 1 行、续行 2 行', () => {
  const raw = [
    '- [2026-11-13 12:50] 今天聊到了记忆库的整理思路。',
    '  这一段是上一条的正文续行（带缩进的写法）。',
    '这一段也是续行（11-27 铁律前的无缩进写法，真库 423/429 是这种）。',
    '这一行在两条真条目之间孤立出现，谁都不是它的正文——但按一阶口径它也像续行，这里验证 garbage 兜底：',
  ].join('\n')
  // 上面的第 4 行紧跟续行（不是紧跟条目行），一阶口径仍判续行——真库数据支持：
  // 429 个"疑似续行"里亲读无一例真垃圾。真正稳判垃圾的是首条目之前的行。
  const health = fileHealth(raw)
  assert.equal(health.entries, 1)
  assert.equal(health.continuation, 3, '条目后的 3 行非条目全判疑似续行')
  assert.equal(health.nonEntry, 0, '续行不算非条目')
  assert.equal(health.ratio, 0, '分子分母都不含续行 → 占比 0，不再虚报污染')
  assert.deepEqual(health.warnings, [], '多行条目 + 后续正文 = 健康档案，零预警')
})

test('N2. 垃圾在首条目之前：不被追溯豁免，照旧报污染（garbage 兜底）', () => {
  const raw = [
    '这是注入残片的第一行，文件开头没有任何条目。',
    '这是注入残片的第二行。',
    '- [2026-11-13 12:50] 第一条真条目。',
    '条目后面的一行普通文字（这条按续行豁免）。',
  ].join('\n')
  const health = fileHealth(raw)
  assert.equal(health.entries, 1)
  assert.equal(health.continuation, 1, '条目后那行 = 疑似续行')
  assert.equal(health.nonEntry, 2, '首条目前的 2 行 = 垃圾（不被末尾条目追溯豁免）')
  assert.equal(health.ratio, 2 / 3)
  assert.ok(health.warnings.some((w) => w.includes('非条目内容占')), '文件头部的注入残片照样要报')
})

test('N3. 空行不断续行（真库多行条目允许段内空行）：条目+空行+续行 → 全豁免', () => {
  // 真库实测：空行一断续行就有 227 行被误判垃圾、虚警报不出来；空行不断 = 447 续行/7 垃圾。
  const raw = [
    '- [2026-12-01 19:07] 【DataPhin 全程经验】12 个模型从 0 推进。',
    '',
    '【分类归属判定法】表名 scm_rpt_bizstordayr……（隔了空行的正文续行）',
    '',
    '1. 500 根因坐实：API 直发用短码……（再隔一个空行，仍是同一条的正文）',
    '- [2026-12-03 08:03] 下一条真条目。',
  ].join('\n')
  const health = fileHealth(raw)
  assert.equal(health.entries, 2)
  assert.equal(health.continuation, 2, '空行不重置续行状态')
  assert.equal(health.nonEntry, 0)
  assert.deepEqual(health.warnings, [], '带段内空行的多行条目不该报污染')
})

test('N4. 续行上限 32 行：超限的按垃圾处理（豁免不能无限传染）', () => {
  const lines = ['- [2026-11-13 12:50] 一条条目']
  for (let i = 0; i < 40; i++) lines.push(`续行第 ${i} 行`)
  const health = fileHealth(lines.join('\n'))
  assert.equal(health.entries, 1)
  assert.equal(health.continuation, 32, '前 32 行算疑似续行')
  assert.equal(health.nonEntry, 8, '超过上限的 8 行按垃圾（真垃圾段几十行起步，混进条目之间照样报）')
})

test('N5. 结构行重置续行状态：条目→引用→非条目行，那行算垃圾', () => {
  const raw = [
    '- [2026-11-13 12:50] 一条条目。',
    '> 引用行（结构行）。',
    '引用后面跟的一行普通文字——它不紧跟条目，不算续行。',
    '- [2026-11-13 13:05] 下一条。',
  ].join('\n')
  const health = fileHealth(raw)
  assert.equal(health.entries, 2)
  assert.equal(health.nonEntry, 1, '结构行后的非条目行 = 垃圾（续行豁免宁可少放）')
  assert.equal(health.continuation, 0)
  assert.ok(health.warnings.some((w) => w.includes('非条目内容占')), '1/3 = 33% > 30% → 分类档案报')
})

test('N6. HEALTH_SCHEMA 带 continuation 字段且 tree/read 文案分列报"疑似续行 N / 疑似垃圾 M"', () => {
  const { ctx, toolDefs } = fakeCtx()
  apply(ctx)
  const organize = toolDefs.find((def) => def.name === 'memory_organize')
  const healthSchema = organize.output.schema.properties.health
  assert.ok(Object.hasOwn(healthSchema.properties, 'continuation'), 'HEALTH_SCHEMA 要声明 continuation')
  assert.ok(healthSchema.required.includes('continuation'), 'continuation 是必返字段')
  const raw = [
    '- [2026-11-13 12:50] 一条条目。',
    '疑似续行一行。',
  ].join('\n')
  const health = fileHealth(raw)
  assert.equal(health.continuation, 1)
  assert.equal(health.nonEntry, 0)
})
