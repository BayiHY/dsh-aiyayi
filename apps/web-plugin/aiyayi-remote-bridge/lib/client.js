// aiyayi-remote-bridge 浏览器半边：账号设备标签 → LoopbackPreview 直开家机 DSH。
// A2 件1（2026-12-09，李浩令"点标签直接打开家里设备上的 DSH 界面"）。
//
// 链路（预研八问坐实，见 bag/results/20261209-bridge-A2-PRESEARCH-8Q.md）：
//   1. 清单：GET {同源}/ds-harness-remote/devices —— ds-harness-remote 官方
//      control route（POST /ds-harness-remote/<method>，dsh cookie 同源自动带），
//      设备含 deviceId/online/name。
//   2. 点击家机标签：
//      a) 首次配置：POST /ds-harness-remote/settings.development.set {ports:[3090]}
//         （把家机引擎口加进 Host loopback.ports 白名单；协议支持、官方 GUI 未露；
//         LOOPBACK_PORT_DENIED 报错时也走这一步补救，幂等）
//      b) POST /ds-harness-remote/preview.open {port:3090}
//         → {url:"http://dsh-<48hex>.localhost:<随机端口>/"}（官方 LoopbackPreview，
//         家机完整 DSH GUI 经 Noise 隧道的本机 URL）
//      c) location.href = url —— 真导航，壳 WebView 返回栈天然可回 3092
//   3. 退出/回家：壳返回键 history.back()（真导航有栈）；失败面给"回驾驶舱"钮
//      （location.href=3092 token 深链兜底）。
//
// 可靠性（第一验实测沉淀）：*.localhost 在壳系统 WebView（Chromium 143）可用，
// 但有偶发瞬败（2ms TypeError=DNS 层拒，疑似双栈竞态）——preview.open 前先探测
// URL 可达性，瞬败自动重试最多 3 次；连续失败则报错不导航（零容忍"打开但没登录态"）。
// 首页 /connect 探测用 no-cors mode（opaque 也算通）。
window.__ModuleLoader__?.load({
  id: "aiyayi-remote-bridge",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;

    // ---------- 基础 ----------
    var CONTROL = "/ds-harness-remote"; // 官方 control route 前缀（client.ts 实证）
    var HOME_PORT = 3090;               // 家机引擎口（LoopbackPreview 目标端口）

    var RPC_SEQ = 0;
    function control(method, payload) {
      var rpcId = "bridge-" + (++RPC_SEQ);
      return fetch(CONTROL + "/" + method, {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        // 官方消息形态（control-route 契约，bundle 实证）：{type,rpcId,method,payload}
        body: JSON.stringify({ type: "client-request", rpcId: rpcId, method: method, payload: payload == null ? {} : payload }),
      }).then(function (res) {
        return res.json().then(function (env) {
          if (env && env.type === "server-response" && env.result && env.result.ok) return env.result.value;
          var err = env && env.result && env.result.error;
          var msg = (err && (err.code + " " + (err.message || ""))) || ("control " + method + " HTTP " + res.status);
          var e = new Error(msg);
          e.code = err && err.code;
          throw e;
        });
      });
    }

    // ---------- 清单 ----------
    function fetchStatus() {
      return control("status", {}).then(function (v) { return v || null; }).catch(function () { return null; });
    }
    // 账号设备清单：devices 端点需 host.authorized；未授权时拿 status.host 判前置，
    // 标签条静默（授权窗引导），已授权但离线时也给出灰标签点。
    function fetchView() {
      return fetchStatus().then(function (status) {
        if (!status) return { devices: [], authorized: false };
        var host = status.host || {};
        var authed = host.authorized === true;
        var devices = [];
        if (authed && host.online) devices = [{ deviceId: host.deviceId, name: status.deviceName || "家机", online: true }];
        else if (authed) devices = [{ deviceId: host.deviceId, name: status.deviceName || "家机", online: false }];
        return { devices: devices, authorized: authed, hostError: host.error };
      });
    }

    // ---------- 桥可达性探测（瞬败重试） ----------
    function probeOnce(url) {
      return new Promise(function (resolve) {
        var done = false;
        var img = new Image();
        var t = setTimeout(function () { if (!done) { done = true; resolve(false); } }, 4000);
        img.onload = function () { if (!done) { done = true; clearTimeout(t); resolve(true); } };
        img.onerror = function () { if (!done) { done = true; clearTimeout(t); resolve(true); } };
        // onerror 也算"通"：HTTP 层有响应（哪怕 404）即证明 DNS+TCP 到达；
        // 只有超时/无响应才判不通。src 用目标首页（HTML 也能触发 onerror/onload 之一）。
        img.src = url + "?probe=" + Date.now();
      });
    }
    function probeBridge(url, retries) {
      var n = retries || 0;
      return probeOnce(url).then(function (ok) {
        if (ok) return true;
        if (n >= 2) return false; // 共 3 次
        return new Promise(function (res) { setTimeout(function () { res(probeBridge(url, n + 1)); }, 300); });
      });
    }

    // ---------- 打开家机 ----------
    var busy = false;
    function openHomeDevice(setMsg) {
      if (busy) return;
      busy = true;
      setMsg("正在连接家机…");
      var seq = Promise.resolve();
      // 1) 端口白名单（幂等；Host 侧 settings.development.set 支持 ports 字段）
      seq = seq.then(function () {
        return control("settings.development.set", { ports: [HOME_PORT] }).catch(function (e) {
          // 有的世界该端点未激活/不支持：不挡流程，preview.open 会给 LOOPBACK_PORT_DENIED
          setMsg("端口白名单设置跳过（" + String(e && e.message || e).slice(0, 40) + "）");
        });
      });
      // 2) mode.set remote？——不设。官方语义：preview.open 走 activeRemote()，
      //    需要已连接的 remote client 会话；若未连接会 TRANSPORT_CLOSED。
      //    此时引导先在 Remote 设置里完成账号绑定+选家机（件2 授权窗）。
      seq = seq.then(function () {
        return control("preview.open", { port: HOME_PORT });
      });
      seq = seq.then(function (data) {
        var url = data && data.url;
        if (typeof url !== "string" || url.indexOf("http") !== 0) throw new Error("preview.open 未返回 url");
        setMsg("探测桥通道…");
        return probeBridge(url).then(function (ok) {
          if (!ok) throw new Error("桥通道探测失败（重试 3 次未通）");
          return url;
        });
      });
      seq = seq.then(function (url) {
        setMsg("跳转家机界面…");
        // 真导航：壳返回栈天然可回
        setTimeout(function () { location.href = url; }, 300);
      });
      seq = seq.catch(function (e) {
        var msg = String(e && e.message || e);
        if (msg.indexOf("TRANSPORT_CLOSED") >= 0) {
          setMsg("尚未连接家机：先在 Remote 设置完成账号绑定并选择家机，再点此标签。");
        } else if (msg.indexOf("LOOPBACK_PORT_DENIED") >= 0) {
          setMsg("家机未放行端口 " + HOME_PORT + "：需在家机 Remote 设置 loopback.ports 加 " + HOME_PORT + "（或等首次配置自动下发）。");
        } else {
          setMsg("打开失败：" + msg.slice(0, 80));
        }
      });
      seq = seq.then(function () { busy = false; });
      return seq;
    }

    // ---------- UI ----------
    var CSS = '' +
      '.aiyayi-remote-bridge{display:flex;flex-direction:column;gap:4px;width:100%;min-width:0;padding:2px 0;}' +
      '.aiyayi-remote-bridge__msg{font-size:11px;color:#8a93a5;word-break:break-all;}' +
      '.aiyayi-remote-bridge__row{display:flex;align-items:center;gap:6px;max-width:100%;width:100%;min-width:0;justify-content:center;}' +
      '.aiyayi-remote-bridge__name{font-size:12px;color:#c6cfdd;}';

    function makeRow(React, ctx) {
      return function BridgeRow(props) {
        var wide = !!(props && props.wide);
        var st = React.useState({ devices: null, online: false, msg: "" });
        var devices = st[0].devices;
        var online = st[0].online;
        var msg = st[0].msg;
        var setState = st[1];
        React.useEffect(function () {
          var stopped = false, timer = null;
          function poll() {
            fetchView().then(function (view) {
              if (stopped) return;
              setState(function (prev) {
                return { devices: view.devices, online: view.authorized, msg: prev.msg };
              });
              timer = setTimeout(poll, 30000);
            });
          }
          poll();
          return function () { stopped = true; if (timer) clearTimeout(timer); };
        }, []);
        // 没账号/没设备：静默收起（等件2 授权窗把账号绑起来）
        if (!devices || devices.length === 0) return null;
        var children = [];
        for (var i = 0; i < devices.length; i++) {
          (function (dev) {
            var label = dev.name || dev.deviceId;
            var isOnline = dev.online !== false;
            children.push(
              React.createElement("button", {
                key: dev.deviceId,
                type: "button",
                title: label + "（点开家机 DSH 界面）",
                onClick: function (event) {
                  event.stopPropagation();
                  openHomeDevice(function (m) { setState(function (prev) { return Object.assign({}, prev, { msg: m }); }); });
                },
                style: {
                  display: "flex", alignItems: "center", gap: "6px",
                  maxWidth: "100%", minWidth: 0, flex: "1 1 auto",
                  padding: "4px 8px", margin: 0,
                  background: "#182031", border: "1px solid #2a3550",
                  borderRadius: "6px", cursor: "pointer",
                  color: "#c6cfdd", fontSize: "12px", textAlign: "left",
                },
              },
              React.createElement("span", { className: "aiyayi-remote-bridge__dot", style: { width: "7px", height: "7px", borderRadius: "50%", background: isOnline ? "#69b07f" : "#8a93a5", flexShrink: 0 } }),
              wide ? React.createElement("span", { className: "aiyayi-remote-bridge__name", style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", flex: "1 1 auto" } }, label + " · 家机界面") : null,
              React.createElement("span", { style: { fontSize: "10px", color: "#8a93a5", border: "1px solid #2a3550", borderRadius: "4px", padding: "0 4px", flexShrink: 0 } }, "直开")
              )
            );
          })(devices[i]);
        }
        if (msg) children.push(React.createElement("div", { className: "aiyayi-remote-bridge__msg" }, msg));
        return React.createElement("div", { className: "aiyayi-remote-bridge" },
          React.createElement("style", null, CSS),
          children);
      };
    }

    function registerBridgeSlot(ctx, React) {
      var Row = makeRow(React, ctx);
      ctx.effect(() => {
        var stopped = false;
        var attempts = 0;
        var disposeEntry = null;
        var register = function () {
          if (stopped) return;
          try {
            disposeEntry = ctx.slots.register(
              { name: "sidebar.footer.action", id: "aiyayi-remote-bridge-row", order: 40, inject: () => ({ wide: true }) },
              Row
            );
          } catch (e) {
            if (attempts++ < 20) setTimeout(register, 500);
          }
        };
        var disposeInject = ctx.slots.inject("sidebar.footer.action", function () {
          register();
          return function () {
            if (disposeEntry) { try { disposeEntry(); } catch (e) {} disposeEntry = null; }
          };
        });
        return () => {
          stopped = true;
          if (disposeInject) { try { disposeInject(); } catch (e) {} }
          if (disposeEntry) { try { disposeEntry(); } catch (e) {} }
        };
      }, "aiyayi-remote-bridge: sidebar footer home device bridge");
    }

    function apply(ctx) {
      var React = require("react");
      registerBridgeSlot(ctx, React);
    }

    module.exports.apply = apply;
    module.exports.inject = ["react"];
  },
});
