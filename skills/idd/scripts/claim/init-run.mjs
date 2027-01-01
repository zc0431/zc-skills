// §0 启动检查 + 身份锚点 + 限流检查 + 脏树/WIP 分支 worktree 兜底。
// 成功：stdout 输出 export 行（AGENT_ID/RUN_ID/LOG_ROOT/START_TIME/WORKTREE_DIR/SKILL_DIR）供父 shell eval。
// 失败：stderr 报错、写 boot log、非零退出（调用方必须 OUT=$(node ...) || exit 1 再 eval，勿直接 eval）。
// CWD 必须是主检出目录。用法：node .agents/skills/idd/scripts/claim/init-run.mjs
import { mkdirSync, readFileSync, writeFileSync, realpathSync } from 'node:fs'
import { applyRuntimeEnv, loadConfig } from '../core/config.mjs'
import { join, resolve } from 'node:path'
import { hostname } from 'node:os'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { SCRIPTS_DIR, ensureGh, gh, ghJSON, run, writeBootLog, newId, registerWorktreeExitReclaim, removeWorktree, newRunWorktreePath, createRunWorktree, writeEnvStateFile, repoFull, devIdFromGit, resolveScriptsDir, assertGitIdentity, isBareRepo, captureMainCheckoutState, mainCheckoutRoot, ownerToken } from '../core/lib.mjs'

// #867：自举死结检测——被执行副本与 worktree（upstream/main）副本内容比对。
// 读失败（worktree 未装配等）一律 false：fail-open 不自愈，保持原行为。
// #76：fetch 失败后的降级裁决（纯函数，测试接缝）。
// 旧行为单次失败即 fail——网络瞬断（代理环境常态）= 无法开工；且 boot log
// 写入自身无防护。三连：重试一次 → 本地 upstream/main ref 降级 → 才失败。
export function decideFetchFallback({ fetched, attemptsLeft, localRefExists }) {
  if (fetched) return { action: 'proceed' }
  if (attemptsLeft > 0) return { action: 'retry' }
  if (localRefExists) return { action: 'degrade', reason: '本地 upstream/main ref 可用' }
  return { action: 'fail', reason: '已重试且本地无 upstream/main ref' }
}

export function isExecCopyStale({ execFilePath, worktreeInitPath }) {
  try {
    return readFileSync(execFilePath, 'utf8') !== readFileSync(worktreeInitPath, 'utf8')
  } catch { return false }
}

// 抽取：从 gh api rate_limit --jq '.rate.remaining' 的 stdout 解析余量。pure。
// 容忍空串、含换行、非数字（NaN 兜 0）。原 inline 用 `|| 0` 兜底，行为一致。
export function parseRateLimit(stdout) {
  const trimmed = String(stdout ?? '').trim()
  if (!trimmed) return 0
  const n = Number(trimmed)
  return Number.isFinite(n) ? n : 0
}

// 抽取：是否余量过低（< threshold）。threshold 默认 50，支持 env 覆盖。
// env 变量 IDD_RATE_LIMIT_THRESHOLD 覆盖——CI/调度器可按仓库节奏调整。
// env 值非法（NaN）时兜默认 50，不抛——防止调度器配错就把所有 run 拒之门外（#529/#531 教训）。
/** #66/L11：run worktree 创建判定——脏树/非 main 分支兜底（原语义）或 --worktree
 * 标志强制（治理 run 在干净树上也要机制化 WT，GOVERNANCE.md §5 契约；§7 禁手工
 * git worktree，入口必须脚本化）。 */
export function shouldCreateWorktree({ dirty, branch, forceWorktree }) {
  return Boolean(dirty) || branch !== 'main' || Boolean(forceWorktree)
}

export function isRateLimitTooLow(remaining, threshold) {
  let t = threshold
  if (t == null) {
    const envRaw = process.env.IDD_RATE_LIMIT_THRESHOLD
    const envNum = envRaw == null ? NaN : Number(envRaw)
    t = Number.isFinite(envNum) ? envNum : 50
  }
  return Number.isFinite(remaining) && Number.isFinite(t) && remaining < t
}

// argv[1] 必须 realpath 归一后再比：经软链（~/.agents/skills/idd）调用时 Node 把
// import.meta.url 解析到真实路径，字符串直接比对会失配导致 CLI 主流程被静默跳过。
function argvRealPath() { try { return realpathSync(process.argv[1]) } catch { return process.argv[1] } }
const isCli = process.argv[1] && import.meta.url === pathToFileURL(argvRealPath()).href

if (isCli) {
  // #867 自举死结自愈：REEXEC=1 表示本进程是 worktree 新副本的重跑——身份/RUN_ID/WORKTREE_DIR
  // 全部继承自父进程，跳过重复前置检查与 worktree 装配，只重做 SKILL_DIR 解析与 env 落账。
  const REEXEC = process.env.IDD_INIT_RUN_REEXEC === '1'
  let AGENT_ID, RUN_ID, START_TIME, DEV_ID
  let IDD_OWNER = '' // #1168 owner 绑定：REEXEC 继承、fresh 生成，随 envVars 落账
  let WORKTREE_DIR = ''
  // 仓库根判定：软链/全局分发形态下 SCRIPTS_DIR 属 skill 仓库而非目标仓——
  // 目标仓以调用方 CWD 为准（契约「CWD 必须是主检出目录」）：CWD 是 git 仓则用 CWD，
  // 否则回落旧的「脚本相对四级上行」（内嵌仓库形态兼容）。
  const REPO_ROOT = (function () {
    const cwd = process.cwd()
    try {
      const probe = spawnSync('git', ['-C', cwd, 'rev-parse', '--git-dir'], { encoding: 'utf8' })
      if (probe.status === 0) return cwd
    } catch {}
    return resolve(SCRIPTS_DIR, '../../../..')
  })()
  process.chdir(REPO_ROOT)
  applyRuntimeEnv(loadConfig(REPO_ROOT))

  const LOG_ROOT = process.env.LOG_ROOT ?? join(REPO_ROOT, '.agents', 'logs') // 锚定主检出目录；worktree run 保留
  process.env.LOG_ROOT = LOG_ROOT
  mkdirSync(LOG_ROOT, { recursive: true })

  // #874 严禁 bare 机检（§7 护栏）：主检出保持普通工作树是「主目录 = 主管」的物理前提。命中即 fail-fast——
  // 修复归人工（`git config core.bare false`），agent 绝不自动改写仓库结构（2026-08-28 事故）。
  // #889：检查放公共路径——REEXEC 与非 REEXEC 都过（陈旧父副本无检查 + worktree 新副本按「父已检」
  // 跳过时，最需要防护的混乱窗口恰好整链无机检；git rev-parse 幂等廉价，重复检查无害）。
  // 判定对象是主检出：REEXEC 重跑时本进程 REPO_ROOT 是 worktree，mainCheckoutRoot 经
  // git-common-dir 指回主检出；非 worktree 场景返回空则回落 REPO_ROOT（本就是主检出）。
  if (isBareRepo(mainCheckoutRoot(REPO_ROOT) || REPO_ROOT) === true) {
    writeBootLog('主检出被改为 bare 仓库（core.bare=true）——严禁 bare')
    fail('主检出被改为 bare 仓库（core.bare=true）——需人工 `git config core.bare false` 恢复；agent 严禁自动改写仓库结构')
  }

  if (REEXEC) {
    AGENT_ID = process.env.AGENT_ID ?? ''
    RUN_ID = process.env.RUN_ID ?? ''
    START_TIME = Number(process.env.START_TIME) || Math.floor(Date.now() / 1000)
    DEV_ID = process.env.DEV_ID ?? ''
    IDD_OWNER = process.env.IDD_OWNER ?? ownerToken()
    WORKTREE_DIR = process.env.IDD_WORKTREE_DIR ?? ''
  } else {
  // 技能自更新：实体为 git 检出且 ≠ 宿主仓库时先拉齐上游（离线/脏树/内嵌态显式跳过，恒不阻断）。
  // spawnSync 隔离进程——stdout 契约（export 行）不容污染；IDD_SELF_UPDATE=0 可禁用。
  try {
    spawnSync(process.execPath, [join(SCRIPTS_DIR, 'core', 'self-update.mjs'), '--quiet'],
      { encoding: 'utf8', env: { ...process.env, IDD_SELF_UPDATE_HOST_ROOT: REPO_ROOT } })
  } catch {}
  // #76：fetch 三连——重试一次 → 本地 ref 降级 → 才失败退出。
  const sleepSync = (ms) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) } catch { /* 环境不支持则退化不睡 */ } }
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      gitOk('fetch', 'upstream', 'main')
      break
    } catch (e) {
      const localRef = run('git', ['rev-parse', '--verify', 'upstream/main'], { allowFail: true }).ok
      const verdict = decideFetchFallback({ fetched: false, attemptsLeft: 2 - attempt, localRefExists: localRef })
      if (verdict.action === 'retry') {
        writeBootLog(`git fetch upstream 第 ${attempt} 次失败（2s 后重试）: ${e.message}`)
        sleepSync(2000)
        continue
      }
      if (verdict.action === 'degrade') {
        writeBootLog(`git fetch upstream 失败——降级用本地 upstream/main ref 继续（#76）: ${e.message}`)
        console.error('init-run: fetch upstream 失败，降级用本地 upstream/main ref 继续（#76）')
        break
      }
      writeBootLog(`git fetch upstream 失败（重试 1 次后仍失败，本地无 upstream/main ref）: ${e.message}`)
      fail('git fetch upstream 失败（已重试，本地无 ref 可降级）')
    }
  }
  run('git', ['fetch', 'origin', 'main'], { allowFail: true }) // fork 引用仓，失败不阻塞

  if (!ensureGh()) { writeBootLog('gh CLI 不可用且自动安装失败'); fail('gh CLI 不可用——请手动安装 GitHub CLI') }
  if (!run('gh', ['auth', 'status'], { allowFail: true }).ok) {
    writeBootLog('gh auth missing'); fail('gh auth missing（需人工 gh auth login）')
  }
  // #492：仓名校验改为形态合法——`owner/repo`，字符集 [a-zA-Z0-9._-]。
  // 不再做仓库名白名单/黑名单（黑名单换仓就漏；白名单等于绑死自家）。
  // 派生工作交给 lib.mjs repoFull()——这里只做启动期校验。
  const REPO_FULL_RE = /^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/
  let currentRepo
  try { currentRepo = repoFull() }
  catch (e) {
    writeBootLog(`repoFull() 解析失败: ${e.message}`)
    fail('无法解析当前仓库名——检查 gh 鉴权或设 $IDD_REPO')
  }
  if (!REPO_FULL_RE.test(currentRepo)) fail(`nameWithOwner 形态不合法: ${currentRepo}`)

  // #829：local git 身份覆盖会在装配前拦下——占位身份的快照提交/agent commit 是身份串号根因（§7：不改写，仅报告）
  const ident = assertGitIdentity(REPO_ROOT)
  if (!ident.ok) {
    writeBootLog(`local git 身份覆盖 global（#829）: ${ident.key}=${ident.value}（origin ${ident.origin}）——${ident.hint}`)
    fail(`local git 身份覆盖 global: ${ident.key}（origin ${ident.origin}）——${ident.hint}`)
  }

  const AGENT_ID_ = `${hostname().toLowerCase()}-${process.pid}-${newId()}`
  // #730 跨机身份锚点：git user.name 派生稳定 DEV_ID（同机器跨 run 一致；缺失为 ''，消费方 fail-open）
  const DEV_ID_ = devIdFromGit()
  process.env.DEV_ID = DEV_ID_
  const RUN_ID_ = `${AGENT_ID_}-${newId()}`
  const START_TIME_ = Math.floor(Date.now() / 1000)
  AGENT_ID = AGENT_ID_; RUN_ID = RUN_ID_; START_TIME = START_TIME_; DEV_ID = DEV_ID_
  IDD_OWNER = ownerToken() // #1168：<pid>-<startTimeMs>-<salt>——并发会话身份互踩的 fail-fast 信号
  process.env.AGENT_ID = AGENT_ID

  // 限流检查——一次完整 run 需要余量；宁可早退也不要在交付中途死掉
  const rate = parseRateLimit(run('gh', ['api', 'rate_limit', '--jq', '.rate.remaining'], { allowFail: true }).stdout)
  if (isRateLimitTooLow(rate)) {
    writeBootLog(`GitHub API rate limit too low (${rate}/${process.env.IDD_RATE_LIMIT_THRESHOLD ?? 50}) — defer until reset`)
    fail(`rate limit too low (${rate})`)
  }

  // 脏树 / WIP 分支兜底：绝不自动 stash；迁入一次性 worktree，日志/锁仍锚定主检出目录
  // #1330：此处不得重新声明——块内 `let WORKTREE_DIR` 会遮蔽 isCli 层的外层声明（#532 重构引入），
  // 装配结果写进内层变量，块外的 SKILL_DIR 解析 / envVars / stdout 全读到空串：调用方按契约
  // [ -n "$WORKTREE_DIR" ] && cd 永不触发，每 run 双重装配 + §0 worktree 全部成为孤儿。
  const dirty = run('git', ['status', '--porcelain'], { allowFail: true }).stdout.trim() !== ''
  const branch = run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { allowFail: true }).stdout.trim()
  // #66/L11：--worktree 让治理 run（GOVERNANCE.md §5）在干净树上也拿到机制化 worktree
  const forceWorktree = process.argv.includes('--worktree')
  if (shouldCreateWorktree({ dirty, branch, forceWorktree })) {
    gitOk('fetch', 'upstream', 'main')
    WORKTREE_DIR = newRunWorktreePath() // 绝对路径：调用方后续 cd 后清理 trap 仍可解析
    // 依赖安装统一由 claim 的组件化 install-plan 或显式 `idd install` 负责；
    // 这里只装配 worktree，避免脏树路径与 claim 重复安装。
    const res = createRunWorktree(WORKTREE_DIR, ['-f', 'upstream/main'], { install: () => ({ ok: true, skipped: true }) })
    if (!res.ok) {
      // 此刻 WORKTREE_DIR 还没 export 给父 shell——trap 够不着，必须自己回收，否则每次失败泄漏一个 worktree
      removeWorktree(WORKTREE_DIR)
      writeBootLog(`worktree ${res.stage} failed: ${WORKTREE_DIR} ${res.error}`)
      fail(`worktree ${res.stage} failed`)
    }
    // 本进程**失败退出**时自动回收 run worktree（#361 孤儿教训 + #373 守卫：init-run 是秒级
    // 短命进程，无条件注册会让 §0 兜底在正常退出时 100% 自毁——调用方 cd ENOENT）。
    // 正常退出后 worktree 归调用方（claim §3.5 复用 / cleanup.mjs 收尾）；
    // 孤儿兜底归 recovery-sweep §1.3（mtime>2h）。守卫语义与 claim.mjs exit handler 对齐。
    registerWorktreeExitReclaim(WORKTREE_DIR)
  }

  // #867 自举死结自愈：被执行副本可能陈旧（主检出停在旧分支/旧 commit），其自身不含上游修复
  // ——修好的代码永远轮不到被执行，死结。worktree 就绪后若副本内 init-run.mjs 与当前执行文件
  // 不一致，用 worktree 副本重跑本流程（REEXEC=1 继承身份，跳过重复装配），env 输出与状态
  // 文件由新副本完成；本进程仅透传退出码。失败退出仍走上面的 exit handler 回收 worktree。
  if (!REEXEC && WORKTREE_DIR) {
    const wtInit = join(WORKTREE_DIR, '.agents', 'skills', 'idd', 'scripts', 'claim', 'init-run.mjs')
    if (isExecCopyStale({ execFilePath: fileURLToPath(import.meta.url), worktreeInitPath: wtInit })) {
      writeBootLog(`init-run 执行副本陈旧（#867 自举死结）——改用 worktree 副本重跑: ${wtInit}`)
      const child = spawnSync(process.execPath, [wtInit], {
        stdio: 'inherit', shell: false, windowsHide: true,
        env: {
          ...process.env,
          IDD_INIT_RUN_REEXEC: '1',
          IDD_WORKTREE_DIR: WORKTREE_DIR,
          AGENT_ID, RUN_ID, START_TIME: String(START_TIME), DEV_ID,
        },
      })
      process.exit(child.status ?? 1)
    }
  }
  }

  // #827：SKILL_DIR 解析——脏树/WIP 兜底迁入 worktree 时，脚本目录改指 worktree 内副本
  // （基于 upstream/main，不随主检出分支漂移）；主检出副本落后时写 boot log 警告。
  // 干净主检出时 WORKTREE_DIR 为空，此处保持主检出路径——claim §3.5 新建 run worktree 后再覆盖。
  const sd = resolveScriptsDir({ mainScriptsDir: SCRIPTS_DIR, worktreeDir: WORKTREE_DIR })
  if (sd.drifted) writeBootLog(`主检出脚本落后于 upstream/main（#827）——SKILL_DIR 已改用 worktree 副本: ${sd.scriptsDir}`)

  // #875 主检出不变量快照（§7 人机隔离）：入口落盘，cleanup.mjs 收尾比对漂移——agent 弄脏主人
  // 工作区必留痕（#874 事故零痕迹的教训：流程外违例只有入口/出口机检能观测）。快照根必须经
  // mainCheckoutRoot() 解析——REEXEC 重跑时本进程 REPO_ROOT 是 worktree，git-common-dir 才指回
  // 主检出。REEXEC 与非 REEXEC 都走到这里（同一 RUN_ID 覆盖写，幂等）。
  const mainState = captureMainCheckoutState(mainCheckoutRoot(REPO_ROOT) || REPO_ROOT)
  const MAIN_STATE_FILE = mainState ? join(LOG_ROOT, `main-checkout-${RUN_ID}.json`) : ''
  if (mainState) writeFileSync(MAIN_STATE_FILE, JSON.stringify(mainState))
  else writeBootLog('主检出快照失败（非 git 仓？疑似 bare——先跑 isBareRepo 检查）——人机隔离比对本次 run 不可用')

  const envVars = { AGENT_ID, RUN_ID, START_TIME, LOG_ROOT, WORKTREE_DIR, SKILL_DIR: sd.scriptsDir, DEV_ID, IDD_OWNER }
  for (const key of ['IDD_MAX_PARALLEL', 'IDD_ASSEMBLE_SLOTS', 'IDD_INSTALL_BG', 'IDD_TURBO_FORCE', 'IDD_FINALIZE_WAIT_MS', 'IDD_WT_ROOT', 'IDD_REPO', 'IDD_GH_CONCURRENCY', 'IDD_CHILD_TIMEOUT_MS']) {
    if (process.env[key] !== undefined) envVars[key] = process.env[key]
  }
  if (MAIN_STATE_FILE) envVars.MAIN_STATE_FILE = MAIN_STATE_FILE
  const batchI = process.env.IDD_BATCH_I
  const batchN = process.env.IDD_BATCH_N
  if (batchI && batchN) {
    const i = Number(batchI), n = Number(batchN)
    if (Number.isInteger(i) && Number.isInteger(n) && i >= 1 && n >= 2 && i <= n) {
      envVars.IDD_BATCH_I = batchI
      envVars.IDD_BATCH_N = batchN
    }
  }

  // #415 + #1289：成功末尾原子刷新状态文件（JSON 格式，#1289 改造避开 Mimosa .sh 拦截）——
  // 多调用 shell 的后续 Bash 调用 `eval "$(node $SKILL_DIR/claim/dump-sh.mjs <LOG_ROOT>/idd-env-$RUN_ID.json)"`
  // 即可恢复本 run env（共享指针 idd-env.json 是纯观测指针不携带 env，#1163；claim 侧已由
  // persistClaimEnv 把 LOG/BRANCH 等合并落账——#782）。Mimosa 不拦 .json / .mjs，跨 shell 同源。
  writeEnvStateFile(LOG_ROOT, envVars)

  for (const [k, v] of Object.entries(envVars)) {
    console.log(`export ${k}="${v}"`)
  }
  // 用法（SKILL.md §0）：
  //   OUT=$(node .agents/skills/idd/scripts/claim/init-run.mjs) || exit 1
  //   eval "$OUT"   # AGENT_ID/RUN_ID/START_TIME/LOG_ROOT/WORKTREE_DIR/SKILL_DIR（+ BATCH_I/N 当批量时）
  //   trap idd_cleanup EXIT；[ -n "$WORKTREE_DIR" ] && cd "$WORKTREE_DIR"

  function fail(msg) { console.error(`init-run: ${msg}`); process.exit(1) }
  function gitOk(...args) { run('git', args) }
}
