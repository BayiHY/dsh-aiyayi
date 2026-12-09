/**
 * aiyayi-remote-bridge — node 半边空壳：纯浏览器面插件（与 aiyayi-remote-jump 同型）。
 * 浏览器半边经 exports["./client"] 由 DSH 客户端模块系统发现（package.json
 * 声明 dsh.client + platform web）。
 */

/** Host plugin body — this package contributes nothing host-side. */
export function apply() {}
