# RELEASE.md — dsh-aiyayi 发布操作正本

> 本文件是发布操作正本，流程变更先改这里再动脚本。
> 钩子脚本：`scripts/publish-selfcheck.mjs`（prepublishOnly）、`scripts/build-model-tarball.mjs`（prepack）。
> 背景与首例：1.30.12 缺件案（lib/alarm-ledger.js 漏打）+「同号不同容」案，见 CHANGELOG 1.30.13 段。

## 0. 钩子链（先懂再动手）

`npm publish` 的实际执行顺序：

```
prepublishOnly（publish-selfcheck.mjs）
│  ★时序兜底：prepublishOnly 天然先于 prepack 跑，此刻 tools/ 可能还没有 model tgz
│   ——脚本发现缺失就先补跑一次 build-model-tarball.mjs（幂等，同名版本跳过重建）再对账。
│   改脚本时别破坏这个时序处理。
├─ git status 对账：tracked 有未提交改动 → FATAL（防"同版本号不同内容"）
├─ npm pack --dry-run --ignore-scripts 拿官方清单，与 git ls-files lib/ 逐文件对账：
│   缺一 → FATAL（防 1.30.12 alarm-ledger 缺件案复发；--ignore-scripts 是防
│   prepack 输出混进 stdout 炸 --json 解析，见 commit 9ad425c）
└─ tools/dsh-aiyayi-model-*.tgz 在场且唯一
prepack（build-model-tarball.mjs）：从 model 仓 git archive HEAD 快照现打
    tools/dsh-aiyayi-model-<ver>.tgz 进包（dsh-aiyayi-model 是唯一无 npm 源的
    真私有件，file: 依赖；干净机自举靠包内这份 tgz）。走 git 归档不走工作树
    pack——model 仓无 files 白名单，直接 pack 会把运行残渣打进 tgz。
    旧同名版本轮换删除；*.tgz 不进 git。
→ pack → 上传
```

package.json `files` 白名单首项是 `lib/`（目录全量收，废逐文件枚举）——这是缺件案的治本项，别改回枚举。

## 1. 发布步骤

### ① git 核对
`git remote -v` 确认三远端在位（gitcode / gitee / real；real 与 gitcode 同址）；`git status` 必须干净。
为什么：自检对 tracked 未提交改动直接 FATAL——脏树打出的包与已提交内容不一致，就是「同版本号不同内容」。

### ② 查版本占用
`npm view dsh-aiyayi dist-tags --registry=https://registry.npmjs.org/`。
为什么：npm 版本号全局不可逆，发错号只能作废；并发会话撞过号，latest 实指哪必须现查，新号从那之上递增。

### ③ 定版本号
semver 是给用户的预期信号，不是改动量计分板：同功能域内连续完善（含新增动作/行为变化）= PATCH；新功能类目/新使用场景 = MINOR；破坏性 = major（CHANGELOG 条目首行 ⚠ 标注）。
正本：记忆仓 `docs/shared/mechanism/` 2026-11-28 版本口径文档（含 12-08 补丁），此处只留指路。

### ④ 更新 CHANGELOG
新版本段写在 `CHANGELOG.md` 顶部——发布**前**，不是发布后。
为什么：CHANGELOG 随包发布，用户升级看的是它；只记「升级后能感知到什么」，发布台账不进（台账在 dev-ledger/，不进公开仓）。

### ⑤ 放行检查（publish 前最后一道人工闸）
真库回归闭环才放行 publish。1.30.5 教训：发布段放行时回归未闭环，差点带缺陷上线。
用户催发也不能跳：如实说明风险（缺陷范围 + 回滚成本），拿着风险信息让他决定，不假装闭环。

### ⑥ 注入凭证并发布
- 凭证正本：`/sdcard/1/dsh/secrets/keys.env` 的 `NPM_KEY` 键（git/gitee 键同文件），运行时注入环境，不进命令行参数。
- 默认 registry（npmmirror）是只读镜像：whoami/publish 会假报 ENEEDAUTH，别被带偏去折腾登录。
- 发布：`npm publish --registry=https://registry.npmjs.org/`
  为什么：npmjs 是唯一可写 registry；token 走环境变量注入，不落命令历史。
- 红线：凭证值不落盘、不进命令历史、不进 git、不写进任何文档——本文件也只写「凭证在 keys.env，运行时注入」。

### ⑦ 发布后验证
1. `npm view dsh-aiyayi dist-tags --registry=https://registry.npmjs.org/` → latest 指向新版本。
2. shasum 对齐：`npm view dsh-aiyayi@<ver> dist.shasum` 与本地 tgz 的 `shasum`（或 sha256sum 对 dist.integrity）比对一致。
   为什么：证明 registry 上那份和本地对过账的这份是同一份字节。
- registry 传播延迟 4-6 分钟：首查 E404 别慌，等几分钟重查。
- E409 "previously staged"：publish 其实已成功——先 npm view 查证，绝不盲目重试。

## 2. 发版后动作
- CHANGELOG 已在发布前更新（步骤④），此处无事。
- git 双远端推送：`git push gitcode main && git push gitee main`。
  为什么：npm 有包，git 仓也要对齐同版本源码，否则仓里查不到已发布内容的出处。
- 引擎生效说明：本包是引擎 profile 插件，lib 侧主代码静态注册、启动时求值一次——升级后要**重启 DSH** 才生效，运行中的进程不拾取盘上变化（dev-link 软链同样只保证下次启动读新文件）。

## 3. 历史教训索引
- 1.30.12 缺件案：files 白名单逐文件列举漏 lib/alarm-ledger.js，npm 干净机 ERR_MODULE_NOT_FOUND（本机 dev-link 软链指 src 未触发）。修法：白名单 `lib/` 全量收 + 自检逐文件对账。
- 同号不同容案：带脏工作树打包，npm 包 lib/index.js 与 src 差 142 行。修法：自检 FATAL 拦脏树。
- 1.30.5 放行案：回归未闭环就放行 publish。修法：步骤⑤人工闸。
