// 技能自更新：run 前把实体（git 检出形态）拉齐到上游最新。
// 用法: node self-update.mjs [--quiet]   （init-run 非重跑路径自动调用；可独立手动跑）
// 契约（§部署形态补充·进化路径 + 多人协作仓事实）：
//   - 只对「实体自身仓库」操作，且实体仓库 ≠ 宿主仓库（内嵌安装态时宿主更新不归技能管）
//   - 当前分支必须是 main（检出约定：实体只停 main）
//   - 脏树拉齐走 stash -u → fetch → rebase → stash pop；rebase 失败必须 abort 还原 + pop 还原 WIP，
//     **绝不自动改写/覆盖/丢弃任何一侧**——本仓是多 agent/多人协作仓，交叉分叉的整合属 LLM 决策：
//     收集双方分歧事实（各自 commit 清单）以 action:'conflict' 返回，由 run agent 评估后显式处理
//   - 任何路径退出码恒 0（自更新不阻断 run）；conflict 时无视 --quiet 输出全部事实，交 run agent 裁决
//   - IDD_SELF_UPDATE=0 显式禁用
import { spawnSync } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const CAP = 10

export function skillRepoRoot(scriptsDir) {
  let dir = scriptsDir
  for (let i = 0; i < 10; i++) {
    if (existsSync(join(dir, '.git'))) return dir // 目录（普通检出）或文件（worktree）均可
    const up = dirname(dir)
    if (up === dir) return ''
    dir = up
  }
  return ''
}

const logList = (gitFn, root, ref) => {
  const r = gitFn(root, ['log', '--oneline', `-${CAP}`, `${ref}`])
  return r.ok ? r.stdout.trim().split('\n').filter(Boolean) : []
}

// 前置守卫：非 git/非 main/内嵌态/无 remote → skip。返回 { ok, remote } 或 { action:'skip' }
export function preflight({ root, hostRoot, gitFn }) {
  const branch = gitFn(root, ['rev-parse', '--abbrev-ref', 'HEAD'])
  if (!branch.ok) return { action: 'skip', reason: 'not a git checkout' }
  if (branch.stdout.trim() !== 'main') return { action: 'skip', reason: `branch=${branch.stdout.trim()}（实体只停 main，切回后再 run）` }
  if (hostRoot) {
    let hostGit = ''
    try { hostGit = realpathSync(hostRoot) } catch {}
    if (hostGit && hostGit === realpathSync(root)) return { action: 'skip', reason: '内嵌安装态（实体仓=宿主仓）——宿主更新不归技能管' }
  }
  const remotes = gitFn(root, ['remote'])
  const names = remotes.ok ? remotes.stdout.trim().split('\n').filter(Boolean) : []
  if (!names.length) return { action: 'skip', reason: '无 remote' }
  return { ok: true, remote: names.includes('origin') ? 'origin' : names[0] }
}

// 拉齐决策。gitFn(cwd, args) => {ok, stdout, stderr}；全注入可测。
export function classify({ root, hostRoot, gitFn }) {
  const pre = preflight({ root, hostRoot, gitFn })
  if (pre.action) return pre
  const { remote } = pre

  const fetch = gitFn(root, ['fetch', remote, 'main'], { timeoutMs: 60000 })
  if (!fetch.ok) return { action: 'skip', reason: `fetch ${remote} 失败（离线不阻断）` }

  const counts = gitFn(root, ['rev-list', '--left-right', '--count', `HEAD...${remote}/main`])
  const m = /^(\d+)\s+(\d+)\s*$/.exec(counts.stdout ?? '')
  const localAhead = m ? Number(m[1]) : 0
  const remoteAhead = m ? Number(m[2]) : 0
  if (!m) return { action: 'skip', reason: 'rev-list 解析失败' }
  if (remoteAhead === 0) return { action: 'up-to-date' }

  const st = gitFn(root, ['status', '--porcelain'])
  if (!st.ok) return { action: 'skip', reason: 'git status 失败' }
  const dirty = Boolean(st.stdout.trim())

  // 脏树：先 stash -u 保 WIP（含未跟踪）；拉齐失败必须 pop 还原，绝不吞掉用户改动
  let stashed = false
  if (dirty) {
    const s = gitFn(root, ['stash', 'push', '-u', '-m', 'self-update auto-stash'])
    if (!s.ok) return { action: 'skip', reason: 'stash -u 失败（不冒险拉齐）——请人工处理本地改动' }
    stashed = true
  }
  const popStash = () => {
    if (!stashed) return { restored: true }
    const p = gitFn(root, ['stash', 'pop'])
    if (!p.ok) return { restored: false }
    return { restored: true }
  }

  const rebase = gitFn(root, ['rebase', `${remote}/main`])
  if (!rebase.ok) {
    // 冲突/失败：abort 还原到 rebase 前（本地与远端两侧都原样保留），再还原 WIP——零丢弃
    gitFn(root, ['rebase', '--abort'])
    const pop = popStash()
    if (!pop.restored) {
      return { action: 'conflict', reason: 'rebase 冲突已 abort 还原；但 stash pop 冲突——stash 条目保留未丢，需人工 `git stash pop` 完成 WIP 还原', remote, localAhead, remoteAhead }
    }
    return {
      action: 'conflict',
      reason: `本地 ${localAhead} commit 与远端 ${remoteAhead} commit 交叉分叉——按进化路径约束交 LLM 评估整合，本脚本绝不自动覆盖任一侧（已 abort 还原原状${dirty ? '，WIP 已 pop 还原' : ''}）`,
      remote, localAhead, remoteAhead,
      localCommits: logList(gitFn, root, 'HEAD'),
      remoteCommits: logList(gitFn, root, `${remote}/main`),
    }
  }

  const pop = popStash()
  if (!pop.restored) {
    return { action: 'updated', commits: remoteAhead, stashKept: true, reason: '拉齐成功；stash pop 冲突——stash 条目保留未丢，WIP 整合需 LLM/人工评估（`git stash pop` 或 `git stash show -p` 审阅）' }
  }
  return { action: 'updated', commits: remoteAhead, stashPopped: dirty }
}

function argvRealPath() { try { return realpathSync(process.argv[1]) } catch { return process.argv[1] } }
const isCli = process.argv[1] && import.meta.url === pathToFileURL(argvRealPath()).href
if (isCli) {
  if (process.env.IDD_SELF_UPDATE === '0') { console.error('self-update: IDD_SELF_UPDATE=0，跳过'); process.exit(0) }
  const scriptsDir = realpathSync(dirname(fileURLToPath(import.meta.url)))
  const root = skillRepoRoot(scriptsDir)
  if (!root) { console.error('self-update: 非 git 检出（纯复制安装），跳过'); process.exit(0) }
  const hostRoot = process.env.IDD_SELF_UPDATE_HOST_ROOT ?? process.cwd()
  const gitFn = (cwd, args, opts = {}) => {
    const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', ...opts })
    return { ok: r.status === 0, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
  }
  const res = classify({ root, hostRoot, gitFn })
  const quiet = process.argv.includes('--quiet')
  if (res.action === 'conflict') {
    console.error(`self-update: ⚠ 分叉冲突需 LLM 评估——${res.reason}`)
    if (res.localCommits?.length) console.error(`self-update: 本地侧（待整合的本地 commit，样例≤${CAP}）:\n  ${res.localCommits.join('\n  ')}`)
    if (res.remoteCommits?.length) console.error(`self-update: 远端侧（拉不下来的远端 commit，样例≤${CAP}）:\n  ${res.remoteCommits.join('\n  ')}`)
    console.error('self-update: 请由 agent 评估双方改动后显式整合（人工 rebase/协调上游），不得机械覆盖。本次 run 以当前本地版本继续。')
  } else if (res.action === 'updated' || res.reason || !quiet) {
    console.error(`self-update: ${res.action}${res.commits ? ` (${res.commits} commits)` : ''}${res.stashKept ? ' [stash 保留待整合]' : ''}${res.reason ? ` — ${res.reason}` : ''}`)
  }
  process.exit(0)
}
