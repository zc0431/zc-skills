// §1.1 孤儿清扫（>60min 的 ai-claimed-by-*）+ §1.2 跨 run 补关（PR 已合并但 issue 仍 open）
//       + §1.3 孤儿 run worktree 兜底（#361 教训）+ §1.5 陈旧快照/per-run env 兜底（#936/#1139）
//       + §1.6 孤儿 run 分支兜底（#1139）
// 需先 init-run.mjs 导出 AGENT_ID/LOG_ROOT。用法：node recovery-sweep.mjs
// 直跑守卫：被测试 import 时只加载导出函数，不执行网络清扫（rebase.mjs/pick-issue.mjs 先例）。
import {existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync, realpathSync } from 'node:fs'
import { hostname } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { ghJSON, run, hasClosingKeyword, REPO_FULL, removeWorktree, cleanupDeferredWorktrees, LOG_ROOT, loadEnvStateFile, scanOrphanWorktreeDirs, diffMainCheckoutState, findLiveGuard, stripClaimLabels, deleteRunBranch, runBranchDeletable, staleRunBranches, sweepStaleEnvFiles, noGitEnv, fetchMergedPrsSince, claimEventsBatch, archiveWorktreeDiff, mainCheckoutRoot } from '../core/lib.mjs'

const WT_ORPHAN_DEADLINE_MS = 2 * 60 * 60 * 1000
const SNAPSHOT_STALE_MS = 2 * 60 * 60 * 1000

// #464：§1.3 陈目容错分桶——readdir 快照后条目可能已被并发 run/前序步骤回收（statSync ENOENT），
// 跳过并记 gone，不阻塞整个 sweep（中断会让剩余孤儿不被回收、下次 run 重复枚举，exit 1 还会
// 卡住 shell-driven agent 的 §2）；非 ENOENT 错误上抛不吞真错误。
// statPath 可注入：TOCTOU 行为无法在真实 fs 上确定性复现，注入是该行为的测试接缝。
export function staleWorktrees(parentDir, names, { now = Date.now(), deadlineMs, statPath } = {}) {
  if (deadlineMs == null) throw new Error('staleWorktrees: deadlineMs 必填——缺省会静默返回空回收清单')
  const stat = statPath ?? ((p) => statSync(p).mtimeMs)
  const stale = []
  const gone = []
  for (const name of names ?? []) {
    let ageMs
    try { ageMs = now - stat(join(parentDir, name)) }
    catch (err) {
      if (err?.code === 'ENOENT') { gone.push(name); continue }
      throw err
    }
    if (ageMs >= deadlineMs) stale.push({ name, ageMin: Math.round(ageMs / 60000) })
  }
  return { stale, gone }
}

// #936：cleanup 未被调用时主检出快照泄漏的兜底——清扫 mtime > 2h 的 main-checkout-*.json。
// repoRoot 仍有效时先补一次漂移 diff（违例痕迹落 boot log 再删，人可事后追责）；解析失败按陈尸直接删。
// diffState / statPath 可注入：与 staleWorktrees 同款测试接缝。
export function sweepStaleSnapshots(logRoot, { now = Date.now(), deadlineMs = SNAPSHOT_STALE_MS, statPath, diffState } = {}) {
  const names = existsSync(logRoot)
    ? readdirSync(logRoot).filter((n) => /^main-checkout-.+\.json$/.test(n))
    : []
  const { stale } = staleWorktrees(logRoot, names, { now, deadlineMs, statPath })
  const deleted = []
  for (const { name } of stale) {
    const p = join(logRoot, name)
    let snap = null
    try { snap = JSON.parse(readFileSync(p, 'utf8')) } catch { snap = null }
    if (snap?.repoRoot && existsSync(snap.repoRoot)) {
      const drift = (diffState ?? diffMainCheckoutState)(snap, snap.repoRoot)
      if (drift?.length) console.log(`## recovery: main-checkout drift recorded from ${name}:\n  ${drift.join('\n  ')}`)
    }
    try {
      unlinkSync(p)
      deleted.push(name)
      console.log(`## recovery: stale main-checkout snapshot deleted: ${name}`)
    } catch (err) {
      console.log(`## recovery: stale main-checkout snapshot delete failed: ${name}: ${err?.message ?? 'unknown'}`)
    }
  }
  return deleted
}

// #1020：仓库根内 gov-* 孤儿目录补扫——治理 run 的 worktree 曾被手工建在仓库根内
// （gov-<agent>-<runid> 命名），上方 §1.3 扫 <REPO_ROOT>/../<prefix>-run-* 与 <prefix>-<purpose>，此类残留永久漏扫。
// 回收条件与 run-* 同规：mtime > 2h 且未注册进 git worktree list（已注册 = 活跃 worktree，绝不删）。
// git worktree list 查询失败时 fail-closed——宁可漏删不可误删。statPath/worktreeList 可注入供测试。
// 命名结构收得紧（gov-<slug>-…-<6hex>[-<6hex>]）：仓库根是主人的工作区，宽匹配（如 gov-notes
// 这类普通文档目录）误删的代价远大于漏删——与 scanOrphanWorktreeDirs 的紧量词同哲学。
const GOV_ORPHAN_RE = /^gov-[a-z0-9][a-z0-9-]*-[0-9a-f]{6}(-[0-9a-f]{6})*$/i
export function sweepGovOrphans(repoRoot, { now = Date.now(), deadlineMs = WT_ORPHAN_DEADLINE_MS, statPath, worktreeList, gitFailed } = {}) {
  let candidates
  try {
    candidates = readdirSync(repoRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory() && GOV_ORPHAN_RE.test(e.name))
      .map((e) => e.name)
  } catch { return [] }
  if (candidates.length === 0) return []
  let registered
  if (worktreeList != null) {
    registered = worktreeList
  } else if (gitFailed) {
    registered = null
  } else {
    const r = run('git', ['worktree', 'list', '--porcelain'], { allowFail: true, cwd: repoRoot })
    if (!r.ok) { console.log('## recovery: gov-* orphan scan skipped — git worktree list failed'); return [] }
    registered = r.stdout.split('\n').filter((l) => l.startsWith('worktree ')).map((l) => l.slice('worktree '.length).trim())
  }
  if (registered == null) { console.log('## recovery: gov-* orphan scan skipped — git worktree list unavailable'); return [] }
  const stat = statPath ?? ((p) => statSync(p).mtimeMs)
  // Windows 文件系统大小写不敏感——注册表与 readdir 的大小写漂移不得把活跃 worktree 误判成孤儿
  const norm = (p) => { const r = resolve(p); return process.platform === 'win32' ? r.toLowerCase() : r }
  const registeredSet = new Set(registered.map(norm))
  const deleted = []
  for (const name of candidates) {
    const full = join(repoRoot, name)
    if (registeredSet.has(norm(full))) continue
    let ageMs
    try { ageMs = now - stat(full) }
    catch (err) { if (err?.code === 'ENOENT') continue; throw err }
    if (ageMs < deadlineMs) continue
    try {
      rmSync(full, { recursive: true, force: true })
      deleted.push(name)
      console.log(`## recovery: gov orphan dir deleted: ${name}`)
    } catch (err) {
      console.log(`## recovery: gov orphan dir delete failed: ${name}: ${err?.message ?? 'unknown'}`)
    }
  }
  return deleted
}

// #1120：§1.3 孤儿 worktree 批量删除的单次预算封装——极端积压（同日 39 并行 run 遗留 ~90 目录）
// 时串行 removeWorktree 小时级阻塞 sweep；单目录失败只跳过计数（既有 #464 容错哲学的延伸），
// 超时间预算即停，剩余目录留给下一轮 sweep（.del- 收尸与 §1.4 预算同构）。remove/now 可注入供测试；
// 缺省 remove 走 removeWorktree(join(base, name))，与原内联循环逐条等价。
export function sweepOrphanWorktreeDirs(stale, { base = '', budgetMs = 600_000, now = Date.now, remove, archive } = {}) {
  const doRemove = remove ?? ((b, name) => removeWorktree(join(b, name)))
  // #1027：兜底回收是未提交工作的最后一站——删除前 best-effort 存档（以目录名为档名，
  // 跨 run 无 RUN_ID env 也可归档）。失败不阻塞 sweep（budget 哲学）：存档失败 = 退化为
  // #1027 修复前的现状，宁可如此也不让 sweep 因存档卡死。
  const doArchive = archive ?? ((wt) => archiveWorktreeDiff(wt, process.env.LOG_ROOT || LOG_ROOT, wt.split(/[\\/]/).pop()))
  const t0 = now()
  const counts = { removed: 0, marked: 0, deleted: 0, failed: 0, deferred: 0, failedEacces: 0 }
  for (const { name, ageMin, root: scanDir } of stale ?? []) {
    if (now() - t0 >= budgetMs) { counts.deferred++; continue }
    const b = scanDir ?? base
    try { doArchive(join(b, name)) } catch { /* 存档失败不阻塞回收 */ }
    let r
    try { r = doRemove(b, name) }
    catch (err) { r = { ok: false, error: err } }
    if (r?.ok && r.mode === 'removed') { counts.removed++; console.log(`## recovery: orphan worktree removed: ${name} (age=${ageMin}min)`) }
    else if (r?.ok && r.mode === 'marked') { counts.marked++; console.log(`## recovery: orphan worktree marked for deferred delete: ${name} (age=${ageMin}min)`) }
    else if (r?.ok && r.mode === 'deleted') { counts.deleted++; console.log(`## recovery: orphan worktree deleted: ${name} (age=${ageMin}min)`) }
    else {
      counts.failed++
      // #58：EACCES/EPERM 分类计数——root 属主 venv 曾致 failed=16 全静默（14G/9 天积压）。
      // removeWorktree 的 rename 兜底也失败时 error 带 code，据此区分权限问题与文件锁。
      const code = String(r?.error?.code ?? r?.error?.message ?? '')
      if (/EACCES|EPERM|permission|denied/i.test(code)) {
        counts.failedEacces++
        console.log(`## recovery: orphan worktree remove DENIED (permission): ${name} — ${code.slice(0, 120)} — 需人工介入`)
      } else {
        console.log(`## recovery: orphan worktree remove failed: ${name}: ${r?.error?.message ?? 'unknown'}`)
      }
    }
  }
  console.log(`## recovery: orphan worktree sweep summary: removed=${counts.removed} marked=${counts.marked} deleted=${counts.deleted} failed=${counts.failed} failed_eacces=${counts.failedEacces} deferred=${counts.deferred} (budget ${budgetMs}ms)`)
  return counts
}

// #1141：§1.3 回收前的活跃性校验——目录 mtime 只反映直接子项增删，长 run（>2h）在嵌套目录
// 持续写源码/日志时目录 mtime 照样陈旧，按 mtime 回收会误删活跃 run 的 worktree（#1104 实证，
// 未提交改动丢失）。浅层递归扫描（深度 ≤4，剪枝 node_modules）取最新 mtime：deadline 内有
// 任何写入即判活跃，跳过回收。.del-* 形态不查（已显式标删）。目录不存在/不可读按不活跃处理。
export function worktreeActive(dir, { deadlineMs = WT_ORPHAN_DEADLINE_MS, now = Date.now, maxDepth = 4 } = {}) {
  let newest = 0
  const walk = (d, depth) => {
    let entries
    try { entries = readdirSync(d, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      if (e.name === 'node_modules') continue
      const full = join(d, e.name)
      let m
      try { m = statSync(full).mtimeMs } catch { continue }
      if (m > newest) newest = m
      if (e.isDirectory() && depth < maxDepth) walk(full, depth + 1)
    }
  }
  walk(dir, 0)
  return newest > 0 && now() - newest < deadlineMs
}

// #1235：join 反转配对纯函数——merged PR body 关闭关键字 ∩ in-progress 集，同 issue 多交付取
// mergedAt 最新（重开的交付取代更早尝试）。配对语义与 #350① 一致：纯提及（映射表格/清单引用）不算。
export function pairCloseCandidates(inProgressNumbers, mergedPrs) {
  const want = new Set(inProgressNumbers ?? [])
  const best = new Map()
  for (const pr of mergedPrs ?? []) {
    for (const n of want) {
      if (!hasClosingKeyword(String(pr?.body ?? ''), n)) continue
      const cur = best.get(n)
      if (!cur || Date.parse(pr.mergedAt) > Date.parse(cur.mergedAt)) best.set(n, pr)
    }
  }
  return [...want].filter((n) => best.has(n)).map((n) => ({ issue: n, pr: best.get(n).number }))
}

// #1235：§1.1 前置过滤——updatedAt ≥ 截止线的 issue（60min 内有事件，新鲜认领必然刷新 updatedAt）
// 不可能整组陈锁，跳过 timeline 查询；仅静默超线者才需要逐个查 label 时间。方向安全：最坏只是
// 混合新旧认领的 issue 晚一轮释放旧锁。
export function pickQuietClaims(issues, deadlineIso) {
  return (issues ?? []).filter((it) => Date.parse(it.updatedAt) < Date.parse(deadlineIso))
}

// §1.3+ 本机破坏性段闸门判定（ARCH §4.4，#1841 落地——此前文档有表、代码无实现）：
// 优先级：新鲜 lock > 8h 节流 > 放行；陈锁（≥10min）视为持有者死亡可抢（reason 供日志区分）。
// 纯函数——mtime/lock 读取在 sweep() 内联，测试注入 { lastMs, lockExists, lockAgeMs }。
export function sweepGateDecision({ lastMs, lockExists, lockAgeMs, now = Date.now(), throttleMs = 8 * 3_600_000, lockStaleMs = 10 * 60_000 }) {
  if (lockExists && lockAgeMs < lockStaleMs) return { run: false, reason: 'locked' }
  if (lastMs != null && now - lastMs < throttleMs) return { run: false, reason: 'throttled' }
  return { run: true, reason: lockExists ? 'stale-lock-steal' : 'open' }
}

// #1841：§1.1 陈锁判定 = 「当前标签 ∩ 历史 labeled 事件」内取每个标签的**最新**事件（ARCH §4.1
// 不变式 / #279：已释放的旧事件不得复活）。旧实现只按时间过滤历史事件：label 摘除后事件仍在
// timeline 里 → 已释放 issue 被重复"释放"并每轮发评论（#1733 实证僵尸循环）；且不取最新事件时，
// 60min 内重认领的同名旧事件会被误判陈锁。labels 为 issue list 快照的 labels[].name。
export function staleClaims(labelNames, events, deadlineIso) {
  const cur = new Set(labelNames ?? [])
  const latest = new Map()
  for (const e of events ?? []) {
    if (!cur.has(e.name)) continue
    const prev = latest.get(e.name)
    if (!prev || e.at > prev.at) latest.set(e.name, e)
  }
  // ISO UTC 串字典序比较（与旧实现 e.at < DEADLINE 同语义；Date.parse 混比会 NaN 恒 false）
  const deadline = String(deadlineIso)
  return [...latest.values()].filter((e) => e.at < deadline)
}

async function sweep() {
  // #471：caller pollution 防御——以 per-run env 文件为权威源；失败不阻断
  if (process.env.LOG_ROOT) loadEnvStateFile(process.env.LOG_ROOT)
  // #1325：LOG_ROOT 缺失（caller 未 source per-run env 直接裸跑）时按脚本位置推导默认落点——
  // 游标文件路径不随调用方环境漂移；此前增量拉取直接吃 import 期捕获的 undefined → cursorPath 裸 TypeError 崩溃。
  // 派生落点可能不存在（worktree 内 .agents/logs 被 gitignore）——补建目录防游标 append ENOENT
  const SCRIPTS_DIR_HERE = dirname(fileURLToPath(import.meta.url))
  // #15：仓库根不得从脚本位置硬推 N 级上翻——全局软链分发形态（<skills-repo>/idd/scripts）
  // 下 4 级上翻会落到 skills 仓之外的非 git 目录，worktree list 必败 → 清扫段永久 fail-closed。
  // 以调用方 cwd 的 git toplevel 为准（agent 总在主检出/合法仓内调用），非 git 目录回退脚本仓根。
  const REPO_ROOT_HERE = mainCheckoutRoot(process.cwd()) || resolve(SCRIPTS_DIR_HERE, '..', '..', '..')
  const effectiveLogRoot = LOG_ROOT ?? join(REPO_ROOT_HERE, '.agents', 'logs')
  mkdirSync(effectiveLogRoot, { recursive: true })
  // §1.4 前置化（2026-09-29 实测修复）：.del-* 收尸从节流闸门内移到此处无条件执行。
  // 病灶：8h 节流（sweepGateDecision）曾把 §1.3-§1.6 整段跳过，.del-* 产生速率 > 收集速率，
  // 单机实测积压 13 个目录 / 14G、最老 5 天未收。.del-* 是调用方已显式标删的对象，
  // 回收不依赖 gh / worktree list / 锁，成本与破坏面均为零，没有跟着闸门一起跳过的理由。
  const wtScanRoot = effectiveLogRoot
  // <X>/.agents/logs → <X>/.agents → <X> → <X-parent>（<prefix>-run-* / <prefix>-<purpose> 实际所在）
  const repoParent = resolve(wtScanRoot, '..', '..', '..')
  const cleanedDeferred = cleanupDeferredWorktrees(repoParent, { maxDeletes: 50, timeBudgetMs: 60_000 })
  if (cleanedDeferred.deleted > 0) console.log(`## recovery: cleaned ${cleanedDeferred.deleted} deferred-deleted worktree dir(s) (ungated)`)
  // #58：失败分类显式告警——EACCES/EPERM 是 root 属主 venv 等实证病灶（曾静默跳过致 14G/9 天积压），
  // failedOther 含 ENOENT/ETIMEDOUT。两者都写日志让人工可介入，不再进 summary 黑洞。
  if (cleanedDeferred.failedEacces > 0) console.log(`## recovery: ${cleanedDeferred.failedEacces} deferred .del-* dir(s) denied (permission) — chmod/sudo/attrib/icacls 降级链均未清除，需人工介入`)
  if (cleanedDeferred.failedOther > 0) console.log(`## recovery: ${cleanedDeferred.failedOther} deferred .del-* dir(s) delete failed (non-permission) — 见上方逐条 ## cleanup 日志`)
  const DEADLINE = new Date(Date.now() - 60 * 60 * 1000).toISOString() // 60 分钟：健康 run 可能持有认领一段时间；30 分钟过于激进

  // §1.1 孤儿清扫。孤儿判定基于 timeline labeled 事件的 created_at（label 对象无 createdAt 字段）。
  // #1242：批量 GraphQL 拉 timeline（claimEventsBatch，失败回退单查）；写操作仍串行防 secondary rate limit
  // #1235：一次 list 内联 labels/assignees/updatedAt——消灭逐 issue 的 view 调用；
  // updatedAt 前置过滤（pickQuietClaims）：60min 内有事件的 issue 不可能整组陈锁，跳过 timeline。
  // #1841：ghJSON 包降级——gh 瞬断只跳过本节（留痕），不拖垮 §1.2 游标推进与 §1.3+ 本机清扫
  // （ARCH §4.4「gh 不可用降级」闸门契约；旧实现裸调用一崩全崩）。
  let orphans = []
  try {
    const orphansAll = ghJSON('issue', 'list', '--state', 'open', '--label', 'ai-claimed', '--limit', '100', '--json', 'number,labels,assignees,updatedAt')
    orphans = pickQuietClaims(orphansAll, DEADLINE)
  } catch (err) {
    console.log(`## recovery: §1.1 孤儿扫描跳过——gh 查询失败: ${err?.message ?? err}`)
  }
  // #1242：静默认领的 timeline 一次 GraphQL 批量拉取（alias 逐 issue，页深 ≤100）——
  // claimEventsBatch 内部对失败 alias/整体失败自动回退逐 issue claimEventsAsync（旧路径保留）。
  const batch = await claimEventsBatch(orphans.map((x) => x.number))
  // Map 读取不抛错（claimEventsBatch 内部已兜底失败），无需 try/catch
  const releasedThisSweep = []
  for (const it of orphans) {
    const n = it.number
    // #1841：陈锁 = 当前标签 ∩ 历史事件取每标签最新事件（staleClaims 纯函数）——
    // 已摘除标签的历史事件不算数，#1733 形态的僵尸循环从根上封死
    const stale = staleClaims(it.labels.map((l) => l.name), batch.get(n) ?? [], DEADLINE)
    if (stale.length === 0) continue
    const staleNames = stale.map((e) => e.name)
    for (const e of stale) console.log(`## recovery: releasing #${n} / ${e.name}`)
    // 批量摘陈锁（gh 单调用支持重复 --remove-label）
    const rmArgs = ['issue', 'edit', String(n)]
    for (const name of staleNames) rmArgs.push('--remove-label', name)
    const rm = run('gh', rmArgs, { allowFail: true })
    // in-progress 与 assignee 是共享状态——仅当摘完后不再有任何认领时才摘（用 list 快照内联
    // labels 推算，不再逐个 re-view；竞态窗口与旧 view→remove 链等价）
    const remaining = it.labels.map((l) => l.name).filter((x) => x.startsWith('ai-claimed-by-') && !staleNames.includes(x))
    if (remaining.length === 0 && rm.ok) {
      const tail = ['issue', 'edit', String(n), '--remove-label', 'in-progress', '--remove-label', 'ai-claimed']
      // #730：holder:<dev> 系列锁与认领同生命周期——最后一个 ai-claimed-by-* 消失即全部摘除
      for (const h of it.labels.map((l) => l.name).filter((x) => x.startsWith('holder:'))) tail.push('--remove-label', h)
      run('gh', tail, { allowFail: true })
      const logins = it.assignees.map((a) => a.login).filter(Boolean)
      if (logins.length > 0) run('gh', ['issue', 'edit', String(n), '--remove-assignee', logins.join(',')], { allowFail: true })
    }
    // #1841：仅在摘锁成功后评论——摘失败（gh 瞬断）时"已释放"评论失实，叠加旧僵尸循环即每轮刷同一条假通知
    if (rm.ok) {
      releasedThisSweep.push(n)
      run('gh', ['issue', 'comment', String(n), '-b', '🤖 AI recovery: stale claim released (>60 min, no PR).'], { allowFail: true })
    } else {
      console.log(`## recovery: #${n} 摘锁失败（gh）——不发已释放评论，下轮 sweep 重试`)
    }
  }

  // §1.2 补关扫描：run 在开完 PR 后就退出，auto-merge 合并发生在 run 结束之后。
  // GITHUB_TOKEN 合并不触发 Closes #N 自动关闭，每次 run 开始时扫一遍兜底。
  // 只输出候选清单——AC 核对由 agent 完成（合并不等于验收通过）。
  // #1150：per-issue 的 timeline/predicate 读取链相互独立——mapPool 并发预取，写阶段（摘标签/
  // 回收分支/输出候选）仍串行。
  // #1235：join 反转（issue→PR 的逐个 timeline 查询改为 PR→issue 的一次增量拉取）——
  // 机级时间游标（gh-sync-cursor.jsonl，append-only max 单调）保证时间界零漏检，sweep 是唯一
  // 推进写者；配对纯函数 pairCloseCandidates（#350① 关闭关键字语义不变，多处关闭取 mergedAt 最新）。
  // 旧形态 1+N+M+K 次 gh 调用 → 2 次。
  // #1841：候选池纳入本轮 §1.1 刚释放的 issue——「PR 已合并 → 60min 后 §1.1 摘 in-progress」的
  // issue 旧实现从此失去补关资格（候选集只看 in-progress），永久 open 僵尸。
  let inProgress = []
  try {
    inProgress = ghJSON('issue', 'list', '--state', 'open', '--label', 'in-progress', '--limit', '100', '--json', 'number')
  } catch (err) {
    console.log(`## recovery: §1.2 in-progress 查询失败: ${err?.message ?? err}——仅按本轮释放集补关`)
  }
  const { prs: mergedPrs, saturated } = fetchMergedPrsSince(effectiveLogRoot, { advance: true, runId: process.env.RUN_ID })
  if (saturated) console.log('## recovery: merged-PR 增量分页超上限（周容量 >5000）——游标未推进，下轮重拉，请人工关注合并吞吐')
  const closePool = [...new Set([...inProgress.map((x) => x.number), ...releasedThisSweep])]
  const candidates = pairCloseCandidates(closePool, mergedPrs)
  const closeScans = candidates.map(({ issue: n, pr: prN }) => ({ n, prN }))
  for (const scan of closeScans) {
    const { n, prN } = scan
    // #918：交付 PR 已合并 = 认领生命周期终结，顺手摘锁类认领标签——关单由 agent 核对 AC 后执行，
    // 但标签不必等（漏摘的 holder 会被系列锁当幽灵，#909 实测整个系列死锁）。
    // keepInProgress：关单前窗口里 in-progress 必须保留，否则 issue 短暂回到可领取池会被别机抢领。
    stripClaimLabels(n, { keepInProgress: true })
    // #1139：PR 已合并 = head 分支冗余，顺手回收上一 run 残留的本地分支（run 可能已不在本机——
    // deleteRunBranch 对 missing 幂等；守卫拒绝保护 ref/检出中/非 run 命名）。远端分支删除归
    // finalize 终态路径，此处不碰（§1.2 只读 + 摘标签 + 回收本地 ref）。
    const head = String((mergedPrs.find((x) => x.number === prN) ?? {}).headRefName ?? '').trim()
    if (head) {
      const d = deleteRunBranch(head)
      if (d.ok && !d.skipped) console.log(`## recovery: merged-PR local branch deleted: ${head}`)
    }
    console.log(`close-candidate: issue #${n} merged-PR #${prN}`)
  }

  // §1.3+ 本机破坏性清扫段（§1.3/§1.4/§1.5/§1.6）——ARCH §4.4 闸门：
  // ① 8h 节流（.sweep-last mtime）：§1.1/§1.2 是 GitHub 仲裁层每 run 必跑；本机段高频重跑无增益且
  //    放大 Windows 文件锁下的误删窗口。② .sweep-lock 互斥（mkdir O_EXCL，>10min 视为持有者死亡可抢）：
  //    并行 run 的 sweep 不再同时进入破坏性段（S2）。③ git worktree list 失败整段 fail-closed
  //    （不变式 3 的物理前提失明即不动手）。gate 判定抽纯函数 sweepGateDecision 供单测。
  // wtScanRoot / repoParent 已在函数开头定义（§1.4 前置化）——闸门段复用同一作用域
  const SWEEP_LAST = join(effectiveLogRoot, '.sweep-last')
  const SWEEP_LOCK = join(effectiveLogRoot, '.sweep-lock')
  let lastSweepMs = null
  try { lastSweepMs = statSync(SWEEP_LAST).mtimeMs } catch { /* 首跑无文件 */ }
  let lockExists = false
  let lockAgeMs = 0
  try { lockAgeMs = Date.now() - statSync(SWEEP_LOCK).mtimeMs; lockExists = true } catch { /* 无锁 */ }
  const gate = sweepGateDecision({ lastMs: lastSweepMs, lockExists, lockAgeMs })
  const wtList = run('git', ['worktree', 'list', '--porcelain'], { allowFail: true, env: noGitEnv(), cwd: REPO_ROOT_HERE })
  if (!gate.run) {
    console.log(`## recovery: 本机清扫段（§1.3-§1.6）跳过——${gate.reason === 'locked' ? '他 run 持有 .sweep-lock' : '8h 节流窗内'}（ARCH §4.4）`)
  } else if (!wtList.ok) {
    console.log(`## recovery: 本机清扫段（§1.3-§1.6）跳过 — git worktree list failed (fail-closed, 不变式 3) [cwd=${process.cwd()}, err=${String(wtList.stderr || wtList.error || '').trim().slice(0, 200)}]`)
  } else {
    // 抢锁（陈锁已被 gate 判定为可抢，先清再占；mkdir 竞态失败 = 并行 sweep 抢先，本机让位）
    try { rmSync(SWEEP_LOCK, { recursive: true, force: true }); mkdirSync(SWEEP_LOCK) } catch {
      console.log('## recovery: .sweep-lock 抢占失败——并行 sweep 持有，本机清扫段跳过')
    }
    try {
      if (existsSync(SWEEP_LOCK)) {
        writeFileSync(join(SWEEP_LOCK, 'owner.json'), JSON.stringify({ pid: process.pid, hostname: hostname(), ts: Date.now() }))
      }
      // 注册表快照：§1.3 回收排除面 + §1.6 checkedOut 复用（一次查询两处消费）
      const registered = new Set(
        wtList.stdout.split('\n').filter((l) => l.startsWith('worktree '))
          .map((l) => resolve(l.slice('worktree '.length).trim()).replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase()),
      )
      const checkedOut = wtList.stdout.split('\n').filter((l) => l.startsWith('branch ')).map((l) => l.slice('branch '.length).trim())
      const entries = scanOrphanWorktreeDirs(repoParent).map((d) => d.name)
      // #464：陈目容错——快照后已消失的条目跳过（并发回收），其余按 mtime 分类回收
      const { stale, gone } = staleWorktrees(repoParent, entries, { deadlineMs: WT_ORPHAN_DEADLINE_MS })
      // #1136：IDD_WT_ROOT 自定义 worktree 根目录——命名结构一致，同款孤儿扫描
      const wtRoot = process.env.IDD_WT_ROOT
      if (wtRoot && wtRoot !== repoParent) {
        const extraEntries = scanOrphanWorktreeDirs(wtRoot).map((d) => d.name)
        const extra = staleWorktrees(wtRoot, extraEntries, { deadlineMs: WT_ORPHAN_DEADLINE_MS })
        for (const g of extra.gone) console.log(`## recovery: orphan worktree gone mid-sweep: ${g}`)
        for (const item of extra.stale) stale.push({ ...item, root: wtRoot })
      }
      for (const g of gone) console.log(`## recovery: orphan worktree gone mid-sweep: ${g}`)
      // #1141：回收前活跃性校验——目录 mtime 陈旧但内部仍有 2h 内写入的是活跃 run（目录 mtime
      // 不反映嵌套写入），跳过并留痕。.del-* 形态已显式标删，不查直接收。
      const deletable = []
      for (const item of stale) {
        const full = join(item.root ?? repoParent, item.name)
        // #1841（不变式 3）：注册中的 worktree 永远不动——红灯保留/pending 是 §3 状态表的合法形态，
        // 旧实现 §1.3 只看 mtime/写入活性不查注册表，2h 无写入的红灯保留 WT 会被强删
        if (registered.has(resolve(full).replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase())) {
          console.log(`## recovery: registered worktree skipped (in git worktree list): ${item.name}`)
          continue
        }
        // #1145：锁活性守卫——路径命中活锁（pid 存活 + 心跳新鲜）的是活跃 run，哪怕 mtime 超 2h 也不收
        // （#1120：停滞但存活的 run 无内部写入，#1141 的写活性校验覆盖不到，锁映射补上这一角）。
        const guard = /(\.del-\d+)+$/.test(item.name) ? null : findLiveGuard(wtScanRoot, full)
        if (guard) {
          console.log(`## recovery: active run worktree skipped: ${item.name} (age=${item.ageMin}min, run=${guard.runId})`)
          continue
        }
        if (!/(\.del-\d+)+$/.test(item.name) && worktreeActive(full, { deadlineMs: WT_ORPHAN_DEADLINE_MS })) {
          console.log(`## recovery: orphan worktree skipped — active run writing inside: ${item.name} (age=${item.ageMin}min)`)
          continue
        }
        deletable.push(item)
      }
      // #1120：预算可经 env 覆盖（毫秒）；非法值回落默认 10 分钟。逐条失败/超预算不中止 sweep。
      const budgetEnv = Number(process.env.IDD_SWEEP_WT_BUDGET_MS)
      const wtBudgetMs = Number.isFinite(budgetEnv) && budgetEnv > 0 ? budgetEnv : 600_000
      sweepOrphanWorktreeDirs(deletable, { base: repoParent, budgetMs: wtBudgetMs })
      // #1020：仓库根内 gov-* 孤儿补扫（治理 run 手工 worktree 残留，repoParent 扫描覆盖不到）
      sweepGovOrphans(REPO_ROOT_HERE)
      // §1.5 陈旧主检出快照清扫（#936）——cleanup 漏调时的兜底，与孤儿 worktree 同款 2h 预算
      sweepStaleSnapshots(wtScanRoot)
      // §1.5c 陈旧 run 级 dev 账本清扫（#1899）——master 账本硬护栏除外；过 findLiveGuard 校验
      const sweptLedgers = sweepStaleDevLedgers(wtScanRoot)
      if (sweptLedgers.length > 0) console.log(`## recovery: swept ${sweptLedgers.length} stale -dev.jsonl file(s)`)
      // §1.5b 陈旧 per-run env 文件清扫（#1139）——cleanup.mjs 已收本 run 的，这里兜底漏调场景
      const sweptEnv = sweepStaleEnvFiles(wtScanRoot)
      if (sweptEnv.length > 0) console.log(`## recovery: swept ${sweptEnv.length} stale per-run env file(s)`)
      // §1.6 孤儿 run 分支兜底清扫（#1139）——finalize 终态 / §1.2 close-candidate 之外的残留
      // （进程被 kill 于 finalize 之前、agent 会话中断等）。48h 宽限比 §1.3 对 worktree 目录的 2h
      // 更保守：该 run 的 issue 60min 后即释放回池、后续 run 重做，宽限期内 ref 仍可取证；
      // maxDeletes=25 分批渐进消化存量（实测单机 358 条，不一次冒进）。git 查询失败 fail-closed 跳过。
      const refList = run('git', ['for-each-ref', 'refs/heads', '--format=%(refname:short)%09%(committerdate:unix)'], { allowFail: true, env: noGitEnv(), cwd: REPO_ROOT_HERE })
      if (refList.ok) {
        const branches = refList.stdout.split('\n').filter(Boolean).map((l) => {
          const [name, unix] = l.split('\t')
          return { name, ts: Number(unix) * 1000 }
        }).filter((b) => Number.isFinite(b.ts))
        const staleBranches = staleRunBranches(branches, { checkedOut })
        let removed = 0
        for (const b of staleBranches) {
          // #31：删前校验「已推送或已合并」（lib.runBranchDeletable）——未推送且未合并的
          // 分支可能持有独有 commit，静默强删会丢提交；保留并点名，人工确认后自删。
          const safe = runBranchDeletable(b.name, { cwd: REPO_ROOT_HERE })
          if (!safe.deletable) {
            console.log(`## recovery: orphan run branch kept (${safe.reason}，人工确认后自删): ${b.name}`)
            continue
          }
          const d = deleteRunBranch(b.name, { cwd: REPO_ROOT_HERE })
          if (d.ok && !d.skipped) removed++
          else if (!d.ok) console.log(`## recovery: orphan run branch delete skipped: ${b.name}: ${d.reason}`)
        }
        if (removed > 0) console.log(`## recovery: deleted ${removed} orphan run branch(es) (>48h, guard-passed)`)
      } else {
        console.log('## recovery: orphan run branch scan skipped — git query failed (fail-closed)')
      }
      // §1.4 .del-* 收尸已前置到 sweep() 开头无条件执行（不受本闸门约束，见函数开头注释）
    } finally {
      // 闸门收尾：放锁 + 写节流水位（mtime 即水位；下一 run 8h 内见新鲜水位跳过本机段）
      try { rmSync(SWEEP_LOCK, { recursive: true, force: true }) } catch { /* 下轮陈锁回收 */ }
      try { writeFileSync(SWEEP_LAST, String(Date.now())) } catch { /* 下轮重跑本机段 */ }
    }
  }
}

// #1899：run 级 dev 账本陈旧清扫——LOG_ROOT 下 `<RUN_ID>-dev.jsonl` mtime > 2h 且对应 run 不活跃时删除。
// 严守契约：master 账本禁止触碰（测试断言 sweep 文件不得出现 master 字面）；清账前过 findLiveGuard 活锁校验，
// 防误删仍在执行的 run 留下的账本（已杀进程但活锁尚存——> 跳过，待下一轮 sweep 复查）。
export function sweepStaleDevLedgers(logRoot, { now = Date.now(), deadlineMs = 2 * 60 * 60 * 1000, statPath, listDir = readdirSync } = {}) {
  if (!logRoot) return []
  let names
  try { names = listDir(logRoot) } catch { return [] }
  // 仅匹配 <RUN_ID>-dev.jsonl——master 形态正则不命中（硬护栏见下 if）
  const RE = /^[A-Za-z0-9._-]+-dev\.jsonl$/
  const stat = statPath ?? ((p) => statSync(p).mtimeMs)
  const deleted = []
  for (const name of names) {
    // 硬护栏：master 账本绝对不扫（即便正则变了也不进）
    if (name.startsWith('master-')) continue
    if (!RE.test(name)) continue
    const full = join(logRoot, name)
    let age
    try { age = now - stat(full) } catch { continue }
    if (age < deadlineMs) continue
    // 找该 RUN_ID 的活锁——run-<id>.lock 或 heartbeat 等——若活则跳过
    const runId = name.replace(/-dev\.jsonl$/, '')
    try {
      const live = findLiveGuard(logRoot, runId)
      if (live.ok && live.reason !== 'stale-lock' && live.reason !== 'no-lock-dir') {
        console.log(`## recovery: skip stale -dev.jsonl (run active): ${name}`)
        continue
      }
    } catch { /* findLiveGuard 失败保守放过——下轮复查 */ }
    try { unlinkSync(full); deleted.push(name); console.log(`## recovery: stale -dev.jsonl deleted: ${name} (age=${Math.round(age/60000)}min)`) }
    catch (err) { console.log(`## recovery: stale -dev.jsonl delete failed: ${name}: ${err?.message ?? 'unknown'}`) }
  }
  return deleted
}


// argv[1] 必须 realpath 归一后再比：经软链（~/.agents/skills/idd）调用时 Node 把
// import.meta.url 解析到真实路径，字符串直接比对会失配导致 CLI 主流程被静默跳过。
function argvRealPath() { try { return realpathSync(process.argv[1]) } catch { return process.argv[1] } }
const isCli = process.argv[1] && import.meta.url === pathToFileURL(argvRealPath()).href
if (isCli) await sweep()
