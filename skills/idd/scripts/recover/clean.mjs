// clean.mjs — idd 手动清理触发
// 扫挂 ≥2h 的 open issue/PR，按策略动作；详情见决策矩阵（脚本顶部注释）。
// 与主 idd 解耦：不开 worktree、不抢领取池、不复用 §3 锁。
// 用法：node .agents/skills/idd/scripts/recover/clean.mjs
//
// === 决策矩阵 ===
//
//  | 状态                                       | 本地 vs 跨机 | 动作                          |
//  | ------------------------------------------ | ------------ | ----------------------------- |
//  | 已合并 PR 含 Closes #N（issue 未关）       | n/a          | gh issue close + 自动 close 注释 |
//  | merged PR body/title 提到 #N 但无 Closes   | n/a          | 评论 @作者 询问是否覆盖（不自动关）|
//  | in-progress + 本地 claim（ai-claimed-by-*）| 本地         | skip（交 §1.1 60min 兜底）     |
//  | in-progress + 跨机 claim                   | 跨机         | 留提醒评论 N=1/2/3（递增），   |
//  |                                            |              | 第 4 次（≥8h 间隔后）release   |
//  |                                            |              | 原认领 + 公告（下次主 run 自然 |
//  |                                            |              | pick）                        |
//  | PR CI 红 ≥2h + 跨机 head                  | 跨机         | 单次 @author 提醒（不递增）    |
//  | PR CI 红 ≥24h + 跨机 head（升级）         | 跨机         | 二次提醒——贴「`git fetch       |
//  |                                            |              | upstream main` 看是否需       |
//  |                                            |              | rebase」+ main 上同类修复链接 |
//  | PR 开 ≥4h + 非 draft + CI 状态非确定       | 跨机         | 评论 @作者推进或 close（PR 常驻|
//  |                                            |              | 迟迟不合并的处理）              |
//  | PR CI 红 ≥2h + 本地 head                  | 本地         | skip（主 §6.4 覆盖）           |
//
// 跨机判定：
//  - issue: ai-claimed-by-<agent_id> 子标签对照 state/known-agents.local.json
//  - PR: headRefName 以 -<hostname>-<pid>-<6hex>-<6hex> 结尾 = 本机（isLocalHeadBranch 动态判定，#1841）
//
// 提醒计数读取：评论流正则 /idd-cleanup 第 (\d+)\/3 次提醒/
//
// 本机状态：state/known-agents.local.json（gitignore）— 首次跑自动建空文件
//
// 与主 idd 边界：5 维分离（频率 / 写权限 / worktree / 锁 / 领取池）
// 见 SKILL.md §10 引用段。

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { randomUUID } from 'node:crypto'
import {
  ghJSON, ghJSONL, run, writeBootLog, hasClosingKeyword, REPO_FULL, LOG_ROOT as LIB_LOG_ROOT,
} from '../core/lib.mjs'
import { hostname } from 'node:os'

const STALE_MS = 2 * 60 * 60 * 1000
const STALE_PR_MS = 4 * 60 * 60 * 1000  // PR 常驻不合并阈值（≥4h 提示）
const REMINDER_MAX = 3
const REMINDER_TTL_MS = 8 * 60 * 60 * 1000  // 同一 issue 两次提醒间隔 ≥ 8h，避免 ping spam

// 直跑守卫：仅当被 node 直接运行时才执行 main()
let argvUrl = ''
if (process.argv[1]) {
  try { argvUrl = pathToFileURL(realpathSync(process.argv[1])).href } catch { argvUrl = pathToFileURL(process.argv[1]).href }
}
// argvUrl 已按软链 realpath 归一（见 argvUrl 定义处）；此处仅保留原判定
const isCli = Boolean(argvUrl && import.meta.url === argvUrl)

function logRootPath() {
  return process.env.LOG_ROOT || LIB_LOG_ROOT || join(process.cwd(), '.agents/logs')
}

function ensureKnownAgent(state) {
  const file = join(process.cwd(), '.agents/skills/idd/temp/state/known-agents.local.json')
  let agents = {}
  if (existsSync(file)) {
    try { agents = JSON.parse(readFileSync(file, 'utf8')) } catch { agents = {} }
  }
  if (!agents[state.agentId]) {
    agents[state.agentId] = { firstSeen: state.startTime, hostname: process.env.COMPUTERNAME || process.env.HOSTNAME || 'unknown' }
    try {
      mkdirSync(join(process.cwd(), '.agents/skills/idd/temp/state'), { recursive: true })
      writeFileSync(file, JSON.stringify(agents, null, 2))
    } catch { /* state 文件写失败不影响主流程 */ }
  }
  return agents
}

const isLocalAgent = (agentId, knownAgents) => Boolean(knownAgents[agentId])

// #1841（铁律 5）：PR head 是否本机 run 分支——按运行时 hostname 动态构造匹配（RUN_ID =
// <hostname>-<pid>-<6hex>-<6hex>），不硬编码任何主机名字面。导出供单测注入 host。
export function isLocalHeadBranch(headRefName, host = (process.env.COMPUTERNAME || hostname())) {
  const h = String(host ?? '').toLowerCase().replace(/[^a-z0-9_-]/g, '')
  if (!h) return false
  return new RegExp(`-${h.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-\\d+-[0-9a-f]{6,}-[0-9a-f]{6,}$`, 'i').test(headRefName)
}

// #1346：takeover 分支活性旁证（纯函数）——branch 列表按 run-id（agentId 子串）过滤，
// 任一相关分支 tip push 时间 <2h 即视为原 run 仍活跃（重型 run 常见形态：CI 自愈数小时、
// 进度只落在分支 push 而不评论 issue，updatedAt 不动）。pushedAt 未知（查询失败/无权限）不计为旁证。
export function agentBranchFresh(branches, { now = Date.now(), freshMs = 2 * 60 * 60 * 1000 } = {}) {
  for (const b of branches || []) {
    if (!b || typeof b.name !== 'string' || !b.name.includes('-')) continue
    if (typeof b.pushedAt === 'number' && now - b.pushedAt < freshMs) {
      return { fresh: true, branch: b.name, pushedAt: b.pushedAt }
    }
  }
  return { fresh: false, branch: null, pushedAt: null }
}

// CLI 侧数据源：远端分支名含 agentId（分支构造式 <type>/<date>-<slug>-${RUN_ID}，RUN_ID 以
// AGENT_ID 为前缀）即相关；tip 提交时间经 commits API 取 committer.date。查询失败 fail-open
// 返回空列表（按现行为接管，decisions 留痕）。
async function fetchAgentBranchTips(agentId) {
  try {
    const branches = await ghJSON('api', `repos/${REPO_FULL}/branches?per_page=100`)
    const related = (Array.isArray(branches) ? branches : []).filter((b) => (b.name || '').includes(agentId))
    const tips = []
    for (const b of related) {
      try {
        const c = await ghJSON('api', `repos/${REPO_FULL}/commits/${encodeURIComponent(b.name)}`)
        const d = c?.commit?.committer?.date
        tips.push({ name: b.name, pushedAt: d ? new Date(d).getTime() : null })
      } catch { tips.push({ name: b.name, pushedAt: null }) }
    }
    return tips
  } catch { return [] }
}

// #1841：评论读取走 ghJSONL——ghJSON + --paginate 对多页输出 JSON.parse 必炸（lib.mjs:260 已
// 记载该坑：paginate 拼接多个 JSON 文档），评论 >30 的 issue 计数恒 0 → 提醒风暴且到不了接管分支
function fetchReminderComments(issueNumber) {
  const lines = ghJSONL(`repos/${REPO_FULL}/issues/${issueNumber}/comments`, '[.[] | {body: .body, created_at: .created_at}]')
  return lines.flatMap((l) => { const arr = JSON.parse(l); return Array.isArray(arr) ? arr : [arr] })
}

export async function countReminders(issueNumber) {
  try {
    const re = /idd-cleanup 第 (\d+)\/3 次提醒/
    let max = 0
    for (const c of fetchReminderComments(issueNumber)) {
      const m = re.exec(c.body ?? '')
      if (m) max = Math.max(max, Number(m[1]))
    }
    return max
  } catch { return 0 }
}

export async function lastReminderAt(issueNumber) {
  try {
    const re = /idd-cleanup 第 (\d+)\/3 次提醒/
    let latest = null
    for (const c of fetchReminderComments(issueNumber)) {
      if (re.test(c.body ?? '')) {
        if (!latest || new Date(c.created_at) > new Date(latest)) latest = c.created_at
      }
    }
    return latest ? new Date(latest).getTime() : null
  } catch { return null }
}

export async function clean({ now = Date.now(), fetchAgentBranches = fetchAgentBranchTips } = {}) {
  const out = { decisions: [], actions: [], errors: [] }

  let issues = []
  try {
    issues = await ghJSON('issue', 'list', '--state', 'open', '--limit', '200',
      '--json', 'number,title,createdAt,updatedAt,labels,author,assignees')
  } catch (e) { out.errors.push(`fetch issues: ${e.message}`); return out }

  let prs = []
  try {
    prs = await ghJSON('pr', 'list', '--state', 'open', '--limit', '200',
      '--json', 'number,title,createdAt,updatedAt,headRefName,author,isDraft,statusCheckRollup')
  } catch (e) { out.errors.push(`fetch prs: ${e.message}`); return out }

  const knownAgents = ensureKnownAgent({
    agentId: process.env.AGENT_ID || 'clean-cli',
    startTime: Math.floor(now / 1000),
  })

  for (const issue of issues) {
    const age = now - new Date(issue.createdAt).getTime()
    const lastUpd = now - new Date(issue.updatedAt).getTime()
    const isInProgress = issue.labels.some(l => l.name === 'in-progress')
    const claimLabel = issue.labels.find(l => l.name.startsWith('ai-claimed-by-'))
    const agentId = claimLabel ? claimLabel.name.replace('ai-claimed-by-', '') : null
    const hasLifecycle = issue.labels.some(l => ['delivered', 'deferred', 'do-not-touch', 'blocked'].includes(l.name))

    if (hasLifecycle && !isInProgress) {
      out.decisions.push(`issue #${issue.number} skip lifecycle (${issue.labels.map(l => l.name).filter(n => n !== 'bug' && n !== 'enhancement').join(',')})`)
      continue
    }

    // 已合并 PR 自动关闭
    if (age >= STALE_MS && !isInProgress) {
      const merged = await findMergedCloser(issue.number)
      if (merged) {
        try {
          await run('gh', ['issue', 'close', String(issue.number),
            '-c', `已由 PR #${merged.number} merged 交付，自动关闭（idd clean）`])
          out.actions.push(`closed #${issue.number} (merged PR #${merged.number})`)
        } catch (e) { out.errors.push(`close #${issue.number}: ${e.message}`) }
        out.decisions.push(`issue #${issue.number} closed by merged PR #${merged.number}`)
        continue
      }

      // merged PR 提到 #N 但无 Closes 关键字（commit message / body 顺带引用）
      // —— 软覆盖：只评论 @作者询问，不自动关（false positive 风险高）
      const covering = await findCoveringMergedPr(issue.number)
      if (covering) {
        try {
          await run('gh', ['issue', 'comment', String(issue.number),
            '-b', `🤖 idd clean — 最近有 merged PR #${covering.number}（title 或 body 含 #${issue.number}，但没写 Closes 关键字）。看起来本 issue 可能已被覆盖，请 @${issue.author?.login ?? 'owner'} 确认：若是请 \`gh issue close ${issue.number}\` 手动关闭；若否请忽略本评论。clean 不会自动关，避免误判。`])
          out.actions.push(`flagged #${issue.number} as covered-by-#${covering.number} (no Closes)`)
        } catch (e) { out.errors.push(`flag #${issue.number}: ${e.message}`) }
        out.decisions.push(`issue #${issue.number} likely covered by merged PR #${covering.number} (no Closes keyword) — flagged for human review`)
        continue
      }
    }

    // in-progress 跨机提醒 / takeover
    if (isInProgress && claimLabel && age >= STALE_MS && lastUpd >= STALE_MS) {
      if (isLocalAgent(agentId, knownAgents)) {
        out.decisions.push(`issue #${issue.number} in-progress local (${agentId}) — skip, recovery-sweep 兜底`)
        continue
      }

      const reminders = await countReminders(issue.number)
      const lastAt = await lastReminderAt(issue.number)

      if (lastAt && now - lastAt < REMINDER_TTL_MS && reminders < REMINDER_MAX) {
        out.decisions.push(`issue #${issue.number} in-progress cross (${agentId}) reminders=${reminders} lastAt<8h ago — skip`)
        continue
      }

      if (reminders >= REMINDER_MAX) {
        // #1346：接管前分支活性旁证——该 agent 有 run-id 相关远端分支 <2h 内 push 过，
        // 说明 run 存活只是不评论 issue（issue-quiet / branch-lively），推迟接管防撞车。
        const tips = await fetchAgentBranches(agentId)
        const live = agentBranchFresh(tips, { now })
        if (live.fresh) {
          out.decisions.push(`issue #${issue.number} takeover deferred (3 reminders) from ${agentId} — branch ${live.branch} pushed <2h ago (run alive, branch-lively #1346)`)
          continue
        }
        try {
          await takeOver(issue.number, agentId)
          out.actions.push(`took over #${issue.number} from ${agentId}`)
        } catch (e) { out.errors.push(`take over #${issue.number}: ${e.message}`) }
        out.decisions.push(`issue #${issue.number} takeover (3 reminders exhausted) from ${agentId}`)
      } else {
        const next = reminders + 1
        try {
          await postReminder(issue.number, agentId, next)
          out.actions.push(`reminded #${issue.number} (${next}/${REMINDER_MAX}) → @${agentId}`)
        } catch (e) { out.errors.push(`remind #${issue.number}: ${e.message}`) }
        out.decisions.push(`issue #${issue.number} reminded (${next}/${REMINDER_MAX}) for ${agentId}`)
      }
      continue
    }

    out.decisions.push(`issue #${issue.number} open ≥2h no claim — skip (main pool)`)
  }

  for (const pr of prs) {
    const age = now - new Date(pr.createdAt).getTime()
    const lastUpd = now - new Date(pr.updatedAt).getTime()
    if (age < STALE_MS) continue

    // #1841（铁律 5）：本机判定按 hostname 动态构造——分支命名 <type>/<date>-<slug>-<hostname>-<pid>-<6hex>-<6hex>，
    // 旧实现硬编码字面 `-jackzz-`，其他机器（含换了主机名的本机）自己的 PR 全被误判跨机自我提醒
    const isLocalHead = isLocalHeadBranch(pr.headRefName ?? '')

    // PR 常驻不合并：开 ≥4h + 非 draft + ≥4h 没活动（排除 CI 红分支，下条处理）
    if (age >= STALE_PR_MS && !pr.isDraft && lastUpd >= STALE_PR_MS) {
      const failed = pr.statusCheckRollup?.some(c => c.conclusion === 'FAILURE')
      if (!failed) {
        // CI 无明确红 → PR 常驻不合并
        if (!isLocalHead) {
          try {
            await run('gh', ['pr', 'comment', String(pr.number),
              '-b', `🤖 idd clean — PR 开 ≥4h 且 ≥4h 没活动，@${pr.author.login} 请推进：\n\n` +
                `- 若是 active 状态请推 force-push / 触发 re-review\n` +
                `- 若是等待 review 请 @reviewer 跟进\n` +
                `- 若是阻塞或放弃请 close PR（注释说明原因）\n\n` +
                `本 PR 不动你的代码——只 ping。`])
            out.actions.push(`nudged PR #${pr.number} (stale ≥4h) → @${pr.author.login}`)
          } catch (e) { out.errors.push(`nudge PR #${pr.number}: ${e.message}`) }
          out.decisions.push(`PR #${pr.number} open ≥4h + ≥4h idle cross-machine (${pr.author.login}) — nudged for progress`)
        } else {
          out.decisions.push(`PR #${pr.number} open ≥4h local head — skip, main §6.4 handles`)
        }
        continue
      }
    }

    // CI 红分支
    const failed = pr.statusCheckRollup?.some(c => c.conclusion === 'FAILURE')
    if (!failed) continue

    if (isLocalHead) {
      out.decisions.push(`PR #${pr.number} ci-fail ≥2h local head (${pr.headRefName}) — skip, main §6.4 handles`)
      continue
    }

    // ≥24h 红 CI：二次提醒（升级）—— 提示 rebase + main 上同类修复链接
    // 否则：单次提醒（一次性）
    const isEscalated = age >= 24 * 60 * 60 * 1000
    try {
      const body = isEscalated
        ? `🤖 idd clean — PR 失败已 ≥24h（持续挂起）。@${pr.author.login} 请检查：\n\n` +
          `- 跑 \`git fetch upstream main && git rebase upstream/main\` 看是否需要 rebase\n` +
          `- 检查 main 上最近是否已有同类修复（避免重复劳动）\n` +
          `- 若是 fix 自身问题请更新分支并 force-push\n\n` +
          `本 PR 在 CI 全绿前不会被 auto-merge。如确认不再需要，请 close PR。clean 仍不接管跨机分支。`
        : `🤖 idd clean — PR 失败 ≥2h，@${pr.author.login} 请检查。\n\n` +
          `若是本仓 CI infra 抖动可 re-run / rebase 后重试；若是 fix 自身问题请更新分支。clean 不接管跨机分支。`
      await run('gh', ['pr', 'comment', String(pr.number), '-b', body])
      out.actions.push(`${isEscalated ? 'escalated' : 'reminded'} PR #${pr.number} → @${pr.author.login}`)
    } catch (e) { out.errors.push(`remind PR #${pr.number}: ${e.message}`) }
    out.decisions.push(`PR #${pr.number} ci-fail ${isEscalated ? '≥24h' : '≥2h'} cross-machine (${pr.author.login}) — ${isEscalated ? 'escalated reminder' : 'one-shot reminder'}`)
  }

  return out
}

async function findMergedCloser(issueNumber) {
  try {
    const prs = await ghJSON('pr', 'list', '--state', 'merged', '--base', 'main',
      '--limit', '100', '--json', 'number,body')
    for (const pr of prs ?? []) {
      if (hasClosingKeyword(pr.body ?? '', issueNumber)) return pr
    }
  } catch { /* fail-open */ }
  return null
}

/**
 * 找「merged PR 在 title 或 body 里提到了 issue #N 但没写 Closes 关键字」的合并。
 * 排除已被 findMergedCloser 处理的 PR——避免重复评论。
 * 与 findMergedCloser 共用 gh pr list 调用窗口（同一 100 PR 列表）。
 */
async function findCoveringMergedPr(issueNumber) {
  try {
    const prs = await ghJSON('pr', 'list', '--state', 'merged', '--base', 'main',
      '--limit', '100', '--json', 'number,body,title')
    const mention = new RegExp(`(?:^|\\W)#${issueNumber}\\b`)
    for (const pr of prs ?? []) {
      if (hasClosingKeyword(pr.body ?? '', issueNumber)) continue
      if (mention.test(pr.title ?? '') || mention.test(pr.body ?? '')) return pr
    }
  } catch { /* fail-open */ }
  return null
}

async function postReminder(issueNumber, agentId, n) {
  const isLast = n >= REMINDER_MAX
  const body = isLast
    ? `🤖 idd-cleanup 第 ${n}/${REMINDER_MAX} 次提醒（最后一次警告） — issue #${issueNumber} 已挂 ≥2h 未推进。@${agentId} 请尽快恢复或评论澄清状态。下次 clean 会 release 原认领并由本机接管。`
    : `🤖 idd-cleanup 第 ${n}/${REMINDER_MAX} 次提醒 — issue #${issueNumber} 已挂 ≥2h 未推进。@${agentId} 请尽快恢复或评论澄清状态。本 cleanup 第 ${REMINDER_MAX} 次后 clean 会接管。`
  await run('gh', ['issue', 'comment', String(issueNumber), '-b', body])
}

async function takeOver(issueNumber, fromAgentId) {
  try {
    await run('gh', ['issue', 'edit', String(issueNumber),
      '--remove-label', `ai-claimed-by-${fromAgentId}`,
      '--remove-assignee', fromAgentId], { allowFail: true })
  } catch { /* 容忍 */ }

  await run('gh', ['issue', 'comment', String(issueNumber),
    '-b', `🤖 idd-cleanup — 已 release @${fromAgentId} 的认领（3 次提醒无回应），由本机接管。next 主 idd run 会按正常 §2 路径领取本 issue。`])
}

async function main() {
  if (!isCli) return

  const AGENT_ID = process.env.AGENT_ID || `clean-${randomUUID().slice(0, 8)}`
  const RUN_ID = process.env.RUN_ID || `clean-${randomUUID().slice(0, 12)}`
  const START_TIME = Math.floor(Date.now() / 1000)

  const logDir = join(logRootPath(), new Date().toISOString().slice(0, 10))
  mkdirSync(logDir, { recursive: true })
  const logPath = join(logDir, `clean-${RUN_ID}.md`)

  writeBootLog(`clean: start AGENT=${AGENT_ID} RUN=${RUN_ID}`)

  const result = await clean({ now: Date.now() })

  const closeCount = result.actions.filter(a => a.startsWith('closed')).length
  const remindCount = result.actions.filter(a => a.includes('reminded #')).length
  const takeCount = result.actions.filter(a => a.startsWith('took over')).length

  const lines = [
    '# idd clean',
    '',
    `## 扫描`,
    `- 扫描条目：见 decisions（${result.decisions.length} 行）`,
    '',
    `## 决策`,
    ...result.decisions.map(d => `- ${d}`),
    '',
    `## 动作`,
    ...result.actions.map(a => `- ${a}`),
    '',
    `## 拦截`,
    result.errors.length === 0 ? 'none' : result.errors.map(e => `- ${e}`).join('\n'),
    '',
    `## 单行总结`,
    `📋 clean ${new Date().toISOString().slice(0, 10)} | scan ${result.decisions.length} | close ${closeCount} comment ${remindCount} take_over ${takeCount} skip ${result.decisions.length - result.actions.length}`,
    '',
  ]
  writeFileSync(logPath, lines.join('\n'), 'utf8')

  console.log(`clean done: ${logPath}`)
  console.log(`  scan=${result.decisions.length} close=${closeCount} comment=${remindCount} take_over=${takeCount} errors=${result.errors.length}`)
}

if (isCli) {
  main().catch(e => {
    console.error('clean fatal:', e.message)
    process.exit(1)
  })
}