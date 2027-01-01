// §0/§8 run 收尾幂等入口（#350②）：清 LOCK（若存在）+ 回收 WORKTREE_DIR（removeWorktree 双保险）。
// 多次调用安全——agent 以多次工具调用驱动 run 时，各调用经状态文件恢复 env，只在 run 真正结束时
// 调用一次即可；即便 trap 重复触发也无害。用法：node cleanup.mjs [lock] [worktreeDir]
// （参数缺省时读环境变量 LOCK / WORKTREE_DIR——注意 claim 的输出是 shell 变量非 export，trap 内请显式传参）
//
// #609 修复：之前无论 removeWorktree 实际成功/失败/rename 也失败一律打印 `cleanup done`，
// 是 issue #609 ③成因的「假阳性」。现在按返回值区分：
//   - ok + mode=removed → done（git worktree remove 一次过）
//   - ok + mode=marked  → partial（rename 到 .del-<ts>，留待 §1.4 sweep 收尸）
//   - ok=false          → incomplete（rename 也失败，留待 §1.3 兜底）
//
// #1139：收尾同时回收 per-run env 文件（idd-env-<RUN_ID>.json）——run 结束即死文件，
// 不回收则 .agents/logs 无限累积（实测 404 份）。只删本 RUN_ID 的两份，共享指针（观测位）不动；
// 删除后 run 系脚本的 verifyRunOwnership 会 fail-fast——run 已结束，这正是防串号的正确行为。
// 本地分支不在此删（cleanup 不知终态，非终态分支可能有未推送 commit）——终态归 finalize exit
// handler，崩溃残留归 §1.6 sweep（48h 宽限）。
import { spawnSync } from 'node:child_process'
import { existsSync, rmSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { removeWorktree, writeBootLog, diffMainCheckoutState, cleanupWorktreeGuard, verifyRedGuard, archiveWorktreeDiff } from '../core/lib.mjs'

const LOCK = process.argv[2] ?? process.env.LOCK
const WT = process.argv[3] ?? process.env.WORKTREE_DIR
// #1027：红灯守卫在最前——verify-loop 红灯标记在位时拒绝收尾，锁也一并保留（run 未结束，
// 心跳/活性守卫仍有效，worktree 留给自愈/下 run 接手；§1.3 mtime 兜底最终回收）。显式覆盖：
// IDD_CLEANUP_FORCE=1——人裁决红灯工作确实作废。守卫放在删锁之前，避免「锁已清、守卫才拒」的半收尾态。
const force = process.env.IDD_CLEANUP_FORCE === '1'
const red = verifyRedGuard(process.env.LOG_ROOT, process.env.RUN_ID, { force })
if (!red.ok) {
  writeBootLog(`cleanup 拒绝收尾（${red.reason}）: ${red.error}`)
  console.log(`cleanup refused (verify-red, lock 保留、worktree 保留): ${red.error}`)
  process.exit(2)
}
if (LOCK && existsSync(LOCK)) rmSync(LOCK, { recursive: true, force: true })
let status
// #1168 删除前双重归属校验：别的活跃 run 活锁持有 / per-run env 记录不一致 → 拒删
// （env 被并行会话覆写后拿陈尸路径误删活 worktree 的事故形态）。
const guard = cleanupWorktreeGuard(process.env.LOG_ROOT, process.env.RUN_ID, WT)
if (WT && !guard.ok) {
  writeBootLog(`cleanup 拒删 worktree（${guard.reason}）: ${guard.error}`)
  status = `refused (${guard.reason})`
} else if (WT) {
  // #1027：删除前存档未提交工作（diff + 未跟踪/二进制整拷贝）——即使守卫全部误判，
  // 误删也从「不可恢复」降级为「LOG_ROOT 里有底档」。存档失败且树非空时拒删（fail-closed），
  // 强制覆盖 IDD_CLEANUP_FORCE=1；目录已 gone / 树干净则无需存档。
  const arch = archiveWorktreeDiff(WT, process.env.LOG_ROOT, process.env.RUN_ID)
  if (!arch.archived && !force && arch.reason !== 'clean' && arch.reason !== 'gone') {
    writeBootLog(`cleanup 拒删 worktree（#1027 diff 存档失败 ${arch.reason}: ${arch.error ?? ''}）——保留供排查`)
    status = `refused (diff-archive-failed: ${arch.reason})`
  } else {
    if (arch.archived) {
      console.log(`## #1027 存档: ${arch.patch}（未跟踪 ${arch.untracked}、二进制 ${arch.binaries}，已拷贝 ${arch.copied}${arch.skipped.length ? `，超预算跳过 ${arch.skipped.length}` : ''}）`)
      writeBootLog(`cleanup 回收前存档未提交工作: ${arch.patch}`)
    }
    // #1899 回收 worktree 前杀净本 run 自起的 dev 进程——避免僵尸 dev server 复活空壳目录
    if (process.env.RUN_ID && process.env.LOG_ROOT) {
      spawnSync(process.execPath, [import.meta.dirname + '/../execute/dev-stop.mjs', '--scope', 'run'], { stdio: 'ignore', env: { ...process.env } })
    }
    // cwd 铁律配套：删除前检测调用方 shell 是否停在 worktree 内，删除后给出归位指令
    const shellInside = process.cwd() === WT || process.cwd().startsWith(WT + '/')
    const r = removeWorktree(WT)
    if (r.ok && r.mode === 'removed') status = 'done'
    else if (r.ok && r.mode === 'marked') status = 'partial'
    else status = `incomplete (${r.error?.message ?? 'unknown'})`
    if (r.ok && shellInside && process.env.LOG_ROOT) {
      const repoRoot = process.env.LOG_ROOT.replace(/\.agents\/logs$/, '')
      console.log(`## cwd 归位（强制）：worktree 已回收，立刻执行 cd ${repoRoot} 再发下一条命令`)
    }
  }
} else {
  status = 'skipped'
}

// #1139 + #1289 per-run env 文件回收（幂等：缺失即无操作）——JSON 单文件
let envNote = 'n/a'
if (process.env.LOG_ROOT && process.env.RUN_ID) {
  const rid = process.env.RUN_ID
  const envFile = join(process.env.LOG_ROOT, `idd-env-${rid}.json`)
  if (existsSync(envFile)) {
    try { rmSync(envFile, { force: true }); envNote = '1/1' }
    catch { /* Windows 文件锁——留待 §1.5 sweep 兜底 */ envNote = '0/1' }
  } else {
    envNote = '0/1'
  }
}

// #875 主检出不变量比对（§7 人机隔离）：init-run 入口快照落盘 <LOG_ROOT>/main-checkout-<RUN_ID>.json，
// 这里收尾比对。漂移 = 违例痕迹（人并行编辑也计入——只记录不拦截，裁决归人）。
// 定位走 LOG_ROOT+RUN_ID env（per-run 权威源必含这两项，persistClaimEnv 回写不会丢），不需要新传参。
let mainNote = 'n/a'
const snapshot = process.env.LOG_ROOT && process.env.RUN_ID
  ? join(process.env.LOG_ROOT, `main-checkout-${process.env.RUN_ID}.json`)
  : ''
if (snapshot && existsSync(snapshot)) {
  let before = null
  try { before = JSON.parse(readFileSync(snapshot, 'utf8')) } catch { /* 损坏快照按无快照处理 */ }
  if (before) {
    const drift = diffMainCheckoutState(before, before.repoRoot)
    if (drift === null) mainNote = 'unknown'
    else if (drift.length === 0) mainNote = 'clean'
    else {
      mainNote = `${drift.length} 处漂移`
      writeBootLog(`主检出在 run 期间被改动（人机隔离违例痕迹；人并行编辑亦计入，裁决归人）:\n${drift.map((l) => `- ${l}`).join('\n')}`)
    }
  }
  rmSync(snapshot, { force: true })
}
console.log(`cleanup ${status} (lock=${LOCK ? 'handled' : 'none'}, worktree=${WT || 'none'}, main-checkout=${mainNote}, env-files=${envNote})`)
