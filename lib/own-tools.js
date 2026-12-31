/**
 * 阿依娅伊自己的工具名单 —— 单一真源。
 *
 * 为什么要有这个文件：她的工具白名单（restrict.js）以前是手写常量，
 * 每加一个自己的工具就要记得同步两处。2026-11-05 就漏了 memory_organize——
 * 她想整理记忆时发现"手上只有记和翻两个动作"，工具其实注册好了，是被白名单
 * 挡住的；同一次 DSH 升级还把 schedule 工具改了名
 * （schedule_update/schedule_delete → schedule_edit/schedule_view），
 * 旧名单又少了两个，闹钟的"查看/改期"也被挡。
 *
 * 现在三处读同一份真相：
 * - index.js / presence.js 注册工具时调 registerOwnTool(name)；
 * - restrict.js 放行时问 isOwnTool(name)；
 * - 静态兜底表 OWN_TOOLS 防"模块实例不共享"时漏放行。
 * 新增自己的工具只改一处，不会再漂。
 */

/** 静态兜底：她自己的记忆与状态工具（正常路径下由 registerOwnTool 收集）。 */
export const OWN_TOOLS = [
  'remember',
  'recall',
  'memory_organize',
  'memory_location',
  'memory_relocate',
  'update_state',
  'wish',
  'feishu',
  'feishu_status',
  'feishu_bind',
  // 微信通道（1.5.27 并入；静态兜底与 feishu 同格——运行时由 registerOwnTool 收集，
  // 这里防"模块实例不共享/初始化前"漏放行，尤其 weixin_bind/weixin_unbind 是用户高频入口）
  'weixin_status',
  'weixin_login',
  'weixin_bind',
  'weixin_unbind',
  // 压缩前沉淀（1.5.37，lib/precompact.js）：本体显式调用的沉淀检查工具。
  'precompact_run',
  // 工具包中间层（lib/toolkit.js，首批 3 工具）：本体可直调的轻量工具（几秒出结果、
  // 输出短：只读命令 / 文件探测小读 / 受限写入——受限写入与工具箱清单维护也算本体例外），
  // 运行时由 registerOwnTool 收集，这里防漏放行。
  'toolkit_cmd',
  'toolkit_read',
  'toolkit_write',
  // **1.5.43 / 1.5.44 移除**：`watch_read` / `mem_sync` / `pkg_stats` 已从工具面撤下（不再注册、
  // 不再进白名单）。它们是发版方的私有能力（手表脚本目录 / 真提交记忆仓库 / 联网查下载量），
  // 不该进通用安装包。实现文件保留，1.5.44 起由本地清单（<记忆根>/toolbox.json）按需注册，
  // 那时再由清单加载器 registerOwnTool() 动态放行——**不要在这里写死回来**，
  // 否则 deny 名单会出现"已放行但没注册"的幽灵条目。
  // 1.5.44：本地工具清单的管理工具（1.6.1 起三个：list / reload 同步只读，remove 会改清单文件）。
  //   **清单里的工具不在这个静态表里**——它们由 toolkit-manifest.js 在注册时调
  //   registerOwnTool(name) 动态放行。这样清单怎么增减，白名单始终是超集，
  //   不会出现"工具注册了却被 restrict 挡掉"。
  'toolbox_list',
  'toolbox_reload',
  'toolbox_remove',
  // 2026-12-20：受限清单配置（百宝袋"禁摸索、留配置"配套）——只许改现有条目的配置
  // 字段（env/requires/capabilities/enabled/description/timeoutMs/mode），拒收新建条目
  // 与 script/params 改动；清单工具动态放行口径同上，这里静态兜底防漏放行。
  'toolbox_configure',
  // 2026-12-25 lazy 工具箱（lib/toolkit.js lazyMode:true）：两个元工具（检索/调用），
  // 只有 lazy 模式才注册；静态兜底放这里防"模块实例不共享/初始化前"漏放行。
  'toolbox_search',
  'toolbox_call',
  // 1.27.0：engine_whoami（查门牌号）——她亲用的"嘴"类工具，身份自报免派行。
  // 运行时同样由 registerOwnTool 收集，这里静态兜底防"模块实例不共享/初始化前"漏放行。
  'engine_whoami',
]

/** 宿主提供的、她该留着的对话与委派工具。retriever 1.3.0 起加入（派检索员）；
 *  bag 是百宝袋委派工具，1.9.0 引入时白名单漏加，本体会话里被 restrict 掩码掉了。 */
export const HOST_OWN_TOOLS = [
  'subagent',
  'retriever',
  'bag',
  'send_message',
  'interrupt_agent',
  'list_agents',
  'ask_user_question',
]

/**
 * 闹钟一族用前缀判定，因为 DSH 会改名：
 * 旧版 schedule_create / schedule_list / schedule_update / schedule_delete，
 * 新版（0.2.2-rc.1 起）schedule_create / schedule_list / schedule_view /
 * schedule_edit（改期与删除合并进 schedule_edit 的 action 参数）。
 * deny 名单只能含当刻继承面上真实存在的名字（restrict 对未知名直接抛错），
 * 所以这里不能硬名单——写一个不存在的名字会让整个 restrict 调用失败、收敛失效。
 *
 * 1.7.0 加 'mcp__phone__'：DSH-Go（dsh-app 手机版）开着手机操控时，宿主经
 * dsh-mcp-client（serverName: phone）把 mcp__phone__* 一族工具挂进全局工具层，
 * 会漏进她的继承面。手机操控是**她本人**跟他互动的通道（每步都要他看着确认、
 * 屏幕编号只在本屏有效，没法交给后台的小伙伴），必须放行而不是被 deny 掉。
 * 手机操控没开时这族工具根本不在继承面上，前缀规则空转，零副作用。
 */
export const OWN_TOOL_PREFIXES = ['schedule_', 'mcp__phone__screen']

/** 运行期收集到的、自注册工具名。 */
const registered = new Set()

/** 插件注册自己的工具时调用，把自己登记进放行名单。 */
export function registerOwnTool(toolName) {
  registered.add(toolName)
  return toolName
}

/** 当前已登记的自注册工具名。 */
export function ownToolNames() {
  return [...registered]
}

/** 判断一个工具名是不是"她自己的"，该放行。 */
export function isOwnTool(name) {
  if (registered.has(name)) return true
  if (OWN_TOOLS.includes(name)) return true
  if (HOST_OWN_TOOLS.includes(name)) return true
  return OWN_TOOL_PREFIXES.some((prefix) => name.startsWith(prefix))
}
