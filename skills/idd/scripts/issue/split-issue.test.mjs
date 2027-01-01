// #818：split-issue 校验失败必须 stderr 人话 + 非零退出，不得只写 boot log。
import { describe, it } from 'node:test'
import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'split-issue.mjs')

function runSplit(...args) {
  const env = { ...process.env, LOG_ROOT: mkdtempSync(join(tmpdir(), 'split-issue-boot-')) }
  delete env.NODE_CHANNEL_FD
  delete env.NODE_TEST_CONTEXT
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env,
  })
}

describe('split-issue 失败路径 stderr（#818）', () => {
  it('steps JSON 读失败：exit 1 且 stderr 有人话', () => {
    const r = runSplit('610', join(tmpdir(), 'no-such-steps-818.json'))
    assert.equal(r.status, 1)
    assert.match(r.stderr, /steps JSON 读取\/解析失败/)
    assert.equal((r.stdout || '').trim(), '')
  })

  it('steps 结构不合法：exit 1 且 stderr 有人话', () => {
    const dir = mkdtempSync(join(tmpdir(), 'split-issue-steps-'))
    const p = join(dir, 'steps.json')
    writeFileSync(p, '[]')
    try {
      const r = runSplit('610', p)
      assert.equal(r.status, 1)
      assert.match(r.stderr, /steps 须为/)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('--check-title 超限：exit 1 且 stderr 有人话', () => {
    const r = runSplit('--check-title', 'fix(skills): 这是一段远远超过二十个汉字的父标题核心短语')
    assert.equal(r.status, 1)
    assert.match(r.stderr, /超 20 字/)
  })
})
