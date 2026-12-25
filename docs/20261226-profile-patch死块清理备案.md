# 备案：desktop profile cordis.patch.yml 死块清理（2026-12-26）

- **对象**：`C:\Users\LH\.dsh\profiles\desktop\cordis.patch.yml`（profile patch 层，不进 git）
- **判据**：dsh-app-boot 合成链复算（引擎 asar 抽出的 loadOverlayPatches/composeEntries 同款代码 + 真 yaml 包 + 真文件，脚本 `G:\阿依娅伊\_tmp_lazy_diag\recompose-v2.mjs`）——每个块在合成期报 `patch: entry "<id>" not found`（applyPatches 只 warn 不报错，boot 静默跳过），即"never-landed 死块"：写在这里的 id 定向覆盖从未生效过。
- **根因**：profile patch 层的 id 定向覆盖只能命中"顶层或 group 结构里的条目"；这些 id 对应的插件不在本 profile 的 bundle 层条目树里（或从未装过），覆盖无目标。
- **备份锚**：`cordis.patch.yml.bak-20261226-0131-pre-deadblocks`（清理前整份）；更早：`cordis.patch.yml.bak-20261226-0046-pre-lazy-cleanup`（lazy 死块清除前）。
- **清理执行**：2026-12-26 01:31，toolbox-lazy 会话（李浩 2026-12-26 拍板"清"）。
- **保留声明**：复算未报 not found 的块（ui-* / permission / agent-* / subagent / llm-pi-ai / dsh-connect-workbuddy / aiyayi-feishu insert 等）一个未动。

## 被删块清单（17 块，按文件出现顺序）

| # | id | 清理前行号 | not found 序号（复算 warn） |
|---|---|---|---|
| 1 | desktop-shell | 4-11 | #39 |
| 2 | desktop-notifications | 114-123 | #44 |
| 3 | better-sidebar | 124-133 | #45 |
| 4 | mnemon（config 大块，dsh-mnemon 插件配置） | 134-174 | #46 |
| 5 | computer-use-cua-driver-native（disabled） | 175-176 | #47 |
| 6 | mnemon-bundle（disabled） | 182-183 | #49 |
| 7 | mnemon（disabled，第二处） | 184-185 | #50 |
| 8 | mnemon-source-runtime（disabled） | 186-187 | #51 |
| 9 | mnemon-source-documents（disabled） | 188-189 | #52 |
| 10 | mnemon-source-memory-spaces（disabled） | 190-191 | #53 |
| 11 | mnemon-source-skills（disabled） | 192-193 | #54 |
| 12 | mnemon-strategy-default-three-tier（disabled） | 194-195 | #55 |
| 13 | mnemon-strategy-general（disabled） | 196-197 | #56 |
| 14 | mnemon-strategy-auto-capture（disabled） | 198-199 | #57 |
| 15 | mnemon-strategy-light-context（disabled） | 200-201 | #58 |
| 16 | mnemon-strategy-scoped（disabled） | 202-203 | #59 |
| 17 | ds-harness-remote（disabled:false） | 835-836 | #65 |

注：#48/#60-64/#66+ 的 patch 序号对应命中块（agent-preset-registry、aiyayi-feishu insert 等），无 warn 不在清理面。mnemon 的 id 出现两次（#46 配置块、#50 禁用块），都是 not found。

## 被删块原文（考古用）

### 1. desktop-shell（L4-11，#39）

```yaml
- id: desktop-shell
  name: dsh-plugin-desktop
  config:
    openBrowser: true
    networkExposure: lan
    mode: compatibility
    macosMaterial: transparent
    windowsMaterial: off
```

### 2. desktop-notifications（L114-123，#44）

```yaml
- id: desktop-notifications
  name: dsh-plugin-desktop/notifications
  config:
    enabled: true
    notifyOnTurnCompletion: true
    notifyOnTurnFailure: true
    notifyOnJobCompletion: true
    notifyOnJobFailure: true
    notifyOnScheduleCompletion: true
    notifyOnScheduleFailure: true
```

### 3. better-sidebar（L124-133，#45）

```yaml
- id: better-sidebar
  name: dsh-better-sidebar
  config:
    pluginSettings:
      editor:
        openWith:
          sshHost: ""
          customEditors: []
          pinned:
            - explorer
```

### 4. mnemon（config 大块，L134-174，#46）

```yaml
- id: mnemon
  name: dsh-mnemon
  config:
    remoteAccess: read-only
    storageScope: custom
    dataDir: F:\DSH\.mnemon
    timeoutMs: 10000
    defaultRecallLimit: 10
    embedding:
      enabled: false
      endpoint: http://localhost:11434
      model: nomic-embed-text
    legacySettingsImported: true
    recallQuality:
      policy: strict-v1
      lowScoreThreshold: 0.25
      highScoreThreshold: 0.6
      candidateMultiplier: 3
      maxMediumResults: 4
      maxUnknownResults: 2
    routingGuidance: true
    tabEnabled: true
    writeEnabled: true
    lifecycleEnabled: true
    recallMode: guided
    writebackMode: guided
    idleReviewMs: 30000
    skills:
      evolution: true
      allowCreate: true
      allowUpdate: true
      autoBacktest: true
      hints: true
      sidebar: false
      reviewThreshold: 5
      idleSeconds: 20
      cooldownSeconds: 150
      minConfidence: 0.6
      expiryDays: 7
      maxPendingPerSession: 5
      casesPerRun: 8
```

### 5. computer-use-cua-driver-native（L175-176，#47）

```yaml
- id: computer-use-cua-driver-native
  disabled: true
```

### 6-16. mnemon-bundle 与 mnemon 禁用族（L182-203，#49-#59）

```yaml
- id: mnemon-bundle
  disabled: true
- id: mnemon
  disabled: true
- id: mnemon-source-runtime
  disabled: true
- id: mnemon-source-documents
  disabled: true
- id: mnemon-source-memory-spaces
  disabled: true
- id: mnemon-source-skills
  disabled: true
- id: mnemon-strategy-default-three-tier
  disabled: true
- id: mnemon-strategy-general
  disabled: true
- id: mnemon-strategy-auto-capture
  disabled: true
- id: mnemon-strategy-light-context
  disabled: true
- id: mnemon-strategy-scoped
  disabled: true
```

### 17. ds-harness-remote（L835-836，#65）

```yaml
- id: ds-harness-remote
  disabled: false
```

## 清理后验证

复算重跑：`aiyayi-toolkit` not found 已归零（lazy 正本改 bundle 层后即零）；本轮 17 块删除后其余 not found warn 全部归零（详见回报）。存活块零改动。
