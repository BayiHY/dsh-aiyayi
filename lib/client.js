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
// - 朗读清洗强化（未发布）：**加粗**/__粗体__/~~删除线~~/无空格 `#标题`/列表 `- ` `1. `/
//   孤立反引号统一在 stripMarkdown 剥掉（显示不受影响），星号算术（2 * 3）不误伤；
//   普通朗读与分句流式两条路径共用同一道 stripMarkdown→cleanForSpeech。
// - 消息气泡重听喇叭（未发布 · 方案A）：注册官方槽 conversation.chat.assistant-actions，
//   每轮助手回复 turn 尾行一个 🔊，点一下朗读该条、播放中再点停止；播过登记
//   localStorage dsh-aiyayi-tts.played，播过的按钮高亮（详见下方"消息气泡重听"region）。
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

window.__ModuleLoader__?.load({
	id: "dsh-aiyayi",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;

		const NS = "aiyayi-tts";
		const STORE_KEY = "dsh-aiyayi-tts.enabled";
		const MAX_SPEAK_CHARS = 2000;
		// 1.19.0 edge-tts 桥：engine 开关切朗读后端。'edge' 走本地合成服务
		// （本机 edge_tts_server.py 桥，127.0.0.1:52123，微软晓晓
		// zh-CN-XiaoxiaoNeural）；默认（未设）= 'edge' 晓晓，仅显式选 'default' 才走 speechSynthesis 兜底。
		const ENGINE_KEY = "dsh-aiyayi-tts.engine";
		const DEFAULT_EDGE_TTS_ENDPOINT = "http://127.0.0.1:52123/tts";
		const ENDPOINT_KEY = "dsh-aiyayi-tts.endpoint";
		const EDGE_TTS_RATE = "+10%"; // 原 rate 1.1 的 edge-tts 口径近似

		//#region 开关状态
		function readEnabled() {
			try {
				// 默认开启：未设置(null)视为开，只有用户显式存 "0" 才是关（不覆盖已保存设置）。
				return localStorage.getItem(STORE_KEY) !== "0";
			} catch {
				return true;
			}
		}
		function writeEnabled(value) {
			try {
				localStorage.setItem(STORE_KEY, value ? "1" : "0");
			} catch {}
		}
		// 2026-12-26 干净重建：开关状态真源=localStorage 现读 readEnabled()，不做模块级
		// enabled 快照、不监听 storage 自动改开关——只有用户亲手点 #dsh-aiyayi-tts-toggle
		// 才写 STORE_KEY / 切按钮显示态（李浩："我手动关闭小喇叭朗读，但是过一会它又会自动打开"）。
		// 异常/桥失败/engine 切换/ensureTtsBridge/页面初始化一律不写这个 key，也不改按钮显示。

		/** 当前朗读引擎：默认 edge（晓晓）；只有显式选 'default' 才走系统兜底。 */
		function readEngine() {
			try {
				const v = localStorage.getItem(ENGINE_KEY);
				if (v === "default") return "default";
				if (v === "matcha") return "matcha";
				if (v === "melo") {
					// 2026-12-26 MELO-RENAME：引擎代号 melo→matcha 一次性迁移——旧值读时映射为
					// matcha 并回写落盘（try 包裹：无痕/只读环境写失败也不影响读取，下次再试）。
					try { localStorage.setItem(ENGINE_KEY, "matcha"); } catch {}
					return "matcha";
				}
				return "edge";
			} catch {
				return "edge";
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
		//#endregion

		//#region 文本清洗：把 markdown/URL 清成适合念出来的话
		/**
		 * 纯文本剥离 markdown 记号（不动标点与换行语义、中文零损伤），只留可念正文。
		 * 覆盖：``` 围栏（成对/未闭合整块去）、图片、链接 [文字](url) 只留文字、
		 * 裸 URL 念"链接"、行内代码与残留反引号、表格分隔行整行去/数据行去管道留单元格、
		 * 标题 #（含无空格的 #标题）、引用 >、加粗（**）、粗体（__）、删除线（~~）、
		 * 单星斜体、列表行首 `- ` / `* ` / `+ ` / `1. ` / `1) ` 记号。
		 * 星号算术不受影响："2 * 3"（星号后是空格起不了斜体对）、"2 ** 3"（只有一对
		 * ** 成不了 **粗** 对）、"3**4"（幂运算邻接运算数）都不动。
		 * 星号不出声（1.30.7）：代码片段内的 markdown 记号随反引号一起剥；
		 * 孤立不成对的 **（"`**` 放出、话**说、，** 两个、行首 ** 重点"）也剥——
		 * 左侧无运算数邻接的 ** 必是记号残留，不是乘号。
		 * @param raw - 原始 markdown 文本。
		 * @returns 剥完记号的纯文本（未做空白合并与截断）。
		 */
		function stripMarkdown(raw) {
			let text = String(raw ?? "");
			// 围栏代码块整块去掉
			text = text.replace(/```[\s\S]*?(?:```|$)/g, " ");
			// 图片 ![alt](url) 去掉
			text = text.replace(/!\[[^\]]*\]\([^)]*\)/g, " ");
			// 链接 [text](url) 只留文字
			text = text.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");
			// 裸 URL 只念"链接"
			text = text.replace(/https?:\/\/\S+/g, "链接");
			// 行内代码去反引号留内容；代码片段里的 markdown 记号不外漏（1.30.7：
			// `**` 这类字面双星在代码标记保护下躲过成对/单星规则，剥反引号后残留
			// 被逐字念成"星号星号"——按"星号不出声"原则在片段内先剥干净）
			text = text.replace(/`([^`]*)`/g, (_, inner) => inner.replace(/\*+/g, ""));
			// 表格：分隔行整行去掉，数据行去竖线留单元格文字
			text = text.split("\n").filter((line) => !/^\s*\|?[\s:|-]*-[\s:|-]*\|?\s*$/.test(line)).map((line) => line.replace(/\s*\|\s*/g, " ").trim()).join("\n");
			// 标题（#标题 无空格也算，行首 0-3 空格内）、引用
			text = text.replace(/^[ \t]{0,3}#{1,6}[ \t]*/gm, "");
			text = text.replace(/^\s{0,3}>\s?/gm, "");
			// 加粗/斜体/下划线粗体/删除线：只剥成对且边界合法的
			text = text.replace(/\*\*([^*]+)\*\*/g, "$1");
			// 单星斜体：前导用负向断言排除 ASCII 单词字符（同 __粗体__ 口径），
			// 中文/标点/括号后紧贴的 *斜体* 也能剥；星号后仍须非空白，2 * 3 不误伤。
			text = text.replace(/(?<!\w)\*([^*\s][^*]*)\*/g, "$1");
			// 孤立双星残留（1.30.7）：不成对的 ** 也可能整个存活到这一步（如代码片段
			// 放出的字面 `**`、中文邻接的"话**说"/"，** 两个"/行首"** 重点"），逐字
			// 念成"星号星号"。只剥"左侧不是运算数"的双星：前邻紧贴字母数字或星号
			// （3**4、a**b、2 *** 3、hello ** world 的运算邻接）不动；左侧是行首/
			// 空白/中文/中文标点时一律剥——幂运算必有左操作数，左侧干净则必是记号残留。
			text = text.replace(/(?<![A-Za-z0-9_*][ \t]*)\*\*/g, "");
			// __粗体__：两侧不贴 ASCII 单词字符（防误伤 snake_case 标识符）；
			// 中文不在 \w 里，"说__粗__话" 照剥
			text = text.replace(/(?<![\w])__([^_]+)__(?![\w])/g, "$1");
			text = text.replace(/~~([^~]+)~~/g, "$1");
			// 列表行首记号：- / * / + / 1. / 1) 去掉只留条目文字
			text = text.replace(/^[ \t]{0,3}(?:[-+*]|\d{1,3}[.)])[ \t]+/gm, "");
			// 残留的孤立反引号（不成对记号）去掉，别念"反引号"
			text = text.replace(/`/g, "");
			return text;
		}
		/** 朗读出口：剥 markdown + 合并空白 + 超长截断。两条朗读路径（整条/分句流式）共用。 */
		function cleanForSpeech(raw) {
			let text = stripMarkdown(raw);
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
		// 2026-12-24 补 matcha：本地TTS 走 8737 fetch+Audio 元素播放，同样不依赖
		// speechSynthesis（同 edge 口径）。此前漏加 → 本机 WebView（无 speechSynthesis）
		// 选本机TTS 时 ttsSupported()=false → 整条朗读订阅不挂（apply L2699 早退）+
		// 朗读按钮被置灰进哑窗口分支（点击弹"获取认证 URL 失败"）——李浩 10:52/10:57
		// 两症状（自动读无声、点喇叭报URL失败）同根于此，不是播放策略问题。
		const ttsSupported = () => hasWebSpeech || readEngine() === "edge" || readEngine() === "matcha";
		/** 晓晓桥懒拉起（2026-12-23，李浩"喇叭点开自动修复拉起朗读服务"）：照 vfEnsureAsr
		 * 模式——探 52123 桥 /health（桥带 ACAO:* 可读）→ 不通 no-cors POST 面板
		 * /api/tts/start（面板端点幂等实探，但响应无 ACAO 头故 fire-and-forget）→
		 * 轮询桥 /health ≤15s。只在晓晓引擎场景调（系统引擎 speechSynthesis 无服务依赖）。
		 * 返回 {ok, already, message}。 */
		async function ensureTtsBridge() {
			const ok = () => ({ ok: true, already: true, message: "" });
			// ① 快路径：桥已活（/health 带 Access-Control-Allow-Origin:*，跨源可读）
			try {
				const ctl = new AbortController();
				const tmr = setTimeout(() => ctl.abort(), 1500);
				const r = await fetch(readEndpoint().replace(/\/tts\/?$/, "") + "/health", {
					signal: ctl.signal, cache: "no-store",
				});
				clearTimeout(tmr);
				if (r.ok) return ok();
			} catch (_) { /* 不通走拉起 */ }
			// ② no-cors POST 面板「启动/修复」端点：请求必达（面板侧幂等+实探才报 ok），
			//    响应读不到就对了——结果统一由 ③ 轮询桥 /health 收口，不依赖响应体。
			const panelBase = (typeof VF_ASR_PANEL_ORIGIN === "string" && VF_ASR_PANEL_ORIGIN)
				|| ("http://127.0.0.1:" + ((window.location?.port === "3092") ? "3091" : "3093"));
			try {
				await fetch(panelBase + "/api/tts/start", {
					method: "POST", mode: "no-cors", cache: "no-store",
				});
			} catch (_) { /* 发送失败也交给 ③ 轮询下结论 */ }
			// ③ 轮询桥 /health 直到活（桥拉起约 2s，最多 15s）
			for (let i = 0; i < 15; i++) {
				await new Promise((res) => setTimeout(res, 1000));
				try {
					const r = await fetch(readEndpoint().replace(/\/tts\/?$/, "") + "/health", {
						cache: "no-store",
					});
					if (r.ok) return { ok: true, already: false, message: "晓晓服务已拉起" };
				} catch (_) { /* 继续等 */ }
			}
			return { ok: false, message: "晓晓服务拉起失败——请到娅伊面板「朗读测试」页点「启动/修复」" };
		}
		let cachedVoice;
		if (typeof window !== "undefined" && window.speechSynthesis?.addEventListener) {
			window.speechSynthesis.addEventListener("voiceschanged", () => {
				cachedVoice = undefined;
			});
		}
		/**
		 * 语音页防回环状态上报（8737）：把"本页是否在朗读"推给语音页，
		 * 语音页据此在朗读中时把 track.enabled=false 暂停采集，避免蓝牙耳机回录。
		 * 只上报不抛错：任何失败都静默吞掉，绝不影响 TTS 播放本身。
		 * speaking=true 只在"从空闲变活跃"时报一次，false 在"从活跃变空闲"时报一次，
		 * 由调用处的守卫变量保证，避免连续 speak/多句收口时反复闪烁。
		 */
		function reportTtsState(speaking) {
			try {
				fetch('http://127.0.0.1:8737/tts-state', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({ speaking, ts: Date.now(), src: 'tts' })
				}).catch(() => {});
			} catch { /* 上报失败不影响播放 */ }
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
		//#endregion

		//#region 流式分段朗读（系统 TTS 专用，仅 engine=default 时启用）
		// 目标：助手文字还在流式吐出时，凑够一句就念（句号/问号/叹号/换行等边界），
		// 句子直接预喂进浏览器 speechSynthesis 内部队列无缝衔接；控制条=暂停/继续+清空。
		// 不动 edge 分支、不动 durable 整条朗读。
		// 触发源：宿主在同一 eventSource 发 transient assistant/live-chunk，
		//   entry.type === 'transient'，event.type === 'assistant/live-chunk'，
		//   event.seq 是小数（单调增），data = { attemptId, turn, step, chunk }，
		//   chunk.type === 'text-delta' 的 chunk.text 才是增量文本（reasoning-delta 跳过）。
		// 防重：eventSource 重建/重连会 replay 已消费 chunk 前缀，按 attemptId 记
		//   maxSeq（live-chunk 的 seq 单调增），seq 不增的 replay 一律不补读。
		// 句间停顿修复（2026-11-26）：只在句号/问号/叹号/换行切句；逗号/顿号/分号不切，
		// 避免把一句话剁成多段、每段之间都冒出 Android Chrome 的 utterance 间隙（听感"顿"）。
		// 超长句才按长度兜底切开，避免超长 utterance。
		const STREAM_SENTENCE_MAX = 220;      // 超长兜底阈值（字数）
		// 句子边界：句号/问号/叹号/换行/全角破折号（2026-12-24 李浩令："——"切一下；
		// 收全角"—"单字符，"——"自然命中第一个；半角 -- 不收——会剁碎 wi-fi/负号，
		// 两字符前瞻边界方案记档为后续可选，不实施。逗号/顿号/分号不切照旧。
		const STREAM_PUNCT = /[。！？!?\n—]/;
		// 句首 strip 集合同步收"—"：破折号切点后下一句开头不念出"—"本身
		const SENTENCE_LEAD_STRIP = /^[，,、：:\s—]+/;

		/**
		 * 句列切分器（唯一事实源，2026-12-26 复读回退收敛时抽出）：STREAM_PUNCT 句界 +
		 * STREAM_SENTENCE_MAX 兜底 + 句首剥除，三条消费路径共用（enqueueEdgeSentence /
		 * replayWithLedger / enqueueMatchaSentence 复读回退分支）——切分规则只改这里，
		 * 账本/预取/播放端指纹永远同源。输入应为已清洗文本（cleanForSpeech 之后），
		 * 返回非空句数组。
		 */
		function splitSentencesForSpeech(cleanFull) {
			const sentences = [];
			let rest = cleanFull;
			while (rest.length) {
				let cutIdx = -1;
				for (let i = 0; i < rest.length; i++) {
					if (STREAM_PUNCT.test(rest[i])) { cutIdx = i + 1; break; }
					if (i + 1 >= STREAM_SENTENCE_MAX) { cutIdx = i + 1; break; }
				}
				if (cutIdx < 0) cutIdx = rest.length; // 无边界短尾：整段成句
				const sentence = rest.slice(0, cutIdx).replace(SENTENCE_LEAD_STRIP, "").trim();
				rest = rest.slice(cutIdx);
				if (sentence) sentences.push(sentence);
			}
			return sentences;
		}

		// 预喂模型（2026-11-26 二次修复）：不再等前一句 onend 才 speak 下一句——应用层
		// 逐句衔接在 Android Chrome 上每次 speak() 之间都有固有空拍。改为"句子凑成就
		// synth.speak() 投进浏览器内部 utterance 队列"，由浏览器自己无缝衔接，远快于
		// 应用层回调链。onend/onerror 退化为 in-flight 记账（控制条显示/清空用），
		// 不再是 speak 的触发器。句子未凑成不会喂（文字还没到，这是唯一天然窗口）。
		// 代价：进浏览器队列后无法单独撤回，"跳过当前句"已移除（见控制条）。
		const inFlight = new Set();         // 已喂进浏览器队列、尚未 onend/onerror 的 utterance
		let currentToken = 0;               // 每次 feed 递增，仅给 utterance 打标（记账用）
		let pausedByUser = false;
		let synthReportedActive = false;    // 语音页防回环上报守卫：已报过"朗读中"就不再逐句重报，防反复闪烁

		/** 自动朗读总闸：每次现读 localStorage 真源。关喇叭=暂停（冻结所有自动入口，
		 * 队列/账本原样保留，重开后补播），手动气泡朗读不走这个闸。 */
		function autoPlayAllowed() {
			return readEnabled();
		}
		/** 当前是否该走流式系统 TTS（开关开 + default 引擎 + 浏览器支持 Web Speech）。 */
		function streamActive() {
			return autoPlayAllowed() && readEngine() === "default" && hasWebSpeech;
		}
		/** 是否还有已喂进浏览器队列、未念完的句子（供控制条显示）。 */
		function streamBusy() {
			return inFlight.size > 0;
		}
		/** 一句播完/失败：只做 in-flight 记账，不再触发下一句 speak（下一句早就预喂进浏览器队列了）。 */
		function noteOneDone(utterance) {
			inFlight.delete(utterance);
			refreshControlBar();
			// 语音页防回环上报：系统 TTS 队列清空才算"不再朗读"（连续 speak 的中间态不报 false）
			if (!synthReportedActive) return;
			if (inFlight.size === 0 && !synthBusy()) {
				synthReportedActive = false;
				reportTtsState(false);
			}
		}
		/** 系统 TTS 当前是否在播/在途（语音页防回环上报用，含浏览器内部队列）。 */
		function synthBusy() {
			const synth = window.speechSynthesis;
			if (!synth) return inFlight.size > 0;
			return synth.speaking || synth.pending || inFlight.size > 0;
		}
		/**
		 * 把一句直接喂进浏览器 speechSynthesis 内部队列（预喂核心）。
		 * 不等前一句 onend——浏览器自己按顺序无缝衔接，消掉应用层衔接的空拍。
		 * Android Chrome 连续 speak 偶发"排队不播"：speak 后若 synth 既不 speaking 也不
		 * pending，用一次无副作用的 resume() 轻踢（resume 不清队列、不丢句），不 cancel。
		 */
		function feedUtterance(clean) {
			const synth = window.speechSynthesis;
			if (!synth || !clean) return;
			const utterance = new SpeechSynthesisUtterance(clean);
			const voice = pickVoice();
			if (voice) utterance.voice = voice;
			utterance.lang = voice?.lang || "zh-CN";
			utterance.rate = 1.1;
			utterance.onend = () => noteOneDone(utterance);
			utterance.onerror = () => noteOneDone(utterance);
			inFlight.add(utterance);
			synth.speak(utterance);
			// 语音页防回环上报：队列从空闲变活跃时报一次"朗读中"（守卫防重复上报）
			if (!synthReportedActive) {
				synthReportedActive = true;
				reportTtsState(true);
			}
			currentToken++;
			refreshControlBar();
			// 轻 kick：仅当 speak 之后引擎完全没进入 speaking/pending（疑似老坑"排队不播"），
			// resume() 不会清空已排队句子；延迟一拍让引擎先有机会自己进入状态。
			setTimeout(() => {
				if (!synth.speaking && !synth.pending && inFlight.has(utterance)) {
					try { synth.resume(); } catch {}
				}
			}, 250);
		}
		/** 句子凑成就预喂一句（唯一窗口=句子还没凑成时文字没到，不喂）。 */
		function enqueueSentence(text, attemptId) {
			const clean = cleanForSpeech(text);
			if (!clean) return false;
			feedUtterance(clean);
			return true;
		}

		// 每个 attempt 的流式累积状态：未成句的原文缓冲 + 围栏状态（各实例独立）。
		// key = attemptId；turn/step 仅用于给无 attemptId 的 durable 落定配对。
		const streamAttempts = new Map(); // attemptId -> { buffer, fenced, turn, step, flushed, attemptId }
		// 已消费 chunk 的 maxSeq 水位挂 window 共享：热换装后可能并存两个 client 实例、
		// 各自订阅同一 eventSource，共享水位让第二个实例的 chunk seq ≤ maxSeq 被挡掉，
		// 不会双读（同 1.20.1 edge dedupState 口径）。buffer/队列各实例独立，避免交错撕裂。
		const sharedStreamSeq = (() => {
			if (typeof window === "undefined") return new Map();
			return (window.__aiyayiTtsStreamSeq ??= new Map());
		})(); // attemptId -> maxSeq
		function attemptState(attemptId, turn, step) {
			let st = streamAttempts.get(attemptId);
			if (!st) {
				st = { attemptId, buffer: "", fenced: false, turn, step, flushed: false, fed: false };
				streamAttempts.set(attemptId, st);
			}
			return st;
		}
		/** 从 st.buffer 里切出完整句入队；force=true 时把残余尾巴也念掉（落定 flush）。 */
		function drainSentences(st, force) {
			let cut = 0;          // 已入队部分从这里之前移除
			let sentenceStart = 0;// 当前待切句的起点（围栏内的字符也推进它，避免围栏后边界丢失）
			for (let i = 0; i < st.buffer.length; i++) {
				const ch = st.buffer[i];
				if (ch === "`" && st.buffer.slice(i, i + 3) === "```") {
					st.fenced = !st.fenced; // ``` 切换围栏；行内单反引号忽略
					if (st.fenced) sentenceStart = i + 3; // 进围栏：丢弃围栏前残留的空白/半句
					else sentenceStart = i + 3;           // 出围栏：从围栏后重新起句
					i += 2;
					continue;
				}
				if (st.fenced) {
					sentenceStart = i + 1; // 围栏内容不读，但也别让它撑长后面的句子
					continue;
				}
				const seg = st.buffer.slice(sentenceStart, i + 1);
				let isBoundary = STREAM_PUNCT.test(ch);
				if (!isBoundary && seg.length >= STREAM_SENTENCE_MAX) isBoundary = true; // 超长兜底（逗号不再切）
				if (isBoundary) {
				const sentence = seg.replace(SENTENCE_LEAD_STRIP, "").trim();
					sentenceStart = i + 1;
					if (sentence) { if (enqueueSentence(sentence, st.attemptId)) st.fed = true; cut = i + 1; }
				}
			}
			if (cut > 0) st.buffer = st.buffer.slice(cut);
			if (force && st.buffer.trim()) {
				const tail = st.buffer.replace(SENTENCE_LEAD_STRIP, "").trim();
				st.buffer = "";
				if (tail && enqueueSentence(tail, st.attemptId)) st.fed = true;
			}
		}
		/** 收到一个 text-delta：累积、按句切开、入队；重放前缀只缓冲不补读。 */
		function onStreamDelta(attemptId, turn, step, seq, text) {
			if (!streamActive() || typeof text !== "string" || !text) return;
			const st = attemptState(attemptId, turn, step);
			const lastSeq = sharedStreamSeq.get(attemptId) ?? -Infinity;
			if (typeof seq === "number") {
				if (seq <= lastSeq) return; // 重连 replay / 第二实例：不补读、不双读
				sharedStreamSeq.set(attemptId, seq);
			}
			// 围栏内的 delta 也要累积（为了跟踪 ``` 切换），但 drainSentences 会跳过。
			st.buffer += text;
			drainSentences(st, false);
		}
		/** 落定时把残余尾巴 flush 进队列（interrupted/abandoned/committed 都调）。 */
		function flushAttempt(attemptId) {
			const st = streamAttempts.get(attemptId);
			if (!st) return;
			drainSentences(st, true);
			st.buffer = "";
		}
		/** 按 turn/step 找最近一个未 flush 的 attempt（durable committed 无 attemptId 时用）。 */
		function findAttemptByTurn(turn, step) {
			let found;
			for (const [id, st] of streamAttempts) {
				if (st.turn === turn && st.step === step && (st.buffer || !st.flushed)) found = id;
			}
			return found;
		}
		/** 从 durable assistant/message 提取纯文本（含 interrupted 的安全前缀）。 */
		function durableMessageText(event) {
			if (event?.type !== "assistant/message" || event.surfaceOp !== "append") return undefined;
			const content = event.data?.message?.content;
			if (typeof content === "string") return content;
			if (!Array.isArray(content)) return undefined;
			return content.filter((b) => (b?.type === "text" || b?.kind === "text") && typeof b.text === "string").map((b) => b.text).join("");
		}
		/** 订阅一个会话的流式 live-chunk（与 durable 订阅并行，互不干扰）。 */
		const streamWiredSessions = new WeakSet();
		function wireStreamSession(sessionId, eventSource) {
			if (streamWiredSessions.has(eventSource)) return;
			streamWiredSessions.add(eventSource);
			// 初次接线：把当前窗口里 live-chunk 的最高 seq 记为水位，历史 chunk 不念
			// （baseline 重建时的 replay 同样靠共享 maxSeq 水位挡掉）。
			for (const entry of eventSource.getSnapshot().entries) {
				if (entry?.type === "transient" && entry.event?.type === "assistant/live-chunk") {
					const d = entry.event.data ?? {};
					if (d.attemptId && typeof entry.event.seq === "number") {
						const lastSeq = sharedStreamSeq.get(d.attemptId) ?? -Infinity;
						if (entry.event.seq > lastSeq) sharedStreamSeq.set(d.attemptId, entry.event.seq);
					}
				}
			}
			eventSource.subscribe(() => {
				if (!streamActive()) return;
				const change = eventSource.getSnapshot().change;
				if (!change) return;
				// 全量扫 snapshot.entries：settle-assistant 的 change.entries 不含 durable entry，
				// 而 append 的 live-chunk 同时在 change.entries；全量+seq 水位最稳。
				const entries = eventSource.getSnapshot().entries;
				for (const entry of entries) {
					const ev = entry?.event;
					if (!ev) continue;
					// live-chunk：只认 text-delta（settle 后同 attempt 的 transient 已被移除，无需在此处理）
					if (entry.type === "transient" && ev.type === "assistant/live-chunk") {
						const d = ev.data ?? {};
						if (d.chunk?.type === "text-delta" && d.attemptId) {
							onStreamDelta(d.attemptId, d.turn, d.step, ev.seq, d.chunk.text);
						}
					}
				}
				// durable 落定：committed 的 assistant/message（无 attemptId），flush 尾巴
				if (change.kind === "append") {
					for (const entry of change.entries ?? []) {
						const ev = entry?.event;
						const text = durableMessageText(ev);
						if (text === undefined) continue;
						const id = findAttemptByTurn(ev.data?.turn, ev.data?.step);
						if (id) {
							flushAttempt(id);
							streamAttempts.get(id).flushed = true;
						}
						// 播过登记：该 turn 的 attempt 真喂过句子（含刚 flush 的尾巴）才登记
						markPlayedIfRead(streamAttempts, ev.data?.turn, ev.data?.step, ev.data?.message?.id);
					}
				}
				// settle-assistant：change 自带 attemptId，直接收尾（abandoned/interrupted 的尾巴）
				// transient 已被移除、durable 落定无 attemptId，所以不能靠 entry 循环匹配。
				if (change.kind === "settle-assistant" && change.attemptId) {
					flushAttempt(change.attemptId);
					const st = streamAttempts.get(change.attemptId);
					if (st) st.flushed = true;
				}
			});
		}

		//#region edge 分句骨架（1.21.0）：复制系统 TTS 那套结构，消费端换成 edge 播放队列
		// 切分规则（STREAM_PUNCT / STREAM_SENTENCE_MAX）与 cleanForSpeech 共用同一份，
		// 避免两份规则漂移；attempt 状态、window 水位、订阅各自独立（互不干扰、系统 TTS 一行不改）。
		const edgeAttempts = new Map(); // attemptId -> { buffer, fenced, turn, step, flushed, attemptId }
		const sharedEdgeStreamSeq = (() => {
			if (typeof window === "undefined") return new Map();
			return (window.__aiyayiTtsEdgeStreamSeq ??= new Map());
		})(); // attemptId -> maxSeq（独立水位，系统 TTS 用 __aiyayiTtsStreamSeq）
		function edgeAttemptState(attemptId, turn, step) {
			let st = edgeAttempts.get(attemptId);
			if (!st) {
				st = { attemptId, buffer: "", fenced: false, turn, step, flushed: false, fed: false };
				edgeAttempts.set(attemptId, st);
			}
			return st;
		}
		/** 同文本短时间去重（保住 edge 既有 2s 去重口径，防热换装双实例重复喂） */
		function edgeDedupText(text) {
			const last = dedupState();
			const now = Date.now();
			if (text === last.edgeSentenceText && now - last.edgeSentenceAt < 2000) {
				// 1.30.9 诊断：dedup 吞句不是无声的——留一行指纹，熄屏漏账排查直接看 console
				console.info("[tts] dedup skip:", edgeFingerprint(text).slice(0, 8), JSON.stringify(text.slice(0, 24)));
				return true;
			}
			last.edgeSentenceText = text;
			last.edgeSentenceAt = now;
			return false;
		}
		/** edge/matcha 共用分句消费端（2026-12-23）：cleanForSpeech 后按当前引擎分派到
		 * 各自播放队列（带去重）。返回是否真的喂了（去重跳过时同文本 2s 内刚被读过，也算读过）。 */
		function edgeEnqueueSentence(text) {
			const clean = cleanForSpeech(text);
			if (!clean) return false;
			if (edgeDedupText(clean)) return true;
			if (readEngine() === "matcha") { enqueueMatchaSentence(clean); return true; }
			enqueueEdgeSentence(clean);
			return true;
		}
		/** 从 st.buffer 切完整句喂 edge；与系统 TTS drainSentences 同规则。 */
		function edgeDrainSentences(st, force) {
			let cut = 0, sentenceStart = 0;
			for (let i = 0; i < st.buffer.length; i++) {
				const ch = st.buffer[i];
				if (ch === "`" && st.buffer.slice(i, i + 3) === "```") {
					st.fenced = !st.fenced;
					sentenceStart = i + 3;
					i += 2;
					continue;
				}
				if (st.fenced) { sentenceStart = i + 1; continue; }
				const seg = st.buffer.slice(sentenceStart, i + 1);
				let isBoundary = STREAM_PUNCT.test(ch);
				if (!isBoundary && seg.length >= STREAM_SENTENCE_MAX) isBoundary = true;
				if (isBoundary) {
				const sentence = seg.replace(SENTENCE_LEAD_STRIP, "").trim();
					sentenceStart = i + 1;
					if (sentence) { if (edgeEnqueueSentence(sentence)) st.fed = true; cut = i + 1; }
				}
			}
			if (cut > 0) st.buffer = st.buffer.slice(cut);
			if (force && st.buffer.trim()) {
				const tail = st.buffer.replace(SENTENCE_LEAD_STRIP, "").trim();
				st.buffer = "";
				if (tail && edgeEnqueueSentence(tail)) st.fed = true;
			}
		}
		function edgeOnDelta(attemptId, turn, step, seq, text) {
			if (typeof text !== "string" || !text) return;
			const st = edgeAttemptState(attemptId, turn, step);
			const lastSeq = sharedEdgeStreamSeq.get(attemptId) ?? -Infinity;
			if (typeof seq === "number") {
				if (seq <= lastSeq) return;
				sharedEdgeStreamSeq.set(attemptId, seq);
			}
			st.buffer += text;
			edgeDrainSentences(st, false);
		}
		function edgeFlushAttempt(attemptId) {
			const st = edgeAttempts.get(attemptId);
			if (!st) return;
			edgeDrainSentences(st, true);
			st.buffer = "";
		}
		// 1.30.9 保底兜网：流落定收口统一走这里，无 attempt 记录（如熄屏期 delta 全丢、
		// edgeAttemptState 没建过档）但当前引擎=edge 时，也把已有攒句缓冲全部强制刷出，
		// 保证"流结束→残句必刷"闭环。有档时行为与 edgeFlushAttempt 完全一致。
		function edgeFlushAttemptSafe(attemptId) {
			const st = edgeAttempts.get(attemptId);
			if (!st) {
				if (readEngine() === "edge" && edgeAttempts.size === 0) {
					console.info("[aiyayi-tts] 流落定但无攒句档（熄屏期 delta 可能全丢），attemptId:", attemptId);
				}
				return;
			}
			edgeFlushAttempt(attemptId);
		}
		function edgeFindAttemptByTurn(turn, step) {
			let found;
			for (const [id, st] of edgeAttempts) {
				if (st.turn === turn && st.step === step && (st.buffer || !st.flushed)) found = id;
			}
			return found;
		}
		const edgeWiredSessions = new WeakSet();
		function edgeWireStreamSession(sessionId, eventSource) {
			if (edgeWiredSessions.has(eventSource)) return;
			edgeWiredSessions.add(eventSource);
			for (const entry of eventSource.getSnapshot().entries) {
				if (entry?.type === "transient" && entry.event?.type === "assistant/live-chunk") {
					const d = entry.event.data ?? {};
					if (d.attemptId && typeof entry.event.seq === "number") {
						const lastSeq = sharedEdgeStreamSeq.get(d.attemptId) ?? -Infinity;
						if (entry.event.seq > lastSeq) sharedEdgeStreamSeq.set(d.attemptId, entry.event.seq);
					}
				}
			}
			eventSource.subscribe(() => {
				// 2026-12-23：matcha（本地TTS 分段流式）共用这套分句骨架，只换消费端（enqueueMatchaSentence）
				if ((readEngine() !== "edge" && readEngine() !== "matcha") || !autoPlayAllowed()) return;
				const change = eventSource.getSnapshot().change;
				if (!change) return;
				const entries = eventSource.getSnapshot().entries;
				for (const entry of entries) {
					const ev = entry?.event;
					if (!ev) continue;
					if (entry.type === "transient" && ev.type === "assistant/live-chunk") {
						const d = ev.data ?? {};
						if (d.chunk?.type === "text-delta" && d.attemptId) {
							edgeOnDelta(d.attemptId, d.turn, d.step, ev.seq, d.chunk.text);
						}
					}
				}
				// durable committed 落定：整条兜底句不重复播——只把残余尾巴 flush，
				// 并将该 attempt 标记 flushed，避免 durable 整条播再念一遍（durable 播已关）。
				if (change.kind === "append") {
					for (const entry of change.entries ?? []) {
						const text = durableMessageText(entry?.event);
						if (text === undefined) continue;
						const id = edgeFindAttemptByTurn(entry.event.data?.turn, entry.event.data?.step);
						// 1.30.9：落定收口统一走 Safe 版——无档也能出诊断行；有档强制刷残句
						if (id) { edgeFlushAttemptSafe(id); edgeAttempts.get(id).flushed = true; }
						// 播过登记：该 turn 的 attempt 真喂过句子（含刚 flush 的尾巴）才登记
						markPlayedIfRead(edgeAttempts, entry.event.data?.turn, entry.event.data?.step, entry.event.data?.message?.id);
					}
				}
				if (change.kind === "settle-assistant" && change.attemptId) {
					edgeFlushAttemptSafe(change.attemptId); // 1.30.9：settle 收口同样走 Safe 版
					const st = edgeAttempts.get(change.attemptId);
					if (st) st.flushed = true;
				}
			});
		}
		//#endregion

		//#region 控制条：两引擎通用（edge=暂停/继续+跳过+清空；default=暂停/继续+清空）
		// 系统 TTS 句子进浏览器内部队列无法单独撤回，故它仍只有暂停/继续+清空（行为不变）。
		// edge 队列/音频全在应用层，三项操作都做得到。按钮按引擎能力显示，避免错位。
		function ensureControlBar() {
			if (typeof document === "undefined" || !document.body || document.getElementById("dsh-aiyayi-tts-controls")) return;
			const bar = document.createElement("div");
			bar.id = "dsh-aiyayi-tts-controls";
			Object.assign(bar.style, {
				position: "fixed", right: "12px", bottom: `${128 + BUTTON_SIZE + 6}px`,
				display: "none", gap: "4px", zIndex: "59", userSelect: "none",
			});
			const mk = (label, title, onClick) => {
				const b = document.createElement("button");
				b.type = "button";
				b.textContent = label;
				b.title = title;
				Object.assign(b.style, {
					width: "28px", height: "28px", borderRadius: "50%",
					border: "1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.4))",
					background: "var(--dsw-alias-bg-base, #fff)",
					color: "var(--dsw-alias-label-secondary, #666)",
					fontSize: "13px", lineHeight: "1", cursor: "pointer", padding: "0",
					display: "flex", alignItems: "center", justifyContent: "center",
				});
				b.addEventListener("click", onClick);
				bar.appendChild(b);
				return b;
			};
			bar._pauseBtn = mk("⏸", "暂停/继续朗读", () => {
				if (readEngine() === "edge") { edgeTogglePause(); return; }
				if (readEngine() === "matcha") { matchaTogglePause(); return; }
				const synth = window.speechSynthesis;
				if (!synth) return;
				if (pausedByUser) {
					pausedByUser = false;
					synth.resume(); // synth 级，连内部队列里排队的句子一起继续
				} else {
					pausedByUser = true;
					synth.pause();  // synth 级暂停，不清空队列
				}
				refreshControlBar();
			});
			// 跳过：edge 与 matcha 都有（应用层队列可单独撤回；系统 TTS 进浏览器内部队列不行）
			bar._skipBtn = mk("⏭", "跳过当前句（晓晓/本地TTS）", () => {
				if (readEngine() === "matcha") { matchaSkipCurrent(); return; }
				edgeSkipCurrent();
			});
			mk("🗑", "清空朗读队列", () => {
				if (readEngine() === "edge") { clearEdgePlayback(); refreshControlBar(); return; }
				if (readEngine() === "matcha") { clearMatchaPlayback(); refreshControlBar(); return; }
				window.speechSynthesis?.cancel(); // cancel 会清掉浏览器队列里全部句子并触发各自 onend/onerror
				inFlight.clear();
				// 语音页防回环上报：用户主动清空=立即报"不再朗读"（守卫归零，异步 onend 不再重复报）
				if (synthReportedActive) {
					synthReportedActive = false;
					reportTtsState(false);
				}
				currentToken++;
				refreshControlBar();
			});
			document.body.appendChild(bar);
			syncCompanionPos(); // 拖拽后重建控制条时跟随按钮位置
			// edge 播放链路（pump/prefetch/哨兵）未逐处调 refresh，用轻量轮询兜底：
			// 每 400ms 幂等刷一次显示状态，确保 edge 起播/凑句时按钮能及时冒出。
			// 只碰显示，不碰播放/哨兵/预取/按序任何逻辑。
			setInterval(() => refreshControlBar(), 400);
		}
		/**
		* 朗读链路是否在播/有在途（控制条显示与重听按钮"在播则停止"共用）。
		* 口径与控制条原逻辑逐字一致：edge = 在播 audio/待播队列/预取 Map/正在流式
		* 凑句的 attempt 任一非空；default = 已喂进浏览器队列未念完的句子。
		* @returns 有内容在播或排队为 true。
		*/
		function ttsBusy() {
			if (readEngine() === "edge") {
				if (edgeAudio || edgeQueue.length > 0 || edgePrefetch.size > 0) return true;
				for (const st of edgeAttempts.values()) {
					if (st.buffer && st.buffer.trim()) return true;
				}
				return false;
			}
			if (readEngine() === "matcha") {
				// 本地TTS 分段流式：同 edge 口径（在播音频/待播队列/预取槽；分句缓冲共用 edgeAttempts）
				if (matchaAudio || matchaQueue.length > 0 || matchaPrefetch.size > 0) return true;
				for (const st of edgeAttempts.values()) {
					if (st.buffer && st.buffer.trim()) return true;
				}
				return false;
			}
			return streamBusy();
		}
		function refreshControlBar() {
			if (typeof document === "undefined") return;
			const bar = document.getElementById("dsh-aiyayi-tts-controls");
			if (!bar) return;
			const eng = readEngine();
			const isEdge = eng === "edge";
			// 显示条件：开关开 + 当前引擎有在播/排队内容（不再锁死 default）
			// edge/matcha 完整口径：在播 audio / 待播队列 / 预取 Map 任一非空即显示。
			const busy = ttsBusy();
			bar.style.display = autoPlayAllowed() && busy ? "flex" : "none";
			if (bar._pauseBtn) bar._pauseBtn.textContent = (eng === "default" ? pausedByUser : (isEdge ? edgePausedByUser : matchaPausedByUser)) ? "▶" : "⏸";
			// 按钮按引擎能力显示：edge/matcha 三项，default 两项
			if (bar._skipBtn) bar._skipBtn.style.display = (isEdge || eng === "matcha") ? "flex" : "none";
		}
		//#endregion

		//#region edge-tts 桥（1.19.0）：朗读文本交给本地合成服务，音频用 <audio> 播
		let edgeAudio;
		function stopEdgeAudio() {
			if (edgeAudio) {
				try {
					edgeAudio.pause();
				} catch {}
				edgeAudio = undefined;
			}
			// 语音页防回环上报：在播音频被直接掐断（换句/起播前）——没有待播队列时即"不再朗读"
			if (edgeReportedActive && edgeQueue.length === 0) {
				edgeReportedActive = false;
				reportTtsState(false);
			}
		}
		// 同文本去重防御（1.20.1）：热换装后页面可能短暂并存两个客户端实例，各自订阅
		// 一份事件流，同一条消息会各触发一次朗读（2026-11-26 实测双读）。两份实例是
		// 互相独立的模块闭包，模块级变量彼此看不见，所以去重标记挂 window 上（页面内
		// 所有实例共享）：同文本 2 秒内只读一遍。检查放在入口、stopEdgeAudio 之前，
		// 被跳过时不打断正在播的音频；不同文本不受影响。
		function dedupState() {
			if (typeof window === "undefined") return {};
			return (window.__aiyayiTtsLastSpoken ??= {});
		}

		// ---- 分句流式播放（1.21.0）：edge 播放队列 + 并行滑动预取窗口 N=2 ----
		// 系统 TTS 靠浏览器队列衔接；edge 拿得到 mp3，能真正预取。句子一入队就把队首
		// N 句的桥 URL 并行发出、各自下载缓存；播放严格按入队顺序从 map 取，先下完的
		// 绝不许抢播。解决"下一句合成比上一句朗读慢"导致的句间延迟。
		// 早前迭代预取藏在内层 pump 里、被 in-flight 早退挡住形同虚设——1.21.0 移出。
		// 预取窗口保持 2（不因上游抖动降 1）：叠音根因在收口孤儿（edgeFinishOne 已修），
		// 重试风暴根因在重试无上限（已封顶）+冷却（见下）——预取不是这两个病的病灶。
		const EDGE_PREFETCH_N = 2;     // 并行预取窗口（求稳从2起步，不上3：走微软逆向接口）
		// 每句重试上限（2026-12-05：注释一直写"重试一次"，代码却无封顶——死窗期间同句
		// 每 ≈16.5s 撞一次桥无限循环。现在真"重试一次"：封顶后放弃该句推进下一句）。
		const EDGE_SENTENCE_MAX_RETRIES = 1;
		// 上游冷却（2026-12-05）：连续放弃达标 = 微软上游在抖（实测 500 连发
		// ConnectionClosedBeforeAudio），进冷却暂停重试，别拿我们的队列刷屏刷桥。
		const EDGE_UPSTREAM_FAIL_THRESHOLD = 3;
		const EDGE_UPSTREAM_FAIL_COOLDOWN_MS = 60000;
		const edgeQueue = [];          // 待播 FIFO：[{ text, key, retries? }]，key 单调分配、不用文本（文本可能重复）
		const edgePrefetch = new Map(); // key -> { audio, text, failed }，并行预取槽
		let edgeNextKey = 0;           // 句子序号分配器（clear 后不复用，避免撞在途回调）
		let edgePlaySeq = 0;           // 播放代次=当前句 token；切引擎/清空/推进时递增，作废在途回调
		let edgeReportedActive = false; // 语音页防回环上报守卫：已报过"朗读中"就不再逐句重报，防反复闪烁
		let edgeSentinelTimer = null;  // 当前句 onended 兜底哨兵
		let edgeCurrentText = "";      // 当前句文本（暂停继续时重 arm 哨兵用）
		let edgePausedByUser = false;  // edge 专用暂停标志（与系统 TTS 的 pausedByUser 分开，防切引擎错位）
		let edgeUpstreamFails = 0;     // 连续放弃计数（冷却判据）
		let edgeCooldownUntil = 0;     // 冷却截止时刻（0=不在冷却）
		let edgeCooldownTimer = null;  // 冷却结束的恢复闹钟
		// 重试等待闸（2026-12-05 乱序修复）：重试句在 1.5s backoff 期间不在队里，pump 是空的，
		// 流式新句会抢跑开播、到点重试句回插队首反而落在它后面=首句错位到中间（13:0x 桥日志
		// 实锤：S1 两次 500 期间 S2/S3 顺序 200）。置闸=backoff 期间 pump 一律不开播，预取照常
		// （句子入队仍先 maintainEdgePrefetch，等待窗不损失加载时间），重试句回队首时撤闸再播。
		let edgeRetryHold = false;
		let edgeCurrentItem = null;    // 当前句的队列项（起播超时/失败统一走 edgeFailOne 时要它的 retries 计数）
		let edgePlayBeginAt = 0;       // 当前句起播流程开始时刻（起播预算计时用）
		// ---- 1.30.8 病根一：后台冷页面信任门（trustGate）----
		// 实测（12-10 13:24/13:29）：引擎重启页面重载=冷页面，Chromium autoplay 信任未建立，
		// 切后台后新消息 play() 被拦且 NotAllowedError 被静默吞（句子无声蒸发）；回前台播一条
		// 热身即恢复。修复：任何一条音频在前台成功起播即置信任标记；冷页面在后台时不发起
		// play（句子留队首），NotAllowedError 捕获时回退信任标记并把该句退回队首。
		let ttsForegroundPlayed = false;
		/** 手势解锁链（2026-12-24 李浩真机：豁免行在源码层坐实仍无声，点喇叭=手势内
		 * play() 就出声 → 自动播放策略运行时仍在拦无手势 play）。主泵 play() 被拒
		 * （NotAllowedError）时：toast 提示"点一下屏幕恢复自动朗读"+挂一次性
		 * pointerdown 监听——用户随手一点（手势内）重试队首，成功起播即建立
		 * autoplay 信任，此后自动朗读全通。WebView autoplay 标准解锁法，真机无害。 */
		let gestureUnlockArmed = false;
		function armGestureUnlock() {
			if (gestureUnlockArmed || typeof document === "undefined") return;
			gestureUnlockArmed = true;
			try { flashToast("🔇 自动朗读被系统拦了——点一下屏幕任意处恢复"); } catch {}
			const unlock = () => {
				document.removeEventListener("pointerdown", unlock, true);
				document.removeEventListener("click", unlock, true);
				gestureUnlockArmed = false;
				ttsForegroundPlayed = true; // 手势内预解锁信任门（真信任仍以 play() 兑现为准）
				// 两泵各补一次 pump：matcha/edge 谁在用就走谁；队列空也无害
				try { maintainMatchaPrefetch(); } catch {}
				pumpMatchaQueue();
				pumpEdgeQueue();
			};
			document.addEventListener("pointerdown", unlock, true);
			document.addEventListener("click", unlock, true); // 兜底（老 WebView 无 pointerdown）
		}
		// 起播预算：上游慢时（实测 ttfb 可到 14s+，2026-12-05 16:23 回归实锤）音频在"缓冲"不算
		// "播放"——旧哨兵把缓冲当播放时间，估时到点就推进，整句从未出声即被跳过（静默蒸发，
		// 无 onerror 无感叹号无重试）。预算内等它出声，耗尽仍零进度按失败走重试链（可被账本补读）。
		const EDGE_START_BUDGET_MS = 20000;

		// ---- 句指纹 / 音频缓存 / 播放账本（2026-12-05，只服务朗读补句一个目的）----
		/** 句指纹：规范化文本+音色语速参数一起哈希（换音色不串声）。双 djb2=64bit，200 句规模碰撞可忽略。 */
		function edgeFingerprint(text) {
			const norm = String(text ?? "").replace(/\s+/g, "");
			const voice = "Xiaoxiao"; // 当前唯一音色代号；将来多音色时读真实音色参数
			const seedStr = voice + "|" + EDGE_TTS_RATE + "|" + norm;
			let h1 = 5381, h2 = 52711;
			for (let i = 0; i < seedStr.length; i++) {
				const c = seedStr.charCodeAt(i);
				h1 = ((h1 << 5) + h1 + c) >>> 0;
				h2 = ((h2 << 5) + h2 + c) >>> 0;
			}
			return h1.toString(36) + "." + h2.toString(36);
		}
		// 音频缓存（李浩 2026-12-05 规格）：指纹→blob URL。内存 Map=会话级（页面刷新即清；
		// 引擎重启页面不刷新时缓存仍在但音频数据在页面本地、与引擎状态无关，语义自洽）。
		// 回填只挂重播预取路径（自动朗读流式句不双请求），LRU 上限 200 条。
		const EDGE_CACHE_MAX = 200;
		const edgeAudioCache = new Map(); // fpr -> { url, bytes, at }
		function edgeCacheGet(fpr) {
			const hit = edgeAudioCache.get(fpr);
			if (hit) { hit.at = Date.now(); } // LRU 触摸
			return hit;
		}
		function edgeCachePut(fpr, url, bytes) {
			if (edgeAudioCache.has(fpr)) edgeAudioCache.delete(fpr);
			edgeAudioCache.set(fpr, { url, bytes, at: Date.now() });
			while (edgeAudioCache.size > EDGE_CACHE_MAX) {
				const oldest = [...edgeAudioCache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
				if (!oldest) break;
				try { URL.revokeObjectURL(oldest[1].url); } catch {}
				edgeAudioCache.delete(oldest[0]);
			}
		}
		/** 重播预取专用：把整句音频拉全存缓存（重播是重复听场景，缓存收益全在这；返回 blob URL 或 null）。 */
		async function edgeFetchToCache(text) {
			const fpr = edgeFingerprint(text);
			const hit = edgeCacheGet(fpr);
			if (hit) return hit.url;
			try {
				const r = await fetch(edgeUrl(text));
				if (!r.ok) return null;
				const blob = await r.blob();
				if (!blob.size) return null;
				const url = URL.createObjectURL(blob);
				edgeCachePut(fpr, url, blob.size);
				return url;
			} catch { return null; }
		}
		// 播放账本：最近一次"重播"的逐句成败（{ fpr, text, ok }）。只服务补句对账：
		// 重播开始时清空+激活；句成功 ok=true；封顶放弃/起播超时保持 ok=false；
		// 手动清空（clearEdgePlayback）=用户主动停，账本作废——不算漏、下次整条照旧。
		// 自动朗读不记账（无补句语义）。账本里存在 ok=false 时，下次重播只补漏句。
		let edgeLedger = [];
		let edgeLedgerActive = false;
		function startPlaybackLedger() { edgeLedger = []; edgeLedgerActive = true; }
		function dropPlaybackLedger() { edgeLedger = []; edgeLedgerActive = false; }
		// ---- 1.30.8 病根二：熄屏期未播句子账本（ttsPendingLedger）----
		// 实测（12-10 11:49/13:36）：熄屏持续下 WebView JS 冻结，攒句刷出链死、回前台队列
		// 丢失不补读。修复：句子入队时同步入账（已收到文本但未成功起播），成功起播即销账；
		// visibilitychange 回前台时把账上句子按序压回队首补播。账本有界 50 条，防冻结长积压
		// 爆内存。记账只在入队/起播两个同步点做，不依赖 timer（冻结期 timer 全不可靠）。
		const TTS_PENDING_LEDGER_MAX = 50;
		let ttsPendingLedger = []; // [{ text, fpr, at }]，按序
		function ttsLedgerAdd(text) {
			const fpr = edgeFingerprint(text);
			if (ttsPendingLedger.some((r) => r.fpr === fpr)) return; // 同句不重复入账
			ttsPendingLedger.push({ text, fpr, at: Date.now() });
			while (ttsPendingLedger.length > TTS_PENDING_LEDGER_MAX) ttsPendingLedger.shift(); // 丢最旧
		}
		function ttsLedgerSettle(text) {
			const fpr = edgeFingerprint(text);
			ttsPendingLedger = ttsPendingLedger.filter((r) => r.fpr !== fpr);
		}
		function ttsLedgerRequeue() {
			if (!ttsPendingLedger.length) return 0;
			// 2026-12-23：matcha 与 edge 共用熄屏账本，回队列按当前引擎选（塞错队列=句子永不播出）
			const matcha = readEngine() === "matcha";
			const queue = matcha ? matchaQueue : edgeQueue;
			const rows = ttsPendingLedger.slice(); // 按序压回队首（保持账面顺序）
			ttsPendingLedger = [];
			let added = 0;
			for (const row of rows) {
				// 队列里已在的（按指纹）不重复压回
				if (queue.some((it) => edgeFingerprint(it.text) === row.fpr)) continue;
				queue.unshift({ text: row.text, key: matcha ? matchaNextKey++ : edgeNextKey++ });
				added++;
			}
			// unshift 逐条压会把顺序倒置（后压的在前），把刚加的 added 条取出反转后放回队首
			if (added > 0) {
				const heads = queue.splice(0, added).reverse();
				queue.unshift(...heads);
			}
			return added;
		}
		// 回前台补偿：hidden→visible 时把账上积压句压回队首再正常 pump。
		if (typeof document !== "undefined") {
			document.addEventListener("visibilitychange", () => {
				if (document.visibilityState !== "visible") return;
				// 2026-12-26 止声：关态不补播积压句（队列/账本原样保留，开开关时再恢复）
				if (!autoPlayAllowed()) return;
				// 2026-12-23 常驻残留兜底：冻结期 setTimeout 不跑可能留故障红态，回前台无条件清
				const ttsNode = document.getElementById("dsh-aiyayi-tts-toggle");
				if (ttsNode && edgeFaultTimer) { clearTimeout(edgeFaultTimer); edgeFaultTimer = null; ttsNode.style.color = ""; refreshButton(ttsNode); }
				if (readEngine() === "edge") {
					const n = ttsLedgerRequeue();
					if (n > 0) console.info("[aiyayi-tts] 回前台补偿重放:", n, "条积压句");
					// 即使 n=0（积压句已在队列里等信任门放行），也要补一次 pump：回前台即起播
					if (n > 0 || edgeQueue.length > 0) {
						maintainEdgePrefetch();
						pumpEdgeQueue();
					}
				} else if (readEngine() === "matcha") {
					// 本地TTS 同款回前台补偿（熄屏冻结期攒句回放，2026-12-23）
					const n = ttsLedgerRequeue();
					if (n > 0) console.info("[aiyayi-tts] 回前台补偿重放(matcha):", n, "条积压句");
					if (n > 0 || matchaQueue.length > 0) {
						maintainMatchaPrefetch();
						pumpMatchaQueue();
					}
				}
			});
		}
		function ledgerMark(fpr, text, ok) {
			if (!edgeLedgerActive) return;
			const row = edgeLedger.find((r) => !r.done && r.fpr === fpr && r.text === text);
			if (row) { row.ok = ok; row.done = true; }
		}

		function edgeUrl(text) {
			return `${readEndpoint()}?text=${encodeURIComponent(text)}&rate=${encodeURIComponent(EDGE_TTS_RATE)}`;
		}
		/** 预取一句：建 <audio> 设 src + preload=auto，让它边下边缓存，不播放。 */
		function prefetchEdge(text) {
			if (!text) return null;
			const audio = new Audio(edgeUrl(text));
			audio.preload = "auto";
			const slot = { audio, text, failed: false };
			// 预取失败只标记、不红闪（不能影响正在播的句）；轮到它时重建走正常重试链
			audio.addEventListener("error", () => { slot.failed = true; });
			// 主动触发加载（多数浏览器设 src+preload 即开始；load() 确保启动）
			try { audio.load(); } catch {}
			return slot;
		}
		/**
		 * 维护并行预取窗口：队首 N 句若没建过预取就各建一个（并行发出桥请求）。
		 * 句子一入队就调用——这是修掉旧版"预取被 in-flight 早退挡住"的关键触发点。
		 * 严格按序由 pumpEdgeQueue 保证（只取队首 key），这里提前下载不会抢播。
		 */
		function maintainEdgePrefetch() {
			if (!autoPlayAllowed()) return; // 关喇叭=暂停：不新发桥合成请求
			if (readEngine() !== "edge") return;
			for (let i = 0; i < Math.min(EDGE_PREFETCH_N, edgeQueue.length); i++) {
				const item = edgeQueue[i];
				if (!edgePrefetch.has(item.key)) edgePrefetch.set(item.key, prefetchEdge(item.text));
			}
		}
		function clearEdgeSentinel() {
			if (edgeSentinelTimer !== null) {
				clearTimeout(edgeSentinelTimer);
				edgeSentinelTimer = null;
			}
		}
		/**
		 * onended 兜底哨兵：Android Chrome 的 <audio>.onended 基本不触发（21:17/21:34 坐实），
		 * 推进全靠它——所以估值必须贴近真实朗读时长，太长就"念完空等"=句间顿。
		 * 1.21.0：李浩要求把空等全去掉——真实 duration 到点即推进（0 余量）；
		 * 拿不到（Infinity）兜底也去掉 1200 基础富余、直接用估算时长，下限 200ms。
		 * 风险已知悉：duration 误差/末尾静音可能切太急咬尾，真咬尾再加回 100~200ms。
		 * onended 先到仍 token 作废哨兵（不动）。
		 */
		function armEdgeSentinel(token, audio, text) {
			clearEdgeSentinel();
			const dur = audio.duration;
			const speakMs = (typeof dur === "number" && isFinite(dur) && dur > 0) ? dur * 1000 : text.length * 200;
			const started = () => (audio.currentTime || 0) > 0 || audio.ended; // 真出声过才算播
			let sounding = false; // 是否已按"出声"口径正式起表
			const tick = () => {
				edgeSentinelTimer = null;
				if (token !== edgePlaySeq) return;      // 已推进/切引擎作废
				if (!started()) {
					// 还没出声：缓冲不算播放时间。预算内低频续望（500ms），耗尽按失败处理。
					if (Date.now() - edgePlayBeginAt < EDGE_START_BUDGET_MS) { edgeSentinelTimer = setTimeout(tick, 500); return; }
					edgeFailOne(token, "起播超时（桥无音频/52123 不可达）"); // 起播超时=本句失败（进闸+重试链+账本记漏），绝不静默跳句
					return;
				}
				if (!sounding) { sounding = true; edgeSentinelTimer = setTimeout(tick, Math.min(60000, Math.max(200, speakMs))); return; } // 出声那一刻才按真实时长起表
				edgeFinishOne(token); // 出声后到点推进（真实时长 0 余量口径不变；onended 先到则 token 已作废）
			};
			edgeSentinelTimer = setTimeout(tick, 500); // 先当起播守望，出声才转正式推进表
		}
		/** 本句统一收口（onended / 哨兵共用）：token 对不上说明已推进过，杜绝重复播。 */
		function edgeFinishOne(token) {
			if (token !== edgePlaySeq) return;
			edgePlaySeq++;            // 作废本句的另一个回调（onended 或哨兵后到的那个）
			clearEdgeSentinel();
			if (edgeAudio) {
				try {
					edgeAudio.onended = null;
					edgeAudio.onerror = null;
					// 叠音修复（2026-12-05）：哨兵先于真实播完触发时，旧 audio 还在自然播——
					// 只摘句柄会把它变成无引用孤儿继续出声，下一句起播即两声重叠。
					// 收口必须显式 pause（onended 真到过时 pause 是无害幂等）。
					edgeAudio.pause();
				} catch {}
			}
			edgeAudio = undefined;
			// 语音页防回环上报：整句收口（onended/哨兵/跳过/失败共路）——队列真正空才报"不再朗读"，
			// 连续多句时中间不报 false 防反复闪烁（下一句 pump 起播时守卫已复位可再报 true）
			if (edgeReportedActive && edgeQueue.length === 0) {
				edgeReportedActive = false;
				reportTtsState(false);
			}
			pumpEdgeQueue();
		}
		/** 清掉全部预取与当前音频，递增代次让在途 onended/onerror/哨兵/旧预取失效。 */
		function clearEdgePlayback(keepQueue = false) {
			edgePlaySeq++;
			edgePausedByUser = false;
			edgeCurrentText = "";
			clearEdgeSentinel();
			if (!keepQueue) {
				edgeQueue.length = 0;
				edgeRetryHold = false; // 清空=全新开始：重试等待闸一并撤（否则队列清空后 pump 永久卡死）
				ttsPendingLedger = []; // 手动清空=用户主动停：补播账本一并作废（1.30.8）
				dropPlaybackLedger(); // 手动清空=用户主动停：账本作废，不算漏（下次重播整条照旧）
			}
			// keepQueue=true（关喇叭暂停）：只停当前音频+清预取定时器、递增代次作废旧回调，
			// 未播队列与 ttsPendingLedger 原样保留；开喇叭时自然恢复补播（12-23 FIFO 纪律）。
			// 手动清空/切引擎/停止 = 一次全新的开始：放弃计数与冷却一并归零。
			edgeUpstreamFails = 0;
			edgeCooldownUntil = 0;
			if (edgeCooldownTimer !== null) { clearTimeout(edgeCooldownTimer); edgeCooldownTimer = null; }
			// 引擎切走/清空后，在途预取即便下载完也绝不回填：全清 + 递增代次双保险
			for (const slot of edgePrefetch.values()) {
				try { slot.audio.pause(); slot.audio.src = ""; } catch {}
			}
			edgePrefetch.clear();
			stopEdgeAudio();
			// 语音页防回环上报：清空/切引擎/停止=确定不再朗读（守卫归零，后续在途回调不再重复报）
			if (edgeReportedActive) {
				edgeReportedActive = false;
				reportTtsState(false);
			}
		}
		/** 本句失败统一收口（onerror 与起播超时共用）：红闪+带因提示+上闸+重试一次/封顶放弃。 */
		function edgeFailOne(token, reason) {
			if (token !== edgePlaySeq) return;
			edgePlaySeq++;                     // 作废本句其它回调与哨兵
			clearEdgeSentinel();
			if (edgeAudio) {
				try {
					edgeAudio.onended = null;
					edgeAudio.onerror = null;
					edgeAudio.pause(); // 失败收口同叠音修复口径：迟到音频压成孤儿，不许突然出声
				} catch {}
			}
			edgeAudio = undefined;
			// 语音页防回环上报：本句失败收口——队列真正空（含重试闸期间的待重试句）才报"不再朗读"，
			// 否则 1.5s 后重试句回队首继续播，中间不该闪 false
			if (edgeReportedActive && edgeQueue.length === 0) {
				edgeReportedActive = false;
				reportTtsState(false);
			}
			// 故障：红闪 + 带因提示（不静默、不关喇叭）+ 重试链（真"重试一次"，2026-12-05 封顶）。
			flashEdgeFault();
			reportTtsFault("晓晓朗读失败", reason || "桥返回错误或超时", "桥启动/修复");
			edgeRetryHold = true;            // 上闸：backoff 期间后句不许抢跑（乱序修复）
			const item = edgeCurrentItem;
			const retries = item?.retries ?? 0;
			if (retries >= EDGE_SENTENCE_MAX_RETRIES) {
				// 封顶：放弃本句推进下一句；连续放弃达标进上游冷却。
				edgeUpstreamFails++;
				edgeRetryHold = false; // 放弃=没有待回归的重试句了，撤闸放行后续（否则闸永久卡死队列）
				// 放弃不是无声蒸发：账本记漏账，重播对账时按原文位置补读。
				ledgerMark(edgeFingerprint(item?.text ?? ""), item?.text ?? "", false);
				console.warn("[aiyayi-tts] 句子放弃（已记账，重播可补）:", String(item?.text ?? "").slice(0, 40));
				if (edgeUpstreamFails >= EDGE_UPSTREAM_FAIL_THRESHOLD && Date.now() >= edgeCooldownUntil) {
					edgeCooldownUntil = Date.now() + EDGE_UPSTREAM_FAIL_COOLDOWN_MS; // 上游冷却：暂停重试，恢复闹钟到点再 pump
					console.warn("[aiyayi-tts] 上游连续失败", edgeUpstreamFails, "次，冷却", EDGE_UPSTREAM_FAIL_COOLDOWN_MS / 1000, "s（语音服务不稳，暂停重试）");
					if (edgeCooldownTimer !== null) clearTimeout(edgeCooldownTimer);
					edgeCooldownTimer = setTimeout(() => {
						edgeCooldownTimer = null;
						edgeUpstreamFails = 0;   // 冷却结束重新计数，恢复期成功即归零
						if (autoPlayAllowed()) pumpEdgeQueue(); // 关态不自动恢复，开开关再补播
					}, EDGE_UPSTREAM_FAIL_COOLDOWN_MS);
				}
				pumpEdgeQueue();
				return;
			}
			setTimeout(() => {
				if (token + 1 !== edgePlaySeq || readEngine() !== "edge") { if (token + 1 === edgePlaySeq) edgeRetryHold = false; return; } // 期间已被切引擎/清空：撤闸别悬挂
				if (!autoPlayAllowed()) return; // 关态暂停：重试句仍留在队列，开开关再补播
				// 重试句用新 key 放回队首（不复用旧 key，避免撞已作废的预取槽），
				// retries+1 计入封顶；放回时清冷却状态让这句立刻可试（clearEdgePlayback 才重置）。
				edgeRetryHold = false;           // 撤闸：重试句回到队首，恢复按序开播
				edgeQueue.unshift({ text: item.text, key: edgeNextKey++, retries: retries + 1 });
				ttsLedgerAdd(item.text);         // 1.30.8：重试回队=未成功起播，重新入账（成功起播销账）
				maintainEdgePrefetch();
				pumpEdgeQueue();
			}, 1500);
		}
		/** 严格按入队顺序播放队首；命中预取槽则直切已下载好的音频（无缝），不抢播。 */
		function pumpEdgeQueue() {
			if (!autoPlayAllowed()) return;                  // 关喇叭=暂停：未播句留在队列/账本，开时补播
			if (edgeAudio || edgeQueue.length === 0) return; // 正在播或队列空
			if (readEngine() !== "edge") return;             // 引擎已切走，别串音
			if (Date.now() < edgeCooldownUntil) return;      // 上游冷却中：暂停重试，恢复闹钟到点再 pump
			if (edgeRetryHold) return;                       // 重试等待闸：backoff 期间不开播（预取照常），防流式新句抢跑乱序
			// 1.30.8 信任门：冷页面（前台从未成功起播过）且当前在后台——不发起 play，
			// 句子留在队首，回前台时 visibilitychange 补偿链会接着播。
			if (document.hidden && !ttsForegroundPlayed) return;
			const item = edgeQueue.shift();
			const text = item.text;
			edgeCurrentItem = item;
			edgePlayBeginAt = Date.now();   // 起播预算计时起点（出声才转正式播放表）
			let audio;
			// 只认队首自己的 key：别的句即便先下完也不取（严格按序，不抢播）
			const slot = edgePrefetch.get(item.key);
			if (slot && !slot.failed) {
				audio = slot.audio;
			} else if (edgeAudioCache.get(edgeFingerprint(text))) {
				// 缓存命中：零网络直切 blob URL（重播补句场景全部走这条）
				audio = new Audio(edgeAudioCache.get(edgeFingerprint(text)).url);
			} else {
				if (slot) { try { slot.audio.src = ""; } catch {} } // 预取失败：重建走正常重试链
				audio = new Audio(edgeUrl(text));
				// HTTP 404/500 等合成失败由 audio.error 事件带出 MediaError.code，转成可读原因
				audio.addEventListener("error", () => {
					if (token === edgePlaySeq) edgeFailOne(token, ttsBridgeErrorReason(audio.error));
				}, { once: true });
			}
			edgePrefetch.delete(item.key);
			// 取出队首后，把窗口补满到 N 句（下一批并行预取）
			maintainEdgePrefetch();
			edgeAudio = audio;
			edgeCurrentText = text;
			edgePausedByUser = false; // 新句从非暂停态起（排队句不受上次暂停影响）
			// 语音页防回环上报：audio 真正开播时报一次"朗读中"（守卫防逐句重复上报）
			audio.addEventListener("playing", () => {
				if (!edgeReportedActive) {
					edgeReportedActive = true;
					reportTtsState(true);
				}
			}, { once: true });
			const token = edgePlaySeq;
			armEdgeSentinel(token, audio, text); // onended 不来时兜底推进（duration 优先，小余量）
			// 起播瞬间 duration 可能还是 Infinity（chunked 流）；拿到真实时长后重设哨兵，
			// 覆盖收紧的字数兜底值。仅当这句仍在播时才重设，播完/切走的旧 audio 不回填。
			audio.addEventListener("loadedmetadata", () => {
				if (token === edgePlaySeq && edgeAudio === audio) armEdgeSentinel(token, audio, text);
			}, { once: true });
			audio.onerror = () => {
				if (token !== edgePlaySeq) return; // 已被哨兵/onended 推进或切引擎作废
				edgeFailOne(token, ttsBridgeErrorReason(audio.error)); // 统一失败收口：红闪+带因+上闸+重试/封顶+账本
			};
			audio.onended = () => edgeFinishOne(token); // 正常收口；与哨兵用 token 去重，不重读
			audio.play().then(() => {
				ttsForegroundPlayed = true;       // 1.30.8：前台成功起播即建立 autoplay 信任
				// 语音页防回环上报：play() 兑现=播放已启动（与 "playing" 事件互为兜底，守卫防重复报）
				if (!edgeReportedActive) {
					edgeReportedActive = true;
					reportTtsState(true);
				}
				ttsLedgerSettle(text);            // 成功起播即销账
				ledgerMark(edgeFingerprint(text), text, true);
			}).catch((err) => {
				if (err?.name === "NotAllowedError") {
					// 1.30.8：不再纯静默——后台信任失败回退，句子退回队首等回前台补播
					console.warn("[aiyayi-tts] 后台 play 被自动播放策略拦截，句子退回队首待回前台补播");
					ttsForegroundPlayed = false;
					// 作废本次起播的回调/哨兵，退回队首后再试 pump（回前台前信任门仍会拦）
					edgePlaySeq++;
					clearEdgeSentinel();
					edgeAudio = undefined;
					edgeQueue.unshift({ text, key: edgeNextKey++ });
					maintainEdgePrefetch();
					armGestureUnlock(); // 手势解锁链：toast 提示+一次性点按重试（2026-12-24）
					return;
				}
				if (token === edgePlaySeq) { edgePlaySeq++; clearEdgeSentinel(); }
				if (edgeAudio === audio) edgeAudio = undefined;
				flashEdgeFault();
				reportTtsFault("晓晓播放失败", err && err.message ? err.message : String(err), "桥启动/修复");
			});
		}
		/** edge 分句消费端：一句文本入播放队列（自动朗读总闸在流式订阅处，手动复读经此放行）。 */
		function enqueueEdgeSentence(text) {
			if (readEngine() !== "edge" || !text) return;
			// 1.30.9 入账口（单点）：所有入口（live-chunk 攒句 / speak 整条兜底）都汇到
			// 这里，且这里在切句前入账——切句器只丢"空清洗"的结果，实文永不漏账。
			ttsLedgerAdd(String(text ?? ""));
			// 整条兜底路径切分修复（2026-12-05）：流式路径一句一来本来就是完整句；重播聚合
			// 走的整条兜底以前整段一刀入队，长尾巴靠哨兵估时推进——多句尾巴超出首句估时，
			// 未播完就被咔掉（12:2x 重播截断在"昨晚"的实锤根因）。现在按流式同一套规则
			// （STREAM_PUNCT / STREAM_SENTENCE_MAX）先把整条切成完整句再入队，短尾不足一句
			// 也成句——文本零丢失，推进全走逐句真实时长。
			for (const sentence of splitSentencesForSpeech(String(text ?? ""))) {
				edgeQueue.push({ text: sentence, key: edgeNextKey++ });
				ttsLedgerAdd(sentence);
			}
			// 关键：先入队+立即触发并行预取（不受 in-flight 早退阻挡），再尝试开播。
			maintainEdgePrefetch();
			pumpEdgeQueue();
		}

		// ---- edge 控制条操作（两引擎通用控制条调用；仅当前引擎=edge 时生效）----
		/** 暂停/继续：暂停当前 <audio> 并撤哨兵；继续时按剩余时长重 arm，排队句不动。 */
		function edgeTogglePause() {
			if (readEngine() !== "edge" || !edgeAudio) return; // 无在播句时控制条本就隐藏
			if (!edgePausedByUser) {
				edgePausedByUser = true;
				clearEdgeSentinel();          // 暂停期间别让哨兵误推进
				try { edgeAudio.pause(); } catch {}
			} else {
				edgePausedByUser = false;
				// 按剩余时长重新 arm（真实 duration - 已播 currentTime，0 余量口径不变）
				const remaining = Math.max(0, (edgeAudio.duration || 0) - (edgeAudio.currentTime || 0));
				const token = edgePlaySeq;
				if (remaining > 0) {
					clearEdgeSentinel();
					edgeSentinelTimer = setTimeout(() => {
						edgeSentinelTimer = null;
						edgeFinishOne(token);
					}, Math.min(60000, Math.max(200, remaining * 1000)));
				} else {
					armEdgeSentinel(token, edgeAudio, edgeCurrentText);
				}
				edgeAudio.play().catch(() => {});
			}
			refreshControlBar();
		}
		/** 跳过当前句：作废当前句回调+哨兵，停音频，推进队首下一句；当前句不从预取回填。 */
		function edgeSkipCurrent() {
			if (!autoPlayAllowed()) return; // 关态不动播放队列
			if (readEngine() !== "edge") return;
			edgePlaySeq++;                // 作废当前句 onended/哨兵/onerror
			clearEdgeSentinel();
			if (edgeAudio) {
				try { edgeAudio.onended = null; edgeAudio.onerror = null; edgeAudio.pause(); edgeAudio.src = ""; } catch {}
			}
			edgeAudio = undefined;
			edgeCurrentText = "";
			edgePausedByUser = false;
			pumpEdgeQueue();              // 严格按序取下一句（预取 Map 里那句按 key 命中）
			refreshControlBar();
		}
		// 流式播放（1.20.1）：src 直接指向桥 URL，不再 fetch 攒整段 blob。桥端逐块
		// flush（无 Content-Length）时 <audio> 边下边播，长句开口延迟从「随句长线性涨」
		// 降为固定 TTFB（实测 ~1.5s）；旧版攒齐后返回（带 Content-Length）的桥同样
		// 兼容（行为同旧）。<audio> 跨源播放不需要 CORS。原来的「合成前/播放前各掐
		// 一次」合并为入口一次：没有 fetch await 了，掐断到 play() 之间是同步的。
		async function speakViaEdge(cleanText, isRetry = false) {
			const last = dedupState();
			const now = Date.now();
			if (!isRetry && cleanText === last.lastSpokenText && now - last.lastSpokenAt < 2000) {
				console.log("[aiyayi-tts] 同文本 2 秒内重复触发，跳过朗读");
				return;
			}
			last.lastSpokenText = cleanText;
			last.lastSpokenAt = now;
			stopEdgeAudio();
			const audio = new Audio(`${readEndpoint()}?text=${encodeURIComponent(cleanText)}&rate=${encodeURIComponent(EDGE_TTS_RATE)}`);
			edgeAudio = audio;
			// HTTP 层/解码层错误走 audio 的 error 事件，在这里转成 Promise 拒绝，接回
			// speak() 里既有的「红闪 ⚠ + 1.5s 重试一次」故障链。
			await new Promise((resolve, reject) => {
				audio.onerror = () => {
					if (edgeAudio === audio) edgeAudio = undefined;
					reject(new Error("edge-tts audio error"));
				};
				audio.addEventListener("playing", resolve, { once: true });
				// 被新消息掐掉或自然播完也算本轮结束（pause 在自然播完时同样触发）
				audio.addEventListener("pause", resolve, { once: true });
				// play() 本身的拒绝里只有自动播放策略拦截不算桥故障（旧版同款静默吞掉）；
				// 其余 play() 失败会有 error 事件随行，交给上面的 onerror 接故障链。
				audio.play().catch((err) => {
					// 自动播放策略拦截 = 旧版同款静默吞掉，不算桥故障；其余 play() 拒绝
					// 兜底当故障诊断（多数情况 onerror 会先到，reject 幂等）。
					if (err?.name === "NotAllowedError") resolve();
					else reject(err);
				});
			});
		}
		/** edge 桥故障提示：开关红色一瞬（服务不在/合成失败给个看得见的信号，不弹窗不打扰）。
		 * 2026-12-23 修常驻残留（李浩实测"短开短关感叹号一直挂那"）：熄屏/WebView 冻结时
		 * setTimeout 不跑，故障标记追加后无人清→常驻。修法=①不再向图标追加 ⚠ 字符（红色
		 * 闪烁保留，从根上消掉常驻形态）；②timer 句柄防抖（连发重置计时）；③回前台兜底清。
		 * 任何 refreshButton/toggle 动作重写 label 也不含故障标记，天然收敛。 */
		let edgeFaultTimer = null;
		function flashEdgeFault() {
			if (typeof document === "undefined") return;
			const node = document.getElementById("dsh-aiyayi-tts-toggle");
			if (!node) return;
			if (edgeFaultTimer) { clearTimeout(edgeFaultTimer); edgeFaultTimer = null; }
			node.style.color = "#e5484d";
			edgeFaultTimer = setTimeout(() => {
				edgeFaultTimer = null;
				node.style.color = "";
				refreshButton(node);
			}, 2500);
		}
		//#endregion

		/** 页面内短提示（2026-12-23 本地TTS 下载进度用，可见不悬停）。 */
		let _toastTimer = null;
		function flashToast(msg) {
			if (typeof document === "undefined") return;
			let el = document.getElementById("aiyayi-tts-toast");
			if (!el) {
				el = document.createElement("div");
				el.id = "aiyayi-tts-toast";
				el.style.cssText = "position:fixed;right:12px;bottom:190px;background:rgba(20,24,32,.92);" +
					"color:#dde3ea;padding:8px 14px;border-radius:8px;font-size:12px;z-index:99;" +
					"max-width:280px;pointer-events:none;";
				document.body.appendChild(el);
			}
			el.textContent = msg;
			el.style.opacity = "1";
			if (_toastTimer) clearTimeout(_toastTimer);
			_toastTimer = setTimeout(() => { el.style.opacity = "0"; }, 5000);
		}
		/** 播放异常统一带因提示（规则4）：可见 toast + 红闪；只提示原因与修复指路，绝不关喇叭。 */
		function reportTtsFault(title, reason, fix) {
			try { flashToast("⚠ " + title + "：" + String(reason || "未知原因").slice(0, 120) + "（修复：" + (fix || "检查 TTS 服务") + "）"); } catch {}
			console.warn("[aiyayi-tts] " + title + "：" + String(reason || "") + "；修复：" + (fix || "检查 TTS 服务"));
		}
		/** <audio>.error 的 MediaError.code → 可读原因（含 404/500/解码失败/NoAudioReceived 口径）。 */
		function ttsBridgeErrorReason(err) {
			const code = err?.code;
			if (code === 1) return "音频加载被中止（桥中断）";
			if (code === 2) return "桥网络错误（52123 不可达或 404/500）";
			if (code === 3) return "音频解码失败（NoAudioReceived 或桥返回非音频）";
			if (code === 4) return "音频格式不支持（桥返回非 mp3）";
			return err?.message || "桥返回错误";
		}

		//#region 本地TTS 分段流式（2026-12-23 李浩令「本地tts参考晓晓实现流式朗读效果」）
		// 架构与晓晓链同款：分句入队 → 并行预取 → 严格按序播放（token 代次+哨兵兜底+
		// 重试/冷却+熄屏账本）。差别只在合成源：edge=<audio src> 直指桥 URL 流式下载；
		// matcha=POST 8737 /tts/synthesize 拿整段 wav blob（RTF>1 无法边合成边播，见 LOG）。
		// 首声优化：首句按逗号级软标点细切（≤24 字片段先合成先播），其余句照常句界切。
		// 复用件：cleanForSpeech / edgeFingerprint / ttsLedger* / edgeLedger / flashEdgeFault /
		// ttsForegroundPlayed / reportTtsState——与 edge 读写同一份（两引擎同一时刻只有一个活跃）。
		const MATCHA_TTS_URL = "http://127.0.0.1:8737/tts/synthesize";
		const MATCHA_PREFETCH_N = 2;        // 并行预取窗口（8737 合成串行锁内排队，到达序=完成序）
		const MATCHA_SENTENCE_MAX_RETRIES = 1;
		const MATCHA_SEGMENT_MAX = 30;        // matcha 段长上限（字）：全段细切稳态化——RTF>1 下合成欠账
		                                    // ∝段长，30 字段欠 0.4~0.8s 均匀（听感=正常句读停顿），大段欠 1.5~3.5s（干涩卡死感）
		const MATCHA_SOFT_MIN = 4;            // 软边界最短段：软边界切出段不足 4 字不认（防"好的，"碎段），继续攒到硬边界
		const MATCHA_PUNCT_SOFT = /[，,、；;：:]/; // 首句软边界（逗号级）
		// 细切引擎开关（2026-12-24 分句修法 A，李浩拍板）：细切是为 matcha RTF>1 的欠账均化
		// 设计的；服务端引擎切 zh-en matcha（RTF≈0.07）后细切失去意义，反而把长句每逗号
		// 一刀剁碎。判据=服务端真实引擎名（/tts/ready 回包 engine 字段：zh-en 时值为
		// "matcha"，baker/melo 同名透传），客户端三态菜单不感知服务端引擎，不能拿
		// readEngine() 判。/tts/ready 不可达时保守回 true（旧行为，宁细勿粗）。
		function matchaFineSplitActive() {
			try { return localStorage.getItem("dsh-aiyayi-tts.serverEngine") !== "matcha"; }
			catch { return true; }
		}
		/** 记录服务端真实 TTS 引擎名（切本地TTS 时由 /tts/ready 回包写入）。 */
		function matchaRememberServerEngine(engine) {
			// 合法集与服务端 TTS_ENGINE 白名单对齐（voicepipe/asr_server.py：matcha/baker/melo 三值）。
			// melo（vits-melo）是服务端现役可回切引擎（盘上模型在，切回=改 VF_TTS_ENGINE），
			// 不是 melo→matcha 改名残留——不收它则服务端切回 melo 时 serverEngine
			// 永远记不上（细切开关不落位、入口 ensure 链永不触发）。
			// （2026-12-26 修：旧判据 "matcha"||"baker"||"matcha" 重复 matcha、漏 melo。）
			if (engine === "matcha" || engine === "baker" || engine === "melo") {
				try { localStorage.setItem("dsh-aiyayi-tts.serverEngine", engine); } catch {}
			}
		}

		/** matcha 刷新恢复链（2026-12-24 对齐晓晓）：晓晓开开关有 ensureTtsBridge 懒拉起，
		 * 本地TTS 此前整条恢复链无就绪探测——刷新后 8737 没起/模型在载时首句合成直接
		 * 失败→重试→冷却，整段会话静音（李浩 12-24 真机：选本机TTS刷新不自动朗读，
		 * 晓晓刷新正常）。这里补齐：engine=matcha 且开关开（apply 恢复）或合成失败
		 * （pump 兜底）时，探 /tts/ready（顺带记 serverEngine，修细切开关刷新失忆）
		 * → 没活经面板 /api/asr/start 拉起 → 就绪后补一次 pump 放行积压句。 */
		let matchaEnsuring = false;
		/** matcha 恢复链 UI 探针（2026-12-24 李浩定"把判据做进UI"）：每步状态走 flashToast
		 * 几秒即逝，链断在哪步一眼可见——探服务→拉起→就绪→恢复朗读。 */
		let matchaProbeTimer = null;
		function matchaProbe(msg) {
			try { flashToast("♪ " + msg); } catch {}
			console.info("[aiyayi-tts] matcha恢复: " + msg);
		}
		async function matchaEnsureReady(trigger) {
			if (matchaEnsuring) return;
			matchaEnsuring = true;
			try {
				// ① 探 /tts/ready：活=顺带记引擎名；没活=走面板拉起链再探
				let engine = null;
				matchaProbe("探服务…");
				try {
					const ctl = new AbortController();
					const tmr = setTimeout(() => ctl.abort(), 1500);
					const r = await fetch("http://127.0.0.1:8737/tts/ready", { signal: ctl.signal, cache: "no-store" });
					clearTimeout(tmr);
					if (r.ok) engine = (await r.json().catch(() => ({}))).engine ?? null;
				} catch (e) { /* 没活，走拉起 */ }
				if (engine == null) {
					matchaProbe("服务未活，拉起中…");
					const ensured = await vfEnsureAsr((t) => matchaProbe(t));
					if (!ensured.ok) {
						matchaProbe("拉起失败：" + (ensured.message || "").slice(0, 60));
						return; // 拉不起：维持失败语义，下次失败再触发
					}
					try {
						const ctl = new AbortController();
						const tmr = setTimeout(() => ctl.abort(), 3000);
						const r = await fetch("http://127.0.0.1:8737/tts/ready", { signal: ctl.signal, cache: "no-store" });
						clearTimeout(tmr);
						if (r.ok) engine = (await r.json().catch(() => ({}))).engine ?? null;
					} catch (e) { /* 引擎名拿不到就沿用旧判据 */ }
				}
				if (engine) matchaRememberServerEngine(engine); // 顺带修细切开关的刷新失忆
				matchaProbe("服务就绪（engine=" + (engine || "?") + "）");
				// 恢复朗读验证（2026-12-24 回归②）：刷新后队列空、matchaEnsureReady 白跑——
				// 无从知道"链到底通不通"。就绪后播一句静音短句探真出声链（autoplay 豁免
				// 已在壳里坐实，若 play() 仍被拒=真机另有病，探针会让它显形）。
				if (readEngine() === "matcha") {
					try {
						// 合成探针句只验"服务可达"，不进 Audio——2026-12-24 10:09 李浩真机
						// 回归：静音探针（volume=0 播"。"）跟主泵无声时间强相关。Android
						// WebView 有 volume=0 元素播放后影响后续音频路由的个案（老内核
						// bug 家族），主泵第一句进来时扬声器已被打静——头号嫌疑自证成立，
						// 探针降级为纯合成验证（wav 字节>0 即"链通"），不再 new Audio。
						const probe = await matchaFetchToCache("。");
						if (probe && probe.size > 0) {
							matchaProbe("出声链通（合成探针 " + probe.size + "B，未起播不发声）");
						} else {
							matchaProbe("出声链断：合成探针失败");
						}
					} catch (e) { /* 探针失败不阻塞主链 */ }
				}
				if (readEngine() === "matcha" && matchaQueue.length > 0) {
					maintainMatchaPrefetch();
					pumpMatchaQueue(); // 放行拉起期间积压的句子
				}
			} finally {
				matchaEnsuring = false;
			}
		}
		const MATCHA_START_BUDGET_MS = 30000;   // 起播预算（合成 2~8s + 拿到音频才起播，预算放宽）
		const MATCHA_UPSTREAM_FAIL_THRESHOLD = 3;
		const MATCHA_UPSTREAM_FAIL_COOLDOWN_MS = 60000;
		const MATCHA_CACHE_MAX = 200;
		const matchaQueue = [];            // 待播 FIFO：[{ text, key, retries? }]
		const matchaPrefetch = new Map();  // key -> { promise }（resolve=blob 或 null=失败）
		const matchaAudioCache = new Map(); // fpr -> { blob, at }（重播/补句场景收益，LRU）
		let matchaNextKey = 0;
		let matchaPlaySeq = 0;             // 播放代次：推进/清空/切引擎递增，作废在途回调
		let matchaSentinelTimer = null;
		let matchaCurrentItem = null;
		let matchaCurrentText = "";
		let matchaPausedByUser = false;
		let matchaAudio = null;
		let matchaReportedActive = false;  // 语音页防回环上报守卫（同 edgeReportedActive 口径）
		let matchaRetryHold = false;
		let matchaUpstreamFails = 0;
		let matchaCooldownUntil = 0;
		let matchaCooldownTimer = null;
		let matchaPlayBeginAt = 0;

		function matchaCacheGet(fpr) {
			const hit = matchaAudioCache.get(fpr);
			if (hit) hit.at = Date.now();
			return hit || null;
		}
		function matchaCachePut(fpr, blob) {
			if (matchaAudioCache.has(fpr)) matchaAudioCache.delete(fpr);
			matchaAudioCache.set(fpr, { blob, at: Date.now() });
			while (matchaAudioCache.size > MATCHA_CACHE_MAX) {
				const oldest = [...matchaAudioCache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
				if (!oldest) break;
				matchaAudioCache.delete(oldest[0]);
			}
		}
		const matchaInflight = new Map(); // fpr -> Promise<blob|null>（在途去重：并发同句只发一次 POST）
		/** 请求一段音频：缓存命中零网络；未命中 POST 合成。并发同句共享同一在途 promise
		 * （2026-12-27 复读提速：replayWithLedger 3 路 worker 与 maintainMatchaPrefetch
		 * 会对队首同句各发一路，8737 串行锁下重复请求把首句起播顶到队尾——去重后
		 * pump 与 worker 共享首个请求，首声=首句合成时长）。失败返回 null 不缓存
		 * （在途位结算即放，下次重试照常）。缓存键=edgeFingerprint 纯文本指纹（规范化文本+音色语速常量，
		 * 无时序/代次因子）：重播/重试/pump 全部经本函数入口=先查缓存再上网络，同文本不重复合成
		 * （除非历次请求都没拿到结果就断——由 60s 合成预算兜住）。 */
		function matchaFetchToCache(text) {
			const fpr = edgeFingerprint(text);
			const hit = matchaCacheGet(fpr);
			if (hit) return Promise.resolve(hit.blob);
			const going = matchaInflight.get(fpr);
			if (going) return going;
			const promise = (async () => {
				try {
					// 合成预算 60s（2026-12-27，原 20s）：这个 abort 只属于该文本指纹的合成请求——页面侧从不按播放代次/stopSpeaking/replay 掐在途连接（clearMatchaPlayback 只作废回调），此定时器是唯一 abort 源。8737 串行锁排队下 20s 会误杀正常排队（15:54 风暴 37/37 全 abort→服务端 EPIPE 回写失败），放宽到 60s 把排队吃完；真死服务由 matchaEnsureReady 探针链兜底。
					// 无超时=泵永久卡在占位句（整段静音）。超时→null→走重试+就绪探测兜底（失败不缓存、在途位结算即放，重试重新排队）。
					const ctl = new AbortController();
					const tmr = setTimeout(() => ctl.abort(), 60000);
					let r;
					try {
						r = await fetch(MATCHA_TTS_URL, {
							method: "POST",
							headers: { "Content-Type": "application/json" },
							// speed=1.1 与晓晓 EDGE_TTS_RATE=+10% 口径对齐（服务端夹取 0.5~2.0）
							body: JSON.stringify({ text, speed: 1.1 }),
							signal: ctl.signal,
						});
					} finally {
						clearTimeout(tmr);
					}
					if (!r.ok) {
						console.warn("[aiyayi-tts] 本地TTS合成失败 HTTP", r.status, String(text).slice(0, 24));
						reportTtsFault("本地TTS合成失败", "HTTP " + r.status, "检查 8737 语音服务/模型");
						return null;
					}
					const blob = await r.blob();
					if (!blob.size) return null;
					matchaCachePut(fpr, blob);
					return blob;
				} catch (e) {
					console.warn("[aiyayi-tts] 本地TTS合成异常:", e && e.message);
					return null;
				}
			})();
			matchaInflight.set(fpr, promise);
			void promise.then(() => { matchaInflight.delete(fpr); }); // 结算即放在途位（失败不缓存，后续可重试）
			return promise;
		}
		/** 维护并行预取窗口：队首 N 句没建过槽就各发一路合成（8737 端串行锁排队，不抢播）。 */
		function maintainMatchaPrefetch() {
			if (readEngine() !== "matcha") return;
			for (let i = 0; i < Math.min(MATCHA_PREFETCH_N, matchaQueue.length); i++) {
				const item = matchaQueue[i];
				if (!matchaPrefetch.has(item.key)) {
					matchaPrefetch.set(item.key, { promise: matchaFetchToCache(item.text) });
				}
			}
		}
		function clearMatchaSentinel() {
			if (matchaSentinelTimer !== null) {
				clearTimeout(matchaSentinelTimer);
				matchaSentinelTimer = null;
			}
		}
		/** onended 兜底哨兵：同 edge 口径（Android Chrome onended 基本不触发；真实 duration 到点推进 0 余量）。 */
		function armMatchaSentinel(token, audio, text) {
			clearMatchaSentinel();
			const dur = audio.duration;
			const speakMs = (typeof dur === "number" && isFinite(dur) && dur > 0) ? dur * 1000 : text.length * 200;
			const started = () => (audio.currentTime || 0) > 0 || audio.ended;
			let sounding = false;
			const tick = () => {
				matchaSentinelTimer = null;
				if (token !== matchaPlaySeq) return;
				if (!started()) {
					if (Date.now() - matchaPlayBeginAt < MATCHA_START_BUDGET_MS) { matchaSentinelTimer = setTimeout(tick, 500); return; }
					matchaFailOne(token);
					return;
				}
				if (!sounding) { sounding = true; matchaSentinelTimer = setTimeout(tick, Math.min(60000, Math.max(200, speakMs))); return; }
				matchaFinishOne(token);
			};
			matchaSentinelTimer = setTimeout(tick, 500);
		}
		/** 本句统一收口（onended/哨兵共用）：token 去重、显式 pause 防孤儿叠音、清 blob URL。 */
		function matchaFinishOne(token) {
			if (token !== matchaPlaySeq) return;
			matchaPlaySeq++;
			clearMatchaSentinel();
			if (matchaAudio) {
				try { matchaAudio.onended = null; matchaAudio.onerror = null; matchaAudio.pause(); } catch {}
				try { if (matchaAudio.src?.startsWith("blob:")) URL.revokeObjectURL(matchaAudio.src); } catch {}
			}
			matchaAudio = null;
			matchaCurrentItem = null; // 占位解锁（叠音修复 2026-12-24）
			if (matchaReportedActive && matchaQueue.length === 0) {
				matchaReportedActive = false;
				reportTtsState(false);
			}
			pumpMatchaQueue();
		}
		/** 本句失败统一收口：红闪+带因提示+上闸+重试一次/封顶放弃+冷却，同 edgeFailOne 口径。 */
		function matchaFailOne(token, reason) {
			if (token !== matchaPlaySeq) return;
			matchaPlaySeq++;
			clearMatchaSentinel();
			if (matchaAudio) {
				try { matchaAudio.onended = null; matchaAudio.onerror = null; matchaAudio.pause(); } catch {}
				try { if (matchaAudio.src?.startsWith("blob:")) URL.revokeObjectURL(matchaAudio.src); } catch {}

			}
			matchaAudio = null;
			if (matchaReportedActive && matchaQueue.length === 0) {
				matchaReportedActive = false;
				reportTtsState(false);
			}
			flashEdgeFault();
			reportTtsFault("本地TTS朗读失败", reason || "8737 合成或播放失败", "检查 8737 语音服务/模型");
			// 真因探测（2026-12-27）：失败≠服务死——8737 排队/页面冻结时连接被掐而合成照常成功。
			// 查 /health lastSynthOkTs（unix 秒，同机时钟同源）：60s 内有合成成功→补报真因，
			// UI 不再把「连接被掐」冤枉成「服务失败」。探测 2s 超时，失败静默（维持原 reason）。
			{
				const ctlH = new AbortController();
				const tmrH = setTimeout(() => ctlH.abort(), 2000);
				fetch("http://127.0.0.1:8737/health", { signal: ctlH.signal, cache: "no-store" })
					.then((r) => (r.ok ? r.json() : null))
					.then((j) => {
						const lastOk = j && typeof j.lastSynthOkTs === "number" ? j.lastSynthOkTs : 0;
						if (lastOk > 0 && Date.now() / 1000 - lastOk <= 60) {
							reportTtsFault("本地TTS朗读失败", "服务合成正常（疑似连接被掐/页面冻结），稍后自动恢复", "无需处理，重试链在跑");
						}
					})
					.catch(() => {})
					.finally(() => clearTimeout(tmrH));
			}
			matchaRetryHold = true;
			const item = matchaCurrentItem;
			const retries = item?.retries ?? 0;
			if (retries >= MATCHA_SENTENCE_MAX_RETRIES) {
				matchaUpstreamFails++;
				matchaRetryHold = false;
				ledgerMark(edgeFingerprint(item?.text ?? ""), item?.text ?? "", false);
				console.warn("[aiyayi-tts] 本地TTS句子放弃（已记账，重播可补）:", String(item?.text ?? "").slice(0, 40));
				matchaCurrentItem = null; // 占位解锁（叠音修复 2026-12-24）
				if (matchaUpstreamFails >= MATCHA_UPSTREAM_FAIL_THRESHOLD && Date.now() >= matchaCooldownUntil) {
					matchaCooldownUntil = Date.now() + MATCHA_UPSTREAM_FAIL_COOLDOWN_MS;
					console.warn("[aiyayi-tts] 本地TTS连续失败", matchaUpstreamFails, "次，冷却", MATCHA_UPSTREAM_FAIL_COOLDOWN_MS / 1000, "s");
					// 失败链→恢复链闭环（2026-12-24 回归）：3连败多为服务不在/模型在载，
					// 进冷却的同时探一次就绪（带UI探针），成功则提前清冷却续播。
					matchaEnsureReady("failover").then(() => {
						if (Date.now() >= matchaCooldownUntil) return; // 没到点不动
						matchaCooldownUntil = 0;
						matchaRetryHold = false;
						matchaUpstreamFails = 0;
						pumpMatchaQueue();
					}).catch(() => {});
					if (matchaCooldownTimer !== null) clearTimeout(matchaCooldownTimer);
					matchaCooldownTimer = setTimeout(() => {
						matchaCooldownTimer = null;
						matchaUpstreamFails = 0;
						matchaCurrentItem = null; // 占位解锁（叠音修复 2026-12-24）
						pumpMatchaQueue();
					}, MATCHA_UPSTREAM_FAIL_COOLDOWN_MS);
				}
				pumpMatchaQueue();
				return;
			}
			setTimeout(() => {
				if (token + 1 !== matchaPlaySeq || readEngine() !== "matcha") { if (token + 1 === matchaPlaySeq) matchaRetryHold = false; return; }
				matchaRetryHold = false;
				matchaCurrentItem = null; // 占位解锁（叠音修复 2026-12-24）
				matchaQueue.unshift({ text: item.text, key: matchaNextKey++, retries: retries + 1 });
				ttsLedgerAdd(item.text);
				maintainMatchaPrefetch();
				pumpMatchaQueue();
			}, 1500);
		}
		/** 严格按入队顺序播放队首；队首合成 promise 到手才起播（不抢播）。 */
		function pumpMatchaQueue() {
			// ★占位即锁（2026-12-24 叠音修复）：门挂"已取走队首"（matchaCurrentItem）而非 matchaAudio——
			// blob 要先 await 合成，matchaAudio 拖到 promise.then 才赋值，窗口期内下一句入队触发
			// 二次 pump 时 matchaAudio 仍空 → 守卫失效 → 第二句也被取走，两次起播 token 相同
			// 双双通过校验 = 多段同时播（李浩 12-24"听着没有队列"）。晓晓泵无此洞：edge URL
			// 同步可得，edgeAudio 在 pump 内同步赋值。
			if (matchaCurrentItem || matchaQueue.length === 0) return;
			if (readEngine() !== "matcha") return;
			if (Date.now() < matchaCooldownUntil) return;
			if (matchaRetryHold) return;
			if (document.hidden && !ttsForegroundPlayed) return;
			const item = matchaQueue.shift();
			matchaCurrentItem = item;
			matchaPlayBeginAt = Date.now();
			const token = matchaPlaySeq;
			maintainMatchaPrefetch(); // 取出队首后窗口补满（下一批并行预取）
			const slot = matchaPrefetch.get(item.key) || { promise: matchaFetchToCache(item.text) };
			matchaPrefetch.delete(item.key);
			slot.promise.then((blob) => {
				if (token !== matchaPlaySeq) return;   // 已推进/切引擎作废
				if (!blob) { matchaFailOne(token, "8737 合成无音频（服务不可达/404/500/超时）"); return; } // 合成失败走重试链
				const url = URL.createObjectURL(blob);
				const audio = new Audio(url);
				matchaAudio = audio;
				matchaCurrentText = item.text;
				matchaPausedByUser = false;
				audio.addEventListener("playing", () => {
					if (!matchaReportedActive) {
						matchaReportedActive = true;
						reportTtsState(true);
					}
				}, { once: true });
				const arm = () => {
					if (token === matchaPlaySeq && matchaAudio === audio) armMatchaSentinel(token, audio, item.text);
				};
				if (typeof audio.duration === "number" && isFinite(audio.duration) && audio.duration > 0) arm();
				else audio.addEventListener("loadedmetadata", arm, { once: true }); // blob wav duration 可即时可得
				audio.onerror = () => { if (token === matchaPlaySeq) matchaFailOne(token, ttsBridgeErrorReason(audio.error)); };
				audio.onended = () => matchaFinishOne(token);
				audio.play().then(() => {
					ttsForegroundPlayed = true;
					if (!matchaReportedActive) {
						matchaReportedActive = true;
						reportTtsState(true);
					}
					ttsLedgerSettle(item.text);
					ledgerMark(edgeFingerprint(item.text), item.text, true);
				}).catch((err) => {
					if (err?.name === "NotAllowedError") {
						console.warn("[aiyayi-tts] 本地TTS后台 play 被拦截，句子退回队首待回前台补播");
						ttsForegroundPlayed = false;
						matchaPlaySeq++;
						clearMatchaSentinel();
						matchaAudio = null;
						matchaCurrentItem = null; // 占位解锁（叠音修复 2026-12-24）
						try { URL.revokeObjectURL(url); } catch {} // 未起播即退回：blob URL 立即回收
						matchaQueue.unshift({ text: item.text, key: matchaNextKey++ });
						maintainMatchaPrefetch();
						armGestureUnlock(); // 手势解锁链：toast 提示+一次性点按重试（2026-12-24）
						return;
					}
					if (token === matchaPlaySeq) { matchaPlaySeq++; clearMatchaSentinel(); }
					if (matchaAudio === audio) matchaAudio = null;
					matchaCurrentItem = null; // 占位解锁（叠音修复 2026-12-24）
					try { URL.revokeObjectURL(url); } catch {}
					flashEdgeFault();
					reportTtsFault("本地TTS播放失败", err && err.message ? err.message : String(err), "检查 8737 语音服务/模型");
				});
			});
		}
		/** 清空 matcha 播放队列/预取/在播音频，递增代次作废在途回调（切引擎/停止/清空共路）。 */
		function clearMatchaPlayback() {
			matchaPlaySeq++;
			matchaPausedByUser = false;
			matchaCurrentText = "";
			matchaCurrentItem = null; // 占位解锁（叠音修复 2026-12-24）
			clearMatchaSentinel();
			matchaQueue.length = 0;
			matchaRetryHold = false;
			matchaUpstreamFails = 0;
			matchaCooldownUntil = 0;
			if (matchaCooldownTimer !== null) { clearTimeout(matchaCooldownTimer); matchaCooldownTimer = null; }
			// 在途 fetch 无按代次取消：代次只作废回调、不掐连接（fetch 唯一 abort 源=合成预算超时，绑文本指纹）；blob 落缓存无害（同文本可复用）
			matchaPrefetch.clear();
			if (matchaAudio) {
				try { matchaAudio.onended = null; matchaAudio.onerror = null; matchaAudio.pause(); } catch {}
				try { if (matchaAudio.src?.startsWith("blob:")) URL.revokeObjectURL(matchaAudio.src); } catch {}
				matchaAudio = null;
			}
			if (matchaReportedActive) {
				matchaReportedActive = false;
				reportTtsState(false);
			}
		}
		/** matcha 分句消费端：一句文本入播放队列（分句/去重由 edge 骨架的调用方做）。
		 * 全段细切（≤30 字软边界优先）：RTF>1 手机上合成欠账 ∝ 段长，细切让段间
		 * 空隙均匀化到句读停顿量级；首声随之更快（首段只含到第一个软边界）。 */
		function enqueueMatchaSentence(text) {
			if (readEngine() !== "matcha" || !text) return;
			ttsLedgerAdd(String(text ?? ""));
			// 分句修法 A（2026-12-24 李浩拍板）：服务端 zh-en（matcha）RTF≈0.07 不欠账，
			// 细切失去意义反把长句剁碎——整句直入播放队列，切点已由上游 edge 骨架收口
			// （STREAM_PUNCT 含破折号 + 220 字兜底）；baker/melo 引擎保留原细切欠账均化。
			if (!matchaFineSplitActive()) {
				// 复读回退（2026-12-26 李浩真机：历史消息/无缓存消息 matcha 重听无反应）：
				// 整段直入队会产出单段巨条（重播聚合 ≤3000 字），8737 串行合成下首句要等
				// 全段合成完（实测 220 字 4.5s / 1000 字 15.6s），撞 matchaFetchToCache 20s
				// 超时 → 失败链，主观「点了没反应」。按 STREAM_PUNCT/220 字切句入队（与晓晓
				// enqueueEdgeSentence / replayWithLedger 同一套 splitSentencesForSpeech），
				// 首句秒级起播、逐段落缓存可复用。自动朗读句界不变：上游 edge 骨架已按
				// 同款规则切好句，这里对完整句是恒等变换（单句进单句出）。
				for (const sentence of splitSentencesForSpeech(String(text ?? ""))) {
					matchaQueue.push({ text: sentence, key: matchaNextKey++ });
				}
				maintainMatchaPrefetch();
				pumpMatchaQueue();
				return;
			}
			let rest = String(text ?? "");
			while (rest.length) {
				let cutIdx = -1;
				for (let i = 0; i < rest.length; i++) {
					const ch = rest[i];
					const isSoft = MATCHA_PUNCT_SOFT.test(ch) && i + 1 >= MATCHA_SOFT_MIN;
					if (STREAM_PUNCT.test(ch) || isSoft) { cutIdx = i + 1; break; }
					if (i + 1 >= MATCHA_SEGMENT_MAX) { cutIdx = i + 1; break; }
				}
				if (cutIdx < 0) cutIdx = rest.length;
				const sentence = rest.slice(0, cutIdx).replace(SENTENCE_LEAD_STRIP, "").trim();
				rest = rest.slice(cutIdx);
				if (sentence) { matchaQueue.push({ text: sentence, key: matchaNextKey++ }); ttsLedgerAdd(sentence); }
			}
			maintainMatchaPrefetch();
			pumpMatchaQueue();
		}
		/** 暂停/继续（matcha）：暂停当前音频并撤哨兵；继续按剩余时长重 arm（同 edge 口径）。 */
		function matchaTogglePause() {
			if (readEngine() !== "matcha" || !matchaAudio) return;
			if (!matchaPausedByUser) {
				matchaPausedByUser = true;
				clearMatchaSentinel();
				try { matchaAudio.pause(); } catch {}
			} else {
				matchaPausedByUser = false;
				const remaining = Math.max(0, (matchaAudio.duration || 0) - (matchaAudio.currentTime || 0));
				const token = matchaPlaySeq;
				if (remaining > 0) {
					clearMatchaSentinel();
					matchaSentinelTimer = setTimeout(() => {
						matchaSentinelTimer = null;
						matchaFinishOne(token);
					}, Math.min(60000, Math.max(200, remaining * 1000)));
				} else {
					armMatchaSentinel(token, matchaAudio, matchaCurrentText);
				}
				matchaAudio.play().catch(() => {});
			}
			refreshControlBar();
		}
		/** 跳过当前句（matcha）：作废回调+哨兵，停音频，推进队首下一句。 */
		function matchaSkipCurrent() {
			if (readEngine() !== "matcha") return;
			matchaPlaySeq++;
			clearMatchaSentinel();
			if (matchaAudio) {
				try { matchaAudio.onended = null; matchaAudio.onerror = null; matchaAudio.pause(); matchaAudio.src = ""; } catch {}
			}
			matchaAudio = null;
			matchaCurrentText = "";
			matchaCurrentItem = null; // 占位解锁（叠音修复 2026-12-24）
			matchaPausedByUser = false;
			pumpMatchaQueue();
			refreshControlBar();
		}
		//#endregion

		function speak(text) {
			const clean = cleanForSpeech(text);
			if (!clean) return;
			if (readEngine() === "matcha") {
				// 本地TTS 分段流式（2026-12-23）：整条（调试钩子/兜底）也走播放队列，
				// 真实消息由 edge 分句骨架喂入（matcha 共用同一订阅，见 edgeWireStreamSession）。
				enqueueMatchaSentence(clean);
				return;
			}
			if (readEngine() === "edge") {
				// 1.21.0 分句流式：整条文本（调试钩子/兜底）也走播放队列，内部带预取+重试。
				// 真实消息由 live-chunk 分句喂入；这里的整条兜底只在手动 __aiyayiTts.speak 时用。
				enqueueEdgeSentence(clean);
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
			// 语音页防回环上报：整条兜底路径同样只在从空闲变活跃时报一次"朗读中"
			if (!synthReportedActive) {
				synthReportedActive = true;
				reportTtsState(true);
			}
		}
		function stopSpeaking(keepQueue = false) {
			clearEdgePlayback(keepQueue);      // keepQueue=true=关喇叭暂停保留队列/账本；false=清（🗑/点击关等原路径不变）
			if (keepQueue) {
				// 仅停当前音频 + 作废旧回调，不碰 matchaQueue / ttsPendingLedger
				stopEdgeAudio();
				if (edgeReportedActive) { edgeReportedActive = false; reportTtsState(false); }
				refreshControlBar();
				return;
			}
			clearMatchaPlayback();          // 清本地TTS播放队列/预取/在播音频（分段流式 2026-12-23）
			window.speechSynthesis?.cancel(); // 清系统 TTS 预喂队列
			// 语音页防回环上报：用户主动停止=立即报"不再朗读"（守卫归零，异步 onend 回调不再重复报）
			if (synthReportedActive) {
				synthReportedActive = false;
				reportTtsState(false);
			}
			// 引擎互切/关闭后暂停状态归位，避免切回去时 speechSynthesis 还停在 paused
			pausedByUser = false;
			try { window.speechSynthesis?.resume(); } catch {}
			inFlight.clear();
			currentToken++;
			refreshControlBar();
		}
		//#endregion

		//#region 浮动开关按钮
		const BUTTON_SIZE = 40;
		// 拖拽摆放：用户把朗读按钮拖到任意位置，松手后固定并持久化（localStorage）。
		// 存 {left, top} 视口像素；无记录时维持默认右下角（right:12px / bottom:128px）。
		const POS_KEY = "dsh-aiyayi-tts.pos";
		let draggingJustNow = false; // 刚完成一次拖拽，用于吞掉松手那次 click
		function readPos() {
			try {
				const raw = localStorage.getItem(POS_KEY);
				if (!raw) return null;
				const p = JSON.parse(raw);
				if (
					p
					&& Number.isFinite(p.left)
					&& Number.isFinite(p.top)
					&& p.left >= 0
					&& p.top >= 0
					// 拒收毒化的 {0,0}（旧 bug 写入的坏值，会摆左上角）：视为无记录回默认右下角
					&& !(p.left === 0 && p.top === 0)
				) {
					return { left: p.left, top: p.top };
				}
			} catch {}
			return null;
		}
		function writePos(left, top) {
			try { localStorage.setItem(POS_KEY, JSON.stringify({ left, top })); } catch {}
		}
		/** 把按钮定位到 (left, top)，清掉 right/bottom 让 left/top 生效；clamp 到视口内。 */
		function placeButton(button, left, top) {
			// 防 WebView 触摸序列里 clientX/clientY 偶发为 undefined/NaN/负数：
			// 非法输入一律不动按钮，绝不 clamp 成 (0,0) 飘到左上角。
			if (!Number.isFinite(left) || !Number.isFinite(top)) return null;
			const maxL = Math.max(0, window.innerWidth - BUTTON_SIZE);
			const maxT = Math.max(0, window.innerHeight - BUTTON_SIZE);
			const l = Math.min(maxL, Math.max(0, left));
			const t = Math.min(maxT, Math.max(0, top));
			button.style.left = `${l}px`;
			button.style.top = `${t}px`;
			button.style.right = "auto";
			button.style.bottom = "auto";
			return { left: l, top: t };
		}
		/** 引擎菜单/控制条跟随按钮：按钮被拖离默认右下角时，改挂到按钮下方。 */
		/** bug5 复发改版：🎤 兄弟元素的实时坐标——贴朗读按钮正上方。
		 * 朗读按钮存在才定位；拖拽（syncCompanionPos 链）、resize、interval 都调它。 */
		function syncVoiceHostPos() {
			if (typeof document === "undefined") return;
			const host = document.getElementById("dsh-aiyayi-voice-toggle");
			if (!host) return;
			const ttsBtn = document.getElementById("dsh-aiyayi-tts-toggle");
			if (!ttsBtn) return;
			const r = ttsBtn.getBoundingClientRect();
			const left = Math.max(4, r.right - 40); // 40px 宽的 host 对齐朗读按钮右缘
			const top = Math.max(4, r.top - 48);    // 朗读按钮上方 48px（40 圆钮 + 8 间距）
			host.style.left = `${left}px`;
			host.style.top = `${top}px`;
			host.style.right = "auto";
			host.style.bottom = "auto";
		}
		function syncCompanionPos() {
			const pos = readPos();
			const menu = document.getElementById("dsh-aiyayi-tts-engine-menu");
			const bar = document.getElementById("dsh-aiyayi-tts-controls");
			const voiceMenu = document.getElementById("dsh-aiyayi-voice-menu");
			syncVoiceHostPos(); // 🎤 兄弟元素坐标随时同步（拖拽链每次都过这里）
			const apply = (node) => {
				if (!node) return;
				if (pos) {
					node.style.left = `${pos.left}px`;
					node.style.top = `${Math.min(Math.max(0, window.innerHeight - BUTTON_SIZE - 6), pos.top + BUTTON_SIZE + 6)}px`;
					node.style.right = "auto";
					node.style.bottom = "auto";
				} else {
					node.style.left = "auto";
					node.style.top = "auto";
					node.style.right = "12px";
					node.style.bottom = `${128 + BUTTON_SIZE + 6}px`;
				}
			};
			apply(menu);
			apply(bar);
			if (voiceMenu) {
				// 语音管理菜单跟随：有拖拽位置时贴在按钮下方更远处（避开控制条）
				if (pos) {
					voiceMenu.style.left = `${pos.left}px`;
					voiceMenu.style.top = `${Math.min(Math.max(0, window.innerHeight - 80), pos.top + BUTTON_SIZE + 52)}px`;
					voiceMenu.style.right = "auto";
					voiceMenu.style.bottom = "auto";
				}
			}
		}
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
				background: "rgba(127,127,127,0.18)", // 背景透明度对齐 🎤 小麦克风底座（12-25 李浩定）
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
				transition: "opacity .15s",
				touchAction: "none" // 触摸拖拽必需：不让浏览器抢占手势（否则 pointercancel）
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
					if (draggingJustNow) { draggingJustNow = false; return; } // 拖拽松手不当作点击
					copyAuthenticatedUrl();
				});
			} else {
				button.addEventListener("mouseenter", () => {
					button.style.opacity = "0.85"; // 开启态也半透明：悬停只略提亮，不抢焦点
				});
				button.addEventListener("mouseleave", () => {
					button.style.opacity = readEnabled() ? "0.72" : "0.55";
				});
				button.addEventListener("click", () => {
					if (draggingJustNow) { draggingJustNow = false; return; } // 拖拽松手不当作点击
					onToggle();
				});
			}
			// 右键弹引擎切换菜单（晓晓/系统），哑窗口也能切到 edge 续命
			button.addEventListener("contextmenu", (event) => {
				event.preventDefault();
				toggleEngineMenu();
			});
			//#region 拖拽摆放：按下后移动超阈值进入拖拽，松手固定并持久化（吞掉松手 click）
			button.addEventListener("pointerdown", (event) => {
				if (event.button !== 0) return; // 只左键拖拽；右键留给引擎菜单
				const rect = button.getBoundingClientRect();
				const startX = event.clientX;
				const startY = event.clientY;
				const baseLeft = rect.left;
				const baseTop = rect.top;
				let moved = false;
				const onMove = (ev) => {
					// WebView 触摸序列偶发 clientX/Y 缺失（undefined/0 异常帧）：坏帧直接跳过，绝不喂给 placeButton
					if (!Number.isFinite(ev.clientX) || !Number.isFinite(ev.clientY)) return;
					if (!moved && Math.hypot(ev.clientX - startX, ev.clientY - startY) < 5) return;
					moved = true;
					placeButton(button, baseLeft + (ev.clientX - startX), baseTop + (ev.clientY - startY));
				};
				const onUp = (ev) => {
					document.removeEventListener("pointermove", onMove);
					document.removeEventListener("pointerup", onUp);
					document.removeEventListener("pointercancel", onUp);
					if (!moved) return; // 原地点按：走正常 click
					draggingJustNow = true;
					// 最后落点：事件坐标异常帧就保持当前实际位置（不重摆）
					if (Number.isFinite(ev.clientX) && Number.isFinite(ev.clientY)) {
						placeButton(button, baseLeft + (ev.clientX - startX), baseTop + (ev.clientY - startY));
					}
					const rect2 = button.getBoundingClientRect();
					// 只在落点合法（视口内、非 0,0 角落误存）时持久化
					if (Number.isFinite(rect2.left) && Number.isFinite(rect2.top) && (rect2.left > 1 || rect2.top > 1)) {
						writePos(rect2.left, rect2.top);
					}
					syncCompanionPos();
				};
				document.addEventListener("pointermove", onMove);
				document.addEventListener("pointerup", onUp);
				document.addEventListener("pointercancel", onUp);
			});
			//#endregion
			document.body.appendChild(button);
			refreshButton(button);
			// 有持久化位置：挂载时就位（并让菜单/控制条跟随）
			const saved = readPos();
			if (saved) {
				const placed = placeButton(button, saved.left, saved.top);
				// 跨视口迁移（手机→电脑宽屏，或反过来）：旧坐标可能超当前视口，
				// placeButton 已 clamp 回视口内；把修正后的坐标写回，下次挂载不再按旧值算。
				if (placed && (placed.left !== saved.left || placed.top !== saved.top)) {
					writePos(placed.left, placed.top);
				}
				syncCompanionPos();
			}
			// resize：窗口尺寸变化后重新 clamp，防止按钮被视口缩小挤出屏幕。
			let resizeTimer = null;
			window.addEventListener("resize", () => {
				clearTimeout(resizeTimer);
				resizeTimer = setTimeout(() => {
					const r = readPos();
					if (!r) return; // 无持久化位置：默认 right/bottom 相对定位自适应，无需处理
					const re = placeButton(button, r.left, r.top);
					if (re && (re.left !== r.left || re.top !== r.top)) writePos(re.left, re.top);
					syncCompanionPos();
				}, 150);
			});
		}
		function refreshButton(button) {
			const node = button ?? document.getElementById("dsh-aiyayi-tts-toggle");
			if (!node) return;
			// ✦/♪ 徽标：edge（晓晓在线）挂 ✦、matcha（本地TTS）挂 ♪（2026-12-23 分段流式接入）
			// bug5 根因①（李浩 08:02 点 🔊 时 🎤 消失）：原写法 node.textContent=… 会把
			// 全部子节点（含挂进来的 🎤 host）一并移除。改为只写第一个文本节点：
			// 文本节点不存在才创建，子元素（🎤）原位不动。
			const engNow = readEngine();
			const on = readEnabled(); // 按钮显示态每次现读真源，绝不用缓存快照
			const label = (on ? "🔊" : "🔇") + (engNow === "edge" ? "✦" : engNow === "matcha" ? "♪" : "");
			let textNode = null;
			for (const child of node.childNodes) {
				if (child.nodeType === Node.TEXT_NODE) { textNode = child; break; }
			}
			if (textNode) textNode.nodeValue = label;
			else node.insertBefore(document.createTextNode(label), node.firstChild);
			node.style.opacity = !ttsSupported() ? "0.3" : on ? "0.72" : "0.55"; // 两态都半透明：开启略明显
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
				{ value: "matcha", label: "♪ 本地TTS（Matcha 离线）" },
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
				row.addEventListener("click", async () => {
					menu.remove();
					if (item.value !== "matcha") {
						try { localStorage.setItem(ENGINE_KEY, item.value); } catch {}
						refreshButton();
						// 切到 edge/default 时停掉旧引擎的流式队列并隐藏控制条；互切把对方旧队列 cancel 干净
						stopSpeaking();
						refreshControlBar();
						// 晓晓桥懒拉起（2026-12-26 TTS-FIX-1226 对齐 🔊开启动作）：菜单切 edge
						// 也探活拉起 52123 桥（服务没活时裸切会哑）；default 引擎无服务依赖不拉。
						// 异步不阻塞切换本身；失败红闪⚠沿用既有故障反馈语言。
						if (item.value === "edge") {
							ensureTtsBridge().then((r) => {
								if (!r.ok) {
									console.warn("[aiyayi-tts] " + r.message);
									flashEdgeFault();
								}
							}).catch(() => {});
						}
						return;
					}
					// 本地TTS（2026-12-23 李浩定交互：先确认再下载；12-25 收敛到纯 TTS 子集）：
					// ① /tts/ready 探当前引擎 TTS 件齐装并拿服务端清单 items/missingItems/missingBytes
					// ② 不齐→确认弹窗（体积按真实缺失 TTS 件算，不再写死全量 130MB）
					// ③ 下载走 /models/download group:"tts" + items（服务端清单），绝不碰 asr/vad/声纹件
					// ④ 下完热加载→切引擎→出声；失败页面内文字+真话原因
					try {
						// ⓪ 先拉起再探（2026-12-26 TTS-FIX-1226）：此前直接探 /tts/ready，
						// 8737 服务没活（heal 链拉起失败的病根场景）时这里直接抛错→弹
						// "本地TTS配置失败"，而实际模型件可能齐装只差服务没拉。改为先走
						// matchaEnsureReady/vfEnsureAsr 拉起（探活→面板 /api/asr/start→重探），
						// 拉起成功才进原有 ready 探测流；拉不起才落原失败提示（带真话原因）。
						let readyProbe = null;
						try {
							const ctl0 = new AbortController();
							const tmr0 = setTimeout(() => ctl0.abort(), 1500);
							const rp = await fetch("http://127.0.0.1:8737/tts/ready", { signal: ctl0.signal, cache: "no-store" });
							clearTimeout(tmr0);
							if (rp.ok) readyProbe = await rp.json().catch(() => null);
						} catch (_) { /* 没活，走拉起链 */ }
						if (!readyProbe) {
							await matchaEnsureReady("engine-menu");
							const ctl1 = new AbortController();
							const tmr1 = setTimeout(() => ctl1.abort(), 3000);
							const rp = await fetch("http://127.0.0.1:8737/tts/ready", { signal: ctl1.signal, cache: "no-store" });
							clearTimeout(tmr1);
							readyProbe = await rp.json().catch(() => null);
						}
						if (!readyProbe) throw new Error("8737 服务拉起失败，请稍后在朗读开关重试");
						const rj = readyProbe;
						matchaRememberServerEngine(rj.engine); // 分句修法 A：细切开关判据吃服务端真实引擎名
						if (rj.ready) {
							localStorage.setItem(ENGINE_KEY, "matcha");
							refreshButton(); stopSpeaking(); refreshControlBar();
							flashToast("本地TTS 已就绪");
							return;
						}
						// 缺失清单以服务端为准：新服务端给 missingItems（相对模型根完整路径）+ missingBytes；
						// 旧服务端只给纯文件名 missing，退回 group:"tts" 让它自己按引擎出子集。
						const missingItems = Array.isArray(rj.missingItems) && rj.missingItems.length
							? rj.missingItems : null;
						const MB = Math.max(1, Math.round((Number(rj.missingBytes) || 0) / 1048576));
						const go = window.confirm(
							"本地TTS 功能需要模型支持，是否现在下载？\n（仅本地TTS 模型，约 " + MB + "MB）\n\n" +
							"缺失文件：" + (rj.missing || []).length + " 件\n" +
							"【确定=立即下载，取消=暂不（保持当前引擎）】");
						if (!go) {
							// 暂不：保持当前引擎，不改配置
							flashToast("已保持当前引擎，本地TTS 未启用");
							return;
						}
						// 立即下载：只下当前引擎合成必需的 TTS 件（服务端清单优先，缺则 group=tts）
						flashToast("开始下载本地TTS模型，请稍候…");
						const dl = await fetch("http://127.0.0.1:8737/models/download", {
							method: "POST",
							headers: { "Content-Type": "application/json" },
							body: JSON.stringify(missingItems
								? { group: "tts", items: missingItems }
								: { group: "tts" }),
						});
						const dj = await dl.json();
						if (!dj.ok) {
							flashToast("本地TTS模型下载启动失败：" + (dj.error || dl.status));
							return;
						}
						for (let i = 0; i < 600; i++) {
							await new Promise(r => setTimeout(r, 2000));
							const pr = await (await fetch("http://127.0.0.1:8737/models/download/progress")).json();
							if (!pr.running) {
								if (pr.failed && pr.failed.length) {
									flashToast("本地TTS下载失败：" + pr.failed.join("、") + "，请重试（选择本地TTS再触发）");
									return;
								}
								break;
							}
							flashToast("正在下载本地TTS模型 " + pr.done + "/" + pr.total + "…（" + (pr.currentPct || 0) + "%）");
						}
						// 下完热加载+切引擎+出声
						localStorage.setItem(ENGINE_KEY, "matcha");
						refreshButton(); stopSpeaking(); refreshControlBar();
						flashToast("本地TTS 模型下载完成，已切换");
					} catch (e) {
						flashToast("本地TTS配置失败：" + (e && e.message || e));
					}
				});;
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
			syncCompanionPos(); // 拖拽后右键菜单跟随按钮位置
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
			// 首次接线：把当前窗口里最大的 seq 记为已处理，历史消息不念
			let baseline = 0;
			for (const entry of eventSource.getSnapshot().entries) {
				const seq = entrySeq(entry);
				if (typeof seq === "number" && seq > baseline) baseline = seq;
			}
			lastSpokenSeq.set(sessionId, baseline);
			eventSource.subscribe(() => {
				const snapshot = eventSource.getSnapshot();
				const change = snapshot.change;
				if (!change) return;
				// prepend 是翻旧历史，不念；replace/append 都按 seq 增量处理
				const candidates = change.kind === "append" ? change.entries : snapshot.entries;
				for (const entry of candidates) {
					const seq = entrySeq(entry);
					if (typeof seq !== "number" || seq <= (lastSpokenSeq.get(sessionId) ?? 0)) continue;
					const spoken = finalAssistantText(entry.event);
					// 无论是否朗读都推进水位，保证一条只处理一次
					lastSpokenSeq.set(sessionId, seq);
					// 1.21.0：default（预喂系统 TTS）与 edge（分句流式+预取）都已在 live-chunk
					// 层逐句朗读，durable 整条落定不再播，避免与分句队列重复。
					// speakNow 保留为调试钩子入口（window.__aiyayiTts.speak），事件流不再调用。
				}
			});
		}
		//#endregion

		//#region 消息气泡重听按钮（未发布 · 方案A：官方槽 conversation.chat.assistant-actions）
		// 调研报告：docs/20261127-消息气泡重听-DOM调研.md。turn-tail 尾行由宿主渲染，
		// 我们只注册槽 entry（React 组件），不碰任何 DOM 选择器；每 turn 一个按钮
		// （多 step turn 只最后一步有、被中断的 turn 无 messageId 不出按钮——接受口径）。
		/** 播过登记：localStorage map（messageId -> 时间戳），播过的按钮高亮；上限 200 条防膨胀。 */
		const PLAYED_KEY = "dsh-aiyayi-tts.played";
		/** 播过登记变化的订阅者（按钮重渲染用）。 */
		const playedListeners = new Set();
		/** sessions 服务（apply 接线时回填；重听按钮按 messageId 取当轮文本用）。 */
		let sessionsService = null;

		/** 读整张播过登记表（坏数据当空表）。 */
		function readPlayedMap() {
			try {
				const map = JSON.parse(localStorage.getItem(PLAYED_KEY) || "{}");
				return map && typeof map === "object" && !Array.isArray(map) ? map : {};
			} catch {
				return {};
			}
		}
		/** 这条消息播过没有（按钮高亮判据）。 */
		function isPlayed(messageId) {
			return !!messageId && !!readPlayedMap()[messageId];
		}
		/** 登记"播过"（幂等）；变化后通知按钮重渲染。 */
		function markPlayed(messageId) {
			if (!messageId) return;
			try {
				const map = readPlayedMap();
				if (map[messageId]) return;
				map[messageId] = Date.now();
				const keys = Object.keys(map);
				if (keys.length > 200) {
					keys.sort((a, b) => (map[a] ?? 0) - (map[b] ?? 0));
					for (const key of keys.slice(0, keys.length - 200)) delete map[key];
				}
				localStorage.setItem(PLAYED_KEY, JSON.stringify(map));
			} catch {}
			for (const listener of [...playedListeners]) {
				try { listener(); } catch {}
			}
		}
		/**
		 * 播过登记（自动朗读侧）：该 turn 的流式 attempt 真喂过句子才登记，
		 * 没喂过（开关关/流式订阅死/全围栏内容）不登记——"消息真被朗读过才登记"口径。
		 * @param attempts - 该引擎的 attempt 状态表（streamAttempts / edgeAttempts）。
		 * @param turn - durable 事件的 data.turn。
		 * @param step - durable 事件的 data.step。
		 * @param messageId - durable 事件的 data.message.id。
		 */
		function markPlayedIfRead(attempts, turn, step, messageId) {
			if (!messageId) return;
			for (const st of attempts.values()) {
				if (st.turn === turn && st.step === step && st.fed) {
					markPlayed(messageId);
					return;
				}
			}
		}
		/**
		 * 取该轮 assistant 消息的朗读文本：① 事件流已加载窗口内按 messageId 精确取
		 * （durableMessageText，与自动朗读同源同格式）；② 不在窗口则兜底读该 turn
		 * 尾行前最后一个 assistant-step 行的 innerText（调研报告 §3 口径）。
		 * @param sessionId - 会话 id（槽 binding.key）。
		 * @param messageId - durable messageId（槽 ownerProps）。
		 * @param anchor - 按钮 DOM（兜底定位 turn 尾行用）。
		 * @returns 朗读文本；找不到返回 ""。
		 */
		function resolveReplayText(sessionId, messageId, anchor) {
			// ① 事件流（首选）
			try {
				const entries = sessionsService?.binding?.(sessionId)?.eventSource?.getSnapshot?.()?.entries ?? [];
				let found = "";
				for (const entry of entries) {
					const ev = entry?.event;
					if (ev?.type === "assistant/message" && ev.data?.message?.id === messageId) {
						const text = durableMessageText(ev);
						if (text) found = text; // 多条 append 取最后一条（最新落定）
					}
				}
				if (found) return found;
			} catch {}
			// ② DOM 兜底：turn 尾行往前找最近的 assistant-step 行 innerText
			try {
				const tailRow = anchor?.closest?.('[data-chat-flow-kind="turn-tail"]');
				if (tailRow) {
					const turn = tailRow.getAttribute("data-chat-turn");
					let node = tailRow.previousElementSibling;
					while (node) {
						if (node.matches?.('[data-chat-flow-kind="assistant-step"]')) {
							const stepTurn = node.getAttribute("data-chat-turn");
							if (!turn || !stepTurn || stepTurn === turn) {
								const text = node.innerText?.trim();
								if (text) return text;
							}
						}
						node = node.previousElementSibling;
					}
				}
			} catch {}
			return "";
		}
		/**
		 * 重播聚合上限（字符）：防一次把半小时的长回合全念出来。超过就截断，
		 * console.warn 留痕（不往朗读文本里塞提示符，避免念出一句奇怪的话）。
		 */
		const REPLAY_MAX_CHARS = 3000;
		/**
		 * 重播范围升级（2026-12-05）：重听=上一条用户消息之后、到当前为止的
		 * **全部**助手回复，不止这一条消息块。实现只走事件流（①）：
		 *   · 以目标 messageId 最后一次 append 的 seq 为锚，向前找最近的
		 *     user/message 作为边界（seq 单调，entries 已按序）；
		 *   · 聚合边界之后所有 assistant/message 的全文——同 messageId 的多条
		 *     append 事件携带"截至当时全文"，后见覆盖即最新落定（与单消息
		 *     口径一致）；文本块之外（图片占位/工具回执）天然不在收集范围
		 *     （durableMessageText 只取 text）；
		 *   · 窗口里找不到 user 边界（长对话加载窗口截断了边界）→ 保守退回
		 *     只读目标消息自身，绝不把上一轮内容误读进来。
		 * DOM 兜底（②）维持单块原状：那是事件流窗口缺数据的罕见路径，不在
		 * 没有实证的 DOM 结构上做聚合猜测。
		 * @returns {text, single} single=true 表示只读目标单块（边界缺失的保守回退）。
		 */
		function resolveReplaySpan(sessionId, messageId) {
			try {
				const entries = sessionsService?.binding?.(sessionId)?.eventSource?.getSnapshot?.()?.entries ?? [];
				const order = [];                 // messageId 按首现顺序
				const textOf = new Map();         // id -> { text, seq, turn }（后见覆盖=最新全文）
				let targetSeq = null;
				let targetTurn = null;            // 目标消息所属回合（消息边界，重播窗口单位）
				for (const entry of entries) {
					const ev = entry?.event;
					if (ev?.type !== "assistant/message") continue;
					const id = ev.data?.message?.id;
					if (!id) continue;
					const text = durableMessageText(ev) || "";
					const turn = ev.data?.turn ?? null;
					if (!textOf.has(id)) {
						order.push(id);
						textOf.set(id, { text, seq: ev.seq ?? 0, turn });
					} else {
						const prev = textOf.get(id);
						textOf.set(id, { text: text || prev.text, seq: ev.seq ?? prev.seq, turn: turn ?? prev.turn });
					}
					if (id === messageId) { targetSeq = ev.seq ?? targetSeq; targetTurn = turn ?? targetTurn; }
				}
				if (targetSeq === null || !textOf.get(messageId)?.text) return null; // 走 DOM 兜底
				let parts;
				let single = false;
				if (targetTurn != null) {
					// 聚合窗口=同回合（李浩 2026-12-05 定案口径）：重听=上一条用户消息之后
					// 的全部助手文本，边界是消息边界（回合边界），不是"最近一条 user 事件"。
					// 实锤（session-51d97e29）：T1 里 user 角色系统注入（"Time sampled…step 4"）
					// 插在工具步之间被旧游标误当边界，同回合前段文本（seq=32"两个都是要留的…"）
					// 被裁掉=起点缺头；窗口又无回合概念一路吞到后续回合再 3000 字截断，
					// 切口落在 T4 内容里=终点串台戛然而止。同回合聚合两个症状同根同治。
					parts = [];
					for (const id of order) {
						const rec = textOf.get(id);
						if (rec.turn === targetTurn && rec.text?.trim()) parts.push(rec.text);
					}
				} else {
					// 兜底（事件流缺 turn 字段的罕见形态）：退回旧"最近 user 事件"游标。
					let boundarySeq = null;
					for (let i = entries.length - 1; i >= 0; i--) {
						const ev = entries[i]?.event;
						if (ev?.type !== "user/message") continue;
						if ((ev.seq ?? -Infinity) < targetSeq) { boundarySeq = ev.seq ?? null; break; }
					}
					if (boundarySeq === null) {
						parts = [textOf.get(messageId).text]; // 找不到 user 边界：保守只读本块
						single = true;
					} else {
						parts = [];
						for (const id of order) {
							const rec = textOf.get(id);
							if (rec.seq > boundarySeq && rec.text?.trim()) parts.push(rec.text);
						}
					}
				}
				let text = parts.filter((t) => t?.trim()).join("\n").trim();
				if (text.length > REPLAY_MAX_CHARS) {
					console.warn("[aiyayi-tts] 重播文本超长，截断到", REPLAY_MAX_CHARS, "字（原长", text.length, "）");
					text = text.slice(0, REPLAY_MAX_CHARS);
				}
				return text ? { text, single } : null;
			} catch {
				return null;
			}
		}
		/** 点击重听：在播就停，没播就取文朗读并登记"播过"。 */
		function onReplayClick(messageId, sessionId, anchor) {
			try {
				if (ttsBusy()) { stopSpeaking(); return; }
				// 重播范围升级：优先按"上一条用户消息之后的全部助手回复"聚合；
				// 事件流缺数据（目标不在窗口/边界缺失）再退单块/DOM 兜底。
				const span = resolveReplaySpan(sessionId, messageId);
				const text = span ? span.text : resolveReplayText(sessionId, messageId, anchor);
				if (!text) {
					// 纯图片/工具步/超窗消息（事件流窗口与 DOM 兜底都取不到文本）：轻提示，不炸 UI
					flashToast("♪ 这条没有可朗读的文本");
					console.warn("dsh-aiyayi: 重听失败，找不到该消息文本", messageId);
					return;
				}
				stopSpeaking(); // 清残留状态，避免与在读内容叠音（新请求打断在播=叠音修复同语义）
				const go = () => { replayWithLedger(text); markPlayed(messageId); };
				// 本地TTS 服务未探活过（serverEngine 没记上=ensure 链没跑成过）：先走就绪链
				// 再重播，首句不直落失败链（2026-12-26 复读入口补 ensure；拉起失败也照播，
				// 句子进队列由已有 failover 恢复链兜底）。
				if (readEngine() === "matcha" && !localStorage.getItem("dsh-aiyayi-tts.serverEngine")) {
					matchaEnsureReady("replay").then(go, go);
					return;
				}
				go();
			} catch (error) {
				console.warn("dsh-aiyayi: 重听失败", error);
			}
		}
		/**
		 * 重播+补句+缓存（李浩 2026-12-05 规格）：
		 * ①切句得到"应有的完整句序列"；
		 * ②对账上次播放账本：只补漏句（按原文位置插回、已读句不重复）——选型=补句而非整条重读，
		 *   理由：账本本来就是"最近一次重播"的逐句成败，缺句通常是 0~2 句，整条重读会让
		 *   用户重复听十几句只为等一句，补句成本相同体验好一个量级；账本不存在（首次重播/
		 *   曾手动清空）时行为与旧完全一致=整条按序读，不引入新怪行为（验收③）。
		 * ③缓存预取：重播是重复听场景，全部句子尽早并行拉音频进缓存（命中=零网络），
		 *   挂 EDGE_PREFETCH 骨架之外的重播专用 fetch（重播整条已知，无需逐句窗口）；
		 *   播放端 pump 命中缓存直切 blob URL（规格②的"尽早"由此实现）。
		 */
		function replayWithLedger(text) {
			// 关键：先走 speak() 同一款清洗（cleanForSpeech），再切句——账本/缓存的指纹
			// 必须与播放路径（pump 对 item.text=清洗后句子）同源，否则对账永远失配。
			// cleanForSpeech 幂等（stripMarkdown/空白合并二过无变化），missing.join 后
			// speak() 再清洗一次仍是同一序列。
			const cleanFull = cleanForSpeech(text);
			if (!cleanFull) return;
			// 与 enqueueEdgeSentence 同一套切分（splitSentencesForSpeech 唯一事实源），此处只留序列做对账
			const sentences = splitSentencesForSpeech(cleanFull);
			// 对账：账本激活且有漏账 → 只补漏句；否则整条（旧行为）
			const prev = edgeLedgerActive ? edgeLedger.filter((r) => r.done && !r.ok) : [];
			let playText;
			if (prev.length && prev.length < sentences.length) {
				const missing = sentences.filter((s) => prev.some((r) => r.fpr === edgeFingerprint(s) && r.text === s));
				if (missing.length) {
					playText = missing.join("");
					console.warn("[aiyayi-tts] 重播补句", missing.length, "句:", missing.map((s) => s.slice(0, 12)).join(" / "));
				} else playText = cleanFull; // 账本句与本次切句对不上（文本变了）：保守整条
			} else playText = cleanFull;
			startPlaybackLedger(); // 本次重播重新记账（下次重播对账用）
			// 账本行注册：本条消息"应有的完整句序列"全部入账（ok=false 待定）；
			// 播放成功 ledgerMark(true)、封顶放弃/起播超时 ledgerMark(false)，对账才有据可查。
			for (const s of sentences) edgeLedger.push({ fpr: edgeFingerprint(s), text: s, ok: false, done: false });
			// 缓存预取（规格②"尽早"）：全部句并行会刷桥，封顶 3 路在飞；命中缓存零请求，
			// 未命中回填 blob 供 pump 直切——播放推进到那句时大概率已就位，未就位走流式兜底。
			{
				let idx = 0;
				const worker = async () => {
					while (idx < sentences.length) {
						const s = sentences[idx++];
						// 2026-12-23：matcha 重播预取走本地合成缓存（别去打晓晓桥）；edge 原路不变
						if (readEngine() === "matcha") { await matchaFetchToCache(s); continue; }
						if (!edgeCacheGet(edgeFingerprint(s))) await edgeFetchToCache(s);
					}
				};
				for (let i = 0; i < 3; i++) { void worker(); }
			}
			speak(playText); // 整条走 enqueueEdgeSentence 切句入队；播放中命中缓存的句零网络直切
		}
		/** 造重听按钮组件（React 由 registerReplaySlot 传入；messageId 缺失的 turn 不出按钮）。 */
		function makeReplayButton(React) {
			return function ReplayButton({ messageId, sessionId }) {
				const [, bump] = React.useState(0);
				React.useEffect(() => {
					const onChange = () => bump((n) => n + 1);
					playedListeners.add(onChange);
					return () => playedListeners.delete(onChange);
				}, []);
				if (!messageId) return null; // 被中断的 turn 等无 messageId 场景：不出按钮
				const played = isPlayed(messageId);
				const label = played ? "重听这条回复（已播过）" : "重听这条回复";
				return React.createElement("button", {
					type: "button",
					"aria-label": label,
					title: label,
					onClick: (event) => {
						event.stopPropagation();
						onReplayClick(messageId, sessionId, event.currentTarget);
					},
					style: {
						border: "none",
						background: played ? "rgba(125,160,255,0.20)" : "transparent",
						borderRadius: "6px",
						cursor: "pointer",
						fontSize: "14px",
						lineHeight: "1",
						padding: "6px",
						minWidth: "32px",
						minHeight: "32px",
						opacity: played ? "1" : "0.6",
					},
				}, "🔊");
			};
		}
		/**
		 * 注册重听按钮到官方槽 conversation.chat.assistant-actions（list/session，
		 * replaceRisk none）。槽由宿主 ui-chat 声明，inject 等到声明出现再执行；
		 * 热换装重叠期同 id（同 priority）重复注册会抛，退避重试等旧实例退场。
		 * @param ctx - 客户端根上下文。
		 * @param React - require("react") 结果。
		 */
		function registerReplaySlot(ctx, React) {
			const ReplayButton = makeReplayButton(React);
			ctx.effect(() => {
				let stopped = false;
				let attempts = 0;
				let disposeEntry = null;
				const register = () => {
					if (stopped) return;
					try {
						disposeEntry = ctx.slots.register({
							name: "conversation.chat.assistant-actions",
							id: "dsh-aiyayi/tts-replay",
							order: 30,
							inject: (sessionId) => ({ sessionId }),
						}, ReplayButton);
					} catch (error) {
						attempts += 1;
						if (attempts <= 10) setTimeout(register, 500);
						else console.warn("dsh-aiyayi: 重听按钮注册失败", error);
					}
				};
				const disposeInject = ctx.slots.inject("conversation.chat.assistant-actions", () => {
					register();
					// 声明方 effect 收尾时清理本实例的 entry（幂等）
					return () => { disposeEntry?.(); disposeEntry = null; };
				});
				return () => {
					stopped = true;
					disposeInject?.();
					disposeEntry?.();
					disposeEntry = null;
				};
			}, "dsh-aiyayi: tts replay button");
		}
		//#endregion

		//#region 客户端插件主体
		// 需要的客户端服务：sessions 由 @deepseek-ai/dsh-api-session-controller 提供；
		// slots 由 @deepseek-ai/dsh-client-ui-slots 提供（重听按钮注册用）。
		const inject = ["sessions", "slots"];
		/**
		* 挂载自动朗读：等 sessions 服务就绪后接线当前已知会话，
		* 并跟随会话清单变化补接新会话。
		* @param ctx - 客户端根上下文。
		* @returns 注入完成的 promise（模块系统会等它落定）。
		*/
		async function apply(ctx) {
			mountButton(() => {
				// 开关真源现读 localStorage，只有亲手点按钮才写 STORE_KEY（绝不缓存模块级快照）
				const on = !readEnabled();
				writeEnabled(on);
				refreshButton();
				if (on) {
					ensureControlBar(); refreshControlBar();
					// 晓晓桥懒拉起（2026-12-23）：开开关即探活，没起自动拉起；只 edge 引擎
					// 需要（系统引擎无服务依赖）。异步不阻塞开关本身；失败红闪⚠（沿用既有
					// 故障反馈语言 flashEdgeFault）+控制台留因。
					if (readEngine() === "edge") {
						// 开喇叭恢复补播：账上未播句按 FIFO 压回队首并 pump（关态期间队列原样保留）
						const recovered = ttsLedgerRequeue();
						if (recovered > 0) console.info("[aiyayi-tts] 开喇叭恢复补播:", recovered, "条未播句");
						ensureTtsBridge().then((r) => {
							if (r.ok) {
								if (!r.already) console.info("[aiyayi-tts] " + r.message);
							} else {
								console.warn("[aiyayi-tts] " + r.message);
								flashEdgeFault();
								reportTtsFault("晓晓服务不可达", r.message || "52123 桥未响应", "娅伊面板「朗读测试」点「启动/修复」");
							}
						}).catch((e) => {
							flashEdgeFault();
							reportTtsFault("晓晓服务不可达", e && e.message ? e.message : "52123 桥探测异常", "娅伊面板「朗读测试」点「启动/修复」");
						});
					}
					// matcha 就绪链懒拉起（2026-12-26 TTS-FIX-1226 对齐 edge 分支）：开开关即
					// 探 /tts/ready，没活经面板拉起 8737 并放行积压句——复用 matchaEnsureReady
					// 现成链（探活→vfEnsureAsr→pump），不造新机制；失败探针已带 UI 提示，这里控制台留因。
					else if (readEngine() === "matcha") {
						matchaEnsureReady("toggle-on").catch((e) => {
							console.warn("[aiyayi-tts] matcha 就绪链失败：" + (e && e.message || e));
						});
					}
				}
				else stopSpeaking(true); // 关喇叭=暂停：停当前播放但保留未播队列/账本，开时恢复补播
			});
			ensureControlBar();
			refreshControlBar();
			// matcha 刷新恢复链（2026-12-24 对齐晓晓 ensureTtsBridge）：刷新后引擎=本机TTS
			// 且开关开着 → 就绪探测+按需拉起 8737（顺带写 serverEngine 修细切开关失忆）。
			if (readEngine() === "matcha" && readEnabled()) {
				matchaProbe("刷新恢复：engine=matcha 开关开，启动就绪链");
				matchaEnsureReady("apply").catch(() => {});
			}
			// 验证/调试钩子：控制台 window.__aiyayiTts.speak("文本") 可直接触发一次朗读
			try {
				window.__aiyayiTts = { speak: (raw) => speak(raw) };
			} catch {}
			// 二期段1：语音输入按钮（voice-ph2 2026-12-21；2026-12-22 李浩两轮定版——
			// ①activity 槽被官方实验语音包 dsh-experimental-ui-voice-input 占用（single 槽
			// register 必抛错重试后放弃），且 1.34.7 的 activity 契约不供 inputActions，改浮动；
			// ②浮动按钮进朗读按钮拖拽容器（随拖拽走），长按出管理菜单开 8737 语音页）
			try {
				ensureVoiceFloatingButton(ctx);
			} catch (error) {
				console.warn("dsh-aiyayi: 语音输入浮动按钮挂载失败", error);
			}
			// 消息气泡重听喇叭（未发布 · 方案A）：哑窗口也注册——edge 引擎不依赖
			// speechSynthesis，且注册本身只是出按钮，不影响朗读链路。
			try {
				const React = require("react");
				if (React?.createElement && typeof ctx.slots?.inject === "function" && typeof ctx.slots?.register === "function") {
					registerReplaySlot(ctx, React);
				} else {
					console.warn("dsh-aiyayi: react/slots 服务缺失，重听按钮未注册");
				}
			} catch (error) {
				console.warn("dsh-aiyayi: react 不可用，重听按钮未注册", error);
			}
			ctx.effect(() => () => {
				stopSpeaking();
			}, "aiyayi-tts: stop speech on teardown");
			// vc85 ⑤：新建工作区对话框预填——MutationObserver 盯 dialog 挂载（防御式，
			// DOM 不合预期就静默不动）。挂在 apply 期，页面生命周期跟着模块系统走。
			try {
				if (typeof MutationObserver !== "undefined") {
					const wsMo = new MutationObserver(() => prefillWorkspaceDialog());
					wsMo.observe(document.documentElement, { childList: true, subtree: true });
					ctx.effect(() => () => { try { wsMo.disconnect(); } catch (e) { /* 静默 */ } },
						"aiyayi-ws-prefill: disconnect observer on teardown");
				}
			} catch (e) { /* 静默 */ }
			if (!ttsSupported()) return; // 哑窗口：朗读全链路（事件订阅）不启动
			await ctx.inject(["sessions"], (scope) => {
				const sessions = scope.sessions ?? scope.get?.("sessions");
				if (!sessions?.list || typeof sessions.binding !== "function") return;
				sessionsService = sessions; // 重听按钮按 messageId 取文本用
				const speakNow = (text) => speak(text);
				// 只接顶层会话（parentSessionId 为空），子智能体后台会话不念
				const wireVisible = () => {
					const state = sessions.list.getSnapshot();
					for (const id of state.ids ?? []) {
						const row = state.byId?.[id];
						if (row?.parentSessionId) continue;
						const binding = sessions.binding(id);
						if (binding?.eventSource) {
							wireSession(id, binding.eventSource, speakNow);
							wireStreamSession(id, binding.eventSource);   // 系统 TTS 分句
							edgeWireStreamSession(id, binding.eventSource); // edge 分句（1.21.0）
						}
					}
				};
				sessions.list.subscribe(wireVisible);
				wireVisible();
			});
		}
		//#endregion


		//#region vc85 ⑤ 新建工作区对话框预填起点（documentsDirectory 口径）
		// 背景（vc85 需求⑤，口径已定：不动引擎）：官方新建工作区目录对话框
		// （dsh-client-ui-directory-picker-browse）打开时 list(undefined)，服务端
		// resolve(undefined→homedir())——proot 里 homedir()=/root，起点又深又空。
		// 引擎自带的 documentsDirectory 配置（dsh-api-workspace-controller
		// WorkspaceController.Config）才是第一用意的起点，但改它=动引擎（deploy
		// 手重写 config，改了也会被抹）——本注入改走前端路：对话框挂上后把路径
		// 输入框预填成"首用工作区目录"（workspace.initializeDefault 幂等返回的
		// default workspace 目录，即 documentsDirectory/deepseek-harness/default-workspace）。
		// 防御式写法（简报红线）：DOM 找不到目标=静默不动（对话框结构变了也别炸页面）；
		// 只在框初次打开时填一次，用户手改后绝不覆盖。
		// 上游 ui-directory-picker-browse patch（改 list(undefined) 语义）不在本版范围。
		const WS_PREFILL_KEY = "dsh-aiyayi-ws-prefill.path"; // 预填值缓存（会话间复用，避免重复 RPC）
		function prefillWorkspaceDialog() {
			try {
				// 只认"选择工作区目录"对话框（browse picker 的标题串，中英两语都接）
				const headings = Array.from(document.querySelectorAll(
					'[role="dialog"] h1, [role="dialog"] h2, [role="dialog"] [class*="title"]'));
				const dlg = headings.map((h) => h.closest('[role="dialog"]'))
					.find((d) => d && /选择工作区目录|Select Workspace Directory/.test(d.textContent || ""));
				if (!dlg) return;
				if (dlg.dataset.aiyayiWsPrefilled === "1") return; // 本框已处理
				// 路径输入框：browse picker 的编辑路径 input（placeholder=编辑路径/Edit path）
				const input = dlg.querySelector('input[placeholder*="编辑路径"], input[placeholder*="Edit path"]')
					|| dlg.querySelector('input[type="text"]');
				if (!input) return; // DOM 形制变了：静默不动
				const fill = (value) => {
					if (!value) return;
					dlg.dataset.aiyayiWsPrefilled = "1";
					const proto = input instanceof HTMLInputElement ? window.HTMLInputElement.prototype : null;
					const setter = proto ? Object.getOwnPropertyDescriptor(proto, "value")?.set : null;
					if (setter) setter.call(input, value); else input.value = value;
					input.dispatchEvent(new window.Event("input", { bubbles: true }));
					input.dispatchEvent(new window.Event("change", { bubbles: true }));
				};
				const cached = localStorage.getItem(WS_PREFILL_KEY);
				if (cached) { fill(cached); return; }
				// 首次：向引擎要首用工作区目录（workspace.initializeDefault 幂等——
				// 已初始化过就原样返回现有 default workspace 的目录，不建文件不建会话）
				Promise.resolve((function () {
					try {
						return ctx.workspaces?.initializeDefault?.();
					} catch (e) { return null; }
				})()).then((ws) => {
					const path = ws && typeof ws.path === "string" ? ws.path : "";
					if (!path) return; // 拿不到（未登录/RPC 缺）就静默：保持官方默认起点
					try { localStorage.setItem(WS_PREFILL_KEY, path); } catch (e) { /* 存不了就算了 */ }
					fill(path);
				}).catch(() => { /* 静默：预填是增益不是依赖 */ });
			} catch (e) { /* 任何异常都静默：绝不影响对话框本体 */ }
		}
		//#endregion vc85 ⑤

		//#region 免提语音输入按钮（二期段1：GUI 正装 conversation.input.activity）
		// 2026-12-21 voice-ph2：语音按钮正装进输入框区域，与朗读按钮同包=语义同类。
		// 槽契约（源码 ui-conversation/src/client/contract/slots.ts:363-368 + input.ts:277-306）：
		//   component 拿 props { sessionId, inputActions, locked, onActiveChange }
		//   inputActions.captureInsertion() -> TokenSpan
		//   inputActions.insertText(text, span) -> boolean（不触发发送）
		//   inputActions.setDraft(text) / submit()
		// 音频链：裸 getUserMedia 48k -> AudioContext 收集 Float32 -> 停止时重采样16k+WAV
		//   -> POST http://127.0.0.1:8737/asr（一期三层闸：TenVAD/声纹门禁/SenseVoice）
		//   -> insertText 落草稿（不自动发，自动发留 TODO 开关）。复用一期 index.html 的
		//   resampleTo16k/encodeWav/最短段1.2s/纯标点≤1汉字丢弃 口径。
		const VF_ASR_ORIGIN = localStorage.getItem("aiyayi-voice.asr-origin") || "http://127.0.0.1:8737";
		// 管理菜单开关（2026-12-22）：localStorage 持久化，key 前缀 aiyayi-voice.* 与 asr-origin 同风格
		const VF_AUTO_DELIVER_KEY = "aiyayi-voice.autodeliver"; // on=转写后经 /deliver 直投主会话
		const VF_FOCUS_MODE_KEY = "aiyayi-voice.focusmode";      // on=专注模式（门禁开），off=交流模式
		let vfLastBargein = false;                               // 插话模式最后已知态（真源=8737 /voice/config，打开菜单现读校正）
		// 当前会话判定（2026-12-23 李浩口径：语音投「点麦克风时的当前会话」）：sessions
		// 服务快照里 retainedBy.mainView > 0 的行=主视图正显示的会话——取法照官方
		// open-in-app（dsh-client-ui-open-in-app src/client/index.ts:81 的 target() 模板，
		// 同引擎同快照同字段，非自造协议）。拿不到（哑窗口/快照空）返回空串→后端回退。
		function vfCurrentSessionId() {
			try {
				const snap = sessionsService?.list?.getSnapshot?.();
				const row = Object.values(snap?.byId ?? {}).find((r) => (r?.retainedBy?.mainView ?? 0) > 0);
				return row?.id ? String(row.id) : "";
			} catch { return ""; }
		}
		function vfReadFlag(key, dflt) {
			try {
				const v = localStorage.getItem(key);
				if (v === "1") return true;
				if (v === "0") return false;
				return dflt;
			} catch { return dflt; }
		}
		function vfWriteFlag(key, on) {
			try { localStorage.setItem(key, on ? "1" : "0"); } catch {}
		}
		const VF_MIN_SEG_SEC = 1.2;
		// 一期 index.html 同口径（11:27 起）：纯标点或 ≤1 汉字的段直接丢弃
		function vfLooksLikeNoise(text) {
			const t = String(text || "").replace(/<\|[^|]*\|>/g, "").trim();
			if (!t) return true;
			const han = (t.match(/[\u4e00-\u9fff]/g) || []).length;
			if (han <= 1 && t.length <= 2) return true; // 单字/标点幻觉
			if (/^[\s\p{P}\p{S}]+$/u.test(t)) return true; // 纯标点/符号
			return false;
		}
		function vfResampleTo16k(f32, srcRate) {
			if (srcRate === 16000) return f32;
			const nOut = Math.round(f32.length * 16000 / srcRate);
			const out = new Float32Array(nOut);
			const ratio = f32.length / nOut;
			for (let i = 0; i < nOut; i++) {
				const x = i * ratio;
				const i0 = Math.floor(x), i1 = Math.min(i0 + 1, f32.length - 1);
				out[i] = f32[i0] + (f32[i1] - f32[i0]) * (x - i0);
			}
			return out;
		}
		/** 发送前能量裁剪（12-25 李浩验收单：🎤段头静音 1.85-4.65s/尾 1.3-1.5s，
		 *  管理页 silero 链头尾 0-0.1s——能量 VAD 的段边界天生带余量，发送前裁掉。
		 *  50ms 窗 rms + 自适应阈值（峰值×0.05、地板 0.006，防小声被裁）；头留 0.25s
		 *  防吞短促字头（"喂"），尾留 0.3s 收尾；全静音不动（下游 minSec 兜底）。 */
		function vfTrimSilence(f32, rate) {
			const win = Math.max(1, Math.round(rate * 0.05));
			const nWin = Math.floor(f32.length / win);
			if (nWin < 3) return f32;
			let peak = 0;
			const rmsArr = new Array(nWin);
			for (let w = 0; w < nWin; w++) {
				let sum = 0;
				const off = w * win;
				for (let i = 0; i < win; i++) { const v = f32[off + i]; sum += v * v; }
				const rms = Math.sqrt(sum / win);
				rmsArr[w] = rms;
				if (rms > peak) peak = rms;
			}
			const thr = Math.max(0.006, peak * 0.05);
			let first = -1, last = -1;
			for (let w = 0; w < nWin; w++) {
				if (rmsArr[w] > thr) { if (first < 0) first = w; last = w; }
			}
			if (first < 0) return f32; // 全静音：不裁，下游未成句丢弃兜底
			const headKeep = Math.round(rate * 0.25);
			const tailKeep = Math.round(rate * 0.3);
			let start = Math.max(0, first * win - headKeep);
			let end = Math.min(f32.length, (last + 1) * win + tailKeep);
			if (end - start >= f32.length) return f32; // 裁无可裁
			return f32.slice(start, end);
		}
		function vfEncodeWav(f32, rate) {
			const n = f32.length, buf = new ArrayBuffer(44 + n * 2), v = new DataView(buf);
			const wr = (off, s) => { for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i)); };
			wr(0, "RIFF"); v.setUint32(4, 36 + n * 2, true); wr(8, "WAVE");
			wr(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
			v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true);
			v.setUint16(34, 16, true);
			wr(36, "data"); v.setUint32(40, n * 2, true);
			for (let i = 0; i < n; i++) {
				const s = Math.max(-1, Math.min(1, f32[i]));
				v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
			}
			return new Blob([buf], { type: "audio/wav" });
		}
		/** 会话级录音状态（activity 槽单占位，同一时刻只服务一个会话）。 */
		const vfRecordings = new Map(); // sessionId -> { mediaStream, ctx, chunks, levelTimer, startedAt }
		// 2026-12-24 症状二：已消费段（chunks 数组标识）→ 已处理标记；跨手动/免提双链幂等。
		const vfDeliveredChunks = new WeakMap();
		// ===== silero 对齐版（12-25 李浩定"同源"：同一模型同一逻辑，非行为近似）=====
		// 资产从 8737 /vendor/ 跨源懒加载（ACAO 已放行）：点🎤首拉 ≈12MB（本机秒级，
		// HTTP 缓存后二次≈0），GUI 首开零增量。加载失败/20s 哑火回退能量 VAD 链。
		let vfSileroVad = null;        // AudioNodeVAD 实例（免提激活中）
		const vfSileroState = { lib: null, failed: false, loading: null, probPeak: 0 };
		function vfLoadScript(url) {
			return new Promise((resolve, reject) => {
				const s = document.createElement("script");
				s.src = url; s.async = true;
				s.onload = () => resolve();
				s.onerror = () => reject(new Error("脚本加载失败 " + url));
				document.head.appendChild(s);
			});
		}
		async function vfEnsureSilero() {
			if (vfSileroState.lib) return vfSileroState.lib;
			if (vfSileroState.failed) return null;
			if (!vfSileroState.loading) {
				vfSileroState.loading = (async () => {
					try {
						if (!window.ort) await vfLoadScript(VF_ASR_ORIGIN + "/vendor/ort.min.js");
						if (!window.vad) await vfLoadScript(VF_ASR_ORIGIN + "/vendor/vad.bundle.min.js");
						if (window.ort && ort.env && ort.env.wasm) {
							ort.env.wasm.wasmPaths = VF_ASR_ORIGIN + "/vendor/";
							ort.env.wasm.numThreads = 1; // 单线程，规避移动端 SharedArrayBuffer 依赖（同管理页）
						}
						vfSileroState.lib = window.vad || null;
					} catch (e) {
						vfSileroState.failed = true;
						console.warn("dsh-aiyayi: silero 资产加载失败，回退能量 VAD", e);
					}
					return vfSileroState.lib;
				})();
			}
			return vfSileroState.loading;
		}

		function vfStopRecording(sessionId) {
			const rec = vfRecordings.get(sessionId);
			if (!rec) return null;
			vfRecordings.delete(sessionId);
			try { rec.mediaStream.getTracks().forEach((t) => t.stop()); } catch (e) {}
			try { rec.ctx.close(); } catch (e) {}
			if (rec.levelTimer) clearInterval(rec.levelTimer);
			return rec;
		}
		/** 从 AudioContext 收集的 Float32 段拼合。 */
		function vfConcatF32(chunks) {
			let total = 0;
			for (const c of chunks) total += c.length;
			const out = new Float32Array(total);
			let off = 0;
			for (const c of chunks) { out.set(c, off); off += c.length; }
			return out;
		}
		/** 懒拉起 ASR 服务（2026-12-22 建，2026-12-24 开箱化改链）：引擎 GUI 页探活
		 * 8737 失败时经引擎端点 GET /api/aiyayi/voice-ensure 拉起（引擎进程有
		 * child_process，同源免跨源；逻辑在 lib/voice-ensure.js：依赖自检→spawn
		 * 包内 asr_server.py→等 /health；缺模型触发 8737 下载链）。VF_ASR_PANEL_ORIGIN
		 * 指的面板 /api/asr/start 保留为端点 404/未注册时的回退（老引擎兼容）。
		 * 返回 {ok, message, already?, downloading?, unsupported?}：
		 * ok=true=8737 已活可直接走原录音流程；downloading=服务已起模型在补；
		 * unsupported=此环境无 python，如实报不硬撑。 */
		const VF_ASR_PANEL_ORIGIN = (() => {
			const ov = localStorage.getItem("aiyayi-voice.panel-origin");
			if (ov) return ov.replace(/\/$/, "");
			// 宿主引擎端口自适应（生产 3090 → 面板 3093；自测引擎 3092 → 面板 3091）
			const enginePort = (window.location.port && window.location.port !== "443" && window.location.port !== "80")
				? Number(window.location.port) : 0;
			const panelPort = enginePort === 3092 ? 3091 : 3093;
			return "http://127.0.0.1:" + panelPort;
		})();
		async function vfAsrHealth() {
			const ctl = new AbortController();
			const tmr = setTimeout(() => ctl.abort(), 1500); // 快速探活：500ms 级，不拖慢按钮
			try {
				const r = await fetch(VF_ASR_ORIGIN + "/health", { signal: ctl.signal, cache: "no-store" });
				return r.ok;
			} catch (e) {
				return false;
			} finally {
				clearTimeout(tmr);
			}
		}
		async function vfEnsureAsr(setStatus) {
			// ① 快路径：8737 已活 → 零额外开销
			if (await vfAsrHealth()) return { ok: true, already: true, message: "" };
			// ② 探活失败 → 引擎端点拉起（幂等状态机：依赖自检→spawn→等 /health ≤60s）
			setStatus("语音服务启动中…", "ok");
			let ensure = null;
			try {
				const r = await fetch("/api/aiyayi/voice-ensure", { cache: "no-store" });
				if (r.ok) {
					const ct = r.headers.get("content-type") || "";
					if (ct.includes("application/json")) ensure = await r.json();
				}
			} catch (e) { /* 网络层失败落回退 */ }
			if (!ensure || typeof ensure.phase !== "string") {
				// 回退旧链：面板 /api/asr/start（老引擎/端点未注册时兜底）
				setStatus("经面板通道拉起语音服务…", "ok");
				let panelOk = false, panelMsg = "";
				try {
					const pctl = new AbortController();
					const ptmr = setTimeout(() => pctl.abort(), 10000);
					const pr = await fetch(VF_ASR_PANEL_ORIGIN + "/api/asr/start", {
						method: "POST", signal: pctl.signal, cache: "no-store",
					});
					clearTimeout(ptmr);
					const pj = await pr.json().catch(() => ({}));
					panelOk = !!(pj && pj.ok);
					panelMsg = (pj && (pj.message || pj.error)) || ("HTTP " + pr.status);
				} catch (e) {
					panelMsg = e && e.message ? e.message : String(e);
				}
				if (!panelOk) {
					return { ok: false, message: "服务拉起失败：" + panelMsg };
				}
				// ③ 轮询 /health 直到活（预热约 2s，最多 15s）
				for (let i = 0; i < 15; i++) {
					if (await vfAsrHealth()) return { ok: true, already: false, message: panelMsg };
					await new Promise((res) => setTimeout(res, 1000));
				}
				return { ok: false, message: "拉起已执行但 15s 内未就绪：" + panelMsg };
			}
			// ④ 引擎端点状态机映射（业务态全 200）
			if (ensure.phase === "ready") {
				return { ok: true, already: /已在运行/.test(ensure.message || ""), message: ensure.message || "" };
			}
			if (ensure.phase === "downloading") {
				return { ok: false, downloading: true, message: ensure.message || "模型下载中" };
			}
			if (ensure.phase === "unsupported") {
				return { ok: false, unsupported: true, message: ensure.message || "此环境不支持语音输入" };
			}
			return { ok: false, message: ensure.message || "语音服务未能就绪" };
		}

		/** 录音完成后：转写 + insertText 落草稿。 */
		async function vfTranscribeAndInsert(sessionId, rec, inputActions, setStatus, opts) {
			// 2026-12-24 症状二修复（重复落草稿）：同一段 Float32 引用只允许落一次
			// 草稿/投一次——无论上游把同段调度几遍（toggle 竞态/双链同收/重试重放），
			// 结果幂等。键=chunks 数组标识，弱表不拦内存。
			try {
			if (rec && rec.chunks && rec.chunks.length) {
				if (vfDeliveredChunks.has(rec.chunks)) return;
				vfDeliveredChunks.set(rec.chunks, 1);
			}
				// opts.minSec：免提 VAD 断出的短段用 0.4s（默认仍 1.2s，手动录音口径不变）
				const minSec = opts && typeof opts.minSec === "number" ? opts.minSec : VF_MIN_SEG_SEC;
				const f32 = vfConcatF32(rec.chunks);
				const srcRate = rec.srcRate || (rec.ctx && rec.ctx.sampleRate) || 48000;
				const durSec = f32.length / srcRate;
				if (durSec < minSec) {
					setStatus("未成句丢弃（" + durSec.toFixed(2) + "s < " + minSec.toFixed(1) + "s）", "err");
					return;
				}
				setStatus("转写中…");
				const f32Trim = vfTrimSilence(f32, srcRate); // 12-25 发送前能量裁剪（头尾静音）
				const wav = vfEncodeWav(vfResampleTo16k(f32Trim, srcRate), 16000);
				let r, j = {};
				try {
					r = await fetch(VF_ASR_ORIGIN + "/asr", { method: "POST", body: wav });
				} catch (netErr) {
					// bug3（李浩 07:29 能量动但无提示）：fetch 网络层失败（服务没起=连接拒绝/
					// DNS 失败/超时）原本被外层 catch 捕获后 setStatus 了，但录音态 UI 被
					// 40px 父按钮裁掉看不见=实际静默。显式带原因报出来，别吞。
					// 2026-12-22 懒拉起（2026-12-24 改链）：探活失败经引擎端点
					// /api/aiyayi/voice-ensure 拉起服务，成功则重试一次。
					const why0 = netErr && netErr.message ? netErr.message : String(netErr);
					const ensure = await vfEnsureAsr(setStatus);
					if (ensure.ok) {
						try {
							r = await fetch(VF_ASR_ORIGIN + "/asr", { method: "POST", body: wav });
						} catch (retryErr) {
							const why = retryErr && retryErr.message ? retryErr.message : String(retryErr);
							setStatus("ASR 连不上（" + why + "）——服务拉起后仍失败", "err");
							return;
						}
					} else if (ensure.downloading) {
						setStatus("语音服务已启动，模型下载中（" + ensure.message + "）——完成后再说一次", "err");
						return;
					} else if (ensure.unsupported) {
						setStatus(ensure.message, "err");
						return;
					} else {
						setStatus("ASR 连不上（" + why0 + "）——" + ensure.message, "err");
						return;
					}
				}
				j = await r.json().catch(() => ({}));
				if (!r.ok) {
					if (r.status === 403 && j.rejected === "tenvad") {
						setStatus("段结构复核未过（可能断在中间/过短），已丢弃", "err");
					} else if (r.status === 403 && j.rejected === "voice") {
						const hintMsg = j.hint === "deny_list"
							? "这个声音在禁言名单里"
							: j.hint === "no_profile"
								? "声纹库里还没登记，先去声纹管理注册吧"
								: j.hint === "profile_error"
									? "声纹库文件损坏（" + (j.error || "读取失败") + "）——为安全已拒绝所有语音，去声纹管理页检查或恢复备份"
									: "这句听着不像你~ 若是你说的，去声纹管理多录几条样本或调低阈值";
						setStatus(hintMsg + (j.score != null ? "（score=" + j.score + "）" : ""), "err");
					} else {
						// 非 403 的非 200（503=模型没就绪/500=服务内部错）：带状态码+响应摘要
						const snippet = j && (j.error || j.rejected) ? "（" + (j.error || j.rejected) + "）" : "";
						setStatus("ASR 失败 HTTP " + r.status + snippet, "err");
					}
					return;
				}
				const text = String(j.text || "");
				if (vfLooksLikeNoise(text)) {
					// 2026-12-22 修复低音量场景：原为静默丢弃（李浩表现为"说了没反应"）。
					// 转写只剩句号/空多半是收音音量过低（VAD 只检出零点几秒语音），
					// 必须给显式提示引导用户靠近麦克风/放大声，别再无声吞掉。
					setStatus("检测到语音太短或太小，请靠近麦克风或说话更大声些", "err");
					return;
				}
				// 自动投送（2026-12-22 李浩追加）：开=转写后直接经后端 /deliver 投主会话
				// （不落草稿），投递失败回退落草稿（话不能丢）；关=原落草稿行为。
				// 后端无此开关（/asr 只转写，/deliver 是独立路由），归属客户端决策，
				// 状态存 localStorage（aiyayi-voice.autodeliver），随每次转写生效。
				// 2026-12-23 定向投递：带「点麦克风那一刻的当前会话」id（body 优先 +
				// X-Target-Session header 兜底），后端显式 id 优先、无 id 才回退挑选；
				// 失败文案带后端原因（投递失败不许静默——403 静默吞是修过的 bug）。
				if (vfReadFlag(VF_AUTO_DELIVER_KEY, false)) {
					// 目标会话口径（2026-12-26 改）：投递前现读当前激活会话（vfCurrentSessionId，
					// 与官方 open-in-app target() 同源、同步零 IO），替换 12-23「点麦克风时快照」；
					// 快照降级为兜底；拿不到再走 PC vfGuiSessionInfo / Android 不带 targetSession 回退。
					const sessOf = (v) => (typeof v === "string" && v.startsWith("session-") ? v : "");
					// 2026-12-28 修"插话没用"主根因：旧判机写死 port 3092/3091，引擎换线
					// 跑 3090 后手机 GUI 被误判成 PC → 走同源直投且 mode 写死 "queue"，
					// 8737 的插话开关/判定整层被绕过（12-27 实诊日志：22 点段零 POST /deliver）。
					// 改按 UA 判（壳层 WebView 与手机浏览器 UA 均含 "Android"），端口仅兜底。
					const isAndroid = /Android/i.test(navigator.userAgent)
						|| window.location.port === "3092" || window.location.port === "3091";
					if (!isAndroid) {
						// PC：已鉴权 GUI 同源直投，token/cookie 绝不交给 8737
						try {
							const targetSession = sessOf(vfCurrentSessionId()) || sessOf(sessionId) || sessOf(rec && rec.sessionId)
								|| (await vfGuiSessionInfo()).sessionId;
							// 2026-12-26 修 PC 自动投送丢身份标签：同源直投绕过 /deliver，
							// 在客户端补服务端同格式 [语音·身份] 前缀（asr_server.py:2305）。
							// 专注模式得 [语音·李浩] <文本>，无 speaker 得 [语音·未知] <文本>；
							// 落草稿兜底（insertText）仍保持裸文本，标签只属投递文本。
							const spk = String(j.speaker || "").slice(0, 24);
							const label = "[语音·" + (spk || "未知") + "] ";
							// 2026-12-28 插话直投：mode 不再写死 queue——现探 8737 /voice/config
							// 的 bargein（开=steer，探不到/超时回 queue 兜底，语音链不因 8737 挂而断）；
							// 投递前 stopSpeaking()：插话即停朗读做成投递副作用（打断长文朗读体感）。
							try { stopSpeaking(); } catch (_) {}
							const bargeinMode = await fetch(VF_ASR_ORIGIN + "/voice/config", { cache: "no-store" })
								.then((r) => (r.ok ? r.json() : null))
								.then((cfg) => (cfg && cfg.bargein === true ? "steer" : "queue"))
								.catch(() => "queue");
							const dj = await vfGuiPrompt(label + text, targetSession, bargeinMode);
							if (dj.ok) { setStatus("已投送当前会话", "ok"); return; }
							setStatus("自动投送未收（" + (dj.error || "HTTP " + dj.status
								+ "·accepted=" + String(dj.accepted)) + "），改落草稿", "err");
						} catch (e) {
							setStatus("自动投送通道异常（" + (e && e.message ? e.message : String(e)) + "），改落草稿", "err");
						}
					} else try {
						const targetSession = sessOf(vfCurrentSessionId()) || sessOf(sessionId) || sessOf(rec && rec.sessionId);
						// 2026-12-28：插话即停朗读同步挂上 Android 分支（走 8737 /deliver 时
						// mode 由服务端 bargein 裁决，客户端只管先停喇叭）。
						try { stopSpeaking(); } catch (_) {}
						const dr = await fetch(VF_ASR_ORIGIN + "/deliver", {
							method: "POST",
							headers: {
								"Content-Type": "application/json",
								...(targetSession ? { "X-Target-Session": targetSession } : {}),
								// 2026-12-24 症状一修复：带上页面自身 origin，ASR 服务按请求
								// 现选引擎 base+token——服务进程 env 没有提示链时（面板/独立
								// 重启场景）旧逻辑回退挑到 3090 的 cfg，投递全 500 refused。
								"X-Engine-Origin": window.location.origin,
							},
							body: JSON.stringify({
								text, speaker: String(j.speaker || ""),
								engineOrigin: window.location.origin,
								...(targetSession ? { targetSession } : {}),
							}),
						});
						const dj = await dr.json().catch(() => ({}));
						if (dr.ok && dj.ok && dj.delivered && dj.delivered.accepted === true) {
							const to = targetSession ? "当前会话" : "最新会话（回退）";
							setStatus("已投送" + to, "ok");
							return;
						}
						// accepted!==true 不算成功（引擎裁决未过：会话不存在/agent-busy/裸
						// UUID 等）——文案带原因与 accepted 值，不许静默当投成功（403 静默
						// 吞是修过的 bug，2026-12-23 A3 证据：不存在会话 HTTP 200 accepted=null）。
						const why = dj && (dj.error || dj.rejected) ? "：" + (dj.error || dj.rejected) : "";
						const accTxt = dj.delivered && dj.delivered.accepted !== true
							? "·引擎未确认 accepted=" + String(dj.delivered.accepted) : "";
						setStatus("自动投送未收（HTTP " + dr.status + why + accTxt + "），改落草稿", "err");
					} catch (e) {
						setStatus("自动投送通道异常（" + (e && e.message ? e.message : String(e)) + "），改落草稿", "err");
					}
				}
				const span = inputActions.captureInsertion();
				if (!inputActions.insertText(text, span)) {
					// 草稿已被改动：暂存 + 提示，等用户手动重试（二期留 TODO 自动重试）
					setStatus("草稿已变动，转写未插入", "err");
					return;
				}
				setStatus("已插入草稿（不自动发）", "ok");
			} catch (e) {
				setStatus("转写失败: " + (e && e.message ? e.message : String(e)), "err");
			}
		}
		/** 创建语音按钮组件（React）。 */
		function makeVoiceInputButton(React) {
			return function VoiceInputButton({ sessionId, inputActions, locked, onActiveChange }) {
				const [recording, setRecording] = React.useState(false);
				const [status, setStatus] = React.useState(null); // {text, kind}
				const [level, setLevel] = React.useState(0); // 0-1 RMS 指示
				const recRef = React.useRef(null);
				const levelTimerRef = React.useRef(null);
				const statusTimerRef = React.useRef(null);
				const cleanup = React.useCallback(() => {
					if (recRef.current) {
						const rec = vfStopRecording(sessionId);
						recRef.current = null;
						if (levelTimerRef.current) { clearInterval(levelTimerRef.current); levelTimerRef.current = null; }
						setLevel(0);
						if (rec) void vfTranscribeAndInsert(sessionId, rec, inputActions, (t, k) => {
							setStatus({ text: t, kind: k });
							if (statusTimerRef.current) clearTimeout(statusTimerRef.current);
							// bug3：错误行给 8s（6s 对"连不上+起服务指引"这类长文案太短）
							statusTimerRef.current = setTimeout(() => setStatus(null), k === "err" ? 8000 : 4000);
						});
					}
					setRecording(false);
				}, [sessionId, inputActions]);
				React.useEffect(() => {
					onActiveChange(recording);
					if (!recording) return () => {};
					let cancelled = false;
					let chunks = [];
					let mediaStream = null;
					let audioCtx = null;
					const start = async () => {
						try {
							// 2026-12-22 修复收音音量过低：开 AGC 把小声拉上来（原 false 致 VAD
							// 只检出 0.29s、ASR 只剩句号），关 NS（人声被压小），保留回声消除。
							// 低音量场景专用，别改回 autoGainControl:false + noiseSuppression:true。
							mediaStream = await navigator.mediaDevices.getUserMedia({
								audio: { autoGainControl: true, echoCancellation: true, noiseSuppression: false },
							});
							if (cancelled) { mediaStream.getTracks().forEach((t) => t.stop()); return; }
							audioCtx = new (window.AudioContext || window.webkitAudioContext)();
							const src = audioCtx.createMediaStreamSource(mediaStream);
							const analyser = audioCtx.createAnalyser();
							analyser.fftSize = 512;
							src.connect(analyser);
							// 收集 PCM（16k 在 encode 时再重采样；这里存原始 Float32）
							const proc = audioCtx.createScriptProcessor(4096, 1, 1);
							proc.onaudioprocess = (ev) => {
								chunks.push(new Float32Array(ev.inputBuffer.getChannelData(0)));
							};
							src.connect(proc);
							proc.connect(audioCtx.destination);
							const lvl = new Uint8Array(analyser.frequencyBinCount);
							levelTimerRef.current = setInterval(() => {
								analyser.getByteFrequencyData(lvl);
								let sum = 0;
								for (let i = 0; i < lvl.length; i++) sum += lvl[i];
								setLevel(Math.min(1, sum / (lvl.length * 255) * 2));
							}, 120);
							recRef.current = {
								mediaStream, ctx: audioCtx, chunks,
								startedAt: Date.now(), levelTimer: levelTimerRef.current,
							};
							vfRecordings.set(sessionId, recRef.current);
							setStatus({ text: "收音中…", kind: "ok" });
						} catch (e) {
							setStatus({ text: "麦克风不可用: " + (e && e.message ? e.message : String(e)), kind: "err" });
							setRecording(false);
						}
					};
					void start();
					return () => {
						cancelled = true;
						if (levelTimerRef.current) { clearInterval(levelTimerRef.current); levelTimerRef.current = null; }
					};
				}, [recording, sessionId, inputActions, onActiveChange]);
				React.useEffect(() => () => {
					if (statusTimerRef.current) clearTimeout(statusTimerRef.current);
				}, []);
				const btnStyle = {
					border: "none", background: "transparent", cursor: "pointer",
					fontSize: "16px", lineHeight: "1", padding: "4px 6px", minWidth: "28px",
					opacity: locked ? "0.4" : "1",
				};
				// bug5 根因②（李浩 08:02 点 🎤 后图标消失）：idle 分支 return 🎤 按钮、
				// recording 分支只 return portal 面板——host 里的图标被条件卸载。改为
				// 任何状态都渲染图标元素。
				// 2026-12-22 李浩反馈：录音态的独立声量条+⏹停止按钮冗余——UI 收敛到
				// 麦克风按钮自身一体：录音中图标变红+外圈扩散光环，二次点击同一颗按钮停止，
				// 不再创建任何浮动面板/声量条/停止按钮。本组件当前未注册（activity 槽被官方
				// 实验语音包占用，见 registerVoiceInputSlot 注释），保留备查并同语义收敛。
				// 菜单触发（2026-12-22 李浩追加，与原生路径 ensureVoiceFloatingButton 同语义）：
				// 右键（onContextMenu）或长按（pointerdown 500ms）才出管理菜单，单击只 toggle 录音。
				const pressTimerRef = React.useRef(null);
				const longPressedRef = React.useRef(false);
				const menuOpenedAtRef = React.useRef(0);
				React.useEffect(() => () => {
					if (pressTimerRef.current) { clearTimeout(pressTimerRef.current); pressTimerRef.current = null; }
				}, []);
				const onPointerDown = (ev) => {
					if (ev.button !== 0) return;
					const sx = ev.clientX, sy = ev.clientY;
					longPressedRef.current = false;
					// 500ms：菜单 timer——已开则不再动（原生 contextmenu 先到开了菜单时，
					// 无条件再开会把刚开的菜单 toggle 关掉=闪退，与原生路径同口径）
					pressTimerRef.current = setTimeout(() => {
						pressTimerRef.current = null;
						longPressedRef.current = true;
						if (Date.now() - menuOpenedAtRef.current < 800 && document.getElementById("dsh-aiyayi-voice-menu")) return;
						menuOpenedAtRef.current = Date.now();
						openVoiceManageMenu();
					}, 500);
					const cancel = () => {
						if (pressTimerRef.current) { clearTimeout(pressTimerRef.current); pressTimerRef.current = null; }
						window.removeEventListener("pointermove", onMove);
						window.removeEventListener("pointerup", cancel);
						window.removeEventListener("pointercancel", cancel);
					};
					const onMove = (e2) => { if (Math.hypot(e2.clientX - sx, e2.clientY - sy) > 8) cancel(); };
					window.addEventListener("pointermove", onMove);
					window.addEventListener("pointerup", cancel);
					window.addEventListener("pointercancel", cancel);
				};
				const onContextMenu = (ev) => {
					ev.preventDefault();
					const recent = Date.now() - menuOpenedAtRef.current < 800;
					if (recent && document.getElementById("dsh-aiyayi-voice-menu")) return;
					menuOpenedAtRef.current = Date.now();
					if (pressTimerRef.current) { clearTimeout(pressTimerRef.current); pressTimerRef.current = null; }
					openVoiceManageMenu();
				};
				const icon = React.createElement("button", {
					type: "button",
					className: recording ? "dsh-aiyayi-voice-rec-recording" : "",
					title: recording ? "录音中…（再点一次停止）" : "语音输入（阿依娅伊）·右键/长按进管理",
					"aria-label": "语音输入",
					disabled: locked,
					onPointerDown,
					onContextMenu,
					onClick: (ev) => {
						// 2026-12-22 退出兜底（同原生路径）：click 前清残留菜单 timer，
						// 防幽灵 timer 到点弹菜单/（升级版）复活录音，退出路径必清干净。
						if (pressTimerRef.current) { clearTimeout(pressTimerRef.current); pressTimerRef.current = null; }
						// 右键/长按已开菜单：抑制随后的 click，别误开录音 toggle
						if (longPressedRef.current) {
							longPressedRef.current = false;
							ev.preventDefault();
							return;
						}
						if (recording) { cleanup(); }
						else { setStatus(null); setRecording(true); }
					},
					style: Object.assign({}, btnStyle, recording ? {
						color: "var(--dsw-alias-state-error-primary, #e53935)",
						opacity: "1",
					} : {}),
				}, recording ? "🎤" : "🎤");
				return icon;
			};
		}
		/** bug4 已收敛（2026-12-22 UI 冗余删除）：录音态不再出独立面板，portal 出口随之移除。
		 * 此前面板的 createPortal 出口在此。 */
		//#region 二期段1：语音输入浮动按钮（2026-12-22 改挂朗读按钮旁；同日李浩再定：进朗读按钮容器随拖拽走，长按出管理菜单）
		// 官方 activity 槽被 dsh-experimental-ui-voice-input 占用（single 槽 register 抛错），
		// 且其契约不供 inputActions；改走朗读按钮同款浮动路径。李浩 07:13 拍板：🎤 不再独立
		// 悬浮，直接挂进朗读按钮 dsh-aiyayi-tts-toggle 内部（absolute 叠在圆钮上方），拖拽/
		// resize/跟随全链自动同步（syncCompanionPos 已管引擎菜单和控制条，把 host 加进去即可）；
		// 长按 🎤 600ms 弹管理菜单（同引擎菜单族样式），点「语音输入管理页」开 8737 语音页
		// （声纹管理/转写历史/阈值都在那一页）。转写文本经 execCommand('insertText') 写进
		// 输入框 contenteditable 落草稿，失败回退剪贴板。
		let voiceRootDispose = null;
		/** 当前会话工作区目录（2026-12-25：8737 默认模型目录要指它，而非服务进程 cwd）。
		 * GUI 同源经 /api/session/list 取当前会话的 cwd/workingDirectory 投影；拿到后
		 * POST 给 8737 /models/session-cwd，服务端只在未显式指定时以 <cwd>/models 为默认。
		 * 只读探测，失败静默，绝不阻塞或打扰用户。 */
		/** 2026-12-26 PC 投递通道（零 token 交接）：GUI 自身同源已鉴权，
		 *  经 /api/session/list 现取当前会话 id 与 cwd，不依赖 sessionsService 快照。 */
		async function vfGuiSessionInfo() {
			try {
				const r = await fetch("/api/session/list", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ type: "client-request", rpcId: "vf-gui-session-info",
						method: "session/list", payload: { args: { _request: {} } } }),
				});
				if (!r.ok) return { sessionId: "", cwd: "" };
				const j = await r.json();
				const items = j?.result?.value?.items || [];
				// 2026-12-26：items 不含 retainedBy，优先取 sessionsService mainView 现读真源，
				// items[0] 仅兜底（顺修 /session-context 空 sessionId）
				const liveId = vfCurrentSessionId();
				let row = (liveId && items.find((it) => (it?.sessionId || it?.id) === liveId))
					|| items.find((it) => (it?.retainedBy?.mainView ?? 0) > 0) || items[0];
				if (!row) return { sessionId: "", cwd: "" };
				const sid = row.sessionId || row.id || "";
				const proj = row.projections?.values || {};
				const cwd = row.cwd || proj.workingDirectory || "";
				return {
					sessionId: String(sid).startsWith("session-") ? String(sid) : "",
					cwd: (typeof cwd === "string" && cwd && !cwd.includes("node_modules")) ? cwd : "",
				};
			} catch (_) { return { sessionId: "", cwd: "" }; }
		}
		/** GUI 同源直投当前会话：与 deliver.py session/prompt args 同构，cookie 留在本页。 */
		async function vfGuiPrompt(text, sessionId, mode) {
			const sid = sessionId || (await vfGuiSessionInfo()).sessionId;
			if (!sid) return { ok: false, error: "同源 /api/session/list 未取到当前 session-" };
			const r = await fetch("/api/session/prompt", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					type: "client-request",
					rpcId: "vf-gui-prompt-" + Date.now(),
					method: "session/prompt",
					payload: { args: { request: {
						sessionId: sid,
						requestId: "req-" + Date.now(),
						mode: mode || "queue",
						content: [{ type: "text", text: String(text) }],
					} } },
				}),
			});
			let j = {};
			try { j = await r.json(); } catch (_) {}
			const acc = [];
			(function findAccepted(o) {
				if (!o || typeof o !== "object") return;
				if (Array.isArray(o)) { o.forEach(findAccepted); return; }
				if ("accepted" in o) acc.push(o.accepted);
				Object.values(o).forEach(findAccepted);
			})(j);
			return { ok: r.ok && acc[0] === true, status: r.status, accepted: acc[0], sessionId: sid, raw: j };
		}
		async function vfReportSessionCwd() {
			try {
				const r = await fetch("/api/session/list", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ type: "client-request", rpcId: "vf-session-cwd",
						method: "session/list", payload: { args: { _request: {} } } }),
				});
				if (!r.ok) return "";
				const j = await r.json();
				const items = j?.result?.value?.items;
				if (!Array.isArray(items) || !items.length) return "";
				const proj = items[0]?.projections?.values || {};
				const cwd = items[0]?.cwd || proj.workingDirectory;
				if (typeof cwd !== "string" || !cwd || cwd.includes("node_modules")) return "";
				fetch(VF_ASR_ORIGIN + "/models/session-cwd", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ cwd }),
				}).catch(() => {});
				return cwd;
			} catch (_) { return ""; }
		}
		void vfReportSessionCwd();
		/** 2026-12-26 PC 投递通道：把已鉴权同源拿到的当前 sessionId + engineOrigin
		 * + cwd 登记给 8737（不含 token），供 /deliver 与「投测试句」定位当前会话。
		 * 只登记 session- 前缀的真会话 id，子代理裸 UUID 不登记；失败静默不发消息。 */
		async function vfReportSessionContext() {
			try {
				const info = await vfGuiSessionInfo();
				const body = { engineOrigin: window.location.origin };
				if (info.sessionId) body.sessionId = info.sessionId;
				if (info.cwd) body.cwd = info.cwd;
				await fetch(VF_ASR_ORIGIN + "/session-context", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify(body),
				});
			} catch (_) {}
		}
		void vfReportSessionContext();
		/** 2026-12-26 A1：轮询 8737 内存待投队列（「投测试句」入队），
		 *  取走后同源 session/prompt 直投当前会话并回写 /deliver/result。
		 *  零 token 交接；队列空则静默，不落任何垃圾消息。 */
		let vfDeliverPollBusy = false;
		async function vfDeliverPollOnce() {
			if (vfDeliverPollBusy) return;
			vfDeliverPollBusy = true;
			try {
				// 2026-12-26：轮询时顺带现读并上报当前激活会话，8737 _pc_session 跟随切会话
				void vfReportSessionContext();
				const r = await fetch(VF_ASR_ORIGIN + "/deliver/pending", { cache: "no-store" });
				if (!r.ok) return;
				const j = await r.json();
				const item = j && j.item;
				if (!item || !item.id) return;
				const res = await vfGuiPrompt(item.text, item.sessionId, item.mode || "queue");
				await fetch(VF_ASR_ORIGIN + "/deliver/result", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ id: item.id, ok: res.ok,
						error: res.ok ? "" : (res.error || "HTTP " + res.status + " accepted=" + res.accepted),
						sessionId: res.sessionId || "" }),
				}).catch(() => {});
			} catch (_) {}
			finally { vfDeliverPollBusy = false; }
		}
		setInterval(vfDeliverPollOnce, 1200);
		/** PC 端只在新标签/新窗口打开 8737 语音页，绝不改动 DSH 主界面（2026-12-25 李浩：
		 * 右键🎤→「语音输入管理页」曾把主界面也换成语音页）。
		 * ★异步 await 探活会脱离用户手势上下文，某些宿主（Electron/Chromium）会把脱离手势的
		 * window.open 解释成同窗导航，把当前 DSH 页面顶掉；故先同步开新窗、再按需探活，
		 * 任何情况下都不回退到覆盖主界面的全屏抽屉（抽屉仅 Android 菜单分支使用）。 */
		function openVoicePagePreferNewWindow() {
			const url = VF_ASR_ORIGIN + "/";
			void vfReportSessionCwd(); // 开新页前补报一次，确保带回当前会话工作区
			let win = null;
			try {
				win = window.open(url, "_blank");
				if (win) {
					try { win.opener = null; } catch (err) { /* 跨源/已关闭，忽略 */ }
					try { win.focus(); } catch (err) { /* 忽略 */ }
				}
			} catch (err) {
				win = null;
			}
			if (!win) {
				// 弹窗被拦时只提示，绝不用抽屉/同窗导航顶掉主界面
				flashIcon("🎤", "浏览器拦截了新窗口，请允许弹窗后重试右键🎤→语音输入管理页", 6000);
			}
		}
		/** 8737 语音管理页全屏抽屉（bug2）：fixed inset:0 iframe 内嵌，顶部工具栏带关闭钮。
		 * 8737 与 3090 跨源但无 X-Frame-Options（实测），可直接嵌；服务没起时 iframe 白屏，
		 * 工具栏右侧常驻状态文字说明。 */
		function openVoiceManageDrawer() {
			if (document.getElementById("dsh-aiyayi-voice-drawer")) return;
			const drawer = document.createElement("div");
			drawer.id = "dsh-aiyayi-voice-drawer";
			Object.assign(drawer.style, {
				position: "fixed", left: "0", top: "0", right: "0", bottom: "0",
				zIndex: "90", background: "var(--dsw-alias-bg-base, #fff)",
				display: "flex", flexDirection: "column",
			});
			const bar = document.createElement("div");
			Object.assign(bar.style, {
				height: "44px", flex: "none", display: "flex", alignItems: "center",
				gap: "10px", padding: "0 12px",
				borderBottom: "1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.4))",
				background: "var(--dsw-alias-bg-base, #fff)", userSelect: "none",
			});
			const title = document.createElement("span");
			title.textContent = "语音输入管理（8737）";
			title.style.cssText = "flex:1;font-size:14px;color:var(--dsw-alias-label-primary,#111);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";
			const closeBtn = document.createElement("button");
			closeBtn.type = "button";
			closeBtn.textContent = "✕ 关闭语音管理";
			Object.assign(closeBtn.style, {
				flex: "none", height: "32px", padding: "0 14px", borderRadius: "8px",
				// 可见性兜底（2026-12-23）：宿主未定义主题变量时原按钮近乎透明、认不出，
				// 补不依赖宿主变量的 border/底色/字色，任何主题下都清晰可见可点。
				// 2026-12-24 对比度整改（李浩真机验收）：灰底字看不清 → 深灰实底+白字+浅描边。
				border: "1px solid rgba(255,255,255,.45)", background: "#2b2f36",
				cursor: "pointer", fontSize: "13px", fontWeight: "600",
				color: "#fff",
			});
			closeBtn.addEventListener("click", () => drawer.remove());
			// 双出口（2026-12-23）：顶部工具栏再给一颗显眼的「← 返回 DSH」文字按钮，
			// 与 ✕ 并存，同走 drawer.remove()，避免全屏抽屉只有一个退出点。
			const backBtn = document.createElement("button");
			backBtn.type = "button";
			backBtn.textContent = "← 返回 DSH";
			Object.assign(backBtn.style, {
				flex: "none", height: "32px", padding: "0 14px", borderRadius: "8px",
				// 2026-12-24 对比度整改（李浩真机验收）：灰底字看不清 → 深灰实底+白字+浅描边。
				border: "1px solid rgba(255,255,255,.45)", background: "#2b2f36",
				cursor: "pointer", fontSize: "13px", fontWeight: "600",
				color: "#fff",
			});
			backBtn.addEventListener("click", () => drawer.remove());
			bar.appendChild(title);
			bar.appendChild(backBtn);
			bar.appendChild(closeBtn);
			const frame = document.createElement("iframe");
			// allow=microphone：跨源 iframe（GUI origin → 8737）默认被 Permissions Policy
			// 拒绝 getUserMedia（NotAllowedError "Permission denied"），免提双 VAD 全挂的
			// 根因（2026-12-22 排障定谳）。委托宿主 origin 的麦权限，宿主已授过（按钮收音正常）。
			frame.allow = "microphone";
			frame.src = "about:blank"; // 服务就绪后再赋真 src，没起不白屏
			Object.assign(frame.style, {
				flex: "1", width: "100%", border: "none", background: "#fff",
			});
			const hint = document.createElement("div");
			hint.textContent = "正在探活 8737 语音服务…";
			Object.assign(hint.style, {
				flex: "none", padding: "8px 12px", fontSize: "11px",
				color: "var(--dsw-alias-label-secondary, #999)",
				borderTop: "1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.3))",
			});
			drawer.appendChild(bar);
			drawer.appendChild(frame);
			drawer.appendChild(hint);
			document.body.appendChild(drawer);
			// Esc 关闭（2026-12-23）：全屏抽屉此前无键盘退出口。挂 capture 阶段全局
			// keydown，Esc 即关闭。drawer 可能被其它路径（✕/返回/外部）remove，为避免
			// 监听泄漏，包一层 cleanup：把 drawer.remove 改写成只会移除一次、并同步摘掉
			// keydown 监听，任何 remove 出口都走同一清理。
			(() => {
				let closed = false;
				const onKeyDown = (ev) => {
					if (ev.key === "Escape" || ev.key === "Esc") {
						ev.stopPropagation();
						drawer.remove();
					}
				};
				const nativeRemove = drawer.remove.bind(drawer);
				const cleanup = () => {
					if (closed) return;
					closed = true;
					document.removeEventListener("keydown", onKeyDown, true);
				};
				drawer.remove = () => {
					cleanup();
					nativeRemove();
				};
				document.addEventListener("keydown", onKeyDown, true);
			})();
			// 自动拉起接线（2026-12-22）：与点麦克风入口行为对称——探活→没起经面板
			// /api/asr/start 拉起→轮询就绪；成功才给 iframe 赋真 src，失败显示真话。
			(async () => {
				const ensure = await vfEnsureAsr((t, kind) => {
					title.textContent = "语音输入管理（8737）· " + t;
				});
				if (document.getElementById("dsh-aiyayi-voice-drawer") !== drawer) return; // 抽屉已关，别再碰 DOM
				if (ensure.ok) {
					frame.src = VF_ASR_ORIGIN + "/";
					title.textContent = "语音输入管理（8737）" + (ensure.already ? "" : " · 服务已拉起");
					hint.textContent = "服务就绪。收音/免提在页面内点「开始免提」；声纹管理/历史/阈值在本页。";
				} else if (ensure.downloading) {
					// 模型下载中（12-24 开箱化）：轮询 8737 进度并即时透出（字段契约
					// {running,total,done,currentPct,failed}，与本地TTS下载条同源）。
					title.textContent = "语音输入管理（8737）· 模型下载中";
					hint.textContent = ensure.message;
					(async () => {
						for (let i = 0; i < 1800; i++) {
							if (document.getElementById("dsh-aiyayi-voice-drawer") !== drawer) return;
							await new Promise((r) => setTimeout(r, 2000));
							try {
								const pr = await (await fetch(VF_ASR_ORIGIN + "/models/download/progress", { cache: "no-store" })).json();
								if (!pr.running) {
									if (pr.failed && pr.failed.length) {
										hint.textContent = "模型下载失败：" + pr.failed.join("、") + "（可在本页模型目录重试）";
									} else if (await vfAsrHealth()) {
										frame.src = VF_ASR_ORIGIN + "/";
										title.textContent = "语音输入管理（8737）· 模型已就绪";
										hint.textContent = "模型补齐完成，语音服务可用了。";
									} else {
										hint.textContent = "模型下载完成，服务就绪确认中…";
									}
									return;
								}
								hint.textContent = "正在下载语音模型 " + pr.done + "/" + pr.total + "…（" + (pr.currentPct || 0) + "%）当前：" + (pr.current || "");
							} catch (_) { /* 探不动继续轮 */ }
						}
					})();
				} else if (ensure.unsupported) {
					hint.textContent = ensure.message;
				} else {
					hint.textContent = "8737 服务拉起失败：" + ensure.message + " ——可打开语音管理页看详情，或手动：cd /sdcard/1/dsh/src/voicepipe && nohup python3 asr_server.py --port 8737 >> server.stdout 2>&1 &";
				}
			})();
		}
		function openVoiceManageMenu() {
			const existing = document.getElementById("dsh-aiyayi-voice-menu");
			if (existing) { existing.remove(); return; }
			const menu = document.createElement("div");
			menu.id = "dsh-aiyayi-voice-menu";
			const mk = (label, title, onClick) => {
				const row = document.createElement("div");
				row.textContent = label;
				row.title = title;
				Object.assign(row.style, {
					padding: "6px 14px", cursor: "pointer", whiteSpace: "nowrap",
					fontSize: "12px", color: "var(--dsw-alias-label-secondary, #666)",
				});
				row.addEventListener("click", () => { menu.remove(); onClick(); });
				menu.appendChild(row);
				return row;
			};
			// 开关行（2026-12-22 李浩追加）：on/off 状态行内可见，点行翻转即时持久化+生效。
			const mkToggle = (label, title, read, write) => {
				const row = document.createElement("div");
				Object.assign(row.style, {
					display: "flex", alignItems: "center", justifyContent: "space-between",
					gap: "12px", padding: "6px 14px", cursor: "pointer", whiteSpace: "nowrap",
					fontSize: "12px", color: "var(--dsw-alias-label-secondary, #666)",
				});
				row.title = title;
				const tag = document.createElement("span");
				tag.style.cssText = "font-weight:600;";
				const on = read();
				tag.textContent = on ? "开" : "关";
				row.appendChild(document.createTextNode(label));
				row.appendChild(tag);
				row.addEventListener("click", () => {
					const now = !read();
					write(now);
					tag.textContent = now ? "开" : "关";
				});
				menu.appendChild(row);
				return row;
			};
			// 菜单项：8737 语音页（声纹管理/转写历史/阈值都在那一页）。
			// bug2 修复（李浩 07:29）：window.open 在手机浏览器是同窗导航，把 DSH 对话页
			// 整个替换掉、返回键直接退出——废路线。改 iframe 全屏抽屉：不离开当前页，
			// 关闭即回。8737 响应头无 X-Frame-Options/CSP frame-ancestors（07:30 实测
			// Server: voice-freehands/0.1 纯 stdlib 静态托管），iframe 可嵌。
			mkToggle("自动投送", "开=转写后直接投主会话（不落草稿）；关=落草稿",
				() => vfReadFlag(VF_AUTO_DELIVER_KEY, false),
				(on) => vfWriteFlag(VF_AUTO_DELIVER_KEY, on));
			mkToggle("专注模式", "开=声纹门禁只认本人声（专注）；关=交流全放行（禁言名单除外）",
				() => vfReadFlag(VF_FOCUS_MODE_KEY, true),
				(on) => {
					// 三步（2026-12-22 李浩）：①本地先写保快速反馈；②POST 失败不静默——
					// 回滚本地 flag 到原值+图标提示；③成功后 GET /speaker/state 回读后端
					// 实际 enabled 校正本地态，不一致改回并提示实际状态。
					const prev = vfReadFlag(VF_FOCUS_MODE_KEY, true);
					vfWriteFlag(VF_FOCUS_MODE_KEY, on);
					const rollback = () => {
						vfWriteFlag(VF_FOCUS_MODE_KEY, prev);
						flashIcon("🎤", "开关设置失败，请重试", 4000);
					};
					void fetch(VF_ASR_ORIGIN + "/speaker/config", {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({ enabled: on }),
					}).then((res) => {
						if (!res.ok) return rollback();
						// 后端已受理，回读实际态校正本地 flag（回读失败不回滚——后端
						// 已改成功，只提示；此时本地 on 与后端大概率一致）
						return fetch(VF_ASR_ORIGIN + "/speaker/state").then((sres) => {
							if (!sres.ok) {
								flashIcon("🎤", "开关已设，回读失败", 4000);
								return undefined;
							}
							return sres.json().then((st) => {
								const actual = !!st.enabled;
								if (actual !== on) {
									vfWriteFlag(VF_FOCUS_MODE_KEY, actual);
									flashIcon("🔁", "实际状态：" + (actual ? "开" : "关"), 4000);
								}
							});
						});
					}).catch(rollback);
				});
			// 插话模式（2026-12-26 补）：真源 = 8737 GET|POST /voice/config {ok,bargein}，
			// 与语音输入管理页 bargeinChk 同一后端内存态，保留右键菜单原样式；
			// 打开菜单先 GET 现读校正、点击乐观翻 UI+异步写后端，失败回滚+可见提示。
			// 注：后端 gate_steer 判定仍需带唤醒词「娅伊」，此处只切开关不改判定逻辑。
			mkToggle("插话模式", "开=说完立刻打断当前回复（gate_steer 需带唤醒词「娅伊」）；关=排队",
				() => !!vfLastBargein,
				(on) => {
					const prev = !!vfLastBargein;
					vfLastBargein = on;
					void fetch(VF_ASR_ORIGIN + "/voice/config", {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({ bargein: on }),
					}).then((r) => {
						if (!r.ok) throw new Error("HTTP " + r.status);
						return r.json();
					}).then((j) => {
						if (!j || j.ok !== true) throw new Error("后端未确认");
						vfLastBargein = !!j.bargein;
					}).catch((e) => {
						vfLastBargein = prev;
						flashIcon("🎤", "插话模式设置失败，请重试（" + (e && e.message ? e.message : String(e)) + "）", 4000);
					});
				});
			// 打开菜单现读后端真源校正插话显示态（与管理页 bargeinChk 一致；不挡菜单弹出）
			void fetch(VF_ASR_ORIGIN + "/voice/config").then((r) => r.ok ? r.json() : null)
				.then((j) => {
					if (j && typeof j.bargein === "boolean") {
						vfLastBargein = j.bargein;
						const bargeinTag = menu.children[2] && menu.children[2].lastChild;
						if (bargeinTag) bargeinTag.textContent = j.bargein ? "开" : "关";
					}
				}).catch(() => {});
			// 2026-12-24 修复：Android 一律走全屏抽屉（抽屉带 ✕/「← 返回 DSH」/Esc 三出口）。
			// 9524d05 把唯一出口改成 window.open 优先后，本机 Android WebView 的 window.open
			// 是"同窗导航"——拿到真句柄（truthy）、fallback 判定通过，抽屉永远不触发，用户
			// 被 8737 页霸屏且该页无任何回 DSH 出口（12-24 李浩实测"管理页没有返回按钮了"）。
			// 非 Android（PC）维持 9524d05 新窗口优先，弹窗被拦再回退抽屉。
			mk("🜂 语音输入管理页", "安卓：全屏抽屉（带返回DSH）；PC：新窗口打开（8737 语音页）", () => {
				if (/Android/i.test(navigator.userAgent)) {
					openVoiceManageDrawer();
				} else {
					void vfReportSessionCwd();
					openVoicePagePreferNewWindow();
				}
			});
			// 位置对齐朗读喇叭按钮引擎菜单（toggleEngineMenu）的定位原则：贴着自己那颗按钮正上方弹出、
			// right:12、同款盒样式；拖拽过则 syncCompanionPos 改挂按钮下方（同一套 apply 逻辑）。
			// ★但不能照抄喇叭菜单的 bottom:`128+BUTTON_SIZE+6`——🎤 按钮比 🔊 高约 48px
			//（syncVoiceHostPos: top=r.top-48），套 +6 会让菜单正好压在 🎤 按钮身上。
			// 故沿用 `+52` = 在 🔊 按钮偏移(128+40)基础上再抬 52px，正好落在 🎤 按钮上方（与
			// 拖拽态 pos.top+BUTTON_SIZE+52 同一口径）。即"贴自己按钮上方"这个原则与喇叭一致，
			// 只是因按钮位置高 48px 而数值不同（非不一致）。
			Object.assign(menu.style, {
				position: "fixed", left: "auto", top: "auto",
				right: "12px", bottom: `${128 + BUTTON_SIZE + 52}px`,
				background: "var(--dsw-alias-bg-base, #fff)",
				border: "1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.4))",
				borderRadius: "8px", boxShadow: "0 2px 8px rgba(0,0,0,.15)",
				padding: "4px 0", zIndex: "63", userSelect: "none", // zIndex：🎤 host=62，菜单须压其上（对齐喇叭"菜单 61 > 按钮 60"的层级原则）
			});
			document.body.appendChild(menu);
			syncCompanionPos(); // 拖拽后管理菜单跟随朗读按钮位置
			// 关闭逻辑对齐朗读喇叭菜单（toggleEngineMenu：「点菜单外任意处收起」，capture 阶段、
			// contains 放行行内点击）。差异保留：喇叭用 `click`+once 即可，但 🎤 的开菜单主路径是
			// 触屏长按，松手会产生一次合成 click（iconBtn click handler 里 longPressed 兜底即为此），
			// 若用裸 click-capture 会在松手瞬间把刚开的菜单当"点外面"秒关（原作者注释明确警告过）。
			// 故这里对开菜单后 OPEN_GUARD_MS 内的 click 放行（吞掉那次合成 click），之后按喇叭同款
			// 语义：点外面收、点菜单内不收。手动摘监听（不 once），避免被那次被放行的 click 提前消耗掉。
			const OPEN_GUARD_MS = 250;
			const openedAt = Date.now();
			const onDocClickClose = (event) => {
				if (Date.now() - openedAt < OPEN_GUARD_MS) return;
				if (!menu.contains(event.target)) {
					menu.remove();
					document.removeEventListener("click", onDocClickClose, true);
				}
			};
			document.addEventListener("click", onDocClickClose, true);
		}
		function ensureVoiceFloatingButton(ctx) {
			if (typeof document === "undefined" || !document.body) return;
			if (document.getElementById("dsh-aiyayi-voice-toggle")) return;
			const ttsBtn = document.getElementById("dsh-aiyayi-tts-toggle");
			if (!ttsBtn) {
				// 朗读按钮可能还没挂（mountButton 在 DOMContentLoaded 后跑），等它出现再叠
				setTimeout(() => ensureVoiceFloatingButton(ctx), 300);
				return;
			}
			const host = document.createElement("div");
			host.id = "dsh-aiyayi-voice-toggle";
			// bug5 复发改版（李浩 08:16）：🎤 从"朗读按钮子元素"改为"兄弟元素"——
			// 宿主是别人管理的 DOM，子元素路径本质脆弱（textContent 整写只是一处，
			// React 重渲子树替换、容器重建任何一层都能吃掉子元素）。改为独立 fixed
			// 直挂 body，坐标实时从朗读按钮 getBoundingClientRect 同步：视觉上仍贴
			// 朗读按钮正上方，DOM 上宿主怎么折腾都够不着它。
			// bug5 三轮（李浩 08:31 点🎤即没）：host 与 React 树彻底分层——host 只做
			// 定位与可见底座（可辨识的半透明圆底，消失形态一眼可辨），内层 mount 容器
			// 才交给 createRoot；rerender/卸载只动内层，host 本体永不被 React 触碰。
			Object.assign(host.style, {
				position: "fixed", zIndex: "62", userSelect: "none",
				width: "36px", height: "36px", borderRadius: "50%",
				background: "rgba(127,127,127,0.18)", // 可视底座：host 活着就能看见
				display: "flex", alignItems: "center", justifyContent: "center",
				border: "1px solid rgba(127,127,127,0.3)",
			});
			syncVoiceHostPos();
			// bug6 定案（李浩 08:59）：去 React 化后事件全部原生绑在图标本体（见下）；
			// host 层只保留 swallow 兜底（兄弟架构下防事件漏到页面其它层，双保险）。
			// 旧 host 级长按/点击处理器已删——底座点击曾起长按计时（bug6 根因之一：
			// 底座也出菜单），且 host 层吞 click 干扰了图标本体的点击语义。
			const swallow = (ev) => { ev.stopPropagation(); };
			for (const type of ["pointerenter", "pointerleave", "dblclick", "contextmenu"]) {
				host.addEventListener(type, swallow);
			}
			// bug5 复发改版：直挂 body（朗读按钮的兄弟，不再是子节点）
			document.body.appendChild(host);
			// bug6 定案（李浩 08:59）：去 React 化——灰底在证明 host 活着，React 树内
			// 渲染层反复出问题（icon/面板渲染不出来、点击行为串线）。图标+录音面板全改
			// 原生 DOM 构建、原生事件绑定，host 纯 DOM，彻底消除 reconciliation 竞态。
			// 语义：长按 600ms（只认图标本体）=菜单；点击=开始录音；严格互斥不串。
			// --- 原生图标（🎤/🔴）---
			const iconBtn = document.createElement("button");
			iconBtn.type = "button";
			iconBtn.id = "dsh-aiyayi-voice-icon";
			iconBtn.setAttribute("aria-label", "语音输入（阿依娅伊）");
			Object.assign(iconBtn.style, {
				border: "none", background: "transparent", cursor: "pointer",
				fontSize: "16px", lineHeight: "1", padding: "0", width: "36px", height: "36px",
				display: "flex", alignItems: "center", justifyContent: "center",
				color: "inherit",
			});
			iconBtn.textContent = "🎤";
			// 2026-12-22 李浩反馈：录音态的独立声量条+⏹停止按钮冗余——UI 收敛到
			// 麦克风按钮自身一体：录音中图标变红+外圈扩散光环（明显可辨），二次
			// 点击同一颗按钮停止。不再创建任何浮动面板/声量条/停止按钮；状态反馈
			// 也收敛到按钮自身（转写中短暂 ⏳、失败短暂 ⚠ 后自动复位 🎤，title 同步）。
			// 光环是视觉状态不是控件（box-shadow 呼吸，无布局占用），李浩反馈第一版
			// 纯缩放/透明度脉动真机看不见，改外圈光环一眼可辨。
			if (!document.getElementById("dsh-aiyayi-voice-rec-style")) {
				const st = document.createElement("style");
				st.id = "dsh-aiyayi-voice-rec-style";
				st.textContent = "@keyframes dsh-aiyayi-voice-pulse{0%{box-shadow:0 0 0 0 rgba(255,60,60,.7)}70%{box-shadow:0 0 0 10px rgba(255,60,60,0)}100%{box-shadow:0 0 0 0 rgba(255,60,60,0)}}"
					+ "#dsh-aiyayi-voice-icon.recording{color:#e53935!important;border-radius:50%;animation:dsh-aiyayi-voice-pulse 1.2s ease-out infinite}"
					+ "#dsh-aiyayi-voice-icon.rec-flash{color:#e53935!important}";
				document.head.appendChild(st);
			}
			const draftInserter = {
				insertDraft(text) {
					try {
						const editor = document.querySelector("[contenteditable='true']");
						if (!editor) return false;
						editor.focus();
						const ok = document.execCommand("insertText", false, text);
						if (!ok) return false;
						// 12-24 三订正（草稿每句重复真凶）：删除手动 dispatchEvent(合成
						// InputEvent)——execCommand('insertText') 成功时原生 input 事件
						// 已按编辑器预期派发一次；再手动补发会被 Lexical/React 输入管线
						// 二次消费=同文本插两遍（形状：首句不重复、其后每句都重复）。
						return true;
					} catch (e) { return false; }
				},
				copyFallback(text) {
					try { void navigator.clipboard?.writeText(text); } catch {}
				},
			};
			const inputActions = {
				captureInsertion: () => ({}),
				insertText: (text) => draftInserter.insertDraft(text) || (draftInserter.copyFallback(text), false),
				setDraft: () => false,
				submit: () => false,
			};
			let recordingState = false;
			let recRef = null;          // {mediaStream, ctx, chunks, levelTimer, startedAt}
			let recGen = 0;             // 收音代次：stopRec/退出自增，使在途 getUserMedia 建链完成后自查作废，不留幽灵收音链
			let levelTimerRef = null;
			let statusTimerRef = null;
			/** 图标自身状态反馈：短暂换字形+title，到时自动复位（录音中除外）。 */
			const flashIcon = (glyph, text, ms) => {
				if (recordingState) return; // 录音中不抢图标态
				if (text) console.info("[voice-icon]", text); // 2026-12-23 图标不再叠 ⚠，文字详情落 console（悬停 title 仍可见）
				iconBtn.textContent = glyph;
				iconBtn.title = text;
				if (statusTimerRef) { clearTimeout(statusTimerRef); statusTimerRef = null; }
				statusTimerRef = setTimeout(() => {
					statusTimerRef = null;
					if (!recordingState) {
						iconBtn.textContent = "🎤";
						iconBtn.title = "语音输入（阿依娅伊）·长按进管理";
					}
				}, ms);
			};
			// ===== silero 对齐版（闭包态；12-25 李浩定同源对齐）=====
			const vfSileroRef = { vad: null, probPeak: 0 }; // 本实例的 AudioNodeVAD（退出即弃）
			/** silero 吐段提交：伪 rec（srcRate=16000，vad-web 吐段已下采）复用整条
			 *  转写/投递/落草稿/幂等链；不依赖 ctx 存活（退出 pause 后 ctx 可关）。 */
			const vfSubmitSileroSegment = (audio) => {
				if (!audio || !audio.length) return;
				const sess = recRef ? recRef.sessionId : "";
				const rec = { ctx: null, chunks: [audio], srcRate: 16000, sessionId: sess };
				void vfTranscribeAndInsert("floating-silero", rec, inputActions, (t, k) => {
					iconBtn.title = t;
					if (statusTimerRef) clearTimeout(statusTimerRef);
					statusTimerRef = setTimeout(() => { statusTimerRef = null; if (recordingState) iconBtn.title = "免提收音中…（再点一次退出）"; }, k === "err" ? 8000 : 3000);
				}, { minSec: 1.2 });
			};
			/** 在既有收音链上接 AudioNodeVAD（分段参数照抄管理页蓝本）。
			 *  失败静默（sileroRef 置 null）→ 能量 VAD 链兜底（vadTick 已在跑）。 */
			const vfAttachSilero = async (sourceNode, audioCtx, sessAtStart, gen) => {
				const lib = await vfEnsureSilero();
				if (!lib || gen !== recGen) return false;
				try {
					vfSileroRef.probPeak = 0;
					const v = await lib.AudioNodeVAD.new(audioCtx, {
						workletURL: VF_ASR_ORIGIN + "/vendor/vad.worklet.bundle.min.js",
						modelURL: VF_ASR_ORIGIN + "/vendor/silero_vad.onnx",
						positiveSpeechThreshold: 0.35,
						negativeSpeechThreshold: 0.2,
						submitUserSpeechOnPause: true, // 120s 收口/退出收口都走 pause() 吐段
						onFrameProcessed: (probs) => {
							const p = probs && probs.isSpeech;
							if (p > vfSileroRef.probPeak) vfSileroRef.probPeak = p;
						},
						onSpeechEnd: (audio) => {
							if (gen !== recGen) return; // 旧代次段不投
							vfSubmitSileroSegment(audio);
						},
						onVADMisfire: () => {
							iconBtn.title = "未成句丢弃（misfire：声音太短/prob 未过线）";
						},
					});
					v.receive(sourceNode);
					v.start();
					vfSileroRef.vad = v;
					iconBtn.title = "免提收音中…（silero · 再点一次退出）";
					// 20s 哑火自动回退（管理页同口径）：prob 峰值 <0.10 = 判定弱，弃 silero
					// 回能量链（vfSileroRef.vad=null → vadTick 自动恢复接管），别让他卡死路。
					setTimeout(() => {
						if (vfSileroRef.vad === v && vfSileroRef.probPeak < 0.10) {
							vfSileroRef.vad = null;
							iconBtn.title = "silero 判定弱，已自动切回能量模式";
						}
					}, 20000);
					return true;
				} catch (e) {
					console.warn("dsh-aiyayi: silero 接入失败，能量 VAD 兜底", e);
					vfSileroRef.vad = null;
					return false;
				}
			};
			const stopRec = () => {
				recGen++; // 在途作废闸：期间任何未完成的 startRec() 在下个 await 返回点自查代次不符即弃流自拆
				const rec = recRef;
				recRef = null;
				if (vfSileroRef.vad) {
					// silero 模式收口：pause() 吐在途段（submitUserSpeechOnPause→onSpeechEnd
					// 异步提交，提交用伪 rec 不依赖 ctx 存活）→ 再停流关 ctx。段头段尾已由
					// silero 贴语音边界，无陈旧段概念，不进"只冲不转"分支。
					const v = vfSileroRef.vad;
					vfSileroRef.vad = null;
					(async () => {
						try { await v.pause(); } catch (_) {}
						if (rec) {
							try { rec.mediaStream.getTracks().forEach((t) => t.stop()); } catch (_) {}
							try { rec.ctx.close(); } catch (_) {}
							if (rec.levelTimer) clearInterval(rec.levelTimer);
						}
					})();
					if (levelTimerRef) { clearInterval(levelTimerRef); levelTimerRef = null; }
					recordingState = false;
					iconBtn.classList.remove("recording");
					iconBtn.textContent = "🎤";
					iconBtn.title = "语音输入（阿依娅伊）·右键/长按进管理";
					return;
				}
				if (rec && handsFree) {
					// 12-24 退出免提收口（三订正对齐）：免提态下 stopRec 的 rec.chunks
					// 通常是「最后一段已断句后」的残余静音+预滚——没有新的完整语音，
					// 不该转写。判定：最后一次断句/冲刷后无新语音（vadVoiceSince===0）
					// → 只冲不转；若有在途语音（正说到一半退出）保留转写本段（话不能丢）。
					if (!vadVoiceSince) {
						rec.chunks.length = 0;
					}
				}
				if (rec) {
					try { rec.mediaStream.getTracks().forEach((t) => t.stop()); } catch {}
					try { rec.ctx.close(); } catch {}
					if (rec.levelTimer) clearInterval(rec.levelTimer);
					// 转写完成（成功或失败）后经图标短暂反馈（⏳/⚠/🎤 自动复位）
					void vfTranscribeAndInsert("floating", rec, inputActions, (t, k) => {
						flashIcon("🎤", t, k === "err" ? 8000 : 4000);
					});
				}
				if (levelTimerRef) { clearInterval(levelTimerRef); levelTimerRef = null; }
				recordingState = false;
				iconBtn.classList.remove("recording");
				iconBtn.textContent = "🎤";
				iconBtn.title = "语音输入（阿依娅伊）·右键/长按进管理";
			};
			/** 停掉录音并归位所有语音态（免提退出走这）：VAD 停、握手标志清、图标复位。 */
			const resetVoiceStates = () => {
				stopVad();
				handsFree = false;
				longPressed = false;
			};
			/** 免提连续识别（2026-12-22 三手势）：录音态保持，一段收音转写完继续听下一段。
			 *  免提态下 mediaStream/ctx 长活不断，断句只切 chunks 切片——
			 *  传伪 rec {ctx, chunks} 给 vfTranscribeAndInsert（只读这两样），不动真资源。 */
			const flushHandsFreeSegment = (segChunks) => {
				if (!segChunks || !segChunks.length) return;
				const rec = recRef;
				if (!rec) return;
				void vfTranscribeAndInsert("floating-handsfree", { ctx: rec.ctx, chunks: segChunks, sessionId: rec.sessionId || "" }, inputActions, (t, k) => {
					// 免提录音态不闪字形（保持 🎤 红圈+⏳ 反馈只走 title），失败也明确提示
					iconBtn.title = t;
					if (statusTimerRef) clearTimeout(statusTimerRef);
					statusTimerRef = setTimeout(() => { statusTimerRef = null; if (recordingState) iconBtn.title = "免提收音中…（再点一次退出）"; }, k === "err" ? 8000 : 3000);
				}, { minSec: 0.4 });
			};
			/** 2026-12-22 三手势：handsFree=免提连续识别态（本地能量 VAD 自动断句）。 */
			let handsFree = false;
			// ---- 本地能量 VAD（免提态专用；按住说话/手动录音不介入）----
			// 帧 RMS + 噪声底校准 + 1.5s 静音断句 + 0.3s 预滚防吞字头。
			const VAD_NOISE_RMS = 0.012, VAD_VOICE_RMS = 0.05, VAD_SILENCE_SEC = 1.5, VAD_PREROLL_SEC = 0.3;
			let vadNoise = null, vadNoiseCal = 0, vadVoiceSince = 0, vadLastVoiceAt = 0, vadLastChunk = null;
			let vadTimer = null;
			const vadTick = () => {
				if (!handsFree || !recRef) return;
				if (vfSileroRef.vad) return; // 12-25 silero 接管分段：能量链只做兜底不双投
				const chunks = recRef.chunks;
				if (!chunks.length) return;
				// 每次只处理一次：一个 4096 帧块只看一次（否则 120ms tick 会把同一块重复判成
				// 语音/静音，断句点漂移甚至空段重复投递）；块未更新就跳过本轮。
				const last = chunks[chunks.length - 1];
				if (last === vadLastChunk) return;
				vadLastChunk = last;
				let sum = 0;
				for (let i = 0; i < last.length; i++) sum += last[i] * last[i];
				const rms = Math.sqrt(sum / last.length);
				// 噪声底校准：进入免提后前 20 帧（约 1.6s）只采样低电平记底噪，不判定
				if (vadNoiseCal > 0) {
					if (vadNoise === null || rms < vadNoise) vadNoise = rms;
					vadNoiseCal--;
					// 12-24 校准防污染：进免提若已在说话（校准帧 rms 达语音级），
					// 底噪会被记成高值 → 阈值抬太高 → 后续说话全判静音=永不断句。
					// 钉回地板值，宁可误判语音多断句，不让断句链死掉。
					if (rms >= VAD_VOICE_RMS) { vadNoise = Math.min(vadNoise, VAD_NOISE_RMS); vadNoiseCal = 0; }
				}
				const now = Date.now();
				const thresh = vadNoise === null ? VAD_NOISE_RMS : Math.max(vadNoise * 2.2, VAD_VOICE_RMS * 0.6);
				if (rms > thresh) {
					if (!vadVoiceSince) vadVoiceSince = now;
					vadLastVoiceAt = now;
					// 2026-12-24 真机实证（46.4s/57.8s 大段）：说话中若一直无 1.5s 静音，
					// 段会无限膨胀——连续说话 10s 强制断句（防陈旧音频混入下段/退出整发）。
					if (now - vadVoiceSince >= 10000) {
						const seg = recRef.chunks.splice(0, recRef.chunks.length);
						vadVoiceSince = 0;
						vadLastChunk = null;
						flushHandsFreeSegment(seg);
					}
					return;
				}
				// 静音期陈旧段冲刷（12-24 三订正）：断句提交后 chunks 里的"上一段
				// 尾音+静音"绝不能整段留给下一段——真机实锤（22:54-22:55 音频窗）：
				// 预滚留 5s 时下一段开头混入上一句尾音，SenseVoice 把尾音补全成
				// 完整句 → 草稿每句重复且内容各异（李浩 22:55:28 段含前两句内容）。
				// 预滚回到原口径 0.3s（注释即"0.3s 预滚防吞字头"），静音超 7s 冲到
				// 只剩 0.3s；段提交点同步清预滚（断句分支已 splice 全清，天然归零）。
				if (!vadVoiceSince) {
					const sr = recRef.ctx.sampleRate;
					const staleChunks = Math.ceil(7 * sr / 4096);
					const prerollChunks = Math.ceil(0.3 * sr / 4096);
					if (chunks.length > staleChunks) {
						chunks.splice(0, chunks.length - prerollChunks);
					}
					return;
				}
				if (vadVoiceSince && now - vadLastVoiceAt >= VAD_SILENCE_SEC * 1000) {
					// 断句：splice 原地收段（保留同一数组引用——proc.onaudioprocess 闭包
					// push 的是原数组，换引用会断链丢后续音频）；1.5s 静音已在段尾，
					// 免提段从静音期起录段头不缺字头（0.3s 预滚天然包含）。
					const seg = recRef.chunks.splice(0, recRef.chunks.length);
					vadVoiceSince = 0;
					vadLastChunk = null;
					flushHandsFreeSegment(seg);
				}
			};
			const startVad = () => {
				if (vadTimer) clearInterval(vadTimer);
				vadNoise = null; vadNoiseCal = 20; vadVoiceSince = 0; vadLastVoiceAt = 0;
				vadTimer = setInterval(vadTick, 120);
			};
			const stopVad = () => {
				if (vadTimer) { clearInterval(vadTimer); vadTimer = null; }
			};
			const startRec = () => {
				if (recordingState) return;
				recordingState = true;
				// 2026-12-23 李浩口径「投点麦克风时的当前会话」：此刻快照（同步、零 await），
				// 录音中切会话不影响本段归属；免提态多段同属这一次按键的快照。
				const sessAtStart = vfCurrentSessionId();
				if (statusTimerRef) { clearTimeout(statusTimerRef); statusTimerRef = null; }
				iconBtn.classList.add("recording");
				iconBtn.title = "录音中…（再点一次停止）";
				const gen = recGen;         // 本代次快照：与 recGen 不符=已被退出作废
				let chunks = [];
				const start = async () => {
					try {
						// 2026-12-22 懒拉起：先快探 8737（500ms 超时），不通则经面板
						// /api/asr/start 拉起再轮询就绪；服务已活时零额外开销直接开录。
						if (!(await vfAsrHealth())) {
							const ensure = await vfEnsureAsr((t, k) => flashIcon("🎤", t, 4000));
							if (!ensure.ok) {
								recordingState = false;
								iconBtn.classList.remove("recording");
								iconBtn.textContent = "🎤";
								resetVoiceStates(); // 异常路径复位：退出免提态，防下次点击只走"退出"分支卡死
								// 12-24 开箱化：downloading 态（服务已起、模型在补）与 unsupported 态
								// （无 python）分别透出人话；downloading 长提示（239MB 得下几分钟）。
								if (ensure.downloading) {
									flashIcon("🎤", ensure.message + "，完成后点麦克风即可", 12000);
									// 后台盯进度：齐了自动闪一条「可用了」
									(async () => {
										for (let i = 0; i < 1800; i++) {
											await new Promise((r) => setTimeout(r, 4000));
											try {
												const pr = await (await fetch(VF_ASR_ORIGIN + "/models/download/progress", { cache: "no-store" })).json();
												if (!pr.running) {
													if (!pr.failed || !pr.failed.length) flashIcon("🎤", "语音模型已就绪，点麦克风开始语音输入", 8000);
													return;
												}
											} catch (_) { /* 探不动继续轮 */ }
										}
									})();
								} else if (ensure.unsupported) {
									flashIcon("🎤", ensure.message, 12000);
								} else {
									flashIcon("🎤", ensure.message, 8000);
								}
								return;
							}
							// 模型齐装提示前移（2026-12-23）：拉起成功后看 /health 的 modelCount
							// （"N/8"），不齐只提示不拦截——录了顶多转写失败，用户自己决定。
							try {
								const hr = await fetch(VF_ASR_ORIGIN + "/health", { cache: "no-store" });
								const hj = await hr.json().catch(() => ({}));
								if (hj.modelCount && hj.modelCount !== "8/8") {
									flashIcon("🎤", "语音模型未就绪 " + hj.modelCount + "，点管理菜单→语音输入管理页→模型目录可一键下载", 8000);
								}
							} catch (_) { /* 探不动不拦录音 */ }
						}
						// 探活成功=状态收敛点：无条件复位图标与 title（清掉冻结期可能残留的故障态，
						// 李浩实测"感叹号常驻不消失"的兜底——成功路径必须干净）
						if (statusTimerRef) { clearTimeout(statusTimerRef); statusTimerRef = null; }
						iconBtn.textContent = "🎤";
						iconBtn.title = "语音输入（阿依娅伊）·长按进管理";
						// 2026-12-22 修复收音音量过低：开 AGC 把小声拉上来（原 false 致 VAD
						// 只检出 0.29s、ASR 只剩句号），关 NS（人声被压小），保留回声消除。
						// 低音量场景专用，别改回 autoGainControl:false + noiseSuppression:true。
						const mediaStream = await navigator.mediaDevices.getUserMedia({
							audio: { autoGainControl: true, echoCancellation: true, noiseSuppression: false },
						});
						// 在途作废检查①：拿到流时代次已变（期间被退出/重开）→ 就地弃流，不建链
						if (gen !== recGen) { mediaStream.getTracks().forEach((t) => t.stop()); return; }
						const audioCtx = new (window.AudioContext || window.webkitAudioContext)();
						const src = audioCtx.createMediaStreamSource(mediaStream);
						const analyser = audioCtx.createAnalyser();
						analyser.fftSize = 512;
						src.connect(analyser);
						const proc = audioCtx.createScriptProcessor(4096, 1, 1);
						proc.onaudioprocess = (ev) => { chunks.push(new Float32Array(ev.inputBuffer.getChannelData(0))); };
						src.connect(proc);
						proc.connect(audioCtx.destination);
						const lvl = new Uint8Array(analyser.frequencyBinCount);
						levelTimerRef = setInterval(() => {
							analyser.getByteFrequencyData(lvl);
							let sum = 0;
							for (let i = 0; i < lvl.length; i++) sum += lvl[i];
							// 声量条已删：此处采样仅保留分析器活着以维持音频链路
						}, 120);
						// 在途作废检查②：建链全程再核一次（AudioContext 创建也是异步间隙）
						if (gen !== recGen) {
							mediaStream.getTracks().forEach((t) => t.stop());
							try { audioCtx.close(); } catch {}
							return;
						}
						recRef = { mediaStream, ctx: audioCtx, chunks, startedAt: Date.now(), levelTimer: levelTimerRef, sessionId: sessAtStart };
						vfRecordings.set("floating", recRef);
						// 12-25 silero 对齐：同源同参接管分段（成功→能量 vadTick 空转；失败→能量链兜底）
						void vfAttachSilero(src, audioCtx, sessAtStart, gen);
					} catch (e) {
						recordingState = false;
						iconBtn.classList.remove("recording");
						iconBtn.textContent = "🎤";
						resetVoiceStates();
						flashIcon("🎤", "麦克风不可用: " + (e && e.message ? e.message : String(e)), 8000);
					}
				};
				void start();
			};
			// 菜单触发（2026-12-22 李浩反馈）：右键（contextmenu）或长按（500ms）才出管理菜单，
			// 单击只做录音 toggle——原实现单击即冒菜单与录音 toggle 抢同一 click，点一下就弹。
			// 右键/长按打开菜单后必须抑制随后的 click，否则松手会再触发录音 toggle。
			// 2026-12-22 手势：pointerdown 起 500ms 菜单 timer；单击=免提 toggle、长按/右键=管理菜单
			//   （按住≥5s说话手势已移除，李浩定）。
			let pressTimer = null;
			let longPressed = false;
			let holdStart = 0;
			let vfMenuOpenedAt = 0; // 菜单最近一次打开的时刻（触屏长按会同时派发 timer 与原生
			// contextmenu，用这个时间戳做去重，避免同一次长按把刚开的菜单又关掉）
			let pressing = false; // ★2026-12-22 长按闪退治本：指针是否按着。Android 原生
			// contextmenu 到达时机浮动（约 500ms-1s+），可能晚于 timer 开菜单且超出
			// 800ms 去重窗——去重窗救不了，必须按"手指还按着"判定：按住期间原生
			// contextmenu 一律只吞不翻，菜单绝不可能被同一次长按关掉。
			iconBtn.addEventListener("pointerdown", (ev) => {
				if (ev.button !== 0) return;
				pressing = true;
				ev.preventDefault();
				// 指针捕获：press 期间该指针的 move/up/cancel 全部重定向到本按钮
				//（鼠标拖出按钮再松手、触屏滑出都不断链），配合上方捕获段监听万无一失。
				try { iconBtn.setPointerCapture(ev.pointerId); } catch {}
				holdStart = Date.now();
				const sx = ev.clientX, sy = ev.clientY;
				longPressed = false;
				// 500ms：菜单 timer（长按开管理菜单）——已开则不再动，防闪退：触屏长按的
				// 原生 contextmenu 常先于本 timer 到点开菜单，timer 若无条件再调
				// openVoiceManageMenu() 会把刚开的菜单 toggle 关掉（★2026-12-22 真机闪退）。
				pressTimer = setTimeout(() => {
					pressTimer = null;
					longPressed = true;
					if (Date.now() - vfMenuOpenedAt < 800 && document.getElementById("dsh-aiyayi-voice-menu")) return;
					vfMenuOpenedAt = Date.now();
					openVoiceManageMenu();
				}, 500);
				// ★2026-12-22 免提退出失效修复（李浩 21:42 真机）：host 对 pointerup/
				// pointercancel/pointermove 做了 stopPropagation（下方 swallowHost 清单），
				// 旧版绑 document 冒泡段的 up/cancel 监听永远收不到事件——pressTimer
				// 清不掉：①单击后 500ms 必弹菜单（"单击出菜单"）；②每次
				// pointerdown 漏出三只永不清理的 ghost 监听。改绑捕获段：捕获先于 host
				// 吞事件必经 document，并用事件目标过滤只认本按钮族，防捕获误吃页面手势。
				const inBtnFamily = (t) => t === iconBtn || t === host ||
					!!(t && typeof host.contains === "function" && (iconBtn.contains(t) || host.contains(t)));
				const onUpGuarded = (e2) => { if (inBtnFamily(e2.target)) onUp(e2); };
				const onMoveGuarded = (e2) => { if (inBtnFamily(e2.target)) onMove(e2); };
				const cancel = () => {
					if (pressTimer) { clearTimeout(pressTimer); pressTimer = null; }
					document.removeEventListener("pointermove", onMoveGuarded, true);
					document.removeEventListener("pointerup", onUpGuarded, true);
					document.removeEventListener("pointercancel", onUpGuarded, true);
				};
				const onMove = (e2) => { if (Math.hypot(e2.clientX - sx, e2.clientY - sy) > 8) cancel(); };
				const onUp = (e2) => {
					pressing = false; // 手指抬起（up/cancel 都走这里，move>8px 的拖拽取消不算抬手）
					const held = Date.now() - holdStart;
					if (held >= 500) {
						// 已开菜单路径：不额外动作（菜单已在 500ms 时打开）
					} else {
						// 单击：由 click handler 统一走 toggle（免提开/关 or 手动录音）
					}
					cancel();
				};
				document.addEventListener("pointermove", onMoveGuarded, true);
				document.addEventListener("pointerup", onUpGuarded, true);
				document.addEventListener("pointercancel", onUpGuarded, true);
			});
			// 右键直接出管理菜单（preventDefault 屏蔽浏览器默认右键菜单）。触屏长按时
			// Android 会同时派发原生 contextmenu——800ms 内菜单已在则只 preventDefault
			// 不再翻转。触屏长按的主开菜单路径常是这里（先于 500ms timer 到点），
			// 开后同步拆掉 pressTimer，防 timer 到点把刚开的菜单 toggle 关掉（闪退）。
			iconBtn.addEventListener("contextmenu", (ev) => {
				ev.preventDefault();
				ev.stopPropagation();
				// 按住期间（长按链路）只吞不翻——治"菜单闪一下就没了"：原生 contextmenu
				// 晚到且超过去重窗时，绝不能再调 openVoiceManageMenu（toggle 语义会关菜单）。
				if (pressing) return;
				const recent = Date.now() - vfMenuOpenedAt < 800;
				if (recent && document.getElementById("dsh-aiyayi-voice-menu")) return;
				vfMenuOpenedAt = Date.now();
				if (pressTimer) { clearTimeout(pressTimer); pressTimer = null; }
				openVoiceManageMenu();
			});
			iconBtn.addEventListener("click", (ev) => {
				ev.stopPropagation();
				// 2026-12-22 退出兜底：进 toggle 前先清本代残留 timer（up/cancel 全被 host
				// 吞掉等历史缺陷留下的尾巴——timer 在则菜单随时可能复活录音），
				// 免提态退出必须连带清干净，不留任何复活路径。
				if (pressTimer) { clearTimeout(pressTimer); pressTimer = null; }
				// 长按已开菜单，随后的合成 click 别再误触发 toggle。
				if (longPressed) {
					longPressed = false;
					ev.preventDefault();
					return;
				}
				// 单击 toggle：免提态=退出；否则进入免提连续识别（开即收音，VAD 自动断句）
				if (handsFree) {
					// 免提态=退出：清 VAD/收音/菜单/两个 timer，全部标志复位（无论谁把置位）
					handsFree = false;
					stopVad();
					stopRec();
				} else {
					handsFree = true;
					if (recordingState) stopRec();
					startRec();
					startVad();
					iconBtn.title = "免提收音中…（再点一次退出）";
				}
			});
			// 底座与面板区域不进入长按判定（长按只挂图标本体）
			const swallowHost = (ev) => ev.stopPropagation();
			for (const type of ["pointerdown", "pointermove", "pointerup", "pointercancel", "pointerenter", "pointerleave", "mousedown", "mouseup", "click", "dblclick", "contextmenu"]) {
				host.addEventListener(type, swallowHost);
			}
			host.appendChild(iconBtn);
			voiceRootDispose = () => {
				try { host.remove(); } catch {}
			};
			// bug5 复发改版自愈（保留并强化）：①observer 改盯 document.body childList+
			// subtree——原版只盯 ttsBtn 且非 subtree，宿主把朗读按钮整个节点换掉时
			// observer 随旧节点死亡且不触发（失效路径实锤）；body 级监控覆盖任何层的
			// 移除/替换。②interval 永不自清（幂等重入无害），也修掉原版"clear 后重入
			// 走 setTimeout 单发、那次按钮若未出生就永久断链"的隐患。
			// bug5 四轮（李浩 08:31）：存在性判定核死——必须 getElementById 命中【且
			// isConnected===true】（脱离文档树的游离节点不算在），杜绝查错 id/查到
			// 已摘除节点引用的误判。observer 回调高频（body subtree 在 SPA 每次渲染
			// 都触发），回调用 rAF 节流一帧合并。
			const hostGone = () => {
				const el = document.getElementById("dsh-aiyayi-voice-toggle");
				return !(el && el.isConnected) || !document.getElementById("dsh-aiyayi-tts-toggle");
			};
			let moQueued = false;
			const mo = new MutationObserver(() => {
				if (moQueued) return;
				moQueued = true;
				requestAnimationFrame(() => {
					moQueued = false;
					if (hostGone()) ensureVoiceFloatingButton(ctx);
				});
			});
			mo.observe(document.body, { childList: true, subtree: true });
			const guard = setInterval(() => {
				syncVoiceHostPos(); // 顺带低频校准兄弟元素坐标（滚动/布局漂移兜底）
				if (hostGone()) ensureVoiceFloatingButton(ctx);
			}, 2000);
			const oldDispose = voiceRootDispose;
			voiceRootDispose = () => {
				try { mo.disconnect(); } catch {}
				clearInterval(guard);
				oldDispose();
			};
		}
		//#endregion

		/** 注册语音按钮到输入框 activity 槽（1.34.7 实测不可行：槽被官方实验语音包占用，保留备查）。 */
		function registerVoiceInputSlot(ctx, React) {
			if (!React?.createElement || typeof ctx.slots?.inject !== "function" || typeof ctx.slots?.register !== "function") {
				console.warn("dsh-aiyayi: react/slots 服务缺失，语音输入按钮未注册");
				return;
			}
			const VoiceButton = makeVoiceInputButton(React);
			ctx.effect(() => {
				let stopped = false;
				let attempts = 0;
				let disposeEntry = null;
				const register = () => {
					if (stopped) return;
					try {
						disposeEntry = ctx.slots.register({
							name: "conversation.input.activity",
							id: "dsh-aiyayi/voice-input",
							order: 20,
							inject: () => ({}),
						}, VoiceButton);
					} catch (error) {
						attempts += 1;
						if (attempts <= 10) setTimeout(register, 500);
						else console.warn("dsh-aiyayi: 语音按钮注册失败", error);
					}
				};
				const disposeInject = ctx.slots.inject("conversation.input.activity", () => {
					register();
					return () => { disposeEntry?.(); disposeEntry = null; };
				});
				return () => {
					stopped = true;
					disposeInject?.();
					disposeEntry?.();
					disposeEntry = null;
				};
			}, "dsh-aiyayi: voice input button");
		}

		exports.apply = apply;
		exports.inject = inject;
		// 测试钩子（仅供 node --test）：朗读清洗纯函数
		exports.__testing = {
			cleanForSpeech,
			stripMarkdown,
			splitSentencesForSpeech,
			matchaRememberServerEngine,
			matchaFetchToCache,
			resolveReplaySpan,
			resolveReplayText,
			// 测试注入口：重听聚合要读事件流快照，测试用它塞假 sessionsService。
			setSessionsServiceForTest: (s) => { sessionsService = s; },
		};
		return module.exports;
	}
});
