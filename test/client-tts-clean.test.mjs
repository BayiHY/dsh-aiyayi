// 朗读清洗（stripMarkdown/cleanForSpeech）+ 消息气泡重听静态守卫测试。
// client.js 是浏览器插件脚本：通过 window.__ModuleLoader__.load 注册 factory，
// 这里用桩 window 接住 factory，再调 exports.__testing 拿纯函数直接测。
// 另有一组源码结构守卫：确保两条朗读路径共用清洗、重听按钮注册要素齐全。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const clientPath = path.join(root, "lib", "client.js");

// ---- 加载插件 factory（浏览器桩） ----
let captured;
// client.js factory 顶层现读 localStorage（开关/引擎/端点等），给最小内存桩：
// 不写这个桩时 factory 在 L2830 getItem 直接 TypeError，24 条用例一条都跑不到。
const store = new Map();
globalThis.localStorage = {
	getItem: (key) => (store.has(String(key)) ? store.get(String(key)) : null),
	setItem: (key, value) => void store.set(String(key), String(value)),
	removeItem: (key) => void store.delete(String(key)),
	clear: () => store.clear(),
};
globalThis.window = {
	__ModuleLoader__: { load: (m) => { captured = m; } },
	location: { port: "" }, // factory 顶层按端口判 PC/Android
};
await import(pathToFileURL(clientPath).href);
assert.ok(captured?.factory, "client.js 应通过 window.__ModuleLoader__.load 注册 factory");

const pluginExports = captured.factory(() => {
	throw new Error("factory 顶层不应 require（本测试只测清洗纯函数）");
});
const { cleanForSpeech, stripMarkdown } = pluginExports.__testing ?? {};
assert.equal(typeof cleanForSpeech, "function", "exports.__testing.cleanForSpeech 应存在");
assert.equal(typeof stripMarkdown, "function", "exports.__testing.stripMarkdown 应存在");

// ---- 清洗用例（任务要求 ≥8 类，逐条对过） ----
test("加粗/斜体记号剥掉只留文字", () => {
	assert.equal(cleanForSpeech("**加粗**内容"), "加粗内容");
	assert.equal(cleanForSpeech("请 *注意* 这里"), "请 注意 这里");
	assert.equal(stripMarkdown("__粗体__与~~删除线~~"), "粗体与删除线");
});

test("单星斜体紧贴中文也剥掉（前导不再只认行首/空白/左括号）", () => {
	assert.equal(cleanForSpeech("这是*斜体*文本"), "这是斜体文本");
	assert.equal(cleanForSpeech("这是*斜体*，后面还有"), "这是斜体，后面还有");
});

test("标题记号剥掉（含无空格 #标题）", () => {
	assert.equal(cleanForSpeech("# 一级标题\n正文"), "一级标题\n正文");
	assert.equal(cleanForSpeech("##二级标题"), "二级标题");
});

test("行内代码去反引号留内容", () => {
	assert.equal(cleanForSpeech("用 `console.log` 打印"), "用 console.log 打印");
});

test("链接只念文字，裸 URL 念『链接』", () => {
	assert.equal(cleanForSpeech("[官网](https://example.com)在这"), "官网在这");
	assert.equal(cleanForSpeech("见 https://a.example/x 结束"), "见 链接 结束");
});

test("列表行首记号去掉只留条目", () => {
	assert.equal(cleanForSpeech("- 甲\n1. 乙\n* 丙"), "甲\n乙\n丙");
});

test("表格：分隔行整行去、数据行去竖线留单元格", () => {
	assert.equal(
		cleanForSpeech("| 名 | 值 |\n| --- | --- |\n| 甲 | 1 |"),
		"名 值\n甲 1",
	);
});

test("纯中文与标点换行零损伤", () => {
	assert.equal(cleanForSpeech("你好，世界。"), "你好，世界。");
	assert.equal(cleanForSpeech("第一句。\n\n第二句？"), "第一句。\n\n第二句？");
});

test("含星号算术不被误伤（2 * 3 / 2 ** 3）", () => {
	assert.equal(cleanForSpeech("算一下 2 * 3 等于几"), "算一下 2 * 3 等于几");
	assert.equal(cleanForSpeech("算 2 ** 3 和 2 * 3 * 4"), "算 2 ** 3 和 2 * 3 * 4");
});

// ---- 星号不出声（1.30.7）：代码片段与中文邻接的孤立双星残留 ----
// 金样本（李浩 2026-12-10 08:50 实听：朗读把字面 ** 念成"星号星号"）逐字入断言。
test("金样本：code span 内字面 ** 不再念出来", () => {
	assert.equal(
		cleanForSpeech("是听到 `**` 两个连着（成对的 markdown 加粗符号残留）"),
		"是听到 两个连着（成对的 markdown 加粗符号残留）",
	);
});

test("code span 内星号记号随反引号一起剥，普通内容照念", () => {
	assert.equal(cleanForSpeech("用 `a**b` 表示"), "用 ab 表示");
	assert.equal(cleanForSpeech("`代码 *斜* 里`外"), "代码 斜 里外");
	assert.equal(cleanForSpeech("用 `console.log` 打印"), "用 console.log 打印");
});

test("中文邻接与行首的孤立 ** 剥掉", () => {
	assert.equal(cleanForSpeech("话**说"), "话说");
	assert.equal(cleanForSpeech("，** 两个连着"), "， 两个连着");
	assert.equal(cleanForSpeech("** 开头残留"), "开头残留");
	assert.equal(cleanForSpeech("** 重点"), "重点");
});

test("算术星号回归：幂/乘邻接运算数不误伤", () => {
	assert.equal(cleanForSpeech("3**4=48"), "3**4=48");
	assert.equal(cleanForSpeech("x**2 次方"), "x**2 次方");
	assert.equal(cleanForSpeech("2*3**4"), "2*3**4");
	assert.equal(cleanForSpeech("2 *** 3"), "2 *** 3");
	assert.equal(cleanForSpeech("hello ** world"), "hello ** world");
});

test("围栏代码块整块不念，图片记号去掉", () => {
	assert.equal(cleanForSpeech("前```js\nsecret()\n```后"), "前 后");
	assert.equal(stripMarkdown("![截图](https://x/y.png)看图"), "看图");
});

test("残留孤立反引号去掉，不念反引号本身", () => {
	assert.equal(cleanForSpeech("`孤立标记"), "孤立标记");
});

test("超长文本截断带提示尾", () => {
	const out = cleanForSpeech("甲".repeat(3000));
	assert.ok(out.length < 3000, "超长应截断");
	assert.ok(out.endsWith("……后面还有内容就不念了"), "截断应带提示尾");
});

// ---- 结构守卫：两条朗读路径共用清洗 + 重听按钮注册要素 ----
test("普通朗读与分句流式路径都过 cleanForSpeech（改一处漏一处会被抓）", () => {
	const src = readFileSync(clientPath, "utf8");
	// 定义 1 处 + speak/enqueueSentence/edgeEnqueueSentence 三处调用
	const calls = src.match(/cleanForSpeech\(/g) ?? [];
	assert.ok(calls.length >= 4, `cleanForSpeech 调用点应 ≥4，实际 ${calls.length}`);
	assert.match(src, /function speak\(text\) \{[^}]*const clean = cleanForSpeech\(text\);/);
	assert.match(src, /function enqueueSentence\([^)]*\) \{[^}]*const clean = cleanForSpeech\(text\);/);
	assert.match(src, /function edgeEnqueueSentence\([^)]*\) \{[^}]*const clean = cleanForSpeech\(text\);/);
});

test("重听按钮注册要素齐全（方案A）", () => {
	const src = readFileSync(clientPath, "utf8");
	assert.match(src, /const inject = \["sessions", "slots"\];/, "inject 需补 slots");
	assert.match(src, /id: "dsh-aiyayi\/tts-replay"/, "槽 entry id");
	assert.match(src, /ctx\.slots\.inject\("conversation\.chat\.assistant-actions"/, "槽 inject");
	assert.match(src, /dsh-aiyayi-tts\.played/, "播过登记 localStorage key");
	assert.match(src, /markPlayedIfRead\(streamAttempts/, "default 流式侧播过登记");
	assert.match(src, /markPlayedIfRead\(edgeAttempts/, "edge 流式侧播过登记");
	assert.match(src, /exports\.__testing = \{/, "测试钩子");
	assert.match(src, /edgeAudio\.pause\(\);/, "叠音修复：edgeFinishOne 收口必须显式 pause 旧音频");
});

// ---- 重播范围升级（2026-12-05）：聚合"上一条用户消息之后的全部助手回复" ----
// 事件流形状按真实档案实证（2026-12-05，/root/.dsh-launch/sessions 解包统计）：
// assistant/message 逐条 append 带 seq 与截至当时全文；user/message 是边界。

/** 造假事件流：entries 数组形状与 getSnapshot().entries 一致。 */
function fakeEntries(spec) {
	return spec.map(([type, seq, data]) => ({ event: { type, seq, surfaceOp: "append", data } }));
}

function withSessions(entries) {
	pluginExports.__testing.setSessionsServiceForTest({
		binding: () => ({ eventSource: { getSnapshot: () => ({ entries }) } }),
	});
}

test("重播聚合：上条 user 消息之后的全部 assistant 回复按序串全", () => {
	const entries = fakeEntries([
		["assistant/message", 10, { message: { id: "m-old", content: [{ type: "text", text: "上一轮" }] } }],
		["user/message", 20, { message: { id: "u1", content: [{ type: "text", text: "问一句" }] } }],
		["assistant/message", 30, { message: { id: "m1", content: [{ type: "text", text: "第一段回复" }] } }],
		["assistant/message", 40, { message: { id: "m2", content: [{ type: "text", text: "第二段回复" }] } }],
	]);
	withSessions(entries);
	const span = pluginExports.__testing.resolveReplaySpan("s1", "m1");
	assert.ok(span && !span.single, "应聚合为多块");
	assert.equal(span.text, "第一段回复\n第二段回复");
});

test("重播聚合：目标消息多条 append 取最新全文（后见覆盖）", () => {
	const entries = fakeEntries([
		["user/message", 10, {}],
		["assistant/message", 20, { message: { id: "m1", content: [{ type: "text", text: "流式前半" }] } }],
		["assistant/message", 30, { message: { id: "m1", content: [{ type: "text", text: "流式前半+后半" }] } }],
	]);
	withSessions(entries);
	const span = pluginExports.__testing.resolveReplaySpan("s1", "m1");
	assert.equal(span.text, "流式前半+后半");
});

test("重播聚合：文本块之外的 content（图片占位等）不进朗读", () => {
	const entries = fakeEntries([
		["user/message", 10, {}],
		["assistant/message", 20, { message: { id: "m1", content: [{ type: "image", url: "x.png" }, { type: "text", text: "图说明" }] } }],
	]);
	withSessions(entries);
	const span = pluginExports.__testing.resolveReplaySpan("s1", "m1");
	assert.equal(span.text, "图说明");
});

test("重播边界缺失：窗口里没有 user 消息 → 保守只读目标块（single=true）", () => {
	const entries = fakeEntries([
		["assistant/message", 20, { message: { id: "m1", content: [{ type: "text", text: "本块" }] } }],
		["assistant/message", 30, { message: { id: "m2", content: [{ type: "text", text: "别的块" }] } }],
	]);
	withSessions(entries);
	const span = pluginExports.__testing.resolveReplaySpan("s1", "m1");
	assert.ok(span && span.single, "应保守退回单块");
	assert.equal(span.text, "本块");
});

test("重播聚合：边界取'最近一条' user 消息，不把更早轮卷进来", () => {
	const entries = fakeEntries([
		["assistant/message", 5, { message: { id: "m-old", content: [{ type: "text", text: "更早轮" }] } }],
		["user/message", 10, {}],
		["assistant/message", 15, { message: { id: "m-mid", content: [{ type: "text", text: "上一轮" }] } }],
		["user/message", 20, {}],
		["assistant/message", 25, { message: { id: "m1", content: [{ type: "text", text: "当前轮" }] } }],
	]);
	withSessions(entries);
	const span = pluginExports.__testing.resolveReplaySpan("s1", "m1");
	assert.equal(span.text, "当前轮");
});

test("重播超长截断：超过上限保护到 REPLAY_MAX_CHARS", () => {
	const long = "长".repeat(4000);
	const entries = fakeEntries([
		["user/message", 10, {}],
		["assistant/message", 20, { message: { id: "m1", content: [{ type: "text", text: long }] } }],
	]);
	withSessions(entries);
	const span = pluginExports.__testing.resolveReplaySpan("s1", "m1");
	assert.equal(span.text.length, 3000);
});

test("重播：目标消息不在事件流窗口 → 返回 null 走 DOM 兜底路径", () => {
	withSessions(fakeEntries([["user/message", 10, {}]]));
	assert.equal(pluginExports.__testing.resolveReplaySpan("s1", "nope"), null);
});
