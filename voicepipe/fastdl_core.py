#!/usr/bin/env python3
# fastdl_core — 分段并发下载核心（2026-12-23 免提语音工程内移植版）
# 来源：百宝袋 fastdl.py（toolbox 注册版）核心逻辑收编，带进度回调接入 asr_server
# DL_SOURCES 下载链。多源按序尝试 → 每源 N 路 HTTP Range 分片并发 → 分片各自断点
# 续传（.segN.part）→ 全齐拼接 → <dest>.part → os.replace 原子改名 → 字节数/SHA 闸门。
# 线程模型：调用方线程内并发分片（无额外守护线程），进度经 progress 回调上报。
import os, time, hashlib, threading, urllib.request

_UA = {"User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36"}


def _probe_size(url, timeout=60):
    """Range 0-0 探总长（206 Content-Range），退 HEAD。返回总字节或 None。
    2026-12-24 修：modelscope 对小文件（tokens.txt）Range 0-0 回 200+Content-Range
    （bytes 0-0/315894，实测）而非 206——Content-Range 头存在即解析，不挑状态码；
    无该头才退 Content-Length。"""
    for hdr in ({"Range": "bytes=0-0"}, {}):
        try:
            req = urllib.request.Request(url, headers={**_UA, **hdr})
            with urllib.request.urlopen(req, timeout=timeout) as r:
                cr = r.headers.get("Content-Range", "")
                if cr and "/" in cr:
                    try:
                        return int(cr.rsplit("/", 1)[1])
                    except ValueError:
                        pass
                if hdr and r.getcode() == 206:
                    return int(cr.rsplit("/", 1)[1]) if cr and "/" in cr else None
                cl = r.headers.get("Content-Length")
                if cl:
                    return int(cl)
        except Exception:
            continue
    return None


def _fetch_seg(url, start, end, seg_dir, idx, timeout, progress=None, stop=None):
    """单分片：从已有 .segN.part 尾部续传到 end。失败重试 5 次指数退避。"""
    part = os.path.join(seg_dir, "seg%d.part" % idx)
    want = end - start + 1
    for attempt in range(5):
        got = os.path.getsize(part) if os.path.exists(part) else 0
        if got >= want:
            return
        try:
            req = urllib.request.Request(url, headers={**_UA, "Range": "bytes=%d-%d" % (start + got, end)})
            with urllib.request.urlopen(req, timeout=timeout) as r, open(part, "ab") as f:
                while True:
                    ch = r.read(1 << 17)
                    if not ch:
                        break
                    f.write(ch)
                    if progress:
                        progress(len(ch))
                    if stop and stop():
                        raise RuntimeError("fastdl_core: aborted by stop()")
        except Exception:
            if attempt == 4:
                raise
            time.sleep(min(2 ** attempt, 8))
    if os.path.getsize(part) < want:
        raise IOError("seg%d incomplete" % idx)


def _sha256_of(p):
    h = hashlib.sha256()
    with open(p, "rb") as f:
        for ch in iter(lambda: f.read(1 << 20), b""):
            h.update(ch)
    return h.hexdigest()


def fastdl_fetch(urls, dest, expect_bytes=None, expect_sha256=None, nseg=4,
                 timeout=60, progress=None, stop=None, log=None):
    """多源分段并发下载。urls=源列表（首个为主源余为镜像）；dest=目标绝对路径。
    progress(delta_bytes) 每收一段调一次；stop() 返回 True 中止（分片间检查）。
    成功返回 {"ok":True,"url":...,"size":N,"sha256":...}；全部源失败返回 {"ok":False,"err":...}。
    expect_bytes/expect_sha256（64hex 或前 12 位）给了就校验，不过拒交付。"""
    dest_dir = os.path.dirname(dest) or "."
    os.makedirs(dest_dir, exist_ok=True)
    seg_dir = dest + ".fastdl.segs"
    last_err = ""
    for url in urls:
        try:
            if url.startswith("local:"):
                srcp = url[6:]
                if not os.path.exists(srcp):
                    raise RuntimeError("local source missing: " + srcp)
                size = os.path.getsize(srcp)
                if expect_bytes and size != expect_bytes:
                    raise RuntimeError("local bytes %d != expect %d" % (size, expect_bytes))
                tmp = dest + ".part"
                with open(srcp, "rb") as fi, open(tmp, "wb") as fo:
                    while True:
                        ch = fi.read(1 << 20)
                        if not ch:
                            break
                        fo.write(ch)
                        if progress:
                            progress(len(ch))
                sha = _sha256_of(tmp)
                if expect_sha256 and not sha.startswith(expect_sha256):
                    os.remove(tmp)
                    raise RuntimeError("local sha mismatch %s" % sha[:12])
                os.replace(tmp, dest)
                return {"ok": True, "url": url, "size": size, "sha256": sha}
            total = _probe_size(url, timeout)
            if not total and expect_bytes:
                # 源不返回 Range/Content-Length（PC 上 hf-mirror CDN 常见）：退单流整件下载，
                # 仍按 expect_bytes / expect_sha256 逐字节闸门验收，不牺牲完整性。
                tmp = dest + ".part"
                with urllib.request.urlopen(
                    urllib.request.Request(url, headers=_UA), timeout=timeout
                ) as r, open(tmp, "wb") as fo:
                    while True:
                        ch = r.read(1 << 17)
                        if not ch:
                            break
                        fo.write(ch)
                        if progress:
                            progress(len(ch))
                        if stop and stop():
                            raise RuntimeError("fastdl_core: aborted by stop()")
                got = os.path.getsize(tmp)
                if got != expect_bytes:
                    os.remove(tmp)
                    raise IOError("single-stream size %d != expect %d" % (got, expect_bytes))
                sha = _sha256_of(tmp)
                if expect_sha256 and not sha.startswith(expect_sha256):
                    os.remove(tmp)
                    raise RuntimeError("single-stream sha mismatch got %s" % sha[:12])
                os.replace(tmp, dest)
                return {"ok": True, "url": url, "size": got, "sha256": sha}
            if not total:
                raise IOError("cannot probe size")
            if expect_bytes and total != expect_bytes:
                raise IOError("probed size %d != expect %d" % (total, expect_bytes))
            os.makedirs(seg_dir, exist_ok=True)
            n = max(1, min(16, nseg))
            step = total // n
            ranges = [(i * step, (i + 1) * step - 1 if i < n - 1 else total - 1) for i in range(n)]
            done = [0]
            dlock = threading.Lock()

            def _prog(delta):
                with dlock:
                    done[0] += delta
                if progress:
                    progress(delta)

            ths = [threading.Thread(target=_fetch_seg,
                                    args=(url, s, e, seg_dir, i, timeout, _prog, stop))
                   for i, (s, e) in enumerate(ranges)]
            for t in ths:
                t.start()
            for t in ths:
                t.join()
            tmp = dest + ".part"
            got_total = 0
            with open(tmp, "wb") as fo:
                for i, (s, e) in enumerate(ranges):
                    p = os.path.join(seg_dir, "seg%d.part" % i)
                    sz = os.path.getsize(p)
                    if sz != e - s + 1:
                        raise IOError("seg%d size %d != %d" % (i, sz, e - s + 1))
                    got_total += sz
                    with open(p, "rb") as fi:
                        while True:
                            ch = fi.read(1 << 20)
                            if not ch:
                                break
                            fo.write(ch)
            if expect_bytes and got_total != expect_bytes:
                os.remove(tmp)
                raise RuntimeError("assembled %d != expect %d" % (got_total, expect_bytes))
            sha = _sha256_of(tmp)
            if expect_sha256 and not sha.startswith(expect_sha256):
                os.remove(tmp)
                raise RuntimeError("sha mismatch got %s" % sha[:12])
            os.replace(tmp, dest)
            for i in range(n):
                p = os.path.join(seg_dir, "seg%d.part" % i)
                if os.path.exists(p):
                    os.remove(p)
            try:
                os.rmdir(seg_dir)
            except OSError:
                pass
            return {"ok": True, "url": url, "size": got_total, "sha256": sha}
        except Exception as e:  # noqa: BLE001
            last_err = "%s: %s" % (type(e).__name__, e)
            if log:
                log("fastdl source failed: %s" % last_err[:120])
    return {"ok": False, "err": last_err[:200]}
