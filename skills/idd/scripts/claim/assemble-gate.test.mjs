// #1134 同机装配并发门控契约测试：claim 在 createRunWorktree 前必须取
// 'worktree-assemble' 命名信号量（acquireSlot），并在 finally 中 releaseSlot——
// pnpm 全局 store 互斥下多会话并行装配会静默排队 30min+，门控让排队可观测、
// 超时可退出。纯源码契约断言（同 #732 契约测试风格），不跑真装配。
import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const S = (f) => readFileSync(join(dirname(fileURLToPath(import.meta.url)), f), 'utf8')

describe('#1134 装配并发门控', () => {
  const claim = S('claim.mjs')

  test('claim 在 createRunWorktree 之前 acquireSlot(worktree-assemble)', () => {
    const at = claim.indexOf("acquireSlot(process.env.LOG_ROOT, 'worktree-assemble'")
    const ct = claim.indexOf('createRunWorktree(')
    assert.ok(at >= 0, 'claim.mjs 缺 acquireSlot worktree-assemble 接线')
    assert.ok(ct >= 0)
    assert.ok(at < ct, 'acquireSlot 必须先于 createRunWorktree')
  })

  test('装配失败与成功路径都释放槽位（releaseSlot）', () => {
    assert.match(claim, /releaseSlot\(/, 'claim.mjs 缺 releaseSlot')
    // exit 路径（装配失败 process.exit 前必须先释放）与 try/finally 双保险至少其一
    assert.ok(
      /finally\s*{[\s\S]*?releaseSlot/.test(claim) || claim.indexOf('releaseSlot') < claim.indexOf('process.exit(1)', claim.indexOf('acquireSlot')),
      'releaseSlot 必须覆盖失败退出路径',
    )
  })

  test('槽位与等待时长可经 env 调节（默认值落在代码里）', () => {
    assert.match(claim, /IDD_ASSEMBLE_SLOTS/)
    assert.match(claim, /IDD_ASSEMBLE_WAIT_MS/)
  })

  test('SKILL.md 登记同机装配门控契约', () => {
    // 文档纪律拆册后：正文留 agent 动作与 env 指引，机制细节在 ARCHITECTURE.md——两处其一登记即成立
    const skill = S(join('..', '..', 'SKILL.md')) + S(join('..', '..', 'ARCHITECTURE.md'))
    assert.match(skill, /worktree-assemble/, '缺 #1134 门控描述')
    assert.match(skill, /IDD_ASSEMBLE_SLOTS/)
  })
})
