# 夜班台账-淘汰DSHGo（干活版）

> 本文件 = 2026-11-28/29 夜班【环境自举侦察】的接手入口。判死一条写一条，翻案要注明并降级旧结论。
> 置信度标记：【坐实】=有实测命令+输出；【推断】=有依据未实测；【设想】=待验证。
> 敏感值纪律：credentials/token/密钥值一律不写本台账（19:47 教训）。

## ★当前状态权威块（最新动态放这）

- 2026-11-29 01:19【坐实】侦察完成度：清单 1-4 全部完成，5（缺口清单）完成，解包演练进行中。
- 三条流水线现状：
  - ① v0.4.2 认证瘦身（apk-auth-trim）——【已交付落 Download】（lead 01:13 转达）
  - ② ADB 卡 v0.4.3（apk-auth-trim 在办，写工程位代码）——进行中；本班守只读不冲突
  - ③ 环境自举（本班 env-bootstrap-recon）——侦察+零风险预演，本台账即其产出
- 设计边界（用户 01:13 拍板）：
  - **APK 直取 DSH-Go rootfs asset = 本机一次性过渡路线**（仅适用已装 DSH-Go 的设备，如本机），非产品路线。
  - **产品主线 = 下载路线**：全新设备 APP 引导页「下载引擎环境」→分步下载（①proot rootfs 基础包 ②node 运行时 ③DSH 引擎 ④插件+补丁，各带百分比；v0.4 README 已画）。
  - 基础包只含**纯净 rootfs+node，不预装 @deepseek-ai/dsh**（引擎现场 npmmirror 装；官方引擎不进公开包，规避再分发许可风险）。
  - 托管源 = gitee Release（国内快）；上传动作等用户明早点头，今晚只出打包清单+体积估算。
  - 两路线复用同一套「落位+启动链」代码，仅来源不同（本机抽取 vs 下载）。

## 一、过渡路线（原 P0：APK 直取）——裁定【通，带条件】

### 1.1 核心前提逐条验证（全部【坐实】，2026-11-29 01:03-01:17 实测）

| # | 验证项 | 结果 | 证据（命令+输出） |
|---|---|---|---|
| 1 | DSH-Go 包名 | `io.github.ccch1mneyyy.dsh_app` 已安装 | `adb shell pm list packages \| grep -i dsh`（01_pkg_probe.txt）；包名另一来源=dsh-Go 源码 rt/ 路径命名 |
| 2 | base.apk 实路径 | `/data/app/~~ZftmpbZgkX2sP-Px9qUHtw==/io.github.ccch1mneyyy.dsh_app-MX9X6eHj2XtJKTcA2pVCaQ==/base.apk` | `adb shell pm path` 同上 |
| 3 | 权限位可读 | `-rw-r--r-- system system 233442996`（233MB）——**other 位有 r** | `adb shell ls -l`（02_apk_read_probe.txt） |
| 4 | shell uid 直读 | uid=2000(shell) 非 root，`head -c 8` 返回 `50 4b 03 04`（PK\x03\x04）✓ | 同上 |
| 5 | APK 内 asset | `assets/runtime/rootfs-arm64-v8a.tar.xz` = **155,637,032B（148.5MB 压缩）**，与 manifest.rootfsBytes 一致 | Python zipfile 列表（04_apk_listing.txt） |
| 6 | manifest | `assets/runtime/manifest.json` 19,686B：runtimeVersion=r15-dsh0.2.2-rc.1-node24.22.1-ubuntu24.04.5-efefa74b33c1，rootfsSha256=39c974c5…018（xz 流），tarSha256=9c3385f7…170b，uncompressedBytes=781,634,436，entries: dir 5354/file 24568/symlink 1681，**dshPatches=229 个（构建期已应用）**，launch.argv 模板+env+placeholders+tokenLine 完整自带 | manifest.json 解析（06/10 输出） |
| 7 | proot 全套二进制 | jniLibs 自带：`lib/arm64-v8a/libproot.so`(259,832B) + `libproot-loader.so`(18,136B) + `libtalloc.so`(33,592B) + `libandroid-shmem.so`(14,432B)（另有 libtawcroot.so=117,640B） | 04_apk_listing.txt |
| 8 | tar 条目数核对 | 实列 31,603 条 = manifest 5354+24568+1681，分毫不差 | 流式 tar 全列（05_tar_listing.txt，11.3s 跑完） |
| 9 | /opt 树在 rootfs 内 | /opt/dsh 17,627 条；/opt/node 2,451 条；/opt/dsh-go 275 条 | 同上 |
| 10 | **rootfs 完整性指纹** | xz 流 sha256 = `39c974c5…018` 与 manifest.rootfsSha256 **完全一致**（155,637,032B 分毫不差）→ 已安装 APK 内 asset 与官方发布物比特级一致 | 流式哈希（09_pass2_verify.txt，12s） |
| 11 | 启动链关键文件在 rootfs 内 | usr/local/bin/dsh(FILE 393B)、opt/node/bin/node(FILE 123MB)、opt/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js、opt/dsh-go/boot-cache.mjs、etc/profile.d/dsh-app.sh、etc/dsh-app/{runtime.json,dsh-web.patch.yml}、root/.bashrc/.profile 全部【坐实】；bin/sh、usr/bin/python3 名下无成员=Ubuntu merged-usr（bin→usr/bin 符号链接），非缺失 | pass2b 精确核验表（09） |
| 12 | 体积账（产品主线估算用） | 未压缩总 781,634,436B；其中 /opt/dsh 引擎=362,074,274B → **去引擎纯净基座≈419.5MB**；node=136.3MB、python=78.3MB、usr/lib=108.9MB | pass2b 前缀字节表（09） |

### 1.2 与既有情报的对账

- 前序考古「rootfs tar.xz 构建期打进 assets、首跑纯解包」——本班从已安装 APK 实体侧复证【坐实】。
- 「proot 数据目录含 /root/.dsh 等用户数据不在 asset 里」——复证：tar 里 /root/ 仅 12 条（骨架文件，如 .bashrc/.profile），且 manifest archiveNotes 明说升级只换 App-owned 路径、用户 home 永不重建【坐实】。
- 「APK 直取零下载零发布零泄密」——asset 本就是 DSH-Go 公开发布物的一部分，直取不新增暴露面【坐实，逻辑+实体双重】。

### 1.3 风险与条件

- 【推断】我们的 APP（com.aiyayi.launcher）用 PackageManager 拿 sourceDir 读对方 base.apk：Android 11+ 需包可见性——本机实测 rootfs 直取已由 adb 通道代验（shell uid 可读），APP 侧走 `<queries>` 声明 io.github.ccch1mneyyy.dsh_app 或 QUERY_ALL_PACKAGES。**条件**：对 path 路径 hash 校验后使用（manifest 自带 rootfsSha256，直取后比对再落位，防拿到改包/旧包）。
- 版本漂移：DSH-Go 升级后 asset 名/结构可能变——落位代码必须读对方 manifest.json 适配，不写死 rootfs-arm64-v8a.tar.xz。
- 本路线一次性的含义：DSH-Go 卸载后此路即废，用户重装场景走产品主线下载路线。

## 二、产品主线（下载路线）——今晚只出清单+估算，未动手

### 2.1 基础包内容建议（用户边界：纯净 rootfs+node，不含引擎）

- 用 build-runtime.sh 思路重打一个「干净基座」：Ubuntu 24.04.5 rootfs + node 24.22.1 + pnpm 11.28.5 + proot 全套（自带 jniLibs 或打进包），**去掉 /opt/dsh（引擎）**。
- 体积估算【推断，待细算】：rootfs 全量解压 781,634,436B，其中 /opt/dsh（引擎 node_modules）占大头——见 1.1#8 的前缀统计；纯净基座预期 ≈ 全量 − /opt/dsh。压缩后估 60-90MB 级（xz）。
- 引擎现场装：`npm i @deepseek-ai/dsh`（npmmirror registry），README「引擎获取三级探测」第 2/3 级已有同款设计，产品主线落在第 3 级。

### 2.2 proot 二进制来源（第 4 项侦察）

- 【坐实】Termux 清华镜像可达：`mirrors.tuna.tsinghua.edu.cn/termux/...` HEAD 200（2026-11-29 01:17 实测）。
- 【坐实】DSH-Go APK 自带全套 proot so（1.1#7）——过渡路线直接抽；产品主线可同法（从官方 DSH-Go base.apk 抽=公开包内公开物）或打 Termux proot 包（proot 5.1.107.102 + talloc + android-shmem）。
- 许可：proot=GPL，talloc=LGPL3，android-shmem=BSD——自用不改分发义务不变；纯自用 APP 无碍【坐实，asset 内 licenses/ 目录三份全文俱在：proot-COPYING.txt 19,106B 等】。

### 2.3 待用户明早点头后才做的事

- gitee Release 传基础包（上传动作未执行，本班红线）。
- 打包脚本编写（build.sh 加 runtime 步骤——现 build.sh 无任何 runtime 行【坐实】）。

## 三、启动链与缺口清单（第 5 项侦察）

### 3.1 已有可直接复用的（rootfs 内自带，抽包即得）

| 件 | rootfs 内路径 | 状态 |
|---|---|---|
| dsh 启动 shim | /usr/local/bin/dsh（393B shell shim→exec node --import boot-cache bin.js） | 在（待演练核验） |
| boot-cache | /opt/dsh-go/boot-cache.mjs + direct/ + preload 等 275 条 | 在 |
| profile.d | /etc/profile.d/dsh-app.sh（1,070B，本机现役版 11-28 09:03 刚改过） | 在（现役版含 wechatwork PATH 增补） |
| engine patch 层 | /etc/dsh-app/dsh-web.patch.yml（11,287B）+ runtime.json（11,349B） | 在 |
| overlay 组 | /opt/dsh-app/{search,auth,speech}.patch.yml + phone/ 全套 | 在（asset 抽出的是构建期模板，运行期由宿主每次 start 重写） |

### 3.2 缺口清单（抽包后还需做的，按启动顺序）

| # | 缺口 | 来源 | 估量 | 风险/备注 |
|---|---|---|---|---|
| 1 | rootfs 落位 + rootfs.version 标记 | 过渡=抽 DSH-Go asset；产品=下载包 | 首次 ~800MB 解压 1-3 分钟 | 空间检查+原子换入照抄 DshProcess/RuntimeInstaller 逻辑 |
| 2 | proot 全套 so 落位 | 过渡=抽 DSH-Go base.apk lib/arm64-v8a 四件套；产品=同法或 Termux | ~326KB×4 | 需 applicationInfo.nativeLibraryDir（useLegacyPackaging）或自管可执行目录 |
| 3 | proot 启动命令 | manifest.launch.argv 模板照抄（binds/env -i/占位符全齐） | ~1 天 | {GUEST_ENV} 处换我们自己的 KEY=VALUE（独立 DSH_HOME） |
| 4 | DSH_HOME 独立化 | 设 DSH_HOME=/root/.dsh2 之类第二实例目录 | 小 | 现役面板/引擎已是 /root/.dsh2 案例可抄 |
| 5 | /etc/profile.d/dsh-app.sh 增补 | 抽包后追加（PATH 增补/credentials 等） | 小 | 现役版有手工增补段（01:02 dsh-app.sh.bak 备份存在）——迁移时保留增补内容 |
| 6 | bridge.json 注入 | launcher.py 现有 PhoneBridge 逻辑改写到新 proot 路径 | 中 | relay.cjs 等 PhoneGuest 文件在 rootfs /opt/dsh-app/phone/ 自带 |
| 7 | launcher.py 自启 | /etc/profile.d 或 systemd——**无 systemd，走 profile.d**（现机制） | 小 | launcher.py 1850 行现成，只需挪进新 proot 可见路径 |
| 8 | 引擎五 patch / 插件 pnpm 装 | **不需要现场装**——229 个 dshPatches 构建期已打进 /opt/dsh；插件 node_modules 也在 /opt/dsh 里 | 0（过渡路线） | 过渡路线全免；产品路线才需要现场 npm i（插件装法现状见 launcher 相关档案） |
| 9 | 配置迁移（方案B口径） | 现役 proot 侧把 config/credentials/patch 打包导出到 /sdcard 一次性搬运 | 小 | 会话历史不搬、飞书/微信 token 不搬（用户既定） |
| 10 | token URL 捕获 | manifest.tokenLine 自带 regex | 小 | 180s 预算+90s 端口探测（DshProcess 口径） |

### 3.3 四服务共存与端口

- 过渡演练期间 3080/3081/3082/52123 零接触【红线已守】。新实例应选新端口（如 3090 系），launcher.py 有动态端口机制。

## 四、演练记录（零风险预演）

- 2026-11-29 01:12 复制 base.apk → /sdcard/1/dsh/tmp/dshgo_base_copy.apk（233,442,996B，sha256=6186f2f9…209，DSH-Go 数据目录零接触，仅读）。
- 流式抽取演练（不解包全量）：xz 流 sha256 对 manifest 比对 + 精确文件名核验 → 见 09_pass2_verify.txt（进行中/已完）。
- 完整解包演练 → /var/tmp/dshgo-recon-20261128/rootfs-drill/（19G 空间检查通过后做；结果回填这里）。
- 演练物清理 → 见第六节清单。

## 五、遗留与建议下一棒

1. 演练若全绿 → 下一棒直接进实现批次：APK 内 ZipFile 抽 asset + manifest 适配 + proot 拉起（3.2 #1-#5 为第一批）。
2. 现役 proot 的 /etc/profile.d/dsh-app.sh 11-28 09:03 有手工增补——方案 B 迁移时**先 diff 备份**再搬（增补段易丢）。
3. 引擎版本锁：rootfs 内 dsh=0.2.2-rc.1【坐实】；产品主线现场 npm i 需 pinned 版本+lock，防漂移。
4. 19:47 教训重申：credentials/token 值不进台账/报告。

## 六、临时物清单与清理状态

| 物 | 路径 | 状态 |
|---|---|---|
| base.apk 副本 | /sdcard/1/dsh/tmp/dshgo_base_copy.apk | 待删（演练全部结束后删） |
| 演练目录 | /var/tmp/dshgo-recon-20261128/ | 待删（含 rootfs-drill/） |
| adb 探测日志 | 同上 01-10 号 txt/py | 同上 |
- [2026-11-29 01:27] apk-auth-trim（夜班第二批）：v0.4.2 已交付（删邮箱密码登录/认证只留知乎 OAuth 扫码+绑定状态行+悬浮朗读按钮，versionCode 11，三绿，产物 Download/DSH-Go/娅伊面板-v0.4.2.apk，commit 2951928 双端已推）。本批 v0.4.3 计划=ADB 配置卡落地（配对/连接/自动重连/状态行）+tcpip 5555 保活分支+status.json 未配对常写修复，versionCode 12；结果=三绿+dex ALL-GREEN，产物 娅伊面板-v0.4.3.apk（d4abb245…），真机 5555 端点活性经 mc_adb 坐实，APP 内运行时验证等装机。
