// persistClaimEnv 补建语义单测（#76 可移植性修复）。
// 旧实现：per-run 文件缺失时只返回 error 不创建——init-run 被 §7 兜底路径
// （手动代填 env 后跑 claim）绕过时，claim「成功」但文件永不存在，
// deliver 的 #695 硬校验必挂（2026-10-28 Action-GO run 实录）。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { persistClaimEnv } from './lib.mjs'

const KEYS = ['AGENT_ID', 'RUN_ID', 'WORKTREE_DIR', 'BRANCH', 'ISSUE_N', 'LOG_ROOT']

test('persistClaimEnv: 文件缺失时从进程 env 补建（#76）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'idd-pce-'))
  const runId = 'test-run-rebuild'
  const saved = {}
  for (const k of KEYS) saved[k] = process.env[k]
  process.env.AGENT_ID = 'test-agent'
  process.env.RUN_ID = runId
  process.env.WORKTREE_DIR = '/tmp/wt-rebuild'
  process.env.BRANCH = 'fix/x'
  process.env.LOG_ROOT = dir
  delete process.env.ISSUE_N
  try {
    const r = persistClaimEnv(dir, { ISSUE_N: '76' })
    assert.equal(r.ok, true, '补建后应成功')
    assert.equal(r.rebuilt, true, '应标记 rebuilt')
    const p = join(dir, `idd-env-${runId}.json`)
    assert.ok(existsSync(p), 'per-run env 文件应被创建')
    const body = JSON.parse(readFileSync(p, 'utf8'))
    assert.equal(body.AGENT_ID, 'test-agent', '进程 env 的 AGENT_ID 应补入')
    assert.equal(body.WORKTREE_DIR, '/tmp/wt-rebuild')
    assert.equal(body.ISSUE_N, '76', 'extras 应合入')
  } finally {
    Object.assign(process.env, saved)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('persistClaimEnv: 文件已存在时合并写、不重建（回归）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'idd-pce-'))
  const runId = 'test-run-merge'
  const p = join(dir, `idd-env-${runId}.json`)
  writeFileSync(p, JSON.stringify({ AGENT_ID: 'orig-agent', WORKTREE_DIR: '/tmp/wt-orig' }))
  const saved = process.env.RUN_ID
  process.env.RUN_ID = runId
  try {
    const r = persistClaimEnv(dir, { BRANCH: 'fix/merged' })
    assert.equal(r.ok, true)
    assert.equal(r.rebuilt, false, '已存在时不得标记 rebuilt')
    const body = JSON.parse(readFileSync(p, 'utf8'))
    assert.equal(body.AGENT_ID, 'orig-agent', '既有键应保留')
    assert.equal(body.BRANCH, 'fix/merged', 'extras 应合并')
  } finally {
    if (saved === undefined) delete process.env.RUN_ID; else process.env.RUN_ID = saved
    rmSync(dir, { recursive: true, force: true })
  }
})
