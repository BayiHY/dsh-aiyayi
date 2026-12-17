# 娅伊面板（com.aiyayi.launcher）

DSH-Go 蒸馏版的第一块拼图：自带 APK 壳 + ADB 保活模块。引擎用官方 `@deepseek-ai/dsh`，
壳/面板/操控服务全自有。

## 产品定位

**娅伊面板 = "DSH-Go 蒸馏版"**：引擎用官方 @deepseek-ai/dsh，壳/面板/操控服务全自有。

【引擎获取三级探测（未来模块，v0.3+）】
1. **探测已有安装**：依次探测 `/opt/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js` 存在性
   （以及其他已知安装位）→ 有则复用，起实例只指定 `--port` 与独立 `DSH_HOME`；
2. **有 proot+node（>=24.9）但无引擎**：bootstrap = `npm i @deepseek-ai/dsh` 到 DSH-Go 同款
   默认目录布局（`/opt/dsh`），registry 用 npmmirror；
3. **全新设备（无 proot/node）**：完整自举 = DSH-Go 首跑初始化逻辑的蒸馏复刻
   （检查单文档另出：`/sdcard/1/dsh/docs/202611281650-DSH-Go首跑初始化环境逻辑.md`，
   写好后在此链接），这是终局形态。

**版本边界声明**：v0.2 的 APK **不含引擎也不含 proot/node**——它依赖 DSH-Go 提供的 proot
环境（面板 3081 也在里面）。蒸馏版完全独立自举是终局路线，不是当前版本的承诺。

## 版本

| 版本 | 内容 | 大小 |
|---|---|---|
| v0.1 | 纯 WebView 壳（工具链验证） | 16.5 KB |
| v0.2 | 壳 + ADB 保活 + 本地桥 + 动词集 v1 | 3.7 MB（**装机闪退，见事故记录**） |
| v0.2.1 | v0.2 + FGS type 崩溃修复 + 崩溃日志兜底 + 错误页文案修正 | 3.7 MB |
| v0.2.2 | 装机运行版（父会话侧同源构建） | 3.79 MB |
| v0.3.0 | + 账号登录 + 设备列表（原生 AccountActivity，console API） | 3.80 MB |
| v0.3.1 | + 知乎 OAuth 轮询流 + ADB 绑定卡（本 APP 服务管理） | 3.81 MB |
| v0.3.2 | + OAuth 排障包（全响应日志落盘/Chrome UA/expired 自动重启） | 3.81 MB |
| v0.3.3 | + OAuth 循环修复 + WebChromeClient + scheme 拦截（账号页） | 3.81 MB |
| v0.4.0 | P1：serverUrl 可配置 + providers 动态登录方式 + 解析失败落盘 | 3.81 MB |
| v0.4.1 | 授权"成功无状态"根修（localStorage 收割）+ 删悬浮账号按钮 | 3.81 MB |
| v0.4.2 | 删邮箱密码登录（认证只留知乎 OAuth 扫码）+ 绑定状态行 + 悬浮「朗读」按钮 | 3.81 MB |
| v0.4.3 | ADB 配置卡落地（配对/连接/自动重连/状态行）+ tcpip 5555 保活 + status.json 常写修复 | 3.81 MB |
| v0.5.0-alpha | 环境自举 A 批（RuntimeExtractor/EngineManager/GuestSetup） | 4.4 MB |
| v0.5.1 | 指纹修复（压缩流锚点）+ verify 进度 + 权限/日志 + 悬浮全撤 + 面板 scheme 入口 | 4.47 MB |
| v0.5.2 | 读屏之眼（AiyayiA11yService）+ 桥 16 工具对表 + 完成判据修复（Bug1/Bug2 同根） | 4.49 MB |
| v0.5.3 | 朗读开错门修复（target=runtime）+ OAuth 假过期 + 配对超时/可见性 | 4.49 MB |
| v0.5.4 | 配对弹窗 setView 断链修复（lead 读屏靶心）+ 环境未运行插页 | 4.49 MB |
| v0.5.0-alpha | **环境自举 A 批**：检测 DSH-Go → 流式 sha256 校验直取 rootfs → 解包落位 → proot 拉起自家引擎 3090/面板 3091 | 4.47 MB |

交付位置：`/sdcard/Download/DSH-Go/娅伊面板-v0.3.0.apk`（装机用这个；旧版保留对照）。
v0.5.0-alpha 交付位置：`/sdcard/Download/DSH-Go/娅伊面板-v0.5.0-alpha.apk`。

## v0.5.0-alpha：环境自举 A 批（2026-11-29 夜班，过渡路线落地）

> 过渡路线（李浩 2026-11-29 01:13 拍板）：从已装的 DSH-Go base.apk 直取 rootfs 拉起娅伊自己的全套环境，**本机一次性**（DSH-Go 卸载即废）；产品主线仍是下载路线（后续批次）。侦察证据与启动模板见 `docs/夜班台账-淘汰DSHGo.md`。

### 用户视角：首次拉起怎么用

1. 装上 v0.5.0-alpha（与 v0.4.x 同签名，直接覆盖安装，数据保留）。
2. 打开 APP：如果本机没拉起过自家环境，先看到**环境自举页**（不是面板）。
3. 点「拉起环境」——只有你点了才开始，APP 绝不静默自动跑。
4. 等：校验约 10-20 秒 → 解包约 3-6 分钟（780MB，31603 条）→ 自动拉起引擎（token 预算 180s）→ 成功自动进面板。
5. **流量 = 0**：全程读本机 DSH-Go 的 APK（233MB 构建物），不解压不下载。
6. 失败了：看错误行 + `Download/DSH-Go/engine-boot.log`（黑匣子，token 已打码）；修正后点「重试」从校验重新来，不影响已写好的部分。
7. 之后每次打开 APP 直接进面板（rootfs.version 判定，不重复自举）。要重来：清 APP 数据或删 `Android/data/com.aiyayi.launcher/files/runtime/`。

### 拉起了什么（A 批范围）

- **自家引擎实例**：DSH-Go rootfs（解包到 APP 私有目录）+ 独立 `DSH_HOME=/root/.dsh-launch`，引擎端口 **3090**、面板端口 **3091**——四服务 3080/3081/3082/52123 零接触，与 DSH-Go 原生实例并存互不干扰。
- **面板**：launcher.py（源码仓 pwa 同一份）部署进新环境跑在 3091；受管实例经它 `/api/start` 拉起（红线闸门已放行本实例形态，见 launcher-patch.py）。
- **TTS 桥**：edge_tts_server_stream.py 进新环境，profile.d 钩子幂等自启（判活两行，防自唤醒风暴）。
- **credentials 骨架**：`.credentials.yaml` 只建结构不填值；**API key 迁移是 B 批**（本批拉起的实例未配模型 key，对话要在 DSH-Go 侧或等 B 批）。

### 技术要点（给下一棒）

- **targetSdk 28**（本批从 33 降）：proot 要从私有目录 exec guest ELF，API 29+ W^X 拒绝——DSH-Go 本身就是 28（dumpsys 实测）。
- **`<queries>`**：Android 11+ 包可见性，声明 `io.github.ccch1mneyyy.dsh_app` 才能拿到对方 sourceDir/nativeLibraryDir。
- **抽取链**：ZipFile → XZInputStream（默认构造，8MiB 字典自动适配）→ 流式 sha256 对 manifest.rootfsSha256 → 全过才 TarArchiveInputStream 落位（staging→rename，越界条目拒绝）。进度回调节流每百条一次。
- **proot 四件套**：自家 jniLibs 主源（打进 APK，sha256 对 manifest.jniLibs 权威锚点）+ DSH-Go nativeLibraryDir 兜底。
- **launch argv**：manifest.launch.argv 52 项逐项照抄；改动仅四处——DSH_HOME 换 /root/.dsh-launch、端口 3090、--patch 换 ai.patch.yml、命令尾加 launcher 白名单标记串。
- **A 批不挂 aiyayi-bridge/auth overlay**：ai.patch.yml 只带 plugin-manager registry 兜底；桥件挂载依赖 import map 槽位（B 批决策）。/var/lib/dsh-app/phone/bridge.json 转写成 relay.cjs 认的形状（abstract 键，2026-11-29 读 live relay.cjs 坐实）。

### 静态验证（三绿）与边界

- 编译+签名 PASS（同 keystore 覆盖兼容）；badging：versionCode 13 / v0.5.0-alpha / targetSdk 28 / queries 节在。
- dex 核对：六个新类全在，xz/commons-compress 依赖打进，无 bak 残留。
- 抽取/校验逻辑 proot 侧单元演练过（台账附件脚本 MATCH；launcher.py 闸门/补丁函数/正式 cmdline 三连演练过；3091 面板起服+status 实测过）。
- **运行时真机验证留给装机**（sha256 校验/解包/token 捕获/面板加载全链在真机走通才算 A 批收口）。

## v0.3.0：账号登录 + 设备列表（装机联调第一层）

### 规格
- **AccountActivity**（原生，非 WebView）：登录页（邮箱+密码+错误行）↔ 设备列表页（TokenStore 有 token 即列表态）自动切换；退出登录清 token。
- **ApiClient**：base `https://dsh.r2049.cn`；POST `/api/v1/auth/login`、GET `/api/v1/devices`（Bearer）。401 → 单次 refresh 重试（`/api/v1/auth/refresh`，v0.3 预留，refresh 端点真实形态待实测）。
- **TokenStore**：AndroidKeyStore AES-256-GCM 手工实现（等价 EncryptedSharedPreferences，少一个依赖），iv:ct hex 存 prefs。
- **入口选择与理由**：原生悬浮「账号」按钮（右下角圆角胶囊）而非 `aiyayi://account` scheme——面板 WebView 内容属 PWA 侧（红线：不改 PWA），scheme 拦截要动 WebView 的 shouldOverrideUrlLoading 行为；原生浮层零侵入，WebView 逻辑零影响。
- 权限：不加（INTERNET 已有）。

### API 协议探测实锤（2026-11-28 失败响应取证，无凭据未真调）
- 错误 envelope：`{"error":{"code","message","requestId","retryable","details"}}`，HTTP 422 校验失败 / 401 AUTH_REQUIRED。
- login 必填 `body.email`+`body.password`（JSON）；devices 必需 Bearer。
- 响应成功字段名（accessToken/refreshToken/items 内字段）**未实锤**——解析器做了 camelCase/snake_case 双拼写容忍 + `data` 包裹层容忍，真实登录后按实际响应收窄并回写 README 字段映射表。

### 字段映射表（响应 → UI；⚠ 待真实登录实测校准）
| 响应字段（规格口径） | UI 元素 | 容忍拼写 |
|---|---|---|
| items[].name | 设备卡标题（粗体白） | deviceName/display_name/id |
| items[].online | 状态点（绿#3DDC84/灰#5A6274） | 字符串 "true"/"false" |
| items[].platform | 卡片右侧灰字 | os/type |
| items[].clientVersion | 卡片第二行 "v…" | client_version/version |
| items[].lastSeenAt | 卡片第二行 "最近活跃 …" | last_seen_at/lastSeen |
| accessToken | TokenStore（Keystore 加密） | access_token |

### UI 风格（与面板统一）
底 #101623 / 卡 #182031 / 文 #E6EAF2 / 次 #8A93A6 / 强调 #4C8DFF / 在线绿 #3DDC84 / 错误红 #FF5C5C；直角小圆角(4-6dp)、紧凑间距、小字号（12-15sp）。

### 验证深度声明（诚实边界）
静态三绿：apksigner verify PASS、badging（versionCode 5 / versionName 0.3.0 / AccountActivity 注册 / label 图标对）、dex 字节核对（AccountActivity/TokenStore/ApiClient 类 + API URL + refreshToken 常量全在）。
**运行时未验证**：真实登录、token 存储/恢复、设备列表渲染、401 refresh——等用户实测。已知风险：登录成功响应字段名是猜的（多拼写容忍兜底）；refresh 端点未探（401 重试可能失败返回 401 原样）。

## v0.3.1：知乎 OAuth + ADB 绑定卡（2026-11-28 交付）

### 知乎 OAuth（轮询版，协议考古实锤）
流程：providers → **qr/start**（不是直连 start！实测 GET /oauth/start 是 303 cookie 流程，APP 拿不到 token；qr/start 才返回 JSON `{qrId,scanUrl,expiresIn:600}`）→ OAuthWebActivity 内嵌 WebView 开 scanUrl（303→知乎授权页）→ 授权完成回调落 dsh.r2049.cn 域 → WebView 检测域名自动收工 → AccountActivity 轮询 `qr/status?qrId=…`（2.5s 间隔、120s 上限）→ completed 拿 token 入 Keystore（与密码登录同存储）。
- 探测实锤：providers 200 实锤（zhihu/github/google/qq 四家，qrStartUrl 相对路径）；qr/status 200 实锤返回 `{status:"expired"}`（qrId 失效形态）；completed 形态与 token 字段名**待真实授权实测**（解析器多拼写+statusClass 分类容忍：completed/failed/waiting）。
- 轮询版 vs Custom Tab 深链回调：深链要动 manifest scheme + 官方回调 URL 配置，v0.3.2 再评估。

### ADB 绑定卡（方向性修正，README 留痕）
简报原案「APP 经桥 exec 调 proot 的 mc_adb」**方向不通**：桥动词是 proot→APP 单向（APP 的 exec 经 ADB 在手机侧执行，调不到 proot 侧工具）。v0.3.1 实现为 **APP 管自己 in-process 的 AdbKeepService**（`AdbKeepService.sharedAdb` 静态句柄）：状态行（已连接/已配对待连/未配对+上次错误）+「自动重连」开关（prefs，on=enable off=disable）+「一键连接」（enable+刷新状态）。proot 侧 mc_adb 永续归 proot 面板逻辑（mc_adb 也尚未固化进 toolbox.json——16 工具无 adb 条目，该说法待纠）。

## v0.3.2：OAuth 排障包（2026-11-28，装机授权失败后按日志校准）

装机反馈 v0.3.1 授权失败（具体形态未明）。四项可疑点与处置：
1. qr/status completed 字段名是猜的 → **全响应原文落盘** `oauth-debug.log`（App filesDir + Download/DSH-Go 双落点）：qrStatus 每次响应 http 码+body 800 字符、poll 分类结果、completed-无-token 场景打 parse-fail 标记——用户复测一次即拿到真实形态。
2. 知乎可能反 WebView UA → UA 去掉 "; wv)" 伪装标准 Chrome（日志记 ua）。
3. 回调收工判定 → onPageFinished/shouldOverrideUrlLoading/onReceivedError 每个 URL 全落盘（含 err 描述）。
4. qrId 600s 过期 → status 返回 expired 时**自动重新 qr/start**（提示"二维码已过期，正在重新生成…"，不复活旧 qrId，重启轮询只允许一次 allowRestart 防死循环）。

## v0.3.3：OAuth 授权循环修复（2026-11-29）

装机实测：授权完成回登录页又被跳回知乎页——循环。根因【坐实，我自己的代码】：
v0.3.2 的 expired 自动重启（pollOauth 里 failed+expired 分支直接 startZhihuOauth() 拉起授权页）
+ 回调 URL 实测带 /api/v1/auth/oauth/callback?code=… 被 v0.3.2 收工条件
`!u.contains("/api/v1/auth/oauth/")` 挡住永不 finish → status 过期 → 自动重启 → 循环。
教训：v0.3.2 交付时我就标注过"自动重启"，父会话也没拦——设计缺陷在评审时通过，
装机才暴露。两处修复+三处防御：
1. **expired 不再自动开授权页**（只提示手动点按钮重试——授权页必须用户主动发起）；
2. **收工判定放宽**：落回 dsh.r2049.cn 域即 finish（回调带不带 /oauth/ 路径都收工）；
3. 轮询防重入（oauthPollRun 标志）+ 拿到 token 立即停轮询 + onDestroy 停轮询。
其他：WebChromeClient 补上（v0.3.3 积压项）；aiyayi://account scheme 拦截 5 行
（绑定卡简化按钮的载体，父会话说不用带——但不拦按钮在 WebView 里失效，最小实现可撤）。

## 面板绑定卡终局简化（同批，PWA 侧 apps/launcher/pwa/launcher.py 仓内已改）

用户拍板：绑定卡只留"账号状态显示 + 打开账号设备页按钮"。改动：删"①登录 Remote 账号↗/
②在控制台操作设备↗"两按钮与对应 JS（openRelayConsole 移除）；按钮改发 aiyayi://account
（APK 内=scheme 拦截跳原生 AccountActivity；浏览器环境 1.2s 后退回官方云控制台）；
两条腿声明写进卡内文案：账号设备=原生页看（/api/v1/devices 账号维度），面板标签条=只管
局域网 token URL 设备，账号设备进不了 WebView 标签条（relay 协议边界，除非"家里机跳板"）。
**运行位 /root/workspace/aiyayi-launcher/launcher.py 未动**（红线），仓内改动随收官推送提交、
下次面板发版时同步运行位。

## v0.4.0：P1 serverUrl 可配置（2026-11-29，功能里程碑）

1. **服务器地址可配置**：登录页顶部"服务器地址"输入框（默认 https://dsh.r2049.cn，可改自建
   relay），失焦保存；换 server 即清 token（各服务器独立登录态，对齐 DSH-Go
   relay_login_sheet 交互）。存储 prefs `account/serverUrl`，ServerStore 统一读写。
2. **登录方式动态探测**：进入登录页/换 server 后 GET {server}/api/v1/auth/oauth/providers——
   探测到 zhihu=显示"知乎扫码授权登录"按钮；探测失败或无 zhihu（自建 apps/server 兜底场景）
   =只显示邮箱密码表单。providers 错误与探测结果落 oauth-debug.log（providers-err/providers）。
3. **设备列表**：GET {serverUrl}/api/v1/devices（Bearer），解析三重容忍不变；解析失败原文
   落 oauth-debug.log（devices-parse-fail，复用黑匣子）。
4. **自建 relay 指引**：服务端=本仓 apps/server（部署后地址形如 http://IP:端口，填进服务器
   地址框即可；登录方式按其 providers 接口实际返回）。ApiClient 所有请求 BASE(ctx) 动态取。

验证深度：静态三绿 + 无凭据协议探测（envelope 2026-11-28 实锤口径）；真实登录/自建 server
对接/设备列表渲染运行时验证等用户实测。P2/P3 等 P1 实测过再排。

## v0.4.1：授权"成功无状态"根修（2026-11-29，协议考古定论）

装机日志（oauth-debug.log 实证）：用户授权**成功**（callback 带 authorization_code →
qr-complete 页 → 正常收工），但轮询全程 expired → 界面停在未绑定。
根因【坐实】：**qr/status 对 APP 不可用**——fresh qrId 立即查也回 expired（三种 id 形态、
cookie 会话、provider 参数全试过）；官方网页版 chunk 根本不引用 qr/status（它走
startUrl 303 + cookie 会话，无轮询）。token 交接真身=callback 后 /app 页
localStorage["dsh.remote.accessToken"]（网页版 JS 常量实锤，camelCase）。

**v0.4.1 修复（主通路替换）**：OAuthWebActivity 检测到授权终态页（qr-complete / /app）
→ 导航到 /app → evaluateJavascript 读 localStorage["dsh.remote.accessToken"/refreshToken]
→ 经 Intent 回传 AccountActivity 直接入 Keystore（不再依赖 qr/status；旧轮询降级为
退路观察）。加 onResume 兜底判 token（反馈①防御链）。

其他：悬浮「账号」按钮删除（反馈②，入口统一走面板绑定卡 aiyayi://account）。
验证深度：静态三绿 + 协议考古链全实锤；localStorage 收割需真实授权一次验证（下次装机实测）。

## v0.4.2：认证收敛 + 绑定状态 + 悬浮朗读（2026-11-29，用户决策落地）

### 1. 删邮箱密码登录（认证只留知乎 OAuth 扫码绑定）
用户决策（2026-11-29 凌晨）：官方云注册要邀请码、账号池封闭，邮箱口令登录是多余口子还多存
一份密码——删。改动：
- **AccountActivity**：删邮箱/密码输入框、「登录」按钮、doLogin() 提交链（buildLogin →
  buildAuth 重写，loginBox/loginError 字段更名 authBox/authError）；登录区只留服务器地址
  输入框 + 「知乎扫码授权登录」按钮（providers 探测到 zhihu 才亮）。
- **ApiClient**：删 `login()` 方法（POST /api/v1/auth/login 整段）；refresh、Bearer devices、
  TokenStore 全保留。顺手修一处：401 refresh 重试后的 devices 重调用原来用已废弃的 BASE
  常量（换过 server 后会打错地址），改 BASE(ctx) 动态取。
- **自建 server 无 zhihu**：不再回退邮箱密码表单，显示「此服务器未开放知乎登录，无法绑定
  （未开放 OAuth 时不再提供密码登录）」提示（noProviderHint）。
- oauth-debug.log 黑匣子逻辑不动。

### 2. 绑定状态行（用户实测反馈：绑定成功后没地方看状态）
设备列表页头部下加一行：「绑定状态：已绑定（知乎 OAuth · {serverUrl}）」——token 存在即
已绑定（TokenStore.has），refreshState 时刷新，不展开新功能。

### 3. 悬浮「朗读」按钮（复刻 v0.3.0 悬浮账号按钮样式，右下角）
行为链：点按钮 → GET {panelUrl()}/api/instance_url（面板动态端口，返回带 token 的引擎
直达地址，字段名 url 实锤）→ ACTION_VIEW 打开，setPackage("com.android.chrome")；
Chrome 不在去掉 setPackage 走系统选择器；API 失败兜底①=WebView 当前地址；再兜底②=panelUrl()。
之所以不直接开 WebView 当前地址：用户要的是 3082 引擎页的朗读开关，而 WebView 可能停在
3081 面板页，/api/instance_url 拿到的才是带 token 的引擎直达地址。WebView.getUrl() 在
UI 线程调（后台线程调 WebView 方法会崩）。

验证深度：静态三绿（javac+apksigner verify PASS / badging versionCode 11 全对 / dex 字节
级核对：auth/login、邮箱密码表单串、doLogin/buildLogin/showLoginError 零残留，OAuth 链路
类与字符串齐全；dex 中 password 字样仅剩 bouncycastle 库常量，与登录无关）；签名证书
SHA-256 与 v0.4.1 一致（覆盖安装兼容）。运行时验证等用户装机实测。

## v0.4.3：ADB 配置卡落地 + 5555 保活分支（2026-11-29，夜班第二批）

用户实测反馈"ADB 配置在 APP 里没实现"——v0.2.x 的 ADB 栈（AdbKeepService FGS/AdbManager
pair+connect+30s 兜底循环/AdbKeyStore 身份自管）一直在，缺的是 UI 入口与几处缺口。本批补 UI、
不重造：

1. **MainActivity 加「ADB 调试」卡**（左下角，WebView 壳层悬浮，不动 AccountActivity 的旧卡）：
   状态行（读 AdbKeepService.sharedAdb 实时快照：未配对/已配对·待连/已连接 host:port，
   附无线调试开关态与 lastError，3s 节拍刷新）；「配对」弹窗（IP:配对端口+6 位码，端口留空
   走 mDNS _adb-tls-pairing 自动发现）；「一键连接」（手动地址可空=自动链）；「自动重连」
   开关（prefs "adb/auto"，默认开，enable/disable AdbManager）；手动地址输入框。
2. **AdbManager 补缺口**：
   - 手动 connect/pair 原硬编码 127.0.0.1——本机 adbd 只监听 wlan0（2026-11-28 实测口径），
     回环永远失败。改 connectOnce(manualAddr, manualPort) + pair(code, host, port)，支持
     真实 IP；地址归一 splitHostPort（"host" / "host:port" 两形态）。
   - **上次成功地址缓存**：连上即写 prefs "adb/lastHost"+"lastPort"，下次连接优先用。
   - **保活模式双分支**：prefs "adb/mode" = tls（默认，mDNS 无线调试）/ classic5555；
     tcpipActivate(port) 经**当前已连接会话**发 "tcpip:5555" 服务请求，adbd 转经典 TCP 监听，
     无线调试开关关掉也保持连接。**重启手机失效需重新激活**（adbd 回 USB 模式）——卡片文案
     如实写此边界，不承诺永活；MIUI 划卡 force-stop 会停保活，重开即可。
3. **status.json 常写修复（11-28 19:19 设计缺口）**：原来 onCreate 只在已配对时才起 30s
   兜底循环——未配对手机状态文件永不落盘，proot 读不到健康度。现在无条件起循环+立即写一次
   （循环内自判 notPaired 只写状态不重试连接）；writeStatus 增加 addr 字段（已连接端点）。

验证深度：静态三绿 + dex 字节级 ALL-GREEN（v0.4.2 删除项零回流 + v0.4.3 新增串全在 +
签名证书 SHA-256 三版一致）；tcpip:5555 真机端点活性已由 proot 侧 mc_adb 连通坐实
（192.168.0.106:5555 state=device）。运行时验证（APP 内配对/连接/保活切换）等用户装机实测。

## v0.5.1：修复批（2026-11-29，诊断定案落地）

诊断依据：`/tmp/app-crash-diag-report.md`（app-crash-diag 完整取证，2026-11-29 CST 晨）。

1. **指纹修复（主案，最高优先）**：RuntimeExtractor 校验哈希对象从解压流改回**压缩原始流**
   ——v0.5.0-alpha 先过 XZInputStream 再 update，量的是解压后 tar 流；manifest.rootfsSha256
   锚定 xz 压缩流（实跑：压缩流 155,637,032B/39c974c5…==manifest，解压流
   805,877,760B/9c3385f7…≠manifest），"对方包不一致"系 APP 量错对象。本版与
   docs/夜班附件-流式抽取校验脚本.py 逐行对齐：先对压缩流 update 完整校验，通过后才建
   XZInputStream 解包；r.bytes 口径同步改压缩字节数；expect/got 前 16 位。
2. **verify 进度回调**：校验循环每 4MB on("verify")——v0.5.0 校验期零更新，UI 停
   "准备中"十几秒才突然失败。
3. **权限+日志**：MainActivity 首启主动 requestPermissions(READ/WRITE_EXTERNAL_STORAGE)
   （拒绝不阻塞）；EngineLog 落盘反序——filesDir 为主落点（必成），Download 尽力，
   Download 失败本身记一条进 filesDir（含原因，不再静默吞——诊断 §1.5 日志不可达根因）。
4. **v0.4.3 显示问题防御修复**：panel-port.json 读取重试 3 次×1s（launcher 重启竞态窗口，
   诊断 §3①旁证）；WebView 补 CookieManager.setAcceptThirdPartyCookies+setAcceptCookie
   （iframe 嵌 3082 登录态 cookie 立不住=高概率根因 §3③）。
5. **UI 整改（李浩晨间定稿戒律）**：悬浮控件全撤（v0.4.2 朗读钮/v0.4.3 ADB 卡删除），
   壳层回归纯净 WebView。朗读→面板控制台页 aiyayi://read（APK 拦截走原 instance_url→
   Chrome 逻辑）；ADB→独立原生页 AdbActivity（卡片整体迁入，入口 aiyayi://adb）。
   一键连接策略：127.0.0.1:5555 第一顺位（诊断 §4 实测 tcpip 模式回环真通，免疫 IP 漂移），
   LAN 降为手动输入，mDNS/缓存链保留。
6. **面板侧**：launcher.py 控制台页加「朗读 ↗/手机调试 ↗」两按钮（scheme 形式，浏览器打开
   无动作）；运行位已同步（备份 launcher.py.bak-pre-v051-004950）+ 重启 3081（curl 200 +
   按钮内容验证）。

验证深度：静态三绿 + dex ALL-GREEN（MainActivity 悬浮件专属文案零残留、AdbActivity 功能
文案/压缩流校验串全在、签名证书 SHA-256 与历史各版一致）；哈希 procedure 与夜班附件脚本
同锚点（压缩流/155,637,032B/39c974c5…）。运行时验证等用户装机实测。

## v0.5.2：读屏之眼 + 完成判据修复（2026-11-29，无障碍接管批）

### 1. AiyayiA11yService（自家读屏，替 DSH-Go PhoneA11yService）
自研口径（许可红线：DSH-Go 是 AGPL——不反编译不读字节码，按 Android 官方文档自研；协议
来源=自家插件面对的 mcp__phone__* 活桥黑盒 tools/list 捕获）。设计要点：
- 按需订阅：只听 TYPE_WINDOW_STATE_CHANGED（screenId 轮转+快照失效），feedbackGeneric
  不发声不震动、flagDefault 无焦点框（蓝圈教训）；事件回调零重活。
- screenId 机制：窗口切换即 seq++（"s7" 形），快照与元素编号只在本屏有效；tap/type/scroll/
  collect 带过期 screenId 即拒（stale-screen）；动作后主动轮转+失效。
- 节点树读取 500ms 缓存节流；截图 takeScreenshot API 30+（26-29 如实报不支持），落
  /sdcard/1/dsh/tmp/last_shot.jpg。
- 能力：读屏快照（id/text/cls/clickable/editable/bounds/vid）、节点点击+坐标手势兜底、
  手势滑动、ACTION_SET_TEXT 输入（API 33+ submit 走 IME ENTER）、全局键（back/home/
  recents/notifications）、collect 滚动收集去重（until 命中即停）。

### 2. 桥 16 工具对表（proot mcp__phone__* 零改动换桥）
PhoneBridgeServer tools/list 重写：16 工具（android_shell/apps/open/intent/notify/clipboard/
screen/collect/tap/type/scroll/key/tap_xy/handoff/diagnostics/calendar_list）名称/参数/枚举/
required 与捕获件逐一一致（对表存档 docs/桥动词对表-v0.5.2.md，16/16 全中）。自有动词
（probe/status/exec/audit.*）并行保留。新实现：open（LaunchIntent）、intent（8 类事务：
alarm/timer/dial/sms_draft/share/navigate/settings/calendar，日历直写失败转编辑页草稿）、
clipboard、handoff（通知接手）；diagnostics/calendar_list 读侧占位待 B 批。无障碍动词全部
经 runVerb 统一进审计日志（append-only 红线）。

### 3. Bug1 完成判据修复（卡死根因，与 Bug2 同根）
诊断定案：「拉起环境」进度满格后卡死=完成判据在等 bridge socket connected=true，但 A 批
设计就不挂 aiyayi-bridge（import map 槽位未供，判死在案）——判据等一个永远不会来的信号。
修：完成判据改为「引擎 web 可达（3090，401/200 均算活）+ token 捕获成功」即开载（3091
面板可达则载面板）；bridge connected 降级为引导页状态信息行（"桥接：B 批接入"），绝不阻塞。

### 4. Bug2 备案（写链未通，防线保留）
裁决改写：panel-port.json ts=00:51:12 系主环境 v0.5.1 面板重启自写，新环境清白（21 分钟
未碰共享文件）——不是"新环境写了共享文件"，是"运行时写链未通+下游判据等不来的信号"，
与 Bug1 同根（A 批故意断开的链，下游还有判据在等）。防线双保险保留：guest launcher
config 钉 3091 + launcher-patch AY_SKIP_SHARED_PORT_FILE 跳共享写（v0.5.1 装机包 assets
已核实在包）。

交付物：娅伊面板-v0.5.2.apk（versionCode 15）；无障碍迁移命令清单
docs/无障碍迁移命令清单-只备不执行.md（执行等李浩口令）。验证深度：静态三绿 + dex
ALL-GREEN + 桥动词对表 16/16；无障碍真机行为/迁移迁移效果等装机实测。

## v0.5.3：装机反馈修复批（2026-11-29，四案一锅端）

### 案1 朗读开错门（实锤修复）
朗读经 /api/instance_url 拿到的是当前对话实例（45973）不是新环境 3090——目标选错。修：
- 面板 launcher.py：`/api/instance_url?target=runtime` 新分支——从实例日志找 **3090** 端口的
  `dsh web: …?token=` 行（新环境专用端口判据），拼带 token 的 3090 地址；无 target 维持现行为；
  新环境未拉起如实返回 `{ok:false, error:"新环境未拉起…"}`。
- APK openReadAloud：带 `target=runtime` 请求；`ok=false` 时 **toast 如实转告**，绝不再静默
  开错门；兜底链（WebView 当前地址/panelUrl）仅保留给网络类异常。

### 案2 OAuth 假过期（实锤修复）
完成知乎授权回到 APP 却报"二维码过期"——harvest 空/判定未认出成功形态，兜底误报。修：
- OAuthWebActivity harvest：首读延迟 1s（给 SPA 一拍落 storage），未取到则 1.5s×3 次重读，
  每次读落 oauth-debug.log（read1/read2/read3 带原文）；三次仍空也如实回传。
- AccountActivity：RESULT_OK（已落官方终态页）但无 token → 报「授权已完成，但令牌未获取到
  （请在网页端确认登录后重试；日志已记录）」，**绝不判 expired**；qr/status 轮询只保留给
  用户主动取消（RESULT_CANCELED）场景。

### 案3 配对不可用（bytecode 实锤修复）
用户点「配对」报"配对码或端口不对"且"没有输入码的地方"。bytecode 级实锤：libadb-android
`PairingConnectionCtx.start()`（client Role）建 `new Socket(host, port)` **无连接超时**——
地址不可达时无限阻塞（UI 永远"配对中"）。修三层：
- AdbManager.pair：整体包 25s 守护线程（超时弃线留守并如实报 pairing-timeout）；失败原因
  语义化（pairFailReason：empty-code / bad-code-format / pairing-timeout / 库异常原文），
  UI 不再统一猜"码或端口不对"。
- AdbActivity 弹窗重写：说明文案（开发者选项→无线调试→使用配对码配对设备）+「配对码
  1 分钟有效」提示 + 空值/格式/端口无效行内校验（不再甩底层报错）。
- 按钮提级：「① 配对新设备（先点这里）」主按钮 +「② 一键连接」次按钮，两步显式引导。

### 案4 连接不可用（待诊）
与案3 同根概率高（未配对时一键连接守门拒绝是设计行为；配对修好后才能验真连接链路）。
等下一轮用户反馈。

验证深度：静态三绿 + dex ALL-GREEN（新文案串全在、老误导文案"请重试或用密码登录/
码或端口不对"零残留）；运行位双端点模式实测（无 target=45973 现行为、target=runtime
如实报未拉起）。真机配对/授权/朗读全链等装机复测。

## v0.5.4：配对弹窗靶心修复 + 环境插页（2026-11-29，lead 亲读屏定靶）

1. **配对弹窗输入框不渲染（靶心实修）**：lead 亲读屏坐实"标题+按钮正常、两输入框位置
   空白"。代码对照（v0.4.3→v0.5.3 全代）实锤：**`dlg.setView(box)` 从第一天起就漏调**——
   `AlertDialog.Builder.create()` 无 view，弹窗=标题+按钮+空白区，两个 EditText 从未进过
   视图树；"码或端口不对"=空白提交的空值校验。一行补上 `dlg.setView(box)`，v0.5.3 的
   弹窗文案/行内校验/1 分钟有效期提示从此真正可见。教训：裸 `create()`+`setButton` 的
   AlertDialog 不带 setView 就是空壳，以后弹窗先问"view 挂哪了"。
2. **环境未运行插页（覆盖装/杀进程后引导，不自动拉）**：onCreate 检测 rootfs 已就位但
   3090 不可达且 EngineManager 未在跑 → 「娅伊面板正在启动」插页（说明+「拉起环境」明显
   按钮+失败原因行内显示+「先回主面板」退路）。拉起走 EngineManager.start（运行时就位，
   流量 0），完成自动进面板。EngineManager.rootfsDir 改 public（插页复用）。

OAuth harvest 日志驱动修复：等 adb-pair-urgent 取证回传后另行处理（本批不动，不瞎猜字段
形态）。验证深度：静态三绿 + dex ALL-GREEN（setView 方法引用在、插页文案全在）；弹窗
真机渲染等装机复测。

### v0.3.2 候选
- Custom Tab 深链回调 OAuth（省轮询）；
- 设备卡点击 → relay 连接层；
- 真实登录/授权后字段校准 + refresh 端点实锤；
- mc_adb 固化进 toolbox.json（若 proot 侧 ADB 路线还要用）。

## 事故记录：v0.2 装机即闪退（2026-11-28）

**现象**：v0.2 一打开就闪退；v0.1 正常。

**根因**【坐实，代码+系统行为双核】：AdbKeepService.startForegroundCompat 在运行时以三参
`startForeground(id, n, 1073741824)` 传 specialUse，但 **AndroidManifest 里 service 没有声明
`android:foregroundServiceType`**。API 29+ 的前台服务有子集校验：传入 type 必须 ⊆ manifest
声明——声明缺失（=0）时任何三参调用都抛
`IllegalArgumentException: not a subset of foregroundServiceType attribute 0 in service
element of manifest`。MainActivity.onCreate 第一行就 startForegroundService → Service.onCreate
首行 startForegroundCompat → 必崩，静态验证（verify/badging/dex 核对）测不出。

**教训**：API 34 新枚举在旧 compileSdk 下的"绕过编译"（数值直传）只是绕过了编译器，
没有绕过运行时校验；任何"运行时才解析"的常量都要配对检查运行时的前置约束。

**v0.2.1 修复**（三处）：
1. `AndroidManifest.xml`：AdbKeepService 显式声明 `foregroundServiceType="specialUse|dataSync"`
   （编译后实值 0x40000001 位组合齐全；aapt 用 android-34 框架表识别 specialUse 符号，
   build.sh 的 aapt -I 顺序 = 34 在前、33 在后）；
2. `AdbKeepService.startForegroundCompat`：SDK≥34 传 SPECIAL_USE(1<<30)、SDK 29-33 传
   DATA_SYNC(1)、更低走两参——所有分支都 ⊆ manifest 声明；
3. `MainActivity.installCrashGuard`：全局 UncaughtExceptionHandler 把崩溃摘要（含完整
   stacktrace）追加写 `/sdcard/Download/DSH-Go/aiyayi-crash.log`，写不进（scoped storage）则
   退 App filesDir；写完仍交回系统默认处理器。⚠ 注意：API 30+ 的 App 多半写不了公共
   Download，真崩了日志大概率落在 filesDir（proot 读不到），下次闪退先说一句，我再出导出路径。

另：WebView 错误页文案改为「引擎实例未运行：请回 DSH-Go 面板（127.0.0.1:3081）点
『启动实例』后再打开」（v0.1/v0.2 的"先打开 DSH-Go App"文案有歧义，用户被误导过）。

## 工具链（2026-11-28 走通的路径）

| 组件 | 来源 | 备注 |
|---|---|---|
| java17/javac/keytool | proot 预装 JRE + `apt install openjdk-17-jdk-headless` | Ubuntu 24.04 |
| aapt / aapt2 | proot 预装 | /usr/bin/aapt |
| apksigner 31.0.2 | `apt install apksigner` | |
| zipalign 10.0.0 | `apt install zipalign` | |
| dx（dalvik-exchange 10.0.0+r36-4） | `apt install dalvik-exchange` | /usr/lib/android-sdk/build-tools/debian/dx |
| android.jar (api-33) | Sable/android-platforms，经 **ghfast.top** 镜像断点续传 | ghproxy.net 限速 ~23KB/s 超时；aliyun maven 无此包 |
| 签名密钥 | `/sdcard/1/dsh/secrets/aiyayi-selftest.keystore`（1FDCBADF 系正位；v0.4.47 起口令外部化=SELFTEST_KS_PASS 环境变量或 local.properties `ks.password`，构建机侧，绝不进源码/APK） | alias=`yiyiselftest`；vc61 教训=绝不自动生成 key |

lib 依赖（全部 classes.jar 解包进编译 classpath，v0.2）：

| 库 | 版本 | 来源 |
|---|---|---|
| libadb-android | 3.1.1（MuntashirAkon） | **jitpack.io** `com.github.MuntashirAkon/libadb-android`（aliyun/central 无此包） |
| spake2-android | 2.2.1 | jitpack `com.github.MuntashirAkon/spake2-java/spake2-android` |
| bcprov-jdk15to18 | 1.81 | aliyun central |
| bcpkix-jdk15to18 | 1.81 | aliyun central（证书构建在 bcpkix 不在 bcprov——踩过） |
| conscrypt-android | 2.5.2 | repo1.maven.org（注意后缀是 **.aar** 不是 .jar——踩过） |
| androidx.annotation | 1.9.1 | aliyun google 仓 |

native .so（jniLibs → APK lib/）：libspake2.so（arm64+v7a）、libconscrypt_jni.so（arm64+v7a）。

## v0.2 规格（ADB 保活 + 桥）

设计稿：`/sdcard/1/dsh/docs/202611281625-ADB保持与不打扰模式深挖-架构抉择.md` §4.1-4.7。
dsh-Go 源码移植段（file:line 已核对原文）：
- `bg/AdbKeyStore.kt:1-92` 全文逻辑 → `src/.../AdbKeyStore.java`（密钥存 `files/phone-adb/`，0600，复用身份保持配对）
- `bg/AdbStarter.kt` connect/mDNS/pair 段（砍 appProcess 引擎）→ `AdbManager.java`（shell: 直开流）
- `phone/PhoneBridge.kt:51-156/269-300` → `PhoneBridgeServer.java`（abstract socket `@aiyayi.bridge.<hex>` + token 恒时比对 + SO_PEERCRED 同 uid 放行）
- `phone/McpServer.kt:34-110` → MCP 风格 newline JSON-RPC 分发（initialize/ping/tools/list/tools/call）
- `runtime/DshService.kt:40-70/190-210` → `AdbKeepService.java`（specialUse FGS + 常驻通知带"断开"action + PARTIAL_WAKE_LOCK + START_STICKY）
- `bg/PrivilegedKeepJob.kt:1-66` → `BootJob.java`（BOOT_COMPLETED/MY_PACKAGE_REPLACED → 一次性 WIFI-constraint job → startForegroundService）
- mDNS TLS_CONNECT 常驻 + WiFi NetworkCallback + **30s 兜底重连循环**（DSH-Go 没有，设计稿 4.5#1）+ 失败 5s 退避（PrivilegedKeepState.kt:74）

权限（8 项，设计稿 4.1 必须集）：INTERNET、ACCESS_NETWORK_STATE、FOREGROUND_SERVICE、
FOREGROUND_SERVICE_SPECIAL_USE、POST_NOTIFICATIONS、WAKE_LOCK、RECEIVE_BOOT_COMPLETED、
REQUEST_IGNORE_BATTERY_OPTIMIZATIONS。

### 动词集 v1（信任模式出厂默认免确认；三条硬底线不可关）

| 动词 | 说明 | 限额 |
|---|---|---|
| probe / status | 探活 / ADB+桥健康度 | - |
| exec | shell 命令 | 2KB 命令 / 64KB 输出 / 60s / 并发 1 |
| audit.tail / audit.query / audit.stats | 审计回放 | n≤500 |
| apps / pkg.foreground / screen.size | 读类 | 15s 超时 |
| notify | 系统通知 | - |
| sms.send / dial | **轻确认一次（通知 action，10s 超时=拒）** | - |

三条硬底线（任何模式/开关不可关闭）：
1. **银行支付包名黑名单**（19 个内置 + 用户增补，结构化动词精确校验 + exec 自由文本 best-effort 正则预检）；
2. **SMS/拨号轻确认**（ConfirmGate 通知 action，10s 超时=拒绝）；
3. **强制审计**（`files/audit/audit-YYYYMMDD-<seq>.jsonl`，0600，按天+5MB 轮转，30 天/50MB 保留）。

桥交付物：`bridge.json`（`@aiyayi.bridge.<hex8>` + per-launch token）与 `status.json`
（connected/paired/lastAliveTs）写到三个位置：App external files、`/sdcard/aiyayi-bridge/`、
`/sdcard/Download/DSH-Go/`（scoped storage 下部分位置可能拒绝，App 目录必有）。

### 与设计稿的偏差（诚实交代）

- `foregroundServiceType="specialUse"` 在 manifest **未声明**：android-33 的 aapt 不认 API 34
  枚举（字符串与数值都拒绝）。targetSdk=33 下系统不强制声明，运行时代码以
  `startForeground(id, n, 1073741824)`（specialUse 数值）三参调用。若设备升 targetSdk 34+
  需要补声明（换 aapt2 高版本或 compileSdk 34 重编）。
- minSdk 从 24 提到 **26**：libadb-android 3.1.1 字节码含 invokedynamic，dx 要求
  `--min-sdk-version 26`（Java 8 lambda 脱糖边界）。本机 Android 15 无影响。
- conscrypt 是 2.5.2（设计稿点名版本未指明，2.10.0 的 central 目录只列 javadoc/sources，
  2.5.2 是最后带二进制 aar 的稳定版之一）。
- sms.send 走 `service call isms 7` 事务（v1 简化，机型相关，装机验证后再换
  `SmsManager` 权限路径或 shell `content insert` 更稳通道）。

### 验收边界（诚实交代）

proot 里能做且已做：apksigner verify PASS、aapt badging（包名/label/icon/权限）核对、
dex 类清单核对（自研 17 类 + libadb/bouncycastle/conscrypt/spake2 关键类全在，
method_ids 38889 < 64K）、native .so 四文件在 lib/<abi>/。
**跑不了的**：ADB 真连、TLS 配对、mDNS 发现、桥连通、动词真执行——全部待装机验证。
静态全绿无预测力（汉化项目老教训），装机后按"配对→连上→probe→exec 一条"顺序实测。

## v0.3 计划

- ADB 保活模块运行时打磨（装机实测反馈回来修）；
- 引擎模块（三级探测，见"引擎获取三级探测"节）；
- libadb-android 升级通道 + conscrypt 版本对齐验证。

## 如何重编

```bash
# 一条龙（v0.1 口径时把 lib/ 与 jniLibs/ 移走即可出纯壳）
cd /root/workspace/aiyayi-launcher-apk
VERSION=v0.2 ./build.sh
# 产物：build/v0.2.apk → 手动 cp 到 /sdcard/Download/DSH-Go/
```

build.sh 步骤：javac（bootclasspath android.jar + lib/*.jar）→ dx（--min-sdk-version 26，
输入=classes+全部 lib jar）→ aapt package（res+manifest）→ aapt add dex → jniLibs staging 成
`lib/<abi>/` 打入 → zipalign 4 → apksigner（aiyayi-debug.keystore）→ 自验 verify+badging。

## 装机步骤（用户手动）

1. 文件管理器打开 `/sdcard/Download/DSH-Go/娅伊面板-v0.2.apk`；
2. 系统安装器：**允许安装未知来源**（首次会跳设置页授权）→ 点安装 → 打开；
3. 首启弹"通知"权限请求 → 允许（ADB 保活常驻通知 + 轻确认都靠它）；
4. 面板页应显示 DSH-Go 面板内容（3081 未启动时显示"面板未启动"+重试按钮，正常）；
5. 配对 ADB：手机「开发者选项 → 无线调试」保持开启 → 对面板发 pair 动词
   （或 v0.3 的设置页），输入配对码；此后服务常驻自动连。


## v0.5.7：拉起反馈改终端风滚动日志（2026-11-29，v0.5.x 收官批）

李浩定稿"看着有科技感"。纯 UI+数据流改造：

1. **BootLogFeed 事件流（单一真源）**：内存事件列表 + `Download/DSH-Go/boot-log.jsonl`
   双写（面板侧围观源）。行结构 `[HH:MM:SS.mmm] [级别] 文案`，级别=INFO/OK/FAIL/RAW。
2. **EngineManager 阶段埋点**（每步开始+完成两行式）：①前置清扫（孤儿 proot）→②proot
   拉起（pid 回报）→③token 捕获（耗时）→④端口 3090 连通→⑤引擎就绪（总耗时）；失败行
   FAIL 级红色置顶复述；孤儿接管路径也有专属行。
3. **真日志混排**：engine-boot.log 尾部 20 行以 RAW 级流入（真实感拉满）。
4. **APP 内终端区**：等宽字体/深底 #0A0F0A/绿字 #33FF66，可上滑回看、底部自动跟随；
   500ms 轮询刷新；v0.5.6 的状态轮播文案退役（st 隐藏，日志区接管）。
5. **面板围观**：launcher.py 加 `GET /api/boot_log`（读 jsonl 尾部 200 事件）+ 控制台
   引擎实例卡内嵌终端风日志区（同款配色，refresh 轮询刷新+自动滚底）。

验证深度：静态三绿 + dex ALL-GREEN；面板 /api/boot_log 端点实测（无日志时如实
ok:false 占位文案）；终端卡渲染实查。真机滚动体验等装机复测。
