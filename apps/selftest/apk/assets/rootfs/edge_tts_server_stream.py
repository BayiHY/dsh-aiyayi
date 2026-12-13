#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""edge_tts_server_stream.py — 晓晓 TTS 本地桥·流式原型（基于现役 edge_tts_server.py 同规格）

监听端口=52123（vc85 ①订正：52124 独立口已退役，本脚本即现役桥，与攒齐版同端口同守卫）。
路由（全部带 CORS：Access-Control-Allow-Origin: * / Access-Control-Allow-Methods: GET）：
  GET /tts?text=...&rate=...  -> 200 audio/mpeg（zh-CN-XiaoxiaoNeural，rate 原样透传）
                                 text 缺失或空 -> 400；内部异常 -> 500 带一句错误文本
  GET /health                 -> 200 "ok"
  GET /logs                   -> 最近 80 行运行日志（纯文本）
  GET /test                   -> 200 text/html A/B 测速页（攒齐版 vs 流式，同 52123，量开口延迟）

流式实现要点（简化流，不手工 chunked）：
  - HTTP/1.0 短连接：响应头只写 Content-Type: audio/mpeg + CORS + Connection: close，
    不写 Content-Length，客户端读到连接关闭为止（浏览器/curl 均可边收边用）
  - stream_sync() 每收到一个 {"type":"audio","data":...} 块立刻 self.wfile.write，
    每写 FLUSH_EVERY 块 flush 一次；首块到达才发响应头（首块前出错仍可整包回 500）
  - 客户端半途断开（ConnectionError）只记 aborted 日志，不影响服务
实现要点（沿用现役探测结论）：
  - edge-tts 7.3.1 没有 Communicator 类，实际是 edge_tts.Communicate
  - stream_sync() 是【同步生成器】，普通 for 迭代，绝不 async for
  - 流里混 {"type":"audio","data":...} 与 {"type":"WordBoundary",...}，只收 audio 的 data
  - 每个请求线程内独立合成（单用户场景，不做共享/缓存）
日志：/root/workspace/edge_tts_server_stream.log；进程自写 PID：/root/workspace/edge_tts_server_stream.pid
"""
import os
import sys
import threading
import time
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import edge_tts

HOST = "127.0.0.1"
PORT = 52123
VOICE = "zh-CN-XiaoxiaoNeural"
LOG_PATH = "/root/workspace/edge_tts_server_stream.log"
PID_PATH = "/root/workspace/edge_tts_server_stream.pid"
LOG_TAIL_LINES = 80
TEXT_LOG_MAX = 60
FLUSH_EVERY = 4  # 每写 N 个 audio 块 flush 一次

# /test 页 HTML：单页无外部依赖，A/B 对比攒齐版(52123)与流式版(本端口)的开口延迟
# vc85 ①：本脚本已并口 52123（52124 独立口退役），两按钮都打本桥；显示串不再写 52124
TEST_PAGE_HTML = """<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>晓晓桥 A/B 测速</title>
<style>
  body { font-family: sans-serif; margin: 12px; background: #f6f7f9; color: #222; }
  h1 { font-size: 20px; margin: 8px 0 12px; }
  textarea { width: 100%; box-sizing: border-box; height: 9em; font-size: 15px;
             padding: 8px; border: 1px solid #ccc; border-radius: 8px; }
  button { display: block; width: 100%; margin: 14px 0 4px; padding: 12px;
           font-size: 16px; border: 0; border-radius: 8px; color: #fff; }
  .btn-a { background: #4a7dcf; }
  .btn-b { background: #2fa36b; }
  .status { min-height: 20px; font-size: 14px; color: #555; margin: 2px 0 6px; }
  .err { color: #c0392b; }
</style>
</head>
<body>
<h1>晓晓桥 A/B 测速</h1>
<textarea id="text">这是一段比较长的测试句子，用来对比攒齐版和流式版的开口延迟。句子越长，攒齐版要等的时间就越久，因为它必须把整句话合成完才返回第一个字节，而流式版收到第一个音频块就开始往外吐，理论上不管句子多长，开口时间都基本钉在一个固定值上下。</textarea>
<button class="btn-a" onclick="playA()">▶ 攒齐版（52123 · 本桥同端口）</button>
<div class="status" id="st-a">未测试</div>
<button class="btn-b" onclick="playB()">▶ 流式（同 52123，本桥即流式版）</button>
<div class="status" id="st-b">未测试</div>
<script>
var cur = null;
function play(url, stId) {
  var st = document.getElementById(stId);
  if (cur) { cur.onplaying = null; cur.onerror = null; cur.pause(); cur.src = ''; }
  var t0 = performance.now();
  var a = new Audio(url);
  cur = a;
  st.textContent = '合成中…';
  st.className = 'status';
  a.onplaying = function () {
    st.textContent = '开口延迟 ' + Math.round(performance.now() - t0) + ' ms';
  };
  a.onerror = function () {
    st.textContent = '错误：' + (a.error && a.error.message ? a.error.message : '音频加载失败');
    st.className = 'status err';
  };
  a.play();
}
function playA() {
  play('http://127.0.0.1:52123/tts?text=' + encodeURIComponent(document.getElementById('text').value)
       + '&rate=%2B10%25', 'st-a');
}
function playB() {
  play('/tts?text=' + encodeURIComponent(document.getElementById('text').value)
       + '&rate=%2B10%25', 'st-b');
}
</script>
</body>
</html>
"""

_lock = threading.Lock()


def _log(msg: str) -> None:
    line = "[%s] %s" % (time.strftime("%Y-%m-%d %H:%M:%S"), msg)
    with _lock:
        try:
            with open(LOG_PATH, "a", encoding="utf-8") as f:
                f.write(line + "\n")
        except OSError:
            pass
        print(line, flush=True)


def _tail_lines(path: str, n: int) -> str:
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            lines = f.read().splitlines()
        return "\n".join(lines[-n:]) + ("\n" if lines else "")
    except OSError as e:
        return "log read error: %s" % e


class Handler(BaseHTTPRequestHandler):
    server_version = "EdgeTtsBridgeStream/1.0"
    protocol_version = "HTTP/1.0"  # 简化流：短连接，无 Content-Length 靠关连接划界

    def _cors(self) -> None:
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET")

    def _reply(self, code: int, body: bytes, ctype: str) -> None:
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self._cors()
        self.end_headers()
        self.wfile.write(body)

    def _tts_stream(self, text: str, rate: str) -> None:
        t0 = time.time()
        t_first = None  # 首个 audio 块到达耗时
        head_sent = False
        blocks = 0
        total = 0
        comm = edge_tts.Communicate(text=text, voice=VOICE, rate=rate)
        try:
            for chunk in comm.stream_sync():  # 同步生成器：普通 for，绝不 async for
                if not (isinstance(chunk, dict) and chunk.get("type") == "audio"):
                    continue
                data = chunk.get("data")
                if not data:
                    continue
                if not head_sent:
                    # 首块到达才发头：此前出错仍可整包回 500
                    self.send_response(200)
                    self.send_header("Content-Type", "audio/mpeg")
                    self._cors()
                    self.send_header("Connection", "close")
                    self.end_headers()
                    head_sent = True
                if t_first is None:
                    t_first = time.time() - t0
                self.wfile.write(bytes(data))  # 边合成边吐：一块一写
                total += len(data)
                blocks += 1
                if blocks % FLUSH_EVERY == 0:
                    self.wfile.flush()
            if not head_sent:
                _log("500 /tts rate=%s text=%r empty audio (%.0fms)"
                     % (rate, text[:TEXT_LOG_MAX], (time.time() - t0) * 1000))
                self._reply(500, b"tts error: empty audio stream",
                            "text/plain; charset=utf-8")
                return
            self.wfile.flush()
            self.finish()  # 主动关连接收尾（无 Content-Length，靠 close 划界）
            _log("200 /tts stream rate=%s blocks=%d bytes=%d ttfb=%.0fms text=%r (%.0fms)"
                 % (rate, blocks, total, (t_first or 0) * 1000,
                    text[:TEXT_LOG_MAX], (time.time() - t0) * 1000))
        except ConnectionError as e:  # 客户端半途断开：记录即可，服务不受影响
            self.close_connection = True
            _log("aborted /tts stream rate=%s blocks=%d bytes=%d ttfb=%.0fms text=%r err=%r (%.0fms)"
                 % (rate, blocks, total, (t_first or 0) * 1000,
                    text[:TEXT_LOG_MAX], e, (time.time() - t0) * 1000))
        except Exception as e:  # noqa: BLE001
            if not head_sent:
                _log("500 /tts rate=%s text=%r err=%r (%.0fms)"
                     % (rate, text[:TEXT_LOG_MAX], e, (time.time() - t0) * 1000))
                self._reply(500, ("tts error: %s" % e).encode("utf-8", "replace"),
                            "text/plain; charset=utf-8")
            else:
                _log("broken /tts stream rate=%s blocks=%d bytes=%d text=%r err=%r (%.0fms)"
                     % (rate, blocks, total, text[:TEXT_LOG_MAX], e,
                        (time.time() - t0) * 1000))

    def do_GET(self) -> None:
        parsed = urllib.parse.urlsplit(self.path)
        qs = urllib.parse.parse_qs(parsed.query)
        route = parsed.path.rstrip("/") or "/"

        if route == "/health":
            self._reply(200, b"ok", "text/plain; charset=utf-8")
            return

        if route == "/logs":
            body = _tail_lines(LOG_PATH, LOG_TAIL_LINES).encode("utf-8", "replace")
            self._reply(200, body, "text/plain; charset=utf-8")
            return

        if route == "/test":
            self._reply(200, TEST_PAGE_HTML.encode("utf-8"),
                        "text/html; charset=utf-8")
            return

        if route == "/tts":
            text = (qs.get("text") or [""])[0].strip()
            rate = (qs.get("rate") or ["+0%"])[0].strip() or "+0%"
            if not text:
                _log("400 /tts empty text (rate=%r)" % rate)
                self._reply(400, "text is required".encode("utf-8"),
                            "text/plain; charset=utf-8")
                return
            self._tts_stream(text, rate)
            return

        self._reply(404, b"not found", "text/plain; charset=utf-8")

    def log_message(self, fmt, *args):  # 静默默认 access log，业务日志自己写
        pass


def main() -> None:
    os.makedirs(os.path.dirname(LOG_PATH), exist_ok=True)
    with open(PID_PATH, "w", encoding="utf-8") as f:
        f.write(str(os.getpid()))
    _log("server start pid=%d %s:%d voice=%s edge_tts=%s python=%s"
         % (os.getpid(), HOST, PORT, VOICE, getattr(edge_tts, "__version__", "?"),
            sys.version.split()[0]))
    httpd = ThreadingHTTPServer((HOST, PORT), Handler)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        _log("server stop pid=%d" % os.getpid())
        httpd.server_close()


if __name__ == "__main__":
    main()
