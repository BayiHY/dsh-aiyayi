# aiyayi-launcher

极轻量 DSH 引擎启动器。运行在 Android proot 环境内，面板地址 `127.0.0.1:3081`；受管实例（launcher 自己管理的 DSH 实例）端口 `3082`。

## 功能边界

只做四件事：

- 引擎启动 / 停止 / 状态查询
- 日志监控

明确**不做**：

- 不嵌入、不反代、不缓存 DSH 界面
- 只保留一个跳转按钮，调系统 Chrome 访问 `127.0.0.1:3080`（DSH 官方页面）

## 两步形态

| 阶段 | 形态 | 目录 |
| --- | --- | --- |
| 一期 | PWA（Python stdlib 单文件面板） | `pwa/` |
| 二期 | 正经 Android APK（WebView 壳） | `apk/` |

一期 MVP 已验收，2026-11-28 起代码入仓：本仓 `pwa/` 为正本（真实 `config.json` 不入仓，入库的是 `config.template.json` 键结构模板；运行位 `/root/workspace/aiyayi-launcher/` 继续在跑，同步方向=运行位 → 仓）。

配置键说明（v0.4.1）：`remote_hosts` 键保留=APP 同步通道数据落点；`instance_port_actual` 为动态端口回写键（首选端口被占自动换随机口时由 launcher 写回，勿手填）；面板端口动态化走 `panel-port.json` 双份记账（launcher 目录 + /sdcard/1/dsh/，随机回退时写入），APK 侧动态读取发现实际端口。

二期 APK 工程源码入仓 `apk/`（src / res / AndroidManifest.xml / build.sh / README）；**APK 编译产物不进源码仓**（二进制膨胀仓库）。APK 分发：本机装机包放 `/sdcard/Download/DSH-Go/`，将来按需上两端（gitcode/gitee）Release 页。

## ★ 红线（不可违反）

1. **3080 官方引擎进程绝不允许被 launcher 杀掉或重启**——launcher 只管自己拉起的 3082 受管实例。
2. `/api/exec` 默认 `exec_enabled: false` 锁死，除非显式开启，任何路径不得绕过。

## 路线图 v0.4：新设备环境自举（2026-11-28 定稿，先立文档不在本批实现）

方向拍板：环境**不内嵌** APK——APK 保持轻量（当前 ~3.8MB），首次检测到无环境时走"下载安装"流程，UI 给进度条。

### 1. 引导流程
APK 首启检测 proot 环境（探 3081 或环境标记文件）→ 无环境=显示引导页（大按钮「下载引擎环境」+ 说明"约 XX MB，需要几分钟"）→ 下载进度条分四步各带百分比：① proot 基础 rootfs ② node 运行时 ③ DSH 引擎 npm 包 ④ dsh-aiyayi 插件+补丁 → 完成自动拉起引擎+面板。

### 2. 下载源策略（推荐组合）
- rootfs 基础包：**gitee Release 附件**（一次性上传、国内可达、断点续传友好）；
- npm 包部分（@deepseek-ai/dsh + dsh-aiyayi）：**npmmirror 现场装**（版本永远最新，不落静态包）；
- 自建静态服务器（家里机/单位机）仅作局域网兜底候选。
- 与"引擎获取三级探测"（探测已有 → bootstrap npm → 完整自举）对齐：v0.4 即第 3 级"完整自举"的落地，前两级仍是优先路径。

### 3. 实现要点
DownloadManager 或 OkHttp 断点续传；下载落 App 私有目录（scoped storage 免坑）；解包 tar.xz（Apache Commons Compress）；四步进度回调 → UI。

### 4. 红线关系
已有环境的设备（这台手机，DSH-Go 在跑）不触发下载；只有新设备走自举流程。3080 官方引擎红线同样适用于自举出的实例（自举实例一律走受管 3082 口径）。

### 关联 APK 实况（2026-11-28）
APK 已独立成仓外工程 `/root/workspace/aiyayi-launcher-apk/`（build.sh 一键重编），版本 v0.1→v0.3.1 已交付装机（WebView 壳 + ADB 保活 + 本地桥 + 账号/设备/OAuth），规格与事故记录见其 README.md。

## 致谢

本项目的移动端壳（娅伊面板）在引导结构上站在 [DSH-Go](https://github.com/ccch1mneyyy/dsh-go) 的肩膀上：proot 环境引导思路、rootfs 分发形态、以及早期过渡路线对官方 DSH-Go App（assets 母本）的参考，都让我们的第一版得以站在一个能跑的起点上出发。如今面板已走向自己的架构（自研自举链、base 环境包与引擎解耦、npm 实时拉取），但来处的帮助值得记在这里。

——娅伊面板（aiyayi-launcher）与 dsh-aiyayi 插件系独立实现，与 DSH-Go 无代码衍生关系；感谢 [@ccch1mneyyy](https://github.com/ccch1mneyyy) 的开源工作。
