// 1.34.0 新建会话排队等待（unknown workspace 治理）行为测试。
// client.js 是浏览器插件脚本：桩 window 接 factory，直取 __testing 的
// wsSnapshotReady / waitForWorkspacesReady / installWorkspaceReadyQueue，
// 用假 workspaces 流源 + 假 uiWorkspace 验证四条主路径：
// ① ready 前调用 startSession → 等首拍后才真正调原实现；
// ② 调用后流才 ready（订阅路径）与 ③ 轮询兜底路径都放行；
// ④ 超时回退：到点仍未 ready 也执行原实现（原行为可见，不静默挂死）；
// ⑤ openWorkspace（Promise 路径）等待排在链首、reject 原样透传；
// ⑥ 防呆：服务缺席/形状不符整体退回，不抛不炸；就绪时零等待直通。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const clientPath = path.join(root, "lib", "client.js");

// ---- 加载插件 factory（浏览器桩）----
let captured;
globalThis.window = { __ModuleLoader__: { load: (m) => { captured = m; } } };
// 最小 DOM 桩：apply() 顶层会摸 document/localStorage/navigator
const noop = () => {};
globalThis.document = {
	documentElement: {},
	getElementById: () => null,
	querySelectorAll: () => [],
	createElement: () => ({ style: {}, addEventListener: noop, appendChild: noop, addEventListenerOnce: noop }),
	body: { appendChild: noop },
	addEventListener: noop,
	visibilityState: "visible",
};
globalThis.localStorage = { getItem: () => null, setItem: noop, removeItem: noop };
// navigator 在 Node 24 是只读 getter，不覆写（client.js 顶层不依赖它）
globalThis.MutationObserver = class { observe() {} disconnect() {} };
globalThis.fetch = globalThis.fetch || (() => Promise.reject(new Error("no network in test")));
await import(pathToFileURL(clientPath).href);
assert.ok(captured?.factory, "client.js 应通过 window.__ModuleLoader__.load 注册 factory");

const pluginExports = captured.factory(() => {});
const T = pluginExports.__testing ?? {};
assert.equal(typeof T.wsSnapshotReady, "function", "__testing.wsSnapshotReady 应存在");
assert.equal(typeof T.waitForWorkspacesReady, "function", "__testing.waitForWorkspacesReady 应存在");
assert.equal(typeof T.installWorkspaceReadyQueue, "object" === typeof T.installWorkspaceReadyQueue ? "function" : "function", "installWorkspaceReadyQueue 应可取");

// ---- 假流源（WorkspaceSource 口径：getSnapshot + subscribe）----
function makeList(initialPhase) {
	const listeners = new Set();
	let phase = initialPhase;
	return {
		listeners,
		setPhase(p) { phase = p; for (const l of [...listeners]) l(); },
		source: {
			getSnapshot: () => ({ phase, items: phase === "ready" ? [{ workspaceId: "w1" }] : [] }),
			subscribe: (l) => { listeners.add(l); return () => listeners.delete(l); },
		},
	};
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("wsSnapshotReady：ready true / pending false / 缺源 false", () => {
	const { source } = makeList("ready");
	assert.equal(T.wsSnapshotReady(source), true);
	const { source: pend } = makeList("pending");
	assert.equal(T.wsSnapshotReady(pend), false);
	assert.equal(T.wsSnapshotReady(undefined), false);
	assert.equal(T.wsSnapshotReady({}), false);
});

test("startSession 排队：pending 时调用，ready 后原实现才执行", async () => {
	T.wsQueueTuning.setWaitMs(2000);
	T.wsQueueTuning.setTickMs(20);
	const list = makeList("pending");
	let called = 0;
	const nav = { startSession() { called += 1; } };
	const ctx = { workspaces: { list: list.source }, uiWorkspace: nav };
	T.installWorkspaceReadyQueue(ctx);
	nav.startSession();
	assert.equal(called, 0, "未就绪时不放行");
	await sleep(60);
	assert.equal(called, 0, "仍 pending：不放行");
	list.setPhase("ready");
	await sleep(60);
	assert.equal(called, 1, "就绪信号到达：放行一次");
});

test("轮询兜底：subscribe 缺失时也能靠轮询放行", async () => {
	T.wsQueueTuning.setWaitMs(2000);
	T.wsQueueTuning.setTickMs(20);
	const listeners = new Set();
	let phase = "pending";
	const list = {
		getSnapshot: () => ({ phase, items: [] }),
		// 故意不提供 subscribe
	};
	let called = 0;
	const nav = { startSession() { called += 1; } };
	const ctx = { workspaces: { list }, uiWorkspace: nav };
	T.installWorkspaceReadyQueue(ctx);
	nav.startSession();
	await sleep(40);
	assert.equal(called, 0);
	phase = "ready";
	await sleep(80);
	assert.equal(called, 1, "轮询发现就绪：放行");
});

test("超时回退：到点仍未 ready 也执行原实现（报错可见不挂死）", async () => {
	T.wsQueueTuning.setWaitMs(80);
	T.wsQueueTuning.setTickMs(20);
	const list = makeList("pending");
	let called = 0;
	const nav = { startSession() { called += 1; } };
	const ctx = { workspaces: { list: list.source }, uiWorkspace: nav };
	T.installWorkspaceReadyQueue(ctx);
	nav.startSession();
	await sleep(30);
	assert.equal(called, 0);
	await sleep(120);
	assert.equal(called, 1, "超时后回退原行为：放行原实现");
});

test("openWorkspace Promise 路径：等待排链首，reject 原样透传", async () => {
	T.wsQueueTuning.setWaitMs(2000);
	T.wsQueueTuning.setTickMs(20);
	const list = makeList("pending");
	let called = 0;
	const nav = {
		openWorkspace() {
			called += 1;
			return Promise.reject(new Error("uiWorkspace.connectWorkspace: unknown workspace ws-x"));
		},
	};
	const ctx = { workspaces: { list: list.source }, uiWorkspace: nav };
	T.installWorkspaceReadyQueue(ctx);
	const p = nav.openWorkspace("ws-x");
	await sleep(30);
	assert.equal(called, 0, "Promise 路径同样先等");
	list.setPhase("ready");
	await assert.rejects(() => p, /unknown workspace ws-x/, "原始错误对象原样透传");
	assert.equal(called, 1, "就绪后执行了原实现");
});

test("就绪时零等待直通：ready 状态下调用立即执行", async () => {
	const list = makeList("ready");
	let called = 0;
	const nav = { startSession() { called += 1; } };
	const ctx = { workspaces: { list: list.source }, uiWorkspace: nav };
	T.installWorkspaceReadyQueue(ctx);
	nav.startSession();
	assert.equal(called, 1, "已就绪：同步直通");
});

test("防呆：uiWorkspace 缺席不抛不炸；workspaces 形状不符仍可安全调用（等待后落回原实现）", async () => {
	T.wsQueueTuning.setWaitMs(60);
	T.wsQueueTuning.setTickMs(15);
	T.installWorkspaceReadyQueue(undefined); // 不应抛
	assert.ok(true);
	const nav = { startSession() {} };
	T.installWorkspaceReadyQueue({ uiWorkspace: nav, workspaces: { list: {} } }); // list 无 getSnapshot
	assert.equal(typeof nav.startSession, "function", "wrap 后仍是可调用方法");
	assert.doesNotThrow(() => nav.startSession(), "形状不符：同步调用不抛（等待超时后落回原实现）");
	await sleep(120);
	assert.ok(true, "超时路径走完无未处理异常");
});

test("防呆：startSession 原实现抛错也不炸等待链", async () => {
	T.wsQueueTuning.setWaitMs(2000);
	T.wsQueueTuning.setTickMs(20);
	const list = makeList("pending");
	const errors = [];
	const nav = { startSession() { throw new Error("boom"); } };
	const ctx = { workspaces: { list: list.source }, uiWorkspace: nav };
	T.installWorkspaceReadyQueue(ctx);
	nav.startSession();
	list.setPhase("ready");
	await sleep(60);
	// 原实现抛错被 catch 吞掉：不产生未处理 rejection、页面不炸
	assert.ok(true);
});

test("静态守卫：region 与接线齐备", () => {
	const src = readFileSync(clientPath, "utf8");
	assert.ok(src.includes("新建会话排队等待"), "region 标题应存在");
	assert.ok(src.includes("installWorkspaceReadyQueue(ctx)"), "apply 应有接线调用");
	assert.ok(src.includes("waitForWorkspacesReady"), "等待函数应存在");
	assert.ok(/WS_READY_WAIT_MS\s*=\s*8000/.test(src), "等待上限应为 8s");
});
