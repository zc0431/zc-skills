// #1161：守卫式 force push CLI——PR 冲突自愈的 agent 入口（finalize 机械自愈失败后的手工路径）。
// 背景：worktree+PR 模式下 PR 分支为 run 自有、无他人协作，冲突重推安全；但 §7 对裸 force push
// 的禁止仍在——所有 force 推送必须经本 CLI（或 finalize 内部 pushWithLease）走三条不变量：
// ① 只推本 run 自己的 PR 分支 ref；② --force-with-lease 锚定期望远端 sha；③ 默认分支拒绝。
// 用法: node push-lease.mjs <branch> <expectSha> [remote=upstream]
//   <expectSha> = 重推前 PR 分支的远端 sha（`git rev-parse refs/remotes/upstream/<branch>`）——
//   远端在取定期望后被推进时 git 直接拒绝，绝不覆盖他人推进。
// 直跑守卫：被测试 import 时只加载，不执行（recovery-sweep.mjs 先例）。
import { realpathSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { loadEnvStateFile, pushWithLease, remoteDefaultBranch, verifyRunOwnership } from '../core/lib.mjs'

export function pushLeaseMain(argv, { env = process.env, ownership, push, defaultBranchFn } = {}) {
  const [branch, expectSha, remote = 'upstream'] = argv
  if (!branch || !expectSha) return { ok: false, code: 1, message: '用法: node push-lease.mjs <branch> <expectSha> [remote]' }
  if (env.BRANCH && env.BRANCH !== branch) {
    return { ok: false, code: 1, message: `拒绝: <branch>=${branch} 与本 run BRANCH=${env.BRANCH} 不一致——只准推本 run 自己的分支` }
  }
  const own = (ownership ?? (() => ({ ok: true })))()
  if (!own.ok) return { ok: false, code: 1, message: `归属校验失败: ${own.error}` }
  const db = (defaultBranchFn ?? (() => ''))()
  const r = (push ?? pushWithLease)(branch, { expectSha, remote, defaultBranch: db })
  if (!r.ok) return { ok: false, code: 1, message: `pushWithLease 失败: ${r.error?.message ?? 'unknown'}` }
  return { ok: true, code: 0, message: `pushed (force-with-lease=${branch}@${expectSha.slice(0, 7)})` }
}

// argv[1] 必须 realpath 归一后再比：经软链（~/.agents/skills/idd）调用时 Node 把
// import.meta.url 解析到真实路径，字符串直接比对会失配导致 CLI 主流程被静默跳过。
function argvRealPath() { try { return realpathSync(process.argv[1]) } catch { return process.argv[1] } }
const isCli = process.argv[1] && import.meta.url === pathToFileURL(argvRealPath()).href
if (isCli) {
  if (process.env.LOG_ROOT) loadEnvStateFile(process.env.LOG_ROOT)
  const res = pushLeaseMain(process.argv.slice(2), {
    env: process.env,
    // F-12 起 required 模式：无 per-run env（绕过 claim）一律拦截——推送只允许在 claim
    // 建立的 run worktree 内执行
    ownership: () => verifyRunOwnership(process.env.LOG_ROOT, { required: true }),
    defaultBranchFn: () => remoteDefaultBranch(process.argv[4] ?? 'upstream', { cwd: process.env.WORKTREE_DIR }),
  })
  console.log(res.message)
  process.exit(res.code)
}
