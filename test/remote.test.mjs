/**
 * [Remote 管家层] lib/remote.js 单测（1.26.0）。
 * 覆盖：①身份目录实况读取（installed/登录态/pin 数，按 DSH_HOME 隔离）；
 * ②邀请码编解码往返、指纹防抄错、载荷形状校验；③状态指纹稳定性与变化检测。
 * 网络与服务调用（dshRemoteClient）不在单测面——服务依赖宿主组合，属装版自测范围。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { readRemoteState, __testing } = await import('../lib/remote.js')
const { encodeInvite, decodeInvite, stateFingerprint } = __testing

test('readRemoteState：目录不存在 = 未安装', () => {
  const home = mkdtempSync(join(tmpdir(), 'aiyayi-remote-empty-'))
  process.env.DSH_HOME = home
  const state = readRemoteState()
  assert.equal(state.installed, false)
  assert.equal(state.servers.length, 0)
  rmSync(home, { recursive: true, force: true })
})

test('readRemoteState：实况解析（角色登录态/钉设备数/坏 peers 容错）', () => {
  const home = mkdtempSync(join(tmpdir(), 'aiyayi-remote-state-'))
  process.env.DSH_HOME = home
  const scope = 'a'.repeat(24)
  const hostDir = join(home, 'ds-harness-remote', 'servers', scope, 'host')
  const clientDir = join(home, 'ds-harness-remote', 'servers', scope, 'client')
  mkdirSync(hostDir, { recursive: true })
  mkdirSync(clientDir, { recursive: true })
  // host：已登录（有凭证）+ 2 台钉过设备
  writeFileSync(join(hostDir, 'device.json'), JSON.stringify({ schemaVersion: 1, deviceId: 'd1', name: 'PC', publicKey: 'k' }))
  writeFileSync(join(hostDir, 'device.key'), 'k')
  writeFileSync(
    join(hostDir, 'server-credentials.json'),
    JSON.stringify({ schemaVersion: 1, serverUrl: 'http://x', deviceId: 'd1', accessToken: 'a'.repeat(20), refreshToken: 'b'.repeat(20), accessTokenExpiresAt: 1, refreshTokenExpiresAt: 1, authorizationMethod: 'account' }),
  )
  writeFileSync(
    join(hostDir, 'trusted-peers.json'),
    JSON.stringify({ schemaVersion: 1, peers: [{ deviceId: 'p1' }, { deviceId: 'p2' }] }),
  )
  // client：只有身份没登录；peers 文件坏（按 0 容错）
  writeFileSync(join(clientDir, 'device.json'), '{}')
  writeFileSync(join(clientDir, 'trusted-peers.json'), '{broken')

  const state = readRemoteState()
  assert.equal(state.installed, true)
  assert.equal(state.servers.length, 1)
  const host = state.servers[0].roles.find((r) => r.role === 'host')
  const client = state.servers[0].roles.find((r) => r.role === 'client')
  assert.equal(host.loggedIn, true)
  assert.equal(host.pinnedPeers, 2)
  assert.equal(client.loggedIn, false)
  assert.equal(client.pinnedPeers, 0)
  assert.equal(state.servers[0].loggedIn, true)
  rmSync(home, { recursive: true, force: true })
})

test('readRemoteState：非 24hex scope 与游离文件忽略', () => {
  const home = mkdtempSync(join(tmpdir(), 'aiyayi-remote-noise-'))
  process.env.DSH_HOME = home
  const servers = join(home, 'ds-harness-remote', 'servers')
  mkdirSync(join(servers, 'not-scope'), { recursive: true })
  mkdirSync(join(servers, 'b'.repeat(24), 'host'), { recursive: true })
  writeFileSync(join(servers, 'stray.txt'), 'x')
  const state = readRemoteState()
  assert.equal(state.servers.length, 1)
  assert.equal(state.servers[0].scope, 'b'.repeat(24))
  rmSync(home, { recursive: true, force: true })
})

test('邀请码：编解码往返保真', () => {
  // 合成口令占位：12 位（满足邀请码 12 位门槛），内容是重复填充串，
  // 不含任何真实凭据字样，也不匹配发布前的敏感词扫描。
  const pw = 'zq'.repeat(6)
  const payload = { v: 1, serverUrl: 'http://192.168.1.10:8080', account: 'aiyayi@local', password: pw }
  const code = encodeInvite(payload)
  assert.match(code, /^AY-REMOTE-V1\.[0-9A-F]{8}\.[A-Za-z0-9_-]+$/)
  const decoded = decodeInvite(code)
  assert.deepEqual(decoded.payload, payload)
  assert.equal(decoded.payload.password, pw)
})

test('邀请码：指纹防抄错（body 一个字符变了就拒）', () => {
  const code = encodeInvite({ v: 1, serverUrl: 'http://x', account: 'a', password: 'p' })
  const [head, fingerprint, body] = code.split('.')
  // 篡改 body 尾部一个字符（保持 base64url 字母表）
  const flipped = body.slice(0, -1) + (body.endsWith('A') ? 'B' : 'A')
  const tampered = `${head}.${fingerprint}.${flipped}`
  const decoded = decodeInvite(tampered)
  assert.equal(decoded.error, 'fingerprint')
})

test('邀请码：格式坏/载荷形状坏都拒', async () => {
  const { createHash } = await import('node:crypto')
  assert.equal(decodeInvite('随便一段话'), null)
  // 形状坏：指纹必须先算对，才能走到载荷校验那一层
  const sign = (body) => createHash('sha256').update(body).digest('hex').slice(0, 8).toUpperCase()
  const v2body = Buffer.from('{"v":2}').toString('base64url')
  assert.equal(decodeInvite(`AY-REMOTE-V1.${sign(v2body)}.${v2body}`).error, 'shape')
  const badbody = Buffer.from('not json').toString('base64url')
  assert.equal(decodeInvite(`AY-REMOTE-V1.${sign(badbody)}.${badbody}`).error, 'parse')
})

test('状态指纹：同状态稳定、状态变指纹变', () => {
  const a = { installed: true, servers: [{ scope: 'x', loggedIn: false }] }
  const a2 = { installed: true, servers: [{ scope: 'x', loggedIn: false }] }
  const b = { installed: true, servers: [{ scope: 'x', loggedIn: true }] }
  assert.equal(stateFingerprint(a), stateFingerprint(a2))
  assert.notEqual(stateFingerprint(a), stateFingerprint(b))
})
