/**
 * aiyayi-remote — Remote 管家层：让"手机连电脑"这件事被主动看见、被一条文本码绑好。
 *
 * 背景（2026-12-01 方案定稿）：设备互联走 ds-harness-remote 插件（官方 npm 包）+
 * 自建单账号服务器（官方 apps/server）。本模块不重做连接，只做体验管家：
 *   ① 在场检测 + 主动提醒：读 ds-harness-remote 的身份/凭证目录实况（纯文件，零服务依赖，
 *      手机 proot 同规则可跑），新会话第一回合把"能接电脑"这件事主动递到她眼前；
 *   ② 文本码绑定：一端把「服务器地址+账号+密码」整理成一段带指纹的邀请码文本，
 *      另一端导入——serverUrl 已对上时直接调 remote 插件的账号密码登录自动完成，
 *      没对上时给出精确到输入框的指引。两端通用，口述转述也行。
 *   ③ 设备列表：绑定后一眼看到接了谁、在不在线。
 *
 * 数据源分层：
 *   - 检测层：直接读 `<DSH_HOME>/ds-harness-remote/servers/<scope>/<role>/` 目录实况
 *     （device.json=装了并建了身份；server-credentials.json=该角色已登录；trusted-peers.json=钉过的设备）。
 *     路径规则与 ds-harness-remote 的 IdentityStore 一致（env.DSH_HOME 优先，否则 ~/.dsh）。
 *   - 动作层：可选消费 remote 插件 provide 的 `dshRemoteClient` 服务（ClientModeRuntime：
 *     status()/devices()/authorizeClientWithAccount()）。服务拿不到（没装/版本不 provide）时
 *     一律降级为指引文本，绝不报错炸会话。
 *
 * 提醒走 agent/pre-step 消息注入（与 aiyayi-updates / aiyayi-presence 同一范式）：
 * 只在 aiyayi 预设作用域挂载；状态没变不重复提醒（快照指纹落盘去重）。
 * remote 目录读不到/解析失败一律静默跳过：管家提醒不该弄坏对话。
 */
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { resolveRoot } from './home.js'
import { registerOwnTool } from './own-tools.js'

/** Loader 身份。 */
export const name = 'aiyayi-remote'

/**
 * 需要的服务。
 * dshRemoteClient 是可选的（remote 插件没装/没 provide 时不存在）：
 * 本仓约定 inject 一律写服务名字符串，没有"可选项"标记语法，所以这里照写名字，
 * 运行时用 ctx.get('dshRemoteClient', false) 兜底——拿不到就降级成指引文本，绝不炸会话。
 */
export const inject = ['tools', 'dshRemoteClient']

const REMOTE_DIR_NAME = 'ds-harness-remote'
const NOTICE_FILE = 'remote-notice.json'
const INVITE_FILE = 'remote-invite.txt'
const TEXT_BLOCK = (text) => [{ type: 'text', text }]

/** 身份目录：与 ds-harness-remote IdentityStore 同规则（env.DSH_HOME 优先）。 */
function remoteHome() {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(home, REMOTE_DIR_NAME)
}

/** 这个 agent 提醒过了没有（进程内一层；跨进程由 remote-notice.json 兜住）。 */
const reminded = new WeakSet()

function noticeFile() {
  try {
    const rootState = resolveRoot()
    if (!rootState?.reachable) return null
    return join(rootState.root, NOTICE_FILE)
  } catch {
    return null
  }
}

function readNoticeState() {
  try {
    const file = noticeFile()
    if (!file || !existsSync(file)) return null
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

function writeNoticeState(state) {
  try {
    const file = noticeFile()
    if (!file) return
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
  } catch {
    /* 写不进去大不了重启后再提一次，无伤大雅。 */
  }
}

/**
 * 邀请码落盘位置：与 remote-notice.json 同目录（同一条 resolveRoot 路径解析口径）。
 * 邀请码里嵌着明文密码（可逆 base64），绝不能进 LLM 可见的工具结果，只能落盘给用户自己取。
 */
function inviteFile() {
  try {
    const rootState = resolveRoot()
    if (!rootState?.reachable) return null
    return join(rootState.root, INVITE_FILE)
  } catch {
    return null
  }
}

/**
 * 写邀请码到 DSH 家目录（仅本人可读写：0o600）。
 * @returns {string|null} 写入的文件路径；写不进去返回 null。
 */
function writeInviteFile(code) {
  try {
    const file = inviteFile()
    if (!file) return null
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, `${code}\n`, 'utf8')
    try {
      chmodSync(file, 0o600)
    } catch {
      /* Windows 上 chmod 基本是空操作，失败无妨。 */
    }
    return file
  } catch {
    return null
  }
}

/**
 * 读 ds-harness-remote 目录实况（检测层，纯文件零依赖）。
 * @returns {{ installed: boolean, servers: Array<{serverUrl?: string, scope: string,
 *   roles: Array<{role: string, loggedIn: boolean, pinnedPeers: number}>, loggedIn: boolean }> }}
 */
export function readRemoteState() {
  const root = remoteHome()
  const serversRoot = join(root, 'servers')
  const state = { installed: existsSync(join(root, 'servers')), servers: [] }
  if (!state.installed) return state
  let scopes = []
  try {
    scopes = existsSync(serversRoot)
      ? readdirSync(serversRoot).filter((name) => /^[a-f0-9]{24}$/.test(name))
      : []
  } catch {
    return state
  }
  for (const scope of scopes) {
    const entry = { scope, serverUrl: undefined, roles: [], loggedIn: false }
    for (const role of ['host', 'client']) {
      const dir = join(serversRoot, scope, role)
      if (!existsSync(dir)) continue
      const loggedIn = existsSync(join(dir, 'server-credentials.json'))
      let pinnedPeers = 0
      try {
        const peers = JSON.parse(readFileSync(join(dir, 'trusted-peers.json'), 'utf8'))
        pinnedPeers = Array.isArray(peers?.peers) ? peers.peers.length : 0
      } catch {
        /* peers 文件坏了按 0 算，不影响其余判断。 */
      }
      entry.roles.push({ role, loggedIn, pinnedPeers })
      if (loggedIn) entry.loggedIn = true
    }
    state.servers.push(entry)
  }
  return state
}

/** 拿 remote 插件 provide 的客户端服务（可选，拿不到返回 null）。 */
function clientService(ctx) {
  try {
    const svc = ctx.get('dshRemoteClient', false)
    return svc ?? null
  } catch {
    return null
  }
}

/** 状态摘要（给提醒与工具共用）。 */
function summarize(state) {
  if (!state.installed) return { installed: false, loggedIn: false, summary: '未安装' }
  const loggedIn = state.servers.some((s) => s.loggedIn)
  const pinned = state.servers.reduce((n, s) => n + s.roles.reduce((m, r) => m + r.pinnedPeers, 0), 0)
  return { installed: true, loggedIn, pinned, summary: loggedIn ? '已登录' : '未登录' }
}

/** 状态指纹：变了才值得再提醒一次。 */
function stateFingerprint(state) {
  return createHash('sha256').update(JSON.stringify(state)).digest('hex').slice(0, 16)
}

function renderNotice(state) {
  const head = '[远程提示]（系统提示，不是他发的消息）'
  if (!state.installed) return null
  const info = summarize(state)
  if (!info.loggedIn) {
    return `${head}本机装了 Remote 插件但还没登录。他提"手机连电脑/远程/看看电脑"时，提醒他在 Remote 面板登录（自建服务器用账号密码；云端用扫码）。绑定与设备能力可以用 aiyayi_remote_status / aiyayi_remote_invite / aiyayi_remote_join 工具协助。这条状态没变就只提这一次。`
  }
  return `${head}Remote 已登录（本机可作为被连端）。他说"手机连电脑/远程/看看电脑"时用 remote_list_hosts 等 remote_* 工具；配对/设备实况可用 aiyayi_remote_status 查。当前本地钉过的设备 ${info.pinned} 台。这条状态没变就只提这一次。`
}

/**
 * 手构 user 消息，形状对齐 aiyayi-updates 的 createSnapshotMessage。
 */
function createSnapshotMessage(text) {
  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    content: Object.freeze(TEXT_BLOCK(text)),
    source: Object.freeze({
      kind: name,
      form: 'snapshot',
      sections: Object.freeze([Object.freeze({ name, text })]),
    }),
  })
}

/** ---- 邀请码：base64url(JSON{v,serverUrl,account,password}) + 指纹前缀 ---- */

function encodeInvite(payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  const fingerprint = createHash('sha256').update(body).digest('hex').slice(0, 8).toUpperCase()
  return `AY-REMOTE-V1.${fingerprint}.${body}`
}

function decodeInvite(code) {
  const text = String(code ?? '').trim()
  const match = /^AY-REMOTE-V1\.([0-9A-F]{8})\.([A-Za-z0-9_-]+)$/.exec(text)
  if (!match) return null
  const [, fingerprint, body] = match
  const actual = createHash('sha256').update(body).digest('hex').slice(0, 8).toUpperCase()
  if (actual !== fingerprint) return { error: 'fingerprint' }
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
    if (payload?.v !== 1 || typeof payload.serverUrl !== 'string' || typeof payload.account !== 'string' || typeof payload.password !== 'string') {
      return { error: 'shape' }
    }
    return { payload }
  } catch {
    return { error: 'parse' }
  }
}

/** ---- 工具 ---- */

function registerTools(ctx) {
  registerOwnTool('aiyayi_remote_status')
  registerOwnTool('aiyayi_remote_invite')
  registerOwnTool('aiyayi_remote_join')

  ctx.tools.register({
    name: 'aiyayi_remote_status',
    description:
      '查本机 Remote（手机连电脑）实况：插件装没装、哪些角色已登录、连的哪台服务器、本地钉过的设备数；remote 插件服务可用时还带在线设备列表。他说"手机连电脑/远程/看看接了谁"时先调这个。',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          installed: { type: 'boolean' },
          loggedIn: { type: 'boolean' },
          servers: { type: 'string' },
          devices: { type: 'string' },
        },
        required: ['installed', 'loggedIn', 'servers', 'devices'],
      },
      render: (_args, value) => TEXT_BLOCK(value.devices ? `${value.servers}\n${value.devices}` : value.servers),
    },
    async execute() {
      const state = readRemoteState()
      const info = summarize(state)
      const serverLines = state.servers.length
        ? state.servers
            .map((s) => `scope ${s.scope.slice(0, 8)}…：${s.roles.map((r) => `${r.role}=${r.loggedIn ? '已登录' : '未登录'}(钉${r.pinnedPeers}台)`).join('，')}`)
            .join('；')
        : '未发现任何服务器身份目录'
      let devices = ''
      const svc = clientService(ctx)
      if (svc && info.loggedIn) {
        try {
          const list = await svc.devices()
          devices = list?.length
            ? `在线/已知设备：${list.map((d) => `${d.name ?? d.deviceId?.slice(0, 8)}${d.online ? '（在线）' : ''}`).join('、')}`
            : '账号下暂无其他设备'
        } catch (error) {
          devices = `设备列表获取失败：${String(error?.message ?? error).slice(0, 120)}`
        }
      }
      return {
        installed: info.installed,
        loggedIn: info.loggedIn,
        servers: `Remote ${info.installed ? '已安装' : '未安装'}，${info.summary}。${serverLines}`,
        devices,
      }
    },
  })

  ctx.tools.register({
    name: 'aiyayi_remote_invite',
    description:
      '生成 Remote 绑定邀请码：一段含「服务器地址+账号+密码」的带指纹文本，给另一台设备（手机/电脑）的 aiyayi_remote_join 导入，或让人在对方 Remote 面板照着填。需要用户提供服务器密码（自建单账号服务器就是 DSH_SERVER_PASSWORD）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        password: { type: 'string', description: '服务器登录密码（必填；自建服务器=DSH_SERVER_PASSWORD）' },
        serverUrl: { type: 'string', description: '服务器地址；省略则读本机 Remote 当前登录的服务器' },
        account: { type: 'string', description: '登录账号；省略则读本机 Remote 当前登录账号' },
      },
      required: ['password'],
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            serverUrl: { type: 'string' },
            account: { type: 'string' },
            codeFile: { type: 'string' },
          },
          required: ['serverUrl', 'account', 'codeFile'],
        },
        render: (_args, value) =>
          TEXT_BLOCK(
            `邀请码已生成（服务器 ${value.serverUrl}，账号 ${value.account}）。邀请码含服务器密码，不在这里回显——已写入本机文件 ${value.codeFile}（仅本人可读写），让他自己打开这个文件取码发到对方设备，或口头转述（指纹段能防抄错）。`,
          ),
      },
    },
    async execute(args) {
      const password = String(args?.password ?? '')
      if (password.length < 12) throw new Error('password 太短：自建服务器要求至少 12 位，先确认拿的是完整密码')
      const svc = clientService(ctx)
      let serverUrl = String(args?.serverUrl ?? '').trim()
      let account = String(args?.account ?? '').trim()
      if (svc) {
        try {
          const status = await svc.status()
          if (!serverUrl && typeof status?.serverUrl === 'string') serverUrl = status.serverUrl
          if (!account && typeof status?.account === 'string') account = status.account
        } catch {
          /* 状态读不到就让调用方显式给。 */
        }
      }
      if (!serverUrl) throw new Error('拿不到 serverUrl：本机 Remote 未登录且未显式给出 serverUrl，请用户提供（如 http://192.168.x.x:8080）')
      if (!account) throw new Error('拿不到 account：请用户显式提供登录账号')
      const code = encodeInvite({ v: 1, serverUrl, account, password })
      const codeFile = writeInviteFile(code)
      if (!codeFile) {
        throw new Error('邀请码落盘失败：写不进 DSH 家目录（记忆根不可达或无写权限），没法安全保管含密码的邀请码。请手动把服务器地址、账号、密码告诉对方，或修好家目录后重试。')
      }
      return { serverUrl, account, codeFile }
    },
  })

  ctx.tools.register({
    name: 'aiyayi_remote_join',
    description:
      '导入 Remote 绑定邀请码（对方用 aiyayi_remote_invite 生成的一段 AY-REMOTE-V1 文本）。服务器地址与本机 Remote 当前一致时自动完成账号密码登录；不一致时返回精确到输入框的绑定指引。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        code: { type: 'string', description: '邀请码原文（AY-REMOTE-V1.<指纹>.<数据>）' },
      },
      required: ['code'],
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            joined: { type: 'boolean' },
            serverUrl: { type: 'string' },
            account: { type: 'string' },
            detail: { type: 'string' },
          },
          required: ['joined', 'serverUrl', 'account', 'detail'],
        },
        render: (_args, value) => TEXT_BLOCK(value.detail),
      },
    },
    async execute(args) {
      const decoded = decodeInvite(args?.code)
      if (!decoded) throw new Error('邀请码格式不对：应为 AY-REMOTE-V1.<指纹>.<数据> 一整段')
      if (decoded.error) {
        return {
          joined: false,
          serverUrl: '',
          account: '',
          detail:
            decoded.error === 'fingerprint'
              ? '指纹校验失败：邀请码大概率被抄错/转述错字，让对方重发一遍。'
              : '邀请码内容损坏，让对方重新生成。',
        }
      }
      const { serverUrl, account, password } = decoded.payload
      const svc = clientService(ctx)
      if (!svc) {
        return {
          joined: false,
          serverUrl,
          account,
          detail: `邀请码解析成功（服务器 ${serverUrl}，账号 ${account}），但本机 Remote 插件服务不可用（未安装或未随桌面启动）。请在 Remote 面板手动完成：服务器地址填 ${serverUrl}，账号 ${account}，密码向对方索取。`,
        }
      }
      let currentServerUrl = ''
      try {
        const status = await svc.status()
        currentServerUrl = typeof status?.serverUrl === 'string' ? status.serverUrl : ''
      } catch {
        /* 读不到就当空，走指引分支。 */
      }
      if (currentServerUrl && currentServerUrl.replace(/\/+$/, '') !== serverUrl.replace(/\/+$/, '')) {
        return {
          joined: false,
          serverUrl,
          account,
          detail: `邀请码解析成功，但本机 Remote 当前指向 ${currentServerUrl}，与邀请码的 ${serverUrl} 不一致。请先在 Remote 面板「服务地址」里改成 ${serverUrl} 保存，然后再跑一次本工具（或直接在面板用账号 ${account} 登录）。`,
        }
      }
      try {
        await svc.authorizeClientWithAccount(account, password, undefined)
        return {
          joined: true,
          serverUrl,
          account,
          detail: `绑定完成：已用账号 ${account} 登录服务器 ${serverUrl}。现在可以用 aiyayi_remote_status 看设备列表，手机端同账号登录后即可互相看见。`,
        }
      } catch (error) {
        const message = String(error?.message ?? error).slice(0, 200)
        return {
          joined: false,
          serverUrl,
          account,
          detail: `自动登录失败（${message}）。请在 Remote 面板手动登录：服务器 ${serverUrl}，账号 ${account}，密码用邀请码里的那份。`,
        }
      }
    },
  })
}

/**
 * 注册 Remote 管家层。
 * @param ctx - preset 作用域内的 agent 上下文。
 */
export function apply(ctx) {  registerTools(ctx)

  ctx.effect(
    () =>
      ctx.on(
        'agent/pre-step',
        async ({ agent, step, signal }, next) => {
          const decision = await next()
          if (!decision || decision.kind === 'reject' || signal?.aborted) return decision
          if (step !== 1 || reminded.has(agent)) return decision
          try {
            const state = readRemoteState()
            if (!state.installed) return decision
            const fingerprint = stateFingerprint(state)
            if (readNoticeState()?.fingerprint === fingerprint) return decision
            const text = renderNotice(state)
            if (!text) return decision
            reminded.add(agent)
            writeNoticeState({ fingerprint, at: new Date().toISOString() })
            return {
              ...decision,
              messages: [...decision.messages, createSnapshotMessage(text)],
            }
          } catch {
            /* 管家检测失败不该弄坏对话。 */
          }
          return decision
        },
        { prepend: true },
      ),
    'aiyayi-remote.pre-step()',
  )
}

/** 测试钩子：邀请码编解码与状态指纹不进公开面，但单测要能直打。 */
export const __testing = { encodeInvite, decodeInvite, stateFingerprint, noticeFile }
