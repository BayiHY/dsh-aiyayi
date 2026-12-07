#!/usr/bin/env node
/**
 * mem_sync — aiyayi-memory 记忆库同步工具（纯 Node.js，零第三方依赖）
 *
 * 记忆根 = 本脚本所在 tools/ 的上一级目录（由脚本自身位置反推，不写死盘符字符串）。
 * 说明：本仓库无 package.json，上级 /sdcard/1/dsh/package.json 为 {}（无 type 字段），
 * .js 默认按 CommonJS 解析，import.meta 字面量在此会直接语法报错；故用
 * typeof __filename 探测取脚本绝对路径（若将来以 ESM 运行则自动退回 process.argv[1]），
 * 效果与 import.meta.url 反推一致。
 *
 * 流程：
 *   1) git status --porcelain 列改动；白名单 = 根目录 memory.md/rules.md/index.md/.gitignore
 *      四个放行文件 + memories/ 路径前缀（与库内 .gitignore 口径对齐）；
 *      白名单内才处理，白名单外改动记入 warnings 不碰
 *   2) 敏感扫描：对白名单内将提交的改动（git diff HEAD -- <files>，未跟踪文件读全文）
 *      做正则扫描；命中 → 立即停止，输出 {ok:false,stage:"sensitive-scan",hits:[...]}，
 *      不做任何 git 写操作
 *   3) git add 仅白名单文件；git commit -m "记忆同步 YYYY-MM-DD HH:mm"（--message 可覆盖）；
 *      白名单内无改动则跳过 add/commit
 *   4) 推前整合（--pull-first，2026-11-25 起默认开启；--no-pull-first 关闭）：对 origin(gitcode)
 *      与 gitee 现查远端 master tip——远端领先则 push 自然快进；真分叉先 merge-tree 预演，
 *      无冲突才自动合并（合并信息 "整合远端记忆 …"）；出现内容冲突先走"记忆条目自动合并"
 *      （2026-11-30 新增，--no-conflict-auto 关闭）：只加不删 + 按条目时间戳排序 +
 *      实质重复去重，全部冲突文件都能机械合并 → 产物过敏感扫描 → add/commit 继续 push；
 *      任一处判不准（整段重写、双方改头、条目后夹结构行等）→ 立即退出
 *      （stage=integrate-conflict）等裁决，绝不静默覆盖、绝不 force push
 *   5) 现查远端，逐个 push master。凭证按优先级取 GITEE_KEY / GITCODE_KEY：
 *      a) process.env  b) /root/.dsh/keys.env（2026-11-17 收口后的正本）
 *      c) /etc/profile.d 旧位与 /root/.bashrc 兼容兜底。
 *      推送用一次性 URL 内嵌凭证（https://BayiHY:<KEY>@host/...；gitcode 认证失败
 *      可换 oauth2 用户名再试一次），凭证只在本进程内存流转：绝不写 credential store
 *      （对 git 子进程强制置空 credential.helper）、绝不改 remote 配置
 *   6) 逐远端 git ls-remote <target> master，与本地 git rev-parse HEAD 比对验证
 *   7) stdout 输出一个 JSON：
 *      {ok, committed, commitHash, remotes:[{name,pushed,verified,remoteHash}], warnings, ...}
 *      全成功 ok:true 退出码 0；任何 push/verify 失败 ok:false 附错误摘要，退出码 1
 *
 * 参数：
 *   --dry-run            只执行 1)、2) 并输出报告（将提交清单+扫描结果），不 add/commit/push
 *   --check-only         只读比对（2026-11-28 新增）：现查本地 HEAD 与各远端 master tip，
 *                        输出 localHead/branch/各远端 tip/ahead/behind/是否已最新结论；
 *                        绝不改工作区、不 add/commit/merge/push、不动 remote 配置、
 *                        凭证只进内存。比对优先纯 ls-remote；仅当 tip≠HEAD、需算
 *                        ahead/behind 且本地缺该对象（cat-file 探测）时才 fetch 到临时
 *                        引用 refs/mem-sync-tmp（用完即删，照推前整合既有做法）。
 *                        退出码：0=已最新无差异；1=有差异；2=命令错误
 *   --message "..."      自定义提交信息（check-only 下无效，仅提示 warning）
 *   --allow-sensitive    跳过敏感命中阻断（扫描结果仍照常输出在 scan.hits）
 *   --no-pull-first      关闭推前整合（2026-11-25 起默认开启：远端领先→快进、
 *                        真分叉→干净合并；内容冲突→条目自动合并或停下等裁决）
 *   --no-conflict-auto   推前整合撞内容冲突时回退 2026-11-30 前的旧行为：
 *                        不尝试条目自动合并，立即停手（stage=integrate-conflict）等裁决
 *   MCP 清单调用：参数经环境变量 AIYAYI_TOOLBOX_ARGS（JSON {tool,args,fixedArgs}）的
 *   args.cmd 整段字符串传入，词法切分后作为前置 argv 并入解析（三层兜底约定同
 *   mc_see_sync，见 dsh-aiyayi lib/toolkit-manifest.js）；坏 JSON 当没有这层，不崩
 *
 * 安全约束：
 *   - 读到的令牌值只存内存（SECRETS 集合），任何进入 JSON 的 git/curl 错误文本
 *     先脱敏（令牌值→***、URL 内嵌凭据→***@、键值对/bearer/长随机串→打码）
 *   - 不改 remote 配置、不改 .gitignore；除 index.lock 冲突（等 10 秒重试一次）与
 *     gitcode 用户名换 oauth2（再试一次）外不重试
 *   - 推前整合绝不 force push、绝不 add -f；冲突即停（stage=integrate-conflict）；
 *     fetch 用临时引用 refs/mem-sync-tmp 落点，不写 FETCH_HEAD，避免带凭证 URL 落盘
 *   - GIT_TERMINAL_PROMPT=0：缺凭证直接失败，绝不挂起等交互输入
 */

'use strict';

const { spawnSync } = require('child_process');
const { readFileSync, readSync, openSync, closeSync, statSync, writeFileSync } = require('fs');
const path = require('path');

// ---------- 记忆根：由脚本自身位置反推（兼容 CJS/ESM，不写死绝对路径） ----------
const SCRIPT_PATH =
  typeof __filename !== 'undefined' ? __filename : process.argv[1] || '';
const SCRIPT_DIR = path.dirname(path.resolve(SCRIPT_PATH));
const ROOT = path.resolve(SCRIPT_DIR, '..'); // tools/ 的上一级 = 记忆根

// 白名单（与库内 .gitignore 口径对齐，2026-11-17）：根目录四个放行文件 + memories/ 前缀。
// .gitignore 本身也在放行列表里——它变了才算改了同步口径。
const WHITELIST_FILES = ['memory.md', 'rules.md', 'index.md', '.gitignore'];
const WHITELIST_PREFIX = 'memories/';
const WHITELIST_PREFIX_DOCS = 'docs/shared/'; // 2026-11-18：放行 docs/shared/ 前缀（与 .gitignore 的 !/docs/shared/ 口径对齐）
const INTEGRATE_MSG_PREFIX = '整合远端记忆 '; // 推前整合的合并提交信息前缀（2026-11-25）
const CONFLICT_MSG_PREFIX = '整合远端记忆（冲突自动合并） '; // 条目自动合并走通时的合并提交信息前缀（2026-11-30）
const CONFLICT_AUTO_SKIP_TAG = '<!-- mem-sync:conflict-auto-skip -->'; // 无法机械合并的冲突块标记（调试留档用）
// 敏感扫描正则的正本在 SENSITIVE_PATTERNS；冲突自动合并的产物复用同一套扫描后，才允许进库。
const TMP_REF = 'refs/mem-sync-tmp';          // 整合 fetch 的临时落点：不写 FETCH_HEAD，防带凭证 URL 落盘；用完即删
const MAX_HITS = 50;                    // 敏感命中摘要上限
const SCAN_BYTES_CAP = 4 * 1024 * 1024; // 单个未跟踪文件最多扫描前 4MB

// ---------- 参数（三层兜底约定：①CLI argv ②env AIYAYI_TOOLBOX_ARGS 的 args.cmd/fixedArgs） ----------
// 词法切分照抄 mc_see_sync.js 的 tokenizeCmdline，对称补了双引号支（支持 "含 空格" 的值）；
// 单引号行为与原版完全一致：引号段内部空格保留，引号不闭合时按已积累的算
function tokenizeCmdline(s) {
  const tokens = [];
  let cur = '', inQ = false, qCh = '', has = false;
  for (const ch of String(s)) {
    if ((ch === "'" || ch === '"') && (!inQ || ch === qCh)) {
      inQ = !inQ;
      qCh = inQ ? ch : '';
      has = true;
      continue;
    }
    if (!inQ && /\s/.test(ch)) {
      if (has) { tokens.push(cur); cur = ''; has = false; }
      continue;
    }
    cur += ch; has = true;
  }
  if (has || cur !== '') tokens.push(cur);
  return tokens;
}

// env 层：MCP 清单工具约定参数不走 argv，走 AIYAYI_TOOLBOX_ARGS（JSON {tool,args,fixedArgs}）；
// 取 args.cmd（整段参数字符串）与 fixedArgs（字符串切词/字符串数组直用），
// 词法切分后作为前置 argv 并入解析；解析失败/缺字段当没有这层，绝不崩
function readToolboxArgv() {
  const raw = process.env.AIYAYI_TOOLBOX_ARGS;
  if (!raw) return [];
  try {
    const j = JSON.parse(raw);
    if (!j || typeof j !== 'object') return [];
    const out = [];
    const fx = j.fixedArgs;
    if (typeof fx === 'string' && fx.trim()) out.push(...tokenizeCmdline(fx));
    else if (Array.isArray(fx)) out.push(...fx.filter((x) => typeof x === 'string'));
    const cmd = j.args && typeof j.args === 'object' ? j.args.cmd : undefined;
    if (typeof cmd === 'string' && cmd.trim()) out.push(...tokenizeCmdline(cmd));
    return out;
  } catch (_) { return []; }
}

const argv = [...readToolboxArgv(), ...process.argv.slice(2)]; // env 层在前，CLI argv 在后可覆盖
const opt = { dryRun: false, allowSensitive: false, message: null, pullFirst: true, checkOnly: false, conflictAuto: true };
const warnings = [];
const FLAG_TRUE = new Set(['true', '1', 'yes', 'on']);
for (let i = 0; i < argv.length; i++) {
  const raw = argv[i];
  const eq = raw.indexOf('=');
  const flag = eq > 0 ? raw.slice(0, eq) : raw;
  const inlineVal = eq > 0 ? raw.slice(eq + 1) : undefined;
  const norm = flag.toLowerCase().replace(/^--/, '').replace(/_/g, '-');
  const takeValue = () => {
    if (inlineVal !== undefined) return inlineVal;
    const nx = argv[i + 1];
    if (nx !== undefined && !nx.startsWith('--')) { i += 1; return nx; }
    return undefined;
  };
  if (norm === 'dry-run') {
    const v = takeValue();
    opt.dryRun = v === undefined || FLAG_TRUE.has(v.toLowerCase());
  } else if (norm === 'allow-sensitive') {
    const v = takeValue();
    opt.allowSensitive = v === undefined || FLAG_TRUE.has(v.toLowerCase());
  } else if (norm === 'pull-first') {
    const v = takeValue();
    opt.pullFirst = v === undefined || FLAG_TRUE.has(v.toLowerCase());
  } else if (norm === 'no-pull-first') {
    opt.pullFirst = false;
  } else if (norm === 'check-only') {
    const v = takeValue();
    opt.checkOnly = v === undefined || FLAG_TRUE.has(v.toLowerCase());
  } else if (norm === 'no-conflict-auto') {
    opt.conflictAuto = false; // 2026-11-30 前的旧行为：撞内容冲突立即停手等裁决
  } else if (norm === 'message' || norm === 'm') {
    const v = takeValue();
    if (v !== undefined) opt.message = v;
  } else if (norm === 'help' || norm === 'h') {
    console.log(JSON.stringify({
      ok: true, tool: 'mem_sync', root: ROOT,
      usage: 'node tools/mem_sync.js [--check-only] [--dry-run] [--message "..."] [--allow-sensitive] [--no-pull-first] [--no-conflict-auto]',
    }, null, 2));
    process.exit(0);
  } else {
    warnings.push(`未知参数已忽略: ${raw}`);
  }
}

// ---------- 基础工具 ----------
function sleepSync(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* 忽略 */ }
}

// 凭证 helper 强制置空（空值会重置 helper 列表）：杜绝把 URL 内嵌凭证写进 credential store
const GIT_ENV = {
  ...process.env,
  GIT_OPTIONAL_LOCKS: '0',    // status/diff 等不去抢 index.lock（仓库可能正被其他任务写）
  GIT_TERMINAL_PROMPT: '0',   // 缺凭证直接失败，绝不挂起等交互输入
  GIT_ASKPASS: '/bin/true',
  GIT_SSH_COMMAND: 'ssh -oBatchMode=yes -oStrictHostKeyChecking=accept-new',
  GIT_CONFIG_COUNT: '2',
  GIT_CONFIG_KEY_0: 'credential.helper',
  GIT_CONFIG_VALUE_0: '',
  // safe.directory：proot 下记忆根属主是 uid 10245:1023，脚本跑在 uid 0，
  // 不注入会被 git 拒为 dubious ownership（2026-12-01 3090 侧实测）
  GIT_CONFIG_KEY_1: 'safe.directory',
  GIT_CONFIG_VALUE_1: ROOT,
};

// cat-file blob 等二进制/UTF-8 原文读取专用：stdout 保持 Buffer，
// 不走 git() 的 utf8 解码（utf8 解码再 latin1 回转会把多字节中文搞成乱码，
// 2026-11-30 冲突自动合并实测踩过——条目正文与说明块全部损坏）。
function gitRawBuffer(args) {
  const r = spawnSync('git', args, {
    cwd: ROOT, encoding: 'buffer', env: GIT_ENV, maxBuffer: 128 * 1024 * 1024,
  });
  return {
    code: r.status === null ? 1 : r.status,
    stdout: r.stdout || Buffer.alloc(0),
    stderr: r.stderr ? r.stderr.toString('utf8') : '',
    spawnError: r.error ? r.error.message : null,
  };
}

let lockRetried = false;

function git(args) {
  const run = () => {
    const r = spawnSync('git', args, {
      cwd: ROOT, encoding: 'utf8', env: GIT_ENV, maxBuffer: 128 * 1024 * 1024,
    });
    return {
      code: r.status === null ? 1 : r.status,
      stdout: r.stdout || '',
      stderr: r.stderr || '',
      spawnError: r.error ? r.error.message : null,
    };
  };
  let r = run();
  // index.lock 被其他进程持有 → 本条命令没有执行成功：等 10 秒重试一次（仅此一次）
  if (r.code !== 0 && /index\.lock/i.test(r.stderr) && !lockRetried) {
    lockRetried = true;
    warnings.push('git index.lock 被占用，等 10 秒后重试了一次');
    sleepSync(10000);
    r = run();
  }
  return r;
}

// ---------- 脱敏 ----------
const SECRETS = new Set(); // 读到的所有令牌值，只存内存；进 JSON 前统一替换为 ***

function sanitize(s) {
  let t = String(s == null ? '' : s);
  for (const sec of SECRETS) {
    if (sec && sec.length >= 8) t = t.split(sec).join('***');
  }
  t = t.replace(/\b([a-z][a-z0-9+.-]*:\/\/)([^\s/@:]+):([^\s/@]+)@/gi, '$1***@'); // URL 内嵌 user:pass
  t = t.replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|password|passwd|secret|authorization)\s*[:=]\s*)("[^"]*"|\S+)/gi, '$1***');
  t = t.replace(/(bearer\s+)[a-z0-9._-]{10,}/gi, '$1***');
  // 长随机串打码；但 40-64 位纯十六进制（git 提交哈希）保留，验证信息需要它
  t = t.replace(/\b[A-Za-z0-9+/_=-]{32,}\b/g, (m) => (/^[0-9a-f]{40,64}$/i.test(m) ? m : '***'));
  return t.replace(/\s+/g, ' ').trim().slice(0, 600);
}

function timeStamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function isWhitelisted(p) {
  return WHITELIST_FILES.includes(p) || p.startsWith(WHITELIST_PREFIX) || p.startsWith(WHITELIST_PREFIX_DOCS);
}

function gitErr(g) {
  const raw = [g && g.stderr, g && g.stdout, g && g.spawnError].filter(Boolean).join(' ');
  return sanitize(raw) || 'git 命令失败';
}

// ---------- 凭证解析（优先级：env → keys.env → profile.d → bashrc；只进内存） ----------
const CRED_NAMES = ['GITEE_KEY', 'GITCODE_KEY'];
const CRED_FILES = ['/sdcard/1/dsh/secrets/keys.env', '/root/.dsh-launch/keys.env', '/root/.dsh/keys.env', '/etc/profile.d/aiyayi-keys.sh', '/etc/profile.d/aiyayi-gitcode.sh', '/root/.bashrc'];
const CREDS = {};

function extractVar(text, name) {
  const re = new RegExp("(?:^|\\n)[ \\t]*(?:export[ \\t]+)?" + name + "[ \\t]*=[ \\t]*(?:\"([^\"]*)\"|'([^']*)'|([^\\s#\\n\"']+))");
  const m = String(text || '').match(re);
  if (!m) return null;
  const v = String(m[1] != null ? m[1] : (m[2] != null ? m[2] : (m[3] || ''))).trim();
  return v || null;
}

function resolveCredentials() {
  for (const name of CRED_NAMES) {
    if (CREDS[name]) continue;
    const envVal = process.env[name] ? String(process.env[name]).trim() : '';
    if (envVal) {
      CREDS[name] = { value: envVal, source: 'env' };
      SECRETS.add(envVal);
      continue;
    }
    for (const f of CRED_FILES) {
      let txt = null;
      try { txt = readFileSync(f, 'utf8'); } catch { txt = null; }
      if (!txt) continue;
      const v = extractVar(txt, name);
      if (v) { CREDS[name] = { value: v, source: f }; SECRETS.add(v); break; }
    }
    if (!CREDS[name]) CREDS[name] = { value: null, source: null };
  }
  return CREDS;
}

function credReport() {
  const c = resolveCredentials();
  const out = {};
  for (const name of CRED_NAMES) {
    out[name] = { found: !!c[name].value, source: c[name].source };
  }
  return out;
}

// 远端（名字+URL）→ 应该用哪把钥匙；用户名序列：gitcode 认证失败可换 oauth2 再试一次
function credFor(text) {
  const s = String(text || '').toLowerCase();
  if (s.includes('gitee')) return { keyName: 'GITEE_KEY', users: ['BayiHY'] };
  if (s.includes('gitcode')) return { keyName: 'GITCODE_KEY', users: ['BayiHY', 'oauth2'] };
  return null;
}

function withAuthUrl(url, user, key) {
  const m = String(url).match(/^(https?:\/\/)(?:[^/@\s]+@)?(.+)$/i);
  if (!m) return null;
  return `${m[1]}${encodeURIComponent(user)}:${encodeURIComponent(key)}@${m[2]}`;
}

// ---------- git status --porcelain -z 解析（NUL 分隔，支持空格/中文文件名与重命名） ----------
function parseStatusZ(out) {
  const fields = String(out).split('\0');
  const entries = [];
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i];
    if (!f || f.length < 4 || f[2] !== ' ') continue;
    const x = f[0];
    const y = f[1];
    const p = f.slice(3);
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      const orig = fields[(i += 1)] || '';
      entries.push({ x, y, path: p, orig });
    } else {
      entries.push({ x, y, path: p });
    }
  }
  return entries;
}

// ---------- 敏感扫描 ----------
// 1.10.0 A 段收紧：api[_-]?key / token / password / passwd / secret 五个模式
// 从"裸词命中"改为"键值结构命中"——形如 key 后跟 [:=] 和 ≥8 位取值才算
// （裸词提及如"GITHUB_TOKEN 已配置""npm 发布 token 与白名单坑"不再误报）；
// bearer 与 private-key 保持原样。
const SENSITIVE_PATTERNS = [
  { name: 'api-key-kv', re: /api[_-]?key\s*[:=]\s*['"]?[A-Za-z0-9._+/=-]{8,}/i },
  { name: 'token-kv', re: /token\s*[:=]\s*['"]?[A-Za-z0-9._+/=-]{8,}/i },
  { name: 'password-kv', re: /password\s*[:=]\s*['"]?[A-Za-z0-9._+/=-]{8,}/i },
  { name: 'passwd-kv', re: /passwd\s*[:=]\s*['"]?[A-Za-z0-9._+/=-]{8,}/i },
  { name: 'secret-kv', re: /secret\s*[:=]\s*['"]?[A-Za-z0-9._+/=-]{8,}/i },
  { name: 'bearer', re: /bearer\s+[a-z0-9._-]{10,}/i },
  { name: 'private-key', re: /BEGIN [A-Z ]*PRIVATE KEY/i },
];

function scanText(text, file, hits) {
  const lines = String(text).split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (hits.length >= MAX_HITS) return;
    const line = lines[i];
    if (!line) continue;
    for (const pat of SENSITIVE_PATTERNS) {
      const m = line.match(pat.re);
      if (m) {
        // 摘要：命中片段打码 + 行内残余疑似值（≥12 位串）也打码，不把秘密原文带进报告
        const rest = (line.slice(0, m.index) + '«***»' + line.slice(m.index + m[0].length)).trim().slice(0, 160);
        const excerpt = sanitize(
          rest.replace(/\b[A-Za-z0-9+._~/+=-]{12,}\b/g, (s2) => (/^[0-9a-f]{40,64}$/i.test(s2) ? s2 : '***'))
        );
        hits.push({ file, line: i + 1, pattern: pat.name, excerpt });
        break; // 每行只记第一条命中
      }
    }
  }
}

// ---------- 主流程 ----------
const result = {
  ok: false,
  tool: 'mem_sync',
  dryRun: opt.dryRun,
  pullFirst: opt.pullFirst,
  root: ROOT,
  committed: false,
  commitHash: null,
  commitMessage: null,
  integrated: [], // 推前整合动作记录：{remote, mergedTip, mergeCommit}
  remoteTips: {}, // 整合阶段现查到的各远端 master tip（空远端为 null）
  remotes: [],
  warnings,
};

function emit() {
  console.log(JSON.stringify(result, null, 2));
  // check-only 模式退出码约定：0=已最新、1=有差异、2=命令错误；
  // checkOnlyMode() 正常结束时自行输出并按结论退出，走到 emit() 的一定是
  // fail()/异常路径（stage 已被改写成具体错误名）→ 退出码 2
  if (result.checkOnly) process.exit(2);
  process.exit(result.ok ? 0 : 1);
}

function fail(stage, g) {
  result.ok = false;
  result.stage = stage;
  result.error = gitErr(g);
  emit();
}

// ---------- 冲突自动合并：记忆条目合并策略（2026-11-30 新增） ----------
// 背景：2026-11-30 真冲突（跨设备两边各自长）停手等裁决，lead 派人手工按
// "只加不删 / 时间戳排序 / 去重" 三步走通了——这套人工策略现在落进代码：
//   ① 只加不删：冲突块两侧各自新增的条目全保留，绝不丢任何一边记下的记忆；
//   ② 按条目时间戳排序重排（无时间戳的条目排最后，原地稳定性不受影响）；
//   ③ 实质重复去重：同一事件两边各记一条且归一化内容一致 → 保留信息量大的
//      （条目正文字节多者优先，同长保留本地版）；
//   ④ 全部冲突文件都机械合并成功 → 写回 + git add + commit + 继续 push；
//      任何一处判不准（整段重写而非追加、条目后夹结构行、双方都改了头部等）
//      → 一个字节都不动，按老规矩停手报 integrate-conflict 等裁决。
// 边界与守卫：
//   - 本地工作区必须干净（改动已在第 3 步 commit 完）才允许动合并；
//   - 只处理条目档案：根目录四放行文件里的 rules.md / index.md 是成段文/目录、
//     .gitignore 是配置、docs/shared/ 是经验文档——一律判"无法机械判断"停手；
//   - 产物先过敏感扫描（与第 2 步同一套 SENSITIVE_PATTERNS），命中即放弃停手；
//   - 空白/标点/全半角差异当"实质重复"（squish 归一化），正文一个字不同就算两条。
const ENTRY_LINE_RE = /^-\s*\[([^\]]*)\]\s*(.+)$/;
const ENTRY_STAMP_RE = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::\d{2})?)?/;
const MERGE_SCAN_MAX_BYTES = 4 * 1024 * 1024; // 冲突文件超过 4MB 不做自动合并（记忆档案远到不了这个量级）

/** 条目时间戳 → 可比较数字（毫秒）；解析不了返回 Number.MAX_SAFE_INTEGER（排最后）。 */
function entryStampKey(stampText) {
  const m = ENTRY_STAMP_RE.exec(String(stampText || '').trim());
  if (!m) return Number.MAX_SAFE_INTEGER;
  const p = (n) => String(n).padStart(2, '0');
  // 用 Date.UTC 组合再立即拆数，避开 new Date() 对两位年/溢出值的宽容解析
  const y = parseInt(m[1], 10); const mo = parseInt(m[2], 10); const d = parseInt(m[3], 10);
  const h = m[4] === undefined ? 0 : parseInt(m[4], 10); const mi = m[5] === undefined ? 0 : parseInt(m[5], 10);
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59) return Number.MAX_SAFE_INTEGER;
  return Date.UTC(y, mo - 1, d, h, mi);
}

/** 条目正文的比较键：剥掉 "- [时间] 类别｜" 前缀后，空白/标点/全半角归一化（区分实质内容用）。 */
function entryBodyKey(entryText) {
  let t = String(entryText || '');
  const m = ENTRY_LINE_RE.exec(t.trim());
  if (m) t = m[2];
  t = t.replace(/^[^｜|]*[｜|]\s*/, ''); // 剥一次类别前缀（类别本体不是内容）
  return t
    .replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0)) // 全角→半角
    .replace(/\s+/g, '')
    .replace(/[，。、；：！？,.;:!?…"'“”‘’（）()【】\[\]{}<>《》「」\-—_~·|/\\]/g, '')
    .toLowerCase();
}

/**
 * 读一份冲突前的档案文本，做结构预检：
 *  - entries: 全部条目行（含行内位置），按行号升序；
 *  - structuralAfterEntry: 条目行后面跟着结构行（注释/标题/索引标记）→ 穿插版式，
 *    排序去重都可能拆散"条目+紧跟的从属说明"，判不准；
 *  - headChanged: 头部（第一个条目行之前）除空行外还有内容且这侧改过它 → 判不准。
 * 任何一项越界都返回 { ok:false, reason }，由调用方决定停手。
 */
function parseEntryDoc(text, side) {
  const lines = text.split('\n');
  const entries = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = ENTRY_LINE_RE.exec(line.trim());
    if (m) entries.push({ lineNo: i, raw: line, stamp: m[1], body: m[2] });
  }
  if (entries.length === 0) return { ok: false, reason: '没有任何 "- [时间] …" 条目行' };
  // 条目行之后是否跟着结构行（说明/标题/引用）：有 → 穿插版式，判不准。
  // 结构行口径与记忆库健康度对齐：# 标题、> 引用、<!-- … --> 注释、索引段标记、分隔线。
  const structuralAfter = /^\s*(#{1,6}(?:\s|$)|>(?:\s|$)|<!--|<!-- .*-->\s*$|(?:-{3,}|\*{3,}|_{3,})\s*$)/;
  const firstEntry = entries[0].lineNo;
  for (let i = entries[entries.length - 1].lineNo + 1; i < lines.length; i++) {
    if (structuralAfter.test(lines[i])) return { ok: false, reason: `条目行后面跟着结构行（第 ${i + 1} 行），可能是"条目+从属说明"的穿插版式` };
  }
  // 头部：第一个条目行之前的非空行数。
  let headLines = 0;
  for (let i = 0; i < firstEntry; i++) if (lines[i].trim().length > 0) headLines += 1;
  return { ok: true, lines, entries, headLines, side };
}

/**
 * 尝试机械合并一个冲突文件。
 * @param {{path:string, base:Buffer|null, ours:Buffer|null, theirs:Buffer|null}} blob
 * @returns {{ok:true, content:string, merged:number, dedup:number, stats:Array}
 *          |{ok:false, reason:string}}
 */
function tryMergeConflictFile(blob) {
  const rel = blob.path;
  // 守卫一：只吃条目档案。rules/index 是成段文与目录、.gitignore 是配置、docs/shared/ 是文档。
  const headFiles = new Set(WHITELIST_FILES);
  if (headFiles.has(rel) && rel !== 'memory.md') {
    return { ok: false, reason: `${rel} 不是条目档案（规则/索引/配置，成段重写为主），不机械合并` };
  }
  if (rel.startsWith(WHITELIST_PREFIX_DOCS)) {
    return { ok: false, reason: `${rel} 在 docs/shared/ 下（经验文档，成段文），不机械合并` };
  }
  const isCore = rel === 'memory.md';
  const isCategorized = rel.startsWith(WHITELIST_PREFIX) && rel.endsWith('.md');
  if (!isCore && !isCategorized) {
    return { ok: false, reason: `${rel} 不在条目档案范围（memories/**.md / memory.md）内` };
  }
  if (!blob.base || !blob.ours || !blob.theirs) {
    return { ok: false, reason: `${rel} 缺三方版本之一（新增/删除型冲突判不准），不机械合并` };
  }
  if (blob.base.length > MERGE_SCAN_MAX_BYTES || blob.ours.length > MERGE_SCAN_MAX_BYTES || blob.theirs.length > MERGE_SCAN_MAX_BYTES) {
    return { ok: false, reason: `${rel} 超过 4MB，不机械合并` };
  }

  const baseText = blob.base.toString('utf8');
  const oursText = blob.ours.toString('utf8');
  const theirsText = blob.theirs.toString('utf8');

  const b = parseEntryDoc(baseText, 'base');
  if (!b.ok) return { ok: false, reason: `${rel} 的共同祖先版无法按条目解析：${b.reason}` };
  const o = parseEntryDoc(oursText, 'ours');
  if (!o.ok) return { ok: false, reason: `${rel} 的本地版无法按条目解析：${o.reason}` };
  const t = parseEntryDoc(theirsText, 'theirs');
  if (!t.ok) return { ok: false, reason: `${rel} 的远端版无法按条目解析：${t.reason}` };

  // 守卫二：条目后夹结构行 → 判不准（排序会拆散条目与从属说明）。
  // 靠后的空行不算；结构行口径在 parseEntryDoc 里判。
  // 守卫三：头部双方都改过（头部是说明块/注入指纹高发区，机械拼头=裁决）→ 判不准。
  // 单侧改头（另一侧原样）按"追加不动头"处理：沿用没动那侧的头。
  const oursHead = oursText.slice(0, oursText.indexOf(o.lines[o.entries[0].lineNo]));
  const theirsHead = theirsText.slice(0, theirsText.indexOf(t.lines[t.entries[0].lineNo]));
  const baseHead = baseText.slice(0, baseText.indexOf(b.lines[b.entries[0].lineNo]));
  const headChanged = (side) => side !== baseHead;
  if (headChanged(oursHead) && headChanged(theirsHead) && oursHead !== theirsHead) {
    return { ok: false, reason: `${rel} 双方都改了头部（第一个条目行之前的说明块），无法机械裁决` };
  }

  // —— 条目集合运算（按 entryBodyKey 归一化；时间戳不参与去重键——同一事件补记时间不同也算重复）——
  const keyOf = (e) => entryBodyKey(e.body);
  const baseKeys = new Set(b.entries.map(keyOf));
  const pickLonger = (a, e) => {
    if (!a) return { entry: e, from: 'theirs' };
    // 信息量大 = 条目正文字节多；同长保留本地（ours）版
    if (Buffer.byteLength(e.body, 'utf8') > Buffer.byteLength(a.entry.body, 'utf8')) return { entry: e, from: 'theirs' };
    return a;
  };
  const oursMap = new Map(); // key -> {entry, from}
  for (const e of o.entries) {
    const k = keyOf(e);
    if (!oursMap.has(k)) oursMap.set(k, { entry: e, from: 'ours' });
    else oursMap.set(k, pickLonger(oursMap.get(k), e));
  }
  let dedupCount = 0;
  for (const e of t.entries) {
    const k = keyOf(e);
    const prev = oursMap.get(k);
    if (prev) {
      const better = pickLonger(prev, e);
      if (better !== prev) oursMap.set(k, better);
      dedupCount += 1; // 双方都有 = 本轮收敛掉的重复（含 pickLonger 择优）
      continue;
    }
    if (baseKeys.has(k)) {
      // 祖先里有、本地删了、远端还在 → 本地动过这条，不是"远端新增"，按只加不删不复活
      continue;
    }
    oursMap.set(k, { entry: e, from: 'theirs' }); // ① 只加不删：远端新条目全收
  }

  // 本地纯删、远端没动：正常条目运算结果自然体现（本地没有的不会复活）
  const stats = [];
  // —— ② 按时间戳排序（稳定：无时间戳的排最后，同时间戳保持插入序）——
  const mergedEntries = [...oursMap.values()].sort((x, y) => {
    const dx = entryStampKey(x.entry.stamp);
    const dy = entryStampKey(y.entry.stamp);
    return dx === dy ? 0 : dx - dy;
  });

  // —— 写回：沿用没动那侧的头（说明块/空行），条目按序重排，尾部一个换行 ——
  const keptHead = headChanged(oursHead) ? theirsHead : oursHead;
  const out = `${keptHead}${mergedEntries.map((e) => e.entry.raw).join('\n')}\n`;
  const content = out;
  const added = mergedEntries.filter((e) => e.from === 'theirs').length;
  stats.push(`${rel}: 本地 ${o.entries.length} 条 + 远端新增 ${added} 条 → 合并 ${mergedEntries.length} 条（去重收敛 ${dedupCount} 处）`);
  return { ok: true, content, merged: mergedEntries.length, dedup: dedupCount, stats };
}

/** 冲突块产物过敏感扫描（与主流程同一套模式）；命中返回 {ok:false, hits}。 */
function scanMergedContent(rel, content) {
  const hits = [];
  scanText(String(content), rel, hits);
  return { ok: hits.length === 0, hits };
}

/**
 * 条目自动合并编排：把 merge-tree 预演的冲突清单逐文件机械合并。
 * 全部成功 → 拉起真合并（--no-commit）、写回全部产物、git add、返回 true（调用方继续 commit+push）；
 * 任何一处判不准/扫描命中 → 返回 false 并填 result.conflict（一个字节都不动）。
 * @param {string} name 远端名（报错文案用）
 * @param {string} tip 已 fetch 到本地的远端 tip commit
 * @param {string[]} conflictPaths merge-tree 报的冲突文件清单
 */
function autoMergeEntryConflicts(name, tip, conflictPaths) {
  const merged = [];
  for (const rel of conflictPaths) {
    const cat = gitRawBuffer(['cat-file', 'blob', `${tip}:${rel}`]);
    const ours = gitRawBuffer(['cat-file', 'blob', `HEAD:${rel}`]);
    const bb = git(['merge-base', 'HEAD', tip]);
    if (bb.code !== 0) return { ok: false, reason: `merge-base 失败：${gitErr(bb)}` };
    const baseObj = gitRawBuffer(['cat-file', 'blob', `${bb.stdout.trim()}:${rel}`]);
    if (cat.code !== 0 || ours.code !== 0) {
      return { ok: false, reason: `${rel} 三方版本取不全（远端或本地侧缺失），不机械合并` };
    }
    const blob = {
      path: rel,
      base: baseObj.code === 0 ? baseObj.stdout : null,
      ours: ours.stdout,
      theirs: cat.stdout,
    };
    const attempt = tryMergeConflictFile(blob);
    if (!attempt.ok) return { ok: false, reason: attempt.reason };
    const scan = scanMergedContent(rel, attempt.content);
    if (!scan.ok) return { ok: false, reason: `${rel} 合并产物过敏感扫描命中 ${scan.hits.length} 处（自动合并放弃，按纪律停手）` };
    merged.push({ path: rel, content: attempt.content, stats: attempt.stats });
  }
  return { ok: true, merged };
}

// ---------- 推前整合（--pull-first，默认开启）----------
// 纪律（2026-11-25 定稿）：只允许"干净合并"——
//   远端领先（本地落后）→ 不合并，push 自然快进；
//   本地领先 → 不合并，直接 push；
//   真分叉 → 先 merge-tree 预演，无冲突才 git merge 自动合并（合并信息 "整合远端记忆 …"）；
//   有内容冲突 → 立即退出（stage=integrate-conflict）报告冲突详情，
//   绝不自行裁决、绝不静默覆盖、绝不 force push。
// 凭证一次性 URL 内嵌；fetch 用临时引用 TMP_REF 做落点——不写 FETCH_HEAD，
// 避免把带凭证的 URL 落进 .git/FETCH_HEAD；临时引用用完即删。
function integrateRemote() {
  // 只在当前分支就是 master 时整合（push 推的也是 master，避免合错分支）
  const br = git(['symbolic-ref', '--short', 'HEAD']);
  const curBr = br.code === 0 ? br.stdout.trim() : null;
  if (curBr !== 'master') {
    warnings.push(`整合：当前分支 ${curBr || '（分离头指针）'} 不是 master，跳过推前整合`);
    return;
  }

  // 远端名单现查（不写死 origin/gitee——沙盘/特殊配置只有 origin 时也能跑完整流程）；
  // 顺序 origin 优先（与 push 的远端顺序一致）。
  const rm0 = git(['remote']);
  if (rm0.code !== 0) return fail('integrate-remote', rm0);
  const remoteNames = rm0.stdout.split('\n').map((s) => s.trim()).filter(Boolean)
    .sort((a, b) => (a === 'origin' ? -1 : b === 'origin' ? 1 : a.localeCompare(b)));
  for (const name of remoteNames) {
    let url = null;
    const gu = git(['remote', 'get-url', name]);
    if (gu.code === 0) url = gu.stdout.trim();
    else warnings.push(`整合：取不到 ${name} 的 remote URL，按远端名直连`);

    const cred = credFor(`${name} ${url || ''}`);
    const token = cred ? (resolveCredentials()[cred.keyName] || {}).value : null;
    if (cred && !token) warnings.push(`整合：未找到 ${cred.keyName}，按原 remote 名现查 ${name}`);

    const targets = [];
    if (cred && token && url && /^https?:\/\//i.test(url)) {
      for (const u of cred.users) targets.push({ user: u, target: withAuthUrl(url, u, token) });
    }
    targets.push({ user: null, target: name });

    // 1) ls-remote 现查远端 master tip（不依赖本机跟踪引用的时效）
    let tip = null;
    let usedTarget = null;
    for (let ai = 0; ai < targets.length; ai++) {
      const at = targets[ai];
      const lr = git(['ls-remote', at.target, 'master']);
      if (lr.code === 0) {
        const line = lr.stdout.split('\n').map((s) => s.trim())
          .find((l) => /refs\/heads\/master$/.test(l));
        usedTarget = at.target;
        tip = line ? line.split(/\s+/)[0] : null; // null = 远端还没有 master，交给 push 建分支
        break;
      }
      if (ai === targets.length - 1) return fail('integrate-ls-remote', lr);
    }
    result.remoteTips[name] = tip;
    if (!tip) {
      warnings.push(`整合：${name} 没有查询到 master tip（空远端？），跳过整合直接 push`);
      continue;
    }

    // 2) 与本地 HEAD 比分叉方向，能不合并就不合并
    const head = git(['rev-parse', 'HEAD']);
    if (head.code !== 0) return fail('integrate-rev-parse', head);
    const localHead = head.stdout.trim();
    if (tip === localHead) {
      warnings.push(`整合：${name} 与本地 HEAD 一致，无需整合`);
      continue;
    }
    // 3) 先取回远端对象到临时引用（merge-base 与分叉比较都要求 tip 对象在本地；
    //    远端新提交可能从未被本地 fetch 过——2026-11-26 修复：此前"远端领先"场景
    //    未 fetch 就 merge-base，直接报 Not a valid commit name。
    //    不用 FETCH_HEAD，防带凭证 URL 落盘；临时引用用完即删，对象留对象库）
    git(['update-ref', '-d', TMP_REF]); // 清掉上次可能残留的临时引用（失败忽略）
    const ff = git(['fetch', '--no-write-fetch-head', '--no-tags', usedTarget,
      `+refs/heads/master:${TMP_REF}`]);
    if (ff.code !== 0) return fail('integrate-fetch', ff);
    const fr = git(['rev-parse', '--verify', `${TMP_REF}^{commit}`]);
    if (fr.code !== 0) return fail('integrate-fetch-revparse', fr);
    tip = fr.stdout.trim();
    if (git(['update-ref', '-d', TMP_REF]).code !== 0) {
      warnings.push(`整合：临时引用 ${TMP_REF} 删除失败（不影响本次同步）`);
    }

    // 4) 取回后比分叉方向（现查与取回之间远端可能又变了）
    const mb2 = git(['merge-base', localHead, tip]);
    if (mb2.code !== 0) return fail('integrate-merge-base', mb2);
    if (mb2.stdout.trim() === localHead) {
      // 远端领先本地：把本地 master 快进到远端 tip——这就是"拉取"方向。
      // git 自身会拒绝会覆盖未提交改动的合并，无需额外保护
      const fg = git(['merge', '--ff-only', tip]);
      if (fg.code !== 0) return fail('integrate-ff', fg);
      const nh = git(['rev-parse', 'HEAD']);
      result.integrated.push({
        remote: name,
        ffToTip: tip.slice(0, 10),
        mergeCommit: nh.code === 0 ? nh.stdout.trim() : null,
      });
      result.committed = true; // 本地 master 前进了（快进），push 只需对齐其余远端
      warnings.push(`整合：${name} 领先本地，已将本地 master 快进到远端 ${tip.slice(0, 10)}（拉取）`);
      continue;
    }
    if (mb2.stdout.trim() === tip) {
      warnings.push(`整合：${name} 已包含本地历史（本地领先），无需合并直接 push`);
      continue;
    }

    // 4) 干净合并预检：merge-tree 纯管道预演，不碰工作区/索引/引用
    const mt = git(['merge-tree', '--write-tree', localHead, tip]);
    // merge-tree --write-tree 输出（git 2.43 实测）：第 1 行 tree oid；
    // 之后是冲突文件条目行 "<mode> <oid> <stage>\t<path>"（stage 1/2/3 = base/ours/theirs）；
    // 空行之后才是 Informational 消息（Auto-merging/CONFLICT…）。
    // 撞冲突时退出码 1，但 tree oid 与 stage 行照样输出——按行格式解析，不按退出码猜。
    const mtRaw = mt.stdout.split('\n');
    const conflictEntries = [];
    if (/^[0-9a-f]{40}$/.test((mtRaw[0] || '').trim())) {
      for (let i = 1; i < mtRaw.length; i++) {
        const m = /^\d+ ([0-9a-f]{40}) ([123])\t(.+)$/.exec(mtRaw[i]);
        if (!m) break; // 空行 / 信息段开始
        let entry = conflictEntries.find((e) => e.path === m[3]);
        if (!entry) { entry = { path: m[3], stages: {} }; conflictEntries.push(entry); }
        entry.stages[m[2]] = m[1];
      }
    }
    const conflictFiles = conflictEntries.map((e) => e.path).filter((p) => isWhitelisted(p));
    const outsideConflicts = conflictEntries.map((e) => e.path).filter((p) => !isWhitelisted(p));

    // 前置校验一：全部冲突文件都在白名单内（白名单外文件合并不了也不能自动收尾）。
    let autoAllowed = opt.conflictAuto && conflictEntries.length > 0 && outsideConflicts.length === 0;
    if (outsideConflicts.length > 0) {
      warnings.push(`整合：白名单外冲突文件 ${outsideConflicts.join('、')} 不做机械合并，${name} 冲突自动合并跳过`);
    }
    // 前置校验二：工作区对记忆白名单无未提交改动（untracked 的白名单外文件如 tools/ 不拦）。
    if (autoAllowed) {
      const dirty = git(['status', '--porcelain', '-z']);
      if (dirty.code !== 0) {
        warnings.push(`整合：git status 失败，${name} 冲突自动合并跳过`);
        autoAllowed = false;
      } else {
        const dirtyRelevant = parseStatusZ(dirty.stdout).some((e) =>
          isWhitelisted(e.path) || e.x === 'U' || e.y === 'U');
        if (dirtyRelevant) {
          warnings.push(`整合：工作区有白名单内未提交改动，${name} 冲突自动合并跳过`);
          autoAllowed = false;
        }
      }
    }
      if (autoAllowed) {
        const plan = autoMergeEntryConflicts(name, tip, conflictFiles);
        if (plan.ok) {
          // 拉起真合并（--no-commit）：撞内容冲突时退出码 1 是预期结果（冲突待解决），
          // 成功判据 = MERGE_HEAD 已立起（合并状态挂起、远端 parent 摆好）。
          const mg = git(['-c', 'rerere.enabled=false', 'merge', '--no-commit', '--no-ff', tip]);
          const mh0 = git(['rev-parse', '--verify', '-q', 'MERGE_HEAD']);
          if (mh0.code !== 0) {
            git(['merge', '--abort']); // 尽力清场（没有进行中的合并会失败，忽略）
            return fail('integrate-merge-no-commit', mg);
          }
          let writeAbort = null;
          for (const item of plan.merged) {
            try {
              writeFileSync(path.join(ROOT, item.path), item.content, 'utf8');
            } catch (err) {
              writeAbort = `integrate-conflict-write: ${item.path} 合并产物写回失败：${err && err.message}`;
              break;
            }
          }
          const add = writeAbort === null ? git(['add', '--', ...plan.merged.map((m) => m.path)]) : { code: 1, stderr: '', stdout: '', spawnError: null };
          if (writeAbort === null && add.code !== 0) {
            writeAbort = `integrate-conflict-add: 合并产物 git add 失败：${gitErr(add)}`;
          }
          let cm = { code: 0, stdout: '', stderr: '', spawnError: null };
          if (writeAbort === null) {
            cm = git(['commit', '-m', `${CONFLICT_MSG_PREFIX}${timeStamp()} ${tip.slice(0, 10)} (${name})`]);
            if (cm.code !== 0) writeAbort = `integrate-conflict-commit: 合并产物 commit 失败：${gitErr(cm)}`;
          }
          if (writeAbort !== null) {
            git(['merge', '--abort']); // 尽力清场：回退到合并前，工作区回到本地原状
            result.ok = false;
            result.stage = writeAbort.split(':')[0];
            result.error = writeAbort.split(':').slice(1).join(':').trim() + '（已 merge --abort 清场，未推送）';
            return emit();
          }
          const mh = git(['rev-parse', 'HEAD']);
          result.integrated.push({
            remote: name,
            mergedTip: tip.slice(0, 10),
            mergeCommit: mh.code === 0 ? mh.stdout.trim() : null,
            conflictAutoMerged: true,
            stats: plan.merged.flatMap((m) => m.stats),
          });
          result.committed = true;
          warnings.push(`整合：${name} 远端 ${tip.slice(0, 10)} 与本地冲突，已按"只加不删/时间戳排序/去重"自动合并 ${plan.merged.length} 个条目档案并继续同步`);
          continue;
        }
        // plan.ok === false：如实证伪（某文件判不准 / 扫描命中）→ 记录后走老路径停手
        result.conflictAutoAttempt = { remote: name, files: conflictFiles, reason: plan.reason };
      }
      if (conflictEntries.length > 0) {
        result.ok = false;
        result.stage = 'integrate-conflict';
        result.error = `与 ${name} 远端 tip ${tip.slice(0, 10)} 存在内容冲突（merge-tree 预演未过）：` +
          '按纪律停下等裁决，未做任何合并与推送';
        result.conflict = {
          remote: name,
          remoteTip: tip,
          localHead,
          mergeBase: mb2.stdout.trim(),
          detail: mtRaw.map((l) => sanitize(l)).slice(0, 20),
        };
        return emit();
      }

    // 5) 无冲突 → 自动合并（固定合并信息；禁 rerere 防半自动裁决）
    const mg = git(['-c', 'rerere.enabled=false', 'merge', '--no-edit',
      '-m', `${INTEGRATE_MSG_PREFIX}${timeStamp()} ${tip.slice(0, 10)} (${name})`, tip]);
    if (mg.code !== 0) {
      git(['merge', '--abort']); // 尽力清场（若没有进行中的合并会失败，忽略）
      return fail('integrate-merge', mg);
    }
    const mh = git(['rev-parse', 'HEAD']);
    result.integrated.push({
      remote: name,
      mergedTip: tip.slice(0, 10),
      mergeCommit: mh.code === 0 ? mh.stdout.trim() : null,
    });
    result.committed = true; // 合并提交同样算"本地已有新提交"
    warnings.push(`整合：已干净合并 ${name} 远端 ${tip.slice(0, 10)}（无冲突自动合并）`);
  }
}

// ---------- --check-only 只读检查模式（2026-11-28 新增）----------
// 用途：「检查本地与远端是否一致、有无新提交」这类只读比对，此前没有现成模式——
// 走完整 pull 会动本地，手工拼临时引用 fetch 又是纪律外操作。本模式补上：
//   - 只读红线：绝不改工作区、不 add/commit/merge/push、不动 remote 配置、
//     凭证只进内存（GIT_ENV 已强制 credential.helper 置空，URL 内嵌一次性用）。
//   - 退出码：0=已最新无差异；1=有差异；2=命令错误。
//   - 比对策略：优先纯 ls-remote 现查 tip 与本地 HEAD 直接比（最常见场景零 fetch）；
//     仅当 tip≠HEAD、需要 ahead/behind 计数、且 tip 对象本地缺失（cat-file 探测）
//     时，才照推前整合的既有做法 fetch 到临时引用 refs/mem-sync-tmp（--no-write-fetch-head
//     防带凭证 URL 落盘，用完即删；对象留对象库不算改工作区）。
function checkOnlyMode() {
  result.checkOnly = true;
  result.stage = 'check-only';

  // 本地 HEAD 与当前分支
  const head = git(['rev-parse', 'HEAD']);
  if (head.code !== 0) return fail('check-only-rev-parse', head);
  const localHead = head.stdout.trim();
  result.localHead = localHead;

  const br = git(['symbolic-ref', '--short', 'HEAD']);
  const curBr = br.code === 0 ? br.stdout.trim() : null;
  result.branch = curBr; // 分离头指针为 null

  // 各远端：remote 名单现查，逐个 ls-remote（凭证内嵌，credential.helper 已置空）
  const rm = git(['remote']);
  if (rm.code !== 0) return fail('check-only-git-remote', rm);
  const remoteNames = rm.stdout.split('\n').map((s) => s.trim()).filter(Boolean);

  const remoteErrors = [];
  let differs = false; // 有差异即置位（tip≠HEAD 或 ahead/behind>0）
  for (const name of remoteNames) {
    const entry = { name, url: null, remoteTip: null, ahead: null, behind: null, upToDate: null, fetched: false, error: null };

    let url = null;
    const gu = git(['remote', 'get-url', name]);
    if (gu.code === 0) url = gu.stdout.trim();
    else warnings.push(`check-only：取不到 ${name} 的 remote URL`);
    entry.url = url;

    const cred = credFor(`${name} ${url || ''}`);
    const token = cred ? (resolveCredentials()[cred.keyName] || {}).value : null;
    if (cred && !token) warnings.push(`check-only：未找到 ${cred.keyName}，按原 remote 名现查 ${name}`);

    const targets = [];
    if (cred && token && url && /^https?:\/\//i.test(url)) {
      for (const u of cred.users) targets.push({ user: u, target: withAuthUrl(url, u, token) });
    }
    targets.push({ user: null, target: name });

    // ls-remote 现查远端 master tip（用户名序列与推前整合一致：gitcode 可换 oauth2 再试一次）
    let tip = null;
    let usedTarget = null;
    for (let ai = 0; ai < targets.length; ai++) {
      const at = targets[ai];
      const lr = git(['ls-remote', at.target, 'master']);
      if (lr.code === 0) {
        const line = lr.stdout.split('\n').map((s) => s.trim())
          .find((l) => /refs\/heads\/master$/.test(l));
        usedTarget = at.target;
        tip = line ? line.split(/\s+/)[0] : null; // null = 远端还没有 master（空远端）
        break;
      }
      entry.error = gitErr(lr);
      const authErr = /auth|401|403|credential|username|password|forbidden|unauthorized|permission/i.test(entry.error);
      const next = targets[ai + 1];
      if (!(next && next.user && authErr)) break;
      warnings.push(`check-only：${name} ls-remote 认证失败，换用户名 ${next.user} 再试一次`);
    }

    if (tip === null && !entry.error) {
      // 空远端：没有 master 分支可比，如实记录
      entry.error = '远端没有 master 分支（空远端）';
    }
    entry.remoteTip = tip;

    if (tip && !entry.error) {
      if (tip === localHead) {
        entry.upToDate = true; // tip 与 HEAD 一致：纯 ls-remote 即定案，ahead/behind 均 0
        entry.ahead = 0;
        entry.behind = 0;
      } else {
        differs = true;
        entry.upToDate = false;
        // 要算 ahead/behind 就得让 tip 对象在本地；本地已有则免 fetch
        const have = git(['cat-file', '-e', `${tip}^{commit}`]);
        if (have.code !== 0) {
          // 本地缺对象：照推前整合做法 fetch 到临时引用（用完即删，不写 FETCH_HEAD）
          if (!curBr) warnings.push(`check-only：${name} 当前为分离头指针，跳过 fetch 比对（不做计数）`);
          else {
            git(['update-ref', '-d', TMP_REF]); // 清掉可能残留的临时引用（失败忽略）
            const ff = git(['fetch', '--no-write-fetch-head', '--no-tags', usedTarget,
              `+refs/heads/master:${TMP_REF}`]);
            if (ff.code === 0) {
              const fr = git(['rev-parse', '--verify', `${TMP_REF}^{commit}`]);
              if (fr.code === 0) {
                tip = fr.stdout.trim();
                entry.remoteTip = tip;
                entry.fetched = true;
              } else {
                entry.error = `check-only：临时引用 rev-parse 失败: ${gitErr(fr)}`;
              }
            } else {
              entry.error = `check-only：fetch 远端对象失败: ${gitErr(ff)}`;
            }
            // 用完即删（临时引用残留只会误导演示对象，删失败仅提示不阻断只读结论）
            if (git(['update-ref', '-d', TMP_REF]).code !== 0) {
              warnings.push(`check-only：临时引用 ${TMP_REF} 删除失败（不影响本次检查）`);
            }
          }
        }
        // tip 对象已在本地 → rev-list 双向计数（左=本地独有 ahead，右=远端独有 behind）
        if (!entry.error && curBr) {
          const rv = git(['rev-list', '--left-right', '--count', `${localHead}...${tip}`]);
          if (rv.code === 0) {
            const parts = rv.stdout.trim().split(/\s+/);
            if (parts.length === 2) {
              entry.ahead = parseInt(parts[0], 10) || 0;
              entry.behind = parseInt(parts[1], 10) || 0;
            } else {
              entry.error = `check-only：rev-list 输出格式异常: ${gitErr(rv)}`;
            }
          } else {
            entry.error = `check-only：rev-list 计数失败: ${gitErr(rv)}`;
          }
        }
      }
    }

    if (entry.error) remoteErrors.push(`${name}: ${entry.error}`);
    result.remotes.push(entry);
  }

  // 汇总结论（ok=检查动作本身是否成功：有差异不算失败，命令错误才算）
  result.credentials = credReport();
  result.checkOnlySummary = { localHead: localHead.slice(0, 10), remotes: remoteNames.length, differs, errors: remoteErrors.length };
  result.checkOnlyConclusion = remoteErrors.length > 0 ? '检查未完成（有错误）'
    : differs ? '有差异（本地或远端有新提交，可先跑 dry-run 再同步）'
      : '已最新（本地 HEAD 与各远端 master tip 一致）';
  result.error = remoteErrors.length > 0 ? remoteErrors.join(' | ') : undefined;
  result.ok = remoteErrors.length === 0;
  // 退出码：2=命令错误；1=有差异；0=已最新
  const code = remoteErrors.length > 0 ? 2 : (differs ? 1 : 0);
  console.log(JSON.stringify(result, null, 2));
  process.exit(code);
}

function mainFlow() {
  // ---- 第 0 步：--check-only 只读检查模式（不进主同步流程，绝不写任何东西）----
  if (opt.checkOnly) {
    if (opt.message) warnings.push('--check-only 为只读模式，--message 已忽略');
    if (opt.allowSensitive) warnings.push('--check-only 为只读模式，--allow-sensitive 已忽略（本模式不提交不扫描）');
    if (!opt.pullFirst) warnings.push('--check-only 为只读模式，--no-pull-first 已忽略（本模式不整合）');
    return checkOnlyMode();
  }

  // ---- 第 1 步：git status 列改动，白名单过滤 ----
  const st = git(['-c', 'core.quotepath=false', 'status', '--porcelain', '-z']);
  if (st.code !== 0) return fail('git-status', st);

  const entries = parseStatusZ(st.stdout);
  const whitelist = [];
  for (const e of entries) {
    if (isWhitelisted(e.path)) whitelist.push(e);
    else warnings.push(`白名单外改动不处理: ${e.path} [${e.x}${e.y}]`);
  }
  result.files = whitelist.map((e) => ({
    path: e.orig ? `${e.orig} -> ${e.path}` : e.path,
    status: `${e.x}${e.y}`,
  }));

  // ---- 第 2 步：敏感扫描（白名单内将提交的内容） ----
  const hits = [];
  const scannedFiles = [];
  for (const e of whitelist) {
    if (hits.length >= MAX_HITS) break;
    if (e.x === '?' && e.y === '?') {
      // 未跟踪：单文件读全文（目录则展开其下未跟踪文件），限 4MB
      const ls = git(['ls-files', '-o', '--exclude-standard', '-z', '--', e.path]);
      if (ls.code !== 0) return fail('git-ls-files', ls);
      for (const f of ls.stdout.split('\0').filter(Boolean)) {
        if (hits.length >= MAX_HITS) break;
        try {
          const abs = path.join(ROOT, f);
          const size = statSync(abs).size;
          const cap = Math.min(size, SCAN_BYTES_CAP);
          const buf = Buffer.alloc(cap);
          const fd = openSync(abs, 'r');
          try { readSync(fd, buf, 0, cap, 0); } finally { closeSync(fd); }
          if (size > SCAN_BYTES_CAP) warnings.push(`大文件只扫描前 4MB: ${f}`);
          scanText(buf.toString('utf8'), f, hits);
          scannedFiles.push(f);
        } catch (err) {
          warnings.push(`跳过无法读取的待扫描文件: ${f} (${err && err.message})`);
        }
      }
    } else {
      // 已跟踪改动：diff HEAD（含已暂存+未暂存，删除文件也覆盖）
      const d = git(['diff', 'HEAD', '--', e.path]);
      if (d.code !== 0) return fail('git-diff', d);
      scanText(d.stdout, e.path, hits);
      scannedFiles.push(e.path);
    }
  }
  result.scan = {
    patterns: SENSITIVE_PATTERNS.map((p) => p.name),
    filesScanned: scannedFiles.length,
    hitCount: hits.length,
    hitsTruncated: hits.length >= MAX_HITS,
    hits,
  };

  // 命中处理：真跑才阻断（--allow-sensitive 放行）；dry-run 只标记
  if (hits.length > 0 && !opt.dryRun) {
    if (!opt.allowSensitive) {
      result.ok = false;
      result.stage = 'sensitive-scan';
      return emit();
    }
    warnings.push(`--allow-sensitive：跳过 ${hits.length} 条敏感命中的阻断（命中明细仍在 scan.hits）`);
  }

  // ---- dry-run：只执行第 1、2 步，输出报告即停 ----
  if (opt.dryRun) {
    const rm = git(['remote']);
    if (rm.code === 0) {
      result.plannedRemotes = rm.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
    } else {
      result.plannedRemotes = [];
      warnings.push(`git remote 查询失败: ${gitErr(rm)}`);
    }
    result.ok = true;
    result.stage = 'dry-run';
    result.wouldCommit = whitelist.length > 0;
    result.commitMessage = opt.message || `记忆同步 ${timeStamp()}`;
    result.credentials = credReport();
    return emit();
  }

  // ---- 第 3 步：add 白名单文件 + commit ----
  const commitMessage = opt.message || `记忆同步 ${timeStamp()}`;
  result.commitMessage = commitMessage;
  if (whitelist.length > 0) {
    const add = git(['add', '--', ...whitelist.map((e) => e.path)]);
    if (add.code !== 0) return fail('git-add', add);
    const cm = git(['commit', '-m', commitMessage]);
    if (cm.code === 0) {
      result.committed = true;
    } else if (/nothing to commit|nothing added/i.test(cm.stdout + cm.stderr)) {
      warnings.push('白名单内没有实际差异，跳过 commit');
    } else {
      return fail('git-commit', cm);
    }
  }

  // ---- 第 4 步：推前整合（--pull-first 默认开启；--no-pull-first 跳过）----
  if (opt.pullFirst) integrateRemote();

  const head = git(['rev-parse', 'HEAD']);
  result.commitHash = head.code === 0 ? head.stdout.trim() : null;

  // ---- 第 5 步：现查远端，逐个 push master（凭证一次性 URL 内嵌） ----
  const rm = git(['remote']);
  if (rm.code !== 0) return fail('git-remote', rm);
  const remoteNames = rm.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
  if (remoteNames.length === 0) warnings.push('没有配置 git remote，跳过 push 与验证');

  const remoteErrors = [];
  for (const name of remoteNames) {
    const entry = { name, url: null, pushed: false, verified: false, remoteHash: null };

    let url = null;
    const gu = git(['remote', 'get-url', '--push', name]);
    if (gu.code === 0) url = gu.stdout.trim();
    else {
      const gu2 = git(['remote', 'get-url', name]);
      if (gu2.code === 0) url = gu2.stdout.trim();
    }
    entry.url = url;

    const cred = credFor(`${name} ${url || ''}`);
    const token = cred ? (resolveCredentials()[cred.keyName] || {}).value : null;
    if (cred && !token) {
      warnings.push(`未找到 ${cred.keyName}（env/keys.env/profile.d/bashrc 均无），按原 remote URL 直接推送`);
    }

    // 尝试序列：有凭证且是 http(s) → 按用户名序列构造一次性 URL；否则按 remote 原名直推
    const attempts = [];
    if (cred && token && url && /^https?:\/\//i.test(url)) {
      for (const u of cred.users) attempts.push({ user: u, target: withAuthUrl(url, u, token) });
    } else {
      attempts.push({ user: null, target: name });
    }

    let usedTarget = null;
    for (let ai = 0; ai < attempts.length; ai++) {
      const at = attempts[ai];
      const p = git(['push', at.target, 'master']);
      if (p.code === 0) {
        entry.pushed = true;
        usedTarget = at.target;
        if (at.user) entry.authUser = at.user;
        break;
      }
      entry.error = gitErr(p);
      const authErr = /auth|401|403|credential|username|password|forbidden|unauthorized|permission/i.test(entry.error);
      const next = attempts[ai + 1];
      // 仅当存在"换用户名"的后续尝试且本次是认证类错误时才再试一次；否则不重试
      if (!(next && next.user && authErr)) break;
      warnings.push(`${name}: 推送认证失败，换用户名 ${next.user} 再试一次`);
    }

    // ---- 第 6 步：验证（与本地 HEAD 比对） ----
    if (entry.pushed) {
      const lr = git(['ls-remote', usedTarget, 'master']);
      if (lr.code === 0) {
        const line = lr.stdout.split('\n').map((s) => s.trim())
          .find((l) => /refs\/heads\/master$/.test(l));
        if (line) {
          entry.remoteHash = line.split(/\s+/)[0] || null;
          entry.verified = !!entry.remoteHash && entry.remoteHash === result.commitHash;
          if (!entry.verified) {
            entry.error = `远端 hash 与本地 HEAD 不一致: remote=${entry.remoteHash} local=${result.commitHash}`;
          }
        } else {
          entry.error = '远端没有 master 分支（ls-remote 无匹配）';
        }
      } else {
        entry.error = gitErr(lr);
      }
    }

    if (!entry.pushed || !entry.verified) {
      remoteErrors.push(`${name}: ${entry.error || '未知原因'}`);
    }
    result.remotes.push(entry);
  }

  // ---- 第 7 步：汇总 ----
  result.credentials = credReport();
  if (remoteErrors.length > 0) result.error = remoteErrors.join(' | ');
  result.ok = remoteNames.length > 0 ? remoteErrors.length === 0 : true;
  return emit();
}

try {
  mainFlow();
} catch (err) {
  result.ok = false;
  result.stage = result.stage || 'unexpected';
  result.error = sanitize(err && err.stack ? String(err.stack) : String(err)) || '未知异常';
  emit();
}
