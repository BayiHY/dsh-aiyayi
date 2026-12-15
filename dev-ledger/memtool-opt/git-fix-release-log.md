# git 仓库修复与发版执行记录（2026-12-12）

来源：lead 简报。仓库：`G:\阿依娅伊\源码\dsh-aiyayi`。原则：不碰 objects/refs 下任何文件，不 reset/checkout/clean/force push，不重启引擎。

## 步骤 0 · 只读核实（10:53-10:56）
命令与结果摘要：
- `Get-ChildItem .git -Force`：只有 objects/ refs/ worktrees/ + ORIG_HEAD(41B)、packed-refs(3231B)、shallow(41B)。HEAD/config/index/logs 均缺。
- `refs/heads/main` = `b4abe501df6095fb964a4e9866b0bed2dcd24c91`；`ORIG_HEAD` = `49e8abbd81061798457827c03ff8d161dc64a803`。
- `packed-refs`：远端 main 齐（gitcode/gitee/github=1e05a21…；origin=befd815… 为旧 tracking）；tag v1.30.10 等在。
- `dsh-aiyayi-model/.git/config`（同机同主）：origin/gitcode 风格 `https://gitcode.com/BayiHY/<repo>.git`，gitee `https://gitee.com/BayiHY/<repo>.git`，global config 有 gitee/gitcode credential provider。
- 记忆核实：家里机 `origin=gitcode=https://gitcode.com/BayiHY/dsh-aiyayi`、`gitee=https://gitee.com/BayiHY/dsh-aiyayi.git`、`github=git@github.com:BayiHY/dsh-aiyayi.git`（SSH 实测通）；`package.json repository.url=git+https://github.com/bayihy/dsh-aiyayi.git` 佐证 GitHub 远端。
- REPORT.md "git 仓库实况核对"小节（56-64 行）确认改动全在工作树、HEAD 缺失是直接原因。
- 决策：按以上四项写 config；不确定的一律不写。

## 步骤 1 · 重建 HEAD / config（10:55）
写入（只新建缺失文件，未碰 objects/refs）：
- `.git/HEAD` = `ref: refs/heads/main\n`
- `.git/config`：core(repositoryformatversion=0/filemode=false/bare=false/logallrefupdates=true/symlinks=false/ignorecase=true)；四远端 origin+gitcode=`https://gitcode.com/BayiHY/dsh-aiyayi.git`、gitee=`https://gitee.com/BayiHY/dsh-aiyayi.git`、github=`git@github.com:BayiHY/dsh-aiyayi.git`（fetch 各 `+refs/heads/*:refs/remotes/<name>/*`）；branch main→origin/main；user=阿依娅伊/aiyayi@local（与历史提交一致）。依据见步骤 0。

## 步骤 2 · 验证仓库识别 + 重建 index + 测试基线（10:55-10:57）
- `git rev-parse --git-dir` = `.git`；`git rev-parse HEAD` = `b4abe501df6095fb964a4e9866b0bed2dcd24c91`；`git branch --show-current` = `main`；`git log -1 --oneline` = `b4abe50 CHANGELOG 发版日期订正 1.30.11→2026-12-11（并去掉不发npm旧注）`。
- 初次 `git status --short` 出现 310 个 `D ` + `??`（空 index 症状）：`git ls-files`=0、`git ls-tree -r HEAD`=310、`lib/index.js` 实体在、`git hash-object` 实体=291c0930… ≠ HEAD blob=12471167…（三条改动）。**未用 reset/checkout**，改以 `git read-tree HEAD` 从 HEAD 树填充缺失 index（只写 .git/index，不动工作树），exit=0，index 生成 35232B，`git ls-files`=310。
- 重建后 `git status --short`：
  - ` M lib/index.js`
  - ` M test/memory-batch-tools.test.mjs`
  - `?? test/memory-checkdocs-judged.test.mjs`
  - `?? test/memory-read-tail.test.mjs`
  - `?? cordis.patch.yml.bak-20261209-1543`、`?? lib/client.js.bak-20261129-155200`、`?? lib/index.js.bak-20261209-1543`、`?? lib/index.js.bak-20261209-movefix`（既有 .bak，**不加**）
  - `dev-ledger/memtool-opt/` 被 `.gitignore:9:dev-ledger/` 忽略，提交时需 `git add -f`（仅该目录）。
- `git diff --stat`：lib/index.js +162/−17；test/memory-batch-tools.test.mjs +24。
- 全量测试 `node --test test/memory-*.test.mjs`（node v26.12.1）：**tests 66 / pass 65 / fail 1**；唯一失败 `test/memory-baks-refgate.test.mjs`，断言期望 `file==='memories/日记.md'` 实际 `memories\\日记.md`（Windows 分隔符），既有问题、与三条无关。证据行：`{"name":"rules.md.bak-20261207-110000","refs":[{"file":"memories\\日记.md","line":1,...}]}`。

## 步骤 3 · 版本 bump 与 CHANGELOG（10:58-10:59）
- `package.json` version：`1.30.11` → `1.30.12`（三项能力扩展、非破坏性）。
- `CHANGELOG.md` 顶部新增 `## 1.30.12（2026-12-12）` 三段：triage 强弱档 / check-docs judgedDeadLinks / read tail:N；注明"升级后 lib 侧改动需重启 DSH 生效；无破坏性变更"。
- 旁证：`package-lock.json` 内 version 仍为 `1.30.2`（bump 前就与 package.json 1.30.11 不一致，属既有漂移，本轮不在简报范围、未动，留报 lead）。
- bump 后复跑 `node --test test/memory-*.test.mjs`：仍 **66 / 65 pass / 1 fail**，唯一失败同为 memory-baks-refgate（既有），零新增回归。

## 步骤 4 · 暂存与提交（10:59-11:00）
精确暂存（`git add` 逐文件，**未 git add .**）：lib/index.js、test/memory-batch-tools.test.mjs、test/memory-checkdocs-judged.test.mjs、test/memory-read-tail.test.mjs、package.json、CHANGELOG.md；`git add -f dev-ledger/memtool-opt/`（该目录被 .gitignore:9 忽略，按简报要求作为举证强制加入）。四个既有 `.bak` 未加。
- staged: 15 files changed, 25142 insertions(+), 18 deletions(-)
- commit message：`1.30.12：memory_organize 三项优化（triage 强弱档 / check-docs 单条裁决 / read tail）`（中文，含 5 行正文说明）
- commit exit=0；新 HEAD = `62c9ebf1a8a13d55012e14e118e9f422f485cee1`；`git log -1 --oneline` = `62c9ebf 1.30.12：memory_organize 三项优化（triage 强弱档 / check-docs 单条裁决 / read tail）`

## 步骤 5 · 推送（11:00）
推送前 `git rev-list --left-right --count <remote>/main...HEAD` 四端全为 `0 1`（纯快进，无冲突）。设 `GIT_TERMINAL_PROMPT=0`、`GCM_INTERACTIVE=never`、`GIT_SSH_COMMAND='ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new'`。
- `git push origin main`：exit=0，`b4abe50..62c9ebf main -> main`（gitcode 钩子 PASSED）
- `git push gitcode main`：exit=0，`Everything up-to-date`（与 origin 同 URL，origin 已推）
- `git push gitee main`：exit=0，`b4abe50..62c9ebf main -> main`
- `git push github main`：exit=0，`b4abe50..62c9ebf main -> main`（SSH）

## 步骤 6 · ls-remote 核验（11:00）
四远端 `git ls-remote <remote> refs/heads/main` 全部 exit=0，tip 全为 `62c9ebf1a8a13d55012e14e118e9f422f485cee1`，与本地 HEAD 一致：origin / gitcode / gitee / github 全齐平。

## 遗留事项（不改，报 lead）
1. `package-lock.json` 内 version 仍是 `1.30.2`（bump 前就与 package.json 1.30.11 不一致，既有漂移；本轮按简报只改 package.json + CHANGELOG，未动 lock）。
2. 测试既有失败 `memory-baks-refgate.test.mjs`（Windows 路径分隔符 `memories\\日记.md` vs `memories/日记.md`），与本轮三条无关，未改。
3. 本仓为 shallow clone（`.git/shallow` = f428513…），不影响本轮提交/推送。
4. 未重启引擎（遵守重启纪律，由 lead 另行择机）；lib 改动需重启后生效。
5. 主仓 index 原缺失，本轮用 `git read-tree HEAD` 从 HEAD 重建（只写 .git/index，不碰工作树），不是 reset/checkout；未碰 objects/refs 下任何文件。

## 收尾
执行完毕，全程未 reset/checkout/clean/force push，未碰 objects/refs，未重启引擎。
