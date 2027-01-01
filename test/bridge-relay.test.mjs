/**
 * bridge-relay 单测：清单命中/未命中、flush 编排、失败缓存合并、端口文件缺失、
 * 密钥不匹配（对齐桥 src/relay.mjs 验签口径：body.relaySecret 比对）。
 * 附 aiyayi-bridge-reply（lib/bridge-reply.js，通用出口）触发点单测：
 * 关键回归=飞书通道禁用（不加载 aiyayi-feishu）时 turn/end 照样触发 flush。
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
import { apply as applyBridgeReply, readLegacySecret } from '../lib/bridge-reply.js'
import { __testing as homeTesting } from '../lib/home.js'

const tmp = mkdtempSync(join(tmpdir(), 'relay-test-'))
// bridge-reply 的 root 来自 lib/home.js resolveRoot()：真机指针/环境变量会指到
// 生产记忆根。沙盘化：setOverride 直指 tmp/root（测试专用注入口，生产不调）。
homeTesting.setOverride(join(tmp, 'root'))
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

  // ---------- 通用出口（aiyayi-bridge-reply）触发点 ----------
  // 关键回归：飞书通道禁用（aiyayi-feishu 不加载）时，turn/end 照样触发 flush。
  // fakeCtx 照 effort-auto.test.mjs 口径：监听收集进 handlers，测试手动开闸。
  {
    // readLegacySecret：feishu/config.json 的 bridgeRelay.secret 兜底
    writeFileSync(
      join(root, 'feishu', 'config.json'),
      JSON.stringify({ bridgeRelay: { secret: SECRET } }),
    )
    assert.equal(readLegacySecret(root), SECRET, 'legacy secret 从 feishu/config.json 读到')
    const noCfgRoot = join(tmp, 'no-cfg-root')
    mkdirSync(noCfgRoot, { recursive: true })
    assert.equal(readLegacySecret(noCfgRoot), '', 'config 缺失 → 空串')

    const logs = []
    const handlers = new Map()
    const effects = []
    const ctx = {
      logger: { info: (m) => logs.push(m), warn: (m) => logs.push(`WARN: ${m}`) },
      effect(fn, tag) {
        effects.push(tag)
        fn()
      },
      on(type, handler) {
        if (!handlers.has(type)) handlers.set(type, [])
        handlers.get(type).push(handler)
        return () => {}
      },
      emitEvent(session, event) {
        for (const h of handlers.get('session/event') ?? []) h(session, event)
      },
    }

    // 开关关=零行为：不挂任何监听
    {
      const ctxOff = { ...ctx, on: ctx.on }
      const handlersOff = new Map()
      ctxOff.on = (type, handler) => {
        if (!handlersOff.has(type)) handlersOff.set(type, [])
        handlersOff.get(type).push(handler)
        return () => {}
      }
      applyBridgeReply(ctxOff, { enabled: false, bridgeDir, secret: SECRET })
      assert.equal(handlersOff.get('session/event')?.length ?? 0, 0, '开关关不挂 session/event')
      assert.ok(logs.some((m) => m.includes('未启用')), '关开关留一行日志')
    }

    applyBridgeReply(ctx, { bridgeDir, secret: SECRET })
    assert.ok(effects.includes('aiyayi-bridge-reply.reply-relay()'), '挂了 reply-relay effect')
    assert.ok(logs.some((m) => m.includes('已就绪')), '就绪日志')

    // ★ 飞书通道禁用场景（本测试根本不 import lib/feishu.js，即模拟通道不运行）：
    // 清单内会话的 assistant/message 攒文本 → turn/end 触发 POST。
    const beforeRelay = received.length
    const session = { id: 's1' }
    ctx.emitEvent(session, {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: '通用出口的回复' }] } },
    })
    ctx.emitEvent(session, { type: 'turn/end' })
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(received.length, beforeRelay + 1, '飞书通道不在场，turn/end 照样 POST')
    assert.deepEqual(received.at(-1).texts, ['通用出口的回复'])
    assert.equal(received.at(-1).sessionId, 's1')

    // 清单外会话：不攒不发（零开销）
    ctx.emitEvent({ id: 's-other' }, {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: '不该发的' }] } },
    })
    ctx.emitEvent({ id: 's-other' }, { type: 'turn/end' })
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(received.length, beforeRelay + 1, '清单外不 POST')

    // 多段渐进追加（坑 #73）：同 turn 两条 assistant/message 合并成一条
    ctx.emitEvent(session, {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: '第一段' }] } },
    })
    ctx.emitEvent(session, {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: '第二段' }] } },
    })
    ctx.emitEvent(session, { type: 'turn/end' })
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(received.at(-1).texts.length, 1, '多段合并为一条')
    assert.deepEqual(received.at(-1).texts, ['第一段\n\n第二段'], '多段以 \\n\\n 合并（坑 #73 口径）')

    // 超时口径（连不上的端口，3s 内失败）
    {
      const t0 = Date.now()
      const r = await relayPost({ port: 59999, secret: 's', sessionId: 'x', texts: ['y'] })
      assert.equal(r.ok, false)
      assert.ok(Date.now() - t0 < 5000, '失败要快（不重试轰炸）')
    }

    // 桥端口不可得 → 文本进缓存；端口恢复 + turn/start 兜底冲残留
    rmSync(join(bridgeDir, 'bridge', 'logs', 'relay-port'))
    ctx.emitEvent(session, {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: '断桥期间的回复' }] } },
    })
    ctx.emitEvent(session, { type: 'turn/end' })
    await new Promise((r) => setTimeout(r, 50))
    assert.ok(
      logs.some((m) => m.includes('桥端口不可得')),
      '端口缺失记元数据日志（原文不落）',
    )
    writeFileSync(join(bridgeDir, 'bridge', 'logs', 'relay-port'), String(port))
    // 下一轮新文本 + 缓存合并发出
    ctx.emitEvent(session, {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: '桥回来后的回复' }] } },
    })
    ctx.emitEvent(session, { type: 'turn/end' })
    await new Promise((r) => setTimeout(r, 50))
    assert.deepEqual(
      received.at(-1).texts,
      ['断桥期间的回复', '桥回来后的回复'],
      '失败缓存 + 新文本合并（先读后清）',
    )

    // 原文不落日志
    assert.ok(!logs.some((m) => m.includes('断桥期间的回复')), '回复原文不进日志')
  }

  server.close()
  console.log('bridge-relay.test.mjs: 全部通过 ✔')
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
