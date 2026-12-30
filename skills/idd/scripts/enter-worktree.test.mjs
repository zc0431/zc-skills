// #1263 enter-worktree.mjs 纯函数与 CLI 失败路径护栏。
// 纪律背景：glob/字典序猜 worktree 路径曾误写并行 run 工作树 + 误删主检出已跟踪
// 文件（2026-09-12）——进出一律经本脚本，路径只认 per-run env 权威源。
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, describe, it } from 'node:test'
import {
  buildCd,
  isAssembledWorktree,
  isRegisteredWorktree,
  resolveMainRoot,
  shellQuote
} from './enter-worktree.mjs'

describe('resolveMainRoot：LOG_ROOT → 主检出根', () => {
  it('剥尾部 .agents/logs', () => {
    assert.equal(resolveMainRoot('/repo/.agents/logs'), '/repo')
    assert.equal(resolveMainRoot('/repo/.agents/logs/'), '/repo')
  })
  it('形态不符 → null（拒绝猜测）', () => {
    assert.equal(resolveMainRoot('/repo/somewhere'), null)
    assert.equal(resolveMainRoot(''), null)
    assert.equal(resolveMainRoot(undefined), null)
  })
})

describe('buildCd / shellQuote：eval 注入安全', () => {
  it('绝对路径输出可 eval 的 cd', () => {
    assert.equal(buildCd('/repo-run-x'), "cd '/repo-run-x'")
  })
  it('相对路径/空 → null（fail loud）', () => {
    assert.equal(buildCd('relative/path'), null)
    assert.equal(buildCd(''), null)
  })
  it("路径含单引号被安全转义", () => {
    assert.equal(shellQuote("/repo'x"), `'/repo'\\''x'`)
  })
})

describe('worktree 装配/注册校验', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'enter-wt-'))
  after(() => rmSync(root, { recursive: true, force: true }))
  it('isAssembledWorktree：.git 文件（worktree 形态）在位才算装配完好', () => {
    const wt = path.join(root, 'wt')
    mkdirSync(wt)
    assert.equal(isAssembledWorktree(wt), false, '无 .git = 未装配')
    writeFileSync(path.join(wt, '.git'), 'gitdir: /somewhere\n')
    assert.equal(isAssembledWorktree(wt), true)
    assert.equal(isAssembledWorktree('relative'), false)
  })
  it('isRegisteredWorktree：porcelain 首列精确匹配（resolve 归一）', () => {
    const porcelain = 'worktree /repo\nworktree /repo-run-20260912-abc\n\n'
    assert.equal(isRegisteredWorktree('/repo-run-20260912-abc', porcelain), true)
    assert.equal(isRegisteredWorktree('/elsewhere', porcelain), false)
    assert.equal(isRegisteredWorktree('/repo-run-20260912-abc', ''), false)
  })
})

describe('CLI 失败路径（缺 env / 缺参数 → 非零退出 + stderr 说明 + 无 stdout）', () => {
  const script = path.join(path.dirname(new URL(import.meta.url).pathname), 'enter-worktree.mjs')
  const run = (env) => {
    try {
      execFileSync('node', [script], { env: { ...env, PATH: process.env.PATH }, encoding: 'utf8' })
      return { code: 0, out: '', err: '' }
    } catch (e) {
      return { code: e.status, out: e.stdout ?? '', err: e.stderr ?? '' }
    }
  }
  it('缺 LOG_ROOT/RUN_ID → 拦截', () => {
    const r = run({})
    assert.equal(r.code, 1)
    assert.ok(r.err.length > 0)
    assert.equal(r.out, '')
  })
  it('enter 缺 WORKTREE_DIR → 拦截并说明形态', () => {
    const r = run({ LOG_ROOT: '/repo/.agents/logs', RUN_ID: 'jackzz-t-1-aaa001' })
    assert.equal(r.code, 1)
    assert.match(r.err, /WORKTREE_DIR/)
  })
})
