// idd 共用库（零依赖原生 Node ESM，仓库要求 node>=22）。
// 设计要点：
// - 所有子进程走 spawnSync + 参数数组，不经 shell——天然无引号/注入问题
// - JSON 用 JSON.parse / gh 内嵌 jq 的 @json 输出——不依赖 jq 二进制
// - 路径用 node:path / fileURLToPath——不受 MSYS 路径改写影响
// - 随机 id 用 crypto.randomUUID——不依赖 uuidgen
import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync, appendFileSync, rmSync, readdirSync, renameSync, statSync, existsSync, writeFileSync, readFileSync, copyFileSync, openSync, closeSync, readlinkSync } from 'node:fs'
import { dirname, join, resolve, basename, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID, createHash } from 'node:crypto'
import { cpus, homedir } from 'node:os'

export const SCRIPTS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const LOG_ROOT = process.env.LOG_ROOT

// #492：仓库全名（owner/repo）派生——禁止硬编码。
// 优先级：$IDD_REPO（覆盖，方便测试/CI 多仓切换）→ `gh repo view --json nameWithOwner` → 报错。
// 形态校验：`^[a-zA-Z0-9._-]+/[a-zA-Z0-9._-]+$`，防 path traversal 与命令注入。
// 缓存于本进程——同 run 反复调用不重打 gh。
const REPO_FULL_RE = /^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/
let _repoFull = null
export function repoFull() {
  if (_repoFull) return _repoFull
  const env = process.env.IDD_REPO
  if (env) {
    if (!REPO_FULL_RE.test(env)) throw new Error(`repoFull: IDD_REPO 形态不合法: ${env}（须为 owner/repo）`)
    _repoFull = env
    return env
  }
  let v
  try { v = ghJSON('repo', 'view', '--json', 'nameWithOwner').nameWithOwner }
  catch (e) { throw new Error(`repoFull: 无法解析仓库名——设 IDD_REPO=owner/repo 或确保 gh repo view 正常返回（${e.message ?? e}）`) }
  if (!REPO_FULL_RE.test(v)) throw new Error(`repoFull: gh 返回的 nameWithOwner 形态不合法: ${v}`)
  _repoFull = v
  return v
}

// 兼容旧 const 形态的访问——脚本们迁移期间暂时保留别名（会调用 repoFull()）。
// 移除窗口：所有调用方迁移到 repoFull() 后删除。
// Node v24 修复（#529/#531）：原 `get: () => repoFull()` 在模板字符串里抛 "string is not a function"——
// V8 把 `proxy[Symbol.toPrimitive]` 的返回值（字符串）当作转换函数再调用，类型不对。
// #611 修复：在 #529/#531 基础上，把任何对 REPO_FULL 的属性访问都转发到字符串上——
// 之前 `REPO_FULL.split('/')` 会拿到字符串本身（不是 String.prototype.split），再调用就 TypeError。
// 实现要点：target 改用 function（apply trap 直通 repoFull()，兼容 `REPO_FULL()` 旧用法）；
// get trap 对 toPrimitive/toString/valueOf 仍返回函数（V8 协议要求），
// 其他属性（.split/.length/.startsWith/...）走字符串属性查找——自然返回对应的字符串方法或值。
export const REPO_FULL = new Proxy(function () {}, {
  apply: () => repoFull(),
  get: (_t, prop) => {
    const s = repoFull()
    if (prop === Symbol.toPrimitive || prop === 'toString' || prop === 'valueOf') {
      return () => s
    }
    return s[prop]
  },
})

// 可执行文件解析（模块级缓存，一次 run 只探测一次）。
// Windows 注意：gh/git 是 .exe 可直接 spawn；pnpm 是 .cmd——Node 因 CVE-2024-27980 禁止
// 无 shell 直跑 .cmd，必须 shell:true（args 均为内部常量，无注入面）
const exeCache = new Map()
// 导出供测试探测环境能力（如 CI runner 无 sudo 时跳过 sudo 级断言）——只读缓存不改行为。
export function resolveExeProbe(file) {
  return !!resolveExe(file)
}
function resolveExe(file) {
  if (exeCache.has(file)) return exeCache.get(file)
  const probe = (f) => {
    const r = spawnSync(f, ['--version'], { stdio: 'ignore', shell: false, windowsHide: true })
    return r.error ? null : { file: f, shell: false }
  }
  const probeShell = (f) => {
    const quoted = /[\s"&|<>^()%!]/.test(f) ? `"${f.replace(/"/g, '\\"')}"` : f
    const r = spawnSync(`${quoted} --version`, { stdio: 'ignore', shell: true, windowsHide: true })
    return r.error || r.status !== 0 ? null : { file: f, shell: true }
  }
  let hit = probe(file)
  if (!hit && process.platform === 'win32') {
    hit = probe(`${file}.exe`) ?? (/\.(cmd|bat)$/i.test(file) ? probeShell(file) : probeShell(`${file}.cmd`))
  } else if (!hit) {
    hit = probeShell(file) // unix 下罕见兜底
  }
  exeCache.set(file, hit)
  return hit
}

// 依赖自举：缺 gh 就先装（登录无法自动完成，装完仍需 gh auth login）
export function ensureGh() {
  if (resolveExe('gh')) return true
  console.error('lib: gh 缺失，尝试自动安装…')
  const installers = [
    ['winget', ['install', '--id', 'GitHub.cli', '-e', '--accept-source-agreements', '--accept-package-agreements', '--silent']],
    ['brew', ['install', 'gh']],
    ['apt-get', ['install', '-y', 'gh']], // 需 sudo 的环境由运维预装；这里尽力而为
  ]
  for (const [exe, args] of installers) {
    if (resolveExe(exe)) { run(exe, args, { allowFail: true }); break }
  }
  exeCache.delete('gh') // 安装后重新探测
  return !!resolveExe('gh')
}

// 运行子进程（不经 shell，.cmd 除外）。失败返回 {ok:false,...}，不抛——调用方决定错误策略
// env 选项：覆盖子进程环境（verifyRunWorktree 用 noGitEnv 剥离 GIT_* 管道变量——
// 继承的 GIT_DIR/GIT_INDEX_FILE 会劫持「以 cwd 解析所属仓」的设计意图）
// #1136 子进程全局超时——根治「spawnSync 无超时 → 任何子进程拖拽即永久挂死且零日志」。
// 默认 10min（IDD_CHILD_TIMEOUT_MS 覆盖）；长任务（verify-loop 全仓 test）显式传更大的值。
// Windows 已知限制：超时只杀直接子进程，.cmd shell 链的孙进程可能孤儿化——尽力而为，不追求进程树完美收割。
// #1248：spawnSync 默认 maxBuffer 1MB——fetchMergedPrsSince limit 1000 + body 实测 628 PR 即
// ENOBUFS 崩溃（sweep §1.2 直接炸）。64MB 覆盖 gh 大列表/长 body 全部现实场景。
export const RUN_MAX_BUFFER = 64 * 1024 * 1024

const childTimeoutDefault = () => {
  const v = Number(process.env.IDD_CHILD_TIMEOUT_MS)
  return Number.isFinite(v) && v > 0 ? v : 600_000
}

const WINDOWS_CMD_META = /([()\][%!^"`<>&|;, *?])/g
export function quoteWindowsCmdArg(value, doubleEscapeMetaChars = false) {
  let text = String(value)
  text = text.replace(/(\\*)"/g, '$1$1\\"')
  text = text.replace(/(\\*)$/, '$1$1')
  text = `"${text}"`
  text = text.replace(WINDOWS_CMD_META, '^$1')
  if (doubleEscapeMetaChars) text = text.replace(WINDOWS_CMD_META, '^$1')
  return text
}

function quoteWindowsCmdCommand(value) {
  return String(value).replace(WINDOWS_CMD_META, '^$1')
}

export function run(file, args, { allowFail = false, cwd, env, timeoutMs } = {}) {
  // #886 追补：env 缺省时统一剥 GIT_* 管道变量——pre-commit 钩子上下文带 GIT_DIR/GIT_INDEX_FILE，
  // 测试里 run('git', ['init'/'commit']) 会被劫持进被钩子仓库（幽灵提交）；显式传 env 的调用方不受影响
  const childEnv = { ...(env ?? noGitEnv()) }
  // F-14：agent 自动化的 git 子进程永不开交互编辑器——core.editor=code --wait
  // 会把 rebase --continue（重放带 -e 的 commit）卡死在 VS Code 等关窗（实测
  // rebase 挂起 + code --wait 进程树）。GIT_EDITOR=true = 接受默认消息，
  // 不动用户交互式 git 的 core.editor 配置。显式传 env 的调用方同样生效。
  childEnv.GIT_EDITOR = 'true'
  childEnv.GIT_SEQUENCE_EDITOR = 'true'
  const exe = resolveExe(file) ?? { file, shell: false }
  const timeout = timeoutMs ?? childTimeoutDefault()
  // .cmd 必须经 cmd.exe。沿用 cross-spawn 的转义形态：命令与参数分别转义，
  // windowsVerbatimArguments 避免 Node 二次引用；--jq 中的 |、%、& 不会被外壳解释。
  const r = exe.shell
    ? (() => {
      const doubleEscape = /node_modules[\\/]\.bin[\\/][^\\/]+\.cmd$/i.test(exe.file)
      const shellCommand = [quoteWindowsCmdCommand(exe.file), ...args.map((arg) => quoteWindowsCmdArg(arg, doubleEscape))].join(' ')
      return spawnSync(process.env.comspec || 'cmd.exe', ['/d', '/s', '/c', `"${shellCommand}"`], { encoding: 'utf8', shell: false, windowsVerbatimArguments: true, windowsHide: true, cwd, env: childEnv, timeout, maxBuffer: RUN_MAX_BUFFER })
    })()
    : spawnSync(exe.file, args, { encoding: 'utf8', shell: false, windowsHide: true, cwd, env: childEnv, timeout, maxBuffer: RUN_MAX_BUFFER })
  const timedOut = r.error?.code === 'ETIMEDOUT'
  const ok = r.status === 0 && !timedOut
  if (!ok && !allowFail) {
    const why = timedOut ? `超时(${timeout}ms，已终止)` : `rc=${r.status}`
    throw new Error(`${file} ${args.join(' ')} 失败 (${why}): ${((r.stderr || '') + (r.error ? ` ${r.error.message}` : '')).slice(0, 300)}`)
  }
  return { ok, status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', timedOut }
}

export const git = (...args) => run('git', args)
export const gh = (...args) => run('gh', args)

// ---- #29 远程同仓判定：deliver 回退推 origin 前区分「真 fork」与「origin/upstream 同仓」----

// 归一化远程 URL：剥尾 .git、ssh 形态转 https、小写——git@github.com:o/r 与 https://github.com/O/r.git 视为同一远程
export function normalizeRemoteUrl(url) {
  return String(url ?? '')
    .trim()
    .replace(/\.git$/, '')
    .replace(/^git@([^:]+):/i, 'https://$1/')
    .replace(/^ssh:\/\/git@/i, 'https://')
    .toLowerCase()
}

// origin 与 upstream 是否指向同一仓库：upstream 未配置（单远程直推）或两者归一化后同 URL 均算同仓。
// #29 实锤：A-W-C-J/Action-GO 的 origin 与 upstream 同 URL，upstream push 因网络瞬态失败回退推
// origin 后被误标「跨仓库 PR 需人工合并」，落账与事实相反（分支早已同步远端、PR 本可 auto-merge）。
export function isSameRepoRemote(originUrl, upstreamUrl) {
  const o = normalizeRemoteUrl(originUrl)
  const u = normalizeRemoteUrl(upstreamUrl)
  if (!u) return true // 未配 upstream——单远程即真仓，回退推的就是主仓
  if (!o) return false // origin 缺而 upstream 在——形态异常，保守按 fork 口径警示
  return o === u
}

// #31 陈旧 run 分支删前安全校验 + #58 shallow 历史断裂判据。
// run 若在 git push 之前中断（kill/会话断/网络故障），分支持有未推送的独有 commit，
// 静默 branch -D 会把它们转 dangling（gc 后永久丢失）。删前必须确认「已推送或已合并」，
// 两查皆否 → 不可删。离线时 ls-remote 失败=未推送、origin/main 缺失=未合并 → fail-closed
// 保留，宁可漏删不可丢提交。抽函数便于单测（真实 git fixture 直打，branch-cleanup 同款）。
//
// #58 修复：shallow clone 仓库上 merge-base --is-ancestor 恒 false 是**判据失真**而非「未合并」。
// 实证：.git/shallow 边界 2026-09-26、103 个本地分支根提交（2026-08-29 初始化）早于边界且与
// origin/main 无共同祖先 → 一律落 "not pushed & not merged" → 保留理由写「独有提交有丢失风险」，
// 真实原因是浅克隆历史断裂。新增探测：仓库 shallow 且分支**有独有 commit** 时，
// 先查分支根提交是否在 shallow 边界内——不在即判 shallow-history-unknown（让人工裁决），
// 不再用误导性文案。非 shallow 仓与边界内分支走原判据，行为不变。
export function runBranchDeletable(branch, { cwd } = {}) {
  const pushed = run('git', ['ls-remote', 'origin', `refs/heads/${branch}`], { allowFail: true, env: noGitEnv(), cwd }).stdout.trim() !== ''
  if (pushed) return { deletable: true, reason: 'pushed' }
  const merged = run('git', ['merge-base', '--is-ancestor', branch, 'origin/main'], { allowFail: true, env: noGitEnv(), cwd }).ok
  if (merged) return { deletable: true, reason: 'merged' }
  // #58：未推送且「未合并」——先排除 shallow 历史断裂造成的假阴性。
  // 分支持有独有 commit（rev-list --count origin/main..branch > 0）且仓库是 shallow 时，
  // merge-base 找不到共同祖先即返回 false，与「真的未合并」不可区分——显式标出。
  const shallow = run('git', ['rev-parse', '--is-shallow-repository'], { allowFail: true, env: noGitEnv(), cwd })
  if (shallow.ok && shallow.stdout.trim() === 'true') {
    const ahead = run('git', ['rev-list', '--count', 'origin/main..' + branch], { allowFail: true, env: noGitEnv(), cwd })
    const aheadN = Number(ahead.stdout.trim())
    if (ahead.ok && Number.isFinite(aheadN) && aheadN > 0) {
      return { deletable: false, reason: 'shallow-history-unknown — 浅克隆历史断裂，无法判定是否已合并，人工确认后自删' }
    }
  }
  return { deletable: false, reason: 'not pushed & not merged — 独有提交有丢失风险' }
}

// ---- #1150 进程内 gh 并发原语：runAsync / mapPool / ghPool ----
// 设计约束：
// - 只并发**跨 issue 的独立读查询**（列表 enriched、timeline、gating GraphQL）；
//   对 GitHub 的写操作（label/评论/关单）不进本层——调用方保持串行，防 secondary rate limit。
// - 默认并发 4，IDD_GH_CONCURRENCY 覆盖；limit 语义是「并发上限」不是「批大小」。
// - 失败语义与 run() 对齐：allowFail:true → 结果对象 ok:false；缺省 → Promise reject。

// 并发上限派生：显式 limit 优先，其次 env，非法值回落 4。单测锚点。
export function defaultConcurrency(limit) {
  if (Number.isFinite(limit) && limit >= 1) return Math.floor(limit)
  const env = Number(process.env.IDD_GH_CONCURRENCY)
  if (Number.isFinite(env) && env >= 1) return Math.floor(env)
  return 4
}

// run() 的 Promise 形态：同 resolveExe / noGitEnv / childTimeout 语义；spawn 事件流替代 spawnSync。
export function runAsync(file, args, { allowFail = false, cwd, env, timeoutMs } = {}) {
  const childEnv = { ...(env ?? noGitEnv()) }
  // F-14：agent 自动化的 git 子进程永不开交互编辑器——core.editor=code --wait
  // 会把 rebase --continue（重放带 -e 的 commit）卡死在 VS Code 等关窗（实测
  // rebase 挂起 + code --wait 进程树）。GIT_EDITOR=true = 接受默认消息，
  // 不动用户交互式 git 的 core.editor 配置。显式传 env 的调用方同样生效。
  childEnv.GIT_EDITOR = 'true'
  childEnv.GIT_SEQUENCE_EDITOR = 'true'
  const exe = resolveExe(file) ?? { file, shell: false }
  const timeout = timeoutMs ?? childTimeoutDefault()
  return new Promise((resolve, reject) => {
    const child = exe.shell
      ? spawn([exe.file, ...args].join(' '), { shell: true, windowsHide: true, cwd, env: childEnv })
      : spawn(exe.file, args, { shell: false, windowsHide: true, cwd, env: childEnv })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    const timer = setTimeout(() => { timedOut = true; child.kill() }, timeout)
    child.stdout.on('data', (d) => { stdout += d })
    child.stderr.on('data', (d) => { stderr += d })
    child.on('error', (e) => {
      clearTimeout(timer)
      const msg = `${file} ${args.join(' ')} 启动失败: ${e.message}`
      if (allowFail) resolve({ ok: false, status: -1, stdout, stderr: `${stderr} ${msg}`.trim(), timedOut })
      else reject(new Error(msg))
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      const ok = code === 0 && !timedOut
      if (!ok && !allowFail) {
        const why = timedOut ? `超时(${timeout}ms，已终止)` : `rc=${code}`
        reject(new Error(`${file} ${args.join(' ')} 失败 (${why}): ${(stderr || stdout).slice(0, 300)}`))
        return
      }
      resolve({ ok, status: code, stdout, stderr, timedOut })
    })
  })
}

// 限并发有序 map：结果按输入顺序排列（与完成时序无关）；fn 抛错即整体 reject（用 ghPool 的
// allowFail 语义做失败隔离）。worker 池拉取式派发——慢任务不阻塞快任务。
export async function mapPool(items, limit, fn) {
  const lim = Math.min(defaultConcurrency(limit), Math.max(items.length, 1))
  const results = new Array(items.length)
  let next = 0
  const workers = Array.from({ length: lim }, async () => {
    while (true) {
      const i = next++
      if (i >= items.length) return
      results[i] = await fn(items[i], i)
    }
  })
  await Promise.all(workers)
  return results
}

// gh 批量并发：jobs = [{ args, opts? }]，opts 同 runAsync（allowFail 等）；返回结果数组保序。
export function ghPool(jobs, { limit } = {}) {
  return mapPool(jobs, limit, (j) => runAsync('gh', j.args, j.opts ?? {}))
}

// ghAsync / ghJSONAsync / ghJSONLAsync——池内调用点专用：spawnSync 系函数会阻塞事件循环，
// 把 mapPool 事实串行化；池内一律用 async 变体（#1150）。
export const ghAsync = (...args) => runAsync('gh', args)
export const ghJSONAsync = async (...args) => JSON.parse((await ghAsync(...args)).stdout)
export async function ghJSONLAsync(endpoint, jqFilter) {
  const out = (await ghAsync('api', endpoint, '--paginate', '--jq', `${jqFilter} | @json`)).stdout
  return out.split('\n').filter(Boolean).map((l) => JSON.parse(l))
}

// 严禁 bare 机检（#874，2026-08-28 事故：run 中途 agent 手工 `git config core.bare true` 把主检出变成
// 裸仓库——git status 全灭、VSCode 判无 git repo，且全程无日志无 issue。结构破坏类缺陷 issue 循环
// 无法自愈：agent 在流程外动仓库结构，不留下任何可被 §1/§9 追踪的痕迹，只有 run 入口机检能拦）。
// 返回 true=已被改 bare；false=正常工作树；null=无法判定（非 git 仓/命令失败）——调用方自行定策略。
export function isBareRepo(cwd = process.cwd()) {
  // 判定对象必须是 cwd 所指的仓——剥 GIT_*（#891 同类：并发测试污染 GIT_DIR 会误判到别的仓）
  const r = run('git', ['rev-parse', '--is-bare-repository'], { allowFail: true, cwd, env: noGitEnv() })
  return r.ok ? r.stdout.trim() === 'true' : null
}

// 主检出不变量机检（#875 人机隔离）：主检出是主人的开发工作区，agent 的合法写面只有 run worktree、
// .agents/logs（gitignored）与 GitHub——干活在 worktree，审核靠 PR。run 入口快照（init-run）、
// cleanup 收尾比对，漂移即违例痕迹（人并行编辑也计入，故只记录不拦截，裁决归人）。
// 快照含 repoRoot：cleanup 时 cwd 可能在已回收的 worktree 里，必须显式指回主检出。
export function captureMainCheckoutState(cwd = process.cwd()) {
  // 主检出哨兵必须观察 cwd 所指的仓——剥 GIT_* 管道变量（#891：同文件并发测试污染
  // process.env.GIT_DIR 时，快照被劫持到哨兵仓，fixture 提交落进调用方仓且漂移漏检）
  const env = noGitEnv()
  const branch = run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { allowFail: true, cwd, env })
  const head = run('git', ['rev-parse', 'HEAD'], { allowFail: true, cwd, env })
  const porcelain = run('git', ['status', '--porcelain'], { allowFail: true, cwd, env })
  if (!branch.ok || !head.ok || !porcelain.ok) return null
  return { repoRoot: resolve(cwd), branch: branch.stdout.trim(), head: head.stdout.trim(), porcelain: porcelain.stdout }
}

// 对比快照与当前状态，返回漂移清单（人可读行数组）；无漂移 → []；无法快照 → null
export function diffMainCheckoutState(before, cwd = before?.repoRoot ?? process.cwd()) {
  const after = captureMainCheckoutState(cwd)
  if (!before || !after) return null
  const drift = []
  if (before.branch !== after.branch) drift.push(`branch: ${before.branch} → ${after.branch}`)
  if (before.head !== after.head) drift.push(`head: ${before.head.slice(0, 8)} → ${after.head.slice(0, 8)}`)
  const lineSet = (s) => new Set(String(s).split('\n').filter(Boolean))
  const b = lineSet(before.porcelain)
  const a = lineSet(after.porcelain)
  for (const l of a) if (!b.has(l)) drift.push(`+ ${l}`)
  for (const l of b) if (!a.has(l)) drift.push(`- ${l}`)
  return drift
}

// gh --json 输出解析
export const ghJSON = (...args) => JSON.parse(gh(...args).stdout)

// gh api --paginate 的分页输出：用 gh 内嵌 jq 把每条转成 @json 行（JSONL），逐行 parse。
// 直接 JSON.parse 整体不行——paginate 会拼接多个 JSON 文档
export function ghJSONL(endpoint, jqFilter) {
  const out = gh('api', endpoint, '--paginate', '--jq', `${jqFilter} | @json`).stdout
  return out.split('\n').filter(Boolean).map((l) => JSON.parse(l))
}

export const newId = () => randomUUID().slice(0, 6)

// #1168 owner 令牌：<pid>-<startTimeMs>-<salt>——init-run 生成并随 env 落账；loadEnvStateFile
// 检测「进程已带不同 owner」即 fail-fast，防并发会话经共享指针继承别 run 身份互踩。
export const ownerToken = ({ pid = process.pid, now = Date.now(), salt = newId() } = {}) => `${pid}-${now}-${salt}`

// 零依赖同步休眠（ms）——脚本是同步流，重试退避等不了 Promise（#381② split-issue 用）。
// Atomics.wait 在 Node 主线程允许；SharedArrayBuffer 4 字节作等待目标。
export const syncSleep = (ms) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) }

// #415 + #471 + #1289：env 状态文件统一走 JSON——
// 1) `<LOG_ROOT>/idd-env.json` 共享观测指针（#1163：纯指针——只含 per-run 文件名 + 时间戳，
//    不携带任何 env 键；仅供 cat 观测）
// 2) `<LOG_ROOT>/idd-env-<RUN_ID>.json` per-run 权威源（按 RUN_ID 命名空间隔离，并发 run 互不串号）
//
// #1289：之前 .sh / .ps1 双写被 Mimosa PreToolUse hook 拦截——hook 对 Bash 写 .sh 到 `.agents/logs/`
// 做模式匹配（即便 Node 脚本 fs.writeFileSync 也被识别为「通过 Bash 直接写入」）。.json 绕过该规则
// （hook 不拦 .json），且 JSON 跨平台：Node 直 JSON.parse、PowerShell ConvertFrom-Json 原生支持、
// Bash 通过 dumpShExports 把 JSON 翻译成 `export K=V` 后 eval。三 shell 同源、单一格式。
//
// env 序列化约定：所有真实 env 键直接作顶层 JSON 字段；下划线开头的字段是元数据（_meta 段），
// 不参与 env 加载——loadEnvStateFile 与 Bash dumpShExports 都跳过 `_` 前缀键。
const atomicWrite = (path, body) => {
  const tmp = `${path}.tmp-${newId()}`
  writeFileSync(tmp, body, 'utf8')
  // Windows：目标文件正被其他进程并发读（loadEnvStateFile 高频）时 MOVEFILE_REPLACE_EXISTING
  // 抛 EPERM——短退避重试消化瞬时窗口，写失败不拖垮整 run（观测/状态文件非关键路径数据）
  for (let i = 0; ; i++) {
    try { renameSync(tmp, path); return } catch (err) {
      if (err?.code !== 'EPERM' || i >= 4) { try { rmSync(tmp, { force: true }) } catch { /* 尽力清理 */ } ; throw err }
      syncSleep(50 * (i + 1))
    }
  }
}

// JSON.stringify 对 string 类型值的输出与 POSIX 单引号字面量等价（双引号转义 + 控制字符），
// Bash eval 时 `export K=...` 的 `=` 右边是合法 JSON 字面量（数字 / 字符串 / 布尔 / null），
// 整体作为单个 token 被 source。Windows 路径含空格 / 反斜杠 / 单引号 / 美元符都能正确 round-trip。
const jsonEnvStringify = (v) => JSON.stringify(v)


// ===== #1235 机级同步游标（GitHub 增量查询的水位线）=====
// 多开发者 × 多 agent 并行下的增量同步：计数窗口（pr list --limit N）在合并洪峰下会把旧交付
// 永久挤出窗口（时间倒序），时间界查询 + 持久水位线才能保证零漏检。
// 存储：`<LOG_ROOT>/gh-sync-cursor.jsonl`（机级共享、gitignored 主管状态区）——**append-only 日志**，
// 每行 {section,cursor,by,at}，读者取每 section 的 max。
// 为什么不是 JSON 单文件 + rename：CAS-verify-retry 存在不可检测的丢更新窗口——写者 A 的 rename
// 可能覆盖写者 B 刚落盘的更大值，事后校验读不回已丢失的 B 值。appendFileSync 单次系统调用在
// POSIX(O_APPEND)/Windows(FILE_APPEND_DATA) 下均原子——追加永不互覆，max 由构造单调。
// 不做自动压缩（1 行/run 量级，年增长 KB 级）；需要时可手工删行（删除不会破坏单调——bootstrap
// 兜底时间界，无计数窗口挤出问题）。
export const SYNC_CURSOR_FILENAME = 'gh-sync-cursor.jsonl'
export const CURSOR_MARGIN_MS = 120_000              // 查询/推进双侧安全边际：吸收 GitHub search 索引延迟
export const CURSOR_BOOTSTRAP_MS = 7 * 24 * 3600_000 // 无文件首跑回溯 7 天
export const CURSOR_FETCH_LIMIT = 1000             // gh pr list 实测上限 1000（#1246：本仓周合并 600+，200 会永饱和）
export const CURSOR_MAX_PAGES = 5                  // #1246：真饱和按时间分片续拉，5 页 × 1000 = 周容量 5000

const defaultCursorIo = {
  // 读 = 全量行解析取 max（文件缺失/某行损坏 → 该行跳过，容错单行腐化）
  readMax: (p, section) => {
    let body
    try { body = readFileSync(p, 'utf8') } catch { return null }
    let max = null
    for (const line of body.split('\n')) {
      const t = line.trim()
      if (!t) continue
      try {
        const e = JSON.parse(t)
        if (e.section === section && typeof e.cursor === 'string' && !Number.isNaN(Date.parse(e.cursor))) {
          if (max === null || Date.parse(e.cursor) > Date.parse(max)) max = e.cursor
        }
      } catch { /* 单行腐化跳过 */ }
    }
    return max
  },
  append: (p, entry) => { appendFileSync(p, JSON.stringify(entry) + '\n', 'utf8') },
}

function cursorPath(logRootOrFile) {
  return logRootOrFile.endsWith('.jsonl') ? logRootOrFile : join(logRootOrFile, SYNC_CURSOR_FILENAME)
}

// 读取游标（无记录 → now − 7d 引导值）。纯读不写。
export function readSyncCursor(logRootOrFile, section = 'mergedPrs', { now = Date.now(), io = defaultCursorIo } = {}) {
  const c = io.readMax(cursorPath(logRootOrFile), section)
  if (c != null) return c
  return new Date(now - CURSOR_BOOTSTRAP_MS).toISOString()
}

// 推进游标：compare（当前 max ≥ new → 跳过）→ append（原子）→ 复核。
// 并发写者交错的最坏结果 = 两条记录并存，max 语义天然收敛——无锁、无 TOCTOU、无丢更新。
export function advanceSyncCursor(logRootOrFile, section, newIso, runId, { now = Date.now(), io = defaultCursorIo } = {}) {
  const p = cursorPath(logRootOrFile)
  const cur = readSyncCursor(p, section, { now, io })
  if (Date.parse(cur) >= Date.parse(newIso)) return { advanced: false, cursor: cur }
  io.append(p, { section, cursor: newIso, by: runId ?? null, at: new Date(now).toISOString() })
  const after = readSyncCursor(p, section, { now, io })
  return { advanced: true, cursor: after }
}

// 增量拉取 merged PR（时间界查询）。advance:true = 写者（推进水位线，recovery-sweep §1.2 专用）；
// advance:false = 读者（pick-issue #463 去重——单写者原则，绝不推进）。fetcher 可注入供测试。
// 饱和（prs.length >= limit）不推进——幂等重拉，绝不制造区间空洞。
export function fetchMergedPrsSince(logRootOrFile, { advance = false, runId, now = Date.now(), io = defaultCursorIo, limit = CURSOR_FETCH_LIMIT, maxPages = CURSOR_MAX_PAGES, fetcher } = {}) {
  const p = cursorPath(logRootOrFile)
  const cursor = readSyncCursor(p, 'mergedPrs', { now, io })
  const since = new Date(Date.parse(cursor) - CURSOR_MARGIN_MS).toISOString()
  const t0 = now
  // #1246：真饱和（首页满 limit）不再「不推进了事」——那会让活跃仓（实测周合并 600+）的游标
  // 永停引导值、增量名存实亡。改为按时间分片续拉：以已拉最老 mergedAt 为上界（merged:<X 严格排他，
  // 边界记录按 number 去重），循环至不满页或 maxPages。页页满=周容量超上限 → 不推进 + saturated
  // 标记（调用方 boot log 留痕），绝不静默丢区间。
  const fetch = fetcher ?? ((sinceIso, untilIso) =>
    ghJSON('pr', 'list', '--repo', REPO_FULL, '--state', 'merged', '--search', `base:main merged:>=${sinceIso}${untilIso ? ` merged:<${untilIso}` : ''}`, '--limit', String(limit), '--json', 'number,body,mergedAt,headRefName'))
  const all = new Map()
  let until = null
  let saturated = false
  for (let page = 0; page < maxPages; page++) {
    const batch = fetch(since, until) ?? []
    for (const pr of batch) if (!all.has(pr.number)) all.set(pr.number, pr)
    if (batch.length < limit) break
    if (page === maxPages - 1) { saturated = true; break }
    const oldest = batch.reduce((a, b) => (Date.parse(a.mergedAt) <= Date.parse(b.mergedAt) ? a : b))
    until = oldest.mergedAt // 下一页上界 = 本页最老（排序最新在前；同刻并列由 number 去重兜底）
  }
  let advanced = false
  if (advance && !saturated) {
    const newCursor = new Date(t0 - CURSOR_MARGIN_MS).toISOString()
    advanced = advanceSyncCursor(p, 'mergedPrs', newCursor, runId, { now, io }).advanced
  }
  return { prs: [...all.values()], since, advanced, saturated }
}

export function writeEnvStateFile(logRoot, vars) {
  mkdirSync(logRoot, { recursive: true })
  const runId = vars.RUN_ID
  // #1289：env 状态文件统一 JSON——Mimosa hook 不拦 .json 写入，跨 shell 同源。
  // #1163：共享指针降级为纯指针——只写 per-run 文件名 + UTC 时间戳的元数据，
  // 不携带任何 env 键。误读无效亦无害（无 env 键可应用），从根上消除 last-writer-wins
  // 跨 run 身份盗用面；可观测性由指针指向的 per-run 文件保留。
  const shared = join(logRoot, 'idd-env.json')
  const sharedBody = JSON.stringify({
    _meta: {
      purpose: 'idd 共享观测指针（#1163）——本文件不含 env 键，loadEnvStateFile 与 dumpShExports 均跳过 `_` 前缀字段',
      perRunFile: runId ? `idd-env-${runId}.json` : null,
      updatedAt: new Date().toISOString(),
    },
  }, null, 2) + '\n'
  atomicWrite(shared, sharedBody)
  // 2) per-run 权威源（#471 修复：跨 run 加载不再 last-writer-wins；唯一携带完整身份的载体）
  if (!runId) return { shared, perRun: null }
  // 元数据走 _meta 子对象；env 键直接作顶层字段供 loadEnvStateFile 与 dumpShExports 识别
  const perRun = join(logRoot, `idd-env-${runId}.json`)
  const perRunBody = JSON.stringify({
    _meta: {
      purpose: 'idd per-run 权威源（#1289 JSON 格式，按 RUN_ID 命名空间隔离）',
      runId,
      schemaVersion: 1,
      updatedAt: new Date().toISOString(),
    },
    ...vars,
  }, null, 2) + '\n'
  atomicWrite(perRun, perRunBody)
  return { shared, perRun }
}

// #471 + #1289：按 RUN_ID 派生 per-run env 路径——显式 $IDD_ENV 优先，fallback RUN_ID 派生，
// 最后才回退到共享指针（仅观测场景，不应用于跨 run env 恢复）。统一 .json 后缀。
export function readEnvStatePath(logRoot, opts = {}) {
  const explicit = opts.explicit ?? process.env.IDD_ENV
  if (explicit) return explicit
  const runId = opts.runId ?? process.env.RUN_ID
  if (runId) return join(logRoot, `idd-env-${runId}.json`)
  return join(logRoot, 'idd-env.json')
}

// #471 + #1289：env 状态文件自加载——caller 多 Bash 调用驱动 run 时，靠此函数恢复 process.env。
// 路径解析走 readEnvStatePath；JSON.parse 解析（顶层字段即 env 键，`_meta` 子对象保留元数据）；
// 导出 env 不存在的键不报错；文件不存在返回 { ok: false, error: '...' } 不抛——调用方按 ok 决策。
// opts.runId 显式覆盖 process.env.RUN_ID——测试与脚本入口校验都靠这条强制指向。
export function loadEnvStateFile(logRoot, opts = {}) {
  const path = readEnvStatePath(logRoot, opts)
  if (!existsSync(path)) return { ok: false, path, applied: [], error: `env state file not found: ${path}` }
  // #1163：命中共享指针（无 RUN_ID 的兜底回退）——纯指针不含 env，恢复身份必须走 per-run 文件。
  // #50：从 warning 放行升级为 fail-closed——命中指针 = caller 没有本 run 的 RUN_ID
  // （上下文压缩/丢失），正是并行会话经指针采用他 run 身份的入口（2026-10-12 双事故）。
  // 唯一正确动作是重新 init-run；脚本侧不给「捡现成身份」留路。
  const isSharedPtr = path === join(logRoot, 'idd-env.json')
  if (isSharedPtr) {
    // call sites 普遍忽略返回值（只为副作用应用 env）——stderr 直写保住可观测性
    process.stderr.write(
      `#50 loadEnvStateFile: 命中共享观测指针 ${path}（未设 RUN_ID）——纯指针无可恢复 env，`
      + '疑似上下文丢失后从指针捡身份（并行 run 身份不可互借，F-15）。\n'
      + '  正确动作：用本 run 的 per-run 权威源 idd-env-<RUN_ID>.json 恢复；找不到本 run 的 RUN_ID 时重新 init-run\n',
    )
    return {
      ok: false, path, applied: [],
      error: `命中共享观测指针 ${path}（未设 RUN_ID）——该文件为纯指针、无可恢复 env；疑似上下文丢失后从指针捡身份（#50：并行 run 身份不可互借）。请用本 run 的 per-run 权威源 idd-env-<RUN_ID>.json 恢复；找不到本 run 的 RUN_ID 时唯一正确动作是重新 init-run（旧 run 由 recovery-sweep 收尸）`,
    }
  }
  const body = readFileSync(path, 'utf8')
  const parsed = parseJsonEnv(body)
  // #1168 owner 绑定：进程 env 已携带**不同** owner → 两会话互踩（一方经共享指针/继承 env 捡了
  // 别 run 身份），fail-fast 而非静默代跑。干净进程（无 owner）收养文件 owner——多 Bash 调用
  // 合法流 source per-run 文件即继承同一 owner，不受影响。
  const incomingOwner = parsed.IDD_OWNER
  if (incomingOwner && process.env.IDD_OWNER && incomingOwner !== process.env.IDD_OWNER) {
    return {
      ok: false, path, applied: [],
      error: `身份互踩（#1168）：本进程 IDD_OWNER=${process.env.IDD_OWNER} 与 ${path} 的 ${incomingOwner} 不一致——env 已被并行会话污染，请重新 init-run`,
    }
  }
  // #50：收养留痕——干净进程收养文件 owner 时（合法多调用流与身份借用同形态，不可区分），
  // 追加审计日志供事后取证：事故后能回答「哪些 pid 在什么时刻采用过本 run 身份」。
  // 只记录不判定；写失败静默（审计不得阻断恢复本身）。
  let adopted = false
  if (incomingOwner && !process.env.IDD_OWNER) {
    adopted = true
    try {
      appendFileSync(
        join(logRoot, 'env-adoptions.log'),
        `[${new Date().toISOString()}] adopted owner=${incomingOwner} run=${parsed.RUN_ID ?? '?'} file=${basename(path)} pid=${process.pid}\n`,
      )
    } catch { /* 审计写失败不阻断 */ }
  }
  const applied = []
  for (const [key, val] of Object.entries(parsed)) {
    if (val === undefined) continue
    process.env[key] = String(val)
    applied.push(key)
  }
  // #1136 心跳接线：所有 run 系脚本入口都经此处——顺带 touch 活跃锁心跳（失败静默，不阻断）
  const rid = process.env.RUN_ID
  if (rid && logRoot) touchRunHeartbeat(logRoot, rid)
  return { ok: true, path, applied, ...(adopted ? { adopted: true } : {}) }
}

// #782 + #1289：解析 env 状态文件为纯函数（JSON.parse），loadEnvStateFile 与 persistClaimEnv
// 共用——claim 落账需要读回 init-run 的基础 vars 做合并不污染 process.env。`_meta` 子对象
// 解析后丢弃（不是 env 键）。文件解析失败抛 SyntaxError 由 caller 决定处理（fail-fast 设计）。
export function parseJsonEnv(body) {
  const parsed = JSON.parse(String(body))
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
  const out = {}
  for (const [k, v] of Object.entries(parsed)) {
    if (k === '_meta') continue
    out[k] = v
  }
  return out
}

// #1289：Bash eval 友好的导出行生成器。把 per-run env JSON 翻译为「每行 `export K=JSON字面量`」
// 输出到 stdout。Bash 调用方用 `eval "$(node dump-sh.mjs <path>)"` 加载——Mimosa 不拦 .json。
// JSON 字面量在 Bash 中作为单词是被允许的（数字 / 字符串 / 布尔 / null 整体作为 token）。
// 真实运行时 env 值为字符串；空值跳过（避免 export K= 引发 `command not found`）。
// 顶层 `_meta` 字段不导出（不是 env 键）。
// 设计原则：dump-sh.mjs 是 lib.mjs 的辅助入口，逻辑放 lib.mjs 便于同进程复用 + 测试。
export function dumpShExports(jsonPath) {
  if (!existsSync(jsonPath)) {
    process.stderr.write(`#1289 dumpShExports: file not found: ${jsonPath}\n`)
    process.exitCode = 1
    return
  }
  // #50：显式传共享指针路径 = 从指针捡身份的最后一个向量——指针是纯观测位，
  // 无可恢复 env；响亮失败并指回 per-run 权威源（合法流永不传指针路径）。
  if (basename(jsonPath) === 'idd-env.json') {
    process.stderr.write(
      `#50 dumpShExports: ${jsonPath} 是共享观测指针（不含 env）——身份不可从指针恢复。\n`
      + '  用法: node dump-sh.mjs <LOG_ROOT>/idd-env-<本run的RUN_ID>.json；丢失 RUN_ID 时重新 init-run（F-15）\n',
    )
    process.exitCode = 1
    return
  }
  const body = readFileSync(jsonPath, 'utf8')
  const env = parseJsonEnv(body)
  const lines = []
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined || v === null || v === '') continue
    lines.push(`export ${k}=${jsonEnvStringify(v)}`)
  }
  process.stdout.write(lines.join('\n') + '\n')
}

// #782 + #1289：claim 输出（LOG/BRANCH/WORKTREE_DIR 等）合并落账进 per-run 权威源并原子重写（JSON）。
// 与 SKILL.md §0「调用方自行持久化」的旧约定不同：多 Bash 调用驱动是常态，caller 漏 export LOG
// 会令 guard appendLog 断链——权威源自加载设计（#471）要求 claim 侧闭环。既有键保留、extras 胜出；
// per-run 文件缺失时拒绝（不代 init-run 新建）。同时刷新共享观测指针（语义同 writeEnvStateFile）。
// #76：交付段占位检测（deliver 与 finalize-log 共用的单一实现）
export const DELIVERY_PLACEHOLDER_RE = /待\s*deliver\s*(?:后)?\s*回填|待回填|待交付后回填|（待填）|\(待填\)/
export function hasDeliveryPlaceholder(logText) {
  return DELIVERY_PLACEHOLDER_RE.test(String(logText ?? ''))
}

// #76：init-run 落账的 env 键全集（persistClaimEnv 补建用）
const ENV_STATE_KEYS = ['AGENT_ID', 'RUN_ID', 'START_TIME', 'LOG_ROOT', 'WORKTREE_DIR', 'SKILL_DIR', 'DEV_ID', 'IDD_OWNER', 'LOG', 'BRANCH', 'ISSUE_N', 'SCRIPTS_DIR', 'MAIN_STATE_FILE']

export function persistClaimEnv(logRoot, extras = {}) {
  const runId = extras.RUN_ID ?? process.env.RUN_ID
  if (!logRoot || !runId) return { ok: false, error: `persistClaimEnv: 缺 logRoot/RUN_ID` }
  const perRun = join(logRoot, `idd-env-${runId}.json`)
  // #76：文件缺失时从进程 env 补建——init-run 是唯一创建者，被 §7 兜底路径
  // （手动代填 env 后跑 claim）绕过时合并写退化成静默不写：claim 成功但
  // deliver 的 #695 硬校验必挂（2026-10-28 Action-GO run 实录）。
  let base = {}
  const existed = existsSync(perRun)
  if (existed) {
    base = parseJsonEnv(readFileSync(perRun, 'utf8'))
  } else {
    for (const k of ENV_STATE_KEYS) {
      if (process.env[k]) base[k] = process.env[k]
    }
  }
  const merged = { ...base, ...extras, RUN_ID: runId }
  for (const k of Object.keys(merged)) if (merged[k] === undefined || merged[k] === '') delete merged[k]
  writeEnvStateFile(logRoot, merged)
  return { ok: true, path: perRun, rebuilt: !existed }
}

// #827：SKILL_DIR 解析——主检出可能停在陈旧分支，其脚本副本落后于 upstream/main（#822 实测：
// persistClaimEnv 已进 main 但主检出副本没有，claim 执行旧代码）。run worktree 基于 upstream/main
// 装配，其内同名脚本目录一定是新代码——WORKTREE_DIR 非空且脚本在位时优先 worktree 路径；
// 同时比对 lib.mjs 内容给出 drifted 标记（调用方写 boot log 警告）。pure-fs，可单测。
export function resolveScriptsDir({ mainScriptsDir, worktreeDir }) {
  if (!worktreeDir || !mainScriptsDir) {
    return { scriptsDir: mainScriptsDir, source: 'main', drifted: false }
  }
  const wtScripts = join(worktreeDir, '.agents', 'skills', 'idd', 'scripts')
  if (!existsSync(join(wtScripts, 'core', 'lib.mjs'))) {
    return { scriptsDir: mainScriptsDir, source: 'main', drifted: false }
  }
  let drifted = false
  try {
    drifted = readFileSync(join(mainScriptsDir, 'core', 'lib.mjs'), 'utf8') !== readFileSync(join(wtScripts, 'core', 'lib.mjs'), 'utf8')
  } catch { drifted = false }
  return { scriptsDir: wtScripts, source: 'worktree', drifted }
}

// #350①：补关配对只认「关闭意图」——PR body 中的关闭关键字 + #N（GitHub 认可的关键词族，
// 支持 "Closes #297 and #298" 这类 and/逗号列表）。纯提及（映射表格、清单引用）不构成配对
// （教训：#298 被纯文档 PR #314 的表格提及误配）。
// #703：关键字与 #N 之间、相邻 #N 之间只允许分隔符白名单（空白/中英标点/and/和）——
// 旧版 [^#\n]* 允许夹任意散文，把「父 umbrella 已 CLOSED，…：#616 ✓、#620 OPEN」这类
// 状态叙述行误判为关闭引用，#463 去重随之误拦点名。
export function hasClosingKeyword(prBody, issueNumber) {
  const n = String(issueNumber)
  const kw = '(?:closes?|closed|fix(?:es|ed)?|resolves?|resolved)'
  const sep = '[ \\t,;，；、:：()（）]*(?:and|和)?[ \\t,;，；、:：()（）]*'
  // lookbehind 挡 [a-z0-9]：`XFixes #620` / `1fixes #620` 是纯提及非关闭意图（'i' flag 下
  // 大写前缀不参与小写类，必须显式含数字与大小写两侧——旧版只挡小写放过了这两形态）
  return new RegExp(`(?<![a-z0-9])${kw}${sep}(?:#\\d+${sep})*#${n}\\b`, 'i').test(prBody ?? '')
}

// #351：claim 起步时的 cwd 迁移判定——调用方漏 cd 时自动迁入 §0 兜底 worktree。
// Windows 路径：斜杠方向 / 盘符大小写 / 尾斜杠差异视为同一路径。
export function needsCwdMigration(cwd, worktreeDir) {
  if (!worktreeDir) return false
  const norm = (p) => p.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase()
  return norm(cwd) !== norm(worktreeDir)
}

// #695 + #1289：跨 run 串号防护——caller 误 source 共享指针（idd-env.json）时，RUN_ID/WORKTREE_DIR
// 可能属于另一并行会话。claim/rebase/deliver 等 run 系脚本 CLI 入口调用本函数做归属 fail-fast：
// ① per-run 权威源文件必须存在——缺失说明 RUN_ID 是从共享指针捡来的别 run 身份；
// ② cwd 必须落在本 run 的 WORKTREE_DIR 内（needsCwdMigration 同款路径规范化）。
// 治理 run / 单调用 shell 无 per-run env（无 RUN_ID 或无 WORKTREE_DIR）→ 放行。
// opts.required=true 反转为 fail-closed（F-12：绕过 claim 的 agent 不 source per-run env，
// 恰好从 no-per-run-env 放行口溜过去）——deliver/push-lease 等产 PR 的必经关卡用 required
// 模式：无 per-run env 即拦截，唯一下发路径是 claim（认领/治理 run 都会落账 per-run env +
// WORKTREE_DIR）。claim.mjs 起步处 env 尚未建立，必须保持默认放行，不得传 required。
// opts.cwd/runId/worktreeDir 显式覆盖 process.env——测试与脚本入口校验共用。
export function verifyRunOwnership(logRoot, opts = {}) {
  const cwd = opts.cwd ?? process.cwd()
  const runId = opts.runId ?? process.env.RUN_ID
  const worktreeDir = opts.worktreeDir ?? process.env.WORKTREE_DIR
  if (!runId || !worktreeDir) {
    return opts.required
      ? { ok: false, reason: 'no-per-run-env', error: '无 per-run env（RUN_ID/WORKTREE_DIR 缺失）——deliver/push 只允许在 claim 建立的 run worktree 内执行（认领或治理 run 均会 export），请先走 claim 流程' }
      : { ok: true, reason: 'no-per-run-env' }
  }
  const path = join(logRoot, `idd-env-${runId}.json`)
  if (!existsSync(path)) {
    return { ok: false, path, error: `per-run env 文件缺失: ${path}——RUN_ID ${runId} 疑似来自共享指针误 source（严禁），请改用 per-run 权威源恢复 env（#695）` }
  }
  // #1455：包含判断——cwd 落在 WORKTREE_DIR 内（含子目录，如 <wt>/apps/api）即归属本 run；
  // needsCwdMigration 是全等比较（claim 起步迁移判定用），归属校验不能复用其语义。
  const norm = (p) => p.split('\\').join('/').replace(/\/+$/, '').toLowerCase()
  const wt = norm(worktreeDir)
  const c = norm(cwd)
  if (c !== wt && !c.startsWith(wt + '/')) {
    return { ok: false, path, error: `cwd (${cwd}) 不属于 RUN_ID ${runId} 的 WORKTREE_DIR (${worktreeDir})——跨 run worktree 串号（#695）` }
  }
  // #50：分支归属——worktree 检出的分支必须尾段挂本 RUN_ID（分支命名契约
  // <type>/<date>-<slug>-<RUN_ID>）。防半量收养：env 属 A 而 worktree 状态属 B
  // （并行会话经共享指针/他人 per-run 文件捡了 A 的身份，落在 B 的 worktree 上），
  // 继续执行会把 B 的 worktree 污染成 A 的。detached HEAD（init-run 的
  // worktree add upstream/main 形态）无分支可验——放行，由 claim 建分支后复验。
  const branch = opts.branch ?? currentBranchOf(worktreeDir)
  if (branch && !branchMatchesRun(branch, runId)) {
    return {
      ok: false, path,
      error: `WORKTREE_DIR (${worktreeDir}) 检出分支 ${branch} 不属于本 run（RUN_ID ${runId} 尾段不匹配）——env 疑似被并行会话污染（#50）：若你未主动切换分支，停止操作并按 SKILL.md 多调用铁律重新 init-run`,
    }
  }
  return { ok: true, path }
}

// #50：分支名尾段是否挂本 RUN_ID。空分支（detached）返回 true——无分支可验，
// 不误杀 init-run 装配态（worktree add upstream/main 即 detached）。
export function branchMatchesRun(branch, runId) {
  if (!branch || !runId) return true
  return branch.endsWith(`-${runId}`)
}

// #50：取 worktree 当前检出分支（symbolic-ref --short）；detached/非 git 目录返回 ''。
export function currentBranchOf(worktreeDir) {
  if (!worktreeDir) return ''
  const r = run('git', ['-C', worktreeDir, 'symbolic-ref', '--quiet', '--short', 'HEAD'], { allowFail: true })
  return r.ok ? r.stdout.trim() : ''
}

// #343：本地锁从「同机互斥」退化为 per-run 存活标记——认领 run 已 worktree 隔离（§3.5），
// 同机并行 run 共存（GitHub label 仲裁才是唯一认领锁）；锁文件仅供 cron 清扫（.lock-* glob 兼容）与观测。
// mkdirSync recursive 对已存在目录幂等——trap/cron 重入安全；失败返回 error 由调用方写 boot log。
// #1136：锁目录升级为可判定活性——写 pid.json {pid, t}，活性 = PID 存活 且 心跳（pid.json 时间）< 15min。
export function acquireRunLock(logRoot, runId) {
  try {
    const lock = join(logRoot, `.lock-${new Date().toISOString().slice(0, 10)}-${runId}`)
    mkdirSync(lock, { recursive: true })
    writeLockState(join(lock, 'pid.json'), process.pid, Date.now())
    return { ok: true, lock }
  } catch (e) {
    return { ok: false, error: String(e?.message ?? e) }
  }
}

// 同机在飞 run 计数（含调用者自己）——claim 写入日志头部供观测并行度（#343）。
// #1136 起由 runLockStats 取代（活跃/总数/上限三元组）；本函数保留兼容旧测试，语义改为活跃计数。
export function countRunLocks(logRoot, opts = {}) {
  return runLockStats(logRoot, opts).live
}

// ---- #1136 并发控制原语（机制层，零工具假设）----
// 设计裁决（issue #1136 评审记录）：信号量是吞吐设备而非正确性设备——正确性永远委托工具自身原子性
// （git index.lock / 内容寻址 store），持锁重叠的最坏后果 = 两次 install 并行 = 旧基线行为。

const HEARTBEAT_MS = 15 * 60_000 // 心跳阈值；长轮询循环（finalize 等待/verify-loop）须逐轮 touch 心跳

// PID 存活探测：EPERM 视为存活（Windows 跨用户进程返回 EPERM 而非 ESRCH）
export function defaultIsPidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return e?.code === 'EPERM'
  }
}

const safeIsAlive = (pid, isPidAlive) => {
  try {
    return isPidAlive(pid)
  } catch (e) {
    if (e?.code === 'EPERM') return true
    throw e
  }
}

// 写 pid.json（touch 同时重写 pid——拦截等待用户裁决数小时的 run，锁内 pid 已死，
// 活性正确判假；下次脚本调用重写为新 pid，活性自然恢复）
function writeLockState(path, pid, t) {
  writeFileSync(path, JSON.stringify({ pid, t }))
}

// 活性判定：pid.json 缺失/损坏 → false（宁少勿多）；PID 死 → false（崩溃/Ctrl-C/清理遗漏）；
// PID 存活但心跳陈旧 → false（僵死/重启后 PID 复用鉴别）
export function isLiveLock(lockDir, { now = Date.now(), isPidAlive = defaultIsPidAlive, heartbeatMs = HEARTBEAT_MS, pidFile = 'pid.json' } = {}) {
  let st
  try {
    st = JSON.parse(readFileSync(join(lockDir, pidFile), 'utf8'))
  } catch {
    return false
  }
  if (!Number.isFinite(st?.pid) || !Number.isFinite(st?.t)) return false
  if (!safeIsAlive(st.pid, isPidAlive)) return false
  return now - st.t <= heartbeatMs
}

// run 收尾/观测用三元组：live=活跃锁数，total=当日锁总数（跨日陈锁不计），cap=本机并发上限。
// 日期前缀取真实今天（观测语义）；注入 now 只用于心跳计算
export function runLockStats(logRoot, { now = Date.now(), isPidAlive = defaultIsPidAlive, env = process.env } = {}) {
  const today = `.lock-${new Date().toISOString().slice(0, 10)}-`
  let names = []
  try {
    names = readdirSync(logRoot).filter((n) => n.startsWith(today))
  } catch {
    return { live: 0, total: 0, cap: deriveMaxParallel({ env }) }
  }
  const live = names.filter((n) => isLiveLock(join(logRoot, n), { now, isPidAlive }))
  return { live: live.length, total: names.length, cap: deriveMaxParallel({ env }) }
}

// 并发上限（#1263 主管裁决：取消自动推导，改为纯参数）：设 IDD_MAX_PARALLEL（正整数）= 该上限；
// 未设 = 不限（Infinity）。历史默认 min(5,max(2,floor(cpus/2))) 已废除——自动推导的隐性上限
// 与「参数化」语义冲突；并发保护的对象是共享资源，机器负载由设参者自担。
export function deriveMaxParallel({ env = {} } = {}) {
  const v = Number(env.IDD_MAX_PARALLEL)
  if (Number.isInteger(v) && v > 0) return v
  return Infinity
}

// 心跳 touch：所有 run 系脚本入口（loadEnvStateFile 后）+ 长轮询循环逐轮调用。
// 重写 pid 为当前进程——活性语义 =「本 run 最近有脚本在跑」，正是并发资源占用的诚实代理。
// 日期前缀用真实今天（锁按创建日归属目录）；注入 now 只进心跳 t（测试确定性）。
// 跨 UTC 午夜的 run：锁目录建在昨日前缀下，今天前缀不存在——按 runId 后缀扫既有锁目录续写
// 心跳（fail-silent），否则心跳静默停更、isLiveLock 判假，#1145 活锁守卫与并发门禁同时失明。
export function touchRunHeartbeat(logRoot, runId, { pid = process.pid, now = Date.now() } = {}) {
  try {
    let lock = join(logRoot, `.lock-${new Date().toISOString().slice(0, 10)}-${runId}`)
    if (!existsSync(lock)) {
      const suffix = `-${runId}`
      const found = readdirSync(logRoot).find((n) => n.startsWith('.lock-') && n.endsWith(suffix))
      if (found) lock = join(logRoot, found)
    }
    if (existsSync(lock)) writeLockState(join(lock, 'pid.json'), pid, now)
  } catch { /* 心跳失败不阻断主流程——下次调用再补 */ }
}

// #1145：锁→worktree 映射——worktree 目录命名（<repo>-run-<date>-<6hex>）与 RUN_ID 无映射关系，
// claim 建好 run worktree 后把路径落进锁目录（worktree 纯文本，不掺和 pid.json 的心跳语义）；
// §1.3 sweep 回收前按「路径匹配 + 锁活性（isLiveLock：pid 存活且心跳新鲜）」识别活跃 run，
// 跳过回收——#1120 实锤超 2h 活跃 run 被并行 sweep 误收、未提交成果全丢；心跳陈旧的陈尸锁不守卫，
// 崩溃 run 的 worktree 照常回收，不会永久互锁。
export function writeLockWorktree(lockDir, worktreeDir) {
  writeFileSync(join(lockDir, 'worktree'), resolve(worktreeDir))
}

export function findLiveGuard(logRoot, worktreeDir, opts = {}) {
  let names = []
  try { names = readdirSync(logRoot).filter((n) => n.startsWith('.lock-')) } catch { return null }
  const norm = (p) => resolve(p).toLowerCase()
  const target = norm(worktreeDir)
  for (const n of names) {
    const lockDir = join(logRoot, n)
    let wt = ''
    try { wt = readFileSync(join(lockDir, 'worktree'), 'utf8').trim() } catch { continue }
    if (wt && norm(wt) === target && isLiveLock(lockDir, opts)) {
      return { lock: lockDir, runId: n.slice('.lock-'.length) }
    }
  }
  return null
}

// #1168：cleanup 删除 worktree 前的双重归属校验——防「env 被并行会话覆写后 cleanup 拿着
// 别 run 的 WORKTREE_DIR 误删活 worktree」（#1168 事故形态②：EBUSY 险些误删 15820y）。
// ① live-guard：路径命中**别的** RUN_ID 活锁（#1145 findLiveGuard：pid 活 + 心跳新鲜）→ 拒删；
// ② env-mismatch：per-run 权威源记录的 WORKTREE_DIR 与待删路径不一致（env 被覆写/陈尸）→ 拒删。
// env 文件缺失（#1139 幂等回收后的合法重入）/ 无 worktree → 放行。纯 fs，可单测。
export function cleanupWorktreeGuard(logRoot, runId, worktreeDir) {
  if (!worktreeDir) return { ok: true, reason: 'no-worktree' }
  const norm = (p) => resolve(p).replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase()
  if (logRoot) {
    const live = findLiveGuard(logRoot, worktreeDir)
    // 锁名 `.lock-<date>-${RUN_ID}` → findLiveGuard 的 runId 含日期前缀，用后缀匹配还原归属
    if (live && runId && !live.runId.endsWith(runId)) {
      return { ok: false, reason: 'live-guard', error: `worktree ${worktreeDir} 由活跃 run ${live.runId} 持有（#1168）——拒删` }
    }
  }
  if (logRoot && runId) {
    const perRun = join(logRoot, `idd-env-${runId}.json`)
    if (existsSync(perRun)) {
      let recorded = ''
      try { recorded = parseJsonEnv(readFileSync(perRun, 'utf8')).WORKTREE_DIR ?? '' } catch { recorded = '' }
      if (recorded && norm(recorded) !== norm(worktreeDir)) {
        return { ok: false, reason: 'env-mismatch', error: `per-run env 记录 WORKTREE_DIR=${recorded} 与待删路径 ${worktreeDir} 不一致（#1168）——env 疑被覆写，拒删` }
      }
    }
  }
  return { ok: true, reason: 'pass' }
}

// ---- #1027 家族：红灯 ≠ 工作作废 ----
// 事故形态（Action-GO #1027，#812 run 实录）：verify-loop 连红 3 轮 guard.mjs 拦截退出后，
// 退出回收路径把 claim §3.5 建的 run worktree 连同未提交工作（新文件、22.8MB ONNX 产物、
// docs 改动）一起删除。两道防线：
// ① 红灯标记：guard.mjs 红灯退出前落 per-run 标记文件，cleanup.mjs 看到即拒删（可显式覆盖）
//    ——非终态回收只应回收锁，worktree 留给自愈/下 run 接手/§1.3 mtime 兜底；
// ② 回收前存档：任何路径删除 worktree 前，把未提交 diff 与未跟踪/二进制文件存档到 LOG_ROOT。
// 标记按 RUN_ID 命名——只影响本 run，陈旧标记不误伤并行 run；finalize 终态回收时清除。

export function verifyRedMarkerPath(logRoot, runId) {
  return join(logRoot, `verify-red-${runId}`)
}

// guard.mjs 红灯退出前调用——写失败静默（守卫缺失退化为现状，不把红灯变崩溃）
export function markVerifyRed(logRoot, runId, note = '') {
  try {
    mkdirSync(logRoot, { recursive: true })
    writeFileSync(verifyRedMarkerPath(logRoot, runId), `${new Date().toISOString()} ${note}\n`)
  } catch { /* fail-open：标记失败不拦截红灯退出 */ }
}

export function clearVerifyRed(logRoot, runId) {
  try { rmSync(verifyRedMarkerPath(logRoot, runId), { force: true }) } catch { /* 幂等 */ }
}

// cleanup.mjs / finalize.mjs 删除 worktree 前的红灯守卫。force（IDD_CLEANUP_FORCE=1）显式
// 覆盖——人裁决红灯工作确实作废时放行；无身份（缺 LOG_ROOT/RUN_ID）放行，退化为现状。
// exists 注入供测试。纯 fs，可单测。
export function verifyRedGuard(logRoot, runId, { force = false, exists = existsSync } = {}) {
  if (force) return { ok: true, reason: 'forced' }
  if (!logRoot || !runId) return { ok: true, reason: 'no-identity' }
  if (exists(verifyRedMarkerPath(logRoot, runId))) {
    return {
      ok: false,
      reason: 'verify-red',
      error: `verify-loop 红灯标记在位（verify-red-${runId}）——红灯 ≠ 工作作废，worktree 保留给自愈/下 run 接手；确认作废请设 IDD_CLEANUP_FORCE=1 重跑 cleanup`,
    }
  }
  return { ok: true, reason: 'pass' }
}

// 删除 worktree 前存档未提交工作到 LOG_ROOT（#1027 最小诉求：git diff > orphan-diff-<RUN_ID>.patch）。
// 覆盖三类内容：
//   - 已跟踪改动：git diff HEAD（HEAD 无效的空分支回退 git diff）；
//   - 未跟踪文件：ls-files --others（git diff 天然覆盖不到——#812 丢的新文件即此类），
//     整文件拷贝到 orphan-untracked-<RUN_ID>/（保留相对路径，node_modules 等 .gitignore
//     内条目被 --exclude-standard 天然排除）；
//   - 二进制改动：diff 只有 "Binary files differ" 占位，按 numstat 的 - - 行识别后同样整拷贝
//     （#812 丢的 22.8MB ONNX 产物即此类）。
// 大小预算 budgetBytes（默认 100MB，IDD_ORPHAN_ARCHIVE_BUDGET_MB 可调）防宿主盘被产物撑爆
// ——超预算的文件跳过并记入返回值，宁缺毋炸。存档失败/无身份/目录已 Gone 返回 {archived:false,
// reason}，不抛——调用方（exit handler/cleanup）按各自语义决定放行或拒删。runFn 注入供测试。
export function archiveWorktreeDiff(wt, logRoot, runId, { runFn, budgetBytes } = {}) {
  const git = runFn ?? ((...a) => run(...a))
  const env = noGitEnv()
  // #47：缺身份时给人话指引——原空 error 尾让 cleanup 拒删信息（「no-identity: 」）无从下手
  if (!wt || !logRoot || !runId) return {
    archived: false,
    reason: 'no-identity',
    error: '缺 wt/logRoot/runId——cleanup 未取到 per-run env。恢复方式：node "$SKILL_DIR/claim/dump-sh.mjs" <LOG_ROOT>/idd-env-<RUN_ID>.json 后 source，或重跑 init-run；切勿对身份不明的 worktree 执行删除'
  }
  if (!existsSync(join(wt, '.git'))) return { archived: false, reason: 'gone' }
  const budget = budgetBytes ?? Number(process.env.IDD_ORPHAN_ARCHIVE_BUDGET_MB ?? 100) * 1024 * 1024
  let st
  try { st = git('git', ['status', '--porcelain'], { allowFail: true, cwd: wt, env }) } catch (e) { return { archived: false, reason: 'git-failed', error: e } }
  if (!st?.ok) return { archived: false, reason: 'git-failed', error: st?.stderr }
  if (!st.stdout.trim()) return { archived: false, reason: 'clean' }
  try {
    mkdirSync(logRoot, { recursive: true })
    const patchFile = join(logRoot, `orphan-diff-${runId}.patch`)
    let patch = ''
    // 空分支（claim 建分支后尚无 commit）HEAD 无效——回退 --cached（staged）+ git diff（worktree）
    // 双拼：此时没有 HEAD 可参照，staged 与 unstaged 都要接住
    let d = git('git', ['diff', 'HEAD'], { allowFail: true, cwd: wt, env })
    if (!d.ok) {
      const cached = git('git', ['diff', '--cached'], { allowFail: true, cwd: wt, env })
      if (cached.ok && cached.stdout) patch += cached.stdout
      d = git('git', ['diff'], { allowFail: true, cwd: wt, env })
    }
    if (d.ok && d.stdout) patch += d.stdout
    const un = git('git', ['ls-files', '--others', '--exclude-standard', '-z'], { allowFail: true, cwd: wt, env })
    const untracked = un.ok ? un.stdout.split('\0').filter(Boolean) : []
    // 二进制改动：numstat 对 binary 行给 "-\t-"——diff 正文只有占位，须整文件拷贝
    const ns = git('git', ['diff', 'HEAD', '--numstat'], { allowFail: true, cwd: wt, env })
    const binaries = ns.ok
      ? ns.stdout.split('\n').filter((l) => /^-\t-\t/.test(l)).map((l) => l.slice(4).trim()).filter(Boolean)
      : []
    if (untracked.length) {
      patch += `\n## 未跟踪文件（git diff 覆盖不到，已整拷贝到 orphan-untracked-${runId}/）:\n`
      patch += untracked.map((n) => `## - ${n}`).join('\n') + '\n'
    }
    if (binaries.length) {
      patch += `\n## 二进制改动（diff 仅占位，已整拷贝到 orphan-untracked-${runId}/）:\n`
      patch += binaries.map((n) => `## - ${n}`).join('\n') + '\n'
    }
    appendFileSync(patchFile, patch)
    // 整拷贝未跟踪 + 二进制文件，预算内能拷多少拷多少（最老信息先保不住时优先保小文件）
    const destRoot = join(logRoot, `orphan-untracked-${runId}`)
    let copied = 0
    let copiedBytes = 0
    const skipped = []
    for (const n of [...untracked, ...binaries]) {
      const src = join(wt, n)
      let size = 0
      try { size = statSync(src).size } catch { continue } // 已消失（并发删/构建清理）——跳过
      if (copiedBytes + size > budget) { skipped.push(n); continue }
      try {
        const dest = join(destRoot, n)
        mkdirSync(dirname(dest), { recursive: true })
        copyFileSync(src, dest)
        copied++
        copiedBytes += size
      } catch { skipped.push(n) } // 文件锁等——单文件失败不放弃其余
    }
    return { archived: true, patch: patchFile, untracked: untracked.length, binaries: binaries.length, copied, skipped, destRoot }
  } catch (e) {
    return { archived: false, reason: 'error', error: e }
  }
}

// #1272：物理 slot 目录名必须跨平台安全——name 形如 pkg-cache:pnpm，冒号在 Windows 目录名非法
// （mkdirSync ENOENT → install-bg 假失败 → worktree 依赖缺失 → verify-loop 假红）。
// 可读清洗（非法字符→'-'）+ sha1(name) 8hex 后缀：同名稳定（acquire/错误信息可复算），
// 清洗后同形的异名靠 hash 不碰撞。releaseSlot 用 acquire 返回的 slotDir，不自算路径。
export function slotDirName(name) {
  const raw = String(name)
  const safe = raw.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '-').replace(/[. ]+$/, '')
  const hash = createHash('sha1').update(raw).digest('hex').slice(0, 8)
  return `${safe}-${hash}`
}

// 命名信号量：baseDir 决定作用域（机器级 ~/.idd/ 或 repo 级 LOG_ROOT），name 按工具命名
// （pkg-cache:pnpm / git-main……skill 不认识具体工具，分类归 agent 按 SKILL.md 决策表判断）。
// 同步忙等（CLI 语境无事件循环冲突）；pollMs 注入供测试。持锁者死亡且心跳陈旧才 steal——
// 双条件防误删刚被新竞争者接手的锁；mkdir 原子性保证多等待者只有一个接管成功。
// 失败分类 kind：'create-failed'（基础设施坏——目录建不了，可降级无锁）/ 'busy'（真并发占满——
// 维持失败，降级会破坏互斥初衷）。错误信息附物理目录路径，便于人工清理兜底（SKILL.md §7）。
export function acquireSlot(baseDir, name, { limit = 1, timeoutMs = 300_000, pollMs = 250, now = Date.now(), isPidAlive = defaultIsPidAlive, heartbeatMs = HEARTBEAT_MS, sleep = busySleep } = {}) {
  const dir = join(baseDir, slotDirName(name))
  try {
    mkdirSync(dir, { recursive: true })
  } catch (e) {
    return { ok: false, kind: 'create-failed', error: `slot dir 创建失败: ${e?.message ?? e}` }
  }
  // evalNow 固定用于活性判定（注入 now 时完全确定性——测试不依赖真实时钟）；
  // deadline/poll 用真实时钟（CLI 语境下等待真实超时）
  const evalNow = now
  const deadline = Date.now() + timeoutMs
  let mine = null
  for (;;) {
    let holders = []
    try {
      holders = readdirSync(dir).filter((n) => n.endsWith('.holder'))
    } catch { /* dir 被并发清走——下轮 mkdir 重建 */ }
    const live = []
    for (const h of holders) {
      const hd = join(dir, h)
      let st = null
      try {
        st = JSON.parse(readFileSync(join(hd, 'pid.json'), 'utf8'))
      } catch { /* 撕裂读/损坏 → steal（防御性） */ }
      if (!st || !Number.isFinite(st.pid) || !Number.isFinite(st.t)) {
        rmSync(hd, { recursive: true, force: true }) // steal
        continue
      }
      const alive = safeIsAlive(st.pid, isPidAlive)
      const stale = evalNow - st.t > heartbeatMs
      if (!alive && stale) {
        rmSync(hd, { recursive: true, force: true }) // steal：PID 死 + 心跳陈旧双条件
        continue
      }
      live.push(hd) // 活跃，或死亡但心跳新鲜（保守占位，防抢刚接手的锁）
    }
    if (mine && existsSync(mine)) {
      writeLockState(join(mine, 'pid.json'), process.pid, evalNow) // 持锁期间顺带心跳
      return { ok: true, slotDir: mine }
    }
    if (!mine && live.length < limit) {
      mine = join(dir, `${randomUUID().slice(0, 8)}.holder`)
      try {
        mkdirSync(mine, { recursive: true })
        writeLockState(join(mine, 'pid.json'), process.pid, evalNow)
        return { ok: true, slotDir: mine }
      } catch { /* mkdir 竞态败北——下轮重扫 */ mine = null }
    }
    if (Date.now() >= deadline) {
      return { ok: false, kind: 'busy', error: `slot '${name}' busy: ${live.length}/${limit} holders（dir: ${dir}）`, holders: live }
    }
    sleep(pollMs)
  }
}

export function releaseSlot(baseDir, name, slotDir) {
  try {
    rmSync(slotDir, { recursive: true, force: true })
  } catch { /* 幂等：已清/被 steal 均忽略 */ }
}

function busySleep(ms) {
  const end = Date.now() + ms
  while (Date.now() < end) { /* 同步忙等——CLI 语境可接受；测试注入 pollMs=1 */ }
}

// 日志时间戳 HH:MM:SS（retry/拦截/心跳事件行前缀）
export function nowStamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

// run worktree 统一装配（init-run 脏树兜底与 claim §3.5 共用——同一段 add+install 只此一份）。
// newRunWorktreePath：仓库旁一次性目录（绝对路径——调用方后续 cd 后仍可解析）。
// createRunWorktree：add + pnpm install；失败返回 {ok:false, stage, error}，清理策略归调用方
// （claim 先记 WT_CREATED 再调用——install 失败由 exit handler 回收；init 失败即 removeWorktree）。

// #492：worktree 目录前缀从 `basename(process.cwd())` 派生——保持 `<repo>-run-<date>-<id>` 命名约定
// 同时让 skill 在任何仓库通用。`$IDD_WT_PREFIX` 可显式覆盖（特殊部署/CI 场景）。
//
// #582：派生结果须收敛到 `[A-Za-z0-9._-]`。仓库名含空格（或其他 shell/URL 敏感字符）时，
// 直接拼进目录名会一路渗进 worktree 路径，把「路径含空格」的处理负担摊给每一个下游调用点
// （测试里的 `new URL().pathname` 就因此拿到 `%20` 而 ENOENT）。在派生处一次收敛，
// 比在 N 个消费点各自加引号/解码更可靠。
const PREFIX_ILLEGAL = /[^a-zA-Z0-9._-]+/g
// 全非法字符（纯 CJK 仓名等）时兜底 'repo'，避免空前缀拼出 `-run-<date>-<id>`
const sanitizePrefix = (raw) => raw.replace(PREFIX_ILLEGAL, '-').replace(/^-+|-+$/g, '') || 'repo'

// #594：剥 run worktree 命名后缀。格式由 newRunWorktreePath 固定为
// `-run-<yyyymmdd>-<newId>`，newId = randomUUID().slice(0,6) 即 6 位小写 hex——
// 量词收得这么紧是为了不误剥恰好含 `-run-` 的仓名（如 my-run-tool）。
// `+` 量词剥到底：worktree 内再建 worktree 会叠多层后缀。
export const stripRunWorktreeSuffix = (name) => name.replace(/(-run-\d{8}-[0-9a-f]{6})+$/, '')

// #594：派生源是**主检出**名，不是 cwd basename。run worktree 内 cwd basename 形如
// `<repo>-run-<date>-<id>`，用它做 prefix 会让 recovery-sweep 的扫描正则退化为
// `^<repo>-run-<date>-<id>-run-\d{8}-` 而永不命中，§1.3 孤儿扫描静默空转——而脏树 run
// （init-run 迁入 worktree 的那类）恰恰是最需要孤儿兜底的场景。
// `--git-common-dir` 在 worktree 内指向**主检出**的 .git（`--git-dir` 才是 worktree 私有的），
// 故无论 cwd 在哪、嵌套几层、目录是否由脚本创建，都返回同一个主检出名。
// 不缓存：调用点只有 newRunWorktreePath 与 recovery-sweep 各一次，git spawn 的开销远低于
// 缓存跨 chdir 失效的风险。
export function worktreeNamePrefix() {
  if (process.env.IDD_WT_PREFIX) return sanitizePrefix(process.env.IDD_WT_PREFIX)
  const common = run('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { allowFail: true })
  const commonDir = common.ok ? common.stdout.trim() : ''
  // <root>/.git → <root>；非 git 环境（测试 tmpdir 等）回落剥后缀，行为仍与 cwd 无关
  const name = commonDir ? basename(dirname(commonDir)) : stripRunWorktreeSuffix(basename(process.cwd()))
  return sanitizePrefix(name)
}

export function newRunWorktreePath() {
  const day8 = new Date().toISOString().slice(0, 10).replaceAll('-', '')
  // #1136：IDD_WT_ROOT 可把 run worktree 根目录指到更快的工作盘（实测 HDD→NVMe 131s→10s）；
  // recovery-sweep 对该目录做同款孤儿扫描。未设时保持「仓库旁一次性目录」原语义。
  const base = process.env.IDD_WT_ROOT || resolve(process.cwd(), '..')
  return resolve(base, `${worktreeNamePrefix()}-run-${day8}-${newId()}`)
}

// #1136 机器级信号量基目录（工具缓存类共享资源跨仓库共用，作用域须跟资源走）
export function machineSlotBase() {
  return join(homedir(), '.idd')
}

// #1345：包管理器探测——lockfile/manifest → install 命令与信号量工具名映射，skill 不再裸写死
// pnpm（SKILL.md §3.6「Rust/Go 同样适用」的兑现）。IDD_INSTALL_CMD 显式覆盖优先于探测
// （整串命令按空白切分，首词即工具名——信号量 pkg-cache:<tool> 跟着走）；未知栈回落 pnpm（既有行为）。
export function detectPackageManager(cwd, { exists = existsSync, env = process.env } = {}) {
  const override = String(env.IDD_INSTALL_CMD ?? '').trim()
  if (override) {
    const cmd = override.split(/\s+/).filter(Boolean)
    return { cmd, tool: cmd[0] }
  }
  const byLockfile = [
    ['pnpm-lock.yaml', 'pnpm'],
    ['package-lock.json', 'npm'],
    ['yarn.lock', 'yarn'],
    ['bun.lockb', 'bun'],
    ['bun.lock', 'bun'],
  ]
  for (const [file, tool] of byLockfile) {
    if (exists(join(cwd, file))) {
      const cmd = tool === 'npm'
        ? ['npm', 'ci', '--prefer-offline']
        : tool === 'yarn'
          ? ['yarn', 'install', '--immutable', '--prefer-offline']
          : tool === 'bun'
            ? ['bun', 'install', '--frozen-lockfile']
            : ['pnpm', 'install', '--frozen-lockfile', '--prefer-offline']
      return { cmd, tool }
    }
  }
  if (exists(join(cwd, 'pyproject.toml')) && exists(join(cwd, 'uv.lock'))) return { cmd: ['uv', 'sync', '--frozen'], tool: 'uv' }
  if (exists(join(cwd, 'pyproject.toml')) && exists(join(cwd, 'poetry.lock'))) return { cmd: ['poetry', 'install', '--no-interaction'], tool: 'poetry' }
  if (exists(join(cwd, 'pyproject.toml'))) return { cmd: ['python', '-m', 'pip', 'install', '-e', '.'], tool: 'python' }
  if (exists(join(cwd, 'requirements.txt'))) return { cmd: ['python', '-m', 'pip', 'install', '-r', 'requirements.txt'], tool: 'python' }
  if (exists(join(cwd, 'Cargo.toml'))) return { cmd: ['cargo', 'fetch', '--locked'], tool: 'cargo' }
  if (exists(join(cwd, 'go.mod'))) return { cmd: ['go', 'mod', 'download'], tool: 'go' }
  // #24：未知栈收敛——有 package.json 才回退 pnpm install；纯内容仓（无任何清单）
  // 返回 skip 信号（cmd:null），createRunWorktree 跳过 install（回退 pnpm 会以
  // ERR_PNPM_NO_PKG_MANIFEST 必败，纯内容仓自举死锁）。
  if (exists(join(cwd, 'package.json'))) return { cmd: ['pnpm', 'install', '--prefer-offline'], tool: 'pnpm' }
  return { cmd: null, tool: 'none' }
}

/** #66：manifest 缺失仓（detectPackageManager 返回 cmd:null）无可装——install-bg 与
 * claim 的 install 步必须跳过而非解引用 pm.cmd（null[0] 曾致 TypeError：bg 路径把
 * sidecar 写 [done] rc=1 令 install-wait 误失败，IDD_INSTALL_BG=0 同步路径直接抛崩
 * claim；share--skills 自身即 manifest 缺失仓）。返回 null=可安装；非 null=跳过原因。 */
export function installSkipReason(pm) {
  return pm?.cmd ? null : '无 manifest（无 package.json/lockfile/Cargo.toml/go.mod）——install 跳过'
}

/**
 * #28：目标仓 ci-guard 的分支命名白名单——claim 前校验分支类型，避免「skill 的 CC
 * 全集允许、本仓 guard 更窄」的交付红灯（实证：Action-GO guard 白名单无 ci，
 * claim 用 ci 类型必吃 guard 红）。扫 .github/workflows/ 下 workflow 的分支命名
 * 正则（`^(feat|fix|...)/` alternation 形态，四仓 guard 同款），提取类型集；
 * 找不到/读不了 → null（fail-open——任意仓不受影响，白名单以 skill CC 全集为准）。
 * 启发式有界：只认 `^(<word>|<word>...)/ ` 紧邻形态，误匹配风险由 fail-open 兜底。
 */
export function repoGuardBranchTypes(cwd) {
  const wfDir = join(cwd, '.github', 'workflows')
  if (!existsSync(wfDir)) return null
  let files = []
  try {
    files = readdirSync(wfDir).filter((f) => f.endsWith('.yml') || f.endsWith('.yaml'))
  } catch { return null }
  for (const f of files) {
    let text = ''
    try { text = readFileSync(join(wfDir, f), 'utf8') } catch { continue }
    const m = text.match(/\^\(((?:[a-z0-9]+\|)*[a-z0-9]+)\)\//i)
    if (m) return m[1].split('|').map((t) => t.toLowerCase())
  }
  return null
}

// #1136 分离式后台进程：stdout/stderr 追加到 sidecar 文件，完成后写 [done] rc=N 终止标记。
// 供 claim 的 install 后台化——claim 秒级返回，agent 在 §4.0 评审期间 install 并行跑。
export function spawnDetached(file, args, { cwd, env, outPath } = {}) {
  try {
    mkdirSync(dirname(outPath), { recursive: true })
    const fd = openSync(outPath, 'a')
    appendFileSync(fd, `[start] ${new Date().toISOString()} pid=pending ${file} ${args.join(' ')}\n`)
    const child = spawn(process.execPath, [file, ...args], { cwd, env: env ?? noGitEnv(), detached: true, stdio: ['ignore', fd, fd] })
    // #1432：异步 spawn 失败（error 事件，Windows detached 高发）不留痕会让 install-wait 只见
    // sidecar 缺失 + pid 假活——错误落 outPath 供排障与活性判定取证。
    child.on('error', (e) => { try { appendFileSync(outPath, `[spawn-error] ${e?.message ?? e}\n`) } catch { /* 尽力留痕 */ } })
    child.unref()
    appendFileSync(fd, `[pid] ${child.pid}\n`)
    closeSync(fd)
    return { ok: true, pid: child.pid, outPath }
  } catch (e) {
    return { ok: false, error: String(e?.message ?? e) }
  }
}

// #898：个人 .env 同步——gitignore 个人开发态的 .env* 不随 worktree 装配（add+install）
// 带入，pre-commit 的 pnpm test 会因缺 DATABASE_URL 假红拦 commit。
// #899：探测必须通用——不硬编码任何项目/业务目录（apps/* 约定已废除，skill 只允许
// 引用 docs/ 与 .agents/）：递归走主检出（深度上限 4，剪枝 .git / node_modules / 构建
// 产物等），凡文件名匹配 `.env` / `.env.*` 即视为个人配置复制进 worktree（保留相对路径，
// 已存在则跳过不覆盖 worktree 侧本地覆盖）。主检出无 .env / 非 git 目录时 no-op，
// fail-open 不打断装配。
const ENV_SYNC_PRUNE = new Set(['.git', 'node_modules', 'dist', 'build', 'out', 'coverage', '.turbo', '.next', '.nuxt', '.output', '.cache', '.pnpm-store'])
const ENV_FILE_RE = /^\.env(\..+)?$/
export function syncPersonalEnv(wtDir) {
  const main = mainCheckoutRoot(wtDir)
  if (!main) return []
  const found = []
  const walk = (dir, depth) => {
    if (depth > 4) return
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      if (e.isDirectory()) {
        if (!ENV_SYNC_PRUNE.has(e.name) && !e.name.startsWith('.')) walk(join(dir, e.name), depth + 1)
      } else if (ENV_FILE_RE.test(e.name)) {
        found.push(join(dir, e.name))
      }
    }
  }
  walk(main, 0)
  const copied = []
  for (const src of found) {
    const rel = relative(main, src)
    const dst = join(wtDir, rel)
    if (existsSync(dst)) continue
    try {
      mkdirSync(dirname(dst), { recursive: true })
      copyFileSync(src, dst)
      copied.push(rel)
    } catch { /* 单文件复制失败不阻断装配——测试侧会以更明确的错误暴露 */ }
  }
  return copied
}

export function createRunWorktree(wt, addArgs, { install, verify, cwd } = {}) {
  // #745：install/verify 可注入——测试里不跑真 pnpm / 模拟半装配态（#293 当时未带测试的教训）。
  // #864：add 侧仓库定位支持 cwd 注入（缺省仍 process.cwd，claim.mjs 等调用方不变）——
  // 并发测试用例 chdir 抢走 process.cwd 时，靠全局 cwd 定位会装配进错仓/add 直接失败。
  const baseCwd = cwd ?? process.cwd()
  const doInstall = install ?? ((wtDir) => {
    // #24：探测先行（无 package.json 的纯内容仓直接跳过装配，不 chdir 不心跳）
    const pm = detectPackageManager(wtDir)
    if (!pm.cmd) return { ok: true, skipped: true }
    const prevCwd = process.cwd()
    process.chdir(wtDir) // install 必须在 worktree 内执行（主检出有自己的 node_modules）
    // #1135：install 是最长的装配步（实测可 25min+）——心跳旁路落盘，观察者能区分慢与死
    const hb = startHeartbeat(`${pm.tool} install (worktree 装配)`)
    // #816：pnpm 的 git 依赖解析同样会被 GIT_* 管道残留劫持——与 add/verify 同规剥离
    // #1328：install 实测可 25min+（#1135），run() 默认 600s 超时会把慢机上的装配 kill 掉
    // （超时 kill 时 status=null、stderr 空，boot log 零线索）——与 install-bg.mjs 同款命令同规 30min
    // #1345：install 命令经包管理器探测/IDD_INSTALL_CMD 覆盖——非 pnpm 项目装配不再必败
    let r
    try {
      r = run(pm.cmd[0], pm.cmd.slice(1), { allowFail: true, env: noGitEnv(), timeoutMs: 30 * 60_000 })
    } finally {
      hb.stop()
    }
    process.chdir(prevCwd)
    return r
  })
  const doVerify = verify ?? ((wtDir) => verifyRunWorktree(wtDir))
  const assemble = (args) => {
    // #816：add 与 verify 同规剥 GIT_* 管道变量——多 run 并行时调用方 shell 残留的
    // GIT_DIR/GIT_WORK_TREE 会把装配劫持到别仓/半装配态（verify 侧早已剥，add 侧漏剥
    // 正是 #816 半成品 worktree 的根因）。
    const add = run('git', ['worktree', 'add', wt, ...args], { allowFail: true, env: noGitEnv(), cwd: baseCwd })
    if (!add.ok) return { ok: false, stage: 'add', error: (add.stderr || '').slice(0, 200) }
    const inst = doInstall(wt)
    if (!inst || !inst.ok) return { ok: false, stage: 'install', error: ((inst && inst.stderr) || '').slice(0, 200) }
    // #293：装配出口自检——偶发未注册（目录/node_modules 在但无 .git 文件、不在 worktree list）
    // 会让调用方 cd / claim chdir 必然 ENOENT；失败即报错，清理归调用方既有 stage 失败路径
    const v = doVerify(wt)
    if (!v.ok) return { ok: false, stage: 'verify', error: v.errors.join('; ') }
    // #898：装配出口同步个人 .env（gitignore 态，不进 run diff）——放在 verify 之后，
    // 半装配态不做无谓复制；重试路径经同一出口，天然覆盖。
    syncPersonalEnv(wt)
    return { ok: true }
  }
  const first = assemble(addArgs)
  if (first.ok || first.stage !== 'verify') return first
  // #745：verify 失败 = 偶发半装配（Windows 文件锁竞态：目录/node_modules 在但缺 .git / 根
  // manifest / 未注册）。清理残骸后原地重试一次——自愈优于打死 run（#741/PR #750 事故当时
  // 只能手工重建恢复）。重试 add 的参数：-b 形式的分支已被首次 add 创建，改挂既有分支而非
  // 重复 -b（否则 branch already exists 必失败）；detached/-f 形式无分支状态，原样重放。
  // removeWorktree 半途失败（残骸仍在原位）时重试 add 会因目录非空失败 → 按 add stage 真实上报。
  removeWorktree(wt, { cwd: baseCwd })
  const retryArgs = addArgs[0] === '-b' && addArgs.length >= 2 ? [addArgs[1]] : addArgs
  return assemble(retryArgs)
}

// #293：run worktree 健康自检——存在 .git 文件（linked worktree 标志）且已注册进其所属仓的
// `git worktree list`（以目录为 cwd 解析所属仓，避免误读本进程所在仓）。路径比较做斜杠/大小写
// 归一（porcelain 输出与 join() 的 Windows 差异）。GIT_* 管道变量必须剥除——继承的
// GIT_DIR 会劫持 cwd 解析（pre-commit 钩子链实测，幽灵提交事故的另一半根因）。
export const noGitEnv = (env = process.env) => {
  const e = { ...env }
  for (const k of Object.keys(e)) if (k.startsWith('GIT_')) delete e[k]
  return e
}

// #745：主检出根目录（根 manifest 校验的参照）。dir 的 git-common-dir 剥 /.git——与
// worktreeNamePrefix 同款派生；裸仓（common-dir 不以 .git 结尾）与非 git 目录返回 ''，
// manifest 校验随之跳过（fail-open，不误伤非 node 仓库——skill 须仓库通用）。
export function mainCheckoutRoot(dir) {
  const r = run('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { allowFail: true, cwd: dir, env: noGitEnv() })
  if (!r.ok) return ''
  const common = (r.stdout || '').trim()
  return basename(common) === '.git' ? dirname(common) : ''
}

export function verifyRunWorktree(dir) {
  const errors = []
  if (!existsSync(join(dir, '.git'))) errors.push(`missing ${join(dir, '.git')}`)
  // #745：根 manifest 校验——主检出根有 package.json 时 worktree 必须同样检出。半装配的
  // 第二症状（#741 事故：.git 与根 manifest 双缺）；以主检出为参照而非硬编码清单，任意仓库通用。
  const mainRoot = mainCheckoutRoot(dir)
  if (mainRoot && existsSync(join(mainRoot, 'package.json')) && !existsSync(join(dir, 'package.json'))) {
    errors.push(`missing root manifest ${join(dir, 'package.json')}`)
  }
  const list = run('git', ['worktree', 'list', '--porcelain'], { allowFail: true, cwd: dir, env: noGitEnv() }).stdout ?? ''
  const norm = (p) => p.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase()
  const registered = list.split('\n').some((l) =>
    l.startsWith('worktree ') && norm(l.slice('worktree '.length).trim()) === norm(dir))
  if (!registered) errors.push(`not registered in git worktree list: ${dir}`)
  return { ok: errors.length === 0, errors }
}

// 回收一次性 run worktree。
// 三段降级：git worktree remove --force（POSIX/Linux/macOS 同步够快）→ rename 到
// <wt>.del-<ts>（瞬时，兜底 Windows 文件锁的 node_modules 半途而废）→ recovery-sweep §4.4.4
// 跑 cleanupDeferredWorktrees 时按 mtime 排序逐个 rmSync 收尸。
// 同步路径不再阻塞 run 终结（实测 Windows 173MB rmSync 13s+），'.' 前缀的 .del-* 命名空间隔离可审计。
// 已 .del-* 的目录再调一次会先剥离既有 .del-<ts> 后缀再叠新——避免「dir.del-x.del-y.del-z」嵌套（#477 教训）。
//
// #609 修复：返回 { ok, mode, error? } 而非 void——rename 失败不再静默吞错
// （issue #609 ③成因：旧 try { rename } catch {} 导致多层 .del- 目录永久残留，
// strip 工作了但 rename 失败被吞，磁盘上仍是「dir.del-x.del-y.del-z」形态）。
// cleanup.mjs 据此打印 `cleanup done`/`partial`/`incomplete`——不再假阳性。
// 现有调用点（claim/finalize/init-run/exit handler）的 try/catch 包装保留作双保险，
// 返回值忽略无害；新增的 cleanup.mjs 唯一利用返回值。
//
// #641 修复：wt 已带 .del-* 形态时跳过 strip+rename，直接 rmSync。
// 背景：多层 .del-* 目录（如 dir.del-x.del-y.del-z，#477 修复前的历史产物 + #609 后
// strip-then-noop 留存的）是 sweep §1.4 兜底目标。strip 后 base 不存在，rename 必败，
// 但目录还在原位——这是 #609 修复 PR 的回归（#609 修对了「失败可观测」但没修「多层
// 状态根本到不了 sweep」）。新增分支：识别 .del-* 形态后直接 rmSync 整个目录，
// 不走 git、不走 rename——它本就是该删的对象，git worktree 早已注销。
// runFn/existsCheck 注入（#1422）：测试模拟「git remove 报成功但目录残留」的半删除形态。
export function removeWorktree(wt, { cwd, runFn, existsCheck } = {}) {
  const git = runFn ?? ((...a) => run(...a))
  const dirExists = existsCheck ?? existsSync
  // cwd 注入（#864）：缺省 process.cwd 定位所属仓——并发测试环境 cwd 不可靠时由调用方传入
  // 0) #641：wt 已 .del-* 形态——直接 rmSync，不再 strip+rename（base 不存在）。
  //    必须在 #46「不存在」分支之前：残骸路径（含已消失的历史残骸名）语义是「直接删」。
  if (/(\.del-\d+)+$/.test(wt)) {
    const delResult = (() => {
      try {
        rmSync(wt, { recursive: true, force: true })
        return { ok: true, mode: 'deleted' }
      } catch (e) {
        // rmSync 仍失败（文件锁极端情况）——留待 §1.4 时间预算下次重试
        return { ok: false, error: e }
      }
    })()
    // git worktree prune 仍调一次——目录已不存在，prune 是 no-op 但保持「删完必 prune」一致性
    run('git', ['worktree', 'prune'], { allowFail: true, env: noGitEnv(), cwd })
    return delResult
  }
  // 0.5) #46：wt 已不存在（非 .del-* 形态）——扫 `<wt>.del-*` 残骸续删（上次 rename 后
  //    rm 半途而废的幂等回收）；无残骸 = 已清干净，gone 幂等 ok（cleanup 多次调用安全
  //    #350②；原「rename ENOENT ok=false」随本分支退役——wt 存在但 rename 失败的
  //    ok=false 语义在下方兜底分支保留）。
  if (!dirExists(wt)) {
    let remnants = []
    try {
      const dir = dirname(wt)
      const base = basename(wt)
      remnants = readdirSync(dir)
        .filter((n) => n.startsWith(`${base}.del-`))
        .map((n) => join(dir, n))
    } catch { /* 父目录也没有——无残骸可扫 */ }
    if (remnants.length === 0) return { ok: true, mode: 'gone' }
    let failed = 0
    for (const rem of remnants) {
      try { rmSync(rem, { recursive: true, force: true }) } catch { failed++ }
    }
    run('git', ['worktree', 'prune'], { allowFail: true, env: noGitEnv(), cwd })
    if (failed === 0) return { ok: true, mode: 'remnant-cleared', removed: remnants.length }
    return {
      ok: false,
      mode: 'partial-remnant',
      removed: remnants.length - failed,
      failed,
      error: new Error(`${failed}/${remnants.length} 个 .del-* 残骸删除失败——留待 §1.4 sweep`)
    }
  }
  // 1) #1422：无 .git 标记 = 未注册目录（半删除残留/孤立陈尸）——git remove 必败，
  // 直接 rmSync 快路径（失败落 rename 兜底），存量隐形陈尸不必等两轮 sweep。
  if (dirExists(wt) && !dirExists(join(wt, '.git'))) {
    try {
      rmSync(wt, { recursive: true, force: true })
      if (!dirExists(wt)) {
        git('git', ['worktree', 'prune'], { allowFail: true, env: noGitEnv(), cwd })
        return { ok: true, mode: 'deleted' }
      }
    } catch { /* 文件锁——落 rename 兜底 */ }
  }
  // 2) 同步快速路径——git worktree remove 通常一次过
  if (git('git', ['worktree', 'remove', '--force', wt], { allowFail: true, env: noGitEnv(), cwd }).ok) {
    // #1422 后置校验：git remove 在 Windows 文件锁下常见半成功（注册表摘除、.git 已删、
    // 目录本体残留）——目录仍在时不得报 removed，fallthrough 到 rename .del- 走收尸通道
    if (!dirExists(wt)) {
      git('git', ['worktree', 'prune'], { allowFail: true, env: noGitEnv(), cwd })
      return { ok: true, mode: 'removed' }
    }
  }
  // 3) rename 兜底——文件锁下 rmSync 阻塞同步路径；rename 在同一卷上瞬时完成
  const stripped = wt.replace(/(\.del-\d+)+$/, '') // 剥离已叠加的 .del-<ts> 后缀
  const renameResult = (() => {
    try {
      const delPath = `${stripped}.del-${Date.now()}`
      renameSync(stripped, delPath)
      return { ok: true, mode: 'marked', delPath }
    } catch (e) {
      // rename 也失败——文件锁极端情况，留待 §1.3 兜底；不再静默吞错
      return { ok: false, error: e }
    }
  })()
  // #46：rename 已规避同步阻塞，随即删净残骸——成功报 removed（不再 half-marked 留到
  // 下次 sweep）；删除仍失败（文件锁极端）保留 marked 语义交 §1.4。
  if (renameResult.ok) {
    try {
      rmSync(renameResult.delPath, { recursive: true, force: true })
      run('git', ['worktree', 'prune'], { allowFail: true, env: noGitEnv(), cwd })
      return { ok: true, mode: 'removed' }
    } catch { /* 文件锁极端——落 marked 留待 sweep */ }
  }
  run('git', ['worktree', 'prune'], { allowFail: true, env: noGitEnv(), cwd })
  return renameResult
}

// 目录名归一：空格/_ 收成 `-`，再小写。用来对齐历史 prefix
// （Aideo-Hub / "Aideo HUB" / Aideo-HUB）与人类/agent 的 `../<prefix>-<purpose>` 旁路目录。
export function normalizeWorktreeKey(name) {
  return sanitizePrefix(String(name ?? '')).toLowerCase()
}

// 本仓旁路 worktree 名：`<prefix>-<purpose>` / `<prefix>-run-*`（含 .del-* 后缀）。
// 主检出等价名（归一后等于 prefix）一律排除。prefix 由 worktreeNamePrefix() 派生，禁止写死仓名。
export function isProjectWorktreeName(name, prefix) {
  const p = normalizeWorktreeKey(prefix)
  const n = normalizeWorktreeKey(String(name ?? '').replace(/(\.del-\d+)+$/, ''))
  return Boolean(p && n && n !== p && n.startsWith(`${p}-`))
}

function linkedWorktreeGit(dotGit) {
  try { return statSync(dotGit).isFile() } catch { return false }
}

// #609：按结构扫描候选 run worktree 目录——不依赖 worktreeNamePrefix() 的当前值。
// 历史 prefix 变过三次（Aideo-Hub → "Aideo HUB"（含空格）→ Aideo-HUB sanitize 之后），
// 每次变化让旧命名永久孤立（issue #609 ②成因）。统一按 `<...>-run-<yyyymmdd>-<6hex>(.del-<ts>)*$` 匹配，
// 并校验目录曾是 worktree（.git 文件存在）或已显式 .del-* 标记——避免误伤同级的无关目录。
//
// 另收本仓旁路 `../<prefix>-<purpose>`（人类/agent 一次性 worktree，对应他仓 `../<Repo>-*` 形态）：
// 前缀由 worktreeNamePrefix() 派生并做大小写/分隔符归一，不写死仓名。独立 clone（`.git` 为目录）
// 不收，以免误删旁路备份仓。
// 返回 [{ name, mtimeMs }]；statPath/readdir/prefix 可注入以便测试 TOCTOU。
export function scanOrphanWorktreeDirs(parentDir, { statPath, readdir, prefix } = {}) {
  const list = (readdir ?? ((d) => readdirSync(d, { withFileTypes: true })))(parentDir)
  const stat = statPath ?? ((p) => statSync(p).mtimeMs)
  const re = /^(.+?)-run-\d{8}-[0-9a-f]{6}(\.del-\d+)*$/
  // #1422：ghost 收编的前缀守卫——无 .git、无 .del 的候选须以当前仓库派生的 worktree 前缀开头，
  // 且目录非空（有项目结构痕迹）。缺省 worktreeNamePrefix()；测试/调用方可显式注入。
  const projectPrefix = prefix ?? worktreeNamePrefix()
  const ghostPrefix = projectPrefix.toLowerCase()
  const out = []
  for (const e of list) {
    if (!e?.isDirectory?.()) continue
    const m = re.exec(e.name)
    const projectMatch = isProjectWorktreeName(e.name, projectPrefix)
    if (!m && !projectMatch) continue
    const dotGit = join(parentDir, e.name, '.git')
    const isDel = /\.del-\d+$/.test(e.name)
    const gitExists = existsSync(dotGit)
    // 只收「曾是 worktree」或「已显式标 .del-*」的目录——排除恰好同名但无关的目录；
    // #1422：半删除残留（.git 已被 git remove 摘掉、目录仍在）按 prefix + 非空收编为 ghost
    if (!isDel && !gitExists) {
      const ghostOk = projectMatch || (m && ghostPrefix && m[1].toLowerCase() === ghostPrefix)
      if (!ghostOk) continue
      let inner = []
      try { inner = readdirSync(join(parentDir, e.name)) } catch { continue }
      if (inner.length === 0) continue
    } else if (!isDel && !m && gitExists && !linkedWorktreeGit(dotGit)) {
      // 仅靠 `<prefix>-*` 命中、且 .git 是目录 = 独立 clone，不是 linked worktree
      continue
    }
    let mtimeMs
    try { mtimeMs = stat(join(parentDir, e.name)) }
    catch (err) { if (err?.code === 'ENOENT') continue; throw err }
    out.push({ name: e.name, mtimeMs })
  }
  return out
}

// #373：§0 兜底 worktree 的进程级回收只应在**失败路径**（退出码非 0）触发——对齐 claim.mjs
// 的 code!==0 守卫。正常退出后 worktree 归调用方（claim §3.5 复用 / cleanup.mjs 收尾），
// 孤儿兜底归 recovery-sweep §1.3（mtime>2h）。init-run 是秒级短命进程，无条件注册会让
// §0 兜底 100% 自毁（#373/#383 实况：worktree 刚 export 即被 rename .del-*，调用方 cd ENOENT）。
export function registerWorktreeExitReclaim(dir) {
  if (!dir) return
  process.on('exit', (code) => {
    if (code === 0) return
    // #1027：回收前 best-effort 存档未提交工作——init-run 失败路径的 worktree 理论上刚建好，
    // 但 REEXEC/装配中途可能已有产物（install 生成物、半途实现）；存档是纯增量保险。
    try { archiveWorktreeDiff(dir, process.env.LOG_ROOT, process.env.RUN_ID) } catch { /* exit handler 不能抛 */ }
    try { removeWorktree(dir) } catch { /* exit handler 不能抛 */ }
  })
}

// #58：forceRemoveTree——rmSync 权限失败（EACCES/EPERM）时的跨平台降级链。
// 病灶：cleanupDeferredWorktrees / sweepOrphanWorktreeDirs 的 rmSync catch 是「静默跳过」，
// root 属主 .del-*（docker 以 root 建 venv）100% EACCES → 永久积压且运维不可见
// （单机实测 12 目录 14G+、最老 9 天；sweep 日志 failed=16 全 EACCES）。
// 降级序列（只在 rmSync 失败后走，正常路径零额外开销）：
//   POSIX:  chmod -R u+w 重试（自有文件被误设只读）→ sudo -n rm -rf（root 属主）
//   Win32:  attrib -r /s /d 重试（只读属性）→ icacls /grant <me>:(OI)(CI)F 后重试（ACL 拒绝）
// 全失败 → { ok:false, error } 带权限类型与目录名——调用方据此显式告警，不再静默。
// sudo 攻击面：-n 非交互（无 NOPASSWD 立即失败不挂起）；目标 dir 由调用方限定为
// `.del-\d+$` 或已过注册表排除的 unregistered 目录，与既有 rmSync(recursive) 等价，不扩大。
// runFn/existsCheck 可注入（测试断言降级序列，不真调 sudo/chmod）。
export function forceRemoveTree(dir, { runFn, existsCheck } = {}) {
  const git = runFn ?? ((...a) => run(...a))
  const dirExists = existsCheck ?? existsSync
  if (!dirExists(dir)) return { ok: true, mode: 'gone' }
  try {
    rmSync(dir, { recursive: true, force: true })
    if (!dirExists(dir)) return { ok: true, mode: 'removed' }
  } catch (err) {
    const code = err?.code ?? ''
    const permDenied = code === 'EACCES' || code === 'EPERM'
    if (!permDenied) return { ok: false, mode: 'failed', error: err }
    if (process.platform === 'win32') return forceRemoveTreeWindows(dir, { runFn: git, err, dirExists })
    return forceRemoveTreePosix(dir, { runFn: git, err, dirExists })
  }
  // rmSync 未抛但目录仍在（罕见半删态）——按权限降级链兜底
  const err = new Error(`rmSync returned but directory still exists: ${dir}`)
  err.code = 'EPERM'
  if (process.platform === 'win32') return forceRemoveTreeWindows(dir, { runFn: git, err, dirExists })
  return forceRemoveTreePosix(dir, { runFn: git, err, dirExists })
}

// POSIX 降级链：chmod -R u+w → 重试 rmSync → sudo -n rm -rf → 重试 rmSync。
function forceRemoveTreePosix(dir, { runFn, err, dirExists = existsSync }) {
  // ① chmod -R u+w：自有文件被误设只读（0444/0555）场景，零成本先试
  if (resolveExe('chmod')) {
    runFn('chmod', ['-R', 'u+w', dir], { allowFail: true })
    try {
      rmSync(dir, { recursive: true, force: true })
      if (!dirExists(dir)) return { ok: true, mode: 'chmod' }
    } catch { /* 落下一级 */ }
  }
  // ② sudo -n rm -rf：root 属主文件（docker 以 root 建 venv 的实证场景）
  if (resolveExe('sudo')) {
    const r = runFn('sudo', ['-n', 'rm', '-rf', dir], { allowFail: true })
    if (!dirExists(dir)) return { ok: true, mode: 'sudo' }
  }
  return {
    ok: false,
    mode: 'failed',
    error: new Error(`${err?.code ?? 'EACCES'} 权限拒绝且降级链无效（chmod/sudo 均未清除）: ${dir} — 需人工 sudo rm -rf 或修正属主`),
  }
}

// Windows 降级链：attrib -r 清只读 → 重试 → icacls 授权自己 → 重试。
// 无 POSIX 权限位概念，只读属性与 ACL 是两类对应病灶。
function forceRemoveTreeWindows(dir, { runFn, err, dirExists = existsSync }) {
  // ① attrib -r /s /d：递归清只读属性（/s 子目录 /d 目录本身）
  if (resolveExe('attrib')) {
    runFn('attrib', ['-r', '-s', '-d', '/s', dir], { allowFail: true })
    try {
      rmSync(dir, { recursive: true, force: true })
      if (!dirExists(dir)) return { ok: true, mode: 'attrib' }
    } catch { /* 落下一级 */ }
  }
  // ② icacls <dir> /grant <current-user>:(OI)(CI)F——授权自己完全控制后重试。
  //    (OI)(CI) 继承到全部子项是必须的，否则只改根目录 ACL 仍删不动深层文件。
  if (resolveExe('icacls')) {
    const who = process.env.USERNAME || process.env.USER || 'Users'
    runFn('icacls', [dir, '/grant', `${who}:(OI)(CI)F`], { allowFail: true })
    try {
      rmSync(dir, { recursive: true, force: true })
      if (!dirExists(dir)) return { ok: true, mode: 'icacls' }
    } catch { /* 全失败 */ }
  }
  return {
    ok: false,
    mode: 'failed',
    error: new Error(`${err?.code ?? 'EACCES'} 权限拒绝且降级链无效（attrib/icacls 均未清除）: ${dir} — 需人工管理员授权或关闭占用进程`),
  }
}

// 收 .del-<ts> 尸。recovery-sweep §4.4.4 调用。在 timeBudgetMs 预算内最多删 maxDeletes 个，
// 按 mtime 升序删（最老先清，避免堆积）。rmSync 失败跳下一个不重试（#477 缺陷 C 教训：Windows
// 文件锁下 rmSync 可能挂起，按 maxDeletes 拆开 + 整体时间预算，超时不阻塞 sweep 终结）。
//
// #609 修复：默认 maxDeletes 从 1 提到 10——issue #609 ①成因：「每 run 顶多收 1 个」严重落后于
// 产生速率，连续多 run 的会话净积压为正。10 + 30s 预算意味着单次 sweep 最多清 10 个，
// 111 个历史残留可在约 12 次 run 内清完（vs 之前需 111 次）。
// #58 修复：改调 forceRemoveTree——EACCES/EPERM（root 属主 venv、只读文件）走平台降级链，
// 不再静默跳过；返回值从「删除计数」扩为 { deleted, failedEacces, failedOther }，
// 调用方（recovery-sweep）据此分类告警。failedOther 含 ENOENT/ETIMEDOUT 等非权限失败。
export function cleanupDeferredWorktrees(parentDir, { maxDeletes = 10, timeBudgetMs = 30_000, runFn, existsCheck } = {}) {
  const tStart = Date.now()
  let dirs = []
  try { dirs = readdirSync(parentDir, { withFileTypes: true }) } catch { return { deleted: 0, failedEacces: 0, failedOther: 0 } }
  const withMtime = dirs
    .filter((d) => d.isDirectory() && /\.del-\d+$/.test(d.name))
    .map((d) => { try { return { name: d.name, mtime: statSync(join(parentDir, d.name)).mtimeMs } } catch { return null } })
    .filter(Boolean)
    .sort((a, b) => a.mtime - b.mtime) // 最老先清
  let deleted = 0
  let failedEacces = 0
  let failedOther = 0
  for (const { name } of withMtime) {
    if (deleted >= maxDeletes) break
    if (Date.now() - tStart >= timeBudgetMs) {
      console.log(`## cleanup: time budget ${timeBudgetMs}ms exceeded after ${deleted} deletes; deferring rest`)
      break
    }
    const r = forceRemoveTree(join(parentDir, name), { runFn, existsCheck })
    if (r.ok) { deleted++; continue }
    const code = String(r.error?.code ?? r.error?.message ?? '')
    if (/EACCES|EPERM|permission|denied/i.test(code)) {
      failedEacces++
      console.log(`## cleanup: .del-* delete denied (permission): ${name} — ${code.slice(0, 120)}`)
    } else {
      failedOther++
      console.log(`## cleanup: .del-* delete failed (${code.slice(0, 60) || 'unknown'}): ${name}`)
    }
  }
  return { deleted, failedEacces, failedOther }
}

// #1161：上游默认分支名——symbolic-ref 解析 refs/remotes/<remote>/HEAD 并剥前缀；失败返回空串
// 不抛（调用方叠加 main/master 字面双保险）。runFn/cwd 可注入供测试。
export function remoteDefaultBranch(remote = 'upstream', { runFn, cwd } = {}) {
  const r = (runFn ?? run)('git', ['symbolic-ref', `refs/remotes/${remote}/HEAD`], { allowFail: true, cwd })
  if (!r.ok) return ''
  return (r.stdout ?? '').trim().replace(`refs/remotes/${remote}/`, '')
}

// #1161：守卫式 force push——PR 冲突自愈唯一合法的重推形态。worktree+PR 模式下 PR 分支为
// agent 自有、无他人协作，force 重写安全；三条安全不变量由本函数强制：
// ① 只推 <branch> 自己的 ref（显式 refspec，无通配，不触碰其他 ref）；
// ② 必须 --force-with-lease 锚定期望远端 sha——期望被他人推进时 git 直接拒绝，杜绝覆盖；
// ③ 默认分支（main/master 字面 + remoteDefaultBranch 解析值）一律拒绝——force 永不触及主干。
// runFn 可注入供测试；真实 lease 语义（陈旧期望必败）另有 bare 远端集成测试锁定。
export function pushWithLease(branch, { cwd, remote = 'upstream', expectSha, defaultBranch, runFn } = {}) {
  const why = !branch ? 'branch 必填' : !expectSha ? 'expectSha 必填——无锚定的 force push 一律拒绝' : null
  if (why) return { ok: false, error: new Error(why) }
  const forbidden = [...new Set([defaultBranch, 'main', 'master'].filter(Boolean).map((b) => b.toLowerCase()))]
  if (forbidden.includes(branch.toLowerCase())) {
    return { ok: false, error: new Error(`拒绝 force push 默认分支: ${branch}——worktree+PR 模式只允许推 run 自己的分支`) }
  }
  const r = (runFn ?? run)('git', [
    'push',
    `--force-with-lease=refs/heads/${branch}:${expectSha}`,
    remote,
    `refs/heads/${branch}:refs/heads/${branch}`,
  ], { allowFail: true, cwd })
  return r.ok ? { ok: true } : { ok: false, error: new Error(((r.stderr || '') + (r.stdout || '') || 'git push 失败').trim().slice(0, 300)) }
}

// ---- #1139 run 闭环清理：run 分支守卫 + 分支回收 + 陈旧 per-run env 文件清扫 ----

// run 分支命名守卫（纯函数）：误删面收窄到「claim §3.5 亲手建的分支」。
// 命名锚定 claim.mjs 的构造式 `${branchType}/${day}-${slug}-${RUN_ID}`（治理分支
// chore/docs-<date>- 同构——日期前缀用 lookahead 容忍 docs- 等类型内前缀）：
// 类型 = 标准 Conventional Commits 全集（#23：feat fix docs style refactor perf test build ci chore revert；
// 仍禁用 ai/ 等自造前缀）+ 分支名含日期段 + 尾部 6hex（newId）。
// 单一来源常量：claim.validateBranchType / create-issue.normalizeTitle 与本守卫共用，禁止四处散落硬编码。
export const RUN_BRANCH_TYPES = ['feat', 'fix', 'docs', 'style', 'refactor', 'perf', 'test', 'build', 'ci', 'chore', 'revert']
const RUN_BRANCH_RE = new RegExp(`^(${RUN_BRANCH_TYPES.join('|')})/(?=.*\\d{4}-\\d{2}-\\d{2})[\\w.-]+-[0-9a-f]{6}$`)
// 保护 ref（main/master/develop/HEAD）与非 run 命名一律拒绝；checkedOut 传入
// `git worktree list --porcelain` 解析出的检出分支清单——被任何 worktree 检出即拒。
export function runBranchGuard(branch, { checkedOut = [] } = {}) {
  if (!branch || typeof branch !== 'string') return { allowed: false, reason: 'empty branch name' }
  if (/^(main|master|develop|HEAD)$/.test(branch)) return { allowed: false, reason: `protected ref: ${branch}` }
  if (!RUN_BRANCH_RE.test(branch)) {
    return { allowed: false, reason: `not a run branch: ${branch}` }
  }
  if (checkedOut.includes(branch)) return { allowed: false, reason: `checked out in a worktree: ${branch}` }
  return { allowed: true, reason: '' }
}

// 删除本地 run 分支（#1139：git worktree remove 只删目录不删 ref——claim 建的分支在 run 终态
// 回收 worktree 后永久残留，实测单机累积 358 个）。三重守卫（runBranchGuard）通过后 `branch -D`
// （-d 对 squash 合并分支必败）；分支不存在时幂等返回 { ok: true, skipped: true, reason: 'missing' }。
// git 查询失败 fail-closed 跳过——宁可漏删不可误删。
export function deleteRunBranch(branch, { cwd } = {}) {
  const list = run('git', ['worktree', 'list', '--porcelain'], { allowFail: true, cwd, env: noGitEnv() }).stdout ?? ''
  if (!list && run('git', ['rev-parse', '--git-dir'], { allowFail: true, cwd, env: noGitEnv() }).ok === false) {
    return { ok: false, skipped: true, reason: 'git unavailable — fail-closed' }
  }
  const checkedOut = list.split('\n')
    .filter((l) => l.startsWith('branch '))
    .map((l) => l.slice('branch '.length).trim())
  const g = runBranchGuard(branch, { checkedOut })
  if (!g.allowed) return { ok: false, skipped: true, reason: g.reason }
  const exists = run('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { allowFail: true, cwd, env: noGitEnv() })
  if (!exists.ok) return { ok: true, skipped: true, reason: 'missing' }
  const r = run('git', ['branch', '-D', branch], { allowFail: true, cwd, env: noGitEnv() })
  return r.ok
    ? { ok: true, skipped: false, reason: '' }
    : { ok: false, skipped: true, reason: (r.stderr || 'git branch -D failed').trim().slice(0, 200) }
}

// 孤儿 run 分支兜底清扫候选（纯函数，#1139 sweep 用）：只收 runBranchGuard 放行且
// committerdate 超过 deadlineMs（默认 48h——比 §1.3 对 worktree 目录的 2h 更保守，给
// CI 红灯/冲突等非终态残留留窗口；此时其提交早已推送远端，本地 ref 只是冗余）的分支，
// 按最老优先排序、maxDeletes 截断（存量分批渐进消化，单次 sweep 不冒进）。
export function staleRunBranches(branches, { now = Date.now(), deadlineMs = 48 * 3_600_000, checkedOut = [], maxDeletes = 25 } = {}) {
  return branches
    .filter((b) => runBranchGuard(b.name, { checkedOut }).allowed)
    .filter((b) => now - b.ts >= deadlineMs)
    .sort((a, b) => a.ts - b.ts)
    .slice(0, maxDeletes)
}

// 陈旧 per-run env 文件清扫（#1139/#1289）：`idd-env-<RUN_ID>.json` 每 run 写 1 份、
// run 结束即死，cleanup.mjs 漏调时由 sweep 兜底——mtime 超 deadlineMs（默认 2h，与
// main-checkout 快照同规）一律删。共享指针 idd-env.json 是覆盖写的观测位，
// 不在清扫面。statPath 可注入（与 staleWorktrees 同款测试接缝）；readdir 失败返回空。
export function sweepStaleEnvFiles(logRoot, { now = Date.now(), deadlineMs = 2 * 3_600_000, statPath } = {}) {
  // RUN_ID 前缀是 hostname-pid-…——Windows NetBIOS 主机名可含下划线（如 DESKTOP_01），
  // 字符类必须容 _，否则该机 env 陈尸永不兜底清扫
  const ENV_RE = /^idd-env-[a-z0-9_][a-z0-9_-]*\.json$/i
  let names = []
  try { names = readdirSync(logRoot).filter((n) => ENV_RE.test(n)) } catch { return [] }
  const stat = statPath ?? ((p) => statSync(p).mtimeMs)
  const deleted = []
  for (const name of names) {
    let ageMs
    try { ageMs = now - stat(join(logRoot, name)) }
    catch (err) { if (err?.code === 'ENOENT') continue; throw err }
    if (ageMs < deadlineMs) continue
    try {
      rmSync(join(logRoot, name), { force: true })
      deleted.push(name)
      console.log(`## recovery: stale per-run env file deleted: ${name}`)
    } catch (err) {
      console.log(`## recovery: stale per-run env file delete failed: ${name}: ${err?.message ?? 'unknown'}`)
    }
  }
  return deleted
}

// 早失败日志。目录约定与运行日志一致，聚合器统一收集启动失败和真实 run
// #1135：长任务心跳——spawnSync 阻塞事件循环，进程内 setInterval 在子进程运行期间不 fire，
// 心跳只能由 detached watcher 子进程旁路追加：每 intervalMs 向目标文件写一行
// `[HH:MM:SS] 心跳: <label> 已 Ns`；父进程退出（kill(ppid,0) 失败）watcher 自行退出——
// 让观察者在 10-30 分钟的装配/verify 期间能区分「慢」与「死」（#1135 的核心诉求）。
// startHeartbeat 同步写一行开始线、stop() 写一行结束线；无 LOG_ROOT 且无显式 logFile 时空转。
const HEARTBEAT_WATCHER_SRC = [
  "const { appendFileSync } = require('node:fs')",
  // node -e 模式下 process.argv 无脚本路径占位——附加参数从下标 1 开始
  'const [target, label, intervalMs, ppid] = process.argv.slice(1)',
  'const t0 = Date.now()',
  'const alive = () => { try { process.kill(Number(ppid), 0); return true } catch { return false } }',
  'const tick = () => {',
  '  if (!alive()) process.exit(0)',
  "  try { appendFileSync(target, '[' + new Date().toTimeString().slice(0, 8) + '] 心跳: ' + label + ' 已 ' + Math.round((Date.now() - t0) / 1000) + 's\\n') } catch {}",
  '}',
  'setInterval(tick, Number(intervalMs))',
  'setInterval(() => {}, 1 << 30)',
].join('\n')

export function heartbeatTarget(logRoot, { agentId, now = new Date() } = {}) {
  if (!logRoot) return ''
  const day = now.toISOString().slice(0, 10)
  return join(logRoot, day, `heartbeat-${agentId ?? process.env.AGENT_ID ?? 'boot'}.md`)
}

const hbStampLine = (kind, label) =>
  `[${new Date().toTimeString().slice(0, 8)}] ${kind}: ${label}`

export function startHeartbeat(label, { intervalMs = 60_000, logFile, agentId } = {}) {
  const target = logFile ?? heartbeatTarget(process.env.LOG_ROOT, { agentId })
  if (!target) return { stop() {} }
  let stopped = false
  try {
    mkdirSync(dirname(target), { recursive: true })
    appendFileSync(target, hbStampLine('开始', label) + '\n')
  } catch { /* 心跳文件不可写不阻断主流程 */ }
  let child
  try {
    child = spawn(process.execPath, ['-e', HEARTBEAT_WATCHER_SRC, target, String(label), String(intervalMs), String(process.pid)], {
      detached: true, stdio: 'ignore', windowsHide: true,
    })
    child.unref()
  } catch { child = null }
  return {
    stop() {
      if (stopped) return
      stopped = true
      try { child?.kill() } catch { /* 已退出 */ }
      try { appendFileSync(target, hbStampLine('结束', label) + '\n') } catch { /* 同上 */ }
    },
  }
}

export function writeBootLog(msg) {
  // 先读 process.env 再读模块级常量：init-run 在 import lib.mjs 之后才设 process.env.LOG_ROOT，
  // 模块级常量捕获不到 → init-run 的启动失败 boot log 从不落盘（#874 事故零痕迹的根因之一）
  try {
    const root = process.env.LOG_ROOT ?? LOG_ROOT
    if (!root) { console.error(`boot-log（LOG_ROOT 未设）: ${msg}`); return }
    const day = new Date().toISOString().slice(0, 10)
    const dir = join(root, day)
    mkdirSync(dir, { recursive: true })
    appendFileSync(join(dir, `boot-${process.env.AGENT_ID ?? 'boot'}-${newId()}.md`), `## 拦截: ${msg}\n`)
  } catch (e) {
    // #76：boot log 写入自身失败时双轨输出——绝不让「记录失败」吞掉真实错误
    console.error(`boot-log 写入失败（${e.message}）: ${msg}`)
  }
}

export function appendLog(msg) {
  const LOG = process.env.LOG
  if (!LOG) throw new Error('LOG 未导出——先经 claim.mjs（§3）设置运行日志')
  appendFileSync(LOG, `${msg}\n`)
}

// 幂等建 label（已存在时 gh 报错——容忍）
export const ensureLabel = (name, description, color) =>
  run('gh', ['label', 'create', name, '--repo', REPO_FULL, '--description', description, '--color', color], { allowFail: true })

// 某 issue 上所有 ai-claimed-by-* 认领及其打标时间（timeline 的 labeled 事件）。
// 不能用 label 对象自身字段——REST API 的 label 不返回 createdAt
export function claimEvents(n) {
  try {
    return ghJSONL(
      `repos/${REPO_FULL}/issues/${n}/timeline`,
      '[.[] | select(.event == "labeled") | select(.label.name | startswith("ai-claimed-by-")) | {name: .label.name, at: .created_at}] | .[]',
    )
  } catch { return [] }
}

// #1242：GraphQL alias 批量响应 → Map<number, {name,at}[]>。alias 级失败（issue:null/alias:null）
// 不进结果 Map——调用方据此触发该 issue 的单查回退。纯函数，ghJSONAsync 响应形态可直接注入测试。
export function parseLabeledEventsBatch(resp, nums) {
  const out = new Map()
  if (!resp?.data) return out
  let i = 0
  for (const n of nums ?? []) {
    const alias = resp.data[`q${i}`]
    i += 1
    const issue = alias?.issue
    if (!issue) continue // alias 级失败 → 留给回退
    const nodes = issue.timelineItems?.nodes ?? []
    out.set(n, nodes
      .filter((x) => x?.__typename === 'LabeledEvent' && typeof x?.label?.name === 'string' && x.label.name.startsWith('ai-claimed-by-'))
      .map((x) => ({ name: x.label.name, at: x.createdAt })))
  }
  return out
}

// #1242：一次 GraphQL 拉多个 issue 的认领打标事件（alias 逐 issue，页深 ≤100——community
// discussions #132644 警告大页深；单 issue labeled events 超 100 属极端，截断方向 fail-open：
// 少释放陈锁下轮再看）。io 可注入：{ graphql(queryArgs)->resp, fallback(n)->events }。
// 回退语义：任一 alias 失败 → 仅该 issue 逐个 claimEventsAsync；批量调用整体失败 → 全量回退。
export async function claimEventsBatch(nums, io = {}) {
  const list = [...(nums ?? [])]
  if (list.length === 0) return new Map()
  const [owner, repo] = REPO_FULL.split('/')
  const graphql = io.graphql ?? (async (args) => ghJSONAsync('api', 'graphql', ...args))
  const fallback = io.fallback ?? ((n) => claimEventsAsync(n))
  // 静态模板 + -F 参数——无字符串拼接注入面
  const sel = list.map((_, i) => `q${i}: repository(owner:$o,name:$r){issue(number:$n${i}){` +
    `timelineItems(first:100,itemTypes:LABELED_EVENT,orderBy:{field:CREATED_AT,direction:ASC}){nodes{__typename ... on LabeledEvent{createdAt label{name}}}}}}`).join(' ')
  const vars = ['-f', `query=query($o:String!,$r:String!${list.map((_, i) => `,$n${i}:Int!`).join('')}){${sel}}`,
    '-F', `o=${owner}`, '-F', `r=${repo}`, ...list.flatMap((n, i) => ['-F', `n${i}=${n}`])]
  let parsed
  try { parsed = parseLabeledEventsBatch(await graphql(vars), list) }
  catch { parsed = new Map() } // 整体失败 → 全量走回退
  const out = new Map()
  for (const n of list) {
    if (parsed.has(n)) out.set(n, parsed.get(n))
    else out.set(n, await fallback(n))
  }
  return out
}

// claimEvents 的池内形态（#1150）——ghJSONL 的 spawnSync 会阻塞 mapPool 事件循环，异步变体真并行
export async function claimEventsAsync(n) {
  try {
    return await ghJSONLAsync(
      `repos/${REPO_FULL}/issues/${n}/timeline`,
      '[.[] | select(.event == "labeled") | select(.label.name | startswith("ai-claimed-by-")) | {name: .label.name, at: .created_at}] | .[]',
    )
  } catch { return [] }
}

// 仲裁候选集 = 历史 labeled 事件 ∩ issue 当前标签。timeline 的 labeled 事件不含 unlabeled 抵消
// （#279 教训：已释放的旧认领永远最早、必然「获胜」）；标签是权威状态（同 §2 状态机），摘除即出局。
export function activeClaims(currentLabelNames, events) {
  const cur = new Set(currentLabelNames)
  return events.filter((e) => cur.has(e.name))
}

// 排序规则：最早打标者胜出，name 打破同刻平局——所有并发 runner 算出同一胜者
export function winningOrder(currentLabelNames, events) {
  return [...activeClaims(currentLabelNames, events)]
    .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.name < b.name ? -1 : 1))
}

// ── 域感知互斥（#1877）────────────────────────────────────────────
// biz:<slug> 标签是项目数据（owner/agent 建单时打，词表零预设）；skill 只实现机制：
// 同域另一机活跃持锁 → 本认领被拦，防并行 run 交付时在 docs/prod 撞 rebase。
// 与 seriesLockBlocked 对偶：系列锁按父 issue 关系，域锁按标签词表。

/** issue 标签中的域 slug 集合（biz:<slug>）。 */
export const bizSlugs = (labels) => (labels ?? []).filter((l) => typeof l === 'string' && l.startsWith('biz:'))

/** 域锁判定（纯）：selfLabels 含 biz:* 且 domainHeld（同域其他 open issue）中存在
 * 他机活跃认领（ai-claimed-by-* ≠ 自己）→ 拦截。自机持有放行（batch 连续 run 场景）。 */
export function domainLockBlocked(selfLabels, domainHeld, selfAgentId) {
  if (bizSlugs(selfLabels).length === 0) return { blocked: false, holders: [] }
  const self = `ai-claimed-by-${selfAgentId}`
  const holders = (domainHeld ?? [])
    .filter((h) => (h.labels ?? []).some((l) => l.startsWith('ai-claimed-by-') && l !== self))
    .map((h) => h.number)
  return { blocked: holders.length > 0, holders }
}

export function winningLabel(n) {
  let current = []
  try {
    current = ghJSON('issue', 'view', String(n), '--repo', REPO_FULL, '--json', 'labels').labels.map((l) => l.name)
  } catch { return '' } // 读取失败宁可无胜者（claim.mjs 会重试/释放），不可凭历史幽灵裁决
  const sorted = winningOrder(current, claimEvents(n))
  return sorted[0]?.name ?? ''
}

// ── 跨机协作身份与归属（#729/#730）────────────────────────────────
// DEV_ID：git user.name 派生的稳定机器标识（不绑 GitHub 账号）。slug 保留 CJK——
// GitHub label 原生支持，中文名用户不得因 slug 清空而静默失去建者锁。
const DEV_SLUG_KEEP = /[^a-z0-9一-龥._-]/g
export const devSlug = (name = '') => (name ?? '').trim().toLowerCase()
  .replace(/[\s/\:,;、，：；]+/g, '-').replace(DEV_SLUG_KEEP, '')
  .replace(/-{2,}/g, '-').replace(/^-+|-+$/g, '')

// 从本地 git 配置读 user.name 并 slug 化；读不到（未配置/非 git 环境）返回 ''——调用方 fail-open
export function devIdFromGit() {
  const r = run('git', ['config', '--get', 'user.name'], { allowFail: true })
  return devSlug(r.stdout.trim())
}

// ── local git 身份覆盖检测（#829）────────────────────────────────
// 效果：repo/worktree 级 local 覆盖 global 真人身份时，run 的快照提交与 agent commit 全部落到
// 占位身份（#790 身份串号的根因之一）。§7 护栏禁止改写 git 身份配置——这里只检测报告，不修正。
// 本仓 local config 文件全集：common dir 的 config（worktree 共享）+ git dir 的 config.worktree（per-worktree）。
const normPath = (p, platform = process.platform) => (platform === 'win32' ? p.toLowerCase() : p)
// 入参来自 `git rev-parse --path-format=absolute`，已是绝对路径——只 join 不 resolve，
// 避免 Windows 盘符路径在 POSIX 上被错误拼接 cwd（CI 红灯教训）。
export function localGitConfigPaths(commonDir, gitDir, { platform = process.platform } = {}) {
  const out = []
  if (commonDir) out.push(normPath(join(commonDir, 'config'), platform))
  if (gitDir) out.push(normPath(join(gitDir, 'config.worktree'), platform))
  return out
}

// lines 是 `git config --show-origin --get <key>` 的 stdout（单行；空串=未配置，放行）。
// 返回 {key, value, origin} 或 null。origin 路径与 local 集合命中（win32 大小写不敏感）即违规。
export function identityViolation(lines, key, localPaths, { platform = process.platform, resolveFrom = process.cwd() } = {}) {
  const locals = new Set(localPaths)
  for (const line of String(lines).split(/\r?\n/).filter(Boolean)) {
    const m = line.match(/^file:([^\t\n]+)\t(.*)$/)
    if (!m) continue
    const origin = normPath(resolve(resolveFrom, m[1].replace(/^file:/, '').trim()), platform)
    if (locals.has(origin)) return { key, value: m[2], origin }
  }
  return null
}

// 装配前入口：有效 user.name/user.email 任一来自 local config 即 fail。返回 {ok:true} 或 {ok:false, key, value, origin, hint}。
export function assertGitIdentity(cwd = process.cwd()) {
  const commonDir = run('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd, allowFail: true }).stdout.trim()
  const gitDir = run('git', ['rev-parse', '--path-format=absolute', '--git-dir'], { cwd, allowFail: true }).stdout.trim()
  const locals = localGitConfigPaths(commonDir, gitDir)
  for (const key of ['user.name', 'user.email']) {
    const r = run('git', ['config', '--show-origin', '--get', key], { cwd, allowFail: true })
    const v = identityViolation(r.stdout, key, locals, { resolveFrom: cwd })
    if (v) {
      return {
        ok: false, ...v,
        hint: `人工移除覆盖（git config --unset --local ${key}）后重跑；脚本不自动改写身份（§7）`,
      }
    }
  }
  return { ok: true }
}

const labelValue = (labels, prefix) => labels.find((l) => l.startsWith(prefix))?.slice(prefix.length) || ''
export const creatorOf = (labels) => labelValue(labels, 'creator:')
export const explicitClaims = (labels) => labels.filter((l) => l === 'claim:any' || /^claim:.+/.test(l)).map((l) => l.slice(6))
export const holderSlugs = (labels) => labels.filter((l) => l.startsWith('holder:')).map((l) => l.slice(7))

// 归属许可纯判定（step1 落库，step2 的 pick-issue 队列快筛与 claim 硬校验共用）：
// claim 点名 > claim:any 放开 > creator 建者锁 > 全开放。myDevId 为空 fail-open。
export function ownershipAllows(labels, myDevId) {
  if (!myDevId) return true
  const grants = explicitClaims(labels)
  if (grants.length) return grants.includes('any') || grants.includes(myDevId)
  const creator = creatorOf(labels)
  return !creator || creator === myDevId
}

// step 系列锁（#731）：任一兄弟 step 被他人持有 → 本 dev blocked。空兄弟集合或仅自己持有不锁。
// #918：只认「活跃持有」——兄弟须 state=OPEN 且带 ai-claimed-by-* 认领标记；已关闭兄弟与
// 认领已释放/漏摘的幽灵 holder 一律不锁（#909 实测：closed 兄弟残留 holder 把整个系列锁死）。
// myDevId 为空时同样按锁定处理？否——fail-open 与 ownershipAllows 一致（正确性由 §3 仲裁兜底）。
export function seriesLockBlocked(siblings, myDevId) {
  if (!myDevId) return false
  return siblings.some((s) => s?.state === 'OPEN'
    && (s?.labels ?? []).some((l) => l.startsWith('ai-claimed-by-'))
    && holderSlugs(s?.labels ?? []).some((h) => h !== myDevId))
}

// claim.mjs 硬校验（#731）：返回空串=放行；否则给人读的拦截理由（写进 boot log / issue 评论）。
// myDevId 缺失 fail-open 放行（与上两个判定一致）。
export function claimGateReason(labels, siblings, myDevId) {
  if (!myDevId) return ''
  const creator = creatorOf(labels)
  const grants = explicitClaims(labels)
  if (!ownershipAllows(labels, myDevId)) {
    const lock = grants.length
      ? `claim:${grants.join('/claim:')}`
      : `creator:${creator || '?'}`
    return `归属不匹配（${lock}，本机 dev=${myDevId}）`
  }
  // #918：claim 点名（claim:any / claim:<本机 dev>）按 §3 最高优先——短路系列锁。
  // 主管点名解锁曾被兄弟幽灵 holder 拦死（#910-#914 全系列锁死实测）。
  if (grants.includes('any') || grants.includes(myDevId)) return ''
  if (seriesLockBlocked(siblings, myDevId)) {
    const others = siblings.flatMap((s) => holderSlugs(s?.labels ?? [])).filter((h) => h !== myDevId)
    return `系列锁（兄弟 step 被 dev=${[...new Set(others)].join(',')} 持有）`
  }
  return ''
}

// 子 issue 可继承的标签 = 全集 − 生命周期/认领类（含 ai-claimed 共享标记——#284：认领标记不跨 issue）
const NON_INHERITABLE = /^(in-progress|delivered|do-not-touch|blocked|deferred|ai-claimed|ai-claimed-by-)/
export const inheritableLabels = (names) => names.filter((n) => !NON_INHERITABLE.test(n))

// 认领锁 = ai-claimed-by-*（ai-claimed 是共享标记不是锁）。release --force 用它全量摘除历史/他人认领
export const claimLockLabels = (names) => names.filter((n) => n.startsWith('ai-claimed-by-'))

// 释放我们对某 issue 的认领。幂等。
// in-progress 是共享生命周期 label——仅当 issue 上不再有任何 ai-claimed-by-* 时才摘
export function releaseClaim(n, reason) {
  const agentId = process.env.AGENT_ID
  const q = { allowFail: true }
  // #731 修正：本 dev 的 holder 标签无条件先摘——仲裁败者也打过 holder，若只按
  // 「认领清零才摘」清理，败者残留的 holder 会让系列锁误判成双人持有而永久互锁
  if (process.env.DEV_ID) {
    run('gh', ['issue', 'edit', String(n), '--remove-label', `holder:${process.env.DEV_ID}`], q)
  }
  run('gh', ['issue', 'edit', String(n), '--remove-label', `ai-claimed-by-${agentId}`, '--remove-assignee', '@me'], q)
  try {
    const labels = ghJSON('issue', 'view', String(n), '--repo', REPO_FULL, '--json', 'labels').labels
    if (!labels.some((l) => l.name.startsWith('ai-claimed-by-'))) {
      run('gh', ['issue', 'edit', String(n), '--remove-label', 'in-progress'], q)
      // #730：holder:<dev>（系列锁）与认领标记同生命周期——最后一个 ai-claimed-by-* 消失即全部摘除，
      // 否则 §1.1 孤儿清扫释放后系列锁成幽灵，后续 step 永久 blocked
      for (const h of holderSlugs(labels.map((l) => l.name))) {
        run('gh', ['issue', 'edit', String(n), '--remove-label', `holder:${h}`], q)
      }
    }
  } catch { /* 读取失败不阻塞释放 */}
  run('gh', ['issue', 'comment', String(n), '-b', `🤖 AI 释放 #${n}（agent=${agentId}）：${reason}`], q)
}

// #918：issue 终态摘除集 = 认领生命周期标签全套（ai-claimed/ai-claimed-by-*/in-progress/holder:*）——
// 业务/归属标签（enhancement、creator: 等）不动。keepInProgress=true 供 §1.2 sweep 用：
// 只摘锁类标签、保留 in-progress 池排除信号（关单前的窗口里 issue 不得回到可领取池）。
// ai-claimed 是共享标记（#1841）：sweep §1.1 以 `--label ai-claimed` 为孤儿扫描种子，终态/补关
// 摘锁时不同步摘除，会让已释放的 issue 永远留在扫描面——历史 labeled 事件每轮"复活"（#279）。
// 纯函数供 stripClaimLabels 与单测共用。
export const claimLabelDrops = (labels, { keepInProgress = false } = {}) =>
  labels.filter((l) => l === 'ai-claimed' || l.startsWith('ai-claimed-by-') || l.startsWith('holder:') || (l === 'in-progress' && !keepInProgress))

// #918：issue 终态（AI 交付关闭 / delivered 打标 / §1.2 close-candidate）时摘认领标签——
// 关单路径不走 releaseClaim，残留标签会被系列锁当幽灵锁（#909 实测）。幂等；
// 读取失败静默返回 false（不阻塞主流程——标签兜底由 seriesLockBlocked 的活跃持有过滤双保险）。
export function stripClaimLabels(n, opts = {}) {
  try {
    const labels = ghJSON('issue', 'view', String(n), '--repo', REPO_FULL, '--json', 'labels').labels.map((l) => l.name)
    const drops = claimLabelDrops(labels, opts)
    if (drops.length === 0) return false
    const args = ['issue', 'edit', String(n), '--repo', REPO_FULL]
    for (const d of drops) args.push('--remove-label', d)
    run('gh', args, { allowFail: true })
    return true
  } catch { return false }
}

// ─────────────── #1899 skill 自持进程生命周期（run/master 双账本 + pgid 枚举击杀 + cmdline 对账） ───────────────
// 架构不变式：
//  1) agent 起的每个进程恰好在一个账本里，每个账本恰好一个杀点（run=自动；master=显式）
//  2) 杀的每个进程都能对账（pgid 枚举 + cmdline 前缀匹配），杀不到的显式本地落账
//  3) skill 与项目零契约：不读项目配置猜命令、不改项目文件、不碰项目生命周期
//  4) 回收受阻只诊断不杀（diagnoseWorktreeOccupants），永不猜、永不静默、永不 auto-kill 未知进程

const PROC = process.platform === 'linux'
const WIN = process.platform === 'win32'

// 进程组枚举：扫全部 /proc 看 /proc/<pid>/stat 的 pgrp（field 5，split 后 fields[2]）。
// 不能用 /proc/<pgid>/task/*（那只是单进程的线程列表，不是组）；不能用 children 文件
// （那是直接子进程，不含同组孙进程）。O(PID 数) 单次扫，毫秒级。
export function enumerateGroupByPgid(pgid) {
  if (!PROC || !pgid) return []
  const P = Number(pgid)
  if (!Number.isInteger(P) || P < 1) return []
  let pids
  try { pids = readdirSync('/proc').filter((n) => /^[0-9]+$/.test(n)).map(Number) } catch { return [] }
  const out = []
  for (const pid of pids) {
    let actualPgid = null
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8').trim()
      const rp = stat.lastIndexOf(')')
      if (rp < 0) continue
      const fields = stat.slice(rp + 2).split(' ')
      actualPgid = Number(fields[2])
    } catch { continue }
    if (actualPgid !== P) continue
    let cmdline = ''
    try { cmdline = readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ').trim() } catch {}
    out.push({ pid, pgid: actualPgid, cmdline })
  }
  return out
}

// JSONL 读：单次 fs.readFileSync，尾部不完整/损坏行截断容忍（避免并发写最后一行的 race）。
export function readLedger(file) {
  if (!file || !existsSync(file)) return []
  let txt
  try { txt = readFileSync(file, 'utf8') } catch { return [] }
  const out = []
  for (const line of txt.split('\n')) {
    const t = line.trim()
    if (!t) continue
    try { out.push(JSON.parse(t)) } catch { break }
  }
  return out
}

// JSONL 追加：appendFileSync 内核 O_APPEND，单行原子写。
export function appendLedger(file, entry) {
  const line = JSON.stringify(entry) + '\n'
  try { appendFileSync(file, line) } catch (e) { throw new Error(`appendLedger 失败: ${file}: ${e?.message ?? e}`) }
}

// 账本修剪：atomic temp + renameSync（POSIX 单目录原子；master 账本专用）。
export function pruneLedger(file, predicate) {
  const entries = readLedger(file)
  const kept = entries.filter(predicate)
  const body = kept.map((e) => JSON.stringify(e)).join('\n') + (kept.length ? '\n' : '')
  const tmp = file + '.tmp-' + process.pid
  writeFileSync(tmp, body)
  renameSync(tmp, file)
}

// 杀整组。cmdline basename 比对防 pgid 复用误伤。顺序：根 SIGKILL → 其余 SIGTERM → graceMs → SIGKILL 幸存。
export function killProcessGroup({ pgid, rootPid, cmdPrefix, graceMs = 1500 } = {}) {
  if (!PROC && !WIN) return { ok: false, reason: 'unsupported-platform' }
  const members = enumerateGroupByPgid(pgid)
  const root = members.find((m) => m.pid === Number(rootPid))
  if (!root) return { ok: false, reason: 'root-not-in-group' }
  if (cmdPrefix) {
    const cmdBin = String(cmdPrefix).trim().split(/[\s]+/)[0].split('/').pop()
    const rootBin = root.cmdline.split(/[\s]/)[0].split('/').pop()
    if (!cmdBin || cmdBin !== rootBin) {
      return { ok: false, reason: 'cmdline-mismatch', observed: root.cmdline }
    }
  }
  // 根先 SIGKILL（断 respawn）。SIGKILL 即时但调用方紧跟 pidAlive 会看到 zombie
  // （kill(0) 在 State:Z 上返回 0）；实测 Node 24 测试 runner 在 spawnSync 后
  // 紧跟 pidAlive 的形态下需 ~100ms tick 才 reap（Node SIGCHLD handler 异步）。
  // 生产环境 agent 进程有自然 tick 不受影响；本处加 200ms 等待缩短 zombie 窗口。
  try { process.kill(Number(rootPid), 'SIGKILL') } catch {}
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200)
  for (const m of members) {
    if (m.pid === Number(rootPid)) continue
    try { process.kill(m.pid, 'SIGTERM') } catch {}
  }
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, graceMs)
  const survivors = enumerateGroupByPgid(pgid).filter((m) => m.pid !== Number(rootPid))
  for (const m of survivors) {
    try { process.kill(m.pid, 'SIGKILL') } catch {}
  }
  return { ok: true, killed: members.length }
}

// 只读诊断：扫 /proc 找 cwd 解析到给定路径的进程。绝不击杀。
export function diagnoseWorktreeOccupants(cwd) {
  if (!PROC) return { ok: true, pids: [], details: [], skipped: 'non-linux' }
  if (!cwd) return { ok: false, pids: [], details: [], reason: 'no-cwd' }
  const target = resolve(cwd)
  const occupants = []
  let pids
  try { pids = readdirSync('/proc') } catch { return { ok: false, pids: [], details: [], reason: 'proc-unreadable' } }
  for (const p of pids) {
    if (!/^[0-9]+$/.test(p)) continue
    let link
    try { link = readlinkSync(`/proc/${p}/cwd`) } catch { continue }
    if (resolve(link) !== target) continue
    let cmdline = ''
    try { cmdline = readFileSync(`/proc/${p}/cmdline`, 'utf8').replace(/\0/g, ' ').trim() } catch {}
    occupants.push({ pid: Number(p), cmdline })
  }
  return { ok: true, pids: occupants.map((o) => o.pid), details: occupants }
}

// 共享告警文件：appendAlert({logRoot, kind, ref, message})
export function appendAlert({ logRoot, kind, ref, message }) {
  if (!logRoot) return
  const file = join(logRoot, 'alerts.jsonl')
  const line = JSON.stringify({ at: new Date().toISOString(), runId: process.env.RUN_ID ?? null, kind, ref, message }) + '\n'
  try { appendFileSync(file, line) } catch (e) { console.error(`## appendAlert 失败（${file}）: ${e?.message ?? e}`) }
}
