// 复读回退（2026-12-26）：历史消息/从未生成过音频的消息，matcha 重听走"按内容现合成"。
// 根因：enqueueMatchaSentence fineSplit-off 分支整段直入队 → 重播聚合 ≤3000 字成单段巨条，
// 8737 串行合成首句等全段（实测 220 字 4.5s / 1000 字 15.6s）撞 20s 超时 → 失败链。
// 修法：fineSplit-off 分支改走与晓晓 enqueueEdgeSentence / replayWithLedger 同一套
// splitSentencesForSpeech 切句入队；无文本消息给 flashToast 轻提示。
// 本测试两层：① splitter 纯函数行为（经 __testing）；② 源码结构守卫（三条路径共用同一
// 切分器、巨条直入队已被移除、无文本轻提示在位）。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const clientPath = path.join(root, "lib", "client.js");

// ---- 加载插件 factory（浏览器桩，与 client-tts-clean.test.mjs 同款最小桩） ----
let captured;
const store = new Map();
globalThis.localStorage = {
	getItem: (key) => (store.has(String(key)) ? store.get(String(key)) : null),
	setItem: (key, value) => void store.set(String(key), String(value)),
	removeItem: (key) => void store.delete(String(key)),
	clear: () => store.clear(),
};
globalThis.window = {
	__ModuleLoader__: { load: (m) => { captured = m; } },
	location: { port: "" },
};
await import(pathToFileURL(clientPath).href);
assert.ok(captured?.factory, "client.js 应通过 window.__ModuleLoader__.load 注册 factory");

const pluginExports = captured.factory(() => {
	throw new Error("factory 顶层不应 require（本测试只测纯函数与源码结构）");
});
const { splitSentencesForSpeech, matchaRememberServerEngine, matchaFetchToCache } = pluginExports.__testing ?? {};
assert.equal(typeof matchaRememberServerEngine, "function", "exports.__testing.matchaRememberServerEngine 应存在");
assert.equal(typeof splitSentencesForSpeech, "function", "exports.__testing.splitSentencesForSpeech 应存在");
assert.equal(typeof matchaFetchToCache, "function", "exports.__testing.matchaFetchToCache 应存在");

// ---- splitter 纯函数行为 ----
test("句界切分：句号/叹号/问号/换行为切点，句首标点剥除", () => {
	assert.deepEqual(splitSentencesForSpeech("你好。今天不错！真的吗？\n下一句。"), ["你好。", "今天不错！", "真的吗？", "下一句。"]);
});

test("句首剥除：破折号/逗号开头的句不念出记号", () => {
	assert.deepEqual(splitSentencesForSpeech("——嗯。，好的。"), ["嗯。", "好的。"]);
});

test("220 字兜底：无标点长文按 STREAM_SENTENCE_MAX 切块", () => {
	const long = "a".repeat(500);
	const out = splitSentencesForSpeech(long);
	assert.equal(out.length, 3);
	assert.deepEqual(out.map((s) => s.length), [220, 220, 60]);
});

test("恒等变换：完整单句进单句出（自动朗读上游句界不变的口径）", () => {
	assert.deepEqual(splitSentencesForSpeech("这是一句完整的话。"), ["这是一句完整的话。"]);
});

test("空输入与纯空白：返回空数组（消费端零入队）", () => {
	assert.deepEqual(splitSentencesForSpeech(""), []);
	assert.deepEqual(splitSentencesForSpeech("   \n  "), []);
});

// ---- 源码结构守卫 ----
const src = readFileSync(clientPath, "utf8");

function blockBetween(startMark, endMark) {
	const a = src.indexOf(startMark);
	assert.ok(a >= 0, "找不到起点标记: " + startMark);
	const b = src.indexOf(endMark, a + startMark.length);
	assert.ok(b > a, "找不到终点标记: " + endMark);
	return src.slice(a, b);
}

test("守卫：matcha fineSplit-off 分支走共享切句器（复读回退在位）", () => {
	const block = blockBetween("if (!matchaFineSplitActive()) {", "maintainMatchaPrefetch();");
	assert.ok(block.includes("splitSentencesForSpeech(String(text ?? \"\"))"), "fineSplit-off 分支应调用 splitSentencesForSpeech");
});

test("守卫：整段直入队的巨条路径已移除", () => {
	assert.ok(!src.includes("matchaQueue.push({ text: String(text ?? \"\"), key: matchaNextKey++ });"), "不应再有整段直入队");
});

test("守卫：晓晓 enqueueEdgeSentence 与重播账本共用同一 splitter", () => {
	const edge = blockBetween("function enqueueEdgeSentence", "maintainEdgePrefetch();");
	assert.ok(edge.includes("splitSentencesForSpeech(String(text ?? \"\"))"), "enqueueEdgeSentence 应走共享切句器");
	const replay = blockBetween("function replayWithLedger", "startPlaybackLedger();");
	assert.ok(replay.includes("splitSentencesForSpeech(cleanFull)"), "replayWithLedger 应走共享切句器");
});

test("守卫：重听无文本给 flashToast 轻提示（不静默不炸 UI）", () => {
	assert.ok(src.includes("flashToast(\"♪ 这条没有可朗读的文本\")"), "onReplayClick 无文本分支应有 flashToast 提示");
});

// ---- matchaRememberServerEngine 引擎名判据守卫（2026-12-26 续单） ----
// 合法集与 8737 服务端 TTS_ENGINE 白名单对齐：matcha/baker/melo 三值
// （voicepipe/asr_server.py L290-292：not in 三值集合则回落 matcha；/tts/ready 原样透传）。
test("判据收全服务端合法引擎名：matcha/baker/melo 都落盘 serverEngine", () => {
	store.delete("dsh-aiyayi-tts.serverEngine");
	for (const eng of ["matcha", "baker", "melo"]) {
		store.delete("dsh-aiyayi-tts.serverEngine");
		matchaRememberServerEngine(eng);
		assert.equal(store.get("dsh-aiyayi-tts.serverEngine"), eng, eng + " 应被记录");
	}
});
test("判据去重无重复值；非法引擎名不落盘", () => {
	const body = src.match(/function matchaRememberServerEngine[\s\S]*?\n\t\t\}/)?.[0];
	assert.ok(body, "找不到 matchaRememberServerEngine 函数体");
	const eqs = [...body.matchAll(/=== "([a-z]+)"/g)].map((m) => m[1]);
	assert.deepEqual(eqs.sort(), ["baker", "matcha", "melo"], "判据应恰为三值、无重复");
	store.delete("dsh-aiyayi-tts.serverEngine");
	matchaRememberServerEngine("melo-tts");
	matchaRememberServerEngine("");
	matchaRememberServerEngine(undefined);
	assert.equal(store.get("dsh-aiyayi-tts.serverEngine"), undefined, "非法名不得落盘");
});

// ---- 在途去重守卫（2026-12-27 复读提速）：并发同句共享同一合成请求 ----
// 根因：replayWithLedger 3 路 worker 对队首句 matchaFetchToCache 后，maintainMatchaPrefetch
// 又为同一句建槽再发一路——8737 串行锁下重复请求排在真实消费请求之前，首声被顶到队尾。
test("在途去重：并发同句只发一次 POST，pump 与 worker 共享同一 promise", async () => {
	let posts = 0;
	const origFetch = globalThis.fetch;
	globalThis.fetch = async () => {
		posts += 1;
		await new Promise((r) => setTimeout(r, 30)); // 模拟合成窗口
		return { ok: true, blob: async () => new Blob([new Uint8Array([1, 2, 3])]) };
	};
	try {
		const [a, b] = await Promise.all([matchaFetchToCache("去重探针句。"), matchaFetchToCache("去重探针句。")]);
		assert.equal(posts, 1, "并发同句应只发一次 POST");
		assert.ok(a instanceof Blob && b instanceof Blob, "两路都拿到同一音频 blob");
		// 结算后再次请求：命中 matchaAudioCache，仍零 POST
		const c = await matchaFetchToCache("去重探针句。");
		assert.equal(posts, 1, "结算后应走缓存不再发 POST");
		assert.ok(c instanceof Blob);
	} finally {
		globalThis.fetch = origFetch;
	}
});
