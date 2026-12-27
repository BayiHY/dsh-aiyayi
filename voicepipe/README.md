# 免提语音一期（voice-freehands）· 亮屏免提基本可用版

说话 → VAD 断句 → 本地 ASR 转写 → 自动投进 DSH 主会话（3092 GUI）。零引擎侵入（不改引擎代码、不重启引擎、不动 npm 装位）。

## 一句话起服务

```bash
cd /sdcard/1/dsh/src/voicepipe
python3 asr_server.py --port 8737        # 预加载模型约 2s；--no-preload 可冷启动
# 后台跑：nohup python3 asr_server.py --port 8737 >> server.stdout 2>&1 &
# 重启（精确杀旧进程，别用 pkill -f 会误杀自己）：python3 restart_server.py
```

页面：**http://127.0.0.1:8737/**（proot 与手机浏览器共享网络栈，手机 Chrome 直接开这个地址）

## 操作步骤（验收路径）

1. 手机 Chrome 打开 http://127.0.0.1:8737/
2. 点中央圆盘「开始免提」→ 授权麦克风 → 圆盘变绿呼吸（免提中）
3. 说话，停顿自动断句 → 卡片显示转写文本 → 自动投进主会话（绿标「已投递 ✓」）
4. 打开 http://127.0.0.1:3092 GUI 看主会话收到消息并回复；回复朗读走现有朗读线（🔊开关），本工具不碰 TTS
5. 圆盘下电平条/dB 数字/speech 概率实时显示——dB 长期 < -50 是麦没声，dB 正常但 speech % 不涨是阈值问题；阈值显示在旁边（silero 0.45/0.32）
6. 「投测试句」按钮 = 不说话直接验证投递链；「自动投进主会话」勾选框 = 只转写不投递的模式
7. 失败有红字 toast + 卡片内「重试」按钮

## HTTP API（本服务，127.0.0.1:8737）

| 路由 | 说明 |
|---|---|
| GET / | 语音页 |
| GET /health | `{"ok":true,"asrLoaded":bool,"model":"sense-voice-small-int8"}` |
| POST /asr | body=16k(或48k等)16bit 单声道 WAV → `{"text":"...","ms":耗时}`；`<\|...\|>` 标记已剥 |
| POST /deliver | `{"text":"...","speaker?":"<用户名>"}` → 投进 3092 主会话，前缀统一带身份「[语音·说话人名] 内容」（speaker 省略=[语音]）→ `{"ok":true,"delivered":{sessionId,accepted,...}}` |
| GET /vendor/* | vad-web 0.0.19 / onnxruntime-web 1.14.0 本地资产（离线可用） |

### curl 复现

```bash
# ASR（用任意 16k wav）
curl -s -X POST --data-binary @/tmp/tts_test16k.wav http://127.0.0.1:8737/asr
# 投递
curl -s -X POST -H 'content-type: application/json' \
  -d '{"text":"免提语音测试"}' http://127.0.0.1:8737/deliver
```

### 直接打引擎（绕过本服务）——GUI 同款协议

```bash
TOKEN=$(python3 -c "import json;print(json.load(open('/sdcard/1/dsh/runtime-url-selftest.json'))['token'])")
# ① 换 cookie（★禁止自动跟随 302：跟随=GET /api/remote.mux 必 401 假象）
curl -s -D - -o /dev/null -c /tmp/vf.jar "http://127.0.0.1:3092/connect?token=$TOKEN&interactions=none"
# ② 列会话
curl -s -b /tmp/vf.jar -H 'content-type: application/json' \
  -d '{"type":"client-request","rpcId":"p1","method":"session/list","payload":{"args":{"_request":{}}}}' \
  http://127.0.0.1:3092/api/session/list
# ③ 投递（sessionId 从 ② 挑；mode 必填 queue|steer）
curl -s -b /tmp/vf.jar -H 'content-type: application/json' \
  -d '{"type":"client-request","rpcId":"p2","method":"session/prompt","payload":{"args":{"request":{"sessionId":"<SESSION_ID>","requestId":"req-1","mode":"queue","content":[{"type":"text","text":"只回复一个字：好"}]}}}}' \
  http://127.0.0.1:3092/api/session/prompt
# ④ 等回复（afterSeq=会话基线 seq；reason=idle 即本轮结束）
curl -s -b /tmp/vf.jar -H 'content-type: application/json' \
  -d '{"type":"client-request","rpcId":"p3","method":"session/wait","payload":{"args":{"request":{"sessionId":"<SESSION_ID>","timeoutMs":15000,"afterSeq":<AFTER_SEQ>}}}}' \
  http://127.0.0.1:3092/api/session/wait
```

## 「当前会话」判定（deliver.py）

服务端近似：`cwd=/sdcard/1/dsh + agentPreset=aiyayi + 未归档 + id 以 session- 开头`，按 updatedAt 最新取一（GUI 的"当前会话"是前端内存态，HTTP 侧拿不到，这是最接近的服务端判据）。要钉死会话：`VOICE_TARGET_SESSION=<session id 前缀或全 id> python3 asr_server.py ...`。

## 文件清单

| 文件 | 作用 |
|---|---|
| asr_server.py | ASR 服务 + 静态托管 + /deliver 代理（stdlib + sherpa_onnx + numpy） |
| deliver.py | 3092 投递器（connect→cookie→typert RPC；token 源=runtime-url-selftest.json） |
| index.html | 语音页（silero VAD 优先 + 能量 VAD 兜底 + 重采样 + WAV 编码） |
| vendor/ | vad.bundle.min.js、vad.worklet.bundle.min.js、silero_vad.onnx、ort.min.js、ort-wasm(.simd).wasm |
| restart_server.py | 精确重启服务（防 pkill 自匹配） |
| server.log / server.stdout | 运行日志 |
| LOG.md | 全程记录：探路结论、决策、坑、TODO |
| test/ | 备用 |

## 已验证（2026-12-21 00:14–07:47，含当晨真机四轮迭代）

- sherpa-onnx 2.0.4 aarch64 + SenseVoice int8：加载 2s，5s 音频解码 189–216ms
- **真嗓全链通（李浩 07:46 亲验）**：说话→电平条→silero 断句→ASR 出字→「[语音] …」投进主会话，四连发 accepted（server.log 实锤）
- TTS→ASR 真语音回环：`宝贝今天天气怎么样，帮我记一下明天三点开会` → 转写 `宝贝，今天天气怎么样？帮我记一下，明天三点开会。`（208ms，自带标点）
- 投递链：/deliver → 3092 session/prompt accepted=true，[语音] 前缀在服务端组装处统一拼
- 服务五路由全绿（asr/deliver/静态/404/健康）；访问日志全字段（时间/字节/时长/耗时/文本前30/HTTP码）
- 前端 node --check 通过；vad-web 0.0.19 API 全部 bundle 实证（AudioNodeVAD 注入共享 ctx、probs.isSpeech、worklet 内建重采样）
- 能量 VAD 兜底：真机验证过全链通过（07:14 轮），作为 silero 失效保险常驻（手动按钮+20s 自动切换）
- 增益补偿：GainNode ×6（电平计挂 gain 前显真实值，VAD 吃 gain 后信号）


## 声纹门禁（三期提前 · 2026-12-21 08:04 起队首）

### 路由（asr_server.py，8737）

| 路由 | 说明 |
|---|---|
| POST /asr | **三层闸**：①TenVAD 段结构复核（11:27 起，默认开，不过=403 `rejected:'tenvad'` 零痕迹）→②声纹门禁（专注模式：非 focus/比对不中 → 403 `{rejected:'voice',score,threshold,hint}`）→③SenseVoice 转写。pass → `{text,ms,speaker,gateScore}`；未注册 → no-profile 放行带提示 |
| GET /speaker/state | 门禁开关/阈值/说话人清单（含每说话人样本数、thresholdMin/Max 滑块范围） |
| GET /speaker/recent | 最近 N 条 gate 判定 `?n=5`（内存环形缓冲，重启清空）：`{recent:[{ts,score,threshold,decision,speaker,hint}],count,max}`——管理页调参对照 |
| POST /speaker/enroll | 现场注册 {label, wavB64}（16k wav base64；默认进第一个说话人「主人」） |
| POST /speaker/config | {enabled?, threshold?, speaker?, removeIndex?} 开关/阈值（0.45–0.80，越界 500 拒）/逐样本删 |
| POST /speaker/set | 说话人管理 {name, newName?, policy?:focus\|deny, remove?}；**newName=改名**（向量零动、[语音·新名字] 前缀即时生效、speaker_refs 目录同步搬）；policy 随时翻转即时生效；owner 不许删不许 deny（owner=第一条注册的说话人/isOwner 标志，代码硬拦） |
| GET /history | 历史段清单（双池分列 review/candidate） |
| POST /history/pool | {sid, pool} 移池 |
| POST /history/delete | {sid} 删段 |
| POST /speaker/enroll-sid | 历史段归档声纹 {sid, speaker, label?, policy?}——提向量+归属+定策略一动作完成；wav 移入 speaker_refs/<说话人>/ 保留（可回听） |
| GET /history/wav/<sid> | 试听历史池原始音频 |
| GET /speaker/ref/<speaker>/<idx> | 试听**已归档**样本（speaker_refs/<说话人>/；中文说话人名 URL 需 encodeURIComponent） |

### 数据与文件

- `speaker-profile.json`：`{owner, enabled, threshold, speakers:[{name, policy:focus|deny, vectors:[{vec(192), label, ts, source:enroll|history}], isOwner?}], model}`。比对=max(余弦) over 所有向量，任一 ≥ 阈值即放行（focus）；policy:deny=绝对禁言不随模式开关变；owner（第一条注册的说话人，默认名「主人」）不许删不许设 deny（代码硬拦）。**阈值校准记录**：0.55 起步（TTS 锚点）→ 0.50 定案（2026-12-21 09:37，真嗓 pass 分布 0.61-0.80 vs 噪音 403 max 0.4773，空隙 0.13 正中落点）→ **0.6 定案**（2026-12-21 10:20：李浩实测一条相似度 0.56 的非本人声音过闸；0.5x 区域真嗓与噪音上沿重叠，0.6 把重叠区抬掉。风险：压嗓/远距低音量可能被误拦，管理页滑块可随时调回）。零重启生效（profile 文件 threshold 字段或 POST /speaker/config）。**留痕矩阵（09:41 定稿）**：专注模式=只留关注的（gate 拒的一律零痕迹：禁言命中、低于阈值两类都不写 history/审阅列表，只留 server.log 运维日志）；交流模式=不留禁言的（focus 过闸与未注册声音照常留，deny 命中=零痕迹）。即：关注者=识别+留痕；未注册=专注拒零痕迹/交流识别+留痕；禁言=任何模式零痕迹。

### 样本注册指引（10:26 追加单·重要）

**声纹样本质量直接决定门禁准不准**：

- **必须完整说一句话，≥5 秒，语速自然**（如「今天天气不错，我准备下楼取个快递」）。
- **禁止短词样本**：Yeah. / The. / 好 这类一秒内的词是 2026-12-21 的实锤教训——4 条短词样本混进声纹库后，1.2s 的环境音段被误判 pass（score 0.6165/0.629），门禁形同虚设。embedding 对短段判据偏松，短词向量与环境音距离拉不开。
- 录完看管理页「最近 5 条门禁分数」：正常说话应稳定在 0.65+，环境音应 <0.5；若真嗓分数低于 0.6，先补样本再考虑降阈值。
- 换血流程（短词样本污染后）：管理页逐条删旧样本（每条有确认弹窗防误删）→ 重录 2-3 条完整句 → 说几句话观察 pass 分数 → 用滑块把阈值调到「真嗓最低分与噪音最高分之间」。

**UI 卫生规则（09:51 定稿）**：幻觉/噪音段不出现在任何用户可见 UI（历史审阅、转写卡片、噪音样本集）——幻觉转写只允许 server.log 运维日志留存；前端不维护任何幻觉样本的 localStorage（旧 vf-noise-samples 设计已废弃，加载即清）。
- **归档即删 wav 的 tradeoff（备案）**：向量已提取（≈768B）省空间，但若将来换更好的声纹模型要重提向量，历史原始音频已不可回收——已知取舍；候选池里未归档的段仍在，算半个缓解。
- `history/`：过 VAD 段落的滚动缓存（wav+json 对）。**双池**：review（滚动池，50 段/24h 先到先滚）+ candidate（候选池，独立保留手动清）。空间账：32KB/s，5s 段≈160KB，稳态几十 MB 内。
- `speaker_refs/<说话人>/`：已归档样本的原始 wav（归档时移入保留，可回听；换声纹模型重提向量的原料）。删样本/删说话人同步清理防孤儿。

### 刷新后状态恢复

- 自动投递开关、模式选择：localStorage vf-settings 持久化，刷新后恢复（服务端 /speaker/state 为权威，本地只做 UI 默认）。
- 免提状态：vf-freehand-intent 记录意图。刷新后若上次开着免提，页面自动尝试恢复麦克风——浏览器手势策略允许则直接续用；被拒（无用户手势）则按钮置「恢复免提」，一次点击即恢复。点停过的刷新后不自动开。

### 模式规则

| 模式 | 语义 |
|---|---|
| **交流模式**（门禁关） | 所有声音都能识别（deny 名单除外） |
| **专注模式**（门禁开） | 只有 focus 说话人的声音才识别 |
| **禁言（policy:deny）** | 绝对禁言：任何模式下都拒（不随模式变） |
| **未注册声音** | 专注模式拒（below_threshold）；交流模式放行 |

**判定顺序**：①deny 名单独立命中（任一 deny 向量余弦 ≥ 阈值）→ 直接拒，优先级最高；②focus 集合找 max 余弦，≥ 阈值 → 放行，< 阈值 → 拒（below_threshold）。

### 三层闸职责（2026-12-21 11:10 定稿，各管各的）

| 层 | 职责 | 判什么 | 不管什么 |
|---|---|---|---|
| silero VAD（前端） | **防环境音主力** | 是不是人声（prob 阈值 0.35/0.2，**吃原始信号**） | 不判身份、不判音量 |
| 防静音线（前端，本段） | 拦纯底噪段 | **信噪比口径（12:06 定案）**：段峰值比当前噪声底高 ≥ N dB（默认 6，UI 可调 2~15）——判定线随环境动态（安静卧室线低、嘈杂办公室线高） | **不防环境音**——嘈杂噪音能量常比安静人声高，能量与"是不是人在说话"无稳定对应（11:08 李浩论点） |
| CAM++ 声纹门禁（服务端） | **认身份** | 是不是注册的这个人（余弦 ≥ 阈值 0.6） | **不背"是不是人声"的锅**——判人声是 VAD 的本职（11:10 李浩修正） |

- **判定在增益之前（12:03 李浩定案，核心原则）**：防静音线/silero/噪声底估计全部吃**原始信号**（AGC 之前），阈值语义不随增益漂移；AGC 只负责把已判为人声的段调到舒适音量。
- **段级 AGC（11:52 削波修复，12:31 平滑增强）**：原固定 ×6 增益在正常对话音量下把段峰值顶到 0dBFS 削波（11:42-11:44 连续 16 段实测）。改为段级数字增益：段峰值(raw)经增益落 [-24, -6] dBFS 窗口（-6=防削波硬红线），clamp [0.2, 6]；**相邻段增益每段最多 ±20% 平滑**（防段间音量跳变）。躺床小音量（-40dB）放大到 -24dBFS 进 silero/ASR 舒适区，正常对话（-15dB）只加 3 倍即到 -6 上限。噪声底估计=非语音帧（silero prob<0.35）峰值 EMA（α=0.05），只学背景不学人声。**主链 getUserMedia 关 autoGainControl（系统 AGC 与段级 AGC 打架，12:31）**，留 NS/EC。
- 段的生死路径：VAD 断句（原始信号）→ 防静音线（SNR<6 零痕迹丢弃）→ 段级 AGC → POST /asr → **TenVAD 段结构复核**（不过=403 tenvad 零痕迹；`VF_TENVAD_ENABLE=0` 可关）→ 声纹门禁（专注模式 403 零痕迹；交流模式全放行除 deny）→ SenseVoice 转写。
- **双 VAD 架构（11:27 起）**：前端 silero（断句）+ 服务端 TenVAD（段结构复核，threshold=0.5，11:56 双回归定：真嗓 31/31 零误杀+短杂拦 8/11），与李浩 SV-Keyboard 输入法的双 VAD 架构同构（sherpa-onnx 同一套模型与参数系）。TenVAD 增量=过滤断半段/短伪段+架构对齐；**真·人声杂音（TV/家人）两个 VAD 都拦不住，靠 CAM++**（详见 LOG 2.27 实测边界）。
- **交流模式下环境音会出字**：这是模式语义（全放行），不是 bug；要拦就切专注模式。
- silero 阈值 0.35 为躺床小音量场景校准值，勿随意收紧（会误杀小音量真嗓）；要调需先攒真嗓 vs 环境音的 prob 帧级分布（当前 server.log 不落 prob 分数，只有断句结果）。

**为什么禁言优先级最高**：宁严勿漏——被禁言的声音若因与主人声线相似就放行，禁言形同虚设；主人被误拒可以重说一次或调阈值，禁言的声音漏进来没有自愈路径。

### 音频链一致性纪律

注册（按钮现场录/历史归档）与识别走**同一条链**：16k、同 GainNode 补偿——链路不一致 embedding 漂移、相似度失真。

### 验收步骤（当前状态）

1. 刷新页面 → 点「声纹管理」→ 注册区录 2-3 条样本（label 建议：正常/压嗓）
2. 回语音态说话 → 状态行应过门禁出字；环境音应被 403 挡（红字提示）
3. 历史审阅：攒的真实段落可「留作候选」防滚动挤掉，随时归档充实声纹
4. 家人/测试场景：切「交流模式」全放行（禁言的说话人仍被拒）
5. killswitch（/deliver 503）待真嗓验收通过后由 agent-5 拆除，恢复投递

## 已知小瑕疵（一期不处理）

- SenseVoice 偶发日语 token 幻觉（如「知道で。」），短句低信度时出现；后续可加 lang 约束或置信度过滤
- 前端 VAD 阈值现场校准值 0.35/0.2（躺床远距场景），换场景可能要再调

## 插话模式终态与熄屏 FGS 护栏设计要点（2026-12-28 落刀留档）

**插话终态**（李浩 23:43 拍板"不要唤醒词"）：bargein 开=所有 /deliver 一律 mode=steer，
唤醒词（WAKE_WORD/VF_WAKE_WORD/body.wake/X-Voice-Wake 头）整条退役——实诊证明该闸
从未在正式链路工作过（客户端从不递 wake，「娅伊」常被 ASR 转成「耶咿呀咿」词门打不开）。
bargein 落盘 `config.json`（启动读/POST 写，原子写），8737 重启不再回默认。
GUI 直投（PC/Android 同源路径）mode 由客户端探 /voice/config 现裁，探不到回 queue。

**熄屏 FGS 常驻收音防自激（未施工，壳层 AudioRecord 尚未落地；动工时必配两条）**：
1. 播放静默窗（硬静默）：TTS 播放期间收音轨道直接断流——亮屏链先例见独立语音页
   `applyTtsHalfDuplex()`（ttsSpeaking 时 `track.enabled=false`+VAD pause）；壳层对应=
   AudioRecord 读循环在 TTS 播放窗内不喂 ASR（或 AudioRecord.stopTracking），比增益归零彻底。
2. AEC 音源：AudioSource 用 `VOICE_COMMUNICATION`（系统回声消除生效的前提），
   不要用 `MIC`/`VOICE_RECOGNITION`（裸源无 AEC，喇叭外放会被拾回形成"我朗读→被转写→
   插话回来→再朗读"死循环）。参考实现：SV-Keyboard `AudioCaptureManager.kt`
   （L275 MIC→L290 VOICE_RECOGNITION 降级链，改造时把首选源换成 VOICE_COMMUNICATION）。
3. 服务端联动兜底：client.js 已有 reportTtsState 朗读态上报通道，壳层可复用同一
   /tts-state 语义让 8737 在朗读窗内拒收（宁漏勿错，与扬声器静默窗双保险）。

## TODO（明天接手看这里）

1. **真麦克风验收**：手机 Chrome 开页说话走一遍（服务端已全绿，前端 getUserMedia 只能真机验）
2. **生产壳 WebView 麦克风权限**：若壳层拒麦，改 WebView settings（permission request 授权链）
3. **进正式 GUI 页签**：现在是独立页；按 personalized-pages 流程提案进 3092 GUI
4. **deliver token 轮换**：token 源=runtime-url-selftest.json（DSH_HOME 级持久，重启不变）；若失效，重新配对（浏览器开 3092 配对页）后更新该文件 token 字段
5. **punct 模型**（/sdcard/1/dsh/models/punct/）：SenseVoice 中文自带标点，实测可省；除非要更细标点再接
6. 能量 VAD 参数真机调优（当前阈值 0.012/噪声底×3，挂起 2.5s）

## 致谢 · 上游项目（Standing on Shoulders）

voicepipe 是把下面这些项目"拧在一起"的胶水与服务层——每一条都附直达链接与它在本工程里贡献了什么，读者可按链接直达原仓复用：

- **[sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx)**（Apache-2.0）——TTS/ASR 引擎核心：matcha zh-en 声学模型+vocos 声码器的推理运行时、SenseVoice ASR 解码、lexicon 双表（IPA/token-string）加载与 number.fst 规则归一全部靠它。
- **[matcha-icefall-zh-en](https://modelscope.cn/models/dengcunqin/matcha_tts_zh_en_20251010/summary)**（打包者 dengcunqin，基于 [icefall](https://github.com/k2-fsa/icefall) 训练管线）——本地 TTS 的中英双语声学模型（RTF≈0.07 级），配套 [vocos-16khz vocoder](https://github.com/k2-fsa/sherpa-onnx/releases/download/vocoder-models/vocos-16khz-univ.onnx)。
- **[SenseVoice](https://github.com/FunAudioLLM/SenseVoice)**（阿里 FunAudioLLM）——ASR 转写模型本体（int8 量化版经 [pengzhendong/sherpa-onnx-sense-voice](https://www.modelscope.cn/models/pengzhendong/sherpa-onnx-sense-voice-zh-en-ja-ko-yue) 转封装分发）。
- **[CAM++ 3dspeaker](https://github.com/k2-fsa/sherpa-onnx/releases/tag/speaker-recongition-models)** + **[TenVAD](https://github.com/Ten-Circle/ten-vad)** / **[Silero VAD](https://github.com/snakers4/silero-vad)** + **[GTCRN denoiser](https://github.com/XiaXiu6211/GTCRN)**（经 [SV-Keyboard](https://github.com/OE-LAW-LA/SV-Keyboard) 仓 assets 分发，Apache-2.0）——声纹门禁的说话人嵌入、双层 VAD 断句与降噪三件套。
- **[g2p_en](https://github.com/Kyubyong/g2p)**（Apache-2.0）——英文 G2P：CMU 词典+规则把英文词转 ARPAbet，本工程映射成 IPA 后动态注入 lexicon（英文原音路的发动机）。
- **[NLTK](https://www.nltk.org/)**（Apache-2.0）+ **[CMUdict](http://www.speech.cs.cmu.edu/cgi-bin/cmudict)**——g2p_en 的词典与词性标注底座（NLTK 数据包经镜像分发）。
- **[NumPy](https://numpy.org/)**（BSD-3）——音频缓冲/重采样/波形处理全链的数值底座。
- **[espeak-ng-data](https://github.com/espeak-ng/espeak-ng)**（GPL，词典数据随模型 tar 分发）——matcha zh-en 自带的 G2P 数据目录（本工程当前未消费，纯随包）。

License 说明：本仓代码与上述 Apache-2.0/BSD 上游兼容；模型权重各自遵循其训练方发布条款（matcha/SenseVoice/CAM++ 见对应模型卡）。espeak-ng-data 仅随模型包存在、未被运行时消费，不构成本仓分发物。
- 2026-12-25 三方合并补记：PC 端本地 TTS 依赖自愈（/tts/deps、/health.ttsDeps、/tts/ready.deps）与工作区模型根/目录浏览/盘符根自适应、TTS_PIECES 子集下载（缺省 group=tts，全量须显式 group=all）已并入；eng_g2p.py 同时保留 PC 端 cmudict API 与远端 g2p_en API。
