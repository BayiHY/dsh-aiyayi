# aiyayi-launcher · 娅伊面板

> 我们自己的极轻量 DSH 引擎启动器。单文件 Python 标准库实现（`http.server` + `subprocess` + `zlib/struct` 手写 PNG），零第三方依赖。
> 定位参考 DSH-Go App 的思路，但代码全归我们，后续改造都往这里加。

## 它是什么

- **面板**：`http://127.0.0.1:3081/`，手机浏览器打开，PWA 可「添加到主屏幕」当 APP 用。
- **受管实例**：面板按 `config.json` 的 `engine_cmd` 拉起的引擎进程（默认端口 3082），只管这一个。
- **红线**：`3080`（DSH 官方引擎，活会话）和 `52123`（TTS 桥）是受保护端口——启动器对它们**只读监控、绝不 stop/kill/重启**；`/api/start` 会拒绝命令模板里出现这两个端口或官方引擎进程标识的请求，`/api/stop` 只停 pidfile 里登记的 pid 且停前再扫一遍 `/proc` 命令行兜底。

## 绑定 Remote 账号（终稿 · 2026-11-28）

绑定卡单按钮 `aiyayi://account`：APK WebView 的 shouldOverrideUrlLoading 拦截该 scheme 跳原生 AccountActivity（登录 OAuth→accessToken 入 Keystore→设备列表 APK 直拉 /api/v1/devices）；浏览器场景 scheme 不被识别，1 秒未跳走则兜底 window.open 官方云控制台。账号设备连接走 relay+Noise 加密协议（非 token URL），只能在原生层/控制台操作；「手动添加局域网设备（token URL，高级）」折叠保留，仍是标签条驱动源（家里机跳板场景）。PWA 影响：scheme 拦截只处理 aiyayi:// 前缀，面板正常 http(s) 导航不受影响。

面板只保留两块功能：**① 引擎启动/停止/状态（DeepSeek Harness 引擎实例卡）；② 日志监控**。「打开我们的引擎实例」按钮 = 自家受管实例（3082）的 GUI，不做嵌入、不做代理、不缓存；3080 官方 GUI 只是面板角落的**过渡期次级链接**（标注"DSH-Go 自有，与我们无关"），终局删除。

## 目录结构

```
aiyayi-launcher/
├── launcher.py    # 全部逻辑（单文件，~700 行）
├── config.json    # 配置（engine_cmd / 端口 / env 白名单 / dsh_url）
├── instance.pid   # 受管实例登记（start 时写，stop 后删）
├── logs/          # instance.log = 受管实例 stdout+stderr
├── icons/         # PWA 图标（192/512，首次启动自动生成）
└── README.md
```

## 怎么启动（nohup 自启动方式）

```bash
mkdir -p /root/workspace/aiyayi-launcher/logs
cd /root/workspace/aiyayi-launcher
nohup /opt/python/bin/python3 launcher.py > launcher.out 2>&1 &
```

- 查看启动输出：`cat /root/workspace/aiyayi-launcher/launcher.out`
- **已知限制**：`nohup` 拉起的进程寿命与 proot 环境 / DSH-Go App **同生死**——App 被杀或手机重启，launcher 会一起没了（pidfile 里登记的实例同理），需要重新执行上面的命令。App 内终端会话关闭通常不影响 nohup 进程，但**不要依赖**，重启后请用 `ps aux | grep launcher.py` 自查。
- 停止面板本体：**用 pidfile，别用 `pkill -f`**——`pkill -f "launcher.py"` 的模式会匹配到执行命令的 bash 自身（命令行里含同样字符串），实测把自己连同会话一起杀掉（2026-11-28 踩了两次）。正确姿势：

```bash
kill $(cat /root/workspace/aiyayi-launcher/launcher.pid)
```

  想要这个保险，启动时顺手记 pid：`echo $! > launcher.pid`（面板不写它，是给运维用的）。

## 怎么填真实引擎命令

当前 `engine_cmd` 已是**真实第二实例命令**（2026-11-28 配置：3082 端口、DSH_HOME=/root/.dsh2、NODE_OPTIONS 堆 512 + proot-dns，含 5 个 App patch；闸门按白名单放行，见下）。历史占位命令 `sleep 999999` 已退役。官方引擎（3080）真实命令行（2026-11-28 16:07 实测，pid 23162）：

```
/opt/node/bin/node --import=/opt/dsh-go/boot-cache.mjs \
  /opt/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js web \
  --patch /etc/dsh-app/dsh-web.patch.yml \
  --patch /opt/dsh-app/speech.patch.yml \
  --patch /opt/dsh-app/auth/auth.patch.yml \
  --patch /opt/dsh-app/search.patch.yml \
  --patch /opt/dsh-app/phone/phone.patch.yml \
  --host 127.0.0.1 --port 3080 --no-open
```

**要不要用启动器拉真实引擎，你自己决定**，两种思路：

1. **第二实例思路（推荐先试这个）**：把上面命令的 `--port 3080` 改成 `--port 3082`、并给另一套 `--patch` 组合 / 另一个 `DSH_HOME`，做成"我们的第二个引擎实例"。
2. **接管思路**：将来官方引擎不在时，用启动器拉起 3080 的主引擎——那需要先停掉现有 3080 会话才能验证，**当前会话活着，这条路先别走**。

⚠️ 闸门现状（2026-11-28 已实施白名单）：`validate_engine_cmd()` 放行**受管第二实例**——判据三条全中：①`--port 3082` ②含标记串 `aiyayi-launcher/second-instance` ③不含 `boot-cache`；api_stop 有配套出口（pidfile 登记 + 进程现 cmdline 特征双确认，3080 官方引擎两条都过不了，永不误停）。3080 命令、裸 bin.js 命令仍一律拒绝。config.json 的 `env` 键（须覆盖 env_whitelist 内的键）可给实例注入 DSH_HOME / NODE_OPTIONS。

改法二选一：
- 手机浏览器面板上直接改：面板不直接编辑命令（保持简单），用 curl：

```bash
curl -s -X POST http://127.0.0.1:3081/api/config \
  -H 'Content-Type: application/json' \
  -d '{"engine_cmd": "你的命令"}'
```

- 或直接编辑 `config.json` 后无需重启（`engine_cmd` 每次 start 时现读）。

## 三卡检查体系（2026-11-28 定稿）

控制台三卡（命名统一动词"检查"）：**DSH引擎检查**（隔离目录 /opt/dsh2-engine 专供 3082，升它不影响官方 3080 的 /opt/dsh 共享包；流程 备份→停实例→npm 定版→重启→验证，失败回滚）→ **dsh-aiyayi 检查**（pnpm 定版同构）→ **环境检查**（纯只读：node 版本≥24.9/磁盘/内存/端口 3081·3082/TTS 桥 52123）。

## dsh-aiyayi 插件更新已知坑（2026-11-28，插件检查卡实现时实锤）

1. **pnpm v10 add 报 ERR_PNPM_IGNORED_BUILDS exit 1，但安装实际完成**——别按退出码判死；重跑见 "Already up to date" 即幂等成功。launcher 的 `_plugin_worker` 用「装后读实版」判断，非 exit code。
2. **改 profile/credentials 必须先停引擎**——运行中的引擎退出时用内存态回写覆盖磁盘（refs 被 19:45 重启窗口吞掉的教训）。
3. **pluginReload 不拾取 bundle 内变化**——装/更新插件后必须完整重启引擎实例，面板热重载无效。
4. 更新流程=停实例→pnpm add 定版→重启→重读版本验证；任何一步失败自动回滚 package.json+lock 备份（backup-plugin-<ts>/）。版本号仅 [0-9.]，pnpm 命令 subprocess 列表参数，无 shell 注入面。

## 路线图占位

- **v0.5 LAN 设备自动识别**：手动添加已随 v0.4.1 删除（用户拍板"只要自动识别"）。LAN 自动识别受 token 分发物理限制（各设备 token 在各自启动日志里，无中心分发即无法全自动）——候选方案：首次配对后 token 存共享位置 / 自建 relay 后设备全走账号体系 / mDNS 广播+配对 token。账号设备已是全自动（登录即列表）。
- 标签条数据源（v0.4.1 终态）：本机引擎（动态 token）+ 账号设备（APP 原生层登录后经 POST /api/config remote_hosts 同步给面板，remote_hosts UI 已删但通道保留）。
- **v0.4.1 残留清理说明**：config.json 的 remote_hosts 键**保留**（它是 APP 同步通道的数据落点，键还在 DEFAULT_CONFIG）；手动添加 UI 与校验分支注释标注"APP 同步专用"；panel-port.json 双份（launcher 目录 + /sdcard/1/dsh/）为 APK 动态发现设计，随面板启动自动刷新，属正常运维件非残留。

- **APP 更新功能**：等编译版 APP 发布后再加（检查 Download/DSH-Go/ 最新 apk 或未来版本接口）——本期不做。
- 设备清单自动同步：等 ds-harness-remote 开放清单端点或家里机装插件后走清单共享（手机保持纯客户端）。

**钩子点**：`/etc/profile.d/dsh-app.sh`（DSH-Go App 拉起 proot 登录 shell 时加载，每次引擎启动都执行）。原文件备份在同目录 `dsh-app.sh.bak-20261128_170203`。

**最终追加的两行**（各判各活、`[x]` 括号防 pgrep 自匹配、互不影响）：

```bash
# === aiyayi 自启动钩子（2026-11-28 李浩授权娅伊追加）：幂等拉起，两行各自独立判活，互不影响 ===
[ -f /root/workspace/aiyayi-launcher/launcher.py ] && ! pgrep -f '[l]auncher\.py' >/dev/null && ( cd /root/workspace/aiyayi-launcher && nohup /opt/python/bin/python3 launcher.py >> launcher.out 2>&1 & )
[ -f /root/workspace/edge_tts_server_stream.py ] && ! pgrep -f '[e]dge_tts_server_stream' >/dev/null && ( cd /root/workspace && nohup /usr/local/bin/python3 /root/workspace/edge_tts_server_stream.py >> edge_tts_server_stream.out 2>&1 & )
```

- 第一行拉面板（3081），第二行拉 TTS 桥（52123，edge_tts_server_stream.py）。
- **实测验证（2026-11-28）**：`bash -l -c 'true'` 加载无报错；双服务 200；幂等（pgrep 计数 1→1）；杀面板后 `bash -l` 钩子成功拉回（旧 pid 5717 → 新 pid 14245，面板 200 复活）。
- 已知边界：钩子只覆盖"有新登录 shell 产生"的时机（App 重启引擎/开新终端会话时）；若 App 被整体杀死且再没开过任何 shell，服务不会自己回来——那是 proot 同生死的边界，钩子管不到。
- 不想自动拉：注释掉对应行即可（只追加未删改，回滚 `cp` 备份回去也行）。

## API 文档

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/` | 管理面板 HTML |
| GET | `/api/status` | 实例状态 + node 进程概览（只读）+ 官方引擎 watchdog |
| POST | `/api/start` | 按 `engine_cmd` 拉起受管实例（写 pidfile，日志进 `logs/instance.log`） |
| POST | `/api/stop` | 只停 pidfile 登记的实例（SIGTERM → 等 3s → SIGKILL）。实例启动时 `start_new_session` 自成进程组，stop 按**整组**清理（含 sh -c 的子进程），组长身份校验失败才退化为单杀；停前扫 /proc 兜底拒绝官方引擎 |
| GET | `/api/logs?n=100` | 实例日志尾部（n 上限 1000） |
| GET | `/api/instance_url` | 「进入 DSH」/「绑定 Remote 账号」用：实时解析实例日志最新 token，返回带 token 的完整地址；解析不到退回 dsh_url |
| GET | `/api/plugin/status·check` | 插件健康：本地版本+更新任务状态 / npm 镜像查最新版对比 |
| POST | `/api/plugin/update` | 后台更新 dsh-aiyayi（版本号仅 [0-9.]，先停实例→pnpm 定版→重启→验证；失败回滚 package.json） |
| GET/POST | `/api/config` | 读写配置（engine_cmd / instance_port / dsh_url / env_whitelist / exec_enabled / remote_hosts）。⚠ remote_hosts.url 含远端 token，GET 会原样带出——面板仅 owner 本机使用 |
| POST | `/api/exec` | **预留门，默认锁死**（exec_enabled:false，双层闸） |
| GET | `/manifest.webmanifest` `/sw.js` `/icons/*` | PWA 支持 |

`curl -s -X POST` 调用 start/stop 时可省 Content-Type（server 端 start/stop 不读请求体）。

### PWA 验收口径

- `GET /manifest.webmanifest` → 200，标准 manifest JSON（name=娅伊面板、display=standalone、192/512 icons）。
- `GET /sw.js` → 200，JS 合法（`node --check` 过）；只做 passthrough，`/api/*` 永不缓存。
- 面板顶部有可关闭提示条「浏览器菜单 → 添加到主屏幕」，关闭状态存 localStorage。
- 图标为纯 Python（zlib+struct）手写 PNG，首次启动自动生成到 `icons/`。

## 改造入口指南（写给后续改造的我们）

**单文件 launcher.py 的段落索引**（按常量区注释里的编号，直接定位）：

| # | 段落 | 里面是什么 | 改造时看什么 |
|---|---|---|---|
| 1 | 常量区 | 路径/端口/版本/受保护名单 `PROTECTED_PORTS` / `PROC_BANNED_TOKENS` | 要加受保护对象改这里 |
| 2 | PngIcon 类 | 纯 Python PNG 图标生成 | 换图标图案只改 `PATTERN` |
| 3 | 配置 | `DEFAULT_CONFIG` / `load_config` / `save_config` / `validate_engine_cmd`（红线闸门） | 加配置项：先 DEFAULT_CONFIG 加键 → api_config_post 加分支 |
| 4 | /proc 只读探测 | `read_proc_pids` / `engine_watch_info` / `list_node_processes` | 加监控项在这里 |
| 5 | 实例管理 | pidfile 读写 / `api_start` / `api_stop` | 改启动方式（如前置脚本、多实例）在这里 |
| 6 | API handlers | `api_status/logs/config/exec` | **加新 API 三步：do_GET/do_POST 加路由 → 写 api_xxx() → 面板"API 文档"区块加一行** |
| 7 | 静态资产 | `PAGE_TEMPLATE`（面板 HTML）/ `SW_JS` | 改界面改 PAGE_TEMPLATE；SW 想加缓存策略改 SW_JS（API 永不缓存） |
| 8 | HTTP 骨架 | `LauncherHandler` / `run()` | 改端口/绑定地址（现在写死 127.0.0.1） |

**加新 API 的最小改动模板**（以 `POST /api/restart` 为例——先想清楚它和 stop+start 的差异再动手）：

1. `launcher.py` 第 6 段加 `def api_restart(): ...`（复用 `api_stop` + `api_start`，注意加锁）；
2. `do_POST` 加 `elif path == "/api/restart": ...`；
3. 面板 `PAGE_TEMPLATE` 的「API 文档」`<ul>` 里加一行说明；
4. README 的 API 表加一行。

**预留门 /api/exec 的将来用途**（代码注释同款）：挂白名单脚本（一键切模型渠道 / 导出日志包 / 受控重启自有辅助服务）。双层闸：①config `exec_enabled:false` ②执行闸门未实现。改造时实现 `_exec_gate()`（白名单目录 + 命令行扫描）后按 `{script, args}` 协议放行。

## 红线自查记录（2026-11-28 测试时点）

- 官方引擎 pid 基线：**23162**（测试前后 `ps` 各记录一次，对比一致）。
- 测试用占位实例 `sleep 999999` 已验证 start→status→logs→stop 全链路，测试后无孤儿进程。
