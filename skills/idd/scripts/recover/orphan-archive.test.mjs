// #1027 回归测试：红灯 ≠ 工作作废——verifyRedGuard 拒删语义 + archiveWorktreeDiff 存档语义。
// node:test 形态（与 lib.test.mjs 一致）。
import { describe, it, before, after } from 'node:test'
import { strict as assert } from 'node:assert'
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, rmSync, existsSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'

let root
before(() => { root = mkdtempSync(join(tmpdir(), 'idd-1027-')) })
after(() => { rmSync(root, { recursive: true, force: true }) })

function git(wt, ...args) {
  return execFileSync('git', args, { cwd: wt, encoding: 'utf8' })
}
function newRepo(name) {
  const wt = join(root, name)
  mkdirSync(wt, { recursive: true })
  git(wt, 'init', '-q')
  git(wt, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '--allow-empty', '-q', '-m', 'init')
  writeFileSync(join(wt, 'a.txt'), 'hello\n')
  git(wt, 'add', 'a.txt')
  git(wt, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'a')
  return wt
}

describe('verifyRedGuard（#1027 红灯拒删守卫）', () => {
  it('标记在位 → 拒删；force → 放行；无身份 → 放行', async () => {
    const { verifyRedGuard, markVerifyRed, clearVerifyRed } = await import('../core/lib.mjs')
    const logRoot = join(root, 'guard-log')
    const runId = 'dev-test-001-aaaaaa'
    assert.equal(verifyRedGuard(logRoot, runId).ok, true, '无标记放行')
    assert.equal(verifyRedGuard('', '').reason, 'no-identity', '无身份放行（退化为现状）')
    markVerifyRed(logRoot, runId, 'verify-loop red')
    assert.ok(existsSync(join(logRoot, `verify-red-${runId}`)), '标记文件落盘')
    const refused = verifyRedGuard(logRoot, runId)
    assert.equal(refused.ok, false)
    assert.equal(refused.reason, 'verify-red')
    assert.ok(refused.error.includes('IDD_CLEANUP_FORCE=1'), '拒删信息含覆盖指引')
    assert.equal(verifyRedGuard(logRoot, runId, { force: true }).reason, 'forced', 'force 显式放行')
    // 标记按 RUN_ID 隔离——别 run 不受影响
    assert.equal(verifyRedGuard(logRoot, 'dev-other-002-bbbbbb').ok, true, '按 RUN_ID 隔离不误伤并行 run')
    clearVerifyRed(logRoot, runId)
    assert.equal(verifyRedGuard(logRoot, runId).ok, true, '清除后放行（finalize 终态语义）')
  })
})

describe('archiveWorktreeDiff（#1027 回收前存档）', () => {
  it('干净树 / 无 .git / 无身份 → 不存档不报错', async () => {
    const { archiveWorktreeDiff } = await import('../core/lib.mjs')
    const wt = newRepo('clean')
    const logRoot = join(root, 'clean-log')
    assert.deepEqual(archiveWorktreeDiff(wt, logRoot, 'r1', { budgetBytes: 1024 }), { archived: false, reason: 'clean' })
    assert.deepEqual(archiveWorktreeDiff(join(root, 'nope'), logRoot, 'r1'), { archived: false, reason: 'gone' })
    // #47：no-identity 起带 error 人话指引（原空 error 让 cleanup 拒删信息无从下手）
    const noId = archiveWorktreeDiff('', '', '')
    assert.equal(noId.archived, false)
    assert.equal(noId.reason, 'no-identity')
    assert.match(noId.error, /dump-sh/)
  })

  it('已跟踪改动 → diff 进 patch；未跟踪文件 → 整拷贝', async () => {
    const { archiveWorktreeDiff } = await import('../core/lib.mjs')
    const wt = newRepo('dirty')
    writeFileSync(join(wt, 'a.txt'), 'changed\n')
    writeFileSync(join(wt, 'new.ts'), 'export {}\n')
    mkdirSync(join(wt, 'src'), { recursive: true })
    writeFileSync(join(wt, 'src', 'nested.ts'), 'x\n')
    const logRoot = join(root, 'dirty-log')
    const r = archiveWorktreeDiff(wt, logRoot, 'run-dirty', { budgetBytes: 10 * 1024 * 1024 })
    assert.equal(r.archived, true)
    const patch = readFileSync(r.patch, 'utf8')
    assert.ok(patch.includes('+changed'), 'patch 含已跟踪改动')
    assert.ok(patch.includes('- new.ts') || patch.includes('## - new.ts'), 'patch 清单含未跟踪文件')
    const unDir = join(logRoot, 'orphan-untracked-run-dirty')
    assert.ok(existsSync(join(unDir, 'new.ts')), '未跟踪文件整拷贝')
    assert.ok(existsSync(join(unDir, 'src', 'nested.ts')), '相对路径保留')
    assert.equal(readFileSync(join(unDir, 'new.ts'), 'utf8'), 'export {}\n')
  })

  it('二进制改动 → numstat 识别后整拷贝（#812 ONNX 形态）', async () => {
    const { archiveWorktreeDiff } = await import('../core/lib.mjs')
    const wt = newRepo('bin')
    git(wt, 'add', 'a.txt') // noop，保持形态清晰
    writeFileSync(join(wt, 'model.onnx'), Buffer.from([0x08, 0x00, 0x00, 0x00, 0xff]))
    git(wt, 'add', 'model.onnx')
    git(wt, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'model')
    writeFileSync(join(wt, 'model.onnx'), Buffer.from([0x08, 0x00, 0x00, 0x00, 0xfe])) // 修改已跟踪二进制
    const logRoot = join(root, 'bin-log')
    const r = archiveWorktreeDiff(wt, logRoot, 'run-bin', { budgetBytes: 10 * 1024 * 1024 })
    assert.equal(r.archived, true)
    assert.equal(r.binaries, 1, 'numstat - - 行识别为二进制')
    assert.ok(existsSync(join(logRoot, 'orphan-untracked-run-bin', 'model.onnx')), '二进制整拷贝')
    assert.equal(readFileSync(join(logRoot, 'orphan-untracked-run-bin', 'model.onnx')).at(-1), 0xfe, '内容一致')
  })

  it('大小预算：超预算文件跳过并记录，不撑爆宿主盘', async () => {
    const { archiveWorktreeDiff } = await import('../core/lib.mjs')
    const wt = newRepo('budget')
    writeFileSync(join(wt, 'big.bin'), Buffer.alloc(600))
    writeFileSync(join(wt, 'small.txt'), 'ok\n')
    const logRoot = join(root, 'budget-log')
    const r = archiveWorktreeDiff(wt, logRoot, 'run-budget', { budgetBytes: 100 })
    assert.equal(r.archived, true)
    assert.deepEqual(r.skipped, ['big.bin'], '超预算跳过')
    assert.ok(existsSync(join(logRoot, 'orphan-untracked-run-budget', 'small.txt')), '预算内文件保留')
  })

  it('空分支（无 commit）回退 git diff 不崩（claim 空分支形态）', async () => {
    const { archiveWorktreeDiff } = await import('../core/lib.mjs')
    const wt = join(root, 'orphan-empty-branch')
    mkdirSync(wt, { recursive: true })
    git(wt, 'init', '-q')
    writeFileSync(join(wt, 'wip.txt'), 'wip\n')
    git(wt, 'add', 'wip.txt')
    const logRoot = join(root, 'empty-branch-log')
    const r = archiveWorktreeDiff(wt, logRoot, 'run-empty-branch', { budgetBytes: 1024 * 1024 })
    assert.equal(r.archived, true, 'HEAD 无效时不抛、走回退路径')
    assert.ok(readFileSync(r.patch, 'utf8').includes('wip'))
  })
})

describe('sweepOrphanWorktreeDirs 回收前存档（#1027 最后一站）', () => {
  it('删除前对每个目录调用存档', async () => {
    const { sweepOrphanWorktreeDirs } = await import('./recovery-sweep.mjs')
    const base = join(root, 'sweep-base')
    mkdirSync(join(base, 'X-run-20260909-aaa'), { recursive: true })
    const archived = []
    const counts = sweepOrphanWorktreeDirs(
      [{ name: 'X-run-20260909-aaa', ageMin: 180, root: base }],
      {
        now: (() => { let t = 0; return () => (t += 1) })(),
        remove: () => ({ ok: true, mode: 'removed' }),
        archive: (wt) => { archived.push(wt) },
      },
    )
    assert.equal(counts.removed, 1)
    assert.deepEqual(archived, [join(base, 'X-run-20260909-aaa')], 'remove 前先存档')
  })
})
