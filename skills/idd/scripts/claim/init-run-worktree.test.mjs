// #66/L11 回归：shouldCreateWorktree——脏树/非 main 分支兜底（原语义）+ --worktree
// 标志强制（治理 run 干净树上也要机制化 worktree，GOVERNANCE.md §5）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { shouldCreateWorktree } from './init-run.mjs'

test('shouldCreateWorktree: 脏树 → true（原兜底语义）', () => {
  assert.equal(shouldCreateWorktree({ dirty: true, branch: 'main', forceWorktree: false }), true)
})

test('shouldCreateWorktree: 非 main 分支 → true（原兜底语义）', () => {
  assert.equal(shouldCreateWorktree({ dirty: false, branch: 'feat/x', forceWorktree: false }), true)
})

test('shouldCreateWorktree: 干净 main 无标志 → false（认领 run 由 claim 自建 WT，不双重装配）', () => {
  assert.equal(shouldCreateWorktree({ dirty: false, branch: 'main', forceWorktree: false }), false)
})

test('shouldCreateWorktree: 干净 main + --worktree → true（治理 run 入口，#66/L11）', () => {
  assert.equal(shouldCreateWorktree({ dirty: false, branch: 'main', forceWorktree: true }), true)
})

test('shouldCreateWorktree: 入参缺省不抛（undefined 收敛为 false 分支）', () => {
  assert.equal(shouldCreateWorktree({}), true) // branch undefined !== 'main' → true
  assert.equal(shouldCreateWorktree({ dirty: false, branch: 'main' }), false)
})
