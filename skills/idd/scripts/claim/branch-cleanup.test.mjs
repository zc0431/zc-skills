// #1139 回归：run 闭环清理——runBranchGuard 守卫纯函数 + deleteRunBranch 集成（fixture repo）
// + staleRunBranches 兜底排序/截断 + sweepStaleEnvFiles 陈旧 per-run env 文件清扫。
// 守卫不变量：误删面收窄到「claim 亲手建的 <type>/<date>-<slug>-<RUN_ID> 分支」——
// 保护 ref（main/master/develop/HEAD）、非 run 命名、被 worktree 检出的分支一律拒绝。
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, rmSync, existsSync, utimesSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { run } from '../core/lib.mjs'

const RUN_BRANCH = 'fix/2026-08-28-run-cleanup-jackzz-25988-9d2948-7f3aa8'
const GOV_BRANCH = 'chore/docs-2026-08-28-docs-x-jackzz-123-abcdef-123456'

describe('runBranchGuard 守卫（#1139）', () => {
  test('放行 claim 形态的 run 分支（认领 run + 治理 docs 分支）', async () => {
    const { runBranchGuard } = await import('../core/lib.mjs')
    for (const b of [RUN_BRANCH, GOV_BRANCH]) {
      const g = runBranchGuard(b)
      assert.equal(g.allowed, true, `${b} 应放行: ${g.reason}`)
    }
  })
  test('拒绝保护 ref 与非 run 命名', async () => {
    const { runBranchGuard } = await import('../core/lib.mjs')
    const rejected = [
      'main', 'master', 'develop', 'HEAD', '',
      'ai/2026-08-28-x-abcdef',            // ai/ 前缀本就被 claim 禁用
      'feature/foo',                        // 非法类型前缀
      'feat/foo',                           // 缺日期
      'feat/2026-08-28-x-abcde',            // 尾段 5hex 不足
      'feat/2026-08-28-x',                  // 缺 RUN_ID
    ]
    for (const b of rejected) {
      const g = runBranchGuard(b)
      assert.equal(g.allowed, false, `${b} 应拒绝`)
      assert.ok(g.reason.length > 0, `${b} 应给拒绝原因`)
    }
  })
  test('拒绝被 worktree 检出的分支', async () => {
    const { runBranchGuard } = await import('../core/lib.mjs')
    const g = runBranchGuard(RUN_BRANCH, { checkedOut: [RUN_BRANCH] })
    assert.equal(g.allowed, false)
    assert.match(g.reason, /checked out/)
  })
})

describe('deleteRunBranch 集成（fixture repo，#1139）', () => {
  const mkRepo = () => {
    const repo = mkdtempSync(join(tmpdir(), 'branch-cleanup-'))
    run('git', ['init', '-b', 'main'], { cwd: repo })
    run('git', ['config', 'user.email', 't@t'], { cwd: repo })
    run('git', ['config', 'user.name', 't'], { cwd: repo })
    writeFileSync(join(repo, 'f.txt'), 'x')
    run('git', ['add', '.'], { cwd: repo })
    run('git', ['commit', '-m', 'init', '--no-verify'], { cwd: repo })
    return repo
  }

  test('删除存在的 run 分支；不存在时幂等 missing', async () => {
    const { deleteRunBranch } = await import('../core/lib.mjs')
    const repo = mkRepo()
    try {
      run('git', ['branch', RUN_BRANCH], { cwd: repo })
      const r = deleteRunBranch(RUN_BRANCH, { cwd: repo })
      assert.equal(r.ok, true, `应删成功: ${r.reason}`)
      assert.equal(r.skipped, false)
      assert.equal(run('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${RUN_BRANCH}`], { cwd: repo, allowFail: true }).ok, false)
      const again = deleteRunBranch(RUN_BRANCH, { cwd: repo })
      assert.equal(again.ok, true, '重复删除应幂等 ok')
      assert.equal(again.skipped, true)
      assert.equal(again.reason, 'missing')
    } finally { rmSync(repo, { recursive: true, force: true }) }
  })

  test('检出中的分支拒删；保护 ref 与非 run 命名拒删', async () => {
    const { deleteRunBranch } = await import('../core/lib.mjs')
    const repo = mkRepo()
    try {
      run('git', ['checkout', '-b', RUN_BRANCH], { cwd: repo })
      const checked = deleteRunBranch(RUN_BRANCH, { cwd: repo })
      assert.equal(checked.ok, false)
      assert.equal(checked.skipped, true, '检出中应 skipped 而非尝试删除')
      const prot = deleteRunBranch('main', { cwd: repo })
      assert.equal(prot.ok, false)
      const odd = deleteRunBranch('not-a-run-branch', { cwd: repo })
      assert.equal(odd.ok, false)
      // 拒绝路径不产生副作用：分支仍在
      assert.equal(run('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${RUN_BRANCH}`], { cwd: repo, allowFail: true }).ok, true)
    } finally { rmSync(repo, { recursive: true, force: true }) }
  })
})

describe('staleRunBranches 纯函数（#1139 sweep 兜底）', () => {
  test('deadline 过滤 + 检出排除 + 最老优先 + maxDeletes 截断', async () => {
    const { staleRunBranches } = await import('../core/lib.mjs')
    const now = 1_800_000_000_000
    const h = 3_600_000
    const branches = [
      { name: 'fix/2026-08-25-old-jackzz-1-aaaaaa-bbbbbb', ts: now - 72 * h },
      { name: 'fix/2026-08-27-mid-jackzz-2-cccccc-dddddd', ts: now - 49 * h },
      { name: 'feat/2026-08-24-checked-jackzz-3-eeeeee-ffffff', ts: now - 96 * h },
      { name: 'feat/2026-08-28-fresh-jackzz-4-111111-222222', ts: now - 1 * h },
    ]
    const out = staleRunBranches(branches, {
      now, deadlineMs: 48 * h, checkedOut: ['feat/2026-08-24-checked-jackzz-3-eeeeee-ffffff'],
    })
    assert.deepEqual(out.map((b) => b.name), [
      'fix/2026-08-25-old-jackzz-1-aaaaaa-bbbbbb',
      'fix/2026-08-27-mid-jackzz-2-cccccc-dddddd',
    ], '应按最老优先且排除检出中/未过期')
    const capped = staleRunBranches(branches, {
      now, deadlineMs: 48 * h, checkedOut: ['feat/2026-08-24-checked-jackzz-3-eeeeee-ffffff'], maxDeletes: 1,
    })
    assert.equal(capped.length, 1)
    assert.equal(capped[0].name, 'fix/2026-08-25-old-jackzz-1-aaaaaa-bbbbbb', '截断保留最老')
  })
})

describe('sweepStaleEnvFiles 陈旧 per-run env 文件清扫（#1139/#1289 JSON 单源）', () => {
  const mkEnvDir = () => {
    const dir = mkdtempSync(join(tmpdir(), 'env-sweep-'))
    for (const f of [
      'idd-env-jackzz-1-aaaaaa-bbbbbb.json',
      'idd-env.json',                     // 共享指针——不过期
      'boot-jackzz-1.md',
      'main-checkout-jackzz-1.json',
    ]) writeFileSync(join(dir, f), 'x')
    const old = new Date('2026-01-01T00:00:00Z')
    for (const f of ['idd-env-jackzz-1-aaaaaa-bbbbbb.json', 'idd-env.json']) {
      utimesSync(join(dir, f), old, old)
    }
    return dir
  }

  test('只删过期的 per-run env 文件，共享指针与其它文件保留', async () => {
    const { sweepStaleEnvFiles } = await import('../core/lib.mjs')
    const dir = mkEnvDir()
    try {
      const deleted = sweepStaleEnvFiles(dir, { now: Date.parse('2026-01-01T03:00:00Z') })
      assert.deepEqual(deleted.sort(), [
        'idd-env-jackzz-1-aaaaaa-bbbbbb.json',
      ])
      assert.equal(existsSync(join(dir, 'idd-env.json')), true, '共享指针不过期')
      assert.equal(existsSync(join(dir, 'boot-jackzz-1.md')), true)
      assert.equal(existsSync(join(dir, 'idd-env-jackzz-1-aaaaaa-bbbbbb.json')), false)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  test('新鲜文件不删；目录不存在返回空', async () => {
    const { sweepStaleEnvFiles } = await import('../core/lib.mjs')
    const dir = mkEnvDir()
    try {
      const fresh = sweepStaleEnvFiles(dir, { now: Date.parse('2026-01-01T00:30:00Z') })
      assert.deepEqual(fresh, [])
      assert.equal(sweepStaleEnvFiles(join(dir, 'nonexistent')).length, 0)
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})
