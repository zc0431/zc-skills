// #829 回归测试：local git 身份覆盖检测（assertGitIdentity 及其纯函数部分）。
// 路径断言全部用 node:path 的 join/resolve 在**当前平台**上现算——Windows 盘符路径在 POSIX
// resolve 下会被拼上 cwd（CI 红灯教训），fixtures 必须平台无关。
import { describe, it } from 'node:test'
import { strict as assert } from 'node:assert'
import { join } from 'node:path'

const BASE = process.platform === 'win32' ? 'E:/repo' : '/repo'
const norm4test = (p) => p.split('\\').join('/')
const TAB = String.fromCharCode(9)
const { localGitConfigPaths, identityViolation } = await import('../core/lib.mjs')

describe('localGitConfigPaths（#829）', () => {
  it('common dir 拼 config，git dir 拼 config.worktree', async () => {
    const paths = localGitConfigPaths(join(BASE, '.git'), join(BASE, '.git/worktrees/w1'), { platform: 'linux' })
    assert.deepEqual(paths.map(norm4test), [
      norm4test(join(BASE, '.git', 'config')),
      norm4test(join(BASE, '.git/worktrees/w1', 'config.worktree')),
    ])
  })
  it('win32 平台统一小写比较', async () => {
    const paths = localGitConfigPaths(join(BASE, '.git'), '', { platform: 'win32' })
    assert.deepEqual(paths.map(norm4test), [norm4test(join(BASE, '.git', 'config')).toLowerCase()])
  })
})

describe('identityViolation（#829）', () => {
  const locals = localGitConfigPaths(join(BASE, '.git'), '', { platform: process.platform })

  it('有效值来自 local config → 违规', async () => {
    const v = identityViolation(`file:.git/config${TAB}t`, 'user.name', locals, { resolveFrom: BASE })
    assert.ok(v, '应检出违规')
    assert.equal(v.key, 'user.name')
    assert.equal(v.value, 't')
    assert.equal(norm4test(v.origin), norm4test(locals[0]))
  })

  it('有效值来自 global → 放行', async () => {
    const v = identityViolation(`file:~/.gitconfig${TAB}ZC`, 'user.name', locals, { resolveFrom: BASE })
    assert.equal(v, null)
  })

  it('git 未配置该键（空输出）→ 放行（缺配置不在本 issue 范围）', async () => {
    assert.equal(identityViolation('', 'user.email', locals, { resolveFrom: BASE }), null)
  })
})
