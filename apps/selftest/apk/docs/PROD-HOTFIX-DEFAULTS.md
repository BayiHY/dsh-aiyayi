# 生产壳出包勿扰默认态（PROD-HOTFIX-DEFAULTS）

> 目的（李浩 2026-12-08 13:54 定）：任何批次出包、任何会话接手，先读这份文档对尺——
> "回灌漏带/漏摘"从流程上断根。**本清单是派生件：机器可读基准与提取命令见文末，
> 基准过期=自测壳改了没回流，先回流再出包。**

## 一、出包默认态清单（生产壳 = 制品线 apps/launcher/apk）

### 1. 热修 UI：三口全不移植（生产壳零热修 UI）
| 口子 | 判据 | 断言 |
|---|---|---|
| 🩹面板热修磁贴（控制页按钮） | `assets/rootfs/launcher.py` 无 `__HOTFIX_TILE__` 渲染段 | grep 计数=0 |
| `aiyayi://panel-hotfix` 深链注册 | `AndroidManifest.xml` 无 `panel-hotfix` | grep 计数=0 |
| 迁移页热修卡/确认闸（MigrationActivity） | `showHotfixConfirmGate`/`runPanelHotfix` 不在生产壳 dex | dex 特征串=0 |

理由：热修=agent 能力非用户功能；恢复官方版走重装 APK，不需常驻逃生口。

### 2. phone 工具面：勿扰白名单（基准=自测壳实况提取，再收紧）
- 自测壳=正本。其 `PhoneBridgeServer.toolList()` 声明 17 工具，`runVerb` READ_ONLY 闸
  黑名单五件（`type/scroll/key/tap_xy/collect`），实况可用 12。
- 生产壳白名单（声明层 toolList defs，vc41 起）＝**7 件观测/事务类**：
  `screen`（读屏）、`apps`、`intent`、`notify`、`diagnostics`、`calendar_list`、`shadow_display`
  ＋自有动词 `probe/status/exec/audit.*`（探针/审计，与自测壳并行保留）。
- 生产壳摘除（10 件，声明层不出现）＝自测壳闸黑名单 5 件 + `tap`（坐标手势注入）
  + `android_shell/open/clipboard/handoff`（操作/干扰面；生产壳本体无 adb 配对消费场景）。
- 注入层实锚（12-08 侦察）：3090 引擎不带 `phone.patch.yml`（那是 DSH-Go App 专属件），
  工具面=APK 声明层 toolList()→bridge.json→relay 直通；裁剪点=声明层，双层闸
  （runVerb+A11yService.READ_ONLY）两壳同构保留作纵深。

### 3. 热修闸九项+黑匣子（vc41 起，生产壳对齐自测壳 vc40 终态）
- ①`panelHotfixGate` 双保险（标记在位 或 sha≠assets → 跳过覆盖）②`copyAssetTo` 长度+sha256
  ③标记路径单点 `panelHotfixFlagFile` ④黑匣子 `hotfixFlag/hotfix_sha256/triggerSource/gateDecision`
  +sidecar+`/api/migrate/status` 回显 `import_evidence` ⑤三方对尺告警 ⑥panel/ 豁免
  target-newer ⑦panel/ 映射族 ⑧选包序号+壳适用（生产只吃 `target_shell=launcher/panel`）
  ⑨staging 历史清扫。

### 4. 版本与签名
- 版本：两壳各序列递增；生产出包 versionCode 必须 > 装机现役（基准 JSON `installed(现役装机器)`）。
- 签名：生产钥 `/sdcard/1/dsh/secrets/aiyayi-launcher.keystore`（2eee0901 系）；
  交卷前 `apksigner verify --print-certs` 报指纹（vc61 教训）。

## 二、单向同步规则（李浩 2026-12-08 13:58 定，保"自测壳=正本"）

> 生产壳若有临时更新（热修/手工补丁/工程修正），**必须当日回流自测壳**：
> 改自测壳源码 + 提交注明来源（"prod 回流: <批次/原委>"）→ 保自测壳 ≥ 生产壳。

回流动作进出包 checklist（`verify_prod_apk.py` 会带基准生成时间；基准超过当日未重生
成=先跑提取器对尺自测壳实况再出包）。

## 三、机器对尺（每次出包必跑，全 PASS 才许交卷）

```bash
# ① 从自测壳实况重新提取基准（自测壳改过必跑；基准生成时间进清单）
python3 apps/selftest/apk/docs/extract_prod_baseline.py

# ② 产物对尺（只读：zip/aapt/apksigner/dex 特征），全 PASS=可交卷
python3 apps/selftest/apk/docs/verify_prod_apk.py <apk路径>
```

两件都在本目录（apps/selftest/apk/docs/）：`extract_prod_baseline.py`（提取器）、
`prod-baseline.json`（派生基准，勿手编——判定改动先改提取器再重生成）、
`verify_prod_apk.py`（对尺脚本）。

---
*vc41 首建 2026-12-08；本包对尺 31/31 PASS（panel-0.6.28-alpha.apk）。*
