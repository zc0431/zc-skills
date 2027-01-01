// #58：runBranchDeletable 在 shallow clone 仓库上的历史断裂判据。
// 病灶：.git/shallow 边界 2026-09-26，103 个本地分支根提交早于边界且与 origin/main 无共同祖先，
// merge-base --is-ancestor 恒 false → 一律判 "not pushed & not merged" → 保留理由误导
// （真实原因是浅克隆历史断裂，不是「独有提交」）。
import { describe, it } from 'node:test'
import { strict as assert } from 'node:assert'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

describe('runBranchDeletable shallow 历史断裂（#58 修复）', () => {
  it('orphan 分支（根提交不在 shallow 边界内）→ shallow-history-unknown', async () => {
    const { runBranchDeletable, run } = await import('./lib.mjs')
    const dir = mkdtempSync(join(tmpdir(), 'shallow-test-'))
    try {
      const env = { ...process.env, GIT_EDITOR: 'true' }
      const sh = (args) => run('git', args, { cwd: dir, env })
      sh(['init', '-q', '--bare', 'upstream.git'])
      sh(['-C', 'upstream.git', 'symbolic-ref', 'HEAD', 'refs/heads/main']) // bare 默认 master，显式设 main
      sh(['init', '-q', 'work'])
      const wt = join(dir, 'work')
      sh(['-C', wt, 'config', 'user.email', 't@t'])
      sh(['-C', wt, 'config', 'user.name', 't'])
      // 3 commits on main
      writeFileSync(join(wt, 'a.txt'), '1')
      sh(['-C', wt, 'add', '.'])
      sh(['-C', wt, 'commit', '-qm', 'c1'])
      writeFileSync(join(wt, 'a.txt'), '2')
      sh(['-C', wt, 'commit', '-aqm', 'c2'])
      writeFileSync(join(wt, 'a.txt'), '3')
      sh(['-C', wt, 'commit', '-aqm', 'c3'])
      sh(['-C', wt, 'branch', '-M', 'main'])
      sh(['-C', wt, 'remote', 'add', 'origin', join(dir, 'upstream.git')])
      sh(['-C', wt, 'push', '-q', 'origin', 'main'])
      // shallow clone（depth=1）——本地历史只有一个 commit。必须用 file:// URL：
      // 本地路径克隆会忽略 --depth（git 硬链接优化），浅边界不生效。
      sh(['clone', '-q', '--depth', '1', 'file://' + join(dir, 'upstream.git'), 'shallow'])
      const sd = join(dir, 'shallow')
      sh(['-C', sd, 'config', 'user.email', 't@t'])
      sh(['-C', sd, 'config', 'user.name', 't'])
      // 在 shallow clone 里造一个 orphan 分支（根提交不在 shallow 边界内）
      sh(['-C', sd, 'checkout', '-q', '--orphan', 'feat/2026-09-17-orphan-test-abc123'])
      // --orphan 后 index 已清空、工作区文件仍在但未跟踪——直接 add 全部即可
      writeFileSync(join(sd, 'orphan.txt'), 'x')
      sh(['-C', sd, 'add', '-A'])
      sh(['-C', sd, 'commit', '-qm', 'orphan work'])
      // origin 未 push 过该分支（fixture 的 origin 是本地 bare 仓，无该 ref）
      const r = runBranchDeletable('feat/2026-09-17-orphan-test-abc123', { cwd: sd })
      assert.equal(r.deletable, false, 'shallow 断裂分支不可自动删')
      assert.match(r.reason, /^shallow-history-unknown/, `须识别 shallow 断裂，实际: ${r.reason}`)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('非 shallow 仓的正常分支判据不变：pushed / merged / not pushed & not merged', async () => {
    const { runBranchDeletable, run } = await import('./lib.mjs')
    const dir = mkdtempSync(join(tmpdir(), 'nonshallow-test-'))
    try {
      const env = { ...process.env, GIT_EDITOR: 'true' }
      const sh = (args) => run('git', args, { cwd: dir, env })
      sh(['init', '-q', '--bare', 'upstream.git'])
      sh(['-C', 'upstream.git', 'symbolic-ref', 'HEAD', 'refs/heads/main'])
      sh(['init', '-q', 'work'])
      const wt = join(dir, 'work')
      sh(['-C', wt, 'config', 'user.email', 't@t'])
      sh(['-C', wt, 'config', 'user.name', 't'])
      writeFileSync(join(wt, 'a.txt'), '1')
      sh(['-C', wt, 'add', '.'])
      sh(['-C', wt, 'commit', '-qm', 'c1'])
      sh(['-C', wt, 'branch', '-M', 'main'])
      sh(['-C', wt, 'remote', 'add', 'origin', join(dir, 'upstream.git')])
      sh(['-C', wt, 'push', '-q', 'origin', 'main'])
      // 已推送分支
      sh(['-C', wt, 'checkout', '-qb', 'feat/pushed-branch-abc123'])
      writeFileSync(join(wt, 'b.txt'), '1')
      sh(['-C', wt, 'add', '.'])
      sh(['-C', wt, 'commit', '-qm', 'pushed work'])
      sh(['-C', wt, 'push', '-q', 'origin', 'feat/pushed-branch-abc123'])
      const rPushed = runBranchDeletable('feat/pushed-branch-abc123', { cwd: wt })
      assert.equal(rPushed.deletable, true)
      assert.equal(rPushed.reason, 'pushed')
      // 已合并分支（未推送，但已并入 main）
      sh(['-C', wt, 'checkout', '-q', 'main'])
      sh(['-C', wt, 'merge', '-q', '--no-ff', 'feat/pushed-branch-abc123', '-m', 'merge'])
      sh(['-C', wt, 'push', '-q', 'origin', 'main'])
      sh(['-C', wt, 'checkout', '-qb', 'feat/merged-branch-abc123'])
      writeFileSync(join(wt, 'c.txt'), '1')
      sh(['-C', wt, 'add', '.'])
      sh(['-C', wt, 'commit', '-qm', 'merged work'])
      sh(['-C', wt, 'checkout', '-q', 'main'])
      sh(['-C', wt, 'merge', '-q', '--no-ff', 'feat/merged-branch-abc123', '-m', 'merge2'])
      sh(['-C', wt, 'push', '-q', 'origin', 'main']) // 不推则 origin/main 陈旧，is-ancestor 判不出 merged
      const rMerged = runBranchDeletable('feat/merged-branch-abc123', { cwd: wt })
      assert.equal(rMerged.deletable, true)
      assert.equal(rMerged.reason, 'merged')
      // 未推送未合并分支
      sh(['-C', wt, 'checkout', '-qb', 'feat/orphan-branch-abc123'])
      writeFileSync(join(wt, 'd.txt'), '1')
      sh(['-C', wt, 'add', '.'])
      sh(['-C', wt, 'commit', '-qm', 'unique work'])
      const rOrphan = runBranchDeletable('feat/orphan-branch-abc123', { cwd: wt })
      assert.equal(rOrphan.deletable, false)
      assert.equal(rOrphan.reason, 'not pushed & not merged — 独有提交有丢失风险')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
