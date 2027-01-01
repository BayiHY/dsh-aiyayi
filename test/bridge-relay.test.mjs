/**
 * bridge-relay 单测：清单命中/未命中、flush 编排、失败缓存合并、端口文件缺失、
 * 密钥不匹配（对齐桥 src/relay.mjs 验签口径：body.relaySecret 比对）。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import http from 'node:http'
import {
  readRelayPort,
  readRelaySessionSet,
  relayFlush,
  relayPost,
  mergeCached,
  RELAY_CACHE_LIMIT,
} from '../lib/bridge-relay.js'

const tmp = mkdtempSync(join(tmpdir(), 'relay-test-'))
try {
  // ---------- 端口文件 ----------
  const bridgeDir = join(tmp, 'aiyayi-bridge')
  mkdirSync(join(bridgeDir, 'bridge', 'logs'), { recursive: true })
  assert.equal(readRelayPort(bridgeDir), null, '端口文件缺失 → null')
  writeFileSync(join(bridgeDir, 'bridge', 'logs', 'relay-port'), '54321')
  assert.equal(readRelayPort(bridgeDir), 54321, '端口文件读取')
  writeFileSync(join(bridgeDir, 'bridge', 'logs', 'relay-port'), 'abc')
  assert.equal(readRelayPort(bridgeDir), null, '非数字端口 → null')
  writeFileSync(join(bridgeDir, 'bridge', 'logs', 'relay-port'), '99999')
  assert.equal(readRelayPort(bridgeDir), null, '越界端口 → null')

  // ---------- 清单 ----------
  const root = join(tmp, 'root')
  mkdirSync(join(root, 'feishu'), { recursive: true })
  assert.equal(readRelaySessionSet(root).size, 0, '清单缺失 → 空集')
  writeFileSync(join(root, 'feishu', 'bridge-sessions.json'), '{"sessionIds":["s1","s2"]}')
  let set = readRelaySessionSet(root)
  assert.ok(set.has('s1') && set.has('s2') && !set.has('s3'), '清单命中/未命中')
  writeFileSync(join(root, 'feishu', 'bridge-sessions.json'), '{broken')
  assert.equal(readRelaySessionSet(root).size, 0, '损坏清单 → 空集')
  writeFileSync(join(root, 'feishu', 'bridge-sessions.json'), '{"sessionIds":["s1","s2"]}')

  // ---------- mergeCached ----------
  {
    const cache = new Map()
    cache.set('s1', ['old1'])
    const merged = mergeCached(cache, 's1', ['new1', 'new2'])
    assert.deepEqual(merged, ['old1', 'new1', 'new2'], '缓存+新文本合并（时间序）')
    assert.ok(!cache.has('s1'), '合并后缓存摘除')
    cache.set('s2', Array.from({ length: RELAY_CACHE_LIMIT }, (_, i) => `c${i}`))
    const m2 = mergeCached(cache, 's2', ['extra'])
    assert.equal(m2.length, RELAY_CACHE_LIMIT, '缓存上限')
    assert.equal(m2[0], 'c1', '超限丢最旧')
    assert.equal(m2[m2.length - 1], 'extra')
  }

  // ---------- 真链：起一个对齐桥验签口径的迷你端点 ----------
  const SECRET = 'test-secret-xyz'
  const received = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (d) => (body += d))
    req.on('end', () => {
      try {
        const j = JSON.parse(body)
        if (j.relaySecret !== SECRET) { res.writeHead(403).end('forbidden'); return } // 桥验签口径
        received.push(j)
        res.writeHead(200).end(JSON.stringify({ ok: true, sent: j.texts.length }))
      } catch { res.writeHead(400).end() }
    })
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const port = server.address().port
  writeFileSync(join(bridgeDir, 'bridge', 'logs', 'relay-port'), String(port))

  // 密钥不匹配 → 403 → fail
  {
    const cache = new Map()
    const logs = []
    const r = await relayFlush({
      sessionSet: set, cache, bridgeDir, secret: 'wrong', sessionId: 's1',
      texts: ['hello'], log: (m) => logs.push(m),
    })
    assert.equal(r.flushed, false, '密钥错 → 不 flush')
    assert.equal(cache.get('s1')[0], 'hello', '密钥错文本进缓存')
    assert.ok(logs[0].includes('fail'), '日志只记元数据')
    assert.ok(!logs[0].includes('hello'), '原文不落日志')
  }

  // 命中清单 + 密钥对 → flush ok，且缓存合并一起发出
  {
    const cache = new Map()
    cache.set('s1', ['cached-earlier']) // 模拟上一轮失败缓存
    const r = await relayFlush({
      sessionSet: set, cache, bridgeDir, secret: SECRET, sessionId: 's1',
      texts: ['new-text'], channel: 'feishu', chatId: 'oc_test',
    })
    assert.equal(r.flushed, true)
    assert.equal(r.sent, 2, '缓存+新文本合并发送')
    assert.deepEqual(received.at(-1), {
      relaySecret: SECRET, sessionId: 's1', channel: 'feishu', chatId: 'oc_test',
      texts: ['cached-earlier', 'new-text'],
    }, '请求体形状对齐桥协议')
    assert.ok(!cache.has('s1'), '成功清缓存')
  }

  // 未命中清单 → 零开销不 POST
  {
    const before = received.length
    const r = await relayFlush({
      sessionSet: set, cache: new Map(), bridgeDir, secret: SECRET,
      sessionId: 's-other', texts: ['x'],
    })
    assert.equal(r.flushed, false)
    assert.equal(received.length, before, '未命中不 POST')
  }

  // 端口文件缺失 → 进缓存
  {
    const cache = new Map()
    rmSync(join(bridgeDir, 'bridge', 'logs', 'relay-port'))
    const r = await relayFlush({
      sessionSet: set, cache, bridgeDir, secret: SECRET, sessionId: 's2', texts: ['t1'],
    })
    assert.equal(r.flushed, false)
    assert.deepEqual(cache.get('s2'), ['t1'], '端口缺失文本进缓存')
  }
  // 端口恢复后下一轮合并发送（先读后清）
  {
    writeFileSync(join(bridgeDir, 'bridge', 'logs', 'relay-port'), String(port))
    const r = await relayFlush({
      sessionSet: set, cache: new Map(), bridgeDir, secret: SECRET, sessionId: 's2', texts: ['t2'],
    })
    assert.equal(r.flushed, true, '无缓存时也正常 flush')
    // 真正的合并口径上面已验；这里补端到端：带缓存
    const cache = new Map()
    cache.set('s2', ['t1'])
    const r2 = await relayFlush({
      sessionSet: set, cache, bridgeDir, secret: SECRET, sessionId: 's2', texts: ['t2'],
    })
    assert.equal(r2.flushed, true)
    assert.deepEqual(received.at(-1).texts, ['t1', 't2'], '端口恢复后缓存合并发送')
  }

  // relayPost 直接验：坏形状/无端口
  assert.equal((await relayPost({})).ok, false)
  assert.equal((await relayPost({ port: 1, secret: 's', sessionId: 'x', texts: [] })).ok, false)

  // 超时口径（连不上的端口，3s 内失败）
  {
    const t0 = Date.now()
    const r = await relayPost({ port: 59999, secret: 's', sessionId: 'x', texts: ['y'] })
    assert.equal(r.ok, false)
    assert.ok(Date.now() - t0 < 5000, '失败要快（不重试轰炸）')
  }

  server.close()
  console.log('bridge-relay.test.mjs: 全部通过 ✔')
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
