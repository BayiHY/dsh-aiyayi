// aiyayi-remote-jump 浏览器半边：侧栏底部设备标签卡片。
// 方案：docs/remote-devices-jump-方案与原型-20261208.md §4.2（一期 window.open 路线）。
// 注册形态照现役样板 dsh-aiyayi/lib/client.js：window.__ModuleLoader__.load 工厂，
// apply(ctx) 内 ctx.slots.inject('sidebar.footer.action') + ctx.slots.register(...)。
// 数据：GET http://127.0.0.1:3093/api/remote/devices（selftest 世界面板；生产 3091），
// 失败静默收起入口（面板未部署端点/未启动时不碍事）。
window.__ModuleLoader__?.load({
  id: "aiyayi-remote-jump",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;

    // 面板绝对地址（方案 §2.3：GUI 不代理面板端口，必须 loopback 直连）。
    // localStorage 可覆盖，便于换世界调试。
    var PANEL_ORIGIN_KEY = "aiyayi-remote-jump.panel-origin";
    var DEFAULT_ORIGINS = ["http://127.0.0.1:3093", "http://127.0.0.1:3091"];
    function panelOrigins() {
      try {
        var custom = localStorage.getItem(PANEL_ORIGIN_KEY);
        if (custom && custom.trim()) return [custom.trim()];
      } catch (e) {}
      return DEFAULT_ORIGINS;
    }

    // 同机判据只比 hostname（方案 §1.4，与面板 isSameMachine 口径对齐）。
    function isSameMachine(url) {
      try {
        return new URL(url).hostname === location.hostname;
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

    // 拉设备清单：依序试各面板源，全部失败返回 null（静默收起）。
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
              if (list !== null) timer = setTimeout(poll, 30000); // 失败即停轮询，不刷报错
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
            var badge = dev.same === true ? "本机" : (dev.same === false ? "跨机" : "");
            children.push(
              React.createElement(
                "button",
                {
                  key: dev.url,
                  type: "button",
                  title: dev.name + (dev.same === false ? "（跨机，新窗打开）" : "（本机）"),
                  onClick: function (event) {
                    event.stopPropagation();
                    openDevice(dev);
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
                React.createElement("span", { className: "aiyayi-remote-jump__dot" }),
                wide
                  ? React.createElement("span", { className: "aiyayi-remote-jump__label aiyayi-remote-jump__name", style: { flex: "1 1 auto" } }, dev.name)
                  : null,
                wide && badge
                  ? React.createElement("span", { className: "aiyayi-remote-jump__badge" }, badge)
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
      ctx.effect(() => {
        var stopped = false;
        var attempts = 0;
        var disposeEntry = null;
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
          disposeEntry = null;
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
    // 测试钩子（node --test 用纯函数）
    exports.__testing = { isSameMachine, panelOrigins };
    return module.exports;
  }
});
