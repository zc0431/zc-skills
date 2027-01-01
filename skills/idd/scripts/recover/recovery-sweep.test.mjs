// recovery-sweep.mjs 漏 loadEnvStateFile import 的回归测试（#539）
// 运行：node --test .agents/skills/idd/scripts/recover/recovery-sweep.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

// #582：必须用 fileURLToPath——`URL.pathname` 保留百分号编码，检出路径含空格时
// 会拿到 `...%20...` 而 ENOENT（与 lib.mjs 头部「路径用 node:path / fileURLToPath」的约定一致）。
const SCRIPT = fileURLToPath(new URL('./recovery-sweep.mjs', import.meta.url))

// 静态：源文件 lib.mjs import 必须带 loadEnvStateFile
test('#539 静态契约：lib.mjs import destructure 含 loadEnvStateFile', () => {
  const src = readFileSync(SCRIPT, 'utf8')
  // 找到 import ... from '../core/lib.mjs' 这行（可能跨多行 destructure，DOTALL）
  const m = /import\s*\{([^}]*)\}\s*from\s*['"]\.\.\/core\/lib\.mjs['"]/.exec(src)
  assert.ok(m, 'recovery-sweep.mjs 必须从 ../core/lib.mjs 导入')
  const imported = m[1].split(',').map((s) => s.trim()).filter(Boolean)
  assert.ok(
    imported.includes('loadEnvStateFile'),
    `recovery-sweep.mjs 漏 import loadEnvStateFile（#539）—— 当前 import 列表: ${imported.join(', ')}`
  )
})

// 行为：subprocess 调用 sweep() 时，LOG_ROOT 被设的情况下不应在 line 35 ReferenceError
test('#539 行为：sweep() 在 line 35 不抛 ReferenceError（loadEnvStateFile 不再 undefined）', () => {
  const tmpLogRoot = mkdtempSync(join(tmpdir(), 'recovery-sweep-test-'))
  // 放一个 per-run env 文件让 loadEnvStateFile 走加载路径（不存在则按 #471 返回 { ok: false }）
  const runId = 'sweep-test-r-1'
  writeFileSync(
    join(tmpLogRoot, `idd-env-${runId}.json`),
    JSON.stringify({ RUN_ID: runId, LOG_ROOT: tmpLogRoot }) + '\n'
  )
  try {
    const r = spawnSync(process.execPath, [SCRIPT], {
      env: { ...process.env, LOG_ROOT: tmpLogRoot, RUN_ID: runId, PATH: process.env.PATH },
      encoding: 'utf8',
      timeout: 5000,
    })
    const combined = (r.stdout || '') + (r.stderr || '')
    assert.equal(
      /ReferenceError[^\n]*loadEnvStateFile/.test(combined),
      false,
      `sweep() 不应抛 ReferenceError: loadEnvStateFile；\nstdout: ${r.stdout}\nstderr: ${r.stderr}`
    )
  } finally {
    rmSync(tmpLogRoot, { recursive: true, force: true })
  }
})

// #1325：caller 未 source per-run env 直接裸跑（LOG_ROOT 不在进程 env）时，sweep() 此前在
// fetchMergedPrsSince(LOG_ROOT) 收 undefined → cursorPath 裸 TypeError 崩溃。修复后按脚本
// 位置推导默认落点（effectiveLogRoot），绝不再出现 cursorPath 级 TypeError。
test('#1325 行为：LOG_ROOT 缺失时 sweep() 不再 cursorPath 裸 TypeError（推导默认落点）', () => {
  const cleanEnv = { ...process.env }
  delete cleanEnv.LOG_ROOT
  delete cleanEnv.RUN_ID
  const r = spawnSync(process.execPath, [SCRIPT], {
    env: cleanEnv,
    encoding: 'utf8',
    timeout: 5000,
  })
  const combined = (r.stdout || '') + (r.stderr || '')
  assert.equal(
    /TypeError[^\n]*(cursorPath|endsWith)/.test(combined),
    false,
    `LOG_ROOT 缺失时 sweep() 不应 cursorPath 裸 TypeError（#1325 应已推导 effectiveLogRoot）；\nstdout: ${r.stdout}\nstderr: ${r.stderr}`
  )
})

// #1325 静态契约：fetchMergedPrsSince 调用点必须走 effectiveLogRoot（env 缺失兜底），
// 不允许直接传 lib.mjs 导入期捕获的 LOG_ROOT（import 时 process.env.LOG_ROOT 可能未设）。
test('#1325 静态契约：fetchMergedPrsSince 调用走 effectiveLogRoot 而非裸 LOG_ROOT', () => {
  const src = readFileSync(SCRIPT, 'utf8')
  assert.ok(
    !/fetchMergedPrsSince\(\s*LOG_ROOT\b/.test(src),
    'recovery-sweep.mjs 不得直接传 import 期捕获的 LOG_ROOT 给 fetchMergedPrsSince（#1325）——应传 sweep() 入口解析的 effectiveLogRoot'
  )
  assert.ok(
    /const effectiveLogRoot = LOG_ROOT \?\? join\(REPO_ROOT_HERE, '\.agents', 'logs'\)/.test(src),
    'recovery-sweep.mjs 应在 sweep() 入口解析 effectiveLogRoot（LOG_ROOT ?? 脚本位置推导，#1325）'
  )
})

// #936：§1.5 陈旧主检出快照清扫——cleanup 未被调用时 main-checkout-*.json 泄漏，
// recovery-sweep 兜底清扫 mtime > 2h 的快照；repoRoot 仍有效时先补漂移 diff 落 boot log 再删。
import { sweepStaleSnapshots } from './recovery-sweep.mjs'

test('#936 sweepStaleSnapshots：删过期快照、留新鲜快照、repoRoot 有效时补漂移 diff', () => {
  const dir = mkdtempSync(join(tmpdir(), 'snapshot-sweep-test-'))
  const now = Date.now()
  const oldName = 'main-checkout-run-old-1.json'
  const freshName = 'main-checkout-run-new-1.json'
  writeFileSync(join(dir, oldName), JSON.stringify({ repoRoot: dir, branch: 'main', head: 'a'.repeat(40), porcelain: '' }))
  writeFileSync(join(dir, freshName), JSON.stringify({ repoRoot: dir, branch: 'main', head: 'b'.repeat(40), porcelain: '' }))
  // 注入 statPath：旧文件 3h 前，新文件刚刚——不依赖真实 mtime
  const mtimes = { [join(dir, oldName)]: now - 3 * 60 * 60 * 1000, [join(dir, freshName)]: now }
  const logs = []
  const origLog = console.log
  console.log = (...a) => logs.push(a.join(' '))
  let deleted
  try {
    deleted = sweepStaleSnapshots(dir, {
      now,
      statPath: (p) => mtimes[p],
      diffState: () => ['branch: main → dev'],
    })
  } finally {
    console.log = origLog
  }
  assert.deepEqual(deleted, [oldName], '只删过期快照')
  assert.ok(!rmSyncExists(join(dir, oldName)), '过期快照已被删除')
  assert.ok(rmSyncExists(join(dir, freshName)), '新鲜快照保留')
  assert.ok(logs.some((l) => l.includes('branch: main → dev')), `漂移 diff 落日志: ${logs.join('\n')}`)
  assert.ok(logs.some((l) => l.includes(oldName) && l.includes('deleted')), `删除留痕: ${logs.join('\n')}`)
  rmSync(dir, { recursive: true, force: true })
})

function rmSyncExists(p) {
  try { readFileSync(p); return true } catch { return false }
}

test('#936 sweepStaleSnapshots：无过期快照时返回空且不动文件', () => {
  const dir = mkdtempSync(join(tmpdir(), 'snapshot-sweep-test-'))
  const name = 'main-checkout-run-x.json'
  writeFileSync(join(dir, name), JSON.stringify({ repoRoot: dir }))
  try {
    const deleted = sweepStaleSnapshots(dir, {
      now: Date.now(),
      statPath: () => Date.now(),
    })
    assert.deepEqual(deleted, [])
    assert.ok(rmSyncExists(join(dir, name)))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// #1020：§1.3 补扫仓库根内 gov-* 孤儿目录——治理 run 的 worktree 曾被手工建在仓库根内
// （gov-<agent>-<runid>），原 §1.3 只扫 <REPO_ROOT>/../<prefix>-run-*，此类残留永久漏扫。
// 回收条件与 run-* 同规：mtime > 2h 且未注册进 git worktree list。
import { sweepGovOrphans } from './recovery-sweep.mjs'
import { mkdirSync, utimesSync, existsSync } from 'node:fs'

const HOUR_MS = 60 * 60 * 1000

test('#1020 sweepGovOrphans：老且未注册的 gov-* 被删，新鲜/已注册/非 gov 命名结构不动', () => {
  const root = mkdtempSync(join(tmpdir(), 'gov-sweep-'))
  const oldOrphan = join(root, 'gov-jackzz-42564-21b82a-6d778b')
  const freshGov = join(root, 'gov-agenty-def456-2b3c4d')
  const registeredGov = join(root, 'gov-agentz-789012-3c4d5e')
  const govNotes = join(root, 'gov-notes') // 非工作树命名结构，永不动
  for (const p of [oldOrphan, freshGov, registeredGov, govNotes]) mkdirSync(p)
  const oldMs = Date.now() - 3 * HOUR_MS
  utimesSync(govNotes, oldMs / 1000, oldMs / 1000)
  const deleted = sweepGovOrphans(root, {
    now: Date.now(),
    // oldOrphan + registeredGov + govNotes 均按 3h 前；freshGov 按现在
    statPath: (p) => (p === freshGov ? Date.now() : oldMs),
    worktreeList: [registeredGov],
  })
  assert.deepEqual(deleted, ['gov-jackzz-42564-21b82a-6d778b'])
  assert.equal(existsSync(oldOrphan), false)
  assert.ok(existsSync(freshGov), '新鲜 gov-* 不得删除')
  assert.ok(existsSync(registeredGov), '已注册（活跃 worktree）的 gov-* 不得删除')
  assert.ok(existsSync(govNotes), '非 gov-<…> 命名结构的目录不得删除')
})

test('#1020 sweepGovOrphans：git worktree list 查询失败时 fail-closed 跳过', () => {
  const root = mkdtempSync(join(tmpdir(), 'gov-sweep-'))
  const orphan = join(root, 'gov-a-1b2c3d')
  mkdirSync(orphan)
  const oldMs = Date.now() - 4 * HOUR_MS
  utimesSync(orphan, oldMs / 1000, oldMs / 1000)
  const deleted = sweepGovOrphans(root, { now: Date.now(), statPath: () => oldMs, gitFailed: true })
  assert.deepEqual(deleted, [])
  assert.ok(existsSync(orphan), 'git 查询失败不得删除任何目录')
})

// #1120：§1.3 孤儿 worktree 删除加单次预算 + 结果汇总——极端积压（如 90 个并行 run 残留）
// 时串行删除小时级阻塞 sweep；单目录失败/超预算只跳过并计数，不中止整个 §1.3。
import { sweepOrphanWorktreeDirs } from './recovery-sweep.mjs'

test('#1120 sweepOrphanWorktreeDirs：逐条删除并汇总 removed/marked/deleted 计数', () => {
  const calls = []
  const remove = (base, name) => {
    calls.push(name)
    if (name.includes('del')) return { ok: true, mode: 'deleted' }
    if (name.includes('mark')) return { ok: true, mode: 'marked' }
    return { ok: true, mode: 'removed' }
  }
  const stale = [
    { name: 'repo-run-20260828-aaaaaa', ageMin: 130 },
    { name: 'repo-run-20260828-bbbbbb.del-123', ageMin: 140 },
    { name: 'repo-run-20260828-markeee', ageMin: 150, root: '/other/root' },
    { name: 'repo-run-20260828-dddddd', ageMin: 160 },
  ]
  const counts = sweepOrphanWorktreeDirs(stale, { remove, budgetMs: 10_000, now: () => 0 })
  assert.equal(calls.length, 4)
  assert.deepEqual(counts, { removed: 2, marked: 1, deleted: 1, failed: 0, deferred: 0, failedEacces: 0 })
})

test('#1120 sweepOrphanWorktreeDirs：单目录失败只跳过计数，不中止后续删除', () => {
  const calls = []
  const remove = (base, name) => {
    calls.push(name)
    if (name === 'repo-run-20260828-baddddd') return { ok: false, error: new Error('EPERM') }
    return { ok: true, mode: 'removed' }
  }
  const stale = [
    { name: 'repo-run-20260828-baddddd', ageMin: 130 },
    { name: 'repo-run-20260828-goodeee', ageMin: 140 },
  ]
  const counts = sweepOrphanWorktreeDirs(stale, { remove, budgetMs: 10_000, now: () => 0 })
  assert.equal(calls.length, 2, '失败后仍继续删下一个')
  assert.equal(counts.failed, 1)
  assert.equal(counts.removed, 1)
})

test('#1120 sweepOrphanWorktreeDirs：超时间预算即停，剩余计 deferred', () => {
  let ticks = 0
  const remove = () => { ticks++; return { ok: true, mode: 'removed' } }
  const now = () => ticks * 1000 // 每删一个时间走 1s
  const stale = Array.from({ length: 5 }, (_, i) => ({ name: `repo-run-20260828-fff00${i}`, ageMin: 120 + i }))
  const counts = sweepOrphanWorktreeDirs(stale, { remove, budgetMs: 2_000, now })
  assert.equal(counts.removed, 2, '预算 2s 内只删 2 个')
  assert.equal(counts.deferred, 3, '剩余留给下轮 sweep')
})

test('#1120 sweepOrphanWorktreeDirs：remove 缺省接 removeWorktree（base+name 拼路径）', () => {
  // 不真删——只验证缺省 remove 的传参形态：对不存在路径应返回 ok:false 而非抛错
  const counts = sweepOrphanWorktreeDirs(
    [{ name: 'no-such-run-20260828-abcdef', ageMin: 999 }],
    { budgetMs: 1000, base: join(tmpdir(), 'no-such-parent-for-1120') }
  )
  assert.equal(counts.failed, 1)
})

// #1141：§1.3 回收前活跃性校验——目录 mtime 只反映直接子项增删，长 run 在嵌套目录持续写入
// 时目录 mtime 可远超 2h，按 mtime 回收会误删活跃 run（#1104 实证未提交改动丢失）。
import { worktreeActive } from './recovery-sweep.mjs'

test('#1141 worktreeActive：嵌套目录有 2h 内写入即活跃（目录 mtime 陈旧也跳过回收）', () => {
  const root = mkdtempSync(join(tmpdir(), 'wt-active-test-'))
  const old = Date.now() - 3 * 60 * 60 * 1000
  mkdirSync(join(root, 'apps', 'web', 'src', 'deep'), { recursive: true })
  writeFileSync(join(root, 'old.txt'), 'x')
  writeFileSync(join(root, 'apps', 'web', 'src', 'deep', 'New.vue'), 'x')
  utimesSync(root, old / 1000, old / 1000)
  utimesSync(join(root, 'old.txt'), old / 1000, old / 1000)
  utimesSync(join(root, 'apps'), old / 1000, old / 1000)
  utimesSync(join(root, 'apps', 'web'), old / 1000, old / 1000)
  utimesSync(join(root, 'apps', 'web', 'src'), old / 1000, old / 1000)
  utimesSync(join(root, 'apps', 'web', 'src', 'deep'), old / 1000, old / 1000)
  assert.equal(worktreeActive(root, { deadlineMs: 2 * 60 * 60 * 1000 }), true, '深层新写入应判活跃')
  utimesSync(join(root, 'apps', 'web', 'src', 'deep', 'New.vue'), old / 1000, old / 1000)
  assert.equal(worktreeActive(root, { deadlineMs: 2 * 60 * 60 * 1000 }), false, '全部陈旧应判不活跃')
})

test('#1141 worktreeActive：node_modules 剪枝不拖慢扫描；.git 指针文件计入', () => {
  const root = mkdtempSync(join(tmpdir(), 'wt-active-test2-'))
  const old = Date.now() - 3 * 60 * 60 * 1000
  mkdirSync(join(root, 'node_modules', 'some-pkg'), { recursive: true })
  writeFileSync(join(root, 'node_modules', 'some-pkg', 'fresh.js'), 'x')
  writeFileSync(join(root, '.git'), 'gitdir: somewhere')
  utimesSync(join(root, '.git'), old / 1000, old / 1000)
  assert.equal(worktreeActive(root, { deadlineMs: 2 * 60 * 60 * 1000 }), false, 'node_modules 内新文件不算活跃')
})

test('#1141 worktreeActive：目录不存在/不可读按不活跃处理（可被回收）', () => {
  assert.equal(worktreeActive(join(tmpdir(), 'no-such-wt-1141'), { deadlineMs: 1000 }), false)
})

// #1145 回归：§1.3 回收前必须经 findLiveGuard 活跃锁守卫——路径命中活锁的 worktree 跳过回收。
test('#1145 静态契约：sweep import 并使用 findLiveGuard 回收守卫', () => {
  const src = readFileSync(SCRIPT, 'utf8')
  const m = /import\s*\{([^}]*)\}\s*from\s*['"]\.\.\/core\/lib\.mjs['"]/.exec(src)
  assert.ok(m, 'recovery-sweep.mjs 必须从 ../core/lib.mjs 导入')
  const imported = m[1].split(',').map((s) => s.trim()).filter(Boolean)
  assert.ok(imported.includes('findLiveGuard'), 'sweep 必须导入 findLiveGuard（#1145）')
  assert.match(src, /findLiveGuard\(/, '§1.3 回收前必须调用 findLiveGuard 判定活跃 run')
  assert.match(src, /active run worktree skipped/, '跳过时必须记可观测日志')
})

// ---- #1841：§1.1 陈锁判定「当前标签 ∩ 历史事件取每标签最新事件」----
test('#1841 staleClaims：已摘除标签的历史事件不复活（#1733 僵尸循环根因）', async () => {
  const { staleClaims } = await import('./recovery-sweep.mjs')
  const events = [
    { name: 'ai-claimed-by-wenen-69720-cf6184', at: '2026-09-04T09:41:33Z' },
  ]
  // 标签已被摘（正常 release 后）——历史事件不得再判为陈锁
  assert.deepEqual(staleClaims(['enhancement', 'ai-claimed'], events, '2026-09-04T11:00:00Z'), [])
  // 标签仍在且最新事件超期 → 陈锁
  assert.equal(staleClaims(['ai-claimed-by-wenen-69720-cf6184'], events, '2026-09-04T11:00:00Z').length, 1)
})

test('#1841 staleClaims：同名标签取最新事件——60min 内重认领不被旧事件误杀', async () => {
  const { staleClaims } = await import('./recovery-sweep.mjs')
  const events = [
    { name: 'ai-claimed-by-a', at: '2026-09-04T09:00:00Z' },
    { name: 'ai-claimed-by-a', at: '2026-09-04T10:30:00Z' },
  ]
  // 截止线 10:00：旧事件过期但最新事件（10:30）新鲜 → 不释放
  assert.deepEqual(staleClaims(['ai-claimed-by-a'], events, '2026-09-04T10:00:00Z'), [])
  // 最新事件也过期 → 释放
  assert.equal(staleClaims(['ai-claimed-by-a'], events, '2026-09-04T11:00:00Z').length, 1)
})

// ---- #1841：§1.3+ 本机破坏性段闸门（8h 节流 + .sweep-lock）----
test('#1841 sweepGateDecision：新鲜 lock 互斥 / 节流 / 陈锁可抢 / 放行', async () => {
  const { sweepGateDecision } = await import('./recovery-sweep.mjs')
  const now = 1_000_000_000_000
  // 他 run 新鲜持锁 → 跳过
  assert.deepEqual(sweepGateDecision({ lastMs: null, lockExists: true, lockAgeMs: 60_000, now }), { run: false, reason: 'locked' })
  // 8h 节流窗内 → 跳过
  assert.deepEqual(sweepGateDecision({ lastMs: now - 3600_000, lockExists: false, lockAgeMs: 0, now }), { run: false, reason: 'throttled' })
  // 陈锁（≥10min）可抢
  assert.equal(sweepGateDecision({ lastMs: null, lockExists: true, lockAgeMs: 11 * 60_000, now }).run, true)
  assert.equal(sweepGateDecision({ lastMs: null, lockExists: true, lockAgeMs: 11 * 60_000, now }).reason, 'stale-lock-steal')
  // 无锁无水位 → 放行
  assert.deepEqual(sweepGateDecision({ lastMs: null, lockExists: false, lockAgeMs: 0, now }), { run: true, reason: 'open' })
})

// ---- #31：陈旧 run 分支删前校验「已推送或已合并」----
import { runBranchDeletable } from '../core/lib.mjs'

test('#31 行为：未推送且未合并 → 不可删；已推送 → 可删；已合并 → 可删', () => {
  const repo = mkdtempSync(join(tmpdir(), 'rb-del-'))
  const bare = mkdtempSync(join(tmpdir(), 'rb-del-remote-'))
  const g = (args, extraEnv = {}) => spawnSync('git', args, { cwd: repo, encoding: 'utf8', env: { ...process.env, ...extraEnv } })
  const OLD = '2026-01-02T00:00:00'
  const A = 'feat/2026-01-03-a-jackzz-11-abc123' // 未推送未合并 → 不可删
  const B = 'feat/2026-01-03-b-jackzz-11-def456' // 已推送 → 可删
  const C = 'feat/2026-01-03-c-jackzz-11-789abc' // 分支自身未推送但已合入 origin/main → 可删
  try {
    spawnSync('git', ['init', '--bare', bare], { encoding: 'utf8' })
    g(['init', '-b', 'main'])
    g(['config', 'user.email', 't@t.test'])
    g(['config', 'user.name', 't'])
    g(['remote', 'add', 'origin', bare])
    writeFileSync(join(repo, 'a.txt'), 'a\n')
    g(['add', '.'])
    g(['commit', '-m', 'init', '--no-verify'], { GIT_COMMITTER_DATE: OLD, GIT_AUTHOR_DATE: OLD })
    assert.equal(g(['push', 'origin', 'main']).status, 0, 'fixture: push main')
    g(['switch', '-c', A])
    writeFileSync(join(repo, 'b.txt'), 'b\n')
    g(['add', '.'])
    g(['commit', '-m', 'A', '--no-verify'], { GIT_COMMITTER_DATE: OLD, GIT_AUTHOR_DATE: OLD })
    g(['switch', 'main'])
    g(['switch', '-c', B])
    writeFileSync(join(repo, 'c.txt'), 'c\n')
    g(['add', '.'])
    g(['commit', '-m', 'B', '--no-verify'], { GIT_COMMITTER_DATE: OLD, GIT_AUTHOR_DATE: OLD })
    assert.equal(g(['push', 'origin', 'HEAD']).status, 0, 'fixture: push B')
    g(['switch', 'main'])
    g(['switch', '-c', C])
    writeFileSync(join(repo, 'd.txt'), 'd\n')
    g(['add', '.'])
    g(['commit', '-m', 'C', '--no-verify'], { GIT_COMMITTER_DATE: OLD, GIT_AUTHOR_DATE: OLD })
    g(['switch', 'main'])
    g(['merge', '--ff-only', C])
    assert.equal(g(['push', 'origin', 'main']).status, 0, 'fixture: push merged main')
    assert.equal(runBranchDeletable(A, { cwd: repo }).deletable, false, 'A 未推送未合并必须不可删（#31）')
    assert.equal(runBranchDeletable(B, { cwd: repo }).deletable, true, 'B 已推送可删（#31）')
    assert.equal(runBranchDeletable(C, { cwd: repo }).deletable, true, 'C 已合并可删（#31）')
  } finally {
    rmSync(repo, { recursive: true, force: true })
    rmSync(bare, { recursive: true, force: true })
  }
})

test('#31 静态契约：recovery-sweep §1.6 删除前必须过 runBranchDeletable，不可删保留并点名', () => {
  const src = readFileSync(SCRIPT, 'utf8')
  const i = src.indexOf('runBranchDeletable(b.name')
  assert.ok(i > -1, '§1.6 必须调用 runBranchDeletable（#31）')
  assert.ok(src.indexOf('continue', i) > i, '不可删分支必须 continue 保留')
  assert.ok(src.indexOf('kept', i) > i, '保留必须点名（kept 日志行）')
})

// #58：sweepOrphanWorktreeDirs 的 EACCES 分类计数——root 属主 venv 曾致 failed=16 全静默
// （单机实测 14G/9 天积压）。summary 须拆 failed_eacces 让人一眼看出是权限问题。

// #58：sweepOrphanWorktreeDirs 的 EACCES 分类计数——root 属主 venv 曾致 failed=16 全静默
// （单机实测 14G/9 天积压）。summary 须拆 failed_eacces 让人一眼看出是权限问题。
test('#58 sweepOrphanWorktreeDirs：EACCES/EPERM 计入 failedEacces，其他失败不计', () => {
  const remove = (base, name) => {
    if (name.includes('eacces')) return { ok: false, error: Object.assign(new Error('EACCES, Permission denied'), { code: 'EACCES' }) }
    if (name.includes('eperm')) return { ok: false, error: Object.assign(new Error('EPERM'), { code: 'EPERM' }) }
    if (name.includes('enoent')) return { ok: false, error: Object.assign(new Error('ENOENT'), { code: 'ENOENT' }) }
    return { ok: true, mode: 'removed' }
  }
  const stale = [
    { name: 'repo-run-20260828-eacces', ageMin: 130 },
    { name: 'repo-run-20260828-eperm', ageMin: 131 },
    { name: 'repo-run-20260828-enoent', ageMin: 132 },
    { name: 'repo-run-20260828-goodxx', ageMin: 133 },
  ]
  const counts = sweepOrphanWorktreeDirs(stale, { remove, budgetMs: 10_000, now: () => 0 })
  assert.equal(counts.removed, 1)
  assert.equal(counts.failed, 3, 'total failures unchanged (backward compat)')
  assert.equal(counts.failedEacces, 2, 'EACCES + EPERM counted as permission failures')
})
