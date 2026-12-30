// #45：install-bg done 前校验依赖真实落盘——pnpm install 0 秒 rc=0 假完成（什么都没装）
// 曾让 agent 误判依赖就绪，后续手动链接 node_modules 触发 pnpm
// ERR_PNPM_UNSAFE_TASK_RUN_STATE_PATH，连锁 verify-loop 三轮红。
import test from 'node:test'
import { strict as assert } from 'node:assert'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installSanity } from './install-bg.mjs'

test('installSanity: 真实 node_modules 目录 → null（放行）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ibs-ok-'))
  try {
    mkdirSync(join(dir, 'node_modules'), { recursive: true })
    assert.equal(installSanity(dir), null)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('installSanity: node_modules 缺失 → 报未落盘', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ibs-miss-'))
  try {
    const bad = installSanity(dir)
    assert.ok(bad, '缺失必须报原因')
    assert.match(bad, /未落盘/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('installSanity: node_modules 是符号链接 → 报符号链接（pnpm 拒绝形态）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ibs-link-'))
  const target = mkdtempSync(join(tmpdir(), 'ibs-target-'))
  try {
    symlinkSync(target, join(dir, 'node_modules'))
    const bad = installSanity(dir)
    assert.ok(bad, '符号链接必须报原因')
    assert.match(bad, /符号链接/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(target, { recursive: true, force: true })
  }
})
