/**
 * mem_sync 白名单单一真源测试（2026-12-10）：isWhitelisted 以库内 .gitignore
 * 的 !/ 放行规则为正本现读现判，.gitignore 放行新区自动跟认（alarms.json /
 * logs/ 两次人工补提交实锤的债）；静态四文件+前缀仅作 .gitignore 读不到时
 * 的兜底；.gitignore 里的显式排除（docs/shared/vault/）对静态命中照样生效。
 *
 * mem_sync.js 是 CJS 脚本（无导出、末尾直接跑 mainFlow），测试取其源码切片
 * 在受控沙盘里求值——不碰真实记忆库，.gitignore 用沙盘自造。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = fileURLToPath(new URL('.', import.meta.url))
const SRC = join(HERE, '..', '..', '..', 'aiyayi-memory', 'tools', 'mem_sync.js')

let ok = true
const check = (label, cond, extra = '') => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : `   ${String(extra)}`}`)
  if (!cond) ok = false
}

/** 从 mem_sync.js 源码切出 gitignoreCache…isWhitelisted 段，在沙盘求值出 isWhitelisted。 */
function loadIsWhitelisted(sandboxRoot, gitignoreText) {
  const src = readFileSync(SRC, 'utf8')
  const start = src.indexOf('let gitignoreCache')
  const end = src.indexOf('function gitErr')
  if (start === -1 || end === -1) throw new Error('mem_sync.js 里找不到白名单段（gitignoreCache…gitErr）')
  const seg = src.slice(start, end)
  const fsMod = { statSync: () => ({ mtimeMs: 1234 }), readFileSync: () => gitignoreText }
  const pathMod = { join: (a, b) => `${a}/${b}` }
  // mem_sync.js 是 CJS 且头部解构 require('fs') —— 切片里用裸名 statSync/readFileSync，
  // 求值时按同名参数注入桩（不用 fs 命名空间）。
  return new Function(
    'path', 'statSync', 'readFileSync', 'ROOT', 'WHITELIST_FILES', 'WHITELIST_PREFIX', 'WHITELIST_PREFIX_DOCS',
    `${seg}\nreturn isWhitelisted;`,
  )(pathMod, fsMod.statSync, fsMod.readFileSync, sandboxRoot, ['memory.md', 'rules.md', 'index.md', '.gitignore'], 'memories/', 'docs/shared/')
}

const sandbox = mkdtempSync(join(tmpdir(), 'memsync-gitignore-'))
try {
  // ---- 场景 1：真实 .gitignore 形状（四层嵌套 + logs/alarms 放行）----
  const root1 = join(sandbox, 'r1')
  mkdirSync(root1, { recursive: true })
  writeFileSync(join(root1, '.gitignore'), [
    '/*',
    '!/.gitignore',
    '!/memory.md',
    '!/rules.md',
    '!/index.md',
    '!/memories/',
    '!/docs/',
    '/docs/*',
    '!/docs/shared/',
    'agnes_keys.json',
    'credentials.json',
    '/docs/shared/vault/',
    'memories/**/*.bak-*',
    '!/logs/',
    '!/alarms.json',
    '',
  ].join('\n'), 'utf8')
  const w1 = loadIsWhitelisted(root1, readFileSync(join(root1, '.gitignore'), 'utf8'))
  check('gitignore 放行根文件 alarms.json', w1('alarms.json') === true)
  check('gitignore 放行目录 logs/ 下深路径', w1('logs/recall-usage-3092.jsonl') === true)
  check('gitignore 放行嵌套 docs/shared/', w1('docs/shared/hearts.md') === true)
  check('docs/ 下非 shared 被 /docs/* 排除', w1('docs/other.txt') === false)
  check('显式排除 docs/shared/vault/ 压过静态前缀', w1('docs/shared/vault/secret.txt') === false)
  check('显式排除 agnes_keys.json', w1('agnes_keys.json') === false)
  check('静态兜底四文件照常', w1('memory.md') === true && w1('.gitignore') === true)
  check('静态兜底 memories/ 前缀照常', w1('memories/用户/口味.md') === true)
  check('白名单外 tools/ 仍拒', w1('tools/mem_sync.js') === false)

  // ---- 场景 2：.gitignore 放行新区（本轮修的债：放行后 mem_sync 自动跟认）----
  const root2 = join(sandbox, 'r2')
  mkdirSync(root2, { recursive: true })
  writeFileSync(join(root2, '.gitignore'), '/*\n!/.gitignore\n!/memory.md\n', 'utf8')
  const w2a = loadIsWhitelisted(root2, readFileSync(join(root2, '.gitignore'), 'utf8'))
  check('放行区没有 alarms.json 时不认', w2a('alarms.json') === false)
  // 追加放行 → 应自动跟认（同 mtime 也重解析：测试桩 mtime 恒定，靠新函数实例）
  writeFileSync(join(root2, '.gitignore'), '/*\n!/.gitignore\n!/memory.md\n!/alarms.json\n!/logs/\n', 'utf8')
  const w2b = loadIsWhitelisted(root2, readFileSync(join(root2, '.gitignore'), 'utf8'))
  check('.gitignore 放行新区后自动纳入（alarms.json）', w2b('alarms.json') === true)
  check('.gitignore 放行新区后自动纳入（logs/ 前缀）', w2b('logs/x.jsonl') === true)

  // ---- 场景 3：.gitignore 读不到 → 静态兜底 ----
  const w3 = loadIsWhitelisted(join(sandbox, 'no-such-root'), null)
  check('读不到 .gitignore → 静态四文件兜底', w3('rules.md') === true)
  check('读不到 .gitignore → 静态前缀兜底', w3('memories/事情/经验.md') === true)
  check('读不到 .gitignore → 新区不放行（兜底不扩权）', w3('alarms.json') === false)

  // ---- 场景 4：通配放行宁窄勿误放 ----
  const root4 = join(sandbox, 'r4')
  mkdirSync(root4, { recursive: true })
  writeFileSync(join(root4, '.gitignore'), '/*\n!/*.json\n', 'utf8')
  const w4 = loadIsWhitelisted(root4, readFileSync(join(root4, '.gitignore'), 'utf8'))
  check('通配放行 !/*.json 不进集合（宁窄勿误放）', w4('alarms.json') === false)
} finally {
  rmSync(sandbox, { recursive: true, force: true })
}

console.log(ok ? 'mem_sync 白名单单一真源测试全部通过' : '有失败')
process.exit(ok ? 0 : 1)
