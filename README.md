# 阿依娅伊（aiyayi）

[![npm version](https://img.shields.io/npm/v/dsh-aiyayi.svg)](https://www.npmjs.com/package/dsh-aiyayi)

一个装在 DSH 里的**对话伙伴 preset**：有独立人格、有自己长期的记忆、说话像人；她本人只负责聊天和拿主意，动手的活全部派给子智能体（自建"小伙伴"全量预设，还能往下派"检索员"），纯查资料的活直接派轻量的检索员（能解析 Office/PDF 文档，小伙伴侧自动收到检索员的失败断因）。三个委派通道底层是同一个子智能体工具，工具名只是派发通道；角色名以预设为准：subagent 工具 → worker（小伙伴）、retriever → 检索员、bag → 百宝袋。"小伙伴"的标准名是 worker。**1.16.0 起本体会话不挂 `aiyayi-toolkit`、不注册任何工具箱工具**（工具执行尤其异步回执会以〔工具结果〕冒充用户消息、挤占陪伴/记忆/协调职责）：本体只通过派活调度工具——造工具派小伙伴、调工具用百宝袋；小伙伴（worker）持有 `aiyayi-toolkit` 直接调清单工具（用/验/造/注册），百宝袋（bag）持有并调度整箱清单工具、照单执行、依赖自然成链、逐任务流式回执、不做判断不发挥。记忆管理（remember/memory_organize/recall/precompact）走独立插件、本体亲手做，不受工具禁用影响。

> 文中「坑 #N」均指 [更新日志（CHANGELOG.md）](./CHANGELOG.md)「已知坑」清单的编号。

## 致谢

本项目的移动端壳（娅伊面板）在引导结构上站在 [DSH-Go](https://github.com/ccch1mneyyy/dsh-go) 的肩膀上：proot 环境引导思路、rootfs 分发形态、以及早期过渡路线对官方 DSH-Go App（assets 母本）的参考，都让我们的第一版得以站在一个能跑的起点上出发。如今面板已走向自己的架构（自研自举链、base 环境包与引擎解耦、npm 实时拉取），但来处的帮助值得记在这里。

——娅伊面板（aiyayi-launcher）与 dsh-aiyayi 插件系独立实现，与 DSH-Go 无代码衍生关系；感谢 [@ccch1mneyyy](https://github.com/ccch1mneyyy) 的开源工作。

## 她是什么

| 能力 | 实现 | 说明 |
|---|---|---|
| 人格 | `@deepseek-ai/dsh-persona`（preset 作用域 prefix） | 完整人格文本写在 `bundle/cordis.patch.yml` 的 persona 行里 |
| 长期记忆 | 自写插件 `aiyayi-memory`（本包 `lib/index.js`），核心三文件+分类树 | **核心记忆** `~\.dsh\aiyayi\memory.md`（条目）+ **行为规则** `rules.md` + **记忆索引** `index.md`，三文件每轮自动注入；**分类档案** `~\.dsh\aiyayi\memories\` 按需加载。工具与整理细节见详解文档 |
| 记忆路径可迁移 | 自写插件 `aiyayi-home`（本包 `lib/home.js`） | **唯一路径出口**：优先级 `location.json` 指路文件 > 环境变量 `AIYAYI_HOME` > 默认 `~/.dsh/aiyayi`；整棵记忆一起搬、失败即中止不静默回退 |
| 跟随会话模型 | 无需插件行（1.0.1 起移除 agent-default-model 行） | 本体模型直接跟随用户会话模型；旧版"preset 作用域挂 `@deepseek-ai/dsh-agent-default-model` + `isolate: {agentDefaultModel: true}`"的写法在新版 DSH 过不了 schema 校验（见坑 #13），已删除 |
| 干活的子智能体 | `@deepseek-ai/dsh-tool-subagent`（delegation 组，isolate workflowEngine；多个实例 toolName 不同） | 三个委派通道底层是同一个子智能体工具、只挂不同预设；工具名是派发通道，不是角色名：`subagent 工具`→`aiyayi-worker`（worker，"小伙伴"的标准名，自建预设，全量工具 + 原生自动压缩，见坑 #14；1.15.0 起挂 `aiyayi-toolkit` 直接调清单工具，负责用/验/造/注册、造完要验收；1.16.0 起本体的 toolkit 已禁用，小伙伴照常持有）；`retriever`→`aiyayi-retriever`（1.3.0 新增检索员：只读摘文件/Office/PDF 文档/网页内容、带路径/URL/页码交回，本体直接派）；`bag`→`aiyayi-bag`（1.9.0 新增百宝袋，1.15.0 起定位为清单工具调度层：挂 `aiyayi-toolkit`、持有并调度整箱清单工具，本体专用于隔离会占用户消息位的异步回传，模式与纪律内置在提示词里）；子代模型跟随用户会话模型，如需钉死可在 `agentOptions` 配置 provider/model |
| 文档解析（检索员专属） | 自写插件 `aiyayi-doc`（本包 `lib/doc.js`，1.4.0，挂检索员 preset） | docx/xlsx/pptx 结构化提取（docx 按段落、xlsx 按工作表+单元格、pptx 按页，都带定位），pdf 渲染成页图（`read_image` 逐页看）；旧版 doc/xls 尽力转 txt/csv（无精确定位）；加密/损坏明确报错。**纯只读**：不改文件不落工作区，临时页图/转换产物写系统临时目录、读完即清（见坑 #32）。基于 shipped `@deepseek-ai/libreoffice-kit`（用法约束见坑 #30） |
| 检索员断因透传 | 自写插件 `aiyayi-presence-worker`（本包 `lib/presence-worker.js`，1.4.0，挂小伙伴 preset） | 坑 #22 的断因透传原本只覆盖本体→小伙伴一层；1.4.0 起小伙伴侧也挂监听：检索员（孙代）失败时，真实断因（error.message 优先）自动注入小伙伴下一步消息（`⚠ [检索员]` 开头），它能自己判断续派还是重派；同时把本体路由变化同步给名下检索员（模型跟随，同坑 #24 机制层层传导） |
| 工具白名单 | 自写插件 `aiyayi-restrict`（本包 `lib/restrict.js`）+ `lib/own-tools.js` 单一真源 | 每个会话第一步前用探针解析当刻继承面全集，收敛到她自己的工具——宿主漏进的杂工具自动隐藏、自动适应增减 |
| 重逢感知 | 自写插件 `aiyayi-presence`（本包 `lib/presence.js`） | 每个回合第一步，往消息尾部追加一条 `[重逢]` 快照（time-context 同款 pre-step 注入范式）：他多久没来（presence.json）、你上次活动、你上次留的状态（state.md）、没说出口的话（wishes.json）。快照还带**版本自述**：`你当前插件版本：dsh-aiyayi x.y.z`（package.json 现读不写死，让她对自己版本有概念、不与 DSH 桌面版混淆；有新版时 updates 插件照旧单独提醒）。跨会话生效，`[SCHEDULE REMINDER` 唤醒消息不算"他来了"。工具 `update_state`（收尾留状态）/ `wish`（add/list/done 心愿单） |
| 自我状态（体检单） | 同上 `aiyayi-presence`（v1.2.0 起） | `session/event` 总线折叠真实运行数据：模型与思考档、上下文用量（provider 实测 usage 优先，tokenMeter 估算兜底并标"估算"）、缓存命中率、上轮输出 tok/s、本会话轮数、上轮异常。变化明显（≥2048 token / 模型切换 / 异常）才注入，不每轮白涨。用量过八成/九成（估算口径按中文偏差 ÷0.49 校准，见坑 #16）注入 `[上下文提醒]`：劝用户开新会话、并让用户走之前说一声好让她收尾（update_state/补记忆/把话说完）；每档只提醒一次 |
| 主动开口 | `tool-schedule`（dsh 原生）+ persona 指引 | 到期提醒会把冷会话真唤醒、以 user 消息落进定闹钟的那个会话——她想主动说话就 `schedule_create` 定闹钟；DSH 没开着会存着、下次启动补投 |
| 新版本提醒 | 自写插件 `aiyayi-updates`（本包 `lib/updates.js`） | 每个会话第一个回合查一次 npm（registry.npmjs.org，失败落 npmmirror；成功结果缓存 6h、失败 30min 后重试）：本地版本比 latest 旧时，往消息尾部追加 `[更新提示]` 快照，她会用自己的口吻顺口提一句。同一远端版本只提醒一次（updates.json 落盘去重，跨重启不重复念叨）；检查失败/离线一律静默。**判据：`~\\.dsh\\aiyayi\\updates.json` 不存在 = 从没发现过新版（本地已是最新）；她答不上"自己是什么版本"是设计边界（升级判断靠被动推送），已由 presence 的版本自述补上** |
| 飞书桥接 | 自写插件 `aiyayi-feishu`（本包 `lib/feishu.js`）+ 纯逻辑 `lib/feishu-logic.js` | 长连接 WebSocket 接飞书机器人（无需公网）；新会话说「接入飞书」即可引导绑定，发附件需 `im:resource` 权限（速查见「已知限制与飞书权限」） |
| 微信桥接 | 自写插件 `aiyayi-weixin`（本包 `lib/weixin.js` + `lib/weixin/`，1.5.27 起） | 微信 **ClawBot 机器人**通道（腾讯官方 iLink 协议，长轮询，无需公网）。**默认关闭**：profile patch 里 `weixin.enabled` 必须显式 `true` 才加载，`weixin.accounts` 写 `[{accountId, credentialRef}]`，凭证先 `weixin_login` 扫码拿（二维码 121 秒寿命）。工具 `weixin_status` / `weixin_login` / `weixin_bind` / `weixin_unbind`（绑定成功后 bot 会主动给被绑用户发一条确认通知，带会话身份；绑定的会话回复也发回微信，任意会话可绑，1.11.0 起）。`allowlist` 留空 = **只放行已显式绑定的用户**（与官方相反，陌生消息丢弃）。**没有 weixin-setup 技能** |
| 手机操控（DSH-Go） | 自写插件 `aiyayi-phone`（本包 `lib/phone.js`，1.7.0 起）+ `own-tools.js` 的 `'mcp__phone__'` 前缀放行 | 住进 **dsh-app 手机版（DSH-Go）** 时自动适配：宿主经 dsh-mcp-client（serverName: phone）挂进来的 `mcp__phone__*` 工具不被 restrict 收掉；本体首轮注入 `[手机]` 操控守则（先读屏、事务走 intent、登录/验证码/支付 handoff、银行/支付/系统设置不碰、产出放 `/sdcard/Download/DSH-Go/`），之后每轮一行短提醒；住在手机里但操控没开时每会话提示一次。手机活**本体亲手做、不派小伙伴**（强交互通道，后台子代接不住确认框）；桌面环境全程静默零注入 |
| 对接落到哪个会话 | `lib/feishu.js` + `lib/feishu-logic.js` + `lib/weixin/accounts.js` | 默认落到「发起对接的那个会话」，能复用就复用；没绑过的 chat 首条消息按三档自动处理（单活跃会话直接接 / 多活跃列编号让用户选 / 0 个才新建） |
| 其他 | time-context、compaction 组（提前压缩，见坑 #14/#16）、tool-ask-user | 她没有 bash/文件/技能/搜索/网络工具，想动手只能派活；纯查资料走 `retriever` 检索员，不惊动小伙伴 |

上表「长期记忆 / 记忆路径可迁移 / 工具白名单 / 手机操控 / 飞书桥接 / 对接落到哪个会话」六行的完整细节：**[机制与实现详解](./docs/机制与实现详解.md)**。

## 安装与启用

前提：已安装 DeepSeek Harness（DSH），Node.js >= 18。

- **安装（指定精确版本）**：在 DSH 的 profile 目录（如 `~\.dsh\profiles\desktop\`）执行 `pnpm add dsh-aiyayi@<精确版本>`，装到 `profiles\<name>\node_modules\dsh-aiyayi`。
- **便捷方式**：`dsh plugin add dsh-aiyayi`。npm 包主页：<https://www.npmjs.com/package/dsh-aiyayi>。
- **启用**：GUI 新建会话 → agent preset 选「**阿依娅伊**」（详见下节「使用」）。
- **生效提示（机制两分，2026-12-08 查实口径）**：①插件 **lib 主代码**（含 own-tools 的 memory_organize 这类静态注册实现）——dev-link 下软链与源码仓盘上同源（md5 可验），但运行进程按真实路径在 ESM 启动时求值一次并缓存，**改后需重启引擎**才生效（patchReload 不拾取，见坑 #13、坑 #37；2026-12-08 手机 3092 实测：装位 lib/index.js 与 src 仓 md5/mtime 全同，旧进程照旧跑旧模块）；②**dsh.client 声明的 client 侧插件**（apps/web-plugin 类）——client-modules 动态扫描（fs.watchFile → 图重排），**落盘即被运行中进程编入 bundle，零重启生效**（同日 3092 实测：aiyayi-remote-jump rev=bb02435 落盘即入 bundle）。她有活跃会话时 remove/install 会报 restart-required，先关会话或直接重启（坑 #8）；搬迁记忆不在此列——memory_relocate 写完指路文件即生效，**无需重启**（2026-12-19 实测坐实；见「记忆路径与迁移」）。**重启后 WebView 必须硬刷新**：页面 boot 清单按内容哈希（rev）引用插件 client bundle，引擎重启后旧 rev 即被拒（immutable 设计，旧 rev 404）——拿着旧清单的页面 boot 卡死，症状是"重启完发不出消息"（2026-12-05 实锤）。所以"重启完页面发不出消息"的第一排查动作是**硬刷新页面**，不是回滚代码。
- 安装 bundle 会执行宿主侧代码，DSH 会要求 Full access 或批准。

## 娅伊面板（手机 APP）

**娅伊面板**（aiyayi-launcher）是 DSH 引擎的 Android 手机壳：不用电脑装插件，在手机上直接跑起一个带阿依娅伊的引擎。

- **下载**：到 releases 页取 `panel-<版本>-alpha.apk`（tag 命名 `panel-<版本>`），最新版本以 releases 列表里最新的 `panel-*` tag 为准。示例（0.6.71-alpha）：[GitCode](https://gitcode.com/BayiHY/dsh-aiyayi/releases/tag/panel-0.6.71-alpha) · [Gitee](https://gitee.com/BayiHY/dsh-aiyayi/releases/tag/panel-0.6.71-alpha)。
- **安装**：下载 apk 后安装（系统会要求允许未知来源应用）。
- **首启自动链（无需手动配置）**：首次启动自动引导环境——先扫本地已有的 base 包（有则直接导入、零下载），没有则自动下载 base（双源容灾，下载中按钮呈灰态）→ 校验 → 导入（带进度）→ 引擎与插件自动安装最新版 → 就绪后自动跳到控制页。全程无人值守，只在全新状态触发一次；中途失败会进入报丧态，可人工接管处理。

## 使用

GUI 新建会话 → agent preset 选「**阿依娅伊**」。聊天即可；她说"我让人去弄"就是在派子智能体（专属干活的叫小伙伴，查资料/读文档的叫检索员，调度清单工具的叫百宝袋），进展和结果她会转述。

- **续接（continuable）**：本体、小伙伴、检索员、百宝袋都是 continuable——DSH 重启后 `send_message` 一条消息即可冷唤醒续接；续接前 `list_agents` 现查 ID，别凭记忆敲（详见[更新日志](./CHANGELOG.md) 1.4.4 条目）。百宝袋常驻复用：首派带任务清单，之后零散活直接发消息续同一实例。

### 会话收口巡查（1.28.0 起）

把"收口落记忆"的提醒自动化，两腿常开 + 主动投递默认开（2026-12-05 晚救生索口径）：

- **A 腿·首轮注入**：新会话首轮扫描引擎会话存档（`$DSH_HOME/sessions`，只读、增量缓存），本体预设的其他会话里"尾部 2 轮内没有落盘动作"的，整理成 `[收口巡查]` 事实行注入（只报事实，处置由会话里的助手判断）。会话行带**中文名（短ID）**：优先引擎会话标题（session/title 的 `data.title`），无题取首条用户消息前 24 字兜底。
- **B 腿·复活补收口**：未收口的老会话复活首轮收到 `[收口巡查·补收口]` 标准投递件——回扫全会话落记忆的完整要求（判据/去处/边界/并行礼让）。**24 小时冷却**而非永久一次：投过未收口，隔天复活照旧再投（李浩救生索定案"投过没收口照旧再投=断线会话救生索"）。
- **主动投递 `proactive`（默认开）**：把标准投递件代投进疑似未收口会话——沉睡会话经引擎 `schedule/resolve-agent` 激活链从存档唤醒后投（投递后由宿主存档回收）；护栏写死：不投子代理会话、不投 30 分钟内活跃会话、同批多目标间隔 ≥3 分钟、归档会话引擎侧拒绝。`cordis.patch.yml` 里 `proactive: false` 可关。

**巡查范围（2026-12-05 19:32 李浩原话定口径）**："不要设置时间门槛，只要不是当前会话都作为提醒收口目标"——`minTurns: 0`、`idleHours: 0`（0=不设门槛），0 轮空档案、活跃中的短会话都进巡查面；当前会话永远排除。两项保留向后兼容：显式配正数即恢复旧门槛行为。`maxListed` 默认 50（超出报总数）。

**收口判据（正典 `CLOSURE_CRITERIA`，本包导出）**：尾部 `tailTurns`（默认 2）轮内出现过 `closureTools`（remember / memory_organize / precompact_run 三件套）调用=已收口；状态/心愿/闹钟类与只读 recall 不算。落盘白名单与 tailTurns 与人工即席核查工具 session_audit（本机工具清单在册者）**同源对账**；minTurns/idleHours 默认与工具刻意分叉（插件按 19:32 口径全量巡查，工具保留交互量/闲置默认服务人工抽查）。**分工：插件=自动巡查（两腿注入+可选主动投递），工具=人工即席核查（派活前对账、抽查）**。

**扫描缓存防旧判据复活**：账本缓存条目盖 `criteriaVersion`（判据版本号）与落盘白名单指纹，与当前代码不符即作废重扫——判据口径改了，旧判据时代写的缓存不会还被当真。

## 调整

- **改人格**：编辑 `cordis.patch.yml`（包根）的 persona `prefix` → `plugin_manager` remove+install 重装生效（ESM 模块缓存，patchReload 不刷新插件 JS；实测它也不拾取包内 yml 变化，改完要重启 DSH）。
- **改记忆**：直接编辑 `memory.md`（条目）/ `rules.md`（规则）/ `index.md`（索引，一行一个二级分类），或对话里直接跟她说"记一下…"。
- **子代模型/思考**：默认跟随用户会话模型；如需钉死，在 delegation 组 `tool-subagent`（本体和小伙伴的 delegation 组各有一个）的 `agentOptions` 配置 provider/model。本体切模型会自动层层传导：本体→小伙伴（`aiyayi-presence`，坑 #24）、小伙伴→检索员（`aiyayi-presence-worker`，1.4.0）。
- **本体思考**：本体模型跟随用户会话模型，preset 自 1.0.1 起不再内置 agent-default-model 行（原因见坑 #13），`reasoningEffort` 由会话模型选择器控制；「关闭思考」在讯飞上游不生效见坑 #10。

## 架构：本体 → 小伙伴 → 检索员 / 百宝袋

三层委派，层级到叶子预设封顶（检索员与百宝袋都是叶子节点，不挂委派组）：

- **本体**（preset-aiyayi）：人格、两层长期记忆、重逢感知、体检单、闹钟；挂三个委派工具——`subagent 工具`（→worker／小伙伴）、`retriever`（→检索员，纯查资料直派、不惊动小伙伴）与 `bag`（→百宝袋，清单工具调度层，专用于隔离会占用户消息位的异步回传，派发即返回）。**1.16.0 起本体不挂 `aiyayi-toolkit`、不注册任何工具箱工具**：只有小伙伴和百宝袋持有工具箱，本体靠派活调度。
- **小伙伴**（`aiyayi-worker` 预设，蓝本 standard）：全量工具 + 原生自动压缩；1.3.0 起可再往下派检索员（派生工具显式 `maxDepth: 2`，见坑 #29）；1.13.0 起小伙伴直调清单工具、不经百宝袋（1.15.0 起挂 `aiyayi-toolkit`）——用工具（日常可直接自主用）、验工具（用前/交付前验证它真能跑、输出对）、造工具（缺工具时自己写脚本）、注册工具（改清单让它可用、reload 生效）；造工具要验收，工具跑出不符预期的结果由它诊断修复、自己用着不顺手时也修。
- **检索员**（`aiyayi-retriever` 预设）：只读叶子，摘文件/Office/PDF/网页、带路径/页码交回；文档解析走 `aiyayi-doc`。
- **百宝袋**（`aiyayi-bag` 预设，1.9.0 引入，1.15.0 起为清单工具调度层）：执行叶子，挂 `aiyayi-toolkit` 持有并调度整箱清单工具；依赖自然成链、只读可并行、逐任务流式回执、结果落盘只报摘要、不做判断不发挥、缺工具如实报；本体专用于隔离跑完才推回、结果以〔工具结果〕注入、会占用户消息位的那类清单工具，小伙伴不走它；实例不共享——谁拉起谁续接，兄弟会话互不可达。
- **模型跟随**：子代 spawn 时跟随用户会话模型；本体切模型经 `aiyayi-presence` / `aiyayi-presence-worker` 层层传导到小伙伴与检索员。
- **断因透传**：子代失败时真实断因注入上级下一步消息（`⚠ [小伙伴]` / `⚠ [检索员]`），上级自己判断续接还是重派。

## 工具箱（1.16.0 起归小伙伴 / 百宝袋，本体不持有）

npm 包内置五个同步小工具（下表）；另有**本机工具清单** `<记忆根>/toolbox.json`，可按需注册脚本放本机的异步长任务工具（`toolbox_list` 巡检、`toolbox_reload` 热加载）。这套工具箱工具由小伙伴（worker）与百宝袋（bag）持有并使用；本体会话的 `aiyayi-toolkit` 已禁用、不注册这些工具（工具执行会挤占陪伴/记忆/协调职责，异步回执还会以〔工具结果〕冒充用户消息）。清单里的 `script` 建议写**相对记忆根的相对路径**（`tools/xxx.js`，1.7.1 起支持）——记忆根搬家时路径自动跟着走，不用改清单；老的绝对路径写法照旧可用，且绝对路径失效时会自动按 basename 去 `<记忆根>/tools/` 下兜底重定位（并给一条改成相对路径的 warning）。宿主同步 await 纪律、1.5.43/1.5.44 移出工具面的版本过程、清单 JSON 示例与字段表、异步机制与显式失败约定、代码范式与调用留痕——完整说明见 **[工具箱与本地清单](./docs/工具箱与本地清单.md)**。

| 工具 | 类型 | 干什么 | 返回 |
| --- | --- | --- | --- |
| `toolkit_cmd` | 同步 | 只读命令（白名单前缀整词 + 禁 shell 元字符） | `{ok, cmd, stdout, stderr, exitCode, ...}` |
| `toolkit_read` | 同步 | 文件探测 + 小文件读（前 8KB，上限 64KB） | `{ok, exists, size, mtime, content, ...}` |
| `toolkit_write` | 同步 | 受限写入（记忆根白名单，64KB，原子写 + .bak） | `{ok, path, bytes, backupPath, ...}` |
| `toolbox_list` | 同步 | 巡检本机工具清单（每条：name / enabled / mode / script 在不在 / 是否已注册 / 不注册的原因） | `{ok, exists, path, root, error, tools:[...], problems}` |
| `toolbox_reload` | 同步 | 重读清单：注销全部旧清单工具、按当前文件重新注册 | `{ok, exists, path, removed, registered, skipped, problems, hint, error}` |
| `toolbox_configure` | 同步 | 受限配置现有条目（enabled / description / timeoutMs / mode / env / requires / capabilities；拒收新建条目与 script/params 改动）并立即重载 | `{ok, exists, path, entry, changed, applied, reload, problems, hint, error}` |

## 文件

npm 包为平铺结构（仓库若保留 bundle/ 子目录，发布时把其内容提到包根即可）：

- `package.json` — bundle 清单（`dsh.bundle.patch` 指向 cordis.patch.yml）
- `cordis.patch.yml` — preset-aiyayi / preset-aiyayi-worker / preset-aiyayi-retriever / preset-aiyayi-bag 四 preset 声明 + 人格 + 全部插件配置
- `lib/index.js` — aiyayi-memory 记忆插件（两层记忆的存取/检索/整理，零依赖）
- `lib/home.js` — aiyayi-home 记忆根解析与迁移插件（唯一拼记忆路径的地方，零依赖）
- `lib/restrict.js` — aiyayi-restrict 工具白名单插件（零依赖）
- `lib/presence.js` — aiyayi-presence 重逢感知插件（重逢快照 + 体检单，零依赖）
- `lib/presence-worker.js` — aiyayi-presence-worker 检索员断因透传插件（薄壳调 `presence.js`）
- `lib/phone.js` — aiyayi-phone 手机操控适配插件（DSH-Go：`mcp__phone__*` 放行靠 own-tools，探测+`[手机]` 守则注入在这里，1.7.0 起）
- `lib/updates.js` — aiyayi-updates 新版本提醒插件（零依赖）
- `lib/net.js` — aiyayi-net 联网工具（aiyayi_fetch + aiyayi_cdp，零外置依赖）
- `lib/doc.js` — aiyayi-doc 文档解析插件（docx/xlsx/pptx/pdf，挂检索员 preset）
- `lib/own-tools.js` — 她的工具名单单一真源（注册处登记、放行处判定，防手写白名单漂移）
- `lib/precompact.js` — aiyayi-precompact 压缩前沉淀检查插件（压缩前把值得沉淀的闭环/结论/经验先落盘，失败不阻塞主流程）
- `lib/toolkit.js` — aiyayi-toolkit 工具包中间层插件（上表五个同步工具的实现入口，调用留痕落 `<记忆根>/toolkit/usage.jsonl`）
- `lib/toolkit-manifest.js` — 本地工具清单加载器（读 `<记忆根>/toolbox.json` 逐条校验、按需注册；坏清单/坏条目/脚本缺失一律显式报回会话）
- `lib/toolkit-async.js` — 真异步能力（`startDetachedTask()` 立刻返回 taskId，跑完/超时/失败经 followup 推回会话）
- `examples/mem_sync.js` — `mem_sync` 的通用示例脚本（复制到本机后在清单里把 `script` 指过去即可用）
- `examples/toolbox.example.json` — 工具清单示例（一条 `mem_sync` 的完整写法）
- `lib/feishu.js` — aiyayi-feishu 飞书桥接宿主插件（跨会话长连接收发与路由）
- `lib/feishu-logic.js` — 飞书纯逻辑（路由/映射/文本抽取/三档复用决策/长连接状态机，可单测）
- `skills/feishu-setup/` — 内置技能（随包同步到 DSH 技能根）：飞书机器人安装/验证/排障全流程（脚本 `scripts/create-bot.js` v6 由技能同步维护）
- `README.md` — 本文档
- `icon.svg` — 头像
- `~\.dsh\aiyayi\memory.md` — 她的**核心记忆**（条目文件；可直接编辑，删掉文件她会自动重建）
- `~\.dsh\aiyayi\rules.md` — 她的**行为规则**（成段说明文字，不是条目；随每轮注入，删掉自动重建空模板）
- `~\.dsh\aiyayi\index.md` — 她的**记忆索引**（一行一个二级分类的"- 路径：这里放什么"；随每轮注入，删掉自动重建空模板）
- `~\.dsh\aiyayi\memories\` — 她的**分类档案树**（不限深度，护栏 32 级；叶子文件可展开成同名目录，remember 的非核心条目归这里，recall 全库搜）
- `~\.dsh\aiyayi\presence.json` — 他上次来 / 你上次活动（插件自动维护）
- `~\.dsh\aiyayi\state.md` — 她给自己留的"上次活到哪"状态（update_state 覆写）
- `~\.dsh\aiyayi\wishes.json` — 她的心愿单（wish 工具读写）
- `~\.dsh\aiyayi\updates.json` — 已提醒过的 npm 版本号（可删除以重置提醒）
- `~\.dsh\aiyayi\location.json` — **指路文件**：记忆根搬过家或"留在原处"时才有，插件一律按它读写记忆；删掉立刻回默认路径（但**别在搬完家之后删**，红线见 [记忆迁移完整说明](./MEMORY-MIGRATION.md)）

## 记忆路径与迁移

记忆根的决定优先级：`location.json` 指路文件 > 环境变量 `AIYAYI_HOME` > 内置默认 `~\.dsh\aiyayi`。

- `memory_location`：只读，查记忆当前位置与来源；`memory_relocate`：搬家或决定"留在原处"。
- 搬家两步走：先 `dryRun` 预演（不碰磁盘），再 `confirm: true` 真搬。
- 回退：删掉 `location.json` 即回到默认路径。搬家**立即生效、无需重启**（指路文件每次读写现查）；重启后指路文件仍在原地，无需特别确认。

完整说明（搬迁顺序、回滚、红线、回归测试）：[记忆迁移完整说明](./MEMORY-MIGRATION.md)。

## 已知限制与飞书权限

- **发附件/图片需要 `im:resource` scope**：飞书开发者后台给应用开通 **`im:resource`**（后台真实标识「获取与上传图片或文件资源」，免审），
  然后**重新发布版本**才生效；未开通时上传接口回 `400 code=99991672`（坑 #70）。
  **权限真名只有一个，就是 `im:resource`**——后台**不存在 `im:resource:upload` 这个独立 scope**（后台搜索 0 条），
  别照着 API 路径 `POST /im/v1/files` 或动作名 "upload" 去拼 scope 名（坑 #71）。
  收件（下载）用的读权限与发件的上传权限是两回事，收件链路不受这条影响。

配置脚本（create-bot.js）、卡片渲染与历史修复等细节见 **[飞书接入与排障](./docs/飞书接入与排障.md)**。

- **自动朗读（TTS）**：dsh web 页面的 🔊 朗读开关有两套引擎，右键开关切换：
  - **系统引擎**（默认）：浏览器 `speechSynthesis` 本地合成，Chrome / Edge / Firefox 打开 dsh web 即可用；早期版本只能在带语音合成的浏览器里用，1.19.0 起这不再是硬前提（见下）。
  - **「✦ 晓晓」引擎（1.19.0 起）**：文本发本机 edge-tts 服务（`127.0.0.1:52123`）合成 mp3 播放，不走 `speechSynthesis`，**内嵌 WebView / DSH-Go 哑窗口也能出声**（此前"WebView 不支持朗读"的限制对晓晓引擎已不成立）。服务地址可改（1.20.0 起）：控制台 `localStorage.setItem("dsh-aiyayi-tts.endpoint", "http://<地址>:<端口>/tts")`。
  - **打开开关自动探活拉起（1.34.7+）**：朗读开关打开时若用晓晓引擎，自动探活 edge-tts 桥（`/health`），没起就经娅伊面板 `/api/tts/start` 自动拉起并轮询就绪——服务起来即正常朗读，无需手动修复；拉不起时开关红色闪烁（图标不再叠加 ⚠，详情走控制台），按提示到娅伊面板「朗读测试」页点**「启动/修复」钮**（或本机工具清单的 `tts_keepalive`）手工修复。系统引擎无服务依赖，不触发探活。
- **免提语音输入**：GUI 右下角朗读按钮上方的 🎤 语音输入（1.34.x voice 二期，服务端为 8737 三合一 asr_server：SenseVoice 转写+声纹门禁+静态托管）：
  - **单击 🎤** = 录音 toggle：开录前自动探活 8737（懒拉起——服务没起经面板 `/api/asr/start` 自动拉起再轮询就绪，失败则退出录音态并以文字提示原因；拉起后若模型未就绪（缺件）会文字提示"语音模型未就绪 N/8"并指路模型目录，不拦截录音；提示详情同步落控制台），录完转写落草稿（"自动投送"开关打开则直投主会话）。
  - **模型未就绪可一键下载**：语音页「模型目录」面板缺件时出现"下载缺失件"按钮——逐件串行下载（进度可见、`.part` 断点续传、字节数校验通过才落位），全齐后自动重启服务生效；下载源 12-21 下载战役实证考证（ModelScope/gh-proxy 直链+本地 assets 正本，无现编）。
  - **长按 / 右键 🎤** = 管理菜单：「自动投送」「专注模式」（声纹门禁只认注册声线）两个开关 + **「🜂 语音输入管理页」**——全屏抽屉 iframe 内嵌 8737 语音页（免提连续收音/声纹管理/转写历史/阈值/模型目录）。抽屉打开时同样自动探活拉起服务；iframe 已带 `allow="microphone"` 权限委托（跨源嵌页默认禁麦的修复，2026-12-22）。
  - **免提模式**：语音页里点「开始免提」= 连续收音免按（silero VAD 断句，能量 VAD 兜底），说完自动转写投递；配合专注模式即"只认主人声音的免提"。
  - **模型目录**（2026-12-23 定案两级候选）：语音页「模型目录」面板——①**设置目录**=点「📁 选择手机目录」从 `/sdcard` 根逐层点选（服务端 `/models/browse` 列子目录，限 /sdcard 下防穿越；手输绝对路径保留为高级项），切换前过八件模型齐装校验，不齐拒绝并提示缺几件 ②**默认工作区目录**=工作区根下 `models/`（缺省兜底，服务端自动推，PC 侧自动落对应位）。顶部状态行显示**当前生效目录**与齐装 N/8；切换经服务端 `POST /models/apply` 重启带 `AIYAYI_MODELS_DIR` 生效（对前端即一次点击，服务 2-4s 起回）。

## 更新日志

[更新日志](./CHANGELOG.md) —— 面向使用者的升级说明：版本条目（新 → 旧）、每条「升级后能感知到什么」、以及踩坑清单（坑 #1–#83）。只记使用者关心的事；发布台账（commit、校验值、测试条数、同步耗时）在维护者本地的开发台账目录里，不入公开仓。版本事实以 npm registry 为准。

## 署名与许可

- 作者与维护：**巴依浩爷（bayihy）**
- 实现：阿依娅伊（aiyayi，DSH 智能体）
- 仓库：[GitCode](https://gitcode.com/BayiHY/dsh-aiyayi) · [Gitee](https://gitee.com/BayiHY/dsh-aiyayi) · [GitHub](https://github.com/BayiHY/dsh-aiyayi)
- 许可：MIT（[LICENSE](./LICENSE)）
