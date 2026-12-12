# memory_organize 三项优化 · 实现与验证报告（2026-12-12）

## 源码定位（先看清再动手，已核实）
- 装位：`C:\Users\LH\.dsh\profiles\desktop\node_modules\dsh-aiyayi`（Junction）
- Junction Target / 真实源码仓：`G:\阿依娅伊\源码\dsh-aiyayi`（版本 1.30.11，HEAD 前为 b4abe50）
- memory_organize 实现文件：`G:\阿依娅伊\源码\dsh-aiyayi\lib\index.js`（三条优化全落此文件，串行改）
- 已在源码实体上改动，未碰装位副本；未动记忆库正文（memory.md/rules.md/index.md/分类档案）

## 改动文件（绝对路径）
- `G:\阿依娅伊\源码\dsh-aiyayi\lib\index.js` —— 三条实现 + 参数/输出 schema
- `G:\阿依娅伊\源码\dsh-aiyayi\test\memory-batch-tools.test.mjs` —— P1 强弱档回归
- `G:\阿依娅伊\源码\dsh-aiyayi\test\memory-checkdocs-judged.test.mjs` —— P2 新测试文件
- `G:\阿依娅伊\源码\dsh-aiyayi\test\memory-read-tail.test.mjs` —— P3 新测试文件
- `G:\阿依娅伊\源码\dsh-aiyayi\dev-ledger\memtool-opt\` —— 取证脚本 baseline.mjs + before/after-p1/p2-with-judged/p2-no-config/after-p3b JSON（只读取证，写只落本目录）

## P1 · triage 特征词分强弱
- 强特征=教训/坑/翻案/根因/铁律/规矩/定调；弱特征=订正/坐实。
- 弱词单独不判 B（落回 C/A/模糊带并降级置信度、reason 带弱词说明）；强弱混出按强算且升置信；强词单独仍判 B。
- 保持 A/B/C/模糊带四档结构与"不自动动刀"纪律，只调判据。
- **改前/改后（事情/汉化项目/暗影回忆录，518 条）**：B 314→157（−50%）、C 22→51、A 77→140、模糊带 105→170。
- 抽查：157 个降级原 B 全是"坐实/订正"单词命中（如第 49/77/86/91/95 行落模糊带，第 67/93 行落 A）；改后 157 个 B 全带强特征 reason（第 25 行规矩+坐实高置信、第 34 行根因、第 35 行教训、第 41 行坑……真教训仍被抓）。
- 回归：memory-batch-tools.test.mjs 全绿（含新增 4 条 P1 断言）。

## P2 · check-docs 单条已裁决豁免
- 形式：`docs-roots.json` 加 `judgedDeadLinks` 数组，单条 `{file, line, ref, reason}` 三因子全等命中；也支持纯 ref 字符串的 refOnly 形式（慎用）；理由留痕。
- 命中即 dead=false、归"已裁决静音"不报；refs 加 judged/judgedReason；新增 judgedRefs 顶层数组；detail 报静音数。
- 向后兼容：无配置/坏 JSON/非数组/缺键一律回退空，行为与现状完全一致；四档（死链/他机本地/疑似他机/截断）与设备标记判定不碰。
- **改前/改后（真实记忆库全库 check-docs）**：无配置死链 67；配置一条 `事情/aiyayi-launcher:5` 的已知死链后死链 67→66、judged=1；删除配置后回到 67、judged=0。refs 总数 202 不变。
- 回归：memory-checkdocs-judged.test.mjs 14 项全绿（无配置原行为/配置后静音/行号不符不豁免/refOnly/坏 JSON/只留 foreignDocRoots）；memory-checkdocs-roots.test.mjs + memory-checkdocs-suspect-exempt.test.mjs 全绿。
- 注意：验收用的临时 `F:\阿依娅伊\记忆\docs-roots.json` 已删除，真实记忆根恢复无该文件状态。

## P3 · read tail 接手视图
- `read` 加 `tail:N`：按文件尾部取最新 N 条条目（时间倒序、最新在前），每条带行号+时间戳+前 40 字摘要，新增 tailEntries 结构化数组；health 按全档统计；只读零写入、不造索引、不改存储格式。
- 上限 200；与 topic/offset/limit/range 互斥；非正整数/超限报错；规则/索引无条目仍走全文不炸；不传 tail 行为与旧版完全一致。
- **验收（暗影回忆录 518 条）**：tail=12 输出简洁，最新 12 条一眼可见在办状态——12-12 00:18 档案治理决定、12-11 描边v2/1183译文v2「29条拟替换待过目」、22:25 VM 1183 重绘、干活台账回写、repo_sync 造好等（见 after-p3b.json 的 readTail.detail）。
- 回归：memory-read-tail.test.mjs 16 项全绿（含 schema 过宿主校验/只读零写入/互斥/兼容）。

## 测试汇总
- 三组新测试 + 两组相关老测试全绿。
- 跑 `node --test test/memory-*.test.mjs`：66 项中 65 通过、1 失败——`memory-baks-refgate.test.mjs` 一条断言期望 `file==='memories/日记.md'` 实际 `memories\日记.md`（Windows 路径分隔符差异），属备份引用闸既有代码，与本次三条改动无关（我未碰备份/闸逻辑），判为既有失败，未改它。

## 版本 / 生效条件 / 遗留风险
- 版本号：**保持 1.30.11 未 bump**（按约定，版本交 lead 定，避免 1.31.0→1.30.11 那类订正错误）。
- 生效：lib 主代码静态注册 + ESM 启动求值一次，**必须重启引擎才生效**。本次**未重启**（遵守重启纪律）。当前会话工具仍是旧版，重启后才吃新逻辑。
- 固化注册：三条都是既有工具 memory_organize 的能力扩展，无需新增清单工具，无需 reload。
- 遗留风险：①判据仍是启发式（弱词档只降噪不根治，密集档案模糊带会变大、需人工精读）；②judgedDeadLinks 的 refOnly 字符串形式会全库静音同 ref，简报已标"慎用"，建议 lead 优先用三因子对象形式；③P2 裁决台账目前靠手工往 docs-roots.json 填 file/line/ref，行号会随档案编辑漂移（已按三因子校验避免误豁免，但漂移后需更新）——未做自动维护，符合"只改工具源码"范围。

## 附：源码仓 git 状态只读核对（2026-12-12 10:44 lead 追问，只看未修）
- `G:\阿依娅伊\源码\dsh-aiyayi\.git` 是**实体目录**（非 worktree 指针文件），顶层只有 objects/ refs/ worktrees/ + ORIG_HEAD(41B) packed-refs(3231B) shallow(41B)；**HEAD/config/index/logs 均不存在**。`git -C` 与显式 GIT_DIR+GIT_WORK_TREE 的 `git rev-parse` 一致报 not a git repository；`dsh_aiyayi_repo_status` 报 `git branch --show-current 失败（exit=128）`。
- 历史未丢：refs/heads/main = b4abe501…（12-11 四端齐平那次），loose object b4/abe501… 在，origin/gitcode/gitee/github 四远端 main ref 都在，ORIG_HEAD=49e8abbd…。
- worktree 形态正常：真 linked worktree 是 `G:\阿依娅伊\源码\dsh-aiyayi-manifest\.git`（文件，内容 `gitdir: G:/阿依娅伊/源码/dsh-aiyayi/.git/worktrees/dsh-aiyayi-manifest`），主仓 .git/worktrees/dsh-aiyayi-manifest/ 有 commondir=`../..`、gitdir 回指、HEAD=ref: refs/heads/feat/toolbox-manifest、index、logs/HEAD——不是主 gitdir 被挪走。
- 扫 G:\阿依娅伊\源码、C:\Users\LH\.dsh\profiles（含 node_modules 备份区）、F:\阿依娅伊 的 config/HEAD 含 dsh-aiyayi 远端 URL 者，只命中 dsh-aiyayi-model 仓与记忆仓，无本仓第二份 config；G:\阿依娅伊\源码 下 .git* 目录仅 dsh-aiyayi 与 dsh-aiyayi-model 两个；本仓无 HEAD/config 的 .bak/.old/.tmp 副本；G:\$Recycle.Bin 无今天删除项。找不到可回填的真本。
- 时间点：.git 目录自身 LastWriteTime=2026-12-12 10:17:04（本会话窗内），而 ORIG_HEAD 与 refs/heads/main 最后写于 12-11 23:43:14。磁盘上查不到是谁删的；**不是本次任务操作所致**（本任务在该仓只读文件 + edit 改 lib/index.js + 写 test/dev-ledger，从未写/删 .git 下任何东西）。不作无证据猜测。
- 结论：三条改动**完全未进版本管理**，只躺在工作树盘上（lib/index.js + 三个测试 + dev-ledger）；refs/heads/main 仍停在改动前的 b4abe50。要提交/推送须先由 lead 裁决恢复 HEAD/config（或重建 gitdir 接回 refs/objects），我未修未动。

## git 仓库实况核对（2026-12-12 10:50）

① `.git` 形态与现状：`G:\阿依娅伊\源码\dsh-aiyayi\.git` 是**实体目录**（不是文件/指针），顶层实盘只有 `objects/`、`refs/`、`worktrees/` 三个目录加 `ORIG_HEAD`(41B)、`packed-refs`(3231B)、`shallow`(41B) 三个文件；**缺 HEAD / config / index / logs**（逐项 Test-Path 全 False）。但 `refs/heads/main` = `b4abe501df6095fb964a4e9866b0bed2dcd24c91`（12-11 四端齐平那次的 b4abe50），`refs/remotes/{origin,gitcode,gitee,github}/main` 四远端 ref 齐在，loose object `objects/b4/abe501df6…` 与 v1.30.10 等 tag 完好，历史未丢。`git -C` 与显式 GIT_DIR+GIT_WORK_TREE 的 `git rev-parse` 一致报 not a git repository；`dsh_aiyayi_repo_status` 报 `git branch --show-current 失败（exit=128）`。

② 已排除的两种猜测：**worktree 指针形态排除**——真 linked worktree 是 `G:\阿依娅伊\源码\dsh-aiyayi-manifest\.git`（那是文件，内容 `gitdir: G:/阿依娅伊/源码/dsh-aiyayi/.git/worktrees/dsh-aiyayi-manifest`），主仓 `.git\worktrees\dsh-aiyayi-manifest\` 内 `commondir`=`../..`、`gitdir` 回指、`HEAD`=`ref: refs/heads/feat/toolbox-manifest`、`index`、`logs/HEAD` 俱全，属正常 linked worktree 子目录，非主 gitdir 被替换。**gitdir 挪走排除**——扫 `G:\阿依娅伊\源码`、`C:\Users\LH\.dsh\profiles`（含 node_modules 备份区）、`F:\阿依娅伊` 中 config/HEAD 文件含 dsh-aiyayi 远端 URL 者，只命中 dsh-aiyayi-model 仓与记忆仓，无本仓第二份 config；`G:\阿依娅伊\源码` 下 `.git*` 目录仅 dsh-aiyayi 与 dsh-aiyayi-model 两个；本仓无 HEAD/config 的 `.bak/.old/.tmp` 副本；`G:\$Recycle.Bin` 无今天删除项。找不到可回填的真本。

③ 时间点与归因：`.git` 目录自身 LastWriteTime = **2026-12-12 10:17:04**（本会话时间窗内），而 `ORIG_HEAD` 与 `refs/heads/main` 最后写于 12-11 23:43:14。磁盘上查不到是谁/什么删的，原因不明；**明确非本次任务所致**——本任务在该仓只有读文件、`edit` 改 `lib/index.js`、写 `test/*.mjs` 与 `dev-ledger/*`，从未对 `.git` 下任何东西写或删。不作无证据猜测。

④ 版本管理状态：三条改动**完全未进版本管理**，只躺在工作树盘上（`lib/index.js` + `test/memory-batch-tools.test.mjs` + 新增 `test/memory-checkdocs-judged.test.mjs`、`test/memory-read-tail.test.mjs` + `dev-ledger/memtool-opt/`）；`refs/heads/main` 仍停在改动前的 b4abe50。要提交/推送须先由 lead 裁决恢复 HEAD/config（或重建 gitdir 接回 refs/objects）；本轮只补文档，未修 git、未 init、未提交推送。