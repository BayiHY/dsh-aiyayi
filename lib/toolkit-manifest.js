/**
 * aiyayi-toolkit / 本地工具清单（1.5.44 新增）：`<记忆根>/toolbox.json` 驱动的动态工具注册。
 *
 * **为什么要有这一层**（用户 2026-11-12 定调）：
 *   1. 工具箱存在的目的是让本体能**异步执行命令和工具**、不阻断对话：**每个清单工具都必须
 *      立刻返回 taskId，后台跑完用 followup 推回会话**（骨架在 lib/toolkit-async.js）。
 *      同步工具一旦卡住整轮就堵死，那还不如不用——所以本加载器**默认只接受 `mode: "async"`**。
 *      【修订，为 sync 模式破例】慢脚本仍走 async，但**毫秒级的快脚本**用 followup 反而多此一举
 *      （结果要等一轮消息推回、还带〔系统提示·非用户发言〕的以用户身份标注）。现在也接受 `mode: "sync"`：
 *      sync 工具阻塞等脚本跑完，结果**直接作为本轮工具结果返回**（宿主 `await tool.execute`，同 toolkit_cmd），
 *      不起后台任务、不 followup、不以用户身份推消息。sync 用在确定很快的脚本上，慢脚本照旧用 async。
 *   2. npm 安装包里只留简单通用的能力（toolkit_cmd / toolkit_read / toolkit_write）。
 *      其他工具（mem_sync / pkg_stats / watch_read…）走**本地清单**：清单和脚本都在本机，
 *      清单里引用本机脚本绝对路径，**脚本不进 npm 包**。这样普通用户装插件不会看到一堆
 *      用不上的工具（实测 6 个工具约 1334 token/轮）。
 *
 * 清单格式（最终版，见 CHANGELOG 1.5.44）：
 * {
 *   "version": 1,
 *   "tools": [
 *     {
 *       "name": "mem_sync",            // 必填，^[a-z][a-z0-9_]{1,40}$
 *       "enabled": true,               // 默认 false，显式 true 才注册
 *       "script": "tools/mem_sync.js",  // 必填：相对路径按记忆根解析（1.7.1 新增）；也支持绝对路径、~、%变量%
 *       "description": "…",            // 必填，给模型的工具描述
 *       "timeoutMs": 60000,            // 默认 60000，上限 300000
 *       "mode": "async",               // "async"（默认，后台跑 + followup 推回）| "sync"（阻塞等结果、直接当本轮工具结果返回）
 *       "args": [],                    // 固定参数（附加在脚本路径之后）
 *       "params": { "message": { "type": "string", "description": "…" } }, // 可选，调用参数
 *       "env": { "KEY": "VALUE" },     // 可选，给脚本的环境变量（本机配置走这里）
 *       "cwd": "tools/mem_sync", // 可选，默认脚本所在目录（与 script 同一条解析链：相对路径按记忆根）
 *       "capabilities": {              // 1.6.1 可选，能力声明（不声明 = 全量能力，兼容现状）
 *         "paths": {                   //   路径白名单（绝对路径，支持 ~ 与 %变量% 展开）
 *           "read": ["~/memory"],
 *           "write": ["~/memory/notes"]
 *         },
 *         "process": true,             //   是否允许 spawn 子进程（默认 true）
 *         "env": "full"                //   传给脚本的环境变量："full"（默认）或白名单键数组
 *       }
 *     }
 *   ]
 * }
 *
 * **capabilities 的 enforce 实况（1.6.1，如实写，不许夸大）**：
 *   · 执行壳是 `spawn` 外部脚本，脚本内部的文件读写在子进程里发生，**壳层硬拦做不到**；
 *   · `paths` 因此是**"声明 + 透传"级**：声明值经 `AIYAYI_TOOLBOX_CAPABILITIES` 环境变量
 *     透传给脚本（供脚本自觉与事后审计），壳层另外做到的是**调用前校验**——把条目自己
 *     声明的 `cwd` 与 `env` 里的绝对路径对白名单核一遍，越界就不起进程（fail-close）；
 *   · `process: false`：现壳唯一执行路径就是 spawn 外部脚本，没有"不起进程跑脚本"的模式，
 *     所以这条的 enforce 落点 = **调用即拒绝**（executeManifestTool 同步报错，fail-close）；
 *   · `env: 数组`：spawn 时父进程环境只透传白名单键 + 系统最低需求（PATH / SYSTEMROOT 等，
 *     见 MIN_SPAWN_ENV_KEYS）+ AIYAYI_TOOLBOX_* 组，其余不传。这条是壳层**真硬拦**。
 *   · 校验（validateEntry）：capabilities 结构非法（未知子键 / 类型错）→ 拒注册该条目；
 *     条目的**未知顶层字段**不再静默忽略，改为收集 warning（报回会话，防拼写错误埋雷）。
 *   · `requires`（2026-12-20，可选）：依赖预检声明。数组里的每一项：
 *     `{"env":"NAME"}` = 进程环境必须有该变量且非空；`{"path":"…","mode":"exists"|"dir"}`
 *     = 该路径（支持 ~ / %变量% / ${变量} 展开，相对路径按记忆根）必须存在（mode:"dir"
 *     还要求是目录）；`{"envPrefix":"PATH","contains":"…/bin"}` = 指定环境变量（默认
 *     PATH）的值里必须包含该子串（目录分隔符归一后比对，防斜杠风格假阴性）。校验时机
 *     = 清单工具执行壳的最前面（executeManifestTool，脚本 spawn 之前）：缺件**不启动
 *     工具进程**，返回结构化 env-missing 错误（缺什么 + 修法提示）。声明本身不合法
 *     （未知键 / 类型错）= 该条目拒注册（fail-close，与 capabilities 同一纪律）。
 *
 * **失败必须显式报回会话**（任务书要求，不许静默）：
 *   · 清单文件不存在 → 记日志，不报错（用户没配，正常情况）；
 *   · 清单 JSON 语法错误 → 收集成一条 issue，由 apply 时的 pre-step 注入会话（也 warn）；
 *   · 某条校验失败 → 收集 issue（含工具名 + 原因），**其他工具照常加载**；
 *   · 脚本文件不存在 → 该条不注册，并收集 issue；
 *   · 脚本运行失败/超时 → followup 报回会话，带退出码与 stderr 摘要。
 *
 * **1.7.1 脚本路径跟着记忆根走**（修 2026-11-15 的实锤 bug：清单里全写绝对路径，记忆根一搬家、
 * 旧目录一改名，11 条工具的 script 全部悬空、全部注册失败）。解析链（resolveManifestPath / locateScript）：
 *   1. `~` / `%VAR%` / `${VAR}` 展开照旧；`${AIYAYI_TOOLBOX_ROOT}` 在**解析阶段**就预置成当前记忆根
 *      （执行阶段 buildSpawnEnv 注入的是同一个值，两处口径一致）；
 *   2. **绝对路径照旧优先**（向后兼容，升级不会让现有清单失效）；
 *   3. **相对路径（`tools/x.js` / `./tools/x.js`）相对记忆根 root 解析**——新增能力；
 *   4. **兜底**：写的是绝对路径但它已不存在时，按 basename 去 `<root>/tools/` 找，找到就用并记一条
 *      warning（"清单里写的是旧绝对路径，已按记忆根重定位"），救所有搬家后没改清单的人；
 *   5. 报错分情况：变量没定义 / 没有记忆根可拼 / 相对路径解析后不存在 / 绝对路径不存在，文案各不相同
 *      ——不再一律报"必须是绝对路径"把真实病因盖住。
 *
 * 能力声明校验放在**加载器**里（不是脚本自己说了算）：脚本路径必须存在且是普通文件；
 * 1.6.1 起条目可以带 capabilities 做能力声明（见上），paths 白名单的 enforce 级别如实写在上面——
 * 壳层做不到硬拦的部分不假装能做到。
 */

import { spawn } from 'node:child_process'
import { existsSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, extname, isAbsolute, join, resolve, sep } from 'node:path'
import { startDetachedTask } from './toolkit-async.js'
import { resolveRoot } from './home.js'

/**
 * 解析实例配置的清单路径（2026-12-26 检索员专用清单迁移引入）：
 *   1. cfg.manifestPath —— 绝对路径整体接管（1.5.44 既有通道：调试/多套清单）；
 *   2. cfg.manifestFilename —— 可移植档：只给**记忆根下的文件名**，解析成
 *      <记忆根>/<filename>。记忆根随 location.json/搬家动态跟随，配置里零机器
 *      绝对路径（cordis.patch.yml 不写盘符的红线）；跨设备同构。
 *   3. 都缺省 → null（= loadManifest 默认链 <记忆根>/toolbox.json）。
 * resolveRoot 失败时 manifestFilename 档返回 null 走默认链——让 loadManifest 给出
 * "记忆根未解析"的原生报错，不在这里吞错。toolkit.js 与 toolkit-lazy.js 同源复用，
 * 保证展开注册、lazy 索引、list/reload/remove/configure 五条读路径口径一致。
 */
export function resolveManifestPathCfg(cfg = {}) {
  const override = String(cfg?.manifestPath ?? '').trim()
  if (override) return override
  const filename = String(cfg?.manifestFilename ?? '').trim()
  if (!filename) return null
  let root = ''
  try {
    root = String(resolveRoot()?.root ?? '')
  } catch {
    root = ''
  }
  if (!root) return null
  return join(root, filename)
}

/** 清单文件名（放记忆根下）。 */
export const MANIFEST_NAME = 'toolbox.json'

/** 默认 / 上限超时（ms）。 */
export const DEFAULT_TIMEOUT_MS = 60000
export const MAX_TIMEOUT_MS = 300000
export const MIN_TIMEOUT_MS = 1000

/** 工具名规则（任务书钦定）。 */
export const TOOL_NAME_RE = /^[a-z][a-z0-9_]{1,40}$/

/** 参数名规则（宽松一点：允许下划线开头，即 `_` 开头的也不会撞宿主）。 */
export const PARAM_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,40}$/

/** 支持简化 schema 的三种参数类型。 */
export const PARAM_TYPES = ['string', 'number', 'boolean']

/** 清单条目的已知顶层字段（1.6.1：不在表里的字段不再静默忽略，改为收集 warning）。 */
export const KNOWN_ENTRY_KEYS = ['name', 'enabled', 'mode', 'script', 'description', 'timeoutMs', 'args', 'params', 'env', 'cwd', 'capabilities', 'requires']
// 2026-12-25 lazy 工具箱（lib/toolkit-lazy.js）新增三个可选检索字段：透传不校验（向后兼容，
// 老清单没有这些字段照常工作；拼错字段名仍会走未知字段 warning，不会静默吞）。
KNOWN_ENTRY_KEYS.push('category', 'aliases', 'brief')

/** capabilities 的合法子键（1.6.1；其余子键 fail-close 拒注册）。 */
export const CAPABILITY_KEYS = ['paths', 'process', 'env']

/** requires 声明允许的键与校验模式（2026-12-20）。未知键 fail-close。 */
export const REQUIRE_KEYS = ['env', 'envPrefix', 'contains', 'path', 'mode']

/** capabilities.paths 的合法子键。 */
export const CAPABILITY_PATH_KEYS = ['read', 'write']

/**
 * env 白名单模式下必带的系统最低需求（1.6.1）：没有这些键，node / python 在 Windows 上
 * 可能连启动都起不来（SYSTEMROOT 缺失时 node 的 crypto 直接炸是实测过的老坑）。
 * win32 上按键名大小写不敏感匹配；非 win32 平台这些键不存在于 process.env 时自然跳过。
 */
export const MIN_SPAWN_ENV_KEYS = ['PATH', 'SYSTEMROOT', 'WINDIR', 'SYSTEMDRIVE', 'COMSPEC', 'PATHEXT', 'TEMP', 'TMP']

/** stdout/stderr 收集硬上限（超出丢弃，防内存被大输出打爆）。 */
const COLLECT_CAP = 256 * 1024

/** 投回会话时 stdout 的展示上限（字符）。 */
const SHOW_CAP = 6000

const TEXT_BLOCK = (text) => [{ type: 'text', text }]

/* ------------------------------------------------------------------ *
 * 一、纯函数：路径展开 / 脚本类型 / 参数 schema
 * ------------------------------------------------------------------ */

/**
 * 展开清单里写的路径：支持 `~`（家目录）与 `%变量%`（Windows 风格）、`${变量}`（POSIX 风格）。
 * 未定义的变量**原样保留**——那样后面的存在性检查会直接报"脚本不存在"，比静默改成空串好查得多。
 */
export function expandPath(raw, env = process.env) {
  let text = String(raw ?? '').trim()
  if (!text) return ''
  if (text === '~') return homedir()
  if (text.startsWith('~/') || text.startsWith('~\\')) text = join(homedir(), text.slice(2))
  text = text.replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (whole, key) => {
    const value = env?.[key]
    return value === undefined || value === null ? whole : String(value)
  })
  text = text.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (whole, key) => {
    const value = env?.[key]
    return value === undefined || value === null ? whole : String(value)
  })
  return text
}

/** 脚本存在且是普通文件（不是目录）。返回 {exists, isFile}。 */
export function inspectScript(scriptPath) {
  if (!scriptPath) return { exists: false, isFile: false }
  try {
    const st = statSync(scriptPath)
    return { exists: true, isFile: st.isFile() }
  } catch {
    return { exists: false, isFile: false }
  }
}

/** 记忆根下的约定脚本目录名（旧绝对路径失效时按 basename 在这里兜底找）。 */
export const TOOLS_DIR_NAME = 'tools'

/** 展开后仍然残留的变量占位（`%VAR%` / `${VAR}`）——说明该变量在环境里没定义。 */
const LEFTOVER_VAR_RE = /%([A-Za-z_][A-Za-z0-9_]*)%|\$\{([A-Za-z_][A-Za-z0-9_]*)\}/

/**
 * 找展开后残留的未定义变量（`%VAR%` / `${VAR}`），没有返回 ''。
 * 为什么要单独识别：**"变量没定义"和"写了相对路径"是两种完全不同的错**，2026-11-15 之前
 * 两种情况都报同一句"script 必须是绝对路径"，把真实病因（变量名拼错 / 变量根本没配）藏住了。
 */
function leftoverVariable(text) {
  const match = LEFTOVER_VAR_RE.exec(String(text ?? ''))
  if (!match) return ''
  return match[1] ?? match[2] ?? ''
}

/**
 * 把清单里的路径字段（`script` / `cwd`）解析成绝对路径（1.7.1 新增"跟着记忆根走"）。
 *
 * 解析链（**向后兼容**：老清单里的绝对路径照旧优先，不会被改写成别的）：
 *   1. `expandPath`：`~` / `%VAR%` / `${VAR}` 展开（1.5.44 起的既有能力）；
 *      ——`${AIYAYI_TOOLBOX_ROOT}` / `%AIYAYI_TOOLBOX_ROOT%` 在**解析阶段**就预置成当前记忆根
 *      （脚本运行时才注入的那个环境变量，解析时也得能拼，否则变量写法直接撞"必须是绝对路径"）；
 *   2. 展开后是绝对路径 → 原样返回（**存在性校验是调用方的事**，这里不改写）；
 *   3. 展开后仍是相对路径（`tools/x.js` / `./tools/x.js` 都算）→ **相对记忆根 `root` 解析**；
 *      `root` 拿不到时如实标 `no-root`，由调用方给"没有记忆根可拼"的明确报错。
 *
 * @param {string} raw 清单里写的原值
 * @param {{root?: string, env?: object}} [options] root = 记忆根（清单所在目录）
 * @returns {{written: string, expanded: string, path: string, kind: 'absolute'|'relative'|'no-root'|'undefined-var'|'empty', variable: string}}
 *   `written` 保留原文（报错要用原文，别拿展开值去骂人）；`path` 是解析后的绝对路径（拿不到 root 时是相对值）。
 */
export function resolveManifestPath(raw, { root = '', env = process.env } = {}) {
  const written = String(raw ?? '').trim()
  const out = { written, expanded: '', path: '', kind: 'empty', variable: '' }
  if (!written) return out
  // 解析阶段的 AIYAYI_TOOLBOX_ROOT：与执行阶段 buildSpawnEnv 注入的值保持一致（同一个记忆根）。
  const scope = root ? { ...(env ?? {}), AIYAYI_TOOLBOX_ROOT: String(root) } : (env ?? process.env)
  const expanded = expandPath(written, scope)
  out.expanded = expanded
  const variable = leftoverVariable(expanded)
  if (variable) {
    out.kind = 'undefined-var'
    out.variable = variable
    out.path = expanded
    return out
  }
  if (isAbsolute(expanded)) {
    out.kind = 'absolute'
    out.path = expanded
    return out
  }
  if (!root) {
    // 没有记忆根可拼：保持相对值原样返回，让调用方报"清单没有记忆根"而不是"不存在"。
    out.kind = 'no-root'
    out.path = expanded
    return out
  }
  out.kind = 'relative'
  out.path = resolve(join(String(root), expanded))
  return out
}

/**
 * 定位一条清单条目的脚本（解析 + 存在性 + 搬家兜底重定位）。1.7.1 新增。
 *
 * 兜底规则（任务书要求，能救所有"搬家后没改清单"的人）：
 *   写的是绝对路径但**它已经不存在**时，把 basename 拿到 `<root>/tools/` 下再找一次；
 *   找到就用（并记一条 `relocated` + warning），找不到才报"脚本不存在"。
 *
 * @returns {{ok: boolean, path: string, exists: boolean, isFile: boolean, relocated: boolean,
 *            kind: string, warning: string, reason: string}}
 */
export function locateScript(raw, { root = '', env = process.env } = {}) {
  const base = { ok: false, path: '', exists: false, isFile: false, relocated: false, warning: '', reason: '' }
  const resolved = resolveManifestPath(raw, { root, env })
  const label = resolved.written
  if (resolved.kind === 'empty') {
    return { ...base, kind: 'empty', reason: '缺必填字段 script' }
  }
  if (resolved.kind === 'undefined-var') {
    return {
      ...base,
      kind: 'undefined-var',
      path: resolved.expanded,
      reason: `的 script 里的变量 ${resolved.variable} 没有定义（清单写的是 ${JSON.stringify(label)}，展开后仍是 ${JSON.stringify(resolved.expanded)}）：`
        + `请在清单 env 里配好这个变量，或把它换成 ${TOOLS_DIR_NAME}/脚本名.js 这样的相对记忆根路径`,
    }
  }
  if (resolved.kind === 'no-root') {
    return {
      ...base,
      kind: 'no-root',
      path: resolved.path,
      reason: `的 script 是相对路径 ${JSON.stringify(label)}，但这份清单没有可用的记忆根来拼绝对路径：`
        + '加载时传 root（记忆根），或把 script 改写成绝对路径',
    }
  }
  const info = inspectScript(resolved.path)
  if (info.exists) {
    return { ...base, ok: info.isFile, kind: resolved.kind, path: resolved.path, exists: true, isFile: info.isFile, reason: info.isFile ? '' : '的脚本不是普通文件' }
  }
  // 兜底：绝对路径 / 相对路径都没落在实处 → 按 basename 去 <root>/tools/ 找。
  if (root) {
    const name = basename(resolved.path || resolved.expanded)
    const candidate = join(String(root), TOOLS_DIR_NAME, name)
    const fallback = inspectScript(candidate)
    if (fallback.exists && fallback.isFile) {
      return {
        ...base,
        ok: true,
        kind: 'relocated',
        path: candidate,
        exists: true,
        isFile: true,
        relocated: true,
        warning: `的清单里写的是旧路径 ${JSON.stringify(label)}（已不存在），已按记忆根重定位到 ${candidate}；`
          + `建议把 script 改成相对路径 ${TOOLS_DIR_NAME}/${name}，以后记忆根搬家就不用再改清单`,
      }
    }
  }
  return { ...base, kind: resolved.kind, path: resolved.path, exists: false, reason: '的脚本不存在' }
}

/**
 * "脚本不存在"时的补充说明：讲清它是**从哪个写法**解析出来的、有没有试过兜底。
 * 只写事实，不猜用户想干什么。
 */
function describeScriptOrigin(raw, located, root) {
  const written = String(raw ?? '').trim()
  const bits = []
  if (located.kind === 'relative') {
    bits.push(`（清单写的是相对路径 ${JSON.stringify(written)}，已按记忆根 ${root} 解析）`)
  } else if (located.path !== written) {
    bits.push(`（清单写的是 ${JSON.stringify(written)}，展开后为 ${located.path}）`)
  }
  if (located.kind === 'absolute' && root) {
    bits.push(`；也按 basename 找过 ${join(String(root), TOOLS_DIR_NAME, basename(located.path))}，同样不存在`)
  }
  return bits.join('')
}

/**
 * 按扩展名决定怎么跑（任务书：node / python / 可执行文件）。
 * @returns {{cmd: string, prefix: string[], kind: string}}
 *   `prefix` 是插在脚本路径**之前**的参数；最终 argv = [...prefix, script, ...固定args]。
 */
export function interpreterFor(scriptPath, cfg = {}) {
  const ext = extname(String(scriptPath ?? '')).toLowerCase()
  if (ext === '.js' || ext === '.cjs' || ext === '.mjs') {
    return { cmd: String(cfg.manifestNode ?? '').trim() || process.execPath, prefix: [], kind: 'node' }
  }
  if (ext === '.py' || ext === '.pyw') {
    return { cmd: String(cfg.manifestPython ?? '').trim() || 'python', prefix: [], kind: 'python' }
  }
  if (ext === '.ps1') {
    return {
      cmd: String(cfg.manifestPowershell ?? '').trim() || 'powershell',
      prefix: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File'],
      kind: 'powershell',
    }
  }
  if (ext === '.cmd' || ext === '.bat') {
    return { cmd: process.env.ComSpec || 'cmd.exe', prefix: ['/c'], kind: 'cmd' }
  }
  // 其余按"本身可执行"处理（.exe / 无扩展名的二进制）。
  return { cmd: String(scriptPath), prefix: [], kind: 'exe' }
}

/**
 * 把清单里的简化 `params` 翻译成宿主认的 JSON Schema 片段。
 * 只支持 string / number / boolean 三种类型（任务书）；其余类型判该条校验失败。
 * @returns {{ok: boolean, problems: string[], properties: object, required: string[]}}
 */
export function buildParamsSchema(params) {
  const out = { ok: true, problems: [], properties: {}, required: [] }
  if (params === undefined || params === null) return out
  if (typeof params !== 'object' || Array.isArray(params)) {
    out.ok = false
    out.problems.push('params 必须是对象（参数名 → schema）')
    return out
  }
  for (const [key, spec] of Object.entries(params)) {
    if (!PARAM_NAME_RE.test(key)) {
      out.ok = false
      out.problems.push(`参数名不合规：${JSON.stringify(key)}（须匹配 ${PARAM_NAME_RE}）`)
      continue
    }
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
      out.ok = false
      out.problems.push(`参数 ${key} 的 schema 必须是对象`)
      continue
    }
    const type = String(spec.type ?? '').trim()
    if (!PARAM_TYPES.includes(type)) {
      out.ok = false
      out.problems.push(`参数 ${key} 的 type 只支持 ${PARAM_TYPES.join(' / ')}，收到 ${JSON.stringify(spec.type)}`)
      continue
    }
    const property = { type }
    if (spec.description !== undefined) property.description = String(spec.description)
    out.properties[key] = property
    if (spec.required === true) out.required.push(key)
  }
  return out
}

/**
 * 归一并校验一条目的 capabilities 声明（1.6.1，**纯函数**）。
 *
 * 规则（fail-close：结构非法整条拒注册，不做"能修就修"的静默改写）：
 *   · capabilities 不是对象（含数组）→ 非法；
 *   · 未知子键（不在 CAPABILITY_KEYS 里）→ 非法——写错能力名比少个能力更危险，宁可拒；
 *   · paths：对象（子键只认 read / write），值是非空字符串数组，逐项 expandPath（支持 ~ 与
 *     %变量%）后必须是绝对路径；白名单条目不要求此刻存在（可以指向将来才建的目录）；
 *   · process：布尔；
 *   · env：`"full"` 或非空字符串数组（键名原样使用、不 trim，防止静默改写）；
 *   · 未声明（undefined）→ ok，caps = null（沿用全量能力，兼容现状）。
 *
 * @returns {{ok: boolean, problems: string[], caps: object|null}}
 *   caps 是归一后的声明：{ paths: {read?, write?}, process: boolean, env: 'full'|string[] }。
 */
export function buildCapabilities(raw, { label = 'entry', env = process.env } = {}) {
  if (raw === undefined) return { ok: true, problems: [], caps: null }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      ok: false,
      problems: [`${label} 的 capabilities 必须是对象（收到 ${Array.isArray(raw) ? '数组' : typeof raw}）`],
      caps: null,
    }
  }
  const problems = []
  const caps = { paths: {}, process: true, env: 'full' }
  for (const key of Object.keys(raw)) {
    if (!CAPABILITY_KEYS.includes(key)) {
      problems.push(`${label} 的 capabilities 有未知子键 ${JSON.stringify(key)}（只认 ${CAPABILITY_KEYS.join(' / ')}；fail-close 拒注册）`)
    }
  }
  if (raw.paths !== undefined) {
    if (!raw.paths || typeof raw.paths !== 'object' || Array.isArray(raw.paths)) {
      problems.push(`${label} 的 capabilities.paths 必须是对象（子键 read / write，值是绝对路径数组）`)
    } else {
      for (const key of Object.keys(raw.paths)) {
        if (!CAPABILITY_PATH_KEYS.includes(key)) {
          problems.push(`${label} 的 capabilities.paths 有未知子键 ${JSON.stringify(key)}（只认 ${CAPABILITY_PATH_KEYS.join(' / ')}）`)
          continue
        }
        const list = raw.paths[key]
        if (!Array.isArray(list) || list.some((item) => typeof item !== 'string' || item.trim() === '')) {
          problems.push(`${label} 的 capabilities.paths.${key} 必须是非空字符串数组`)
          continue
        }
        const expanded = []
        for (const item of list) {
          const value = expandPath(item, env)
          if (!isAbsolute(value)) {
            problems.push(`${label} 的 capabilities.paths.${key} 里的路径必须是绝对路径（支持 ~ 展开），收到 ${JSON.stringify(item)}`)
            continue
          }
          expanded.push(value)
        }
        if (expanded.length > 0) caps.paths[key] = expanded
      }
    }
  }
  if (raw.process !== undefined) {
    if (typeof raw.process !== 'boolean') {
      problems.push(`${label} 的 capabilities.process 必须是布尔值，收到 ${JSON.stringify(raw.process)}`)
    } else {
      caps.process = raw.process
    }
  }
  if (raw.env !== undefined) {
    if (raw.env === 'full') {
      caps.env = 'full'
    } else if (Array.isArray(raw.env) && raw.env.every((item) => typeof item === 'string' && item !== '')) {
      caps.env = [...raw.env]
    } else {
      problems.push(`${label} 的 capabilities.env 只接受 "full" 或非空字符串数组，收到 ${JSON.stringify(raw.env)}`)
    }
  }
  if (problems.length > 0) return { ok: false, problems, caps: null }
  return { ok: true, problems: [], caps }
}

/** 路径同一性（Windows 大小写不敏感；与 lib/toolkit.js 的 samePath 同款逻辑）。 */
export function sameManifestPath(left, right) {
  const a = resolve(String(left ?? ''))
  const b = resolve(String(right ?? ''))
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

/** child 是否在 parent 里（按规范化路径前缀比；与 lib/toolkit.js 的 isInside 同款逻辑）。 */
export function isInsideManifestPath(child, parent) {
  if (sameManifestPath(child, parent)) return true
  const a = resolve(String(child ?? ''))
  const b = resolve(String(parent ?? ''))
  const [left, right] = process.platform === 'win32' ? [a.toLowerCase(), b.toLowerCase()] : [a, b]
  const prefix = right.endsWith(sep) ? right : `${right}${sep}`
  return left.startsWith(prefix)
}

/**
 * 判一个绝对路径是否被白名单覆盖。roots 为空（没有声明任何 read/write）= 不限制，一律放行。
 */
export function pathAllowedByWhitelist(target, roots) {
  const list = (Array.isArray(roots) ? roots : []).filter((item) => typeof item === 'string' && item.trim() !== '')
  if (list.length === 0) return true
  return list.some((root) => isInsideManifestPath(target, root))
}

/**
 * 1.6.1 enforce ②（paths）的调用前校验：把条目**自己声明**的 cwd 与 env 里的绝对路径
 * 对 capabilities.paths 白名单（read ∪ write）核一遍，越界返回拒绝理由，通过返回空串。
 *
 * 如实说明（不许夸大）：这只拦"清单里自己写明的路径"，拦不住脚本运行时自己决定读写哪儿——
 * 那部分只能靠 AIYAYI_TOOLBOX_CAPABILITIES 透传后的脚本自觉与事后审计（见模块头注释）。
 * 白名单声明了任何一个维度时，cwd 与 env 绝对路径都必须落在 read ∪ write 内
 * （cwd 既可能读也可能写，从严处理）。
 */
export function checkDeclaredPaths(tool) {
  const caps = tool?.capabilities
  const roots = [
    ...(Array.isArray(caps?.paths?.read) ? caps.paths.read : []),
    ...(Array.isArray(caps?.paths?.write) ? caps.paths.write : []),
  ]
  if (roots.length === 0) return ''
  const label = String(tool?.name ?? 'tool')
  if (tool.cwd) {
    if (!pathAllowedByWhitelist(tool.cwd, roots)) {
      return `${label} 的 capabilities.paths 白名单未覆盖其 cwd：${tool.cwd}（已拒绝启动；cwd 必须落在声明的 read/write 白名单内）`
    }
  }
  for (const [key, value] of Object.entries(tool.env ?? {})) {
    const expanded = expandPath(value)
    if (isAbsolute(expanded) && !pathAllowedByWhitelist(expanded, roots)) {
      return `${label} 的 env.${key} 指向白名单外路径：${expanded}（已拒绝启动；paths 白名单须覆盖清单 env 里声明的绝对路径）`
    }
  }
  return ''
}

/**
 * 1.6.1 enforce ③（env 白名单）的实现：capabilities.env 是数组时，父进程环境只透传
 * 白名单键 + MIN_SPAWN_ENV_KEYS（系统最低需求）。这是壳层唯一真正"硬拦"的维度。
 * win32 按键名大小写不敏感匹配（Windows 环境变量本就不分大小写）；白名单里
 * 父进程没有的键自然缺席，不报错（声明多于实有是合法的）。
 */
export function pickWhitelistedEnv(sourceEnv, whitelist) {
  const source = sourceEnv && typeof sourceEnv === 'object' ? sourceEnv : {}
  const insensitive = process.platform === 'win32'
  const index = new Map()
  for (const [key, value] of Object.entries(source)) index.set(insensitive ? key.toLowerCase() : key, [key, value])
  const wanted = []
  for (const item of Array.isArray(whitelist) ? whitelist : []) {
    if (typeof item === 'string' && item !== '') wanted.push(item)
  }
  for (const name of MIN_SPAWN_ENV_KEYS) wanted.push(name)
  const out = {}
  for (const name of wanted) {
    const hit = index.get(insensitive ? name.toLowerCase() : name)
    if (hit !== undefined) out[hit[0]] = hit[1]
  }
  return out
}

/**
 * 组装传给清单脚本的环境变量（1.6.1 起受 capabilities 约束，runToolScript 用）。
 *   · env: "full"（默认，含未声明）→ 全量 process.env（兼容现状）；
 *   · env: 数组 → pickWhitelistedEnv 的白名单结果；
 *   · 叠加：清单条目自带的 env（本机配置，用户显式声明，恒透传）→ AIYAYI_TOOLBOX_* 组
 *     （新增 AIYAYI_TOOLBOX_CAPABILITIES：能力声明的 JSON，未声明时为 null）→ 编码项。
 */
export function buildSpawnEnv(tool, { root = '', manifestPath = '', callArgs = {} } = {}) {
  const caps = tool?.capabilities ?? null
  const base = caps && Array.isArray(caps.env) ? pickWhitelistedEnv(process.env, caps.env) : { ...process.env }
  return {
    ...base,
    ...(tool.env ?? {}),
    AIYAYI_TOOLBOX_TOOL: tool.name,
    AIYAYI_TOOLBOX_ROOT: root,
    AIYAYI_TOOLBOX_MANIFEST: manifestPath,
    AIYAYI_TOOLBOX_ARGS: JSON.stringify({ tool: tool.name, args: callArgs ?? {}, fixedArgs: tool.args ?? [] }),
    AIYAYI_TOOLBOX_CAPABILITIES: JSON.stringify(caps ?? null),
    PYTHONIOENCODING: 'utf-8',
    PYTHONUTF8: '1',
  }
}

/**
 * 归并校验一条 requires 依赖预检声明（2026-12-20，**纯函数**，不碰文件系统）。
 * 结构合法 → 归一后的数组；结构非法 → ok:false（validateEntry 里判该条目拒注册）。
 * 三种检查形态（可自由组合，单项内三种互斥）：
 *   { "env": "GITCODE_KEY" }                          环境变量存在且非空；
 *   { "envPrefix": "PATH", "contains": "/data/local/tmp/git-exec/bin" }
 *                                                     指定 env（默认 PATH）值含该子串（分隔符归一后比对）；
 *   { "path": "tools/xxx", "mode": "exists"|"dir" }   路径存在（dir 还要求是目录；展开与 script 同一条链）。
 * @returns {{ok: boolean, problems: string[], requires: Array<object>}}
 */
export function buildRequires(raw, { label = 'entry' } = {}) {
  const out = { ok: true, problems: [], requires: [] }
  if (raw === undefined) return out
  if (!Array.isArray(raw)) {
    out.ok = false
    out.problems.push(`${label} 的 requires 必须是数组`)
    return out
  }
  for (const [i, item] of raw.entries()) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      out.ok = false
      out.problems.push(`${label} 的 requires[${i}] 必须是对象`)
      continue
    }
    for (const key of Object.keys(item)) {
      if (!REQUIRE_KEYS.includes(key)) {
        out.ok = false
        out.problems.push(`${label} 的 requires[${i}] 有未知键 ${JSON.stringify(key)}（允许：${REQUIRE_KEYS.join(' / ')}）`)
      }
    }
    const normalized = {}
    if (item.env !== undefined) {
      if (typeof item.env !== 'string' || item.env.trim() === '') {
        out.ok = false
        out.problems.push(`${label} 的 requires[${i}].env 必须是非空字符串`)
      } else {
        normalized.env = item.env
      }
    }
    if (item.envPrefix !== undefined || item.contains !== undefined) {
      if (item.envPrefix !== undefined && (typeof item.envPrefix !== 'string' || item.envPrefix.trim() === '')) {
        out.ok = false
        out.problems.push(`${label} 的 requires[${i}].envPrefix 必须是非空字符串`)
      }
      if (typeof item.contains !== 'string' || item.contains.trim() === '') {
        out.ok = false
        out.problems.push(`${label} 的 requires[${i}].contains 必须是非空字符串`)
      }
      if (out.ok) {
        normalized.envPrefix = item.envPrefix !== undefined ? item.envPrefix : 'PATH'
        normalized.contains = item.contains
      }
    }
    if (item.path !== undefined) {
      if (typeof item.path !== 'string' || item.path.trim() === '') {
        out.ok = false
        out.problems.push(`${label} 的 requires[${i}].path 必须是非空字符串`)
      } else {
        normalized.path = item.path
        normalized.mode = item.mode === undefined ? 'exists' : item.mode
        if (normalized.mode !== 'exists' && normalized.mode !== 'dir') {
          out.ok = false
          out.problems.push(`${label} 的 requires[${i}].mode 只接受 "exists" / "dir"，收到 ${JSON.stringify(item.mode)}`)
        }
      }
    }
    if (normalized.env !== undefined && (normalized.envPrefix !== undefined || normalized.path !== undefined)) {
      out.ok = false
      out.problems.push(`${label} 的 requires[${i}] 一项里 env 与 envPrefix+contains / path 互斥，只能选一种检查`)
    }
    if (normalized.envPrefix !== undefined && normalized.path !== undefined) {
      out.ok = false
      out.problems.push(`${label} 的 requires[${i}] 一项里 envPrefix+contains 与 path 互斥，只能选一种检查`)
    }
    if (Object.keys(normalized).length === 0) {
      out.ok = false
      out.problems.push(`${label} 的 requires[${i}] 至少要声明一种检查（env / envPrefix+contains / path）`)
      continue
    }
    out.requires.push(normalized)
  }
  return out
}

/**
 * **调用前预检**（2026-12-20）：对齐过 requires 的条目逐项核现状，缺件返回结构化
 * env-missing 错误文本（缺什么 + 修法提示，给上游/派单方看的），**不启动工具进程**。
 * 全部满足返回空串。这是"依赖自然成链"的机制补丁：依赖缺失在 spawn 之前就地报清，
 * 调用方（尤其百宝袋）拿到的是可上报的事实，而不是一次注定失败的摸索。
 * @param {object} tool validateEntry() 出来的条目（requires 为归一数组）
 * @param {{root?: string, env?: object}} [options] root = 记忆根（相对路径与 script 同链展开）
 * @returns {string} '' = 全部满足；非空 = env-missing 结构化错误（多缺项换行并列）
 */
export function checkRequires(tool, { root = '', env = process.env } = {}) {
  const declared = Array.isArray(tool?.requires) ? tool.requires : []
  if (declared.length === 0) return ''
  const missing = []
  for (const item of declared) {
    if (item.env !== undefined) {
      const value = env?.[item.env]
      if (typeof value !== 'string' || value.trim() === '') {
        missing.push(`${item.env}：环境变量缺失或为空。修法：在清单里给该条目的 env 补上值（toolbox_configure），或在宿主环境里补齐后 toolbox_reload`)
      }
      continue
    }
    if (item.envPrefix !== undefined) {
      const value = String(env?.[item.envPrefix] ?? '')
      const norm = (s) => String(s ?? '').replace(/\\/g, '/')
      if (!norm(value).includes(norm(item.contains))) {
        missing.push(`${item.envPrefix} 里没有 ${item.contains}（依赖不在搜索路径上）。修法：在清单里给该条目的 env 补 ${item.envPrefix} 前缀（完整值，如 "${item.contains}:原${item.envPrefix}值"），确认清单 env 生效后再调`)
      }
      continue
    }
    if (item.path !== undefined) {
      const resolved = resolveManifestPath(item.path, { root, env })
      let problem = ''
      if (resolved.kind === 'undefined-var') problem = `路径里的变量 ${resolved.variable} 没有定义`
      else if (resolved.kind === 'no-root') problem = '相对路径但清单没有可用的记忆根来拼绝对路径'
      else if (!existsSync(resolved.path)) problem = `路径不存在：${resolved.path}`
      else if (item.mode === 'dir' && !statSync(resolved.path).isDirectory()) problem = `不是目录（mode:"dir"）：${resolved.path}`
      if (problem) missing.push(`${item.path}：${problem}。修法：装好依赖或改清单 requires 指向实际位置，再 toolbox_reload`)
      continue
    }
  }
  if (missing.length === 0) return ''
  return [
    `预检失败（env-missing）：${tool.name} 声明的依赖不满足，未启动工具进程。缺件：`,
    ...missing.map((item) => `  · ${item}`),
  ].join('\n')
}

/**
 * 校验一条清单条目（**纯函数**，不注册、不碰文件系统以外的东西）。
 * @returns {{name: string, enabled: boolean, mode: string, script: string, scriptExists: boolean,
 *            description: string, timeoutMs: number, args: string[], params: object,
 *            env: object, cwd: string, capabilities: object|null, capabilitiesDeclared: boolean,
 *            warnings: string[], index: number, problems: string[]}}
 *   `problems` 非空 = 这条不注册（但**其他条目照常加载**）。
 *   `capabilities` 是归一后的声明（null = 未声明，沿用全量能力）；
 *   `warnings` 是不判失败但要报回会话的提示（1.6.1：未知顶层字段从这里出）。
 */
export function validateEntry(raw, { index = 0, env = process.env, root = '' } = {}) {
  const entry = {
    name: '',
    enabled: false,
    mode: 'async',
    script: '',
    scriptExists: false,
    scriptSource: '',
    description: '',
    timeoutMs: DEFAULT_TIMEOUT_MS,
    args: [],
    params: { type: 'object', additionalProperties: false, properties: {}, required: [] },
    env: {},
    cwd: '',
    capabilities: null,
    capabilitiesDeclared: false,
    requires: [],
    // 2026-12-25 lazy 工具箱可选检索字段（validateEntry 透传，见下方赋值段）。
    category: undefined,
    aliases: undefined,
    brief: undefined,
    warnings: [],
    index,
    problems: [],
  }
  const label = `tools[${index}]`
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    entry.problems.push(`${label} 必须是对象`)
    return entry
  }

  // name（必填）
  if (typeof raw.name !== 'string' || raw.name.trim() === '') {
    entry.problems.push(`${label} 缺必填字段 name`)
  } else {
    entry.name = raw.name.trim()
    if (!TOOL_NAME_RE.test(entry.name)) {
      entry.problems.push(`${label} 的 name 不合规：${JSON.stringify(entry.name)}（须匹配 ${TOOL_NAME_RE}）`)
    }
  }

  // enabled（默认 false，显式 true 才注册）
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== 'boolean') {
      entry.problems.push(`${entry.name || label} 的 enabled 必须是布尔值，收到 ${JSON.stringify(raw.enabled)}`)
    } else {
      entry.enabled = raw.enabled
    }
  }

  // mode：合法值 'async' | 'sync'，默认 'async'。
  //   · async（默认）= 走后台任务，调用立刻返回 taskId，跑完用 followup 推回会话；
  //   · sync  = 阻塞等脚本跑完，结果**直接作为本轮工具结果返回**，不 followup、不以用户身份推消息。
  //     快脚本（毫秒级）用 sync 体感更好：结果当场回、会话里干净。慢脚本仍建议 async，别堵死整轮。
  if (raw.mode !== undefined) {
    const mode = String(raw.mode ?? '').trim().toLowerCase()
    if (mode !== 'async' && mode !== 'sync') {
      entry.mode = mode
      entry.problems.push(
        `${entry.name || label} 的 mode=${JSON.stringify(raw.mode)} 不被支持：合法值是 **"async"（默认，后台跑 + followup 推回）** 或 **"sync"（阻塞等结果、直接当本轮工具结果返回）**`,
      )
    } else {
      entry.mode = mode
    }
  }

  // script（必填）：绝对路径照旧优先（向后兼容），相对路径按记忆根 root 解析（1.7.1）；
  //   `~` / `%变量%` / `${变量}` 展开照旧；绝对路径失效时按 basename 去 <root>/tools/ 兜底重定位。
  if (typeof raw.script !== 'string' || raw.script.trim() === '') {
    entry.problems.push(`${entry.name || label} 缺必填字段 script`)
  } else {
    const located = locateScript(raw.script, { root, env })
    entry.script = located.path
    entry.scriptExists = located.exists && located.isFile
    entry.scriptSource = located.kind
    if (located.relocated) {
      // 救回来了：不判失败，但要报回会话让她知道清单该改了。
      entry.warnings.push(`${entry.name || label} ${located.warning}`)
    } else if (located.ok) {
      /* 正常 */
    } else if (located.kind === 'empty') {
      entry.problems.push(`${entry.name || label} 缺必填字段 script`)
    } else if (located.kind === 'undefined-var' || located.kind === 'no-root') {
      // 这两条 reason 自带完整说明（不是"不存在"能概括的），前缀补上工具名。
      entry.problems.push(`${entry.name || label} ${located.reason}`)
    } else if (located.exists && !located.isFile) {
      entry.problems.push(`${entry.name || label} 的脚本不是普通文件（是目录？）：${located.path}`)
    } else {
      // 脚本确实不存在：报清楚**它是怎么解析出来的**，而不是只丢一个路径。
      entry.problems.push(`${entry.name || label} 的脚本不存在：${located.path}${describeScriptOrigin(raw.script, located, root)}`)
    }
  }

  // description（必填）
  if (typeof raw.description !== 'string' || raw.description.trim() === '') {
    entry.problems.push(`${entry.name || label} 缺必填字段 description`)
  } else {
    entry.description = raw.description.trim()
  }

  // timeoutMs（默认 60000，上限 300000；超上限按上限夹取并记一笔警告，不判失败）
  if (raw.timeoutMs !== undefined) {
    const value = Number(raw.timeoutMs)
    if (!Number.isFinite(value) || value <= 0) {
      entry.problems.push(`${entry.name || label} 的 timeoutMs 必须是正数，收到 ${JSON.stringify(raw.timeoutMs)}`)
    } else if (value < MIN_TIMEOUT_MS) {
      entry.timeoutMs = MIN_TIMEOUT_MS
    } else {
      entry.timeoutMs = Math.min(Math.floor(value), MAX_TIMEOUT_MS)
    }
  }

  // args（固定参数；非字符串按字符串化处理，对象/数组判失败）
  if (raw.args !== undefined) {
    if (!Array.isArray(raw.args)) {
      entry.problems.push(`${entry.name || label} 的 args 必须是数组`)
    } else {
      for (const item of raw.args) {
        if (typeof item === 'object' && item !== null) {
          entry.problems.push(`${entry.name || label} 的 args 只接受标量，收到 ${JSON.stringify(item)}`)
          continue
        }
        entry.args.push(String(item))
      }
    }
  }

  // params（简化 JSON Schema）
  const params = buildParamsSchema(raw.params)
  if (!params.ok) {
    for (const problem of params.problems) entry.problems.push(`${entry.name || label}：${problem}`)
  } else {
    entry.params = { type: 'object', additionalProperties: false, properties: params.properties, required: params.required }
  }

  // env（本机配置：脚本从环境变量读，清单不必塞参数）
  if (raw.env !== undefined) {
    if (!raw.env || typeof raw.env !== 'object' || Array.isArray(raw.env)) {
      entry.problems.push(`${entry.name || label} 的 env 必须是对象（键值都是字符串）`)
    } else {
      for (const [key, value] of Object.entries(raw.env)) {
        if (typeof value === 'object' && value !== null) {
          entry.problems.push(`${entry.name || label} 的 env.${key} 只接受标量`)
          continue
        }
        entry.env[key] = String(value)
      }
    }
  }

  // cwd（可选；默认脚本所在目录）。1.7.1 与 script 同一条解析链：绝对路径照旧，
  // 相对路径（如 `tools`）相对记忆根解析——不然搬家后 cwd 也会跟着悬空。
  if (raw.cwd !== undefined) {
    if (typeof raw.cwd !== 'string' || raw.cwd.trim() === '') {
      entry.problems.push(`${entry.name || label} 的 cwd 必须是非空字符串`)
    } else {
      const resolvedCwd = resolveManifestPath(raw.cwd, { root, env })
      entry.cwd = resolvedCwd.path
      if (resolvedCwd.kind === 'undefined-var') {
        entry.problems.push(`${entry.name || label} 的 cwd 里的变量 ${resolvedCwd.variable} 没有定义（清单写的是 ${JSON.stringify(raw.cwd)}）`)
      } else if (resolvedCwd.kind === 'no-root') {
        entry.problems.push(`${entry.name || label} 的 cwd 是相对路径 ${JSON.stringify(raw.cwd)}，但这份清单没有可用的记忆根来拼绝对路径`)
      } else if (!existsSync(entry.cwd)) {
        entry.problems.push(`${entry.name || label} 的 cwd 不存在：${entry.cwd}`)
      }
    }
  }

  // capabilities（1.6.1，可选）：声明即收窄；结构非法（未知子键 / 类型错 / 路径非绝对）
  // 一律 fail-close 拒注册该条目，issue 里写明原因——不静默降级成"未声明"。
  if (raw.capabilities !== undefined) {
    const caps = buildCapabilities(raw.capabilities, { label: entry.name || label, env })
    if (!caps.ok) {
      for (const problem of caps.problems) entry.problems.push(problem)
    } else {
      entry.capabilities = caps.caps
      entry.capabilitiesDeclared = true
    }
  }

  // requires（2026-12-20，可选）：依赖预检声明。结构非法 = fail-close 拒注册该条目
  //   （与 capabilities 同一纪律）；合法的归一后在 executeManifestTool 里调用前核，
  //   缺件 env-missing 同步报错、不启动进程。
  if (raw.requires !== undefined) {
    const req = buildRequires(raw.requires, { label: entry.name || label })
    if (!req.ok) {
      for (const problem of req.problems) entry.problems.push(problem)
    } else {
      entry.requires = req.requires
    }
  }

  // 2026-12-25 lazy 工具箱（lib/toolkit-lazy.js）三个可选检索字段：只透传不判失败。
  //   category=类目（非字符串原样带过，lazy 侧按字符串消费）；aliases=别名数组（非数组忽略）；
  //   brief=一句话摘要（非字符串忽略，lazy 侧按 description 首行自动推导兜底）。
  if (raw.category !== undefined) entry.category = raw.category
  if (raw.aliases !== undefined) entry.aliases = raw.aliases
  if (raw.brief !== undefined) entry.brief = raw.brief

  // 未知顶层字段（1.6.1 起不再静默忽略）：收集 warning（不判失败——可能是未来的新字段），
  // 报回会话让人核对拼写（写错 "scirpt" 会同时有一条"缺必填字段 script"的 problem，两头都能发现）。
  for (const key of Object.keys(raw)) {
    if (!KNOWN_ENTRY_KEYS.includes(key)) {
      entry.warnings.push(`${entry.name || label} 有未知顶层字段 ${JSON.stringify(key)}（已忽略；请核对是否拼写错误）`)
    }
  }

  return entry
}

/** JSON.parse 的报错定位（"at position N" → 第 X 行第 Y 列），方便用户自己改清单。 */
function describeJsonError(error, text) {
  const message = String(error?.message ?? error)
  const match = /at position (\d+)/.exec(message)
  if (!match) return message
  const position = Number(match[1])
  const before = String(text ?? '').slice(0, position)
  const line = before.split('\n').length
  const column = position - before.lastIndexOf('\n')
  return `${message}（第 ${line} 行第 ${column} 列附近）`
}

/**
 * 解析一份清单文本（不注册、不读文件）。**顶层坏掉 = fatal，条目坏掉 = problems（其余照常）。**
 * @returns {{ok: boolean, fatal: string, entries: Array<object>, problems: Array<{name: string, reason: string}>,
 *            warnings: string[], version: number}}
 */
export function parseManifestText(text, { env = process.env, path = '', root = '' } = {}) {
  const out = { ok: false, fatal: '', entries: [], problems: [], warnings: [], version: 0, root: String(root ?? '') }
  const body = String(text ?? '').replace(/^\uFEFF/, '')
  if (body.trim() === '') {
    out.fatal = `清单是空文件：${path || MANIFEST_NAME}`
    return out
  }
  let parsed
  try {
    parsed = JSON.parse(body)
  } catch (error) {
    out.fatal = `清单 JSON 语法错误：${describeJsonError(error, body)}（文件：${path || MANIFEST_NAME}）`
    return out
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    out.fatal = `清单顶层必须是 JSON 对象（文件：${path || MANIFEST_NAME}）`
    return out
  }
  if (parsed.version !== undefined) {
    if (parsed.version !== 1) {
      out.fatal = `不支持的清单 version=${JSON.stringify(parsed.version)}：本版只认 version: 1`
      return out
    }
    out.version = 1
  }
  if (!Array.isArray(parsed.tools)) {
    out.fatal = '清单缺 tools 数组（结构：{"version":1,"tools":[…]})'
    return out
  }

  const seen = new Map()
  parsed.tools.forEach((raw, index) => {
    const entry = validateEntry(raw, { index, env, root })
    if (entry.name) {
      const first = seen.get(entry.name)
      if (first !== undefined) {
        entry.problems.push(`${entry.name} 与 tools[${first}] 重名（同名工具只能注册一个）`)
      } else {
        seen.set(entry.name, index)
      }
    }
    if (entry.timeoutMs >= MAX_TIMEOUT_MS && Number(raw?.timeoutMs) > MAX_TIMEOUT_MS) {
      out.warnings.push(`${entry.name || `tools[${index}]`} 的 timeoutMs 超过上限，已按 ${MAX_TIMEOUT_MS}ms 夹取`)
    }
    out.entries.push(entry)
    // 条目级 warning（1.6.1：未知顶层字段等）并入清单级 warnings，由 manager 报回会话。
    for (const warning of entry.warnings ?? []) out.warnings.push(warning)
    if (entry.problems.length > 0) {
      out.problems.push({ name: entry.name || `tools[${index}]`, reason: entry.problems.join('；') })
    }
  })
  // 清单本身能读、能解析 → ok；条目问题走 problems（不影响别的条目）。
  out.ok = true
  return out
}

/** 读记忆根下的清单（不存在算正常：返回 exists:false）。`path` 给了就整体接管（调试/多套清单用）。 */
export function loadManifest({ root, path: pathOverride, env = process.env } = {}) {
  let base = ''
  if (pathOverride) {
    const explicit = expandPath(pathOverride, env)
    return readManifestFile(explicit, { env, root: dirname(explicit) })
  }
  if (root !== undefined) {
    base = String(root ?? '')
  } else {
    try {
      base = String(resolveRoot()?.root ?? '')
    } catch (error) {
      return {
        ok: false, exists: false, path: '', fatal: `记忆根解析失败：${error?.message ?? error}`,
        entries: [], problems: [], warnings: [], version: 0,
      }
    }
  }
  if (!base) {
    return {
      ok: false, exists: false, path: '', fatal: '记忆根未解析（location.json / AIYAYI_HOME / 默认路径都拿不到）',
      entries: [], problems: [], warnings: [], version: 0,
    }
  }
  const path = join(base, MANIFEST_NAME)
  return readManifestFile(path, { env, root: base })
}

/** 读一个具体的清单文件并解析（loadManifest 的内部实现）。 */
function readManifestFile(path, { env = process.env, root = '' } = {}) {
  if (!existsSync(path)) {
    // 正常情况：用户没配清单。**不报错、不进会话**，只留日志。
    return { ok: true, exists: false, path, fatal: '', entries: [], problems: [], warnings: [], version: 0, root }
  }
  let text = ''
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    return {
      ok: false, exists: true, path, fatal: `清单读取失败：${error?.message ?? error}`,
      entries: [], problems: [], warnings: [], version: 0, root,
    }
  }
  return { ...parseManifestText(text, { env, path, root }), exists: true, path, root }
}

/* ------------------------------------------------------------------ *
 * 二、脚本执行（后台线程里的活）
 * ------------------------------------------------------------------ */

/** 杀进程树（Windows 上 child.kill() 只杀外壳不杀孙进程，taskkill /T /F 兜底）。 */
function killTree(child) {
  try {
    if (process.platform === 'win32' && child?.pid) {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
    } else {
      child?.kill?.('SIGKILL')
    }
  } catch {
    /* 已经退了就算了 */
  }
  try {
    child?.kill?.()
  } catch {
    /* 同上 */
  }
}

/** 掐掉多字节字符被截断留下的半个字节（简单按 utf8 解码，Node 解码器自己会处理边界）。 */
function decode(buf) {
  return buf.toString('utf8')
}

/**
 * 跑一次清单脚本（**异步**，带任务级总超时）。
 * @param {object} options
 * @param {object} options.tool validateEntry() 出来的条目
 * @param {object} [options.callArgs] 工具调用参数（JSON 化后经 AIYAYI_TOOLBOX_ARGS 传）
 * @param {string} [options.root] 记忆根（透传给脚本）
 * @param {string} [options.manifestPath] 清单路径（透传给脚本）
 * @param {object} [options.cfg] 插件配置（manifestNode / manifestPython / manifestPowershell）
 * @returns {Promise<{exitCode:number, timedOut:boolean, stdout:string, stderr:string, spawnError:string, durationMs:number}>}
 */
export function runToolScript({ tool, callArgs = {}, root = '', manifestPath = '', cfg = {} } = {}) {
  return new Promise((done) => {
    const started = Date.now()
    const spec = interpreterFor(tool.script, cfg)
    const argv = [...spec.prefix, tool.script, ...(Array.isArray(tool.args) ? tool.args : [])]
    const cwd = tool.cwd || dirname(tool.script)
    // 1.6.1：环境变量组装受 capabilities.env 约束（full / 白名单），见 buildSpawnEnv。
    const env = buildSpawnEnv(tool, { root, manifestPath, callArgs })
    let child
    try {
      child = spawn(spec.cmd, argv, {
        cwd,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
      })
    } catch (error) {
      done({
        exitCode: -1, timedOut: false, stdout: '', stderr: '', durationMs: Date.now() - started,
        spawnError: `进程拉起失败（${spec.cmd}）：${error?.message ?? error}`,
      })
      return
    }
    const out = []
    const err = []
    let outBytes = 0
    let errBytes = 0
    let settled = false
    let timedOut = false
    const timeoutMs = Number(tool.timeoutMs) > 0 ? Number(tool.timeoutMs) : DEFAULT_TIMEOUT_MS
    const timer = setTimeout(() => {
      timedOut = true
      killTree(child)
      settle({ exitCode: -1, timedOut: true, spawnError: '' })
    }, timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()

    const settle = (patch) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      done({
        exitCode: -1, timedOut: false, spawnError: '',
        stdout: decode(Buffer.concat(out)), stderr: decode(Buffer.concat(err)),
        durationMs: Date.now() - started,
        ...patch,
      })
    }

    child.stdout?.on('data', (chunk) => {
      if (outBytes >= COLLECT_CAP) return
      const buf = Buffer.from(chunk)
      out.push(buf.subarray(0, COLLECT_CAP - outBytes))
      outBytes += buf.length
    })
    child.stderr?.on('data', (chunk) => {
      if (errBytes >= COLLECT_CAP) return
      const buf = Buffer.from(chunk)
      err.push(buf.subarray(0, COLLECT_CAP - errBytes))
      errBytes += buf.length
    })
    child.on('error', (error) => {
      settle({ exitCode: -1, spawnError: `进程启动失败（${spec.cmd}）：${error?.message ?? error}` })
    })
    child.on('close', (code) => {
      settle({ exitCode: typeof code === 'number' ? code : -1 })
    })
  })
}

/** 尾部保留的文本（报错摘要用，前面不重要）。 */
function tailText(text, max = 800) {
  const s = String(text ?? '').trim()
  if (s.length <= max) return s
  return `…${s.slice(-max)}`
}

/** 头部保留的文本（结果正文用）。 */
function headText(text, max = SHOW_CAP) {
  const s = String(text ?? '').trim()
  if (s.length <= max) return s
  return `${s.slice(0, max)}\n…（已截断，原长 ${s.length} 字符）`
}

/**
 * 把一次脚本执行结果做成**投回会话的正文**（成功/失败/超时都要说清，不许静默）。
 * @returns {{status: 'success'|'timeout'|'error', text: string, error: string}}
 */
export function composeReport({ tool, result }) {
  const seconds = (Number(result.durationMs) || 0) / 1000
  const stderr = String(result.stderr ?? '').trim()
  const stdout = String(result.stdout ?? '').trim()
  const lines = []

  // 脚本按约定向 stdout 输出 JSON（便于人读也便于程序读）；不是 JSON 就原样展示。
  let parsed = null
  if (stdout) {
    try {
      const value = JSON.parse(stdout)
      if (value && typeof value === 'object') parsed = value
    } catch {
      parsed = null
    }
  }

  let status = 'success'
  if (result.timedOut) status = 'timeout'
  else if (result.spawnError) status = 'error'
  else if (result.exitCode !== 0) status = 'error'
  else if (parsed && parsed.ok === false) status = 'error'

  const head = status === 'success'
    ? `【${tool.name} 结果】退出码 ${result.exitCode}，用时 ${seconds.toFixed(1)} 秒`
    : status === 'timeout'
      ? `【${tool.name} 失败】超时（上限 ${tool.timeoutMs}ms 已杀进程树），用时 ${seconds.toFixed(1)} 秒`
      : `【${tool.name} 失败】退出码 ${result.exitCode}，用时 ${seconds.toFixed(1)} 秒`
  lines.push(head)

  if (result.spawnError) lines.push(`启动失败：${result.spawnError}`)
  if (parsed && typeof parsed.hint === 'string' && parsed.hint.trim()) lines.push(parsed.hint.trim())
  if (parsed) {
    // 结构化结果：hint 已经说过结论，正文给完整 JSON（脚本自己保证是给人看的）。
    lines.push(headText(JSON.stringify(parsed, null, 2)))
  } else if (stdout) {
    lines.push(headText(stdout))
  } else {
    lines.push('（脚本没有输出 stdout）')
  }
  if (stderr) lines.push(`stderr 摘要：${tailText(stderr)}`)
  if (status === 'error' && !stderr && !result.spawnError) {
    lines.push('（脚本以非 0 退出码结束，但没有 stderr 输出）')
  }

  const error = status === 'success'
    ? ''
    : result.spawnError || (status === 'timeout' ? `超时 ${tool.timeoutMs}ms` : `退出码 ${result.exitCode}`)
  return { status, text: lines.join('\n'), error }
}

/* ------------------------------------------------------------------ *
 * 三、注册 / 重载 / 巡检（工具面用）
 * ------------------------------------------------------------------ */

/**
 * 给一条清单工具造宿主认的工具定义（parameters / output.schema / render）。
 * output.schema 按 tool.mode 分流（坑 #78：type 只能单字符串、required 列全、不许越界字段）：
 *   · async（默认）= { ok, status, taskId, tool, hint, error }，status='started' 立刻回、结果走消息推回；
 *   · sync         = { ok, status, text, tool }，结果**就是本轮工具结果**，正文在 text、没有 taskId/hint。
 */
export function buildToolDef(tool) {
  const parameters = {
    type: 'object',
    additionalProperties: false,
    properties: { ...tool.params.properties },
    required: [...tool.params.required],
  }

  if (tool.mode === 'sync') {
    return {
      name: tool.name,
      description: tool.description,
      parameters,
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            ok: { type: 'boolean', description: '脚本是否执行成功（退出码 0 且未超时；失败原因看 error 语义的 text 开头）。' },
            status: { type: 'string', description: 'success=成功；timeout=超时被杀；error=失败（进程起不来 / 退出码非 0）。' },
            text: { type: 'string', description: '结果正文（退出码、用时、stdout 或失败摘要）；为空说明预检/执行异常。' },
            tool: { type: 'string', description: '工具名，恒等于清单里的 name。' },
          },
          required: ['ok', 'status', 'text', 'tool'],
        },
        render: (_args, value) => {
          if (!value.ok) return TEXT_BLOCK(`${value.tool || '清单工具'} 执行失败（${value.status}）：${value.text || '无输出'}`)
          return TEXT_BLOCK(value.text || `${value.tool} 执行成功（无输出）`)
        },
      },
    }
  }

  return {
    name: tool.name,
    description: tool.description,
    parameters,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', description: '是否成功受理（true=后台已开始，不代表脚本执行成功；结果走消息推回）。' },
          status: { type: 'string', description: 'started=后台已开跑；error=预检失败（脚本不存在等，详见 error）。' },
          taskId: { type: 'string', description: '后台任务 id（形如 tk-1a2b3c4d）；预检失败时为空字符串。' },
          tool: { type: 'string', description: '工具名，恒等于清单里的 name。' },
          hint: { type: 'string', description: '给调用方看的一句话提示；预检失败时为空字符串。' },
          error: { type: 'string', description: '预检失败原因；正常受理时为空字符串。' },
        },
        required: ['ok', 'status', 'taskId', 'tool', 'hint', 'error'],
      },
      render: (_args, value) => {
        if (!value.ok) return TEXT_BLOCK(`${value.tool || '清单工具'} 未启动：${value.error}`)
        return TEXT_BLOCK(`${value.hint}（taskId ${value.taskId}）`)
      },
    },
  }
}

/**
 * 1.7.1：**搬家前/搬家后自检**——清单里有没有"一旦记忆根搬到 newRoot 就会悬空"的脚本路径。
 *
 * 为什么需要（2026-11-15 实锤的根因之一）：`location.json` 的搬家自检只校验核心记忆
 * （coreBytes / coreSha16 = memory.md），**压根不看 toolbox.json**，所以清单里 11 条绝对路径
 * 全部悬空、全部注册失败时，搬家工具一声不吭。这个函数把"清单路径健康度"补上，
 * 且只做**只读判断+建议**，不写文件、不改清单（清单归用户/别的人管）。
 *
 * 判据（干跑搬家场景：假设记忆根将是 newRoot）：
 *   · script 是相对路径 → 跟着记忆根走，**永远健康**；
 *   · script 是绝对路径且落在当前 root 里 → 搬完就悬空（**会被本版兜底救回**，但仍建议改成相对路径）；
 *   · script 是绝对路径且不在当前 root 里 → 与本根无关（如家目录下的 `~/tools/…`），不动它。
 *
 * @param {{root?: string, newRoot?: string, env?: object}} [options] newRoot = 假想的搬家目标
 * @returns {{ok: boolean, exists: boolean, path: string, root: string, newRoot: string,
 *            total: number, relative: number, absoluteInside: number, warnings: string[]}}
 *   `ok=false` 只表示"清单读不了/有悬空风险"，不抛错（自检绝不能把搬家流程弄挂）。
 */
export function auditManifestPaths({ root = '', newRoot = '', env = process.env } = {}) {
  const base = { ok: true, exists: false, path: '', root: String(root ?? ''), newRoot: String(newRoot ?? ''), total: 0, relative: 0, absoluteInside: 0, warnings: [] }
  let manifest
  try {
    manifest = loadManifest({ root, env })
  } catch (error) {
    return { ...base, ok: false, warnings: [`清单读不出来（跳过路径自检，不影响搬家）：${error?.message ?? error}`] }
  }
  base.exists = manifest.exists === true
  base.path = String(manifest.path ?? '')
  if (!manifest.exists) {
    // 没配清单 = 没有可悬空的路径，正常。
    return base
  }
  if (manifest.fatal) {
    return { ...base, ok: false, warnings: [`清单有致命错误，无法做路径自检：${manifest.fatal}`] }
  }
  const currentRoot = String(root || manifest.root || '')
  const target = String(newRoot ?? '')
  const warnings = []
  let relative = 0
  let absoluteInside = 0
  for (const entry of manifest.entries ?? []) {
    base.total += 1
    const name = entry.name || `tools[${entry.index}]`
    if (entry.scriptSource === 'relative') {
      relative += 1
      continue
    }
    if (entry.scriptSource === 'relocated') {
      absoluteInside += 1
      warnings.push(`${name} 的 script 是旧绝对路径（靠本版兜底才活得下来）；建议改成相对路径 tools/${basename(entry.script)}`)
      continue
    }
    // 绝对路径：判断它是不是落在当前记忆根里（= 搬完就会悬空的那种）。
    if (currentRoot && isAbsolute(entry.script) && isInsideManifestPath(entry.script, currentRoot)) {
      absoluteInside += 1
      const advice = `建议改成相对路径 tools/${basename(entry.script)}`
      warnings.push(
        target
          ? `${name} 的 script 是记忆根内的绝对路径：${entry.script}。记忆根搬到 ${target} 后这条会悬空（本版会按 basename 在 <新根>/tools/ 下兜底找回，但不保证找得到）；${advice}`
          : `${name} 的 script 是记忆根内的绝对路径：${entry.script}。记忆根一搬家（旧目录改名）这条就会悬空；${advice}`,
      )
    }
  }
  base.relative = relative
  base.absoluteInside = absoluteInside
  base.warnings = warnings
  base.ok = warnings.length === 0
  return base
}

/** 清单工具的输出归一（与 buildToolDef 的 output.schema 一一对应）。 */
export function shapeManifestOutput(result = {}, name = '') {
  return {
    ok: result.ok === true,
    status: String(result.status ?? 'error'),
    taskId: String(result.taskId ?? ''),
    tool: String(result.tool ?? name),
    hint: String(result.hint ?? ''),
    error: String(result.error ?? ''),
  }
}

/**
 * sync 模式的输出归一（与 buildToolDef 里 sync 分支的 output.schema 一一对应，坑 #78 同款纪律：
 * 字段一个不少、每字段单类型、不出现 schema 之外的键）。
 * 与 async 的 shapeManifestOutput 区别：sync 结果**就是本轮工具结果**，没有 taskId / hint，
 * 改成携带正文 `text`（composeReport 的输出，成功/失败/超时都说清）。
 * @returns {{ok: boolean, status: string, text: string, tool: string}}
 */
export function shapeManifestSyncOutput(result = {}, name = '') {
  const report = result.report && typeof result.report === 'object' ? result.report : {}
  const status = String(report.status ?? 'error')
  return {
    ok: status === 'success',
    status,
    text: String(report.text ?? ''),
    tool: String(result.tool ?? name),
  }
}

/**
 * 清单工具的执行壳，按 tool.mode 分流：
 *   · async（默认）= **立刻返回 taskId**，脚本在后台跑，跑完 followup 推回会话；
 *   · sync         = 阻塞等脚本跑完，结果**直接 return 当本轮工具结果**（不 followup、不以用户身份推消息）。
 * 预检（脚本还在不在 / capabilities 的两条 enforce）对两种模式一视同仁，坏了就地同步报错，
 * 不白起一个后台任务、也不白跑一次同步脚本。
 *
 * 1.6.1 起预检追加 capabilities 的两个 enforce 落点（实况见模块头注释，这里只摘要）：
 *   · process:false → 同步拒绝（现壳唯一执行路径就是 spawn，没有不起进程的执行模式）；
 *   · paths 声明 → 把条目自带的 cwd / env 绝对路径对白名单核一遍，越界同步拒绝；
 *     脚本运行期的读写壳层拦不住，声明值经 AIYAYI_TOOLBOX_CAPABILITIES 透传（声明+透传级）。
 */
export async function executeManifestTool(tool, args, { exec, cfg, warn } = {}) {
  // 预检失败统一出口：形状必须与**该工具自己注册时的 output.schema** 一致——
  // sync 工具是 {ok,status,text,tool}，async 工具是 {ok,status,taskId,tool,hint,error}。
  // 2026-12-21 修：原先预检失败一律走 shapeManifestOutput（async 形状），sync 工具一预检失败
  // 就被宿主判 "missing required property value.text" + taskId/hint/error 越界，调用方只看到
  // 一句校验错误、看不到真实原因（如 env 路径越界）。
  const preflightFail = (reason) => (tool.mode === 'sync'
    ? shapeManifestSyncOutput({ report: { status: 'error', text: `${tool.name || '清单工具'} 预检未通过：${reason}`, error: reason } }, tool.name)
    : shapeManifestOutput({ ok: false, status: 'error', tool: tool.name, error: reason }, tool.name))
  const info = inspectScript(tool.script)
  if (!info.exists || !info.isFile) {
    return preflightFail(`脚本不存在或不是普通文件：${tool.script}（改好脚本后调 toolbox_reload 重载清单）`)
  }
  // 1.6.1 enforce ①：process:false → fail-close。现壳跑脚本必经 spawn，没有别的执行模式，
  // 所以这条声明在本架构下的唯一诚实做法就是"调用即拒绝"，而不是装作能跑。
  if (tool.capabilities?.process === false) {
    return preflightFail(`capabilities.process=false：执行壳只能以 spawn 子进程的方式运行清单脚本，当前架构下该工具不可执行（fail-close 拒绝；确需运行请声明 process:true）`)
  }
  // 1.6.1 enforce ②：paths 声明 → 调用前核条目自带的 cwd / env 绝对路径（越界不起进程）。
  const pathsIssue = checkDeclaredPaths(tool)
  if (pathsIssue) {
    return preflightFail(pathsIssue)
  }
  // 2026-12-20 enforce ③：requires 依赖预检（bag 禁摸索补丁）——声明了 requires 的条目
  // 在 spawn 之前逐项核环境/路径现状，缺件就地返回 env-missing 结构化错误（含修法提示），
  // 不启动工具进程。调用方拿到的是可上报的事实，不是一次注定失败的摸索。
  const requiresIssue = checkRequires(tool, { root: String(cfg?.__root ?? '') })
  if (requiresIssue) {
    return preflightFail(requiresIssue)
  }
  const callArgs = args && typeof args === 'object' ? args : {}
  const manifestPath = String(cfg?.__manifestPath ?? '')
  const root = String(cfg?.__root ?? '')

  // ── sync 模式：阻塞等脚本跑完，结果**直接作为本轮工具结果返回** ──
  // 不起后台任务、不调 deliverToSession、不 followup——会话里不会出现以用户身份推的消息。
  // 走 runToolScript 的老路子（spawn 子进程、收集 stdout/stderr、超时杀进程树、退出码非 0 视为失败），
  // 再用 composeReport 做成与 async 同款的正文（成功/失败/超时都说清），但**就地 return 不投递**。
  // 返回 Promise：宿主 `await tool.execute(...)`（坑 #79，toolkit_cmd 同款），阻塞只占用本轮工具调用。
  if (tool.mode === 'sync') {
    try {
      const result = await runToolScript({ tool, callArgs, root, manifestPath, cfg })
      const report = composeReport({ tool, result })
      return shapeManifestSyncOutput({ report }, tool.name)
    } catch (error) {
      // runToolScript / composeReport 自己不该抛；真抛了也如实说，不静默吞掉。
      return shapeManifestSyncOutput({
        report: { status: 'error', text: '', error: `同步执行异常：${error?.message ?? error}` },
      }, tool.name)
    }
  }

  // ── async 模式（默认，行为与 1.6.1 及之前完全一致）：立刻返回 taskId，后台跑完 followup 推回 ──
  let handle
  try {
    handle = startDetachedTask({
      exec,
      kind: tool.name,
      label: tool.name,
      warn,
      hint: `已开始执行 ${tool.name}，结果会作为消息推回会话`,
      header: `【${tool.name} 失败】`,
      run: async () => {
        const result = await runToolScript({ tool, callArgs, root, manifestPath, cfg })
        return composeReport({ tool, result })
      },
    })
  } catch (error) {
    // startDetachedTask 自己不该抛；真抛了也如实说，不能装成"已启动"。
    return shapeManifestOutput({
      ok: false,
      status: 'error',
      tool: tool.name,
      error: `后台任务启动失败：${error?.message ?? error}`,
    }, tool.name)
  }
  return shapeManifestOutput({
    ok: true,
    status: 'started',
    taskId: handle.taskId,
    tool: tool.name,
    hint: handle.hint,
    error: '',
  }, tool.name)
}

/**
 * 造一个清单管理器：负责"读清单 → 校验 → 注册/反注册"，并收集要报回会话的问题。
 *
 * @param {object} options
 * @param {(name: string, def: object, impl: Function, source?: string) => any} options.addTool
 * @param {(name: string) => boolean} options.removeTool
 * @param {(name: string) => any} [options.registerOwnTool] 登记到 restrict 白名单（超集）
 * @param {object} [options.cfg] 插件配置
 * @param {boolean} [options.lazyMode] 2026-12-25 lazy 工具箱：true=读清单收问题但**不逐条注册**
 *   （条目在调用时按 mtime 缓存索引现取，见 lib/toolkit-lazy.js；expanded 默认 false 行为零变化）。
 * @param {(msg: string) => void} [options.warn]
 * @param {object} [options.env]
 */
export function createManifestManager({ addTool, removeTool, registerOwnTool, cfg = {}, lazyMode = false, warn, env = process.env } = {}) {
  /** name → { entry }（只记清单注册出来的，重载时按它反注册）。 */
  const registered = new Map()
  /** 待报回会话的问题（pre-step 注入后清空）。 */
  let pending = []
  /** 上一次加载的报告（toolbox_list 用）。 */
  let lastReport = null

  const pushIssue = (text) => {
    const line = String(text ?? '').trim()
    if (!line) return
    pending.push(line)
    try {
      warn?.(`aiyayi-toolkit: 工具清单：${line}`)
    } catch {
      /* logger 缺了就算了 */
    }
  }

  const unregisterAll = () => {
    const removed = []
    for (const name of [...registered.keys()]) {
      try {
        if (removeTool?.(name)) removed.push(name)
      } catch (error) {
        pushIssue(`反注册 ${name} 失败：${error?.message ?? error}`)
      }
      registered.delete(name)
    }
    return removed
  }

  /**
   * 读清单 → 注册 enabled 的条目。返回报告：
   * `{ ok, exists, path, root, registered: string[], skipped: string[], problems: string[], fatal }`
   */
  const load = () => {
    const manifest = loadManifest({ env, path: resolveManifestPathCfg(cfg) })
    const report = {
      ok: manifest.ok === true && !manifest.fatal,
      exists: manifest.exists === true,
      path: String(manifest.path ?? ''),
      root: String(manifest.root ?? ''),
      registered: [],
      skipped: [],
      problems: [],
      fatal: String(manifest.fatal ?? ''),
    }
    // 清单文件不存在 = 正常情况（用户没配），只记日志。
    if (!manifest.exists) {
      if (manifest.fatal) pushIssue(manifest.fatal)
      lastReport = report
      return report
    }
    if (manifest.fatal) {
      // JSON 语法错误 / 顶层结构错：**必须报回会话**，不能静默。
      pushIssue(manifest.fatal)
      report.problems.push(manifest.fatal)
      lastReport = report
      return report
    }
    for (const warning of manifest.warnings ?? []) pushIssue(warning)
    for (const problem of manifest.problems ?? []) {
      pushIssue(`跳过 ${problem.name}：${problem.reason}`)
      report.problems.push(`${problem.name}：${problem.reason}`)
    }
    for (const entry of manifest.entries ?? []) {
      if (entry.problems.length > 0) {
        report.skipped.push(entry.name || `tools[${entry.index}]`)
        continue
      }
      if (!entry.enabled) {
        report.skipped.push(`${entry.name}（enabled:false）`)
        continue
      }
      // 2026-12-25 lazy 工具箱：清单条目不展开注册（问题收集照旧），调用按 mtime 缓存现取。
      if (lazyMode) {
        report.skipped.push(`${entry.name}（lazy 模式：不展开注册，用 toolbox_search/toolbox_call 调用）`)
        continue
      }
      try {
        const def = buildToolDef(entry)
        // 记忆根与清单路径透传给脚本（脚本自己决定用不用；mem_sync 用它定位记忆仓库）。
        const runCfg = { ...cfg, __root: String(manifest.root ?? ''), __manifestPath: String(manifest.path ?? '') }
        addTool(entry.name, def, (args, exec) => executeManifestTool(entry, args, { exec, cfg: runCfg, warn }), 'manifest')
        registered.set(entry.name, { entry })
        try {
          registerOwnTool?.(entry.name)
        } catch {
          /* 白名单登记失败只影响 restrict，不影响工具本身 */
        }
        report.registered.push(entry.name)
      } catch (error) {
        const reason = `注册 ${entry.name} 失败：${error?.message ?? error}`
        pushIssue(reason)
        report.problems.push(reason)
      }
    }
    lastReport = report
    return report
  }

  /** 重读清单：先注销全部旧清单工具，再重新注册。 */
  const reload = () => {
    const removed = unregisterAll()
    const report = load()
    return { ...report, removed }
  }

  /**
   * 1.6.1：从清单文件里移除一条条目并立即触发 reload（toolbox_remove 的实现，行为对齐 reload）。
   * 流程：定位清单文件 → 解析校验 → 找 name 匹配的条目 → 原子改写文件 → reload。
   * 任何一步失败都**不改文件、不 reload**（半死状态比拒绝更糟）；只删清单条目，不删脚本文件。
   * @param {string} rawName 要移除的条目 name（工具名）
   * @returns {{ok, exists, path, entry, removed, registered, skipped, problems, hint, error}}
   */
  const removeEntry = (rawName) => {
    const target = String(rawName ?? '').trim()
    const base = { entry: target, removed: [], registered: [], skipped: [], problems: [], hint: '', error: '' }
    if (!target) {
      return { ...base, ok: false, exists: false, path: '', error: '缺 name 参数：要移除哪个清单条目？（先 toolbox_list 看现有条目）' }
    }
    const manifest = loadManifest({ env, path: resolveManifestPathCfg(cfg) })
    if (!manifest.exists) {
      return {
        ...base, ok: false, exists: false, path: String(manifest.path ?? ''),
        error: `清单不存在：${manifest.path || '（记忆根未解析）'}（没有可移除的条目）`,
      }
    }
    const path = String(manifest.path ?? '')
    if (manifest.fatal) {
      return { ...base, ok: false, exists: true, path, error: manifest.fatal, problems: [manifest.fatal] }
    }
    // loadManifest 已验过一轮，这里再读原文自己 parse：改文件要拿着**原始对象**改（保住其它顶层键）。
    let parsed
    try {
      parsed = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''))
    } catch (error) {
      const reason = `清单读取/解析失败（未改文件）：${error?.message ?? error}`
      return { ...base, ok: false, exists: true, path, error: reason, problems: [reason] }
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.tools)) {
      const reason = '清单顶层结构不合法（需要 {"version":1,"tools":[…]}），未改文件；用 toolbox_list 看详情'
      return { ...base, ok: false, exists: true, path, error: reason, problems: [reason] }
    }
    const names = parsed.tools.map((item) => String(item?.name ?? '').trim()).filter(Boolean)
    const index = parsed.tools.findIndex(
      (item) => item && typeof item === 'object' && !Array.isArray(item) && String(item?.name ?? '').trim() === target,
    )
    if (index < 0) {
      const reason = `清单里没有名为 ${JSON.stringify(target)} 的条目${names.length > 0 ? `（现有：${names.join('、')}）` : '（tools 为空）'}`
      return { ...base, ok: false, exists: true, path, error: reason, problems: [reason] }
    }
    parsed.tools.splice(index, 1)
    // 原子写（同 toolkit_write 的做法：临时文件 + 同目录 rename），写坏清单的代价太高。
    const tmp = join(dirname(path), `${MANIFEST_NAME}.tmp-${process.pid}-${Date.now()}`)
    try {
      writeFileSync(tmp, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8')
      renameSync(tmp, path)
    } catch (error) {
      try {
        rmSync(tmp, { force: true })
      } catch {
        /* tmp 清不掉就算了，错误照报 */
      }
      const reason = `清单写回失败（未生效）：${error?.message ?? error}`
      return { ...base, ok: false, exists: true, path, error: reason, problems: [reason] }
    }
    // 文件已改，重载生效（与 toolbox_reload 同一条路径：注销旧 → 按当前文件重新注册）。
    const report = reload()
    return {
      ok: !report.fatal && report.problems.length === 0,
      exists: true,
      path: String(report.path ?? path),
      entry: target,
      removed: report.removed,
      registered: report.registered,
      skipped: report.skipped,
      problems: report.problems,
      hint: `已从清单移除 ${target}（剩 ${parsed.tools.length} 条），并已重载：注册 ${report.registered.length} 个、注销 ${report.removed.length} 个${report.problems.length > 0 ? `，${report.problems.length} 条有问题` : ''}`,
      error: String(report.fatal ?? ''),
    }
  }

  /**
   * 2026-12-20 百宝袋"禁摸索、留配置"：受限清单配置（toolbox_configure 的实现）。
   * 只允许改**现有条目**的以下字段：
   *   · enabled（布尔）——启停；
   *   · description（非空字符串）——备注/说明；
   *   · timeoutMs（正数，按现行规则夹取）；
   *   · mode（'async' | 'sync'）；
   *   · env（对象，键值标量；整体替换该条目的 env）——这是给"补 PATH 前缀 / 补凭据键"
   *     的正道出口：调用方把依赖修进清单，而不是现场垫环境变量绕路；
   *   · requires（数组，整体替换）——依赖预检声明（结构非法整次拒绝）；
   *   · capabilities（对象，整体替换）——能力声明（结构非法整次拒绝）。
   * 拒收：新建条目（name 不存在即拒）、script / args / params / cwd / name 字段改动
   * （防把任意命令从清单后门放回来）。任何一步失败都不改文件、不 reload。
   * @param {string} rawName 条目 name（必须已存在）
   * @param {object} rawSet 要改的字段（至少一项合法字段）
   * @returns {{ok, exists, path, entry, changed: string[], applied, reload: {removed, registered, skipped}, problems, hint, error}}
   */
  const configureEntry = (rawName, rawSetRaw) => {
    const target = String(rawName ?? '').trim()
    const base = { entry: target, changed: [], applied: null, reload: null, removed: [], registered: [], skipped: [], problems: [], hint: '', error: '' }
    if (!target) {
      return { ...base, ok: false, exists: false, path: '', error: '缺 name 参数：要配置哪个清单条目？（先 toolbox_list 看现有条目）' }
    }
    // 工具层 set 是 JSON 对象文本（string），这里统一解析成对象。
    let rawSet = rawSetRaw
    if (typeof rawSetRaw === 'string') {
      try {
        rawSet = JSON.parse(rawSetRaw)
      } catch (error) {
        return { ...base, ok: false, exists: false, path: '', error: `set 参数必须是可解析的 JSON 对象文本（解析失败：${error?.message ?? error}）` }
      }
    }
    if (!rawSet || typeof rawSet !== 'object' || Array.isArray(rawSet)) {
      return { ...base, ok: false, exists: false, path: '', error: '缺 set 参数：要改什么？只允许 enabled / description / timeoutMs / mode / env / requires / capabilities' }
    }
    const CONFIGURABLE = ['enabled', 'description', 'timeoutMs', 'mode', 'env', 'requires', 'capabilities']
    const unknown = Object.keys(rawSet).filter((key) => !CONFIGURABLE.includes(key))
    if (unknown.length > 0) {
      return {
        ...base, ok: false, exists: false, path: '',
        error: `set 里有不允许改的字段：${unknown.join('、')}（只允许 ${CONFIGURABLE.join(' / ')}；script / params / args / cwd / name 与新建条目一律拒收）`,
        problems: [`不允许的字段：${unknown.join('、')}`],
      }
    }
    if (Object.keys(rawSet).length === 0) {
      return { ...base, ok: false, exists: false, path: '', error: 'set 是空的：至少要改一个字段' }
    }

    const manifest = loadManifest({ env, path: resolveManifestPathCfg(cfg) })
    const path = String(manifest.path ?? '')
    if (!manifest.exists) {
      return { ...base, ok: false, exists: false, path, error: `清单不存在：${path || '（记忆根未解析）'}（没有可配置的条目）` }
    }
    if (manifest.fatal) {
      return { ...base, ok: false, exists: true, path, error: manifest.fatal, problems: [manifest.fatal] }
    }
    // 拿原始对象改（保住其它顶层键，与 removeEntry 同一条纪律）。
    let parsed
    try {
      parsed = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''))
    } catch (error) {
      const reason = `清单读取/解析失败（未改文件）：${error?.message ?? error}`
      return { ...base, ok: false, exists: true, path, error: reason, problems: [reason] }
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Array.isArray(parsed.tools)) {
      const reason = '清单顶层结构不合法（需要 {"version":1,"tools":[…]}），未改文件；用 toolbox_list 看详情'
      return { ...base, ok: false, exists: true, path, error: reason, problems: [reason] }
    }
    const names = parsed.tools.map((item) => String(item?.name ?? '').trim()).filter(Boolean)
    const entry = parsed.tools.find(
      (item) => item && typeof item === 'object' && !Array.isArray(item) && String(item?.name ?? '').trim() === target,
    )
    if (!entry) {
      const reason = `清单里没有名为 ${JSON.stringify(target)} 的条目（现有：${names.join('、') || 'tools 为空'}）——**新建条目不在本工具的能力范围内**，请联系派单方/主人处理`
      return { ...base, ok: false, exists: true, path, error: reason, problems: [reason] }
    }

    // 字段级校验：任何一项不合法 → 整次拒绝（不部分应用）。
    const problems = []
    const applied = {}
    if (rawSet.enabled !== undefined) {
      if (typeof rawSet.enabled !== 'boolean') problems.push(`enabled 必须是布尔值，收到 ${JSON.stringify(rawSet.enabled)}`)
      else applied.enabled = rawSet.enabled
    }
    if (rawSet.description !== undefined) {
      if (typeof rawSet.description !== 'string' || rawSet.description.trim() === '') problems.push(`description 必须是非空字符串`)
      else applied.description = rawSet.description.trim()
    }
    if (rawSet.timeoutMs !== undefined) {
      const value = Number(rawSet.timeoutMs)
      if (!Number.isFinite(value) || value <= 0) problems.push(`timeoutMs 必须是正数，收到 ${JSON.stringify(rawSet.timeoutMs)}`)
      else applied.timeoutMs = Math.min(Math.max(Math.floor(value), MIN_TIMEOUT_MS), MAX_TIMEOUT_MS)
    }
    if (rawSet.mode !== undefined) {
      const mode = String(rawSet.mode ?? '').trim().toLowerCase()
      if (mode !== 'async' && mode !== 'sync') problems.push(`mode 只接受 "async" / "sync"，收到 ${JSON.stringify(rawSet.mode)}`)
      else applied.mode = mode
    }
    if (rawSet.env !== undefined) {
      if (!rawSet.env || typeof rawSet.env !== 'object' || Array.isArray(rawSet.env)) {
        problems.push('env 必须是对象（键值都是标量）')
      } else {
        const clean = {}
        for (const [key, value] of Object.entries(rawSet.env)) {
          if (typeof value === 'object' && value !== null) {
            problems.push(`env.${key} 只接受标量`)
            continue
          }
          clean[key] = String(value)
        }
        if (!problems.some((p) => p.startsWith('env.'))) applied.env = clean
      }
    }
    if (rawSet.requires !== undefined) {
      const req = buildRequires(rawSet.requires, { label: `set(${target})` })
      if (!req.ok) problems.push(...req.problems)
      else applied.requires = req.requires
    }
    if (rawSet.capabilities !== undefined) {
      const caps = buildCapabilities(rawSet.capabilities, { label: `set(${target})`, env })
      if (!caps.ok) problems.push(...caps.problems)
      else applied.caps = caps.caps
    }
    if (problems.length > 0) {
      return {
        ...base, ok: false, exists: true, path,
        error: `set 校验失败（未改文件，不部分应用）：${problems.join('；')}`,
        problems,
      }
    }

    // 应用到原始条目（保留未知键；capabilities 是归一后的结构直接落）。
    const changed = []
    if ('enabled' in applied) { entry.enabled = applied.enabled; changed.push('enabled') }
    if ('description' in applied) { entry.description = applied.description; changed.push('description') }
    if ('timeoutMs' in applied) { entry.timeoutMs = applied.timeoutMs; changed.push('timeoutMs') }
    if ('mode' in applied) { entry.mode = applied.mode; changed.push('mode') }
    if ('env' in applied) { entry.env = applied.env; changed.push('env') }
    if ('requires' in applied) {
      // 归一后落盘：整数组替换；空数组 = 撤销预检声明。
      if (applied.requires.length > 0) entry.requires = applied.requires
      else delete entry.requires
      changed.push('requires')
    }
    if ('caps' in applied) {
      // capabilities 声明语义：null（结构上 caps=null 但调用方传了 undefined 时不会进来）。
      // buildCapabilities 未声明 → ok 且 caps=null，但这里只有显式传了才应用；
      // 显式传 null/空对象不是合法声明，照 buildCapabilities 的归一结果落。
      entry.capabilities = applied.caps ?? undefined
      if (entry.capabilities === undefined) delete entry.capabilities
      changed.push('capabilities')
    }

    // 原子写 + reload（与 removeEntry 同一条链）。
    const tmp = join(dirname(path), `${MANIFEST_NAME}.tmp-${process.pid}-${Date.now()}`)
    try {
      writeFileSync(tmp, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8')
      renameSync(tmp, path)
    } catch (error) {
      try {
        rmSync(tmp, { force: true })
      } catch {
        /* tmp 清不掉就算了，错误照报 */
      }
      const reason = `清单写回失败（未生效）：${error?.message ?? error}`
      return { ...base, ok: false, exists: true, path, error: reason, problems: [reason] }
    }
    const report = reload()
    return {
      ok: !report.fatal && report.problems.length === 0,
      exists: true,
      path: String(report.path ?? path),
      entry: target,
      changed,
      applied,
      reload: { removed: report.removed, registered: report.registered, skipped: report.skipped },
      removed: report.removed,
      registered: report.registered,
      skipped: report.skipped,
      problems: report.problems,
      hint: `已配置 ${target}（改了 ${changed.join('、')}）并已重载：注册 ${report.registered.length} 个、注销 ${report.removed.length} 个${report.problems.length > 0 ? `，${report.problems.length} 条有问题` : ''}`,
      error: String(report.fatal ?? ''),
    }
  }

  /** 巡检：清单里每条工具的状态（不注册、不改状态；toolbox_list 用）。 */
  const inspect = () => {
    const manifest = loadManifest({ env, path: resolveManifestPathCfg(cfg) })
    const rows = (manifest.entries ?? []).map((entry) => ({
      name: entry.name || `tools[${entry.index}]`,
      enabled: entry.enabled === true,
      mode: entry.mode,
      script: entry.script,
      scriptExists: entry.scriptExists === true,
      scriptSource: entry.scriptSource === 'relocated' ? 'relocated' : entry.scriptSource === 'relative' ? 'relative' : 'absolute',
      registered: registered.has(entry.name),
      timeoutMs: entry.timeoutMs,
      // 1.6.1：capabilities 标位——false = 未声明（沿用全量能力），让未声明的工具显形。
      capabilities: entry.capabilitiesDeclared === true,
      // 2026-12-20：requires 依赖预检声明——false = 未声明（不预检），让声明显形。
      requires: (entry.requires?.length ?? 0) > 0,
      reason: entry.problems.join('；'),
    }))
    return {
      ok: manifest.ok === true && !manifest.fatal,
      exists: manifest.exists === true,
      path: String(manifest.path ?? ''),
      root: String(manifest.root ?? ''),
      fatal: String(manifest.fatal ?? ''),
      tools: rows,
      problems: (manifest.problems ?? []).map((item) => `${item.name}：${item.reason}`),
    }
  }

  return {
    load,
    reload,
    removeEntry,
    configureEntry,
    inspect,
    unregisterAll,
    registeredNames: () => [...registered.keys()],
    /** 取走待报回会话的问题（pre-step 注入用；取过就清空，不重复刷屏）。 */
    takePendingIssues: () => {
      const items = pending
      pending = []
      return items
    },
    pendingCount: () => pending.length,
    lastReport: () => lastReport,
  }
}

/* ------------------------------------------------------------------ *
 * 四、管理工具（同步，只读清单/内存 + toolbox_remove 改清单文件，都很快）
 * ------------------------------------------------------------------ */

/** toolbox_list 输出归一（与 TOOLBOX_LIST_SCHEMA.output.schema 一一对应）。 */
export function shapeToolboxList(result = {}) {
  const tools = Array.isArray(result.tools) ? result.tools : []
  return {
    ok: result.ok === true,
    exists: result.exists === true,
    path: String(result.path ?? ''),
    root: String(result.root ?? ''),
    error: String(result.error ?? ''),
    tools: tools.map((row) => ({
      name: String(row?.name ?? ''),
      enabled: row?.enabled === true,
      mode: String(row?.mode ?? ''),
      script: String(row?.script ?? ''),
      scriptExists: row?.scriptExists === true,
      scriptSource: String(row?.scriptSource ?? 'absolute'),
      registered: row?.registered === true,
      timeoutMs: Number.isInteger(row?.timeoutMs) ? row.timeoutMs : 0,
      capabilities: row?.capabilities === true,
      // 2026-12-20：requires 标位透传（inspect 产 boolean；true=声明了依赖预检）。
      // 注意：可选字段——required 数组里没有它（1.34.4 修：真机值校验 34 条全炸
      // missing required "requires"，清单条目无 requires 是常态不是病）。
      requires: row?.requires === true,
      reason: String(row?.reason ?? ''),
    })),
    problems: (Array.isArray(result.problems) ? result.problems : []).map((item) => String(item ?? '')),
    // 1.23.0（B 案）：盘上待重投的异步回执痕迹数（<记忆根>/async-pending/*.json）。
    pendingReceipts: Number.isInteger(result.pendingReceipts) && result.pendingReceipts >= 0 ? result.pendingReceipts : 0,
  }
}

export const TOOLBOX_LIST_SCHEMA = {
  name: 'toolbox_list',
  description:
    '列出本机工具清单（<记忆根>/toolbox.json）里的每个工具：name / enabled / mode / script / 脚本是否存在 / 是否已注册 / timeoutMs / 不注册的原因。'
    + '同步只读，几毫秒返回。清单本身不存在时 exists:false（正常，说明这台机器没配额外工具）；清单 JSON 写坏时 error 里有行列位置。'
    + '改了清单文件后用 toolbox_reload 让它生效（本工具只做巡检，不改状态）。',
  parameters: { type: 'object', additionalProperties: false, properties: {}, required: [] },
  output: {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ok: { type: 'boolean', description: '清单本身是否能读能解析（条目个别有问题时仍为 true，明细看 problems）。' },
        exists: { type: 'boolean', description: '清单文件是否存在。' },
        path: { type: 'string', description: '清单绝对路径；记忆根未解析时为空字符串。' },
        root: { type: 'string', description: '当前记忆根（清单所在目录）。' },
        error: { type: 'string', description: '清单级错误（JSON 语法错误 / 顶层结构错）原文；正常时为空字符串。' },
        tools: {
          type: 'array',
          description: '清单里的每条工具（含 enabled:false 的）。',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              name: { type: 'string' },
              enabled: { type: 'boolean' },
              mode: { type: 'string', description: '"async"（默认，后台跑 + followup 推回）或 "sync"（阻塞等结果、直接当本轮工具结果返回）。' },
              script: { type: 'string', description: '解析后的脚本绝对路径（相对路径已按记忆根拼好）。' },
              scriptExists: { type: 'boolean', description: '脚本此刻是否存在于磁盘。' },
              scriptSource: { type: 'string', description: '脚本路径来自哪种写法：absolute=清单里写绝对路径（含 ~ / 变量展开）/ relative=清单里写相对路径、已按记忆根解析 / relocated=清单里写的旧绝对路径已失效、按 basename 在 <记忆根>/tools/ 下自动重定位。' },
              registered: { type: 'boolean', description: '是否已在本进程注册成工具。' },
              timeoutMs: { type: 'integer', description: '任务级超时（ms）。' },
              capabilities: { type: 'boolean', description: '是否声明了 capabilities（false=未声明，沿用全量能力；1.6.1 起让未声明的工具显形）。' },
              // 可选字段（不在 required 里）：无 requires 声明的条目是常态，required 会把 34 条正常清单全炸（1.34.4 修）。
              requires: { type: 'boolean', description: '是否声明了 requires 依赖预检（false=未声明，调用前不预检；2026-12-20 起让声明显形）。' },
              reason: { type: 'string', description: '这条不注册的原因（校验失败时非空）。' },
            },
            required: ['name', 'enabled', 'mode', 'script', 'scriptExists', 'scriptSource', 'registered', 'timeoutMs', 'capabilities', 'reason'],
          },
        },
        problems: { type: 'array', description: '清单级问题清单（name：原因）。', items: { type: 'string' } },
        pendingReceipts: { type: 'integer', description: '盘上待重投的异步回执失败痕迹数（<记忆根>/async-pending/*.json；0=无遗留）。大于 0 说明有后台任务结果没投进会话，会在下次对话的第一个步骤自动补投。' },
      },
      required: ['ok', 'exists', 'path', 'root', 'error', 'tools', 'problems', 'pendingReceipts'],
    },
    render: (_args, value) => {
      const lines = [`清单：${value.path || '（记忆根未解析）'}${value.exists ? '' : '（不存在，未配置额外工具）'}`]
      if (value.error) lines.push(`✗ ${value.error}`)
      if (value.pendingReceipts > 0) lines.push(`⚠ 待补投的异步回执痕迹：${value.pendingReceipts} 条（<记忆根>/async-pending/，下次对话自动补投）`)
      for (const row of value.tools) {
        const mark = row.registered ? '✓ 已注册' : row.enabled ? '· 未注册' : '· 关闭'
        const capsMark = row.capabilities ? '' : '（未声明 capabilities=全量能力）'
        const sourceMark = row.scriptSource === 'relocated' ? '（已按记忆根重定位；建议改成相对路径）' : row.scriptSource === 'relative' ? '（相对记忆根）' : ''
        lines.push(`  ${mark}  ${row.name}  [${row.mode}]  脚本${row.scriptExists ? '存在' : '缺失'}：${row.script}${sourceMark}${capsMark}`)
        if (row.reason) lines.push(`      原因：${row.reason}`)
      }
      if (value.problems.length > 0) lines.push(...value.problems.map((item) => `  ! ${item}`))
      return TEXT_BLOCK(lines.join('\n'))
    },
  },
}

/** toolbox_reload 输出归一（与 TOOLBOX_RELOAD_SCHEMA.output.schema 一一对应）。 */
export function shapeToolboxReload(result = {}) {
  const strList = (value) => (Array.isArray(value) ? value : []).map((item) => String(item ?? ''))
  return {
    ok: result.ok === true,
    exists: result.exists === true,
    path: String(result.path ?? ''),
    removed: strList(result.removed),
    registered: strList(result.registered),
    skipped: strList(result.skipped),
    problems: strList(result.problems),
    hint: String(result.hint ?? ''),
    error: String(result.error ?? ''),
  }
}

export const TOOLBOX_RELOAD_SCHEMA = {
  name: 'toolbox_reload',
  description:
    '重读本机工具清单（<记忆根>/toolbox.json）：注销全部旧的清单工具、按当前文件重新注册 enabled:true 的条目。'
    + '同步，几毫秒返回（只读文件 + 改工具目录，不跑任何脚本）。改了清单或脚本后调它生效；'
    + '返回 removed / registered / skipped 明细，校验失败与脚本缺失会明确列在 problems 里（不会静默跳过）。',
  parameters: { type: 'object', additionalProperties: false, properties: {}, required: [] },
  output: {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ok: { type: 'boolean', description: '清单是否成功加载（条目级失败时为 false 但其余条目照常注册，看 problems）。' },
        exists: { type: 'boolean', description: '清单文件是否存在。' },
        path: { type: 'string', description: '清单绝对路径。' },
        removed: { type: 'array', description: '本次被反注册的旧清单工具名。', items: { type: 'string' } },
        registered: { type: 'array', description: '本次新注册成功的工具名。', items: { type: 'string' } },
        skipped: { type: 'array', description: '未注册的条目（enabled:false 或校验失败）。', items: { type: 'string' } },
        problems: { type: 'array', description: '校验失败/注册失败明细（工具名：原因）。', items: { type: 'string' } },
        hint: { type: 'string', description: '一句话结论。' },
        error: { type: 'string', description: '清单级错误（JSON 语法错误等）；正常时为空字符串。' },
      },
      required: ['ok', 'exists', 'path', 'removed', 'registered', 'skipped', 'problems', 'hint', 'error'],
    },
    render: (_args, value) => {
      const lines = [value.hint || `清单：${value.path}`]
      if (value.removed.length > 0) lines.push(`  注销：${value.removed.join('、')}`)
      if (value.registered.length > 0) lines.push(`  注册：${value.registered.join('、')}`)
      if (value.skipped.length > 0) lines.push(`  跳过：${value.skipped.join('、')}`)
      if (value.problems.length > 0) lines.push(...value.problems.map((item) => `  ! ${item}`))
      return TEXT_BLOCK(lines.join('\n'))
    },
  },
}

/** toolbox_remove 输出归一（与 TOOLBOX_REMOVE_SCHEMA.output.schema 一一对应）。 */
export function shapeToolboxRemove(result = {}) {
  const strList = (value) => (Array.isArray(value) ? value : []).map((item) => String(item ?? ''))
  return {
    ok: result.ok === true,
    exists: result.exists === true,
    path: String(result.path ?? ''),
    entry: String(result.entry ?? ''),
    removed: strList(result.removed),
    registered: strList(result.registered),
    skipped: strList(result.skipped),
    problems: strList(result.problems),
    hint: String(result.hint ?? ''),
    error: String(result.error ?? ''),
  }
}

export const TOOLBOX_REMOVE_SCHEMA = {
  name: 'toolbox_remove',
  description:
    '从本机工具清单（<记忆根>/toolbox.json）里移除指定 name 的条目，并立即重载生效（改文件后走与 toolbox_reload 相同的重载：注销旧清单工具、按当前文件重新注册 enabled:true 的条目）。'
    + '同步，几毫秒返回（不跑任何脚本）。清单不存在 / JSON 坏掉 / 条目名对不上时**一律不改文件**并明确报错；'
    + '成功返回 entry（被移除的名字）与 removed / registered / skipped / problems 明细。'
    + '注意：只删清单条目，不删脚本文件本身；只想临时停用可改 enabled:false 再 toolbox_reload。',
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      name: { type: 'string', description: '要移除的清单条目 name（工具名，形如 mem_sync；不确定就先 toolbox_list）。' },
    },
    required: ['name'],
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ok: { type: 'boolean', description: '移除并重载是否全部成功（条目级失败时为 false，明细看 problems；失败时文件未被改动）。' },
        exists: { type: 'boolean', description: '清单文件是否存在。' },
        path: { type: 'string', description: '清单绝对路径；记忆根未解析时为空字符串。' },
        entry: { type: 'string', description: '本次要移除的条目名（原样带回参数；失败时也带回以便排查）。' },
        removed: { type: 'array', description: '重载时被反注册的旧清单工具名。', items: { type: 'string' } },
        registered: { type: 'array', description: '重载后注册成功的工具名。', items: { type: 'string' } },
        skipped: { type: 'array', description: '重载时未注册的条目（enabled:false 或校验失败）。', items: { type: 'string' } },
        problems: { type: 'array', description: '移除失败/校验失败明细。', items: { type: 'string' } },
        hint: { type: 'string', description: '一句话结论。' },
        error: { type: 'string', description: '失败原因（清单不存在 / JSON 坏 / 名字对不上 / 写回失败）；成功时为空字符串。' },
      },
      required: ['ok', 'exists', 'path', 'entry', 'removed', 'registered', 'skipped', 'problems', 'hint', 'error'],
    },
    render: (_args, value) => {
      if (!value.ok) return TEXT_BLOCK(`toolbox_remove 未移除 ${value.entry || '（缺 name）'}：${value.error}`)
      const lines = [value.hint || `已从清单移除 ${value.entry}：${value.path}`]
      if (value.removed.length > 0) lines.push(`  注销：${value.removed.join('、')}`)
      if (value.registered.length > 0) lines.push(`  注册：${value.registered.join('、')}`)
      if (value.skipped.length > 0) lines.push(`  跳过：${value.skipped.join('、')}`)
      if (value.problems.length > 0) lines.push(...value.problems.map((item) => `  ! ${item}`))
      return TEXT_BLOCK(lines.join('\n'))
    },
  },
}

/** toolbox_configure 输出归一（与 TOOLBOX_CONFIGURE_SCHEMA.output.schema 一一对应）。 */
/** 回执打码：env 里疑似凭据的键（token/secret/password/key 类）值不回显进会话。 */
const CONFIGURE_SENSITIVE_KEY_RE = /(token|secret|password|passwd|credential|bearer|passphrase|api[_-]?key|access[_-]?key|secret[_-]?key|private[_-]?key|[a-z0-9]+[_-]?key$)/i

function redactConfigureApplied(applied) {
  if (!applied || typeof applied !== 'object') return null
  const out = { ...applied }
  if (out.env && typeof out.env === 'object') {
    out.env = { ...out.env }
    for (const key of Object.keys(out.env)) {
      if (CONFIGURE_SENSITIVE_KEY_RE.test(key)) out.env[key] = '***（疑似凭据，已打码）'
    }
  }
  return out
}

export function shapeToolboxConfigure(result = {}) {
  const strList = (value) => (Array.isArray(value) ? value : []).map((item) => String(item ?? ''))
  return {
    ok: result.ok === true,
    exists: result.exists === true,
    path: String(result.path ?? ''),
    entry: String(result.entry ?? ''),
    changed: strList(result.changed),
    applied: redactConfigureApplied(result.applied && typeof result.applied === 'object' ? result.applied : null),
    reload: {
      removed: strList(result.reload?.removed ?? result.removed),
      registered: strList(result.reload?.registered ?? result.registered),
      skipped: strList(result.reload?.skipped ?? result.skipped),
    },
    problems: strList(result.problems),
    hint: String(result.hint ?? ''),
    error: String(result.error ?? ''),
  }
}

export const TOOLBOX_CONFIGURE_SCHEMA = {
  name: 'toolbox_configure',
  description:
    '受限清单配置：修改 <记忆根>/toolbox.json 里【现有条目】的配置字段并立即重载生效。'
    + '允许改：enabled（启停）/ description（备注）/ timeoutMs / mode（async|sync）/ env（脚本环境变量，整体替换）/ requires（依赖预检声明，整体替换）/ capabilities（能力声明，整体替换）。'
    + '拒收：新建条目（name 不存在即报错）、script / params / args / cwd / name 等结构性字段——这些改动请联系派单方。'
    + '典型用途：给某条工具补 env 前缀（如把 git 可执行目录补进 PATH）、补凭据环境变量、声明 requires 依赖预检——把依赖修进清单，而不是现场垫环境变量绕路。'
    + '同步，几毫秒返回（不跑任何脚本）；任何一步失败都不改文件、不重载。',
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      name: { type: 'string', description: '要配置的【现有】清单条目 name（工具名，形如 repo_sync；不确定就先 toolbox_list）。' },
      set: {
        type: 'string',
        description:
          '要改的字段与值，JSON 对象文本（如 {"env":{"PATH":"/data/local/tmp/git-exec/bin"},"requires":[{"path":"tools/mem_sync.js"}]}）。'
          + '键必须是 enabled/description/timeoutMs/mode/env/requires/capabilities 之一，至少一项；'
          + 'env/requires/capabilities 是整体替换不是合并（保留原值就先 toolbox_list 抄现值再带上）。',
      },
    },
    required: ['name', 'set'],
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ok: { type: 'boolean', description: '配置并重载是否全部成功（字段校验失败/条目不存在时为 false，明细看 problems；失败时文件未被改动）。' },
        exists: { type: 'boolean', description: '清单文件是否存在（条目名对不上时也返回 true——清单在，是条目没有）。' },
        path: { type: 'string', description: '清单绝对路径；记忆根未解析时为空字符串。' },
        entry: { type: 'string', description: '本次配置的条目名（原样带回参数）。' },
        changed: { type: 'array', description: '实际改动的字段名列表。', items: { type: 'string' } },
        // 1.34.4 修：applied 实际产出 = 字段值对象（成功）或 null（失败/校验不过），
        // 1.34.2 误写成 type:"string"——schema 静态 assert 过了，但运行时值校验
        // （dsh-tools validateJsonSchemaValue，L1793 每个成功结果都验）一调就炸。
        // 引擎不支持 type 数组（type:["object","null"] 被拒），用 exact-one oneOf。
        applied: {
          oneOf: [
            { type: 'object', description: '应用后的字段值 JSON（审计用）；凭据键值已打码。' },
            { type: 'null', description: '校验失败/无可应用值时为 null。' },
          ],
        },
        reload: {
          type: 'object',
          additionalProperties: false,
          properties: {
            removed: { type: 'array', description: '重载时被反注册的旧清单工具名。', items: { type: 'string' } },
            registered: { type: 'array', description: '重载后注册成功的工具名。', items: { type: 'string' } },
            skipped: { type: 'array', description: '重载时未注册的条目（enabled:false 或校验失败）。', items: { type: 'string' } },
          },
          required: ['removed', 'registered', 'skipped'],
        },
        problems: { type: 'array', description: '校验失败/重载问题明细。', items: { type: 'string' } },
        hint: { type: 'string', description: '一句话结论。' },
        error: { type: 'string', description: '失败原因（缺参数 / 条目不存在 / 字段不允许 / set 校验失败 / 写回失败）；成功时为空字符串。' },
      },
      required: ['ok', 'exists', 'path', 'entry', 'changed', 'applied', 'reload', 'problems', 'hint', 'error'],
    },
    render: (_args, value) => {
      if (!value.ok) return TEXT_BLOCK(`toolbox_configure 未生效（${value.entry || '（缺 name）'}）：${value.error}`)
      const lines = [value.hint || `已配置 ${value.entry}：${value.path}`]
      if (value.applied) lines.push(`  应用：${JSON.stringify(value.applied)}`)
      if (value.reload.registered.length > 0) lines.push(`  注册：${value.reload.registered.join('、')}`)
      if (value.reload.removed.length > 0) lines.push(`  注销：${value.reload.removed.join('、')}`)
      if (value.reload.skipped.length > 0) lines.push(`  跳过：${value.reload.skipped.join('、')}`)
      if (value.problems.length > 0) lines.push(...value.problems.map((item) => `  ! ${item}`))
      return TEXT_BLOCK(lines.join('\n'))
    },
  },
}

/* 测试出口：只给单测用。 */
export const __testing = {
  tailText,
  headText,
  describeJsonError,
}
