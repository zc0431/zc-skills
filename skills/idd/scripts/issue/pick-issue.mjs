// §2 领取池排序 + —target 解析。
// 用法: node pick-issue.mjs [TARGET_TEXT]
//   无参 → p0→p1→p2 逐层取最旧（同层 bug 优先，再 createdAt 升序）；无优先级标签回落普通队列最旧；池空 → "governance"
//   TARGET_TEXT 为 issue 引用形态（#N / 纯数字 / issue URL，须整体匹配）→ 锁定该 issue，冲突时评论+boot log 后退出
//   TARGET_TEXT 为纯文本 → 输出 "text-match:<N>" | "text-no-match"（建 issue 由 create-issue.mjs 负责）
// stdout 单行；拦截场景（不存在/已关闭/冲突）一律 boot log 后**非零**退出（issue 评论已发）——
// 父 shell 必须用 NEXT=$(node pick-issue.mjs "<target>") || exit 1 消费。
import { realpathSync } from 'node:fs'
import { writeBootLog, ghJSON, ghJSONAsync, mapPool, run, REPO_FULL, hasClosingKeyword, loadEnvStateFile, ownershipAllows, seriesLockBlocked, fetchMergedPrsSince } from '../core/lib.mjs'

// #471：caller pollution 防御——以 per-run env 文件为权威源；失败不阻断
if (process.env.LOG_ROOT) loadEnvStateFile(process.env.LOG_ROOT)

const TARGET = process.argv[2] ?? ''
// #731 归属门控的本机身份：DEV_ID 缺失（init-run 未取到 git user.name）时 fail-open 放行
const MY_DEV = process.env.DEV_ID || ''

// #731 归属快筛：creator 锁 / claim 点名不匹配 → 队列跳过（不发评论；claim.mjs 硬校验兜底）
export function ownershipBlocked(labels, myDevId) {
  return !ownershipAllows(labels, myDevId)
}

// #731 兄弟双门控纯函数：更低 step 兄句未全部 closed → stepGated（既有行为）；
// 任一「OPEN + 活跃认领 + 异 dev holder」兄弟 → seriesLocked（#918：closed/幽灵不锁）。
// sibs 是 GraphQL parent.subIssues.nodes 形态。
export function evaluateSiblingGates(sibs, myStep, myDevId) {
  const nodes = Array.isArray(sibs) ? sibs : []
  const stepGated = nodes.some((s) => {
    if (s?.state !== 'OPEN') return false
    const names = (s?.labels?.nodes ?? []).map((l) => l?.name ?? '')
    return stepOf(names) > 0 && stepOf(names) < myStep
  })
  const seriesLocked = seriesLockBlocked(
    nodes.map((s) => ({ state: s?.state ?? '', labels: (s?.labels?.nodes ?? []).map((l) => l?.name ?? '') })),
    myDevId,
  )
  return { stepGated, seriesLocked }
}

// 领取资格：排除 assignee / 生命周期 / 禁领标签
// readme-backlog（#1435）：README 积攒载体只归治理 run 评论/落盘，不进领取池（SKILL.md §2）
// deferred（主管 2026-09-08）：可入池，但只在主池（非 deferred）空时作为落底队列——认领仍摘标
export const POOL_SKIP_LABELS = [
  'do-not-touch', 'blocked', 'in-progress', 'delivered', 'review-required', 'readme-backlog',
]
export function claimable(it) {
  const labels = it.labels.map((l) => l.name)
  return it.assignees.length === 0
    && !labels.some((n) => POOL_SKIP_LABELS.includes(n))
    // review-required（#1850）：重大变更不进无人值守池——唯一执行方式是显式点名（在线确认路径）
}

export function hasDeferredLabel(it) {
  return (it?.labels ?? []).some((l) => l.name === 'deferred')
}

/** 主池优先、deferred 落底。纯函数，供单测。 */
export function splitDeferred(items) {
  const active = []
  const deferred = []
  for (const it of items ?? []) {
    if (hasDeferredLabel(it)) deferred.push(it)
    else active.push(it)
  }
  return { active, deferred }
}

// #463：交付已合并去重——GITHUB_TOKEN 合并不触发 Closes 自动关单（#67），「PR 已合并进 main
// 但 issue 未关」的僵尸项会被重复认领（#300 实测白干一轮）。批量拉近 100 个 merged PR，
// body 关闭引用 ∩ 候选集即交付。配对语义与 §1.2 一致（#350①：只认关闭关键字，纯提及不算）；
// reopen 重做的 issue 通常已挂 in-progress，claimable 先行排除。
export function deliveredByMergedPr(poolNumbers, mergedPrs) {
  const want = new Set(poolNumbers ?? [])
  const hit = new Set()
  for (const p of mergedPrs ?? []) {
    for (const n of want) if (hasClosingKeyword(String(p?.body ?? ''), n)) hit.add(n)
  }
  return hit
}

let _mergedCache = null
function getMergedPrs() {
  if (_mergedCache) return _mergedCache
  try {
    // #1235：改读机级时间游标（advance:false 只读——单写者是 recovery-sweep §1.2，§1 恒先于 §2）。
    // 时间界增量查询消灭计数窗口在合并洪峰下的永久挤出漏检；查询失败仍 fail-open（省算力优化
    // 不是认领锁，正确性由 §3 GitHub label 仲裁保证）。
    _mergedCache = fetchMergedPrsSince(process.env.LOG_ROOT, { advance: false }).prs
  } catch {
    // fail-open：查询失败放行——正确性由 §3 GitHub label 仲裁保证（同 stepGated 取舍）
    writeBootLog('pick-issue: 已合并 PR 增量查询失败——本轮跳过已交付去重（fail-open）')
    _mergedCache = []
  }
  return _mergedCache
}
const isDelivered = (n) => deliveredByMergedPr([n], getMergedPrs()).has(n)

// #1242：单次 list 本地分区纯函数——p0/p1/p2 按标签分区（等价旧服务端 --label 过滤，双优先级
// 同时入两层），plain = 全量（等价旧无 label 过滤的兜底层）。
export function partitionTiers(items) {
  const byPrio = (p) => (items ?? []).filter((it) => it.labels.some((l) => l.name === p))
  return { p0: byPrio('priority/p0'), p1: byPrio('priority/p1'), p2: byPrio('priority/p2'), plain: [...(items ?? [])] }
}

// #1242：门控懒评估——本地谓词（claimable/ownership/delivered）零网络先筛，排序后逐个走
// GraphQL 门控（step/umbrella），首个全通过者中选即停。谓词注入可测。
// 与旧 filter(门控)→sort→find 等价：谓词不变则选中结果相同；求值次数从「全池每项」降到
// 「差点被选中者」——门控 writeBootLog 观测面随之缩小（只留痕实际竞争头部的项），PR 描述已注明。
export async function pickFirstEligible({ tiers, plain, isDelivered, stepGated, umbrellaGated, sortTier }) {
  for (const pool of [...(tiers ?? []), plain ?? []]) {
    const sorted = (sortTier ?? ((a) => a))(pool)
    for (const it of sorted) {
      if (isDelivered(it.number)) continue
      if (await stepGated(it)) continue
      if (await umbrellaGated(it)) continue
      return it.number
    }
  }
  return null
}

// #1242：单次全量 list + 本地分区 + 懒门控——旧 4×issue-list + 全池逐项 GraphQL 收敛为
// 1 list + 0~2 GraphQL（典型）。claimable + ownershipBlocked 是纯函数本地谓词，在分区后先筛。
function fetchClaimablePool() {
  // #1242：--limit 400：gh issue list 按 created 降序，超限截最老——旧形态每层 50 更早截断（plain 层
  // 同为降序前 50），本仓领取池 open issue 数量级 <100，400 为 4 倍保险；真超限时行为不劣于旧形态。
  const items = ghJSON('issue', 'list', '--state', 'open', '--limit', '400', '--json', 'number,assignees,labels,createdAt')
  return (items ?? []).filter((it) => {
    const names = it.labels.map((l) => l.name)
    return claimable(it) && !ownershipBlocked(names, MY_DEV)
  })
}

// GraphQL 查父 issue 的 subIssues 节点；失败返回 null（fail-open，由 §3 认领仲裁兜底）
// #1150：ghAsync 池内安全形态（spawnSync 会阻塞 mapPool 事件循环）
async function fetchParentSubs(n) {
  const [owner, repo] = REPO_FULL.split('/')
  const query = `query($n:Int!,$o:String!,$r:String!){repository(owner:$o,name:$r){issue(number:$n){` +
    `parent{subIssues(first:20){nodes{number state labels(first:30){nodes{name}}}}}}}}`
  try {
    const res = await ghJSONAsync('api', 'graphql', '-f', `query=${query}`, '-F', `n=${n}`,
      '-F', `o=${owner}`, '-F', `r=${repo}`)
    return res.data.repository.issue.parent?.subIssues.nodes ?? []
  } catch { return null }
}

// step:N 子任务的串行门控：父 issue 的更低 step 兄句未全部 closed → 视同 blocked，跳过。
// #731 起同查询同时喂系列锁——任一兄弟被异 dev holder 持有同样 blocked。
// 归属与兄句状态用 GraphQL 查原生 sub-issue 关系（step 标签只定序，不承载归属）。
// GraphQL 失败时 fail-open——门控是串行化优化，认领仲裁仍由 §3 的锁保证。
function stepOf(labels) {
  for (const n of labels) { const m = /^step:(\d+)$/.exec(n); if (m) return Number(m[1]) }
  return 0
}
async function stepGated(it) {
  const step = stepOf(it.labels.map((l) => l.name))
  if (!step) return false
  const sibs = await fetchParentSubs(it.number)
  if (sibs === null) return false // GraphQL 失败 fail-open
  const g = evaluateSiblingGates(sibs, step, MY_DEV)
  if (g.stepGated) writeBootLog(`pick-issue: #${it.number} step:${step} 被门控——更低 step 兄句未全部 closed`)
  if (g.seriesLocked && !g.stepGated) writeBootLog(`pick-issue: #${it.number} 系列锁——兄弟 step 被异 dev holder 持有`)
  return g.stepGated || g.seriesLocked
}

// #511 父 umbrella 门控：父 issue 自身无 step:N 但 subIssues 仍有 OPEN 的 step:N 子任务 →
// 视同裁决存档载体，跳过入池（与 stepGated 对偶）。isUmbrellaGated 纯函数供单测复用。
export function isUmbrellaGated(subIssues) {
  if (!Array.isArray(subIssues) || subIssues.length === 0) return false
  return subIssues.some((s) => {
    if (s?.state !== 'OPEN') return false
    const labels = s?.labels?.nodes
    if (!Array.isArray(labels)) return false
    return labels.some((l) => /^step:\d+$/.test(l?.name ?? ''))
  })
}

// umbrellaGated(it)：GraphQL 取父 issue 的 subIssues，调 isUmbrellaGated 判断。
// 与 stepGated 对偶——一个查 parent.subIssues（自己作为子），一个查 subIssues（自己作为父）。
// GraphQL 失败 → fail-open（与 stepGated 一致；认领仲裁由 §3 GitHub label 兜底）。
async function umbrellaGated(it) {
  const [owner, repo] = REPO_FULL.split('/')
  const query = `query($n:Int!,$o:String!,$r:String!){repository(owner:$o,name:$r){issue(number:$n){` +
    `subIssues(first:50){nodes{number state labels(first:30){nodes{name}}}}}}}`
  try {
    const res = await ghJSONAsync('api', 'graphql', '-f', `query=${query}`, '-F', `n=${it.number}`,
      '-F', `o=${owner}`, '-F', `r=${repo}`)
    const subs = res.data.repository.issue.subIssues?.nodes ?? []
    const gated = isUmbrellaGated(subs)
    if (gated) writeBootLog(`pick-issue: #${it.number} 被门控——父 umbrella 含 OPEN 的 step:N 子 issue`)
    return gated
  } catch { return false }
}

// #1242：单次 list（#1150 的 4×list 并发形态退役）——本地分区 + 懒门控，tier 优先级与
// 排序语义不变（p0 → p1 → p2 每层 bug 优先再 createdAt 升序，plain 兜底最旧）。
async function pickFromPool() {
  const { active, deferred } = splitDeferred(fetchClaimablePool())
  for (const group of [active, deferred]) {
    const t = partitionTiers(group)
    const pick = await pickFirstEligible({
      tiers: [t.p0, t.p1, t.p2],
      plain: t.plain.slice().sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1)),
      isDelivered,
      stepGated,
      umbrellaGated,
      sortTier,
    })
    if (pick) return pick
  }
  return 'governance'
}
const sortTier = (pool) => pool.sort((a, b) => {
  const bugDiff = Number(b.labels.some((l) => l.name === 'bug')) - Number(a.labels.some((l) => l.name === 'bug'))
  return bugDiff !== 0 ? bugDiff : (a.createdAt < b.createdAt ? -1 : 1)
})

// 引用形态：整个 target 就是 #N / 纯数字 / issue URL（防止「支持 HTTP3」这类尾数字文本误判）
const ISSUE_REF = /^(#?)(\d+)$/.exec(TARGET.trim())
// #731：URL 正则惰性构造——顶层 eager REPO_FULL 会在无 gh env 的 import 方（claim.test）下抛错
function issueUrlRef(t) {
  const m = new RegExp(`^https://github\.com/${REPO_FULL}/issues/(\d+)`).exec(t)
  return m ? Number(m[1]) : null
}

// 直跑守卫：被测试 import 时只加载纯函数，不触发网络查询（rebase.mjs 先例）
import { pathToFileURL } from 'node:url'
// argv[1] 必须 realpath 归一后再比：经软链（~/.agents/skills/idd）调用时 Node 把
// import.meta.url 解析到真实路径，字符串直接比对会失配导致 CLI 主流程被静默跳过。
function argvRealPath() { try { return realpathSync(process.argv[1]) } catch { return process.argv[1] } }
const isCli = process.argv[1] && import.meta.url === pathToFileURL(argvRealPath()).href

async function main() {
  if (TARGET) {
    const ref = ISSUE_REF ? Number(ISSUE_REF[2]) : issueUrlRef(TARGET)
    if (ref !== null) return resolveRef(ref)
    return resolveText(TARGET)
  }
  console.log(await pickFromPool())
}

async function resolveRef(n) {
  let meta
  try { meta = ghJSON('issue', 'view', String(n), '--repo', REPO_FULL, '--json', 'state,assignees,labels') }
  catch { writeBootLog(`—target 指向的 issue #${n} 不存在`); process.exit(1) }
  if (meta.state !== 'OPEN') {
    writeBootLog(`—target 指向的 issue #${n} 已 ${meta.state}——点名已关闭的 issue 是指令错误，不建新 issue、不回落队列`)
    process.exit(1)
  }
  const labels = meta.labels.map((l) => l.name)
  let repoAuthor = ''
  try { repoAuthor = ghJSON('repo', 'view', '--repo', REPO_FULL, '--json', 'owner').owner.login } catch { /* 取不到时评论省略 cc */ }
  // 状态机裁决：点名不等于抢锁——不可领状态只报告，不强行认领。
  // deferred 例外：显式 issue 号点名 = 解锁暂不排期事项的唯一方式，允许认领（claim.mjs 认领时摘 deferred）。
  if (meta.assignees.length > 0 || labels.includes('in-progress')) {
    run('gh', ['issue', 'comment', String(n), '--repo', REPO_FULL, '-b', `🤖 AI —target 点名 #${n}，但该 issue 正被认领执行中——拒绝抢锁，本次退出。${repoAuthor ? ` cc @${repoAuthor}` : ""}`], { allowFail: true })
    writeBootLog(`—target #${n} 冲突：in-progress/有 assignee，已报告`)
    process.exit(1) // run 结束——非零退出，父 shell 的 || exit 1 停止
  }
  if (['do-not-touch', 'blocked', 'delivered', 'readme-backlog'].some((x) => labels.includes(x))) {
    run('gh', ['issue', 'comment', String(n), '--repo', REPO_FULL, '-b', `🤖 AI —target 点名 #${n}，但该 issue 带不可领标签（do-not-touch/blocked/delivered/readme-backlog）——需主管先解除。${repoAuthor ? ` cc @${repoAuthor}` : ""}`], { allowFail: true })
    writeBootLog(`—target #${n} 冲突：不可领标签，已报告`)
    process.exit(1)
  }
  // #731 归属拦截：creator 锁 / claim 点名 / 系列锁不匹配本机 DEV_ID → 评论后退出，不抢
  const step = stepOf(labels)
  if (ownershipBlocked(labels, MY_DEV)) {
    const lock = labels.find((l) => l.startsWith('claim:') || l === 'claim:any') ?? labels.find((l) => l.startsWith('creator:')) ?? '?'
    run('gh', ['issue', 'comment', String(n), '--repo', REPO_FULL, '-b',
      `🤖 AI —target 点名 #${n}，但归属不匹配（锁=${lock}，本机 dev=${MY_DEV || '(缺失)'}）——按「谁建的只能谁接」默认拒绝认领；请持有人处理或改打 claim:any/claim:<dev> 放开。${repoAuthor ? ` cc @${repoAuthor}` : ""}`], { allowFail: true })
    writeBootLog(`—target #${n} 冲突：归属门控（lock=${lock} dev=${MY_DEV}）`)
    process.exit(1)
  }
  if (step > 0) {
    const sibs = await fetchParentSubs(n)
    if (sibs !== null) {
      const g = evaluateSiblingGates(sibs, step, MY_DEV)
      if (g.stepGated) {
        run('gh', ['issue', 'comment', String(n), '--repo', REPO_FULL, '-b',
          `🤖 AI —target 点名 #${n}，但其更低 step 的兄句任务尚未全部交付——系列按 step 串行，请先完成前置步骤。${repoAuthor ? ` cc @${repoAuthor}` : ""}`], { allowFail: true })
        writeBootLog(`—target #${n} 冲突：step 门控（兄句未交付）`)
        process.exit(1)
      }
      if (g.seriesLocked) {
        run('gh', ['issue', 'comment', String(n), '--repo', REPO_FULL, '-b',
          `🤖 AI —target 点名 #${n}，但其兄弟 step 被其他机器（holder:*）持有——系列锁期间只有持有者能接，本次退出。${repoAuthor ? ` cc @${repoAuthor}` : ""}`], { allowFail: true })
        writeBootLog(`—target #${n} 冲突：系列锁（异 dev holder）`)
        process.exit(1)
      }
    }
  }
  // #463：点名同样拦截——交付 PR 已合并但 issue 漏关时，重复实现是纯浪费；报告请主管收口
  if (isDelivered(n)) {
    run('gh', ['issue', 'comment', String(n), '--repo', REPO_FULL, '-b',
      `🤖 AI —target 点名 #${n}，但其交付 PR 已合并进 main 而 issue 未关闭——疑似漏关。请核对 AC 与 docs/prod 状态后关闭（或打 delivered 留裁决）；本次不重复实现。${repoAuthor ? ` cc @${repoAuthor}` : ""}`], { allowFail: true })
    writeBootLog(`—target #${n} 冲突：交付已合并未关单（#463 去重）`)
    process.exit(1)
  }
  console.log(n)
}

function resolveText(text) {
  // 搜索结果必须重新过完整状态机（搜索 API 的过滤不可信）；多匹配按 p0<p1<p2<无分层取最优
  // #1150：per-candidate 的 view + 双门控 + delivered 查询相互独立，mapPool 并发评估
  return (async () => {
    let cands = []
    try {
      cands = ghJSON('search', 'issues', '--repo', REPO_FULL, '--state', 'open', text, '--limit', '20', '--json', 'number')
    } catch { /* 搜索失败按无匹配处理 */ }
    const evals = await mapPool(cands, undefined, async ({ number: n }) => {
      let it
      try { it = await ghJSONAsync('issue', 'view', String(n), '--repo', REPO_FULL, '--json', 'number,assignees,labels') } catch { return null }
      // #511：文本匹配走完整状态机（含 umbrellaGated）三类 gate 一致；#731 归属快筛同队列
      if (await stepGated(it)) return null
      if (await umbrellaGated(it)) return null
      if (isDelivered(it.number)) return null
      if (!claimable(it)) return null
      const names = it.labels.map((l) => l.name)
      if (ownershipBlocked(names, MY_DEV)) return null
      const rank = names.includes('priority/p0') ? 0 : names.includes('priority/p1') ? 1 : names.includes('priority/p2') ? 2 : 3
      return { n, rank }
    })
    let best = null, bestRank = 3
    for (const e of evals) {
      if (e === null) continue
      if (e.rank < bestRank) { best = e.n; bestRank = e.rank }
    }
    console.log(best !== null ? `text-match:${best}` : 'text-no-match')
  })()
}

if (isCli) await main()
