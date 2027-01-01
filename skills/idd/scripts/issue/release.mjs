// 释放认领的独立入口（§4.0 方案评审 🛑 档等父 shell 场景——无法 source lib.mjs）。
// 用法: node release.mjs <issue-number> "<原因>" [--force]
//   默认：只释放自己的认领（ai-claimed-by-$AGENT_ID，同 lib.releaseClaim）
//   --force：摘除该 issue 上**全部** ai-claimed-by-*（历史/他人认领，AGENT_ID 不匹配场景——#287），
//            仅在确认持有 run 已结束（recovery 语义）时使用；boot log 留痕
import { claimLockLabels, ghJSON, releaseClaim, run, writeBootLog, REPO_FULL, loadEnvStateFile } from '../core/lib.mjs'

// #471：caller pollution 防御——以 per-run env 文件为权威源；失败不阻断
if (process.env.LOG_ROOT) loadEnvStateFile(process.env.LOG_ROOT)

const argv = process.argv.slice(2)
const force = argv.includes('--force')
const [n, reason] = argv.filter((a) => a !== '--force')
if (!n || !reason) { console.error('用法: release.mjs <issue-number> "<原因>" [--force]'); process.exit(1) }

if (!force) {
  releaseClaim(n, reason)
} else {
  const q = { allowFail: true }
  let locks = []
  try {
    locks = claimLockLabels(ghJSON('issue', 'view', String(n), '--repo', REPO_FULL, '--json', 'labels').labels.map((l) => l.name))
  } catch { /* 读不到按空处理，下方仍尽力清理共享标签 */ }
  for (const l of locks) run('gh', ['issue', 'edit', String(n), '--remove-label', l], q)
  run('gh', ['issue', 'edit', String(n), '--remove-label', 'in-progress', '--remove-assignee', '@me'], q)
  run('gh', ['issue', 'comment', String(n), '--repo', REPO_FULL, '-b',
    `🤖 AI 强制释放 #${n}（agent=${process.env.AGENT_ID ?? 'unknown'}）：${reason}。已摘除认领锁：${locks.join(', ') || '（无）'}。`], q)
  writeBootLog(`release --force #${n}: removed [${locks.join(', ')}] — ${reason}`)
}
