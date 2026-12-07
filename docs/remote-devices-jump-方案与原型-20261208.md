# remote 设备列表 → 对话界面标签卡片 → 一键开对应设备聊天页：方案与可行原型

> 2026-12-08 00:25 · panel-remote-ui 承李浩 22:54 点单② · 状态：方案定稿 + 原型已验证（未部署）
> 关联：①返回按钮改动（AccountActivity×2，工作区留置待 commit 归属裁决）另见交卷单。

## 0. 一句话方案

面板（launcher.py）新增 `GET /api/remote/devices` 端点汇出「设备清单→聊天页 URL（带 token）」，
Harness Web GUI（对话界面）侧用 client 插件占 `sidebar.footer.action` 槽渲染标签卡片，
点卡片对同机设备本窗直跳、跨机设备新窗打开——token 走面板 owner-only 既有口径，
GUI 插件与面板同机（loopback），零新增鉴权面。

## 1. remote 设备列表的数据源与端点（现状，全部实锤）

### 1.1 数据源 A：面板 config.json 的 `remote_hosts`

- **写入手**：`AccountActivity.syncRemoteHostToPanel()`（apps/*/apk/src/com/aiyayi/launcher/AccountActivity.java，
  selftest 版 L620 附近，vc44 ⑧「面板展示闭环」）。登录成功后 APP 原生层 POST
  `http://127.0.0.1:3093/api/config`（selftest 世界）或 3091（生产），body=
  `{"remote_hosts":[{"name":"账号设备（APP 内查看）","url":"https://dsh.r2049.cn/app?token=<accountToken>"}]}`。
- **维护**：launcher.py `api_config`（POST /api/config，apps/launcher/apk/assets/rootfs/launcher.py
  L2708-2730）做校验/清洗后落 config.json；`DEFAULT_CONFIG["remote_hosts"]`（L135）。
- **现状值**：3091/3093 现役面板实测 remote_hosts=[]（账号绑定未走完或有清理），结构在、链路通。
- **形状**：`[{name, url, added_at}]`，url=远端完整 token URL（cloud 控制台页或远端面板）。
- ⚠ 这是「账号绑定设备」占位，不是逐台设备的聊天页地址——官方云只给设备清单（名称/在线/
  版本），不给每台的 token URL。逐台聊天页直达要靠 §1.2 的账本或未来设备侧自报家门。

### 1.2 数据源 B：runtime-url 账本（自家环境实时地址）

- **写入手**：APP EngineManager 拉起引擎成功后 POST `/api/runtime_announce`（launcher.py
  L1303 `api_runtime_announce`，port 必须 3090），写 `LAUNCHER_DIR/runtime-url.json`
  （生产=3091 面板目录下；/sdcard/1/dsh/runtime-url.json 是 /sdcard 侧账本，本机实测有值）。
- **读取**：`_mig_runtime_url()`（launcher.py L1351 附近）已示范「读文件→TCP 探活→实时 URL」；
  现役值实测 `{"port":3090,"url":"http://127.0.0.1:3090/?token=…","running":true}`。
- 这是「自家环境」这一台设备的聊天页带 token 地址——直接可跳。

### 1.3 数据源 C（远期）：LAN 设备自动识别

launcher.py 控制台页备注（L2911）与工程总纲都把它记为 v0.5+ 规划：「需设备间 token 分发机制」。
本方案不依赖它，只预留 `source` 字段（原型响应里每台设备带 `source` 标注出处，将来
mDNS/注册表来源直接并列进 devices 数组，前端零改动）。

### 1.4 汇出端点（原型已实现）

**`GET /api/remote/devices`** → `{"ok":true,"devices":[{name,url,same,source},...]}`

- 实现：launcher-patch.py（生产/selftest/PWA 三份一致）新增区块，见 §4.1。
- same 判据：只比 hostname（对齐面板标签条 `isSameMachine` 口径，launcher.py L3312），
  同机不同端口也算同机（3090/3091/3092 互跳走本窗，真跨机才新窗）。
- token 原样带出：与既有 `GET /api/config` 同一安全口径（launcher.py L2979 官方注释：
  "remote_hosts.url 含远端 token，GET 会原样带出——面板仅 owner 本机使用"）。面板
  BIND_HOST=127.0.0.1（launcher.py L65），天然 owner-only。
- CORS：`Access-Control-Allow-Origin: http://127.0.0.1:3090`（生产）/`:3092`（自测）——
  只放行 GUI 对话界面的源，防其他本机页面白嫖 token；`OPTIONS` 预检 200 同头。
- 响应 no-store。

## 2. 对话界面（Harness Web GUI）的挂点与交互形状

### 2.1 载体实锤

- 对话界面 = Harness Web GUI（3090/3092 的 Web 端），前端包
  `@deepseek-ai/dsh-web-frontend`（dist 于 /opt/dsh2-engine/node_modules/.../dsh-web-frontend/dist）。
- client 插件机制：npm 包声明 `"dsh": {"client": {"inject": [...], "platform": "web"}}`
  （实证：dsh-client-ui-settings-general/package.json），client 半边在 `ctx.slots` 注册
  槽位占用（实证：dsh-client-ui-open-in-app/src/client/index.ts 的
  `ctx.slots.inject('sidebar.right.tab.files.actions', () => ctx.slots.register(...))`）。
- 现役 profile 插件位：`/root/.dsh-launch/profiles/web/node_modules/`（dsh-media 第三方包
  已在此形态常驻）+ cordis.patch.yml 声明。装机=放进该目录+patch 声明+重启 GUI 页面
  （client bundle 由引擎在页面加载时拼装，无独立构建步骤）。

### 2.2 挂点：`sidebar.footer.action` 槽（list 型）

权威契约（@deepseek-ai/dsh-client-ui-sidebar/src/client/contract/slots.ts）：

- `sidebar.footer.action`: `{ kind: 'list'; scope: 'root'; owner: SidebarFooterActionOwnerProps }`
  ——"Optional actions beside Settings at the sidebar foot"：侧栏底部、设置行旁边的
  动作位，list 型可多占用，天然适合一排设备标签。
- owner 只给 `wide: boolean`（宽栏/窄栏）——组件要自己适配窄栏（只显图标或缩写）。
- 备选挂点对比：
  - `sidebar.settings`（single，设置座位）：被 ui-settings 占了，抢不得。
  - `sidebar.panellist`（list，全局面板图标）：一行面板入口，语义是"面板"不是"设备"，且
    需要 main panel id（要往 layout 注册主面板，改动面大）。
  - `sidebar.workspaces`（single，会话浏览器区）：ui-workspace 的地盘。
  - 输入区上方/消息流内：本 dist 未暴露对应槽（input-trigger 是快捷指令族）。
  - 结论：footer.action 是最小、最稳、无冲突的挂点。

### 2.3 交互形状（与面板标签卡同构，复用 vc30 长按菜单心智）

```
侧栏底部：
  [⚙ 设置]  [📱 手机] [💻 单位机] [🏠 家里机]   ← sidebar.footer.action 占位（宽栏）
              （窄栏：只显示 ●●● 图标 + title）
点标签：
  同机（hostname 相同）→ 本窗直跳 t.url（3090↔3092 同机场景）
  跨机（↗）→ window.open(t.url, '_blank', 'noopener')
点外/长按（可选二期）→ 浮层菜单（复制链接/刷新/外开），复刻面板 tabLongPressMenu（d059886）
```

- 数据获取：插件 client 侧 `fetch('http://127.0.0.1:3091/api/remote/devices')`
  （生产；自测世界 3093）。跨源到面板，靠 §1.4 的 CORS 限定头放行。
  同源兜底：GUI 若经 /api 前缀代理（引擎 3080 官方面）则同源 fetch 不到面板端口，
  必须走绝对地址 127.0.0.1:3091——loopback 内直连面板，引擎不代理（避免把 token
  过引擎的手）。
- 刷新时机：插件加载时拉一次 + 每 30s 轮询（设备上线/下线反映在线点），失败静默
  隐藏整排（不打扰）。
- UI 素材对齐面板暗色主题（#182031 卡/#2a3550 边/#8a93a5 次要字），与 GUI 原生视觉不冲突
  （GUI 本身暗色系）。

### 2.4 原型页（已实现，兼作视觉验收）

`GET /dsh-jump`（launcher-patch.py）：独立小页渲染同一 devices 端点，卡片形状=§2.3
的标签卡片，点卡片跳转链路与插件完全一致（同机 location.href、跨机 window.open）。
不改 PAGE_TEMPLATE（那份受三份 launcher.py 一致性约束，本批不碰），收工后
launcher-patch.py 单文件部署即可验收。

## 3. 三种打开方式对比（点标签→对应设备聊天页）

### 方式一：iframe 内嵌（同机）

- 现状：面板 /dsh 视图就是 iframe 池（launcher.py L3293+ TABS/IFRAMES），同机
  3090/3092 互嵌已跑通；iframe 带 `allow="clipboard-write; clipboard-read; microphone"`
  （vc20/vc35 补的剪贴板/麦克风委托）+ referrerpolicy no-referrer。
- GUI 侧可行性：GUI 无现成 iframe 容器槽；要自建浮层（shell.overlay 槽可放全屏
  浮层——open-in-app 的 toast 先例）。但 3092 GUI 里嵌 3090 页面=把管理面嵌进对话面，
  token 面暴露在 GUI DOM 里（window.open 不落 DOM，iframe src 落）。
- 优点：不离开对话页，"边聊边看"。
- 缺点：GUI 与 DSH 聊天页双 Web 复杂度叠加；剪贴板/麦克风委托要在 GUI 层重新授权一遍；
  vc30 一整批"iframe 池残影/摘挂时序"坑在 GUI 里重演一遍的风险高。
- **不推荐**（一期）：收益小、坑面大；浮层容器二期想要再上。

### 方式二：新开浏览器标签（window.open）

- 现状：面板跨机标签现役行为（launcher.py L3400：`window.open(t.url,'_blank','noopener')`）；
  外开链 vc24-28 的全部踩坑（token 预检 303 误报→禁跟随重定向、b64url 直传、两步
  Intent 种 cookie）都发生在 **APP WebView 拦截 aiyayi://open-external 深链→Chrome**
  的场景（MainActivity.java L2210-2330），纯浏览器 window.open 不经过那条链，无此坑。
- 3090/3092 聊天页登录态：`?token=` 303→Set-Cookie dsh-auth（vc25 实锤），浏览器
  cookie 自持，同机 Chrome 直开=已登录；跨机走各自 token URL 亦然。
- 优点：实现最小（一行 window.open）、token 不进 GUI DOM、聊天页全功能（朗读/CDP/
  通知）原生可用。
- 缺点：离开对话界面（要切标签回来）。
- **推荐一期**：与面板现役跨机行为同构，零新坑。

### 方式三：selftest 外开链（aiyayi://open-external 深链）

- 现状：vc20 建立、vc24-28 打磨：u= b64url（vc27）→ 深链进 MainActivity → token 预检
  （HEAD 不跟随 303；401/403 拦截提示"回壳内点标签拿新地址"）→ 303 且目标是
  127.0.0.1:3092 时两步 Intent（先 /?token= 种 cookie，300ms 后开干净 /）（vc28 ②）。
- 适用：目标是把页面拉进**系统 Chrome**（APP 外）时。但 GUI 对话界面本身跑在
  Chrome/WebView 里，从 GUI 里再拉 Chrome 开同机页面=多一次跳壳，同机场景 URL 本来
  就能 window.open；跨机场景 window.open 直开远端 URL 同样通（cookie 在远端域）。
- 残留价值：**跨机+WebView 限制场景**（若 GUI 跑在 APP WebView 里且 WebView 拒绝
  window.open 弹窗，才需要借深链出壳）。iph 本机 GUI 在 Chrome/系统浏览器，用不上。
- **备而不用**：插件一期不做；若装机发现 WebView 拦 window.open，再按 vc24-28 链
  补 `aiyayi://open-external?u=<b64url>` 出口（前端只需拼 URL，壳侧代码现成）。

### 推荐

一期=方式二（window.open + same 分流本窗直跳），二期可选=方式一浮层、方式三出壳链。
面板 /dsh 标签视图（iframe 池）仍是"面板内多机切换"主场，GUI 卡片是"对话中速达"入口，
两者不互相替代。

## 4. 原型（已实现并验证）

### 4.1 端点+原型页（launcher-patch.py，三份一致）

- 生产：apps/launcher/apk/assets/rootfs/launcher-patch.py（AY_DSH_GUI_ORIGIN=3090）
- 自测：apps/selftest/apk/assets/rootfs/launcher-patch.py（=3092）
- PWA：apps/launcher/pwa/launcher-patch.py（同生产）
- 手法：launcher-patch 由 launcher.py 主入口 `exec(globals())` 加载（launcher.py
  L4046 钩子，报错不挡启动），区块内整体替换 `LauncherHandler.do_GET/do_OPTIONS`
  （与既有内容①覆盖 `_cmdline_is_second_instance_now` 同手法），原路由未命中时
  原样回落——不动三份 launcher.py 一字。
- **验证记录（2026-12-08 00:20，隔离实例 3411 端口，/tmp 拷贝件，零碰现役）**：
  - `GET /api/remote/devices` → 200 + `A-C-A-O: http://127.0.0.1:3090` + 两条假设备
    （同机 same=true / 跨机 same=false 判据正确，token 在响应体、不在头/路径）
  - `OPTIONS /api/remote/devices` → 200 + CORS 预检头
  - `GET /dsh-jump` → 200 text/html，含 fetch 逻辑与「回控制台」按钮
  - 回归：`/`（面板主页 200）、`/api/config`（200）、未知路径（404 JSON 原样）
  - 临时实例已杀，/tmp 环境不落盘敏感值（token 用 TESTTOKEN 假值）

### 4.2 GUI 插件（一期实施件，骨架在方案内，未写）

位置：`/root/.dsh-launch/profiles/web/node_modules/aiyayi-remote-jump/`（新包），
package.json 声明 `"dsh": {"client": {"inject": ["slots","locale"], "platform": "web"}}`；
client 半边 `ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
  name: 'sidebar.footer.action', id: 'aiyayi-remote-jump', ...}, RemoteJumpRow))`。
组件：拉 devices→渲染标签（wide 显名称、窄显圆点）→点击 same?location.href:window.open。
**未写的原因**：client 插件需要重启 GUI 页面/引擎侧 reload 才生效（红线：本批不重启
任何引擎）；且 slots 类型包（dsh-client-ui-slots）实体不在盘上，import 需从 dist
bundle 侧写、装机时联调。骨架已在上文说清，实施是装机批的活。

## 5. 预估改动面

| 件 | 文件 | 量 | 状态 |
|---|---|---|---|
| 端点+原型页 | launcher-patch.py ×3 | +190 行/份 | 已写+已验证 |
| GUI 插件包 | profiles/web/node_modules/aiyayi-remote-jump/（装机位）或仓内 apps/web-plugin/ 源 | ~150 行 | 骨架已定，未写 |
| GUI 插件声明 | profiles/web/cordis.patch.yml 追加一条 insert | +6 行 | 未动 |
| （可选）逐台设备数据 | APP 侧 deviceCard 点击→syncRemoteHostToPanel 扩展 | ~40 行 | 远期 |

部署顺序（等并行线收工+重启窗口）：launcher-patch.py×3 随 APK/热修下发 → 面板重启
（patch 生效）→ GUI 插件落 profiles → GUI 页面刷新（client bundle 重拼）。

## 6. 风险与对策

1. **token 跨设备/跨端点怎么过**：不新发明。面板 owner-only（127.0.0.1 绑定）+
   GET /api/config 已带 token 的既有口径；新端点只是把同一批值换个形状出，CORS 限定
   GUI 单源。聊天页登录靠 `?token=`→303→dsh-auth cookie（vc25 实锤），浏览器自持。
   **绝不把 token 交给引擎代理**（GUI 插件直连面板 loopback）。
2. **跨机设备（LAN/公网）**：window.open 直开远端 URL，cookie 在远端域自持；无需
   APP 壳参与。远端 URL 失效（token 换代）→ 聊天页 401 文案自带指引（回面板标签
   点一下刷新拿新地址——面板 tabsInit 每次重取 instance_url）。
3. **CORS 源写死**：AY_DSH_GUI_ORIGIN 常量按世界分（3090/3092），若未来 GUI 走
   域名/公网访问，需把面板 BIND_HOST 与 CORS 同步放宽——届时 owner-only 前提要
   重新论证（本批不做）。
4. **并行线**：本批全部改动落在 launcher-patch.py×3（干净文件）+docs/ 新文件；
   三份 launcher.py 与 Java 脏文件一字未碰。launcher-patch 报错不挡启动（try 包裹），
   部署风险≈0。
5. **插件生态兼容**：sidebar.footer.action 是官方声明槽，list 型多占用安全（设置行
   旁并排）；不做 DOM hack、不打 CSS 补丁，跟随官方升级。

## 7. 验收清单（部署批）

- [ ] 临时实例已验：端点/CORS/原型页/回归（✅ 2026-12-08 已做）
- [ ] 现役 3091 部署 patch 后 curl /api/remote/devices 返回真设备（含自家 3090 runtime 条目）
- [ ] /dsh-jump 页在手机 Chrome 点卡片：自家环境直跳 3090 聊天页（token 303 登录）
- [ ] GUI 插件装机后侧栏底部出现设备标签，点击行为同上
- [ ] 3092 世界（selftest）同套验收（CORS 源=3092）
