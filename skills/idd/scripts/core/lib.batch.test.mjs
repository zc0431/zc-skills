// #513 修复回归测试（独立文件以便隔离）：writeEnvStateFile 接收 BATCH_I/N vars 后 per-run 文件含 export。
// node --test .agents/skills/idd/scripts/core/lib.batch.test.mjs
import { describe, it, before, after } from 'node:test'
import { strict as assert } from 'node:assert'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let logRoot
let origRunId
before(() => {
  logRoot = mkdtempSync(join(tmpdir(), 'lib-batch-test-'))
  origRunId = process.env.RUN_ID
  process.env.RUN_ID = 'jackzz-batch-test-aaaaaa'
})
after(() => {
  process.env.RUN_ID = origRunId
  rmSync(logRoot, { recursive: true, force: true })
})

describe('writeEnvStateFile 批量模式 BATCH_I/N 透传（#513 修复，#1289 JSON 单源）', () => {
  it('vars 含 BATCH_I/N 时，per-run 文件顶层 JSON 字段携带（agent 在 init-run 透传后下一 bash eval dump-sh 即恢复）', async () => {
    const { writeEnvStateFile } = await import('./lib.mjs')
    const tmpDir = mkdtempSync(join(tmpdir(), 'lib-batch-'))
    try {
      writeEnvStateFile(tmpDir, {
        AGENT_ID: 'a', RUN_ID: 'r', LOG: '/tmp/x.log',
        IDD_BATCH_I: '2', IDD_BATCH_N: '3',
      })
      const perRun = JSON.parse(readFileSync(join(tmpDir, 'idd-env-r.json'), 'utf8'))
      // #1289：JSON 顶层字段即 env 键（不再用 POSIX 单引号包裹）
      assert.equal(perRun.IDD_BATCH_I, '2', 'perRun 含 BATCH_I')
      assert.equal(perRun.IDD_BATCH_N, '3', 'perRun 含 BATCH_N')
    } finally { rmSync(tmpDir, { recursive: true, force: true }) }
  })

  it('vars 不含 BATCH_I/N 时（backward compat），per-run 文件不应含 BATCH 键', async () => {
    const { writeEnvStateFile } = await import('./lib.mjs')
    const tmpDir = mkdtempSync(join(tmpdir(), 'lib-batch-'))
    try {
      writeEnvStateFile(tmpDir, { AGENT_ID: 'a', RUN_ID: 'r', LOG: '/tmp/x.log' })
      const perRun = JSON.parse(readFileSync(join(tmpDir, 'idd-env-r.json'), 'utf8'))
      assert.equal(perRun.IDD_BATCH_I, undefined, 'perRun 不应含 BATCH_I（N=1 backward compat）')
      assert.equal(perRun.IDD_BATCH_N, undefined, 'perRun 不应含 BATCH_N')
    } finally { rmSync(tmpDir, { recursive: true, force: true }) }
  })
})