# 夜班台账-淘汰DSHGo（干活版）

> 本文件 = 2026-11-28/29 夜班【环境自举侦察】的接手入口。判死一条写一条，翻案要注明并降级旧结论。
> 置信度标记：【坐实】=有实测命令+输出；【推断】=有依据未实测；【设想】=待验证。
> 敏感值纪律：credentials/token/密钥值一律不写本台账（19:47 教训）。
> 配套脚本（已验可跑）：docs/夜班附件-流式抽取校验脚本.py —— 对任意 DSH-Go base.apk 一条命令完成 sha256 校验+关键件核对+可选解包。

## ★当前状态权威块（最新动态放这）

- 2026-11-29 03:0x【坐实】**批次 A 实施完成（bootstrap-impl 班）**：v0.5.0-alpha/versionCode 13 编译+签名 PASS（静态三绿全过），A 批范围 1-5 全部落地（详见第七节实施记录）；**运行时真机验证留给装机**（李浩明早验收）。工程位 + 源码仓 apps/launcher/apk/ 已同步。
- 2026-11-29 01:28【坐实】侦察+零风险预演**全部完成**：过渡路线裁定【通】，演练全绿（解包 31603 条 0 错误 27.9s，抽出 node 实跑成功）。临时物已清理（见第六节）。
- 三条流水线现状：
  - ① v0.4.2 认证瘦身（apk-auth-trim）——【已交付落 Download】（lead 01:13 转达）
  - ② ADB 卡 v0.4.3（apk-auth-trim 在办，写工程位代码）——进行中；本班守只读不冲突
  - ③ 环境自举（本班 env-bootstrap-recon）——本台账即产出，下一棒照第五节开工
- 设计边界（用户 01:13 拍板）：
  - **APK 直取 DSH-Go rootfs asset = 本机一次性过渡路线**（仅适用已装 DSH-Go 的设备，如本机），非产品路线。
  - **产品主线 = 下载路线**：全新设备 APP 引导页「下载引擎环境」→分步下载（①proot rootfs 基础包 ②node 运行时 ③DSH 引擎 ④插件+补丁，各带百分比；v0.4 README 已画）。
  - 基础包只含**纯净 rootfs+node，不预装 @deepseek-ai/dsh**（引擎现场 npmmirror 装；官方引擎不进公开包，规避再分发许可风险）。
  - 托管源 = gitee Release（国内快）；上传动作等用户明早点头，今晚只出打包清单+体积估算（见 2.1）。
  - 两路线复用同一套「落位+启动链」代码，仅来源不同（本机抽取 vs 下载）。

## 一、过渡路线（原 P0：APK 直取）——裁定【通，带条件】

### 1.1 核心前提逐条验证（全部【坐实】，2026-11-29 01:03-01:25 实测）

| # | 验证项 | 结果 | 证据 |
|---|---|---|---|
| 1 | DSH-Go 包名 | `io.github.ccch1mneyyy.dsh_app` 已安装 | `adb shell pm list packages \| grep -i dsh`（证据包 01 号） |
| 2 | base.apk 实路径 | `/data/app/~~ZftmpbZgkX2sP-Px9qUHtw==/io.github.ccch1mneyyy.dsh_app-MX9X6eHj2XtJKTcA2pVCaQ==/base.apk` | `adb shell pm path`（01 号） |
| 3 | 权限位可读 | `-rw-r--r-- system system 233,442,996B`（233MB）——**other 位有 r** | `adb shell ls -l`（02 号） |
| 4 | shell uid 直读 | uid=2000(shell) 非 root，`head -c 8` = `50 4b 03 04`（PK\x03\x04）✓ | 同上 |
| 5 | rootfs asset | `assets/runtime/rootfs-arm64-v8a.tar.xz` = **155,637,032B（148.5MB 压缩）**，单层 schema 1（node+引擎都在 rootfs 内，无独立 engine asset；升级分层 upgrade.paths 仅预留） | Python zipfile 清单（04 号） |
| 6 | manifest.json | 19,686B：runtimeVersion=r15-dsh0.2.2-rc.1-node24.22.1-ubuntu24.04.5-efefa74b33c1；rootfsSha256=39c974c5…018（xz 流）；tarSha256=9c3385f7…170b；uncompressedBytes=781,634,436；entries dir5354/file24568/symlink1681；**dshPatches 229 个（构建期已应用进 /opt/dsh，运行期零 patch）**；launch.argv 完整 proot 启动模板+env+placeholders+tokenLine(regex) | manifest 解析（06/10 号） |
| 7 | **proot 全套自带** | jniLibs：libproot.so 259,832B + libproot-loader.so 18,136B + libtalloc.so 33,592B + libandroid-shmem.so 14,432B（+libtawcroot.so 117,640B）；五件 ELF 头全 AArch64 校验通过（proot-loader/tawcroot 为 EXEC 可执行形态，proot 本体 DYN 由 loader 引导） | 04/15 号 |
| 8 | tar 条目数核对 | 实列 31,603 = 5354+24568+1681 分毫不差 | 流式全列（05 号，11.3s） |
| 9 | /opt 树在 rootfs 内 | /opt/dsh 17,627 条（引擎全家桶）；/opt/node 2,451；/opt/dsh-go 275 | 同上 |
| 10 | **rootfs 完整性指纹** | xz 流 sha256=`39c974c5…018` 与 manifest.rootfsSha256 **完全一致**（字节数也一致）→ 已安装 APK 内 asset 与官方发布物比特级一致，直取物有权威校验锚点 | 流式哈希（09 号，12s） |
| 11 | 启动链关键件在 rootfs | usr/local/bin/dsh(FILE 393B)、opt/node/bin/node(FILE 123MB)、opt/dsh/…/@deepseek-ai/dsh/lib/bin.js、opt/dsh-go/boot-cache.mjs、etc/profile.d/dsh-app.sh、etc/dsh-app/{runtime.json,dsh-web.patch.yml}、root/.bashrc/.profile 全在。bin/sh、usr/bin/python3 名下无成员=Ubuntu merged-usr（bin→usr/bin 符号链接）非缺失；python3.12 实体在 opt/python/bin/ | pass2b 精确核验（09 号） |
| 12 | 体积账 | 未压缩 781.6MB：/opt/dsh 引擎=362.1MB、/opt/node=136.3MB、/usr/lib=108.9MB、/opt/python=78.3MB → **去引擎纯净基座≈419.6MB** | pass2b 前缀表（09 号） |

### 1.2 与既有情报对账

- 前序考古「rootfs 构建期打进 assets、首跑纯解包」——本班从已安装 APK 实体复证【坐实】。
- 「proot 数据目录用户数据不在 asset 里」——复证：tar 里 /root/ 仅 12 条骨架（.bashrc/.profile 等）【坐实】。
- 首跑文档（/sdcard/1/dsh/docs/202611281650-DSH-Go首跑初始化环境逻辑.md）的启动链五步、patch 表、超时口径——本班实测与其全部对上，可直接照抄。

### 1.3 风险与条件

- 【推断】APP 侧（com.aiyayi.launcher）经 PackageManager 拿 sourceDir 读对方 base.apk：Android 11+ 需包可见性（`<queries>` 声明 io.github.ccch1mneyyy.dsh_app 或 QUERY_ALL_PACKAGES）。本机已由 adb 通道代验「非 root 可读」，APP uid 与 shell uid 同样落在 other-r 权限面内，但**最终以 APP 内实测为准**（条件①）。退路：APP 自家 ADB 卡 v0.4.3 落地后 `adb shell cp base.apk /sdcard` 再抽（shell uid 必读，本班已实证）。
- **条件②（必做）**：直取后先对 xz 流做 sha256 对 manifest.rootfsSha256 再落位——防改包/旧包/半截文件；配套脚本已实现此校验。
- 条件③：asset 文件名不写死——读对方 manifest.json 的 rootfs 键适配（防 DSH-Go 升级改名/分层）。
- 本路线一次性含义：DSH-Go 卸载即废；重装/新机走产品主线。

## 二、产品主线（下载路线）——今晚只出清单+估算

### 2.1 基础包打包清单与体积估算（按用户边界：纯净 rootfs+node，不含引擎）

| 包 | 内容 | 依据 | 估算 |
|---|---|---|---|
| ①基础 rootfs 包 | Ubuntu 24.04.5 rootfs − /opt/dsh（引擎）− /opt/dsh-go（bridge 可留可去，产品线自有壳不需要 dsh-go-bridge）+ node/pnpm 符号链接与 profile.d/npmrc 模板 | 1.1#12 前缀账 | 未压 419.6MB；xz 后估 60-90MB（对比：全量 781.6MB→148.5MB 压缩比 5.3:1，基座去掉的是高冗余 node_modules，压缩比会低一些）【推断】 |
| ②node 运行时 | 已含在①内（/opt/node 136.3MB 未压）——是否拆独立包由百分比进度 UX 决定 | manifest 结构 | 拆出≈25-30MB xz |
| ③DSH 引擎 | 不打进包；APP 现场执行 `npm i --registry=https://registry.npmmirror.com/ @deepseek-ai/dsh@<pinned>`（lockfile 锁版本防漂移） | 用户边界+README 三级探测第 3 级 | 下载≈引擎 tarball 体积（0.2.2-rc.1 全家桶解压 362MB，npm 包本体估 40-80MB）【推断】 |
| ④插件+补丁 | dsh-aiyayi（自有仓）等 profile 级插件，新 DSH_HOME 下 pnpm 装 | 见 3.2#8 | 自有插件极小 |

- 许可：proot=GPL、talloc=LGPL3、android-shmem=BSD——自用不改无新增分发义务；**官方引擎不打公开包**规避再分发问题（asset 内 licenses/ 三份全文俱在可随包带）【坐实】。
- proot 二进制来源：产品线两条路——a) 从官方 DSH-Go base.apk lib/ 抽（公开物，仅限装了 DSH-Go 的设备，同过渡路线）；b) Termux proot 包（清华镜像 HEAD 200 可达，2026-11-29 01:17 实测；版本 proot 5.1.107.102+talloc+android-shmem 与 manifest 口径一致）。默认 b（不依赖 DSH-Go 存在）。
- gitee Release 上传：**未执行**，等用户明早点头；届时只传①（+可选②）。

### 2.2 过渡路线抽包步骤（本机一次性，已验通）

1. APP `<queries>` 声明 → PackageManager.getApplicationInfo("io.github.ccch1mneyyy.dsh_app").sourceDir
2. ZipFile(sourceDir).open("assets/runtime/"+manifest.rootfs) → sha256 校验 → 流式解包到 filesDir/runtime/rootfs（27.9s/831MB 实测性能）
3. 同 ZipFile 抽 lib/arm64-v8a/{libproot,libproot-loader,libtalloc,libandroid-shmem}.so → app nativeLibraryDir 或自管可执行目录
4. 写 rootfs.version 标记（照抄 RuntimeInstaller 判定）
5. 走 3.2 启动链

## 三、启动链与缺口清单（第 5 项侦察）

### 3.1 抽包即得 vs 必须另行解决（演练 hash 对账+模板清点结论）

- **抽包即得**：dsh shim（exec node --import boot-cache bin.js）、boot-cache、/etc/dsh-app/{runtime.json,dsh-web.patch.yml}（live==模板 hash 一致=App-owned 每次启动重写，抽到即可用）、node 全家、npmrc/pnpm 符号链接。
- **rootfs 模板里没有、必须另行解决**：
  - `/opt/dsh-app/`（overlay 四件套 phone/search/auth/speech）——**模板内为空（count=0）**，全部由宿主 App 每次 start 现写（与文档一致）。新实例要么从现役 proot 抄 live 文件，要么 APP 照 PhoneGuest.PATCH_YAML 格式现写【坐实】。
  - `/var/lib/dsh-app/phone/bridge.json`——运行期生成（模板只有 empty/shm）。
  - `/etc/profile.d/dsh-app.sh` 手工增补段——live(1002B) ≠ 模板(497B)，增补 505B=launcher.py+TTS 桥自启钩子（2026-11-28 李浩授权追加，幂等判活式）；.bak(497B)==模板反向印证。**迁移必须保增补**【坐实】。
- **活案例背书**：现役 proot 内两引擎并存实拍（ps）——pid 10744 标准链（/opt/dsh+boot-cache）与 pid 9754 我们 checkout（/opt/dsh2-engine 直跑 bin.js，`--patch /etc/d…` 同款 overlay）→「第二实例不必拘泥 /opt/dsh 布局」已被生产验证【坐实】。

### 3.2 缺口清单（按实施顺序，给下一棒）

| # | 缺口 | 来源/做法 | 估量 | 风险/备注 |
|---|---|---|---|---|
| 1 | rootfs 落位+rootfs.version | 2.2 步骤（过渡）/下载包（产品） | 已验 27.9s/831MB | 空间检查（≥1.2G 余量）+staging 原子 rename 照抄 RuntimeInstaller |
| 2 | proot 四件套落位 | 2.2 步骤 3 | ~326KB | useLegacyPackaging=true 保 so 可执行；PROOT_LOADER/PROOT_TMP_DIR/L2S_DIR/LD_LIBRARY_PATH 按 manifest.launch.env |
| 3 | proot 拉起命令 | manifest.launch.argv 模板逐项照抄（binds/env -i/占位符全齐，含 /system /apex bind——AA 在现役 rootfs 侧也验证过 /system 可见） | 0.5-1 天 Kotlin | {GUEST_ENV} 换独立 DSH_HOME；{PORT} 选 3090 系避四服务 |
| 4 | DSH_HOME 独立化 | 设 DSH_HOME=/root/.dsh-launch 之类（现役 /root/.dsh2 双实例先例） | 小 | 首启自动建 profile/ 等结构 |
| 5 | profile.d 增补段迁移 | 从现役 live diff 出的 505B 钩子段追加到新 rootfs（或 APP 每次启动重写） | 小 | 方案 B 打包导出时把整份 live dsh-app.sh 带走 |
| 6 | overlay 四件套+bridge.json | 抄现役 live /opt/dsh-app/ 文件；或 APP 照 PATCH_YAML 自写（长期正解，格式已在文档 2.5 表） | 中 | 不挡启动的降级路径照抄（缺文件跳过该 --patch） |
| 7 | launcher.py + TTS 桥进新环境 | 源码仓 apps/launcher/pwa/launcher.py（1850 行）重新落位；edge_tts_server_stream.py 同理；自启钩子（#5）拉起 | 小-中 | 端口 3091/3092；launcher 现有动态端口机制可复用 |
| 8 | **插件安装（纠正旧认知）** | 插件住 `$DSH_HOME/profiles/web/node_modules/`（dsh-aiyayi/dsh-free-model/dsh-plugin-toggle 等，【坐实】find 实据），**不在 /opt/dsh**——新 DSH_HOME 下 `pnpm add` 重装（dsh-aiyayi 来自自有仓）或方案 B 打包带走该目录 | 中 | 旧结论「插件 node_modules 在 /opt/dsh 里」**作废**（2026-11-29 01:24 实测纠正） |
| 9 | 配置迁移（方案 B） | 现役 proot 导出 config/credentials/patch 到 /sdcard 一次性搬运；会话历史不搬、飞书/微信 token 不搬（用户既定） | 小 | 导出清单建议：$DSH_HOME/{credentials,profiles 配置段,settings} + live dsh-app.sh + /opt/dsh-app/ overlays；credentials 值不进任何报告 |
| 10 | token URL 捕获+健康判定 | manifest.tokenLine.regex 现成；180s token 预算+90s 端口探测+strikes/安全模式照抄 SafeMode | 小 | 36s/60s 是桌面壳数字，别抄 |

### 3.3 端口与共存

- 新实例建议：引擎 3090 / 面板 3091 / TTS 桥 3092；四服务 3080/3081/3082/52123 零接触【本班红线已守】。
- adb 探测本班全只读（pm path/pm list/ls/head/cp 到自有 tmp），未 install/uninstall/force-stop 任何东西。

## 四、演练记录（零风险预演，全部完成）

1. 01:12 复制 base.apk → /sdcard/1/dsh/tmp/dshgo_base_copy.apk（233,442,996B，sha256=6186f2f9…209；DSH-Go 私有数据目录零接触，仅读 APK 本体）。
2. 01:15 流式全列 31,603 条（11.3s，不落盘）。
3. 01:20 流式 sha256 校验 MATCH + 关键件核验（12s）。
4. 01:23 **完整解包演练** → /var/tmp/dshgo-recon-20261128/rootfs-drill：31,603 条全落地、0 错误、27.9s、du=831MB。
5. 01:24 解包物验证：抽出 node 实跑 `--version` → **v24.22.1 成功**；usr/local/bin/dsh(393B EXEC) 在位；os-release=Ubuntu 24.04.5 LTS；live vs 模板 hash 对账（→3.1 结论）。
6. 01:26 jniLibs 五 so ELF 头校验全过（15 号）。
7. 01:27 overlay 模板空置确认 + profile.d 增补段 diff（敏感模式扫描后输出，值未进上下文）。

## 五、给下一棒的开工单（建议批次）

- **批次 A（过渡路线 MVP，估 2-3 天）**：3.2 #1→#2→#3→#4→#10 + overlay 抄 live 现役文件（#6 简化版）+ #5 增补段。验收=新端口起引擎出 token URL、面板可开、四服务无扰。——**【2026-11-29 03:0x 完成】**见第七节；真机验收待装机。
- **批次 B（方案 B 迁移）**：#7 launcher/TTS 进新环境 + #9 配置迁移 + #8 插件重装。验收=飞书桥外全部日常能力回归（token 不搬，按既定口径）。——launcher.py/TTS 部署已随 A 批提前落地（assets 自带）；剩余=credentials/API key 值迁移 + 插件 pnpm 重装 + aiyayi-bridge 挂载（import map 槽位待决策）。
- **批次 C（产品主线）**：基础包打包脚本（build.sh 加 runtime 步骤，现 build.sh 无任何 runtime 行【坐实】）+ gitee Release 上传（等用户点头）+ 引导页分步下载 UI。
- 工具：docs/夜班附件-流式抽取校验脚本.py 直接可跑（校验/解包两用）。
- 引擎版本锁：rootfs 内 dsh=0.2.2-rc.1【坐实】；产品线 npm i 必须 pinned+lock。

## 六、临时物清单与清理状态

| 物 | 路径 | 状态 |
|---|---|---|
| base.apk 副本（233MB） | /sdcard/1/dsh/tmp/dshgo_base_copy.apk | ✅ 已删（01:30，仅删此文件，tmp 其余未动） |
| 演练目录（831MB+证据包） | /var/tmp/dshgo-recon-20261128/（含 rootfs-drill/） | ✅ 已删（01:30，df 复核空间回收） |
| 永久产物 | 本台账 + 夜班附件-流式抽取校验脚本.py（均在工程位 docs/） | 保留（唯一写入点，未碰任何代码） |
| 实施班参考副本 | /sdcard/1/dsh/tmp/dshgo-ref.apk（sha256=6186f2f9…209，与侦察副本同源同值） | ✅ 已删（2026-11-29 07:47 清理班，删前 sha256 现算=6186f2f9d47de74bb55494a0a0387bf46d08313187bd3480d5b5f5c6add1f209 与台账一致；重取源=DSH-Go base.apk /data/app/~~ZftmpbZgkX2sP-Px9qUHtw==/…/base.apk 或 /sdcard/Download/dsh-go-1.0.16-arm64.apk） |

## 七、批次 A 实施记录（2026-11-29 02:1x-03:0x，bootstrap-impl 班）

### 7.1 交付物

| 物 | 位置 |
|---|---|
| APK | 工程位 build/0.5.0-alpha.apk → `/sdcard/Download/DSH-Go/娅伊面板-v0.5.0-alpha.apk`（4,474,476B，sha256 前 16 位 `3b451c143104a3b0`） |
| 代码 | 工程位 src/ 六个新类：DshGoLocator / RuntimeExtractor / GuestSetup / EngineManager / EngineLog / AppCtx；MainActivity 接自举引导页；Manifest versionCode 13 / v0.5.0-alpha / **targetSdk 28（33→28 降，W^X exec 前提，DSH-Go 同款先例 dumpsys 实测）** / `<queries>` 声明 DSH-Go / legacy 存储权限 |
| assets | rootfs/launcher.py（源码仓 pwa 同源+共享端口文件跳过开关）、rootfs/launcher-patch.py（stop 白名单放宽）、rootfs/edge_tts_server_stream.py；lib/ 新增 xz-1.9 + commons-compress-1.25.0（均剥 META-INF/versions 层防 dx 噎死）；jniLibs/ 新增 proot 四件套（自家 APK 主源，sha256 对 manifest.jniLibs 锚点） |
| build.sh | `-A assets` 打包 + pipefail 防吞错 + 版本名自动取 manifest |
| 仓库同步 | dsh-aiyayi/apps/launcher/pwa/launcher.py 加两处开关（`AY_SKIP_SHARED_PORT_FILE` 共享端口文件跳过；尾部 launcher-patch 钩子 exec(globals())） |

### 7.2 逐项对照开工单

| 开工单项 | 状态 | 落法 |
|---|---|---|
| #1 rootfs 落位+version | ✅ 静态完成 | 先整流 sha256 校验过→再流式解包 staging→rename 原子换入→rootfs.version（runtimeVersion）写入；越界 tar 条目拒绝；空间预检 ≥1.2GB |
| #2 proot 四件套 | ✅ 静态完成 | 自家 jniLibs 主源（打进 APK）+ DSH-Go nativeLibraryDir 兜底，双源都过 sha256 |
| #3 proot 拉起命令 | ✅ 静态完成 | manifest.launch.argv 52 项逐项照抄；改动四处：DSH_HOME=/root/.dsh-launch、--port 3090、--patch ai.patch.yml、尾加标记串 |
| #4 DSH_HOME 独立化 | ✅ 静态完成 | /root/.dsh-launch；env -i 注入 + engine_cmd 内联 export 双保险 |
| #5 profile.d 增补段 | ✅ 静态完成 | 模板段照抄 + aiyayi 钩子两行幂等判活（+2 分钟节流防 env -i 风暴；launcher/TTS 各自独立判活） |
| #6 overlay 四件套+bridge | ✅ 简化版（A 批裁剪） | ai.patch.yml=纯 registry 兜底（**不挂 aiyayi-bridge**：依赖 import map 槽位，挂了必炸启动，B 批决策）；bridge.json 转写 relay.cjs 认的形状（abstract 键，读 live relay.cjs 坐实） |
| #10 token 捕获+健康判定 | ✅ 静态完成 | tokenLine 正则原文 + 180s token 预算 + 90s 端口探测（250ms 轮询）+ 3091 面板 2s 探测 → 加载决策 |

### 7.3 静态三绿（全部 PASS）

1. 编译+签名：javac/dx/aapt/apksigner 全绿，同 keystore（tools/aiyayi-debug.keystore）覆盖兼容；apksigner verify 过。
2. badging：versionCode 13 / versionName 0.5.0-alpha / targetSdk 28 / queries 节在 / 权限清单对。
3. dex 核对：六个新类全在 + xz/commons-compress 依赖打进 + 无 bak 残留。

### 7.4 proot 侧单元演练（全过）

- 台账附件脚本对参考副本：sha256 MATCH（39c974c5…018）、31603 条、9/9 关键件。
- launcher.py 闸门三连：正式 engine_cmd 过闸 ✓；补丁后 stop 判定 shim 形态（含 boot-cache）放行 ✓；官方 3080 形态被端口判据拒绝 ✓；launcher-patch exec(globals()) 加载 ✓。
- 打过补丁的面板临时起服（/tmp 演练目录）：3091 绑定 + /api/status 200 + 补丁输出 ✓（演练面板已清，共享 panel-port.json 污染已复原 3081）。

### 7.5 遗留与判死

- 【遗留→装机】运行时全链（PackageManager 可见性/流式解包真机速度/token 捕获/面板加载）待李浩装机验证；失败看 Download/DSH-Go/engine-boot.log。
- 【遗留→B 批】credentials 值迁移、插件 pnpm 重装、aiyayi-bridge 挂载（import map 槽位）、auth overlay 决策。
- 【判死】「APK 保持 targetSdk 33 同时 proot 拉起」——W^X 前提下不成立，已降 28（DSH-Go 同款）。
- 【判死】「A 批挂 aiyayi-bridge」——auth/bridge 源不在 launcher 仓（在 DSH-Go 侧），import map 槽位未供给，挂载必炸启动；ai.patch.yml 降为纯 registry 兜底。
- 【环境纪要】实施班演练曾把共享 panel-port.json 写成 3091（旧 stage 的 launcher.py 无跳过开关）+ 演练面板杀残留——已全部清理复原，3081 现役面板全程无扰。
- [2026-11-29 08:52] apk-auth-trim（修复批 v0.5.1）：诊断定案引用 app-crash-diag-report.md——主案=v0.5.0-alpha 哈希 procedure 错位（量了解压流，manifest 锚定压缩流），已改回压缩流校验+verify 每4MB回调；v0.4.3 无崩溃（4连FATAL归v0.2）。本批同时：权限首启申请+EngineLog反序+panel-port重试+WebView第三方cookie、悬浮控件全撤（朗读/ADB移入面板scheme入口，AdbActivity独立页，一键连接127.0.0.1:5555第一顺位）、launcher.py控制台页加朗读/手机调试按钮（运行位已备份重启，3081 200验过，备份launcher.py.bak-pre-v051-004950）。versionCode 14，三绿+dex ALL-GREEN，产物娅伊面板-v0.5.1.apk。
- [2026-11-29 09:16] apk-auth-trim（无障碍接管批 v0.5.2）：AiyayiA11yService 自研上岗（AGPL 红线守：黑盒捕获活桥 16 工具 schema /tmp/bridge_tools_full.json，不碰字节码）；PhoneBridgeServer 对表 16/16（对表存档 docs/桥动词对表-v0.5.2.md）；Bug1 完成判据修复（判据等 A 批故意断开的 bridge 链=卡死根因，改 3090 可达+token 捕获）+Bug2 备案（写链未通非污染，与 Bug1 同根，双保险防线保留）；迁移命令清单 docs/无障碍迁移命令清单-只备不执行.md（等口令）。versionCode 15，三绿+dex ALL-GREEN，产物娅伊面板-v0.5.2.apk（bf18af61…）。
- [2026-11-29 09:52] apk-auth-trim（修复批 v0.5.3）：案1朗读开错门=instance_url 加 target=runtime（面板日志 3090 token 行判据，未拉起如实 ok=false，APK toast 转告绝不静默开 45973）；案2 OAuth 假过期=harvest 延迟重读（1s 首读+1.5s×3 次重读）+ RESULT_OK 已落官方域绝不判 expired（诚实文案"授权已完成，但令牌未获取到"）；案3 配对=bytecode 实锤 libadb PairingConnectionCtx.start() 无连接超时（new Socket 无限阻塞）→ AdbManager.pair 包 25s 守护线程 + 语义化报错（empty-code/bad-code-format/pairing-timeout）+ 弹窗重写（guide 文案/1分钟有效期/空值行内校验）+ 配对按钮提级①②两步显式；案4 待诊（与案3 同根概率高，配对修好才能验真）。versionCode 16，三绿+dex ALL-GREEN，产物娅伊面板-v0.5.3.apk，运行位已同步重启（双端点模式验证过）。
- [2026-11-29 10:13] apk-auth-trim（靶心批 v0.5.4）：配对弹窗输入框不渲染=dlg.setView(box) 从 v0.4.3 起就漏调（lead 亲读屏定靶+代码对照坐实，裸 create()+setButton=空壳弹窗，一行补上）；环境未运行插页（3090 不可达+未在跑→明显「拉起环境」按钮不自动拉，rootfsDir 改 public）；OAuth harvest 修复等 adb-pair-urgent 日志取证（本批不动）。versionCode 17，三绿+dex ALL-GREEN，产物娅伊面板-v0.5.4.apk（fbffc0b1…）。
- [2026-11-29 10:26] apk-auth-trim（闭环批 v0.5.5）：案1闪退=回主面板 addView 已挂 view（IllegalStateException）→安全摘挂换层；且此崩连带杀死 token 捕获线程=案2断点钉死（proot/node 成孤儿活着、token 随进程蒸发、重启后无处取回）。案2修=token/pid 落 prefs（persistToken）+孤儿接管（tryOrphanTakeover：3090 活+盘里有 token→恢复内存态不重复拉）+switchToPanelAfterBoot 去二次 180s 轮询（start() 返回即双门已过）+onCreate 孤儿场景直载 3090 token 页；stop 同步清盘。案3 harvest 复核链路完整（readOnce 三读+a:null 守卫），等日志。versionCode 18，三绿+dex ALL-GREEN，产物娅伊面板-v0.5.5.apk（750b223b…）。
- [2026-11-29 11:42] apk-auth-trim（收官批 v0.5.6）：案2 OAuth 假过期真根【smoke U8 日志实锤】=harvest 一直成功（a/r 键形态）但判定 contains("accessToken") 永不命中——一行改 '"a":"' 键判定，假过期全链消灭；案1 首拉回执=U4 卡死真根是案3 僵尸 proot 占 3090（孤儿 libproot u0_a387 占端口，start() 180s 撞超时）+U5 闪退又杀回执线程；案3 清尸=reapOrphanProots（拉起前扫 ps -A，uid 正则 u\d+_a\d+ 实时比对我 uid，只清自家 libproot 绝不碰 u0_a431 组；--kill-on-exit 核查=参数在 argv，收不了口因 install SIGKILL 直毙本体）；案2 自动重拉=三态判+首启标记 autoLaunchDoneVer（versionCode 比对，仅本机自举环境）；案4 状态文案=三级轮播（进程/token/面板应答+耗时+1.5倍超时提示）。versionCode 19，三绿+dex ALL-GREEN，产物娅伊面板-v0.5.6.apk（570fb0bb…），待 smoke 终验。
- [2026-11-29 11:50] apk-auth-trim（收官批 v0.5.7）：BootLogFeed 事件流单一真源（内存+boot-log.jsonl 双写）+EngineManager 五阶段埋点（①清扫②proot 拉起③token④端口⑤就绪，两行式+FAIL 红色置顶）+engine-boot.log 尾 20 行 RAW 混排+APP 终端区（等宽/深底/绿字/自动滚底/可上滑）+面板 /api/boot_log 端点+控制台终端卡围观（同款配色）。轮播文案退役。versionCode 20，三绿+dex ALL-GREEN，产物娅伊面板-v0.5.7.apk（b389768b…）。v0.5.x 真收官。
- [2026-11-29 11:57] apk-auth-trim（合规批 v0.5.8/v0.5.9）：BootLogFeed 写入层脱敏单闸门（李浩点名）——kv 形态 token/secret/password/key/authorization/bearer + 裸高熵兜底（JWT 三段式/32位hex/16位base64 段），值留前4后3中间***；python 对拍 9 例全过（含 Basic auth 漏网补丁）；EngineManager ③ token 捕获 ok 行源头改报长度+前缀（明文不进流）。versionCode 22 / v0.5.9，三绿+dex ALL-GREEN，产物娅伊面板-v0.5.9.apk（a5eedc2b…）。
- [2026-11-29 12:10] apk-auth-trim（读秒批 v0.5.10）：拉起日志区加①顶部常驻读秒行（每秒跳动，完成定格）②静默期心跳（>5s 无新事件插淡色 [+Ns] 等待中…，专治 node 冷探活 150s 长沉默；心跳行只在 UI 层渲染不进 jsonl 持久流防膨胀）；BootLogFeed 加 lastEventAt 判定源。versionCode 23，三绿+dex ALL-GREEN，产物娅伊面板-v0.5.10.apk（745760a6…）。
- [2026-11-29 12:13] apk-auth-trim（下潜批 v0.5.11，李浩现场目击定案）：长沉默根=五阶段止步"端口连通"，node 内部黑箱（pnpm 插件核对/冷探活 npmmirror，5s~150s+ 方差）。①读秒心跳上（v0.5.10 已备，此场景用武之地）；②探测可见化：端口等待循环每 10s 一行"端口未应答 (attempt N, Ns)"，连通行带 attempts；③stdout 实时进流（token 捕获循环逐行 RAW 喂 BootLogFeed，脱敏闸门统一管，node 启动输出如实可见，真日志>心跳），成功路径不再重复 feed 尾部 20 行（失败路径保留兜底）。versionCode 24，三绿+dex ALL-GREEN，产物娅伊面板-v0.5.11.apk（668198d9…）。
- [2026-11-29 12:17] apk-auth-trim（实时 tail 批 v0.5.12，回答李浩"node 内部日志能拉出来么=能"）：①startLogTailer 对 filesDir/engine-boot.log 实时 tail（-1 首挂定位末尾不回灌历史、轮转/暂缺 1s 重试+偏移超长回末、10 次 miss 退避），500ms 轮询逐行 RAW 进流（过 scrub 闸门），生命周期=②proot 拉起后起/⑤就绪或失败收尾停；②stderr 确认=redirectErrorStream(true) 合流（stdout/stderr 同一流，v0.5.11 stdout 喂已含）；③RAW 淡灰 #9AA49B 逐行 Spannable 分色（refreshTerminal 重写为 snapshotLines+逐行色值构建）。中途 python 切块误删方法群=git HEAD 恢复+精确单方法重做。versionCode 25，三绿+dex ALL-GREEN，产物娅伊面板-v0.5.12.apk（23a0f5b9…）。
- [2026-11-29 12:24] apk-auth-trim（pty 批 v0.5.13）：node 块缓冲根因——管道 4KB 堵积 pnpm 探活输出，tailer 无米下锅。修=启动命令外包 script -qfec（util-linux script，rootfs usr/bin/script 67KB 流式扫实锤在包；单引号包裹+内部 '\'' 转义；command -v 探测+无 script 兜底原命令直跑）；闸门判据四条全核对存活（MARK 串在 sh -c 单引号内原样出现/bin.js+端口现 cmdline 形态不变/boot-cache 不引入/validate_engine_cmd 输入未变）。versionCode 26，三绿+dex ALL-GREEN，产物娅伊面板-v0.5.13.apk（ff802b4e…）。若 script 后引擎仍沉默=真沉默，心跳读秒收底不再折腾。
- [2026-11-29 12:35] apk-auth-trim（看门狗批 v0.5.14，现场实锤）：scrub 正则灾难性回溯卡死日志线程（pty 长行+高熵串场景）→worker 停摆+jsonl 零落盘连带。修三层：①防回溯=入参截断 2000+高熵兜底只在 ≤500 短行+Pattern 预编译静态化（旧实现每次调用重编译）；②看门狗=单行 scrub>50ms 熔断本会话正则（放行原文+MASK-FAILED 标记，宁漏脱敏不卡死主流程，权衡记录在案）；③jsonl 零落盘=线程卡死连带（写入代码逐行 close 无独立疑点），①②修后自愈。python 对拍：4 长行 0.4ms（旧规则爆炸场景）、kv/bare 脱敏正确、长行>500 跳 bare 确认。versionCode 27，三绿+dex ALL-GREEN，产物娅伊面板-v0.5.14.apk（57b6317b…）。
- [2026-11-29 12:39] apk-auth-trim（分色漂移修复 v0.5.15，李浩唯一目击）：根因=旧 refreshTerminal 用 plain.indexOf("\n",idx) 搜行界——RAW 行 text 内部含换行（pty 多行拼接）时一逻辑行吃多个物理 \n，颜色映射逐行错位（灰→全绿漂移）。修=①行渲染前剥内部换行（1 逻辑行=1 物理 \n）②行对象按 level 取色不存着色串③全量重建 Spannable 精确行区间 setSpan（心跳/失败头也入色表）。python 对拍三场景（心跳刷新/新 RAW 到达/FAIL 置顶）分色恒等+旧逻辑错位复现。versionCode 28，三绿+dex ALL-GREEN，产物娅伊面板-v0.5.15.apk（bf3fd0e3…），修完等李浩复验一眼。
- [2026-11-29 12:48] apk-auth-trim（写入链根修 v0.5.16，终验落第二格=jsonl 两版修复仍零落盘+RAW 一行断流，病灶不在 scrub）：①首行无条件先写（init 时同步写 {"t":"init","phase":"boot"} 头行，链活/没启动当场区分，失败 Log.e 不静默）；②log() 全链 catch Throwable（降级内存流+Log.e 全栈，jsonl 写失败单独 Log.e 不影响内存流，任何单点异常不弄死线程）；③路径自证（mkdirs+probe.txt 写删探针，拒则改道 app-specific external，面板 /api/boot_log 双源读 Download 优先/app-specific 兜底）。versionCode 29，三绿+dex ALL-GREEN，产物娅伊面板-v0.5.16.apk（48511904…）。日志体系（v0.5.7 起步）验收=smoke jsonl 存在且行数>10+RAW 持续滚动+3090 翻页。
- [2026-11-29 12:55] apk-auth-trim（pty 副作用根修 v0.5.17，证据链完整）：script 起效后 node 自报 URL 即挂起（3090 LISTEN owner=launcher+TCP 通+HTTP 零响应+stdout 静默）=dsh 检测到真 controlling TTY 走交互分支。修=保输出去控制终端：setsid 剥离 controlling terminal（rootfs usr/bin/setsid 67KB 实锤）+ stdin 重定向 /dev/null 两层叠加。判定：3090 HTTP 401/200+RAW 成串=成功；仍挂起=TTY 检测更深（TERM//proc fd），如实回报。versionCode 30，三绿+dex ALL-GREEN，产物娅伊面板-v0.5.17.apk（3763b774…）。jsonl 落点 app-specific 保持现状（功能已通），Download 双写此批不做。
- [2026-11-29 13:06] apk-auth-trim（附屏批 v0.6.0-alpha 第一段）：VirtualScreenManager（createVirtualDisplay "aiyayi-test" 1080x1920@160 FLAG_PRIVATE|OWN_CONTENT_ONLY——PRIVATE 符号不在旧表数值 0x4 直传；无实体呈现=隐形）+PresentationHolder 载体（挂 WebView 载 3081 面板）+AdbActivity 测试开关（prefs test/vdisplay 默认关）+CDP 通道（prefs test/cdp 或勿扰屏开→setWebContentsDebuggingEnabled(true)）。②CDP 断言/③smoke --vdisplay 未入本批（分段交付：先主屏无感+副屏活）。versionCode 31，三绿+dex ALL-GREEN，产物娅伊面板-v0.6.0-alpha.apk（9ef4df62…）。
- [2026-11-29 15:07] apk-drain-fix（pty 排水根修+matcher 双 find 修 vc34，双根因合并批）：根因①读端停摆=EngineManager token 捕获循环 break（原 :306）后 proc.getInputStream() 无人读，script pty slave 缓冲 ~4KB 涨满→node 写 stdout 永久阻塞→event loop 冻死（listen 不 accept/CPU=0/日志静默）；根因②matcher 双 find=`if(!m.find()) m=anyUrl...; if(m.find())` 连续两次 find()——TOKEN_URL 命中后匹配区已推进，第二次必 false→捕获块永远进不去→token 恒 null→循环卡 readLine 无限挂起（流水线同事 java-test/DoubleFindTest 坐实 find#1=true find#2=false 可复现，vc31/vc32 "卡 RAW"的 APP 侧 A 形根因；TOKEN_URL 未命中走 anyUrl 新 matcher 反而成功=老样本自愈）。修三件：①handOffDrain 永续排水线程（token 后移交同一 BufferedReader 绝不 close，逐行 RAW 喂 BootLogFeed 直到进程退出/stop 收尾，stdout 关闭 running=false 防假运行；BootLogFeed LINES 原有 500 行上限核实无需改）；②matcher 修=命中判据落 boolean hit 局部变量、fallback 换 anyUrl 新 matcher 重 find（javap 佐证 slot18 istore×2+两次 find 分属不同 matcher）；③argv env 白名单注入 SSH_CONNECTION=1（env -i 穿透要求走 argv 层；--no-open 核实已在 251 行+3080 现役 cmdline 同款）+脱敏平反派案 SCRUB_ENABLED 恢复 true（BootLogFeed/EngineLog，卡死与脱敏无关检验结案）。versionCode 34 / 0.6.0-alpha，三绿+dex ALL-GREEN，产物娅伊面板-v0.6.0-alpha-vc34.apk（6d39ea1050f8a336…，vc33 产物已删防误装）。不动五服务现役进程，未 pm install，未碰 smoke_test.sh。
- [2026-11-29 16:55] mig-batch（B批迁移 vc35，双侧联动批）：产品=检测→实例列表（默认选中内容最多者）→授权屏（明示凭证/插件配置/模型配置/补丁/账号态，不含会话历史）→全自动打包→传输→落位→依赖安装→拉起带家当引擎。**proot 侧**（launcher.py，运行位+仓 pwa+APK assets 三处同步）：新增 GET /api/migrate/instances（扫 /root/.dsh* 家底估算 bytes/plugins/config_files+凭证 sha256 前16位指纹+引擎端口探测，凭证值零读取零返回）、POST /api/migrate/run（薄封装调 tools/mig_pack.py pack，幂等防重+绝不覆盖旧包，实测真包 20261129-082457 生成并 adb push 落 APP external dir sha256 复核过）、GET /api/migrate/status（打包状态轮询）、GET /api/migrate/package?name=（staging 限内 basename 下载，穿越拒绝实测）；面板控制台页加「📦 迁移」磁贴（aiyayi://migrate，与朗读/ADB 同款双列网格）。**修复批顺带三件**：①api_instance_url 函数体被 v0.5.7 commit cde189b 误删 def 行（路由 500 NameError 实测坐实），从 git 759a7d6 原样回归；②_port_free SO_REUSEADDR 0→1 与 ThreadingHTTPServer 真实 bind 同口径——TIME_WAIT 残留曾让面板冤走随机端口（本批重启实测复现 4 次）；③boot_log 双源读（v0.5.16 仓内版）并回运行位。面板重启踩坑沉淀：proot 内 /proc/exe 是 libtawcroot.so 不可作进程判定（exe 过滤 kill 循环从未命中→四进程堆积），须用 cmdline；3081 释放延迟（TIME_WAIT）须循环等待重试——修后一轮直绑成功。**APK 侧**：MigrationActivity 独立原生页（五步交互：检测 3081 不可达降级=如实「未检测到可迁移实例」/列表默认选中 bytes 最大者/授权弹层/四阶段行 打包→传输→落位→依赖安装/完成亮拉起钮）；MigImporter 导入器（总包 sha256+逐成员流内 sha256 双校验→staging 解包→幂等 apply：目标不存在或源更新才覆盖、目标更新拒并记录、内容一致跳过；mode 按 manifest 恢复 Os.chmod 0600 凭证；dsh-home/→root/.dsh-launch、overlay/etc|opt→rootfs 对应绝对路径映射）；依赖安装=DSH_HOME 内 .mig-pending 标志位+/opt/dsh-app/ay-mig-pnpm.sh 守卫脚本+EngineManager innerCmd 前缀（无标志位首行 exit 0 零副作用，vc34 拉起链行为不变；pnpm 失败保标志位不挡引擎 exec）；传输双通路=adb push（打包器首选）+GET /api/migrate/package HTTP 兜底（external dir 无 status 同名包才走，防陈旧包）。凭证注入结论：EngineManager {GUEST_ENV} env 层注入不需要——credentials.yaml 经导入器落 DSH_HOME 后引擎原生读取（0600 mode 已恢复），env 注入仅作凭证文件缺失时的备选，未实现。versionCode 35 / 0.6.0-alpha，javac/dx/apksigner 三绿，静态验收：apksigner verify 过+证书 SHA-256 与 vc34 全同（2eee0901…f5590f9 覆盖装兼容）+badging versionCode 35+权限清单无增减+dex 单文件关键串全中（MigrationActivity×23/.mig-pending×3/ay-mig-pnpm.sh×2//api/migrate/run·instances/target-newer/未检测到可迁移实例/授权并开始迁移，中文按字节级 grep 复核）。产物娅伊面板-v0.6.0-alpha-vc35.apk（4,523,704B，sha256 30271955784c60cb…b752a）。红线全守：未 pm install、未碰五服务现役进程（45973 受管实例全程无扰 401）、smoke_test.sh 零接触、keystore 未动、3080/3082/52123 只读、凭证值零读取零落日志（API 只出指纹）。遗留→装机验证：MigrationActivity 端到端真机迁移（含 pnpm install 实跑）、3091 面板 3081 磁贴在新 rootfs 的渲染。
- [2026-11-29 17:15] mig-hotfix（B批迁移 vc36 热修批，李浩首航反馈驱动）：首航五步全通（打包/传输/落位/依赖标志/完成弹窗）但暴露结构性误判——target-newer 幂等规则在「首次迁移到新解包模板」上拒反：/root/.dsh-launch 的 mtime=RuntimeExtractor 解包时刻必然新于任何源，凡模板快照与当前 /root/.dsh 有差异的 5 件（cordis.patch.yml/package.json/pnpm-lock.yaml/pnpm-workspace.yaml/storages/workspace.json，恰是最该迁的用户改动件）全被拒。修四件：①MigImporter 首迁/再迁双模式——标记文件 /root/.dsh-launch/.aiyayi-mig-applied（选 rootfs 内标志文件不选 prefs：标记语义属"这份 guest 数据是否被迁过"，随 rootfs 生命周期，清数据/重装 APP 回到未迁态；prefs 覆盖装保留反而误判）；标记不存在=首迁，target-newer 件「备份后覆盖」（<原路径>.pre-mig-bak-<ts> 留 rootfs 内，Os.chmod 按 manifest），标记存在=维持拒绝保护（防引擎运行后重写的活件被旧包倒灌）；标记写失败不阻断（下次仍按首迁=安全侧）；②MigrationActivity 完成态允许重跑（「迁移」钮改「重新迁移」，startMigration 重置文案重跑，幂等设计）；③instances API 端口归属修正——vc35 全局端口塞进每实例导致 .dsh2(实际 45973) 误显示 3080，改 /proc cmdline --port + environ DSH_HOME 精确映射（_mig_engine_port_map），归属不到=空列表；④列表「引擎未运行」如实显示+默认选中复核（代码严格 bytes>best 选最大者，首航截图选 .dsh2=李浩手选，逻辑无偏差）。模拟判定（staging 085833 真包+manifest，Python 移植 decide/apply 判定路径）：579 件逐成员 sha 全过；首迁=0新写/574一致跳过/5备份覆盖（清单与读屏被拒清单完全一致，备份件存在+内容=模板旧版+覆盖后=包内版本 sha 对）；再迁（引擎重写活件场景）=574跳过/5拒，对表一致。versionCode 36 / 0.6.0-alpha，javac/dx/apksigner 三绿，dex 关键串全中（pre-mig-bak×2/重新迁移/首迁覆盖×2/引擎未运行/.aiyayi-mig-applied），证书 SHA-256 与 vc34/35 全同（2eee0901…f5590f9）。产物娅伊面板-v0.6.0-alpha-vc36.apk（4,523,704B，sha256 473758ebb793872b…）。proot 侧 launcher.py 端口归属修正已重启生效（3081 回归全绿，45973 无扰）。vc34/vc35 其余行为零改动。
- [2026-11-29 17:30] mig-hotfix2（vc36 规格修订追加批，守卫链加固+结果落盘+复用防堆积）：追加四件——①守卫三级 pnpm 获取链（①直接 pnpm ②corepack pnpm ③corepack enable 后 pnpm，每级失败原因落日志）+ 状态文件 DSH_HOME/.mig-guard-status.json（ts/phase/pnpm_path/install/fail，每次执行覆盖写）；★通路勘误：守卫状态文件在 APP 私有 rootfs 内，proot(3081) 不可达——/api/migrate/status 读不了它，读者=MigrationActivity 经 filesDir 直读（refreshDepsLine 轮询 10×1.5s，无文件=「守卫未执行待引擎拉起」，有文件按 install=success/fail+pnpm_path+fail 渲染真实判定），3081 status 维持打包态不掺和；②MigImporter 结果落盘：每次导入结束（成功/失败两路都写）写 APP external dir aiyayi-mig-result-<ts>.json（计数+conflicts/first_overwrite/errors 全量清单非 UI 截断版+target-newer 件 mtime 对比行），失败静默不阻断导入；③run 入口 5min 新鲜包复用：_mig_fresh_package 扫 staging <300s 且 tar+manifest+delivery.json(pushed=true) 齐备的最新包，命中直接回 done+reused=true（防手滑连点同 sha 包堆积），实测 30s 前包命中/还原后过期 None 双向过；④守卫真实验证抓到并修掉一个真 bug：tier3 成功后 PNPM="corepack-enable pnpm" 作为命令串执行时被 sh 拆词→命令名 corepack-enable 不存在→install 必败（stub 演练场景 A 实锤），修为 PNPM="pnpm"（enable 后已在 PATH）。守卫 stub 四场景终验全过：A(tier1缺→tier2败→tier3成)=success/pnpm、B(tier1直接成功)=success/pnpm、C(全链失败)=failed+原因、D(无标志位)=rc0 静默零状态文件（幂等零副作用）；状态 JSON python json.load 可解析。vc36 终版 4,527,800B，sha256 前16=84ae3e9d69cdc6b1，三绿+证书同串+dex 关键串全中（.mig-guard-status.json×4/aiyayi-mig-result-/corepack enable×3/mtime_compare/first_overwrite_all 等）。产物已覆盖落位 Download/DSH-Go/娅伊面板-v0.6.0-alpha-vc36.apk；launcher.py 三处同步（运行位 25960 已载终版，3081 回归全绿 45973 无扰）。
- [2026-11-29 18:15] mig-v37（vc37/0.6.1-alpha，B批收尾后拓扑统一批，李浩四条拍板+规格变更一次）：★版本命名规范（李浩拍板，从本批起）：versionName 跟批次走 0.6.1-alpha（下批 0.6.2 递推），文件名去 -vcNN 后缀=娅伊面板-v0.6.1-alpha.apk，versionCode 内部单调 37（manifest 不动）。四条改动：①【优先级第一链】拉起完成落 3091 管理页——switchToPanelAfterBoot 两条拉起路径（首启自动 :766+引擎掉线手动 :406）改载 3091（≤60s 判活轮询，未起回落 3090 token 页不白屏）；onCreate 孤儿接管恢复路径同改；MigrationActivity 拉起成功后留页显示「进入管理页（3091）」就绪按钮（置顶+3091 判活等待态，finish 回主壳载 3091）——入口唯一=管理页，节奏归用户；★EngineManager innerCmd 加 3091 判活拉起前缀（profile.d 钩子只跑登录 shell 而拉起链不经过它——3091 一直死的实测根因；launcher.py 在位+无 [l]auncher\.py 进程才 nohup，防自唤醒同款）。②「进入 DSH」统一 3090：instance_url 默认分支 3090 优先——★前置验证双日志源皆死（instance.log 0 条 3090 行、boot-log.jsonl 不在盘、v0.5.8 脱敏闸门挡明文），token 权威源=APP EngineManager 落盘 runtime-url.json；★落点勘误：proot 读 APP external dir 被 scoped storage 读向也挡（_bp1 只测了写向），主落点改 /sdcard/1/dsh/runtime-url.json（proot 可读实证区，同 panel-port.json 惯例）+external dir 次落点兜底；persistToken/stop(tombstone)/orphan takeover 三处同步刷新；面板 btnDsh 点击现查 instance_url（runtime_alive=false→toast 引导「先拉起环境」，活→local tab url 跟随刷新）；local tab 改名「自家环境(3090)」；target=runtime/managed 语义保留（managed 强制旧口径）。③3082 降级标签：footer 三标签（官方→3080 只读过渡/旧受管→3082 寄宿 DSH-Go/自家环境面板→3091），入口保留非默认。④迁移完成态重启确认卡：finishOk 判 membersApplied+firstOverwrite>0 且 3090 活→「⚠ 需重启生效」+「重启引擎使配置生效」红钮→确认弹层明示"会断开当前引擎会话（未保存对话先保存）"（3082 活会话教训）→stop（清 token 盘）→手点「拉起环境」走真重启+guard 重跑 pnpm；孤儿接管逻辑不动。注：3081 的 PIDFILE 现记 3082（本面板受管实例=李浩当前会话），instance_url fallback 仍正确带出其 token——3090 未拉起时面板入口不残废。vc37 三绿：apksigner verify+badging versionCode 37/0.6.1-alpha+证书同串（2eee0901…f5590f9）；dex 关键串全中（进入管理页（3091）×2/等待管理页就绪/重启引擎使配置生效/停止并重新拉起/runtime-url.json×2/会断开当前引擎会话/管理页未起×2）；3081 重启后回归全绿（status/instance_url[alive=false fallback 正确]/三 footer 标签/tab 名/3082 无扰 401）。产物娅伊面板-v0.6.1-alpha.apk（4,531,896B，sha256 前16 2a32cc6b87b52fc0）。遗留→装机：3091 判活拉起实测（vc37 装机后 EngineManager 拉起链首验）、迁移全链重跑（runtime-url.json 首落盘验证 instance_url preferred 分支）、插件升级单（1.25.2→1.25.3 等 lead 口令单独执行）。
- [2026-11-29 18:40] mig-v38（0.6.2-alpha/vc38，3091 自家环境化第一期，五案合并热修）：★⑤判活误判根修=3091 装死真根因——pgrep -f '[l]auncher\.py' 在 proot /proc 共享命名空间撞宿主 3081 的 launcher.py（宿主进程常驻→APP rootfs 内判活恒真→永不拉起；现场实锤 pgrep 命中宿主 pid 1690/11457）。判活改 TCP connect 127.0.0.1:3091（/dev/tcp 设备文件 sh 内建零依赖）：EngineManager innerCmd 判活段+GuestSetup profile.d 钩子两处同改；stub 对比验证=新判据看 3091 端口真相（closed→拉起）、旧判据恒真。①3091 self-mode：AY_SELF_MODE=1 环境变量/pidfile 3091 双判据（宿主 3081 永远 False⑥）；instance_status 自家口径=runtime.pid 判活+TCP 3090 兜底双保险（EngineManager innerCmd 落 /root/.dsh-launch/runtime.pid+stop 清账同步补）；api_start self=3090 活→提示已运行/死→引导「请在 APP 迁移页拉起」（3091 无权替 APP 拉引擎，架构边界）；api_stop self=引导 APP 侧操作（面板不发信号）。②环境检查卡自家化：面板 3091/引擎 3090/rootfs 磁盘/node/内存+引擎 pidfile 六项全自家实测（proc/df/TCP），不读 panel-port.json 与宿主 pidfile（3081 账本）。③插件卡目标 self 化：PLUGIN_PROFILE_DIR 自家=/root/.dsh-launch/profiles/web（3081 保持 .dsh2 旧账）；worker 自家口径=3090 活跳过停止（盘上装新版本+装完引导 APP 重启生效）/死跳过停止；无重启段（无权 start）；npmmirror 照旧。④footer self 简化（自家环境面板（管理页）· 引擎 3090 · 停止/拉起引擎请在 APP 侧操作，宿主链接全删）；PROTECTED_PORTS self 并入 3090/3091（自家端口组）。验收：宿主 3081 复归回归全绿（PROTECTED=[3080,52123] 实例 3082 无扰）；self 演练面板（/tmp/self-stage AY_SELF_MODE=1 :9081）全点测=PROTECTED 四口组/instance_status 活态（真 3090）/api_start already_running/api_stop 边界文案/env_health 六项（3090 监听中+pidfile 无）/footer 自家文案/plugin 目标自家（local=None 因迁移未重跑，合理）；死/活两态模块级模拟 PASS（TCP 假死+死账→running=false 引导文案；死账+TCP 活→running=True）；演练场已清（cwd 判定精确杀，宿主无扰）。vc38 三绿+证书同串+dex 关键串（/dev/tcp/127.0.0.1/3091×2/runtime.pid×3）。产物娅伊面板-v0.6.2-alpha.apk（4,531,896B，sha256 前16 8a6a9d2eda2e8ee6）。launcher.py 三处同步（宿主 3081 pid 8123 复归）。遗留→装机：3091 判活拉起首验（vc38 起拉起链必带面板）、迁移重跑后 env_health pidfile 在、插件升级单仍等 lead 口令。
- [2026-11-29 18:47] mig-v39（0.6.3-alpha/vc39，curl 依赖最小热修）：env_health TTS 探活 subprocess curl→urllib（APP rootfs 无 curl 二进制，subprocess 必 FileNotFoundError 而宿主 52123 实际活——探活方式错非服务死）；urllib 实测 52123=200 验证方案。全扫 launcher.py subprocess 外二进制依赖：curl 唯一调用点已修；其余 npm×4/pnpm×2/×4/node×2 属插件/引擎更新链（self 口径 worker 用 pnpm 走 PATH，rootfs 有 /usr/local/bin 软链；3081 宿主链不进 rootfs）——按最小 diff 口径不动，风险留观。宿主 3081 重启载入后 env_health 全绿 all_ok:True（TTS 桥 52123 HTTP 200 真值回归）。vc39 三绿+证书同串，产物娅伊面板-v0.6.3-alpha.apk（4,531,896B，sha256 前16 9db51abb3f62dfa8）。launcher.py 三处同步（宿主 pid 19243）。其余不动。
- [2026-11-29 19:05] mig-v40（0.6.4-alpha/vc40，runtime-url 自报家门+引擎卡+快照守卫，四案一包）：①★双落点两头堵死改 APP 自报家门——launcher.py 新端点 POST /api/runtime_announce（port 校验锁 3090/token 写 proot 内本地账本 LAUNCHER_DIR/runtime-url.json 原子换入+内存缓存降级，token 零落日志）；instance_url 账本改读本地账本（/sdcard 与 external 双落点代码全删不留死代码——proot 读 external 被 scoped storage 挡+写 /sdcard 的权限根都已坐实）；兜底闭环=账本空+TCP 3090 活→runtime_alive:"unknown" 提示"等 APP 重报/重新拉起"（3091 重启丢账场景），APP EngineManager persistToken 后 announceRuntimeUrl 异步 POST（拉起链顺序 引擎→面板→announce 天然闭环，失败静默不挡链；死机 tombstone 不 announce）。账本探活统一走 _tcp_alive（可测/可复用，内联版已废）。②引擎卡"未知"根修：ENGINE_DIR 随 SELF_MODE 三元（self=/opt/dsh 即 rootfs 内 /usr/local/bin/dsh shim 的实包路径（DSH-Go 模板同款，装机后 _engine_local_version 读 rootfs 包），host=/opt/dsh2-engine 现值不变）。③③快照守卫：build.sh 新增 2.5 步——打包前 md5 比对 workspace vs assets launcher.py，漂移 FATAL 退出（vc39 urllib 修复漏装包的教训制度化）；**本批守卫首跑即抓到真实漂移**（workspace d655bb34 vs assets 7056066e——①的账本改动没同步进 assets），同步后绿过，防再犯机制当场生效。④TTS/urllib 随快照一致自然进包。验收：announce 三态演练面板实测（正常登记+账本写盘原子文件/preferred 分支 SIM-TOKEN/账本空+TCP活=unknown 文案+port 校验拒绝 3080）+宿主 3081 回归（announce sanity 过+账本清后 unknown 形态正确+env all_ok True+instance 3082 无扰）；vc40 三绿+证书同串（2eee0901…f5590f9）。产物娅伊面板-v0.6.4-alpha.apk（4,535,992B，sha256 前16 597eeab3b00fc3ab）。launcher.py 三处同步（宿主 pid 11939）。遗留→装机：announce 真链路（APP vc40 装机后拉起→3091 账本→「进入 DSH」preferred 全链）、插件升级单仍等 lead 口令。
- [2026-11-29 20:40] mig-v41（0.6.5-alpha/vc41，self判据双保险+探活时限隔离，三案）：①SELF_MODE 判据双保险+双定义清理合一——launcher.py 两处 _detect_self_mode 合一（唯一权威：主判据=EngineManager 判活前缀显式注入 AY_SELF_MODE=1 env（innerCmd 拉起 3091 段 AY_SELF_MODE=1 nohup 前缀，env 在则 env 说了算），次判据=config panel_port==3091 兜底，宿主 3081 永远 False）；这是"引擎卡未知"根治——ENGINE_DIR 三元（vc40）随判据活。②env_health 探活时限隔离——urlopen timeout 5→3s；api_env_health 拆 _env_health_impl+8s 总时限壳（线程+join(8)，超时项标"探测超时（>8s…）"不全卡死；单线程 HTTPServer 的 handler 严禁无时限外呼=vc40 双进程挂起案教训制度化）；实施中踩两脚拆分坑（inner 改名被重组吞/替换锚错位→NameError 当场暴露当场修，impl 直调验证过）。③3090 挂起案挂账：_self_instance_status 尾注释+台账（形态=TCP LISTEN 在+CLOSE_WAIT 积压但 HTTP 零应答 recv timeout，宿主侧 curl 同 000=node event loop 冻死；本轮不修，vc41 后复现再取证）。验收：宿主 env_health all_ok True（真值+壳无超时）；AY_SELF_MODE=1 注入模拟（演练面板 :9081）→ /api/status self_mode:true+protected 四口组 ✓；vc41 三绿+证书同串+dex 关键串（AY_SELF_MODE=1×1/runtime_announce×1/runtime.pid×3/会断开当前引擎会话×1/进入管理页（3091）×2）+APK 内 assets launcher.py md5=workspace 终版（守卫绿过；"探测超时/挂账"等串在 py=assets 非 dex，验收口径修正）。产物娅伊面板-v0.6.5-alpha.apk（4,535,992B，sha256 前16 1bba8bed7cc64a70）。宿主 3081 重启载入（pid 6735→24844→6735 轮换中载入终版，回归全绿）。插件升级单继续挂起等口令。
- [2026-11-29 20:58] mig-v42（0.6.6-alpha/vc42，3091拉起显式状态机+python静默死根治+APP切断308x，四案一包）：①3091 静默死案根治——GuestSetup.verifyPythonLauncher（prepareAll 尾调用）：/opt/python/bin/python3→python3.12 实体→/usr/local/bin/python3 三级校验，全缺=显式抛错进拉起链 FAIL 行不静默（rootfs python3.12 实体在 opt/python/bin/ 实锤=台账 11 行 pass2b 勘验）；EngineManager 判活分支 python 路径不再写死（用校验返回值）；拉起链 3s 存活确认线程（proot 起≠面板起：3091 探 3s，未起=launcher.out 尾 4KB RAW 喂 BootLogFeed，stderr 原文不再被 nohup 吞）；dumpForensics 第⑥通道（launcher.py 存在性/size/mtime+launcher.out 尾 30 行）。②插页状态机重排（李浩拍板撤静默回落）：判活中=插页"拉起中…（管理页判活已用时 Ns）"心跳照跳；60s 失败=停插页不跳——红字"管理页（控制页）拉起失败"+原因行+「重试管理页判活」钮（重跑判活链 ≤30s）+平行说明"引擎已就绪，进入 DSH 不受影响"；判活成功=正常跳 3091 控制页。原则=引擎与管理页生命周期分开汇报、失败显式化。③原"回落 3090+提示行"方案作废，替代态=enterPanel(url,isPanel) 参数化+showEngineBanner 仅留引擎回落时用（主路径已不静默回落）。④★APP 全面切断 308x（李浩追加拍板）：launcher.py instance_url self 模式下 runtime 不可用=如实报（不回落 managed）；_api_instance_url_managed 在 self 模式直接拒绝（自家面板不服务旧世界）；3081 footer 降级链接保留（旧世界自己的页面）；APP Java 侧：MainActivity panelUrl/PANEL_PREFERRED_PORT 3081→3091+错误页文案改自家口径、MigrationActivity panelPort 3091+四处文案 3081→管理面板（3091）、VirtualScreenManager 副屏 3081→3091；**终证：dex 内 http://127.0.0.1:308x URL 残留=0**（grep 实测）。vc42 三绿+证书同串+dex 关键串全中（重试管理页判活/管理页（控制页）拉起失败×2/拉起中…（管理页判活已用时/管理页未就绪，已进入引擎界面/verifyPythonLauncher×2/3s 存活确认/launcher.out×9）。产物娅伊面板-v0.6.6-alpha.apk（4,535,992B，sha256 前16 94602e94b40c5a7c）。④李浩手机现场保留勿复位已遵（未 pm install 未碰现役包）。遗留→装机：python 路径校验+3s 存活确认真链路、状态机失败态实测（需 3091 复现装死场景）、插件升级单仍挂起等口令。
- [2026-11-29 21:05] mig-v43（0.6.7-alpha/vc43，3091 自杀案一行修+patch 去重）：①SELF_MODE 自绑豁免（smoke-vc32 口径最小 diff）——run() 启动自检加 `and not (SELF_MODE and preferred == SELF_PANEL_PORT)`：保护语义收窄为"约束 start/stop 动作不约束自绑"（vc41 ④把 3091 并入自家端口组后启动自检撞上它自杀——RAW 取证通道立功死因一行可见）。api_start/api_config 两处保护保留不动。双验：self 模式 3091 正常绑定启动成功（演练面板 bound 3091+self_mode:true）+保护拦截仍在（api_start already_running 先拦+config 层 3080/3090/3091 全拒——修一个没破一个）。②launcher-patch 4 连重复加载去重——AY_PATCH_LOADED 幂等守卫（重启竞态下 __main__ 段多次 exec 实测），第二次 load SKIP 验证过。vc43 三绿+证书同串+快照守卫绿过（205832a7）。产物娅伊面板-v0.6.7-alpha.apk（4,540,088B，sha256 前16 01d0c18ea58afc75）。宿主 3081 复归 200。插件升级单继续挂起等口令。
- [2026-11-29 21:35] mig-v44（0.6.8-alpha/vc44，文案三层清零+迁移枚举排除+迁移卡SELF隐藏+自动拉起开关+remote绑定核验+引擎更新动作禁用，六案一包）：①文案三层清零（vc40 ②数据三元后文案没三元的兄弟案）——引擎卡描述 PAGE note 占位 __EK_DESC__（self=自家 rootfs /opt/dsh 口径/host=原文）；ekNote 缺省+ekUpdate confirm 文案数据化（API engine/status 响应带 desc_idle/desc_confirm 按 SELF_MODE 生成，前端不写死 host 串）；wdog 行 self 口径=「引擎探活 · 自家 3090」（数据 inst.running，自家环境无 3080 看门狗概念改探活行，逻辑上更对）；红线 note/API 文档 watchdog 字样占位 __REDLINE_NOTE__/__WD_NOTE__；**self 渲染页 308x 字样实测=0**（host 页保留 6 处旧口径=旧世界自己的页面）。②迁移枚举 SELF 排除——_mig_detect_instances 排除 SELF_HOME（自家环境不是可迁移实例；实测 self 枚举=[.dsh,.dsh2] 无 .dsh-launch）。③迁移磁贴 SELF 隐藏——PAGE 磁贴整格 __MIG_TILE__ 占位（self 置空+磁贴数注两入口/host 保留三入口；迁移入口只保留在 APP 迁移页）。④自动拉起开关——config API 加 auto_relaunch 布尔（默认关）；MainActivity autoRelaunchEnabled 读 rootfs config.json（读不到=关安全侧）；else 分支开=autoTapRelaunch/关=插页手点；开关本体落 3091 控制页设置区（经 /api/config 落盘，选面板侧理由=李浩在控制页顺手拨、APP 侧零新 UI）。⑤remote 绑定接线核验——面板内 https 直开知乎授权路径 grep 0 命中（不存在无需删）；btnBindRemote 已是 aiyayi://account scheme；AccountActivity TokenStore.save→ApiClient.devices(Bearer /api/v1/devices)→parseDevices→renderDevices 链完整在位（:267/:305/:520/:524）——零改动核验通过项，授权全链真机复现（李浩手点→oauth-debug.log harvest 事件→设备列表真数据）留装机验证。⑥引擎更新动作层 SELF 禁用（李浩点破"更新的是 308x 的？"——vc40 只修了显示层）：api_engine_check/update 在 SELF_MODE 直接拒（"自家引擎随环境版本走，暂不支持面板内更新（rootfs 资产整包，更新=环境换代经 APP）"——诚实行为优于错误动作：动作链在 self 下面板无权重启引擎=断头，npm in-place 动 rootfs 资产包=错误目标）。vc44 三绿+证书同串+快照守卫绿过（ad75ed9e）+dex 关键串（autoRelaunchEnabled/auto_relaunch/重试管理页判活）+308x URL 残留=0+APK 内 py=workspace 终版（a6480c27）。产物娅伊面板-v0.6.8-alpha.apk（4,540,088B，sha256 前16 b9b326a35155c566）。宿主 3081 回归全绿（迁移磁贴在/dsh2-engine 文案保留=旧世界页面不动）。插件升级单继续挂起等口令。
- [2026-11-29 21:45] mig-v45（0.6.9-alpha/vc45，李浩三反馈批——启停权交还+迁移入口留门+vc44 合并定稿七案随包）：①启停权交还 3091（李浩拍板 b 方向：3091 就是自家环境管理中枢，runtime.pid+TCP 能力具备，vc38"面板无权"过度保守）——api_start self 死→真拉（/usr/local/bin/dsh shim 同款命令写 runtime.pid，≤20s 端口探测）/活→already_running；api_stop self=按 runtime.pid 停（SIGTERM 整组→3s→SIGKILL）+**红线复检**（cmdline 必须 bin.js+port 3090 特征，假 pid 实测拒："不是 3090 引擎特征，拒绝停止（红线）"）；账空+端口活=引导 APP 链（不瞎杀）。②迁移入口定性+留门：APP 原生迁移页可达（MainActivity aiyayi://migrate 拦截 :125 在=vc44 ③后"迁移没了"是入口挪家非 bug）；3091 控制页磁贴隐藏后加一行小链接"重新迁移（经 APP）"（aiyayi://migrate，给"想再迁"留门非大磁贴）。③更新保持禁（vc44 ⑥文案已对）。④vc44 合并定稿七案随包（文案三层清零/枚举排除/磁贴隐藏/auto_relaunch 开关/⑤绑定卡浏览器分支 UA '; wv)' 检测→浏览器 alert 引导回 APP 不跳 dsh.r2049.cn（网页授权无人收割根因）/⑥host 插件补装=patchHarnessRemote（MigImporter 导入链对 staging 副本 package.json 补 ds-harness-remote@0.6.8，守卫 pnpm 链自动装；已存在跳过幂等）/⑦面板展示闭环=AccountActivity 登录成功后 syncRemoteHostToPanel POST 3091 /api/config remote_hosts["账号设备（APP 内查看）"]（url=官方云 app 页带 token；失败静默不挡登录；设备详情留原生页）。验证：self 页 308x 字样=0/迁移磁贴=0/小链接=1/engine check self 拒/枚举无 .dsh-launch/auto_relaunch 落盘/start already_running+stop 红线复检假 pid 拒+账空引导分支全实测；vc45 三绿+证书同串+dex 关键串（syncRemoteHostToPanel/patchHarnessRemote/ds-harness-remote×2/账号设备×2/autoRelaunchEnabled）+308x URL=0+APK 内 py=workspace 终版（1d2b0245）。产物娅伊面板-v0.6.9-alpha.apk（4,540,088B，sha256 前16 1c6e9426b80c9fd4）。实施修三编译错（Runnable this/self+patchHarnessRemote 声明序）。宿主 3081 回归 200。插件升级单仍挂起等口令。0.6.x 收官候选，等李浩终验。
- [2026-11-29 21:50] 【vc46/47 立项存档·环境换代（C 批雏形）】lead 批准拆批排产（终验后启动）：**vc46=检测/获取/校验/解包换代模式**：①版本检测=DshGoLocator manifest（rootfsSha256/Bytes/runtimeVersion 现成字段）对比本地 installedVersion；新资产获取 a 路=DSH-Go APK 内新 asset 直取（RuntimeExtractor 现链路零改动，优先）/b 路=ghfast.top 镜像下载断点续传（README:421 通法，缓建）②校验=sha256 压缩流锚点（现码）③解包=staging→rename 原子换入（rootfs.old 保留）④配置迁移重放=home.carry 语义用户区保留+GuestSetup 启动重写件自动恢复+新配置键差量走 MigImporter.importPack 幂等三态重放（防倒灌）⑤重拉=EngineManager.start 全现成（孤儿接管/守卫链/announce）。**vc47=迁移重放+UI**：3091 环境卡"环境版本 X→Y 可换代"行+换代钮（确认弹层明示 ~3-5min 会话中断）+APP 插页 boot-log 六阶段展示。风险项：rootfs 781MB 解包真机耗时（vc34 实测 27.9s 量级可接受）；换代窗口引擎必停（与 pnpm 守卫互斥，顺序=换代→守卫 pnpm→拉起）；runtime-url.json 账本重置→unknown 兜底已备；a 路依赖 DSH-Go 侧升级节奏（b 路为兜底）。总纲"里程碑"段直接引用本条。
- [2026-11-29 22:00] 【vc47+ 立项评估·面板宿主迁移（a 方案）】李浩拍板立项不实现：面板脱离 rootfs 进程树="管理中枢独立"正解。两条路评估：**a1=APP 内嵌 python**——APP 打包独立 python 运行时（arm64 .so/或 python-for-android 链），launcher.py 纯标准库（http.server/json/subprocess）零三方依赖是天然优势，但 rootfs 内路径假设（/root/.dsh-launch/runtime.pid、/dev/tcp 判活、/sdcard 读）需抽象成可配置；工程量中。**a2=面板改 Kotlin 原生**——功能面（迁移 API/打包器 subprocess/引擎启停/announce 账本/守卫脚本）全要 Kotlin 重写+UI 重做，工程量大但最彻底（进程树完全独立，管理页随 APP 生死）。**共同前置难题**：mig_pack.py 打包器也跑在 rootfs（同款依赖问题）；判活/账本逻辑要抽共享层。建议：a1 先行试点（launcher.py 零依赖特性是现成门票），a2 视 a1 结果再议。与环境换代（vc46 已在本批落 c 方案+3091 拉起）排同批评估。本评估段归总纲"挂账"。
- [2026-11-29 22:05] mig-v46（0.6.10-alpha/vc46，stop 前置告知批——smoke-vc32 c 方案）：①api_stop self 响应补管理页连带文案（"停止将同时关闭管理页（3091 与引擎同一环境），重新拉起请打开 APP"）+PAGE btnStop 点击前置 confirm 弹层（别等停止完才发现面板没了——体验补丁）；②EngineManager 引擎死探测→插页自动恢复核验在位（onCreate 线程 engineUp()→死→showEngineDown，零改动）；③②a 面板宿主迁移立项评估（a1 内嵌 python/a2 Kotlin 原生，含共同前置难题与建议）存台账归总纲挂账。vc46 三绿+证书同串+快照守卫绿过（4f0282f7）。产物娅伊面板-v0.6.10-alpha.apk（4,540,088B，sha256 前16 30cf249dea9b0da0）。API 核验跳过真停（不动现役）。总纲+组织法已立（工程总纲-娅伊面板.md/工程组织法-娅伊面板首批.md 六条教训），vc46/47 立项已存档。
- [2026-11-29 22:15] 【引擎 15-20s 自杀案·演练场复现模拟结果：未复现+cline ECONNRESET 定源+stop 链闭环】演练场（宿主 proot，AY_SELF_MODE=1+stub 环境）：①拉起后 t+3s/10s/18s/25s/40s/50s/60s 全程 3090 OPEN，**15-20s 死亡窗未复现**（两次拉起，首次因缺 overlay 秒退属演练环境缺件非本案）；②cline ECONNRESET **完整复现且定源**——"模型目录来源失败"文案源=dsh-free-model 插件内置 vendor/channel-pack/pack.js 的 cline 渠道（引擎 bundle 与迁移包均无 cline 独立插件），ECONNRESET=该渠道连外网模型目录失败；**关键对照：宿主 3082 实例日志里同款 cline ECONNRESET 出现 4 次而 3082 从未死**（台账既有活跃证据）→cline ECONNRESET 是常态网络失败日志，与引擎退出无因果；③stop 链闭环实测：runtime.pid 红线复检+SIGTERM 整组→3090 closed（vc45 启停权交还功能验证同时完成）；④演练与李浩环境差异=stub 无 cline 独立凭据（渠道尝试少）+引擎包同版——差异不足以定性，真机复现概率仍在。**结论与去向**：自杀案在可模拟环境未复现，cline 因果排除（对照证据充分）；0.6.10 可装（标"自杀案观测期"），退出码取证通道已备（exitCode+存活时长+RAW 尾），李浩正常使用中复现即拿铁证；若真机再复现，重点对表退出码（SIGKILL 外杀 vs node 自退 exit 1）+当时操作时序。演练场已清（stage 面板/stub package.json/overlay 探针全清，宿主现役零扰）。
- [2026-11-29 22:55] mig-v47（0.6.11-alpha/vc47，引擎偶发失联家族黑匣子升级——今晚出货明早装）：②挂起梯度采样=EngineManager ⑤就绪 30s 后 startHangObserver 常驻线程（daemon，10s 一轮）：一把 shell 全采纪律（wchan 各线程计数去重+TCP 3090 Recv-Q+/proc/pid/stat STAT，单行带 observeAt 进 EngineLog "[obs] 梯度采样 …"）——挂起发生时梯度自动在案；③进程消失侦测=上轮活→本轮死记事件行（时差+形态候选标注）+BootLogFeed.fail；stop 链 interrupt 收尾防泄漏；实施修一脚（Integer::sum lambda dx 不支持→匿名写法）。①退出码通道（vc46 已备）+④全采纪律注释制度化。验收：三绿+证书同串+快照守卫绿过+dex 关键串（梯度采样×2/引擎消失事件/wchan{/RecvQ=/STAT=）。产物娅伊面板-v0.6.11-alpha.apk（4,544,184B，sha256 前16 1f2aec84eb191df7）。总纲挂账段补"引擎偶发失联家族（四形态）"条目（1.0 前置，与架构分层并列）。明早装机：0.6.11 观测期（vc46 自杀案+vc47 黑匣子双通道在岗），复现即拿铁证。
- [2026-11-29 23:05] mig-v48（0.6.12-alpha/vc48，清障插案两件+总纲老账）：①残留 .lock 清障——EngineManager innerCmd 最前缀加 `find /root/.dsh-launch -name "*.lock" -delete 2>/dev/null;`（幂等零风险，与 ay-mig-pnpm.sh 守卫同款位置；pnpm 中断残留 lock 是"引擎起不来"的常见因）；②obs 梯度行进 jsonl 一行修（数据采到了流错地方——梯度行此前只进 EngineLog 文件不进 BootLogFeed jsonl 流，补 BootLogFeed.log INFO 同步）；③总纲挂账补"engine-boot.log Download 落点老账"条目（jsonl/EngineLog 双轨不一致多次发生，1.0 前日志通路统一=单一真源）。vc48 三绿+证书同串+快照守卫绿过+dex 关键串（find…lock×1）。产物娅伊面板-v0.6.12-alpha.apk（4,544,184B，sha256 前16 180db857b6e046ce）。派 smoke 终验装机——全绿即 0.6.x 真收官。
- [2026-11-29 23:50] mig-v49（0.6.13/vc49，黑匣子加固四件——李浩睡前全权批）：①obs 梯度行全镜像 jsonl（vc48 已补 INFO 同步，本批补观察线程启动生命周期行）；②挂起侦测探活改 HTTP——TCP connect 在挂起态仍成功（内核 backlog 代答）=alive 误判根因，改真实 HTTP 请求（401/任何应答=活，超时/拒连=死）；③EngineLog→jsonl 全量镜像（append 头部 raw 镜像唯一化——实施中发现头部已有一处镜像，删除尾部重复防双写；filesDir engine-boot.log 单点丢失防线）；④keepAlive 核查结论=obs/drain 线程挂**进程**生死（EngineManager static+AppCtx applicationContext，非 Activity 栈）——MIUI 杀进程全陪葬；FGS（AdbKeepService START_STICKY+startForegroundCompat）已是保活伞，补 FGS 在岗锚点行进黑匣子流（杀进程前后对照锚）。实施中一处自身失误自纠（尾部镜像与头部重复，review 时发现即删）。版本命名勘误：0.6.13 → **0.6.13-alpha 改回**（lead 定：alpha 段未过 1.0 定义清单不摘帽；曾照规格字面去帽，勘误即改回——命名规矩=alpha 段纪律）。vc49 三绿+证书同串+快照守卫绿过+dex 关键串（观察线程启动/keepalive FGS 在岗/engine-hang-observer）。产物娅伊面板-v0.6.13-alpha.apk（4,544,184B，sha256 前16 4e6a206b8f7fd97f，无帽版产物已清）。smoke 装机后夜班压力测试待跑。
