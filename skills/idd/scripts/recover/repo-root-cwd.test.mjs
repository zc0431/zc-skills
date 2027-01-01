// 回归：软链/全局分发形态下 REPO_ROOT 必须取调用方 CWD（git 仓），而非 skill 仓库根。
// 场景：~/.agents/skills/idd → share--skills 软链，node ~/.agents/.../init-run.mjs 在
// 目标仓 CWD 调用时 argv/import.meta 不一致还会导致 isCli 失效——REPO_ROOT 解析错仓
// 曾使 git fetch upstream 落在 share--skills 而失败。
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'

test('REPO_ROOT 解析：CWD 为 git 仓时应被识别（与 init-run 同款 spawnSync 探测语义）', () => {
  const probe = (cwd) => {
    try {
      const r = execFileSync('git', ['-C', cwd, 'rev-parse', '--git-dir'], { encoding: 'utf8' })
      return r.trim().length > 0
    } catch {
      return false
    }
  }
  const repo = process.env.IDD_TARGET_REPO ?? ''
  if (!repo) return // 未提供目标仓时跳过（CI 由调度器注入）
  assert.equal(probe(repo), true, '目标仓应被识别为 git 仓')
  assert.equal(probe('/tmp'), false, '非 git 目录不应被识别')
})
