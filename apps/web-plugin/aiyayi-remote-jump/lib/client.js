// aiyayi-remote-jump 浏览器半边：侧栏底部设备标签卡片。
// 方案：docs/remote-devices-jump-方案与原型-20261208.md §4.2（一期 window.open 路线）。
// 注册形态照现役样板 dsh-aiyayi/lib/client.js：window.__ModuleLoader__.load 工厂，
// apply(ctx) 内 ctx.slots.inject('sidebar.footer.action') + ctx.slots.register(...)。
// 数据：GET /api/remote/devices（loopback 直连面板：3092 GUI→3093 优先、3090
// GUI→3091 优先，见 defaultOrigins；localStorage aiyayi-remote-jump.panel-origin 可覆盖），
// 失败静默收起入口（面板未部署端点/未启动时不碍事）。
window.__ModuleLoader__?.load({
  id: "aiyayi-remote-jump",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;

    // 面板绝对地址（方案 §2.3：GUI 不代理面板端口，必须 loopback 直连）。
    // localStorage 可覆盖，便于换世界调试。
    // 默认依世界定序（施工修正，依据 Q3 §2.3 现态）：3092 GUI → 3093 优先；
    // 其余（3090 生产 GUI）→ 3091 优先——若一律 3093 先行，其 200+空列表会
    // 永远掩盖 3091 的真数据（端点成功≠有设备，成功不应回退）。
    var PANEL_ORIGIN_KEY = "aiyayi-remote-jump.panel-origin";
    function defaultOrigins() {
      if (location.port === "3092") return ["http://127.0.0.1:3093", "http://127.0.0.1:3091"];
      return ["http://127.0.0.1:3091", "http://127.0.0.1:3093"];
    }
    function panelOrigins() {
      try {
        var custom = localStorage.getItem(PANEL_ORIGIN_KEY);
        if (custom && custom.trim()) return [custom.trim()];
      } catch (e) {}
      return defaultOrigins();
    }

    // 同机判据只比 hostname（方案 §1.4，与面板 isSameMachine 口径对齐）。
    function isSameMachine(url) {
      try {
        return new URL(url).hostname === location.hostname;
      } catch (e) {
        return false;
      }
    }

    // 当前设备判据（RESEARCH-Q3 §4.2-2 补强）：host+port 级比对（URL.host 对
    // 默认端口自带省略归一，不会因 80/443 误判）。端点的 same 字段只分同机/
    // 跨机，「本页」必须自己算；当前设备标签渲染为不可点的强调态。
    function isCurrentDevice(url) {
      try {
        return new URL(url).host === location.host;
      } catch (e) {
        return false;
      }
    }

    function openDevice(dev) {
      if (isSameMachine(dev.url)) {
        location.href = dev.url; // 同机：本窗直跳（3090↔3092 同机场景）
      } else {
        window.open(dev.url, "_blank", "noopener"); // 跨机：新窗
      }
    }

    /**
     * PanelBackRow：「‹ 面板」返回钮（Q3 §4.3）。
     * 行为=location.href 跳面板控制台根；从面板回 GUI 靠面板 /dsh 标签条现役
     * 互跳链路，不新增返回栈。可见性=devices 拉取成功才显示（与标签条同生命
     * 周期）——面板未部署端点的世界不出现死钮。不做 history.back()（用户可能
     * 从书签直入，back 会出 GUI 域外）；跳转无损不做确认弹层。
     */
    function makePanelBackRow(React) {
      return function PanelBackRow() {
        var state = React.useState({ ready: false, origin: null });
        var ready = state[0].ready;
        var origin = state[0].origin;
        var setPanelState = state[1];
        React.useEffect(function () {
          var stopped = false;
          function tryFetch() {
            if (stopped) return;
            fetchDevices().then(function (list) {
              if (stopped) return;
              if (list !== null) {
                // 取首个成功源作为面板根（list 即来自该源）
                setPanelState(function (prev) {
                  return { ready: true, origin: prev.origin || resolveServingOrigin() };
                });
              } else {
                setTimeout(tryFetch, 60000); // 与标签条同节奏：失败降频重试
              }
            });
          }
          tryFetch();
          return function () { stopped = true; };
        }, []);
        if (!ready || !origin) return null;
        return React.createElement(
          "button",
          {
            type: "button",
            title: "回到面板控制台",
            onClick: function (event) {
              event.stopPropagation();
              location.href = origin + "/";
            },
            style: {
              display: "flex", alignItems: "center", gap: "6px",
              maxWidth: "100%", minWidth: 0, width: "100%",
              padding: "4px 8px", margin: 0,
              background: "#182031", border: "1px solid #2a3550",
              borderRadius: "6px", cursor: "pointer",
              color: "#8a93a5", fontSize: "12px", textAlign: "left",
              justifyContent: "center",
            },
          },
          "‹ 面板"
        );
      };
    }

    // fetchDevices 依序试源，成功时记住「哪个源出的数」给返回钮用。
    var servedOrigin = null;
    function resolveServingOrigin() {
      if (servedOrigin) return servedOrigin;
      var origins = panelOrigins();
      return origins[0];
    }
    function fetchDevices() {
      var origins = panelOrigins();
      var idx = 0;
      function attempt() {
        if (idx >= origins.length) return Promise.resolve(null);
        var origin = origins[idx++];
        return fetch(origin + "/api/remote/devices", { mode: "cors" })
          .then(function (res) {
            if (!res.ok) return null;
            return res.json();
          })
          .then(function (data) {
            if (!data || !data.ok || !Array.isArray(data.devices)) return attempt();
            servedOrigin = origin;
            // 端点成功≠有设备（16:52 实锤：3093=200 空、3091=200 有数据）：
            // 空列表同样回退下一源，否则对面世界的真数据被"成功空"永久掩盖
            if (data.devices.length === 0) return attempt();
            return data.devices.filter(function (d) {
              return d && typeof d.url === "string" && typeof d.name === "string";
            });
          })
          .catch(function () { return attempt(); });
      }
      return attempt();
    }

    // 暗色主题素材对齐面板（方案 §2.3：#182031 卡 / #2a3550 边 / #8a93a5 次要字）。
    var CSS = '' +
      '.aiyayi-remote-jump{display:flex;flex-direction:column;gap:4px;width:100%;min-width:0;padding:2px 0;}' +
      '.aiyayi-remote-jump__dot{width:7px;height:7px;border-radius:50%;background:#8a93a5;flex-shrink:0;}' +
      '.aiyayi-remote-jump__label{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}' +
      '.aiyayi-remote-jump__badge{font-size:10px;color:#8a93a5;border:1px solid #2a3550;border-radius:4px;padding:0 4px;flex-shrink:0;}' +
      '.aiyayi-remote-jump__row{display:flex;align-items:center;gap:6px;max-width:100%;width:100%;min-width:0;justify-content:center;}' +
      '.aiyayi-remote-jump__name{font-size:12px;color:#c6cfdd;}';

    /** 造标签行组件（React 由 registerRemoteJumpSlot 传入）。 */
    function makeJumpRow(React) {
      return function RemoteJumpRow(props) {
        var wide = !!(props && props.wide);
        var state = React.useState({ devices: null, tick: 0 });
        var devices = state[0].devices;
        var setDevices = state[1];
        React.useEffect(function () {
          var stopped = false;
          var timer = null;
          function poll() {
            fetchDevices().then(function (list) {
              if (stopped) return;
              setDevices(function (prev) {
                return { devices: list, tick: (prev.tick || 0) + 1 };
              });
              // RESEARCH-Q3 §4.2-3：失败不弃轮，降频 60s 重试（保持静默不打扰，
              // 面板补部署/账本就位后 60s 内自动点亮，无需刷新页面）
              timer = setTimeout(poll, list === null ? 60000 : 30000);
            });
          }
          poll();
          return function () {
            stopped = true;
            if (timer) clearTimeout(timer);
          };
        }, []);
        if (!devices || devices.length === 0) return null; // 没数据/没设备：静默收起
        var children = [];
        for (var i = 0; i < devices.length; i++) {
          (function (dev) {
            var current = isCurrentDevice(dev.url); // Q3 §4.4-①：host+port 双比对
            // badge 优先级：当前设备「本页」压过 same 字段的「本机/跨机」
            var badge = current ? "本页" : (dev.same === true ? "本机" : (dev.same === false ? "跨机" : ""));
            children.push(
              React.createElement(
                "button",
                {
                  key: dev.url,
                  type: "button",
                  title: dev.name + (current ? "（当前设备，本页）" : (dev.same === false ? "（跨机，新窗打开）" : "（本机）")),
                  onClick: current
                    ? undefined // 当前设备：强调态不可点（Q3 §4.2-4），点自己没有意义
                    : function (event) {
                        event.stopPropagation();
                        openDevice(dev);
                      },
                  style: {
                    display: "flex", alignItems: "center", gap: "6px",
                    maxWidth: "100%", minWidth: 0, flex: "1 1 auto",
                    padding: "4px 8px", margin: 0,
                    background: current ? "#1d2a44" : "#182031",
                    border: current ? "1px solid #4a6ea9" : "1px solid #2a3550", // 当前设备：高亮边强调
                    borderRadius: "6px",
                    cursor: current ? "default" : "pointer",
                    color: current ? "#e8eef8" : "#c6cfdd", fontSize: "12px", textAlign: "left",
                  },
                },
                React.createElement("span", {
                  className: "aiyayi-remote-jump__dot",
                  style: current ? { background: "#7fa8d9" } : null, // 当前设备圆点点亮
                }),
                wide
                  ? React.createElement("span", { className: "aiyayi-remote-jump__label aiyayi-remote-jump__name", style: { flex: "1 1 auto" } }, dev.name)
                  : null,
                wide && badge
                  ? React.createElement("span", {
                      className: "aiyayi-remote-jump__badge",
                      style: current ? { color: "#a9c4e8", borderColor: "#4a6ea9" } : null,
                    }, badge)
                  : null
              )
            );
          })(devices[i]);
        }
        return React.createElement(
          "div",
          { className: "aiyayi-remote-jump" },
          React.createElement("style", null, CSS),
          children
        );
      };
    }

    /**
     * 注册到官方槽 sidebar.footer.action（list/root，owner 只给 { wide }）。
     * 形态照 dsh-aiyayi registerReplaySlot：先 inject 声明槽出现，再 register 实例；
     * 同 id 重复注册抛错时退避重试。
     */
    function registerRemoteJumpSlot(ctx, React) {
      var JumpRow = makeJumpRow(React);
      var BackRow = makePanelBackRow(React);
      ctx.effect(() => {
        var stopped = false;
        var attempts = 0;
        var disposeEntry = null;
        var disposeBack = null;
        var register = function () {
          if (stopped) return;
          try {
            disposeEntry = ctx.slots.register(
              {
                name: "sidebar.footer.action",
                id: "aiyayi-remote-jump",
                order: 50,
                inject: () => ({}),
              },
              JumpRow
            );
            // 返回钮：同槽第二行（list 型槽天然支持多行渲染）
            disposeBack = ctx.slots.register(
              {
                name: "sidebar.footer.action",
                id: "aiyayi-remote-jump-back",
                order: 51,
                inject: () => ({}),
              },
              BackRow
            );
          } catch (error) {
            attempts += 1;
            if (attempts <= 10) setTimeout(register, 500);
            else console.warn("aiyayi-remote-jump: 槽注册失败", error);
          }
        };
        var disposeInject = ctx.slots.inject("sidebar.footer.action", function () {
          register();
          return function () {
            if (disposeEntry) disposeEntry();
            disposeEntry = null;
          };
        });
        return function () {
          stopped = true;
          if (disposeInject) disposeInject();
          if (disposeEntry) disposeEntry();
          if (disposeBack) disposeBack();
          disposeEntry = null;
          disposeBack = null;
        };
      }, "aiyayi-remote-jump: sidebar footer device tags");
    }

    /** 需要的客户端服务：slots（槽位系统）。 */
    const inject = ["slots"];

    async function apply(ctx) {
      try {
        var React = require("react");
        if (React && React.createElement && typeof ctx.slots?.inject === "function" && typeof ctx.slots?.register === "function") {
          registerRemoteJumpSlot(ctx, React);
        } else {
          console.warn("aiyayi-remote-jump: react/slots 服务缺失，设备标签未注册");
        }
      } catch (error) {
        console.warn("aiyayi-remote-jump: react 不可用，设备标签未注册", error);
      }
    }

    exports.apply = apply;
    exports.inject = inject;
    // 测试钩子（node --test 用纯函数；fetchDevices 供桩注入 fetch 后行为验证）
    exports.__testing = { isSameMachine, isCurrentDevice, panelOrigins, fetchDevices };
    return module.exports;
  }
});
