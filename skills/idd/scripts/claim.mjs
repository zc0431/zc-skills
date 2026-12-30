// §3 认领并搭建 run 工作区：本地 run 存活锁（#343：不互斥） → GitHub 认领 → 仲裁 → origin 标记 → run worktree + 分支 + 运行日志。
// 用法: OUT=$(node claim.mjs <issue-number> <标准CC类型> <short-slug> [目标一句话]); eval "$OUT"; [ -n "$WORKTREE_DIR" ] && cd "$WORKTREE_DIR"（失败时无输出、非零退出）
//   stdout 是要在父 shell 执行的 export/赋值行（LOG 已 export，供 guard.mjs 等子进程写入）。
//   不发射 trap：EXIT trap 由父 shell §0 的 idd_cleanup 统一承担。
//   需先 init-run.mjs 导出 AGENT_ID/RUN_ID/LOG_ROOT（可能含 WORKTREE_DIR——脏树兜底时复用之）。
import { spawnSync } from 'node:child_process'
import {mkdirSync, appendFileSync, rmSync, writeFileSync, existsSync, realpathSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { pathToFileURL } from 'node:url'
import { RUN_BRANCH_TYPES, claimEvents, ensureLabel, ghJSON, releaseClaim, run, winningLabel, writeBootLog, bizSlugs, domainLockBlocked, needsCwdMigration, removeWorktree, acquireRunLock, runLockStats, deriveMaxParallel, nowStamp, spawnDetached, newRunWorktreePath, createRunWorktree, verifyRunWorktree, REPO_FULL, loadEnvStateFile, writeEnvStateFile, verifyRunOwnership, claimGateReason, persistClaimEnv, resolveScriptsDir, assertGitIdentity, writeLockWorktree, SCRIPTS_DIR, acquireSlot, releaseSlot, machineSlotBase, noGitEnv, detectPackageManager, installSkipReason, repoGuardBranchTypes } from './lib.mjs'

// #471：caller pollution 防御——以 per-run env 文件为权威源；失败不阻断（caller 应已 source per-run 文件）
if (process.env.LOG_ROOT) loadEnvStateFile(process.env.LOG_ROOT)

// #731 归属硬校验数据采集：labels + 同父兄弟 {state, labels} 列表（#918：state 进系列锁判定，
// closed 兄弟的残留 holder 不锁）。读取失败一律返回空数组（fail-open，
// 正确性由 §3.3 label 仲裁兜底），只在 boot log 留痕。
export function gatherOwnershipInputs(n) {
  let labels = []
  try { labels = ghJSON('issue', 'view', String(n), '--repo', REPO_FULL, '--json', 'labels').labels.map((l) => l.name) } catch { writeBootLog(`claim: #${n} labels 读取失败——归属硬校验 fail-open 放行`) }
  const sibLists = []
  try {
    const [owner, repo] = REPO_FULL.split('/')
    const query = `query($n:Int!,$o:String!,$r:String!){repository(owner:$o,name:$r){issue(number:$n){` +
      `parent{subIssues(first:20){nodes{state labels(first:30){nodes{name}}}}}}}}`
    const res = ghJSON('api', 'graphql', '-f', `query=${query}`, '-F', `n=${Number(n)}`,
      '-F', `o=${owner}`, '-F', `r=${repo}`)
    for (const s of res.data.repository.issue.parent?.subIssues.nodes ?? []) {
      sibLists.push({ state: s?.state ?? 'OPEN', labels: (s?.labels?.nodes ?? []).map((l) => l?.name ?? '') })
    }
  } catch { writeBootLog(`claim: #${n} 兄弟 subIssues 读取失败——系列锁 fail-open 放行`) }
  return { labels, sibLists }
}

// 抽取：分支类型白名单（标准 Conventional Commits 全集，#23）—— 禁用 ai/ 等自造前缀防绕过 commit-msg 钩子。pure。
// 白名单单一来源 = lib.RUN_BRANCH_TYPES。
export function validateBranchType(type) {
  return RUN_BRANCH_TYPES.includes(type)
}

// 抽取：slug 合法性——首字符字母数字；后续允许字母数字 . _ -；额外拒绝 .. 子串（父目录穿越）。
// 原正则 `^[A-Za-z0-9][A-Za-z0-9._-]*$` 允许 `..foo`/`foo..bar`——分支名里出现 `..` 是 parent-dir 逃逸信号（#529/#531 教训）。
export function validateSlug(slug) {
  if (typeof slug !== 'string' || slug === '') return false
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(slug)) return false
  if (slug.includes('..')) return false // 父目录穿越——git worktree 分支路径可能跳仓
  return true
}

// #892：陈尸 WORKTREE_DIR 判定——per-run env 已落账但 worktree 被崩溃路径 exit handler 回收（缺 .git）。
// 纯函数（existsFn 注入供单测）；空值放行（无 per-run env 的治理/单调用场景）。
export function isStaleWorktreePath(worktreeDir, existsFn = (p) => existsSync(p)) {
  if (!worktreeDir) return false
  return !existsFn(join(worktreeDir, '.git'))
}

// #1259：复用 worktree 建分支的基点纯判定。HEAD 已含最新 main → 从 HEAD；
// 落后/分叉 → 基于 upstream/main；main 查询失败 → fail-open 从 HEAD 并带警告。
// #50：同身份双持检测——gh issue list --label ai-claimed-by-<AGENT_ID> --label in-progress
// 收敛回来的在手认领里，出现 ≠本 N 的 issue = 本身份已在认领别的事。
// 合法流不会双持（--count 串行关单后才认领下一签；合并交付的次 issue 走手工补标不经
// claim.mjs），出现即身份被并行会话借用（per-run env 是文件级 bearer token）的信号。
export function conflictingActiveClaim(openNumbers, myN) {
  // #73：宽松比较——调用点 activeNumbers 为 Number（Number(i.number)）、
  // myN 为 String（claim.mjs 的 nArg.replace 未转数字），严格 !== 会让
  // 同 issue 自排除恒失效（半途态重认领被误判双持拒绝，2026-10-22 实录）。
  // Number(undefined)=NaN 时 NaN!==NaN 保持冲突语义（读失败的 fail-open 不受影响）。
  const me = Number(myN)
  return openNumbers.filter((n) => Number(n) !== me)
}

export function claimBaseRef(mainHead, mergeBase) {
  if (!mainHead) return { ref: null, warn: 'upstream/main 解析失败——fail-open 从 HEAD 建分支，交付前 rebase 需机械解' }
  if (mergeBase === mainHead) return { ref: null }
  return { ref: 'upstream/main' }
}

// argv[1] 必须 realpath 归一后再比：经软链（~/.agents/skills/idd）调用时 Node 把
// import.meta.url 解析到真实路径，字符串直接比对会失配导致 CLI 主流程被静默跳过。
function argvRealPath() { try { return realpathSync(process.argv[1]) } catch { return process.argv[1] } }
const isCli = process.argv[1] && import.meta.url === pathToFileURL(argvRealPath()).href

if (isCli) {
  const [nArg, branchType = 'feat', slug, goal = '见 issue 正文'] = process.argv.slice(2)
  if (!nArg || !slug) { writeBootLog('claim 用法: claim.mjs <issue-number> <标准CC类型> <short-slug> [目标一句话]'); console.error('用法: claim.mjs <issue-number> <标准CC类型> <short-slug> [目标一句话]'); process.exit(1) }
  const N = nArg.replace(/^text-match:/, '')

  if (!validateBranchType(branchType)) {
    writeBootLog(`非法分支前缀 '${branchType}'（只允许标准 CC 类型：${RUN_BRANCH_TYPES.join('/')}，禁用 ai/）`)
    process.exit(1)
  }
  // #28：本仓 guard 白名单校验——skill 的 CC 全集是超集，各仓 ci-guard 可更窄
  // （Action-GO 实证无 ci：claim 用 ci 类型交付必吃 guard 红）。guard 不可发现时
  // fail-open（白名单以 CC 全集为准），可发现且不含该类型 → 人话 fail-fast。
  const guardTypes = repoGuardBranchTypes(process.cwd())
  if (guardTypes && !guardTypes.includes(branchType)) {
    writeBootLog(`分支类型 '${branchType}' 不在本仓 guard 白名单（${guardTypes.join('/')}）——换用允许的类型；skill CC 全集见 lib.RUN_BRANCH_TYPES（#28）`)
    process.exit(1)
  }
  if (!validateSlug(slug)) {
    writeBootLog(`非法 slug '${slug}'（只允许字母数字 . _ -，拒绝 .. 子串）`)
    process.exit(1)
  }
  if (!process.env.LOG_ROOT || !process.env.RUN_ID || !process.env.AGENT_ID) {
    writeBootLog('缺 AGENT_ID/RUN_ID/LOG_ROOT——先跑 init-run.mjs（§0）')
    console.error('claim.mjs: 缺 AGENT_ID/RUN_ID/LOG_ROOT——先跑 init-run.mjs（§0）')
    process.exit(1)
  }

  // #892：陈尸 WORKTREE_DIR 自愈——per-run env 已落账（persistClaimEnv 先行）而 worktree 被崩溃路径
  // exit handler 回收时，#879 的 chdir 守卫只挡迁移不清账：陈尸键残留会让下方 verifyRunOwnership
  // 以「cwd 不属于 WORKTREE_DIR」拒绝本会话后续所有 run 脚本。这里在归属校验前清账：
  // persistClaimEnv 合并语义删空串键 + 进程内 env 同步置空，本次 claim 照常重开新 worktree。
  if (isStaleWorktreePath(process.env.WORKTREE_DIR)) {
    writeBootLog(`claim: WORKTREE_DIR 陈尸自愈（#892）——env 清除已回收 worktree 的残留路径: ${process.env.WORKTREE_DIR}`)
    const purge = persistClaimEnv(process.env.LOG_ROOT, { WORKTREE_DIR: '' })
    if (!purge.ok) writeBootLog(`claim: #892 陈尸键清账失败（不阻断）——${purge.error}`)
    process.env.WORKTREE_DIR = ''
  }

  // #351：调用方漏 cd 时自动迁入 §0 兜底 worktree——run 分支必须建在隔离工区。
  // 否则主检出被切到 run 分支、兜底 worktree 留在 detached HEAD：commit 落 detached、
  // deliver 裸 HEAD push 失败（分支归属缺陷的根因）。cd 契约仍在（§0），此为防御性兜底。
  // #878：env 残留已回收 worktree 的陈尸路径（缺 .git）时不迁移——chdir 进非 git 目录
  // 会让 gh repo view 解析 REPO_FULL 失败，认领被误判 state=unreadable 拒绝。
  if (needsCwdMigration(process.cwd(), process.env.WORKTREE_DIR)) {
    if (existsSync(join(process.env.WORKTREE_DIR, '.git'))) process.chdir(process.env.WORKTREE_DIR)
    else writeBootLog(`claim: WORKTREE_DIR 缺 .git（疑似已回收的陈尸路径，#878）——不迁移 cwd: ${process.env.WORKTREE_DIR}`)
  }

  // #695：归属 fail-fast——cwd 迁移落位后校验 RUN_ID 归属（per-run 权威源文件在 + cwd 在本 run
  // WORKTREE_DIR 内）。并行会话误 source 共享指针时 RUN_ID 属于别 run，继续执行会污染他人 worktree/日志。
  {
    const own = verifyRunOwnership(process.env.LOG_ROOT)
    if (!own.ok) { writeBootLog(`claim 拒绝: ${own.error}`); console.error(`claim.mjs: ${own.error}`); process.exit(1) }
    // #829：认领装配前复核身份（init-run 之后 local 覆盖仍可能出现）
    const ident = assertGitIdentity()
    if (!ident.ok) {
      writeBootLog(`local git 身份覆盖 global（#829）: ${ident.key}=${ident.value}（origin ${ident.origin}）——${ident.hint}`)
      console.error(`claim.mjs: local git 身份覆盖 global: ${ident.key}（origin ${ident.origin}）——${ident.hint}`)
      process.exit(1)
    }
  }

  // #450：认领前置校验 issue 必须 OPEN——非 OPEN（已关闭/已随 PR 合并）一律拒绝并留痕。
  // 实证：硬编码 issue 号曾误领已 MERGED 的 #447，污染他人 issue 标签（点名路径有校验，claim 本体此前没有）。
  // 状态读不到（gh 瞬时故障）只落 boot log 静默退出——不在健康 issue 上留公开误报评论（对齐 §3.3 重试一次先例）。
  {
    const readState = () => {
      try {
        return JSON.parse(run('gh', ['issue', 'view', N, '--repo', REPO_FULL, '--json', 'state'], { allowFail: true }).stdout || '{}').state ?? ''
      } catch { return '' }
    }
    let state = readState()
    if (!state) { await sleep(2000); state = readState() } // 瞬时读取失败重试一次（§3.3 同款）
    if (state !== 'OPEN') {
      writeBootLog(`claim refused: issue #${N} state=${state || 'unreadable'}（非 OPEN 不认领）`)
      if (state) {
        run('gh', ['issue', 'comment', N, '--repo', REPO_FULL, '-b', `🤖 AI 认领拒绝：#${N} 状态为 ${state}（非 OPEN）——不认领已关闭/已合并的 issue。`], { allowFail: true })
      }
      process.exit(1)
    }
  }

  // ---- #731 归属硬校验（打标前的最终门禁：pick-issue 快筛可能因并发窗口漏过）----
  {
    const MY_DEV = process.env.DEV_ID || ''
    const { labels: ownLabels, sibLists } = gatherOwnershipInputs(N)
    const reason = claimGateReason(ownLabels, sibLists, MY_DEV)
    if (reason) {
      run('gh', ['issue', 'comment', N, '--repo', REPO_FULL, '-b',
        `🤖 AI 认领拒绝：#${N} ${reason}——按「谁建的只能谁接」默认不认领；持有人处理或改打 claim:any/claim:<dev> 放开。`], { allowFail: true })
      writeBootLog(`claim refused: #${N} ${reason}`)
      process.exit(1)
    }
  }

  // ---- #1136 同机并发门禁：活跃锁计数（PID 存活 + 心跳新鲜），达上限即拦截退出——不领 issue、不打标。
  // 门禁放在 §3.1 取锁之前（不把自己数进去）；TOCTOU ±1 容差（吞吐设备哲学，issue #1136 评审记录）。
  {
    const stats = runLockStats(process.env.LOG_ROOT)
    const cap = deriveMaxParallel({ env: process.env })
    if (stats.live >= cap) {
      const msg = `同机活跃 run 已达上限 ${stats.live}/${cap}（当日锁 ${stats.total}，陈锁 ${stats.total - stats.live} 已排除）——稍后重试，或确认本机负载后设 IDD_MAX_PARALLEL 放行`
      writeBootLog(`并发门禁拦截: ${msg}`)
      console.error(`claim.mjs: ${msg}`)
      process.exit(1)
    }
  }

  // ---- §3.1 本地 run 存活锁（#343：互斥→per-run 存活标记——同机并行 run 共存；GitHub label 仲裁才是唯一认领锁；#1136 起锁内含 pid.json 供活性判定）----
  const lockRes = acquireRunLock(process.env.LOG_ROOT, process.env.RUN_ID)
  if (!lockRes.ok) { writeBootLog(`run lock acquire failed: ${lockRes.error}`); process.exit(1) }
  const LOCK = lockRes.lock
  const dropLock = () => rmSync(LOCK, { recursive: true, force: true })
  // §3.5 新建的 run worktree/分支——半途失败时在 exit handler 里回收（成功路径归父 shell 的 cleanup trap）
  let WT_CREATED = ''
  let RUN_BRANCH = ''
  process.on('exit', (code) => {
    if (code !== 0) {
      dropLock() // 失败路径自动清锁
      if (WT_CREATED) {
        // exit handler 不能抛（#373 家族）：removeWorktree 内部 git 子进程失败也须吞掉继续删分支
                // #1899 claim 失败回滚前杀净本 run 自起的 dev 进程
        if (process.env.RUN_ID && process.env.LOG_ROOT) {
          spawnSync(process.execPath, [import.meta.dirname + '/dev-stop.mjs', '--scope', 'run'], { stdio: 'ignore', env: { ...process.env } })
        }
try { removeWorktree(WT_CREATED) } catch { /* Windows 文件锁下 remove 可能半途而废——lib 的双保险回收 */ }
        run('git', ['branch', '-D', RUN_BRANCH], { allowFail: true }) // 此时尚无提交，删掉空分支防堆积
      }
    }
  })
  writeFileSync(join(LOCK, '_meta'), `agent-id=${process.env.AGENT_ID}`) // handler 已注册——此写失败也会清锁

  // ---- #50：认领前置双持检测（第一个 GitHub 共享状态变异点之前的最后闸门）----
  // 并行会话经共享指针/他人 per-run 文件采用本身份时（2026-10-12 双事故形态），
  // 会拿本 AGENT_ID 认领它自己的 issue。同身份名下已有 ≠本 N 的 in-progress 认领
  // 即该信号——fail-fast，不让标签/assignee 落下去。gh 读失败 fail-open（不拿
  // 瞬时故障拦所有认领），boot log 留痕。
  {
    let activeNumbers = []
    try {
      const listed = ghJSON(
        'issue', 'list', '--repo', REPO_FULL, '--state', 'open', '--limit', '100',
        '--json', 'number',
        '--label', `ai-claimed-by-${process.env.AGENT_ID}`, '--label', 'in-progress',
      )
      activeNumbers = (Array.isArray(listed) ? listed : []).map((i) => Number(i.number)).filter((n) => Number.isFinite(n))
    } catch (e) {
      writeBootLog(`#50 双持检测读取失败（fail-open 放行本次认领）: ${String(e?.message ?? e).slice(0, 160)}`)
    }
    const conflicts = conflictingActiveClaim(activeNumbers, N)
    if (conflicts.length > 0) {
      const msg = `身份 ${process.env.AGENT_ID} 已持有进行中认领 #${conflicts.join(', #')}——本次认领 #${N} 拒绝。`
        + '若你未发起那两个认领：你的 run 身份疑似被并行会话借用（per-run env 是文件级 bearer token，无来源证明），'
        + '请停止操作，按 SKILL.md 多调用铁律重新 init-run 建立自己的身份；旧 run 由 recovery-sweep 收尸。'
      writeBootLog(`claim 拒绝（#50 双持检测）: ${msg}`)
      console.error(`claim.mjs: ${msg}`)
      process.exit(1)
    }
  }

  // ---- §3.2 在 GitHub 上认领（in-progress = 生命周期状态；ai-claimed-by-* = 认领锁）----
  ensureLabel('in-progress', 'agent 认领执行中', 'FBCA04')
  ensureLabel('review-required', '重大变更（risk-policy denyByDefault 类）——不进无人值守池，唯一执行方式是显式点名', 'D93F0B')
  ensureLabel('delivered', 'PR 已合并但 AC 有遗留项，等主管裁决', '1D76DB')
  ensureLabel('ai-claimed', 'AI 认领（idd）', 'D4C5F2')
  run('gh', ['label', 'create', `ai-claimed-by-${process.env.AGENT_ID}`, '--description', `认领锁（idd agent=${process.env.AGENT_ID}）`, '--color', 'BFD4F2'], { allowFail: true })
  const claim = run('gh', ['issue', 'edit', N, '--add-assignee', '@me', '--add-label', 'ai-claimed', '--add-label', 'in-progress', '--add-label', `ai-claimed-by-${process.env.AGENT_ID}`], { allowFail: true })
  if (!claim.ok) { writeBootLog(`gh issue edit claim failed on #${N}: ${claim.stderr.slice(0, 200)}`); process.exit(1) }
  run('gh', ['issue', 'edit', N, '--remove-label', 'deferred'], { allowFail: true }) // deferred 摘除单独执行，不能拖垮认领
  // #730 系列锁：holder:<dev> 标记本 dev 正持有此 issue（pick-issue 同父兄弟 step 门控的依据）。
  // 生命周期与 ai-claimed-by-* 绑定（releaseClaim / recovery-sweep 清扫时一并摘除）。DEV_ID 缺失跳过。
  if (process.env.DEV_ID) {
    run('gh', ['label', 'create', `holder:${process.env.DEV_ID}`, '--description', `step 系列当前持有者（dev=${process.env.DEV_ID}）`, '--color', 'C2E0C6'], { allowFail: true })
    run('gh', ['issue', 'edit', N, '--add-label', `holder:${process.env.DEV_ID}`], { allowFail: true })
  }
  run('gh', ['issue', 'comment', N, '-b', `🤖 AI 认领 #${N}（agent=${process.env.AGENT_ID}）。目标：${goal}。预期交付：PR。`], { allowFail: true })

  // ---- §3.3 仲裁（唯一的跨机协调点：最早打标者胜出，name 打破同刻平局）----
  let winner = winningLabel(N)
  if (!winner) await sleep(2000).then(() => { winner = winningLabel(N) }) // 瞬时读取失败重试一次
  if (winner !== `ai-claimed-by-${process.env.AGENT_ID}`) {
    if (!winner) {
      // §3.2 已成功（claim.ok）但 timeline 两次都读不回：释放避免死锁
      releaseClaim(N, 'claim events read failed twice; releasing to avoid dead lock')
      writeBootLog(`claim label missing after retry on #${N} — timeline read failure`)
    } else {
      const winnerId = winner.slice('ai-claimed-by-'.length)
      releaseClaim(N, `检测到并发认领，winner=@${winnerId}（earlier createdAt）`)
      // #1182：败者路径必须留痕——静默 exit 1 令多机并行排障无从下手
      writeBootLog(`claim lost arbitration on #${N}: winner=${winnerId}（本机 ${process.env.AGENT_ID} 败出）`)
      console.error(`claim.mjs: 仲裁败出 #${N} —— winner=@${winnerId}（earlier createdAt），本 run 释放退出`)
    }
    process.exit(1) // 败者/失败都是 run 结束——exit 0 会被父 shell 当成功继续跑
  }

  // ---- #731 仲裁胜出后置复查：打标与仲裁之间的窗口期归属标签被盖写（如他人补 creator:other）时释放退出 ----
  {
    const MY_DEV = process.env.DEV_ID || ''
    const { labels: postLabels, sibLists: postSibs } = gatherOwnershipInputs(N)
    const reason = claimGateReason(postLabels, postSibs, MY_DEV)
    if (reason) {
      releaseClaim(N, `仲裁胜出后归属复查失败：${reason}`)
      writeBootLog(`claim post-arbitration gate failed on #${N}: ${reason}`)
      process.exit(1)
    }
  }

  // ---- §3.3.5 域感知互斥（#1877）：同 biz:* 域另一机活跃持锁 → 拦截退出 ----
  // 仓库级 rebase 撞车的认领策略补丁（docs/prod 同域并行写）。查询失败 fail-open——
  // GitHub label 仲裁兜底同 issue 正确性，域锁只是先验收窄。
  {
    const selfLabels = ghJSON('issue', 'view', N, '--repo', REPO_FULL, '--json', 'labels').labels.map((l) => l.name)
    const domains = bizSlugs(selfLabels)
    if (domains.length > 0) {
      const held = []
      for (const d of domains) {
        const r = run('gh', ['issue', 'list', '--repo', REPO_FULL, '--state', 'open', '--label', d, '--limit', '50', '--json', 'number,labels'], { allowFail: true })
        if (!r.ok) { writeBootLog(`domain-lock: ${d} 查询失败，fail-open`); continue }
        for (const it of JSON.parse(r.stdout || '[]')) {
          if (String(it.number) !== String(N)) held.push({ number: it.number, labels: (it.labels ?? []).map((l) => l.name) })
        }
      }
      const lock = domainLockBlocked(selfLabels, held, process.env.AGENT_ID)
      if (lock.blocked) {
        const reason = `域感知互斥：${domains.join(', ')} 已由其他 run 持有（issue ${lock.holders.join(', ')}）——同域串行防 docs/prod 撞车（#1877）`
        writeBootLog(`claim blocked on #${N}: ${reason}`)
        run('gh', ['issue', 'comment', String(N), '--repo', REPO_FULL, '-b', `🤖 认领被域锁拦截（agent=${process.env.AGENT_ID ?? 'unknown'}）：${reason}`], { allowFail: true })
        console.error(`claim.mjs: ${reason}`)
        process.exit(1)
      }
    }
  }

  // ---- §3.4 Origin 标记（user 提出 vs AI 提出，决定评审/通知路径）----
  const repoAuthor = ghJSON('repo', 'view', '--json', 'owner').owner.login
  let labels = ghJSON('issue', 'view', N, '--repo', REPO_FULL, '--json', 'labels').labels.map((l) => l.name)
  let origin = labels.find((l) => l.startsWith('origin/'))
  if (!origin) {
    // 未标记的历史 issue：按创建者推断——agent 账号建的算 ai，其余算 user。
    // 网络失败取到空值时按 user 处理（更保守：走人工评审路径）
    const author = run('gh', ['issue', 'view', N, '--repo', REPO_FULL, '--json', 'author', '--jq', '.author.login'], { allowFail: true }).stdout.trim()
    const me = run('gh', ['api', 'user', '--jq', '.login'], { allowFail: true }).stdout.trim()
    origin = author && me && author === me ? 'origin/ai' : 'origin/user'
    ensureLabel('origin/user', '用户提出', '0E8A16')
    ensureLabel('origin/ai', 'AI 提出（agent 自审 + 通知仓库 author）', 'D93F0B')
    run('gh', ['issue', 'edit', N, '--repo', REPO_FULL, '--add-label', origin], { allowFail: true })
  }

  // ---- §3.5 run worktree + 分支 + 运行日志（认领 run 一律隔离开发，主检出永远停在干净的 main）----
  const day = new Date().toISOString().slice(0, 10)
  const BRANCH = `${branchType}/${day}-${slug}-${process.env.RUN_ID}`
  RUN_BRANCH = BRANCH
  const LOG = join(process.env.LOG_ROOT, day, `${process.env.RUN_ID}.md`)
  mkdirSync(join(process.env.LOG_ROOT, day), { recursive: true })

  // —— §3.6 install 启动（#1883：两条 worktree 路径共用）——
  // 此前整套 install 机制只存在于「干净主检出→新建 worktree」分支；脏主检出复用兜底 worktree 的
  // 路径只有 fetch+checkout -b，零 install 步骤也不落留痕，install-wait 按契约找 sidecar/pidfile 必提前失败。
  const installSidecar = () => join(process.env.LOG_ROOT || '', day, `${process.env.RUN_ID}-install.log`)
  // #1134：同步回退路径（IDD_INSTALL_BG=0 或 spawn 失败）同样持 pkg-cache 信号量——否则绕过互斥
  const syncInstall = (wtDir) => {
    // #1345：命令与信号量工具名经包管理器探测/IDD_INSTALL_CMD 覆盖（与 install-bg 同规）
    const pm = detectPackageManager(wtDir)
    // #66：manifest 缺失仓无可装——pm.cmd=null 时跳过（信号量也不采集），返回 skipped 语义
    const skipReason = installSkipReason(pm)
    if (skipReason) return { ok: true, skipped: true, stdout: `[skip] ${skipReason}`, stderr: '' }
    const slotName = `pkg-cache:${pm.tool}`
    const s = acquireSlot(machineSlotBase(), slotName, { timeoutMs: 30 * 60_000, pollMs: 1_000 })
    if (!s.ok) {
      // #1272：create-failed 是基础设施错误（如 Windows 冒号名 ENOENT）——降级无锁 install
      // （信号量仅吞吐设备，§3.6）；busy 才维持失败（真并发占满，降级破坏互斥初衷）
      if (s.kind !== 'create-failed') return { ok: false, stderr: `pkg-cache slot busy: ${s.error}` }
      console.error(`pkg-cache slot 创建失败，降级无锁 install（#1272）: ${s.error}`)
      return run(pm.cmd[0], pm.cmd.slice(1), { allowFail: true, cwd: wtDir, env: noGitEnv(), timeoutMs: 30 * 60_000 })
    }
    try {
      return run(pm.cmd[0], pm.cmd.slice(1), { allowFail: true, cwd: wtDir, env: noGitEnv(), timeoutMs: 30 * 60_000 })
    } finally {
      releaseSlot(machineSlotBase(), slotName, s.slotDir)
    }
  }
  const markSyncDone = (sidecar, sync, why) => {
    // #1432：同步/回退路径必须落 sidecar [done] 终态——install-wait 按 #1335 收口，不得因缺 sidecar 误报
    try { appendFileSync(sidecar, `[done] rc=${sync?.ok ? 0 : 1} (${why})\n`) } catch { /* 尽力 */ }
    if (!sync?.ok) writeBootLog(`同步 install 失败（${why}）: ${sync?.stderr ?? ''}`)
  }
  const startInstallBg = (wtDir) => {
    const sidecar = installSidecar()
    let bg = spawnDetached(join(SCRIPTS_DIR, 'install-bg.mjs'), [wtDir, sidecar], { outPath: sidecar })
    // #1432：spawn 同步写 sidecar 后校验真在——防 openSync/appendFileSync 静默失败（Windows AV/文件锁）
    // 令 ok:true 但 sidecar 缺失，install-wait 依 #1335 契约误报提前失败
    if (bg?.ok && !existsSync(sidecar)) bg = { ok: false, error: 'sidecar not created after spawn' }
    if (!bg?.ok) {
      const sync = syncInstall(wtDir)
      markSyncDone(sidecar, sync, `sync fallback: ${bg?.error ?? 'spawn failed'}`)
      appendFileSync(LOG, `- [${nowStamp()}] install spawn 失败已回落同步 install（${bg?.error ?? ''}），sidecar 已落 sync fallback 终态\n`)
      return sidecar
    }
    // #1335：pid 落盘——install-wait 在 sidecar 缺失（spawn 崩溃/未启动）时据此判活性提前失败，不空等 20min
    try { writeFileSync(join(dirname(sidecar), `${process.env.RUN_ID}-install.pid`), String(bg.pid)) } catch { /* 尽力 */ }
    appendFileSync(LOG, `- [${nowStamp()}] install 后台化: pid=${bg.pid} sidecar=${sidecar}——首个依赖步骤前 node ${SCRIPTS_DIR}/install-wait.mjs（IDD_INSTALL_BG=0 回退同步）\n`)
    return sidecar
  }
  const bgEnabled = process.env.IDD_INSTALL_BG !== '0'

  // 隔离检测：git-dir ≠ git-common-dir 即已处于 linked worktree（§0 脏树/WIP 兜底已迁入）
  const toAbs = (p) => (p ? resolve(p) : '')
  const gitDir = toAbs(run('git', ['rev-parse', '--git-dir'], { allowFail: true }).stdout.trim())
  const gitCommon = toAbs(run('git', ['rev-parse', '--git-common-dir'], { allowFail: true }).stdout.trim())
  if (gitDir && gitDir !== gitCommon) {
    // #1259：复用 worktree 建分支的基点判定——契约 §3.5 要求基点为最新 upstream/main。
    // 从当前 HEAD 拉分支会把上一 run 的提交带进新分支（batch 实测 rebase 必冲突）。
    run('git', ['fetch', 'upstream', '--prune'], { allowFail: true })
    const mainHead = run('git', ['rev-parse', 'upstream/main'], { allowFail: true }).stdout.trim()
    const mergeBase = mainHead ? run('git', ['merge-base', 'upstream/main', 'HEAD'], { allowFail: true }).stdout.trim() : ''
    const base = claimBaseRef(mainHead, mergeBase)
    if (base.warn) writeBootLog(`claim 建分支基点警告：${base.warn}`)
    const refArgs = base.ref ? ['-b', BRANCH, base.ref] : ['-b', BRANCH]
    if (!run('git', ['checkout', ...refArgs], { allowFail: true }).ok) {
      // 基点切换失败（WIP 与新基冲突等兜底场景）——退回 HEAD 基点，rebase 阶段机械解
      if (!run('git', ['checkout', '-b', BRANCH], { allowFail: true }).ok) {
        writeBootLog(`git checkout -b ${BRANCH} failed`); process.exit(1)
      }
      writeBootLog(`#1259 git checkout -b ${BRANCH} ${base.ref ?? ''} 失败——退回 HEAD 基点（WIP 兜底场景）`)
    }
    // #1883：复用路径此前零 install——依赖全空且 install-wait 契约必提前失败；与新建路径共用同一启动逻辑
    if (bgEnabled) startInstallBg(process.env.WORKTREE_DIR)
    else markSyncDone(installSidecar(), syncInstall(process.env.WORKTREE_DIR), 'sync install')
  } else {
    // 干净主检出——基于最新 upstream/main 新建一次性 run worktree（§6 的 rebase 因此通常无操作）。
    // 先记 WT_CREATED 再装配——createRunWorktree 任一阶段失败由 exit handler 回收（含空分支删除）
    const WT = newRunWorktreePath()
    WT_CREATED = WT
    // #1134 同机装配并发门控：pnpm 全局 store 互斥下多会话并行装配会静默串行排队
    // （实测 30min+ 零输出，用户以为死机）。LOG_ROOT 下的命名信号量限同机并发装配数
    // （默认 2），排队期间心跳照常（#1136 活性判定），超时明确报『同机装配拥挤』退出。
    const envNum = (k, d) => { const v = Number(process.env[k]); return Number.isFinite(v) && v > 0 ? v : d }
    const gate = acquireSlot(process.env.LOG_ROOT, 'worktree-assemble', {
      limit: envNum('IDD_ASSEMBLE_SLOTS', 2),
      timeoutMs: envNum('IDD_ASSEMBLE_WAIT_MS', 15 * 60_000),
      pollMs: 1_000,
    })
    if (!gate.ok) {
      writeBootLog(`同机装配拥挤: ${gate.error}——稍后重试或调大 IDD_ASSEMBLE_SLOTS`)
      console.error(`claim.mjs: 同机装配拥挤（${gate.error}）——等待 ${Math.round(envNum('IDD_ASSEMBLE_WAIT_MS', 15 * 60_000) / 60_000)}min 超时退出，不静默排队`)
      process.exit(1)
    }
    let res = null
    try {
      // #1136 install 后台化：claim 只同步做 add+装配自检（秒级），install 转分离进程持机器级
      // pkg-cache 信号量执行——agent 在 §4.0 方案评审（无需 node_modules）期间并行等待，
      // 首个依赖步骤前调 install-wait.mjs 同步收口。IDD_INSTALL_BG=0 回退同步（排障用）。
      // #1291：spawn 必须等装配+自检完成——install-bg 与 git worktree add 的 checkout 并发时，
      // pnpm install 抢在 package.json 落盘前启动会以 ERR_PNPM_NO_PKG_MANIFEST 秒败。
      // #1883：install 统一移到 verify 之后由 startInstallBg/markSyncDone 承载（两条路径共用），
      // 装配阶段一律 install: skipped。
      res = createRunWorktree(WT, ['-b', BRANCH, 'upstream/main'], { install: () => ({ ok: true, skipped: true }) })
    } finally {
      releaseSlot(process.env.LOG_ROOT, 'worktree-assemble', gate.slotDir)
    }
    if (!res.ok) { writeBootLog(`worktree ${res.stage} failed: ${WT} ${res.error}`); process.exit(1) }
    // #816：成功路径边界断言——装配器内部自检通过后，以消费方视角再验一次（.git 文件 +
    // worktree list 注册 + 根 manifest）。并行 run 的 GIT_*/文件锁竞态下任何静默半装配
    // 在此拦截回收，绝不流出坏 worktree 给 cd 之后的 git 调用链。
    const healthy = verifyRunWorktree(WT)
    if (!healthy.ok) { writeBootLog(`worktree post-verify failed: ${WT} ${healthy.errors.join('; ')}`); process.exit(1) }
    // #1291：装配+自检通过（根 manifest 已确认在位）后才启动 install，消除与 checkout 的竞态；
    // spawn 失败回落同步 install（保持 #1136 之前的兜底行为，不静默丢失 install）
    if (bgEnabled) startInstallBg(WT)
    else markSyncDone(installSidecar(), syncInstall(WT), 'sync install')
    // #1145：WORKTREE_DIR 落进锁目录——§1.3 sweep 的 findLiveGuard 据此识别活跃 run，不再误收
    writeLockWorktree(LOCK, WT)
  }
  // #1145：复用 §0 兜底 worktree 时（WT_CREATED 为空）同样落锁映射，sweep 守卫不留死角
  if (!WT_CREATED && process.env.WORKTREE_DIR) writeLockWorktree(LOCK, process.env.WORKTREE_DIR)
  const title = ghJSON('issue', 'view', N, '--json', 'title').title
  const stats0 = runLockStats(process.env.LOG_ROOT) // 日志头观测（含本 run 的锁）
  appendFileSync(LOG, [
    `# ${day} — AI 工作日志`,
    '## 目标',
    '<target description or "next" + the issue chosen>',
    '## 任务',
    `- Issue: #${N} — ${title}`,
    '- 类型: <spec-driven | self-prd>',
    `- 分支: ${BRANCH}`,
    `origin=${origin} repo_author=${repoAuthor}`,
    `- [${nowStamp()}] 同机并行 run: 活跃 ${stats0.live}/上限 ${stats0.cap}（当日 ${stats0.total}，陈锁 ${stats0.total - stats0.live} 已排除；#343 不互斥，#1136 活性判定）`,
    '',
  ].join('\n'))

  // #782：claim 输出合并落账进 per-run 权威源——多 Bash 调用驱动（每调用独立 shell）时
  // caller 漏 export LOG 会令 guard appendLog 断链；权威源自加载设计要求 claim 侧闭环。
  // 失败仅 boot log 留痕不阻断认领（stdout exports 仍是第一恢复路径）。
  // #827：干净主检出时 claim §3.5 才新建 run worktree——init-run 阶段 WORKTREE_DIR 为空、
  // SKILL_DIR 仍指主检出（可能停在陈旧分支）；此处解析 worktree 内脚本目录并覆盖。
  const sd = resolveScriptsDir({ mainScriptsDir: process.env.SKILL_DIR || '', worktreeDir: WT_CREATED || '' })
  if (sd.drifted) writeBootLog(`主检出脚本落后于 upstream/main（#827）——SCRIPTS_DIR 已改用 worktree 副本: ${sd.scriptsDir}`)
  const persistRes = persistClaimEnv(process.env.LOG_ROOT, {
    RUN_ID: process.env.RUN_ID,
    LOG,
    BRANCH,
    WORKTREE_DIR: WT_CREATED || process.env.WORKTREE_DIR || '',
    ISSUE_N: N,
    SCRIPTS_DIR: sd.scriptsDir,
  })
  if (!persistRes.ok) writeBootLog(`claim: persistClaimEnv 失败——${persistRes.error}`)

  // #846 的认领产物落账由上方 persistClaimEnv（#782 合并语义）承载——
  // 此处不再整体重写 per-run 文件（覆盖语义会丢 ISSUE_N/SCRIPTS_DIR 等已落账键）。

  // export LOG：guard.mjs 等子进程要往运行日志写拦截记录
  // WORKTREE_DIR：新建 run worktree 时覆盖 init-run 的空值；复用 §0 兜底时与其一致——调用方据此 cd
  console.log(`export LOG="${LOG}"`)
  console.log(`export WORKTREE_DIR="${WT_CREATED || process.env.WORKTREE_DIR || ''}"`)
  console.log(`export BRANCH="${BRANCH}"`) // export：deliver 显式 refspec 的 detached 兜底（#351）
  if (sd.scriptsDir !== (process.env.SKILL_DIR || '')) console.log(`export SCRIPTS_DIR="${sd.scriptsDir}"`) // #827
  console.log(`ORIGIN="${origin}"`)
  console.log(`REPO_AUTHOR="${repoAuthor}"`)
  console.log(`LOCK="${LOCK}"`)

  function sleep(ms) { return new Promise((r) => setTimeout(r, ms)) }
}

