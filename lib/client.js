// 阿依娅伊 Web 客户端插件：新消息自动朗读（TTS）。
// 服务端半边为空（与本仓其他纯客户端面一致），浏览器半边通过 exports["./client"]
// 被 DSH 客户端模块系统发现：package.json 声明 dsh.client 后，本文件在页面里
// 以 window.__ModuleLoader__.load 形式注册，apply(ctx) 拿到客户端根上下文。
//
// V1 行为：
// - 聊天页右侧浮动一个 🔊/🔇 开关，状态记在 localStorage。
// - 开启时订阅各会话事件流，遇到"助手最终回复落定"（assistant/message 且
//   surfaceOp=append、非 interrupted）就整条朗读，不逐字流式、不念工具过程。
// - 朗读前清洗 markdown（代码块/图片/链接/表格分隔符等），优先挑中文 voice。
// - 新消息到来先 cancel 上一条，避免叠音；rate 1.1 稍快。
// - 哑窗口降级（1.17.0）：页面没有 window.speechSynthesis（或其 speak 不可用）
//   时，开关按钮仍然渲染但置灰、样式呈禁用态；点击改为向引擎要一个带认证的
//   完整 URL（GET /api/aiyayi/auth-url，登录态栅栏后的 exact fetch 路由），
//   复制到剪贴板并用弹窗提示正路（用 Chrome / Edge / Firefox 打开即可自动
//   朗读）；剪贴板不可用时降级为 prompt 手动复制，接口失败弹失败说明。
//   朗读全链路不启动。支持时行为完全不变。
// - edge-tts 桥（1.19.0）：localStorage["dsh-aiyayi-tts.engine"] === "edge" 时，
//   朗读文本转投本地合成服务（http://127.0.0.1:52123/tts，微软在线神经音色
//   zh-CN-XiaoxiaoNeural 晓晓），音频流直接交给 <audio> 播放（1.20.1 起 src
//   直指桥 URL 边下边播，兼容旧「攒齐整段再返回」的桥），不依赖 speechSynthesis；
//   服务不在/失败时静默回退无声，不炸页面。未设或其余值 = 原 Web Speech 逻辑。
//   桥地址可用 localStorage["dsh-aiyayi-tts.endpoint"] 覆盖（1.20.0 起），默认 127.0.0.1:52123。
// - 流式分句朗读（streaming-tts 最小核心）：默认开启，localStorage["dsh-aiyayi-tts.stream"]
//   === "off" 时整块不生效（行为回到 1.20.1）。开启时订阅 assistant/live-chunk transient
//   增量按 attemptId 缓冲，句末标点切句（``` 围栏内不读、150 字无标点强切），FIFO 队列
//   逐句播（新句追加队尾不顶当前音频）；durable assistant/message 落定推 seq 水位防整条
//   路径双读，尾巴补入队，abandoned 清缓冲与未播项。测试/装版后续工序另行处理。

window.__ModuleLoader__?.load({
	id: "dsh-aiyayi",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;

		const NS = "aiyayi-tts";
		const STORE_KEY = "dsh-aiyayi-tts.enabled";
		const MAX_SPEAK_CHARS = 2000;
		// 1.19.0 edge-tts 桥：engine 开关切朗读后端。'edge' 走本地合成服务
		// （G:\阿依娅伊\tools\edge_tts_server.py，127.0.0.1:52123，微软晓晓
		// zh-CN-XiaoxiaoNeural）；其余/未设 = 'default'，原 speechSynthesis 兜底。
		const ENGINE_KEY = "dsh-aiyayi-tts.engine";
		const DEFAULT_EDGE_TTS_ENDPOINT = "http://127.0.0.1:52123/tts";
		const ENDPOINT_KEY = "dsh-aiyayi-tts.endpoint";
		const EDGE_TTS_RATE = "+10%"; // 原 rate 1.1 的 edge-tts 口径近似
		// 流式分句朗读（streaming-tts 最小核心）：localStorage[STREAM_KEY] === "off" 时整块
		// 新逻辑不生效（默认开）。live-chunk 增量按 attemptId 缓冲，句末标点切句入 FIFO
		// 队列逐句播，durable 落定时推水位防旧整条路径双读。
		const STREAM_KEY = "dsh-aiyayi-tts.stream";
		const STREAM_MAX_QUEUE = 20; // 队列上限（按"包"计，合并后一个包算一句），超限丢最旧
		const STREAM_FORCE_CUT = 150; // 缓冲无句末标点时的强切阈值
		// 最短合并包（李浩 2026-11-26 真机反馈：短句逐句成请求，每笔 ~1.5s 合成起步延迟，
		// 前半段断断续续没有整句——不足 30 字的句子攒包，够长才发，首句/空队/落定除外）
		const STREAM_MIN_MERGE = 30;
		const STREAM_BREAKS = "。！？!?；;\n"; // 句末标点（含换行）
		const STREAM_SOFT_BREAKS = "，, "; // 强切退路：最近逗号/空格
		const streamBufs = new Map(); // attemptId -> { attemptId, turn, step, sessionId, text, fence, consumed, pending }
		// turn 级水位：sessionId -> 该会话最后收过流式 chunk 的 turn。durable 落定配不上缓冲时，
		// 靠它判「这条的正文已被流式读过」→ 跳过整条兜底，防双读（2026-11-26 18:15 轮整条重念实证）。
		// 跨接线存活：wireSession 不清它，随页面实例生灭。
		const lastStreamedTurn = new Map();
		const streamQueue = []; // FIFO：{ attemptId, clean }（两路共用：流式句 + 旧整条兜底，串行消费）
		let streamPlaying = false; // 同一时刻只播一句，ended 再取下一条
		let streamAudio; // 当前正在播的 <audio>（流式句与整条兜底共用，总停用）

		//#region 开关状态
		function readEnabled() {
			try {
				return localStorage.getItem(STORE_KEY) === "1";
			} catch {
				return false;
			}
		}
		function writeEnabled(value) {
			try {
				localStorage.setItem(STORE_KEY, value ? "1" : "0");
			} catch {}
		}
		let enabled = readEnabled();

		/** 当前朗读引擎：localStorage[ENGINE_KEY] === 'edge' 时走 edge-tts 桥，否则 default。 */
		function readEngine() {
			try {
				return localStorage.getItem(ENGINE_KEY) === "edge" ? "edge" : "default";
			} catch {
				return "default";
			}
		}
		/** 当前 edge-tts 桥地址：localStorage[ENDPOINT_KEY] 可覆盖，空值/异常回落默认（127.0.0.1:52123）。 */
		function readEndpoint() {
			try {
				return localStorage.getItem(ENDPOINT_KEY)?.trim() || DEFAULT_EDGE_TTS_ENDPOINT;
			} catch {
				return DEFAULT_EDGE_TTS_ENDPOINT;
			}
		}
		/** 流式分句朗读开关：localStorage[STREAM_KEY] === "off" 时关闭（默认开），关闭即回到 1.20.1 整条朗读行为。 */
		function streamEnabled() {
			try {
				return localStorage.getItem(STREAM_KEY) !== "off";
			} catch {
				return true;
			}
		}
		/** 播放总闸：stream 开 + edge 引擎。两路音频执行器（桥队列泵 / speechSynthesis）不该并存，
		 *  否则同一句话可能被两套声音先后各读一遍（同类"打断"症状的第三个隐患）。 */
		function streamActive() {
			return streamEnabled() && readEngine() === "edge";
		}
		//#endregion

		//#region 文本清洗：把 markdown/URL 清成适合念出来的话
		function cleanForSpeech(raw) {
			let text = String(raw ?? "");
			// 围栏代码块整块去掉
			text = text.replace(/```[\s\S]*?(?:```|$)/g, " ");
			// 图片 ![alt](url) 去掉
			text = text.replace(/!\[[^\]]*\]\([^)]*\)/g, " ");
			// 链接 [text](url) 只留文字
			text = text.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");
			// 裸 URL 只念"链接"
			text = text.replace(/https?:\/\/\S+/g, "链接");
			// 行内代码去反引号留内容
			text = text.replace(/`([^`]*)`/g, "$1");
			// 表格：分隔行整行去掉，数据行去竖线
			text = text.split("\n").filter((line) => !/^\s*\|?[\s:|-]*-[\s:|-]*\|?\s*$/.test(line)).map((line) => line.replace(/\s*\|\s*/g, " ").trim()).join("\n");
			// 标题、引用、加粗/斜体记号
			text = text.replace(/^\s{0,3}#{1,6}\s+/gm, "");
			text = text.replace(/^\s{0,3}>\s?/gm, "");
			text = text.replace(/\*\*([^*]+)\*\*/g, "$1").replace(/(^|[\s(])\*([^*\s][^*]*)\*/g, "$1$2");
			// 合并空白，截断超长
			text = text.replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
			if (text.length > MAX_SPEAK_CHARS) text = `${text.slice(0, MAX_SPEAK_CHARS)}……后面还有内容就不念了`;
			return text;
		}
		//#endregion

		//#region 语音
		// 能力检测（1.17.0）：内嵌 WebView（如 DSH-Go App 窗口）常无 speechSynthesis，
		// 直接打开会"点了开关也没声"。检测口径：对象不存在，或 speak 不是函数，都算不支持。
		// 1.19.0：engine=edge 时走本地 edge-tts 服务，不依赖 speechSynthesis，也算支持。
		const hasWebSpeech = typeof window !== "undefined" && typeof window.speechSynthesis !== "undefined" && typeof window.speechSynthesis?.speak === "function";
		const ttsSupported = () => hasWebSpeech || readEngine() === "edge";
		let cachedVoice;
		if (typeof window !== "undefined" && window.speechSynthesis?.addEventListener) {
			window.speechSynthesis.addEventListener("voiceschanged", () => {
				cachedVoice = undefined;
			});
		}
		/** 优先挑中文 voice：lang 精确 zh-CN > 任意 zh > 系统默认。 */
		function pickVoice() {
			if (cachedVoice !== undefined) return cachedVoice;
			const synth = window.speechSynthesis;
			if (!synth?.getVoices) return undefined;
			const voices = synth.getVoices();
			const zh = voices.filter((voice) => (voice.lang || "").toLowerCase().startsWith("zh"));
			cachedVoice = zh.find((voice) => (voice.lang || "").toLowerCase() === "zh-cn") ?? zh[0];
			return cachedVoice;
		}
		//#region edge-tts 桥（1.19.0）：朗读文本交给本地合成服务，音频用 <audio> 播
		// 同文本去重防御（1.20.1）：热换装后页面可能短暂并存两个客户端实例，各自订阅
		// 一份事件流，同一条消息会各触发一次朗读（2026-11-26 实测双读）。两份实例是
		// 互相独立的模块闭包，模块级变量彼此看不见，所以去重标记挂 window 上（页面内
		// 所有实例共享）：同文本 2 秒内只读一遍。检查放在入口，被跳过时不影响正在播的音频；
		function dedupState() {
			if (typeof window === "undefined") return {};
			return (window.__aiyayiTtsLastSpoken ??= {});
		}
		// 流式播放（1.20.1）：src 直接指向桥 URL，不再 fetch 攒整段 blob。桥端逐块
		// flush（无 Content-Length）时 <audio> 边下边播，长句开口延迟从「随句长线性涨」
		// 降为固定 TTFB（实测 ~1.5s）；旧版攒齐后返回（带 Content-Length）的桥同样
		// 兼容（行为同旧）。原来的「合成前/播放前各掐一次」合并为入口一次。
		// 播放执行在 streamPump（见流式区）：整条兜底与流式句共用一个 FIFO 队列串行消费，
		// 任何新消息都只追加队尾，不再有第二路 <audio> 顶掉正在播的内容——
		// （2026-11-26 真机反馈"新消息打断之前的朗读"修复：旧版在这里 new Audio 直播
		// 并 stopEdgeAudio 顶当前，与流式播放器两路并存叠音/互掐，现统一入队。）
		// 保留 async 与拒绝语义：错误在 streamPump 的 onError 里 reject，接回 speak()
		// 既有的「红闪 ⚠ + 1.5s 重试一次」故障链。
		const STREAM_FALLBACK_ATTEMPT = "__fallback__"; // 整条兜底包在队列里的 attempt 标记（不参与按 attempt 清队）
		async function speakViaEdge(cleanText, isRetry = false) {
			const last = dedupState();
			const now = Date.now();
			if (!isRetry && cleanText === last.lastSpokenText && now - last.lastSpokenAt < 2000) {
				console.log("[aiyayi-tts] 同文本 2 秒内重复触发，跳过朗读");
				return;
			}
			last.lastSpokenText = cleanText;
			last.lastSpokenAt = now;
			if (!enabled || !streamActive()) return;
			// 整条兜底包：error 拒绝接回本函数的调用方（speak 的红闪+重试链），settle 标记本轮结束
			return new Promise((resolve, reject) => {
				streamEnqueuePack(STREAM_FALLBACK_ATTEMPT, cleanText, reject, resolve);
			});
		}
		/** edge 桥故障提示：开关上 ⚠ 红色一瞬（服务不在/合成失败给个看得见的信号，不弹窗不打扰）。 */
		function flashEdgeFault() {
			if (typeof document === "undefined") return;
			const node = document.getElementById("dsh-aiyayi-tts-toggle");
			if (!node) return;
			node.textContent = `${node.textContent}⚠`;
			node.style.color = "#e5484d";
			setTimeout(() => {
				node.style.color = "";
				refreshButton(node);
			}, 2500);
		}
		//#endregion

		function speak(text) {
			const clean = cleanForSpeech(text);
			if (!clean) return;
			if (readEngine() === "edge") {
				// 服务不在/合成失败：红闪提示 + 1.5s 后重试一次（期间服务可能被自启机制拉起）。
				// 注意：浏览器安全模型不允许页面拉起本机进程——"自动启动服务"做不到，
				// 自愈闭环靠开机自启（Startup bat）或 set_tts_engine 的 ensureServer。
				speakViaEdge(clean).catch(() => {
					flashEdgeFault();
					setTimeout(() => {
						speakViaEdge(clean, true).catch(() => {});
					}, 1500);
				});
				return;
			}
			const synth = window.speechSynthesis;
			if (!synth) return;
			// 新消息先掐掉上一条，避免叠音
			synth.cancel();
			const utterance = new SpeechSynthesisUtterance(clean);
			const voice = pickVoice();
			if (voice) utterance.voice = voice;
			utterance.lang = voice?.lang || "zh-CN";
			utterance.rate = 1.1;
			utterance.onerror = () => {};
			synth.speak(utterance);
		}
		//#region 流式分句朗读（streaming-tts 最小核心）：live-chunk 增量 → 分句 → FIFO 逐句播
		// 与旧整条路径的关键差别：live-chunk 到来即缓冲切句，句子到齐就排队开口，不等落定；
		// 新句永远追加队尾，不顶当前正在播的音频（两路已汇一队列，见 speakViaEdge 的说明）。
		// 落定后 durable assistant/message 推水位，旧整条路径按 seq 水位自然跳过，同一条不双读。
		/** 取（或建）一个 attempt 的流式缓冲；opts.reset 时作废旧缓冲按新 turn/step 重开（attemptId 跨进程复用自愈）。 */
		function streamBufFor(attemptId, sessionId, opts) {
			let buf = streamBufs.get(attemptId);
			if (buf && opts?.reset) {
				streamBufs.delete(attemptId);
				buf = undefined;
			}
			if (!buf) {
				buf = { attemptId, sessionId, turn: undefined, step: undefined, text: "", fence: false, consumed: 0, pending: "" };
				streamBufs.set(attemptId, buf);
			}
			return buf;
		}
		/** 丢弃整个 attempt 的流式缓冲（合并包随之作废；queue 清理由调用方按语义决定）。 */
		function streamDropBuf(attemptId) {
			streamBufs.delete(attemptId);
		}
		/** 空闲口径：队列空且无音频在播。首句立即发、不凑包就看这里。 */
		function streamIdle() {
			return streamQueue.length === 0 && !streamPlaying;
		}
		/** 统一入队口：包推队尾，队满丢最旧（按包计），随后尝试泵送。error/settle 供整条兜底包接故障链，流式句不挂。 */
		function streamEnqueuePack(attemptId, clean, error, settle) {
			streamQueue.push({ attemptId, clean, error, settle });
			if (streamQueue.length > STREAM_MAX_QUEUE) {
				streamQueue.shift();
				console.log("[aiyayi-tts] 流式队列超限，丢最旧一包");
			}
			streamPump();
		}
		/**
		 * 切出的句子进合并缓冲：cleanForSpeech 后不足 STREAM_MIN_MERGE 的攒在 buf.pending，
		 * 够长整包入队（读起来比逐句发连贯，包内原样连接不加空格——中文句间本无空格）；
		 * 队列全空（首句/待播清零）时不凑包立即发，保开口速度。
		 * （李浩 2026-11-26 真机反馈断续修复：短句逐请求每笔都吃 ~1.5s 起步延迟。）
		 * 静音（enabled）或引擎/开关不 active 时不入队。
		 */
		function streamEnqueue(buf, rawSentence) {
			if (!enabled || !streamActive()) return;
			const clean = cleanForSpeech(rawSentence);
			if (!clean) return;
			if (streamIdle()) {
				// 空闲立即发，但先并上之前攒下的合并包（保序：pending 是更早的句子，不能被新句插队）
				const pack = buf.pending ? buf.pending + clean : clean;
				buf.pending = "";
				streamEnqueuePack(buf.attemptId, pack);
				return;
			}
			buf.pending = buf.pending ? buf.pending + clean : clean;
			if (buf.pending.length >= STREAM_MIN_MERGE) {
				streamEnqueuePack(buf.attemptId, buf.pending);
				buf.pending = "";
			}
		}
		/** 落定收尾：pending 余量强制入队（不足 30 字也发，尾巴不能丢——此后本 attempt 不再有新句）。 */
		function streamFlushPending(buf) {
			const pending = buf.pending;
			if (!pending || !enabled || !streamActive()) return;
			buf.pending = "";
			streamEnqueuePack(buf.attemptId, pending);
		}
		/**
		 * 从 buf.text 游标处找下一个完整句（以句末标点收尾）。返回切到的句文本，没有完整句返回 ""。
		 * 尾巴纪律：没扫到句末标点就不提交——consumed/fence 原样留在进位前的值，尾巴等后续增量
		 * 再扫（首个标点迟迟不来时由 streamForceCut 的 150 字强切兜底）。
		 * 2026-11-26 三轮修：之前版本扫到文本末尾会把尾巴当句子 return（docstring 说留缓冲、实现相反），
		 * 流式开头第一个 chunk（"好"）在标点到来前就漏出去单独合成——日志里每轮头部 len=1/2 小包的来源；
		 * 它再撞上整条兜底重读，听感就是「回复开头第一个字念了两遍」。
		 */
		function streamScanSentence(buf) {
			const start = buf.consumed;
			const text = buf.text;
			let i = start;
			let fence = buf.fence;
			while (i < text.length) {
				const ch = text[i];
				// ``` 围栏开关：开合计数，围栏内不读不缓存（内容直接丢），合上继续正常分句
				if (text.startsWith("```", i)) {
					fence = !fence;
					i += 3;
					continue;
				}
				if (fence) {
					i += 1;
					continue;
				}
				if (STREAM_BREAKS.includes(ch)) {
					// 完整句到手才进位：consumed 含句末标点，fence 落定
					buf.consumed = i + 1;
					buf.fence = fence;
					return text.slice(start, i + 1);
				}
				i += 1;
			}
			// 没扫到句末标点：原样不动（consumed/fence 都留在进位前的值），尾巴等增量
			return "";
		}
		/** 强切：无句末标点的缓冲超长时，在最近逗号/空格处断开。返回强切长度（0=不切）。
		 *  围栏感知：尾巴纪律下 fence 态不随扫描半提交（只在完整句边界落定，而那必在围栏外），
		 *  所以这里按未消费区的文本实况数 ``` 奇偶判断围栏是否开着——开着不动刀，代码不念；
		 *  未闭合围栏的尾巴等到 settle flush 时由 cleanForSpeech 的围栏正则剥掉。 */
		function streamForceCut(buf) {
			const tail = buf.text.slice(buf.consumed);
			let fences = 0;
			let idx = 0;
			while ((idx = tail.indexOf("```", idx)) !== -1) {
				fences += 1;
				idx += 3;
			}
			if (fences % 2 === 1) return 0;
			const pending = tail.length;
			if (pending < STREAM_FORCE_CUT) return 0;
			for (let i = buf.text.length - 1; i >= buf.consumed; i -= 1) {
				if (STREAM_SOFT_BREAKS.includes(buf.text[i])) return i + 1 - buf.consumed;
			}
			return pending;
		}
		/** 尝试把缓冲里已到的文本切句入队；末尾无标点的尾巴留在缓冲等后续增量。 */
		function streamFlushSentences(buf) {
			for (;;) {
				const sentence = streamScanSentence(buf);
				if (sentence) {
					streamEnqueue(buf, sentence);
					continue;
				}
				const cut = streamForceCut(buf);
				if (cut <= 0) break;
				streamEnqueue(buf, buf.text.slice(buf.consumed, buf.consumed + cut));
				buf.consumed += cut;
			}
		}
		/** 清掉队列里还排队没播的某 attempt 的句子（正在播的那句不动）；对应缓冲连同合并包一起丢。 */
		function streamDropQueued(attemptId) {
			for (let i = streamQueue.length - 1; i >= 0; i -= 1) {
				if (streamQueue[i].attemptId === attemptId) streamQueue.splice(i, 1);
			}
		}
		const STREAM_WATCHDOG_MS = 45000; // 播放看门狗上限：桥无 Content-Length 时 audio.duration 常 NaN，按绝对上限兜底
		/** 队列泵：空闲时取队头一包开播，播完（或出错）再取下一条；两路共用，同一时刻只有一路声音。 */
		function streamPump() {
			if (streamPlaying || !streamEnabled()) return;
			const item = streamQueue.shift();
			if (!item) return;
			const audio = new Audio(`${readEndpoint()}?text=${encodeURIComponent(item.clean)}&rate=${encodeURIComponent(EDGE_TTS_RATE)}`);
			streamAudio = audio;
			streamPlaying = true;
			// 看门狗：socket 挂死时 ended/error/pause 一个都不来（18:14 桥被 10053 掐断后听感全哑的
			// 播放侧根因），streamPlaying 卡死 → 全队列饿死。超时强制收割，别让一个包拖死整个队列。
			const watchdog = setTimeout(done, STREAM_WATCHDOG_MS);
			// 单包失败：整条兜底包向上 reject 接回红闪+重试链；流式句静默跳过（故障链是整条路径的语义）
			const fail = () => {
				if (item.error) item.error(new Error("edge-tts audio error"));
			};
			// 收割守卫：自然播完时 pause 先于 ended 双发（HTML 媒体规范），守卫不挡的话
			// pause 分支先 pump 下一包、ended 迟到又清 streamPlaying 再 pump——两包并行叠播。
			let settled = false;
			const done = () => {
				if (settled) return;
				settled = true;
				clearTimeout(watchdog);
				if (item.settle) item.settle();
				if (streamAudio === audio) streamAudio = undefined;
				streamPlaying = false;
				streamPump();
			};
			audio.addEventListener("ended", done, { once: true });
			audio.addEventListener("error", () => {
				fail();
				done();
			}, { once: true });
			// 自然播完/被总停掐掉都结束本轮（pause 在自然播完时同样触发）
			audio.addEventListener("pause", done, { once: true });
			// 自动播放策略拦截 = 旧版同款静默吞掉；其余 play() 拒绝当故障接红闪重试链
			audio.play().catch((err) => {
				if (err?.name === "NotAllowedError") done();
				else {
					fail();
					done();
				}
			});
		}
		/** 流式总停：清缓冲/队列，停当前音频（关开关、哑窗口复位用）。 */
		function streamStopAll() {
			streamBufs.clear();
			streamQueue.length = 0;
			if (streamAudio) {
				try {
					streamAudio.pause();
				} catch {}
				streamAudio = undefined;
			}
			streamPlaying = false;
		}
		/** 处理一条 live-chunk transient：只认 text-delta，按 attemptId 缓冲切句（reasoning-delta 等跳过）。 */
		function streamConsumeChunk(sessionId, event) {
			if (!streamActive()) return;
			// 引擎闸：只有 edge 桥引擎享受流式。非 edge（Web Speech）不建缓冲不收文（live-chunk
			// 直接无视）；durable 到达时 streamMarkSettled 找不到缓冲返回 false，自然落回
			// 1.20.1 整条朗读路径——default 引擎行为与 1.20.1 完全一致，防止「缓冲了不消费、
			// 水位推了整条读又被跳过」的静默丢失。
			// 中途切引擎语义：
			// - edge → default：已入队的句子照常播完（队列播的是桥音频，不受当前引擎影响），
			//   本 attempt 尾巴照常在 durable 到达时 flush 入队（残留缓冲不删），之后的新消息回整条读。
			// - default → edge：下一条消息开始享受流式。
			if (readEngine() !== "edge") return;
			const data = event?.data;
			const chunk = data?.chunk;
			if (chunk?.type !== "text-delta" || typeof chunk.text !== "string") return;
			// turn 级水位：这条会话正在流式。durable 落定即使缓冲配对失败（resync 重建丢 attemptId、
			// settle 提前清缓冲等），也能凭它跳过整条兜底，不双读。
			if (typeof data.turn === "number") lastStreamedTurn.set(sessionId, data.turn);
			let buf = streamBufs.get(data.attemptId);
			if (buf && buf.turn !== undefined && (data.turn !== buf.turn || data.step !== buf.step)) {
				// attemptId 撞车（2026-11-26 18:18 轮入队侧停转实证：DSH 重启后新进程的 attemptId
				// 计数器重置，同一字符串被新 turn 复用，旧缓冲的 turn/step 防御丢弃把新流全吞了）。
				// 自愈：旧缓冲连 pending 一起作废，按新 turn/step 重开——不复用时此分支不触发，行为不变。
				buf = streamBufFor(data.attemptId, sessionId, { reset: true });
			} else {
				buf = streamBufFor(data.attemptId, sessionId);
			}
			// attempt 的 turn/step 首见即记（durable 落定不带 attemptId，配对靠 turn/step）
			if (buf.turn === undefined && typeof data.turn === "number") buf.turn = data.turn;
			if (buf.step === undefined && typeof data.step === "number") buf.step = data.step;
			if (data.turn !== buf.turn || data.step !== buf.step) return; // 理论不会发生，防御性丢弃
			buf.text += chunk.text;
			streamFlushSentences(buf);
		}
		/**
		 * durable assistant/message 落定：流式路径若读过这条的正文，缓冲尾巴 flush 入队后删缓冲、
		 * 返回 true（调用方跳过整条兜底，防双读）——尾巴属 durable 全文，流式路径补上它、
		 * 旧整条路径由水位跳过，内容完整不双读；删缓冲还防后续 step/end retire 的 settle 误清刚入队的尾巴。
		 * 兜底（2026-11-26 18:15 轮整条重念实证）：缓冲配不上（resync 重建换了 attemptId、settle 提前
		 * 清缓冲、turn 播种失败等）但 lastStreamedTurn 显示这个 turn 被流式读过时，同样返回 true——
		 * 「宁可少读一条，不可整条重念一遍」；尽力把同 turn 残留缓冲的尾巴 flush 掉再收场。
		 * 返回 false = 流式从未参与这条（default 引擎/流式中途关闭），调用方走 1.20.1 整条朗读。
		 */
		function streamMarkSettled(sessionId, event) {
			if (!streamEnabled()) return false;
			const data = event?.data;
			const turnOk = typeof data?.turn === "number";
			let buf;
			for (const candidate of streamBufs.values()) {
				if (candidate.sessionId !== sessionId) continue;
				if (turnOk && candidate.turn === data.turn && candidate.step === data.step) {
					buf = candidate;
					break;
				}
			}
			if (buf) {
				// 尾巴 + 合并包余量都强制发出（此后本 attempt 不再有新句，凑包没有意义了）
				streamEnqueue(buf, buf.text.slice(buf.consumed));
				streamFlushPending(buf);
				streamDropBuf(buf.attemptId);
				return true;
			}
			// 配对失败兜底：这个 turn 有流式收文记录 → 正文已被流式读过（或已入队），整条跳过；
			// 同 turn 的残留缓冲（attemptId 对不上的）尽力补尾巴，防内容缺口。
			if (turnOk && lastStreamedTurn.get(sessionId) === data.turn) {
				for (const candidate of streamBufs.values()) {
					if (candidate.sessionId === sessionId && candidate.turn === data.turn) {
						streamEnqueue(candidate, candidate.text.slice(candidate.consumed));
						streamFlushPending(candidate);
						streamDropBuf(candidate.attemptId);
					}
				}
				return true;
			}
			return false;
		}
		/** 纯 abandoned 落定（settle-assistant 无 entry 且缓冲还在）：清缓冲+合并包 + 队列中同组未播项。 */
		function streamHandleAbandoned(sessionId, attemptId) {
			const buf = streamBufs.get(attemptId);
			if (!buf || buf.sessionId !== sessionId) return; // 缓冲已删 = retire 场景，不动队列
			streamDropBuf(attemptId);
			streamDropQueued(attemptId);
		}
		/** replace（resync 重放）重建缓冲：按 attemptId 重建文本，已消费游标跳过重放过的部分。 */
		function streamResync(entries, sessionId) {
			if (!streamEnabled()) return;
			// 引擎闸同收文入口：default 引擎不重建缓冲（重放 live-chunk 也是收文），
			// 保证与 1.20.1 一致；edge→default 中途切的残留缓冲不在这里清，尾巴语义交给 streamMarkSettled。
			if (readEngine() !== "edge") return;
			const old = new Map(streamBufs);
			streamBufs.clear();
			for (const entry of entries) {
				const event = entry?.event;
				if (event?.type !== "assistant/live-chunk") continue;
				const data = event.data;
				const chunk = data?.chunk;
				if (chunk?.type !== "text-delta" || typeof chunk.text !== "string") continue;
				const buf = streamBufFor(data.attemptId, sessionId, { reset: true });
				if (buf.turn === undefined && typeof data.turn === "number") buf.turn = data.turn;
				if (buf.step === undefined && typeof data.step === "number") buf.step = data.step;
				buf.text += chunk.text;
			}
			// 旧缓冲里已消费的长度与合并包、围栏态原样带过来（重放的前缀不重复入队），再按新全文重新扫句。
			// previous 不存在（跨实例重建：硬刷新/引擎重启后模块闭包已清零）时，重放的前缀只缓冲
			// 不补读——consumed 直接收口到全文末尾，重放窗口之后的真新增量照常经 flushSentences 入队。
			// 对齐 1.20.1「接线基线挡历史、新页面不重读旧文」的哲学：transient 没有水位可挡，
			// consumed 收口就是挡板。否则重启后收到的重放流会被当成新文本从头合成一遍
			// （2026-11-26 实测：16:33/16:34 两轮、两笔 len=30 bytes=32400 完全相等——
			// 同一段 30 字在原始流与重启后的重放流各合成一次，听感"从头重念"）。
			for (const [attemptId, buf] of streamBufs) {
				const previous = old.get(attemptId);
				if (previous) {
					buf.consumed = Math.min(previous.consumed, buf.text.length);
					buf.fence = previous.fence;
					buf.pending = previous.pending;
				} else {
					buf.consumed = buf.text.length;
				}
				streamFlushSentences(buf);
			}
		}
		//#endregion

		function stopSpeaking() {
			streamStopAll();
			window.speechSynthesis?.cancel();
		}
		//#endregion

		//#region 浮动开关按钮
		const BUTTON_SIZE = 40;
		//#region 哑窗口：复制带认证的完整 URL
		// 向引擎要带 token 的 URL（服务端见 lib/auth-url.js；/api 前缀路由，
		// 未登录会被 Connection 栅栏 401 拦下，这里把失败讲成"请先登录 dsh web"）。
		async function copyAuthenticatedUrl() {
			try {
				const response = await fetch("/api/aiyayi/auth-url", { method: "GET", cache: "no-store" });
				if (!response.ok) {
					window.alert("获取认证 URL 失败：" + (response.status === 401 ? "请先登录 dsh web。" : "HTTP " + response.status + "——请确认已登录 dsh web。"));
					return;
				}
				const data = await response.json();
				const url = data?.url;
				if (typeof url !== "string" || url === "") {
					window.alert("获取认证 URL 失败：服务端没有返回 url——请确认已登录 dsh web。");
					return;
				}
				try {
					await navigator.clipboard.writeText(url);
					window.alert("已复制带认证的完整 URL，粘贴到 Chrome/Edge/Firefox 打开即可自动朗读。\n注意：此 URL 是长期有效的引擎钥匙，自用可以，别发给别人。");
				} catch {
					// WebView 常见 NotAllowedError：剪贴板 API 不可用，降级手动复制
					window.prompt("剪贴板不可用，请手动复制：", url);
				}
			} catch (error) {
				window.alert("获取认证 URL 失败：" + (error?.message ?? String(error)) + "——请确认已登录 dsh web。");
			}
		}
		//#endregion

		function ensureButton(onToggle) {
			if (typeof document === "undefined" || !document.body || document.getElementById("dsh-aiyayi-tts-toggle")) return;
			const button = document.createElement("button");
			button.id = "dsh-aiyayi-tts-toggle";
			button.type = "button";
			button.setAttribute("aria-label", "自动朗读开关");
			button.title = "新消息自动朗读（阿依娅伊）";
			Object.assign(button.style, {
				position: "fixed",
				right: "12px",
				bottom: "128px",
				width: `${BUTTON_SIZE}px`,
				height: `${BUTTON_SIZE}px`,
				borderRadius: "50%",
				border: "1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.4))",
				background: "var(--dsw-alias-bg-base, #fff)",
				color: "var(--dsw-alias-label-secondary, #666)",
				fontSize: "18px",
				lineHeight: "1",
				display: "flex",
				alignItems: "center",
				justifyContent: "center",
				zIndex: "60",
				opacity: "0.55",
				cursor: "pointer",
				boxShadow: "0 2px 8px rgba(0,0,0,.15)",
				transition: "opacity .15s"
			});
			if (!ttsSupported()) {
				// 哑窗口：按钮置灰 + 禁用态样式，点击复制带认证的完整 URL（B 半逻辑）
				button.style.cursor = "not-allowed";
				button.style.filter = "grayscale(1)";
				button.style.opacity = "0.3";
				button.addEventListener("mouseenter", () => {
					button.style.opacity = "0.45";
				});
				button.addEventListener("mouseleave", () => {
					button.style.opacity = "0.3";
				});
				button.addEventListener("click", () => {
					copyAuthenticatedUrl();
				});
			} else {
				button.addEventListener("mouseenter", () => {
					button.style.opacity = "1";
				});
				button.addEventListener("mouseleave", () => {
					button.style.opacity = "0.55";
				});
				button.addEventListener("click", () => onToggle());
			}
			// 右键弹引擎切换菜单（晓晓/系统），哑窗口也能切到 edge 续命
			button.addEventListener("contextmenu", (event) => {
				event.preventDefault();
				toggleEngineMenu();
			});
			document.body.appendChild(button);
			refreshButton(button);
		}
		function refreshButton(button) {
			const node = button ?? document.getElementById("dsh-aiyayi-tts-toggle");
			if (!node) return;
			// ✦ 徽标：当前 engine=edge（晓晓在线合成）时挂在 🔊/🔇 后面
			node.textContent = (enabled ? "🔊" : "🔇") + (readEngine() === "edge" ? "✦" : "");
			node.style.opacity = !ttsSupported() ? "0.3" : enabled ? "1" : "0.55";
		}
		//#region 引擎切换小控件：右键朗读开关弹出，晓晓 ↔ 系统一键互切
		function toggleEngineMenu() {
			const existing = document.getElementById("dsh-aiyayi-tts-engine-menu");
			if (existing) {
				existing.remove();
				return;
			}
			const menu = document.createElement("div");
			menu.id = "dsh-aiyayi-tts-engine-menu";
			const current = readEngine();
			const items = [
				{ value: "edge", label: "✦ 晓晓（微软在线）" },
				{ value: "default", label: "系统语音（兜底）" },
			];
			for (const item of items) {
				const row = document.createElement("div");
				row.textContent = `${current === item.value ? "●" : "○"} ${item.label}`;
				Object.assign(row.style, {
					padding: "6px 14px",
					cursor: "pointer",
					whiteSpace: "nowrap",
					fontSize: "12px",
					color: current === item.value ? "var(--dsw-alias-label-primary, #111)" : "var(--dsw-alias-label-secondary, #666)",
				});
				row.addEventListener("click", () => {
					try {
						localStorage.setItem(ENGINE_KEY, item.value);
					} catch {}
					menu.remove();
					refreshButton();
				});
				menu.appendChild(row);
			}
			Object.assign(menu.style, {
				position: "fixed",
				right: "12px",
				bottom: `${128 + BUTTON_SIZE + 6}px`,
				background: "var(--dsw-alias-bg-base, #fff)",
				border: "1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.4))",
				borderRadius: "8px",
				boxShadow: "0 2px 8px rgba(0,0,0,.15)",
				padding: "4px 0",
				zIndex: "61",
				userSelect: "none",
			});
			document.body.appendChild(menu);
			// 点菜单外面任意处收起（capture 先于菜单行自己的 click，contains 放行行内点击）
			document.addEventListener("click", (event) => {
				if (!menu.contains(event.target)) menu.remove();
			}, { once: true, capture: true });
		}
		//#endregion
		function mountButton(onToggle) {
			if (typeof document === "undefined") return;
			if (document.readyState === "loading") {
				document.addEventListener("DOMContentLoaded", () => ensureButton(onToggle), { once: true });
			} else {
				ensureButton(onToggle);
			}
		}
		//#endregion

		//#region 会话事件订阅：识别"助手最终回复落定"
		// 每条事件源一个钩子：记录已朗读到的最大 seq，避免历史回放/重连 resync 重复朗读。
		const wiredSessions = new WeakSet();
		const lastSpokenSeq = new Map();
		/** 从事件里取出最终助手消息文本；非目标事件返回 undefined。 */
		function finalAssistantText(event) {
			if (event?.type !== "assistant/message") return undefined;
			if (event.surfaceOp !== "append") return undefined;
			if (event.data?.interrupted === true) return undefined;
			const content = event.data?.message?.content;
			if (typeof content === "string") return content;
			if (!Array.isArray(content)) return undefined;
			return content.filter((block) => (block?.type === "text" || block?.kind === "text") && typeof block.text === "string").map((block) => block.text).join("");
		}
		function entrySeq(entry) {
			return entry?.event?.seq;
		}
		function wireSession(sessionId, eventSource, speakNow) {
			if (wiredSessions.has(eventSource)) return;
			wiredSessions.add(eventSource);
			// 首次接线：把当前窗口里最大的 seq 记为已处理，历史消息不念。
			// transient（live-chunk 的 seq 是分数）不进基线——否则流式中途重连/热换装重建
			// 事件源时基线被毒化成 51.75 这类分数，把随后落定的 durable 消息挡在水外：
			// streamMarkSettled 不触发、缓冲滞留，其后 step/end 的 retire settle 又被误判成
			// abandoned 清掉未播句（2026-11-26 排查"新消息打断朗读"的帮凶）。
			let baseline = 0;
			for (const entry of eventSource.getSnapshot().entries) {
				if (entry?.type === "transient") continue;
				const seq = entrySeq(entry);
				if (typeof seq === "number" && seq > baseline) baseline = seq;
			}
			lastSpokenSeq.set(sessionId, baseline);
			eventSource.subscribe(() => {
				const snapshot = eventSource.getSnapshot();
				const change = snapshot.change;
				if (!change) return;
				if (change.kind === "replace") {
					// resync/整窗重建：still-live attempt 的已消费前缀会整批重放，重建缓冲防重复入队；
					// 窗口里的 durable 条目照旧走下面按水位的扫描（1.20.1 对非 append change 就扫全窗）
					streamResync(snapshot.entries, sessionId);
				}
				if (change.kind === "settle-assistant") {
					// settleAssistant 发布的落定编排（change 带 attemptId，entry 仅 settlement 有）：
					// - entry 为 interrupted assistant/message：1.20.1 靠全窗扫描读到它推水位，这里精确到
					//   单条，水位语义一致；缓冲尾巴 flush 入队（旧路径本就跳过 interrupted，不 flush 尾巴
					//   就丢了），删缓冲防后续 retire settle（无 entry）误清刚入队的尾巴。
					// - entry 为 assistant/attempt（failed attempt 带内容落定，无二段 retire）：同 abandoned
					//   语义清缓冲 + 未播队列项。
					// - 无 entry 且缓冲还在 = 纯 abandoned（或成功消息 step/end 的 retire，缓冲已删不会进来）。
					if (change.entry) {
						const entry = change.entry;
						const seq = entrySeq(entry);
						if (typeof seq === "number" && seq > (lastSpokenSeq.get(sessionId) ?? 0)) lastSpokenSeq.set(sessionId, seq);
						if (entry.event?.type === "assistant/message") streamMarkSettled(sessionId, entry.event);
						else if (entry.event?.type === "assistant/attempt" && change.attemptId !== undefined) streamHandleAbandoned(sessionId, change.attemptId);
					} else if (change.attemptId !== undefined) {
						streamHandleAbandoned(sessionId, change.attemptId);
					}
					return;
				}
				// prepend 是翻旧历史，不念；replace/append 都按 seq 增量处理
				const candidates = change.kind === "append" ? change.entries : snapshot.entries;
				for (const entry of candidates) {
					const seq = entrySeq(entry);
					if (entry?.type === "transient") {
						// live-chunk：不写 seq 水位（transient seq 是分数且会被 settle 移除），只进流式缓冲
						if (entry.event?.type === "assistant/live-chunk" && streamEnabled()) streamConsumeChunk(sessionId, entry.event);
						continue;
					}
					if (typeof seq !== "number" || seq <= (lastSpokenSeq.get(sessionId) ?? 0)) continue;
					const spoken = finalAssistantText(entry.event);
					// durable assistant/message 落定：流式路径读过它的缓冲就整条跳过（推水位防双读）；
					// stream=off 时缓冲不存在，走 1.20.1 原行为
					const readByStream = streamEnabled() && entry.event?.type === "assistant/message" && entry.surfaceOp === "append" && streamMarkSettled(sessionId, entry.event);
					// 无论是否朗读都推进水位，保证一条只处理一次
					lastSpokenSeq.set(sessionId, seq);
					if (spoken !== undefined && enabled && !readByStream) speakNow(spoken);
				}
			});
		}
		//#endregion

		//#region 客户端插件主体
		// 需要的客户端服务：sessions 由 @deepseek-ai/dsh-api-session-controller 提供。
		const inject = ["sessions"];
		/**
		* 挂载自动朗读：等 sessions 服务就绪后接线当前已知会话，
		* 并跟随会话清单变化补接新会话。
		* @param ctx - 客户端根上下文。
		* @returns 注入完成的 promise（模块系统会等它落定）。
		*/
		async function apply(ctx) {
			// 静音时缓冲照收（内容照流、切句照做只是不入队），重新开声后从静音点继续——
			// 不念断档前的内容（那些句子在静音期间已被跳过），不重灌旧文。
			mountButton(() => {
				enabled = !enabled;
				writeEnabled(enabled);
				refreshButton();
				if (!enabled) stopSpeaking();
				else streamPump();
			});
			// 验证/调试钩子：控制台 window.__aiyayiTts.speak("文本") 可直接触发一次朗读
			try {
				window.__aiyayiTts = { speak: (raw) => speak(raw) };
			} catch {}
			ctx.effect(() => () => {
				stopSpeaking();
			}, "aiyayi-tts: stop speech on teardown");
			if (!ttsSupported()) return; // 哑窗口：朗读全链路（事件订阅）不启动
			await ctx.inject(["sessions"], (scope) => {
				const sessions = scope.sessions ?? scope.get?.("sessions");
				if (!sessions?.list || typeof sessions.binding !== "function") return;
				const speakNow = (text) => speak(text);
				// 只接顶层会话（parentSessionId 为空），子智能体后台会话不念
				const wireVisible = () => {
					const state = sessions.list.getSnapshot();
					for (const id of state.ids ?? []) {
						const row = state.byId?.[id];
						if (row?.parentSessionId) continue;
						const binding = sessions.binding(id);
						if (binding?.eventSource) wireSession(id, binding.eventSource, speakNow);
					}
				};
				sessions.list.subscribe(wireVisible);
				wireVisible();
			});
		}
		//#endregion

		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	}
});
