// §6.4 收尾：有界等待 auto-merge（上限 20 分钟）→ AC 全绿则关闭 issue，有遗留则打 delivered 留裁决。
// 等待期间轮询 PR checks 与合并度：任一 FAILURE（CI 红灯）或 PR 与 main 冲突（CI 只跑 PR head，
// 冲突 PR 可全绿却永远等不来合并）立即退出等待，写日志 + issue 评论 @仓库 author（#286）。
// #754：等待期 stale-checks watchdog——head 连续 3 轮零 check-run（pull_request 工作流未触发）
// 时自动 close+reopen 一次触发 reopened 重跑，防 checks 缺失令 auto-merge 永久落空。
//
// 用法: node finalize.mjs <issue-number> <pr-number> <log-file> <AC总结> [repo-author] [issue-author]
//                         [--delivered "<遗留清单>"]
//   <AC总结> = 评论里的验收勾选清单（agent 从交付小节抄来），不能留模板占位。
//   <repo-author>/<issue-author> 用于评论的显式 @mention（GitHub 通知只认 @，#111 教训）。
//   --delivered = **有未决遗留项**时用（#587）：等待/红灯/回收流程完全一致，只把终局动作从
//     `issue close` 换成 `issue edit --add-label delivered` + 带 @mention 的裁决评论。
//     必须附非空遗留清单，否则 fail-fast——静默打标等于把遗留项埋掉。
//   两种模式的选择由 agent 在合并后逐条核对 AC + 确认 docs/prod/<biz>/prd.md 状态同步后决定。
import { spawnSync } from 'node:child_process'
import { appendFileSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { run, REPO_FULL, removeWorktree, deleteRunBranch, mainCheckoutRoot, loadEnvStateFile, stripClaimLabels, pushWithLease, remoteDefaultBranch, syncSleep, runBranchGuard, cleanupWorktreeGuard, touchRunHeartbeat, archiveWorktreeDiff, clearVerifyRed } from '../core/lib.mjs'

// #381③：exit 回收只在 run 终态（PR 合并 + issue 关闭）触发。pending/CI 红灯路径 run 仍在
// 进行（同 run 修复推送例外、rebase 重推都要用 worktree），无条件回收会抽走正在使用的工区
// （wenen-33824 实录：verify 四门误红 + 未 commit 内容丢失）。终态后的回收幂等——
// cleanup.mjs 对已删目录无操作。markRunCompleted 导出供终态路径置位与测试接缝。
// #1139：终态同时回收本地 run 分支——worktree remove 不删分支 ref，正常路径每 run 泄漏一条；
// deleteRunBranch 自带 runBranchGuard 三重守卫，非终态路径（红灯/冲突/护栏）不经过此处。
// #1841：exit handler 回收前过 cleanupWorktreeGuard（与 cleanup.mjs 同款双重校验）——env 被
// 并行会话覆写（#1168 形态②）时终态静默删掉别 run 活 worktree，比 cleanup 更隐蔽（exit 静默）。
let runCompleted = false
export const markRunCompleted = () => { runCompleted = true }
process.on('exit', () => {
  if (!runCompleted) return
  const wt = process.env.WORKTREE_DIR
  // #30：worktree 删除后 process.cwd() 可能已消失——下方 deleteRunBranch 的 git 调用必须锚定
  // 仍存在的主检出根。此刻 worktree 尚在、cwd 有效，首选 mainCheckoutRoot；兜底 LOG_ROOT
  // 约定（<repoRoot>/.agents/logs）。此前未传 cwd，删 worktree 后 git 双查失败走 fail-closed
  // 「git unavailable」被静默吞掉，本地 run 分支原样残留且日志无痕（实测单机积 40 条）。
  const repoRoot = mainCheckoutRoot(process.cwd())
    || (process.env.LOG_ROOT ? process.env.LOG_ROOT.replace(/\.agents\/logs$/, '') : '')
  if (wt) {
    try {
      const g = cleanupWorktreeGuard(process.env.LOG_ROOT, process.env.RUN_ID, wt)
            // #1899 终态回收 worktree 前杀净本 run 自起的 dev 进程——回收残留防护
      if (wt && process.env.RUN_ID && process.env.LOG_ROOT) {
        spawnSync(process.execPath, [import.meta.dirname + '/../execute/dev-stop.mjs', '--scope', 'run'], { stdio: 'ignore', env: { ...process.env } })
      }
if (g.ok) {
        // cwd 铁律配套：删除前检测调用方 shell 是否停在 worktree 内，删除后必须给出归位指令
        const inside = process.cwd() === wt || process.cwd().startsWith(wt + '/')
        // #1027：终态也可能有未提交残留（合并后 last-mile 改动）——回收前 best-effort 存档；
        // 同时清红灯标记：run 真正结束，防陈旧标记误拦同 RUN_ID 的后续 cleanup。
        try { archiveWorktreeDiff(wt, process.env.LOG_ROOT, process.env.RUN_ID) } catch { /* exit handler 不能抛 */ }
        clearVerifyRed(process.env.LOG_ROOT, process.env.RUN_ID)
        removeWorktree(wt)
        if (inside && process.env.LOG_ROOT) {
          const repoRoot = process.env.LOG_ROOT.replace(/\.agents\/logs$/, '')
          console.log(`\n## cwd 归位（强制）：worktree 已回收，立刻执行 cd ${repoRoot} 再发下一条命令`)
        }
      }
      else console.error(`## recovery: exit handler worktree 回收被拒（${g.reason}）: ${g.error ?? ''}`)
    } catch { /* exit handler 不能抛 */ }
  }
  const br = process.env.BRANCH
  if (br) {
    try {
      const d = deleteRunBranch(br, { cwd: repoRoot || undefined })
      // missing 是幂等正常态不刷屏；其余 skip/失败必须留痕——静默吞正是 #30 长期无人察觉的原因
      if (d && d.skipped && d.reason && d.reason !== 'missing') {
        console.error(`## recovery: run branch 回收 skipped: ${br}: ${d.reason}`)
      }
    } catch (e) { console.error(`## recovery: run branch 回收异常: ${br}: ${e?.message ?? e}`) }
  }
})

// #1139：merged 后 best-effort 删远端 head 分支——repo delete_branch_on_merge=false 时
// upstream 每 PR 泄漏一条（实测残留 37 个）。合并后 head 分支内容已进 main，删除与 GitHub
// auto-delete 惯例一致；已被设置/人工删除时失败无害（allowFail），结果写 LOG 不影响终态。
// #1841：删除前过 runBranchGuard——BRANCH 被 env 污染（#471/#1168 串号家族）时旧实现裸删
// 任意远端分支（GitHub 只拦默认分支）；与同进程 pushWithLease/deleteRunBranch 同守卫标准。
function deleteRemoteRunBranch(branch) {
  if (!branch) return
  const guard = runBranchGuard(branch)
  if (!guard.allowed) {
    try {
      appendFileSync(process.env.LOG ?? '', `## 分支回收: remote ${branch} → 拒删（runBranchGuard: ${guard.reason}）\n`)
    } catch { /* 日志失败不影响终态 */ }
    return
  }
  const r = run('git', ['push', 'upstream', '--delete', branch], { allowFail: true })
  try {
    appendFileSync(process.env.LOG ?? '', `## 分支回收: remote ${branch} → ${r.ok ? 'deleted' : 'skip（已被删除或无权限，allowFail）'}\n`)
  } catch { /* 日志失败不影响终态 */ }
}

// ---- CI 红灯判定（纯函数，finalize.test.mjs 覆盖）----

// gh pr checks --json 的输出里有任一失败结论即红灯；解析失败/空输出不误报（继续等待）。
// #1878：finalize 等待上限 env 可配（默认 20min 不变，向后兼容）；纯函数供单测。
export function resolveFinalizeWait(env = process.env) {
  const v = Number(env.IDD_FINALIZE_WAIT_MS)
  const ms = Number.isFinite(v) && v > 0 ? v : 20 * 60_000
  return { ms, polls: Math.max(1, Math.floor(ms / 60_000)) }
}

// #1878：BLOCKED 提前退出判定（纯）——branch protection/评审缺失等待不会自愈，
// 烧满 20min 无增益。conflicted/DIRTY 不在此列（有自愈路径），UNSTABLE 是 CI 红灯（红灯路径管）。
export function isBlockedStuck(mergeStateStatus) {
  return mergeStateStatus === 'BLOCKED'
}

export function anyCheckFailed(checksJson) {
  let checks = null
  try { checks = JSON.parse(checksJson || '') } catch { return false }
  if (!Array.isArray(checks) || checks.length === 0) return false
  return checks.some((c) => c?.bucket === 'fail' || c?.state === 'FAILURE')
}

// 失败 check 的可读清单（名字 — 链接），供日志与评论共用；无失败返回空串。
export function formatFailedChecks(checksJson) {
  let checks = null
  try { checks = JSON.parse(checksJson || '') } catch { return '' }
  if (!Array.isArray(checks)) return ''
  return checks
    .filter((c) => c?.bucket === 'fail' || c?.state === 'FAILURE')
    .map((c) => `- ${c.name}${c.link ? ` — ${c.link}` : ''}`)
    .join('\n')
}

// gh pr view --json state,mergeable,mergeStateStatus 一次查询两用：终态判定 + 冲突判定（纯函数）。
// 冲突只认确定信号（mergeable=CONFLICTING 或 mergeStateStatus=DIRTY）；UNKNOWN 是 GitHub 还在
// 计算合并度，解析失败/空输出是查询兜底——都不误报，继续等待，不许把在途 PR 判成冲突白退 20 分钟。
export function parsePrView(prJson) {
  let v = null
  try { v = JSON.parse(prJson || '') } catch { return { merged: false, conflicted: false } }
  return {
    merged: v?.state === 'MERGED',
    conflicted: v?.mergeable === 'CONFLICTING' || v?.mergeStateStatus === 'DIRTY',
    blocked: v?.mergeStateStatus === 'BLOCKED', // #1878：branch protection/评审缺失——等待不自愈
  }
}

// ---- #754：stale-checks watchdog（纯函数，finalize.test.mjs 覆盖）----
// 实测形态：PR #742 全程（opened/push/close+reopen）零 pull_request run，head check-runs
// total_count=0——GitHub 侧事件吞没不可控不可复现，只能等待侧兜底（issue 期望的第二形态）。

// headRefOid 提取（与 parsePrView 同一份 --json 输出共用，parsePrView 返回形状不动）。
// 缺失/非法/空输出返回 ''——空 sha 不发起 check-runs 查询。
export function parseHeadSha(prJson) {
  try { return JSON.parse(prJson || '')?.headRefOid ?? '' } catch { return '' }
}

// PR state 提取（同上共用）。nudge 只对 OPEN 的 PR——人工关闭的 PR 不自动复活（保守：确定信号才动作）。
export function parsePrState(prJson) {
  try { return JSON.parse(prJson || '')?.state ?? '' } catch { return '' }
}

// gh api commits/{sha}/check-runs --jq .total_count 的解析。空/非数字/负数（查询失败）返回 -1，
// 不参与 stale 判定——瞬时 API 失败不得误触发 close+reopen。
export function parseCheckRunCount(out) {
  const n = Number.parseInt((out ?? '').trim(), 10)
  return Number.isFinite(n) && n >= 0 ? n : -1
}

// stale 阈值：连续 3 轮（≈3 分钟）head 零 check-run。ci-guard 无 paths 过滤——任何活 PR
// 正常一分钟内必有 check-run；3 分钟零 check 只能是 pull_request 工作流未触发。
export const STALE_CHECKS_POLL_THRESHOLD = 3

// 判定状态机：count=0 逐轮累计；达阈值且未 nudge 过 → nudge 一次（整个等待期至多一次，防循环
// 扰动）；count>0 / 查询失败（-1）复位累计。返回值即下一轮输入（nudged 置位后不可逆）。
export function staleChecksDecision({ count, stalePolls = 0, nudged = false }) {
  if (count !== 0) return { nudge: false, stalePolls: 0, nudged }
  const next = stalePolls + 1
  if (!nudged && next >= STALE_CHECKS_POLL_THRESHOLD) return { nudge: true, stalePolls: 0, nudged: true }
  return { nudge: false, stalePolls: next, nudged }
}

// ---- 参数解析（纯函数，finalize.test.mjs 覆盖）----

// #1214：watchdog close+reopen 兜底的 reopen 重试与终态校验——reopen 可能因 head 被并发
// force-push（auto-rebase）失败（PR #1206 实测），静默留 PR 于 closed 即永久关单。close/reopen/view
// 为 thunk 注入（主流程包 gh 调用，测试注入假实现）；每次 reopen 后查 state，OPEN 即成功、
// MERGED 即停，重试耗尽仍 CLOSED 由调用方告警退出。sleep(i) 为退避（第 i 次重试前）。
export function nudgeStalePr({ close, reopen, view, sleep = () => {}, attempts = 3 }) {
  close()
  for (let i = 0; i < attempts; i++) {
    if (i > 0) sleep(i)
    const ok = reopen()
    if (!ok) continue
    const st = view()
    if (st === 'OPEN') return { reopened: true, tries: i + 1 }
    if (st === 'MERGED') return { reopened: false, merged: true, tries: i + 1 }
  }
  return { reopened: false, tries: attempts }
}

// #587：`--delivered <遗留清单>` 从位置参数中剥离，位置参数的既有顺序与语义不变（向后兼容）。
// flag 可出现在任意位置；清单为空/空白视同缺失，由调用方 fail-fast。
export function parseFinalizeArgs(argv) {
  const positional = []
  let delivered = false
  let notes = null
  let noWait = false
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--no-wait') { noWait = true; continue }
    if (argv[i] !== '--delivered') { positional.push(argv[i]); continue }
    delivered = true
    const next = argv[i + 1]
    if (next !== undefined && !next.startsWith('--')) {
      notes = next.trim() || null
      i++ // 清单已消费，不落入位置参数
    }
  }
  return { positional, delivered, notes, noWait }
}

// @mention 去重：仓库 owner 与 issue 创建者同人时只 @ 一次（#111——GitHub 通知只认 @）。
export const formatMentions = (repoAuthor, issueAuthor) =>
  [...new Set([repoAuthor, issueAuthor].filter(Boolean).map((u) => `@${u}`))].join(' ')

// ---- #1161：PR 冲突同 run 自愈（注入序列，finalize.test.mjs 覆盖）----
// 背景：冲突交下一 run = 跨会话返工——新 run 对 PR 分支上已有 commit 无采纳路径，agent 只能
// 重做实现；而 worktree+PR 模式下对本 run 自己的 PR 分支 lease 重推是安全的（分支自有、
// lease 杜绝覆盖他人推进）。序列：fetch upstream → 取 PR 分支远端 sha 作 lease 锚 →
// rebase.mjs 机械解 → pushWithLease 守卫重推。任一环失败即止；rebase 失败（非机械冲突）
// 置 manual=true 引导 agent 同 run 手工解冲突，push 失败属推送语义不引导手工。
export function healConflict({ branch, fetch, revParse, rebase, push }) {
  const fr = fetch()
  if (!fr?.ok) return { ok: false, step: 'fetch', error: new Error(fr?.stderr || 'fetch upstream 失败') }
  const rr = revParse(`refs/remotes/upstream/${branch}`)
  const expectSha = (rr?.stdout ?? '').trim()
  if (!rr?.ok || !expectSha) return { ok: false, step: 'revParse', error: new Error('无法取 PR 分支远端 sha——lease 无锚，拒绝重推') }
  const rb = rebase()
  if (!rb?.ok) return { ok: false, step: 'rebase', manual: true, error: new Error(rb?.stderr || 'rebase 失败（含非机械冲突）') }
  const pr = push(expectSha)
  if (!pr?.ok) return { ok: false, step: 'push', error: new Error(pr?.stderr || 'lease push 失败') }
  return { ok: true, expectSha }
}

// ---- 主流程（直接执行时才跑，测试 import 纯函数不触发）----

const USAGE = '用法: finalize.mjs <issue-number> <pr-number> <log-file> <AC总结> [repo-author] [issue-author] [--delivered "<遗留清单>"] [--no-wait]'

async function main() {
  // #471：caller pollution 防御——以 per-run env 文件为权威源；失败不阻断
  if (process.env.LOG_ROOT) loadEnvStateFile(process.env.LOG_ROOT)
  const { positional, delivered: deliveredMode, notes: leftoverNotes, noWait } = parseFinalizeArgs(process.argv.slice(2))
  const [nArg, prArg, LOG, acSummary, repoAuthor = '', issueAuthor = ''] = positional
  for (const [name, v] of [['issue-number', nArg], ['pr-number', prArg], ['log-file', LOG], ['AC总结', acSummary]]) {
    if (!v) { console.error(`缺少参数 ${name}。${USAGE}`); process.exit(1) }
  }
  // 静默打 delivered 会让遗留项无人可查——宁可拒绝执行
  if (deliveredMode && !leftoverNotes) {
    console.error(`--delivered 必须附非空遗留清单（裁决依据）。${USAGE}`)
    process.exit(1)
  }
  const N = nArg, PR_N = prArg
  const mentions = formatMentions(repoAuthor, issueAuthor)

  const prView = () => run('gh', ['pr', 'view', PR_N, '--repo', REPO_FULL, '--json', 'state,mergeable,mergeStateStatus,headRefOid'], { allowFail: true }).stdout
  const prChecks = () => run('gh', ['pr', 'checks', PR_N, '--repo', REPO_FULL, '--json', 'name,state,bucket,link'], { allowFail: true }).stdout
  const headCheckCount = (sha) => parseCheckRunCount(run('gh', ['api', `repos/${REPO_FULL}/commits/${sha}/check-runs`, '--jq', '.total_count'], { allowFail: true }).stdout)

  // GITHUB_TOKEN 合并不触发 Closes #N 自动关闭（issue #67 的教训），显式确认交付并关闭。
  // 超时不强等——下一次 run 的补关清扫会兜底。
  let merged = false
  let ciFailed = null
  let conflicted = false
  let staleState = { nudge: false, stalePolls: 0, nudged: false } // #754 watchdog 状态
  let conflictHealed = false // #1161：同 run 自愈至多一次
  let healResult = null
  const waitCfg = resolveFinalizeWait()
  if (noWait) {
    // #76：--no-wait——登记交付状态后不等合并。finalize 的 20min 有界等待超
    // harness 单命令时限（10min）必被杀；auto-merge 是 GitHub 侧 workflow_run
    // 机制，不依赖本进程。合并后重跑本命令（merged=true 立即 break 走关单）。
    try {
      appendFileSync(process.env.LOG ?? '', `## finalize: --no-wait 登记——PR #${PR_N} 等 CI 全绿后 auto-merge 合并；合并后重跑 finalize 补关单（#76）\n`)
    } catch { /* LOG 缺失不阻断登记 */ }
    console.log('pending-no-wait')
    return
  }
  for (let i = 0; i < waitCfg.polls; i++) { // 上限 IDD_FINALIZE_WAIT_MS（默认 20min，#1878）
    // #1841：长轮询逐轮 touch 心跳（lib.mjs 约定，guard verify-loop 已兑现）——20min 等待期内
    // 不 touch 则 15min 后 isLiveLock 判假，sweep 活锁守卫与并发门禁对本 run 失明
    touchRunHeartbeat(process.env.LOG_ROOT, process.env.RUN_ID)
    const viewJson = prView()
    const view = parsePrView(viewJson)
    if (view.merged) { merged = true; break }
    // #1878：BLOCKED（branch protection/评审缺失）等待不自愈——记日志提前落 pending，不烧满上限
    if (view.blocked) {
      appendFileSync(process.env.LOG ?? '', `## finalize: mergeStateStatus=BLOCKED（保护规则/评审缺失）——等待不自愈，提前落 pending 退出（#1878）
`)
      console.log('pending')
      return
    }
    // 冲突比 CI 红灯更硬：PR head 的 checks 可全绿，但 main 已前移就永远合不上——
    // 先判冲突再花 prChecks 调用，免得对着绿灯白等 20 分钟。
    if (view.conflicted) {
      // #1161：同 run 自愈一次（fetch + rebase 机械解 + lease 重推），不再交下一 run 返工。
      // 前提：本 finalize 在 run worktree 内驱动（WORKTREE_DIR/BRANCH 已导出）——rebase.mjs
      // 的归属守卫与分支检出走 worktree 上下文。
      if (!conflictHealed && process.env.WORKTREE_DIR && process.env.BRANCH) {
        conflictHealed = true
        healResult = healConflict({
          branch: process.env.BRANCH,
          fetch: () => run('git', ['fetch', 'upstream'], { allowFail: true, cwd: process.env.WORKTREE_DIR }),
          revParse: (ref) => run('git', ['rev-parse', ref], { allowFail: true, cwd: process.env.WORKTREE_DIR }),
          rebase: () => run(process.execPath, [join(dirname(fileURLToPath(import.meta.url)), 'rebase.mjs')], { allowFail: true }),
          push: (expectSha) => pushWithLease(process.env.BRANCH, {
            cwd: process.env.WORKTREE_DIR,
            expectSha,
            defaultBranch: remoteDefaultBranch('upstream', { cwd: process.env.WORKTREE_DIR }),
          }),
        })
        if (healResult.ok) {
          appendFileSync(LOG, `## 冲突自愈: PR #${PR_N} 冲突 → fetch + rebase 机械解 + lease 重推成功（head=${healResult.expectSha.slice(0, 7)}）——继续等待合并\n`)
          run('gh', ['issue', 'comment', N, '--repo', REPO_FULL, '-b',
            `🤖 PR 冲突自愈（#1161）：PR #${PR_N} 与 main 冲突，已同 run rebase（机械解）+ force-with-lease 重推本 run 分支，继续等待合并。cc ${mentions}`], { allowFail: true })
          await sleep(15_000)
          continue
        }
        conflicted = true
        break
      }
      conflicted = true
      break
    }
    const checks = prChecks()
    if (anyCheckFailed(checks)) { ciFailed = checks; break }
    // #754：stale-checks watchdog——head 连续 3 轮零 check-run（pull_request 工作流未触发，
    // PR #742 实测形态：checks 全缺导致 auto-merge 永远等不来）→ close+reopen 触发
    // reopened（pull_request 默认触发类型）重跑工作流，至多一次，继续等待。
    const headSha = parseHeadSha(viewJson)
    if (headSha && parsePrState(viewJson) === 'OPEN') {
      staleState = staleChecksDecision({ count: headCheckCount(headSha), ...staleState })
      if (staleState.nudge) {
        // #1214：reopen 带重试 + 终态校验——失败不得静默留 PR 于 closed（PR #1206 实测：
        // head 被并发 force-push 令 reopen 失败，事件流只有 closed 无 reopened，PR 永久关单）
        const nudge = nudgeStalePr({
          close: () => run('gh', ['pr', 'close', PR_N, '--repo', REPO_FULL], { allowFail: true }).ok,
          reopen: () => run('gh', ['pr', 'reopen', PR_N, '--repo', REPO_FULL], { allowFail: true }).ok,
          view: () => parsePrState(prView()),
          sleep: (i) => syncSleep(5000 * i),
        })
        if (nudge.reopened || nudge.merged) {
          appendFileSync(LOG, `## Stale checks: PR #${PR_N} head ${headSha.slice(0, 7)} 连续 ${STALE_CHECKS_POLL_THRESHOLD} 轮零 check-run（pull_request 工作流未触发）— close+reopen 触发重跑（${nudge.merged ? 'reopen 途中已 MERGED' : `reopen 成功（第 ${nudge.tries} 次）`}）\n`)
          run('gh', ['issue', 'comment', N, '--repo', REPO_FULL, '-b',
            `🤖 Stale checks 兜底（#754）：PR #${PR_N} 的 pull_request 工作流未触发（head 连续 ${STALE_CHECKS_POLL_THRESHOLD} 分钟零 check-run），已自动 close+reopen 触发重跑并继续等待合并。cc ${mentions}`], { allowFail: true })
        } else {
          appendFileSync(LOG, `## Stale checks: PR #${PR_N} close+reopen 兜底失败——reopen 重试 ${nudge.tries} 次后 PR 仍 CLOSED（head 疑被并发 force-push），已告警退出\n`)
          run('gh', ['issue', 'comment', N, '--repo', REPO_FULL, '-b',
            `🤖 Stale checks 兜底失败（#754/#1214）：PR #${PR_N} 的 pull_request 工作流未触发，close+reopen 兜底中 reopen 重试 ${nudge.tries} 次失败（head 疑被并发 force-push），PR 现处 CLOSED——需人工 reopen PR 或由下一次 run 重新交付。cc ${mentions}`], { allowFail: true })
          console.log(`stale-nudge-failed: PR #${PR_N} — reopen 重试耗尽仍 CLOSED，已告警退出`)
          process.exit(0)
        }
      }
    }
    await sleep(60_000)
  }
  if (!merged && !ciFailed && !conflicted) {
    const view = parsePrView(prView())
    merged = view.merged
    conflicted = view.conflicted
  }

  if (ciFailed) {
    // CI 红灯：立即退出等待、留痕、通知。in-progress 保留——孤儿清扫 60 分钟后释放回领取池；
    // 失败原因明显属于本次 diff 时 agent 可按 SKILL.md §6.4 做同 run 一次修复推送。
    const failed = formatFailedChecks(ciFailed)
    appendFileSync(LOG, `## CI 红灯: PR #${PR_N} checks 失败 — 已中止等待\n${failed}\n`)
    run('gh', ['issue', 'comment', N, '--repo', REPO_FULL, '-b',
      `🤖 CI 红灯：PR #${PR_N} checks 失败，已中止合并等待。\n\n失败项：\n${failed}\n\n修复方向：对照失败 check 的日志定位（lint/构建类失败通常属于本次 diff，可由下一次 run 修复推送）。cc ${mentions}`], { allowFail: true })
    console.log(`ci-failed: PR #${PR_N} — 红灯退出，已通知`)
    process.exit(0)
  }

  if (conflicted) {
    // #1161：冲突不再默认交下一 run 返工——自愈失败（非机械冲突）时 agent 同 run 手工解冲突：
    // git rebase upstream/main → 解冲突 → git rebase --continue → push-lease.mjs 重推 → 重新 finalize。
    if (healResult && !healResult.ok) {
      const isManual = healResult.manual === true
      appendFileSync(LOG, `## PR 冲突: PR #${PR_N} 自愈失败（step=${healResult.step}）— ${isManual ? '非机械冲突，agent 须同 run 手工解冲突后 push-lease.mjs 重推并重新 finalize' : '推送类失败，留待人工处置'}\n`)
      run('gh', ['issue', 'comment', N, '--repo', REPO_FULL, '-b',
        `🤖 PR 冲突自愈失败（#1161）：PR #${PR_N} rebase 机械解未能处理（step=${healResult.step}）。\n\n${isManual
          ? '修复方向：agent 同 run 手工解冲突——`git rebase upstream/main` → 逐文件解决 → `git rebase --continue` → `node push-lease.mjs <branch> <期望远端sha>` 重推 → 重新调用 finalize（至多一次）。'
          : '推送类失败（fetch/revParse/push），留待人工核查远端状态。'}\n\ncc ${mentions}`], { allowFail: true })
      console.log(isManual ? `conflict-manual: PR #${PR_N} — 机械自愈失败，需 agent 手工解冲突` : `conflict-heal-failed: PR #${PR_N} — step=${healResult.step}`)
      process.exit(2)
    }
    // PR 冲突：立即退出等待、留痕、通知。in-progress 保留——孤儿清扫 60 分钟后释放回领取池；
    // 无 worktree 上下文的调用（WORKTREE_DIR/BRANCH 缺失）无法自愈，维持人工处置路径。
    appendFileSync(LOG, `## PR 冲突: PR #${PR_N} 与 main 合并冲突（GitHub mergeable=CONFLICTING）— 已中止等待\n`)
    run('gh', ['issue', 'comment', N, '--repo', REPO_FULL, '-b',
      `🤖 PR 冲突：PR #${PR_N} 与 main 存在合并冲突，已中止合并等待。\n\n修复方向：上游 main 已前移——机械冲突（docs/prod 追加型 .md / pnpm-lock.yaml）可按 §6.1 rebase 自动解后重推；其余冲突由下一次 run 或人工处置。cc ${mentions}`], { allowFail: true })
    console.log(`conflict: PR #${PR_N} — 冲突退出，已通知`)
    process.exit(0)
  }

  if (!merged) {
    // PR 因 CI 失败/冲突停在 open：本次 run 不重试（每 run 一次交付），in-progress 保留——
    // 孤儿清扫会在 60 分钟后释放回领取池，PR 留给主管处置。
    appendFileSync(LOG, `## 待办: PR #${PR_N} 尚未合并（CI 进行中或失败）— 下一次 run 补关\n`)
    console.log(`pending: PR #${PR_N} 未合并 — 下一次 run 补关`)
    process.exit(0)
  }

  // 调用前必须：逐条核对 AC + 抽查 main 实现 + 确认 docs/prod/<biz>/prd.md 状态已同步。
  // 合并不等于验收通过——AC 有未决项走 --delivered 留裁决，绝不为了清领取池而强关（#587）。
  if (deliveredMode) {
    run('gh', ['issue', 'edit', N, '--repo', REPO_FULL, '--add-label', 'delivered'], { allowFail: true })
    stripClaimLabels(N) // #918：终态摘全套认领标签——交付周期结束，残留 holder 会变幽灵系列锁
    run('gh', ['issue', 'comment', N, '--repo', REPO_FULL, '-b',
      `🤖 交付待裁决：PR #${PR_N} 已合并入 main，但 AC 有未决项——按 §6.4 打 \`delivered\` 而非关闭。\n\n验收：${acSummary}\n\n**遗留项需裁决**：\n${leftoverNotes}\n\n裁决后可关闭本 issue，或评论指示下一步。${mentions ? `\n\ncc ${mentions}` : ''}`], { allowFail: true })
    deleteRemoteRunBranch(process.env.BRANCH) // #1139：PR 已合并，远端 head 分支冗余（#381③ 两终态同规）
    markRunCompleted() // run 终态——退出时可回收 worktree + 本地分支（#381③/#1139）
    console.log('delivered')
    return
  }
  stripClaimLabels(N) // #918：关单前摘全套认领标签——close 路径不走 releaseClaim，漏摘即幽灵锁
  run('gh', ['issue', 'close', N, '--repo', REPO_FULL, '--comment', `🤖 AI 交付关闭：PR #${PR_N} 已合并入 main。验收：${acSummary}`], { allowFail: true })
  deleteRemoteRunBranch(process.env.BRANCH) // #1139：PR 已合并，远端 head 分支冗余
  markRunCompleted() // run 终态——退出时可回收 worktree + 本地分支（#381③/#1139）
  console.log('closed')
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)) }

function argvRealPath() { try { return realpathSync(process.argv[1]) } catch { return process.argv[1] } }
if (process.argv[1] && import.meta.url === pathToFileURL(argvRealPath()).href) {
  await main()
}
