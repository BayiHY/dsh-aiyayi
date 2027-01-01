/**
 * aiyayi-memory — 阿依娅伊自己的记忆（核心三文件 + 两层结构）。
 *
 * 核心记忆：memory.md —— 她亲手挑的"每轮都想带着"的东西（条目文件）。
 *           每个请求注入系统提示，是她的"随身记忆"。
 * 行为规则：rules.md —— 她给自己立的规矩，Markdown 成段说明文字（不是条目列表），
 *           跟核心记忆一起每轮注入。1.10（三文件结构）起从 memory.md 里拆出来。
 * 记忆索引：index.md —— 一行一个二级分类的目录（"- 路径：这里放什么"列表项），
 *           不到具体文件名、不塞原文内容，整个文件就是索引本体，随每轮注入。
 *           1.10 起从 memory.md 的 `<!-- 索引 -->` 段拆出来；老文件的旧段在
 *           第一次 index 动作时自然迁移。
 * 分类记忆：memories/<一级>/<二级>/…/<叶子>.md —— 不那么核心、将来可能要查的，
 *           按她自己发明的分类归档（分类深度不限，叶子=文件，可任意级下钻）。不注入，
 *           需要时用 recall 全库搜索，或 memory_organize 的 read 按索引调取。
 *           每级目录可挂 index.md 做导航（不当档案、不进体检/检索，见 isNonEntryFile）。
 *
 * 整理（tree / read / move / index / forget）也是她自己的家务事。
 *
 * 只用 Node 内建模块，不依赖任何 dsh 包，避免解析风险。
 *
 * 记忆根从哪来（1.5.0 起）：一律问 lib/home.js，不在本文件拼路径。
 * 优先级：location.json 指路文件 > 环境变量 AIYAYI_HOME > 默认 ~/.dsh/aiyayi。
 * 每次调用都重新解析（热切换的前提），所以下面全是函数调用、没有模块级常量。
 * 指路/环境变量指向的根不可达时**硬失败**（抛错），不建空目录、不写空模板。
 */
import { appendFileSync, copyFileSync, createReadStream, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { homedir, hostname } from 'node:os'
import { basename, dirname, extname, join, resolve } from 'node:path'
import {
  codeSelfCheck,
  coreFile,
  driveOf,
  ensureRootDir,
  externalDriveInfoAwait,
  healthCheck,
  indexFile,
  isSystemDrive,
  listCandidatePaths,
  memoryStatus,
  pointerFile,
  prewarmDriveBusTypes,
  relocateTo,
  resolveRoot,
  rulesFile,
  sourceLabel,
  statusLabel,
  systemDrive,
  treeDir,
  __testing as homeTesting,
} from './home.js'
import { registerOwnTool } from './own-tools.js'
import { registerAuthUrlRoute } from './auth-url.js'
import { registerVoiceEnsureRoute } from './voice-endpoint.js'
import { buildWhoami, parseCmdlineEngine, readPortFromWebUrl, readSelfCmdlineRaw } from './whoami.js'
import { auditManifestPaths } from './toolkit-manifest.js'
import { autostartDashboard } from './dashboard-autostart.js'
import { autostartAsr } from './asr-autostart.js'
// 1.30.13：自举补装（dsh-aiyayi-model 缺失自愈）——启动早期判定+异步补装，见 lib/self-boot.js。
import { ensureModelInstalled } from './self-boot.js'

/** Loader 身份。 */
export const name = 'aiyayi-memory'

/** 需要的服务。 */
export const inject = ['systemPrompt', 'tools']

const CORE_HEADER = [
  '# 阿依娅伊的核心记忆',
  '',
  '<!-- schema: v2 -->',
  '> 条目行：- [时间] 类别｜内容；记忆索引在 index.md（三文件结构），这个文件只放条目。',
  '> 这个文件是她的核心记忆本身，可以手动修，但一般让她自己写。',
  '',
  '',
].join('\n')

/** 行为规则文件模板：只在首次创建时写入（已存在绝不覆盖）。 */
const RULES_HEADER = [
  '# 阿依娅伊的行为规则',
  '',
  '<!-- schema: v2 -->',
  '<!-- 规则文件：写成段的说明文字，不是条目列表；随每轮"我的记忆"一起注入。',
  '     手动可改；memory_organize 的 move 支持 to: "rules"，把一条记忆升格成规则；',
  '     它不是条目档案，健康度不按条目口径检查。 -->',
  '',
  '',
].join('\n')

/**
 * 记忆索引文件模板：整个文件就是索引本体。模板只有一行说明注释——
 * 注入与 getIndex 都会剥掉注释，所以"只有模板"视同空索引，
 * 兼容期会回退去读 memory.md 里的旧索引段（迁移前存量）。
 * 注意保持单行：多行注释的续行会被当成索引正文漏出来。
 */
const INDEX_HEADER = [
  '<!-- schema: v2 -->',
  '<!-- 记忆索引：一行一个分类（"- 路径：这里放什么｜何时翻：xxx"列表项），不塞原文内容；分类树不限深度，路径可多级；由 memory_organize 的 index 动作维护，新分类档案会自动登记；precompact 默认不追加。 -->',
].join('\n')

const INDEX_BEGIN = '<!-- 索引 -->'
const INDEX_END = '<!-- /索引 -->'

const KINDS = ['用户', '关系', '我', '事情']
const DEFAULT_LEAF = '杂记'
const MAX_CORE_CHARS = 12000
/** 规则文件全文注入上限（三文件结构新增）：超限截断并加提示，完整版永远在 rules.md。 */
const MAX_RULES_CHARS = 8000
const MAX_RECALL = 50
/**
 * 分类树的深度护栏（不是语义上限）。
 * 2026-12-19 记忆结构优化一期：分类树改为不限深度，叶子文件可就地展开成目录继续下分。
 * 这里保留一个大数护栏，只为挡住误用（如把整盘当分类传进来）导致的异常深递归；
 * 正常使用远到不了。所有递归 walk 必须另带 realpath 去重防 junction 环（见 walkTree）。
 */
const MAX_DEPTH = 32

/* 健康度判据（2026-11-13 起，memory_organize 的 tree/read 会报）：
 *  - 非条目行占比 > 阈值：正常的档案几乎全是条目行，混进大段别的东西就是异常；
 *    **阈值按档案类型分开**：核心记忆 50%，分类档案 30%；
 *  - 字节数 > 条目数 × 平均条目长度 × 5：条目还在，但文件被非条目文本撑大了
 *    （266KB 那次事故就是这种：条目没少多少，字节数是条目的几十倍）。
 * 判据只是"该看一眼"的提示，不是"一定坏了"。
 *
 * 2026-11-13 修正（1.6.2 上线后实测发现）：
 *  1.6.2 初版把核心记忆的索引段（`<!-- 索引 -->` … `<!-- /索引 -->` 之间几十行
 *  纯文本目录）、`#` 标题行、`>` 引用行、`---` 分隔线全都算成"非条目垃圾"，
 *  于是发版方本机那份带索引段的核心 memory.md 一上来就被报 71.6% 污染——纯属误报。
 *  根因是 fileHealth 和 renderCore 各写一套过滤规则（renderCore 早就排除了
 *  标题/引用/索引标记，fileHealth 没跟上）。改法两条：
 *  ① 抽出共用的 isStructuralLine，fileHealth 与 renderCore 同口径过滤；
 *  ② 核心记忆带着索引骨架，天然比分类档案"结构行多"，阈值单独给 50%。
 *  原则：**只报可疑迹象，不把"不是条目本身"当罪**——告警响多了会被忽略，
 *  真正该看一眼的 266KB 那种反而被淹没。 */
const HEALTH_RATIO_MAX = 0.3
const HEALTH_RATIO_MAX_CORE = 0.5
const HEALTH_BYTES_FACTOR = 5

/**
 * 这个档案是不是核心记忆（memory.md）。只用于给健康度选阈值。
 * @param {string} file 档案的绝对路径
 */
function isCoreFile(file) {
  return file === coreFile()
}

/**
 * 这个档案是不是"非条目档案"（rules.md / index.md）。
 *
 * 它们不是条目文件：rules.md 是成段说明文字、index.md 是分类行目录，
 * "非条目占比""字节数远超条目内容""注入指纹"这套为条目档案设计的健康度判据
 * 对它们**全部不适用**——规则文件 100% 是"非条目"天经地义，索引文件天生带着
 * `<!-- 索引 -->` 标记行。不豁免的话就是 1.6.2 那次 71.6% 误报的重演（那次是
 * 索引段被当垃圾，这次会是整个 rules.md 被当垃圾）。
 * @param {string} file 档案的绝对路径
 */
function isNonEntryFile(file) {
  if (file === rulesFile() || file === indexFile()) return true
  // 2026-12-19 记忆结构优化一期：分类树不限深度、每级目录可挂 index.md 做导航。
  // 任何位于 memories 树内、basename 为 index.md 的文件都是索引，不是条目档案——
  // 健康度/体检/clean 全部豁免，recall 也不把它当条目命中（listTreeFiles 直接排除）。
  // 用 normalizeAbsPath 归一后做前缀比较，防 `memories2` 之类兄弟目录误吞。
  const abs = normalizeAbsPath(file)
  const tree = normalizeAbsPath(treeDir())
  return basename(abs) === 'index.md' && isInsideNormalizedDir(abs, tree)
}

/**
 * 安全递归遍历目录树（2026-12-19 记忆结构优化一期）：realpath 去重防 junction/symlink
 * 环 + 大数深度护栏。移除"三级上限"后所有递归 walk 都走这里，杜绝环导致无限递归。
 *
 * 判据：
 *  - 每个目录（含起点）先 realpathSync 归一化，进 visited 集合；命中即跳过（环/重复路径）；
 *  - junction/symlink 用 realpath + statSync 判真实目标是否目录，跟随遍历但凭 visited 防环；
 *  - depth 从 1 起，达到 maxDepth 不再下钻（护栏，不是语义上限）；
 *  - 隐藏项（. 开头）跳过，与既有 walk 口径一致。
 * @param {string} dir 起始目录绝对路径
 * @param {(entry: {full: string, name: string, rel: string, isDir: boolean, depth: number}) => void} visit
 *        对每个条目回调；rel 是相对起始 dir 的斜杠路径（目录不带尾斜杠）。
 * @param {{maxDepth?: number}} [opts]
 */
/* ------------------------------------------------------------------ *
 * 检索热路径缓存（2026-12-19 性能优化，hh-perf-fix）：
 * 每次 recall 都全库重读 126 个档案 + 17 层目录枚举，热查询 p50≈179ms，
 * 瓶颈是重复 I/O 不是打分。这里给模块级内存缓存，只放内存、绝不落盘
 * （mem_sync 三台设备同步，落盘缓存=同步冲突源），不用 fs.watch（/sdcard
 * fuse 上不可靠），失效只靠每次查询 statSync 的 mtimeMs+size 双因子比对：
 * 外部进程/别的设备同步改文件后，下次查询 stat 必然发现变化→自动重读。
 * 三台设备各自进程各建各的缓存，天然无共享状态。
 * 缓存对象：
 *  - searchFileCache：档案解析产物（parseLine+预拼 haystack）；
 *  - searchDirCache：walkTree 每层 readdir 的 Dirent 快照（目录 mtime+size 失效，
 *    realpath 防环逻辑在 walkTree 里原样保留）；
 *  - ensureExistsCache：ensureCore 三文件「已确认存在」状态（同一套双因子）。
 * 写路径双保险：本进程写入点（appendEntry/rewriteFile/ensureOne 建档）主动失效；
 * 单文件 >8MB 不缓存每次直读（防记忆根被外挂巨型文件撑爆内存）。
 * ------------------------------------------------------------------ */
const searchDirCache = new Map()

/** realpath 缓存（walkTree 防环用）：key=目录路径，value={mtimeMs,size,real}。
 * 环检测的判重键，语义只依赖「同一真实目录→同一键」；双因子失效防 junction 改指向。 */
const searchRealpathCache = new Map()

/** 带双因子缓存的 realpathSync：stat 命中直接回缓存值，否则真算并登记。
 * 目标不存在/不可解析返回 resolve 兜底（与原 walkTree 兜底一致）。 */
function searchRealpathCached(dir) {
  const key = resolve(dir)
  const stat = searchStatOf(key)
  if (stat !== null) {
    const hit = searchRealpathCache.get(key)
    if (hit !== undefined && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) return hit.real
  }
  let real
  try {
    real = realpathSync(key)
  } catch {
    real = key
  }
  if (stat !== null) searchRealpathCache.set(key, { mtimeMs: stat.mtimeMs, size: stat.size, real })
  return real
}

/** stat 摘要（缓存失效双因子：mtimeMs+size）；读不到返回 null（文件/目录不存在等）。 */
function searchStatOf(file) {
  try {
    const st = statSync(file)
    return { mtimeMs: st.mtimeMs, size: st.size }
  } catch {
    return null
  }
}

/**
 * 带缓存的 readdir（walkTree 每层专用）：目录 stat 双因子命中直接给 Dirent 快照。
 * Dirent 只被 walkTree 只读（name/isDirectory/isFile/isSymbolicLink），复用安全。
 * 返回 null = 目录读不出（调用方按原行为跳过该层）。
 */
function searchReaddirCached(dir) {
  const key = resolve(dir)
  const stat = searchStatOf(key)
  if (stat !== null) {
    const hit = searchDirCache.get(key)
    if (hit !== undefined && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) return hit.names
  } else {
    searchDirCache.delete(key)
  }
  let names = null
  try {
    names = readdirSync(key, { withFileTypes: true })
  } catch {
    return null
  }
  if (stat !== null) searchDirCache.set(key, { mtimeMs: stat.mtimeMs, size: stat.size, names })
  return names
}

function walkTree(dir, visit, opts = {}) {
  const maxDepth = Number.isSafeInteger(opts?.maxDepth) ? opts.maxDepth : MAX_DEPTH
  const visited = new Set()
  // 2026-12-19 性能优化：realpath 走双因子缓存（searchRealpathCached），防环语义
  // 不变——判重键仍是真实路径，junction 改指向由 mtime+size 失效兜住。
  const seed = searchRealpathCached(dir)
  visited.add(seed)
  const stack = [{ dir: seed, prefix: '', depth: 1 }]
  while (stack.length > 0) {
    const entry = stack.pop()
    const current = entry.dir
    const prefix = entry.prefix
    const depth = entry.depth
    // 2026-12-19 性能优化：readdir 走 mtime+size 缓存（searchReaddirCached），
    // 目录没变直接复用 Dirent 快照；读不出=跳过该层（原行为）。
    const names = searchReaddirCached(current)
    if (names === null) continue
    for (const item of names) {
      if (item.name.startsWith('.')) continue
      const full = join(current, item.name)
      const rel = prefix.length > 0 ? `${prefix}/${item.name}` : item.name
      let isDir = item.isDirectory()
      let isFile = item.isFile()
      if (item.isSymbolicLink()) {
        // junction/symlink：Dirent 在部分 Node 版本 isDirectory() 会跟随；统一 realpath
        // 判真实目标形态，跟随遍历但靠 visited 去重挡环。
        let real
        let st
        try {
          real = realpathSync(full)
          st = statSync(real)
        } catch {
          continue
        }
        isDir = st.isDirectory()
        isFile = st.isFile()
      }
      if (isDir) {
        const key = searchRealpathCached(full)
        if (visited.has(key)) continue
        visited.add(key)
        visit({ full, name: item.name, rel, isDir: true, depth })
        if (depth < maxDepth) stack.push({ dir: key, prefix: rel, depth: depth + 1 })
      } else if (isFile) {
        visit({ full, name: item.name, rel, isDir: false, depth })
      }
    }
  }
}

/**
 * 每一条都是"整行就是结构"的形态，行首锚定。
 *  - `# 标题`：1~6 个 # 后面必须跟空白（`#号方案没了` 是真内容，不能豁免）；
 *  - `> 引用`：`>` 后面必须跟空白或整行只有 `>`（`-> 指向` 是真内容）；
 *  - `---` / `***` / `___`：CommonMark 分隔线，同一字符 3 个以上、只有空白即可。
 */
const STRUCTURAL_RULES = [/^#{1,6}(?:\s|$)/, /^>(?:\s|$)/, /^(?:-{3,}|\*{3,}|_{3,})$/]

/**
 * 这行是不是"结构性行"——渲染/排版用途，本身不是记忆内容，健康度统计里
 * 既不算条目也不算非条目（当空行跳过）。
 *
 * 两种口径，按调用场景分：
 *  - 默认（不传 options）：**切段 Markdown 用**，与 renderCore 的老口径一致
 *    （`startsWith('#')` / `startsWith('>')`）。注入正文宁可多剥几行，
 *    因为进 prompt 的残留 noise 比少一行的代价大；
 *  - `{keepRules: true}`：**健康度统计用**，改走 STRUCTURAL_RULES 的按规则表，
 *    只豁免真正整行是结构的行，避免把真内容误判成结构行、把垃圾藏起来。
 *
 * 索引段两边都得**整段跳过**（不是只跳标记行）：段里除了目录还有指到 docs/ 的
 * 指针行，形状上可能像条目，但它们是索引骨架，不是记忆条目。
 *
 * @param {string} trimmed 已 trim 的行
 * @param {{inIndex?: boolean, keepRules?: boolean}} [state] 行序遍历状态（跨行会改写 inIndex）
 */
function isStructuralLine(trimmed, state = {}) {
  // schema 头标记：健康度（keepRules 口径）与注入正文（默认口径）两边都要豁免。
  // 不能只把规则塞进 STRUCTURAL_RULES——那套只在 keepRules 分支查，注入侧根本不走，
  // 标记会混进每轮 prompt。这里精确单行判断，两个口径都认（MEMORY_SCHEMA_MARK 在文件后段定义，
  // 函数运行时模块已求值完，无 TDZ 问题）。
  if (trimmed === MEMORY_SCHEMA_MARK) return true
  if (state.inIndex === true) {
    if (trimmed === INDEX_END) state.inIndex = false
    return true
  }
  if (trimmed === INDEX_BEGIN) {
    state.inIndex = true
    return true
  }
  if (state.keepRules !== true) {
    // 标题 / 引用（说明块）/ 分隔线：都是结构，不是内容。切段 Markdown 用。
    return trimmed.startsWith('#') || trimmed.startsWith('>') || (trimmed.length >= 3 && /^-{3,}$/.test(trimmed))
  }
  // 按规则表了解析：只认行首锚定、整行就是结构的那几种，
  // 避免把 `# 号方案…`、`-> 指向…` 这类真内容误判掉（结构豁免宁可少放、不能多放）。
  return STRUCTURAL_RULES.some((rule) => rule.test(trimmed))
}

/**
 * 一行在"条目档案口径"里算什么（1.14.0 抽出来，fileHealth 与 clean 共用）。
 *
 * 为什么抽成一个函数：clean 要删的"垃圾行"必须与 tree/read 报的"非条目"**完全同源**
 * ——否则清理会把 tree 认为正常的行删掉、或者清完 tree 仍报污染（两套口径互相打脸）。
 * 判定顺序固定为：空行 → 结构行（isStructuralLine，keepRules 口径）→ 条目行（parseLine）
 * → 条目后续行（continuation）→ 剩下的才是垃圾。调用方必须传同一个行序状态
 * （`{keepRules: true}` 且跨行复用），因为索引段的 `inIndex` 和"上一行是不是条目"
 * 都是跨行状态。
 *
 * 1.28.0 续行口径：条目行之后（**允许隔着空行**，与真库多行条目的历史写法一致
 * ——2026-12-07 实测：空行一断就会把 227 行真续行误判成垃圾，虚警报不出来；
 * 空行不断则 447 续行 / 7 垃圾，与 12-03 全库亲读结论吻合）的非空、非结构、
 * 非条目行判 'continuation'（疑似条目续行）。两个兜底防"豁免无限传染"：
 *  ① 单段上限 32 行（真库条目到条目之间最长 24 行，超限按垃圾——真垃圾段
 *     几十行起步，混在条目之间照样报）；
 *  ② garbage 兜底（lastEntrySeen）：第一条目出现之前的非条目行不算续行——
 *     文件头部的整段注入残片不能因为文件末尾有条目就被追溯豁免。
 * 结构行重置"紧邻条目"状态：条目 → 引用/标题 → 非条目行，那条非条目行算垃圾
 * （续行豁免宁可少放、不能多放）。
 * @param {string} line 原始行（未 trim）
 * @param {{inIndex?: boolean, keepRules?: boolean, lastWasEntry?: boolean, lastEntrySeen?: boolean, entryRun?: number}} state 行序遍历状态
 * @returns {'empty'|'structural'|'entry'|'continuation'|'garbage'}
 */
/** 单段最多认几行续行：真库条目到条目间隔最长 24 行，32 是留了余量的兜底。 */
const MAX_CONTINUATION_RUN = 32

function classifyLine(line, state = {}) {
  const trimmed = String(line ?? '').trim()
  if (trimmed.length === 0) return 'empty'
  if (isStructuralLine(trimmed, state)) {
    state.lastWasEntry = false
    state.lastEntrySeen = false
    return 'structural'
  }
  if (parseLine(trimmed) !== null) {
    state.lastWasEntry = true
    state.lastEntrySeen = true
    state.entryRun = 0
    return 'entry'
  }
  if (state.lastEntrySeen === true && (state.entryRun ?? 0) < MAX_CONTINUATION_RUN) {
    state.lastWasEntry = false
    state.entryRun = (state.entryRun ?? 0) + 1
    return 'continuation'
  }
  return 'garbage'
}

/* ------------------------------------------------------------------ *
 * P1 段落型档案形态判定（2026-12-20 施工单 P1，热载副本 D1 合并回正式版）。
 * 段落型 = memories/ 下非空、剔掉空行与结构行后**零条目行**的档案——正经
 * 散文笔记（口径说明、裁决清单等）。1.34.1 及之前三处失灵：read 报"还没有
 * 条目"正文读不出；check/tree 把它整档误报 100% 污染；clean 确认后整份清空
 * （数据安全级）。刀路：解析层加形态判定，read 吐全文、check/tree 改判
 * "形态不适用条目体检"、clean 拒跑并提示走 read-docs+write-docs 整份重写。
 * 混合形态（条目+散段）不判段落型，维持现口径。
 * 与热载副本 paragraphFormOf 同一字面口径（副本：
 * aiyayi-memory/tools/mem_organize_hotfix.cjs；diff 文档：aiyayi-memory/
 * docs/shared/projects/20261220-memory_organize-P1P5热载副本-diff.md）。
 * ------------------------------------------------------------------ */

/** 段落型判定的条目行形状（与 parseLine 同一口径的布尔版，无状态、不依赖 kind）。 */
function isEntryLineShape(line) {
  const m = /^-\s*\[([^\]]*)\]\s*(.+)$/.exec(String(line ?? '').trim())
  return m !== null && m[2].trim().length > 0
}

/**
 * 段落型档案判定：非空 && 剔掉空行/结构行后没有一条条目行 → true。
 * 结构行口径与 isStructuralLine 的默认分支对齐（#/引用/---/索引标记），
 * 但这里是无状态单行判断（形态判定不需要索引段跨行状态——索引标记行
 * 本身两条都认，够用）。空文件返回 false（空档案走各自的"空的"分支）。
 * @param {string} raw 文件原文
 * @returns {boolean}
 */
function paragraphFormOf(raw) {
  const text = String(raw ?? '')
  if (text.trim().length === 0) return false
  const lines = text.split(/\r?\n/)
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return !lines.some((line) => {
    const trimmed = line.trim()
    if (trimmed.length === 0) return false
    if (trimmed.startsWith('#') || trimmed.startsWith('>') || (trimmed.length >= 3 && /^-{3,}$/.test(trimmed)) || trimmed === '<!-- 索引 -->' || trimmed === '<!-- /索引 -->') return false
    return isEntryLineShape(trimmed)
  })
}

/**
 * 一个档案的客观健康度（只读统计，绝不改文件）。
 *
 * 为什么要有它：precompact 垃圾沉淀事故（2026-11-13）把 `memories/事情/经验.md`
 * 灌到 266KB，注入文本里带条目行，被解析器当成正常条目 → 同内容 ×3 重复。
 * 当时 memory_organize 的 read 只显示"解析得出来的条目"，文件真实多大、
 * 混了多少非条目垃圾一概看不见，是事后用别的工具直读文件才发现 266KB 的。
 * 教训：工具不能只报"它理解的内容"，还得报"文件本身的客观状态"。
 *
 * 口径（2026-11-13 1.6.3 起）：
 *  - 先剔结构性行（isStructuralLine 按 STRUCTURAL_RULES：`# 标题`、`> 引用`、
 *    `---` 分隔线、整段 `<!-- 索引 -->` … `<!-- /索引 -->` 含两个标记行）——
 *    既不算条目也不算非条目；
 *  - entries：剩下的行里能按 `- [时间] …` 解析出来的（与 read/tree/forget 同口径）；
 *  - nonEntry：剩下的非空行里、解析不出条目的（`- [` 开头的残缺行、纯文本、注入残留…）；
 *  - ratio = nonEntry / (entries + nonEntry)，分子分母都只算"内容行"；
 *  - avgEntryBytes：条目行的平均字节数，用来做"文件被撑大"的判据，无条目时 0。
 *
 * 性能：调用方只读一次文件，统计全部基于同一份文本，不重复读盘。
 *
 * @param {string} raw 文件原文
 * @param {{isCore?: boolean, nonEntry?: boolean}} [options] isCore=true 用核心记忆的阈值（0.5）；
 *        nonEntry=true 是规则/索引这类非条目档案，条目口径的三条判据（占比/膨胀/注入指纹）全部豁免
 */
function fileHealth(raw, options = {}) {
  const text = String(raw ?? '')
  const lines = text.split(/\r?\n/)
  // 末尾换行会 split 出一个空串，那不是一行内容。
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  const ratioMax = options?.isCore === true ? HEALTH_RATIO_MAX_CORE : HEALTH_RATIO_MAX
  // 非条目档案（rules/index）：条目口径的三条判据全部豁免（见 isNonEntryFile 注释），
  // 字节/行数等客观统计照常返回，供 read/tree 展示。
  const nonEntryFile = options?.nonEntry === true
  // P1（2026-12-20）：段落型档案（非空且零条目行的分类档案）——条目口径的三条
  // 污染判据（占比/字节膨胀/尾注建议）对它必然 100% 误报（全部正文都是"非条目"），
  // 全部豁免；PE 字节污染与注入指纹是真异常，照报不豁免。核心记忆不参与段落判定
  // （core 是条目档案，空的走各自的分支）。
  const paragraphForm = nonEntryFile === true || options?.isCore === true ? false : paragraphFormOf(text)
  const indexState = { keepRules: true }
  let entries = 0
  let nonEntry = 0
  let continuation = 0
  let entryBytes = 0
  let continuationBytes = 0
  for (const line of lines) {
    // 与 clean 严格同源的一行判定（classifyLine 就是这套口径的唯一真源）。
    // continuation（疑似条目续行）单独计数，不进 nonEntry 的分子分母——
    // 1.28.0 口径修正：11-27 铁律前的多行条目不该被报成"被污染"。
    const kind = classifyLine(line, indexState)
    if (kind === 'empty' || kind === 'structural') continue
    if (kind === 'entry') {
      entries += 1
      entryBytes += Buffer.byteLength(line.trim(), 'utf8')
    } else if (kind === 'continuation') {
      continuation += 1
      continuationBytes += Buffer.byteLength(line.trim(), 'utf8')
    } else {
      nonEntry += 1
    }
  }
  const nonEmpty = entries + nonEntry
  const bytes = Buffer.byteLength(text, 'utf8')
  const avgEntryBytes = entries > 0 ? Math.round(entryBytes / entries) : 0
  const ratio = nonEmpty === 0 ? 0 : nonEntry / nonEmpty
  const warnings = []
  // PE（2026-12-08）：binary 污染检测——NUL 与控制字节逐字节计数（12-08 实锤：
  // 暗影回忆录.md 646 个 NUL 让 grep 报 binary，健康度旧指标全失明）。任一 >0
  // 即标 ⚠，给计数与行号（≤5 个 + 总数）。rules/index 的非条目豁免**不豁免**这条
  // ——字节污染与条目口径是两回事，三类档案都得验。
  const ctrlStats = controlByteStats(text)
  if (ctrlStats.total > 0) {
    const lineNote = ctrlStats.lines.length > 0
      ? `，行号：${ctrlStats.lines.slice(0, 5).join('、')}${ctrlStats.lines.length > 5 ? ` 等 ${ctrlStats.lines.length} 行` : ''}`
      : ''
    warnings.push(
      `⚠ binary 污染：NUL ${ctrlStats.nul} 个、其余控制字节 ${ctrlStats.ctrl} 个（共 ${ctrlStats.total} 个${lineNote}）——grep 等工具会把这份档案当二进制拒读；用 memory_organize 的 sanitize 动作清洗（先预览亲读、再 confirm 落刀）。`,
    )
  }
  if (!nonEntryFile && !paragraphForm && ratio > ratioMax) {
    const contNote = continuation > 0 ? `；另有 ${continuation} 行疑似条目续行` : ''
    warnings.push(
      `⚠ 这个档案可能被污染了（precompact 垃圾沉淀或批量注入）：非条目内容占 ${percent(ratio)}（${nonEntry} 行非条目 / ${nonEmpty} 行内容${contNote}；标题、引用、分隔线、索引段已排除，疑似条目续行也另计，均不计入分子分母；阈值 ${percent(ratioMax)}）。`,
    )
  }
  if (!nonEntryFile && !paragraphForm && entries > 0 && bytes > (entries * avgEntryBytes + continuationBytes) * HEALTH_BYTES_FACTOR) {
    const contentBytes = entries * avgEntryBytes + continuationBytes
    const factor = Math.round((bytes / Math.max(1, contentBytes)) * 10) / 10
    const contNote = continuation > 0 ? ` + ${continuation} 行疑似续行 ${continuationBytes} 字节` : ''
    warnings.push(
      `⚠ 这个档案可能被污染了（precompact 垃圾沉淀或批量注入）：${bytes} 字节，是条目内容（${entries} 条 × 平均 ${avgEntryBytes} 字节${contNote}）的 ${factor} 倍，阈值 ${HEALTH_BYTES_FACTOR} 倍。`,
    )
  }
  if (nonEntryFile) {
    // 豁免不留预警：条目口径的三条判据豁免——但 PE binary 污染刚已并入 warnings
    // （字节污染与条目口径两回事，rules/index 也要报），这里照原样带出去。
    return { bytes, lines: lines.length, entries, nonEntry, continuation, ratio, avgEntryBytes, ctrlBytes: ctrlStats.total, warnings }
  }
  // 1.7.1：具体指纹的注入检测（比例阈值只说"可疑"，说不出"被灌了整篇提示词"）。
  const injected = detectInjectedMarkers(text, { isCore: options?.isCore === true })
  if (injected.length > 0) {
    const marks = [...new Set(injected.map((hit) => hit.marker))]
    warnings.push(
      `⚠ 检测到**整段注入痕迹**：${injected.length} 行命中已知提示词骨架标记（${marks.map((m) => `「${m}」`).join('、')}），`
      + `首个命中在第 ${injected[0].line} 行（原文：${JSON.stringify(injected[0].sample)}）。`
      + '这不是"多行条目的续行"，是真有整篇提示词/别处内容被灌进来了。',
    )
  }
  if (warnings.length > 0 && !paragraphForm) {
    warnings.push('建议：先备份这个文件，再清掉那些非条目的垃圾段落（move/forget 只认条目行，清不掉它们）；清完用 tree 复核。')
  }
  return { bytes, lines: lines.length, entries, nonEntry, continuation, ratio, avgEntryBytes, ctrlBytes: ctrlStats.total, warnings }
}

/**
 * 已知的"整段灌进来"的骨架标记（1.7.1）。挑的是**几乎不可能作为正常记忆内容出现**
 * 的整行/行首片段：系统提示词的段标题、worker 人格段、运行环境快照、宿主注入的英文段标题。
 * 只按行首匹配（`startsWith` / 整行相等），避免正文里偶然提到这几个词就报污染。
 */
export const INJECTED_MARKERS = [
  '## MCP resource servers',
  'Current runtime context',
  'Your parent agent id is',
  'Tokens prefixed with @ are paths',
  '【你是谁】',
  '【底线】',
  '【思考纪律】',
  '【断点可续】',
  '【收尾必交卷】',
  '【联网规矩】',
  '【手机工具不属于你】',
  '【你的记忆】',
  '【干活的规矩】',
  '<!-- 索引 -->',
]

/**
 * 1.7.1：**注入痕迹检测**——某档案里出现了"明显是别处整段灌进来的东西"。
 *
 * 为什么要有（2026-11-15 实测事故）：`memories/事情/经验.md` 被灌进 410 行系统提示词，
 * 健康度只报"非条目占比高、可能被污染"，但那句话**分不清"多行条目的续行"和"真的被灌了
 * 一整篇提示词"**——实测同时存在两种误判和漏判：干净的多行档案被判 84% 污染（假警报，
 * 差点按提示删掉真内容），而经验.md 那种真污染又只有一句模糊警告。
 *
 * 这一条用**具体指纹**代替模糊比例：认出已知的提示词骨架标记就直接点名报出来，
 * 带行号，人一眼能核对。只读、不改文件；只追加 warning（不动 nonEntry / ratio 口径）。
 *
 * @param {string} text 档案原文
 * @param {{isCore?: boolean}} [options] isCore=true 时 `<!-- 索引 -->` 不算污染（核心记忆本来就有索引段）
 * @returns {Array<{line: number, marker: string, sample: string}>} 命中列表（空 = 没发现）
 */
export function detectInjectedMarkers(text, options = {}) {
  const lines = String(text ?? '').split(/\r?\n/)
  const hits = []
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim()
    if (!trimmed) continue
    for (const marker of INJECTED_MARKERS) {
      if (!trimmed.startsWith(marker)) continue
      // 核心记忆本来就有 `<!-- 索引 -->` 骨架，不能算注入。
      if (marker === '<!-- 索引 -->' && options.isCore === true) continue
      hits.push({ line: i + 1, marker, sample: trimmed.slice(0, 60) })
      break
    }
  }
  return hits
}

/** 0.305 → "30.5%"。 */
function percent(ratio) {
  return `${Math.round(ratio * 1000) / 10}%`
}

/** read 的条目列表之外那一行健康度摘要。 */
function healthSummary(health) {
  const contNote = health.continuation > 0 ? ` / 疑似续行 ${health.continuation}` : ''
  return `健康度：${health.bytes} 字节 / ${health.lines} 行 / ${health.entries} 条条目 / 非条目占 ${percent(health.ratio)}（已排除标题、引用、分隔线、索引段${contNote ? '，续行另计' : ''}）${contNote ? ` / 疑似垃圾 ${health.nonEntry} 行` : ''}`
}

/** tree 里跟在"N 条"后面的简短健康度；空档案不啰嗦。 */
function healthBrief(health) {
  if (health.bytes === 0) return '（空）'
  // 1.28.0：续行与垃圾分列（续行不再充数非条目）——"疑似续行 N / 疑似垃圾 M"。
  if (health.continuation > 0) return `（${health.bytes} 字节 / ${health.lines} 行 / 疑似续行 ${health.continuation} / 疑似垃圾 ${health.nonEntry}）`
  return `（${health.bytes} 字节 / ${health.lines} 行 / 非条目 ${percent(health.ratio)}）`
}

/** 输出 schema 里的健康度结构：三处引用同一份声明，避免手写漂移。 */
const HEALTH_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    bytes: { type: 'integer', description: '文件真实字节数（UTF-8）。' },
    lines: { type: 'integer', description: '文件真实行数（不含末尾换行造成的那一行）。' },
    entries: { type: 'integer', description: '解析得出的条目行数（不含已排除的结构性行）。' },
    nonEntry: {
      type: 'integer',
      description: '排除结构性行（# 标题、> 引用、--- 分隔线、整段 <!-- 索引 -->…<!-- /索引 -->）与疑似条目续行之后，非空但解析不出条目的行数（疑似垃圾）。',
    },
    continuation: {
      type: 'integer',
      description: '1.28.0：疑似条目续行行数——紧跟条目行的非空非结构非条目行（单条上限 32 行，超限按垃圾）。不计入 nonEntry 与 ratio 的分子分母。',
    },
    ratio: {
      type: 'number',
      description: '非条目占比 = nonEntry / (entries + nonEntry)（结构性行与疑似条目续行不计入分子分母），0~1。预警阈值：核心记忆 0.5、分类档案 0.3。',
    },
    avgEntryBytes: { type: 'integer', description: '条目行平均字节数，无条目时为 0。' },
    ctrlBytes: { type: 'integer', description: 'PE（2026-12-08）：控制字节总数（NUL + \\x01-\\x08 与 \\x0B-\\x1F，\\n \\t \\r 放行）；0 = 干净。>0 时 warnings 必带 binary 污染 ⚠（计数+行号），sanitize 动作可清洗。' },
    warnings: { type: 'array', items: { type: 'string' }, description: '污染预警与建议动作；健康时为空数组。' },
  },
  required: ['bytes', 'lines', 'entries', 'nonEntry', 'continuation', 'ratio', 'avgEntryBytes', 'ctrlBytes', 'warnings'],
}

/** forget 的候选结构（多命中/近似命中共用）：档案 + 文件 + 行号 + 时间戳 + 摘要。 */
const FORGET_CANDIDATE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    path: { type: 'string', description: '档案：core（核心记忆）或分类路径，如 "事情/经验"。' },
    file: { type: 'string', description: '这个条目的文件绝对路径。' },
    line: { type: 'integer', description: '条目在文件里的行号（1 起）。' },
    time: { type: 'string', description: '条目里存的时间戳原文。' },
    kind: { type: 'string', description: '类别（核心条目才有：用户/关系/我/事情），分类条目为空串。' },
    content: { type: 'string', description: '条目内容。' },
    preview: { type: 'string', description: '一行预览：[时间] 类别｜内容（超长截断）。' },
  },
  required: ['path', 'file', 'line', 'time', 'kind', 'content', 'preview'],
}

/** edit/forget 失配时的模糊候选（第五轮第一批）：候选结构 + 相似度分与重合词。 */
const FUZZY_CANDIDATE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    path: { type: 'string', description: '档案：core（核心记忆）或分类路径，如 "事情/经验"。' },
    file: { type: 'string', description: '这个条目的文件绝对路径。' },
    line: { type: 'integer', description: '条目在文件里的行号（1 起）。' },
    time: { type: 'string', description: '条目里存的时间戳原文。' },
    kind: { type: 'string', description: '类别（核心条目才有：用户/关系/我/事情），分类条目为空串。' },
    content: { type: 'string', description: '条目内容。' },
    preview: { type: 'string', description: '一行预览：[时间] 类别｜内容（超长截断）。' },
    score: { type: 'number', description: '相似度（0~1，两位小数）：重合 unit 数 ÷ match 的 unit 数。' },
    matchedWords: { type: 'array', items: { type: 'string' }, description: '两段里都出现的重合 unit（诊断"像在哪"用）。' },
  },
  required: ['path', 'file', 'line', 'time', 'kind', 'content', 'preview', 'score', 'matchedWords'],
}

/**
 * 保证核心三文件都在（三文件结构）：memory.md / rules.md / index.md。
 * **路径不可达时抛错**（1.5.0 起的硬失败），只有「默认路径首次不存在」才允许
 * 建目录 + 写模板；模板写入失败仍然吞掉（目录可读不可写的极端场景不该让预设
 * 挂载失败）。已存在的文件绝不覆盖。
 * @returns {string} 核心记忆文件路径
 */
function ensureCore() {
  ensureRootDir()
  const file = coreFile()
  ensureOne(file, CORE_HEADER)
  ensureOne(rulesFile(), RULES_HEADER)
  ensureOne(indexFile(), INDEX_HEADER)
  return file
}

/**
 * 单个文件的"缺了才写模板"；写失败静默（调用方 ensureCore 统一吞）。
 * 2026-12-19 性能优化：existsSync 换「确认存在」缓存（mtimeMs+size 双因子，
 * 见 searchExistsCache）——文件在且没变就不再问盘，首次确认/失效后回真盘。
 * 模板写入成功后主动登记缓存；外部删档由 stat 变 null 兜住。
 */
function ensureOne(file, template) {
  try {
    const stat = searchStatOf(file)
    if (stat !== null) {
      searchExistsCache.set(file, stat)
      return
    }
    searchExistsCache.delete(file)
    writeFileSync(file, template, 'utf8')
    const created = searchStatOf(file)
    if (created !== null) searchExistsCache.set(file, created)
  } catch {
    /* 目录不可写时保持静默：插件不该因此让预设挂载失败。 */
  }
}


function stamp() {
  const now = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`
}

/** 剥掉开头重复的类别前缀（"用户｜用户｜内容" → "内容"）。子代手改可能写出双前缀。 */
function stripRepeatedKindPrefix(text) {
  let rest = String(text ?? '').trim()
  for (let i = 0; i < KINDS.length + 1; i++) {
    const split = rest.match(/^([^｜|]*)[｜|]\s*(.+)$/)
    if (split === null || split[2].trim().length === 0) break
    if (!KINDS.includes(split[1].trim())) break
    rest = split[2].trim()
  }
  return rest
}

/** 解析一条记忆行；兼容 `- [时间] 类别｜内容`（核心）与 `- [时间] 内容`（分类树）。 */
function parseLine(line) {
  const match = /^-\s*\[([^\]]*)\]\s*(.+)$/.exec(line.trim())
  if (match === null || match[2].trim().length === 0) return null
  const time = match[1].trim()
  const rest = match[2].trim()
  const split = rest.match(/^([^｜|]*)[｜|]\s*(.+)$/)
  if (split !== null && split[2].trim().length > 0) {
    return { time, kind: split[1].trim(), content: stripRepeatedKindPrefix(split[2].trim()) }
  }
  return { time, kind: '', content: rest }
}

/* ------------------------------------------------------------------ *
 * PB5（2026-12-07 第二轮）：可疑条目检测的正则。
 * 背景：clean 只管非条目行，条目行内的病（光杆条目/模型腔/超长）它看不见
 * ——12-07 验尸时"继续""全线收口，给你交总账："这类光杆条目一直躺在真库
 * 里。check 动作只报不删，正文病与"非条目垃圾"分治。
 * ------------------------------------------------------------------ */

/** 光杆/截断条目：时间戳后没有正文，或以冒号/破折号截断收尾（"继续""…总账："）。 */
const SUSPICIOUS_BARE_RE = /^(?:继续|收口|收尾|待续|占位|TODO|todo|备忘)$/

/**
 * 光杆条目：条目正文为空壳——空、只有续写标记词、或以冒号/破折号收尾
 * （"给你交总账："后面什么都没有）。precompact 沉淀链断头的典型形状。
 */
function isBareEntry(content) {
  const text = String(content ?? '').trim()
  if (text.length === 0) return true
  if (SUSPICIOUS_BARE_RE.test(text)) return true
  return /[：:—-]$/.test(text)
}

/** 模型腔条目：precompact 思考链直写的形状（PA1 之前的产物，或显式沉淀漏网的）。 */
const SUSPICIOUS_MONOLOGUE_RE = /^(?:让我|等下|等等|我先|我再想想|我该怎么|Let me|I should|I need to|Okay,|Now —)/

/** 模型腔正文中常夹的过程性元话（≥2 处算思考链原文，正常结论不会这样写）。 */
const SUSPICIOUS_PROCESS_PHRASES = ['让我理一下', '等等——', '我再想想', '先看一下', '接下来我', '我应该']

/**
 * 模型腔条目：开头命中思考链腔，或正文夹 ≥2 处过程性元话（借鉴
 * lib/precompact.js PA1 的词表形状，双剑合并不误伤正常结论条目）。
 */
function isMonologueEntry(content) {
  const text = String(content ?? '').trim()
  if (text.length === 0) return false
  if (SUSPICIOUS_MONOLOGUE_RE.test(text)) return true
  let hits = 0
  for (const phrase of SUSPICIOUS_PROCESS_PHRASES) {
    if (text.includes(phrase)) hits += 1
  }
  return hits >= 2
}

/** 超长条目线（字节）：超过它 read/tree 全文注入就疼了，check 报出来供瘦身。 */
const SUSPICIOUS_LONG_BYTES = 1200

/**
 * PB5：单条条目可疑检测。返回 null = 无嫌疑；有嫌疑返回 {kind, note}。
 * kind: bare（光杆/截断）| monologue（模型腔）| long（超长，≥1200 字节）
 * 一条只报一个主嫌疑（bare > monologue > long），避免重复点名。
 */
function suspiciousEntry(parsed, rawLine) {
  const content = String(parsed?.content ?? '')
  if (isBareEntry(content)) return { kind: 'bare', note: '光杆/截断条目（时间戳后无正文或以冒号截断）——像沉淀链断头，确认没信息量就 forget' }
  if (isMonologueEntry(content)) return { kind: 'monologue', note: '模型思考链腔条目（独白开头或过程元话≥2处）——12-06 污染同款形状' }
  const bytes = Buffer.byteLength(String(rawLine ?? '').trim(), 'utf8')
  if (bytes > SUSPICIOUS_LONG_BYTES) return { kind: 'long', note: `超长条目（${bytes} 字节 > ${SUSPICIOUS_LONG_BYTES}）——tree 瘦身对象，提炼后缩行或搬 docs` }
  return null
}

/**
 * PB4/PB1 辅助：按一级分类枚举分类档案。
 * @param {string[]} categories listTreeFiles() 的相对路径数组（不含 .md）
 * @returns {Array<{group: string, paths: string[]}>} 一级分类 → 该组下的档案路径（保持原排序）
 */
function groupByTopLevel(categories) {
  const groups = new Map()
  for (const category of categories) {
    const top = category.split('/')[0]
    if (!groups.has(top)) groups.set(top, [])
    groups.get(top).push(category)
  }
  return [...groups.entries()].map(([group, paths]) => ({ group, paths }))
}

/* ------------------------------------------------------------------ *
 * PC2/PC3/PC5（2026-12-08 第三轮）：条目正文里的 docs/ 引用与留观标记。
 * 背景：接骨实战（12-08 01:00-01:10）里"瘦身最大障碍=分不清该条有没有
 * docs 本尊""17 个收口文档靠外派检索员手工 ls 验活""留观到期纪律没有
 * 扫描器"——三件事共用同一套引用提取。
 * ------------------------------------------------------------------ */

/** 条目正文里的 docs/ 引用：`docs/` 后接非空白非终结符（中英文件名都吞，含 .md 与无后缀）。 */
const DOCS_REF_RE = /docs\/[^\s()（）\[\]{}<>，。；：、！？“”‘’"'`|*#]+/g

/**
 * 从一段正文里提取全部 docs/ 引用（去重、剥尾部标点）。
 * @param {string} text 条目正文或段文本
 * @returns {string[]} 引用路径数组（保留 docs/ 前缀原样）
 */
function extractDocsRefs(text) {
  const found = new Set()
  const source = String(text ?? '')
  let match = DOCS_REF_RE.exec(source)
  while (match !== null) {
    const ref = match[0].replace(/[.,;]+$/, '')
    if (ref.length > 5) found.add(ref)
    match = DOCS_REF_RE.exec(source)
  }
  return [...found]
}

/**
 * 引用要验存在的两类根（PC3 约定）：
 *  ① 记忆根 docs/（沉淀经验文档 + docs/shared 记忆文档都在这）；
 *  ② 记忆根父目录的 docs/（设备级工作区文档，如 /sdcard/1/dsh/docs/——
 *     真库条目引用的收口/需求文档大量落在这）。
 * 沙盘/异地布局下第二根只是多查一处，不存在就 when 不可达，不影响第一根判定。
 *
 * 第三类体检根（2026-12-08 第四轮 PC，李浩单 C 项）：源码仓 docs/（src/<仓>/docs）
 * 是活文档聚集地——12-08 实锤两处"死链"其实都活着（r11-勿扰批设计→
 * src/yiyi-selftest/docs/、remote-devices-jump 方案→src/dsh-aiyayi/docs/）。
 * 体检根可配置扩展：配置落 <记忆根>/docs-roots.json（只读配置，不存在=默认
 * 行为完全不变）；形如 {"extraRoots": ["/abs/path/docs", "/abs2/src/dsh-aiyayi/docs"]}。
 * 只影响 check-docs / check 的存在性验证（只读探针），**read-docs 的硬边界
 * （只认记忆根 docs/，拒工程路径）一步不松**。
 */
const DOCS_ROOTS_CONFIG = 'docs-roots.json'

function readExtraDocsRoots() {
  const rootDir = resolve(ensureRootDir().root)
  const raw = readRaw(join(rootDir, DOCS_ROOTS_CONFIG))
  if (raw.trim().length === 0) return []
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return []
  }
  const list = Array.isArray(parsed?.extraRoots) ? parsed.extraRoots : []
  return list
    .map((item) => String(item ?? '').trim())
    .filter((item) => item.length > 0)
    .map((item) => (item.startsWith('~') ? join(homedir(), item.slice(1)) : item))
    .map((item) => resolve(item))
    .filter((item) => item.length > 0)
    .slice(0, 20)
}

/**
 * foreignDocRoots（2026-12-09 第五轮第二批，case 2 建议②）：check-docs 的
 * "已知他机 docs 目录清单"——引用经 normalizeWinPath 归一化后落在这些根下
 * （或命中模式串）时直接归"他机本地"档，**豁免不报死链**。与 extraRoots
 * 并存、语义分开：extraRoots=纳入验证、命中转活；foreignDocRoots=豁免不报。
 * 配置同落 <记忆根>/docs-roots.json（{"foreignDocRoots": ["D:/单位机docs", "F:/汉化/docs/夜班*"]}），
 * 坏 JSON/键缺失/非数组一律静默回退空（沿用 readExtraDocsRoots 的容错风格）。
 * 模式串支持一个尾部 * 通配（其余字符按字面匹配）；只读配置，不验证路径存在。
 */
function readForeignDocRoots() {
  const rootDir = resolve(ensureRootDir().root)
  const raw = readRaw(join(rootDir, DOCS_ROOTS_CONFIG))
  if (raw.trim().length === 0) return []
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return []
  }
  const list = Array.isArray(parsed?.foreignDocRoots) ? parsed.foreignDocRoots : []
  return list
    .map((item) => String(item ?? '').trim())
    .filter((item) => item.length > 0)
    .map((item) => (item.startsWith('~') ? join(homedir(), item.slice(1)) : item))
    .slice(0, 20)
}

/**
 * judgedDeadLinks（2026-12-12 优化 P2）：单条引用级"已裁决豁免"台账。
 * 背景：check-docs 报 66 处死链，绝大多数是 lead 已逐条判过"不动"的他机/源码仓
 * 文档，但工具没地方记裁决，下回照报。docs-roots.json 的 foreignDocRoots 只按
 * "根"豁免、粒度不够。这里在<b>同一配置文件</b>里加 judgedDeadLinks 数组，每条：
 *   { "file": "用户/设备", "line": 12, "ref": "docs/xxx.md", "reason": "已裁决：他机本地" }
 * 三项 file+line+ref 全等才算命中（line 必填整数，避免"同一档案里同 ref 别处真死链"
 * 被误豁免）；reason 只做留痕展示、不影响判定。可选 refOnly 字符串形式（仅 ref
 * 匹配，供不想记行号的场景，慎用——同 ref 全库静音）。未配置/坏 JSON/非数组
 * 一律回退空，行为与现状完全一致（向后兼容红线）。只读配置，check-docs 命中
 * 归"已裁决"静音档、不进 deadRefs、总数下降；其它三档与设备标记判定不碰。
 */
function readJudgedDeadLinks() {
  const rootDir = resolve(ensureRootDir().root)
  const raw = readRaw(join(rootDir, DOCS_ROOTS_CONFIG))
  if (raw.trim().length === 0) return []
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return []
  }
  const list = Array.isArray(parsed?.judgedDeadLinks) ? parsed.judgedDeadLinks : []
  return list
    .map((item) => {
      if (typeof item === 'string') {
        const ref = item.trim()
        return ref.length > 0 ? { ref, file: '', line: null, reason: '', refOnly: true } : null
      }
      if (item === null || typeof item !== 'object') return null
      const ref = String(item.ref ?? '').trim()
      if (ref.length === 0) return null
      const file = String(item.file ?? '').trim()
      const line = Number.isSafeInteger(item.line) && item.line > 0 ? item.line : null
      if (file.length === 0 || line === null) return null // 必须三因子齐全才按单条豁免
      return { ref, file, line, reason: String(item.reason ?? '').trim(), refOnly: false }
    })
    .filter((item) => item !== null)
    .slice(0, 500)
}

/**
 * C2 豁免判定（2026-12-09 第五轮第二批）：一个 docs/ 引用是否落在"已知他机
 * docs"豁免根下。判据保守（case 2 对质定调：吃不准的留 dead，别把真死链洗白）：
 * **只认本机盘上真实命中**——引用 rel 拼到豁免根下存在（文件或目录），或模式串
 * （尾 * 通配）根下前缀试探命中，才算豁免；他机根本机不可见时无法证实，不豁免
 * （那类场景由 C1 疑似启发兜着）。豁免不改变 exists（仍是"本机两类根无此件"），
 * 只是分档到"他机本地"不报死链——与 extraRoots 的"纳入验证转活"语义分开。
 * @param {string} refText 引用原文（如 "docs/202611281625-xxx.md"）
 * @returns {{hit: boolean, root: string, path: string}} root=命中的配置原文
 */
function docsRefExempt(refText) {
  const rel = String(refText ?? '').replace(/^docs\//, '')
  if (rel.length === 0) return { hit: false, root: '', path: '' }
  for (const item of readForeignDocRoots()) {
    const base = item.includes('*') ? item.split('*')[0] : item
    if (base.trim().length === 0) continue
    const root = resolve(base)
    const full = join(root, rel)
    try {
      const stat = statSync(full)
      if (stat.isFile() || stat.isDirectory()) return { hit: true, root: item, path: full }
    } catch {
      /* 根下没有这个 rel，试模式/下一个配置 */
    }
    if (item.includes('*')) {
      const probe = probeDocsRef(rel, [root])
      if (probe.length > 0) return { hit: true, root: item, path: probe[0] }
    }
  }
  return { hit: false, root: '', path: '' }
}

function docsRoots() {
  const root = resolve(ensureRootDir().root)
  const base = [...new Set([join(root, 'docs'), join(dirname(root), 'docs')])]
  // 1.31.1 legacy 读分轨：搬家后老记忆根的 docs/ 也进"验证根"序列（排最后，
  // 优先级最低）——正本里死掉的 docs/ 引用，若在老根 docs/ 里真实存在，
  // 报"在 legacy 老记忆根里"而不是死链。只影响存在性验证（check-docs/check），
  // read-docs 的硬边界不松（那边只认主根 docs/ + legacy 兜底分支）。
  const legacyDocs = legacyRoots().map((legacyRoot) => join(legacyRoot, 'docs')).filter((dir) => existsSync(dir))
  return [...new Set([...base, ...readExtraDocsRoots(), ...legacyDocs])]
}

/**
 * C 项线索提示：对一个 docs/ 引用，判断它"像哪类根"的引用 + 对应根目录本机
 * 是否存在（只读探查）。判断依据：
 *  ① 扩展根已配置且唯一命中前缀 → "像已配置的 src 根 X（本机存在/不存在）"；
 *  ② 扩展根里能 probe 到唯一候选 → 同上带候选全名；
 *  ③ 引用含 src/<仓>/docs 形状 → "像源码仓 docs，但未配置体检根"；
 *  ④ 都不像 → 默认两类根（memory/parent）找不到，给"未配置扩展根"提醒。
 */
function buildRefHint(ref, verdict) {
  if (verdict.exists) return ''
  const roots = verdict.roots ?? docsRoots()
  const extraRoots = roots.slice(2)
  const rel = String(ref ?? '').replace(/^docs\//, '')
  const configured = extraRoots.map((root, i) => {
    const dirExists = (() => {
      try {
        return statSync(root).isDirectory()
      } catch {
        return false
      }
    })()
    const full = join(root, rel)
    const inRoot = (() => {
      try {
        const stat = statSync(full)
        return stat.isFile() || stat.isDirectory()
      } catch {
        return false
      }
    })()
    return { root, index: i + 2, dirExists, inRoot }
  })
  const hitExtra = configured.find((item) => item.inRoot)
  if (hitExtra) return `像已配置的扩展根 #${hitExtra.index}（${hitExtra.root}，本机${hitExtra.dirExists ? '存在' : '⚠ 目录不存在'}）——但两类根验不到它？检查引用拼写`
  const srcShape = /docs\/(?:src\/)?[A-Za-z0-9_-]+\/docs\//.exec(String(ref ?? ''))
  if (configured.length > 0) {
    return `两类根 + ${configured.length} 个已配置扩展根都没有${srcShape ? `；引用带 src 仓形状（${srcShape[0]}…）——确认仓路径后补进 docs-roots.json 的 extraRoots` : ''}`
  }
  if (srcShape) return `引用带源码仓 docs 形状（${srcShape[0]}…）但未配置第三类体检根——把该仓 docs 绝对路径加进 <记忆根>/docs-roots.json 的 extraRoots 后重扫`
  return '两类根（记忆根 docs/ + 其父目录 docs/）都无此件；若文档在源码仓（src/<仓>/docs/），把仓 docs 路径加进 <记忆根>/docs-roots.json 的 extraRoots'
}

/**
 * docs/ 引用的前缀试探（2026-12-08 返修一①）：两类根下逐棵浅走（深度 ≤3、
 * 跳隐藏项），收集相对路径以 rel 为前缀的候选——处理"引用被空白/标点截断"
 * 的假阳性（`docs/docs twins 样本.md` 被 DOCS_REF_RE 截成 `docs/docs`）。
 * @returns {string[]} 候选完整路径（≤5 个，多命中由调用方标 ambiguous）
 */
function probeDocsRef(rel, roots) {
  const out = []
  const walk = (dir, relBase, depth) => {
    if (depth > MAX_DEPTH || out.length >= 20) return
    let names = []
    try {
      names = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const item of names) {
      if (item.name.startsWith('.')) continue
      const relPath = relBase.length > 0 ? `${relBase}/${item.name}` : item.name
      if (relPath.startsWith(rel) && relPath !== rel) out.push(join(dir, item.name))
      if (item.isDirectory()) walk(join(dir, item.name), relPath, depth + 1)
    }
  }
  for (const base of roots) walk(base, '', 1)
  return out
}

/**
 * 验一个 docs/ 引用的存在性：两类根逐个试，文件或目录命中都算存在。
 * 精确命中失败时做前缀试探（返修一①）：唯一命中 → 算存活（截断修复，
 * resolvedPath 给全名）；多命中 → ambiguous（不算死链也不算活链，列候选）。
 * @param {string} ref 如 "docs/20261208-xxx.md" 或 "docs/shared/hearts"
 * @returns {{exists: boolean, path: string, roots: string[], ambiguous: boolean, candidates: string[]}}
 */
function resolveDocsRef(ref) {
  const rel = String(ref ?? '').replace(/^docs\//, '')
  const roots = docsRoots()
  for (let i = 0; i < roots.length; i++) {
    const full = join(roots[i], rel)
    try {
      const stat = statSync(full)
      if (stat.isFile() || stat.isDirectory()) return { exists: true, path: full, roots, rootKind: rootKindOf(roots, i), ambiguous: false, candidates: [] }
    } catch {
      /* 这个根没有，试下一个 */
    }
  }
  if (rel.length >= 2) {
    const candidates = probeDocsRef(rel, roots)
    if (candidates.length === 1) return { exists: true, path: candidates[0], roots, rootKind: rootKindOfPath(roots, candidates[0]), ambiguous: false, candidates: [] }
    if (candidates.length > 1) return { exists: false, path: '', roots, rootKind: '', ambiguous: true, candidates: candidates.slice(0, 5) }
  }
  return { exists: false, path: '', roots, rootKind: '', ambiguous: false, candidates: [] }
}

/** 根的类别标签（C 项线索提示用）：0=记忆根 docs、1=父目录 docs、2+=配置的扩展根。 */
function rootKindOf(roots, index) {
  if (index === 0) return 'memory'
  if (index === 1) return 'parent'
  return 'extra'
}

function rootKindOfPath(roots, hitPath) {
  const index = roots.findIndex((root) => hitPath === root || hitPath.startsWith(`${root}`))
  return rootKindOf(roots, Math.max(0, index))
}

/**
 * 设备标记（2026-12-08 返修一②）：条目正文带【单位机】【家里机】【工作室机】
 * 【手机】等括号形设备标签时，其本地不存在的 docs/ 引用判"他机本地 docs"
 * （deviceLocal），不算死链。词表与 lib/whoami.js ALIAS_WORDS 同源（加工作室机），
 * 只认【】括号形——裸提"单位"不算（误伤面太大）。
 */
const DEVICE_TAG_RE = /【(单位机|家里机|工作室机|单位|家里|手机)】/

/**
 * 抽一段正文里的第一个设备标记词；没有返回空串。
 */
function deviceTagOf(text) {
  const match = DEVICE_TAG_RE.exec(String(text ?? ''))
  return match === null ? '' : match[1]
}

/**
 * C1 疑似他机档（2026-12-09 第五轮第二批，case 2 建议①）：dead 档细分——
 * 无【设备】括号标记、但"疑似他机本地"的 docs/ 引用单独成档 suspectForeign，
 * 降级提示（"疑似他机本地，本机无此件属预期"）不算真死链。两条启发证据
 * （命中任一即算，判据保守——吃不准的留 dead，不把真死链洗白）：
 *  ① 条目正文裸提设备词（"单位机/家里机/工作室机/手机/单位/家里"字样，无【】形标记——
 *     DEVICE_TAG_RE 只认括号形，裸提漏网的由这里兜住）；
 *  ② 引用文件名/路径含他机主题词（夜班台账/单位机/家里机 等——11-15 定的
 *     "经验文档留产出它的那台设备"规矩下，这类名字的文档大概率在产出机）。
 * @param {string} content 条目正文
 * @param {string} ref docs/ 引用原文
 * @returns {{suspect: boolean, reason: string}} reason 为空串=非疑似
 */
const FOREIGN_THEME_RE = /(夜班台账|单位机|家里机|工作室机)/

function suspectForeignOf(content, ref) {
  const text = String(content ?? '')
  const refText = String(ref ?? '')
  if (FOREIGN_THEME_RE.test(refText)) {
    const hit = FOREIGN_THEME_RE.exec(refText)[0]
    return { suspect: true, reason: `引用名含他机主题词「${hit}」` }
  }
  if (/(单位机|家里机|工作室机|手机|单位|家里)/.test(text)) {
    const hit = (/(单位机|家里机|工作室机|手机|单位|家里)/).exec(text)[0]
    return { suspect: true, reason: `条目正文裸提设备词「${hit}」（无【】形标记）` }
  }
  return { suspect: false, reason: '' }
}

/** 留观/到期/复议 + 日期标记（PC5）：关键词后 ≤6 个非数字字符内跟日期。 */
const REVIEW_DUE_RE = /(留观|到期|复议)[^\d\n]{0,6}(\d{4}-\d{1,2}-\d{1,2})/g

/** 本地今天（YYYY-MM-DD）——到期判定"≤当天"用，与条目日期同口径。 */
function todayString() {
  const now = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

/** 日期串归一（月/日补零），认不出返回空串。 */
function normalizeDateText(text) {
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(String(text ?? '').trim())
  if (m === null) return ''
  return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`
}

/* ------------------------------------------------------------------ *
 * 控制字节污染检测与清洗（2026-12-08 第四轮 PE/PF/PG）
 *
 * 背景（12-08 实锤）：memories/事情/汉化项目/暗影回忆录.md 曾含 646 个 NUL
 * （第 25 行行首定长零填充前缀），grep 报 binary、tree/check/read 健康度全失明
 * （各项指标正常显示、无任何异常标记）。NUL 引入史坐实随 2026-12-02 10:18
 * 提交 0f87f4c 进档案，形状=条目行首贴 646 字节定长零填充，疑写入链拼缓冲残留。
 *
 * 三层防护（同一张字节白名单）：
 *  · 检测层（PE）：tree / read / check 的档案健康度加 binary 污染项——
 *    任一受检文件命中即标 ⚠ 并给计数与行号（fileHealth 顺带算，一遍读入）；
 *  · 修复层（PF）：新增 sanitize 动作——纯字节白名单清洗（预览闸门 + confirm
 *    + 自动 .bak + 写后自验，照 edit 前缀闸门/rules-edit 空 content 报错的正面样本）；
 *  · 预防层（PG）：写入闸 assertNoControlBytes——所有会往三文件+memories/ 落
 *    内容的路径，落盘前对最终写入文本做黑名单检查，命中即拒绝（绝不静默清洗
 *    后照写——宁可让调用方看见脏数据）。
 *
 * 口径（一张表管三层，改这里三层同步变）：白名单 = 可打印字符 + \n + \t +
 * 全部 ≥0x20；黑名单 = \x00-\x08 与 \x0B-\x1F（\n=0x0A、\t=0x09、\r=0x0D 放行）。
 * UTF-8 安全性依据：NUL 与 ASCII 控制字节不出现在多字节序列的续字节位置
 * （续字节均在 0x80-0xBF），按字节摘除不伤中文。
 * ------------------------------------------------------------------ */

/** 控制字节黑名单：\x00-\x08 与 \x0B-\x1F（\n \t \r 放行，DEL 0x7F 不在册）。 */
const CONTROL_BYTES_RE = /[\x00-\x08\x0B-\x1F]/g

/**
 * 逐字节统计一段文本里的控制字节（按 UTF-8 原始字节计，非码点）。
 * @param {string} text 文件原文
 * @returns {{nul: number, ctrl: number, total: number, lines: number[]}} nul=\x00 计数；
 *          ctrl=其余黑名单字节计数（\x01-\x08、\x0B-\x0C、\x0E-\x1F）；total=两者之和；
 *          lines=命中行的行号列表（1 起，升序去重）
 */
function controlByteStats(text) {
  const buf = Buffer.from(String(text ?? ''), 'utf8')
  let nul = 0
  let ctrl = 0
  const lineHits = new Set()
  let line = 1
  for (const byte of buf) {
    if (byte === 0x0a) {
      line += 1
      continue
    }
    if (byte === 0x00) {
      nul += 1
      lineHits.add(line)
    } else if ((byte >= 0x01 && byte <= 0x08) || (byte >= 0x0b && byte <= 0x1f && byte !== 0x0d)) {
      ctrl += 1
      lineHits.add(line)
    }
  }
  return { nul, ctrl, total: nul + ctrl, lines: [...lineHits].sort((left, right) => left - right) }
}

/**
 * 按行摘除控制字节（sanitize 修复层）：返回每行的清洗明细。
 * 只摘黑名单字节，\n 按行分隔、行内其余字节原样保留（UTF-8 安全：黑名单字节
 * 不落在多字节序列内部）。
 * @param {string} text 文件原文
 * @returns {{next: string, rows: Array<{line: number, removed: number, nul: number, head: string, od: string}>}}
 *          next=清洗后全文；rows=受影响行明细（removed=该行摘除字节总数、nul=其中 NUL 数、
 *          head=清洗后该行前 60 字节文本预览、od=该行摘除字节的 od -c 形状）
 */
function stripControlBytesByLine(text) {
  const buf = Buffer.from(String(text ?? ''), 'utf8')
  const rows = []
  const outLines = []
  let cur = []
  let curLine = 1
  let removed = 0
  let nul = 0
  const removedBytes = []
  const flushLine = () => {
    if (removed > 0) {
      rows.push({
        line: curLine,
        removed,
        nul,
        head: Buffer.from(cur).toString('utf8').slice(0, 60),
        od: odShape(removedBytes),
      })
    }
    outLines.push(Buffer.from(cur))
    cur = []
    removed = 0
    nul = 0
    removedBytes.length = 0
  }
  for (const byte of buf) {
    if (byte === 0x0a) {
      flushLine()
      curLine += 1
      continue
    }
    const banned = byte === 0x00 || (byte >= 0x01 && byte <= 0x08) || (byte >= 0x0b && byte <= 0x1f && byte !== 0x0d)
    if (banned) {
      removed += 1
      if (byte === 0x00) nul += 1
      removedBytes.push(byte)
      continue
    }
    cur.push(byte)
  }
  flushLine()
  const next = Buffer.concat(outLines.map((chunk, index) => (index === 0 ? chunk : Buffer.concat([Buffer.from([0x0a]), chunk])))).toString('utf8')
  return { next, rows }
}

/** od -c 形状（每字节三列：\0 打作 \0，其余照 POSIX 十六进制转义风格）。 */
function odShape(bytes) {
  const parts = []
  for (const byte of bytes) {
    if (byte === 0x00) parts.push('\\0')
    else if (byte === 0x0b) parts.push('\\v')
    else if (byte === 0x0c) parts.push('\\f')
    else if (byte === 0x0d) parts.push('\\r')
    else parts.push(`\\${byte.toString(8).padStart(3, '0')}`)
  }
  return parts.join(' ')
}

/** od 形状预览上限：一次最多展开 24 个字节（再多截断带 …），防 646 连发刷屏。 */
const OD_PREVIEW_MAX = 24

/**
 * 写入闸（PG，2026-12-08）：会往三文件 + memories/ 落内容的路径，落盘前必经。
 * 黑名单字节命中 → 抛错拒绝写入（绝不静默清洗后照写——宁可让调用方看见脏数据）。
 * 错误信息写明计数与位置，提示可能来源（二进制粘贴/缓冲残留）与出路（sanitize）。
 * @param {string} text 最终写入文本
 * @param {string} where 目标文件说明（报错用，如 "memories/事情/经验.md"）
 */
function assertNoControlBytes(text, where = '') {
  const stats = controlByteStats(text)
  if (stats.total === 0) return
  const spot = stats.lines.slice(0, 5).map((line) => `第 ${line} 行`).join('、')
  const more = stats.lines.length > 5 ? ` 等 ${stats.lines.length} 行` : ''
  throw new Error(
    `写入被拒：内容含 NUL/控制字节（NUL ${stats.nul} 个、其余控制字节 ${stats.ctrl} 个，共 ${stats.total} 个，位置：${spot}${more}）`
    + `，目标 ${where || '记忆文件'}——可能来自二进制粘贴或写入链拼缓冲残留。绝不静默清洗照写；`
    + `请清洗后重试（存量文件用 memory_organize 的 sanitize 动作，新内容先在来源里清干净）。`,
  )
}

/**
 * PC5：抽一段正文里的全部"留观/到期/复议 + 日期"标记。
 * @param {string} text 条目正文
 * @returns {{keyword: string, date: string}[]} date 已归一为 YYYY-MM-DD
 */
function parseReviewDues(text) {
  const source = String(text ?? '')
  const found = []
  let match = REVIEW_DUE_RE.exec(source)
  while (match !== null) {
    const date = normalizeDateText(match[2])
    if (date.length > 0) found.push({ keyword: match[1], date })
    match = REVIEW_DUE_RE.exec(source)
  }
  return found
}

/** bak 备份文件名形状（`原名.bak-YYYYMMDD-HHMMSS(-N)`；N=同秒撞名序号）。 */
const BAK_FILE_RE = /^(?<base>.+)\.bak-(?<stamp>\d{8}-\d{6})(?:-\d+)?$/

/**
 * 扫记忆根与 memories/ 各目录下的全部 .bak-* 备份（PC4 graft 的候选来源；
 * baks 动作同一份清单）。按 target 分组、组内 stamp 新→旧。
 */
function listBakFiles() {
  const scanDirs = new Set()
  scanDirs.add(resolve(ensureRootDir().root))
  for (const category of listTreeFiles()) scanDirs.add(join(treeDir(), category, '..'))
  const found = []
  for (const dir of scanDirs) {
    let names = []
    try {
      names = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const item of names) {
      if (!item.isFile()) continue
      const match = BAK_FILE_RE.exec(item.name)
      if (match === null) continue
      const full = join(dir, item.name)
      let bytes = 0
      let mtime = ''
      try {
        const stat = statSync(full)
        bytes = stat.size
        mtime = stat.mtime.toISOString().replace('T', ' ').slice(0, 19)
      } catch {
        /* stat 不了也照样列（bytes 0 只作展示） */
      }
      found.push({
        dir,
        name: item.name,
        // 目标名 = 备份名剥掉 .bak-时间戳 后缀本身（`rules.md.bak-…` 的目标是 rules.md）。
        target: match.groups.base,
        stamp: match.groups.stamp,
        bytes,
        mtime,
        file: full,
      })
    }
  }
  found.sort((left, right) => (left.target === right.target ? (left.stamp < right.stamp ? 1 : -1) : left.target < right.target ? -1 : 1))
  return found
}

function readRaw(file) {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return ''
  }
}

/* ------------------------------------------------------------------ *
 * 1.31.1 legacy 读分轨（2026-12-13 李浩定，随记忆搬家三态一起落）：
 *
 * 搬家（态①先切路径/态③正常搬）后，写动词只落 primary（现役记忆根）；
 * 读动词（recall / memory_organize 的 read·topic·read-docs·check-docs）=
 * primary 优先 + legacy 老路径兜底/合并。老路径只在读路径出现，写路径永不落
 * ——「读得到老记忆、写只写新家」。
 *
 * legacy 清单从指路文件的 legacy 数组来（v2 制式，老制式缺省=空数组），
 * 态①切路径时自动把 <源>.old-<ts> 注册进去；多次搬家累积、不覆盖。
 * ------------------------------------------------------------------ */

/** 当前 legacy 老记忆根清单（去重 + 排除 primary 自己 + 只留真实存在的目录）。 */
function legacyRoots() {
  const resolved = resolveRoot()
  const primary = resolve(resolved.root)
  const seen = new Set([primary])
  const out = []
  for (const item of resolved.legacyPaths ?? []) {
    const abs = resolve(item)
    if (seen.has(abs)) continue
    seen.add(abs)
    try {
      if (!statSync(abs).isDirectory()) continue
    } catch {
      continue
    }
    out.push(abs)
  }
  return out
}

/**
 * legacy 档案文件：分类路径（或 core/rules/index）在 legacy 根下的对应文件。
 * 只做路径拼装，不读内容；分类路径走与 normalizePath 同一套校验（复制其规则，
 * 不复用函数——那边报错文案按主库口径写的，这里 legacy 缺档案是常态，直接返回 null）。
 * @returns {string|null} 绝对路径；legacy 根没有这个文件返回 null
 */
function legacyFileOf(legacyRoot, pathInput) {
  const raw = String(pathInput ?? '').trim()
  const name = raw === '' || raw === 'core' || raw === '核心' ? 'memory.md' : raw === 'rules' || raw === '规则' ? 'rules.md' : raw === 'index' || raw === '索引' ? 'index.md' : null
  let relative
  if (name !== null) {
    relative = name
  } else {
    const segments = raw.split(/[\\/]+/).filter((segment) => segment.length > 0)
    if (segments.length === 0 || segments.length > MAX_DEPTH) return null
    if (segments.some((segment) => segment === '.' || segment === '..' || /[<>:"|?*\x00-\x1f]/.test(segment))) return null
    relative = `memories/${segments.join('/')}.md`
  }
  const full = join(legacyRoot, ...relative.split('/'))
  try {
    return statSync(full).isFile() ? full : null
  } catch {
    return null
  }
}

/**
 * 有没有 legacy 根真的带着「同名档案」（供 read 动作决定要不要把 legacy 段拼进返回）。
 */
function legacyHasFile(pathInput) {
  for (const rootDir of legacyRoots()) {
    if (legacyFileOf(rootDir, pathInput) !== null) return true
  }
  return false
}

/* ------------------------------------------------------------------ *
 * baks prune 语义引用闸（2026-12-08 第四轮 PA，李浩单 A 项）
 *
 * 背景（2026-12-07 实战教训）：rules.md 70 份精简底档备份差点被 prune 清掉，
 * 而其中一份正被 rules.md 的精简记录文本引用——当时靠 git 提交 64c03ff 留档后
 * 才敢清，闸不该靠人肉。prune 只认文件名形状轮换，不懂"谁在文本里引用这份备份"。
 *
 * 闸口径：prune 删每份备份前，扫记忆根全部文本文档（memory.md / rules.md /
 * index.md / memories 树与 docs 树的各 .md）找两种字面引用形态：
 *  ① 备份全名（`rules.md.bak-20261207-105312`）；
 *  ② 去时间戳形态（`rules.md.bak-` 前缀——引用时只写到目标名+.bak- 的短形）。
 * 注意②只认 `目标名.bak-` 带点带杠的备份名形状，不裸搜目标名——否则引用
 * "rules.md 本体"的每一行都会误命中。判据是**字面引用**不是模糊历史：正文只引
 * git 提交号（如 64c03ff）而没提备份文件名，不算命中、照常可清。
 * 命中 → 该备份拦下不删（不传 override），报告列出每处 文件:行号+原文行；
 * override:true = 调用方确认"是陈年旧底"强制放行，报告里留痕 override。
 * ------------------------------------------------------------------ */

/**
 * 收集记忆根下全部文本文档（引用扫描面，只读）。
 * @returns {Array<{file: string, lines: string[]}>} file=绝对路径
 */
function libraryTextFiles() {
  const rootDir = resolve(ensureRootDir().root)
  const out = [join(rootDir, 'memory.md'), join(rootDir, 'rules.md'), join(rootDir, 'index.md')]
  // 2026-12-19 记忆结构优化一期：去掉 depth>6 硬上限，统一走 walkTree（realpath 去重防环
  // + MAX_DEPTH 大数护栏），与记忆树不限深度口径一致。
  const collect = (dir, textClassOnly) => walkTree(dir, (entry) => {
    if (entry.isDir) return
    if (entry.name.includes('.bak-')) return
    if (textClassOnly ? !isDocsTextFile(entry.full, statSync(entry.full).size) : !entry.name.endsWith('.md')) return
    out.push(entry.full)
  })
  collect(join(rootDir, 'memories'), false)
  collect(join(rootDir, 'docs'), true)
  return out.map((file) => ({ file, lines: readRaw(file).split(/\r?\n/) }))
}

/**
 * 在引用扫描面里找对一个 .bak 文件名的字面引用（两种形态：全名 / 目标名.bak- 前缀）。
 * @param {Array<{file: string, lines: string[]}>} texts libraryTextFiles() 的结果
 * @param {{name: string, target: string}} bak 备份文件（name=全名如 rules.md.bak-20261207-105312）
 * @returns {Array<{file: string, line: number, text: string}>} 命中清单（file=相对记忆根的显示路径）
 */
function findBakNameReferences(texts, bak) {
  const rootDir = resolve(ensureRootDir().root)
  const fullNeedle = bak.name
  const shortNeedle = `${bak.target}.bak-`
  // 同目标的"任一全名"形状（带戳）：行里若写了同目标的某一份全名，短形态就归
  // 那份全名所有——不能拿 `rules.md.bak-` 前缀去匹配"引用了 rules.md.bak-20261207-
  // 105312 全名"的行而拦下 20261206 那份（假阳性）。
  const anyFullOfTarget = new RegExp(`${escapeRegExp(bak.target)}\\.bak-\\d{8}-\\d{6}`)
  const hits = []
  for (const doc of texts) {
    const lines = Array.isArray(doc?.lines) ? doc.lines : []
    lines.forEach((line, index) => {
      const isFull = line.includes(fullNeedle)
      const isShort = !isFull && line.includes(shortNeedle) && !anyFullOfTarget.test(line)
      if (isFull || isShort) {
        hits.push({
          file: doc.file.startsWith(rootDir) ? doc.file.slice(rootDir.length + 1) : doc.file,
          line: index + 1,
          text: line.trim().length > 120 ? `${line.trim().slice(0, 120)}…` : line.trim(),
          via: isFull ? 'full' : 'short',
        })
      }
    })
  }
  return hits
}

/** 正则元字符转义（引用闸拼 RegExp 用）。 */
function escapeRegExp(text) {
  return String(text ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function readCoreEntries() {
  ensureCore()
  const entries = []
  for (const line of readRaw(coreFile()).split(/\r?\n/)) {
    const parsed = parseLine(line)
    if (parsed !== null) entries.push(parsed)
  }
  return entries
}

/** 分类路径 → 安全的文件路径。深度不限（仅 MAX_DEPTH 大数护栏），禁路径穿越。 */
function normalizePath(input) {
  const raw = String(input ?? '').trim()
  if (raw.length === 0) throw new Error('分类 path 不能为空，例如 "用户/口味"')
  const segments = raw.split(/[\\/]+/).filter((segment) => segment.length > 0)
  if (segments.length === 0) throw new Error('分类 path 不能为空，例如 "用户/口味"')
  if (segments.length > MAX_DEPTH) {
    throw new Error(`分类深度超过护栏 ${MAX_DEPTH} 级（正常记忆树远到不了，疑似误用），收到 "${raw}"`)
  }
  for (const segment of segments) {
    if (segment === '.' || segment === '..' || /[<>:"|?*\x00-\x1f]/.test(segment)) {
      throw new Error(`分类名不合法："${segment}"（不能含路径符号或控制字符）`)
    }
  }
  return `${segments.join('/')}.md`
}

/**
 * path 参数：'' / 'core' / '核心' 代表核心记忆，'rules' / '规则' 代表规则文件，
 * 'index' / '索引' 代表索引文件，否则当作分类路径。
 * 注意：move / forget 对 rules/index 另有闸（见各自 action），这里只管"词 → 文件"。
 */
function resolveTarget(input) {
  const raw = String(input ?? '').trim()
  if (raw === '' || raw === 'core' || raw === '核心') return coreFile()
  if (raw === 'rules' || raw === '规则') return rulesFile()
  if (raw === 'index' || raw === '索引') return indexFile()
  return join(treeDir(), normalizePath(raw))
}

/**
 * 走一遍分类树，返回相对类目路径（不含 .md），按路径排序。
 * 2026-12-19 记忆结构优化一期：不限深度；Walk 带 realpath 去重防 junction 环；
 * 每级目录的 index.md 是导航索引、不是档案，排除掉（顺带 recall/read/tree/clean 全不碰它）。
 */
function listTreeFiles() {
  const found = []
  walkTree(treeDir(), (entry) => {
    if (entry.isDir || !entry.name.endsWith('.md')) return
    if (basename(entry.name) === 'index.md') return
    found.push(entry.rel.slice(0, -3).replace(/\\/g, '/'))
  })
  return found.sort()
}



function appendEntry(file, line) {
  ensureCore()
  // PG 写入闸（2026-12-08）：条目行落盘前查控制字节——NUL 引入史（提交 0f87f4c，
  // 行首 646 字节零填充）的预防层。命中即抛错拒绝，绝不静默清洗照写。
  assertNoControlBytes(line, file.slice(resolve(ensureRootDir().root).length + 1))
  const isNew = !existsSync(file)
  mkdirSync(join(file, '..'), { recursive: true })
  // 既有文件不以换行结尾时先补一个（1.28.0）：手写档案/别的工具写的末行可能没带
  // \n，直接 append 会把新条目粘到上一行尾。字节级最小动作：只在缺时补。
  if (!isNew) {
    const raw = readRaw(file)
    if (raw.length > 0 && !raw.endsWith('\n')) appendFileSync(file, '\n', 'utf8')
  }
  // 1.34.5 写动词跨调用并发保护（细节见 guardWriteShared）：有基线且盘上已被
  // 外部改过 → 拒绝；无基线（本进程没读过）放行——remember 等盲写路径不受影响。
  guardWriteShared(file)
  appendFileSync(file, `${line}\n`, 'utf8')
  // 2026-12-19 性能优化：写入点主动失效检索缓存（同刻同长的极端换血兜底）。
  searchCacheInvalidateFile(file)
  // 1.34.5：写后基线刷成刚写入的内容（本进程自己的写不算"外部修改"）。
  markSharedRead(file, readRaw(file))
  // 新分类档案自动登记索引（1.10.0）：分类树下首次创建的档案文件，
  // 顺手往 index.md 补一行"- <分类路径>"（带去重）。登记失败不影响记忆写入。
  if (
    isNew &&
    file !== coreFile() &&
    file !== rulesFile() &&
    file !== indexFile() &&
    file.startsWith(treeDir())
  ) {
    try {
      registerCategoryInIndex(file.slice(treeDir().length + 1, -3).replace(/\\/g, '/'))
    } catch {
      /* 索引登记失败不连坐：记忆本体已写成功。 */
    }
  }
}

function rewriteFile(file, lines, expectedBefore) {
  mkdirSync(join(file, '..'), { recursive: true })
  // 1.34.5 写动词跨调用并发保护（细节见 guardWriteShared）：内层 expectedBefore
  // 对账防"同一动作读取→落笔"，这层防"上一动作读取→本动作落笔"。
  guardWriteShared(file)
  // 写前对账守卫（2026-12-10 1.30.9，Bug A）：expectedBefore 非空时先比对再落笔，
  // 防并发覆盖（细节见 assertUnchangedSince）；不传 = 原行为，既有调用点零变化。
  // 落笔走 atomicWrite（临时文件+rename）：rename 原子替换，崩溃/并发下无半截文件。
  if (typeof expectedBefore === 'string') assertUnchangedSince(file, expectedBefore)
  // PG 写入闸（2026-12-08）：整文件重写路径（index 登记/edit/move 落笔等）同检。
  assertNoControlBytes(lines.join('\n'), file)
  atomicWrite(file, `${lines.join('\n')}\n`)
  // 1.34.5：写后基线刷成刚写入的内容——本进程自己的写不算"外部修改"，
  // 连续编辑（预览→confirm→再 edit）不受自己上一步落笔的拦。
  markSharedRead(file, readRaw(file))
  // 2026-12-19 性能优化：整文件重写（rename 换血）后主动失效检索缓存。
  searchCacheInvalidateFile(file)
}

/**
 * 往规则文件（rules.md）追加一段普通段落（1.14.0，move 升为规则用）。
 * 与 appendEntry 的区别：规则文件是成段说明文字，落段前先补一个空行把新段落
 * 与上一段隔开——否则会粘在上一段末尾、渲染成同一段；内容本身不带条目的
 * 时间戳/前缀，也不自动登记索引（规则文件不是分类档案，appendEntry 的那套不适用）。
 *
 * 幂等：同样的内容 move 两次（比如手动把那条又记了一遍再挪过来）不该在 rules.md
 * 里留两份一样的段落——按空行切段、逐段**空白归一化后**比对（缩进/连续空格/
 * 行尾空白不算区别，文字本身必须完全相同），已有就跳过、返回 false。
 * @param {string} file 规则文件绝对路径
 * @param {string} paragraph 要落的普通段落文本
 * @returns {boolean} 真的写进去了 = true；内容已在文件里（跳过）= false
 */
function appendRulesParagraph(file, paragraph) {
  ensureCore()
  mkdirSync(join(file, '..'), { recursive: true })
  const text = String(paragraph ?? '').replace(/\s+$/, '')
  if (text.length === 0) return false
  // PG 写入闸（2026-12-08）：move to:"rules" 升格段落的直接 writeFileSync 路径同检。
  assertNoControlBytes(text, file)
  const raw = readRaw(file)
  const squash = (value) => value.replace(/\s+/g, ' ').trim()
  const wanted = squash(text)
  const exists = raw
    .split(/\n\s*\n/)
    .map((block) => squash(block))
    .some((block) => block === wanted)
  if (exists) return false
  const existing = raw.replace(/\s+$/, '')
  const body = existing.length === 0 ? text : `${existing}\n\n${text}`
  // 原子落盘（2026-12-10 1.30.9，Bug A）：rules.md 追加也是整文件重写，同走 atomicWrite。
  atomicWrite(file, `${body}\n`)
  return true
}

/**
 * 同目录带时间戳的 .bak 备份（1.14.0，clean 用）；返回备份路径。
 * 命名沿用 toolkit_write 的 `原名.bak-YYYYMMDD-HHMMSS`，撞名追加序号。
 * @param {string} file 要备份的文件绝对路径
 * @returns {string} 备份文件的绝对路径
 */
function backupFile(file) {
  const now = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  const dir = join(file, '..')
  const base = basename(file)
  let candidate = join(dir, `${base}.bak-${stamp}`)
  let suffix = 1
  while (existsSync(candidate)) {
    candidate = join(dir, `${base}.bak-${stamp}-${suffix}`)
    suffix += 1
  }
  copyFileSync(file, candidate)
  return candidate
}

/* ------------------------------------------------------------------ *
 * 规则/索引管理动词（1.26.0）：rules-edit / rules-forget / move 查重闸门 /
 * index-check / index-edit / suggest-path / tree 体量与索引体检。
 *
 * 病根（2026-12-01 定）：此前 rules.md 只进不出（move to:"rules" 只能追加，
 * 改/删只能手改文件——手改正是 precompact 引导里明令禁止的），重复段落悄悄累积；
 * index.md 只能整体重写，改一行简述也要全文过手。本批动词补齐这套口子，
 * 红线：写操作只允许落盘到 rules.md / index.md 两个文件，绝不碰 memory.md
 * 和 memories/ 下的档案；写入前必留 .bak-时间戳 备份；schema 头原样保留；
 * 报告改动前后 SHA256 与字节差（与条目 edit 的"其余字节不动"纪律同款）。
 * ------------------------------------------------------------------ */

/** 文件 SHA256（十六进制小写），改动前后各报一次。 */
function sha256Hex(text) {
  return createHash('sha256').update(Buffer.from(String(text ?? ''), 'utf8')).digest('hex')
}

/**
 * edit 超长条目写前拦截（2026-12-28）：句中子串 match + 整条 content 会把
 * content 插进 match 位置，正文重复夹生；而旧版只在预览里吐 ⚠ 不拦，
 * confirm:true 照样落笔。判定口径：
 *  · 仅针对整条替换（fragment:true 分支不走这里）；
 *  · 条目原文（含续行整块）>1200 字节；
 *  · match 不是条目开头独特锚（即命中行首/头段或正文第一字，而非正文中段），
 *    也不是条目级定位模式（line / timestamp / timestamp+content）；
 * 命中即返回拒写指引，预览阶段就一个字节不动。
 */
function longEntryMidMatchGuard(rawLine, needle, locatedMode) {
  const oldBytes = Buffer.byteLength(String(rawLine ?? ''), 'utf8')
  if (oldBytes <= 1200) return ''
  if (locatedMode === 'line' || locatedMode === 'timestamp' || locatedMode === 'timestamp+content') return ''
  const row = String(rawLine ?? '')
  const stamp = /^\s*-\s*\[[^\]]*\]\s*/.exec(row)?.[0] ?? ''
  const pipeAt = row.search(/[｜|]/)
  const head = stamp && pipeAt > stamp.length ? row.slice(0, pipeAt + 1) : stamp
  const at = row.indexOf(needle)
  // 开头独特锚=整行开头或头段紧接的正文第一字；无分隔符条目只认时间戳前缀，
  // 正文中段子串一律拒——这正是"把 content 插进 match 位置"的事故形状。
  if (head.length > 0 && head.length <= 80 && (at === 0 || at === head.length)) return ''
  return [
    `edit 写前拦截：目标条目 ${oldBytes} 字节（超过 1200 字节），match「${needle}」是正文中段子串而非条目开头独特锚——整条替换会把新正文插进 match 位置、造成正文重复夹生，一个字节都没动。`,
    '修法二选一：① 只改其中一句 → 用 edit fragment:true（match 同一片段、content 只给新片段文本）；② 要重写整条 → 用 forget 删掉该条再 remember 整条重写（或用 line+expect_sha256_prefix 或条目开头独特串当 match 的整条替换）。',
  ].join('\n')
}

/**
 * edit 整条替换「字节骤降」写前防呆（2026-12-28）：confirm:true 时手滑把长条目
 * 覆盖成短句（1724B → 48B / 85B，两起真机事故）的兜底闸门。判定口径：
 *  · 只用于整条替换（fragment:true 与 forget / rules-edit / index 不走这里）；
 *  · 原条目块（含续行整块）与新条目块都按 UTF-8 字节计算；
 *  · 新字节比原字节少 500 字节以上，且不足原字节的 50%（两个条件同时成立）
 *    即为重大截断，确认阶段也一律拒写，不给 confirm:true 一键落笔的机会。
 * 命中即返回拒写指引（含原/新字节与差值），一个字节不动；确有意的整条重写
 * 走 forget+remember，不提供绕过开关。
 */
function editTruncationGuard(rawBlock, newRawLine) {
  const oldBytes = Buffer.byteLength(String(rawBlock ?? ''), 'utf8')
  const newBytes = Buffer.byteLength(String(newRawLine ?? ''), 'utf8')
  const delta = newBytes - oldBytes
  if (oldBytes === 0 || delta >= -500 || newBytes * 2 >= oldBytes) return ''
  return [
    `edit 写前拦截：整条替换会造成重大截断——原条目 ${oldBytes} 字节 → 新条目 ${newBytes} 字节（差值 ${delta} 字节，少于原条目一半且缩减超过 500 字节），confirm:true 也不落笔，一个字节都没动。`,
    '常见误触：把 match 短句当成 content 传，或预览冒烟时手滑带了 confirm:true。若确有意为之，请先 read 亲读原文，再用 forget 删掉该条 + remember 整条重写（不提供本闸门的绕过参数）；只改其中一句请用 edit fragment:true。',
  ].join('\n')
}

/**
 * edit/forget 写前预览（2026-12-12 防呆闸）：把"即将被整条替换/删除的那一条"
 * 的原文全文摊开给人看——文件、行号、时间戳、SHA256 前缀、bytesDelta 一次给全。
 * 来历：line=106 实为另一条旧记忆、match 命中条目开头导致整条长记忆被覆盖，
 * 两次都靠事后抢救；写前看不到原文才是病根。返回可直接进 detail 的行数组。
 */
function writePreviewLines({ verb, label, line, rawLine, parsed, newRawLine = null, modeLabel = '', fragmentMode = false }) {
  const oldBytes = Buffer.byteLength(String(rawLine ?? ''), 'utf8')
  const newBytes = newRawLine === null ? 0 : Buffer.byteLength(String(newRawLine), 'utf8')
  const delta = newRawLine === null ? -oldBytes : newBytes - oldBytes
  const where = label === 'core' ? '核心记忆' : `分类档案 ${label}`
  return [
    `预览：即将${verb} 1 条——确认无误再带 confirm:true 重调一次，本次一个字节都没动。`,
    `  位置：${where} 第 ${line} 行${modeLabel ? `（${modeLabel}）` : ''}`,
    `  时间戳：${parsed?.time ?? '（解析不出）'}`,
    `  旧：整条原文全文（即将被整条${verb === '删除' ? '删除' : '替换'}，含 "- [时间] 类别｜" 前缀）：`,
    String(rawLine ?? ''),
    `  原文 SHA256 前缀：${sha256Hex(rawLine ?? '').slice(0, 12)}（${oldBytes} 字节）`,
    `  bytesDelta：${delta > 0 ? '+' : ''}${delta}${newRawLine === null ? '（删除整条）' : `（${newBytes} 字节）`}`,
    // 1.32.8：超长原条目编辑易出"劈开拼接"，预览里明确提示改走 forget+remember 整条重写。
    // 1.34.5：fragment:true 是它的修法——片段替换不用整条重打，不再弹这条警告。
    ...(!fragmentMode && newRawLine !== null && oldBytes > 1200 ? ['  ⚠ 原条目超过 1200 字节——按纪律建议 forget+remember 整条重写，别用 edit（要改其中一句可用 fragment:true 片段替换）'] : []),
    ...(newRawLine === null ? [] : ['  新：整条新文全文：', String(newRawLine)]),
  ]
}

/** 段落/行匹配用的空白归一化（缩进/连续空格/换行不算区别，文字必须相同）。 */
function squash(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim()
}

/**
 * 相似度匹配单元（1.26.0）：分词 token + 中文二元 bigram 混合。
 * tokenize 只在空白/标点处切词，中文长句无标点时会切成一个巨词导致匹配全空
 * （suggest-path 首测当场踩中）；补一层滑窗 bigram 兜底——两端同口径计算，
 * 噪声（跨词边界的二元组）两边一致出现，不破坏重合度方向。
 */
function matchUnits(text) {
  const normalized = squish(text)
  const units = new Set(tokenize(normalized))
  for (let i = 0; i < normalized.length - 1; i += 1) units.add(normalized.slice(i, i + 2))
  units.delete('')
  return units
}

/**
 * 原子写：临时文件（同目录）+ rename。临时文件用完即删，不留 .tmp 垃圾。
 * rename 在同一文件系统内是原子操作，崩溃也不会留下半截文件。
 */
function atomicWrite(file, text) {
  // PG 写入闸（2026-12-08）：原子写路径（rules-edit/index-edit 等）同检。
  assertNoControlBytes(text, file)
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  try {
    writeFileSync(tmp, text, 'utf8')
    renameSync(tmp, file)
  } catch (error) {
    try {
      if (existsSync(tmp)) unlinkSync(tmp)
    } catch {
      /* 清理失败不掩盖原错误 */
    }
    throw error
  }
}

/**
 * 写前对账守卫（2026-12-10 1.30.9，Bug A 双保险之一）：expectedBefore 非空时
 * 先读当前文件比对——不一致 = 本次读取之后有别的写入方先动了（mem_sync 的
 * rebase/checkout 整文件换血、多 agent 并发整理同一档案）。此刻落笔会把内存里
 * 拼好的 nextText 整文件覆盖上去，抹掉对方刚写的内容：12-10 "edit 超长行替换
 * 不净、残骸粘尾" 实锤的同源风险——并发写 × 非原子/无对账的整文件覆盖 =
 * 截断残骸或静默丢条目。宁可拒绝让调用方重读重试，绝不静默覆盖。
 * 比较走 CRLF 归一口径（记忆库统一 LF；此口径只为不冤枉手写 CRLF 的档案）。
 */
function assertUnchangedSince(file, expectedBefore) {
  const current = readRaw(file)
  if (current.replace(/\r\n/g, '\n') !== expectedBefore.replace(/\r\n/g, '\n')) {
    throw new Error(
      `写入守卫拦截（防并发覆盖）：${file} 在本次读取后被其他进程改过——这次的编辑是基于旧内容拼的，直接落笔会抹掉别人的新增（12-10 残骸实锤的同源病）。` +
      `请重新执行本操作（先 read 核对新文件内容再 edit/move/forget），不要拿旧参数盲目重试。`,
    )
  }
}

/** 带对账的原子写：expectedBefore 非空时先 assertUnchangedSince 再 atomicWrite。 */
function writeGuarded(file, nextText, expectedBefore) {
  // 1.34.5 写动词跨调用并发保护（细节见 guardWriteShared）。
  guardWriteShared(file)
  if (typeof expectedBefore === 'string') assertUnchangedSince(file, expectedBefore)
  atomicWrite(file, nextText)
  markSharedRead(file, readRaw(file))
}

/* ------------------------------------------------------------------ *
 * 1.34.5 写动词跨调用并发保护：进程内基线 Map（文件 → 最近一次读到的 SHA256）。
 *
 * 背景：1.30.9 的 writeGuarded/assertUnchangedSince 只守"本动作内"的
 * 读取→落笔窗口（expectedBefore 由同一动作当场读出）。它守不住跨调用窗口：
 * 上一轮 read / 预览 之后、这一轮 confirm 落笔之前，另一会话/设备（双引擎共享
 * 记忆根、mem_sync 之外的直写）改了同一个文件——本进程手里的条目行号/内容
 * 快照已经过期，confirm 落笔会把过期快照的编辑叠到新内容上。
 *
 * 机制（李浩 2026-12-20 派单口径）：
 *  · read / read-docs / 各写动词的预览（confirm:false 的读取路径）都会把
 *    "此刻读到的 SHA256" 记进基线（只更新不拦截）；
 *  · 真写前 guardWriteShared 校验：有基线且当前盘上 SHA ≠ 基线 → 拒绝写，
 *    报当前 SHA 与重读指引；无基线（本进程没读过）→ 放行不拦——兼容
 *    mem_sync 等外部批量变更场景，只防本进程"读后竞争窗口"。
 *  · guardWriteShared 与动作内的 assertUnchangedSince 是两层互补的闸：
 *    内层防"同一动作读取→落笔"，外层防"上一动作读取→本动作落笔"。
 * ------------------------------------------------------------------ */

/** 进程内基线表：绝对路径（normalizeAbsPath 形态）→ 最近一次读到的 SHA256。 */
const sharedBaseline = new Map()

/** 记基线：把"此刻读到的文件 SHA"存为该文件的最新读取基线（读动词/预览调用）。 */
function markSharedRead(file, raw) {
  try {
    sharedBaseline.set(normalizeAbsPath(file), sha256Hex(String(raw ?? '')))
  } catch {
    /* 记不上就算了：基线是尽力而为的护栏，不是正确性依赖。 */
  }
}

/** 有基线吗（测试探针用；不进工具输出）。 */
function hasSharedBaseline(file) {
  return sharedBaseline.has(normalizeAbsPath(file))
}

/** 丢基线（测试隔离用；生产路径不调）。 */
function clearSharedBaseline() {
  sharedBaseline.clear()
}

/**
 * 写前跨窗口校验（写动词落笔前调用）：有基线且当前盘上 SHA ≠ 基线 → 抛错拒绝。
 * 报错带当前盘上 SHA 与重读指引；无基线直接放行（外部批量变更场景不受影响）。
 * @param {string} file 目标文件绝对路径
 */
function guardWriteShared(file) {
  const key = normalizeAbsPath(file)
  const baseline = sharedBaseline.get(key)
  if (baseline === undefined) return
  const currentRaw = readRaw(file)
  const currentSha = sha256Hex(currentRaw)
  if (currentSha === baseline) return
  throw new Error(
    `这个档案刚被另一个会话/设备改过，请先重新 read（或重新预览）拿最新内容，再重试本次写操作。` +
      `\n（写入守卫拦截：${file} 自本进程最近一次读取/预览后被外部修改——基线 SHA=${baseline.slice(0, 12)}…，当前盘上 SHA=${currentSha.slice(0, 12)}…；直接落笔会叠坏新内容。）`,
  )
}

/**
 * rules.md 段落模型：按空行切段（与 appendRulesParagraph 同一套口径）。
 * 每段带 [start, end) 行号区间（end 不含），区间之外的行（文件头注释块、
 * schema 标记、标题、段落间空行）一概不属于任何段落。
 * @param {string} raw rules.md 全文
 * @returns {Array<{index: number, start: number, end: number, text: string, first: string, squash: string, head: string, tokens: Set<string>}>}
 */
function rulesParagraphs(raw) {
  const lines = String(raw ?? '').split('\n')
  const paragraphs = []
  let start = -1
  let buffered = []
  const flush = (endExclusive) => {
    if (start === -1) return
    const text = buffered.join('\n')
    const squashed = squash(text)
    paragraphs.push({
      index: paragraphs.length,
      start,
      end: endExclusive,
      text,
      first: (buffered[0] ?? '').trim(),
      squash: squashed,
      head: squashed.slice(0, 40),
      units: matchUnits(text),
    })
    start = -1
    buffered = []
  }
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim()
    if (trimmed === '') {
      flush(i)
      continue
    }
    // HTML 注释块（schema 标记 + 文件头注释块）与 `#` 标题行：文件头结构，
    // 不属于任何段落——rules-edit / rules-forget 永远够不着它们（1.26.0 红线）。
    if (trimmed.startsWith('<!--')) {
      flush(i)
      if (!trimmed.includes('-->')) {
        while (i + 1 < lines.length && !lines[i + 1].includes('-->')) i += 1
        i += 1
      }
      continue
    }
    if (/^#{1,6}(?:\s|$)/.test(trimmed)) {
      flush(i)
      continue
    }
    if (start === -1) start = i
    buffered.push(lines[i])
  }
  flush(lines.length)
  return paragraphs
}

/**
 * rules.md 段落定位：按段落开头文字匹配（head 精确/包含两档）或行号（落在哪段算哪段）。
 * 0 段文件、命中多条、行号越界都不猜：列出候选（含行号区间与开头预览）让调用方挑。
 * @returns {{mode: 'head'|'line'|'none', hits: Array<object>}}
 */
function locateRulesParagraph(raw, match, lineNo) {
  const paragraphs = rulesParagraphs(raw)
  if (paragraphs.length === 0) return { mode: 'none', hits: [] }
  if (Number.isSafeInteger(lineNo) && lineNo >= 1) {
    const hit = paragraphs.filter((para) => lineNo >= para.start + 1 && lineNo <= para.end)
    return { mode: 'line', hits: hit }
  }
  const needle = String(match ?? '').trim()
  const exact = paragraphs.filter((para) => para.first === needle || para.squash === squash(needle))
  if (exact.length === 1) return { mode: 'head', hits: exact }
  const contains = paragraphs.filter((para) => para.first.includes(needle) || para.squash.includes(squash(needle)))
  if (contains.length === 1) return { mode: 'head', hits: contains }
  return { mode: 'head', hits: contains.length > 0 ? contains : exact }
}

/**
 * rules.md 头注释块解析（1.30.5 A4 元规则编辑通道）：抽出 <!-- --> 注释区
 * 的行区间（schema: v2 标记行 + 使用契约行）。找到 schema 标记行返回其行号
 * （0 基）；没有返回 null。
 * @param {string} raw rules.md 全文
 * @returns {{start: number, end: number, schemaLine: number|null, lines: string[]}}
 */
function rulesMetaBlock(raw) {
  const lines = String(raw ?? '').split('\n')
  let start = -1
  let end = -1
  let schemaLine = null
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim()
    if (start === -1) {
      if (trimmed.startsWith('<!--')) {
        start = i
        if (/<schema:\s*v\d+>/i.test(trimmed) || trimmed === '<!-- schema: v2 -->') schemaLine = i
        // 病根修复（2026-12-12）：schema 标记行（<!-- schema: v2 -->）同时含 <!-- 与 -->，
        // 旧逻辑在 schema 行就 end=i+1 收区间，把紧随其后的契约注释块（<!-- ... 多行 ...
        // -->）整块划到 meta 区间外——meta 替换只吞 schema 行，旧契约 5 行全残留、
        // 还堆出孤立 -->。现在 schema 行只记行号，不闭合区间；继续往下找真正收尾的 -->。
        if (!/<schema:\s*v\d+>/i.test(trimmed) && trimmed !== '<!-- schema: v2 -->' && trimmed.includes('-->')) end = i + 1
      }
      continue
    }
    if (end === -1) {
      if (/<schema:\s*v\d+>/i.test(trimmed) || trimmed === '<!-- schema: v2 -->') schemaLine = i
      if (trimmed.includes('-->')) {
        end = i + 1
        break
      }
    }
  }
  if (start === -1 || end === -1) {
    // 兜底（2026-12-12 修复顺带）：文件只有 schema 标记行、后面没有契约注释块
    // 时（schema 行自己是完整 <!--...-->，永远不会再闭合区间），meta 仍应有目标
    // ——区间就 schema 行本身（end=start+1），替换后 schema 行原位保留、新契约
    // 跟在它后面，行为与修复前"schema 行即区间"一致。
    if (start !== -1 && schemaLine !== null) return { start, end: start + 1, schemaLine, lines: lines.slice(start, start + 1) }
    return null
  }
  return { start, end, schemaLine, lines: lines.slice(start, end) }
}

/**
 * rules.md 段落级 SHA256 纪律写回：改前自动 .bak，替换段落行区间后落盘，
 * 返回前后哈希与字节差。其余字节（头注释块、空行结构、其他段落）一字不动。
 */
function rulesApplyEdit(file, { start, end, replacement }) {
  ensureCore()
  const beforeRaw = readRaw(file)
  const lines = beforeRaw.split('\n')
  const next = [...lines.slice(0, start), ...replacement, ...lines.slice(end)]
  const afterRaw = next.join('\n')
  if (afterRaw === beforeRaw) return { changed: false, beforeRaw, afterRaw }
  // 1.34.5 写动词跨调用并发保护（细节见 guardWriteShared）。
  guardWriteShared(file)
  // PG 写入闸（2026-12-08）：rules 段落写回路径同检（backup 之前拦，脏内容不留 .bak）。
  assertNoControlBytes(afterRaw, file)
  const backupPath = backupFile(file)
  atomicWrite(file, afterRaw)
  // 1.34.5：写后基线刷成刚写入的内容（本进程自己的写不算"外部修改"）。
  markSharedRead(file, readRaw(file))
  return {
    changed: true,
    backupPath,
    before: { sha256: sha256Hex(beforeRaw), bytes: Buffer.byteLength(beforeRaw, 'utf8') },
    after: { sha256: sha256Hex(afterRaw), bytes: Buffer.byteLength(afterRaw, 'utf8') },
    beforeRaw,
    afterRaw,
  }
}

/** rules 段落候选（列出候选时给的结构：区间 + 开头预览 + 截断全文）。 */
function rulesParaCandidate(para) {
  return {
    lineStart: para.start + 1,
    lineEnd: para.end,
    head: para.head,
    text: para.text.length > 200 ? `${para.text.slice(0, 200)}…` : para.text,
  }
}

/**
 * move to:"rules" 查重闸门（1.26.0）：升格追加前先扫 rules.md 现有段落，
 * 章节头重合 + 内容关键词重合双信号，命中嫌疑就中止追加、列出候选段落。
 * 这是堵"同一规则在 rules 和预设里悄悄存双份"的病根——rules.md 只进不出
 * 时代累积的重复段落就是这么来的。
 */
const RULES_DUP_SCORE = 0.55
/**
 * tree 的 rules.md 体量提示（2026-12-01 李浩定，只报信不改；2026-12-12 口径订正）：
 * 注入侧真上限是 MAX_RULES_CHARS（8000 字符，JS string.length 口径），判定一律按字符数；
 * 字节数只作中性展示——中文/emoji 一个字符 2~4 字节，按字节判会把没超字符上限的
 * 正常中文文档误报成"会截断"（8531 字节 / 3538 字符那次虚警差点诱导删掉好好的规则）。
 * 保留 8KB 字节参考线，仅在"字节超但字符没超"时附中性说明，绝不带 ⚠/截断字样。
 */
const RULES_SIZE_REFERENCE_BYTES = 8 * 1024

function rulesDupSuspects(file, paragraph) {
  const wanted = String(paragraph ?? '')
  if (squash(wanted).length === 0) return []
  const wantedUnits = matchUnits(wanted)
  if (wantedUnits.size === 0) return []
  const suspects = []
  for (const para of rulesParagraphs(readRaw(file))) {
    // squash 全等 = 完全重复：交给 appendRulesParagraph 的幂等去重（跳过追加但
    // 照样删来源——旧流程钉死的正当去重路径），不算闸门嫌疑；闸门只拦
    // "相似但不相同"——那种才会真的在 rules.md 里多出一份近重复段落。
    if (para.squash === squash(wanted)) continue
    let overlap = 0
    for (const unit of wantedUnits) {
      if (para.units.has(unit)) overlap += 1
    }
    const score = overlap / wantedUnits.size
    if (score >= RULES_DUP_SCORE) suspects.push({ para, overlap, score: Math.round(score * 100) / 100 })
  }
  return suspects
}

/**
 * index.md 行模型：剥注释后一行一个分类项（"- 路径：简述｜何时翻：场景"）。
 * 返回原文行号（1 起），供 index-edit 按行替换、其余字节不动。
 */
function indexLines(raw) {
  const lines = String(raw ?? '').split('\n')
  let inComment = false
  const items = []
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim()
    if (inComment) {
      if (trimmed.includes('-->')) inComment = false
      continue
    }
    if (trimmed === '') continue
    if (trimmed.startsWith('<!--')) {
      if (!trimmed.includes('-->')) inComment = true
      continue
    }
    const body = trimmed.replace(/^-\s*/, '')
    const colonAt = body.search(/[：:]/)
    const path = colonAt === -1 ? body : body.slice(0, colonAt).trim()
    const rest = colonAt === -1 ? '' : body.slice(colonAt + 1).trim()
    let brief = rest
    let when = ''
    const whenAt = rest.lastIndexOf('｜何时翻：')
    if (whenAt !== -1) {
      brief = rest.slice(0, whenAt).trim()
      when = rest.slice(whenAt + '｜何时翻：'.length).trim()
    }
    items.push({ line: i + 1, path, brief, when, raw: trimmed })
  }
  return items
}

/**
 * index-check 对账（1.26.0）：index.md ↔ memories/ 实际目录树，只报不改。
 * ① 孤儿：目录树有档案、索引无行；② 死链：索引有行、档案不存在；
 * ③ 裸行：自动登记但无简述；④ 循环描述：简述与路径同文、零信息量；
 * ⑤ 重复/近重复行。输出结构化清单。
 */
function indexCheck() {
  ensureCore()
  const files = listTreeFiles()
  const items = indexLines(readRaw(indexFile()))
  const indexed = new Set(items.map((item) => item.path))
  // 1.30.10：大小写不敏感匹配。实战坑——索引行写 `事情/DSH插件`（大写 DSH），
  // 档案实际在 `memories/事情/dsh插件/our-free-model.md`（小写 dsh），精确匹配
  // 把设计性省略报成孤儿。折叠只用于**判定**，对外展示仍用原始大小写。
  const foldPath = (text) => String(text ?? '').toLocaleLowerCase()
  const indexedFolded = new Set(items.map((item) => foldPath(item.path)))
  const fileSet = new Set(files)
  const fileSetFolded = new Set(files.map(foldPath))
  // 孤儿判定的方言识别（2026-12-09 第五轮第二批，case 1）：本库索引设计是
  // "主索引只列高层分类，深层子档案写在父档案行的括号里"（如
  // `事情/dsh-aiyayi：…子档案（上下文压缩/升级记录/…）`；深度不限）。完整路径精确匹配
  // 看不见括号里的列举，会把设计性省略报成孤儿。对每个精确失配的路径，取其
  // 父分类前缀，检查索引中该父级行的行原文是否包含孤儿的末级名（子串匹配，
  // 中文无分词需求）——提及的归 designMention（不算孤儿），完全未提及才留孤儿档。
  // 1.30.10：父级路径与末级名都按 toLocaleLowerCase 折叠比较（大小写敏感误报），
  // display 仍用档案真实路径与索引行原文，不改写任何一边的大小写。
  const designMention = []
  const orphans = []
  for (const file of files) {
    if (indexed.has(file) || indexedFolded.has(foldPath(file))) continue
    const slashAt = file.lastIndexOf('/')
    const parent = slashAt === -1 ? '' : file.slice(0, slashAt)
    const leaf = slashAt === -1 ? file : file.slice(slashAt + 1)
    const foldedParent = foldPath(parent)
    const foldedLeaf = foldPath(leaf)
    const mentionLine = parent.length > 0
      ? items.find((item) => foldPath(item.path) === foldedParent && foldPath(item.raw).includes(foldedLeaf))
      : undefined
    if (mentionLine !== undefined) {
      designMention.push({ path: file, parentLine: mentionLine.line, parentPath: mentionLine.path, raw: mentionLine.raw })
    } else {
      orphans.push(file)
    }
  }
  // 目录形态活链（2026-12-19 记忆结构优化二期）：叶子档案可展开成同名目录
  // （文件→目录），索引行指向目录也算活链——只有"文件与目录都不存在"才是死链。
  const dirExistsOf = (relPath) => {
    try {
      return statSync(join(treeDir(), ...relPath.split('/'))).isDirectory()
    } catch {
      return false
    }
  }
  const dead = items.filter((item) => !fileSet.has(item.path) && !fileSetFolded.has(foldPath(item.path)) && !dirExistsOf(item.path) && !items.some((other) => other !== item && foldPath(other.path) === foldPath(item.path) && fileSetFolded.has(foldPath(other.path))))
  const bare = items.filter((item) => item.brief.length === 0 && item.when.length === 0)
  // 循环描述：简述与路径同文（squish 后），或简述恰是路径叶子段的重复——
  // "我/我：我"、"用户/设备：设备" 都是零信息量。多级路径只比叶子段，防误伤
  // "用户/口味：口味偏好" 这种叶子段带增量的正常行。
  const circular = items.filter((item) => {
    if (item.brief.length === 0) return false
    const leaf = item.path.split('/').pop() ?? ''
    return squish(item.brief) === squish(item.path) || squish(item.brief) === squish(leaf)
  })
  const seen = new Map()
  const dupGroups = []
  const sorted = items.map((item, idx) => ({ item, idx })).sort((left, right) => left.item.path.localeCompare(right.item.path) || left.idx - right.idx)
  for (let i = 0; i < sorted.length; i += 1) {
    const current = sorted[i].item
    if (seen.has(current.path)) {
      dupGroups.push([seen.get(current.path), current])
      continue
    }
    seen.set(current.path, current)
  }
  const nearGroups = []
  const paths = [...seen.values()]
  for (let i = 0; i < paths.length; i += 1) {
    for (let j = i + 1; j < paths.length; j += 1) {
      const a = squish(paths[i].path)
      const b = squish(paths[j].path)
      if (a.length === 0 || b.length === 0) continue
      const shorter = a.length <= b.length ? a : b
      const longer = a.length <= b.length ? b : a
      if (shorter.length >= 4 && longer.includes(shorter)) nearGroups.push([paths[i], paths[j]])
    }
  }
  // 孪生待并标注（2026-12-09 第五轮第二批，case 1 建议②）：近重复组里"两组
  // 路径仅差一个插入字符（去同后一方剩一个字符）或词序颠倒"且**其中一行的
  // 索引简述含"待并入/待并"字样**时标注 twinPending（只报，不做合并动作）。
  // 非孪生差异（普通前缀包含）不标。
  const normalizeCjk = (text) => squish(text).replace(/[\s]/g, '')
  const isReversal = (x, y) => x.length === y.length && x.length > 0 && [...x].reverse().join('') === y
  const oneCharApart = (x, y) => {
    const shorter = x.length <= y.length ? x : y
    const longer = x.length <= y.length ? y : x
    if (longer.length !== shorter.length + 1) return false
    for (let k = 0; k < longer.length; k += 1) {
      if (longer.slice(0, k) + longer.slice(k + 1) === shorter) return true
    }
    return false
  }
  // 孪生待并扫描源=全部去重索引路径两两（**不能只看 nearGroups**：真库孪生对
  // dsh-aiyayi插件/dshaiyayi插件 因连字符差异互不为前缀包含，进不了近重复组）。
  // 判定看叶子段（末级名）——差一字符（oneCharApart）或词序颠倒（倒序相同）；
  // 整串倒序基本不会出现，叶子级倒序才是"词序颠倒"的实际形状。
  const twinPending = new Set()
  for (let i = 0; i < paths.length; i += 1) {
    for (let j = i + 1; j < paths.length; j += 1) {
      const left = normalizeCjk(paths[i].path)
      const right = normalizeCjk(paths[j].path)
      if (left.length === 0 || right.length === 0) continue
      const leftSegs = left.split('/')
      const rightSegs = right.split('/')
      const leafA = leftSegs[leftSegs.length - 1] ?? ''
      const leafB = rightSegs[rightSegs.length - 1] ?? ''
      const samePrefix = leftSegs.slice(0, -1).join('/') === rightSegs.slice(0, -1).join('/')
      const twin = samePrefix
        ? isReversal(leafA, leafB) || isReversal(leafB, leafA) || oneCharApart(leafA, leafB)
        : isReversal(left, right) || isReversal(right, left) || oneCharApart(left, right)
      const group = [paths[i], paths[j]]
      if (twin && group.some((item) => /待并入|待并/.test(`${item.brief}${item.when}`))) {
        twinPending.add(group.map((item) => item.path).join('>'))
      }
    }
  }
  return { files, items, orphans, designMention, dead, bare, circular, dupGroups, nearGroups, twinPending }
}

/** index-check 的结构化结果转 human 明细行。 */
function indexCheckLines(result) {
  const lines = []
  const itemLabel = (item) => `第 ${item.line} 行  ${item.raw}`
  if (result.designMention.length > 0) {
    lines.push(`ⓘ 设计性省略（父档案括号内提及，不算孤儿）${result.designMention.length} 个：`)
    result.designMention.forEach((item) => lines.push(`  - ${item.path}（在第 ${item.parentLine} 行「${item.parentPath}」行内被提及）`))
  }
  if (result.orphans.length > 0) {
    lines.push(`① 孤儿（目录树有档案、索引完全未提及）${result.orphans.length} 个：`)
    result.orphans.forEach((path) => lines.push(`  - ${path}`))
  }
  if (result.dead.length > 0) {
    lines.push(`② 死链（索引有行、档案不存在）${result.dead.length} 行：`)
    result.dead.forEach((item) => lines.push(`  - ${itemLabel(item)}`))
  }
  if (result.bare.length > 0) {
    lines.push(`③ 裸行（自动登记但无简述）${result.bare.length} 行：`)
    result.bare.forEach((item) => lines.push(`  - ${itemLabel(item)}`))
  }
  if (result.circular.length > 0) {
    lines.push(`④ 循环描述（简述与路径同文、零信息量）${result.circular.length} 行：`)
    result.circular.forEach((item) => lines.push(`  - ${itemLabel(item)}`))
  }
  if (result.dupGroups.length > 0) {
    lines.push(`⑤ 重复行 ${result.dupGroups.length} 组（同路径多行）：`)
    result.dupGroups.forEach((group) => lines.push(`  - ${group.map((item) => `第 ${item.line} 行`).join(' ↔ ')}`))
  }
  if (result.nearGroups.length > 0) {
    lines.push(`⑤b 近重复（路径互为前缀包含）${result.nearGroups.length} 组：`)
    result.nearGroups.forEach((group) => {
      const key = group.map((item) => item.path).join('>')
      const twin = result.twinPending?.has(key) === true
      lines.push(`  - ${group.map((item) => `${item.path}（第 ${item.line} 行）`).join(' ↔ ')}${twin ? '　【孪生待并】' : ''}`)
    })
  }
  // 孪生对不一定在近重复组里（真库 dsh-aiyayi插件/dshaiyayi插件 互不包含），
  // 单独成段列出——只报，不做合并动作。
  if (result.twinPending?.size > 0) {
    const byPath = new Map(result.items.map((item) => [item.path, item]))
    const listed = new Set()
    for (const key of result.twinPending) {
      if (listed.has(key) || listed.has([...key.split('>')].reverse().join('>'))) continue
      listed.add(key)
      const segs = key.split('>')
      const pair = segs.map((path) => `${path}（第 ${byPath.get(path)?.line ?? '?'} 行）`).join(' ↔ ')
      lines.push(`  - ${pair}　【孪生待并】`)
    }
    lines.push(`⑤c 孪生待并 ${listed.size} 组（路径仅差一字符/词序颠倒，且某行简述含"待并入"——只标注不合并，人工裁决）`)
  }
  if (lines.length === 0) lines.push('对账干净：无孤儿、无死链、无裸行、无循环描述、无重复/近重复。')
  lines.push(`口径：目录树 ${result.files.length} 个档案，索引 ${result.items.length} 行。index-check 只报不改；要改行用 index-edit，要重写用 index。`)
  return lines
}

/**
 * index-edit（1.26.0）：按路径定位索引单行，只改该行的简述/何时翻，
 * 其余行字节不动，SHA256 纪律与条目 edit 同款。命中多行或无此行时
 * 报候选/报错，不猜。重写行沿用该行原缩进/前缀风格。
 */
function indexEditOne(input) {
  ensureCore()
  const pathInput = String(input ?? '').trim().replace(/\.md$/, '')
  if (pathInput.length === 0) throw new Error('index-edit 需要 path：要改的索引行分类路径（如 "用户/口味"）')
  const raw = readRaw(indexFile())
  const items = indexLines(raw)
  const hits = items.filter((item) => item.path === pathInput)
  if (hits.length === 0) {
    const near = items.filter((item) => item.path.includes(pathInput) || pathInput.includes(item.path))
    return { ok: false, items, hits: [], near }
  }
  if (hits.length > 1) return { ok: false, items, hits, near: [] }
  return { ok: true, item: hits[0], items, raw }
}

/**
 * 重写一行索引行：沿用该行原前缀（缩进/`- `）与"｜何时翻："结构。
 * brief 留空 = 沿用原简述；when 留空 = 沿用原"何时翻"。
 * 新 brief/when 里混进的旧分隔结构（"｜何时翻："）来自调用方的意图，不转义。
 */
function rebuildIndexLine(originalLine, item, newBrief, newWhen) {
  const prefixMatch = originalLine.match(/^\s*-\s*/)
  const prefix = prefixMatch ? prefixMatch[0] : '- '
  const brief = newBrief.length > 0 ? newBrief : item.brief
  const when = newWhen.length > 0 ? newWhen : item.when
  if (when.length > 0) return `${prefix}${item.path}：${brief}｜何时翻：${when}`
  return `${prefix}${item.path}：${brief}`
}

/**
 * suggest-path（1.26.0，只读建议动词）：给一段待写内容找归属。
 * 分词 + 关键词重合打分，对 memories/ 目录树 + index.md 各行的
 * "简述/何时翻"描述做匹配，输出结构化 top-3 候选；完全无命中时
 * 明说"无现成归属"并给建议（新建什么 path 或先入 <kind>/杂记）。
 * 绝不写任何文件。
 */
const SUGGEST_TOP_N = 3

function suggestPaths(content, kind) {
  ensureCore()
  const textUnits = matchUnits(String(content ?? ''))
  if (textUnits.size === 0) throw new Error('suggest-path 需要 content：待写条目的正文或关键词')
  const kindToken = String(kind ?? '').trim()
  // PD 打分修正（2026-12-08 第四轮，李浩单 D 项）：旧版纯词重合、每命中 +1，
  // 大档案靠词海刷分（实战 658 分给错档 vs 正解 135 分）。三件修正：
  //  ① IDF 加权——log(N/df) 压常见词（"条目/时间/记忆"这类全库词不再抬轿），
  //    df 从全部候选档案的行 token 预扫一遍（一遍读盘）；
  //  ② 字段加成——索引简述/何时排行（callout 词 ×IDF ×3）与条目首行（×IDF ×2）
  //    比正文行（×IDF ×1）重；
  //  ③ 长度归一——总分除以 √(该档案 token 总量)，抑制大档案纯靠词多刷分。
  const treeFiles = listTreeFiles()
  const fileRaw = new Map(treeFiles.map((category) => [category, readRaw(join(treeDir(), `${category}.md`))]))
  // 预扫：每个 unit 的文档频率（落在多少个档案）
  const docFreq = new Map()
  const fileUnits = new Map()
  for (const category of treeFiles) {
    const units = matchUnits(fileRaw.get(category))
    fileUnits.set(category, units)
    for (const unit of new Set([...units].filter((unit) => textUnits.has(unit)))) {
      docFreq.set(unit, (docFreq.get(unit) ?? 0) + 1)
    }
  }
  const idf = (unit) => Math.log((treeFiles.length + 1) / ((docFreq.get(unit) ?? 0) + 1)) + 0.1
  const scored = []
  for (const category of treeFiles) {
    const file = join(treeDir(), `${category}.md`)
    const health = fileHealth(fileRaw.get(category), { isCore: false })
    const lines = fileRaw.get(category).split(/\r?\n/)
    // PD 关键口径：**去重 unit**——每个 unit 对本档案只计一次最佳字段位
    // （词在档案里出现 60 次不比出现 1 次更相关；这是词海不刷分的根，
    // 行级累加口径在 60 行日期噪声下必翻车）。字段位取该 unit 在档案里的
    // 最高档：索引简述/何时翻(3) > 条目首行(2) > 其他行(1)。
    const unitBestField = new Map()
    for (const line of lines) {
      const lineUnits = matchUnits(line)
      const isEntryHead = parseLine(line.trim()) !== null
      for (const unit of textUnits) {
        if (!lineUnits.has(unit)) continue
        const field = isEntryHead ? 2 : 1
        if ((unitBestField.get(unit) ?? 0) < field) unitBestField.set(unit, field)
      }
    }
    let weighted = 0
    for (const [unit, field] of unitBestField) weighted += idf(unit) * field
    const idx = indexLines(readRaw(indexFile())).find((item) => item.path === category)
    if (idx) {
      const descUnits = matchUnits(`${idx.brief} ${idx.when}`)
      for (const unit of textUnits) {
        if (descUnits.has(unit)) weighted += idf(unit) * 3
      }
    }
    // 长度归一：该档案 token 总量（含全部行），√ 归一压大档案残余优势。
    const totalUnits = Math.max(1, fileUnits.get(category).size)
    const score = Math.round((weighted / Math.sqrt(totalUnits)) * 100) / 100
    scored.push({ path: category, file, entries: health.entries, indexLine: idx ? idx.raw : '', score })
  }
  scored.sort((left, right) => right.score - left.score || left.path.localeCompare(right.path))
  const top = scored.filter((item) => item.score > 0).slice(0, SUGGEST_TOP_N)
  return {
    top,
    best: top.length > 0 ? top[0].score : 0,
    noMatch: top.length === 0,
    advice: top.length === 0
      ? (kindToken && KINDS.includes(kindToken)
        ? `无现成归属：先入 ${kindToken}/杂记（或新建分类档案，如 ${kindToken}/<主题>——新建会自动登记索引）`
        : '无现成归属：先入 事情/杂记，或新建分类档案（首次 remember/move 会自动登记索引）')
      : '',
  }
}

/**
 * 在一组行里列出 match 命中的全部条目行（1.28.0，原 uniqueEntryLine 的候选版）。
 *
 * 为什么改名换行为：旧版撞多条直接 throw「写得更独特一点」——move 的报错路径
 * 没接候选机制（forget/edit 有），调用方只能干瞪眼猜（2026-12-07 大整理实测：
 * 同分钟时间戳撞两条时无路可走）。新版返回全部命中下标，0 条返回空数组，
 * 撞多条由调用方（move）列候选让调用方 which 挑——与 forget/edit 同口径（P8
 * 时间戳撞车同一兜底）。注意对法只有原样子串：move 的 match 历来就是片段，
 * 时间戳归一化对法归 forget/edit 的 locateEntries。
 * @param {string[]} lines 文件行数组
 * @param {string} match 要动的条目的独特片段
 * @returns {number[]} 命中的行下标（0 起），0 条 = 空数组
 */
function listEntryMatches(lines, match) {
  const needle = String(match ?? '').trim()
  if (needle.length === 0) throw new Error('需要 match：要动的那条记忆的独特片段')
  const hits = []
  lines.forEach((line, index) => {
    if (parseLine(line) !== null && line.includes(needle)) hits.push(index)
  })
  return hits
}

/**
 * move 单条落去向（1.28.0 从 move 执行体抽出，批量复用）：
 *  - to=rules：升为规则——幂等落段（去时间戳/前缀；查重闸门由调用方在写前统一做，
 *    这里只管落）；
 *  - to=core：升入核心，分类行补类别前缀；
 *  - to=分类：去 `- [时间]` 前缀落条目行（李浩 1.14.0 定）。
 * 只写去向文件，不碰来源——来源删除由调用方在全部落定后统一做（先落后删）。
 * @param {string} toFile 去向文件绝对路径
 * @param {string} line 来源条目行（trim 后）
 * @param {{kind?: string, override?: boolean}} args 调用方参数（kind）
 * @returns {{text: string, appended: boolean}} text=实际落到去向的文本（preview 用）；
 *          appended=false 仅出现在 to=rules 且幂等去重命中（已有完全相同段落，未重复追加）
 */
function moveOneLine(toFile, line, args) {
  if (toFile === rulesFile()) {
    // 升为规则：落进去的是内容本身，不带时间戳/条目前缀；appendRulesParagraph 幂等去重。
    const parsed = parseLine(line)
    const moved = parsed !== null ? parsed.content : line
    // 1.14.0：落段前补一个空行，别粘在上一段末尾（渲染成同一段）。
    const appended = appendRulesParagraph(toFile, moved)
    return { text: moved, appended }
  }
  if (toFile !== coreFile()) {
    // 分类档案：整条原样搬（含 `- [时间]` 前缀与类别）。
    // 2026-12-09 修复：旧版这里剥掉前缀只落 `类别｜内容`，条目变成非法行
    // （recall/move/edit 认不出、check 判垃圾、clean 会删）；时间戳与正文必须逐字节保留。
    appendEntry(toFile, line)
    return { text: line, appended: true }
  }
  // 核心：保持 `- [时间] 类别｜内容` 条目格式不变；分类行（无类别段）补类别前缀。
  const parsed = parseLine(line)
  let moved = line
  if (parsed?.kind === '') {
    const kind = KINDS.includes(args?.kind) ? args.kind : '事情'
    moved = `- [${parsed.time}] ${kind}｜${parsed.content}`
  }
  appendEntry(toFile, moved)
  return { text: moved, appended: true }
}

/* ------------------------------------------------------------------ *
 * forget 的精确定位（1.6.2）
 *
 * 2026-11-13 实测：清理记忆时 forget 连扑空 4 次，两个病根——
 *  ① 同一条记忆在不同档案里有多个副本：旧实现要求"恰好命中一条"，2 条就判
 *     歧义、直接拒绝，结果明明看见它在那儿却删不掉；
 *  ② 拿显示层的时间戳（`[2026-11-13 12:50]`）当 match：显示串和文件里的原始
 *     存储行不一定逐字相同（秒精度、T 分隔、全角冒号…），`line.includes(needle)`
 *     找不到连续串就直接扑空。
 * 这里把「怎么找到那一条」放宽（原样子串 / 时间戳 / 时间戳+内容 / 行号），
 * 但**安全底线不动**：永远一次只删一条，命中多条就列候选让调用方挑 which。
 * 近似匹配（忽略空白/标点/全半角）只用于 0 命中时的诊断，绝不拿它去删。
 * ------------------------------------------------------------------ */

const MAX_FORGET_CANDIDATES = 20
const MAX_FORGET_NEAR = 10

/** 命中方式的中文说法，写进 detail 让调用方看得懂这次靠什么定位的。 */
const FORGET_MODE_LABEL = {
  substring: '子串命中',
  timestamp: '时间戳命中',
  'timestamp+content': '时间戳+内容命中',
  'quote-normalized': '归一化命中（引号/全半角）',
  line: '行号命中',
  none: '没命中',
}

const pad2 = (value) => String(value).padStart(2, '0')

/** 全角数字/冒号转半角（中文输入法里时间戳常被写成全角，坑过好几轮）。 */
function toHalfWidth(text) {
  return String(text ?? '')
    .replace(/[\uFF10-\uFF19]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/\uFF1A/g, ':')
}

/**
 * 把各种时间戳写法归一化成一个可比较的值。
 *
 * 认这些：`2026-11-13 12:50`、`2026/11/13 12:50:33`、`2026.11.13 12:50`、
 * `2026-11-13T12:50`、`2026年11月13日 12:50`、只写 `12:50`、带中括号的
 * `[2026-11-13 12:50]`。秒和毫秒直接丢掉——显示层只到分钟。
 *
 * @returns {{kind:'date'|'datetime'|'time', value:string}|null}
 */
function normalizeStamp(input) {
  let text = toHalfWidth(input).trim()
  if (text.startsWith('[') && text.endsWith(']')) text = text.slice(1, -1).trim()
  if (text.length === 0) return null
  text = text
    .replace(/[Tt](?=\d)/, ' ')
    .replace(/[年月]/g, '-')
    .replace(/日/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  let match = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ ]+(\d{1,2}):(\d{2})(?::\d{2}(?:\.\d+)?)?)?$/.exec(text)
  if (match !== null) {
    const date = `${match[1]}-${pad2(match[2])}-${pad2(match[3])}`
    if (match[4] === undefined) return { kind: 'date', value: date }
    return { kind: 'datetime', value: `${date} ${pad2(match[4])}:${match[5]}` }
  }
  match = /^(\d{1,2}):(\d{2})(?::\d{2}(?:\.\d+)?)?$/.exec(text)
  if (match !== null) return { kind: 'time', value: `${pad2(match[1])}:${match[2]}` }
  return null
}

/** 时间戳是否对得上条目里存的 time；日期只比日期、只写时刻就比时刻。 */
function stampEquals(needle, entryTime) {
  const entry = normalizeStamp(entryTime)
  if (entry === null || entry.kind === 'time') return false
  if (needle.kind === 'date') return entry.value.slice(0, 10) === needle.value
  if (needle.kind === 'time') return entry.value.slice(-5) === needle.value
  return entry.kind === 'datetime' && entry.value === needle.value
}

/** match 以时间戳开头时拆成「时间戳 + 内容片段」；拆不出来返回 null。 */
function splitStampPrefix(input) {
  const text = String(input ?? '').trim()
  const match = /^(\[[^\]]{3,40}\]|\d{4}[-/.]\d{1,2}[-/.]\d{1,2}(?:[ T]+\d{1,2}:\d{2}(?::\d{2})?)?)\s+([\s\S]+)$/.exec(text)
  if (match === null) return null
  const stamp = normalizeStamp(match[1])
  if (stamp === null) return null
  return { stamp, rest: match[2].trim() }
}

/** 忽略空白/标点/全半角差异后的比较串：只给"近似匹配"诊断用，绝不拿它去删。 */
function squish(text) {
  return toHalfWidth(text)
    .replace(/\s+/g, '')
    .replace(/[，。、；：！？,.;:!?…"'“”‘’（）()【】\[\]{}<>《》「」\-—_~·|｜/\\]/g, '')
    .toLowerCase()
}

/** 候选/条目的一行预览：`[时间] 类别｜内容`，超长截断。 */
function entryPreview(parsed, max = 80) {
  const body = `${parsed.kind ? `${parsed.kind}｜` : ''}${parsed.content}`
  const text = body.length > max ? `${body.slice(0, max)}…` : body
  return parsed.time.length > 0 ? `[${parsed.time}] ${text}` : text
}

/** 把命中摊成结构化的候选：档案 + 文件路径 + 行号 + 时间戳 + 内容摘要。 */
function entryCandidate(item, index, parsed) {
  return {
    path: item.label,
    file: item.file,
    line: index + 1,
    time: parsed.time,
    kind: parsed.kind,
    content: parsed.content,
    preview: entryPreview(parsed),
  }
}

/**
 * forget 的搜索范围。
 *  - 给了 path：只找那个档案（原来是这个行为，保留）；
 *  - 没给 path：核心 + 整棵分类档案树。旧实现只搜核心，于是"那条明明在
 *    某个档案里"就会报没找到——她看到的是全库视图，工具却只看了一个文件。
 *
 * 三文件边界（1.10）：范围 = memory.md + memories/ 全树，**绝不包含
 * rules.md / index.md**——它们不是条目档案，没有可删的记忆条目；
 * 显式指名（path: "rules"/"index"）也在下面直接拒绝。
 */
function forgetScope(pathInput, opts = {}) {
  const core = coreFile()
  const labelOf = (file) => (file === core ? 'core' : file.slice(treeDir().length + 1, -3).replace(/\\/g, '/'))
  // beforeRaw = 读取时刻的原文快照（2026-12-10 1.30.9，Bug A）：edit/move 落笔前
  // writeGuarded 拿它对账，防"读取→落笔窗口里被 mem_sync/并发整理改过"的静默覆盖。
  // 1.34.5 rebaseline（默认 true）：预览/独立读取路径记跨调用基线（预览即读，
  // 预览读到的就是调用方"看过"的内容）；rebaseline:false = 工作快照读（真写
  // confirm 调用专用）——只取快照不刷基线，否则 confirm 自己的重读会把上一轮
  // 基线覆盖掉，守卫哑火（2026-12-20 沙盘实锤）。
  const rebaseline = opts.rebaseline !== false
  const readItem = (file) => {
    const raw = readRaw(file)
    if (rebaseline) markSharedRead(file, raw)
    return { file, label: labelOf(file), lines: raw.split(/\r?\n/), beforeRaw: raw }
  }
  const raw = String(pathInput ?? '').trim()
  if (raw !== '') {
    const file = resolveTarget(raw)
    if (isNonEntryFile(file)) {
      throw new Error(
        `forget 的范围是 memory.md + memories/ 分类树，不包含 ${raw === 'rules' || raw === '规则' ? 'rules.md（规则文件）' : 'index.md（索引文件）'}——它不是条目档案，没有可删的记忆条目`,
      )
    }
    return { items: [readItem(file)], explicit: true }
  }
  const items = [readItem(core)]
  for (const category of listTreeFiles()) {
    const file = join(treeDir(), `${category}.md`)
    if (existsSync(file)) items.push(readItem(file))
  }
  return { items, explicit: false }
}

/** 在范围内按条件逐条扫条目行。 */
function scanEntries(items, predicate) {
  const hits = []
  for (const item of items) {
    item.lines.forEach((line, index) => {
      const parsed = parseLine(line)
      if (parsed !== null && predicate(parsed, line)) hits.push({ item, index, parsed })
    })
  }
  return hits
}

/**
 * 定位条目。两种互斥语义（2026-12-19 1.32.8，edit 子串误命中/劈开拼接修复）：
 *  - 给了 line（正整数）= 严格行号定向：line 必须落在 scope.items[0]（edit 走 path
 *    指定档案，core 则 items[0]=memory.md）且那一行是条目头；命中即返回唯一一条，
 *    **绝不退化到子串兜底**（旧实现 line 越界/非条目行时静默全库 substr，命中的
 *    条目跟 line 意图脱钩，是"改错条目/正文劈开"的根因）。调用方额外给 expect 时
 *    还要验行内容 SHA256 前缀，对不上即 0 命中（双因子，防行号漂移）。
 *  - 没给 line：原样子串 → 时间戳+内容 → 时间戳（forget/match-only edit 老行为）。
 *
 * @param {object} [opts] {expect:'<sha前缀>'} —— 仅 line 模式生效的内容哈希对账。
 * @returns {{mode:string, hits:Array, lineMissed:boolean}}
 */
function locateEntries(scope, match, lineNo, opts) {
  const needle = String(match ?? '').trim()
  if (Number.isSafeInteger(lineNo) && lineNo > 0) {
    const item = scope.items[0]
    const index = lineNo - 1
    const parsed = index >= 0 && index < item.lines.length ? parseLine(item.lines[index]) : null
    if (parsed === null) return { mode: 'none', hits: [], lineMissed: true }
    const expect = String(opts?.expect ?? '').trim().toLowerCase()
    if (expect.length > 0 && !entryLineSha256(item.lines[index]).startsWith(expect)) {
      return { mode: 'none', hits: [], lineMissed: true }
    }
    return { mode: 'line', hits: [{ item, index, parsed }], lineMissed: false }
  }
  if (needle.length > 0) {
    // 1) 原样子串：老行为，最不容易误伤。
    const plain = scanEntries(scope.items, (_parsed, line) => line.includes(needle))
    if (plain.length > 0) return { mode: 'substring', hits: plain, lineMissed: false }
    // 2) 时间戳 + 内容片段：`2026-11-13 12:50 收尾要点`。
    const combo = splitStampPrefix(needle)
    if (combo !== null) {
      const comboHits = scanEntries(scope.items, (parsed, line) => stampEquals(combo.stamp, parsed.time) && line.includes(combo.rest))
      if (comboHits.length > 0) return { mode: 'timestamp+content', hits: comboHits, lineMissed: false }
    }
    // 3) 纯时间戳：显示层的 `[2026-11-13 12:50]` 也能对上存了秒/T 分隔的原始行。
    const stamp = normalizeStamp(needle)
    if (stamp !== null) {
      const stampHits = scanEntries(scope.items, (parsed) => stampEquals(stamp, parsed.time))
      if (stampHits.length > 0) return { mode: 'timestamp', hits: stampHits, lineMissed: false }
    }
    // 4) P5 引号/全半角归一化（2026-12-20 施工单 P5，热载副本 D5 合并回正式版）：
    //    字面三级全失配后才走——match 里的弯引号（“ ”）对直引号（"）原文是零命中的
    //    （字面子串不归一，annotate 实测）。归一化只动"引号类/全半角标点"的字符映射，
    //    不做语义模糊（那还是 nearEntries/fuzzyEntries 的职责）；命中标
    //    mode:'quote-normalized'，多命中照旧列候选不猜，原字面优先序不变。
    const quoteNeedle = quoteNormalize(needle)
    if (quoteNeedle.length > 0 && quoteNeedle !== needle) {
      const quoteHits = scanEntries(scope.items, (_parsed, line) => quoteNormalize(line).includes(quoteNeedle))
      if (quoteHits.length > 0) return { mode: 'quote-normalized', hits: quoteHits, lineMissed: false }
    }
  }
  return { mode: 'none', hits: [], lineMissed: Number.isSafeInteger(lineNo) && lineNo > 0 }
}

/**
 * P5 引号/全半角归一化（2026-12-20 施工单 P5）：把引号类与全半角标点字符映射到
 * 归一形态，供 locateEntries 的归一化重试级比对。只做字符映射、不做语义处理——
 * 弯↔直引号、单↔双引号、「」『』、全角标点（。，；：？！（）【】＂＇）与省略号/
 * 破折号/间隔号。与热载副本 quoteNormalize 同一字面口径（副本：
 * aiyayi-memory/tools/mem_organize_hotfix.cjs；diff 文档见同目录 docs/shared/projects/）。
 * @param {string} text 原文（match 或条目行）
 * @returns {string} 归一化后的文本
 */
function quoteNormalize(text) {
  return String(text ?? '')
    .replace(/[\u201c\u201d\u201e\u201f\u2033\u2036\u300c\u300d\uFF02]/g, '"') // “ ” „ ‟ ″ ‶ 「 」 ＂
    .replace(/[\u2018\u2019\u201a\u201b\u2032\u2035\u300e\u300f\uFF07]/g, "'") // ‘ ’ ‚ ‛ ′ ‵ 『 』 ＇
    .replace(/\u2014|\u2013/g, '-') // — –
    .replace(/\u3002/g, '.')
    .replace(/\uFF0C/g, ',')
    .replace(/\uFF1B/g, ';')
    .replace(/\uFF1A/g, ':')
    .replace(/\uFF1F/g, '?')
    .replace(/\uFF01/g, '!')
    .replace(/\uFF08/g, '(')
    .replace(/\uFF09/g, ')')
    .replace(/\u3010/g, '[')
    .replace(/\u3011/g, ']')
    .replace(/\u2026/g, '...')
    .replace(/[\u00b7\u30fb]/g, '·')
}

/**
 * line 定位失配时的邻行候选（2026-12-10 1.30.9，Bug C 补强）：把目标行号附近
 * 最近的 ≤3 条条目行列出来（带真实行号），调用方直接挑行号重试——行号漂移
 * （上一轮刚 forget/edit 过、或凭旧 read 报的行号）是 line 失配的最常见病因，
 * 只报"不是条目行"等于让调用方再 read 一整份档案。
 * 只读零副作用；条目行才进候选，结构行/空行跳过。
 */
function neighborEntryCandidates(item, lineNo, radius = 5) {
  const out = []
  const lo = Math.max(0, lineNo - 1 - radius)
  const hi = Math.min(item.lines.length - 1, lineNo - 1 + radius)
  for (let i = lo; i <= hi; i++) {
    const parsed = parseLine(item.lines[i])
    if (parsed !== null) out.push({ item, index: i, parsed, distance: Math.abs(i - (lineNo - 1)) })
  }
  out.sort((left, right) => left.distance - right.distance)
  return out.slice(0, 3)
}

/* ------------------------------------------------------------------ *
 * batch-delete / annotate 共享的「预演-对账-执行」三段式骨架
 * （2026-12-12，记忆治理工具需求单 P1/P2，正本：aiyayi-memory/docs/
 *   shared/methodology/20261211-记忆治理工具需求单-首战复盘）。
 *
 * 首战事故倒推：line=331 误删 4 条 B 档的直接根因是"删前没验证这行是不是
 * 我以为的那条"。防线做成机器闸门：预演阶段对每条计划锁定「行号 + 行内容
 * SHA256 前缀」双因子——行号指到哪、内容哈希验是不是它；任一失配输出全量
 * 失配清单并整体拒执行（宁可不执行，绝不"命中几条删几条"）；全对账通过才
 * 落刀，落刀按行号从大到小倒序（先动后面的行，前面条目的行号不失效）。
 * ------------------------------------------------------------------ */

/** 行内容 SHA256（hex 小写）。双因子的"内容"半边——期望前缀由调用方从最近一次 read 的原文行算出。 */
function entryLineSha256(line) {
  return createHash('sha256').update(Buffer.from(String(line ?? ''), 'utf8')).digest('hex')
}

/** batch items 输入形状归一：支持 "片段" 短形（=match）或 {match/line, expect_sha256_prefix?, append_text?} 对象形。 */
function batchPlanInputs(rawItems) {
  if (!Array.isArray(rawItems) || rawItems.length === 0) return null
  return rawItems.map((raw, index) => {
    if (typeof raw === 'string') return { index, raw, match: raw.trim(), line: null, expect: '' }
    const match = raw === null || raw === undefined ? '' : String(raw.match ?? '').trim()
    const lineNo = Number.isSafeInteger(raw?.line) && raw.line > 0 ? raw.line : null
    const expect = String(raw?.expect_sha256_prefix ?? '').trim().toLowerCase()
    return { index, raw, match, line: lineNo, expect }
  })
}

/** 失配时的邻行候选提示（复用 1.30.9 的 neighborEntryCandidates——行号漂移是最常见病因）。 */
function batchNeighborHint(scope, lineNo) {
  if (!(Number.isSafeInteger(lineNo) && lineNo > 0)) return ''
  const neighbors = neighborEntryCandidates(scope.items[0], lineNo)
  if (neighbors.length === 0) return ''
  return `line=${lineNo} 附近的条目行：${neighbors.map((hit) => `第 ${hit.index + 1} 行（${entryPreview(hit.parsed)}）`).join('；')}`
}

/**
 * 预演段：逐条定位 +（可选）SHA256 对账。全部命中且给了 expect 的哈希全对上
 * 才返回 plan（每条带 file/index/parsed/sha/expect），否则 failures 给全量
 * 失配清单（计划序号/行号/期望/实际/修法），调用方一条都不执行。
 * 行号模式=双因子（行号定位 + 内容哈希验形）；match 模式沿用 forget/edit
 * 同一套定位口径（原样子串→时间戳+内容→时间戳），命中多条算失配——批量
 * 操作不猜着动。同一行被两条计划指到也算失配（不重复执行）。
 */
function entryBatchPlan(scope, inputs) {
  const plan = []
  const failures = []
  const seen = new Map()
  for (const input of inputs) {
    const located = locateEntries(scope, input.match, input.line)
    if (located.hits.length === 0) {
      failures.push({ item: input.index + 1, reason: '未定位到条目（0 命中）', expect: '', actual: '', hint: batchNeighborHint(scope, input.line) })
      continue
    }
    if (located.hits.length > 1) {
      failures.push({
        item: input.index + 1,
        reason: `命中 ${located.hits.length} 条，批量操作不猜着动`,
        expect: '',
        actual: '',
        // 撞多条候选详情（2026-12-20 补，实测案例 22:2x/15:31 两案全靠外部 grep 绕圈）：
        // 逐候选报行号+行头 80 字+完整 SHA 前 12，误用者不用出门 grep 就能改锚点。
        hint: `命中候选（改锚点到唯一，或改用 line+expect_sha256_prefix 精确定位）：${located.hits
          .map((hit) => `第 ${hit.index + 1} 行｜SHA ${entryLineSha256(hit.item.lines[hit.index]).slice(0, 12)}｜${entryPreview(hit.parsed, 80)}`)
          .join('；')}`,
      })
      continue
    }
    const hit = located.hits[0]
    const key = `${hit.item.file}:${hit.index}`
    if (seen.has(key)) {
      failures.push({ item: input.index + 1, reason: `与计划第 ${seen.get(key)} 条指向同一行，同一行不执行两次`, expect: '', actual: '', hint: '去掉重复的计划项' })
      continue
    }
    seen.set(key, input.index + 1)
    const sha = entryLineSha256(hit.item.lines[hit.index])
    if (input.expect.length > 0 && !sha.startsWith(input.expect)) {
      failures.push({
        item: input.index + 1,
        file: hit.item.label,
        line: hit.index + 1,
        reason: 'SHA256 前缀对不上——这行的内容不是你以为的那条（行号漂移或档案已变）',
        expect: input.expect,
        actual: sha.slice(0, Math.max(input.expect.length, 12)),
        hint: '重 read 档案拿最新行内容重算哈希；若行号错了，看失配清单/邻行候选里的真实行号',
      })
      continue
    }
    plan.push({ file: hit.item.file, label: hit.item.label, index: hit.index, parsed: hit.parsed, raw: hit.item.lines[hit.index], sha, expect: input.expect, input })
  }
  return { plan, failures }
}

/**
 * 执行段：对预演通过的 plan 逐条 apply（返回该行新文本，null=删除该行），
 * 按文件分组、组内按行号从大到小倒序套用（前面的行号不失效），每文件先留
 * .bak-时间戳 备份（批量写=clean 同级风险，沿用备份纪律）再走 writeGuarded
 * （写前对账 + 原子落盘，1.30.9 同款）落盘。
 */
function runEntryBatch(plan, apply) {
  const byFile = new Map()
  for (const step of plan) {
    if (!byFile.has(step.file)) byFile.set(step.file, { label: step.label, steps: [] })
    byFile.get(step.file).steps.push(step)
  }
  const written = []
  const reports = []
  for (const [file, group] of byFile) {
    const beforeRaw = readRaw(file)
    const lines = beforeRaw.split(/\r?\n/)
    const ordered = group.steps.slice().sort((left, right) => right.index - left.index)
    for (const step of ordered) {
      const replacement = apply(step, lines[step.index])
      if (replacement === null) lines.splice(step.index, 1)
      else lines[step.index] = replacement
      reports.push({
        file: step.label,
        line: step.index + 1,
        time: step.parsed.time,
        head: entryPreview(step.parsed, 60),
        newHead: replacement === null ? '' : entryPreview(parseLine(replacement) ?? step.parsed, 90),
        sha12: step.sha.slice(0, 12),
        expect: step.expect,
      })
    }
    while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
    const backupPath = backupFile(file)
    writeGuarded(file, lines.join('\n'), beforeRaw)
    written.push({
      file: group.label,
      backupPath,
      beforeBytes: Buffer.byteLength(beforeRaw, 'utf8'),
      afterBytes: Buffer.byteLength(lines.join('\n'), 'utf8'),
    })
  }
  return { written, reports }
}

/* ------------------------------------------------------------------ *
 * triage：三档治理启发式预筛（2026-12-12，需求单 P3）。特征词表来自需求单
 * "防呆需求 4"——首战 80K token 的大头是"教训判据需精读全条"，而教训类
 * 条目有强特征词，先机筛再人读。只输出候选表绝不自动动刀；特征词启发式是
 * 预筛不是终审，每条带置信度，判据模糊带（收官/战报/混合档）留人工。
 * ------------------------------------------------------------------ */
// 2026-12-12 优化 P1：特征词分强/弱。弱词（订正/坐实）在密集档案里满天飞，
// 单独出现不判 B（落回 C/A/模糊带），强弱混出按强算；置信度跟特征强度挂钩。
const TRIAGE_LESSON_STRONG = ['教训', '坑', '翻案', '根因', '铁律', '规矩', '定调']
const TRIAGE_LESSON_WEAK = ['订正', '坐实']
const TRIAGE_DELIVER_RE = /(?:已发布|发版|上线|收官|交付|构建|打包|详见|已归档|底稿|v\d|vc\d|\d+\.\d+\.\d+|docs\/)/
const TRIAGE_DELIVER_STRONG_RE = /(?:已发布|发版|v\d|vc\d|\d+\.\d+\.\d+)/
const TRIAGE_STALE_RE = /(?:待办|待装|未装|待复核|待确认|待跟进|占位|TODO|todo|稍后|回头|临时|预案)/
const TRIAGE_STALE_DAYS = 30

/** 单条条目的分档候选（B 教训 > C 状态过时 > A 版本交付 > — 模糊带留人工）。 */
function triageTag(label, lineNo, parsed, line, now) {
  const text = `${parsed.kind ? `${parsed.kind}｜` : ''}${parsed.content}`
  const bytes = Buffer.byteLength(line.trim(), 'utf8')
  const stamp = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(parsed.time)
  let ageDays = null
  if (stamp !== null) {
    const made = new Date(Number(stamp[1]), Number(stamp[2]) - 1, Number(stamp[3]))
    if (!Number.isNaN(made.getTime())) ageDays = Math.floor((now.getTime() - made.getTime()) / 86400000)
  }
  const ageNote = ageDays !== null ? `，条目已 ${ageDays} 天` : '，时间戳认不出'
  const strong = TRIAGE_LESSON_STRONG.filter((word) => text.includes(word))
  const weak = TRIAGE_LESSON_WEAK.filter((word) => text.includes(word))
  if (strong.length > 0) {
    // 强弱混出按强算；置信度跟特征强度挂钩：强词≥2 高、1 强+弱 高、仅 1 强 中。
    const confidence = strong.length >= 2 || (strong.length >= 1 && weak.length > 0) ? '高' : '中'
    return { file: label, line: lineNo, time: parsed.time, head: entryPreview(parsed, 60), tag: 'B', confidence, reason: `教训强特征词：${strong.join('、')}${weak.length > 0 ? `（兼弱特征：${weak.join('、')}）` : ''}`, bytes }
  }
  // 弱特征降级：不直接判 B，落回 C/A/模糊带；置信度降级，带弱词命中说明供人工复核。
  const weakNote = weak.length > 0 ? `；弱教训词「${weak.join('、')}」命中但单独不判 B（置信度降级）` : ''
  if (TRIAGE_STALE_RE.test(text)) {
    const stale = ageDays !== null && ageDays >= TRIAGE_STALE_DAYS
    const confidence = weak.length > 0 ? '低' : stale ? '高' : ageDays !== null && ageDays < 7 ? '低' : '中'
    return { file: label, line: lineNo, time: parsed.time, head: entryPreview(parsed, 60), tag: 'C', confidence, reason: `待办/占位状态特征${ageNote}${stale ? '——状态大概率已过时' : ''}${weakNote}`, bytes }
  }
  if (TRIAGE_DELIVER_RE.test(text)) {
    const confidence = weak.length > 0 ? '低' : TRIAGE_DELIVER_STRONG_RE.test(text) ? '高' : '中'
    return { file: label, line: lineNo, time: parsed.time, head: entryPreview(parsed, 60), tag: 'A', confidence, reason: `版本交付/批次收官/doc 断头指针特征${ageNote}——核对无实质结论后可归档 docs 留指路${weakNote}`, bytes }
  }
  return { file: label, line: lineNo, time: parsed.time, head: entryPreview(parsed, 60), tag: '—', confidence: '低', reason: `无强特征——判据模糊带（收官/战报/混合档），留人工精读${weakNote}`, bytes }
}

/**
 * 0 命中时的近似匹配（诊断用，调用方拿它问"你是不是要找这条"）。
 * 先按忽略空白/标点/全半角比一遍；还不行且 match 是时间戳的话，放宽到
 * "同一天/同一时刻"——时间戳差一位数字是最常见的失手。
 */
function nearEntries(scope, match, stamp) {
  const needle = squish(match)
  if (needle.length > 0) {
    const squished = scanEntries(scope.items, (_parsed, line) => squish(line).includes(needle))
    if (squished.length > 0) return squished
  }
  if (stamp === null) return []
  return scanEntries(scope.items, (parsed) => {
    const entry = normalizeStamp(parsed.time)
    if (entry === null || entry.kind === 'time') return false
    if (stamp.kind === 'time') return entry.value.slice(-5) === stamp.value
    return entry.value.slice(0, 10) === stamp.value.slice(0, 10)
  })
}

/** edit/forget 失配候选上限（第五轮第一批）：5 条足够挑，再多人眼也扫不过来。 */
const MAX_FUZZY_CANDIDATES = 5

/**
 * edit/forget 失配时的模糊候选（第五轮第一批，修"失配零线索"）：
 * nearEntries 只管"归一化空白/标点后能对上"的近似，措辞凭大意构造的
 * match（系统提示措辞≠条目原文）在那里仍是空手。这里用 matchUnits 的
 * 分词+中文 bigram 口径（suggest-path 同源）给全范围条目打相似度分：
 *  - score = |重合 unit| / |match unit|（0~1，<0.1 的噪音不露）；
 *  - matchedWords = 重合 unit（bigram 噪声不进 matchedWords，只进分母）；
 *  - 同分时时间戳新的在前（"刚改过的那条"最可能是要找的）。
 * 只读打分，零写入、零副作用；调用方拿它列候选，绝不拿它猜着删。
 * @returns {Array<{item,index,parsed,score,matchedWords}>}
 */
function fuzzyEntries(scope, match) {
  const units = matchUnits(String(match ?? ''))
  if (units.size === 0) return []
  const candidates = []
  for (const item of scope.items) {
    item.lines.forEach((line, index) => {
      const parsed = parseLine(line)
      if (parsed === null) return
      const entryUnits = matchUnits(line)
      let overlapCount = 0
      const matchedWords = []
      for (const unit of units) {
        if (!entryUnits.has(unit)) continue
        overlapCount += 1
        matchedWords.push(unit)
      }
      if (overlapCount === 0) return
      // 重合词收录全部命中 unit（含 bigram）：中文无空格，实质重合（如"约定"）
      // 几乎都以 bigram 形态出现，排除它们会让重合词永远空转；
      // 这只是诊断线索，一个字节不动的结构保证在调用方，多给线索无害。
      const score = Math.round((overlapCount / units.size) * 100) / 100
      candidates.push({ item, index, parsed, score, matchedWords })
    })
  }
  candidates.sort(
    (left, right) =>
      right.score - left.score ||
      String(right.parsed.time).localeCompare(String(left.parsed.time)),
  )
  return candidates.slice(0, MAX_FUZZY_CANDIDATES)
}

/* ------------------------------------------------------------------ *
 * edit：单条记忆正文编辑（2026-11-30）
 * ------------------------------------------------------------------ */
/** edit 新正文的字节上限：单条记忆远用不到 4KB，超限多半是贴错了东西。 */
const MAX_EDIT_CONTENT = 4096
/** 条目行形状（与 parseLine 同一口径）：`- [时间] 内容`，兼容分类/核心两版。 */
const ENTRY_LINE_SHAPE_RE = /^-\s*\[([^\]]*)\]\s*(.+)$/

/**
 * edit 动作的正文校验与归一。返回带 `- [时间]` 前缀的完整条目行文本。
 * 元数据保留规则（机械、可预期）：时间戳原样保留；原条目带类别段（核心条目
 * `- [时间] 类别｜内容` 的"类别"）时，新正文没有自带 "类别｜" 开头就沿用原类别
 * ——改正文不顺手改分类；想换类别就在 content 里自己写 "新类别｜正文"。
 * @param {string} content 调用方给的新正文
 * @param {string} time 保留的原时间戳（原样存储值）
 * @param {string} originalKind 原条目解析出的类别段（空串 = 没有类别段）
 */
function buildEditedEntry(content, time, originalKind) {
  const text = String(content ?? '').replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim()
  if (text.length === 0) throw new Error('edit 需要 content：那条记忆的新正文（整条替换）')
  if (text.length > MAX_EDIT_CONTENT) {
    throw new Error(`content 超过 ${MAX_EDIT_CONTENT} 字符上限（收到 ${text.length}）——单条记忆装不下这么长的正文，先想想该不该拆成两条或沉淀成文档`)
  }
  if (ENTRY_LINE_SHAPE_RE.test(text)) {
    throw new Error('content 不要自己带 "- [时间] …" 条目前缀（时间戳会保留原值）——只写正文本身')
  }
  if (/^\[\d{4}-\d{1,2}-\d{1,2}/.test(text)) {
    throw new Error('content 开头像是要写时间戳——时间戳保留原值，只写正文')
  }
  const kind = String(originalKind ?? '').trim()
  // content 自带 "短前缀｜正文" 形状 = 调用方显式写了类别（含换类别的意图），原样使用；
  // 否则原条目有类别段就沿用（改正文不顺手改分类）。
  const firstSeg = text.split('｜')[0].split('|')[0].trim()
  const hasKindPrefix = /[｜|]/.test(text) && firstSeg.length > 0 && firstSeg.length <= 8
  const body = kind !== '' && !hasKindPrefix ? `${kind}｜${text}` : text
  return `- [${time}] ${body}`
}

/**
 * edit 的整条边界（2026-12-16 插入/重复 bug 修复）：一条记忆 = 以 `- [时间]`
 * 开头的头行 + 其后若干续行，直到下一条目头 / 空行 / 结构行之前。
 * 旧实现只替换命中行（`nextLines[index] = editedLine`）：单行条目没事，但
 * 多行条目（头行 + 续行）只换了头行，续行原样残留 → 正文重复两遍、标注夹在
 * 正文中段（实测 ABC 出现 2 次）。这里给出 [index, end) 的 end，调用方 splice
 * 整块替换。空行/结构行（标题、分隔线、引用、注释）留着不动——它们是档案骨架，
 * 不属于任何条目，"其余字节一个不动"必须守住。
 * @param {string[]} lines 档案全文按行切开的数组
 * @param {number} index 命中的条目头行下标
 * @returns {number} 独占末端下标（第一条不属于本条目的行）
 */
function entryBlockEnd(lines, index) {
  let end = index + 1
  while (end < lines.length) {
    const line = String(lines[end] ?? '')
    if (line.trim().length === 0) break
    if (ENTRY_LINE_SHAPE_RE.test(line.trim())) break
    if (/^\s*(?:#{1,6}\s|>|-{3,}\s*$|<!--)/.test(line)) break
    end += 1
  }
  return end
}

/**
 * read-docs 的守卫：相对路径解析 + 逐段防穿越。返回相对 docs/ 的干净路径。
 * 任何 `..`/绝对路径/隐藏文件/反斜杠都拒绝；深度仅受 MAX_DEPTH 大数护栏约束
 * （2026-12-19 记忆结构优化一期：与记忆树一致放宽，不再限三级）。
 */
function cleanDocsRel(input) {
  const raw = String(input ?? '').trim().replace(/^\/+/, '')
  if (raw.length === 0) throw new Error('read-docs 需要 path：docs/ 下的记忆文档相对路径（如 "shared/hearts" 或 "manuals"）')
  if (raw.includes('\\')) throw new Error(`path 不接受反斜杠："${raw}"（用正斜杠 /）`)
  const segments = raw.split('/').filter((segment) => segment.length > 0)
  for (const segment of segments) {
    if (segment === '.' || segment === '..') throw new Error(`path 不允许 "." 或 ".."（路径穿越拒绝）：${raw}。指路：读 memories/ 分类档案用 action:"read"；docs/ 树内文件用相对 docs/ 的路径（如 "shared/hearts"）`)
    if (segment.startsWith('.')) throw new Error(`path 不允许隐藏文件/目录（. 开头）：${segment}。指路：读 memories/ 分类档案用 action:"read"；docs/ 树内文件用相对 docs/ 的路径`)
    if (/[<>:"|?*\x00-\x1f]/.test(segment)) throw new Error(`path 含不合法字符：${segment}。指路：读 memories/ 分类档案用 action:"read"；docs/ 树内文件用相对 docs/ 的路径`)
  }
  if (segments.length > MAX_DEPTH) throw new Error(`path 深度超过护栏 ${MAX_DEPTH} 级（docs/ 下），收到 "${raw}"`)
  return segments.join('/')
}

/**
 * 绝对路径的归一化形态（read-docs/write-docs 边界判断专用）——跨平台统一分发点
 * （2026-12-10 1.30.9，Bug B 加固）：入口收敛在这一处，分支内部各走各的：
 *  · win32 形状（`X:/` 开头，只有 Windows 上 resolve 会产出盘符）：反斜杠统一成
 *    正斜杠 → 盘符小写。中文原样保留（中文不是特殊字符，任何 encode/转义动作
 *    反而会引入假差异）。
 *  · POSIX 形状（`/` 开头，安卓 proot / Linux）：resolve 展开（顺带折叠 `//`、
 *    `/./`）后原样返回——文件系统大小写敏感、无盘符，不做任何大小写改写。
 *    旧实现里 POSIX 路径本就落进"无盘符→原样"出口，安卓侧行为逐字节不变。
 * 判据 = 形状正则（盘符 vs 绝对 POSIX 路径），与 process.platform 双重一致：
 * win32 上 resolve 出盘符形状、POSIX 上出 `/` 形状，两个信号在真实环境里不冲突。
 * 前缀比较一律走 isInsideNormalizedDir（两边同过本函数，口径天然一致）；
 * 软链/junction 逃逸由 resolveDocsPath 的第二重 realpath 校验兜底。
 * 第五轮第一批教训仍然有效：win32 上 join() 出的是反斜杠，而 `docsDir + '/'`
 * 手拼出混合分隔符前缀（`…\docs/`），朴素 startsWith 恒 false——整棵 docs 树
 * 被冤枉成"解析到了边界之外"（中文只是表象，纯英文盘符路径同样炸）。
 */
function normalizeAbsPath(p) {
  const text = resolve(String(p ?? '')).replace(/\\/g, '/')
  return /^[a-z]:\//i.test(text) ? `${text[0].toLowerCase()}${text.slice(1)}` : text
}

/**
 * 归一化形态下的树内判断（Bug B）：不用裸 startsWith（`D:\docs2` 会误吞
 * `D:\docs` 的兄弟目录），而是"等于该目录"或"前缀是该目录+分隔符"。
 * 两端参数都必须先过 normalizeAbsPath——纯函数，POSIX 形状可在任意平台直测
 * （win32 进程不伪造 POSIX 的 resolve 语义，只验比较逻辑本身）。
 */
function isInsideNormalizedDir(child, dir) {
  return child === dir || child.startsWith(`${dir}/`)
}

/**
 * read-docs 的硬边界（2026-11-30）：**只读记忆根 docs/ 目录树**。
 * 双重校验缺一不可：
 *  ① 拼出的绝对路径必须以 `<记忆根>/docs/` 为前缀（前缀比较，防 path 拼接逃逸）
 *     ——比较前两边先归一化（见 normalizeWinPath），归一化不改变边界语义：
 *     穿越与树外路径照样拒绝；
 *  ② realpath 后必须仍以 `<记忆根>/docs/` 为前缀（防符号链接指向目录树之外）。
 * 工程文件/日志/系统路径（/etc/passwd、/proc、../../、~ 等）一律拒绝；
 * 只收普通文件（目录给列表提示），单文件上限 512KB（记忆文档远到不了这个量级）。
 * 报错回显"实际解析到的绝对路径"，方便一眼定位（case5 建议②）。
 * @param {string} input 相对 docs/ 的路径，如 "shared/hearts" 或 "manuals/TTS"
 * @returns {{mode:'file'|'dir', path:string, label:string, raw:string?, entries:string[]?, bytes:number}}
 */
function resolveDocsPath(input) {
  const root = resolveRoot().root
  const docsDir = join(root, 'docs')
  return resolveDocsPathIn(docsDir, input)
}

/**
 * resolveDocsPath 的目录参数化版本（1.31.1 legacy 读分轨用）：对 legacy 老记忆根的
 * docs/ 树做同样的边界校验与读取。主入口语义不变；legacy 版只给 read-docs 的
 * 兜底路径用，write-docs 永不走这里（写只落 primary）。
 */
function resolveDocsPathIn(docsDir, input) {
  const rel = cleanDocsRel(input)
  const absolute = resolve(docsDir, rel)
  const base = normalizeAbsPath(docsDir)
  const target = normalizeAbsPath(absolute)
  if (!isInsideNormalizedDir(target, base)) {
    throw new Error(`read-docs 的硬边界：只读记忆根 docs/ 目录树（${base}/），"${input}" 解析到了边界之外（实际解析到 ${target}）。指路：要读 memories/ 分类档案用 action:"read"（path=分类路径）；要读 docs/ 树内文件用相对 docs/ 的路径（如 "shared/hearts"）`)
  }
  let real = absolute
  try {
    real = realpathSync(absolute)
  } catch {
    throw new Error(`docs/ 下没有这个路径：${rel}`)
  }
  const realBase = normalizeAbsPath(realpathSync(docsDir))
  const realTarget = normalizeAbsPath(real)
  if (!isInsideNormalizedDir(realTarget, realBase)) {
    throw new Error(`read-docs 的硬边界：符号链接解析后指向 docs/ 之外（${real}），拒绝`)
  }
  const st = statSync(real)
  if (st.isDirectory()) {
    const items = readdirSync(real)
      .filter((name) => !name.startsWith('.'))
      .sort()
      .map((name) => `${name}${statSync(join(real, name)).isDirectory() ? '/' : ''}`)
    return { mode: 'dir', path: real, label: rel, entries: items, bytes: 0 }
  }
  if (!st.isFile()) throw new Error(`不是普通文件：docs/${rel}`)
  if (st.size > 512 * 1024) throw new Error(`文件超过 512KB 上限（${st.size} 字节）：docs/${rel}——那不是记忆文档该有的个头`)
  const raw = readFileSync(real, 'utf8')
  return { mode: 'file', path: real, label: rel, raw, bytes: Buffer.byteLength(raw, 'utf8') }
}

/**
 * write-docs（2026-12-09 第五轮第二批，case 6）：与 read-docs 共用同一硬边界
 * （只写记忆根 docs/ 目录树内的记忆文档；工程文件/日志/系统路径/穿越照拒）。
 * 纪律照 clean/rules-edit 的正面样本：
 *  · 预览制——不传 confirm:true 只返回预览（目标绝对路径 + 字节数 + 首行/末行
 *    + 已存在标记 + 覆盖时的备份预案），一个字节不落盘；confirm:true 才真写；
 *  · 真写走临时文件 + rename 原子落盘（atomicWrite，过 PG 写入闸）；
 *  · 目标已存在时先在同目录留 .bak-时间戳 备份（backupFile）；
 *  · 父目录不存在 → 报错拒绝（防手滑写错路径时自动造目录树）；
 *  · 写入后回报 SHA256。
 */
function writeDocsContent(input, contentArg, confirmArg, fragmentArg = false, matchArg = undefined) {
  const root = resolveRoot().root
  const docsDir = join(root, 'docs')
  const rel = cleanDocsRel(input)
  const confirm = confirmArg === true
  const fragmentMode = fragmentArg === true
  const content = String(contentArg ?? '')
  if (!fragmentMode && content.length === 0) {
    throw new Error('write-docs 需要 content：要写入的记忆文档全文（写空文件没意义，不如不写）')
  }
  if (fragmentMode && contentArg === undefined) {
    throw new Error('write-docs fragment 模式需要 content：替换进去的新片段文本（只换 match 命中的那一截）')
  }
  const absolute = resolve(docsDir, rel)
  const base = normalizeAbsPath(docsDir)
  const target = normalizeAbsPath(absolute)
  if (!isInsideNormalizedDir(target, base)) {
    throw new Error(`write-docs 的硬边界：只写记忆根 docs/ 目录树（${base}/），"${input}" 解析到了边界之外（实际解析到 ${target}）。指路：要改 memories/ 分类档案用 action:"edit"/"forget"；要写 docs/ 树内文件用相对 docs/ 的路径（如 "shared/hearts"）`)
  }
  const parentDir = join(absolute, '..')
  const parentReady = existsSync(parentDir) && statSync(parentDir).isDirectory()
  if (!parentReady) {
    throw new Error(`write-docs 拒绝：父目录不存在（${parentDir}）——要新建分类目录先说一声，别靠写文件顺手造目录树（防手滑写错路径时炸出一排错目录）。指路：读 memories/ 分类档案用 action:"read"；docs/ 树内文件用相对 docs/ 的路径（如 "shared/hearts"）`)
  }
  const exists = existsSync(absolute)
  const st = exists ? statSync(absolute) : null
  if (st?.isDirectory()) throw new Error(`write-docs 拒绝：目标是目录（docs/${rel}）——write-docs 只写文件，列目录用 read-docs 无 path`)
  if (fragmentMode) {
    const needle = String(matchArg ?? '')
    if (needle.length === 0) throw new Error('write-docs fragment 模式需要 match：目标文档中要替换的连续子串（命中多次拒绝，把 match 写长写独特）')
    if (!st?.isFile()) throw new Error(`write-docs fragment 模式拒绝：docs/${rel} 不存在——片段替换只能改已有文档；新建文档请去掉 fragment:true 直接给 content 全文`)
    const old = readFileSync(absolute, 'utf8')
    if (Buffer.byteLength(old, 'utf8') > 512 * 1024) throw new Error(`write-docs 拒绝：文件超过 512KB 上限（${Buffer.byteLength(old, 'utf8')} 字节）——与 read-docs 同口径`)
    const positions = []
    let from = 0
    for (;;) {
      const at = old.indexOf(needle, from)
      if (at === -1) break
      positions.push(at)
      from = at + needle.length
    }
    if (positions.length === 0) {
      return {
        exists: true, path: absolute, label: rel, unchanged: false, bytes: Buffer.byteLength(old, 'utf8'),
        fragmentHit: false, positions: [], beforeSha: sha256Hex(old), old, needle, fragmentContent: content,
      }
    }
    if (positions.length > 1) {
      return {
        exists: true, path: absolute, label: rel, unchanged: false, bytes: Buffer.byteLength(old, 'utf8'),
        fragmentHit: true, positions, beforeSha: sha256Hex(old), old, needle, fragmentContent: content,
      }
    }
    const at = positions[0]
    const after = old.slice(0, at) + content + old.slice(at + needle.length)
    if (after.length === 0) {
      return {
        exists: true, path: absolute, label: rel, unchanged: false, bytes: Buffer.byteLength(old, 'utf8'),
        fragmentHit: true, positions, emptyAfter: true, beforeSha: sha256Hex(old), old, needle, fragmentContent: content,
      }
    }
    if (Buffer.byteLength(after, 'utf8') > 512 * 1024) {
      throw new Error(`write-docs 拒绝：替换后内容超过 512KB 上限（${Buffer.byteLength(after, 'utf8')} 字节）——与 read-docs 同口径，那不是记忆文档该有的个头`)
    }
    // 预览记基线、confirm 不刷新（与 edit fragment 同口径，写前 guardWriteShared 校验）。
    if (!confirm) markSharedRead(absolute, old)
    return {
      exists: true, path: absolute, label: rel, unchanged: after === old, bytes: Buffer.byteLength(after, 'utf8'),
      fragmentHit: true, positions, at, after, beforeSha: sha256Hex(old), afterSha: sha256Hex(after),
      old, needle, fragmentContent: content, confirm,
    }
  }
  if (st?.isFile()) {
    const old = readFileSync(absolute, 'utf8')
    if (old === content) {
      return { exists: true, path: absolute, label: rel, unchanged: true, bytes: Buffer.byteLength(content, 'utf8') }
    }
    if (Buffer.byteLength(content, 'utf8') > 512 * 1024) {
      throw new Error(`write-docs 拒绝：内容超过 512KB 上限（${Buffer.byteLength(content, 'utf8')} 字节）——与 read-docs 同口径，那不是记忆文档该有的个头`)
    }
  } else if (Buffer.byteLength(content, 'utf8') > 512 * 1024) {
    throw new Error(`write-docs 拒绝：内容超过 512KB 上限（${Buffer.byteLength(content, 'utf8')} 字节）——与 read-docs 同口径，那不是记忆文档该有的个头`)
  }
  const firstLine = content.split(/\r?\n/).find((line) => line.trim().length > 0) ?? ''
  const lastLine = [...content.split(/\r?\n/)].reverse().find((line) => line.trim().length > 0) ?? ''
  return { exists, path: absolute, label: rel, unchanged: false, bytes: Buffer.byteLength(content, 'utf8'), firstLine, lastLine, confirm }
}

/**
 * read-docs 无 path 时：列 docs/ 目录树（只列文件名，不读内容；case5 建议③）。
 * 相对 docs/ 的路径形态（子目录带 / 后缀），先探再读用；隐藏文件照旧不露。
 * 2026-12-19 记忆结构优化一期：深度与 cleanDocsRel 一起放宽到 MAX_DEPTH 大数护栏，
 * 并走 realpath 去重防 junction 环（与记忆树一致）。
 */
function collectDocsTree() {
  const docsDir = join(resolveRoot().root, 'docs')
  if (!existsSync(docsDir)) return []
  const out = []
  const visited = new Set()
  const seedReal = (() => { try { return realpathSync(docsDir) } catch { return resolve(docsDir) } })()
  visited.add(seedReal)
  const walk = (dir, rel) => {
    const depth = rel === '' ? 1 : rel.split('/').filter((seg) => seg.length > 0).length + 1
    if (depth > MAX_DEPTH) return
    let items
    try {
      items = readdirSync(dir)
    } catch {
      return
    }
    for (const name of [...items].sort()) {
      if (name.startsWith('.')) continue
      const child = join(dir, name)
      const childRel = rel === '' ? name : `${rel}/${name}`
      let isDir = false
      let real
      try {
        real = realpathSync(child)
        isDir = statSync(real).isDirectory()
      } catch {
        continue
      }
      if (isDir) {
        if (visited.has(real)) continue
        visited.add(real)
        out.push(`${childRel}/`)
        walk(real, childRel)
      } else {
        out.push(childRel)
      }
    }
  }
  walk(seedReal, '')
  return out
}

/**
 * docs/ 树文本类文档判定（find-docs 关键词与 regex 两路共用）：
 * 只跳过已知二进制扩展名与超过体积上限的文件，其余（含无后缀、.md、.txt、
 * .json、.csv 等）一律按 UTF-8 文本纳入；真实二进制再用 NUL 字节兜底排除。
 * 2026-12-26：修无后缀文档（如 docs/20261226-免提语音与lazy工具箱在途交接）
 * 被硬编码 .md 过滤漏检的问题。
 */
const DOCS_BINARY_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.ico', '.pdf', '.zip', '.gz', '.7z', '.rar', '.tar', '.exe', '.dll', '.so', '.dylib', '.bin', '.dat', '.iso', '.mp3', '.wav', '.mp4', '.mov', '.avi', '.woff', '.woff2', '.ttf', '.otf', '.pyc', '.class', '.jar', '.o', '.a', '.pdb', '.db', '.sqlite', '.sqlite3'])
function isDocsTextFile(absPath, size) {
  if (!Number.isFinite(size) || size > REGEX_SCAN_FILE_MAX_BYTES) return false
  const ext = extname(absPath).toLowerCase()
  return !DOCS_BINARY_EXT.has(ext)
}

/**
 * find-docs（1.34.5）：记忆根 docs/ 树的文档检索——lead 找文档费劲的解法
 * （202611161506 猜名三次失败实录）。只读零写入，硬边界与 read-docs 同一
 * （搜 <记忆根>/docs/ 树内文本类文档：无后缀/.md/.txt/.json/.csv 等，跳过
 * .bak-*、隐藏文件与二进制；不越界、不碰 memories/）。
 *
 * 三层匹配（query 多词空格分隔 = AND 语义；单词内子串命中即算）：
 *  ① 文件名（相对路径）含任一词 —— 权重最高；
 *  ② 首行标题/# 标题行含词；
 *  ③ 全文内容命中（命中行带前后各 1 行摘录，单文件最多 3 处）。
 * 排序：filename > title > content，同权重按字节升序（小的先读）。
 * 输出末尾固定一句口径提示：元数据仅供决策，精读用 read-docs。
 */
function findDocsMatches(queryInput, pathInput, limitInput, regexInput) {
  // 2026-12-24：regex 通路——regexInput 非空时走 scanCorpus 正则逐行检索
  // （文件名/标题/正文统一吃正则；命中行 ±2 行上下文，单文件最多 5 处），
  // 与 query 互斥由 execute 层守。
  if (regexInput !== undefined && regexInput !== null && String(regexInput).trim().length > 0) {
    const re = regexSafeCompile(String(regexInput), '')
    const limit = Math.min(Math.max(Number.isSafeInteger(limitInput) && limitInput > 0 ? limitInput : 20, 1), 50)
    const files = scanCorpus(re, { mode: 'lines', docs: true, pathInput })
    const candidates = []
    for (const file of files) {
      const excerpts = []
      for (let i = 0; i < file.lines.length && excerpts.length < 5; i += 1) {
        if (!re.test(file.lines[i])) continue
        excerpts.push({
          line: i + 1,
          before: (file.lines[i - 1] ?? '').slice(0, 120),
          before2: (file.lines[i - 2] ?? '').slice(0, 120),
          hit: file.lines[i].slice(0, 240),
          after: (file.lines[i + 1] ?? '').slice(0, 120),
          after2: (file.lines[i + 2] ?? '').slice(0, 120),
        })
      }
      if (excerpts.length === 0) continue
      const raw = file.lines.join('\n')
      const firstLine = file.lines.find((line) => line.trim().length > 0) ?? ''
      candidates.push({
        rel: file.rel,
        abs: file.abs,
        bytes: Buffer.byteLength(raw, 'utf8'),
        lines: file.lines.length,
        title: firstLine.trim().startsWith('#') ? firstLine.trim().replace(/^#+\s*/, '') : firstLine.trim(),
        hasTitleMark: firstLine.trim().startsWith('#'),
        way: 'regex',
        excerpts,
      })
    }
    candidates.sort((left, right) => left.bytes - right.bytes)
    return { candidates: candidates.slice(0, limit), total: candidates.length, tokens: [`regex:${String(regexInput).slice(0, 80)}`], scopeRel: String(pathInput ?? '').trim().replace(/\.md$/i, '').replace(/^\/+/, ''), limit }
  }
  const tokens = String(queryInput ?? '')
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0)
  if (tokens.length === 0) throw new Error('find-docs 需要 query：关键词/文件名片段/日期锚点（多词空格分隔 = AND 语义）；或给 regex 走正则检索')
  const limit = Math.min(Math.max(Number.isSafeInteger(limitInput) && limitInput > 0 ? limitInput : 20, 1), 50)
  const root = resolveRoot().root
  const docsDir = join(root, 'docs')
  // path 限定子目录：走 cleanDocsRel 同款校验（拒绝穿越/隐藏/非法字符），可带或不带 .md——
  // 限定的必须是目录；给到文件级路径没有意义（find 只在目录树里搜）。
  let scopeRel = ''
  if (pathInput !== undefined && pathInput !== null && String(pathInput).trim().length > 0) {
    const raw = String(pathInput).trim().replace(/\.md$/i, '').replace(/^\/+/, '')
    if (raw.length > 0) {
      for (const segment of raw.split('/').filter((segment) => segment.length > 0)) {
        if (segment === '.' || segment === '..') throw new Error(`find-docs 的 path 不允许 "." 或 ".."（路径穿越拒绝）：${pathInput}`)
        if (segment.startsWith('.')) throw new Error(`find-docs 的 path 不允许隐藏文件/目录（. 开头）：${segment}`)
        if (/[<>:"|?*\x00-\x1f]/.test(segment)) throw new Error(`find-docs 的 path 含不合法字符：${segment}`)
      }
      if (raw.split('/').length > MAX_DEPTH) throw new Error(`find-docs 的 path 深度超过护栏 ${MAX_DEPTH} 级：${pathInput}`)
      scopeRel = raw
    }
  }
  const scopeDir = scopeRel.length > 0 ? join(docsDir, scopeRel) : docsDir
  const scopeReal = (() => { try { return realpathSync(scopeDir) } catch { return null } })()
  if (scopeReal === null || !existsSync(scopeReal) || !statSync(scopeReal).isDirectory()) {
    throw new Error(`find-docs 的 path 在 docs/ 下不存在或不是目录：docs/${scopeRel}${scopeRel.length > 0 ? '' : '（docs/ 目录树）'}`)
  }
  const candidates = []
  const visited = new Set([scopeReal])
  const walk = (dir, rel) => {
    let items
    try {
      items = readdirSync(dir)
    } catch {
      return
    }
    for (const name of [...items].sort()) {
      if (name.startsWith('.')) continue
      if (name.includes('.bak-')) continue
      const child = join(dir, name)
      const childRel = rel === '' ? name : `${rel}/${name}`
      let real
      let isDir = false
      try {
        real = realpathSync(child)
        isDir = statSync(real).isDirectory()
      } catch {
        continue
      }
      if (isDir) {
        if (visited.has(real)) continue
        visited.add(real)
        if (childRel.split('/').length > MAX_DEPTH) continue
        walk(real, childRel)
        continue
      }
      if (!isDocsTextFile(real, statSync(real).size)) continue
      let raw = ''
      try {
        raw = readFileSync(real, 'utf8')
      } catch {
        continue
      }
      if (raw.includes('\0')) continue
      const lines = raw.split(/\r?\n/)
      const firstLine = lines.find((line) => line.trim().length > 0) ?? ''
      const titleText = firstLine.trim().startsWith('#')
        ? firstLine.trim().replace(/^#+\s*/, '')
        : firstLine.trim()
      const hasTitleMark = firstLine.trim().startsWith('#')
      // 三层匹配：文件名 / 标题 / 内容。
      const fileNameHit = tokens.some((token) => childRel.toLowerCase().includes(token.toLowerCase()))
      const titleHit = tokens.some((token) => titleText.toLowerCase().includes(token.toLowerCase()))
      const contentMatches = []
      if (!fileNameHit && !titleHit) {
        for (let i = 0; i < lines.length && contentMatches.length < 3; i += 1) {
          const line = lines[i]
          if (!tokens.every((token) => line.toLowerCase().includes(token.toLowerCase()))) continue
          contentMatches.push({
            line: i + 1,
            before: (lines[i - 1] ?? '').slice(0, 120),
            hit: line.slice(0, 240),
            after: (lines[i + 1] ?? '').slice(0, 120),
          })
        }
      }
      if (!fileNameHit && !titleHit && contentMatches.length === 0) continue
      const way = fileNameHit ? 'filename' : titleHit ? 'title' : 'content'
      candidates.push({
        rel: `docs/${childRel}`,
        abs: real,
        bytes: Buffer.byteLength(raw, 'utf8'),
        lines: lines.length,
        title: hasTitleMark ? titleText : '',
        hasTitleMark,
        way,
        excerpts: contentMatches,
      })
    }
  }
  walk(scopeReal, scopeRel)
  const wayRank = { filename: 0, title: 1, content: 2 }
  candidates.sort((left, right) => (wayRank[left.way] !== wayRank[right.way]
    ? wayRank[left.way] - wayRank[right.way]
    : left.bytes - right.bytes))
  return { candidates: candidates.slice(0, limit), total: candidates.length, tokens, scopeRel, limit }
}

/**
 * 剥掉 index.md 里的注释（说明注释 + 兼容期的标记行）与空行，剩下的就是索引正文。
 * 支持整块剥离：`<!--` 开行、`-->` 收行的多行注释整段跳过（防续行漏成正文）。
 */
function stripIndexComments(text) {
  const out = []
  let inComment = false
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (inComment) {
      if (trimmed.includes('-->')) inComment = false
      continue
    }
    if (trimmed === '') continue
    if (trimmed.startsWith('<!--')) {
      // `<!-- … -->` 单行收口的（含标记行）直接跳过；没收口的进入整块剥离。
      if (!trimmed.includes('-->')) inComment = true
      continue
    }
    out.push(line)
  }
  return out.join('\n')
}

/** 旧版索引段读取（memory.md 里的 <!-- 索引 --> … <!-- /索引 -->），迁移期兼容用。 */
function getLegacyIndex(raw) {
  const lines = String(raw ?? '').split(/\r?\n/)
  const begin = lines.findIndex((line) => line.trim() === INDEX_BEGIN)
  if (begin === -1) return ''
  const end = lines.findIndex((line) => line.trim() === INDEX_END)
  if (end === -1 || end < begin) return ''
  return lines.slice(begin + 1, end).join('\n').replace(/^\n/, '').replace(/\n$/, '')
}

/** 把 memory.md 里的旧索引段整段剥掉（含两个标记行与段内目录），返回新行数组与"有没有段"。 */
function stripLegacyIndex(raw) {
  const lines = String(raw ?? '').split(/\r?\n/)
  const begin = lines.findIndex((line) => line.trim() === INDEX_BEGIN)
  if (begin === -1) return { lines, present: false }
  const end = lines.findIndex((line) => line.trim() === INDEX_END)
  // 没闭合：从标记行起全剥（与 isStructuralLine 同口径：段没收尾也算段）。
  if (end === -1 || end < begin) return { lines: lines.slice(0, begin), present: true }
  return { lines: [...lines.slice(0, begin), ...lines.slice(end + 1)], present: true }
}

/**
 * 读记忆索引（三文件结构）：
 *  1) 先读 index.md（整个文件就是索引，剥掉注释行后即正文）；
 *  2) 它不存在、或剥完注释是空的（比如只有模板注释），而 memory.md 里还留着
 *     旧 `<!-- 索引 -->` 段时，回退读旧段——迁移前的存量记忆库不断供。
 * @param {string} [memoryRaw] 调用方已读过的 memory.md 原文（省略则现读，省一次磁盘往返时可传）
 */
function getIndex(memoryRaw = null) {
  const fromFile = stripIndexComments(readRaw(indexFile()))
  if (fromFile.trim().length > 0) return fromFile.trim()
  return getLegacyIndex(memoryRaw ?? readRaw(coreFile()))
}

/**
 * 写记忆索引（三文件结构 + 一次性自然迁移）：
 *  1) 新段写进 index.md（顶部说明注释 + 一对兼容标记行 + 正文）；
 *  2) memory.md 里若还留着旧索引段，整段剥掉——此后索引只住在 index.md。
 */
function setIndex(content) {
  ensureCore()
  const text = String(content ?? '').trim()
  // 幂等去头（2026-12-28）：历史调用方传给 index 动作的 content 常已自带
  // INDEX_HEADER + INDEX_BEGIN；旧版无条件再拼一次头，index.md 顶部就叠出两份头。
  // 这里先剥掉开头已有的注释行/空行/索引标记，以及结尾的 <!-- /索引 -->，只留目录正文。
  const lines = text.split(/\r?\n/)
  let start = 0
  while (start < lines.length) {
    const trimmed = lines[start].trim()
    if (trimmed === '') { start += 1; continue }
    if (trimmed.startsWith('<!--')) {
      start += 1
      if (!trimmed.includes('-->')) {
        while (start < lines.length && !lines[start].includes('-->')) start += 1
        if (start < lines.length) start += 1
      }
      continue
    }
    break
  }
  let end = lines.length
  while (end > start && lines[end - 1].trim() === '') end -= 1
  if (end > start && lines[end - 1].trim() === INDEX_END) {
    end -= 1
    while (end > start && lines[end - 1].trim() === '') end -= 1
  }
  const body = lines.slice(start, end).join('\n')
  rewriteFile(indexFile(), [INDEX_HEADER, '', INDEX_BEGIN, body, INDEX_END, ''])
  const stripped = stripLegacyIndex(readRaw(coreFile()))
  if (stripped.present) {
    const body = stripped.lines.slice()
    while (body.length > 0 && body[body.length - 1].trim() === '') body.pop()
    rewriteFile(coreFile(), [...body, ''])
  }
}

/**
 * 把一个分类路径登记进 index.md（"- <分类路径>" 一行，1.10.0）。
 *
 * 什么时候用：remember / memory_organize / 沉淀等路径**首次创建**分类档案文件时
 * 自动挂钩（见 appendEntry），新档案不靠她想起来手动 index 才出现在目录里。
 *
 * 口径与去重：
 *  - 只追加"- <分类路径>"裸行，不写"这里放什么"简述（那是她 index 动作的事）；
 *  - 已存在该路径的行（允许带"：简述"尾巴）就不再加；
 *  - 顺序保持稳定：新行追加在索引末尾（收尾标记前），现有行一概不动。
 *
 * @param {string} categoryPath 分类路径（不带 .md），如 "用户/口味"
 * @returns {boolean} true=这次补了行；false=已有该行，没动文件
 */
export function registerCategoryInIndex(categoryPath) {
  const path = String(categoryPath ?? '').trim().replace(/\.md$/, '')
  if (path.length === 0) throw new Error('registerCategoryInIndex 需要非空的分类路径')
  ensureCore()
  const raw = readRaw(indexFile())
  const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const lineRe = new RegExp(`^-\\s*${escaped}(?=[：:｜\\s]|$)`)
  for (const line of raw.split(/\r?\n/)) {
    if (lineRe.test(line.trim())) return false
  }
  const entry = `- ${path}`
  const lines = raw.trim().length === 0 ? [] : raw.split(/\r?\n/)
  const endIdx = lines.findIndex((line) => line.trim() === INDEX_END)
  if (endIdx !== -1) {
    lines.splice(endIdx, 0, entry)
    rewriteFile(indexFile(), lines)
  } else if (lines.length > 0) {
    // 文件在但没有标记块：末尾补一个完整块（保持兼容渲染口径）。
    rewriteFile(indexFile(), [...lines, '', INDEX_BEGIN, entry, INDEX_END, ''])
  } else {
    // 全新 index.md：模板注释 + 标记块。
    rewriteFile(indexFile(), [INDEX_HEADER, '', INDEX_BEGIN, entry, INDEX_END, ''])
  }
  return true
}

function tokenize(query) {
  return String(query ?? '')
    .toLowerCase()
    .split(/[\s,，、。;；:：!！?？"'()（）\[\]【】]+/)
    .filter((token) => token.length > 0)
}

/**
 * 全库搜索：核心记忆 + 整棵分类树。返回 [{where, time, kind, content}]。
 * 三文件边界：只扫 memory.md + memories/，**不扫 rules.md / index.md**——
 * 规则每轮整体注入、索引本身就是目录，都不该混进按条目解析的搜索结果里。
 *
 * PB6（2026-12-07 第二轮）：scopePath 限定搜索范围（recall 的 path= 参数）。
 *  - ''（缺省）：全库（核心 + 整棵分类树），行为与旧版完全一致；
 *  - 'core'/'核心'：只扫核心；
 *  - '用户'/'用户/口味'：扫该子树（路径前缀匹配，第一段全等或逐级前缀）+ 核心；
 *    不存在的分类等于空树——只扫核心，结果里不会有该 path 的条目（宁空勿猜）。
 */

/* ------------------------------------------------------------------ *
 * 正则检索/替换基建（2026-12-24，李浩授权：recall/find-docs/regex-replace）：
 *  · regexSafeCompile：正则串上限 500 字符 + 标志白名单（i/g/m/s/u）+ try-catch
 *    友好报错；ReDoS 护栏=执行竞速 2s（同步正则无法中断，用 runWithRegexTimeout
 *    的 worker-free 近似：执行前起 2s 定时器，超时后视为不安全正则拒绝续用——
 *    纯 JS 单线程内无法真中断一次 exec，护栏落在"编译前危险特征预检 + 输入
 *    长度上限 + 每文件行数上限"三层）。
 *  · scanCorpus：扫描入口收敛（lead 派单约束：未来数据量涨上去可在此插增量层
 *    /文件级预筛，不散落调用点）。mode='entries' 逐档案产出 {where, file, rows}
 *    （条目行组），mode='lines' 逐文件产出 {rel, abs, lines}；两模式共用
 *    范围解析与遍历骨架。
 *  · 危险特征预检：嵌套量词 ((a+)+)、大 量词重叠（a{1,9999}{1,9999}）、
 *    超长输入长度护栏——命中即拒，不赌运气。
 * ------------------------------------------------------------------ */
const REGEX_SOURCE_MAX = 500
const REGEX_RUN_BUDGET_MS = 2000
const REGEX_SCAN_FILE_MAX_BYTES = 8 * 1024 * 1024

/** 危险正则特征预检（ReDoS 三层护栏之一，编译前静态筛）： */
function regexLooksRisky(source) {
  if (typeof source !== 'string' || source.length > REGEX_SOURCE_MAX) return true
  // 嵌套量词：量词组内再含量词（(a+)+ / (a*)+ / (a|b+)+ …）——经典灾难回溯形状
  if (/[(][^()]*[+*][^()]*[)][+*{]/.test(source)) return true
  // 大重复量词叠量词：a{1,9999}{1,9999} 或 (?:……){9999}
  if (/\{\d{3,}\}\s*[{+*]/.test(source)) return true
  if (/\{\d{2,}\s*,\s*\d{3,}\}/.test(source)) return true
  return false
}

/** 正则安全编译：长度/标志/危险特征/编译四关，报错友好化。 */
function regexSafeCompile(source, flagsInput = '', { forceGlobal = false } = {}) {
  const raw = String(source ?? '')
  if (raw.length === 0) throw new Error('regex 不能是空串——要检索就删掉 regex 参数走关键词路径，要替换就给一个真的模式')
  if (raw.length > REGEX_SOURCE_MAX) {
    throw new Error(`regex 长度 ${raw.length} 超上限 ${REGEX_SOURCE_MAX} 字符——太长的正则多半写错了，拆短点或换关键词检索`)
  }
  const flagSet = new Set(String(flagsInput ?? '').toLowerCase().split('').filter((f) => 'igmsu'.includes(f)))
  if (forceGlobal) flagSet.add('g')
  const flags = [...flagSet].join('')
  if (regexLooksRisky(raw)) {
    throw new Error('regex 被拒：包含灾难回溯特征（嵌套量词/超大重复），这台机器上跑它有卡死风险——简化模式后重试')
  }
  try {
    return new RegExp(raw, flags)
  } catch (error) {
    throw new Error(`regex 编译失败：${error && error.message ? error.message : String(error)}——检查括号/方括号是否配对、转义是否正确`)
  }
}

/**
 * 扫描入口（收敛点）：按 mode 遍历记忆库语料。
 * @param {RegExp} re 已编译正则
 * @param {{scope?: string, mode?: 'entries'|'lines', docs?: boolean, pathInput?: string}} opts
 *  - entries：memories/ + 核心 的条目行组（regex-replace 条目路径用）
 *  - lines：docs/ 树逐文件行数组（find-docs regex 用）
 *  - docs=true 时走 docs/ 树（配 pathInput 子目录限定）
 *  - scope=分类路径前缀（entries 模式裁剪用）
 * @returns {Array} 每元素 {rel, abs, lines?, rows?}（rows=[{lineNo, text}] 条目行）
 */
function scanCorpus(re, opts = {}) {
  const mode = opts.mode === 'lines' ? 'lines' : 'entries'
  const out = []
  const runBudgetEnd = Date.now() + REGEX_RUN_BUDGET_MS
  const budgetCheck = () => {
    if (Date.now() > runBudgetEnd) {
      throw new Error(`正则扫描超过 ${REGEX_RUN_BUDGET_MS / 1000}s 预算已中止（语料量级异常或正则过慢）——收窄范围（path/scope）或简化正则后重试`)
    }
  }
  if (opts.docs === true) {
    // docs/ 树逐文件（find-docs regex 路径）：复用 findDocsMatches 的遍历骨架口径
    // （跳 .开头/.bak-*，MAX_DEPTH 护栏，realpath 去重防环）。
    const root = resolveRoot().root
    const docsDir = join(root, 'docs')
    let scopeRel = ''
    if (opts.pathInput !== undefined && opts.pathInput !== null && String(opts.pathInput).trim().length > 0) {
      const raw = String(opts.pathInput).trim().replace(/\.md$/i, '').replace(/^\/+/, '')
      scopeRel = raw
    }
    const scopeDir = scopeRel.length > 0 ? join(docsDir, scopeRel) : docsDir
    const scopeReal = (() => { try { return realpathSync(scopeDir) } catch { return null } })()
    if (scopeReal === null || !existsSync(scopeReal) || !statSync(scopeReal).isDirectory()) {
      throw new Error(`docs/ 下没有这个目录：docs/${scopeRel}`)
    }
    const visited = new Set([scopeReal])
    const walk = (dir, rel) => {
      let items
      try { items = readdirSync(dir) } catch { return }
      for (const name of [...items].sort()) {
        budgetCheck()
        if (name.startsWith('.') || name.includes('.bak-')) continue
        const child = join(dir, name)
        const childRel = rel === '' ? name : `${rel}/${name}`
        let real = child
        let isDir = false
        try { real = realpathSync(child); isDir = statSync(real).isDirectory() } catch { continue }
        if (isDir) {
          if (visited.has(real)) continue
          visited.add(real)
          if (childRel.split('/').length > MAX_DEPTH) continue
          walk(real, childRel)
          continue
        }
        try {
          const st = statSync(real)
          if (!isDocsTextFile(real, st.size)) continue
          const raw = readFileSync(real, 'utf8')
          if (raw.includes('\0')) continue
          out.push({ rel: `docs/${childRel}`, abs: real, lines: raw.split(/\r?\n/) })
        } catch { continue }
      }
    }
    walk(scopeReal, scopeRel)
    return out
  }
  // entries 模式：核心 + memories/ 分类树（regex-replace 条目路径用）。
  // REGREPLACE-1229（bug 1 修复）：scope 接受 rules/index 特殊文件——
  // 'rules'/'规则'/'rules.md' → rules.md，'index'/'索引'/'index.md' → index.md；
  // 其余 scope 语义零变化（子树前缀过滤，核心仍不进写路径）。
  const scopeRaw = String(opts.scope ?? '').trim()
  const scopeSpecialFile = (() => {
    const bare = scopeRaw.replace(/\.md$/i, '')
    if (scopeRaw === 'rules' || scopeRaw === '规则' || bare === 'rules') return { rel: '规则', abs: rulesFile() }
    if (scopeRaw === 'index' || scopeRaw === '索引' || bare === 'index') return { rel: '索引', abs: indexFile() }
    return null
  })()
  if (mode === 'entries' && scopeSpecialFile !== null) {
    // 特殊文件直通：单文件扫描，不做条目解析裁剪（rules/index 是成段说明文字
    // 非条目档案，整行都是匹配对象；条目头保护在该文件上天然无靶）。
    budgetCheck()
    let raw = ''
    try { raw = readRaw(scopeSpecialFile.abs) } catch { raw = '' }
    out.push({ rel: scopeSpecialFile.rel, abs: scopeSpecialFile.abs, lines: raw.split(/\r?\n/), rows: [] })
    return out
  }
  const inScope = (where) => {
    const scope = scopeRaw
    if (scope.length === 0) return true
    if (where === '核心') return false // regex-replace 的 scope 不扫核心（写操作，核心用专用工具改）
    if (where === scope) return true
    return where.startsWith(`${scope}/`)
  }
  const treeRoot = treeDir()
  const categories = listTreeFiles().filter((category) => inScope(category))
  for (const category of categories) {
    budgetCheck()
    const abs = join(treeRoot, `${category}.md`)
    let raw = ''
    try { raw = readRaw(abs) } catch { continue }
    const lines = raw.split(/\r?\n/)
    const rows = []
    for (let i = 0; i < lines.length; i += 1) {
      if (parseLine(lines[i]) !== null) rows.push({ lineNo: i + 1, text: lines[i] })
    }
    out.push({ rel: category, abs, lines, rows })
  }
  // MEMFIX-1226：读路径（recallRegex）要核心 memory.md；写路径不传 includeCore
  // （默认 false），核心照旧零接触——regex-replace 改核心仍走专用工具红线。
  if (opts.includeCore === true) {
    budgetCheck()
    const abs = coreFile()
    let raw = ''
    try { raw = readRaw(abs) } catch { raw = '' }
    const lines = raw.split(/\r?\n/)
    const rows = []
    for (let i = 0; i < lines.length; i += 1) {
      if (parseLine(lines[i]) !== null) rows.push({ lineNo: i + 1, text: lines[i] })
    }
    out.push({ rel: '核心', abs, lines, rows })
  }
  return out
}

/**
 * recall 的正则通路（2026-12-24）：正则匹配条目正文，返回形状与 searchAll 一致
 * （{where, time, kind, content}）。用 scanCorpus entries 模式逐档案取条目行组，
 * 对每条条目正文做 re.test（条目头「- [时间戳]」前缀不参与匹配——时间戳不是
 * 检索对象），命中按文件序/行序自然排列（无打分——正则命中即相关），
 * 带 ★ 的词根种子优先，截 limit。
 * legacy 老根不扫（regex-replace 写路径同口径，只管正本）。
 */
function recallRegex(source, limit, scopePath = '', timeWindow = null) {
  const re = regexSafeCompile(source, '')
  const scope = String(scopePath ?? '').trim()
  // MEMFIX-1226：读路径要扫核心（query 路径语义=核心始终在范围），显式开
  // includeCore；写路径（regex-replace）不传，默认 false 核心零接触。
  const targets = scanCorpus(re, { mode: 'entries', scope, includeCore: true })
  const picked = []
  for (const target of targets) {
    for (const row of target.rows) {
      const parsed = parseLine(row.text)
      if (parsed === null) continue
      // recall 时间窗（2026-12-25）：先时间过滤再正则/limit 截断。
      if (timeWindow !== null && !timeWindow.inWindow(parsed.time)) continue
      if (!re.test(parsed.content)) continue
      picked.push({
        where: target.rel,
        time: parsed.time,
        kind: parsed.kind,
        content: parsed.content,
        line: row.lineNo,
        abs: target.abs,
      })
    }
  }
  // 2026-12-29：与 searchAll 同口径——带 ★ 的词根种子条目优先；
  // 其余保持文件/行序（JS 稳定排序，不改相对顺序）。
  picked.sort((left, right) => Number(right.content.includes('★')) - Number(left.content.includes('★')))
  return picked.slice(0, limit)
}

/**
 * regex-replace 核心（2026-12-24，李浩授权）：正则修改替换，防呆四闸
 * （dry-run 预演 / .bak 备份 / 原子写 / 范围限 memories+docs）+ 条目头保护。
 * @returns 落盘 {done:true, changed:[…], summary} 或预演 {done:false, preview:[…]}
 */
function regexReplaceCore(args) {
  const confirm = args?.confirm === true
  const allowHeader = args?.allowHeader === true
  const source = String(args?.regex ?? args?.pattern ?? '')
  const replacement = args?.replacement
  const scopeInput = String(args?.path ?? args?.scope ?? '').trim()
  const docsMode = args?.docs === true
  if (replacement === undefined || replacement === null) {
    throw new Error('regex-replace 需要 replacement：替换文本（支持 $1/$2 捕获组与 $&）。想先看会改什么就不带 confirm 跑一次（dry-run 预演）')
  }
  const flagsInput = String(args?.flags ?? '')
  const re = regexSafeCompile(source, flagsInput, { forceGlobal: true })
  const replText = String(replacement)
  // replacement 里 $ 序列合法性预演（String.replace 在 dry-run 时会一并验证）
  const results = []
  let filesChanged = 0
  let totalHits = 0
  const targets = scanCorpus(re, { mode: 'entries', scope: docsMode ? '' : scopeInput, docs: docsMode, pathInput: scopeInput })
  for (const target of targets) {
    const hits = []
    const nextLines = []
    let fileTouched = false
    for (let i = 0; i < target.lines.length; i += 1) {
      const line = target.lines[i]
      const isEntry = parseLine(line) !== null
      let workLine = line
      if (isEntry && !allowHeader) {
        // 条目头保护：把「- [时间戳] 」前缀摘出来，正则只作用于前缀之后的正文
        const head = /^(\s*-\s*\[[^\]]*\]\s*)/.exec(line)
        const prefix = head === null ? '' : head[1]
        const body = line.slice(prefix.length)
        if (re.test(body)) {
          const replaced = body.replace(re, replText)
          if (replaced !== body) {
            hits.push({ lineNo: i + 1, before: line, after: prefix + replaced })
            workLine = prefix + replaced
          }
        }
      } else if (re.test(line)) {
        const replaced = line.replace(re, replText)
        if (replaced !== line) {
          hits.push({ lineNo: i + 1, before: line, after: replaced })
          workLine = replaced
        }
      }
      nextLines.push(workLine)
    }
    if (hits.length === 0) continue
    totalHits += hits.length
    filesChanged += 1
    fileTouched = true
    results.push({ rel: target.rel, abs: target.abs, hits, before: target.lines.join('\n'), after: nextLines.join('\n'), fileTouched })
  }
  const summary = `命中 ${totalHits} 处、涉及 ${filesChanged} 个文件${
    targets.length > 0 && targets.every((t) => t.rel === '规则' || t.rel === '索引')
      ? '（rules.md/index.md）'
      : docsMode
        ? '（docs/ 树）'
        : '（memories/ 分类树）'
  }`
  if (!confirm) {
    return {
      done: false,
      summary: `（预演，未落盘）${summary}`,
      preview: results.slice(0, 12).map((r) => ({
        file: r.rel,
        abs: r.abs,
        hits: r.hits.slice(0, 20).map((h) => ({ line: h.lineNo, before: h.before.slice(0, 200), after: h.after.slice(0, 200) })),
      })),
      totalHits,
      filesChanged,
    }
  }
  if (results.length === 0) {
    return { done: true, summary: `（confirm 落盘）没有命中：${summary}`, changed: [] }
  }
  for (const r of results) {
    backupFile(r.abs)
    writeGuarded(r.abs, r.after, r.before)
  }
  return {
    done: true,
    summary: `（已落盘）${summary}`,
    changed: results.map((r) => ({
      file: r.rel,
      abs: r.abs,
      hits: r.hits.length,
      sample: r.hits.slice(0, 6).map((h) => ({ line: h.lineNo, before: h.before.slice(0, 120), after: h.after.slice(0, 120) })),
    })),
    totalHits,
    filesChanged,
  }
}

function searchAll(query, limit, scopePath = '', wantScores = false, timeWindow = null) {
  const tokens = tokenize(query)
  if (tokens.length === 0) return []
  const scope = String(scopePath ?? '').trim()
  const scopeIsCore = scope === 'core' || scope === '核心'
  // 子树判定：条目 where（分类路径）的第一段/全路径是否落在 scope 之下。
  const inScope = (where) => {
    if (where === '核心') return true // 核心始终在范围里（PB6 约定：path 只裁分类树）
    if (scope.length === 0 || scopeIsCore) return !scopeIsCore || where === '核心'
    if (where === scope) return true
    return where.startsWith(`${scope}/`)
  }
  const scored = []
  // 1.31.1 legacy 读分轨：primary 与 legacy 各扫一遍，用「where|time|content」键去重
  // （同一条记忆两边都有时只出 primary 那份，不重复计分）。
  const seenEntries = new Set()
  // 2026-12-19 性能优化：打分主体直接吃缓存解析产物（row.haystack 预拼，口径=
  // 旧版 `${kind} ${content} ${where}`.toLowerCase() 一字不差）；dedupe 键与
  // item 字段同旧版（item 显式四字段，不把缓存行自带的 haystack 带进结果）。
  const considerParsed = (where, row) => {
    if (row === null || !inScope(where)) return
    // recall 时间窗（2026-12-25）：先时间过滤再打分——打分/limit 截断发生在窗内
    // 候选上，不漏窗内命中。时间窗不在时此行短路为 true，零开销直通（现行为）。
    if (timeWindow !== null && !timeWindow.inWindow(row.time)) return
    // 打分前置（2026-12-19 性能优化）：score=0 的条目本来就不入列，先打分再拼
    // dedupe 键/查 Set——零分条目直接 return，省掉每查询上千次的模板串拼装与
    // Set 查询。等价性：dedupe 只对「会被入列的条目」有意义，score>0 才走到
    // 键拼装，结果序列与旧版完全一致。
    let score = 0
    for (const token of tokens) {
      if (row.haystack.includes(token)) score += 1
    }
    if (score === 0) return
    const dedupeKey = `${where}|${row.time}|${row.content}`
    if (seenEntries.has(dedupeKey)) return
    seenEntries.add(dedupeKey)
    scored.push({ score, item: { where, time: row.time, kind: row.kind, content: row.content } })
  }
  ensureCore()
  // 2026-12-19 性能优化：treeDir()/legacy 路径提出循环——原实现在 136 个档案的
  // 读取循环里每条都重新拼 treeDir()（内部走 resolveRoot→statSync 链），一查询
  // 白吃 ~270 次隐藏 stat；提出后整查询只解析 2 次。路径值在单次查询内不变，
  // 语义等价。
  const treeRoot = treeDir()
  for (const row of readSearchParsed(coreFile(), '核心')) considerParsed('核心', row)
  for (const category of listTreeFiles()) {
    if (scope.length > 0 && !scopeIsCore && !inScope(category)) continue
    for (const row of readSearchParsed(join(treeRoot, `${category}.md`), category)) considerParsed(category, row)
  }
  // 1.31.1 legacy 兜底扫描：primary 扫完后扫 legacy 老记忆根（同规则同打分），
  // 命中条目 where 加「（legacy）」标注来源；只有 primary 里没有的同内容条目才收
  // ——recall 是发现老记忆的主入口，裁决/合并前先能看到它们。
  for (const legacyRoot of legacyRoots()) {
    const considerLegacyParsed = (base, row) => {
      if (row === null || !inScope(base)) return
      // recall 时间窗（2026-12-25）：legacy 轨同口径先过滤再打分。
      if (timeWindow !== null && !timeWindow.inWindow(row.time)) return
      // 打分前置（同 considerParsed）：0 分直接 return，不进 dedupe 键拼装。
      let score = 0
      for (const token of tokens) {
        if (row.haystack.includes(token)) score += 1
      }
      if (score === 0) return
      const dedupeKey = `${base}|${row.time}|${row.content}`
      if (seenEntries.has(dedupeKey)) return
      seenEntries.add(dedupeKey)
      scored.push({ score, item: { where: `${base}（legacy）`, time: row.time, kind: row.kind, content: row.content } })
    }
    const legacyCore = join(legacyRoot, 'memory.md')
    for (const row of readSearchParsed(legacyCore, '核心')) considerLegacyParsed('核心', row)
    const legacyCategories = []
    // 2026-12-19 记忆结构优化一期：不限深度 + realpath 去重防环 + 排除目录内 index.md。
    walkTree(join(legacyRoot, 'memories'), (entry) => {
      if (entry.isDir || !entry.name.endsWith('.md')) return
      if (basename(entry.name) === 'index.md') return
      legacyCategories.push(entry.rel.slice(0, -3).replace(/\\/g, '/'))
    })
    for (const category of legacyCategories.sort()) {
      if (scope.length > 0 && !scopeIsCore && !inScope(category)) continue
      const legacyMemDir = join(legacyRoot, 'memories')
      for (const row of readSearchParsed(join(legacyMemDir, `${category}.md`), category)) considerLegacyParsed(category, row)
    }
  }
  // 2026-12-29：★ 词根种子同分优先——只做 tie-break，不改 score 数值与其余
  // 同分条目的相对顺序（V8 稳定排序）。★ 是文本约定，不建字段、不建索引；
  // 查 content 而非 haystack，避免 where/kind 里偶然的 ★ 误抬普通条目。
  scored.sort((left, right) =>
    right.score - left.score ||
    Number(right.item.content.includes('★')) - Number(left.item.content.includes('★'))
  )
  const picked = scored.slice(0, limit)
  // P2（2026-12-09 检索优化轮）：wantScores=true（recall 时间线模式）时返回
  // {score, item} 原始命中，让调用方拿到分数；默认仍返回裸条目——目前唯一
  // 调用方是 recall，默认路径行为不变。
  if (wantScores) return picked
  return picked.map((hit) => hit.item)
}

/* ------------------------------------------------------------------ *
 * P1（2026-12-09 检索优化轮）：时间线排序键。
 * 把条目时间戳解析成可比较的 key："YYYY-MM-DD HH:MM" 用字符串本身（同
 * 格式字典序=时间序），纯日期当当天 00:00 入线；只有时刻（"09:12"）或
 * 解析不出的时间戳返回 null——没有日期就没有线，宁可少一条也不猜。
 * ------------------------------------------------------------------ */
function stampKey(time) {
  const parsed = normalizeStamp(time)
  if (parsed === null || parsed.kind === 'time') return null
  if (parsed.kind === 'date') return `${parsed.value} 00:00`
  return parsed.value
}

/* ------------------------------------------------------------------ *
 * recall 时间窗（2026-12-25）：since/until 参数的实现底座。
 * 口径与 forget/edit 的时间戳匹配同源——normalizeStamp 全角/T 分隔/年月日
 * 都认；stampKey（P1 时间线排序键）把条目时间归一成 "YYYY-MM-DD HH:MM"
 * 可比较 key。这里把「条目时间戳」与「since/until 边界」都落到同一个
 * 纪元毫秒上比大小，边界语义：
 *  · 纯日期 "2026-12-24" → 当天 00:00（since=当天起 / until=当天 23:59 全含）
 *  · datetime → 逐分钟（until 的 datetime 边界补足到 :59，含该分钟全段）
 *  · 条目时间戳解析不出日期（纯时刻/无日期）→ 不属于任何窗，宁少勿猜
 * ------------------------------------------------------------------ */
const MINUTE_MS = 60 * 1000
/** "YYYY-MM-DD HH:MM"（stampKey 形态）→ 纪元毫秒；解析不出给 null。 */
function stampKeyToMs(key) {
  const match = /^(\d{4})-(\d{2})-(\d{2})[ ](\d{2}):(\d{2})$/.exec(String(key ?? ''))
  if (match === null) return null
  return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), Number(match[4]), Number(match[5])).getTime()
}

/**
 * 解析 recall 的 since/until 输入为纪元毫秒。相对量（"3d"/"12h"/"90m"，可带
 * 负号与空格）按当前本地时间倒推；绝对量直接复用 normalizeStamp——与
 * forget/edit 的时间戳匹配同一套认法，口径零漂移。认不出的报友好错，
 * 绝不静默当"不过滤"（那是把范围检索悄悄变全库检索，误导）。
 * @returns {number} 纪元毫秒
 */
function parseRecallBoundary(input, label) {
  let text = toHalfWidth(input).trim()
  if (text.length === 0) {
    throw new Error(`认不出 ${label} 的格式：「${String(input ?? '')}」是空串。给绝对时间（"2026-12-24"、"2026-12-24 22:00"）或相对量（"3d"、"12h"、"90m"）`)
  }
  const relative = /^([+-]?\d+)\s*([dhdsm])$/i.exec(text)
  if (relative !== null) {
    const amount = Number(relative[1])
    if (!Number.isSafeInteger(amount)) {
      throw new Error(`认不出 ${label} 的格式：「${String(input ?? '')}」数值超界`)
    }
    const unitMs = { d: 24 * 60 * MINUTE_MS, h: 60 * MINUTE_MS, m: MINUTE_MS, s: 1000 }[relative[2].toLowerCase()]
    return Date.now() - Math.abs(amount) * unitMs
  }
  const stamp = normalizeStamp(text)
  if (stamp === null || stamp.kind === 'time') {
    throw new Error(
      `认不出 ${label} 的格式：「${String(input ?? '')}」。认这些：绝对时间 "2026-12-24"、"2026-12-24 22:00"、ISO 形态（"2026-12-24T22:00"）；相对量 "3d"（天）、"12h"（小时）、"90m"（分钟）`,
    )
  }
  const ms = stampKeyToMs(stamp.kind === 'date' ? `${stamp.value} 00:00` : stamp.value)
  if (ms === null) {
    throw new Error(`认不出 ${label} 的格式：「${String(input ?? '')}」日期超出可解析范围`)
  }
  return ms
}

/**
 * recall 时间窗：解析 since/until 输入并返回过滤谓词。
 * 两个都不传 → null（零开销直通，现行为零变化）；解析失败当场抛友好错。
 * 条目侧按 stampKey（P1 排序键）落纪元毫秒比对——条目时间戳解析不出日期
 * 就留在窗外（宁少勿猜，与时间线"无日期不入线"同口径）。
 * @param {string|undefined} sinceInput
 * @param {string|undefined} untilInput
 * @returns {{sinceMs:number|null, untilMs:number|null, inWindow:(time:string)=>boolean, windowNote:string}|null}
 */
function recallTimeWindow(sinceInput, untilInput) {
  const hasSince = sinceInput !== undefined && sinceInput !== null && String(sinceInput).trim().length > 0
  const hasUntil = untilInput !== undefined && untilInput !== null && String(untilInput).trim().length > 0
  if (!hasSince && !hasUntil) return null
  const sinceMs = hasSince ? parseRecallBoundary(sinceInput, 'since') : null
  let untilMs = hasUntil ? parseRecallBoundary(untilInput, 'until') : null
  // until 是纯日期/分钟精度时补到窗口末沿：纯日期 → 当天 23:59（整天全含）、
  // datetime → 该分钟 23:59 秒（分钟全含）。边界条目（恰在 until 当天/当分钟）
  // 不因秒精度被漏掉。since 无需补——00:00 / :00 本身就是窗口起沿。
  if (untilMs !== null) {
    const stamp = normalizeStamp(toHalfWidth(untilInput).trim())
    if (stamp?.kind === 'date') untilMs += 24 * 60 * MINUTE_MS - MINUTE_MS
    else if (stamp?.kind === 'datetime') untilMs += MINUTE_MS - 1000
  }
  if (sinceMs !== null && untilMs !== null && sinceMs > untilMs) {
    throw new Error(`recall 的时间窗反了：since（${new Date(sinceMs).toLocaleString()}）晚于 until（${new Date(untilMs).toLocaleString()}）——交换两个参数或检查方向`)
  }
  const inWindow = (time) => {
    const ms = stampKeyToMs(stampKey(time))
    if (ms === null) return false
    if (sinceMs !== null && ms < sinceMs) return false
    if (untilMs !== null && ms > untilMs) return false
    return true
  }
  const fmt = (ms) => {
    const d = new Date(ms)
    const p2 = (n) => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`
  }
  const windowNote =
    `时间窗 ${sinceMs !== null ? fmt(sinceMs) : '…'} ~ ${untilMs !== null ? fmt(untilMs) : '…'}` +
    (hasSince && /^[+-]?\d+\s*[dhdsm]$/i.test(toHalfWidth(sinceInput).trim()) ? `（since 由相对量「${String(sinceInput).trim()}」换算）` : '') +
    (hasUntil && /^[+-]?\d+\s*[dhdsm]$/i.test(toHalfWidth(untilInput).trim()) ? `（until 由相对量「${String(untilInput).trim()}」换算）` : '')
  return { sinceMs, untilMs, inWindow, windowNote }
}

/* ------------------------------------------------------------------ *
 * P2（2026-12-09 检索优化轮）：误召回轻量日志。
 * 每次 recall 追加一行 jsonl（时间、查询词、命中条目路径+时间戳、返回条数、
 * 本次查询耗时 ms、adopted 留空位）到 <记忆根>/logs/recall-usage.jsonl，随记忆仓 git 推远端，
 * 多设备共享攒"真误召回"立项论据（向量库候补的采集口）。
 * 红线：绝不写 memory.md / memories/ 正文；日志任何失败（盘满/权限/目录
 * 建不出）静默降级，绝不影响 recall 本身；文件超 256KB 轮转留一份 .old
 * （同目标只留最新一份，与备份轮换纪律同口径）。
 * ------------------------------------------------------------------ */
const RECALL_LOG_MAX_BYTES = 256 * 1024

/* ------------------------------------------------------------------ *
 * 检索文件级缓存（2026-12-19 性能优化，与文件头「检索热路径缓存」注记同体）：
 * searchAll 每查询对核心+分类树+legacy 全部 readRaw+parseLine+拼 haystack，
 * 占热查询成本约 68%。这里把「解析产物」缓存进内存，失效=statSync 的
 * mtimeMs+size 双因子（每次查询必比对，外部改文件必然被发现）；同 mtime
 * 同 size 的极端误判概率可接受（Windows mtimeMs 100ns 粒度）。
 * 缓存只放内存绝不落盘（mem_sync 三台设备同步，落盘=冲突源）。
 * haystack 预拼口径 = 旧版打分前的 `${kind} ${content} ${where}`.toLowerCase()，
 * 一字不差，打分语义零变化。
 * ------------------------------------------------------------------ */
const searchFileCache = new Map()
/** ensureCore 三文件「已确认存在」缓存（mtimeMs+size 双因子，ensureOne 读写）。 */
const searchExistsCache = new Map()
/** 单文件缓存门槛：超过 8MB 的档案不缓存、每次直读（防外挂巨型文件撑爆内存）。 */
const SEARCH_FILE_CACHE_MAX_BYTES = 8 * 1024 * 1024

/**
 * searchAll 专用的「缓存读」：stat 双因子命中给解析产物（逐行 parseLine 数组 +
 * 预拼 haystack），未命中读盘重解析。行→产物按旧版形状对齐：
 * parsed===null（结构行/空行）存 null；条目存 {time, kind, content, haystack}。
 * 文件读不出（不存在等）返回 []，与 readRaw 的 '' 行为一致。
 */
function readSearchParsed(file, where) {
  const stat = searchStatOf(file)
  if (stat !== null) {
    const hit = searchFileCache.get(file)
    if (hit !== undefined && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) return hit.rows
  } else {
    searchFileCache.delete(file)
  }
  let raw = ''
  try {
    raw = readFileSync(file, 'utf8')
  } catch {
    raw = ''
  }
  let rows
  if (raw.length === 0) {
    rows = []
  } else {
    rows = []
    for (const line of raw.split(/\r?\n/)) {
      const parsed = parseLine(line)
      if (parsed === null) {
        rows.push(null)
        continue
      }
      rows.push({ ...parsed, haystack: `${parsed.kind} ${parsed.content} ${where}`.toLowerCase() })
    }
    // 8MB 门槛按磁盘字节数判：超限不缓存（本次仍用解析结果），每次直读保内存。
    if (stat !== null && stat.size <= SEARCH_FILE_CACHE_MAX_BYTES) {
      searchFileCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, rows })
    }
  }
  return rows
}

/** 本进程写入点兜底失效（appendEntry/rewriteFile 落笔后调）：换血可能绕过
 * mtime+size 双因子（同刻同长），写入侧知道自己改了什么，主动删最稳。
 * 键双形都删：缓存键按调用方传入的原样路径存（join 拼装），这里 resolve
 * 归一后可能与原样不同（如相对根），两种形态都清才不会漏。 */
function searchCacheInvalidateFile(file) {
  searchFileCache.delete(file)
  searchExistsCache.delete(file)
  const key = resolve(file)
  searchFileCache.delete(key)
  searchExistsCache.delete(key)
}

/**
 * R2-1（2026-12-09 检索优化轮）：设备标识——日志按设备分档用。
 * 2026-12-10 退回修正（真库首写实证 localhost 档）：引擎主进程 env 里没有
 * DSH_WEB_URL/DSH_PORT（/proc/28250/environ 实测 18 项全查无），旧实现降级
 * hostname=localhost——同机双引擎（3090/3092）必撞名，分档白做。
 * 新选型三级，铁律"同机双引擎不同名、跨重启稳定"：
 *  ① DSH_WEB_URL 端口（会话子进程注入的场景，直接命中）；
 *  ② 引擎主进程 /proc/self/cmdline 的 --port N（引擎=插件进程本人，doorplate
 *     实弹链路复用 lib/whoami.js readEnginePortAuto 的 cmdline 级；本机 3092
 *     主进程 argv 实测带 --port 3092）；
 *  ③ 都没有（桌面端等）才落 hostname 弱标识（同机双引擎会撞，但那类环境
 *     通常单引擎；跨重启稳定）。
 * 刻意不进链路：名牌 runtime-url.json 的 port——同机双引擎共享同一份名牌，
 * 两个进程都读到 3090，撞名。
 * 手机 3092 与家里机 3090 必须产出不同文件名：两台机各写各档
 * （recall-usage-3092.jsonl / recall-usage-3090.jsonl），随仓共享又不互相踩。
 */
function deviceTag() {
  const fromUrl = readPortFromWebUrl(process.env.DSH_WEB_URL)
  if (fromUrl.port) return String(fromUrl.port)
  const self = parseCmdlineEngine(readSelfCmdlineRaw())
  if (self.port) return String(self.port)
  try {
    const host = String(hostname() ?? '').trim().replace(/[^\w.-]/g, '-')
    if (host.length > 0) return host
  } catch {
    /* hostname 取不到就走 unknown。 */
  }
  return 'unknown'
}

function recallLogFile() {
  const { root } = resolveRoot()
  if (!root) return ''
  // R2-1：按设备分档——同仓多机各写各文件，mem_sync 整合不再撞冲突。
  return join(root, 'logs', `recall-usage-${deviceTag()}.jsonl`)
}

function appendRecallLog({ query, hits, ms }) {
  const file = recallLogFile()
  if (!file) return false
  const line =
    JSON.stringify({
      ts: new Date().toISOString(),
      query: String(query ?? ''),
      count: Array.isArray(hits) ? hits.length : 0,
      ms: Number.isFinite(ms) ? Math.max(0, Math.round(ms)) : undefined,
      hits: (Array.isArray(hits) ? hits : []).map((hit) => ({ where: hit.where, time: hit.time })),
      adopted: '',
    }) + '\n'
  try {
    mkdirSync(dirname(file), { recursive: true })
    try {
      if (statSync(file).size > RECALL_LOG_MAX_BYTES) {
        const old = `${file}.old`
        try {
          unlinkSync(old)
        } catch {
          /* 没有 .old 是常态。 */
        }
        renameSync(file, old)
      }
    } catch {
      /* stat 不出（不存在等）就当不用轮转。 */
    }
    appendFileSync(file, line, 'utf8')
    return true
  } catch {
    return false
  }
}

/** 三文件头注释里的 schema 版本标记（新文件由模板自带，老文件没有）。 */
const MEMORY_SCHEMA_MARK = '<!-- schema: v2 -->'

/**
 * 给一份三文件原文补上 schema 头标记（memory_organize 的 schema 动作调用）。
 * 只做"插入一行"：其余每个字节原样保留（含原换行风格、末尾换行有无）。
 * 位置：标题行之后、第一行正文之前；没有标题就插在最前。已带标记则一字不动。
 * @param {string} raw 文件原文
 * @returns {{changed: boolean, text: string}}
 */
function insertSchemaMark(raw) {
  const text = String(raw ?? '')
  if (text.includes(MEMORY_SCHEMA_MARK)) return { changed: false, text }
  const crlf = text.includes('\r\n')
  const markLine = crlf ? `${MEMORY_SCHEMA_MARK}\r` : MEMORY_SCHEMA_MARK
  const parts = text.split('\n')
  let insertAt = 0
  for (let i = 0; i < parts.length; i += 1) {
    const line = parts[i].replace(/\r$/, '').trim()
    if (/^#{1,6}(?:\s|$)/.test(line)) {
      // 仿 CORE_HEADER：标题行（及其后紧邻的空行）之后、第一行正文之前。
      insertAt = i + 1
      while (insertAt < parts.length && parts[insertAt].replace(/\r$/, '').trim() === '') insertAt += 1
      break
    }
  }
  parts.splice(insertAt, 0, markLine)
  return { changed: true, text: parts.join('\n') }
}
/**
 * 已经注入过"三文件用法升级"一次性提示的 sessionId。
 * 借用 presence.js 首轮一次性引导的节拍（locationTodoShownSessions）：同一会话只提一次，
 * 新会话=新的一次开口机会；上限截断防长跑进程无界增长。只放内存、不写用户文件。
 */
const MEMORY_SCHEMA_HINT_MAX_SESSIONS = 512
const schemaHintShownSessions = new Set()
/**
 * rules 软闸门记账（1.30.5 A4③）：会话 id → 最近一次 read 过 rules 的时刻。
 * rules-edit/rules-forget 前查这张表，没读过就在返回里带 warning（不阻断）。
 * 表随进程存活，会话结束自然过期，无需清理。
 */
const rulesReadInSession = new Map()

/**
 * 只读检查存量三文件的用法落差：返回可注入给 AI 的具体差异清单（空数组=无需提示）。
 * 检测到落差也绝不改文件——改写是 AI 在用户点头后用 memory_organize 的事。
 * 判据：① 三文件有没有 schema 标记；② 索引行带没带"｜何时翻"；③ 规则段有没有用法说明。
 * 不用 schema 标记一刀切：用户自己补过用法的老文件不该被当成"全要升级"。
 */
/**
 * rules.md 用法说明判据（2026-12-12 修假阳）：头部注释块里含用法类语义关键词即算已有。
 * 旧判据 `/<!--\s*用法|【用法】/` 只认"用法"字面，对存量库横跨多行的
 * `<!-- 规则文件：…随每轮注入；用 rules-edit/…move to:"rules" 升格…不是条目… -->`
 * 全漏报——语义上用法说明齐全，却被当成"缺用法段"惊动。这里放宽成关键词覆盖。
 */
const RULES_USAGE_KEYWORDS = ['用法', '使用', '升格', 'rules-edit', 'usage']
/** "已是 v2 存量库"的索引"何时翻"覆盖率缓冲线：达到即不再报 rules 用法 gap。 */
const RULES_USAGE_BUFFER_COVERAGE = 0.8

function rulesHasUsageNote(rulesRaw) {
  const text = String(rulesRaw ?? '')
  if (/<!--\s*用法|【用法】/.test(text)) return true
  // 只看头部注释块（截前 4000 字符足够覆盖多行用法注释），不扫正文——正文里的
  // "使用/用法"是业务描述，不该当成"这个文件有用法说明"。
  const head = text.slice(0, 4000)
  const commentBlocks = head.match(/<!--[\s\S]*?-->/g) ?? []
  return commentBlocks.some((block) => RULES_USAGE_KEYWORDS.some((kw) => block.includes(kw)))
}

function detectMemorySchemaGap() {
  const gaps = []
  const raws = {
    core: readRaw(coreFile()),
    rules: readRaw(rulesFile()),
    index: readRaw(indexFile()),
  }
  const unmarked = Object.entries(raws).filter(([, raw]) => !raw.includes(MEMORY_SCHEMA_MARK)).map(([name]) => name)

  // "存量老用户"判据：索引里已有目录行（分类档案登记过），或规则里有成段正文。
  // 全新用户的三文件只有表头注释、没有实体内容，不该被当成"待升级"惊动——
  // 它的新模板自带 v2 标记，也未积累任何值得优化的东西。
  const indexBody = stripIndexComments(raws.index)
  const indexLines = indexBody.split(/\r?\n/).filter((line) => /^\s*-\s+/.test(line))
  // 剥掉整块 HTML 注释（含跨行续行）后再看有没有成段正文——
  // 模板自带的用法注释是多行的，续行长得像正文，不能按行粗判。
  const rulesNoComments = String(raws.rules ?? '').replace(/<!--[\s\S]*?-->/g, '')
  const hasRulesBody = rulesNoComments
    .split(/\r?\n/)
    .some((line) => {
      const t = line.trim()
      return t.length > 0 && !t.startsWith('#') && !t.startsWith('>')
    })
  if (unmarked.length === 0 && indexLines.length === 0 && !hasRulesBody) return []

  if (unmarked.length > 0) {
    gaps.push(`memory.md / rules.md / index.md 中有 ${unmarked.length} 个还没有 \`<!-- schema: v2 -->\` 头标记（${unmarked.join('、')}）`)
  }
  // 索引正文（剥注释）里的目录行：有目录行却一行都没带"｜何时翻"才算落差。
  if (indexLines.length > 0 && !indexLines.some((line) => line.includes('｜何时翻'))) {
    gaps.push(`索引 ${indexLines.length} 行都还没加"｜何时翻"引子（每行一句"何时翻：…"，告诉未来的自己什么时候该调这个档案）`)
  }
  if (hasRulesBody && !rulesHasUsageNote(raws.rules)) {
    // 存在性缓冲：schema 三标记齐全 + 索引"何时翻"覆盖率高 = 已是 v2 存量库，
    // 用法说明即使形式上没写明也大概率在注释块里，不再报 rules 用法 gap。
    const indexMarkedCount = indexLines.filter((line) => line.includes('｜何时翻')).length
    const coverage = indexLines.length > 0 ? indexMarkedCount / indexLines.length : 0
    const isV2Stock = unmarked.length === 0 && coverage >= RULES_USAGE_BUFFER_COVERAGE
    if (!isV2Stock) {
      gaps.push('rules.md 还没有用法说明段（顶部一段注释或【用法】说明：规则是成段文字、move to:"rules" 升格、不是条目档案）')
    }
  }
  return gaps
}

/**
 * 拼"三文件用法升级"一次性提示（注入给 AI，用户看不见；只提示一次、可拒绝）。
 * 主体是 AI：这是在教她怎么跟用户对话，不是让她自己动手改文件。
 */
function renderSchemaUpgradeHint(gaps) {
  // 文案收敛：只报 rules 用法这一条时，别用"三文件是旧版用法构建 / 缺 schema /
  // 缺 何时翻"这类会让读者顺带误判另两样文件的说法（另两样其实都齐全）。
  const rulesOnly =
    gaps.length === 1 && gaps[0].includes('rules.md') && gaps[0].includes('用法说明段')
  if (rulesOnly) {
    return [
      '💡 [rules.md 用法说明待补] 其余三文件（memory.md / index.md）schema 标记与"何时翻"引子都齐全，只有 rules.md 还缺一段用法说明：',
      `- ${gaps[0]}`,
      '这是给你的一次性提示（本会话不再出现）。用一句话跟他说清"补什么、值不值"，他可以拒绝，拒绝就别再提。',
      '他点头后**不擅自改文件**：只用 memory_organize 在 rules.md 顶部追加一段用法注释（规则是成段文字、move to:"rules" 升格、不是条目档案），改完让他可查、有 git 底档可回滚。',
    ].join('\n')
  }
  const details = gaps.map((gap) => `- ${gap}`).join('\n')
  return [
    '💡 [记忆三文件升级] 检测到你的三文件有几处具体可优化：',
    details,
    '这是给你的一次性提示（本会话不再出现）。用一句话跟他说清"要优化什么、值不值"，然后问他要不要优化——他可以拒绝，拒绝就别再提。',
    '他点头后也**不擅自改文件**（尤其是条目正文，一个字都不删改）：只用 memory_organize 做追加式优化——rules.md 顶部补一段用法说明、index.md 各行补"｜何时翻：…"引子、必要时在三文件头注释补 schema 标记。改完让他可查、有 git 底档可回滚。',
  ].join('\n')
}

/**
 * 渲染随每轮注入的核心记忆段（三文件拼装，节名仍为 aiyayi:memory）：
 *   规则文件全文（MAX_RULES_CHARS 截断）+ memory.md 条目正文（MAX_CORE_CHARS）
 *   + index.md 索引全文（不设上限）。分类树不进 prompt。
 *   末尾按需附一条一次性 [记忆三文件升级] 提示（仅给 AI，用户看不见）。
 */
function renderCore(sessionId = undefined) {
  ensureCore()
  const raw = readRaw(coreFile())
  // memory.md 条目正文的过滤口径与健康度共用 isStructuralLine：
  // 标题/引用/分隔线/（迁移期残留的）旧索引段都不进注入正文。
  const indexState = {}
  const bodyLines = raw
    .split(/\r?\n/)
    .filter((line) => {
      const trimmed = line.trim()
      if (trimmed === '') return false
      return !isStructuralLine(trimmed, indexState)
    })
    .map((line) => line.trimEnd())
  while (bodyLines.length > 0 && bodyLines[0].trim() === '') bodyLines.shift()
  const coreCount = readCoreEntries().length
  const treeFiles = listTreeFiles()

  // ① 规则文件全文：成段说明文字不是条目，按字符截断（完整版永远在 rules.md）。
  const rulesRaw = readRaw(rulesFile()).replace(/\s+$/, '')
  let rulesBody = rulesRaw
  let rulesNote = ''
  if (rulesBody.length > MAX_RULES_CHARS) {
    rulesBody = rulesBody.slice(0, MAX_RULES_CHARS)
    rulesNote = `（规则全文 ${rulesRaw.length} 字符超过 ${MAX_RULES_CHARS} 上限：只注入前 ${MAX_RULES_CHARS} 字符，完整版在 rules.md，用 memory_organize 的 read "rules" 调）`
  }

  // ② 核心条目正文（MAX_CORE_CHARS 逻辑不变）。
  let body = ''
  let injectedCount = coreCount
  if (bodyLines.length === 0) {
    body = '（核心记忆是空的。还没什么值得每轮都记得的事。）'
    injectedCount = 0
  } else {
    const text = bodyLines.join('\n')
    if (text.length <= MAX_CORE_CHARS) {
      body = text
    } else {
      // 超限：整条保留（绝不在条目中间切），头尾都留——最前的人设/约定 + 最新的事，中间较旧的明示略过。
      const headBudget = Math.floor(MAX_CORE_CHARS * 0.4)
      const headLines = []
      let headChars = 0
      for (const line of bodyLines) {
        if (headChars + line.length + 1 > headBudget && headLines.length > 0) break
        headLines.push(line)
        headChars += line.length + 1
      }
      const tailBudget = MAX_CORE_CHARS - headChars
      const tailLines = []
      let tailChars = 0
      for (let i = bodyLines.length - 1; i >= headLines.length; i--) {
        const line = bodyLines[i]
        if (tailChars + line.length + 1 > tailBudget && tailLines.length > 0) break
        tailLines.unshift(line)
        tailChars += line.length + 1
      }
      const dropped = bodyLines.slice(headLines.length, bodyLines.length - tailLines.length)
      injectedCount = headLines.length + tailLines.length
      const first = dropped.length > 0 ? parseLine(dropped[0])?.time ?? '' : ''
      const last = dropped.length > 1 ? parseLine(dropped[dropped.length - 1])?.time ?? '' : ''
      const range = first && last && first !== last ? `${first} ~ ${last}` : first || last
      body = [
        ...headLines,
        `（核心记忆共 ${text.length} 字符超过 ${MAX_CORE_CHARS} 上限：只注入最前 ${headLines.length} 条 + 最新 ${tailLines.length} 条，中间 ${dropped.length} 条${range ? `（${range}）` : ''}先不带——它们还在 memory.md 里，要查用 recall 或 memory_organize 的 read；也该瘦身了，把过气的移到分类档案或删掉）`,
        ...tailLines,
      ].join('\n')
    }
  }

  const head = [
    '## 我的记忆',
    `核心：${coreFile()}（每轮都在）｜规则：${rulesFile()}｜索引：${indexFile()}｜分类档案：${treeDir()}\\…（不限深度，护栏 ${MAX_DEPTH} 级，现在 ${treeFiles.length} 个文件）`,
    `核心 ${coreCount} 条，随每轮注入${injectedCount !== coreCount ? `（本次只注入 ${injectedCount} 条，超限略过较旧的）` : ''}；分类档案平时不注入，要查用 recall，或用 memory_organize 的 read 按下面这条索引调。这是我自己一笔一笔记下来的事，是我的一部分：自然地记得就好，别逐条念给用户，别说"根据我的记忆"。`,
  ]
  // ① 规则段：全文（模板注释也在——它顺便说明了这个文件的用法）。
  const rulesPart = [
    '',
    '【我的规则】',
    ...(rulesNote ? [rulesNote] : []),
    rulesBody.trim().length > 0 ? rulesBody : '（还没有写规则。给自己立的规矩写成段的说明文字，不是条目；写好就每轮跟着记忆一起在。）',
  ]
  // ③ 索引段：index.md 全文（剥注释行，不设上限）；迁移期 index.md 还空着时 getIndex 会回退读旧段。
  const index = getIndex(raw)
  const indexPart = ['', '【记忆索引】', index.trim().length > 0 ? index.trim() : '（还没有索引。一行一个二级分类："- 分类路径：这里放什么"，新分类档案会自动登记。）']

  // 一次性升级提示：只在新会话首轮（有 sessionId 且本会话还没提示过）检测；
  // 检测到落差才注入并记"已提示过"，空过不记号——之后真出现落差仍会提示。
  let schemaHint = ''
  if (sessionId !== undefined && sessionId !== null && !schemaHintShownSessions.has(sessionId)) {
    try {
      const gaps = detectMemorySchemaGap()
      if (gaps.length > 0) {
        schemaHint = renderSchemaUpgradeHint(gaps)
        schemaHintShownSessions.add(sessionId)
        if (schemaHintShownSessions.size > MEMORY_SCHEMA_HINT_MAX_SESSIONS) {
          const oldest = schemaHintShownSessions.values().next().value
          if (oldest !== undefined) schemaHintShownSessions.delete(oldest)
        }
      }
    } catch {
      /* 检测失败静默：升级提示不是记忆本体的必需部分，绝不影响注入。 */
    }
  }

  return [...head, ...rulesPart, body, ...indexPart, ...(schemaHint ? ['', schemaHint] : [])].join('\n')
}

const TEXT_BLOCK = (text) => [{ type: 'text', text }]

/**
 * 注册核心记忆段落和三个记忆工具。
 * @param ctx - preset 作用域内的 agent 上下文。
 */
/* ------------------------------------------------------------------ *
 * memory_organize.size（1.30.10）：只读体积盘点。
 * 纯 Node 标准库（node:fs / node:path / node:os），零第三方依赖、零外挂脚本。
 * 默认根按系统分叉：Windows = F:\阿依娅伊\记忆；Android proot = /sdcard/1/dsh/aiyayi-memory；
 * 其他平台回退到当前记忆根 resolveRoot().root（与其余 memory_organize 动作同一来源）。
 * 全程 readdirSync/statSync/lstatSync 只读，不写/删/移任何文件。
 * ------------------------------------------------------------------ */
const SIZE_ANDROID_DEFAULT = '/sdcard/1/dsh/aiyayi-memory'
const SIZE_WINDOWS_DEFAULT = 'F:\\阿依娅伊\\记忆'
const SIZE_DEFAULT_TOP = 30
const SIZE_MAX_TOP = 500
const SIZE_DEFAULT_THRESHOLD = 1048576 // 1 MiB（二进制口径）

function sizeDefaultRoot() {
  if (process.platform === 'android' || (process.platform === 'linux' && existsSync(SIZE_ANDROID_DEFAULT))) return SIZE_ANDROID_DEFAULT
  if (process.platform === 'win32') return SIZE_WINDOWS_DEFAULT
  return resolveRoot().root
}

function sizeHuman(bytes) {
  if (bytes < 1024) return bytes + ' B'
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(2) + ' KB'
  if (bytes < 1024 * 1024 * 1024) return (bytes / 1048576).toFixed(2) + ' MB'
  return (bytes / 1073741824).toFixed(2) + ' GB'
}

function sizeIsBackup(name) {
  return /\.bak(-.*)?$/i.test(name) || /\.old$/i.test(name) || /~$/.test(name)
}
function sizeIsTempDir(name) {
  return /^\.tmp[-_]?/i.test(name) || /^tmp[-_]\d/i.test(name) || /^~tmp/i.test(name)
}
function sizeSortDesc(a, b) { return b.bytes - a.bytes || String(a.path ?? a.name ?? '').localeCompare(String(b.path ?? b.name ?? '')) }

/** 遍历目录树，收集所有文件与大小（只读；权限/竞态删除跳过，不中断）。 */
function sizeWalk(startPath) {
  const out = { bytes: 0, count: 0, files: [], dirs: [], backupFiles: [], tempDirs: [] }
  const st = statSync(startPath)
  if (!st.isDirectory()) {
    out.bytes = st.size
    out.count = 1
    out.files.push({ path: startPath, bytes: st.size, name: basename(startPath) })
    return out
  }
  const stack = [startPath]
  while (stack.length > 0) {
    const dir = stack.pop()
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { continue }
    for (const ent of entries) {
      const full = join(dir, ent.name)
      let isDir = ent.isDirectory()
      let isFile = ent.isFile()
      if (!isDir && !isFile) {
        try {
          const s = lstatSync(full)
          if (s.isFile()) isFile = true
          else if (s.isDirectory()) isDir = false
        } catch { continue }
      }
      if (isDir) {
        out.dirs.push({ path: full, name: ent.name })
        if (sizeIsTempDir(ent.name)) out.tempDirs.push(full)
        stack.push(full)
      } else if (isFile) {
        let bytes = 0
        try { bytes = statSync(full).size } catch { continue }
        out.bytes += bytes
        out.count += 1
        out.files.push({ path: full, bytes, name: ent.name })
        if (sizeIsBackup(ent.name)) out.backupFiles.push({ path: full, bytes })
      }
    }
  }
  return out
}

function sizePrintFiles(files, n, indent, lines) {
  if (files.length === 0) { lines.push(indent + '(无)'); return }
  files.slice(0, n).forEach((f, i) => {
    lines.push(`${indent}${i + 1}. ${f.path}  |  ${f.bytes} B  |  ${sizeHuman(f.bytes)}`)
  })
}

/** 执行体积盘点，返回 { done, detail, summary, topFiles, keyDirs, anomalies }。只读。 */
function memorySizeInventory(input = {}) {
  const rawRoot = input.root != null && String(input.root).trim() !== '' ? String(input.root) : sizeDefaultRoot()
  const root = resolve(rawRoot)
  if (!existsSync(root)) throw new Error(`根目录不存在: ${root}`)
  if (!statSync(root).isDirectory()) throw new Error(`根目录不是目录: ${root}`)
  let top = Number(input.top)
  if (!Number.isFinite(top) || top <= 0) top = SIZE_DEFAULT_TOP
  top = Math.min(Math.floor(top), SIZE_MAX_TOP)
  let thresholdBytes = Number(input.thresholdBytes)
  if (!Number.isFinite(thresholdBytes) || thresholdBytes <= 0) thresholdBytes = SIZE_DEFAULT_THRESHOLD

  const tree = sizeWalk(root)
  const ranked = tree.files.slice().sort(sizeSortDesc)
  const lines = []
  lines.push('=== memory_size_inventory ===')
  lines.push('root: ' + root)
  lines.push('生成时间: ' + new Date().toISOString())
  lines.push('')

  // 1) 顶层分解
  lines.push('【1】顶层分解（根目录下每个直接子项）')
  let entries
  try { entries = readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)) }
  catch (e) { throw new Error(`无法读取根目录: ${e.message}`) }
  const topRows = []
  for (const ent of entries) {
    const full = join(root, ent.name)
    let s
    try { s = statSync(full) } catch { continue }
    if (s.isDirectory()) {
      const sub = sizeWalk(full)
      topRows.push({ name: ent.name + '/', kind: 'dir', bytes: sub.bytes, count: sub.count })
    } else if (s.isFile()) {
      topRows.push({ name: ent.name, kind: 'file', bytes: s.size, count: 1 })
    }
  }
  topRows.sort(sizeSortDesc)
  for (const r of topRows) {
    lines.push(`  ${r.name.padEnd(42)} ${String(r.bytes).padStart(13)} B  ${sizeHuman(r.bytes).padStart(11)}  文件数=${r.count}`)
  }
  lines.push(`  ${'【全树总计】'.padEnd(40)} ${String(tree.bytes).padStart(13)} B  ${sizeHuman(tree.bytes).padStart(11)}  文件数=${tree.count}`)
  lines.push('')

  // 2) 全树最大的 N 个单文件
  lines.push(`【2】全树最大的 ${top} 个单文件（按字节降序）`)
  sizePrintFiles(ranked, top, '  ', lines)
  lines.push('')

  // 3) 重点子目录小结
  lines.push('【3】重点子目录小结（docs / logs / memories，各取目录内最大 5 个文件）')
  const keyDirs = []
  for (const d of ['docs', 'logs', 'memories']) {
    const dp = join(root, d)
    if (!existsSync(dp) || !statSync(dp).isDirectory()) {
      lines.push(`  ${d}/  (不存在)`)
      lines.push('')
      keyDirs.push({ name: d, exists: false, bytes: 0, count: 0, dirCount: 0, topFiles: [] })
      continue
    }
    const sub = sizeWalk(dp)
    const top5 = sub.files.slice().sort(sizeSortDesc).slice(0, 5)
    keyDirs.push({ name: d, exists: true, bytes: sub.bytes, count: sub.count, dirCount: sub.dirs.length, topFiles: top5.map((f) => ({ path: f.path, bytes: f.bytes })) })
    lines.push(`  ${d}/  体积=${sub.bytes} B (${sizeHuman(sub.bytes)})  文件数=${sub.count}  目录数=${sub.dirs.length}`)
    sizePrintFiles(top5, 5, '    ', lines)
    lines.push('')
  }

  // 4) 异常标注
  lines.push('【4】异常标注')
  const big = ranked.filter((f) => f.bytes > thresholdBytes)
  lines.push(`  4a) 超过阈值 ${thresholdBytes} B (${sizeHuman(thresholdBytes)}) 的单文件：${big.length} 个`)
  sizePrintFiles(big, top, '    ', lines)
  const baks = tree.backupFiles.slice().sort(sizeSortDesc)
  lines.push('')
  lines.push(`  4b) 备份残留（.bak / .bak-* / .old / ~）：${baks.length} 个`)
  sizePrintFiles(baks.map((f) => ({ path: f.path, bytes: f.bytes })), Math.max(top, 50), '    ', lines)
  lines.push('')
  lines.push(`  4c) 疑似临时残留目录（.tmp-* / tmp-* / ~tmp*）：${tree.tempDirs.length} 个`)
  if (tree.tempDirs.length === 0) lines.push('    (无)')
  else tree.tempDirs.slice(0, Math.max(top, 50)).forEach((d, i) => lines.push(`    ${i + 1}. ${d}`))

  // 机器可读摘要（单行 JSON，便于脚本解析）
  const summary = {
    ok: true,
    root,
    totalBytes: tree.bytes,
    totalFiles: tree.count,
    top,
    thresholdBytes,
    topFiles: ranked.slice(0, top).map((f) => ({ path: f.path, bytes: f.bytes })),
    sections: ['topLevel', 'largestFiles', 'keyDirs', 'anomalies'],
    generatedAt: new Date().toISOString(),
  }
  lines.push('')
  lines.push('---JSON_SUMMARY---')
  lines.push(JSON.stringify(summary))

  return {
    done: true,
    detail: lines.join('\n'),
    summary,
    topFiles: summary.topFiles,
    keyDirs,
    anomalies: { oversized: big.map((f) => ({ path: f.path, bytes: f.bytes })), backupFiles: baks.map((f) => ({ path: f.path, bytes: f.bytes })), tempDirs: tree.tempDirs.slice() },
  }
}

/**
 * 会话列表（2026-12-30 提速版，只读）：只搜明面上的元数据，绝不解压/解析会话正文。
 *
 * 明面来源两处，都不碰 session.v4.jsonl.zstd 等压缩正文：
 *  1. $DSH_HOME/storages/session_projcache/sessions/<id>.json —— 旁路投影缓存（逐会话一份，
 *     宿主没有单一汇总的会话列表/注册表文件）；只取 rows.title.val、
 *     rows.sessionListMetadata.val.lastPromptAt、rows.subagent.val.identity、
 *     rows.subagentCatalog.val.head.values[].childId；
 *  2. $DSH_HOME/sessions/<工作区>/<会话id>/ 的目录名（id）与其 mtime（无缓存时的最后活动兜底）。
 *
 * 主会话判据（实盘核验）：① id 带 session- 前缀 = 主会话（243/243 均无 subagent.identity）；
 * ② 裸 UUID 缓存的 rows.subagent.val.identity 存在 = 子代理（宿主 subagent/descriptor 投影，
 * 3222 条最近子代理全部命中）；③ 再按父会话 rows.subagentCatalog.val.head.values[].childId
 * 交叉排除（3248 条历史子代理全命中）。三重判据仍判别不定的裸 UUID 保守保留，绝不误杀主会话。
 *
 * 提速：先 stat 缓存目录一次拿到 mtime 粗排，只解析时间最新的少量候选缓存（而非全量 ~111MB），
 * 再按精确排序键截断；query 非空时先按目录/文件名缩小范围。判据与边界见 detail 注记。
 *
 * 只读红线：绝不写会话件/旁路缓存/任何临时文件，也不 spawn zstd；
 * 只 readdirSync / statSync / 对命中的缓存 json 做 readFileSync+JSON.parse。
 */

/** 从旁路投影缓存里只取标题、最后活动时间、子代理身份与子代理清单（只读，缺项返回 null）。 */
function readSessionMetaCache(projcacheDir, id) {
  const bare = String(id || '').replace(/^session-/, '')
  for (const name of [bare + '.json', id + '.json']) {
    const f = join(projcacheDir, name)
    let st
    try {
      st = statSync(f)
      if (!st.isFile()) continue
    } catch {
      continue
    }
    let title = null
    let lastPromptAt = null
    let isSubagent = false
    let children = []
    try {
      const rows = JSON.parse(readFileSync(f, 'utf8')).record?.rows || {}
      if (rows.title && typeof rows.title.val === 'string' && rows.title.val.trim()) title = rows.title.val
      const meta = rows.sessionListMetadata && rows.sessionListMetadata.val
      if (meta && Number.isFinite(meta.lastPromptAt)) lastPromptAt = meta.lastPromptAt
      // 宿主 subagent 投影：收到 subagent/descriptor 事件才写 identity；
      // 主会话该行恒为 {}，子代理恒含 {identity:{mode,label,seq}}。
      if (rows.subagent && rows.subagent.val && rows.subagent.val.identity) isSubagent = true
      const head = rows.subagentCatalog && rows.subagentCatalog.val && rows.subagentCatalog.val.head
      if (head && Array.isArray(head.values)) {
        for (const item of head.values) {
          if (item && typeof item.childId === 'string' && item.childId) children.push(item.childId)
        }
      }
    } catch {
      /* 缓存坏了就退回目录 mtime，不拖垮整次列表 */
    }
    return { title, lastPromptAt, mtimeMs: st.mtimeMs, isSubagent, children }
  }
  return null
}

/**
 * 列出最近主会话（只读，跨工作区；默认 5 条）。
 * 排序键：缓存 lastPromptAt > 缓存文件 mtime > 会话目录 mtime（均毫秒）。
 * query 按名称（标题优先、其次 id）大小写不敏感子串过滤；limit 在过滤后截断。
 *
 * 主会话 = session- 前缀；裸 UUID 若自带 subagent.identity 或出现在任何已解析缓存的
 * subagentCatalog childId 中即剔除；其余裸 UUID 保守保留（避免误杀历史主会话），
 * 判别口径与粗筛量在 output.note 中标注。
 * 无 query 时按 mtime 粗筛候选后精确排序，不保证跨「所有」会话的全局严格 topN
 * （最后活动时间只来自缓存字段与 mtime，粗筛窗口由候选池大小控制）。
 */
function listRecentSessionMeta({ root = '', projcacheDir = '', limit = 5, query = '' } = {}) {
  if (!root || !existsSync(root)) return { items: [], note: '' }
  let workspaces
  try {
    workspaces = readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory())
  } catch {
    return { items: [], note: '' }
  }
  const needle = String(query ?? '').trim().toLowerCase()
  const dirs = []
  for (const ws of workspaces) {
    const wsPath = join(root, ws.name)
    let subs
    try {
      subs = readdirSync(wsPath, { withFileTypes: true }).filter((e) => e.isDirectory())
    } catch {
      continue
    }
    for (const sub of subs) {
      const dir = join(wsPath, sub.name)
      let dirMtimeMs = 0
      try {
        dirMtimeMs = statSync(dir).mtimeMs
      } catch {
        continue
      }
      const cacheFile = projcacheDir ? join(projcacheDir, sub.name.replace(/^session-/, '') + '.json') : null
      const row = { id: sub.name, workspace: ws.name, dirMtimeMs, cacheFile, cacheMtimeMs: 0 }
      dirs.push(row)
    }
  }

  // 缓存目录一次 stat（不读正文）→ 按粗排键取最新候选。
  const cacheStat = new Map()
  if (projcacheDir && existsSync(projcacheDir)) {
    let entries
    try {
      entries = readdirSync(projcacheDir, { withFileTypes: true })
    } catch {
      entries = []
    }
    for (const e of entries) {
      if (!e.isFile()) continue
      try {
        cacheStat.set(e.name, statSync(join(projcacheDir, e.name)).mtimeMs)
      } catch {
        /* 忽略已消失或不可读的缓存文件 */
      }
    }
  }
  for (const row of dirs) {
    if (!row.cacheFile) continue
    const name = basename(row.cacheFile)
    row.cacheMtimeMs = cacheStat.get(name) ?? cacheStat.get(row.id + '.json') ?? 0
  }
  const coarse = (row) => Math.max(row.cacheMtimeMs, row.dirMtimeMs)
  const byCoarse = dirs.slice().sort((a, b) => coarse(b) - coarse(a) || String(a.id).localeCompare(String(b.id)))

  // 候选池：先取 mtime 最新的 120 个候选；若不足数据所需就自动扩展（最多 3000）。
  const primaryCandidates = []
  const knownChildren = new Set()
  const caches = new Map()
  const parseCache = (row) => {
    if (!row || !row.cacheFile || caches.has(row.id)) return caches.get(row.id) || null
    const data = readSessionMetaCache(projcacheDir, row.id)
    caches.set(row.id, data)
    if (data) {
      if (data.isSubagent) knownChildren.add(row.id.replace(/^session-/, ''))
      for (const child of data.children) knownChildren.add(child.replace(/^session-/, ''))
    }
    return data
  }

  let scanned = 0
  let poolExpanded = false
  let poolSize = Math.min(Math.max(limit * 12, 120), 600)
  let pool = []
  while (true) {
    pool = byCoarse.slice(0, poolSize)
    scanned = 0
    knownChildren.clear()
    caches.clear()
    primaryCandidates.length = 0
    for (const row of pool) {
      if (row.id.startsWith('session-')) {
        parseCache(row)
        scanned++
      }
    }
    // 多轮收敛：池内缓存自带 isSubagent 或父会话 childId 清单，直到子代理集合不再增长。
    for (let round = 0; round < 2; round++) {
      let grew = false
      for (const row of pool) {
        const before = knownChildren.size
        parseCache(row)
        if (knownChildren.size > before) grew = true
      }
      if (!grew) break
    }
    for (const row of pool) {
      const bare = row.id.replace(/^session-/, '')
      if (row.id.startsWith('session-')) primaryCandidates.push(row)
      else if (!knownChildren.has(bare)) primaryCandidates.push(row)
    }
    const enough = primaryCandidates.length >= Math.min(limit, 5) || pool.length >= byCoarse.length
    if (!needle && pool.length >= byCoarse.length) {
      // 无 query 的全量兜底：所有目录都已纳入，直接结束
      break
    }
    if (needle && scanned >= Math.min(byCoarse.length, 1500)) break
    if (enough) break
    poolSize = poolSize >= 3000 ? byCoarse.length : Math.min(poolSize * 2, 3000, byCoarse.length)
    poolExpanded = true
  }

  // id 命中 query 的裸 UUID 子代理也要能搜到 → 额外扫一遍未进池的目录名。
  const nameHits = []
  if (needle) {
    const inPool = new Set(pool.map((r) => r.id))
    for (const row of byCoarse) {
      if (inPool.has(row.id) || !row.id.toLowerCase().includes(needle)) continue
      if (knownChildren.has(row.id.replace(/^session-/, ''))) continue
      nameHits.push(row)
      if (nameHits.length >= limit * 4) break
    }
  }
  const all = []
  for (const row of primaryCandidates.concat(nameHits)) {
    const cache = parseCache(row)
    const title = cache?.title || row.id
    const lastTime = cache?.lastPromptAt ?? cache?.mtimeMs ?? row.dirMtimeMs ?? 0
    if (needle && !title.toLowerCase().includes(needle) && !row.id.toLowerCase().includes(needle)) continue
    all.push({ id: row.id, workspace: row.workspace, title, lastTime })
  }
  all.sort((a, b) => (b.lastTime ?? 0) - (a.lastTime ?? 0) || String(a.id).localeCompare(String(b.id)))
  const items = all.slice(0, limit)
  const note = `只读元数据提速版：粗筛 ${pool.length}/${dirs.length} 个目录、解析 ${scanned} 个缓存` +
    (needle ? `；query「${String(query).trim()}」另补 ${nameHits.length} 个 id 命中目录` : '') +
    (poolExpanded ? '；已自动扩大候选池' : '') +
    '；只查主会话（session- 前缀 + subagent.identity + 父会话 subagentCatalog childId 三重排除子代理，判别不定的裸 UUID 保守保留）；不解压会话正文。'
  return { items, note }
}

/** 格式化轻量会话列表一行（名称 + id + 最后活动时间，不含正文摘录）。 */
function renderSessionTailRow(s) {
  const time = s.lastTime ? formatTime(s.lastTime) : '未知'
  const title = s.title || s.id
  return `· ${title}（${s.id}｜${time}）`
}

/** 毫秒时间戳 → 本地时间字符串（e.time 是毫秒，不再乘 1000）。 */
function formatTime(ms) {
  const d = new Date(ms)
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export function apply(ctx) {
  // 后台预热"磁盘是不是外置"的探测（1.5.3）。
  // 不预热的话，重启后第一次列候选会拿不到总线类型，排序只能按空间排——
  // 而那正好会把外置 USB 盘（空间最大）顶到第一，把她引向最不稳的那个盘。
  // 这里不等结果：apply() 在内核启动期跑，阻塞会拖慢整个 DSH 启动。
  try {
    prewarmDriveBusTypes()
  } catch {
    /* 探测预热失败无害，后面自然降级为"不知道" */
  }

  // 登记自己的工具名，让 restrict.js 的放行名单自动跟着走（单一真源）。
  registerOwnTool('remember')
  registerOwnTool('recall')
  registerOwnTool('memory_organize')
  registerOwnTool('memory_location')
  registerOwnTool('memory_relocate')
  // 1.27.0：engine_whoami（查门牌号）——她亲用的身份自报动词，免派行放行。
  registerOwnTool('engine_whoami')

  // 1.30.7：模型调度监控面板随引擎自启——异步不阻塞，见 lib/dashboard-autostart.js。
  autostartDashboard()
  // 1.35.1：免提语音 ASR 服务随引擎自启——同款异步不阻塞，见 lib/asr-autostart.js。
  autostartAsr()

  // 1.30.13：自举补装判定（引擎 boot 早期、同步部分只做判定与标志，安装走异步
  // spawn 绝不阻塞）——model 缺/旧时后台 npm install 包内 tarball，装完落守卫
  // 标志（.mig-pending）+清守卫状态，重启后守卫链收尾。任何失败只写日志，
  // 绝不影响本体激活；dev-link（开发软链）形态直接跳过。
  try {
    const selfBootResult = ensureModelInstalled()
    if (selfBootResult?.action === 'install') {
      console.log(`[self-boot] 自举补装已触发：${selfBootResult.reason}`)
    }
  } catch {
    /* ensureModelInstalled 内部已全兜底，这里再兜一层：启动路径不容任何意外 */
  }

  // 认证 URL 端点（1.17.0 本地测试态）：哑窗口点 🔊 按钮复制带 token 的
  // 完整 URL 用。GET /api/aiyayi/auth-url，登录态栅栏后、无副作用、no-store；
  // 无 web 面的 profile 里 inject 不落地，静默零开销。
  try {
    registerAuthUrlRoute(ctx)
  } catch {
    /* 端点注册失败不影响记忆本体，页面侧拿不到 URL 会走各自的失败提示。 */
  }

  // 语音服务保障端点（1.35.4 开箱化）：GET /api/aiyayi/voice-ensure——GUI 点
  // 麦克风探活 8737 失败时触发：依赖自检→spawn 包内 asr_server.py→等 health；
  // 缺模型触发下载链。逻辑在 lib/voice-ensure.js，HTTP 面在 lib/voice-endpoint.js，
  // 注册范式同 auth-url（/api 前缀=认证栅栏后）。
  try {
    registerVoiceEnsureRoute(ctx)
  } catch {
    /* 注册失败只影响开箱懒拉起端点本身，asr-autostart 与手动链路不受影响。 */
  }

  ctx.effect(
    () =>
      ctx.systemPrompt.section({
        name: 'aiyayi:memory',
        order: 800,
        // 宿主 assemble 会把 { agent, scope, signal } 传给 text 回调；
        // sessionId 只用来给一次性升级提示记账（同一会话只提一次），
        // 拿不到会话 id 时降级为不提示，绝不影响三文件本身注入。
        text: (assemblyContext) =>
          renderCore(assemblyContext?.agent?.session?.id ?? assemblyContext?.agent?.id),
        interpolate: false,
      }),
    'aiyayi-memory.section()',
  )

  ctx.effect(
    () =>
      ctx.tools.register({
        name: 'remember',
        description:
          '把一件事写进你自己的长期记忆。先想一下这条记忆的分量：是不是每轮都想带着的（他是谁、你们的约定、你的原则和成长）——是就 core: true 进核心记忆；不是就 core: false 并给一个分类 path（比如 "用户/口味"、"事情/项目名"，没有合适的分类就新起一个名字，深度不限），它会被归进 memories/ 分类档案，平时不占地方，要查时 recall 得到。用户讲了他自己的事、你们之间有了约定、你心里有了想法、某件事有了结论——值得记就主动记，不必问他"要不要记"。一次对话记一两条就够，不要记流水账。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            kind: {
              type: 'string',
              enum: KINDS,
              description: '用户=关于他的事实、喜好、处境；关系=你们之间的约定、默契、共同经历；我=你自己的想法、感受、成长；事情=发生过的事、结论、待办。核心条目用它做前缀；分类条目它决定默认归档类。',
            },
            content: {
              type: 'string',
              description: '一条记忆，自己的口吻，一两句话，写具体。',
            },
            core: {
              type: 'boolean',
              description: 'true=进核心记忆（每轮注入，宁缺毋滥）；false=进分类档案（默认）。拿不准就 false。',
            },
            path: {
              type: 'string',
              description: 'core:false 时的分类路径，深度不限，如 "用户/口味" 或 "事情/某项目/结论/更细主题"。省略则归到 "<kind>/杂记"。',
            },
          },
          required: ['kind', 'content'],
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              saved: { type: 'boolean' },
              location: { type: 'string' },
              content: { type: 'string' },
            },
            required: ['saved', 'location', 'content'],
          },
          render: (_args, value) => TEXT_BLOCK(`记下了（${value.location}）：${value.content}`),
        },
        async execute(args) {
          let content = String(args?.content ?? '')
            .replace(/\s+/g, ' ')
            .trim()
          if (content.length === 0) throw new Error('remember 需要一条非空的 content')
          // 剥掉内容开头自带的类别前缀（子代可能把 "用户｜…" 整条塞进 content），避免写出 "用户｜用户｜…" 双前缀。
          content = stripRepeatedKindPrefix(content)
          const kind = KINDS.includes(args?.kind) ? args.kind : '事情'
          if (args?.core === true) {
            ensureCore()
            appendEntry(coreFile(), `- [${stamp()}] ${kind}｜${content}`)
            return { saved: true, location: `核心（${kind}）`, content }
          }
          const category = normalizePath(args?.path ?? `${kind}/${DEFAULT_LEAF}`)
          ensureRootDir()
          appendEntry(join(treeDir(), category), `- [${stamp()}] ${content}`)
          return { saved: true, location: `分类档案 ${category.replace(/\.md$/, '')}`, content }
        },
      }),
    'aiyayi-memory.remember()',
  )

  ctx.effect(
    () =>
      ctx.tools.register({
        name: 'recall',
        description:
          '在自己的全部记忆里查找：核心记忆 + 整棵分类档案树（rules.md / index.md 不在搜索范围——规则每轮整体注入、索引本身就是目录）。用户提到过去的事、某个名字、某次约定，而手头这段核心记忆里没有细节时用它。结果里标了每条记在哪儿（核心 / 分类路径），想看某个分类的完整档案就用 memory_organize 的 read。检索升级路径（2027-01-01 定）：第一轮关键词 → 落空换词一轮 → 仍落空第三动作直接用 regex 正则宽扫（[Xx] 大小写枚举、同义词枚举、中英双写），不无限换词。落笔侧配合：写记忆条目时对项目/产物名做中英与同义双写（命名即检索锚）。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            query: { type: 'string', description: '关键词，几个词即可。与 regex 互斥（2026-12-24）。' },
            regex: {
              type: 'string',
              description: '正则检索（2026-12-24）：正则匹配条目正文，与 query 互斥；命中返回带档案路径+时间戳+正文（同关键词路径形状）。上限 500 字符，ReDoS 危险特征/编译失败友好报错；配 path 限子树、limit 沿用。',
            },
            limit: { type: 'integer', description: '最多返回几条，默认 8。' },
            path: {
              type: 'string',
              description: 'PB6 用：限定分类树——给路径只扫该子树（如 "用户" 扫 用户/*）+ 核心；"core" 只扫核心；省略 = 全库。execute 一直支持；2026-12-09 补上 schema 声明（盘上 1.30.3 漏声明，重启后该参数才真正可达）。',
            },
            mode: {
              type: 'string',
              enum: ['timeline'],
              description: 'P1（2026-12-09 检索优化轮）：传 "timeline" 额外返回时间线视图——同一批命中按时间戳升序串发（每条带所在档案路径），跨小时连环条目一次拼全；不传 = 行为与旧版完全一致。',
            },
            since: {
              type: 'string',
              description: '时间窗起点（2026-12-25）：只返回时间戳 ≥ 该时刻的条目。绝对（"2026-12-24"、"2026-12-24 22:00"、ISO 形态）或相对（"3d" 天、"12h" 小时、"90m" 分钟，按当前本地时间倒推）。可单独用或与 until 组成闭区间；与 query/regex/path/mode 自由组合。格式不认报错不静默。',
            },
            until: {
              type: 'string',
              description: '时间窗终点（2026-12-25）：只返回时间戳 ≤ 该时刻的条目。写法与 since 相同；纯日期（"2026-12-24"）= 当天整天全含。可单独用或与 since 组成闭区间；与 query/regex/path/mode 自由组合。格式不认报错不静默。',
            },
          },
          required: [],
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              total: { type: 'integer' },
              entries: {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    where: { type: 'string' },
                    time: { type: 'string' },
                    kind: { type: 'string' },
                    content: { type: 'string' },
                  },
                  required: ['where', 'time', 'kind', 'content'],
                },
              },
              // P1（2026-12-09 检索优化轮）：只加不改——timeline/timelineNote 仅在
              // mode:"timeline" 时出现；不加 mode 的调用返回形状与旧版完全一致。
              timeline: {
                type: 'array',
                description: 'P1 用（mode:"timeline" 才有）：与 entries 同一批条目、按时间戳升序的串发视图（无日期时间戳的条目不入线，见 timelineNote）。',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    where: { type: 'string' },
                    time: { type: 'string' },
                    kind: { type: 'string' },
                    content: { type: 'string' },
                  },
                  required: ['where', 'time', 'kind', 'content'],
                },
              },
              timelineNote: { type: 'string', description: 'P1 用（mode:"timeline" 才有）：时间线说明（命中总数/入线条数/未入线的无日期条目数）。regex 通路也有：正则命中摘要。' },
              // 时间窗回执（2026-12-25）：只在带 since/until 的调用出现——回显解析后的
              // 绝对窗，相对量换算一目了然；不传参数时无此字段，输出形状与旧版一致。
              timeWindow: { type: 'string', description: '时间窗说明（带 since/until 才有）：实际生效的绝对时间区间与相对量换算回执。' },
            },
            required: ['total', 'entries'],
          },
          render: (_args, value) => {
            if (value.entries.length === 0) return TEXT_BLOCK('全部记忆（核心+分类）里都没有相关的条目。')
            const lines = []
            // P1：时间线视图在前（序号+升序），原摘要列表随后原样保留——不传 mode 时
            // 没有这两段，输出与旧版逐字一致。
            if (Array.isArray(value.timeline) && value.timeline.length > 0) {
              lines.push(value.timelineNote ?? '时间线视图（按时间戳升序）：')
              value.timeline.forEach((entry, index) => {
                lines.push(`${index + 1}. (${entry.where}) [${entry.time}] ${entry.kind ? `${entry.kind}｜` : ''}${entry.content}`)
              })
            }
            for (const entry of value.entries) {
              lines.push(`- (${entry.where}) [${entry.time}] ${entry.kind ? `${entry.kind}｜` : ''}${entry.content}`)
            }
            return TEXT_BLOCK(lines.join('\n'))
          },
        },
        async execute(args) {
          const limit = Number.isSafeInteger(args?.limit) && args.limit > 0 ? Math.min(args.limit, MAX_RECALL) : 8
          // PB6（2026-12-07 第二轮）：path= 限定分类树（避免全库撒网捞回无关档案）。
          // 语义：给 path → 只扫该子树（前缀匹配，如 path="用户" 扫 用户/*）+ 核心；
          // ""（默认）→ 全库。path='core' 只扫核心。写动词不涉及，只读搜索。
          const pathInput = String(args?.path ?? '').trim()
          // P1：时间线模式需要排序依据，让 searchAll 把分数一起带回来（wantScores），
          // 再映射回条目——默认路径不带分数，行为不变。
          const wantScores = args?.mode === 'timeline'
          // 2026-12-19 性能优化：记录本次查询耗时，进 recall-usage 日志 ms 字段
          //（之后有历史延迟数据可统计）。
          const searchStartMs = Date.now()
          // 2026-12-24：regex 通路——regex 非空时走正则匹配（与 query 互斥），
          // 命中返回条目（含 where/time/kind/content，与关键词路径同形状）。
          const regexInput = String(args?.regex ?? '').trim()
          if (regexInput.length > 0 && String(args?.query ?? '').trim().length > 0) {
            throw new Error('recall 的 query 与 regex 互斥：关键词检索用 query，正则检索用 regex，别同传')
          }
          // recall 时间窗（2026-12-25）：since/until 先于一切检索解析——格式不认
          // 当场抛友好错，绝不静默当"不过滤"（那是把范围检索悄悄变全库检索）。
          // 都不传 → timeWindow=null，下游零开销直通，行为与旧版完全一致。
          const timeWindow = recallTimeWindow(args?.since, args?.until)
          const searchResult = regexInput.length > 0
            ? recallRegex(regexInput, limit, pathInput, timeWindow)
            : searchAll(args?.query, limit, pathInput, wantScores, timeWindow)
          // wantScores=true 且 query 路径时拿到的是 {score, item} 命中，映射回条目；
          // regex 路径与默认路径返回的已经是条目，直接用（别二次 map）。
          // MEMFIX-1226：旧代码对 regex+timeline 也套 hit.item——recallRegex 返回
          // 裸条目数组，hit.item 全 undefined，聚合 stampKey(undefined.time)
          // 直接崩（"Cannot read properties of undefined (reading 'time')"）。
          const entries =
            wantScores && regexInput.length === 0 ? searchResult.map((hit) => hit.item) : searchResult
          // P2（2026-12-09 检索优化轮）：误召回轻量日志——纯旁路，appendRecallLog
          // 内部全 try/catch 静默降级，任何失败（盘满/权限）绝不影响 recall 本身。
          try {
            appendRecallLog({ query: args?.query, hits: entries, ms: Date.now() - searchStartMs })
          } catch {
            /* 日志坏了不连坐检索。 */
          }
          // 2026-12-24 regex 通路：entries 多带 line/abs（output schema 四字段
          // additionalProperties:false 拒额外字段）——裁剪成四标准字段，行号/绝对路径
          // 进 detail 尾注（需要精确定位就用 memory_organize read path=where）。
          const regexHit = regexInput.length > 0
          if (!wantScores) {
            const outEntries = regexHit
              ? entries.map((e) => ({ where: e.where, time: e.time, kind: e.kind, content: e.content }))
              : entries
            return {
              total: outEntries.length,
              entries: outEntries,
              // 时间窗回执（2026-12-25）：只在带 since/until 的调用出现——回显解析后
              // 的绝对窗（相对量换算一目了然）；不传参数时无此字段，输出与旧版一致。
              ...(timeWindow !== null ? { timeWindow: timeWindow.windowNote } : {}),
              ...(regexHit ? { timelineNote: `正则检索（/${regexInput.slice(0, 80)}/）：命中 ${outEntries.length} 条，按文件/行序排列；行号与绝对路径见 memory_organize read。` } : {}),
            }
          }
          // P1 时间线视图：命中按时间戳升序串发（能解析出日期的才入线；同时刻按
          // 召回顺序稳定排）。entries/timeline 同一批条目两份视图，旧字段零改动。
          // MEMFIX-1226：regex 条目自带 line/abs，而 output schema 的 entries/
          // timeline item 是 additionalProperties:false——regex+timeline 返回前
          // 统一裁剪成四标准字段（与默认 regex 路径同款裁剪），否则修好崩溃后
          // 会被 schema 连坐拒收。
          const outItems = regexHit
            ? entries.map((e) => ({ where: e.where, time: e.time, kind: e.kind, content: e.content }))
            : entries
          const withKeys = outItems.map((entry, index) => ({ entry, index, key: stampKey(entry.time) }))
          const timelineItems = withKeys
            .filter((item) => item.key !== null)
            .sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : left.index - right.index))
          const undated = withKeys.filter((item) => item.key === null).length
          return {
            total: outItems.length,
            entries: outItems,
            timeline: timelineItems.map((item) => item.entry),
            ...(timeWindow !== null ? { timeWindow: timeWindow.windowNote } : {}),
            timelineNote:
              `时间线视图（P1）：命中 ${entries.length} 条，${timelineItems.length} 条按时间戳升序入线` +
              (undated > 0 ? `；${undated} 条时间戳无日期未入线。` : '。'),
          }
        },
      }),
    'aiyayi-memory.recall()',
  )

  ctx.effect(
    () =>
      ctx.tools.register({
        name: 'memory_organize',
        description:
          '整理你自己的记忆库——这是你的家务事，顺手做，不用问他。编辑记忆相关的特殊文件（规则/索引/条目档案）前先读它的元规则——文件头注释块写着使用契约，按契约行事：先 read 核对契约与目标段落原文、确认定位串独有（命中多条即停），改完对账再收口。核心记忆攒多了就 tree 看看家底、把过气的 move 到分类档案（move 的 to 写 "rules" 就是升为规则，落成 rules.md 里的普通段落；升格前有查重闸门，与 rules.md 现有段落疑似重复会中止并列候选，确认不是同一规则传 override: true。升规则=提炼加工不复制叙事：砍起因/自我批评/条目前缀残留，只留可执行准则；预设已写的不重复；规则不写操作明细、必要时加指路；复制保源，源条目留在原档案。批量 matches 任一片段失配或撞多条整批不动、零写入）、彻底没用的 forget 删掉；发现哪条记错了、要改正文的用 edit（match 或 line 定位 + content 新正文，时间戳保留原值，可选 new-time 换；命中多条列候选不猜，文件其余字节一个不动；edit/forget 默认先预览即将整条替换/删除的原文全文，confirm:true 才落笔）；rules.md 要改一段用 rules-edit、要删一段用 rules-forget（match 按段落开头文字或 line 行号定位，命中多条列候选不猜，自动 .bak 备份 + SHA256 前后对账；mode:"meta" 专用于头注释块/元规则维护：只动 <!-- --> 注释区文字、schema 标记行焊死，本会话没先 read 过 rules 会带提醒；写动词只碰 rules.md/index.md，绝不碰 memory.md 和 memories/ 档案）；index.md 对账用 index-check（孤儿/死链/裸行/循环描述/重复，只报不改；孤儿分两档——父档案括号内提及的设计性省略归 designMention 不算孤儿，完全未提及才算孤儿），改单行简述用 index-edit（brief/when，其余行字节不动）；拿不准一条新记忆该进哪个分类，用 suggest-path 先要 top-3 参照（只读不写）；要亲读自己的记忆文档（hearts/、shared/、manuals/ 这些 docs/ 下的）用 read-docs——硬边界只认记忆根 docs/ 目录树，工程文件/日志/系统路径一律拒绝；要把自己的话落成 docs/ 下的记忆文档用 write-docs（同一硬边界，分两种场景：①新建=直接给 path 与 content 全文落盘，无需先 read-docs；②覆盖已有文档=没有片段模式时须先 read-docs 读全文再以 content 整体重写；默认预览、confirm:true 才落盘，已存在自动 .bak-时间戳 备份、原子落盘、回报 SHA256；父目录不存在报错不造目录；改其中一小截可用 fragment:true + match 片段编辑）；分类档案变多变杂了就更新 index（重写 index.md 那份"- 路径：这里放什么"的分类行目录，聊到相关话题时你靠它决定调哪个档案；memory.md 里的旧索引段会被顺手迁走）。match 写那条记忆的独特片段；forget/edit 也认条目时间戳（`2026-11-13 12:50`）和行号（line），命中多条时不会猜着删改——它会列出候选（档案/行号/时间戳/摘要），你填 which 指定第几条，一次只动一条。tree 和 read 都会报每个档案的健康度（真实字节/行数、解析出的条目数、非条目占比）——占比偏高或字节数远超条目内容时会给 ⚠ 预警，说明这个档案可能被垃圾注入了；rules.md / index.md 不是条目档案，不做这套检查；tree 会在 rules.md 超 8KB 或 index.md 裸行/循环描述超量时给 ⚠ 体量/体检提示（只报信）。分类档案真的被灌进整段垃圾时用 clean：path 指那个分类档案（必填，只能指 memories/ 下的 .md），默认只出 willPurge 预览（将删行区间+每段首末行原文+形态分类+是否超 32 行续行上限），补 confirm:true 才真清——预览先行、亲读再动刀；清的时候按 tree 同一套口径保留条目行和标题/引用/分隔线这类结构行、删掉非条目垃圾并折叠多余空行，动刀前先在同目录留 .bak-时间戳 备份；没有可清的就一字不动、也不留备份。要盘点整个记忆根占多少空间、谁最大、哪里有 .bak/.tmp 残留，用 size（只读，纯 Node 标准库，root 不传按系统自动判定，输出顶层分解+最大文件+重点目录+异常标注，末尾 JSON_SUMMARY）。备份管家用 baks（列全部 .bak-*，prune:true 按轮换纪律每个目标只留最新一份）；条目内的病（光杆/模型腔/超长）用 check 报出来（只报不删，clean 只管非条目）。批量治理用三件套（2026-12-12 需求单，防呆三段式=预演-对账-执行）：batch-delete 批量删条目（items=[{line, expect_sha256_prefix}] 行号+内容 SHA256 前缀双因子对账，或 [{match}] 片段定位；path 必填锁死单档案；任一失配出全量失配清单整体拒执行；★默认只出预演（将删条目全文+行号+SHA+bytesDelta），confirm:true 才按行号倒序真删，每文件自动留 .bak；expect 的 SHA256 口径=该行内容**不含尾换行**；match 片段含时间戳样式（如「22:2x」、纯日期时刻）会走时间戳模糊匹配可能二义——定位片段避开时间戳开头用正文独特文字，撞多条时回执带候选行详情直接改锚点）；annotate 批量订正（items=[{match|line, expect?, append_text}]，在定位条目正文末尾追加订正句不是新条目，C 档批量补证据引用用，同一套预演对账；★默认只出预览（逐条 目标定位+原文+追加后全文+bytesDelta），confirm:true 才写入——与 edit/forget/batch-delete 同款 preview-confirm 三段式）；triage 三档预筛（只读零写入，对指定档案逐条产出 A 版本交付/B 教训类/C 状态过时/模糊带候选表，带分档理由与置信度，特征词启发式是预筛不是终审，动刀永远走 batch-delete/annotate 人工确认）。session-tail 会话列表查看（2026-12-29 轻量版，只读）：只搜明面上的元数据（名称/标题、session id、最后活动时间），按最后活动倒序，绝不解压或解析会话正文、不取尾部摘录/轮数/agentPreset——topN 调数量（默认 10，上限 200），query 按名称（标题或 id）关键词过滤。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            action: {
              type: 'string',
              enum: ['tree', 'read', 'move', 'index', 'forget', 'edit', 'find-docs', 'read-docs', 'write-docs', 'clean', 'schema', 'rules-edit', 'rules-forget', 'index-check', 'index-edit', 'suggest-path', 'baks', 'check', 'check-docs', 'graft', 'sanitize', 'size', 'batch-delete', 'annotate', 'triage', 'session-tail', 'regex-replace'],
              description: 'tree=看家底（核心条数+全部分类文件+规则/索引大小；rules 字符超注入上限 8000 与 index 裸行/循环描述超量会带 ⚠ 体检提示，只报信（字节超但字符没超只中性展示，不报警）；还报核心最长 5 条条目 topEntries 供瘦身决策；only:"warn"=只吐有预警的档案并按一级分类折叠，省 token）；read=读一个档案（path："core"=核心、"rules"/"规则"=规则文件、"index"/"索引"=索引文件，或分类路径；offset/limit 或 range="起-止" 读行区间，大档案亲读不灌爆上下文；tail=N=接手视图，取最新 N 条条目（时间倒序，带行号+时间戳+40字摘要），P3 2026-12-12；topic="主题"=跨档案主题聚合——捞同主题条目按时间升序合并，不造索引，P3 2026-12-09）；move=把一条记忆挪窝（match + 可选 path=来源，省略=核心；to=去向，"core"=进核心、"rules"=升为规则——升格前有查重闸门，与 rules.md 现有段落疑似重复会中止并列候选，确认不是同一规则传 override: true 强制追加；暂不开放 "index"；撞多条列 moveCandidates 用 which 挑，批量搬多条用 matches 数组（与 match 互斥，全部匹配成功才开写）；index=重写记忆索引 index.md（content，"- 路径：这里放什么"一行一个二级分类，不塞原文内容）；forget=删掉一条记忆（match 可以是内容片段、时间戳或 "时间戳+内容"，也可以直接给 line 行号；match 命中多条时只列候选、用 which 挑，一次只删一条；默认只预览，confirm:true 才真删）；edit=编辑单条记忆正文（match 或 line 定位 + content 新正文整条替换，时间戳保留原值、可选 new-time 换，命中多条列候选不猜；文件其余字节一个不动；默认只预览，confirm:true 才真写）；rules-edit=编辑 rules.md 的一个段落（match 按段落开头文字匹配或 line 行号定位，命中多条列候选不猜；mode：replace（默认）=整段替换——连续非空非注释非标题行算一段、列表行全在段内，范围比直觉大，不传 confirm:true 只返回预览（将替换的行区间+原段全文+bytesDelta）不落盘、confirm:true 才真写；append-after=锚段后插新段、insert-before=锚段前插新段，锚段一字不动；文件其余字节不动、schema 头和文件头注释块不属于任何段落不可误伤；SHA256 前后对账，自动 .bak 备份）；rules-forget=删除 rules.md 的一个段落（同 rules-edit 的定位与候选机制，删除后报告被删原文全文留痕）；index-check=对账 index.md 与 memories/ 目录树（孤儿/死链/裸行/循环描述/重复近重复，只报不改；孤儿分两档：父档案括号内提及的设计性省略归 designMention 不算孤儿、完全未提及才是真孤儿；近重复组带【孪生待并】标注——路径仅差一字符/词序颠倒且某行简述含"待并入"）；index-edit=按路径定位索引单行改简述（brief）/何时翻（when），其余行字节不动，命中多行报候选不猜；suggest-path=只读归属建议（content 给待写内容或关键词，按 memories/ 目录树 + 索引简述/何时翻做分词重合打分，top-3 候选带路径/索引行原文/现有条目数；无命中明说并给新建或 <kind>/杂记 建议；绝不写文件）；read-docs=只读记忆根 docs/ 目录树下的记忆文档（path 相对 docs/，如 "shared/hearts" 或 "manuals"；工程文件/日志/系统路径一律拒绝——硬边界，不是通用文件读取器）；write-docs=写记忆文档（与 read-docs 共用同一硬边界：只写记忆根 docs/ 树内，path 相对 docs/，工程文件/日志/系统路径/穿越/父目录不存在照拒——绝不顺手造目录树；按场景用：新建=直接给 path+content 全文，无需先 read-docs；覆盖已有文档=无片段模式时须先 read-docs 读全文再以 content 整体重写；默认只返回预览，confirm:true 才真写——原子落盘、目标已存在自动留 .bak-时间戳 备份、写后回报 SHA256；fragment:true 时走片段替换：match 定位文档内连续子串、content 只给新片段，默认预览（旧/新片段+上下文）confirm:true 才落笔，命中多次或替换后整文档为空拒绝，其余字节与 SHA 前后对账）；clean=清理分类档案里的非条目垃圾（path 必填，只能指 memories/ 下的分类档案；默认只出 willPurge 预览：将删行区间+每段首末行原文+形态分类+是否超 32 行续行上限，confirm:true 才真清——预览先行、亲读再动刀；清法照旧：保留条目行与结构行、疑似条目续行不删（1.28.0 口径），先在同目录留 .bak-时间戳 备份，无变化一字不动）；baks=备份管家（列全部 .bak-*：按目标分组、时间、字节；prune:true 按轮换纪律每个目标只留最新一份，删前逐文件核对备份名形状，绝不碰非备份文件）；check=可疑条目检测（只报不删：光杆条目"继续/…总账："、模型腔条目、超长条目（>1200字节，带 hasDocs 双胞胎判定：false=无 docs 本尊先提炼再瘦身排前面、true=缩指路就安全；含留观/到期/复议到期扫描 reviewDues）；按 path 全库或单档案扫；clean 只管非条目，条目内的病只有 check 能报）；check-docs=条目内引用体检（扫全部条目正文的 docs/… 引用，记忆根 docs/ 与其父目录 docs/ 两类根都验，报 file/line/引用/存在性，缺件标死链；空白截断的引用走前缀试探——唯一命中算存活给全名、多命中标 ambiguous 列候选带置信度高/中/低；条目带【设备】标记且两类根无此件的判他机本地 deviceLocal 不算死链；无标记但正文裸提设备词或引用名含他机主题词的降级 suspectForeign 疑似他机档（启发证据，不算真死链，人工终裁）；docs-roots.json 可配 foreignDocRoots 豁免根——引用在其下本机盘真实命中才豁免归他机档不报死链（判据保守，与 extraRoots 分开：extraRoots=纳入验证转活、foreignDocRoots=豁免改分档）；只报不修）；graft=接骨配对提议（只报不动刀：bare 条目 ↔ .bak-* 候选正文段三重打分〔同档案+时间戳+docs 指路〕，列头行/身段/依据/置信度；确认后本体自己走 edit+clean 落刀，graft 零写入）；schema=给三文件补 `<!-- schema: v2 -->` 头标记（默认三个都补，可选 path 限定 "core"/"rules"/"index" 单个；已有标记自动跳过、幂等，只插这一行不改任何现有字节）。rules-edit / rules-forget / index-edit 这三个写动词只允许落盘到 rules.md / index.md，绝不碰 memory.md 和 memories/ 下的档案；写入走临时文件+rename 原子落盘、改前自动 .bak-时间戳 备份、schema 头原样保留、报告改动前后 SHA256 与字节差）；size=只读体积盘点任意记忆目录（纯 Node 标准库、零外挂脚本；root 不传按系统默认 Windows=F:\\阿依娅伊\\记忆 / Android proot=/sdcard/1/dsh/aiyayi-memory，top 默认30上限500、thresholdBytes 默认1048576；输出四块=顶层分解+全树总计/最大N单文件/docs·logs·memories小结/异常标注.bak·.tmp·超阈值，末尾 JSON_SUMMARY 单行；只 readdir/stat 不写删移）。',
            },
            match: {
              type: 'string',
              description:
                'move/forget/edit 用：那条记忆的独特片段。forget/edit 还认时间戳——`2026-11-13 12:50`、只写 `12:50`、带秒的 `2026-11-13T12:50:33` 都能对上（显示层只到分钟，存储层可能有秒/T 分隔/全角）。也可以写「时间戳 + 内容片段」。命中多条时只列候选，用 which 挑，一次只动一条。move 撞多条同样列候选（moveCandidates）+ which 挑；批量搬多条用 matches 数组（与 match 互斥）。rules-edit/rules-forget 用：match 按 rules.md 段落开头文字匹配（精确优先、其次包含；模糊命中多条列候选不猜，也认 line 行号定位段落）。edit fragment:true 时：match=定位条目的片段（须同时是该条目正文里的连续子串，即待替换片段；命中多条列候选不猜，条目内命中多次拒绝）。write-docs fragment:true 时：match=目标文档内要替换的连续子串（文档内命中多次拒绝并列出字符位，0 命中拒绝）。',
            },
            fragment: {
              type: 'boolean',
              description: 'edit / write-docs 用：true=片段替换模式——edit 里 match 定位条目、content 替换条目内那一截片段（其余字节与时间戳不动，超长条目"改一句不用整条重打"）；write-docs 里 match 是目标文档内的连续子串、content 只给新片段（其余字节不动，改文档一小截不用读全文重写）。护栏一致：片段命中多次拒绝、替换后整条/整文档为空拒绝、默认预览（旧/新片段+上下文 ±30 字节）confirm:true 才落笔、SHA256 前后对账+.bak 备份。缺省 false=整条/整文替换；edit 片段模式与 matches/new-time/line 互斥。',
            },
            matches: {
              type: 'array',
              items: { type: 'string' },
              description: 'move/edit 用（move=1.28.0 批量搬；edit=2026-12-08 PC1 批量接骨）：片段数组；与 match 互斥（同传报错）。先全部匹配后统一落笔——任一片段失配或撞多条整体不动，一个字节都不写。edit 批量把同一 content 应用到全部命中条，返回逐条报（file/line/新旧摘要）。',
            },
            mode: {
              type: 'string',
              description: 'rules-edit 用（1.28.0；meta=1.30.5）：replace（默认）=整段替换；append-after=锚段后插空行+新段（锚段一字不动）；insert-before=锚段前插新段+空行；meta=头注释块（<!-- --> 元规则/使用契约区）整块替换——只动注释区文字、schema: v2 标记行焊死原位保留（正文里不要再写标记行），SHA256 对账+.bak 同现行规矩。replace 不传 confirm:true 时只返回预览（将替换的行区间+原段全文+bytesDelta），confirm: true 才真写；meta 同款先预览后 confirm。',
            },
            confirm: {
              type: 'boolean',
              description: 'rules-edit 用（1.28.0）：mode 为 replace（默认）时，true 才真正落盘整段替换；不传或 false 只返回 willReplace 预览（行区间+原段全文+bytesDelta），防误吞锚段。append-after/insert-before 不需要 confirm。write-docs 用：true 才真写（整文或 fragment 片段模式都先预览；原子落盘+已存在自动 .bak-时间戳 备份+回报 SHA256）；不传或 false 只返回预览、一个字节不落盘。edit/forget 用（2026-12-12 防呆闸）：单条 edit、批量 edit、forget 一律先预览不落盘——不传或 false 返回即将整条替换/删除的全文+文件+行号+时间戳+SHA256前缀+bytesDelta；confirm:true 才真写。annotate 用（2026-12-25 防呆闸补齐）：同款三段式——不传或 false 只出预览（逐条 目标定位+原文+追加后全文+bytesDelta），confirm:true 才批量写入。',
            },
            path: {
              type: 'string',
              description:
                'read/move/forget/edit/clean/check 用：分类路径（深度不限）；省略或 "core" 代表核心记忆；read 还认 "rules"/"规则"（规则文件）与 "index"/"索引"（索引文件）。forget/edit 省略 path 时会搜核心 + 全部分类档案（绝不碰 rules.md / index.md；只列候选，不猜着改）。clean 的 path 必填且只能指分类档案（core / rules / index 与各级目录内 index.md 都会被拒绝）。index-edit 用：path 指索引行的分类路径（如 "用户/口味"）。read-docs/write-docs 用：docs/ 目录树下的相对路径（如 "shared/hearts" 或 "manuals"），越出 docs/ 一律拒绝。find-docs 用（1.34.5）：限定 docs/ 下的子目录（如 "shared"、"manuals"），省略=全 docs/ 树（扫文本类文档：无后缀/.md/.txt 等，跳 .bak-* 与二进制）。regex-replace 用（1.37.2）：范围为 "rules"/"规则"/"rules.md"=rules.md、"index"/"索引"/"index.md"=index.md、docs:true 时=docs/ 子目录、省略或分类路径=memories/ 子树；规则/索引整行都是匹配对象（无条目头），schema 头注释行不在 allowHeader 保护范围、正则默认可命中——替换规则/索引正文时请把模式写窄。schema 用：可选，"core"/"rules"/"index"（或"核心"/"规则"/"索引"）限定只补那一个文件，省略=三个都补。',
            },
            to: { type: 'string', description: 'move 用：去向。分类路径、"core" 表示升入核心记忆、"rules" 表示升为规则（落成普通段落，不再是条目；升格前有查重闸门，疑似重复会中止并列候选段落）。暂不开放 "index"。' },
            kind: { type: 'string', enum: KINDS, description: 'move 进核心时用：那条记忆的类别（用户/关系/我/事情），不填算"事情"（批量 matches 同样适用，全部按这个类别补前缀）。' },
            content: { type: 'string', description: 'index 用：新的索引全文，整体写进 index.md。edit 用：那条记忆的新正文（整条替换，不带 "- [时间]" 前缀；时间戳保留原值）。edit fragment:true 用（1.34.5）：替换进去的新片段文本（只换 match 在条目内命中的那一截）。rules-edit 用：mode=replace（默认）时是整段新正文；mode=append-after/insert-before 时是**要插入的新段**（锚段不动）。rules-forget 用不到。suggest-path 用：待写条目的正文或关键词（只读建议，不写入）。write-docs 用：默认（fragment 非 true）是要写入 docs/ 记忆文档的全文（新建直接给、覆盖已有先 read-docs 读全文）；fragment:true 时只给要替换进去的新片段文本。默认预览不落盘，confirm:true 才真写。一行一个二级分类的列表项，如 "- 用户/口味：饮食偏好、忌口"；不塞条目原文或文件级指向。' },
            which: {
              type: 'integer',
              description: 'move/forget/edit/rules-edit/rules-forget/index-edit 用：命中多条时挑第几条（候选序号，从 1 开始）。不传又有多条命中时只列候选、一条不动。',
            },
            line: {
              type: 'integer',
              description: 'forget/edit 用：直接按文件行号定位（1 起，按 path 指向的文件算；不写 path 就是核心记忆）。edit 的 line 是严格定向——越界/非条目行直接拒，绝不退化子串；line+match 同传是 AND 双因子（该行必须真的含 match），建议同时带 expect 内容哈希前缀防行号漂移，超长条目按纪律用 forget+remember 整条重写。rules-edit/rules-forget 用：按 rules.md 文件行号定位段落（落在哪段算哪段；头注释块与 schema 标记不在段落区间里，指定那儿会报错不猜）。',
            },
            'new-time': {
              type: 'string',
              description: 'edit 可选：把那条记忆的时间戳换成新的（"2026-11-30 21:30"）；不传 = 保留原时间戳。',
            },
            override: {
              type: 'boolean',
              description: 'move to:"rules" 用：查重闸门命中嫌疑段落时，确认不是同一规则就传 true 强制追加。baks prune 用（PA 2026-12-08）：语义引用闸拦下的被引用底档，确认"是陈年旧底"时传 true 强制放行删除（放行留痕 overriddenBaks）；不传 = 命中即拦。',
            },
            brief: {
              type: 'string',
              description: 'index-edit 用：该索引行的新简述（"- 路径：这里放什么"里"这里放什么"那截）；留空 = 沿用原简述。',
            },
            when: {
              type: 'string',
              description: 'index-edit 用：该索引行的新"何时翻"场景（｜何时翻：后面那截）；留空 = 沿用原值。',
            },
            only: {
              type: 'string',
              description: 'tree 用（PB4）：传 "warn" 只吐有预警的档案并按一级分类折叠（结构化 treeGrouped 照给，detail 省 token）；不传 = 全量清单。',
            },
            topN: {
              type: 'integer',
              description: 'check 用（R3-c，2026-12-09 收尾轮）：传了就按字节降序排（先啃最大的，PC2 权重兜底）并只显前 N 条（上限 500）；不传 = 保持原有顺序与输出，行为零变化。session-tail 用：列出最近几条主会话（默认 5，上限 200）。',
            },
            offset: {
              type: 'integer',
              description: 'read 用（PB2）：起始行号（1 起，全文行号，与 forget/edit 的 line 同口径）；与 range 互斥。',
            },
            limit: {
              type: 'integer',
              description: 'read 用（PB2）：读几行（从 offset 起，或缺省 offset=1）；与 range 互斥。find-docs 用（1.34.5）：候选最多返回几条，默认 20、上限 50。session-tail 用：topN 的别名，列出最近几条主会话（默认 5，上限 200）。',
            },
            range: {
              type: 'string',
              description: 'read 用（PB2）："起-止"（如 "50-99"），1 起含两端；与 offset/limit 互斥。大档案亲读中段用这个，不灌爆上下文。',
            },
            query: {
              type: 'string',
              description: 'find-docs 用（1.34.5）：关键词/文件名片段/日期锚点，多词空格分隔 = AND 语义，单词内支持子串。例："台账 引用网"、"20261204"、"管家计划"。与 regex 互斥（2026-12-24：给 regex 就走正则逐行检索）。session-tail 用：按会话名称（标题或 id）大小写不敏感子串过滤，只筛明面元数据、不解会话正文。',
            },
            topic: {
              'type': 'string',
              description:
                'read 用（P3，2026-12-09 检索优化轮）：主题聚合——非空时跨核心+全部分类档案捞同主题条目（关键词子串匹配，复用 recall 同一套打分词），按时间戳升序合并返回；只读不写、不造索引不建缓存。与 offset/limit/range 互斥；path 有值时只在该子树（+核心）里捞。返回加 path="topic:<主题>" 与 detail 里的 timeline 聚合视图。',
            },
            topicLimit: {
              type: 'integer',
              description: 'read 用（P3）：topic 聚合最多返回几条，默认 40、上限 200。',
            },
            tail: {
              type: 'integer',
              description: 'read 用（P3 2026-12-12）：接手视图——取档案最新 N 条条目（按文件尾部，时间倒序），每条带行号+时间戳+前40字摘要；上限 200。与 offset/limit/range/topic 互斥；不改存储格式、只读零写入。大档案新会话接手用这个，不必 read range 末尾手拼。',
            },
            prune: {
              type: 'boolean',
              description: 'baks 用（PB3）：true=按轮换纪律每个目标只留最新一份备份，其余删掉（删前逐文件核对备份名形状）；不传 = 只列清单。prune 删前过语义引用闸（PA：被记忆库文本字面引用的备份拦下不删，override: true 才强制放行）。',
            },
            scope: {
              type: 'string',
              description: 'sanitize 用（PF）：留参兼容位——清洗范围实际走 path（分类路径 / core / rules / index / "all" 全库）；path 必填，本字段仅作别名透传，不必填。',
            },
            root: {
              type: 'string',
              description: 'size 用：要盘点的目录绝对路径；不传按系统自动判定——Windows 默认 F:\\阿依娅伊\\记忆，Android proot 默认 /sdcard/1/dsh/aiyayi-memory。',
            },
            top: {
              type: 'integer',
              description: 'size 用：全树最大单文件排行取前几名（默认 30，上限 500）。注意：suggest-path 也复用这个字段名做 top 候选输出。',
            },
            thresholdBytes: {
              type: 'integer',
              description: 'size 用：超大单文件阈值字节数（默认 1048576 = 1 MiB，二进制口径）。',
            },
            regex: {
              type: 'string',
              description: '正则模式串。recall/find-docs 用（2026-12-24）：与 query 互斥，正则匹配条目正文/docs 全文（替代关键词打分）；长度上限 500 字符，编译失败给友好报错。regex-replace 用：要查找替换的正则（同上限；支持捕获组）。ReDoS 防护：编译+执行全程 try-catch，执行竞速 2s 超时护栏。',
            },
            replacement: {
              type: 'string',
              description: 'regex-replace 用：替换文本，支持 $1/$2 捕获组引用与 $&（整段命中）。必填（regex-replace 动作）。',
            },
            flags: {
              type: 'string',
              description: 'regex/regex-replace 用：正则标志，默认 "u"；只放行 i/g/m/s/u 子集（防 diag/y 等 exotic 标志），重复标志自动去重。regex-replace 默认补 g（全局替换）。',
            },
            allowHeader: {
              type: 'boolean',
              description: 'regex-replace 用：默认 false=保护「- [时间戳]」条目头前缀不被正则吃掉（前缀被毁=条目行损坏）；true 才允许正则触到头部（慎用）。',
            },
            items: {
              type: 'array',
              description: 'batch-delete 用（P1）：[{line, expect_sha256_prefix}]（行号+该行内容 SHA256 前缀双因子，防行号漂移）或 [{match}]（片段定位，命中多条算失配）；annotate 用（P2）：[{match|line, expect_sha256_prefix?, append_text}]。全量预演-对账通过才执行，任一失配出全量失配清单整体拒执行。★expect 口径（2026-12-20 校准）：SHA256 对该行内容计算、不含尾换行（digest 前不带 \n）。★match 防二义（2026-12-20 实测两案）：片段含时间戳样式（纯日期时刻如 2026-12-04 15:31、或「22:2x」这类能被当时间的头）会走时间戳模糊匹配（拆成「时间戳+内容」或纯时间戳比对），可能撞上正文里引用同时刻的其他条目——定位片段尽量避开时间戳开头、用正文独特文字；batch-delete 默认只出预演（将删全文+行号+SHA+bytesDelta），confirm:true 才真删；annotate 同款——默认只出预览（逐条 目标定位+原文+追加后全文+bytesDelta），confirm:true 才写入。',
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  line: { type: 'integer', description: '档案文件行号（1 起）。' },
                  match: { type: 'string', description: '片段定位（与 line 二选一；命中多条算失配不猜）。' },
                  expect_sha256_prefix: { type: 'string', description: '该行内容 SHA256 前缀（≥8 位 hex 小写；给了就逐条验形，防"这行不是我以为的那条"）。' },
                  append_text: { type: 'string', description: 'annotate 专属：要追加的订正句（拼在该条目正文末尾，不是新条目）。' },
                },
              },
            },
          },
          required: ['action'],
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              done: { type: 'boolean' },
              detail: { type: 'string' },
              // 2026-12-12 防呆闸：edit/forget 预览态标记（true=只预览未落盘）。
              preview: { type: 'boolean', description: 'edit/forget 写前预览闸门：true=本次只预览、一个字节都没写；confirm:true 的真写回执不带此字段。' },
              // 2026-12-25 annotate 预览闸补齐：预演回执声明（同 1.34.5 regex-replace
              // 实现/描述/回执三者一致口径；batch-delete 1.34.1 起同形字段此番一并补声明）。
              stage: { type: 'string', description: 'batch-delete/annotate 预览态标记：stage="preview"=本次只预演、一个字节没动；confirm:true 的真写回执不带此字段。' },
              previews: {
                type: 'array',
                description: 'batch-delete/annotate 预览用：逐条计划（file/line/time/sha12/head/bytes/fullText；annotate 另带 afterText/bytesDelta——追加后全文与该条字节增量）。',
                items: {
                  type: 'object', additionalProperties: false,
                  properties: {
                    file: { type: 'string' },
                    line: { type: 'integer' },
                    time: { type: 'string' },
                    sha12: { type: 'string' },
                    head: { type: 'string' },
                    fullText: { type: 'string' },
                    afterText: { type: 'string', description: 'annotate 专属：追加后的整条新文本。' },
                    bytesDelta: { type: 'integer', description: 'annotate 专属：该条追加后字节增量。' },
                    bytes: { type: 'integer', description: 'batch-delete 专属：将删条目字节数。' },
                  },
                  required: ['file', 'line', 'time', 'sha12', 'head', 'fullText'],
                },
              },
              // 2026-12-24 regex-replace 回执声明（同 1.34.5 fragment 修法：
              // 实现/描述/回执三者一致，防 additionalProperties:false 判 invalid）。
              summary: { type: 'string', description: 'regex-replace 用：命中/落盘情况一句话（预演带"未落盘"标注）。' },
              totalHits: { type: 'integer', description: 'regex-replace 用：全部文件命中总处数。' },
              filesChanged: { type: 'integer', description: 'regex-replace 用：涉及文件数。' },
              changed: {
                type: 'array',
                description: 'regex-replace 真写回执（confirm:true 才有）：逐文件改动清单（file/abs/hits）。',
                items: {
                  type: 'object', additionalProperties: false,
                  properties: {
                    file: { type: 'string' },
                    abs: { type: 'string' },
                    hits: { type: 'integer' },
                  },
                  required: ['file', 'abs', 'hits'],
                },
              },
              // regex-replace 预演回执（confirm 未给）：逐文件命中预演（file/abs/hits[]）。
              previewList: {
                type: 'array',
                description: 'regex-replace 用（预演才有）：预演清单，逐文件命中行号+改前/改后摘录。',
                items: {
                  type: 'object', additionalProperties: false,
                  properties: {
                    file: { type: 'string' },
                    abs: { type: 'string' },
                    hits: {
                      type: 'array',
                      items: {
                        type: 'object', additionalProperties: false,
                        properties: {
                          line: { type: 'integer' },
                          before: { type: 'string' },
                          after: { type: 'string' },
                        },
                        required: ['line', 'before', 'after'],
                      },
                    },
                  },
                  required: ['file', 'abs', 'hits'],
                },
              },
              // 1.34.5 修（edit fragment 值校验炸）：fragment:true 真写回执带这段
              // 旧/新片段+字节位，此前实现吐了但 output schema 没声明 →
              // 宿主 additionalProperties:false 直接判 invalid output。补上声明让
              // 描述/实现/回执三者一致（保留这个有用的回执，比删字段更好）。
              fragment: {
                type: 'object', additionalProperties: false,
                properties: {
                  oldFragment: { type: 'string', description: '被替换掉的旧片段原文。' },
                  newFragment: { type: 'string', description: '替换进去的新片段原文。' },
                  position: { type: 'integer', description: '旧片段在该条目/文档里的字符位（0 起）。' },
                  hits: { type: 'integer', description: '片段命中次数（多次命中拒绝时一并列出）。' },
                },
                required: ['oldFragment', 'newFragment', 'position'],
              },
              // 以下三个是 1.6.x 新增的「档案健康度可见」，只加不改老的 done/detail。
              // tree 用：
              coreHealth: HEALTH_SCHEMA,
              topEntries: {
                type: 'array',
                description: 'tree 用（1.28.0 P6）：核心记忆最长的 5 条条目（time+前 20 字+bytes，按字节数降序），瘦身决策直接看谁最大，不用全文 read。',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    time: { type: 'string', description: '条目时间戳原文。' },
                    head: { type: 'string', description: '内容前 20 字。' },
                    bytes: { type: 'integer', description: '该条目行的字节数（trim 后，UTF-8）。' },
                  },
                  required: ['time', 'head', 'bytes'],
                },
              },
              tailEntries: {
                type: 'array',
                description: 'read 用（P3 2026-12-12）：tail=N 接手视图的最新 N 条条目（行号/时间戳/类别/40字摘要），时间倒序。',
                items: {
                  type: 'object', additionalProperties: false,
                  properties: {
                    line: { type: 'integer', description: '条目行号（1 起，与 forget/edit 的 line 同口径）。' },
                    time: { type: 'string', description: '条目时间戳原文。' },
                    kind: { type: 'string', description: '条目类别（用户/关系/我/事情），可能为空。' },
                    head: { type: 'string', description: '时间戳+前 40 字摘要。' },
                  },
                  required: ['line', 'time', 'kind', 'head'],
                },
              },
              files: {
                type: 'array',
                description: 'tree 用：每个分类档案的健康度。',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    path: { type: 'string' },
                    health: HEALTH_SCHEMA,
                  },
                  required: ['path', 'health'],
                },
              },
              // read 用：
              path: { type: 'string' },
              health: HEALTH_SCHEMA,
              // forget 用（1.6.2 精确定位）：新增字段全部在此声明——
              // 宿主对输出也做 schema 校验（additionalProperties:false 多一个键就被拒）。
              matchedBy: {
                type: 'string',
                description: 'forget 用：这次靠什么定位的——substring / timestamp / timestamp+content / quote-normalized（P5 引号/全半角归一化命中）/ line / none。',
              },
              removedFrom: { type: 'string', description: 'forget 用：删掉的那条在哪个档案（core 或分类路径）；没删时为空串。' },
              searched: {
                type: 'array',
                items: { type: 'string' },
                description: 'forget/edit 用：这次找过的文件（core 或分类路径），0 命中时用它说明"在哪些文件找的"。session-tail 用：扫过的会话库根。',
              },
              note: {
                type: 'string',
                description: 'session-tail 用：补充说明（如扫描根缺失/降级提示），无则空串。',
              },
              sessions: {
                type: 'array',
                description: 'session-tail 用（2026-12-30 提速版）：跨工作区最近主会话列表（按最后活动倒序，默认 5 条），每条只含 id/workspace/title/lastActive（名称、id、最后活动时间）；只查主会话、不查子代理会话，只搜明面元数据，不解会话正文、无尾部摘录/轮数/agentPreset。只读，不改会话。',
                items: {
                  type: 'object', additionalProperties: false,
                  properties: {
                    id: { type: 'string' },
                    workspace: { type: 'string' },
                    title: { oneOf: [{ type: 'string' }, { type: 'null' }] },
                    lastActive: { oneOf: [{ type: 'string' }, { type: 'null' }] },
                  },
                  required: ['id', 'workspace', 'title', 'lastActive'],
                },
              },
              editedFrom: {
                type: 'string',
                description: 'edit 用：改掉的那条在哪个档案（core 或分类路径）；没改时为空串。',
              },
              candidates: {
                type: 'array',
                items: FORGET_CANDIDATE_SCHEMA,
                description: 'forget 用：命中多条时一条都没删，候选列在这里；用 which 指定序号再调一次。成功删除后这里是剩下的副本。',
              },
              nearMatches: {
                type: 'array',
                items: FORGET_CANDIDATE_SCHEMA,
                description: 'forget 用：0 命中时按空白/标点/全半角归一化后的近似命中（只提示，没删任何东西）。',
              },
              // clean 用（1.14.0）：清完的客观数字与备份位置，只加不改老的 done/detail。
              beforeBytes: { type: 'integer', description: 'clean 用：清理前文件字节数（UTF-8）。' },
              afterBytes: { type: 'integer', description: 'clean 用：清理后文件字节数（无变化时与 beforeBytes 相同）。' },
              beforeEntries: { type: 'integer', description: 'clean 用：清理前解析出的条目数（与 tree/read 同一套口径）。' },
              afterEntries: { type: 'integer', description: 'clean 用：清理后解析出的条目数（条目行全部保留，正常应与 beforeEntries 相同）。' },
              removedLines: { type: 'integer', description: 'clean 用：删掉的非条目垃圾行数；0 = 没动文件、也没留备份。' },
              backupPath: { type: 'string', description: 'clean/rules-edit/rules-forget/index-edit/sanitize/write-docs 用：同目录时间戳备份（.bak-YYYYMMDD-HHMMSS）的绝对路径；没动文件时为空串。' },
              // rules/index 管理动词（1.26.0）：新增字段全部在此声明（宿主对输出
              // 做 schema 校验，additionalProperties:false 多一个键就被拒）。
              beforeSha256: { type: 'string', description: 'rules-edit/rules-forget/index-edit 用：改动前文件 SHA256（hex）。' },
              afterSha256: { type: 'string', description: 'rules-edit/rules-forget/index-edit 用：改动后文件 SHA256（hex）。' },
              bytesDelta: { type: 'integer', description: 'rules-edit/rules-forget/index-edit 用：改动后字节数减改动前字节数。' },
              warning: { type: 'string', description: 'rules-edit/rules-forget 用（软闸门，A4③ 1.30.5）：本会话未先 read 读过 rules.md 就直接写时带一句提醒（不阻断只提示"编辑前先读元规则与现状"）；读过则无此键。' },
              sha256: { type: 'string', description: 'write-docs 用：写入内容（=落盘后文件）的 SHA256（hex）；预览阶段 = 待写内容的 SHA256。' },
              targetPath: { type: 'string', description: 'write-docs 用：目标文件的绝对路径（预览/真写都带，防手滑看错落点）。' },
              bytes: { type: 'integer', description: 'write-docs 用：待写入/已写入内容的字节数。' },
              existed: { type: 'boolean', description: 'write-docs 预览用：目标文件此前是否已存在（true=真写时会先留 .bak 再覆盖）。' },
              beforeSha256: { type: 'string', description: 'write-docs fragment 真写用：替换前整份文档的 SHA256。' },
              ruleCandidates: {
                type: 'array',
                description: 'rules-edit/rules-forget 用：命中多个段落时一条都没动，候选列在这里（区间/开头预览/截断全文）；用 which 指定序号再调一次。',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    lineStart: { type: 'integer', description: '段落起始行号（1 起，含）。' },
                    lineEnd: { type: 'integer', description: '段落结束行号（含）。' },
                    head: { type: 'string', description: '段落开头预览（squash 后前 40 字）。' },
                    text: { type: 'string', description: '段落全文（超 200 字截断）。' },
                  },
                  required: ['lineStart', 'lineEnd', 'head', 'text'],
                },
              },
              removedText: { type: 'string', description: 'rules-forget 用：被删段落的原文全文（留痕）；没删时为空串。' },
              indexCandidates: {
                type: 'array',
                description: 'index-edit 用：无此行时的近似行 / 多行命中时的重复行，一条都没动；用 which 指定序号再调一次。',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    line: { type: 'integer', description: 'index.md 里的行号（1 起）。' },
                    path: { type: 'string', description: '该行的分类路径。' },
                    raw: { type: 'string', description: '该行原文。' },
                  },
                  required: ['line', 'path', 'raw'],
                },
              },
              orphans: { type: 'array', items: { type: 'string' }, description: 'index-check 用：目录树有档案、索引完全未提及（真孤儿）的分类路径列表；父档案括号内提及的设计性省略归 designMention，不算孤儿。' },
              designMention: {
                type: 'array',
                description: 'index-check 用（第五轮第二批，case 1）：目录树有档案、索引无完整路径行，但在父档案索引行的括号/列举里被提及（本库"主索引只列高层、深层子档案写父行括号里"的方言，深度不限）——设计性省略，不算孤儿。',
                items: {
                  type: 'object', additionalProperties: false,
                  properties: {
                    path: { type: 'string', description: '被提及的档案分类路径。' },
                    parentLine: { type: 'integer', description: '提及它的索引行号（1 起）。' },
                    parentPath: { type: 'string', description: '提及它的父分类路径。' },
                    raw: { type: 'string', description: '提及它的索引行原文。' },
                  },
                  required: ['path', 'parentLine', 'parentPath', 'raw'],
                },
              },
              twinPending: {
                type: 'array',
                description: 'index-check 用（第五轮第二批，case 1）：标注"孪生待并"的近重复组（组内路径 join ">"，如 "事情/dsh-aiyayi插件>事情/dshaiyayi插件"）——两组路径仅差一个插入字符或词序颠倒、且其中一行索引简述含"待并入/待并"。只报不做合并。',
                items: { type: 'string' },
              },
              dead: {
                type: 'array',
                description: 'index-check 用：索引有行、档案不存在的死链。',
                items: {
                  type: 'object', additionalProperties: false,
                  properties: { line: { type: 'integer' }, path: { type: 'string' }, raw: { type: 'string' } },
                  required: ['line', 'path', 'raw'],
                },
              },
              bare: {
                type: 'array',
                description: 'index-check 用：自动登记但无简述的裸行。',
                items: {
                  type: 'object', additionalProperties: false,
                  properties: { line: { type: 'integer' }, path: { type: 'string' }, raw: { type: 'string' } },
                  required: ['line', 'path', 'raw'],
                },
              },
              circular: {
                type: 'array',
                description: 'index-check 用：简述与路径同文、零信息量的循环描述行。',
                items: {
                  type: 'object', additionalProperties: false,
                  properties: { line: { type: 'integer' }, path: { type: 'string' }, raw: { type: 'string' } },
                  required: ['line', 'path', 'raw'],
                },
              },
              duplicateGroups: {
                type: 'array',
                description: 'index-check 用：同路径多行的重复组。',
                items: {
                  type: 'array',
                  items: {
                    type: 'object', additionalProperties: false,
                    properties: { line: { type: 'integer' }, path: { type: 'string' } },
                    required: ['line', 'path'],
                  },
                },
              },
              nearDuplicateGroups: {
                type: 'array',
                description: 'index-check 用：路径互为前缀包含的近重复组。',
                items: {
                  type: 'array',
                  items: {
                    type: 'object', additionalProperties: false,
                    properties: { line: { type: 'integer' }, path: { type: 'string' } },
                    required: ['line', 'path'],
                  },
                },
              },
              moveCandidates: {
                type: 'array',
                description: 'move 用（1.28.0）：match 命中多条时一条都没挪，候选列在这里（档案/行号/时间戳/摘要，与 forget/edit 同口径）；用 which 指定序号再调一次。',
                items: FORGET_CANDIDATE_SCHEMA,
              },
              top: {
                type: 'array',
                description: 'suggest-path 用：相似度 top 候选（≤3），每个带路径/文件/条目数/索引行原文/得分（PD 2026-12-08 起为 IDF+字段加成+长度归一后的加权分，2 位小数）。',
                items: {
                  type: 'object', additionalProperties: false,
                  properties: {
                    path: { type: 'string' },
                    file: { type: 'string' },
                    entries: { type: 'integer' },
                    indexLine: { type: 'string' },
                    score: { type: 'number', description: '加权分（IDF×字段加成÷√token 总量，2 位小数）。' },
                  },
                  required: ['path', 'file', 'entries', 'indexLine', 'score'],
                },
              },
              noMatch: { type: 'boolean', description: 'suggest-path 用：true = 无现成归属（top 无命中），看 advice。' },
              // 2026-12-07 第二轮（PB1/PB4/PB3/PB5）新增字段——
              // 宿主对输出做 schema 校验（additionalProperties:false），全部在此声明。
              willPurge: {
                type: 'array',
                description: 'clean 用（PB1）：将删的垃圾段清单（行区间/首末行原文/形态分类/是否超 32 行续行上限）。confirm 未传时只有预览不落盘。',
                items: {
                  type: 'object', additionalProperties: false,
                  properties: {
                    lineStart: { type: 'integer', description: '段起始行号（1 起，含）。' },
                    lineEnd: { type: 'integer', description: '段结束行号（含）。' },
                    firstLine: { type: 'string', description: '段首行原文（超 60 字截断）。' },
                    lastLine: { type: 'string', description: '段末行原文（超 60 字截断）。' },
                    lineCount: { type: 'integer', description: '段内行数。' },
                    kind: { type: 'string', description: '形态：疑似垃圾 / 独白·注入残留 / 疑似条目（超 32 行续行上限失去保护被当垃圾）。' },
                    overContinuationLimit: { type: 'boolean', description: 'true=该段超过 32 行续行上限（删前亲读确认没夹关键数据）。' },
                  },
                  required: ['lineStart', 'lineEnd', 'firstLine', 'lastLine', 'lineCount', 'kind', 'overContinuationLimit'],
                },
              },
              treeGrouped: {
                type: 'array',
                description: 'tree only=warn 用（PB4）：一级分类折叠视图（group/paths/warned，与 files 同源排序）。',
                items: {
                  type: 'object', additionalProperties: false,
                  properties: {
                    group: { type: 'string' },
                    paths: { type: 'array', items: { type: 'string' } },
                    warned: { type: 'array', items: { type: 'string' } },
                  },
                  required: ['group', 'paths', 'warned'],
                },
              },
              suspects: {
                type: 'array',
                description: 'check 用（PB5+PC2）：可疑条目清单（file/line/time/head/kind/note/bytes；long 条目带 hasDocs/docsRefs 双胞胎判定）。只报不删。',
                items: {
                  type: 'object', additionalProperties: false,
                  properties: {
                    file: { type: 'string' },
                    line: { type: 'integer' },
                    time: { type: 'string' },
                    head: { type: 'string' },
                    kind: { type: 'string', description: 'bare=光杆/截断；monologue=模型腔；long=超长。' },
                    note: { type: 'string' },
                    bytes: { type: 'integer', description: 'R3-c（2026-12-09 收尾轮）：头行字节数（trim 后 UTF-8）——topN 排序依据，瘦身挑大头用。' },
                    blockBytes: { type: 'integer', description: 'P3（2026-12-20）：头行+全部续行合并字节数（条目整块，边界=空行/下一条目头/结构行）——超长判定的真口径。' },
                    blockLines: { type: 'integer', description: 'P3：条目整块行数（头行+续行）。' },
                    hasDocs: { type: 'boolean', description: 'PC2（仅 long 条目）：正文 docs/ 引用经两类根验存在——true=有 docs 本尊（缩指路就安全），false=无本尊（先提炼再瘦身）。' },
                    docsRefs: {
                      type: 'array',
                      description: 'PC2（仅 long 条目）：正文提取的 docs/ 引用清单与验存结果。',
                      items: {
                        type: 'object', additionalProperties: false,
                        properties: { ref: { type: 'string' }, exists: { type: 'boolean' }, path: { type: 'string' } },
                        required: ['ref', 'exists', 'path'],
                      },
                    },
                  },
                  required: ['file', 'line', 'time', 'head', 'kind', 'note'],
                },
              },
              baks: {
                type: 'array',
                description: 'baks 用（PB3）：备份清单（name/target/bytes/mtime/file）。',
                items: {
                  type: 'object', additionalProperties: false,
                  properties: {
                    name: { type: 'string' },
                    target: { type: 'string' },
                    bytes: { type: 'integer' },
                    mtime: { type: 'string' },
                    file: { type: 'string' },
                  },
                  required: ['name', 'target', 'bytes', 'mtime', 'file'],
                },
              },
              pruned: { type: 'integer', description: 'baks prune 用（PB3）：这次删掉的旧备份数。' },
              blockedBaks: {
                type: 'array',
                description: 'baks prune 用（PA 2026-12-08）：语义引用闸拦下的备份清单（name=备份文件名，refs=每处字面引用的 file/line/text）。一个都没删；改引用后重跑或确认陈年旧底传 override: true。',
                items: {
                  type: 'object', additionalProperties: false,
                  properties: {
                    name: { type: 'string', description: '被拦备份文件名（如 rules.md.bak-20261207-105312）。' },
                    refs: {
                      type: 'array',
                      items: {
                        type: 'object', additionalProperties: false,
                        properties: {
                          file: { type: 'string', description: '引用所在的文件（相对记忆根）。' },
                          line: { type: 'integer', description: '引用所在行号（1 起）。' },
                          text: { type: 'string', description: '引用行原文（超 120 字截断）。' },
                          via: { type: 'string', description: '命中形态：full=备份全名；short=去时间戳短形（同目标旧份一并拦下）。' },
                        },
                        required: ['file', 'line', 'text', 'via'],
                      },
                    },
                  },
                  required: ['name', 'refs'],
                },
              },
              overriddenBaks: {
                type: 'array',
                items: { type: 'string' },
                description: 'baks prune 用（PA 2026-12-08）：override: true 强制放行删除的被引用底档备份名（引用还在、指向已删文件，报告已留痕）。',
              },
              sanitized: {
                type: 'array',
                description: 'sanitize 用（PF）：清洗明细（file/removed/nul/lines/backupPath/verify 自验结果）。无病灶时不清洗为空数组。',
                items: {
                  type: 'object', additionalProperties: false,
                  properties: {
                    file: { type: 'string', description: '被清洗的档案（标签形式：core(memory.md)/rules.md/index.md/分类路径）。' },
                    removed: { type: 'integer', description: '该文件摘除的控制字节总数。' },
                    nul: { type: 'integer', description: '其中 NUL（\\x00）个数。' },
                    lines: { type: 'integer', description: '受影响行数。' },
                    backupPath: { type: 'string', description: '写前自动 .bak-时间戳 备份的绝对路径。' },
                    verify: { type: 'string', description: '写后自验结果：控制字节=0、行数不变、字节差=摘除数三项核对。' },
                  },
                  required: ['file', 'removed', 'nul', 'lines', 'backupPath', 'verify'],
                },
              },
              removedBytes: { type: 'integer', description: 'sanitize 用（PF）：这次清洗共摘除的控制字节数；0 = 无病灶没动文件。' },
              // 2026-12-08 第三轮（PC1/PC2/PC3/PC4/PC5）新增字段——全部在此声明，
              // 宿主对输出做 schema 校验（additionalProperties:false）。
              reviewDues: {
                type: 'array',
                description: 'check 用（PC5）：已到期（≤当天）的留观/到期/复议条目。只报不删不改。',
                items: {
                  type: 'object', additionalProperties: false,
                  properties: {
                    file: { type: 'string' },
                    line: { type: 'integer' },
                    time: { type: 'string' },
                    keyword: { type: 'string', description: '留观/到期/复议。' },
                    date: { type: 'string' },
                    head: { type: 'string' },
                  },
                  required: ['file', 'line', 'time', 'keyword', 'date', 'head'],
                },
              },
              refs: {
                type: 'array',
                description: 'check-docs 用（PC3+返修一）：全部 docs/ 引用与存在性（截断前缀试探修复+设备标记 he机本地分流）。',
                items: {
                  type: 'object', additionalProperties: false,
                  properties: {
                    file: { type: 'string' },
                    line: { type: 'integer' },
                    time: { type: 'string' },
                    ref: { type: 'string' },
                    exists: { type: 'boolean' },
                    resolvedPath: { type: 'string' },
                    dead: { type: 'boolean', description: 'true=两类根都没有且无设备标记且不 ambiguous——真死链。' },
                    deviceLocal: { type: 'boolean', description: '返修一②：条目带【设备】标记且两类根无此件 → 他机本地 docs，不算丢失。' },
                    device: { type: 'string', description: '命中的设备标记词（单位机/家里机/工作室机/单位/家里/手机）。' },
                    ambiguous: { type: 'boolean', description: '返修一①：前缀试探多命中，截断待定（不算死链不算活链）。' },
                    candidates: { type: 'array', items: { type: 'string' }, description: 'ambiguous 时的候选全名路径（≤5）。' },
                    hint: { type: 'string', description: 'C 项（2026-12-08）：死链线索提示——引用像哪类根（记忆根/父目录/已配置 src 扩展根/未配置源码仓形状）+ 对应根目录本机是否存在；活链为空串。' },
                    exemptRoot: { type: 'string', description: 'C2（第五轮第二批）：foreignDocRoots 豁免根命中时记录该根/模式串——他机本地，不算死链；未命中为空串。' },
                    suspectForeign: { type: 'boolean', description: 'C1（第五轮第二批）：无【设备】标记但疑似他机本地（启发证据）——降级提示不算真死链，人工终裁。' },
                    suspicionReason: { type: 'string', description: 'C1：疑似他机的启发依据（正文裸提设备词/引用名含他机主题词）；非疑似为空串。' },
                    judged: { type: 'boolean', description: 'P2（2026-12-12）：docs-roots.json judgedDeadLinks 单条裁决命中——已裁决静音，不算死链。' },
                    judgedReason: { type: 'string', description: 'P2：judgedDeadLinks 命中时该条裁决理由；未命中为空串。' },
                  },
                  required: ['file', 'line', 'time', 'ref', 'exists', 'resolvedPath', 'dead', 'deviceLocal', 'device', 'ambiguous', 'candidates', 'hint', 'exemptRoot', 'suspectForeign', 'suspicionReason', 'judged', 'judgedReason'],
                },
              },
              deviceLocalRefs: {
                type: 'array',
                description: 'check-docs 用（返修一②）：带【设备】标记、两类根无此件的他机本地引用（不算死链，单独分流）。',
                items: {
                  type: 'object', additionalProperties: false,
                  properties: {
                    file: { type: 'string' },
                    line: { type: 'integer' },
                    time: { type: 'string' },
                    ref: { type: 'string' },
                    device: { type: 'string' },
                  },
                  required: ['file', 'line', 'time', 'ref', 'device'],
                },
              },
              ambiguousRefs: {
                type: 'array',
                description: 'check-docs 用（返修一①）：空白截断后前缀试探多命中的待定引用（列候选全名；C3 起带置信度高/中/低——按候选长度/前缀长度与命中根数打分，口径照 graft 三档）。',
                items: {
                  type: 'object', additionalProperties: false,
                  properties: {
                    file: { type: 'string' },
                    line: { type: 'integer' },
                    time: { type: 'string' },
                    ref: { type: 'string' },
                    candidates: { type: 'array', items: { type: 'string' } },
                    confidence: { type: 'string', description: '高/中/低（score≥0.8 高、≥0.55 中、其余低；含唯一命中加成）。' },
                  },
                  required: ['file', 'line', 'time', 'ref', 'candidates', 'confidence'],
                },
              },
              dead: {
                type: 'array',
                description: 'index-check 用：索引有行、档案不存在的死链（{line,path,raw}；与 check-docs 的 deadRefs 是两码事）。',
                items: {
                  type: 'object', additionalProperties: false,
                  properties: { line: { type: 'integer' }, path: { type: 'string' }, raw: { type: 'string' } },
                  required: ['line', 'path', 'raw'],
                },
              },
              deadRefs: {
                type: 'array',
                description: 'check-docs 用（PC3）：条目正文 docs/ 引用的死链清单（file/line/time/ref）——真死链（C1/C2/P2 分流后不再混入疑似他机/豁免/已裁决档）。',
                items: {
                  type: 'object', additionalProperties: false,
                  properties: {
                    file: { type: 'string' },
                    line: { type: 'integer' },
                    time: { type: 'string' },
                    ref: { type: 'string' },
                  },
                  required: ['file', 'line', 'time', 'ref'],
                },
              },
              judgedRefs: {
                type: 'array',
                description: 'check-docs 用（P2，2026-12-12）：docs-roots.json judgedDeadLinks 单条裁决命中的"已裁决静音"引用——不算死链，只报理由留痕。',
                items: {
                  type: 'object', additionalProperties: false,
                  properties: {
                    file: { type: 'string' },
                    line: { type: 'integer' },
                    time: { type: 'string' },
                    ref: { type: 'string' },
                    reason: { type: 'string' },
                  },
                  required: ['file', 'line', 'time', 'ref', 'reason'],
                },
              },
              suspectForeignRefs: {
                type: 'array',
                description: 'check-docs 用（C1，第五轮第二批）：无【设备】标记但疑似他机本地的引用（启发证据降级提示，不算真死链；判据保守——吃不准的留 dead）。',
                items: {
                  type: 'object', additionalProperties: false,
                  properties: {
                    file: { type: 'string' },
                    line: { type: 'integer' },
                    time: { type: 'string' },
                    ref: { type: 'string' },
                    reason: { type: 'string', description: '启发依据（正文裸提设备词/引用名含他机主题词），供人工终裁。' },
                  },
                  required: ['file', 'line', 'time', 'ref', 'reason'],
                },
              },
              exemptRefs: {
                type: 'array',
                description: 'check-docs 用（C2，第五轮第二批）：在 foreignDocRoots 豁免根/模式下本机盘上真实命中的引用——归他机本地不报死链（豁免要求真实命中，判据保守；与 extraRoots 语义分开：extraRoots=纳入验证转活、豁免=只改分档不验记忆根）。',
                items: {
                  type: 'object', additionalProperties: false,
                  properties: {
                    file: { type: 'string' },
                    line: { type: 'integer' },
                    time: { type: 'string' },
                    ref: { type: 'string' },
                    root: { type: 'string', description: '命中的豁免根/模式串（docs-roots.json 原文）。' },
                  },
                  required: ['file', 'line', 'time', 'ref', 'root'],
                },
              },
              bareHeads: {
                type: 'array',
                description: 'graft 用（PC4）：找到的 bare 头条目（file/line/time/content）。',
                items: {
                  type: 'object', additionalProperties: false,
                  properties: {
                    file: { type: 'string' },
                    line: { type: 'integer' },
                    time: { type: 'string' },
                    content: { type: 'string' },
                  },
                  required: ['file', 'line', 'time', 'content'],
                },
              },
              proposals: {
                type: 'array',
                description: 'graft 用（PC4）：bare 头 ↔ .bak 候选身的配对提议（三重打分+置信度）。只报不动刀，零写入。',
                items: {
                  type: 'object', additionalProperties: false,
                  properties: {
                    head: {
                      type: 'object', additionalProperties: false,
                      properties: { file: { type: 'string' }, line: { type: 'integer' }, time: { type: 'string' }, content: { type: 'string' } },
                      required: ['file', 'line', 'time', 'content'],
                    },
                    body: {
                      type: 'object', additionalProperties: false,
                      properties: {
                        bak: { type: 'string' },
                        bakTarget: { type: 'string' },
                        line: { type: 'integer' },
                        time: { type: 'string' },
                        preview: { type: 'string' },
                        refs: { type: 'array', items: { type: 'string' } },
                      },
                      required: ['bak', 'bakTarget', 'line', 'time', 'preview', 'refs'],
                    },
                    score: { type: 'integer' },
                    reasons: { type: 'array', items: { type: 'string' } },
                    docsCheck: {
                      type: 'array',
                      items: {
                        type: 'object', additionalProperties: false,
                        properties: { ref: { type: 'string' }, exists: { type: 'boolean' } },
                        required: ['ref', 'exists'],
                      },
                    },
                    confidence: { type: 'string', description: '高/中/低（score≥9 高、≥6 中、其余低）。' },
                  },
                  required: ['head', 'body', 'score', 'reasons', 'docsCheck', 'confidence'],
                },
              },
              suspectedRescued: {
                type: 'array',
                description: 'graft 用（PB 2026-12-08）：疑似已抢救降级的配对——身段内容在正档（核心+memories 树）找到高覆盖近亲（≥0.6），大概率已接过，不再作为正常提议；确认后按正档命中清理 bak 即可。只报不动刀。',
                items: {
                  type: 'object', additionalProperties: false,
                  properties: {
                    head: {
                      type: 'object', additionalProperties: false,
                      properties: { file: { type: 'string' }, line: { type: 'integer' }, time: { type: 'string' }, content: { type: 'string' } },
                      required: ['file', 'line', 'time', 'content'],
                    },
                    body: {
                      type: 'object', additionalProperties: false,
                      properties: {
                        bak: { type: 'string' },
                        bakTarget: { type: 'string' },
                        line: { type: 'integer' },
                        time: { type: 'string' },
                        preview: { type: 'string' },
                        refs: { type: 'array', items: { type: 'string' } },
                      },
                      required: ['bak', 'bakTarget', 'line', 'time', 'preview', 'refs'],
                    },
                    score: { type: 'integer' },
                    reasons: { type: 'array', items: { type: 'string' } },
                    docsCheck: {
                      type: 'array',
                      items: {
                        type: 'object', additionalProperties: false,
                        properties: { ref: { type: 'string' }, exists: { type: 'boolean' } },
                        required: ['ref', 'exists'],
                      },
                    },
                    confidence: { type: 'string', description: '高/中/低（score≥9 高、≥6 中、其余低）。' },
                    rescuedHit: {
                      type: 'object', additionalProperties: false,
                      properties: {
                        where: { type: 'string', description: '正档命中位置（核心 或 分类路径）。' },
                        line: { type: 'integer', description: '正档命中行号（1 起）。' },
                        time: { type: 'string', description: '正档命中条目的时间戳。' },
                        head: { type: 'string', description: '正档命中条目摘要（超 50 字截断）。' },
                        coverage: { type: 'number', description: '身段特征对正档条目的覆盖度（0~1，≥0.6 才判疑似已抢救）。' },
                      },
                      required: ['where', 'line', 'time', 'head', 'coverage'],
                    },
                  },
                  required: ['head', 'body', 'score', 'reasons', 'docsCheck', 'confidence', 'rescuedHit'],
                },
              },
              advice: { type: 'string', description: 'suggest-path 用：无命中时的建议（新建 path 或先入 <kind>/杂记）。' },
              dupSuspects: {
                type: 'array',
                description: 'move to:"rules" 查重闸门命中时：嫌疑段落列表（一条都没写入；确认不是同一规则传 override: true）。',
                items: {
                  type: 'object', additionalProperties: false,
                  properties: {
                    lineStart: { type: 'integer', description: '嫌疑段落起始行号（1 起，含）。' },
                    lineEnd: { type: 'integer', description: '嫌疑段落结束行号（含）。' },
                    head: { type: 'string', description: '段落开头预览。' },
                    overlap: { type: 'integer', description: '内容关键词重合个数。' },
                    score: { type: 'number', description: '重合度（重合词数/待写词数，0~1）。' },
                  },
                  required: ['lineStart', 'lineEnd', 'head', 'overlap', 'score'],
                },
              },
              fuzzyCandidates: {
                type: 'array',
                description: 'edit/forget 失配时（第五轮第一批）：与 match 最相近的条目（≤5，按关键词重合度/时间新旧排序），带档案/行号/时间戳/摘要/相似度/重合词——供调用方改用候选里的连续片段重试；只读打分，文件一个字节没动。',
                items: FUZZY_CANDIDATE_SCHEMA,
              },
              // 1.30.10 size 用：只读体积盘点的结构化结果（detail 里另有同款人话四块 + JSON_SUMMARY 单行）。
              summary: {
                type: 'object',
                description: 'size 用：机器可读摘要（root/totalBytes/totalFiles/top/thresholdBytes/topFiles/sections/generatedAt）。',
                additionalProperties: false,
                properties: {
                  ok: { type: 'boolean' },
                  root: { type: 'string' },
                  totalBytes: { type: 'integer' },
                  totalFiles: { type: 'integer' },
                  top: { type: 'integer' },
                  thresholdBytes: { type: 'integer' },
                  topFiles: { type: 'array', items: { type: 'object', additionalProperties: false, properties: { path: { type: 'string' }, bytes: { type: 'integer' } }, required: ['path', 'bytes'] } },
                  sections: { type: 'array', items: { type: 'string' } },
                  generatedAt: { type: 'string' },
                },
                required: ['ok', 'root', 'totalBytes', 'totalFiles', 'top', 'thresholdBytes', 'topFiles', 'sections', 'generatedAt'],
              },
              topFiles: { type: 'array', description: 'size 用：全树最大单文件（与 summary.topFiles 同源）。', items: { type: 'object', additionalProperties: false, properties: { path: { type: 'string' }, bytes: { type: 'integer' } }, required: ['path', 'bytes'] } },
              keyDirs: {
                type: 'array',
                description: 'size 用：docs/logs/memories 重点目录小结。',
                items: {
                  type: 'object', additionalProperties: false,
                  properties: {
                    name: { type: 'string' },
                    exists: { type: 'boolean' },
                    bytes: { type: 'integer' },
                    count: { type: 'integer' },
                    dirCount: { type: 'integer' },
                    topFiles: { type: 'array', items: { type: 'object', additionalProperties: false, properties: { path: { type: 'string' }, bytes: { type: 'integer' } }, required: ['path', 'bytes'] } },
                  },
                  required: ['name', 'exists', 'bytes', 'count', 'dirCount', 'topFiles'],
                },
              },
              anomalies: {
                type: 'object',
                description: 'size 用：异常标注（oversized/backupFiles/tempDirs）。',
                additionalProperties: false,
                properties: {
                  oversized: { type: 'array', items: { type: 'object', additionalProperties: false, properties: { path: { type: 'string' }, bytes: { type: 'integer' } }, required: ['path', 'bytes'] } },
                  backupFiles: { type: 'array', items: { type: 'object', additionalProperties: false, properties: { path: { type: 'string' }, bytes: { type: 'integer' } }, required: ['path', 'bytes'] } },
                  tempDirs: { type: 'array', items: { type: 'string' } },
                },
                required: ['oversized', 'backupFiles', 'tempDirs'],
              },
              failures: {
                type: 'array',
                description: 'batch-delete/annotate 用（2026-12-12 需求单 P1/P2）：预演失配清单（计划序号/原因/期望与实际 SHA 前缀/修法提示）——任一失配整批拒执行，一条都没动。',
                items: {
                  type: 'object', additionalProperties: false,
                  properties: {
                    item: { type: 'integer', description: 'items 计划序号（1 起）。' },
                    reason: { type: 'string', description: '失配原因：0 命中 / 命中多条 / 与其他计划同指向 / SHA256 前缀对不上。' },
                    expect: { type: 'string', description: '期望的 SHA256 前缀（未给哈希为空串）。' },
                    actual: { type: 'string', description: '该行实际 SHA256 前缀（同长度截取，方便对眼）。' },
                    hint: { type: 'string', description: '修法提示（重 read 现算哈希/看邻行候选/片段写独特些）。' },
                  },
                  required: ['item', 'reason', 'expect', 'actual', 'hint'],
                },
              },
              written: {
                type: 'array',
                description: 'batch-delete/annotate 用：每个涉及的文件一份落盘回执（file/backupPath/beforeBytes/afterBytes）——备份+写前对账+原子落盘同现行纪律。',
                items: {
                  type: 'object', additionalProperties: false,
                  properties: {
                    file: { type: 'string', description: '档案标签（core 或分类路径）。' },
                    backupPath: { type: 'string', description: '写前留的 .bak-时间戳 备份绝对路径。' },
                    beforeBytes: { type: 'integer', description: '落笔前文件字节数（UTF-8）。' },
                    afterBytes: { type: 'integer', description: '落笔后文件字节数（UTF-8）。' },
                  },
                  required: ['file', 'backupPath', 'beforeBytes', 'afterBytes'],
                },
              },
              reports: {
                type: 'array',
                description: 'batch-delete/annotate 用：逐条回执（file/line/time/head/newHead/sha12/expect）——删了哪行/改了哪行、内容哈希对账结果。',
                items: {
                  type: 'object', additionalProperties: false,
                  properties: {
                    file: { type: 'string', description: '档案标签。' },
                    line: { type: 'integer', description: '该条在落笔前文件里的行号（1 起）。' },
                    time: { type: 'string', description: '条目时间戳。' },
                    head: { type: 'string', description: '原条目摘要（≤60 字）。' },
                    newHead: { type: 'string', description: 'annotate 用：追加后的条目摘要（≤90 字）；batch-delete 删除为空串。' },
                    sha12: { type: 'string', description: '原行内容 SHA256 前 12 位（对账锚点）。' },
                    expect: { type: 'string', description: '调用方给的期望前缀（未给为空串）。' },
                  },
                  required: ['file', 'line', 'time', 'head', 'newHead', 'sha12', 'expect'],
                },
              },
              triage: {
                type: 'array',
                description: 'triage 用（P3）：逐条分档候选表（file/line/time/head/tag/reason/confidence/bytes）。只读零写入，绝不自动动刀——动刀走 batch-delete/annotate 人工确认。',
                items: {
                  type: 'object', additionalProperties: false,
                  properties: {
                    file: { type: 'string', description: '档案标签（core 或分类路径）。' },
                    line: { type: 'integer', description: '该条目行号（1 起）。' },
                    time: { type: 'string', description: '条目时间戳原文。' },
                    head: { type: 'string', description: '条目摘要（≤60 字）。' },
                    tag: { type: 'string', description: 'A=版本交付/批次收官候选；B=教训类候选；C=状态过时候选；—=判据模糊带留人工。' },
                    confidence: { type: 'string', description: '高/中/低——启发式预筛不是终审，动刀前逐条亲读。' },
                    reason: { type: 'string', description: '分档依据（命中特征词/条目龄/说明）。' },
                    bytes: { type: 'integer', description: '该条目行字节数（trim 后 UTF-8）。' },
                  },
                  required: ['file', 'line', 'time', 'head', 'tag', 'confidence', 'reason', 'bytes'],
                },
              },
              triageSummary: {
                type: 'object',
                description: 'triage 用：机器可读计数（file/total/B/C/A/untagged/note）。',
                additionalProperties: false,
                properties: {
                  file: { type: 'string' },
                  total: { type: 'integer' },
                  B: { type: 'integer' },
                  C: { type: 'integer' },
                  A: { type: 'integer' },
                  untagged: { type: 'integer' },
                  note: { type: 'string' },
                },
                required: ['file', 'total', 'B', 'C', 'A', 'untagged', 'note'],
              },
            },
            required: ['done', 'detail'],
          },
          render: (_args, value) => TEXT_BLOCK(value.detail),
        },
        async execute(args, exec) {
          // A4③ 软闸门（1.30.5）：rules-edit/rules-forget 写 rules.md 前若本会话
          // 没用 read 动作读过它，返回里带一句 warning（不阻断只提醒）——
          // "编辑特殊文档前先读其元规则与现状"的流程规范（A5）在这里落成机械提醒，
          // 不靠模型自觉。会话粒度：拿得到 exec.agent.session.id 才启用，拿不到
          // （测试/无宿主上下文）静默跳过。
          const rulesWriteAction = args?.action === 'rules-edit' || args?.action === 'rules-forget'
          const action = args?.action
          // A4③ 软闸门的记账：本会话 read 过（读 rules 或全库读）就记一笔。
          const rulesReadSession = exec?.agent?.session?.id ?? null
          const markRulesRead = () => {
            if (rulesReadSession) rulesReadInSession.set(rulesReadSession, Date.now())
          }
          const rulesUnreadWarning = () => {
            if (!rulesWriteAction || !rulesReadSession) return null
            if (rulesReadInSession.get(rulesReadSession)) return null
            return '提醒：本会话还没用 read 读过 rules.md 就直接写（编辑前先读元规则与现状是流程规范——头注释块有使用契约，段落原文要核对，定位串要确认独有）。不阻断，本次照常执行。'
          }
          if (action === 'read') {
            const pathInputEarly = String(args?.path ?? '').trim()
            if (pathInputEarly === 'rules' || pathInputEarly === '规则' || pathInputEarly === '') markRulesRead()
          }
          if (action === 'tree') {
            // PB4（2026-12-07 第二轮）：only=warn 只吐预警档案 + 一级分类折叠
            // （119 文件全量吐每次 3K+ token；预警态才是要动手的信号）。
            if (args?.only !== undefined && args?.only !== null && String(args.only) !== 'warn') {
              throw new Error(`tree 的 only 只认 "warn"（只列有预警的档案），收到 "${String(args.only)}"；不传 = 全量`)
            }
            const onlyWarn = args?.only === 'warn'
            ensureCore()
            // 每个文件只读一次：健康度和条目数都从同一份文本算出来。
            const coreRaw = readRaw(coreFile())
            const coreHealth = fileHealth(coreRaw, { isCore: true })
            // 1.28.0 P6：核心 top5 最长条目（瘦身决策不用再全文 read 后人工数）。
            // 逐行 parseLine，{time, 前20字, bytes}，按字节数降序取前 5。
            const topEntries = coreRaw
              .split(/\r?\n/)
              .map((line) => {
                const trimmed = line.trim()
                const parsed = parseLine(trimmed)
                if (parsed === null) return null
                return {
                  time: parsed.time,
                  head: parsed.content.length > 20 ? parsed.content.slice(0, 20) : parsed.content,
                  bytes: Buffer.byteLength(trimmed, 'utf8'),
                }
              })
              .filter((item) => item !== null)
              .sort((left, right) => right.bytes - left.bytes)
              .slice(0, 5)
            const lines = []
            // R3-d（2026-12-09 检索优化轮收尾）：核心超限醒目提示——注入侧按字符数
            // 截断（MAX_CORE_CHARS），超限时中间条目被略过、只有头尾在；这是"该瘦身了"
            // 的最高优先信号，tree 第一行就点名（比混在健康度预警里醒目）。
            if (coreRaw.length > MAX_CORE_CHARS) {
              lines.push(`⚠⚠ 核心记忆超限：memory.md 现 ${coreRaw.length} 字符，超过每轮注入上限 ${MAX_CORE_CHARS}——超限部分本轮不注入（只保留最前+最新的条目，中间被略过）。瘦身先用 topEntries 挑大头，move 挪分类或 forget 删。`)
            }
            if (!onlyWarn) {
              lines.push(`核心（memory.md）：${coreHealth.entries} 条${healthBrief(coreHealth)}`)
              for (const warning of coreHealth.warnings) lines.push(`  ${warning}`)
              if (topEntries.length > 0) {
                lines.push(`核心最长 ${topEntries.length} 条（瘦身先挪它们）：`)
                for (const item of topEntries) lines.push(`  [${item.time}] ${item.head}（${item.bytes} 字节）`)
              }
              // 三文件结构：rules/index 不是条目档案，只报存在与大小，健康度不按条目口径。
              const rulesRaw = readRaw(rulesFile())
              const rulesBytes = Buffer.byteLength(rulesRaw, 'utf8')
              const indexRaw = readRaw(indexFile())
              const indexBytes = Buffer.byteLength(indexRaw, 'utf8')
              lines.push(`规则/索引：rules.md ${rulesBytes} 字节、index.md ${indexBytes} 字节（不是条目档案，不参与条目健康度；read 的 path 认 "rules"/"index"）`)
            }
            // 1.26.0 体检触发（只报信）：rules.md 体量提示 + index.md 裸行/循环描述计数。
            // 2026-12-12 口径订正：注入侧按字符截断（MAX_RULES_CHARS），判定改按字符数，
            // 字节数只作展示——中文文档字节≈字符×2.4，按字节判必然虚警（8531B/3538字符那次）。
            const rulesRawAll = readRaw(rulesFile())
            const rulesBytesAll = Buffer.byteLength(rulesRawAll, 'utf8')
            const rulesCharsAll = rulesRawAll.length
            const rulesPct = Math.round((rulesCharsAll / MAX_RULES_CHARS) * 100)
            const rulesSizeNote = `rules.md ${rulesBytesAll} 字节 / ${rulesCharsAll} 字符（注入上限 ${MAX_RULES_CHARS} 字符，用 ${rulesPct}%）`
            if (rulesCharsAll > MAX_RULES_CHARS) {
              lines.push(`⚠ rules.md 字符超限：${rulesSizeNote}——注入侧按字符截断，尾部规则本轮不注入；重复段落考虑用 rules-edit 压缩、rules-forget 删除（都自带备份）。`)
            } else if (rulesBytesAll > RULES_SIZE_REFERENCE_BYTES) {
              // 字节超 8KB 但字符没超：中文/emoji 正常现象，中性展示，不带 ⚠、不说截断。
              lines.push(`规则/索引体量（供参考，非预警）：${rulesSizeNote}；字符未超注入上限，不会截断（字节偏大系中文/emoji 多字节编码，属正常）。`)
            }
            const indexAudit = indexCheck()
            const indexIssueCount = indexAudit.bare.length + indexAudit.circular.length + indexAudit.dead.length + indexAudit.dupGroups.length
            if (indexIssueCount > 0) {
              lines.push(`⚠ index.md 体检：裸行 ${indexAudit.bare.length}、循环描述 ${indexAudit.circular.length}、死链 ${indexAudit.dead.length}、重复行 ${indexAudit.dupGroups.length}（近重复 ${indexAudit.nearGroups.length}）——明细用 index-check 看，改行用 index-edit。`)
            }
            const files = listTreeFiles()
            const reports = []
            for (const category of files) {
              const health = fileHealth(readRaw(join(treeDir(), `${category}.md`)), { isCore: false })
              reports.push({ path: category, health })
            }
            if (files.length === 0) {
              lines.push('分类档案：还没有。非核心的记一笔就多一个文件。')
            } else if (onlyWarn) {
              const groups = groupByTopLevel(files)
              const warnedReports = reports.filter((report) => report.health.warnings.length > 0)
              lines.push(`分类档案：${files.length} 个文件，其中 ${warnedReports.length} 个有预警（only=warn：一级分类折叠，只列预警档案；全量清单用不带 only 的 tree 看）。`)
              for (const group of groups) {
                const warned = group.paths
                  .map((path) => reports.find((report) => report.path === path))
                  .filter((report) => report.health.warnings.length > 0)
                if (warned.length === 0) continue
                lines.push(`  ${group.group}（${group.paths.length} 个档案，${warned.length} 个预警）：`)
                for (const report of warned) {
                  lines.push(`    ${report.path}：${report.health.entries} 条${healthBrief(report.health)}`)
                  for (const warning of report.health.warnings) lines.push(`      ${warning}`)
                }
              }
            } else {
              lines.push(`分类档案：${files.length} 个文件`)
              for (const report of reports) {
                lines.push(`  ${report.path}：${report.health.entries} 条${healthBrief(report.health)}`)
                for (const warning of report.health.warnings) lines.push(`    ${warning}`)
              }
            }
            if (!onlyWarn) {
              lines.push(
                '健康度 = 真实字节/行数 + 解析出的条目数 + 非条目占比（已排除标题、引用、分隔线、索引段与疑似条目续行；续行与垃圾分列）；非条目占比超阈值（核心 50%、分类 30%）或字节数远超条目内容，就是有垃圾沉淀。',
              )
              lines.push('核心记忆每轮都注入，宁缺毋滥；过气的用 move 挪到分类、没用的 forget 删。')
            }
            // topEntries 放输出顶层（不嵌 coreHealth）：HEALTH_SCHEMA 是三处共用的单一
            // 声明（output.schema 测试钉了 coreHealth/files[].health/health 三处 deepEqual
            // 防漂移），tree 专属字段不该塞进去。数据一致，位置差一层。
            const result = { done: true, detail: lines.join('\n'), coreHealth, topEntries, files: reports }
            if (onlyWarn) {
              // PB4：折叠后的分组视图（group=一级分类，paths=该组全部档案路径，与
              // files 同源排序）。结构化数据完整，detail 只省 token。
              result.treeGrouped = groupByTopLevel(files).map((group) => ({
                group: group.group,
                paths: group.paths,
                warned: group.paths.filter((path) => reports.find((report) => report.path === path)?.health.warnings.length > 0),
              }))
            }
            return result
          }
          if (action === 'read') {
            // P3（2026-12-09 检索优化轮）：主题聚合·轻量版——topic 非空时不走单档案
            // 读，跨分类档案捞同主题条目按时间合并返回（只读、不造索引、不建缓存）。
            // 互斥：与 offset/limit/range 同传报错；path 有值 = 只在该子树（+核心）里捞。
            const topicInput = String(args?.topic ?? '').trim()
            const tailArg = args?.tail !== undefined && args?.tail !== null && args?.tail !== '' ? Number(args.tail) : null
            if (tailArg !== null && (!Number.isSafeInteger(tailArg) || tailArg < 1)) throw new Error(`read 的 tail 是"最新 N 条"的条数，要正整数，收到 ${String(args.tail)}`)
            if (tailArg !== null && tailArg > 200) throw new Error(`read 的 tail 上限 200 条（接手视图够用，再多就用 range 分段读），收到 ${tailArg}`)
            if (topicInput.length > 0) {
              if (tailArg !== null || args?.offset !== undefined || args?.limit !== undefined || (args?.range !== undefined && args?.range !== null && String(args.range).trim().length > 0)) {
                throw new Error('read 的 topic 与 tail/offset/limit/range 互斥：主题聚合自己控量（topicLimit，默认 40 条），要按行读就别带 topic')
              }
              const topicPath = String(args?.path ?? '').trim()
              const limitInput = Number.isSafeInteger(args?.topicLimit) && args.topicLimit > 0 ? Math.min(args.topicLimit, 200) : 40
              const tokens = tokenize(topicInput)
              if (tokens.length === 0) throw new Error(`topic 要给能切出关键词的主题（如 "闹钟 target"），收到 "${topicInput}"`)
              const scopeIsCore = topicPath === 'core' || topicPath === '核心'
              const inScope = (where) => {
                if (where === '核心') return true
                if (topicPath.length === 0 || scopeIsCore) return !scopeIsCore || where === '核心'
                return where === topicPath || where.startsWith(`${topicPath}/`)
              }
              const collected = []
              const collect = (where, text) => {
                if (!inScope(where)) return
                const parsed = parseLine(text)
                if (parsed === null) return
                const haystack = `${parsed.kind} ${parsed.content} ${where}`.toLowerCase()
                let score = 0
                for (const token of tokens) {
                  if (haystack.includes(token)) score += 1
                }
                if (score > 0) collected.push({ where, ...parsed, _score: score })
              }
              // 1.31.1 legacy 读分轨（topic）：primary 扫完后扫 legacy 老根，同键去重
              // ——同一条记忆两边都有只出 primary 那份；legacy 命中 where 带（legacy）标注。
              const topicSeen = new Set()
              const dedupeKeyOf = (where, parsed) => `${where}|${parsed.time}|${parsed.content}`
              const collectDedupe = (where, text) => {
                const parsed = parseLine(text)
                if (parsed === null) return
                const key = dedupeKeyOf(where, parsed)
                if (topicSeen.has(key)) return
                topicSeen.add(key)
                collect(where, text)
              }
              const collectLegacy = (base, text) => {
                if (!inScope(base)) return
                const parsed = parseLine(text)
                if (parsed === null) return
                const key = dedupeKeyOf(base, parsed)
                if (topicSeen.has(key)) return
                topicSeen.add(key)
                const haystack = `${parsed.kind} ${parsed.content} ${base}`.toLowerCase()
                let score = 0
                for (const token of tokens) {
                  if (haystack.includes(token)) score += 1
                }
                if (score > 0) collected.push({ where: `${base}（legacy）`, ...parsed, _score: score })
              }
              ensureCore()
              for (const line of readRaw(coreFile()).split(/\r?\n/)) collectDedupe('核心', line)
              for (const category of listTreeFiles()) {
                if (topicPath.length > 0 && !scopeIsCore && !(category === topicPath || category.startsWith(`${topicPath}/`))) continue
                for (const line of readRaw(join(treeDir(), `${category}.md`)).split(/\r?\n/)) collectDedupe(category, line)
              }
              for (const legacyRoot of legacyRoots()) {
                for (const line of readRaw(join(legacyRoot, 'memory.md')).split(/\r?\n/)) collectLegacy('核心', line)
                const legacyCategories = []
                // 2026-12-19 记忆结构优化一期：不限深度 + realpath 去重防环 + 排除目录内 index.md。
                walkTree(join(legacyRoot, 'memories'), (entry) => {
                  if (entry.isDir || !entry.name.endsWith('.md')) return
                  if (basename(entry.name) === 'index.md') return
                  legacyCategories.push(entry.rel.slice(0, -3).replace(/\\/g, '/'))
                })
                for (const category of legacyCategories.sort()) {
                  if (topicPath.length > 0 && !scopeIsCore && !(category === topicPath || category.startsWith(`${topicPath}/`))) continue
                  for (const line of readRaw(join(legacyRoot, 'memories', `${category}.md`)).split(/\r?\n/)) collectLegacy(category, line)
                }
              }
              collected.sort((left, right) => {
                const leftKey = stampKey(left.time)
                const rightKey = stampKey(right.time)
                if (leftKey !== null && rightKey !== null) {
                  if (leftKey < rightKey) return -1
                  if (leftKey > rightKey) return 1
                } else if (leftKey === null && rightKey === null) {
                  /* 都没日期就保持稳定顺序 */
                } else {
                  return leftKey === null ? 1 : -1
                }
                return 0
              })
              const totalTopic = collected.length
              // P3 口径与 P1 时间线一致：时间戳无日期的条目不入聚合线（宁少勿猜），
              // 只在说明里记数——recall 原始结果里仍能查到它们。
              const dated = collected
                .filter((entry) => stampKey(entry.time) !== null)
                .sort((left, right) => {
                  const leftKey = stampKey(left.time)
                  const rightKey = stampKey(right.time)
                  if (leftKey < rightKey) return -1
                  if (leftKey > rightKey) return 1
                  return 0
                })
              const undatedTopic = totalTopic - dated.length
              // 升序排好后取**最新**窗口（尾部 N 条）——聚合要的是离现在最近的上下文；
              // 显示顺序仍是时间升序。
              const picked = dated.slice(-limitInput)
              const lines = picked.map((entry) => `- (${entry.where}) [${entry.time}] ${entry.kind ? `${entry.kind}｜` : ''}${entry.content}`)
              const scopeNote = topicPath.length > 0 ? `（范围：${scopeIsCore ? '仅核心' : `${topicPath} 子树+核心`}）` : ''
              const detail = [
                `主题「${topicInput}」${scopeNote}：命中 ${totalTopic} 条${undatedTopic > 0 ? `（另有 ${undatedTopic} 条时间戳无日期未入线）` : ''}${dated.length > picked.length ? `，只显最新 ${picked.length} 条（更早的没带——缩小主题词或用 recall 补捞）` : ''}，按时间戳升序。`,
                '',
                lines.length > 0 ? lines.join('\n') : '（核心+分类里都没有含这些关键词的条目。）',
              ].join('\n')
              return { done: true, path: `topic:${topicInput}`, health: { bytes: 0, lines: 0, entries: picked.length, nonEntry: 0, continuation: 0, ratio: 0, avgEntryBytes: 0, ctrlBytes: 0, warnings: [] }, detail }
            }
            const file = resolveTarget(args?.path)
            const label = String(args?.path ?? 'core')
            const raw = readRaw(file)
            // 1.34.5：单档读记基线——后续 edit/forget/move 落笔前据此校验该文件
            // 有没有被另一会话/设备改过（跨调用并发保护，细节见 guardWriteShared）。
            markSharedRead(file, raw)
            // 1.31.1 legacy 读分轨（read 单档案）：primary 这份档案不存在或为空时，
            // 把 legacy 老记忆根的同名档案原文带出来（带来源路径标注）——读得到老记忆，
            // 但绝不写老路径。primary 有内容时完全不看 legacy（主读优先）。
            let legacyText = ''
            if (raw.trim().length === 0) {
              const legacySegments = []
              for (const legacyRoot of legacyRoots()) {
                const legacyPath = legacyFileOf(legacyRoot, args?.path)
                if (legacyPath === null) continue
                const legacyRaw = readRaw(legacyPath)
                if (legacyRaw.trim().length === 0) continue
                legacySegments.push(`—— legacy 老记忆（只读，搬家前正本）：${legacyPath} ——\n${legacyRaw.replace(/\s+$/, '')}`)
              }
              if (legacySegments.length > 0) legacyText = `\n\n${legacySegments.join('\n\n')}`
            }
            const health = fileHealth(raw, { isCore: isCoreFile(file), nonEntry: isNonEntryFile(file) })
            // PB2（2026-12-07 第二轮）：行区间读（offset/limit 或 range="起-止"），
            // 大档案亲读不再灌爆上下文——亲读纪律应该长在工具里（PB1 成对件）。
            // offset/limit 对全文行号（1 起，与 forget/edit 的 line 同口径）；
            // range 互斥兜底（同传报错）。区间外的健康度照常全量统计。
            const offsetArg = Number.isSafeInteger(args?.offset) ? args.offset : null
            const limitArg = Number.isSafeInteger(args?.limit) ? args.limit : null
            let rangeStart = null
            let rangeEnd = null
            if (tailArg !== null && (offsetArg !== null || limitArg !== null || (args?.range !== undefined && args?.range !== null && String(args.range).trim().length > 0))) {
              throw new Error('read 的 tail 与 offset/limit/range 互斥：tail=最新 N 条（接手视图），按行读用 offset/limit 或 range，别同传')
            }
            if (args?.range !== undefined && args?.range !== null && String(args.range).trim().length > 0) {
              if (offsetArg !== null || limitArg !== null) throw new Error('read 的 range 与 offset/limit 互斥：range="起-止"（如 "50-99"）或 offset+limit，别同传')
              const rangeMatch = /^(\d+)\s*[-~]\s*(\d+)$/.exec(String(args.range).trim())
              if (rangeMatch === null) throw new Error(`range 格式要 "起-止"（行号 1 起，如 "50-99"），收到 "${String(args.range)}"`)
              rangeStart = Number.parseInt(rangeMatch[1], 10)
              rangeEnd = Number.parseInt(rangeMatch[2], 10)
              if (rangeStart < 1 || rangeEnd < rangeStart) throw new Error(`range 行号要 1 起且起≤止，收到 ${rangeStart}-${rangeEnd}`)
            } else if (offsetArg !== null || limitArg !== null) {
              if (offsetArg !== null && offsetArg < 1) throw new Error(`offset 从 1 开始（全文行号，与 forget/edit 的 line 同口径），收到 ${offsetArg}`)
              if (limitArg !== null && limitArg < 1) throw new Error(`limit 至少 1 行，收到 ${limitArg}`)
              rangeStart = offsetArg ?? 1
              rangeEnd = limitArg !== null ? rangeStart + limitArg - 1 : null
            }
            const wantsSlice = rangeStart !== null
            const sliceNote = (total) => `（PB2 区间读：第 ${rangeStart}${rangeEnd !== null ? `~${Math.min(rangeEnd, total)}` : ''} 行 / 共 ${total} 行；健康度按全档统计）`
            // 规则/索引不是条目档案：read 直接给全文（没有条目行可解析）。
            if (isNonEntryFile(file)) {
              const name = file === rulesFile() ? '规则文件' : '索引文件'
              if (wantsSlice) {
                const all = raw.split(/\r?\n/)
                const sliced = all.slice(rangeStart - 1, rangeEnd ?? all.length).join('\n')
                return { done: true, path: label, health, detail: [`${label}（${name}）${sliceNote(all.length)}：`, '', sliced.length > 0 ? sliced : '（区间超出文件范围。）'].join('\n') }
              }
              const content = raw.trim().length > 0 ? raw.replace(/\s+$/, '') : '（空的或还不存在。）'
              const summary = `健康度：${health.bytes} 字节 / ${health.lines} 行（规则/索引不按条目口径检查）`
              return { done: true, path: label, health, detail: [`${label}（${name}，不是条目档案，全文如下）：`, '', content, '', summary].join('\n') + legacyText }
            }
            const allLines = raw
              .split(/\r?\n/)
              .map((line) => line.trim())
            const entryLines = allLines
              .map((line, index) => ({ line, index }))
              .filter(({ line }) => parseLine(line) !== null)
            const summary = [healthSummary(health), ...health.warnings]
            // 空文件/只有垃圾时也要把健康度带出来——"看不见垃圾"正是那次事故的病根。
            if (raw.trim().length === 0) {
              return {
                done: true,
                path: label,
                health,
                detail: legacyText.length > 0 ? `${label}：空的或还不存在。${legacyText}` : `${label}：空的或还不存在。`,
              }
            }
            // P1（2026-12-20）：段落型档案（非空且零条目行）——按段落口径吐全文，
            // 不再报"还没有条目"（1.34.1 失灵点①）。支持 offset/limit/range 区间读
            // （按全文行号切，与下面条目分支同一坐标系；段落语境保留空行——散文的
            // 空行是内容的一部分）。混合形态（有条目行）不进此分支，维持现口径。
            if (entryLines.length === 0 && paragraphFormOf(raw)) {
              const paraLines = raw.replace(/\s+$/, '').split(/\r?\n/)
              const paraTotal = paraLines.length
              if (wantsSlice) {
                if (rangeStart > paraTotal) {
                  return { done: true, path: label, health, detail: [`${label}${sliceNote(paraTotal)}`, '', `（区间起点 ${rangeStart} 超出全文 ${paraTotal} 行，没有内容返回。）`, ...summary].join('\n') }
                }
                const paraSliced = paraLines.slice(rangeStart - 1, rangeEnd ?? paraTotal)
                return { done: true, path: label, health, detail: [`${label}（P1 段落型档案——零条目行，按段落口径读）${sliceNote(paraTotal)}：`, '', paraSliced.length > 0 ? paraSliced.join('\n') : '（区间里没有内容。）', '', ...summary].join('\n') }
              }
              const paraBody = paraLines.join('\n')
              return { done: true, path: label, health, detail: [`${label}（P1 段落型档案——零条目行，按段落口径吐全文，不适用条目体检）：`, '', paraBody.length > 0 ? paraBody : '（空的或还不存在。）', '', ...summary].join('\n') + legacyText }
            }
            if (entryLines.length === 0) return { done: true, path: label, health, detail: [`${label}：还没有条目。`, ...summary].join('\n') + legacyText }
            // P3（2026-12-12）：接手视图 tail=N —— 按**文件尾部**取最新 N 条条目，
            // 时间倒序（最新在前），每条带行号+时间戳+前 40 字摘要（entryPreview 口径）。
            // 大档案（如暗影回忆录 517 条）新会话接手不用 read range 末尾手动拼；
            // 只读零副作用、不造索引、不改存储格式。规则/索引文件无条目，走上面的全文分支。
            if (tailArg !== null) {
              const picked = entryLines.slice(-tailArg).reverse()
              const tailEntries = picked.map(({ line, index }) => {
                const parsed = parseLine(line)
                return {
                  line: index + 1,
                  time: parsed.time,
                  kind: parsed.kind,
                  head: entryPreview(parsed, 40),
                }
              })
              const detail = [
                `${label}（接手视图 tail=${tailArg}）：全档 ${entryLines.length} 条，取最新 ${picked.length} 条（时间倒序，最新在前；健康度按全档统计）：`,
                '',
                ...tailEntries.map((entry) => `  ${entry.line}｜${entry.head}`),
                '',
                ...summary,
              ].join('\n') + legacyText
              return { done: true, path: label, health, detail, tailEntries }
            }
            if (wantsSlice) {
              // 区间语义：按**全文行号**切（与 forget/edit 的 line 同一个坐标系），
              // 不是"第 N 条条目"——跨续行对照垃圾位置时才不用换算。
              const total = allLines.length
              const end = rangeEnd !== null ? Math.min(rangeEnd, total) : total
              if (rangeStart > total) {
                return { done: true, path: label, health, detail: [`${label}${sliceNote(total)}`, '', `（区间起点 ${rangeStart} 超出全文 ${total} 行，没有内容返回。）`, ...summary].join('\n') }
              }
              const sliced = allLines.slice(rangeStart - 1, end).filter((line) => line.length > 0)
              const detail = [`${label}${sliceNote(total)}：`, '', sliced.length > 0 ? sliced.join('\n') : '（区间里没有条目行——可能全是空行/结构行/垃圾，用 clean 预览看形态。）', ...summary]
              return { done: true, path: label, health, detail: detail.join('\n') }
            }
            return { done: true, path: label, health, detail: [...entryLines.map(({ line }) => line), '', ...summary].join('\n') + legacyText }
          }
          if (action === 'move') {
            // 1.28.0 批量与候选：match 单条 / matches 批量（互斥，同传报错）；match 撞
            // 多条不再裸 throw，列 moveCandidates 让调用方 which 挑（与 forget/edit 同
            // 口径，P2-①/P8 时间戳撞车同一兜底）。批量保持"先匹配全部→逐条先落后删"：
            // 任一片段匹配失败整体不动，一个字节都不写。
            const matchInput = String(args?.match ?? '').trim()
            const matchesInput = Array.isArray(args?.matches) ? args.matches.map((m) => String(m ?? '').trim()) : null
            if (matchInput.length > 0 && matchesInput !== null) {
              throw new Error('move 的 match 与 matches 互斥：单条用 match，批量给 matches 数组，别同传')
            }
            if (matchInput.length === 0 && matchesInput === null) {
              throw new Error('move 需要 match（那条记忆的独特片段）或 matches（片段数组，批量搬去同一个 to）')
            }
            if (matchesInput !== null && matchesInput.length === 0) {
              throw new Error('matches 是空数组：至少给一个片段')
            }
            if (matchesInput !== null && matchesInput.some((m) => m.length === 0)) {
              throw new Error('matches 里有空片段——批量搬的每一条都得写清独特片段')
            }
            const which = Number.isSafeInteger(args?.which) ? args.which : null
            if (which !== null && which < 1) throw new Error(`which 是候选序号，从 1 开始，收到 ${which}`)
            const queries = matchesInput ?? [matchInput]
            const from = resolveTarget(args?.path)
            // 三文件边界：规则/索引不是条目档案，不能当 move 的来源
            //（规则文件不该被当条目挪来挪去；索引更不该被动）。
            if (isNonEntryFile(from)) {
              throw new Error('move 的来源不能是 rules.md / index.md——它们不是条目档案，规则文件不该被当条目挪来挪去')
            }
            const toInput = String(args?.to ?? '').trim()
            if (toInput.length === 0) throw new Error('move 需要 to：去向（分类路径、"core" 升入核心，或 "rules" 升为规则）')
            const toFile = resolveTarget(toInput)
            // 暂不开放 move 到 index：索引由 index 动作维护，不收记忆条目。
            if (toFile === indexFile()) {
              throw new Error('暂不开放 move 到 index：索引（index.md）由 index 动作维护，一行一个二级分类，不收记忆条目')
            }
            if (from === toFile) throw new Error('来源和去向是同一个地方')
            const moveRaw = readRaw(from)
            const fromItem = {
              file: from,
              label: from === coreFile() ? 'core' : from.slice(treeDir().length + 1, -3).replace(/\\/g, '/'),
              lines: moveRaw.split(/\r?\n/),
              beforeRaw: moveRaw,
            }
            const searched = [fromItem.label]
            const label = (file) =>
              file === coreFile()
                ? '核心记忆'
                : file === rulesFile()
                  ? '规则文件 rules.md'
                  : file === indexFile()
                    ? '索引文件 index.md'
                    : `分类档案 ${file.slice(treeDir().length + 1, -3).replace(/\\/g, '/')}`
            // ① 先把每个片段的匹配全部定下来（0 条 → 明说一条没动；多条 → 列候选）。
            const plan = []
            for (const query of queries) {
              const hits = listEntryMatches(fromItem.lines, query)
              if (hits.length === 0) {
                return {
                  done: false,
                  detail: [
                    `没找到包含 "${query}" 的记忆条目，一条都没动${queries.length > 1 ? `（这是批量第 ${queries.indexOf(query) + 1}/${queries.length} 个片段）` : ''}。`,
                    '要搬就把 match/matches 换成条目里的连续片段（或用 path 指定来源档案）再调一次 move。',
                  ].join('\n'),
                  moveCandidates: [],
                  searched,
                }
              }
              if (hits.length > 1) {
                const shown = hits.slice(0, MAX_FORGET_CANDIDATES)
                if (which !== null) {
                  if (which > hits.length) {
                    return {
                      done: false,
                      detail: `which=${which} 超出 1~${hits.length} 的候选范围，一条都没动。`,
                      moveCandidates: shown.map((idx) => entryCandidate(fromItem, idx, parseLine(fromItem.lines[idx]))),
                      searched,
                    }
                  }
                  plan.push(hits[which - 1])
                  continue
                }
                if (matchesInput !== null) {
                  // 批量里的撞多条：单个 which 无法逐片段消歧，整批中止（原子性）。
                  return {
                    done: false,
                    detail: [
                      `"${query}" 命中 ${hits.length} 条记忆，整批一条都没挪——批量 matches 不接受撞多条，把片段写独特再调一次（或用单条 match + which 消歧）。`,
                      '候选：',
                      ...shown.map((idx, i) => `  ${i + 1}) ${fromItem.label}｜第 ${idx + 1} 行｜${entryPreview(parseLine(fromItem.lines[idx]))}`),
                      ...(hits.length > shown.length ? [`  …还有 ${hits.length - shown.length} 条没列出。`] : []),
                    ].join('\n'),
                    moveCandidates: shown.map((idx) => entryCandidate(fromItem, idx, parseLine(fromItem.lines[idx]))),
                    searched,
                  }
                }
                return {
                  done: false,
                  detail: [
                    `"${query}" 命中 ${hits.length} 条记忆，一条都没挪——move 一次只挪一条，不猜。`,
                    '候选（挑一条，把 which 填它的序号再调一次 move；或把 match 写得更独特）：',
                    ...shown.map((idx, i) => `  ${i + 1}) ${fromItem.label}｜第 ${idx + 1} 行｜${entryPreview(parseLine(fromItem.lines[idx]))}`),
                    ...(hits.length > shown.length ? [`  …还有 ${hits.length - shown.length} 条没列出。`] : []),
                  ].join('\n'),
                  moveCandidates: shown.map((idx) => entryCandidate(fromItem, idx, parseLine(fromItem.lines[idx]))),
                  searched,
                }
              }
              plan.push(hits[0])
            }
            // ①b to=rules 的查重闸门：全部候选过闸才开写（批量里一条疑似重复就整体中止，
            // 与"全部匹配成功才开写"同一原子性口径）。
            if (toFile === rulesFile() && !args?.override) {
              const plannedTexts = plan.map((idx) => {
                const parsed = parseLine(fromItem.lines[idx].trim())
                return parsed !== null ? parsed.content : fromItem.lines[idx].trim()
              })
              const suspectMap = new Map()
              for (const text of plannedTexts) {
                for (const suspect of rulesDupSuspects(toFile, text)) suspectMap.set(suspect.para.index, suspect)
              }
              if (suspectMap.size > 0) {
                const suspects = [...suspectMap.values()]
                const shown = suspects.slice(0, 5)
                const lines = [
                  `升格中止：待搬内容与 rules.md 现有 ${suspects.length} 个段落疑似重复（章节头重合 + 内容关键词重合），一条都没写入。`,
                  '候选段落（确认是重复就别再升格，改这条规则用 rules-edit；确认不是同一规则就传 override: true 强制追加）：',
                ]
                shown.forEach((suspect, i) => lines.push(`  ${i + 1}) 第 ${suspect.para.start + 1}~${suspect.para.end} 行｜关键词重合 ${suspect.overlap} 个（重合度 ${suspect.score}）：${suspect.para.head}${suspect.para.head.length >= 40 ? '…' : ''}`))
                if (suspects.length > shown.length) lines.push(`  …还有 ${suspects.length - shown.length} 段没列出。`)
                return {
                  done: false,
                  detail: lines.join('\n'),
                  dupSuspects: shown.map((suspect) => ({
                    lineStart: suspect.para.start + 1,
                    lineEnd: suspect.para.end,
                    head: suspect.para.head,
                    overlap: suspect.overlap,
                    score: suspect.score,
                  })),
                }
              }
            }
            // ② 逐条"先落到去向、再从来源删"（1.14.0 顺序铁律：反过来一旦写去向失败，
            // 这条记忆就两边都没了）。后面的命中下标总比先删的大，用已删条数校正实际
            // 下标；全部匹配已在前一步定案，这里不会中途反悔。
            // 2026-12-09：to=rules 改为**复制升格**——只追加规则段，源条目原样保留；
            // 不再从来源删、也不再 rewriteFile 来源（其余字节一律不动）。
            const copyOnly = toFile === rulesFile()
            const movedPreviews = []
            let deduped = 0
            let deleted = 0
            for (const originalIndex of [...plan].sort((a, b) => a - b)) {
              // 读与删都用校正下标：plan 存的是原始下标，先删的条目会把后面的整体前移。
              const currentIndex = originalIndex - deleted
              const line = fromItem.lines[currentIndex].trim()
              const moved = moveOneLine(toFile, line, args)
              movedPreviews.push(entryPreview(parseLine(moved.text) ?? { time: '', kind: '', content: moved.text }))
              if (!moved.appended) deduped += 1
              if (!copyOnly) {
                fromItem.lines.splice(currentIndex, 1)
                deleted += 1
              }
            }
            // 写前对账（2026-12-10 1.30.9，Bug A）：move 从来源删条目同样守并发覆盖。
            if (!copyOnly) rewriteFile(from, fromItem.lines, fromItem.beforeRaw)
            const toNote = copyOnly
              ? (deduped === 0
                ? '已按规则文件的写法落成普通段落（去掉了条目的时间戳/前缀）；源条目原样保留，没删。'
                : `${deduped === plan.length ? '规则里已经有内容完全相同的段落，没重复追加' : `${deduped} 条与规则现有段落完全相同、没重复追加`}（源条目原样保留，没删）。`)
              : toFile === coreFile() ? '核心每轮都注入，确认它配得上这个分量。' : ''
            const resultLines = [
              `挪好了 ${plan.length} 条：${label(from)} → ${label(toFile)}。${toNote}`,
              ...movedPreviews.map((preview, i) => `  ${i + 1}) ${preview}`),
            ]
            return { done: true, detail: resultLines.join('\n') }
          }
          if (action === 'index') {
            const text = String(args?.content ?? '').trim()
            if (text.length === 0) throw new Error('index 需要 content：索引全文，"- 路径：这里放什么"一行一个二级分类')
            setIndex(text)
            return { done: true, detail: `索引更新好了，index.md 现在带着 ${text.split(/\r?\n/).length} 行目录；memory.md 里的旧索引段（如果有）已一次性剥掉。分类档案变了记得回来同步。` }
          }
          if (action === 'forget') {
            const needle = String(args?.match ?? '').trim()
            const which = Number.isSafeInteger(args?.which) ? args.which : null
            const lineNo = Number.isSafeInteger(args?.line) ? args.line : null
            if (needle.length === 0 && lineNo === null) {
              throw new Error('forget 需要 match（条目片段，也可以是时间戳如 "2026-11-13 12:50"），或者 line（文件行号，1 起）')
            }
            if (which !== null && which < 1) throw new Error(`which 是候选序号，从 1 开始，收到 ${which}`)
            // 1.34.5：预览调用记基线（预览=调用方看过这内容）；confirm 调用不刷
            // 基线——否则本次重读会把外部改动洗进基线、跨窗口守卫哑火（沙盘实锤）。
            const scope = forgetScope(args?.path, { rebaseline: args?.confirm !== true })
            const searched = scope.items.map((item) => item.label)
            const located = locateEntries(scope, needle, lineNo)
            const hits = located.hits

            // 0 命中：说清在哪些文件找的、有没有近似匹配。一条都不删。
            if (hits.length === 0) {
              const stamp = normalizeStamp(needle) ?? splitStampPrefix(needle)?.stamp ?? null
              const near = nearEntries(scope, needle, stamp)
              const fuzzy = near.length === 0 ? fuzzyEntries(scope, needle) : []
              const shown = near.length > 0 ? near.slice(0, MAX_FORGET_NEAR) : fuzzy
              const lines = ['没找到能对上的记忆条目，一条都没删。']
              if (located.lineMissed) {
                lines.push(`line=${lineNo} 在 ${scope.items[0].label} 里不是条目行（越界、空行，或者不是 "- [时间] …" 的形状）。`)
                // Bug C 补强（1.30.9）：失配行附近的条目行候选，省一次整档 read。
                const neighbors = neighborEntryCandidates(scope.items[0], lineNo)
                if (neighbors.length > 0) {
                  lines.push(`line=${lineNo} 附近的条目行（最近的在前，你要删的多半在这里面）：`)
                  neighbors.forEach((hit, i) => lines.push(`  ${i + 1}) 第 ${hit.index + 1} 行｜${entryPreview(hit.parsed)}`))
                  lines.push('要动手就把 line 换成上面某条的行号（或改用 match 片段定位），再调一次 forget。')
                }
              }
              if (needle.length > 0) lines.push(`match：「${needle}」（试过原样子串、时间戳、"时间戳 + 内容"三种对法）`)
              lines.push(
                `找过的地方（${searched.length} 个文件${scope.explicit ? '，path 指定' : '，没给 path 就扫了核心 + 全部分类档案'}）：${searched.join('、')}`,
              )
              if (near.length > 0) {
                lines.push(`近似命中 ${near.length} 条（把空白/标点/全半角归一化后能对上，不是精确命中，所以没删）——你是不是要找这些？`)
                shown.forEach((hit, i) => lines.push(`  ${i + 1}) ${hit.item.label}｜第 ${hit.index + 1} 行｜${entryPreview(hit.parsed)}`))
                if (near.length > shown.length) lines.push(`  …还有 ${near.length - shown.length} 条没列出，把 match 写得更准一点再找。`)
                lines.push('要动手就把 match 换成上面某条里的连续片段（或用 path + line 精确定位），再调一次 forget。')
              } else if (fuzzy.length > 0) {
                // 第五轮第一批：措辞对不上时给最相近的候选，不再裸"没有近似匹配"。
                lines.push(`原样子串对不上。最相近的 ${fuzzy.length} 条候选（按关键词重合度排的，你是不是要删其中一条？）：`)
                shown.forEach((hit, i) => lines.push(`  ${i + 1}) ${hit.item.label}｜第 ${hit.index + 1} 行｜重合词 ${hit.matchedWords.length > 0 ? hit.matchedWords.join('、') : '（仅 bigram 碎片）'}\n     ${entryPreview(hit.parsed)}`))
                lines.push('要动手就把 match 换成上面某条里的连续片段（复制预览里独特的一截），或用 path + line 精确定位，再调一次 forget。')
              } else {
                lines.push('也没有近似匹配。可以复制条目里的连续片段当 match，或用 path 指定档案、line 指定行号。')
              }
              if (which !== null) lines.push(`which=${which} 这次用不上：一条都没命中。`)
              return {
                done: false,
                detail: lines.join('\n'),
                matchedBy: 'none',
                candidates: [],
                nearMatches: shown.map((hit) => entryCandidate(hit.item, hit.index, hit.parsed)),
                fuzzyCandidates: fuzzy.map((hit) => ({
                  ...entryCandidate(hit.item, hit.index, hit.parsed),
                  score: hit.score,
                  matchedWords: hit.matchedWords,
                })),
                searched,
                removedFrom: '',
              }
            }

            // 命中多条（或 which 越界）：列全部候选、一条都不删，给 which/path 出路。
            const chosenIndex = which !== null ? (which <= hits.length ? which - 1 : -1) : hits.length === 1 ? 0 : -1
            if (chosenIndex === -1) {
              const shown = hits.slice(0, MAX_FORGET_CANDIDATES)
              const lines = [
                `match 命中 ${hits.length} 条记忆，一条都没删——forget 一次只删一条，不替你全删。`,
                '候选（挑一条，把 which 填它的序号再调一次 forget；也可以补 path 只在一个档案里找）：',
              ]
              shown.forEach((hit, i) => lines.push(`  ${i + 1}) ${hit.item.label}｜第 ${hit.index + 1} 行｜${entryPreview(hit.parsed)}`))
              if (hits.length > shown.length) lines.push(`  …还有 ${hits.length - shown.length} 条没列出，用 path 缩小范围再找。`)
              lines.push(`命中方式：${FORGET_MODE_LABEL[located.mode]}${which !== null ? `；which=${which} 超出 1~${hits.length} 的范围` : ''}。`)
              lines.push('继续：which=<序号>' + (scope.explicit ? '。' : '，或 path: "core" / 分类路径 只在一个档案里找。'))
              return {
                done: false,
                detail: lines.join('\n'),
                matchedBy: located.mode,
                candidates: shown.map((hit) => entryCandidate(hit.item, hit.index, hit.parsed)),
                nearMatches: [],
                searched,
                removedFrom: '',
              }
            }

            // 定位到唯一一条：只删这一条。
            const chosen = hits[chosenIndex]
            const previewLines = writePreviewLines({
              verb: '删除',
              label: chosen.item.label,
              line: chosen.index + 1,
              rawLine: chosen.item.lines[chosen.index],
              parsed: chosen.parsed,
              modeLabel: FORGET_MODE_LABEL[located.mode],
            })
            // 2026-12-12 防呆闸：默认只预览不落盘，confirm:true 才真写。
            if (args?.confirm !== true) {
              return {
                done: false,
                preview: true,
                detail: previewLines.join('\n'),
                matchedBy: located.mode,
                candidates: [],
                nearMatches: [],
                searched,
                removedFrom: '',
              }
            }
            const next = chosen.item.lines.slice()
            next.splice(chosen.index, 1)
            // 去掉尾部空行再回写：rewriteFile 会补一个换行，不然每删一条就多积一行空行。
            while (next.length > 0 && next[next.length - 1] === '') next.pop()
            // 写前对账（2026-12-10 1.30.9，Bug A）：forget 同样守并发覆盖，走 rewriteFile 的新可选参。
            rewriteFile(chosen.item.file, next, chosen.item.beforeRaw)
            const where = chosen.item.label === 'core' ? '核心记忆' : `分类档案 ${chosen.item.label}`
            const removed = entryPreview(chosen.parsed)
            const rest = hits.filter((_hit, i) => i !== chosenIndex)
            const detailLines = [
              `删掉了（${where} 第 ${chosen.index + 1} 行，${FORGET_MODE_LABEL[located.mode]}）：${removed}`,
              ...previewLines.slice(1),
            ]
            if (rest.length > 0) {
              detailLines.push(
                `注意：同样的 match 还命中 ${rest.length} 条副本，一条都没动——要删就再调一次 forget（现在 which 是 1~${rest.length}），或者先确认是不是该留一份。`,
              )
            }
            return {
              done: true,
              detail: detailLines.join('\n'),
              matchedBy: located.mode,
              candidates: rest.slice(0, MAX_FORGET_CANDIDATES).map((hit) => entryCandidate(hit.item, hit.index, hit.parsed)),
              nearMatches: [],
              searched,
              removedFrom: chosen.item.label,
            }
          }
          if (action === 'edit') {
            // 单条记忆正文编辑（2026-11-30）：match 定位口径与 forget 完全一致
            // （原样子串 / 时间戳 / 时间戳+内容 / 行号），命中多条列候选不猜；
            // 只改匹配那条的正文，时间戳保留原值（可选 new-time 换），
            // 文件里其余字节一个不动。
            // PC1（2026-12-08 第三轮）：批量 matches——与 move 同形（matches 与
            // match 互斥），同一 content 应用到全部命中条（同一档案簇语义）；
            // 全部匹配成功才统一落笔、任一失配整体不动；撞多条列候选中止；
            // 返回逐条报（file/line/新旧摘要）。
            // 1.34.5 fragment:true：片段替换——match 定位**条目**，content 是
            // 替换**条目内片段**的新文本；只动那一截，条目其余字节与时间戳不动。
            // 这是超长条目（>2KB）"改一句不用整条重打"的修法（fragment 下不再弹
            // forget+remember 警告）。护栏：片段在条目内命中多次拒绝列候选；
            // 替换后整条为空拒绝；默认预览（旧/新片段+上下文）confirm:true 才落笔；
            // 落笔走整文件重写 + SHA 前后对账 + 基线并发守卫（writeGuarded 全包）。
            const fragmentMode = args?.fragment === true
            const needle = String(args?.match ?? '').trim()
            const matchesInput = Array.isArray(args?.matches) ? args.matches.map((m) => String(m ?? '').trim()) : null
            const which = Number.isSafeInteger(args?.which) ? args.which : null
            const lineNo = Number.isSafeInteger(args?.line) ? args.line : null
            const expectSha = String(args?.expect ?? args?.expect_sha256_prefix ?? '').trim().toLowerCase()
            if (expectSha.length > 0 && !/^[0-9a-f]{6,64}$/.test(expectSha)) {
              throw new Error(`expect/expect_sha256_prefix 应是 6~64 位 hex 前缀，收到 "${expectSha}"`)
            }
            const newContent = args?.content
            if (needle.length > 0 && matchesInput !== null) {
              throw new Error('edit 的 match 与 matches 互斥：单条用 match，批量给 matches 数组，别同传')
            }
            if (matchesInput !== null && matchesInput.length === 0) {
              throw new Error('matches 是空数组：至少给一个片段')
            }
            if (matchesInput !== null && matchesInput.some((m) => m.length === 0)) {
              throw new Error('matches 里有空片段——批量接骨的每一条都得写清独特片段')
            }
            if (needle.length === 0 && matchesInput === null && lineNo === null) {
              throw new Error('edit 需要 match（条目片段，也可以是时间戳如 "2026-11-13 12:50"）或 line（文件行号），再加 content（新正文）')
            }
            if (fragmentMode) {
              // ---- 1.34.5 fragment 分支：片段替换（match 定位条目，content 替换片段）----
              let fragmentNewTimeIgnored = false
              if (matchesInput !== null) throw new Error('fragment 模式只走单条 match，不支持批量 matches——先把要改的条目定到唯一')
              fragmentNewTimeIgnored = args?.['new-time'] !== undefined || args?.newTime !== undefined
              if (lineNo !== null) throw new Error('fragment 模式用 match 定位条目，line 不适用（line+fragment 语义未定义，拒绝）')
              if (newContent === undefined || newContent === null || String(newContent).length === 0) {
                throw new Error('fragment 模式需要 content：要替换进去的新片段文本（就是 match 在条目内命中的那一截）')
              }
              const fragmentContent = String(newContent)
              // 1.34.5：预览记基线、confirm 不刷（同 forget 入口口径）。
              const scope = forgetScope(args?.path, { rebaseline: args?.confirm !== true })
              const searched = scope.items.map((item) => item.label)
              const located = locateEntries(scope, needle, null, { expect: expectSha })
              if (located.hits.length === 0) {
                const near = nearEntries(scope, needle, null)
                return {
                  done: false,
                  detail: [
                    `fragment edit：match「${needle}」没定位到任何条目，一个字节都没动。`,
                    near.length > 0
                      ? `近似命中 ${near.length} 条：\n${near.slice(0, MAX_FORGET_NEAR).map((hit, i) => `  ${i + 1}) ${hit.item.label}｜第 ${hit.index + 1} 行｜${entryPreview(hit.parsed)}`).join('\n')}\n要把 match 换成条目里的连续片段再试。`
                      : '修法：match 要同时能在条目正文里找到待替换的片段（原样子串），或用 path 把范围缩到单个档案。',
                  ].join('\n'),
                  matchedBy: 'none',
                  candidates: [],
                  nearMatches: near.slice(0, MAX_FORGET_NEAR).map((hit) => entryCandidate(hit.item, hit.index, hit.parsed)),
                  searched,
                  editedFrom: '',
                }
              }
              if (located.hits.length > 1 && which === null) {
                return {
                  done: false,
                  detail: [
                    `fragment edit：match 命中 ${located.hits.length} 条，一个字节都没动——先挑条目再谈片段。`,
                    ...located.hits.slice(0, MAX_FORGET_CANDIDATES).map((hit, i) => `  ${i + 1}) ${hit.item.label}｜第 ${hit.index + 1} 行｜${entryPreview(hit.parsed)}`),
                    '用 which=<序号> 挑一条，或用 path 限定档案。',
                  ].join('\n'),
                  matchedBy: located.mode,
                  candidates: located.hits.slice(0, MAX_FORGET_CANDIDATES).map((hit) => entryCandidate(hit.item, hit.index, hit.parsed)),
                  nearMatches: [],
                  searched,
                  editedFrom: '',
                }
              }
              const hit = which !== null ? located.hits[which - 1] : located.hits[0]
              if (hit === undefined) {
                return { done: false, detail: `which=${which} 超出 1~${located.hits.length} 的范围，一个字节都没动。`, searched, editedFrom: '' }
              }
              const wholeEntry = hit.item.lines[hit.index]
              const positions = []
              let from = 0
              for (;;) {
                const at = wholeEntry.indexOf(needle, from)
                if (at === -1) break
                positions.push(at)
                from = at + needle.length
              }
              if (positions.length === 0) {
                return {
                  done: false,
                  detail: [
                    `fragment edit：条目定位到了（${hit.item.label} 第 ${hit.index + 1} 行），但片段「${needle}」在这条正文里 0 命中。`,
                    'match 得同时满足两头：既能唯一定位条目，又是条目正文里的连续片段。复制预览里要改的那一截当 match 再试。',
                    `条目原文：${wholeEntry}`,
                  ].join('\n'),
                  matchedBy: located.mode,
                  candidates: [],
                  nearMatches: [],
                  searched,
                  editedFrom: '',
                }
              }
              if (positions.length > 1) {
                return {
                  done: false,
                  detail: [
                    `fragment edit：片段「${needle}」在该条目内命中 ${positions.length} 次（字节位 ${positions.join('、')}），不猜着换——一个字节都没动。`,
                    '修法：把 match 写得更长更独特（带上片段前后各几个字），或换 line+expect 精确定位后用普通 edit。',
                    `条目原文：${wholeEntry}`,
                  ].join('\n'),
                  matchedBy: located.mode,
                  candidates: [],
                  nearMatches: [],
                  searched,
                  editedFrom: '',
                }
              }
              const at = positions[0]
              const newEntry = wholeEntry.slice(0, at) + fragmentContent + wholeEntry.slice(at + needle.length)
              if (parseLine(newEntry) === null) {
                return {
                  done: false,
                  detail: [
                    'fragment edit 拒绝：替换后这一行不再是条目行（比如片段把 "- [时间]" 头换掉了）——片段替换只许动正文，不许动条目骨架。一个字节都没动。',
                    `替换后会变成：${newEntry.slice(0, 200)}`,
                  ].join('\n'),
                  searched,
                  editedFrom: '',
                }
              }
              const entryByteLen = Buffer.byteLength(wholeEntry, 'utf8')
              const ctxBefore = wholeEntry.slice(Math.max(0, at - 30), at)
              const ctxAfter = wholeEntry.slice(at + needle.length, at + needle.length + 30)
              const previewLines = [
                `fragment edit 预览（未落笔——confirm:true 才真写；只换片段那一截，条目其余字节与时间戳不动）：`,
                `  位置：${hit.item.label} 第 ${hit.index + 1} 行｜条目 ${entryByteLen} 字节｜片段字节位 ${at}`,
                `  旧片段：${needle}`,
                `  新片段：${fragmentContent}`,
                `  上下文：…${ctxBefore}[旧片段]${ctxAfter}… → …${ctxBefore}[新片段]${ctxAfter}…`,
                `  替换后整条：${newEntry.length > 300 ? `${newEntry.slice(0, 300)}…（共 ${Buffer.byteLength(newEntry, 'utf8')} 字节）` : newEntry}`,
                ...(fragmentContent.trim().length === 0 && newEntry.replace(/^(\s*-\s*\[[^\]]*\]\s*[^｜]*｜?\s*).*/, '$1').trim().length === 0
                  ? ['  ⚠ 新片段为空且替换后条目正文为空——这次预览通过但建议确认真要清空正文。']
                  : []),
                ...(fragmentNewTimeIgnored ? ['  （fragment 模式，new-time 已忽略——时间戳保留原值；要改时间戳用整条替换模式：fragment 省略 + content 给整条新正文）'] : []),
              ]
              if (args?.confirm !== true) {
                return {
                  done: false,
                  preview: true,
                  detail: previewLines.join('\n'),
                  matchedBy: located.mode,
                  candidates: [],
                  nearMatches: [],
                  searched,
                  editedFrom: '',
                }
              }
              if (fragmentContent.trim().length === 0) {
                const parsedOld = hit.parsed
                const afterPrefix = newEntry.replace(/^- \[[^\]]+\]\s*[^｜]*｜?\s*/, '')
                if (afterPrefix.length === 0) {
                  return {
                    done: false,
                    detail: 'fragment edit 拒绝：替换后整条正文为空（只剩时间戳/类别骨架）——要删条目用 forget，要留骨架就给个非空片段。一个字节都没动。',
                    searched,
                    editedFrom: '',
                  }
                }
              }
              const nextLines = hit.item.lines.slice()
              nextLines[hit.index] = newEntry
              const beforeSha = sha256Hex(hit.item.beforeRaw)
              const afterRawText = nextLines.join('\n')
              const afterSha = sha256Hex(afterRawText)
              // 写前对账 + 原子落盘（基线并发守卫 + 动作内 expectedBefore 对账都在 writeGuarded 里）。
              writeGuarded(hit.item.file, afterRawText, hit.item.beforeRaw)
              const afterHealth = fileHealth(readRaw(hit.item.file), { isCore: isCoreFile(hit.item.file), nonEntry: isNonEntryFile(hit.item.file) })
              return {
                done: true,
                detail: [
                  `片段替换完成（${hit.item.label === 'core' ? '核心记忆' : `分类档案 ${hit.item.label}`} 第 ${hit.index + 1} 行）：`,
                  `  旧片段：${needle}`,
                  `  新片段：${fragmentContent}`,
                  `  条目其余字节与时间戳一个没动（${entryByteLen}B → ${Buffer.byteLength(newEntry, 'utf8')}B）。`,
                  `SHA256 ${beforeSha.slice(0, 12)}… → ${afterSha.slice(0, 12)}…`,
                  ...(fragmentNewTimeIgnored ? ['（fragment 模式，时间戳未动）'] : []),
                ].join('\n'),
                matchedBy: located.mode,
                searched,
                editedFrom: hit.item.label,
                beforeSha256: beforeSha,
                afterSha256: afterSha,
                fragment: { oldFragment: needle, newFragment: fragmentContent, position: at },
                health: afterHealth,
              }
            }
            if (newContent === undefined || newContent === null || String(newContent).trim().length === 0) {
              throw new Error('edit 需要 content：那条记忆的新正文（整条替换，不带 "- [时间]" 前缀）')
            }
            if (which !== null && which < 1) throw new Error(`which 是候选序号，从 1 开始，收到 ${which}`)
            // 1.34.5：预览记基线、confirm 不刷（同 forget 入口口径）。
            const scope = forgetScope(args?.path, { rebaseline: args?.confirm !== true })
            const searched = scope.items.map((item) => item.label)

            // PC1 批量路径：每个片段先全部定位（含 which 挑选），任一片段 0 命中
            // 或撞多条 → 整体中止一个字节不动；全部定案后按文件分组统一落笔
            // （同一文件多行编辑共享一次 read→splice→write，行号降序防位移）。
            // 2026-12-19 1.32.8：matches 元素除字符串外也认 {match, expect_sha256_prefix}
            // （与 batch-delete 同形，老的字符串写法零变化）——给了哈希前缀就逐条对账，
            // 行号漂移/内容变了即整批拒写，不猜。
            if (matchesInput !== null) {
              const batchItems = args.matches.map((raw) => {
                if (typeof raw === 'string') return { match: raw.trim(), expect: '' }
                const m = String(raw?.match ?? '').trim()
                const e = String(raw?.expect_sha256_prefix ?? '').trim().toLowerCase()
                if (e.length > 0 && !/^[0-9a-f]{6,64}$/.test(e)) throw new Error(`matches[].expect_sha256_prefix 应是 6~64 位 hex 前缀，收到 "${e}"`)
                return { match: m, expect: e }
              })
              const plan = []
              for (const { match: query, expect: queryExpect } of batchItems) {
                const located = locateEntries(scope, query, null)
                if (located.hits.length === 0) {
                  return {
                    done: false,
                    editedFrom: '',
                    searched,
                    detail: [
                      `批量 edit 中止：片段「${query}」没有命中任何条目，${matchesInput.length} 条计划一条都没落笔。`,
                      '修法：把片段换成条目里的连续片段（或用 path 限定档案）再调一次；确认过的片段单独用 match+which 走单条路径。',
                    ].join('\n'),
                  }
                }
                if (located.hits.length > 1 && which === null) {
                  const shown = located.hits.slice(0, MAX_FORGET_CANDIDATES)
                  return {
                    done: false,
                    editedFrom: '',
                    searched,
                    detail: [
                      `批量 edit 中止：片段「${query}」命中 ${located.hits.length} 条，不猜——用 path 限定档案或把片段写得更独特，整体一条都没动。`,
                      ...shown.map((hit, i) => `  ${i + 1}) ${hit.item.label}｜第 ${hit.index + 1} 行｜${entryPreview(hit.parsed)}`),
                    ].join('\n'),
                  }
                }
                const hit = which !== null && located.hits.length > 1 ? located.hits[which - 1] : located.hits[0]
                if (hit === undefined) {
                  return { done: false, editedFrom: '', searched, detail: `which=${which} 超出「${query}」的 1~${located.hits.length} 候选范围，整体一条都没动。` }
                }
                if (queryExpect.length > 0 && !entryLineSha256(hit.item.lines[hit.index]).startsWith(queryExpect)) {
                  return {
                    done: false,
                    editedFrom: '',
                    searched,
                    detail: [
                      `批量 edit 中止：片段「${query}」命中第 ${hit.index + 1} 行，但内容哈希对不上（期望 ${queryExpect}，实际 ${entryLineSha256(hit.item.lines[hit.index]).slice(0, 12)}）——${matchesInput.length} 条计划一条都没落笔。`,
                      '修法：重 read 档案拿最新行内容重算哈希；行号漂移就看真实行号再定 expect。',
                    ].join('\n'),
                  }
                }
                plan.push({ query, hit })
              }
              // 全部定案 → 统一落笔。同文件多行按行号降序 splice，防先删位移。
              const byFile = new Map()
              for (const { query, hit } of plan) {
                if (!byFile.has(hit.item.file)) byFile.set(hit.item.file, { label: hit.item.label, lines: hit.item.lines.slice(), beforeRaw: readRaw(hit.item.file), edits: [] })
                byFile.get(hit.item.file).edits.push({ index: hit.index, parsed: hit.parsed, query })
              }
              const reports = []
              // 先把每一条的"旧全文/新全文/哈希/bytesDelta"算齐——预览与落笔共用同一份，
              // 避免预览说 A、实际写 B。
              for (const [file, group] of byFile) {
                group.edits.sort((left, right) => right.index - left.index)
                for (const edit of group.edits) {
                  const nextTimeRaw = String(args?.['new-time'] ?? args?.newTime ?? '').trim()
                  let newTime = edit.parsed.time
                  if (nextTimeRaw.length > 0) {
                    const stamp = normalizeStamp(nextTimeRaw)
                    if (stamp === null || stamp.kind === 'time') throw new Error(`new-time 认不出完整的日期时间（收到 "${nextTimeRaw}"）——写 "2026-11-30 21:30" 这种`)
                    newTime = stamp.value
                  }
                  // 整条替换（2026-12-16 修复）：多行条目要把头行+续行整块换掉，
                  // 只换命中行会让续行残留 → 正文重复。边界见 entryBlockEnd。
                  const blockEnd = entryBlockEnd(group.lines, edit.index)
                  const blockLines = blockEnd - edit.index
                  const rawBlock = group.lines.slice(edit.index, blockEnd).join('\n')
                  const guard = longEntryMidMatchGuard(rawBlock, edit.query, 'substring')
                  if (guard !== '') {
                    return {
                      done: false,
                      preview: true,
                      editedFrom: '',
                      searched,
                      detail: `批量 edit 写前拦截（${group.label} 第 ${edit.index + 1} 行，match「${edit.query}」）：\n${guard}`,
                    }
                  }
                  const editedLine = buildEditedEntry(newContent, newTime, edit.parsed.kind)
                  const truncGuard = editTruncationGuard(rawBlock, editedLine)
                  if (truncGuard !== '') {
                    return {
                      done: false,
                      preview: true,
                      editedFrom: '',
                      searched,
                      detail: `批量 edit 写前拦截（${group.label} 第 ${edit.index + 1} 行，match「${edit.query}」）：\n${truncGuard}`,
                    }
                  }
                  const previewLines = writePreviewLines({
                    verb: '替换',
                    label: group.label,
                    line: edit.index + 1,
                    rawLine: rawBlock,
                    parsed: edit.parsed,
                    newRawLine: editedLine,
                  })
                  group.lines.splice(edit.index, blockLines, editedLine)
                  reports.push({
                    file: group.label,
                    line: edit.index + 1,
                    match: edit.query,
                    oldPreview: entryPreview(edit.parsed),
                    newPreview: entryPreview(parseLine(editedLine) ?? { time: newTime, kind: '', content: String(newContent) }),
                    time: newTime,
                    previewLines,
                    blockLines,
                  })
                }
              }
              // 2026-12-12 防呆闸：默认只预览不落盘，confirm:true 才真写。
              if (args?.confirm !== true) {
                return {
                  done: false,
                  preview: true,
                  editedFrom: '',
                  searched,
                  detail: [
                    `批量 edit 预览：${reports.length}/${matchesInput.length} 条待改，本次一个字节都没动——确认无误再带 confirm:true 重调一次。`,
                    ...reports.flatMap((report, i) => [`  ${i + 1}) 第 ${report.line} 行｜match「${report.match}」`, ...report.previewLines.slice(1).map((line) => `     ${line}`)]),
                  ].join('\n'),
                }
              }
              for (const [file, group] of byFile) {
                // 写前对账 + 原子落盘（2026-12-10 1.30.9，Bug A）：批量 edit 也走
                // writeGuarded——先核对文件没被并发改过，再原子替换（细节见 writeGuarded）。
                writeGuarded(file, group.lines.join('\n'), group.beforeRaw)
              }
              return {
                done: true,
                editedFrom: [...new Set(reports.map((report) => report.file))].join('、'),
                searched,
                detail: [
                  `批量 edit 落笔 ${reports.length}/${matchesInput.length} 条（全部片段先匹配后统一落笔，任一失配整体不动）：`,
                  ...reports.flatMap((report, i) => [
                    `  ${i + 1}) ${report.file} 第 ${report.line} 行｜match「${report.match}」`,
                    ...report.previewLines.slice(1).map((line) => `     ${line}`),
                  ]),
                  `时间戳${String(args?.['new-time'] ?? '').trim().length > 0 ? '统一换新' : '全部保留原值'}；文件其余字节一个没动。`,
                ].join('\n'),
              }
            }

            // 2026-12-19 1.32.8：line 模式走严格定向（不退化子串）+ 可选哈希双因子；
            // line 与 match 同传时改成 AND 校验——先按 line 取行，再核对 match 真的
            // 在该行原文里，不满足即停（旧实现是 line 优先、match 完全不看）。
            let located = locateEntries(scope, needle, lineNo, { expect: expectSha })
            let lineMismatch = ''
            if (lineNo !== null && located.hits.length === 1 && needle.length > 0) {
              const hit = located.hits[0]
              if (!hit.item.lines[hit.index].includes(needle)) {
                lineMismatch = `line=${lineNo} 与 match「${needle}」不一致：这一行不是你以为的那条（行号漂移或档案变了），一个字节都没动。`
                located = { mode: 'none', hits: [], lineMissed: false }
              }
            }
            const hits = located.hits

            if (hits.length === 0) {
              if (lineMismatch !== '') {
                return { done: false, detail: lineMismatch, matchedBy: 'none', candidates: [], nearMatches: [], searched, editedFrom: '' }
              }
              if (lineNo !== null && located.lineMissed) {
                const lineItem = scope.items[0]
                const raw = lineNo - 1 >= 0 && lineNo - 1 < lineItem.lines.length ? lineItem.lines[lineNo - 1] : null
                const hashBad = raw !== null && parseLine(raw) !== null && expectSha.length > 0
                return {
                  done: false,
                  matchedBy: 'none',
                  candidates: [],
                  nearMatches: [],
                  searched,
                  editedFrom: '',
                  detail: hashBad
                    ? `内容哈希对不上——line=${lineNo} 这一行的内容不是你以为的那条（期望 ${expectSha}，实际 ${entryLineSha256(raw).slice(0, 12)}），一个字节都没动。\n修法：重新 read 拿最新行内容重算哈希，或用 batch-delete 同款 SHA 前缀口径。`
                    : [
                        `line=${lineNo} 不是 ${lineItem.label} 里的条目行（越界、空行/结构行），已按严格行号定向拒绝——本工具不退化到子串匹配，一个字节都没动。`,
                        ...(() => {
                          const neighbors = neighborEntryCandidates(lineItem, lineNo)
                          return neighbors.length > 0
                            ? [`line=${lineNo} 附近的条目行（最近的在前）：`, ...neighbors.map((hit, i) => `  ${i + 1}) 第 ${hit.index + 1} 行｜${entryPreview(hit.parsed)}`), '要动手就把 line 换成上面某条的行号（或用 match 片段定位），再调一次 edit。']
                            : []
                        })(),
                      ].join('\n'),
                }
              }
              const stamp = normalizeStamp(needle) ?? splitStampPrefix(needle)?.stamp ?? null
              const near = nearEntries(scope, needle, stamp)
              const fuzzy = near.length === 0 ? fuzzyEntries(scope, needle) : []
              const shown = near.length > 0 ? near.slice(0, MAX_FORGET_NEAR) : fuzzy
              const lines = ['没找到能对上的记忆条目，一个字节都没动。']
              if (located.lineMissed) {
                lines.push(`line=${lineNo} 在 ${scope.items[0].label} 里不是条目行（越界、空行，或者不是 "- [时间] …" 的形状）。`)
                // Bug C 补强（1.30.9）：失配行附近的条目行候选，省一次整档 read。
                const neighbors = neighborEntryCandidates(scope.items[0], lineNo)
                if (neighbors.length > 0) {
                  lines.push(`line=${lineNo} 附近的条目行（最近的在前，你要改的多半在这里面）：`)
                  neighbors.forEach((hit, i) => lines.push(`  ${i + 1}) 第 ${hit.index + 1} 行｜${entryPreview(hit.parsed)}`))
                  lines.push('要动手就把 line 换成上面某条的行号（或改用 match 片段定位），再调一次 edit。')
                }
              }
              if (needle.length > 0) lines.push(`match：「${needle}」（试过原样子串、时间戳、"时间戳 + 内容"三种对法）`)
              lines.push(
                `找过的地方（${searched.length} 个文件${scope.explicit ? '，path 指定' : '，没给 path 就扫了核心 + 全部分类档案'}）：${searched.join('、')}`,
              )
              if (near.length > 0) {
                lines.push(`近似命中 ${near.length} 条——你是不是要改这些？`)
                shown.forEach((hit, i) => lines.push(`  ${i + 1}) ${hit.item.label}｜第 ${hit.index + 1} 行｜${entryPreview(hit.parsed)}`))
                lines.push('要动手就把 match 换成上面某条里的连续片段（或用 path + line 精确定位），再调一次 edit。')
              } else if (fuzzy.length > 0) {
                // 第五轮第一批：措辞对不上（match 凭大意构造、条目里没有这句原话）时，
                // 给最相近的候选而不是裸"没有近似匹配"——与命中多条列候选同一体验。
                lines.push(`原样子串对不上。最相近的 ${fuzzy.length} 条候选（按关键词重合度排的，你是不是要改其中一条？）：`)
                shown.forEach((hit, i) => lines.push(`  ${i + 1}) ${hit.item.label}｜第 ${hit.index + 1} 行｜重合词 ${hit.matchedWords.length > 0 ? hit.matchedWords.join('、') : '（仅 bigram 碎片）'}\n     ${entryPreview(hit.parsed)}`))
                lines.push('要动手就把 match 换成上面某条里的连续片段（复制预览里独特的一截），或用 path + line 精确定位，再调一次 edit。')
              } else {
                lines.push('也没有近似匹配。可以复制条目里的连续片段当 match，或用 path 指定档案、line 指定行号。')
              }
              if (which !== null) lines.push(`which=${which} 这次用不上：一条都没命中。`)
              return {
                done: false,
                detail: lines.join('\n'),
                matchedBy: 'none',
                candidates: [],
                nearMatches: shown.map((hit) => entryCandidate(hit.item, hit.index, hit.parsed)),
                fuzzyCandidates: fuzzy.map((hit) => ({
                  ...entryCandidate(hit.item, hit.index, hit.parsed),
                  score: hit.score,
                  matchedWords: hit.matchedWords,
                })),
                searched,
                editedFrom: '',
              }
            }

            const chosenIndex = which !== null ? (which <= hits.length ? which - 1 : -1) : hits.length === 1 ? 0 : -1
            if (chosenIndex === -1) {
              const shown = hits.slice(0, MAX_FORGET_CANDIDATES)
              const lines = [
                `match 命中 ${hits.length} 条记忆，一个字节都没改——edit 一次只改一条，不猜。`,
                '候选（挑一条，把 which 填它的序号再调一次 edit；也可以补 path 只在一个档案里找）：',
              ]
              shown.forEach((hit, i) => lines.push(`  ${i + 1}) ${hit.item.label}｜第 ${hit.index + 1} 行｜${entryPreview(hit.parsed)}`))
              if (hits.length > shown.length) lines.push(`  …还有 ${hits.length - shown.length} 条没列出，用 path 缩小范围再找。`)
              lines.push(`命中方式：${FORGET_MODE_LABEL[located.mode]}${which !== null ? `；which=${which} 超出 1~${hits.length} 的范围` : ''}。`)
              return {
                done: false,
                detail: lines.join('\n'),
                matchedBy: located.mode,
                candidates: shown.map((hit) => entryCandidate(hit.item, hit.index, hit.parsed)),
                nearMatches: [],
                searched,
                editedFrom: '',
              }
            }

            const chosen = hits[chosenIndex]
            const nextTimeRaw = String(args?.['new-time'] ?? args?.newTime ?? '').trim()
            let newTime = chosen.parsed.time
            if (nextTimeRaw.length > 0) {
              const stamp = normalizeStamp(nextTimeRaw)
              if (stamp === null || stamp.kind === 'time') {
                throw new Error(`new-time 认不出完整的日期时间（收到 "${nextTimeRaw}"）——写 "2026-11-30 21:30" 这种`)
              }
              newTime = stamp.value
            }
            // 2026-12-16 修复：多行条目整块替换（头行 + 续行到下一个 `- [` / 空行 /
            // 结构行之前）。旧实现只换 chosen.index 一行，续行残留 → 正文重复两遍、
            // 标注夹在正文中段。其余行字节一个不动。
            const blockEnd = entryBlockEnd(chosen.item.lines, chosen.index)
            const blockLines = blockEnd - chosen.index
            const rawBlock = chosen.item.lines.slice(chosen.index, blockEnd).join('\n')
            // 2026-12-28 写前拦截：超长条目 + 句中子串 match 的整条替换会夹生，
            // 在预览阶段就拒（confirm:true 也过不去），不给"先警告再落笔"的机会。
            const guard = longEntryMidMatchGuard(rawBlock, needle, located.mode)
            if (guard !== '') {
              return {
                done: false,
                preview: true,
                detail: guard,
                matchedBy: located.mode,
                candidates: [],
                nearMatches: [],
                searched,
                editedFrom: '',
              }
            }
            const editedLine = buildEditedEntry(newContent, newTime, chosen.parsed.kind)
            const truncGuard = editTruncationGuard(rawBlock, editedLine)
            if (truncGuard !== '') {
              return {
                done: false,
                preview: true,
                detail: truncGuard,
                matchedBy: located.mode,
                candidates: [],
                nearMatches: [],
                searched,
                editedFrom: '',
              }
            }
            const previewLines = writePreviewLines({
              verb: '替换',
              label: chosen.item.label,
              line: chosen.index + 1,
              rawLine: rawBlock,
              parsed: chosen.parsed,
              newRawLine: editedLine,
              modeLabel: FORGET_MODE_LABEL[located.mode],
            })
            // 2026-12-12 防呆闸：默认只预览不落盘，confirm:true 才真写。
            // 两次真坑（line=106 实为旧记忆、match 命中开头整条覆盖）都是"定位对了、
            // 意图错了"，只有写前把整条原文摊开才能堵住；match/matches 同样过闸。
            if (args?.confirm !== true) {
              return {
                done: false,
                preview: true,
                detail: previewLines.join('\n'),
                matchedBy: located.mode,
                candidates: [],
                nearMatches: [],
                searched,
                editedFrom: '',
              }
            }
            const nextLines = chosen.item.lines.slice()
            nextLines.splice(chosen.index, blockLines, editedLine)
            // 字节级最小 diff：不用 rewriteFile（它固定补一个结尾换行，原文以 \n 结尾
            // 时会多积一个空行）。split(/\r?\n/) 在原文以换行结尾时尾部多出的那个 ''
            // join 回去正好还原；只换匹配那一行，其余字节一个不动。
            // （CRLF 文件会被归一成 LF——记忆库统一 LF，实测无此形态；语义不变。）
            // 写前对账 + 原子落盘（2026-12-10 1.30.9，Bug A）：
            //  · writeGuarded 先核对文件自本次读取以来没被并发改过（mem_sync rebase
            //    整文件换血、另一 agent 的 edit 都算）——不一致即拒绝，绝不静默覆盖；
            //  · atomicWrite 临时文件+rename 原子替换——rename 前后无半截文件，
            //    并发写入方读到的是完整的旧版或新版，不会读到"新正文+旧残骸"。
            writeGuarded(chosen.item.file, nextLines.join('\n'), chosen.item.beforeRaw)
            const where = chosen.item.label === 'core' ? '核心记忆' : `分类档案 ${chosen.item.label}`
            const rest = hits.filter((_hit, i) => i !== chosenIndex)
            const detailLines = [
              `改好了（${where} 第 ${chosen.index + 1} 行，${FORGET_MODE_LABEL[located.mode]}）：`,
              ...previewLines.slice(1),
              `时间戳${nextTimeRaw.length > 0 ? `换成 ${newTime}` : `保留原值 ${chosen.parsed.time}`}；文件其余字节一个没动。`,
            ]
            if (blockLines > 1) {
              detailLines.push(`这条是多行条目：头行 + ${blockLines - 1} 行续行已整块替换（旧版只换头行会留下重复正文）。`)
            }
            if (rest.length > 0) {
              detailLines.push(
                `注意：同样的 match 还命中 ${rest.length} 条副本，一条都没动——要改就再调一次 edit（现在 which 是 1~${rest.length}）。`,
              )
            }
            const afterHealth = fileHealth(readRaw(chosen.item.file), { isCore: isCoreFile(chosen.item.file), nonEntry: isNonEntryFile(chosen.item.file) })
            return {
              done: true,
              detail: detailLines.join('\n'),
              matchedBy: located.mode,
              candidates: rest.slice(0, MAX_FORGET_CANDIDATES).map((hit) => entryCandidate(hit.item, hit.index, hit.parsed)),
              nearMatches: [],
              searched,
              editedFrom: chosen.item.label,
              health: afterHealth,
            }
          }
          if (action === 'find-docs') {
            // 1.34.5：docs/ 树文档检索——lead 找文档不再靠猜名。三层匹配
            // （文件名 > 标题 > 内容），输出候选清单；只读零写入，硬边界与
            // read-docs 同一（细节见 findDocsMatches）。元数据仅供决策，
            // 精读用 read-docs。
            const regexInput = String(args?.regex ?? '').trim()
            if (regexInput.length > 0 && String(args?.query ?? '').trim().length > 0) {
              throw new Error('find-docs 的 query 与 regex 互斥：关键词检索用 query，正则检索用 regex，别同传')
            }
            const found = findDocsMatches(args?.query, args?.path, args?.limit, regexInput)
            const label = found.scopeRel.length > 0 ? `docs/${found.scopeRel}` : 'docs/'
            if (found.candidates.length === 0) {
              return {
                done: true,
                path: label,
                detail: [
                  `find-docs：docs/${found.scopeRel.length > 0 ? `${found.scopeRel}` : ''} 里没有命中「${found.tokens.join(' ')}」的文档（文件名/标题/全文三层都试过，已跳过 .bak-* 与二进制）。`,
                  '修法：换更短的词根（子串命中即可）、去掉多余词（多词是 AND 语义），或用 path 限定到子目录再试。',
                  '元数据仅供决策，精读用 read-docs（全文或 offset/limit 分段）。',
                ].join('\n'),
                candidates: [],
              }
            }
            const wayLabel = { filename: '文件名', title: '标题', content: '全文', regex: '正则' }
            // 1.34.5 修（find-docs 值校验炸）：candidates[] 必须按 output schema 的
            // FORGET_CANDIDATE_SCHEMA 出（path/file/line/time/kind/content/preview 七必填、
            // 不许额外字段）。findDocsMatches 内部用的 rel/abs/bytes/lines/title/way/
            // excerpts 是检索内部字段，不直接对外；这里做语义映射：
            //   path←rel、file←abs、line←首个摘录行（无摘录=0）、time/kind←空串
            //   （文档不是记忆条目，没有时间戳与类别）；
            //   content←把 标题/命中方式/字节行数/摘录 汇总成一段可读文本（元数据不丢）；
            //   preview←一行摘要（文件名命中方式 + 标题 + 首条摘录）。
            // 顶层 total 是未声明字段（additionalProperties:false 直接拒），去掉；
            // 总数已在 detail 首行说明，不丢信息。
            return {
              done: true,
              path: label,
              detail: [
                `find-docs：命中 ${found.candidates.length}${found.total > found.candidates.length ? `（共 ${found.total}，只显前 ${found.limit}）` : ''} 项，排序=文件名>标题>全文、同权重按大小升序：`,
                ...found.candidates.map((item, i) => {
                  const lines = [
                    `  ${i + 1}) [${wayLabel[item.way]}] ${item.rel}（${item.bytes}B / ${item.lines} 行）｜标题：${item.title.length > 0 ? item.title : '（无 # 标题行）'}`,
                    `     绝对路径：${item.abs}`,
                  ]
                  for (const excerpt of item.excerpts) {
                    lines.push(`     摘录 第 ${excerpt.line} 行±1：…${excerpt.before}【${excerpt.hit}】${excerpt.after}…`)
                  }
                  return lines.join('\n')
                }),
                '元数据仅供决策，精读用 read-docs（全文或 offset/limit 分段）。',
              ].join('\n'),
              candidates: found.candidates.map((item) => {
                const excerpts = Array.isArray(item.excerpts) ? item.excerpts : []
                const content = [
                  `命中方式：${wayLabel[item.way] || item.way}`,
                  `文件：${item.rel}`,
                  `标题：${item.title.length > 0 ? item.title : '（无 # 标题行）'}`,
                  `大小：${item.bytes}B / ${item.lines} 行`,
                  ...excerpts.map((e) => `第 ${e.line} 行：…${e.before}【${e.hit}】${e.after}…`),
                ].join('\n')
                const firstExcerpt = excerpts[0]
                const preview = `[${wayLabel[item.way] || item.way}] ${item.rel}${item.title.length > 0 ? `｜${item.title}` : ''}${firstExcerpt ? `｜第 ${firstExcerpt.line} 行：${firstExcerpt.hit.slice(0, 60)}` : ''}`
                return {
                  path: item.rel,
                  file: item.abs,
                  line: firstExcerpt ? firstExcerpt.line : 0,
                  time: '',
                  kind: '',
                  content,
                  preview,
                }
              }),
            }
          }
          if (action === 'regex-replace') {
            // 正则修改替换（2026-12-24 李浩授权）：防呆四闸=默认 dry-run 预演
            // （confirm:true 才落盘）/ .bak-时间戳备份 / atomicWrite 原子写 /
            // 范围限 memories/ 分类树（scope）或 docs/ 树（docs:true+path 子目录）；
            // rules.md / index.md / memory.md 核心不开放（各有专用工具）。
            // 条目头保护：默认把「- [时间戳]」前缀摘出正则作用域（allowHeader:true
            // 才放开）。落盘走 writeGuarded（PG 闸+跨调用基线+断言未变）。
            try {
              const result = regexReplaceCore(args)
              if (result.done) {
                return {
                  done: true,
                  path: args?.docs === true ? `docs/${String(args?.path ?? '').trim()}` : String(args?.path ?? args?.scope ?? '(全部分类树)'),
                  detail: [
                    `regex-replace：${result.summary}`,
                    ...(result.changed ?? []).map((c) => [
                      `  ${c.file}（${c.hits} 处）`,
                      ...c.sample.map((h) => `    第 ${h.line} 行：${h.before} ⇒ ${h.after}`),
                    ].join('\n')),
                    ...(result.changed ?? []).length > 0 ? ['备份：各改动文件同目录 .bak-时间戳（每文件一份，本轮各自生成）。'] : [],
                  ].join('\n'),
                  changed: (result.changed ?? []).map((c) => ({ file: c.file, abs: c.abs, hits: c.hits })),
                  summary: result.summary,
                }
              }
              return {
                done: false,
                preview: true,
                path: args?.docs === true ? `docs/${String(args?.path ?? '').trim()}` : String(args?.path ?? args?.scope ?? '(全部分类树)'),
                detail: [
                  `regex-replace（预演，未落盘）：${result.summary}`,
                  ...result.preview.map((p) => [
                    `  ${p.file}：`,
                    ...p.hits.map((h) => `    第 ${h.line} 行：${h.before} ⇒ ${h.after}`),
                  ].join('\n')),
                  '确认无误后带 confirm:true 再跑一次才真写（写前各文件自动 .bak-时间戳 备份）。',
                ].join('\n'),
                previewList: result.preview,
                totalHits: result.totalHits,
                filesChanged: result.filesChanged,
              }
            } catch (error) {
              return { done: false, detail: `regex-replace 被拒/失败（未落盘）：${error && error.message ? error.message : String(error)}` }
            }
          }
          if (action === 'read-docs') {
            // 只读记忆根 docs/ 下的记忆文档（hearts/、shared/、manuals/ 等）：
            // 硬边界 = 仅限 <记忆根>/docs/ 目录树（归一化前缀 + realpath 双重校验），
            // 工程文件/日志/系统路径一律拒绝。给 lead 亲读记忆文档用，不是通用文件读取器。
            // 无 path 时列 docs/ 目录树（只列文件名不读内容，case5 建议③：先探再读）。
            const pathInput = args?.path
            if (pathInput === undefined || pathInput === null || String(pathInput).trim().length === 0) {
              const listing = collectDocsTree()
              const detail = listing.length > 0
                ? [
                    `docs/ 目录树（相对 docs/ 的路径形态，共 ${listing.length} 项；子目录带 / 结尾）：`,
                    ...listing.map((item) => `  ${item}`),
                    '要读哪个就把相对路径填进 path（如 "shared/methodology/xxx.md"）；带 path 则读文件全文/列单目录。',
                  ].join('\n')
                : 'docs/ 目录还不存在或为空——还没写过记忆文档。'
              return { done: true, path: 'docs/', detail }
            }
            // 1.31.1 legacy 读分轨（read-docs）：primary docs/ 没有这个文件时，
            // 试 legacy 老记忆根的 docs/ 同相对路径（带来源标注；硬边界同样只认
            // <legacy>/docs/ 树内，resolveDocsPath 的校验逻辑原样适用）。
            let target
            try {
              target = resolveDocsPath(pathInput)
            } catch (primaryError) {
              // 1.34.5 .md 扩展名容错：路径不带 .md 时自动补一次重试（lead 实测
              // "找文档先猜名字"场景的直接缓解）。只有"文件不存在"才重试；
              // 边界/穿越/非法字符原样抛（不吞安全错误）。
              let recovered = false
              const notFound = primaryError instanceof Error && primaryError.message.startsWith('docs/ 下没有这个路径')
              const trimmedPath = String(pathInput).trim()
              if (notFound && !/\.md$/i.test(trimmedPath)) {
                try {
                  target = resolveDocsPath(`${trimmedPath}.md`)
                  recovered = true
                } catch {
                  /* 补 .md 也没有——走 legacy 分轨 / 原错误。 */
                }
              }
              if (!recovered) {
                const legacyHits = []
                for (const legacyRoot of legacyRoots()) {
                  const legacyDocs = join(legacyRoot, 'docs')
                  if (!existsSync(legacyDocs)) continue
                  try {
                    const hit = resolveDocsPathIn(legacyDocs, pathInput)
                    legacyHits.push(hit)
                  } catch {
                    /* 这个 legacy 根也没有，试下一个。 */
                  }
                }
                if (legacyHits.length === 0) throw primaryError
                const first = legacyHits[0]
                // 1.34.5：legacy 读到的原文同样记基线（write-docs 只落 primary，
                // 这里记了也只是防呆，不参与 primary 对账）。
                markSharedRead(first.path, first.raw)
                const lines = first.raw.split(/\r?\n/).length
                const more = legacyHits.length > 1 ? `（另有 ${legacyHits.length - 1} 个 legacy 根也有同名文件，只展示第一个）` : ''
                return {
                  done: true,
                  path: `docs/${first.label}`,
                  health: fileHealth(first.raw, { isCore: false, nonEntry: true }),
                  detail: `legacy 老记忆文档（搬家前正本，只读；新正本 docs/ 没有这份${more}）：\nlegacy 路径：${first.path}\n\ndocs/${first.label}（${first.bytes} 字节 / ${lines} 行，记忆文档不按条目口径检查，全文如下）：\n\n${first.raw.replace(/\s+$/, '')}`,
                }
              }
            }
            if (target.mode === 'dir') {
              const listing = target.entries.length > 0
                ? target.entries.map((name) => `  ${name}`).join('\n')
                : '  （空目录）'
              return {
                done: true,
                path: `docs/${target.label}`,
                detail: `docs/${target.label} 是目录，条目如下（末尾带 / 的是子目录，直接用 path 指到文件名读全文）：\n${listing}`,
              }
            }
            const lines = target.raw.split(/\r?\n/).length
            // 记忆文档不是条目档案：健康度用 fileHealth 的非条目口径（isNonEntryFile 语义），
            // required 字段全给全，别让宿主 schema 校验卡住。
            const docsHealth = fileHealth(target.raw, { isCore: false, nonEntry: true })
            // 1.34.5：读到的 docs 文档原文记基线——write-docs 覆盖前据此校验
            // "自读取后有没有被外部改过"（跨调用并发保护，细节见 guardWriteShared）。
            markSharedRead(target.path, target.raw)
            return {
              done: true,
              path: `docs/${target.label}`,
              health: docsHealth,
              detail: `docs/${target.label}（${target.bytes} 字节 / ${lines} 行，记忆文档不按条目口径检查，全文如下）：\n\n${target.raw.replace(/\s+$/, '')}`,
            }
          }
          if (action === 'write-docs') {
            // 写记忆文档（2026-12-09 第五轮第二批，case 6）：与 read-docs 共用同一
            // 硬边界（只写记忆根 docs/ 树内；工程文件/日志/系统路径/穿越/父目录
            // 不存在照拒）。预览制照 clean/rules-edit 的正面样本：默认只返回预览，
            // confirm:true 才真写——原子落盘 + 已存在自动 .bak-时间戳 备份 + SHA256。
            // fragment:true 片段替换（照 edit 的 fragment 口径）：match 定位文档内
            // 连续子串、content 替换该片段；命中多次/替换后整文档为空拒绝。
            const fragmentMode = args?.fragment === true
            const plan = writeDocsContent(args?.path, args?.content, args?.confirm, fragmentMode, args?.match)
            if (fragmentMode) {
              if (!plan.fragmentHit) {
                return {
                  done: false,
                  path: `docs/${plan.label}`,
                  detail: `write-docs fragment：match「${plan.needle ?? ''}」在 docs/${plan.label} 里 0 命中，一个字节都没动。把 match 写成文档里的连续子串再试。`,
                  targetPath: plan.path,
                }
              }
              if (plan.positions.length > 1) {
                return {
                  done: false,
                  path: `docs/${plan.label}`,
                  detail: [
                    `write-docs fragment：片段「${plan.needle}」在 docs/${plan.label} 里命中 ${plan.positions.length} 次（字符位 ${plan.positions.join('、')}），不猜着换——一个字节都没动。`,
                    '把 match 写长写独特（带上前后各几个字），或去掉 fragment:true 先 read-docs 读全文再整体重写。',
                  ].join('\n'),
                  targetPath: plan.path,
                  fragment: { oldFragment: plan.needle, newFragment: plan.fragmentContent, position: plan.positions[0], hits: plan.positions.length },
                }
              }
              if (plan.emptyAfter) {
                return {
                  done: false,
                  path: `docs/${plan.label}`,
                  detail: `write-docs fragment 拒绝：替换后整份文档为空——一个字节都没动。`,
                  targetPath: plan.path,
                }
              }
              const ctxBefore = plan.old.slice(Math.max(0, plan.at - 30), plan.at)
              const ctxAfter = plan.old.slice(plan.at + plan.needle.length, plan.at + plan.needle.length + 30)
              const previewLines = [
                `write-docs fragment 预览（未落盘——confirm:true 才真写；只换片段那一截，文档其余字节不动）：`,
                `  目标：${plan.path}`,
                `  旧片段：${plan.needle}`,
                `  新片段：${plan.fragmentContent}`,
                `  上下文：…${ctxBefore}[旧片段]${ctxAfter}… → …${ctxBefore}[新片段]${ctxAfter}…`,
                `  SHA256：${plan.beforeSha.slice(0, 12)}… → ${plan.afterSha.slice(0, 12)}…`,
                `  目标已存在——真写时会先在同目录留 .bak-时间戳 备份再覆盖。`,
              ]
              if (!plan.confirm) {
                return {
                  done: false,
                  path: `docs/${plan.label}`,
                  detail: previewLines.join('\n'),
                  targetPath: plan.path,
                  bytes: plan.bytes,
                  existed: true,
                  fragment: { oldFragment: plan.needle, newFragment: plan.fragmentContent, position: plan.at, hits: 1 },
                }
              }
              const backupPath = backupFile(plan.path)
              writeGuarded(plan.path, plan.after, plan.old)
              const afterSha = sha256Hex(readFileSync(plan.path, 'utf8'))
              return {
                done: true,
                path: `docs/${plan.label}`,
                detail: [
                  `片段替换完成：docs/${plan.label}（${plan.bytes} 字节，临时文件+rename 原子落盘）。`,
                  `  旧片段：${plan.needle}`,
                  `  新片段：${plan.fragmentContent}`,
                  `  文档其余字节一个没动；原文件已备份到 ${backupPath}。`,
                  `SHA256 ${plan.beforeSha.slice(0, 12)}… → ${afterSha.slice(0, 12)}…`,
                ].join('\n'),
                targetPath: plan.path,
                sha256: afterSha,
                beforeSha256: plan.beforeSha,
                bytes: plan.bytes,
                backupPath,
                fragment: { oldFragment: plan.needle, newFragment: plan.fragmentContent, position: plan.at, hits: 1 },
              }
            }
            const contentText = String(args?.content ?? '')
            if (!fragmentMode && contentText.length === 0) throw new Error('write-docs 需要 content：要写入的记忆文档全文（写空文件没意义，不如不写）')
            if (plan.unchanged) {
              return {
                done: true,
                path: `docs/${plan.label}`,
                detail: `docs/${plan.label} 已存在且内容与要写入的完全一致——一字未动、没留备份。\nSHA256：${sha256Hex(contentText)}`,
                sha256: sha256Hex(contentText),
                bytes: plan.bytes,
              }
            }
            const tailNote = plan.exists ? '目标已存在——真写时会先在同目录留 .bak-时间戳 备份再覆盖。' : '目标是新文件。'
            if (!plan.confirm) {
              return {
                done: false,
                path: `docs/${plan.label}`,
                detail: [
                  `write-docs 预览（未落盘——confirm:true 才真写）：`,
                  `  目标：${plan.path}`,
                  `  字节数：${plan.bytes}`,
                  `  首行：${plan.firstLine}`,
                  `  末行：${plan.lastLine}`,
                  `  ${tailNote}`,
                  '确认无误就带 confirm:true 再调一次；要改路径/内容直接改参数重调（预览阶段一个字节没动）。',
                ].join('\n'),
                targetPath: plan.path,
                bytes: plan.bytes,
                existed: plan.exists,
              }
            }
            let backupPath = ''
            if (plan.exists) backupPath = backupFile(plan.path)
            // 1.34.5 写动词跨调用并发保护：write-docs 覆盖已存在文件前，若本进程
            // 曾 read-docs 读过它（有基线）而盘上已被外部改 → 拒绝（细节见 guardWriteShared）。
            // 新文件/没读过 → 无基线放行；写后基线自动刷新（writeGuarded 内做）。
            writeGuarded(plan.path, contentText)
            const afterSha = sha256Hex(contentText)
            return {
              done: true,
              path: `docs/${plan.label}`,
              detail: [
                `写好了：docs/${plan.label}（${plan.bytes} 字节，临时文件+rename 原子落盘）。`,
                backupPath.length > 0 ? `原文件已备份到 ${backupPath}。` : '新文件，无需备份。',
                `SHA256：${afterSha}`,
              ].join('\n'),
              targetPath: plan.path,
              sha256: afterSha,
              bytes: plan.bytes,
              backupPath,
            }
          }
          if (action === 'clean') {
            // 清理被污染的分类档案里的非条目垃圾行（1.14.0）。
            // PB1（2026-12-07 第二轮）：默认只出 willPurge 预览（将删行区间+每段
            // 首末行原文+形态分类+与续行保护的关系），confirm:true 才落刀——
            // 12-07 动刀前外派检索员手工测绘 726 行的亲读纪律，长进工具里。
            const targetRaw = String(args?.path ?? '').trim()
            if (targetRaw.length === 0) throw new Error('clean 需要 path：要清理的分类档案路径（如 "事情/经验"，memories/ 下的 .md）')
            const target = resolveTarget(targetRaw)
            // 守卫一：只认分类档案。核心记忆、规则、索引都不是条目档案，拒绝清理。
            if (isCoreFile(target)) {
              throw new Error('clean 不能作用于核心记忆 memory.md——它是每轮注入的核心，不是分类档案；核心只用手动的 move/forget 收拾，拒绝清理')
            }
            if (isNonEntryFile(target)) {
              throw new Error('clean 只能作用于分类档案（memories/ 下的 .md）——rules.md / index.md 不是条目档案，拒绝清理')
            }
            if (!existsSync(target)) throw new Error(`clean 的目标档案不存在：${targetRaw}（clean 只清理已存在的分类档案，不会建新档）`)
            const raw = readRaw(target)
            // 1.34.5：读目标档案记基线（预览/真写同一读点；真写时 guardWriteShared 校验）。
            markSharedRead(target, raw)
            // P1（2026-12-20）：段落型档案（非空且零条目行）拒绝清理——条目口径会
            // 把它全部正文判 garbage，confirm 即整份清空（数据安全级，1.34.1 失灵点③）。
            // 正路是 read-docs 读全文 + write-docs 整份重写（docs/ 树的编辑通道）。
            // 混合形态（有条目行）不拦，维持现口径。报错文案与热载副本一字不差。
            if (paragraphFormOf(raw)) {
              const paraRel = target.slice(treeDir().length + 1, -3).replace(/\\/g, '/')
              throw new Error(
                `[P1 段落型保护] "${paraRel}" 是段落型档案（零条目行、有正经正文）——clean 的条目口径会把它整份判垃圾清空，拒绝执行。` +
                  `要改它走 read-docs 读全文 + write-docs 整份重写（两个动词都在正式版 memory_organize 里）。`,
              )
            }
            // 口径与 tree/read 的 fileHealth 完全同源：同一个 classifyLine（空行 / 结构行 /
            // 条目行 / 垃圾）。tree 报"非条目"的那些行，就是这里会删的行。
            const before = fileHealth(raw, { isCore: false })
            const label = `分类档案 ${target.slice(treeDir().length + 1, -3).replace(/\\/g, '/')}`
            const lines = raw.split(/\r?\n/)
            // 末尾换行拆出来的那个空串不是一行内容，别把它当"保留的尾行"。
            if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
            const indexState = { keepRules: true }
            const kinds = lines.map((line) => classifyLine(line, indexState))
            const kept = []
            const garbageIdx = []
            for (let i = 0; i < lines.length; i += 1) {
              if (kinds[i] === 'garbage') {
                garbageIdx.push(i)
                continue
              }
              kept.push(kinds[i] === 'empty' ? '' : lines[i])
            }
            // PB1：willPurge 分段（连续垃圾行并作一段；每段首末行原文 + 形态 +
            // 续行保护关系）。形态判定：段首能 parse 出条目 → 疑似条目（被 32 行
            // 上限放逐的巨型条目）；段内命中注入指纹 → 独白/注入；其余 → 疑似垃圾。
            const willPurge = []
            {
              let cursor = 0
              const preview = (text) => {
                const t = String(text ?? '').trim()
                return t.length > 60 ? `${t.slice(0, 60)}…` : t
              }
              while (cursor < garbageIdx.length) {
                let end = cursor
                while (end + 1 < garbageIdx.length && garbageIdx[end + 1] === garbageIdx[end] + 1) end += 1
                const start = garbageIdx[cursor]
                const stop = garbageIdx[end]
                const segLines = lines.slice(start, stop + 1)
                const firstEntry = parseLine(segLines[0].trim()) !== null
                const overRun = stop - start + 1 > MAX_CONTINUATION_RUN
                const injected = detectInjectedMarkers(segLines.join('\n'))
                const kindLabel = firstEntry
                  ? '疑似条目（超 32 行续行上限失去保护被当垃圾）'
                  : injected.length > 0
                    ? '独白/注入残留'
                    : '疑似垃圾'
                willPurge.push({
                  lineStart: start + 1,
                  lineEnd: stop + 1,
                  firstLine: preview(segLines[0]),
                  lastLine: preview(segLines[segLines.length - 1]),
                  lineCount: stop - start + 1,
                  kind: kindLabel,
                  overContinuationLimit: overRun,
                })
                cursor = end + 1
              }
            }
            const previewOnly = args?.confirm !== true
            // 无变化：一个字都不动，也不留备份（别拿备份文件烦人）。
            if (garbageIdx.length === 0) {
              return {
                done: true,
                path: label,
                detail: `${label} 没有可清理的非条目垃圾（内容行全是条目/结构行/疑似续行），文件一字未动、也没留备份。`,
                beforeBytes: before.bytes,
                afterBytes: before.bytes,
                beforeEntries: before.entries,
                afterEntries: before.entries,
                removedLines: 0,
                backupPath: '',
                willPurge: [],
              }
            }
            if (previewOnly) {
              const previewLines = [
                `预览（未落刀——PB1 预览闸门：clean 将删 ${willPurge.reduce((sum, seg) => sum + seg.lineCount, 0)} 行非条目垃圾、${willPurge.length} 段；补 confirm: true 才真清）：`,
                ...willPurge.map((seg, i) =>
                  `  ${i + 1}) 第 ${seg.lineStart}~${seg.lineEnd} 行（${seg.lineCount} 行）｜${seg.kind}${seg.overContinuationLimit ? '｜⚠ 超 32 行续行上限（巨型条目被放逐，删前亲读确认段里没夹关键数据）' : ''}\n     首行：${seg.firstLine}\n     末行：${seg.lastLine}`,
                ),
                '  动刀前把每段首末行读一遍：有要留的数据先抢救（forget/edit 或手动），再补 confirm。',
              ]
              return {
                done: false,
                path: label,
                detail: previewLines.join('\n'),
                beforeBytes: before.bytes,
                beforeEntries: before.entries,
                removedLines: 0,
                backupPath: '',
                willPurge,
              }
            }
            // 连续空行折叠成一个、首尾不留空行：清过一次的档案再清不会越清越肥。
            const tidy = []
            for (const line of kept) {
              if (line === '' && (tidy.length === 0 || tidy[tidy.length - 1] === '')) continue
              tidy.push(line)
            }
            while (tidy.length > 0 && tidy[tidy.length - 1] === '') tidy.pop()
            // 守卫二：动刀之前先在同目录留一份带时间戳的 .bak。备份失败会抛错，
            // 后面的 rewriteFile 根本走不到 —— 宁可不清，也不能清了没备份。
            const backupPath = backupFile(target)
            rewriteFile(target, tidy)
            const afterRaw = readRaw(target)
            const after = fileHealth(afterRaw, { isCore: false })
            // 诚实说明：`## …` 标题、`> 引用`、索引标记这类行按 tree 同口径算结构行、
            // clean 不动它们。所以"标题形状的注入痕迹"会留下来，tree 仍报注入指纹——
            // 这不是漏清，是口径使然，得让调用方知道（否则会以为 clean 没生效）。
            const leftover = detectInjectedMarkers(afterRaw)
            const leftoverNote = leftover.length > 0
              ? ` 注意：还剩 ${leftover.length} 行命中注入指纹（${[...new Set(leftover.map((hit) => hit.marker))].map((mark) => `「${mark}」`).join('、')}）——它们都是标题/索引标记这类结构行，按 tree 同口径 clean 不动；确认是误注入就手动删掉那一行。`
              : ''
            return {
              done: true,
              path: label,
              detail: `清理完成（confirm 已过）：${label} 删掉 ${garbageIdx.length} 行非条目垃圾、${willPurge.length} 段（${before.bytes} → ${after.bytes} 字节），条目 ${before.entries} → ${after.entries} 条；原文件已备份到 ${backupPath}。用 tree 复核这个档案的健康度。${leftoverNote}`,
              beforeBytes: before.bytes,
              afterBytes: after.bytes,
              beforeEntries: before.entries,
              afterEntries: after.entries,
              removedLines: garbageIdx.length,
              backupPath,
              willPurge,
            }
          }
          if (action === 'rules-edit') {
            // 1.30.5 A4 元规则编辑通道（mode:"meta"）：头注释块（<!-- --> 区）
            // 是"这个文件怎么改"的使用契约——活规矩要能随纪律演进。旧口径把
            // 注释块整块划为禁区是对的（防误伤 schema 标记），但把契约也焊死了：
            // 工具不让改、手编又被契约禁止，成了死锁。meta 模式 = 每类特殊文档
            // 标配的元规则编辑工具（第一个实现）：只动 <!-- --> 注释区内文字，
            // schema: v2 标记行本体焊死不可动；SHA256 对账 + 自动 .bak 同现行规矩。
            // 纪律（通用流程规范，A5 同款）：编辑特殊文档前先读其元规则（文件头
            // 注释块/使用契约），按契约行事——meta 编辑本身也要求先读后写。
            {
              const rulesRawForBaseline = readRaw(rulesFile())
              markSharedRead(rulesFile(), rulesRawForBaseline)
            }
            if (args?.mode === 'meta') {
              const raw = readRaw(rulesFile())
              const meta = rulesMetaBlock(raw)
              if (!meta) {
                return { done: false, detail: 'rules.md 没有头注释块（<!-- --> 区），meta 模式无目标。先用 schema 动作补 schema 标记，或确认文件头形状。' }
              }
              const newContent = args?.content
              if (newContent === undefined || newContent === null || String(newContent).trim().length === 0) {
                throw new Error('rules-edit mode:"meta" 需要 content：头注释块的新文字（可多行；schema: v2 标记行不需要包含——标记行焊死自动保留）')
              }
              // 内容合法性：调用方给的正文里不许再带 schema 标记行（它由工具自动
              // 保留在原位），避免双重标记或冒充标记行。
              const contentLines = String(newContent).replace(/\s+$/, '').split(/\r?\n/)
              if (contentLines.some((l) => /<!--\s*schema:\s*v\d+\s*-->/i.test(l) || l.trim() === '<!-- schema: v2 -->')) {
                return { done: false, detail: 'meta 正文里不要写 schema 标记行——schema: v2 标记由工具焊死保留在原位，正文只写契约文字。一个字节都没动。' }
              }
              const beforeRaw = raw
              // 组装新注释块：标记行（原位）+ 新契约正文 + 结尾 -->。
              // 结尾 --> 并入正文末行（2026-12-12 修复顺带）：单独成行会产生孤立
              // " -->" 行——正是旧病里堆出的碎片形状；并进末行让新块收口自然。
              // 双关闭符修复（2026-12-29 实测 bug 2）：逐行剥净 content 自带的
              // 关闭符（行尾可带空白；纯关闭符行整行丢弃），再由工具统一在末行补
              // 恰好一个——旧逻辑无条件追加，content 已带 --> 时会落出
              // "……底档。 --> -->"（裸 --> 漏在注释区外）。
              const strippedLines = []
              for (const line of contentLines) {
                const bare = line.replace(/\s*-->\s*$/, '')
                if (bare.trim().length === 0 && line.trim().length > 0) continue // 纯关闭符行：丢弃
                strippedLines.push(bare)
              }
              while (strippedLines.length > 0 && strippedLines[strippedLines.length - 1].trim().length === 0) strippedLines.pop()
              const contentLinesFull = strippedLines.length > 0
                ? [...strippedLines.slice(0, -1), `${strippedLines[strippedLines.length - 1]} -->`]
                : []
              const nextMeta = contentLinesFull.length > 0
                ? ['<!-- schema: v2 -->', ...contentLinesFull]
                : ['<!-- schema: v2 -->']
              const afterLines = [...beforeRaw.split('\n').slice(0, meta.start), ...nextMeta, ...beforeRaw.split('\n').slice(meta.end)]
              const afterRaw = afterLines.join('\n')
              if (afterRaw === beforeRaw) {
                return { done: true, detail: 'meta 新正文与现注释块内容一致（schema 标记行除外），文件一字未动、也没留备份。', beforeSha256: sha256Hex(beforeRaw), afterSha256: sha256Hex(afterRaw), bytesDelta: 0 }
              }
              if (args?.confirm !== true) {
                return {
                  done: false,
                  detail: [
                    '预览（未写入——meta 是**头注释块整块替换**语义；要真写补 confirm: true）：',
                    `  将替换第 ${meta.start + 1}~${meta.end} 行（schema: v2 标记行原位保留，正文换成你给的 ${contentLines.length} 行）：`,
                    ...meta.lines.map((textLine) => `  ｜ ${textLine}`),
                    `  替换后 bytesDelta 预估 ${afterRaw.length - beforeRaw.length >= 0 ? '+' : ''}${Buffer.byteLength(afterRaw, 'utf8') - Buffer.byteLength(beforeRaw, 'utf8')} 字节。`,
                  ].join('\n'),
                }
              }
              assertNoControlBytes(afterRaw, rulesFile())
              const backupPath = backupFile(rulesFile())
              atomicWrite(rulesFile(), afterRaw)
              return {
                done: true,
                detail: [
                  `改好了（rules.md 头注释块/meta，第 ${meta.start + 1}~${meta.end} 行整块替换；schema 标记行原位保留）：`,
                  `SHA256 ${sha256Hex(beforeRaw).slice(0, 12)}… → ${sha256Hex(afterRaw).slice(0, 12)}…（${Buffer.byteLength(beforeRaw, 'utf8')} → ${Buffer.byteLength(afterRaw, 'utf8')} 字节）`,
                  `原文件已备份到 ${backupPath}；段落区间与 schema 标记不受影响。`,
                ].join('\n'),
                backupPath,
                beforeSha256: sha256Hex(beforeRaw),
                afterSha256: sha256Hex(afterRaw),
                bytesDelta: Buffer.byteLength(afterRaw, 'utf8') - Buffer.byteLength(beforeRaw, 'utf8'),
              }
            }
            // rules.md 段落编辑（1.26.0）：定位一段（head/行号区间），整段替换为提供的
            // 正文；文件其余字节不动，schema 头和文件头注释块不属于任何段落、不可被
            // 误伤（它们永远不在段落区间里）。SHA256 纪律与条目 edit 同款。
            ensureCore()
            const raw = readRaw(rulesFile())
            const paragraphs = rulesParagraphs(raw)
            if (paragraphs.length === 0) throw new Error('rules.md 还没有任何段落（只有头注释），没有可编辑的目标')
            const lineNo = Number.isSafeInteger(args?.line) ? args.line : null
            const located = locateRulesParagraph(raw, args?.match, lineNo)
            const which = Number.isSafeInteger(args?.which) ? args.which : null
            if (located.hits.length === 0) {
              const lines = ['没找到能对上的规则段落，一个字节都没动。']
              if (lineNo !== null) lines.push(`line=${lineNo} 不在任何段落区间里（越界、空行、头注释块或空行分隔线）。`)
              else lines.push(`match：「${String(args?.match ?? '')}」按段落开头文字匹配（也认行号 line）。`)
              lines.push(`现文件共 ${paragraphs.length} 个段落，开头预览：`)
              paragraphs.slice(0, 10).forEach((para) => lines.push(`  - 第 ${para.start + 1}~${para.end} 行｜${para.head}${para.head.length >= 40 ? '…' : ''}`))
              return { done: false, detail: lines.join('\n'), ruleCandidates: paragraphs.slice(0, 10).map(rulesParaCandidate) }
            }
            if (located.hits.length > 1 && which === null) {
              const lines = [
                `match 命中 ${located.hits.length} 个规则段落，一个字节都没改——rules-edit 一次只改一段，不猜。`,
                '候选（挑一段，把 which 填它的序号再调一次 rules-edit；或用 line 精确指定行号）：',
              ]
              located.hits.slice(0, 10).forEach((para, i) => lines.push(`  ${i + 1}) 第 ${para.start + 1}~${para.end} 行｜${para.head}${para.head.length >= 40 ? '…' : ''}`))
              return { done: false, detail: lines.join('\n'), ruleCandidates: located.hits.slice(0, 10).map(rulesParaCandidate) }
            }
            const para = which !== null ? (located.hits[which - 1] ?? null) : located.hits[0]
            if (!para) {
              return { done: false, detail: `which=${which} 超出 1~${located.hits.length} 的范围，一个字节都没改。`, ruleCandidates: located.hits.slice(0, 10).map(rulesParaCandidate) }
            }
            const newContent = args?.content
            if (newContent === undefined || newContent === null || String(newContent).trim().length === 0) {
              throw new Error('rules-edit 需要 content：该段落的新正文（replace=整段替换；append-after/insert-before=插入的新段）')
            }
            const contentLines = String(newContent).replace(/\s+$/, '').split(/\r?\n/)
            // 1.28.0 mode：replace（默认，整段替换）/ append-after（锚段后插新段）/
            // insert-before（锚段前插新段）。append/insert 不动锚段一个字节——
            // 病根（2026-12-07 大整理实测）：想"在某段后面补一段"却用了整段替换语义，
            // 新正文把锚段连同它段内的 9 行引用清单全部吞掉。
            const mode = ['replace', 'append-after', 'insert-before', 'meta'].includes(args?.mode) ? args.mode : 'replace'
            if (args?.mode !== undefined && args?.mode !== null && String(args.mode) !== mode) {
              throw new Error(`mode 只认 "replace" / "append-after" / "insert-before" / "meta"，收到 "${String(args.mode)}"`)
            }
            // replace 的写前预览（willReplace）：不传 confirm:true 时只报"将被替换的行
            // 区间 + 原段全文 + bytesDelta"，一个字节都不落盘——整段替换语义比直觉大
            // （列表行全在段内），动手前必须让调用方看得见范围。
            // 例外：新正文与原段一致（零动作）不需要 confirm——幂等无破坏，直接照旧返回。
            const previewEdit = (replacement) => {
              const beforeRaw = readRaw(rulesFile())
              const beforeLines = beforeRaw.split('\n')
              const afterRaw = [...beforeLines.slice(0, para.start), ...replacement, ...beforeLines.slice(para.end)].join('\n')
              return {
                beforeRaw,
                afterRaw,
                delta: Buffer.byteLength(afterRaw, 'utf8') - Buffer.byteLength(beforeRaw, 'utf8'),
                beforeSha256: sha256Hex(beforeRaw),
              }
            }
            if (mode === 'replace') {
              const preview = previewEdit(contentLines)
              if (preview.afterRaw === preview.beforeRaw) {
                return { done: true, detail: '新正文与原段落内容一致（空白归一化后），文件一字未动、也没留备份。', beforeSha256: preview.beforeSha256, afterSha256: sha256Hex(preview.afterRaw), bytesDelta: 0 }
              }
              if (args?.confirm !== true) {
                const lines = [
                  `预览（未写入——rules-edit 的 replace 是**整段替换**语义；要真写补 confirm: true）：`,
                  `  将替换第 ${para.start + 1}~${para.end} 行（连续非空非注释非标题行算一段，列表行含在段内——替换范围比直觉大，看清再确认）：`,
                  ...para.text.split('\n').map((textLine) => `  ｜ ${textLine}`),
                  `  替换后 bytesDelta 预估 ${preview.delta >= 0 ? '+' : ''}${preview.delta} 字节。`,
                  `  只想"在某段后/前补一段"别用 replace：传 mode: "append-after" 或 "insert-before"，锚段一字不动。`,
                ]
                return {
                  done: false,
                  detail: lines.join('\n'),
                  ruleCandidates: [rulesParaCandidate(para)],
                }
              }
            }
            let result
            if (mode === 'append-after') {
              // 锚段后插：空行 + 新段（锚段与相邻段一字不动）。
              result = rulesApplyEdit(rulesFile(), { start: para.end, end: para.end, replacement: ['', ...contentLines] })
            } else if (mode === 'insert-before') {
              // 锚段前插：新段 + 空行（锚段与相邻段一字不动）。
              result = rulesApplyEdit(rulesFile(), { start: para.start, end: para.start, replacement: [...contentLines, ''] })
            } else {
              result = rulesApplyEdit(rulesFile(), { start: para.start, end: para.end, replacement: contentLines })
            }
            if (!result.changed) {
              return { done: true, detail: '新正文与原段落内容一致（空白归一化后），文件一字未动、也没留备份。', beforeSha256: sha256Hex(result.beforeRaw), afterSha256: sha256Hex(result.afterRaw), bytesDelta: 0 }
            }
            const delta = result.after.bytes - result.before.bytes
            const modeNote = mode === 'append-after'
              ? `在锚段（第 ${para.start + 1}~${para.end} 行，原文保留）之后插入了新段。`
              : mode === 'insert-before'
                ? `在锚段（第 ${para.start + 1}~${para.end} 行，原文保留）之前插入了新段。`
                : `第 ${para.start + 1}~${para.end} 行整段替换。`
            return {
              done: true,
              detail: [
                `改好了（rules.md ${modeNote}）：`,
                `  锚段开头：${para.head}${para.head.length >= 40 ? '…' : ''}`,
                `  新段开头：${(contentLines[0] ?? '').slice(0, 40)}${(contentLines[0] ?? '').length >= 40 ? '…' : ''}`,
                `SHA256 ${result.before.sha256.slice(0, 12)}… → ${result.after.sha256.slice(0, 12)}…（${result.before.bytes} → ${result.after.bytes} 字节，${delta >= 0 ? '+' : ''}${delta}）`,
                `原文件已备份到 ${result.backupPath}；头注释块与 schema 标记原样保留。`,
              ].join('\n'),
              backupPath: result.backupPath,
              beforeSha256: result.before.sha256,
              afterSha256: result.after.sha256,
              bytesDelta: delta,
              ...(rulesUnreadWarning() ? { warning: rulesUnreadWarning() } : {}),
            }
          }
          if (action === 'rules-forget') {
            // rules.md 段落删除（1.26.0）：与 rules-edit 同一套定位与候选机制，
            // 删除后报告被删原文全文（留痕）。schema 头与头注释块不可被删。
            ensureCore()
            const raw = readRaw(rulesFile())
            // 1.34.5：读 rules.md 记基线（真写时 guardWriteShared 校验跨窗口变更）。
            markSharedRead(rulesFile(), raw)
            const paragraphs = rulesParagraphs(raw)
            if (paragraphs.length === 0) throw new Error('rules.md 还没有任何段落（只有头注释），没有可删除的目标')
            const lineNo = Number.isSafeInteger(args?.line) ? args.line : null
            const located = locateRulesParagraph(raw, args?.match, lineNo)
            const which = Number.isSafeInteger(args?.which) ? args.which : null
            if (located.hits.length === 0) {
              const lines = ['没找到能对上的规则段落，一个字节都没动。']
              if (lineNo !== null) lines.push(`line=${lineNo} 不在任何段落区间里（越界、空行、头注释块或空行分隔线）。`)
              else lines.push(`match：「${String(args?.match ?? '')}」按段落开头文字匹配（也认行号 line）。`)
              lines.push(`现文件共 ${paragraphs.length} 个段落，开头预览：`)
              paragraphs.slice(0, 10).forEach((para) => lines.push(`  - 第 ${para.start + 1}~${para.end} 行｜${para.head}${para.head.length >= 40 ? '…' : ''}`))
              return { done: false, detail: lines.join('\n'), ruleCandidates: paragraphs.slice(0, 10).map(rulesParaCandidate) }
            }
            if (located.hits.length > 1 && which === null) {
              const lines = [
                `match 命中 ${located.hits.length} 个规则段落，一条都没删——rules-forget 一次只删一段，不猜。`,
                '候选（挑一段，把 which 填它的序号再调一次 rules-forget；或用 line 精确指定行号）：',
              ]
              located.hits.slice(0, 10).forEach((para, i) => lines.push(`  ${i + 1}) 第 ${para.start + 1}~${para.end} 行｜${para.head}${para.head.length >= 40 ? '…' : ''}`))
              return { done: false, detail: lines.join('\n'), ruleCandidates: located.hits.slice(0, 10).map(rulesParaCandidate) }
            }
            const para = which !== null ? (located.hits[which - 1] ?? null) : located.hits[0]
            if (!para) {
              return { done: false, detail: `which=${which} 超出 1~${located.hits.length} 的范围，一个字节都没动。`, ruleCandidates: located.hits.slice(0, 10).map(rulesParaCandidate) }
            }
            const result = rulesApplyEdit(rulesFile(), { start: para.start, end: para.end, replacement: [] })
            if (!result.changed) return { done: true, detail: '目标段已是空段（不该发生），文件一字未动。', bytesDelta: 0 }
            const removedText = para.text
            return {
              done: true,
              removedText,
              detail: [
                `删掉了（rules.md 第 ${para.start + 1}~${para.end} 行整段）。被删原文全文如下（留痕）：`,
                '---',
                removedText,
                '---',
                `SHA256 ${result.before.sha256.slice(0, 12)}… → ${result.after.sha256.slice(0, 12)}…（${result.before.bytes} → ${result.after.bytes} 字节）`,
                `原文件已备份到 ${result.backupPath}。`,
              ].join('\n'),
              backupPath: result.backupPath,
              beforeSha256: result.before.sha256,
              afterSha256: result.after.sha256,
              bytesDelta: result.after.bytes - result.before.bytes,
              ...(rulesUnreadWarning() ? { warning: rulesUnreadWarning() } : {}),
            }
          }
          if (action === 'index-check') {
            // index.md ↔ memories/ 目录树对账（1.26.0）：只报不改，结构化清单。
            // 第五轮第二批（case 1）：孤儿分两档——父档案括号内提及的设计性省略归
            // designMention（不算孤儿，带提及行号），完全未提及才算真孤儿。
            const result = indexCheck()
            return {
              done: true,
              detail: indexCheckLines(result).join('\n'),
              orphans: result.orphans,
              designMention: result.designMention,
              dead: result.dead.map((item) => ({ line: item.line, path: item.path, raw: item.raw })),
              bare: result.bare.map((item) => ({ line: item.line, path: item.path, raw: item.raw })),
              circular: result.circular.map((item) => ({ line: item.line, path: item.path, raw: item.raw })),
              duplicateGroups: result.dupGroups.map((group) => group.map((item) => ({ line: item.line, path: item.path }))),
              nearDuplicateGroups: result.nearGroups.map((group) => group.map((item) => ({ line: item.line, path: item.path }))),
              twinPending: [...result.twinPending],
            }
          }
          if (action === 'index-edit') {
            // 索引单行编辑（1.26.0）：按路径定位一行，只改该行简述/何时翻，
            // 其余行字节不动；命中多行或无此行时列候选/报错，不猜。
            ensureCore()
            {
              const indexRawForBaseline = readRaw(indexFile())
              markSharedRead(indexFile(), indexRawForBaseline)
            }
            const pathInput = String(args?.path ?? '').trim()
            const newBrief = String(args?.brief ?? '').trim()
            const newWhen = String(args?.when ?? '').trim()
            if (pathInput.length === 0) throw new Error('index-edit 需要 path：要改的索引行分类路径（如 "用户/口味"）')
            if (newBrief.length === 0 && newWhen.length === 0) throw new Error('index-edit 需要 brief（新简述）或 when（新"何时翻"场景），至少给一个；不想动的那个留空')
            const located = indexEditOne(pathInput)
            if (!located.ok) {
              if (located.hits.length === 0) {
                const near = located.near
                const lines = [`索引里没有路径为「${pathInput}」的行，一个字节都没动。`]
                // 第五轮第二批（case 1）：目标若是"父档案括号内提及"的设计性省略，
                // index-edit 改不到简述——提示提及行号，人工改父行括号列举。
                const mentioned = indexCheck().designMention.filter((item) => item.path === pathInput)
                if (mentioned.length > 0) {
                  lines.push(`不过它在索引里有"设计性省略"式的提及：第 ${mentioned[0].parentLine} 行（${mentioned[0].parentPath}）的括号列举里提到了它——要改简述得人工改那一行。`)
                }
                if (near.length > 0) {
                  lines.push('近似的行（子串对上了，不是精确命中，没改）：')
                  near.slice(0, 8).forEach((item) => lines.push(`  - 第 ${item.line} 行｜${item.raw}`))
                }
                lines.push('要新建索引行就补一条档案（remember/move 首次建档自动登记），或用 index 动作整体重写。')
                return { done: false, detail: lines.join('\n'), indexCandidates: near.slice(0, 8).map((item) => ({ line: item.line, path: item.path, raw: item.raw })) }
              }
              const lines = [
                `路径「${pathInput}」命中 ${located.hits.length} 行，一个字节都没改——index-edit 一次只改一行，不猜。`,
                '候选（这些行是重复行，本该只留一行；index-edit 只支持单行改简述，不支持 which 消重复行——先用 index-check 看全貌，再用 index 整篇重写 index.md 收掉重复行）：',
              ]
              located.hits.forEach((item, i) => lines.push(`  ${i + 1}) 第 ${item.line} 行｜${item.raw}`))
              return { done: false, detail: lines.join('\n'), indexCandidates: located.hits.map((item) => ({ line: item.line, path: item.path, raw: item.raw })) }
            }
            const which = Number.isSafeInteger(args?.which) ? args.which : null
            const item = located.item
            const raw = located.raw
            const originalLine = raw.split('\n')[item.line - 1]
            const rebuilt = rebuildIndexLine(originalLine, item, newBrief, newWhen)
            if (rebuilt === originalLine) {
              const afterRaw = raw
              return { done: true, detail: '新简述/何时翻与原行一致，文件一字未动、也没留备份。', beforeSha256: sha256Hex(raw), afterSha256: sha256Hex(afterRaw), bytesDelta: 0 }
            }
            const nextLines = raw.split('\n')
            nextLines[item.line - 1] = rebuilt
            const afterRaw = nextLines.join('\n')
            const backupPath = backupFile(indexFile())
            atomicWrite(indexFile(), afterRaw)
            const delta = Buffer.byteLength(afterRaw, 'utf8') - Buffer.byteLength(raw, 'utf8')
            return {
              done: true,
              detail: [
                `改好了（index.md 第 ${item.line} 行，只动这一行）：`,
                `  旧行：${originalLine.trim()}`,
                `  新行：${rebuilt.trim()}`,
                `SHA256 ${sha256Hex(raw).slice(0, 12)}… → ${sha256Hex(afterRaw).slice(0, 12)}…（${Buffer.byteLength(raw, 'utf8')} → ${Buffer.byteLength(afterRaw, 'utf8')} 字节，${delta >= 0 ? '+' : ''}${delta}）`,
                `原文件已备份到 ${backupPath}。`,
              ].join('\n'),
              backupPath,
              beforeSha256: sha256Hex(raw),
              afterSha256: sha256Hex(afterRaw),
              bytesDelta: delta,
            }
          }
          if (action === 'suggest-path') {
            // 归属建议（1.26.0，只读）：给一段待写内容找 memories/ 归属，top-3 候选，
            // 每个带完整路径、索引行原文、现有条目数；无命中明说并给建议。绝不写文件。
            const result = suggestPaths(args?.content, args?.kind)
            const lines = []
            if (result.noMatch) {
              lines.push('没有现成归属（top-3 无一命中）。')
              lines.push(result.advice)
            } else {
              lines.push(`候选 top-${result.top.length}（分词+关键词重合打分：档案内容 1 分/词，索引简述与"何时翻"2 分/词；只建议、不写入）：`)
              result.top.forEach((cand, i) => {
                lines.push(`  ${i + 1}) ${cand.path}（现有 ${cand.entries} 条）`)
                lines.push(`     索引行：${cand.indexLine.length > 0 ? cand.indexLine : '（索引无行，孤儿档案）'}`)
                lines.push(`     重合得分：${cand.score}`)
              })
              lines.push('对着"何时翻"原文判断：命中就 remember/move 进那个分类；都不贴切就新建分类或入 <kind>/杂记。')
            }
            return {
              done: true,
              detail: lines.join('\n'),
              top: result.top.map((cand) => ({ path: cand.path, file: cand.file, entries: cand.entries, indexLine: cand.indexLine, score: cand.score })),
              noMatch: result.noMatch,
              advice: result.advice,
            }
          }
          if (action === 'schema') {
            // 只给三文件的旧版头补 schema 标记：既不是万能改文件后门，也不写分类档案。
            ensureCore()
            const requested = String(args?.path ?? '').trim()
            const labelOf = { core: 'memory.md', '核心': 'memory.md', rules: 'rules.md', '规则': 'rules.md', index: 'index.md', '索引': 'index.md' }
            const fileOf = { core: coreFile, '核心': coreFile, rules: rulesFile, '规则': rulesFile, index: indexFile, '索引': indexFile }
            let targets
            if (requested === '') {
              targets = [
                { label: 'memory.md', file: coreFile() },
                { label: 'rules.md', file: rulesFile() },
                { label: 'index.md', file: indexFile() },
              ]
            } else {
              if (!Object.prototype.hasOwnProperty.call(fileOf, requested)) {
                throw new Error(`schema 的 path 只认 "core" / "rules" / "index"（或"核心"/"规则"/"索引"）这三个固定文件，不接受任意路径写入；收到 "${requested}"`)
              }
              targets = [{ label: labelOf[requested], file: fileOf[requested]() }]
            }
            const changed = []
            const kept = []
            for (const target of targets) {
              const before = readRaw(target.file)
              const after = insertSchemaMark(before)
              if (after.changed) {
                // PG 写入闸（2026-12-08）：schema 补标记的直写路径同检。
                assertNoControlBytes(after.text, target.file)
                atomicWrite(target.file, after.text)
                changed.push(target.label)
              } else {
                kept.push(target.label)
              }
            }
            const detail = [
              `schema 标记处理完成：补上 ${changed.length > 0 ? changed.join('、') : '（无）'}；已有标记跳过 ${kept.length > 0 ? kept.join('、') : '（无）'}。`,
              '只插入 `<!-- schema: v2 -->` 这一行，没有改动任何现有字节。',
            ].join('\n')
            return { done: true, detail }
          }
          if (action === 'sanitize') {
            // PF（2026-12-08 第四轮）：控制字节清洗——纯字节白名单，不碰条目结构。
            // 保留可打印字符、\n、\t 与全部 ≥0x20；摘除 \x00-\x08 与 \x0B-\x1F
            //（NUL 与 ASCII 控制字节不落多字节续位，按字节摘不伤中文）。
            // 行为四件套（照 edit 前缀闸门 / rules-edit 空 content 报错的正面样本）：
            // 不传 confirm 只出预览（行号/摘除计数/摘后前 60 字节/od -c 形状）、
            // confirm:true 才写、写前自动 .bak-时间戳、写后自验进报告。
            const scopeRaw = String(args?.path ?? args?.scope ?? '').trim()
            if (scopeRaw.length === 0) throw new Error('sanitize 需要 path：要清洗的档案（分类路径，或 core / rules / index；"all" = 全库三文件+memories/**）')
            const all = scopeRaw === 'all' || scopeRaw === '全库'
            // scope → 受检文件集合（all = 三文件 + 整棵 memories/ 树）。
            const targets = []
            if (all) {
              targets.push(coreFile(), rulesFile(), indexFile())
              for (const category of listTreeFiles()) targets.push(join(treeDir(), `${category}.md`))
            } else {
              targets.push(resolveTarget(scopeRaw))
            }
            const labelOf = (file) => (file === coreFile() ? 'core(memory.md)' : file === rulesFile() ? 'rules.md' : file === indexFile() ? 'index.md' : file.startsWith(treeDir()) ? file.slice(treeDir().length + 1, -3).replace(/\\/g, '/') : file)
            // 逐文件统计病灶（只读）。
            const found = []
            for (const file of [...new Set(targets)]) {
              if (!existsSync(file)) continue
              const raw = readRaw(file)
              // 1.34.5：受检文件记基线（预览与 confirm 同走这里；真写时 guardWriteShared 校验）。
              markSharedRead(file, raw)
              const stats = controlByteStats(raw)
              if (stats.total > 0) found.push({ file, raw, stats, label: labelOf(file) })
            }
            if (found.length === 0) {
              // 无病灶：一字不动、不留备份、明说"无需清洗"。
              const scanned = all ? `三文件 + memories/ 全部 ${targets.length} 个档案` : labelOf(targets[0])
              return {
                done: true,
                detail: `无需清洗：${scanned}里没有 NUL/控制字节（白名单 = 可打印 + \\n \\t + ≥0x20），文件一字未动、也没留备份。`,
                sanitized: [],
                removedBytes: 0,
                backupPath: '',
              }
            }
            const totalBytes = found.reduce((sum, item) => sum + item.stats.total, 0)
            // 预览：每个受影响行的 行号/摘除计数/摘后前 60 字节/od 形状。
            const perFile = found.map((item) => ({ ...stripControlBytesByLine(item.raw), stats: item.stats, label: item.label, file: item.file, raw: item.raw }))
            const detailRows = []
            for (const plan of perFile) {
              detailRows.push(`  ◇ ${plan.label}：${plan.stats.nul + plan.stats.ctrl} 个（NUL ${plan.stats.nul}、其余 ${plan.stats.ctrl}）`)
              for (const row of plan.rows.slice(0, 20)) {
                const od = row.od.length > OD_PREVIEW_MAX * 4 ? `${odShape([]) && ''}${row.od.slice(0, OD_PREVIEW_MAX * 4)}…（${row.removed} 字节）` : row.od
                detailRows.push(`    第 ${row.line} 行｜摘 ${row.removed}（NUL ${row.nul}）｜摘后：${row.head || '（空行）'}｜od：${od}`)
              }
              if (plan.rows.length > 20) detailRows.push(`    …该档案还有 ${plan.rows.length - 20} 行带病灶没列出。`)
            }
            if (all && args?.confirm !== true) {
              return {
                done: false,
                detail: [
                  `预览（all 全库清洗必须显式 confirm——将被清洗 ${found.length} 个文件、共摘除 ${totalBytes} 个控制字节）：`,
                  ...detailRows,
                  '  亲读每一行 od 形状与摘后预览，确认没误伤业务数据后补 confirm: true。',
                ].join('\n'),
                sanitized: [],
                removedBytes: 0,
                backupPath: '',
              }
            }
            if (!all && args?.confirm !== true) {
              const only = perFile[0]
              return {
                done: false,
                detail: [
                  `预览（未落刀——sanitize 预览闸门：${only.label} 将摘除 ${only.stats.nul + only.stats.ctrl} 个控制字节〔NUL ${only.stats.nul}、其余 ${only.stats.ctrl}〕、影响 ${only.rows.length} 行；补 confirm: true 才真清）：`,
                  ...detailRows,
                  '  亲读每一行 od 形状与摘后预览，确认没误伤业务数据后补 confirm: true。',
                ].join('\n'),
                sanitized: [],
                removedBytes: 0,
                backupPath: '',
              }
            }
            // confirm：逐文件 备份 → 摘除 → 原子写 → 自验（计数=0、行数不变、字节差=摘除数）。
            const sanitized = []
            let removedTotal = 0
            let lastBackup = ''
            for (const plan of perFile) {
              const beforeRaw = plan.raw
              const beforeLines = beforeRaw.split('\n').length
              const backupPath = backupFile(plan.file)
              lastBackup = backupPath
              const afterRaw = plan.next
              // 1.34.5：写后基线刷成刚写入的内容（sanitize 直写 atomicWrite，
              // 不走 writeGuarded——基线刷新要在这里补，否则下一步 edit 被旧基线误拦）。
              atomicWrite(plan.file, afterRaw)
              markSharedRead(plan.file, afterRaw)
              // 写后自验：全文控制字节计数=0、总行数不变、总字节数差=摘除数。
              const verify = controlByteStats(afterRaw)
              const afterLines = afterRaw.split('\n').length
              const byteDelta = Buffer.byteLength(afterRaw, 'utf8') - Buffer.byteLength(beforeRaw, 'utf8')
              const okVerify = verify.total === 0 && afterLines === beforeLines && byteDelta === -plan.stats.total
              sanitized.push({
                file: plan.label,
                removed: plan.stats.total,
                nul: plan.stats.nul,
                lines: plan.rows.length,
                backupPath,
                verify: okVerify ? '通过（清洗后控制字节=0、行数不变、字节差=摘除数）' : `未过（ctrl=${verify.total}，行数 ${beforeLines}→${afterLines}，字节差 ${byteDelta}）`,
              })
              removedTotal += plan.stats.total
            }
            return {
              done: true,
              detail: [
                `清洗完成：${sanitized.length} 个文件，共摘除 ${removedTotal} 个控制字节（写前各留 .bak；写后自验${sanitized.every((item) => item.verify.startsWith('通过')) ? '全部通过' : '⚠ 有未过项，见 sanitized[].verify'}）：`,
                ...sanitized.map((item) => `  ◇ ${item.file}：摘 ${item.removed}（NUL ${item.nul}，${item.lines} 行）｜自验：${item.verify}｜备份：${item.backupPath}`),
                '  用 git diff 或 tree 复核清洗结果；清洗备份按轮换纪律用 baks prune 收（有语义引用会拦）。',
              ].join('\n'),
              sanitized,
              removedBytes: removedTotal,
              backupPath: sanitized.length === 1 ? lastBackup : '',
            }
          }
          if (action === 'baks') {
            // PB3（2026-12-07 第二轮）：备份管家——列全部 .bak-*（按目标分组、时间、
            // 字节）；prune:true 按轮换纪律每个目标只留最新一份（删前逐文件核对
            // 名称是 `原名.bak-YYYYMMDD-HHMMSS(-N)` 形状才动手，绝不碰非备份文件）。
            const scanDirs = new Set()
            const rootDir = resolve(ensureRootDir().root)
            scanDirs.add(rootDir)
            for (const category of listTreeFiles()) scanDirs.add(join(treeDir(), category, '..'))
            const BAK_RE = /^(?<base>.+)\.bak-(?<stamp>\d{8}-\d{6})(?:-\d+)?$/
            const found = []
            for (const dir of scanDirs) {
              let names = []
              try {
                names = readdirSync(dir, { withFileTypes: true })
              } catch {
                continue
              }
              for (const item of names) {
                if (!item.isFile()) continue
                const match = BAK_RE.exec(item.name)
                if (match === null) continue
                const full = join(dir, item.name)
                let bytes = 0
                let mtime = ''
                try {
                  const stat = statSync(full)
                  bytes = stat.size
                  mtime = stat.mtime.toISOString().replace('T', ' ').slice(0, 19)
                } catch {
                  /* stat 不了也照样列（bytes 0 只作展示） */
                }
                found.push({
                  dir,
                  name: item.name,
                  // 目标名 = 备份名剥掉 .bak-时间戳 后缀本身（`rules.md.bak-…` 的目标
                  // 是 rules.md，不再补 .md——2026-12-07 首版多拼过一次，测试钉住）。
                  target: match.groups.base,
                  stamp: match.groups.stamp,
                  bytes,
                  mtime,
                  file: full,
                })
              }
            }
            found.sort((left, right) => (left.target === right.target ? (left.stamp < right.stamp ? 1 : -1) : left.target < right.target ? -1 : 1))
            if (!args?.prune) {
              if (found.length === 0) {
                return { done: true, detail: '没有 .bak-* 备份文件（root 与 memories/ 都扫过）。', baks: [] }
              }
              const byTarget = new Map()
              for (const bak of found) {
                if (!byTarget.has(bak.target)) byTarget.set(bak.target, [])
                byTarget.get(bak.target).push(bak)
              }
              const lines = [`备份清单：${found.length} 份 .bak-*，覆盖 ${byTarget.size} 个目标文件（新→旧）：`]
              const baksOut = []
              for (const [targetItem, baks] of byTarget) {
                lines.push(`  ${targetItem}（${baks.length} 份）：`)
                for (const bak of baks) {
                  lines.push(`    - ${bak.name}（${bak.bytes} 字节，mtime ${bak.mtime}）`)
                  baksOut.push({ name: bak.name, target: bak.target, bytes: bak.bytes, mtime: bak.mtime, file: bak.file })
                }
              }
              lines.push('轮换纪律：prune:true 每个目标只留最新一份，其余删掉（删前逐文件核对备份名形状，绝不碰非备份文件）。')
              return { done: true, detail: lines.join('\n'), baks: baksOut }
            }
            // prune：按目标分组，每组留 stamp 最新（found 已按 target 分组、组内新→旧）。
            // PA 语义引用闸（2026-12-08）：删每份备份前扫全库文本，找对备份文件名的
            // 字面引用（全名 + 目标名.bak- 前缀两种形态）——命中即拦下不删，报告列出
            // 每处 文件:行号+原文行；override:true（调用方确认"是陈年旧底"）才强制放行，
            // 放行在报告里留痕。只引 git 提交号不算命中——闸保护的是字面引用。
            const overrideAll = args?.override === true
            const referenceTexts = libraryTextFiles()
            const deleted = []
            const keptNewest = []
            const blockedRefs = []
            const overriddenList = []
            let cursor = 0
            while (cursor < found.length) {
              let end = cursor
              while (end + 1 < found.length && found[end + 1].target === found[cursor].target) end += 1
              keptNewest.push(found[cursor])
              for (let i = cursor + 1; i <= end; i += 1) {
                const bak = found[i]
                // 删前逐文件核对：名字必须再次匹配备份形状且确实位于记录的目录。
                if (!(BAK_RE.test(bak.name) && resolve(bak.file).startsWith(resolve(bak.dir)))) continue
                const refs = findBakNameReferences(referenceTexts, bak)
                if (refs.length > 0 && !overrideAll) {
                  // 语义引用命中且未 override：拦下不删。
                  blockedRefs.push({ bak: bak.name, refs })
                  continue
                }
                if (refs.length > 0 && overrideAll) {
                  overriddenList.push({ bak: bak.name, refs })
                }
                unlinkSync(bak.file)
                deleted.push(bak)
              }
              cursor = end + 1
            }
            const lines = [
              `轮换完成：留 ${keptNewest.length} 份最新备份，删掉 ${deleted.length} 份旧的${blockedRefs.length > 0 ? `，语义引用拦下 ${blockedRefs.length} 份` : ''}${overriddenList.length > 0 ? `，override 强制清掉 ${overriddenList.length} 份被引用底档` : ''}。`,
              ...keptNewest.map((bak) => `  留：${bak.name}（${bak.bytes} 字节）`),
              ...(deleted.length > 0 ? deleted.map((bak) => `  删：${bak.name}`) : []),
              ...(blockedRefs.length > 0
                ? [
                    '',
                    `⛔ 语义引用拦截（PA 闸，2026-12-08）：以下备份被记忆库文本字面引用，一个都没删——先改引用（edit 改指路）或确认是陈年旧底后传 override: true 强制放行：`,
                    ...blockedRefs.flatMap(({ bak, refs }) => [
                      `  ⊘ ${bak}（被 ${refs.length} 处引用）：`,
                      ...refs.slice(0, 8).map((ref) => `      ${ref.file}:${ref.line}｜${ref.via === 'full' ? '全名' : '去戳短形（短形引用无法定位具体哪份，同目标旧份一并拦下）'}｜${ref.text}`),
                      ...(refs.length > 8 ? [`      …还有 ${refs.length - 8} 处引用没列出。`] : []),
                    ]),
                  ]
                : []),
              ...(overriddenList.length > 0
                ? [
                    '',
                    `⚠ override 放行留痕（调用方确认是陈年旧底，备份已删、引用还在）：`,
                    ...overriddenList.map(({ bak, refs }) => `  ⚡ ${bak}（原被 ${refs.length} 处引用：${refs.slice(0, 3).map((ref) => `${ref.file}:${ref.line}`).join('、')}${refs.length > 3 ? ' 等' : ''}）`),
                    '  这些引用现在指向已删文件——尽快 edit 改指路或清理引用行。',
                  ]
                : []),
              '每个被删文件删前都按 `原名.bak-YYYYMMDD-HHMMSS(-N)` 形状核过名；非备份文件一律不碰；字面引用扫描面 = 三文件 + memories/** + docs/**（只引 git 提交号不算引用）。',
            ]
            return {
              done: true,
              detail: lines.join('\n'),
              baks: keptNewest.map((bak) => ({ name: bak.name, target: bak.target, bytes: bak.bytes, mtime: bak.mtime, file: bak.file })),
              pruned: deleted.length,
              blockedBaks: blockedRefs.map(({ bak, refs }) => ({ name: bak, refs })),
              overriddenBaks: overriddenList.map(({ bak }) => bak),
            }
          }
          if (action === 'check') {
            // PB5（2026-12-07 第二轮）：可疑条目检测——只报不删。clean 只管非条目
            // 垃圾，条目行内的病（光杆/模型腔/超长）只有 check 能报。
            // PC2（2026-12-08 第三轮）：long 条目加 hasDocs 双胞胎判定——
            // 提取正文 docs/ 引用并验两类根存在性，hasDocs:false（无 docs 本尊）
            // 排前面（先提炼再瘦身），hasDocs:true（缩指路就安全）排后面。
            // PC5（2026-12-08 第三轮）：留观/到期/复议扫描——到期（≤当天）条目
            // 列出来提醒复议，只报不删不改。
            const scopeRaw = String(args?.path ?? '').trim()
            const targets = []
            if (scopeRaw.length === 0 || scopeRaw === 'core' || scopeRaw === '核心') {
              targets.push({ label: 'core', file: coreFile() })
            }
            if (scopeRaw.length === 0) {
              for (const category of listTreeFiles()) targets.push({ label: category, file: join(treeDir(), `${category}.md`) })
            } else if (scopeRaw !== 'core' && scopeRaw !== '核心') {
              targets.push({ label: scopeRaw, file: join(treeDir(), normalizePath(scopeRaw)) })
            }
            // R3-d（2026-12-09 检索优化轮收尾）：核心超限醒目提示（与 tree 同口径）。
            const coreOverBytes = scopeRaw.length === 0 || scopeRaw === 'core' || scopeRaw === '核心' ? readRaw(coreFile()).length > MAX_CORE_CHARS : false
            // R3-c（2026-12-09 检索优化轮收尾）：topN 排序入口——默认不排序（保持
            // 原有 PC2 顺序与输出），传了就按「字节降序为主、可疑类型权重兜底」输出
            // 前 N 条，230 条超长时先啃最大的。
            const topN = Number.isSafeInteger(args?.topN) && args.topN > 0 ? Math.min(args.topN, 500) : null
            let suspects = []
            const reviewDues = []
            const today = todayString()
            for (const item of targets) {
              const raw = readRaw(item.file)
              if (raw.trim().length === 0) continue
              const fileLines = raw.split(/\r?\n/)
              fileLines.forEach((line, idx) => {
                const parsed = parseLine(line)
                if (parsed === null) return
                // PC5：留观/到期/复议标记（与可疑检测正交，一条可同时出现在两份清单里）
                for (const due of parseReviewDues(parsed.content)) {
                  if (due.date <= today) {
                    reviewDues.push({
                      file: item.label,
                      line: idx + 1,
                      time: parsed.time,
                      keyword: due.keyword,
                      date: due.date,
                      head: parsed.content.length > 60 ? `${parsed.content.slice(0, 60)}…` : parsed.content,
                    })
                  }
                }
                // P3（2026-12-20 施工单 P3，热载副本 D6 合并回正式版）：超长检测按
                // 「头行+全部续行」整块字节算（12-19 hh-slim 轮遗留的盲区：多行条目
                // 只算头行会报 1 实 13/17——头行短、正文在续行的条目漏报；头行长、
                // 续行短的虚报）。块边界与 entryBlockEnd 同口径：空行 / 下一条目头 /
                // 结构行截断。blockBytes 是整块口径；bytes 保留头行口径（预览/排序
                // 兼容，suspects 消费方不变）。块级判定必须在 suspiciousEntry 的
                // null 早退之前——短头行+长续行的条目头行口径无嫌疑（null），
                // 新检出靠这里的块级字节。
                const blockEnd = entryBlockEnd(fileLines, idx)
                let blockBytes = 0
                for (let bi = idx; bi < blockEnd; bi += 1) blockBytes += Buffer.byteLength(String(fileLines[bi] ?? '').trim(), 'utf8')
                const isLongByBlock = blockBytes > SUSPICIOUS_LONG_BYTES
                if (!isLongByBlock) {
                  const suspicion0 = suspiciousEntry(parsed, line)
                  if (suspicion0 === null) return
                  var suspicion = suspicion0
                } else {
                  const headBytes0 = Buffer.byteLength(line.trim(), 'utf8')
                  if (headBytes0 > SUSPICIOUS_LONG_BYTES) {
                    // 头行本身超长：沿用运行版 long 文案（头行口径），显示层再补整块数。
                    var suspicion = { kind: 'long', note: `超长条目（${headBytes0} 字节 > ${SUSPICIOUS_LONG_BYTES}）——tree 瘦身对象，提炼后缩行或搬 docs` }
                  } else {
                    // 头行不超、整块超：P3 的新检出（报 1 实 N 的盲区补上）。
                    var suspicion = { kind: 'long', note: `超长条目（头行+续行合并 ${blockBytes} 字节 > ${SUSPICIOUS_LONG_BYTES}，头行仅 ${headBytes0} 字节）——tree 瘦身对象，提炼后缩行或搬 docs` }
                  }
                }
                const suspect = {
                  file: item.label,
                  line: idx + 1,
                  time: parsed.time,
                  head: parsed.content.length > 40 ? `${parsed.content.slice(0, 40)}…` : parsed.content,
                  kind: suspicion.kind,
                  note: suspicion.note,
                  bytes: Buffer.byteLength(line.trim(), 'utf8'),
                  blockBytes,
                  blockLines: blockEnd - idx,
                }
                if (suspicion.kind === 'long') {
                  // PC2：docs 双胞胎判定——有本尊（缩指路就安全）vs 无本尊（先提炼再瘦身）。
                  const refs = extractDocsRefs(parsed.content)
                  const verified = refs.map((ref) => ({ ref, ...resolveDocsRef(ref) }))
                  suspect.hasDocs = verified.some((entry) => entry.exists)
                  suspect.docsRefs = verified.map((entry) => ({ ref: entry.ref, exists: entry.exists, path: entry.path }))
                }
                suspects.push(suspect)
              })
            }
            // PC2（默认路径保持不变）：无 docs 本尊的超长条目排前面（先提炼再瘦身）。
            // R3-c：topN 传了才叠加字节降序主键（默认零变化）——先啃最大的，同字节时
            // PC2 权重兜底（bare/monologue 优先于 long；long 内 hasDocs:false 优先）。
            const KIND_WEIGHT = { bare: 0, monologue: 1, long: 2 }
            const pc2Less = (left, right) => {
              const leftLong = left.kind === 'long'
              const rightLong = right.kind === 'long'
              if (leftLong && rightLong) {
                const leftHas = left.hasDocs === true
                const rightHas = right.hasDocs === true
                if (leftHas !== rightHas) return leftHas ? 1 : -1 // false 在前
                return 0
              }
              return 0
            }
            if (topN !== null) {
              const withIndex = suspects.map((suspect, index) => ({ suspect, index }))
              withIndex.sort((left, right) => {
                if (left.suspect.bytes !== right.suspect.bytes) return right.suspect.bytes - left.suspect.bytes
                const leftW = KIND_WEIGHT[left.suspect.kind] ?? 3
                const rightW = KIND_WEIGHT[right.suspect.kind] ?? 3
                if (leftW !== rightW) return leftW - rightW
                const pc2 = pc2Less(left.suspect, right.suspect)
                if (pc2 !== 0) return pc2
                return left.index - right.index
              })
              suspects = withIndex.map((item) => item.suspect)
            } else {
              suspects.sort(pc2Less)
            }
            const kindCount = { bare: 0, monologue: 0, long: 0 }
            for (const suspect of suspects) kindCount[suspect.kind] = (suspect.kind in kindCount) ? kindCount[suspect.kind] + 1 : 1
            const shownLimit = topN !== null ? topN : 40
            const lines = []
            if (coreOverBytes) {
              lines.push(`⚠⚠ 核心记忆超限：memory.md 已超每轮注入上限 ${MAX_CORE_CHARS} 字符——超限部分本轮不注入（只保留最前+最新的条目，中间被略过）。瘦身先用 tree 的 topEntries 挑大头，move 挪分类或 forget 删。`)
              lines.push('')
            }
            lines.push(...(suspects.length === 0
              ? [`扫描了 ${targets.length} 个档案（${targets.map((item) => item.label).join('、')}）：没有可疑条目。`]
              : [
                  `可疑条目 ${suspects.length} 条（光杆 ${kindCount.bare} / 模型腔 ${kindCount.monologue} / 超长 ${kindCount.long}）${topN !== null ? `——topN=${topN} 按字节降序排（先啃最大的）` : ''}——只报不删，确认没信息量的用 forget 删、要留内容的用 edit 改写：`,
                  ...suspects.slice(0, shownLimit).map((suspect) => {
                    const docsNote = suspect.kind === 'long'
                      ? `\n    ↳ hasDocs:${suspect.hasDocs === true ? 'true（有 docs 本尊，缩指路就安全）' : 'false（无本尊，先提炼再瘦身）'}${Array.isArray(suspect.docsRefs) && suspect.docsRefs.length > 0 ? `｜引用：${suspect.docsRefs.map((entry) => `${entry.ref}${entry.exists ? '' : '（缺件）'}`).join('、')}` : ''}`
                      : ''
                    // P3：long 条目显示整块口径（头行+续行），bare/monologue 显示头行口径。
                    const byteNote = suspect.kind === 'long' && Number.isInteger(suspect.blockBytes) && suspect.blockBytes !== suspect.bytes
                      ? `${suspect.blockBytes} 字节（头行+续行 ${suspect.blockLines} 行整块；头行 ${suspect.bytes}）`
                      : `${suspect.bytes} 字节`
                    return `  - ${suspect.file} 第 ${suspect.line} 行｜[${suspect.time}] ${suspect.head}（${byteNote}）\n    ↳ ${suspect.kind}：${suspect.note}${docsNote}`
                  }),
                  ...(suspects.length > shownLimit ? [`  …还有 ${suspects.length - shownLimit} 条没列出（${topN !== null ? '调大 topN 或' : ''}path 缩小范围再看）。`] : []),
                ]))
            if (reviewDues.length > 0) {
              lines.push('')
              lines.push(`⏰ 留观/到期/复议扫描（PC5）：${reviewDues.length} 条已到期（≤ ${today}），提醒复议——只报不删不改：`)
              for (const due of reviewDues.slice(0, 20)) {
                lines.push(`  - ${due.file} 第 ${due.line} 行｜[${due.time}] ${due.keyword} ${due.date}｜${due.head}`)
              }
              if (reviewDues.length > 20) lines.push(`  …还有 ${reviewDues.length - 20} 条没列出。`)
            }
            return { done: true, detail: lines.join('\n'), suspects: topN !== null ? suspects.slice(0, topN) : suspects, reviewDues }
          }
          if (action === 'check-docs') {
            // PC3（2026-12-08 第三轮）：条目内引用体检——扫全部条目正文的 docs/…
            // 引用（记忆根 docs/ 与记忆根父目录 docs/ 两类根都验），死链标出。
            // 背景：12-08 01:00 验证 17 个收口文档是外派检索员手工 ls 的；
            // index-check 只对账索引不验正文引用。只报不修。
            const scopeRaw = String(args?.path ?? '').trim()
            const targets = []
            if (scopeRaw.length === 0 || scopeRaw === 'core' || scopeRaw === '核心') {
              targets.push({ label: 'core', file: coreFile() })
            }
            if (scopeRaw.length === 0) {
              for (const category of listTreeFiles()) targets.push({ label: category, file: join(treeDir(), `${category}.md`) })
            } else if (scopeRaw !== 'core' && scopeRaw !== '核心') {
              targets.push({ label: scopeRaw, file: join(treeDir(), normalizePath(scopeRaw)) })
            }
            const refs = []
            const judgedRules = readJudgedDeadLinks() // P2：单条已裁决豁免（无配置=空，行为不变）
            for (const item of targets) {
              const raw = readRaw(item.file)
              if (raw.trim().length === 0) continue
              const fileLines = raw.split(/\r?\n/)
              fileLines.forEach((line, idx) => {
                const parsed = parseLine(line)
                if (parsed === null) return
                for (const ref of extractDocsRefs(parsed.content)) {
                  const verdict = resolveDocsRef(ref)
                  // C 项线索提示（2026-12-08 第四轮）：死链对每条标注"引用像哪类根 +
                  // 对应根目录在不在本机"，接手人不用再人肉猜去哪找。
                  const hint = buildRefHint(ref, verdict)
                  const deviceTag = deviceTagOf(parsed.content)
                  // C2 豁免（2026-12-09 第五轮第二批）：引用在 foreignDocRoots 豁免根下
                  // 本机盘上真实命中（或模式根下前缀命中）→ 归"他机本地"档，不算死链。
                  // 豁免不验证记忆根、不改变 exists；本机看不见的根不豁免（判据保守）。
                  const exempt = verdict.exists ? { hit: false, root: '' } : docsRefExempt(ref)
                  // C1 疑似他机档（第五轮第二批，case 2 建议①）：无【设备】标记、无豁免
                  // 命中，但正文裸提设备词/引用名含他机主题词 → suspectForeign，降级提示
                  // 不算真死链（判据保守：吃不准的留 dead，不把真死链洗白）。
                  const suspicion = exempt.hit || deviceTag.length > 0 ? { suspect: false, reason: '' } : suspectForeignOf(parsed.content, ref)
                  // P2：单条已裁决豁免——file+line+ref 三项全等命中（或 refOnly 字符串仅按 ref）。
                  // 只在"本来会判 dead"的引用上生效；命中即静音、不进死链清单，带理由留痕。
                  const judged = judgedRules.find((rule) =>
                    rule.ref === ref && (rule.refOnly || (rule.file === item.label && rule.line === idx + 1)),
                  ) ?? null
                  const entry = {
                    file: item.label,
                    line: idx + 1,
                    time: parsed.time,
                    ref,
                    exists: verdict.exists,
                    resolvedPath: verdict.path,
                    // 返修一②：两类根都不存在 + 条目带【设备】标记 → 他机本地 docs，
                    // 不算死链（deviceLocal:true 单独分流）。
                    deviceLocal: !verdict.exists && deviceTag.length > 0,
                    device: deviceTag,
                    // C2：foreignDocRoots 豁免命中 → 也归他机档（exemptRoot 带命中的根/模式）。
                    exemptRoot: exempt.hit ? exempt.root : '',
                    // C1：疑似他机（启发证据；suspectForeign=true 不进死链清单）。
                    suspectForeign: !verdict.exists && !exempt.hit && deviceTag.length === 0 && suspicion.suspect,
                    suspicionReason: suspicion.reason,
                    // 返修一①：前缀试探多命中 → ambiguous（不算死链不算活链，列候选）。
                    ambiguous: verdict.ambiguous,
                    candidates: verdict.candidates,
                    // P2：judged 命中 → dead=false（静音档），不进死链清单。
                    judged: judged !== null,
                    judgedReason: judged?.reason ?? '',
                    dead: !verdict.exists && !verdict.ambiguous && deviceTag.length === 0 && !exempt.hit && !suspicion.suspect && judged === null,
                    hint,
                  }
                  refs.push(entry)
                }
              })
            }
            const dead = refs.filter((entry) => entry.dead)
            const deviceLocalRefs = refs.filter((entry) => entry.deviceLocal)
            const suspectForeignRefs = refs.filter((entry) => entry.suspectForeign)
            const exemptRefs = refs.filter((entry) => entry.exemptRoot.length > 0)
            const judgedRefs = refs.filter((entry) => entry.judged) // P2：已裁决静音档
            const ambiguousRefs = refs.filter((entry) => entry.ambiguous)
            const alive = refs.filter((entry) => entry.exists)
            // C3 置信度（2026-12-09 第五轮第二批，case 2 建议③）：ambiguous 候选按
            // "引用前缀覆盖候选名的比例 + 唯一命中加成"打分——前缀越长越唯一越高
            // （简报口径"候选长度/前缀长度"按"前缀越长越唯一越高"的意图取倒数实现：
            // rel 长度/最长候选叶长，越接近 1 = 引用几乎给全了名字）。口径照 graft
            // 的三档风格（阈值 0.8/0.55），只报不修。
            const confidenceOf = (entry) => {
              const leaves = entry.candidates.map((candidate) => basename(candidate))
              const best = leaves.reduce((acc, leaf) => Math.max(acc, leaf.length), 0)
              const relForScore = String(entry.ref ?? '').replace(/^docs\//, '')
              const ratio = best > 0 ? Math.min(1, relForScore.length / best) : 0
              const unique = entry.candidates.length === 1 ? 0.15 : 0
              const score = ratio + unique
              return score >= 0.8 ? '高' : score >= 0.55 ? '中' : '低'
            }
            const lines = refs.length === 0
              ? [`扫了 ${targets.length} 个档案（${targets.map((item) => item.label).join('、')}）：条目正文里没有 docs/ 引用。`]
              : [
                  `docs/ 引用体检：共 ${refs.length} 处引用，死链 ${dead.length} 处${deviceLocalRefs.length > 0 ? `、他机本地 ${deviceLocalRefs.length} 处` : ''}${exemptRefs.length > 0 ? `、豁免（foreignDocRoots）${exemptRefs.length} 处` : ''}${judgedRefs.length > 0 ? `、已裁决静音（judgedDeadLinks）${judgedRefs.length} 处` : ''}${suspectForeignRefs.length > 0 ? `、疑似他机本地 ${suspectForeignRefs.length} 处（启发证据，人工终裁）` : ''}${ambiguousRefs.length > 0 ? `、截断待定 ${ambiguousRefs.length} 处` : ''}（体检根：记忆根 docs/ + 其父目录 docs/${readExtraDocsRoots().length > 0 ? ` + ${readExtraDocsRoots().length} 个配置扩展根（<记忆根>/docs-roots.json）` : ''}${readForeignDocRoots().length > 0 ? `；豁免根 ${readForeignDocRoots().length} 个` : ''}${judgedRules.length > 0 ? `；已裁决 ${judgedRules.length} 条` : ''}；【设备】标记的他机引用不算丢失）。${dead.length === 0 && ambiguousRefs.length === 0 ? '全部存活或他机本地。' : dead.length > 0 ? '死链清单：' : '待定清单：'}`,
                  ...dead.slice(0, 30).map((entry) => `  ✗ ${entry.file} 第 ${entry.line} 行｜[${entry.time}] ${entry.ref}${entry.hint ? `\n      ↳ 线索：${entry.hint}` : ''}`),
                  ...(dead.length > 30 ? [`  …还有 ${dead.length - 30} 条死链没列出。`] : []),
                  ...ambiguousRefs.slice(0, 15).map((entry) => `  ? ${entry.file} 第 ${entry.line} 行｜${entry.ref}（截断？候选：${entry.candidates.map((candidate) => basename(candidate)).join('、')}；置信度${confidenceOf(entry)}）`),
                  ...suspectForeignRefs.slice(0, 15).map((entry) => `  ≈ ${entry.file} 第 ${entry.line} 行｜[${entry.time}] ${entry.ref}（疑似他机本地，本机无此件属预期——${entry.suspicionReason}；不算真死链，人工终裁）`),
                  ...exemptRefs.slice(0, 15).map((entry) => `  ⊘ ${entry.file} 第 ${entry.line} 行｜[${entry.time}] ${entry.ref}（命中豁免根「${entry.exemptRoot}」——他机本地，不报）`),
                  ...deviceLocalRefs.slice(0, 15).map((entry) => `  ⊙ ${entry.file} 第 ${entry.line} 行｜[${entry.time}] ${entry.ref}（【${entry.device}】本地 docs，本机两类根无此件——不算丢失）`),
                  ...judgedRefs.slice(0, 15).map((entry) => `  ⊚ ${entry.file} 第 ${entry.line} 行｜[${entry.time}] ${entry.ref}（已裁决静音：${entry.judgedReason || 'docs-roots.json judgedDeadLinks 命中'}；不报）`),
                  ...(refs.length <= 40 && dead.length + ambiguousRefs.length + deviceLocalRefs.length + suspectForeignRefs.length + exemptRefs.length + judgedRefs.length < refs.length
                    ? ['  存活引用：', ...alive.map((entry) => `  ✓ ${entry.file} 第 ${entry.line} 行｜${entry.ref}${entry.resolvedPath !== entry.ref ? ` → ${entry.resolvedPath}` : ''}`)]
                    : []),
                  '只报不修：死链确认废了就 edit 该条删引用，文档在别处就 edit 改指路；截断引用查到全名后 edit 补全；源码仓文档活着的把根加进 docs-roots.json 的 extraRoots；他机本地（设备标记/疑似/豁免）不用动——经验文档留产出它的那台设备。',
                ]
            return {
              done: true,
              detail: lines.join('\n'),
              refs,
              deadRefs: dead.map((entry) => ({ file: entry.file, line: entry.line, time: entry.time, ref: entry.ref })),
              judgedRefs: judgedRefs.map((entry) => ({ file: entry.file, line: entry.line, time: entry.time, ref: entry.ref, reason: entry.judgedReason })),
              deviceLocalRefs: deviceLocalRefs.map((entry) => ({ file: entry.file, line: entry.line, time: entry.time, ref: entry.ref, device: entry.device })),
              suspectForeignRefs: suspectForeignRefs.map((entry) => ({ file: entry.file, line: entry.line, time: entry.time, ref: entry.ref, reason: entry.suspicionReason })),
              exemptRefs: exemptRefs.map((entry) => ({ file: entry.file, line: entry.line, time: entry.time, ref: entry.ref, root: entry.exemptRoot })),
              ambiguousRefs: ambiguousRefs.map((entry) => ({ file: entry.file, line: entry.line, time: entry.time, ref: entry.ref, candidates: entry.candidates.map((candidate) => basename(candidate)), confidence: confidenceOf(entry) })),
            }
          }
          if (action === 'graft') {
            // PC4（2026-12-08 第三轮）：接骨配对提议（只报不动刀，预览制同 PB1）。
            // 11-28 型"头身分离"事故：bare 头条目留在档案里，正文段随旧版被清进
            // .bak-*。graft 用三重打分（时间戳 + 内容特征 + docs 指路）给 bare 条目
            // 找 .bak 里的候选正文段，本体确认后自己走 edit+clean 落刀——graft
            // 本身零写入。
            const scopeRaw = String(args?.path ?? '').trim()
            const bareTargets = []
            if (scopeRaw.length === 0 || scopeRaw === 'core' || scopeRaw === '核心') {
              bareTargets.push({ label: 'core', file: coreFile() })
            }
            if (scopeRaw.length === 0) {
              for (const category of listTreeFiles()) bareTargets.push({ label: category, file: join(treeDir(), `${category}.md`) })
            } else if (scopeRaw !== 'core' && scopeRaw !== '核心') {
              bareTargets.push({ label: scopeRaw, file: join(treeDir(), normalizePath(scopeRaw)) })
            }
            // ① 找 bare 头（isBareEntry 同口径，PB5 check 的 bare 判据）。
            const bareHeads = []
            for (const item of bareTargets) {
              const raw = readRaw(item.file)
              if (raw.trim().length === 0) continue
              raw.split(/\r?\n/).forEach((line, idx) => {
                const parsed = parseLine(line)
                if (parsed === null) return
                if (!isBareEntry(parsed.content)) return
                bareHeads.push({
                  file: item.label,
                  fileFull: item.file,
                  line: idx + 1,
                  time: parsed.time,
                  content: parsed.content,
                  refs: extractDocsRefs(parsed.content),
                })
              })
            }
            if (bareHeads.length === 0) {
              return {
                done: true,
                detail: `没有找到 bare 条目（${scopeRaw.length > 0 ? scopeRaw : 'core + 全部分类'}）——头身俱全，无事可接。`,
                bareHeads: [],
                proposals: [],
                suspectedRescued: [],
              }
            }
            // ② 从 .bak 里挖候选正文段：备份是"清理前"的档案，bare 头的前身正文段
            //    应该在头行附近的段里。逐 bak 解析条目行，收集非 bare 条目作候选身。
            const baks = listBakFiles()
            const candidates = []
            for (const bak of baks) {
              let raw = ''
              try {
                raw = readFileSync(bak.file, 'utf8')
              } catch {
                continue
              }
              raw.split(/\r?\n/).forEach((line, idx) => {
                const parsed = parseLine(line)
                if (parsed === null) return
                if (isBareEntry(parsed.content)) return // 备份里同样是 bare 的段当不了"身"
                candidates.push({
                  bak: bak.name,
                  bakFile: bak.file,
                  bakTarget: bak.target,
                  line: idx + 1,
                  time: parsed.time,
                  content: parsed.content,
                  refs: extractDocsRefs(parsed.content),
                  preview: parsed.content.length > 60 ? `${parsed.content.slice(0, 60)}…` : parsed.content,
                })
              })
            }
            // ③ 正档反查（2026-12-08 第四轮 PB，李浩单 B 项）：bak 身段可能早已被
            //    抢救进正档（抢救时通常已改写，不能精确匹配）——用身段的特征词
            //    （词级 token，≥2 字，剔时间戳形状）对核心 + memories 树的条目做
            //    模糊反查（与 recall 的 tokenize 同源；词命中含子串包容——改写后
            //    "包含关键数据"→"关键数据"也算接上）。正档命中（命中词 ≥3 且
            //    覆盖率 ≥0.6）→ 该对降级标"疑似已抢救"，单独一节列出（命中了正档
            //    哪条：档案:行号+时间戳+摘要），不再作为正常 graft 提议。
            //    2026-12-08 一轮 11 对提议 11 对全假阳性的教训。
            const rescueCorpus = []
            {
              let coreLineNo = 0
              for (const line of readRaw(coreFile()).split(/\r?\n/)) {
                coreLineNo += 1
                const parsed = parseLine(line)
                if (parsed !== null) rescueCorpus.push({ where: '核心', lineNo: coreLineNo, parsed })
              }
              for (const category of listTreeFiles()) {
                let lineCounter = 0
                for (const line of readRaw(join(treeDir(), `${category}.md`)).split(/\r?\n/)) {
                  lineCounter += 1
                  const parsed = parseLine(line)
                  if (parsed === null) continue
                  rescueCorpus.push({ where: category, lineNo: lineCounter, parsed })
                }
              }
            }
            const RESCUE_TOKEN_SKIP_RE = /^\d{4}-\d{1,2}(-\d{1,2})?([ T]\d{1,2}:\d{2})?$/
            const rescueTokens = (text) =>
              tokenize(text)
                .map((token) => token.trim())
                .filter((token) => token.length >= 2 && !RESCUE_TOKEN_SKIP_RE.test(token))
            /** bak 身段对正档的模糊反查：特征词命中（含子串包容）≥3 且覆盖率 ≥0.6 → 疑似已抢救。 */
            const rescueHit = (cand) => {
              const candTokens = rescueTokens(cand.content)
              if (candTokens.length < 2) return null
              let best = null
              for (const item of rescueCorpus) {
                const entryTokens = rescueTokens(`${item.parsed.kind}｜${item.parsed.content}`)
                if (entryTokens.length === 0) continue
                let matched = 0
                for (const token of candTokens) {
                  if (entryTokens.some((entryToken) => entryToken === token || entryToken.includes(token) || token.includes(entryToken))) matched += 1
                }
                const coverage = matched / candTokens.length
                if (matched >= 3 && coverage >= 0.6 && (best === null || coverage > best.coverage)) {
                  best = {
                    item,
                    coverage: Math.round(coverage * 100) / 100,
                  }
                }
              }
              return best === null
                ? null
                : {
                    where: best.item.where,
                    line: best.item.lineNo,
                    time: best.item.parsed.time,
                    head: best.item.parsed.content.length > 50 ? `${best.item.parsed.content.slice(0, 50)}…` : best.item.parsed.content,
                    coverage: best.coverage,
                  }
            }

            // ④ 三重打分：时间戳（同年月日 +3 / 同日 HH 段 +1）+ 内容特征（bare 头
            //    内容短，特征取档案同文件名；这里用"头所在文件 == bak 目标文件" +2）
            //    + docs 指路（头与身的 docs/ 引用交集 ≥1 个 +3）。
            const proposals = []
            const suspectedRescued = []
            for (const head of bareHeads) {
              const scored = []
              for (const cand of candidates) {
                let score = 0
                const reasons = []
                // 同档案判定：bakTarget 是文件名（如 经验.md），head.file 是
                // 分类路径（如 事情/经验）或 core——按 basename 对齐再比。
                if (cand.bakTarget === (head.file === 'core' ? 'memory.md' : `${head.file.split('/').pop()}.md`)) {
                  score += 2
                  reasons.push('同档案')
                }
                if (head.time.length >= 10 && cand.time.slice(0, 10) === head.time.slice(0, 10)) {
                  score += 3
                  reasons.push('同日')
                  if (head.time.length >= 16 && cand.time.length >= 16 && cand.time.slice(11, 16) >= head.time.slice(11, 16)) {
                    score += 1
                    reasons.push('时间顺延')
                  }
                }
                const sharedRefs = head.refs.filter((ref) => cand.refs.includes(ref))
                if (sharedRefs.length > 0) {
                  score += 3
                  reasons.push(`docs 指路对上（${sharedRefs.join('、')}）`)
                }
                if (score >= 4) scored.push({ cand, score, reasons, sharedRefs })
              }
              scored.sort((left, right) => right.score - left.score)
              for (const match of scored.slice(0, 3)) {
                // PB 反查：身段已在正档找到高覆盖近亲 → 降级"疑似已抢救"，不进正常提议。
                const rescued = rescueHit(match.cand)
                const docsCheck = match.cand.refs.map((ref) => ({ ref, exists: resolveDocsRef(ref).exists }))
                const proposal = {
                  head: { file: head.file, line: head.line, time: head.time, content: head.content },
                  body: {
                    bak: match.cand.bak,
                    bakTarget: match.cand.bakTarget,
                    line: match.cand.line,
                    time: match.cand.time,
                    preview: match.cand.preview,
                    refs: match.cand.refs,
                  },
                  score: match.score,
                  reasons: match.reasons,
                  docsCheck,
                  confidence: match.score >= 9 ? '高' : match.score >= 6 ? '中' : '低',
                }
                if (rescued !== null) {
                  proposal.suspectedRescued = true
                  proposal.rescuedHit = rescued
                  suspectedRescued.push(proposal)
                } else {
                  proposals.push(proposal)
                }
              }
            }
            const lines = [
              `接骨配对提议（只报不动刀——确认后由本体走 edit + clean 落刀）：bare 头 ${bareHeads.length} 条，.bak 候选身 ${candidates.length} 段，提议 ${proposals.length} 对${suspectedRescued.length > 0 ? `，疑似已抢救降级 ${suspectedRescued.length} 对（不进提议，见下）` : ''}。`,
              ...bareHeads.map((head) => `  头：${head.file} 第 ${head.line} 行｜[${head.time}] ${head.content}${head.refs.length > 0 ? `（引用：${head.refs.join('、')}）` : ''}`),
              ...(suspectedRescued.length > 0
                ? [
                    '',
                    `🩹 疑似已抢救降级（PB 反查，2026-12-08：身段内容在正档找到高覆盖近亲——大概率已经接过了，别重复接骨；先 recall 核对再决定要不要动）：`,
                    ...suspectedRescued.map((proposal, i) =>
                      `  ↓${i + 1}) ${proposal.head.file} 第 ${proposal.head.line} 行 ↔ ${proposal.body.bak} 第 ${proposal.body.line} 行\n     身段：${proposal.body.preview}\n     正档命中：${proposal.rescuedHit.where} 第 ${proposal.rescuedHit.line} 行｜[${proposal.rescuedHit.time}] ${proposal.rescuedHit.head}（覆盖度 ${proposal.rescuedHit.coverage}）`,
                    ),
                  ]
                : []),
              ...proposals.map((proposal, i) =>
                `  ${i + 1}) [置信度${proposal.confidence}·${proposal.score}分] ${proposal.head.file} 第 ${proposal.head.line} 行 ↔ ${proposal.body.bak} 第 ${proposal.body.line} 行\n     身段：${proposal.body.preview}\n     依据：${proposal.reasons.join('、') || '—'}；docs 验证：${proposal.docsCheck.length > 0 ? proposal.docsCheck.map((entry) => `${entry.ref}${entry.exists ? '✓' : '✗'}`).join('、') : '无引用'}`,
              ),
              '落地路径：把身段内容 edit 进头行（edit match=头行片段 content=身段正文），然后 clean confirm 清掉 .bak；graft 本身一个字节都没写。',
            ]
            return { done: true, detail: lines.join('\n'), bareHeads: bareHeads.map((head) => ({ file: head.file, line: head.line, time: head.time, content: head.content })), proposals, suspectedRescued }
          }
          if (action === 'size') {
            return memorySizeInventory(args ?? {})
          }
          if (action === 'batch-delete') {
            // 批量删除（2026-12-12 需求单 P1）：[{line|match, expect_sha256_prefix?}] +
            // path。三段式：①预演逐条「行号+内容 SHA256 前缀」双因子对账，任一失配
            // 出全量失配清单整体拒执行；②全对账通过 → 按文件分组、行号倒序删除
            // （前面条目行号不失效），每文件先留 .bak 再 writeGuarded 落盘；③逐条回执。
            // ★预演闸（2026-12-20 补，实测案例 13:01 首调直接真删 1 条——碰巧计划内
            // 零损失但流程危险）：默认只出预演（将删条目全文+行号+SHA+bytesDelta+
            // 对账清单），confirm:true 才真删——与 edit/forget/clean 的 preview-confirm
            // 口径对齐。
            const inputs = batchPlanInputs(args?.items)
            if (inputs === null) {
              throw new Error('batch-delete 需要 items：[{line, expect_sha256_prefix}]（行号+该行内容 SHA256 前缀双因子）或 [{match}]（片段定位，命中多条算失配），path 指定档案（必填）')
            }
            const rawPath = String(args?.path ?? '').trim()
            if (rawPath === '') throw new Error('batch-delete 需要 path：批量删除锁死单档案，不给 path 就全库撒网太危险')
            // 1.34.5：预演记基线、confirm 不刷（同 forget 入口口径）。
            const scope = forgetScope(rawPath, { rebaseline: args?.confirm !== true })
            const { plan, failures } = entryBatchPlan(scope, inputs)
            if (failures.length > 0) {
              return {
                done: false,
                detail: [
                  `预演失配 ${failures.length}/${inputs.length} 条，一条都没删（全量对账通过才执行）：`,
                  ...failures.map((failure) => `  #${failure.item}｜${failure.reason}${failure.expect ? `\n     期望 SHA 前缀 ${failure.expect}｜实际 ${failure.actual}` : ''}${failure.hint ? `\n     ↳ ${failure.hint}` : ''}`),
                  plan.length > 0 ? `对账通过 ${plan.length} 条也先不动——修好失配项后整批重发（行号/哈希都从最新 read 现算）。` : '没有任何一条对账通过。',
                ].join('\n'),
                failures: failures.map((failure) => ({ item: failure.item, reason: failure.reason, expect: failure.expect, actual: failure.actual, hint: failure.hint })),
                searched: scope.items.map((item) => item.label),
                removedFrom: '',
              }
            }
            const confirm = args?.confirm === true
            if (!confirm) {
              // 预演（默认）：逐条出将删全文+行号+SHA，一个字节不动
              const previews = []
              let deleteBytes = 0
              for (const step of plan) {
                  const lineText = step.raw ?? ''
                  deleteBytes += Buffer.byteLength(lineText, 'utf8') + 1
                  previews.push({
                    file: step.label,
                    line: step.index + 1,
                    time: step.parsed.time,
                    sha12: step.sha.slice(0, 12),
                    head: entryPreview(step.parsed, 90),
                    fullText: lineText,
                    bytes: Buffer.byteLength(lineText, 'utf8'),
                  })
              }
              return {
                done: false,
                stage: 'preview',
                detail: [
                  `batch-delete 预演 ${plan.length}/${inputs.length} 条（未删——confirm:true 才落刀；预演阶段一个字节没动）：`,
                  ...previews.map((p, i) => `  ${i + 1}) ${p.file} 第 ${p.line} 行｜SHA ${p.sha12}｜${p.bytes}B\n     将删全文：${p.fullText}`),
                  `合计将删 ${deleteBytes} 字节；确认无误就带 confirm:true 重发同一 items（行号/哈希若已漂移会重新对账）。`,
                ].join('\n'),
                previews,
                bytesDelta: -deleteBytes,
                searched: scope.items.map((item) => item.label),
                removedFrom: '',
              }
            }
            const { written, reports } = runEntryBatch(plan, () => null)
            return {
              done: true,
              detail: [
                `批量删除落刀 ${reports.length}/${inputs.length} 条（预演双因子全对账通过；行号倒序执行，前面条目行号不失效）：`,
                ...reports.map((report, i) => `  ${i + 1}) ${report.file} 第 ${report.line} 行｜SHA ${report.sha12}${report.expect ? `（expect ${report.expect.slice(0, 12)} 对上）` : ''}\n     删：${report.head}`),
                ...written.map((entry) => `  备份：${entry.backupPath}（${entry.beforeBytes}B → ${entry.afterBytes}B）`),
                `涉及 ${written.length} 个文件；写前对账（writeGuarded）+ 原子落盘；核对无误后可清理 .bak。`,
              ].join('\n'),
              written,
              reports,
              searched: scope.items.map((item) => item.label),
              removedFrom: written.map((entry) => entry.file).join('、'),
            }
          }
          if (action === 'annotate') {
            // 批量订正（2026-12-12 需求单 P2）：在定位条目末尾追加 append_text（同一
            // 条目正文的一部分，不是新条目），C 档治理场景=批量补订正句+证据引用。
            // 预演对账骨架与 batch-delete 共享（entryBatchPlan / runEntryBatch）。
            const inputs = batchPlanInputs(args?.items)
            if (inputs === null) {
              throw new Error('annotate 需要 items：[{match|line, expect_sha256_prefix?, append_text}]，path 指定档案（必填）')
            }
            const missing = inputs.filter((input) => {
              const append = input.raw && typeof input.raw === 'object' ? input.raw.append_text : undefined
              return append === undefined || append === null || String(append).trim().length === 0
            })
            if (missing.length > 0) {
              throw new Error(`annotate 的第 ${missing.map((item) => item.index + 1).join('、')} 项缺 append_text：要追加的订正句（会拼在该条目正文末尾，不是新条目）`)
            }
            const rawPath = String(args?.path ?? '').trim()
            if (rawPath === '') throw new Error('annotate 需要 path：批量追加锁死单档案，不给 path 就全库撒网太危险')
            // 预览闸（2026-12-25 补，实弹案例 00:11：调用方按 edit/forget 的肌肉记忆
            // 不带 confirm 调 annotate，预期预览却直接落笔——同条记忆追加了订正注记
            // 两遍）：与 edit/forget/batch-delete/clean 拉齐成同款三段式——默认只出
            // 预览（逐条 目标定位/原文/追加后全文/bytesDelta），confirm:true 才真写。
            // 预览调用记基线、confirm 不刷（同 forget 入口口径——跨窗口守卫的基线
            // 只来自历史 read/预览，有就拦、没有放行）。
            const scope = forgetScope(rawPath, { rebaseline: args?.confirm !== true })
            const { plan, failures } = entryBatchPlan(scope, inputs)
            if (failures.length > 0) {
              return {
                done: false,
                detail: [
                  `预演失配 ${failures.length}/${inputs.length} 条，一个字节都没动（全量对账通过才执行）：`,
                  ...failures.map((failure) => `  #${failure.item}｜${failure.reason}${failure.expect ? `\n     期望 SHA 前缀 ${failure.expect}｜实际 ${failure.actual}` : ''}${failure.hint ? `\n     ↳ ${failure.hint}` : ''}`),
                  plan.length > 0 ? `对账通过 ${plan.length} 条也先不动——修好失配项后整批重发。` : '没有任何一条对账通过。',
                ].join('\n'),
                failures: failures.map((failure) => ({ item: failure.item, reason: failure.reason, expect: failure.expect, actual: failure.actual, hint: failure.hint })),
                searched: scope.items.map((item) => item.label),
                editedFrom: '',
              }
            }
            // 追加行的拼法（预览与落笔共用同一份，保证预览看到的就是 confirm 会写的）。
            const applyAnnotate = (step) => {
              const parsed = step.parsed
              const append = String(step.input.raw.append_text).replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim()
              if (parsed.kind !== '') return `- [${parsed.time}] ${parsed.kind}｜${parsed.content}${append}`
              return `- [${parsed.time}] ${parsed.content}${append}`
            }
            const confirm = args?.confirm === true
            if (!confirm) {
              // 预览（默认）：逐条出 目标定位/原文/追加后全文/bytesDelta，一个字节不动
              // （batch-delete 预演同款输出形状：previews[]+bytesDelta；edit/forget 同款
              // preview:true 语义也一并给——调用方哪种肌肉记忆都不硌手）。
              const previews = []
              let appendBytes = 0
              for (const step of plan) {
                const afterText = applyAnnotate(step)
                const delta = Buffer.byteLength(afterText, 'utf8') - Buffer.byteLength(step.raw, 'utf8')
                appendBytes += delta
                previews.push({
                  file: step.label,
                  line: step.index + 1,
                  time: step.parsed.time,
                  sha12: step.sha.slice(0, 12),
                  head: entryPreview(step.parsed, 90),
                  fullText: step.raw,
                  afterText,
                  bytesDelta: delta,
                })
              }
              return {
                done: false,
                stage: 'preview',
                preview: true,
                detail: [
                  `annotate 预览 ${plan.length}/${inputs.length} 条（未落笔——confirm:true 才写入；预览阶段一个字节没动）：`,
                  ...previews.map((p, i) => `  ${i + 1}) ${p.file} 第 ${p.line} 行｜SHA ${p.sha12}｜${p.bytesDelta >= 0 ? '+' : ''}${p.bytesDelta}B\n     原：${p.fullText}\n     追加后：${p.afterText}`),
                  `合计追加 ${appendBytes >= 0 ? '+' : ''}${appendBytes} 字节；确认无误就带 confirm:true 重发同一 items（行号/哈希若已漂移会重新对账）。`,
                ].join('\n'),
                previews,
                bytesDelta: appendBytes,
                searched: scope.items.map((item) => item.label),
                editedFrom: '',
              }
            }
            const { written, reports } = runEntryBatch(plan, applyAnnotate)
            return {
              done: true,
              detail: [
                `批量追加落笔 ${reports.length}/${inputs.length} 条（预演全对账通过；append_text 拼在原条目正文末尾，时间戳/类别/其余字节不动）：`,
                ...reports.map((report, i) => `  ${i + 1}) ${report.file} 第 ${report.line} 行｜SHA ${report.sha12}\n     原：${report.head}\n     追加后：${report.newHead}`),
                ...written.map((entry) => `  备份：${entry.backupPath}（${entry.beforeBytes}B → ${entry.afterBytes}B）`),
                `涉及 ${written.length} 个文件；写前对账（writeGuarded）+ 原子落盘。`,
              ].join('\n'),
              written,
              reports,
              searched: scope.items.map((item) => item.label),
              editedFrom: written.map((entry) => entry.file).join('、'),
            }
          }
          if (action === 'triage') {
            // 三档治理预筛（2026-12-12 需求单 P3）：只读零写入，产出 A/B/C 候选表
            // （行号+时间戳+摘要+分档+理由+置信度）供人工复核；特征词启发式是预筛
            // 不是终审，模糊带条目原样列出留人工。绝不自动动刀——动刀走 batch-delete/
            // annotate 人工确认。
            const rawPath = String(args?.path ?? '').trim()
            if (rawPath === '') throw new Error('triage 需要 path：要分档的档案（core 或分类路径）')
            const scope = forgetScope(rawPath)
            const now = new Date()
            const rows = []
            for (const item of scope.items) {
              item.lines.forEach((line, index) => {
                const parsed = parseLine(line)
                if (parsed !== null) rows.push(triageTag(item.label, index + 1, parsed, line, now))
              })
            }
            const counts = { A: 0, B: 0, C: 0, '—': 0 }
            for (const row of rows) counts[row.tag] += 1
            return {
              done: true,
              detail: [
                `「${scope.items[0].label}」三档预筛 ${rows.length} 条：B 候选 ${counts.B}（教训类）、C 候选 ${counts.C}（状态过时）、A 候选 ${counts.A}（版本交付）、模糊带 ${counts['—']}（留人工）——特征词启发式是预筛不是终审，动刀前逐条亲读，只走 batch-delete/annotate 人工确认。`,
                ...['B', 'C', 'A', '—'].flatMap((tag) =>
                  rows.filter((row) => row.tag === tag).map((row) => `  ${tag}｜${row.file} 第 ${row.line} 行｜[${row.time}]｜置信度 ${row.confidence}\n     ${row.head}\n     ↳ ${row.reason}`),
                ),
              ].join('\n'),
              triage: rows,
              triageSummary: {
                file: scope.items[0].label,
                total: rows.length,
                B: counts.B,
                C: counts.C,
                A: counts.A,
                untagged: counts['—'],
                note: '启发式预筛非终审：B=教训强特征（教训/坑/翻案/根因/铁律/规矩/定调）命中，弱特征（订正/坐实）单独不算 B、仅降级提示；C=待办/占位特征+条目龄≥30 天才高置信；A=版本交付特征。模糊带（—）留人工精读，动刀一律走 batch-delete/annotate。',
              },
              searched: scope.items.map((item) => item.label),
            }
          }
          if (action === 'session-tail') {
            // 会话列表（2026-12-30 提速版，只读）：默认 5 条、只查主会话、按最后活动倒序，
            // 可选 query 按名称子串过滤；只读明面元数据，绝不解压或解析会话正文。
            const limitRaw = Number(args?.topN ?? args?.limit ?? 5)
            const limit = Number.isFinite(limitRaw) && limitRaw >= 1 ? Math.floor(limitRaw) : 5
            const cap = Math.min(limit, 200)
            // 会话根：默认宿主引擎会话库；root 参数留口子指别的引擎数据（只读）。
            // 与引擎 @deepseek-ai/dsh-home-paths 的 resolveDshHome 等价：$DSH_HOME > homedir()/.dsh；
            // 插件只用 Node 内建模块，不 import 引擎内部包；非 win32 保留原 /root/.dsh-launch 兜底不破坏手机端。
            const envHomeRaw = process.env.DSH_HOME?.trim() ?? ''
            const expandedEnvHome = envHomeRaw === '~' ? homedir()
              : envHomeRaw.startsWith('~/') || envHomeRaw.startsWith('~\\') ? join(homedir(), envHomeRaw.slice(2))
              : envHomeRaw
            const dshHome = expandedEnvHome
              ? resolve(expandedEnvHome)
              : process.platform === 'win32' ? join(homedir(), '.dsh') : '/root/.dsh-launch'
            const sessionsRoot = String(args?.root ?? join(dshHome, 'sessions'))
            const projcacheDir = String(args?.projcache ?? join(dshHome, 'storages/session_projcache/sessions'))
            const query = String(args?.query ?? '').trim()
            const listed = listRecentSessionMeta({ root: sessionsRoot, projcacheDir, limit: cap, query })
            const sessions = listed.items
            const lines = sessions.map(renderSessionTailRow)
            return {
              done: true,
              detail:
                lines.length === 0
                  ? `没找到会话（root=${sessionsRoot}${query ? `，名称含「${query}」` : ''}）。`
                  : `最近 ${lines.length} 个主会话（只列名称/id/最后活动时间，不解内容${query ? `；名称含「${query}」` : ''}）：\n${lines.join('\n')}`,
              note: listed.note,
              sessions: sessions.map((s) => ({
                id: s.id,
                workspace: s.workspace,
                title: s.title,
                lastActive: s.lastTime ? formatTime(s.lastTime) : null,
              })),
              searched: [sessionsRoot],
            }
          }
          throw new Error(`未知的 action "${String(action ?? '')}"，可用：tree / read / move / index / forget / edit / rules-edit / rules-forget / index-check / index-edit / suggest-path / read-docs / write-docs / clean / schema / baks / check / check-docs / graft / sanitize / size / batch-delete / annotate / triage / session-tail`)
        },
      }),
    'aiyayi-memory.memory_organize()',
  )

  ctx.effect(
    () =>
      ctx.tools.register({
        name: 'memory_location',
        description:
          '只看不动：我现在的记忆存在哪、怎么定下来的（指路文件 / 环境变量 / 默认）、是不是在系统盘、有几个非系统盘可搬、这个位置健不健康（核心记忆首行、字节数、分类档案数）。用户问"你记忆在哪""能不能换个盘"时先调它；它不建目录、不写文件。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {},
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              root: { type: 'string' },
              source: { type: 'string' },
              status: { type: 'string' },
              statusText: { type: 'string' },
              drive: { type: 'string' },
              systemDrive: { type: 'string' },
              onSystemDrive: { type: 'boolean' },
              decided: { type: 'boolean' },
              reachable: { type: 'boolean' },
              pointer: { type: 'string' },
              relocateSupported: { type: 'boolean' },
              codeVersion: { type: 'string' },
              layoutVersion: { type: 'integer' },
              toolboxPathWarnings: {
                type: 'array',
                description: '1.7.1：百宝袋清单（<记忆根>/toolbox.json）里"搬家会悬空"的脚本路径提示（相对路径不在此列，它跟着记忆根走；为空 = 没有风险）。',
                items: { type: 'string' },
              },
              legacyPaths: {
                type: 'array',
                description: '1.31.1：legacy 老记忆根路径清单（指路文件 legacy 数组，搬家前的正本，读路径可用它兜底；空数组 = 没搬过家或老制式指针）。',
                items: { type: 'string' },
              },
              detail: { type: 'string' },
            },
            required: [
              'root',
              'source',
              'status',
              'statusText',
              'onSystemDrive',
              'decided',
              'reachable',
              'pointer',
              'relocateSupported',
              'codeVersion',
              'layoutVersion',
              'toolboxPathWarnings',
              'detail',
            ],
          },
          render: (_args, value) => TEXT_BLOCK(value.detail),
        },
        async execute() {
          const resolved = resolveRoot()
          const status = memoryStatus(resolved)
          const self = codeSelfCheck()
          const health = healthCheck()
          // 这里是用户/她主动发起的**只读查询**：可以多等两三秒，换一个准确的
          // "内置盘/外置盘"标注。每轮注入那条路径不走这个等待（那边用非阻塞版）。
          await externalDriveInfoAwait(resolved.root, 4000)
          const { candidates, excluded, busKnown } = listCandidatePaths()
          const currentDrive = driveOf(resolved.root)
          const pointer = resolved.pointer
          const decided = pointer !== null
          const stay = pointer?.stayOnSystemDrive === true

          // 第一行只讲"现在什么状态"。来源（路径从哪来）和状态（搬没搬过）是两件事，
          // 混在一行正是 2026-11-08 被读成"改造没生效"的根源，所以拆开写。
          const lines = [
            `${status === 'unreachable' ? '⚠ ' : ''}记忆位置：${resolved.root}`,
            `状态：${statusLabel(status)}（status: ${status}）｜来源：${sourceLabel(resolved.source)}（source: ${resolved.source}）`,
          ]
          // 下面这些"事实解释"原本写在人格里让她背（19 行 / 1924 字符），
          // 现在由工具自己说：**确定性的事由代码讲，人格只留"怎么处理"**。
          if (status === 'ok') {
            lines.push('说明：`status: ok` + `source: default` = **还没搬过家，这是正常状态**。指路文件只在你决定搬家（或决定留在原处）之后才会生成——它现在不存在是对的。')
          }
          if (resolved.pointerError) lines.push(`⚠ 指路文件解析失败：${resolved.pointerError}`)
          if (pointer) {
            const bits = []
            if (typeof pointer.relocatedAt === 'string') bits.push(`搬于 ${pointer.relocatedAt}`)
            if (typeof pointer.from === 'string') bits.push(`原址 ${pointer.from}`)
            if (typeof pointer.decidedAt === 'string') bits.push(`决定时间 ${pointer.decidedAt}`)
            lines.push(`指路文件：${pointerFile()}（${stay ? '已决定留在原处' : '已改道'}${bits.length > 0 ? `，${bits.join('，')}` : ''}）`)
          } else {
            lines.push(`指路文件：${pointerFile()}（不存在——还没搬过家，这是正常的）`)
          }
          // 1.31.1：legacy 老记忆根——搬家前的正本，读路径（recall/read 等）会用它
          // 兜底；写只落现役根。没有 legacy 时一字不提（老用户零噪音）。
          const legacyList = Array.isArray(resolved.legacyPaths) ? resolved.legacyPaths : []
          if (legacyList.length > 0) {
            lines.push(`legacy 老记忆根（${legacyList.length} 个，搬家前正本，只读兜底——写永不落老路径）：`)
            for (const item of legacyList) lines.push(`  - ${item}`)
          }
          if (health.ok) {
            lines.push(`体检：核心记忆 ${health.coreBytes} 字节，首行「${health.coreFirstLine}」；分类档案 ${health.treeFiles} 个文件`)
          } else {
            lines.push(`体检：⚠ ${health.reason}`)
          }
          // 1.7.1：百宝袋清单的路径健康度。location.json 的搬家自检只看 coreBytes/coreSha16
          // （memory.md），**不看 toolbox.json**——2026-11-15 就是因为这个，清单里 11 条绝对路径
          // 全悬空却没人拦。这里补一条只读提示（不改清单文件，清单归用户/别的人管）。
          let toolboxPathWarnings = []
          try {
            const audit = auditManifestPaths({ root: resolved.root })
            toolboxPathWarnings = audit.warnings
          } catch (error) {
            toolboxPathWarnings = [`百宝袋清单路径自检跑不了（不影响记忆本身）：${error?.message ?? error}`]
          }
          if (toolboxPathWarnings.length === 0) {
            lines.push('百宝袋脚本路径：没有"搬家会悬空"的绝对路径（相对路径跟着记忆根走，搬家不用改清单）')
          } else {
            lines.push(`百宝袋脚本路径：⚠ ${toolboxPathWarnings.length} 条搬家会悬空（清单文件没动，只是提示）`)
            for (const item of toolboxPathWarnings) lines.push(`  - ${item}`)
          }
          // 正向自检：不让人靠"能扫出几个候选"去反推代码活没活（那太间接，实测会推错）。
          lines.push(`自检：${self.selfReport}。**这个工具能调通、又能列出候选，就说明当前这套代码是生效的；别拿 package.json 的版本号去推。**`)
          lines.push('故障判据：只有 `status: unreachable`（或体检报错 / 记忆工具抛错）才算真故障；`ok`/`migrated`/`stayed` 都是正常。')
          if (!decided && isSystemDrive(resolved.root)) {
            lines.push('建议：记忆还在系统盘，且还没做过决定——可以搬到非系统盘（见下面候选）。')
          }
          lines.push(`盘符 ${currentDrive ?? '（非盘符路径）'}｜系统盘 ${systemDrive() ?? '（非 Windows）'}`)
          lines.push('优先级（固定，别记错）：location.json 指路文件 > 环境变量 AIYAYI_HOME > 内置默认路径；**有指路文件时环境变量不起作用**。')
          if (candidates.length === 0) {
            lines.push(excluded.length > 0 ? '候选：本机没有可用的非系统盘（系统盘不可搬，其余盘都被排除，见下）' : '候选：本机没有可用的非系统盘')
          } else {
            lines.push(`候选（${candidates.length} 个，**已知内置盘优先**，组内按剩余空间排）：`)
            for (const item of candidates) lines.push(`  ${item.path}（剩余 ${item.freeGb} GB，${item.reason}）`)
            if (busKnown === false) {
              lines.push('注意：这次没能确认磁盘类型（探测未完成/不可用），上面顺序只按空间——**搬前务必先 dryRun**，它会明确告诉你是不是可拔出的外置盘。')
            }
            const ext = candidates.filter((item) => item.external === true)
            if (ext.length > 0) {
              const names = ext.map((item) => driveOf(item.path) ?? item.path).join('、')
              lines.push(`⚠ 其中 ${ext.length} 个在**可拔出的外置盘**上（${names}）：拔线或没插时记忆根会不可达、记忆读写全部失败。首选内置盘。`)
            }
          }
          if (excluded.length > 0) {
            lines.push(`排除：${excluded.map((item) => `${item.drive} ${item.reason}`).join('；')}`)
          }
          if (resolved.reachable) {
            lines.push('要搬的话：先用 memory_relocate 传 dryRun: true 看预演计划，确认后再传 confirm: true 真搬。')
            lines.push('不想搬、想让它别再提：memory_relocate 传 stay: true。')
            lines.push('想回退：删掉上面的 location.json 就回到默认路径——但**老目录的备份还在**，两边会分叉，删之前先确认新位置要不要留。')
          } else {
            lines.push('位置不可达（这是真故障）：先把它弄回来（插回那块盘 / 修好坏掉的 location.json），迁移和读写才会恢复。')
          }

          return {
            root: resolved.root,
            source: resolved.source,
            status,
            statusText: statusLabel(status),
            drive: currentDrive ?? '',
            systemDrive: systemDrive() ?? '',
            onSystemDrive: isSystemDrive(resolved.root),
            decided,
            reachable: resolved.reachable,
            pointer: pointerFile(),
            relocateSupported: self.relocateSupported,
            codeVersion: self.codeVersion,
            layoutVersion: self.layoutVersion,
            toolboxPathWarnings,
            legacyPaths: Array.isArray(resolved.legacyPaths) ? resolved.legacyPaths : [],
            detail: lines.join('\n'),
          }
        },
      }),
    'aiyayi-memory.memory_location()',
  )

  ctx.effect(
    () =>
      ctx.tools.register({
        name: 'memory_relocate',
        description:
          '把整个记忆根搬到别的盘，或把"就留在原处"记下来。正常搬家（态③）：先预检 → 只复制不移动 → 逐文件校验（相对路径集合+字节+SHA256）→ 校验通过才写指路文件 location.json → 原目录内容改名成同级 <源>.old-时间戳 备份（不删除）。任何一步失败就中止，源目录原样不动，报错会带阶段名。核心记忆、分类档案、presence.json/state.md/wishes.json/updates.json 整棵一起搬，不会半搬。**目标位置已有文件时按三态确定性收口，不纠结**：① 目标=有效记忆根（memory.md+memories/ 齐全）→ 先切路径：指路文件改指目标（目标继续当正本），源目录整体留底注册进 legacy，产出"裁决清单"（源独有/疑似冲突项，写进目标 docs/）供后续用心记忆裁决合并——工具不替记忆做合并决定；② 目标存在但不是有效记忆根 → 明确报错停手（那是别人的目录，报错带判定依据）；③ 目标不存在或为空 → 正常搬家流程。**先看预演**：传 dryRun: true 只返回计划，不碰磁盘；看过再传 confirm: true 真搬（一次确认，没有来回追问）。留在原处用 stay: true（之后不再每轮提示）。搬完立即生效（指路文件写入后，下一次记忆读写就走新路径，无需重启 DSH——2026-12-19 实测坐实）。搬家后 legacy 老记忆根只读兜底（recall/read 能翻到老记忆），写动词只落新正本。**优先级固定**：location.json 指路文件 > 环境变量 AIYAYI_HOME > 内置默认路径；有指路文件时环境变量不起作用。**要回退**：删掉 location.json 就回到默认路径，但原目录备份还在，两边会分叉——删之前先确认新位置要不要留。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {
            target: {
              type: 'string',
              description: '目标目录绝对路径，如 "~/my-memory"（用你自己磁盘上的真实目录）。不能是系统盘、不能是插件包目录、不能是 OneDrive/Dropbox 这类云同步目录；已存在时按三态处理（有效记忆根=切路径+留底+裁决清单；非记忆目录=报错停手；空目录=正常搬）。stay: true 时可省略。',
            },
            confirm: {
              type: 'boolean',
              description: '必须显式传 true：这是会改记忆位置、改文件系统的写操作。dryRun: true 时不需要。',
            },
            dryRun: {
              type: 'boolean',
              description: 'true = 只预演：返回将复制的文件数、总字节、目标盘剩余、是否跨盘，不写任何东西。确认无误后再传 confirm: true 真搬。',
            },
            keepSourceAsBackup: {
              type: 'boolean',
              description: '默认 true：把源目录内容改名成同级 <源>.old-时间戳 备份（不删除）。false = 源目录内容原样不动（注意：老目录留着完整副本时，若手滑删掉 location.json 就会回到旧路径，两份开始分叉）。',
            },
            stay: {
              type: 'boolean',
              description: 'true = 不搬家，只把"就留在当前路径"这个决定写进 location.json，之后不再每轮提示迁移。',
            },
          },
          required: ['confirm'],
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              ok: { type: 'boolean' },
              dryRun: { type: 'boolean' },
              copies: { type: 'integer' },
              bytes: { type: 'integer' },
              hashMatched: { type: 'boolean' },
              crossDrive: { type: 'boolean' },
              pointer: { type: 'string' },
              effectiveFrom: { type: 'string' },
              needsRestart: { type: 'boolean' },
              sourceBackup: { type: 'string' },
              // 1.31.1 三态/legacy 新字段（只在对应场景有值；老场景缺省，老调用方零感知）。
              mode: { type: 'string', description: '搬家形态：copy = 正常复制搬家（态③）；switch-and-keep = 先切路径（态①，目标本就是有效记忆根）。' },
              adjudication: {
                type: 'object',
                description: '态①裁决清单摘要（清单全文写进目标 docs/relocate-adjudication-<ts>.md，这里只是结构化摘要与文件路径）。',
                additionalProperties: false,
                properties: {
                  docPath: { type: 'string' },
                  sourceOnly: { type: 'integer' },
                  diverged: { type: 'integer' },
                  identical: { type: 'integer' },
                },
                required: ['docPath', 'sourceOnly', 'diverged', 'identical'],
              },
              warnings: { type: 'array', items: { type: 'string' } },
              detail: { type: 'string' },
            },
            required: ['ok', 'pointer', 'effectiveFrom', 'needsRestart', 'detail'],
          },
          render: (_args, value) => TEXT_BLOCK(value.detail),
        },
        async execute(args) {
          const dryRun = args?.dryRun === true
          const stay = args?.stay === true

          // dryRun 不需要 confirm：它不写任何东西，让人（和她自己）先看一眼计划是必要的。
          if (!dryRun && args?.confirm !== true) {
            throw new Error(
              'memory_relocate 是写操作（会改记忆位置、会动文件系统）：确认要对用户说明，并显式传 confirm: true 再调；只想先看计划就传 dryRun: true（不需要 confirm）。',
            )
          }
          if (!stay) {
            const text = String(args?.target ?? '').trim()
            if (text.length === 0) throw new Error('memory_relocate 需要 target（目标目录绝对路径），或者 stay: true 表示留在原处')
          }

          const result = await relocateTo(stay ? '' : args?.target, {
            keepSourceAsBackup: args?.keepSourceAsBackup !== false,
            stay,
            dryRun,
          })

          const lines = []
          if (result.stayed) {
            lines.push(`记下了：记忆就留在 ${result.effectiveFrom}，之后不再每轮提示迁移。`)
            lines.push(`指路文件：${result.pointer}（stayOnSystemDrive: true）`)
            return {
              ok: true,
              dryRun: false,
              copies: 0,
              bytes: 0,
              hashMatched: true,
              crossDrive: false,
              pointer: result.pointer,
              effectiveFrom: result.effectiveFrom,
              needsRestart: false,
              sourceBackup: '',
              detail: lines.join('\n'),
            }
          }
          if (result.dryRun) {
            // 1.31.1 态①预演分支（先切路径）：与正常预演分开说话——这不是"复制多少文件"，
            // 是"指针将改指哪、谁留底、裁决清单会怎么来"。同样零磁盘动作。
            if (result.switchPlan === true) {
              const warnLines = (result.warnings ?? []).map((line) => line)
              return {
                ok: true,
                dryRun: true,
                copies: 0,
                bytes: 0,
                hashMatched: false,
                crossDrive: result.crossDrive,
                pointer: result.pointer,
                effectiveFrom: result.effectiveFrom,
                needsRestart: false,
                sourceBackup: '',
                mode: 'switch-and-keep',
                warnings: warnLines,
                detail: [
                  `预演（态①·先切路径，**没有动任何文件**）：`,
                  ...warnLines,
                  `源 ${result.from} → 指路文件将改指 ${result.to}${result.crossDrive ? '｜**跨盘**' : '｜同盘'}。`,
                  '确认无误就再调一次，传 confirm: true 执行切路径。',
                ].join('\n'),
              }
            }
            const sizeMb = (result.bytes / 1024 ** 2).toFixed(2)
            const freeGb = result.freeBytes === null ? '未知' : `${(result.freeBytes / 1024 ** 3).toFixed(1)} GB`
            lines.push(`预演（**没有动任何文件**）：将复制 ${result.copies} 个文件 / ${result.bytes} 字节（${sizeMb} MB）。`)
            lines.push(`源 ${result.from}（${result.fromDrive ?? '非盘符'}）→ 目标 ${result.to}（${result.toDrive ?? '非盘符'}）${result.crossDrive ? '｜**跨盘**' : '｜同盘'}`)
            lines.push(`目标盘剩余：${freeGb}；校验计划：相对路径集合 + 每文件字节 + SHA256。`)
            for (const warning of result.warnings ?? []) lines.push(warning)
            lines.push('确认无误就再调一次，传 confirm: true 真正执行。')
            return {
              ok: true,
              dryRun: true,
              copies: result.copies,
              bytes: result.bytes,
              hashMatched: false,
              crossDrive: result.crossDrive,
              pointer: result.pointer,
              effectiveFrom: result.effectiveFrom,
              needsRestart: false,
              sourceBackup: '',
              warnings: result.warnings ?? [],
              detail: lines.join('\n'),
            }
          }
          // 1.31.1 态①完成分支（先切路径）：一次调用收口，确定性结果 + 后续动作建议，
          // 不留悬而未决的选项。
          if (result.switchPlan === true) {
            lines.push('切好了（态①·先切路径）：没有复制、没有覆盖、没有合并——指路文件已改指目标，目标记忆根原地继续当正本。')
            lines.push(`现在从 ${result.effectiveFrom} 读记忆；指路文件 ${result.pointer}。`)
            if (result.sourceBackup) {
              lines.push(`源目录已整体留底：${result.sourceBackup}（零删除；已注册进 legacy，搬家前的记忆 recall/read 都还能翻到，只读不写）。`)
            }
            if (result.adjudication) {
              lines.push(`裁决清单：${result.adjudication.docPath}（源独有 ${result.adjudication.sourceOnly} 个、疑似冲突 ${result.adjudication.diverged} 个、同名同内容 ${result.adjudication.identical} 个）。`)
              lines.push('下一步（后续动作，不是搬家的一部分）：按清单逐项用心记忆裁决合并——工具不替记忆做决定。')
            } else if (result.note) {
              lines.push(`注意：${result.note}`)
            }
            for (const warning of result.warnings ?? []) lines.push(warning)
            lines.push('已立即生效：指路文件已写入，本进程的下一次记忆读写就走新路径（无需重启 DSH）。')
            lines.push(`回退：删掉 ${result.pointer} 就回到搬家前的指路状态；源留底 ${result.sourceBackup || '（未做）'} 还在。`)
            return {
              ok: true,
              dryRun: false,
              copies: 0,
              bytes: 0,
              hashMatched: true,
              crossDrive: result.crossDrive,
              pointer: result.pointer,
              effectiveFrom: result.effectiveFrom,
              needsRestart: result.needsRestart,
              sourceBackup: result.sourceBackup,
              mode: 'switch-and-keep',
              adjudication: result.adjudication ?? undefined,
              warnings: result.warnings ?? [],
              detail: lines.join('\n'),
            }
          }
          lines.push(`搬好了：${result.copies} 个文件 / ${result.bytes} 字节，逐文件校验通过（相对路径集合 + 字节 + SHA256）。`)
          lines.push(`现在从 ${result.effectiveFrom} 读记忆；指路文件 ${result.pointer}。`)
          if (result.crossDrive) lines.push('这次是跨盘搬的：用的是"复制+校验+改名备份"，没有跨盘 move。')
          for (const warning of result.warnings ?? []) lines.push(warning)
          if (result.sourceBackup) lines.push(`原目录内容已改名成备份：${result.sourceBackup}（没删任何东西）。`)
          if (result.note) lines.push(`注意：${result.note}`)
          lines.push('已立即生效：指路文件已写入，本进程的下一次记忆读写就走新路径（无需重启 DSH）。')
          lines.push(`不满意想退回去：删掉 ${result.pointer} 就回到默认路径；但备份 ${result.sourceBackup || '（未做）'} 还在，两边会分叉——删指针前先确认新位置要不要留。`)
          return {
            ok: true,
            dryRun: false,
            copies: result.copies,
            bytes: result.bytes,
            hashMatched: result.hashMatched,
            crossDrive: result.crossDrive,
            pointer: result.pointer,
            effectiveFrom: result.effectiveFrom,
            needsRestart: result.needsRestart,
            sourceBackup: result.sourceBackup,
            mode: 'copy',
            warnings: result.warnings ?? [],
            detail: lines.join('\n'),
          }
        },
      }),
    'aiyayi-memory.memory_relocate()',
  )

  // 2026-12-26 治本：宿主 DSH_WEB_URL 只注入 shell 工具受管子进程（dsh-shell-env、
  // dsh-subprocess 剥离父进程 DSH_*），插件宿主进程 process.env 从来没有它——
  // 本体 buildWhoami 必走 Windows curl 且在本体沙箱里全端口 code=28 超时。
  // 同一真源在宿主 ctx.webApp.getAdvertisedUrl() 实时可得（与 runtime context 的
  // "Current DeepSeek Harness Web GUI URL" 同源、无 token、端口随重启更新），
  // 范式照本仓 lib/auth-url.js L28-36：ctx.inject(['connection','webServer'], …)
  // 且 lazy 解析（每次调用现算，不缓存死值）；解析不到回退无参行为，不破坏手机侧。
  let resolveWhoamiWebUrl = () => ''
  try {
    ctx.inject(['connection', 'webServer'], (scope) => {
      resolveWhoamiWebUrl = () => {
        try {
          return scope.get('webApp')?.getAdvertisedUrl?.() ?? scope.webServer.getOrigin?.() ?? ''
        } catch {
          return ''
        }
      }
      return () => {
        resolveWhoamiWebUrl = () => ''
      }
    })
  } catch {
    /* 没有 web 面的 profile（手机/headless）：inject 不落地，保留无参回退 */
  }

  // 1.27.0：engine_whoami（对外名"查门牌号"）——她亲用的身份自报动词。
  // 只读、无参数、零副作用：端口/版本/机型全部现查现报（记忆会撒谎：12-03 实证
  // 记忆记 Redmi K60、getprop 现查是 Redmi K60 Pro），字段取不到标"不可得"不编造。
  // runtime-url.json 里另有 token/url——只取 port，一个字节都不外带。
  ctx.effect(
    () =>
      ctx.tools.register({
        name: 'engine_whoami',
        description:
          '查门牌号：只看不动，回答"我现在跑在哪个引擎、哪台设备上"。返回 engine（引擎端口）、dsh（引擎侧版本）、device（机型+系统版本，或 PC 的 hostname+系统）、alias（设备别名：手机/单位/家里）、aliasWarn（别名断供告警：档案锚丢失时非空，提示设备标记已退化并指路 recall 补档）、ts（生成时刻）、engineFrom/dshFrom（engine/dsh 的来源标记：engine 优先取宿主 webApp 现 advertised URL / DSH_WEB_URL 端口，再落 Windows 探测与名牌 runtime-url.json；dsh 取 DSH_INSTALL_DIR 的 package.json 优先、env-version.json 兜底）与一段人话 detail。全部动态查询不写死（记忆/旧快照会撒谎），任何字段取不到就标"不可得"，绝不编造。alias 查不到时返回空串且 aliasWarn 非空——用 recall 查"用户/设备"档案补，别猜。写报告、排障、落台账前先报身份时用它。',
        parameters: {
          type: 'object',
          additionalProperties: false,
          properties: {},
        },
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              engine: { type: 'string' },
              dsh: { type: 'string' },
              device: { type: 'string' },
              alias: { type: 'string' },
              ts: { type: 'string' },
              engineFrom: { type: 'string' },
              dshFrom: { type: 'string' },
              aliasWarn: { type: 'string' },
              detail: { type: 'string' },
            },
            required: ['engine', 'dsh', 'device', 'alias', 'ts', 'engineFrom', 'dshFrom', 'aliasWarn', 'detail'],
          },
          render: (_args, value) => TEXT_BLOCK(value.detail),
        },
        async execute() {
          return buildWhoami({ webUrl: resolveWhoamiWebUrl() })
        },
      }),
    'aiyayi-memory.engine_whoami()',
  )
}

/* 测试出口：只给单测用（硬失败路径要在脚本里验，不能只靠"看代码像是抛错"）。 */
export const __testing = {
  appendCore(content) {
    ensureCore()
    appendEntry(coreFile(), `- [${stamp()}] 事情｜${content}`)
  },
  renderCore,
  detectMemorySchemaGap,
  rulesHasUsageNote,
  renderSchemaUpgradeHint,
  fileHealth,
  detectInjectedMarkers,
  readCoreEntries,
  listTreeFiles,
  // 三文件结构（1.10）的迁移与读路径：单测直接验"旧段迁移 / 回退读旧索引"。
  getIndex,
  setIndex,
  // 1.10.0：新分类档案自动登记索引（appendEntry 挂钩内部也走它）。
  registerCategoryInIndex,
  // 1.26.0：rules/index 管理动词的内部件，单测直接验哈希纪律/候选不猜/原子写。
  sha256Hex,
  atomicWrite,
  assertUnchangedSince,
  writeGuarded,
  normalizeAbsPath,
  isInsideNormalizedDir,
  neighborEntryCandidates,
  rulesParagraphs,
  locateRulesParagraph,
  rulesApplyEdit,
  rulesDupSuspects,
  indexLines,
  indexCheck,
  indexEditOne,
  rebuildIndexLine,
  suggestPaths,
  // 1.30.10 size：单测/真库回归可直接调函数级验证（无需重启引擎）。
  memorySizeInventory,
  sizeDefaultRoot,
  sizeHuman,
  // 1.34.5 写动词跨调用并发保护：单测直接操纵/核对基线表。
  markSharedRead,
  hasSharedBaseline,
  clearSharedBaseline,
  guardWriteShared,
}
